import { afterEach, describe, expect, it, vi } from "vitest"
import {
  TERMINAL_FOCUS_INTENT_TTL_MS,
  markTerminalFocusIntent,
  resetTerminalFocusIntentForTests,
  subscribeTerminalFocusIntent,
  takeTerminalFocusIntent,
} from "./terminal-focus-intent"

describe("terminal focus intent（#2451）", () => {
  afterEach(() => {
    vi.useRealTimers()
    resetTerminalFocusIntentForTests()
  })

  it("只给点选的那个终端，只用一次", () => {
    markTerminalFocusIntent("terminal-a")
    expect(takeTerminalFocusIntent("terminal-b")).toBe(false)
    expect(takeTerminalFocusIntent("terminal-a")).toBe(true)
    expect(takeTerminalFocusIntent("terminal-a")).toBe(false)
  })

  it("过了一会儿没变成当前就作废", () => {
    vi.useFakeTimers()
    markTerminalFocusIntent("terminal-a")
    vi.advanceTimersByTime(TERMINAL_FOCUS_INTENT_TTL_MS + 1)
    expect(takeTerminalFocusIntent("terminal-a")).toBe(false)
  })

  it("落到空（关掉最后一个）时清掉旧的", () => {
    markTerminalFocusIntent("terminal-a")
    markTerminalFocusIntent(null)
    expect(takeTerminalFocusIntent("terminal-a")).toBe(false)
  })

  it("记下时通知订阅的终端，取消订阅后不再通知（#2657）", () => {
    const seen: string[] = []
    const stop = subscribeTerminalFocusIntent((id) => seen.push(id))
    markTerminalFocusIntent("terminal-a")
    markTerminalFocusIntent(null)
    stop()
    markTerminalFocusIntent("terminal-b")
    expect(seen).toEqual(["terminal-a"])
  })
})
