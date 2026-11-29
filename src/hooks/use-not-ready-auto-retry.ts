import { useEffect, useRef } from "react"

import type { QueuedMessage } from "./use-message-queue"

/**
 * Cowork 加的（#1539）：排队的消息等智能体就绪等满 STALE_TARGET_FAIL_MS，
 * 队首被标成 `not_ready` 失败（见 useStaleTargetFail）。这条从没发出去过，
 * 连接后来就绪了就自动重试一次，不用用户再点「重试」。同一条只自动重试
 * 一次：又超时的留着失败和重试按钮，免得一直重连重发。
 */
export function useNotReadyAutoRetry({
  head,
  ready,
  retry,
}: {
  /** 排队区的第一条，空的给 null。 */
  head: QueuedMessage | null
  /** 连接就绪、会话初始化完，自动发送能发了。 */
  ready: boolean
  retry: (id: string) => void
}): void {
  const retriedRef = useRef(new Set<string>())
  const headId = head?.id ?? null
  const notReady = head?.failed === true && head.failure === "not_ready"
  useEffect(() => {
    if (!ready || !notReady || headId == null) return
    if (retriedRef.current.has(headId)) return
    retriedRef.current.add(headId)
    retry(headId)
  }, [ready, notReady, headId, retry])
}
