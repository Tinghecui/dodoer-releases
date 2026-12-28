"use client"

import {
  shouldSeedConversation,
  useFolderTabsStore,
} from "@/stores/folder-tabs-store"
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react"
import {
  AlertCircle,
  Check,
  Copy,
  Download,
  FileCode,
  FileImage,
  FileText,
  Info,
  Loader2,
  Maximize2,
  Minimize2,
  Plus,
  RefreshCw,
  SquarePen,
  X,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  canExportConversationTab,
  exportStatusText,
  loadConversationExportDetail,
  loadUnsentMessages,
} from "@/lib/conversation-export-source"
import { isCanceledTaskConversationNow } from "@/stores/canceled-task-store"
import {
  extractPermissionToolCallId,
  useAcpActions,
  useAcpEvent,
} from "@/contexts/acp-connections-context"
import { ActivityLiveProvider } from "@/components/message/activity/activity-live-context"
import { TurnErrorRetryProvider } from "@/components/message/turn-error-part"
import { useAcpAgents } from "@/hooks/use-acp-agents"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  isStrandedTurn,
  STRANDED_TURN_GRACE_MS,
  type SentTurnWatch,
} from "@/components/conversations/stranded-turn"
import { turnStarted, type Turn } from "@/lib/telemetry"
import { FolderTabsEmptyState } from "@/components/conversations/folder-tabs-empty-state"
import { useTabActions, useTabStore } from "@/contexts/tab-context"
import {
  groupOfTab,
  useVisibleConversationTabs,
  useVisibleConversationLayout,
  shellGroupOfTab,
  isReparentUnmount,
  reparentedViewRuntimeConversationId,
  trackConversationView,
} from "@/stores/tab-store"
import { computeRects, leafIds } from "@/lib/tab-group-layout"
import { useTaskContext } from "@/contexts/task-context"
import { cn, copyTextToClipboard, randomUUID } from "@/lib/utils"
import { canControlConnection } from "@/lib/connection-control"
import { buildAskPrompt, buildQuotedMarkdown } from "@/lib/message-quote"
import {
  ASK_SELECTION_PARKED_EVENT,
  consumeAskSelectionPrompts,
  parkAskSelectionPrompt,
  type AskSelectionParkedDetail,
} from "@/lib/ask-selection-handoff"
import { useContinuePromptDrain } from "@/lib/cowork/continue-handoff"
import { startAgentHandoff } from "@/lib/agent-handoff"
import {
  useConnectionLifecycle,
  type SendFailedCallback,
} from "@/hooks/use-connection-lifecycle"
import {
  draftMessageQueueStorageKey,
  messageQueueStorageKey,
  useMessageQueue,
  conversationConfirmedEmpty,
  deliveredClientMessageIds,
  firstUserTurnText,
  type QueuedMessage,
} from "@/hooks/use-message-queue"
import { useTouchSelectionMenuGuard } from "@/hooks/use-touch-selection-menu-guard"
import type { QueueFailedHeadNotice } from "@/components/chat/message-queue-display"
import {
  MessageListView,
  type LiveRunsSource,
} from "@/components/message/message-list-view"
import {
  GoalControlProvider,
  type GoalControlValue,
} from "@/components/message/goal-control-context"
import { useAdvertisedGoalActions } from "@/hooks/use-goal-actions"
import { ConversationShell } from "@/components/chat/conversation-shell"
import {
  OwnSessionComments,
  SessionCommentsButton,
} from "@/components/cowork/session-comments"
import { LoopConversationView } from "@/components/loop/loop-conversation-view"
import { SessionConfigStaleBanner } from "@/components/chat/session-config-stale-banner"
import {
  InterruptedTurnBar,
  isInterruptedTurn,
} from "@/components/conversations/interrupted-turn-bar"
import { PiProjectTrustBanner } from "@/components/chat/pi-project-trust-banner"
import { FeedbackNotesDisplay } from "@/components/chat/feedback-notes-display"
import { DispatchNotices } from "@/components/chat/dispatch-notices"
import { FeedbackDialog } from "@/components/chat/feedback-dialog"
import { AgentDiagnosticsDialog } from "@/components/settings/agent-diagnostics-dialog"
import { useFeedbackEnabled } from "@/hooks/use-feedback-enabled"
import { useSessionFeedback } from "@/hooks/use-session-feedback"
import { AgentSelector } from "@/components/chat/agent-selector"
import { ChatInput } from "@/components/chat/chat-input"
import { WelcomeHero, WelcomeTip } from "@/components/chat/welcome-hero"
import { GettingStartedCard } from "@/components/cowork/getting-started-card"
import { RemoteCompatBanner } from "@/components/cowork/remote-compat-notice"
import { QuickActions } from "@/components/chat/quick-actions"
import {
  SkillSessionProvider,
  type SkillSessionControl,
} from "@/hooks/use-skill-quick-enable"
import type { ComposerInjectContent } from "@/components/chat/message-input"
import { TileScrollContainer } from "@/components/conversations/tile-scroll-container"
import { stableTabViewOrder } from "@/lib/tab-view-order"
import { GroupSplitHandle } from "@/components/conversations/group-split-handle"
import {
  OverlayHostHiddenProvider,
  useOverlayHostHidden,
} from "@/components/ui/overlay-host-hidden"
import { ScrollArea } from "@/components/ui/scroll-area"
import { TabDragGhost } from "@/components/tabs/tab-drag-ghost"
import { useAuxPanelContext } from "@/contexts/aux-panel-context"
import { useOptionalWorkbenchRoute } from "@/contexts/workbench-route-context"
import {
  useWorkspaceActions,
  useWorkspaceView,
} from "@/contexts/workspace-context"
import { useIsMobile } from "@/hooks/use-mobile"
import { ConversationCornerReserve } from "@/components/layout/conversation-corner-reserve"
import { GLASS_TOP_BAR_HEIGHT, GLASS_TOP_INSET_VAR } from "@/lib/window-chrome"
import {
  acpFork,
  acpStopAsyncTask,
  createChatConversation,
  createChatDir,
  createConversation,
  getFolder,
  getFolderConversation,
  listAllConversations,
  listMessageQueue,
  openSettingsWindow,
  updateConversationStatus,
} from "@/lib/api"
import { createConversationWorktreeWatchingSetup } from "@/lib/conversation-worktree-setup"
import { turnEndedSince, type TurnEndObserved } from "@/lib/turn-end-signal"
import {
  flushRetryDelayMs,
  isConnectionReady,
  notReadyRecovery,
  shouldQueueDirectSend,
  shouldRejectDuplicateCreate,
} from "@/lib/queue-flush"
import { TurnBusyError } from "@/lib/turn-busy"
import { forkFailureReason, forkFailureTitle } from "@/lib/fork-failure"
import { deliverQueuedSteer } from "@/lib/queued-steer"
import { isServerUnreachableError, toErrorMessage } from "@/lib/app-error"
import {
  commandErrorReason,
  isBranchNameTooLongError,
  MAX_BRANCH_NAME_BYTES,
} from "@/lib/cowork/worktree-start"
import { useCoworkText } from "@/lib/cowork/i18n"
import {
  AnsweredByOtherContext,
  ModelSwitchContext,
  useAnsweredByOther,
} from "@/lib/cowork/model-switch"
import { useCachedCoworkInfo } from "@/lib/cowork/info"
import { agentInstallFixAction, isPortalMode } from "@/lib/cowork/agent-install"
import { openAgentSignIn, signInViaPortal } from "@/lib/cowork/sign-in"
import { forwardAsPrompt } from "@/lib/cowork/forward-connect"
import {
  createSessionLostRetry,
  sessionLostNeedsNotice,
  sessionLostRetryRoute,
  settleEndedTurn,
} from "@/lib/cowork/session-lost-retry"
import { createUncertainSendWatch } from "@/lib/cowork/uncertain-send"
import { createRetryAfterReconnect } from "@/lib/cowork/retry-after-reconnect"
import {
  clearInFlightSend,
  failedTurnRequeueKind,
  inFlightSendToRestore,
  isLostConnectionLine,
  lostTurnRequeueKind,
  lostTurnRetryPlan,
  withRetryTurnImages,
  readFailedTurnSend,
  readInFlightSend,
  writeFailedTurnSend,
  writeInFlightSend,
  type FailedTurnSend,
} from "@/lib/cowork/failed-turn"
import { readStoredQueue } from "@/lib/cowork/message-queue-storage"
import {
  hasPriorTurns,
  restoreStatusAfterUndeliveredDelete,
  shouldClearUndeliveredMark,
  shouldMarkUndeliveredMessage,
  type UndeliveredMark,
  readUndeliveredMark,
  writeUndeliveredMark,
} from "@/lib/cowork/undelivered-first-message"
import {
  isConversationUnreadNow,
  markConversationSeen,
} from "@/stores/conversation-seen-store"
import {
  clearDraftCreateTicket,
  createOrAdoptDraftConversation,
  noteDraftCreateIntent,
  queuedDraftNeedsEarlyCreate,
  recoverDraftConversation,
  sessionIdForBoundDraft,
  startDraftCreateEarly,
  type DraftCreateDeps,
} from "@/lib/cowork/draft-early-create"
import { blockingPrompts } from "@/lib/blocking-prompts"
import { notify } from "@/lib/notify"
import {
  claimRuntimeSession,
  getConversationIdByExternalIdFromStore,
  getRuntimeSession,
  getTimelineTurns,
  releaseRuntimeSession,
  selectTimelineTurns,
  useConversationRuntimeActions,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"
import { useShallow } from "zustand/react/shallow"
import { useConversationDetail } from "@/hooks/use-conversation-detail"
import { useOutOfTurnContentNotice } from "@/hooks/use-out-of-turn-content-notice"
import {
  buildSteerPayload,
  draftRidesBlocks,
  extractUserImagesFromDraft,
  getPromptDraftDisplayText,
  promptDraftTitleSeed,
} from "@/lib/prompt-draft"
import {
  type AgentType,
  type ContentBlock,
  type ConversationStatus,
  type EventEnvelope,
  type MessageTurn,
  type PlanApprovalAnswer,
  type PromptDraft,
  type PromptInputBlock,
  type QuestionAnswer,
  type UserMessageBlock,
} from "@/lib/types"
import {
  lastUserPromptText,
  type SessionFailureAction,
} from "@/lib/session-failures"
import { userPromptHistory } from "@/lib/composer-history"
import { contentBlocksFromUserMessage } from "@/lib/user-message-blocks"
import { getAgentLabel } from "@/lib/custom-agents"
import { saveModePreference } from "@/lib/selector-prefs-storage"
import { useDebouncedValue } from "@/hooks/use-debounced-value"
import { useQueueConnectWatchdog } from "@/hooks/use-queue-connect-watchdog"
import { useOfflineSendAutoRetry } from "@/hooks/use-offline-send-auto-retry"
import {
  getWebConnectionServerSnapshot,
  getWebConnectionSnapshot,
  subscribeWebConnection,
} from "@/lib/transport/web-connection-store"
import { draftAgentSettled } from "@/lib/draft-auto-connect"
import {
  adoptLegacyNewConversationDraft,
  buildConversationDraftStorageKey,
  buildNewConversationDraftStorageKey,
  handOverNewConversationDraft,
} from "@/lib/message-input-draft"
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
import {
  exportAsHtml,
  exportAsImage,
  exportAsMarkdown,
  ExportTooLongError,
} from "@/lib/export-conversation"
import { useExportLabels } from "@/lib/use-export-labels"
import {
  projectRuntimeSessionDetails,
  resolveActiveSessionDetailsFromSnapshot,
} from "./active-session-details"
import { ConversationDetailHeader } from "./conversation-detail-header"
import { SessionDetailsDialog } from "./session-details-dialog"
import {
  notifyWorktreeCreated,
  notifyWorktreeSetupResult,
} from "./worktree-setup-toasts"
import { collectDraftTabIds, tabViewKind } from "./tab-view-gate"
import { switchTabToFork } from "./fork-tab-switch"

interface ConversationTabViewProps {
  tabId: string
  conversationId: number | null
  agentType: AgentType
  workingDir?: string
  isActive: boolean
  /** Drive the composer's flowing active-session border. True only for the
   *  active tab while several sessions are visible (tiled within a group
   *  and/or split across groups) — the places the flow serves as the "which
   *  session is active" cue. Distinct from `isActive`, which also governs
   *  auto-focus/connect and is true even for a lone session. */
  showActiveFlow: boolean
  reloadSignal: number
  /** The split group this view is rendered under. Used ONLY to tell a
   *  reparent (the tab moved to another group — remount, keep the connection)
   *  apart from a real teardown (pane switch / route change — disconnect). */
  groupId: string
  /** Whether this view is actually on screen: the active tab, or every member
   *  of a tiled group. A mounted-but-hidden tab keeps its runtime session
   *  alive, but it must NOT auto-fetch its own detail. Restoring a workspace
   *  with N open tabs used to issue N concurrent `get_folder_conversation`
   *  calls — each one a tail window of up to `TAIL_TURNS_DEFAULT` (120) turns,
   *  so tens of MB across a large tab set — before the user had looked at a
   *  single one of them. A hidden tab now fetches on the first frame it
   *  becomes visible, so the workspace opens fetching only the tabs on screen
   *  (one per split group, or every member of a tiled one) instead of all N.
   *  Only that first load waits: see the fetch gate in the view. */
  isVisible: boolean
}

function buildOptimisticUserTurnFromDraft(
  draft: PromptDraft,
  attachedResourcesFallback: string
): MessageTurn {
  // `draft.displayText` is the composer's full Markdown, which already renders
  // every inline file/resource badge as a `[label](uri)` link (see
  // `referenceToMarkdown`). Re-appending the resource blocks here would duplicate
  // each attached file in the optimistic bubble, so the display text is used
  // as-is — images are the only out-of-band content left to add as blocks.
  const text = getPromptDraftDisplayText(draft, attachedResourcesFallback)

  const blocks: ContentBlock[] = []
  for (const image of extractUserImagesFromDraft(draft)) {
    blocks.push({
      type: "image",
      data: image.data,
      mime_type: image.mime_type,
      uri: image.uri ?? null,
    })
  }
  blocks.push({ type: "text", text })

  return {
    id: `optimistic-${randomUUID()}`,
    role: "user",
    blocks,
    timestamp: new Date().toISOString(),
  }
}

/** Build a user `MessageTurn` from a broadcast `user_message` (event or
 *  snapshot `pending_user_message`). Used by cross-client VIEWERS to render the
 *  sender's prompt. The turn `id` is the broadcast `message_id` so the runtime
 *  reducer can dedup it idempotently. */
function buildUserTurnFromMessageBlocks(
  messageId: string,
  blocks: UserMessageBlock[]
): MessageTurn {
  return {
    id: messageId,
    role: "user",
    blocks: contentBlocksFromUserMessage(blocks),
    timestamp: new Date().toISOString(),
  }
}

// #650 第 2 次返工：新草稿建会话都经 createOrAdoptDraftConversation，
// 刷新前那次已经建好的行找回来用，不再建一个。
const DRAFT_CREATE_DEPS: DraftCreateDeps = {
  listAllConversations: (params) => listAllConversations(params),
  getFolder: (id) => getFolder(id),
  // #2762：建行时就建成「待复查」（回合结束后的状态，表示轮到用户），不再
  // 建成「进行中」再另发请求改；真发消息时后端再标回「进行中」。
  createConversation: (folder, agent, title, opts) =>
    createConversation(folder, agent, title, opts),
  createChatConversation: (agent, title, dir, opts) =>
    createChatConversation(agent, title, dir, opts),
  // 第 5 次返工：找回的行（老办法建成「进行中」的）消息发出去之前标成「待复查」。
  // 第 7 次返工：改状态会更新会话的时间，侧栏会把它当成「已完成，尚未查看」；
  // 这条会话还没开始，标完记成看过。
  markConversationNotRunning: async (id) => {
    await updateConversationStatus(id, "pending_review")
    markConversationSeen(id)
  },
  markConversationSeen: (id) => markConversationSeen(id),
}

/** #2450：首屏的输入框（`el` 包着它）这会儿拿着焦点没有。 */
// #3139：刷新后认回的那一轮不再计时（刷新前那个页面开过了）。
const RESTORED_TURN: Turn = { noteEvent: () => {}, end: () => {} }

function holdsFocus(el: HTMLElement | null): boolean {
  return (
    el != null &&
    typeof document !== "undefined" &&
    el.contains(document.activeElement)
  )
}

function buildVirtualConversationId(seed: string): number {
  let hash = 0
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0
  }
  const normalized = Math.abs(hash) + 1
  return -normalized
}

