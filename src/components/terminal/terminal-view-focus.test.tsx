import { act, render, waitFor } from "@testing-library/react"
import type { ReactElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TerminalView } from "./terminal-view"
import type { TerminalEvent } from "@/lib/types"
import {
  markTerminalFocusIntent,
  resetTerminalFocusIntentForTests,
} from "@/lib/terminal-focus-intent"

const h = vi.hoisted(() => ({
  writes: [] as string[],
  resets: 0,
  fits: 0,
  emulators: 0,
  disposed: 0,
  snapshot: vi.fn(),
  spawn: vi.fn(),
  kill: vi.fn(async () => {}),
  write: vi.fn(async () => {}),
  resize: vi.fn(async () => {}),
  // The pane size a fit lands on; null leaves the emulator's size alone.
  pane: null as { cols: number; rows: number } | null,
  // While set, xterm "has not drawn" what was written: parse callbacks wait.
  holdParse: false,
  parsed: [] as (() => void)[],
  fontSize: 12,
  onData: null as ((data: string) => void) | null,
  onResize: null as ((size: { cols: number; rows: number }) => void) | null,
  handlers: new Map<string, (event: TerminalEvent) => void>(),
  waitForRegistration: null as ((channel: string) => Promise<void>) | null,
  ready: null as (() => void) | null,
  focus: 0,
}))

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, args?: { code: number }) =>
    key === "processExitedWithCode"
      ? `Process exited (code ${args?.code})`
      : key,
}))
vi.mock("@/lib/api", () => ({
  terminalSnapshot: h.snapshot,
  terminalSpawn: h.spawn,
  terminalWrite: h.write,
  terminalResize: h.resize,
  terminalKill: h.kill,
}))
vi.mock("@/lib/platform", () => ({
  subscribe: async (channel: string, cb: (event: TerminalEvent) => void) => {
    h.handlers.set(channel, cb)
    if (h.waitForRegistration) await h.waitForRegistration(channel)
    return () => {
      h.handlers.delete(channel)
    }
  },
  onTransportReady: (cb: () => void) => {
    h.ready = cb
    return () => {
      h.ready = null
    }
  },
}))
vi.mock("@/hooks/use-appearance", () => ({
  useZoomLevel: () => ({ zoomLevel: 100 }),
  useTerminalFont: () => ({
    terminalFontStack: "monospace",
    terminalFontSize: h.fontSize,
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
    constructor() {
      h.emulators++
    }
    options = { fontFamily: "", fontSize: 12, theme: {} }
    modes = { applicationCursorKeysMode: false }
    loadAddon(addon: { activate?: (term: unknown) => void }) {
      addon.activate?.(this)
    }
    open() {}
    parser = {
      registerOscHandler() {
        return { dispose() {} }
      },
    }
    attachCustomKeyEventHandler() {}
    // 选中内容发到聊天要用的几样；这里的测试不碰选区。
    buffer = { active: { viewportY: 0 } }
    onSelectionChange() {
      return { dispose() {} }
    }
    onScroll() {
      return { dispose() {} }
    }
    hasSelection() {
      return false
    }
    getSelection() {
      return ""
    }
    getSelectionPosition() {
      return undefined
    }
    clearSelection() {}
    onData(cb: (data: string) => void) {
      h.onData = cb
      return {
        dispose() {
          h.onData = null
        },
      }
    }
    cols = 80
    rows = 24
    resize(cols: number, rows: number) {
      if (cols === this.cols && rows === this.rows) return
      this.cols = cols
      this.rows = rows
      h.writes.push(`<resize ${cols}x${rows}>`)
      h.onResize?.({ cols, rows })
    }
    onResize(cb: (size: { cols: number; rows: number }) => void) {
      h.onResize = cb
      return {
        dispose() {
          h.onResize = null
        },
      }
    }
    write(data: string, parsed?: () => void) {
      if (data) h.writes.push(data)
      if (!parsed) return
      if (h.holdParse) h.parsed.push(parsed)
      else parsed()
    }
    reset() {
      h.resets++
      h.writes.push("<reset>")
    }
    dispose() {
      h.disposed++
    }
    focus() {
      h.focus++
    }
  },
}))
vi.mock("@xterm/addon-ligatures", () => ({ LigaturesAddon: class {} }))
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    term: { resize: (cols: number, rows: number) => void } | null = null
    activate(term: { resize: (cols: number, rows: number) => void }) {
      this.term = term
    }
    fit() {
      h.fits++
      if (h.pane) this.term?.resize(h.pane.cols, h.pane.rows)
    }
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
  attach: true,
}

