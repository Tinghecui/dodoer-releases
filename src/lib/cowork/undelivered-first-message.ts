// Cowork 加的（#1651）：新会话建行后先标成「待复查」（见会话详情面板的
// markConversationNotRunning），等消息真发出去时后端再标回「进行中」。
// 第一条消息根本没送到后端（没凭据、连不上，排队区队首标成发送失败）时，
// 这个标记没人再改，侧栏和团队档就把它当成「回复完、待查看」。
// 这里判断这种会话要不要改成「本轮未完成」（cancelled）：侧栏红叉、算未读，
// 团队档算已结束；重试发出去后后端照常写回「进行中」。
// #1821：刷新后从存储读回的队首（restored）不知道送没送到——回车后马上刷新的，
// 消息往往已经送到、甚至回完了，后端回完写的就是「待复查」。这种不改：
// 改了以后没人再改回来，回完的会话就一直挂着「本轮未完成」。

import type { QueueFailureKind } from "@/hooks/use-message-queue"

export interface UndeliveredFirstMessageInput {
  /** 排队区队首是不是发送失败 */
  queueHeadFailed: boolean
  /**
   * 队首失败的种类；不知道时不填或为 null。#1821：`restored` 是刷新后读回、
   * 不知道送没送到的；#1962：`offline` 是断网时没发出去、连接恢复后会自动重发的
   */
  queueHeadFailure?: QueueFailureKind | null
  /** 侧栏那张表里这行的状态；没有这一行时为 null */
  rowStatus: string | null
  /** 这行记的消息条数（会话文件解析出来的） */
  rowMessageCount: number | null
  /** 详情里已经加载到的轮次数 */
  loadedTurnCount: number
}

export function shouldMarkUndeliveredFirstMessage(
  input: UndeliveredFirstMessageInput
): boolean {
  if (!input.queueHeadFailed) return false
  // 刷新后读回的那条可能已经送到了，状态由后端写，前端不改（#1821）
  if (input.queueHeadFailure === "restored") return false
  // #1962：断网时没发出去、连接恢复后会自动重发：这一轮还没开始，不标红叉。
  // 自动重发又失败的会换成普通的发送失败，那时照常标。
  if (input.queueHeadFailure === "offline") return false
  // 只改建行时标的「待复查」；进行中、已完成、已经是未完成的都不动
  if (input.rowStatus !== "pending_review") return false
  // 已经有过一轮的老会话：「待复查」是上一轮回完留下的，不动
  if (input.rowMessageCount == null || input.rowMessageCount > 0) return false
  if (input.loadedTurnCount > 0) return false
  return true
}
