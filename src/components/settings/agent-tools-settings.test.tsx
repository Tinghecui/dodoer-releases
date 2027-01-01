import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/api", () => ({
  getFeedbackSettings: vi.fn(),
  setFeedbackSettings: vi.fn(),
  getQuestionSettings: vi.fn(),
  setQuestionSettings: vi.fn(),
  getSessionInfoSettings: vi.fn(),
  setSessionInfoSettings: vi.fn(),
  getBrowserToolsSettings: vi.fn(),
  setBrowserToolsSettings: vi.fn(),
  getChatAuthoringSettings: vi.fn(),
  setChatAuthoringSettings: vi.fn(),
  getDispatchSettings: vi.fn(),
  setDispatchSettings: vi.fn(),
}))

const computerServed = vi.hoisted(() => ({
  available: true,
  thisComputer: false,
}))
vi.mock("@/lib/computer/computer-api", () => ({
  getComputerToolsSettings: vi.fn(),
  setComputerToolsEnabled: vi.fn(),
  useComputerAvailable: () => computerServed.available,
  computerSettingsAreThisComputer: () => computerServed.thisComputer,
  subscribeComputerToolsSettings: (handler: (p: unknown) => void) => {
    handlers.set("computer-tools-settings://changed", handler)
    return Promise.resolve(unsubscribeSpy)
  },
}))

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

// Capture the change-event handlers so a test can play a remote write back.
// Keyed by event: the panel listens for two broadcasts (create-from-chat and
// browser tools), and a single slot would quietly hand one test's payload to
// the other one's handler.
const handlers = new Map<string, (p: unknown) => void>()
const unsubscribeSpy = vi.fn()
vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn((event: string, handler: (p: unknown) => void) => {
    handlers.set(event, handler)
    return Promise.resolve(unsubscribeSpy)
  }),
}))
const authoringHandler = () => handlers.get("chat-authoring-settings://changed")
const browserToolsHandler = () =>
  handlers.get("browser-tools-settings://changed")
const computerToolsHandler = () =>
  handlers.get("computer-tools-settings://changed")
const dispatchHandler = () => handlers.get("dispatch-settings://changed")

// Avoid mutating the shared module cache across tests.
vi.mock("@/hooks/use-feedback-enabled", () => ({
  primeFeedbackEnabled: vi.fn(),
}))

import { AgentToolsSettingsSection } from "./agent-tools-settings"
import enMessages from "@/i18n/messages/en.json"
import zhCNMessages from "@/i18n/messages/zh-CN.json"
import {
  getBrowserToolsSettings,
  getChatAuthoringSettings,
  getDispatchSettings,
  getFeedbackSettings,
  getQuestionSettings,
  getSessionInfoSettings,
  setBrowserToolsSettings,
  setChatAuthoringSettings,
  setDispatchSettings,
  setFeedbackSettings,
  setQuestionSettings,
  setSessionInfoSettings,
} from "@/lib/api"
import { primeFeedbackEnabled } from "@/hooks/use-feedback-enabled"
import {
  getComputerToolsSettings,
  setComputerToolsEnabled,
} from "@/lib/computer/computer-api"

const mockGetFeedback = vi.mocked(getFeedbackSettings)
const mockSetFeedback = vi.mocked(setFeedbackSettings)
const mockGetQuestion = vi.mocked(getQuestionSettings)
const mockSetQuestion = vi.mocked(setQuestionSettings)
const mockGetSessionInfo = vi.mocked(getSessionInfoSettings)
const mockSetSessionInfo = vi.mocked(setSessionInfoSettings)
const mockGetBrowser = vi.mocked(getBrowserToolsSettings)
const mockSetBrowser = vi.mocked(setBrowserToolsSettings)
const mockGetChat = vi.mocked(getChatAuthoringSettings)
const mockSetChat = vi.mocked(setChatAuthoringSettings)
const mockGetDispatch = vi.mocked(getDispatchSettings)
const mockSetDispatch = vi.mocked(setDispatchSettings)
const mockPrime = vi.mocked(primeFeedbackEnabled)
const mockGetComputer = vi.mocked(getComputerToolsSettings)
const mockSetComputer = vi.mocked(setComputerToolsEnabled)

