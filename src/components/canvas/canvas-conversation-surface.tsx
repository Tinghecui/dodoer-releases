"use client"

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { AgentSelector } from "@/components/chat/agent-selector"
import { ConversationShell } from "@/components/chat/conversation-shell"
import type { ConversationFolderPickerOverride } from "@/components/chat/conversation-context-bar"
import { FeedbackNotesDisplay } from "@/components/chat/feedback-notes-display"
import type { ComposerInjectContent } from "@/components/chat/message-input"
import type { QueueFailedHeadNotice } from "@/components/chat/message-queue-display"
import {
  MessageListView,
  type LiveRunsSource,
} from "@/components/message/message-list-view"
import { useAcpActions } from "@/contexts/acp-connections-context"
import { useAcpAgents } from "@/hooks/use-acp-agents"
import { useConnectionLifecycle } from "@/hooks/use-connection-lifecycle"
import { useConversationDetail } from "@/hooks/use-conversation-detail"
import { useFeedbackEnabled } from "@/hooks/use-feedback-enabled"
import {
  deliveredClientMessageIds,
  firstUserTurnText,
  messageQueueStorageKey,
  useMessageQueue,
} from "@/hooks/use-message-queue"
import { useWebOffline } from "@/hooks/use-web-offline"
import { useQueueConnectWatchdog } from "@/hooks/use-queue-connect-watchdog"
import { useSessionFeedback } from "@/hooks/use-session-feedback"
import {
  acpStopAsyncTask,
  createChatConversation,
  createConversation,
  createChatDir,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { notify } from "@/lib/notify"
import { getAgentLabel } from "@/lib/custom-agents"
import { useCoworkText } from "@/lib/cowork/i18n"
import {
  appendToStoredQueue,
  liveQueueRegistered,
} from "@/lib/cowork/message-queue-storage"
import {
  AnsweredByOtherContext,
  ModelSwitchContext,
  useAnsweredByOther,
} from "@/lib/cowork/model-switch"
import {
  buildSteerPayload,
  extractUserImagesFromDraft,
  getPromptDraftDisplayText,
  promptDraftTitleSeed,
} from "@/lib/prompt-draft"
import { flushRetryDelayMs, shouldQueueDirectSend } from "@/lib/queue-flush"
import { deliverQueuedSteer } from "@/lib/queued-steer"
import { saveModePreference } from "@/lib/selector-prefs-storage"
import type {
  AgentType,
  ContentBlock,
  MessageTurn,
  PlanApprovalAnswer,
  PromptDraft,
  PromptInputBlock,
  QuestionAnswer,
} from "@/lib/types"
import { cn, randomUUID } from "@/lib/utils"
import { canControlConnection } from "@/lib/connection-control"
import { userPromptHistory } from "@/lib/composer-history"
import { turnEndedSince, type TurnEndObserved } from "@/lib/turn-end-signal"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  getTimelineTurns,
  useConversationRuntimeActions,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"
import { useShallow } from "zustand/react/shallow"

/**
 * A live conversation rendered INSIDE a canvas card: transcript, composer,
 * streaming reply, permission / question / plan-approval prompts, and the
 * mode & config selectors.
 *
 * It is deliberately NOT `ConversationTabView` (conversation-detail-panel.tsx),
 * which is welded to the tab store — it resolves its folder from its own tab
 * row, binds drafts through `bindConversationTab`, and pins/closes tabs. A
 * canvas card has no tab. Instead this composes the SAME primitives that view
 * is built from, so the behaviour that matters is shared code rather than a
 * copy:
 *
 *   `useConnectionLifecycle`  connect / send / cancel / respond-permission
 *   `useConversationDetail`   the persisted transcript
 *   `registerLiveMessageSink` streaming deltas → the runtime store
 *   `MessageListView`         the transcript (reads turns by conversation id)
 *   `ConversationShell`       composer + the three interrupt dialogs
 *   `useMessageQueue`         the send queue (+ `queue-flush` helpers)
 *   `useSessionFeedback`      steering a message into the running turn
 *
 * A bound conversation queues and steers like a workspace tab: a message
 * written while the agent answers waits in the queue above the composer (edit,
 * delete, reorder, retry) and goes out one per turn end; the composer's steer
 * button and a queued row's steer insert into the running turn where the
 * session has a channel for it. A DRAFT card has no queue (see `queueEnabled`):
 * a message written while it answers stays in the composer, and its first
 * send, if bounced, is handed back there.
 *
 * The queue's connect watchdog is the tab view's too (`useQueueConnectWatchdog`,
 * #2112): a message waiting on a connection that errors, never comes up, or is
 * merely slow is failed with a retry, or told how long it has waited, instead
 * of sitting under "waiting for the agent" for good.
 *
 * What it deliberately leaves out: transcript export and the welcome-page quick
 * actions. Those belong to the full workspace surface, which the card's "open
 * in workspace" menu entry is one click away from.
 *
 * `contextKey` is the ACP connection key and must be STABLE for the card's
 * lifetime; when this conversation is also open in a workspace tab, the two
 * keys differ and the second one attaches to the first's connection as a
 * co-controlling viewer (see the discovery gate in `acp-connections-context`).
 */

// Matches the repo's other pre-paint effects (`agent-selector`,
// `use-reference-search`): the same hook, minus the warning under the static
// export's prerender, where there is no layout to read.
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect

/** Where an unsent draft card will create its conversation. */
export type CanvasDraftTarget =
  | { kind: "folder"; folderId: number; workingDir: string }
  | { kind: "chat" }

interface CanvasConversationSurfaceProps {
  contextKey: string
  /** Persisted conversation, or `null` for a draft that hasn't been sent yet. */
  conversationId: number | null
  agentType: AgentType
  /** Draft cards let the user switch agents before the first send. */
  onAgentTypeChange?: (agentType: AgentType) => void
  /** Draft cards only — where the conversation will be created. */
  draftTarget?: CanvasDraftTarget
  /**
   * Fired once the draft's first send created the row, so the canvas can
   * persist the card as a real `kind=conversation` node and drop the draft.
   */
  onConversationCreated?: (conversationId: number, folderId: number) => void
  /**
   * True while the first send is minting the conversation row. The draft card
   * hides its discard button for that window — the row and the prompt are
   * already in flight and cannot be recalled.
   */
  onCreatingChange?: (creating: boolean) => void
  /** Keep a text selection from this card's transcript as a note on the board.
   *  Omitted where the caller has no geometry to place one (draft cards), and
   *  the bubble then simply doesn't offer it. MUST be referentially stable. */
  onSaveSelectionAsNote?: (text: string) => void
  /**
   * Identity + switching for the folder chip under the composer. A canvas card
   * has no tab, and without this the chip resolves the workspace's ACTIVE tab
   * instead — every card showed that tab's folder and switching moved that tab.
   */
  folderPickerOverride?: ConversationFolderPickerOverride
  /** Focus/priority hint for the connection lifecycle and the transcript. */
  isActive?: boolean
  className?: string
  /**
   * 头脑风暴（#2067）的「开始讨论」：外面交来一句话，当作用户在输入框里发的
   * 消息送出。走和输入框同一条路：连上了就发，没连上先进排队区（带重试），
   * 连上后自动发。每个 `id` 只发一次。只对已经建好的对话有用。
   */
  sendRequest?: { id: string; text: string } | null
}

/**
 * Stable negative runtime key for a draft (mirrors `ConversationTabView`'s
 * `buildVirtualConversationId`): the runtime session must exist before the row
 * does, and it must not move when the row arrives.
 *
 * Seeded on the CONTEXT KEY rather than on the draft's own id because the two
 * cards involved in a first send are not the same card. The draft's transcript
 * — the optimistic user turn, the reply in flight, `awaiting_persist` — lives
 * under this id, and the pinned card that replaces it mounts on the real
 * conversation id. That card INHERITS the draft's context key (see
 * `materializeDraft`), so this function is how the hand-off names the session
 * it has to carry over. Exported for exactly that one caller.
 */
export function draftRuntimeConversationId(contextKey: string): number {
  let hash = 0
  for (let i = 0; i < contextKey.length; i += 1) {
    hash = (hash * 31 + contextKey.charCodeAt(i)) | 0
  }
  return -(Math.abs(hash) + 1)
}

/**
 * The stored-queue key this surface may use, or `null` to keep its queue in
 * memory only.
 *
 * The storage claim (`acquireStoredQueue`) is per WINDOW, so it cannot tell a
 * card from a workspace tab of the same window showing the same conversation —
 * and the workspace stays mounted under the canvas and the dispatcher page.
 * Both would take the key: each would read the other's waiting messages back
 * as failed copies with a retry button (the same message sent twice, one click
 * away), and each change would overwrite the other's stored copy. So the
 * surface that got there first keeps the key, and a card that finds a live
 * queue already registered under it queues in memory only. Decided once per
 * key: this card's own queue registers under it right after.
 */
function useUncontestedQueueKey(key: string | null): string | null {
  const [decision, setDecision] = useState(() => ({
    key,
    free: key != null && !liveQueueRegistered(key),
  }))
  if (decision.key !== key) {
    // Adjusting state during render (the React-sanctioned form): the queue
    // hook below must see the decided key on this very render.
    setDecision({ key, free: key != null && !liveQueueRegistered(key) })
  }
  return decision.key === key && decision.free ? key : null
}

function buildOptimisticUserTurn(draft: PromptDraft, fallback: string) {
  const text = getPromptDraftDisplayText(draft, fallback)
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
  } satisfies MessageTurn
}

