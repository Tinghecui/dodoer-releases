/**
 * AIR async-task projection helpers.
 *
 * The wire (`async_task` events / the snapshot's `async_tasks` table) carries
 * PARTIAL deltas keyed by task id — see `AsyncTaskDelta` in `lib/types`. These
 * helpers implement the client half, shared by the connections reducer (live
 * events + snapshot hydrate) so it matches the backend's
 * `SessionState::apply_event`:
 *
 * - only a `spawned` delta may CREATE a row. A delta naming an unknown task
 *   means its announcement — the one frame carrying name, type and stop
 *   affordance — was missed, and a placeholder row is worse than none.
 * - every other field is optional and ABSENT MEANS UNCHANGED. A progress tick
 *   carries only what moved, so treating absence as "clear it" would blank a
 *   task's name on its first update.
 *
 * Rows are RETAINED after they settle rather than dropped on the terminal
 * state, because the adapter keeps revising a finished task: it attaches a late
 * `outputFilePath`, and corrects a best-effort `stopped` (inferred from its
 * liveness level) into the real `completed`/`failed` when the authoritative
 * edge arrives. An evicted row would be re-created by its own correction — and
 * since `spawned` is what carries identity, it would come back nameless.
 * Presentation decides what to SHOW (see `liveAsyncTasks`); this table decides
 * what is true. Kept dependency-free for unit testing without the context
 * harness.
 */

import type { AsyncTaskDelta, AsyncTaskRecord } from "@/lib/types"

/** States the adapter never revises away from. */
const TERMINAL_STATES = new Set(["completed", "failed", "stopped"])

export function isAsyncTaskTerminal(task: AsyncTaskRecord): boolean {
  return TERMINAL_STATES.has(task.state)
}

/** Build the row a `spawned` delta creates. The defaults exist because the
 *  wire fields are individually optional, not because a half-announced task is
 *  expected. */
function recordFromDelta(delta: AsyncTaskDelta): AsyncTaskRecord {
  return {
    task_id: delta.task_id,
    name: delta.name ?? "Background task",
    task_type: delta.task_type ?? "task",
    description: delta.description ?? "",
    show_in_transcript: delta.show_in_transcript ?? true,
    can_stop: delta.can_stop ?? false,
    state: delta.state ?? "running",
    summary: delta.summary ?? null,
    last_tool_name: delta.last_tool_name ?? null,
    usage: delta.usage ?? null,
    output_file_path: delta.output_file_path ?? null,
    tool_call_id: delta.tool_call_id ?? null,
    phase: delta.phase ?? null,
    current_agent: delta.current_agent ?? null,
  }
}

/** Apply a delta's PRESENT fields onto a stored row, returning a new object. */
function applyDelta(
  stored: AsyncTaskRecord,
  delta: AsyncTaskDelta
): AsyncTaskRecord {
  const next = { ...stored }
  if (delta.name != null) next.name = delta.name
  if (delta.task_type != null) next.task_type = delta.task_type
  if (delta.description != null) next.description = delta.description
  if (delta.show_in_transcript != null)
    next.show_in_transcript = delta.show_in_transcript
  if (delta.can_stop != null) next.can_stop = delta.can_stop
  if (delta.state != null) next.state = delta.state
  if (delta.summary != null) next.summary = delta.summary
  if (delta.last_tool_name != null) next.last_tool_name = delta.last_tool_name
  if (delta.usage != null) next.usage = delta.usage
  if (delta.output_file_path != null)
    next.output_file_path = delta.output_file_path
  if (delta.tool_call_id != null) next.tool_call_id = delta.tool_call_id
  if (delta.phase != null) next.phase = delta.phase
  if (delta.current_agent != null) next.current_agent = delta.current_agent
  return next
}

/**
 * Merge one live delta into the current table. Returns the SAME array
 * reference when nothing changed, so reducer consumers can cheaply detect
 * no-ops.
 */
export function upsertAsyncTask(
  current: AsyncTaskRecord[],
  delta: AsyncTaskDelta
): AsyncTaskRecord[] {
  if (!delta?.task_id) return current
  const index = current.findIndex((t) => t.task_id === delta.task_id)
  if (index < 0) {
    if (!delta.spawned) return current
    return [...current, recordFromDelta(delta)]
  }
  const next = [...current]
  next[index] = applyDelta(current[index], delta)
  return next
}

