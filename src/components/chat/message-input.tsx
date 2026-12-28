"use client"

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslations } from "next-intl"
import { isImeCompositionKey } from "@/lib/ime-composition"
import { Button } from "@/components/ui/button"
import {
  BookOpenText,
  Check,
  ChevronUp,
  ClipboardPaste,
  Clock,
  Copy,
  CornerDownLeft,
  MessageSquareText,
  Scissors,
  Send,
  Square,
  TextSelect,
  X,
  Zap,
} from "lucide-react"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { cn, copyTextFromMenu } from "@/lib/utils"
import { TOUCH_ROOM_TOP_0 } from "@/lib/touch-target"
import { useShortcutSettings } from "@/hooks/use-shortcut-settings"
import { imageFilesFromClipboardApi } from "@/lib/clipboard-images"
import { toErrorMessage } from "@/lib/app-error"
import { isNoActiveTurnRejection } from "@/lib/turn-busy"
import { asPromptImagesTooLarge } from "@/lib/prompt-images-too-large"
import { buildSteerPayload } from "@/lib/prompt-draft"
import {
  stepComposerHistory,
  type HistoryDirection,
} from "@/lib/composer-history"
import { ServerFileBrowserDialog } from "@/components/shared/server-file-browser-dialog"
import { toast } from "sonner"
import type {
  AgentSkillItem,
  AgentType,
  AvailableCommandInfo,
  PromptCapabilitiesInfo,
  PromptDraft,
  PromptInputBlock,
  QuickMessage,
  SessionConfigOptionInfo,
  SessionModeInfo,
} from "@/lib/types"
import {
  ATTACH_FILE_TO_SESSION_EVENT,
  ATTACH_PAGE_TO_SESSION_EVENT,
  ATTACH_SESSION_TO_SESSION_EVENT,
  APPEND_TEXT_TO_SESSION_EVENT,
  type AttachFileToSessionDetail,
  type AttachPageToSessionDetail,
  type AttachSessionToSessionDetail,
  type AppendTextToSessionDetail,
} from "@/lib/session-attachment-events"
import {
  ConversationContextBar,
  ConversationFolderBranchPicker,
  useConversationFolderBranchPickerVisible,
  type ConversationFolderPickerOverride,
} from "@/components/chat/conversation-context-bar"
import { ComposerContextUsage } from "@/components/chat/composer-context-usage"
import { ComposerMaybeSentHint } from "@/components/chat/composer-maybe-sent-hint"
import { ComposerOfflineHint } from "@/components/chat/composer-offline-hint"
import { ComposerConnectionStatus } from "@/components/chat/composer-connection-status"
import { ConversationDeviceBadge } from "@/components/cowork/conversation-device-badge"
import { SessionSettingsPicker } from "@/components/chat/session-settings-picker"
import {
  buildSessionSettings,
  type SessionSettingTarget,
} from "@/lib/session-settings"
import { useAgentSkills } from "@/hooks/use-agent-skills"
import {
  isPrimaryPointerCoarse,
  useIsCoarsePointer,
} from "@/hooks/use-is-coarse-pointer"
import {
  hasComposerTypeahead,
  subscribeComposerTypeahead,
  takeComposerTypeahead,
} from "@/lib/composer-typeahead"
import { useAgentVocabulary } from "@/hooks/use-agent-vocabulary"
import {
  clearMessageInputDraftV2,
  clearSentMessageInputDraft,
  loadMessageInputDraftV2,
  registerPendingDraftSave,
  saveMessageInputDraftV2,
  setLiveComposerContent,
  setLiveComposerUnsavedAttachments,
  subscribeForeignDraft,
  type LoadedDraftV2,
} from "@/lib/message-input-draft"
import {
  clearDraftImages,
  hasStoredDraftImages,
  loadDraftImages,
  saveDraftImages,
  type StoredDraftImage,
} from "@/lib/draft-images"
import {
  attachQueueEditComposer,
  touchQueueEdit,
} from "@/lib/cowork/queue-edit"
import { rankByTextMatch } from "@/lib/fuzzy-text-match"
import {
  RichComposer,
  type RichComposerHandle,
} from "@/components/chat/composer/rich-composer"
import {
  composerLeafText,
  docToPromptBlocks,
  serializeDocToDisplayText,
  serializeDocToText,
} from "@/components/chat/composer/to-prompt-blocks"
import { textToInlineContent } from "@/components/chat/composer/plain-text-content"
import { isEmbeddedReferenceUri } from "@/components/chat/composer/reference-uri"
import {
  applyExpertReference,
  removeExpertReference,
  blankLineAfter,
  isComposerEmpty,
  restampSkillPrefixes,
} from "@/components/chat/composer/composer-commands"
import { useComposerChromeFocus } from "@/components/chat/composer/use-composer-chrome-focus"
import {
  composerBoxMinHeight,
  composerEditableMinHeight,
} from "@/components/chat/composer/composer-sizing"
import {
  buildKnownInvocations,
  commandToReference,
  diskSkillTrigger,
  skillMarkedCommands,
  skillsForMenu,
  skillToReference,
} from "@/components/chat/composer/invocation-reference"
import { CommandOptionLabel } from "@/components/chat/composer/command-option-label"
import { cutSelectionToClipboard } from "@/components/chat/composer/clipboard-actions"
import {
  ComposerTokenAction,
  composerTokenOpenTarget,
} from "@/components/chat/composer/composer-token-action"
import { selectTokenForContextMenu } from "@/components/chat/composer/token-selection"
import type { TextToken } from "@/lib/text-token-at"
import { sessionToSuggestion } from "@/components/chat/composer/suggestion/adapters"
import { editorHasReference } from "@/components/chat/composer/attachment-files"
import type { ReferenceAttrs } from "@/components/chat/composer/types"
import {
  SLASH_MENU_MAX_HEIGHT_CLASS,
  UPWARD_DROPDOWN_MAX_HEIGHT_CLASS,
  useRoomAbove,
} from "@/components/chat/composer/upward-menu"
import { useIsMobile } from "@/hooks/use-mobile"
import type { Editor, JSONContent } from "@tiptap/core"
import { useReferenceSearch } from "@/components/chat/composer/use-reference-search"
import { useComposerMentionLabels } from "@/components/chat/composer/use-composer-mention-labels"
import { ComposerAddMenu } from "@/components/chat/composer/composer-add-menu"
import { ComposerImageThumbnails } from "@/components/chat/composer/composer-image-thumbnails"
import {
  useComposerAttachments,
  type ParkedAttachments,
} from "@/components/chat/composer/use-composer-attachments"
import { useComposerDropZone } from "@/components/chat/composer/composer-drop-zone"
import { useComposerShortcuts } from "@/components/chat/composer/use-composer-shortcuts"
import {
  GLASS_CARD_CLASS,
  glassClassName,
  useGlassRefraction,
} from "@/components/ui/glass"

/**
 * Payload pushed into the composer from outside (e.g. a welcome-page quick
 * action, or a quoted transcript selection). `skill`, when present, is prepended
 * as the leading invocation badge (serializes to `${prefix}${id}` as the first
 * token).
 */
export type ComposerInjectContent =
  | {
      text: string
      skill?: { id: string; label: string }
      /**
       * How `text` lands in the composer.
       *
       * - `"replace"` (default) swaps the whole document — the welcome
       *   quick-action behaviour, where the card's prompt IS the message.
       * - `"append"` keeps whatever the user has already drafted and adds
       *   `text` as a trailing block, caret after it. Used for quoting a
       *   message selection, which is only ever the *start* of what the user
       *   is about to write.
       */
      mode?: "replace" | "append"
      /**
       * When it was asked for (`performance.now()`), for a `"replace"` that
       * lands late: the card's skill had to be enabled first. A draft edited
       * since then is not replaced; just the `skill` goes into it.
       */
      since?: number
    }
  | {
      /**
       * A message this composer already let go of — a send the backend turned
       * away after the composer had cleared itself for it — as the blocks it
       * was sent as. It comes back whole, badges and images included, and
       * AFTER whatever the composer holds by then: usually nothing, but what
       * the user has started writing since is never replaced.
       */
      handBack: PromptInputBlock[]
    }
  | {
      /** The id of a `skill` put in earlier whose enabling was undone. */
      dropSkill: string
    }

interface MessageInputProps {
  onDraftChange?: (hasDraft: boolean) => void
  suppressAutoFocus?: boolean
  /**
   * #2450：挂上时接过焦点一次，不管 `suppressAutoFocus`、这一轮在不在跑。
   * 新建会话首屏的输入框拿着焦点、换成会话里的输入框时用：用户正在打字。
   */
  takeOverFocus?: boolean
  onSend: (draft: PromptDraft, modeId?: string | null) => void
  placeholder?: string
  /**
   * Cowork: the editor's accessible name, when it must not follow
   * `placeholder`. A host whose hint changes with the session's state (the
   * chat composer shows "Connecting..." / "<agent> is responding...") passes a
   * fixed name here, so the textbox keeps one name while the hint changes.
   * Defaults to the placeholder.
   */
  ariaLabel?: string
  defaultPath?: string
  disabled?: boolean
  autoFocus?: boolean
  onFocus?: () => void
  className?: string
  isPrompting?: boolean
  onCancel?: () => void
  modes?: SessionModeInfo[]
  configOptions?: SessionConfigOptionInfo[]
  modeLoading?: boolean
  configOptionsLoading?: boolean
  selectedModeId?: string | null
  onModeChange?: (modeId: string) => void
  onConfigOptionChange?: (configId: string, valueId: string) => void
  agentType?: AgentType | null
  availableCommands?: AvailableCommandInfo[] | null
  /**
   * The prompt the agent predicts the user will send next (claude-agent-acp
   * 0.92.0). Between turns the empty composer shows it as its placeholder and
   * a bare Tab fills it in, sending nothing. Not offered while a turn runs,
   * while the composer is disabled, or while a queued message is being edited.
   */
  promptSuggestion?: string | null
  /**
   * The agent's command list is still on its way (the connection is being
   * established). The editor stays typable throughout, so `/` opens its panel
   * on a loading row instead of silently doing nothing, and fills in the moment
   * `availableCommands` lands.
   */
  commandsLoading?: boolean
  promptCapabilities: PromptCapabilitiesInfo
  attachmentTabId?: string | null
  /** The conversation the context-usage circle reads its saved session stats
   *  from when the composer isn't in a tab (a canvas card, the dispatcher
   *  page): there is no tab row to look the conversation up by. */
  contextConversationId?: number | null
  /** Identity + switching for a composer that isn't in a tab (a canvas card).
   *  Passed straight to the folder picker below the composer; without it that
   *  picker falls back to the workspace's active tab. */
  folderPickerOverride?: ConversationFolderPickerOverride
  draftStorageKey?: string | null
  isActive?: boolean
  /** Paint the flowing active-session gradient on the composer border. Set only
   *  for the active tab while tiled across multiple sessions; a lone or
   *  non-tiled session keeps the plain default border. Independent of
   *  `isActive` (which still drives auto-focus/connect). */
  showActiveFlow?: boolean
  onEnqueue?: (draft: PromptDraft, modeId: string | null) => void
  /** Id of the queue item being edited — the stable key for (re)hydration, so
   *  switching between two items with identical display text still reloads. */
  editingItemId?: string | null
  editingDraftText?: string | null
  /**
   * The queued message's full `draft.blocks`, when editing a queue item. Lets
   * the composer restore inline reference badges + attachments (not just text);
   * falls back to {@link editingDraftText} when absent.
   */
  editingDraftBlocks?: PromptInputBlock[] | null
  isEditingQueueItem?: boolean
  onSaveQueueEdit?: (draft: PromptDraft) => void
  onCancelQueueEdit?: () => void
  /** Send the draft into the RUNNING turn over the session's live-feedback
   *  channel (see {@link steerChannel}). Present only on sessions with a
   *  working delivery channel — when absent, the prompting branch renders its
   *  historical Stop-only form. `text` is the recorded/display form; `blocks`
   *  carries the full draft whenever it holds more than plain text (image
   *  attachments, file badges), encoded exactly like a normal send. Awaited:
   *  resolve = recorded (clear the draft); reject = failure, where a turn-end
   *  `NoActiveTurn` race falls back to the queue and anything else keeps the
   *  draft. */
  onSteer?: (text: string, blocks?: PromptInputBlock[]) => Promise<void>
  /** Which channel {@link onSteer} rides (`useSessionFeedback().channel`).
   *  Picks the honest copy for the mid-turn action: `native` = inserted into
   *  the turn immediately, `pull` = recorded as a note the agent reads on its
   *  next `check_user_feedback` call. Defaults to `pull` — the weaker promise
   *  — so a caller that wires `onSteer` and forgets this understates delivery
   *  rather than claiming an insert that never happened (same reason
   *  `FeedbackDialog.channel` defaults to `pull`). */
  steerChannel?: "native" | "pull"
  /** Open the live-feedback dialog (from the "+" menu). When omitted the entry
   *  is hidden (feature off). */
  onAddFeedback?: () => void
  /** Grey out the live-feedback "+" entry when a note can't be sent right now
   *  (no active turn / agent lacks the tool). */
  feedbackAddDisabled?: boolean
  /**
   * The current session's user prompts, oldest first — the ArrowUp/ArrowDown
   * recall history. A GETTER rather than an array on purpose: prompts are
   * append-only and the runtime store updates on every streaming token, so a
   * reactive prop would recompute (and re-render the composer) per token for a
   * list that is only read when the user presses Up/Down. Absent for a surface
   * with no session, or a brand-new one — which then simply has no history.
   */
  getSentHistory?: () => string[]
  injectContent?: ComposerInjectContent | null
  onInjectConsumed?: () => void
  /**
   * Give the composer box the roomier floor, for the welcome (new-conversation)
   * input; active and historical conversations keep the compact default. Owned
   * here rather than passed as a `min-h-*` in `className` because the box's
   * floor and the editable area's are two halves of one number, and only this
   * component knows the action row that separates them.
   */
  tall?: boolean
}

// Non-image files attach as inline file badges in the editor (like `@`-file
// references), not as out-of-band chips. A file with a real `file://` path uses
// that uri directly (it serializes to a ResourceLink and round-trips through the
// draft doc untouched). A path-less file (a local-desktop paste/drop carrying
// inline bytes — an embedded resource or a `data:` link) can't live in the doc,
// so its badge carries an inert `codeg://embedded/…` display uri
// (`buildEmbeddedReferenceUri`) while the real bytes-bearing block is held in the
// `embeddedPayloadsRef` map keyed by that uri. `docToPromptBlocks` drops the
// embedded badge from the prose; `buildDraft` appends the mapped block for every
// embedded badge still in the document. The `codeg://` scheme is never a real
// path (no collision with a genuine attachment) and survives the transcript's
// sanitize/harden pipeline, so it renders as an inert file badge, not a blocked
// link — see {@link buildEmbeddedReferenceUri} / {@link isEmbeddedReferenceUri}.

/** Drop embedded-attachment reference badges from a draft document before it is
 *  persisted: their bytes live only in the in-memory `embeddedPayloadsRef` map
 *  (never serialized into the draft), so a restored badge would send nothing.
 *  Identified purely by the unambiguous `codeg://embedded/…` display uri (no map
 *  needed) — a real `file://` attachment is never matched. Stripping at save
 *  keeps the live badge visible this session but matches the pre-existing
 *  behavior where out-of-band pasted bytes don't survive a draft round-trip. */
// 快捷消息在 `/` 菜单里按这个搜：有标题按标题，没标题按内容。
function quickMessageSlashKey(message: QuickMessage): string {
  return message.title || message.content
}

// 带空格的搜索词只按标题找：有标题、有内容，标题里原样（不分大小写、不去
// 首尾空格）包含这段字。打「/compact 」（后面跟了空格）是要接着写命令参数，
// 不能因为有条快捷消息叫「compact」就弹出来、回车把字替掉。
function quickMessageTitleContains(
  message: QuickMessage,
  query: string
): boolean {
  if (!message.title || !message.content) return false
  return message.title.toLowerCase().includes(query.toLowerCase())
}

// 快捷消息的标题可以带空格（「QA 问候」），命令的 `/\S*` 规则一碰到空格就断了。
// 光标前从右往左找行首或空白后面的 `/`，后面那段带空格、而且是某条快捷消息
// 标题的一部分，就返回这段当搜索词；对不上任何标题就是普通的一句话，返回 null。
function spacedQuickMessageQuery(
  before: string,
  quickMessages: readonly QuickMessage[]
): string | null {
  if (quickMessages.length === 0) return null
  for (let i = before.length - 1; i >= 0; i--) {
    if (before[i] !== "/") continue
    if (i > 0 && !/\s/.test(before[i - 1])) continue
    const query = before.slice(i + 1)
    // 不带空格的交给 `/\S*` 那条规则；`/` 后面紧跟空格的不算。
    if (!/\s/.test(query) || /^\s/.test(query)) continue
    if (
      quickMessages.some((message) => quickMessageTitleContains(message, query))
    )
      return query
  }
  return null
}

