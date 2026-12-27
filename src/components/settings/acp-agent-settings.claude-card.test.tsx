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
import { toast } from "sonner"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  acpClaudeCcrStatus,
  acpListAgents,
  acpUpdateAgentConfig,
  acpUpdateAgentEnv,
  acpUpdateClaudeModelPicker,
  codexBundledCatalog,
  listModelProviders,
} from "@/lib/api"
import type {
  ClaudeEnvRow,
  ClaudeExpected,
  ClaudeSettingsSave,
  ClaudeSettingsView,
} from "@/lib/claude-settings-api"
import { aiAccounts, selfCcr } from "@/lib/cowork/ai-accounts"
import { resetCoworkInfoForTests } from "@/lib/cowork/info"
import { leaveWithGuard } from "@/lib/leave-guard"
import type { AcpAgentInfo, ModelProviderInfo } from "@/lib/types"
import { AcpAgentSettings } from "./acp-agent-settings"

// Settings → Agents → Claude Code on a server that has the settings endpoints:
// one card in place of the launcher, the variables text and the native JSON.
// The rules behind a view and a save are the server's
// (`commands/claude_settings.rs`); here, what is shown and what is sent.

const transport = vi.hoisted(() => ({
  call: vi.fn(),
  features: ["claude_settings"] as string[],
  agentsUpdated: null as (() => void) | null,
}))
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getTransport: () => ({
    call: transport.call,
    subscribe: async (event: string, handler: () => void) => {
      if (event === "app://acp-agents-updated") {
        transport.agentsUpdated = handler
      }
      return () => {}
    },
    onServerInfo: (tell: (info: object) => void) => {
      tell({
        apiVersion: 1,
        minDesktopVersion: "0.0.0",
        features: transport.features,
      })
      return () => {}
    },
  }),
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
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  }),
}))

const HOME = "/home/test"
const RELAY_FILE = `${HOME}/.claudr/settings.json`
const OFFICIAL_FILE = `${HOME}/.claude/settings.json`
const CCR = `${HOME}/.claude-relay/bin/ccr`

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
  // What the list has merged, the settings file's values included.
  env: { FROM_FILE: "file" },
  config_json: null,
  config_file_path: null,
  model_provider_id: null,
  host_tools_agent_mode: false,
  custom_source: null,
  icon_url: null,
} as unknown as AcpAgentInfo

const codex = {
  ...claude,
  agent_type: "codex",
  name: "Codex CLI",
  registry_id: "codex-acp",
  env: { OPENAI_BASE_URL: "https://relay.example.com/v1", MINE: "1" },
  codex_auth_json: JSON.stringify({ OPENAI_API_KEY: "********" }),
  codex_config_toml: "",
} as unknown as AcpAgentInfo

const row = (
  name: string,
  value: string,
  over: Partial<ClaudeEnvRow> = {}
): ClaudeEnvRow => ({
  name,
  value,
  source: "workbench",
  hidden: null,
  managed: false,
  leftover: false,
  badName: false,
  ...over,
})

const LAUNCH_ROWS = [
  row("CLAUDE_CODE_EXECUTABLE", CCR, { managed: true }),
  row("CLAUDE_CONFIG_DIR", `${HOME}/.claudr`, { managed: true }),
]

const HEADER = "CLAUDE_CODE_ATTRIBUTION_HEADER"
const TRAFFIC = "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"

const relayView = (
  over: Partial<ClaudeSettingsView> = {}
): ClaudeSettingsView => ({
  relay: true,
  configFile: RELAY_FILE,
  configFileProblem: null,
  configJson: JSON.stringify({ language: "a" }, null, 2),
  env: [
    ...LAUNCH_ROWS,
    row(HEADER, "1"),
    row("HTTPS_PROXY", "http://proxy.example:8080"),
    row("ANTHROPIC_DEFAULT_SONNET_MODEL", "claude-sonnet-5-6"),
    row("MCP_TIMEOUT", "60000", { source: "config_file", hidden: "30000" }),
    row("MY_SERVICE_TOKEN", "********"),
  ],
  officialFile: OFFICIAL_FILE,
  unused: [],
  ...over,
})

/** A machine without a portal. */
const localView = (env: ClaudeEnvRow[] = []): ClaudeSettingsView =>
  relayView({
    relay: false,
    configFile: OFFICIAL_FILE,
    configJson: "{}",
    env: [row(HEADER, "1"), row(TRAFFIC, "0"), ...env],
  })

const accounts = (managedEnv: Record<string, string[]> | null) => ({
  name: "wang",
  clis: { claude: "2.1.0", codex: "0.1.0", grok: "0.1.0" },
  managedEnv,
  tools: [
    {
      kind: "claude",
      label: "Claude Code",
      current: "a1",
      oauth: { supported: true, loggedIn: false },
      accounts: [
        {
          id: "a1",
          name: "Company gateway",
          preset: null,
          auth: "api_key",
          keyField: null,
          baseUrl: "https://gw.example.com",
          key: { set: true, hint: "sk-…c1" },
          model: "glm-4.6",
          models: [],
          env: [],
          current: true,
        },
      ],
    },
  ],
})
const CLAUDE_NAMES = ["CLAUDE_CODE_EXECUTABLE", "CLAUDE_CONFIG_DIR"]

let view: ClaudeSettingsView
let saves: ClaudeSettingsSave[]
/** What the next save answers with; the view as it is by default. */
let onSave: (
  save: ClaudeSettingsSave
) => ClaudeSettingsView | Promise<ClaudeSettingsView>

async function inPortal(
  managedEnv: Record<string, string[]> | null,
  ccrEnabled: boolean
) {
  await act(async () => {
    transport.call.mockResolvedValueOnce(accounts(managedEnv))
    await aiAccounts()
    transport.call.mockResolvedValueOnce({
      installed: true,
      version: "2.1.354",
      loggedIn: true,
      enabled: ccrEnabled,
      configured: true,
      binding: { by: "self", email: "li@example.com", admin: null },
    })
    await selfCcr()
  })
}

async function open(name = "Claude Code") {
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <AcpAgentSettings />
    </NextIntlClientProvider>
  )
  await screen.findByRole("heading", { name })
}

const envRow = (name: string) => screen.getByTestId(`claude-env-${name}`)
const inRow = (name: string, button: string) =>
  within(envRow(name)).getByRole("button", { name: `${button} ${name}` })
const switches = () =>
  within(screen.getByTestId("claude-switches")).getAllByRole("switch")
const saveButton = () => screen.getByRole("button", { name: "Save" })
const configBox = () =>
  screen.getByRole("textbox", {
    name: "Claude Code settings file",
  }) as HTMLTextAreaElement
const type = (element: Element, value: string) =>
  fireEvent.change(element, { target: { value } })
const flip = (name: string) =>
  fireEvent.click(screen.getByRole("switch", { name }))
const press = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }))
const question = () => screen.queryByRole("alertdialog")
/** A question takes no click right after it came up (`ask-dialog.tsx`). */
async function answer(name: string) {
  const asked = await screen.findByRole("alertdialog")
  await act(() => new Promise((resolve) => setTimeout(resolve, 320)))
  fireEvent.click(within(asked).getByRole("button", { name }))
}
const bar = () => screen.getByTestId("claude-save-bar")
async function saveAll() {
  const before = saves.length
  fireEvent.click(saveButton())
  await waitFor(() => expect(saves.length).toBe(before + 1))
  await waitFor(() => expect(toast.success).toHaveBeenCalled())
  return saves[before]
}

