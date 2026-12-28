// What the Claude Code settings card has changed and not saved yet, kept apart
// from the view it was read as: saving sends the changes, nothing else, and a
// view that is read again keeps them.

import type {
  ClaudeEnvChange,
  ClaudeEnvRow,
  ClaudeSettingsSave,
  ClaudeSettingsView,
} from "@/lib/claude-settings-api"

/** What the portal shows in place of a secret (`REDACTED` in `cowork.rs`). */
export const MASKED_SECRET = "********"

/** `SECRET_NEEDLES` in `cowork.rs`. */
export const SECRET_NEEDLES = [
  "key",
  "token",
  "secret",
  "password",
  "passwd",
  "auth",
  "credential",
]

/** `SECRET_LAST_WORDS` in `cowork.rs`. */
export const SECRET_LAST_WORDS = [
  "pat",
  "pass",
  "pwd",
  "passphrase",
  "jwt",
  "cookie",
  "cookies",
  "header",
  "headers",
]

/** Whether the last word of a name is one a secret ends in: `GITHUB_PAT`,
 *  `DB_PASS`, `ANTHROPIC_CUSTOM_HEADERS`. `PWD` by itself is a directory.
 *  `ends_in_secret_word` in `cowork.rs`. */
function endsInSecretWord(name: string): boolean {
  const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean)
  const last = (words[words.length - 1] ?? "").toLowerCase()
  return (
    SECRET_LAST_WORDS.includes(last) && (last !== "pwd" || words.length > 1)
  )
}

/** A number whose name only sounds like a secret: a cap on tokens, a
 *  lifetime. `API_TOKENS` is a list of them. `is_plain_number` in `cowork.rs`. */
const isPlainNumber = (lower: string) =>
  lower.endsWith("_ttl_ms") ||
  (lower.endsWith("_tokens") && lower.split("_").includes("max"))

export function isSecretEnvName(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    (SECRET_NEEDLES.some((needle) => lower.includes(needle)) ||
      endsInSecretWord(name)) &&
    !isPlainNumber(lower)
  )
}

export type ClaudeAuthMode =
  | "official_subscription"
  | "custom"
  | "model_provider"

/** A row being added; one without a name yet is not saved. */
export interface ClaudeAddedRow {
  id: number
  name: string
  value: string
}

/** The settings file's text as edited, and what it was edited from. */
export interface ClaudeConfigDraft {
  file: string | null
  base: string
  text: string
  /** The keys that were changed elsewhere as well, `permissions.allow`. */
  clashes: readonly string[]
}

export interface ClaudeDraft {
  env: ReadonlyMap<string, ClaudeEnvChange>
  added: readonly ClaudeAddedRow[]
  config: ClaudeConfigDraft | null
  /** Picked and not saved; `null` while the page follows the settings. */
  authMode: ClaudeAuthMode | null
  providerId: number | null
  /** The extra `/model` rows. */
  picker: string[] | null
}

export const EMPTY_CLAUDE_DRAFT: ClaudeDraft = {
  env: new Map(),
  added: [],
  config: null,
  authMode: null,
  providerId: null,
  picker: null,
}

const rowOf = (view: ClaudeSettingsView, name: string) =>
  view.env.find((row) => row.name === name)

/** Whether the server refuses a change to `name`, and all that is sent with it:
 *  `is_managed` in `commands/claude_settings.rs`. `managedNames` are those of
 *  the account in use and of every one before it, so a name may have no row.
 *  With ccr on, what only an earlier account wrote is the user's again. */
export function isManaged(
  view: ClaudeSettingsView,
  managedNames: readonly string[],
  name: string
): boolean {
  return (
    !!rowOf(view, name)?.managed || (!view.relay && managedNames.includes(name))
  )
}

/** The value a session gets once the draft is saved; `undefined`: not set. */
export function draftedValue(
  view: ClaudeSettingsView,
  draft: ClaudeDraft,
  name: string
): string | undefined {
  const change = draft.env.get(name)
  const row = rowOf(view, name)
  switch (change?.action) {
    case "set":
      return change.value
    case "remove":
      return undefined
    case "useStored":
      return row?.hidden ?? row?.value
    default:
      return row?.value
  }
}

/** The draft with `change` made, or with none for `name` when that is how it
 *  already is. */
export function withEnvChange(
  view: ClaudeSettingsView,
  draft: ClaudeDraft,
  change: ClaudeEnvChange
): ClaudeDraft {
  const env = new Map(draft.env)
  const row = rowOf(view, change.name)
  const already =
    change.action === "set"
      ? row?.value === change.value
      : change.action === "remove" && !row
  if (already) env.delete(change.name)
  else env.set(change.name, change)
  return { ...draft, env }
}