/**
 * Seed from a snapshot's merged table (hydrate). Whole rows, not deltas — the
 * backend already merged them — so this REPLACES by id rather than patching,
 * and appends ids the client hasn't seen.
 *
 * ONLY for a snapshot newer than everything this client has applied. The rows
 * carry no revision, so "replace by id" is only sound while the snapshot is
 * known to be the fresher of the two; for a snapshot the client has already
 * overtaken use [`adoptUnknownAsyncTasks`].
 *
 * Returns the same array reference when nothing changed.
 */
export function mergeAsyncTasks(
  current: AsyncTaskRecord[],
  incoming: AsyncTaskRecord[] | null | undefined
): AsyncTaskRecord[] {
  if (!incoming || incoming.length === 0) return current
  let next: AsyncTaskRecord[] | null = null
  for (const record of incoming) {
    if (!record?.task_id) continue
    const target = next ?? current
    const index = target.findIndex((t) => t.task_id === record.task_id)
    if (index >= 0) {
      next ??= [...current]
      next[index] = record
    } else {
      next ??= [...current]
      next.push(record)
    }
  }
  return next ?? current
}

/**
 * Fold a STALE snapshot in without letting it overwrite anything.
 *
 * A snapshot whose `eventSeq` the client has already passed was generated
 * BEFORE deltas this client applied, so its rows can be older — replacing by id
 * would walk a task the client already saw finish back to `running`, and the
 * live terminal event is not replayed to correct it (its seq is already below
 * the applied watermark). Rows are unversioned, so there is no per-row way to
 * tell which of the two is newer.
 *
 * Adding is still safe and still worth doing: a client that attached mid-episode
 * never saw the announcement of work already running, and the snapshot is its
 * only way to learn about it. So take the ids we don't have and leave the ones
 * we do alone — the "can only add, never clobber" rule the failure-record merge
 * gets from its revision counter, enforced structurally here instead.
 *
 * Returns the same array reference when nothing changed.
 */
export function adoptUnknownAsyncTasks(
  current: AsyncTaskRecord[],
  incoming: AsyncTaskRecord[] | null | undefined
): AsyncTaskRecord[] {
  if (!incoming || incoming.length === 0) return current
  let next: AsyncTaskRecord[] | null = null
  for (const record of incoming) {
    if (!record?.task_id) continue
    const target = next ?? current
    if (target.some((t) => t.task_id === record.task_id)) continue
    next ??= [...current]
    next.push(record)
  }
  return next ?? current
}

/**
 * The task type of a turn the agent started on its own, with no prompt open —
 * Claude Code's answer to a finished background task's notification, or a
 * scheduled wakeup. claude-agent-acp 0.97.0 publishes each one as an async
 * task (`autonomous-turn-<uuid>`, named "Claude is working", stoppable, no
 * tool call) because ACP v1 has no other sign that the agent works again after
 * the prompt's `end_turn`. It ends `completed`/`failed` with the turn, or when
 * a prompt is folded into it; stopping it interrupts the turn.
 */
export const AUTONOMOUS_TURN_TASK_TYPE = "turn"

/** What started an autonomous turn, read from its task's `description`. */
export type AutonomousTurnCause =
  /** The adapter could not tell. */
  | { kind: "unknown" }
  /** A `ScheduleWakeup` (dynamic `/loop`) wakeup; `at` is the time it was set
   *  for, when the adapter says. */
  | { kind: "scheduledWakeup"; at: Date | null }
  /** Another scheduled task, such as a cron job. */
  | { kind: "scheduledTask" }
  /** Claude Code's own words, e.g. the summary of the task notification that
   *  started the turn ("Background command "…" completed (exit code 0)"). */
  | { kind: "text"; text: string }

/** claude-agent-acp 0.97.0's fixed descriptions (`autonomousTurnStarted` and
 *  `scheduledFireCause`). Matched whole, so a reworded one is shown as
 *  Claude Code's own text rather than misread. */
const AUTONOMOUS_TURN_NO_CAUSE = "Claude Code started a turn without a prompt."
const SCHEDULED_WAKEUP = "A scheduled wakeup fired."
const SCHEDULED_WAKEUP_AT = /^A scheduled wakeup fired \(set for (.+)\)\.$/
const SCHEDULED_TASK = "A scheduled task fired."

export function autonomousTurnCause(description: string): AutonomousTurnCause {
  const text = description.trim()
  if (!text || text === AUTONOMOUS_TURN_NO_CAUSE) return { kind: "unknown" }
  if (text === SCHEDULED_WAKEUP) return { kind: "scheduledWakeup", at: null }
  if (text === SCHEDULED_TASK) return { kind: "scheduledTask" }
  const wakeup = SCHEDULED_WAKEUP_AT.exec(text)
  if (wakeup) {
    const at = new Date(wakeup[1])
    return {
      kind: "scheduledWakeup",
      at: Number.isNaN(at.getTime()) ? null : at,
    }
  }
  return { kind: "text", text }
}

