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

// #2899：网页和服务器之间的连接，测试里自己切换（默认连着）
const webConn = vi.hoisted(() => ({
  state: "connected" as "connected" | "reconnecting",
  listeners: new Set<() => void>(),
}))
vi.mock("@/lib/transport/web-connection-store", () => ({
  subscribeWebConnection: (cb: () => void) => {
    webConn.listeners.add(cb)
    return () => webConn.listeners.delete(cb)
  },
  getWebConnectionSnapshot: () => webConn.state,
  getWebConnectionServerSnapshot: () => "connected",
}))

function setWebConn(state: "connected" | "reconnecting") {
  act(() => {
    webConn.state = state
    for (const cb of [...webConn.listeners]) cb()
  })
}

import {
  deleteMessageQueueItem,
  enqueueMessageQueueItem,
  listMessageQueue,
  reorderMessageQueue,
  retryMessageQueueItem,
} from "@/lib/api"
import { useMessageQueue } from "./use-message-queue"
import {
  appendToStoredQueue,
  CLAIM_SETTLE_MS,
  EDIT_REFRESH_UNSENT_MESSAGE,
  LEGACY_UNCERTAIN_SEND_MESSAGE,
  messageQueueStorageKey,
} from "@/lib/cowork/message-queue-storage"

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
  webConn.state = "connected"
  webConn.listeners.clear()
  handlers.clear()
  sessionStorage.clear()
  localStorage.clear()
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

  it("#2832：交的请求还没返回、变化事件先到了，同一条只显示一次", async () => {
    // 服务端写库后先广播、再返回：事件到了、请求还挂着
    const rows: ServerQueuedMessage[] = []
    const pending: Array<() => void> = []
    mockEnqueue.mockImplementation(
      (params) =>
        new Promise((resolve) => {
          const text =
            params.blocks[0]?.type === "text" ? params.blocks[0].text : ""
          const saved = serverItem(params.id, text)
          rows.push(saved)
          for (const handler of [...handlers])
            handler({ conversationId: CONV, items: [...rows] })
          pending.push(() => resolve(saved))
        })
    )
    const { result } = renderHook(() =>
      useMessageQueue(null, { serverConversationId: CONV })
    )
    await flush()
    act(() => {
      result.current.enqueue(draft("回复 X"), null)
      result.current.enqueue(draft("回复 Y"), null)
    })
    // 一条一条交：X 的请求挂着时事件里已经有 X
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(1))
    expect(texts(result.current.queue)).toEqual(["回复 X", "回复 Y"])
    expect(result.current.getQueueLength()).toBe(2)
    await act(async () => {
      pending.shift()?.()
    })
    // Y 的请求挂着时事件里已经有 X、Y（原来顶上多出一行「回复 Y」）
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(2))
    expect(texts(result.current.queue)).toEqual(["回复 X", "回复 Y"])
    expect(result.current.getQueueLength()).toBe(2)
    await act(async () => {
      pending.shift()?.()
    })
    await flush()
    expect(texts(result.current.queue)).toEqual(["回复 X", "回复 Y"])
    expect(result.current.getQueueLength()).toBe(2)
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

  it("服务端标的「智能体起不来」照原样显示（#2764），面板据此给两条出路", async () => {
    mockList.mockResolvedValue([
      serverItem("a", "A", {
        status: "failed",
        failureKind: "agent_stuck",
        failureMessage: "一直没有就绪",
      }),
    ])
    const { result } = renderHook(() =>
      useMessageQueue(null, { serverConversationId: CONV })
    )
    await waitFor(() => expect(result.current.queue).toHaveLength(1))
    expect(result.current.queue[0]).toMatchObject({
      failed: true,
      failure: "agent_stuck",
      failureMessage: "一直没有就绪",
    })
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

/** 等认领存储确认（`acquireStoredQueue`）。 */
const settleClaim = () =>
  act(() => new Promise((resolve) => setTimeout(resolve, CLAIM_SETTLE_MS * 2)))

/** 假的服务端：按 id 去重，记下每条交过来的状态。 */
function fakeServer() {
  const rows = new Map<string, ServerQueuedMessage>()
  mockEnqueue.mockImplementation(async (params) => {
    const existing = rows.get(params.id)
    if (existing) return existing
    const row = serverItem(
      params.id,
      params.blocks[0]?.type === "text" ? params.blocks[0].text : "",
      {
        conversationId: params.conversationId,
        modeId: params.modeId,
        ...(params.failure
          ? {
              status: "failed" as const,
              failureKind: params.failure.kind,
              failureMessage: params.failure.message || "之前没有发出去",
            }
          : {}),
      }
    )
    rows.set(params.id, row)
    return row
  })
  return rows
}

// 完成标准 12：草稿会话还没有 id 时排的消息留在前端；会话建好拿到 id 后立刻
// 按各自的 id 交给服务端，交完前端那份（连同存储）清掉。
describe("草稿会话拿到 id 后交给服务端（#2745 第 5 行）", () => {
  it("没有 id 时留在前端，拿到 id 立刻按各自的 id 交过去，前端那份清掉", async () => {
    const rows = fakeServer()
    const draftKey = "cowork:message-queue:v1:local:draft-tab-9"
    const { result, rerender } = renderHook(
      ({ id, storageKey }: { id: number | null; storageKey: string }) =>
        useMessageQueue(storageKey, { serverConversationId: id }),
      { initialProps: { id: null as number | null, storageKey: draftKey } }
    )
    await settleClaim()
    act(() => {
      result.current.enqueue(draft("one"), "plan")
      result.current.enqueue(draft("two"), null)
    })
    await flush()
    expect(mockEnqueue).not.toHaveBeenCalled()
    const ids = result.current.queue.map((item) => item.id)
    expect(localStorage.getItem(draftKey)).toContain('"displayText":"one"')

    // 会话建好：绑上会话号（存储也换成会话的键）
    rerender({ id: CONV, storageKey: messageQueueStorageKey(CONV) })
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(2))
    expect(mockEnqueue.mock.calls.map(([p]) => [p.id, p.placement])).toEqual([
      [ids[0], "tail"],
      [ids[1], "tail"],
    ])
    expect(mockEnqueue.mock.calls[0][0]).toMatchObject({
      conversationId: CONV,
      modeId: "plan",
    })
    expect(mockEnqueue.mock.calls[0][0].failure).toBeUndefined()
    await settleClaim()
    await waitFor(() =>
      expect(result.current.queue.every((item) => item.onServer)).toBe(true)
    )
    expect(texts(result.current.queue)).toEqual(["one", "two"])
    expect([...rows.keys()]).toEqual(ids)
    expect(localStorage.getItem(draftKey)).toBeNull()
    expect(localStorage.getItem(messageQueueStorageKey(CONV))).toBeNull()
  })
})

// 完成标准 13：已保存会话存在浏览器里的旧队列，第一次加载时交给服务端，交完
// 删掉这个键。
describe("旧的浏览器队列交给服务端（#2745 第 5 行）", () => {
  const KEY = () => messageQueueStorageKey(CONV)
  const d = (text: string) => ({
    blocks: [{ type: "text", text }],
    displayText: text,
  })
  /** 升级前的版本存下的格式（没有 failed / inFlight 字段）。 */
  function storeLegacy() {
    localStorage.setItem(
      KEY(),
      JSON.stringify([
        { id: "q1", draft: d("queued 1"), modeId: "plan" },
        {
          id: "s-done",
          draft: d("sent done"),
          modeId: null,
          clientMessageId: "turn-done",
        },
        {
          id: "s-unk",
          draft: d("sent unknown"),
          modeId: null,
          clientMessageId: "turn-unk",
        },
        { id: "f-auth", draft: d("auth"), modeId: null, failure: "auth" },
        {
          id: "f-turn",
          draft: d("turn"),
          modeId: null,
          failure: "turn_failed",
        },
        {
          id: "f-send",
          draft: d("send"),
          modeId: null,
          failure: "send_failed",
        },
        { id: "q2", draft: d("queued 2"), modeId: null },
      ])
    )
  }

  it("排队中的照旧排队；正在发的先按 id 认、认不出的以失败交；失败的种类不变；交完删键", async () => {
    const rows = fakeServer()
    storeLegacy()
    const { result } = renderHook(() =>
      useMessageQueue(KEY(), {
        serverConversationId: CONV,
        checksDelivered: true,
      })
    )
    await settleClaim()
    // 不确定的两条等详情比对过才交；别的先交
    await waitFor(() => expect(rows.size).toBe(5))
    expect(rows.has("s-done")).toBe(false)
    expect(rows.has("s-unk")).toBe(false)

    // 详情读到了：turn-done 已经在会话里，丢掉；turn-unk 认不出，以失败交
    act(() => result.current.dropDelivered(new Set(["turn-done"]), null, true))
    await waitFor(() => expect(rows.size).toBe(6))
    expect(rows.has("s-done")).toBe(false)

    const byId = (id: string) =>
      mockEnqueue.mock.calls.find(([p]) => p.id === id)![0]
    expect(byId("q1").failure).toBeUndefined()
    expect(byId("q1").modeId).toBe("plan")
    expect(byId("q2").failure).toBeUndefined()
    expect(byId("f-auth").failure).toMatchObject({ kind: "auth" })
    expect(byId("f-turn").failure).toMatchObject({ kind: "turn_failed" })
    expect(byId("f-send").failure).toMatchObject({ kind: "send_failed" })
    // #2864：没写原因的发送失败（刷新时请求还挂着、被掐断的那条也是这样）不知道
    // 发出去没有，交过去时带上「不确定」那句，不让服务端补一句「没有发出去」
    expect(byId("f-send").failure?.message).toBe(LEGACY_UNCERTAIN_SEND_MESSAGE)
    expect(byId("s-unk").failure?.kind).toBe("send_failed")
    expect(byId("s-unk").failure?.message).toContain("不确定发出去没有")
    expect(
      mockEnqueue.mock.calls.every(([p]) => p.conversationId === CONV)
    ).toBe(true)

    // 交完：前端不留副本，键删掉；显示的是服务端那份，没有 restored
    await waitFor(() =>
      expect(result.current.queue.every((item) => item.onServer)).toBe(true)
    )
    expect(localStorage.getItem(KEY())).toBeNull()
    expect(
      result.current.queue.some(
        (item) => (item.failure as string | undefined) === "restored"
      )
    ).toBe(false)
    const shown = Object.fromEntries(
      result.current.queue.map((item) => [item.id, item.failure ?? "queued"])
    )
    expect(shown).toMatchObject({
      q1: "queued",
      q2: "queued",
      "f-auth": "auth",
      "f-turn": "turn_failed",
      "f-send": "send_failed",
      "s-unk": "send_failed",
    })
  })

  it("两个标签页都有这份：重复交靠 id 去重，服务端只有一条", async () => {
    const rows = fakeServer()
    storeLegacy()
    const one = renderHook(() =>
      useMessageQueue(KEY(), { serverConversationId: CONV })
    )
    await settleClaim()
    await waitFor(() => expect(localStorage.getItem(KEY())).toBeNull())
    one.unmount()
    // 另一个标签页还存着同一份（比如它的存储是在交之前复制的）
    storeLegacy()
    const two = renderHook(() =>
      useMessageQueue(KEY(), { serverConversationId: CONV })
    )
    await settleClaim()
    await waitFor(() => expect(localStorage.getItem(KEY())).toBeNull())
    expect(rows.size).toBe(7)
    const calls = mockEnqueue.mock.calls.map(([p]) => p.id)
    expect(calls.filter((id) => id === "q1")).toHaveLength(2)
    expect([...rows.keys()].filter((id) => id === "q1")).toHaveLength(1)
    two.unmount()
  })

  it("服务端拒收的旧条目留在前端标失败，不会一直重交", async () => {
    storeLegacy()
    mockEnqueue.mockRejectedValue(new Error("这个会话已经排了 50 条消息"))
    const { result } = renderHook(() =>
      useMessageQueue(KEY(), { serverConversationId: CONV })
    )
    await settleClaim()
    await waitFor(() =>
      expect(
        result.current.queue.length > 0 &&
          result.current.queue.every((item) => item.failed)
      ).toBe(true)
    )
    await flush()
    const calls = mockEnqueue.mock.calls.length
    await flush()
    await flush()
    expect(mockEnqueue.mock.calls.length).toBe(calls)
    expect(result.current.queue[0].failureMessage).toContain("50 条")
  })
})

// #2856：交旧队列时服务端入队后当场就发掉了：事件 [这条]、[] 都比请求的返回
// 先到，晚到的返回（还是 queued）不能把它塞回排队区。
describe("交过去的条目先被事件发掉、请求才返回（#2856）", () => {
  const KEY = () => messageQueueStorageKey(CONV)

  it("事件已经说发掉了：晚到的返回不再塞回去，也不重发", async () => {
    localStorage.setItem(
      KEY(),
      JSON.stringify([
        {
          id: "old-1",
          draft: {
            blocks: [{ type: "text", text: "旧消息" }],
            displayText: "旧消息",
          },
          modeId: null,
        },
      ])
    )
    mockEnqueue.mockImplementation(async (params) => {
      const saved = serverItem(params.id, "旧消息")
      for (const handler of [...handlers])
        handler({ conversationId: CONV, items: [saved] })
      for (const handler of [...handlers])
        handler({ conversationId: CONV, items: [] })
      return saved
    })
    // 返回晚于事件时读一遍真实列表：服务端已经空了
    const { result } = renderHook(() =>
      useMessageQueue(KEY(), { serverConversationId: CONV })
    )
    await settleClaim()
    await waitFor(() => expect(localStorage.getItem(KEY())).toBeNull())
    await flush()
    await flush()
    expect(result.current.queue).toEqual([])
    expect(mockEnqueue).toHaveBeenCalledTimes(1)
    let next: unknown = "not called"
    act(() => {
      next = result.current.dequeue()
    })
    expect(next).toBeUndefined()
  })

  it("事件还没到就返回的：照旧先显示这条，事件到了以后只剩一条", async () => {
    const { result } = renderHook(() =>
      useMessageQueue(null, { serverConversationId: CONV })
    )
    await flush()
    act(() => {
      result.current.enqueue(draft("新消息"), null)
    })
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(1))
    const id = mockEnqueue.mock.calls[0][0].id
    await waitFor(() =>
      expect(result.current.queue).toEqual([
        expect.objectContaining({ id, onServer: true }),
      ])
    )
    emit([serverItem(id, "新消息")])
    expect(result.current.queue).toHaveLength(1)
    expect(texts(result.current.queue)).toEqual(["新消息"])
  })
})