beforeEach(async () => {
  cleanup()
  resetCoworkInfoForTests(null)
  vi.mocked(toast.success).mockClear()
  vi.mocked(toast.error).mockClear()
  vi.mocked(toast.info).mockClear()
  vi.mocked(acpUpdateAgentEnv).mockClear()
  vi.mocked(acpUpdateAgentConfig).mockClear()
  vi.mocked(acpUpdateClaudeModelPicker).mockReset().mockResolvedValue(0)
  vi.mocked(acpListAgents).mockReset().mockResolvedValue([claude])
  vi.mocked(listModelProviders).mockResolvedValue([])
  vi.mocked(codexBundledCatalog).mockResolvedValue([])
  vi.mocked(acpClaudeCcrStatus).mockResolvedValue({
    installed: true,
    executable: CCR,
    config_dir: `${HOME}/.claudr`,
  })
  transport.features = ["claude_settings"]
  transport.agentsUpdated = null
  view = relayView()
  saves = []
  onSave = () => view
  transport.call
    .mockReset()
    .mockImplementation(async (command: string, args: unknown) => {
      if (command === "claude_settings_view") return view
      if (command === "claude_settings_save") {
        const { save } = args as { save: ClaudeSettingsSave }
        saves.push(save)
        view = await onSave(save)
        return { view, staleSessions: 0 }
      }
      return new Promise(() => {})
    })
  // Neither accounts nor ccr of another test.
  await act(async () => {
    transport.call.mockResolvedValueOnce({ tools: [], managedEnv: null })
    await aiAccounts()
    transport.call.mockResolvedValueOnce({})
    await selfCcr()
  })
})

