import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type {
  ConversationAwaiting,
  ConversationChange,
  ConversationStatus,
  DbConversationSummary,
  DispatchBoardSession,
  DispatchMatter,
} from "@/lib/types"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  markConversationAccepted,
  useConversationSeenStore,
} from "@/stores/conversation-seen-store"

import { DISPATCH_BOARD_OPEN_KEY, DispatchBoard } from "./dispatch-board"

const mocks = vi.hoisted(() => ({
  listDispatchBoard: vi.fn(),
  moveDispatchSession: vi.fn(),
  renameDispatchMatter: vi.fn(),
  toastError: vi.fn(),
  isMobile: false,
  features: ["dispatch_board"] as string[],
  reconnect: null as (() => void) | null,
  change: null as ((change: ConversationChange) => void) | null,
}))
vi.mock("@/lib/api", () => ({
  listDispatchBoard: mocks.listDispatchBoard,
  moveDispatchSession: mocks.moveDispatchSession,
  renameDispatchMatter: mocks.renameDispatchMatter,
}))
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mocks.isMobile }))
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  getTransport: () => ({
    onServerInfo: (listener: (info: { features: string[] }) => void) => {
      listener({ features: mocks.features })
      return () => {}
    },
  }),
}))
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  onTransportReconnect: (callback: () => void) => {
    mocks.reconnect = callback
    return null
  },
  subscribe: async (
    _event: string,
    handler: (change: ConversationChange) => void
  ) => {
    mocks.change = handler
    return () => {}
  },
}))

const TAG = 7
const ago = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString()

function conv(
  id: number,
  status: ConversationStatus,
  extra: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  return {
    id,
    folder_id: 4,
    title: `Task ${id}`,
    title_locked: false,
    agent_type: "claude_code",
    status,
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 0,
    child_count: 0,
    created_at: ago(60),
    updated_at: ago(5),
    pinned_at: null,
    tag_ids: [TAG],
    ...extra,
  }
}

const asks = (
  reason: ConversationAwaiting["reason"]
): ConversationAwaiting => ({
  reason,
  since: ago(1),
  via_child: false,
})

const onOpenSession = vi.fn()

function renderBoard(
  conversations: DbConversationSummary[],
  sessions: DispatchBoardSession[] = [],
  matters?: DispatchMatter[]
) {
  useAppWorkspaceStore.setState({ conversations })
  mocks.listDispatchBoard.mockImplementation(async () => ({
    now: new Date().toISOString(),
    tag_id: TAG,
    sessions,
    matters,
  }))
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <DispatchBoard onOpenSession={onOpenSession} />
    </NextIntlClientProvider>
  )
}

const region = () => screen.findByRole("region", { name: "Dispatched work" })
const header = () =>
  within(screen.getByRole("region")).getAllByRole("button")[0]
/** 每一行：状态和整行的字。 */
const rowOf = (title: string) => screen.getByText(title).closest("li")!

beforeEach(() => {
  mocks.listDispatchBoard.mockReset()
  mocks.moveDispatchSession.mockReset().mockResolvedValue(undefined)
  mocks.renameDispatchMatter.mockReset().mockResolvedValue(undefined)
  mocks.toastError.mockReset()
  mocks.isMobile = false
  mocks.features = ["dispatch_board"]
  onOpenSession.mockReset()
  localStorage.clear()
  // 上次打开以前就在的会话不算未读；这里要的是「做完没看」，基线放到很早。
  localStorage.setItem(
    "jenny:conversation-seen:v1:local",
    JSON.stringify({ baselineAt: 1, seen: {} })
  )
  useConversationSeenStore.setState({
    scope: null,
    baselineAt: 0,
    seen: {},
    markedUnread: {},
  })
  useAppWorkspaceStore.setState({ conversations: [] })
})

