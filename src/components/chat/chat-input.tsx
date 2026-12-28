"use client"

import type { ConversationFolderPickerOverride } from "@/components/chat/conversation-context-bar"
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { MessageSquareText, Send } from "lucide-react"
import { useTranslations } from "next-intl"
import type {
  AgentType,
  ConnectionStatus,
  PromptCapabilitiesInfo,
  PromptDraft,
  PromptInputBlock,
  SessionConfigOptionInfo,
  SessionModeInfo,
  AvailableCommandInfo,
} from "@/lib/types"
import type { QueuedMessage } from "@/hooks/use-message-queue"
import {
  MessageInput,
  type ComposerInjectContent,
} from "@/components/chat/message-input"
import {
  MessageQueueDisplay,
  type QueueFailedHeadNotice,
} from "@/components/chat/message-queue-display"
import { cn } from "@/lib/utils"
import {
  subscribeComposerFocusRequest,
  takeComposerFocusRequest,
} from "@/lib/composer-focus-request"
import {
  AnsweredByOtherContext,
  isAnsweredByOther,
} from "@/lib/cowork/model-switch"
import { buildSessionSettings, modelBrief } from "@/lib/session-settings"
import { AgentIcon } from "@/components/agent-icon"
import { AnsweredByOtherDot } from "@/components/chat/answered-by-other-dot"
import { GLASS_CARD_CLASS, useGlassRefraction } from "@/components/ui/glass"

// jenny fork: the collapse / expand morph. The composer's outline grows from
// the collapsed bar up to the full card (and back) on one eased height; the
// content cross-fades inside it. Expanding answers the pointer quickly and
// settles softly; collapsing is a touch shorter and eases out of the way.
const COMPOSER_EXPAND_MS = 320
const COMPOSER_COLLAPSE_MS = 260
const COMPOSER_EXPAND_EASE = "cubic-bezier(0.22, 1, 0.36, 1)"
const COMPOSER_COLLAPSE_EASE = "cubic-bezier(0.4, 0, 0.2, 1)"
/** 侧栏点开会话后，等输入框展开、编辑器建好最多等多少帧（约 2 秒）。 */
const COMPOSER_FOCUS_WAIT_FRAMES = 120
/** Height of the collapsed bar (h-12) at 100% zoom. The bar is sized in rem,
 *  so it grows with the interface zoom; the outline follows its measured
 *  height and uses this only until there is one (and in tests). */
const COMPOSER_BAR_PX = 48
/** While it moves, the outline clips to the card's rounded
 *  box: 4px out at the top, just past the 2px outer line, so the card is uncovered
 *  from the bar upwards and never cut square; further out at the sides and
 *  bottom, where nothing pokes out but the card's shadow, so that is not
 *  sliced off into a hard grey band. The corner is the card's (18px, the
 *  sidebar card's radius — jenny fork) plus that 4px. */
const COMPOSER_OUTLINE_CLIP = "inset(-4px -16px -16px round 22px)"
/** How long the pointer may be away before the composer folds: brushing past
 *  its edge never snaps it shut. */
const COMPOSER_LEAVE_DELAY_MS = 220

