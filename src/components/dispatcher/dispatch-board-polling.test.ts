import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type {
  ConversationChange,
  DbConversationSummary,
  DispatchBoard,
} from "@/lib/types"

import {
  KICK_DELAY_MS,
  POLL_MS,
  RETRY_MS,
  startBoardPolling,
  type BoardPolling,
} from "./dispatch-board-polling"

const mocks = vi.hoisted(() => ({
  listDispatchBoard: vi.fn(),
  reconnect: null as (() => void) | null,
  offReconnect: vi.fn(),
  change: null as ((change: ConversationChange) => void) | null,
  offChange: vi.fn(),
}))
vi.mock("@/lib/api", () => ({ listDispatchBoard: mocks.listDispatchBoard }))
vi.mock("@/lib/platform", () => ({
  onTransportReconnect: (callback: () => void) => {
    mocks.reconnect = callback
    return mocks.offReconnect
  },
  subscribe: async (
    _event: string,
    handler: (change: ConversationChange) => void
  ) => {
    mocks.change = handler
    return mocks.offChange
  },
}))

const BOARD: DispatchBoard = {
  now: "2026-12-27T10:00:00Z",
  tag_id: 7,
  sessions: [],
}

let visibility: DocumentVisibilityState = "visible"
let polling: BoardPolling | null = null
let moving = true
let ids = [1, 2]
const onBoard = vi.fn()

const reads = () => mocks.listDispatchBoard.mock.calls.length
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)

function setVisibility(next: DocumentVisibilityState) {
  visibility = next
  document.dispatchEvent(new Event("visibilitychange"))
}

function start(
  named: (tagId: number | null) => number[] = () => ids
): BoardPolling {
  polling = startBoardPolling({
    ids: named,
    moving: () => moving,
    isListed: (id) => id < 100,
    onBoard,
  })
  return polling
}

beforeEach(() => {
  vi.useFakeTimers()
  visibility = "visible"
  moving = true
  ids = [1, 2]
  vi.spyOn(document, "visibilityState", "get").mockImplementation(
    () => visibility
  )
  mocks.listDispatchBoard.mockReset().mockResolvedValue(BOARD)
  mocks.offReconnect.mockReset()
  mocks.offChange.mockReset()
  mocks.change = null
  onBoard.mockReset()
})

