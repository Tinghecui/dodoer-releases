import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook } from "@testing-library/react"
import type {
  MessageQueueChange,
  PromptDraft,
  ServerQueuedMessage,
} from "@/lib/types"

// 编辑中的排队消息留在服务端：刷新、关标签、换设备、直接去改另一条都不丢。
// 服务端换成假的，规矩和 `commands/message_queue.rs` 的一样。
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
  beginMessageQueueEdit: vi.fn(),
  finishMessageQueueEdit: vi.fn(),
}))

import {
  beginMessageQueueEdit,
  deleteMessageQueueItem,
  enqueueMessageQueueItem,
  finishMessageQueueEdit,
  listMessageQueue,
  reorderMessageQueue,
  retryMessageQueueItem,
} from "@/lib/api"
import { useMessageQueue } from "./use-message-queue"
import {
  attachQueueEditComposer,
  closeQueueEdit,
  EDITED_ELSEWHERE_MESSAGE,
  landQueueEdit,
  readQueueEdit,
} from "@/lib/cowork/queue-edit"

const CONV = 42

function draft(text: string): PromptDraft {
  return { blocks: [{ type: "text", text }], displayText: text }
}

/** 假服务端：一个会话的队列。 */
let rows: ServerQueuedMessage[] = []
let sent: string[] = []
/** 正在改的（条目 id → 编辑者）。 */
let editors: Map<string, Set<string>> = new Map()

const textOf = (row: ServerQueuedMessage) =>
  row.blocks[0]?.type === "text" ? row.blocks[0].text : ""
const isHeld = (row: ServerQueuedMessage) =>
  row.failureKind?.startsWith("editing") === true

function row(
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
    createdAt: "2026-12-27T00:00:00Z",
    updatedAt: "2026-12-27T00:00:00Z",
    ...extra,
  }
}

function announce() {
  for (const handler of [...handlers])
    handler({ conversationId: CONV, items: rows.map((r) => ({ ...r })) })
}

function patch(id: string, change: Partial<ServerQueuedMessage>) {
  rows = rows.map((r) => (r.id === id ? { ...r, ...change } : r))
}

const QUEUED = {
  status: "queued",
  failureKind: null,
  failureMessage: null,
} as const

/** 这一轮结束：发队首，队首失败（含停着）就不发。 */
function turnEnds() {
  act(() => {
    const [head, ...rest] = rows
    if (head?.status !== "queued") return
    sent.push(textOf(head))
    rows = rest
    announce()
  })
}

function startServer() {
  vi.mocked(listMessageQueue).mockImplementation(async () =>
    rows.map((r) => ({ ...r }))
  )
  vi.mocked(enqueueMessageQueueItem).mockImplementation(async (params) => {
    const text = params.blocks[0]?.type === "text" ? params.blocks[0].text : ""
    const saved = row(params.id, text, {
      modeId: params.modeId,
      ...(params.failure
        ? {
            status: "failed" as const,
            failureKind: params.failure.kind,
            failureMessage: params.failure.message,
          }
        : {}),
    })
    rows = params.placement === "head" ? [saved, ...rows] : [...rows, saved]
    announce()
    return saved
  })
  vi.mocked(deleteMessageQueueItem).mockImplementation(async (id) => {
    if (!rows.some((r) => r.id === id)) return false
    rows = rows.filter((r) => r.id !== id)
    announce()
    return true
  })
  vi.mocked(reorderMessageQueue).mockImplementation(async (_conv, ids) => {
    rows = ids.flatMap((id) => rows.filter((r) => r.id === id))
    announce()
    return rows
  })
  vi.mocked(retryMessageQueueItem).mockImplementation(async (id) => {
    if (rows.find((r) => r.id === id)?.status !== "failed") return false
    patch(id, QUEUED)
    editors.delete(id)
    announce()
    return true
  })
  vi.mocked(beginMessageQueueEdit).mockImplementation(async (params) => {
    const { id, editor, renew } = params
    const found = rows.find((r) => r.id === id)
    if (!found || (renew && !isHeld(found))) return null
    const wasHeld = isHeld(found)
    const at = editors.get(id) ?? new Set<string>()
    const elsewhere = [...at].some((other) => other !== editor)
    editors.set(id, at.add(editor))
    if (!wasHeld) {
      patch(id, {
        status: "failed",
        failureKind:
          found.status === "failed"
            ? `editing:${found.failureKind}`
            : "editing",
        failureMessage: found.failureMessage ?? "这条还没改完，先不发。",
      })
      announce()
    }
    const item = rows.find((r) => r.id === id)!
    return { item, base: textOf(item), wasHeld, elsewhere }
  })
  vi.mocked(finishMessageQueueEdit).mockImplementation(async (params) => {
    const { id, editor, base, action, blocks } = params
    editors.get(id)?.delete(editor)
    const found = rows.find((r) => r.id === id)
    if (!found) return { applied: false, item: null }
    let applied = textOf(found) === base
    if (action === "leave") applied = true
    else if (applied && action === "save") {
      patch(id, { ...QUEUED, blocks: blocks! })
    } else if (applied) {
      applied = isHeld(found) && !editors.get(id)?.size
      const original = found.failureKind?.split(":")[1]
      if (applied && original) patch(id, { failureKind: original })
      else if (applied) patch(id, QUEUED)
    }
    announce()
    return { applied, item: rows.find((r) => r.id === id)! }
  })
}