const LABELS = {
  feedback: "Live Feedback",
  question: "Ask user question",
  sessionInfo: "Get session info",
  dispatchAnswer: "Let the dispatcher answer for you",
  browserTools: "Read and drive the built-in browser",
  browserEval: "Run code in the built-in browser",
  computer: "See and use your desktop's windows",
  automations: "Create automations",
  workTasks: "Create to-do tasks",
  watchEnabled: "Dispatcher watch",
  watchStall: "Suspected stall (minutes)",
  watchHeartbeat: "Summary interval (minutes)",
} as const

function renderWithIntl() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <AgentToolsSettingsSection />
    </NextIntlClientProvider>
  )
}

/**
 * Waits for the initial load to land. The switches are on screen from the
 * first render, showing the defaults and locked, so finding one says nothing
 * about the load, and a click on a locked one is dropped. Whether the load's
 * render beats a `findBy*` is down to event-loop timing, which a busy CI
 * runner loses now and then. The feedback switch hangs off no other switch,
 * so only the load or a save locks it.
 */
function loaded() {
  return waitFor(() =>
    expect(screen.getByLabelText(LABELS.feedback)).toBeEnabled()
  )
}

/** Every endpoint resolves; each `set*` echoes what it was handed. */
function primeBackend(
  overrides: {
    feedback?: boolean
    question?: boolean
    sessionInfo?: boolean
    browserTools?: boolean
    browserEval?: boolean
    computer?: boolean
    automations?: boolean
    workTasks?: boolean
    dispatchAnswer?: boolean
    /** 巡检三项（#1910）；`null` = 老服务器，读回来只有 `allow_answer`。 */
    watch?: { enabled: boolean; stall: number; heartbeat: number } | null
  } = {}
) {
  const {
    feedback = false,
    question = true,
    sessionInfo = true,
    browserTools = false,
    browserEval = false,
    computer = false,
    automations = false,
    workTasks = false,
    dispatchAnswer = true,
    watch = { enabled: true, stall: 20, heartbeat: 60 },
  } = overrides
  const storedDispatch = watch
    ? {
        allow_answer: dispatchAnswer,
        watch_enabled: watch.enabled,
        watch_stall_minutes: watch.stall,
        watch_heartbeat_minutes: watch.heartbeat,
      }
    : { allow_answer: dispatchAnswer }
  mockGetDispatch.mockResolvedValue(storedDispatch)
  // 新服务器只改给了的项、回整份设置。
  mockSetDispatch.mockImplementation(async (next) => ({
    ...storedDispatch,
    ...next,
  }))
  mockGetFeedback.mockResolvedValue({ enabled: feedback })
  mockGetQuestion.mockResolvedValue({ enabled: question })
  mockGetSessionInfo.mockResolvedValue({ enabled: sessionInfo })
  mockGetBrowser.mockResolvedValue({
    enabled: browserTools,
    eval: browserEval,
  })
  mockGetChat.mockResolvedValue({
    automations_enabled: automations,
    work_tasks_enabled: workTasks,
  })
  mockSetFeedback.mockImplementation(async (next) => next)
  mockSetQuestion.mockImplementation(async (next) => next)
  mockSetSessionInfo.mockImplementation(async (next) => next)
  mockSetBrowser.mockImplementation(async (next) => next)
  mockSetChat.mockImplementation(async (next) => next)
  // The computer record carries two more settings this panel never edits;
  // they come back as stored.
  mockGetComputer.mockResolvedValue({
    enabled: computer,
    grantTtlMinutes: 45,
    blocklist: ["com.example.vault"],
    blocklistRemoved: [],
    blocklistDefaults: [],
    stopShortcut: "Control+Alt+Escape",
    showIndicator: true,
    allowForeground: false,
    defaultDelivery: "background",
  })
  mockSetComputer.mockImplementation(async (enabled) => ({
    enabled,
    grantTtlMinutes: 45,
    blocklist: ["com.example.vault"],
    blocklistRemoved: [],
    blocklistDefaults: [],
    stopShortcut: "Control+Alt+Escape",
    showIndicator: true,
    allowForeground: false,
    defaultDelivery: "background",
  }))
}

beforeEach(() => {
  vi.clearAllMocks()
  // The handlers belong to the unmounted render, not to the next one.
  handlers.clear()
})

