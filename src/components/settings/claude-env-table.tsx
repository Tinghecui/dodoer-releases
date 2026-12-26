"use client"

// Claude Code's environment variables as one row per name: the value a
// session gets, wherever it is set (`commands/claude_settings.rs`).

import { useRef, useState, type ReactNode } from "react"
import { Plus } from "lucide-react"
import { useTranslations } from "next-intl"

import { SettingCard } from "@/components/shared/setting-card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type {
  ClaudeEnvChange,
  ClaudeEnvRow,
  ClaudeSettingsView,
} from "@/lib/claude-settings-api"
import {
  draftedValue,
  isSecretEnvName,
  MASKED_SECRET,
  parseEnvLines,
  tableRows,
  withEnvChange,
  withoutEnvChanges,
  type ClaudeAddedRow,
  type ClaudeDraft,
} from "@/lib/claude-settings-draft"
import { useCachedCoworkInfo } from "@/lib/cowork/info"
import { cn } from "@/lib/utils"

/** The model variables and what the page calls them. */
export const CLAUDE_MODEL_FIELDS = [
  { name: "ANTHROPIC_MODEL", label: "mainModel" },
  { name: "ANTHROPIC_REASONING_MODEL", label: "reasoningModel" },
  { name: "ANTHROPIC_DEFAULT_HAIKU_MODEL", label: "haikuDefaultModel" },
  { name: "ANTHROPIC_DEFAULT_SONNET_MODEL", label: "sonnetDefaultModel" },
  { name: "ANTHROPIC_DEFAULT_OPUS_MODEL", label: "opusDefaultModel" },
  { name: "ANTHROPIC_DEFAULT_FABLE_MODEL", label: "fableDefaultModel" },
  { name: "ANTHROPIC_CUSTOM_MODEL_OPTION", label: "customModelOption" },
  {
    name: "ANTHROPIC_CUSTOM_MODEL_OPTION_NAME",
    label: "customModelOptionName",
  },
  {
    name: "ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION",
    label: "customModelOptionDescription",
  },
] as const

const DOTS = "••••••••"

/** A value as it may be shown: dots for a secret. */
export function shownEnvValue(name: string, value: string): string {
  return value && isSecretEnvName(name) ? DOTS : value
}

/** What the page calls a variable, or `null` for one it has no name for. */
export function useClaudeEnvLabel(): (name: string) => string | null {
  const t = useTranslations("AcpAgentSettings")
  return (name) => {
    const field = CLAUDE_MODEL_FIELDS.find((field) => field.name === name)
    return field ? t(`claude.${field.label}`) : null
  }
}

/** An input for a variable's value. A secret is typed blind, and one the
 *  server keeps to itself starts empty: typing replaces it. */
export function EnvValueInput({
  name,
  value,
  onChange,
  reveal = false,
  ...props
}: {
  name: string
  value: string
  onChange: (value: string) => void
  reveal?: boolean
} & Omit<React.ComponentProps<typeof Input>, "value" | "onChange" | "name">) {
  const secret = isSecretEnvName(name)
  const masked = value === MASKED_SECRET
  return (
    <Input
      {...props}
      type={secret && !reveal ? "password" : "text"}
      dir="ltr"
      autoComplete="off"
      spellCheck={false}
      value={masked ? "" : value}
      placeholder={masked ? DOTS : props.placeholder}
      onChange={(event) => onChange(event.target.value)}
    />
  )
}

function RowLayout({
  name,
  value,
  actions,
  children,
  testId,
}: {
  name: ReactNode
  value: ReactNode
  actions: ReactNode
  children?: ReactNode
  testId?: string
}) {
  return (
    <div className="px-3 py-2 text-xs" data-testid={testId}>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 sm:grid-cols-[40%_minmax(0,1fr)_auto]">
        <div className="col-start-1 row-start-1 min-w-0 break-all">{name}</div>
        <div className="col-span-2 col-start-1 row-start-2 flex min-w-0 items-center gap-2 sm:col-span-1 sm:col-start-2 sm:row-start-1">
          {value}
        </div>
        <div className="col-start-2 row-start-1 flex justify-end sm:col-start-3">
          {actions}
        </div>
      </div>
      {children}
    </div>
  )
}

function RowAction({
  name,
  children,
  onClick,
}: {
  /** The variable it acts on, for a screen reader. */
  name: string
  children: string
  onClick: () => void
}) {
  return (
    <Button
      type="button"
      size="xs"
      variant="link"
      className="px-1.5"
      aria-label={name ? `${children} ${name}` : children}
      onClick={onClick}
    >
      {children}
    </Button>
  )
}

