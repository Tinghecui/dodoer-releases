"use client"

import { useCallback, useState, useSyncExternalStore } from "react"
import { getAgentLabel } from "@/lib/custom-agents"
import {
  HeartHandshake,
  HeartPulse,
  HeartCrack,
  HeartOff,
  RefreshCw,
  type LucideIcon,
} from "lucide-react"
import { useTranslations } from "next-intl"
import {
  useAcpActions,
  useConnectionStore,
} from "@/contexts/acp-connections-context"
import { useTabStore } from "@/contexts/tab-context"
import {
  backgroundPendingFor,
  useBackgroundPendingStore,
} from "@/stores/background-pending-store"
import { AgentIcon } from "@/components/agent-icon"
import { Button } from "@/components/ui/button"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { isConnectionBusy } from "@/lib/connection-teardown"
import { cn } from "@/lib/utils"
import { useWebOffline } from "@/hooks/use-web-offline"

// Connection-only states for the ICON. The session "prompting" state is
// collapsed into "connected" here (the connection stays up while the agent
// responds), and anything unknown falls back to "disconnected".
// 悬停说明和读屏文字（#1394）不并：回复中写「响应中...」，见 toDetailStatus。
// `agentExited`（#441）：连接还在，但服务器判出里面的智能体进程已经退出（侧栏的
// 「?」，原因 agent_exited）——转接进程活着、干活的子进程没了。不能再说「已连接」，
// 和侧栏一致地说进程没了；下一条消息会让转接进程重新拉起它。
type ConnStatusKey =
  | "connected"
  | "connecting"
  | "error"
  | "disconnected"
  | "agentExited"

// Heart icons per connection state (HeartCrack stands in for the requested
// HeartX, which lucide does not ship). The steady "connected" state carries no
// colour override, so it inherits the row's default `text-muted-foreground`
// (matching the sibling context-usage circle) — the common resting state
// shouldn't stand out. Only the transient/abnormal states stay colour-coded:
// connecting amber, error red, disconnected dimmed.
const STATUS_ICON: Record<
  ConnStatusKey,
  { Icon: LucideIcon; className: string }
> = {
  connected: { Icon: HeartHandshake, className: "" },
  connecting: { Icon: HeartPulse, className: "text-amber-500 animate-pulse" },
  error: { Icon: HeartCrack, className: "text-red-500" },
  disconnected: { Icon: HeartOff, className: "text-muted-foreground/60" },
  agentExited: { Icon: HeartCrack, className: "text-amber-500" },
}

function toConnStatus(status: string | null): ConnStatusKey {
  switch (status) {
    case "connected":
    case "prompting":
      return "connected"
    case "connecting":
      return "connecting"
    case "error":
      return "error"
    case "agentExited":
      return "agentExited"
    default:
      return "disconnected"
  }
}

/**
 * The hover title, aria-label and popover state the REAL status, so
 * "Responding..." is told apart from a resting "Connected" — only the icon
 * keeps collapsing the two (#1394：图标不跟着每轮回复变).
 */
function toDetailStatus(status: string | null): ConnStatusKey | "prompting" {
  return status === "prompting" ? "prompting" : toConnStatus(status)
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="space-y-0.5">
      <dt className="text-2xs leading-none text-muted-foreground">{label}</dt>
      <dd className="font-mono text-2xs leading-snug break-all" title={value}>
        {value}
      </dd>
    </div>
  )
}

/**
 * Connection-status icon shown in the row below the composer. Scoped to its own
 * conversation via `tabId` (the connection `contextKey`) so tiled/multi-open
 * composers each reflect their own connection. The inline signal is just a
 * colour-coded heart (no agent icon or model label) with the detail on hover;
 * clicking it opens a popover with the full connection state and a Reconnect
 * button that stays available in EVERY state — including `disconnected`, where
 * the store holds no entry at all and the params come from what `connect()` last
 * recorded for this key (see `AcpActionsValue.reconnect`).
 */
