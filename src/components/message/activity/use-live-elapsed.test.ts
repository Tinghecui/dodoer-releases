import { renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useLiveElapsed } from "./use-live-elapsed"

// #3245：中途打开会话（另一台设备、刷新）时，命令卡的计时要从命令真正开始时
// 算，不是从这一页第一次看到它算。
describe("useLiveElapsed", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-22T10:00:00Z"))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("counts from the known start when the step began before this page saw it", () => {
    const start = Date.now() - 30_000
    const { result } = renderHook(() =>
      useLiveElapsed("tool:known-start", true, start)
    )
    expect(result.current).toBe(30_000)
  })

  it("prefers the known start over the moment this page first saw the step", () => {
    const { result, rerender } = renderHook(
      ({ start }: { start?: number }) =>
        useLiveElapsed("tool:seen-first", true, start),
      { initialProps: {} as { start?: number } }
    )
    rerender({ start: Date.now() - 45_000 })
    expect(result.current).toBe(45_000)
  })

  it("without a known start counts from when this page first saw the step", () => {
    const { result, rerender } = renderHook(() =>
      useLiveElapsed("tool:no-start", true)
    )
    vi.advanceTimersByTime(3_000)
    rerender()
    expect(result.current).toBe(3_000)
  })

  it("is null while the step is not running", () => {
    const { result } = renderHook(() =>
      useLiveElapsed("tool:idle", false, Date.now() - 30_000)
    )
    expect(result.current).toBeNull()
  })
})
