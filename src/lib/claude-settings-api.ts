// Claude Code's settings as the page edits them: one row per environment
// variable with the value in effect, and the one settings file sessions read
// (`~/.claudr/settings.json` while ccr is on). See `commands/claude_settings.rs`.

import { getTransport } from "@/lib/transport"

/** What a server with these two endpoints reports (`serverHasFeature`). */
export const CLAUDE_SETTINGS_FEATURE = "claude_settings"

/** Where a variable's value in effect comes from. */
export type ClaudeEnvSource = "workbench" | "config_file" | "provider"

export interface ClaudeEnvRow {
  name: string
  /** The value a session gets. */
  value: string
  source: ClaudeEnvSource
  /** The stored value `value` hides, when it is another one. */
  hidden: string | null
  /** CoTeam writes this one; it is changed with the AI account. */
  managed: boolean
  /** Left behind by an account that is no longer in use. */
  leftover: boolean
  /** Not a name a variable can have: no session starts with it. */
  badName: boolean
}

/** What a value has to be, in a few words. */
export interface ClaudeExpected {
  kind:
    | "string"
    | "nonEmpty"
    | "textWithoutNul"
    | "variableName"
    | "number"
    | "integer"
    | "boolean"
    | "list"
    | "object"
    /** One word; `detail` is the word. */
    | "word"
  /** `"plan"`, `≥ 1`. */
  detail: string | null
}

/** Set in `~/.claude/settings.json`, and not what a ccr session gets. */
export interface ClaudeUnusedSetting {
  /** `language`, `permissions.deny`, `env.HTTPS_PROXY`. */
  path: string
  value: unknown
  /** Why it cannot be brought over: Claude Code does not accept the value. */
  problem: {
    /** Where in the value, `network.allowedDomains[0]`; empty for all of it. */
    at: string
    /** Any of these would do; empty when the server cannot tell. */
    expected: ClaudeExpected[]
  } | null
}

export interface ClaudeSettingsView {
  /** Sessions go through ccr. */
  relay: boolean
  /** The settings file sessions read, and the only one the page edits. */
  configFile: string | null
  /** Why that file cannot be shown or changed. */
  configFileProblem: string | null
  /** Its content without `env`. */
  configJson: string | null
  env: ClaudeEnvRow[]
  officialFile: string | null
  unused: ClaudeUnusedSetting[]
}

export type ClaudeEnvChange =
  | { action: "set"; name: string; value: string }
  | { action: "remove"; name: string }
  /** Put the stored value in place of the file's that hides it. */
  | { action: "useStored"; name: string }
  /** Keep what an earlier account left. */
  | { action: "keep"; name: string }

export interface ClaudeSettingsSave {
  /** The file the page showed; the save is refused when it is another one now. */
  configFile: string | null
  env?: ClaudeEnvChange[]
  /** Merged into the settings file; `null` removes a key. */
  configJson?: string
  /** `ClaudeUnusedSetting.path`s to bring over. */
  take?: string[]
  /** The ones not to list again. */
  dismiss?: string[]
  /** The agent's switch; alone, it needs no `configFile`. */
  enabled?: boolean
  /** The model provider to bind; `null` unbinds it. */
  modelProviderId?: number | null
}

export interface ClaudeSettingsSaved {
  view: ClaudeSettingsView
  /** Running sessions that still use the settings from before. */
  staleSessions: number
}

export function getClaudeSettings(): Promise<ClaudeSettingsView> {
  return getTransport().call<ClaudeSettingsView>("claude_settings_view")
}

export function saveClaudeSettings(
  save: ClaudeSettingsSave
): Promise<ClaudeSettingsSaved> {
  return getTransport().call<ClaudeSettingsSaved>("claude_settings_save", {
    save,
  })
}
