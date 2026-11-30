import type { ConnectionStatus } from "@/lib/types"

/**
 * 「交给我的智能体」、实时反馈补发这类把话放进排队区的路径（#1819）。
 *
 * 排队区只在连着的时候往外发，自己不连；智能体空闲被回收、连接断开以后，
 * 没人连就一直卡着。所以入队以后：
 * - 连接正在建立或已经连着的（含正在跑一轮），不动，由排队区照常发；
 * - 没有可用的智能体（`canConnect` 为假）的，不连，由排队区原来的规则处理；
 * - 当前标签用 `focus`（和普通发送、排队区「重试」一样的 handleFocus），
 *   后台标签用 `reconnectInBackground`（handleFocus 不管后台标签，
 *   同 `sessionLostRetryRoute`）。
 */
export function forwardAsPrompt(deps: {
  enqueue: () => void
  status: ConnectionStatus | null | undefined
  isActive: boolean
  canConnect: boolean
  focus: () => void
  reconnectInBackground: () => void
}): void {
  deps.enqueue()
  const { status } = deps
  if (status != null && status !== "disconnected" && status !== "error") return
  if (!deps.canConnect) return
  if (deps.isActive) deps.focus()
  else deps.reconnectInBackground()
}
