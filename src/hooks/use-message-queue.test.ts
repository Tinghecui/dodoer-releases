import { beforeEach, describe, it, expect } from "vitest"
import { act, renderHook } from "@testing-library/react"
import {
  conversationConfirmedEmpty,
  deliveredClientMessageIds,
  firstUserTurnText,
  useMessageQueue,
} from "./use-message-queue"
import type { MessageTurn, PromptDraft } from "@/lib/types"
import {
  CLAIM_SETTLE_MS,
  draftMessageQueueStorageKey,
  draftQueueFullyStored,
  draftQueueHoldsMessages,
  moveStoredDraftQueue,
} from "@/lib/cowork/message-queue-storage"

/** Wait out the claim confirmation (`acquireStoredQueue`). */
const settle = () =>
  act(() => new Promise((resolve) => setTimeout(resolve, CLAIM_SETTLE_MS * 2)))

function draft(text: string): PromptDraft {
  return { blocks: [{ type: "text", text }], displayText: text }
}

function texts(q: { draft: PromptDraft }[]): string[] {
  return q.map((item) => item.draft.displayText)
}

describe("useMessageQueue bounce FIFO ordering", () => {
  it("prioritizes a clicked item using its latest draft and mode without dropping new items", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => {
      result.current.enqueue(draft("A"), null)
      result.current.enqueue(draft("B"), "plan", { adoptSendTimeMode: true })
    })
    const target = result.current.queue[1]
    act(() => {
      result.current.updateItem(target.id, draft("edited B"))
      result.current.enqueue(draft("C"), "agent")
      result.current.moveToFront(target.id)
    })
    expect(texts(result.current.queue)).toEqual(["edited B", "A", "C"])
    expect(result.current.queue[0]).toMatchObject({
      id: target.id,
      modeId: "plan",
      adoptSendTimeMode: true,
    })
    let sent: ReturnType<typeof result.current.dequeue>
    act(() => {
      sent = result.current.dequeue()
    })
    expect(sent).toEqual({
      ...target,
      draft: draft("edited B"),
    })
  })

  it("does not resurrect a removed item when an insertion reply arrives late", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => {
      result.current.enqueue(draft("A"), null)
      result.current.enqueue(draft("B"), null)
    })
    const target = result.current.queue[1]
    act(() => {
      result.current.remove(target.id)
      result.current.moveToFront(target.id)
    })
    expect(texts(result.current.queue)).toEqual(["A"])
  })

  it("requeueFront keeps a bounced head ahead of items behind it", () => {
    const { result } = renderHook(() => useMessageQueue())

    // Queue [A, B].
    act(() => result.current.enqueue(draft("A"), null))
    act(() => result.current.enqueue(draft("B"), null))
    expect(texts(result.current.queue)).toEqual(["A", "B"])

    // The auto-flush dequeues the head (A) and sends it.
    let dequeued: ReturnType<typeof result.current.dequeue>
    act(() => {
      dequeued = result.current.dequeue()
    })
    expect(dequeued?.draft.displayText).toBe("A")
    expect(texts(result.current.queue)).toEqual(["B"])

    // A bounces (TurnBusyError) → re-queued at the FRONT, NOT the tail, so it
    // retries before B. (Re-enqueuing at the tail here would yield [B, A] and
    // send B before A — the FIFO regression this guards against.)
    act(() => result.current.requeueFront(draft("A"), null))
    expect(texts(result.current.queue)).toEqual(["A", "B"])

    // The next flush therefore dequeues A again, not B.
    act(() => {
      dequeued = result.current.dequeue()
    })
    expect(dequeued?.draft.displayText).toBe("A")
  })

  it("enqueue still appends to the tail (front vs tail are distinct)", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => result.current.enqueue(draft("A"), null))
    act(() => result.current.enqueue(draft("tail"), null))
    act(() => result.current.requeueFront(draft("front"), null))
    expect(texts(result.current.queue)).toEqual(["front", "A", "tail"])
  })

  it("getQueueLength reflects mutations SYNCHRONOUSLY (same tick, before re-render)", () => {
    const { result } = renderHook(() => useMessageQueue())
    // Multiple mutations within a single act() — getQueueLength must observe
    // each one immediately, without waiting for a React commit. This is what
    // the direct-send routing relies on: a draft re-queued by a same-tick
    // bounce must be visible before the next send decides whether to tail-route.
    act(() => {
      expect(result.current.getQueueLength()).toBe(0)
      result.current.enqueue(draft("A"), null)
      expect(result.current.getQueueLength()).toBe(1)
      result.current.requeueFront(draft("B"), null)
      expect(result.current.getQueueLength()).toBe(2)
      result.current.dequeue()
      expect(result.current.getQueueLength()).toBe(1)
    })
    // After commit the rendered queue matches the authoritative ref.
    expect(texts(result.current.queue)).toEqual(["A"])
    expect(result.current.getQueueLength()).toBe(1)
  })

  it("applies a valid reorder (a permutation of the live queue)", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => result.current.enqueue(draft("A"), null))
    act(() => result.current.enqueue(draft("B"), null))
    const [a, b] = result.current.queue
    act(() => result.current.reorder([b, a]))
    expect(texts(result.current.queue)).toEqual(["B", "A"])
  })

  it("ignores a STALE reorder whose id set no longer matches (no resurrect/drop)", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => result.current.enqueue(draft("A"), null))
    act(() => result.current.enqueue(draft("B"), null))
    const stale = [...result.current.queue].reverse() // snapshot of [A, B] → [B, A]
    // The queue changes (A dequeued) AFTER the drag snapshot was taken.
    act(() => result.current.dequeue())
    expect(texts(result.current.queue)).toEqual(["B"])
    // Applying the stale [B, A] order would resurrect A — it must be ignored.
    act(() => result.current.reorder(stale))
    expect(texts(result.current.queue)).toEqual(["B"])
  })

  it("ignores a reorder containing a duplicate id (would drop another item)", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => result.current.enqueue(draft("A"), null))
    act(() => result.current.enqueue(draft("B"), null))
    const [a] = result.current.queue
    // [A, A] matches length + membership but is NOT a permutation — applying it
    // would duplicate A and drop B. Must be ignored.
    act(() => result.current.reorder([a, a]))
    expect(texts(result.current.queue)).toEqual(["A", "B"])
  })

  it("reorders the AUTHORITATIVE items, not the caller's stale objects", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => result.current.enqueue(draft("A"), null))
    act(() => result.current.enqueue(draft("B"), null))
    const [a, b] = result.current.queue
    // A is edited AFTER the drag snapshot [a, b] was captured.
    act(() => result.current.updateItem(a.id, draft("A-edited")))
    // The stale reorder carries the OLD `a` object (draft "A"); the commit must
    // use the authoritative edited A (by id), only applying the requested order.
    act(() => result.current.reorder([b, a]))
    expect(texts(result.current.queue)).toEqual(["B", "A-edited"])
  })

  // #984：放回去的失败副本，调用方拿得到它的 id，确认送达后按 id 拿掉。
  it("returns the id of the failed copy so it can be taken back out", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => result.current.enqueue(draft("B"), null))
    let id = ""
    act(() => {
      id = result.current.requeueFailed(draft("A"), null)
    })
    expect(result.current.queue[0].id).toBe(id)
    act(() => result.current.remove(id))
    expect(texts(result.current.queue)).toEqual(["B"])
  })

  // #984 第 1 次返工：服务器迟到的回传只拿掉原样没动过的失败副本；用户改过、
  // 正在改的那份留着，不能把用户的修改丢了。
  it("takes back an untouched failed copy but keeps one the user edited", () => {
    const { result } = renderHook(() => useMessageQueue())
    const sent = draft("A")
    let untouched = ""
    let edited = ""
    act(() => {
      untouched = result.current.requeueFailed(sent, null)
    })
    act(() => {
      edited = result.current.requeueFailed(sent, null)
    })
    act(() => result.current.updateItem(edited, draft("A-edited")))
    let removed: boolean[] = []
    act(() => {
      removed = [
        result.current.removeIfUnchanged(edited, sent),
        result.current.removeIfUnchanged(untouched, sent),
      ]
    })
    expect(removed).toEqual([false, true])
    expect(texts(result.current.queue)).toEqual(["A-edited"])
  })

  it("keeps a failed copy that is open in the editor", () => {
    const { result } = renderHook(() => useMessageQueue())
    const sent = draft("A")
    let id = ""
    act(() => {
      id = result.current.requeueFailed(sent, null)
    })
    act(() => result.current.startEditing(id))
    let removed = true
    act(() => {
      removed = result.current.removeIfUnchanged(id, sent)
    })
    expect(removed).toBe(false)
    expect(result.current.queue[0].id).toBe(id)
    expect(result.current.editingItemId).toBe(id)
  })

  // jenny fork: a send that failed after it went out.
  it("holds a failed head until it is retried, keeping the order", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => result.current.enqueue(draft("B"), null))
    act(() => result.current.requeueFailed(draft("A"), null))
    expect(texts(result.current.queue)).toEqual(["A", "B"])
    expect(result.current.queue[0].failed).toBe(true)
    let next: ReturnType<typeof result.current.dequeue>
    act(() => {
      next = result.current.dequeue()
    })
    expect(next!).toBeUndefined()
    expect(texts(result.current.queue)).toEqual(["A", "B"])
    act(() => result.current.retry(result.current.queue[0].id))
    expect(result.current.queue[0].failed).toBe(false)
    act(() => {
      next = result.current.dequeue()
    })
    expect(next!.draft.displayText).toBe("A")
    expect(texts(result.current.queue)).toEqual(["B"])
  })
})

