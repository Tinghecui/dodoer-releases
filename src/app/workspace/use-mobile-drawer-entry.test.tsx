import { fireEvent, render, screen } from "@testing-library/react"
import { StrictMode, useState } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  AuxPanelProvider,
  useAuxPanelContext,
} from "@/contexts/aux-panel-context"
import { SidebarProvider, useSidebarContext } from "@/contexts/sidebar-context"

import { useCollapseDrawersOnMobileEntry } from "./use-mobile-drawer-entry"

vi.mock("@/lib/platform", () => ({ isDesktop: () => false }))
vi.mock("@/hooks/use-platform", () => ({ detectPlatform: () => "unknown" }))

// 手机布局：抽屉开着 = 侧栏 / 辅助面板的开关打开，且进场收起已经做完。
function MobileProbe() {
  const ready = useCollapseDrawersOnMobileEntry()
  const sidebar = useSidebarContext()
  const aux = useAuxPanelContext()
  return (
    <>
      <div
        data-testid="mobile"
        data-sidebar-drawer={String(
          ready && sidebar.restored && sidebar.isOpen
        )}
        data-aux-drawer={String(ready && aux.restored && aux.isOpen)}
      />
      <button type="button" onClick={sidebar.toggle}>
        menu
      </button>
    </>
  )
}

function DesktopProbe() {
  const sidebar = useSidebarContext()
  const aux = useAuxPanelContext()
  return (
    <div
      data-testid="desktop"
      data-sidebar={String(sidebar.isOpen)}
      data-aux={String(aux.isOpen)}
    />
  )
}

function Shell() {
  // 布局切换：useIsMobile 跟着窗口宽度变，这里用按钮代替。
  const [mobile, setMobile] = useState(false)
  const aux = useAuxPanelContext()
  return (
    <>
      <button type="button" onClick={() => aux.setOpen(true)}>
        open-aux
      </button>
      <button type="button" onClick={() => setMobile((v) => !v)}>
        rotate
      </button>
      {mobile ? <MobileProbe /> : <DesktopProbe />}
    </>
  )
}

function renderShell(strict = false) {
  const tree = (
    <SidebarProvider>
      <AuxPanelProvider>
        <Shell />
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
})