// #2823：新会话发出第一条后马上退出，消息没到服务端。重开后会话确定是空的
// （详情读到了、一条用户消息都没有、没有进行中的消息、没绑智能体会话），读回的
// 那条就是确定没发出去：当成普通排队交给服务端，由服务端发出去，不再挂「不确定」。
describe("确定没发出去的新会话第一条（#2823）", () => {
  const KEY = () => messageQueueStorageKey(CONV)
  function storeInFlightFirst(first = true) {
    localStorage.setItem(
      KEY(),
      JSON.stringify([
        {
          id: "s-first",
          draft: draft("跑一个长任务"),
          modeId: null,
          clientMessageId: "optimistic-first",
          ...(first ? { firstOfConversation: true } : {}),
          inFlight: true,
        },
      ])
    )
  }

  it("会话确定是空的：去掉失败和不确定，按普通排队交给服务端", async () => {
    const rows = fakeServer()
    storeInFlightFirst()
    const { result } = renderHook(() =>
      useMessageQueue(KEY(), {
        serverConversationId: CONV,
        checksDelivered: true,
      })
    )
    await settleClaim()
    expect(result.current.queue[0]).toMatchObject({
      id: "s-first",
      uncertain: true,
      failed: true,
    })
    act(() => result.current.dropDelivered(new Set(), null, true, true))
    await waitFor(() => expect(rows.size).toBe(1))
    const call = mockEnqueue.mock.calls.find(([p]) => p.id === "s-first")![0]
    expect(call.failure).toBeUndefined()
    expect(call.placement).toBe("head")
  })

  it("会话不是空的（或不知道）：照旧以「不确定」的失败交过去", async () => {
    const rows = fakeServer()
    storeInFlightFirst()
    const { result } = renderHook(() =>
      useMessageQueue(KEY(), {
        serverConversationId: CONV,
        checksDelivered: true,
      })
    )
    await settleClaim()
    act(() =>
      result.current.dropDelivered(new Set(["turn-0"]), "别的话", true, false)
    )
    await waitFor(() => expect(rows.size).toBe(1))
    const call = mockEnqueue.mock.calls.find(([p]) => p.id === "s-first")![0]
    expect(call.failure?.kind).toBe("send_failed")
    expect(call.failure?.message).toBe(LEGACY_UNCERTAIN_SEND_MESSAGE)
  })

  it("不是会话第一条的，空会话也不自动发", async () => {
    const rows = fakeServer()
    storeInFlightFirst(false)
    const { result } = renderHook(() =>
      useMessageQueue(KEY(), {
        serverConversationId: CONV,
        checksDelivered: true,
      })
    )
    await settleClaim()
    act(() => result.current.dropDelivered(new Set(), null, true, true))
    await waitFor(() => expect(rows.size).toBe(1))
    const call = mockEnqueue.mock.calls.find(([p]) => p.id === "s-first")![0]
    expect(call.failure?.kind).toBe("send_failed")
  })
})

