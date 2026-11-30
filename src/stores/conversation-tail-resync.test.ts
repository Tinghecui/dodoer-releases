/**
 * 补新内容的三条读取路径只拉末尾（#1899 第 2 行）：`syncViewerDetail`、
 * `resyncUnseenTurnEnd`、`syncMissedTurns` 的「漏看的轮次」补读，在窗口里已加载
 * 的 turn 多于 40 条时，从「已加载末尾往前 40 条」读起，核对前缀指纹后把本地保留
 * 的前段和响应拼起来；起点、指纹、总数任何一项对不上就退回整窗重拉，旧服务端的
 * 完整详情原样使用。`refetchDetail` 仍然整窗重拉。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DbConversationDetail, MessageTurn } from "@/lib/types"
import type { LiveMessage } from "@/contexts/acp-connections-context"
import { extendPrefixFingerprint, FNV_SEED_HEX } from "@/lib/turn-window"
import {
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
  type ConversationRuntimeSession,
} from "@/stores/conversation-runtime-store"

vi.mock("@/lib/api", () => ({
  getFolderConversation: vi.fn(),
  getFolderConversationTurns: vi.fn(),
}))

const { getFolderConversation } = await import("@/lib/api")
const mockGet = vi.mocked(getFolderConversation)

const CID = 91
const SESSION = "sess-tail"

function ts(secs: number): string {
  return new Date(1_700_000_000_000 + secs * 1000).toISOString()
}

function turn(i: number): MessageTurn {
  const role: MessageTurn["role"] = i % 2 === 0 ? "user" : "assistant"
  return {
    id: `turn-${i}`,
    role,
    blocks: [{ type: "text", text: `text ${i}` }],
    timestamp: ts(i),
  }
}

function transcript(count: number): MessageTurn[] {
  return Array.from({ length: count }, (_, i) => turn(i))
}

function hashPrefix(full: MessageTurn[], count: number): string {
  const h = extendPrefixFingerprint(FNV_SEED_HEX, full.slice(0, count))
  if (h === null) throw new Error("fingerprint failed")
  return h
}

/** 服务端对 `full` 返回的、从 `offset` 起的窗口。 */
function windowOf(
  full: MessageTurn[],
  offset: number,
  overrides: Partial<DbConversationDetail> = {}
): DbConversationDetail {
  const before = full.slice(0, offset)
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
      message_count: full.length,
      child_count: 0,
      created_at: ts(0),
      updated_at: ts(full.length),
      pinned_at: null,
    },
    turns: full.slice(offset),
    session_stats: null,
    transcript_watermark: null,
    in_flight_user_turn_id: null,
    turns_offset: offset,
    turns_total: full.length,
    assistant_turns_before_offset: before.filter((t) => t.role === "assistant")
      .length,
    user_turns_before_offset: before.filter((t) => t.role === "user").length,
    prefix_hash: hashPrefix(full, offset),
    uncovered_prefix_max_ts: offset > 0 ? full[offset - 1].timestamp : null,
    ...overrides,
  }
}

// 断线前：记录有 100 条，窗口从第 10 条起（已加载 90 条）。
const BEFORE = transcript(100)
// 回来时：别处又跑了一轮，记录有 102 条。
const AFTER = transcript(102)
const LOADED = windowOf(BEFORE, 10)

