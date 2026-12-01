import { useCallback, useEffect, useRef } from "react"

import type { QueuedMessage } from "./use-message-queue"

/**
 * Cowork 加的（#1962）：网页和服务器之间断了的时候点发送，请求根本没到服务器
 * （浏览器报「Failed to fetch」这类网络错），消息放回排队区、标成 `offline`
 * 失败。连接断开过、又恢复了（顶上的「正在重新连接」提示条消失），而且智能体
 * 能发了，就自动重试一次，由排队区照常发出，不用用户点「重试」。
 *
 * - 要先看到连接断开、再看到恢复才重试：失败那一刻连接还显示「已连上」的
 *   （浏览器还没报断网），不会马上重发、白白用掉这一次。
 * - 同一条只自动重试一次：又失败的，发送那边用 `wasAutoRetried` 认出来，
 *   照原来的样子留着失败和重试按钮，免得一直重发。
 */
export function useOfflineSendAutoRetry({
  head,
  linkUp,
  ready,
  retry,
}: {
  /** 排队区的第一条，空的给 null。 */
  head: QueuedMessage | null
  /** 网页和服务器之间的连接现在是好的（桌面端一直是 true）。 */
  linkUp: boolean
  /** 连接就绪、会话初始化完，自动发送能发了。 */
  ready: boolean
  retry: (id: string) => void
}): { wasAutoRetried: (queueItemId: string | null | undefined) => boolean } {
  const retriedRef = useRef(new Set<string>())
  // 看到过连接断开的那条（排队 id）。
  const sawDownRef = useRef<string | null>(null)
  const headId = head?.id ?? null
  const offline = head?.failed === true && head.failure === "offline"
  useEffect(() => {
    if (!offline || headId == null) return
    if (!linkUp) {
      sawDownRef.current = headId
      return
    }
    if (sawDownRef.current !== headId) return
    if (!ready) return
    if (retriedRef.current.has(headId)) return
    retriedRef.current.add(headId)
    sawDownRef.current = null
    retry(headId)
  }, [offline, headId, linkUp, ready, retry])
  const wasAutoRetried = useCallback(
    (queueItemId: string | null | undefined) =>
      queueItemId != null && retriedRef.current.has(queueItemId),
    []
  )
  return { wasAutoRetried }
}
