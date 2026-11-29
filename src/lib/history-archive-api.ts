// Export / import of the local history archive (`docs/history-format.md`):
// every conversation kept here, as one ZIP that another machine imports.
// Import only adds conversations that are not there yet.

import { uploadBackupWeb } from "@/lib/api"
import { localFileStamp } from "@/lib/file-stamp"
import { getTransport } from "@/lib/transport"

export interface HistoryExportSummary {
  conversations: number
  files: number
  bytes: number
}

export interface HistoryImportSummary {
  imported: number
  skipped: number
  invalid: number
}

// Large archives can take far longer than the default web call timeout.
const HISTORY_LONG_CALL_TIMEOUT_MS = 60 * 60_000

/** Desktop: native save dialog, then write the ZIP there. `null` = cancelled. */
export async function exportHistoryDesktop(): Promise<HistoryExportSummary | null> {
  const { save } = await import("@tauri-apps/plugin-dialog")
  const destPath = await save({
    defaultPath: `coteam-history-${localFileStamp()}.zip`,
    filters: [{ name: "CoTeam history", extensions: ["zip"] }],
  })
  if (!destPath) return null
  return getTransport().call<HistoryExportSummary>(
    "history_export",
    { destPath },
    { timeoutMs: HISTORY_LONG_CALL_TIMEOUT_MS }
  )
}

/** Desktop: pick an exported ZIP and import it. `null` = cancelled. */
export async function importHistoryDesktop(): Promise<HistoryImportSummary | null> {
  const { open } = await import("@tauri-apps/plugin-dialog")
  const srcPath = await open({
    multiple: false,
    filters: [{ name: "CoTeam history", extensions: ["zip"] }],
  })
  if (typeof srcPath !== "string") return null
  return getTransport().call<HistoryImportSummary>(
    "history_import_file",
    { srcPath },
    { timeoutMs: HISTORY_LONG_CALL_TIMEOUT_MS }
  )
}

/** Web: build on the server, then download through the backup ticket route. */
export async function exportHistoryWeb(): Promise<HistoryExportSummary> {
  const ticket = await getTransport().call<{
    url: string
    filename: string
    summary: HistoryExportSummary
  }>("history_export_ticket", {}, { timeoutMs: HISTORY_LONG_CALL_TIMEOUT_MS })
  const a = document.createElement("a")
  a.href = `${window.location.origin}${ticket.url}`
  a.download = ticket.filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  return ticket.summary
}

/** Web: upload once through the backup upload route, then import it. */
export async function importHistoryWeb(
  file: File
): Promise<HistoryImportSummary> {
  const uploadId = await uploadBackupWeb(file)
  return getTransport().call<HistoryImportSummary>(
    "history_import",
    { uploadId },
    { timeoutMs: HISTORY_LONG_CALL_TIMEOUT_MS }
  )
}