// Cowork fork: a message that never went out and, as things are, never will
// (no usable agent, its worktree could not be created).
describe("useMessageQueue failHead", () => {
  it("flags the head failed where it stands, keeping its id and the order", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => {
      result.current.enqueue(draft("A"), "plan", { adoptSendTimeMode: true })
      result.current.enqueue(draft("B"), null)
    })
    const [a, b] = result.current.queue
    act(() => result.current.failHead())
    expect(texts(result.current.queue)).toEqual(["A", "B"])
    expect(result.current.queue[0]).toEqual({ ...a, failed: true })
    // The item behind it is untouched — it just waits, like behind any failed
    // head.
    expect(result.current.queue[1]).toBe(b)
    let next: ReturnType<typeof result.current.dequeue>
    act(() => {
      next = result.current.dequeue()
    })
    expect(next!).toBeUndefined()
    expect(result.current.getQueueLength()).toBe(2)
  })

  it("is sendable again after retry, with what the item had before", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => result.current.enqueue(draft("A"), "plan"))
    const id = result.current.queue[0].id
    act(() => result.current.failHead())
    act(() => result.current.retry(id))
    let next: ReturnType<typeof result.current.dequeue>
    act(() => {
      next = result.current.dequeue()
    })
    expect(next!).toMatchObject({ id, modeId: "plan", failed: false })
    expect(next!.draft.displayText).toBe("A")
    expect(result.current.queue).toEqual([])
  })

  it("does nothing on an empty queue or an already failed head", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => result.current.failHead())
    expect(result.current.queue).toEqual([])

    act(() => result.current.requeueFailed(draft("A"), null, "auth"))
    const before = result.current.queue
    act(() => result.current.failHead())
    // Same array: no state change, and the recorded kind is not wiped.
    expect(result.current.queue).toBe(before)
    expect(result.current.queue[0].failure).toBe("auth")
  })

  it("only ever touches the head", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => {
      result.current.enqueue(draft("A"), null)
      result.current.enqueue(draft("B"), null)
    })
    act(() => result.current.failHead())
    act(() => result.current.failHead())
    expect(result.current.queue.map((item) => item.failed === true)).toEqual([
      true,
      false,
    ])
  })
})

// #2764：等就绪标了 not_ready、后来确定智能体起不来的，原位改标 agent_stuck。
describe("useMessageQueue failHead over another failure", () => {
  it("re-marks a head failed with that kind, in place", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => {
      result.current.enqueue(draft("A"), null)
      result.current.enqueue(draft("B"), null)
    })
    act(() => result.current.failHead("not_ready"))
    const [a, b] = result.current.queue
    act(() => result.current.failHead("agent_stuck", "not_ready"))
    expect(result.current.queue[0]).toEqual({ ...a, failure: "agent_stuck" })
    expect(result.current.queue[1]).toBe(b)
  })

  it("leaves a head that is not failed, or failed another way, alone", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => result.current.enqueue(draft("A"), null))
    act(() => result.current.failHead("agent_stuck", "not_ready"))
    expect(result.current.queue[0].failed).not.toBe(true)
    act(() => result.current.failHead("auth"))
    const before = result.current.queue
    act(() => result.current.failHead("agent_stuck", "not_ready"))
    expect(result.current.queue).toBe(before)
    expect(result.current.queue[0].failure).toBe("auth")
  })
})