describe("DispatchBoard: the line of each session", () => {
  const cases: [
    string,
    DbConversationSummary,
    Partial<DispatchBoardSession>,
    string,
    string,
  ][] = [
    [
      "the question it asks",
      conv(1, "in_progress"),
      { awaiting: { ...asks("question"), text: "Which port?" } },
      "waiting",
      "Which port?",
    ],
    [
      "a question a sub-session asks",
      conv(1, "in_progress"),
      {
        awaiting: { ...asks("question"), text: "Which port?", via_child: true },
      },
      "waiting",
      "Sub-session: Which port?",
    ],
    [
      "what it wants approved",
      conv(1, "in_progress"),
      { awaiting: { ...asks("permission"), text: "make lint" } },
      "waiting",
      "Needs your approval: make lint",
    ],
    [
      "a plan to approve",
      conv(1, "in_progress"),
      { awaiting: asks("plan") },
      "waiting",
      "The plan needs your approval",
    ],
    [
      "the step of its plan and what it does",
      conv(1, "in_progress"),
      {
        running: {
          last_progress_at: ago(0),
          stalled: false,
          plan: { step: 2, total: 5 },
          steps_done: 9,
          doing: "Run the tests",
        },
      },
      "running",
      "Step 2 of 5 · Run the tests",
    ],
    [
      "how many steps it did, without a plan",
      conv(1, "in_progress"),
      {
        running: { last_progress_at: ago(0), stalled: false, steps_done: 3 },
      },
      "running",
      "3 steps done",
    ],
    [
      "that it has just started",
      conv(1, "in_progress"),
      {
        running: { last_progress_at: ago(0), stalled: false, steps_done: 0 },
      },
      "running",
      "Just started",
    ],
    ["only that it works", conv(1, "in_progress"), {}, "running", "Working"],
    [
      "what is left in the background, with the reply so far",
      conv(1, "pending_review"),
      { background: 2, last: { at: ago(1), kind: "done", text: "Started" } },
      "background",
      "2 background tasks still running · Started",
    ],
    [
      "that a sub-session is still at work, with the reply so far",
      conv(1, "pending_review"),
      { children: 1, last: { at: ago(1), kind: "done", text: "Handed over" } },
      "background",
      "1 sub-session still working · Handed over",
    ],
    [
      "both, when both are left",
      conv(1, "pending_review"),
      { background: 1, children: 2 },
      "background",
      "1 background task still running · 2 sub-sessions still working",
    ],
    [
      "its last result",
      conv(1, "pending_review"),
      { last: { at: ago(1), kind: "done", text: "All 12 tests pass" } },
      "unread",
      "All 12 tests pass",
    ],
    [
      "that it finished, with nothing on record",
      conv(1, "pending_review"),
      {},
      "unread",
      "Finished",
    ],
    [
      "the error, in the words the chat uses",
      conv(1, "cancelled"),
      {
        last: {
          at: ago(1),
          kind: "error",
          text: "exit 1",
          code: "process_exited",
        },
      },
      "error",
      "Claude Code process exited unexpectedly.",
    ],
    [
      "that the agent needs a sign-in",
      conv(1, "cancelled"),
      {
        last: {
          at: ago(1),
          kind: "error",
          code: "turn_failed_auth_required",
        },
      },
      "error",
      "Claude Code needs you to sign in again",
    ],
    [
      "the error as it came, with a code nobody translated",
      conv(1, "cancelled"),
      { last: { at: ago(1), kind: "error", text: "Boom", code: "toString" } },
      "error",
      "Boom",
    ],
    [
      "that the account's quota is spent",
      conv(1, "cancelled"),
      {
        last: {
          at: ago(1),
          kind: "error",
          text: "当前账号 5 小时额度已用 92%，请等待额度重置",
        },
      },
      "error",
      "当前账号 5 小时额度已用 92%，请等待额度重置",
    ],
    [
      "that the connection was lost",
      conv(1, "cancelled"),
      { last: { at: ago(1), kind: "lost" } },
      "interrupted",
      "The connection was lost before this turn finished",
    ],
    [
      "that a restart cut it off",
      conv(1, "cancelled", { interrupted_at: ago(1) }),
      { last: { at: ago(9), kind: "error", text: "older" } },
      "interrupted",
      "The service stopped or restarted before this turn finished",
    ],
    [
      "that it was stopped",
      conv(1, "cancelled"),
      { last: { at: ago(1), kind: "stopped" } },
      "interrupted",
      "Stopped before this turn finished",
    ],
  ]
  it.each(cases)("%s", async (_name, conversation, session, state, line) => {
    renderBoard([conversation], [{ conversation_id: 1, ...session }])
    await waitFor(() => {
      expect(rowOf("Task 1")).toHaveAttribute("data-dispatch-state", state)
      expect(within(rowOf("Task 1")).getByText(line)).toBeInTheDocument()
    })
  })

  it("how long the same command has been running", async () => {
    renderBoard(
      [conv(1, "in_progress")],
      [
        {
          conversation_id: 1,
          running: {
            last_progress_at: ago(0),
            stalled: false,
            plan: { step: 2, total: 5 },
            steps_done: 4,
            doing: "Write the tests",
            long_step: { label: "cargo test", since: ago(12) },
          },
        },
      ]
    )
    await region()
    expect(rowOf("Task 1")).toHaveAttribute("data-dispatch-state", "running")
    expect(rowOf("Task 1")).toHaveTextContent(
      /Step 2 of 5 · cargo test · on this step for .*12/
    )
    expect(rowOf("Task 1")).not.toHaveTextContent("Write the tests")
  })

  it("how long a stalled one has been quiet", async () => {
    renderBoard(
      [conv(1, "in_progress")],
      [
        {
          conversation_id: 1,
          running: {
            last_progress_at: ago(20),
            stalled: true,
            steps_done: 4,
            doing: "Build",
          },
        },
      ]
    )
    await region()
    expect(rowOf("Task 1")).toHaveAttribute("data-dispatch-state", "stalled")
    expect(rowOf("Task 1")).toHaveTextContent(
      /No activity for .*20.* · 4 steps done · Build/
    )
    expect(header()).toHaveTextContent("1 problem")
  })

  it("shows what an agent wrote as plain text: no links, images or markup", async () => {
    const text =
      '**bold** [click](https://example.com) ![x](https://example.com/a.png) <img src="x"> <b>hi</b>'
    renderBoard(
      [conv(1, "pending_review", { title: "<i>T</i> <b>x</b>" })],
      [{ conversation_id: 1, last: { at: ago(1), kind: "done", text } }]
    )
    const board = await region()
    expect(within(board).getByText(text)).toBeInTheDocument()
    expect(within(board).getByText("<i>T</i> <b>x</b>")).toBeInTheDocument()
    expect(board.querySelector("a, img, b, i, strong")).toBeNull()
  })
})

