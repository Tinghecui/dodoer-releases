"use client"

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react"
import { type Editor, type JSONContent } from "@tiptap/core"
import { Selection } from "@tiptap/pm/state"
import { EditorContent, useEditor } from "@tiptap/react"
import { exitSuggestion } from "@tiptap/suggestion"

import {
  isPrimaryPointerCoarse,
  useIsCoarsePointer,
} from "@/hooks/use-is-coarse-pointer"
import { useIsMobile } from "@/hooks/use-mobile"
import { softKeyboardOpenNow } from "@/hooks/use-visual-viewport"
import type { HistoryDirection } from "@/lib/composer-history"
import { isImeCompositionKey } from "@/lib/ime-composition"
import { MOBILE_LAYOUT_QUERY } from "@/lib/in-page-navigation"
import {
  NO_KNOWN_INVOCATIONS,
  type KnownInvocations,
} from "@/lib/invocation-token"
import { matchShortcutEvent } from "@/lib/keyboard-shortcuts"
import { useVisibleMentionTabs } from "@/lib/mention-panel-prefs"
import { cn } from "@/lib/utils"

import { buildComposerExtensions } from "./editor-config"
import {
  decidePastedContent,
  textToSeededDoc,
  textToSeededInlineContent,
} from "./plain-text-content"
import { isPointOnPlaceholder } from "./placeholder-hit"
import { serializeDocToText } from "./to-prompt-blocks"
import { decideComposerKey, decideTouchEnterMode } from "./submit-key"
import type {
  MentionController,
  MentionRenderState,
} from "./suggestion/mention-suggestion"
import {
  MENTION_LISTBOX_ID,
  SuggestionPopup,
} from "./suggestion/suggestion-popup"
import type {
  MentionUiLabels,
  ReferenceSearch,
  SuggestionPopupHandle,
} from "./suggestion/types"
import type { ReferenceAttrs, ReferenceKind } from "./types"

/**
 * Imperative handle exposed to the parent (e.g. the message input that owns
 * attachments, queue and send orchestration). The parent reads/writes plain text
 * and controls focus without re-rendering the editor.
 */
export interface RichComposerHandle {
  /** Serialize the current document to plain text (references → their inline
   *  token, hard breaks → newlines). */
  getText: () => string
  /**
   * Replace the whole document from a plain-text string. Serialized references
   * in the text hydrate into inline badges (see {@link textToSeededDoc}), so a
   * restored draft / queued message / template previews the way the sent
   * message renders.
   */
  setText: (text: string) => void
  /**
   * Replace the whole document from a Tiptap JSON doc — used to hydrate a v2
   * draft or a queue-edit payload, preserving reference badges that a plain-text
   * round-trip would downgrade to their token.
   */
  setDoc: (doc: JSONContent) => void
  /** Clear the document. */
  clear: () => void
  /** Focus the editor at the end of the document. */
  focus: () => void
  /**
   * Focus the editor and place the caret at the document position nearest the
   * given viewport coordinates (native-textarea behavior). Falls back to the
   * end of the document when the point can't be mapped (e.g. it lands outside
   * the editing surface). Used by the host to honor where a user clicks in the
   * composer's blank chrome instead of always jumping to the end.
   */
  focusAtCoords: (clientX: number, clientY: number) => void
  /** Whether the document is empty (no text, no nodes). */
  isEmpty: () => boolean
  /** Serialize the current document to Tiptap JSON (for draft persistence). */
  getJSON: () => JSONContent
  /**
   * Insert plain text at the current selection (quick messages, appended text).
   * Serialized references in the text hydrate into inline badges, so seeded
   * content previews the way the sent message renders.
   */
  insertTextAtCursor: (text: string) => void
  /** Insert an inline reference badge at the current selection. */
  insertReference: (attrs: ReferenceAttrs) => void
  /** Escape hatch to the underlying editor (null until initialized). */
  getEditor: () => Editor | null
  /**
   * 在光标处插入换行，焦点留在输入框里（触屏的「换行」按钮用：手机上回车键设为
   * 发送时，靠它写多行）。
   */
  insertNewline: () => void
}