interface ChatInputProps {
  hasMessages?: boolean
  /** #2450：输入框挂上时接过焦点一次（见 MessageInput 的同名参数）。 */
  takeOverFocus?: boolean
  status: ConnectionStatus | null
  promptCapabilities: PromptCapabilitiesInfo
  defaultPath?: string
  agentName?: string
  onFocus?: () => void
  onSend: (draft: PromptDraft, modeId?: string | null) => void
  onCancel: () => void
  modes?: SessionModeInfo[]
  configOptions?: SessionConfigOptionInfo[]
  modeLoading?: boolean
  configOptionsLoading?: boolean
  selectorsLoading?: boolean
  selectedModeId?: string | null
  onModeChange?: (modeId: string) => void
  onConfigOptionChange?: (configId: string, valueId: string) => void
  agentType?: AgentType | null
  availableCommands?: AvailableCommandInfo[] | null
  /** Pass-through: see `MessageInput.promptSuggestion`. */
  promptSuggestion?: string | null
  attachmentTabId?: string | null
  /** Pass-through: see `MessageInput.contextConversationId`. */
  contextConversationId?: number | null
  /** Pass-through: see `MessageInput`. */
  folderPickerOverride?: ConversationFolderPickerOverride
  draftStorageKey?: string | null
  /** Pass-through: see `MessageInput.getSentHistory`. */
  getSentHistory?: () => string[]
  isActive?: boolean
  /** Show the composer's flowing active-session border. Set only for the active
   *  tab when tiled across multiple sessions; passed through to MessageInput. */
  showActiveFlow?: boolean
  queue?: QueuedMessage[]
  onEnqueue?: (draft: PromptDraft, modeId: string | null) => void
  onQueueReorder?: (items: QueuedMessage[]) => void
  onQueueEdit?: (id: string) => void
  onQueueDelete?: (id: string) => void
  /** jenny fork: send a failed queued item again. */
  onQueueRetry?: (id: string) => void
  /** Cowork fork: send every failed queued item again, in queue order. */
  onQueueRetryAll?: () => void
  /** Cowork fork: why the failed head is stuck and where to fix it; threaded
   *  straight through to the queue list's hint. */
  queueFailedHeadNotice?: QueueFailedHeadNotice | null
  /** Cowork fork（#1006）：排队的消息等智能体启动等了多久（秒），等满
   *  STALE_TARGET_FAIL_MS 才有值；有值时等待提示换成「启动较慢」。 */
  queueSlowWaitSeconds?: number | null
  /** Cowork fork（#1006）：启动较慢时提示旁边的「重新连接」。 */
  onQueueReconnect?: () => void
  /** Insert one queued item into the RUNNING turn over the session's
   *  live-feedback channel (see `MessageQueueDisplayProps.onSteerItem`).
   *  Threaded straight through; present only while a turn is in flight and
   *  the session has a working channel. */
  onQueueSteer?: (id: string) => Promise<void> | void
  editingItemId?: string | null
  editingDraftText?: string | null
  editingDraftBlocks?: PromptInputBlock[] | null
  isEditingQueueItem?: boolean
  onSaveQueueEdit?: (draft: PromptDraft) => void
  onCancelQueueEdit?: () => void
  /** Send the draft into the RUNNING turn over the session's live-feedback
   *  channel. Present only when the session has a working delivery channel
   *  (`useSessionFeedback().steerAvailable`); resolves once recorded, rejects
   *  on any failure (incl. the turn-end race) so MessageInput can run its own
   *  enqueue fallback / draft preservation. `blocks` carries the full draft
   *  when it holds more than plain text (image attachments, file badges);
   *  `text` stays the recorded/display form. Must stay in sync with
   *  `MessageInputProps.onSteer` — the optional second parameter makes a
   *  stale one-arg declaration here assignable, so tsc would NOT catch a
   *  wrapper that silently drops the blocks. */
  onSteer?: (text: string, blocks?: PromptInputBlock[]) => Promise<void>
  /** Which channel `onSteer` rides (`useSessionFeedback().channel`); picks
   *  the composer's honest copy. See `MessageInput`. */
  steerChannel?: "native" | "pull"
  onAddFeedback?: () => void
  feedbackAddDisabled?: boolean
  /**
   * Keep the composer usable even while disconnected. Set for a folderless chat
   * draft: it has no working dir yet (so it never auto-connects), and the FIRST
   * send is precisely what lazily creates its conversation + scratch dir and
   * triggers the connection. Without this the composer would be permanently
   * disabled and the chat could never be started.
   */
  allowOfflineCompose?: boolean
  injectContent?: ComposerInjectContent | null
  onInjectConsumed?: () => void
  /** Drop the input's own horizontal padding when an ancestor already supplies
   *  the gutter (the welcome column wraps this in its own `px-4`). */
  flush?: boolean
  /** Use a taller minimum height for the composer. Set for the welcome
   *  (new-conversation) composer, which sits in a roomy empty state; active and
   *  historical conversations keep the compact default. */
  tall?: boolean
}

// 触摸按下以后，浏览器补发兼容 mousedown 的最长间隔（#1670）。
const TOUCH_COMPAT_MOUSE_MS = 800

// 卡片里自己接管按下的元素：按在这些上面，焦点归它们，不抢到编辑区。
const COMPOSER_OWN_PRESS_SELECTOR =
  'button, a[href], input, textarea, select, label, [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"]), [role="button"], [role="combobox"], [role="menuitem"], [role="option"], [role="listbox"], [role="slider"], [role="checkbox"], [role="switch"], [role="tab"]'

/**
 * 按下这一下要不要把光标放进编辑区（#1038）。
 * 编辑区已经有焦点、按在卡片里的控件上、或者按的是传送门里的内容
 * （弹出菜单在 DOM 上不在卡片里，React 事件却会冒泡上来），都不管。
 * 收起条本身是个按钮，但它就是「点这里开始写」，要算进来。
 */
