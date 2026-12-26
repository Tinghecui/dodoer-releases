/**
 * OSC 52 — a program asking the terminal to put text on the clipboard
 * (`ESC ] 52 ; <targets> ; <base64> BEL`). Claude Code's "press c to copy the
 * login link" is this.
 *
 * Only writes are honoured. A read request (payload `?`) would hand the
 * clipboard to whatever is running in the terminal, so it gets no answer.
 */

/** Longest base64 payload a write may carry (about 750 KB of text). */
export const OSC52_MAX_BASE64_LENGTH = 1_000_000

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

/** C0 and C1 control characters and DEL, except tab, LF and CR. */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g

/**
 * The text an OSC 52 sequence asks to put on the clipboard, or null when there
 * is nothing to write: a read request, no payload, malformed base64, or a
 * payload over the limit. `data` is what xterm's parser hands an OSC handler:
 * everything after `52;`.
 *
 * The targets before the `;` (`c`, `p`, `s`, …) are not looked at — a browser
 * has one clipboard. The bytes are decoded as UTF-8.
 *
 * Control characters are dropped: xterm pastes text as it is, so an
 * `ESC [ 201 ~` a program planted here would end bracketed paste early and
 * have the shell run what follows.
 */
export function decodeOsc52Write(data: string): string | null {
  const separator = data.indexOf(";")
  if (separator < 0) return null
  const payload = data.slice(separator + 1)
  if (!payload || payload === "?") return null
  if (payload.length > OSC52_MAX_BASE64_LENGTH) return null
  if (!BASE64.test(payload)) return null
  let binary: string
  try {
    binary = atob(payload)
  } catch {
    return null
  }
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
  return new TextDecoder().decode(bytes).replace(CONTROL, "") || null
}

/**
 * Write to the clipboard on a program's behalf. Resolves false instead of
 * throwing: a browser refuses a write that no user gesture stands behind, a
 * program may ask many times, and none of that is worth an error per request.
 *
 * Deliberately not `copyTextToClipboard`: its `execCommand` fallback moves
 * focus to a scratch textarea, which must not happen under a user who is
 * typing — and without a gesture it would fail anyway.
 */
export async function writeClipboardForProgram(text: string): Promise<boolean> {
  // Undefined at runtime in non-secure contexts, whatever the DOM types say.
  if (typeof navigator.clipboard?.writeText !== "function") return false
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}