/** The draft without its changes to `names`. */
export function withoutEnvChanges(
  draft: ClaudeDraft,
  names: Iterable<string>
): ClaudeDraft {
  const env = new Map(draft.env)
  for (const name of names) env.delete(name)
  return env.size === draft.env.size ? draft : { ...draft, env }
}

// ─── The settings file's text ───────────────────────────────────────────

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json =>
  !!value && typeof value === "object" && !Array.isArray(value)
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const own = (doc: Json, key: string): unknown =>
  Object.prototype.hasOwnProperty.call(doc, key) ? doc[key] : undefined

/** `text` as an object; empty is `{}`. Throws the parser's error, or `null`
 *  for JSON that is not an object. */
function parseConfig(text: string): Json {
  if (!text.trim()) return {}
  const parsed: unknown = JSON.parse(text)
  if (!isObject(parsed)) throw null
  return parsed
}

/** Why `text` cannot be saved: the parser's message, `""` for JSON that is not
 *  an object, `null` when it can. */
export function configTextProblem(text: string): string | null {
  try {
    parseConfig(text)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : ""
  }
}

/** The merge patch from `before` to `after`: what changed, `null` for a key
 *  that is gone. */
function mergePatch(before: Json, after: Json): Json {
  const patch: [string, unknown][] = []
  for (const key of Object.keys(before)) {
    if (own(after, key) === undefined) patch.push([key, null])
  }
  for (const [key, value] of Object.entries(after)) {
    const was = own(before, key)
    if (same(was, value)) continue
    patch.push([
      key,
      isObject(was) && isObject(value) ? mergePatch(was, value) : value,
    ])
  }
  return Object.fromEntries(patch)
}

/** `mine` (edited from `base`) on top of `theirs` (what `base` became). What
 *  was taken out there does not come back with an edit next to it. `clashes`
 *  gets the keys that were changed on both sides. */
function mergeEdits(
  base: unknown,
  mine: unknown,
  theirs: unknown,
  clashes: string[],
  path: readonly string[] = []
): unknown {
  if (same(mine, base)) return theirs
  if (same(theirs, base) || same(theirs, mine)) return mine
  // Taken out there whole: as if all that was in it had been taken out.
  const gone = theirs === undefined
  if (isObject(mine) && (isObject(theirs) || (gone && isObject(base)))) {
    const from = isObject(base) ? base : {}
    const now = isObject(theirs) ? theirs : {}
    const keys = new Set([...Object.keys(now), ...Object.keys(mine)])
    const merged = [...keys]
      .map((key) => [
        key,
        mergeEdits(own(from, key), own(mine, key), own(now, key), clashes, [
          ...path,
          key,
        ]),
      ])
      .filter(([, value]) => value !== undefined)
    return gone && merged.length === 0 ? undefined : Object.fromEntries(merged)
  }
  clashes.push(path.join("."))
  if (Array.isArray(mine) && (Array.isArray(theirs) || (gone && base))) {
    const from: unknown[] = Array.isArray(base) ? base : []
    const now: unknown[] = Array.isArray(theirs) ? theirs : []
    const has = (list: unknown[], item: unknown) =>
      list.some((one) => same(one, item))
    const merged = [
      ...mine.filter((item) => !has(from, item) || has(now, item)),
      ...now.filter((item) => !has(from, item) && !has(mine, item)),
    ]
    return gone && merged.length === 0 ? undefined : merged
  }
  return mine
}

/** The edited text after the file changed under it. Text that does not parse
 *  stays, with what it was edited from: only its changes are saved anyway. */
function rebased(config: ClaudeConfigDraft, now: string): ClaudeConfigDraft {
  if (config.base === now) return config
  try {
    const theirs = parseConfig(now)
    const clashes: string[] = []
    const merged = mergeEdits(
      parseConfig(config.base),
      parseConfig(config.text),
      theirs,
      clashes
    )
    return {
      ...config,
      base: now,
      text: JSON.stringify(merged, null, 2),
      clashes: same(merged, theirs)
        ? []
        : [...new Set([...config.clashes, ...clashes])],
    }
  } catch {
    return config
  }
}

/** Whether the text says something else than the file it was edited from. */
export function textEdited(config: ClaudeConfigDraft | null): boolean {
  if (!config) return false
  try {
    const patch = mergePatch(parseConfig(config.base), parseConfig(config.text))
    return Object.keys(patch).length > 0
  } catch {
    return config.text !== config.base
  }
}

/** Nothing in it, however deep: `{}`, `{ "Stop": [] }`. */
const isEmpty = (value: unknown): boolean =>
  value == null ||
  (typeof value === "object" && Object.values(value).every(isEmpty))

/** What saving the text takes away whole: everything in the file, or a part
 *  that is long to write again. `null` for nothing of the kind; throws like
 *  `draftedSave`. */
