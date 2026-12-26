import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  acpListAgents,
  codexBundledCatalog,
  listModelProviders,
} from "@/lib/api"
import { aiAccounts } from "@/lib/cowork/ai-accounts"
import type { AcpAgentInfo, CodexModelInfo } from "@/lib/types"
import { AcpAgentSettings } from "./acp-agent-settings"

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

// Another Claude account of CoTeam's, on another relay.
const claudeOtherRelay = {
  ...claude,
  env: { ...claude.env, ANTHROPIC_BASE_URL: "https://relay-b.example.com" },
} as unknown as AcpAgentInfo

// The AI accounts panel above the settings loads the accounts; that is where
// the list of CoTeam's variables comes from. Every answer parses into a new
// object, so the same list given twice still counts as a new answer.
async function panelLoaded(managedEnv: Record<string, string[]> | null) {
  transport.call.mockResolvedValueOnce({
    name: "wang",
    tools: [],
    clis: {},
    managedEnv: managedEnv && structuredClone(managedEnv),
  })
  await act(() => aiAccounts())
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

// What CoTeam writes into Codex's and Grok's own files
// (control/src/ai-accounts.ts), as the server returns them.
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

// A provider of the employee's own: root `model` stays theirs
// (cowork.rs keep_coteam_codex_toml).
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

// After CoTeam switches Codex to the official login (or to no account): the
// provider, the model and the cowork section are gone.
const codexOfficial = {
  ...codex,
  codex_config_toml: 'model_reasoning_effort = "high"\n',
} as unknown as AcpAgentInfo

// Another API account of CoTeam's, on another relay.
const codexOtherRelay = {
  ...codex,
  env: { OPENAI_BASE_URL: "https://relay-b.example.com/v1" },
  codex_config_toml: (codex.codex_config_toml ?? "")
    .split("relay.example.com")
    .join("relay-b.example.com"),
} as unknown as AcpAgentInfo

const codexModels: CodexModelInfo[] = [
  { slug: "gpt-6", display_name: "GPT-6", visibility: "list" },
  { slug: "gpt-6-mini", display_name: "GPT-6 Mini", visibility: "list" },
]

// A list the employee customised before CoTeam set Codex up (codeg's
// sidecar): its default is a model of their own.
const customisedList = JSON.stringify({
  customs: [{ slug: "abg-custom", base: "gpt-6" }],
  default: "abg-custom",
})

// While CoTeam manages Codex its locked fields, the model list among them,
// sit folded behind the AI accounts card until the employee opens them.
function showCoteamConfig() {
  const show = screen.queryByRole("button", { name: "Show what CoTeam wrote" })
  if (show) fireEvent.click(show)
}

// Codex's model list: a star per model that makes it the default, a bin, and
// the button that adds a model of the employee's own.
async function codexModelList() {
  await screen.findByText("GPT-6 Mini")
  showCoteamConfig()
  const rows = Array.from(
    document.querySelectorAll<HTMLElement>("[data-model-row]")
  )
  return {
    stars: rows.map((row) =>
      within(row).getByRole("button", { name: /Set as default|Default model/ })
    ),
    bins: rows.flatMap((row) =>
      within(row).queryAllByRole("button", { name: "Remove" })
    ),
    addCustom: screen.queryByRole("button", { name: "Add custom" }),
  }
}

const grok = {
  ...claude,
  agent_type: "grok",
  name: "Grok",
  registry_id: "grok-build",
  env: { XAI_API_KEY: "********", GROK_HOME: "/home/test/.cowork/grok-home" },
  grok_config_toml: [
    '[model."grok-4.5"]',
    'model = "grok-4.5"',
    'name = "Grok 4.5"',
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

// Another Grok account of CoTeam's, with another model.
const grokOtherModel = {
  ...grok,
  grok_config_toml: (grok.grok_config_toml ?? "")
    .split("grok-4.5")
    .join("grok-5"),
  grok_settings: { ...grok.grok_settings, custom_model_id: "grok-5" },
} as unknown as AcpAgentInfo

async function renderSettings(name = "Claude Code") {
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <AcpAgentSettings />
    </NextIntlClientProvider>
  )
  await screen.findByRole("heading", { name })
}

function managedNotice() {
  return screen.getByTestId("cowork-managed-env").textContent ?? ""
}

function rawCodexToml() {
  return screen.getByPlaceholderText(
    /model_provider = "codeg"/
  ) as HTMLTextAreaElement
}

function claudeEndpoint() {
  return screen.getByPlaceholderText(
    "https://api.example.com"
  ) as HTMLInputElement
}

// Lets whatever a just-resolved answer set off land before asserting that it
// changed nothing.
async function settle() {
  await act(() => new Promise((r) => setTimeout(r, 0)))
}

describe("Variables CoTeam manages (preview 7a)", () => {
  beforeEach(() => {
    transport.call.mockReset()
    vi.mocked(acpListAgents).mockReset()
    vi.mocked(acpListAgents).mockResolvedValue([claude])
    vi.mocked(listModelProviders).mockResolvedValue([])
    // The model list keeps codex's catalog for the session: the first answer
    // is the one every later test sees.
    vi.mocked(codexBundledCatalog).mockResolvedValue(codexModels)
  })

  it("names them, and their structured fields are read-only", async () => {
    await panelLoaded({
      claude_code: ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"],
    })
    await renderSettings()

    expect(screen.getByTestId("cowork-managed-env").textContent).toContain(
      "Managed by CoTeam: ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN."
    )
    expect(
      screen.getByPlaceholderText("https://api.example.com")
    ).toHaveProperty("readOnly", true)
    expect(screen.getByPlaceholderText("sk-...")).toHaveProperty(
      "readOnly",
      true
    )
    // A variable CoTeam did not write stays editable.
    expect(screen.getByDisplayValue("claude-sonnet-5-5")).toHaveProperty(
      "readOnly",
      false
    )
  })

  it("Codex: the raw config.toml that holds CoTeam's provider is read-only", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([codex])
    await panelLoaded({ codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"] })
    await renderSettings("Codex CLI")

    expect(
      screen.getByDisplayValue(/model_provider = "cowork"/)
    ).toHaveProperty("readOnly", true)
  })

  it("Grok: CoTeam's model and its endpoint cannot be changed here", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([grok])
    await panelLoaded({ grok: ["XAI_API_KEY", "GROK_HOME"] })
    await renderSettings("Grok")

    expect(screen.getByDisplayValue("grok-4.5")).toHaveProperty(
      "disabled",
      true
    )
  })

  it("Codex and Grok stay editable outside the portal", async () => {
    await panelLoaded(null)
    vi.mocked(acpListAgents).mockResolvedValue([codex])
    await renderSettings("Codex CLI")
    expect(
      screen.getByDisplayValue(/model_provider = "cowork"/)
    ).toHaveProperty("readOnly", false)
    cleanup()

    vi.mocked(acpListAgents).mockResolvedValue([grok])
    await renderSettings("Grok")
    expect(screen.getByDisplayValue("grok-4.5")).toHaveProperty(
      "disabled",
      false
    )
  })

  it("Codex: while CoTeam's provider is in use its models are read-only too", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([codex])
    await panelLoaded({ codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"] })
    await renderSettings("Codex CLI")

    const list = await codexModelList()
    expect(list.stars).toHaveLength(2)
    for (const star of list.stars) expect(star).toHaveProperty("disabled", true)
    expect(list.bins).toHaveLength(0)
    expect(list.addCustom).toBeNull()
    expect(screen.getByTestId("cowork-managed-env").textContent).toContain(
      "Managed by CoTeam: OPENAI_BASE_URL, OPENAI_API_KEY and the model."
    )
  })

  it("Codex: with a provider of the employee's own, the models stay theirs", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([codexOwnProvider])
    await panelLoaded({ codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"] })
    await renderSettings("Codex CLI")

    const list = await codexModelList()
    for (const star of list.stars)
      expect(star).toHaveProperty("disabled", false)
    expect(list.bins).toHaveLength(2)
    expect(list.addCustom).not.toBeNull()
    expect(screen.getByTestId("cowork-managed-env").textContent).not.toContain(
      "the model"
    )
  })

  it("Codex: outside the portal the models are editable", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([codex])
    await panelLoaded(null)
    await renderSettings("Codex CLI")

    const list = await codexModelList()
    for (const star of list.stars)
      expect(star).toHaveProperty("disabled", false)
    expect(list.bins).toHaveLength(2)
    expect(list.addCustom).not.toBeNull()
  })

  it("Codex: an account applied above while the page is open locks the models", async () => {
    // The page opens on the employee's own provider, before CoTeam manages
    // Codex; the draft is built then and kept.
    vi.mocked(acpListAgents).mockResolvedValue([codexOwnProvider])
    await panelLoaded(null)
    await renderSettings("Codex CLI")
    for (const star of (await codexModelList()).stars)
      expect(star).toHaveProperty("disabled", false)

    // The panel above applies a CoTeam account: CoTeam rewrites config.toml
    // and the names it manages come back with the answer.
    vi.mocked(acpListAgents).mockResolvedValue([codex])
    await panelLoaded({ codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"] })

    await waitFor(() =>
      expect(screen.getByTestId("cowork-managed-env").textContent).toContain(
        "and the model"
      )
    )
    const list = await codexModelList()
    for (const star of list.stars) expect(star).toHaveProperty("disabled", true)
    expect(list.bins).toHaveLength(0)
    expect(list.addCustom).toBeNull()
  })

  // Two switches in a row: the list re-read after the first one can come back
  // after the one re-read after the second, holding the file as it was in
  // between. The list follows the second switch.
  it("Codex: when the re-read after an earlier switch comes back last, the later switch's lock stays", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([codexOfficial])
    await panelLoaded({ codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"] })
    await renderSettings("Codex CLI")
    expect(managedNotice()).not.toContain("and the model")

    const first = deferred<AcpAgentInfo[]>()
    vi.mocked(acpListAgents).mockImplementationOnce(() => first.promise)
    await panelLoaded({ codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"] })
    const second = deferred<AcpAgentInfo[]>()
    vi.mocked(acpListAgents).mockImplementationOnce(() => second.promise)
    await panelLoaded({ codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"] })

    await act(async () => second.resolve([codex]))
    await waitFor(() => expect(managedNotice()).toContain("and the model"))

    await act(async () => first.resolve([codexOfficial]))
    await settle()
    expect(managedNotice()).toContain("and the model")
    for (const star of (await codexModelList()).stars)
      expect(star).toHaveProperty("disabled", true)
  })

  it("Codex: when the re-read after an earlier switch comes back last, the later switch's unlock stays", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([codex])
    await panelLoaded({ codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"] })
    await renderSettings("Codex CLI")
    expect(managedNotice()).toContain("and the model")

    const first = deferred<AcpAgentInfo[]>()
    vi.mocked(acpListAgents).mockImplementationOnce(() => first.promise)
    await panelLoaded({ codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"] })
    const second = deferred<AcpAgentInfo[]>()
    vi.mocked(acpListAgents).mockImplementationOnce(() => second.promise)
    await panelLoaded({ codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"] })

    await act(async () => second.resolve([codexOfficial]))
    await waitFor(() => expect(managedNotice()).not.toContain("and the model"))

    await act(async () => first.resolve([codex]))
    await settle()
    expect(managedNotice()).not.toContain("and the model")
    for (const star of (await codexModelList()).stars)
      expect(star).toHaveProperty("disabled", false)
  })

  // The read-only fields show the draft, the lock follows the file: a switch
  // above has to bring a draft nobody touched along with the file.
  it("Codex: once a switch above locks it, the read-only config.toml shows the file CoTeam wrote", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([codexOwnProvider])
    await panelLoaded(null)
    await renderSettings("Codex CLI")
    expect(rawCodexToml().readOnly).toBe(false)

    vi.mocked(acpListAgents).mockResolvedValue([codex])
    await panelLoaded({ codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"] })
    await waitFor(() => expect(managedNotice()).toContain("and the model"))

    expect(rawCodexToml().readOnly).toBe(true)
    expect(rawCodexToml().value).toBe(codex.codex_config_toml)
  })

  it("Codex: the read-only config.toml keeps following the file switch after switch", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([codexOwnProvider])
    await panelLoaded(null)
    await renderSettings("Codex CLI")

    vi.mocked(acpListAgents).mockResolvedValue([codex])
    await panelLoaded({ codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"] })
    await waitFor(() =>
      expect(rawCodexToml().value).toBe(codex.codex_config_toml)
    )

    vi.mocked(acpListAgents).mockResolvedValue([codexOtherRelay])
    await panelLoaded({ codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"] })
    await waitFor(() =>
      expect(rawCodexToml().value).toBe(codexOtherRelay.codex_config_toml)
    )
  })

  it("Codex: when the re-read after an earlier switch comes back last, the read-only config.toml stays on the later switch's file", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([codexOwnProvider])
    await panelLoaded(null)
    await renderSettings("Codex CLI")

    const first = deferred<AcpAgentInfo[]>()
    vi.mocked(acpListAgents).mockImplementationOnce(() => first.promise)
    await panelLoaded({ codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"] })
    const second = deferred<AcpAgentInfo[]>()
    vi.mocked(acpListAgents).mockImplementationOnce(() => second.promise)
    await panelLoaded({ codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"] })

    await act(async () => second.resolve([codex]))
    await waitFor(() =>
      expect(rawCodexToml().value).toBe(codex.codex_config_toml)
    )

    await act(async () => first.resolve([codexOfficial]))
    await settle()
    expect(rawCodexToml().value).toBe(codex.codex_config_toml)
  })

  it("Claude: after a switch above, the read-only endpoint shows the new account's", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([claude])
    await panelLoaded({
      claude_code: ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"],
    })
    await renderSettings()
    expect(claudeEndpoint().readOnly).toBe(true)
    expect(claudeEndpoint().value).toBe("https://relay.example.com")

    vi.mocked(acpListAgents).mockResolvedValue([claudeOtherRelay])
    await panelLoaded({
      claude_code: ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"],
    })

    await waitFor(() =>
      expect(claudeEndpoint().value).toBe("https://relay-b.example.com")
    )
    expect(claudeEndpoint().readOnly).toBe(true)
  })

  it("Grok: after a switch above, the locked model shows the new account's", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([grok])
    await panelLoaded({ grok: ["XAI_API_KEY", "GROK_HOME"] })
    await renderSettings("Grok")
    expect(screen.getByDisplayValue("grok-4.5")).toHaveProperty(
      "disabled",
      true
    )

    vi.mocked(acpListAgents).mockResolvedValue([grokOtherModel])
    await panelLoaded({ grok: ["XAI_API_KEY", "GROK_HOME"] })

    await waitFor(() =>
      expect(screen.getByDisplayValue("grok-5")).toHaveProperty(
        "disabled",
        true
      )
    )
    expect(screen.queryByDisplayValue("grok-4.5")).toBeNull()
  })

  it("Codex: what the employee typed and did not save survives a switch above", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([codexOwnProvider])
    await panelLoaded(null)
    await renderSettings("Codex CLI")
    const typed = `${codexOwnProvider.codex_config_toml}approval_policy = "never"\n`
    fireEvent.change(rawCodexToml(), { target: { value: typed } })
    expect(rawCodexToml().value).toBe(typed)

    vi.mocked(acpListAgents).mockResolvedValue([codex])
    await panelLoaded({ codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"] })
    await waitFor(() => expect(managedNotice()).toContain("and the model"))

    expect(rawCodexToml().value).toBe(typed)
  })

  it("Codex: while CoTeam's model is in force no model is starred as the default", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([
      { ...codex, codex_model_catalog: customisedList },
    ])
    await panelLoaded({ codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"] })
    await renderSettings("Codex CLI")
    await screen.findByDisplayValue("abg-custom")
    showCoteamConfig()

    expect(
      screen.queryAllByRole("button", { name: "Default model" })
    ).toHaveLength(0)
  })

  it("Codex: with a provider of the employee's own, the list's default is starred", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([
      { ...codexOwnProvider, codex_model_catalog: customisedList },
    ])
    await panelLoaded({ codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"] })
    await renderSettings("Codex CLI")
    await screen.findByDisplayValue("abg-custom")

    expect(
      screen.getAllByRole("button", { name: "Default model" })
    ).toHaveLength(1)
  })

  it("outside the portal nothing is locked and nothing is said", async () => {
    await panelLoaded(null)
    await renderSettings()

    expect(screen.queryByTestId("cowork-managed-env")).toBeNull()
    expect(
      screen.getByPlaceholderText("https://api.example.com")
    ).toHaveProperty("readOnly", false)
    expect(screen.getByPlaceholderText("sk-...")).toHaveProperty(
      "readOnly",
      false
    )
  })
})