export interface RichComposerProps {
  /**
   * Initial content, inserted as plain text (serialized references hydrate into
   * badges — see {@link textToSeededDoc}). Applied once on creation.
   */
  defaultText?: string
  placeholder?: string
  autoFocus?: boolean
  disabled?: boolean
  /** Accessible label for the editing surface. */
  ariaLabel?: string
  /** Outer wrapper className (host controls border/ring/max-height). */
  className?: string
  /** Inline style for the outer wrapper (e.g. max-height). */
  style?: CSSProperties
  /**
   * Fires on every document change with the serialized plain text. Serialization
   * runs once per keystroke *only when a handler is attached* (the call is
   * skipped entirely otherwise). Callers that persist drafts must debounce —
   * the draft layer owns that.
   */
  onChange?: (text: string) => void
  /**
   * Submit intent: fired when the `submitShortcut` binding is pressed while not
   * composing (IME-safe) and not on a structural bare Enter (code block / list).
   * The host decides what "submit" means.
   */
  onSubmit?: () => void
  onFocus?: () => void
  onBlur?: () => void
  /**
   * Fired once the (async, `immediatelyRender:false`) editor has mounted and any
   * `defaultText` has been applied. The host uses this to hydrate a draft /
   * queue-edit document via the imperative handle, which isn't usable earlier.
   */
  onReady?: () => void
  /**
   * Enables the unified `@` mention panel. Resolves the typed query into
   * grouped suggestions (files/agents/sessions/commits/skills). MUST be
   * referentially stable (memoize it) — it is a dependency of the panel's fetch
   * effect. Omit to disable mentions.
   */
  referenceSearch?: ReferenceSearch
  /**
   * Localized chrome for the `@` panel (empty / loading / listbox name / "more
   * results" hint / result-count announcement). English fallbacks apply when
   * omitted. Render-only — safe to pass a fresh object per render.
   */
  mentionUiLabels?: MentionUiLabels
  /**
   * Localized per-kind tab labels for the `@` panel (Agents/Files/Sessions/
   * Commits/Skills). English fallbacks apply when omitted. Render-only.
   */
  tabLabels?: Record<ReferenceKind, string>
  /**
   * Box the `@` panel lines up with: it adopts this element's width and left
   * edge and opens above it. Point it at the composer's outer chrome so the
   * panel matches the host's own `/` command menu; defaults to the editor's own
   * root, which is the same box for a host that wraps nothing else around it.
   */
  mentionAnchorRef?: RefObject<HTMLElement | null>
  /**
   * The invocations the host's `/`·`$` menu can offer right now (see
   * {@link "./invocation-reference".buildKnownInvocations}). Seeded and pasted
   * text turns a bare `/cmd`·`$skill` token into a command badge only when it is
   * one of these; anything else stays editable prose. Omit — or leave empty
   * while the agent's list is still on its way — and no bare token is ever
   * badged, which is the safe direction: text that stays text sends exactly as
   * written.
   *
   * Read at event time, so a list that lands mid-compose applies to the next
   * paste without recreating the editor. Badges already in the document are
   * never revisited.
   */
  knownInvocations?: KnownInvocations
  /**
   * Key binding (matchShortcutEvent form) that sends the message. Default
   * `"enter"`. When set to a non-Enter binding, a plain Enter inserts a newline.
   */
  submitShortcut?: string
  /** Key binding that inserts a line break instead of sending. Default `"shift+enter"`. */
  newlineShortcut?: string
  /**
   * When true, an external (parent-driven) menu — e.g. the `/` runtime command
   * list — owns navigation/confirm keys, so the composer never submits or breaks
   * while it is open. The internal `@` panel does not need this flag.
   */
  isExternalMenuOpen?: boolean
  /**
   * Called for every keydown while `isExternalMenuOpen` is true, BEFORE the
   * editor acts. ProseMirror's DOM handler fires before a host capture handler
   * could, so menu navigation has to be routed here. Return true for keys the
   * menu consumed (Arrow/Enter/Tab/Escape) so the editor does nothing; return
   * false (e.g. a letter that filters the list) to let normal editing proceed.
   */
  onExternalMenuKeyDown?: (event: KeyboardEvent) => boolean
  /**
   * Arrow-key prompt history (the chat composer's Up/Down recall). Called for a
   * bare ArrowUp/ArrowDown BEFORE the caret moves, but ONLY when the collapsed
   * selection already sits at the document's first (`"older"`) or last
   * (`"newer"`) position — so the caret keeps moving line by line inside a
   * multi-line entry, and only a press at an edge switches prompts. Return true
   * to consume the key.
   *
   * Optional on purpose: the task and automation composers pass no handler and
   * keep the editor's default Arrow behaviour.
   */
  onHistoryKeyDown?: (
    direction: HistoryDirection,
    event: KeyboardEvent
  ) => boolean
  /**
   * Called on paste before the editor handles it. Return true when the paste was
   * consumed out-of-band (e.g. an image/file became an attachment) so the editor
   * does not also insert it as text.
   */
  onPasteFiles?: (event: ClipboardEvent) => boolean
  /**
   * Called on drop before the editor handles it. Return true when the drop was
   * consumed out-of-band (e.g. a dragged file-tree entry became an inline
   * reference) so ProseMirror does not also insert the drag's `text/plain`
   * fallback as literal text. The host must `stopPropagation()` itself if it
   * needs to keep the drop from bubbling to an ancestor container handler.
   */
  onDropFiles?: (event: DragEvent) => boolean
  /**
   * Paste-without-formatting intent: fired when `Ctrl/⌘+Shift+V` is pressed. The
   * host owns the clipboard read (and its non-secure fallback). Return true when
   * the host took over so the editor consumes the key and the browser's native
   * rich paste is suppressed; return false (or omit the prop) to let the native
   * "paste and match style" proceed (e.g. in a non-secure context where the async
   * clipboard read is unavailable).
   */
  onPlainPaste?: () => boolean
  /**
   * Text a bare Tab fills the document with while it is empty — the follow-up
   * prompt the agent predicted, which the host shows as the placeholder. The
   * filled text is an ordinary edit (onChange fires, nothing is sent), and the
   * caret lands after it. Ignored once the document has content, and Tab then
   * keeps its default meaning. Read at key time, so a new prediction needs no
   * editor rebuild.
   */
  promptSuggestion?: string | null
  /**
   * 触屏（粗指针）上「填入」按钮的文字。软键盘没有 Tab：给了它，输入框为空、
   * 有 `promptSuggestion`、没禁用时，输入框右上角出现这个按钮，点一下和按 Tab
   * 一样填入预测的下一句。不给就不出按钮（电脑上永远不出）。
   */
  promptSuggestionFillLabel?: string
  /**
   * 触屏（粗指针）、手机布局、软键盘弹着时不带修饰键的回车是否发送（要同时有
   * `onSubmit`）；宽屏布局上回车一律换行，接了实体键盘时和电脑一样。只有会话
   * 输入框打开它：它有换行按钮。不给时触屏回车换行，工作任务的输入框（追问、
   * 追加指令、重启）和自动化编辑器都是这样，它们没有换行按钮。软键盘回车键上
   * 的字（`enterkeyhint`）跟着变。电脑上不看它。
   */
  sendOnTouchEnter?: boolean
}