/** Whether a value is dots the page could show: not behind the portal, whose
 *  server keeps the secrets to itself. */
function useRevealable(name: string, value: string): boolean {
  const portal = useCachedCoworkInfo()?.portal === true
  return (
    !portal && isSecretEnvName(name) && value !== "" && value !== MASKED_SECRET
  )
}

function RevealAction({
  name,
  revealed,
  onChange,
}: {
  name: string
  revealed: boolean
  onChange: (revealed: boolean) => void
}) {
  const t = useTranslations("AcpAgentSettings.claudeSettings")
  return (
    <RowAction name={name} onClick={() => onChange(!revealed)}>
      {t(revealed ? "hide" : "show")}
    </RowAction>
  )
}

/** The value of a row being added. */
function AddedValue({
  row,
  onChange,
}: {
  row: ClaudeAddedRow
  onChange: (value: string) => void
}) {
  const t = useTranslations("AcpAgentSettings.claudeSettings")
  const [revealed, setRevealed] = useState(false)
  const secret = useRevealable(row.name, row.value)
  return (
    <>
      <EnvValueInput
        name={row.name}
        value={row.value}
        reveal={secret && revealed}
        className="h-8 font-mono text-xs md:text-xs"
        placeholder="value"
        aria-label={t("value")}
        onChange={onChange}
      />
      {secret && (
        <RevealAction
          name={row.name}
          revealed={revealed}
          onChange={setRevealed}
        />
      )}
    </>
  )
}

function EnvRow({
  row,
  label,
  value,
  change,
  onChange,
}: {
  row: ClaudeEnvRow
  label: string | null
  /** As drafted; `undefined` once removed. */
  value: string | undefined
  change: ClaudeEnvChange | undefined
  /** `null` takes the change back. */
  onChange: (change: ClaudeEnvChange | null) => void
}) {
  const t = useTranslations("AcpAgentSettings.claudeSettings")
  const [editing, setEditing] = useState(false)
  const [revealed, setRevealed] = useState(false)
  const { name } = row
  // An empty one is what is typed in its place.
  const secret = useRevealable(name, row.value || (value ?? ""))
  const reveal = secret && revealed
  const shown = (value: string) => (reveal ? value : shownEnvValue(name, value))
  const removed = value === undefined
  const leave = () => setEditing(false)
  return (
    <RowLayout
      testId={`claude-env-${name}`}
      name={
        <span
          className={cn(removed && "text-muted-foreground line-through")}
          title={name}
        >
          {label ? (
            <>
              {label}
              <span className="block font-mono text-2xs text-muted-foreground">
                <bdi dir="ltr">{name}</bdi>
              </span>
            </>
          ) : (
            <bdi dir="ltr" className="font-mono">
              {name}
            </bdi>
          )}
        </span>
      }
      value={
        <>
          {editing && !removed ? (
            <EnvValueInput
              name={name}
              value={value}
              reveal={reveal}
              autoFocus
              className="h-8 font-mono text-xs md:text-xs"
              aria-label={t("valueOf", { name })}
              onChange={(next) =>
                onChange({ action: "set", name, value: next })
              }
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return
                if (event.key === "Enter") leave()
                if (event.key === "Escape") {
                  event.stopPropagation()
                  onChange(null)
                  leave()
                }
              }}
            />
          ) : (
            <>
              <span
                dir="ltr"
                className={cn(
                  "line-clamp-3 min-w-0 font-mono break-all",
                  removed && "text-muted-foreground line-through"
                )}
              >
                {shown(value ?? row.value)}
              </span>
              {row.source === "config_file" && !change && (
                <Badge variant="secondary" className="ms-auto">
                  {t("fromFile")}
                </Badge>
              )}
            </>
          )}
          {secret && (
            <RevealAction
              name={name}
              revealed={revealed}
              onChange={setRevealed}
            />
          )}
        </>
      }
      actions={
        <>
          {change && (
            <RowAction
              name={name}
              onClick={() => {
                onChange(null)
                leave()
              }}
            >
              {t("undo")}
            </RowAction>
          )}
          {!removed && !editing && !row.badName && (
            <RowAction name={name} onClick={() => setEditing(true)}>
              {t("edit")}
            </RowAction>
          )}
          {!removed && (
            <RowAction
              name={name}
              onClick={() => {
                onChange({ action: "remove", name })
                leave()
              }}
            >
              {t("remove")}
            </RowAction>
          )}
        </>
      }
    >
      {row.badName && !removed && (
        <p className="ps-3 text-destructive">{t("unusableName")}</p>
      )}
      {row.hidden != null && !change && (
        <div className="flex flex-wrap items-center ps-3 text-muted-foreground">
          <span className="min-w-0 break-all">
            {t("storedUnused", { value: shown(row.hidden) })}
          </span>
          <RowAction
            name={name}
            onClick={() => onChange({ action: "useStored", name })}
          >
            {t("useStored")}
          </RowAction>
        </div>
      )}
    </RowLayout>
  )
}

