import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AiAccountsPanel } from "@/components/cowork/ai-accounts-panel"
import enMessages from "@/i18n/messages/en.json"
import {
  acpClaudeCcrStatus,
  acpListAgents,
  listModelProviders,
} from "@/lib/api"
import { aiAccounts, selfCcr } from "@/lib/cowork/ai-accounts"
import type { AcpAgentInfo, ClaudeCcrStatus } from "@/lib/types"
import { AcpAgentSettings } from "./acp-agent-settings"

// Settings → Agents in the portal: ccr installed, turned on or turned off in
// the AI accounts panel above shows in the Claude Code launcher below without
// a reload. Only the transport and @/lib/api are faked.

const srv = vi.hoisted(() => ({
  // What the control plane says (cowork_team "ccr")
  installed: false,
  installing: false,
  enabled: false,
  bound: false,
  managed: [] as string[],
  // The file codeg's own probe looks for (acp_claude_ccr_status)
  wrapperOnDisk: false,
  agentEnv: {} as Record<string, string>,
}))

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

const EXECUTABLE = "/home/test/.claude-relay/bin/ccr"
const CONFIG_DIR = "/home/test/.claudr"
const ON_CCR = {
  CLAUDE_CODE_EXECUTABLE: EXECUTABLE,
  CLAUDE_CONFIG_DIR: CONFIG_DIR,
}

const WARNING = /The environment points to ccr, but it was not found/
const NOT_FOUND = `ccr not found at ${EXECUTABLE}`
const FIX_ABOVE = "Click “Change above” to fix it."

function claudeAgent(): AcpAgentInfo {
  return {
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
    env: { ...srv.agentEnv },
    config_json: null,
    config_file_path: null,
    model_provider_id: null,
    host_tools_agent_mode: false,
    custom_source: null,
    icon_url: null,
  } as unknown as AcpAgentInfo
}

function accountsView() {
  return {
    name: "wang",
    clis: { claude: "2.1.0", codex: null, grok: null },
    managedEnv: { claude_code: [...srv.managed], codex: [], grok: [] },
    tools: [
      {
        kind: "claude",
        label: "Claude Code",
        current: null,
        oauth: { supported: true, loggedIn: false },
        accounts: [],
      },
    ],
  }
}

function ccrView() {
  return {
    installed: srv.installed,
    version: srv.installed ? "2.1.302" : null,
    loggedIn: srv.installed,
    enabled: srv.enabled,
    configured: true,
    binding: srv.bound ? { by: "self", email: "w@x.test", admin: null } : null,
    installing: srv.installing,
    installError: null,
  }
}

const probe = (installed: boolean): ClaudeCcrStatus => ({
  installed,
  executable: EXECUTABLE,
  config_dir: CONFIG_DIR,
})

// Turning ccr on writes Claude's two variables, which CoTeam then manages (the
// list of names only grows); turning it off takes them out of the agent again.
function turnOn() {
  srv.enabled = true
  srv.agentEnv = { ...ON_CCR }
  srv.managed = Object.keys(ON_CCR)
}

function turnOff() {
  srv.enabled = false
  srv.agentEnv = {}
}

beforeEach(async () => {
  Object.assign(srv, {
    installed: false,
    installing: false,
    enabled: false,
    bound: false,
    managed: [],
    wrapperOnDisk: false,
    agentEnv: {},
  })
  transport.call.mockReset()
  transport.call.mockImplementation(
    async (_command: string, body: { op?: string } = {}) => {
      switch (body.op) {
        case "ai_accounts":
          return accountsView()
        case "ccr_install":
          srv.installing = true
          return ccrView()
        case "ccr_enable":
          turnOn()
          return ccrView()
        case "ccr_disable":
          turnOff()
          return ccrView()
        case "ccr_unbind":
          srv.bound = false
          return ccrView()
        case "ccr":
          return ccrView()
        default:
          return undefined
      }
    }
  )
  vi.mocked(acpListAgents).mockReset()
  vi.mocked(acpListAgents).mockImplementation(async () => [claudeAgent()])
  vi.mocked(listModelProviders).mockResolvedValue([])
  vi.mocked(acpClaudeCcrStatus).mockReset()
  vi.mocked(acpClaudeCcrStatus).mockImplementation(async () =>
    probe(srv.wrapperOnDisk)
  )
  // What the panel last heard outlives it: start each test from this one's.
  await aiAccounts()
  await selfCcr()
})