describe("DispatchBoard: reading", () => {
  it("shows a failed session as failed from the first moment", async () => {
    const seen: string[] = []
    const observer = new MutationObserver(() => {
      const row = document.querySelector<HTMLElement>("[data-dispatch-state]")
      if (row) seen.push(row.dataset.dispatchState ?? "")
    })
    observer.observe(document.body, { childList: true, subtree: true })
    const last = { at: ago(1), kind: "error" as const, text: "Boom" }
    renderBoard([conv(1, "cancelled")])
    // 和后端一样：没点名的只给在跑、在等人的。
    mocks.listDispatchBoard.mockImplementation(async (asked: number[]) => ({
      now: new Date().toISOString(),
      tag_id: TAG,
      sessions: asked.map((id) => ({ conversation_id: id, last })),
    }))
    await region()
    expect(screen.getByText("Boom")).toBeInTheDocument()
    observer.disconnect()
    expect(new Set(seen)).toEqual(new Set(["error"]))
  })

  it("never asks a server that does not have it, and shows nothing", async () => {
    mocks.features = []
    renderBoard([conv(1, "in_progress")])
    await act(() => new Promise((resolve) => setTimeout(resolve, 500)))
    expect(mocks.listDispatchBoard).not.toHaveBeenCalled()
    expect(screen.queryByRole("region")).toBeNull()
  })

  it("keeps what it read last when a read fails", async () => {
    renderBoard(
      [conv(1, "pending_review"), conv(2, "in_progress")],
      [
        {
          conversation_id: 1,
          last: { at: ago(1), kind: "done", text: "All 12 tests pass" },
        },
      ]
    )
    await region()
    const before = mocks.listDispatchBoard.mock.calls.length
    mocks.listDispatchBoard.mockRejectedValue(new Error("offline"))
    act(() => mocks.reconnect?.())
    await waitFor(
      () =>
        expect(mocks.listDispatchBoard.mock.calls.length).toBeGreaterThan(
          before
        ),
      { timeout: 3_000 }
    )
    await act(async () => {})
    expect(screen.getByText("All 12 tests pass")).toBeInTheDocument()
    expect(screen.getByText("Task 2")).toBeInTheDocument()
  })

  it("reads again when a sub-session changes, though the list never shows it", async () => {
    const parent = conv(1, "pending_review")
    renderBoard([parent])
    await region()
    // 都安静了：不再隔几秒读一次。
    await act(() => new Promise((resolve) => setTimeout(resolve, 4_500)))
    const before = mocks.listDispatchBoard.mock.calls.length
    const awaiting = { ...asks("permission"), text: "make", via_child: true }
    mocks.listDispatchBoard.mockResolvedValue({
      now: new Date().toISOString(),
      tag_id: TAG,
      sessions: [{ conversation_id: 1, awaiting }],
    })
    act(() => mocks.change?.({ kind: "status", id: 9, status: "in_progress" }))
    await waitFor(() =>
      expect(rowOf("Task 1")).toHaveAttribute("data-dispatch-state", "waiting")
    )
    expect(mocks.listDispatchBoard.mock.calls.length).toBeGreaterThan(before)
  }, 15_000)

  it("names the ones to read, and the accepted ones only once they are open", async () => {
    const accepted = conv(1, "pending_review")
    markConversationAccepted(accepted.id, accepted.updated_at)
    renderBoard([accepted, conv(2, "pending_review")])
    await region()
    await waitFor(
      () => expect(mocks.listDispatchBoard).toHaveBeenLastCalledWith([2]),
      { timeout: 3_000 }
    )
    expect(screen.queryByText("Task 1")).toBeNull()

    await userEvent.click(screen.getByRole("button", { name: "1 accepted" }))
    expect(rowOf("Task 1")).toHaveAttribute("data-dispatch-state", "accepted")
    await waitFor(
      () => expect(mocks.listDispatchBoard).toHaveBeenLastCalledWith([1, 2]),
      { timeout: 3_000 }
    )
  })
})