describe("useMessageQueue failure kind", () => {
  it("records why a send failed and forgets it on retry", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => result.current.requeueFailed(draft("A"), null, "auth"))
    expect(result.current.queue[0]).toMatchObject({
      failed: true,
      failure: "auth",
    })
    act(() => result.current.retry(result.current.queue[0].id))
    expect(result.current.queue[0].failed).toBe(false)
    expect(result.current.queue[0].failure).toBeUndefined()
  })

  it("leaves the kind off when none is given", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => result.current.requeueFailed(draft("A"), null))
    expect("failure" in result.current.queue[0]).toBe(false)
    act(() => result.current.enqueue(draft("B"), null))
    act(() => result.current.remove(result.current.queue[0].id))
    act(() => result.current.failHead("auth"))
    expect(result.current.queue[0]).toMatchObject({
      failed: true,
      failure: "auth",
    })
  })
})

// Cowork fork (AI QA #159): a reload used to drop the whole queue, and an
// app restart still did (dodoer #416). What is stored comes back once the
// claim on it is confirmed (`CLAIM_SETTLE_MS` later).
describe("useMessageQueue across a reload", () => {
  const KEY = "cowork:message-queue:v1:local:42"

  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
  })

  async function storedABC() {
    const first = renderHook(() => useMessageQueue(KEY))
    await settle()
    act(() => {
      first.result.current.requeueFailed(draft("A"), null, "auth")
      first.result.current.enqueue(draft("B"), null)
      first.result.current.enqueue(draft("C"), "plan")
    })
    first.unmount()
  }

  // #2745：读回来的不再一律失败：排着的还是排队中，失败的照旧失败、挡在前面
  it("reads the queue back after a remount: queued stay queued, failed stay failed", async () => {
    await storedABC()
    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    // Nothing before the claim is confirmed.
    expect(result.current.queue).toEqual([])
    await settle()
    expect(texts(result.current.queue)).toEqual(["A", "B", "C"])
    expect(result.current.queue.map((item) => item.failed === true)).toEqual([
      true,
      false,
      false,
    ])
    expect(result.current.queue.map((item) => item.failure)).toEqual([
      "auth",
      undefined,
      undefined,
    ])
    expect(result.current.queue[2].modeId).toBe("plan")
    // The failed head holds the rest until the user retries it.
    let sent: ReturnType<typeof result.current.dequeue>
    act(() => {
      sent = result.current.dequeue()
    })
    expect(sent!).toBeUndefined()
    act(() => result.current.retry(result.current.queue[0].id))
    act(() => {
      sent = result.current.dequeue()
    })
    expect(sent!.draft.displayText).toBe("A")
    // B was still queued: it goes next, no retry needed.
    act(() => {
      sent = result.current.dequeue()
    })
    expect(sent!.draft.displayText).toBe("B")
    unmount()
  })

  it("reads the queue back after an app restart (sessionStorage empty)", async () => {
    await storedABC()
    window.sessionStorage.clear()
    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    await settle()
    expect(texts(result.current.queue)).toEqual(["A", "B", "C"])
    expect(result.current.queue[1].failed).toBeFalsy()
    unmount()
  })

  it("puts what comes back in front of what was queued meanwhile", async () => {
    await storedABC()
    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    act(() => result.current.enqueue(draft("D"), null))
    await settle()
    expect(texts(result.current.queue)).toEqual(["A", "B", "C", "D"])
    expect(window.localStorage.getItem(KEY)).toContain('"displayText":"D"')
    unmount()
  })

  it("forgets the stored queue once it is empty", async () => {
    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    await settle()
    act(() => result.current.enqueue(draft("A"), null))
    expect(window.localStorage.getItem(KEY)).not.toBeNull()
    let sentId = ""
    act(() => {
      sentId = result.current.dequeue()?.id ?? ""
    })
    // #650 第 10 次返工：出队后、后端收下前还留着，收下了才清
    expect(window.localStorage.getItem(KEY)).not.toBeNull()
    act(() => result.current.settle(sentId))
    expect(window.localStorage.getItem(KEY)).toBeNull()
    unmount()
  })

  it("stores nothing without a key (a draft not saved yet)", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => result.current.enqueue(draft("A"), null))
    expect(window.localStorage.length).toBe(0)
  })

  it("starts storing once the key arrives", async () => {
    const { result, rerender, unmount } = renderHook(
      ({ storageKey }: { storageKey: string | null }) =>
        useMessageQueue(storageKey),
      { initialProps: { storageKey: null as string | null } }
    )
    act(() => result.current.enqueue(draft("A"), null))
    rerender({ storageKey: KEY })
    await settle()
    expect(window.localStorage.getItem(KEY)).toContain('"displayText":"A"')
    expect(texts(result.current.queue)).toEqual(["A"])
    unmount()
  })

  it("a second window neither shows nor overwrites the first one's queue", async () => {
    await storedABC()
    // Another window holds the claim (it is still open).
    window.localStorage.setItem(
      `${KEY}:claim`,
      JSON.stringify({ owner: "page:other-window", at: Date.now() })
    )
    const second = renderHook(() => useMessageQueue(KEY))
    await settle()
    expect(second.result.current.queue).toEqual([])
    act(() => second.result.current.enqueue(draft("D"), null))
    expect(window.localStorage.getItem(KEY)).toContain('"displayText":"A"')
    expect(window.localStorage.getItem(KEY)).not.toContain('"displayText":"D"')
    second.unmount()
  })

  it("losing the claim drops the copies read back and stops the mirror", async () => {
    await storedABC()
    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    await settle()
    act(() => result.current.retry(result.current.queue[0].id))
    // Another window took the claim over (this one stopped refreshing it).
    window.localStorage.setItem(
      `${KEY}:claim`,
      JSON.stringify({ owner: "page:other-window", at: Date.now() })
    )
    act(() => result.current.enqueue(draft("D"), null))
    // A, retried here, stays; B and C, untouched, are the other window's —
    // failed or still queued (A came back as "auth", B and C queued).
    expect(texts(result.current.queue)).toEqual(["A", "D"])
    expect(window.localStorage.getItem(KEY)).not.toContain('"displayText":"D"')
    unmount()
  })

  // #650：草稿先按标签存，会话建好后换成按会话号存，标签那份要清掉，
  // 不然刷新回来草稿标签还会读出一份。
  it("moves the stored copy when the key changes", async () => {
    const DRAFT_KEY = "cowork:message-queue:v1:local:draft-tab-1"
    const { result, rerender, unmount } = renderHook(
      ({ storageKey }: { storageKey: string | null }) =>
        useMessageQueue(storageKey),
      { initialProps: { storageKey: DRAFT_KEY as string | null } }
    )
    await settle()
    act(() => result.current.enqueue(draft("A"), null))
    expect(window.localStorage.getItem(DRAFT_KEY)).toContain(
      '"displayText":"A"'
    )
    rerender({ storageKey: KEY })
    await settle()
    expect(window.localStorage.getItem(KEY)).toContain('"displayText":"A"')
    expect(window.localStorage.getItem(DRAFT_KEY)).toBeNull()
    expect(texts(result.current.queue)).toEqual(["A"])
    unmount()
    // 卸载不清会话号那份：刷新回来要读它。
    expect(window.localStorage.getItem(KEY)).toContain('"displayText":"A"')
  })

  // #650：刷新回来的草稿标签在认领确认之前就绑上了找回的会话，
  // 草稿标签那份也要读回来，挪到会话号下，不能丢。
  it("reads the draft copy back when the key changes before the claim settles", async () => {
    const DRAFT_KEY = "cowork:message-queue:v1:local:draft-tab-2"
    const before = renderHook(() => useMessageQueue(DRAFT_KEY))
    await settle()
    act(() => before.result.current.enqueue(draft("A"), null))
    before.unmount()

    const { result, rerender, unmount } = renderHook(
      ({ storageKey }: { storageKey: string | null }) =>
        useMessageQueue(storageKey),
      { initialProps: { storageKey: DRAFT_KEY as string | null } }
    )
    rerender({ storageKey: KEY })
    await settle()
    expect(texts(result.current.queue)).toEqual(["A"])
    // #2745：读回来的还排着，照旧排队中
    expect(result.current.queue[0]).toMatchObject({ fromStorage: true })
    expect(result.current.queue[0].failed).toBeFalsy()
    expect(window.localStorage.getItem(KEY)).toContain('"displayText":"A"')
    expect(window.localStorage.getItem(DRAFT_KEY)).toBeNull()
    unmount()
  })

  // #650 第 7 次返工（P1）：认领要等 150 毫秒才确认，这期间按回车再刷新，
  // 消息不能只在内存里。下面三条都不等认领确认就去看存储。
  it("stores a message queued before the claim settles", () => {
    const DRAFT_KEY = "cowork:message-queue:v1:local:draft-tab-3"
    const { result, unmount } = renderHook(() => useMessageQueue(DRAFT_KEY))
    act(() => result.current.enqueue(draft("A"), null))
    expect(window.localStorage.getItem(DRAFT_KEY)).toContain(
      '"displayText":"A"'
    )
    unmount()
    // 刷新（卸载）后还在
    expect(window.localStorage.getItem(DRAFT_KEY)).toContain(
      '"displayText":"A"'
    )
  })

  it("keeps what was stored when queueing before the claim settles", async () => {
    await storedABC()
    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    act(() => result.current.enqueue(draft("D"), null))
    const stored = window.localStorage.getItem(KEY) ?? ""
    for (const text of ["A", "B", "C", "D"]) {
      expect(stored).toContain(`"displayText":"${text}"`)
    }
    await settle()
    expect(texts(result.current.queue)).toEqual(["A", "B", "C", "D"])
    unmount()
  })

  it("does not read back what left the queue before the claim settled", async () => {
    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    act(() => result.current.enqueue(draft("A"), null))
    act(() => {
      // #650 第 10 次返工：出队的那条要等有了着落（settle）才从存储里拿掉
      const sent = result.current.dequeue()
      if (sent) result.current.settle?.(sent.id)
    })
    expect(window.localStorage.getItem(KEY)).toBeNull()
    await settle()
    expect(result.current.queue).toEqual([])
    unmount()
  })

  it("has the conversation's key hold the queue the moment the key changes", async () => {
    const DRAFT_KEY = "cowork:message-queue:v1:local:draft-tab-4"
    const { result, rerender, unmount } = renderHook(
      ({ storageKey }: { storageKey: string | null }) =>
        useMessageQueue(storageKey),
      { initialProps: { storageKey: DRAFT_KEY as string | null } }
    )
    await settle()
    act(() => result.current.enqueue(draft("A"), null))
    rerender({ storageKey: KEY })
    // 会话一建好就刷新：刷新回来按会话号读，这一刻会话号那份就得有
    expect(window.localStorage.getItem(KEY)).toContain('"displayText":"A"')
    unmount()
    expect(window.localStorage.getItem(KEY)).toContain('"displayText":"A"')
  })

  // #650 第 8 次返工：回车当下（排队的这一刻、React 的 effect 还没跑）就要
  // 写进存储，不能等下一次渲染后的 effect；这时刷新也不丢。
  it("stores a queued message before any effect runs", async () => {
    const DRAFT_KEY = "cowork:message-queue:v1:local:draft-tab-5"
    const { result, unmount } = renderHook(() => useMessageQueue(DRAFT_KEY))
    let seen: string | null = null
    act(() => {
      result.current.enqueue(draft("A"), null)
      seen = window.localStorage.getItem(DRAFT_KEY)
    })
    expect(seen).toContain('"displayText":"A"')
    await settle()
    let afterClaim: string | null = null
    act(() => {
      result.current.enqueue(draft("B"), null)
      afterClaim = window.localStorage.getItem(DRAFT_KEY)
    })
    expect(afterClaim).toContain('"displayText":"B"')
    unmount()
  })

  // #650 第 8 次返工：标签绑上会话以后、排队区还没挪到会话号下就刷新，
  // 刷新回来的标签按会话号读；标签那份也要一起读回来，挪到会话号下。
  it("reads the tab's draft copy back for a tab already bound", async () => {
    const DRAFT_KEY = "cowork:message-queue:v1:local:draft-tab-6"
    const before = renderHook(() => useMessageQueue(DRAFT_KEY))
    await settle()
    act(() => before.result.current.enqueue(draft("A"), null))
    before.unmount()

    const { result, unmount } = renderHook(() =>
      useMessageQueue(KEY, { alsoReadKey: DRAFT_KEY })
    )
    await settle()
    expect(texts(result.current.queue)).toEqual(["A"])
    // #2745：读回来的还排着，照旧排队中
    expect(result.current.queue[0]).toMatchObject({ fromStorage: true })
    expect(result.current.queue[0].failed).toBeFalsy()
    expect(window.localStorage.getItem(KEY)).toContain('"displayText":"A"')
    expect(window.localStorage.getItem(DRAFT_KEY)).toBeNull()
    unmount()
  })

  // #650 第 9 次返工：刷新回来的已绑标签 id 是按会话号重新生成的
  // （conv-…），不是原来的草稿标签 id，按标签读不回草稿那份。绑上会话的
  // 那一刻就把排队区挪到会话号下（moveStorageTo），刷新在 key 跟着渲染
  // 换过来之前也读得回来。
  it("moves the queue to the conversation key the moment the tab binds", async () => {
    const DRAFT_KEY = "cowork:message-queue:v1:local:draft-new-1-abc"
    const RESTORED_TAB_DRAFT_KEY =
      "cowork:message-queue:v1:local:draft-conv-3-codex-42"
    const before = renderHook(() => useMessageQueue(DRAFT_KEY))
    // 认领还没确认（回车后马上建好会话）
    act(() => before.result.current.enqueue(draft("A"), null))
    act(() => before.result.current.moveStorageTo(KEY))
    expect(window.localStorage.getItem(KEY)).toContain('"displayText":"A"')
    expect(window.localStorage.getItem(DRAFT_KEY)).toBeNull()
    // 认领确认晚到，也不把草稿那份写回去
    await settle()
    expect(window.localStorage.getItem(DRAFT_KEY)).toBeNull()
    // 渲染还没换 key 就刷新
    before.unmount()

    const { result, unmount } = renderHook(() =>
      useMessageQueue(KEY, { alsoReadKey: RESTORED_TAB_DRAFT_KEY })
    )
    await settle()
    expect(texts(result.current.queue)).toEqual(["A"])
    // #2745：读回来的还排着，照旧排队中
    expect(result.current.queue[0]).toMatchObject({ fromStorage: true })
    expect(result.current.queue[0].failed).toBeFalsy()
    unmount()
  })

  // 刷新回来、存储里的草稿那份还没读回内存就绑上了找回的会话：挪的时候
  // 存储里那份也要一起带过去。
  it("carries the stored draft copy along when it was not read back yet", async () => {
    const DRAFT_KEY = "cowork:message-queue:v1:local:draft-new-2-def"
    const first = renderHook(() => useMessageQueue(DRAFT_KEY))
    await settle()
    act(() => first.result.current.enqueue(draft("A"), null))
    first.unmount()

    const second = renderHook(() => useMessageQueue(DRAFT_KEY))
    act(() => second.result.current.moveStorageTo(KEY))
    expect(window.localStorage.getItem(KEY)).toContain('"displayText":"A"')
    expect(window.localStorage.getItem(DRAFT_KEY)).toBeNull()
    second.unmount()
  })

  // #650 第 10 次返工：连上以后自动发送把消息出了队，后端还没收下就刷新，
  // 消息不能丢：刷新回来读回成失败、带重试。
  it("keeps a message the flush took out stored until the send settles", async () => {
    const first = renderHook(() => useMessageQueue(KEY))
    await settle()
    act(() => first.result.current.enqueue(draft("A"), null))
    act(() => {
      first.result.current.dequeue()
    })
    expect(first.result.current.queue).toEqual([])
    // 发送请求还在路上就刷新
    first.unmount()

    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    await settle()
    expect(texts(result.current.queue)).toEqual(["A"])
    expect(result.current.queue[0].failed).toBe(true)
    unmount()
  })

  it("keeps the in-flight message stored when the key moves to the conversation", async () => {
    const DRAFT_KEY = "cowork:message-queue:v1:local:draft-new-3-ghi"
    const first = renderHook(() => useMessageQueue(DRAFT_KEY))
    act(() => first.result.current.enqueue(draft("A"), null))
    act(() => {
      first.result.current.dequeue()
    })
    act(() => first.result.current.moveStorageTo?.(KEY))
    first.unmount()

    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    await settle()
    expect(texts(result.current.queue)).toEqual(["A"])
    unmount()
  })

  // 第 12 次返工：连上了、排队区是空的，回车直接发；建会话和发送请求都还在
  // 路上就刷新，这条也要读得回来。
  it("keeps a direct send stored while it is on its way", async () => {
    const DRAFT_KEY = "cowork:message-queue:v1:local:draft-new-4-jkl"
    const first = renderHook(() => useMessageQueue(DRAFT_KEY))
    let heldId = ""
    act(() => {
      heldId = first.result.current.hold?.(draft("A"), null) ?? ""
    })
    // 不进排队区（主区显示的是这条消息本身）
    expect(first.result.current.queue).toEqual([])
    expect(first.result.current.getQueueLength()).toBe(0)
    first.unmount()

    const second = renderHook(() => useMessageQueue(DRAFT_KEY))
    await settle()
    expect(texts(second.result.current.queue)).toEqual(["A"])
    expect(second.result.current.queue[0].failed).toBe(true)
    second.unmount()
    expect(heldId).not.toBe("")
  })

  it("drops a held direct send once it settles, and carries it when the key moves", async () => {
    const DRAFT_KEY = "cowork:message-queue:v1:local:draft-new-5-mno"
    const first = renderHook(() => useMessageQueue(DRAFT_KEY))
    await settle()
    let heldId = ""
    act(() => {
      heldId = first.result.current.hold?.(draft("A"), null) ?? ""
    })
    act(() => first.result.current.moveStorageTo?.(KEY))
    act(() => first.result.current.hold?.(draft("B"), null))
    act(() => first.result.current.settle?.(heldId))
    first.unmount()

    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    await settle()
    expect(texts(result.current.queue)).toEqual(["B"])
    unmount()
  })

  it("drops the stored copy once the send is accepted, and keeps the rest", async () => {
    const first = renderHook(() => useMessageQueue(KEY))
    await settle()
    act(() => {
      first.result.current.enqueue(draft("A"), null)
      first.result.current.enqueue(draft("B"), null)
    })
    let sentId = ""
    act(() => {
      sentId = first.result.current.dequeue()?.id ?? ""
    })
    act(() => first.result.current.settle?.(sentId))
    first.unmount()

    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    await settle()
    expect(texts(result.current.queue)).toEqual(["B"])
    unmount()
  })
})

