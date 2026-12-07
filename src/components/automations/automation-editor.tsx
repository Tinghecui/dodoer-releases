"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { getAgentLabel } from "@/lib/custom-agents"
import { ArrowLeft, Globe, Wand2 } from "lucide-react"
import { useTranslations } from "next-intl"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { AgentSelector } from "@/components/chat/agent-selector"
import {
  RichComposer,
  type RichComposerHandle,
} from "@/components/chat/composer/rich-composer"
import { useReferenceSearch } from "@/components/chat/composer/use-reference-search"
import { useComposerMentionLabels } from "@/components/chat/composer/use-composer-mention-labels"
import { docToPromptBlocks } from "@/components/chat/composer/to-prompt-blocks"
import { useComposerChromeFocus } from "@/components/chat/composer/use-composer-chrome-focus"
import {
  AgentConfigSection,
  effectiveSelections,
  snapshotLabels,
  useBooleanOptionLabels,
} from "./agent-config-section"
import { BranchPicker } from "@/components/shared/branch-picker"
import {
  ComposerInvocationsPopup,
  useComposerInvocations,
} from "./composer-invocations"
import { CronBuilderDialog } from "./cron-builder-dialog"
import { useAgentOptions } from "./use-agent-options"
import { useAutomationErrorMessage } from "./use-automation-error-message"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { FolderSelect } from "@/components/shared/folder-select"
import { cn } from "@/lib/utils"
import { automationComputeNextRun } from "@/lib/api"
import type { AutomationEditorDraft } from "@/lib/automation-draft"
import type {
  AgentType,
  Automation,
  AutomationAction,
  AutomationDraft,
  AutomationIsolation,
  AutomationTriggerKind,
  PromptInputBlock,
} from "@/lib/types"

interface AutomationEditorProps {
  /** The automation being edited, a template-seeded draft, or `null` for a
   *  blank create. Every field the editor reads is shared by `Automation` and
   *  `AutomationDraft`, so the `??` init chains seed from either. */
  automation: Automation | AutomationDraft | null
  onSubmit: (draft: AutomationDraft) => Promise<void>
  onCancel: () => void
  /** When present (the create-from-gallery flow), renders a "← Templates" link
   *  back to the picker. */
  onBackToTemplates?: () => void
  /** The folder a BLANK create starts in — the one the page's list is narrowed
   *  to. A template draft and an edit carry their own folder; without either,
   *  the first folder. */
  defaultFolderId?: number | null
  /** 表单和打开时比改没改过，变了就报一次。页面靠它在切到别的自动化、新建之前
   *  先问一句，不悄悄丢掉没保存的修改（#1456）。 */
  onDirtyChange?: (dirty: boolean) => void
  /** 上次没保存、存在浏览器里的草稿（#1564）：有的话各个字段用它的值打开，
   *  「改过没有」照旧和 `automation` 比。 */
  initialDraft?: AutomationEditorDraft | null
  /** 表单改过就报当前的值，改回原样报 null；页面拿它存草稿，刷新、离开页面
   *  再回来还能接着改（#1564）。 */
  onDraftChange?: (draft: AutomationEditorDraft | null) => void
}

const CRON_PRESETS = [
  { key: "presetHourly" as const, cron: "0 * * * *" },
  { key: "presetDaily" as const, cron: "0 9 * * *" },
  { key: "presetWeekdays" as const, cron: "0 9 * * 1-5" },
]

function detectTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  } catch {
    return "UTC"
  }
}

