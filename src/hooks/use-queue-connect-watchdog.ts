import { useCallback, useEffect, useRef, useState } from "react"

import {
  queueWaitsOnIdleConnection,
  STALE_TARGET_FAIL_MS,
} from "@/lib/queue-flush"
import type { QueueFailureKind, QueuedMessage } from "./use-message-queue"
import { useNotReadyAutoRetry } from "./use-not-ready-auto-retry"
import { useSlowConnectWait } from "./use-slow-connect-wait"
import { useStaleTargetFail } from "./use-stale-target-fail"

/** 用不了的智能体（见工作区标签的 `agentUnavailable`）。 */
export type QueueAgentUnavailable = "not_installed" | "connect_failed" | null

/**
 * #2112：排队区等连接的那一组保护，工作区标签（conversation-detail-panel）和
 * 画布卡片 / 调度员页面（canvas-conversation-surface）共用，免得两边行为不一样、
 * 一边漏了以后消息就一直写「正在等待就绪」。
 *
 *   - 智能体用不了（连接出错、没装）：队首立刻标 `send_failed`，带重试；
 *   - 连上了但目标不对 / 会话一直没初始化完（#792、#868）、连接停在「未连接」
 *     又没有连接在进行（#1118）：第一次等满时限只再连一次（已连上、只是会话
 *     还在初始化的不打断，接着等），不标失败；再等满一个时限还没就绪，再连
 *     一次并把队首标 `not_ready`（#1539：服务重启后读回长会话常超过 15 秒）；
 *   - 标成 `not_ready` 的，连接就绪后自动重试一次（#1539）；再等满一个时限
 *     还没就绪（自动重试也就不会来），改标 `agent_stuck`：这个会话的智能体
 *     起不来，排队区不再写「就绪后自动再发」，给「再连一次」等出路（#2764）；
 *   - 连接还在起来、只是慢（#1006）：不标失败，返回已等的秒数和「重新连接」。
 *
 * #2161：网页和服务器之间断了（`linkUp` 为 false）时上面这些全部暂停：重连
 * 智能体的请求到不了服务器，白白重连、标「没就绪」「发送失败」只会让消息
 * 联网后还要人点重试。消息继续排着，联网后照常发出；发送时撞上断网、标成
 * `offline` 的那条归 #1962 的离线自动重发（useOfflineSendAutoRetry），这里
 * 只重试 `not_ready` 的，两套不会对同一条各发一次。
 */
