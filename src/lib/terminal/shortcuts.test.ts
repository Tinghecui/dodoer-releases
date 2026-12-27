import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  copyTerminalSelection,
  isTerminalCopyShortcut,
  isTerminalPasteShortcut,
  keepSelectionOnRightClick,
  pasteClipboardIntoTerminal,
} from "@/lib/terminal/shortcuts"
import { copyTextToClipboard } from "@/lib/utils"

vi.mock("@/lib/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/utils")>()),
  copyTextToClipboard: vi.fn().mockResolvedValue(true),
}))

const copyMock = vi.mocked(copyTextToClipboard)

type ShortcutEvent = Parameters<typeof isTerminalCopyShortcut>[0]

function event(overrides: Partial<ShortcutEvent> = {}): ShortcutEvent {
  return {
    key: "C",
    code: "KeyC",
    altKey: false,
    metaKey: false,
    ctrlKey: true,
    shiftKey: true,
    ...overrides,
  }
}

describe("isTerminalCopyShortcut", () => {
  it("claims Ctrl+Shift+C outside macOS", () => {
    expect(isTerminalCopyShortcut(event(), false)).toBe(true)
  })

  it("leaves macOS alone, where ⌘C is the copy key", () => {
    expect(isTerminalCopyShortcut(event(), true)).toBe(false)
  })

  it("rejects every other modifier combination on the C key", () => {
    expect(isTerminalCopyShortcut(event({ shiftKey: false }), false)).toBe(
      false
    )
    expect(isTerminalCopyShortcut(event({ ctrlKey: false }), false)).toBe(false)
    // Windows AltGr is reported as Ctrl+Alt.
    expect(isTerminalCopyShortcut(event({ altKey: true }), false)).toBe(false)
    expect(isTerminalCopyShortcut(event({ metaKey: true }), false)).toBe(false)
  })

  it("rejects other keys", () => {
    expect(
      isTerminalCopyShortcut(event({ key: "V", code: "KeyV" }), false)
    ).toBe(false)
  })

  it("accepts the physical C key on layouts that print something else", () => {
    // Cyrillic layout: the QWERTY C position prints "с" (U+0441).
    expect(
      isTerminalCopyShortcut(event({ key: "С", code: "KeyC" }), false)
    ).toBe(true)
  })

  it("accepts the key that prints c on remapped Latin layouts", () => {
    // Dvorak: c sits on the QWERTY I position.
    expect(
      isTerminalCopyShortcut(event({ key: "C", code: "KeyI" }), false)
    ).toBe(true)
  })
})

describe("copyTerminalSelection", () => {
  function terminal(selection: string) {
    return {
      getSelection: () => selection,
      focus: vi.fn(),
    }
  }

  beforeEach(() => {
    copyMock.mockClear().mockResolvedValue(true)
    document.body.innerHTML = ""
  })

  it("does nothing when there is no selection", async () => {
    const term = terminal("")

    await expect(copyTerminalSelection(term)).resolves.toBe(false)
    expect(copyMock).not.toHaveBeenCalled()
    expect(term.focus).not.toHaveBeenCalled()
  })

  it("copies the selection", async () => {
    const term = terminal("npm run build")

    await expect(copyTerminalSelection(term)).resolves.toBe(true)
    expect(copyMock).toHaveBeenCalledWith("npm run build")
  })

  it("reports a failed write", async () => {
    copyMock.mockResolvedValue(false)

    await expect(copyTerminalSelection(terminal("text"))).resolves.toBe(false)
  })

  it("refocuses the terminal when the copy dropped focus to the body", async () => {
    // What the non-secure-context fallback does: focus a hidden textarea, copy,
    // remove it — which leaves document.activeElement on <body>.
    const helper = document.createElement("textarea")
    document.body.appendChild(helper)
    helper.focus()
    copyMock.mockImplementation(async () => {
      const scratch = document.createElement("textarea")
      document.body.appendChild(scratch)
      scratch.focus()
      scratch.remove()
      return true
    })
    const term = terminal("text")

    await copyTerminalSelection(term)

    expect(document.activeElement).toBe(document.body)
    expect(term.focus).toHaveBeenCalledTimes(1)
  })

  it("keeps focus where the user put it mid-copy", async () => {
    const helper = document.createElement("textarea")
    const elsewhere = document.createElement("input")
    document.body.append(helper, elsewhere)
    helper.focus()
    copyMock.mockImplementation(async () => {
      elsewhere.focus()
      return true
    })
    const term = terminal("text")

    await copyTerminalSelection(term)

    expect(document.activeElement).toBe(elsewhere)
    expect(term.focus).not.toHaveBeenCalled()
  })

  it("leaves focus alone when the clipboard API never touched it", async () => {
    const helper = document.createElement("textarea")
    document.body.appendChild(helper)
    helper.focus()
    const term = terminal("text")

    await copyTerminalSelection(term)

    expect(document.activeElement).toBe(helper)
    expect(term.focus).not.toHaveBeenCalled()
  })
})

