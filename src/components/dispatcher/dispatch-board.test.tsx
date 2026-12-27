import { act, render, screen, waitFor, within } from "@testing-library/react"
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
} from "@/lib/types"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  markConversationAccepted,
  useConversationSeenStore,
} from "@/stores/conversation-seen-store"

import { DISPATCH_BOARD_OPEN_KEY, DispatchBoard } from "./dispatch-board"

const mocks = vi.hoisted(() => ({
  listDispatchBoard: vi.fn(),
  isMobile: false,
  features: ["dispatch_board"] as string[],
  reconnect: null as (() => void) | null,
  change: null as ((change: ConversationChange) => void) | null,
}))
vi.mock("@/lib/api", () => ({ listDispatchBoard: mocks.listDispatchBoard }))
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
  sessions: DispatchBoardSession[] = []
) {
  useAppWorkspaceStore.setState({ conversations })
  mocks.listDispatchBoard.mockImplementation(async () => ({
    now: new Date().toISOString(),
    tag_id: TAG,
    sessions,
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
