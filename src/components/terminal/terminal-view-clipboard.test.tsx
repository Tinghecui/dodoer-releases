import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TerminalView } from "./terminal-view"
import type { TerminalEvent, TerminalSnapshot } from "@/lib/types"

type KeyHandler = (e: KeyboardEvent) => boolean
type OscHandler = (data: string) => boolean | Promise<boolean>

const h = vi.hoisted(() => ({
  platform: "linux",
  selection: "",
  keyHandler: null as KeyHandler | null,
  oscHandlers: new Map<number, OscHandler>(),
  pasted: [] as string[],
  askedAfterDispose: 0,
  // While set, xterm "has not parsed" what was written: callbacks wait.
  holdParse: false,
  parsed: [] as (() => void)[],
  snapshot: vi.fn(),
  write: vi.fn(async () => {}),
  handlers: new Map<string, (event: TerminalEvent) => void>(),
  toast: vi.fn(),
}))

vi.mock("sonner", () => ({ toast: h.toast }))
vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, args?: Record<string, string>) =>
    args ? `${key} ${JSON.stringify(args)}` : key,
}))
vi.mock("@/contexts/tab-context", () => ({
  useTabStore: (
    select: (s: { tabs: never[]; activeTabId: string | null }) => unknown
  ) => select({ tabs: [], activeTabId: null }),
}))
vi.mock("@/lib/api", () => ({
  terminalSnapshot: h.snapshot,
  terminalSpawn: vi.fn(async () => {}),
  terminalWrite: h.write,
  terminalResize: vi.fn(async () => {}),
  terminalKill: vi.fn(async () => {}),
}))
vi.mock("@/lib/platform", () => ({
  subscribe: async (channel: string, cb: (event: TerminalEvent) => void) => {
    h.handlers.set(channel, cb)
    return () => {
      h.handlers.delete(channel)
    }
  },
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
vi.mock("@/hooks/use-platform", () => ({ detectPlatform: () => h.platform }))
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
    parser = {
      registerOscHandler(ident: number, handler: OscHandler) {
        h.oscHandlers.set(ident, handler)
        return {
          dispose() {
            h.oscHandlers.delete(ident)
          },
        }
      },
    }
    textarea = document.createElement("textarea")
    disposed = false
    loadAddon() {}
    open(el: HTMLElement) {
      // xterm 自己的那层元素：鼠标事件是落在它上面的，键盘焦点在里面的 textarea 上。
      const screenEl = document.createElement("div")
      screenEl.className = "xterm"
      screenEl.appendChild(this.textarea)
      el.appendChild(screenEl)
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
    onSelectionChange() {
      return { dispose() {} }
    }
    hasSelection() {
      if (this.disposed) h.askedAfterDispose++
      return h.selection.length > 0
    }
    getSelection() {
      return h.selection
    }
    getSelectionPosition() {
      return undefined
    }
    clearSelection() {
      h.selection = ""
    }
    paste(text: string) {
      h.pasted.push(text)
    }
    // 和真的 xterm 一样：写进来的先排队，解析在后；解析到 OSC 就调处理函数。
    write(data: string, parsed?: () => void) {
      const parse = () => {
        for (const m of data.matchAll(/\x1b\](\d+);([^\x07]*)\x07/g)) {
          void h.oscHandlers.get(Number(m[1]))?.(m[2])
        }
        parsed?.()
      }
      if (h.holdParse) h.parsed.push(parse)
      else parse()
    }
    reset() {}
    resize() {}
    dispose() {
      this.disposed = true
      this.textarea.parentElement?.remove()
    }
    focus() {
      this.textarea.focus()
    }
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

const OUTPUT = "terminal://output/terminal-1"

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64")
}

function osc52(payload: string): string {
  return `\x1b]52;c;${payload}\x07`
}

function snapshot(patch: Partial<TerminalSnapshot>): TerminalSnapshot {
  return {
    alive: true,
    exists: true,
    data: "",
    seq: 1,
    generation: "g1",
    ...patch,
  } as TerminalSnapshot
}

const clipboard = {
  readText: vi.fn<() => Promise<string>>(),
  writeText: vi.fn<(text: string) => Promise<void>>(),
}

function stubClipboard(value: unknown) {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value })
}

