import { fireEvent, render, screen } from "@testing-library/react"
import { createContext, StrictMode, useContext, useState } from "react"
import type { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  AuxPanelProvider,
  useAuxPanelContext,
} from "@/contexts/aux-panel-context"
import { SidebarProvider, useSidebarContext } from "@/contexts/sidebar-context"

import { useCollapseDrawersOnMobileEntry } from "./use-mobile-drawer-entry"

vi.mock("@/lib/platform", () => ({ isDesktop: () => false }))
vi.mock("@/hooks/use-platform", () => ({ detectPlatform: () => "unknown" }))

// 真的 TerminalProvider 要连后端建终端，这里只要它的开关：toggle / setOpen
// 和真的一样只改 isOpen。
const fakeTerminal = vi.hoisted(() => ({
  ctx: null as unknown as React.Context<{
    isOpen: boolean
    toggle: () => void
    setOpen: (open: boolean) => void
  } | null>,
}))
vi.mock("@/contexts/terminal-context", () => ({
  useTerminalContext: () => {
    const ctx = useContext(fakeTerminal.ctx)
    if (!ctx) throw new Error("no terminal provider")
    return ctx
  },
}))
fakeTerminal.ctx = createContext<{
  isOpen: boolean
  toggle: () => void
  setOpen: (open: boolean) => void
} | null>(null)

function FakeTerminalProvider({ children }: { children: ReactNode }) {
  const [isOpen, setOpen] = useState(false)
  return (
    <fakeTerminal.ctx.Provider
      value={{ isOpen, setOpen, toggle: () => setOpen((v) => !v) }}
    >
      {children}
    </fakeTerminal.ctx.Provider>
  )
}

// 手机布局：抽屉开着 = 侧栏 / 辅助面板的开关打开，且进场收起已经做完。
function MobileProbe() {
  const ready = useCollapseDrawersOnMobileEntry()
  const sidebar = useSidebarContext()
  const aux = useAuxPanelContext()
  const terminal = useContext(fakeTerminal.ctx)!
  return (
    <>
      <div
        data-testid="mobile"
        data-terminal-drawer={String(ready && terminal.isOpen)}
        data-sidebar-drawer={String(
          ready && sidebar.restored && sidebar.isOpen
        )}
        data-aux-drawer={String(ready && aux.restored && aux.isOpen)}
      />
      <button type="button" onClick={sidebar.toggle}>
        menu
      </button>
      <button type="button" onClick={terminal.toggle}>
        terminal
      </button>
    </>
  )
}

function DesktopProbe() {
  const sidebar = useSidebarContext()
  const aux = useAuxPanelContext()
  const terminal = useContext(fakeTerminal.ctx)!
  return (
    <div
      data-testid="desktop"
      data-terminal={String(terminal.isOpen)}
      data-sidebar={String(sidebar.isOpen)}
      data-aux={String(aux.isOpen)}
    />
  )
}

function Shell({ initialMobile = false }: { initialMobile?: boolean }) {
  // 布局切换：useIsMobile 跟着窗口宽度变，这里用按钮代替。
  const [mobile, setMobile] = useState(initialMobile)
  const aux = useAuxPanelContext()
  const terminal = useContext(fakeTerminal.ctx)!
  return (
    <>
      <button type="button" onClick={() => aux.setOpen(true)}>
        open-aux
      </button>
      <button type="button" onClick={() => terminal.setOpen(true)}>
        open-terminal
      </button>
      <button type="button" onClick={() => setMobile((v) => !v)}>
        rotate
      </button>
      {mobile ? <MobileProbe /> : <DesktopProbe />}
    </>
  )
}

function renderShell(strict = false, initialMobile = false) {
  const tree = (
    <SidebarProvider>
      <AuxPanelProvider>
        <FakeTerminalProvider>
          <Shell initialMobile={initialMobile} />
        </FakeTerminalProvider>
      </AuxPanelProvider>
    </SidebarProvider>
  )
  render(strict ? <StrictMode>{tree}</StrictMode> : tree)
}

