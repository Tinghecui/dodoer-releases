/**
 * 断线期间别处跑完的一轮（#1899 第 1 行）：对话开着、本端空闲时断线，期间别的
 * 设备在这个对话里跑完了一轮。断线时广播没有接收者，`conversation://changed`
 * 丢了；重连回调只重拉侧栏列表的话，打开着的正文还停在断线前。
 *
 * 修法：重连后把重拉到的列表和重拉之前的逐行比较（`updated_at`、
 * `message_count`、`status`），行变了的打开着的会话补读正文；没变的不读。
 */
import { act, render } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { AppWorkspaceProvider } from "@/contexts/app-workspace-context"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import {
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
  type ConversationRuntimeSession,
} from "@/stores/conversation-runtime-store"
import type {
  ConversationStatus,
  DbConversationDetail,
  DbConversationSummary,
  MessageTurn,
} from "@/lib/types"

const h = vi.hoisted(() => ({
  handler: null as null | ((change: unknown) => void),
  reconnect: null as null | (() => void),
  listAll: vi.fn(async () => [] as unknown[]),
  getFolderConversation: vi.fn(),
}))

vi.mock("@/stores/tab-store", () => ({
  useTabStore: { getState: () => ({ closeTabsByFolder: vi.fn() }) },
}))

vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(async (event: string, handler: (c: unknown) => void) => {
    if (event === "conversation://changed") h.handler = handler
    return vi.fn()
  }),
  // 第一个注册的是会话那一组的重连回调，后面是文件夹的。
  onTransportReconnect: vi.fn((cb: () => void) => {
    if (h.reconnect == null) h.reconnect = cb
    return vi.fn()
  }),
}))

vi.mock("@/lib/api", () => ({
  listAllConversations: h.listAll,
  listAllFolderDetails: vi.fn(async () => []),
  listOpenFolderDetails: vi.fn(async () => []),
  listFolderGroups: vi.fn(async () => []),
  getFolderConversation: h.getFolderConversation,
  getFolderConversationTurns: vi.fn(),
  getGitBranch: vi.fn(async () => null),
  getGitHead: vi.fn(async () => ({
    is_repo: false,
    branch: null,
    detached: false,
    short_sha: null,
  })),
  openFolder: vi.fn(),
  openFolderById: vi.fn(),
  removeFolderFromWorkspace: vi.fn(),
  applySidebarLayout: vi.fn(),
  createFolderGroup: vi.fn(),
  updateFolderGroup: vi.fn(),
  deleteFolderGroup: vi.fn(),
  setFolderGroup: vi.fn(),
  getFolder: vi.fn(),
}))

vi.mock("@/contexts/acp-connections-context", () => ({
  useAcpEvent: vi.fn(),
}))

const CID = 7
const OTHER = 8

function summary(
  id: number,
  overrides: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  const status: ConversationStatus = "completed"
  return {
    id,
    folder_id: 1,
    title: null,
    title_locked: false,
    agent_type: "claude_code",
    status,
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: `sess-${id}`,
    message_count: 2,
    child_count: 0,
    created_at: "2026-11-30T00:00:00.000Z",
    updated_at: "2026-11-30T01:00:00.000Z",
    pinned_at: null,
    ...overrides,
  }
}

function userTurn(id: string, text: string): MessageTurn {
  return { id, role: "user", blocks: [{ type: "text", text }], timestamp: "" }
}
function assistantTurn(id: string, text: string): MessageTurn {
  return {
    id,
    role: "assistant",
    blocks: [{ type: "text", text }],
    timestamp: "",
  }
}

function detail(id: number, turns: MessageTurn[]): DbConversationDetail {
  return {
    summary: summary(id, { message_count: turns.length }),
    turns,
    session_stats: null,
    transcript_watermark: null,
    in_flight_user_turn_id: null,
  }
}

const HISTORY = [userTurn("t-0", "hi"), assistantTurn("t-1", "hello")]

