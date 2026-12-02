import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it } from "vitest"

import {
  TOUCH_ENTER_KEY_STORAGE_KEY,
  writeTouchEnterKey,
} from "@/lib/keyboard-shortcuts"

import { useTouchEnterKey } from "./use-touch-enter-key"

describe("useTouchEnterKey", () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it("starts at send when nothing is stored", () => {
    const { result } = renderHook(() => useTouchEnterKey())
    expect(result.current.touchEnterKey).toBe("send")
  })

  it("reads what this device stored", () => {
    localStorage.setItem(TOUCH_ENTER_KEY_STORAGE_KEY, "newline")
    const { result } = renderHook(() => useTouchEnterKey())
    expect(result.current.touchEnterKey).toBe("newline")
  })

  it("writes the choice and every open user follows at once", () => {
    const settings = renderHook(() => useTouchEnterKey())
    const composer = renderHook(() => useTouchEnterKey())
    act(() => settings.result.current.setTouchEnterKey("newline"))
    expect(localStorage.getItem(TOUCH_ENTER_KEY_STORAGE_KEY)).toBe("newline")
    expect(settings.result.current.touchEnterKey).toBe("newline")
    expect(composer.result.current.touchEnterKey).toBe("newline")
  })

  it("follows a change written elsewhere (another tab)", () => {
    const { result } = renderHook(() => useTouchEnterKey())
    act(() => {
      localStorage.setItem(TOUCH_ENTER_KEY_STORAGE_KEY, "newline")
      window.dispatchEvent(
        new StorageEvent("storage", { key: TOUCH_ENTER_KEY_STORAGE_KEY })
      )
    })
    expect(result.current.touchEnterKey).toBe("newline")
    act(() => writeTouchEnterKey("send"))
    expect(result.current.touchEnterKey).toBe("send")
  })
})
