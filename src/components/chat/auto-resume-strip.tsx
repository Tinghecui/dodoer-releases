"use client"

/**
 * The dock's auto-continue countdown (#1192): the turn ended on a temporary
 * service failure, and the backend sends a "continue" in this conversation
 * when the wait is over — "Service temporarily unavailable, continuing
 * automatically in 30 s (attempt 2)" with a "Cancel auto-continue" button.
 *
 * Progress, not news: it counts down in place and leaves by itself when the
 * message goes out, the user sends one of their own or cancels (see
 * `lib/auto-resume`).
 */

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { RotateCw } from "lucide-react"

import { ComposerDockStrip } from "@/components/chat/composer-dock-strip"
import { Button } from "@/components/ui/button"
import {
  cancelAutoResume,
  useAutoResumeWait,
  type AutoResumeWait,
} from "@/lib/auto-resume"

export function AutoResumeStrip({
  connectionId,
}: {
  connectionId: string | null | undefined
}) {
  const wait = useAutoResumeWait(connectionId)
  if (!connectionId || !wait) return null
  return <Countdown connectionId={connectionId} wait={wait} />
}

function Countdown({
  connectionId,
  wait,
}: {
  connectionId: string
  wait: AutoResumeWait
}) {
  const t = useTranslations("Folder.chat.autoResume")
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (wait.dueAtMs <= Date.now()) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [wait.dueAtMs])

  const seconds = Math.ceil((wait.dueAtMs - now) / 1000)
  const title =
    seconds > 0
      ? t("countdown", { seconds, attempt: wait.attempt })
      : t("sending", { attempt: wait.attempt })
  const hint = wait.failureTitle
    ? t("hint", {
        failure: wait.failureTitle,
        attempt: wait.attempt,
        max: wait.maxAttempts,
      })
    : undefined

  return (
    <ComposerDockStrip
      role="status"
      tone="warning"
      icon={RotateCw}
      title={title}
      hint={hint}
      meta={
        <Button
          size="sm"
          variant="ghost"
          className="h-6 shrink-0 px-2 text-xs text-amber-700 hover:bg-amber-500/20 hover:text-amber-800 dark:text-amber-300 dark:hover:text-amber-200"
          onClick={() => {
            void cancelAutoResume(connectionId)
          }}
        >
          {t("cancel")}
        </Button>
      }
    />
  )
}