beforeEach(() => {
  h.platform = "linux"
  h.selection = ""
  h.keyHandler = null
  h.oscHandlers.clear()
  h.pasted = []
  h.askedAfterDispose = 0
  h.holdParse = false
  h.parsed = []
  h.handlers.clear()
  h.snapshot
    .mockReset()
    .mockResolvedValue({ alive: false, exists: false } as TerminalSnapshot)
  h.write.mockClear()
  h.toast.mockReset()
  clipboard.readText.mockReset().mockResolvedValue("")
  clipboard.writeText.mockReset().mockResolvedValue(undefined)
  stubClipboard(clipboard)
})

afterEach(() => {
  stubClipboard(undefined)
})

async function mountTerminal(
  extra: Partial<Parameters<typeof TerminalView>[0]> = {}
) {
  const view = render(<TerminalView {...props} {...extra} />)
  await waitFor(() => expect(h.keyHandler).not.toBeNull())
  await waitFor(() => expect(h.handlers.has(OUTPUT)).toBe(true))
  // 让 init() 里剩下的 await（快照、spawn）走完。
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return view
}

function emitOutput(data: string, seq = 100) {
  act(() => {
    h.handlers.get(OUTPUT)?.({ data, seq, generation: "g1" } as TerminalEvent)
  })
}

function focusTerminal() {
  const textarea = document.querySelector<HTMLElement>(".xterm textarea")
  if (!textarea) throw new Error("找不到终端的输入框")
  act(() => textarea.focus())
}

function keydown(init: Partial<KeyboardEvent>) {
  const handler = h.keyHandler
  if (!handler) throw new Error("没有挂上按键处理")
  const preventDefault = vi.fn()
  const passed = handler({
    type: "keydown",
    isComposing: false,
    key: "",
    code: "",
    altKey: false,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    preventDefault,
    ...init,
  } as unknown as KeyboardEvent)
  return { passed, preventDefault }
}

function surfaceOf(container: HTMLElement): HTMLElement {
  const surface = container.querySelector<HTMLElement>(
    "[data-terminal-surface]"
  )
  if (!surface) throw new Error("找不到终端区域")
  return surface
}

describe("TerminalView Ctrl+V 粘贴", () => {
  it("Windows / Linux：Ctrl+V 不交给 xterm（不发 0x16），也不取消按键，留给浏览器触发 paste", async () => {
    await mountTerminal()
    const { passed, preventDefault } = keydown({
      key: "v",
      code: "KeyV",
      ctrlKey: true,
    })
    expect(passed).toBe(false)
    expect(preventDefault).not.toHaveBeenCalled()
    expect(h.write).not.toHaveBeenCalled()
  })

  it("macOS：Ctrl+V 照旧交给终端", async () => {
    h.platform = "macos"
    await mountTerminal()
    const { passed } = keydown({ key: "v", code: "KeyV", ctrlKey: true })
    expect(passed).toBe(true)
  })

  it("输入法组字时不接管", async () => {
    await mountTerminal()
    const { passed } = keydown({
      key: "v",
      code: "KeyV",
      ctrlKey: true,
      isComposing: true,
    })
    expect(passed).toBe(true)
  })
})