/** 等 requestAnimationFrame 里排着的回调跑完。 */
async function flushFrames() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50))
  })
}

/** 终端常驻挂在面板区域里，和真实布局一样。 */
function inPanel(node: ReactElement) {
  return <section data-terminal-panel-region="true">{node}</section>
}

describe("TerminalView 什么时候拿焦点（#2451）", () => {
  let outside: HTMLButtonElement

  beforeEach(() => {
    h.focus = 0
    h.snapshot.mockReset()
    h.snapshot.mockResolvedValue({
      exists: false,
      alive: false,
      data: "",
      seq: 0,
      exit_code: null,
      generation: null,
    })
    h.spawn.mockReset()
    h.spawn.mockResolvedValue("terminal-1")
    h.handlers.clear()
    resetTerminalFocusIntentForTests()
    // 侧栏里的会话按钮：用户刚点过它，焦点在它上面。
    outside = document.createElement("button")
    outside.textContent = "seed-data 的会话"
    document.body.appendChild(outside)
  })

  afterEach(() => {
    outside.remove()
  })

  async function mountInactive() {
    const view = render(
      inPanel(<TerminalView {...props} isActive={false} isVisible />)
    )
    await waitFor(() => expect(h.spawn).toHaveBeenCalled())
    await flushFrames()
    h.focus = 0
    return view
  }

  it("切项目让终端变成当前终端、焦点在侧栏时，不把焦点抢进终端", async () => {
    const view = await mountInactive()
    outside.focus()
    view.rerender(inPanel(<TerminalView {...props} isActive isVisible />))
    await flushFrames()
    expect(h.focus).toBe(0)
    expect(document.activeElement).toBe(outside)
  })

  it("面板刚打开时照旧聚焦终端", async () => {
    const view = render(
      inPanel(<TerminalView {...props} isActive isVisible={false} />)
    )
    await waitFor(() => expect(h.spawn).toHaveBeenCalled())
    await flushFrames()
    h.focus = 0
    outside.focus()
    view.rerender(inPanel(<TerminalView {...props} isActive isVisible />))
    await flushFrames()
    expect(h.focus).toBeGreaterThan(0)
  })

  it("切会话后焦点落在页面上（点标签栏、关会话标签、macOS 点侧栏）时也不抢", async () => {
    const view = await mountInactive()
    ;(document.activeElement as HTMLElement | null)?.blur()
    expect(document.activeElement).toBe(document.body)
    view.rerender(inPanel(<TerminalView {...props} isActive isVisible />))
    await flushFrames()
    expect(h.focus).toBe(0)
  })

  it("用户在终端面板里点选了这个终端时照旧聚焦", async () => {
    const view = await mountInactive()
    ;(document.activeElement as HTMLElement | null)?.blur()
    markTerminalFocusIntent("terminal-1")
    view.rerender(inPanel(<TerminalView {...props} isActive isVisible />))
    await flushFrames()
    expect(h.focus).toBeGreaterThan(0)
  })

  it("用户点选的是别的终端时，这个终端不聚焦", async () => {
    const view = await mountInactive()
    markTerminalFocusIntent("terminal-2")
    view.rerender(inPanel(<TerminalView {...props} isActive isVisible />))
    await flushFrames()
    expect(h.focus).toBe(0)
  })
  async function mountActive() {
    const view = render(inPanel(<TerminalView {...props} isActive isVisible />))
    await waitFor(() => expect(h.spawn).toHaveBeenCalled())
    await flushFrames()
    h.focus = 0
    return view
  }

  it("再点已经选中的这个终端时，把光标放回终端（#2657）", async () => {
    await mountActive()
    outside.focus()
    act(() => markTerminalFocusIntent("terminal-1"))
    await flushFrames()
    expect(h.focus).toBeGreaterThan(0)
  })

  it("当前终端不因为点了别的终端而聚焦（#2657）", async () => {
    await mountActive()
    outside.focus()
    act(() => markTerminalFocusIntent("terminal-2"))
    await flushFrames()
    expect(h.focus).toBe(0)
  })

  it("不是当前终端时，点它不会在这里立刻聚焦（#2657）", async () => {
    await mountInactive()
    outside.focus()
    act(() => markTerminalFocusIntent("terminal-1"))
    await flushFrames()
    expect(h.focus).toBe(0)
  })
})
