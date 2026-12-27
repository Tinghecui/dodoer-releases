import type { DbConversationSummary } from "@/lib/types"
import { isAwaitingRoot } from "@/stores/awaiting-user-store"
import {
  backgroundMarkFor,
  type BackgroundMark,
} from "@/stores/background-pending-store"
import { isConversationUnread } from "@/stores/conversation-seen-store"

// Cowork: the sidebar's "Working" scope — the sessions the user has in hand
// right now, listed by folder between "Mine" and "Shared with me". "Mine"
// stays the full list; this is a second view of some of the same sessions.
//
// Everything here is pure: what belongs (`workingEntryOf`), the tab's count
// (`summarizeWorking`) and the order that does not jump (`reconcileWorkingOrder`,
// `holdWorkingOrder`). The state tests are the sidebar's existing ones — the
// same functions the rows' marks and the folder badges already go by.

/** Where a session sits inside its folder, first to last: parked on the user,
 *  running (or waiting on background work), failed and not yet accepted,
 *  finished and not yet accepted, put there by hand with nothing going on. */
export type WorkingTier = 0 | 1 | 2 | 3 | 4

export interface WorkingEntry {
  conversation: DbConversationSummary
  tier: WorkingTier
  /** In the tab's count. A「?」session is listed but not counted: no live
   *  process moves it. */
  counted: boolean
  /** The user put it there by hand: it stays whatever its state, until the
   *  user takes it out. */
  manual: boolean
}

export interface WorkingContext {
  awaiting: Parameters<typeof isAwaitingRoot>[0]
  background: Parameters<typeof backgroundMarkFor>[0]
  seen: Parameters<typeof isConversationUnread>[1]
  /** When the scope first ran on this browser (epoch ms): unread that piled
   *  up before it is not taken in. */
  enabledAt: number
  /** Sessions the user put there by hand, by conversation id. */
  manual: Readonly<Record<string, number>>
  /** Folders open in the workspace — the ones the list can draw a group for. */
  openFolderIds: ReadonlySet<number>
}

function parseTime(iso: string | null | undefined): number {
  if (!iso) return 0
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : 0
}

/**
 * Whether a session's own state keeps it in the scope, so it cannot be taken
 * out: it waits for the user, its turn runs, it waits on background work, or
 * its state is unclear (「?」). A session only its own timers keep going is
 * not held — nothing there is the user's work in hand — nor is the turn such
 * a timer fired.
 *
 * One test for the list (`workingEntryOf`) and for a row's menu, which reads
 * the same facts from its own subscriptions.
 */
export function heldInWorking(
  awaiting: boolean,
  status: string,
  mark: BackgroundMark
): boolean {
  if (awaiting || mark.uncertain != null) return true
  if (mark.waiting?.schedule != null) return false
  return status === "in_progress" || mark.waiting != null
}

/**
 * Whether the scope can list a root session at all: one the sidebar has a row
 * for. Its folder is open, or it is a chat (no folder to begin with), or it
 * is pinned — a pinned row is drawn whatever its folder, and the scope then
 * groups it under that (closed) folder's name. A session of a closed folder
 * that is not pinned has no row anywhere to accept it from.
 *
 * One test for the list and for a row's menu and drag.
 */
export function listableInWorking(
  conv: Pick<DbConversationSummary, "kind" | "pinned_at">,
  folderOpen: boolean
): boolean {
  return folderOpen || conv.kind === "chat" || conv.pinned_at != null
}

/** The entry of one conversation, or `null` when it is not in hand. */
export function workingEntryOf(
  conv: DbConversationSummary,
  ctx: WorkingContext
): WorkingEntry | null {
  // Roots only: a sub-agent's prompt already marks its parent's session.
  if (conv.parent_id != null) return null
  if (!listableInWorking(conv, ctx.openFolderIds.has(conv.folder_id))) {
    return null
  }
  const manual = ctx.manual[String(conv.id)] != null
  const entry = (tier: WorkingTier, counted = true): WorkingEntry => ({
    conversation: conv,
    tier,
    counted,
    manual,
  })
  if (isAwaitingRoot(ctx.awaiting, conv)) return entry(0)
  const mark = backgroundMarkFor(ctx.background, conv)
  if (heldInWorking(false, conv.status, mark)) {
    // A「?」with no turn running is listed but not counted: no live process
    // moves it.
    return entry(1, mark.uncertain == null || conv.status === "in_progress")
  }
  // What is left with a mark waits on nothing but its own timers: the row
  // holds its unread back, so there is nothing to accept yet.
  const unread = mark.waiting == null && isConversationUnread(conv, ctx.seen)
  if (manual) {
    // Whatever it is unread since: the user asked for this one.
    if (!unread) return entry(4)
    return entry(conv.status === "cancelled" ? 2 : 3)
  }
  if (!unread) return null
  // Unread since the scope first ran: by the hand-set mark when there is
  // one, else by when the turn ended.
  const since =
    ctx.seen.markedUnread[String(conv.id)] ?? parseTime(conv.updated_at)
  if (since <= ctx.enabledAt) return null
  return entry(conv.status === "cancelled" ? 2 : 3)
}