describe("TerminalView 右键菜单粘贴", () => {
  it("菜单里有「粘贴」，没选中也能点，点了把剪贴板交给 xterm 的 paste", async () => {
    clipboard.readText.mockResolvedValue("echo hi\n")
    const { container } = await mountTerminal()

    fireEvent.contextMenu(surfaceOf(container))
    const item = await screen.findByRole("menuitem", { name: /^paste/ })
    expect(item).not.toHaveAttribute("aria-disabled")
    fireEvent.click(item)

    await waitFor(() => expect(h.pasted).toEqual(["echo hi\n"]))
    expect(h.toast).not.toHaveBeenCalled()
  })

  it("等权限框的工夫终端换了：不贴进新的那个", async () => {
    let allow: (text: string) => void = () => {}
    clipboard.readText.mockImplementation(
      () => new Promise<string>((resolve) => (allow = resolve))
    )
    const view = await mountTerminal()
    fireEvent.contextMenu(surfaceOf(view.container))
    fireEvent.click(await screen.findByRole("menuitem", { name: /^paste/ }))
    await waitFor(() => expect(clipboard.readText).toHaveBeenCalled())

    view.rerender(<TerminalView {...props} terminalId="terminal-2" />)
    await waitFor(() =>
      expect(h.handlers.has("terminal://output/terminal-2")).toBe(true)
    )
    await act(async () => allow("secret"))

    expect(h.pasted).toEqual([])
  })

  it("读剪贴板被拒绝时提示按 Ctrl+V", async () => {
    clipboard.readText.mockRejectedValue(
      new DOMException("denied", "NotAllowedError")
    )
    const { container } = await mountTerminal()

    fireEvent.contextMenu(surfaceOf(container))
    fireEvent.click(await screen.findByRole("menuitem", { name: /^paste/ }))

    await waitFor(() =>
      expect(h.toast).toHaveBeenCalledWith(
        'pasteUnavailable {"shortcut":"Ctrl+V"}'
      )
    )
    expect(h.pasted).toEqual([])
  })

  it("没有剪贴板接口（http 页面）时同样提示", async () => {
    stubClipboard(undefined)
    const { container } = await mountTerminal()

    fireEvent.contextMenu(surfaceOf(container))
    fireEvent.click(await screen.findByRole("menuitem", { name: /^paste/ }))

    await waitFor(() =>
      expect(h.toast).toHaveBeenCalledWith(
        'pasteUnavailable {"shortcut":"Ctrl+V"}'
      )
    )
  })

  it("macOS 上提示的是 ⌘V", async () => {
    h.platform = "macos"
    stubClipboard(undefined)
    const { container } = await mountTerminal()

    fireEvent.contextMenu(surfaceOf(container))
    fireEvent.click(await screen.findByRole("menuitem", { name: /^paste/ }))

    await waitFor(() =>
      expect(h.toast).toHaveBeenCalledWith('pasteUnavailable {"shortcut":"⌘V"}')
    )
  })
})

describe("TerminalView OSC 52 写剪贴板", () => {
  it("程序请求写剪贴板时写进去，按 UTF-8 解码", async () => {
    await mountTerminal()
    focusTerminal()
    emitOutput(osc52(b64("https://example.test/登录?code=1")))
    await waitFor(() =>
      expect(clipboard.writeText).toHaveBeenCalledWith(
        "https://example.test/登录?code=1"
      )
    )
  })

  it("读取请求不理：不读剪贴板、不写、不给程序回话", async () => {
    await mountTerminal()
    expect(h.oscHandlers.has(52)).toBe(true)
    emitOutput(osc52("?"))
    expect(clipboard.readText).not.toHaveBeenCalled()
    expect(clipboard.writeText).not.toHaveBeenCalled()
    expect(h.write).not.toHaveBeenCalled()
  })

  it("坏的 base64 和超长的内容不写", async () => {
    await mountTerminal()
    expect(h.oscHandlers.has(52)).toBe(true)
    emitOutput(osc52("@@@"))
    emitOutput(osc52("QUFB".repeat(250_001)), 101)
    expect(clipboard.writeText).not.toHaveBeenCalled()
  })

  it("回放历史输出时不再写一次，回放完以后的新请求照常写", async () => {
    h.snapshot.mockResolvedValue(
      snapshot({ data: `old output${osc52(b64("old link"))}` })
    )
    h.holdParse = true
    await mountTerminal({ attach: true })
    expect(h.oscHandlers.has(52)).toBe(true)

    // 回放还没解析完：这时解析到的 OSC 52 是历史里的。
    act(() => {
      for (const parse of h.parsed.splice(0)) parse()
    })
    h.holdParse = false
    expect(clipboard.writeText).not.toHaveBeenCalled()

    focusTerminal()
    emitOutput(osc52(b64("new link")))
    await waitFor(() =>
      expect(clipboard.writeText).toHaveBeenCalledWith("new link")
    )
    expect(clipboard.writeText).toHaveBeenCalledTimes(1)
  })

  it("键盘焦点不在这个终端里时不能写（画布上每张终端卡片都算「正在看」）", async () => {
    await mountTerminal()
    const elsewhere = document.createElement("input")
    document.body.appendChild(elsewhere)
    elsewhere.focus()
    emitOutput(osc52(b64("another card")))
    expect(clipboard.writeText).not.toHaveBeenCalled()

    focusTerminal()
    emitOutput(osc52(b64("focused card")), 101)
    await waitFor(() =>
      expect(clipboard.writeText).toHaveBeenCalledWith("focused card")
    )
    expect(clipboard.writeText).toHaveBeenCalledTimes(1)
    elsewhere.remove()
  })

  it("不是当前正在看的终端不能写", async () => {
    const view = await mountTerminal({ isActive: false })
    expect(h.oscHandlers.has(52)).toBe(true)
    focusTerminal()
    emitOutput(osc52(b64("background tab")))
    expect(clipboard.writeText).not.toHaveBeenCalled()

    view.rerender(<TerminalView {...props} isActive isVisible={false} />)
    emitOutput(osc52(b64("hidden panel")), 101)
    expect(clipboard.writeText).not.toHaveBeenCalled()

    view.rerender(<TerminalView {...props} isActive isVisible />)
    focusTerminal()
    emitOutput(osc52(b64("now visible")), 102)
    await waitFor(() =>
      expect(clipboard.writeText).toHaveBeenCalledWith("now visible")
    )
  })

  it("浏览器因为没有用户操作而拒绝时不报错、不弹提示", async () => {
    const unhandled = vi.fn()
    process.on("unhandledRejection", unhandled)
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    clipboard.writeText.mockRejectedValue(
      new DOMException("no user gesture", "NotAllowedError")
    )
    await mountTerminal()
    focusTerminal()

    for (let i = 0; i < 20; i++) emitOutput(osc52(b64(`link ${i}`)), 100 + i)
    await waitFor(() => expect(clipboard.writeText).toHaveBeenCalledTimes(20))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(h.toast).not.toHaveBeenCalled()
    expect(consoleError).not.toHaveBeenCalled()
    expect(unhandled).not.toHaveBeenCalled()
    process.off("unhandledRejection", unhandled)
    consoleError.mockRestore()
  })
})

