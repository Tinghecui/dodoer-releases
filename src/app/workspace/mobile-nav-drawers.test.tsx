import { act, fireEvent, render, screen } from "@testing-library/react"
import { createContext, useContext, useState } from "react"
import type { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  AuxPanelProvider,
  useAuxPanelContext,
} from "@/contexts/aux-panel-context"
import { SidebarProvider, useSidebarContext } from "@/contexts/sidebar-context"

import { MobileNavDrawers } from "./mobile-nav-drawers"

vi.mock("@/lib/platform", () => ({ isDesktop: () => false }))
vi.mock("@/hooks/use-platform", () => ({ detectPlatform: () => "unknown" }))

// 真的 TerminalProvider 要连后端建终端，这里只要它的开关。
type FakeTerminal = {
  isOpen: boolean
  toggle: () => void
  setOpen: (open: boolean) => void
}
const fakeTerminal = vi.hoisted(() => ({
  ctx: null as unknown as React.Context<FakeTerminal | null>,
}))
vi.mock("@/contexts/terminal-context", () => ({
  useTerminalContext: () => {
    const ctx = useContext(fakeTerminal.ctx)
    if (!ctx) throw new Error("no terminal provider")
    return ctx
  },
}))
fakeTerminal.ctx = createContext<FakeTerminal | null>(null)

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

// 侧栏里的「新建会话」：和真的 handleNewConversation 一样，先 toggle 收起
// 抽屉，再把焦点交给抽屉外屏幕外的接键输入框（armComposerTypeahead）。
function FakeSidebar() {
  const { toggle } = useSidebarContext()
  return (
    <button
      type="button"
      onClick={() => {
        toggle()
        document.getElementById("typeahead-sink")?.focus()
      }}
    >
      new-chat
    </button>
  )
}

function Main() {
  const sidebar = useSidebarContext()
  const aux = useAuxPanelContext()
  return (
    <>
      <textarea id="typeahead-sink" aria-label="sink" />
      <span data-testid="state" data-sidebar={String(sidebar.isOpen)} />
      <button type="button" onClick={() => sidebar.setOpen(true)}>
        menu
      </button>
      <button type="button" onClick={() => aux.setOpen(true)}>
        open-aux
      </button>
    </>
  )
}

function renderDrawers() {
  render(
    <SidebarProvider>
      <AuxPanelProvider>
        <FakeTerminalProvider>
          <MobileNavDrawers
            sidebar={<FakeSidebar />}
            aux={<div>aux</div>}
            terminal={<div>terminal</div>}
          >
            <Main />
          </MobileNavDrawers>
        </FakeTerminalProvider>
      </AuxPanelProvider>
    </SidebarProvider>
  )
}

async function flush() {
  // Base UI 的焦点移出判断和开关动画都在之后几帧里走完。
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
  }
}

describe("手机布局的侧栏抽屉（#2965）", () => {
  beforeEach(() => {
    localStorage.clear()
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 390,
    })
  })

  it("抽屉里点新建会话后焦点移到抽屉外，抽屉收起不再弹开", async () => {
    renderDrawers()
    await flush()
    fireEvent.click(screen.getByText("menu"))
    await flush()
    expect(screen.getByTestId("state").dataset.sidebar).toBe("true")
    expect(document.querySelector("[data-sidebar-drawer]")).not.toBeNull()

    const newChat = screen.getByText("new-chat")
    newChat.focus()
    await flush()
    fireEvent.click(newChat)
    await flush()

    expect(screen.getByTestId("state").dataset.sidebar).toBe("false")
  })

  it("点抽屉外照旧收起抽屉", async () => {
    renderDrawers()
    await flush()
    fireEvent.click(screen.getByText("menu"))
    await flush()
    screen.getByText("new-chat").focus()
    await flush()
    expect(screen.getByTestId("state").dataset.sidebar).toBe("true")

    const outside = screen.getByLabelText("sink")
    fireEvent.pointerDown(outside)
    fireEvent.mouseDown(outside)
    fireEvent.pointerUp(outside)
    fireEvent.mouseUp(outside)
    fireEvent.click(outside)
    await flush()

    expect(screen.getByTestId("state").dataset.sidebar).toBe("false")
  })
})
