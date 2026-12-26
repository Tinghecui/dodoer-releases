import { useEffect, useMemo } from "react"
import { create } from "zustand"
import { useShallow } from "zustand/react/shallow"
import { acpListBackgroundPending } from "@/lib/api"
import {
  AUTONOMOUS_TURN_TASK_TYPE,
  SCHEDULE_TASK_TYPE,
  asyncTaskDeadline,
  parseRfc3339,
  pendingAsyncTasks,
} from "@/lib/async-tasks"
import { onTransportReconnect, subscribe } from "@/lib/platform"
import {
  BACKGROUND_PENDING_EVENT,
  type AsyncTaskRecord,
  type BackgroundPendingEntry,
  type BackgroundUncertainReason,
  type ConnectionStatus,
} from "@/lib/types"

/**
 * Background work an agent session still has outstanding after its turn
 * ended — Claude's `run_in_background` shells, monitors, workflows. While it
 * is non-empty the agent is not done: it will be woken again when the work
 * settles, so the sidebar must not read "finished, unread" yet.
 *
 * Fed by the ACP connections store (`publishBackgroundPending`), which holds
 * the two overlapping sources per connection; keyed by the agent's external
 * session id so a sidebar row can find it from `conversation.external_id`
 * without knowing which connection key the conversation is open under.
 * Client-only and not persisted: a reload starts empty until the backend
 * re-sends its snapshot.
 *
 * Cowork fork: a second source covers the sessions this client holds no
 * connection to (a row never opened in this window, another browser's): the
 * server's own reading of every live connection, by `conversation.id` —
 * listed by `acp_list_background_pending`, kept current by
 * `conversation://background` (`BackgroundPendingSync`). Where both
 * know a session, the connection here wins.
 */
export interface BackgroundPending {
  /** How many pieces of background work are still live (at least 1; 0 for
   *  a「?」, whose work went down with its process). */
  count: number
  /** Labels of the live async tasks (may be fewer than `count`: the
   *  transcript watcher only counts). For a「?」, the tasks that were out. */
  names: string[]
  /** Cowork fork (#386): only the server sets it — it claims to run or wait,
   *  but no live process is moving it. Absent: plain waiting.
   *  `abandoned`（#817）：回合没跑完就断开，`names` 是跟着没了的后台任务；
   *  只给取消（红叉）的行写任务名，不画沙漏也不画「?」。 */
  state?: "uncertain" | "abandoned"
  /** Why it is a「?」(with `state` only). */
  reason?: BackgroundUncertainReason | null
  /** upstream #1176: everything still out is a timer the session set for
   *  itself (`session_schedules.rs`), so it is "on schedule", not waiting on
   *  background work. `nextFireAt` (epoch ms) is the earliest next fire this
   *  source knows of, `null` when it knows none. Absent otherwise.
   *  #1747：`firing` 是定时任务到点、智能体正在跑它自己开的那一轮（旁边只多了
   *  「Claude is working」那条 turn 行）：仍算定时守候，显示「定时任务执行中」。 */
  schedule?: { nextFireAt: number | null; firing?: boolean }
}

interface BackgroundPendingState {
  bySession: ReadonlyMap<string, BackgroundPending>
  /** Cowork fork: the server's reading, by `conversation.id`. */
  byConversation: ReadonlyMap<number, BackgroundPending>
}

export const useBackgroundPendingStore = create<BackgroundPendingState>(() => ({
  bySession: new Map(),
  byConversation: new Map(),
}))

/** What one connection contributes; `null` when it has nothing live. A
 *  one-shot schedule past its fire time no longer counts, as on the backend
 *  (`session_schedules::is_pending`). */