describe("TerminalView 程序接管鼠标时右键复制", () => {
  it("有选区时右键不传给 xterm（不会被上报、选区不会被清），菜单里「复制」可用", async () => {
    const { container } = await mountTerminal()
    const screenEl = container.querySelector<HTMLElement>(".xterm")
    if (!screenEl) throw new Error("找不到 xterm 元素")
    const reachedXterm = vi.fn()
    screenEl.addEventListener("mousedown", reachedXterm)
    h.selection = "selected text"

    fireEvent.mouseDown(screenEl, { button: 2 })
    expect(reachedXterm).not.toHaveBeenCalled()

    fireEvent.contextMenu(screenEl)
    const copy = await screen.findByRole("menuitem", { name: "copySelection" })
    expect(copy).not.toHaveAttribute("aria-disabled")
    fireEvent.click(copy)
    await waitFor(() =>
      expect(clipboard.writeText).toHaveBeenCalledWith("selected text")
    )
  })

  it("没选区时右键、有选区时左键照常传给 xterm", async () => {
    const { container } = await mountTerminal()
    const screenEl = container.querySelector<HTMLElement>(".xterm")
    if (!screenEl) throw new Error("找不到 xterm 元素")
    const reachedXterm = vi.fn()
    screenEl.addEventListener("mousedown", reachedXterm)

    fireEvent.mouseDown(screenEl, { button: 2 })
    h.selection = "selected text"
    fireEvent.mouseDown(screenEl, { button: 0 })
    expect(reachedXterm).toHaveBeenCalledTimes(2)
  })

  it("换了终端以后，旧终端的拦截不留在同一块区域上", async () => {
    const view = await mountTerminal()
    view.rerender(<TerminalView {...props} terminalId="terminal-2" />)
    await waitFor(() =>
      expect(h.handlers.has("terminal://output/terminal-2")).toBe(true)
    )
    const screenEl = view.container.querySelector<HTMLElement>(".xterm")
    if (!screenEl) throw new Error("找不到 xterm 元素")
    h.askedAfterDispose = 0

    fireEvent.mouseDown(screenEl, { button: 2 })
    expect(h.askedAfterDispose).toBe(0)
  })
})