describe("DispatchBoard: folding", () => {
  it("is open on a desktop and remembers being folded", async () => {
    const { unmount } = renderBoard([conv(1, "in_progress")])
    await region()
    expect(header()).toHaveAttribute("aria-expanded", "true")
    await userEvent.click(header())
    expect(header()).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByText("Task 1")).toBeNull()
    expect(header()).toHaveTextContent("1 running")
    expect(localStorage.getItem(DISPATCH_BOARD_OPEN_KEY)).toBe("0")

    unmount()
    renderBoard([conv(1, "in_progress")])
    await region()
    expect(header()).toHaveAttribute("aria-expanded", "false")
  })

  it("is one line on a phone until tapped, whatever the desktop remembers", async () => {
    mocks.isMobile = true
    localStorage.setItem(DISPATCH_BOARD_OPEN_KEY, "1")
    renderBoard([conv(1, "in_progress")])
    await region()
    expect(screen.queryByText("Task 1")).toBeNull()
    await userEvent.click(header())
    expect(screen.getByText("Task 1")).toBeInTheDocument()
    expect(localStorage.getItem(DISPATCH_BOARD_OPEN_KEY)).toBe("1")
  })

  it("stays, saying so, when everything is accepted", async () => {
    const done = conv(1, "pending_review")
    renderBoard([done])
    await region()
    await userEvent.click(
      screen.getByRole("button", { name: "Accepted: Task 1" })
    )
    expect(header()).toHaveTextContent("All accepted")
    expect(screen.getByRole("button", { name: "1 accepted" })).toHaveAttribute(
      "aria-expanded",
      "false"
    )
  })
})