/**
 * 按键这一刻屏幕上是不是手机布局（和 `useIsMobile` 同一条查询）。不用
 * `isMobileLayout()`：它在 iOS 应用里一律算手机，和屏幕上的布局对不上。
 */
function isPhoneLayoutNow(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function")
    return false
  return window.matchMedia(MOBILE_LAYOUT_QUERY).matches
}

/**
 * Plain-text message composer: a Tiptap editor with IME-safe Enter-to-submit,
 * inline reference badges (the five built-in reference kinds), and an optional
 * unified `@` mention panel (enabled by `referenceSearch`). No Markdown — typed
 * formatting stays literal; see {@link buildComposerExtensions}.
 */
export const RichComposer = forwardRef<RichComposerHandle, RichComposerProps>(
  function RichComposer(
    {
      defaultText,
      placeholder,
      autoFocus,
      disabled,
      ariaLabel,
      className,
      style,
      onChange,
      onSubmit,
      onFocus,
      onBlur,
      onReady,
      referenceSearch,
      mentionUiLabels,
      tabLabels,
      mentionAnchorRef,
      knownInvocations,
      submitShortcut,
      newlineShortcut,
      isExternalMenuOpen,
      onExternalMenuKeyDown,
      onHistoryKeyDown,
      onPasteFiles,
      onDropFiles,
      onPlainPaste,
      promptSuggestion,
      promptSuggestionFillLabel,
      sendOnTouchEnter = false,
    },
    ref
  ) {
    // Keep callbacks in refs so the editor (and its keymap) is created once and
    // never torn down just because a parent re-renders with new closures.
    const onChangeRef = useRef(onChange)
    const onSubmitRef = useRef(onSubmit)
    const onFocusRef = useRef(onFocus)
    const onBlurRef = useRef(onBlur)
    const onReadyRef = useRef(onReady)
    // Latest referenceSearch, read at event time so the mention plugin (always
    // installed) is gated on whether mentions are currently enabled — robust to
    // the prop being added/removed after the editor is created once.
    const referenceSearchRef = useRef(referenceSearch)
    // Read at event time (paste, seed) rather than baked into the editor, so a
    // command list that arrives after the connection comes up applies without
    // rebuilding the editor — and without disturbing what is already typed.
    const knownInvocationsRef = useRef(knownInvocations)
    const submitShortcutRef = useRef(submitShortcut)
    const newlineShortcutRef = useRef(newlineShortcut)
    const isExternalMenuOpenRef = useRef(isExternalMenuOpen)
    const onExternalMenuKeyDownRef = useRef(onExternalMenuKeyDown)
    const onHistoryKeyDownRef = useRef(onHistoryKeyDown)
    const onPasteFilesRef = useRef(onPasteFiles)
    const onDropFilesRef = useRef(onDropFiles)
    const onPlainPasteRef = useRef(onPlainPaste)
    const promptSuggestionRef = useRef(promptSuggestion)
    const sendOnTouchEnterRef = useRef(sendOnTouchEnter)
    // The live editor, captured for command access inside editorProps handlers
    // (which are created before `editor` is assigned in this closure).
    const editorInstanceRef = useRef<Editor | null>(null)
    // Fallback anchor for the `@` panel when the host names no outer box.
    const rootRef = useRef<HTMLDivElement>(null)
    useEffect(() => {
      onChangeRef.current = onChange
      onSubmitRef.current = onSubmit
      onFocusRef.current = onFocus
      onBlurRef.current = onBlur
      onReadyRef.current = onReady
      referenceSearchRef.current = referenceSearch
      knownInvocationsRef.current = knownInvocations
      submitShortcutRef.current = submitShortcut
      newlineShortcutRef.current = newlineShortcut
      isExternalMenuOpenRef.current = isExternalMenuOpen
      onExternalMenuKeyDownRef.current = onExternalMenuKeyDown
      onHistoryKeyDownRef.current = onHistoryKeyDown
      onPasteFilesRef.current = onPasteFiles
      onDropFilesRef.current = onDropFiles
      onPlainPasteRef.current = onPlainPaste
      promptSuggestionRef.current = promptSuggestion
      sendOnTouchEnterRef.current = sendOnTouchEnter
    })

    // ── Unified `@` mention panel state bridge ──
    // The suggestion plugin lives in ProseMirror; its lifecycle is bridged to
    // this React state so the popup can render in-tree (where data hooks work).
    const [mentionState, setMentionState] = useState<MentionRenderState | null>(
      null
    )
    // Mirrors `mentionState != null` for synchronous reads inside handleKeyDown
    // (so Enter defers to the panel without waiting for a re-render).
    const mentionOpenRef = useRef(false)
    const popupRef = useRef<SuggestionPopupHandle>(null)
    // Which `@` tabs to show and in what order — the user's preference from
    // Settings → General, the same for every host. Read here rather than by
    // each host so none of them can forget it; live across windows.
    const mentionTabs = useVisibleMentionTabs()
    // Stable controller created once (refs/setState are stable), so the editor
    // is built a single time with it.
    const mentionController = useMemo<MentionController>(
      () => ({
        onStart: (mention) => {
          // Inert unless mentions are enabled (no referenceSearch → no panel).
          if (!referenceSearchRef.current) return
          mentionOpenRef.current = true
          setMentionState(mention)
        },
        onUpdate: (mention) => {
          if (!referenceSearchRef.current) return
          setMentionState(mention)
        },
        onExit: () => {
          mentionOpenRef.current = false
          setMentionState(null)
        },
        onKeyDown: (event) => popupRef.current?.onKeyDown(event) ?? false,
      }),
      []
    )

    // The placeholder is read through a ref rather than baked in, so a host
    // that changes its hint (the task drawer swaps one per follow-up scenario)
    // repaints instead of remounting the editor. A remount would take the
    // document with it — including badges whose bytes live out of band and
    // cannot be recovered from the serialized text.
    const placeholderRef = useRef(placeholder)
    const getPlaceholder = useCallback(() => placeholderRef.current ?? "", [])

    /** The invocations badge-able right now (see the `knownInvocations` prop). */
    const known = useCallback(
      () => knownInvocationsRef.current ?? NO_KNOWN_INVOCATIONS,
      []
    )

    /**
     * 输入框为空时把预测的下一句填进去、光标放到末尾，什么都不发送。裸 Tab 和
     * 触屏的「填入」按钮共用这一个。填了返回 true；有内容或没有预测时不动。
     */
    // 触屏点灰字：这次按下时输入框是不是已经有焦点（见 handleDOMEvents）。
    // null = 没收到 pointerdown，click 时按当下的焦点算。
    const focusedAtPressRef = useRef<boolean | null>(null)

    const fillPromptSuggestion = useCallback((): boolean => {
      const suggestion = promptSuggestionRef.current?.trim()
      const ed = editorInstanceRef.current
      if (!suggestion || !ed?.isEmpty) return false
      ed.chain()
        .setContent(textToSeededDoc(suggestion, known()))
        .focus("end")
        .run()
      return true
    }, [known])

    // 输入框此刻是不是空的：决定触屏的「填入」按钮出不出。每次改动后更新。
    const [docEmpty, setDocEmpty] = useState(true)
    const isCoarsePointer = useIsCoarsePointer()
    // 屏幕上是不是手机布局，横竖屏切换时跟着变；键盘事件里另外同步读一次。
    const isMobileLayout = useIsMobile()

    const editor = useEditor({
      // Static export / SSR safety: never render on the server.
      immediatelyRender: false,
      // The mention plugin is always installed (the editor is created once);
      // it stays inert until `referenceSearch` is set (checked at runtime in the
      // controller). `mentionController` (stable, from useMemo) captures refs
      // but only dereferences them inside event-time callbacks, never during
      // render — the React Compiler lint can't prove that. Mirrors Tiptap's own
      // React suggestion pattern (render() → component.ref.onKeyDown).
      // eslint-disable-next-line react-hooks/refs
      extensions: buildComposerExtensions({
        placeholder: getPlaceholder,
        mentionController,
      }),
      editable: !disabled,
      autofocus: autoFocus ? "end" : false,
      editorProps: {
        attributes: {
          // `grow`: the editable node fills the scroll area (a flex column, see
          // EditorContent below) so the blank space under a short draft is
          // still the contenteditable and a tap there focuses it natively. Its
          // automatic minimum size keeps it from being squeezed under its own
          // text once the composer is at max height and scrolling.
          class: "codeg-composer-content grow",
          role: "textbox",
          "aria-multiline": "true",
          ...(ariaLabel ? { "aria-label": ariaLabel } : {}),
          // Cowork: the shown hint, for assistive tech, when it says more than
          // the name (a state like "Connecting...", a predicted follow-up).
          ...(placeholder && placeholder !== ariaLabel
            ? { "aria-placeholder": placeholder }
            : {}),
        },
        handleKeyDown: (view, event) => {
          // Mid-IME-composition every key belongs to the input method, so hand
          // it straight back to the editor before any menu can claim it — the
          // Enter that picks a CJK candidate must not select a slash command
          // (`decideComposerKey` repeats this for the submit/newline path).
          if (isImeCompositionKey(event) || view.composing) return false
          // 触屏 + 软键盘：不带修饰键的回车排在菜单前面，`@` 面板、`/` 菜单
          // 开着时也不被拿去选条目，选条目靠点。方向键、Tab、Esc 照旧交给
          // 菜单。布局和软键盘都按按键这一刻读，横竖屏切换后马上跟着变；接了
          // 实体键盘（软键盘没弹出来）时和电脑一样（#2261）。
          const touchMode = decideTouchEnterMode({
            touch: isPrimaryPointerCoarse(),
            phoneLayout: isPhoneLayoutNow(),
            softKeyboard: softKeyboardOpenNow(),
            canSend: sendOnTouchEnterRef.current && !!onSubmitRef.current,
          })
          const touch = touchMode !== "desktop"
          if (
            touch &&
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.altKey &&
            !event.ctrlKey &&
            !event.metaKey
          ) {
            if (touchMode === "send") {
              // 手机布局的会话输入框，回车是发送：菜单开着时既不发送也不选
              // 条目，免得把没打完的命令发出去；菜单关着时往下走，和电脑一样
              // 由发送判断接手。
              const menuOpen =
                mentionOpenRef.current || !!isExternalMenuOpenRef.current
              if (menuOpen) return true
            } else {
              // 宽屏布局（平板、大屏横屏），或者别的输入框（自动化编辑器、
              // 工作任务）：回车一律换行，菜单开着也一样，发送靠发送按钮。
              const ed = editorInstanceRef.current
              if (!ed) return false
              ed.commands.setHardBreak()
              return true
            }
          }
          // The internal `@` panel's suggestion plugin owns its navigation keys;
          // never submit/break while it is open.
          if (mentionOpenRef.current) return false
          // An external (host) menu — e.g. the `/` runtime command list — gets
          // first refusal on keys while open. ProseMirror's DOM handler runs
          // before any host capture handler could, so routing happens here: the
          // host returns true for keys it consumed (Arrow/Enter/Tab/Escape) so
          // the editor does nothing, or false (e.g. a letter that filters the
          // list) to let the inline token keep growing.
          if (isExternalMenuOpenRef.current) {
            return onExternalMenuKeyDownRef.current?.(event) ?? false
          }
          // A bare Tab in the empty composer takes the predicted follow-up
          // prompt the placeholder shows, as AIR and Claude Code's own prompt
          // do. It fills the document and sends nothing. Ahead of the
          // submit/newline bindings: either one bound to Tab would act on an
          // empty document, which sends or breaks nothing useful.
          if (
            event.key === "Tab" &&
            !event.shiftKey &&
            !event.altKey &&
            !event.ctrlKey &&
            !event.metaKey
          ) {
            if (fillPromptSuggestion()) return true
          }
          // Prompt history (chat composer only): a bare Up/Down at the
          // document's first/last position steps through sent prompts; anywhere
          // else the editor keeps the caret movement, which is what makes a
          // multi-line recalled message navigable line by line. Placed after
          // the menus so an open panel always wins, and after the IME guard
          // above so a CJK candidate list keeps its own Arrow keys.
          //
          // A modifier keeps the native meaning: Shift+Arrow extends the
          // selection (empty until it spans), and Ctrl/Alt+Arrow is a
          // word/line jump — none of them is "recall a prompt".
          if (
            onHistoryKeyDownRef.current &&
            (event.key === "ArrowUp" || event.key === "ArrowDown") &&
            !event.shiftKey &&
            !event.altKey &&
            !event.ctrlKey &&
            !event.metaKey
          ) {
            const { selection, doc } = view.state
            const older = event.key === "ArrowUp"
            // The edge that counts is the DOCUMENT's, not the current block's.
            // The box is normally one paragraph of hard breaks, but a native
            // paste can leave several paragraphs in it (see the quote
            // decoration's scan) — and in one of those, the start of paragraph
            // two is an ordinary "move up a line", not a recall.
            const atBoundary =
              selection.empty &&
              (older
                ? selection.from === Selection.atStart(doc).from
                : selection.to === Selection.atEnd(doc).to)
            if (atBoundary) {
              return onHistoryKeyDownRef.current(
                older ? "older" : "newer",
                event
              )
            }
          }
          // Paste without formatting: Ctrl/⌘+Shift+V routes to the host, which
          // owns the clipboard read. Consume the key (suppressing the browser's
          // native rich paste) only when the host takes over; otherwise return
          // false so the native "paste and match style" proceeds — the correct
          // fallback in a non-secure context where the async read is unavailable.
          if (matchShortcutEvent(event, "mod+shift+v")) {
            return onPlainPasteRef.current?.() === true
          }
          // Bindings are free-form (Enter, Shift+Enter, Mod+Enter, Tab, …). The
          // composer is plain text, so there is no code block or list to carve
          // out — inCodeBlock/inList are always false and one decision suffices.
          const keyEvent = {
            key: event.key,
            shiftKey: event.shiftKey,
            altKey: event.altKey,
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
            isComposing: event.isComposing,
            keyCode: (event as { keyCode?: number }).keyCode ?? 0,
          }
          const bindings = {
            submit: submitShortcutRef.current ?? "enter",
            newline: newlineShortcutRef.current ?? "shift+enter",
          }
          const action = decideComposerKey(
            keyEvent,
            { composing: view.composing, inCodeBlock: false, inList: false },
            bindings,
            { touch }
          )
          if (action === "submit") {
            // Only consume the key once a handler actually runs; otherwise let
            // the editor apply its default (Enter splits the paragraph).
            if (!onSubmitRef.current) return false
            onSubmitRef.current()
            return true
          }
          if (action === "newline") {
            const ed = editorInstanceRef.current
            if (!ed) return false
            ed.commands.setHardBreak()
            return true
          }
          return false
        },
        handlePaste: (_view, event) => {
          // Images/files first: the host may consume them as attachments
          // out-of-band, in which case the editor must not also insert text.
          if (onPasteFilesRef.current?.(event) === true) return true
          // Plain-text composer: prefer the clipboard's text/plain over an
          // external text/html fragment (a URL copied from an address bar
          // would otherwise paste as the page title), and hydrate serialized
          // references in the pasted text back into inline badges so the
          // composer previews them the way the sent message renders. See
          // decidePastedContent for what still defers to ProseMirror
          // (reference-free plain text, and our own copied badges/structure).
          const editor = editorInstanceRef.current
          const clipboard = event.clipboardData
          if (!editor || !clipboard) return false
          const inline = decidePastedContent(
            {
              html: clipboard.getData("text/html"),
              text: clipboard.getData("text/plain"),
            },
            known()
          )
          if (!inline) return false
          editor.chain().insertContent(inline).run()
          return true
        },
        handleDrop: (_view, event) => onDropFilesRef.current?.(event) === true,
        handleDOMEvents: {
          // 记下按下那一刻输入框有没有焦点：浏览器在按下之后才把焦点给它，
          // 到 click 时已经聚焦，分不出这一下是不是只为弹出键盘。
          pointerdown: (view) => {
            focusedAtPressRef.current = view.hasFocus()
            return false
          },
          // 触屏上点在灰色的预测文字上，和按 Tab 一样填入。用 click（tap 之后
          // 才来），不拦第一次 focus，键盘照常弹出；灰字以外的空白不算。
          // 按下时还没焦点的那一下只弹键盘、不填入：不然猜的那句会和接着打的
          // 字一起发出去。键盘出来以后再点灰字才填。
          click: (view, event) => {
            const focusedAtPress = focusedAtPressRef.current ?? view.hasFocus()
            focusedAtPressRef.current = null
            if (!isPrimaryPointerCoarse() || !view.editable) return false
            if (!focusedAtPress) return false
            if (!promptSuggestionRef.current?.trim()) return false
            if (!editorInstanceRef.current?.isEmpty) return false
            const paragraph = view.dom.firstElementChild
            if (!(paragraph instanceof HTMLElement)) return false
            const text = paragraph.getAttribute("data-placeholder") ?? ""
            if (
              !isPointOnPlaceholder(
                paragraph,
                text,
                event.clientX,
                event.clientY
              )
            )
              return false
            return fillPromptSuggestion()
          },
        },
      },
      onCreate: ({ editor }) => {
        editorInstanceRef.current = editor
        if (defaultText) {
          editor.commands.setContent(textToSeededDoc(defaultText, known()), {
            emitUpdate: false,
          })
        }
        setDocEmpty(editor.isEmpty)
        // The imperative handle is now usable; let the host hydrate a draft /
        // queue-edit document that a plain `defaultText` can't represent.
        onReadyRef.current?.()
      },
      onDestroy: () => {
        editorInstanceRef.current = null
      },
      onUpdate: ({ editor }) => {
        setDocEmpty(editor.isEmpty)
        onChangeRef.current?.(serializeDocToText(editor.state.doc))
      },
      onFocus: () => onFocusRef.current?.(),
      onBlur: () => onBlurRef.current?.(),
    })

    // Reflect disabled changes onto the live editor. Pass emitUpdate=false so
    // toggling editability never fires onUpdate/onChange without a real edit.
    useEffect(() => {
      editor?.setEditable(!disabled, false)
    }, [editor, disabled])

    // 软键盘回车键上的字跟着触屏回车的实际行为走：手机布局、打开了
    // sendOnTouchEnter、而且这个输入框能发送时显示「发送」，否则显示换行
    // （宽屏布局上回车换行，#2261）；电脑上不加。直接改在编辑器节点上而不放进
    // editorProps.attributes：那里只在创建编辑器时读一次，发送函数后来才给的
    // 输入框就对不上了。
    const enterSends = sendOnTouchEnter && !!onSubmit && isMobileLayout
    useEffect(() => {
      const dom = editor?.view.dom
      if (!dom) return
      if (!isCoarsePointer && !isPrimaryPointerCoarse()) {
        dom.removeAttribute("enterkeyhint")
        return
      }
      dom.setAttribute("enterkeyhint", enterSends ? "send" : "enter")
    }, [editor, isCoarsePointer, enterSends])

    useEffect(() => {
      placeholderRef.current = placeholder
      // Tiptap resolves the placeholder while building decorations, which only
      // happens on a transaction — so an empty one is what makes a changed hint
      // appear. Nothing is inserted, and it is skipped entirely on the first
      // pass (the editor already painted this value at creation).
      const view = editor?.view
      if (!view) return
      view.dispatch(view.state.tr)
    }, [editor, placeholder])

    useImperativeHandle(
      ref,
      (): RichComposerHandle => ({
        getText: () => (editor ? serializeDocToText(editor.state.doc) : ""),
        setText: (text) =>
          editor?.commands.setContent(textToSeededDoc(text, known())),
        setDoc: (doc) => editor?.commands.setContent(doc),
        clear: () => editor?.commands.clearContent(true),
        focus: () => editor?.commands.focus("end"),
        focusAtCoords: (clientX, clientY) => {
          if (!editor) return
          const view = editor.view
          // Map the click point to a document position. Chrome clicks land on
          // the composer's padding/dead space, which is *outside* the
          // contenteditable (`view.dom` is the inner `.ProseMirror`; the
          // `px-3 py-2` padding lives on the EditorContent wrapper), so
          // `posAtCoords` returns null there. Clamp the point onto the editor's
          // own box and retry, so left/top/bottom-padding clicks snap to the
          // nearest in-text position (native-textarea feel) instead of jumping
          // to the end. Only a point that maps nowhere even when clamped (e.g.
          // an empty editor edge case) falls through to end-of-doc.
          let hit = view.posAtCoords({ left: clientX, top: clientY })
          if (!hit) {
            const rect = view.dom.getBoundingClientRect()
            const left = Math.min(
              Math.max(clientX, rect.left + 1),
              rect.right - 1
            )
            const top = Math.min(
              Math.max(clientY, rect.top + 1),
              rect.bottom - 1
            )
            hit = view.posAtCoords({ left, top })
          }
          if (hit) {
            editor.chain().focus().setTextSelection(hit.pos).run()
          } else {
            editor.commands.focus("end")
          }
        },
        isEmpty: () => editor?.isEmpty ?? true,
        getJSON: () => editor?.getJSON() ?? { type: "doc", content: [] },
        insertTextAtCursor: (text) => {
          // `\n` → hardBreak so line breaks survive in the plain-text schema,
          // and serialized references hydrate back into badges (same treatment
          // as a paste — see textToSeededInlineContent). No Markdown parsing
          // (and thus no schema-rejection throw) is possible, so no recovery
          // path is needed.
          editor
            ?.chain()
            .focus()
            .insertContent(textToSeededInlineContent(text, known()))
            .run()
        },
        insertReference: (attrs) => {
          editor?.chain().focus().insertReference(attrs).run()
        },
        getEditor: () => editor ?? null,
        insertNewline: () => {
          editor?.chain().focus().setHardBreak().run()
        },
      }),
      [editor, known]
    )

    const closeMention = useCallback(() => {
      mentionOpenRef.current = false
      setMentionState(null)
      // Also dismiss the Tiptap suggestion plugin so its state can't stay active
      // while React thinks the panel is closed (onExit will also fire).
      const view = editor?.view
      if (view) exitSuggestion(view)
    }, [editor])

    // If mentions get disabled while a panel is open, actively dismiss it so the
    // editor's Enter handling and the plugin state return to normal (the popup
    // also unmounts via the render guard below).
    useEffect(() => {
      if (!referenceSearch && mentionOpenRef.current) closeMention()
    }, [referenceSearch, closeMention])

    const handleReferenceSelect = useCallback(
      (reference: ReferenceAttrs, range: { from: number; to: number }) => {
        editor
          ?.chain()
          .focus()
          .deleteRange(range)
          .insertReference(reference)
          .insertContent(" ")
          .run()
        closeMention()
      },
      [editor, closeMention]
    )

    // Combobox ARIA on the editing surface: DOM focus stays in the editor while
    // the `@` panel is open, so the controlled-listbox relationship lives on the
    // contentEditable. `aria-activedescendant` is mirrored from the popup's
    // active row (below); here we toggle `aria-controls` and clear both when the
    // panel closes. (role stays "textbox" — a multiline editor that surfaces an
    // autocomplete list, the recognized textbox-autocomplete pattern.)
    const isMentionOpen = mentionState !== null
    useEffect(() => {
      const dom = editor?.view.dom
      if (!dom) return
      if (isMentionOpen) {
        // `aria-autocomplete="list"` tells AT this textbox offers a list of
        // completions; `aria-controls` names the listbox it drives.
        dom.setAttribute("aria-autocomplete", "list")
        dom.setAttribute("aria-controls", MENTION_LISTBOX_ID)
      } else {
        dom.removeAttribute("aria-autocomplete")
        dom.removeAttribute("aria-controls")
        dom.removeAttribute("aria-activedescendant")
      }
    }, [editor, isMentionOpen])

    const handleActiveOptionChange = useCallback(
      (optionId: string | null) => {
        const dom = editor?.view.dom
        if (!dom) return
        if (optionId) dom.setAttribute("aria-activedescendant", optionId)
        else dom.removeAttribute("aria-activedescendant")
      },
      [editor]
    )

    // 触屏没有 Tab 键：空输入框、有预测、能编辑时给一个「填入」按钮。
    const showSuggestionFill =
      isCoarsePointer &&
      !!promptSuggestionFillLabel &&
      !!promptSuggestion?.trim() &&
      !disabled &&
      docEmpty

    return (
      <div
        ref={rootRef}
        className={cn(
          "codeg-composer relative flex min-h-0 flex-col",
          className
        )}
        style={style}
        data-disabled={disabled || undefined}
      >
        {/* `grow` (a CONTENT flex basis), never `flex-1` (a ZERO basis). The
            box this sits in is a flex column whose height usually comes only
            from a `min-height`, and an engine that treats such a column as
            main-size-indefinite hands its `flex-grow` children no free space
            at all. Off a zero basis that leaves the editable area at 0px: the
            action row rides up to the top of the box, the rest of it is
            untappable dead space, and the placeholder is clipped away — the
            mobile-web report in #746. Off a content basis the editor is always
            at least as tall as the text it holds, whatever the engine does,
            while `min-h-0` still lets it shrink and scroll at the box's
            max height.

            The column here plus `grow` on the editable node itself (see the
            `codeg-composer-content` class) also makes the contenteditable
            cover the whole editable area, so a tap on the blank space under a
            short draft lands on the editor natively instead of going through
            the chrome's mousedown fallback — which touch has no reliable
            equivalent for. */}
        <EditorContent
          editor={editor}
          className={cn(
            "codeg-composer-scroll flex min-h-0 grow flex-col overflow-y-auto px-3 py-2 text-base md:text-sm",
            // 给右上角的「填入」按钮让出位置，占位文字不钻到按钮底下
            showSuggestionFill && "pr-16"
          )}
        />
        {showSuggestionFill && (
          <button
            type="button"
            data-slot="composer-suggestion-fill"
            className="bg-secondary text-secondary-foreground hover:bg-secondary/80 absolute top-1.5 right-2 rounded-md px-2 py-1 text-xs font-medium"
            // 按下时不抢焦点：输入框保持焦点，软键盘不先收起再弹起
            onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              fillPromptSuggestion()
            }}
          >
            {promptSuggestionFillLabel}
          </button>
        )}
        {referenceSearch && mentionState && (
          <SuggestionPopup
            // Remount per `@` session so panel state (active/pinned tab,
            // selection) never leaks when one suggestion exits and another
            // starts in the same React update (onExit + onStart batched).
            key={mentionState.range.from}
            ref={popupRef}
            state={mentionState}
            search={referenceSearch}
            onSelect={handleReferenceSelect}
            onClose={closeMention}
            anchorRef={mentionAnchorRef ?? rootRef}
            onActiveOptionChange={handleActiveOptionChange}
            emptyLabel={mentionUiLabels?.empty}
            loadingLabel={mentionUiLabels?.loading}
            listboxLabel={mentionUiLabels?.listbox}
            moreLabel={mentionUiLabels?.more}
            countLabel={mentionUiLabels?.count}
            tabLabels={tabLabels}
            tabs={mentionTabs}
          />
        )}
      </div>
    )
  }
)