describe("服务停着时交不过去（#2899）", () => {
  it("网页连接断着时不交，留在前端排着、不标失败；连上后再交", async () => {
    const { result } = renderHook(() =>
      useMessageQueue(null, { serverConversationId: CONV })
    )
    await flush()
    setWebConn("reconnecting")
    act(() => {
      result.current.enqueue(draft("offline hello"), null)
    })
    await flush()
    expect(mockEnqueue).not.toHaveBeenCalled()
    expect(texts(result.current.queue)).toEqual(["offline hello"])
    expect(result.current.queue[0].failed).toBeFalsy()
    expect(result.current.queue[0].onServer).toBeUndefined()
    setWebConn("connected")
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(result.current.queue[0]).toMatchObject({ onServer: true })
    )
  })

  it("#3492：断网排两条，联网后等第一条（等着离线自动重发）先交，第二条排在它后面", async () => {
    const awaiting = new Set<string>()
    const { result } = renderHook(() =>
      useMessageQueue(null, {
        serverConversationId: CONV,
        awaitingOfflineResend: (id) => awaiting.has(id),
      })
    )
    await flush()
    setWebConn("reconnecting")
    let firstId = ""
    act(() => {
      // 第一条直接发送没出去，放回队首、标 offline（详情面板的 onSendFailed）
      firstId = result.current.requeueFailed(draft("第一条"), null, "offline")
    })
    awaiting.add(firstId)
    act(() => {
      result.current.enqueue(draft("第二条"), null)
    })
    await flush()
    expect(texts(result.current.queue)).toEqual(["第一条", "第二条"])
    setWebConn("connected")
    await flush()
    await flush()
    // 第一条还在等离线自动重发：第二条不能先交给服务端（交了服务端马上就发）
    expect(mockEnqueue).not.toHaveBeenCalled()
    // 离线自动重发：清掉失败、放队首交给服务端
    awaiting.delete(firstId)
    act(() => {
      result.current.retry(firstId)
    })
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(2))
    expect(
      mockEnqueue.mock.calls.map(([p]) => [
        p.blocks[0]?.type === "text" ? p.blocks[0].text : "",
        p.placement,
      ])
    ).toEqual([
      ["第一条", "head"],
      ["第二条", "tail"],
    ])
  })

  it("#3492：离线那条自动重发用过了（不再等），后面的照常交", async () => {
    const { result } = renderHook(() =>
      useMessageQueue(null, {
        serverConversationId: CONV,
        awaitingOfflineResend: () => false,
      })
    )
    await flush()
    setWebConn("reconnecting")
    act(() => {
      result.current.requeueFailed(draft("第一条"), null, "offline")
      result.current.enqueue(draft("第二条"), null)
    })
    await flush()
    setWebConn("connected")
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(1))
    expect(mockEnqueue.mock.calls[0][0].blocks).toEqual([
      { type: "text", text: "第二条" },
    ])
  })

  it("交的时候门户回 502（服务停了）：标 offline、不写 HTTP 502", async () => {
    mockEnqueue.mockRejectedValueOnce({
      code: "network_error",
      message: "HTTP 502",
    })
    const { result } = renderHook(() =>
      useMessageQueue(null, { serverConversationId: CONV })
    )
    await flush()
    act(() => {
      result.current.enqueue(draft("hello"), null)
    })
    await waitFor(() => expect(result.current.queue[0]?.failed).toBe(true))
    expect(result.current.queue[0].failure).toBe("offline")
    expect(result.current.queue[0].failureMessage).toBeUndefined()
  })

  it("别的错误照旧是 send_failed、写上原因", async () => {
    mockEnqueue.mockRejectedValueOnce({
      code: "network_error",
      message: "HTTP 504",
    })
    const { result } = renderHook(() =>
      useMessageQueue(null, { serverConversationId: CONV })
    )
    await flush()
    act(() => {
      result.current.enqueue(draft("hello"), null)
    })
    await waitFor(() => expect(result.current.queue[0]?.failed).toBe(true))
    expect(result.current.queue[0]).toMatchObject({
      failure: "send_failed",
      failureMessage: "HTTP 504",
    })
  })
})