export function useQueueConnectWatchdog({
  queue,
  connStatus,
  composerConnStatus,
  connectionReady,
  selectorsLoading,
  isActive,
  canAutoConnect,
  agentUnavailable,
  linkUp,
  failHead,
  retry,
  handleFocus,
  retargetConnection,
  forceReconnect,
}: {
  queue: readonly QueuedMessage[]
  /** 连接本身的状态。 */
  connStatus: string | null | undefined
  /** 输入框看到的状态（连接属于别的智能体时和 connStatus 不一样）。 */
  composerConnStatus: string | null | undefined
  /** 和自动发送用的是同一个就绪判断。 */
  connectionReady: boolean
  selectorsLoading: boolean
  /** 当前标签 / 卡片：后台的不自动连接，切回来才连，不计时。 */
  isActive: boolean
  /** 现在允许自动连接（目录、会话号都齐了）。 */
  canAutoConnect: boolean
  agentUnavailable: QueueAgentUnavailable
  /** 网页和服务器之间的连接是好的（桌面端一直是 true）。断了就全部暂停。 */
  linkUp: boolean
  /** `over` 给了：只把已经是 `over` 失败的队首改标成 `failure`（#2764）。 */
  failHead: (failure?: QueueFailureKind, over?: QueueFailureKind) => void
  retry: (id: string) => void
  handleFocus: () => void
  retargetConnection: () => void
  forceReconnect: () => Promise<void>
}): {
  /** 等满时限后已经等了几秒（每秒更新），没在等或没等满是 null。 */
  queueSlowWaitSeconds: number | null
  /** 「重新连接」：连不了的时候是 undefined，不给按钮。 */
  onQueueReconnect: (() => void) | undefined
} {
  const queueLength = queue.length
  const head = queue[0] ?? null
  const headFailed = head?.failed === true

  // 没有能用的智能体时自动发送永远不会跑：把队首标失败，排队区给重试和删除，
  // 上面的提示说为什么，后面的排在它后面。按电平触发：智能体用不了时发的、
  // 等着的连接后来连不上的，都一样。还在起来的连接不算「用不了」，不碰。
  useEffect(() => {
    if (agentUnavailable == null) return
    // 断网时智能体连不上是因为网，不是智能体坏了，不标（#2161）。
    if (!linkUp) return
    if (queueLength === 0 || headFailed) return
    failHead("send_failed")
  }, [agentUnavailable, linkUp, queueLength, headFailed, failHead])

  // 计时器回调里读最新值（计时不随这些变化清零，见 useStaleTargetFail）。
  const connectionReadyRef = useRef(connectionReady)
  const selectorsLoadingRef = useRef(selectorsLoading)
  const canForceReconnect = linkUp && canAutoConnect && agentUnavailable == null
  const canForceReconnectRef = useRef(canForceReconnect)
  // #1539：已经为哪一条队首宽限过一次（第一次到点只重连、不标失败）。
  // 计时器回调里读 ref，换成 state 是为了让计时从头再来一个时限。
  const headId = head?.id ?? null
  const headIdRef = useRef(headId)
  const [graceHeadId, setGraceHeadId] = useState<string | null>(null)
  const graceHeadIdRef = useRef(graceHeadId)
  useEffect(() => {
    headIdRef.current = headId
    graceHeadIdRef.current = graceHeadId
  }, [headId, graceHeadId])
  const graceGeneration = graceHeadId != null && graceHeadId === headId ? 1 : 0
  /** 到点时调：这条队首还没宽限过就记下来、返回 true（这次只重连、不标失败）。 */
  const takeGrace = useCallback((): boolean => {
    const id = headIdRef.current
    if (id == null || graceHeadIdRef.current === id) return false
    graceHeadIdRef.current = id
    setGraceHeadId(id)
    return true
  }, [])
  useEffect(() => {
    connectionReadyRef.current = connectionReady
    selectorsLoadingRef.current = selectorsLoading
    canForceReconnectRef.current = canForceReconnect
  }, [connectionReady, selectorsLoading, canForceReconnect])

  // #792 / #868：连上了，但连的还是别的目录 / 智能体，或者会话一直没初始化完。
  // 等满时限还没就绪：目标不对的再请求一次连接（参数对的会被 connect 去重，
  // 要先断开再连），队首标失败、带重试。强制重连后台也做：发完就切走的，
  // 切回来同参数的连接会被去重，点重试还得再等一轮。
  // #1539：第一次到点只宽限：目标不对的重连，会话还在初始化的不打断（服务
  // 重启后读回长会话常超过 15 秒，强制重连只会从头再等一轮），都不标失败；
  // 第二个时限到了才照上面做。
  const staleConnectedTarget =
    connStatus === "connected" && (!connectionReady || selectorsLoading)
  useStaleTargetFail({
    // 断网时不计时（#2161）。
    stale: staleConnectedTarget && linkUp,
    queueLength,
    headFailed,
    isReady: () => connectionReadyRef.current && !selectorsLoadingRef.current,
    generation: graceGeneration,
    onTimeout: () => {
      if (takeGrace()) {
        if (!connectionReadyRef.current) retargetConnection()
        return
      }
      if (!connectionReadyRef.current) retargetConnection()
      else if (canForceReconnectRef.current) void forceReconnect()
      failHead("not_ready")
    },
  })

  // #1118：连接停在「未连接」、眼下又没有连接在进行，自动连接不会再跑，排队的
  // 消息就一直等下去。等满时限：再连一次；第一次只连（#1539），再等满一个
  // 时限还没连上才把队首标失败、带重试。
  const queueIdleDisconnected =
    linkUp &&
    isActive &&
    canAutoConnect &&
    agentUnavailable == null &&
    queueWaitsOnIdleConnection(composerConnStatus)
  useStaleTargetFail({
    stale: queueIdleDisconnected,
    queueLength,
    headFailed,
    isReady: () => !queueWaitsOnIdleConnection(composerConnStatus),
    generation: graceGeneration,
    onTimeout: () => {
      handleFocus()
      if (takeGrace()) return
      failHead("not_ready")
    },
  })

  // #1539：上面两条宽限过后到点标的是 not_ready（消息还没发出去过），就绪
  // 以后自动重试一次，由排队区照常发出。再超时就留着失败。
  useNotReadyAutoRetry({
    head,
    ready: connectionReady && !selectorsLoading && linkUp,
    retry,
  })

  // #2764：标了 not_ready 以后连接一直没就绪（连接停在已连上、会话一直没初始化
  // 完，或者一直在连、一直没人连），上面那条自动重试永远等不到，排队区就一直
  // 停在「等待就绪」。再等满一个时限还没就绪，改标 agent_stuck：说清这个会话
  // 的智能体起不来，由用户再连一次或者拿到新会话里发。断网时不算（#2161），
  // 智能体用不了的另有原因和出路，不碰。
  const headNotReady = headFailed && head?.failure === "not_ready"
  const notReadyStuck =
    headNotReady &&
    linkUp &&
    agentUnavailable == null &&
    !(connectionReady && !selectorsLoading)
  // 回调换了引用不重新计时（同 useStaleTargetFail）
  const failHeadRef = useRef(failHead)
  useEffect(() => {
    failHeadRef.current = failHead
  }, [failHead])
  useEffect(() => {
    if (!notReadyStuck || headId == null) return
    const timer = setTimeout(() => {
      if (connectionReadyRef.current && !selectorsLoadingRef.current) return
      failHeadRef.current("agent_stuck", "not_ready")
    }, STALE_TARGET_FAIL_MS)
    return () => clearTimeout(timer)
  }, [notReadyStuck, headId])

  // #1006：连接还在起来（启动、握手），等满时限换成「启动较慢，已等待 N 秒」并给
  // 「重新连接」。消息继续排着、不标失败。目标不对的、没有连接在进行的、连不上的
  // 归上面几条。只在当前标签计时。
  const queueWaitingForConnect =
    linkUp &&
    isActive &&
    queueLength > 0 &&
    !headFailed &&
    agentUnavailable == null &&
    !staleConnectedTarget &&
    !queueIdleDisconnected &&
    composerConnStatus !== "connected" &&
    composerConnStatus !== "prompting"
  // #1539：上面两条在宽限（第二个时限）里也算在等：从开始等算起满时限后
  // 同样写「启动较慢，已等待 N 秒」，不标红，到第二个时限才标失败。
  const queueWaitingInGrace =
    linkUp &&
    isActive &&
    queueLength > 0 &&
    !headFailed &&
    agentUnavailable == null &&
    (staleConnectedTarget || queueIdleDisconnected)
  const queueSlowWaitSeconds = useSlowConnectWait(
    queueWaitingForConnect || queueWaitingInGrace
  )
  const handleQueueReconnect = useCallback(() => {
    void forceReconnect()
  }, [forceReconnect])
  const onQueueReconnect = canForceReconnect ? handleQueueReconnect : undefined

  return { queueSlowWaitSeconds, onQueueReconnect }
}
