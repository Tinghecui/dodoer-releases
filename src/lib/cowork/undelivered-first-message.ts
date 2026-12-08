// Cowork 加的（#1651）：新会话建行后先标成「待复查」（见会话详情面板的
// markConversationNotRunning），等消息真发出去时后端再标回「进行中」。
// 第一条消息根本没送到后端（没凭据、连不上，排队区队首标成发送失败）时，
// 这个标记没人再改，侧栏和团队档就把它当成「回复完、待查看」。
// 这里判断这种会话要不要改成「本轮未完成」（cancelled）：侧栏红叉、算未读，
// 团队档算已结束；重试发出去后后端照常写回「进行中」。
// #1821：刷新后从存储读回的队首（不确定，`uncertain`）不知道送没送到——回车后马上刷新的，
// 消息往往已经送到、甚至回完了，后端回完写的就是「待复查」。这种不改：
// 改了以后没人再改回来，回完的会话就一直挂着「本轮未完成」。
// #2045：已经回完的老会话里后来的消息没发出去也一样：上一轮留下的「待复查」
// 「已完成」改成「本轮未完成」。删掉这条消息后改回原来的状态
// （见 restoreStatusAfterUndeliveredDelete）。

import type { QueueFailureKind } from "@/hooks/use-message-queue"
import { getActiveRemoteConnectionId } from "@/lib/transport"

export interface UndeliveredMessageInput {
  /** 排队区队首是不是发送失败 */
  queueHeadFailed: boolean
  /**
   * 队首失败的种类；不知道时不填或为 null。#1962：`offline` 是断网时没发出去、
   * 连接恢复后会自动重发的
   */
  queueHeadFailure?: QueueFailureKind | null
  /** #1821（#2745 起不再是 `restored` 种类）：队首是刷新后读回、不知道送没送到的 */
  queueHeadUncertain?: boolean
  /** 侧栏那张表里这行的状态；没有这一行时为 null */
  rowStatus: string | null
  /** 这行记的消息条数（会话文件解析出来的） */
  rowMessageCount: number | null
  /** 详情里已经加载到的轮次数 */
  loadedTurnCount: number
}

/** 已经有过一轮（会话文件里有消息，或详情里加载到了轮次）。 */
export function hasPriorTurns(input: {
  rowMessageCount: number | null
  loadedTurnCount: number
}): boolean {
  return (
    (input.rowMessageCount != null && input.rowMessageCount > 0) ||
    input.loadedTurnCount > 0
  )
}

export function shouldMarkUndeliveredMessage(
  input: UndeliveredMessageInput
): boolean {
  if (!input.queueHeadFailed) return false
  // 刷新后读回的那条可能已经送到了，状态由后端写，前端不改（#1821）
  if (input.queueHeadUncertain) return false
  // #1962：断网时没发出去、连接恢复后会自动重发：这一轮还没开始，不标红叉。
  // 自动重发又失败的会换成普通的发送失败，那时照常标。
  if (input.queueHeadFailure === "offline") return false
  if (hasPriorTurns(input)) {
    // #2045：回完的老会话，上一轮留下的「待复查」「已完成」改成本轮未完成；
    // 进行中（后端已经收下在跑）、已经是未完成的不动
    return (
      input.rowStatus === "pending_review" || input.rowStatus === "completed"
    )
  }
  // 新会话：只改建行时标的「待复查」；进行中、已完成、已经是未完成的都不动。
  // 不知道有几条消息（还没有这一行）的也不动
  if (input.rowStatus !== "pending_review") return false
  if (input.rowMessageCount == null) return false
  return true
}

/** 因为消息没发出去而改成「本轮未完成」时记下的：哪个会话、改之前的状态、
 *  改之前算不算未读（改状态会更新会话时间，改回去时要照原样保留已读）。
 *  只给有过一轮的老会话记——新会话改之前的「待复查」是建行时占位的，改回去
 *  又成了「回复完、待查看」（#1651 修掉的那个毛病）。
 *  不记那条排队消息的 id：点过重试又失败时，放回队首的是新 id 的一条。 */