// #2899 返工：读回来的、本来就失败的旧条目（不确定送没送到的、要登录的）交的时候
// 碰到服务器连不上，不能改标成 offline：那样联网后会被离线自动重发悄悄发出去
describe("本来就失败的旧条目交不过去（#2899）", () => {
  const KEY = () => messageQueueStorageKey(CONV)

  it("不确定送没送到的那条碰到 502：不标 offline，留着不确定", async () => {
    localStorage.setItem(
      KEY(),
      JSON.stringify([
        {
          id: "s-uncertain",
          draft: draft("可能发过了"),
          modeId: null,
          clientMessageId: "optimistic-u",
          inFlight: true,
        },
      ])
    )
    mockEnqueue.mockRejectedValue({
      code: "network_error",
      message: "HTTP 502",
    })
    const { result } = renderHook(() =>
      useMessageQueue(KEY(), {
        serverConversationId: CONV,
        checksDelivered: true,
      })
    )
    await settleClaim()
    act(() => result.current.dropDelivered(new Set(), null, true, false))
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalled())
    await flush()
    const item = result.current.queue.find((q) => q.id === "s-uncertain")!
    expect(item.failed).toBe(true)
    expect(item.uncertain).toBe(true)
    expect(item.failure).not.toBe("offline")
  })

  it("要登录的那条碰到 502：不标 offline", async () => {
    localStorage.setItem(
      KEY(),
      JSON.stringify([
        {
          id: "s-auth",
          draft: draft("要登录"),
          modeId: null,
          failed: true,
          failure: "auth",
          failureMessage: "需要先登录",
        },
      ])
    )
    mockEnqueue.mockRejectedValue({
      code: "network_error",
      message: "HTTP 502",
    })
    const { result } = renderHook(() =>
      useMessageQueue(KEY(), { serverConversationId: CONV })
    )
    await settleClaim()
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalled())
    await flush()
    const item = result.current.queue.find((q) => q.id === "s-auth")!
    expect(item.failed).toBe(true)
    expect(item.failure).not.toBe("offline")
  })
})