describe("DispatchBoard: rows", () => {
  it("opens the session of the row", async () => {
    renderBoard([conv(31, "in_progress")])
    await region()
    await userEvent.click(screen.getByText("Task 31"))
    expect(onOpenSession).toHaveBeenCalledWith(31)
  })

  it("lists thirty, and keeps a long title whole for the pointer and screen readers", async () => {
    const long = "A very long title ".repeat(30).trim()
    renderBoard(
      Array.from({ length: 30 }, (_, i) =>
        conv(i + 1, "in_progress", i === 0 ? { title: long } : {})
      )
    )
    const board = await region()
    expect(within(board).getAllByRole("listitem")).toHaveLength(30)
    expect(within(board).getByText(long)).toHaveAttribute("title", long)
    expect(header()).toHaveTextContent("30 running")
  })

  it("names a session without a title", async () => {
    renderBoard([conv(1, "in_progress", { title: null })])
    await region()
    expect(screen.getByText("Untitled conversation")).toBeInTheDocument()
  })
})

describe("DispatchBoard: matters", () => {
  const login: DispatchMatter = {
    id: "m1",
    name: "Login page",
    conversation_ids: [1, 2, 3],
  }
  const matterRow = () => screen.getByRole("button", { name: /^Login page/ })

  it("one row for the sessions of a matter, one each once it is open", async () => {
    renderBoard(
      [
        conv(1, "in_progress"),
        conv(2, "in_progress"),
        conv(3, "pending_review"),
        conv(4, "in_progress"),
      ],
      [
        {
          conversation_id: 1,
          awaiting: { ...asks("question"), text: "Which label?" },
        },
      ],
      [login]
    )
    const board = await region()
    expect(within(board).getAllByRole("listitem")).toHaveLength(2)
    expect(matterRow()).toHaveAttribute("aria-expanded", "false")
    expect(matterRow()).toHaveTextContent(
      "Login page1 needs you · 1 running · 1 not viewed"
    )
    expect(matterRow()).toHaveTextContent("Task 1: Which label?")
    expect(screen.queryByRole("button", { name: /Accept all/ })).toBeNull()
    // 上面按件数：那件算在「等你」里。
    expect(header()).toHaveTextContent("1 needs you1 running")

    await userEvent.click(matterRow())
    expect(onOpenSession).not.toHaveBeenCalled()
    expect(within(board).getAllByRole("listitem")).toHaveLength(5)
    expect(rowOf("Task 3")).toHaveAttribute("data-dispatch-state", "unread")
    await userEvent.click(screen.getByText("Task 2"))
    expect(onOpenSession).toHaveBeenCalledWith(2)

    await userEvent.click(matterRow())
    expect(screen.queryByText("Task 2")).toBeNull()
  })

  it("accepts the whole matter, naming every session first", async () => {
    const long = "A very long title ".repeat(12).trim()
    const accepted = conv(2, "pending_review")
    markConversationAccepted(accepted.id, accepted.updated_at)
    renderBoard(
      [
        conv(1, "pending_review", { title: long }),
        accepted,
        conv(3, "pending_review"),
      ],
      [],
      [login]
    )
    await region()
    // 只写还没看的那几个，一个字都不截。
    const names = within(matterRow()).getByText(/^To accept: /)
    expect(names).toHaveTextContent(`To accept: Task 3 and ${long}`)
    expect(names).not.toHaveClass("truncate")
    expect(matterRow()).toHaveTextContent("2 not viewed · 1 accepted")

    await userEvent.click(
      screen.getByRole("button", {
        name: `Accept all of Login page: Task 3 and ${long}`,
      })
    )
    expect(header()).toHaveTextContent("All accepted")
    await userEvent.click(screen.getByRole("button", { name: "1 accepted" }))
    await userEvent.click(matterRow())
    for (const title of [long, "Task 2", "Task 3"]) {
      expect(rowOf(title)).toHaveAttribute("data-dispatch-state", "accepted")
    }
  })

  it("does not offer it while one failed, until that one is accepted by itself", async () => {
    renderBoard(
      [
        conv(1, "cancelled"),
        conv(2, "pending_review"),
        conv(3, "pending_review"),
      ],
      [{ conversation_id: 1, last: { at: ago(1), kind: "error" } }],
      [login]
    )
    await region()
    expect(matterRow()).toHaveTextContent("1 problem · 2 not viewed")
    expect(screen.queryByRole("button", { name: /Accept all/ })).toBeNull()
    await userEvent.click(matterRow())
    await userEvent.click(
      screen.getByRole("button", { name: "Accepted: Task 1" })
    )
    expect(
      screen.getByRole("button", { name: /^Accept all of Login page/ })
    ).toHaveTextContent("Accept all")
  })

  it("is called after its first session when it has no name, always as plain text", async () => {
    renderBoard(
      [
        conv(1, "in_progress", { title: "<b>First</b>" }),
        conv(2, "in_progress"),
        conv(5, "in_progress"),
        conv(6, "in_progress"),
      ],
      [],
      [
        { id: "m1", conversation_ids: [1, 2] },
        { id: "m2", name: "![x](https://a.png)", conversation_ids: [5, 6] },
      ]
    )
    const board = await region()
    expect(within(board).getByText("<b>First</b>")).toBeInTheDocument()
    expect(within(board).getByText("![x](https://a.png)")).toBeInTheDocument()
    expect(board.querySelector("a, img, b")).toBeNull()
  })

  it("keeps reading the accepted sessions of a matter that is not finished", async () => {
    const accepted = conv(1, "pending_review")
    markConversationAccepted(accepted.id, accepted.updated_at)
    renderBoard([accepted, conv(2, "in_progress")], [], [login])
    await region()
    await waitFor(
      () => expect(mocks.listDispatchBoard).toHaveBeenLastCalledWith([1, 2]),
      { timeout: 3_000 }
    )
  })
})

