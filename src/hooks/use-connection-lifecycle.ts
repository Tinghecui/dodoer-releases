"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { useAcpActions } from "@/contexts/acp-connections-context"
import { useTaskContext } from "@/contexts/task-context"
import { useConnection, type UseConnectionReturn } from "@/hooks/use-connection"
import {
  extractAppCommandError,
  isRateLimitedError,
  isServerUnreachableError,
  toErrorMessage,
} from "@/lib/app-error"
import { notify, resolveNotification } from "@/lib/notify"
import { onTransportReady } from "@/lib/platform"
import {
  isConnectionBusy,
  systemTeardownDetachesOnly,
  type ConnectionWork,
} from "@/lib/connection-teardown"
import { TurnBusyError } from "@/lib/turn-busy"
import { isUncertainSendError } from "@/lib/cowork/uncertain-send"
import { coworkText } from "@/lib/cowork/i18n"
import { isForkUnsavedError } from "@/lib/fork-failure"
import { ConversationMovedError } from "@/lib/conversation-moved"
import { asPromptImagesTooLarge } from "@/lib/prompt-images-too-large"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { type AgentType, type PromptDraft } from "@/lib/types"
import { getAgentLabel } from "@/lib/custom-agents"
import { agentHitProcessLimit } from "@/lib/acp-error-presentation"

/** #3536：员工的进程数用满、智能体起不来的报错换成中文说明（英文原文在告警的
 *  「详情」里），别的原样返回。 */
function explainProcessLimit(message: string, agentType: AgentType): string {
  if (!agentHitProcessLimit(message)) return message
  return coworkText(
    typeof document === "undefined" ? "en" : document.documentElement.lang,
    "agentProcessLimit",
    { agent: getAgentLabel(agentType) }
  )
}

/**
 * 发送失败时叫调用方。Cowork fork (#984)：`info.uncertain` 是没等到回应、
 * 不知道服务器收没收到；调用方确认收到了就返回 `"delivered"`。
 * #1962：调用方把它留着、连接恢复后会自动重发的，返回 `"auto_resend"`，
 * 失败提示照实说「连接恢复后会自动发出」。
 */
export type SendFailedCallback = (
  error: unknown,
  info?: { uncertain: boolean }
) => "delivered" | "auto_resend" | void

/**
 * #3455：告警列表里 `send-failed:<contextKey>` 现在挂的是「连接恢复后会自动
 * 发出」的那几个会话。排队区重发成功（或确认已送到）时收掉这条；别的失败
 * （服务器拒收、图片太大）说的是另一条没发出的消息，后来发成功也不收。
 * 放在模块里：切走再切回来钩子会重新挂载，告警列表却还在。
 */
const willResendAlerts = new Set<string>()

/**
 * #3455：收掉这个会话「连接恢复后会自动发出」的告警（挂着别的发送失败告警的
 * 不动）。已保存的会话由服务端排队区发（#2745），重发成功不经过 handleSend，
 * 由会话面板在排队区里没有等着重发的消息、或服务器回传确认收到时调用。
 */
export function resolveWillResendAlert(contextKey: string): void {
  if (willResendAlerts.delete(contextKey)) {
    resolveNotification(`send-failed:${contextKey}`)
  }
}

/**
 * #3455：排队区里还有等着发出去的消息：没标失败的（在排队、交给服务端了还没
 * 发），或者因为连不上服务器、联网后会自动重发的。都没有了，「连接恢复后会
 * 自动发出」那条告警就过时了。
 */
export function queueAwaitsResend(
  queue: readonly { failed?: boolean; failure?: string }[]
): boolean {
  return queue.some((item) => !item.failed || item.failure === "offline")
}

interface UseConnectionLifecycleOptions {
  contextKey: string
  agentType: AgentType
  isActive: boolean
  workingDir?: string
  sessionId?: string
  /**
   * Persisted conversation id (when known). Passed to `connect()` so it can
   * discover and attach to a live connection another client already owns
   * (cross-client viewing) instead of always spawning a fresh agent.
   */
  conversationId?: number
  /**
   * True while the CALLER is deliberately holding auto-connect back until it
   * has resolved something the connection needs — today a historical
   * conversation's `external_id`, which must be known before connecting or the
   * backend falls back to `session/new` and orphans the history.
   *
   * It exists because `isActive` cannot say this: callers pass
   * `isActive && canConnectYet`, which collapses "this tab is in the
   * background" (nothing should happen) with "this tab is opening and is
   * waiting on its own fetch" (something IS happening, it just has nothing to
   * show yet). Without the distinction that wait — the first, silent leg of
   * opening an old conversation — produced no loading state and no status-bar
   * task, so the window read as a dead composer.
   *
   * Callers should AND it with their own active flag: a background tab must not
   * put a row in the (global) status bar.
   */
  preparing?: boolean
  /**
   * Read at unmount-cleanup time: true when the component is unmounting
   * because the view is being REPARENTED (its tab moved between split groups /
   * an unsplit merged it), not closed. A transient unmount must not
   * disconnect — the remounted instance re-attaches to the same live
   * connection under the same contextKey.
   */
  isTransientUnmount?: () => boolean
}

