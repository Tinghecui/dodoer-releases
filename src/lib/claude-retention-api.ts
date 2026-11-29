// How long Claude Code keeps its transcripts (`cleanupPeriodDays`), for the
// notice at the foot of the Backup panel. Only `keepClaudeHistoryForever`
// changes anything, and only when the user presses the button.

import { getTransport } from "@/lib/transport"

export interface ClaudeRetentionStatus {
  /** A Claude config folder with transcripts exists: Claude Code is used here. */
  claudePresent: boolean
  /** `cleanupPeriodDays` as set; `null` when unset (Claude uses 30). */
  configuredDays: number | null
  /** Days Claude keeps a transcript. */
  effectiveDays: number
  /** Show the notice. */
  warn: boolean
  /**
   * The `settings.json` files "keep forever" would change (`~` = home).
   * Missing from a server that predates the list.
   */
  settingsFiles?: string[]
}

export function getClaudeRetention(): Promise<ClaudeRetentionStatus> {
  return getTransport().call<ClaudeRetentionStatus>("claude_retention_status")
}

export function keepClaudeHistoryForever(): Promise<ClaudeRetentionStatus> {
  return getTransport().call<ClaudeRetentionStatus>(
    "claude_retention_keep_forever"
  )
}
