/**
 * Hermes 的密钥框：没动过的原样发回去（门户里显示的是 `********`，服务端换回真的），
 * 人清空的才发空字符串（删掉），换提供方带出来的空框、一开始就空的发 null（不动）。
 */
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { toast } from "sonner"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  acpListAgents,
  acpUpdateHermesConfig,
  listModelProviders,
} from "@/lib/api"
import type { AcpAgentInfo } from "@/lib/types"

import { AcpAgentSettings } from "./acp-agent-settings"

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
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

const MASKED = "********"

function hermesAgent(apiKey?: string): AcpAgentInfo {
  return {
    agent_type: "hermes",
    skills_capable: true,
    registry_id: "hermes",
    registry_version: "0.22.2",
    supports_custom_version: false,
    name: "Hermes Agent",
    description: "",
    available: true,
    distribution_type: "npx",
    is_acp_adapter: false,
    custom_source: null,
    enabled: true,
    sort_order: 0,
    installed_version: null,
    host_tools_agent_mode: false,
    env: {},
    config_json: JSON.stringify({
      provider: "openrouter",
      model: "lab/model",
      apiKey,
    }),
    config_file_path: null,
    codex_auth_json: null,
    cline_secrets_json: null,
    codex_config_toml: null,
    codex_model_catalog: null,
    codex_sandbox_settings: null,
    grok_config_toml: null,
    grok_settings: null,
    hermes_config_yaml: "",
    cursor_cli_config_json: null,
    cursor_settings: null,
    model_provider_id: null,
    icon_url: null,
  }
}

async function open(apiKey?: string) {
  vi.mocked(acpListAgents).mockResolvedValue([hermesAgent(apiKey)])
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <AcpAgentSettings />
    </NextIntlClientProvider>
  )
  return screen.findByPlaceholderText("sk-...")
}

/** 点保存，返回发出去的密钥 */
async function savedKey(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Save Hermes Config" }))
  await waitFor(() => expect(acpUpdateHermesConfig).toHaveBeenCalledTimes(1))
  return vi.mocked(acpUpdateHermesConfig).mock.calls[0][0].apiKey
}

describe("Hermes 的密钥框", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(listModelProviders).mockResolvedValue([])
    vi.mocked(acpUpdateHermesConfig).mockResolvedValue()
  })

  it("没动过：原样发回去", async () => {
    const user = userEvent.setup()
    expect(await open(MASKED)).toHaveValue(MASKED)
    expect(await savedKey(user)).toBe(MASKED)
  })

  it("清空了：发空字符串，是要删掉", async () => {
    const user = userEvent.setup()
    await user.clear(await open(MASKED))
    expect(await savedKey(user)).toBe("")
  })

  it("一开始就空：发 null，磁盘上的不动", async () => {
    const user = userEvent.setup()
    expect(await open()).toHaveValue("")
    expect(await savedKey(user)).toBeNull()
  })

  it("换了提供方，框是带空的：发 null，那一家存着的不动", async () => {
    const user = userEvent.setup()
    await open(MASKED)
    const label = screen.getByText("Provider", { selector: "label" })
    await user.click(
      within(label.parentElement as HTMLElement).getByRole("combobox")
    )
    await user.click(await screen.findByRole("option", { name: "Anthropic" }))
    expect(screen.getByPlaceholderText("sk-...")).toHaveValue("")
    expect(await savedKey(user)).toBeNull()
  })

  it("原来那把已经不在了：用看得懂的话说，不是一句英文", async () => {
    const user = userEvent.setup()
    vi.mocked(acpUpdateHermesConfig).mockRejectedValue(
      new Error(
        'apiKey is the redaction placeholder "********" and there is no stored value to keep; enter the real value'
      )
    )
    await open(MASKED)
    const said = vi.spyOn(toast, "error")
    await savedKey(user)
    await waitFor(() => expect(said).toHaveBeenCalled())
    expect(said.mock.calls[0][1]?.description).toMatch(/out of date/)
  })
})