function openViewer(id: number): void {
  const session: ConversationRuntimeSession = {
    conversationId: id,
    externalId: `sess-${id}`,
    dbConversationId: id,
    detail: detail(id, HISTORY),
    detailLoading: false,
    detailError: null,
    acpLoadError: null,
    localTurns: [],
    backgroundTurns: [],
    pendingBackgroundSettlements: [],
    pendingCancelledTurnReports: null,
    optimisticTurns: [],
    liveMessage: null,
    syncState: "idle",
    activeTurnToken: null,
    lastTurnOwned: false,
    liveOwnsActiveTurn: false,
    delegationKickoffText: null,
    sessionStats: null,
    historyAssistantBaseline: 0,
    batchBoundaryIndex: null,
    batchBoundaryPrefixHash: null,
    loadingOlderTurns: false,
    olderTurnsPrependEpoch: 0,
    pendingOutOfTurnContent: false,
    pendingCleanup: false,
  }
  const prev = useConversationRuntimeStore.getState()
  const byConversationId = new Map(prev.byConversationId)
  byConversationId.set(id, session)
  const byExternal = new Map(prev.conversationIdByExternalId)
  byExternal.set(`sess-${id}`, id)
  useConversationRuntimeStore.setState({
    byConversationId,
    conversationIdByExternalId: byExternal,
  })
}

async function mount(initial: DbConversationSummary[]) {
  h.listAll.mockResolvedValueOnce(initial)
  render(
    <AppWorkspaceProvider>
      <div />
    </AppWorkspaceProvider>
  )
  await act(async () => {})
}

async function reconnect() {
  await act(async () => {
    h.reconnect?.()
  })
  // 补读的第一次读取在 0ms 的定时器里，再让 promise 落地。
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

const turnIds = (id: number) =>
  useConversationRuntimeStore
    .getState()
    .byConversationId.get(id)
    ?.detail?.turns.map((t) => t.id)

beforeEach(() => {
  h.handler = null
  h.reconnect = null
  h.listAll.mockReset()
  h.listAll.mockResolvedValue([])
  h.getFolderConversation.mockReset()
  resetAppWorkspaceStore()
  resetConversationRuntimeStore()
})

describe("reconnect after a turn ran elsewhere while offline", () => {
  it("in-session nudge (control): conversation://changed reads the detail", async () => {
    await mount([summary(CID)])
    openViewer(CID)
    h.getFolderConversation.mockResolvedValue(
      detail(CID, [...HISTORY, userTurn("t-2", "q"), assistantTurn("t-3", "a")])
    )
    await act(async () => {
      h.handler?.({
        kind: "upsert",
        summary: summary(CID, { message_count: 4 }),
      })
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(turnIds(CID)).toEqual(["t-0", "t-1", "t-2", "t-3"])
  })

  it("reconnect: a changed row's open detail gets the missed turn", async () => {
    await mount([summary(CID), summary(OTHER)])
    openViewer(CID)
    openViewer(OTHER)
    h.listAll.mockResolvedValueOnce([
      summary(CID, {
        message_count: 4,
        updated_at: "2026-11-30T02:00:00.000Z",
      }),
      summary(OTHER),
    ])
    h.getFolderConversation.mockResolvedValue(
      detail(CID, [...HISTORY, userTurn("t-2", "q"), assistantTurn("t-3", "a")])
    )

    await reconnect()

    expect(h.getFolderConversation).toHaveBeenCalledTimes(1)
    expect(h.getFolderConversation.mock.calls[0][0]).toBe(CID)
    expect(turnIds(CID)).toEqual(["t-0", "t-1", "t-2", "t-3"])
    expect(turnIds(OTHER)).toEqual(["t-0", "t-1"])
  })

  it("reconnect: a status-only change also counts", async () => {
    await mount([summary(CID, { status: "in_progress" })])
    openViewer(CID)
    h.listAll.mockResolvedValueOnce([summary(CID)])
    h.getFolderConversation.mockResolvedValue(detail(CID, HISTORY))
    await reconnect()
    expect(h.getFolderConversation).toHaveBeenCalledTimes(1)
  })

  it("reconnect: unchanged rows send no detail request", async () => {
    await mount([summary(CID), summary(OTHER)])
    openViewer(CID)
    openViewer(OTHER)
    h.listAll.mockResolvedValueOnce([summary(CID), summary(OTHER)])
    await reconnect()
    expect(h.listAll).toHaveBeenCalledTimes(2)
    expect(h.getFolderConversation).not.toHaveBeenCalled()
  })

  it("reconnect: a row absent before the refetch is not read", async () => {
    await mount([])
    openViewer(CID)
    h.listAll.mockResolvedValueOnce([summary(CID, { message_count: 4 })])
    await reconnect()
    expect(h.getFolderConversation).not.toHaveBeenCalled()
  })

  it("reconnect: a failed refetch does nothing", async () => {
    await mount([summary(CID)])
    openViewer(CID)
    h.listAll.mockRejectedValueOnce(new Error("offline"))
    await reconnect()
    expect(h.getFolderConversation).not.toHaveBeenCalled()
    expect(useAppWorkspaceStore.getState().conversations).toHaveLength(1)
  })
})