function stripEmbeddedReferences(doc: JSONContent): JSONContent {
  if (!doc.content) return doc
  const content: JSONContent[] = []
  for (const child of doc.content) {
    if (
      child.type === "reference" &&
      typeof child.attrs?.uri === "string" &&
      isEmbeddedReferenceUri(child.attrs.uri)
    ) {
      continue
    }
    content.push(stripEmbeddedReferences(child))
  }
  return { ...doc, content }
}

/** 一组图片附件的样子（哪几张、传好了没有），用来看它和存下的那份一不一样。 */
function imageSignature(
  images: readonly { id: string; uri: string | null }[]
): string {
  return JSON.stringify(images.map((image) => [image.id, image.uri]))
}

/** The notice for a send held while the agent is still responding (see
 *  `handleSend`), under one id: pressing Enter into the hold again updates the
 *  toast on screen instead of stacking another copy of it. */
const HELD_WHILE_RESPONDING_TOAST = "composer-held-while-responding"
/** 编辑排队消息时删光再回车的提示（#1788），同一个 id 连按不叠。 */
const EMPTY_QUEUE_EDIT_TOAST = "composer-empty-queue-edit"
/**
 * 接键框交字时编辑器拿不到焦点，最多再试多少帧（#1302）。试完了接键框还留着，
 * 字不丢：用户点一下输入框就补进去。
 */
const TYPEAHEAD_FOCUS_RETRY_FRAMES = 30

function SelectorLoadingChip({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 px-3 py-2 text-sm text-muted-foreground">
      <span className="h-1.5 w-1.5 rounded-full bg-primary animate-pulse" />
      <span>{label}</span>
    </div>
  )
}

/**
 * 没有接键框的普通自动聚焦，编辑器拿不到焦点（新草稿那一格还没显示好）时最多
 * 再试几帧（约 1 秒，#1307）。有接键框时按 TYPEAHEAD_FOCUS_RETRY_FRAMES。
 */
const COMPOSER_FOCUS_RETRY_FRAMES = 60