export function ComposerConnectionStatus({ tabId }: { tabId: string | null }) {
  const t = useTranslations("Folder.statusBar.connection")
  const tWebConnection = useTranslations("WebConnection")
  // #2161：网页和服务器之间断了，重启智能体的请求到不了服务器：置灰并说明。
  const offline = useWebOffline()
  const store = useConnectionStore()
  const { reconnect, getReconnectInfo } = useAcpActions()
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  // #2101：智能体在忙时，第一次点「重新连接」只问一句，确认了才重启。
  const [confirming, setConfirming] = useState(false)

  const subscribeConn = useCallback(
    (cb: () => void) => {
      if (!tabId) return () => {}
      return store.subscribeKey(tabId, cb)
    },
    [store, tabId]
  )
  const getConnSnapshot = useCallback(
    () => (tabId ? store.getConnection(tabId) : undefined),
    [store, tabId]
  )
  const conn = useSyncExternalStore(
    subscribeConn,
    getConnSnapshot,
    getConnSnapshot
  )
  // A `connect()` in flight has no store entry yet — the backend call that
  // creates one only returns once the agent has spawned and resumed the
  // session. Without this the whole (often multi-second) establishment showed
  // the dimmed "disconnected" heart, which is the opposite of what's happening.
  const getPendingSnapshot = useCallback(
    () => (tabId ? store.getConnectPending(tabId) : undefined),
    [store, tabId]
  )
  const connectPending = useSyncExternalStore(
    subscribeConn,
    getPendingSnapshot,
    getPendingSnapshot
  )
  // A connect that FAILED leaves no entry either; without this the heart fell
  // back to a dimmed "disconnected", as if nothing had been tried.
  const getConnectErrorSnapshot = useCallback(
    () => (tabId ? store.getConnectError(tabId) : undefined),
    [store, tabId]
  )
  const connectError = useSyncExternalStore(
    subscribeConn,
    getConnectErrorSnapshot,
    getConnectErrorSnapshot
  )
  const failedConnect = !conn && !connectPending ? connectError : undefined
  // 侧栏「?」的来源（#441）：这个标签的会话在服务器那边是不是被判成「智能体进程
  // 已退出」。只看空闲的活连接：在响应中说明进程已经重新拉起来了，断开 / 出错
  // 的照旧显示连接本身的状态。
  const conversationId = useTabStore((s) => {
    const tab = s.tabs.find((x) => x.id === tabId)
    if (!tab || tab.kind !== "conversation") return null
    return tab.conversationId ?? null
  })
  const externalId = conn?.sessionId ?? null
  const agentExitedMark = useBackgroundPendingStore((s) => {
    const pending = backgroundPendingFor(s, externalId, conversationId)
    return pending?.state === "uncertain" && pending.reason === "agent_exited"
  })
  const agentExited = agentExitedMark && conn?.status === "connected"
  const status = agentExited
    ? "agentExited"
    : (conn?.status ??
      (connectPending ? "connecting" : failedConnect ? "error" : null))
  // What went wrong, in one line: the live connection's error, or why the
  // last connect attempt failed.
  const errorText =
    conn?.error ??
    (failedConnect
      ? failedConnect.detail
        ? `${failedConnect.title} · ${failedConnect.detail}`
        : failedConnect.title
      : null)

  const statusKey = toConnStatus(status)
  // 文字用真实状态：回复中写「响应中...」（#1394）；图标仍按 statusKey。
  const detailStatusKey = toDetailStatus(status)
  const statusLabel = t(detailStatusKey)
  const agentType =
    conn?.agentType ??
    connectPending?.agentType ??
    failedConnect?.agentType ??
    null
  const agentLabel = agentType ? getAgentLabel(agentType) : null
  const titleText = !agentLabel
    ? statusLabel
    : statusKey === "error" && errorText
      ? t("tooltipError", { agent: agentLabel, error: errorText })
      : t("tooltip", { agent: agentLabel, status: statusLabel })

  const { Icon, className } = STATUS_ICON[statusKey]

  // Only resolved while the popover is open: a closed trigger has no use for it,
  // and this reads a provider ref rather than subscribed state.
  const reconnectInfo = open && tabId ? getReconnectInfo(tabId) : null
  // With no live connection the popover still has something to name — the agent
  // (and cwd) of the connection that WAS here, straight from the reconnect target.
  const detailAgentType = agentType ?? reconnectInfo?.agentType ?? null
  const detailAgentLabel = detailAgentType
    ? getAgentLabel(detailAgentType)
    : null
  const workingDir =
    conn?.workingDir ??
    connectPending?.workingDir ??
    reconnectInfo?.workingDir ??
    null
  const sessionId = conn?.sessionId ?? reconnectInfo?.sessionId ?? null
  // A reconnect restarts the agent CLI and kills the work running in it — from
  // ANY window of this user, including one that attached to a process another
  // window spawned (#2101: the restart is real everywhere now).
  // 进程已经退出时没有活在跑，留下的后台任务数是它死前说的，不用警告。
  const destructive = conn != null && !agentExited && isConnectionBusy(conn)
  const canReconnect = reconnectInfo !== null

  const handleOpenChange = useCallback((next: boolean) => {
    setOpen(next)
    // 关了再开，问过的不算数：那时智能体可能已经忙完了，也可能又忙起来了。
    if (!next) setConfirming(false)
  }, [])

  const handleReconnect = useCallback(() => {
    if (!tabId) return
    setConfirming(false)
    setPending(true)
    void reconnect(tabId)
      .catch(() => {
        // connect() notifies its own failures (with the agent-settings
        // action); the status icon flipping to `error` is the local signal.
      })
      .finally(() => setPending(false))
  }, [reconnect, tabId])

  // The trigger keeps the native `title` (hover tooltip) it had as a plain span,
  // so the detail is still one hover away now that a click opens the popover.
  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-composer-connection=""
          aria-label={t("triggerAria", { status: statusLabel })}
          title={titleText}
          className="inline-flex shrink-0 rounded-sm transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <Icon className={cn("size-3.5", className)} />
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="w-64 gap-2.5 p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5">
            {detailAgentType ? (
              // Decorative: the label beside it already names the agent.
              <span aria-hidden="true" className="inline-flex">
                <AgentIcon agentType={detailAgentType} className="size-3.5" />
              </span>
            ) : null}
            <span className="truncate text-xs font-medium">
              {detailAgentLabel ?? t("title")}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
            <Icon className={cn("size-3", className)} />
            {t(detailStatusKey)}
          </span>
        </div>

        {agentExited ? (
          <p className="rounded-md bg-amber-500/10 px-2 py-1 text-2xs leading-snug text-amber-700 dark:text-amber-300">
            {t("agentExitedHint")}
          </p>
        ) : null}

        {errorText ? (
          <p
            className={cn(
              "max-h-24 overflow-auto rounded-md px-2 py-1 text-2xs leading-snug break-words",
              conn?.error && conn.errorLevel === "warning"
                ? "bg-amber-500/10 text-amber-700 dark:text-amber-300"
                : "bg-destructive/10 text-destructive"
            )}
          >
            {errorText}
          </p>
        ) : null}

        {workingDir || sessionId ? (
          <dl className="space-y-2">
            {workingDir ? (
              <DetailRow label={t("workingDir")} value={workingDir} />
            ) : null}
            {sessionId ? (
              <DetailRow label={t("sessionId")} value={sessionId} />
            ) : null}
          </dl>
        ) : null}

        {canReconnect && destructive ? (
          <p className="text-2xs leading-snug text-amber-600 dark:text-amber-500">
            {t("reconnectInterrupts")}
          </p>
        ) : null}

        {confirming && destructive && !pending ? (
          <div className="flex gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="destructive"
              className="flex-1"
              disabled={offline}
              onClick={handleReconnect}
            >
              <RefreshCw />
              {t("reconnectConfirm")}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="flex-1"
              onClick={() => setConfirming(false)}
            >
              {t("reconnectCancel")}
            </Button>
          </div>
        ) : (
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="w-full"
            disabled={!canReconnect || pending || offline}
            onClick={destructive ? () => setConfirming(true) : handleReconnect}
          >
            <RefreshCw className={cn(pending && "animate-spin")} />
            {pending ? t("reconnecting") : t("reconnect")}
          </Button>
        )}

        {offline ? (
          <p className="text-2xs leading-snug text-muted-foreground">
            {tWebConnection("offlineUnavailable")}
          </p>
        ) : !canReconnect ? (
          <p className="text-2xs leading-snug text-muted-foreground">
            {t("reconnectUnavailable")}
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}
