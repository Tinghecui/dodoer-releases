import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createContext, useContext, useState } from "react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  AuxPanelProvider,
  useAuxPanelContext,
} from "@/contexts/aux-panel-context"
import { SidebarProvider, useSidebarContext } from "@/contexts/sidebar-context"
import {
  resetCoworkTeamForTests,
  useCoworkTeamPolling,
} from "@/lib/cowork/team"

import { MobileNavDrawers } from "./mobile-nav-drawers"

// 团队功能的命令层换成假的：只数它被问了几次（U1 的前提那一条用）。
const transport = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: transport.call }),
}))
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

function renderDrawers(sidebar: ReactNode = <FakeSidebar />) {
  render(
    <SidebarProvider>
      <AuxPanelProvider>
        <FakeTerminalProvider>
          <MobileNavDrawers
            sidebar={sidebar}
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

// U1 的前提：抽屉关着时侧栏整个卸掉，挂在侧栏里的探测和轮询跟着停，抽屉关着
// 的时候一次都不问。所以收件箱的轮询（菜单按钮上的蓝点靠它）挪到了标题栏。
describe("抽屉关着时侧栏不挂着（U1）", () => {
  beforeEach(() => {
    localStorage.clear()
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 390,
    })
    transport.call
      .mockReset()
      .mockRejectedValue({ error: { code: "not_implemented", message: "" } })
  })
  afterEach(() => {
    cleanup()
    resetCoworkTeamForTests()
  })

  function PollingSidebar() {
    useCoworkTeamPolling()
    return <FakeSidebar />
  }

  it("挂在侧栏里的轮询：抽屉关着一次都不问，打开才问，关上就卸掉", async () => {
    renderDrawers(<PollingSidebar />)
    await flush()
    expect(screen.getByTestId("state").dataset.sidebar).toBe("false")
    expect(screen.queryByText("new-chat")).toBeNull()
    expect(transport.call).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText("menu"))
    await flush()
    expect(screen.getByText("new-chat")).toBeTruthy()
    expect(transport.call).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByText("new-chat"))
    await flush()
    expect(screen.getByTestId("state").dataset.sidebar).toBe("false")
    expect(screen.queryByText("new-chat")).toBeNull()
  })
})