describe("Claude Code behind the portal, on ccr", () => {
  beforeEach(() => inPortal({ claude_code: CLAUDE_NAMES }, true))

  it("shows the account in one line, a row per variable and the file in use; nothing that ccr ignores", async () => {
    await open()
    const account = await screen.findByTestId("cowork-managed-account")
    expect(account.textContent).toContain("ccr 2.1.354")
    expect(account.textContent).toContain("li@example.com")
    expect(account.textContent).not.toContain(CCR)
    fireEvent.click(
      within(account).getByRole("button", {
        name: "Variables CoTeam wrote: 2",
      })
    )
    expect(account.textContent).toContain(CCR)

    expect(envRow("HTTPS_PROXY").textContent).toContain(
      "http://proxy.example:8080"
    )
    expect(envRow("ANTHROPIC_DEFAULT_SONNET_MODEL").textContent).toMatch(
      /Default Sonnet Model.*ANTHROPIC_DEFAULT_SONNET_MODEL.*claude-sonnet-5-6/
    )
    expect(envRow("MCP_TIMEOUT").textContent).toContain("Settings file")
    expect(envRow("MCP_TIMEOUT").textContent).toContain(
      "The stored value 30000 is not in effect"
    )
    expect(envRow("MY_SERVICE_TOKEN").textContent).toContain("••••••••")
    expect(screen.queryByTestId("claude-env-CLAUDE_CONFIG_DIR")).toBeNull()

    expect(screen.getByTestId("claude-config-file").textContent).toContain(
      "~/.claudr/settings.json"
    )
    expect(JSON.parse(configBox().value)).toEqual({ language: "a" })
    // Braces and paths read left to right on an Arabic page too.
    expect(configBox()).toHaveAttribute("dir", "ltr")
    expect(screen.getByTitle(RELAY_FILE)).toHaveAttribute("dir", "ltr")

    // Fields without an effect here, and the panels this takes the place of.
    for (const gone of ["API URL", "API Key", "Auth Mode", "Launcher"]) {
      expect(screen.queryByText(gone)).toBeNull()
    }
    expect(switches()).toHaveLength(3)
    expect(screen.queryByPlaceholderText(/^KEY1=VALUE1/)).toBeNull()
    expect(screen.queryByText("Native JSON Config")).toBeNull()
    expect(screen.queryByTestId("claude-leftover")).toBeNull()
    expect(screen.queryByTestId("claude-unused")).toBeNull()
    expect(saveButton()).toBeDisabled()
  })

  it("sends what was changed and nothing else", async () => {
    await open()
    await screen.findByTestId("claude-env-table")
    fireEvent.click(inRow("HTTPS_PROXY", "Edit"))
    type(screen.getByLabelText("Value of HTTPS_PROXY"), "http://other.example")
    fireEvent.click(inRow("ANTHROPIC_DEFAULT_SONNET_MODEL", "Remove"))
    fireEvent.click(inRow("MCP_TIMEOUT", "Use it instead"))
    expect(envRow("MCP_TIMEOUT").textContent).toContain("30000")
    expect(envRow("MCP_TIMEOUT").textContent).not.toContain("60000")
    fireEvent.click(screen.getByRole("button", { name: "Add" }))
    type(screen.getByLabelText("Variable name"), "NEW_ONE")
    type(screen.getByLabelText("Value"), "1")
    flip("Show Claude's thinking summaries")

    view = relayView({ env: [...LAUNCH_ROWS, row("NEW_ONE", "1")] })
    expect(await saveAll()).toEqual({
      configFile: RELAY_FILE,
      env: [
        {
          action: "set",
          name: "HTTPS_PROXY",
          value: "http://other.example",
        },
        { action: "remove", name: "ANTHROPIC_DEFAULT_SONNET_MODEL" },
        { action: "useStored", name: "MCP_TIMEOUT" },
        {
          action: "set",
          name: "CLAUDE_CODE_THINKING_DISPLAY",
          value: "summarized",
        },
        { action: "set", name: "NEW_ONE", value: "1" },
      ],
    })
    // The page is what the server answered, with nothing left to save.
    await waitFor(() => expect(saveButton()).toBeDisabled())
    expect(envRow("NEW_ONE")).toBeVisible()
    expect(screen.queryByLabelText("Variable name")).toBeNull()
    expect(screen.queryByTestId("claude-env-HTTPS_PROXY")).toBeNull()
    // The old endpoints take whole environments and files.
    expect(acpUpdateAgentEnv).not.toHaveBeenCalled()
    expect(acpUpdateAgentConfig).not.toHaveBeenCalled()
  })

  it("a change taken back is not sent: Undo, Escape, a switch flipped twice", async () => {
    await open()
    await screen.findByTestId("claude-env-table")
    fireEvent.click(inRow("HTTPS_PROXY", "Remove"))
    expect(saveButton()).toBeEnabled()
    fireEvent.click(inRow("HTTPS_PROXY", "Undo"))
    expect(saveButton()).toBeDisabled()

    fireEvent.click(inRow("HTTPS_PROXY", "Edit"))
    const input = screen.getByLabelText("Value of HTTPS_PROXY")
    type(input, "x")
    expect(saveButton()).toBeEnabled()
    fireEvent.keyDown(input, { key: "Escape" })
    expect(envRow("HTTPS_PROXY").textContent).toContain("proxy.example")
    expect(saveButton()).toBeDisabled()

    const header = "Send attribution/billing identifier to the API"
    expect(screen.getByRole("switch", { name: header })).toBeChecked()
    flip(header)
    expect(saveButton()).toBeEnabled()
    flip(header)
    expect(saveButton()).toBeDisabled()
    flip(header)
    expect((await saveAll()).env).toEqual([
      { action: "set", name: HEADER, value: "0" },
    ])
  })

  it("a secret kept by the server is replaced, never edited", async () => {
    await open()
    await screen.findByTestId("claude-env-table")
    fireEvent.click(inRow("MY_SERVICE_TOKEN", "Edit"))
    const input = screen.getByLabelText(
      "Value of MY_SERVICE_TOKEN"
    ) as HTMLInputElement
    expect(input.type).toBe("password")
    expect(input.value).toBe("")
    expect(saveButton()).toBeDisabled()
    type(input, "new-secret")
    expect((await saveAll()).env).toEqual([
      { action: "set", name: "MY_SERVICE_TOKEN", value: "new-secret" },
    ])
  })

  it("pasted lines become a row each; a value without a name cannot be saved", async () => {
    await open()
    await screen.findByTestId("claude-env-table")
    fireEvent.click(screen.getByRole("button", { name: "Add" }))
    fireEvent.paste(screen.getByLabelText("Variable name"), {
      clipboardData: { getData: () => "A_ONE=1\nexport B_TWO=x=y\n" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Add" }))
    type(screen.getAllByLabelText("Value")[2], "orphan")
    expect(saveButton()).toBeDisabled()
    type(screen.getAllByLabelText("Variable name")[2], "C_THREE")
    expect((await saveAll()).env).toEqual([
      { action: "set", name: "A_ONE", value: "1" },
      { action: "set", name: "B_TWO", value: "x=y" },
      { action: "set", name: "C_THREE", value: "orphan" },
    ])
  })

  it("the earlier account's values: named, kept or dropped at once, other edits left alone", async () => {
    // By name, as the server lists them.
    const leftover = [
      row("ANTHROPIC_DEFAULT_HAIKU_MODEL", "glm-4.6-air", { leftover: true }),
      row("ANTHROPIC_MODEL", "glm-4.6", { leftover: true }),
    ]
    view = relayView({ env: [...relayView().env, ...leftover] })
    await open()
    const bar = await screen.findByTestId("claude-leftover")
    expect(bar.textContent).toContain(
      "Values from the earlier account “Company gateway” are still in effect"
    )
    // The main model first, as in the page's fields.
    expect(bar.textContent).toMatch(
      /Main Model.*glm-4\.6.*Default Haiku Model.*glm-4\.6-air/
    )
    // Not in the table as well.
    expect(screen.queryByTestId("claude-env-ANTHROPIC_MODEL")).toBeNull()

    fireEvent.click(inRow("HTTPS_PROXY", "Remove"))
    onSave = () => relayView()
    fireEvent.click(within(bar).getByRole("button", { name: "Remove them" }))
    await waitFor(() =>
      expect(screen.queryByTestId("claude-leftover")).toBeNull()
    )
    expect(saves).toEqual([
      {
        configFile: RELAY_FILE,
        env: [
          { action: "remove", name: "ANTHROPIC_DEFAULT_HAIKU_MODEL" },
          { action: "remove", name: "ANTHROPIC_MODEL" },
        ],
      },
    ])
    expect(inRow("HTTPS_PROXY", "Undo")).toBeVisible()
    expect(saveButton()).toBeEnabled()
  })

  it("keeping them makes them rows like any other", async () => {
    view = relayView({
      env: [row("ANTHROPIC_MODEL", "other-model", { leftover: true })],
    })
    await open()
    const bar = await screen.findByTestId("claude-leftover")
    // Not a value of the account named above: no name to give.
    expect(bar.textContent).toContain(
      "Values from an earlier account are still in effect"
    )
    onSave = () => relayView({ env: [row("ANTHROPIC_MODEL", "other-model")] })
    fireEvent.click(within(bar).getByRole("button", { name: "Keep" }))
    expect(
      await screen.findByTestId("claude-env-ANTHROPIC_MODEL")
    ).toBeVisible()
    expect(saves[0].env).toEqual([{ action: "keep", name: "ANTHROPIC_MODEL" }])
  })

  it("what ccr does not use from ~/.claude: only the ticked ones come over, the text being edited stays", async () => {
    const unused = [
      { path: "permissions.deny", value: ["Bash(rm:*)"], problem: null },
      { path: "language", value: "b", problem: null },
      { path: "env.MY_TOKEN", value: "********", problem: null },
    ]
    view = relayView({ configJson: "{}", unused })
    await open()
    const bar = await screen.findByTestId("claude-unused")
    expect(bar.textContent).toContain(
      "3 settings in ~/.claude/settings.json are not used by ccr"
    )
    expect(bar.textContent).toContain("Bash(rm:*)")
    const take = within(bar).getByRole("button", { name: "Bring over" })
    expect(take).toBeDisabled()

    type(configBox(), '{ "model": "mine" }')
    fireEvent.click(
      within(bar).getByRole("checkbox", { name: "permissions.deny" })
    )
    onSave = ({ take }) =>
      relayView({
        configJson: JSON.stringify({ permissions: { deny: ["Bash(rm:*)"] } }),
        unused: unused.filter((one) => !take?.includes(one.path)),
      })
    fireEvent.click(take)
    await waitFor(() =>
      expect(JSON.parse(configBox().value)).toEqual({
        permissions: { deny: ["Bash(rm:*)"] },
        model: "mine",
      })
    )
    expect(saves).toEqual([
      { configFile: RELAY_FILE, take: ["permissions.deny"] },
    ])

    onSave = () => relayView({ unused: [] })
    fireEvent.click(
      within(screen.getByTestId("claude-unused")).getByRole("button", {
        name: "Not needed",
      })
    )
    await waitFor(() =>
      expect(screen.queryByTestId("claude-unused")).toBeNull()
    )
    expect(saves[1]).toEqual({
      configFile: RELAY_FILE,
      dismiss: ["language", "env.MY_TOKEN"],
    })
  })

  it("a value Claude Code would not accept: listed with the reason, cannot be ticked", async () => {
    const wrong = (
      path: string,
      value: unknown,
      at: string,
      ...expected: ClaudeExpected[]
    ) => ({ path, value, problem: { at, expected } })
    view = relayView({
      unused: [
        { path: "language", value: "b", problem: null },
        wrong("model", 5, "", { kind: "string", detail: null }),
        wrong("sandbox", {}, "network.allowedDomains[1]", {
          kind: "string",
          detail: null,
        }),
        wrong(
          "permissions.defaultMode",
          "x",
          "",
          { kind: "word", detail: '"plan"' },
          { kind: "word", detail: '"default"' }
        ),
        wrong("skillListingMaxDescChars", 0, "", {
          kind: "integer",
          detail: "≥ 1",
        }),
        wrong("strictKnownMarketplaces", [{}], "[0]"),
      ],
    })
    await open()
    const bar = await screen.findByTestId("claude-unused")
    const line = (path: string) =>
      within(bar).getByRole("checkbox", { name: path }).closest("label")!
    for (const [path, reason] of [
      ["model", "Not valid: this should be text"],
      ["sandbox", "Not valid: network.allowedDomains[1] should be text"],
      ["permissions.defaultMode", 'this should be "plan" / "default"'],
      ["skillListingMaxDescChars", "this should be a whole number ≥ 1"],
      ["strictKnownMarketplaces", "Cannot be checked here."],
    ]) {
      expect(line(path).textContent).toContain(reason)
      const box = within(bar).getByRole("checkbox", { name: path })
      expect(box).toBeDisabled()
      fireEvent.click(box)
      expect(box).not.toBeChecked()
    }
    expect(line("language").textContent).toBe("languageb")

    fireEvent.click(within(bar).getByRole("checkbox", { name: "language" }))
    onSave = () => relayView({ unused: [] })
    fireEvent.click(within(bar).getByRole("button", { name: "Bring over" }))
    await waitFor(() =>
      expect(screen.queryByTestId("claude-unused")).toBeNull()
    )
    expect(saves).toEqual([{ configFile: RELAY_FILE, take: ["language"] }])
  })

  it("a name no variable can have is marked, and can only be removed", async () => {
    view = relayView({
      env: [row("BAD NAME", "1", { badName: true }), row("GOOD", "2")],
    })
    await open()
    const bad = await screen.findByTestId("claude-env-BAD NAME")
    const note = "Not a valid variable name; skipped when a session starts"
    expect(bad.textContent).toContain(note)
    expect(screen.getByTestId("claude-env-GOOD").textContent).not.toContain(
      note
    )
    expect(within(bad).queryByRole("button", { name: /Edit/ })).toBeNull()
    expect(inRow("GOOD", "Edit")).toBeVisible()
    fireEvent.click(inRow("BAD NAME", "Remove"))
    expect(screen.getByTestId("claude-env-BAD NAME").textContent).not.toContain(
      note
    )
    expect((await saveAll()).env).toEqual([
      { action: "remove", name: "BAD NAME" },
      { action: "set", name: "CLAUDE_CODE_ATTRIBUTION_HEADER", value: "0" },
    ])
  })

  it("the settings file: text that does not parse is named and not saved; an env in it goes to the rows", async () => {
    await open()
    await screen.findByTestId("claude-config-file")
    type(configBox(), '{ "language": ')
    expect(configBox()).toHaveAttribute("aria-invalid", "true")
    expect(saveButton()).toBeDisabled()
    type(configBox(), "[]")
    expect(
      screen.getByText(
        enMessages.AcpAgentSettings.errors.nativeJsonMustBeObject
      )
    ).toBeVisible()
    type(configBox(), '{ "model": "m", "env": { "PASTED": "1" } }')
    const save = await saveAll()
    expect(JSON.parse(save.configJson!)).toEqual({ language: null, model: "m" })
    expect(save.env).toEqual([{ action: "set", name: "PASTED", value: "1" }])
  })

  it("a file that cannot be read has no box to type in", async () => {
    view = relayView({ configJson: null, configFileProblem: "line 3: oops" })
    await open()
    const file = await screen.findByTestId("claude-config-file")
    expect(file.textContent).toContain("line 3: oops")
    expect(within(file).queryByRole("textbox")).toBeNull()
  })

  it("a refused save says why in the page's language, and nothing typed is lost", async () => {
    await open()
    await screen.findByTestId("claude-env-table")
    fireEvent.click(screen.getByRole("button", { name: "Add" }))
    type(screen.getByLabelText("Variable name"), "ANTHROPIC_API_KEY")
    type(screen.getByLabelText("Value"), "sk-x")
    onSave = () =>
      Promise.reject({
        code: "invalid_input",
        message: "raw english",
        i18n_key: "claudeSettings.noEffect",
        i18n_params: { name: "ANTHROPIC_API_KEY" },
      })
    fireEvent.click(saveButton())
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(vi.mocked(toast.error).mock.calls[0]).toEqual([
      "Not saved",
      {
        description:
          "ANTHROPIC_API_KEY has no effect with ccr, which drops it.",
      },
    ])
    expect(screen.getByLabelText("Variable name")).toHaveValue(
      "ANTHROPIC_API_KEY"
    )
    expect(saveButton()).toBeEnabled()
  })

  it("the agent's switch is saved alone: not with the values the list merged", async () => {
    await open()
    await screen.findByTestId("claude-env-table")
    fireEvent.click(inRow("HTTPS_PROXY", "Remove"))
    fireEvent.click(screen.getByTitle("Click to disable Claude Code"))
    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0]).toEqual({ configFile: null, enabled: false })
    expect(acpUpdateAgentEnv).not.toHaveBeenCalled()
    expect(inRow("HTTPS_PROXY", "Undo")).toBeVisible()
  })

  it("read again when something else saved, or CoTeam switched the account: edits stay, but not the text of the file before", async () => {
    await open()
    await screen.findByTestId("claude-env-table")
    fireEvent.click(inRow("HTTPS_PROXY", "Remove"))
    type(configBox(), '{ "language": "mine" }')
    view = relayView({ env: [...relayView().env, row("ELSEWHERE", "1")] })
    act(() => transport.agentsUpdated?.())
    expect(await screen.findByTestId("claude-env-ELSEWHERE")).toBeVisible()
    expect(JSON.parse(configBox().value)).toEqual({ language: "mine" })
    expect(toast.info).not.toHaveBeenCalled()

    // ccr switched off above.
    view = relayView({
      relay: false,
      configFile: OFFICIAL_FILE,
      configJson: '{"language":"official"}',
    })
    await inPortal({ claude_code: CLAUDE_NAMES }, false)
    await waitFor(() =>
      expect(JSON.parse(configBox().value)).toEqual({ language: "official" })
    )
    expect(toast.info).toHaveBeenCalledTimes(1)
    expect(inRow("HTTPS_PROXY", "Undo")).toBeVisible()
  })

  it("edits are still there after a look at another agent", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([claude, codex])
    await open()
    await screen.findByTestId("claude-env-table")
    fireEvent.click(inRow("HTTPS_PROXY", "Remove"))
    const pick = (type: string) =>
      fireEvent.click(
        document.querySelector<HTMLElement>(`[data-agent-type="${type}"]`)!
      )
    pick("codex")
    await screen.findByRole("heading", { name: "Codex CLI" })
    expect(screen.queryByTestId("claude-env-table")).toBeNull()
    pick("claude_code")
    await screen.findByTestId("claude-env-table")
    expect(inRow("HTTPS_PROXY", "Undo")).toBeVisible()
  })

  it("ccr is gone from the machine: the card says so", async () => {
    vi.mocked(acpClaudeCcrStatus).mockResolvedValue({
      installed: false,
      executable: CCR,
      config_dir: `${HOME}/.claudr`,
    })
    await open()
    const account = await screen.findByTestId("cowork-managed-account")
    await waitFor(() =>
      expect(account.textContent).toContain(`not found at ${CCR}`)
    )
    expect(account.textContent).toContain("Change above")
  })

  it("settings that could not be read can be asked for again", async () => {
    const answer = transport.call.getMockImplementation()!
    transport.call.mockImplementation((command: string, args: unknown) =>
      command === "claude_settings_view"
        ? Promise.reject(new Error("no answer"))
        : answer(command, args)
    )
    await open()
    expect(await screen.findByText("no answer")).toBeVisible()
    transport.call.mockImplementation(answer)
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(await screen.findByTestId("claude-env-table")).toBeVisible()
  })
})

