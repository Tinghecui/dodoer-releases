import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  __setOfflineCacheForTests,
  createMemoryOfflineCacheBackend,
  loadConversationListFromCache,
  saveConversationListToCache,
} from "@/lib/offline-cache"
import type { DbConversationSummary } from "@/lib/types"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "./app-workspace-store"

const mocks = vi.hoisted(() => ({
  listAllConversations: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  listAllConversations: mocks.listAllConversations,
}))

function summary(id: number): DbConversationSummary {
  return {
    id,
    title: `会话 ${id}`,
    agent_type: "claude_code",
    status: "completed",
  } as unknown as DbConversationSummary
}

const offlineError = () => new TypeError("Failed to fetch")

describe("conversation list offline cache (#2161)", () => {
  beforeEach(() => {
    resetAppWorkspaceStore()
    mocks.listAllConversations.mockReset()
    __setOfflineCacheForTests({
      backend: createMemoryOfflineCacheBackend(),
      scope: "https://alpha.example.test",
      now: () => 42_000,
    })
  })

  afterEach(() => {
    __setOfflineCacheForTests({ backend: null })
    resetAppWorkspaceStore()
  })

  it("stores every list it fetched", async () => {
    mocks.listAllConversations.mockResolvedValue([summary(1), summary(2)])
    await useAppWorkspaceStore.getState().refreshConversations()
    await vi.waitFor(async () => {
      const cached = await loadConversationListFromCache()
      expect(cached?.conversations.map((c) => c.id)).toEqual([1, 2])
    })
  })

  it("shows the stored list when the page starts offline", async () => {
    await saveConversationListToCache([summary(3), summary(4)])
    mocks.listAllConversations.mockRejectedValue(offlineError())
    await useAppWorkspaceStore.getState().refreshConversations()
    const state = useAppWorkspaceStore.getState()
    expect(state.conversations.map((c) => c.id)).toEqual([3, 4])
    // 错误照旧记着：侧栏据此显示「离线，显示的是上次的列表」。
    expect(state.conversationsError).not.toBeNull()
    expect(state.conversationsLoaded).toBe(true)
  })

  it("does not use the stored list for a server error", async () => {
    await saveConversationListToCache([summary(3)])
    mocks.listAllConversations.mockRejectedValue(new Error("boom"))
    await useAppWorkspaceStore.getState().refreshConversations()
    expect(useAppWorkspaceStore.getState().conversations).toEqual([])
  })

  it("keeps the list in memory over the stored one", async () => {
    await saveConversationListToCache([summary(3)])
    mocks.listAllConversations.mockResolvedValueOnce([summary(7)])
    await useAppWorkspaceStore.getState().refreshConversations()
    mocks.listAllConversations.mockRejectedValueOnce(offlineError())
    await useAppWorkspaceStore.getState().refreshConversations()
    expect(
      useAppWorkspaceStore.getState().conversations.map((c) => c.id)
    ).toEqual([7])
  })

  it("replaces the stored list with the server's once back online", async () => {
    await saveConversationListToCache([summary(3)])
    mocks.listAllConversations.mockRejectedValueOnce(offlineError())
    await useAppWorkspaceStore.getState().refreshConversations()
    mocks.listAllConversations.mockResolvedValueOnce([summary(8), summary(9)])
    await useAppWorkspaceStore.getState().refreshConversations()
    const state = useAppWorkspaceStore.getState()
    expect(state.conversations.map((c) => c.id)).toEqual([8, 9])
    expect(state.conversationsError).toBeNull()
  })
})
