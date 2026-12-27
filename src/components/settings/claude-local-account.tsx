"use client"

// Which Claude runs, how it signs in and which models it uses, where no
// CoTeam account decides that. Every field is one variable of the settings
// (`claude-settings-card.tsx` saves them); the provider binding is not.

import { useState } from "react"
import { AlertCircle, Eye, EyeOff } from "lucide-react"
import { useTranslations } from "next-intl"

import {
  CLAUDE_MODEL_FIELDS,
  EnvValueInput,
} from "@/components/settings/claude-env-table"
import { NoModelProviderHint } from "@/components/settings/no-model-provider-hint"
import { ModelIdInputWithFetch } from "@/components/settings/provider-models"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { ProviderModelsState } from "@/hooks/use-provider-models"
import type { ClaudeSettingsView } from "@/lib/claude-settings-api"
import {
  draftedValue,
  withEnvChange,
  withoutEnvChanges,
  type ClaudeAuthMode,
  type ClaudeDraft,
} from "@/lib/claude-settings-draft"
import {
  parseClaudeProviderModel,
  type ClaudeCcrStatus,
  type ClaudeProviderModel,
  type ModelProviderInfo,
  type OwnEndpoint,
} from "@/lib/types"
import { cn } from "@/lib/utils"

export const CLAUDE_BASE_URL = "ANTHROPIC_BASE_URL"
/** What signs a request, in the order Claude Code prefers them. */
const KEY_NAMES = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"] as const
const LAUNCH_NAMES = ["CLAUDE_CODE_EXECUTABLE", "CLAUDE_CONFIG_DIR"] as const
const LAUNCHERS = ["official", "ccr"] as const
const MODEL_NAMES = CLAUDE_MODEL_FIELDS.map((field) => field.name)

const PROVIDER_MODEL_KEYS: Record<
  (typeof MODEL_NAMES)[number],
  Exclude<keyof ClaudeProviderModel, "pickerModels">
> = {
  ANTHROPIC_MODEL: "main",
  ANTHROPIC_REASONING_MODEL: "reasoning",
  ANTHROPIC_DEFAULT_HAIKU_MODEL: "haiku",
  ANTHROPIC_DEFAULT_SONNET_MODEL: "sonnet",
  ANTHROPIC_DEFAULT_OPUS_MODEL: "opus",
  ANTHROPIC_DEFAULT_FABLE_MODEL: "fable",
  ANTHROPIC_CUSTOM_MODEL_OPTION: "customOption",
  ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: "customOptionName",
  ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION: "customOptionDescription",
}

const MODEL_PLACEHOLDERS: Record<(typeof MODEL_NAMES)[number], string> = {
  ANTHROPIC_MODEL: "claude-sonnet-5-5",
  ANTHROPIC_REASONING_MODEL: "claude-opus-5-5",
  ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-5-5",
  ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5",
  ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5",
  ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-fable-5-2",
  ANTHROPIC_CUSTOM_MODEL_OPTION: "my-gateway/claude-opus-5-5",
  ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: "Gateway Opus",
  ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION: "Routed via custom gateway",
}

/** The launcher the drafted environment starts. */
export function usesCcrLauncher(
  view: ClaudeSettingsView,
  draft: ClaudeDraft
): boolean {
  const executable = draftedValue(view, draft, "CLAUDE_CODE_EXECUTABLE") ?? ""
  return executable.split(/[\\/]/).pop() === "ccr"
}

/** The variable the key is in: the one that is set, else the usual one. */
export function claudeKeyName(
  view: ClaudeSettingsView,
  draft: ClaudeDraft
): (typeof KEY_NAMES)[number] {
  return (
    KEY_NAMES.find((name) => draftedValue(view, draft, name)) ??
    KEY_NAMES.find((name) => draft.env.has(name)) ??
    KEY_NAMES[0]
  )
}

/** How Claude Code signs in, as drafted. */
export function draftedAuthMode(
  view: ClaudeSettingsView,
  draft: ClaudeDraft,
  savedProviderId: number | null
): ClaudeAuthMode {
  if (draft.authMode) return draft.authMode
  if (savedProviderId != null) return "model_provider"
  const set = [CLAUDE_BASE_URL, ...KEY_NAMES].some((name) =>
    draftedValue(view, draft, name)
  )
  return set ? "custom" : "official_subscription"
}

/** The variables this section has a field for: the table leaves them out. */
export function localAccountNames(
  view: ClaudeSettingsView,
  draft: ClaudeDraft
): string[] {
  return [
    ...(usesCcrLauncher(view, draft) ? LAUNCH_NAMES : []),
    CLAUDE_BASE_URL,
    claudeKeyName(view, draft),
    ...MODEL_NAMES,
  ]
}

