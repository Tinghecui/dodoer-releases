"use client"

/**
 * Display names for the desktop-alert event catalogue (`NOTIFY_EVENT_IDS`), as
 * the taskbar / Dock section lists it. The same names as the rows of the table
 * above it on 「设置 → 通知」, so one trigger reads identically in both.
 */

import { useCallback } from "react"
import { useTranslations } from "next-intl"

import type { NotifyEventId } from "@/lib/desktop-notification-prefs"

// Literal keys, because next-intl only resolves literal keys.
const EVENT_LABELS = {
  turn_complete: "eventDone",
  permission_request: "eventPermission",
  question_request: "eventQuestion",
  error: "eventError",
  background_task: "eventBackgroundTask",
  work_task: "eventWorkTask",
} as const satisfies Record<NotifyEventId, string>

/** The localized name of a desktop-alert event. */
export function useNotifyEventLabel(): (eventId: NotifyEventId) => string {
  const t = useTranslations("NotificationSettings")
  return useCallback((eventId) => t(EVENT_LABELS[eventId]), [t])
}