afterEach(() => {
  vi.useRealTimers()
})

async function openPage() {
  const page = render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <AiAccountsPanel />
      <AcpAgentSettings />
    </NextIntlClientProvider>
  )
  await screen.findByRole("heading", { name: "Claude Code" })
  return page
}

async function toggleClaudeAccounts() {
  const panel = within(screen.getByTestId("cowork-ai-accounts"))
  fireEvent.click(await panel.findByRole("button", { name: /^Claude Code ·/ }))
  return panel
}

async function openClaudeAccounts() {
  const panel = await toggleClaudeAccounts()
  await screen.findByTestId("cowork-ai-accounts-ccr")
  return panel
}

async function foldClaudeAccounts() {
  await toggleClaudeAccounts()
  expect(screen.queryByTestId("cowork-ai-accounts-ccr")).toBeNull()
}

const asked = (op: string) =>
  transport.call.mock.calls.filter(([, body]) => body?.op === op).length

function installFinishes() {
  srv.installing = false
  srv.installed = true
  srv.wrapperOnDisk = true
  turnOn()
}

// What CoTeam manages, how Claude starts and the warning, all as they are.
async function expectOnCcr() {
  await unfold()
  expect(screen.getByTestId("cowork-managed-env").textContent).toContain(
    "CLAUDE_CODE_EXECUTABLE, CLAUDE_CONFIG_DIR"
  )
  await waitFor(() => expect(launcher("ccr")).toBeChecked())
  await waitFor(() => expect(screen.queryByText(WARNING)).toBeNull())
  expect(screen.queryByText(NOT_FOUND)).toBeNull()
}

const unfold = async () =>
  fireEvent.click(
    await screen.findByRole("button", { name: "Show what CoTeam wrote" })
  )
const launcher = (name: string) =>
  screen.getByRole("radio", { name, hidden: true })