// Cowork fork: "Retry all" after a reload left several rows failed.
describe("useMessageQueue retryAll", () => {
  it("clears every failed item in one go, keeping order and ids", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => {
      result.current.enqueue(draft("B"), null)
      result.current.enqueue(draft("C"), null)
    })
    act(() => result.current.failHead())
    act(() => result.current.requeueFailed(draft("A"), null, "auth"))
    const before = result.current.queue
    expect(before.map((item) => item.failed === true)).toEqual([
      true,
      true,
      false,
    ])
    let cleared = -1
    act(() => {
      cleared = result.current.retryAll()
    })
    expect(cleared).toBe(2)
    expect(texts(result.current.queue)).toEqual(["A", "B", "C"])
    expect(result.current.queue.map((item) => item.id)).toEqual(
      before.map((item) => item.id)
    )
    expect(result.current.queue.every((item) => !item.failed)).toBe(true)
    expect(result.current.queue.every((item) => !item.failure)).toBe(true)
    // The row that was not failed is the same object.
    expect(result.current.queue[2]).toBe(before[2])
  })

  it("leaves the item under edit failed", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => {
      result.current.requeueFailed(draft("B"), null)
      result.current.requeueFailed(draft("A"), null, "auth")
    })
    const [a, b] = result.current.queue
    act(() => result.current.startEditing(a.id))
    let cleared = -1
    act(() => {
      cleared = result.current.retryAll()
    })
    expect(cleared).toBe(1)
    expect(result.current.queue[0]).toBe(a)
    expect(result.current.queue[0]).toMatchObject({
      failed: true,
      failure: "auth",
    })
    expect(result.current.queue[1]).toMatchObject({ id: b.id, failed: false })
  })

  it("does nothing the second time in the same tick", () => {
    const { result } = renderHook(() => useMessageQueue())
    act(() => {
      result.current.requeueFailed(draft("B"), null)
      result.current.requeueFailed(draft("A"), null)
    })
    let first = -1
    let second = -1
    let afterFirst: typeof result.current.queue = []
    act(() => {
      first = result.current.retryAll()
      second = result.current.retryAll()
    })
    afterFirst = result.current.queue
    expect(first).toBe(2)
    expect(second).toBe(0)
    act(() => {
      second = result.current.retryAll()
    })
    expect(second).toBe(0)
    expect(result.current.queue).toBe(afterFirst)
  })

  it("keeps failed rows in send order across a reload, a retry and a second failure", async () => {
    window.localStorage.clear()
    const KEY = "cowork:message-queue:v1:local:retry-all"
    const first = renderHook(() => useMessageQueue(KEY))
    await settle()
    act(() => {
      first.result.current.enqueue(draft("A"), null)
      first.result.current.enqueue(draft("B"), null)
      first.result.current.enqueue(draft("C"), null)
    })
    first.unmount()

    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    await settle()
    expect(texts(result.current.queue)).toEqual(["A", "B", "C"])
    // #2745：读回来还是排队中；先全标失败，接着照原来的流程验
    act(() => result.current.failHead())
    expect(result.current.queue.map((item) => item.failed === true)).toEqual([
      true,
      false,
      false,
    ])
    act(() => {
      result.current.retryAll()
    })
    let sent: ReturnType<typeof result.current.dequeue>
    act(() => {
      sent = result.current.dequeue()
    })
    expect(sent!.draft.displayText).toBe("A")
    // A fails again: back at the head, failed, holding B and C.
    act(() => result.current.requeueFailed(sent!.draft, sent!.modeId))
    expect(texts(result.current.queue)).toEqual(["A", "B", "C"])
    expect(result.current.queue.map((item) => item.failed === true)).toEqual([
      true,
      false,
      false,
    ])
    act(() => {
      sent = result.current.dequeue()
    })
    expect(sent!).toBeUndefined()

    act(() => {
      result.current.retryAll()
    })
    const order: string[] = []
    for (let i = 0; i < 3; i++) {
      act(() => {
        sent = result.current.dequeue()
      })
      order.push(sent!.draft.displayText)
    }
    expect(order).toEqual(["A", "B", "C"])
    expect(result.current.queue).toEqual([])
    unmount()
  })

  it("puts a send that failed back ahead of a head flagged while it was out", () => {
    // requeueFailed still inserts at index 0: the one that went out is always
    // older than anything still queued.
    const { result } = renderHook(() => useMessageQueue())
    act(() => {
      result.current.enqueue(draft("A"), null)
      result.current.enqueue(draft("B"), null)
      result.current.enqueue(draft("C"), null)
    })
    let sent: ReturnType<typeof result.current.dequeue>
    act(() => {
      sent = result.current.dequeue()
    })
    expect(sent!.draft.displayText).toBe("A")
    act(() => result.current.failHead())
    act(() => result.current.requeueFailed(sent!.draft, sent!.modeId))
    expect(texts(result.current.queue)).toEqual(["A", "B", "C"])
    expect(result.current.queue.map((item) => item.failed === true)).toEqual([
      true,
      true,
      false,
    ])
  })
})

