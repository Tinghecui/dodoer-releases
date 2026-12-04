/**
 * 新建会话后马上打字的「接键框」（#1302）。
 *
 * 点「新建会话」或按 Ctrl+T 只是往标签状态里加一个草稿标签，新输入框要等
 * React 渲染、Tiptap 编辑器晚一拍建好（immediatelyRender: false）、再下一帧才
 * 拿到焦点。这几帧里焦点还在侧栏按钮、消息区这些不可编辑的元素上，打的字被
 * 浏览器直接丢掉。
 *
 * 这里在用户点击 / 按键的同一个事件里，同步放一个屏幕外的透明 textarea 并
 * 聚焦它，收下这段时间打的所有字（包括输入法上屏）；新输入框准备好时用
 * `takeComposerTypeahead(tabId, …)` 把字拿走、插进编辑器。
 *
 * - 交字时接键框还在、还拿着焦点：输入框在回调里先把焦点同步拿过去、插字，
 *   之后才撤接键框，中间没有一帧焦点落到页面上（那一帧打的字会丢）。回调
 *   返回 false（输入框这会儿拿不到焦点）就不撤，接着收字，下次再来拿。
 * - 按发送键（用户设置的「发送消息」，默认回车）不换行，记下按的时候打到了
 *   哪个字（`submitAt`），交给输入框时一起给它：输入框插完字照常发送这一段，
 *   之后打的留在输入框里（用户按了发送就是要发，不能让他以为发了其实没发）。
 *   「换行」键在接键框里换行；输入法组合中的回车两样都不算。
 * - 不按时间撤：新输入框准备得再慢，这期间打的字也接着收，直到输入框来拿。
 * - 按 Esc、鼠标点了别处，接键框撤掉（Esc 把焦点还回去）；已经收下的字不丢，
 *   记在 `leftovers` 里留给那个标签：那个标签的输入框下次拿到焦点时补进去，
 *   再次给它新建会话时先放回接键框里接着打。
 * - 用户按 Esc、点别处撤掉的，记作「用户不要了」：随后输入框准备好时的自动
 *   聚焦不交字、也不聚焦（不把焦点从用户放的地方抢回来），只挡这一次；字等
 *   用户自己点回输入框时再补。
 * - 正在输入法组合时等 compositionend 再交出去，免得把半截拼音交过去；组合中
 *   被点别处打断、或又新建了一个会话的，也等组合确认（compositionend）再撤、
 *   记下确认后的字。
 */

import { isImeCompositionKey } from "@/lib/ime-composition"
import {
  matchShortcutEvent,
  readShortcutSettings,
} from "@/lib/keyboard-shortcuts"

/**
 * 组合中被点了别处、浏览器一直没发 compositionend 时，最多等多久就撤掉接键框；
 * 这时只记组合开始前的字，不记半截拼音。
 */
export const COMPOSER_TYPEAHEAD_COMPOSITION_GRACE_MS = 500

/** 交字时一起给的：`submitAt` 是用户在接键框里按发送键时打到第几个字，没按为 null。 */
export interface ComposerTypeaheadInfo {
  submitAt: number | null
}

/**
 * 输入框接字的回调。返回 `false` 表示这次没接住（拿不到焦点），字留在接键框
 * （或 leftovers）里，下次再来拿；其他返回值都算接住了。
 */
export type ComposerTypeaheadTake = (
  text: string,
  info: ComposerTypeaheadInfo
) => unknown

interface Catcher {
  tabId: string
  textarea: HTMLTextAreaElement | null
  previousFocus: Element | null
  composing: boolean
  /** 组合开始时 textarea 里已经确认的字。 */
  beforeComposition: string
  /** 组合中被点了别处：等组合确认就撤。 */
  releaseAfterComposition: boolean
  timer: ReturnType<typeof setTimeout> | null
  /** 撤掉接键框以后剩下的字（没撤之前以 textarea.value 为准）。 */
  text: string
  cleanup: (() => void) | null
  /** 正在组合时有人来拿，等 compositionend 再交给它。 */
  pendingTake: ComposerTypeaheadTake | null
  /** 按了发送键时 textarea 里有几个字；没按为 null。撤掉接键框时不留（用户点别处就是不发了）。 */
  submitAt: number | null
  /** 正在交字（回调里输入框拿焦点会触发它自己的聚焦处理再来拿，不能再交一次）。 */
  delivering: boolean
}