export function ClaudeLocalAccount({
  view,
  draft,
  onDraftChange,
  ccrStatus,
  providers,
  savedProviderId,
  ownEndpoint,
  modelsState,
}: {
  view: ClaudeSettingsView
  draft: ClaudeDraft
  onDraftChange: (update: (draft: ClaudeDraft) => ClaudeDraft) => void
  /** `null` until the machine was looked at. */
  ccrStatus: ClaudeCcrStatus | null
  providers: readonly ModelProviderInfo[]
  savedProviderId: number | null
  /** The user's address and models from before that provider was bound. */
  ownEndpoint: OwnEndpoint | null
  modelsState: ProviderModelsState | null
}) {
  const t = useTranslations("AcpAgentSettings")
  const [showKey, setShowKey] = useState(false)
  const ccr = usesCcrLauncher(view, draft)
  const authMode = draftedAuthMode(view, draft, savedProviderId)
  // A bound provider decides these; the relay goes past it.
  const bound = authMode === "model_provider" && !ccr
  const providerId = draft.authMode ? draft.providerId : savedProviderId
  /** The provider just picked: what the settings will hold once it is saved.
   *  One that is bound already is in them. */
  const picked =
    bound && draft.authMode
      ? (providers.find((one) => one.id === providerId) ?? null)
      : undefined
  const pickedModels = parseClaudeProviderModel(picked?.model ?? null)
  const keyName = claudeKeyName(view, draft)
  const valueOf = (name: string, fromProvider: string | undefined) =>
    (picked === undefined ? draftedValue(view, draft, name) : fromProvider) ??
    ""

  const set = (name: string, value: string) =>
    onDraftChange((draft) =>
      withEnvChange(
        view,
        draft,
        value ? { action: "set", name, value } : { action: "remove", name }
      )
    )

  const pickLauncher = (launcher: string) => {
    if (!ccrStatus) return
    const values = [ccrStatus.executable, ccrStatus.config_dir]
    onDraftChange((draft) =>
      LAUNCH_NAMES.reduce(
        (next, name, i) =>
          withEnvChange(
            view,
            next,
            launcher === "ccr"
              ? { action: "set", name, value: values[i] }
              : { action: "remove", name }
          ),
        draft
      )
    )
  }

  /** A bound provider's variables are in the settings: the user's own from
   *  before take their place, and what there was none of goes. */
  const withOwn = (draft: ClaudeDraft, names: readonly string[]) =>
    names.reduce((next, name) => {
      const value = ownEndpoint?.env[name]
      return withEnvChange(
        view,
        next,
        value ? { action: "set", name, value } : { action: "remove", name }
      )
    }, draft)

  const pickAuthMode = (mode: ClaudeAuthMode) =>
    onDraftChange((draft) => {
      const account = [CLAUDE_BASE_URL, ...KEY_NAMES]
      let next = withoutEnvChanges(draft, account)
      const unbinds = savedProviderId != null && mode !== "model_provider"
      if (
        unbinds &&
        draftedAuthMode(view, draft, savedProviderId) === "model_provider"
      ) {
        next = withOwn(next, MODEL_NAMES)
      }
      if (mode === "official_subscription") {
        for (const name of account) {
          next = withEnvChange(view, next, { action: "remove", name })
        }
      } else if (unbinds) {
        next = withOwn(next, [CLAUDE_BASE_URL])
        // The binding writes this one; a key of the user's is stored under it.
        const [name] = KEY_NAMES
        const kept = view.env.some(
          (row) => row.name === name && row.hidden != null
        )
        next = withEnvChange(view, next, {
          action: kept ? "useStored" : "remove",
          name,
        })
      }
      if (mode !== "model_provider") {
        return { ...next, authMode: mode, providerId: null }
      }
      // The provider's models take the place of these.
      next = withoutEnvChanges(next, MODEL_NAMES)
      const saved = providers.find((one) => one.id === savedProviderId)
      const pick = saved ?? providers[0]
      return { ...next, authMode: mode, providerId: pick?.id ?? null }
    })

  return (
    <div
      data-testid="claude-local-account"
      className="space-y-3 rounded-xl border border-border/70 bg-muted/40 p-3"
    >
      <div className="space-y-2">
        <label className="block text-xs font-medium">
          {t("claude.launcher.title")}
        </label>
        <RadioGroup
          value={ccr ? "ccr" : "official"}
          onValueChange={pickLauncher}
          disabled={!ccrStatus}
          className="grid-cols-2"
          aria-label={t("claude.launcher.title")}
        >
          {LAUNCHERS.map((launcher) => {
            // A missing wrapper only blocks switching to it.
            const disabled = launcher === "ccr" && !ccrStatus?.installed && !ccr
            return (
              <label
                key={launcher}
                className={cn(
                  "flex items-center gap-2 rounded-md border p-2.5 text-2xs",
                  disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
                  (launcher === "ccr") === ccr
                    ? "border-primary bg-primary/5"
                    : "border-input"
                )}
              >
                <RadioGroupItem value={launcher} disabled={disabled} />
                <span className="font-medium text-foreground">
                  {t(`claude.launcher.${launcher}`)}
                </span>
              </label>
            )
          })}
        </RadioGroup>
        {ccrStatus && !ccrStatus.installed && (
          <CcrMissing path={ccrStatus.executable} selected={ccr} />
        )}
      </div>

      {/* The relay signs in by itself, and an address stored for the other
          launcher is not in the view until that one is in use. */}
      {!ccr && !view.relay && (
        <>
          <div className="space-y-1.5">
            <label className="text-2xs text-muted-foreground">
              {t("claude.authMode")}
            </label>
            <Select
              value={authMode}
              onValueChange={(mode) => pickAuthMode(mode as ClaudeAuthMode)}
            >
              <SelectTrigger
                className="w-full"
                aria-label={t("claude.authMode")}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="start">
                <SelectItem value="official_subscription">
                  {t("authModeOfficialSubscription")}
                </SelectItem>
                <SelectItem value="custom">
                  {t("authModeCustomEndpoint")}
                </SelectItem>
                <SelectItem value="model_provider">
                  {t("authModeModelProvider")}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
          {bound && (
            <div className="space-y-1.5">
              <label className="text-2xs text-muted-foreground">
                {t("selectModelProvider")}
              </label>
              {providers.length > 0 ? (
                <Select
                  value={providerId != null ? String(providerId) : ""}
                  onValueChange={(id) =>
                    onDraftChange((draft) => ({
                      ...withoutEnvChanges(draft, MODEL_NAMES),
                      authMode: "model_provider",
                      providerId: Number(id),
                    }))
                  }
                >
                  <SelectTrigger
                    className="w-full"
                    aria-label={t("selectModelProvider")}
                  >
                    <SelectValue placeholder={t("selectModelProvider")} />
                  </SelectTrigger>
                  <SelectContent align="start">
                    {providers.map((one) => (
                      <SelectItem key={one.id} value={String(one.id)}>
                        {one.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <NoModelProviderHint agentType="claude_code" />
              )}
            </div>
          )}
          {authMode !== "official_subscription" && (
            <>
              <div className="space-y-1.5">
                <label className="text-2xs text-muted-foreground">
                  API URL
                </label>
                <Input
                  aria-label="API URL"
                  readOnly={bound}
                  value={valueOf(CLAUDE_BASE_URL, picked?.api_url)}
                  onChange={(event) => set(CLAUDE_BASE_URL, event.target.value)}
                  placeholder="https://api.example.com"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-2xs text-muted-foreground">
                  API Key
                </label>
                <div className="flex items-center gap-2">
                  <EnvValueInput
                    name={keyName}
                    aria-label="API Key"
                    readOnly={bound}
                    reveal={showKey}
                    value={valueOf(keyName, picked?.api_key)}
                    onChange={(value) => set(keyName, value)}
                    placeholder="sk-..."
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    title={t(
                      showKey ? "actions.hideApiKey" : "actions.showApiKey"
                    )}
                    onClick={() => setShowKey(!showKey)}
                  >
                    {showKey ? (
                      <EyeOff className="h-3.5 w-3.5" />
                    ) : (
                      <Eye className="h-3.5 w-3.5" />
                    )}
                  </Button>
                </div>
              </div>
            </>
          )}
        </>
      )}

      <div className="grid gap-3 md:grid-cols-2">
        {CLAUDE_MODEL_FIELDS.map(({ name, label }) => {
          const title = t(`claude.${label}`)
          return (
            <div
              key={name}
              className={cn(
                "space-y-1.5",
                name === "ANTHROPIC_CUSTOM_MODEL_OPTION" && "md:col-span-2"
              )}
            >
              <label className="text-2xs text-muted-foreground">{title}</label>
              <ModelIdInputWithFetch
                aria-label={title}
                readOnly={bound}
                value={valueOf(name, pickedModels[PROVIDER_MODEL_KEYS[name]])}
                onChange={(value) => set(name, value)}
                // The last two are a name and a description, not a model.
                state={/_(NAME|DESCRIPTION)$/.test(name) ? null : modelsState}
                placeholder={bound ? undefined : MODEL_PLACEHOLDERS[name]}
              />
            </div>
          )
        })}
      </div>
    </div>
  )
}

/** ccr is what sessions start, or could, and it is not on this machine. */
export function CcrMissing({
  path,
  selected,
}: {
  path: string
  selected: boolean
}) {
  const t = useTranslations("AcpAgentSettings.claude.launcher")
  return (
    <p
      className={cn(
        "flex items-start gap-1 text-2xs break-all",
        selected
          ? "text-yellow-600 dark:text-yellow-500"
          : "text-muted-foreground"
      )}
    >
      {selected && <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" />}
      {t(selected ? "ccrMissingSelected" : "ccrMissing", { path })}
    </p>
  )
}