export function shouldFocusEditorOnPress(
  container: HTMLElement | null,
  target: EventTarget | null
): boolean {
  if (!container || !(target instanceof Element)) return false
  if (!container.contains(target)) return false
  const editor = container.querySelector('[contenteditable="true"]')
  if (editor?.contains(document.activeElement)) return false
  if (target.closest("[data-composer-collapsed-bar]")) return true
  const own = target.closest(COMPOSER_OWN_PRESS_SELECTOR)
  return !own || !container.contains(own)
}

/**
 * 编辑区已经有焦点时，按在卡片里没有控件的空白处（比如底行分支按钮和用量圈
 * 之间）：浏览器默认的 mousedown 会把焦点移到 BODY，接着打的字就丢了（#1706）。
 * 这种按下要取消默认动作，光标留在编辑区。按在编辑区里、控件上、传送门里的内容
 * 都不算。
 */
export function shouldKeepEditorFocusOnPress(
  container: HTMLElement | null,
  target: EventTarget | null
): boolean {
  if (!container || !(target instanceof Element)) return false
  if (!container.contains(target)) return false
  const editor = container.querySelector('[contenteditable="true"]')
  if (!editor?.contains(document.activeElement)) return false
  if (editor.contains(target)) return false
  // 按在文字上（比如排队区的提示）是要按住拖动选中文字，不能取消默认动作。
  // 只有按在不直接带文字的容器上（行与行、按钮与按钮之间的空白）才拦。
  if (hasOwnText(target)) return false
  const own = target.closest(COMPOSER_OWN_PRESS_SELECTOR)
  return !own || !container.contains(own)
}

function hasOwnText(element: Element): boolean {
  for (const node of Array.from(element.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) {
      return true
    }
  }
  return false
}