export function MessageInput({
  onDraftChange,
  suppressAutoFocus = false,
  takeOverFocus = false,
  onSend,
  placeholder,
  ariaLabel,
  defaultPath,
  disabled = false,
  autoFocus = false,
  onFocus,
  className,
  isPrompting = false,
  onCancel,
  modes,
  configOptions,
  modeLoading = false,
  configOptionsLoading = false,
  selectedModeId,
  onModeChange,
  onConfigOptionChange,
  agentType,
  availableCommands,
  promptSuggestion,
  commandsLoading = false,
  promptCapabilities,
  attachmentTabId,
  contextConversationId,
  folderPickerOverride,
  draftStorageKey,
  isActive = false,
  showActiveFlow = false,
  onEnqueue,
  editingItemId,
  editingDraftText,
  editingDraftBlocks,
  isEditingQueueItem = false,
  onSaveQueueEdit,
  onCancelQueueEdit,
  onSteer,
  steerChannel = "pull",
  onAddFeedback,
  feedbackAddDisabled,
  injectContent,
  onInjectConsumed,
  getSentHistory,
  tall = false,
}: MessageInputProps) {
  const t = useTranslations("Folder.chat.messageInput")
  const tQueue = useTranslations("Folder.chat.messageQueue")
  // Kept as a separate binding from `t` so its call sites — exclusively
  // upload / attachment toasts — read as a single coherent group when
  // scanning the file. Same namespace, no extra runtime cost.
  const tAttach = useTranslations("Folder.chat.messageInput")
  // The send path's error copy, for the one refusal steering shares with it.
  const tLifecycle = useTranslations("Folder.chat.connectionLifecycle")
  // Skills read from disk feed the menu only for an agent that does not
  // advertise them itself: Codex under `$` (its native command set is very
  // small), Antigravity and OpenCode under `/` beside their commands (their
  // ACP servers list only commands, never a skill), and custom agents under `/`
  // from the skill directories their user declared (codeg cannot know what an
  // arbitrary ACP server advertises). Every other built-in agent surfaces its
  // skills through ACP `availableCommands`, so a disk scan would only repeat
  // them — skip it.
  const skillTrigger = diskSkillTrigger(agentType)
  // Pass the working dir so we see both global skills and folder-scoped
  // project skills (e.g. `{folder}/.codex/skills`). Without this, users
  // only ever saw global skills in the `$` autocomplete.
  const availableSkills = useAgentSkills(
    skillTrigger ? (agentType ?? null) : null,
    defaultPath ?? null
  )
  const skillPrefix = agentType === "codex" ? "$" : "/"
  // Exactly what the `/`·`$` menu below can offer. Seeding or pasting text turns
  // a bare `/cmd`·`$skill` token into a badge only when it is on this list, so
  // prose the agent has no command for stays prose.
  const knownInvocations = useMemo(
    () =>
      buildKnownInvocations(availableCommands, availableSkills, skillPrefix),
    [availableCommands, availableSkills, skillPrefix]
  )
  // The hydration effects below read the list through this ref inside their
  // deferred frame, never from their dependency array. `buildKnownInvocations`
  // mints a fresh Set whenever the agent re-advertises (and on every render for
  // a host that passes `availableCommands={conn.availableCommands ?? []}`), and
  // those effects claim a one-shot guard synchronously but do the restore in a
  // rAF whose cleanup cancels it: a new identity landing in that gap would
  // cancel the frame and then bail on the already-claimed guard, dropping the
  // draft entirely. Reading it late is also the more accurate answer — it is
  // whatever the agent advertises at the moment the content is actually seeded.
  const knownInvocationsRef = useRef(knownInvocations)
  useEffect(() => {
    knownInvocationsRef.current = knownInvocations
  }, [knownInvocations])
  const { shortcuts } = useShortcutSettings()
  const effectiveDraftStorageKey = draftStorageKey ?? null
  const resolvedPlaceholder = placeholder ?? t("askAnything")
  // The predicted follow-up prompt, only where sending it could follow: never
  // mid-turn (Enter then queues or steers), never into a queued message being
  // edited, never into a composer that cannot send.
  const offeredSuggestion =
    !isPrompting && !disabled && !isEditingQueueItem
      ? promptSuggestion?.trim() || null
      : null
  const editorRef = useRef<RichComposerHandle>(null)
  // Prompt-history navigation. `historyRef` is seeded from `getSentHistory`
  // lazily, the first time the user steps into history, so a session that never
  // uses it pays nothing.
  const historyRef = useRef<string[]>([])
  const historyIndexRef = useRef<number | null>(null)
  const historyDraftRef = useRef<{
    json: JSONContent | null
    text: string
  } | null>(null)
  // True while the history itself writes the document, so the resulting
  // onChange is not mistaken for a user edit that ends navigation.
  const applyingHistoryRef = useRef(false)
  /** When the draft last changed (`performance.now()`). */
  const editedAtRef = useRef(0)
  // A conversation switch ends navigation: the recalled entries and the stashed
  // draft belong to the session that was on screen. The next Up re-seeds from
  // the new session's own prompts.
  useEffect(() => {
    historyIndexRef.current = null
    historyDraftRef.current = null
    historyRef.current = []
  }, [effectiveDraftStorageKey])
  const containerRef = useRef<HTMLDivElement>(null)
  const glassRef = useRef<HTMLDivElement>(null)
  useGlassRefraction(glassRef, "pane")
  // The editor owns the content now; this mirror of its empty state drives the
  // send button and `hasSendableContent`.
  const [composerEmpty, setComposerEmpty] = useState(true)
  // Flips true once the RichComposer's async (immediatelyRender:false) editor has
  // mounted, so the hydration effect can use the imperative handle.
  const [composerReady, setComposerReady] = useState(false)
  // 指向最新的 handleSend（在下面定义），接键框交字时按了发送键用（#1302）。
  const handleSendRef = useRef<() => void>(() => {})
  // 指向最新的 buildDraft（在下面定义），收起输入框时用。
  const buildDraftRef = useRef<() => PromptDraft | null>(() => null)
  const isActiveRef = useRef(isActive)
  isActiveRef.current = isActive

  const syncComposerEmpty = useCallback(() => {
    const ed = editorRef.current?.getEditor()
    setComposerEmpty(ed ? isComposerEmpty(ed) : true)
  }, [])

  // What this composer holds that its saved draft may not show yet — typing
  // inside the save debounce, image attachments (never saved), a file still
  // being read or uploaded — reported per draft key for the tab store, which
  // reads it before tidying a "blank" draft tab away. An intake is reported
  // the moment it starts; the rest once React has committed it (below).
  const composerId = useId()
  const reportIntakeStart = useCallback(() => {
    if (!effectiveDraftStorageKey) return
    setLiveComposerContent(
      effectiveDraftStorageKey,
      `${composerId}:intake`,
      true
    )
  }, [composerId, effectiveDraftStorageKey])

  // 所在的对话区（`ConversationShell` 给的）：系统拖放按整个对话区判断落点，
  // 经过时报上去，由对话区画高亮。不在对话区里时只认自己的外框。
  const dropZone = useComposerDropZone()

  // Attachments (images → thumbnail strip, files → inline badges) and the "+"
  // menu's insertable shortcuts. Both are shared with the to-do task composers,
  // so paste/drop/pick and the skill/quick-message entries behave identically
  // wherever a prompt is written.
  const attach = useComposerAttachments({
    editorRef,
    containerRef,
    dropZoneRef: dropZone?.zoneRef,
    disabled,
    promptCapabilities,
    attachmentTabId,
    defaultPath,
    logLabel: "MessageInput",
    onIntakeStart: reportIntakeStart,
  })
  const {
    attachments,
    embeddedPayloadsRef,
    clearAttachments,
    hasUploadingImage,
    hydrateFromBlocks,
    imagePromptBlocks,
    parkAttachments,
    setAttachments,
    unparkAttachments,
  } = attach

  // #2093：草稿里的图片存在浏览器本地（draft-images），刷新后跟文字一起回来。
  // `draftImagesSyncKey` 是「图片已经从存储里读回来、可以往回存」的草稿 key：
  // 读回来之前、编辑排队消息期间（输入框里是那条消息的图片）都不存，免得把
  // 存着的图片冲掉，或把排队消息的图片当成草稿存进去。
  const [draftImagesSyncKey, setDraftImagesSyncKey] = useState<string | null>(
    null
  )
  // 输入框里和存储对得上的那几张图片（读回来的、存下的）：别的标签页把这份
  // 草稿发出去、图片清掉了，只去掉这几张；没存下的只有这里有，留着。
  const storedImagesRef = useRef({ signature: "[]", ids: new Set<string>() })
  const isEditingQueueItemRef = useRef(isEditingQueueItem)
  isEditingQueueItemRef.current = isEditingQueueItem
  const restoreDraftImages = useCallback(
    (key: string, isStale: () => boolean) => {
      void loadDraftImages(key).then((images) => {
        if (isStale() || isEditingQueueItemRef.current) return
        storedImagesRef.current = {
          signature: imageSignature(images),
          ids: new Set(images.map((image) => image.id)),
        }
        if (images.length > 0) {
          setAttachments((prev) => {
            const ids = new Set(prev.map((item) => item.id))
            const restored = images
              .filter((image) => !ids.has(image.id))
              .map((image) => ({ ...image, type: "image" as const }))
            return restored.length > 0 ? [...restored, ...prev] : prev
          })
        }
        setDraftImagesSyncKey(key)
      })
    },
    [setAttachments]
  )
  useEffect(() => {
    if (!effectiveDraftStorageKey) return
    setDraftImagesSyncKey(null)
    storedImagesRef.current = { signature: "[]", ids: new Set() }
    // 正在编辑排队消息：编辑结束时再读（见下面还原草稿的 effect）
    if (isEditingQueueItemRef.current) return
    let stale = false
    restoreDraftImages(effectiveDraftStorageKey, () => stale)
    return () => {
      stale = true
    }
  }, [effectiveDraftStorageKey, restoreDraftImages])
  useEffect(() => {
    if (isEditingQueueItem) setDraftImagesSyncKey(null)
  }, [isEditingQueueItem])
  const menuShortcuts = useComposerShortcuts({
    editorRef,
    agentType: agentType ?? null,
    onAfterInsert: syncComposerEmpty,
    logLabel: "MessageInput",
  })

  // Whether the async Clipboard read API is usable here. It's absent in
  // non-secure web deployments served over HTTP/LAN (see installClipboardFallback
  // in lib/utils, which only shims writeText), so the composer's custom
  // right-click "Paste" can't work there. When false we keep the radix context
  // menu disabled and let the browser's native menu through — its Paste still
  // works over the editable text. Resolved on the client after mount so SSR and
  // the first client render agree (no hydration mismatch on the trigger).
  const [clipboardReadSupported, setClipboardReadSupported] = useState(false)
  // 手指当主指针（手机、平板）时也不启用自定义右键菜单：长按要留给系统自带的
  // 选字、粘贴菜单，自定义菜单会把它拦掉。随指针变化（平板接上鼠标）跟着切换。
  const isCoarsePointer = useIsCoarsePointer()
  // 触屏没有 Tab 键：提示改成点 RichComposer 画在右上角的「填入」按钮
  // （点灰字不填，#2863）。
  const shownPlaceholder = offeredSuggestion
    ? t(isCoarsePointer ? "promptSuggestionTouch" : "promptSuggestion", {
        suggestion: offeredSuggestion,
      })
    : resolvedPlaceholder
  // Snapshotted when the custom right-click menu opens: whether the editor holds
  // a non-empty selection, which gates the Cut/Copy items. Read from the editor's
  // ProseMirror state (not the DOM Selection) so it stays correct after the radix
  // menu takes focus.
  const [contextSelectionActive, setContextSelectionActive] = useState(false)
  // The token the last right click landed on, selected before the menu opened
  // so every item below acts on it. Null when the pointer found nothing to act
  // on (whitespace, the chrome around the text); cleared when the menu closes.
  const [contextToken, setContextToken] = useState<TextToken | null>(null)
  const isPromptingRef = useRef(isPrompting)
  const hydratedRef = useRef(false)
  // Tracks the last queue-item id hydrated, so a re-edit of the *same* item
  // doesn't clobber the user's in-progress changes — keyed on id, not display
  // text (two attachment-only items share the text "Attached 1 attachment").
  const prevEditingItemIdRef = useRef<string | null>(null)
  // 内容已经放进输入框的那条（放是下一帧的事）。
  const [shownQueueEditId, setShownQueueEditId] = useState<string | null>(null)
  // 点排队消息的「编辑」那一刻输入框的样子：编辑借用同一个输入框，编辑完放回去。
  // 只在内存里有的（内嵌的文件、光标、翻到的那条历史）存储里读不回来，所以要记。
  const parkedComposerRef = useRef<{
    key: string | null
    doc: JSONContent
    attachments: ParkedAttachments
    selection: { from: number; to: number }
    history: {
      index: number | null
      draft: { json: JSONContent | null; text: string } | null
    }
    /** 正显示着「可能已经发过」要比的那段字。 */
    restored: boolean
    /** 这时发送会发出去的内容，见 `clearSentDraft`。 */
    draft: PromptDraft | null
  } | null>(null)
  // Bridge so the early `onChange` handler can call the editor-driven slash
  // detection that is defined further down (after the slash state).
  const detectSlashTriggerRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    isPromptingRef.current = isPrompting
  }, [isPrompting])

  useEffect(() => {
    // navigator.clipboard is undefined at runtime in non-secure contexts even
    // though the DOM types claim it is always present, so guard with typeof.
    setClipboardReadSupported(
      typeof navigator !== "undefined" &&
        typeof navigator.clipboard?.readText === "function"
    )
  }, [])

  // Localized group headings + panel chrome for the `@` mention panel.
  const { groupLabels: referenceGroupLabels, uiLabels: mentionUiLabels } =
    useComposerMentionLabels()

  // Live data sources for the unified `@` mention panel. Pre-warmed only while
  // this composer is the active one (`enabled`). Referentially stable.
  const referenceSearch = useReferenceSearch({
    defaultPath: defaultPath ?? null,
    enabled: isActive,
    labels: referenceGroupLabels,
  })

  // Debounced v2 draft persistence. We snapshot the Tiptap *document* (JSON, not
  // Markdown) ~300ms after the last change so inline reference badges survive a
  // reload — a Markdown round-trip would downgrade them to plain links.
  const draftSaveTimerRef = useRef<number | null>(null)
  // 上一次和存储对上时（读回来、存下、清掉）输入框里是什么。现在还和它一样，
  // 说明这里没有没存过的字，别的标签页把这份草稿改了、发出去了就能跟着变
  // （见 `followStoredDraft`）；不一样就不动。`kept`：别的标签页改过，但这里有
  // 存不下的内容（内嵌的文件），没跟——存储里那份就不是这里的了，发送时不清它。
  const settledDraftRef = useRef<{
    key: string
    text: string
    kept?: boolean
  } | null>(null)
  // 正在把存储里的草稿放进输入框：这不是用户打的字，不用再存一遍。再存一遍的话，
  // 别的标签页这 300ms 里刚发出去的会被写回本机存储。
  const applyingStoredDraftRef = useRef<"restore" | "follow" | null>(null)
  /** 从草稿读回来（不是在这里打的）的字，给「可能已经发过」的提示去比；没有就是 null。 */
  const [restoredText, setRestoredText] = useState<string | null>(null)
  const restoredTextRef = useRef(restoredText)
  restoredTextRef.current = restoredText
  /** 输入框现在的内容，写成存草稿的那种样子；空的是空字符串。 */
  const draftSnapshot = useCallback((): string => {
    const ed = editorRef.current
    if (!ed || ed.isEmpty()) return ""
    return JSON.stringify(stripEmbeddedReferences(ed.getJSON()))
  }, [])
  /** 把读到的草稿放进输入框（没有草稿就清空），记下这时和存储是对上的。 */
  const showStoredDraft = useCallback(
    (
      key: string,
      loaded: LoadedDraftV2,
      reason: "restore" | "follow" = "restore"
    ) => {
      const ed = editorRef.current
      if (!ed) return
      if (loaded?.kind === "legacyMarkdown") {
        // 旧版存的纯文字：照常当成改动存一遍，存成新格式
        ed.setText(loaded.markdown)
      } else {
        applyingStoredDraftRef.current = reason
        try {
          if (loaded) ed.setDoc(loaded.doc)
          else ed.clear()
        } finally {
          applyingStoredDraftRef.current = null
        }
        settledDraftRef.current = { key, text: draftSnapshot() }
      }
      setRestoredText(ed.isEmpty() ? null : ed.getText())
    },
    [draftSnapshot]
  )
  /**
   * 别的标签页把这份草稿发出去、删光、改掉了：这里没有没存过的字，就跟着变，
   * 发出去的不再留在这个输入框里。这里正在打字、在编辑排队消息、在翻历史时不动，
   * 等那件事做完再对。
   */
  const followStoredDraft = useCallback(() => {
    const key = effectiveDraftStorageKey
    const ed = editorRef.current
    if (!key || !ed) return
    if (
      isEditingQueueItemRef.current ||
      historyIndexRef.current !== null ||
      draftSaveTimerRef.current != null
    )
      return
    const stored = storedImagesRef.current
    if (stored.ids.size > 0 && !hasStoredDraftImages(key)) {
      storedImagesRef.current = { signature: "[]", ids: new Set() }
      setAttachments((prev) => prev.filter((item) => !stored.ids.has(item.id)))
    }
    const settled = settledDraftRef.current
    const now = draftSnapshot()
    if (settled?.key !== key || settled.text !== now) return
    const loaded = loadMessageInputDraftV2(key)
    if (loaded?.kind === "legacyMarkdown") return
    if ((loaded ? JSON.stringify(loaded.doc) : "") === now) return
    if (now && now !== JSON.stringify(ed.getJSON())) {
      settledDraftRef.current = { ...settled, kept: true }
      return
    }
    showStoredDraft(key, loaded, "follow")
  }, [effectiveDraftStorageKey, draftSnapshot, setAttachments, showStoredDraft])
  useEffect(() => {
    if (!effectiveDraftStorageKey) return
    return subscribeForeignDraft(effectiveDraftStorageKey, followStoredDraft)
  }, [effectiveDraftStorageKey, followStoredDraft])
  /** Persist (or clear) the draft from the document as it stands right now. */
  const writeDraftNow = useCallback(() => {
    const ed = editorRef.current
    const key = effectiveDraftStorageKey
    if (!ed || !key) return
    const text = draftSnapshot()
    setRestoredText((prev) => (prev === null || !text ? null : ed.getText()))
    const settled = settledDraftRef.current
    if (settled?.key === key && settled.text === text) {
      // 打了又删回原样：没有新的字要存，看看这期间别的标签页有没有动过
      followStoredDraft()
      return
    }
    settledDraftRef.current = { key, text }
    if (!text) {
      clearMessageInputDraftV2(key)
    } else {
      saveMessageInputDraftV2(key, stripEmbeddedReferences(ed.getJSON()))
    }
  }, [effectiveDraftStorageKey, draftSnapshot, followStoredDraft])
  const scheduleDraftSave = useCallback(() => {
    if (typeof window === "undefined") return
    if (!effectiveDraftStorageKey || isEditingQueueItem) return
    if (draftSaveTimerRef.current != null) {
      window.clearTimeout(draftSaveTimerRef.current)
    }
    const key = effectiveDraftStorageKey
    const land = () => {
      registerPendingDraftSave(key, composerId, null)
      if (draftSaveTimerRef.current != null) {
        window.clearTimeout(draftSaveTimerRef.current)
        draftSaveTimerRef.current = null
      }
      writeDraftNow()
    }
    draftSaveTimerRef.current = window.setTimeout(land, 300)
    // #1677：防抖里还没存的这次登记上，标签那边按存下的草稿判断前能先落盘
    registerPendingDraftSave(key, composerId, land)
  }, [composerId, effectiveDraftStorageKey, isEditingQueueItem, writeDraftNow])
  /**
   * Land a *pending* debounced save immediately, before something other than
   * the user replaces the document. A save scheduled by the keystrokes that
   * preceded a prompt recall would otherwise fire ~300ms later — after the
   * recall — and store the recalled prompt in place of the draft it replaced.
   */
  const flushDraftSave = useCallback(() => {
    if (typeof window === "undefined") return
    if (draftSaveTimerRef.current == null) return
    window.clearTimeout(draftSaveTimerRef.current)
    draftSaveTimerRef.current = null
    if (effectiveDraftStorageKey) {
      registerPendingDraftSave(effectiveDraftStorageKey, composerId, null)
    }
    writeDraftNow()
  }, [composerId, effectiveDraftStorageKey, writeDraftNow])

  // 输入框卸掉时（标签被挤掉、预览标签换成别的会话），还在 300ms 防抖里的那次
  // 保存当场做掉：不然刚打的字丢了，刚发出去的又留在存储里。要用 layout effect
  // 的清理：这时编辑器还在，普通 effect 清理时已经拿不到了。
  const flushDraftSaveRef = useRef(flushDraftSave)
  useLayoutEffect(() => {
    flushDraftSaveRef.current = flushDraftSave
  }, [flushDraftSave])
  useLayoutEffect(() => () => flushDraftSaveRef.current(), [])
  // 换了草稿 key 或卸载时撤掉登记（定时器本身照原来的处理）
  useEffect(() => {
    if (!effectiveDraftStorageKey) return
    return () =>
      registerPendingDraftSave(effectiveDraftStorageKey, composerId, null)
  }, [composerId, effectiveDraftStorageKey])

  // One-time hydration once the editor is ready: a queue-edit payload, else a v2
  // draft document (or a legacy v1 Markdown draft migrated forward). Guarded so
  // it never re-runs and clobbers later user edits.
  useEffect(() => {
    if (!composerReady || hydratedRef.current) return
    hydratedRef.current = true
    if (!editorRef.current) return
    // Bookkeeping stays synchronous so the sibling re-hydrate effect below sees
    // the claimed item and doesn't double-hydrate; only the editor mutation is
    // deferred to the next frame. Restoring a draft/queue payload that contains
    // a reference badge inserts a React NodeView, which @tiptap/react renders
    // with a synchronous flushSync() — running that here in the effect body
    // trips React's "flushSync from inside a lifecycle method" warning.
    if (
      isEditingQueueItem &&
      (editingDraftBlocks != null || editingDraftText != null)
    ) {
      prevEditingItemIdRef.current = editingItemId ?? null
    }
    const raf = requestAnimationFrame(() => {
      const ed = editorRef.current
      if (!ed) return
      if (
        isEditingQueueItem &&
        (editingDraftBlocks != null || editingDraftText != null)
      ) {
        const editor = ed.getEditor()
        if (editingDraftBlocks && editingDraftBlocks.length > 0 && editor) {
          // Full fidelity: restore inline badges + images from the blocks.
          hydrateFromBlocks(
            editor,
            editingDraftBlocks,
            knownInvocationsRef.current
          )
        } else if (editingDraftText != null) {
          ed.setText(editingDraftText)
        }
      } else if (effectiveDraftStorageKey) {
        const key = effectiveDraftStorageKey
        const loaded = loadMessageInputDraftV2(key)
        if (loaded) showStoredDraft(key, loaded)
        else settledDraftRef.current = { key, text: "" }
      }
      const editor = ed.getEditor()
      setComposerEmpty(editor ? isComposerEmpty(editor) : true)
      setShownQueueEditId(prevEditingItemIdRef.current)
    })
    return () => cancelAnimationFrame(raf)
  }, [
    composerReady,
    isEditingQueueItem,
    editingItemId,
    editingDraftText,
    editingDraftBlocks,
    effectiveDraftStorageKey,
    hydrateFromBlocks,
    showStoredDraft,
  ])

  // Focus the composer the moment the editor exists and this tab is active, so
  // the caret lands as soon as the chat opens — without waiting for the ACP
  // connection to come up. The editor is always editable (RichComposer receives
  // no `disabled`; sends are gated in `handleSend`, not editability), so the old
  // `!disabled` gate only postponed the caret until "connected" for no real
  // reason. Deliberately NOT keyed on `disabled`: once focus lands on open, a
  // later connect (disabled → false) must never re-run this and yank focus back.
  // Keyed on `composerReady` because `immediatelyRender: false` builds the
  // editor a tick after mount (mirrors the hydration effect's gate). Ordered
  // after that hydration effect so this rAF runs after its setContent, landing
  // the caret at the end of a restored draft rather than before it.
  //
  // Skipped on a coarse pointer, where focusing the editor raises the soft
  // keyboard over the transcript. Each trigger here is a moment the user is
  // more likely reading than typing: a session opening, a switch to one, a turn
  // ending. Tapping the composer still focuses it (natively in the text, the
  // chrome-press handler in the padding), so the keyboard comes up on demand.
  // The pointer kind is read when the focus would happen, not subscribed to.
  // Every open tab keeps its composer mounted, so a subscription would cost
  // each one a listener and a re-render on every pointer change. As a
  // dependency here it would also focus an idle composer when the pointer turns
  // fine (a 2-in-1 docking to its mouse).
  //
  // #1302：新建会话那一下到这里聚焦之间打的字，由接键框先收着
  // （lib/composer-typeahead），聚焦时接到光标处（草稿恢复之后，即末尾）。
  // 正在输入法组合时先不挪焦点（会打断组合），等交接时再聚焦。用户在输入框
  // 准备好之前按 Esc / 点了别处的，接键框认领但不交字，这里也不聚焦，焦点留在
  // 用户放的地方。
  //
  // 交接时接键框还拿着焦点：先同步把焦点拿到编辑器（tiptap 的 focus() 晚一帧
  // 才真聚焦，先撤接键框的话这一帧焦点在页面上，打的字就丢了），拿到了才插字、
  // 让接键框撤；拿不到（标签还没显示出来之类）就不接，接键框接着收字，下一帧
  // 再试。用户在接键框里按了发送键的，插完那一段照常发送（没连上时和在输入框
  // 里按回车一样进排队区），之后打的留在输入框里。
  const insertTypeahead = useCallback(
    (text: string, submitAt: number | null) => {
      const ed = editorRef.current
      if (!ed) return
      if (submitAt === null) {
        if (text) ed.insertTextAtCursor(text)
        return
      }
      const head = text.slice(0, submitAt)
      const tail = text.slice(submitAt)
      if (head) ed.insertTextAtCursor(head)
      handleSendRef.current()
      if (tail) ed.insertTextAtCursor(tail)
    },
    []
  )
  const focusAndClaimTypeahead = useCallback(() => {
    let cancelled = false
    let retryRaf: number | null = null
    let retries = 0
    let cancelTake = () => {}
    const attempt = (): boolean => {
      const taken = takeComposerTypeahead(
        attachmentTabId,
        (text, { submitAt }) => {
          const ed = editorRef.current
          const view = ed?.getEditor()?.view
          if (ed && view && !view.isDestroyed) {
            if (!view.hasFocus()) view.focus()
            if (view.hasFocus()) {
              // 光标放到末尾（草稿恢复之后）再插。
              ed.focus()
              insertTypeahead(text, submitAt)
              return true
            }
          }
          if (!cancelled && retries < TYPEAHEAD_FOCUS_RETRY_FRAMES) {
            retries += 1
            retryRaf = requestAnimationFrame(() => {
              retryRaf = null
              if (!cancelled) attempt()
            })
          }
          return false
        }
      )
      cancelTake = taken.cancel
      return taken.claimed
    }
    // #1307：没有接键框的普通自动聚焦，这一帧编辑器也可能拿不到焦点（新草稿
    // 那一格还没显示好），之后每帧看一次，没进编辑器就当场再聚焦，最多试
    // COMPOSER_FOCUS_RETRY_FRAMES 帧。用户这期间点了别处、或者又开了接键框
    // （又新建了会话），就不再抢焦点。
    let plainRaf: number | null = null
    let plainFrames = 0
    const stopPlainRetry = () => {
      if (plainRaf != null) cancelAnimationFrame(plainRaf)
      plainRaf = null
      document.removeEventListener("pointerdown", stopPlainRetry, true)
      document.removeEventListener("mousedown", stopPlainRetry, true)
    }
    const plainCheck = () => {
      plainRaf = null
      if (cancelled) return
      const view = editorRef.current?.getEditor()?.view
      const active = document.activeElement
      if (active instanceof HTMLElement && active.dataset.composerTypeahead) {
        return stopPlainRetry()
      }
      if (view && !view.isDestroyed) {
        if (view.hasFocus()) return stopPlainRetry()
        // 当场聚焦（Tiptap 的 focus 命令要晚一帧才真的挪焦点）。
        view.focus()
        if (view.hasFocus()) return stopPlainRetry()
      }
      plainFrames += 1
      if (plainFrames >= COMPOSER_FOCUS_RETRY_FRAMES) return stopPlainRetry()
      plainRaf = requestAnimationFrame(plainCheck)
    }
    const startPlainRetry = () => {
      document.addEventListener("pointerdown", stopPlainRetry, true)
      document.addEventListener("mousedown", stopPlainRetry, true)
      plainRaf = requestAnimationFrame(plainCheck)
    }
    if (!attempt()) {
      editorRef.current?.focus()
      startPlainRetry()
    }
    return () => {
      cancelled = true
      if (retryRaf != null) cancelAnimationFrame(retryRaf)
      stopPlainRetry()
      cancelTake()
    }
  }, [attachmentTabId, insertTypeahead])
  useEffect(() => {
    // Historical chat composers manage expansion explicitly; autofocus on
    // activation or turn completion would reopen their collapsed input.
    if (!isActive || !composerReady || isPrompting || suppressAutoFocus) return
    if (isPrimaryPointerCoarse()) return
    let cancelTake: (() => void) | null = null
    const raf = requestAnimationFrame(() => {
      cancelTake = focusAndClaimTypeahead()
    })
    // Dropped if the tab goes inactive or a turn starts before the frame runs.
    // A tiled group keeps that composer on screen, where it would take the caret.
    return () => {
      cancelAnimationFrame(raf)
      cancelTake?.()
    }
  }, [
    isActive,
    composerReady,
    isPrompting,
    suppressAutoFocus,
    focusAndClaimTypeahead,
  ])
  // #2450：首屏的输入框换成这个输入框时接过焦点（只在挂上后第一次准备好时
  // 做一次，之后照上面的规则）。光标落在草稿恢复之后，即末尾。
  const focusTakenOverRef = useRef(false)
  useEffect(() => {
    if (!takeOverFocus || focusTakenOverRef.current) return
    if (!isActive || !composerReady) return
    let cancelTake: (() => void) | null = null
    const raf = requestAnimationFrame(() => {
      focusTakenOverRef.current = true
      cancelTake = focusAndClaimTypeahead()
    })
    return () => {
      cancelAnimationFrame(raf)
      cancelTake?.()
    }
  }, [takeOverFocus, isActive, composerReady, focusAndClaimTypeahead])
  // 「新建会话」复用了已经开着、已经准备好的这个草稿时，上面的聚焦不会再跑：
  // 接键框一打开就把焦点和字收回来。
  useEffect(() => {
    if (!isActive || !composerReady || suppressAutoFocus || !attachmentTabId)
      return
    let raf: number | null = null
    let cancelTake: (() => void) | null = null
    const unsubscribe = subscribeComposerTypeahead((tabId) => {
      if (tabId !== attachmentTabId) return
      if (raf != null) cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        raf = null
        cancelTake = focusAndClaimTypeahead()
      })
    })
    return () => {
      unsubscribe()
      if (raf != null) cancelAnimationFrame(raf)
      cancelTake?.()
    }
  }, [
    isActive,
    composerReady,
    suppressAutoFocus,
    attachmentTabId,
    focusAndClaimTypeahead,
  ])

  // 接键框被 Esc、点别处撤掉（包括输入法组合中被点别处打断时），字还留给这个
  // 标签：输入框下次拿到焦点（用户点回来）时补到光标处；组合还没确认的，等
  // 确认后再补。
  const handleEditorFocus = useCallback(() => {
    if (hasComposerTypeahead(attachmentTabId)) {
      takeComposerTypeahead(
        attachmentTabId,
        (text, { submitAt }) => insertTypeahead(text, submitAt),
        { focused: true }
      )
    }
    onFocus?.()
  }, [attachmentTabId, insertTypeahead, onFocus])

  /** 开始编辑排队消息：把输入框现在的样子收起来。 */
  const parkComposer = useCallback(() => {
    // 编辑期间不存草稿：还在防抖里的那次先存下来，免得晚 300ms 才写、把排队消息
    // 当成草稿存进去；中途刷新、切走也靠它。
    flushDraftSave()
    // 刚保存完上一条就又点了一条：上次收着的还没放回去，现在框里是空的
    if (parkedComposerRef.current) return
    const ed = editorRef.current
    const editor = ed?.getEditor()
    if (!ed || !editor) return
    const key = effectiveDraftStorageKey
    // 存着的草稿还没读进输入框（刚打开就点了「编辑」）：编辑完从存储里读
    if (key && settledDraftRef.current?.key !== key) return
    const { anchor, head } = editor.state.selection
    parkedComposerRef.current = {
      key,
      doc: ed.getJSON(),
      attachments: parkAttachments(),
      selection: { from: anchor, to: head },
      history: {
        index: historyIndexRef.current,
        draft: historyDraftRef.current,
      },
      restored: restoredTextRef.current !== null,
      draft: buildDraftRef.current(),
    }
  }, [effectiveDraftStorageKey, flushDraftSave, parkAttachments])
  /** 编辑结束：输入框回到点「编辑」之前的样子。输入框里那条排队消息的副本不能留，
   *  不然再按 Enter 就重复发一次（#425）。 */
  const unparkComposer = useCallback(() => {
    const ed = editorRef.current
    const editor = ed?.getEditor()
    if (!ed || !editor) return
    const key = effectiveDraftStorageKey
    const parked = parkedComposerRef.current
    parkedComposerRef.current = null
    historyIndexRef.current = null
    historyDraftRef.current = null
    if (parked && parked.key === key) {
      // 不是用户打的字：不用再存一遍，也不弹「/」菜单
      applyingStoredDraftRef.current = "follow"
      try {
        ed.setDoc(parked.doc)
      } finally {
        applyingStoredDraftRef.current = null
      }
      unparkAttachments(parked.attachments)
      historyIndexRef.current = parked.history.index
      historyDraftRef.current = parked.history.draft
      setRestoredText(parked.restored ? ed.getText() : null)
      editor.chain().setTextSelection(parked.selection).scrollIntoView().run()
      // 编辑期间别的标签页可能把这份草稿发出去、改掉了
      followStoredDraft()
    } else {
      unparkAttachments(null)
      if (key) showStoredDraft(key, loadMessageInputDraftV2(key))
      else ed.clear()
    }
    setComposerEmpty(isComposerEmpty(editor))
    // #2093：编辑期间草稿图片停着没存，把存着的读回来，再接着存
    if (key) restoreDraftImages(key, () => prevEditingItemIdRef.current != null)
    // 点「保存」「取消」以后按钮没了，焦点落空：还给输入框。焦点在别处的不抢；
    // 触屏上不弹键盘。
    if (
      isActiveRef.current &&
      document.activeElement === document.body &&
      !isPrimaryPointerCoarse()
    )
      editor.commands.focus()
  }, [
    effectiveDraftStorageKey,
    followStoredDraft,
    restoreDraftImages,
    showStoredDraft,
    unparkAttachments,
  ])

  // Re-hydrate when the user (re)edits a *different* queue item after the
  // initial mount hydration above. Keyed on the item id (not display text) so
  // switching between two items with identical text still reloads.
  useEffect(() => {
    if (
      isEditingQueueItem &&
      editingItemId != null &&
      editingItemId !== prevEditingItemIdRef.current
    ) {
      const startingEdit = prevEditingItemIdRef.current == null
      prevEditingItemIdRef.current = editingItemId
      if (startingEdit) parkComposer()
      // Same flushSync deferral as the hydration effect above: hydrateFromBlocks
      // can insert reference-badge NodeViews (synchronous @tiptap/react
      // flushSync). Mutation + focus run next frame, off the commit phase.
      const raf = requestAnimationFrame(() => {
        const editor = editorRef.current?.getEditor()
        if (editingDraftBlocks && editingDraftBlocks.length > 0 && editor) {
          hydrateFromBlocks(
            editor,
            editingDraftBlocks,
            knownInvocationsRef.current
          )
        } else if (editingDraftText != null) {
          editorRef.current?.setText(editingDraftText)
        }
        setComposerEmpty(editor ? isComposerEmpty(editor) : true)
        setShownQueueEditId(editingItemId)
        editorRef.current?.focus()
      })
      return () => cancelAnimationFrame(raf)
    } else if (!isEditingQueueItem) {
      const editEnded = prevEditingItemIdRef.current != null
      prevEditingItemIdRef.current = null
      if (!editEnded) return
      setShownQueueEditId(null)
      // 编辑结束：保存了、点了取消、按了 Esc，或者那条在编辑期间被删掉、发了出去。
      // 不随依赖变化取消：这次放回只排这一回，effect 因别的依赖重跑时
      // editEnded 已是 false，不会再排。
      requestAnimationFrame(() => {
        // 同一帧里又点了另一条的「编辑」：那条的内容优先，等它编辑完再放回。
        if (prevEditingItemIdRef.current == null) unparkComposer()
      })
    }
  }, [
    isEditingQueueItem,
    editingItemId,
    editingDraftText,
    editingDraftBlocks,
    hydrateFromBlocks,
    parkComposer,
    unparkComposer,
  ])

  // 那条的内容放进输入框以后登记上：改到一半的字按它的编号存进这台浏览器，刷新、
  // 关标签、直接去改另一条都不丢。换一条、卸掉时输入框里还是它，清理里当场存下，
  // 所以要用 layout effect。
  useLayoutEffect(() => {
    if (!isEditingQueueItem || editingItemId == null) return
    if (shownQueueEditId !== editingItemId) return
    return attachQueueEditComposer(editingItemId, {
      read: () =>
        editorRef.current?.getEditor() ? buildDraftRef.current() : undefined,
      // 放顶部：平常的右下角正好压着「保存」「取消」
      warnElsewhere: () =>
        toast.info(tQueue("alsoEditing"), { position: "top-center" }),
    })
  }, [isEditingQueueItem, editingItemId, shownQueueEditId, tQueue])
  // 只加了、去了图片，没动字
  useEffect(() => {
    if (prevEditingItemIdRef.current != null)
      touchQueueEdit(prevEditingItemIdRef.current)
  }, [attachments])

  useEffect(() => {
    if (!injectContent || !composerReady) return
    const payload = injectContent
    // Defer the editor mutation to the next frame. Inserting the skill badge
    // creates a React NodeView, which @tiptap/react renders with a synchronous
    // flushSync(); doing that here in the effect body runs flushSync during
    // React's commit phase and trips the "flushSync was called from inside a
    // lifecycle method" warning. Scheduling it out of the commit phase is the
    // same rAF pattern the hydration effects above use. onInjectConsumed fires
    // inside the frame so the synchronous body never flips injectContent → null
    // and lets the cleanup cancel our own rAF before it runs.
    const raf = requestAnimationFrame(() => {
      const handle = editorRef.current
      if ("handBack" in payload) {
        // Added after whatever the composer holds, never in its place. The
        // restore's edits reach `handleComposerChange` like typing does, so
        // the stored draft the send cleared is written again too.
        const editor = handle?.getEditor()
        if (editor) {
          hydrateFromBlocks(
            editor,
            payload.handBack,
            knownInvocationsRef.current,
            { append: true }
          )
          setComposerEmpty(isComposerEmpty(editor))
          // 退回来的这条不一定真没送到，送到过的话要写明
          setRestoredText(handle?.getText() || null)
        }
      } else if ("dropSkill" in payload) {
        const editor = handle?.getEditor()
        if (editor) {
          removeExpertReference(editor, payload.dropSkill)
          setComposerEmpty(isComposerEmpty(editor))
        }
      } else if (handle) {
        if (payload.mode === "append") {
          // Land at the end of whatever is already drafted, separated by a blank
          // line so a Markdown block (the quote) is never glued onto the tail of
          // the user's own sentence. `focus()` places the caret at end-of-doc
          // first: the user was interacting with the transcript, so the editor's
          // remembered selection is stale and could be anywhere.
          const editor = handle.getEditor()
          const existing = editor ? serializeDocToText(editor.state.doc) : ""
          handle.focus()
          handle.insertTextAtCursor(
            `${blankLineAfter(existing)}${payload.text}\n\n`
          )
        } else {
          const editor = handle.getEditor()
          const writtenSince =
            payload.since !== undefined &&
            editedAtRef.current > payload.since &&
            !!editor &&
            !isComposerEmpty(editor)
          if (!writtenSince) handle.setText(payload.text)
          // Prepend the skill as the leading invocation badge, so the sent
          // message opens with `${prefix}${id}`.
          if (payload.skill) {
            if (editor) {
              applyExpertReference(editor, {
                refType: "skill",
                id: payload.skill.id,
                label: payload.skill.label,
                uri: null,
                meta: { invocationPrefix: skillPrefix, scope: "expert" },
              })
            }
          }
          handle.focus()
        }
        setComposerEmpty(false)
      }
      onInjectConsumed?.()
    })
    return () => cancelAnimationFrame(raf)
  }, [
    injectContent,
    composerReady,
    skillPrefix,
    onInjectConsumed,
    hydrateFromBlocks,
  ])

  // A skill / expert badge freezes its invocation prefix (`$` for Codex, `/`
  // elsewhere) at insert time. On the welcome page users routinely click a
  // quick-skill card while the default agent is selected and only then switch to
  // Codex via the picker below — the badge would keep its `/` and Codex would
  // parse the leading `/skill` as a slash command and reject the turn. Re-stamp
  // the existing skill badges whenever the effective prefix changes so the
  // leading invocation always matches the selected agent (ACP slash commands
  // carry no scope and stay `/`). rAF-deferred like the sibling editor-mutation
  // effects to stay off React's commit phase — the badge NodeView re-renders via
  // a synchronous flushSync().
  useEffect(() => {
    if (!composerReady) return
    const raf = requestAnimationFrame(() => {
      const editor = editorRef.current?.getEditor()
      if (editor) restampSkillPrefixes(editor, skillPrefix)
    })
    return () => cancelAnimationFrame(raf)
  }, [skillPrefix, composerReady])

  const handleComposerChange = useCallback(() => {
    // The history's own writes are not edits. They must not end navigation, and
    // they must not be saved as the draft: overwriting the stored draft with a
    // recalled prompt would lose what the user had typed if they closed the tab
    // without stepping back down. An actual edit falls into the branch below
    // and saves normally.
    if (!applyingHistoryRef.current) {
      if (historyIndexRef.current !== null) {
        historyIndexRef.current = null
        historyDraftRef.current = null
      }
      editedAtRef.current = performance.now()
      if (!applyingStoredDraftRef.current) scheduleDraftSave()
      // 改到一半的排队消息另存一份，按那条的编号
      const editing = prevEditingItemIdRef.current
      if (editing != null) touchQueueEdit(editing)
    }
    syncComposerEmpty()
    // 跟着别的标签页变的，不是在这里打的「/」，不弹菜单
    if (applyingStoredDraftRef.current === "follow") return
    detectSlashTriggerRef.current?.()
  }, [syncComposerEmpty, scheduleDraftSave])

  // Arrow-key prompt history. RichComposer only calls this from the document
  // edge, so the caret keeps moving line by line inside a multi-line entry. A
  // step lands on the edge it travelled FROM — the top for older, the bottom
  // for newer — so pressing the same key again keeps going. Editing ends the
  // navigation (see `handleComposerChange`); re-entry always starts at the
  // newest prompt. Returns true to consume the key.
  const handleHistoryKeyDown = useCallback(
    (direction: HistoryDirection): boolean => {
      // Queue-edit mode owns the composer's content: recalling a chat prompt
      // would replace the queued message being edited.
      if (isEditingQueueItem) return false
      if (direction === "older" && historyIndexRef.current === null) {
        // Fresh navigation: seed here so a prompt sent since the last one is
        // included, then stash the box before the first recall replaces it.
        historyRef.current = getSentHistory?.() ?? []
      }
      const step = stepComposerHistory(
        historyRef.current,
        historyIndexRef.current,
        direction
      )
      if (step.action === "none") {
        // Keep the key while a navigation is open; with nothing to recall, let
        // it fall through to the editor's caret movement.
        return historyIndexRef.current !== null
      }
      if (step.enters) {
        historyDraftRef.current = {
          json: editorRef.current?.getJSON() ?? null,
          text: editorRef.current?.getText() ?? "",
        }
        // A save the typing just before this keypress scheduled would fire
        // ~300ms from now, AFTER the recall, and persist the recalled prompt
        // as the draft. Land it on the document it was scheduled for instead —
        // the stash above only lives in memory, so storage is what survives a
        // tab switch made while a recalled prompt is on screen.
        flushDraftSave()
      }
      applyingHistoryRef.current = true
      if (step.action === "show") {
        editorRef.current?.setText(step.text ?? "")
      } else {
        const draft = historyDraftRef.current
        if (draft?.json) editorRef.current?.setDoc(draft.json)
        else editorRef.current?.setText(draft?.text ?? "")
        historyDraftRef.current = null
      }
      // Land on the edge we travelled from, so the SAME key keeps stepping.
      editorRef.current
        ?.getEditor()
        ?.commands.focus(direction === "older" ? "start" : "end")
      applyingHistoryRef.current = false
      historyIndexRef.current = step.index
      // 翻回自己的草稿了：翻历史这期间别的标签页可能把它发出去了
      if (step.index === null) followStoredDraft()
      return true
    },
    [flushDraftSave, followStoredDraft, getSentHistory, isEditingQueueItem]
  )

  const handleComposerReady = useCallback(() => {
    setComposerReady(true)
  }, [])

  // Localised HERE, once, at the source: the settings chip, its accessible
  // name and every control in its popover all read these arrays, so one pass
  // covers them all. Non-DeepSeek agents get their arrays back unchanged,
  // identity included, so the memos below do not churn.
  const vocabulary = useAgentVocabulary(agentType)
  const availableModes = useMemo(
    () => vocabulary.modes(modes ?? []),
    [modes, vocabulary]
  )
  const availableConfigOptions = useMemo(
    () => vocabulary.configOptions(configOptions ?? []),
    [configOptions, vocabulary]
  )
  const hasConfigOptions = availableConfigOptions.length > 0
  const hasModes = availableModes.length > 0

  const effectiveModeId = useMemo(() => {
    if (!hasModes) return null
    if (
      selectedModeId &&
      availableModes.some((mode) => mode.id === selectedModeId)
    ) {
      return selectedModeId
    }
    return availableModes[0]?.id ?? null
  }, [hasModes, selectedModeId, availableModes])
  const showModeSelector =
    hasModes && Boolean(effectiveModeId) && !hasConfigOptions
  const showModeLoading = modeLoading && !hasConfigOptions && !showModeSelector
  const showConfigLoading = configOptionsLoading && !hasConfigOptions
  const showSelectorsLoading = showConfigLoading || showModeLoading
  const hasAnySelector =
    hasConfigOptions || showModeSelector || showSelectorsLoading
  const hasFolderBranchPicker = useConversationFolderBranchPickerVisible(
    attachmentTabId,
    folderPickerOverride
  )
  // 调度员页面的文件夹不在文件夹列表里，选择器不画；但这一行右边的上下文
  // 圆圈和连接状态照样要有，所以有会话号（不在标签页里的输入框）时也显示这一行。
  const showStatusRow = hasFolderBranchPicker || contextConversationId != null
  const imageAttachments = attach.imageAttachments
  const hasAttachments = attachments.length > 0
  const hasSendableContent = !composerEmpty || hasAttachments
  useEffect(() => {
    onDraftChange?.(hasSendableContent)
  }, [hasSendableContent, onDraftChange])

  // The committed half of the report above: what the composer holds, and
  // whether an intake is still in flight (once it settles, what it brought is
  // already in `hasSendableContent` here). `intakeRevision` re-runs this after
  // every intake, even one that started and settled within one render batch,
  // where `intakePending` reads false both times.
  const { intakePending, intakeRevision } = attach
  useEffect(() => {
    if (!effectiveDraftStorageKey) return
    const intakeId = `${composerId}:intake`
    setLiveComposerContent(
      effectiveDraftStorageKey,
      composerId,
      hasSendableContent
    )
    setLiveComposerContent(effectiveDraftStorageKey, intakeId, intakePending)
    // #1677：草稿文字之外的东西（图片附件、还在读的文件）单独报，标签那边
    // 靠它分辨「只有原样预填句」和「预填句加了图片」
    setLiveComposerUnsavedAttachments(
      effectiveDraftStorageKey,
      composerId,
      hasAttachments || intakePending
    )
    return () => {
      setLiveComposerContent(effectiveDraftStorageKey, composerId, false)
      setLiveComposerContent(effectiveDraftStorageKey, intakeId, false)
      setLiveComposerUnsavedAttachments(
        effectiveDraftStorageKey,
        composerId,
        false
      )
    }
  }, [
    composerId,
    effectiveDraftStorageKey,
    hasAttachments,
    hasSendableContent,
    intakePending,
    intakeRevision,
  ])

  // #2093：输入框里的图片一变就把这份草稿的全部图片存下来（删光、发出去了
  // 就清掉）。超了上限、写不进去的图片照样留在输入框里能发，只是刷新后不会
  // 保留：每张提示一次。
  const warnedDraftImageIdsRef = useRef(new Set<string>())
  useEffect(() => {
    const key = effectiveDraftStorageKey
    if (!key || draftImagesSyncKey !== key || isEditingQueueItem) return
    const images: StoredDraftImage[] = imageAttachments.map((image) => ({
      id: image.id,
      data: image.data,
      uri: image.uri,
      name: image.name,
      mimeType: image.mimeType,
    }))
    // 和存着的一样就不用再存：刚读回来的又写一遍，会把别的标签页这期间发出去、
    // 清掉的写回来
    const signature = imageSignature(images)
    if (storedImagesRef.current.signature === signature) return
    const stored = {
      signature,
      ids: new Set(images.map((image) => image.id)),
    }
    storedImagesRef.current = stored
    const saving = saveDraftImages(key, images)
    // 没地方存（浏览器不给用 IndexedDB）：图片只有这里有，不能因为存储里没有就
    // 当成别的标签页发出去了
    if (!hasStoredDraftImages(key)) stored.ids.clear()
    void saving.then(({ dropped, failed }) => {
      for (const image of failed ? images : dropped) stored.ids.delete(image.id)
      const warned = warnedDraftImageIdsRef.current
      const fresh = (failed ? images : dropped).filter(
        (image) => !warned.has(image.id)
      )
      if (fresh.length === 0) return
      for (const image of fresh) warned.add(image.id)
      toast.warning(
        tAttach("draftImagesNotSaved", {
          names: fresh.map((image) => image.name).join(", "),
        })
      )
    })
  }, [
    draftImagesSyncKey,
    effectiveDraftStorageKey,
    imageAttachments,
    isEditingQueueItem,
    tAttach,
  ])

  // ── Slash command autocomplete ──
  //
  // The slash list shows the agent's own `availableCommands` verbatim —
  // experts are advertised as commands and now appear here alongside the
  // rest. An agent that does not advertise its skills also gets the ones read
  // from disk (experts are symlinked skills, so they surface there too): Codex
  // on a `$`-triggered list, because its native command set is very small, and
  // Antigravity after its commands on `/`.
  const [slashMenuOpen, setSlashMenuOpen] = useState(false)
  const [slashSelectedIndex, setSlashSelectedIndex] = useState(0)
  // The trigger char (`/` for agent commands, `$` for Codex skills) and the
  // typed filter token, both derived from the editor caret by
  // `detectSlashTrigger` rather than from a raw string offset.
  const [slashTriggerChar, setSlashTriggerChar] = useState<"/" | "$" | null>(
    null
  )
  const [slashFilter, setSlashFilter] = useState("")
  const slashCommands = useMemo(
    () => availableCommands ?? [],
    [availableCommands]
  )
  // Read off the full list, not the filtered one, so typing never moves the
  // rows' icon column in or out.
  const skillCommandNames = useMemo(
    () => skillMarkedCommands(slashCommands),
    [slashCommands]
  )
  // 搜索词带空格只可能是在搜快捷消息的标题（命令和技能的名字没有空格）。
  const slashFilterHasSpace = /\s/.test(slashFilter)
  const filteredSlashCommands = useMemo(() => {
    if (!slashMenuOpen || slashCommands.length === 0) return []
    if (slashTriggerChar !== "/" || slashFilterHasSpace) return []
    return rankByTextMatch(slashFilter, slashCommands, (cmd) => cmd.name)
  }, [
    slashMenuOpen,
    slashCommands,
    slashTriggerChar,
    slashFilter,
    slashFilterHasSpace,
  ])
  const filteredSlashSkills = useMemo(() => {
    // Disk skills are listed only under the trigger their agent invokes them by.
    if (!skillTrigger || slashTriggerChar !== skillTrigger) return []
    if (!slashMenuOpen || availableSkills.length === 0) return []
    if (slashFilterHasSpace) return []
    return rankByTextMatch(
      slashFilter,
      skillsForMenu(availableSkills, slashCommands, skillTrigger),
      (skill) => skill.name,
      (skill) => skill.id
    )
  }, [
    slashMenuOpen,
    availableSkills,
    slashCommands,
    skillTrigger,
    slashTriggerChar,
    slashFilter,
    slashFilterHasSpace,
  ])
  // 存的快捷消息排在智能体命令（和磁盘技能）后面，只挂在 `/` 上：打「/标题」
  // 按标题搜，没标题的按内容搜；选中后插入内容本身，不是徽章。
  const quickMessages = menuShortcuts.quickMessages
  const { refreshQuickMessages, quickMessagesLoading } = menuShortcuts
  // 挂载时先读一次，`/` 一打就有得列；每次打开 `/` 再刷新，设置里刚存的也能搜到。
  useEffect(() => {
    refreshQuickMessages()
  }, [refreshQuickMessages])
  useEffect(() => {
    if (slashMenuOpen) refreshQuickMessages()
  }, [slashMenuOpen, refreshQuickMessages])
  const filteredSlashQuickMessages = useMemo(() => {
    if (!slashMenuOpen || slashTriggerChar !== "/") return []
    if (quickMessages.length === 0) return []
    // 带空格的只按标题原样包含来筛，和打开菜单时的判断一致（不看内容、不模糊）。
    if (slashFilterHasSpace) {
      return quickMessages.filter((message) =>
        quickMessageTitleContains(message, slashFilter)
      )
    }
    return rankByTextMatch(
      slashFilter,
      quickMessages.filter((message) => message.content),
      quickMessageSlashKey
    )
  }, [
    slashMenuOpen,
    slashTriggerChar,
    slashFilter,
    slashFilterHasSpace,
    quickMessages,
  ])
  const slashAutocompleteCount =
    filteredSlashCommands.length +
    filteredSlashSkills.length +
    filteredSlashQuickMessages.length
  // `/` is fed by the agent's own command list, which only exists once the
  // connection is up — so while it is being established the panel shows a
  // loading row rather than nothing at all. Disk skills (Codex's `$` list,
  // Antigravity's `/` rows) never wait on a connection.
  const slashLoading =
    slashMenuOpen &&
    slashTriggerChar === "/" &&
    commandsLoading &&
    slashCommands.length === 0
  // Whether the panel is actually on screen — it renders for either rows or the
  // loading row, and that is also what makes it own the editor's nav keys.
  const slashMenuVisible =
    slashMenuOpen && (slashAutocompleteCount > 0 || slashLoading)

  // Keep the highlighted row inside the current result window. As the user
  // types and the filter narrows, the previously-highlighted index can point
  // past the end of the merged list (commands + experts), which would make
  // Enter/Tab a silent no-op. Clamp back to the last available row whenever
  // the count changes.
  useEffect(() => {
    if (
      slashAutocompleteCount > 0 &&
      slashSelectedIndex >= slashAutocompleteCount
    ) {
      setSlashSelectedIndex(slashAutocompleteCount - 1)
    }
  }, [slashAutocompleteCount, slashSelectedIndex])

  // Keep the highlighted row visible inside the popup when keyboard navigation
  // pushes it past the scroll viewport. Without this the cursor silently runs
  // off the rendered area when the filtered list overflows `max-h`.
  const slashMenuListRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // Nothing to keep in view while the panel holds only its loading row.
    if (!slashMenuOpen || slashAutocompleteCount === 0) return
    const container = slashMenuListRef.current
    if (!container) return
    // Rows by their marker, not by child position: the loading row can sit
    // above them (an agent's disk skills show while its commands still load).
    const el =
      container.querySelectorAll<HTMLElement>("[data-slash-row]")[
        slashSelectedIndex
      ]
    if (!el) return
    const elTop = el.offsetTop
    const elBottom = elTop + el.offsetHeight
    const viewTop = container.scrollTop
    const viewBottom = viewTop + container.clientHeight
    if (elTop < viewTop) {
      container.scrollTop = elTop
    } else if (elBottom > viewBottom) {
      container.scrollTop = elBottom - container.clientHeight
    }
  }, [slashMenuOpen, slashSelectedIndex, slashAutocompleteCount])

  // ── Editor-driven `/` (commands, plus Antigravity's and OpenCode's skills)
  // and `$` (Codex skills) trigger detection ──
  // The `@` mention panel is now owned by RichComposer; this only handles the
  // runtime-command menus. We inspect the text before the collapsed caret in the
  // current block: a `/` (any agent) or `$` (Codex) at the start or right after
  // whitespace, and not inside inline code / a code block, opens the menu.
  // 打了 `/`、但快捷消息列表还空着（第一次读还没回来，或设置里刚新建）时先关菜单、
  // 记一笔再去读；读完有了就重新检测一次，不用用户再敲一个键。
  const quickMessagesPendingRef = useRef(false)
  const detectSlashTrigger = useCallback(() => {
    const editor = editorRef.current?.getEditor()
    const close = () => {
      setSlashMenuOpen(false)
      setSlashTriggerChar(null)
    }
    if (!editor) return close()
    const { selection } = editor.state
    if (!selection.empty) return close()
    if (editor.isActive("code") || editor.isActive("codeBlock")) return close()
    const { $from } = selection
    const before = $from.parent.textBetween(
      0,
      $from.parentOffset,
      undefined,
      " "
    )
    const regex =
      skillTrigger === "$" ? /(^|\s)([/$])(\S*)$/ : /(^|\s)(\/)(\S*)$/
    const match = before.match(regex)
    if (!match) {
      // 标题带空格的快捷消息（「/QA 问」）：只列快捷消息。
      const spaced = spacedQuickMessageQuery(before, quickMessages)
      if (spaced === null) {
        // 列表正在刷新（打开 `/` 时发的那次），设置里刚建的标题可能还没到：
        // 记一笔，读完再检测一次。
        if (quickMessagesLoading) quickMessagesPendingRef.current = true
        return close()
      }
      setSlashTriggerChar("/")
      setSlashFilter(spaced)
      setSlashSelectedIndex(0)
      setSlashMenuOpen(true)
      return
    }
    const trigger = match[2] as "/" | "$"
    // Only a commands-only `/` is gated here. Its source is the agent's own
    // command list, which exists only once the connection is up — so an empty
    // list means "nothing to show" unless the connection is still coming, where
    // the panel opens on a loading row instead. A trigger that also lists disk
    // skills (Codex's `$`, Antigravity's and OpenCode's `/`) is deliberately
    // ungated: `useAgentSkills` reports an in-flight scan as an empty list, so
    // closing on empty would strand a trigger typed before the scan lands. Left
    // open, the panel simply stays hidden until the skills arrive and then fills
    // itself in — no second keystroke needed.
    // 存了快捷消息的话 `/` 总有东西可列，也不关。
    if (
      trigger === "/" &&
      skillTrigger !== "/" &&
      slashCommands.length === 0 &&
      quickMessages.length === 0 &&
      !commandsLoading
    ) {
      quickMessagesPendingRef.current = true
      if (!quickMessagesLoading) refreshQuickMessages()
      return close()
    }
    setSlashTriggerChar(trigger)
    setSlashFilter(match[3])
    setSlashSelectedIndex(0)
    setSlashMenuOpen(true)
  }, [
    slashCommands.length,
    quickMessages,
    quickMessagesLoading,
    refreshQuickMessages,
    commandsLoading,
    skillTrigger,
  ])

  useEffect(() => {
    detectSlashTriggerRef.current = detectSlashTrigger
  }, [detectSlashTrigger])

  // 上面记过一笔的，等这次读完：读到了就重新检测（光标还在 `/…` 后面就打开）；
  // 还是空的就算了，下次打 `/` 再读。读失败也清掉，免得以后不再去读。
  useEffect(() => {
    if (quickMessagesLoading || !quickMessagesPendingRef.current) return
    quickMessagesPendingRef.current = false
    if (quickMessages.length > 0) detectSlashTrigger()
  }, [quickMessagesLoading, quickMessages, detectSlashTrigger])

  useEffect(() => {
    if (!showModeSelector) return
    if (!effectiveModeId || !onModeChange) return
    if (effectiveModeId !== selectedModeId) {
      onModeChange(effectiveModeId)
    }
  }, [showModeSelector, effectiveModeId, selectedModeId, onModeChange])

  const handleModeSelect = useCallback(
    (modeId: string) => {
      onModeChange?.(modeId)
    },
    [onModeChange]
  )

  // Close the runtime-command menu and clear the trigger.
  const closeSlashMenu = useCallback(() => {
    setSlashMenuOpen(false)
    setSlashTriggerChar(null)
  }, [])

  // Replace the live `/`-or-`$` token immediately before the caret with
  // an inline reference badge (+ a trailing space unless one already follows),
  // then close the menu. Used by both the command (`/`) and disk-skill (`$` for
  // Codex, `/` for Antigravity) selections — the badge serializes back to its
  // literal `/cmd` / `$skill` token on send (see invocation-reference /
  // referenceToMarkdown).
  const replaceTriggerWithReference = useCallback(
    (ref: ReferenceAttrs) => {
      const editor = editorRef.current?.getEditor()
      if (!editor) return
      const { $from } = editor.state.selection
      const before = $from.parent.textBetween(
        0,
        $from.parentOffset,
        undefined,
        " "
      )
      const match = before.match(/(^|\s)([/$])(\S*)$/)
      const charAfter =
        $from.parentOffset < $from.parent.content.size
          ? $from.parent.textBetween(
              $from.parentOffset,
              $from.parentOffset + 1,
              undefined,
              " "
            )
          : ""
      const suffix = charAfter && /\s/.test(charAfter) ? "" : " "
      let chain = editor.chain().focus()
      if (match) {
        // Remove the live `/…` / `$…` token before the caret.
        const tokenLen = match[2].length + match[3].length
        chain = chain.deleteRange({ from: $from.pos - tokenLen, to: $from.pos })
      }
      chain = chain.insertReference(ref)
      if (suffix) chain = chain.insertContent(suffix)
      chain.run()
      closeSlashMenu()
    },
    [closeSlashMenu]
  )

  const handleSlashSelect = useCallback(
    (cmd: AvailableCommandInfo) => {
      replaceTriggerWithReference(commandToReference(cmd))
    },
    [replaceTriggerWithReference]
  )

  // 快捷消息：删掉打的 `/…`，在原处插入内容（换行、引用和「+」菜单插入的一样）。
  const handleQuickMessageAutocompleteSelect = useCallback(
    (message: QuickMessage) => {
      const handle = editorRef.current
      const editor = handle?.getEditor()
      if (!handle || !editor) return
      const { $from } = editor.state.selection
      const before = $from.parent.textBetween(
        0,
        $from.parentOffset,
        undefined,
        " "
      )
      // 打的就是「/」加当前的搜索词（搜索词可能带空格）。
      const token = `/${slashFilter}`
      if (before.endsWith(token)) {
        const tokenLen = token.length
        editor
          .chain()
          .focus()
          .deleteRange({ from: $from.pos - tokenLen, to: $from.pos })
          .run()
      }
      handle.insertTextAtCursor(message.content)
      closeSlashMenu()
    },
    [closeSlashMenu, slashFilter]
  )

  // Codex uses `$<id>`, other agents `/<id>` — matching the trigger prefix.
  const handleSkillAutocompleteSelect = useCallback(
    (skill: AgentSkillItem) => {
      replaceTriggerWithReference(skillToReference(skill, skillPrefix))
    },
    [replaceTriggerWithReference, skillPrefix]
  )

  // Plain-text rendering of the editor's current selection, for the right-click
  // Cut/Copy. Read straight from ProseMirror state (stable while the radix menu
  // holds DOM focus). Uses the same leaf mapping as send serialization
  // (`composerLeafText`: reference badges → their inline token, hard breaks →
  // newlines) so a copied selection reads back exactly like what is sent.
  const selectionPlainText = useCallback((editor: Editor): string => {
    const { from, to } = editor.state.selection
    if (from >= to) return ""
    return editor.state.doc.textBetween(from, to, "\n", composerLeafText)
  }, [])

  // The radix menu traps focus until it closes, so the clipboard write is
  // deferred (see copyTextFromMenu) — otherwise the non-secure execCommand
  // fallback can't focus its scratch textarea. Copy never mutates the document,
  // so a failed write loses nothing; we still surface it (the native menu was
  // suppressed) so the user can fall back to the keyboard.
  const handleContextCopy = useCallback(async () => {
    const editor = editorRef.current?.getEditor()
    if (!editor) return
    const text = selectionPlainText(editor)
    if (!text) return
    if (!(await copyTextFromMenu(text))) {
      toast.error(t("clipboardWriteFailed"))
    }
  }, [selectionPlainText, t])

  const handleContextCut = useCallback(async () => {
    if (disabled) return
    const editor = editorRef.current?.getEditor()
    if (!editor) return
    // Capture the range up front so the post-write delete targets exactly what
    // was copied. Cut is atomic: the deferred clipboard write can fail in a
    // non-secure context, so the range is removed only once the write succeeds —
    // otherwise the selection is kept and the failure is surfaced (no data loss).
    const { from, to } = editor.state.selection
    await cutSelectionToClipboard({
      text: selectionPlainText(editor),
      copy: copyTextFromMenu,
      remove: () => editor.chain().focus().deleteRange({ from, to }).run(),
      onWriteFailed: () => toast.error(t("clipboardWriteFailed")),
    })
  }, [disabled, selectionPlainText, t])

  const handleContextSelectAll = useCallback(() => {
    if (disabled) return
    const editor = editorRef.current?.getEditor()
    if (!editor) return
    editor.chain().focus().selectAll().run()
  }, [disabled])

  // A right click over the text picks up the token under the pointer first — an
  // address, a link, a path, a word — and selects it, so Cut/Copy and the
  // token's own row act on it without the user highlighting anything by hand. A
  // click inside a live selection leaves that selection alone, as a native text
  // field does. Capture phase because both menus read the selection as they
  // open: radix's on the way back up, and the native one (which takes over
  // wherever the custom menu is disabled) right after. Clicks on the chrome
  // around the editor — the action bar, the padding — are left alone; there is
  // no text under those to mean anything.
  const handleComposerContextMenu = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const editor = editorRef.current?.getEditor()
      const target = event.target
      const overText =
        editor && target instanceof Node && editor.view.dom.contains(target)
      if (!editor || !overText) {
        setContextToken(null)
        return
      }
      setContextToken(
        selectTokenForContextMenu(editor, event.clientX, event.clientY)
      )
    },
    []
  )

  // Opening the custom right-click menu: snapshot whether there's a selection
  // (gates Cut/Copy — the token selection above has usually just made one) and
  // refresh the quick-messages list. The editor keeps its selection while the
  // menu is open (`InactiveSelectionHighlight` keeps it painted too), so an
  // insert lands back where the right click was. Note the token selection makes
  // that an insert OVER the token: Paste and a quick message replace the
  // highlighted run, the way typing over any selection does.
  const handleContextMenuOpenChange = useCallback(
    (open: boolean) => {
      if (!open) {
        setContextToken(null)
        return
      }
      const editor = editorRef.current?.getEditor()
      setContextSelectionActive(editor ? !editor.state.selection.empty : false)
      menuShortcuts.refreshQuickMessages()
    },
    [menuShortcuts]
  )

  // Plain-text ("paste without formatting") paste, shared by the custom
  // right-click menu item and the Ctrl/⌘+Shift+V shortcut. Reads only the
  // clipboard's `text/plain` and inserts it verbatim via `pasteText` (no
  // Markdown/HTML re-parsing), so it strips any formatting a keyboard Ctrl+V
  // would preserve. The native context menu only appears over the
  // contenteditable text, so the blank chrome had no paste affordance — this
  // reproduces the shortcut everywhere in the box. Reading the clipboard happens
  // inside the menu-click / keydown user gesture, so the async Clipboard API has
  // the activation it needs.
  const pasteFromClipboard = useCallback(async () => {
    if (disabled) return
    const editor = editorRef.current?.getEditor()
    if (!editor) return
    // The async clipboard read can be blocked at call time even though the API
    // exists (denied permission, browser policy), so track that: with the native
    // menu (and its Paste) suppressed to show this one, a silent failure would
    // leave the user with no feedback and no fallback.
    let readBlocked = false
    // Started before anything is awaited, so it still runs inside the gesture.
    const textRead = (async () => {
      try {
        return (await navigator.clipboard.readText()) ?? ""
      } catch {
        // Permission denied / unsupported / no activation — fall through to the
        // image path (a textless clipboard may still hold a screenshot).
        readBlocked = true
        return ""
      }
    })()
    // Files copied in Finder / Explorer reach the text API only as their
    // names: attach the files themselves instead, as a keyboard paste does.
    if (await attach.appendClipboardFiles()) return
    const text = await textRead
    if (text) {
      // Route through ProseMirror's own text paste so newlines, marks and the
      // editor's paste pipeline behave exactly like a keyboard paste.
      editor.view.focus()
      editor.view.pasteText(text)
      return
    }
    // No text — try a pasted image (screenshot), mirroring `handlePasteFiles`.
    try {
      const imageFiles = await imageFilesFromClipboardApi()
      if (imageFiles.length > 0) {
        await attach.appendFilesFromInput(imageFiles)
        return
      }
    } catch (error) {
      console.error("[MessageInput] context menu paste failed:", error)
      readBlocked = true
    }
    // Nothing landed. A blocked read leaves no visible result and no native menu
    // to retry from, so point the user at the keyboard shortcut. A merely empty
    // clipboard (read succeeded, returned "") stays a silent no-op as before.
    if (readBlocked) {
      toast.error(t("pasteUnavailable"))
    }
  }, [disabled, attach, t])
  // Content is on its way from the first clipboard read on: counted as an
  // intake, so draft tidying never takes this composer for blank meanwhile.
  const handleContextPaste = useCallback(async () => {
    if (disabled) return
    const settle = attach.beginIntake()
    try {
      await pasteFromClipboard()
    } finally {
      settle()
    }
  }, [attach, disabled, pasteFromClipboard])

  // Bridges the composer's Ctrl/⌘+Shift+V key to the plain-text paste above.
  // Returns whether the shortcut was consumed: when disabled or when the async
  // clipboard read is available we take over (return true) so the composer
  // suppresses the browser's native rich paste; in a non-secure context (no
  // `readText`) we return false so the browser's own "paste and match style"
  // still works. The read runs inside this keydown gesture, so its activation
  // is preserved.
  const handlePlainPasteShortcut = useCallback((): boolean => {
    if (disabled) return true
    if (!clipboardReadSupported) return false
    void handleContextPaste()
    return true
  }, [disabled, clipboardReadSupported, handleContextPaste])

  useEffect(() => {
    if (!attachmentTabId) return

    const handleAttachFile = (event: Event) => {
      const customEvent = event as CustomEvent<AttachFileToSessionDetail>
      if (!customEvent.detail) return
      if (customEvent.detail.tabId !== attachmentTabId) return
      const { path, range } = customEvent.detail
      // Drop the badge at the composer's current caret rather than the end, so
      // "add to chat" / "add file to chat" land where the user left off.
      if (range) {
        attach.appendFileRangeAttachment(path, range, { atCaret: true })
      } else {
        attach.appendResourceAttachments([path], { atCaret: true })
      }
    }

    window.addEventListener(ATTACH_FILE_TO_SESSION_EVENT, handleAttachFile)
    return () => {
      window.removeEventListener(ATTACH_FILE_TO_SESSION_EVENT, handleAttachFile)
    }
  }, [attach, attachmentTabId])

  // Sidebar "add to session": drop a session mention badge — the very same
  // reference the `@` panel's Sessions group inserts — at the caret. Deduped by
  // uri like the file badges, so repeated menu clicks can't stack the same
  // `codeg://session/<id>` twice; the focus still lands in the composer either
  // way so the user sees where the badge went.
  useEffect(() => {
    if (!attachmentTabId) return

    const handleAttachSession = (event: Event) => {
      const customEvent = event as CustomEvent<AttachSessionToSessionDetail>
      if (!customEvent.detail) return
      if (customEvent.detail.tabId !== attachmentTabId) return
      const editor = editorRef.current?.getEditor()
      if (!editor) return
      const { reference } = sessionToSuggestion(customEvent.detail.conversation)
      if (
        reference.uri &&
        editorHasReference(editor, "session", reference.uri)
      ) {
        editor.commands.focus()
        return
      }
      editor.chain().focus().insertReference(reference).insertContent(" ").run()
    }

    window.addEventListener(
      ATTACH_SESSION_TO_SESSION_EVENT,
      handleAttachSession
    )
    return () => {
      window.removeEventListener(
        ATTACH_SESSION_TO_SESSION_EVENT,
        handleAttachSession
      )
    }
  }, [attachmentTabId])

  // Built-in browser "send to chat": an element the person picked, a
  // screenshot, the console. The block is page content — the backend already
  // capped it and headed it "data, not instructions" — and it rides the same
  // path a path-less pasted file takes: an inline badge whose bytes live in
  // `embeddedPayloadsRef` until send. The badge also carries the page's
  // address, so the message it is sent in can list the page under the bubble
  // the way it does when read back from the agent's record. An agent that does
  // not take embedded context gets the block as prose instead of silently
  // getting nothing; the picture goes through the ordinary image path, which
  // is capability-driven on its own.
  useEffect(() => {
    if (!attachmentTabId) return

    const handleAttachPage = (event: Event) => {
      const customEvent = event as CustomEvent<AttachPageToSessionDetail>
      const detail = customEvent.detail
      if (!detail) return
      if (detail.tabId !== attachmentTabId) return
      const editor = editorRef.current?.getEditor()
      if (!editor) return
      if (detail.text) {
        if (promptCapabilities.embedded_context) {
          attach.insertFileReferences(
            [
              {
                name: detail.label,
                ref: detail.uri,
                realBlock: {
                  type: "resource",
                  uri: detail.uri,
                  mime_type: "text/markdown",
                  text: detail.text,
                  blob: null,
                },
              },
            ],
            { atCaret: true }
          )
        } else {
          // As LITERAL text, node by node: `insertContent(string)` parses its
          // argument as HTML, and this block quotes the page's own markup —
          // which would be parsed away, or would turn a `<span data-reference>`
          // the page wrote into a real composer badge.
          const needsSpace = editorRef.current?.isEmpty() === false
          editor
            .chain()
            .focus("end")
            .insertContent(
              textToInlineContent(`${needsSpace ? "\n\n" : ""}${detail.text}`)
            )
            .run()
        }
      }
      if (detail.image) void attach.appendFilesFromInput([detail.image])
      // Read by the sender the moment `dispatchEvent` returns.
      detail.accepted = true
    }

    window.addEventListener(ATTACH_PAGE_TO_SESSION_EVENT, handleAttachPage)
    return () => {
      window.removeEventListener(ATTACH_PAGE_TO_SESSION_EVENT, handleAttachPage)
    }
  }, [attach, attachmentTabId, promptCapabilities.embedded_context])

  useEffect(() => {
    if (!attachmentTabId) return

    const handleAppendText = (event: Event) => {
      const customEvent = event as CustomEvent<AppendTextToSessionDetail>
      if (!customEvent.detail) return
      if (customEvent.detail.tabId !== attachmentTabId) return
      const appendText = customEvent.detail.text
      const editor = editorRef.current?.getEditor()
      if (!editor) return
      // Append at the very end, separated by a space when the document isn't
      // empty. A multi-line block (the terminal's selection, fenced) starts on
      // a line of its own instead, or its opening fence would not read as one.
      // Written LITERALLY, node by node: `insertContent(string)` parses HTML,
      // which would eat terminal output like `<dir>` and fold its newlines.
      const ed = editorRef.current
      const needsSeparator = ed != null && !ed.isEmpty()
      const separator = needsSeparator
        ? appendText.includes("\n")
          ? "\n"
          : " "
        : ""
      editor
        .chain()
        .focus("end")
        .insertContent(textToInlineContent(`${separator}${appendText}`))
        .run()
      // Read by the sender the moment `dispatchEvent` returns.
      customEvent.detail.accepted = true
    }

    window.addEventListener(APPEND_TEXT_TO_SESSION_EVENT, handleAppendText)
    return () => {
      window.removeEventListener(APPEND_TEXT_TO_SESSION_EVENT, handleAppendText)
    }
  }, [attachmentTabId])

  const buildDraft = useCallback((): PromptDraft | null => {
    const editor = editorRef.current?.getEditor()
    // Authoritative prefix normalization at the send boundary. A skill / expert
    // badge freezes its `$`/`/` trigger at insert time and the agent can change
    // afterward; the agent-change effect re-stamps live, but doing it here too —
    // synchronously, before both the sent blocks and the display prose read the
    // doc — guarantees the wire text matches the current agent regardless of any
    // timing/ordering (Codex needs `$skill`, not the slash-command `/skill`).
    // Cheap: one small-doc walk, and no dispatch when nothing is stale.
    if (editor) restampSkillPrefixes(editor, skillPrefix)
    // Inline badges + prose → text/resource_link blocks (file mentions become
    // first-class ResourceLinks; agent/session/commit/skill stay inline text;
    // embedded badges are dropped here and re-added below from the payload map).
    const blocks: PromptInputBlock[] = editor ? docToPromptBlocks(editor) : []
    // Display/queue text is the SAME serialization as the sent prose, differing
    // only in that it KEEPS embedded-attachment badges inline (their real bytes
    // are appended below as a separate block; the send text drops the synthetic
    // uri, but the sender must still see the file they attached). For every other
    // kind of content it is byte-identical to what is sent, so the queue chip /
    // optimistic bubble can't diverge from the actual prose.
    const displayProse = editor
      ? serializeDocToDisplayText(editor.state.doc).trim()
      : ""
    // Append the real bytes-bearing block for every embedded-attachment badge
    // still present in the document, looked up by its `codeg://embedded/…` uri.
    // Walking the live doc (rather than a swap pass over a stored draft) means a
    // deleted badge's stale map entry is simply never emitted, and an undo that
    // resurrects a badge re-emits it — no pruning, and no orphan uri can leak.
    if (editor) {
      editor.state.doc.descendants((node) => {
        if (
          node.type.name === "reference" &&
          typeof node.attrs?.uri === "string" &&
          isEmbeddedReferenceUri(node.attrs.uri)
        ) {
          const real = embeddedPayloadsRef.current.get(node.attrs.uri)
          if (real) blocks.push(real)
        }
        return true
      })
    }
    if (blocks.length === 0 && attachments.length === 0) return null

    // `attachments` holds only images now — files live inline as badges above.
    // The wire encoding is capability-driven inside the hook (native `image`
    // block vs embedded `resource` blob), so an agent that advertises
    // `image: false` but `embedded_context: true` still receives the bytes it
    // accepts.
    blocks.push(...imagePromptBlocks())

    const displayText =
      displayProse ||
      `Attached ${attachments.length} attachment${attachments.length > 1 ? "s" : ""}`
    return { blocks, displayText }
  }, [attachments, skillPrefix, imagePromptBlocks, embeddedPayloadsRef])

  // Clear the editor + attachments after a send / enqueue / save.
  const resetComposer = useCallback(() => {
    editorRef.current?.clear()
    setComposerEmpty(true)
    clearAttachments()
    closeSlashMenu()
    historyIndexRef.current = null
    historyDraftRef.current = null
    setRestoredText(null)
  }, [clearAttachments, closeSlashMenu])

  /** 这条已经交出去了（发送、排队、插进这一轮）：存着的草稿当场清掉。不能等清空
   *  输入框以后 300ms 的那次保存——这中间切走、关标签，它就又回到输入框里。 */
  const clearSentDraftStorage = useCallback(() => {
    const key = effectiveDraftStorageKey
    if (!key) return
    if (!settledDraftRef.current?.kept) clearSentMessageInputDraft(key)
    settledDraftRef.current = { key, text: "" }
    clearDraftImages(key)
  }, [effectiveDraftStorageKey])

  // Async steering must compare against the current draft, including images
  // added or removed while delivery was awaiting confirmation.
  const currentComposerRef = useRef({
    buildDraft,
    draftStorageKey: effectiveDraftStorageKey,
  })
  currentComposerRef.current = {
    buildDraft,
    draftStorageKey: effectiveDraftStorageKey,
  }
  buildDraftRef.current = buildDraft

  const handleSend = useCallback(() => {
    // The editor stays editable while `disabled` (the agent is busy) so the user
    // can keep typing, but a plain send is blocked — only enqueue / queue-edit
    // save go through. Mirrors the legacy textarea's keydown guard.
    if (disabled && !isPrompting && !isEditingQueueItem) return
    // An image whose web/remote upload hasn't settled has no server-side uri
    // yet — the transport would strip its base64 and the backend would have
    // nothing to hydrate. Block ALL three branches below (send / enqueue /
    // queue-edit save; a queued block is sent verbatim later) until uploads
    // finish. The draft stays intact, so this is a "wait a moment", not a loss.
    if (hasUploadingImage) {
      toast.error(tAttach("attachUploadInProgress"))
      return
    }
    const draft = buildDraft()
    if (!draft) {
      // #1788：编辑排队消息时删光再回车，不能什么都不做——那条在排队区藏着、
      // 输入框又空了，看着像删掉了，其实存着的排队数据没动，刷新后又回来、
      // 点重试还会照原文发出去。空内容不保存：提示要删请点 ×，把原文放回
      // 输入框，继续停在编辑里。放回下一帧做，理由同上面的还原 effect
      // （带引用标记的内容会触发 flushSync）。
      if (isEditingQueueItem) {
        toast.info(tQueue("emptyEditNotSaved"), {
          id: EMPTY_QUEUE_EDIT_TOAST,
        })
        requestAnimationFrame(() => {
          const ed = editorRef.current
          if (!ed) return
          const editor = ed.getEditor()
          if (editingDraftBlocks && editingDraftBlocks.length > 0 && editor) {
            hydrateFromBlocks(
              editor,
              editingDraftBlocks,
              knownInvocationsRef.current
            )
          } else if (editingDraftText != null) {
            ed.setText(editingDraftText)
          }
          setComposerEmpty(editor ? isComposerEmpty(editor) : true)
          ed.focus()
        })
      }
      return
    }

    // Edit mode: save back to queue item
    if (isEditingQueueItem && onSaveQueueEdit) {
      onSaveQueueEdit(draft)
      resetComposer()
      return
    }

    // Prompting mode: enqueue instead of sending
    if (isPrompting && onEnqueue) {
      onEnqueue(draft, showModeSelector ? effectiveModeId : null)
      // 图片跟着这条进了排队区，存着的草稿图片同步清掉（#2753）：草稿图片
      // 还在读的时候同步保存那一步会跳过，读回来会把图又放回输入框。
      clearSentDraftStorage()
      resetComposer()
      return
    }

    // Prompting with no queue to park the draft in (a canvas card). The backend
    // runs one prompt per turn and turns a second one away, so sending here
    // only ever bounced — after this composer had cleared itself for it, which
    // is how the message used to vanish. Keep it where it is instead: like the
    // upload gate above, a "wait a moment", not a loss.
    if (isPrompting) {
      toast.info(t("heldWhileResponding"), { id: HELD_WHILE_RESPONDING_TOAST })
      return
    }

    onSend(draft, showModeSelector ? effectiveModeId : null)
    clearSentDraftStorage()
    resetComposer()
  }, [
    disabled,
    hasUploadingImage,
    tAttach,
    t,
    tQueue,
    buildDraft,
    isEditingQueueItem,
    editingDraftBlocks,
    editingDraftText,
    hydrateFromBlocks,
    isPrompting,
    onSaveQueueEdit,
    onEnqueue,
    onSend,
    effectiveModeId,
    showModeSelector,
    clearSentDraftStorage,
    resetComposer,
  ])

  // 接键框交字时按了发送键要调发送（#1302），它定义在上面的回调之前。
  handleSendRef.current = handleSend

  // Mid-turn send over the session's live-feedback channel: a native push
  // inserts into the running turn; a pull-tool session records a waiting note
  // the agent reads on its next check (the copy is keyed on `steerChannel` so
  // neither overpromises). Awaited, unlike the synchronous send/enqueue
  // paths: the draft clears ONLY once the backend confirms the note was
  // recorded — a turn-end race falls back to the queue (the note is never
  // lost), any other failure keeps the draft for retry. A draft that holds
  // more than plain text (image attachments, file badges) steers as its full
  // block list — the same encoding a normal send uses, which the native wire
  // carries verbatim — with the display text as the recorded note; nothing is
  // silently stripped. Only the native wire takes blocks: the pull path
  // rejects them as `NoActiveTurn`, which lands on the same enqueue fallback,
  // so an attachment on a pull session goes to the queue whole. Unsettled
  // uploads are gated here exactly like `handleSend` (no server-side uri to
  // hydrate from yet), since the enqueue fallback below bypasses its gate.
  const [steering, setSteering] = useState(false)
  const handleSteerClick = useCallback(async () => {
    if (!onSteer || steering) return
    if (hasUploadingImage) {
      toast.error(tAttach("attachUploadInProgress"))
      return
    }
    const draft = buildDraft()
    if (!draft) return
    const sentEditor = editorRef.current?.getEditor()
    // Keep the whole edited draft: appending during delivery can retain text
    // already sent, but clearing or trimming it would discard the user's edits.
    const clearSentDraft = () => {
      const current = currentComposerRef.current
      if (
        current.draftStorageKey !== effectiveDraftStorageKey ||
        editorRef.current?.getEditor() !== sentEditor
      )
        return
      const sent = JSON.stringify(draft)
      const parked = parkedComposerRef.current
      if (parked) {
        // 等回音时点开了一条排队消息来改：发出去的这份正收着，编辑完不再放回来。
        // 输入框里的是那条排队消息，不动。
        if (JSON.stringify(parked.draft) !== sent) return
        parkedComposerRef.current = null
        clearSentDraftStorage()
      } else if (JSON.stringify(current.buildDraft()) === sent) {
        clearSentDraftStorage()
        resetComposer()
      }
    }
    const enqueueInstead = () => {
      if (!onEnqueue) return
      onEnqueue(draft, showModeSelector ? effectiveModeId : null)
      clearSentDraft()
      toast.info(t("steerQueuedInstead"))
    }
    const payload = buildSteerPayload(draft)
    if (!payload) return
    setSteering(true)
    try {
      await onSteer(payload.text, payload.blocks)
      clearSentDraft()
    } catch (err) {
      if (isNoActiveTurnRejection(err)) {
        // The turn ended in the race window — reroute through the queue.
        enqueueInstead()
      } else {
        // Images too big for one message to the agent: the same localized
        // sentence a send gets (`useConnectionLifecycle`).
        const imagesTooLarge = asPromptImagesTooLarge(err)
        toast.error(
          t(steerChannel === "pull" ? "steerNoteFailed" : "steerFailed"),
          {
            description: imagesTooLarge
              ? tLifecycle("errors.promptImagesTooLarge", {
                  size: imagesTooLarge.size,
                  limit: imagesTooLarge.limit,
                })
              : toErrorMessage(err),
          }
        )
      }
    } finally {
      setSteering(false)
    }
  }, [
    onSteer,
    steering,
    hasUploadingImage,
    tAttach,
    buildDraft,
    onEnqueue,
    showModeSelector,
    effectiveModeId,
    effectiveDraftStorageKey,
    clearSentDraftStorage,
    resetComposer,
    steerChannel,
    t,
    tLifecycle,
  ])

  // Navigation/confirm/escape keys for the `/` (commands) and `$` (Codex skills)
  // runtime menu, routed from inside the editor (RichComposer.onExternalMenuKeyDown)
  // because ProseMirror's DOM handler fires before a host capture handler could.
  // Returns true for keys the menu consumed; false (e.g. a letter that filters)
  // lets normal editing proceed.
  const handleExternalMenuKeyDown = useCallback(
    (event: KeyboardEvent): boolean => {
      if (isImeCompositionKey(event)) return false
      if (!slashMenuVisible) return false
      if (event.key === "Escape") {
        closeSlashMenu()
        return true
      }
      if (slashAutocompleteCount === 0) {
        // Loading row: own the navigation/confirm keys so nothing submits or
        // moves the caret under an open panel, but insert nothing. Same
        // treatment the `@` panel gives its own stale state.
        return ["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(event.key)
      }
      if (event.key === "ArrowDown") {
        setSlashSelectedIndex((i) =>
          i < slashAutocompleteCount - 1 ? i + 1 : 0
        )
        return true
      }
      if (event.key === "ArrowUp") {
        setSlashSelectedIndex((i) =>
          i > 0 ? i - 1 : slashAutocompleteCount - 1
        )
        return true
      }
      if (event.key === "Enter" || event.key === "Tab") {
        // The merged list is [commands, skills, quick messages].
        const skillsStart = filteredSlashCommands.length
        const quickStart = skillsStart + filteredSlashSkills.length
        if (slashSelectedIndex < skillsStart) {
          handleSlashSelect(filteredSlashCommands[slashSelectedIndex])
        } else if (slashSelectedIndex < quickStart) {
          const skill = filteredSlashSkills[slashSelectedIndex - skillsStart]
          if (skill) handleSkillAutocompleteSelect(skill)
        } else {
          const message =
            filteredSlashQuickMessages[slashSelectedIndex - quickStart]
          if (message) handleQuickMessageAutocompleteSelect(message)
        }
        return true
      }
      return false
    },
    [
      slashMenuVisible,
      slashAutocompleteCount,
      slashSelectedIndex,
      filteredSlashCommands,
      filteredSlashSkills,
      filteredSlashQuickMessages,
      handleSlashSelect,
      handleSkillAutocompleteSelect,
      handleQuickMessageAutocompleteSelect,
      closeSlashMenu,
    ]
  )

  // Escape cancels a queue edit. ProseMirror doesn't consume Escape, so it
  // bubbles up to this container handler. Skipped while the slash menu is open
  // (the editor handles that Escape to close the menu first).
  // `/` 菜单贴在输入框上沿往上弹（mb-1.5 = 6px 间距），开着时量上方还剩多少。
  // 只在手机布局下量：桌面布局完全不变，矮窗口、输入框变高时菜单也不被压矮。
  const isMobileLayout = useIsMobile()
  const slashRoomAbove = useRoomAbove(
    containerRef,
    slashMenuVisible && isMobileLayout,
    6
  )

  const handleContainerKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (isImeCompositionKey(e)) return
      if (
        isEditingQueueItem &&
        e.key === "Escape" &&
        !slashMenuVisible &&
        onCancelQueueEdit
      ) {
        e.preventDefault()
        onCancelQueueEdit()
      }
    },
    [isEditingQueueItem, slashMenuVisible, onCancelQueueEdit]
  )

  // Clicking (or tapping) the input's empty chrome — its padding, the blank
  // space below a short message, the gaps in the action bar — focuses the
  // editor at that point. See the hook for why it takes one event per pointer
  // kind, and why it is not gated on `disabled`.
  const chromeFocus = useComposerChromeFocus(editorRef)

  const hasImageAttachments = imageAttachments.length > 0
  const showDragActive = attach.isDragActive && !disabled
  const zoneDragOver = attach.isZoneDragActive && !disabled
  const reportZoneDragOver = dropZone?.reportDragOver
  useEffect(() => {
    if (!reportZoneDragOver) return
    reportZoneDragOver(composerId, zoneDragOver)
    return () => reportZoneDragOver(composerId, false)
  }, [composerId, reportZoneDragOver, zoneDragOver])

  // The box's floor and the editable area's are two halves of one number — see
  // composer-sizing.ts for the arithmetic and for why stating both is what
  // keeps the layout off free-space distribution (#746).
  const boxMinHeight = composerBoxMinHeight(tall)
  const editableMinHeight = composerEditableMinHeight(tall, hasImageAttachments)

  // The agent's settings — its config options, or the legacy mode list for an
  // agent that publishes none (the two never show together, see
  // `showModeSelector`) — as the one ordered list the settings chip edits.
  const sessionSettings = useMemo(
    () =>
      buildSessionSettings({
        configOptions: availableConfigOptions,
        modes: showModeSelector ? availableModes : [],
        currentModeId: showModeSelector ? effectiveModeId : null,
        modeTitle: t("modeLabel"),
        titles: {
          model: t("settingTitleModel"),
          effort: t("settingTitleEffort"),
          mode: t("modeLabel"),
        },
      }),
    [
      availableConfigOptions,
      showModeSelector,
      availableModes,
      effectiveModeId,
      t,
    ]
  )
  const handleSessionSettingChange = useCallback(
    (target: SessionSettingTarget, value: string) => {
      if (target.type === "mode") handleModeSelect(value)
      else onConfigOptionChange?.(target.configId, value)
    },
    [handleModeSelect, onConfigOptionChange]
  )

  // 手机布局的触屏上回车是发送，换行靠这个按钮。宽屏布局（平板、大屏横屏）上
  // 回车本来就换行，不出这个按钮（#2261）。按下时不抢焦点，iPhone 上键盘不先
  // 收起再弹起。
  const newlineButton =
    isCoarsePointer && isMobileLayout ? (
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="h-8 w-8"
        aria-label={t("insertNewline")}
        title={t("insertNewline")}
        onPointerDown={(event) => event.preventDefault()}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => editorRef.current?.insertNewline()}
      >
        <CornerDownLeft className="size-4" />
      </Button>
    ) : null

  // 有 key 才不会被 React 换成下面那组接着用：不然点完「取消编辑」焦点留在同一个
  // 位置的「停止」上，接着打字按到空格、回车就把这一轮停了。
  const actionButtons = isEditingQueueItem ? (
    <div key="queue-edit" className="flex items-center gap-1">
      <Button
        onClick={onCancelQueueEdit}
        variant="ghost"
        size="icon"
        className="h-8 w-8"
        title={tQueue("cancelEdit")}
      >
        <X className="size-4" />
      </Button>
      <Button
        onClick={handleSend}
        disabled={!hasSendableContent}
        size="icon"
        className="h-8 w-8"
        title={tQueue("saveEdit")}
      >
        <Check className="size-4" />
      </Button>
    </div>
  ) : isPrompting && onCancel ? (
    onEnqueue && hasSendableContent ? (
      // Sending during a turn always queues. Sessions with live feedback
      // additionally offer the explicit steering action.
      <div className="flex items-center gap-1">
        <Button
          onClick={onCancel}
          variant="destructive"
          size="icon"
          className="h-8 w-8"
          title={t("cancel")}
        >
          <Square className="size-4" />
        </Button>
        <div className="flex items-center">
          <Button
            onClick={handleSend}
            disabled={steering}
            size="icon"
            className={cn("h-8 w-8", onSteer && "rounded-r-none")}
            title={t("queueMessage")}
          >
            <Send className="size-4" />
          </Button>
          {onSteer && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  disabled={steering}
                  size="icon"
                  className="h-8 w-5 rounded-l-none border-l border-primary-foreground/20"
                  aria-label={t(
                    steerChannel === "pull" ? "steerAsNote" : "steerIntoTurn"
                  )}
                >
                  <ChevronUp className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                side="top"
                className={UPWARD_DROPDOWN_MAX_HEIGHT_CLASS}
              >
                <DropdownMenuItem
                  onSelect={() => void handleSteerClick()}
                  disabled={steering}
                >
                  {/* Icon carries the same promise as the label: the bolt is
                    the instant insert, the clock is the note that waits —
                    the very glyph the notes strip uses for `pending`. */}
                  {steerChannel === "pull" ? (
                    <Clock className="h-4 w-4" />
                  ) : (
                    <Zap className="h-4 w-4" />
                  )}
                  {t(steerChannel === "pull" ? "steerAsNote" : "steerIntoTurn")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>
    ) : (
      <Button
        onClick={onCancel}
        variant="destructive"
        size="icon"
        className="h-8 w-8"
        title={t("cancel")}
      >
        <Square className="size-4" />
      </Button>
    )
  ) : (
    <Button
      onClick={handleSend}
      disabled={disabled || !hasSendableContent}
      size="icon"
      className="h-8 w-8"
      title={t("send")}
    >
      <Send className="size-4" />
    </Button>
  )

  return (
    <div
      ref={containerRef}
      className="relative"
      // Marks this composer as a file-tree drop zone. On desktop Tauri's webview
      // swallows the HTML5 `drop`, so a dragged entry is committed from Tauri's
      // native drag-drop event by hit-testing the drop point; this attribute
      // lets that hit-test route the drop to this session's input (see the tree
      // tab's desktop commit). Absent when there's no tab to attach to.
      data-tree-drop-composer={attachmentTabId ?? undefined}
      onKeyDown={handleContainerKeyDown}
      {...attach.containerDragProps}
    >
      {slashMenuVisible && (
        <div
          data-testid="slash-menu"
          className={cn(
            "lg lg-pane lg-menu absolute bottom-full left-0 right-0 mb-1.5 z-50 flex flex-col overflow-hidden rounded-[0.8125rem]",
            SLASH_MENU_MAX_HEIGHT_CLASS
          )}
          // 量出来的输入框上方可见空间再压一道：输入框变高、上面的内容占了地方
          // 时，光按可见高度的比例算还会伸出可见区域顶部。
          style={
            slashRoomAbove === null
              ? undefined
              : {
                  maxHeight: `min(16rem, calc(var(--app-vvh, 100dvh) * 0.4), ${slashRoomAbove}px)`,
                }
          }
        >
          {/* No search box: the user types the filter inline after `/` (like the
              `@` panel); navigation is routed from the editor's keydown. */}
          <div ref={slashMenuListRef} className="flex-1 overflow-y-auto p-1">
            {slashLoading && (
              // The connection is still coming up, so the agent hasn't named its
              // commands yet. Holding the panel open (instead of ignoring the
              // `/`) tells the user the list is on its way; the rows replace
              // this the moment `availableCommands` lands. The panel takes no
              // focus, so the wait is announced through a polite live region —
              // the same treatment the `@` panel gives its own loading state.
              <div role="status" aria-live="polite">
                <SelectorLoadingChip label={t("slashLoading")} />
              </div>
            )}
            {filteredSlashCommands.map((cmd, i) => (
              <button
                key={`cmd-${cmd.name}`}
                type="button"
                data-slash-row=""
                className={cn(
                  "flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm",
                  i === slashSelectedIndex
                    ? "bg-accent text-accent-foreground"
                    : "hover:bg-muted"
                )}
                onMouseDown={(e) => {
                  e.preventDefault()
                  handleSlashSelect(cmd)
                }}
              >
                <CommandOptionLabel
                  command={cmd}
                  skill={skillCommandNames.has(cmd.name)}
                  kindColumn={skillCommandNames.size > 0}
                />
              </button>
            ))}
            {filteredSlashSkills.map((skill, i) => {
              const absoluteIndex = filteredSlashCommands.length + i
              return (
                <button
                  key={`skill-${skill.scope}-${skill.id}`}
                  type="button"
                  data-slash-row=""
                  className={cn(
                    "flex w-full items-start gap-2 rounded-lg px-3 py-2 text-left text-sm",
                    absoluteIndex === slashSelectedIndex
                      ? "bg-accent text-accent-foreground"
                      : "hover:bg-muted"
                  )}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    handleSkillAutocompleteSelect(skill)
                  }}
                >
                  <BookOpenText className="mt-0.5 size-4 shrink-0 text-primary/80" />
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="shrink-0 font-medium">{skill.name}</span>
                    <span
                      className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
                      title={skill.description ?? undefined}
                    >
                      {skill.description ?? `${skillPrefix}${skill.id}`}
                    </span>
                  </div>
                </button>
              )
            })}
            {filteredSlashQuickMessages.length > 0 && (
              // 单独一组，带组名：快捷消息的标题和智能体命令重名时也分得清。
              <div className="px-3 pt-2 pb-1 text-xs font-medium text-muted-foreground">
                {t("quickMessages")}
              </div>
            )}
            {filteredSlashQuickMessages.map((message, i) => {
              const absoluteIndex =
                filteredSlashCommands.length + filteredSlashSkills.length + i
              return (
                <button
                  key={`quick-${message.id}`}
                  type="button"
                  data-slash-row=""
                  className={cn(
                    "flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm",
                    absoluteIndex === slashSelectedIndex
                      ? "bg-accent text-accent-foreground"
                      : "hover:bg-muted"
                  )}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    handleQuickMessageAutocompleteSelect(message)
                  }}
                >
                  <MessageSquareText className="size-4 shrink-0 text-primary/80" />
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="shrink-0 font-medium">
                      {message.title.trim() || t("quickMessageUntitled")}
                    </span>
                    <span
                      className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
                      title={message.content}
                    >
                      {message.content}
                    </span>
                  </div>
                </button>
              )
            })}
          </div>
        </div>
      )}
      {/* Attached, this group clips the composer and the folder/branch row
          below it into one rounded box (`overflow-hidden rounded-xl`); the
          drag-active ring rides the wrapper so it isn't clipped. Standalone it
          stays a plain block, never `display:contents`, because the row comes
          and goes under a mounted editor (on a cold start it appears once the
          restored tab's folder loads): some Blink builds (Chromium 111,
          WebView2 145; not Chrome 153) drop the layout boxes inside the chrome
          below, a size container (`@container`), when this ancestor flips
          between `contents` and a box in either direction, leaving the editor
          0x0 and unable to take input. */}
      {/* Liquid Glass: this group is the composer's large-glass pane
          (radius 22) — the editor box and, when attached, the folder/branch
          row below it read as one floating piece of glass. Menus that open
          from it (slash commands above) are siblings, never inside the glass. */}
      <div
        ref={glassRef}
        data-glass="pane"
        data-composer-glass=""
        className={cn(
          "block",
          glassClassName({ material: "pane" }),
          // jenny fork: the sidebar's card look — same fill, and the frame
          // drawn at rest, not only while the composer has focus.
          GLASS_CARD_CLASS,
          "overflow-hidden rounded-[18px] transition-[box-shadow]",
          showDragActive && "ring-1 ring-primary/40"
        )}
      >
        <ContextMenu onOpenChange={handleContextMenuOpenChange}>
          {/* Disabled in non-secure web (no async clipboard read) so the native
              context menu — whose Paste still works over the editor text — is
              not suppressed. Desktop/secure-web get the full custom menu.
              A coarse pointer leaves it to the native menu too. */}
          <ContextMenuTrigger
            asChild
            disabled={!clipboardReadSupported || isCoarsePointer}
          >
            <div
              {...chromeFocus}
              onContextMenuCapture={handleComposerContextMenu}
              className={cn(
                // `codeg-composer-chrome` paints the text I-beam across the box's
                // blank areas (padding, the dead space below a short message, the
                // action-bar gaps) so the whole input reads as clickable-to-type;
                // interactive controls re-assert their own cursor (see globals.css).
                // Resting border uses `border-foreground/20` (a touch darker than
                // the default `border-input`, which is near-invisible at rest and
                // vanishes over a workspace background image); it adapts per theme
                // (dark ink in light mode, light ink in dark) and stays legible.
                // Focus still swaps to `border-ring` below.
                "codeg-composer-chrome @container relative flex flex-col rounded-[18px] bg-transparent transition-colors",
                boxMinHeight,
                // Standard focus ring — always shown when the composer is
                // focused (the plain default input style). `bg-background
                // ws-transparent-bg`: opaque surface normally, but with a
                // workspace-bg image the composer goes transparent to reveal the
                // real image like the rest of the canvas (no frosted treatment) —
                // the border stays. Off (no image) it's the plain background,
                // unchanged. When the folder/branch row is attached below, the
                // solid surface + an INSET focus ring live here so the shared
                // rounded box (clipped by the wrapper) reads as one control and
                // the ring isn't clipped away.
                // (Glass: the focus ring sits on the glass group above.)
                // Active session, tiled across multiple sessions: a gradient
                // flows around the border to mark which tile is active — but ONLY
                // while the composer itself is not focused. Focusing it hides the
                // flow (globals.css) so the default focus ring above takes over.
                // A lone/non-tiled session (showActiveFlow=false) and inactive
                // tiles show the plain default border.
                showActiveFlow && "codeg-composer-flow",
                className
              )}
            >
              <ConversationContextBar
                hasExtraContent={hasImageAttachments}
                scrollEndTrigger={attachments.length}
                extraContent={
                  <ComposerImageThumbnails
                    attachments={imageAttachments}
                    onRemove={attach.removeAttachment}
                  />
                }
              />
              <RichComposer
                ref={editorRef}
                placeholder={shownPlaceholder}
                ariaLabel={ariaLabel ?? resolvedPlaceholder}
                promptSuggestion={offeredSuggestion}
                promptSuggestionFillLabel={t("promptSuggestionFill")}
                autoFocus={autoFocus}
                referenceSearch={referenceSearch}
                mentionUiLabels={mentionUiLabels}
                tabLabels={referenceGroupLabels}
                // The `@` panel spans the whole composer and opens above it —
                // the same box the `/` menu hangs off (this container), so the
                // two read as one affordance.
                mentionAnchorRef={containerRef}
                knownInvocations={knownInvocations}
                onChange={handleComposerChange}
                onReady={handleComposerReady}
                onSubmit={handleSend}
                // 只有会话输入框在触屏上回车发送：它有换行按钮
                sendOnTouchEnter
                onFocus={handleEditorFocus}
                onPasteFiles={attach.handlePasteFiles}
                onDropFiles={attach.handleEditorDrop}
                onPlainPaste={handlePlainPasteShortcut}
                submitShortcut={shortcuts.send_message}
                newlineShortcut={shortcuts.newline_in_message}
                isExternalMenuOpen={slashMenuVisible}
                onExternalMenuKeyDown={handleExternalMenuKeyDown}
                onHistoryKeyDown={handleHistoryKeyDown}
                // `grow`, not `flex-1`: a content flex basis, so the editable
                // area is always at least as tall as the text it holds even
                // where no free space is handed out. A zero basis (`flex-1`)
                // collapses it to 0px there and strands the action row at the
                // top of the box (#746). `editableMinHeight` states its floor
                // (see above); RichComposer explains the basis.
                className={cn("grow", editableMinHeight)}
              />
              <div className="flex shrink-0 items-end justify-between gap-1 px-2 pb-2">
                {/* 这一排上面紧贴着编辑区：触屏上「+」和设置这两个小按钮
                    不往上扩点按区域，点编辑区下沿照样是定位光标。 */}
                <div
                  className={cn(
                    "flex min-w-0 items-end gap-1",
                    TOUCH_ROOM_TOP_0
                  )}
                >
                  <ComposerAddMenu
                    disabled={disabled}
                    attachments={attach}
                    shortcuts={menuShortcuts}
                    slashCommands={slashCommands}
                    onAddFeedback={onAddFeedback}
                    feedbackAddDisabled={feedbackAddDisabled}
                  />
                  {hasAnySelector && (
                    <SessionSettingsPicker
                      agentType={agentType ?? null}
                      settings={sessionSettings}
                      loadingLabel={
                        showSelectorsLoading
                          ? showConfigLoading
                            ? t("loadingSettings")
                            : t("loadingMode")
                          : null
                      }
                      onChange={handleSessionSettingChange}
                    />
                  )}
                </div>
                <div className="flex shrink-0 items-end gap-1">
                  {newlineButton}
                  {actionButtons}
                </div>
              </div>
              {showDragActive && (
                <div className="pointer-events-none absolute inset-1 z-20 flex items-center justify-center rounded-md border border-dashed border-primary/50 bg-background/80 text-xs text-muted-foreground">
                  {t("dropFilesToAttach")}
                </div>
              )}
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent>
            {contextToken && composerTokenOpenTarget(contextToken) !== null && (
              <>
                <ComposerTokenAction token={contextToken} />
                <ContextMenuSeparator />
              </>
            )}
            <ContextMenuItem
              disabled={disabled || !contextSelectionActive}
              onSelect={() => void handleContextCut()}
            >
              <Scissors className="size-4" />
              {t("cut")}
            </ContextMenuItem>
            <ContextMenuItem
              disabled={!contextSelectionActive}
              onSelect={() => void handleContextCopy()}
            >
              <Copy className="size-4" />
              {t("copy")}
            </ContextMenuItem>
            <ContextMenuItem
              disabled={disabled}
              onSelect={() => {
                void handleContextPaste()
              }}
            >
              <ClipboardPaste className="size-4" />
              {t("pasteAsPlainText")}
            </ContextMenuItem>
            <ContextMenuItem
              disabled={disabled}
              onSelect={() => handleContextSelectAll()}
            >
              <TextSelect className="size-4" />
              {t("selectAll")}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuSub>
              <ContextMenuSubTrigger disabled={disabled}>
                <MessageSquareText className="size-4" />
                {t("quickMessages")}
              </ContextMenuSubTrigger>
              <ContextMenuSubContent
                className="min-w-40 overflow-y-auto"
                style={{
                  maxWidth: "min(20rem, calc(100vw - 1rem))",
                  maxHeight:
                    "min(32rem, var(--radix-context-menu-content-available-height))",
                }}
              >
                {menuShortcuts.quickMessagesLoading &&
                menuShortcuts.quickMessages.length === 0 ? (
                  <div className="px-3 py-4 text-center text-xs text-muted-foreground">
                    {t("quickMessagesLoading")}
                  </div>
                ) : menuShortcuts.quickMessages.length === 0 ? (
                  <div className="px-3 py-4 text-center text-xs text-muted-foreground">
                    {t("quickMessagesEmpty")}
                  </div>
                ) : (
                  menuShortcuts.quickMessages.map((message) => (
                    <ContextMenuItem
                      key={message.id}
                      onSelect={() => menuShortcuts.insertQuickMessage(message)}
                    >
                      <span className="truncate">
                        {message.title.trim() || (
                          <span className="italic text-muted-foreground">
                            {t("quickMessageUntitled")}
                          </span>
                        )}
                      </span>
                    </ContextMenuItem>
                  ))
                )}
              </ContextMenuSubContent>
            </ContextMenuSub>
          </ContextMenuContent>
        </ContextMenu>
        {showStatusRow && (
          // `px-2` mirrors the action bar so this row lines up with the composer
          // above; the folder icon then aligns with the centered "+" icon (both
          // add the same 1px transparent border, paired with the picker buttons'
          // `px-1.5`). The row only renders while attached below the composer, so
          // it always takes the rounded-bottom box treatment. Pickers sit at the
          // left edge; the context-usage circle + agent connection status
          // right-align at the trailing edge.
          <div className="flex items-center justify-between gap-2 px-2.5 pt-0.5 pb-1.5 text-xs text-muted-foreground">
            {/* 窄的时候（侧栏、辅助面板都开着）这一组要让位：min-w-0 让它能被
                压窄，overflow-hidden 把放不下的部分裁掉，不让按钮画到右边上下文圈
                那组底下（右边那组在后面、叠在上面，点击会落到圈上）。-m/p 各 3px
                给按钮的聚焦外圈留地方，不被裁掉，位置不变。 */}
            <div
              data-composer-workspace=""
              className="-m-[3px] flex min-w-0 items-center gap-1 overflow-hidden p-[3px]"
            >
              {hasFolderBranchPicker && (
                <ConversationFolderBranchPicker
                  tabId={attachmentTabId}
                  override={folderPickerOverride}
                />
              )}
            </div>
            {/* `pr-px` offsets the composer chrome's 1px border: the send button
                sits INSIDE that border while this status row sits outside it, so
                without the 1px nudge the trailing icon hangs 1px past the button.
                With it, the connection icon's RIGHT edge is flush (0px) with the
                send button's right edge in the action bar above — no centring
                slot, which would inset the narrow icon and break the alignment. */}
            <div
              data-composer-status=""
              className="flex shrink-0 items-center gap-3 pr-px"
            >
              {/* #2161：离线时写明「离线，联网后发送」。 */}
              <ComposerOfflineHint />
              {restoredText !== null && (
                <ComposerMaybeSentHint
                  tabId={attachmentTabId ?? null}
                  conversationId={contextConversationId ?? null}
                  text={restoredText}
                />
              )}
              {/* Cowork fork: the device this conversation's agent works on. */}
              <ConversationDeviceBadge tabId={attachmentTabId ?? null} />
              <ComposerContextUsage
                tabId={attachmentTabId ?? null}
                conversationId={contextConversationId ?? null}
              />
              <ComposerConnectionStatus tabId={attachmentTabId ?? null} />
            </div>
          </div>
        )}
      </div>
      {!attach.showNativePaperclip && (
        <ServerFileBrowserDialog
          open={attach.serverFilePickerOpen}
          onOpenChange={attach.setServerFilePickerOpen}
          onSelect={attach.handleServerFilesSelected}
          initialPath={defaultPath ?? undefined}
        />
      )}
    </div>
  )
}