/** Every conversation in hand, in the order given. */
export function selectWorking(
  conversations: readonly DbConversationSummary[],
  ctx: WorkingContext
): WorkingEntry[] {
  const out: WorkingEntry[] = []
  for (const conv of conversations) {
    const entry = workingEntryOf(conv, ctx)
    if (entry) out.push(entry)
  }
  return out
}

/** What the tab shows: how many sessions are in hand, and how many of those
 *  are parked on the user. */
export function summarizeWorking(entries: readonly WorkingEntry[]): {
  count: number
  awaiting: number
} {
  let count = 0
  let awaiting = 0
  for (const entry of entries) {
    if (entry.counted) count++
    if (entry.tier === 0) awaiting++
  }
  return { count, awaiting }
}

/** Each listed session's tier and its turn in it, plus the next turn to hand
 *  out. Kept between renders so a tier keeps its order. */
export interface WorkingOrder {
  slots: ReadonlyMap<number, { tier: WorkingTier; seq: number }>
  nextSeq: number
}

export const EMPTY_WORKING_ORDER: WorkingOrder = {
  slots: new Map(),
  nextSeq: 0,
}

/**
 * Order the entries by tier, and inside a tier by who got there first — not
 * by activity time, so a session that speaks does not jump over its
 * neighbours. A session new to the list, or one whose tier changed, goes last
 * in its tier; several arriving at once go by when each was last active.
 */
export function reconcileWorkingOrder(
  prev: WorkingOrder,
  entries: readonly WorkingEntry[]
): { order: WorkingOrder; list: DbConversationSummary[] } {
  const slots = new Map<number, { tier: WorkingTier; seq: number }>()
  const arriving: WorkingEntry[] = []
  for (const entry of entries) {
    const had = prev.slots.get(entry.conversation.id)
    if (had && had.tier === entry.tier) slots.set(entry.conversation.id, had)
    else arriving.push(entry)
  }
  arriving.sort(
    (a, b) =>
      parseTime(a.conversation.updated_at) -
        parseTime(b.conversation.updated_at) ||
      a.conversation.id - b.conversation.id
  )
  let nextSeq = prev.nextSeq
  for (const entry of arriving) {
    slots.set(entry.conversation.id, { tier: entry.tier, seq: nextSeq++ })
  }
  const list = entries
    .map((entry) => entry.conversation)
    .sort((a, b) => {
      const left = slots.get(a.id)!
      const right = slots.get(b.id)!
      return left.tier - right.tier || left.seq - right.seq
    })
  return { order: { slots, nextSeq }, list }
}

/**
 * The list while the pointer rests on it: what was shown stays where it was
 * (`shownIds`, in display order), with its latest summary so the row's marks
 * stay current. A session that left — accepted, deleted — goes at once; one
 * that arrived waits until the hold ends.
 */
export function holdWorkingOrder(
  shownIds: readonly number[],
  entries: readonly WorkingEntry[]
): DbConversationSummary[] {
  const byId = new Map(entries.map((e) => [e.conversation.id, e.conversation]))
  const out: DbConversationSummary[] = []
  for (const id of shownIds) {
    const conv = byId.get(id)
    if (conv) out.push(conv)
  }
  return out
}

export interface WorkingGroups {
  /** By display folder (a worktree merged into its repo when the caller's
   *  map says so), each bucket in the order given. */
  byFolder: Map<number, DbConversationSummary[]>
  /** Folderless chats, in the order given. */
  chats: DbConversationSummary[]
}

function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i])
}

/**
 * Split the ordered list into the list's buckets. Unlike "Mine", a pinned
 * session stays with its folder: this scope has no Pinned section. An
 * unchanged bucket keeps the array `prev` held, so the rows' memo holds.
 */
export function groupWorkingByFolder(
  list: readonly DbConversationSummary[],
  childToParent: ReadonlyMap<number, number>,
  prev?: WorkingGroups
): WorkingGroups {
  const byFolder = new Map<number, DbConversationSummary[]>()
  let chats: DbConversationSummary[] = []
  for (const conv of list) {
    if (conv.kind === "chat") {
      chats.push(conv)
      continue
    }
    const groupId = childToParent.get(conv.folder_id) ?? conv.folder_id
    const bucket = byFolder.get(groupId)
    if (bucket) bucket.push(conv)
    else byFolder.set(groupId, [conv])
  }
  if (prev) {
    if (sameItems(prev.chats, chats)) chats = prev.chats
    for (const [folderId, bucket] of byFolder) {
      const had = prev.byFolder.get(folderId)
      if (had && sameItems(had, bucket)) byFolder.set(folderId, had)
    }
  }
  return { byFolder, chats }
}