describe("桌面布局切到手机布局", () => {
  beforeEach(() => {
    localStorage.clear()
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
    })
  })

  for (const strict of [false, true]) {
    it(`切到手机布局时两个抽屉都收起，切回桌面侧栏和辅助面板照旧展开${strict ? "（StrictMode）" : ""}`, () => {
      renderShell(strict)
      fireEvent.click(screen.getByText("open-aux"))
      expect(screen.getByTestId("desktop").dataset.sidebar).toBe("true")
      expect(screen.getByTestId("desktop").dataset.aux).toBe("true")

      fireEvent.click(screen.getByText("rotate"))
      const mobile = screen.getByTestId("mobile")
      expect(mobile.dataset.sidebarDrawer).toBe("false")
      expect(mobile.dataset.auxDrawer).toBe("false")

      fireEvent.click(screen.getByText("rotate"))
      expect(screen.getByTestId("desktop").dataset.sidebar).toBe("true")
      expect(screen.getByTestId("desktop").dataset.aux).toBe("true")
    })
  }

  it("手机布局下用户自己点开侧栏抽屉照常能开、能关", () => {
    renderShell()
    fireEvent.click(screen.getByText("rotate"))
    expect(screen.getByTestId("mobile").dataset.sidebarDrawer).toBe("false")
    fireEvent.click(screen.getByText("menu"))
    expect(screen.getByTestId("mobile").dataset.sidebarDrawer).toBe("true")
    fireEvent.click(screen.getByText("menu"))
    expect(screen.getByTestId("mobile").dataset.sidebarDrawer).toBe("false")
  })

  for (const strict of [false, true]) {
    it(`桌面开着底部终端时切到手机布局，终端抽屉不盖住对话，切回桌面终端照旧开着${strict ? "（StrictMode）" : ""}`, () => {
      renderShell(strict)
      fireEvent.click(screen.getByText("open-terminal"))
      expect(screen.getByTestId("desktop").dataset.terminal).toBe("true")

      fireEvent.click(screen.getByText("rotate"))
      expect(screen.getByTestId("mobile").dataset.terminalDrawer).toBe("false")

      fireEvent.click(screen.getByText("rotate"))
      expect(screen.getByTestId("desktop").dataset.terminal).toBe("true")
    })
  }

  it("手机布局下用户自己打开终端，切回桌面以桌面原来的状态为准", () => {
    renderShell()
    fireEvent.click(screen.getByText("rotate"))
    fireEvent.click(screen.getByText("terminal"))
    expect(screen.getByTestId("mobile").dataset.terminalDrawer).toBe("true")

    fireEvent.click(screen.getByText("rotate"))
    expect(screen.getByTestId("desktop").dataset.terminal).toBe("false")
  })

  for (const strict of [false, true]) {
    it(`窄屏下刷新再拉回宽屏，侧栏和辅助面板照宽屏时的样子回来${strict ? "（StrictMode）" : ""}`, () => {
      localStorage.setItem(
        "workspace:left-sidebar",
        JSON.stringify({ isOpen: true, width: 320 })
      )
      localStorage.setItem(
        "workspace:right-sidebar",
        JSON.stringify({ isOpen: true, width: 320 })
      )
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: 390,
      })

      // 窄屏刷新：一挂上就是手机布局，抽屉不盖住对话。
      renderShell(strict, true)
      const mobile = screen.getByTestId("mobile")
      expect(mobile.dataset.sidebarDrawer).toBe("false")
      expect(mobile.dataset.auxDrawer).toBe("false")
      // 收起抽屉不算用户改了宽屏的偏好。
      expect(
        JSON.parse(localStorage.getItem("workspace:left-sidebar")!).isOpen
      ).toBe(true)
      expect(
        JSON.parse(localStorage.getItem("workspace:right-sidebar")!).isOpen
      ).toBe(true)

      // 拉回宽屏。
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: 1280,
      })
      fireEvent.click(screen.getByText("rotate"))
      expect(screen.getByTestId("desktop").dataset.sidebar).toBe("true")
      expect(screen.getByTestId("desktop").dataset.aux).toBe("true")
    })
  }

  it("窄屏下开关侧栏抽屉不改存下来的宽屏开关", () => {
    localStorage.setItem(
      "workspace:left-sidebar",
      JSON.stringify({ isOpen: false, width: 320 })
    )
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 390,
    })
    renderShell(false, true)
    fireEvent.click(screen.getByText("menu"))
    expect(screen.getByTestId("mobile").dataset.sidebarDrawer).toBe("true")
    expect(
      JSON.parse(localStorage.getItem("workspace:left-sidebar")!).isOpen
    ).toBe(false)
  })
})
