// 「派出去的活」那一条的判断，都是纯函数：哪些会话算派出去的、各是什么状态、怎么排、
// 标题行数几个。会话本身和「验收没有」用侧栏那一份，这里不另存。

import type {
  DbConversationSummary,
  DispatchBoardSession,
  DispatchLastResult,
} from "@/lib/types"

export type DispatchState =
  /** 在等用户回答、批准。 */
  | "waiting"
  /** 上一轮没跑成。 */
  | "error"
  /** 在跑，但安静了很久。 */
  | "stalled"
  /** 没跑完就停了：被停下、连接断了、服务重启。 */
  | "interrupted"
  /** 做完了，用户还没验收。 */
  | "unread"
  | "running"
  /** 这一轮完了，后台或者它的子会话还有没跑完的。 */
  | "background"
  | "accepted"

/** 越小越靠前；一样的混在一起按时间排。 */
const RANK: Record<DispatchState, number> = {
  waiting: 0,
  error: 1,
  stalled: 1,
  interrupted: 2,
  unread: 3,
  running: 4,
  background: 4,
  accepted: 5,
}

/** 结束了、等用户点「已验收」的几种。 */
const ACCEPTABLE: ReadonlySet<DispatchState> = new Set([
  "error",
  "interrupted",
  "unread",
])

export interface DispatchRow {
  conversation: DbConversationSummary
  state: DispatchState
  live: DispatchBoardSession | undefined
  /** 「多久了」从什么时候算起（ISO）。 */
  since: string
}

export interface DispatchCounts {
  waiting: number
  /** 出错、疑似卡住、没跑完就断了。 */
  problems: number
  unread: number
  /** 含后台在跑的。 */
  running: number
  accepted: number
}

/** 带「调度」标签的顶层普通会话，和后端的巡检名单同一个范围（只是不看还盯不盯）。 */
export function isDispatched(
  conversation: DbConversationSummary,
  tagId: number | null
): boolean {
  return (
    tagId != null &&
    conversation.kind === "regular" &&
    conversation.parent_id == null &&
    (conversation.tag_ids?.includes(tagId) ?? false)
  )
}

/** 库里记着的结果是不是这一轮的：和会话现在的状态对不上，就是更早一轮留下的。 */
export function matchingLast(
  conversation: DbConversationSummary,
  last: DispatchLastResult | undefined
): DispatchLastResult | undefined {
  if (!last) return undefined
  if (conversation.status === "cancelled") {
    // 服务重启打断的那一轮来不及记结果。
    if (conversation.interrupted_at) return undefined
    return last.kind === "done" ? undefined : last
  }
  return last.kind === "done" ? last : undefined
}

export function dispatchStateOf(
  conversation: DbConversationSummary,
  live: DispatchBoardSession | undefined,
  unread: boolean
): DispatchState {
  const { status } = conversation
  const finished = status === "cancelled" || status === "completed"
  if (live?.awaiting && !finished) return "waiting"
  if (status === "in_progress") {
    return live?.running?.stalled ? "stalled" : "running"
  }
  if (status === "cancelled") {
    if (!unread) return "accepted"
    return matchingLast(conversation, live?.last)?.kind === "error"
      ? "error"
      : "interrupted"
  }
  if ((live?.background || live?.children) && !finished) return "background"
  return unread ? "unread" : "accepted"
}

function sinceOf(
  conversation: DbConversationSummary,
  live: DispatchBoardSession | undefined,
  state: DispatchState
): string {
  if (state === "waiting" && live?.awaiting) return live.awaiting.since
  if (state === "running" || state === "stalled") {
    return live?.running?.since ?? conversation.updated_at
  }
  return (
    matchingLast(conversation, live?.last)?.at ??
    conversation.interrupted_at ??
    conversation.updated_at
  )
}

/** 等你 → 出错、疑似卡住 → 没跑完就断了 → 做完没看 → 在跑、后台在跑 → 已验收。等你的
 *  里面等得最久的在前，别的都是最近的在前。 */
export function compareDispatchRows(a: DispatchRow, b: DispatchRow): number {
  const rank = RANK[a.state] - RANK[b.state]
  if (rank !== 0) return rank
  const newer = Date.parse(b.since) - Date.parse(a.since)
  const byTime = a.state === "waiting" ? -newer : newer
  return byTime || b.conversation.id - a.conversation.id
}

export function dispatchRows(
  conversations: readonly DbConversationSummary[],
  tagId: number | null,
  sessions: ReadonlyMap<number, DispatchBoardSession>,
  isUnread: (conversation: DbConversationSummary) => boolean
): DispatchRow[] {
  return conversations
    .filter((conversation) => isDispatched(conversation, tagId))
    .map((conversation) => {
      const live = sessions.get(conversation.id)
      const state = dispatchStateOf(conversation, live, isUnread(conversation))
      return {
        conversation,
        state,
        live,
        since: sinceOf(conversation, live, state),
      }
    })
    .sort(compareDispatchRows)
}

export function countDispatchRows(
  rows: readonly DispatchRow[]
): DispatchCounts {
  const counts: DispatchCounts = {
    waiting: 0,
    problems: 0,
    unread: 0,
    running: 0,
    accepted: 0,
  }
  for (const { state } of rows) {
    if (state === "error" || state === "stalled" || state === "interrupted") {
      counts.problems += 1
    } else if (state === "background") {
      counts.running += 1
    } else {
      counts[state] += 1
    }
  }
  return counts
}

export function canAccept(state: DispatchState): boolean {
  return ACCEPTABLE.has(state)
}

/** 还会自己变的：有这样的行才需要隔几秒读一次。 */
export function isMoving(state: DispatchState): boolean {
  return (
    state === "waiting" ||
    state === "running" ||
    state === "stalled" ||
    state === "background"
  )
}
