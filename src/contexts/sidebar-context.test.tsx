import { act, fireEvent, render, screen } from "@testing-library/react"
import { Fragment, useState, type ComponentProps, type ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  SidebarProvider,
  resolveSidebarMinWidth,
  useSidebarContext,
} from "./sidebar-context"
import { AppearanceContext } from "@/components/appearance-provider"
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

/** 外观设置里的缩放：点「zoom」从 100% 放到 125%。 */
function ZoomHost({ children }: { children: ReactNode }) {
  const [zoom, setZoom] = useState(100)
  return (
    <AppearanceContext.Provider
      value={
        { zoomLevel: zoom } as ComponentProps<
          typeof AppearanceContext.Provider
        >["value"]
      }
    >
      <button type="button" onClick={() => setZoom(125)}>
        zoom
      </button>
      {children}
    </AppearanceContext.Provider>
  )
}

function renderProvider(
  Host: (props: { children: ReactNode }) => ReactNode = Fragment
) {
  render(
    <Host>
      <SidebarProvider>
        <Probe />
      </SidebarProvider>
    </Host>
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
    ["the macOS desktop app", true, "macos", 295],
    ["the Windows desktop app", true, "windows", 228],
    ["the Linux desktop app", true, "linux", 228],
    ["a browser on macOS", false, "macos", 228],
    ["a browser on Windows", false, "windows", 228],
  ] as const)("is %s's own", (_label, desktop, platform, expected) => {
    env.desktop = desktop
    env.platform = platform
    expect(resolveSidebarMinWidth()).toBe(expected)
    expect(renderProvider().min()).toBe(expected)
  })

  // 铃铛去掉以后头部那一排只要 152（开关 + 搜索 58、2px 间距、三个列表按钮
  // 76、右边 8px 留白和 8px 外沿）。最宽的一排换成了「我的 / 工作中 / 分享给我」
  // 这三档：中文三档带数字不截断要 220。
  it("holds the scope switch's three tabs, now that the bell is gone", () => {
    expect(resolveSidebarMinWidth()).toBe(220 + 75)
    env.platform = "windows"
    expect(resolveSidebarMinWidth()).toBe(220 + 8)
  })

  it("grows the button room with the app zoom but not the traffic-light inset", () => {
    expect(resolveSidebarMinWidth(125)).toBe(275 + 75)
    env.platform = "windows"
    expect(resolveSidebarMinWidth(150)).toBe(330 + 12)
    expect(resolveSidebarMinWidth(80)).toBe(228)
  })

  it("lets a Windows sidebar keep a width under the macOS minimum", () => {
    env.platform = "windows"
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ isOpen: true, width: 250 })
    )
    const probe = renderProvider()
    expect(probe.width()).toBe(250)

    fireEvent.click(screen.getByRole("button", { name: "narrow" }))
    expect(probe.width()).toBe(228)
  })

  it("still clamps a macOS sidebar to the traffic-light minimum", () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ isOpen: true, width: 250 })
    )
    const probe = renderProvider()
    expect(probe.width()).toBe(295)

    fireEvent.click(screen.getByRole("button", { name: "wide" }))
    expect(probe.width()).toBe(900)
  })

  // Cowork（U1）：团队收件箱从头部那一排挪到「新建会话」下面的一行，头部不再
  // 给它和它的角标留宽度；团队可用与否，最小宽度都一样。
  it("keeps the minimum when the team turns out to be available", () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ isOpen: true, width: 360 })
    )
    const probe = renderProvider()
    expect(probe.min()).toBe(295)
    expect(probe.width()).toBe(360)

    act(() => {
      useCoworkTeamStore.setState({ available: true })
    })
    expect(probe.min()).toBe(295)
    expect(probe.width()).toBe(360)
  })

  // 最小宽度会在挂上以后变（缩放）：变了只夹宽度，不能把存着的开关重新读回来，
  // 不然手机上刚收起的侧栏抽屉又弹开。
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
      const probe = renderProvider(ZoomHost)
      fireEvent.click(screen.getByRole("button", { name: "close" }))
      expect(probe.open()).toBe(false)

      fireEvent.click(screen.getByRole("button", { name: "zoom" }))
      expect(probe.min()).toBe(resolveSidebarMinWidth(125))
      expect(probe.width()).toBe(resolveSidebarMinWidth(125))
      expect(probe.open()).toBe(false)
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: innerWidth,
      })
    }
  })
})