describe("Claude Code behind the portal, on an AI account", () => {
  it("names the provider, edits ~/.claude/settings.json and has the gateway's fields", async () => {
    const names = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"]
    await inPortal({ claude_code: names }, false)
    view = localView([
      row("ANTHROPIC_BASE_URL", "https://gw.example.com", { managed: true }),
      row("ANTHROPIC_AUTH_TOKEN", "********", { managed: true }),
      row("ANTHROPIC_MODEL", "mine"),
    ])
    await open()
    const account = await screen.findByTestId("cowork-managed-account")
    expect(account.textContent).toContain("Company gateway")
    expect(account.textContent).toContain("gw.example.com · sk-…c1 · glm-4.6")
    expect(screen.getByTestId("claude-config-file").textContent).toContain(
      "~/.claude/settings.json"
    )
    expect(envRow("ANTHROPIC_MODEL")).toBeVisible()
    expect(screen.queryByText("API Key")).toBeNull()
    expect(switches()).toHaveLength(5)

    flip("Disable telemetry or redundant network requests")
    flip("Let Claude list the gateway's Claude models")
    expect((await saveAll()).env).toEqual([
      {
        action: "set",
        name: TRAFFIC,
        value: "1",
      },
      {
        action: "set",
        name: "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
        value: "1",
      },
    ])
  })
})

