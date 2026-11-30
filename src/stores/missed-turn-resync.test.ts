/**
 * 重连后补读漏看的轮次（#1899 第 1 行）：断线期间别处在打开着的对话里跑完了
 * 一轮，重连回来侧栏列表里这一行变了，`syncMissedTurns` 补读正文。
 *
 *   - 纯查看的会话走现有的 `syncViewerDetail`；
 *   - 本端发过消息（`localTurns` 非空、`lastTurnOwned`）、现在空闲的会话先读一次，
 *     读回来的记录确实比本地多出用户消息、末尾是回复才提交，否则一个字段都不动；
 *   - 正在发、正在收、还没加载过详情的会话不读。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DbConversationDetail, MessageTurn } from "@/lib/types"
import type { LiveMessage } from "@/contexts/acp-connections-context"
import {
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
  type ConversationRuntimeSession,
} from "@/stores/conversation-runtime-store"

vi.mock("@/lib/api", () => ({
  getFolderConversation: vi.fn(),
}))

const { getFolderConversation } = await import("@/lib/api")
const mockGet = vi.mocked(getFolderConversation)

const CID = 42
const SESSION = "sess-missed"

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

function detail(
  turns: MessageTurn[],
  inFlightUserTurnId: string | null = null
): DbConversationDetail {
  return {
    summary: {
      id: CID,
      folder_id: 1,
      agent_type: "claude_code",
      title: null,
      title_locked: false,
      status: "completed",
      kind: "regular",
      model: null,
      git_branch: null,
      external_id: SESSION,
      message_count: turns.length,
      child_count: 0,
      created_at: "2026-11-30T00:00:00.000Z",
      updated_at: "2026-11-30T00:00:00.000Z",
      pinned_at: null,
    },
    turns,
    session_stats: null,
    transcript_watermark: null,
    in_flight_user_turn_id: inFlightUserTurnId,
  }
}

function live(id: string, text: string): LiveMessage {
  return {
    id,
    role: "assistant",
    content: [{ type: "text", text }],
    startedAt: 0,
  }
}

// 断线前已经加载好的历史：一问一答。
const HISTORY = [userTurn("t-0", "first"), assistantTurn("t-1", "answer 1")]

function seed(overrides: Partial<ConversationRuntimeSession> = {}): void {
  const session: ConversationRuntimeSession = {
    conversationId: CID,
    externalId: SESSION,
    dbConversationId: CID,
    detail: detail(HISTORY),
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
    ...overrides,
  }
  useConversationRuntimeStore.setState({
    byConversationId: new Map([[CID, session]]),
    conversationIdByExternalId: new Map([[SESSION, CID]]),
  })
}

// 本端在断线前发过一轮：`localTurns` 里是这一轮的问和答，批次从全局第 2 条起。
const LOCAL = [userTurn("local-u1", "mine"), assistantTurn("lm-1", "my reply")]
function seedOwner(overrides: Partial<ConversationRuntimeSession> = {}) {
  seed({
    localTurns: LOCAL,
    lastTurnOwned: true,
    batchBoundaryIndex: 2,
    ...overrides,
  })
}

const actions = () => useConversationRuntimeStore.getState().actions
const session = () =>
  useConversationRuntimeStore.getState().byConversationId.get(CID)

beforeEach(() => {
  resetConversationRuntimeStore()
  mockGet.mockReset()
  vi.useFakeTimers()
})

afterEach(() => {
  resetConversationRuntimeStore()
  vi.useRealTimers()
})

describe("syncMissedTurns: pure viewer", () => {
  it("reads the detail and lands the turn another client ran", async () => {
    seed()
    const persisted = detail([
      ...HISTORY,
      userTurn("t-2", "from phone"),
      assistantTurn("t-3", "phone answer"),
    ])
    mockGet.mockResolvedValue(persisted)

    actions().syncMissedTurns(CID)
    await vi.advanceTimersByTimeAsync(0)

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(session()?.detail?.turns.map((t) => t.id)).toEqual([
      "t-0",
      "t-1",
      "t-2",
      "t-3",
    ])
  })

  it("skips a background tab whose detail was never loaded", async () => {
    seed({ detail: null })
    actions().syncMissedTurns(CID)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(mockGet).not.toHaveBeenCalled()
  })

  it("skips a session that is not open here", async () => {
    seed()
    actions().syncMissedTurns(999)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(mockGet).not.toHaveBeenCalled()
  })
})

describe("syncMissedTurns: idle session that sent here before", () => {
  it("commits a read that holds more prompts than localTurns, replacing them", async () => {
    seedOwner()
    mockGet.mockResolvedValue(
      detail([
        ...HISTORY,
        userTurn("t-2", "mine"),
        assistantTurn("t-3", "my reply"),
        userTurn("t-4", "from phone"),
        assistantTurn("t-5", "phone answer"),
      ])
    )

    actions().syncMissedTurns(CID)
    await vi.advanceTimersByTimeAsync(0)

    expect(mockGet).toHaveBeenCalledTimes(1)
    const s = session()
    expect(s?.localTurns).toEqual([])
    expect(s?.detail?.turns.map((t) => t.id)).toEqual([
      "t-0",
      "t-1",
      "t-2",
      "t-3",
      "t-4",
      "t-5",
    ])
  })

  it("leaves localTurns and detail untouched when the read holds no extra prompt", async () => {
    seedOwner()
    const before = session()
    mockGet.mockResolvedValue(
      detail([...HISTORY, userTurn("t-2", "mine"), assistantTurn("t-3", "x")])
    )

    actions().syncMissedTurns(CID)
    await vi.advanceTimersByTimeAsync(30_000)

    expect(mockGet).toHaveBeenCalledTimes(1)
    const s = session()
    expect(s?.localTurns).toBe(before?.localTurns)
    expect(s?.detail).toBe(before?.detail)
  })

  it("polls while the extra prompt's reply has not been written yet", async () => {
    seedOwner()
    const pending = detail([
      ...HISTORY,
      userTurn("t-2", "mine"),
      assistantTurn("t-3", "my reply"),
      userTurn("t-4", "from phone"),
    ])
    const done = detail([
      ...pending.turns,
      assistantTurn("t-5", "phone answer"),
    ])
    mockGet.mockResolvedValueOnce(pending).mockResolvedValue(done)

    actions().syncMissedTurns(CID)
    await vi.advanceTimersByTimeAsync(0)
    expect(session()?.localTurns).toEqual(LOCAL)

    await vi.advanceTimersByTimeAsync(500)
    expect(mockGet).toHaveBeenCalledTimes(2)
    expect(session()?.localTurns).toEqual([])
    expect(session()?.detail?.turns.map((t) => t.id)).toEqual([
      "t-0",
      "t-1",
      "t-2",
      "t-3",
      "t-4",
      "t-5",
    ])
  })

  it("compares the last prompt when the batch start is unknown", async () => {
    seedOwner({ batchBoundaryIndex: null })
    mockGet.mockResolvedValueOnce(
      detail([...HISTORY, userTurn("t-2", "mine"), assistantTurn("t-3", "y")])
    )
    actions().syncMissedTurns(CID)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(session()?.localTurns).toEqual(LOCAL)

    mockGet.mockResolvedValue(
      detail([
        ...HISTORY,
        userTurn("t-2", "mine"),
        assistantTurn("t-3", "my reply"),
        userTurn("t-4", "from phone"),
        assistantTurn("t-5", "phone answer"),
      ])
    )
    actions().syncMissedTurns(CID)
    await vi.advanceTimersByTimeAsync(0)
    expect(session()?.localTurns).toEqual([])
    expect(session()?.detail?.turns).toHaveLength(6)
  })
})

describe("syncMissedTurns: sessions it must not touch", () => {
  const cases: [string, Partial<ConversationRuntimeSession>][] = [
    ["awaiting_persist", { syncState: "awaiting_persist" }],
    ["live stream", { liveMessage: live("lm-2", "streaming") }],
    ["optimistic turn", { optimisticTurns: [userTurn("o-1", "pending")] }],
  ]
  for (const [name, overrides] of cases) {
    it(`does not read a viewer with ${name}`, async () => {
      seed(overrides)
      const before = session()
      mockGet.mockResolvedValue(detail([...HISTORY, userTurn("t-2", "z")]))
      actions().syncMissedTurns(CID)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(mockGet).not.toHaveBeenCalled()
      expect(session()).toBe(before)
    })
    it(`does not read an owner with ${name}`, async () => {
      seedOwner(overrides)
      const before = session()
      mockGet.mockResolvedValue(detail([...HISTORY, userTurn("t-2", "z")]))
      actions().syncMissedTurns(CID)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(mockGet).not.toHaveBeenCalled()
      expect(session()).toBe(before)
    })
  }

  it("does not read an owner while a detail load is in flight", async () => {
    seedOwner({ detailLoading: true })
    const before = session()
    actions().syncMissedTurns(CID)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(mockGet).not.toHaveBeenCalled()
    expect(session()).toBe(before)
  })
})