export const ChatInput = memo(function ChatInput({
  hasMessages = false,
  takeOverFocus = false,
  status,
  promptCapabilities,
  defaultPath,
  agentName,
  onFocus,
  onSend,
  onCancel,
  modes,
  configOptions,
  modeLoading = false,
  configOptionsLoading = false,
  selectorsLoading = false,
  selectedModeId,
  onModeChange,
  onConfigOptionChange,
  agentType,
  availableCommands,
  promptSuggestion,
  attachmentTabId,
  contextConversationId,
  folderPickerOverride,
  draftStorageKey,
  getSentHistory,
  isActive,
  showActiveFlow,
  queue,
  onEnqueue,
  onQueueReorder,
  onQueueEdit,
  onQueueDelete,
  onQueueRetry,
  onQueueRetryAll,
  queueFailedHeadNotice,
  queueSlowWaitSeconds = null,
  onQueueReconnect,
  onQueueSteer,
  editingItemId,
  editingDraftText,
  editingDraftBlocks,
  isEditingQueueItem,
  onSaveQueueEdit,
  onCancelQueueEdit,
  onSteer,
  steerChannel,
  onAddFeedback,
  feedbackAddDisabled,
  allowOfflineCompose = false,
  injectContent,
  onInjectConsumed,
  flush = false,
  tall = false,
}: ChatInputProps) {
  const t = useTranslations("Folder.chat.chatInput")
  const tJenny = useTranslations("JennyFork")
  const isConnected = status === "connected"
  const isPrompting = status === "prompting"
  const isConnecting = status === "connecting"
  // The agent names its slash commands as part of coming up, so until it has
  // the composer's `/` panel shows a loading row rather than refusing to open.
  //
  // `connecting` alone is not the whole wait: the backend emits `connected`
  // EARLY — before session resume/load/new — and only forwards the agent's
  // buffered command list once `selectors_ready` has fired and the conversation
  // loop is running (see `emit_selectors_ready` in acp/connection.rs). Ending
  // the loading state at `connected` would blank the panel again for the whole
  // (often slow) session-init leg. `selectorsLoading` closes exactly that gap
  // and is bounded: `selectors_ready` fires on every establishment path whether
  // or not the agent has any commands, so this can never hang on a spinner.
  const commandsLoading = isConnecting || selectorsLoading
  const containerRef = useRef<HTMLDivElement>(null)
  const collapsedBarRef = useRef<HTMLButtonElement>(null)
  useGlassRefraction(collapsedBarRef, "pane")
  const [hovered, setHovered] = useState(false)
  const leaveTimerRef = useRef<number | null>(null)
  const cancelLeave = useCallback(() => {
    if (leaveTimerRef.current != null) {
      window.clearTimeout(leaveTimerRef.current)
      leaveTimerRef.current = null
    }
  }, [])
  useEffect(() => cancelLeave, [cancelLeave])
  const [focused, setFocused] = useState(false)
  const [hasDraft, setHasDraft] = useState(false)
  const [wasPrompting, setWasPrompting] = useState(isPrompting)
  const onDraftChange = useCallback((hasDraft: boolean) => {
    setHasDraft(hasDraft)
    if (hasDraft) setFocused(true)
  }, [])
  if (wasPrompting !== isPrompting) {
    setWasPrompting(isPrompting)
    if (wasPrompting) {
      setFocused(hasDraft)
      setHovered(false)
    }
  }
  // jenny fork: the model line on the folded bar.
  const settings = useMemo(
    () =>
      buildSessionSettings({
        configOptions: configOptions ?? [],
        modes: [],
        currentModeId: null,
        modeTitle: "",
      }),
    [configOptions]
  )
  const brief = useMemo(() => modelBrief(settings), [settings])
  const lastByOther = useContext(AnsweredByOtherContext)
  const answeredByOther = settings.some((setting) =>
    isAnsweredByOther(setting, lastByOther)
  )

  const collapsed =
    hasMessages &&
    !isPrompting &&
    !isConnecting &&
    !hovered &&
    !focused &&
    // jenny fork: unsent text keeps the composer open, so a click elsewhere
    // never folds a draft out of sight.
    !hasDraft &&
    !isEditingQueueItem &&
    !injectContent &&
    !queue?.length

  useEffect(() => {
    if (collapsed) {
      // Enter leaves the editor focused after sending. A completed turn must
      // release that stale focus as well as the space occupied by the editor.
      const active = document.activeElement
      if (
        active instanceof HTMLElement &&
        containerRef.current?.contains(active)
      ) {
        active.blur()
      }
    }
  }, [collapsed])

  useEffect(() => {
    const handleOutsidePress = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setFocused(false)
      }
    }
    document.addEventListener("pointerdown", handleOutsidePress)
    return () => document.removeEventListener("pointerdown", handleOutsidePress)
  }, [])

  // The morph. While collapsed or moving, the body is pinned to the bottom of
  // an outline whose height is animated — from the bar's height to the body's
  // own (measured) height — and clipped to it; only the outline's height
  // changes, so the editor inside never reflows mid-animation. Once expanded
  // and settled, the outline lets go (height auto, nothing clipped): the body
  // grows with its text, and the slash-command menu that opens above the
  // editor is not cut off.
  const outlineRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const [bodyHeight, setBodyHeight] = useState(0)
  // jenny fork: the bar's real height. `h-12` is 3rem, which the interface
  // zoom scales (it sets the root font size); a fixed 48px outline sliced the
  // top of a zoomed bar off, frame and corners included.
  const [barHeight, setBarHeight] = useState(0)
  useLayoutEffect(() => {
    const body = bodyRef.current
    const bar = collapsedBarRef.current
    if (!body || !bar) return
    const measure = () => {
      setBodyHeight(body.offsetHeight)
      setBarHeight(bar.offsetHeight)
    }
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(body)
    observer.observe(bar)
    return () => observer.disconnect()
  }, [])
  const barPx = barHeight || COMPOSER_BAR_PX
  // What the outline is sized for. It trails `collapsed` by one layout pass
  // on the way down, so a settled outline is first pinned to its pixel
  // height and the shrink has a number to start from.
  const [shownCollapsed, setShownCollapsed] = useState(collapsed)
  const [settled, setSettled] = useState(!collapsed)
  if (collapsed && settled) setSettled(false)
  useLayoutEffect(() => {
    if (collapsed === shownCollapsed) return
    // Flush the pinned height before aiming at the new one: the second pass
    // is the point, so the transition has a start value.
    void outlineRef.current?.offsetHeight
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setShownCollapsed(collapsed)
  }, [collapsed, shownCollapsed])
  useEffect(() => {
    if (collapsed || shownCollapsed || settled) return
    const timer = window.setTimeout(() => setSettled(true), COMPOSER_EXPAND_MS)
    return () => window.clearTimeout(timer)
  }, [collapsed, shownCollapsed, settled])
  // jenny fork: folded and at rest, the hidden body needs no clipping; the
  // clip goes, so the bar's shadow fades out above it uncut.
  const [folded, setFolded] = useState(collapsed)
  if (!collapsed && folded) setFolded(false)
  useEffect(() => {
    if (!collapsed || !shownCollapsed || folded) return
    const timer = window.setTimeout(() => setFolded(true), COMPOSER_COLLAPSE_MS)
    return () => window.clearTimeout(timer)
  }, [collapsed, shownCollapsed, folded])
  const outlineHeight = settled
    ? undefined
    : shownCollapsed
      ? barPx
      : Math.max(barPx, bodyHeight)

  // #1652：刚展开时编辑区可能还在过渡里、一时聚焦不了，focus() 会落空。
  // 所以每帧试一次，直到光标真的进了编辑区；最多试到展开动画走完为止。
  // 焦点被用户放到了输入框以外的地方、或者又收起了，就不再抢。
  const focusFrameRef = useRef<number | null>(null)
  const cancelFocusRetry = useCallback(() => {
    if (focusFrameRef.current != null) {
      cancelAnimationFrame(focusFrameRef.current)
      focusFrameRef.current = null
    }
  }, [])
  useEffect(() => cancelFocusRetry, [cancelFocusRetry])
  // 点了输入框以外的地方（输入框跟着收起）：还在排着的聚焦重试作废，免得过后
  // 输入框因为别的原因展开时把光标抢回来（#2451）。
  useEffect(() => {
    const cancelOnOutsidePress = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        cancelFocusRetry()
      }
    }
    document.addEventListener("pointerdown", cancelOnOutsidePress)
    return () =>
      document.removeEventListener("pointerdown", cancelOnOutsidePress)
  }, [cancelFocusRetry])
  // immediate：先同步试一次（手势里直接 focus，手机才弹软键盘），不行再按帧重试。
  // waitForEditor：还没展开、编辑器还没建好时也接着等（侧栏刚点开的会话，#2451），
  // 最多等 COMPOSER_FOCUS_WAIT_FRAMES 帧。
  const expandAndFocus = (immediate = false, waitForEditor = false) => {
    setFocused(true)
    cancelFocusRetry()
    // 按下时焦点在哪：手机上点过、滑过消息列表，焦点就留在列表上。用户点的是
    // 输入框，这个焦点要拿过来；只有之后用户又把焦点放到了别处，才不再抢。
    // 以前一律不抢，iOS 上点收起条只展开、不出键盘，得再点一次。
    const pressedFrom = document.activeElement
    let framesLeft = waitForEditor
      ? COMPOSER_FOCUS_WAIT_FRAMES
      : Math.ceil(COMPOSER_EXPAND_MS / 16) + 4
    // 展开过一次以后又收起了（用户点了别处、失了焦点），就不再等。
    let sawExpanded = false
    const retry = () => {
      framesLeft -= 1
      if (framesLeft > 0) focusFrameRef.current = requestAnimationFrame(attempt)
    }
    const attempt = () => {
      focusFrameRef.current = null
      const container = containerRef.current
      if (container?.dataset.composerState !== "expanded") {
        if (waitForEditor && !sawExpanded) retry()
        return
      }
      sawExpanded = true
      const editor = container.querySelector<HTMLElement>(
        '[contenteditable="true"]'
      )
      if (editor?.contains(document.activeElement)) return
      if (!editor) {
        if (waitForEditor) retry()
        return
      }
      const active = document.activeElement
      if (
        active &&
        active !== document.body &&
        active !== pressedFrom &&
        !container.contains(active)
      )
        return
      editor.focus()
      if (editor.contains(document.activeElement)) return
      retry()
    }
    if (immediate) attempt()
    else focusFrameRef.current = requestAnimationFrame(attempt)
  }
  const expandAndFocusRef = useRef(expandAndFocus)
  useLayoutEffect(() => {
    expandAndFocusRef.current = expandAndFocus
  })

  // #2451：从侧栏点开这个会话时，光标进输入框（收起的输入框跟着展开），
  // 切过去就能直接打字。只认点给这个标签的那一次请求。
  useEffect(() => {
    if (!isActive || !attachmentTabId) return
    const take = () => {
      if (takeComposerFocusRequest(attachmentTabId)) {
        expandAndFocusRef.current(false, true)
      }
    }
    take()
    const unsubscribe = subscribeComposerFocusRequest((tabId) => {
      if (tabId === attachmentTabId) take()
    })
    return () => {
      unsubscribe()
      // 切走了（或卸载）：还在等编辑器的那次聚焦作废，不能过后把光标抢回这个
      // 已经不是当前的输入框。
      cancelFocusRetry()
    }
  }, [isActive, attachmentTabId, cancelFocusRetry])

  // #1670：手指点一下，浏览器在 pointerup/touchend 之后还会补发一次兼容的
  // mousedown/click。那时收起条已经 pointer-events-none，补发的 mousedown 落在
  // 展开后编辑区以外不能聚焦的地方，默认动作会把光标从编辑区拿走，落到 BODY。
  // 所以记下这次触摸按下的时间，挡掉紧跟着补发的那一下 mousedown。
  const touchPressAtRef = useRef<number | null>(null)

  // Active/historical conversations dock the composer at the very bottom of the
  // message list. The attached folder/branch selector row now sits at the
  // composer's bottom edge, so the docked composer keeps only a tight bottom gap
  // (pb-1) — matching the row's own `pt-1` top gap, so the selectors read as
  // evenly spaced above and below rather than floating over a wide margin. The
  // welcome/draft composer (`flush`) uses the same pb-1 but supplies its own
  // px-4 gutter.
  return (
    <div
      ref={containerRef}
      data-composer-state={collapsed ? "collapsed" : "expanded"}
      // Collapsed, the composer keeps its shape and its full width: a rounded
      // input-sized bar, so it is clear where to rest the pointer. Expanding
      // grows the same box in height; collapsing waits a beat first, so
      // brushing past the edge does not snap it shut.
      // Liquid Glass: docked, the composer is 12px wider than the text column
      // on each side (rows are `px-4` in the same `chat-content-w`, this is
      // `px-1`), collapsed bar included (erratum E2).
      className={cn("pt-0", flush ? "pb-1" : "px-1 pb-1")}
      // #1038（定了）：收起时悬停不再展开，只有点一下、或用键盘切过去才展开。
      // 悬停展开会让收起条被展开后的卡片盖住，按下去点中底行的按钮，光标进不去。
      // hovered 只管「已经展开了，鼠标移开要等一会儿才收」。
      onMouseEnter={() => {
        cancelLeave()
        if (!collapsed) setHovered(true)
      }}
      // 点开以后鼠标没出过框，不会再有 mouseenter，这里补记一下还停在上面。
      onMouseMove={() => {
        if (!collapsed && !hovered) setHovered(true)
      }}
      onMouseLeave={() => {
        cancelLeave()
        leaveTimerRef.current = window.setTimeout(() => {
          leaveTimerRef.current = null
          setHovered(false)
        }, COMPOSER_LEAVE_DELAY_MS)
      }}
      onFocusCapture={() => {
        if (collapsed) expandAndFocus()
        else setFocused(true)
      }}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          setFocused(false)
      }}
      onContextMenu={(event) => event.stopPropagation()}
      // Touch and pen open a context menu from a LONG PRESS, which Radix arms on
      // pointerdown — and the whole conversation panel (composer included) sits
      // inside its own context-menu trigger. Without this, a slow tap on any
      // composer control (the agent icon, the send button, …) pops the
      // conversation menu. Mouse presses keep bubbling, so the panel's
      // selection bookkeeping is untouched; the composer's OWN context menu
      // still arms, since its trigger is nested below this wrapper.
      onPointerDown={(event) => {
        // #1038：鼠标移上去时输入框就已经展开，按下时 collapsed 早是 false。
        // 所以不看 collapsed，看编辑区有没有焦点：没有、且按的不是卡片里的
        // 某个控件（收起条除外），就把光标放进编辑区，不然接着打的字会丢。
        const focusEditor = shouldFocusEditorOnPress(
          containerRef.current,
          event.target
        )
        if (focusEditor) expandAndFocus()
        else setFocused(true)
        // #1706：光标已经在编辑区，按的是卡片里的空白，也不能让光标跑掉。
        // 鼠标在这里取消（取消 pointerdown 后不再补发 mousedown）；
        // 触屏交给下面补发的 mousedown 去取消。
        const keepFocus =
          !focusEditor &&
          shouldKeepEditorFocusOnPress(containerRef.current, event.target)
        if (keepFocus && event.pointerType === "mouse") event.preventDefault()
        touchPressAtRef.current =
          (focusEditor || keepFocus) && event.pointerType !== "mouse"
            ? Date.now()
            : null
        if (event.pointerType !== "mouse") event.stopPropagation()
      }}
      onPointerUp={(event) => {
        // 手指抬起时还在手势里，直接 focus 一次，手机上才弹得出软键盘；
        // 光标已经在编辑区时 expandAndFocus 什么也不做。
        if (event.pointerType !== "mouse" && touchPressAtRef.current != null)
          expandAndFocus(true)
      }}
      onMouseDown={(event) => {
        const pressedAt = touchPressAtRef.current
        if (pressedAt == null) return
        touchPressAtRef.current = null
        if (Date.now() - pressedAt > TOUCH_COMPAT_MOUSE_MS) return
        const target = event.target
        if (!(target instanceof Element)) return
        const own = target.closest(COMPOSER_OWN_PRESS_SELECTOR)
        if (own && own !== collapsedBarRef.current) return
        event.preventDefault()
      }}
    >
      {/* The outline: sized for the bar while collapsed, for the body while
          open, eased between the two. While it moves it
          clips to its own rounded box — widened by the 2px line both the bar
          and the card draw outside themselves — so the card is uncovered from
          the bar upwards, never cut square. */}
      <div
        ref={outlineRef}
        data-composer-outline=""
        className="relative motion-reduce:transition-none"
        style={{
          height: outlineHeight,
          minHeight: `${barPx}px`,
          clipPath: settled || folded ? undefined : COMPOSER_OUTLINE_CLIP,
          transitionProperty: "height",
          transitionDuration: `${collapsed ? COMPOSER_COLLAPSE_MS : COMPOSER_EXPAND_MS}ms`,
          transitionTimingFunction: collapsed
            ? COMPOSER_COLLAPSE_EASE
            : COMPOSER_EXPAND_EASE,
        }}
      >
        <button
          ref={collapsedBarRef}
          type="button"
          data-composer-collapsed-bar=""
          title={t("sendMessage")}
          aria-label={t("sendMessage")}
          aria-hidden={!collapsed}
          tabIndex={collapsed ? 0 : -1}
          onClick={() => expandAndFocus()}
          style={{ visibility: collapsed ? undefined : "hidden" }}
          className={cn(
            // jenny fork: collapsed, the composer is the same card as when
            // open — the same grey pane glass, frame and corners, only 48px
            // tall — so folding reads as the card getting shorter, not as a
            // white capsule taking its place.
            "lg lg-pane lg-ia absolute inset-x-0 bottom-0 z-10 flex h-12 items-center gap-2.5 rounded-[18px] px-[1.125rem] text-sm text-[var(--ink3)] outline-none",
            GLASS_CARD_CLASS,
            "hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
            "transition-[opacity,visibility,color] motion-reduce:transition-none",
            // Out of the way at once when opening; back in as the outline
            // lands on its height when folding.
            collapsed
              ? "opacity-100 delay-[110ms] duration-[150ms] ease-out"
              : "pointer-events-none opacity-0 duration-[90ms] ease-in"
          )}
        >
          <MessageSquareText
            aria-hidden="true"
            className="size-4 shrink-0 text-muted-foreground"
          />
          <span className="min-w-0 flex-1 truncate text-left">
            {t("sendMessage")}
          </span>
          {/* jenny fork: what a message would go to, and the send button's
              place, so the folded card still reads as the composer. */}
          {agentType || brief ? (
            <span
              data-composer-collapsed-model=""
              className="flex min-w-0 max-w-[45%] shrink items-center gap-1.5 text-xs text-muted-foreground"
            >
              {agentType ? (
                <AgentIcon agentType={agentType} className="size-3.5" />
              ) : null}
              <span className="truncate">
                {[brief?.provider ?? agentName, brief?.model]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
              {answeredByOther ? <AnsweredByOtherDot /> : null}
            </span>
          ) : null}
          <span
            aria-hidden="true"
            data-composer-collapsed-send=""
            className="-mr-2.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground opacity-50"
          >
            <Send className="size-4" />
          </span>
        </button>
        <div
          ref={bodyRef}
          inert={collapsed}
          aria-hidden={collapsed}
          data-composer-body=""
          // Never force `visible`: an inactive tab hides its whole panel with
          // `visibility: hidden`, and an explicit `visible` here would show
          // this composer through it.
          style={{ visibility: collapsed ? "hidden" : undefined }}
          className={cn(
            settled ? "relative" : "absolute inset-x-0 bottom-0",
            "motion-reduce:transition-none",
            // The content fades in as the outline opens (a beat behind it,
            // rising a few pixels) and out before it closes.
            // #1652：展开时 visibility 不跟着过渡（不吃 50ms 的延迟），一展开
            // 编辑区就能聚焦，鼠标移上去马上按下也能把光标放进去；收起时
            // visibility 照旧跟着过渡，等淡出完再藏起来。
            collapsed
              ? "transition-[opacity,translate,visibility] translate-y-1.5 opacity-0 duration-[140ms] ease-in"
              : "transition-[opacity,translate] translate-y-0 opacity-100 delay-[50ms] duration-[220ms] ease-out"
          )}
        >
          <div>
            {queue &&
              queue.length > 0 &&
              // Cowork fork: a failed head is not waiting for the agent — it
              // waits for the user's retry, and the queue's own hint says so.
              // Nor is one left half-edited: it waits for the edit.
              !queue[0].failed &&
              !queue[0].heldEdit &&
              ((!isConnected && !isPrompting) || selectorsLoading) && (
                <div
                  className="flex items-center gap-2 px-1 pb-1 text-xs text-muted-foreground"
                  data-jenny-queue-waiting=""
                >
                  {/* #1006：等太久了说清楚还在等、等了多久，消息照样排着，
                      连上了自动发；给一个手动重连。 */}
                  <span className="min-w-0">
                    {queueSlowWaitSeconds != null
                      ? tJenny("slowToStart", {
                          agent: agentName ?? "Agent",
                          seconds: queueSlowWaitSeconds,
                        })
                      : tJenny("waitingToSend", {
                          agent: agentName ?? "Agent",
                        })}
                  </span>
                  {queueSlowWaitSeconds != null && onQueueReconnect ? (
                    <button
                      type="button"
                      onClick={onQueueReconnect}
                      className="shrink-0 rounded border px-2 py-0.5 font-medium text-foreground transition-colors hover:bg-muted"
                    >
                      {tJenny("slowStartReconnect")}
                    </button>
                  ) : null}
                </div>
              )}
            {queue &&
              queue.length > 0 &&
              onQueueReorder &&
              onQueueEdit &&
              onQueueDelete && (
                <MessageQueueDisplay
                  queue={queue}
                  onReorder={onQueueReorder}
                  onEdit={onQueueEdit}
                  onDelete={onQueueDelete}
                  onRetry={onQueueRetry}
                  onRetryAll={onQueueRetryAll}
                  failedHeadNotice={queueFailedHeadNotice}
                  editingItemId={editingItemId ?? null}
                  onSteerItem={onQueueSteer}
                  steerChannel={steerChannel}
                />
              )}
            <MessageInput
              onDraftChange={onDraftChange}
              suppressAutoFocus={hasMessages}
              takeOverFocus={takeOverFocus}
              onSend={onSend}
              promptCapabilities={promptCapabilities}
              onFocus={onFocus}
              defaultPath={defaultPath}
              disabled={
                // jenny fork: with a queue to hold it, a message sent before the
                // agent is ready waits there instead of the send button locking.
                allowOfflineCompose || onEnqueue
                  ? false
                  : (!isConnected && !isPrompting) || selectorsLoading
              }
              isPrompting={isPrompting}
              onCancel={onCancel}
              modes={modes}
              configOptions={configOptions}
              modeLoading={modeLoading}
              configOptionsLoading={configOptionsLoading}
              selectedModeId={selectedModeId}
              onModeChange={onModeChange}
              onConfigOptionChange={onConfigOptionChange}
              agentType={agentType}
              availableCommands={availableCommands}
              promptSuggestion={promptSuggestion}
              commandsLoading={commandsLoading}
              attachmentTabId={attachmentTabId}
              contextConversationId={contextConversationId}
              folderPickerOverride={folderPickerOverride}
              draftStorageKey={draftStorageKey}
              getSentHistory={getSentHistory}
              isActive={isActive}
              showActiveFlow={showActiveFlow}
              onEnqueue={onEnqueue}
              editingItemId={editingItemId}
              editingDraftText={editingDraftText}
              editingDraftBlocks={editingDraftBlocks}
              isEditingQueueItem={isEditingQueueItem}
              onSaveQueueEdit={onSaveQueueEdit}
              onCancelQueueEdit={onCancelQueueEdit}
              onSteer={onSteer}
              steerChannel={steerChannel}
              onAddFeedback={onAddFeedback}
              feedbackAddDisabled={feedbackAddDisabled}
              injectContent={injectContent}
              onInjectConsumed={onInjectConsumed}
              placeholder={
                isConnecting
                  ? t("connecting")
                  : isPrompting
                    ? t("agentResponding", { agent: agentName ?? "Agent" })
                    : t("sendMessage")
              }
              // Cowork: one name for the textbox whatever the hint above says.
              // It used to be the hint itself, so the box was renamed every
              // time a turn started or the agent reconnected, and a lookup by
              // name (assistive tech, the AI QA tester) lost it mid-session.
              ariaLabel={t("sendMessage")}
              // The floor goes through `tall`, not through a `min-h-*` here: the box
              // and its editable area carry two halves of the same number, and only
              // MessageInput knows the action row that divides them.
              tall={tall}
              className="max-h-60"
            />
          </div>
        </div>
      </div>
    </div>
  )
})

ChatInput.displayName = "ChatInput"