let current: Catcher | null = null
/** 接键框撤掉了、还没交给输入框的字，按标签记。 */
const leftovers = new Map<string, string>()
/** 接键框被用户 Esc / 点别处撤掉的标签：下一次自动聚焦不交字、不抢焦点。 */
const dismissed = new Set<string>()
/** 又新建了会话时还在组合的旧接键框，等它的 compositionend 再撤。 */
const orphans = new Set<Catcher>()
const listeners = new Set<(tabId: string) => void>()

function isCoarsePointer(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches
  )
}

function readText(c: Catcher): string {
  return c.textarea ? c.textarea.value : c.text
}

/**
 * 撤掉接键框。`keep` 为真时把字记进 `leftovers` 等那个标签来拿（交出去的时候
 * 为假）。`restoreFocus` 为真时把焦点还给原来的元素。`text` 给了时记它，不记
 * textarea 里现有的（组合没确认就撤时，丢掉半截拼音）。`byUser` 为真表示是
 * 用户 Esc / 点别处撤的，挡掉随后的一次自动聚焦。
 */
function release(
  c: Catcher,
  opts: {
    restoreFocus?: boolean
    keep?: boolean
    text?: string
    byUser?: boolean
  } = {}
) {
  const { restoreFocus = false, keep = true, text, byUser = false } = opts
  if (c.timer) clearTimeout(c.timer)
  c.timer = null
  c.cleanup?.()
  c.cleanup = null
  // 组合被打断时等着的那次交接不会再来了：字进 leftovers，输入框聚焦时来拿。
  c.pendingTake = null
  orphans.delete(c)
  if (current === c) current = null
  const textarea = c.textarea
  if (!textarea) return
  c.text = text ?? textarea.value
  c.textarea = null
  c.composing = false
  c.releaseAfterComposition = false
  if (keep && c.text) {
    const live = current
    if (live && live.tabId === c.tabId && live.textarea) {
      // 同一个标签已经又开了接键框（组合中又新建了一次）：这些字在前面。
      const el = live.textarea
      el.value = c.text + el.value
      el.setSelectionRange(el.value.length, el.value.length)
    } else {
      leftovers.set(c.tabId, (leftovers.get(c.tabId) ?? "") + c.text)
    }
  }
  if (byUser) dismissed.add(c.tabId)
  const hadFocus = document.activeElement === textarea
  textarea.remove()
  if (restoreFocus && hadFocus) {
    const prev = c.previousFocus
    if (prev instanceof HTMLElement && prev.isConnected) {
      prev.focus({ preventScroll: true })
    }
  }
}

/** 交字。回调先跑（接键框还拿着焦点），接住了才撤；没接住返回 false、接键框不动。 */
function deliver(c: Catcher, onText: ComposerTypeaheadTake): boolean {
  const text = readText(c)
  const submitAt =
    c.submitAt === null ? null : Math.min(c.submitAt, text.length)
  c.delivering = true
  let ok: unknown
  try {
    ok = onText(text, { submitAt })
  } finally {
    c.delivering = false
  }
  if (ok === false) return false
  release(c, { keep: false })
  return true
}

/** 按了「发送消息」键吗（不在输入法组合中）。读用户的快捷键设置。 */
function composerKeyAction(e: KeyboardEvent): "submit" | "newline" | null {
  if (isImeCompositionKey(e)) return null
  const shortcuts = readShortcutSettings()
  if (matchShortcutEvent(e, shortcuts.send_message)) return "submit"
  if (matchShortcutEvent(e, shortcuts.newline_in_message)) return "newline"
  return null
}

/**
 * 在用户发起新建会话的同一个事件里调用：立刻把焦点交给接键框，收下新输入框
 * 准备好之前打的字。触屏上不接（聚焦会弹出软键盘，而且新输入框在触屏上也
 * 不自动聚焦）。接键框不按时间撤，等输入框来拿。再次调用会撤掉上一次的接键框，上一次没拿走的字留给它的
 * 标签；同一个标签还有没拿走的字时，先放回新的接键框里，接着往后打。
 */
