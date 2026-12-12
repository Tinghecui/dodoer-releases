/**
 * upstream #1176: a conversation kept alive only by timers it set for itself
 * (Claude Code `CronCreate` / `ScheduleWakeup`, Grok scheduled tasks,
 * Antigravity `schedule`; see `session_schedules.rs`). Its turn is over and
 * nothing runs until a timer fires, so the sidebar and the activity row say
 * "on schedule · next HH:MM" instead of "waiting on background work".
 *
 * Whether a conversation is such a watch, and when it fires next, is read
 * from the background-pending store (`useScheduleWatch`); this file only
 * words the time.
 */

export interface ScheduleWatch {
  /** The earliest next fire among the timers, null when none is known. */
  nextFireAt: Date | null
  /** #1747：定时任务正到点、智能体在跑它自己开的那一轮（「定时任务执行中」）。 */
  firing?: boolean
}

/** "14:05" today, with the date in front on any other day. */
export function formatNextFire(
  at: Date,
  locale: string,
  now: Date = new Date()
): string {
  const sameDay = at.toDateString() === now.toDateString()
  return at.toLocaleString(locale, {
    ...(sameDay ? {} : { month: "numeric", day: "numeric" }),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
}