export interface UndeliveredMark {
  conversationId: number
  previousStatus: string
  previousUnread: boolean
}

export interface UndeliveredDelete {
  conversationId: number | null
  /** 删完以后排队区还有没有别的消息（不管发送失败没有） */
  otherItemsLeft: boolean
}

/**
 * #2045：用户在排队区删掉没发出去的那条以后，这一行该改回的状态和已读与否；
 * 不用改时为 null。只在删完排队区空了、这一行还是我们标的「本轮未完成」时
 * 改回：重试发出去以后后端已经写成「进行中」，那就不归这里管。
 * 不要求删的这条是发送失败的：点了重试（发送失败已经清掉）、还没连上就删掉，
 * 新的一轮没开始，也要改回去。排队区还剩别的消息时不改回：后面那条随后可能
 * 也发送失败、又要标红叉，先改回去会把已读与否记乱，等它也删掉或发出去再说。
 */
export function restoreStatusAfterUndeliveredDelete(
  mark: UndeliveredMark | null,
  deleted: UndeliveredDelete,
  rowStatus: string | null
): { status: string; unread: boolean } | null {
  if (mark == null) return null
  if (deleted.conversationId !== mark.conversationId) return null
  if (deleted.otherItemsLeft) return null
  if (rowStatus !== "cancelled") return null
  return { status: mark.previousStatus, unread: mark.previousUnread }
}

/**
 * #2045：标记什么时候作废。会话不再是「本轮未完成」（重试发出去、新的一轮
 * 开始了，后端写了「进行中」）就清掉：不然这一轮后来被停止或中途崩溃、后端
 * 标成真正的「本轮未完成」，再删一条新的失败消息时，会按几轮前的旧标记改回去。
 * 还不知道状态（null）的留着。
 */
export function shouldClearUndeliveredMark(rowStatus: string | null): boolean {
  return rowStatus != null && rowStatus !== "cancelled"
}

// #2091：标记只放在内存里时，刷新以后就没了；刷新后读回的那条失败消息是
// restored，不会重新打标记，删光排队区以后不知道该改回什么，会话一直挂着
// 「本轮未完成」。所以按会话存进 localStorage（同排队区、失败那一轮的做法）。
const UNDELIVERED_MARK_PREFIX = "cowork:undelivered-mark:v1"

function undeliveredMarkKey(conversationId: number): string {
  const remoteId = getActiveRemoteConnectionId()
  const scope = remoteId == null ? "local" : `remote-${remoteId}`
  return `${UNDELIVERED_MARK_PREFIX}:${scope}:${conversationId}`
}

function localStore(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

/** 存下（`mark` 为 null 时删掉）会话 `conversationId` 的未送达标记。 */
export function writeUndeliveredMark(
  conversationId: number,
  mark: UndeliveredMark | null
): void {
  const store = localStore()
  if (!store) return
  const key = undeliveredMarkKey(conversationId)
  try {
    if (mark == null) store.removeItem(key)
    else store.setItem(key, JSON.stringify(mark))
  } catch {
    // 存不下、删不掉：只留在内存里，刷新后删光时不改回，同以前
  }
}

/** 读回会话 `conversationId` 存着的未送达标记；没有、读不懂的给 null。 */
export function readUndeliveredMark(
  conversationId: number
): UndeliveredMark | null {
  const store = localStore()
  if (!store) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(
      store.getItem(undeliveredMarkKey(conversationId)) ?? "null"
    )
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object") return null
  const {
    conversationId: id,
    previousStatus,
    previousUnread,
  } = parsed as Record<string, unknown>
  if (id !== conversationId) return null
  if (typeof previousStatus !== "string") return null
  if (typeof previousUnread !== "boolean") return null
  return { conversationId, previousStatus, previousUnread }
}