export function armComposerTypeahead(tabId: string | null | undefined) {
  if (!tabId || typeof document === "undefined") return
  if (isCoarsePointer()) return
  if (current) {
    const prev = current
    if (prev.composing) {
      // 还在组合：textarea 里是半截拼音。新接键框一聚焦，旧的失焦，浏览器会
      // 确认或取消组合并发 compositionend，到那时再撤、记下确认后的字；等不来
      // 就只记组合前的字。
      current = null
      prev.pendingTake = null
      orphans.add(prev)
      if (!prev.releaseAfterComposition) {
        prev.releaseAfterComposition = true
        prev.timer = setTimeout(() => {
          prev.timer = null
          if (orphans.has(prev)) {
            release(prev, { text: prev.beforeComposition })
          }
        }, COMPOSER_TYPEAHEAD_COMPOSITION_GRACE_MS)
      }
    } else {
      release(prev)
    }
  }
  dismissed.delete(tabId)
  const textarea = document.createElement("textarea")
  const left = leftovers.get(tabId)
  if (left) {
    textarea.value = left
    leftovers.delete(tabId)
  }
  textarea.setAttribute("aria-hidden", "true")
  textarea.setAttribute("tabindex", "-1")
  textarea.setAttribute("autocomplete", "off")
  textarea.setAttribute("data-composer-typeahead", tabId)
  // 屏幕外、透明，但不能 display:none / visibility:hidden，否则拿不到焦点。
  Object.assign(textarea.style, {
    position: "fixed",
    top: "0",
    left: "-10000px",
    width: "1px",
    height: "1px",
    opacity: "0",
    pointerEvents: "none",
  })
  const c: Catcher = {
    tabId,
    textarea,
    previousFocus: document.activeElement,
    composing: false,
    beforeComposition: "",
    releaseAfterComposition: false,
    timer: null,
    text: "",
    cleanup: null,
    pendingTake: null,
    submitAt: null,
    delivering: false,
  }
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing || c.composing) return
    if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      release(c, { restoreFocus: true, byUser: true })
      return
    }
    const action = composerKeyAction(e)
    if (action === "submit") {
      // 记下发送到哪个字为止，交给输入框后照常发送（见文件头）。
      e.preventDefault()
      e.stopPropagation()
      c.submitAt = textarea.value.length
      return
    }
    if (action === "newline") {
      e.preventDefault()
      e.stopPropagation()
      const start = textarea.selectionStart ?? textarea.value.length
      const end = textarea.selectionEnd ?? start
      textarea.setRangeText("\n", start, end, "end")
      return
    }
    if (e.key === "Enter") {
      // 别的回车组合：不换行，免得和输入框里的效果不一样。
      e.preventDefault()
      e.stopPropagation()
    }
  }
  const onCompositionStart = () => {
    c.composing = true
    c.beforeComposition = textarea.value
  }
  const onCompositionEnd = () => {
    c.composing = false
    // 这时 textarea 里是确认后的字。点别处以后登记的交接只会是已经拿到焦点
    // 的输入框（用户点回了输入框），直接交给它。
    const take = c.pendingTake
    c.pendingTake = null
    if (take) {
      deliver(c, take)
      return
    }
    // 组合中被点了别处（或又新建了会话）：记下确认后的字再撤。
    if (c.releaseAfterComposition) release(c, { byUser: current === c })
  }
  const onPointerDown = (e: Event) => {
    if (e.target === textarea) return
    if (current !== c) return
    if (c.composing) {
      // 组合中：textarea 里还是半截拼音，点别处让它失焦后浏览器会确认或取消
      // 组合并发 compositionend，到那时再撤。等不来就只记组合前的字。
      if (c.releaseAfterComposition) return
      c.releaseAfterComposition = true
      // 等着的交接不会再来了（用户点了别处，不把焦点抢回输入框）。
      c.pendingTake = null
      c.timer = setTimeout(() => {
        c.timer = null
        if (current === c && c.releaseAfterComposition) {
          release(c, { text: c.beforeComposition, byUser: true })
        }
      }, COMPOSER_TYPEAHEAD_COMPOSITION_GRACE_MS)
      return
    }
    // 用户点了别处：焦点归他点的地方，不抢回来。
    release(c, { byUser: true })
  }
  textarea.addEventListener("keydown", onKeyDown)
  textarea.addEventListener("compositionstart", onCompositionStart)
  textarea.addEventListener("compositionend", onCompositionEnd)
  document.addEventListener("pointerdown", onPointerDown, true)
  document.addEventListener("mousedown", onPointerDown, true)
  c.cleanup = () => {
    textarea.removeEventListener("keydown", onKeyDown)
    textarea.removeEventListener("compositionstart", onCompositionStart)
    textarea.removeEventListener("compositionend", onCompositionEnd)
    document.removeEventListener("pointerdown", onPointerDown, true)
    document.removeEventListener("mousedown", onPointerDown, true)
  }
  document.body.appendChild(textarea)
  textarea.focus({ preventScroll: true })
  textarea.setSelectionRange(textarea.value.length, textarea.value.length)
  current = c
  for (const listener of listeners) listener(tabId)
}