// #970：发出去以后、后端回话之前退出再打开，读回的那条带着发送时的
// clientMessageId；会话里看到同一个 id 就拿掉，没看到的照旧留着。
describe("useMessageQueue: a restored send the conversation already has", () => {
  const KEY = "cowork:message-queue:v1:local:970"

  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
  })

  async function quitMidSend(): Promise<void> {
    const first = renderHook(() => useMessageQueue(KEY))
    await settle()
    act(() => {
      first.result.current.hold(draft("sleep 12"), null, "optimistic-sent-1")
      first.result.current.enqueue(draft("later"), null)
    })
    // 退出：settle 没来得及跑
    first.unmount()
  }

  it("drops the restored item once its clientMessageId shows up", async () => {
    await quitMidSend()
    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    await settle()
    expect(texts(result.current.queue)).toEqual(["sleep 12", "later"])
    expect(result.current.queue[0]).toMatchObject({
      failed: true,
      failure: "send_failed",
      uncertain: true,
      clientMessageId: "optimistic-sent-1",
    })
    // #2745：后面那条刷新前还排着，读回来照旧排队中
    expect(result.current.queue[1].failed).toBeFalsy()
    act(() => result.current.dropDelivered(new Set(["optimistic-sent-1"])))
    expect(texts(result.current.queue)).toEqual(["later"])
    expect(window.localStorage.getItem(KEY)).not.toContain("sleep 12")
    unmount()
  })

  it("keeps it when the conversation has no such id", async () => {
    await quitMidSend()
    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    await settle()
    act(() => result.current.dropDelivered(new Set(["optimistic-other"])))
    expect(texts(result.current.queue)).toEqual(["sleep 12", "later"])
    unmount()
  })

  it("stamps a dequeued item with the id its send carries", async () => {
    const first = renderHook(() => useMessageQueue(KEY))
    await settle()
    act(() => first.result.current.enqueue(draft("queued"), null))
    let sent: ReturnType<typeof first.result.current.dequeue>
    act(() => {
      sent = first.result.current.dequeue()
    })
    act(() =>
      first.result.current.stampInFlight(sent!.id, "optimistic-flush-1")
    )
    first.unmount()
    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    await settle()
    expect(result.current.queue[0].clientMessageId).toBe("optimistic-flush-1")
    act(() => result.current.dropDelivered(new Set(["optimistic-flush-1"])))
    expect(result.current.queue).toEqual([])
    unmount()
  })
})

