import { act, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { VV_HEIGHT_VAR, VV_OFFSET_TOP_VAR } from "@/hooks/use-visual-viewport"

import { WorkspaceViewportRoot } from "./workspace-viewport-root"

class FakeVisualViewport extends EventTarget {
  height = 844
  offsetTop = 0
}

let vv: FakeVisualViewport
let rafQueue: FrameRequestCallback[] = []

function setViewport(height: number, offsetTop = 0) {
  vv.height = height
  vv.offsetTop = offsetTop
  vv.dispatchEvent(new Event("resize"))
  const queue = rafQueue
  rafQueue = []
  act(() => {
    for (const cb of queue) cb(0)
  })
}

const realInnerHeight = window.innerHeight

beforeEach(() => {
  vv = new FakeVisualViewport()
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    value: vv,
  })
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    value: 844,
  })
  rafQueue = []
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    rafQueue.push(cb)
    return rafQueue.length
  })
  vi.stubGlobal("cancelAnimationFrame", () => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    value: realInnerHeight,
  })
  document.documentElement.style.removeProperty(VV_HEIGHT_VAR)
  document.documentElement.style.removeProperty(VV_OFFSET_TOP_VAR)
})

function renderRoot(isMobile: boolean) {
  return render(
    <WorkspaceViewportRoot
      isMobile={isMobile}
      mobileFooter={<div data-testid="status-bar" />}
    >
      <div data-testid="content" />
    </WorkspaceViewportRoot>
  )
}

const rootOf = () => screen.getByTestId("content").parentElement!

describe("WorkspaceViewportRoot", () => {
  it("高度用可见区域变量，没有时退回 100dvh；不再 fixed inset-0", () => {
    renderRoot(false)
    const cls = rootOf().className
    expect(cls).toContain("h-[var(--app-vvh,100dvh)]")
    expect(cls).toContain("top-[var(--app-vv-top,0px)]")
    expect(cls).not.toContain("inset-0")
  })

  it("手机布局键盘收起：根容器不为底部安全区留白（状态栏自己留），显示底部状态栏", () => {
    renderRoot(true)
    expect(rootOf().className).not.toContain("pb-[env(safe-area-inset-bottom)]")
    expect(screen.queryByTestId("status-bar")).not.toBeNull()
  })

  it("手机布局：左右安全区只在横屏时由根容器整列让出，竖屏时铺满宽度", () => {
    renderRoot(true)
    const classes = rootOf().className.split(/\s+/)
    expect(classes).toContain("landscape:pl-[env(safe-area-inset-left)]")
    expect(classes).toContain("landscape:pr-[env(safe-area-inset-right)]")
    expect(classes).not.toContain("pl-[env(safe-area-inset-left)]")
    expect(classes).not.toContain("pr-[env(safe-area-inset-right)]")
    // 顶部安全区照旧
    expect(classes).toContain("pt-[env(safe-area-inset-top)]")
  })

  it("桌面布局：左右、底部安全区留白和原来一样", () => {
    renderRoot(false)
    const classes = rootOf().className.split(/\s+/)
    expect(classes).toContain("pl-[env(safe-area-inset-left)]")
    expect(classes).toContain("pr-[env(safe-area-inset-right)]")
    expect(classes).toContain("pb-[env(safe-area-inset-bottom)]")
    expect(classes).not.toContain("landscape:pl-[env(safe-area-inset-left)]")
  })

  it("手机布局键盘弹起：没有底部安全区留白，隐藏底部状态栏；收起后状态栏恢复", () => {
    renderRoot(true)
    setViewport(544, 100)
    expect(rootOf().className).not.toContain("pb-[env(safe-area-inset-bottom)]")
    expect(screen.queryByTestId("status-bar")).toBeNull()
    expect(document.documentElement.style.getPropertyValue(VV_HEIGHT_VAR)).toBe(
      "544px"
    )

    setViewport(844, 0)
    expect(rootOf().className).not.toContain("pb-[env(safe-area-inset-bottom)]")
    expect(screen.queryByTestId("status-bar")).not.toBeNull()
  })

  it("桌面布局：不渲染手机状态栏，可见区域变了也不动", () => {
    renderRoot(false)
    setViewport(544, 0)
    expect(screen.queryByTestId("status-bar")).toBeNull()
    expect(rootOf().className).toContain("pb-[env(safe-area-inset-bottom)]")
    expect(document.documentElement.style.getPropertyValue(VV_HEIGHT_VAR)).toBe(
      ""
    )
  })

  it("桌面布局 + 粗指针（大屏横着、平板）：跟着键盘走，键盘弹起去掉底部留白", () => {
    const original = window.matchMedia
    vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      query === "(pointer: coarse)"
        ? ({
            ...original(query),
            matches: true,
            media: query,
          } as MediaQueryList)
        : original(query)
    )
    renderRoot(false)
    expect(rootOf().className).toContain("pb-[env(safe-area-inset-bottom)]")
    setViewport(509, 227)
    expect(document.documentElement.style.getPropertyValue(VV_HEIGHT_VAR)).toBe(
      "509px"
    )
    expect(
      document.documentElement.style.getPropertyValue(VV_OFFSET_TOP_VAR)
    ).toBe("227px")
    expect(rootOf().className).not.toContain("pb-[env(safe-area-inset-bottom)]")
    // 桌面布局不渲染手机状态栏
    expect(screen.queryByTestId("status-bar")).toBeNull()
  })

  describe("iOS 应用里（#1986 完成标准 7）", () => {
    afterEach(() => {
      delete window.__CODEG_SHELL__
    })

    it("手机布局不渲染底部状态栏，根容器自己为底部安全区留白", () => {
      window.__CODEG_SHELL__ = "ios"
      renderRoot(true)
      expect(screen.queryByTestId("status-bar")).toBeNull()
      expect(rootOf().className.split(/\s+/)).toContain(
        "pb-[env(safe-area-inset-bottom)]"
      )
    })

    it("键盘弹起时去掉底部留白（安全区被键盘盖住），收起后恢复", () => {
      window.__CODEG_SHELL__ = "ios"
      renderRoot(true)
      setViewport(544, 100)
      expect(rootOf().className).not.toContain(
        "pb-[env(safe-area-inset-bottom)]"
      )
      setViewport(844, 0)
      expect(rootOf().className.split(/\s+/)).toContain(
        "pb-[env(safe-area-inset-bottom)]"
      )
      expect(screen.queryByTestId("status-bar")).toBeNull()
    })
  })
})