export function backgroundPendingOf(
  conn: {
    asyncTasks: AsyncTaskRecord[]
    backgroundOutstanding: number
  },
  now: number = Date.now()
): BackgroundPending | null {
  const live = pendingAsyncTasks(conn.asyncTasks, now)
  const schedules = live.filter((t) => t.task_type === SCHEDULE_TASK_TYPE)
  // The two sources observe overlapping work (an AIR async task is also a
  // transcript launch), so take the larger count rather than the sum. The
  // session's own timers are only on the AIR side (the watcher never sees
  // them), so they add — as the backend's `background_pending` counts them.
  const count =
    Math.max(live.length - schedules.length, conn.backgroundOutstanding) +
    schedules.length
  if (count <= 0) return null
  // #1747：定时任务到点时智能体自己开的那一轮（turn 行）不算别的后台任务：只剩
  // 定时任务和它时仍是定时守候，带 `firing`。watcher 那边还有在跑的（这一轮放到
  // 后台的命令）就不是。
  const turns = live.filter((t) => t.task_type === AUTONOMOUS_TURN_TASK_TYPE)
  if (
    schedules.length > 0 &&
    schedules.length + turns.length === count &&
    conn.backgroundOutstanding <= 0
  ) {
    const kept = turns.length > 0 ? schedules : live
    const names = kept.map((t) => t.name || t.description).filter(Boolean)
    const nextFireAt = statedNextFire(schedules, now)
    return {
      count,
      names,
      schedule:
        turns.length > 0 ? { nextFireAt, firing: true } : { nextFireAt },
    }
  }
  const names = live.map((t) => t.name || t.description).filter(Boolean)
  return { count, names }
}

/** The earliest fire time the rows state that is still ahead (a one-shot's,
 *  or a Grok timer's next one); a Claude cron's rule alone states none — the
 *  server works that out (`BackgroundPendingTask.next_fire_at`). */
function statedNextFire(
  tasks: readonly AsyncTaskRecord[],
  now: number
): number | null {
  let next: number | null = null
  for (const task of tasks) {
    const at = task.summary ? parseRfc3339(task.summary.trim()) : NaN
    if (!Number.isNaN(at) && at > now && (next == null || at < next)) {
      next = at
    }
  }
  return next
}

/** Cowork fork (#529): whether a connection in this window still reports its
 *  background count. A disconnected / errored one does not: its count is the
 *  last thing the agent said before the link went, and once the server clears
 *  the row (its「?」withdrawn, the conversation closed) that stale count would
 *  bring the hourglass back. After a disconnect only the server speaks. The
 *  connection itself stays in the list (reconnect, history). Absent status
 *  (callers that don't track one) counts as live. */
export function reportsBackgroundPending(
  status?: ConnectionStatus | null
): boolean {
  return status !== "disconnected" && status !== "error"
}

function samePending(a: BackgroundPending, b: BackgroundPending): boolean {
  return (
    a.count === b.count &&
    a.state === b.state &&
    (a.reason ?? null) === (b.reason ?? null) &&
    a.names.length === b.names.length &&
    a.names.every((n, i) => n === b.names[i]) &&
    (a.schedule == null) === (b.schedule == null) &&
    a.schedule?.nextFireAt === b.schedule?.nextFireAt &&
    !!a.schedule?.firing === !!b.schedule?.firing
  )
}

/** Re-publishes when the next one-shot schedule stops counting: nothing on
 *  the connection changes then, so no dispatch would (upstream #1185). */
let expiryTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Replace the whole map from the current connections. Several connections can
 * share a session (a viewer window, a re-keyed tab): the one with the most
 * outstanding work wins. A disconnected / errored connection reports nothing
 * ({@link reportsBackgroundPending}). A no-op (same reference) when nothing
 * changed.
 */
export function publishBackgroundPending(
  connections: Iterable<{
    sessionId: string | null
    asyncTasks: AsyncTaskRecord[]
    backgroundOutstanding: number
    status?: ConnectionStatus | null
  }>
): void {
  const list = [...connections]
  const now = Date.now()
  if (expiryTimer != null) {
    clearTimeout(expiryTimer)
    expiryTimer = null
  }
  let nextExpiry = Infinity
  const next = new Map<string, BackgroundPending>()
  for (const conn of list) {
    if (!conn.sessionId) continue
    if (!reportsBackgroundPending(conn.status)) continue
    const pending = backgroundPendingOf(conn, now)
    if (!pending) continue
    for (const t of pendingAsyncTasks(conn.asyncTasks, now)) {
      const end = asyncTaskDeadline(t)
      if (end != null) nextExpiry = Math.min(nextExpiry, end)
    }
    const have = next.get(conn.sessionId)
    if (!have || pending.count > have.count) next.set(conn.sessionId, pending)
  }
  if (nextExpiry !== Infinity) {
    // setTimeout overflows past ~24.8 days; an early wake just re-arms.
    const delay = Math.min(nextExpiry - now, 2 ** 31 - 1)
    expiryTimer = setTimeout(() => publishBackgroundPending(list), delay)
  }
  const prev = useBackgroundPendingStore.getState().bySession
  if (prev.size === next.size) {
    let same = true
    for (const [id, p] of next) {
      const q = prev.get(id)
      if (!q || !samePending(p, q)) {
        same = false
        break
      }
    }
    if (same) return
  }
  useBackgroundPendingStore.setState({ bySession: next })
}

