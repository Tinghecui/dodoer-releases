/**
 * #2161 第 3 行：会话内容的本机缓存。
 * - 打开会话拿到内容就存一份；
 * - 离线时打开，读本机存的那份来显示（标着存的时间），没存过的照旧是错误；
 * - 联网后照常从服务器取一段新的（不拿本机那份去拼），整份替换。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  __setOfflineCacheForTests,
  createMemoryOfflineCacheBackend,
  loadConversationDetailFromCache,
  saveConversationDetailToCache,
} from "@/lib/offline-cache"
import type { DbConversationDetail, MessageTurn } from "@/lib/types"
import {
  resetConversationRuntimeStore,
  TAIL_TURNS_DEFAULT,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"

vi.mock("@/lib/api", () => ({
  getFolderConversation: vi.fn(),
  getFolderConversationTurns: vi.fn(),
}))

const { getFolderConversation, getFolderConversationTurns } =
  await import("@/lib/api")
const mockGet = vi.mocked(getFolderConversation)
const mockGetTurns = vi.mocked(getFolderConversationTurns)

const CID = 41

function turn(id: string, text: string): MessageTurn {
  return {
    id,
    role: "user",
    blocks: [{ type: "text", text }],
    timestamp: "2026-12-01T00:00:00Z",
  }
}

function detail(text: string, offset = 0): DbConversationDetail {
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
      external_id: "ext-41",
      message_count: 1,
      child_count: 0,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
      pinned_at: null,
    },
    turns: [turn(`turn-${offset}`, text)],
    session_stats: null,
    transcript_watermark: null,
    in_flight_user_turn_id: null,
    turns_offset: offset,
    turns_total: offset + 1,
    assistant_turns_before_offset: 0,
    user_turns_before_offset: offset,
    prefix_hash: "0000000000000000",
    uncovered_prefix_max_ts: null,
  }
}

const offlineError = () => new TypeError("Failed to fetch")

function session() {
  return useConversationRuntimeStore.getState().byConversationId.get(CID)
}

describe("conversation content offline cache (#2161)", () => {
  beforeEach(() => {
    resetConversationRuntimeStore()
    mockGet.mockReset()
    mockGetTurns.mockReset()
    __setOfflineCacheForTests({
      backend: createMemoryOfflineCacheBackend(),
      scope: "https://alpha.example.test",
      now: () => 77_000,
    })
  })

  afterEach(() => {
    __setOfflineCacheForTests({ backend: null })
    resetConversationRuntimeStore()
  })

  it("stores the content of a conversation it opened", async () => {
    mockGet.mockResolvedValue(detail("在线的内容"))
    useConversationRuntimeStore.getState().actions.fetchDetail(CID)
    await vi.waitFor(async () => {
      const cached = await loadConversationDetailFromCache(CID)
      expect(cached?.detail.turns[0].blocks[0]).toEqual({
        type: "text",
        text: "在线的内容",
      })
    })
  })

  it("shows the stored content when opened offline", async () => {
    await saveConversationDetailToCache(CID, detail("存过的内容"))
    mockGet.mockRejectedValue(offlineError())
    useConversationRuntimeStore.getState().actions.fetchDetail(CID)
    await vi.waitFor(() => expect(session()?.detailCachedAt).toBe(77_000))
    expect(session()?.detail?.turns[0].blocks[0]).toEqual({
      type: "text",
      text: "存过的内容",
    })
    // 错误照旧记着：自动重试据此继续，联网后换成服务器的。
    expect(session()?.detailError).not.toBeNull()
    expect(session()?.detailLoading).toBe(false)
  })

  it("leaves a never-stored conversation without content", async () => {
    mockGet.mockRejectedValue(offlineError())
    useConversationRuntimeStore.getState().actions.fetchDetail(CID)
    await vi.waitFor(() => expect(session()?.detailError).not.toBeNull())
    await new Promise((r) => setTimeout(r, 0))
    expect(session()?.detail).toBeNull()
    expect(session()?.detailCachedAt ?? null).toBeNull()
  })

  it("does not show stored content for a server error", async () => {
    await saveConversationDetailToCache(CID, detail("存过的内容"))
    mockGet.mockRejectedValue(new Error("parse failed"))
    useConversationRuntimeStore.getState().actions.fetchDetail(CID)
    await vi.waitFor(() => expect(session()?.detailError).not.toBeNull())
    await new Promise((r) => setTimeout(r, 0))
    expect(session()?.detail).toBeNull()
  })

  it("replaces the stored content with a fresh fetch once online", async () => {
    await saveConversationDetailToCache(CID, detail("存过的内容", 5))
    mockGet.mockRejectedValueOnce(offlineError())
    useConversationRuntimeStore.getState().actions.fetchDetail(CID)
    await vi.waitFor(() => expect(session()?.detailCachedAt).not.toBeNull())

    // 自动重试（use-conversation-detail）再叫 fetchDetail：手上那份是本机的，
    // 照样去取，而且取的是新的一段尾巴，不按本机那份的位置去接。
    mockGet.mockResolvedValueOnce(detail("服务器的新内容", 9))
    useConversationRuntimeStore.getState().actions.fetchDetail(CID)
    await vi.waitFor(() => expect(session()?.detailCachedAt ?? null).toBeNull())
    expect(mockGet).toHaveBeenLastCalledWith(CID, {
      tailTurns: TAIL_TURNS_DEFAULT,
    })
    expect(session()?.detail?.turns.map((t) => t.id)).toEqual(["turn-9"])
    expect(session()?.detailError).toBeNull()
  })

  it("a failed retry keeps the stored copy already shown", async () => {
    await saveConversationDetailToCache(CID, detail("存过的内容"))
    mockGet.mockRejectedValue(offlineError())
    useConversationRuntimeStore.getState().actions.fetchDetail(CID)
    await vi.waitFor(() => expect(session()?.detailCachedAt).not.toBeNull())
    const shown = session()?.detail
    useConversationRuntimeStore.getState().actions.fetchDetail(CID)
    await vi.waitFor(() => expect(mockGet).toHaveBeenCalledTimes(2))
    await new Promise((r) => setTimeout(r, 0))
    // 同一个对象：自动重试的退避不会因为「内容变了」从头算。
    expect(session()?.detail).toBe(shown)
    expect(session()?.detailError).not.toBeNull()
  })

  it("a reload of stored content asks for a fresh tail", async () => {
    await saveConversationDetailToCache(CID, detail("存过的内容", 5))
    mockGet.mockRejectedValueOnce(offlineError())
    useConversationRuntimeStore.getState().actions.fetchDetail(CID)
    await vi.waitFor(() => expect(session()?.detailCachedAt).not.toBeNull())

    mockGet.mockResolvedValueOnce(detail("服务器的新内容", 9))
    useConversationRuntimeStore.getState().actions.refetchDetail(CID)
    await vi.waitFor(() => expect(session()?.detailCachedAt ?? null).toBeNull())
    expect(mockGet).toHaveBeenLastCalledWith(CID, {
      tailTurns: TAIL_TURNS_DEFAULT,
    })
    expect(session()?.detail?.turns.map((t) => t.id)).toEqual(["turn-9"])
  })

  it("does not page older history into stored content", async () => {
    await saveConversationDetailToCache(CID, detail("存过的内容", 5))
    mockGet.mockRejectedValueOnce(offlineError())
    useConversationRuntimeStore.getState().actions.fetchDetail(CID)
    await vi.waitFor(() => expect(session()?.detailCachedAt).not.toBeNull())
    useConversationRuntimeStore.getState().actions.loadOlderTurns(CID)
    expect(mockGetTurns).not.toHaveBeenCalled()
  })
})
