"use client"

// Settings → Agents → Claude Code: the account in one line, the environment
// variables as one row per name, and the one settings file sessions read
// (`~/.claudr/settings.json` while ccr is on). One save button; a field that
// was not touched is not written. The server side is
// `commands/claude_settings.rs`; a server without it gets the old panels.

import { useEffect, useMemo, useRef, useState } from "react"
import { Loader2, Save } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { ManagedAccountCard } from "@/components/cowork/managed-account-card"
import type { Ask } from "@/components/settings/ask-dialog"
import {
  CLAUDE_BASE_URL,
  CcrMissing,
  ClaudeLocalAccount,
  claudeKeyName,
  draftedAuthMode,
  localAccountNames,
  usesCcrLauncher,
} from "@/components/settings/claude-local-account"
import {
  ClaudeEnvTable,
  EnvList,
  shownEnvValue,
} from "@/components/settings/claude-env-table"
import { ClaudePickerModelsField } from "@/components/settings/claude-model-fields"
import { SettingsLoadError } from "@/components/settings/settings-load-error"
import { SettingCard, SettingRow } from "@/components/shared/setting-card"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { useClaudeSettingsView } from "@/hooks/use-claude-settings"
import { useProviderModels } from "@/hooks/use-provider-models"
import { acpUpdateClaudeModelPicker } from "@/lib/api"
import {
  toLocalizedErrorMessage,
  type AppErrorTranslator,
} from "@/lib/app-error"
import {
  getClaudeSettings,
  saveClaudeSettings,
  type ClaudeEnvChange,
  type ClaudeSettingsSave,
  type ClaudeSettingsView,
  type ClaudeUnusedSetting,
} from "@/lib/claude-settings-api"
import {
  configTextProblem,
  draftedLoss,
  draftedSave,
  draftedValue,
  EMPTY_CLAUDE_DRAFT,
  isManaged,
  rebaseDraft,
  shortPath,
  textEdited,
  withEnvChange,
  withoutEnvChanges,
  type ClaudeDraft,
} from "@/lib/claude-settings-draft"
import {
  useOwnAiAccounts,
  useSelfCcrState,
  type AiAccount,
} from "@/lib/cowork/ai-accounts"
import { useCoworkText } from "@/lib/cowork/i18n"
import { useCachedCoworkInfo } from "@/lib/cowork/info"
import { keptOwnEndpoint } from "@/lib/cowork/own-endpoint"
import {
  parseClaudeProviderModel,
  type AcpAgentInfo,
  type ClaudeCcrStatus,
  type ModelProviderInfo,
  type OwnEndpoint,
} from "@/lib/types"
import { cn } from "@/lib/utils"

const isOn = (value: string | undefined) =>
  /^(1|true|yes|on)$/i.test(value?.trim() ?? "")

/** The variables that are switches here. `on` reads what Claude Code does with
 *  the value, set or not; `off: null` takes the variable away. `unset`: the
 *  value it is shown as while it has none, written with the first save. */
const SWITCHES = [
  {
    name: "CODEG_ACP_HOST_TOOLS",
    label: "hostTools.label",
    hint: "hostTools.description",
    on: (value: string | undefined) => value === "agent",
    values: { on: "agent", off: "default" },
  },
  {
    name: "CLAUDE_CODE_THINKING_DISPLAY",
    label: "claude.thinkingSummaries",
    hint: "claude.thinkingSummariesHint",
    on: (value: string | undefined) => value === "summarized",
    values: { on: "summarized", off: null },
  },
  {
    name: "CLAUDE_CODE_ATTRIBUTION_HEADER",
    label: "claude.sendAttributionHeader",
    on: (value: string | undefined) =>
      !/^(0|false|no|off)$/i.test(value?.trim() ?? ""),
    values: { on: "1", off: "0" },
    unset: "0",
  },
  {
    // ccr drops it, as it does the gateway's address.
    name: "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    label: "claude.disableNonessentialTraffic",
    on: isOn,
    values: { on: "1", off: "0" },
    unset: "1",
    where: "direct",
  },
  {
    // Read as set or not.
    name: "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
    label: "claude.gatewayDiscovery",
    hint: "claude.gatewayDiscoveryHint",
    on: (value: string | undefined) => !!value,
    values: { on: "1", off: null },
    where: "gateway",
  },
] as const