/** What a server entry puts on its row; `null` when it clears the row.
 *  Cowork fork (#386): an entry with `state` goes by it — `uncertain` stays
 *  even at `count: 0`, `idle` clears; one without (an older server) goes by
 *  `count` as before. */
function pendingOfEntry(
  entry: BackgroundPendingEntry
): BackgroundPending | null {
  if (entry.state === "uncertain") {
    return {
      count: entry.count,
      names: (entry.tasks ?? []).map((t) => t.name || t.task_id),
      state: "uncertain",
      reason: entry.reason ?? null,
    }
  }
  if (entry.state === "abandoned") {
    return {
      count: 0,
      names: (entry.tasks ?? []).map((t) => t.name || t.task_id),
      state: "abandoned",
    }
  }
  if (entry.state === "idle" || entry.count <= 0) return null
  const pending: BackgroundPending = {
    count: entry.count,
    names: entry.names ?? [],
  }
  // upstream #1176: every piece still out is a timer the session set for
  // itself. An older server sends no `scheduled`, and reads as before.
  // #1747：定时任务到点时智能体自己开的那一轮（`autonomous_turn`）不算别的后台
  // 任务，带上 `firing`；悬停的任务名里去掉它。
  const tasks = entry.tasks ?? []
  const turns = tasks.filter((t) => t.autonomous_turn)
  if (
    tasks.length === entry.count &&
    tasks.some((t) => t.scheduled) &&
    tasks.every((t) => t.scheduled || t.autonomous_turn)
  ) {
    let next: number | null = null
    for (const task of tasks) {
      const at = task.next_fire_at ? parseRfc3339(task.next_fire_at) : NaN
      if (!Number.isNaN(at) && (next == null || at < next)) next = at
    }
    pending.schedule =
      turns.length > 0
        ? { nextFireAt: next, firing: true }
        : { nextFireAt: next }
    if (turns.length > 0) {
      const turnNames = new Set(turns.map((t) => t.name))
      pending.names = pending.names.filter((n) => !turnNames.has(n))
    }
  }
  return pending
}

/** Cowork fork: replace the server source from a full listing
 *  (`acp_list_background_pending`), on load and after a reconnect. */
export function replaceServerBackgroundPending(
  entries: Iterable<BackgroundPendingEntry>
): void {
  const next = new Map<number, BackgroundPending>()
  for (const entry of entries) {
    const pending = pendingOfEntry(entry)
    if (pending) next.set(entry.conversation_id, pending)
  }
  useBackgroundPendingStore.setState({ byConversation: next })
}

/** Cowork fork: apply one `conversation://background` broadcast — the
 *  conversation's whole current state, `count: 0` (or `state: "idle"`)
 *  clearing it. A no-op (same reference) when it changes nothing. */
export function applyServerBackgroundPending(
  entry: BackgroundPendingEntry
): void {
  const prev = useBackgroundPendingStore.getState().byConversation
  const have = prev.get(entry.conversation_id)
  const pending = pendingOfEntry(entry)
  if (!pending) {
    if (!have) return
    const next = new Map(prev)
    next.delete(entry.conversation_id)
    useBackgroundPendingStore.setState({ byConversation: next })
    return
  }
  if (have && samePending(have, pending)) return
  const next = new Map(prev)
  next.set(entry.conversation_id, pending)
  useBackgroundPendingStore.setState({ byConversation: next })
}

/** The live background work of a conversation: its connection's here when one
 *  is attached, else what the server says about conversation `conversationId`
 *  (Cowork fork), else `null`. A server「?」(#386) or abandoned entry (#1043)
 *  wins over this window's connection: the server watches the process, the connection here only
 *  relays what the agent last said. */
export function backgroundPendingFor(
  state: BackgroundPendingState,
  externalId: string | null | undefined,
  conversationId?: number | null
): BackgroundPending | null {
  const server =
    conversationId != null
      ? state.byConversation.get(conversationId)
      : undefined
  // #1043：服务器的 abandoned（回合没跑完就断开）也盖过本窗口的读数——本窗口
  // 留着的是被杀的那个进程最后说的后台任务数，已经没有人在推进它。
  if (server?.state === "uncertain" || server?.state === "abandoned") {
    return server
  }
  const live = externalId ? state.bySession.get(externalId) : undefined
  if (live) return live
  return server ?? null
}

