/**
 * Unbinding a model provider: the auth mode goes from "Model Provider" to
 * another one and nothing else is touched. What came with the provider — its
 * address, its key, its models — leaves the fields and the save, and the
 * user's own address and models are back (`own_endpoint`, what the server
 * kept when the provider was bound). With nothing kept the fields are empty.
 */
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { parse as parseTomlDocument } from "smol-toml"
import { toast } from "sonner"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  acpListAgents,
  acpUpdateAgentConfig,
  acpUpdateAgentEnv,
  codexBundledCatalog,
  listModelProviders,
} from "@/lib/api"
import type { AcpAgentInfo, ModelProviderInfo } from "@/lib/types"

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
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  }),
}))

const GATEWAY = "https://gateway.example/v1"
const MINE = "https://mine.example/v1"
const MASKED = "********"

type User = ReturnType<typeof userEvent.setup>

function agent(overrides: Partial<AcpAgentInfo>): AcpAgentInfo {
  return {
    agent_type: "codex",
    skills_capable: true,
    registry_id: "agent",
    registry_version: "1.0.0",
    supports_custom_version: false,
    name: "Agent",
    description: "",
    available: true,
    distribution_type: "npx",
    is_acp_adapter: true,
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
    ...overrides,
  }
}

const gateway = (
  agent_type: ModelProviderInfo["agent_type"],
  model: string | null
): ModelProviderInfo => ({
  id: 7,
  name: "Gateway",
  api_url: GATEWAY,
  api_key: MASKED,
  api_key_masked: MASKED,
  agent_type,
  model,
  created_at: "",
  updated_at: "",
})

async function openPanel(shown: AcpAgentInfo, provider: ModelProviderInfo) {
  vi.mocked(acpListAgents).mockResolvedValue([shown])
  vi.mocked(listModelProviders).mockResolvedValue([provider])
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <AcpAgentSettings />
    </NextIntlClientProvider>
  )
  await screen.findByText("Select Model Provider", { selector: "label" })
}

async function chooseMode(user: User, option: string) {
  const label = screen.getByText(/^Auth(entication)? Mode$/, {
    selector: "label",
  })
  await user.click(
    within(label.parentElement as HTMLElement).getByRole("combobox")
  )
  const list = await screen.findByRole("listbox")
  await user.click(within(list).getByRole("option", { name: option }))
}

const field = (label: string) =>
  within(
    screen.getByText(label, { selector: "label" }).parentElement as HTMLElement
  ).getByRole("textbox") as HTMLInputElement

async function save(user: User, button: string) {
  await user.click(screen.getByRole("button", { name: button }))
  await waitFor(() => expect(acpUpdateAgentConfig).toHaveBeenCalledTimes(1))
  expect(acpUpdateAgentEnv).toHaveBeenCalledTimes(1)
  return {
    row: vi.mocked(acpUpdateAgentEnv).mock.calls[0][1],
    files: vi.mocked(acpUpdateAgentConfig).mock.calls[0][1],
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(codexBundledCatalog).mockResolvedValue([])
  vi.mocked(acpUpdateAgentEnv).mockResolvedValue(0)
  vi.mocked(acpUpdateAgentConfig).mockResolvedValue(0)
})