export function AutomationEditor({
  automation,
  onSubmit,
  onCancel,
  onBackToTemplates,
  defaultFolderId = null,
  onDirtyChange,
  initialDraft = null,
  onDraftChange,
}: AutomationEditorProps) {
  const t = useTranslations("Automations")
  const errorMessage = useAutomationErrorMessage()
  const folders = useAppWorkspaceStore((s) => s.folders)

  // 草稿只在打开时读一次。
  const [draft0] = useState(initialDraft)
  // 打开时自动化本身的智能体和文件夹，「改过没有」拿它们当基准。
  const [openedAgent] = useState<AgentType>(
    automation?.agent_type ?? "claude_code"
  )
  const [openedFolder] = useState<number | null>(
    () =>
      (automation == null ? defaultFolderId : automation.root_folder_id) ??
      folders[0]?.id ??
      null
  )
  const [name, setName] = useState(draft0?.name ?? automation?.name ?? "")
  const [action, setAction] = useState<AutomationAction>(
    draft0?.action ?? automation?.config?.action ?? "launch_session"
  )
  // 草稿里的智能体只有用户自己选过才用：系统替换上的（原来的智能体这台设备上
  // 没有）下次打开会再替换一次，不当成用户改的。
  const [agentType, setAgentType] = useState<AgentType>(
    draft0?.userChoseAgent ? draft0.agentType : openedAgent
  )
  // Mirrors the composer's plain text for live validation; the authoritative
  // value is read from the editor ref at submit (so a prefilled edit validates
  // even before the user types — defaultText applies without firing onChange).
  const [prompt, setPrompt] = useState(
    draft0?.prompt ?? automation?.config?.display_text ?? ""
  )
  const [folderId, setFolderId] = useState<number | null>(
    draft0 ? draft0.folderId : openedFolder
  )
  const [isolation, setIsolation] = useState<AutomationIsolation>(
    draft0?.isolation ?? automation?.isolation ?? "worktree_per_run"
  )
  const [trigger, setTrigger] = useState<AutomationTriggerKind>(
    draft0?.trigger ?? automation?.trigger_kind ?? "schedule"
  )
  const [cron, setCron] = useState(
    draft0?.cron ?? automation?.cron ?? "0 9 * * 1-5"
  )
  // Detected from this device once and shown read-only (Codex-style — no manual
  // override). Still feeds the next-run preview and the cron builder.
  const [timezone] = useState(automation?.timezone ?? detectTimezone())
  const [modeId, setModeId] = useState<string | null>(
    draft0 ? draft0.modeId : (automation?.config?.mode_id ?? null)
  )
  const [configValues, setConfigValues] = useState<Record<string, string>>(
    draft0?.configValues ?? automation?.config?.config_values ?? {}
  )
  const [branch, setBranch] = useState(
    draft0?.branch ?? automation?.branch ?? ""
  )
  // Whether `branch` was picked from the remote group — persisted so the engine
  // can resolve a remote-only branch unambiguously (see is_remote_branch).
  const [isRemoteBranch, setIsRemoteBranch] = useState(
    draft0?.isRemoteBranch ?? automation?.is_remote_branch ?? false
  )
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [nextRun, setNextRun] = useState<string | null>(null)
  // Why there is no next run to preview: what the evaluator said about the
  // expression (or the timezone) — or that it never fires — shown beside the
  // "—", in the user's language.
  const [nextRunError, setNextRunError] = useState<string | null>(null)
  const [cronBuilderOpen, setCronBuilderOpen] = useState(false)
  // 判断「改过没有」用的智能体和文件夹基准：打开时的值，系统替换智能体
  // （onFallback）、自动补默认文件夹时跟着挪，不算用户改的；用户自己选的、
  // 改回原样就不算改过。
  const [agentBaseline, setAgentBaseline] = useState<AgentType>(openedAgent)
  const [folderBaseline, setFolderBaseline] = useState<number | null>(
    openedFolder
  )

  const editorRef = useRef<RichComposerHandle>(null)
  const chromeFocus = useComposerChromeFocus(editorRef)
  // The composer's outer box, so the `@` panel spans it like the `/` menu does.
  const composerBoxRef = useRef<HTMLDivElement>(null)
  // True once the user explicitly picks an agent. A system fallback (saved agent
  // unavailable on this device) updates the displayed type via onFallback but
  // leaves this false, so submit can persist the original agent instead of
  // silently swapping it (see the submit handler).
  const userChoseAgentRef = useRef(draft0?.userChoseAgent ?? false)

  const folderPath = useMemo(
    () => folders.find((f) => f.id === folderId)?.path ?? null,
    [folders, folderId]
  )

  // Task boards bind to project roots only — the enqueue action narrows the
  // folder choice accordingly (sessions can still target any folder).
  const projectFolders = useMemo(
    () => folders.filter((f) => f.parent_id == null && f.kind === "regular"),
    [folders]
  )
  const selectableFolders = action === "enqueue_task" ? projectFolders : folders

  // A folder is selected but its path hasn't resolved yet (folders list still
  // hydrating, or the folder was removed): the agent-options probe would fall
  // back to a global (workingDir = null) snapshot and pin the wrong folder's
  // config. Block saving until the path is known. The run's working dir is
  // resolved server-side from folderId regardless, so this only keeps the saved
  // config snapshot scoped to the right folder.
  const folderPathResolving = folderId != null && folderPath == null

  const { groupLabels: referenceGroupLabels, uiLabels: mentionUiLabels } =
    useComposerMentionLabels()
  // Live data sources for the @ panel (files/agents/sessions/commits). All
  // transport-only — no live ACP session needed; just the folder path.
  const referenceSearch = useReferenceSearch({
    defaultPath: folderPath,
    enabled: true,
    labels: referenceGroupLabels,
  })

  // One transient probe feeds both the config selectors and the `/` command menu
  // (the snapshot carries available_commands). `$` Codex skills load separately
  // (filesystem scan) inside the invocations hook.
  const agentOptions = useAgentOptions(
    agentType,
    folderPath,
    true,
    configValues
  )
  const booleanLabels = useBooleanOptionLabels()
  const invocations = useComposerInvocations({
    editorRef,
    agentType,
    folderPath,
    availableCommands: agentOptions.snapshot?.available_commands ?? [],
  })

  // Authoritative "next run" preview — same backend evaluator the scheduler
  // uses, so the previewed time can never diverge from the actual fire.
  useEffect(() => {
    if (trigger !== "schedule" || !cron.trim()) {
      setNextRun(null)
      setNextRunError(null)
      return
    }
    let cancelled = false
    const handle = setTimeout(() => {
      automationComputeNextRun(cron.trim(), timezone)
        .then((r) => {
          if (cancelled) return
          setNextRun(r)
          // Parses, but no date ever matches (`0 0 31 2 *`): saving refuses it
          // with the same sentence, so say so before the user gets that far.
          setNextRunError(r == null ? t("cronErrorNeverFires") : null)
        })
        .catch((e) => {
          if (cancelled) return
          setNextRun(null)
          setNextRunError(errorMessage(e))
        })
    }, 300)
    return () => {
      cancelled = true
      clearTimeout(handle)
    }
  }, [cron, timezone, trigger, t, errorMessage])

  // Backfill the default folder once the workspace folders finish hydrating — a
  // new (or template-seeded) automation opened before they load would otherwise
  // keep folderId null and block submit on errorFolder. Guarding on
  // `automation?.root_folder_id == null` (rather than `!automation`) also covers
  // a template draft seeded with a null folder, while never overriding the
  // folder of an existing automation being edited (its folderId is non-null, so
  // the `folderId == null` guard already short-circuits).
  useEffect(() => {
    if (
      folderId == null &&
      automation?.root_folder_id == null &&
      selectableFolders.length > 0
    ) {
      setFolderId(selectableFolders[0].id)
      setFolderBaseline(selectableFolders[0].id)
    }
  }, [selectableFolders, folderId, automation])

  // 改过没有：和打开时的值比，改回原样就不算。
  const [initial] = useState(() => ({
    name: automation?.name ?? "",
    action: automation?.config?.action ?? "launch_session",
    prompt: (automation?.config?.display_text ?? "").trim(),
    isolation: automation?.isolation ?? "worktree_per_run",
    trigger: automation?.trigger_kind ?? "schedule",
    cron: automation?.cron ?? "0 9 * * 1-5",
    modeId: automation?.config?.mode_id ?? null,
    configValues: JSON.stringify(automation?.config?.config_values ?? {}),
    branch: automation?.branch ?? "",
    isRemoteBranch: automation?.is_remote_branch ?? false,
  }))
  const dirty =
    agentType !== agentBaseline ||
    name !== initial.name ||
    action !== initial.action ||
    prompt.trim() !== initial.prompt ||
    folderId !== folderBaseline ||
    isolation !== initial.isolation ||
    trigger !== initial.trigger ||
    cron !== initial.cron ||
    modeId !== initial.modeId ||
    JSON.stringify(configValues) !== initial.configValues ||
    branch !== initial.branch ||
    isRemoteBranch !== initial.isRemoteBranch
  useEffect(() => {
    onDirtyChange?.(dirty)
  }, [dirty, onDirtyChange])

  // 改过就把当前的值报给页面存草稿，改回原样报 null（#1564）。每次改都马上报，
  // 不防抖：刚打完字就刷新也不丢。回调放 ref 里，页面重渲染不重报。
  const onDraftChangeRef = useRef(onDraftChange)
  useEffect(() => {
    onDraftChangeRef.current = onDraftChange
  })
  const draftJson = dirty
    ? JSON.stringify({
        name,
        action,
        agentType,
        userChoseAgent: agentType !== agentBaseline,
        prompt,
        folderId,
        isolation,
        trigger,
        cron,
        modeId,
        configValues,
        branch,
        isRemoteBranch,
      } satisfies AutomationEditorDraft)
    : null
  useEffect(() => {
    onDraftChangeRef.current?.(
      draftJson == null
        ? null
        : (JSON.parse(draftJson) as AutomationEditorDraft)
    )
  }, [draftJson])

  const submit = async () => {
    setError(null)
    const editor = editorRef.current?.getEditor()
    const displayText = (editorRef.current?.getText() ?? prompt).trim()
    if (!name.trim()) return setError(t("errorName"))
    if (!displayText) return setError(t("errorPrompt"))
    if (trigger === "schedule" && !cron.trim()) return setError(t("errorCron"))
    if (folderId == null) return setError(t("errorFolder"))
    // Folder selected but its path is still resolving; the probe would be global.
    // The Save button is disabled in this state, so this is a race-safety net —
    // bail silently and let it re-enable once the path resolves.
    if (folderPathResolving) return

    const blocks: PromptInputBlock[] = editor
      ? docToPromptBlocks(editor)
      : [{ type: "text", text: displayText }]

    setSaving(true)
    try {
      // Resolve the probe (awaiting it if a fast save raced ahead, bounded so a
      // wedged probe can't block saving) and pin exactly what the inline config
      // bar shows: an untouched selector displays the agent's current value (no
      // "inherit" here), so persist that, not an empty override that would
      // inherit a future default.
      const snapshot = await agentOptions.ensure()
      const { mode_id, config_values } = effectiveSelections(
        snapshot,
        modeId,
        configValues
      )
      // Capture friendly labels for the chosen agent/folder/mode/options so the
      // detail page renders names, not raw value ids — and keeps doing so if the
      // agent is later uninstalled or the folder removed.
      const folderName = folders.find((f) => f.id === folderId)?.name
      // If the saved agent is unavailable on this device, AgentSelector shows a
      // substitute via onFallback. That swap is display-only: persisting it would
      // silently change the automation's agent (and invalidate its per-agent
      // config) when the user only meant to edit, say, the name or schedule. So
      // unless the user explicitly chose another agent, keep the original agent
      // and its saved config — while still applying prompt/name/schedule edits.
      const fellBackToSubstitute =
        !userChoseAgentRef.current &&
        !!automation &&
        automation.agent_type !== agentType
      const persistedAgentType = fellBackToSubstitute
        ? automation.agent_type
        : agentType
      const label_snapshot = {
        agent_label: getAgentLabel(agentType) ?? agentType,
        ...(folderName ? { folder_label: folderName } : {}),
        ...snapshotLabels(snapshot, mode_id, config_values, booleanLabels),
      }

      // Enqueue-task automations never run in place: canonicalize the
      // session-only fields so the stored row can't carry a stale branch.
      const enqueue = action === "enqueue_task"
      const draft: AutomationDraft = {
        name: name.trim(),
        // Enable/disable lives on the detail header + row menu now; preserve an
        // existing automation's state and default new ones to enabled.
        enabled: automation?.enabled ?? true,
        trigger_kind: trigger,
        cron: trigger === "schedule" ? cron.trim() : null,
        timezone,
        agent_type: persistedAgentType,
        root_folder_id: folderId,
        isolation: enqueue ? "worktree_per_run" : isolation,
        branch:
          !enqueue && isolation === "shared_in_root" && branch.trim()
            ? branch.trim()
            : null,
        is_remote_branch:
          !enqueue && isolation === "shared_in_root" && branch.trim()
            ? isRemoteBranch
            : false,
        config: fellBackToSubstitute
          ? {
              // Preserve the original agent's saved config verbatim; only the
              // user-editable prompt is refreshed.
              action,
              prompt_blocks: blocks,
              display_text: displayText,
              mode_id: automation.config?.mode_id ?? null,
              config_values: automation.config?.config_values ?? {},
              label_snapshot:
                automation.config?.label_snapshot ?? label_snapshot,
            }
          : {
              action,
              prompt_blocks: blocks,
              display_text: displayText,
              mode_id,
              config_values,
              label_snapshot,
            },
      }
      await onSubmit(draft)
    } catch (e) {
      // A server-mode rejection is the parsed error body, not an `Error`; a bad
      // cron carries an i18n key for one of three localized sentences.
      setError(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-1 py-1">
      {onBackToTemplates ? (
        <button
          type="button"
          onClick={onBackToTemplates}
          className="-ml-1 inline-flex w-fit items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          {t("backToTemplates")}
        </button>
      ) : null}

      {/* Name — borderless title input */}
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder={t("namePlaceholder")}
        aria-label={t("name")}
        className="w-full bg-transparent text-lg font-semibold tracking-tight outline-none placeholder:font-normal placeholder:text-muted-foreground/50"
      />

      {/* Agent pill — above the composer box, as on the new-conversation screen */}
      <div className="flex">
        <AgentSelector
          defaultAgentType={agentType}
          onSelect={(a) => {
            // Switching agents changes the option universe — reset overrides.
            // 选回打开时的智能体：恢复这个自动化存着的模式和配置，不算改过（#1547）。
            userChoseAgentRef.current = true
            setAgentType(a)
            if (a === agentBaseline) {
              setModeId(initial.modeId)
              setConfigValues(JSON.parse(initial.configValues))
            } else {
              setModeId(null)
              setConfigValues({})
            }
          }}
          // A system substitution (saved agent unavailable) updates the type but
          // must NOT be treated as a user choice that wipes the saved config.
          onFallback={(a) => {
            setAgentType(a)
            if (!userChoseAgentRef.current) setAgentBaseline(a)
          }}
        />
      </div>

      {/* The real conversation composer (rich text + @-mentions) plus an inline
          config bottom bar, matching the new-conversation input. */}
      <div
        ref={composerBoxRef}
        // Clicking or tapping the box's blank chrome (padding, the dead space
        // below a short prompt, the config-bar gaps) focuses the editor at that
        // point — same affordance as the chat composer. Interactive controls,
        // badges and the editor surface exclude themselves via
        // NON_CHROME_SELECTOR; `codeg-composer-chrome` paints the text I-beam
        // over the dead space.
        {...chromeFocus}
        className="codeg-composer-chrome relative rounded-xl border border-input bg-background transition-colors focus-within:border-ring focus-within:ring-[3px] focus-within:ring-inset focus-within:ring-ring/50"
      >
        <ComposerInvocationsPopup inv={invocations} />
        <RichComposer
          ref={editorRef}
          defaultText={draft0?.prompt ?? automation?.config?.display_text ?? ""}
          placeholder={t("promptPlaceholder")}
          ariaLabel={t("prompt")}
          referenceSearch={referenceSearch}
          mentionUiLabels={mentionUiLabels}
          tabLabels={referenceGroupLabels}
          mentionAnchorRef={composerBoxRef}
          knownInvocations={invocations.knownInvocations}
          onChange={(text) => {
            setPrompt(text)
            invocations.detect()
          }}
          isExternalMenuOpen={invocations.isOpen}
          onExternalMenuKeyDown={invocations.onKeyDown}
          className="max-h-[18rem] min-h-[7.5rem]"
        />
        <div className="px-2 pb-2 pt-1">
          <AgentConfigSection
            agentType={agentOptions.snapshotAgentType}
            snapshot={agentOptions.snapshot}
            loading={agentOptions.loading}
            stale={!agentOptions.current}
            error={agentOptions.error}
            errorKind={agentOptions.errorKind}
            errorAgentType={agentOptions.errorAgentType}
            onReload={agentOptions.reload}
            modeId={modeId}
            configValues={configValues}
            layout="inline"
            onModeChange={setModeId}
            onConfigChange={(optionId, valueId) =>
              setConfigValues((prev) => {
                const next = { ...prev }
                if (valueId === null) delete next[optionId]
                else next[optionId] = valueId
                return next
              })
            }
          />
        </div>
      </div>

      {/* Action — what a fire does: launch a session (legacy) or enqueue a
          task on the folder's board. */}
      <div className="flex flex-col gap-2">
        <h3 className="text-[0.6875rem] font-medium uppercase tracking-wide text-muted-foreground">
          {t("sectionAction")}
        </h3>
        <div
          role="group"
          aria-label={t("sectionAction")}
          className="inline-flex w-fit rounded-lg border border-border bg-card/40 p-0.5"
        >
          {(
            [
              { value: "launch_session", label: t("actionLaunchSession") },
              { value: "enqueue_task", label: t("actionEnqueueTask") },
            ] as Array<{ value: AutomationAction; label: string }>
          ).map((opt) => (
            <button
              key={opt.value}
              type="button"
              aria-pressed={action === opt.value}
              onClick={() => {
                setAction(opt.value)
                // The board only accepts project roots; drop a now-invalid
                // folder selection instead of saving a doomed draft.
                if (
                  opt.value === "enqueue_task" &&
                  folderId != null &&
                  !projectFolders.some((f) => f.id === folderId)
                ) {
                  setFolderId(projectFolders[0]?.id ?? null)
                  setBranch("")
                  setIsRemoteBranch(false)
                }
              }}
              className={cn(
                "rounded-md px-3 py-1 text-xs font-medium transition-colors",
                action === opt.value
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {opt.label}
            </button>
          ))}
        </div>
        {action === "enqueue_task" ? (
          <p className="text-xs text-muted-foreground">
            {t("actionEnqueueTaskHint")}
          </p>
        ) : null}
      </div>

      {/* Target — where the run happens: workspace folder, isolation, branch. */}
      <div className="flex flex-col gap-2">
        <h3 className="text-[0.6875rem] font-medium uppercase tracking-wide text-muted-foreground">
          {t("sectionTarget")}
        </h3>
        <div className="flex flex-wrap items-center gap-2">
          <FolderSelect
            variant="field"
            folders={selectableFolders}
            value={folderId}
            // A branch belongs to a specific repo, so switching folders must drop
            // the previous folder's branch (else it'd be saved against the new
            // one). Done in this user-action handler, not a folderId effect, so
            // the initial hydrate/backfill never wipes a seeded branch on edit.
            onChange={(id) => {
              setFolderId(id)
              setBranch("")
              setIsRemoteBranch(false)
            }}
            placeholder={t("folderPlaceholder")}
            title={t("folder")}
          />

          {/* A worktree run gets its own fresh tree, so a branch only applies to
              the shared-folder case — the picker shows there and the checkbox
              sits after it. Ticking the checkbox switches to worktree isolation
              and hides the picker. Enqueued tasks mint their own worktree in
              the work-task engine, so neither control applies. */}
          {action === "launch_session" && isolation === "shared_in_root" ? (
            <BranchPicker
              folderPath={folderPath}
              value={branch}
              onChange={(b, isRemote) => {
                setBranch(b)
                setIsRemoteBranch(isRemote)
              }}
              placeholder={t("branchPlaceholder")}
              defaultLabel={t("branchDefault")}
              disabled={folderId == null}
              // shared_in_root checks the branch out in the root tree, which
              // can't track a remote-only branch — the backend rejects that
              // combination, so don't offer it here.
              allowRemote={false}
            />
          ) : null}

          {action === "launch_session" ? (
            <Label className="h-7 text-xs font-normal text-muted-foreground">
              <Checkbox
                checked={isolation === "worktree_per_run"}
                onCheckedChange={(v) =>
                  setIsolation(
                    v === true ? "worktree_per_run" : "shared_in_root"
                  )
                }
              />
              {t("isolationWorktree")}
            </Label>
          ) : null}
        </div>
        {/* Running in the folder shares the user's working tree (and any
            concurrent shared run); surface that trade-off where it's chosen. */}
        {action === "launch_session" && isolation === "shared_in_root" ? (
          <p className="text-xs text-muted-foreground">
            {t("isolationSharedCaveat")}
          </p>
        ) : null}
      </div>

      {/* Trigger — manual vs scheduled, with the schedule details folded in. */}
      <div className="flex flex-col gap-2">
        <h3 className="text-[0.6875rem] font-medium uppercase tracking-wide text-muted-foreground">
          {t("trigger")}
        </h3>
        <div
          role="group"
          aria-label={t("trigger")}
          className="inline-flex w-fit rounded-lg border border-border bg-card/40 p-0.5"
        >
          {(
            [
              { value: "schedule", label: t("triggerSchedule") },
              { value: "manual", label: t("triggerManual") },
            ] as Array<{ value: AutomationTriggerKind; label: string }>
          ).map((opt) => (
            <button
              key={opt.value}
              type="button"
              aria-pressed={trigger === opt.value}
              onClick={() => setTrigger(opt.value)}
              className={cn(
                "rounded-md px-3 py-1 text-xs font-medium transition-colors",
                trigger === opt.value
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {opt.label}
            </button>
          ))}
        </div>

        {trigger === "schedule" ? (
          <div className="flex flex-col gap-2 rounded-lg border border-border bg-card/40 p-3">
            <div className="flex flex-wrap gap-1.5">
              {CRON_PRESETS.map((p) => (
                <Button
                  key={p.key}
                  type="button"
                  size="sm"
                  variant={cron === p.cron ? "default" : "outline"}
                  onClick={() => setCron(p.cron)}
                >
                  {t(p.key)}
                </Button>
              ))}
            </div>
            <div className="flex items-center gap-1.5">
              <Input
                value={cron}
                onChange={(e) => setCron(e.target.value)}
                placeholder={t("cronPlaceholder")}
                aria-label={t("cron")}
                className="flex-1 font-mono"
              />
              <Button
                type="button"
                variant="outline"
                size="icon"
                onClick={() => setCronBuilderOpen(true)}
                aria-label={t("cronOpenBuilder")}
                title={t("cronOpenBuilder")}
              >
                <Wand2 className="size-4" aria-hidden="true" />
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <span>
                {t("nextRun")}:{" "}
                {nextRun ? new Date(nextRun).toLocaleString() : "—"}
                {nextRunError ? (
                  <span className="text-destructive" role="status">
                    {" "}
                    {nextRunError}
                  </span>
                ) : null}
              </span>
              <span className="text-muted-foreground/40" aria-hidden="true">
                ·
              </span>
              {/* Timezone is auto-detected from this device and shown read-only;
                  it still drives the next-run preview and the cron builder. */}
              <span
                className="inline-flex items-center gap-1"
                title={t("timezone")}
              >
                <Globe className="size-3 shrink-0" aria-hidden="true" />
                <span className="font-mono">{timezone}</span>
              </span>
            </div>
          </div>
        ) : null}
      </div>

      <CronBuilderDialog
        open={cronBuilderOpen}
        onOpenChange={setCronBuilderOpen}
        cron={cron}
        timezone={timezone}
        onApply={setCron}
      />

      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}

      <div className="mt-1 flex justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          onClick={onCancel}
          disabled={saving}
        >
          {t("cancel")}
        </Button>
        <Button
          type="button"
          onClick={submit}
          disabled={saving || folderPathResolving}
        >
          {t("save")}
        </Button>
      </div>
    </div>
  )
}