/** 有没有给这个标签接着的字（或正开着的接键框、刚被用户撤掉的记号）。 */
export function hasComposerTypeahead(tabId: string | null | undefined) {
  return (
    !!tabId &&
    (current?.tabId === tabId || leftovers.has(tabId) || dismissed.has(tabId))
  )
}

/**
 * 新输入框准备好时调用：把给这个标签接下的字交给 `onText`（可能是空串），
 * 接住了（没返回 false）再撤掉接键框；没有给这个标签的接键框时不调用，返回 false。正在输入法组合时
 * 等组合结束再交（不能这时把焦点挪走，会打断组合）。`cancel` 在还没交出去时
 * 取消，字继续留着。
 *
 * `focused`：调用方的输入框已经拿到焦点（用户点回了输入框），交字不会挪焦点。
 * 组合中被点了别处、正等组合确认时，只有这种调用方等得到确认后的字；别的
 * （自动聚焦）不再登记，免得把焦点从用户点的地方抢回来，字留进 `leftovers`。
 */
export function takeComposerTypeahead(
  tabId: string | null | undefined,
  onText: ComposerTypeaheadTake,
  opts: { focused?: boolean } = {}
): { claimed: boolean; cancel: () => void } {
  if (!tabId) return { claimed: false, cancel: () => {} }
  const c = current
  if (!c || c.tabId !== tabId) {
    if (dismissed.delete(tabId) && !opts.focused) {
      // 用户刚 Esc / 点别处撤掉：这次自动聚焦不交字、调用方也不聚焦。
      return { claimed: true, cancel: () => {} }
    }
    const left = leftovers.get(tabId)
    if (left === undefined) return { claimed: false, cancel: () => {} }
    leftovers.delete(tabId)
    if (onText(left, { submitAt: null }) === false) {
      // 没接住：字放回去（这期间又攒下的接在后面）。
      leftovers.set(tabId, left + (leftovers.get(tabId) ?? ""))
    }
    return { claimed: true, cancel: () => {} }
  }
  // 交字的回调里又来拿（输入框聚焦触发的）：这次交接已经在进行，不重复交。
  if (c.delivering) return { claimed: true, cancel: () => {} }
  if (c.composing) {
    if (c.releaseAfterComposition && !opts.focused) {
      return { claimed: true, cancel: () => {} }
    }
    c.pendingTake = onText
    return {
      claimed: true,
      cancel: () => {
        if (c.pendingTake === onText) c.pendingTake = null
      },
    }
  }
  deliver(c, onText)
  return { claimed: true, cancel: () => {} }
}

/** 有接键框为某个标签打开时通知（已经准备好的输入框据此立刻来拿）。 */
export function subscribeComposerTypeahead(
  listener: (tabId: string) => void
): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 测试用：撤掉一切。 */
export function resetComposerTypeaheadForTests() {
  if (current) release(current, { keep: false })
  for (const c of [...orphans]) release(c, { keep: false })
  current = null
  leftovers.clear()
  dismissed.clear()
  listeners.clear()
}
