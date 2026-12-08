import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@testing-library/react"
import type {
  MessageQueueChange,
  PromptDraft,
  ServerQueuedMessage,
} from "@/lib/types"

// #2745：已保存会话的排队区放在服务端。这里把服务端接口和事件都换成假的。
const handlers = new Set<(payload: MessageQueueChange) => void>()
vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(
    async (_event: string, handler: (payload: MessageQueueChange) => void) => {
      handlers.add(handler)
      return () => handlers.delete(handler)
    }
  ),
  onTransportReconnect: vi.fn(() => () => {}),
}))
vi.mock("@/lib/api", () => ({
  listMessageQueue: vi.fn(),
  enqueueMessageQueueItem: vi.fn(),
  deleteMessageQueueItem: vi.fn(),
  reorderMessageQueue: vi.fn(),
  retryMessageQueueItem: vi.fn(),
}))

import {
  deleteMessageQueueItem,
  enqueueMessageQueueItem,
  listMessageQueue,
  reorderMessageQueue,
  retryMessageQueueItem,
} from "@/lib/api"
import { useMessageQueue } from "./use-message-queue"

const mockList = vi.mocked(listMessageQueue)
const mockEnqueue = vi.mocked(enqueueMessageQueueItem)
const mockDelete = vi.mocked(deleteMessageQueueItem)
const mockReorder = vi.mocked(reorderMessageQueue)
const mockRetry = vi.mocked(retryMessageQueueItem)

const CONV = 42

function draft(text: string): PromptDraft {
  return { blocks: [{ type: "text", text }], displayText: text }
}

function serverItem(
  id: string,
  text: string,
  extra: Partial<ServerQueuedMessage> = {}
): ServerQueuedMessage {
  return {
    id,
    conversationId: CONV,
    blocks: [{ type: "text", text }],
    modeId: null,
    status: "queued",
    failureKind: null,
    failureMessage: null,
    createdAt: "2026-12-08T00:00:00Z",
    updatedAt: "2026-12-08T00:00:00Z",
    ...extra,
  }
}

function emit(items: ServerQueuedMessage[]) {
  act(() => {
    for (const handler of [...handlers])
      handler({ conversationId: CONV, items })
  })
}

function texts(q: { draft: PromptDraft }[]): string[] {
  return q.map((item) => item.draft.displayText)
}

const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)))

beforeEach(() => {
  handlers.clear()
  sessionStorage.clear()
  mockList.mockReset().mockResolvedValue([])
  mockEnqueue
    .mockReset()
    .mockImplementation(async (params) =>
      serverItem(
        params.id,
        params.blocks[0]?.type === "text" ? params.blocks[0].text : "",
        { modeId: params.modeId }
      )
    )
  mockDelete.mockReset().mockResolvedValue(true)
  mockReorder.mockReset().mockResolvedValue([])
  mockRetry.mockReset().mockResolvedValue(true)
})

afterEach(() => {
  vi.clearAllMocks()
})

