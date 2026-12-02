import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  createBrainstormSession,
  deleteConversation,
  listBrainstormSessions,
  startBrainstormDiscussion,
  updateConversationTitle,
} from "@/lib/api"
import type {
  BrainstormSession,
  DbConversationSummary,
  FolderDetail,
} from "@/lib/types"
import { useAwaitingUserStore } from "@/stores/awaiting-user-store"
import { DISPATCHER_HANDOFF_STORAGE_KEY } from "@/components/dispatcher/dispatcher-handoff"

import {
  BrainstormPage,
  BrainstormPageTitle,
  brainstormStatusOf,
} from "./brainstorm-page"

const spies = vi.hoisted(() => ({
  registerLiveSurfaceKeys: vi.fn(),
  setRoute: vi.fn(),
  listeners: new Map<string, (payload: unknown) => void>(),
}))

vi.mock("@/lib/api", () => ({
  listBrainstormSessions: vi.fn(),
  createBrainstormSession: vi.fn(),
  startBrainstormDiscussion: vi.fn(),
  updateConversationTitle: vi.fn(),
  deleteConversation: vi.fn(),
  acpListAwaitingUser: vi.fn(async () => []),
}))
vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(async (event: string, handler: (p: unknown) => void) => {
    spies.listeners.set(event, handler)
    return () => spies.listeners.delete(event)
  }),
  onTransportReconnect: vi.fn(() => null),
}))
vi.mock("@/contexts/acp-connections-context", () => ({
  useAcpActions: () => ({
    registerLiveSurfaceKeys: spies.registerLiveSurfaceKeys,
  }),
}))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }))
// #2161：网页和服务器之间断了没有。
const net = vi.hoisted(() => ({ offline: false }))
vi.mock("@/hooks/use-web-offline", () => ({
  useWebOffline: () => net.offline,
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({
    routeId: "brainstorm",
    setRoute: spies.setRoute,
    openConversations: vi.fn(),
  }),
}))
// 对话用的是现成的对话界面（和调度员页面同一个），这里只看页面交给它的东西：
// 哪个对话、在哪个目录、要不要替用户发一句话。
vi.mock("@/components/canvas/canvas-conversation-surface", () => ({
  CanvasConversationSurface: (props: {
    contextKey: string
    conversationId: number
    draftTarget?: { workingDir?: string }
    sendRequest?: { id: string; text: string } | null
  }) => (
    <div
      data-testid="brainstorm-surface"
      data-conversation-id={props.conversationId}
      data-context-key={props.contextKey}
      data-working-dir={props.draftTarget?.workingDir}
      data-send-id={props.sendRequest?.id ?? ""}
      data-send-text={props.sendRequest?.text ?? ""}
    />
  ),
}))

const mockList = vi.mocked(listBrainstormSessions)
const mockCreate = vi.mocked(createBrainstormSession)
const mockStart = vi.mocked(startBrainstormDiscussion)
const mockRename = vi.mocked(updateConversationTitle)
const mockDelete = vi.mocked(deleteConversation)

const FOLDER = {
  id: 77,
  name: "brainstorm",
  path: "/data/brainstorm",
  kind: "brainstorm",
} as unknown as FolderDetail

function conv(
  id: number,
  title: string,
  extra: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  return {
    id,
    folder_id: FOLDER.id,
    title,
    title_locked: true,
    agent_type: "claude_code",
    status: "pending_review",
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 0,
    child_count: 0,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    pinned_at: null,
    ...extra,
  }
}

function session(
  conversation: DbConversationSummary,
  extra: Partial<BrainstormSession> = {}
): BrainstormSession {
  return { conversation, note: null, results: [], started: false, ...extra }
}

/** 在随手记里打字。分栏（react-resizable-panels）在 jsdom 里会吞掉按下指针时
 *  的默认动作（所有元素的位置都是 0，点哪儿都算点在拖动条上），点一下聚焦不了，
 *  所以先直接聚焦再打字。 */
async function typeNote(input: HTMLElement, text: string) {
  act(() => input.focus())
  await userEvent.type(input, text, { skipClick: true })
}