describe("Claude Code on a machine without a portal", () => {
  const provider = {
    id: 7,
    name: "My provider",
    api_url: "https://provider.example",
    api_key: "provider-key",
    agent_type: "claude_code",
    model: JSON.stringify({ main: "provider-main" }),
  } as unknown as ModelProviderInfo

  const pickMode = async (name: string) => {
    fireEvent.click(screen.getByRole("combobox", { name: "Auth Mode" }))
    fireEvent.click(await screen.findByRole("option", { name }))
  }

  it("has the launcher, the sign-in and the models as fields, and they are not rows as well", async () => {
    view = localView([
      row("ANTHROPIC_BASE_URL", "https://api.example"),
      row("ANTHROPIC_API_KEY", "sk-1"),
      row("ANTHROPIC_MODEL", "m1"),
      row("OTHER", "1"),
    ])
    await open()
    await screen.findByTestId("claude-local-account")
    expect(screen.getByLabelText("API URL")).toHaveValue("https://api.example")
    expect(screen.getByLabelText("API Key")).toHaveValue("sk-1")
    expect(screen.getByLabelText("Main Model")).toHaveValue("m1")
    const rows = screen.getAllByTestId(/^claude-env-[A-Z]/)
    expect(rows.map((one) => one.dataset.testid)).toEqual(["claude-env-OTHER"])

    type(screen.getByLabelText("API URL"), "https://b.example")
    // The key stays under the name it already has.
    type(screen.getByLabelText("API Key"), "sk-2")
    type(screen.getByLabelText("Main Model"), "")
    expect(await saveAll()).toEqual({
      configFile: OFFICIAL_FILE,
      env: [
        {
          action: "set",
          name: "ANTHROPIC_BASE_URL",
          value: "https://b.example",
        },
        { action: "set", name: "ANTHROPIC_API_KEY", value: "sk-2" },
        { action: "remove", name: "ANTHROPIC_MODEL" },
      ],
    })
  })

  it("back to the official sign-in takes the address and every key away", async () => {
    view = localView([
      row("ANTHROPIC_BASE_URL", "https://api.example"),
      row("ANTHROPIC_API_KEY", "sk-1"),
    ])
    await open()
    await screen.findByTestId("claude-local-account")
    await pickMode("Official Subscription")
    expect(screen.queryByLabelText("API URL")).toBeNull()
    // Changing one's mind brings them back.
    await pickMode("Custom Endpoint")
    expect(screen.getByLabelText("API URL")).toHaveValue("https://api.example")
    expect(saveButton()).toBeDisabled()
    await pickMode("Official Subscription")
    expect(await saveAll()).toEqual({
      configFile: OFFICIAL_FILE,
      env: [
        { action: "remove", name: "ANTHROPIC_BASE_URL" },
        { action: "remove", name: "ANTHROPIC_API_KEY" },
      ],
    })
  })

  it("the launcher is two variables; on ccr there is nothing to sign in with", async () => {
    view = localView([row("ANTHROPIC_BASE_URL", "https://api.example")])
    await open()
    await screen.findByTestId("claude-local-account")
    const ccr = screen.getByRole("radio", { name: "ccr" })
    await waitFor(() => expect(ccr).toBeEnabled())
    fireEvent.click(ccr)
    expect(screen.queryByLabelText("API URL")).toBeNull()
    expect(screen.queryByRole("combobox", { name: "Auth Mode" })).toBeNull()
    expect(switches()).toHaveLength(3)
    onSave = () =>
      relayView({ env: LAUNCH_ROWS.map((one) => ({ ...one, managed: false })) })
    // Saved along with the launcher, into the file it was typed for.
    type(configBox(), '{ "language": "b" }')
    const save = await saveAll()
    expect(save).toEqual({
      configFile: OFFICIAL_FILE,
      env: [
        { action: "set", name: "CLAUDE_CODE_EXECUTABLE", value: CCR },
        { action: "set", name: "CLAUDE_CONFIG_DIR", value: `${HOME}/.claudr` },
      ],
      configJson: '{"language":"b"}',
    })
    await waitFor(() =>
      expect(screen.getByTestId("claude-config-file").textContent).toContain(
        "~/.claudr/settings.json"
      )
    )
    // It was saved: nothing was dropped.
    expect(toast.info).not.toHaveBeenCalled()
    expect(screen.queryByTestId("claude-env-CLAUDE_CONFIG_DIR")).toBeNull()
  })

  it("a provider is bound by its id, and unbound with null", async () => {
    vi.mocked(listModelProviders).mockResolvedValue([provider])
    view = localView([row("ANTHROPIC_MODEL", "mine")])
    await open()
    await screen.findByTestId("claude-local-account")
    type(screen.getByLabelText("Main Model"), "typed")
    await pickMode("Model Provider")
    expect(screen.getByLabelText("API URL")).toHaveValue(provider.api_url)
    expect(screen.getByLabelText("Main Model")).toHaveValue("provider-main")
    expect(screen.getByLabelText("Main Model")).toHaveAttribute("readonly")
    // An example in a field that cannot be typed in reads as its value.
    expect(screen.getByLabelText("Default Opus Model")).not.toHaveAttribute(
      "placeholder"
    )
    // The model typed before is the provider's to decide now.
    expect(await saveAll()).toEqual({
      configFile: OFFICIAL_FILE,
      modelProviderId: 7,
    })
    await waitFor(() => expect(saveButton()).toBeDisabled())
    vi.mocked(toast.success).mockClear()
    await pickMode("Official Subscription")
    expect(await saveAll()).toMatchObject({ modelProviderId: null })
  })

  describe("unbinding a provider", () => {
    /** What a bound session gets: the provider's, over the user's own. */
    const bound = (own: Partial<AcpAgentInfo>) => {
      vi.mocked(listModelProviders).mockResolvedValue([provider])
      vi.mocked(acpListAgents).mockResolvedValue([
        { ...claude, model_provider_id: 7, ...own } as AcpAgentInfo,
      ])
    }
    const boundRows = (hidden: string | null) => [
      row("ANTHROPIC_BASE_URL", provider.api_url, { source: "config_file" }),
      row("ANTHROPIC_AUTH_TOKEN", "********", {
        source: "config_file",
        hidden,
      }),
      row("ANTHROPIC_MODEL", "provider-main", { source: "config_file" }),
    ]
    const own_endpoint = {
      env: {
        ANTHROPIC_BASE_URL: "https://mine.example",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "my-opus",
      },
      codex_provider: null,
      codex_model_catalog: null,
    }

    it("gives the user's own address, key and models back", async () => {
      bound({ own_endpoint })
      view = localView(boundRows("********"))
      await open()
      await screen.findByTestId("claude-local-account")
      await pickMode("Custom Endpoint")
      expect(screen.getByLabelText("API URL")).toHaveValue(
        "https://mine.example"
      )
      // A key the server keeps: dots, not the example of an empty field.
      expect(screen.getByLabelText("API Key")).not.toHaveAttribute(
        "placeholder",
        "sk-..."
      )
      expect(screen.getByLabelText("Main Model")).toHaveValue("")
      expect(screen.getByLabelText("Default Opus Model")).toHaveValue("my-opus")
      expect(await saveAll()).toEqual({
        configFile: OFFICIAL_FILE,
        env: [
          { action: "remove", name: "ANTHROPIC_MODEL" },
          {
            action: "set",
            name: "ANTHROPIC_DEFAULT_OPUS_MODEL",
            value: "my-opus",
          },
          {
            action: "set",
            name: "ANTHROPIC_BASE_URL",
            value: "https://mine.example",
          },
          { action: "useStored", name: "ANTHROPIC_AUTH_TOKEN" },
        ],
        modelProviderId: null,
      })
    })

    it("gives them back on the page the provider was bound on as well", async () => {
      vi.mocked(listModelProviders).mockResolvedValue([provider])
      vi.mocked(acpListAgents).mockResolvedValue([claude])
      view = localView([row("ANTHROPIC_BASE_URL", "https://mine.example")])
      await open()
      await screen.findByTestId("claude-local-account")
      await pickMode("Model Provider")
      fireEvent.click(
        screen.getByRole("combobox", { name: "Select Model Provider" })
      )
      fireEvent.click(
        await screen.findByRole("option", { name: /My provider/ })
      )
      // The server keeps them with this save, and only then has them to give.
      bound({ own_endpoint })
      view = localView(boundRows(null))
      expect((await saveAll()).modelProviderId).toBe(7)
      await waitFor(() =>
        expect(screen.getByLabelText("API URL")).toHaveValue(provider.api_url)
      )

      await pickMode("Custom Endpoint")
      expect(screen.getByLabelText("API URL")).toHaveValue(
        "https://mine.example"
      )
      expect(screen.getByLabelText("Default Opus Model")).toHaveValue("my-opus")
    })

    it("leaves the fields empty when nothing was kept", async () => {
      bound({})
      view = localView(boundRows(null))
      await open()
      await screen.findByTestId("claude-local-account")
      await pickMode("Custom Endpoint")
      for (const label of ["API URL", "API Key", "Main Model"]) {
        expect(screen.getByLabelText(label)).toHaveValue("")
      }
      expect(screen.getByLabelText("API Key")).toHaveAttribute(
        "placeholder",
        "sk-..."
      )
      // By way of the official sign-in it is the same.
      await pickMode("Official Subscription")
      expect(screen.getByLabelText("Main Model")).toHaveValue("")
      await pickMode("Custom Endpoint")
      expect(screen.getByLabelText("API URL")).toHaveValue("")
      // Back on the provider nothing is left to save.
      await pickMode("Model Provider")
      expect(screen.getByLabelText("API URL")).toHaveValue(provider.api_url)
      expect(screen.getByLabelText("Main Model")).toHaveValue("provider-main")
      expect(saveButton()).toBeDisabled()

      await pickMode("Official Subscription")
      expect(await saveAll()).toEqual({
        configFile: OFFICIAL_FILE,
        env: [
          { action: "remove", name: "ANTHROPIC_MODEL" },
          { action: "remove", name: "ANTHROPIC_BASE_URL" },
          { action: "remove", name: "ANTHROPIC_AUTH_TOKEN" },
        ],
        modelProviderId: null,
      })
    })
  })

  it("no provider to bind: said so, not saved", async () => {
    view = localView()
    await open()
    await screen.findByTestId("claude-local-account")
    await pickMode("Model Provider")
    fireEvent.click(saveButton())
    expect(toast.error).toHaveBeenCalledWith(
      enMessages.AcpAgentSettings.toasts.modelProviderRequired
    )
    expect(saves).toHaveLength(0)
  })

  it("the extra /model rows of a gateway are saved where they always were", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([
      { ...claude, claude_model_picker: ["a", "b"] } as AcpAgentInfo,
    ])
    view = localView([row("ANTHROPIC_BASE_URL", "https://api.example")])
    await open()
    await screen.findByTestId("claude-local-account")
    fireEvent.click(screen.getByRole("button", { name: /remove a\b/i }))
    // Saving them would drop the text, which cannot be saved like this.
    const { value } = configBox()
    type(configBox(), "{")
    expect(saveButton()).toBeDisabled()
    type(configBox(), value)
    fireEvent.click(saveButton())
    await waitFor(() =>
      expect(acpUpdateClaudeModelPicker).toHaveBeenCalledWith(["b"])
    )
    expect(saves).toHaveLength(0)
    await waitFor(() => expect(saveButton()).toBeDisabled())
    expect(screen.queryByRole("button", { name: /remove a\b/i })).toBeNull()
  })
})