/** Cowork fork (#386): what a row shows for its background work — the
 *  hourglass (`waiting`: the turn ended, work still out) or the「?」
 *  (`uncertain`); at most one is set. A completed / cancelled conversation
 *  never shows a「?」: the user (or the agent) has closed it. A cancelled one
 *  never shows the hourglass either (#1043): its tasks go to the red cross. */
export interface BackgroundMark {
  waiting: BackgroundPending | null
  uncertain: BackgroundPending | null
  /** #817：取消的行上没跑完的后台任务（红叉的悬停写任务名），只在有的时候带。 */
  abandoned?: BackgroundPending
}

const NO_MARK: BackgroundMark = { waiting: null, uncertain: null }

export function backgroundMarkOf(
  status: string,
  pending: BackgroundPending | null
): BackgroundMark {
  if (!pending) return NO_MARK
  if (pending.state === "abandoned") {
    return status === "cancelled"
      ? { waiting: null, uncertain: null, abandoned: pending }
      : NO_MARK
  }
  if (pending.state === "uncertain") {
    // #1043：进程被杀时这一轮可能先以出错收尾、再断开，服务器（老版本）记成「?」。
    // 红叉的行不画「?」，带名字的任务照样交给红叉的悬停写「后台任务没有跑完：…」。
    if (status === "cancelled") {
      return pending.names.length > 0
        ? { waiting: null, uncertain: null, abandoned: pending }
        : NO_MARK
    }
    return status === "completed"
      ? NO_MARK
      : { waiting: null, uncertain: pending }
  }
  // #1747：定时任务到点，transcript watcher 读到智能体自己开的那一轮，会把会话行改成
  // `in_progress`。这一轮是定时任务的，仍按定时守候画（日历、「定时任务执行中」）。
  if (status === "in_progress") {
    return pending.schedule?.firing === true
      ? { waiting: pending, uncertain: null }
      : NO_MARK
  }
  // #1043：取消（红叉）的行不画沙漏、不算进行中：这一轮没跑完，读数是断开前留下的。
  // 有任务名就交给红叉的悬停写「后台任务没有跑完：…」，和服务器的 abandoned 一样。
  if (status === "cancelled") {
    return pending.names.length > 0
      ? { waiting: null, uncertain: null, abandoned: pending }
      : NO_MARK
  }
  return { waiting: pending, uncertain: null }
}

type MarkInput = { id: number; external_id: string | null; status: string }

/** {@link backgroundMarkOf} of a conversation, read from a store snapshot. */
export function backgroundMarkFor(
  state: BackgroundPendingState,
  conv: MarkInput
): BackgroundMark {
  return backgroundMarkOf(
    conv.status,
    backgroundPendingFor(state, conv.external_id, conv.id)
  )
}

/**
 * upstream #1176: when the session's own timers are all that keep a
 * conversation going once its turn is over — "on schedule · next HH:MM"
 * instead of the hourglass — as epoch ms of the next fire, `0` when no time
 * is known, `-1` when it is no such watch (a turn running, other background
 * work out, a「?」). A primitive, so a store selector re-renders only on a
 * change. The time comes from this window's connection when it states one,
 * else from the server, which also works out a cron rule's next match; a time
 * already past says nothing.
 */
export function scheduleWatchKey(
  state: BackgroundPendingState,
  externalId: string | null | undefined,
  conversationId: number | null | undefined,
  running: boolean,
  now: number = Date.now()
): number {
  if (running) return -1
  const pending = backgroundPendingFor(state, externalId, conversationId)
  if (!pending?.schedule || pending.state != null) return -1
  const server =
    conversationId != null
      ? state.byConversation.get(conversationId)?.schedule
      : undefined
  const ahead = (at: number | null | undefined) =>
    at != null && at > now ? at : null
  return ahead(pending.schedule.nextFireAt) ?? ahead(server?.nextFireAt) ?? 0
}

/** #1747：这个定时守候是不是正赶上定时任务到点、智能体在跑它自己开的那一轮
 *  （「定时任务执行中」）。不是定时守候时为 false。 */