describe("useMessageQueue（服务端排队区，#2745）", () => {
  it("挂载时从服务端读回排队区：排队中的还是排队中，不是失败", async () => {
    mockList.mockResolvedValue([serverItem("a", "A"), serverItem("b", "B")])
    const { result } = renderHook(() =>
      useMessageQueue(null, { serverConversationId: CONV })
    )
    await waitFor(() => expect(texts(result.current.queue)).toEqual(["A", "B"]))
    expect(mockList).toHaveBeenCalledWith(CONV)
    expect(result.current.queue.every((item) => !item.failed)).toBe(true)
    expect(result.current.queue[0]).toMatchObject({ id: "a", onServer: true })
    expect(result.current.getQueueLength()).toBe(2)
  })

  it("两个窗口收到同一个变化事件显示同一份队列，谁都不自己出队发送", async () => {
    const one = renderHook(() =>
      useMessageQueue(null, { serverConversationId: CONV })
    )
    const two = renderHook(() =>
      useMessageQueue(null, { serverConversationId: CONV })
    )
    await flush()
    emit([serverItem("a", "A"), serverItem("b", "B")])
    expect(texts(one.result.current.queue)).toEqual(["A", "B"])
    expect(texts(two.result.current.queue)).toEqual(["A", "B"])
    let first: unknown = "not called"
    let second: unknown = "not called"
    act(() => {
      first = one.result.current.dequeue()
      second = two.result.current.dequeue()
    })
    expect(first).toBeUndefined()
    expect(second).toBeUndefined()
    expect(texts(one.result.current.queue)).toEqual(["A", "B"])
    expect(mockEnqueue).not.toHaveBeenCalled()
    // 别的会话的事件不管
    act(() => {
      for (const handler of [...handlers])
        handler({ conversationId: 7, items: [serverItem("x", "X")] })
    })
    expect(texts(one.result.current.queue)).toEqual(["A", "B"])
  })

  it("入队交给服务端排到队尾（带条目 id 和模式），交完前端那份拿掉", async () => {
    const { result } = renderHook(() =>
      useMessageQueue(null, { serverConversationId: CONV })
    )
    await flush()
    act(() => {
      result.current.enqueue(draft("hello"), "plan")
    })
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(1))
    const params = mockEnqueue.mock.calls[0][0]
    expect(params).toMatchObject({
      conversationId: CONV,
      blocks: [{ type: "text", text: "hello" }],
      modeId: "plan",
      placement: "tail",
    })
    expect(params.id).toBeTruthy()
    await waitFor(() =>
      expect(result.current.queue).toEqual([
        expect.objectContaining({ id: params.id, onServer: true }),
      ])
    )
    expect(result.current.getQueueLength()).toBe(1)
  })

  it("服务端拒收（超上限）：留在排队区标失败、写上原因；点重试再交", async () => {
    mockEnqueue.mockRejectedValueOnce(
      new Error("这个会话已经排了 50 条消息，最多 50 条，等前面的发出去再排。")
    )
    const { result } = renderHook(() =>
      useMessageQueue(null, { serverConversationId: CONV })
    )
    await flush()
    act(() => {
      result.current.enqueue(draft("one more"), null)
    })
    await waitFor(() => expect(result.current.queue[0]?.failed).toBe(true))
    expect(result.current.queue[0]).toMatchObject({
      failure: "send_failed",
      failureMessage:
        "这个会话已经排了 50 条消息，最多 50 条，等前面的发出去再排。",
    })
    expect(result.current.queue[0].onServer).toBeUndefined()
    const id = result.current.queue[0].id
    act(() => {
      result.current.retry(id)
    })
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(2))
    expect(mockEnqueue.mock.calls[1][0]).toMatchObject({
      id,
      placement: "head",
    })
    await waitFor(() =>
      expect(result.current.queue[0]).toMatchObject({ id, onServer: true })
    )
  })

  it("服务端标的失败照样显示（没登录是 auth），点重试交给服务端重试", async () => {
    mockList.mockResolvedValue([
      serverItem("a", "A", {
        status: "failed",
        failureKind: "auth",
        failureMessage: "Authentication required",
      }),
      serverItem("b", "B"),
    ])
    const { result } = renderHook(() =>
      useMessageQueue(null, { serverConversationId: CONV })
    )
    await waitFor(() => expect(result.current.queue).toHaveLength(2))
    expect(result.current.queue[0]).toMatchObject({
      failed: true,
      failure: "auth",
      failureMessage: "Authentication required",
    })
    act(() => {
      result.current.retry("a")
    })
    expect(result.current.queue[0].failed).toBeFalsy()
    await waitFor(() => expect(mockRetry).toHaveBeenCalledWith("a"))
    // 别的失败种类都算 send_failed
    emit([
      serverItem("a", "A", {
        status: "failed",
        failureKind: "send_failed",
        failureMessage: "接不上会话",
      }),
    ])
    expect(result.current.queue[0]).toMatchObject({ failure: "send_failed" })
  })

  it("编辑队首：开始时先从服务端撤回，保存后同一个 id、新内容放回队首", async () => {
    mockList.mockResolvedValue([serverItem("a", "A"), serverItem("b", "B")])
    const { result } = renderHook(() =>
      useMessageQueue(null, { serverConversationId: CONV })
    )
    await waitFor(() => expect(result.current.queue).toHaveLength(2))
    act(() => {
      result.current.startEditing("a")
    })
    expect(result.current.editingItemId).toBe("a")
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith("a"))
    // 撤回期间这一条还占着原来的位置（排队区不显示编辑中的那条）
    expect(result.current.queue.map((item) => item.id)).toEqual(["a", "b"])
    emit([serverItem("b", "B")])
    expect(result.current.queue.map((item) => item.id)).toEqual(["a", "b"])
    act(() => {
      result.current.updateItem("a", draft("A edited"))
    })
    expect(result.current.editingItemId).toBeNull()
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(1))
    expect(mockEnqueue.mock.calls[0][0]).toMatchObject({
      conversationId: CONV,
      id: "a",
      blocks: [{ type: "text", text: "A edited" }],
      placement: "head",
    })
    expect(mockReorder).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(texts(result.current.queue)).toEqual(["A edited", "B"])
    )
  })

  it("编辑队首后取消：原样放回队首", async () => {
    mockList.mockResolvedValue([serverItem("a", "A"), serverItem("b", "B")])
    const { result } = renderHook(() =>
      useMessageQueue(null, { serverConversationId: CONV })
    )
    await waitFor(() => expect(result.current.queue).toHaveLength(2))
    act(() => {
      result.current.startEditing("a")
    })
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith("a"))
    act(() => {
      result.current.cancelEditing()
    })
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(1))
    expect(mockEnqueue.mock.calls[0][0]).toMatchObject({
      id: "a",
      blocks: [{ type: "text", text: "A" }],
      placement: "head",
    })
  })

  it("编辑时这条已经在发了（撤回不了）：退出编辑", async () => {
    mockList.mockResolvedValue([serverItem("a", "A")])
    mockDelete.mockResolvedValue(false)
    const { result } = renderHook(() =>
      useMessageQueue(null, { serverConversationId: CONV })
    )
    await waitFor(() => expect(result.current.queue).toHaveLength(1))
    act(() => {
      result.current.startEditing("a")
    })
    await waitFor(() => expect(result.current.editingItemId).toBeNull())
    expect(mockEnqueue).not.toHaveBeenCalled()
  })

  it("删除和排序交给服务端", async () => {
    mockList.mockResolvedValue([
      serverItem("a", "A"),
      serverItem("b", "B"),
      serverItem("c", "C"),
    ])
    const { result } = renderHook(() =>
      useMessageQueue(null, { serverConversationId: CONV })
    )
    await waitFor(() => expect(result.current.queue).toHaveLength(3))
    const [a, b, c] = result.current.queue
    act(() => {
      result.current.reorder([c, a, b])
    })
    expect(texts(result.current.queue)).toEqual(["C", "A", "B"])
    await waitFor(() =>
      expect(mockReorder).toHaveBeenCalledWith(CONV, ["c", "a", "b"])
    )
    act(() => {
      result.current.remove("a")
    })
    expect(texts(result.current.queue)).toEqual(["C", "B"])
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith("a"))
  })

  it("adoptSendTimeMode 的条目等知道了模式才带上它交给服务端", async () => {
    const { result } = renderHook(() =>
      useMessageQueue(null, { serverConversationId: CONV })
    )
    await flush()
    act(() => {
      result.current.enqueue(draft("ask"), null, { adoptSendTimeMode: true })
    })
    await flush()
    expect(mockEnqueue).not.toHaveBeenCalled()
    act(() => {
      result.current.setSendTimeMode("plan")
    })
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(1))
    expect(mockEnqueue.mock.calls[0][0]).toMatchObject({ modeId: "plan" })
  })

  it("没有会话 id（草稿）时照旧只在前端，前端自己出队", async () => {
    const { result } = renderHook(() =>
      useMessageQueue(null, { serverConversationId: null })
    )
    act(() => {
      result.current.enqueue(draft("draft"), null)
    })
    await flush()
    expect(mockEnqueue).not.toHaveBeenCalled()
    expect(mockList).not.toHaveBeenCalled()
    let sent: ReturnType<typeof result.current.dequeue>
    act(() => {
      sent = result.current.dequeue()
    })
    expect(sent!.draft.displayText).toBe("draft")
  })
})
