import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { AiAccountsPanel } from "@/components/cowork/ai-accounts-panel"
import enMessages from "@/i18n/messages/en.json"
import {
  acpListAgents,
  acpUpdateAgentEnv,
  codexBundledCatalog,
  listModelProviders,
} from "@/lib/api"
import { aiAccounts } from "@/lib/cowork/ai-accounts"
import type { AcpAgentInfo, CodexModelInfo } from "@/lib/types"
import { AcpAgentSettings } from "./acp-agent-settings"

// Settings → Agents in the portal (UI polish 2A): the fields CoTeam locks are
// gathered behind one "AI accounts" card that points at the panel above;
// they show as they were only when the employee asks to see them.

const transport = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getTransport: () => ({ call: transport.call }),
}))
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      typeof value === "function" ? vi.fn(() => new Promise(() => {})) : value,
    ])
  )
})
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
}))

const claude = {
  agent_type: "claude_code",
  name: "Claude Code",
  registry_id: "claude-acp",
  registry_version: "0.1.0",
  installed_version: "0.1.0",
  description: "Claude Code",
  skills_capable: true,
  supports_custom_version: false,
  available: true,
  distribution_type: "npm",
  is_acp_adapter: false,
  enabled: true,
  sort_order: 0,
  env: {
    ANTHROPIC_BASE_URL: "https://relay.example.com",
    ANTHROPIC_AUTH_TOKEN: "********",
    ANTHROPIC_MODEL: "claude-sonnet-5-5",
  },
  config_json: null,
  config_file_path: null,
  model_provider_id: null,
  host_tools_agent_mode: false,
  custom_source: null,
  icon_url: null,
} as unknown as AcpAgentInfo

// Every model field Claude Code has here, by the variable CoTeam may write.
const CLAUDE_MODELS = {
  ANTHROPIC_MODEL: "main-model",
  ANTHROPIC_REASONING_MODEL: "reasoning-model",
  ANTHROPIC_DEFAULT_HAIKU_MODEL: "haiku-model",
  ANTHROPIC_DEFAULT_SONNET_MODEL: "sonnet-model",
  ANTHROPIC_DEFAULT_OPUS_MODEL: "opus-model",
  ANTHROPIC_DEFAULT_FABLE_MODEL: "fable-model",
  ANTHROPIC_CUSTOM_MODEL_OPTION: "custom-model",
  ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: "Custom model name",
  ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION: "Custom model description",
}
const claudeWithModels = {
  ...claude,
  env: { ...claude.env, ...CLAUDE_MODELS },
} as unknown as AcpAgentInfo

const codex = {
  ...claude,
  agent_type: "codex",
  name: "Codex CLI",
  registry_id: "codex-acp",
  env: { OPENAI_BASE_URL: "https://relay.example.com/v1" },
  codex_auth_json: JSON.stringify({ OPENAI_API_KEY: "********" }),
  codex_config_toml: [
    'model_provider = "cowork"',
    'model = "gpt-6"',
    "",
    "[model_providers.cowork]",
    'name = "Relay"',
    'base_url = "https://relay.example.com/v1"',
    'wire_api = "responses"',
    "requires_openai_auth = true",
    "",
  ].join("\n"),
} as unknown as AcpAgentInfo

// A provider of the employee's own: root `model` and the model list stay
// theirs (cowork.rs keep_coteam_codex_toml).
const codexOwnProvider = {
  ...codex,
  codex_config_toml: [
    'model_provider = "codeg"',
    'model = "gpt-6"',
    "",
    "[model_providers.codeg]",
    'name = "Mine"',
    'base_url = "https://api.example.com/v1"',
    'wire_api = "responses"',
    "",
  ].join("\n"),
} as unknown as AcpAgentInfo

const grok = {
  ...claude,
  agent_type: "grok",
  name: "Grok",
  registry_id: "grok-build",
  env: { XAI_API_KEY: "********", GROK_HOME: "/home/test/.cowork/grok-home" },
  grok_config_toml: [
    '[model."grok-4.5"]',
    'model = "grok-4.5"',
    'env_key = "XAI_API_KEY"',
    'api_backend = "responses"',
    "",
    "[models]",
    'default = "grok-4.5"',
    "",
  ].join("\n"),
  grok_settings: {
    default_reasoning_effort: null,
    permission_mode: null,
    custom_model_id: "grok-4.5",
    custom_base_url: null,
    custom_api_key: null,
    custom_api_backend: "responses",
    custom_context_window: null,
    custom_reasoning_efforts: [],
    custom_extra_models: [],
    auto_compact_threshold_percent: null,
  },
} as unknown as AcpAgentInfo