export function scheduleWatchFiring(
  state: BackgroundPendingState,
  externalId: string | null | undefined,
  conversationId: number | null | undefined,
  running: boolean
): boolean {
  if (running) return false
  const pending = backgroundPendingFor(state, externalId, conversationId)
  if (!pending?.schedule || pending.state != null) return false
  return pending.schedule.firing === true
}

/** {@link scheduleWatchKey} as a hook: `null` when it is no watch, else the
 *  next fire time, `null` when unknown, and whether a timer is firing now
 *  (#1747). */
export function useScheduleWatch(
  externalId: string | null | undefined,
  conversationId: number | null | undefined,
  running: boolean
): { nextFireAt: Date | null; firing?: boolean } | null {
  const key = useBackgroundPendingStore((s) =>
    scheduleWatchKey(s, externalId, conversationId, running)
  )
  const firing = useBackgroundPendingStore((s) =>
    scheduleWatchFiring(s, externalId, conversationId, running)
  )
  return useMemo(() => {
    if (key < 0) return null
    const nextFireAt = key === 0 ? null : new Date(key)
    return firing ? { nextFireAt, firing: true } : { nextFireAt }
  }, [key, firing])
}

/** Cowork fork (#386): the background work holds the row's unread back —
 *  waiting or「?」, the agent is not done yet. */
export function holdsBackUnread(
  state: BackgroundPendingState,
  conv: MarkInput
): boolean {
  const mark = backgroundMarkFor(state, conv)
  return mark.waiting != null || mark.uncertain != null
}

/** Cowork fork (#386): first in the sidebar's attention order — its turn
 *  runs, or it waits on background work, or the server marked it「?」. The
 *  running counts go by {@link countsAsRunning} instead (#435). */
export function isConversationActive(
  state: BackgroundPendingState,
  conv: MarkInput
): boolean {
  return conv.status === "in_progress" || holdsBackUnread(state, conv)
}

/** Cowork fork (#435): counts in「N sessions running」(the bell, folder and
 *  group badges) — its turn runs, or it waits on background work. A「?」is
 *  left out: no live process moves it. #2355：只剩定时任务的守候（「定时守候中」）
 *  也不算：没有东西在跑，只是等下一次触发；它照旧排在前面、不冒未读。 */
export function countsAsRunning(
  state: BackgroundPendingState,
  conv: MarkInput
): boolean {
  const waiting = backgroundMarkFor(state, conv).waiting
  // #1747：定时任务正在跑的那一轮，会话行虽是 `in_progress`，也不算。
  if (waiting?.schedule != null) return false
  if (conv.status === "in_progress") return true
  return waiting != null
}

/** The live background work of the session behind `externalId` — or, with no
 *  connection to it here, of conversation `conversationId` — or `null`. */
export function useBackgroundPending(
  externalId: string | null | undefined,
  conversationId?: number | null
): BackgroundPending | null {
  return useBackgroundPendingStore(
    useShallow((s) => backgroundPendingFor(s, externalId, conversationId))
  )
}

/**
 * Cowork fork: keep the server source current — subscribe to
 * `conversation://background`, then read the full listing, and read it again
 * after a WebSocket reconnect (the broadcaster drops what fires while nobody
 * is listening). The read waits for the subscription, as
 * `useConversationTagsSync` does, so a change can't fall between the two.
 * Mount once per window — the workspace layout does.
 */
export function useBackgroundPendingSync(): void {
  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined

    const seed = () => {
      Promise.resolve()
        .then(() => acpListBackgroundPending())
        .then((entries) => {
          if (!disposed) replaceServerBackgroundPending(entries)
        })
        .catch(() => {
          // An older server has no such command: rows fall back to what this
          // client's own connections know.
        })
    }

    void (async () => {
      try {
        const dispose = await subscribe<BackgroundPendingEntry>(
          BACKGROUND_PENDING_EVENT,
          (entry) => applyServerBackgroundPending(entry)
        )
        if (disposed) {
          dispose()
          return
        }
        unlisten = dispose
      } catch (err) {
        // Not live, but still worth a read: a reconnect re-reads again.
        console.error("[BackgroundPending] subscribe failed:", err)
      }
      if (!disposed) seed()
    })()

    const offReconnect = onTransportReconnect(seed)

    return () => {
      disposed = true
      unlisten?.()
      offReconnect?.()
    }
  }, [])
}

/** The bridge component for layouts: mounts {@link useBackgroundPendingSync}. */
export function BackgroundPendingSync(): null {
  useBackgroundPendingSync()
  return null
}
