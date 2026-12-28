// 「派出去的活」那一条的判断，都是纯函数：哪些会话算派出去的、各是什么状态、哪几个算一件
// 事、怎么排、标题行数几个。会话本身和「验收没有」用侧栏那一份，这里不另存。

import type {
  DbConversationSummary,
  DispatchBoardSession,
  DispatchLastResult,
  DispatchMatter,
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

/** 一件事里几个会话谁最急：还有在跑的就不算做完，排在「做完没看」前面。 */
const MATTER_RANK: Record<DispatchState, number> = {
  ...RANK,
  running: 3,
  background: 3,
  unread: 4,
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

/** 那一条里的一项：一件事。只有一个会话的照单个会话的样子显示。 */
export interface DispatchItem {
  key: string
  /** 两个以上会话时才有。 */
  matter: DispatchMatter | null
  /** 最急的在前，第一个的状态就是整件事的状态。 */
  rows: DispatchRow[]
  state: DispatchState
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

type Placed = Pick<DispatchRow, "state" | "since">

/** 先看 `rank`；一样的，等你的里面等得最久的在前，别的都是最近的在前。 */
function compareUrgency(
  rank: Record<DispatchState, number>,
  a: Placed,
  b: Placed
): number {
  const byRank = rank[a.state] - rank[b.state]
  if (byRank !== 0) return byRank
  const newer = Date.parse(b.since) - Date.parse(a.since)
  return a.state === "waiting" ? -newer : newer
}

/** 等你 → 出错、疑似卡住 → 没跑完就断了 → 做完没看 → 在跑、后台在跑 → 已验收。 */
export function compareDispatchRows(a: DispatchRow, b: DispatchRow): number {
  return compareUrgency(RANK, a, b) || b.conversation.id - a.conversation.id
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

/** 把行归成一件一件的事。`matters` 里没有的、只剩一个会话的，各是一项。 */
export function dispatchItems(
  rows: readonly DispatchRow[],
  matters: readonly DispatchMatter[]
): DispatchItem[] {
  const matterOf = new Map<number, DispatchMatter>()
  for (const matter of matters) {
    for (const id of matter.conversation_ids) matterOf.set(id, matter)
  }
  const grouped = new Map<DispatchMatter, DispatchRow[]>()
  const items: DispatchItem[] = []
  const single = (row: DispatchRow) =>
    items.push({
      key: `session-${row.conversation.id}`,
      matter: null,
      rows: [row],
      state: row.state,
      since: row.since,
    })
  for (const row of rows) {
    const matter = matterOf.get(row.conversation.id)
    if (!matter) single(row)
    else grouped.set(matter, [...(grouped.get(matter) ?? []), row])
  }
  for (const [matter, members] of grouped) {
    if (members.length === 1) {
      single(members[0])
      continue
    }
    members.sort(
      (a, b) =>
        compareUrgency(MATTER_RANK, a, b) ||
        b.conversation.id - a.conversation.id
    )
    const { state, since } = members[0]
    items.push({
      key: `matter-${matter.id}`,
      matter,
      rows: members,
      state,
      since,
    })
  }
  return items.sort(
    (a, b) =>
      compareUrgency(RANK, a, b) ||
      b.rows[0].conversation.id - a.rows[0].conversation.id
  )
}

/** 全做完了、还有没看的，才能「验收整件」。出错、断了的要先单独处理。 */
export function canAcceptMatter(item: DispatchItem): boolean {
  return item.matter != null && item.state === "unread"
}

/** 行或者事，按状态数。 */
export function countDispatchRows(
  rows: readonly Pick<DispatchRow, "state">[]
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
