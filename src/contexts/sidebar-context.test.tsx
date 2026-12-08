import { act, fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  SidebarProvider,
  resolveSidebarMinWidth,
  useSidebarContext,
} from "./sidebar-context"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"

const env = vi.hoisted(() => ({
  desktop: true,
  platform: "macos" as "macos" | "windows" | "linux" | "unknown",
}))

vi.mock("@/lib/platform", () => ({ isDesktop: () => env.desktop }))
vi.mock("@/hooks/use-platform", () => ({
  detectPlatform: () => env.platform,
}))

const STORAGE_KEY = "workspace:left-sidebar"

function Probe() {
  const ctx = useSidebarContext()
  return (
    <>
      <div
        data-testid="probe"
        data-min={ctx.minWidth}
        data-width={ctx.width}
        data-open={String(ctx.isOpen)}
      />
      {/* What a handle drag past either end asks for. */}
      <button type="button" onClick={() => ctx.setWidth(100)}>
        narrow
      </button>
      <button type="button" onClick={() => ctx.setWidth(1200)}>
        wide
      </button>
      <button type="button" onClick={() => ctx.setOpen(false)}>
        close
      </button>
    </>
  )
}

function renderProvider() {
  render(
    <SidebarProvider>
      <Probe />
    </SidebarProvider>
  )
  const probe = screen.getByTestId("probe")
  return {
    min: () => Number(probe.dataset.min),
    width: () => Number(probe.dataset.width),
    open: () => probe.dataset.open === "true",
  }
}

describe("sidebar minimum width", () => {
  beforeEach(() => {
    localStorage.clear()
    env.desktop = true
    env.platform = "macos"
    useCoworkTeamStore.getState().reset()
  })

  // The traffic lights sit at the header's far left on the macOS desktop app
  // only; elsewhere the minimum adds just the short lead before the toggle.
  it.each([
    ["the macOS desktop app", true, "macos", 350],
    ["the Windows desktop app", true, "windows", 283],
    ["the Linux desktop app", true, "linux", 283],
    ["a browser on macOS", false, "macos", 283],
    ["a browser on Windows", false, "windows", 283],
  ] as const)("is %s's own", (_label, desktop, platform, expected) => {
    env.desktop = desktop
    env.platform = platform
    expect(resolveSidebarMinWidth()).toBe(expected)
    expect(renderProvider().min()).toBe(expected)
  })

  // 铃铛最多同时出三个计数（等待确认、运行中、未读），三个都是「99+」时这一排
  // 也不能折行：在只放两个计数的老量法（242）上再加一个计数（2px 间距 +
  // 角标约 30.5）。
  it("holds the bell with all three of its counts at 99+", () => {
    expect(resolveSidebarMinWidth()).toBe(275 + 75)
    env.platform = "windows"
    expect(resolveSidebarMinWidth()).toBe(275 + 8)
  })

  it("grows the button room with the app zoom but not the traffic-light inset", () => {
    expect(resolveSidebarMinWidth(125)).toBe(344 + 75)
    env.platform = "windows"
    expect(resolveSidebarMinWidth(150)).toBe(413 + 12)
    expect(resolveSidebarMinWidth(80)).toBe(283)
  })

  it("lets a Windows sidebar keep a width under the macOS minimum", () => {
    env.platform = "windows"
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ isOpen: true, width: 300 })
    )
    const probe = renderProvider()
    expect(probe.width()).toBe(300)

    fireEvent.click(screen.getByRole("button", { name: "narrow" }))
    expect(probe.width()).toBe(283)
  })

  it("still clamps a macOS sidebar to the traffic-light minimum", () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ isOpen: true, width: 300 })
    )
    const probe = renderProvider()
    expect(probe.width()).toBe(350)

    fireEvent.click(screen.getByRole("button", { name: "wide" }))
    expect(probe.width()).toBe(900)
  })

  // Cowork：团队收件箱插在铃铛和列表工具之间，自己带「99+」角标；团队可用时
  // 最小宽度要把它算进去，不然两个角标一出，右边三个按钮就折到第二行。
  it("adds the team inbox button and its count when the team is available", () => {
    expect(resolveSidebarMinWidth(100, true)).toBe(350 + 55)
    expect(resolveSidebarMinWidth(100, false)).toBe(350)
    // 收件箱是 rem 尺寸，跟着缩放一起放大。
    expect(resolveSidebarMinWidth(125, true)).toBe(
      resolveSidebarMinWidth(125, false) + 69
    )
    env.platform = "windows"
    expect(resolveSidebarMinWidth(100, true)).toBe(283 + 55)
  })

  it("widens a stored sidebar once the team turns out to be available", () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ isOpen: true, width: 360 })
    )
    const probe = renderProvider()
    expect(probe.min()).toBe(350)
    expect(probe.width()).toBe(360)

    act(() => {
      useCoworkTeamStore.setState({ available: true })
    })
    expect(probe.min()).toBe(405)
    expect(probe.width()).toBe(405)
  })

  // 团队可用是启动后才探测出来的：最小宽度变了只夹宽度，不能把存着的开关
  // 重新读回来，不然手机上刚收起的侧栏抽屉又弹开。
  it("does not reopen a collapsed mobile drawer when the minimum changes", () => {
    const innerWidth = window.innerWidth
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 500,
    })
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ isOpen: true, width: 320 })
      )
      const probe = renderProvider()
      fireEvent.click(screen.getByRole("button", { name: "close" }))
      expect(probe.open()).toBe(false)

      act(() => {
        useCoworkTeamStore.setState({ available: true })
      })
      expect(probe.min()).toBe(405)
      expect(probe.width()).toBe(405)
      expect(probe.open()).toBe(false)
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: innerWidth,
      })
    }
  })
})