// Grok with no AI account in use above: CoTeam leaves only GROK_HOME.
const GROK_HOME = "/home/test/.cowork/grok-home"
const grokWithoutAccount = (env: Record<string, string> = {}) =>
  ({
    ...grok,
    env: { GROK_HOME, ...env },
    grok_config_toml: "",
    grok_settings: { ...grok.grok_settings, custom_model_id: null },
  }) as unknown as AcpAgentInfo

const codexSignedOut = {
  ...codex,
  env: {},
  codex_auth_json: "",
  codex_config_toml: "",
} as unknown as AcpAgentInfo

const codexModels: CodexModelInfo[] = [
  { slug: "gpt-6", display_name: "GPT-6", visibility: "list" },
  { slug: "gpt-6-mini", display_name: "GPT-6 Mini", visibility: "list" },
]

const CODEX_MANAGED = { codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"] }
const GROK_MANAGED = { grok: ["XAI_API_KEY", "GROK_HOME"] }
const CLAUDE_MANAGED = {
  claude_code: ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"],
}

// What the AI accounts panel above gets from the control plane: the account
// each tool uses (made up), and the names CoTeam manages.
function accountsView(managedEnv: Record<string, string[]> | null) {
  const account = (over: Record<string, unknown>) => ({
    preset: null,
    auth: "api_key",
    keyField: null,
    models: [],
    env: [],
    current: true,
    ...over,
  })
  return {
    name: "wang",
    clis: { claude: "2.1.0", codex: "0.1.0", grok: "0.1.0" },
    managedEnv: managedEnv && structuredClone(managedEnv),
    tools: [
      {
        kind: "claude",
        label: "Claude Code",
        current: "a00000001",
        oauth: { supported: true, loggedIn: false },
        accounts: [
          account({
            id: "a00000001",
            name: "relay-claude",
            baseUrl: "https://relay.example.com",
            key: { set: true, hint: "sk-…c1" },
            model: "",
          }),
        ],
      },
      {
        kind: "codex",
        label: "Codex",
        current: "a00000002",
        oauth: { supported: true, loggedIn: false },
        accounts: [
          account({
            id: "a00000002",
            name: "relay-codex",
            baseUrl: "https://relay.example.com/v1",
            key: { set: true, hint: "sk-…7a" },
            model: "gpt-6",
          }),
        ],
      },
      {
        kind: "grok",
        label: "Grok",
        current: null,
        oauth: { supported: true, loggedIn: false },
        accounts: [],
      },
    ],
  }
}

async function panelLoaded(managedEnv: Record<string, string[]> | null) {
  transport.call.mockResolvedValueOnce(accountsView(managedEnv))
  await act(() => aiAccounts())
}

async function renderSettings(name: string) {
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <AcpAgentSettings />
    </NextIntlClientProvider>
  )
  await screen.findByRole("heading", { name })
}

const card = () => screen.getByTestId("cowork-managed-account")
const showButton = () =>
  screen.getByRole("button", { name: "Show what CoTeam wrote" })
const byPlaceholder = (text: string | RegExp) =>
  screen.getByPlaceholderText(text) as HTMLInputElement