describe("text for a file that changes meanwhile", () => {
  beforeEach(() => inPortal({ claude_code: CLAUDE_NAMES }, true))
  /** The file is `doc` now; the page hears of it, or not. */
  const wrote = (
    doc: object | null,
    over: Partial<ClaudeSettingsView> = {}
  ) => {
    view = relayView({
      configJson: doc && JSON.stringify(doc, null, 2),
      ...over,
    })
  }
  const heard = () => act(async () => transport.agentsUpdated?.())
  const edit = async (doc: object) => {
    await open()
    await screen.findByTestId("claude-config-file")
    type(configBox(), JSON.stringify(doc))
  }

  it("a file that cannot be read for a while keeps the text; the rest can be saved", async () => {
    await edit({ language: "a", mine: 1 })
    const box = configBox()
    wrote(null, { configFileProblem: "line 3: oops" })
    await heard()
    expect(screen.getByText(/line 3: oops/)).toBeVisible()
    // Still the box that is being typed in.
    expect(configBox()).toBe(box)
    type(box, '{ "language": "a", "mine": ')
    expect(bar().textContent).toContain("Unsaved changes")
    expect(saveButton()).toBeDisabled()

    fireEvent.click(inRow("HTTPS_PROXY", "Remove"))
    const save = await saveAll()
    expect(save).toEqual({
      configFile: RELAY_FILE,
      env: [{ action: "remove", name: "HTTPS_PROXY" }],
    })
    await waitFor(() => expect(saveButton()).toBeDisabled())
    expect(configBox().value).toBe('{ "language": "a", "mine": ')
    expect(bar().textContent).toContain("Unsaved changes")

    type(configBox(), '{ "language": "a", "mine": 2 }')
    wrote({ language: "a", theirs: 1 })
    await heard()
    await waitFor(() =>
      expect(JSON.parse(configBox().value)).toEqual({
        language: "a",
        theirs: 1,
        mine: 2,
      })
    )
    expect(screen.queryByText(/line 3: oops/)).toBeNull()
    expect(toast.info).not.toHaveBeenCalled()
  })

  it("found unreadable by the save: not saved, and the text stays", async () => {
    await edit({ language: "mine" })
    wrote(null, { configFileProblem: "line 3: oops" })
    fireEvent.click(saveButton())
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(saves).toEqual([])
    expect(JSON.parse(configBox().value)).toEqual({ language: "mine" })
  })

  it("a rule removed elsewhere is not brought back by a save that did not hear of it", async () => {
    wrote({ permissions: { allow: ["a", "b"] }, n: 1 })
    await edit({ permissions: { allow: ["a", "b", "c"] }, n: 1 })
    wrote({ permissions: { allow: ["b"] }, n: 1 })
    fireEvent.click(saveButton())
    // Changed on both sides: looked at first.
    await waitFor(() =>
      expect(bar().textContent).toContain(
        "Also changed elsewhere: permissions.allow"
      )
    )
    expect(saves).toEqual([])
    const save = await saveAll()
    expect(JSON.parse(save.configJson!)).toEqual({
      permissions: { allow: ["b", "c"] },
    })
    await waitFor(() => expect(bar().textContent).toBe("Save"))
  })

  it("other keys changed elsewhere do not hold up the save", async () => {
    await edit({ language: "mine" })
    wrote({ language: "a", theirs: 1 })
    const save = await saveAll()
    expect(JSON.parse(save.configJson!)).toEqual({ language: "mine" })
  })
})