describe("AgentToolsSettingsSection", () => {
  it("shows one switch per tool, each reflecting its own endpoint", async () => {
    primeBackend({ feedback: true, sessionInfo: false, workTasks: true })

    renderWithIntl()
    await loaded()

    // The switch can render before the backend's value lands; wait for it.
    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.feedback)).toHaveAttribute(
        "data-state",
        "checked"
      )
    )
    expect(screen.getByLabelText(LABELS.question)).toHaveAttribute(
      "data-state",
      "checked"
    )
    expect(screen.getByLabelText(LABELS.sessionInfo)).toHaveAttribute(
      "data-state",
      "unchecked"
    )
    expect(screen.getByLabelText(LABELS.automations)).toHaveAttribute(
      "data-state",
      "unchecked"
    )
    expect(screen.getByLabelText(LABELS.workTasks)).toHaveAttribute(
      "data-state",
      "checked"
    )
  })

  it("says the read-sessions switch covers all three session tools", async () => {
    primeBackend()

    renderWithIntl()
    await loaded()

    const hint = enMessages.AgentTools.sessions.hint
    expect(hint).toMatch(/list and search/i)
    expect(hint).toMatch(/list your projects/i)
    expect(screen.getByText(hint)).toBeInTheDocument()
  })

  it("says the same in Simplified Chinese", () => {
    const hint = zhCNMessages.AgentTools.sessions.hint
    expect(hint).toContain("列出和搜索")
    expect(hint).toContain("列出项目")
    expect(hint).toContain("三个工具")
  })

  // #1730：「允许调度员代答」和「读取会话」在同一页，读写走自己的接口。
  it("shows the allow-dispatcher-answer switch from its own endpoint", async () => {
    primeBackend({ dispatchAnswer: false })

    renderWithIntl()
    await loaded()

    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.dispatchAnswer)).toHaveAttribute(
        "data-state",
        "unchecked"
      )
    )
    expect(mockGetDispatch).toHaveBeenCalledTimes(1)
  })

  it("names the switch 允许调度员代答 in Simplified Chinese", async () => {
    primeBackend()

    render(
      <NextIntlClientProvider locale="zh-CN" messages={zhCNMessages}>
        <AgentToolsSettingsSection />
      </NextIntlClientProvider>
    )

    expect(await screen.findByLabelText("允许调度员代答")).toBeInTheDocument()
  })

  it("saves the dispatcher switch alone through its own writer", async () => {
    primeBackend()

    renderWithIntl()
    await loaded()
    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.dispatchAnswer)).toBeEnabled()
    )

    fireEvent.click(screen.getByLabelText(LABELS.dispatchAnswer))
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() => {
      expect(mockSetDispatch).toHaveBeenCalledWith({ allow_answer: false })
    })
    expect(mockSetSessionInfo).not.toHaveBeenCalled()
    expect(mockSetChat).not.toHaveBeenCalled()
  })

  it("hides the dispatcher switch without an error where the server lacks it", async () => {
    primeBackend()
    mockGetDispatch.mockRejectedValue(new Error("404 Not Found"))

    renderWithIntl()
    await loaded()

    expect(screen.queryByLabelText(LABELS.dispatchAnswer)).toBeNull()
    expect(screen.queryByText(/404 Not Found/)).toBeNull()
  })

  it("adopts a remote dispatcher-switch write", async () => {
    primeBackend()

    renderWithIntl()
    await loaded()
    await waitFor(() => expect(dispatchHandler()).toBeDefined())

    act(() => dispatchHandler()!({ allow_answer: false }))

    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.dispatchAnswer)).toHaveAttribute(
        "data-state",
        "unchecked"
      )
    )
    // 别处写下的值成了新的基准：没有可保存的改动。
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
  })

  // #1910：「允许调度员代答」下面的巡检三项。
  it("shows the three dispatcher-watch settings under the answer switch", async () => {
    primeBackend({ watch: { enabled: true, stall: 30, heartbeat: 90 } })

    renderWithIntl()
    await loaded()

    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.watchStall)).toHaveValue(30)
    )
    expect(screen.getByLabelText(LABELS.watchEnabled)).toHaveAttribute(
      "data-state",
      "checked"
    )
    expect(screen.getByLabelText(LABELS.watchHeartbeat)).toHaveValue(90)
    expect(screen.getByLabelText(LABELS.watchStall)).toBeEnabled()
    expect(screen.getByLabelText(LABELS.watchHeartbeat)).toBeEnabled()
  })

  it("names the watch settings in Simplified Chinese", async () => {
    primeBackend()

    render(
      <NextIntlClientProvider locale="zh-CN" messages={zhCNMessages}>
        <AgentToolsSettingsSection />
      </NextIntlClientProvider>
    )

    expect(await screen.findByLabelText("调度员巡检")).toBeInTheDocument()
    expect(screen.getByLabelText("疑似卡住（分钟）")).toBeInTheDocument()
    expect(screen.getByLabelText("汇总间隔（分钟）")).toBeInTheDocument()
  })

  it("saves only the watch setting the user changed", async () => {
    primeBackend()

    renderWithIntl()
    await loaded()
    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.watchStall)).toBeEnabled()
    )

    fireEvent.change(screen.getByLabelText(LABELS.watchStall), {
      target: { value: "25" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() =>
      expect(mockSetDispatch).toHaveBeenCalledWith({ watch_stall_minutes: 25 })
    )
    expect(mockSetDispatch).toHaveBeenCalledTimes(1)
    // 存好以后成了新基准：没有可保存的改动。
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
    )
    expect(screen.getByLabelText(LABELS.watchStall)).toHaveValue(25)
  })

  it("sends the watch switch and the answer switch in one write, nothing else", async () => {
    primeBackend()

    renderWithIntl()
    await loaded()
    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.watchEnabled)).toBeEnabled()
    )

    fireEvent.click(screen.getByLabelText(LABELS.watchEnabled))
    fireEvent.click(screen.getByLabelText(LABELS.dispatchAnswer))
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() =>
      expect(mockSetDispatch).toHaveBeenCalledWith({
        allow_answer: false,
        watch_enabled: false,
      })
    )
    expect(mockSetDispatch).toHaveBeenCalledTimes(1)
  })

  it("greys out the two minute fields while the watch switch is off", async () => {
    primeBackend({ watch: { enabled: false, stall: 20, heartbeat: 60 } })

    renderWithIntl()
    await loaded()

    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.watchEnabled)).toHaveAttribute(
        "data-state",
        "unchecked"
      )
    )
    expect(screen.getByLabelText(LABELS.watchStall)).toBeDisabled()
    expect(screen.getByLabelText(LABELS.watchHeartbeat)).toBeDisabled()

    fireEvent.click(screen.getByLabelText(LABELS.watchEnabled))
    expect(screen.getByLabelText(LABELS.watchStall)).toBeEnabled()
    expect(screen.getByLabelText(LABELS.watchHeartbeat)).toBeEnabled()
  })

  it("refuses to save an out-of-range minute value and says why", async () => {
    primeBackend()

    renderWithIntl()
    await loaded()
    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.watchStall)).toBeEnabled()
    )

    fireEvent.change(screen.getByLabelText(LABELS.watchStall), {
      target: { value: "3" },
    })
    expect(
      screen.getByText("Use 0, or a whole number from 5 to 240.")
    ).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()

    fireEvent.change(screen.getByLabelText(LABELS.watchHeartbeat), {
      target: { value: "2000" },
    })
    expect(
      screen.getByText("Use 0, or a whole number from 15 to 1440.")
    ).toBeInTheDocument()

    // 0 = 不报 / 不发，是合法值。
    fireEvent.change(screen.getByLabelText(LABELS.watchStall), {
      target: { value: "0" },
    })
    fireEvent.change(screen.getByLabelText(LABELS.watchHeartbeat), {
      target: { value: "0" },
    })
    expect(screen.queryByText(/Use 0, or a whole number/)).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() =>
      expect(mockSetDispatch).toHaveBeenCalledWith({
        watch_stall_minutes: 0,
        watch_heartbeat_minutes: 0,
      })
    )
  })

  it("hides the watch settings without an error on an older server", async () => {
    primeBackend({ watch: null })

    renderWithIntl()
    await loaded()

    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.dispatchAnswer)).toBeEnabled()
    )
    expect(screen.queryByLabelText(LABELS.watchEnabled)).toBeNull()
    expect(screen.queryByLabelText(LABELS.watchStall)).toBeNull()
    expect(screen.queryByLabelText(LABELS.watchHeartbeat)).toBeNull()
    expect(screen.queryByText(/Failed to load/i)).toBeNull()

    // 只改代答开关时只发这一项，不带巡检字段。
    fireEvent.click(screen.getByLabelText(LABELS.dispatchAnswer))
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() =>
      expect(mockSetDispatch).toHaveBeenCalledWith({ allow_answer: false })
    )
  })

  it("adopts a remote watch-settings write", async () => {
    primeBackend()

    renderWithIntl()
    await loaded()
    await waitFor(() => expect(dispatchHandler()).toBeDefined())

    act(() =>
      dispatchHandler()!({
        allow_answer: true,
        watch_enabled: true,
        watch_stall_minutes: 45,
        watch_heartbeat_minutes: 120,
      })
    )

    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.watchStall)).toHaveValue(45)
    )
    expect(screen.getByLabelText(LABELS.watchHeartbeat)).toHaveValue(120)
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
  })

  it("saves only the group the user changed", async () => {
    primeBackend()

    renderWithIntl()
    await loaded()

    fireEvent.click(screen.getByLabelText(LABELS.question))
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() => {
      expect(mockSetQuestion).toHaveBeenCalledWith({ enabled: false })
    })
    // The other three endpoints hold values this panel never touched; writing
    // them back would republish state the user didn't ask to change.
    expect(mockSetFeedback).not.toHaveBeenCalled()
    expect(mockSetSessionInfo).not.toHaveBeenCalled()
    expect(mockSetChat).not.toHaveBeenCalled()
  })

  /** The browser group is the one switch here that is off out of the box, and
   * the one whose endpoint is new — so pin both ends: it reads its own value,
   * and saving it writes nothing else. */
  it("carries the built-in browser switch on its own endpoint", async () => {
    primeBackend({ browserTools: true })

    renderWithIntl()
    await loaded()

    // The switch can render before the backend's value lands; wait for it.
    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.browserTools)).toHaveAttribute(
        "data-state",
        "checked"
      )
    )
    fireEvent.click(screen.getByLabelText(LABELS.browserTools))
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() =>
      expect(mockSetBrowser).toHaveBeenCalledWith({
        enabled: false,
        eval: false,
      })
    )
    expect(mockSetSessionInfo).not.toHaveBeenCalled()
    expect(mockSetChat).not.toHaveBeenCalled()
  })

  /** Running code is the one switch on this panel that is not "may an agent
   * see X", and it hangs off the browser switch above it: not touchable until
   * that one is on, gone when it goes off again, and it rides the same
   * endpoint. */
  it("keeps the run-code switch behind the browser switch", async () => {
    primeBackend()

    renderWithIntl()
    await loaded()

    const evalSwitch = screen.getByLabelText(LABELS.browserEval)
    expect(evalSwitch).toBeDisabled()
    expect(evalSwitch).toHaveAttribute("data-state", "unchecked")

    fireEvent.click(screen.getByLabelText(LABELS.browserTools))
    expect(screen.getByLabelText(LABELS.browserEval)).not.toBeDisabled()
    fireEvent.click(screen.getByLabelText(LABELS.browserEval))
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() =>
      expect(mockSetBrowser).toHaveBeenCalledWith({
        enabled: true,
        eval: true,
      })
    )
  })

  /** Turning the group off takes the run-code switch with it — shown off
   * straight away, and sent off, so it cannot spring back the next time the
   * group is turned on. */
  it("drops the run-code switch when the browser switch goes off", async () => {
    primeBackend({ browserTools: true, browserEval: true })

    renderWithIntl()
    await loaded()

    // The switch can render before the backend's value lands; wait for it.
    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.browserEval)).toHaveAttribute(
        "data-state",
        "checked"
      )
    )
    fireEvent.click(screen.getByLabelText(LABELS.browserTools))
    expect(screen.getByLabelText(LABELS.browserEval)).toHaveAttribute(
      "data-state",
      "unchecked"
    )
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() =>
      expect(mockSetBrowser).toHaveBeenCalledWith({
        enabled: false,
        eval: false,
      })
    )
  })

  it("writes both create-from-chat flags together and primes the feedback cache", async () => {
    primeBackend()

    renderWithIntl()
    await loaded()

    fireEvent.click(screen.getByLabelText(LABELS.feedback))
    fireEvent.click(screen.getByLabelText(LABELS.automations))
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() => {
      expect(mockSetChat).toHaveBeenCalledWith({
        automations_enabled: true,
        work_tasks_enabled: false,
      })
    })
    expect(mockSetFeedback).toHaveBeenCalledWith({ enabled: true })
    // Open conversations show/hide the feedback bar off this cached flag.
    expect(mockPrime).toHaveBeenCalledWith(true)
  })

  /** The status-bar codeg-mcp popover writes these same two flags one key at a
   * time. Save here writes the PAIR whenever either is dirty, so a form left
   * open across such a write must adopt the new value for the switch the user
   * never touched — otherwise saving the other one reverts it. */
  it("adopts a remote create-from-chat write instead of reverting it on save", async () => {
    primeBackend({ feedback: true })
    renderWithIntl()
    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.feedback)).toBeChecked()
    )

    // Elsewhere (the popover), automations is switched on.
    act(() =>
      authoringHandler()?.({
        automations_enabled: true,
        work_tasks_enabled: false,
      })
    )
    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.automations)).toBeChecked()
    )

    // The user now flips the OTHER switch here and saves.
    fireEvent.click(screen.getByLabelText(LABELS.workTasks))
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() =>
      expect(mockSetChat).toHaveBeenCalledWith({
        automations_enabled: true,
        work_tasks_enabled: true,
      })
    )
  })

  /** A switch the user already moved must not be yanked out from under them by
   * a remote write; their pending edit still wins on save. */
  it("keeps a pending local edit when a remote write lands", async () => {
    // `feedback: true` differs from the render-time default, so its switch
    // flipping on is the signal that the initial load has settled.
    primeBackend({ feedback: true })
    renderWithIntl()
    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.feedback)).toBeChecked()
    )

    fireEvent.click(screen.getByLabelText(LABELS.automations))
    expect(screen.getByLabelText(LABELS.automations)).toBeChecked()

    act(() =>
      authoringHandler()?.({
        automations_enabled: false,
        work_tasks_enabled: false,
      })
    )
    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.automations)).toBeChecked()
    )

    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() =>
      expect(mockSetChat).toHaveBeenCalledWith({
        automations_enabled: true,
        work_tasks_enabled: false,
      })
    )
    // Let the save settle before unmount, so its trailing state updates land
    // inside the test rather than after it.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
    )
  })

  /** The same problem for the two browser switches, which the popover now
   * carries as two adjacent rows: a form left open across a popover toggle
   * must adopt it, or saving the other switch reverts it. */
  it("adopts a remote browser-tools write instead of reverting it on save", async () => {
    primeBackend({ browserTools: true })
    renderWithIntl()
    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.browserTools)).toBeChecked()
    )

    // Elsewhere (the popover), running code is switched on.
    act(() => browserToolsHandler()?.({ enabled: true, eval: true }))
    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.browserEval)).toBeChecked()
    )

    // The user now flips the OTHER switch here and saves. The pair goes, so
    // the remote value has to be the one that rides along.
    fireEvent.click(screen.getByLabelText(LABELS.browserTools))
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() =>
      expect(mockSetBrowser).toHaveBeenCalledWith({
        enabled: false,
        // Clamped by the panel exactly as the backend clamps it: the row
        // shows off while the group is off, and sends what it shows.
        eval: false,
      })
    )
  })

  /** A broadcast that lands while the initial reads are still in flight is the
   * newer fact — the load must not restore what it sampled before it. */
  it("does not let a slow initial load overwrite a broadcast", async () => {
    let releaseChat: (v: {
      automations_enabled: boolean
      work_tasks_enabled: boolean
    }) => void = () => {}
    primeBackend()
    mockGetChat.mockReturnValue(
      new Promise((resolve) => {
        releaseChat = resolve
      })
    )

    renderWithIntl()
    await waitFor(() => expect(authoringHandler()).toBeDefined())

    // The popover writes while the form's own reads are still pending.
    act(() =>
      authoringHandler()?.({
        automations_enabled: true,
        work_tasks_enabled: false,
      })
    )
    // ...and only now does the (older) read land.
    await act(async () => {
      releaseChat({ automations_enabled: false, work_tasks_enabled: false })
    })

    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.automations)).toBeChecked()
    )
    fireEvent.click(screen.getByLabelText(LABELS.workTasks))
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() =>
      expect(mockSetChat).toHaveBeenCalledWith({
        automations_enabled: true,
        work_tasks_enabled: true,
      })
    )
  })

  it("keeps Save inert until something actually changes", async () => {
    primeBackend()

    renderWithIntl()
    await loaded()

    const save = screen.getByRole("button", { name: "Save" })
    expect(save).toBeDisabled()

    fireEvent.click(screen.getByLabelText(LABELS.sessionInfo))
    expect(save).toBeEnabled()
  })

  it("reports a failed group without blanking the rest, and won't write it back", async () => {
    primeBackend({ feedback: true })
    mockGetQuestion.mockRejectedValue(new Error("boom"))

    renderWithIntl()

    expect(await screen.findByRole("alert")).toHaveTextContent("boom")
    // Loaded groups still show what is stored…
    expect(screen.getByLabelText(LABELS.feedback)).toHaveAttribute(
      "data-state",
      "checked"
    )

    fireEvent.click(screen.getByLabelText(LABELS.sessionInfo))
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() => {
      expect(mockSetSessionInfo).toHaveBeenCalledWith({ enabled: false })
    })
    // …and the group whose load failed is showing a default, not stored state,
    // so an untouched switch must not overwrite the backend with it.
    expect(mockSetQuestion).not.toHaveBeenCalled()
  })

  it("locks a two-switch group whose load failed, so its default is never saved", async () => {
    primeBackend({ feedback: true })
    mockGetChat.mockRejectedValue(new Error("database is locked"))

    renderWithIntl()

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "database is locked"
    )
    // Turning one on would save the other, unread, as off.
    expect(screen.getByLabelText(LABELS.automations)).toBeDisabled()
    expect(screen.getByLabelText(LABELS.workTasks)).toBeDisabled()
    expect(screen.getByLabelText(LABELS.feedback)).toBeEnabled()
  })

  it("leaves a one-switch group whose load failed usable", async () => {
    primeBackend({ feedback: true })
    mockGetQuestion.mockRejectedValue(new Error("database is locked"))

    renderWithIntl()

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "database is locked"
    )
    // Saving it writes that one switch, nothing it has not read.
    expect(screen.getByLabelText(LABELS.question)).toBeEnabled()
  })

  /** The computer switch rides its own narrow endpoint: saving it moves the
   * switch alone, never the grant timeout or blocklist stored beside it. */
  it("saves the computer switch through the switch-only writer", async () => {
    primeBackend({ computer: false })

    renderWithIntl()
    await loaded()

    const row = screen.getByLabelText(LABELS.computer)
    expect(row).toHaveAttribute("data-state", "unchecked")
    fireEvent.click(row)
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() => expect(mockSetComputer).toHaveBeenCalledWith(true))
    expect(mockSetComputer).toHaveBeenCalledTimes(1)
    expect(mockSetBrowser).not.toHaveBeenCalled()
  })

  /** A server that does not share its screen: the computer row, off, is
   * greyed out, saying it is the desktop app's. */
  it("greys the computer row out where the server does not serve it", async () => {
    computerServed.available = false
    try {
      primeBackend({ computer: false })

      renderWithIntl()
      await loaded()

      const row = screen.getByLabelText(LABELS.computer)
      expect(row).toBeDisabled()
      expect(row).toHaveAttribute("data-state", "unchecked")
      expect(
        screen.getByText(enMessages.ComputerUse.settings.switch.unavailableHere)
      ).toBeInTheDocument()
      expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
    } finally {
      computerServed.available = true
    }
  })

  /** Stored on where the server does not serve it: it can still be switched
   * off and saved (only off, never back on), so it does not come on by itself
   * once the server serves it. */
  it("lets a stored-on computer row be switched off where it is not served", async () => {
    computerServed.available = false
    try {
      primeBackend({ computer: true })

      renderWithIntl()
      await loaded()

      const row = screen.getByLabelText(LABELS.computer)
      expect(row).not.toBeDisabled()
      expect(row).toHaveAttribute("data-state", "checked")
      expect(
        screen.getByText(enMessages.ComputerUse.settings.switch.unavailableHere)
      ).toBeInTheDocument()

      fireEvent.click(row)
      expect(row).toHaveAttribute("data-state", "unchecked")
      // Off now: no switching it back on here.
      expect(row).toBeDisabled()
      fireEvent.click(screen.getByRole("button", { name: "Save" }))
      await waitFor(() => expect(mockSetComputer).toHaveBeenCalledWith(false))
      expect(mockSetComputer).toHaveBeenCalledTimes(1)
    } finally {
      computerServed.available = true
    }
  })

  /** 桌面版的远端窗口：电脑操作开关读写的是这台电脑上的那一份，远端服务器
   * 没开放电脑操作也不置灰、不提示「这里用不了」，能打开、能保存。 */
  it("in a remote desktop window, switches this computer's computer use on", async () => {
    computerServed.available = false
    computerServed.thisComputer = true
    try {
      primeBackend({ computer: false })

      renderWithIntl()
      await loaded()

      const row = screen.getByLabelText(LABELS.computer)
      expect(row).not.toBeDisabled()
      expect(row).toHaveAttribute("data-state", "unchecked")
      expect(
        screen.queryByText(
          enMessages.ComputerUse.settings.switch.unavailableHere
        )
      ).not.toBeInTheDocument()

      fireEvent.click(row)
      expect(row).toHaveAttribute("data-state", "checked")
      fireEvent.click(screen.getByRole("button", { name: "Save" }))
      await waitFor(() => expect(mockSetComputer).toHaveBeenCalledWith(true))
    } finally {
      computerServed.available = true
      computerServed.thisComputer = false
    }
  })

  /** A popover toggle elsewhere moves this form's switch too, unless the
   * user has an edit of their own pending on it. */
  it("follows a computer switch flipped elsewhere", async () => {
    primeBackend({ computer: false })

    renderWithIntl()
    await loaded()

    const row = screen.getByLabelText(LABELS.computer)
    await waitFor(() => expect(computerToolsHandler()).toBeDefined())
    act(() => {
      computerToolsHandler()!({
        enabled: true,
        grantTtlMinutes: 45,
        blocklist: [],
        blocklistRemoved: [],
        blocklistDefaults: [],
      })
    })
    await waitFor(() => expect(row).toHaveAttribute("data-state", "checked"))
    // Converged, not dirty: nothing to save.
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
  })

  /** A broadcast about one record says nothing about another's read: a
   * computer-use write that lands during the initial load must not throw
   * away the browser switches that load read. */
  it("yields only the broadcast record's fields to it during the initial load", async () => {
    let releaseBrowser: (v: {
      enabled: boolean
      eval: boolean
    }) => void = () => {}
    primeBackend({ browserTools: true })
    mockGetBrowser.mockReturnValue(
      new Promise((resolve) => {
        releaseBrowser = resolve
      })
    )

    renderWithIntl()
    await waitFor(() => expect(computerToolsHandler()).toBeDefined())
    act(() =>
      computerToolsHandler()?.({
        enabled: true,
        grantTtlMinutes: 45,
        blocklist: [],
        blocklistRemoved: [],
        blocklistDefaults: [],
      })
    )
    await act(async () => {
      releaseBrowser({ enabled: true, eval: false })
    })

    await waitFor(() =>
      expect(screen.getByLabelText(LABELS.browserTools)).toBeChecked()
    )
    expect(screen.getByLabelText(LABELS.computer)).toBeChecked()
  })

  /** A switch cannot move while a save is on its way — the answer would
   * overwrite the move without a trace. */
  it("locks the switches while saving", async () => {
    let finish: () => void = () => {}
    primeBackend({ computer: false })
    mockSetComputer.mockImplementationOnce(
      (enabled) =>
        new Promise((resolve) => {
          finish = () =>
            resolve({
              enabled,
              grantTtlMinutes: 45,
              blocklist: [],
              blocklistRemoved: [],
              blocklistDefaults: [],
              stopShortcut: "",
              showIndicator: true,
              allowForeground: false,
              defaultDelivery: "background",
            })
        })
    )

    renderWithIntl()
    await loaded()
    const row = screen.getByLabelText(LABELS.computer)
    fireEvent.click(row)
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(row).toBeDisabled())
    await act(async () => finish())
    await waitFor(() => expect(row).not.toBeDisabled())
    expect(row).toBeChecked()
  })

  /** #3541：读回来之前不画开关的开关状态，免得存成关的先闪成开。 */
  it.each([
    ["dispatchAnswer", { dispatchAnswer: false }],
    ["question", { question: false }],
    ["sessionInfo", { sessionInfo: false }],
  ] as const)(
    "shows no default-on %s switch before the stored value lands",
    async (key, stored) => {
      let release: () => void = () => {}
      primeBackend(stored)
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      mockGetDispatch.mockImplementation(async () => {
        await held
        return {
          allow_answer: key !== "dispatchAnswer",
          watch_enabled: false,
          watch_stall_minutes: 20,
          watch_heartbeat_minutes: 60,
        }
      })

      renderWithIntl()
      // 其它接口都回来了，只差调度员这一份：整页还在读。
      await act(async () => {})
      expect(
        screen.queryByRole("switch", { name: LABELS[key] })
      ).not.toBeInTheDocument()
      // 巡检开关默认也是开，读回来之前同样不画。
      expect(
        screen.queryByRole("switch", { name: LABELS.watchEnabled })
      ).not.toBeInTheDocument()
      expect(screen.queryByLabelText(LABELS.watchStall)).not.toBeInTheDocument()

      await act(async () => release())
      await loaded()
      expect(screen.getByRole("switch", { name: LABELS[key] })).toHaveAttribute(
        "data-state",
        "unchecked"
      )
      expect(
        screen.getByRole("switch", { name: LABELS.watchEnabled })
      ).toHaveAttribute("data-state", "unchecked")
    }
  )
})