function seed(overrides: Partial<ConversationRuntimeSession> = {}): void {
  const session: ConversationRuntimeSession = {
    conversationId: CID,
    externalId: SESSION,
    dbConversationId: CID,
    detail: LOADED,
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
    historyAssistantBaseline: null,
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

const actions = () => useConversationRuntimeStore.getState().actions
const session = () =>
  useConversationRuntimeStore.getState().byConversationId.get(CID)
const loadedIds = () => session()?.detail?.turns.map((t) => t.id)
const idsFrom = (full: MessageTurn[], from: number) =>
  full.slice(from).map((t) => t.id)

/** 拼出来的详情保留窗口原来的坐标，总数用响应的。 */
function expectStitchedWindow(total: number): void {
  const d = session()?.detail
  expect(d?.turns_offset).toBe(LOADED.turns_offset)
  expect(d?.prefix_hash).toBe(LOADED.prefix_hash)
  expect(d?.assistant_turns_before_offset).toBe(
    LOADED.assistant_turns_before_offset
  )
  expect(d?.user_turns_before_offset).toBe(LOADED.user_turns_before_offset)
  expect(d?.uncovered_prefix_max_ts).toBe(LOADED.uncovered_prefix_max_ts)
  expect(d?.turns_total).toBe(total)
}

beforeEach(() => {
  resetConversationRuntimeStore()
  mockGet.mockReset()
  vi.useFakeTimers()
})

afterEach(() => {
  resetConversationRuntimeStore()
  vi.useRealTimers()
})

describe("syncViewerDetail reads only the tail", () => {
  it("asks from 40 turns before the loaded end and stitches the response on", async () => {
    seed()
    mockGet.mockResolvedValue(windowOf(AFTER, 60))

    actions().syncViewerDetail(CID)
    await vi.advanceTimersByTimeAsync(0)

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(mockGet).toHaveBeenCalledWith(CID, { fromIndex: 60 })
    expect(loadedIds()).toEqual(idsFrom(AFTER, 10))
    expectStitchedWindow(102)
  })

  it("keeps asking for the whole window when 40 or fewer turns are loaded", async () => {
    const small = windowOf(BEFORE, 70)
    seed({ detail: small })
    mockGet.mockResolvedValue(windowOf(AFTER, 70))

    actions().syncViewerDetail(CID)
    await vi.advanceTimersByTimeAsync(0)

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(mockGet).toHaveBeenCalledWith(CID, { fromIndex: 70 })
    expect(loadedIds()).toEqual(idsFrom(AFTER, 70))
  })
})

describe("tail read falls back to the whole window", () => {
  it("when the response starts somewhere else than asked", async () => {
    seed()
    mockGet
      .mockResolvedValueOnce(windowOf(AFTER, 58))
      .mockResolvedValueOnce(windowOf(AFTER, 10))

    actions().syncViewerDetail(CID)
    await vi.advanceTimersByTimeAsync(0)

    expect(mockGet).toHaveBeenCalledTimes(2)
    expect(mockGet).toHaveBeenNthCalledWith(1, CID, { fromIndex: 60 })
    expect(mockGet).toHaveBeenNthCalledWith(2, CID, { fromIndex: 10 })
    expect(loadedIds()).toEqual(idsFrom(AFTER, 10))
    expect(session()?.detail?.prefix_hash).toBe(LOADED.prefix_hash)
  })

  it("when the response's prefix fingerprint does not match the local one", async () => {
    seed()
    mockGet
      .mockResolvedValueOnce(
        windowOf(AFTER, 60, { prefix_hash: "00000000000000ff" })
      )
      .mockResolvedValueOnce(windowOf(AFTER, 10))

    actions().syncViewerDetail(CID)
    await vi.advanceTimersByTimeAsync(0)

    expect(mockGet).toHaveBeenCalledTimes(2)
    expect(mockGet).toHaveBeenNthCalledWith(1, CID, { fromIndex: 60 })
    expect(mockGet).toHaveBeenNthCalledWith(2, CID, { fromIndex: 10 })
    expect(loadedIds()).toEqual(idsFrom(AFTER, 10))
  })

  it("when the transcript's total fell below the asked position", async () => {
    seed()
    const shrunk = transcript(50)
    mockGet
      .mockResolvedValueOnce(
        // 起点和指纹都对得上，只有总数掉到了请求位置以下。
        windowOf(AFTER, 60, { turns: [], turns_total: 50 })
      )
      .mockResolvedValueOnce(windowOf(shrunk, 10))

    actions().syncViewerDetail(CID)
    await vi.advanceTimersByTimeAsync(0)

    expect(mockGet).toHaveBeenCalledTimes(2)
    expect(mockGet).toHaveBeenNthCalledWith(1, CID, { fromIndex: 60 })
    expect(mockGet).toHaveBeenNthCalledWith(2, CID, { fromIndex: 10 })
    expect(loadedIds()).toEqual(idsFrom(shrunk, 10))
    expect(session()?.detail?.turns_total).toBe(50)
  })

  it("uses an old server's full detail (no window fields) as it is", async () => {
    seed()
    const legacy = windowOf(AFTER, 0, {
      turns_offset: null,
      turns_total: null,
      assistant_turns_before_offset: null,
      user_turns_before_offset: null,
      prefix_hash: null,
      uncovered_prefix_max_ts: null,
    })
    mockGet.mockResolvedValue(legacy)

    actions().syncViewerDetail(CID)
    await vi.advanceTimersByTimeAsync(0)

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(mockGet).toHaveBeenCalledWith(CID, { fromIndex: 60 })
    expect(session()?.detail?.turns_offset).toBeNull()
    expect(loadedIds()).toEqual(idsFrom(AFTER, 0))
  })
})

describe("resyncUnseenTurnEnd reads only the tail", () => {
  it("stitches the ended round's reply onto the loaded window", async () => {
    const live: LiveMessage = {
      id: "lm-1",
      role: "assistant",
      content: [{ type: "text", text: "head of the reply" }],
      startedAt: 0,
    }
    seed({
      optimisticTurns: [
        {
          id: "local-u1",
          role: "user",
          blocks: [{ type: "text", text: "text 100" }],
          timestamp: "",
        },
      ],
      liveMessage: live,
      syncState: "awaiting_persist",
      activeTurnToken: "tok-1",
      batchBoundaryIndex: 100,
    })
    mockGet.mockResolvedValue(windowOf(AFTER, 60))

    actions().markTurnEndUnseen(SESSION)
    actions().completeTurn(CID)
    await vi.advanceTimersByTimeAsync(0)

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(mockGet).toHaveBeenCalledWith(CID, { fromIndex: 60 })
    expect(session()?.localTurns).toEqual([])
    expect(loadedIds()).toEqual(idsFrom(AFTER, 10))
    expectStitchedWindow(102)
  })
})

describe("syncMissedTurns (sent here before) reads only the tail", () => {
  it("stitches the missed rounds onto the loaded window and drops localTurns", async () => {
    // 本端发过的一轮（全局第 100、101 条）还在 localTurns 里；断线期间别处
    // 又跑了一轮（第 102、103 条）。
    const full = transcript(104)
    seed({
      localTurns: [
        { ...turn(100), id: "local-u1" },
        { ...turn(101), id: "lm-1" },
      ],
      lastTurnOwned: true,
      batchBoundaryIndex: 100,
    })
    mockGet.mockResolvedValue(windowOf(full, 60))

    actions().syncMissedTurns(CID)
    await vi.advanceTimersByTimeAsync(0)

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(mockGet).toHaveBeenCalledWith(CID, { fromIndex: 60 })
    expect(session()?.localTurns).toEqual([])
    expect(loadedIds()).toEqual(idsFrom(full, 10))
    expectStitchedWindow(104)
  })
})

describe("refetchDetail still reloads the whole window", () => {
  it("asks from the window start even with more than 40 turns loaded", async () => {
    seed()
    mockGet.mockResolvedValue(windowOf(AFTER, 10))

    actions().refetchDetail(CID)
    await vi.advanceTimersByTimeAsync(0)

    expect(mockGet).toHaveBeenCalledTimes(1)
    expect(mockGet).toHaveBeenCalledWith(CID, { fromIndex: 10 })
    expect(loadedIds()).toEqual(idsFrom(AFTER, 10))
  })
})