describe("Settings → Agents: CoTeam's fields behind one card (UI polish 2A)", () => {
  beforeEach(() => {
    transport.call.mockReset()
    vi.mocked(acpListAgents).mockReset()
    vi.mocked(acpUpdateAgentEnv).mockClear()
    vi.mocked(listModelProviders).mockResolvedValue([])
    vi.mocked(codexBundledCatalog).mockResolvedValue(codexModels)
  })

  it("Codex: the card names the account in use; the locked fields stay folded until asked for", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([codex])
    await panelLoaded(CODEX_MANAGED)
    await renderSettings("Codex CLI")

    expect(card().textContent).toContain("relay-codex")
    expect(card().textContent).toContain("relay.example.com · sk-…7a · gpt-6")
    expect(screen.getByTestId("cowork-managed-env").textContent).toContain(
      "Managed by CoTeam: OPENAI_BASE_URL, OPENAI_API_KEY and the model."
    )

    const locked = () => [
      screen.getByText("Auth Mode"),
      byPlaceholder("https://api.openai.com/v1"),
      byPlaceholder("sk-..."),
      byPlaceholder(/model_provider = "codeg"/),
      screen.getByText("GPT-6 Mini"),
    ]
    await screen.findByText("GPT-6 Mini")
    for (const el of locked()) expect(el).not.toBeVisible()
    // What the employee can change stays where it was.
    expect(byPlaceholder(/^KEY1=VALUE1/)).toBeVisible()

    fireEvent.click(showButton())
    for (const el of locked()) expect(el).toBeVisible()
    expect(byPlaceholder("https://api.openai.com/v1").readOnly).toBe(true)
    expect(byPlaceholder(/model_provider = "codeg"/).readOnly).toBe(true)
    const hide = screen.getByRole("button", { name: "Hide" })
    expect(hide).toHaveAttribute("aria-expanded", "true")

    fireEvent.click(hide)
    for (const el of locked()) expect(el).not.toBeVisible()
  })

  it("Codex on a provider of the employee's own: the model list is theirs and stays out of the fold", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([codexOwnProvider])
    await panelLoaded(CODEX_MANAGED)
    await renderSettings("Codex CLI")

    expect(await screen.findByText("GPT-6 Mini")).toBeVisible()
    expect(byPlaceholder(/model_provider = "codeg"/)).not.toBeVisible()
  })

  it("the fold opened on one agent stays closed on the next", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([claude, codex])
    await panelLoaded({ ...CLAUDE_MANAGED, ...CODEX_MANAGED })
    await renderSettings("Claude Code")
    fireEvent.click(showButton())
    expect(byPlaceholder("https://api.example.com")).toBeVisible()

    fireEvent.click(
      document.querySelector<HTMLElement>('[data-agent-type="codex"]')!
    )
    await screen.findByRole("heading", { name: "Codex CLI" })
    expect(byPlaceholder(/model_provider = "codeg"/)).not.toBeVisible()
    expect(showButton()).toHaveAttribute("aria-expanded", "false")
  })

  it("Claude: the launcher and the endpoint and key CoTeam wrote are folded; a model it did not write stays", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([claude])
    await panelLoaded(CLAUDE_MANAGED)
    await renderSettings("Claude Code")

    expect(card().textContent).toContain("relay-claude")
    expect(card().textContent).toContain("relay.example.com · sk-…c1")
    expect(screen.getByText("Launcher")).not.toBeVisible()
    expect(screen.getByRole("radiogroup", { hidden: true })).not.toBeVisible()
    expect(byPlaceholder("https://api.example.com")).not.toBeVisible()
    expect(byPlaceholder("sk-...")).not.toBeVisible()
    const mainModel = screen.getByDisplayValue("claude-sonnet-5-5")
    expect(mainModel).toBeVisible()
    expect(mainModel).toHaveProperty("readOnly", false)

    fireEvent.click(showButton())
    expect(byPlaceholder("https://api.example.com")).toBeVisible()
    expect(byPlaceholder("https://api.example.com").readOnly).toBe(true)
    expect(screen.getByRole("radiogroup", { name: "Launcher" })).toBeVisible()
  })

  it.each(Object.entries(CLAUDE_MODELS))(
    "Claude: %s is folded when CoTeam wrote it, and it alone",
    async (name, value) => {
      vi.mocked(acpListAgents).mockResolvedValue([claudeWithModels])
      await panelLoaded({
        claude_code: [...CLAUDE_MANAGED.claude_code, name],
      })
      await renderSettings("Claude Code")

      const written = screen.getByDisplayValue(value)
      expect(written).not.toBeVisible()
      for (const other of Object.values(CLAUDE_MODELS)) {
        if (other === value) continue
        const field = screen.getByDisplayValue(other)
        expect(field).toBeVisible()
        expect(field).toHaveProperty("readOnly", false)
      }

      fireEvent.click(showButton())
      expect(written).toBeVisible()
      expect(written).toHaveProperty("readOnly", true)
    }
  )

  it("Grok: the sign-in method, CoTeam's model, its endpoint and key, and the raw config.toml are folded", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([grok])
    await panelLoaded(GROK_MANAGED)
    await renderSettings("Grok")

    // No Grok account in use above: the card says so.
    expect(card().textContent).toContain("not set")
    const locked = () => [
      screen.getByText("Authentication"),
      screen.getByDisplayValue("grok-4.5"),
      screen.getByRole("textbox", { name: "Base URL", hidden: true }),
      screen.getByRole("combobox", { name: "API backend", hidden: true }),
      screen.getByLabelText("API Key", { selector: "input" }),
      screen.getByText("Advanced (raw config.toml)"),
    ]
    for (const el of locked()) expect(el).not.toBeVisible()

    fireEvent.click(showButton())
    for (const el of locked()) expect(el).toBeVisible()
    expect(screen.getByDisplayValue("grok-4.5")).toHaveProperty(
      "disabled",
      true
    )
  })

  it("Grok without an account: how to sign in shows while folded, once", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([grokWithoutAccount()])
    await panelLoaded(GROK_MANAGED)
    await renderSettings("Grok")

    const signIn = () => [
      screen.getByText(/^Run this in a terminal to sign in/),
      screen.getByText("grok login"),
      screen.getByRole("button", { name: "Copy command" }),
    ]
    const method = () =>
      screen.getByRole("combobox", {
        name: "Authentication method",
        hidden: true,
      })
    for (const el of signIn()) expect(el).toBeVisible()
    expect(method()).not.toBeVisible()

    fireEvent.click(showButton())
    for (const el of signIn()) expect(el).toBeVisible()
    expect(method()).toBeVisible()
    expect(method()).toBeDisabled()
  })

  it("Grok on an API key that is gone: that shows while folded, and says where to fix it", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([
      grokWithoutAccount({ GROK_AUTH_MODE: "api_key" }),
    ])
    await panelLoaded(GROK_MANAGED)
    await renderSettings("Grok")

    const missing = () => [
      screen.getByText("No XAI_API_KEY set."),
      screen.getByText("Click “Change above” to fix it."),
    ]
    const key = () =>
      screen.getByLabelText("XAI_API_KEY", { selector: "input" })
    const locked = () => [
      screen.getByText("Authentication"),
      screen.getByText("XAI_API_KEY"),
      key(),
    ]
    for (const el of missing()) expect(el).toBeVisible()
    for (const el of locked()) expect(el).not.toBeVisible()

    fireEvent.click(showButton())
    for (const el of [...missing(), ...locked()]) expect(el).toBeVisible()
    expect(key()).toHaveProperty("readOnly", true)
  })

  it("Grok on an account's key: nothing to do, so nothing shows while folded", async () => {
    await panelLoaded(GROK_MANAGED)
    vi.mocked(acpListAgents).mockResolvedValue([
      grokWithoutAccount({
        GROK_AUTH_MODE: "api_key",
        XAI_API_KEY: "********",
      }),
    ])
    await renderSettings("Grok")
    expect(screen.getByText("XAI_API_KEY is configured.")).not.toBeVisible()
    cleanup()

    // The method was saved before the account was picked: its key is what Grok
    // runs on, whatever the method says.
    vi.mocked(acpListAgents).mockResolvedValue([
      grokWithoutAccount({
        GROK_AUTH_MODE: "subscription",
        XAI_API_KEY: "********",
      }),
    ])
    await renderSettings("Grok")
    expect(screen.getByText("grok login")).not.toBeVisible()
  })

  it("Grok with a key CoTeam does not manage: typing one takes the reminder away", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([
      grokWithoutAccount({ GROK_AUTH_MODE: "api_key" }),
    ])
    await panelLoaded({ grok: ["GROK_HOME"] })
    await renderSettings("Grok")
    fireEvent.click(showButton())
    fireEvent.change(
      screen.getByLabelText("XAI_API_KEY", { selector: "input" }),
      { target: { value: "xai-1" } }
    )
    expect(screen.getByText("XAI_API_KEY is configured.")).toBeVisible()
    expect(
      screen.queryByText("Click “Change above” to fix it.")
    ).not.toBeInTheDocument()
  })

  it("Grok on an endpoint with its own key: no empty box is left behind", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([
      grokWithoutAccount({ GROK_AUTH_MODE: "custom" }),
    ])
    await panelLoaded({ grok: ["GROK_HOME"] })
    await renderSettings("Grok")
    expect(
      screen.getByText("Authentication").closest(".border")
    ).not.toBeVisible()
  })

  it("Grok: an account picked above clears it, also with something typed here and not saved", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([grokWithoutAccount()])
    await panelLoaded(GROK_MANAGED)
    await renderSettings("Grok")
    expect(screen.getByText("grok login")).toBeVisible()
    fireEvent.change(byPlaceholder(/^KEY1=VALUE1/), {
      target: { value: `GROK_HOME=${GROK_HOME}\nMINE=1` },
    })

    vi.mocked(acpListAgents).mockResolvedValue([
      grokWithoutAccount({ XAI_API_KEY: "********" }),
    ])
    await panelLoaded(GROK_MANAGED)
    await waitFor(() =>
      expect(screen.getByText("grok login")).not.toBeVisible()
    )
  })

  it("Codex on the official sign-in: its sign-in button is not in the fold", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([codexSignedOut])
    await panelLoaded(CODEX_MANAGED)
    await renderSettings("Codex CLI")
    expect(showButton()).toHaveAttribute("aria-expanded", "false")
    expect(
      screen.getByRole("button", { name: "Log in with ChatGPT" })
    ).toBeVisible()
  })

  it("outside the portal there is no card and nothing is folded", async () => {
    await panelLoaded(null)
    vi.mocked(acpListAgents).mockResolvedValue([codex])
    await renderSettings("Codex CLI")
    expect(screen.queryByTestId("cowork-managed-account")).toBeNull()
    expect(screen.getByText("Auth Mode")).toBeVisible()
    expect(byPlaceholder("https://api.openai.com/v1")).toBeVisible()
    expect(byPlaceholder(/model_provider = "codeg"/)).toBeVisible()
    expect(await screen.findByText("GPT-6 Mini")).toBeVisible()
    cleanup()

    vi.mocked(acpListAgents).mockResolvedValue([claude])
    await renderSettings("Claude Code")
    expect(screen.queryByTestId("cowork-managed-account")).toBeNull()
    expect(byPlaceholder("https://api.example.com")).toBeVisible()
    expect(screen.getByRole("radiogroup", { name: "Launcher" })).toBeVisible()
  })

  it("saving while folded still sends CoTeam's values as they were", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([claude])
    await panelLoaded(CLAUDE_MANAGED)
    await renderSettings("Claude Code")
    expect(byPlaceholder("https://api.example.com")).not.toBeVisible()

    fireEvent.click(
      screen.getByRole("button", { name: "Save Config Management" })
    )
    await waitFor(() => expect(acpUpdateAgentEnv).toHaveBeenCalled())
    const [agentType, params] = vi.mocked(acpUpdateAgentEnv).mock.calls[0]
    expect(agentType).toBe("claude_code")
    expect(params.env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://relay.example.com",
      ANTHROPIC_AUTH_TOKEN: "********",
      ANTHROPIC_MODEL: "claude-sonnet-5-5",
    })
  })

  it.each([
    ["claude", claude, "Claude Code · relay-claude"],
    ["codex", codex, "Codex · relay-codex"],
    ["grok", grok, "Grok · not set"],
  ])(
    "“Change above” opens this agent's accounts in the panel above: %s",
    async (kind, agent, inPanel) => {
      const managed = { ...CLAUDE_MANAGED, ...CODEX_MANAGED, ...GROK_MANAGED }
      transport.call.mockImplementation(
        async (_command: string, body: { op?: string }) =>
          body.op === "ai_accounts" ? accountsView(managed) : undefined
      )
      vi.mocked(acpListAgents).mockResolvedValue([agent])
      render(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <AiAccountsPanel />
          <AcpAgentSettings />
        </NextIntlClientProvider>
      )
      await screen.findByRole("heading", { name: agent.name })
      await screen.findByTestId("cowork-managed-account")
      const panelButton = await screen.findByRole("button", { name: inPanel })
      expect(panelButton).toHaveAttribute("aria-expanded", "false")

      fireEvent.click(screen.getByRole("button", { name: "Change above" }))
      await screen.findByTestId(`cowork-ai-accounts-${kind}`)
      expect(panelButton).toHaveAttribute("aria-expanded", "true")
    }
  )
})