function renderPage() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <BrainstormPageTitle />
      <BrainstormPage />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  net.offline = false
  spies.listeners.clear()
  localStorage.clear()
  useAwaitingUserStore.setState({
    bySession: new Map(),
    byTaskConversation: new Set(),
    byConversation: new Map(),
    attachedSessions: new Set(),
  })
})

describe("BrainstormPage", () => {
  it("lists the sessions newest first and opens the first one", async () => {
    mockList.mockResolvedValue({
      folder: FOLDER,
      sessions: [
        session(conv(2, "Newer idea"), { note: "Newer idea" }),
        session(conv(1, "Older idea", { message_count: 4 })),
      ],
    })
    renderPage()
    expect(screen.getByText("Brainstorm")).toBeInTheDocument()
    const surface = await screen.findByTestId("brainstorm-surface")
    expect(surface).toHaveAttribute("data-conversation-id", "2")
    expect(surface).toHaveAttribute("data-working-dir", "/data/brainstorm")
    const rows = screen.getAllByTestId("brainstorm-row")
    expect(rows.map((r) => r.getAttribute("data-conversation-id"))).toEqual([
      "2",
      "1",
    ])
    expect(spies.registerLiveSurfaceKeys).toHaveBeenLastCalledWith(
      "brainstorm",
      new Set(["brainstorm-conversation-2"])
    )
  })

  it("Enter in the quick note creates a session on top and selects it", async () => {
    mockList.mockResolvedValue({
      folder: FOLDER,
      sessions: [session(conv(1, "Old", { message_count: 3 }))],
    })
    mockCreate.mockResolvedValue({
      folder: FOLDER,
      // 后端新建会话的默认状态就是 in_progress（conversation_service::create）。
      session: session(conv(5, "A new thought", { status: "in_progress" }), {
        note: "A new thought",
      }),
    })
    renderPage()
    await screen.findByTestId("brainstorm-surface")
    const input = screen.getByPlaceholderText("Jot down an idea…")
    await typeNote(input, "A new thought{Enter}")
    await waitFor(() =>
      expect(mockCreate).toHaveBeenCalledWith({ note: "A new thought" })
    )
    await waitFor(() =>
      expect(screen.getByTestId("brainstorm-surface")).toHaveAttribute(
        "data-conversation-id",
        "5"
      )
    )
    const rows = screen.getAllByTestId("brainstorm-row")
    expect(rows[0]).toHaveAttribute("data-conversation-id", "5")
    expect(rows[0]).toHaveAttribute("aria-current", "true")
    expect(rows[0].querySelector("[data-brainstorm-status]")).toHaveTextContent(
      "Just noted"
    )
    expect(input).toHaveValue("")
  })

  it("does not create a session from blank text", async () => {
    mockList.mockResolvedValue({ folder: FOLDER, sessions: [] })
    renderPage()
    const input = await screen.findByPlaceholderText("Jot down an idea…")
    await typeNote(input, "   {Enter}")
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it("keeps the quick note text when creating fails", async () => {
    mockList.mockResolvedValue({ folder: FOLDER, sessions: [] })
    mockCreate.mockRejectedValue(new Error("disk full"))
    renderPage()
    const input = await screen.findByPlaceholderText("Jot down an idea…")
    await typeNote(input, "Keep me{Enter}")
    await screen.findByText(/disk full/)
    expect(input).toHaveValue("Keep me")
  })

  it("keeps an unsent quick note across a reload, and clears it once saved", async () => {
    mockList.mockResolvedValue({ folder: FOLDER, sessions: [] })
    mockCreate.mockResolvedValue({
      folder: FOLDER,
      session: session(conv(6, "Half typed"), { note: "Half typed" }),
    })
    const first = renderPage()
    const input = await screen.findByPlaceholderText("Jot down an idea…")
    await typeNote(input, "Half typed")
    first.unmount()
    renderPage()
    const again = await screen.findByPlaceholderText("Jot down an idea…")
    expect(again).toHaveValue("Half typed")
    await typeNote(again, "{Enter}")
    await waitFor(() =>
      expect(mockCreate).toHaveBeenCalledWith({ note: "Half typed" })
    )
    await waitFor(() => expect(again).toHaveValue(""))
    expect(localStorage.getItem("brainstorm:quick-note-draft")).toBeNull()
  })

  it("a just-noted session shows its note and sends it on Start discussion", async () => {
    mockList.mockResolvedValue({
      folder: FOLDER,
      sessions: [session(conv(3, "Line one"), { note: "Line one\nline two" })],
    })
    renderPage()
    const surface = await screen.findByTestId("brainstorm-surface")
    expect(surface).toHaveAttribute("data-send-text", "")
    const noteBox = screen.getByTestId("brainstorm-note")
    expect(noteBox).toHaveTextContent("Line one")
    expect(noteBox).toHaveTextContent("line two")
    mockStart.mockResolvedValue({ first: true })
    await userEvent.click(
      screen.getByRole("button", { name: "Start discussion" })
    )
    await waitFor(() =>
      expect(screen.getByTestId("brainstorm-surface")).toHaveAttribute(
        "data-send-text",
        "Line one\nline two"
      )
    )
    expect(mockStart).toHaveBeenCalledWith(3)
    // 发出去以后这一块收起来，列表里也不再是「刚记下」。
    expect(screen.queryByTestId("brainstorm-note")).toBeNull()
    expect(
      screen.queryByRole("button", { name: "Start discussion" })
    ).toBeNull()
    const row = screen.getAllByTestId("brainstorm-row")[0]
    expect(within(row).getByText("Discussing")).toBeInTheDocument()
  })

  it("does not send the note again when the server says the discussion already started", async () => {
    mockList.mockResolvedValue({
      folder: FOLDER,
      sessions: [session(conv(3, "Line one"), { note: "Line one" })],
    })
    renderPage()
    await screen.findByTestId("brainstorm-surface")
    // 别的窗口（或刷新前）已经点过：服务器回「早就开始过了」。
    mockList.mockResolvedValue({
      folder: FOLDER,
      sessions: [
        session(conv(3, "Line one"), { note: "Line one", started: true }),
      ],
    })
    mockStart.mockResolvedValue({ first: false })
    await userEvent.click(
      screen.getByRole("button", { name: "Start discussion" })
    )
    await waitFor(() => expect(mockStart).toHaveBeenCalledWith(3))
    await waitFor(() =>
      expect(screen.queryByTestId("brainstorm-note")).toBeNull()
    )
    expect(screen.getByTestId("brainstorm-surface")).toHaveAttribute(
      "data-send-text",
      ""
    )
    const row = screen.getAllByTestId("brainstorm-row")[0]
    expect(within(row).getByText("Discussing")).toBeInTheDocument()
  })

  // #2161：离线时「开始讨论」做不了（要服务器记下、智能体回答），置灰并说明。
  it("greys out Start discussion while offline, saying why", async () => {
    net.offline = true
    mockList.mockResolvedValue({
      folder: FOLDER,
      sessions: [session(conv(3, "Line one"), { note: "Line one" })],
    })
    renderPage()
    await screen.findByTestId("brainstorm-surface")
    const btn = screen.getByRole("button", { name: "Start discussion" })
    expect(btn).toBeDisabled()
    expect(btn).toHaveAttribute(
      "title",
      enMessages.WebConnection.offlineUnavailable
    )
    await userEvent.click(btn)
    expect(mockStart).not.toHaveBeenCalled()
    // 随手记本身照样能看。
    expect(screen.getByTestId("brainstorm-note")).toHaveTextContent("Line one")
  })

  it("keeps the note and Start discussion when starting fails", async () => {
    mockList.mockResolvedValue({
      folder: FOLDER,
      sessions: [session(conv(3, "Line one"), { note: "Line one" })],
    })
    mockStart.mockRejectedValue(new Error("offline"))
    renderPage()
    await screen.findByTestId("brainstorm-surface")
    await userEvent.click(
      screen.getByRole("button", { name: "Start discussion" })
    )
    await screen.findByText(/offline/)
    expect(screen.getByTestId("brainstorm-note")).toBeInTheDocument()
    expect(screen.getByTestId("brainstorm-surface")).toHaveAttribute(
      "data-send-text",
      ""
    )
  })

  it("after a reload a started idea (0 messages on the list) stays discussed", async () => {
    mockList.mockResolvedValue({
      folder: FOLDER,
      sessions: [
        session(conv(8, "Shorter docs home"), {
          note: "Shorter docs home",
          started: true,
        }),
        session(conv(9, "Add a CHANGELOG"), {
          note: "Add a CHANGELOG",
          started: true,
          results: [
            {
              project: "demo",
              path: "/w/demo/.cowork/brainstorm/changelog.md",
              title: "CHANGELOG",
              total: 3,
              done: 0,
              registeredAt: "2026-12-01T00:00:00Z",
            },
          ],
        }),
      ],
    })
    renderPage()
    await screen.findByTestId("brainstorm-surface")
    const statusOf = (id: number) =>
      screen
        .getAllByTestId("brainstorm-row")
        .find((r) => r.getAttribute("data-conversation-id") === String(id))!
        .querySelector("[data-brainstorm-status]")!
    expect(statusOf(8)).toHaveTextContent("Discussing")
    expect(statusOf(9)).toHaveTextContent("Has results · 3 items")
    expect(screen.queryByTestId("brainstorm-note")).toBeNull()
    expect(
      screen.queryByRole("button", { name: "Start discussion" })
    ).toBeNull()
    // 有结果的那条：结果卡片下面也没有「开始讨论」。
    await userEvent.click(
      within(screen.getAllByTestId("brainstorm-row")[1]).getByText(
        "Add a CHANGELOG"
      )
    )
    await screen.findByTestId("brainstorm-results")
    expect(screen.queryByTestId("brainstorm-note")).toBeNull()
    expect(
      screen.queryByRole("button", { name: "Start discussion" })
    ).toBeNull()
  })

  it("a session that already has messages shows no Start discussion", async () => {
    mockList.mockResolvedValue({
      folder: FOLDER,
      sessions: [
        session(conv(3, "Talked", { message_count: 2 }), { note: "Talked" }),
      ],
    })
    renderPage()
    await screen.findByTestId("brainstorm-surface")
    expect(
      screen.queryByRole("button", { name: "Start discussion" })
    ).toBeNull()
  })

  it("shows each row's status text", async () => {
    useAwaitingUserStore.setState({
      byConversation: new Map([[14, "question"]]),
    })
    mockList.mockResolvedValue({
      folder: FOLDER,
      sessions: [
        session(conv(10, "Noted", { status: "in_progress" }), {
          note: "Noted",
        }),
        session(conv(11, "Talking", { message_count: 2 })),
        session(conv(12, "Done", { message_count: 6 }), {
          results: [
            {
              project: "alpha",
              path: "/w/alpha/.cowork/brainstorm/a.md",
              title: "A",
              total: 3,
              done: 1,
              registeredAt: "2026-12-01T00:00:00Z",
            },
            {
              project: "beta",
              path: "/w/beta/.cowork/brainstorm/b.md",
              title: "B",
              total: 2,
              done: 0,
              registeredAt: "2026-12-01T00:00:00Z",
            },
          ],
        }),
        session(conv(13, "Busy", { message_count: 2, status: "in_progress" })),
        session(
          conv(14, "Asking", { message_count: 2, status: "in_progress" })
        ),
      ],
    })
    renderPage()
    await screen.findByTestId("brainstorm-surface")
    const statusOf = (id: number) =>
      screen
        .getAllByTestId("brainstorm-row")
        .find((r) => r.getAttribute("data-conversation-id") === String(id))!
        .querySelector("[data-brainstorm-status]")!
    expect(statusOf(10)).toHaveTextContent("Just noted")
    expect(statusOf(11)).toHaveTextContent("Discussing")
    expect(statusOf(12)).toHaveTextContent("Has results · 5 items")
    expect(statusOf(13)).toHaveTextContent("Running")
    expect(statusOf(14)).toHaveTextContent("Waiting for you")
  })

  it("follows live status and title changes, and drops deleted rows", async () => {
    mockList.mockResolvedValue({
      folder: FOLDER,
      sessions: [
        session(conv(20, "First", { message_count: 2 })),
        session(conv(21, "Second", { message_count: 2 })),
      ],
    })
    renderPage()
    await screen.findByTestId("brainstorm-surface")
    await waitFor(() =>
      expect(spies.listeners.has("conversation://changed")).toBe(true)
    )
    const changed = spies.listeners.get("conversation://changed")!
    act(() => changed({ kind: "status", id: 21, status: "in_progress" }))
    act(() =>
      changed({
        kind: "upsert",
        summary: conv(20, "Renamed elsewhere", { message_count: 3 }),
      })
    )
    // 别的文件夹的会话不进这个列表。
    act(() =>
      changed({
        kind: "upsert",
        summary: conv(99, "Someone else", { folder_id: 5 }),
      })
    )
    const row21 = screen
      .getAllByTestId("brainstorm-row")
      .find((r) => r.getAttribute("data-conversation-id") === "21")!
    expect(within(row21).getByText("Running")).toBeInTheDocument()
    expect(screen.getByText("Renamed elsewhere")).toBeInTheDocument()
    expect(screen.queryByText("Someone else")).toBeNull()
    act(() => changed({ kind: "deleted", id: 21 }))
    expect(
      screen
        .getAllByTestId("brainstorm-row")
        .map((r) => r.getAttribute("data-conversation-id"))
    ).toEqual(["20"])
  })

  it("renames a session", async () => {
    mockList.mockResolvedValue({
      folder: FOLDER,
      sessions: [session(conv(30, "Old name", { message_count: 1 }))],
    })
    mockRename.mockResolvedValue(undefined)
    renderPage()
    await screen.findByTestId("brainstorm-surface")
    await userEvent.click(screen.getByRole("button", { name: "Rename" }))
    const field = screen.getByDisplayValue("Old name")
    await userEvent.clear(field)
    await userEvent.type(field, "New name{Enter}")
    await waitFor(() => expect(mockRename).toHaveBeenCalledWith(30, "New name"))
    expect(mockRename).toHaveBeenCalledTimes(1)
    expect(screen.getByText("New name")).toBeInTheDocument()
  })

  it("deletes a session after confirming and selects the next one", async () => {
    mockList.mockResolvedValue({
      folder: FOLDER,
      sessions: [
        session(conv(40, "Goner", { message_count: 1 })),
        session(conv(41, "Stayer", { message_count: 1 })),
      ],
    })
    mockDelete.mockResolvedValue(undefined)
    renderPage()
    await screen.findByTestId("brainstorm-surface")
    const row = screen.getAllByTestId("brainstorm-row")[0]
    await userEvent.click(within(row).getByRole("button", { name: "Delete" }))
    expect(mockDelete).not.toHaveBeenCalled()
    await userEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Delete",
      })
    )
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith(40))
    await waitFor(() =>
      expect(screen.getByTestId("brainstorm-surface")).toHaveAttribute(
        "data-conversation-id",
        "41"
      )
    )
    expect(screen.queryByText("Goner")).toBeNull()
  })

  it("shows a result card with each result's project, file and progress", async () => {
    mockList.mockResolvedValue({
      folder: FOLDER,
      sessions: [
        session(conv(5, "Split it", { message_count: 4 }), {
          results: [
            {
              project: "alpha",
              path: "/work/alpha/.cowork/brainstorm/2026-12-01-split.md",
              title: "Split it",
              total: 3,
              done: 1,
              registeredAt: "2026-12-01T01:00:00Z",
            },
          ],
        }),
      ],
    })
    renderPage()
    const card = await screen.findByTestId("brainstorm-results")
    const rows = within(card).getAllByTestId("brainstorm-result")
    expect(rows).toHaveLength(1)
    expect(rows[0]).toHaveTextContent("alpha")
    expect(rows[0]).toHaveTextContent("2026-12-01-split.md")
    expect(rows[0]).toHaveTextContent("1/3")
    expect(
      within(rows[0]).getByRole("button", { name: "Hand to dispatcher" })
    ).toBeInTheDocument()
  })

  it("a session without results shows no result card", async () => {
    mockList.mockResolvedValue({
      folder: FOLDER,
      sessions: [session(conv(5, "Talking", { message_count: 2 }))],
    })
    renderPage()
    await screen.findByTestId("brainstorm-surface")
    expect(screen.queryByTestId("brainstorm-results")).toBeNull()
  })

  it("Hand to dispatcher queues the sentence and opens the dispatcher without sending", async () => {
    mockList.mockResolvedValue({
      folder: FOLDER,
      sessions: [
        session(conv(5, "Split it", { message_count: 4 }), {
          results: [
            {
              project: "alpha",
              path: "/work/alpha/.cowork/brainstorm/2026-12-01-split.md",
              title: "Split it",
              total: 3,
              done: 0,
              registeredAt: "2026-12-01T01:00:00Z",
            },
          ],
        }),
      ],
    })
    renderPage()
    await screen.findByTestId("brainstorm-results")
    await userEvent.click(
      screen.getByRole("button", { name: "Hand to dispatcher" })
    )
    expect(spies.setRoute).toHaveBeenCalledWith("dispatcher")
    expect(localStorage.getItem(DISPATCHER_HANDOFF_STORAGE_KEY)).toBe(
      "处理 alpha 的头脑风暴结果 /work/alpha/.cowork/brainstorm/2026-12-01-split.md"
    )
    // 这边的对话一句也没替用户发
    expect(screen.getByTestId("brainstorm-surface")).toHaveAttribute(
      "data-send-text",
      ""
    )
  })

  it("refreshes the result card when a result is registered", async () => {
    mockList.mockResolvedValue({
      folder: FOLDER,
      sessions: [session(conv(5, "Talking", { message_count: 2 }))],
    })
    renderPage()
    await screen.findByTestId("brainstorm-surface")
    await waitFor(() =>
      expect(spies.listeners.has("brainstorm://results-changed")).toBe(true)
    )
    act(() =>
      spies.listeners.get("brainstorm://results-changed")!({
        conversationId: 5,
        results: [
          {
            project: "beta",
            path: "/work/beta/.cowork/brainstorm/2026-12-01-plan.md",
            title: "Plan",
            total: 4,
            done: 2,
            registeredAt: "2026-12-01T02:00:00Z",
          },
        ],
      })
    )
    const card = await screen.findByTestId("brainstorm-results")
    expect(card).toHaveTextContent("beta")
    expect(card).toHaveTextContent("2026-12-01-plan.md")
    expect(card).toHaveTextContent("2/4")
  })

  it("shows a retry when the list cannot be read", async () => {
    mockList.mockRejectedValueOnce(new Error("offline"))
    mockList.mockResolvedValueOnce({ folder: FOLDER, sessions: [] })
    renderPage()
    await screen.findByText(/offline/)
    await userEvent.click(screen.getByRole("button", { name: "Retry" }))
    await screen.findByPlaceholderText("Jot down an idea…")
  })
})

