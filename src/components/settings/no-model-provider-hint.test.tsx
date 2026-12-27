// 「认证方式」选了「模型供应商」、一个都没有时，提示要指到真能加的地方
import { render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { coworkText } from "@/lib/cowork/i18n"
import { resetCoworkInfoForTests } from "@/lib/cowork/info"
import { acpListAgents, listModelProviders } from "@/lib/api"
import type { AcpAgentInfo, AgentType } from "@/lib/types"
import ar from "@/i18n/messages/ar.json"
import de from "@/i18n/messages/de.json"
import en from "@/i18n/messages/en.json"
import es from "@/i18n/messages/es.json"
import fr from "@/i18n/messages/fr.json"
import ja from "@/i18n/messages/ja.json"
import ko from "@/i18n/messages/ko.json"
import pt from "@/i18n/messages/pt.json"
import zhCN from "@/i18n/messages/zh-CN.json"
import zhTW from "@/i18n/messages/zh-TW.json"

import { AcpAgentSettings } from "./acp-agent-settings"

const ALL = { ar, de, en, es, fr, ja, ko, pt, "zh-CN": zhCN, "zh-TW": zhTW }
type Locale = keyof typeof ALL

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  // 用不到的接口一律不回，免得碰到真的
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      typeof value === "function" ? vi.fn(() => new Promise(() => {})) : value,
    ])
  )
})
vi.mock("next/navigation", () => {
  const params = new URLSearchParams()
  return { useSearchParams: () => params }
})

/** 「认证方式」是「模型供应商」，那个供应商已经不在了：列表是空的 */
function agent(agentType: AgentType): AcpAgentInfo {
  return {
    agent_type: agentType,
    skills_capable: true,
    registry_id: agentType,
    registry_version: null,
    supports_custom_version: false,
    name: agentType,
    description: "",
    available: true,
    distribution_type: "npx",
    is_acp_adapter: false,
    custom_source: null,
    enabled: true,
    sort_order: 0,
    installed_version: "1.0.0",
    host_tools_agent_mode: false,
    env: {},
    config_json: null,
    config_file_path: null,
    codex_auth_json: null,
    cline_secrets_json: null,
    codex_config_toml: null,
    codex_model_catalog: null,
    codex_sandbox_settings: null,
    grok_config_toml: null,
    grok_settings: null,
    hermes_config_yaml: null,
    cursor_cli_config_json: null,
    cursor_settings: null,
    model_provider_id: 7,
    icon_url: null,
  }
}

function open(agentType: AgentType, portal: boolean, locale: Locale = "en") {
  resetCoworkInfoForTests({
    product: "CoTeam",
    projectsRoot: null,
    portal,
    updateDisabled: false,
  })
  vi.mocked(acpListAgents).mockResolvedValue([agent(agentType)])
  vi.mocked(listModelProviders).mockResolvedValue([])
  return render(
    <NextIntlClientProvider locale={locale} messages={ALL[locale]}>
      <AcpAgentSettings />
    </NextIntlClientProvider>
  )
}

beforeEach(() => vi.clearAllMocks())
afterEach(() => resetCoworkInfoForTests())

describe("一个模型供应商都没有时的提示", () => {
  it.each(Object.keys(ALL) as Locale[])(
    "门户下的 Codex：指到「模型和账户」，不说去加不了它的标签（%s）",
    async (locale) => {
      open("codex", true, locale)
      const panel = coworkText(locale, "aiAccTitle")
      const hint = await screen.findByText(
        (text, node) =>
          node?.tagName === "P" && text.includes(panel) && /Codex/.test(text)
      )
      expect(hint.textContent).not.toMatch(/[{}]/)
      expect(
        screen.queryByText(
          ALL[locale].AcpAgentSettings.noModelProviderAvailable
        )
      ).toBeNull()
    }
  )

  it.each([
    ["不在门户里的 Codex", "codex", false],
    ["门户下的 Gemini CLI：标签里加得了", "gemini", true],
  ] as const)("%s：照旧指到「模型供应商」标签", async (_name, type, portal) => {
    open(type, portal)
    expect(
      await screen.findByText(en.AcpAgentSettings.noModelProviderAvailable)
    ).toBeInTheDocument()
  })
})
