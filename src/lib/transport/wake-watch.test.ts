import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { WakeWatcher, runningWakeWatcherCount } from "./wake-watch"

let visibility: DocumentVisibilityState

beforeEach(() => {
  vi.useFakeTimers()
  visibility = "visible"
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  })
})

afterEach(() => {
  delete (document as { visibilityState?: unknown }).visibilityState
  vi.clearAllTimers()
  vi.useRealTimers()
})

function setVisibility(next: DocumentVisibilityState) {
  visibility = next
  document.dispatchEvent(new Event("visibilitychange"))
}

describe("WakeWatcher", () => {
  it("does nothing until started", () => {
    const onWake = vi.fn()
    const watcher = new WakeWatcher(onWake)
    setVisibility("hidden")
    vi.setSystemTime(Date.now() + 10 * 60_000)
    setVisibility("visible")
    expect(onWake).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    watcher.destroy()
  })

  it("reports how long the page was hidden", () => {
    const onWake = vi.fn()
    const watcher = new WakeWatcher(onWake)
    watcher.start()
    setVisibility("hidden")
    vi.setSystemTime(Date.now() + 3 * 60_000)
    setVisibility("visible")
    expect(onWake).toHaveBeenCalledWith("visible", 3 * 60_000)
    watcher.destroy()
  })

  // 后台标签页的计时器会被浏览器压慢，不能当成睡过；回前台时再判。
  it("ignores slow ticks while hidden and decides on return instead", async () => {
    const onWake = vi.fn()
    const watcher = new WakeWatcher(onWake)
    watcher.start()
    setVisibility("hidden")
    vi.setSystemTime(Date.now() + 10 * 60_000)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(onWake).not.toHaveBeenCalled()
    setVisibility("visible")
    expect(onWake).toHaveBeenCalledTimes(1)
    expect(onWake.mock.calls[0][0]).toBe("visible")
    watcher.destroy()
  })

  it("counts only running timers and releases them on destroy", () => {
    const before = runningWakeWatcherCount()
    const watcher = new WakeWatcher(vi.fn())
    watcher.start()
    watcher.start()
    expect(runningWakeWatcherCount()).toBe(before + 1)
    watcher.destroy()
    watcher.destroy()
    expect(runningWakeWatcherCount()).toBe(before)
    expect(vi.getTimerCount()).toBe(0)
  })
})