// #3493：服务端排队区的一条点了「编辑」（已经从服务端撤回）还没保存就刷新，
// 这条不能丢：刷新回来放回排队区、标成没发出，带重试，不自动发。
describe("编辑中刷新，撤回的那条不丢（#3493）", () => {
  const KEY = () => messageQueueStorageKey(CONV)

  it("编辑中存一份到浏览器；刷新回来以失败交回服务端，不自动发", async () => {
    const rows = fakeServer()
    mockList.mockResolvedValue([
      serverItem("a", "编辑刷新测试"),
      serverItem("b", "B"),
    ])
    const first = renderHook(() =>
      useMessageQueue(KEY(), { serverConversationId: CONV })
    )
    await settleClaim()
    await waitFor(() => expect(first.result.current.queue).toHaveLength(2))
    act(() => {
      first.result.current.startEditing("a")
    })
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith("a"))
    expect(localStorage.getItem(KEY())).toContain("编辑刷新测试")
    expect(localStorage.getItem(KEY())).toContain(EDIT_REFRESH_UNSENT_MESSAGE)

    // 刷新：页面卸载，服务端已经没有这条了
    first.unmount()
    mockList.mockResolvedValue([serverItem("b", "B")])
    const second = renderHook(() =>
      useMessageQueue(KEY(), { serverConversationId: CONV })
    )
    await settleClaim()
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(1))
    expect(mockEnqueue.mock.calls[0][0]).toMatchObject({
      conversationId: CONV,
      id: "a",
      blocks: [{ type: "text", text: "编辑刷新测试" }],
      failure: { kind: "send_failed", message: EDIT_REFRESH_UNSENT_MESSAGE },
    })
    expect(rows.get("a")?.status).toBe("failed")
    await waitFor(() =>
      expect(second.result.current.queue).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "a", failed: true, onServer: true }),
        ])
      )
    )
    expect(mockRetry).not.toHaveBeenCalled()
  })

  it("保存了改的内容就存改后的；放回服务端以后浏览器里那份清掉", async () => {
    mockList.mockResolvedValue([serverItem("a", "A"), serverItem("b", "B")])
    const { result } = renderHook(() =>
      useMessageQueue(KEY(), { serverConversationId: CONV })
    )
    await settleClaim()
    await waitFor(() => expect(result.current.queue).toHaveLength(2))
    act(() => {
      result.current.startEditing("a")
    })
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith("a"))
    expect(localStorage.getItem(KEY())).toContain('"displayText":"A"')
    act(() => {
      result.current.updateItem("a", draft("A edited"))
    })
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(1))
    await flush()
    expect(localStorage.getItem(KEY())).toBeNull()
  })

  it("取消编辑放回服务端以后、撤回不了退出编辑以后，浏览器里那份都清掉", async () => {
    mockList.mockResolvedValue([serverItem("a", "A")])
    const one = renderHook(() =>
      useMessageQueue(KEY(), { serverConversationId: CONV })
    )
    await settleClaim()
    await waitFor(() => expect(one.result.current.queue).toHaveLength(1))
    act(() => {
      one.result.current.startEditing("a")
    })
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith("a"))
    expect(localStorage.getItem(KEY())).toContain('"displayText":"A"')
    act(() => {
      one.result.current.cancelEditing()
    })
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(1))
    await flush()
    expect(localStorage.getItem(KEY())).toBeNull()
    one.unmount()

    mockDelete.mockResolvedValue(false)
    const two = renderHook(() =>
      useMessageQueue(KEY(), { serverConversationId: CONV })
    )
    await settleClaim()
    await waitFor(() => expect(two.result.current.queue).toHaveLength(1))
    act(() => {
      two.result.current.startEditing("a")
    })
    await waitFor(() => expect(two.result.current.editingItemId).toBeNull())
    expect(localStorage.getItem(KEY())).toBeNull()
  })

  // 返工：刚挂上、认领还没确认（150ms 内）就点了编辑，存储里那份是自己存的，
  // 认领确认时不能当成旧存储读回排队区（不然会以旧内容再交一次失败）
  it("认领确认前点了编辑，确认时不把自己存的那份读回排队区", async () => {
    fakeServer()
    mockList.mockResolvedValue([serverItem("a", "A"), serverItem("b", "B")])
    const { result } = renderHook(() =>
      useMessageQueue(KEY(), { serverConversationId: CONV })
    )
    await waitFor(() => expect(result.current.queue).toHaveLength(2))
    act(() => {
      result.current.startEditing("a")
    })
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith("a"))
    await settleClaim()
    await flush()
    expect(result.current.editingItemId).toBe("a")
    expect(mockEnqueue).not.toHaveBeenCalled()
    // 取消编辑放回服务端以后，不能再拿读回的旧份以失败交一次
    act(() => {
      result.current.cancelEditing()
    })
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalled())
    await settleClaim()
    await flush()
    const calls = mockEnqueue.mock.calls.filter(([p]) => p.id === "a")
    expect(calls).toHaveLength(1)
    expect(calls[0][0].failure).toBeUndefined()
  })

  // 返工：编辑期间别处往同一个 key 接了消息（画布卡片卸载交出来的），
  // 读进来的只能是新接的，不能把编辑中存的那份也读回排队区
  it("编辑期间别处接进来消息，只读新接的，不读编辑中存的那份", async () => {
    fakeServer()
    mockList.mockResolvedValue([serverItem("a", "A"), serverItem("b", "B")])
    const { result } = renderHook(() =>
      useMessageQueue(KEY(), { serverConversationId: CONV })
    )
    await settleClaim()
    await waitFor(() => expect(result.current.queue).toHaveLength(2))
    act(() => {
      result.current.startEditing("a")
    })
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith("a"))
    act(() => {
      appendToStoredQueue(KEY(), [{ id: "c", draft: draft("C"), modeId: null }])
    })
    await waitFor(() =>
      expect(mockEnqueue).toHaveBeenCalledWith(
        expect.objectContaining({ id: "c" })
      )
    )
    await flush()
    expect(mockEnqueue).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: "a" })
    )
    expect(result.current.editingItemId).toBe("a")
    act(() => {
      result.current.cancelEditing()
    })
    await waitFor(() =>
      expect(mockEnqueue).toHaveBeenCalledWith(
        expect.objectContaining({ id: "a" })
      )
    )
    await settleClaim()
    await flush()
    const calls = mockEnqueue.mock.calls.filter(([p]) => p.id === "a")
    expect(calls).toHaveLength(1)
    expect(calls[0][0].failure).toBeUndefined()
  })
})

