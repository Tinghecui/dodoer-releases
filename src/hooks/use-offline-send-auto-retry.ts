import { useCallback, useEffect, useLayoutEffect, useRef } from "react"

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
  editingId = null,
  retry,
}: {
  /** 排队区的第一条，空的给 null。 */
  head: QueuedMessage | null
  /** 网页和服务器之间的连接现在是好的（桌面端一直是 true）。 */
  linkUp: boolean
  /** 连接就绪、会话初始化完，自动发送能发了。 */
  ready: boolean
  /**
   * #3518：排队区里正在编辑的那条。队首正在编辑时不自动重发、也不算在等：
   * 用户还在改，联网了也不能把旧内容发出去。编辑结束后再照常处理。
   */
  editingId?: string | null
  retry: (id: string) => void
}): {
  wasAutoRetried: (queueItemId: string | null | undefined) => boolean
  /**
   * #3492：这条现在是队首的 offline 失败、已经看到过连接断开、还没自动重试
   * 过，联网后会由这里重发。
   * 排队区据此先不把排在它后面的交给服务端，免得后面的抢在它前面发出去。
   */
  awaitingRetry: (queueItemId: string) => boolean
} {
  const retriedRef = useRef(new Set<string>())
  // 看到过连接断开的那条（排队 id）。
  const sawDownRef = useRef<string | null>(null)
  const headId = head?.id ?? null
  const offline = head?.failed === true && head.failure === "offline"
  // #3518：队首正在编辑（断开、恢复照样记着，编辑结束后再重发）
  const editingHead = headId != null && headId === editingId
  // 现在排在队首、还标着 offline 失败的那条。这里只盯队首：别的条目排到它
  // 前面（断连轮次的「重试」、拖动排序）或者它的失败被清掉了，就不会由这里
  // 重发，awaitingRetry 也不能再说它在等，不然排队区不交前面那条，两边互相
  // 等、整排卡死。layout effect 里更新，排队区交接的 effect 读到的是这一次的。
  const offlineHeadRef = useRef<string | null>(null)
  useLayoutEffect(() => {
    offlineHeadRef.current = offline && !editingHead ? headId : null
  }, [offline, editingHead, headId])
  useEffect(() => {
    if (!offline || headId == null) return
    if (!linkUp) {
      sawDownRef.current = headId
      return
    }
    if (sawDownRef.current !== headId) return
    if (editingHead || !ready) return
    if (retriedRef.current.has(headId)) return
    retriedRef.current.add(headId)
    sawDownRef.current = null
    retry(headId)
  }, [offline, editingHead, headId, linkUp, ready, retry])
  const wasAutoRetried = useCallback(
    (queueItemId: string | null | undefined) =>
      queueItemId != null && retriedRef.current.has(queueItemId),
    []
  )
  const awaitingRetry = useCallback(
    (queueItemId: string) =>
      offlineHeadRef.current === queueItemId &&
      sawDownRef.current === queueItemId &&
      !retriedRef.current.has(queueItemId),
    []
  )
  return { wasAutoRetried, awaitingRetry }
}