export function draftedLoss({
  config,
}: ClaudeDraft): { file: boolean; keys: string[] } | null {
  if (!config) return null
  const before = parseConfig(config.base)
  const after = parseConfig(config.text)
  const keys = ["hooks", "statusLine"].filter(
    (key) => !isEmpty(own(before, key)) && isEmpty(own(after, key))
  )
  const file =
    Object.keys(before).length > 0 && Object.values(after).every(isEmpty)
  return file || keys.length > 0 ? { file, keys } : null
}

// ─── A view read again ──────────────────────────────────────────────────

/** The draft over a newer view: changes that no longer say anything are gone.
 *  Text stays as it is while the file cannot be read. `lostText` when it was of
 *  a file that is not in use any more. */
export function rebaseDraft(
  draft: ClaudeDraft,
  view: ClaudeSettingsView,
  managedNames: readonly string[] = []
): { draft: ClaudeDraft; lostText: boolean } {
  const env = new Map(draft.env)
  for (const [name, change] of env) {
    const row = rowOf(view, name)
    const moot =
      isManaged(view, managedNames, name) ||
      (change.action === "set" && row?.value === change.value) ||
      (change.action === "remove" && !row) ||
      (change.action === "useStored" && row?.hidden == null)
    if (moot) env.delete(name)
  }
  const { config } = draft
  const other = config != null && config.file !== view.configFile
  return {
    draft: {
      ...draft,
      env,
      config:
        config == null || other
          ? null
          : view.configJson == null
            ? config
            : rebased(config, view.configJson),
    },
    lostText: other && config.text !== config.base,
  }
}

// ─── What a save sends ──────────────────────────────────────────────────

const withoutEnv = (doc: Json): Json =>
  Object.fromEntries(Object.entries(doc).filter(([key]) => key !== "env"))

/** An `env` pasted into the text, as rows. */
function envOfConfig(env: unknown): ClaudeEnvChange[] {
  if (!isObject(env)) return []
  return Object.entries(env)
    .filter(([, value]) => value != null && typeof value !== "object")
    .map(([name, value]) => ({ action: "set", name, value: String(value) }))
}

/** What saving `draft` sends, or `null` when that is nothing. Throws when the
 *  text cannot be saved (`configTextProblem`); it is left out while the file
 *  cannot be read. */
export function draftedSave(
  view: ClaudeSettingsView,
  draft: ClaudeDraft
): ClaudeSettingsSave | null {
  const changes = new Map(draft.env)
  for (const { name, value } of draft.added) {
    const key = name.trim()
    if (key) changes.set(key, { action: "set", name: key, value })
  }
  let patch: Json = {}
  if (draft.config && view.configJson != null) {
    const after = parseConfig(draft.config.text)
    for (const change of envOfConfig(own(after, "env"))) {
      changes.set(change.name, change)
    }
    const before = parseConfig(draft.config.base)
    patch = mergePatch(withoutEnv(before), withoutEnv(after))
  }
  const env = [...changes.values()].filter(
    (change) =>
      change.action !== "set" ||
      rowOf(view, change.name)?.value !== change.value
  )
  const configChanged = Object.keys(patch).length > 0
  if (env.length === 0 && !configChanged) return null
  return {
    configFile: view.configFile,
    ...(env.length > 0 ? { env } : {}),
    ...(configChanged ? { configJson: JSON.stringify(patch) } : {}),
  }
}

/** `NAME=value` lines as rows; `null` when `text` is something else. */
export function parseEnvLines(
  text: string
): { name: string; value: string }[] | null {
  const rows: { name: string; value: string }[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, "")
    if (!line || line.startsWith("#")) continue
    const at = line.indexOf("=")
    if (at <= 0) return null
    rows.push({ name: line.slice(0, at).trim(), value: line.slice(at + 1) })
  }
  return rows.length > 0 ? rows : null
}

/** The rows the variable table lists: not CoTeam's, not an earlier account's,
 *  not the ones the page has a field of its own for. */
export function tableRows(
  view: ClaudeSettingsView,
  elsewhere: ReadonlySet<string>
): ClaudeEnvRow[] {
  return view.env.filter(
    (row) => !row.managed && !row.leftover && !elsewhere.has(row.name)
  )
}

/** `/home/me/.claudr/settings.json` as `~/.claudr/settings.json`: the official
 *  file is always the one in the home directory. */
export function shortPath(view: ClaudeSettingsView, path: string): string {
  const home = view.officialFile?.replace(
    /[\\/]\.claude[\\/]settings\.json$/,
    ""
  )
  return home && home !== view.officialFile && path.startsWith(home)
    ? `~${path.slice(home.length)}`
    : path
}
