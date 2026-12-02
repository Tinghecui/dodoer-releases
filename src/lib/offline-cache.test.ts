import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  OFFLINE_CACHE_MAX_BYTES,
  OFFLINE_CACHE_MAX_CONVERSATIONS,
  __setOfflineCacheForTests,
  clearOfflineCacheForServer,
  createMemoryOfflineCacheBackend,
  loadConversationDetailFromCache,
  loadConversationListFromCache,
  markOfflineCachePurge,
  saveConversationDetailToCache,
  saveConversationListToCache,
} from "@/lib/offline-cache"
import type { DbConversationDetail, DbConversationSummary } from "@/lib/types"

function summary(id: number): DbConversationSummary {
  return { id, title: `会话 ${id}` } as unknown as DbConversationSummary
}

function detail(id: number, text = `内容 ${id}`): DbConversationDetail {
  return {
    summary: summary(id),
    turns: [
      {
        id: "turn-0",
        role: "user",
        timestamp: "2026-12-01T00:00:00Z",
        blocks: [
          { type: "text", text },
          { type: "image", data: "QUJDREVGRw==", mime_type: "image/png" },
        ],
      },
    ],
  } as unknown as DbConversationDetail
}

const SERVER_A = "https://alpha.example.test"
const SERVER_B = "https://beta.example.test"

describe("offline cache (#2161)", () => {
  let backend: ReturnType<typeof createMemoryOfflineCacheBackend>
  let clock = 1_000

  beforeEach(() => {
    localStorage.clear()
    backend = createMemoryOfflineCacheBackend()
    clock = 1_000
    __setOfflineCacheForTests({
      backend,
      scope: SERVER_A,
      now: () => clock,
    })
  })

  afterEach(() => {
    __setOfflineCacheForTests({ backend: null })
    localStorage.clear()
  })

  it("stores and reads back the conversation list with its time", async () => {
    await saveConversationListToCache([summary(1), summary(2)])
    const got = await loadConversationListFromCache()
    expect(got?.savedAt).toBe(1_000)
    expect(got?.conversations.map((c) => c.id)).toEqual([1, 2])
  })

  it("stores a conversation's content, without the image bytes", async () => {
    clock = 5_000
    await saveConversationDetailToCache(7, detail(7))
    const got = await loadConversationDetailFromCache(7)
    expect(got?.savedAt).toBe(5_000)
    const blocks = got?.detail.turns[0].blocks ?? []
    expect(blocks[0]).toEqual({ type: "text", text: "内容 7" })
    expect(blocks[1]).toMatchObject({ type: "image", data: "" })
    expect(await loadConversationDetailFromCache(8)).toBeNull()
  })

  it("keeps only the most recently opened conversations", async () => {
    const total = OFFLINE_CACHE_MAX_CONVERSATIONS + 2
    for (let id = 1; id <= total; id++) {
      clock = 1_000 + id
      await saveConversationDetailToCache(id, detail(id))
    }
    // 1 号重新打开过：它不该被淘汰，被淘汰的是 2、3。
    clock = 9_999
    await saveConversationDetailToCache(1, detail(1))
    clock = 10_000
    await saveConversationDetailToCache(total + 1, detail(total + 1))

    expect(await loadConversationDetailFromCache(1)).not.toBeNull()
    expect(await loadConversationDetailFromCache(2)).toBeNull()
    expect(await loadConversationDetailFromCache(3)).toBeNull()
    expect(await loadConversationDetailFromCache(4)).toBeNull()
    expect(await loadConversationDetailFromCache(5)).not.toBeNull()
    expect(await loadConversationDetailFromCache(total + 1)).not.toBeNull()
    const details = [...backend.dump().values()].filter(
      (r) => r.meta.kind === "detail"
    )
    expect(details).toHaveLength(OFFLINE_CACHE_MAX_CONVERSATIONS)
  })

  it("evicts the oldest content when the size cap is exceeded", async () => {
    const big = "字".repeat(Math.ceil(OFFLINE_CACHE_MAX_BYTES / 3))
    clock = 1
    await saveConversationDetailToCache(1, detail(1, big))
    clock = 2
    await saveConversationDetailToCache(2, detail(2, big))
    clock = 3
    await saveConversationDetailToCache(3, detail(3, big))
    expect(await loadConversationDetailFromCache(1)).toBeNull()
    expect(await loadConversationDetailFromCache(3)).not.toBeNull()
  })

  it("keeps servers apart", async () => {
    await saveConversationListToCache([summary(1)])
    await saveConversationDetailToCache(1, detail(1))
    __setOfflineCacheForTests({ backend, scope: SERVER_B, now: () => clock })
    expect(await loadConversationListFromCache()).toBeNull()
    expect(await loadConversationDetailFromCache(1)).toBeNull()
    await saveConversationListToCache([summary(9)])
    __setOfflineCacheForTests({ backend, scope: SERVER_A, now: () => clock })
    expect(
      (await loadConversationListFromCache())?.conversations.map((c) => c.id)
    ).toEqual([1])
  })

  it("clears only this server's cache on sign-out", async () => {
    await saveConversationListToCache([summary(1)])
    await saveConversationDetailToCache(1, detail(1))
    __setOfflineCacheForTests({ backend, scope: SERVER_B, now: () => clock })
    await saveConversationListToCache([summary(9)])
    __setOfflineCacheForTests({ backend, scope: SERVER_A, now: () => clock })

    await clearOfflineCacheForServer()
    expect(await loadConversationListFromCache()).toBeNull()
    expect(await loadConversationDetailFromCache(1)).toBeNull()
    __setOfflineCacheForTests({ backend, scope: SERVER_B, now: () => clock })
    expect(await loadConversationListFromCache()).not.toBeNull()
  })

  it("a sign-out mark wipes the cache before the next read", async () => {
    await saveConversationListToCache([summary(1)])
    await saveConversationDetailToCache(1, detail(1))
    // 退出登录同步打上标记，页面随即跳走、异步的删除可能没做完；
    // 下次打开时先按标记清掉再读。
    markOfflineCachePurge()
    expect(await loadConversationListFromCache()).toBeNull()
    expect(await loadConversationDetailFromCache(1)).toBeNull()
    expect(backend.dump().size).toBe(0)
  })

  it("never stores the sign-in token", async () => {
    const token = "cwdev_secret_token_value"
    localStorage.setItem("codeg_token", token)
    await saveConversationListToCache([summary(1)])
    await saveConversationDetailToCache(1, detail(1))
    // 内容里碰巧带着令牌的，整份不存。
    await saveConversationDetailToCache(2, detail(2, `key=${token}`))
    expect(await loadConversationDetailFromCache(2)).toBeNull()
    expect(backend.dump().size).toBeGreaterThan(0)
    for (const [key, row] of backend.dump()) {
      expect(key).not.toContain(token)
      expect(row.payload).not.toContain(token)
      expect(JSON.stringify(row.meta)).not.toContain(token)
    }
    expect(localStorage.getItem("codeg_token")).toBe(token)
  })
})