// #2745：出了队、还没带上 clientMessageId 就刷新的那条，也不知道发出去没有：
// 读回成失败、不确定，不会自己再发一遍。
describe("useMessageQueue: a send cut off before it was stamped", () => {
  const KEY = "cowork:message-queue:v1:local:2745-inflight"

  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
  })

  it("reads a dequeued item back failed and uncertain, and does not resend it", async () => {
    const first = renderHook(() => useMessageQueue(KEY))
    await settle()
    act(() => {
      first.result.current.enqueue(draft("going"), null)
      first.result.current.enqueue(draft("waiting"), null)
    })
    act(() => {
      first.result.current.dequeue()
    })
    first.unmount()
    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    await settle()
    expect(texts(result.current.queue)).toEqual(["going", "waiting"])
    expect(result.current.queue[0]).toMatchObject({
      failed: true,
      failure: "send_failed",
      uncertain: true,
    })
    // #2823：原因由排队区按界面语言显示，不再存写死的中文
    expect(result.current.queue[0].failureMessage).toBeUndefined()
    expect(result.current.queue[1].failed).toBeFalsy()
    let sent: ReturnType<typeof result.current.dequeue>
    act(() => {
      sent = result.current.dequeue()
    })
    expect(sent!).toBeUndefined()
    // 点重试清掉不确定，照常发
    act(() => result.current.retry(result.current.queue[0].id))
    expect(result.current.queue[0].uncertain).toBeUndefined()
    act(() => {
      sent = result.current.dequeue()
    })
    expect(sent!.draft.displayText).toBe("going")
    unmount()
  })
})

