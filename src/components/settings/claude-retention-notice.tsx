"use client"

import { useEffect, useState } from "react"
import { Loader2 } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import {
  toLocalizedErrorMessage,
  type AppErrorTranslator,
} from "@/lib/app-error"
import {
  getClaudeRetention,
  keepClaudeHistoryForever,
  type ClaudeRetentionStatus,
} from "@/lib/claude-retention-api"

/**
 * Shown at the foot of the Backup panel while Claude Code keeps its
 * transcripts for less than a year (`cleanupPeriodDays`, 30 when unset).
 * Claude's setting changes only when the user presses the button, and only
 * in the `settings.json` files listed under it.
 */
export function ClaudeRetentionNotice() {
  const t = useTranslations("BackupSettings.claudeRetention")
  const tRoot = useTranslations()
  const [status, setStatus] = useState<ClaudeRetentionStatus | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let cancelled = false
    Promise.resolve()
      .then(getClaudeRetention)
      .then((next) => {
        if (!cancelled) setStatus(next)
      })
      // A failed read only hides the notice; the panel works without it.
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  if (!status?.warn) return null

  const handleKeepForever = async () => {
    setSaving(true)
    try {
      setStatus(await keepClaudeHistoryForever())
      toast.success(t("keepForeverSuccess"))
    } catch (err) {
      const detail = toLocalizedErrorMessage(
        err,
        tRoot as unknown as AppErrorTranslator
      )
      toast.error(t("keepForeverFailed", { detail }))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-2 border-t pt-4">
      <Label className="text-xs font-medium">{t("title")}</Label>
      <p className="text-2xs text-muted-foreground leading-5">
        {status.effectiveDays === 0
          ? t("warningZero")
          : t("warning", { days: status.effectiveDays })}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={saving}
          onClick={() => void handleKeepForever()}
        >
          {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {t("keepForever")}
        </Button>
        <span className="text-2xs text-muted-foreground">
          {t("keepForeverHint")}
        </span>
      </div>
      {status.settingsFiles?.length ? (
        <p className="text-2xs text-muted-foreground break-all">
          {t("settingsFiles", { files: status.settingsFiles.join(", ") })}
        </p>
      ) : null}
    </div>
  )
}