afterEach(() => {
  polling?.stop()
  polling = null
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe("startBoardPolling", () => {
  it("reads soon after a change, then every few seconds while something moves", async () => {
    start().kick()
    expect(reads()).toBe(0)
    await wait(KICK_DELAY_MS)
    expect(reads()).toBe(1)
    expect(mocks.listDispatchBoard).toHaveBeenCalledWith([1, 2])
    expect(onBoard).toHaveBeenCalledWith(BOARD)

    ids = [2, 3]
    await wait(POLL_MS)
    expect(reads()).toBe(2)
    expect(mocks.listDispatchBoard).toHaveBeenLastCalledWith([2, 3])
  })

  it("shows nothing before it has read the ones to name", async () => {
    const named = { ...BOARD, now: "2026-12-27T10:00:01Z" }
    mocks.listDispatchBoard.mockImplementation(async (asked: number[]) =>
      asked.length > 0 ? named : BOARD
    )
    start((tagId) => (tagId === BOARD.tag_id ? ids : [])).kick()
    await wait(KICK_DELAY_MS)
    // 第一次才知道「调度」标签是哪个，马上点上名再读；先给出去的话，出错的会闪成别的样子。
    expect(mocks.listDispatchBoard.mock.calls).toEqual([[[]], [[1, 2]]])
    expect(onBoard.mock.calls).toEqual([[named]])
    await wait(POLL_MS)
    expect(reads()).toBe(3)
  })

  it("reads once when nothing was handed out yet", async () => {
    const empty = { ...BOARD, tag_id: null }
    mocks.listDispatchBoard.mockResolvedValue(empty)
    moving = false
    start((tagId) => (tagId == null ? [] : ids)).kick()
    await wait(KICK_DELAY_MS)
    expect(reads()).toBe(1)
    expect(onBoard).toHaveBeenCalledWith(empty)
  })

  it("asks at most 20 times a minute, so three windows stay far below the limit", async () => {
    start().kick()
    await wait(KICK_DELAY_MS)
    const before = reads()
    await wait(60_000)
    expect(reads() - before).toBeLessThanOrEqual(20)
  })

  it("stops by itself soon after nothing moves any more", async () => {
    moving = false
    start().kick()
    await wait(KICK_DELAY_MS + POLL_MS * 2)
    // 变化后的 4 秒里接着读：结果比状态晚一点写进库。
    expect(reads()).toBe(3)
    await wait(10 * 60_000)
    expect(reads()).toBe(3)
  })

  it("takes a burst of changes as one read, and spaces bursts apart", async () => {
    const current = start()
    for (let i = 0; i < 10; i++) current.kick()
    await wait(KICK_DELAY_MS)
    expect(reads()).toBe(1)
    current.kick()
    await wait(KICK_DELAY_MS)
    expect(reads()).toBe(1)
    await wait(1_000)
    expect(reads()).toBe(2)
  })

  it("reads again when something changed while a read was under way", async () => {
    let answer: (board: DispatchBoard) => void = () => {}
    mocks.listDispatchBoard.mockReturnValueOnce(
      new Promise<DispatchBoard>((resolve) => {
        answer = resolve
      })
    )
    const current = start()
    current.kick()
    await wait(KICK_DELAY_MS)
    current.kick()
    await wait(2_000)
    // 一次没回来之前不再发一次。
    expect(reads()).toBe(1)
    answer(BOARD)
    await wait(KICK_DELAY_MS)
    expect(reads()).toBe(2)
  })

  it("does not read while the page is hidden, and catches up when it is back", async () => {
    start().kick()
    await wait(KICK_DELAY_MS)
    setVisibility("hidden")
    await wait(10 * 60_000)
    expect(reads()).toBe(1)
    setVisibility("visible")
    await wait(KICK_DELAY_MS)
    expect(reads()).toBe(2)
  })

  it("backs off while reads fail, reports nothing, and recovers", async () => {
    mocks.listDispatchBoard.mockRejectedValue(new Error("429"))
    start().kick()
    await wait(KICK_DELAY_MS)
    expect(reads()).toBe(1)
    let expected = 1
    for (const delay of [...RETRY_MS, RETRY_MS[RETRY_MS.length - 1]]) {
      await wait(delay - 1)
      expect(reads()).toBe(expected)
      await wait(1)
      expected += 1
      expect(reads()).toBe(expected)
    }
    expect(onBoard).not.toHaveBeenCalled()

    mocks.listDispatchBoard.mockResolvedValue(BOARD)
    await wait(RETRY_MS[RETRY_MS.length - 1])
    expect(onBoard).toHaveBeenCalledTimes(1)
    await wait(POLL_MS)
    expect(onBoard).toHaveBeenCalledTimes(2)
  })

  it("reads again after a reconnect", async () => {
    moving = false
    start().kick()
    await wait(60_000)
    const before = reads()
    mocks.reconnect?.()
    await wait(KICK_DELAY_MS)
    expect(reads()).toBe(before + 1)
  })

  it("reads again when a session outside the list changes: a sub-session", async () => {
    moving = false
    start().kick()
    await wait(60_000)
    const quiet = reads()
    const child = { id: 200, parent_id: 1 } as DbConversationSummary
    for (const change of [
      { kind: "status", id: 200, status: "in_progress" },
      { kind: "upsert", summary: child },
      { kind: "deleted", id: 200 },
    ] as const) {
      const before = reads()
      mocks.change?.(change)
      await wait(KICK_DELAY_MS)
      expect(reads(), change.kind).toBe(before + 1)
      await wait(60_000)
    }
    expect(reads()).toBeGreaterThan(quiet)
  })

  it("leaves a listed session's change to the list", async () => {
    moving = false
    start().kick()
    await wait(60_000)
    const quiet = reads()
    const listed = { id: 2, parent_id: null } as DbConversationSummary
    mocks.change?.({ kind: "status", id: 2, status: "in_progress" })
    mocks.change?.({ kind: "upsert", summary: listed })
    await wait(60_000)
    expect(reads()).toBe(quiet)
  })

  it("does nothing any more once stopped, even with a read under way", async () => {
    let answer: (board: DispatchBoard) => void = () => {}
    mocks.listDispatchBoard.mockReturnValueOnce(
      new Promise<DispatchBoard>((resolve) => {
        answer = resolve
      })
    )
    const current = start()
    current.kick()
    await wait(KICK_DELAY_MS)
    current.stop()
    answer(BOARD)
    current.kick()
    setVisibility("visible")
    mocks.change?.({ kind: "status", id: 200, status: "in_progress" })
    await wait(60_000)
    expect(reads()).toBe(1)
    expect(onBoard).not.toHaveBeenCalled()
    expect(mocks.offReconnect).toHaveBeenCalledTimes(1)
    expect(mocks.offChange).toHaveBeenCalledTimes(1)
  })
})