// #970 返工：重开前这一轮已经回完，快照里没有进行中的用户消息，历史里的
// 用户轮次 id 也换回了 turn-N。新会话的第一条再按历史里第一条用户消息的文字认。
describe("useMessageQueue: a first send whose turn finished before the reopen", () => {
  const KEY = "cowork:message-queue:v1:local:970-done"

  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
  })

  async function quitMidFirstSend(first: boolean): Promise<void> {
    const tab = renderHook(() => useMessageQueue(KEY))
    await settle()
    act(() => {
      tab.result.current.hold(
        draft("sleep 12"),
        null,
        "optimistic-first-1",
        first
      )
    })
    tab.unmount()
  }

  it("drops the restored first message once the history starts with it", async () => {
    await quitMidFirstSend(true)
    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    await settle()
    expect(result.current.queue[0]).toMatchObject({
      uncertain: true,
      firstOfConversation: true,
    })
    act(() => result.current.dropDelivered(new Set(["turn-0"]), "sleep 12"))
    expect(result.current.queue).toEqual([])
    expect(window.localStorage.getItem(KEY)).toBeNull()
    unmount()
  })

  it("keeps it when the first user message says something else", async () => {
    await quitMidFirstSend(true)
    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    await settle()
    act(() => result.current.dropDelivered(new Set(), "something else"))
    expect(texts(result.current.queue)).toEqual(["sleep 12"])
    unmount()
  })

  it("never matches by text a send that was not the conversation's first", async () => {
    await quitMidFirstSend(false)
    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    await settle()
    act(() => result.current.dropDelivered(new Set(), "sleep 12"))
    expect(texts(result.current.queue)).toEqual(["sleep 12"])
    unmount()
  })

  it("stamps a dequeued first send as the conversation's first", async () => {
    const tab = renderHook(() => useMessageQueue(KEY))
    await settle()
    act(() => tab.result.current.enqueue(draft("queued first"), null))
    let sent: ReturnType<typeof tab.result.current.dequeue>
    act(() => {
      sent = tab.result.current.dequeue()
    })
    act(() =>
      tab.result.current.stampInFlight(sent!.id, "optimistic-flush-2", true)
    )
    tab.unmount()
    const { result, unmount } = renderHook(() => useMessageQueue(KEY))
    await settle()
    act(() => result.current.dropDelivered(new Set(), "queued first"))
    expect(result.current.queue).toEqual([])
    unmount()
  })
})

describe("firstUserTurnText", () => {
  it("reads the first user turn's text only from a history loaded from the start", () => {
    const turns = [
      {
        id: "turn-0",
        role: "user" as const,
        blocks: [{ type: "text" as const, text: " sleep 12\n" }],
        timestamp: "",
      },
      {
        id: "turn-1",
        role: "assistant" as const,
        blocks: [{ type: "text" as const, text: "done" }],
        timestamp: "",
      },
    ]
    expect(firstUserTurnText(turns, 0)).toBe("sleep 12")
    expect(firstUserTurnText(turns, undefined)).toBe("sleep 12")
    // 只加载了尾部：第一条不一定是会话的第一条
    expect(firstUserTurnText(turns, 40)).toBeNull()
    expect(firstUserTurnText(turns.slice(1), 0)).toBeNull()
    expect(firstUserTurnText(undefined, 0)).toBeNull()
  })

  it("does not match by text while a user message is still in flight", () => {
    const turns = [
      {
        id: "optimistic-other",
        role: "user" as const,
        blocks: [{ type: "text" as const, text: "sleep 12" }],
        timestamp: "",
      },
    ]
    // 智能体还在回：只按发送的 id 认，不按文字认
    expect(firstUserTurnText(turns, 0, "optimistic-other")).toBeNull()
    expect(firstUserTurnText(turns, 0, null)).toBe("sleep 12")
  })
})

describe("deliveredClientMessageIds", () => {
  it("collects the snapshot's pending id and the user turns' ids", () => {
    const ids = deliveredClientMessageIds("optimistic-a", [
      { id: "optimistic-b", role: "user", blocks: [], timestamp: "" },
      { id: "turn-2", role: "assistant", blocks: [], timestamp: "" },
    ])
    expect([...ids].sort()).toEqual(["optimistic-a", "optimistic-b"])
    expect(deliveredClientMessageIds(null, undefined).size).toBe(0)
  })
})