const open = (props: { isActive?: boolean } = {}) =>
  renderHook(
    (p: { isActive?: boolean }) =>
      useMessageQueue(null, { serverConversationId: CONV, ...p }),
    { initialProps: props }
  )
type Page = ReturnType<typeof open>

const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))

/** 输入框里的字，和真的输入框一样登记上（`MessageInput` 放好内容以后）。 */
let composer = { text: "" }
let detach: (() => void) | null = null
const warned = vi.fn()

async function edit(page: Page, id: string) {
  detach?.()
  detach = null
  act(() => page.result.current.startEditing(id))
  const shown = page.result.current.queue.find((item) => item.id === id)
  const mine = { text: shown?.draft.displayText ?? "" }
  composer = mine
  detach = attachQueueEditComposer(id, {
    read: () => (mine.text ? draft(mine.text) : null),
    warnElsewhere: warned,
  })
  await settle()
}

/** 刷新、关标签：页面当场没了，组件清理时发的请求一个也到不了服务端。 */
async function reloadPage(page: Page) {
  window.dispatchEvent(new Event("pagehide"))
  const finish = vi.mocked(finishMessageQueueEdit)
  const real = finish.getMockImplementation()
  finish.mockImplementation(() => new Promise(() => {}))
  detach = null
  for (const r of rows) closeQueueEdit(r.id, true)
  page.unmount()
  await settle()
  finish.mockImplementation(real!)
}

const save = (page: Page, id: string, text: string) =>
  act(() => page.result.current.updateItem(id, draft(text)))
const shown = (page: Page) =>
  page.result.current.queue.map((item) => item.draft.displayText)

beforeEach(() => {
  vi.useFakeTimers()
  handlers.clear()
  sessionStorage.clear()
  localStorage.clear()
  rows = [row("a", "A"), row("b", "B")]
  sent = []
  editors = new Map()
  detach = null
  warned.mockReset()
  startServer()
})

