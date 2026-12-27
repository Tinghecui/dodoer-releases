import { afterEach, describe, expect, it, vi } from "vitest"

import { guardLeave, leaveWithGuard } from "./leave-guard"

function navigate(navigationType: string, cancelable = true) {
  return Object.assign(new Event("navigate", { cancelable }), {
    navigationType,
    destination: { key: "entry-1" },
  })
}

/** 一处写着东西的地方；`yes()` 是在它那里答应了 */
function place() {
  let dirty = true
  let go = () => {}
  const ask = vi.fn((proceed: () => void) => {
    go = proceed
  })
  return {
    guard: { unsaved: () => dirty, ask },
    ask,
    clean: () => (dirty = false),
    yes: () => {
      dirty = false
      go()
    },
  }
}

describe("要离开的时候", () => {
  it("没有挂着的、挂着但没有改动的，直接走", () => {
    const go = vi.fn()
    leaveWithGuard(go)
    const one = place()
    one.clean()
    const release = guardLeave(one.guard)
    leaveWithGuard(go)
    expect(go).toHaveBeenCalledTimes(2)
    expect(one.ask).not.toHaveBeenCalled()
    release()
  })

  it("挂着两处：从后挂的问起，都答应了才走；后一处取下来，前一处照样拦", () => {
    const [editor, dialog] = [place(), place()]
    const releaseEditor = guardLeave(editor.guard)
    const releaseDialog = guardLeave(dialog.guard)
    const go = vi.fn()
    leaveWithGuard(go)
    expect(dialog.ask).toHaveBeenCalledTimes(1)
    expect(editor.ask).not.toHaveBeenCalled()
    dialog.yes()
    expect(editor.ask).toHaveBeenCalledTimes(1)
    expect(go).not.toHaveBeenCalled()

    releaseDialog()
    leaveWithGuard(go)
    expect(editor.ask).toHaveBeenCalledTimes(2)
    editor.yes()
    expect(go).toHaveBeenCalledTimes(1)
    releaseEditor()
  })

  it("关网页窗口、刷新：有没保存的才让浏览器问", () => {
    const closing = () => {
      const event = new Event("beforeunload", { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }
    const one = place()
    const release = guardLeave(one.guard)
    expect(closing()).toBe(true)
    one.clean()
    expect(closing()).toBe(false)
    release()
    const other = guardLeave(place().guard)
    expect(closing()).toBe(true)
    other()
    expect(closing()).toBe(false)
  })
})

describe("浏览器的后退", () => {
  const navigation = Object.assign(new EventTarget(), { traverseTo: vi.fn() })
  afterEach(() => {
    vi.unstubAllGlobals()
    navigation.traverseTo.mockClear()
  })
  const back = (event = navigate("traverse")) => {
    navigation.dispatchEvent(event)
    return event.defaultPrevented
  }

  it("要问的先拦下来，答应走了再去原来要去的那一条；取下来以后不拦", () => {
    vi.stubGlobal("navigation", navigation)
    const one = place()
    const release = guardLeave(one.guard)
    expect(back()).toBe(true)
    expect(navigation.traverseTo).not.toHaveBeenCalled()
    one.yes()
    expect(navigation.traverseTo).toHaveBeenCalledWith("entry-1")
    expect(back()).toBe(false)

    release()
    expect(back()).toBe(false)
  })

  it("不用问的、页面自己跳的、浏览器不让拦的，都不管", () => {
    vi.stubGlobal("navigation", navigation)
    const one = place()
    const release = guardLeave(one.guard)
    expect(back(navigate("push"))).toBe(false)
    expect(back(navigate("traverse", false))).toBe(false)
    one.clean()
    expect(back()).toBe(false)
    expect(one.ask).not.toHaveBeenCalled()
    release()
  })

  it("浏览器没有这个接口：别的照旧", () => {
    vi.stubGlobal("navigation", undefined)
    const one = place()
    const release = guardLeave(one.guard)
    leaveWithGuard(vi.fn())
    expect(one.ask).toHaveBeenCalledTimes(1)
    expect(release).not.toThrow()
  })
})