// #1042 返工：挂着的草稿被「新建会话」复用、领回了关掉的草稿寄存的消息时，
// 排队区要当场显示出来，之后改队列也不能把领回的那条覆盖掉。
describe("useMessageQueue: a queue handed over while mounted (#1042)", () => {
  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
  })

  it("shows what moveStoredDraftQueue lands on its key, and keeps it stored", async () => {
    const LIVE = draftMessageQueueStorageKey("tab-live")
    const { result, unmount } = renderHook(() => useMessageQueue(LIVE))
    await settle()
    act(() => result.current.enqueue(draft("D"), null))
    window.localStorage.setItem(
      draftMessageQueueStorageKey("parked-x"),
      JSON.stringify([
        { id: "x1", draft: draft("X"), modeId: null, failure: "send" },
      ])
    )
    act(() => moveStoredDraftQueue("parked-x", "tab-live"))
    expect(texts(result.current.queue)).toEqual(["X", "D"])
    expect(result.current.queue[0].failed).toBe(true)
    act(() => result.current.enqueue(draft("E"), null))
    expect(window.localStorage.getItem(LIVE)).toContain('"displayText":"X"')
    unmount()
  })

  // #1191 返工：挂着的草稿翻成聊天草稿、排队区的消息被搬去寄存时，这边要
  // 当场放下，之后改队列也不能把搬走的那条写回来。
  it("drops what moveStoredDraftQueue takes away from its key, and does not write it back", async () => {
    const LIVE = draftMessageQueueStorageKey("tab-live")
    window.localStorage.setItem(
      LIVE,
      JSON.stringify([
        { id: "x1", draft: draft("X"), modeId: null, failure: "send" },
      ])
    )
    const { result, unmount } = renderHook(() => useMessageQueue(LIVE))
    await settle()
    expect(texts(result.current.queue)).toEqual(["X"])
    act(() => moveStoredDraftQueue("tab-live", "parked-y"))
    expect(texts(result.current.queue)).toEqual([])
    act(() => result.current.enqueue(draft("E"), null))
    expect(window.localStorage.getItem(LIVE)).not.toContain('"displayText":"X"')
    expect(
      window.localStorage.getItem(draftMessageQueueStorageKey("parked-y"))
    ).toContain('"displayText":"X"')
    unmount()
  })

  // #1191 第 3 次返工：存储存不下（这里模拟存储满）的消息只在内存里，
  // 标签那边也要知道这个草稿的排队区不是空的。卸载后不再算。
  it("reports what it holds in memory even when storage cannot take it", async () => {
    const LIVE = draftMessageQueueStorageKey("tab-mem")
    const { result, unmount } = renderHook(() => useMessageQueue(LIVE))
    await settle()
    const setItem = Storage.prototype.setItem
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key === LIVE) throw new DOMException("full", "QuotaExceededError")
      setItem.call(this, key, value)
    }
    try {
      act(() => result.current.enqueue(draft("M"), null))
    } finally {
      Storage.prototype.setItem = setItem
    }
    expect(window.localStorage.getItem(LIVE)).toBeNull()
    expect(draftQueueHoldsMessages("tab-mem")).toBe(true)
    expect(draftQueueFullyStored("tab-mem")).toBe(false)
    unmount()
    expect(draftQueueHoldsMessages("tab-mem")).toBe(false)
  })

  // #1191 第 4 次返工：改过的消息存不进去时，存储里还是同一个 id 的旧版本，
  // 只比 id 会当成都存好了，Ctrl+T 就寄存旧版本、放下内存里的新版本。
  it("does not count an edit that storage could not take as stored", async () => {
    const LIVE = draftMessageQueueStorageKey("tab-edit")
    const { result, unmount } = renderHook(() => useMessageQueue(LIVE))
    await settle()
    act(() => result.current.enqueue(draft("old"), null))
    expect(window.localStorage.getItem(LIVE)).toContain('"displayText":"old"')
    expect(draftQueueFullyStored("tab-edit")).toBe(true)
    const id = result.current.queue[0].id
    const setItem = Storage.prototype.setItem
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key === LIVE) throw new DOMException("full", "QuotaExceededError")
      setItem.call(this, key, value)
    }
    try {
      act(() => result.current.updateItem(id, draft("new")))
    } finally {
      Storage.prototype.setItem = setItem
    }
    expect(window.localStorage.getItem(LIVE)).toContain('"displayText":"old"')
    expect(texts(result.current.queue)).toEqual(["new"])
    expect(draftQueueFullyStored("tab-edit")).toBe(false)
    unmount()
  })
})

describe("conversationConfirmedEmpty（#2823）", () => {
  const userTurn = {
    id: "turn-0",
    role: "user",
    blocks: [{ type: "text", text: "跑一个长任务" }],
    timestamp: "2026-12-16T00:00:00Z",
  } as MessageTurn
  const empty = {
    turns: [] as MessageTurn[],
    turns_offset: 0,
    summary: { external_id: null as string | null },
  }

  it("详情读到了、没有用户轮次、没有进行中的消息才算空", () => {
    expect(conversationConfirmedEmpty(empty, null)).toBe(true)
    expect(
      conversationConfirmedEmpty({ ...empty, turns_offset: undefined }, null)
    ).toBe(true)
  })

  it("#3103：刷新后页面自己连上、绑上了智能体会话，但没有用户轮次的还算空", () => {
    // 新会话第一句没发出去就刷新，页面回来先连上智能体（Claude Code 一连上
    // 就建会话、写上 external_id），再读详情：这句确定没发出去
    const bound = { ...empty, summary: { external_id: "session-1" } }
    expect(conversationConfirmedEmpty(bound, null)).toBe(true)
    const boundNoInFlight = { ...bound, in_flight_user_turn_id: null }
    expect(conversationConfirmedEmpty(boundNoInFlight, null)).toBe(true)
  })

  it("拿不准的都不算空", () => {
    expect(conversationConfirmedEmpty(null, null)).toBe(false)
    expect(conversationConfirmedEmpty(undefined, null)).toBe(false)
    expect(conversationConfirmedEmpty(empty, "optimistic-1")).toBe(false)
    // 后端认出了进行中的用户轮次
    expect(
      conversationConfirmedEmpty(
        { ...empty, in_flight_user_turn_id: "client-1" },
        null
      )
    ).toBe(false)
    expect(
      conversationConfirmedEmpty({ ...empty, turns_offset: 3 }, null)
    ).toBe(false)
    expect(
      conversationConfirmedEmpty({ ...empty, turns: [userTurn] }, null)
    ).toBe(false)
  })
})
