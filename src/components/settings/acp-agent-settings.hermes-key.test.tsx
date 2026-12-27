/**
 * Hermes 的密钥框：没动过的原样发回去（门户里显示的是 `********`，服务端换回真的），
 * 人清空的才发空字符串（删掉），换提供方带出来的空框、一开始就空的发 null（不动）。
 * 「清空」只看框里原来显示的：后来重读到别处加了密钥，空着的框还是没人动过。
 */
import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { toast } from "sonner"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  acpDeleteCustomAgent,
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

const page = (active: boolean) => (
  <NextIntlClientProvider locale="en" messages={enMessages}>
    <AcpAgentSettings active={active} />
  </NextIntlClientProvider>
)
let view: ReturnType<typeof render>
const keyBox = () => screen.findByPlaceholderText("sk-...")

async function open(apiKey?: string) {
  vi.mocked(acpListAgents).mockResolvedValue([hermesAgent(apiKey)])
  view = render(page(true))
  return keyBox()
}

/** 改一下模型，不保存 */
const editModel = (user: ReturnType<typeof userEvent.setup>) =>
  user.type(screen.getByDisplayValue("lab/model"), "-2")

/** 切到别的标签再切回来，回来时磁盘上的密钥是 `apiKey` */
async function comeBack(apiKey?: string) {
  view.rerender(page(false))
  vi.mocked(acpListAgents).mockClear()
  vi.mocked(acpListAgents).mockResolvedValue([hermesAgent(apiKey)])
  view.rerender(page(true))
  await waitFor(() => expect(acpListAgents).toHaveBeenCalled())
  await act(async () => {})
}

async function pickProvider(
  user: ReturnType<typeof userEvent.setup>,
  name: string
) {
  const label = screen.getByText("Provider", { selector: "label" })
  await user.click(
    within(label.parentElement as HTMLElement).getByRole("combobox")
  )
  await user.click(await screen.findByRole("option", { name }))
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
    await pickProvider(user, "Anthropic")
    expect(await keyBox()).toHaveValue("")
    expect(await savedKey(user)).toBeNull()
  })

  it("框是空的、别的改了没存，别处加了密钥，切走再回来：发 null，加的那把不动", async () => {
    const user = userEvent.setup()
    await open()
    await editModel(user)
    await comeBack(MASKED)
    expect(await keyBox()).toHaveValue("")
    expect(await savedKey(user)).toBeNull()
  })

  it("空框里打了字又删掉，别处加了密钥：也不是清空", async () => {
    const user = userEvent.setup()
    await user.type(await open(), "abc")
    await editModel(user)
    await user.clear(await keyBox())
    await comeBack(MASKED)
    expect(await savedKey(user)).toBeNull()
  })

  it("什么都没改，整页重新读过一遍，框还是空的：发 null", async () => {
    const user = userEvent.setup()
    vi.mocked(acpDeleteCustomAgent).mockResolvedValue()
    const custom: AcpAgentInfo = {
      ...hermesAgent(),
      agent_type: "custom:lab",
      name: "Lab Agent",
      config_json: null,
      sort_order: 1,
    }
    vi.mocked(acpListAgents).mockResolvedValue([hermesAgent(), custom])
    view = render(page(true))
    await keyBox()
    vi.mocked(acpListAgents).mockResolvedValue([hermesAgent(MASKED)])
    await user.click(screen.getByText("Lab Agent"))
    await user.click(
      await screen.findByRole("button", { name: "Remove agent" })
    )
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Remove agent",
      })
    )
    await waitFor(() =>
      expect(screen.queryByText("Lab Agent")).not.toBeInTheDocument()
    )
    expect(await keyBox()).toHaveValue("")
    expect(await savedKey(user)).toBeNull()
  })

  it("清空了还没存，切走再回来：还是要删掉", async () => {
    const user = userEvent.setup()
    await user.clear(await open(MASKED))
    await comeBack(MASKED)
    expect(await keyBox()).toHaveValue("")
    expect(await savedKey(user)).toBe("")
  })

  it("别处加了密钥，回来以后切提供方又切回来：框里有了，原样发回去", async () => {
    const user = userEvent.setup()
    await open()
    await editModel(user)
    await comeBack(MASKED)
    await pickProvider(user, "Anthropic")
    await pickProvider(user, "OpenRouter")
    expect(await keyBox()).toHaveValue(MASKED)
    expect(await savedKey(user)).toBe(MASKED)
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