/**
 * What the strip renders: tasks still running or paused.
 *
 * Settled tasks drop off immediately. They are not lost — a task that owned a
 * tool call is still drawn in the transcript, and the agent narrates the
 * outcome — and a permanent list of finished background jobs docked under the
 * composer would grow without bound across a long session. This mirrors AIR's
 * own panel, which a stopped task "leaves at once".
 */
export function liveAsyncTasks(tasks: AsyncTaskRecord[]): AsyncTaskRecord[] {
  return tasks.filter((t) => !isAsyncTaskTerminal(t))
}

/**
 * Cowork 加的（#1065）：连接断开时用。任务跑在智能体进程下面，进程没了它们也
 * 没了，不会再有终态的 delta：还没结束的标成 `stopped`，已经结束的保持原样。
 * 没有要改的返回同一个数组。
 */
export function stopLiveAsyncTasks(
  tasks: AsyncTaskRecord[]
): AsyncTaskRecord[] {
  if (tasks.every(isAsyncTaskTerminal)) return tasks
  return tasks.map((t) =>
    isAsyncTaskTerminal(t) ? t : { ...t, state: "stopped" }
  )
}

/** A schedule the session set for itself (Claude Code `CronCreate` /
 *  `ScheduleWakeup`, Grok scheduled tasks, Antigravity `schedule`), recorded
 *  by the backend's `acp/session_schedules.rs` (upstream #1176). */
export const SCHEDULE_TASK_TYPE = "schedule"

/** How long past a one-shot schedule's fire time it still counts as pending:
 *  the backend's `ONE_SHOT_GRACE_MINUTES` (`acp/session_schedules.rs`). */
const ONE_SHOT_GRACE_MS = 5 * 60_000

/** When a schedule row stops counting as pending, in epoch ms: a one-shot (no
 *  recurring rule in `phase`, its fire time in `summary`) at its fire time
 *  plus the grace. `null` for anything else. Mirrors the backend's
 *  `session_schedules::deadline`. */
export function asyncTaskDeadline(task: AsyncTaskRecord): number | null {
  if (task.task_type !== SCHEDULE_TASK_TYPE || task.phase) return null
  const at = task.summary ? parseRfc3339(task.summary.trim()) : NaN
  return Number.isNaN(at) ? null : at + ONE_SHOT_GRACE_MS
}

/** A full RFC 3339 timestamp (date, time and offset), as chrono's
 *  `parse_from_rfc3339` reads it. */
const RFC3339 =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(\.\d+)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/

/** Epoch ms of an RFC 3339 timestamp, `NaN` for anything else: the backend
 *  keeps a schedule whose time it cannot parse, so a looser `Date.parse`
 *  (which reads a zone-less time as local, and rolls 2026-02-30 over into
 *  March) must not drop it here. Each field is checked against the calendar
 *  as chrono checks it; a leap second (:60) ends where the next minute
 *  starts. */
export function parseRfc3339(text: string): number {
  const m = RFC3339.exec(text)
  if (!m) return NaN
  const [year, month, day, hour, minute, second, offHour, offMinute] = [
    m[1],
    m[2],
    m[3],
    m[4],
    m[5],
    m[6],
    m[9] ?? "0",
    m[10] ?? "0",
  ].map(Number)
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const monthDays = [
    31,
    leapYear ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ]
  if (month < 1 || month > 12 || day < 1 || day > monthDays[month - 1]) {
    return NaN
  }
  if (hour > 23 || minute > 59 || second > 60) return NaN
  if (offHour > 23 || offMinute > 59) return NaN
  // Through `setUTCFullYear`: `Date.UTC` reads years 0–99 as 1900–1999.
  const at = new Date(0)
  at.setUTCFullYear(year, month - 1, day)
  at.setUTCHours(hour, minute, second, Math.floor(Number(m[7] ?? 0) * 1000))
  const offset = (m[8] === "-" ? -1 : 1) * (offHour * 60 + offMinute) * 60_000
  return at.getTime() - offset
}

/** The rows that still keep the agent from being done — the backend's
 *  `session_schedules::is_pending`: unsettled, and not a one-shot schedule
 *  whose time has passed (it stays `scheduled` after firing). */
export function pendingAsyncTasks(
  tasks: AsyncTaskRecord[],
  now: number
): AsyncTaskRecord[] {
  return liveAsyncTasks(tasks).filter((t) => {
    const end = asyncTaskDeadline(t)
    return end == null || now < end
  })
}
