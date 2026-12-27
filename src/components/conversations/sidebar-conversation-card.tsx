"use client"

import {
  memo,
  useState,
  useCallback,
  useSyncExternalStore,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react"
import {
  AtSign,
  Pencil,
  Trash2,
  Circle,
  SquarePen,
  Pin,
  PinOff,
  CheckCircle2,
  Info,
  ChevronRight,
  SquareTerminal,
  Mail,
  CheckCheck,
  Repeat2,
  ListChecks,
  Share2,
  MoreHorizontal,
  ExternalLink,
  Bookmark,
  BookmarkMinus,
  BookmarkPlus,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { useImeGuard } from "@/hooks/use-ime-guard"
import { useTabStore } from "@/contexts/tab-context"
import { emitAttachSessionToSession } from "@/lib/session-attachment-events"
import { conversationDeepLinkPath } from "@/lib/deep-link"
import {
  setConversationDragActive,
  writeConversationDragData,
} from "@/lib/conversation-dnd"
import { isDesktop } from "@/lib/transport"
import { isIosShell } from "@/lib/transport/detect"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  removeManualWorking,
  useIsManualWorking,
} from "@/stores/working-scope-store"
import { heldInWorking, listableInWorking } from "./sidebar-working-scope"
import { putInWorking } from "./use-working-scope"
import type { DbConversationSummary, ConversationStatus } from "@/lib/types"
import { MANUAL_STATUS_ORDER } from "@/lib/types"
import {
  markConversationAccepted,
  markConversationUnread,
  useIsConversationUnread,
  withoutUnreadChange,
} from "@/stores/conversation-seen-store"
import {
  formatShortcutLabel,
  matchShortcutEvent,
  readShortcutSettings,
} from "@/lib/keyboard-shortcuts"
import { detectPlatform } from "@/hooks/use-platform"
import { UnreadDot, unreadEndingOf } from "./sidebar-unread-badge"
import { SidebarGoalBadge } from "./sidebar-goal-badge"
import { useConversationGoalStatus } from "@/hooks/use-conversation-goal-status"
import { isGoalOpen } from "@/lib/conversation-goal-status"
import { cn } from "@/lib/utils"
import {
  hasStoredQueue,
  subscribeStoredQueues,
} from "@/lib/cowork/message-queue-storage"
import { formatConversationTitle } from "@/lib/conversation-title"
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSub,
  ContextMenuSubTrigger,
  ContextMenuSubContent,
  ContextMenuSeparator,
  ContextMenuShortcut,
} from "@/components/ui/context-menu"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/ui/hover-card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ConversationStatusDot } from "./conversation-status-dot"
import { ConversationActivityBadge } from "./conversation-activity-badge"
import { isInterruptedTurn } from "./interrupted-turn-bar"
import { useAwaitingUser } from "@/stores/awaiting-user-store"
import {
  backgroundMarkOf,
  useBackgroundPending,
  useScheduleWatch,
} from "@/stores/background-pending-store"
import { useIsCanceledTaskConversation } from "@/stores/canceled-task-store"
import { SessionDetailsDialog } from "./session-details-dialog"
import { SidebarConversationHoverDetails } from "./sidebar-conversation-hover-details"
import { SidebarPrIndicator } from "./sidebar-pr-status"
import { SessionUsageMark } from "@/components/cowork/session-usage-mark"
import { SessionCommentUnreadMark } from "@/components/cowork/session-comment-unread-mark"
import { ShareSessionDialog } from "@/components/cowork/share-session-dialog"
import { teamSessionId } from "@/lib/cowork/team"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"
import { ConversationTagChips } from "./conversation-tag-chip"
import {
  ConversationTagContextSubmenu,
  NewConversationTagDialog,
} from "./conversation-tag-picker"
import { MoveToFolderContextSubmenu } from "./move-to-folder-menu"
import { AgentIcon } from "@/components/agent-icon"
import { AssistantAvatar } from "@/components/assistants/assistant-avatar"
import { useBranchChip, useResolvedTags } from "@/hooks/use-conversation-tags"
import { useAssistant } from "@/stores/assistants-store"
import { useNotifyTouchMenuOpened } from "./sidebar-touch-menu-context"

/**
 * Horizontal indent added per delegation-nesting level. Chosen so a child's
 * agent-icon GLYPH left edge lands exactly under its parent's title TEXT start:
 * the gap from a row's rail axis to its title is `0.875rem`, and the icon glyph
 * is centred on the axis (half-width `0.375rem`), so one level must shift the
 * child axis right by `0.875 + 0.375 = 1.25rem` for `axis(child) − 0.375 =
 * title(parent)`. The root axis (`0.875rem`) and the axis→title gap (`0.875rem`)
 * are separate constants — don't fold them into this step.
 */
export const CONV_RAIL_DEPTH_STEP = "1.25rem"

/**
 * Vertical guide rails for a delegation sub-session's ANCESTORS. A row at `depth`
 * draws one rail per ancestor level (axis 0 … depth−1), each a 2px line at
 * `axis(level) = 0.875rem + level·CONV_RAIL_DEPTH_STEP` from the row's left edge
 * — the same x as that ancestor row's own rail. Stacked across a contiguous
 * subtree they render each parent's rail as a single continuous vertical line
 * running down through all of its descendants, so a child's left rail lines up
 * exactly under its parent's instead of floating one indent step to the right.
 * The row's OWN rail — the one through its agent icon — is drawn separately at
 * `--conv-rail-axis` by the caller.
 *
 * Renders nothing for a root (depth 0). Shared with the list's sub-session
 * loading placeholder so the spine stays continuous while children are fetched.
 */
export function SubsessionAncestorRails({ depth }: { depth: number }) {
  if (depth <= 0) return null
  return (
    <>
      {Array.from({ length: depth }, (_, level) => (
        <span
          key={level}
          aria-hidden
          data-subsession-rail
          className="pointer-events-none absolute z-0 bg-sidebar-border"
          style={{
            top: "-0.0625rem",
            bottom: "-0.0625rem",
            left: `calc(0.875rem + ${level} * ${CONV_RAIL_DEPTH_STEP})`,
            width: "0.125rem",
            transform: "translateX(-50%)",
          }}
        />
      ))}
    </>
  )
}