export interface UseConnectionLifecycleReturn {
  conn: UseConnectionReturn
  modeLoading: boolean
  configOptionsLoading: boolean
  selectorsLoading: boolean
  autoConnectError: string | null
  handleFocus: () => void
  /**
   * Cowork 加的（#423）：不看 isActive 的重连，给切到后台的标签用（自动重发智能体
   * 不认会话了的那条消息）。连接已经断了 / 出错时才连；调用方自己保证这个标签现在
   * 能连（`isActive` 里合进去的那些准备条件）。
   */
  reconnectInBackground: () => void
  /**
   * Cowork 加的（#792）：不看连接状态，按当前参数再请求一次连接。给「已经连上、
   * 但连的是上一个会话的目录 / 智能体」用：handleFocus 只在断了 / 出错时才连，
   * 这种情况它不管。参数相同的请求由 connect 自己去重，不会重复起进程。
   */
  retargetConnection: () => void
  /**
   * Cowork 加的（#868）：先断开、再按当前参数连一次。给「目录和智能体都对、
   * 会话却一直没初始化完」用：这时参数没变，retargetConnection 会被 connect
   * 去重，什么都不发生。后台标签也连（调用方保证这个标签现在能连）。
   */
  forceReconnect: () => Promise<void>
  handleSend: (
    draft: PromptDraft,
    modeId?: string | null,
    opts?: {
      folderId?: number | null
      conversationId?: number | null
      clientMessageId?: string | null
      /**
       * Called when the backend rejected the send because a turn was already
       * in flight (a second, concurrent prompt). The caller re-queues the
       * draft instead of treating it as an error.
       */
      onTurnInProgress?: () => void
      /**
       * Called for every OTHER send failure (413, hydration failure, network
       * drop) after the error toast is shown. The caller must settle any
       * optimistic state it created for this send — roll back the optimistic
       * user turn so the conversation doesn't stay `awaiting_persist` (which
       * would block queue auto-flush) and doesn't display the failed prompt
       * as though it were sent. The draft is deliberately NOT re-queued: a
       * deterministic failure would otherwise retry forever.
       *
       * Cowork fork (#984)：请求没等到回应（超时、断线）时第二个参数是
       * `{ uncertain: true }`，服务器可能已经收下了；调用方先被叫到，确认
       * 服务器收下了（它回传过这条）就返回 `"delivered"`，这时不弹失败提示。
       */
      onSendFailed?: SendFailedCallback
      /**
       * #650：后端收下了这条（发送请求成功返回）。排队区发出去的那条到这时
       * 才从存储里拿掉，发送途中刷新还读得回来。
       */
      onSendAccepted?: () => void
    }
  ) => void
  handleSetConfigOption: (configId: string, valueId: string) => void
  handleCancel: () => void
  handleRespondPermission: (requestId: string, optionId: string) => void
}

/**
 * Unmount-cleanup decision: disconnect unless this client OWNS a connection
 * that still has work in flight — a prompting turn, launched-but-unresolved
 * background tasks (async sub-agents / background shells, on either the
 * watcher's count or the AIR task table), Remote Control, or a codeg
 * delegation whose sub-agent is still running. Disconnecting an
 * owner kills the agent CLI, and that work with it; busy owners are left to
 * the idle sweeps, which exempt them until the work settles (or the backend
 * max-age valve expires it). Viewers always tear down: their disconnect only
 * detaches (never kills the owner's agent), and the sweep skips viewers so
 * leaving one attached would leak its subscription.
 * EXCEPT on a transient unmount (tab reparented across split groups, not
 * closed): the remounted view re-attaches to the same connection, so neither
 * owners nor viewers tear down.
 * Shares `isConnectionBusy` with the preview-replacement release
 * (`disconnectIfIdle`) and the sweeps so the teardown paths can't drift apart.
 * #2101 第 3 行：网页模式下「拆」只是解除这个窗口自己（`detach`），不关进程，
 * 见 `systemTeardownDetachesOnly`；这里只决定这个窗口的条目放不放下。
 * Exported for tests.
 */
