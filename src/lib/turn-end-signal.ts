import type { ConnectionStatus } from "@/lib/types"

/** 回合结束的 effect 上一次看到的连接状态和结束计数。 */
export interface TurnEndObserved {
  status: ConnectionStatus | null | undefined
  turnEndSeq: number | null | undefined
}

/**
 * #1931：从上一次看到的到这一次，连接上是不是结束了一轮、该收尾了。
 *
 * 平常靠「prompting → 别的」这个边沿。断网重连时服务器把错过的整轮一次补发，
 * 开始和结束在同一批里应用完，面板只看到 connected → connected，边沿没了；
 * 这时看连接的结束计数（`ConnectionState.turnEndSeq`）：变了、而且不是 0
 * （换了条新连接，计数从头算，读作 0，不算结束），就是结束了一轮。
 * 边沿和计数在同一次更新里一起变，只收尾一次。现在还在 prompting 的
 * （补发里结束了一轮又开了新的一轮）不算，等新的那轮结束再收尾。
 */
export function turnEndedSince(
  prev: TurnEndObserved,
  next: TurnEndObserved
): boolean {
  if (next.status === "prompting") return false
  if (prev.status === "prompting") return true
  const seq = next.turnEndSeq ?? 0
  return seq !== (prev.turnEndSeq ?? 0) && seq > 0
}