describe("before something is lost", () => {
  beforeEach(() => inPortal({ claude_code: CLAUDE_NAMES }, true))
  const full = {
    language: "a",
    hooks: { Stop: [{ hooks: [{ type: "command", command: "x" }] }] },
    statusLine: { type: "command", command: "y" },
  }
  const leave = () => {
    const go = vi.fn()
    act(() => leaveWithGuard(go))
    return go
  }

  it("a save that empties the file asks once, and names what goes with it", async () => {
    view = relayView({ configJson: JSON.stringify(full) })
    await open()
    await screen.findByTestId("claude-config-file")
    type(configBox(), "")
    fireEvent.click(saveButton())
    expect((await screen.findByRole("alertdialog")).textContent).toContain(
      "Saving empties ~/.claudr/settings.json and removes hooks, statusLine from ~/.claude/settings.json"
    )
    await answer("Keep editing")
    expect(saves).toEqual([])
    fireEvent.click(saveButton())
    await answer("Clear and save")
    await waitFor(() => expect(saves).toHaveLength(1))
    expect(JSON.parse(saves[0].configJson!)).toEqual({
      language: null,
      hooks: null,
      statusLine: null,
    })
  })

  it("all hooks or the status line gone: asked; a part of them: not", async () => {
    view = relayView({ configJson: JSON.stringify(full) })
    await open()
    await screen.findByTestId("claude-config-file")
    type(configBox(), JSON.stringify({ ...full, hooks: {} }))
    fireEvent.click(saveButton())
    expect((await screen.findByRole("alertdialog")).textContent).toContain(
      "Saving removes all of hooks, from ~/.claude/settings.json too"
    )
    await answer("Keep editing")
    type(
      configBox(),
      JSON.stringify({ ...full, statusLine: { type: "command", command: "z" } })
    )
    const save = await saveAll()
    expect(question()).toBeNull()
    expect(JSON.parse(save.configJson!)).toEqual({
      statusLine: { command: "z" },
    })
  })

  it("without ccr only the one file is named", async () => {
    await inPortal({ claude_code: CLAUDE_NAMES }, false)
    view = { ...localView(), configJson: JSON.stringify(full) }
    await open()
    await screen.findByTestId("claude-config-file")
    type(configBox(), JSON.stringify({ language: "a" }))
    fireEvent.click(saveButton())
    const asked = await screen.findByRole("alertdialog")
    expect(asked.textContent).toContain(
      "Saving removes all of hooks, statusLine"
    )
    expect(asked.textContent).not.toContain("settings.json")
  })

  it("the file changed while the question was open: merged, or looked at first", async () => {
    view = relayView({ configJson: JSON.stringify(full) })
    await open()
    await screen.findByTestId("claude-config-file")
    type(configBox(), JSON.stringify({ language: "a", hooks: full.hooks }))
    fireEvent.click(saveButton())
    await screen.findByRole("alertdialog")
    const wrote = async (doc: object) => {
      view = relayView({ configJson: JSON.stringify(doc) })
      await act(async () => transport.agentsUpdated?.())
      // Behind the question, where a role is not looked for.
      await waitFor(() =>
        expect(
          screen.getByLabelText<HTMLTextAreaElement>(
            "Claude Code settings file"
          ).value
        ).toContain("theirs")
      )
    }
    await wrote({
      ...full,
      theirs: 1,
      statusLine: { type: "command", command: "newer" },
    })
    await answer("Save anyway")
    await waitFor(() => expect(question()).toBeNull())
    expect(saves).toEqual([])
    expect(bar().textContent).toContain("Also changed elsewhere: statusLine")

    fireEvent.click(saveButton())
    await screen.findByRole("alertdialog")
    await wrote({
      ...full,
      theirs: 2,
      statusLine: { type: "command", command: "newer" },
    })
    await answer("Save anyway")
    await waitFor(() => expect(saves).toHaveLength(1))
    expect(JSON.parse(saves[0].configJson!)).toEqual({ statusLine: null })
  })

  it("leaving with changes asks, whichever agent is looked at; without, it does not", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([claude, codex])
    await open()
    await screen.findByTestId("claude-env-table")
    expect(bar().textContent).toBe("Save")
    expect(bar().className).not.toContain("sticky")
    expect(leave()).toHaveBeenCalled()

    fireEvent.click(inRow("HTTPS_PROXY", "Remove"))
    expect(bar().textContent).toContain("Unsaved changes")
    expect(bar().className).toContain("sticky")
    let go = leave()
    expect((await screen.findByRole("alertdialog")).textContent).toContain(
      "Claude Code"
    )
    await answer("Keep editing")
    expect(go).not.toHaveBeenCalled()
    expect(inRow("HTTPS_PROXY", "Undo")).toBeVisible()

    fireEvent.click(
      document.querySelector<HTMLElement>('[data-agent-type="codex"]')!
    )
    await screen.findByRole("heading", { name: "Codex CLI" })
    go = leave()
    await answer("Leave without saving")
    await waitFor(() => expect(go).toHaveBeenCalledTimes(1))
    expect(leave()).toHaveBeenCalled()
  })

  it("text that cannot be saved is unsaved as well, and so is a value without a name", async () => {
    await open()
    await screen.findByTestId("claude-config-file")
    const { value } = configBox()
    type(configBox(), "{")
    expect(bar().textContent).toContain("Unsaved changes")
    type(configBox(), value)
    expect(bar().textContent).toBe("Save")
    press("Add")
    expect(bar().textContent).toBe("Save")
    type(screen.getByLabelText("Value"), "orphan")
    expect(bar().textContent).toContain("Unsaved changes")
  })

  it("leaving during the save goes once it is saved, and asks when it was not", async () => {
    await open()
    await screen.findByTestId("claude-env-table")
    fireEvent.click(inRow("HTTPS_PROXY", "Remove"))
    let settle: (how: "saved" | "refused") => void = () => {}
    onSave = () =>
      new Promise<ClaudeSettingsView>((resolve, reject) => {
        settle = (how) =>
          how === "saved"
            ? resolve(relayView())
            : reject(new Error("disk full"))
      })
    // The request goes out before the page has drawn that it is saving.
    const underWay = async (count: number) => {
      fireEvent.click(saveButton())
      await waitFor(() => expect(saves).toHaveLength(count))
      await waitFor(() => expect(bar().textContent).toContain("Saving"))
      await act(async () => {})
    }
    await underWay(1)
    let go = leave()
    expect(question()).toBeNull()
    await act(async () => settle("refused"))
    expect(await screen.findByRole("alertdialog")).toBeVisible()
    expect(go).not.toHaveBeenCalled()
    await answer("Keep editing")

    await underWay(2)
    go = leave()
    await act(async () => settle("saved"))
    await waitFor(() => expect(go).toHaveBeenCalledTimes(1))
    expect(question()).toBeNull()
  })
})

describe("the two hardening variables", () => {
  const header = "Send attribution/billing identifier to the API"
  const traffic = "Disable telemetry or redundant network requests"
  const checked = (name: string) => screen.getByRole("switch", { name })
  const unset = (over: Partial<ClaudeSettingsView> = {}) => ({
    ...localView(),
    env: [row("OTHER", "1")],
    ...over,
  })

  it("not set: shown hardened, and written with the first save", async () => {
    view = unset()
    await open()
    await screen.findByTestId("claude-env-table")
    expect(checked(header)).not.toBeChecked()
    expect(checked(traffic)).toBeChecked()
    // Nothing to save by themselves.
    expect(saveButton()).toBeDisabled()
    // The switch at the top and the like are not that save.
    fireEvent.click(screen.getByTitle("Click to disable Claude Code"))
    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0]).toEqual({ configFile: null, enabled: false })

    fireEvent.click(inRow("OTHER", "Remove"))
    expect((await saveAll()).env).toEqual([
      { action: "remove", name: "OTHER" },
      { action: "set", name: HEADER, value: "0" },
      { action: "set", name: TRAFFIC, value: "1" },
    ])
  })

  it("a choice made here is what is written", async () => {
    view = unset()
    await open()
    await screen.findByTestId("claude-env-table")
    flip(header)
    expect(checked(header)).toBeChecked()
    expect((await saveAll()).env).toEqual([
      { action: "set", name: HEADER, value: "1" },
      { action: "set", name: TRAFFIC, value: "1" },
    ])
  })

  it("set, whichever way and wherever: left alone", async () => {
    view = unset({
      env: [
        row("OTHER", "1"),
        row(HEADER, "1"),
        row(TRAFFIC, "0", { source: "config_file" }),
      ],
    })
    await open()
    await screen.findByTestId("claude-env-table")
    expect(checked(header)).toBeChecked()
    expect(checked(traffic)).not.toBeChecked()
    fireEvent.click(inRow("OTHER", "Remove"))
    expect((await saveAll()).env).toEqual([{ action: "remove", name: "OTHER" }])
  })

  it("on ccr only the one it does not drop; in a file that cannot be read they may be set", async () => {
    await inPortal({ claude_code: CLAUDE_NAMES }, true)
    view = relayView({ env: [...LAUNCH_ROWS, row("OTHER", "1")] })
    await open()
    await screen.findByTestId("claude-env-table")
    expect(checked(header)).not.toBeChecked()
    fireEvent.click(inRow("OTHER", "Remove"))
    expect((await saveAll()).env).toEqual([
      { action: "remove", name: "OTHER" },
      { action: "set", name: HEADER, value: "0" },
    ])
    view = relayView({
      env: [...LAUNCH_ROWS, row("OTHER", "1")],
      configJson: null,
      configFileProblem: "oops",
    })
    await act(async () => transport.agentsUpdated?.())
    fireEvent.click(await waitFor(() => inRow("OTHER", "Remove")))
    vi.mocked(toast.success).mockClear()
    expect((await saveAll()).env).toEqual([{ action: "remove", name: "OTHER" }])
  })
})

