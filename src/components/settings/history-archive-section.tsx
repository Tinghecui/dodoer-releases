"use client"

import { useRef, useState } from "react"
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
  exportHistoryDesktop,
  exportHistoryWeb,
  importHistoryDesktop,
  importHistoryWeb,
  type HistoryImportSummary,
} from "@/lib/history-archive-api"

/**
 * "Export all history" / "Import history" at the foot of the Backup panel.
 * Moves the app's own history archive, not a backup: import never replaces
 * anything and adds only the conversations this machine does not have yet.
 */
export function HistoryArchiveSection({
  desktop,
  disabled,
}: {
  desktop: boolean
  disabled: boolean
}) {
  const t = useTranslations("BackupSettings.history")
  const tRoot = useTranslations()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [running, setRunning] = useState<"export" | "import" | null>(null)

  const fail = (err: unknown, key: "exportFailed" | "importFailed") => {
    const detail = toLocalizedErrorMessage(
      err,
      tRoot as unknown as AppErrorTranslator
    )
    toast.error(t(key, { detail }))
  }

  const reportImport = (summary: HistoryImportSummary) => {
    toast.success(
      t("importSuccess", {
        imported: summary.imported,
        skipped: summary.skipped,
      })
    )
    if (summary.invalid > 0) {
      toast.warning(t("importInvalid", { count: summary.invalid }))
    }
  }

  const handleExport = async () => {
    setRunning("export")
    try {
      const summary = desktop
        ? await exportHistoryDesktop()
        : await exportHistoryWeb()
      if (summary) {
        toast.success(t("exportSuccess", { count: summary.conversations }))
      }
    } catch (err) {
      fail(err, "exportFailed")
    } finally {
      setRunning(null)
    }
  }

  const handleImportDesktop = async () => {
    setRunning("import")
    try {
      const summary = await importHistoryDesktop()
      if (summary) reportImport(summary)
    } catch (err) {
      fail(err, "importFailed")
    } finally {
      setRunning(null)
    }
  }

  const handleImportFile = async (file: File) => {
    setRunning("import")
    try {
      reportImport(await importHistoryWeb(file))
    } catch (err) {
      fail(err, "importFailed")
    } finally {
      setRunning(null)
    }
  }

  const busy = disabled || running !== null

  return (
    <div className="space-y-2 border-t pt-4">
      <Label className="text-xs font-medium">{t("title")}</Label>
      <p className="text-2xs text-muted-foreground leading-5">
        {t("description")}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void handleExport()}
        >
          {running === "export" && (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          )}
          {t("exportButton")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => {
            if (desktop) void handleImportDesktop()
            else fileInputRef.current?.click()
          }}
        >
          {running === "import" && (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          )}
          {t("importButton")}
        </Button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".zip"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = ""
            if (file) void handleImportFile(file)
          }}
        />
      </div>
    </div>
  )
}