/** Whether the switch `one` is on with `value`. */
const isSwitchedOn = (
  one: (typeof SWITCHES)[number],
  value: string | undefined
) => one.on("unset" in one && !value?.trim() ? one.unset : value)

/** What the page takes over from a save. */
export interface ClaudeSettingsSavedInfo {
  staleSessions: number
  /** Set when the save changed it. */
  modelProviderId?: number | null
  /** Set along with it: what the user had before that provider. */
  ownEndpoint?: OwnEndpoint | null
  picker?: string[]
}

function unusedValue({ path, value }: ClaudeUnusedSetting): string {
  if (typeof value === "string") {
    return shownEnvValue(path.startsWith("env.") ? path : "", value)
  }
  const plain =
    Array.isArray(value) && value.every((item) => typeof item !== "object")
  return plain ? (value as unknown[]).join(", ") : JSON.stringify(value)
}

/** The account an earlier value came from: the one ccr took the place of, when
 *  it is recognizably its value. */
function leftoverAccount(
  view: ClaudeSettingsView,
  account: AiAccount | null
): string | null {
  if (!account) return null
  const known = new Set([
    account.model,
    ...account.models.map((model) => model.id),
    ...account.env.map((one) => one.value),
  ])
  return view.env.some(
    (row) => row.leftover && row.value && known.has(row.value)
  )
    ? account.name
    : null
}