/** 已经交给发送路的 `sendRequest` id（见上）。 */
const handledSendRequestIds = new Set<string>()

export function CanvasConversationSurface({
  contextKey,
  conversationId,
  agentType,
  onAgentTypeChange,
  draftTarget,
  onConversationCreated,
  onCreatingChange,
  onSaveSelectionAsNote,
  folderPickerOverride,
  isActive = true,
  className,
  sendRequest,
}: CanvasConversationSurfaceProps) {
  const t = useTranslations("Canvas")
  const sharedT = useTranslations("Folder.chat.shared")
  const tAsyncTasks = useTranslations("Folder.chat.asyncTasks")
  const tComposer = useTranslations("Folder.chat.messageInput")
  const tQueue = useTranslations("Folder.chat.messageQueue")
  const coworkT = useCoworkText()
  const acpActions = useAcpActions()
  const {
    appendOptimisticTurn,
    removeOptimisticTurn,
    completeTurn,
    migrateConversation,
    refetchDetail,
    setDbConversationId,
    setExternalId,
    setLiveMessage,
    setSyncState,
    syncTurnMetadata,
  } = useConversationRuntimeActions()
  const refreshConversations = useAppWorkspaceStore(
    (s) => s.refreshConversations
  )
  const upsertFolder = useAppWorkspaceStore((s) => s.upsertFolder)

  // Fixed at mount, like the tab view's: a draft streams under a virtual id and
  // must keep it after the real row lands, or the live turn loses its session.
  const [effectiveConversationId] = useState(
    () => conversationId ?? draftRuntimeConversationId(contextKey)
  )
  // Whether this card is RE-ENTERING a runtime session some earlier surface
  // already loaded, rather than opening one cold — see the repair effect below.
  // Read at mount, before the hand-off effect can create one, so a card
  // arriving from a draft (whose session is still filed under the draft's
  // virtual id) correctly reads false and is left alone.
  const [reEnteringSession] = useState(
    () =>
      conversationId != null &&
      useConversationRuntimeStore
        .getState()
        .byConversationId.get(conversationId)?.detail != null
  )
  const [createdConversationId, setCreatedConversationId] = useState<
    number | null
  >(null)
  const dbConversationId = conversationId ?? createdConversationId
  const dbConversationIdRef = useRef(dbConversationId)
  useEffect(() => {
    dbConversationIdRef.current = dbConversationId
  }, [dbConversationId])

  /**
   * Adopt the session a draft was streaming into, if this card is the one that
   * replaced it.
   *
   * A pinned card minted by a first send INHERITS the draft's connection key
   * (see `materializeDraft`), and the draft ran under the runtime id that key
   * derives — there was no row yet when the user hit send, so the message they
   * sent, the reply already answering it, and the `awaiting_persist` that keeps
   * the next detail fetch from overwriting either, are all still filed under
   * it. Without this the card mounts on an empty session: the transcript says
   * there are no messages yet, and since the live sink follows the connection
   * key, the agent's answer arrives on its own with the user's message missing.
   *
   * It belongs HERE, in the arriving card, and not in the swap that creates it.
   * ReactFlow applies a changed `nodes` prop from a PASSIVE effect
   * (`StoreUpdater`), so the draft card outlives the render that drops it from
   * the board's node list — and a browser paint can fall in that gap. Moving
   * the session out any earlier empties it under a card that is still on
   * screen, which paints exactly the "no messages yet" this repairs.
   *
   * A layout effect lands it before this card's own first paint. Cards that
   * never were drafts name a session that was never created, and the reducer
   * ignores those; running twice is likewise a no-op, since the second call
   * finds nothing to move.
   */
  useIsomorphicLayoutEffect(() => {
    if (conversationId == null) return
    migrateConversation(
      draftRuntimeConversationId(contextKey),
      effectiveConversationId
    )
  }, [contextKey, conversationId, effectiveConversationId, migrateConversation])

  // Cowork fork: no pick until one is made in this card. Upstream seeded this
  // browser's last mode for the agent type — another conversation's — which
  // the next send then applied; the backend applies the conversation's own on
  // connect (`session_prefs`).
  const [modeId, setModeId] = useState<string | null>(null)
  // Sends handed back to the composer, which cleared itself as each went out
  // (see the bounce handler in `handleSend`). Oldest first, offered one at a
  // time: a second can bounce before the composer has taken the first.
  const [composerHandBacks, setComposerHandBacks] = useState<
    ComposerInjectContent[]
  >([])
  const handleComposerHandBackConsumed = useCallback(
    () => setComposerHandBacks((pending) => pending.slice(1)),
    []
  )
  const [sendSignal, setSendSignal] = useState(0)
  const creatingRef = useRef(false)
  // Mirrors `creatingRef` as state, purely so the card can refuse to be thrown
  // away mid-creation: the row is already being written and the prompt is
  // already on its way, so a discard here would leave a conversation nobody can
  // see and an agent nobody asked to run.
  const [creating, setCreating] = useState(false)
  useEffect(() => {
    onCreatingChange?.(creating)
  }, [creating, onCreatingChange])
  // Draft cards mint their chat scratch dir once, so the ACP cwd never moves
  // between the eager connect and the first send.
  const chatDirRef = useRef<string | null>(null)
  const [chatDir, setChatDir] = useState<string | null>(null)

  const {
    detail,
    loading: detailLoading,
    error: detailError,
    acpLoadError,
  } = useConversationDetail(effectiveConversationId)

  const { externalId: runtimeExternalId } = useConversationRuntimeStore(
    useShallow((s) => ({
      externalId: s.byConversationId.get(effectiveConversationId)?.externalId,
    }))
  )
  const externalId =
    detail?.summary.external_id ?? runtimeExternalId ?? undefined

  // A persisted conversation must not connect before its stored session id has
  // arrived. `sessionId: undefined` makes the backend take `session/new`, and
  // the next prompt overwrites `external_id` with that fresh session — the
  // history the card is displaying is orphaned to an agent nobody can reach
  // again. The tab view gates on the same condition; a canvas card needs it
  // MORE, because a dormant card's detail fetch is still in flight at the
  // moment the user's first touch flips it live. cline can't resume a session
  // at all, so it never waits. A failed fetch waits forever rather than
  // guessing: the error is already on screen with a retry.
  const awaitingHistoricalSessionId =
    dbConversationId != null &&
    agentType !== "cline" &&
    (detailLoading || detailError != null || acpLoadError != null) &&
    externalId == null

  const summary = useAppWorkspaceStore((s) =>
    dbConversationId != null
      ? (s.conversations.find((c) => c.id === dbConversationId) ?? null)
      : null
  )
  // Cowork fork (#1818): a conversation the workspace lists don't carry (the
  // dispatcher's, whose folder every list leaves out) has no summary here;
  // its host passes the folder as `draftTarget`, and without it the send went
  // out with a conversation id but no folder id and the backend refused it.
  const boundFolderId =
    summary?.folder_id ??
    (draftTarget?.kind === "folder" ? draftTarget.folderId : null)
  const folderPath = useAppWorkspaceStore((s) => {
    const id =
      boundFolderId ??
      (draftTarget?.kind === "folder" ? draftTarget.folderId : null)
    return id != null
      ? (s.allFolders.find((f) => f.id === id)?.path ?? null)
      : null
  })

  const workingDir =
    folderPath ??
    (draftTarget?.kind === "folder" ? draftTarget.workingDir : null) ??
    chatDir ??
    undefined
  // Without a cwd there is nothing to connect to yet (a chat draft before its
  // scratch dir lands); auto-connect would fire with an undefined dir.
  const canAutoConnect =
    isActive && workingDir != null && !awaitingHistoricalSessionId

  // A folderless draft needs its scratch dir before the connection can be
  // established at all — mint it once, eagerly. Gated on `isActive` because a
  // draft card restored from a previous visit is dormant: minting there would
  // leave a fresh scratch directory on disk on every single canvas visit, for a
  // card the user may never touch again.
  useEffect(() => {
    if (!isActive) return
    if (draftTarget?.kind !== "chat") return
    if (chatDirRef.current != null) return
    let cancelled = false
    void (async () => {
      try {
        const dir = await createChatDir()
        if (cancelled) return
        chatDirRef.current = dir.path
        setChatDir(dir.path)
      } catch (e) {
        console.error("[canvas] prepare chat dir:", e)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [draftTarget?.kind, isActive])

  const {
    conn,
    modeLoading,
    configOptionsLoading,
    selectorsLoading,
    autoConnectError,
    handleFocus,
    retargetConnection,
    forceReconnect,
    handleSend: lifecycleSend,
    handleSetConfigOption,
    handleCancel,
    handleRespondPermission,
  } = useConnectionLifecycle({
    contextKey,
    agentType,
    isActive: canAutoConnect,
    // The historical-session wait is a WAIT, not idleness — surface it so the
    // card's composer shows selector placeholders instead of a bare row (the
    // cwd wait has nothing to report: a dormant draft card isn't opening).
    preparing: isActive && awaitingHistoricalSessionId,
    workingDir,
    sessionId:
      dbConversationId != null && agentType !== "cline"
        ? externalId
        : undefined,
    // Cross-surface viewer attach: when this conversation is already live on
    // another surface (a workspace tab, another window), join that connection
    // instead of spawning a second agent for the same session.
    conversationId: dbConversationId ?? undefined,
  })
  const connStatus = conn.status
  const connSessionId = conn.sessionId

  // A draft card can switch agents, and `connect()` tears the previous agent's
  // connection down only once the new pick gets past its preflight. Until then
  // — and for good when the pick can't connect at all — the connection under
  // this key still belongs to the agent the user just left, often already
  // `connected`. Never present it as the selected agent's: its mode and config
  // chips are not this agent's, and a send would reach the agent the user left
  // while the conversation row is filed under the one they picked. Same rule as
  // the tab view's `connIsForOtherAgent` (conversation-detail-panel.tsx).
  const connIsForOtherAgent =
    conn.agentType != null && conn.agentType !== agentType
  // Enabled and platform-available, yet nothing installed: the preflight
  // refuses such an agent before it tears anything down, so a switch to one
  // never gets past the old connection.
  const { agents: acpAgents } = useAcpAgents()
  const selectedAgentNotInstalled = useMemo(() => {
    const info = acpAgents.find((a) => a.agent_type === agentType)
    return (
      info != null && info.enabled && info.available && !info.installed_version
    )
  }, [acpAgents, agentType])
  // What the composer shows. Only ever differs from `connStatus` while the
  // connection belongs to another agent: still `connecting` while the switch
  // can complete, `disconnected` when the selected agent can't connect at all.
  const composerStatus = connIsForOtherAgent
    ? selectedAgentNotInstalled
      ? "disconnected"
      : "connecting"
    : connStatus
  // Cowork fork: never another conversation's selector values from the
  // per-agent-type cache — the placeholder until this session's agent reports
  // (see `useConnection`).
  const effectiveModes = connIsForOtherAgent ? null : conn.modes
  const effectiveConfigOptions = connIsForOtherAgent ? null : conn.configOptions
  const connectionCommands = connIsForOtherAgent ? null : conn.availableCommands

  /**
   * Re-entry repair: let the database have the last word on a session this
   * card is coming back to.
   *
   * The canvas is a full-page route, so leaving it for the tasks or token page
   * UNMOUNTS every card, while the workspace's own tabs are merely hidden. A
   * card therefore has to survive its conversation moving on without it, and
   * the runtime session it leaves behind does not:
   *
   *   - the live-message sink is registered by THIS component, so `liveMessage`
   *     stops advancing the instant the card unmounts while the agent keeps
   *     streaming. The global `turn_complete` handler that promotes turns for
   *     conversations with no tab open then drains that frozen partial into
   *     `localTurns`, where it masks the complete persisted reply;
   *   - `awaiting_persist`, pinned by the send, is cleared only by a completion
   *     this client observed — a turn that ends unwatched, or dies with its
   *     connection and emits no completion at all, leaves it pinned with the
   *     optimistic user turn duplicated underneath;
   *   - and `useConversationDetail` never re-fetches a detail it already holds,
   *     so none of it heals. Collapsing and re-expanding the card, or coming
   *     back tomorrow, shows the same truncated transcript until the app
   *     restarts.
   *
   * Unpinning `awaiting_persist` first is what lets `FETCH_DETAIL_SUCCESS`
   * replace those buffers, and it re-arms the `SET_LIVE_MESSAGE` guard against
   * the settled replay a reconnect pushes — which is why this effect is
   * declared ABOVE the sink registration below, whose setup replays that very
   * message. It is gated on this card's own connection not being the one
   * prompting, because then the send really is still in flight. A turn running
   * anywhere ELSE is protected by the fetch itself: the backend stamps
   * `in_flight_user_turn_id` on a mid-turn detail and the reducer keeps every
   * live buffer for those — so a reply streaming in right now survives this
   * untouched, and only a settled one is replaced.
   *
   * The one state neither guard covers is a prompt that has left `handleSend`
   * but not yet reached the backend: `sendPrompt` does not set `prompting`
   * optimistically, and the detail cannot be marked in-flight for a turn nobody
   * has been told about. Re-entering THERE would clear the optimistic echo of a
   * message that is on its way. Reaching it means leaving the canvas and coming
   * back inside a single `acp_prompt` round trip — two deliberate navigations,
   * milliseconds apart — and the message itself is not lost either way, since
   * the backend goes on to persist it and the next fetch shows it. Closing it
   * would take a send timestamp the runtime store does not keep; it is left
   * open knowingly rather than by omission.
   *
   * Latching after ONE pass — even a pass that found the card's own connection
   * prompting and so left the pin alone — is likewise deliberate. This is the
   * fallback for turns that ended while the card was ABSENT; a turn that ends
   * while it is MOUNTED is settled by the prompting → idle edge below, which
   * fires for a connection that was removed as readily as one that finished
   * (`useConnection` reports a missing entry as `status: null`). Retrying here
   * would only race that.
   */
  const repairedRef = useRef(false)
  useEffect(() => {
    if (!reEnteringSession || repairedRef.current) return
    repairedRef.current = true
    const session = useConversationRuntimeStore
      .getState()
      .byConversationId.get(effectiveConversationId)
    if (
      session?.syncState === "awaiting_persist" &&
      connStatus !== "prompting"
    ) {
      setSyncState(effectiveConversationId, "idle")
    }
    refetchDetail(effectiveConversationId)
  }, [
    connStatus,
    effectiveConversationId,
    reEnteringSession,
    refetchDetail,
    setSyncState,
  ])

  // Streaming deltas → runtime store, keyed by the CONNECTION and written into
  // this card's runtime session. Registered per contextKey, so a workspace tab
  // showing the same conversation keeps its own sink; both write the same data.
  useEffect(() => {
    return acpActions.registerLiveMessageSink(
      contextKey,
      (liveMessage, isLive) =>
        setLiveMessage(effectiveConversationId, liveMessage, isLive)
    )
  }, [acpActions, contextKey, effectiveConversationId, setLiveMessage])

  // Mirror the resolved session id into the runtime store so a reconnect
  // resumes the same agent session instead of falling back to session/new.
  useEffect(() => {
    if (!connSessionId) return
    setExternalId(effectiveConversationId, connSessionId)
  }, [connSessionId, effectiveConversationId, setExternalId])

  // Promote the finished turn on the prompting → idle edge, then refresh the
  // per-turn metadata (token counts, duration) the summary row shows.
  // #1931：重连补发的整轮没有这个边沿，连接的结束计数变了也算（`turnEndedSince`）。
  const connTurnEndSeq = conn.turnEndSeq
  const prevStatusRef = useRef<TurnEndObserved>({
    status: connStatus,
    turnEndSeq: connTurnEndSeq,
  })
  const syncCancelRef = useRef<(() => void) | null>(null)
  useEffect(() => {
    const prev = prevStatusRef.current
    const next = { status: connStatus, turnEndSeq: connTurnEndSeq }
    prevStatusRef.current = next
    if (!turnEndedSince(prev, next)) return
    completeTurn(effectiveConversationId)
    syncCancelRef.current?.()
    syncCancelRef.current = null
    const persistedId = dbConversationIdRef.current
    if (persistedId && persistedId > 0) {
      syncCancelRef.current = syncTurnMetadata(
        persistedId,
        effectiveConversationId
      )
    }
  }, [
    completeTurn,
    connStatus,
    connTurnEndSeq,
    effectiveConversationId,
    syncTurnMetadata,
  ])
  useEffect(() => () => syncCancelRef.current?.(), [])

  // The send queue, the same hook and flush rules as the tab view's
  // (`ConversationTabView`). Only for a bound conversation: a draft has no
  // conversation to key a stored queue on, and its first send has to create
  // the row before anything can go out — it keeps the composer hand-back in
  // `handleSend` and gets the queue once the row exists.
  const queueEnabled = dbConversationId != null
  const queueStorageKey = useUncontestedQueueKey(
    dbConversationId != null ? messageQueueStorageKey(dbConversationId) : null
  )
  const {
    queue: msgQueue,
    enqueue: mqEnqueue,
    requeueFront: mqRequeueFront,
    requeueFailed: mqRequeueFailed,
    retry: mqRetry,
    retryAll: mqRetryAll,
    failHead: mqFailHead,
    getQueueLength: mqGetQueueLength,
    dequeue: mqDequeue,
    settle: mqSettle,
    stampInFlight: mqStampInFlight,
    dropDelivered: mqDropDelivered,
    remove: mqRemove,
    reorder: mqReorder,
    moveToFront: mqMoveToFront,
    updateItem: mqUpdateItem,
    editingItemId: mqEditingItemId,
    startEditing: mqStartEditing,
    cancelEditing: mqCancelEditing,
    setSendTimeMode: mqSetSendTimeMode,
  } = useMessageQueue(queueStorageKey, {
    // #2745：已保存的会话排队区放在服务端，由服务端发
    serverConversationId: dbConversationId,
  })
  // A memory-only queue (another surface holds the stored one) would die with
  // this card — and leaving the canvas unmounts every card. Whatever is still
  // waiting is handed to the stored queue on the way out, where the surface
  // holding it picks it up at once, failed with a retry: it never went out.
  const handOverRef = useRef<{ key: string | null; queue: typeof msgQueue }>({
    key: null,
    queue: [],
  })
  useEffect(() => {
    handOverRef.current = {
      key:
        dbConversationId != null && queueStorageKey == null
          ? messageQueueStorageKey(dbConversationId)
          : null,
      queue: msgQueue,
    }
  }, [dbConversationId, queueStorageKey, msgQueue])
  useEffect(
    () => () => {
      const { key, queue } = handOverRef.current
      if (key == null) return
      // #2745：服务端那几条不用交（服务端存着、会照常发）
      appendToStoredQueue(
        key,
        queue
          .filter((item) => !item.onServer)
          .map((item) => ({ ...item, failure: "send_failed" as const }))
      )
    },
    []
  )
  // #970, as in the tab view: a message read back as failed after a reload
  // that the conversation shows it already received is dropped, not offered
  // for a second send.
  const pendingUserMessageId = conn.pendingUserMessage?.messageId ?? null
  const deliveredUserTurnIds = useMemo(
    () => deliveredClientMessageIds(pendingUserMessageId, detail?.turns),
    [pendingUserMessageId, detail?.turns]
  )
  const deliveredFirstUserText = useMemo(
    () =>
      firstUserTurnText(
        detail?.turns,
        detail?.turns_offset,
        pendingUserMessageId
      ),
    [detail?.turns, detail?.turns_offset, pendingUserMessageId]
  )
  useEffect(() => {
    mqDropDelivered(deliveredUserTurnIds, deliveredFirstUserText)
  }, [msgQueue, deliveredUserTurnIds, deliveredFirstUserText, mqDropDelivered])

  // Ready for a send from THIS card. The tab view's `isConnectionReady` also
  // compares the connection's cwd, for a chat draft that retargets; a card's
  // cwd never moves once it connects, so the agent check is the one that
  // applies (a draft card switching agents keeps the old one's connection).
  const connectionReady = connStatus === "connected" && !connIsForOtherAgent
  const connectionReadyRef = useRef(connectionReady)
  useEffect(() => {
    connectionReadyRef.current = connectionReady
  }, [connectionReady])
  const runtimeSyncState = useConversationRuntimeStore(
    (s) => s.byConversationId.get(effectiveConversationId)?.syncState
  )
  const dequeueRef = useRef(mqDequeue)
  useEffect(() => {
    dequeueRef.current = mqDequeue
  }, [mqDequeue])
  const handleSendRef = useRef<
    (
      draft: PromptDraft,
      modeId?: string | null,
      opts?: { fromQueueFlush?: boolean; queueItemId?: string }
    ) => void
  >(() => {})
  const selectedModeIdRef = useRef<string | null>(null)
  // Stamped when a send bounces off a turn already running, so the flush
  // backs off instead of re-sending once per round trip.
  const lastFlushBounceAtRef = useRef(0)
  // A queued row being steered into the running turn is still queued until
  // the backend confirms; the turn-end flush must not send it as well.
  const [queueSteerInFlight, setQueueSteerInFlight] = useState(false)
  const queueHeadFailed = msgQueue[0]?.failed === true
  const queueHeadEditing =
    mqEditingItemId != null && msgQueue[0]?.id === mqEditingItemId

  // Flush the head whenever the agent is idle: after the turn it was queued
  // behind (declared after the prompting → idle edge above, so it runs
  // second), and after a bounce re-queued it. `awaiting_persist` holds the
  // next item until the one just sent settles, so exactly one goes per turn.
  // A failed head waits for retry, and one open in the editor for Save/Cancel.
  useEffect(() => {
    if (!queueEnabled || !connectionReady) return
    // #2745：已保存会话的排队区由服务端发，前端一条都不发
    if (dbConversationId != null) return
    if (runtimeSyncState === "awaiting_persist") return
    if (queueSteerInFlight) return
    if (msgQueue.length === 0 || queueHeadFailed || queueHeadEditing) return
    if (selectorsLoading) return
    const wait = flushRetryDelayMs(Date.now(), lastFlushBounceAtRef.current)
    const timer = setTimeout(() => {
      if (!connectionReadyRef.current) return
      const next = dequeueRef.current()
      if (!next) return
      handleSendRef.current(
        next.draft,
        next.adoptSendTimeMode ? selectedModeIdRef.current : next.modeId,
        { fromQueueFlush: true, queueItemId: next.id }
      )
    }, wait)
    return () => clearTimeout(timer)
  }, [
    queueEnabled,
    dbConversationId,
    connectionReady,
    runtimeSyncState,
    queueSteerInFlight,
    msgQueue.length,
    queueHeadFailed,
    queueHeadEditing,
    selectorsLoading,
  ])

  // #2112：和工作区标签同一组排队保护（见 `useQueueConnectWatchdog`）。连接
  // 出错（服务日志里反复 Connected -> Error 的那种）或智能体没装，队首立刻标
  // 失败；停在「未连接」又没人去连的，等满时限再连一次并标失败；就绪后自动
  // 重试一次；只是慢的显示已等几秒和「重新连接」。草稿卡片没有排队区，不管。
  const connectFailed =
    connStatus === "error" ||
    ((connStatus == null || connStatus === "disconnected") &&
      autoConnectError != null)
  const agentUnavailable = !queueEnabled
    ? null
    : connectFailed
      ? selectedAgentNotInstalled
        ? ("not_installed" as const)
        : ("connect_failed" as const)
      : null
  const webOffline = useWebOffline()
  // #2745：服务端那几条由服务端接上会话再发，不用等这张卡片的连接。
  const localMsgQueue = useMemo(
    () => msgQueue.filter((item) => !item.onServer),
    [msgQueue]
  )
  const { queueSlowWaitSeconds, onQueueReconnect } = useQueueConnectWatchdog({
    queue: localMsgQueue,
    connStatus,
    composerConnStatus: composerStatus,
    connectionReady,
    selectorsLoading,
    isActive,
    canAutoConnect,
    agentUnavailable,
    // #2161：网页和服务器之间断了的时候整组暂停。
    linkUp: !webOffline,
    failHead: mqFailHead,
    retry: mqRetry,
    handleFocus,
    retargetConnection,
    forceReconnect,
  })

  const handleModeChange = useCallback(
    (nextModeId: string) => {
      setModeId(nextModeId)
      // The preference stores the whole mode SHAPE, not just the id, so it can
      // be shipped to the backend at connect time. Reconciled to the selected
      // agent, so a change made mid-switch can't save the previous agent's
      // mode list under this one.
      if (effectiveModes) {
        saveModePreference(agentType, {
          ...effectiveModes,
          current_mode_id: nextModeId,
        })
      }
    },
    [agentType, effectiveModes]
  )

  const handleSend = useCallback(
    (
      draft: PromptDraft,
      selectedModeIdArg?: string | null,
      // `fromQueueFlush`: the flush above sending the dequeued head — it
      // always sends, and a bounce puts it back at the FRONT. A direct send
      // joins the tail while anything is queued, so it never overtakes.
      opts?: { fromQueueFlush?: boolean; queueItemId?: string }
    ) => {
      // Bail BEFORE the optimistic turn exists. A second submit while the first
      // one is still minting the conversation row cannot be sent (there is no
      // row to send it against yet), and painting it into the transcript first
      // would leave the user looking at a message that was never delivered and
      // never rolled back.
      const alreadyPersisted = dbConversationIdRef.current != null
      if (!alreadyPersisted && (creatingRef.current || !draftTarget)) return

      const fromQueueFlush = opts?.fromQueueFlush ?? false
      const queueModeId = selectedModeIdArg ?? null
      const queueItemId = opts?.queueItemId
      // A dequeued item stays in storage until it has an outcome (#650): the
      // backend took it, or it is back in the queue under a new id.
      const settleQueued = () => {
        if (queueItemId) mqSettle(queueItemId)
      }
      if (alreadyPersisted) {
        // With a queue the composer stays open while the agent is not ready
        // (connecting, reconnecting, the other agent's connection still up);
        // the message waits there and the flush sends it once it is.
        if (!connectionReady) {
          if (fromQueueFlush) {
            mqRequeueFront(draft, queueModeId)
            settleQueued()
          } else {
            mqEnqueue(draft, queueModeId)
          }
          // Gated on the lifecycle's own readiness, and a no-op unless the
          // connection is down.
          handleFocus()
          return
        }
        if (shouldQueueDirectSend(fromQueueFlush, mqGetQueueLength())) {
          mqEnqueue(draft, queueModeId)
          return
        }
      } else if (connIsForOtherAgent) {
        // The composer already reads as not ready while the connection
        // belongs to another agent; this catches a submit that races the
        // switch.
        return
      }

      const optimisticTurn = buildOptimisticUserTurn(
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
      // #970: the copy kept in storage learns this send's message id, so a
      // reload can tell it was delivered.
      if (queueItemId) mqStampInFlight(queueItemId, optimisticTurn.id)
      // Rolled back against BOTH ids the turn can be filed under. A rejection
      // is a round trip of its own, so it can land after the row has arrived
      // and the card that replaced this one has adopted the session onto the
      // row id (see the hand-off above). Naming only the id this component
      // mounted with would then no-op on a session that no longer exists and
      // strand the failed message on the card that took over — dimmed, under a
      // typing indicator, with `awaiting_persist` pinned so no refetch clears
      // it either. Both calls ignore a turn that isn't there, so this is
      // unconditional rather than a guess about which one won.
      const rollBack = () => {
        removeOptimisticTurn(effectiveConversationId, optimisticTurn.id)
        const persistedId = dbConversationIdRef.current
        if (persistedId != null && persistedId !== effectiveConversationId) {
          removeOptimisticTurn(persistedId, optimisticTurn.id)
        }
      }

      const persistedId = dbConversationIdRef.current
      if (persistedId) {
        lifecycleSend(draft, selectedModeIdArg, {
          folderId: boundFolderId ?? undefined,
          conversationId: persistedId,
          clientMessageId: optimisticTurn.id,
          // A turn already running that this card hadn't seen yet (started on
          // another surface, or its `prompting` still on the way): the message
          // waits in the queue — at the front if it was the head — and the
          // flush backs off before trying again.
          onTurnInProgress: () => {
            lastFlushBounceAtRef.current = Date.now()
            rollBack()
            if (fromQueueFlush) mqRequeueFront(draft, queueModeId)
            else mqEnqueue(draft, queueModeId)
            settleQueued()
          },
          // Any other failure (the lifecycle already said so): back at the
          // front, failed, with retry and delete; the rest wait behind it.
          onSendFailed: () => {
            rollBack()
            mqRequeueFailed(draft, queueModeId)
            settleQueued()
          },
          onSendAccepted: settleQueued,
        })
        return
      }

      // A draft card has no queue yet, so its first send, bounced or failed,
      // has nowhere to wait. 输入框发送时已经清空了，撤掉消息以后把原话还回
      // 输入框（#1818），不然用户打的话就没了。失败提示发送那一层已经弹过了，
      // 这里不再弹。没等到回应的也一样还回去：宁可多留一份用户能删掉的副本，
      // 也不丢消息。
      const onSendFailed = () => {
        rollBack()
        setComposerHandBacks((pending) => [
          ...pending,
          { handBack: draft.blocks },
        ])
      }
      // A bounce (a turn already in flight) is handed back the same way, and
      // says why — the composer had cleared itself when the message went out.
      const onTurnInProgress = () => {
        onSendFailed()
        notify({
          level: "info",
          key: `held-while-responding:${contextKey}`,
          title: tComposer("heldWhileResponding"),
        })
      }

      // Draft: create the row BEFORE the prompt goes out, so the backend adopts
      // it instead of minting a duplicate (same ordering as the tab view). The
      // guard for this branch already ran above, before the optimistic turn.
      if (!draftTarget) return
      creatingRef.current = true
      setCreating(true)
      void (async () => {
        try {
          const title = promptDraftTitleSeed(
            draft,
            sharedT("attachedResources")
          )
          let newId: number
          let sendFolderId: number
          if (draftTarget.kind === "chat") {
            const res = await createChatConversation(
              agentType,
              title || undefined,
              chatDirRef.current ?? undefined
            )
            newId = res.conversationId
            sendFolderId = res.folderId
            // Seed the hidden chat folder so the card's cwd resolves on the
            // next render without waiting for a workspace refresh.
            upsertFolder(res.folder)
          } else {
            newId = await createConversation(
              draftTarget.folderId,
              agentType,
              title || undefined
            )
            sendFolderId = draftTarget.folderId
          }
          dbConversationIdRef.current = newId
          setExternalId(effectiveConversationId, connSessionId ?? null)
          setDbConversationId(effectiveConversationId, newId)
          setCreatedConversationId(newId)
          refreshConversations()
          onConversationCreated?.(newId, sendFolderId)
          lifecycleSend(draft, selectedModeIdArg, {
            folderId: sendFolderId,
            conversationId: newId,
            clientMessageId: optimisticTurn.id,
            onTurnInProgress,
            onSendFailed,
          })
        } catch (e) {
          console.error("[canvas] create conversation:", e)
          // Restore the pre-send state whole: no ghost turn stuck in
          // awaiting_persist, and the error visible rather than silent — as
          // a notification, like every verdict on a click.
          removeOptimisticTurn(effectiveConversationId, optimisticTurn.id)
          setSyncState(effectiveConversationId, "idle")
          notify({
            level: "error",
            key: `canvas-create-failed:${contextKey}`,
            title: t("createFailed"),
            description: toErrorMessage(e),
          })
        } finally {
          creatingRef.current = false
          setCreating(false)
        }
      })()
    },
    [
      agentType,
      appendOptimisticTurn,
      boundFolderId,
      connIsForOtherAgent,
      connSessionId,
      connectionReady,
      contextKey,
      draftTarget,
      effectiveConversationId,
      handleFocus,
      lifecycleSend,
      mqEnqueue,
      mqGetQueueLength,
      mqRequeueFailed,
      mqRequeueFront,
      mqSettle,
      mqStampInFlight,
      onConversationCreated,
      refreshConversations,
      removeOptimisticTurn,
      setDbConversationId,
      setExternalId,
      setSyncState,
      sharedT,
      t,
      tComposer,
      upsertFolder,
    ]
  )
  useEffect(() => {
    handleSendRef.current = handleSend
  }, [handleSend])

  // #2067：外面交来的一句话（见 `sendRequest`），每个 id 只交给 handleSend 一次。
  // 记在模块里而不是 ref 里：切到别的会话再切回来，对话界面会重新挂，同一个
  // 请求不能再发一遍。
  const sendRequestId = sendRequest?.id ?? null
  const sendRequestText = sendRequest?.text ?? ""
  useEffect(() => {
    if (sendRequestId == null || dbConversationId == null) return
    if (handledSendRequestIds.has(sendRequestId)) return
    if (!sendRequestText.trim()) return
    handledSendRequestIds.add(sendRequestId)
    handleSendRef.current({
      blocks: [{ type: "text", text: sendRequestText }],
      displayText: sendRequestText,
    })
  }, [sendRequestId, sendRequestText, dbConversationId])

  const handleAnswerQuestion = useCallback(
    (answer: string) => {
      if (connStatus !== "connected") return
      handleSend({
        blocks: [{ type: "text", text: answer }],
        displayText: answer,
      })
    },
    [connStatus, handleSend]
  )

  const handleAnswerAskQuestion = useCallback(
    (questionId: string, answer: QuestionAnswer) =>
      acpActions.answerQuestion(contextKey, questionId, answer),
    [acpActions, contextKey]
  )

  const handleAnswerPlanApproval = useCallback(
    (approvalId: string, answer: PlanApprovalAnswer) =>
      acpActions.answerPlanApproval(contextKey, approvalId, answer),
    [acpActions, contextKey]
  )

  // Client-local, like the conversation panel's — and what lets the muted
  // "recovered" line expire on its own.
  const handleSessionFailureDismiss = useCallback(
    (ids: string[]) => acpActions.dismissSessionFailures(contextKey, ids),
    [acpActions, contextKey]
  )

  /** Stop one AIR async task. `false` (the adapter declined) is surfaced —
   *  a successful stop announces itself by the row leaving the list, so
   *  silence would be indistinguishable from a click that did nothing. */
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
          title: tAsyncTasks("stopFailed", { error: toErrorMessage(err) }),
        })
        return false
      }
    },
    [conn.connectionId, tAsyncTasks]
  )

  // The work this connection has running beyond the turn, for the "N running"
  // chip on the transcript's live activity row.
  const runsAgentName = getAgentLabel(agentType)
  const liveRuns = useMemo<LiveRunsSource>(
    () => ({
      connectionId: conn.connectionId,
      asyncTasks: conn.asyncTasks,
      backgroundTasks: conn.backgroundTasks,
      delegatedChildren: conn.delegatedChildren,
      onStopAsyncTask: handleStopAsyncTask,
      agentName: runsAgentName,
    }),
    [
      conn.connectionId,
      conn.asyncTasks,
      conn.backgroundTasks,
      conn.delegatedChildren,
      handleStopAsyncTask,
      runsAgentName,
    ]
  )

  /** Turn Claude Code's Remote Control off the way the user would: by sending
   *  `/remote-control off`, which the adapter answers itself. */
  const handleRemoteControlOff = useCallback(() => {
    const command = "/remote-control off"
    handleSend({
      blocks: [{ type: "text", text: command }],
      displayText: command,
    })
  }, [handleSend])

  const connectionModes = useMemo(
    () => effectiveModes?.available_modes ?? [],
    [effectiveModes]
  )
  const connectionConfigOptions = useMemo(
    () => effectiveConfigOptions ?? [],
    [effectiveConfigOptions]
  )
  const selectedModeId = useMemo(() => {
    if (connectionModes.length === 0) return null
    if (modeId && connectionModes.some((mode) => mode.id === modeId)) {
      return modeId
    }
    return effectiveModes?.current_mode_id ?? connectionModes[0]?.id ?? null
  }, [effectiveModes, connectionModes, modeId])
  useEffect(() => {
    selectedModeIdRef.current = selectedModeId
  }, [selectedModeId])
  // #2745：`adoptSendTimeMode` 的条目等这张卡片知道了模式，再带上它交给服务端
  useEffect(() => {
    mqSetSendTimeMode(
      connectionReady && !selectorsLoading ? selectedModeId : undefined
    )
  }, [connectionReady, selectorsLoading, selectedModeId, mqSetSendTimeMode])

  // The queue's retry buttons: clear the flag and let the flush send it, and
  // bring a dropped connection back up for it (a no-op otherwise).
  const handleQueueRetry = useCallback(
    (id: string) => {
      mqRetry(id)
      handleFocus()
    },
    [mqRetry, handleFocus]
  )
  const handleQueueRetryAll = useCallback(() => {
    if (mqRetryAll() > 0) handleFocus()
  }, [mqRetryAll, handleFocus])
  // Why the failed head waits for the user, as in the tab view: the agent
  // can't be used (#2112), it was read back after a reload and may or may not
  // have been about to go (#159), or it waited too long for the agent to be
  // ready and is retried once by itself when it is (#1539, #2112).
  const queueHeadFailure = queueHeadFailed
    ? (msgQueue[0]?.failure ?? null)
    : null
  // #2764：这个会话的智能体起不来：「再连一次」强制重连、再放开这条，由排队区
  // 照常等就绪发出。卡片上不开新会话（没有标签页可开），只给这一条出路。
  const queueStuckHeadId =
    queueHeadFailure === "agent_stuck" ? (msgQueue[0]?.id ?? null) : null
  const handleStuckReconnect = useCallback(() => {
    if (queueStuckHeadId == null) return
    void forceReconnect()
    mqRetry(queueStuckHeadId)
  }, [forceReconnect, mqRetry, queueStuckHeadId])
  const queueFailedHeadNotice = useMemo<QueueFailedHeadNotice | null>(() => {
    if (!queueHeadFailed) return null
    if (agentUnavailable != null) {
      return {
        reason: tQueue(
          agentUnavailable === "not_installed"
            ? "agentNotInstalledHint"
            : "agentConnectFailedHint",
          { agent: getAgentLabel(agentType) }
        ),
      }
    }
    if (queueHeadFailure === "not_ready") {
      return {
        reason: coworkT("queueNotReadyReason", {
          agent: getAgentLabel(agentType),
        }),
      }
    }
    if (queueHeadFailure === "agent_stuck") {
      return {
        reason: coworkT("queueAgentStuckReason", {
          agent: getAgentLabel(agentType),
        }),
        action: {
          label: coworkT("queueAgentStuckReconnect"),
          onClick: handleStuckReconnect,
        },
      }
    }
    return null
  }, [
    queueHeadFailed,
    queueHeadFailure,
    handleStuckReconnect,
    agentUnavailable,
    agentType,
    tQueue,
    coworkT,
  ])
  const editingQueueDraft = useMemo(
    () =>
      mqEditingItemId == null
        ? null
        : (msgQueue.find((m) => m.id === mqEditingItemId)?.draft ?? null),
    [mqEditingItemId, msgQueue]
  )
  const handleSaveQueueEdit = useCallback(
    (draft: PromptDraft) => {
      if (mqEditingItemId) mqUpdateItem(mqEditingItemId, draft)
    },
    [mqEditingItemId, mqUpdateItem]
  )

  // Steering, the same channel as the tab view's: a native push inserts into
  // the running turn, the pull tool leaves a note the agent reads on its next
  // check. A note the turn ended before reading can be resent as a message,
  // which joins the queue.
  const feedbackEnabled = useFeedbackEnabled()
  const resendFeedbackAsPrompt = useCallback(
    (text: string) => {
      mqEnqueue({ blocks: [{ type: "text", text }], displayText: text }, null)
      handleFocus()
    },
    [mqEnqueue, handleFocus]
  )
  const feedback = useSessionFeedback({
    connectionId: conn.connectionId,
    connStatus,
    enabled: feedbackEnabled,
    steeredMessageIds: conn.steeredMessageIds,
    onResendAsPrompt: queueEnabled ? resendFeedbackAsPrompt : undefined,
  })
  const feedbackSteer = feedback.steer
  // Rethrows: the composer owns the turn-end fallback (into the queue).
  const handleSteer = useCallback(
    async (text: string, blocks?: PromptInputBlock[]) => {
      await feedbackSteer(text, blocks)
    },
    [feedbackSteer]
  )
  const steerAvailable = feedback.featureEnabled && feedback.steerAvailable
  // A queued row steered into the running turn leaves the queue once the
  // backend confirms; if the turn ended first it moves to the front and goes
  // out as the next turn instead (`deliverQueuedSteer`).
  const handleQueueSteer = useCallback(
    async (id: string) => {
      const item = msgQueue.find((m) => m.id === id)
      if (!item) return
      const payload = buildSteerPayload(item.draft)
      if (!payload) return
      // Before the first await, so the flush is already held when the
      // turn-end edge lands mid-round-trip.
      setQueueSteerInFlight(true)
      try {
        const delivered = await deliverQueuedSteer(
          () => feedbackSteer(payload.text, payload.blocks),
          () => mqMoveToFront(id)
        )
        if (delivered) mqRemove(id)
        else toast.info(tComposer("steerQueuedInstead"))
      } catch (err: unknown) {
        notify({
          level: "error",
          key: `steer-failed:${contextKey}`,
          title: tComposer(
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
      mqMoveToFront,
      mqRemove,
      tComposer,
      contextKey,
      feedback.channel,
    ]
  )

  // Arrow-key history source, read lazily on the first Up/Down (see
  // `MessageInput.getSentHistory`) so streaming tokens cost nothing here.
  const getSentHistory = useCallback(
    () =>
      userPromptHistory(
        getTimelineTurns(effectiveConversationId).map((entry) => entry.turn)
      ),
    [effectiveConversationId]
  )

  const isDraft = dbConversationId == null

  // Cowork fork: as in the tab view, the picker shows a model switch under
  // way (`model-switch.ts`).
  const modelSwitch = connIsForOtherAgent ? null : conn.modelSwitch
  const lastByOther = useAnsweredByOther(dbConversationId)
  const surface = (
    <div className={cn("flex h-full min-h-0 w-full flex-col", className)}>
      {/* `nowheel` keeps the transcript's own scroll from being eaten by the
          canvas zoom. Dragging is already confined to the card's title bar by
          the node's `dragHandle`, so the body needs no `nodrag` — and must not
          have one, or it would be one more thing to remember for every child
          added here later. */}
      <div className="nowheel flex min-h-0 flex-1 flex-col">
        <ConversationShell
          status={composerStatus}
          promptCapabilities={conn.promptCapabilities}
          defaultPath={workingDir}
          agentName={getAgentLabel(agentType)}
          claudeApiRetry={conn.claudeApiRetry}
          sessionFailures={conn.sessionFailures}
          onSessionFailureDismiss={handleSessionFailureDismiss}
          connectionId={conn.connectionId}
          remoteControl={connIsForOtherAgent ? null : conn.remoteControl}
          onRemoteControlOff={
            // #2101: any surface of this user, like the conversation panel.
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
          agentType={agentType}
          availableCommands={connectionCommands ?? []}
          promptSuggestion={connIsForOtherAgent ? null : conn.promptSuggestion}
          draftStorageKey={`canvas-draft:${contextKey}`}
          injectContent={composerHandBacks[0] ?? null}
          onInjectConsumed={handleComposerHandBackConsumed}
          getSentHistory={getSentHistory}
          // The card's own connection key doubles as its composer scope: the
          // context-usage ring and connection dot in the picker row read it as
          // a contextKey (they showed nothing at all while it was undefined).
          attachmentTabId={contextKey}
          // No tab row to find the conversation by, so the ring's saved
          // session stats (shown until the live usage arrives) need its id.
          contextConversationId={effectiveConversationId}
          folderPickerOverride={folderPickerOverride}
          isActive={isActive}
          feedbackList={
            feedback.showList ? (
              <FeedbackNotesDisplay
                notes={feedback.notes}
                expired={feedback.notesExpired}
                onResend={feedback.resendNote}
                onDismiss={feedback.dismissNote}
              />
            ) : null
          }
          // No queue for a draft card (see `queueEnabled`): without
          // `onEnqueue` its composer keeps a message written mid-turn.
          queue={queueEnabled ? msgQueue : undefined}
          onEnqueue={queueEnabled ? mqEnqueue : undefined}
          onQueueReorder={mqReorder}
          onQueueEdit={mqStartEditing}
          onQueueDelete={mqRemove}
          onQueueRetry={handleQueueRetry}
          onQueueRetryAll={handleQueueRetryAll}
          queueFailedHeadNotice={queueFailedHeadNotice}
          queueSlowWaitSeconds={queueSlowWaitSeconds}
          onQueueReconnect={onQueueReconnect}
          onQueueSteer={
            // Only into a turn that is actually running; an idle session has
            // the flush for that.
            steerAvailable && connStatus === "prompting"
              ? handleQueueSteer
              : undefined
          }
          editingItemId={mqEditingItemId}
          editingDraftText={editingQueueDraft?.displayText ?? null}
          editingDraftBlocks={editingQueueDraft?.blocks ?? null}
          isEditingQueueItem={mqEditingItemId != null}
          onSaveQueueEdit={handleSaveQueueEdit}
          onCancelQueueEdit={mqCancelEditing}
          onSteer={steerAvailable ? handleSteer : undefined}
          steerChannel={feedback.channel}
        >
          {isDraft && onAgentTypeChange && (
            <div className="flex shrink-0 justify-center border-b border-border/60 px-3 py-2">
              <AgentSelector
                align="center"
                defaultAgentType={agentType}
                onSelect={onAgentTypeChange}
                onFallback={onAgentTypeChange}
                // Draft cards can change agents during connection startup.
              />
            </div>
          )}
          <MessageListView
            conversationId={effectiveConversationId}
            // The card's own cwd, which it already knows before any
            // conversation row exists — a draft's first reply has no persisted
            // detail to derive a folder from, so without this its screenshots
            // stay unresolved until a later refetch. `undefined` (never a
            // wrong guess) leaves MessageListView's folder fallback in place.
            imageRoot={workingDir}
            agentType={agentType}
            availableCommands={connectionCommands}
            connStatus={connStatus}
            isActive={isActive}
            sendSignal={sendSignal}
            detailLoading={detailLoading}
            detailError={detailError}
            acpLoadError={acpLoadError}
            hideEmptyState={isDraft}
            onSaveNoteSelection={onSaveSelectionAsNote}
            liveRuns={liveRuns}
          />
        </ConversationShell>
      </div>
    </div>
  )
  return (
    <ModelSwitchContext.Provider value={modelSwitch}>
      <AnsweredByOtherContext.Provider value={lastByOther}>
        {surface}
      </AnsweredByOtherContext.Provider>
    </ModelSwitchContext.Provider>
  )
}