describe("Settings → Agents: the Claude launcher follows ccr in the panel above", () => {
  it("ccr installed from the panel: no stale warning, without a reload", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await openPage()
    expect(await screen.findByText(NOT_FOUND)).toBeVisible()

    const panel = await openClaudeAccounts()
    fireEvent.click(await panel.findByRole("button", { name: "Install" }))
    await screen.findByText("Installing…")
    // The install that runs in the background finishes and turns ccr on.
    installFinishes()
    await act(() => vi.advanceTimersByTimeAsync(3000))
    await panel.findByRole("button", { name: "Turn off" })
    await expectOnCcr()
  })

  it("Claude's accounts folded while ccr installs: opening them again catches up", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await openPage()
    const panel = await openClaudeAccounts()
    fireEvent.click(await panel.findByRole("button", { name: "Install" }))
    await screen.findByText("Installing…")
    await foldClaudeAccounts()

    const before = asked("ccr")
    installFinishes()
    await act(() => vi.advanceTimersByTimeAsync(10_000))
    // Nothing keeps asking while they are folded.
    expect(asked("ccr")).toBe(before)

    await openClaudeAccounts()
    await panel.findByRole("button", { name: "Turn off" })
    await expectOnCcr()
  })

  it("settings left while ccr installs, and opened again before it is done", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const page = await openPage()
    let panel = await openClaudeAccounts()
    fireEvent.click(await panel.findByRole("button", { name: "Install" }))
    await screen.findByText("Installing…")
    page.unmount()

    await openPage()
    expect(await screen.findByText(NOT_FOUND)).toBeVisible()
    installFinishes()
    panel = await openClaudeAccounts()
    await panel.findByRole("button", { name: "Turn off" })
    await expectOnCcr()
  })

  it("Claude's accounts folded before “Turn on” is answered: the answer still counts", async () => {
    srv.installed = true
    srv.wrapperOnDisk = true
    await openPage()
    const panel = await openClaudeAccounts()
    const turnOnButton = await panel.findByRole("button", { name: "Turn on" })
    let answer: (view: unknown) => void = () => {}
    transport.call.mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve))
    )
    fireEvent.click(turnOnButton)
    await foldClaudeAccounts()

    turnOn()
    await act(async () => answer(ccrView()))
    await expectOnCcr()
  })

  it("Claude's accounts opened again with nothing changed: only ccr is asked again", async () => {
    srv.installed = true
    srv.wrapperOnDisk = true
    turnOn()
    await aiAccounts()
    await selfCcr()
    await openPage()
    const panel = await openClaudeAccounts()
    await panel.findByRole("button", { name: "Turn off" })
    await foldClaudeAccounts()

    const before = [asked("ai_accounts"), asked("ccr")]
    vi.mocked(acpListAgents).mockClear()
    vi.mocked(acpClaudeCcrStatus).mockClear()
    await openClaudeAccounts()
    await panel.findByRole("button", { name: "Turn off" })
    await act(async () => {})
    expect([asked("ai_accounts"), asked("ccr")]).toEqual([
      before[0],
      before[1] + 1,
    ])
    expect(acpListAgents).not.toHaveBeenCalled()
    expect(acpClaudeCcrStatus).not.toHaveBeenCalled()
  })

  it("Claude already on ccr, whose wrapper went missing: installing it again clears the warning", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    turnOn()
    await openPage()
    await screen.findByText(WARNING)

    const panel = await openClaudeAccounts()
    fireEvent.click(await panel.findByRole("button", { name: "Install" }))
    await screen.findByText("Installing…")
    // Halfway: the file is there but cannot run yet.
    srv.installed = true
    await act(() => vi.advanceTimersByTimeAsync(3000))
    await panel.findByRole("button", { name: "Turn off" })
    expect(screen.getByText(WARNING)).toBeInTheDocument()

    srv.installing = false
    srv.wrapperOnDisk = true
    await act(() => vi.advanceTimersByTimeAsync(3000))
    await waitFor(() => expect(screen.queryByText(WARNING)).toBeNull())
  })

  it("put back from elsewhere: noticed when the window gets the focus again", async () => {
    turnOn()
    await openPage()
    await screen.findByText(WARNING)
    const panel = await openClaudeAccounts()
    await panel.findByRole("button", { name: "Install" })

    srv.installed = true
    srv.wrapperOnDisk = true
    fireEvent.focus(window)
    await panel.findByRole("button", { name: "Turn off" })
    await waitFor(() => expect(screen.queryByText(WARNING)).toBeNull())
  })

  it("put back from elsewhere: noticed in the answer to “Unbind” too", async () => {
    turnOn()
    srv.bound = true
    await openPage()
    await screen.findByText(WARNING)
    const panel = await openClaudeAccounts()
    const unbind = await panel.findByRole("button", { name: "Unbind" })

    srv.installed = true
    srv.wrapperOnDisk = true
    fireEvent.click(unbind)
    await waitFor(() => expect(screen.queryByText(WARNING)).toBeNull())
  })

  it("another agent on show: ccr changing asks nothing until Claude is back", async () => {
    vi.mocked(acpListAgents).mockImplementation(async () => [
      claudeAgent(),
      { ...claudeAgent(), agent_type: "gemini", name: "Gemini CLI" },
    ])
    await openPage()
    const show = (agentType: string) =>
      fireEvent.click(
        document.querySelector<HTMLElement>(`[data-agent-type="${agentType}"]`)!
      )
    show("gemini")
    await screen.findByRole("heading", { name: "Gemini CLI" })
    vi.mocked(acpClaudeCcrStatus).mockClear()
    srv.installed = true
    await act(() => selfCcr())
    expect(acpClaudeCcrStatus).not.toHaveBeenCalled()

    show("claude_code")
    await screen.findByRole("heading", { name: "Claude Code" })
    await waitFor(() => expect(acpClaudeCcrStatus).toHaveBeenCalledTimes(1))
  })

  it("turning ccr on, then off, asks again each time", async () => {
    srv.installed = true
    await openPage()
    await screen.findByText(NOT_FOUND)
    const panel = await openClaudeAccounts()

    srv.wrapperOnDisk = true
    fireEvent.click(await panel.findByRole("button", { name: "Turn on" }))
    await waitFor(() => expect(launcher("ccr")).toBeChecked())
    await waitFor(() => expect(screen.queryByText(WARNING)).toBeNull())
    expect(screen.queryByText(NOT_FOUND)).toBeNull()

    srv.wrapperOnDisk = false
    fireEvent.click(await panel.findByRole("button", { name: "Turn off" }))
    await waitFor(() => expect(launcher("Official Claude Code")).toBeChecked())
    expect(await screen.findByText(NOT_FOUND)).toBeInTheDocument()
  })

  it("two changes in a row: an earlier answer that comes back last does not win", async () => {
    turnOn()
    await openPage()
    await screen.findByText(WARNING)

    const answers: ((status: ClaudeCcrStatus) => void)[] = []
    vi.mocked(acpClaudeCcrStatus).mockImplementation(
      () => new Promise((resolve) => answers.push(resolve))
    )
    srv.installing = true
    await act(() => selfCcr())
    srv.installing = false
    srv.installed = true
    await act(() => selfCcr())
    expect(answers).toHaveLength(2)

    await act(async () => answers[1](probe(true)))
    expect(screen.queryByText(WARNING)).toBeNull()
    await act(async () => answers[0](probe(false)))
    expect(screen.queryByText(WARNING)).toBeNull()
  })

  it("a missing ccr shows while the card is folded, once, and says where to fix it", async () => {
    turnOn()
    await openPage()
    const show = await screen.findByRole("button", {
      name: "Show what CoTeam wrote",
    })
    expect(await screen.findByText(WARNING)).toBeVisible()
    expect(screen.getByText(FIX_ABOVE)).toBeVisible()
    const rest = () => [
      screen.getByText("Which Claude Code executable the adapter starts."),
      // By role alone: a hidden element has no accessible name.
      screen.getByRole("radiogroup", { hidden: true }),
    ]
    const savingNote = () =>
      screen.queryByText(/^Takes effect for new sessions after saving/)
    for (const el of rest()) expect(el).not.toBeVisible()
    expect(savingNote()).toBeNull()

    fireEvent.click(show)
    expect(savingNote()).toBeVisible()
    expect(screen.getByText(WARNING)).toBeVisible()
    expect(screen.getByText(FIX_ABOVE)).toBeVisible()
    for (const el of rest()) expect(el).toBeVisible()
    for (const radio of screen.getAllByRole("radio"))
      expect(radio).toBeDisabled()
  })

  it("on ccr, before the server has said whether it is there: nothing shows yet", async () => {
    vi.mocked(acpClaudeCcrStatus).mockImplementation(
      () => new Promise(() => {})
    )
    turnOn()
    await openPage()
    await screen.findByTestId("cowork-managed-account")
    await waitFor(() => expect(launcher("ccr")).toBeChecked())
    expect(screen.getByText("Launcher").closest(".border")).not.toBeVisible()
    expect(screen.queryByText(FIX_ABOVE)).toBeNull()
  })

  it("Claude not on ccr: that ccr is not installed is only a note, and stays folded", async () => {
    srv.managed = ["ANTHROPIC_BASE_URL"]
    await openPage()
    await screen.findByTestId("cowork-managed-account")
    expect(await screen.findByText(NOT_FOUND)).not.toBeVisible()
    await unfold()
    expect(screen.getByText(NOT_FOUND)).toBeVisible()
    expect(screen.queryByText(FIX_ABOVE)).toBeNull()
  })

  it("outside the portal the warning is as it was: there is no account above to change", async () => {
    srv.agentEnv = { ...ON_CCR }
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <AcpAgentSettings />
      </NextIntlClientProvider>
    )
    expect(await screen.findByText(WARNING)).toBeVisible()
    expect(screen.getByRole("radiogroup", { name: "Launcher" })).toBeVisible()
    expect(screen.queryByText(FIX_ABOVE)).toBeNull()
  })

  it("the same state seen again does not ask again; a closed page never does", async () => {
    turnOn()
    const page = await openPage()
    await screen.findByText(WARNING)
    await act(() => selfCcr())
    const asked = vi.mocked(acpClaudeCcrStatus).mock.calls.length
    await act(() => selfCcr())
    expect(acpClaudeCcrStatus).toHaveBeenCalledTimes(asked)

    page.unmount()
    srv.installed = true
    await act(() => selfCcr())
    expect(acpClaudeCcrStatus).toHaveBeenCalledTimes(asked)
  })
})