// #3518：断网时排在前端的那条（offline 失败，还没交给服务端）点了「编辑」，
// 联网后刷新：存储里要是「编辑时刷新、没发出」的失败，刷新回来不能自动发，
// 原因也要写编辑时刷新，不是「不确定发出去没有」。
describe("断网时编辑的排队消息联网后刷新（#3518）", () => {
  const KEY = () => messageQueueStorageKey(CONV)

  async function editOfflineThenRefresh(autoRetried: boolean) {
    fakeServer()
    setWebConn("reconnecting")
    const first = renderHook(() =>
      useMessageQueue(KEY(), { serverConversationId: CONV })
    )
    await settleClaim()
    let id = ""
    act(() => {
      id = first.result.current.requeueFailed(
        draft("离线编辑测试"),
        null,
        "offline"
      )
    })
    act(() => {
      first.result.current.startEditing(id)
    })
    setWebConn("connected")
    // 联网后离线自动重发清掉了失败（编辑中这条本该不动，这里模拟清掉了的情况）
    if (autoRetried) {
      act(() => {
        first.result.current.retry(id)
      })
    }
    await flush()
    expect(mockEnqueue).not.toHaveBeenCalled()
    // 刷新
    first.unmount()
    const second = renderHook(() =>
      useMessageQueue(KEY(), { serverConversationId: CONV })
    )
    await settleClaim()
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalledTimes(1))
    expect(mockEnqueue.mock.calls[0][0]).toMatchObject({
      id,
      failure: { kind: "send_failed", message: EDIT_REFRESH_UNSENT_MESSAGE },
    })
    second.unmount()
  }

  it("联网后还没自动重发就刷新：交回服务端时原因是编辑时刷新", async () => {
    await editOfflineThenRefresh(false)
  })

  it("联网后失败被清掉了再刷新：仍以失败交回，不自动发", async () => {
    await editOfflineThenRefresh(true)
  })

  it("取消编辑后存储恢复原样（offline 失败）", async () => {
    setWebConn("reconnecting")
    const { result } = renderHook(() =>
      useMessageQueue(KEY(), { serverConversationId: CONV })
    )
    await settleClaim()
    let id = ""
    act(() => {
      id = result.current.requeueFailed(draft("取消编辑"), null, "offline")
    })
    act(() => {
      result.current.startEditing(id)
    })
    expect(localStorage.getItem(KEY())).toContain(EDIT_REFRESH_UNSENT_MESSAGE)
    act(() => {
      result.current.cancelEditing()
    })
    const stored = localStorage.getItem(KEY())!
    expect(stored).not.toContain(EDIT_REFRESH_UNSENT_MESSAGE)
    expect(stored).toContain('"failure":"offline"')
  })
})