describe("brainstormStatusOf", () => {
  const base = session(conv(1, "x"), { note: "x" })
  it("orders waiting > just noted > running > results > discussing", () => {
    expect(
      brainstormStatusOf(base, { awaiting: true, started: false })
    ).toEqual({ kind: "awaiting" })
    // 后端刚建的会话：状态是 in_progress、0 条消息、有原文，还是「刚记下」。
    const fresh = {
      ...base,
      conversation: { ...base.conversation, status: "in_progress" as const },
    }
    expect(
      brainstormStatusOf(fresh, { awaiting: false, started: false })
    ).toEqual({ kind: "noted" })
    expect(
      brainstormStatusOf(fresh, { awaiting: false, started: true })
    ).toEqual({ kind: "running" })
    expect(
      brainstormStatusOf(
        {
          ...fresh,
          conversation: { ...fresh.conversation, message_count: 2 },
        },
        { awaiting: false, started: false }
      )
    ).toEqual({ kind: "running" })
    expect(
      brainstormStatusOf(base, { awaiting: false, started: false })
    ).toEqual({ kind: "noted" })
    expect(
      brainstormStatusOf(base, { awaiting: false, started: true })
    ).toEqual({ kind: "discussing" })
    // 服务器记着已经开始过（刷新后列表里的消息数仍是 0）：不再是「刚记下」。
    expect(
      brainstormStatusOf(
        { ...base, started: true },
        { awaiting: false, started: false }
      )
    ).toEqual({ kind: "discussing" })
    expect(
      brainstormStatusOf(
        { ...base, note: null },
        { awaiting: false, started: false }
      )
    ).toEqual({ kind: "discussing" })
  })
})