export function ClaudeEnvTable({
  view,
  draft,
  elsewhere,
  onDraftChange,
}: {
  view: ClaudeSettingsView
  draft: ClaudeDraft
  /** The names the page has a field of its own for. */
  elsewhere: ReadonlySet<string>
  onDraftChange: (update: (draft: ClaudeDraft) => ClaudeDraft) => void
}) {
  const t = useTranslations("AcpAgentSettings")
  const labelOf = useClaudeEnvLabel()
  // Rows keep their input while others come and go.
  const nextId = useRef(
    draft.added.reduce((max, row) => Math.max(max, row.id), 0)
  )
  const setAdded = (
    update: (added: readonly ClaudeAddedRow[]) => readonly ClaudeAddedRow[]
  ) => onDraftChange((draft) => ({ ...draft, added: update(draft.added) }))
  const patchAdded = (id: number, patch: Partial<ClaudeAddedRow>) =>
    setAdded((added) =>
      added.map((row) => (row.id === id ? { ...row, ...patch } : row))
    )
  const newRow = (name = "", value = ""): ClaudeAddedRow => ({
    id: ++nextId.current,
    name,
    value,
  })
  return (
    <SettingCard data-testid="claude-env-table">
      <div className="flex items-center justify-between gap-3 px-3 py-2">
        <h4 className="text-xs font-medium">{t("envVars")}</h4>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => {
            const row = newRow()
            setAdded((added) => [...added, row])
          }}
        >
          <Plus />
          {t("claudeSettings.add")}
        </Button>
      </div>
      {tableRows(view, elsewhere).map((row) => (
        <EnvRow
          key={row.name}
          row={row}
          label={labelOf(row.name)}
          value={draftedValue(view, draft, row.name)}
          change={draft.env.get(row.name)}
          onChange={(change) =>
            onDraftChange((draft) =>
              change
                ? withEnvChange(view, draft, change)
                : withoutEnvChanges(draft, [row.name])
            )
          }
        />
      ))}
      {draft.added.map((row) => (
        <RowLayout
          key={row.id}
          testId="claude-env-new"
          name={
            <Input
              autoFocus={!row.name}
              autoComplete="off"
              spellCheck={false}
              dir="ltr"
              className="h-8 font-mono text-xs md:text-xs"
              placeholder="NAME"
              aria-label={t("claudeSettings.name")}
              aria-invalid={!row.name.trim() && row.value !== ""}
              value={row.name}
              onChange={(event) =>
                patchAdded(row.id, { name: event.target.value })
              }
              onPaste={(event) => {
                const lines = parseEnvLines(event.clipboardData.getData("text"))
                if (!lines || row.name) return
                event.preventDefault()
                const [first, ...rest] = lines
                const more = rest.map((line) => newRow(line.name, line.value))
                setAdded((added) => [
                  ...added.map((one) =>
                    one.id === row.id ? { ...one, ...first } : one
                  ),
                  ...more,
                ])
              }}
            />
          }
          value={
            <AddedValue
              row={row}
              onChange={(value) => patchAdded(row.id, { value })}
            />
          }
          actions={
            <RowAction
              name={row.name}
              onClick={() =>
                setAdded((added) => added.filter((one) => one.id !== row.id))
              }
            >
              {t("claudeSettings.remove")}
            </RowAction>
          }
        />
      ))}
    </SettingCard>
  )
}

const modelIndex = (name: string) =>
  CLAUDE_MODEL_FIELDS.findIndex((field) => field.name === name)

/** Names and values without anything to change; the models last, in the order
 *  of the page's fields. */
export function EnvList({
  rows,
}: {
  rows: readonly { name: string; value: string }[]
}) {
  const labelOf = useClaudeEnvLabel()
  const sorted = [...rows].sort(
    (a, b) => modelIndex(a.name) - modelIndex(b.name)
  )
  return (
    <dl className="space-y-1">
      {sorted.map(({ name, value }) => (
        <div key={name} className="flex flex-wrap gap-x-3">
          <dt className="break-all" title={name}>
            {labelOf(name) ?? (
              <bdi dir="ltr" className="font-mono">
                {name}
              </bdi>
            )}
          </dt>
          <dd dir="ltr" className="min-w-0 font-mono break-all">
            {shownEnvValue(name, value)}
          </dd>
        </div>
      ))}
    </dl>
  )
}
