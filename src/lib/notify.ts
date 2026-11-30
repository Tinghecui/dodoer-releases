/**
 * An agent session's warning or error: shown once, and kept.
 *
 * The toast is the notification — it takes the user's attention and leaves on
 * its own. The status-bar alert list is its record, so a toast that left before
 * it was read can be read again there. A notified message is never also drawn
 * as a strip under the composer: that dock is kept for what is still in
 * progress (a retry, a reconnect), which updates in place and clears itself.
 *
 * `key` names the MESSAGE, not the call. Telling the same thing again — a
 * notice the agent repeats, the typed account of a failure codeg already
 * reported — updates the toast on screen and replaces the list entry instead
 * of stacking copies.
 *
 * Info-level messages are toast-only: the list is for things that went wrong
 * or need attention ("Alerts"), and an FYI has nothing to come back to.
 */

import { toast } from "sonner"

import {
  recordAlert,
  resolveAlert,
  type AlertAction,
} from "@/contexts/alert-context"

export type NotifyLevel = "error" | "warning" | "info"

export interface NotifyAction {
  label: string
  onClick: () => void
  /** Toast only: the button acts on the moment (re-send the prompt that just
   *  failed), and in the list it would outlive the moment it acts on. */
  toastOnly?: boolean
}

export interface NotifyInput {
  level: NotifyLevel
  /** The message's identity — see the module doc. */
  key: string
  title: string
  /** Supporting prose: the toast's second line and the entry's detail. */
  description?: string | null
  /** Machine output (an agent's stderr tail): list entry only, behind its
   *  disclosure — a toast is a glance, not a log viewer. */
  evidence?: string | null
  /** The toast's primary and secondary buttons, in order. A toast holds two:
   *  when more are given, the toast-only ones take its slots first, since
   *  every other action is kept in the list anyway. */
  actions?: NotifyAction[]
  /** Update the list entry without raising the toast again — for a follow-up
   *  that adds nothing worth interrupting for (the evidence behind a failure
   *  that is already on screen). */
  bellOnly?: boolean
}

/** Upstream text can be a multi-line error body; keep its line breaks, but
 *  only as many lines as a toast can hold. */
const DESCRIPTION_CLASS = "line-clamp-6 whitespace-pre-line break-words"
/** Cowork（#1393）：标题也限行数。认不出的报错原样当标题时可能是几十行日志，
 *  不限的话弹窗比屏幕还高，关闭按钮跑到屏幕外。 */
const TITLE_CLASS = "line-clamp-3 break-words"

/** Cowork（#1604）：key → 屏幕上那条弹窗现在用的 id。收掉（dismiss）以后，
 *  sonner 会在下一帧把旧弹窗标成删除、播退场动画；这期间同 id 再弹一次，
 *  只会合并进那条正在被删的弹窗，跟着一起消失（点「重试」后立刻又连接失败
 *  就是这样，弹窗没了，像是成功了）。所以收过的 key 下次换一个新 id 弹，
 *  告警列表照旧按 key 记。 */
const toastIds = new Map<string, string>()
/** 当前那条弹窗已经被收掉、下次要换新 id 的 key。 */
const takenBack = new Set<string>()
let toastSeq = 0

function toastIdFor(key: string): string {
  if (takenBack.delete(key)) {
    toastSeq += 1
    const id = `${key}#${toastSeq}`
    toastIds.set(key, id)
    return id
  }
  return toastIds.get(key) ?? key
}

function dismissToast(key: string): void {
  const id = toastIds.get(key) ?? key
  toast.dismiss(id)
  // Cowork（#1933）：sonner 收弹窗走 requestAnimationFrame，加弹窗走
  // setTimeout，谁先到弹窗列表没有保证。刚弹出、还没进列表的那条，收的
  // 动作先到就落空，它随后加进来一直留着；下次同 key 换新 id 再弹，屏幕上
  // 就叠成两条。定时器先进先出，这里再收一次，一定排在那条弹窗自己加进
  // 列表之后。这个 id 收过以后不会再用（下次换新 id），多收一次不碍事。
  setTimeout(() => toast.dismiss(id), 0)
  takenBack.add(key)
}

export function notify(input: NotifyInput): void {
  const description = input.description?.trim() || undefined
  const evidence = input.evidence?.trim() || undefined
  const actions = input.actions ?? []

  if (!input.bellOnly) {
    const show =
      input.level === "error"
        ? toast.error
        : input.level === "warning"
          ? toast.warning
          : toast.info
    const [primary, secondary] =
      actions.length <= 2
        ? actions
        : [
            ...actions.filter((action) => action.toastOnly),
            ...actions.filter((action) => !action.toastOnly),
          ]
    // Every field is set, present or not: raising a toast whose key is still
    // on screen UPDATES it, and sonner merges the update into the old props —
    // an omitted button or line would survive from the previous message.
    show(input.title, {
      id: toastIdFor(input.key),
      description,
      classNames: {
        title: TITLE_CLASS,
        ...(description ? { description: DESCRIPTION_CLASS } : {}),
      },
      action: primary
        ? { label: primary.label, onClick: primary.onClick }
        : undefined,
      cancel: secondary
        ? { label: secondary.label, onClick: secondary.onClick }
        : undefined,
    })
  }

  if (input.level === "info") return
  const alertActions: AlertAction[] = actions
    .filter((action) => !action.toastOnly)
    .map((action) => ({ label: action.label, run: action.onClick }))
  recordAlert({
    key: input.key,
    level: input.level,
    message: input.title,
    ...(description ? { detail: description } : {}),
    ...(evidence ? { evidence } : {}),
    ...(alertActions.length > 0 ? { actions: alertActions } : {}),
  })
}

/** Take a notification's toast off the screen (its list entry stays) — for a
 *  toast that stopped being true: the failure it reports is over, or its
 *  buttons would act on a moment that has passed. */
export function dismissNotification(key: string): void {
  dismissToast(key)
}

/** The thing a notification reported is over (a failed connect retired, its
 *  block lifted): take the toast off the screen and its entry out of the
 *  alert list, so the list only counts what is still wrong. */
export function resolveNotification(key: string): void {
  dismissToast(key)
  resolveAlert(key)
}
