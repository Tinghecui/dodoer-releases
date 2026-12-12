"use client"

import {
  CalendarClock,
  CircleHelp,
  CirclePause,
  Hourglass,
  ListTodo,
  Loader2,
  MessageCircleQuestionMark,
  ShieldAlert,
  Trash2,
  XCircle,
  type LucideIcon,
} from "lucide-react"
import { useLocale, useTranslations } from "next-intl"
import type { AwaitingUserKind } from "@/stores/awaiting-user-store"
import type { BackgroundUncertainReason } from "@/lib/types"
import { formatNextFire, type ScheduleWatch } from "@/lib/schedule-watch"
import { cn } from "@/lib/utils"
import { UNREAD_LABEL_KEYS } from "./sidebar-unread-badge"

/** The mark and wording per thing the agent waits on the user for — the same
 *  icons the prompts themselves carry in the conversation. */
const AWAITING: Record<
  AwaitingUserKind,
  {
    icon: LucideIcon
    label:
      | "statusAwaitingQuestionBadge"
      | "statusAwaitingPermissionBadge"
      | "statusAwaitingPlanBadge"
  }
> = {
  question: {
    icon: MessageCircleQuestionMark,
    label: "statusAwaitingQuestionBadge",
  },
  permission: { icon: ShieldAlert, label: "statusAwaitingPermissionBadge" },
  plan: { icon: ListTodo, label: "statusAwaitingPlanBadge" },
}

/** Cowork fork (#386): the sentence per reason a row is a「?」. */
const UNCERTAIN_REASON: Record<
  BackgroundUncertainReason,
  | "statusUncertainAgentExited"
  | "statusUncertainBackgroundExited"
  | "statusUncertainSilent"
  | "statusUncertainServerRestarted"
> = {
  agent_exited: "statusUncertainAgentExited",
  background_process_exited: "statusUncertainBackgroundExited",
  silent_without_children: "statusUncertainSilent",
  server_restarted: "statusUncertainServerRestarted",
}

/**
 * The trailing badge of a conversation row: a filled mark while the agent is
 * parked on the user (a question to answer, a permission or a plan to
 * approve) — its turn is still running then, but it is the user's move — an
 * outline question mark when the server sees no live process moving it any
 * more (Cowork fork, #386), a spinner while it runs, an
 * hourglass while its turn has ended but background work it launched (a
 * background shell, a monitor) is still out — the agent will wake up again —
 * a calendar and the next time while only timers it set for itself keep it
 * going (upstream #1176), a red cross when the turn did not finish, otherwise
 * its relative time
 * ("5m", "2d"). Shared by the sidebar rows and the mind map's conversation
 * nodes, so both read alike.
 *
 * `cancelled` covers more than a user's Stop: a turn the agent refused or
 * could not run (not signed in, rejected) is stored as cancelled too, so the
 * cross says "this turn did not finish" rather than "cancelled". Such a row
 * is unread as well; the unread dot then rides on the cross (`unread`) —
 * the caller drops its own dot, whose wording ("finished") would contradict
 * the cross (#102).
 */