afterEach(async () => {
  detach?.()
  // 还开着的页面在这里收掉，它发的请求别落到下一条测试里
  cleanup()
  await settle()
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe("编辑中的排队消息不丢", () => {
  it("改到一半刷新：那条还在、没发出去，后面的等它；接着改就回来", async () => {
    const page = open()
    await settle()
    await edit(page, "a")
    composer.text = "A 改到一半"
    await reloadPage(page)
    turnEnds()
    expect(sent).toEqual([])

    const again = open()
    await settle()
    expect(shown(again)).toEqual(["A", "B"])
    const [head] = again.result.current.queue
    expect(head.heldEdit).toEqual({})
    // 不算失败：不标红，「全部重试」不带上它
    expect(head.failed).toBeUndefined()
    expect(again.result.current.retryAll()).toBe(0)

    await edit(again, "a")
    expect(composer.text).toBe("A 改到一半")
    save(again, "a", "A 改完了")
    await settle()
    turnEnds()
    turnEnds()
    expect(sent).toEqual(["A 改完了", "B"])
    expect(readQueueEdit("a")).toBeNull()
  })

  it("换一台设备：看到停着的那条，照原样发或删掉都行", async () => {
    const page = open()
    await settle()
    await edit(page, "a")
    composer.text = "A 改到一半"
    await reloadPage(page)
    localStorage.clear()

    const other = open()
    await settle()
    expect(other.result.current.queue[0].heldEdit).toEqual({})
    act(() => other.result.current.retry("a"))
    await settle()
    expect(other.result.current.queue[0].heldEdit).toBeUndefined()
    turnEnds()
    expect(sent).toEqual(["A"])
  })

  it("没动过就直接去改另一条：前一条放回原样，照常发", async () => {
    const page = open()
    await settle()
    await edit(page, "a")
    await edit(page, "b")
    expect(rows.map((r) => r.failureKind)).toEqual([null, "editing"])
    turnEnds()
    expect(sent).toEqual(["A"])
    expect(page.result.current.editingItemId).toBe("b")
  })

  it("动过再去改另一条：前一条停着，改到一半的字还在", async () => {
    const page = open()
    await settle()
    await edit(page, "a")
    composer.text = "A 改到一半"
    await edit(page, "b")
    save(page, "b", "B 改完了")
    await settle()
    turnEnds()
    expect(sent).toEqual([])
    expect(shown(page)).toEqual(["A", "B 改完了"])
    expect(page.result.current.queue[0].heldEdit).toEqual({})
    await edit(page, "a")
    expect(composer.text).toBe("A 改到一半")
  })

  it("关掉标签（组件卸掉）：没动过的放回去，动过的停着", async () => {
    const page = open()
    await settle()
    await edit(page, "a")
    detach?.()
    page.unmount()
    await settle()
    expect(rows[0].status).toBe("queued")

    const again = open()
    await settle()
    await edit(again, "a")
    composer.text = "A 改到一半"
    detach?.()
    again.unmount()
    await settle()
    expect(isHeld(rows[0])).toBe(true)
    expect(editors.get("a")?.size).toBe(0)
    expect(readQueueEdit("a")?.draft.displayText).toBe("A 改到一半")
  })

  it("取消：回到点开之前的样子", async () => {
    rows = [
      row("a", "A", {
        status: "failed",
        failureKind: "auth",
        failureMessage: "请先登录",
      }),
    ]
    const page = open()
    await settle()
    await edit(page, "a")
    composer.text = "A 改到一半"
    act(() => page.result.current.cancelEditing())
    await settle()
    expect(page.result.current.editingItemId).toBeNull()
    expect(page.result.current.queue[0]).toMatchObject({
      failed: true,
      failure: "auth",
    })
    expect(readQueueEdit("a")).toBeNull()
  })

  it("点开时就停着的，取消后还停着，上次改到一半的字也还在", async () => {
    const page = open()
    await settle()
    await edit(page, "a")
    composer.text = "A 改到一半"
    await reloadPage(page)
    const again = open()
    await settle()
    await edit(again, "a")
    composer.text = "A 又改了几个字"
    await settle(1000)
    act(() => again.result.current.cancelEditing())
    await settle()
    expect(isHeld(rows[0])).toBe(true)
    expect(again.result.current.queue[0].heldEdit).toEqual({})
    expect(readQueueEdit("a")?.draft.displayText).toBe("A 改到一半")
  })

  it("取消后马上又点编辑：还能改", async () => {
    const page = open()
    await settle()
    await edit(page, "a")
    act(() => page.result.current.cancelEditing())
    await edit(page, "a")
    expect(page.result.current.editingItemId).toBe("a")
    save(page, "a", "A 改完了")
    await settle()
    expect(rows.map(textOf)).toEqual(["A 改完了", "B"])
    expect(rows[0].status).toBe("queued")
  })

  it("停着的放多久都不发、不交还；照原样发以后，改到一半的字就不要了", async () => {
    const page = open()
    await settle()
    await edit(page, "a")
    composer.text = "A 改到一半"
    await reloadPage(page)
    const again = open()
    await settle()
    await settle(600_000)
    turnEnds()
    expect(sent).toEqual([])
    expect(shown(again)).toEqual(["A", "B"])
    expect(readQueueEdit("a")?.draft.displayText).toBe("A 改到一半")

    act(() => again.result.current.retry("a"))
    await settle()
    turnEnds()
    await settle(600_000)
    expect(sent).toEqual(["A"])
    expect(shown(again)).toEqual(["B"])
    expect(readQueueEdit("a")).toBeNull()
  })

  it("一时读不到输入框：不当成删光了，存着的字不动", async () => {
    const page = open()
    await settle()
    await edit(page, "a")
    let text: PromptDraft | undefined = draft("A 改到一半")
    detach = attachQueueEditComposer("a", {
      read: () => text,
      warnElsewhere: warned,
    })
    expect(landQueueEdit("a")).toBe(true)
    text = undefined
    expect(landQueueEdit("a")).toBe(true)
    expect(readQueueEdit("a")?.draft.displayText).toBe("A 改到一半")
  })

  it("删掉停着的那条：改到一半的字也不留", async () => {
    const page = open()
    await settle()
    await edit(page, "a")
    composer.text = "A 改到一半"
    await edit(page, "b")
    act(() => page.result.current.remove("a"))
    await settle(200_000)
    expect(rows.map((r) => r.id)).toEqual(["b"])
    expect(readQueueEdit("a")).toBeNull()
    expect(shown(page)).toEqual(["B"])
  })

  it("改着的时候拖动排序：位置照样算数", async () => {
    const page = open()
    await settle()
    await edit(page, "a")
    const [a, b] = page.result.current.queue
    act(() => page.result.current.reorder([b, a]))
    await settle()
    expect(rows.map((r) => r.id)).toEqual(["b", "a"])
  })
})

describe("两边同时改", () => {
  it("后点开的提示别处也在改；自己刷新不算别处", async () => {
    const page = open()
    await settle()
    await edit(page, "a")
    composer.text = "A 改到一半"
    await reloadPage(page)
    const again = open()
    await settle()
    await edit(again, "a")
    expect(warned).not.toHaveBeenCalled()

    editors.get("a")?.add("phone")
    act(() => again.result.current.cancelEditing())
    await settle()
    await edit(again, "a")
    expect(warned).toHaveBeenCalledTimes(1)
  })

  it("别处先保存了：这里的不覆盖、不发出，留成一条能再发或删掉的", async () => {
    const page = open()
    await settle()
    await edit(page, "a")
    composer.text = "这里改的"
    act(() => {
      patch("a", { ...QUEUED, blocks: draft("别处改的").blocks })
      announce()
    })
    save(page, "a", "这里改的")
    await settle()
    expect(rows.map(textOf)).toEqual(["别处改的", "B"])
    expect(shown(page)).toEqual(["这里改的", "别处改的", "B"])
    expect(page.result.current.queue[0]).toMatchObject({
      failed: true,
      failureMessage: EDITED_ELSEWHERE_MESSAGE,
      // 原来那条照常走，会话不为这份副本标「本轮未完成」
      uncertain: true,
    })
    turnEnds()
    expect(sent).toEqual(["别处改的"])
  })

  it("上次改到一半，期间那条在别处改过：接着改再保存，也不覆盖", async () => {
    const page = open()
    await settle()
    await edit(page, "a")
    composer.text = "A 改到一半"
    await reloadPage(page)
    patch("a", { ...QUEUED, blocks: draft("别处改的").blocks })
    const again = open()
    await settle()
    await edit(again, "a")
    expect(composer.text).toBe("A 改到一半")
    save(again, "a", "A 改完了")
    await settle()
    expect(rows.map(textOf)).toEqual(["别处改的", "B"])
    expect(shown(again)).toEqual(["A 改完了", "别处改的", "B"])
  })

  it("改着的时候那条在别处发走了：接着改，保存留成一条副本", async () => {
    const page = open()
    await settle()
    await edit(page, "a")
    act(() => {
      patch("a", QUEUED)
      announce()
    })
    turnEnds()
    expect(page.result.current.editingItemId).toBe("a")
    expect(shown(page)).toEqual(["A", "B"])
    save(page, "a", "这里改的")
    await settle()
    expect(shown(page)).toEqual(["这里改的", "B"])
    expect(sent).toEqual(["A"])
  })

  it("存着改到一半的字，那条却在别处照原样发了：过一会儿交还给用户", async () => {
    const page = open()
    await settle()
    await edit(page, "a")
    composer.text = "A 改到一半"
    await reloadPage(page)
    act(() => patch("a", QUEUED))
    turnEnds()
    const again = open()
    await settle()
    await settle(10_000)
    // 别的标签页可能正改着，先不动
    expect(shown(again)).toEqual(["B"])
    await settle(120_000)
    expect(shown(again)).toEqual(["A 改到一半", "B"])
    expect(readQueueEdit("a")).toBeNull()
  })

  it("点编辑时已经在发了：退出编辑", async () => {
    const page = open()
    await settle()
    rows = [rows[1]]
    await edit(page, "a")
    expect(page.result.current.editingItemId).toBeNull()
    expect(shown(page)).toEqual(["B"])
    expect(enqueueMessageQueueItem).not.toHaveBeenCalled()
  })
})

describe("保存没存上", () => {
  it("那条还停着，改过的字留着、写上原因；接着改再存就好", async () => {
    const page = open()
    await settle()
    await edit(page, "a")
    composer.text = "A 改完了"
    vi.mocked(finishMessageQueueEdit).mockRejectedValueOnce(
      new Error("网络断了")
    )
    save(page, "a", "A 改完了")
    await settle()
    expect(page.result.current.queue[0].heldEdit).toEqual({
      error: "网络断了",
    })
    turnEnds()
    expect(sent).toEqual([])
    await edit(page, "a")
    expect(composer.text).toBe("A 改完了")
    save(page, "a", "A 改完了")
    await settle()
    turnEnds()
    expect(sent).toEqual(["A 改完了"])
  })
})

describe("还在不在改", () => {
  const renewals = () =>
    vi.mocked(beginMessageQueueEdit).mock.calls.filter(([p]) => p.renew).length
  const move = () => act(() => void window.dispatchEvent(new Event("keydown")))

  it("有动静才报，最多半分钟一次；没动静、切到别的会话都不报", async () => {
    const page = open({ isActive: true })
    await settle()
    await edit(page, "a")
    await settle(60_000)
    expect(renewals()).toBe(0)
    move()
    move()
    await settle(10_000)
    move()
    expect(renewals()).toBe(1)
    await settle(30_000)
    move()
    await settle()
    expect(renewals()).toBe(2)

    page.rerender({ isActive: false })
    await settle(60_000)
    move()
    await settle()
    expect(renewals()).toBe(2)
    page.rerender({ isActive: true })
    move()
    await settle()
    expect(renewals()).toBe(3)

    act(() => page.result.current.cancelEditing())
    await settle(60_000)
    move()
    await settle()
    expect(renewals()).toBe(3)
  })
})

describe("旧服务端没有这两个接口", () => {
  beforeEach(() => {
    vi.mocked(beginMessageQueueEdit).mockRejectedValue({
      code: "not_implemented",
      message: "501",
    })
  })

  it("照原来的做法撤回、保存时放回；直接去改另一条，前一条不再丢", async () => {
    const page = open()
    await settle()
    await edit(page, "a")
    expect(rows.map((r) => r.id)).toEqual(["b"])
    expect(shown(page)).toEqual(["A", "B"])
    await edit(page, "b")
    expect(rows.map(textOf)).toEqual(["A"])
    save(page, "b", "B 改完了")
    await settle()
    expect(rows.map(textOf)).toEqual(["A", "B 改完了"])
    expect(finishMessageQueueEdit).not.toHaveBeenCalled()
  })
})
