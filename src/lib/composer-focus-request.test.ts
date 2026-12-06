import { afterEach, describe, expect, it, vi } from "vitest"
import {
  COMPOSER_FOCUS_REQUEST_TTL_MS,
  requestComposerFocus,
  resetComposerFocusRequestForTests,
  subscribeComposerFocusRequest,
  takeComposerFocusRequest,
} from "./composer-focus-request"

describe("composer focus request (#2451)", () => {
  afterEach(() => {
    vi.useRealTimers()
    resetComposerFocusRequestForTests()
  })

  it("is taken once, and only by its own tab", () => {
    requestComposerFocus("tab-a")
    expect(takeComposerFocusRequest("tab-b")).toBe(false)
    expect(takeComposerFocusRequest("tab-a")).toBe(true)
    expect(takeComposerFocusRequest("tab-a")).toBe(false)
  })

  it("expires when nobody takes it in time", () => {
    vi.useFakeTimers()
    requestComposerFocus("tab-a")
    vi.advanceTimersByTime(COMPOSER_FOCUS_REQUEST_TTL_MS + 1)
    expect(takeComposerFocusRequest("tab-a")).toBe(false)
  })

  it("tells mounted composers about a new request", () => {
    const seen: string[] = []
    const stop = subscribeComposerFocusRequest((id) => seen.push(id))
    requestComposerFocus("tab-a")
    stop()
    requestComposerFocus("tab-b")
    expect(seen).toEqual(["tab-a"])
  })
})
