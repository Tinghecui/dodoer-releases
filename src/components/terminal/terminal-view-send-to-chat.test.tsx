import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TerminalView } from "./terminal-view"
import {
  APPEND_TEXT_TO_SESSION_EVENT,
  type AppendTextToSessionDetail,
} from "@/lib/session-attachment-events"

type KeyHandler = (e: KeyboardEvent) => boolean

const h = vi.hoisted(() => ({
  selection: "",
  selectionListeners: [] as (() => void)[],
  keyHandler: null as KeyHandler | null,
  cleared: 0,
  tabs: [] as { id: string; kind: string }[],
  activeTabId: null as string | null,
  toast: vi.fn(),
}))

vi.mock("sonner", () => ({ toast: h.toast }))
vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
vi.mock("@/contexts/tab-context", () => ({
  useTabStore: (
    select: (s: { tabs: typeof h.tabs; activeTabId: string | null }) => unknown
  ) => select({ tabs: h.tabs, activeTabId: h.activeTabId }),
}))
vi.mock("@/lib/api", () => ({
  terminalSnapshot: vi.fn(async () => ({ alive: false, exists: false })),
  terminalSpawn: vi.fn(async () => {}),
  terminalWrite: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalKill: vi.fn(async () => {}),
}))
vi.mock("@/lib/platform", () => ({
  subscribe: async () => () => {},
  onTransportReady: () => () => {},
}))
vi.mock("@/hooks/use-appearance", () => ({
  useZoomLevel: () => ({ zoomLevel: 100 }),
  useTerminalFont: () => ({
    terminalFontStack: "monospace",
    terminalFontSize: 12,
    terminalLigatures: false,
  }),
}))
vi.mock("@/hooks/use-open-url-target", () => ({
  useOpenUrlTarget: () => vi.fn(),
  isPrimaryModifier: () => false,
}))
vi.mock("@/hooks/use-platform", () => ({ detectPlatform: () => "linux" }))
vi.mock("@/lib/terminal/theme", () => ({ getTerminalTheme: () => ({}) }))
vi.mock("@/lib/browser/browser-prefs", () => ({ getBrowserPrefs: () => ({}) }))
vi.mock("@/components/terminal/terminal-link-menu", () => ({
  TerminalLinkMenu: () => null,
  terminalLinkClickOpensMenu: () => false,
}))
vi.mock("@/components/terminal/term-keybar", () => ({ TermKeybar: () => null }))
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options = { fontFamily: "", fontSize: 12, theme: {} }
    modes = { applicationCursorKeysMode: false }
    cols = 80
    rows = 24
    buffer = { active: { viewportY: 0 } }
    loadAddon() {}
    open() {}
    parser = {
      registerOscHandler() {
        return { dispose() {} }
      },
    }
    attachCustomKeyEventHandler(handler: KeyHandler) {
      h.keyHandler = handler
    }
    onData() {
      return { dispose() {} }
    }
    onResize() {
      return { dispose() {} }
    }
    onScroll() {
      return { dispose() {} }
    }
    onSelectionChange(cb: () => void) {
      h.selectionListeners.push(cb)
      return {
        dispose() {
          h.selectionListeners = h.selectionListeners.filter((l) => l !== cb)
        },
      }
    }
    hasSelection() {
      return h.selection.length > 0
    }
    getSelection() {
      return h.selection
    }
    getSelectionPosition() {
      return h.selection
        ? { start: { x: 1, y: 1 }, end: { x: 10, y: 2 } }
        : undefined
    }
    clearSelection() {
      h.cleared++
      h.selection = ""
      for (const l of h.selectionListeners) l()
    }
    write(_data: string, parsed?: () => void) {
      parsed?.()
    }
    reset() {}
    resize() {}
    dispose() {}
    focus() {}
  },
}))
vi.mock("@xterm/addon-ligatures", () => ({ LigaturesAddon: class {} }))
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}))
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }))
vi.mock("@/hooks/use-visual-viewport", () => ({
  useVisualViewport: () => ({
    height: null,
    offsetTop: 0,
    keyboardLift: 0,
    keyboardOpen: false,
  }),
}))

const props = {
  terminalId: "terminal-1",
  workingDir: "/tmp",
  isActive: true,
  isVisible: true,
}

let received: AppendTextToSessionDetail[] = []
const onAppend = (event: Event) => {
  const detail = (event as CustomEvent<AppendTextToSessionDetail>).detail
  // 模拟输入框收下了。
  detail.accepted = true
  received.push({ ...detail })
}