describe("isTerminalPasteShortcut", () => {
  const ctrlV = (overrides: Partial<ShortcutEvent> = {}) =>
    event({ key: "v", code: "KeyV", shiftKey: false, ...overrides })

  it("claims Ctrl+V outside macOS", () => {
    expect(isTerminalPasteShortcut(ctrlV(), false)).toBe(true)
  })

  it("leaves macOS alone, where ⌘V pastes and Ctrl+V belongs to the program", () => {
    expect(isTerminalPasteShortcut(ctrlV(), true)).toBe(false)
  })

  it("leaves Ctrl+Shift+V to the browser, which already pastes", () => {
    expect(isTerminalPasteShortcut(ctrlV({ shiftKey: true }), false)).toBe(
      false
    )
  })

  it("rejects other modifier combinations and other keys", () => {
    expect(isTerminalPasteShortcut(ctrlV({ ctrlKey: false }), false)).toBe(
      false
    )
    // Windows AltGr is reported as Ctrl+Alt.
    expect(isTerminalPasteShortcut(ctrlV({ altKey: true }), false)).toBe(false)
    expect(isTerminalPasteShortcut(ctrlV({ metaKey: true }), false)).toBe(false)
    expect(
      isTerminalPasteShortcut(ctrlV({ key: "c", code: "KeyC" }), false)
    ).toBe(false)
  })

  it("accepts the physical V key and the key that prints v", () => {
    // Cyrillic layout: the QWERTY V position prints "м".
    expect(isTerminalPasteShortcut(ctrlV({ key: "м" }), false)).toBe(true)
    // Dvorak: v sits on the QWERTY period position.
    expect(isTerminalPasteShortcut(ctrlV({ code: "Period" }), false)).toBe(true)
  })

  it("leaves another letter printed by the physical V key to the program", () => {
    // Workman prints c there (Ctrl+C is SIGINT), Colemak-DH d, Dvorak k.
    for (const key of ["c", "d", "k", "C"]) {
      expect(isTerminalPasteShortcut(ctrlV({ key }), false)).toBe(false)
    }
  })
})

describe("pasteClipboardIntoTerminal", () => {
  function stubClipboard(clipboard: unknown) {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: clipboard,
    })
  }

  afterEach(() => {
    stubClipboard(undefined)
  })

  it("hands the clipboard text to the terminal's own paste", async () => {
    stubClipboard({ readText: vi.fn().mockResolvedValue("ls -la\npwd") })
    const term = { paste: vi.fn() }

    await expect(pasteClipboardIntoTerminal(term)).resolves.toBe(true)
    expect(term.paste).toHaveBeenCalledWith("ls -la\npwd")
  })

  it("pastes nothing from an empty clipboard, and that is not a failure", async () => {
    stubClipboard({ readText: vi.fn().mockResolvedValue("") })
    const term = { paste: vi.fn() }

    await expect(pasteClipboardIntoTerminal(term)).resolves.toBe(true)
    expect(term.paste).not.toHaveBeenCalled()
  })

  it("reports failure when the user denies the permission", async () => {
    stubClipboard({
      readText: vi
        .fn()
        .mockRejectedValue(new DOMException("denied", "NotAllowedError")),
    })
    const term = { paste: vi.fn() }

    await expect(pasteClipboardIntoTerminal(term)).resolves.toBe(false)
    expect(term.paste).not.toHaveBeenCalled()
  })

  it("reports failure when there is no clipboard API (plain http)", async () => {
    stubClipboard(undefined)
    const term = { paste: vi.fn() }

    await expect(pasteClipboardIntoTerminal(term)).resolves.toBe(false)
    expect(term.paste).not.toHaveBeenCalled()
  })
})

describe("keepSelectionOnRightClick", () => {
  function setup(hasSelection: boolean) {
    document.body.innerHTML = ""
    const surface = document.createElement("div")
    const screenEl = document.createElement("div")
    surface.appendChild(screenEl)
    document.body.appendChild(surface)
    // Stands in for xterm's own mousedown listener, which reports the button
    // to the program.
    const reported = vi.fn()
    screenEl.addEventListener("mousedown", reported)
    const stop = keepSelectionOnRightClick(surface, {
      hasSelection: () => hasSelection,
    })
    const press = (button: number) =>
      screenEl.dispatchEvent(
        new MouseEvent("mousedown", { button, bubbles: true, cancelable: true })
      )
    return { reported, stop, press }
  }

  it("keeps a right click from reaching xterm while text is selected", () => {
    const { reported, press } = setup(true)
    press(2)
    expect(reported).not.toHaveBeenCalled()
  })

  it("lets the right click through when nothing is selected", () => {
    const { reported, press } = setup(false)
    press(2)
    expect(reported).toHaveBeenCalledTimes(1)
  })

  it("never touches the other buttons", () => {
    const { reported, press } = setup(true)
    press(0)
    press(1)
    expect(reported).toHaveBeenCalledTimes(2)
  })

  it("stops guarding once disposed", () => {
    const { reported, stop, press } = setup(true)
    stop()
    press(2)
    expect(reported).toHaveBeenCalledTimes(1)
  })
})