describe("DispatchBoard: regrouping", () => {
  const conversations = [
    conv(1, "in_progress"),
    conv(2, "in_progress"),
    conv(3, "in_progress"),
    conv(4, "in_progress"),
  ]
  const matters: DispatchMatter[] = [
    { id: "m1", name: "Login page", conversation_ids: [1, 2] },
  ]
  const menuOn = (text: string) =>
    fireEvent.contextMenu(screen.getByText(text).closest("button")!)

  it("moves a session to another matter, or makes it one of its own", async () => {
    renderBoard(conversations, [], matters)
    await region()
    menuOn("Task 3")
    // 单个的会话没有「单独成一件」「改名」。
    expect(screen.getAllByRole("menuitem")).toHaveLength(1)
    await userEvent.click(
      screen.getByRole("menuitem", { name: "Move to another matter" })
    )
    // 列的是别的事，不含它自己。
    const targets = await screen.findByRole("menu", {
      name: "Move to another matter",
    })
    expect(
      within(targets)
        .getAllByRole("menuitem")
        .map((item) => item.textContent)
        .sort()
    ).toEqual(["Login page", "Task 4"])
    fireEvent.click(
      within(targets).getByRole("menuitem", { name: "Login page" })
    )
    expect(mocks.moveDispatchSession).toHaveBeenCalledTimes(1)
    const [moved, to] = mocks.moveDispatchSession.mock.calls[0]
    expect(moved).toBe(3)
    expect([1, 2]).toContain(to)

    await userEvent.click(screen.getByRole("button", { name: /^Login page/ }))
    menuOn("Task 2")
    await userEvent.click(
      screen.getByRole("menuitem", { name: "Make it a matter of its own" })
    )
    expect(mocks.moveDispatchSession).toHaveBeenLastCalledWith(2, null)
  })

  it("reads again right after a change, also when nothing runs", async () => {
    renderBoard(
      [conv(1, "pending_review"), conv(2, "pending_review")],
      [],
      [{ ...matters[0] }]
    )
    await region()
    // 都安静了：不再隔几秒读一次，只有改动才会让它重新读。
    await act(() => new Promise((resolve) => setTimeout(resolve, 4_500)))
    const before = mocks.listDispatchBoard.mock.calls.length
    await userEvent.click(screen.getByRole("button", { name: /^Login page/ }))
    menuOn("Task 2")
    mocks.listDispatchBoard.mockResolvedValue({
      now: new Date().toISOString(),
      tag_id: TAG,
      sessions: [],
      matters: [],
    })
    await userEvent.click(
      screen.getByRole("menuitem", { name: "Make it a matter of its own" })
    )
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /^Login page/ })).toBeNull()
    )
    expect(mocks.listDispatchBoard.mock.calls.length).toBeGreaterThan(before)
    expect(screen.getAllByRole("listitem")).toHaveLength(2)
  }, 15_000)

  it("renames a matter, and keeps the text when that fails", async () => {
    renderBoard(conversations, [], matters)
    await region()
    menuOn("Login page")
    await userEvent.click(
      screen.getByRole("menuitem", { name: "Rename this matter…" })
    )
    const box = await screen.findByRole("textbox", {
      name: "Rename this matter",
    })
    expect(box).toHaveValue("Login page")
    const save = screen.getByRole("button", { name: "Save" })
    await userEvent.clear(box)
    expect(save).toBeDisabled()

    mocks.renameDispatchMatter.mockRejectedValueOnce(new Error("offline"))
    await userEvent.type(box, " Sign-in page ")
    await userEvent.click(save)
    expect(mocks.toastError).toHaveBeenCalledWith(
      "Could not rename it: offline"
    )
    expect(box).toHaveValue(" Sign-in page ")

    await userEvent.type(box, "{Enter}")
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(mocks.renameDispatchMatter).toHaveBeenCalledTimes(2)
    const [id, name] = mocks.renameDispatchMatter.mock.calls[1]
    expect([1, 2]).toContain(id)
    expect(name).toBe("Sign-in page")
  })

  it("says so when a move fails", async () => {
    mocks.moveDispatchSession.mockRejectedValue(new Error("gone"))
    renderBoard(conversations, [], matters)
    await region()
    await userEvent.click(screen.getByRole("button", { name: /^Login page/ }))
    menuOn("Task 1")
    await userEvent.click(
      screen.getByRole("menuitem", { name: "Make it a matter of its own" })
    )
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("Could not move it: gone")
    )
  })

  it("has no menu when there is nothing to choose, or the server cannot do it", async () => {
    const { unmount } = renderBoard([conv(1, "in_progress")], [], [])
    await region()
    menuOn("Task 1")
    expect(screen.queryByRole("menu")).toBeNull()
    unmount()

    renderBoard(conversations)
    const board = await region()
    expect(within(board).getAllByRole("listitem")).toHaveLength(4)
    menuOn("Task 1")
    expect(screen.queryByRole("menu")).toBeNull()
  })
})