describe("Codex", () => {
  const table = (name: string, lines: string[]) => [
    `[model_providers.${name}]`,
    ...lines,
    "",
  ]
  /** config.toml as the binding left it: the provider on `name`'s table. */
  const boundConfig = (name = "codeg") =>
    [
      'model = "gateway-model"',
      `model_provider = "${name}"`,
      "",
      ...table(name, [
        `base_url = "${GATEWAY}"`,
        `name = "${name}"`,
        'wire_api = "responses"',
        `experimental_bearer_token = "${MASKED}"`,
      ]),
    ].join("\n")
  const bound = (overrides: Partial<AcpAgentInfo> = {}) =>
    agent({
      codex_auth_json: JSON.stringify({ OPENAI_API_KEY: MASKED }),
      codex_config_toml: boundConfig(),
      env: { OPENAI_BASE_URL: GATEWAY, OPENAI_API_KEY: MASKED, OTHER: "1" },
      ...overrides,
    })
  const provider = gateway(
    "codex",
    JSON.stringify({ customs: [], default: "gateway-model" })
  )
  type Config = {
    model?: string
    model_provider?: string
    model_providers?: Record<string, Record<string, unknown>>
  }
  const toml = (text: string | null | undefined) =>
    parseTomlDocument(text ?? "") as Config

  it("has the user's own address and model back", async () => {
    const user = userEvent.setup()
    await openPanel(
      bound({
        own_endpoint: {
          env: { OPENAI_BASE_URL: MINE, OPENAI_MODEL: "my-model" },
          codex_provider: "codeg",
          codex_model_catalog: null,
        },
      }),
      provider
    )
    await chooseMode(user, "Custom Endpoint")
    expect(field("API URL")).toHaveValue(MINE)

    const { row, files } = await save(user, "Save Codex Config")
    expect(row).toEqual({
      enabled: true,
      env: { OTHER: "1" },
      modelProviderId: null,
    })
    const config = toml(files.codex_config_toml)
    expect(config.model).toBe("my-model")
    expect(config.model_provider).toBe("codeg")
    expect(config.model_providers?.codeg.base_url).toBe(MINE)
    expect(files.codex_config_toml).not.toContain(GATEWAY)
    expect(files.codex_config_toml).not.toContain("experimental_bearer_token")
    expect(JSON.parse(files.codex_auth_json ?? "{}").OPENAI_API_KEY).toBe(
      MASKED
    )
  })

  it("has an empty address when there was none, and the next one typed is used", async () => {
    const user = userEvent.setup()
    await openPanel(bound(), provider)
    await chooseMode(user, "Custom Endpoint")
    expect(field("API URL")).toHaveValue("")
    expect(screen.queryByDisplayValue(GATEWAY)).toBeNull()

    await user.type(field("API URL"), MINE)
    const { files } = await save(user, "Save Codex Config")
    const config = toml(files.codex_config_toml)
    expect(config.model).toBeUndefined()
    expect(config.model_provider).toBe("codeg")
    expect(config.model_providers?.codeg.base_url).toBe(MINE)
    expect(files.codex_config_toml).not.toContain(GATEWAY)
  })

  it("saved with the empty address, codex is on its own endpoint", async () => {
    const user = userEvent.setup()
    await openPanel(bound(), provider)
    await chooseMode(user, "Custom Endpoint")
    const { files } = await save(user, "Save Codex Config")
    const config = toml(files.codex_config_toml)
    expect(config.model_provider).toBeUndefined()
    expect(config.model_providers?.codeg?.base_url).toBeUndefined()
  })

  it("goes back to the user's own provider table, whose key is the server's to put back", async () => {
    const user = userEvent.setup()
    await openPanel(
      bound({
        codex_config_toml: boundConfig("mytable"),
        own_endpoint: {
          env: { OPENAI_BASE_URL: MINE },
          codex_provider: "mytable",
          codex_model_catalog: null,
        },
      }),
      provider
    )
    await chooseMode(user, "Custom Endpoint")
    expect(field("API URL")).toHaveValue(MINE)
    const { files } = await save(user, "Save Codex Config")
    const config = toml(files.codex_config_toml)
    expect(config.model_provider).toBe("mytable")
    expect(config.model_providers?.mytable.base_url).toBe(MINE)
    expect(files.codex_config_toml).not.toContain(GATEWAY)
  })

  it("has the user's own model list back, not the provider's", async () => {
    const user = userEvent.setup()
    const own = JSON.stringify({
      customs: [{ slug: "my-model", base: "gpt-5.5" }],
      default: "my-model",
    })
    await openPanel(
      bound({
        codex_model_catalog: provider.model,
        own_endpoint: {
          env: { OPENAI_BASE_URL: MINE, OPENAI_MODEL: "my-model" },
          codex_provider: "codeg",
          codex_model_catalog: own,
        },
      }),
      provider
    )
    await chooseMode(user, "Custom Endpoint")
    const { files } = await save(user, "Save Codex Config")
    expect(JSON.parse(files.codex_model_catalog ?? "{}")).toMatchObject({
      customs: [{ slug: "my-model" }],
      default: "my-model",
    })
    // The backend writes root `model` from the list: the text has it as it
    // was loaded, or the save reads as a hand edit.
    expect(toml(files.codex_config_toml).model).toBe("gateway-model")
  })

  it("the subscription has nothing of the provider's either", async () => {
    const user = userEvent.setup()
    await openPanel(bound(), provider)
    await chooseMode(user, "Official Subscription")
    const { row, files } = await save(user, "Save Codex Config")
    expect(row.env).toEqual({ OTHER: "1" })
    expect(files.codex_config_toml).not.toContain(GATEWAY)
    expect(toml(files.codex_config_toml).model).toBeUndefined()
  })

  it("a provider picked and not saved leaves what was there before", async () => {
    const user = userEvent.setup()
    const config = [
      'model = "my-model"',
      'model_provider = "codeg"',
      "",
      ...table("codeg", [
        `base_url = "${MINE}"`,
        'name = "codeg"',
        'wire_api = "responses"',
        "requires_openai_auth = true",
      ]),
    ].join("\n")
    vi.mocked(acpListAgents).mockResolvedValue([
      bound({ model_provider_id: null, codex_config_toml: config, env: {} }),
    ])
    vi.mocked(listModelProviders).mockResolvedValue([provider])
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <AcpAgentSettings />
      </NextIntlClientProvider>
    )
    await screen.findByText("config.toml (native)", { selector: "label" })
    await user.clear(field("API URL"))
    await user.type(field("API URL"), "https://typed.example/v1")
    await chooseMode(user, "Model Provider")
    await screen.findByText("Select Model Provider", { selector: "label" })
    await waitFor(() =>
      expect(
        (
          screen.getByText("config.toml (native)", { selector: "label" })
            .parentElement as HTMLElement
        ).querySelector("textarea")?.value
      ).toContain(GATEWAY)
    )
    await chooseMode(user, "Custom Endpoint")
    expect(field("API URL")).toHaveValue("https://typed.example/v1")
    const { row, files } = await save(user, "Save Codex Config")
    expect(row.env).toEqual({})
    expect(files.codex_config_toml).not.toContain(GATEWAY)
    expect(toml(files.codex_config_toml).model).toBe("my-model")
    expect(JSON.parse(files.codex_auth_json ?? "{}").OPENAI_API_KEY).toBe(
      MASKED
    )
  })

  it("says in the page's language why the server refused", async () => {
    const user = userEvent.setup()
    vi.mocked(acpUpdateAgentEnv).mockRejectedValue(
      new Error(
        'Not saved: this address belongs to the model provider "Gateway", but the API key is not that provider\'s. Saved together, the key would be sent to that provider. Use your own address or leave it empty, or select the provider again. If this page has been open for a while, reload it first.'
      )
    )
    document.documentElement.lang = "zh-CN"
    try {
      await openPanel(bound(), provider)
      await chooseMode(user, "Custom Endpoint")
      await user.click(
        screen.getByRole("button", { name: "Save Codex Config" })
      )
      await waitFor(() => expect(toast.error).toHaveBeenCalled())
      const [, shown] = vi.mocked(toast.error).mock.calls[0]
      expect(shown?.description).toMatch(/没有保存.*「Gateway」/)
    } finally {
      document.documentElement.lang = ""
    }
  })
})