export function shouldDisconnectOnUnmount(
  args: ConnectionWork & {
    isViewer: boolean
    transientUnmount?: boolean
  }
): boolean {
  if (args.transientUnmount) return false
  if (args.isViewer) return true
  return !isConnectionBusy(args)
}

/**
 * #2580：服务重新就绪以后，等这么久之内当前标签变成断开 / 出错的，替它重连一次。
 * 服务刚回来时前端常常还不知道旧连接没了（还显示已连接），要等保活探测或
 * attach 流把它标成断开；超过这个时间才断开的，和服务重启无关，交给原来的入口。
 */
export const SERVER_READY_RECONNECT_WINDOW_MS = 60_000

function isExpectedConnectError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  return (error as { alerted?: unknown }).alerted === true
}

export function useConnectionLifecycle({
  contextKey,
  agentType,
  isActive,
  workingDir,
  sessionId,
  conversationId,
  preparing = false,
  isTransientUnmount,
}: UseConnectionLifecycleOptions): UseConnectionLifecycleReturn {
  const t = useTranslations("Folder.chat.connectionLifecycle")
  const { setActiveKey, releaseActiveKey, touchActivity, detach } =
    useAcpActions()
  const { addTask, updateTask, removeTask } = useTaskContext()
  const conn = useConnection(contextKey)

  // Destructure stable callbacks (depend only on actions + contextKey)
  // vs. volatile derived state (status, modes, etc.)
  const {
    status,
    selectorsReady,
    connect: connConnect,
    disconnect: connDisconnect,
    sendPrompt,
    setMode: connSetMode,
    setConfigOption: connSetConfigOption,
    cancel: connCancel,
    respondPermission: connRespondPermission,
    modes,
    configOptions,
    hasCachedSelectors,
  } = conn
  const isInteractiveStatus = status === "connected" || status === "prompting"
  const hasSelectorsData = modes !== null || configOptions !== null
  const effectiveSelectorsReady = selectorsReady || hasSelectorsData
  const selectorTaskIdRef = useRef<string | null>(null)
  // Visual-only loading indicators for selector chips.
  // Skip loading indicators when we have cached selectors — even if the
  // cache contains no modes/configOptions (the agent simply doesn't have
  // them), we already know what to show and don't need a loading state.
  // `preparing` is the leg BEFORE `connecting`, when the caller is still
  // resolving what to connect to; the selectors are just as unknown there, and
  // leaving it out is what made an opening conversation show a bare composer.
  const selectorsPending =
    preparing ||
    status === "connecting" ||
    (isInteractiveStatus && !effectiveSelectorsReady)
  const modeLoading = !hasCachedSelectors && selectorsPending
  const configOptionsLoading = !hasCachedSelectors && selectorsPending
  // Gate for send button: block until the backend session is fully
  // initialized (selectorsReady from the real backend event, not cache).
  const selectorsLoading = isInteractiveStatus && !selectorsReady
  const [lastAutoConnectError, setLastAutoConnectError] = useState<{
    contextKey: string
    agentType: AgentType
    message: string
    // #872: 被限流的那次。provider 会自己重连，之后的失败由它发布。
    rateLimited: boolean
  } | null>(null)
  // #952: 状态重新变成 connecting 就是 provider 开始了新的一次连接（失败提示
  // 里的「重试」、限流后的自动重连都直接走 provider，不经过这个 hook），上一次
  // 自动连接的失败到这里作废：这次再失败由 provider 发布，被限流就不算失败。
  // 渲染时比较上一次的状态（React 推荐的「渲染中调整 state」写法），不放进
  // effect，免得多渲染一轮旧的失败。
  const [prevStatus, setPrevStatus] = useState(status)
  if (status !== prevStatus) {
    setPrevStatus(status)
    if (status === "connecting" && lastAutoConnectError !== null) {
      setLastAutoConnectError(null)
    }
  }

  // Refs for auto-connect effect, which intentionally avoids volatile
  // dependencies to prevent reconnect loops. Synced via useEffect —
  // effects run in declaration order, so these are current before
  // the auto-connect effect reads them.
  const statusRef = useRef(status)
  useEffect(() => {
    statusRef.current = status
  }, [status])
  const isViewerRef = useRef(conn.isViewer)
  useEffect(() => {
    isViewerRef.current = conn.isViewer
  }, [conn.isViewer])
  // The rest of what the unmount teardown gate weighs, kept whole: the gate's
  // type names every kind of work, so one can't be dropped on the way here.
  const {
    backgroundOutstanding,
    asyncTasks,
    remoteControl,
    delegatedChildren,
    goalActive,
  } = conn
  const liveWorkRef = useRef({
    backgroundOutstanding,
    asyncTasks,
    remoteControl,
    delegatedChildren,
    goalActive,
  })
  useEffect(() => {
    liveWorkRef.current = {
      backgroundOutstanding,
      asyncTasks,
      remoteControl,
      delegatedChildren,
      goalActive,
    }
  }, [
    backgroundOutstanding,
    asyncTasks,
    remoteControl,
    delegatedChildren,
    goalActive,
  ])
  const contextKeyRef = useRef(contextKey)
  useEffect(() => {
    contextKeyRef.current = contextKey
  }, [contextKey])
  const connConnectRef = useRef(connConnect)
  useEffect(() => {
    connConnectRef.current = connConnect
  }, [connConnect])
  const sessionIdRef = useRef(sessionId)
  useEffect(() => {
    sessionIdRef.current = sessionId
  }, [sessionId])
  const conversationIdRef = useRef(conversationId)
  useEffect(() => {
    conversationIdRef.current = conversationId
  }, [conversationId])
  const modeIdRef = useRef<string | null>(modes?.current_mode_id ?? null)
  useEffect(() => {
    modeIdRef.current = modes?.current_mode_id ?? null
  }, [modes?.current_mode_id])
  // Sync activeKey when this view is the active tab
  useEffect(() => {
    if (isActive && contextKey) {
      setActiveKey(contextKey)
      touchActivity(contextKey)
    }
  }, [isActive, contextKey, setActiveKey, touchActivity])

  // Auto-connect when tab becomes active and workingDir is available.
  // Depends on isActive + workingDir + agentType so that connections wait
  // for folder info to load (workingDir transitions from undefined →
  // folder.path), and so that changing folders or agents on an already-
  // connected tab triggers a reconnect. The context's connect() dedups
  // same-param calls and disconnects+reconnects when workingDir or
  // agentType differs. Status changes must NOT re-trigger this to avoid
  // infinite reconnect loops on transient errors.
  useEffect(() => {
    if (!isActive) return
    if (!workingDir) return
    let cancelled = false
    connConnectRef
      .current(
        agentType,
        workingDir,
        sessionIdRef.current,
        conversationIdRef.current
      )
      .then(() => {
        if (!cancelled) {
          setLastAutoConnectError(null)
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setLastAutoConnectError({
            contextKey: contextKeyRef.current,
            agentType,
            message: explainProcessLimit(toErrorMessage(e), agentType),
            rateLimited: isRateLimitedError(e),
          })
        }
        if (!isExpectedConnectError(e)) {
          console.error("[ConnLifecycle] auto-connect:", e)
        }
      })
    return () => {
      cancelled = true
    }
  }, [isActive, workingDir, agentType])

  // Status-bar task for the two legs that precede a usable session:
  //   "preparing"  — the caller is resolving what to connect to (see `preparing`)
  //   "connecting" — `connect()` is in flight: agent spawn, ACP `initialize`,
  //                  then `session/resume|load|new`
  // (The third leg, session init after `connected`, has its own task below.)
  // A task's label is fixed when it is added, so a change to what it names
  // retires the old row and mints a new one rather than leaving stale wording
  // on screen. That is the leg, and also the agent: a draft can switch agents
  // while it connects, and the status reads `connecting` straight through it.
  // The agent named is the one actually coming up — the entry's own while one
  // is there (the switch has yet to tear it down, or a failed preflight left
  // it running), else the one asked for.
  const connAgentType = conn.agentType
  const taskIdRef = useRef<string | null>(null)
  const taskLabelKeyRef = useRef<string | null>(null)
  useEffect(() => {
    const phase =
      status === "connecting" ? "connecting" : preparing ? "preparing" : null
    const taskAgentType = connAgentType ?? agentType
    const labelKey = phase === null ? null : `${phase}:${taskAgentType}`
    if (labelKey !== null && labelKey === taskLabelKeyRef.current) return
    taskLabelKeyRef.current = labelKey
    if (taskIdRef.current) {
      const finished = taskIdRef.current
      taskIdRef.current = null
      if (
        phase === null &&
        (status === "connected" || status === "prompting")
      ) {
        updateTask(finished, { status: "completed" })
      } else if (phase === null && status === "error") {
        updateTask(finished, {
          status: "failed",
          error: t("errors.connectionFailed"),
        })
      } else {
        removeTask(finished)
      }
    }
    if (phase === null) return
    // The agent is in the id too: a switch can retire a row and mint its
    // replacement within the same millisecond.
    const id = `acp-${phase}-${taskAgentType}-${Date.now()}`
    taskIdRef.current = id
    const agent = getAgentLabel(taskAgentType)
    addTask(
      id,
      phase === "connecting"
        ? t("tasks.connectingTitle", { agent })
        : t("tasks.preparingTitle", { agent }),
      phase === "connecting"
        ? t("tasks.connectingDescription")
        : t("tasks.preparingDescription")
    )
    updateTask(id, { status: "running" })
  }, [
    status,
    preparing,
    addTask,
    updateTask,
    removeTask,
    agentType,
    connAgentType,
    t,
  ])

  const clearSelectorTask = useCallback(() => {
    if (selectorTaskIdRef.current) {
      removeTask(selectorTaskIdRef.current)
      selectorTaskIdRef.current = null
    }
  }, [removeTask])

  useEffect(() => {
    const isInteractive = status === "connected" || status === "prompting"
    if (!isInteractive) {
      clearSelectorTask()
      return
    }

    if (selectorsReady) {
      clearSelectorTask()
      return
    }

    if (!selectorTaskIdRef.current) {
      const id = `acp-session-init-${Date.now()}`
      selectorTaskIdRef.current = id
      const agent = getAgentLabel(agentType)
      addTask(
        id,
        t("tasks.initSessionTitle", { agent }),
        t("tasks.initSessionDescription")
      )
      updateTask(id, { status: "running" })
    }
  }, [
    status,
    selectorsReady,
    agentType,
    addTask,
    updateTask,
    clearSelectorTask,
    t,
  ])

  // Keep a ref to disconnect so the unmount cleanup always calls the
  // latest version without adding it as a dependency.
  const connDisconnectRef = useRef(connDisconnect)
  useEffect(() => {
    connDisconnectRef.current = connDisconnect
  }, [connDisconnect])
  const releaseActiveKeyRef = useRef(releaseActiveKey)
  useEffect(() => {
    releaseActiveKeyRef.current = releaseActiveKey
  }, [releaseActiveKey])
  const detachRef = useRef(detach)
  useEffect(() => {
    detachRef.current = detach
  }, [detach])
  const isTransientUnmountRef = useRef(isTransientUnmount)
  useEffect(() => {
    isTransientUnmountRef.current = isTransientUnmount
  }, [isTransientUnmount])

  // Clean up on unmount (e.g. tab closed): disconnect the ACP connection
  // so it doesn't leak, and remove lingering tasks.
  // However, if the agent is actively prompting (generating a response),
  // keep it alive so it can finish in the background — the idle sweep
  // will clean it up once it transitions back to "connected".
  useEffect(() => {
    return () => {
      const transientUnmount = isTransientUnmountRef.current?.() === true
      // Owners keep a prompting agent alive in the background to finish the
      // turn (the idle sweep reclaims it once it returns to "connected"), and
      // likewise while background work is still live (async sub-agents /
      // background shells / monitors, Remote Control, delegated codeg
      // sub-agents) — disconnecting kills the agent CLI and that work with
      // it. Both sweeps already exempt such connections; once the work
      // settles (or the max-age valve expires it) the normal idle sweep
      // reclaims the connection.
      // Viewers are different: disconnect() only DETACHES them (it never
      // acpDisconnects — that belongs to the owner), so tearing a viewer down
      // mid-turn is safe and leaves the owner's agent untouched. And it's
      // necessary: the idle sweep skips viewers, so a viewer left attached
      // here would leak its WS subscription until the whole provider unmounts.
      if (
        shouldDisconnectOnUnmount({
          ...liveWorkRef.current,
          status: statusRef.current,
          isViewer: isViewerRef.current,
          transientUnmount,
        })
      ) {
        // #2101 第 3 行：网页模式下只解除这个窗口自己，进程留给服务器的空闲
        // 回收：本人别的窗口、刷新后的页面、手机可能还开着这个会话。桌面 App
        // 照旧断开空闲的进程。
        if (systemTeardownDetachesOnly()) {
          detachRef.current(contextKeyRef.current).catch(() => {})
        } else {
          connDisconnectRef.current().catch(() => {})
        }
      }
      // The active key names the view on screen, and this one is gone. Left
      // claimed, it would hold the busy owner kept running above out of both
      // sweeps for good: the keepalive touches the active key and the idle
      // sweep skips it. Not on a transient unmount — the remounted view claims
      // the same key, and a release that landed after its claim would undo it.
      if (!transientUnmount) releaseActiveKeyRef.current(contextKeyRef.current)
      // Task cleanup stays unconditional even on transient unmounts — the
      // remounted instance mints fresh task ids, so stale ones would orphan.
      if (taskIdRef.current) {
        removeTask(taskIdRef.current)
      }
      clearSelectorTask()
    }
  }, [removeTask, clearSelectorTask])

  const handleFocus = useCallback(() => {
    // Respect the caller's readiness gate — e.g. historical conversations
    // set isActive=false until the session's external_id resolves, to
    // avoid connecting with sessionId=undefined and orphaning context.
    if (!isActive) return
    touchActivity(contextKey)
    if (!status || status === "disconnected" || status === "error") {
      setLastAutoConnectError(null)
      connConnect(agentType, workingDir, sessionId, conversationId).catch(
        (e: unknown) => {
          if (!isExpectedConnectError(e)) {
            console.error("[ConnLifecycle] connect:", e)
          }
        }
      )
    }
  }, [
    isActive,
    agentType,
    workingDir,
    sessionId,
    conversationId,
    status,
    connConnect,
    contextKey,
    touchActivity,
  ])

  // #2580：本机服务重启（或网页断线重连）以后，传输层重新就绪，可开着的对话
  // 还停在「已断开」：上面的自动连接故意不随状态重跑，provider 去找新连接也
  // 找不到（服务刚起来，没人替这个对话开连接），只有点输入框、切标签才会再连。
  // 这里在服务就绪时「上膛」一次：当前标签已经断开 / 出错就马上连；还显示连着
  // 的（前端还没发现旧连接没了），等它在 SERVER_READY_RECONNECT_WINDOW_MS 内
  // 被标成断开时再连。连一次就退膛，连接再失败也不会反复重连。
  const isActiveRef = useRef(isActive)
  const workingDirRef = useRef(workingDir)
  const agentTypeRef = useRef(agentType)
  useEffect(() => {
    isActiveRef.current = isActive
    workingDirRef.current = workingDir
    agentTypeRef.current = agentType
  }, [isActive, workingDir, agentType])
  const readyArmedUntilRef = useRef(0)
  const touchActivityRef = useRef(touchActivity)
  useEffect(() => {
    touchActivityRef.current = touchActivity
  }, [touchActivity])
  const reconnectAfterReady = useCallback(() => {
    if (readyArmedUntilRef.current === 0) return
    if (Date.now() > readyArmedUntilRef.current) {
      readyArmedUntilRef.current = 0
      return
    }
    // 后台标签不连（切回来时自动连接会连）；没有目录的还连不了。
    if (!isActiveRef.current || !workingDirRef.current) return
    const current = statusRef.current
    if (current && current !== "disconnected" && current !== "error") return
    readyArmedUntilRef.current = 0
    touchActivityRef.current(contextKeyRef.current)
    // 上一次自动连接的失败不在这里清：状态一变成 connecting，渲染时就会清掉
    // （见上面 prevStatus 那段），这里在 effect 里 setState 会多渲染一轮。
    connConnectRef
      .current(
        agentTypeRef.current,
        workingDirRef.current,
        sessionIdRef.current,
        conversationIdRef.current
      )
      .catch((e: unknown) => {
        if (!isExpectedConnectError(e)) {
          console.error("[ConnLifecycle] reconnect after server ready:", e)
        }
      })
  }, [])
  useEffect(() => {
    let off: (() => void) | null = null
    try {
      off = onTransportReady(() => {
        readyArmedUntilRef.current =
          Date.now() + SERVER_READY_RECONNECT_WINDOW_MS
        reconnectAfterReady()
      })
    } catch (e) {
      // 拿不到传输层（只渲染这个 hook 的测试里没有）时只是少了这条补救，
      // 不能因此让对话页挂不上。
      console.warn("[ConnLifecycle] subscribe to server ready failed:", e)
    }
    return () => {
      off?.()
    }
  }, [reconnectAfterReady])
  useEffect(() => {
    reconnectAfterReady()
  }, [status, reconnectAfterReady])

  const reconnectInBackground = useCallback(() => {
    if (!workingDir) return
    if (status && status !== "disconnected" && status !== "error") return
    setLastAutoConnectError(null)
    connConnect(agentType, workingDir, sessionId, conversationId).catch(
      (e: unknown) => {
        if (!isExpectedConnectError(e)) {
          console.error("[ConnLifecycle] background reconnect:", e)
        }
      }
    )
  }, [agentType, workingDir, sessionId, conversationId, status, connConnect])

  const retargetConnection = useCallback(() => {
    if (!isActive || !workingDir) return
    touchActivity(contextKey)
    connConnect(agentType, workingDir, sessionId, conversationId).catch(
      (e: unknown) => {
        if (!isExpectedConnectError(e)) {
          console.error("[ConnLifecycle] retarget connect:", e)
        }
      }
    )
  }, [
    isActive,
    agentType,
    workingDir,
    sessionId,
    conversationId,
    connConnect,
    contextKey,
    touchActivity,
  ])

  const forceReconnect = useCallback(async () => {
    // 不看 isActive：用户发完消息切到别的标签，后台这个标签到点也得重连，
    // 不然切回来同参数的连接被去重，点重试还得再等一轮超时。能不能连由调用方
    // 保证（同 reconnectInBackground）；只有当前标签才记活动时间。
    if (!workingDir) return
    if (isActive) touchActivity(contextKey)
    setLastAutoConnectError(null)
    await connDisconnect().catch(() => {})
    await connConnect(agentType, workingDir, sessionId, conversationId).catch(
      (e: unknown) => {
        if (!isExpectedConnectError(e)) {
          console.error("[ConnLifecycle] force reconnect:", e)
        }
      }
    )
  }, [
    isActive,
    agentType,
    workingDir,
    sessionId,
    conversationId,
    connConnect,
    connDisconnect,
    contextKey,
    touchActivity,
  ])

  // Why connecting failed, for the composer's inline banner. The auto-connect's
  // own rejection says it first; a request parked behind another in-flight
  // connect never rejects to it (its promise resolves at once, and the run
  // that fails comes later), so fall back to what the provider published for
  // this key — the record the toast and the status chip show — as long as it
  // names the agent this surface wants. `detail ?? title` is the text that
  // request would have rejected with.
  const publishedConnectError =
    conn.connectError?.agentType === agentType ? conn.connectError : null
  const autoConnectError =
    status === "connected" || status === "prompting"
      ? null
      : lastAutoConnectError?.contextKey === contextKey &&
          lastAutoConnectError.agentType === agentType &&
          // #872: 被限流不算连接失败：provider 过几秒自己重连，这期间不报错
          // （不然聊天页会把排队的消息标成失败，重连上了也不会自己发）。
          // 重连再失败（别的原因）时用它发布的那条：每次连接开始时 provider
          // 都会清掉发布的失败，所以这里有就一定是限流之后那次的。
          !lastAutoConnectError.rateLimited
        ? lastAutoConnectError.message
        : publishedConnectError
          ? (publishedConnectError.detail ?? publishedConnectError.title)
          : null

  // sendPrompt, connCancel, connRespondPermission are stable (depend
  // only on actions + contextKey), so these callbacks are effectively stable.
  const handleSend = useCallback(
    (
      draft: PromptDraft,
      modeId?: string | null,
      opts?: {
        folderId?: number | null
        conversationId?: number | null
        clientMessageId?: string | null
        onTurnInProgress?: () => void
        onSendFailed?: SendFailedCallback
        onSendAccepted?: () => void
      }
    ) => {
      touchActivity(contextKey)
      const onTurnInProgress = opts?.onTurnInProgress
      const onSendFailed = opts?.onSendFailed
      void (async () => {
        const currentModeId = modeIdRef.current
        if (modeId && modeId !== currentModeId) {
          await connSetMode(modeId)
          // Optimistically track selected mode to avoid duplicate set_mode
          // calls before CurrentModeUpdate arrives from the agent.
          modeIdRef.current = modeId
        }
        await sendPrompt(draft.blocks, opts)
        opts?.onSendAccepted?.()
        // #3455：之前说「连接恢复后会自动发出」的，现在发出去了，告警收掉。
        resolveWillResendAlert(contextKey)
      })().catch((e: unknown) => {
        if (e instanceof TurnBusyError) {
          // A turn was already in flight on the connection (another
          // co-controlling client, or a "prompting" status this client hadn't
          // observed yet). Not an error — the draft is re-queued by the caller
          // so it auto-sends when the current turn finishes.
          onTurnInProgress?.()
          return
        }
        if (e instanceof ConversationMovedError) {
          // The conversation was moved to another project and this connection
          // still runs in the folder it left. Say where it went and pull the
          // rows: the tab follows its row to the new folder, which reconnects
          // the agent there. The message is not resent on its own — the user
          // sends it again from the new folder.
          const folder =
            e.folderId != null
              ? useAppWorkspaceStore.getState().getFolder(e.folderId)
              : undefined
          notify({
            level: "warning",
            key: `conversation-moved:${contextKey}`,
            title: t("errors.conversationMoved", {
              folder: folder?.alias || folder?.name || "",
            }),
          })
          void useAppWorkspaceStore.getState().refreshConversations()
          onSendFailed?.(e)
          return
        }
        console.error("[ConnLifecycle] sendPrompt:", e)
        // #2493：分叉没存上，后端拒了这条连接上的发送并在关连接，对话会按原来的
        // 会话重新连上。说清楚这条没发出，消息交回调用方放回排队区。
        if (isForkUnsavedError(e)) {
          willResendAlerts.delete(contextKey)
          notify({
            level: "error",
            key: `send-failed:${contextKey}`,
            title: coworkText(
              typeof document === "undefined"
                ? "en"
                : document.documentElement.lang,
              "sendForkUnsaved"
            ),
          })
          onSendFailed?.(e)
          return
        }
        // Images too big for one message to the agent (its adapter would have
        // dropped the connection): say so in the user's language, with the
        // sizes, instead of the backend's English sentence.
        const imagesTooLarge = asPromptImagesTooLarge(e)
        if (imagesTooLarge) {
          willResendAlerts.delete(contextKey)
          notify({
            level: "error",
            key: `send-failed:${contextKey}`,
            title: t("errors.promptImagesTooLarge", {
              size: imagesTooLarge.size,
              limit: imagesTooLarge.limit,
            }),
          })
          onSendFailed?.(e)
          return
        }
        // The composer already cleared itself (sends are fire-and-forget), so
        // without a toast a failed send — an oversized body 413'd by the
        // server, a hydration failure, a network drop — looks like the message
        // simply vanished. Surface the failure; prefer the structured backend
        // message over a bare stringification.
        // 没有 code 的 `{ error: "..." }` 这类错误体也取里面的文字（#952），
        // 不显示「[object Object]」。
        // #984：没等到回应的，先问调用方服务器回传过这条没有；回传过就是
        // 送到了（回复照常会来），不报失败。
        const uncertain = isUncertainSendError(e)
        // #2899：反代回的 502、503（服务停着）请求没进服务器，调用方会放回
        // 排队区、联网后自动重发；也先问过调用方，提示才说得准。
        const unreachable = !uncertain && isServerUnreachableError(e)
        const verdict = uncertain
          ? onSendFailed?.(e, { uncertain })
          : unreachable
            ? onSendFailed?.(e)
            : undefined
        if (uncertain && verdict === "delivered") {
          // 确认送到了，之前「会自动发出」的告警也不再成立。
          resolveWillResendAlert(contextKey)
          return
        }
        const appError = extractAppCommandError(e)
        const message = explainProcessLimit(
          appError?.message ??
            (e == null
              ? "unknown error"
              : toErrorMessage(e) || "unknown error"),
          agentType
        )
        if (verdict === "auto_resend") willResendAlerts.add(contextKey)
        else willResendAlerts.delete(contextKey)
        notify({
          level: "error",
          key: `send-failed:${contextKey}`,
          // #1962：调用方会在连接恢复后自动重发的，照实说会自动发出。
          title:
            verdict === "auto_resend"
              ? coworkText(
                  typeof document === "undefined"
                    ? "en"
                    : document.documentElement.lang,
                  "sendOfflineWillResend"
                )
              : t("errors.sendPromptFailed", { error: message }),
        })
        // Let the caller settle its optimistic state (roll back the phantom
        // user turn, drop out of awaiting_persist so the queue keeps
        // flushing). Runs after the toast so the state rollback can't hide
        // the failure.
        if (!uncertain && !unreachable) onSendFailed?.(e)
      })
    },
    [connSetMode, sendPrompt, contextKey, touchActivity, t, agentType]
  )

  const handleCancel = useCallback(() => {
    connCancel().catch((e: unknown) =>
      console.error("[ConnLifecycle] cancel:", e)
    )
  }, [connCancel])

  const handleSetConfigOption = useCallback(
    (configId: string, valueId: string) => {
      // The connection here still belongs to another agent (a draft mid-switch,
      // or one whose new pick could not connect), so the options on screen are
      // the selected agent's cached ones. Applying the edit would hand the
      // other agent a value from a list that isn't its own, and file it under
      // that agent's saved preferences. Dropped, as an edit is when there is
      // no connection here at all.
      if (connAgentType != null && connAgentType !== agentType) return
      touchActivity(contextKey)
      connSetConfigOption(configId, valueId).catch((e: unknown) =>
        console.error("[ConnLifecycle] setConfigOption:", e)
      )
    },
    [agentType, connAgentType, connSetConfigOption, contextKey, touchActivity]
  )

  const handleRespondPermission = useCallback(
    (requestId: string, optionId: string) => {
      touchActivity(contextKey)
      connRespondPermission(requestId, optionId).catch((e: unknown) =>
        console.error("[ConnLifecycle] respondPermission:", e)
      )
    },
    [connRespondPermission, contextKey, touchActivity]
  )

  return {
    conn,
    modeLoading,
    configOptionsLoading,
    selectorsLoading,
    autoConnectError,
    handleFocus,
    reconnectInBackground,
    retargetConnection,
    forceReconnect,
    handleSend,
    handleSetConfigOption,
    handleCancel,
    handleRespondPermission,
  }
}
