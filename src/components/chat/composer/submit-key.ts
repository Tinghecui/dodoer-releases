/**
 * Pure keyboard-decision logic for the composer, extracted so the IME / code
 * block / list precedence can be unit-tested exhaustively without driving a
 * real ProseMirror view (jsdom can't emulate IME composition reliably).
 */

import { isImeCompositionKey } from "@/lib/ime-composition"
import { matchShortcutEvent } from "@/lib/keyboard-shortcuts"

/** The subset of a keydown event the submit decision depends on. */
export interface SubmitKeyEvent {
  key: string
  shiftKey: boolean
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  /** Standard DOM flag: a composition (IME) is in flight. */
  isComposing: boolean
  /** Legacy 229 sentinel some IMEs report on the composition-confirming key. */
  keyCode: number
}

/** Editor context that overrides plain Enter-to-submit with structural Enter. */
export interface SubmitKeyContext {
  /** ProseMirror `view.composing` — composition in flight (second IME signal). */
  composing: boolean
  /** Caret is inside a code block → Enter inserts a newline. */
  inCodeBlock: boolean
  /** Caret is inside a list item → Enter creates/exits the list item. */
  inList: boolean
}

/**
 * Decide whether a keydown should trigger submit. Returns `true` only for a
 * plain Enter (no modifiers), while not composing, and not inside a code block
 * or list. In every other case the editor keeps its default behavior (newline /
 * list split / IME confirm).
 */
export function shouldSubmitOnEnter(
  event: SubmitKeyEvent,
  context: SubmitKeyContext
): boolean {
  if (event.key !== "Enter") return false
  if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) {
    return false
  }
  // IME guard: never submit while a composition is in flight. The Enter that
  // confirms a CJK candidate reports isComposing / keyCode 229 / view.composing.
  if (isImeCompositionKey(event) || context.composing) return false
  // Structural Enter inside code blocks and lists (per the composer design).
  if (context.inCodeBlock || context.inList) return false
  return true
}

/** Configurable submit / newline key bindings (matchShortcutEvent strings). */
export interface ComposerKeyBindings {
  /** Binding that sends the message. Default `"enter"`. */
  submit: string
  /** Binding that inserts a line break instead of sending. Default `"shift+enter"`. */
  newline: string
}

/** 和设备有关的选项。 */
export interface ComposerKeyOptions {
  /**
   * 触屏 + 软键盘（`decideTouchEnterMode` 不是 `desktop`）：不带修饰键的回车
   * 发送，Shift+回车换行；电脑上的发送 / 换行绑定不再管回车。宽屏布局上不带
   * 修饰键的回车在这之前就被输入框拿去换行了。
   */
  touch?: boolean
}

/** 触屏输入框此刻的状态，决定不带修饰键的回车怎么处理。 */
export interface TouchEnterInput {
  /** 主指针是手指（`isPrimaryPointerCoarse()`）。 */
  touch: boolean
  /** 屏幕上是手机布局（`MOBILE_LAYOUT_QUERY`，即 `useIsMobile()`）。 */
  phoneLayout: boolean
  /** 按键这一刻软键盘弹着（`softKeyboardOpenNow()`）；没弹着 = 实体键盘。 */
  softKeyboard: boolean
  /** 这个输入框回车能发送（打开了 `sendOnTouchEnter`，且有发送函数）。 */
  canSend: boolean
}

/**
 * 触屏回车的走法：
 * - `desktop`：和电脑一样，按用户的发送 / 换行绑定走；
 * - `send`：不带修饰键的回车发送（手机布局 + 软键盘，像微信）；
 * - `newline`：不带修饰键的回车一律换行（宽屏布局 + 软键盘，或者不能发送）。
 */
export type TouchEnterMode = "desktop" | "send" | "newline"

export function decideTouchEnterMode(input: TouchEnterInput): TouchEnterMode {
  if (!input.touch) return "desktop"
  // 软键盘没弹出来却在打字：接的是实体键盘，和电脑一样，不分布局。
  if (!input.softKeyboard) return "desktop"
  // 宽屏布局上键盘的回车键（含输入法单独的「换行」键）分不出是不是要发送，
  // 一律换行，发送靠发送按钮；手机布局照旧回车发送，像微信。
  return input.canSend && input.phoneLayout ? "send" : "newline"
}

/** What a keydown should do in the composer, or `null` to keep the editor default. */
export type ComposerKeyAction = "submit" | "newline" | null

/**
 * Generalizes {@link shouldSubmitOnEnter} to the user-configurable submit /
 * newline bindings (`send_message` / `newline_in_message`). Pure, so the
 * precedence is unit-testable without a live view.
 *
 * Precedence:
 * 1. Never act mid-IME-composition (the CJK candidate-confirming Enter).
 * 2. A *bare* Enter inside a code block or list keeps ProseMirror's structural
 *    default (newline / list split) — it is never hijacked into submit or a
 *    forced break, regardless of the bindings.
 * 3. The submit binding wins over the newline binding when both match.
 *
 * The newline binding is resolved explicitly (rather than deferring to the
 * editor keymap) because bindings are free-form and may not correspond to a key
 * ProseMirror binds.
 */
export function decideComposerKey(
  event: SubmitKeyEvent,
  context: SubmitKeyContext,
  bindings: ComposerKeyBindings,
  options: ComposerKeyOptions = {}
): ComposerKeyAction {
  if (isImeCompositionKey(event) || context.composing) return null
  const bareEnter =
    event.key === "Enter" &&
    !event.shiftKey &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey
  if (bareEnter && (context.inCodeBlock || context.inList)) return null

  if (options.touch) {
    // 触屏 + 软键盘：回车发送，像微信；换行靠输入框上的换行按钮或 Shift+回车。
    if (bareEnter) return "submit"
    const shiftEnter =
      event.key === "Enter" &&
      event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    if (shiftEnter) return "newline"
  }

  if (matchShortcutEvent(event, bindings.submit)) {
    // 触屏上绑定在别的键上的发送不触发，带别的修饰键的回车也只换行。
    if (options.touch) return event.key === "Enter" ? "newline" : null
    return "submit"
  }
  if (matchShortcutEvent(event, bindings.newline)) return "newline"
  return null
}