const ConversationTabView = memo(function ConversationTabView({
  tabId,
  conversationId,
  agentType,
  workingDir,
  isActive,
  showActiveFlow,
  reloadSignal,
  groupId,
  isVisible,
}: ConversationTabViewProps) {
  const t = useTranslations("Folder.conversation")
  // Composer-namespace copy for the queue row's click-to-insert outcomes
  // (same keys the composer's own mid-turn send reports).
  const tCmp = useTranslations("Folder.chat.messageInput")
  const tWelcome = useTranslations("Folder.chat.welcomeInputPanel")
  const tQueue = useTranslations("Folder.chat.messageQueue")
  const tAgentSelector = useTranslations("Folder.chat.agentSelector")
  const coworkT = useCoworkText()
  const coworkInfo = useCachedCoworkInfo()
  const tDiag = useTranslations("DiagnosticsSettings")
  const sharedT = useTranslations("Folder.chat.shared")
  const tMessageList = useTranslations("Folder.chat.messageList")
  const tAsyncTasks = useTranslations("Folder.chat.asyncTasks")
  const tAcp = useTranslations("Folder.chat.acpConnections")
  const tBranch = useTranslations("Folder.branchDropdown")
  const refreshConversations = useAppWorkspaceStore(
    (s) => s.refreshConversations
  )
  const upsertFolder = useAppWorkspaceStore((s) => s.upsertFolder)
  const setBranch = useAppWorkspaceStore((s) => s.setBranch)
  const updateConversationLocal = useAppWorkspaceStore(
    (s) => s.updateConversationLocal
  )
  // Subscribe to ONLY this tab's own row (identified by `tabId`), not the whole
  // `tabs` array — so a sibling tab changing, or a tab-switch (isActive rides in
  // as a prop), never re-renders this keep-alive panel. `find` returns the same
  // object reference across derives until this tab itself changes.
  const ownTab = useTabStore(
    (s) => s.tabs.find((tab) => tab.id === tabId) ?? null
  )
  // Resolve this panel's folder from ITS OWN tab, not the global active folder.
  // A keep-alive panel for a background tab must NOT re-render when the active
  // tab switches to a different folder. For the active tab this equals the old
  // `activeFolderId` (which is itself derived from the active tab's folderId via
  // `syncActiveFolderId`); it also avoids the brief post-switch window where the
  // global `activeFolderId` still lags on the previous tab's folder (same
  // rationale as the per-tab `workingDir` used for the connection below).
  const ownFolderId = ownTab?.folderId ?? null
  const folder = useAppWorkspaceStore((s) =>
    ownFolderId != null
      ? (s.allFolders.find((f) => f.id === ownFolderId) ?? null)
      : null
  )
  const folderId = ownFolderId ?? 0
  const {
    bindConversationTab,
    setChatDraftWorkingDir,
    setTabRuntimeConversationId,
    pinTab,
    openNewConversationTab,
    closeTab,
    confirmDraftAgent,
    setDraftAgentFromFallback,
  } = useTabActions()
  const {
    appendOptimisticTurn,
    removeOptimisticTurn,
    discardTurn,
    appendViewerUserTurn,
    completeTurn,
    refetchDetail,
    syncTurnMetadata,
    setAcpLoadError,
    setDbConversationId,
    setExternalId,
    setLiveMessage,
    setPendingCleanup,
    setSyncState,
  } = useConversationRuntimeActions()
  const acpActions = useAcpActions()
  // Cowork 加的：真的显示在屏幕上（选中的或平铺出来的，而且没被整页或放大的文件
  // 盖住）。保活只给看着的和刚看过的续命。
  const hostHidden = useOverlayHostHidden()
  const isOnScreen = isVisible && !hostHidden
  const { registerOnScreenKey } = acpActions
  useEffect(() => {
    if (!isOnScreen) return
    return registerOnScreenKey(tabId)
  }, [isOnScreen, tabId, registerOnScreenKey])

  // Stable runtime session key — set once at mount, never changes.
  // For new conversations this is a virtual (negative) ID; for existing
  // conversations opened from the sidebar it equals the real DB ID. A view
  // remounted by a reparent carries on with its predecessor's key, which for a
  // tab that started as a draft is still the virtual one (see
  // `reparentedViewRuntimeConversationId`).
  const [effectiveConversationId] = useState(
    () =>
      reparentedViewRuntimeConversationId(useTabStore.getState(), tabId) ??
      conversationId ??
      buildVirtualConversationId(`draft-${tabId}`)
  )
  useEffect(
    () => trackConversationView(tabId, groupId, effectiveConversationId),
    [tabId, groupId, effectiveConversationId]
  )
  const [createdConversationId, setCreatedConversationId] = useState<
    number | null
  >(null)
  const dbConversationId = conversationId ?? createdConversationId
  const [draftAgentType, setDraftAgentType] = useState<AgentType>(agentType)
  const selectedAgent = conversationId != null ? agentType : draftAgentType
  // The mode picked in this tab, applied to the agent on the next send:
  // `handleModeChange` updates only React state and localStorage, not the
  // agent — the agent gets synced inside `handleSend` by diffing `modeId`
  // against `modes.current_mode_id`. `null` (no pick) resolves the displayed
  // mode through `conn.modes.current_mode_id` and never triggers a `setMode`.
  // Cowork fork: it starts as `null`. Upstream seeded it with this browser's
  // last mode for the agent type, which showed — and on the next send applied —
  // another conversation's mode; the backend now applies the conversation's
  // own (or, for a new one, the default) on connect (`session_prefs`).
  const [modeId, setModeId] = useState<string | null>(null)
  const [sendSignal, setSendSignal] = useState(0)
  const [agentsLoaded, setAgentsLoaded] = useState(false)
  const [usableAgentCount, setUsableAgentCount] = useState(0)
  const [composerDiagnosticsOpen, setComposerDiagnosticsOpen] = useState(false)
  const [agentConnectError, setAgentConnectError] = useState<string | null>(
    null
  )
  const [hasSentMessage, setHasSentMessage] = useState(false)
  // #2450：首屏的输入框拿着焦点时离开首屏（发出第一条、会话建好），会话里
  // 的输入框挂上时接过焦点——用户回车后还在接着打字。
  const welcomeComposerRef = useRef<HTMLDivElement | null>(null)
  const [composerFocusHandoff, setComposerFocusHandoff] = useState(false)
  // One inbox for everything pushed into this tab's composer from outside it:
  // welcome-page quick actions (replace) and quoted transcript selections
  // (append). Exactly one composer is mounted at a time — the welcome one or the
  // docked one — so a single slot can serve both.
  const [composerInject, setComposerInject] =
    useState<ComposerInjectContent | null>(null)

  const hasPersistedConversation = dbConversationId != null

  // A folderless chat draft before its first send (chat tab, not yet persisted).
  // Used to trigger the eager scratch-dir prepare below, which gives the draft a
  // real workingDir so the ACP connection can spawn BEFORE the first send — the
  // composer is gated on `connected` like any normal conversation (no offline
  // compose). Once bound it has a persisted row + workingDir and this is false.
  const isChatDraft = useMemo(
    () => ownTab?.isChat === true && !hasPersistedConversation,
    [ownTab, hasPersistedConversation]
  )

  // Expose the runtime session key to the tab so the aux panel (Diff sidebar)
  // can look up live turns even before the DB conversation is created.
  useEffect(() => {
    if (effectiveConversationId !== conversationId) {
      setTabRuntimeConversationId(tabId, effectiveConversationId)
    }
  }, [
    tabId,
    effectiveConversationId,
    conversationId,
    setTabRuntimeConversationId,
  ])

  // Clear pendingCleanup when tab is (re)opened, and take the session back from
  // a release the view just before this one scheduled on it.
  useEffect(() => {
    claimRuntimeSession(effectiveConversationId)
    setPendingCleanup(effectiveConversationId, false)
  }, [effectiveConversationId, setPendingCleanup])

  const latestReloadSignal = useRef(reloadSignal)
  const pendingReloadState = useRef<{
    signal: number
    sawLoading: boolean
  } | null>(null)
  const dbConvIdRef = useRef<number | null>(conversationId)
  const mountedRef = useRef(true)
  const selectedAgentRef = useRef(selectedAgent)
  const createConversationPendingRef = useRef(false)
  // Single-flight for the draft's "start in a new worktree" step of the first
  // send (see handleSend). Held until the retarget that moves the draft into
  // the worktree lands — that is what drops `pendingWorktree` — because until
  // then the OLD working directory still reads as connected, and a queue
  // flush in that window must not create a second worktree.
  const worktreeCreatePendingRef = useRef(false)
  const pendingWorktree = ownTab?.pendingWorktree
  useEffect(() => {
    if (!pendingWorktree) worktreeCreatePendingRef.current = false
  }, [pendingWorktree])
  // Single-flight guard for the eager scratch-dir prepare (on chat-mode select).
  const prepareChatDirPendingRef = useRef(false)
  const sessionIdRef = useRef<string | null>(null)
  const syncCancelRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    dbConvIdRef.current = dbConversationId
    // Bind the DB row id onto the runtime session when the two ids diverge
    // (draft-started tab: virtual runtime key, row created on first send).
    // `refetchDetail` on the runtime key fetches with this binding — without
    // it, a settle-driven refetch (background task finished) asks the backend
    // for the virtual id and silently fails, leaving stale live turns on
    // screen forever.
    if (
      dbConversationId != null &&
      dbConversationId !== effectiveConversationId
    ) {
      setDbConversationId(effectiveConversationId, dbConversationId)
    }
  }, [dbConversationId, effectiveConversationId, setDbConversationId])

  useEffect(() => {
    selectedAgentRef.current = selectedAgent
  }, [selectedAgent])

  // Eagerly create the chat-mode scratch dir the moment this becomes an unbound
  // chat draft, so the ACP connection can spawn at a real cwd BEFORE the first
  // send — picking "no-folder mode" no longer leaves the agent unconnected.
  // Filesystem-only (writes no DB rows), so the lazy-conversation invariant
  // holds; the first send reuses this dir via createChatConversation(existingDir),
  // keeping the connection's cwd put across the bind. Single-flight and
  // self-disarming: once workingDir lands the guard flips false. openChatModeTab
  // clears workingDir on re-entry, so a fresh dir is prepared each time.
  useEffect(() => {
    if (!isActive || !isChatDraft || workingDir) return
    if (prepareChatDirPendingRef.current) return
    prepareChatDirPendingRef.current = true
    void (async () => {
      try {
        const res = await createChatDir()
        if (mountedRef.current) {
          setChatDraftWorkingDir(tabId, res.path)
        }
      } catch (e) {
        // The composer is gated on a live connection (no offline compose), and
        // the connection needs this scratch dir. If the mkdir fails the draft
        // would otherwise sit with a permanently disabled composer and no
        // explanation — surface it on the welcome screen's error banner so the
        // user can re-enter chat mode to retry.
        console.error("[ConversationTabView] prepare chat dir:", e)
        if (mountedRef.current) {
          setAgentConnectError(tWelcome("prepareSessionFailed"))
        }
      } finally {
        prepareChatDirPendingRef.current = false
      }
    })()
  }, [
    isActive,
    isChatDraft,
    workingDir,
    tabId,
    setChatDraftWorkingDir,
    tWelcome,
  ])

  // Sync the agentType prop into draftAgentType for draft tabs. The prop
  // changes when openNewConversationTab re-points an existing draft at a
  // different folder's default agent (or when any other external mutation
  // updates tab.agentType). Without this mirror, the local draftAgentType
  // would stay frozen at its mount value and the UI/connection would not
  // follow. Persisted conversations read agentType directly from the prop
  // via selectedAgent, so they are unaffected.
  useEffect(() => {
    if (conversationId != null) return
    if (agentType === selectedAgentRef.current) return
    setDraftAgentType(agentType)
    setModeId(null)
    setAgentConnectError(null)
  }, [agentType, conversationId])

  // Gate the auto-fetch on VISIBILITY, not on mount. Every open tab stays
  // mounted (that is what keeps a background session's stream and scroll state
  // alive), so an ungated hook here would fire one detail fetch per open tab
  // the moment the workspace restores — the N-concurrent-requests /
  // tens-of-MB first paint described on `isVisible`. A hidden tab's effect
  // re-runs when `isVisible` flips true (tab switch, group selection, tiling),
  // which is also the moment its detail is first needed; until then the panel
  // renders an empty transcript behind `invisible`, costing nothing. The
  // render that first shows it already reports `detailLoading` (the hook
  // counts a fetch it is about to start as loading) — that is what keeps
  // `awaitingHistoricalSessionId` below closed on that render. `isActive` is in
  // the gate as well, so that holds without leaning on the tab store always
  // keeping the active tab its group's selected one.
  //
  // Only the FIRST load waits. Once this view has held a detail it fetches the
  // way every view did before the gate, on screen or not. A hidden view can
  // lose its session (closing the sub-agent viewer drops the session it shares
  // with an open tab), and if the tab holds a live connection, the next
  // streamed batch recreates that session with live data and no detail, which
  // `fetchDetail` then never fills in: the tab came back without its history.
  // Refetching straight away, as before, normally starts ahead of that batch.
  // Latched on a held detail rather than on having been shown, so a view
  // remounted while hidden onto a session that is already loaded (a move to
  // another group) keeps it loaded too.
  const [heldDetail, setHeldDetail] = useState(false)
  const {
    detail,
    loading: detailLoading,
    error: detailError,
    acpLoadError,
  } = useConversationDetail(effectiveConversationId, {
    enabled: isVisible || isActive || heldDetail,
  })
  if (detail != null && !heldDetail) setHeldDetail(true)

  const hasMessages = useConversationRuntimeStore((s) => {
    const session = s.byConversationId.get(effectiveConversationId)
    return Boolean(
      session &&
      ((session.detail?.turns_total ?? session.detail?.turns.length ?? 0) > 0 ||
        session.localTurns.length > 0 ||
        session.optimisticTurns.length > 0 ||
        session.backgroundTurns.length > 0 ||
        session.liveMessage)
    )
  })

  // Subscribe to only the fields this panel actually reads from its runtime
  // session — NOT the whole session object. The live-message sink rewrites the
  // session object on every streaming batch (~60/s, via SET_LIVE_MESSAGE); a
  // whole-object selector here would re-render this keep-alive panel (and the
  // composer subtree it wraps) on every streaming token, even though neither of
  // these two fields changes mid-stream. `useShallow` keeps the returned slice
  // reference-stable across batches, so the panel re-renders only when one of
  // them actually changes. (message-list-view subscribes to the session's
  // liveMessage separately to render the live stream; the context indicator
  // reads its own session stats from the runtime store directly.)
  const { externalId: runtimeExternalId, syncState: runtimeSyncState } =
    useConversationRuntimeStore(
      useShallow((s) => {
        const session = s.byConversationId.get(effectiveConversationId)
        return {
          externalId: session?.externalId ?? null,
          syncState: session?.syncState ?? "idle",
        }
      })
    )

  // Session id passed to acp_connect. `runtimeExternalId` is the single
  // resolution point, NOT a fallback behind `detail`: it is fed by BOTH
  // sources — the effect below writes `detail.summary.external_id` into it
  // whenever the DB value changes, and the `connSessionId` effect writes the
  // live session id — so it is always the more recently established of the
  // two. `detail` remains as the fallback for the first render after a cold
  // open, before that effect has run.
  //
  // Ordering it the other way round silently un-forked a conversation. A fork
  // re-points THIS row at S2 and inserts a sibling row holding S1; the panel
  // learns S2 immediately (`setExternalId` from the fork response) but
  // `detail` still holds S1 until its refetch lands. With `detail` winning,
  // the next reconnect asked for S1 — which the new sibling row now owns — so
  // the tab re-homed onto the sibling and the user was looking at the pre-fork
  // history again, `[Fork]` row abandoned. Forking from there forked S1 a
  // second time, which is exactly the chain the conversation table records:
  // each row created at one fork's timestamp, then itself forked at the next.
  // Because the tab landed on a session it had not established, the composer's
  // selectors came back as the agent's defaults too — the reported "model
  // changed after forking".
  //
  // The `detail` fallback still matters for tabs that started as a new
  // conversation: their `effectiveConversationId` is locked to a virtual
  // negative id (line 186's useState initializer runs once),
  // useConversationDetail skips fetching for virtual ids, and `detail` stays
  // null forever — there, `runtimeExternalId` is the ONLY source, and without
  // it every reconnect passes sessionId=undefined → backend takes session/new
  // → DB.external_id is overwritten on the next prompt → original sid
  // orphaned, agent loses prior context.
  const externalId =
    runtimeExternalId ?? detail?.summary.external_id ?? undefined
  // For persisted conversations opened from the sidebar, wait until the
  // session's external_id has been resolved before auto-connecting.
  // Otherwise the auto-connect effect fires with sessionId=undefined and
  // the backend falls back to session/new, orphaning the historical
  // context. cline doesn't support session resume, so it connects
  // immediately regardless.
  //
  // `detailLoading` must already be true on the render a tab turns active,
  // since the auto-connect effect reads this gate from that very render: a
  // restored tab that was hidden has a runtime session but no detail, and its
  // fetch starts only in that render's effects. `useConversationDetail`
  // reports the fetch it is about to start as loading for exactly this.
  const awaitingHistoricalSessionId =
    hasPersistedConversation && selectedAgent !== "cline" && detailLoading
  // Install status of the currently selected agent. An agent can be enabled and
  // platform-available yet have no CLI/SDK installed; selecting one can never
  // connect. Rather than firing a doomed (and racy) auto-connect whose only
  // outcome is a transient "not installed" toast, we skip the connect and
  // surface a persistent install prompt instead (see composerBlockedMessage).
  const { agents: acpAgents } = useAcpAgents()
  const selectedAgentNotInstalled = useMemo(() => {
    const info = acpAgents.find((a) => a.agent_type === selectedAgent)
    return (
      info != null && info.enabled && info.available && !info.installed_version
    )
  }, [acpAgents, selectedAgent])
  // Claude Code / Codex install a separate ACP adapter package rather than the
  // vendor CLI, so the generic "not installed" banner reads as wrong to anyone
  // who has `claude`/`codex` in their terminal. Name the adapter instead.
  const selectedAgentIsAcpAdapter = useMemo(
    () =>
      acpAgents.find((a) => a.agent_type === selectedAgent)?.is_acp_adapter ===
      true,
    [acpAgents, selectedAgent]
  )
  const connectAgent = useDebouncedValue(
    selectedAgent,
    AGENT_SWITCH_DEBOUNCE_MS
  )
  // Cowork fork（AI QA #436）：草稿要等智能体定下来（纠正跑完、防抖跟上）才连，
  // 不然冷启动猜的 Codex 会先连出去，新员工首屏弹「Codex 无法建立会话」。
  const draftAgentReady = draftAgentSettled({
    provisional: ownTab?.agentTypeProvisional,
    tabAgent: agentType,
    selectedAgent,
    connectAgent,
  })
  const canAutoConnect =
    (hasPersistedConversation ||
      (agentsLoaded && usableAgentCount > 0 && draftAgentReady)) &&
    !awaitingHistoricalSessionId &&
    // Skip the doomed auto-connect for a not-installed agent ONLY in the draft
    // surfaces, where the persistent install banner explains it instead. A
    // persisted conversation keeps its existing connect-and-surface-the-error
    // behavior (its agent can't be swapped from the picker anyway).
    !(selectedAgentNotInstalled && !hasPersistedConversation) &&
    !(hasPersistedConversation && detailError) &&
    !(hasPersistedConversation && acpLoadError)
  // Draft composer text is keyed PER TAB while unbound: each split group has its
  // own draft, and a single shared key made them overwrite each other. The key
  // survives restarts with the tab id (persisted in the group blob).
  const draftStorageKey = useMemo(() => {
    if (dbConversationId != null) {
      return buildConversationDraftStorageKey(dbConversationId)
    }
    return buildNewConversationDraftStorageKey(tabId)
  }, [dbConversationId, tabId])
  // One-shot handover of the pre-per-tab shared draft, so an in-flight draft
  // isn't stranded by the upgrade (no-ops for every later draft tab).
  useEffect(() => {
    if (dbConversationId != null) return
    adoptLegacyNewConversationDraft(draftStorageKey)
  }, [dbConversationId, draftStorageKey])
  // Use the per-tab workingDir (derived from the tab's own folderId by the
  // parent) rather than the active folder's path — otherwise switching tabs
  // briefly exposes the previous folder's path to the ACP auto-connect
  // effect, and the connection sticks with the wrong cwd.
  const workingDirForConnection = workingDir ?? folder?.path
  // #650 第 11 次返工：挂载时找回会话那一步做完时连接所在的目录（那一步的
  // 闭包是挂载时的），见 sessionIdForBoundDraft。
  const workingDirForConnectionRef = useRef(workingDirForConnection)
  workingDirForConnectionRef.current = workingDirForConnection

  const {
    conn,
    modeLoading,
    configOptionsLoading,
    selectorsLoading,
    autoConnectError,
    handleFocus,
    reconnectInBackground,
    retargetConnection,
    forceReconnect,
    handleSend: lifecycleSend,
    handleSetConfigOption: lifecycleSetConfigOption,
    handleCancel,
    handleRespondPermission,
  } = useConnectionLifecycle({
    contextKey: tabId,
    // jenny fork: the agent picker stays clickable while an agent connects;
    // a short debounce keeps rapid clicks from spawning a process per click.
    agentType: connectAgent,
    isActive: isActive && canAutoConnect,
    isOnScreen,
    workingDir: workingDirForConnection,
    sessionId:
      dbConversationId != null && selectedAgent !== "cline"
        ? externalId
        : undefined,
    // Drives cross-client viewer discovery: when another client is already
    // live on this conversation, attach to its connection instead of spawning.
    conversationId: dbConversationId ?? undefined,
    // The auto-connect gate above is a WAIT, not an idle state: report it so the
    // composer and the status bar can show the conversation is opening instead
    // of an empty, connection-less composer. Scoped to the active tab — the
    // status bar is global.
    preparing: isActive && awaitingHistoricalSessionId,
    // A cross-group move / unsplit reparents this view (React remounts it)
    // while the tab stays open — that unmount must not tear the connection
    // down. See `isReparentUnmount` for why "still open" alone is too broad.
    isTransientUnmount: useCallback(
      () => isReparentUnmount(useTabStore.getState(), tabId, groupId),
      [tabId, groupId]
    ),
  })
  const { status: connStatus, sessionId: connSessionId } = conn
  // Cowork fork: the queue outlives a reload of the page (#159), keyed by the
  // saved conversation; a draft's queue is kept once the draft is saved.
  // #650：还没有会话号的草稿按标签存（草稿标签刷新后还在），会话建好后
  // 换成按会话号存，标签那份由 useMessageQueue 清掉。
  // 第 8 次返工：标签绑上会话、排队区还没挪到会话号下就刷新的，刷新回来
  // 第一次读回时把标签那份也读进来（alsoReadKey）。
  const messageQueue = useMessageQueue(
    dbConversationId != null
      ? messageQueueStorageKey(dbConversationId)
      : draftMessageQueueStorageKey(tabId),
    {
      alsoReadKey: draftMessageQueueStorageKey(tabId),
      // #2745：已保存的会话排队区放在服务端，由服务端发
      serverConversationId: dbConversationId,
      // 读回来不确定送没送到的，等下面拿会话详情比对过再交给服务端
      checksDelivered: true,
      // 切到别的会话就不算还在改这里的排队消息
      isActive,
    }
  )
  const {
    queue: msgQueue,
    enqueue: mqEnqueue,
    requeueFront: mqRequeueFront,
    requeueFailed: mqRequeueFailed,
    failHead: mqFailHead,
    retry: mqRetry,
    retryAll: mqRetryAll,
    getQueueLength: mqGetQueueLength,
    moveStorageTo: moveQueueStorageTo,
    dequeue: mqDequeue,
    settle: mqSettle,
    hold: mqHold,
    stampInFlight: mqStampInFlight,
    dropDelivered: mqDropDelivered,
    remove: mqRemove,
    removeIfUnchanged: mqRemoveIfUnchanged,
    reorder: mqReorder,
    moveToFront: mqMoveToFront,
    updateItem: mqUpdateItem,
    editingItemId: mqEditingItemId,
    startEditing: mqStartEditing,
    cancelEditing: mqCancelEditing,
    setSendTimeMode: mqSetSendTimeMode,
  } = messageQueue
  // #970：发出去以后、后端回话之前退出再打开，这条读回成「发送失败」。
  // 后端把发送带的 clientMessageId 当成用户消息的 id，放进会话快照
  // （pendingUserMessage）和进行中那轮的用户轮次上；看到同一个 id，就是
  // 已经送到了，读回的那条拿掉，免得用户点重试再发一遍。对不上的照旧留着。
  const pendingUserMessageId = conn.pendingUserMessage?.messageId ?? null
  const deliveredUserTurnIds = useMemo(
    () => deliveredClientMessageIds(pendingUserMessageId, detail?.turns),
    [pendingUserMessageId, detail?.turns]
  )
  // #970 返工：重开前这一轮已经回完的，上面的 id 都对不上；新会话的第一条
  // 再拿从头加载的历史里第一条用户消息的文字认一次（见 dropDelivered）。
  // 智能体还在回（快照里有进行中的用户消息）时不按文字认，只按 id。
  const deliveredFirstUserText = useMemo(
    () =>
      firstUserTurnText(
        detail?.turns,
        detail?.turns_offset,
        pendingUserMessageId
      ),
    [detail?.turns, detail?.turns_offset, pendingUserMessageId]
  )
  // #2745：详情读到了，这次比对才算数（没认出送到的才以失败交给服务端）
  const deliveryCheckReady = detail != null
  // #2823：会话确定一条消息都没收到（没有用户轮次、没有进行中的消息），退出前
  // 正在发的新会话第一条就是确定没发出去，放回去照常发
  const deliveryConfirmedEmpty = conversationConfirmedEmpty(
    detail,
    pendingUserMessageId
  )
  useEffect(() => {
    mqDropDelivered(
      deliveredUserTurnIds,
      deliveredFirstUserText,
      deliveryCheckReady,
      deliveryConfirmedEmpty
    )
  }, [
    msgQueue,
    deliveredUserTurnIds,
    deliveredFirstUserText,
    deliveryCheckReady,
    deliveryConfirmedEmpty,
    mqDropDelivered,
  ])
  const connStatusRef = useRef(connStatus)
  useEffect(() => {
    connStatusRef.current = connStatus
  }, [connStatus])
  const isViewerRef = useRef(conn.isViewer)
  useEffect(() => {
    isViewerRef.current = conn.isViewer
  }, [conn.isViewer])
  // The tab's connection is keyed by a stable tabId, but agent switching is
  // async — and for a not-installed target, connect()'s preflight throws BEFORE
  // it tears down the old connection. So `conn` can still describe the PREVIOUS
  // agent while `selectedAgent` has already advanced. When that's the case we
  // must NOT surface the previous agent's selectors / ready-state as the
  // selected one's: doing so showed the old agent's model + config list and
  // (worse) let a send reach the wrong agent. Reconcile everything the composer
  // reads against `selectedAgent`, falling back to that agent's own cached
  // selectors (empty until it connects).
  const connIsForOtherAgent =
    conn.agentType != null && conn.agentType !== selectedAgent
  // Cowork fork: with no live connection for the selected agent yet (switch in
  // flight, or the very first connect after an app start) there is nothing
  // this session's agent has reported, so the composer shows its loading
  // placeholder. The per-agent-type cache upstream showed here holds another
  // conversation's values: switching A to Fable made B read Fable.
  const showNoSelectors = connIsForOtherAgent || conn.agentType == null
  const effectiveModes = showNoSelectors ? null : conn.modes
  const effectiveConfigOptions = showNoSelectors ? null : conn.configOptions
  // The live connection is ready for THIS tab only when it's connected AND its
  // cwd matches the tab's intended working dir. A just-retargeted chat draft (or
  // any mid-reconnect) can briefly read a stale "connected" for the PREVIOUS cwd;
  // sending then would deliver the prompt to the wrong agent/workspace. Every
  // direct send gates on this (handleSend), mirroring the flush effect's guard.
  // No-op for normal conversations, whose connected cwd always equals intended.
  // A connection still bound to a different agent is never "ready" for the
  // selected one — it would otherwise let a send reach the previous agent.
  const connectionReady = isConnectionReady(
    connStatus,
    conn.connectedWorkingDir,
    workingDirForConnection,
    conn.agentType,
    selectedAgent
  )
  // Read by the queue auto-flush's deferred timer, which must not act on a
  // readiness reading captured a tick ago.
  const connectionReadyRef = useRef(connectionReady)
  useEffect(() => {
    connectionReadyRef.current = connectionReady
  }, [connectionReady])
  // Present "connecting" to the composer while connected-but-not-ready, so it
  // disables its send affordance instead of inviting a submit handleSend rejects.
  // While the live connection still belongs to a different agent, present the
  // selected agent's real state: "disconnected" when it isn't installed (the
  // install banner explains why), otherwise "connecting" (the switch is in
  // flight). Only ever differs from connStatus during those transient windows.
  const composerConnStatus = connIsForOtherAgent
    ? selectedAgentNotInstalled
      ? "disconnected"
      : "connecting"
    : connStatus === "connected" && !connectionReady
      ? "connecting"
      : connStatus
  // A pick must never reach a connection that still belongs to the previous
  // agent. (Cowork fork: none can be made before the selected agent has a live
  // connection — the composer shows no selectors until then.)
  const handleSetConfigOption = useCallback(
    (configId: string, valueId: string) => {
      if (conn.agentType === selectedAgent) {
        lifecycleSetConfigOption(configId, valueId)
      }
    },
    [conn.agentType, selectedAgent, lifecycleSetConfigOption]
  )
  const connectionModes = useMemo(
    () => effectiveModes?.available_modes ?? [],
    [effectiveModes]
  )
  const connectionConfigOptions = useMemo(
    () => effectiveConfigOptions ?? [],
    [effectiveConfigOptions]
  )
  // `null` until this tab's agent has advertised (no connection, one still
  // coming up, or one still bound to another agent), never `[]`, which is an
  // answer: the agent offers no commands. The composers read the two alike;
  // the transcript tells them apart, badging from what this agent last
  // advertised in this folder while the list is unknown.
  const connectionCommands = connIsForOtherAgent ? null : conn.availableCommands
  const selectedModeId = useMemo(() => {
    if (connectionModes.length === 0) return null
    if (modeId && connectionModes.some((mode) => mode.id === modeId)) {
      return modeId
    }
    return effectiveModes?.current_mode_id ?? connectionModes[0]?.id ?? null
  }, [effectiveModes, connectionModes, modeId])
  // Read by the queue auto-flush for items that were queued before this tab knew
  // its modes (it runs from a timer, so it must not close over a stale value).
  const selectedModeIdRef = useRef(selectedModeId)
  useEffect(() => {
    selectedModeIdRef.current = selectedModeId
  }, [selectedModeId])

  // The single blocking message shown in the composer's inline banner (clicking
  // it opens Agent Settings). The not-installed prompt takes priority: it's the
  // actionable one and, unlike the connect-time toast, it's deterministic — it
  // appears the moment a not-installed agent is selected, independent of whether
  // a (deduped/superseded) connect attempt ever reached the preflight.
  //
  // #2985：门户模式下智能体是管理员全机装的，红条不说「去设置里装」，说找管理员，
  // 点了复制说明（见 `agentFixAction`）。
  const composerBlockedMessage = selectedAgentNotInstalled
    ? isPortalMode(coworkInfo)
      ? coworkT("agentNotInstalledPortal", {
          agent: getAgentLabel(selectedAgent),
        })
      : tWelcome(
          selectedAgentIsAcpAdapter
            ? "agentAdapterNotInstalled"
            : "agentNotInstalled",
          { agent: getAgentLabel(selectedAgent) }
        )
    : (autoConnectError ?? agentConnectError)

  // Cowork fork: "no usable agent" as a settled fact rather than a wait.
  // Nothing the queue's auto-flush is waiting for will happen by itself, so a
  // message left waiting on it would wait forever (it is flagged failed
  // instead, see the effect next to the auto-flush):
  //   * a draft with no enabled agent at all, or whose picked agent is not
  //     installed — `canAutoConnect` skips the connect for both;
  //   * a connection in the error state, or a connect that failed and left no
  //     live connection behind (`autoConnectError` is what it failed with).
  // Deliberately NOT: `connecting` (the agent is coming up — the wait the
  // queue exists for), `prompting`, a merely dropped or not-yet-attempted
  // connection with no failure on record (a send reconnects those), and a
  // draft whose agent list is still loading.
  const connectFailed =
    connStatus === "error" ||
    ((connStatus == null || connStatus === "disconnected") &&
      autoConnectError != null)
  const agentUnavailable: "not_installed" | "connect_failed" | null =
    !hasPersistedConversation &&
    (selectedAgentNotInstalled || (agentsLoaded && usableAgentCount === 0))
      ? "not_installed"
      : connectFailed
        ? selectedAgentNotInstalled
          ? "not_installed"
          : "connect_failed"
        : null
  const agentUnavailableReason =
    agentUnavailable == null
      ? null
      : tQueue(
          agentUnavailable === "not_installed"
            ? "agentNotInstalledHint"
            : "agentConnectFailedHint",
          { agent: getAgentLabel(selectedAgent) }
        )

  useEffect(() => {
    if (connSessionId) {
      sessionIdRef.current = connSessionId
    }
  }, [connSessionId])

  // Mirror the connection's load failure (set on `session_load_failed` from
  // the agent) onto the per-conversation runtime session so the detail UI
  // can surface it next to detail-load errors. Cleared automatically when
  // the connection's loadError clears (e.g. via Reload).
  const connLoadError = conn.loadError
  useEffect(() => {
    setAcpLoadError(effectiveConversationId, connLoadError ?? null)
  }, [connLoadError, effectiveConversationId, setAcpLoadError])

  // Promote the completed turn on the prompting→idle edge. (There is no longer
  // an ordering constraint against a setLiveMessage cleanup: the liveMessage
  // sink writes the runtime store from the connection dispatch, not a React
  // effect — see registerLiveMessageSink.)
  // Cowork fork: whether the turn in flight was refused for credentials
  // (`turn_failed_auth_required`), so the failed message can point at where
  // the agent signs in. The failure line in the transcript carries no code;
  // the error event does, and it lands inside the turn — set there (see the
  // `useAcpEvent` below), read and cleared when the turn ends.
  const turnAuthFailedRef = useRef(false)
  // Cowork 加的（#423）：这一轮是不是以 `session_lost` 结束（智能体不认这个会话了，
  // 这一轮没开始）。和 `turnAuthFailedRef` 一样，在下面的 `useAcpEvent` 里记下，
  // 回合结束时读、清；要自动重发的那条记在 `sessionLostRetry`。
  const turnSessionLostRef = useRef(false)
  const [sessionLostRetry] = useState(createSessionLostRetry)
  // #1647：自动重发过又失败时弹的提示上的「重试」，走排队区的重试（定义在下面）。
  const handleQueueRetryRef = useRef<((id: string) => void) | null>(null)
  // Cowork fork (#984)：发送请求没等到回应时，用服务器回传的同一条用户消息
  // 判断它其实送到了没有（见 `createUncertainSendWatch`）。
  // 记下放回排队区的副本的排队 id 和草稿本身：迟到的回传只拿掉用户没改过的。
  const [uncertainSends] = useState(() =>
    createUncertainSendWatch<{ queueItemId: string; draft: PromptDraft }>()
  )
  // #1931：回合结束的 effect 上次看到的状态和结束计数（见 `turnEndedSince`）。
  const connTurnEndSeq = conn.turnEndSeq
  const prevConnStatusRef = useRef<TurnEndObserved>({
    status: connStatus,
    turnEndSeq: connTurnEndSeq,
  })
  // #1120：上一轮失败时发出去的那条（见回合结束的 effect）。也存进
  // localStorage（`writeFailedTurnSend`），刷新以后「重试」照样重发原样；
  // 这里是存不下时（太大）的后备。
  const failedTurnDraftRef = useRef<FailedTurnSend | null>(null)
  // jenny fork: the message this tab sent last, until its turn ends. When the
  // turn fails (for example the agent quits mid-reply), it goes back to the
  // front of the queue marked failed, with the queue's retry button (SQ5).
  const lastSentRef = useRef<{
    draft: PromptDraft
    modeId: string | null
    // Cowork fork (#172): see `isStrandedTurn`.
    watch: SentTurnWatch
    // Cowork fork: timed for telemetry (docs/telemetry.md §5.3).
    turn: Turn
    // #1066：这一轮的乐观用户消息，自动重发时从对话区拿掉。
    optimisticTurnId: string
  } | null>(null)
  useEffect(() => {
    // 平常是 prompting → 别的这个边沿；重连补发的整轮（开始和结束在同一批里
    // 应用完）没有边沿，看连接的结束计数（#1931）。
    const prevObserved = prevConnStatusRef.current
    const observed = { status: connStatus, turnEndSeq: connTurnEndSeq }
    prevConnStatusRef.current = observed
    if (!turnEndedSince(prevObserved, observed)) return

    const sent = lastSentRef.current
    lastSentRef.current = null
    const authFailed = turnAuthFailedRef.current
    turnAuthFailedRef.current = false
    const sessionLost = turnSessionLostRef.current
    turnSessionLostRef.current = false
    const liveContent = getRuntimeSession(effectiveConversationId)?.liveMessage
      ?.content
    const failed = liveContent?.some((block) => block.type === "turn_error")
    // Cowork fork (#424): once the agent answered anything (text, thinking,
    // a tool call) the message reached it and may have run in part, so it is
    // not put back — retrying would run it again. The transcript keeps the
    // turn's failure line.
    // #650 第 11 次返工：回合里智能体进程退出、什么都没回的，也放回排队区，
    // 消息不能跟着这一轮消失（收件箱 #716）。
    const requeueKind =
      failedTurnRequeueKind(liveContent, authFailed) ??
      lostTurnRequeueKind(liveContent, connStatus)
    let autoResend = false
    let requeuedId: string | null = null
    if (sent && requeueKind) {
      requeuedId = mqRequeueFailed(sent.draft, sent.modeId, requeueKind)
      // #423：智能体不认这个会话了，第一次失败时记下这条，旧连接退下去以后
      // 自动重试一次（见下面 `handleQueueRetry` 旁边的 effect）。
      if (sessionLost) autoResend = sessionLostRetry.noteFailed(sent.draft)
    }
    // #1647：连接层在发消息的这一轮里收到 `session_lost` 时不弹提示（第一次会自动
    // 重发，用户什么都不用做）；不再自动重发的，这里提示，带排队区的「重试」。
    // #2101：本人的任何界面都登记了失败按钮（见 `canRecoverSession`），都在这里提示。
    if (sessionLostNeedsNotice(sessionLost, autoResend)) {
      const retryId = requeuedId
      notify({
        level: "warning",
        key: `session-lost:${conn.connectionId ?? effectiveConversationId}`,
        title: tAcp("backendErrors.sessionLost", {
          agent: getAgentLabel(selectedAgentRef.current),
        }),
        actions:
          retryId != null
            ? [
                {
                  label: tAcp("actions.retry"),
                  onClick: () => handleQueueRetryRef.current?.(retryId),
                  toastOnly: true,
                },
              ]
            : undefined,
      })
    }
    // #1120：这一轮失败了，记下当初发出去的原样（带附件），对话最后那行
    // 「连接断了」的「重试」重发它；刷新以后没有，就从对话里那条消息还原。
    // 放回了排队区的记下排队 id，「重试」重试那一条，不再放一份（返工）。
    failedTurnDraftRef.current =
      failed && sent
        ? { draft: sent.draft, modeId: sent.modeId, queueItemId: requeuedId }
        : null
    // 第 3 次返工：会话号先进 ref（建好行的那一刻）、后进 state，用先到的那个。
    const failedTurnConvId = dbConvIdRef.current ?? dbConversationId
    if (failedTurnConvId != null) {
      writeFailedTurnSend(failedTurnConvId, failedTurnDraftRef.current)
      // #3139：这一轮结束了（不管成败），刷新后不用再认回它。
      writeInFlightSend(failedTurnConvId, null)
    }
    sent?.turn.end(failed ? "error" : "complete", { connStatus })

    // Turn completed — promote liveMessage + optimisticTurns to localTurns.
    // Don't pass conn.liveMessage: this panel no longer subscribes to it (the
    // connection snapshot is stable across streaming tokens — see useConnection),
    // so reading it here would be stale. COMPLETE_TURN falls back to
    // session.liveMessage, which the connection dispatch's sink wrote
    // synchronously as the final chunk landed (turn_complete flushes the stream
    // queue BEFORE the status change), so it already holds the final message.
    // #1066：要自动重发的那条不升格，对话区只留重发出去的那一条
    // （见 `settleEndedTurn`）。
    settleEndedTurn(
      { completeTurn, discardTurn },
      effectiveConversationId,
      sent ? { optimisticTurnId: sent.optimisticTurnId, autoResend } : null
    )

    // Cancel previous metadata sync (handles rapid consecutive turns)
    syncCancelRef.current?.()
    syncCancelRef.current = null

    const persistedId = dbConvIdRef.current
    if (persistedId && persistedId > 0) {
      syncCancelRef.current = syncTurnMetadata(
        persistedId,
        effectiveConversationId
      )
    }
  }, [
    completeTurn,
    conn.connectionId,
    connStatus,
    connTurnEndSeq,
    dbConversationId,
    discardTurn,
    effectiveConversationId,
    mqRequeueFailed,
    sessionLostRetry,
    syncTurnMetadata,
    tAcp,
  ])
  // #1120 第 3 次返工：新建会话的第一条就失败、回合结束时还没有会话号的，
  // 失败那一轮只记在内存里；会话号到了（从没有变成有）再补存进 localStorage，
  // 不然刷新后「重试」只能从对话里还原文字和图片，附件就丢了。
  const failedTurnPrevConvIdRef = useRef(dbConversationId)
  useEffect(() => {
    const prev = failedTurnPrevConvIdRef.current
    failedTurnPrevConvIdRef.current = dbConversationId
    const pending = failedTurnDraftRef.current
    if (prev == null && dbConversationId != null && pending)
      writeFailedTurnSend(dbConversationId, pending)
  }, [dbConversationId])
  // Cowork fork: a turn still open when the panel goes away is told so.
  useEffect(() => () => lastSentRef.current?.turn.end("closed"), [])

  // Cowork fork (#172): settle a turn this tab never saw run. The effect above
  // needs the prompting→idle edge; when the reply's events miss this tab it
  // never comes, and the sent message sat under "进行中" until a reload. The
  // sidebar row, fed by its own channel, still learns the turn is over — so
  // once it says so, take the saved conversation as the answer: settle the
  // turn and reload the detail, which is what the reload did by hand.
  const rowStatus = useAppWorkspaceStore((s) =>
    dbConversationId == null
      ? null
      : (s.conversations.find((c) => c.id === dbConversationId)?.status ?? null)
  )
  const rowUpdatedAt = useAppWorkspaceStore((s) =>
    dbConversationId == null
      ? null
      : (s.conversations.find((c) => c.id === dbConversationId)?.updated_at ??
        null)
  )
  // #369：上一轮被程序停机、崩溃打断时，这一行的 `interrupted_at`（只认
  // 侧栏那张表里的行，委派出去的子对话不在里面，不出提示）。
  const rowInterruptedAt = useAppWorkspaceStore((s) => {
    if (dbConversationId == null) return null
    const row = s.conversations.find((c) => c.id === dbConversationId)
    return row && isInterruptedTurn(row) ? (row.interrupted_at ?? null) : null
  })
  const rowUpdatedAtRef = useRef(rowUpdatedAt)
  useEffect(() => {
    rowUpdatedAtRef.current = rowUpdatedAt
  }, [rowUpdatedAt])
  useEffect(() => {
    if (connStatus === "prompting" && lastSentRef.current) {
      lastSentRef.current.watch.sawPrompting = true
    }
  }, [connStatus])
  // #3139：刷新回来时这一轮还在跑，本标签内存里没有「这一轮发的是哪条」。
  // 发出去时存过一份（见 handleSend 的 `noteInFlight`），后端说正在跑的正是
  // 这条，就认回来：之后这一轮失败、智能体什么都没回时，照样放回排队区、
  // 带中文说明和「重试」，不让这句话跟着消失。
  useEffect(() => {
    if (lastSentRef.current) return
    const convId = dbConvIdRef.current ?? dbConversationId
    if (convId == null) return
    const restored = inFlightSendToRestore(
      readInFlightSend(convId),
      connStatus,
      pendingUserMessageId
    )
    if (!restored) return
    lastSentRef.current = {
      draft: restored.draft,
      modeId: restored.modeId,
      watch: {
        summaryUpdatedAt: rowUpdatedAtRef.current,
        sawPrompting: true,
      },
      // 计时在刷新前那个页面上开的，这里不再算一轮。
      turn: RESTORED_TURN,
      // 后端补回对话里的那条用户消息用的就是这个 id。
      optimisticTurnId: restored.messageId,
    }
  }, [connStatus, dbConversationId, pendingUserMessageId])
  useEffect(() => {
    const row =
      rowStatus != null && rowUpdatedAt != null
        ? { status: rowStatus, updated_at: rowUpdatedAt }
        : null
    if (!isStrandedTurn(lastSentRef.current?.watch ?? null, connStatus, row)) {
      return
    }
    const timer = setTimeout(() => {
      const sent = lastSentRef.current
      if (!isStrandedTurn(sent?.watch ?? null, connStatusRef.current, row)) {
        return
      }
      lastSentRef.current = null
      sent?.turn.end("stranded", {
        connStatus: connStatusRef.current,
        rowStatus: row?.status,
      })
      console.warn(
        "[conversation] turn finished without reaching this tab; reloading it",
        effectiveConversationId
      )
      completeTurn(effectiveConversationId)
      refetchDetail(effectiveConversationId)
    }, STRANDED_TURN_GRACE_MS)
    return () => clearTimeout(timer)
  }, [
    completeTurn,
    connStatus,
    effectiveConversationId,
    refetchDetail,
    rowStatus,
    rowUpdatedAt,
  ])

  // Auto-send queued messages when agent finishes responding.
  // Refs are synced via useEffect; the auto-send effect is declared
  // AFTER completeTurn so React runs it second.
  const autoSendQueueRef = useRef<() => QueuedMessage | undefined>(mqDequeue)
  useEffect(() => {
    autoSendQueueRef.current = mqDequeue
  }, [mqDequeue])
  const handleSendRef = useRef<
    (
      draft: PromptDraft,
      modeId?: string | null,
      opts?: { fromQueueFlush?: boolean; queueItemId?: string }
    ) => void
  >(() => {})
  // Timestamp of the last send that bounced with TurnBusyError. The flush below
  // backs off after a bounce so repeated busy rejections (backend still running
  // another turn while this client believes it is idle) don't spin one failed
  // send per round-trip.
  const lastFlushBounceAtRef = useRef(0)
  // Whether a queued row's click-to-insert (`handleQueueSteer`) is mid-flight.
  // The row STAYS in the queue for the whole round-trip — it only leaves once
  // the backend confirms delivery — so without this the turn-end edge would
  // hand the same row to the flush below while the insert is still settling:
  // admitted against the ending turn AND re-sent as the next turn's prompt,
  // i.e. the agent reads the same instruction twice. Holding the flush for one
  // round-trip is enough, and cannot strand the queue: `handleQueueSteer`
  // always clears this in a `finally`, which re-runs the flush effect.
  const [queueSteerInFlight, setQueueSteerInFlight] = useState(false)
  // #650：提前建会话失败的次数。建会话期间连接先好了的话，自动发送被单飞
  // 挡回队首（队列长度不变）；失败以后没有别的状态变化，要靠它让自动发送
  // 再跑一次，由发送那条路重新建会话。
  const [earlyCreateFailures, setEarlyCreateFailures] = useState(0)
  // #650 第 5 次返工：挂载时找回刷新前建好的会话这一步做完了。找的时候
  // 自动发送被单飞挡回队首，做完要让它再跑一次。
  const [draftRecoveryDone, setDraftRecoveryDone] = useState(false)
  const queueHeadFailed = msgQueue[0]?.failed === true
  const queueHeadFailureKind = queueHeadFailed
    ? (msgQueue[0]?.failure ?? null)
    : null
  const queueHeadUncertain = queueHeadFailed && msgQueue[0]?.uncertain === true
  const queueHeadEditing =
    mqEditingItemId != null && msgQueue[0]?.id === mqEditingItemId
  // Cowork fork: upstream re-applied this browser's per-agent picks here
  // before a queued message left, switching an existing conversation to
  // whatever another conversation last chose. The server now applies a
  // conversation's own values on connect (`session_prefs` in the backend), so
  // there is nothing left to reconcile.

  // Flush queued messages whenever the agent is idle. This is the queue's send
  // engine, covering BOTH:
  //   - the normal case: a message queued while the agent was prompting, sent
  //     once the turn completes (prompting→connected drives syncState→idle); and
  //   - a draft re-queued by a bounced concurrent send that landed AFTER the
  //     prompting→connected transition already passed — which an edge-triggered
  //     flush would strand until the next turn.
  // Gated on syncState !== "awaiting_persist" so exactly one item flushes at a
  // time: dequeuing + sending appends an optimistic turn → awaiting_persist,
  // which blocks re-entry until that send settles (the turn completes, or it
  // bounces and rolls back to idle to retry the next item). A bounce backoff
  // rate-limits retries against a still-busy backend.
  useEffect(() => {
    // The SAME readiness predicate `handleSend` gates on — deliberately the one
    // variable, not a re-spelling of it. This effect DEQUEUES before handing the
    // message over, so any gate weaker than the send's own check takes a message
    // off the queue and then watches `handleSend` silently drop it. Bare
    // "connected" is two such weakenings: a just-bound chat conversation can
    // read a stale "connected" for the PREVIOUS cwd, and a draft whose agent was
    // switched keeps the OLD agent's connection live at the same cwd until the
    // lifecycle reconnects — which, for a not-installed target, never happens.
    if (!connectionReady) return
    // #2745：已保存会话的排队区由服务端发，前端一条都不发（多个窗口加服务端
    // 会发好几遍）。还没交给服务端的那几条由 useMessageQueue 交过去。
    if (dbConversationId != null) return
    if (runtimeSyncState === "awaiting_persist") return
    // A row being inserted into the (just-ended) turn is still queued; sending
    // it now would deliver it twice. See `queueSteerInFlight`.
    if (queueSteerInFlight) return
    if (msgQueue.length === 0) return
    // jenny fork: a failed head waits for the user's retry; nothing behind it
    // may overtake it.
    if (queueHeadFailed) return
    // jenny fork: the head is open in the composer for editing; sending now
    // would send the old text and drop the edit. It leaves after Save/Cancel.
    if (queueHeadEditing) return
    // jenny fork: the composer now accepts messages while the agent connects,
    // so the queue must also wait for the session to finish initializing.
    if (selectorsLoading) return
    // setTimeout (not microtask) so a COMPLETE_TURN commit settles first AND so
    // a just-bounced retry waits out the backoff window before re-sending.
    const wait = flushRetryDelayMs(Date.now(), lastFlushBounceAtRef.current)
    const timer = setTimeout(() => {
      if (!connectionReadyRef.current) return
      const next = autoSendQueueRef.current()
      if (next) {
        // Mark this as the queue auto-flush: it sends the dequeued head now and,
        // on a bounce, returns it to the FRONT (vs a direct send → tail).
        //
        // `adoptSendTimeMode` items were queued before this tab could know its
        // modes (an "ask about this selection" prompt parked on a brand-new
        // draft), so they take the mode in effect NOW. A plain `modeId === null`
        // is left alone — that is the answer / plan-notes retry paths saying
        // "don't touch the agent's mode", which is a different intent.
        handleSendRef.current(
          next.draft,
          next.adoptSendTimeMode ? selectedModeIdRef.current : next.modeId,
          // #650 第 10 次返工：出队的这条在存储里留到有着落（见 settle）
          { fromQueueFlush: true, queueItemId: next.id }
        )
      }
    }, wait)
    return () => clearTimeout(timer)
    // `connectionReady` subsumes connStatus, the connection's cwd and its agent,
    // so it is the only connection dependency this effect needs.
    // Cowork fork（#650）：提前建会话期间连接先好了，自动发送会被单飞挡回
    // 队首（队列长度不变）；会话号到了要再跑一次。
  }, [
    connectionReady,
    dbConversationId,
    earlyCreateFailures,
    draftRecoveryDone,
    runtimeSyncState,
    msgQueue.length,
    queueHeadFailed,
    queueHeadEditing,
    queueSteerInFlight,
    selectorsLoading,
  ])

  // Cowork 加的（#1651）：新会话建行时先标成「待复查」（markConversationNotRunning），
  // 第一条消息没送到后端、队首标成发送失败时，这个标记没人再改，侧栏和团队档
  // 就把它当成「回复完、待查看」。改成「本轮未完成」：侧栏红叉、算未读，团队档
  // 算已结束；重试发出去后后端照常写回「进行中」。
  const rowMessageCount = useAppWorkspaceStore((s) =>
    dbConversationId == null
      ? null
      : (s.conversations.find((c) => c.id === dbConversationId)
          ?.message_count ?? null)
  )
  const loadedTurnCount = detail?.turns_total ?? detail?.turns.length ?? 0
  // #2045：已经回完的老会话里后来的消息没发出去，也改成「本轮未完成」，并记下
  // 改之前的状态：用户在排队区删掉这条后改回去（见 handleQueueDelete）。重试
  // 发出去以后后端照常写「进行中」，不用这里改。
  const undeliveredMarkRef = useRef<UndeliveredMark | null>(null)
  // #2091：标记按会话存着，刷新后、换会话时读回来：刷新后读回的失败消息是
  // restored，不会重新打标记，没有存下的标记删光排队区时就改不回去。
  // 要写在清标记的 effect 前面：读回来以后同一次提交里照常按状态清掉
  useEffect(() => {
    undeliveredMarkRef.current =
      dbConversationId == null ? null : readUndeliveredMark(dbConversationId)
  }, [dbConversationId])
  // 会话不再是「本轮未完成」（重试发出去、新的一轮开始了）就清掉标记：这一轮
  // 后来被停止、中途崩溃时后端标的是真正的未完成，不能再按旧标记改回去。
  // 要写在标记的 effect 前面：同一次提交里先清旧的、再记新的
  useEffect(() => {
    if (!shouldClearUndeliveredMark(rowStatus)) return
    undeliveredMarkRef.current = null
    if (dbConversationId != null) writeUndeliveredMark(dbConversationId, null)
  }, [dbConversationId, rowStatus])
  useEffect(() => {
    if (dbConversationId == null) return
    if (
      !shouldMarkUndeliveredMessage({
        queueHeadFailed,
        // #1821 刷新后读回的、#1962 断网待重发的队首都不算没送达
        queueHeadFailure: queueHeadFailureKind,
        queueHeadUncertain,
        rowStatus,
        rowMessageCount,
        loadedTurnCount,
      })
    )
      return
    const id = dbConversationId
    // 记下改之前算不算未读：改状态会更新会话时间，改回去时照原样保留已读
    const row = useAppWorkspaceStore
      .getState()
      .conversations.find((c) => c.id === id)
    undeliveredMarkRef.current =
      rowStatus != null &&
      row != null &&
      hasPriorTurns({ rowMessageCount, loadedTurnCount })
        ? {
            conversationId: id,
            previousStatus: rowStatus,
            previousUnread: isConversationUnreadNow(row),
          }
        : null
    writeUndeliveredMark(id, undeliveredMarkRef.current)
    updateConversationLocal(id, { status: "cancelled" })
    updateConversationStatus(id, "cancelled").catch((err) => {
      console.error("[conversation] mark undelivered message:", err)
    })
  }, [
    dbConversationId,
    queueHeadFailed,
    queueHeadFailureKind,
    queueHeadUncertain,
    rowStatus,
    rowMessageCount,
    loadedTurnCount,
    updateConversationLocal,
  ])
  // #2045：删完排队区空了、会话还停在「本轮未完成」时，改回原来的「待复查」
  // 或「已完成」。不按标记时那条的 id 认（点过重试又失败时，放回队首的是新 id
  // 的一条），也不要求删的这条还是发送失败的（点了重试、还没连上就删掉）。
  // 排队区还剩别的消息时不改回，等它也删掉或发出去。改状态会更新会话时间，
  // 原来已读的改完记成看过，不变成蓝点（同 withoutUnreadChange）。
  const handleQueueDelete = useCallback(
    (itemId: string) => {
      const restore = restoreStatusAfterUndeliveredDelete(
        undeliveredMarkRef.current,
        {
          conversationId: dbConversationId,
          otherItemsLeft: msgQueue.some((item) => item.id !== itemId),
        },
        rowStatus
      )
      mqRemove(itemId)
      if (restore == null || dbConversationId == null) return
      undeliveredMarkRef.current = null
      const id = dbConversationId
      writeUndeliveredMark(id, null)
      updateConversationLocal(id, { status: restore.status })
      updateConversationStatus(id, restore.status)
        .then(() => {
          if (restore.unread) return
          // 等接口回来这段时间里又标了红叉、换了状态的，不再记成看过
          const now = useAppWorkspaceStore
            .getState()
            .conversations.find((c) => c.id === id)
          if (now?.status === restore.status) markConversationSeen(id)
        })
        .catch((err) => {
          console.error("[conversation] restore status after delete:", err)
        })
    },
    [dbConversationId, msgQueue, rowStatus, mqRemove, updateConversationLocal]
  )

  // 排队区等连接的那组保护（#2112 抽成 hook，画布卡片和调度员页面也用）：
  //   - 智能体用不了（见 `agentUnavailable`）：自动发送永远不会跑，队首立刻标
  //     失败，排队区给重试和删除，上面的提示说为什么；
  //   - #792 / #868：连上了但目标不对、会话一直没初始化完，等满
  //     STALE_TARGET_FAIL_MS 再连一次（目标不对的 retargetConnection，参数对的
  //     forceReconnect），队首标 not_ready；
  //   - #1118：连接停在「未连接」又没有连接在进行，等满时限 handleFocus 再连
  //     一次，队首标 not_ready；
  //   - #1539：上面两条第一次到点只重连（会话还在初始化的不打断）、不标失败，
  //     第二个时限到了才标 not_ready；not_ready 的就绪后自动重试一次；
  //   - #1006：连接还在起来、只是慢，显示已等几秒和「重新连接」，不标失败。
  // 能不能强制重连按 canAutoConnect 判断（后台标签也做），同后台自动重发。
  // 网页和服务器之间的连接好不好（桌面端一直算好的）。断了的时候排队保护整组
  // 暂停（#2161），离线发送的自动重发（#1962，下面）等它恢复再重试。
  const webLinkUp =
    useSyncExternalStore(
      subscribeWebConnection,
      getWebConnectionSnapshot,
      getWebConnectionServerSnapshot
    ) === "connected"
  // #2745：服务端那几条由服务端接上会话再发，不用等这个标签的连接。
  const localMsgQueue = useMemo(
    () => msgQueue.filter((item) => !item.onServer),
    [msgQueue]
  )
  // #2745：`adoptSendTimeMode` 的条目等这个标签知道了模式，再带上它交给服务端
  useEffect(() => {
    mqSetSendTimeMode(
      connectionReady && !selectorsLoading
        ? (selectedModeIdRef.current ?? null)
        : undefined
    )
  }, [connectionReady, selectorsLoading, selectedModeId, mqSetSendTimeMode])
  const { queueSlowWaitSeconds, onQueueReconnect } = useQueueConnectWatchdog({
    queue: localMsgQueue,
    connStatus,
    composerConnStatus,
    connectionReady,
    selectorsLoading,
    isActive,
    canAutoConnect,
    agentUnavailable,
    linkUp: webLinkUp,
    failHead: mqFailHead,
    retry: mqRetry,
    handleFocus,
    retargetConnection,
    forceReconnect,
  })

  // Cowork 加的（#1962）：网页连不上服务器时点发送，消息放回排队区、标成
  // offline 失败（见 handleSend 里的 onSendFailed）。离线标记消失、智能体能发
  // 了，就自动重试一次，由排队区照常发出；又失败的照常留着失败和重试按钮。
  // 桌面端连接一直算好的，也不会有这种失败。（webLinkUp 在上面排队保护那里算。）
  const { wasAutoRetried: wasOfflineAutoRetried } = useOfflineSendAutoRetry({
    head: msgQueue[0] ?? null,
    linkUp: webLinkUp,
    ready: connectionReady && !selectorsLoading,
    retry: mqRetry,
  })

  // Cowork 加的（#1120）：对话最后一行是「连接断了」的失败（底下的 CLI 被杀、
  // 崩了），那一行后面给「重试」：把这一轮的消息放进排队区，连接没起来的先连上，
  // 连上以后由排队区发出去（和排队区的「重试」同一条路）。定了的做法是自动重发，
  // 智能体如果已经做了一部分会再做一遍。回合进行中不给。
  // 返工：重发当初的原样（带附件，刷新后从 localStorage 读回）；这一轮的消息
  // 已经放回排队区的，重试排队区里那一条；只给最后那一行（`lineId`）。
  const lostLineId = useConversationRuntimeStore((s) => {
    const timeline = selectTimelineTurns(s, effectiveConversationId)
    const last = timeline[timeline.length - 1]?.turn
    return last != null && isLostConnectionLine(last) ? last.id : null
  })
  const planLostTurnRetry = useCallback(
    (kept: FailedTurnSend | null, turns?: readonly MessageTurn[]) =>
      lostTurnRetryPlan({
        turns:
          turns ??
          getTimelineTurns(effectiveConversationId).map((entry) => entry.turn),
        kept,
        queue: msgQueue,
        selectedModeId: selectedModeIdRef.current ?? null,
      }),
    [effectiveConversationId, msgQueue]
  )
  // 内存里那份优先（太大、浏览器存不下的只在这里），没有再读 localStorage
  // （刷新以后）。按钮和点击用同一份，免得一个有、一个没有（第 2 次返工）。
  const keptFailedTurn = useCallback(
    (): FailedTurnSend | null =>
      failedTurnDraftRef.current ??
      (dbConversationId != null ? readFailedTurnSend(dbConversationId) : null),
    [dbConversationId]
  )
  const handleLostTurnRetry = useCallback(async () => {
    // 对话里那条消息的图可能只带编号（按需加载，#1815）：先取回来再重发，
    // 不把空图片发给智能体；取不回来就不发，提示图片加载失败。
    let turns: readonly MessageTurn[]
    try {
      turns = await withRetryTurnImages(
        getTimelineTurns(effectiveConversationId).map((entry) => entry.turn)
      )
    } catch {
      toast.error(tMessageList("imageLoadFailed"))
      return
    }
    const plan = planLostTurnRetry(keptFailedTurn(), turns)
    if (!plan) return
    failedTurnDraftRef.current = null
    if (dbConversationId != null) writeFailedTurnSend(dbConversationId, null)
    // 第 4 次返工：排队区里还有别的消息时也重试，放在最前面（这一轮本来就在
    // 那些前面）；排队区空着时和放在末尾一样。
    if (plan.kind === "queue") mqRetry(plan.itemId)
    else mqRequeueFront(plan.draft, plan.modeId)
    const status = connStatusRef.current
    if (status == null || status === "disconnected" || status === "error")
      handleFocus()
  }, [
    dbConversationId,
    effectiveConversationId,
    handleFocus,
    keptFailedTurn,
    mqRequeueFront,
    mqRetry,
    planLostTurnRetry,
    tMessageList,
  ])
  // 画不画按钮：同一套判断（排队区变了、最后一行变了重算）。存着的那份在
  // 回合结束的 effect 里写，写完紧跟着对话区升格，会再渲染一次。
  const lostTurnRetry = useMemo(() => {
    if (lostLineId == null || connStatus === "prompting") return null
    return planLostTurnRetry(keptFailedTurn()) != null
      ? { lineId: lostLineId, retry: handleLostTurnRetry }
      : null
  }, [
    lostLineId,
    connStatus,
    keptFailedTurn,
    planLostTurnRetry,
    handleLostTurnRetry,
  ])

  // Mirror the connection's liveMessage into the runtime session OUTSIDE React.
  // The connection dispatch invokes this sink synchronously whenever liveMessage
  // changes (streaming deltas, tool updates, the prompt-start reset), so the
  // streaming content flows straight to the runtime store — which the message
  // list renders — WITHOUT this keep-alive panel re-rendering per token (the old
  // mirror effect required a per-token render just to run). The sink writes
  // non-null values with isLive = (status === "prompting"), which tells the
  // runtime reducer to bypass its stale-reconnect-replay guard (matters for the
  // rekey path: close+reopen mid-turn, where detail.turns may already hold user
  // turns that would otherwise drop the live assistant stream). Turn-end clearing
  // is owned by COMPLETE_TURN (nulls liveMessage); unmount clearing by
  // releaseRuntimeSession. `tabId` is the connection contextKey.
  useEffect(() => {
    return acpActions.registerLiveMessageSink(tabId, (liveMessage, isLive) =>
      setLiveMessage(effectiveConversationId, liveMessage, isLive)
    )
  }, [acpActions, tabId, effectiveConversationId, setLiveMessage])

  // Cross-client VIEWER (Bug 2): mirror the connection's in-flight user prompt
  // (from a snapshot's `pending_user_message`, captured when we attach
  // mid-turn) into the runtime as a synthesized user turn. The reducer
  // sender-guards + dedups by id, so this is a no-op on the sender and
  // idempotent against the live `user_message` event below. This branch covers
  // the prompt that was sent BEFORE we attached; the live handler covers
  // prompts sent AFTER.
  useEffect(() => {
    const pending = conn.pendingUserMessage
    if (!pending) return
    // #984：这条是本窗口发送请求没等到回应、放回排队区的那条：服务器收下了，
    // 失败副本拿掉（用户消息由下面补回对话里）。用户改过、正在改的副本是
    // 用户自己的了，留着（第 1 次返工）。
    const uncertainCopy = uncertainSends.noteEcho(pending.messageId)
    if (uncertainCopy)
      mqRemoveIfUnchanged(uncertainCopy.queueItemId, uncertainCopy.draft)
    appendViewerUserTurn(
      effectiveConversationId,
      buildUserTurnFromMessageBlocks(pending.messageId, pending.blocks)
    )
  }, [
    conn.pendingUserMessage,
    effectiveConversationId,
    appendViewerUserTurn,
    uncertainSends,
    mqRemoveIfUnchanged,
  ])

  // Cross-client VIEWER (Bug 2): a `user_message` event for THIS connection
  // that arrives while we're attached. The owner added its user turn
  // optimistically; a viewer only receives the assistant stream, so without
  // this the reply would render with no user message above it. Sender-guarded +
  // idempotent in the reducer (the sender's own echo is a no-op).
  useAcpEvent(
    useCallback(
      (envelope: EventEnvelope) => {
        if (envelope.type !== "user_message") return
        if (envelope.connection_id !== conn.connectionId) return
        // #984：同上，服务器收下了没等到回应的那条，失败副本拿掉。
        const uncertainCopy = uncertainSends.noteEcho(envelope.message_id)
        if (uncertainCopy)
          mqRemoveIfUnchanged(uncertainCopy.queueItemId, uncertainCopy.draft)
        appendViewerUserTurn(
          effectiveConversationId,
          buildUserTurnFromMessageBlocks(envelope.message_id, envelope.blocks)
        )
      },
      [
        conn.connectionId,
        effectiveConversationId,
        appendViewerUserTurn,
        uncertainSends,
        mqRemoveIfUnchanged,
      ]
    )
  )

  // Cowork fork: note a turn refused for credentials (see `turnAuthFailedRef`),
  // and what reached this tab during a turn it sent (telemetry).
  useAcpEvent(
    useCallback(
      (envelope: EventEnvelope) => {
        if (envelope.connection_id !== conn.connectionId) return
        lastSentRef.current?.turn.noteEvent(envelope.type)
        if (envelope.type !== "error") return
        if (envelope.code === "turn_failed_auth_required") {
          turnAuthFailedRef.current = true
        }
        if (envelope.code === "session_lost") {
          turnSessionLostRef.current = true
        }
      },
      [conn.connectionId]
    )
  )

  // A turn the agent runs on its own renders nowhere live; offer a re-read.
  useOutOfTurnContentNotice(tabId, conn.connectionId, effectiveConversationId)

  useEffect(() => {
    if (effectiveConversationId <= 0) return
    // Only ever WRITE a real id — never clear one. `detail` is null while a
    // (re)fetch is in flight, and writing null then would wipe a session id the
    // connSessionId effect below had already resolved. That store value is one
    // of the two sources `externalId` (and therefore the sessionId passed to
    // acp_connect) resolves from, so clearing it can turn a reconnect into
    // session/new and strand the conversation's history. Nothing ever nulls a
    // row's external_id, and switching conversations changes the store key
    // rather than clearing this one, so there is no case that needs the clear.
    const persisted = detail?.summary.external_id
    if (!persisted) return
    setExternalId(effectiveConversationId, persisted)
  }, [effectiveConversationId, detail?.summary.external_id, setExternalId])

  useEffect(() => {
    if (!connSessionId) return
    setExternalId(effectiveConversationId, connSessionId)
  }, [connSessionId, effectiveConversationId, setExternalId])

  useEffect(() => {
    if (dbConversationId == null) return
    if (reloadSignal === latestReloadSignal.current) return
    latestReloadSignal.current = reloadSignal
    pendingReloadState.current = {
      signal: reloadSignal,
      sawLoading: false,
    }
    refetchDetail(dbConversationId)
  }, [dbConversationId, reloadSignal, refetchDetail])

  useEffect(() => {
    const pending = pendingReloadState.current
    if (!pending) return

    if (detailLoading) {
      pending.sawLoading = true
      return
    }

    if (!pending.sawLoading) return

    pendingReloadState.current = null

    if (detailError) {
      toast.error(t("reloadFailed", { message: detailError }))
      return
    }

    toast.success(t("reloaded"))
  }, [detailLoading, detailError, t])

  // Cleanup runtime data on unmount (tab close)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (isReparentUnmount(useTabStore.getState(), tabId, groupId)) {
        // Dragging the tab into another group reparents this view: React
        // remounts it under that group's shell while the tab stays open. The
        // connection is already held across that unmount (see
        // `isTransientUnmount` above) and the runtime session has to be held
        // with it — it holds the transcript. Dropping it emptied the message
        // list and nothing brought it back: the remounted view re-registers
        // its live-message sink on the connection it just kept, which recreates
        // the session with a `liveMessage` and no `detail`, and `fetchDetail`
        // skips a session that already has live data. Header, title and
        // composer all read the tab row, so they looked untouched while the
        // transcript stayed blank until the tab was closed and reopened.
        //
        // The post-turn metadata sync is left running for the same reason: it
        // patches the session, not this view, and short of reopening the
        // conversation it is the only thing that lands a live reply's usage,
        // model and fork-point name. Cancelling it here lost them whenever the
        // drag came within its retry window of a reply finishing.
        return
      }
      syncCancelRef.current?.()
      if (connStatusRef.current === "prompting" && !isViewerRef.current) {
        // Owner, agent still responding — keep the session for deferred cleanup
        // (the background turn_complete handler removes it once done).
        setPendingCleanup(effectiveConversationId, true)
      } else {
        // Idle owner, or a VIEWER (any status): remove now rather than on a
        // turn_complete. A viewer's unmount detaches its attach subscription,
        // so no turn_complete will arrive to resolve a deferred cleanup —
        // waiting for one would leak the runtime session (especially in web
        // mode, which has no event firehose after detach). "Now" is the end of
        // this task, so a view mounting straight back onto the session can
        // still claim it (see `releaseRuntimeSession`).
        releaseRuntimeSession(effectiveConversationId)
      }
    }
  }, [effectiveConversationId, groupId, setPendingCleanup, tabId])

  // Cowork fork: the worktree a draft was to start in could not be created
  // (see the `pendingWorktree` branch of handleSend). Say WHY — the shared
  // `toErrorMessage` would show only the detail, which here is the branch name
  // the user typed — and stop the message waiting for a worktree that is not
  // coming. The send parked it at the head of the queue (or behind an older
  // head that is just as stuck); flagged failed, it offers retry / delete.
  // Retry runs that branch again with whatever the draft's worktree choice is
  // by then: a corrected name creates the worktree, a cleared choice sends
  // from the folder the draft is in.
  const failWorktreeStart = useCallback(
    (error: unknown) => {
      toast.error(tBranch("toasts.worktreeCreateFailed"), {
        description: isBranchNameTooLongError(error)
          ? tBranch("dialogs.branchNameTooLong", {
              max: MAX_BRANCH_NAME_BYTES,
            })
          : commandErrorReason(error),
      })
      mqFailHead("send_failed")
    },
    [tBranch, mqFailHead]
  )

  // Cowork fork（AI QA #650）：智能体还没连上时新草稿按了回车，当场把会话
  // 建出来、绑到这个标签上：侧栏马上有它，排队的消息随即按会话号存进
  // localStorage（排队区的存储），刷新不丢。这里只建会话不发消息，连上以后由排队区的
  // 自动发送照已有会话发出。和发送那条路共用 createConversationPendingRef
  // 的单飞，连按几次只建一个；建失败只记日志，消息还在排队区，连上以后
  // 发送那条路会再建一次，失败时在欢迎页上报错。
  const createDraftConversationEarly = useCallback(
    (draft: PromptDraft) => {
      const chat = ownTab?.isChat === true
      const chatDir = ownTab?.workingDir
      const agent = selectedAgent
      const title = promptDraftTitleSeed(draft, sharedT("attachedResources"))
      // 第 7 次返工：按回车这一刻就记下要建会话（chat 临时目录还没好、这次
      // 先不建的也记），建会话的请求发出去之前刷新，刷新回来也会去建。
      if (dbConvIdRef.current == null)
        noteDraftCreateIntent({ tabId, chat, agent, title, folderId, chatDir })
      void startDraftCreateEarly(
        createConversationPendingRef,
        { persisted: dbConvIdRef.current != null, isChat: chat, chatDir },
        async () => {
          let newConversationId: number
          if (chat) {
            const res = await createOrAdoptDraftConversation(
              { tabId, chat: true, agent, title, folderId, chatDir },
              DRAFT_CREATE_DEPS
            )
            if (res.folder == null || res.folderId == null)
              throw new Error("chat conversation without its folder")
            newConversationId = res.conversationId
            dbConvIdRef.current = newConversationId
            // 第 11 次返工：会话在刷新前的临时目录里的，连接要换目录重连，
            // 不留新目录里的会话号（见 sessionIdForBoundDraft）。
            const keptSessionId = sessionIdForBoundDraft({
              boundDir: res.folder.path,
              connectionDir: chatDir,
              liveSessionId: sessionIdRef.current,
            })
            if (keptSessionId == null) sessionIdRef.current = null
            setExternalId(effectiveConversationId, keptSessionId)
            setDbConversationId(effectiveConversationId, newConversationId)
            if (!mountedRef.current) {
              setPendingCleanup(effectiveConversationId, true)
              clearDraftCreateTicket(tabId)
              refreshConversations()
              return
            }
            upsertFolder(res.folder)
            setCreatedConversationId(newConversationId)
            // 第 9 次返工：刷新回来的已绑标签 id 按会话号重新生成，绑之前
            // 就把排队区挪到会话号下，不然按标签那份读不回来。
            moveQueueStorageTo(messageQueueStorageKey(newConversationId))
            bindConversationTab(
              tabId,
              newConversationId,
              agent,
              title,
              effectiveConversationId,
              res.folderId,
              res.folder.path
            )
          } else {
            const res = await createOrAdoptDraftConversation(
              { tabId, chat: false, agent, title, folderId, chatDir },
              DRAFT_CREATE_DEPS
            )
            newConversationId = res.conversationId
            dbConvIdRef.current = newConversationId
            setExternalId(effectiveConversationId, sessionIdRef.current ?? null)
            setDbConversationId(effectiveConversationId, newConversationId)
            if (!mountedRef.current) {
              setPendingCleanup(effectiveConversationId, true)
              clearDraftCreateTicket(tabId)
              refreshConversations()
              return
            }
            setCreatedConversationId(newConversationId)
            // 第 9 次返工：刷新回来的已绑标签 id 按会话号重新生成，绑之前
            // 就把排队区挪到会话号下，不然按标签那份读不回来。
            moveQueueStorageTo(messageQueueStorageKey(newConversationId))
            bindConversationTab(
              tabId,
              newConversationId,
              agent,
              title,
              effectiveConversationId
            )
          }
          clearDraftCreateTicket(tabId)
          // #2450：首屏的输入框马上换成会话里的输入框：焦点和回车后接着打的
          // 字（草稿）交过去。
          if (holdsFocus(welcomeComposerRef.current))
            setComposerFocusHandoff(true)
          // 主区离开欢迎页，消息列表不显示空状态：这条消息在路上了。
          setHasSentMessage(true)
          handOverNewConversationDraft(tabId, newConversationId)
          refreshConversations()
        },
        (e) => {
          console.error("[ConversationTabView] early create conversation:", e)
          if (mountedRef.current) setEarlyCreateFailures((n) => n + 1)
        }
      )
    },
    [
      bindConversationTab,
      effectiveConversationId,
      folderId,
      moveQueueStorageTo,
      ownTab,
      refreshConversations,
      selectedAgent,
      setDbConversationId,
      setExternalId,
      setPendingCleanup,
      sharedT,
      tabId,
      upsertFolder,
    ]
  )

  // #650 返工：chat 草稿回车时临时目录还没好，没能当场建会话；目录好了、
  // 消息还在排队等连接时补建一次。判断在 `queuedDraftNeedsEarlyCreate`，
  // 单飞和别的条件在 `startDraftCreateEarly` 里。提前建会话失败过就不再
  // 自动补建（不然标签每变一次就重试一次），交给连上以后的发送那条路。
  const chatDraftDir = isChatDraft ? ownTab?.workingDir : undefined
  useEffect(() => {
    if (earlyCreateFailures > 0) return
    if (
      !queuedDraftNeedsEarlyCreate({
        connectionReady,
        persisted: dbConversationId != null,
        queueLength: msgQueue.length,
        headFailed: queueHeadFailed,
        pendingWorktree: pendingWorktree != null,
      })
    )
      return
    createDraftConversationEarly(msgQueue[0].draft)
  }, [
    chatDraftDir,
    connectionReady,
    dbConversationId,
    earlyCreateFailures,
    msgQueue,
    queueHeadFailed,
    pendingWorktree,
    createDraftConversationEarly,
  ])

  const handleSend = useCallback(
    (
      draft: PromptDraft,
      selectedModeIdArg?: string | null,
      // `fromQueueFlush` marks the auto-flush draining the queue head — that
      // path always sends and, on a bounce, re-queues at the FRONT. A direct
      // input send (no flag) must NOT jump ahead of already-queued items: when
      // a queue exists it tail-enqueues instead of sending, and on a bounce it
      // re-queues at the TAIL.
      opts?: { fromQueueFlush?: boolean; queueItemId?: string }
    ) => {
      // Capture the tab's chat-draft state + eager scratch dir synchronously,
      // before any await. A folderless chat draft is NOT special-cased here:
      // its first send takes the exact same gated, inline path as a normal new
      // conversation (the new-tab branch below just creates the row via
      // createChatConversation, reusing this eager dir). The composer is gated
      // on `connected` for chat drafts too, so by the time we get here the agent
      // is live and the prompt is delivered inline — never parked in the queue.
      const sendOwnTab = ownTab

      // jenny fork: the composer clears itself on submit, so every early
      // return below must keep the message — in the queue, where it stays
      // visible, editable and deletable. A queue-flush item goes back to the
      // FRONT (it was the head); a direct send joins the tail.
      // #650 第 10 次返工：排队区出队的这条，存储里一直留着，直到后端收下
      // （onSendAccepted）或者已经按新 id 放回排队区，才从存储里拿掉。发送
      // 途中刷新，刷新回来读回成失败、带重试。先放回再拿掉，存储里一直有。
      // 第 12 次返工：新会话回车直接发的那条，建会话之前用 mqHold 存下，
      // 也走这里拿掉。
      let queueItemId = opts?.queueItemId
      const settleQueued = () => {
        if (queueItemId) mqSettle(queueItemId)
      }
      const keepInQueue = () => {
        if (opts?.fromQueueFlush) {
          mqRequeueFront(draft, selectedModeIdArg ?? null)
          settleQueued()
        } else {
          mqEnqueue(draft, selectedModeIdArg ?? null)
        }
      }

      if (!hasPersistedConversation && !canAutoConnect) {
        setAgentConnectError(tWelcome("enableAgentFirstPlaceholder"))
        keepInQueue()
        return
      }
      // Paseo-style "start this conversation in its own worktree": the draft
      // only carried the choice; the first send creates the worktree and
      // retargets the draft into it (disconnect → new cwd → reconnect). The
      // message waits in the queue meanwhile and leaves through the auto-flush
      // once the agent is ready there — the same wait as a not-ready
      // connection below. Nothing is created before this point, so a draft
      // that never sends never touches git.
      const draftWorktree = sendOwnTab?.pendingWorktree
      if (!hasPersistedConversation && sendOwnTab && draftWorktree) {
        keepInQueue()
        if (worktreeCreatePendingRef.current) return
        worktreeCreatePendingRef.current = true
        const draftTab = sendOwnTab
        void (async () => {
          try {
            // The init command runs in the background; the message does not
            // wait for it (Paseo's order too). Its outcome only becomes a
            // toast — a failed install must not hold the conversation back.
            // Cowork fork: a branch the user left unnamed is named after this
            // first message in the background; the send does not wait for it.
            const autoName =
              draftWorktree.kind === "branch_off" && draftWorktree.auto_name
                ? {
                    message: draft.displayText,
                    agent: draftTab.agentType,
                  }
                : null
            const created = await createConversationWorktreeWatchingSetup(
              draftTab.folderId,
              draftWorktree,
              (result) => notifyWorktreeSetupResult(result, tBranch),
              autoName
            )
            notifyWorktreeCreated(created, tBranch)
            const detail = created.folder
            upsertFolder(detail)
            setBranch(detail.id, detail.git_branch ?? null)
            // Same draft, same agent, new folder: the singleton reuses this
            // tab (its own group, not whichever is active) and queues the
            // retarget; `consumeDraftRetargets` clears the intent with it.
            // `retargetTabId` names the draft outright: while tabs follow the
            // folder the worktree's folder is a scope of its own, and without
            // it the queued message would stay behind in the old tab.
            const st = useTabStore.getState()
            openNewConversationTab(detail.id, detail.path, {
              forceAgent: draftTab.agentType,
              targetGroup: groupOfTab(st.groupOf, st.groupLayout, draftTab.id),
              retargetTabId: draftTab.id,
            })
            refreshConversations()
          } catch (e) {
            worktreeCreatePendingRef.current = false
            failWorktreeStart(e)
          }
        })()
        return
      }
      // Connected AND the connection's cwd matches this tab's working dir. Bare
      // `connStatus === "connected"` is not enough: a chat draft mid-reconnect can
      // read a stale "connected" for the old cwd, and an inline send then would
      // deliver to the wrong workspace. Same predicate the flush effect uses.
      //
      // jenny fork: not ready yet is no longer a dead end. The message waits in
      // the queue and the auto-flush sends it once the agent is ready; a failed
      // or dropped connection is retried right away.
      if (!connectionReady) {
        keepInQueue()
        // #792：已经连上、但连的是别的目录 / 智能体时，handleFocus 不管，
        // 按这个标签现在的参数再请求一次连接。
        const recovery = notReadyRecovery(connStatusRef.current)
        if (recovery === "reconnect") handleFocus()
        else if (recovery === "retarget") retargetConnection()
        // Cowork fork（#650）：新草稿不等连上，当场建会话，消息才存得住。
        createDraftConversationEarly(draft)
        return
      }

      const fromQueueFlush = opts?.fromQueueFlush ?? false
      // Preserve FIFO: a direct send issued while the queue is non-empty joins
      // the tail rather than racing ahead of the queued items. Read the
      // queue length synchronously (it reflects a same-tick bounce requeue).
      if (shouldQueueDirectSend(fromQueueFlush, mqGetQueueLength())) {
        mqEnqueue(draft, selectedModeIdArg ?? null)
        return
      }
      // Single-flight the unbound new-tab create. A second direct submit fired
      // before the first create resolves (a double Enter / double click) would
      // otherwise append an optimistic turn it can never deliver: the
      // createConversationPendingRef guard further down returns AFTER the
      // optimistic append. Reject the duplicate here, before any optimistic
      // mutation. Only the unbound path (no persisted id yet) is single-flighted,
      // so persisted sends keep their concurrent queued-send behavior. Applies
      // equally to chat and normal new conversations.
      if (
        shouldRejectDuplicateCreate(
          dbConvIdRef.current != null,
          createConversationPendingRef.current
        )
      ) {
        // jenny fork: the composer already cleared this message. While the
        // first create runs it waits in the queue and leaves once the
        // conversation exists, after the first one.
        keepInQueue()
        return
      }

      // #970 返工：发之前会话里一条消息都没有（新会话的第一条），记在排队
      // 副本上；重开时这一轮已经回完、按 id 对不上的，靠它和历史里第一条
      // 用户消息的文字认出已经送到了。
      const sendSession = useConversationRuntimeStore
        .getState()
        .byConversationId.get(effectiveConversationId)
      const firstOfConversation =
        (sendSession?.detail?.turns_total ??
          sendSession?.detail?.turns.length ??
          0) === 0 &&
        (sendSession?.localTurns.length ?? 0) === 0 &&
        (sendSession?.optimisticTurns.length ?? 0) === 0 &&
        (sendSession?.backgroundTurns.length ?? 0) === 0 &&
        !sendSession?.liveMessage
      const optimisticTurn = buildOptimisticUserTurnFromDraft(
        draft,
        sharedT("attachedResources")
      )
      appendOptimisticTurn(
        effectiveConversationId,
        optimisticTurn,
        optimisticTurn.id
      )
      setSendSignal((prev) => prev + 1)
      setSyncState(effectiveConversationId, "awaiting_persist")
      // #2450：从首屏发的，首屏的输入框马上换掉，焦点交给会话里的输入框。
      if (holdsFocus(welcomeComposerRef.current)) setComposerFocusHandoff(true)
      setHasSentMessage(true)
      // #970：排队区出队的这条记下这次发送的 clientMessageId，退出重开后
      // 在会话里认得出它已经送到了（见下面按 id 拿掉读回条目的 effect）。
      if (queueItemId)
        mqStampInFlight(queueItemId, optimisticTurn.id, firstOfConversation)

      // Backend rejected the send because a turn was already in flight (another
      // co-controlling client, or a "prompting" status this client hadn't
      // observed yet). Roll back the optimistic user turn and drop the draft
      // into the queue above the input box — it auto-sends when the current
      // turn completes, identical to enqueuing while already prompting. Stamp
      // the bounce so the flush backs off instead of immediately retrying.
      lastSentRef.current?.turn.end("replaced")
      lastSentRef.current = {
        draft,
        modeId: selectedModeIdArg ?? null,
        watch: {
          summaryUpdatedAt: rowUpdatedAtRef.current,
          sawPrompting: false,
        },
        turn: turnStarted(selectedAgentRef.current),
        optimisticTurnId: optimisticTurn.id,
      }
      turnAuthFailedRef.current = false
      turnSessionLostRef.current = false
      // #3139：这条发出去的同时按会话存一份，刷新以后还认得出这一轮发的是它；
      // 没送出去（被拒、失败）时删掉，这一轮结束时由回合结束的 effect 删。
      const noteInFlight = (conversationId: number) =>
        writeInFlightSend(conversationId, {
          draft,
          modeId: selectedModeIdArg ?? null,
          messageId: optimisticTurn.id,
        })
      const forgetInFlight = () => {
        const conversationId = dbConvIdRef.current
        if (conversationId != null)
          clearInFlightSend(conversationId, optimisticTurn.id)
      }
      const onTurnInProgress = () => {
        forgetInFlight()
        lastSentRef.current?.turn.end("busy")
        lastSentRef.current = null
        lastFlushBounceAtRef.current = Date.now()
        removeOptimisticTurn(effectiveConversationId, optimisticTurn.id)
        // FIFO: the auto-flush draft WAS the queue head → return it to the
        // front; a direct send (queue was empty when it left) → tail.
        if (fromQueueFlush) {
          mqRequeueFront(draft, selectedModeIdArg ?? null)
        } else {
          mqEnqueue(draft, selectedModeIdArg ?? null)
        }
        settleQueued()
      }

      // Any OTHER send failure (413, image-hydration failure, network drop):
      // the lifecycle hook already toasts the error; here we roll back the
      // optimistic user turn so the failed prompt isn't displayed as though
      // it were sent — and, via REMOVE_OPTIMISTIC_TURN's settle-to-idle, the
      // conversation drops out of `awaiting_persist` so queue auto-flush
      // isn't blocked forever.
      //
      // jenny fork: the draft goes back to the FRONT of the queue marked
      // failed, with a retry button. It does not retry by itself (a
      // deterministic failure would retry — and toast — forever), and the
      // items behind it wait so the order holds.
      //
      // Cowork fork (#984): a request that got no answer (timeout, dropped
      // link) may still have reached the server. If the server already echoed
      // this message back, it did: nothing to roll back, the reply will come.
      // Otherwise the failed copy stays in the queue, and comes out again if
      // the echo shows up later; with no echo it stays, with retry and delete.
      //
      // #1962: the request never reached the server at all (the page lost
      // its link): marked `offline`, and resent once by itself when the link
      // comes back (see useOfflineSendAutoRetry). One that already was that
      // resend fails the plain way, with retry, so it never loops.
      // #2899: a proxy's bare 502/503 (the service behind it is stopped)
      // counts the same — the request never reached the server either.
      const sentQueueItemId = queueItemId
      const onSendFailed: SendFailedCallback = (error, info) => {
        if (info?.uncertain && uncertainSends.echoed(optimisticTurn.id)) {
          settleQueued()
          return "delivered"
        }
        forgetInFlight()
        lastSentRef.current?.turn.end("send_failed")
        lastSentRef.current = null
        removeOptimisticTurn(effectiveConversationId, optimisticTurn.id)
        const autoResend =
          isServerUnreachableError(error) &&
          !wasOfflineAutoRetried(sentQueueItemId)
        const queueItemId = mqRequeueFailed(
          draft,
          selectedModeIdArg ?? null,
          autoResend ? "offline" : undefined
        )
        settleQueued()
        if (info?.uncertain && queueItemId) {
          uncertainSends.noteUncertain(optimisticTurn.id, {
            queueItemId,
            draft,
          })
        }
        return autoResend ? "auto_resend" : undefined
      }

      // Pin the tab if it was a temporary preview (single-click opened)
      if (ownTab && !ownTab.isPinned) {
        pinTab(tabId)
      }

      const persistedId = dbConvIdRef.current
      if (persistedId) {
        // Existing-tab path: row already exists, send immediately with the
        // conversation_id pinned so the backend reuses our row instead of
        // creating a duplicate.
        noteInFlight(persistedId)
        lifecycleSend(draft, selectedModeIdArg, {
          folderId,
          conversationId: persistedId,
          // The backend echoes this as the broadcast UserMessage's message_id,
          // so viewers' synthesized user turn dedups against our own optimistic
          // turn by exact id (and never suppresses a different sender's prompt).
          clientMessageId: optimisticTurn.id,
          onTurnInProgress,
          onSendFailed,
          onSendAccepted: settleQueued,
        })
        return
      }

      // New-tab path: create the DB row first, then send with the new id
      // pinned. This prevents the backend's send_prompt_linked from racing
      // us to create its own conversation row. A folderless chat draft creates
      // via createChatConversation (reusing the eager scratch dir) and binds to
      // its hidden chat folder; every other step — the optimistic turn
      // appended above, the inline lifecycleSend, the rollback — is identical to
      // a normal new conversation. This is the whole point of the fix: after the
      // scratch dir exists, chat mode shares the normal send path and never
      // depends on the flush-on-connect queue to deliver its first prompt.
      if (createConversationPendingRef.current) {
        keepInQueue()
        return
      }
      createConversationPendingRef.current = true
      // #650 第 12 次返工：连上了、排队区空着时回车直接发，建会话和发送请求
      // 都要一会儿；这条当场按「在路上」存进这个标签的排队存储，绑上会话时
      // 跟着挪过去，后端收下或放回排队区以后才拿掉。期间刷新读回成失败、带重试。
      // #970：带上这次发送的 clientMessageId（见 mqStampInFlight）。
      queueItemId ??= mqHold(
        draft,
        selectedModeIdArg ?? null,
        optimisticTurn.id,
        firstOfConversation
      )
      const title = promptDraftTitleSeed(draft, sharedT("attachedResources"))
      const chatSend = sendOwnTab?.isChat === true
      const chatExistingDir = sendOwnTab?.workingDir

      void (async () => {
        try {
          let newConversationId: number
          // #650 第 11 次返工：找回的 chat 会话在刷新前的临时目录里时，连接要
          // 换目录重连，这一条不在旧连接上发，放回排队区，连上以后自动发出。
          let movesConnection = false
          // The send's folderId defaults to the active folder; a chat send
          // overrides it with the backend-created hidden chat folder.
          let sendFolderId = folderId
          if (chatSend) {
            // #650：刷新前那次已经建好的行找回来用（见 createOrAdoptDraftConversation）。
            const res = await createOrAdoptDraftConversation(
              {
                tabId,
                chat: true,
                agent: selectedAgent,
                title,
                folderId,
                chatDir: chatExistingDir,
              },
              DRAFT_CREATE_DEPS
            )
            if (res.folder == null || res.folderId == null)
              throw new Error("chat conversation without its folder")
            newConversationId = res.conversationId
            sendFolderId = res.folderId
            dbConvIdRef.current = newConversationId
            // 第 11 次返工：见 sessionIdForBoundDraft。
            const keptSessionId = sessionIdForBoundDraft({
              boundDir: res.folder.path,
              connectionDir: chatExistingDir,
              liveSessionId: sessionIdRef.current,
            })
            if (keptSessionId == null) sessionIdRef.current = null
            movesConnection = res.folder.path !== chatExistingDir
            setExternalId(effectiveConversationId, keptSessionId)
            // Bind the DB id BEFORE the prompt goes out. The mirror effect
            // below also binds, but only after a re-render — this closes that
            // window and covers the unmounted-early return just under it.
            setDbConversationId(effectiveConversationId, newConversationId)
            if (!mountedRef.current) {
              setPendingCleanup(effectiveConversationId, true)
              clearDraftCreateTicket(tabId)
              refreshConversations()
              return
            }
            // Seed allFolders with the hidden chat folder so the tab's new
            // folderId resolves (cwd / active-folder) on the next render. bind
            // reuses the eager scratch dir as workingDir, so the connection's
            // cwd does not move and no reconnect is triggered.
            upsertFolder(res.folder)
            setCreatedConversationId(newConversationId)
            // 第 9 次返工：刷新回来的已绑标签 id 按会话号重新生成，绑之前
            // 就把排队区挪到会话号下，不然按标签那份读不回来。
            moveQueueStorageTo(messageQueueStorageKey(newConversationId))
            bindConversationTab(
              tabId,
              newConversationId,
              selectedAgent,
              title,
              effectiveConversationId,
              res.folderId,
              res.folder.path
            )
          } else {
            newConversationId = (
              await createOrAdoptDraftConversation(
                {
                  tabId,
                  chat: false,
                  agent: selectedAgent,
                  title,
                  folderId,
                  chatDir: null,
                },
                DRAFT_CREATE_DEPS
              )
            ).conversationId
            dbConvIdRef.current = newConversationId
            // Set external ID on the stable virtual session (no migration needed —
            // effectiveConversationId never changes, so the session stays in place).
            // DB persistence of external_id is now backend-driven from
            // send_prompt_linked once the row is linked, so no explicit DB write here.
            setExternalId(effectiveConversationId, sessionIdRef.current ?? null)
            // Bind the DB id BEFORE the prompt goes out (see the chat branch).
            setDbConversationId(effectiveConversationId, newConversationId)
            if (!mountedRef.current) {
              // Component unmounted while creating — mark for deferred cleanup
              // so the background turn_complete handler can clean up later.
              setPendingCleanup(effectiveConversationId, true)
              clearDraftCreateTicket(tabId)
              refreshConversations()
              return
            }
            setCreatedConversationId(newConversationId)
            // 第 9 次返工：刷新回来的已绑标签 id 按会话号重新生成，绑之前
            // 就把排队区挪到会话号下，不然按标签那份读不回来。
            moveQueueStorageTo(messageQueueStorageKey(newConversationId))
            bindConversationTab(
              tabId,
              newConversationId,
              selectedAgent,
              title,
              effectiveConversationId
            )
          }
          clearDraftCreateTicket(tabId)
          // #2450：会话建好之前在输入框里接着打的字交给会话的草稿。
          handOverNewConversationDraft(tabId, newConversationId)
          refreshConversations()
          if (movesConnection) {
            onTurnInProgress()
            return
          }

          // Now that the row exists, kick off the actual prompt with the
          // conversation_id pinned so the backend adopts our row instead of
          // creating a duplicate one.
          noteInFlight(newConversationId)
          lifecycleSend(draft, selectedModeIdArg, {
            folderId: sendFolderId,
            conversationId: newConversationId,
            clientMessageId: optimisticTurn.id,
            onTurnInProgress,
            onSendFailed,
            onSendAccepted: settleQueued,
          })
        } catch (e) {
          console.error("[ConversationTabView] create conversation:", e)
          // A failed create (chat OR normal) must fully restore the pre-send
          // state, not strand the user behind a blank panel:
          //   1. drop the optimistic turn (no ghost stuck in awaiting_persist),
          //   2. return syncState to idle,
          //   3. setHasSentMessage(false) → re-enters welcome mode (otherwise the
          //      welcome screen never returns and the list is empty),
          //   4. keep the message — message-input clears it synchronously on
          //      send. jenny fork: it goes back to the FRONT of the queue
          //      marked failed (attachments included), ahead of anything
          //      queued meanwhile, with a retry button,
          //   5. surface the error on the welcome banner so it isn't silent.
          // #3273：建会话的请求根本没到服务器（断网、代理裸 502/503），和已有
          // 会话的 onSendFailed 一样标成 offline：排队区显示「等待联网」，
          // 联网后自动重发一次（useOfflineSendAutoRetry），不弹「无法创建会话」。
          // 已经是那次自动重发的，照普通失败处理，免得一直重发。
          forgetInFlight()
          lastSentRef.current?.turn.end("send_failed")
          lastSentRef.current = null
          removeOptimisticTurn(effectiveConversationId, optimisticTurn.id)
          setSyncState(effectiveConversationId, "idle")
          setHasSentMessage(false)
          setComposerFocusHandoff(false)
          const autoResend =
            isServerUnreachableError(e) &&
            !wasOfflineAutoRetried(sentQueueItemId)
          mqRequeueFailed(
            draft,
            selectedModeIdArg ?? null,
            autoResend ? "offline" : undefined
          )
          settleQueued()
          if (!autoResend && mountedRef.current) {
            setAgentConnectError(tWelcome("createConversationFailed"))
          }
        } finally {
          createConversationPendingRef.current = false
        }
      })()
    },
    [
      appendOptimisticTurn,
      removeOptimisticTurn,
      mqEnqueue,
      mqRequeueFront,
      openNewConversationTab,
      setBranch,
      tBranch,
      mqRequeueFailed,
      mqSettle,
      mqHold,
      mqStampInFlight,
      failWorktreeStart,
      mqGetQueueLength,
      moveQueueStorageTo,
      bindConversationTab,
      canAutoConnect,
      connectionReady,
      createDraftConversationEarly,
      effectiveConversationId,
      folderId,
      handleFocus,
      retargetConnection,
      hasPersistedConversation,
      lifecycleSend,
      pinTab,
      refreshConversations,
      selectedAgent,
      setDbConversationId,
      setExternalId,
      setPendingCleanup,
      setSyncState,
      sharedT,
      ownTab,
      tWelcome,
      tabId,
      uncertainSends,
      upsertFolder,
      wasOfflineAutoRetried,
    ]
  )

  // Sync handleSend ref for auto-send effect (declared before handleSend)
  useEffect(() => {
    handleSendRef.current = handleSend
  }, [handleSend])

  // #2823 第 2 次返工：挂载时认回了已经开始的会话，绑好后要按它重连（见下）。
  const reattachRecoveredRef = useRef(false)
  // #650 第 5 次返工：刷新回来的草稿标签，刷新前按回车建会话的请求可能已经
  // 在后端建出了行、浏览器没收到会话号。挂载时按票据找回那一行（见
  // `recoverDraftConversation`），找到就当场绑上：标签变成那条会话，排队区
  // 换成按会话号存（消息是失败状态，点重试发进这条会话），新会话页不再带着它。
  // 第 7 次返工：没找到隔一会儿再找；请求没发出去或者一直没有，消息还在就
  // 当场建一条再绑上（人定的：回车后那条会话就是消息的归宿）。
  // 和建会话共用 createConversationPendingRef 的单飞，找的时候点重试不会另建。
  // 只在挂载时跑一次：之后的建会话各自会找回。
  useEffect(() => {
    if (dbConvIdRef.current != null) return
    if (pendingWorktree) return
    if (createConversationPendingRef.current) return
    createConversationPendingRef.current = true
    void (async () => {
      try {
        const res = await recoverDraftConversation(tabId, DRAFT_CREATE_DEPS, {
          // 第 7 次返工：找不到那次建出来的行时，消息还在才当场建。刚挂载时
          // 排队区还没从存储读回来，看存储里这个标签那份。
          hasQueued: () =>
            messageQueue.getQueueLength() > 0 ||
            readStoredQueue(draftMessageQueueStorageKey(tabId)).length > 0,
        })
        if (!res || dbConvIdRef.current != null || !mountedRef.current) return
        dbConvIdRef.current = res.conversationId
        setDbConversationId(effectiveConversationId, res.conversationId)
        // #2823 第 2 次返工：退出前消息已经送到、会话已经开始的，标签接回这条
        // 会话：会话号用它自己的（不留草稿新连上的那个），读它的内容（虚拟 id
        // 不会自己去读，按上面绑好的会话号读），排队区才能按内容认出已送到。
        // 连接的目录没变（普通会话，或 chat 的目录正好一样）时自动连接不会重连，
        // 绑好后由下面那个 effect 断开草稿的新连接、按这条会话重连。
        const started = res.started
        if (started) {
          sessionIdRef.current = null
          setExternalId(effectiveConversationId, started.externalId)
          reattachRecoveredRef.current =
            res.folder == null ||
            res.folder.path === workingDirForConnectionRef.current
        }
        // #2823 第 1 次返工（PR 返工）：认回没收过消息的、当场补建的也要读：
        // 虚拟 id 不会自己去读，读不到详情，排队区就认不出「会话确定是空的」，
        // 退出前那条确定没发出去的第一句不会自动发出（见 deliveryConfirmedEmpty）。
        refetchDetail(effectiveConversationId)
        if (res.folder != null && res.folderId != null) {
          // 第 11 次返工：刷新后草稿换了临时目录、连上了新会话，找回的会话在
          // 刷新前的目录里：绑上后连接换目录重连，不留新目录里的会话号。
          const keptSessionId = sessionIdForBoundDraft({
            boundDir: res.folder.path,
            connectionDir: workingDirForConnectionRef.current,
            liveSessionId: sessionIdRef.current,
          })
          if (keptSessionId == null) sessionIdRef.current = null
          if (!started) setExternalId(effectiveConversationId, keptSessionId)
          upsertFolder(res.folder)
          setCreatedConversationId(res.conversationId)
          // 第 9 次返工：刷新回来的已绑标签 id 按会话号重新生成，绑之前
          // 就把排队区挪到会话号下，不然按标签那份读不回来。
          moveQueueStorageTo(messageQueueStorageKey(res.conversationId))
          bindConversationTab(
            tabId,
            res.conversationId,
            res.agent,
            res.title,
            effectiveConversationId,
            res.folderId,
            res.folder.path
          )
        } else {
          setCreatedConversationId(res.conversationId)
          // 第 9 次返工：刷新回来的已绑标签 id 按会话号重新生成，绑之前
          // 就把排队区挪到会话号下，不然按标签那份读不回来。
          moveQueueStorageTo(messageQueueStorageKey(res.conversationId))
          bindConversationTab(
            tabId,
            res.conversationId,
            res.agent,
            res.title,
            effectiveConversationId
          )
        }
        clearDraftCreateTicket(tabId)
        if (holdsFocus(welcomeComposerRef.current))
          setComposerFocusHandoff(true)
        setHasSentMessage(true)
        handOverNewConversationDraft(tabId, res.conversationId)
        refreshConversations()
      } catch (e) {
        console.error("[ConversationTabView] recover draft conversation:", e)
      } finally {
        createConversationPendingRef.current = false
        if (mountedRef.current) setDraftRecoveryDone(true)
      }
    })()
    // 只在挂载时跑一次（见上）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // #2823 第 2 次返工：挂载时认回了已经开始的会话、连接目录又没变的，绑好以后
  // （会话号、会话 id 都换成那条会话的了）断开草稿那条新连接，按这条会话重连：
  // 接上服务器上还在跑的那一轮，或者按会话号续上原来的上下文。还没连过的
  // 标签不用管，等它自己连时用的已经是这条会话的参数。
  useEffect(() => {
    if (!reattachRecoveredRef.current || dbConversationId == null) return
    reattachRecoveredRef.current = false
    const status = connStatusRef.current
    if (status == null || status === "disconnected") return
    void forceReconnect()
  }, [dbConversationId, forceReconnect])

  // "Fork from here": fork at a rendered assistant turn, sending nothing. The
  // ONLY fork entry point — the composer's fork-and-send was removed once this
  // existed, since the tail is just one of the turns this can be aimed at.
  //
  // No draft is at stake, so a failure is simply reported: the session is
  // untouched and the same click can be retried, or aimed elsewhere.
  //
  // Which turns the agent can actually name is the backend's call
  // (`resolve_fork_point`): a turn it cannot name forks at the tail rather than
  // failing, so this never has to reason about per-agent identity.
  //
  // Liveness is read off `connStatusRef` rather than captured: this callback is
  // handed to every rendered reply, so taking `connStatus` as a dependency
  // would swap its identity at both ends of every turn and re-render the whole
  // mounted transcript window for nothing. The ref is also the fresher answer
  // at click time.
  const handleForkFromTurn = useCallback(
    async (turnId: string) => {
      const connectionId = conn.connectionId
      if (!connectionId || connStatusRef.current !== "connected") return
      try {
        const { forkedConversationId } = await acpFork(
          connectionId,
          dbConvIdRef.current,
          folderId,
          turnId
        )
        // #2592：原会话的行不动（编号、分享、留言都留在它上面），分叉是后端新插
        // 的一行，连接已经改挂到它上面。侧栏拉一遍新行，再把这个标签换成分叉；
        // 原会话的排队区和输入框草稿留在原会话名下。
        refreshConversations()
        switchTabToFork({
          tabId,
          folderId,
          forkedConversationId,
          agentType: selectedAgent,
        })
      } catch (err) {
        // A turn in flight is transient here, not a failure to report as one —
        // there is no draft to re-queue, so say so and let the user retry.
        // #2493：只有后端内部原文（数据库报错这类）的失败换成固定文案，原文只进控制台。
        if (
          !(err instanceof TurnBusyError) &&
          forkFailureReason(err).kind === "unexplained"
        ) {
          console.error("[ConversationDetail] fork failed:", err)
        }
        notify({
          level: "error",
          key: `fork-failed:${connectionId}`,
          title:
            err instanceof TurnBusyError
              ? t("forkSessionBusy")
              : forkFailureTitle(err, {
                  unexplained: coworkT("forkFailedUnexplained"),
                  said: (error) => t("forkSessionFailed", { error }),
                }),
        })
      }
    },
    [
      conn.connectionId,
      coworkT,
      folderId,
      refreshConversations,
      selectedAgent,
      t,
      tabId,
    ]
  )

  /** Stop one AIR async task. Returns the adapter's verdict so the row can
   *  release its button; `false` (the adapter declined) is reported, because
   *  nothing else would tell the user their click did nothing — a successful
   *  stop announces itself by the row disappearing. */
  const handleStopAsyncTask = useCallback(
    async (taskId: string) => {
      const connectionId = conn.connectionId
      if (!connectionId) return false
      try {
        const stopped = await acpStopAsyncTask(connectionId, taskId)
        if (!stopped) {
          notify({
            level: "warning",
            key: `async-task-stop:${connectionId}:${taskId}`,
            title: tAsyncTasks("stopDeclined"),
          })
        }
        return stopped
      } catch (err) {
        notify({
          level: "error",
          key: `async-task-stop:${connectionId}:${taskId}`,
          title: tAsyncTasks("stopFailed", {
            error: err instanceof Error ? err.message : String(err),
          }),
        })
        return false
      }
    },
    [conn.connectionId, tAsyncTasks]
  )

  // #369：点过「继续」的那次打断（记 `interrupted_at`），提示马上收起，不等
  // 服务器回状态；以后又被打断一次（时间不同）照样再出。
  const tInterruptedTurn = useTranslations("Folder.chat.interruptedTurn")
  const [continuedInterruptedAt, setContinuedInterruptedAt] = useState<
    string | null
  >(null)
  const showInterruptedTurn =
    rowInterruptedAt != null && rowInterruptedAt !== continuedInterruptedAt
  /** 「继续」就是一次普通发送：发一句固定的话，让智能体先检查再接着做。 */
  const handleContinueInterrupted = useCallback(() => {
    setContinuedInterruptedAt(rowInterruptedAt)
    const text = tInterruptedTurn("prompt")
    handleSend({
      blocks: [{ type: "text", text }],
      displayText: text,
    })
  }, [handleSend, rowInterruptedAt, tInterruptedTurn])

  /** Turn Claude Code's Remote Control off the way the user would: by sending
   *  `/remote-control off`, which the adapter answers itself. */
  const handleRemoteControlOff = useCallback(() => {
    const command = "/remote-control off"
    handleSend({
      blocks: [{ type: "text", text: command }],
      displayText: command,
    })
  }, [handleSend])

  const handleOpenAgentsSettings = useCallback(() => {
    openSettingsWindow("agents", { agentType: selectedAgent }).catch((err) => {
      console.error(
        "[ConversationTabView] failed to open settings window:",
        err
      )
    })
  }, [selectedAgent])

  // Manual agent switch only updates local draft state. The single source of
  // truth for (dis)connecting is `useConnectionLifecycle`'s auto-connect
  // effect: when `selectedAgent` changes, the hook re-fires `connect()`,
  // which internally disconnects the old agent's connection at the same
  // contextKey before creating the new one (acp-connections-context.tsx).
  // Doing the disconnect+reconnect here too would race the lifecycle path:
  // a late-returning disconnect would dispatch CONNECTION_REMOVED by
  // contextKey and wipe the new connection's frontend state, leaving a
  // backend orphan.
  const handleAgentSelect = useCallback(
    (nextAgentType: AgentType) => {
      if (nextAgentType === selectedAgentRef.current) return
      if (dbConvIdRef.current) return

      setDraftAgentType(nextAgentType)
      setModeId(null)
      setAgentConnectError(null)
      // Real user click — clear the provisional flag so TabProvider's
      // correction effect leaves this tab alone.
      confirmDraftAgent(tabId, nextAgentType)
    },
    [confirmDraftAgent, tabId]
  )

  // AgentSelector auto-fallback: the requested default agent was missing
  // or unavailable, so it picked a substitute on its own. Sync local UI
  // state (so the connection points at the right agent immediately) but
  // mark the tab as still provisional — TabProvider's correction effect
  // will re-resolve against the folder's saved default once all three
  // hydration gates are open, and overwrite this substitute if needed.
  const handleAgentFallback = useCallback(
    (nextAgentType: AgentType) => {
      if (nextAgentType === selectedAgentRef.current) return
      if (dbConvIdRef.current) return

      setDraftAgentType(nextAgentType)
      setModeId(null)
      setAgentConnectError(null)
      setDraftAgentFromFallback(tabId, nextAgentType)
    },
    [setDraftAgentFromFallback, tabId]
  )

  const handleModeChange = useCallback(
    (newModeId: string) => {
      setModeId(newModeId)
      // Persist mode selection to localStorage immediately. Use effectiveModes
      // (reconciled to selectedAgent) rather than the raw connection modes, so a
      // mode change made during a cross-agent switch window can't save the
      // previous agent's mode shape under the selected agent.
      if (effectiveModes) {
        saveModePreference(selectedAgent, {
          ...effectiveModes,
          current_mode_id: newModeId,
        })
      }
    },
    [effectiveModes, selectedAgent]
  )

  const handleAnswerQuestion = useCallback(
    (answer: string) => {
      if (connStatus !== "connected") return
      const optimisticTurn: MessageTurn = {
        id: `optimistic-${randomUUID()}`,
        role: "user",
        blocks: [{ type: "text", text: answer }],
        timestamp: new Date().toISOString(),
      }
      const draft: PromptDraft = {
        blocks: [{ type: "text", text: answer }],
        displayText: answer,
      }
      appendOptimisticTurn(
        effectiveConversationId,
        optimisticTurn,
        optimisticTurn.id
      )
      setSendSignal((prev) => prev + 1)
      setSyncState(effectiveConversationId, "awaiting_persist")
      lifecycleSend(draft, null, {
        clientMessageId: optimisticTurn.id,
        // Rejected because a turn was already in flight — roll back the
        // optimistic turn and re-queue so it isn't stranded or lost.
        onTurnInProgress: () => {
          lastFlushBounceAtRef.current = Date.now()
          removeOptimisticTurn(effectiveConversationId, optimisticTurn.id)
          // A direct answer (never dequeued from the queue) re-queues at the
          // TAIL — it was sent after any already-queued items, so FIFO keeps it
          // behind them. (Only the auto-flush path, whose draft WAS the head,
          // re-queues at the front.)
          mqEnqueue(draft, null)
        },
        // Any other failure: settle the optimistic state (the lifecycle hook
        // already toasted). No re-queue — deterministic failures would loop.
        onSendFailed: () => {
          removeOptimisticTurn(effectiveConversationId, optimisticTurn.id)
        },
      })
    },
    [
      appendOptimisticTurn,
      removeOptimisticTurn,
      mqEnqueue,
      connStatus,
      effectiveConversationId,
      lifecycleSend,
      setSyncState,
    ]
  )

  // Answer a blocking multiple-choice `ask_user_question`. Routes straight to
  // the dedicated answer endpoint (NOT a prompt) so it resolves the parked tool
  // call; the backend broadcasts `question_resolved` to clear the card on every
  // client.
  const handleAnswerAskQuestion = useCallback(
    (questionId: string, answer: QuestionAnswer) =>
      acpActions.answerQuestion(tabId, questionId, answer),
    [acpActions, tabId]
  )

  // Grok `exit_plan_mode` approval: resolve the blocked ext request. The backend
  // broadcasts `plan_approval_resolved` to clear the card on every client.
  //
  // "Request changes" is special. Grok discards the reply `feedback` on the
  // keep-planning path (confirmed against 0.2.111 — only `approved`/`abandoned`
  // consume it), and its own TUI instead delivers the revision notes as a
  // follow-up user turn (`s` moves focus to the prompt). Mirror that: after
  // resolving keep-planning, send the notes as a normal prompt so Grok — still
  // in plan mode — revises and re-presents the plan. The send path queues the
  // prompt if the keep-planning turn is still winding down, then flushes when
  // idle (same optimistic-turn + re-queue dance as `handleAnswerQuestion`).
  const handleAnswerPlanApproval = useCallback(
    (approvalId: string, answer: PlanApprovalAnswer) => {
      const result = acpActions.answerPlanApproval(tabId, approvalId, answer)
      const notes = answer.feedback?.trim()
      if (
        answer.decision === "request_changes" &&
        notes &&
        connStatus === "connected"
      ) {
        const optimisticTurn: MessageTurn = {
          id: `optimistic-${randomUUID()}`,
          role: "user",
          blocks: [{ type: "text", text: notes }],
          timestamp: new Date().toISOString(),
        }
        const draft: PromptDraft = {
          blocks: [{ type: "text", text: notes }],
          displayText: notes,
        }
        appendOptimisticTurn(
          effectiveConversationId,
          optimisticTurn,
          optimisticTurn.id
        )
        setSendSignal((prev) => prev + 1)
        setSyncState(effectiveConversationId, "awaiting_persist")
        lifecycleSend(draft, null, {
          clientMessageId: optimisticTurn.id,
          // Rejected because the keep-planning turn was still in flight — roll
          // back the optimistic turn and re-queue at the tail so it isn't lost.
          onTurnInProgress: () => {
            lastFlushBounceAtRef.current = Date.now()
            removeOptimisticTurn(effectiveConversationId, optimisticTurn.id)
            mqEnqueue(draft, null)
          },
          // Any other failure: settle the optimistic state (the lifecycle
          // hook already toasted). No re-queue — deterministic failures loop.
          onSendFailed: () => {
            removeOptimisticTurn(effectiveConversationId, optimisticTurn.id)
          },
        })
      }
      return result
    },
    [
      acpActions,
      tabId,
      connStatus,
      appendOptimisticTurn,
      removeOptimisticTurn,
      mqEnqueue,
      effectiveConversationId,
      lifecycleSend,
      setSyncState,
    ]
  )

  // Queue edit flow: derive editing draft text from queue state
  const editingQueueDraftText = useMemo(() => {
    if (!mqEditingItemId) return null
    const item = msgQueue.find((m) => m.id === mqEditingItemId)
    return item?.draft.displayText ?? null
  }, [mqEditingItemId, msgQueue])

  // The editing item's full blocks, so the composer can restore inline badges +
  // attachments (not just the display text) when re-opening a queued message.
  const editingQueueDraftBlocks = useMemo(() => {
    if (!mqEditingItemId) return null
    const item = msgQueue.find((m) => m.id === mqEditingItemId)
    return item?.draft.blocks ?? null
  }, [mqEditingItemId, msgQueue])

  const handleQueueEdit = useCallback(
    (id: string) => {
      mqStartEditing(id)
    },
    [mqStartEditing]
  )

  const handleQueueCancelEdit = useCallback(() => {
    mqCancelEditing()
  }, [mqCancelEditing])

  const handleSaveQueueEdit = useCallback(
    (draft: PromptDraft) => {
      if (mqEditingItemId) {
        mqUpdateItem(mqEditingItemId, draft)
      }
    },
    [mqEditingItemId, mqUpdateItem]
  )

  const showDraftHeader = !hasPersistedConversation && !hasSentMessage
  const isWelcomeMode = showDraftHeader

  const handleQuickAction = useCallback((payload: ComposerInjectContent) => {
    setComposerInject(payload)
  }, [])

  const handleComposerInjectConsumed = useCallback(() => {
    setComposerInject(null)
  }, [])

  // Quote a transcript selection into the composer. A fresh object every time so
  // quoting the same passage twice still re-fires the composer's inject effect.
  const handleQuoteSelection = useCallback((selected: string) => {
    const quoted = buildQuotedMarkdown(selected)
    if (!quoted) return
    setComposerInject({ text: quoted, mode: "append" })
  }, [])

  /**
   * "Ask about this selection": start a SEPARATE conversation for the question
   * rather than appending to this one, so a side question doesn't derail (or
   * pollute the context of) the thread the user is reading.
   *
   * The new conversation is pinned to THIS conversation's agent — the answer is
   * a continuation of what that agent just said, so handing it to whichever
   * agent the folder happens to default to would be wrong. Working dir and
   * folder are inherited too, so the question lands in the same workspace.
   *
   * The composed prompt is parked against the draft tab rather than sent from
   * here: that tab still has to spawn/connect its agent, and only its own panel
   * can do the sending. See {@link parkAskSelectionPrompt}.
   */
  // Depends on the folder's ID, not the folder OBJECT: branch polling rewrites
  // that row regularly, and this handler has to stay referentially stable (it is
  // a MessageListView prop).
  const askFolderId = folder?.id ?? null
  const canAskSelection = askFolderId != null && workingDirForConnection != null
  const handleAskSelection = useCallback(
    (selected: string, question: string) => {
      if (askFolderId == null || workingDirForConnection == null) return
      const target = openNewConversationTab(
        askFolderId,
        workingDirForConnection,
        { targetGroup: groupId, forceAgent: selectedAgent }
      )
      // Park against the identity the store PROMISED that tab, not against what
      // it looks like right now — reusing a draft from another folder/agent
      // retargets it asynchronously, and the prompt must not be taken until
      // that has landed.
      parkAskSelectionPrompt(target.tabId, {
        prompt: buildAskPrompt(selected, question),
        agentType: target.agentType,
        folderId: target.folderId,
      })
    },
    [
      askFolderId,
      groupId,
      openNewConversationTab,
      selectedAgent,
      workingDirForConnection,
    ]
  )

  // Receiving end of the hand-off above, for asks aimed at THIS tab. Draining on
  // mount covers a brand-new draft tab; the event covers the case where the
  // target draft tab was already open (each split group keeps one, and inactive
  // tabs stay mounted). The prompt goes into the message queue rather than
  // straight out: a just-opened draft is still connecting, and the queue is
  // exactly the "send as soon as the agent is live" path — with the question
  // visible above the composer, and recoverable by hand, if it never connects.
  //
  // `selectedAgent` and `folderId` are BOTH the match key and the dependencies:
  // a prompt aimed at a reused draft stays parked until that draft's pending
  // retarget lands, and the identity change is exactly what re-runs this and
  // releases it. Without that, a still-connected draft on the previous
  // folder/agent would drain and auto-flush the question to the wrong agent —
  // its own readiness checks can't see the difference, because in that window
  // the tab is self-consistently the OLD one.
  useEffect(() => {
    const drain = () => {
      const prompts = consumeAskSelectionPrompts(tabId, {
        agentType: selectedAgent,
        folderId,
      })
      for (const text of prompts) {
        // `adoptSendTimeMode`: this tab has no modes yet (it is still
        // connecting), so the flush stamps the resolved one when it sends.
        mqEnqueue(
          { blocks: [{ type: "text", text }], displayText: text },
          null,
          { adoptSendTimeMode: true }
        )
      }
    }
    drain()
    const onParked = (event: Event) => {
      const detail = (event as CustomEvent<AskSelectionParkedDetail>).detail
      if (detail?.tabId !== tabId) return
      drain()
    }
    window.addEventListener(ASK_SELECTION_PARKED_EVENT, onParked)
    return () =>
      window.removeEventListener(ASK_SELECTION_PARKED_EVENT, onParked)
  }, [folderId, mqEnqueue, selectedAgent, tabId])

  // CoTeam「让我的智能体接着做」（#1235 第 7 行）：只读视图给这个草稿存了一句
  // 预填的话，放进输入框，不进排队区、不发送，用户补完自己点发送。只读视图
  // 开的是空白草稿（freshDraft），所以整段替换：同一个草稿收到两次时只留最后
  // 那句，不叠两句。
  const handleContinuePrompt = useCallback((text: string) => {
    setComposerInject({ text, mode: "replace" })
  }, [])
  useContinuePromptDrain(
    tabId,
    { agentType: selectedAgent, folderId },
    handleContinuePrompt
  )

  // #2182「用其他智能体从此处继续」：在某条回复上选了别的智能体，在同一个
  // 项目、同一个目录（工作树）里开一个那个智能体的空白草稿，把原会话到这条
  // 回复为止的记录整理成交接文字放进它的输入框（和「让我的智能体接着做」同一
  // 条交接路），用户看过、补一句再发。原会话不动；交接文字里带原会话的链接，
  // 新会话里点了能跳回来。记录在点的那一刻从时间线上取。
  const continueAgents = useMemo(
    () =>
      acpAgents
        .filter(
          (a) => a.enabled && a.available && a.agent_type !== selectedAgent
        )
        .map((a) => ({
          agentType: a.agent_type,
          name: getAgentLabel(a.agent_type),
        })),
    [acpAgents, selectedAgent]
  )
  const handleContinueFromTurn = useCallback(
    (turnId: string, agentType: AgentType) => {
      const convId = dbConvIdRef.current
      if (askFolderId == null || workingDirForConnection == null) return
      if (convId == null) return
      const title =
        useConversationRuntimeStore
          .getState()
          .byConversationId.get(effectiveConversationId)?.detail?.summary
          .title || String(convId)
      startAgentHandoff({
        turns: getTimelineTurns(effectiveConversationId).map((e) => e.turn),
        upToTurnId: turnId,
        conversationId: convId,
        labels: {
          intro: tMessageList("handoffIntro", {
            title,
            agent: getAgentLabel(selectedAgent),
          }),
          user: tMessageList("handoffUser"),
          reply: tMessageList("handoffReply"),
          truncated: (count) => tMessageList("handoffTruncated", { count }),
          outro: tMessageList("handoffOutro"),
        },
        agentType,
        openDraft: (forceAgent) =>
          openNewConversationTab(askFolderId, workingDirForConnection, {
            targetGroup: groupId,
            forceAgent,
            freshDraft: true,
          }),
      })
    },
    [
      askFolderId,
      effectiveConversationId,
      groupId,
      openNewConversationTab,
      selectedAgent,
      tMessageList,
      workingDirForConnection,
    ]
  )

  const canShowDetailErrorActions =
    hasPersistedConversation && dbConversationId != null && !!folder
  const handleReloadDetail = useCallback(() => {
    if (dbConversationId == null) return
    // Clear the ACP load failure so canAutoConnect re-enables and the next
    // auto-connect attempt is allowed to retry session/load. The mirror
    // effect above syncs this back into the runtime session as null.
    if (acpLoadError) {
      acpActions.clearAcpLoadError(tabId)
    }
    refetchDetail(dbConversationId)
  }, [acpActions, acpLoadError, dbConversationId, refetchDetail, tabId])
  // Open (or re-activate) the singleton draft tab BEFORE closing the failing
  // tab. closeTab auto-creates a replacement draft when it removes the last
  // tab, and `openNewConversationTab` reads `rawTabsRef.current` which
  // wouldn't yet reflect either pending update if we closed first — the
  // singleton check would miss the replacement and we'd end up with two
  // drafts. Doing it in this order means the second `setTabs` (closeTab)
  // runs against the result of the first.
  const handleOpenNewSession = useCallback(() => {
    if (!folder) return
    // Retry-from-error: user wants a fresh draft in the same conversation
    // context, so inherit the active tab's agent when the folder has no
    // pinned default.
    openNewConversationTab(folder.id, workingDirForConnection ?? folder.path, {
      inheritFromActive: true,
    })
    closeTab(tabId)
  }, [closeTab, folder, openNewConversationTab, tabId, workingDirForConnection])

  // Some load failures come with a shell command that undoes them (today:
  // `codex unarchive <id>`). The banner names it in prose, but prose here is
  // one ellipsized line — so offer the exact string as a copy action too,
  // rather than asking the user to retype a session id they may not even be
  // able to see. Read off the connection, which is where the connections
  // layer parks it beside the localized message.
  const recoveryCommand = conn.loadErrorCommand
  const [commandCopied, setCommandCopied] = useState(false)
  const copiedResetRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (copiedResetRef.current) clearTimeout(copiedResetRef.current)
    },
    []
  )
  const handleCopyRecoveryCommand = useCallback(async () => {
    if (!recoveryCommand) return
    const ok = await copyTextToClipboard(recoveryCommand)
    if (!ok) return
    setCommandCopied(true)
    if (copiedResetRef.current) clearTimeout(copiedResetRef.current)
    copiedResetRef.current = setTimeout(() => setCommandCopied(false), 1500)
  }, [recoveryCommand])

  // A session/load failure no longer hijacks the whole message area (the
  // transcript stays readable — see message-list-view's blockingLoadError);
  // instead the failure lands here, as a banner docked where the composer
  // sits, carrying the same Reload / New session recovery actions. Persisted
  // conversations only: drafts never session/load.
  const acpLoadErrorBanner =
    hasPersistedConversation && acpLoadError ? (
      // `flex-wrap` + a message floor, because the actions are all `shrink-0`
      // and the row has no other give: without them a third action pushes the
      // message to zero width and shoves "New conversation" outside the
      // banner (measured: 34-172px past the edge at 320-384px, worse in
      // French/German). Wrapping costs a second row only when the panel is
      // actually too narrow — at >=700px this lays out exactly as before.
      <div
        role="alert"
        className="flex w-full flex-wrap items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
      >
        <AlertCircle aria-hidden="true" className="h-4 w-4 shrink-0" />
        <span
          className="min-w-40 flex-1 overflow-hidden text-ellipsis whitespace-nowrap"
          title={acpLoadError}
        >
          {acpLoadError}
        </span>
        {/* Deliberately outside `canShowDetailErrorActions`: that gate exists
            because Reload refetches the DB detail and New session opens a tab
            in the folder, so both need a conversation id and a folder. Copying
            a string needs neither — withholding the one recovery the user can
            still act on would be the wrong call. */}
        {recoveryCommand && (
          <button
            type="button"
            onClick={handleCopyRecoveryCommand}
            title={recoveryCommand}
            className="flex shrink-0 items-center gap-1 rounded border border-destructive/40 px-2 py-0.5 font-medium transition-colors hover:bg-destructive/10"
          >
            {commandCopied ? (
              <Check aria-hidden="true" className="h-3 w-3" />
            ) : (
              <Copy aria-hidden="true" className="h-3 w-3" />
            )}
            {commandCopied
              ? tMessageList("errorActionCommandCopied")
              : tMessageList("errorActionCopyCommand")}
          </button>
        )}
        {canShowDetailErrorActions && (
          <>
            <button
              type="button"
              onClick={handleReloadDetail}
              disabled={detailLoading}
              aria-busy={detailLoading}
              className="flex shrink-0 items-center gap-1 rounded border border-destructive/40 px-2 py-0.5 font-medium transition-colors hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-50"
            >
              {detailLoading ? (
                <Loader2 aria-hidden="true" className="h-3 w-3 animate-spin" />
              ) : (
                <RefreshCw aria-hidden="true" className="h-3 w-3" />
              )}
              {tMessageList("errorActionReload")}
            </button>
            <button
              type="button"
              onClick={handleOpenNewSession}
              className="flex shrink-0 items-center gap-1 rounded border border-destructive/40 px-2 py-0.5 font-medium transition-colors hover:bg-destructive/10"
            >
              <Plus aria-hidden="true" className="h-3 w-3" />
              {tMessageList("errorActionNewSession")}
            </button>
          </>
        )}
      </div>
    ) : null

  // Goal pause/clear is a live, owner-only action, so decide availability once
  // here (where the connection is owned) rather than in the deep goal card.
  // `null` when the session isn't live or the user is a viewer → the card hides
  // its buttons. Codex is the only agent that produces goal cards, so no
  // agent-type gate is needed. Provided only around the main panel's list; the
  // read-only sub-agent dialog renders its own MessageListView with no provider.
  // The adapter's ADVERTISED goal-control vocabulary (fail-closed: no
  // controls until the snapshot for this exact connectionId reports a known
  // one — see `useAdvertisedGoalActions`). `connStatus` is what brings the
  // hook back for a second read: a brand-new conversation hands us its
  // connection id while `initialize` is still in flight, and the vocabulary
  // isn't decided until that response lands.
  const goalActions = useAdvertisedGoalActions(conn.connectionId, connStatus)

  // #2101: any surface of this user, not just the one that spawned the agent.
  const goalControlAllowed = canControlConnection(conn)
  const goalControlValue = useMemo<GoalControlValue>(() => {
    const live =
      goalControlAllowed &&
      (connStatus === "connected" || connStatus === "prompting")
    return {
      onGoalControl: live
        ? (action) => acpActions.goalControl(tabId, action)
        : null,
      actions: goalActions,
    }
  }, [goalControlAllowed, connStatus, acpActions, tabId, goalActions])

  // AIR session-failure recovery actions — the buttons on a failed turn's
  // notification (the provider raises it; this view answers it). `retry`
  // re-submits the LAST user prompt through the message queue — same
  // mechanism as the live-feedback resend fallback: enqueue survives the
  // turn-end status race and flushes as soon as the connection can take a
  // prompt, so the retry is never silently dropped. `login` opens the settings
  // window on this agent's page (auth lives there) — a `router.push` would
  // swap the workspace itself for the settings route; `new_session` reuses
  // the load-error banner's fresh-draft path.
  const tSessionFailure = useTranslations("Folder.chat.sessionFailure")
  const detailTurns = detail?.turns
  const handleSessionFailureAction = useCallback(
    (action: SessionFailureAction) => {
      switch (action) {
        case "retry": {
          // Prompt text source: the runtime TIMELINE first — it is what the
          // user sees, and a failed turn's prompt lives there as an
          // optimistic/promoted turn even when the persisted detail is stale
          // (field report 2026-08-16: after a network-drop terminal failure
          // the detail had no user turn yet, so retry read null and silently
          // did nothing). Persisted detail is the fallback for a conversation
          // whose runtime session was evicted.
          const text =
            lastUserPromptText(
              getTimelineTurns(effectiveConversationId).map((e) => e.turn)
            ) ?? lastUserPromptText(detailTurns)
          if (!text) {
            // Nothing resendable is a dead end for this action — say so
            // instead of swallowing the click.
            toast.warning(tSessionFailure("retryUnavailable"))
            return
          }
          mqEnqueue(
            { blocks: [{ type: "text", text }], displayText: text },
            selectedModeId
          )
          break
        }
        case "login":
          // Cowork fork: the portal's AI accounts when it manages this
          // agent's credentials (#158), else the agent's settings page.
          openAgentSignIn(selectedAgent)
          break
        case "new_session":
          handleOpenNewSession()
          break
      }
    },
    [
      effectiveConversationId,
      detailTurns,
      mqEnqueue,
      selectedModeId,
      selectedAgent,
      handleOpenNewSession,
      tSessionFailure,
    ]
  )
  // Offered to this session's failure notifications while the view is
  // mounted (see `AcpActionsValue.registerSessionFailureActions`). Any surface
  // of this user with a live connection (#2101) — mirrors the goal-control
  // gate; only a delegation child is left out.
  const canRecoverSession = canControlConnection(conn)
  useEffect(() => {
    if (!canRecoverSession) return
    return acpActions.registerSessionFailureActions(
      tabId,
      handleSessionFailureAction
    )
  }, [acpActions, canRecoverSession, handleSessionFailureAction, tabId])

  // Closing a strip is client-local (it only resolves the record in this
  // client's projection), so unlike the recovery actions it is offered to
  // viewers too — see `AcpActionsValue.dismissSessionFailure`.
  const handleSessionFailureDismiss = useCallback(
    (ids: string[]) => {
      acpActions.dismissSessionFailures(tabId, ids)
    },
    [acpActions, tabId]
  )

  // The docked composer is the only place a quote can land, so the selection
  // bubble offers "quote" exactly when that composer is on screen (see
  // `hideInput` below). Without a composer the inject would never be consumed
  // and the action would silently do nothing.
  const composerAvailable = !isWelcomeMode && !acpLoadError

  // Arrow-key history source: read lazily when the user actually steps into
  // history, so streaming tokens neither recompute it nor re-render the panel.
  const getSentHistory = useCallback(
    () =>
      userPromptHistory(
        getTimelineTurns(effectiveConversationId).map((entry) => entry.turn)
      ),
    [effectiveConversationId]
  )

  // Which tool call a pending approval is about, so the activity timeline can
  // mark that step as waiting on the user; whether any blocking prompt is
  // open, so a live reply stops saying its agent is at work; and how the
  // connection's answered approvals went, for the chips on their rows.
  const awaitingToolCallId = extractPermissionToolCallId(
    conn.pendingPermission?.tool_call
  )
  const awaitingUser = blockingPrompts(conn) !== null
  const approvals = conn.toolApprovals
  const activityLive = useMemo(
    () => ({ awaitingToolCallId, awaitingUser, approvals }),
    [awaitingToolCallId, awaitingUser, approvals]
  )

  // The work this connection has running beyond the turn, for the "N running"
  // chip on the live activity row. The stop is for any surface of this user with
  // a live connection (#2101) — same gate as the failure actions.
  const canStopAsyncTask = canControlConnection(conn)
  const runsAgentName = getAgentLabel(selectedAgent)
  const liveRuns = useMemo<LiveRunsSource>(
    () => ({
      connectionId: conn.connectionId,
      asyncTasks: conn.asyncTasks,
      backgroundTasks: conn.backgroundTasks,
      delegatedChildren: conn.delegatedChildren,
      onStopAsyncTask: canStopAsyncTask ? handleStopAsyncTask : undefined,
      agentName: runsAgentName,
    }),
    [
      conn.connectionId,
      conn.asyncTasks,
      conn.backgroundTasks,
      conn.delegatedChildren,
      canStopAsyncTask,
      handleStopAsyncTask,
      runsAgentName,
    ]
  )

  const messageListNode = (
    <GoalControlProvider value={goalControlValue}>
      <ActivityLiveProvider value={activityLive}>
        <TurnErrorRetryProvider value={lostTurnRetry}>
          <MessageListView
            conversationId={effectiveConversationId}
            imageRoot={workingDirForConnection ?? null}
            agentType={selectedAgent}
            availableCommands={connectionCommands}
            connStatus={connStatus}
            isActive={isActive}
            sendSignal={sendSignal}
            detailLoading={detailLoading}
            detailError={detailError}
            acpLoadError={acpLoadError}
            hideEmptyState={!hasPersistedConversation || hasSentMessage}
            // The conversation page's navigator, plan and sub-agents show in the
            // Session Details side panel rather than over the messages.
            insightsInSidebar
            liveRuns={liveRuns}
            onReload={
              canShowDetailErrorActions ? handleReloadDetail : undefined
            }
            onNewSession={
              canShowDetailErrorActions ? handleOpenNewSession : undefined
            }
            onQuoteSelection={
              composerAvailable ? handleQuoteSelection : undefined
            }
            // Asking opens its own conversation, so it needs a folder to open it in
            // rather than a usable composer here — a transcript whose composer is
            // blocked (session/load failure) can still spawn the question elsewhere.
            onAskSelection={canAskSelection ? handleAskSelection : undefined}
            // Fork carries no draft, so — unlike a send — a non-empty queue is
            // not at risk of being jumped and needs no guard here. A turn in
            // flight is still rejected, by the backend, which is the only place
            // that can see it without racing.
            //
            // "prompting" belongs on this side of the gate (same shape as the
            // goal-control gate above): this answers "can this surface fork at
            // all", and a turn in flight is a passing "not right now" that the
            // view greys the button out for. Dropping the handler instead made
            // every reply's fork icon disappear for the length of each reply.
            // `handleForkFromTurn` re-checks liveness at click time.
            onForkFromTurn={
              (connStatus === "connected" || connStatus === "prompting") &&
              hasPersistedConversation &&
              conn.supportsFork
                ? handleForkFromTurn
                : undefined
            }
            // 换别的智能体接着聊不用这个会话的连接，只要是存过的会话、能在
            // 同一个项目里开草稿就给。
            onContinueFromTurn={
              hasPersistedConversation && canAskSelection
                ? handleContinueFromTurn
                : undefined
            }
            continueAgents={continueAgents}
          />
        </TurnErrorRetryProvider>
      </ActivityLiveProvider>
    </GoalControlProvider>
  )

  // Live-feedback bar gating + the "agent never read your note" resend fallback.
  // Enqueue rather than `handleSend`: this fallback fires on a turn-end race
  // where the backend already reports no active turn but the frontend may still
  // read `connStatus === "prompting"`, and `handleSend` no-ops unless
  // "connected" — which would silently drop the note. The message queue holds it
  // (visible above the composer) and auto-flushes when the turn completes, so
  // the user's note is never lost.
  //
  // #1819：排队区只在连着的时候往外发、自己不连。智能体空闲被回收以后，
  // 「交给我的智能体」放进排队区的话没人去连就一直卡着，所以入队以后连接
  // 断着就顺手连上（当前标签 handleFocus，后台标签在后台连），连上由排队区发出。
  const feedbackEnabled = useFeedbackEnabled()
  const resendFeedbackAsPrompt = useCallback(
    (text: string) => {
      forwardAsPrompt({
        enqueue: () =>
          mqEnqueue(
            { blocks: [{ type: "text", text }], displayText: text },
            selectedModeId
          ),
        status: connStatusRef.current,
        isActive,
        canConnect: canAutoConnect && agentUnavailableReason == null,
        focus: handleFocus,
        reconnectInBackground,
      })
    },
    [
      mqEnqueue,
      selectedModeId,
      isActive,
      canAutoConnect,
      agentUnavailableReason,
      handleFocus,
      reconnectInBackground,
    ]
  )
  const feedback = useSessionFeedback({
    connectionId: conn.connectionId,
    connStatus,
    enabled: feedbackEnabled,
    // Notes the transcript adopted as mid-turn user turns show as messages,
    // not as strips above the composer.
    steeredMessageIds: conn.steeredMessageIds,
    onResendAsPrompt: resendFeedbackAsPrompt,
  })
  // Composer mid-turn send, over whichever live-feedback channel this session
  // has (native push or the pull tool). Rethrows — MessageInput owns the
  // enqueue fallback and draft-preservation policy, so this wrapper must not
  // swallow the turn-end race the way `submit` does. `blocks` rides along when
  // the draft carries attachments (images steer natively; the pull path
  // rejects them into the composer's queue fallback); `text` stays the
  // recorded/display form.
  const feedbackSteer = feedback.steer
  const handleSteer = useCallback(
    async (text: string, blocks?: PromptInputBlock[]) => {
      await feedbackSteer(text, blocks)
    },
    [feedbackSteer]
  )

  // Cowork fork: the queue's retry button. With a usable agent it is the
  // plain retry (clear the flag, the auto-flush sends). While there is still
  // no usable agent, un-failing the message would only put it back under
  // "waiting for the agent" until the effect by the auto-flush flagged it
  // again, so it stays failed: say why, with the way to fix it, and give a
  // failed connection another try (as focusing the composer does) so that the
  // next click can go through.
  //
  // With a usable agent the connection may still be down: an agent turned
  // back on in Settings only clears the old failure, it does not connect
  // (#141), so the auto-flush would wait for a connection nobody starts and
  // the message would sit under "waiting for the agent" forever (#200). Start
  // it here, the same way handleSend does; a connection already coming up or
  // up is left alone.
  //
  // #1323：连接失败过的（不是没装），不弹「打开 Agents 设置」（Cowork 下凭据
  // 在门户，这个指引有误导），记下这条、重新连接，连接错误一清掉就由下面的
  // effect 替用户清掉失败标记、交给自动发送（由它等连接就绪，#1640），服务恢复
  // 后点一次就能发出去。重连又失败的，失败提示由连接那边照常弹，「智能体不可用
  // 就标失败」的 effect 把消息重新标成失败、带重试。
  const [retryAfterReconnect] = useState(createRetryAfterReconnect)
  useEffect(() => {
    const target = retryAfterReconnect.observe({
      unavailable: agentUnavailable,
    })
    if (target === "all") mqRetryAll()
    else if (target != null) mqRetry(target)
  }, [agentUnavailable, retryAfterReconnect, mqRetry, mqRetryAll])
  // #2985：智能体用不了时红条、排队区那个按钮做什么。门户模式下没装的是
  // 「复制给管理员」；已禁用、连不上、不在门户后面的照旧打开智能体设置。
  const agentFixAction = useMemo(
    () =>
      agentInstallFixAction({
        portal: isPortalMode(coworkInfo),
        notInstalled: selectedAgentNotInstalled,
        coworkT,
        agent: getAgentLabel(selectedAgent),
        openSettingsLabel: tAgentSelector("openAgentsSettings"),
        openSettings: handleOpenAgentsSettings,
      }),
    [
      coworkInfo,
      selectedAgentNotInstalled,
      coworkT,
      selectedAgent,
      tAgentSelector,
      handleOpenAgentsSettings,
    ]
  )
  const handleQueueRetry = useCallback(
    (id: string) => {
      if (agentUnavailableReason == null) {
        mqRetry(id)
        const status = connStatusRef.current
        if (status == null || status === "disconnected" || status === "error")
          handleFocus()
        return
      }
      if (agentUnavailable === "connect_failed") {
        retryAfterReconnect.note(id)
        handleFocus()
        return
      }
      handleFocus()
      toast.error(agentUnavailableReason, {
        id: `queue-agent-unavailable:${tabId}`,
        action: agentFixAction,
      })
    },
    [
      agentUnavailableReason,
      agentUnavailable,
      retryAfterReconnect,
      mqRetry,
      handleFocus,
      tabId,
      agentFixAction,
    ]
  )

  useEffect(() => {
    handleQueueRetryRef.current = handleQueueRetry
  }, [handleQueueRetry])

  // Cowork 加的（#423）：智能体不认这个会话了的那条消息，等旧连接退下去（不再是
  // error / prompting），替用户点一次「重试」：清掉失败标记、重新连接、由排队区
  // 发出去。每条只自动一次，再失败就留在排队区等用户（见 `createSessionLostRetry`）。
  // 用户已经切到别的会话时，「重试」里的重连不管后台标签，这里自己在后台连
  // （见 `sessionLostRetryRoute`）。
  const queueHead = msgQueue[0]
  useEffect(() => {
    const route = sessionLostRetryRoute({
      isActive,
      canConnect: canAutoConnect && agentUnavailableReason == null,
    })
    if (route === "wait") return
    if (!sessionLostRetry.takeReady(queueHead, connStatus)) return
    if (!queueHead) return
    if (route === "retry") {
      handleQueueRetry(queueHead.id)
      return
    }
    mqRetry(queueHead.id)
    reconnectInBackground()
  }, [
    queueHead,
    connStatus,
    isActive,
    canAutoConnect,
    agentUnavailableReason,
    handleQueueRetry,
    mqRetry,
    reconnectInBackground,
    sessionLostRetry,
  ])

  // Cowork fork: "Retry all" — the same rule as a single retry above. No
  // usable agent: clear nothing, say why and try the connection once. A
  // usable agent: clear every failed row (the hook skips the one under edit)
  // and let the auto-flush send them one per turn in queue order, starting
  // the connection it waits for if it is down.
  const handleQueueRetryAll = useCallback(() => {
    if (agentUnavailableReason == null) {
      const cleared = mqRetryAll()
      const status = connStatusRef.current
      if (
        cleared > 0 &&
        (status == null || status === "disconnected" || status === "error")
      )
        handleFocus()
      return
    }
    // #1323：同上面单条的重试。
    if (agentUnavailable === "connect_failed") {
      retryAfterReconnect.note("all")
      handleFocus()
      return
    }
    handleFocus()
    toast.error(agentUnavailableReason, {
      id: `queue-agent-unavailable:${tabId}`,
      action: agentFixAction,
    })
  }, [
    agentUnavailableReason,
    agentUnavailable,
    retryAfterReconnect,
    mqRetryAll,
    handleFocus,
    tabId,
    agentFixAction,
  ])

  // Cowork fork: what the queue's hint adds while its head is failed (the
  // hint itself — "the first message failed, the rest wait for it" — is the
  // queue's own). No usable agent: the reason, and the Agents settings the
  // install banner opens. A turn the agent refused for credentials: where the
  // agent signs in, the same place as the failure notice's "Sign in" button
  // (the settings page, or behind the portal its AI accounts — #158). A
  // message read back after a reload no longer gets a line of its own here
  // (#2745): one that may have gone out carries its reason in the queue row.
  const queueHeadFailure = queueHeadFailed
    ? (msgQueue[0]?.failure ?? null)
    : null
  // #2764：这个会话的智能体起不来（等就绪超时又一直没就绪）。「再连一次」：
  // 强制重连再放开这条，由排队区照常等就绪发出；「在新会话里发出这条」：同一个
  // 项目、目录、智能体开一个新会话，把这条的文字交给它发（同「就选中内容提问」
  // 那条交接路）。原会话的这条留着，用户确认新会话发出去了再删，不会丢。
  const queueHeadItem = queueHeadFailed ? (msgQueue[0] ?? null) : null
  const queueStuckHeadId =
    queueHeadItem?.failure === "agent_stuck" ? queueHeadItem.id : null
  const queueStuckHeadText =
    queueHeadItem?.failure === "agent_stuck" &&
    !draftRidesBlocks(queueHeadItem.draft)
      ? (buildSteerPayload(queueHeadItem.draft)?.text ?? null)
      : null
  const handleStuckReconnect = useCallback(() => {
    if (queueStuckHeadId == null) return
    void forceReconnect()
    mqRetry(queueStuckHeadId)
  }, [forceReconnect, mqRetry, queueStuckHeadId])
  const handleStuckSendInNew = useMemo(() => {
    if (queueStuckHeadText == null || !canAskSelection) return undefined
    return () => {
      if (askFolderId == null || workingDirForConnection == null) return
      const target = openNewConversationTab(
        askFolderId,
        workingDirForConnection,
        { targetGroup: groupId, forceAgent: selectedAgent }
      )
      parkAskSelectionPrompt(target.tabId, {
        prompt: queueStuckHeadText,
        agentType: target.agentType,
        folderId: target.folderId,
      })
    }
  }, [
    queueStuckHeadText,
    canAskSelection,
    askFolderId,
    workingDirForConnection,
    openNewConversationTab,
    groupId,
    selectedAgent,
  ])
  const queueFailedHeadNotice = useMemo<QueueFailedHeadNotice | null>(() => {
    if (!queueHeadFailed) return null
    if (agentUnavailableReason != null) {
      return {
        reason: agentUnavailableReason,
        action: agentFixAction,
      }
    }
    if (queueHeadFailure === "auth") {
      const viaPortal = signInViaPortal(selectedAgent, coworkInfo)
      return {
        // #2897：门户模式写明是没配 AI 账户，刷新后（条目交给了服务端、只存了
        // 一句占位原因）也照样这么说
        ...(viaPortal
          ? {
              reason: coworkT("turnFailedAuthRequiredPortal", {
                agent: getAgentLabel(selectedAgent),
              }),
            }
          : {}),
        action: {
          label: viaPortal
            ? coworkT("signInViaPortal")
            : tSessionFailure("action.login"),
          onClick: () => openAgentSignIn(selectedAgent),
        },
      }
    }
    // Sent, then the turn failed before any answer (#424).
    if (queueHeadFailure === "turn_failed") {
      return { reason: coworkT("queueTurnFailedReason"), sent: true }
    }
    // Waited too long for the agent to be ready (#1539): it is retried once
    // by itself when the connection is ready.
    if (queueHeadFailure === "not_ready") {
      return {
        reason: coworkT("queueNotReadyReason", {
          agent: getAgentLabel(selectedAgent),
        }),
        // 会自己再发，不当失败说（#2457）
        autoResend: "agent",
      }
    }
    // Could not reach the server when it was sent (#1962): it is resent once
    // by itself when the connection is back. 不写「发送失败」（#2457）。
    if (queueHeadFailure === "offline") {
      return { reason: coworkT("queueOfflineReason"), autoResend: "connection" }
    }
    // #2764：智能体起不来，不再自动重发（不给 autoResend，照失败标红）。
    if (queueHeadFailure === "agent_stuck") {
      return {
        reason: coworkT("queueAgentStuckReason", {
          agent: getAgentLabel(selectedAgent),
        }),
        action: {
          label: coworkT("queueAgentStuckReconnect"),
          onClick: handleStuckReconnect,
        },
        ...(handleStuckSendInNew
          ? {
              secondaryAction: {
                label: coworkT("queueAgentStuckSendInNew"),
                onClick: handleStuckSendInNew,
              },
            }
          : {}),
      }
    }
    return null
  }, [
    queueHeadFailed,
    queueHeadFailure,
    handleStuckReconnect,
    handleStuckSendInNew,
    agentUnavailableReason,
    agentFixAction,
    tSessionFailure,
    selectedAgent,
    coworkInfo,
    coworkT,
  ])

  // Click-to-insert for a queued row: send THAT item into the running turn
  // over the same live-feedback channel the composer's mid-turn dropdown uses.
  // The block/text encoding is the shared `buildSteerPayload` — one call site,
  // no policy here beyond the row's own lifecycle: success removes the row;
  // a turn-end race prioritizes the row for the existing queue auto-flush.
  // Failures keep the row available for retry.
  const handleQueueSteer = useCallback(
    async (id: string) => {
      const item = msgQueue.find((m) => m.id === id)
      if (!item) return
      const payload = buildSteerPayload(item.draft)
      // Nothing sendable in this row (no text, and no display text standing in
      // for its attachments). Leave it alone: removing it would delete queued
      // content — including whatever blocks it carries — on a button that
      // promises to SEND it.
      if (!payload) return
      // Set before the first await so the flush effect above is already held
      // when the turn-end edge lands mid-round-trip.
      setQueueSteerInFlight(true)
      try {
        const delivered = await deliverQueuedSteer(
          () => feedbackSteer(payload.text, payload.blocks),
          () => mqMoveToFront(id)
        )
        // Not delivered means the turn ended first, so the row goes out as the
        // next turn instead; say so, as the composer's steer does.
        if (delivered) mqRemove(id)
        else toast.info(tCmp("steerQueuedInstead"))
      } catch (err: unknown) {
        notify({
          level: "error",
          key: `steer-failed:${tabId}`,
          title: tCmp(
            feedback.channel === "pull" ? "steerNoteFailed" : "steerFailed"
          ),
          description: toErrorMessage(err),
        })
      } finally {
        setQueueSteerInFlight(false)
      }
    },
    [
      msgQueue,
      feedbackSteer,
      mqRemove,
      feedback.channel,
      tabId,
      tCmp,
      mqMoveToFront,
    ]
  )

  // Cowork fork: the composer's settings picker shows a model switch under
  // way (`model-switch.ts`).
  const modelSwitch = connIsForOtherAgent ? null : conn.modelSwitch
  const lastByOther = useAnsweredByOther(dbConversationId)
  // 带锁的技能在这个会话里一键启用以后（use-skill-quick-enable）：只有还没发过
  // 消息的会话才重连，让智能体重新读技能目录；草稿在输入框里，重连不动它。
  const skillSession = useMemo<SkillSessionControl>(
    () => ({ fresh: isWelcomeMode, reconnect: forceReconnect }),
    [isWelcomeMode, forceReconnect]
  )

  const shell = (
    <ConversationShell
      resizableWidth
      // Cowork (#1235): the comments panel on my own conversation; "give to
      // my agent" uses the same queue entry as the live-feedback resend.
      // #1649：放在对话右边并排的一栏，不叠在对话和顶栏上。
      sidePanel={
        <OwnSessionComments
          conversationId={dbConversationId}
          isActive={isActive}
          onForward={resendFeedbackAsPrompt}
        />
      }
      hasMessages={hasMessages || hasSentMessage}
      takeOverComposerFocus={composerFocusHandoff}
      getSentHistory={getSentHistory}
      topBanner={
        <>
          {/* Cowork（#3161）：版本不兼容的提示放在对话区顶部，内置浏览器
              的原生网页盖不住这里。 */}
          <RemoteCompatBanner />
          <InterruptedTurnBar
            interrupted={showInterruptedTurn}
            onContinue={handleContinueInterrupted}
          />
          <SessionConfigStaleBanner contextKey={tabId} />
          <PiProjectTrustBanner
            contextKey={tabId}
            agentType={selectedAgent}
            workingDir={workingDirForConnection}
          />
        </>
      }
      status={connStatus}
      promptCapabilities={conn.promptCapabilities}
      defaultPath={workingDirForConnection}
      agentName={getAgentLabel(selectedAgent)}
      claudeApiRetry={conn.claudeApiRetry}
      sessionFailures={conn.sessionFailures}
      onSessionFailureDismiss={handleSessionFailureDismiss}
      connectionId={conn.connectionId}
      remoteControl={connIsForOtherAgent ? null : conn.remoteControl}
      onRemoteControlOff={
        // Any surface of this user with a live connection, like the stop above.
        canControlConnection(conn) ? handleRemoteControlOff : undefined
      }
      pendingPermission={conn.pendingPermission}
      pendingQuestion={conn.pendingQuestion}
      pendingAskQuestion={conn.pendingAskQuestion}
      pendingPlanApproval={conn.pendingPlanApproval}
      onFocus={handleFocus}
      onSend={handleSend}
      onCancel={handleCancel}
      onRespondPermission={handleRespondPermission}
      onAnswerQuestion={handleAnswerQuestion}
      onAnswerAskQuestion={handleAnswerAskQuestion}
      onAnswerPlanApproval={handleAnswerPlanApproval}
      modes={connectionModes}
      configOptions={connectionConfigOptions}
      modeLoading={modeLoading}
      configOptionsLoading={configOptionsLoading}
      selectorsLoading={selectorsLoading}
      selectedModeId={selectedModeId}
      onModeChange={handleModeChange}
      onConfigOptionChange={handleSetConfigOption}
      agentType={selectedAgent}
      availableCommands={connectionCommands}
      // The previous agent's prediction is no use to the one just picked.
      promptSuggestion={connIsForOtherAgent ? null : conn.promptSuggestion}
      attachmentTabId={tabId}
      draftStorageKey={draftStorageKey}
      hideInput={isWelcomeMode || Boolean(acpLoadError)}
      injectContent={composerInject}
      onInjectConsumed={handleComposerInjectConsumed}
      composerBanner={acpLoadErrorBanner}
      // #1730：调度员排在后端的消息（能取消）和代答记录。
      composerNotices={<DispatchNotices conversationId={dbConversationId} />}
      feedbackList={
        feedback.showList ? (
          <FeedbackNotesDisplay
            notes={feedback.notes}
            // Past the turn the list is the only place an unread note still
            // exists on screen, so it carries its own recovery actions rather
            // than disappearing with the turn that never read it.
            expired={feedback.notesExpired}
            onResend={feedback.resendNote}
            onDismiss={feedback.dismissNote}
          />
        ) : null
      }
      onAddFeedback={feedback.featureEnabled ? feedback.openDialog : undefined}
      feedbackAddDisabled={!feedback.canSubmit}
      isActive={isActive}
      showActiveFlow={showActiveFlow}
      queue={msgQueue}
      onEnqueue={mqEnqueue}
      onQueueReorder={mqReorder}
      onQueueEdit={handleQueueEdit}
      onQueueDelete={handleQueueDelete}
      onQueueRetry={handleQueueRetry}
      onQueueRetryAll={handleQueueRetryAll}
      queueFailedHeadNotice={queueFailedHeadNotice}
      queueSlowWaitSeconds={queueSlowWaitSeconds}
      onQueueReconnect={onQueueReconnect}
      onQueueSteer={
        // Same gate as the composer's mid-turn send, plus a turn actually in
        // flight: a queued row can only be inserted into a RUNNING turn —
        // idle sessions have the queue's own auto-flush for that.
        feedback.featureEnabled &&
        feedback.steerAvailable &&
        connStatus === "prompting"
          ? handleQueueSteer
          : undefined
      }
      editingItemId={mqEditingItemId}
      editingDraftText={editingQueueDraftText}
      editingDraftBlocks={editingQueueDraftBlocks}
      isEditingQueueItem={mqEditingItemId != null}
      onSaveQueueEdit={handleSaveQueueEdit}
      onCancelQueueEdit={handleQueueCancelEdit}
      onSteer={
        // Any working delivery channel, not just the native push: the pull
        // tool records a waiting note the agent reads on its next check, and
        // `steerChannel` swaps the copy so pull sessions never promise an
        // instant insert. Sessions with NEITHER channel keep the historical
        // prompting branch (Stop button alone, Enter queues). The prompting
        // scope itself is enforced where the button renders.
        feedback.featureEnabled && feedback.steerAvailable
          ? handleSteer
          : undefined
      }
      steerChannel={feedback.channel}
    >
      {isWelcomeMode ? (
        // Same overlay scrollbar as the sidebar / file lists (os-theme-codeg)
        // instead of the platform's native bar. `min-h-full` on the inner column
        // keeps the original layout: content parked between two spacers, the
        // page scrolling only once it outgrows the viewport.
        <ScrollArea
          className="relative isolate h-full min-h-0"
          x="hidden"
          y="scroll"
        >
          <div className="flex min-h-full flex-col">
            <div className="flex-1" />
            <div className="mx-auto flex w-full chat-content-w shrink-0 flex-col gap-6 px-4 py-4">
              <WelcomeHero />
              {/* Cowork (AI QA #93): first steps while there is no project. */}
              <GettingStartedCard />
              <QuickActions
                onSelect={handleQuickAction}
                agentType={selectedAgent}
              />
              <div className="flex justify-center">
                <AgentSelector
                  // The selector spans the row it is given (it has to measure
                  // how much room it has), so the centring lives inside it now
                  // — the `justify-center` above only centres a full-width box.
                  align="center"
                  defaultAgentType={selectedAgent}
                  onSelect={handleAgentSelect}
                  onFallback={handleAgentFallback}
                  onAgentsLoaded={(agents) => {
                    setAgentsLoaded(true)
                    setUsableAgentCount(
                      agents.filter((agent) => agent.enabled && agent.available)
                        .length
                    )
                  }}
                  onOpenAgentsSettings={handleOpenAgentsSettings}
                  // Drafts remain switchable while connecting; saved
                  // conversations retain the agent they were created with.
                  disabled={dbConversationId != null}
                />
              </div>
              {composerBlockedMessage ? (
                <div className="flex w-full items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                  <button
                    type="button"
                    onClick={agentFixAction.onClick}
                    title={composerBlockedMessage}
                    className="min-w-0 flex-1 cursor-pointer overflow-hidden text-ellipsis whitespace-nowrap text-left transition-colors hover:text-destructive/80"
                  >
                    {composerBlockedMessage}
                  </button>
                  {selectedAgentNotInstalled ? (
                    <button
                      type="button"
                      onClick={() => setComposerDiagnosticsOpen(true)}
                      className="shrink-0 rounded border border-destructive/40 px-2 py-0.5 font-medium transition-colors hover:bg-destructive/10"
                    >
                      {tDiag("button")}
                    </button>
                  ) : null}
                </div>
              ) : null}
              {/* #2450：包一层只为认出焦点在不在首屏的输入框里，不占布局。 */}
              <div ref={welcomeComposerRef} className="contents">
                <ChatInput
                  // composerConnStatus (not connStatus): a chat draft mid-reconnect
                  // reads "connecting" until the connection's cwd matches, so the
                  // send affordance stays disabled until handleSend would accept it.
                  status={composerConnStatus}
                  promptCapabilities={conn.promptCapabilities}
                  defaultPath={workingDirForConnection}
                  agentName={getAgentLabel(selectedAgent)}
                  onFocus={handleFocus}
                  onSend={handleSend}
                  onCancel={handleCancel}
                  modes={connectionModes}
                  configOptions={connectionConfigOptions}
                  modeLoading={modeLoading}
                  configOptionsLoading={configOptionsLoading}
                  selectorsLoading={selectorsLoading}
                  selectedModeId={selectedModeId}
                  onModeChange={handleModeChange}
                  onConfigOptionChange={handleSetConfigOption}
                  agentType={selectedAgent}
                  availableCommands={connectionCommands}
                  attachmentTabId={tabId}
                  draftStorageKey={draftStorageKey}
                  isActive={isActive}
                  showActiveFlow={showActiveFlow}
                  onAddFeedback={
                    feedback.featureEnabled ? feedback.openDialog : undefined
                  }
                  feedbackAddDisabled={!feedback.canSubmit}
                  injectContent={composerInject}
                  onInjectConsumed={handleComposerInjectConsumed}
                  // jenny fork: a message sent before the agent is ready waits
                  // here, visible and editable, and leaves once it is ready.
                  queue={msgQueue}
                  onEnqueue={mqEnqueue}
                  onQueueReorder={mqReorder}
                  onQueueEdit={handleQueueEdit}
                  onQueueDelete={handleQueueDelete}
                  onQueueRetry={handleQueueRetry}
                  onQueueRetryAll={handleQueueRetryAll}
                  queueFailedHeadNotice={queueFailedHeadNotice}
                  queueSlowWaitSeconds={queueSlowWaitSeconds}
                  onQueueReconnect={onQueueReconnect}
                  editingItemId={mqEditingItemId}
                  editingDraftText={editingQueueDraftText}
                  editingDraftBlocks={editingQueueDraftBlocks}
                  isEditingQueueItem={mqEditingItemId != null}
                  onSaveQueueEdit={handleSaveQueueEdit}
                  onCancelQueueEdit={handleQueueCancelEdit}
                  flush
                  tall
                />
              </div>
            </div>
            <div className="flex-1" />
            <div className="mx-auto w-full chat-content-w shrink-0 px-4 pb-6">
              <WelcomeTip />
            </div>
          </div>
        </ScrollArea>
      ) : showDraftHeader ? (
        <div className="flex h-full min-h-0 flex-col">
          <div className="px-4 pt-3 pb-2">
            <AgentSelector
              defaultAgentType={selectedAgent}
              onSelect={handleAgentSelect}
              onFallback={handleAgentFallback}
              onAgentsLoaded={(agents) => {
                setAgentsLoaded(true)
                setUsableAgentCount(
                  agents.filter((agent) => agent.enabled && agent.available)
                    .length
                )
              }}
              onOpenAgentsSettings={handleOpenAgentsSettings}
              // Same draft/saved rule as the welcome-mode picker above.
              disabled={dbConversationId != null}
            />
            {composerBlockedMessage ? (
              <div className="mt-2 flex w-full items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                <button
                  type="button"
                  onClick={handleOpenAgentsSettings}
                  title={composerBlockedMessage}
                  className="min-w-0 flex-1 cursor-pointer overflow-hidden text-ellipsis whitespace-nowrap text-left transition-colors hover:text-destructive/80"
                >
                  {composerBlockedMessage}
                </button>
                {selectedAgentNotInstalled ? (
                  <button
                    type="button"
                    onClick={() => setComposerDiagnosticsOpen(true)}
                    className="shrink-0 rounded border border-destructive/40 px-2 py-0.5 font-medium transition-colors hover:bg-destructive/10"
                  >
                    {tDiag("button")}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="min-h-0 flex-1">{messageListNode}</div>
        </div>
      ) : (
        messageListNode
      )}
      <FeedbackDialog
        open={feedback.dialogOpen}
        onOpenChange={(open) => {
          if (open) feedback.openDialog()
          else feedback.closeDialog()
        }}
        onSubmit={feedback.submit}
        submitting={feedback.submitting}
        agentName={getAgentLabel(selectedAgent)}
        channel={feedback.channel}
      />
      <AgentDiagnosticsDialog
        open={composerDiagnosticsOpen}
        onOpenChange={setComposerDiagnosticsOpen}
        agentType={selectedAgent}
      />
    </ConversationShell>
  )
  return (
    <ModelSwitchContext.Provider value={modelSwitch}>
      <AnsweredByOtherContext.Provider value={lastByOther}>
        <SkillSessionProvider value={skillSession}>
          {shell}
        </SkillSessionProvider>
      </AnsweredByOtherContext.Provider>
    </ModelSwitchContext.Provider>
  )
})

/** jenny fork: how long the agent picker waits for the user to stop clicking
 *  before it connects to the newly picked agent. */
const AGENT_SWITCH_DEBOUNCE_MS = 300

/**
 * jenny fork: maximize/restore for the conversation column. The tab strip that
 * carried it is gone (one header row now), so the header carries it. It covers
 * the file column, so it is offered only while there is one (fusion); mobile
 * has nothing to cover.
 */
function ConversationMaximizeButton() {
  const t = useTranslations("Folder.conversationCard")
  const isMobile = useIsMobile()
  const { mode, conversationMaximized } = useWorkspaceView()
  const { toggleConversationMaximized } = useWorkspaceActions()
  if (mode !== "fusion" || isMobile) return null
  const label = conversationMaximized ? t("restore") : t("maximize")
  return (
    <button
      type="button"
      onClick={toggleConversationMaximized}
      className={cn(
        "flex h-7 w-[1.875rem] shrink-0 items-center justify-center rounded-full text-foreground transition-colors hover:bg-[var(--g-hover)]",
        conversationMaximized && "bg-[var(--g-sel)] text-primary"
      )}
      aria-label={label}
      aria-pressed={conversationMaximized}
      title={label}
    >
      {conversationMaximized ? (
        <Minimize2 className="h-3.5 w-3.5" />
      ) : (
        <Maximize2 className="h-3.5 w-3.5" />
      )}
    </button>
  )
}

/** jenny fork: whether the conversation column's top bar, on screen, reaches
 *  the window's top-right capsule — the conversation's own buttons then move into it. */
function useConversationOwnsRightCorner(): boolean {
  const isMobile = useIsMobile()
  const { isOpen: auxOpen } = useAuxPanelContext()
  const { mode, conversationMaximized } = useWorkspaceView()
  // A full-page route covers the conversation: the corner is the route's.
  const isConversations = useOptionalWorkbenchRoute()?.isConversations ?? true
  return (
    !isMobile &&
    !auxOpen &&
    isConversations &&
    (mode === "conversation" || conversationMaximized)
  )
}

export function ConversationDetailPanel() {
  const t = useTranslations("Folder.conversation")
  const tDetails = useTranslations("Folder.sessionDetails")
  const {
    completeTurn: runtimeCompleteTurn,
    removeConversation: runtimeRemoveConversation,
  } = useConversationRuntimeActions()
  const { activeFolder: folder } = useActiveFolder()
  const conversations = useAppWorkspaceStore((s) => s.conversations)
  const conversationsLoaded = useAppWorkspaceStore((s) => s.conversationsLoaded)
  const conversationKinds = useMemo(
    () => new Map(conversations.map((c) => [c.id, c.kind])),
    [conversations]
  )
  const allFolders = useAppWorkspaceStore((s) => s.allFolders)
  const tabs = useTabStore((s) => s.tabs)
  const tabsFollowFolder = useFolderTabsStore((s) => s.enabled)
  const visibleTabs = useVisibleConversationTabs()
  const visibleLayout = useVisibleConversationLayout()
  const visibleTabIds = useMemo(
    () => new Set(visibleTabs.map((tab) => tab.id)),
    [visibleTabs]
  )
  const activeTabId = useTabStore((s) => s.activeTabId)
  const actionsInCorner = useConversationOwnsRightCorner()
  const groupLayout = useTabStore((s) => s.groupLayout)
  const groupOf = useTabStore((s) => s.groupOf)
  const groupViews = useTabStore((s) => s.groupViews)
  const groupSelection = useTabStore((s) => s.groupSelection)
  const tileByGroup = useTabStore((s) => s.tileByGroup)
  // Narrow: only the drop-TARGET group id (for the shell highlight ring) — the
  // per-frame x/y writes during a drag never re-render the panel.
  const dragOverGroupId = useTabStore((s) => s.tabDrag?.overGroupId ?? null)
  const {
    openNewConversationTab,
    closeTab,
    switchTab,
    resizeGroupSplit,
    onPreviewTabReplaced,
  } = useTabActions()
  const newConversation = useMemo(() => {
    const activeTab = tabs.find((tab) => tab.id === activeTabId)
    if (!activeTab || activeTab.conversationId != null) return null
    const workingDir = activeTab.workingDir ?? folder?.path
    if (!workingDir) return null
    return { workingDir, folderId: activeTab.folderId }
  }, [tabs, activeTabId, folder?.path])
  const { disconnectIfIdle } = useAcpActions()
  const { addTask, updateTask } = useTaskContext()
  const [reloadByTabId, setReloadByTabId] = useState<Record<string, number>>({})
  const [detailsOpen, setDetailsOpen] = useState(false)

  const exportLabels = useExportLabels()

  // Release the old connection as soon as a preview tab is replaced (the next
  // single-click in the sidebar takes its slot) instead of waiting for a sweep.
  // Idle-gated on purpose: the replaced tab may hold a session that is still
  // working — often one the user only clicked in to watch — and disconnecting
  // an owner mid-turn kills the agent CLI, which lands in the transcript as an
  // interrupted request. Busy owners keep running; the idle sweep reclaims them
  // once they settle.
  useEffect(() => {
    return onPreviewTabReplaced((replacedTabId) => {
      disconnectIfIdle(replacedTabId).catch(() => {})
    })
  }, [onPreviewTabReplaced, disconnectIfIdle])

  // Background turn_complete handler: for conversations not open in tabs.
  // Subscribes via the context's primary `acp://event` listener (single
  // physical Tauri/WebSocket subscription, plus seq dedup from Phase 3b).
  // `useAcpEvent` stabilizes handler identity internally, so the callback
  // can read closure values directly — no caller-side refs needed.
  useAcpEvent(
    useCallback(
      (envelope: EventEnvelope) => {
        if (envelope.type !== "turn_complete") return

        const runtimeConversationId = getConversationIdByExternalIdFromStore(
          envelope.session_id
        )
        // Event-time read: fresher than a render capture ("`conversations`
        // may lag the tab update on fast turns" below applies to the render
        // snapshot; getState() narrows that window).
        const summary = useAppWorkspaceStore
          .getState()
          .conversations.find(
            (item) => item.external_id === envelope.session_id
          )
        const matchedConversationId =
          runtimeConversationId ?? summary?.id ?? null
        if (!matchedConversationId) return

        // Match against every identifier the panel may carry for the same
        // runtime session — otherwise this background handler races the
        // panel's own completeTurn effect and double-promotes streamingTurns
        // into localTurns (visible as a duplicated assistant message until
        // the conversation is reopened from DB).
        //
        // Invariant: `tab.runtimeConversationId` is only set when the panel's
        // effectiveConversationId differs from its bound conversationId, i.e.
        // for new conversations whose session lives under a virtual (negative)
        // id. `dbId2` is always a real DB id, so a runtimeConversationId vs.
        // dbId2 comparison is unreachable and intentionally omitted.
        // `conversations` may lag the tab update on fast turns, so dbId2
        // alone (without the runtime id branch) is not a reliable signal.
        const dbId2 = summary?.id
        const isOpenInTabs = tabs.some(
          (tab) =>
            tab.conversationId === matchedConversationId ||
            tab.runtimeConversationId === matchedConversationId ||
            (dbId2 != null && tab.conversationId === dbId2)
        )
        if (isOpenInTabs) return

        // Promote liveMessage + optimisticTurns to localTurns immediately
        runtimeCompleteTurn(matchedConversationId)

        // If tab was closed while agent was responding, clean up now.
        // Event-time read: fresh via getState(), no reactive subscription.
        const session = getRuntimeSession(matchedConversationId)
        if (session?.pendingCleanup) {
          runtimeRemoveConversation(matchedConversationId)
        }
      },
      [tabs, runtimeCompleteTurn, runtimeRemoveConversation]
    )
  )

  const hasNoTabs = tabs.length === 0 && !activeTabId
  const activeConversationTab = useMemo(
    () =>
      tabs.find(
        (tab) => tab.id === activeTabId && tab.conversationId != null
      ) ?? null,
    [tabs, activeTabId]
  )
  const canReloadActiveConversation = activeConversationTab != null
  const handleReloadActiveConversation = useCallback(() => {
    if (!activeConversationTab) return
    setReloadByTabId((prev) => ({
      ...prev,
      [activeConversationTab.id]: (prev[activeConversationTab.id] ?? 0) + 1,
    }))
  }, [activeConversationTab])

  const handleNewConversation = useCallback(() => {
    if (!folder) return
    // Right-click "new conversation" inside a conversation tab: keep the
    // active agent when the target folder has no pinned default.
    openNewConversationTab(folder.id, folder.path, { inheritFromActive: true })
  }, [folder, openNewConversationTab])

  const handleCloseActiveTab = useCallback(() => {
    if (!activeTabId) return
    closeTab(activeTabId)
  }, [activeTabId, closeTab])

  // 「导出对话」：会话落库了就能导出，不看运行时 store 里有没有 detail——
  // 草稿新建的会话一直挂在虚拟 key 下，按正式会话号找不到，菜单会一直是灰的。
  // 导出时内容不在本地就从服务端整份取（`loadConversationExportDetail`）。
  const canExport = canExportConversationTab(activeConversationTab)

  // Narrow reactive reads for the ACTIVE conversation only — a background
  // conversation's streaming token no longer re-renders this panel. The
  // session-details resolution keys on `runtimeConversationId ?? conversationId`
  // (a brand-new conversation streams under a virtual runtime id whose live
  // stats differ).

  // Resolve the active conversation's summary + live token usage the same way
  // the tab view renders them — a new conversation streams under a virtual
  // `runtimeConversationId` with its usage on `sessionStats`. Extracted so the
  // resolution is unit-tested (see active-session-details.test.ts).
  const activeRuntimeId =
    activeConversationTab?.runtimeConversationId ??
    activeConversationTab?.conversationId ??
    null
  // A persistent metadata consumer's previous hook snapshot can outlive a
  // removed session. Select its display values before React keeps that snapshot.
  const activeRuntimeDetails = useConversationRuntimeStore(
    useShallow((s) =>
      projectRuntimeSessionDetails(
        activeRuntimeId != null ? s.byConversationId.get(activeRuntimeId) : null
      )
    )
  )
  const {
    summary: activeSessionSummary,
    stats: activeSessionStats,
    model: activeSessionModel,
  } = resolveActiveSessionDetailsFromSnapshot(
    activeConversationTab,
    activeRuntimeDetails,
    conversations
  )

  const getExportData = useCallback(async () => {
    const detail = await loadConversationExportDetail(
      activeConversationTab,
      getRuntimeSession,
      getFolderConversation
    )
    if (!detail) return null
    // 状态照侧栏写；排队区里没发出的话也带上，标「未发出」（#3212）。
    const unsentMessages = await loadUnsentMessages(
      detail.summary.id,
      listMessageQueue
    )
    return {
      summary: detail.summary,
      turns: detail.turns,
      sessionStats: detail.session_stats,
      labels: exportLabels,
      statusText: exportStatusText(
        detail.summary,
        exportLabels,
        isCanceledTaskConversationNow(
          detail.summary.id,
          detail.summary.task_canceled
        )
      ),
      unsentMessages,
    }
  }, [activeConversationTab, exportLabels])

  const handleExportMarkdown = useCallback(async () => {
    try {
      const data = await getExportData()
      if (!data) return
      const result = await exportAsMarkdown(data)
      if (result === "saved") toast.success(t("exportSuccess"))
      // "cancelled": user dismissed the Save dialog — stay silent,
      // matching the downloadImage / workspace-download conventions.
    } catch (err) {
      toast.error(t("exportFailed"))
      console.error("[ConversationDetailPanel] export markdown:", err)
    }
  }, [getExportData, t])

  const handleExportHtml = useCallback(async () => {
    try {
      const data = await getExportData()
      if (!data) return
      const result = await exportAsHtml(data)
      if (result === "saved") toast.success(t("exportSuccess"))
    } catch (err) {
      toast.error(t("exportFailed"))
      console.error("[ConversationDetailPanel] export html:", err)
    }
  }, [getExportData, t])

  const handleExportImage = useCallback(async () => {
    const taskId = `export-image-${Date.now()}`
    addTask(taskId, t("exportImage"))
    updateTask(taskId, { status: "running" })
    try {
      const data = await getExportData()
      if (!data) {
        updateTask(taskId, { status: "completed" })
        return
      }
      const result = await exportAsImage(data)
      updateTask(taskId, { status: "completed" })
      if (result === "saved") toast.success(t("exportSuccess"))
    } catch (err) {
      updateTask(taskId, { status: "failed" })
      if (err instanceof ExportTooLongError) {
        toast.error(t("exportImageTooLong"))
      } else {
        toast.error(t("exportFailed"))
      }
      console.error("[ConversationDetailPanel] export image:", err)
    }
  }, [getExportData, t, addTask, updateTask])

  // Ensure no-tab state is immediately bridged to a real new-conversation tab.
  useEffect(() => {
    if (!folder) return

    if (
      shouldSeedConversation(useFolderTabsStore.getState().enabled, hasNoTabs)
    ) {
      openNewConversationTab(
        folder.id,
        newConversation?.workingDir ?? folder.path
      )
    }
  }, [
    folder,
    hasNoTabs,
    newConversation?.workingDir,
    openNewConversationTab,
    tabsFollowFolder,
  ])

  // Split-group render model: the layout tree only ever produces PERCENTAGE
  // RECTS — every group shell is an absolutely-positioned SIBLING keyed by its
  // stable group id, so splits/merges/orientation flips/divider drags are pure
  // style changes and a tab that stays in its group is never reparented (a
  // reparent would remount the view and tear down a live streaming response).
  const { groups: groupRects, handles: groupHandles } = useMemo(
    () => computeRects(visibleLayout),
    [visibleLayout]
  )
  const isSplit = leafIds(visibleLayout).length > 1
  // Every tab sits in its own view's group shell (`shellGroupOfTab`): the
  // folder views not on screen keep their shells, hidden, so a folder switch
  // reparents nothing. Shells come in id order — a fixed order whatever view
  // is on screen, so a switch never moves one (a moved node resets every
  // transcript inside it); new shells only ever insert.
  const tabsByGroup = useMemo(() => {
    const byGroup = new Map<string, typeof tabs>()
    for (const groupId of leafIds(groupLayout)) byGroup.set(groupId, [])
    const state = { rawTabs: tabs, groupOf, groupLayout, groupViews }
    for (const tab of tabs) {
      const groupId = visibleTabIds.has(tab.id)
        ? groupOfTab(groupOf, groupLayout, tab.id)
        : shellGroupOfTab(state, tab.id)
      const bucket = byGroup.get(groupId)
      if (bucket) {
        bucket.push(tab)
      } else {
        byGroup.set(groupId, [tab])
      }
    }
    return byGroup
  }, [tabs, groupOf, groupLayout, groupViews, visibleTabIds])
  const orderedGroupIds = useMemo(
    () => [...tabsByGroup.keys()].sort(),
    [tabsByGroup]
  )

  const tileTabRefs = useRef<Map<string, HTMLDivElement | null>>(new Map())
  // #1045：本页见过还没有会话号的（草稿）标签。草稿标签发第一条消息时才建
  // 会话、绑上会话号，这时会话列表可能还没回来（限流时要好几秒）；对它不能
  // 再等列表，否则视图被卸掉重挂，排队区那条读回成失败、不再自动发送。
  const [seenDrafts, setSeenDrafts] = useState(() => ({
    tabs,
    ids: collectDraftTabIds(tabs, new Set<string>()),
  }))
  if (seenDrafts.tabs !== tabs) {
    setSeenDrafts({ tabs, ids: collectDraftTabIds(tabs, seenDrafts.ids) })
  }
  const draftTabIds = seenDrafts.ids
  const groupContainerRef = useRef<HTMLDivElement | null>(null)
  // The panel's context menu wraps the transcript, so a touch long-press that
  // selects text would also open it — modal, over the selection's copy bubble.
  const panelMenu = useTouchSelectionMenuGuard(groupContainerRef)

  // Scroll each TILED group's selected tab into view when the selection (or
  // the group's tiled-ness) changes — the signature string keeps the effect
  // from refiring on unrelated tab updates.
  const tiledSelectionKey = useMemo(
    () =>
      orderedGroupIds
        .filter(
          (groupId) =>
            tileByGroup[groupId] &&
            (tabsByGroup.get(groupId) ?? []).filter((tab) =>
              visibleTabIds.has(tab.id)
            ).length > 1 &&
            groupSelection[groupId] != null
        )
        .map((groupId) => groupSelection[groupId])
        .join("|"),
    [orderedGroupIds, tileByGroup, tabsByGroup, groupSelection, visibleTabIds]
  )
  useEffect(() => {
    if (!tiledSelectionKey) return
    for (const selectedId of tiledSelectionKey.split("|")) {
      tileTabRefs.current.get(selectedId)?.scrollIntoView({
        behavior: "smooth",
        inline: "center",
        block: "nearest",
      })
    }
  }, [tiledSelectionKey])

  // Safety valve: if the dragged tab vanishes mid-drag (a remote snapshot
  // closing it), the drag-end callback on its unmounted item never fires —
  // clear the transient drag so the ghost/highlight can't linger.
  useEffect(() => {
    const st = useTabStore.getState()
    if (st.tabDrag && !tabs.some((tab) => tab.id === st.tabDrag?.tabId)) {
      st.endTabDrag()
    }
  }, [tabs])

  if (hasNoTabs) {
    return tabsFollowFolder ? <FolderTabsEmptyState /> : null
  }

  const renderTabWrapper = (
    tab: (typeof tabs)[number],
    indexInGroup: number,
    groupId: string,
    canTileG: boolean
  ) => {
    const inScope = visibleTabIds.has(tab.id)
    const active = inScope && tab.id === activeTabId
    // Visible = tiled (all group members shown) or the group's selected tab.
    const visible = inScope && (canTileG || tab.id === groupSelection[groupId])
    const folderPath = allFolders.find((f) => f.id === tab.folderId)?.path
    // jenny fork: a Loop row has no agent to connect to. Until the first list
    // comes back a restored tab can't tell, so it mounts nothing yet.
    const viewKind = tabViewKind({
      conversationId: tab.conversationId,
      conversationsLoaded,
      kind:
        tab.conversationId != null
          ? conversationKinds.get(tab.conversationId)
          : undefined,
      mountedBefore: draftTabIds.has(tab.id),
    })
    const view =
      viewKind === "wait" ? null : viewKind === "loop" ? (
        <LoopConversationView
          folderId={tab.folderId}
          isActive={active && visible}
        />
      ) : (
        <ConversationTabView
          tabId={tab.id}
          conversationId={tab.conversationId}
          agentType={tab.agentType}
          workingDir={tab.workingDir ?? folderPath}
          isActive={active}
          showActiveFlow={(isSplit || canTileG) && active}
          reloadSignal={reloadByTabId[tab.id] ?? 0}
          groupId={groupId}
          isVisible={visible}
        />
      )
    return (
      <div
        key={tab.id}
        inert={!visible || undefined}
        aria-hidden={!visible || undefined}
        ref={(el) => {
          if (el) {
            tileTabRefs.current.set(tab.id, el)
          } else {
            tileTabRefs.current.delete(tab.id)
          }
        }}
        // Tiled, everything below this wrapper is invisible to the row's
        // scrollbar (a tile clips its content), so TileScrollContainer skips
        // the layout read its observer would otherwise force per mutation.
        data-tile-scroll-item=""
        style={canTileG ? { order: indexInGroup } : undefined}
        className={cn(
          !inScope
            ? "conversation-tab-hidden absolute inset-0 invisible pointer-events-none"
            : canTileG
              ? cn(
                  "relative h-full min-w-[24rem] flex-1 overflow-hidden",
                  indexInGroup > 0 && "border-l border-border/50"
                )
              : visible
                ? "h-full"
                : "conversation-tab-hidden absolute inset-0 invisible pointer-events-none"
        )}
        onPointerDownCapture={
          visible && !active ? () => switchTab(tab.id) : undefined
        }
      >
        {/* The visible active cue is now the composer's flowing gradient border
            (see message-input.tsx); keep a non-visual cue for assistive tech
            when several sessions are visible (tiled and/or split). */}
        {(isSplit || canTileG) && active && (
          <span className="sr-only">{t("activeConversationIndicator")}</span>
        )}
        {/* A backgrounded tab is kept mounted and merely hidden (its session is
            still live), but a "查看会话" drawer opened from it portals to the
            body — so without this it went on painting over whichever tab the
            user switched to. The flag is additive, so a visible tab inside a
            covered workspace stays hidden. */}
        <OverlayHostHiddenProvider hidden={!visible}>
          {view}
        </OverlayHostHiddenProvider>
      </div>
    )
  }

  // Plain function (NOT a component defined in render — that type identity
  // would change every render and remount the whole shell subtree).
  const renderGroupShell = (groupId: string) => {
    const inScope = groupRects.has(groupId)
    const rect = groupRects.get(groupId) ?? { x: 0, y: 0, w: 100, h: 100 }
    const groupTabs = tabsByGroup.get(groupId) ?? []
    const visibleGroupTabs = groupTabs.filter((tab) =>
      visibleTabIds.has(tab.id)
    )
    const canTileG = !!tileByGroup[groupId] && visibleGroupTabs.length > 1
    // The shell contains only content, keeping live views mounted across
    // split flips. All groups share the active conversation's top bar.
    return (
      <div
        key={groupId}
        data-conv-group-shell={groupId}
        className="absolute flex min-h-0 flex-col overflow-hidden"
        style={
          {
            left: `${rect.x}%`,
            top: `${rect.y}%`,
            width: `${rect.w}%`,
            height: `${rect.h}%`,
            visibility: inScope ? undefined : "hidden",
            pointerEvents: inScope ? undefined : "none",
            // Liquid Glass: the top bar floats over the groups along the
            // column's top edge, and their transcripts scroll under it.
            [GLASS_TOP_INSET_VAR]:
              hasTopBar && rect.y === 0 ? GLASS_TOP_BAR_HEIGHT : "0px",
          } as CSSProperties
        }
      >
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <TileScrollContainer canTile={canTileG}>
            <div
              className={cn(
                "relative h-full",
                canTileG && "flex min-w-full flex-row"
              )}
            >
              {/* Strip order reaches the screen only through CSS `order`:
                  a reorder that moved these nodes would reset each moved
                  transcript's scroll offset and blank it (see
                  stableTabViewOrder). */}
              {stableTabViewOrder(groupTabs).map(({ tab, visualIndex }) =>
                renderTabWrapper(tab, visualIndex, groupId, canTileG)
              )}
            </div>
          </TileScrollContainer>
          {/* Drop-target cue while a tab from another group hovers here. */}
          {dragOverGroupId === groupId && (
            <div className="pointer-events-none absolute inset-0 z-30 bg-primary/5 ring-2 ring-inset ring-primary/30" />
          )}
        </div>
      </div>
    )
  }

  // A single header follows the active conversation in every layout.
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null
  const hasTopBar = activeTab !== null
  const activeTabFolder = activeTab
    ? allFolders.find((f) => f.id === activeTab.folderId)
    : undefined

  return (
    <>
      <div className="relative flex h-full min-h-0 flex-col overflow-hidden">
        {activeTab && (
          // The scroll edge (handoff 6.5): a 64px fade from the window's
          // top, over the 52px top bar and 12px below it, in place of the
          // bar's old divider line.
          <div
            aria-hidden
            data-glass-scroll-edge=""
            className="glass-scroll-edge absolute inset-x-0 top-0 z-10 h-16"
          />
        )}
        {activeTab && (
          <div className="absolute inset-x-0 top-0 z-20">
            <ConversationDetailHeader
              leadingReserve={<ConversationCornerReserve side="left" />}
              trailingReserve={<ConversationCornerReserve side="right" />}
              actions={
                <>
                  <SessionCommentsButton
                    conversationId={activeTab.conversationId}
                  />
                  <ConversationMaximizeButton />
                </>
              }
              actionsInCorner={actionsInCorner}
              tabId={activeTab.id}
              conversationId={activeTab.conversationId}
              runtimeConversationId={activeTab.runtimeConversationId ?? null}
              folderId={activeTab.folderId}
              folderPath={activeTabFolder?.path}
              title={activeTab.title}
              status={activeTab.status as ConversationStatus | undefined}
            />
          </div>
        )}
        <ContextMenu
          open={panelMenu.open}
          onOpenChange={panelMenu.onOpenChange}
        >
          <ContextMenuTrigger asChild>
            <div
              ref={groupContainerRef}
              className="relative min-h-0 flex-1 overflow-hidden"
              onPointerDownCapture={panelMenu.onPointerDownCapture}
            >
              {/* Flat sibling shells keyed by stable group id + divider
                  overlays — stable across every split/tile flip, otherwise
                  sibling tabs remount and a live streaming response is torn
                  down. */}
              {orderedGroupIds.map((groupId) => renderGroupShell(groupId))}
              {/* The handles resize the on-screen view's own layout (a
                  folder's, while tabs follow the folder), which the visible
                  one only differs from before the tab set is known. */}
              {isSplit &&
                visibleLayout === groupLayout &&
                groupHandles.map((handle) => (
                  <GroupSplitHandle
                    key={`${handle.splitId}:${handle.index}`}
                    handle={handle}
                    containerRef={groupContainerRef}
                    onResize={resizeGroupSplit}
                  />
                ))}
              {/* The selected folder has nothing open: every shell above is
                  hidden, other folders' live tabs included. */}
              {tabsFollowFolder && visibleTabs.length === 0 && (
                <div className="absolute inset-0">
                  <FolderTabsEmptyState />
                </div>
              )}
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem
              disabled={!folder?.path}
              onSelect={handleNewConversation}
            >
              <SquarePen className="h-4 w-4" />
              {t("newConversation")}
            </ContextMenuItem>
            <ContextMenuSub>
              <ContextMenuSubTrigger disabled={!canExport}>
                <Download className="h-4 w-4" />
                {t("exportConversation")}
              </ContextMenuSubTrigger>
              <ContextMenuSubContent>
                <ContextMenuItem onSelect={handleExportImage}>
                  <FileImage className="h-4 w-4" />
                  {t("exportImage")}
                </ContextMenuItem>
                <ContextMenuItem onSelect={handleExportMarkdown}>
                  <FileText className="h-4 w-4" />
                  {t("exportMarkdown")}
                </ContextMenuItem>
                <ContextMenuItem onSelect={handleExportHtml}>
                  <FileCode className="h-4 w-4" />
                  {t("exportHtml")}
                </ContextMenuItem>
              </ContextMenuSubContent>
            </ContextMenuSub>
            <ContextMenuItem
              disabled={!canReloadActiveConversation}
              onSelect={handleReloadActiveConversation}
            >
              <RefreshCw className="h-4 w-4" />
              {t("reload")}
            </ContextMenuItem>
            <ContextMenuItem
              disabled={!activeSessionSummary}
              onSelect={() => setDetailsOpen(true)}
            >
              <Info className="h-4 w-4" />
              {tDetails("menuLabel")}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem
              disabled={!activeTabId}
              onSelect={handleCloseActiveTab}
            >
              <X className="h-4 w-4" />
              {t("closeConversation")}
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      </div>
      <TabDragGhost />
      {activeSessionSummary && (
        <SessionDetailsDialog
          open={detailsOpen}
          onOpenChange={setDetailsOpen}
          summary={activeSessionSummary}
          stats={activeSessionStats}
          model={activeSessionModel}
        />
      )}
    </>
  )
}