// The names CoTeam sends are those of the account in use and of every one
// before it. Without ccr the server refuses a change to any of them.
describe("the two hardening variables where an account has set them", () => {
  const header = "Send attribution/billing identifier to the API"
  const traffic = "Disable telemetry or redundant network requests"
  const shown = (name: string) => screen.queryByRole("switch", { name })
  const ACCOUNT = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]
  const portalView = () => ({
    ...localView(),
    env: [
      row("ANTHROPIC_AUTH_TOKEN", "********", { managed: true }),
      row("ANTHROPIC_BASE_URL", "https://gw.example.com", { managed: true }),
      row("OTHER", "1"),
    ],
  })
  const portalInfo = () =>
    resetCoworkInfoForTests({
      product: "CoTeam",
      projectsRoot: null,
      portal: true,
      updateDisabled: true,
    })
  const removeOther = async () => {
    fireEvent.click(inRow("OTHER", "Remove"))
    return (await saveAll()).env
  }
  const removed = { action: "remove", name: "OTHER" }
  /** As `is_managed` of the server without ccr. */
  const refuse = (names: string[]) => {
    onSave = ({ env }) => {
      const name = env?.find((change) => names.includes(change.name))?.name
      return name
        ? Promise.reject(new Error(`${name} is written by CoTeam`))
        : view
    }
  }

  it("an earlier account's: no switch, no default, and the rest is saved", async () => {
    portalInfo()
    await inPortal({ claude_code: [...ACCOUNT, TRAFFIC] }, false)
    refuse([...ACCOUNT, TRAFFIC])
    view = portalView()
    await open()
    await screen.findByTestId("claude-env-table")
    expect(shown(traffic)).toBeNull()
    expect(shown(header)).not.toBeChecked()
    expect(await removeOther()).toEqual([
      removed,
      { action: "set", name: HEADER, value: "0" },
    ])
  })

  it("both of them: only the change is sent", async () => {
    portalInfo()
    await inPortal({ claude_code: [...ACCOUNT, TRAFFIC, HEADER] }, false)
    refuse([...ACCOUNT, TRAFFIC, HEADER])
    view = portalView()
    await open()
    await screen.findByTestId("claude-env-table")
    expect(shown(traffic)).toBeNull()
    expect(shown(header)).toBeNull()
    expect(await removeOther()).toEqual([removed])
  })

  it("on ccr an earlier account's is the user's own again", async () => {
    portalInfo()
    await inPortal({ claude_code: [...CLAUDE_NAMES, HEADER] }, true)
    view = relayView({ env: [...LAUNCH_ROWS, row("OTHER", "1")] })
    await open()
    await screen.findByTestId("claude-env-table")
    expect(shown(header)).not.toBeChecked()
    expect(await removeOther()).toEqual([
      removed,
      { action: "set", name: HEADER, value: "0" },
    ])
  })

  it("on ccr one that is written now is left alone", async () => {
    portalInfo()
    await inPortal({ claude_code: [...CLAUDE_NAMES, HEADER] }, true)
    view = relayView({
      env: [
        ...LAUNCH_ROWS,
        row(HEADER, "", { managed: true }),
        row("OTHER", "1"),
      ],
    })
    await open()
    await screen.findByTestId("claude-env-table")
    expect(shown(header)).toBeNull()
    expect(await removeOther()).toEqual([removed])
  })

  it("while the names are not known there are no defaults, and what is refused later is dropped", async () => {
    portalInfo()
    await inPortal(null, false)
    refuse([...ACCOUNT, TRAFFIC])
    view = portalView()
    await open()
    await screen.findByTestId("claude-env-table")
    expect(await removeOther()).toEqual([removed])

    flip(traffic)
    expect(saveButton()).toBeEnabled()
    // Read again with the names, as a new object.
    view = portalView()
    await inPortal({ claude_code: [...ACCOUNT, TRAFFIC] }, false)
    // Its switch is gone: nothing could take the change back.
    await waitFor(() => expect(saveButton()).toBeDisabled())
    expect(shown(traffic)).toBeNull()
  })
})

describe("a secret in the table", () => {
  const secretView = () =>
    localView([
      row("MY_SERVICE_TOKEN", "sk-1", {
        source: "config_file",
        hidden: "sk-0",
      }),
      row("EMPTY_TOKEN", ""),
      row("MAX_THINKING_TOKENS", "31999"),
      row("CLAUDE_CODE_API_KEY_HELPER_TTL_MS", "5000"),
    ])

  it("can be looked at on a machine without a portal, while it is edited too", async () => {
    view = secretView()
    await open()
    await screen.findByTestId("claude-env-table")
    expect(envRow("MAX_THINKING_TOKENS").textContent).toContain("31999")
    expect(envRow("CLAUDE_CODE_API_KEY_HELPER_TTL_MS").textContent).toContain(
      "5000"
    )
    expect(screen.queryByRole("button", { name: /Show MAX_/ })).toBeNull()

    const secret = envRow("MY_SERVICE_TOKEN")
    expect(secret.textContent).not.toMatch(/sk-/)
    fireEvent.click(inRow("MY_SERVICE_TOKEN", "Show"))
    expect(secret.textContent).toContain("sk-1")
    expect(secret.textContent).toContain("The stored value sk-0")
    fireEvent.click(inRow("MY_SERVICE_TOKEN", "Edit"))
    const input = screen.getByLabelText(
      "Value of MY_SERVICE_TOKEN"
    ) as HTMLInputElement
    expect(input.type).toBe("text")
    fireEvent.click(inRow("MY_SERVICE_TOKEN", "Hide"))
    expect(input.type).toBe("password")
    // The stored one cannot take the place of what is typed now.
    type(input, "sk-2")
    expect(
      within(secret).queryByRole("button", { name: /Use it instead/ })
    ).toBeNull()

    // Empty so far: there is something to show once it is typed.
    const empty = within(envRow("EMPTY_TOKEN"))
    expect(empty.queryByRole("button", { name: /Show/ })).toBeNull()
    fireEvent.click(inRow("EMPTY_TOKEN", "Edit"))
    type(screen.getByLabelText("Value of EMPTY_TOKEN"), "sk-3")
    expect(inRow("EMPTY_TOKEN", "Show")).toBeVisible()

    press("Add")
    type(screen.getByLabelText("Variable name"), "NEW_SECRET")
    const added = screen.getByLabelText("Value") as HTMLInputElement
    type(added, "typed")
    expect(added.type).toBe("password")
    press("Show NEW_SECRET")
    expect(added.type).toBe("text")
  })

  it("stays dots behind the portal", async () => {
    resetCoworkInfoForTests({
      product: "CoTeam",
      projectsRoot: null,
      portal: true,
      updateDisabled: true,
    })
    view = secretView()
    await open()
    await screen.findByTestId("claude-env-table")
    expect(screen.queryByRole("button", { name: /^Show / })).toBeNull()
    expect(envRow("MY_SERVICE_TOKEN").textContent).not.toMatch(/sk-/)
  })
})

describe("reads that overlap", () => {
  it("an answer that comes late is not taken for the newest", async () => {
    await inPortal({ claude_code: CLAUDE_NAMES }, true)
    await open()
    await screen.findByTestId("claude-env-table")
    const answerNow = transport.call.getMockImplementation()!
    const late: ((view: ClaudeSettingsView) => void)[] = []
    transport.call.mockImplementation((command: string, args: unknown) =>
      command === "claude_settings_view"
        ? new Promise((resolve) => late.push(resolve))
        : answerNow(command, args)
    )
    act(() => transport.agentsUpdated?.())
    act(() => transport.agentsUpdated?.())
    expect(late).toHaveLength(2)
    const named = (name: string) => relayView({ env: [row(name, "1")] })
    await act(async () => late[1](named("NEWEST")))
    await act(async () => late[0](named("EARLIER")))
    expect(envRow("NEWEST")).toBeVisible()
    expect(screen.queryByTestId("claude-env-EARLIER")).toBeNull()
  })
})

describe("a server from before these endpoints", () => {
  it("keeps the old panels", async () => {
    transport.features = []
    await open()
    expect(await screen.findByPlaceholderText(/^KEY1=VALUE1/)).toBeVisible()
    expect(screen.getByText("Native JSON Config")).toBeVisible()
    expect(screen.queryByTestId("claude-settings")).toBeNull()
    expect(transport.call).not.toHaveBeenCalledWith("claude_settings_view")
  })
})

describe("the variables text of Codex and Grok", () => {
  it("leaves out what CoTeam manages, and a line for one of those goes when the field is left", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([codex])
    vi.mocked(acpUpdateAgentEnv).mockResolvedValue(0)
    await inPortal({ codex: ["OPENAI_BASE_URL"] }, false)
    await open("Codex CLI")
    const box = (await screen.findByPlaceholderText(
      /^KEY1=VALUE1/
    )) as HTMLTextAreaElement
    expect(box.value).toBe("MINE=1")
    type(box, "MINE=2\nOPENAI_BASE_URL=https://mine.example")
    expect(box.value).toContain("OPENAI_BASE_URL")
    fireEvent.blur(box)
    expect(box.value).toBe("MINE=2")
    fireEvent.click(screen.getByRole("button", { name: /save env/i }))
    await waitFor(() => expect(acpUpdateAgentEnv).toHaveBeenCalled())
    expect(vi.mocked(acpUpdateAgentEnv).mock.calls[0][1].env).toMatchObject({
      MINE: "2",
      OPENAI_BASE_URL: "https://relay.example.com/v1",
    })
  })
})