/**
 * The conversation tab whose composer "add to session" writes into — the active
 * one — or null when no conversation tab is open. Reads the store imperatively so
 * it can serve both the menu's disabled state and the click itself.
 *
 * Deliberately no self-mention guard: the composer's own `@` panel lists every
 * session including the one being typed in, so the sidebar matches it.
 */
function resolveAttachTabId(): string | null {
  const { tabs, activeTabId } = useTabStore.getState()
  const activeTab = tabs.find((tab) => tab.id === activeTabId)
  if (!activeTab || activeTab.kind !== "conversation") return null
  return activeTab.id
}

/** Chips drawn inline — the branch chip included — before the rest fold into
 *  "+N". Two is what a default-width sidebar can afford beside a
 *  still-readable title; the chips shrink (and truncate) before the title
 *  gives up its minimum. */
const CARD_TAG_LIMIT = 2

/** How long the pointer must rest on a row before its details bubble opens.
 *  Long enough that sweeping the pointer down the list stays quiet. */
const HOVER_CARD_OPEN_DELAY_MS = 500
/** Grace period once the pointer leaves, so crossing the gap into the bubble
 *  (or a small wobble at the row edge) doesn't flicker it shut. */
const HOVER_CARD_CLOSE_DELAY_MS = 120

/**
 * Whether `target` was focused the KEYBOARD way.
 *
 * Radix's hover-card trigger opens on ANY focus — `onFocus:
 * composeEventHandlers(props.onFocus, context.onOpen)` — and its `excludeTouch`
 * filter covers only pointer enter/leave, never focus. So on a touch device,
 * tapping a conversation focuses the button inside the row, that focus bubbles
 * to the trigger, and the bubble opens a beat later with no pointer that could
 * ever leave and dismiss it. (Verified by A/B in headless Chrome with touch
 * emulation: without this guard the tap leaves the bubble stranded open.)
 *
 * Gating on `:focus-visible` keeps the keyboard path intact — tabbing onto a row
 * still opens it — while tap and mouse-click stay quiet; with a mouse the hover
 * path opens the bubble on its own anyway. Returning false lets the caller
 * default-prevent the event, which is what makes `composeEventHandlers` skip
 * Radix's own handler.
 *
 * The try/catch is for selector engines that reject the pseudo-class outright
 * rather than just never matching it; a throw reads as "not keyboard focus",
 * which is the quiet, tap-like default.
 */
function isKeyboardFocus(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  try {
    return target.matches(":focus-visible")
  } catch {
    return false
  }
}

interface SidebarConversationCardProps {
  conversation: DbConversationSummary
  isSelected: boolean
  isOpenInTab?: boolean
  timeLabel?: string
  /** Cowork: the row is drawn in the sidebar's "Working" scope, where a
   *  session the user put there by hand carries a small mark saying so. */
  inWorkingScope?: boolean
  onSelect: (id: number, agentType: string, folderId: number) => void
  onDoubleClick?: (id: number, agentType: string, folderId: number) => void
  onRename: (id: number, newTitle: string) => Promise<void>
  onDelete: (id: number, agentType: string, folderId: number) => Promise<void>
  onStatusChange: (id: number, status: ConversationStatus) => Promise<void>
  onNewConversation?: (folderId: number) => void
  onTogglePin?: (id: number, nextPinned: boolean) => void
  /** A folder was picked in the "Move to folder" submenu — the caller asks for
   *  confirmation. Offered on root regular and chat conversations only (a
   *  sub-session moves with its root). */
  onMoveToFolder?: (
    conversation: DbConversationSummary,
    folderId: number
  ) => void
  /** Opens Manage conversations on the folder this row is listed under.
   *  Offered on root folder conversations only: a chat — and a sub-session,
   *  which may hang under one — lives in no folder a scope there can name. */
  onManageConversations?: (conversation: DbConversationSummary) => void
  /** Delegation-tree nesting depth (0 = root). Drives the per-level indent. */
  depth?: number
  /** True when `child_count > 0`: the conversation has delegation children, so
   *  the expand chevron is shown. */
  hasChildren?: boolean
  /** Whether this conversation's sub-session subtree is currently expanded. */
  expanded?: boolean
  /** Toggle this conversation's sub-session subtree (lazily loads on expand). */
  onToggleExpand?: (id: number) => void
}