export function ClaudeSettingsCard({
  agent,
  managedNames,
  ccrStatus,
  modelProviders,
  draft,
  onDraftChange,
  busy,
  onBusyChange,
  onUnsavedChange,
  onAsk,
  onSaved,
}: {
  agent: AcpAgentInfo
  /** What CoTeam manages here, by the control plane. */
  managedNames: string[]
  ccrStatus: ClaudeCcrStatus | null
  modelProviders: readonly ModelProviderInfo[]
  /** Kept by the page, so another agent can be looked at in between. */
  draft: ClaudeDraft
  onDraftChange: (update: (draft: ClaudeDraft) => ClaudeDraft) => void
  /** A save is under way; it may outlive the card. */
  busy: boolean
  onBusyChange: (busy: boolean) => void
  /** Whether leaving now would lose something. */
  onUnsavedChange: (unsaved: boolean) => void
  onAsk: (ask: Ask) => void
  onSaved: (saved: ClaudeSettingsSavedInfo) => void
}) {
  const t = useTranslations("AcpAgentSettings")
  const tMine = useTranslations("SkillsPage.mine")
  const coworkText = useCoworkText()
  const ccrState = useSelfCcrState()
  // CoTeam writes the settings without an event of ours: its panel above is
  // read again after every change it makes.
  const refreshKey = useMemo(
    () => ({ managedNames, ccrState }),
    [managedNames, ccrState]
  )
  const { view, error, reload, adopt } = useClaudeSettingsView(refreshKey)
  /** Counts the saves: the table's open inputs close with each. */
  const [saves, setSaves] = useState(0)

  const draftRef = useRef(draft)
  draftRef.current = draft
  useEffect(() => {
    if (!view || draftRef.current === EMPTY_CLAUDE_DRAFT) return
    if (rebaseDraft(draftRef.current, view, managedNames).lostText) {
      toast.info(t("claudeSettings.textDropped"))
    }
    onDraftChange((draft) => rebaseDraft(draft, view, managedNames).draft)
    // Only a newer view changes what a draft means; new names bring one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view])

  const providers = useMemo(
    () => modelProviders.filter((one) => one.agent_type === agent.agent_type),
    [modelProviders, agent.agent_type]
  )
  const managed =
    managedNames.length > 0 || !!view?.env.some((row) => row.managed)
  const savedProviderId = agent.model_provider_id ?? null
  // A launcher that was picked and not saved counts too: what the relay drops
  // is not in the view before, and cannot be saved after.
  const relay =
    !!view && (view.relay || (!managed && usesCcrLauncher(view, draft)))
  const authMode =
    view && !managed ? draftedAuthMode(view, draft, savedProviderId) : null
  const baseUrl = view ? (draftedValue(view, draft, CLAUDE_BASE_URL) ?? "") : ""
  /** Requests go to a gateway: it may have models Claude Code does not list. */
  const gateway =
    !relay && (managed ? !!baseUrl : authMode !== "official_subscription")
  const boundModels =
    authMode === "model_provider"
      ? (parseClaudeProviderModel(
          providers.find(
            (one) =>
              one.id === (draft.authMode ? draft.providerId : savedProviderId)
          )?.model ?? null
        ).pickerModels ?? [])
      : null
  const modelsState = useProviderModels(
    view && gateway && !boundModels
      ? {
          protocol: "anthropic",
          baseUrl,
          apiKey: draftedValue(view, draft, claudeKeyName(view, draft)) ?? "",
          keyHeader: "bearer",
        }
      : null
  )
  const accounts = useOwnAiAccounts()
  /** The names CoTeam writes are still to come, or could not be read. */
  const namesUnknown =
    useCachedCoworkInfo()?.portal === true && !accounts?.managedEnv

  const configText = draft.config?.text ?? view?.configJson ?? ""
  // Text that cannot go into the file now does not hold up the rest.
  const problem =
    view?.configJson == null ? null : configTextProblem(configText)
  const save = view && problem === null ? draftedSave(view, draft) : null
  const savedPicker = agent.claude_model_picker ?? []
  const picker = draft.picker ?? savedPicker
  const pickerChanged =
    draft.picker != null && draft.picker.join("\n") !== savedPicker.join("\n")
  const pickedProvider = draft.authMode ? draft.providerId : savedProviderId
  const nextProvider = authMode === "model_provider" ? pickedProvider : null
  const providerChanged =
    !managed && !relay && draft.authMode != null
      ? nextProvider !== savedProviderId
      : false
  const providerMissing =
    !managed && !relay && authMode === "model_provider" && nextProvider == null
  const namelessValue = draft.added.some(
    (row) => !row.name.trim() && row.value !== ""
  )
  const dirty = !!save || pickerChanged || providerChanged || providerMissing
  const unsaved = dirty || namelessValue || textEdited(draft.config)
  const loaded = view !== null
  useEffect(() => {
    // A draft from before is what it was until there is a view to hold it to.
    if (loaded) onUnsavedChange(unsaved)
  }, [loaded, unsaved, onUnsavedChange])
  /** Saves the page as it is by then: the question may stay open for a while. */
  const saveNow = useRef<(asked: string, seen: readonly string[]) => void>(
    () => {}
  )

  if (!view) {
    return error ? (
      <SettingsLoadError message={error} onRetry={reload} />
    ) : (
      <div className="flex justify-center py-8" data-testid="claude-settings">
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
      </div>
    )
  }

  const clashes = textEdited(draft.config) ? (draft.config?.clashes ?? []) : []
  const savedValue = (name: string) =>
    draftedValue(view, EMPTY_CLAUDE_DRAFT, name)
  const switches = SWITCHES.filter(
    (one) =>
      !("where" in one && (one.where === "direct" ? relay : !gateway)) &&
      !isManaged(view, managedNames, one.name)
  )
  const elsewhere = new Set<string>([
    ...switches.map((one) => one.name),
    ...(managed ? [] : localAccountNames(view, draft)),
  ])
  const leftover = view.env.filter((row) => row.leftover)
  const claudeAccounts = accounts?.tools.find((tool) => tool.kind === "claude")
  const oldAccount = leftoverAccount(
    view,
    claudeAccounts?.accounts.find((one) => one.id === claudeAccounts.current) ??
      null
  )

  const unreadable = ({ configFileProblem }: ClaudeSettingsView) =>
    t("claudeSettings.fileUnreadable", { reason: configFileProblem ?? "" })
  const failed = (err: unknown) => {
    console.error("[Settings] save Claude settings failed:", err)
    toast.error(t("claudeSettings.saveFailed"), {
      description: toLocalizedErrorMessage(
        err,
        t as unknown as AppErrorTranslator
      ),
    })
  }

  /** `after` is what a save of the whole page does besides; its draft is
   *  done with then. */
  const run = async (
    sent: ClaudeSettingsSave | null,
    after?: () => Promise<Omit<ClaudeSettingsSavedInfo, "staleSessions">>
  ) => {
    onBusyChange(true)
    try {
      const saved = sent ? await saveClaudeSettings(sent) : null
      const more = (await after?.()) ?? {}
      if (after) {
        // The text was left out while its file cannot be read.
        onDraftChange(({ config }) =>
          view.configJson == null && config
            ? { ...EMPTY_CLAUDE_DRAFT, config }
            : EMPTY_CLAUDE_DRAFT
        )
        setSaves((count) => count + 1)
      }
      if (saved) adopt(saved.view)
      onSaved({ staleSessions: saved?.staleSessions ?? 0, ...more })
      return true
    } catch (err) {
      failed(err)
      return false
    } finally {
      onBusyChange(false)
    }
  }

  /** The file as it is now, for text about to be merged into it: a terminal
   *  and Claude Code itself write it without an event of ours. `null` when the
   *  page has to be looked at before it is saved; otherwise still busy. */
  const readAgain = async () => {
    const { config } = draft
    if (!config || view.configJson == null || !textEdited(config)) {
      return { now: view, changes: save }
    }
    onBusyChange(true)
    try {
      const now = await getClaudeSettings()
      if (now.configFile === config.file && now.configJson === config.base) {
        return { now, changes: save }
      }
      adopt(now)
      const { draft: merged, lostText } = rebaseDraft(draft, now, managedNames)
      const clash = merged.config?.clashes.some(
        (one) => !config.clashes.includes(one)
      )
      if (now.configJson == null) {
        toast.error(t("claudeSettings.saveFailed"), {
          description: unreadable(now),
        })
      } else if (!lostText && !clash) {
        return { now, changes: draftedSave(now, merged) }
      }
      // The effect above says the first, the line next to the button the other.
    } catch (err) {
      failed(err)
    }
    onBusyChange(false)
    return null
  }

  const saveAll = async () => {
    const read = await readAgain()
    if (!read) return
    const { now, changes } = read
    const isSet = (name: string) =>
      !!draftedValue(now, draft, name)?.trim() ||
      changes?.env?.some((change) => change.name === name)
    const env = [
      ...(changes?.env ?? []),
      // In a file that cannot be read they may be set; a name of CoTeam's would
      // have the whole save refused.
      ...(now.configJson == null || namesUnknown ? [] : switches).flatMap(
        (one): ClaudeEnvChange[] =>
          "unset" in one && !isSet(one.name)
            ? [{ action: "set", name: one.name, value: one.unset }]
            : []
      ),
    ]
    const sent =
      changes || providerChanged || env.length > 0
        ? {
            ...changes,
            configFile: now.configFile,
            ...(env.length > 0 ? { env } : {}),
            ...(providerChanged ? { modelProviderId: nextProvider } : {}),
          }
        : null
    const saved = await run(sent, async () => {
      if (pickerChanged) await acpUpdateClaudeModelPicker(picker)
      const provider = providerChanged
        ? {
            modelProviderId: nextProvider,
            ownEndpoint:
              nextProvider == null
                ? null
                : await keptOwnEndpoint("claude_code"),
          }
        : {}
      return {
        ...provider,
        ...(pickerChanged ? { picker } : {}),
      }
    })
    if (!saved) return
    toast.success(t("toasts.configSaved"), {
      description: t("toasts.configSavedHint"),
    })
  }

  const lossTitle = ({ file, keys }: { file: boolean; keys: string[] }) => {
    const path = view.configFile ? shortPath(view, view.configFile) : ""
    const names = keys.join(", ")
    // `ccr` gets these from the official file, so they go there as well.
    const official =
      view.relay && view.officialFile && keys.length > 0
        ? shortPath(view, view.officialFile)
        : null
    if (file) {
      return official
        ? t("claudeSettings.clearsBoth", { file: path, official, names })
        : t("claudeSettings.clears", { file: path })
    }
    return official
      ? t("claudeSettings.dropsBoth", { official, names })
      : t("claudeSettings.drops", { names })
  }
  /** What a save takes away whole is asked about first. */
  const question = () => {
    const loss = view.configJson == null ? null : draftedLoss(draft)
    if (!loss) return null
    const action = tMine(loss.file ? "saveEmpty" : "saveAnyway")
    return { title: lossTitle(loss), action }
  }
  const askAndSave = () => {
    if (providerMissing) {
      toast.error(t("toasts.modelProviderRequired"))
      return
    }
    const asked = question()
    if (!asked) {
      void saveAll()
      return
    }
    onAsk({ ...asked, run: () => saveNow.current(asked.title, clashes) })
  }
  saveNow.current = (asked, seen) => {
    if (!dirty || problem !== null) return
    // Changed elsewhere while the question was open: look at it first.
    if (clashes.some((one) => !seen.includes(one))) return
    const now = question()
    if (now && now.title !== asked) askAndSave()
    else void saveAll()
  }

  /** The notices act at once: what else is being edited stays as it is. */
  const settleLeftover = (action: "keep" | "remove") =>
    run({
      configFile: view.configFile,
      env: leftover.map(({ name }): ClaudeEnvChange => ({ action, name })),
    })

  return (
    <fieldset
      disabled={busy}
      data-testid="claude-settings"
      className="min-w-0 space-y-3"
    >
      {managed ? (
        <ManagedAccountCard
          agentType={agent.agent_type}
          names={managedNames}
          written={view.env.filter((row) => row.managed)}
        >
          {view.relay && ccrStatus?.installed === false && (
            <>
              <CcrMissing path={ccrStatus.executable} selected />
              <p className="text-2xs">
                {t("coteamFixAbove", {
                  button: coworkText("aiAccChangeAbove"),
                })}
              </p>
            </>
          )}
        </ManagedAccountCard>
      ) : (
        <ClaudeLocalAccount
          view={view}
          draft={draft}
          onDraftChange={onDraftChange}
          ccrStatus={ccrStatus}
          providers={providers}
          savedProviderId={savedProviderId}
          ownEndpoint={agent.own_endpoint ?? null}
          modelsState={modelsState}
        />
      )}

      {leftover.length > 0 && (
        <div
          role="status"
          data-testid="claude-leftover"
          className="space-y-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs"
        >
          <p className="font-medium">
            {oldAccount
              ? t("claudeSettings.leftover", { name: oldAccount })
              : t("claudeSettings.leftoverUnnamed")}
          </p>
          <EnvList rows={leftover} />
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => settleLeftover("keep")}
            >
              {t("claudeSettings.keep")}
            </Button>
            <Button
              type="button"
              size="xs"
              onClick={() => settleLeftover("remove")}
            >
              {t("claudeSettings.drop")}
            </Button>
          </div>
        </div>
      )}

      <ClaudeEnvTable
        key={saves}
        view={view}
        draft={draft}
        elsewhere={elsewhere}
        onDraftChange={onDraftChange}
      />

      <SettingCard data-testid="claude-switches">
        {switches.map((one) => (
          <SettingRow
            key={one.name}
            className="py-2 [&_label]:text-xs"
            title={
              <span title={"hint" in one ? t(one.hint) : undefined}>
                {t(one.label)}
              </span>
            }
            control={
              <Switch
                aria-label={t(one.label)}
                checked={isSwitchedOn(one, draftedValue(view, draft, one.name))}
                onCheckedChange={(checked) => {
                  const { name } = one
                  const value = checked ? one.values.on : one.values.off
                  // Back where it was: nothing to write.
                  const same = isSwitchedOn(one, savedValue(name)) === checked
                  onDraftChange((draft) =>
                    same
                      ? withoutEnvChanges(draft, [name])
                      : withEnvChange(
                          view,
                          draft,
                          value === null
                            ? { action: "remove", name }
                            : { action: "set", name, value }
                        )
                  )
                }}
              />
            }
          />
        ))}
      </SettingCard>

      {gateway && (
        <div className="rounded-xl border border-border/70 bg-muted/40 p-3">
          <ClaudePickerModelsField
            ids={boundModels ?? picker}
            onChange={(ids) =>
              onDraftChange((draft) => ({ ...draft, picker: ids }))
            }
            state={boundModels ? null : modelsState}
            readOnly={!!boundModels}
          />
        </div>
      )}

      <SettingCard data-testid="claude-config-file">
        <div className="space-y-3 p-3">
          <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
            <h4 className="font-medium">{t("claudeSettings.file")}</h4>
            {view.configFile && (
              <span
                dir="ltr"
                className="break-all text-muted-foreground"
                title={view.configFile}
              >
                {shortPath(view, view.configFile)}
              </span>
            )}
          </div>
          {view.unused.length > 0 && (
            <UnusedSettings
              view={view}
              onTake={(take) => run({ configFile: view.configFile, take })}
              onDismiss={(dismiss) =>
                run({ configFile: view.configFile, dismiss })
              }
            />
          )}
          {view.configJson == null && (
            <p className="rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-2xs break-words text-destructive">
              {unreadable(view)}
            </p>
          )}
          {(view.configJson != null || draft.config) && (
            <Textarea
              aria-label={t("claudeSettings.file")}
              aria-invalid={problem !== null}
              spellCheck={false}
              dir="ltr"
              className="min-h-36 font-mono text-xs md:text-xs"
              value={configText}
              onChange={(event) => {
                const text = event.target.value
                const { configFile, configJson } = view
                onDraftChange((draft) => ({
                  ...draft,
                  config: {
                    file: draft.config?.file ?? configFile,
                    base: draft.config?.base ?? configJson ?? "",
                    text,
                    clashes: draft.config?.clashes ?? [],
                  },
                }))
              }}
            />
          )}
          {problem !== null && (
            <p className="text-2xs break-words text-destructive">
              {problem
                ? t("errors.nativeJsonInvalid", { message: problem })
                : t("errors.nativeJsonMustBeObject")}
            </p>
          )}
        </div>
      </SettingCard>

      {/* The button at the start: toasts come up over the other end. */}
      <div
        data-testid="claude-save-bar"
        className={cn(
          "-mx-4 flex items-center gap-3 px-4 py-2",
          // Down over the pane's own padding.
          unsaved && "sticky -bottom-4 z-10 border-t bg-background"
        )}
      >
        <Button
          type="button"
          size="sm"
          disabled={!dirty || problem !== null || namelessValue}
          onClick={askAndSave}
        >
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          {busy ? t("actions.saving") : t("claudeSettings.save")}
        </Button>
        <p
          role="status"
          className={cn(
            "min-w-0 text-xs break-words text-muted-foreground",
            clashes.length > 0 && "text-amber-600 dark:text-amber-500"
          )}
        >
          {unsaved &&
            (clashes.length > 0
              ? t("claudeSettings.bothChanged", { names: clashes.join(", ") })
              : t("systemInstructions.unsaved"))}
        </p>
      </div>
    </fieldset>
  )
}

/** What `~/.claude/settings.json` sets and a ccr session does not get. */
function UnusedSettings({
  view,
  onTake,
  onDismiss,
}: {
  view: ClaudeSettingsView
  onTake: (paths: string[]) => void
  onDismiss: (paths: string[]) => void
}) {
  const t = useTranslations("AcpAgentSettings.claudeSettings")
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set())
  const paths = view.unused.map((one) => one.path)
  const taking = view.unused
    .filter((one) => !one.problem && ticked.has(one.path))
    .map((one) => one.path)
  const wrong = ({
    at,
    expected,
  }: NonNullable<ClaudeUnusedSetting["problem"]>) =>
    expected.length === 0
      ? t("cannotCheck")
      : t(at ? "wrongValueAt" : "wrongValue", {
          at,
          expected: expected
            .map(({ kind, detail }) =>
              [kind === "word" ? null : t(`kinds.${kind}`), detail]
                .filter(Boolean)
                .join(" ")
            )
            .join(" / "),
        })
  return (
    <div
      role="status"
      data-testid="claude-unused"
      className="space-y-2 rounded-lg border border-blue-500/30 bg-blue-500/5 p-3 text-xs"
    >
      <p>
        {t("unused", {
          file: view.officialFile ? shortPath(view, view.officialFile) : "",
          count: paths.length,
        })}
      </p>
      {view.unused.map((one) => (
        <label key={one.path} className="flex items-start gap-2">
          <Checkbox
            className="mt-px"
            aria-label={one.path}
            disabled={!!one.problem}
            checked={!one.problem && ticked.has(one.path)}
            onCheckedChange={(checked) =>
              setTicked((ticked) => {
                const next = new Set(ticked)
                if (checked === true) next.add(one.path)
                else next.delete(one.path)
                return next
              })
            }
          />
          <span className="flex min-w-0 flex-wrap gap-x-2">
            <span dir="ltr" className="font-mono break-all">
              {one.path}
            </span>
            <span
              dir="auto"
              className="line-clamp-2 min-w-0 font-mono break-all text-muted-foreground"
            >
              {unusedValue(one)}
            </span>
            {one.problem && (
              <span className="basis-full text-destructive">
                {wrong(one.problem)}
              </span>
            )}
          </span>
        </label>
      ))}
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => onDismiss(paths)}
        >
          {t("dismiss")}
        </Button>
        <Button
          type="button"
          size="xs"
          disabled={taking.length === 0}
          onClick={() => onTake(taking)}
        >
          {t("take")}
        </Button>
      </div>
    </div>
  )
}
