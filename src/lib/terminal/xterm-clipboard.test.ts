import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Terminal } from "@xterm/xterm"
import { decodeOsc52Write } from "@/lib/terminal/osc52"
import {
  isTerminalPasteShortcut,
  keepSelectionOnRightClick,
  pasteClipboardIntoTerminal,
} from "@/lib/terminal/shortcuts"

// These run the real xterm.js (not a mock) in jsdom: they pin down what xterm
// itself does with a right click, Ctrl+V, a paste and OSC 52, which the
// component tests can only assume.

const opened: Terminal[] = []

async function openTerminal() {
  const { Terminal } = await import("@xterm/xterm")
  const host = document.createElement("div")
  document.body.appendChild(host)
  const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true })
  term.open(host)
  opened.push(term)
  const sent: string[] = []
  term.onData((data) => sent.push(data))
  // jsdom has no layout, so xterm cannot turn a pointer position into a cell
  // and would report no mouse event at all. Give it a fixed cell.
  const core = (
    term as unknown as {
      _core: { _mouseService: { getMouseReportCoords: () => unknown } }
    }
  )._core
  core._mouseService.getMouseReportCoords = () => ({
    col: 2,
    row: 1,
    x: 20,
    y: 20,
  })
  return { term, host, sent }
}

function write(term: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => term.write(data, resolve))
}

function mouseDown(term: Terminal, button: number) {
  term.element!.dispatchEvent(
    new MouseEvent("mousedown", { button, bubbles: true, cancelable: true })
  )
}

function stubClipboard(clipboard: unknown) {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: clipboard,
  })
}

beforeEach(() => {
  // jsdom has no canvas; xterm only uses it to measure text and copes with
  // null. Stubbed so jsdom does not log "not implemented" on every open.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
})

afterEach(() => {
  vi.restoreAllMocks()
  for (const term of opened.splice(0)) term.dispose()
  document.body.innerHTML = ""
  stubClipboard(undefined)
})

const MOUSE_ON = "\x1b[?1002h\x1b[?1006h"
const RIGHT_PRESS = /\x1b\[<2;\d+;\d+M/

describe("xterm 实测：程序接管鼠标时右键和选区", () => {
  it("原因：右键被上报给程序，上报算用户输入，xterm 当场清掉选区", async () => {
    const { term, sent } = await openTerminal()
    await write(term, `hello world\r\n${MOUSE_ON}`)
    term.select(0, 0, 5)
    expect(term.getSelection()).toBe("hello")

    mouseDown(term, 2)

    expect(sent.join("")).toMatch(RIGHT_PRESS)
    expect(term.hasSelection()).toBe(false)
  })

  it("不是原因：程序的新输出不清选区", async () => {
    const { term } = await openTerminal()
    await write(term, `hello world\r\n${MOUSE_ON}`)
    term.select(0, 0, 5)

    await write(term, "more output\r\n\x1b[2;1Hrepainted line")

    expect(term.getSelection()).toBe("hello")
  })

  it("修复：有选区时右键不上报，选区留着给菜单复制", async () => {
    const { term, host, sent } = await openTerminal()
    keepSelectionOnRightClick(host, term)
    await write(term, `hello world\r\n${MOUSE_ON}`)
    term.select(0, 0, 5)

    mouseDown(term, 2)

    expect(sent).toEqual([])
    expect(term.getSelection()).toBe("hello")
  })

  it("修复不影响别的：没选区时右键照常上报，左键照常上报", async () => {
    const { term, host, sent } = await openTerminal()
    keepSelectionOnRightClick(host, term)
    await write(term, `hello world\r\n${MOUSE_ON}`)

    mouseDown(term, 2)
    expect(sent.join("")).toMatch(RIGHT_PRESS)

    sent.length = 0
    term.select(0, 0, 5)
    mouseDown(term, 0)
    expect(sent.join("")).toMatch(/\x1b\[<0;\d+;\d+M/)
  })
})

describe("xterm 实测：Ctrl+V", () => {
  function ctrlV(term: Terminal): KeyboardEvent {
    const event = new KeyboardEvent("keydown", {
      key: "v",
      code: "KeyV",
      keyCode: 86,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    term.textarea!.dispatchEvent(event)
    return event
  }

  it("原因：xterm 把 Ctrl+V 变成 0x16 发给程序，并取消按键，浏览器不会粘贴", async () => {
    const { term, sent } = await openTerminal()
    const event = ctrlV(term)
    expect(sent).toEqual(["\x16"])
    expect(event.defaultPrevented).toBe(true)
  })

  it("修复：按键处理认出 Ctrl+V 后放手，不发 0x16，也不取消浏览器的粘贴", async () => {
    const { term, sent } = await openTerminal()
    term.attachCustomKeyEventHandler(
      (e) => !(e.type === "keydown" && isTerminalPasteShortcut(e, false))
    )
    const event = ctrlV(term)
    expect(sent).toEqual([])
    expect(event.defaultPrevented).toBe(false)
  })
})

describe("xterm 实测：右键菜单的粘贴走 xterm 自己的 paste", () => {
  it("bracketed paste 开着时带上括号，换行变成回车", async () => {
    const { term, sent } = await openTerminal()
    await write(term, "\x1b[?2004h")
    stubClipboard({ readText: vi.fn().mockResolvedValue("echo a\r\necho b\n") })

    await expect(pasteClipboardIntoTerminal(term)).resolves.toBe(true)

    expect(sent).toEqual(["\x1b[200~echo a\recho b\r\x1b[201~"])
  })

  it("没开 bracketed paste 时不带括号", async () => {
    const { term, sent } = await openTerminal()
    stubClipboard({ readText: vi.fn().mockResolvedValue("echo a\n") })

    await pasteClipboardIntoTerminal(term)

    expect(sent).toEqual(["echo a\r"])
  })
})

describe("xterm 实测：OSC 52", () => {
  it("解析器把「目标;base64」交给处理函数，BEL 和 ST 结尾都认", async () => {
    const { term, sent } = await openTerminal()
    const seen: (string | null)[] = []
    term.parser.registerOscHandler(52, (data) => {
      seen.push(decodeOsc52Write(data))
      return true
    })
    const hello = Buffer.from("你好", "utf8").toString("base64")

    await write(term, `\x1b]52;c;${hello}\x07`)
    await write(term, `\x1b]52;c;${hello}\x1b\\`)
    await write(term, "\x1b]52;c;?\x07")

    expect(seen).toEqual(["你好", "你好", null])
    // 读取请求不回应。
    expect(sent).toEqual([])
  })
})