export const SidebarConversationCard = memo(function SidebarConversationCard({
  conversation,
  isSelected,
  isOpenInTab = false,
  timeLabel,
  inWorkingScope = false,
  onSelect,
  onDoubleClick,
  onRename,
  onDelete,
  onStatusChange,
  onNewConversation,
  onTogglePin,
  onMoveToFolder,
  onManageConversations,
  depth = 0,
  hasChildren = false,
  expanded = false,
  onToggleExpand,
}: SidebarConversationCardProps) {
  const t = useTranslations("Folder.conversationCard")
  const ime = useImeGuard()
  const tSidebar = useTranslations("Folder.sidebar")
  const tStatus = useTranslations("Folder.statusLabels")
  const tDetails = useTranslations("Folder.sessionDetails")
  const tTeam = useTranslations("CoworkTeam")
  const [renameOpen, setRenameOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [renameValue, setRenameValue] = useState("")
  const [attachTabId, setAttachTabId] = useState<string | null>(null)
  // Snapshotted on menu open, like `attachTabId`: a live shortcut-settings
  // subscription per sidebar row would cost more than the menu needs.
  const [unreadShortcut, setUnreadShortcut] = useState("")
  const [hoverOpen, setHoverOpen] = useState(false)
  const [newTagOpen, setNewTagOpen] = useState(false)
  // Cowork fork (#1235): "Share…" is offered while the team feature is
  // available. Snapshotted on menu open like `attachTabId`, so no row holds a
  // store subscription for it.
  const [shareable, setShareable] = useState(false)
  const [shareOpen, setShareOpen] = useState(false)
  const shareId = teamSessionId(conversation.id)
  // Subscribes to tag DEFINITIONS only (rare), and re-resolves only when this
  // row's own `tag_ids` array changes — a status event elsewhere never lands.
  const tags = useResolvedTags(conversation.tag_ids)
  // Delegation sub-sessions (a child of another conversation) don't get the
  // hover quick actions: pinning a sub-agent run to the root Pinned section or
  // hand-toggling its status doesn't fit — its lifecycle is the sub-agent's. The
  // time / running badge then stays visible on hover (nothing swaps in for it).
  // Nor a branch chip, like they get no tags: their parent row carries it.
  const isSubsession = conversation.parent_id != null
  const branch = useBranchChip(isSubsession ? null : conversation.git_branch)

  const handleClick = useCallback(() => {
    onSelect(conversation.id, conversation.agent_type, conversation.folder_id)
  }, [
    onSelect,
    conversation.id,
    conversation.agent_type,
    conversation.folder_id,
  ])

  const handleDblClick = useCallback(() => {
    onDoubleClick?.(
      conversation.id,
      conversation.agent_type,
      conversation.folder_id
    )
  }, [
    onDoubleClick,
    conversation.id,
    conversation.agent_type,
    conversation.folder_id,
  ])

  // Snapshotted on open instead of subscribed: one card renders per visible
  // sidebar row, so a live `useTabStore` selector here would add a store
  // subscription — and a re-render on every tab switch — to each of them for a
  // value only the context menu reads. This snapshot drives the DISABLED STATE
  // only; the click re-resolves (see `handleAttachToSession`).
  // Liquid Glass (handoff 6.11 #4): the right-clicked row carries an accent
  // ring while its menu is open, and loses it when the menu closes.
  const [menuOpen, setMenuOpen] = useState(false)
  // #1455：触屏长按打开菜单时告诉列表外层，松手后补发的 click 才不会打开会话。
  const notifyTouchMenuOpened = useNotifyTouchMenuOpened()
  const handleMenuOpenChange = useCallback(
    (open: boolean) => {
      setMenuOpen(open)
      if (!open) return
      notifyTouchMenuOpened()
      // Mobile is out of scope for sharing (#1235): same breakpoint as
      // `useIsMobile` (hooks/use-mobile.ts), read once here rather than
      // subscribed per row.
      setShareable(
        useCoworkTeamStore.getState().available &&
          !window.matchMedia("(max-width: 767px)").matches
      )
      // The context menu takes the row over; drop the details bubble so the two
      // don't stack on the same spot.
      setHoverOpen(false)
      setAttachTabId(resolveAttachTabId())
      setUnreadShortcut(readShortcutSettings().toggle_conversation_unread)
    },
    [notifyTouchMenuOpened]
  )

  // See `isKeyboardFocus`: suppress Radix's open-on-focus unless the focus
  // really came from the keyboard, so clicking a row doesn't pop the bubble.
  const handleHoverTriggerFocus = useCallback((event: FocusEvent) => {
    if (!isKeyboardFocus(event.target)) event.preventDefault()
  }, [])

  const handleAttachToSession = useCallback(() => {
    // Re-resolved at click time rather than reused from the open-time snapshot:
    // the workspace's `mod+w` / `mod+tab` handler sits on `document`, and Radix
    // lets modifier combos through to it while the menu is open, so the active
    // tab really can change under an open menu. Posting to the stale id would
    // drop the badge into a closed (or now-background) composer and read to the
    // user as "nothing happened".
    const tabId = resolveAttachTabId()
    if (!tabId) return
    emitAttachSessionToSession({ tabId, conversation })
  }, [conversation])

  const handleRenameOpen = useCallback(() => {
    setRenameValue(conversation.title || "")
    setRenameOpen(true)
  }, [conversation.title])

  const handleRenameConfirm = useCallback(async () => {
    const trimmed = renameValue.trim()
    if (trimmed && trimmed !== conversation.title) {
      await withoutUnreadChange(conversation, () =>
        onRename(conversation.id, trimmed)
      )
    }
    setRenameOpen(false)
  }, [renameValue, conversation, onRename])

  const handleDeleteConfirm = useCallback(async () => {
    await onDelete(
      conversation.id,
      conversation.agent_type,
      conversation.folder_id
    )
    setDeleteOpen(false)
  }, [
    conversation.id,
    conversation.agent_type,
    conversation.folder_id,
    onDelete,
  ])

  const status = conversation.status as ConversationStatus
  // The turn ended but background work it launched (a background shell, a
  // monitor) is still out: the agent is not done — it is woken again when
  // that settles — so the row keeps the running colour and an hourglass, and
  // holds back the unread dot until the work is in. Cowork fork: the
  // conversation id lets the server's reading cover a session this client
  // holds no connection to.
  const background = useBackgroundPending(
    conversation.external_id,
    conversation.id
  )
  // Cowork fork (#386): `waiting` is the hourglass, `uncertain` the server's
  // 「?」(it claims to run or wait, but no live process is moving it; never
  // on a completed / cancelled row). Both keep the running colour and hold
  // back the unread dot.
  const backgroundMark = backgroundMarkOf(status, background)
  // #1747：定时任务到点、智能体在跑它自己开的那一轮时会话行是 `in_progress`，
  // 但仍按定时守候显示（日历、「定时任务执行中」），不转圈。
  const isRunning =
    status === "in_progress" &&
    backgroundMark.waiting?.schedule?.firing !== true
  const isWaiting = backgroundMark.waiting != null
  const uncertain = backgroundMark.uncertain
  const holdsUnread = isWaiting || uncertain != null
  // upstream #1176: waiting on nothing but its own timers — "on schedule ·
  // next HH:MM" instead of the hourglass.
  const scheduled = useScheduleWatch(
    conversation.external_id,
    conversation.id,
    isRunning
  )
  // The agent stopped mid-turn to ask the user something (a question, a
  // permission, a plan approval): still `in_progress`, but it is the user's
  // move, so the spinner gives way to a "needs you" mark.
  const awaiting = useAwaitingUser(conversation.external_id, conversation.id)
  // jenny fork: turn ended (or marked unread by hand) since the user last
  // accepted this session.
  const isUnread = useIsConversationUnread(conversation)
  // The goal the agent still holds once the turn ended: `in_progress` (and
  // its running colour) only lasts a turn, but an armed goal means the
  // session will wake itself up again — keep saying so until it closes.
  // Rows never opened here are looked up from the backend; a row with no
  // session file (a fresh draft, a Loop) has nothing to look up.
  const goal = useConversationGoalStatus(
    conversation.id,
    conversation.external_id != null && conversation.kind !== "loop"
      ? conversation.updated_at
      : null,
    // 回合结束后实时时间线可能还停在「目标进行中」，要跟会话记录核对（#896）。
    !isRunning
  )
  const goalOpen = isGoalOpen(goal)
  // A status set by hand from the sidebar bumps `updated_at`; that alone must
  // neither turn the row unread nor clear an unread it already has.
  const handleStatusChange = useCallback(
    async (id: number, next: ConversationStatus) => {
      await withoutUnreadChange(conversation, () => onStatusChange(id, next))
    },
    [conversation, onStatusChange]
  )
  // "Open in new tab": browsers only (the desktop app has no browser tabs, the
  // iOS shell would load the link over this page) and roots only (the link is
  // checked against the root conversation list). The link reopens a folder that
  // is closed, which every other tab would then see, so a row whose folder is
  // closed (a pinned one) does not offer it. A chat's hidden folder is never in
  // the list and reopening it shows nowhere.
  const folderOpen = useAppWorkspaceStore((s) =>
    s.folders.some((f) => f.id === conversation.folder_id)
  )
  const canOpenInNewTab =
    !isSubsession &&
    (folderOpen || conversation.kind === "chat") &&
    !isDesktop() &&
    !isIosShell()
  const handleOpenInNewTab = useCallback(() => {
    // `noopener`: the new tab gets no handle on this page.
    window.open(
      conversationDeepLinkPath({
        folderId: conversation.folder_id,
        conversationId: conversation.id,
        agent: conversation.agent_type,
      }),
      "_blank",
      "noopener"
    )
  }, [conversation.folder_id, conversation.id, conversation.agent_type])
  // Cowork: the sidebar's "Working" scope, by hand. Offered where the scope
  // can list the row (a root whose folder is open, a chat, or a pinned one).
  // A session its own state keeps there cannot be taken out; it can still be
  // put there by hand, so it stays once it is done and accepted.
  const manualWorking = useIsManualWorking(conversation.id)
  const canSetWorking =
    !isSubsession && listableInWorking(conversation, folderOpen)
  const heldWorking = heldInWorking(awaiting != null, status, backgroundMark)
  const handleMoveToWorking = useCallback(
    () => putInWorking(conversation.id),
    [conversation.id]
  )
  // Taking it out accepts it too: finished and not yet accepted, the row
  // would stay in the scope on its own state, and the click would look lost.
  const handleRemoveFromWorking = useCallback(() => {
    removeManualWorking(conversation.id)
    if (isUnread) {
      markConversationAccepted(conversation.id, conversation.updated_at)
    }
  }, [conversation.id, conversation.updated_at, isUnread])
  // The desktop webview takes the OS drop before the page sees it (the main
  // window keeps Tauri's drag-drop handler, see the file tree's `onEntryDragEnd`):
  // a `drop` never reaches the Working tab there. So no drag on desktop — the
  // menu does the same.
  const canDragToWorking = canSetWorking && !isDesktop()
  // Dragging the row onto the scope switch's "Working" tab does the same as
  // "Move to Working". Mouse only: the row becomes draggable on a mouse press
  // and stops being so on any other — a finger's long press opens the menu,
  // and a draggable element would start a drag under it instead. Set on the
  // element directly so no row re-renders for it.
  const handleRowPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.currentTarget.draggable =
        canDragToWorking && event.pointerType === "mouse"
    },
    [canDragToWorking]
  )
  const handleRowDragStart = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!canDragToWorking) {
        event.preventDefault()
        return
      }
      writeConversationDragData(event.dataTransfer, conversation.id)
      event.dataTransfer.effectAllowed = "copy"
      setHoverOpen(false)
      setConversationDragActive(true)
    },
    [canDragToWorking, conversation.id]
  )
  const handleRowDragEnd = useCallback(() => {
    setConversationDragActive(false)
  }, [])
  // "Accepted" is the only way to clear unread; viewing never does.
  const handleUnreadMenuSelect = useCallback(() => {
    if (isUnread) {
      markConversationAccepted(conversation.id, conversation.updated_at)
    } else {
      markConversationUnread(conversation.id)
    }
  }, [conversation.id, conversation.updated_at, isUnread])
  // While the menu is open the unread chord marks THIS row unread, not the
  // active tab's conversation. `preventDefault` tells the workspace-wide
  // handler (on `document`) that the press is taken.
  const handleMenuKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (!unreadShortcut) return
      if (!matchShortcutEvent(event.nativeEvent, unreadShortcut)) return
      event.preventDefault()
      // Sub-sessions have no unread state; the press is still taken so it
      // does not fall through to the active tab's conversation.
      if (conversation.parent_id != null) return
      markConversationUnread(conversation.id)
    },
    [conversation.id, conversation.parent_id, unreadShortcut]
  )
  const isCancelled = status === "cancelled"
  // #2045：本轮未完成、排队区还存着没发出去的消息：红叉悬停写明消息没发出去
  const hasQueued = useSyncExternalStore(
    subscribeStoredQueues,
    () => hasStoredQueue(conversation.id),
    () => false
  )
  const undelivered = isCancelled && hasQueued
  // The activity badge shows its red "turn did not finish" cross (nothing
  // outranks it): unread then rides on that cross instead of the separate
  // dot, whose "finished, not viewed" would contradict it (#102).
  const unreadOnCancelledMark = isCancelled && !awaiting && !isWaiting
  // The session of a work task the user canceled: its unread mark — the cross,
  // or the dot when the task was canceled after its turn had ended — says
  // "cancelled, not viewed yet" (#178).
  const taskCanceled = useIsCanceledTaskConversation(
    conversation.id,
    conversation.task_canceled
  )
  const unreadEnding = unreadEndingOf(isCancelled, taskCanceled)
  const isPinned = conversation.pinned_at != null
  const isCompleted = status === "completed"

  return (
    <>
      {/* Hover bubble: the row truncates to one line and says nothing about
          WHERE the session lives, so resting the pointer on it floats the
          folder / path / branch out to the right. Wrapping the ContextMenu (not
          the other way round) keeps the menu's trigger and this one on the same
          element — both are `asChild` Slots, so their props merge onto the row
          div below. */}
      <HoverCard
        open={hoverOpen}
        onOpenChange={setHoverOpen}
        openDelay={HOVER_CARD_OPEN_DELAY_MS}
        closeDelay={HOVER_CARD_CLOSE_DELAY_MS}
      >
        <ContextMenu onOpenChange={handleMenuOpenChange}>
          <ContextMenuTrigger asChild>
            <HoverCardTrigger asChild onFocus={handleHoverTriggerFocus}>
              <div
                // 触屏上长按是打开菜单的手势：不让它先选中标题文字、也不让 iOS
                // 弹出系统的长按菜单（#1334）。
                className="relative h-[2rem] select-none [-webkit-touch-callout:none]"
                data-conv-key={`${conversation.agent_type}:${conversation.id}`}
                onPointerDown={handleRowPointerDown}
                onDragStart={handleRowDragStart}
                onDragEnd={handleRowDragEnd}
                // Per-level indent: shift the shared rail axis right by one step per
                // depth. Root rows (depth 0) leave the var untouched so they inherit
                // the list's `--conv-rail-axis: 0.875rem` and render exactly as
                // before; the rail, agent icon, status dot, and button padding all
                // key off this var so the whole row indents cohesively.
                style={
                  depth > 0
                    ? ({
                        "--conv-rail-axis": `calc(0.875rem + ${depth} * ${CONV_RAIL_DEPTH_STEP})`,
                      } as CSSProperties)
                    : undefined
                }
              >
                <div
                  className={cn(
                    "group relative flex h-[1.9375rem] w-full items-center",
                    "rounded-[0.625rem] text-sidebar-foreground",
                    "transition-colors duration-[120ms]",
                    isSelected
                      ? "bg-[var(--g-sel)]"
                      : "hover:bg-[var(--g-hover)]",
                    menuOpen && "ring-2 ring-inset ring-primary"
                  )}
                >
                  <button
                    data-conversation-id={conversation.id}
                    onClick={handleClick}
                    onDoubleClick={handleDblClick}
                    className={cn(
                      "relative flex h-full min-w-0 flex-1 items-center gap-[0.625rem] text-left outline-none",
                      "rounded-[0.625rem]",
                      "pr-[0.25rem]"
                    )}
                    // Rail-axis-relative left padding (was a fixed `pl-7`): at depth 0
                    // this resolves to 0.875rem + 0.875rem = 1.75rem (= pl-7), so root
                    // rows are pixel-identical; deeper rows inherit the shifted var.
                    style={{
                      paddingLeft:
                        "calc(var(--conv-rail-axis, 0.875rem) + 0.875rem)",
                    }}
                  >
                    {/* Ancestor guide rails (depth ≥ 1): keep each parent's vertical
                    line continuous down through this nested row, so the child's
                    left rail aligns under the parent's. */}
                    <SubsessionAncestorRails depth={depth} />
                    {/* This row's OWN rail, through its agent icon, at the (depth-
                    shifted) rail axis. */}
                    <span
                      aria-hidden
                      className={cn(
                        "pointer-events-none absolute z-0 bg-sidebar-border"
                      )}
                      style={{
                        top: "-0.0625rem",
                        bottom: "-0.0625rem",
                        left: "var(--conv-rail-axis, 0.875rem)",
                        width: "0.125rem",
                        transform: "translateX(-50%)",
                      }}
                    />
                    <div
                      className={cn(
                        "pointer-events-none absolute top-1/2 z-10 flex items-center justify-center",
                        // With children, the row hover (or focus) swaps this agent
                        // icon out for the expand chevron at the same spot — fade it
                        // so the two cross-fade in place. On touch (no hover) the
                        // chevron is always shown, so the icon is always hidden.
                        hasChildren &&
                          onToggleExpand &&
                          "transition-opacity duration-150 group-hover:opacity-0 group-focus-within:opacity-0 [@media(hover:none)]:opacity-0"
                      )}
                      style={{
                        left: "var(--conv-rail-axis, 0.875rem)",
                        width: "0.875rem",
                        height: "0.875rem",
                        transform: "translate(-50%, -50%)",
                      }}
                      aria-hidden
                    >
                      {conversation.assistant_id != null ? (
                        <SubsessionAssistantAvatar
                          id={conversation.assistant_id}
                          name={conversation.assistant_name ?? ""}
                        />
                      ) : conversation.kind === "loop" ? (
                        <Repeat2
                          className="h-[0.8125rem] w-[0.8125rem] text-primary"
                          data-loop-row-icon=""
                        />
                      ) : (
                        <AgentIcon
                          agentType={conversation.agent_type}
                          className="h-[0.75rem] w-[0.75rem]"
                        />
                      )}
                      <ConversationStatusDot
                        status={holdsUnread ? "in_progress" : status}
                        size="sm"
                        className="absolute -right-0.5 -bottom-0.5 ring-2 ring-sidebar"
                      />
                    </div>

                    {/* Grows into the free width only as far as its own text
                    (`max-w-max`), so the chips sit right after the title
                    rather than at the far end. A long title still yields
                    first: its basis is zero, so the chips take their width
                    before it takes the rest. */}
                    <span
                      className={cn(
                        "relative min-w-0 max-w-max flex-1 truncate text-[0.8125rem]",
                        isUnread && !holdsUnread
                          ? "font-semibold text-sidebar-foreground"
                          : "font-normal",
                        isOpenInTab && "text-primary"
                      )}
                    >
                      {formatConversationTitle(conversation.title) ||
                        t("untitledConversation")}
                    </span>
                    {/* Inline, inside the row's fixed 2rem height: the list's
                    virtualizer and rail geometry assume one line per row. The
                    full set of tags is in the hover bubble. Capped so the
                    title keeps 3.5rem (the cap counts the 0.375rem between
                    them): on a narrow sidebar the chips — not the title — give
                    way. A floor on the title would do the same, but would also
                    hold a short title's box open and push the chips off it. */}
                    <ConversationTagChips
                      tags={tags}
                      branch={branch}
                      max={CARD_TAG_LIMIT}
                      size="xs"
                      className="relative -ml-[0.25rem] max-w-[calc(100%-3.875rem)] shrink overflow-hidden"
                    />
                    {/* Started by `codeg-cli`: told apart from the window's
                    own, and found again with the Recent filter. */}
                    {conversation.source === "cli" ? (
                      <span
                        className="ml-auto inline-flex shrink-0 items-center"
                        title={tSidebar("cliBadge")}
                      >
                        <SquareTerminal
                          className="h-3 w-3 text-muted-foreground/60"
                          aria-hidden
                        />
                        <span className="sr-only">{tSidebar("cliBadge")}</span>
                      </span>
                    ) : null}
                    {/* No mark for a conversation re-parented out of a removed
                    worktree (`origin_cwd`): the row stays quiet about it, and
                    the hover bubble names the original path instead. */}
                  </button>

                  {/* Expand/collapse affordance for delegation children. It overlays
                  the agent icon at the rail axis: idle shows the icon, and
                  hovering (or focusing) the row swaps in this chevron at the very
                  same spot while the icon fades. A sibling of the row button (HTML
                  forbids nested buttons) with `stopPropagation` so a toggle never
                  selects the row; pointer events stay off until revealed so a
                  click on the icon area still selects the row when not hovering. */}
                  {hasChildren && onToggleExpand && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation()
                        onToggleExpand(conversation.id)
                      }}
                      aria-label={
                        expanded
                          ? t("collapseSubsessions")
                          : t("expandSubsessions")
                      }
                      aria-expanded={expanded}
                      title={
                        expanded
                          ? t("collapseSubsessions")
                          : t("expandSubsessions")
                      }
                      className={cn(
                        "absolute top-0 bottom-0 z-20 flex items-center justify-center",
                        "cursor-pointer outline-none",
                        "opacity-0 pointer-events-none transition-opacity duration-150",
                        "group-hover:opacity-100 group-hover:pointer-events-auto",
                        "group-focus-within:opacity-100 group-focus-within:pointer-events-auto",
                        "[@media(hover:none)]:opacity-100 [@media(hover:none)]:pointer-events-auto"
                      )}
                      style={{
                        left: "var(--conv-rail-axis, 0.875rem)",
                        width: "0.875rem",
                        transform: "translateX(-50%)",
                      }}
                    >
                      <ChevronRight
                        aria-hidden
                        className={cn(
                          "h-3 w-3 shrink-0 text-muted-foreground/70",
                          "transition-transform duration-200 ease-out",
                          expanded && "rotate-90"
                        )}
                      />
                    </button>
                  )}

                  {/* Right slot: sizes to its content — the time / status badge
                  normally, the two quick-action buttons (pin, done) on hover —
                  so it never reserves more width than what is actually shown
                  (the title reflows slightly on hover). Meta and buttons swap via
                  `display` (group-hover:hidden / group-hover:flex), which also
                  drops the hidden buttons out of the tab order and a11y tree. The
                  buttons are siblings of the row button — never nested — so their
                  clicks don't select the conversation; `tabIndex={-1}` keeps them
                  mouse-only (the context menu Pin/Unpin + Status is the keyboard/
                  AT-accessible path). */}
                  {/* pr-[0.375rem] + the list's px-1.5 (0.375rem) puts the time
                  badge / hover action buttons at a uniform 0.75rem inset from the
                  sidebar border — the same right edge as the section-header
                  actions, folder-header actions, and New chat / Search shortcut
                  badges. */}
                  <div className="flex h-full shrink-0 items-center pr-[0.375rem]">
                    <span
                      className={cn(
                        "flex items-center",
                        // Roots swap the badge out for the hover actions; sub-sessions
                        // have no actions, so keep the badge (incl. the running
                        // spinner) visible on hover.
                        !isSubsession && "group-hover:hidden"
                      )}
                    >
                      {isUnread && !holdsUnread && !unreadOnCancelledMark && (
                        <span className="mr-1.5 inline-flex">
                          <UnreadDot ending={unreadEnding} />
                        </span>
                      )}
                      {/* Cowork: in the Working scope by the user's hand, so
                      it stays whatever its state. */}
                      {inWorkingScope && manualWorking && !isSubsession && (
                        <span
                          data-working-manual=""
                          title={tSidebar("workingManualMark")}
                          className="mr-1.5 inline-flex text-muted-foreground"
                        >
                          <Bookmark className="h-3 w-3" aria-hidden="true" />
                          <span className="sr-only">
                            {tSidebar("workingManualMark")}
                          </span>
                        </span>
                      )}
                      {goalOpen && (
                        <span className="mr-1.5 inline-flex">
                          <SidebarGoalBadge goal={goal} />
                        </span>
                      )}
                      {/* Cowork fork: its agent is using the person's
                      Chrome / browser or a lent command line right now. */}
                      <SessionUsageMark
                        conversationId={conversation.id}
                        className="mr-1.5"
                      />
                      {/* The worktree branch's pull request — nothing for a
                      folder that is not a worktree. Its own store, so a row
                      re-renders only when its folder's status changes. Like
                      the branch chip, sub-sessions leave it to their parent. */}
                      {/* Cowork（#1390）：同事在这个会话上的新留言。 */}
                      <SessionCommentUnreadMark
                        conversationId={conversation.id}
                        className="mr-1.5"
                      />
                      {!isSubsession && (
                        <SidebarPrIndicator
                          folderId={conversation.folder_id}
                          conversationId={conversation.id}
                        />
                      )}
                      <ConversationActivityBadge
                        awaiting={awaiting}
                        uncertain={uncertain}
                        running={isRunning}
                        waiting={backgroundMark.waiting}
                        scheduled={isWaiting ? scheduled : null}
                        cancelled={isCancelled}
                        interrupted={isInterruptedTurn(conversation)}
                        unread={isUnread}
                        taskCanceled={taskCanceled}
                        taskDeleted={conversation.task_deleted === true}
                        abandonedTasks={backgroundMark.abandoned?.names}
                        undelivered={undelivered}
                        timeLabel={timeLabel}
                        timeClassName={
                          isSelected
                            ? "font-medium text-muted-foreground"
                            : "font-normal text-muted-foreground/70"
                        }
                      />
                    </span>
                    {/* Hover quick actions — roots only (sub-sessions opt out above).
                    Default /90 is the lightest muted shade that still clears the
                    3:1 non-text-contrast bar over the row's hover background; hover
                    deepens to full foreground. The folder ⋯ button shares this
                    exact palette so all action icons stay a consistent two colors.
                    Each button is justify-end so its 14px glyph flushes to the
                    slot's right edge (0.75rem) — the same edge the default
                    time/status badge fills — instead of sitting ~5px in as a
                    centred icon in a transparent box would. */}
                    {!isSubsession && (
                      <div className="hidden items-center gap-px group-hover:flex">
                        {onTogglePin && (
                          <button
                            type="button"
                            tabIndex={-1}
                            onClick={(e) => {
                              e.stopPropagation()
                              onTogglePin(conversation.id, !isPinned)
                            }}
                            title={isPinned ? t("unpin") : t("pin")}
                            aria-label={isPinned ? t("unpin") : t("pin")}
                            className={cn(
                              "flex h-6 w-6 shrink-0 items-center justify-end rounded-[0.375rem]",
                              "cursor-pointer outline-none transition-colors duration-150",
                              "text-muted-foreground/90 hover:text-sidebar-foreground"
                            )}
                          >
                            {isPinned ? (
                              <PinOff className="h-[0.875rem] w-[0.875rem]" />
                            ) : (
                              <Pin className="h-[0.875rem] w-[0.875rem]" />
                            )}
                          </button>
                        )}
                        <button
                          type="button"
                          tabIndex={-1}
                          onClick={(e) => {
                            e.stopPropagation()
                            // Cowork fork: reopening goes back to "to review",
                            // not `in_progress`, which says the agent runs (#164).
                            void handleStatusChange(
                              conversation.id,
                              isCompleted ? "pending_review" : "completed"
                            )
                          }}
                          title={isCompleted ? t("reopen") : t("markCompleted")}
                          aria-label={
                            isCompleted ? t("reopen") : t("markCompleted")
                          }
                          className={cn(
                            "flex h-6 w-6 shrink-0 items-center justify-end rounded-[0.375rem]",
                            "cursor-pointer outline-none transition-colors duration-150",
                            "text-muted-foreground/90 hover:text-sidebar-foreground"
                          )}
                        >
                          <CheckCircle2 className="h-[0.875rem] w-[0.875rem]" />
                        </button>
                      </div>
                    )}
                    {/* 不能悬停的设备（手机、平板）上的「…」：没有右键，长按又常被
                    当成选字，这里点一下就打开右键菜单（#1334）。和侧栏文件夹行的
                    「…」同一个办法：从按钮上发一个合成的 contextmenu 事件，冒泡到
                    外面的 ContextMenuTrigger，打开的就是下面那一份菜单，菜单项只有
                    一处定义。有鼠标的设备上不显示，桌面照旧。子会话也有，它们的
                    右键菜单同样能重命名、删除。 */}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation()
                        e.preventDefault()
                        // 菜单挂在按钮下沿；键盘或程序触发的 click 坐标是 0，
                        // 用它会把菜单放到视口左上角。
                        const rect = e.currentTarget.getBoundingClientRect()
                        e.currentTarget.dispatchEvent(
                          new MouseEvent("contextmenu", {
                            bubbles: true,
                            cancelable: true,
                            button: 2,
                            clientX: rect.left,
                            clientY: rect.bottom,
                          })
                        )
                      }}
                      title={tSidebar("moreOptions")}
                      aria-label={tSidebar("moreOptions")}
                      aria-haspopup="menu"
                      className={cn(
                        "hidden [@media(hover:none)]:flex",
                        "ml-1 h-6 w-6 shrink-0 items-center justify-end rounded-[0.375rem]",
                        "cursor-pointer outline-none transition-colors duration-150",
                        "text-muted-foreground/90 hover:text-sidebar-foreground"
                      )}
                    >
                      <MoreHorizontal
                        aria-hidden
                        className="h-[0.875rem] w-[0.875rem]"
                      />
                    </button>
                  </div>
                </div>
              </div>
            </HoverCardTrigger>
          </ContextMenuTrigger>
          <ContextMenuContent onKeyDown={handleMenuKeyDown}>
            {onNewConversation && (
              <>
                <ContextMenuItem
                  onSelect={() => onNewConversation(conversation.folder_id)}
                >
                  <SquarePen className="h-4 w-4" />
                  {t("newConversation")}
                </ContextMenuItem>
                <ContextMenuSeparator />
              </>
            )}
            {canOpenInNewTab && (
              <ContextMenuItem onSelect={handleOpenInNewTab}>
                <ExternalLink className="h-4 w-4" />
                {t("openInNewTab")}
              </ContextMenuItem>
            )}
            {canSetWorking && !manualWorking && (
              <ContextMenuItem onSelect={handleMoveToWorking}>
                <BookmarkPlus className="h-4 w-4" />
                {t("moveToWorking")}
              </ContextMenuItem>
            )}
            {canSetWorking && manualWorking && !heldWorking && (
              <ContextMenuItem onSelect={handleRemoveFromWorking}>
                <BookmarkMinus className="h-4 w-4" />
                {t("removeFromWorking")}
              </ContextMenuItem>
            )}
            {/* A Loop row is Jenny's record of the folder: its title follows
                the run, the next sync would bring a deleted row back, and it
                is no transcript to mention. */}
            {conversation.kind !== "loop" && (
              <ContextMenuItem onSelect={handleRenameOpen}>
                <Pencil className="h-4 w-4" />
                {t("rename")}
              </ContextMenuItem>
            )}
            {onTogglePin && (
              <ContextMenuItem
                onSelect={() => onTogglePin(conversation.id, !isPinned)}
              >
                {isPinned ? (
                  <PinOff className="h-4 w-4" />
                ) : (
                  <Pin className="h-4 w-4" />
                )}
                {isPinned ? t("unpin") : t("pin")}
              </ContextMenuItem>
            )}
            {/* jenny fork: unread applies to root sessions only. */}
            {!isSubsession && (
              <ContextMenuItem onSelect={handleUnreadMenuSelect}>
                {isUnread ? (
                  <CheckCheck className="h-4 w-4" />
                ) : (
                  <Mail className="h-4 w-4" />
                )}
                {isUnread ? t("markAccepted") : t("markUnread")}
                {/* The chord only marks unread, so it is shown only there. */}
                {!isUnread && unreadShortcut && (
                  <ContextMenuShortcut>
                    {formatShortcutLabel(
                      unreadShortcut,
                      detectPlatform() === "macos"
                    )}
                  </ContextMenuShortcut>
                )}
              </ContextMenuItem>
            )}
            <ContextMenuItem onSelect={() => setDetailsOpen(true)}>
              <Info className="h-4 w-4" />
              {tDetails("menuLabel")}
            </ContextMenuItem>
            {shareable && shareId !== null && (
              <ContextMenuItem onSelect={() => setShareOpen(true)}>
                <Share2 className="h-4 w-4" />
                {tTeam("shareMenuItem")}
              </ContextMenuItem>
            )}
            {/* Mirrors the file tree's "add to session": inserts an `@`-style
              mention of THIS conversation into the active session's composer.
              Disabled only when no conversation tab is open — there is no
              composer to write into then. */}
            {conversation.kind !== "loop" && (
              <ContextMenuItem
                onSelect={handleAttachToSession}
                disabled={!attachTabId}
              >
                <AtSign className="h-4 w-4" />
                {t("attachToCurrentSession")}
              </ContextMenuItem>
            )}
            <ContextMenuSeparator />
            {/* Sub-sessions opt out like they do of pinning: a sub-agent run
                is not a conversation the user files away, and the sidebar
                filter only ever matches root rows. */}
            {!isSubsession && (
              <ConversationTagContextSubmenu
                conversationId={conversation.id}
                folderId={conversation.folder_id}
                tagIds={conversation.tag_ids}
                onNewTag={() => setNewTagOpen(true)}
              />
            )}
            <ContextMenuSub>
              <ContextMenuSubTrigger>
                <Circle className="h-4 w-4" />
                {t("status")}
              </ContextMenuSubTrigger>
              <ContextMenuSubContent>
                {MANUAL_STATUS_ORDER.filter(
                  (s) => s !== conversation.status
                ).map((s) => (
                  <ContextMenuItem
                    key={s}
                    onSelect={() => void handleStatusChange(conversation.id, s)}
                  >
                    <ConversationStatusDot status={s} />
                    {tStatus(s)}
                  </ContextMenuItem>
                ))}
              </ContextMenuSubContent>
            </ContextMenuSub>
            {onMoveToFolder &&
              !isSubsession &&
              (conversation.kind === "regular" ||
                conversation.kind === "chat") && (
                <MoveToFolderContextSubmenu
                  currentFolderId={conversation.folder_id}
                  onPick={(folderId) => onMoveToFolder(conversation, folderId)}
                />
              )}
            {onManageConversations &&
              !isSubsession &&
              conversation.kind !== "chat" &&
              conversation.kind !== "loop" && (
                <>
                  <ContextMenuSeparator />
                  <ContextMenuItem
                    onSelect={() => onManageConversations(conversation)}
                  >
                    <ListChecks className="h-4 w-4" />
                    {tSidebar("folderHeaderMenu.manageConversations")}
                  </ContextMenuItem>
                </>
              )}
            {conversation.kind !== "loop" && (
              <>
                <ContextMenuSeparator />
                <ContextMenuItem
                  variant="destructive"
                  onSelect={() => setDeleteOpen(true)}
                >
                  <Trash2 className="h-4 w-4" />
                  {t("delete")}
                </ContextMenuItem>
              </>
            )}
          </ContextMenuContent>
        </ContextMenu>
        {/* Inert to the pointer. Radix keeps a hover card open for as long as a
            text selection exists anywhere in the document — its content mounts a
            `pointerup` listener that latches `hasSelectionRef` off
            `document.getSelection()`, and `handleClose` then refuses to close
            until the content unmounts, which it can't, because it won't close.
            With one card per sidebar row that deadlock strands bubbles: select a
            snippet anywhere in the app, click on a bubble, and it stays pinned
            while the next row opens another beside it. Making the bubble
            unpointable means every press lands outside it, so the dismissable
            layer tears it down before that listener can latch — and a bubble
            that only ever wants to vanish when the pointer moves away has
            nothing to interact with anyway. Trade-off: the primitive's
            `overflow-y-auto` can't be scrolled here, so on a very short window
            the tail of a tall bubble is clipped rather than reachable. */}
        <HoverCardContent className="pointer-events-none">
          <SidebarConversationHoverDetails conversation={conversation} />
        </HoverCardContent>
      </HoverCard>

      <Dialog open={renameOpen} onOpenChange={setRenameOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("renameConversation")}</DialogTitle>
          </DialogHeader>
          <Input
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            {...ime.props}
            onKeyDown={(e) => {
              if (ime.isComposing(e)) return
              if (e.key === "Enter") handleRenameConfirm()
            }}
            autoFocus
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenameOpen(false)}>
              {t("cancel")}
            </Button>
            <Button onClick={handleRenameConfirm}>{t("save")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("deleteConversationTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("deleteConversationDescription", {
                title:
                  formatConversationTitle(conversation.title) ||
                  t("untitledConversation"),
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={handleDeleteConfirm}>
              {t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {detailsOpen && (
        <SessionDetailsDialog
          open
          onOpenChange={setDetailsOpen}
          summary={conversation}
        />
      )}

      {shareOpen && shareId !== null && (
        <ShareSessionDialog
          open
          onOpenChange={setShareOpen}
          sessionId={shareId}
          title={
            formatConversationTitle(conversation.title) ||
            t("untitledConversation")
          }
        />
      )}

      {/* A sibling of the menu, mounted only while open: the menu unmounts
          its content on select, and one dormant dialog per sidebar row would
          be all cost. */}
      {newTagOpen && (
        <NewConversationTagDialog
          open
          onOpenChange={setNewTagOpen}
          conversationId={conversation.id}
          folderId={conversation.folder_id}
        />
      )}
    </>
  )
})

/** A sub-session run as an assistant shows the assistant's avatar where the
 *  agent icon goes: its current look from the store, or the generic assistant
 *  glyph for a row the store does not hold. */
function SubsessionAssistantAvatar({ id, name }: { id: number; name: string }) {
  const assistant = useAssistant(id)
  return (
    <AssistantAvatar
      avatar={assistant?.avatar ?? null}
      name={assistant?.name ?? name}
      size={14}
    />
  )
}