export function ConversationActivityBadge({
  awaiting,
  uncertain,
  running,
  waiting,
  scheduled,
  cancelled,
  interrupted = false,
  unread = false,
  taskCanceled = false,
  taskDeleted = false,
  abandonedTasks,
  undelivered = false,
  timeLabel,
  timeClassName,
}: {
  /** What the agent waits on the user for (see `useAwaitingUser`); outranks
   *  `running`, which stays true the whole time it waits. */
  awaiting?: AwaitingUserKind | null
  /** Cowork fork (#386): the server says it claims to run or wait on
   *  background work, but no live process is moving it. Outranks `running`
   *  and `waiting`; only `awaiting` outranks it. */
  uncertain?: {
    reason?: BackgroundUncertainReason | null
    names: string[]
  } | null
  running: boolean
  /** Outstanding background work after the turn ended (see
   *  `useBackgroundPending`); ignored while `running`. */
  waiting?: { count: number; names: string[] } | null
  /** upstream #1176: `waiting` on nothing but the session's own timers (see
   *  `useScheduleWatch`): drawn instead of the hourglass, with the next fire
   *  time. */
  scheduled?: ScheduleWatch | null
  cancelled: boolean
  /** 这次取消是程序停机、崩溃打断的（`isInterruptedTurn`，#369）：只和
   *  `cancelled` 一起用，画暂停圈不画红叉；排在 awaiting / running / waiting
   *  后面。 */
  interrupted?: boolean
  /** Unread, shown on the cancelled cross only (see above); the other marks
   *  leave unread to the caller. */
  unread?: boolean
  /** The conversation is a canceled work task's session (#178): its unread
   *  cross says "cancelled, not viewed yet" — the turn did not merely fail
   *  to finish, the user canceled it. */
  taskCanceled?: boolean
  /** #2179：会话的任务已经删掉了：红叉不算未读时悬停写「任务已删除」；
   *  #2357：跑完的会话在时间旁边加灰色小标记，悬停写同样的话。 */
  taskDeleted?: boolean
  /** #817：这一轮没跑完时跟着没了的后台任务名，只写进红叉的悬停（多一行）。 */
  abandonedTasks?: string[]
  /** #2045：这一轮没跑完是因为最后一条消息没发出去、还留在排队区：红叉的
   *  悬停多一行说明（只和 `cancelled` 一起用）。 */
  undelivered?: boolean
  timeLabel?: string
  /** The time label's weight and colour (the sidebar emphasises the
   *  selected row's). */
  timeClassName?: string
}) {
  const t = useTranslations("Folder.sidebar")
  const locale = useLocale()
  if (awaiting) {
    const { icon: Icon, label } = AWAITING[awaiting]
    const title = t(label)
    return (
      <span
        className="relative inline-flex shrink-0 items-center justify-center"
        title={title}
        data-awaiting-user={awaiting}
      >
        {/* Filled, unlike the outline spinner and hourglass it replaces, so
            "needs you" reads apart from "working" at a glance; black on the
            running dot's yellow holds its contrast in both themes. */}
        <span
          className="inline-flex h-[1.125rem] w-[1.125rem] animate-pulse items-center justify-center rounded-full bg-[var(--st-run-dot)] text-black"
          aria-hidden
        >
          <Icon className="h-3 w-3" strokeWidth={2.25} />
        </span>
        <span className="sr-only">{title}</span>
      </span>
    )
  }
  if (uncertain) {
    // An outline mark, apart from the filled "needs you" question above.
    const reasonKey = uncertain.reason
      ? UNCERTAIN_REASON[uncertain.reason]
      : undefined
    const title = [
      t("statusUncertainBadge"),
      reasonKey ? t(reasonKey) : null,
      uncertain.names.length > 0
        ? t("statusBackgroundTasks", { names: uncertain.names.join(", ") })
        : null,
    ]
      .filter((line): line is string => line != null)
      .join("\n")
    return (
      <span
        className="relative inline-flex shrink-0 items-center justify-center"
        title={title}
        data-background-uncertain={uncertain.reason ?? ""}
      >
        <CircleHelp
          className="h-3.5 w-3.5 text-[var(--st-unread)]"
          aria-hidden
        />
        <span className="sr-only">{title}</span>
      </span>
    )
  }
  if (running) {
    return (
      <span
        className="relative inline-flex shrink-0 items-center justify-center"
        title={t("statusRunningBadge")}
      >
        {/* The turn is on a span, not the icon: an SVG element's transform
            animates on the main thread, laying the page out every frame for
            as long as the conversation runs. */}
        <span className="inline-flex animate-spin" aria-hidden>
          <Loader2 className="h-3.5 w-3.5 text-[var(--st-run)]" />
        </span>
        <span className="sr-only">{t("statusRunningBadge")}</span>
      </span>
    )
  }
  if (waiting && scheduled) {
    const time = scheduled.nextFireAt
      ? formatNextFire(scheduled.nextFireAt, locale)
      : null
    // #1747：定时任务正到点、智能体在跑那一轮：同一个日历图标加脉动，写「定时任务执行中」。
    const firing = scheduled.firing === true
    const label = firing
      ? time
        ? t("statusScheduledFiringNext", { time })
        : t("statusScheduledFiring")
      : time
        ? t("statusScheduledNext", { time })
        : t("statusScheduledBadge")
    const title =
      waiting.names.length > 0 ? `${label}\n${waiting.names.join(", ")}` : label
    return (
      <span
        className="relative inline-flex shrink-0 items-center justify-center gap-0.5"
        title={title}
        data-schedule-watch=""
        data-schedule-firing={firing ? "" : undefined}
      >
        <span
          className={firing ? "inline-flex animate-pulse" : "inline-flex"}
          aria-hidden
        >
          <CalendarClock className="h-3.5 w-3.5 text-[var(--st-run)]" />
        </span>
        {time ? (
          <span
            className="tabular-nums text-[0.71875rem] text-muted-foreground/70"
            aria-hidden
          >
            {time}
          </span>
        ) : null}
        <span className="sr-only">{title}</span>
      </span>
    )
  }
  if (waiting) {
    const label = t("statusBackgroundBadge", { count: waiting.count })
    const title =
      waiting.names.length > 0 ? `${label}: ${waiting.names.join(", ")}` : label
    return (
      <span
        className="relative inline-flex shrink-0 items-center justify-center"
        title={title}
        data-background-pending=""
      >
        <span className="inline-flex animate-pulse" aria-hidden>
          <Hourglass className="h-3.5 w-3.5 text-[var(--st-run)]" />
        </span>
        <span className="sr-only">{title}</span>
      </span>
    )
  }
  if (cancelled && interrupted) {
    // 程序停了、这一轮没跑完（#369）：暂停圈代替红叉，未读点照红叉的贴法。
    const title = t("statusInterruptedBadge")
    return (
      <span
        className="relative inline-flex shrink-0 items-center justify-center"
        title={title}
        data-turn-interrupted=""
        data-unread={unread ? "" : undefined}
      >
        <CirclePause
          className="h-3.5 w-3.5 text-[var(--st-unread)]"
          aria-hidden
        />
        {unread && (
          <span
            aria-hidden
            className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-[var(--st-unread)] ring-1 ring-sidebar"
          />
        )}
        <span className="sr-only">{title}</span>
      </span>
    )
  }
  if (cancelled) {
    const title = [
      t(
        unread
          ? UNREAD_LABEL_KEYS[taskCanceled ? "canceled" : "unfinished"]
          : taskDeleted
            ? "statusTaskDeletedBadge"
            : "statusCancelledBadge"
      ),
      abandonedTasks && abandonedTasks.length > 0
        ? t("statusAbandonedBackgroundTasks", {
            names: abandonedTasks.join(", "),
          })
        : null,
      undelivered ? t("statusUndeliveredMessage") : null,
    ]
      .filter((line): line is string => line != null)
      .join("\n")
    return (
      <span
        className="relative inline-flex shrink-0 items-center justify-center"
        title={title}
        data-turn-unfinished=""
        data-unread={unread ? "" : undefined}
      >
        <XCircle className="h-3.5 w-3.5 text-destructive" aria-hidden />
        {unread && (
          // The unread dot, shrunk onto the cross's top-right corner; the
          // sidebar's ring colour cuts it out of the cross beneath.
          <span
            aria-hidden
            className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-[var(--st-unread)] ring-1 ring-sidebar"
          />
        )}
        <span className="sr-only">{title}</span>
      </span>
    )
  }
  // #2357：跑完的会话任务删掉了：时间旁边加一个灰色小垃圾桶，悬停写「任务已删除」；
  // 没有时间时也画这个标记。
  const deletedMark = taskDeleted ? (
    <span
      className="relative inline-flex shrink-0 items-center justify-center text-muted-foreground/70"
      title={t("statusTaskDeletedBadge")}
      data-task-deleted=""
    >
      <Trash2 className="size-3" aria-hidden />
      <span className="sr-only">{t("statusTaskDeletedBadge")}</span>
    </span>
  ) : null
  if (!timeLabel) return deletedMark
  const time = (
    <span
      className={cn(
        "relative shrink-0 tabular-nums text-[0.71875rem]",
        timeClassName ?? "font-normal text-muted-foreground/70"
      )}
    >
      {timeLabel}
    </span>
  )
  if (!deletedMark) return time
  return (
    <span className="relative inline-flex shrink-0 items-center gap-1">
      {time}
      {deletedMark}
    </span>
  )
}