describe("Gemini", () => {
  const bound = (overrides: Partial<AcpAgentInfo> = {}) => {
    const env = {
      GOOGLE_GEMINI_BASE_URL: GATEWAY,
      GEMINI_API_KEY: MASKED,
      GEMINI_MODEL: "gateway-model",
    }
    return agent({
      agent_type: "gemini",
      env: { ...env, OTHER: "1" },
      config_json: JSON.stringify({ env }),
      ...overrides,
    })
  }
  const provider = gateway("gemini", "gateway-model")
  const fileEnv = (json: string | null | undefined) =>
    (JSON.parse(json ?? "{}") as { env?: Record<string, unknown> }).env ?? {}

  it("has the user's own address and model back, and no key of the provider's", async () => {
    const user = userEvent.setup()
    await openPanel(
      bound({
        own_endpoint: {
          env: { GOOGLE_GEMINI_BASE_URL: MINE, GEMINI_MODEL: "my-model" },
          codex_provider: null,
          codex_model_catalog: null,
        },
      }),
      provider
    )
    await chooseMode(user, "Custom Endpoint")
    expect(screen.queryByDisplayValue(GATEWAY)).toBeNull()
    expect(screen.getByDisplayValue(MINE)).toBeInTheDocument()
    expect(screen.queryByDisplayValue(MASKED)).toBeNull()

    const { row, files } = await save(user, "Save Gemini Config")
    expect(row).toEqual({
      enabled: true,
      env: {
        GOOGLE_GEMINI_BASE_URL: MINE,
        GEMINI_MODEL: "my-model",
        OTHER: "1",
      },
      modelProviderId: null,
    })
    expect(fileEnv(files.config_json)).toEqual({
      GOOGLE_GEMINI_BASE_URL: MINE,
      GEMINI_API_KEY: null,
      GEMINI_MODEL: "my-model",
    })
  })

  it("leaves nothing when nothing was kept, whichever mode is next", async () => {
    for (const mode of ["Custom Endpoint", "Gemini API Key"]) {
      vi.mocked(acpUpdateAgentEnv).mockClear()
      vi.mocked(acpUpdateAgentConfig).mockClear()
      const user = userEvent.setup()
      vi.mocked(acpListAgents).mockResolvedValue([bound()])
      vi.mocked(listModelProviders).mockResolvedValue([provider])
      const { unmount } = render(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <AcpAgentSettings />
        </NextIntlClientProvider>
      )
      await screen.findByText("Select Model Provider", { selector: "label" })
      await chooseMode(user, mode)
      const { row, files } = await save(user, "Save Gemini Config")
      expect(row.env).toEqual({ OTHER: "1" })
      // All that was in it was the provider's: the whole `env` goes.
      expect(JSON.parse(files.config_json ?? "{}")).toEqual({ env: null })
      unmount()
    }
  })

  it("has them back on the page the provider was bound on as well", async () => {
    const user = userEvent.setup()
    const own = { GOOGLE_GEMINI_BASE_URL: MINE, GEMINI_MODEL: "my-model" }
    const own_endpoint = {
      env: own,
      codex_provider: null,
      codex_model_catalog: null,
    }
    vi.mocked(listModelProviders).mockResolvedValue([provider])
    vi.mocked(acpListAgents).mockResolvedValue([
      bound({
        env: own,
        config_json: JSON.stringify({ env: own }),
        model_provider_id: null,
      }),
    ])
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <AcpAgentSettings />
      </NextIntlClientProvider>
    )
    await screen.findByDisplayValue(MINE)
    await chooseMode(user, "Model Provider")
    const label = await screen.findByText("Select Model Provider", {
      selector: "label",
    })
    await user.click(
      within(label.parentElement as HTMLElement).getByRole("combobox")
    )
    await user.click(await screen.findByRole("option", { name: /Gateway/ }))
    // The server keeps them with this save, and only then has them to give.
    vi.mocked(acpListAgents).mockResolvedValue([bound({ own_endpoint })])
    const { row } = await save(user, "Save Gemini Config")
    expect(row.modelProviderId).toBe(7)
    await waitFor(() => expect(toast.success).toHaveBeenCalled())

    await chooseMode(user, "Custom Endpoint")
    expect(screen.getByDisplayValue(MINE)).toBeInTheDocument()
    expect(screen.getByDisplayValue("my-model")).toBeInTheDocument()
    expect(screen.queryByDisplayValue(GATEWAY)).toBeNull()
  })

  it("writes the file only once the row is saved", async () => {
    const user = userEvent.setup()
    vi.mocked(acpUpdateAgentEnv).mockRejectedValue(new Error("refused"))
    await openPanel(bound(), provider)
    await chooseMode(user, "Custom Endpoint")
    await user.click(screen.getByRole("button", { name: "Save Gemini Config" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(acpUpdateAgentConfig).not.toHaveBeenCalled()
  })
})

// The panel a server from before the settings card gets: it keeps nothing.
describe("Claude Code's old panel", () => {
  it("leaves nothing of the provider's in the custom endpoint", async () => {
    const user = userEvent.setup()
    const env = {
      ANTHROPIC_BASE_URL: GATEWAY,
      ANTHROPIC_AUTH_TOKEN: MASKED,
      ANTHROPIC_MODEL: "gateway-model",
    }
    await openPanel(
      agent({
        agent_type: "claude_code",
        env: { ...env, OTHER: "1" },
        config_json: JSON.stringify({ env }),
      }),
      gateway("claude_code", JSON.stringify({ main: "gateway-model" }))
    )
    await chooseMode(user, "Custom Endpoint")
    expect(screen.queryByDisplayValue(GATEWAY)).toBeNull()
    const { row, files } = await save(user, "Save Config Management")
    expect(row.env).not.toMatchObject({ ANTHROPIC_BASE_URL: GATEWAY })
    expect(row.env.ANTHROPIC_MODEL).toBeUndefined()
    expect(JSON.stringify(files)).not.toContain(GATEWAY)
    expect(JSON.stringify(files)).not.toContain("gateway-model")
  })
})