beforeEach(() => {
  h.selection = ""
  h.selectionListeners = []
  h.keyHandler = null
  h.cleared = 0
  h.tabs = [{ id: "conv-1", kind: "conversation" }]
  h.activeTabId = "conv-1"
  h.toast.mockReset()
  received = []
  window.addEventListener(APPEND_TEXT_TO_SESSION_EVENT, onAppend)
})

afterEach(() => {
  window.removeEventListener(APPEND_TEXT_TO_SESSION_EVENT, onAppend)
})

async function mountTerminal() {
  const view = render(<TerminalView {...props} />)
  await waitFor(() => expect(h.keyHandler).not.toBeNull())
  return view
}

function select(text: string) {
  act(() => {
    h.selection = text
    for (const l of h.selectionListeners) l()
  })
}

function keydown(init: Partial<KeyboardEvent>): boolean {
  const handler = h.keyHandler
  if (!handler) throw new Error("没有挂上按键处理")
  return handler({
    type: "keydown",
    isComposing: false,
    key: "",
    code: "",
    altKey: false,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    preventDefault() {},
    ...init,
  } as KeyboardEvent)
}

const EXPECTED = "```text\nREADME.md\nsrc\n```"

describe("TerminalView 选中内容发到聊天", () => {
  it("选中后冒出「发到聊天」按钮，点了把选区作为代码块加到当前会话输入框", async () => {
    await mountTerminal()
    expect(
      screen.queryByRole("button", { name: /sendToChat/ })
    ).not.toBeInTheDocument()

    select("README.md   \nsrc   \n")
    const chip = await screen.findByRole("button", { name: /sendToChat/ })
    fireEvent.click(chip)

    expect(received).toEqual([
      { tabId: "conv-1", text: EXPECTED, accepted: true },
    ])
    expect(h.toast).toHaveBeenCalledWith("sendToChatDone")
    // 发完清掉选区，按钮跟着收起，不会被再点一次发重。
    expect(h.cleared).toBe(1)
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /sendToChat/ })
      ).not.toBeInTheDocument()
    )
  })

  it("右键菜单里有「发到聊天」，没选中时置灰", async () => {
    const { container } = await mountTerminal()
    const surface = container.querySelector("[data-terminal-surface]")
    if (!surface) throw new Error("找不到终端区域")

    fireEvent.contextMenu(surface)
    const disabled = await screen.findByRole("menuitem", {
      name: /sendToChat/,
    })
    expect(disabled).toHaveAttribute("aria-disabled", "true")
    fireEvent.keyDown(disabled, { key: "Escape" })
    await waitFor(() =>
      expect(screen.queryByRole("menuitem")).not.toBeInTheDocument()
    )

    select("README.md\nsrc")
    fireEvent.contextMenu(surface)
    const item = await screen.findByRole("menuitem", { name: /sendToChat/ })
    expect(item).not.toHaveAttribute("aria-disabled")
    fireEvent.click(item)
    expect(received.map((d) => d.text)).toEqual([EXPECTED])
  })

  it("Ctrl+Shift+L 把选区发到聊天，按键不进 shell", async () => {
    await mountTerminal()
    select("README.md\nsrc")
    const passed = keydown({
      key: "L",
      code: "KeyL",
      ctrlKey: true,
      shiftKey: true,
    })
    expect(passed).toBe(false)
    expect(received.map((d) => d.text)).toEqual([EXPECTED])
  })

  it("没选中时 Ctrl+Shift+L 照常交给终端，什么也不发", async () => {
    await mountTerminal()
    const passed = keydown({
      key: "L",
      code: "KeyL",
      ctrlKey: true,
      shiftKey: true,
    })
    expect(passed).toBe(true)
    expect(received).toEqual([])
  })

  it("Ctrl+L 留给 shell 清屏，不会发到聊天", async () => {
    await mountTerminal()
    select("README.md")
    expect(keydown({ key: "l", code: "KeyL", ctrlKey: true })).toBe(true)
    expect(received).toEqual([])
  })

  it("当前没有打开的会话时提示先打开会话，不清选区", async () => {
    h.activeTabId = null
    await mountTerminal()
    select("README.md")
    fireEvent.click(await screen.findByRole("button", { name: /sendToChat/ }))
    expect(received).toEqual([])
    expect(h.toast).toHaveBeenCalledWith("sendToChatNoSession")
    expect(h.cleared).toBe(0)
  })
})
