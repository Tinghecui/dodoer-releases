import { copyTextToClipboard } from "@/lib/utils"

/**
 * The fields of a `KeyboardEvent` the terminal shortcut checks read. Structural
 * so callers — and tests — can pass a plain object.
 */
type TerminalShortcutEvent = Pick<
  KeyboardEvent,
  "key" | "code" | "altKey" | "metaKey" | "ctrlKey" | "shiftKey"
>

/**
 * Ctrl+Shift+C — the copy binding every Windows/Linux terminal emulator uses,
 * because plain Ctrl+C has to stay free for SIGINT (issue #506).
 *
 * Claiming it costs the PTY nothing: xterm.js only maps Ctrl+<letter> to a
 * control character when Shift is *not* held (`evaluateKeyboardEvent`), so this
 * combo already produced no bytes.
 *
 * macOS is excluded — the copy key there is ⌘C, which the webview delivers as a
 * native `copy` event that xterm's own handler already answers.
 *
 * Matches either the physical C key (`code`) or the key that prints c (`key`),
 * so it works both on non-Latin layouts, where the C position prints something
 * else, and on remapped Latin layouts such as Dvorak, where c sits elsewhere.
 * The `!altKey` guard also excludes Windows AltGr, which is reported as
 * Ctrl+Alt.
 */
export function isTerminalCopyShortcut(
  event: TerminalShortcutEvent,
  isMac: boolean
): boolean {
  return (
    !isMac &&
    (event.code === "KeyC" || event.key.toLowerCase() === "c") &&
    event.ctrlKey &&
    event.shiftKey &&
    !event.altKey &&
    !event.metaKey
  )
}

/** The bits of an xterm `Terminal` the copy action needs. */
interface TerminalSelectionSource {
  getSelection(): string
  focus(): void
}

/**
 * Copy the terminal's current selection, then put the keyboard back where it
 * was. Resolves false when nothing was selected or the write failed.
 *
 * The focus dance matters in the web build served over plain HTTP/LAN: there is
 * no `navigator.clipboard` outside a secure context, so `copyTextToClipboard`
 * falls back to a hidden `<textarea>` + `execCommand` — which focuses that
 * textarea and then removes it, dropping focus to `<body>`. Without the restore
 * the terminal goes deaf to typing until the user clicks it again. Only restore
 * when focus actually landed on `<body>`, so a user who clicked elsewhere while
 * the write was in flight keeps the focus they chose.
 */
export async function copyTerminalSelection(
  term: TerminalSelectionSource
): Promise<boolean> {
  const selection = term.getSelection()
  if (!selection) return false

  const activeBefore = document.activeElement
  const copied = await copyTextToClipboard(selection)
  if (
    document.activeElement !== activeBefore &&
    document.activeElement === document.body
  ) {
    term.focus()
  }

  return copied
}

/**
 * Ctrl+V — paste on Windows/Linux.
 *
 * xterm.js turns Ctrl+V into the control character 0x16 and cancels the key,
 * so the browser never fires `paste`. The key handler answers this shortcut by
 * returning false *without* `preventDefault()`: xterm then stays out of it and
 * the browser's own paste lands on xterm's textarea, whose `paste` listener
 * does the bracketing and newline handling. No clipboard-read permission is
 * involved.
 *
 * macOS is excluded: ⌘V already pastes there and Ctrl+V belongs to the
 * program (quoted-insert, vim's visual block). Ctrl+Shift+V is left alone too;
 * the browser already pastes on it. The AltGr guard follows
 * `isTerminalCopyShortcut`.
 *
 * The physical V key counts only when it prints no Latin letter (Cyrillic,
 * Greek, …). On a remapped Latin layout it is some other shortcut: Workman
 * prints c there, and Ctrl+C has to reach the program.
 */
export function isTerminalPasteShortcut(
  event: TerminalShortcutEvent,
  isMac: boolean
): boolean {
  return (
    !isMac &&
    (event.key.toLowerCase() === "v" ||
      (event.code === "KeyV" && !/^[a-z]$/i.test(event.key))) &&
    event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    !event.metaKey
  )
}

/** The bit of an xterm `Terminal` the paste action needs. */
interface TerminalPasteTarget {
  paste(text: string): void
}

/**
 * Paste the system clipboard through xterm's own `paste()`, which keeps
 * bracketed paste and newline handling. For entry points with no native
 * `paste` event (the context menu); the browser asks for permission once.
 *
 * Resolves false when the clipboard cannot be read — permission denied, or no
 * `navigator.clipboard` at all outside a secure context — so the caller can
 * point the user at the keyboard shortcut. An empty clipboard is not a failure.
 */
export async function pasteClipboardIntoTerminal(
  term: TerminalPasteTarget
): Promise<boolean> {
  // Undefined at runtime in non-secure contexts, whatever the DOM types say.
  if (typeof navigator.clipboard?.readText !== "function") return false
  let text: string
  try {
    text = await navigator.clipboard.readText()
  } catch {
    return false
  }
  if (text) term.paste(text)
  return true
}

/**
 * Keep the selection alive across a right click while the program has mouse
 * reporting on (the selection was made with Shift held).
 *
 * xterm reports the right button press to the program, and with any encoding
 * but the legacy one (SGR `?1006h` included) that report counts as user input,
 * on which xterm clears the selection — before `contextmenu` fires, so the
 * menu's Copy finds nothing. While text is selected the press is stopped in
 * the capture phase on `surface`, the element xterm was opened in, so it never
 * reaches xterm's listener. With nothing selected the program still gets its
 * right clicks. Returns a disposer.
 */
export function keepSelectionOnRightClick(
  surface: HTMLElement,
  term: { hasSelection(): boolean }
): () => void {
  const onMouseDown = (event: MouseEvent) => {
    if (event.button === 2 && term.hasSelection()) event.stopPropagation()
  }
  surface.addEventListener("mousedown", onMouseDown, true)
  return () => surface.removeEventListener("mousedown", onMouseDown, true)
}
