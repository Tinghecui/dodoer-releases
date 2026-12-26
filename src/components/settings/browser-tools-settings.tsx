"use client"

/**
 * The two switches that decide what an agent may do with the built-in
 * browser: read and drive it, and — inside that — run its own code on a page.
 * They sat among the in-conversation tools on the Collaboration page until
 * the settings were filed by what they govern; only the place moved. The
 * endpoint and the stored keys (`browser_tools.*`) are the same, and the
 * status-bar codeg-mcp popover still carries both.
 *
 * Kept by the server, unlike the rest of this page, hence the badge and the
 * Save bar. The two are one record written whole, so a load that failed locks
 * them: saving one would store the other's default.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { ScopeMarkLine } from "@/components/settings/scope-mark"
import { SettingCard, SettingRow } from "@/components/shared/setting-card"
import {
  SettingsError,
  SettingsSaveBar,
} from "@/components/shared/settings-section"
import { Switch } from "@/components/ui/switch"
import {
  AGENT_TOOLS_NAMESPACE,
  AGENT_TOOL_GROUPS,
  agentToolHintKey,
} from "@/lib/agent-tool-groups"
import {
  getBrowserToolsSettings,
  setBrowserToolsSettings,
  type BrowserToolsSettings,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { isDesktop, subscribe } from "@/lib/platform"
import { BROWSER_TOOLS_SETTINGS_CHANGED_EVENT } from "@/lib/types"

/** Mirrors the Rust-side defaults: both ship off. */
const DEFAULTS: BrowserToolsSettings = { enabled: false, eval: false }

const ROWS = [
  { key: "enabled", slug: "browser", id: "agent-tools-browser" },
  { key: "eval", slug: "browser_eval", id: "agent-tools-browser-eval" },
] as const satisfies ReadonlyArray<{
  key: keyof BrowserToolsSettings
  slug: string
  id: string
}>

export function BrowserToolsSettingsSection() {
  // Save、读取失败这些话和「会话内工具」那一节共用
  const t = useTranslations("AgentToolsSettings")
  const tools = useTranslations(AGENT_TOOLS_NAMESPACE)
  const tNav = useTranslations("SettingsShell.nav")
  const [values, setValues] = useState<BrowserToolsSettings>(DEFAULTS)
  // Last known-good values; the diff against `values` is what Save acts on.
  const [baseline, setBaseline] = useState<BrowserToolsSettings>(DEFAULTS)
  // What is stored is known: from the load, or from a broadcast.
  const [known, setKnown] = useState(false)
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const baselineRef = useRef(baseline)
  useEffect(() => {
    baselineRef.current = baseline
  }, [baseline])
  // A broadcast that lands during the load is newer than what it read.
  const told = useRef(false)

  useEffect(() => {
    let cancelled = false
    getBrowserToolsSettings()
      .then((stored) => {
        if (cancelled || told.current) return
        setValues(stored)
        setBaseline(stored)
        setKnown(true)
      })
      .catch((err: unknown) => {
        if (!cancelled && !told.current) setLoadError(toErrorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [])

  /**
   * Converge on a write made elsewhere (the popover writes one key, this form
   * the pair): a switch the user has not moved follows it, one they have keeps
   * their pending value. Without it, saving would revert the other's change.
   */
  useEffect(() => {
    let disposed = false
    let unsubscribe: (() => void) | undefined
    void subscribe<BrowserToolsSettings>(
      BROWSER_TOOLS_SETTINGS_CHANGED_EVENT,
      (remote) => {
        const base = baselineRef.current
        told.current = true
        setKnown(true)
        setLoadError(null)
        setValues((prev) => ({
          enabled:
            prev.enabled === base.enabled ? remote.enabled : prev.enabled,
          eval: prev.eval === base.eval ? remote.eval : prev.eval,
        }))
        setBaseline({ enabled: remote.enabled, eval: remote.eval })
      }
    )
      .then((fn) => {
        if (disposed) fn()
        else unsubscribe = fn
      })
      // Transport not ready is not a reason to break the form; it just means
      // this window keeps whatever it loaded.
      .catch(() => {})
    return () => {
      disposed = true
      unsubscribe?.()
    }
  }, [])

  const dirty =
    values.enabled !== baseline.enabled || values.eval !== baseline.eval

  const save = useCallback(async () => {
    setSaving(true)
    try {
      const applied = await setBrowserToolsSettings({
        enabled: values.enabled,
        // What the row shows while the group is off, sent as what it shows.
        // The backend drops it too; agreeing with it here is what keeps the
        // switch from springing back on after a save.
        eval: values.eval && values.enabled,
      })
      setValues(applied)
      setBaseline(applied)
      toast.success(t("saved"))
    } catch (err) {
      toast.error(t("saveFailed"), { description: toErrorMessage(err) })
    } finally {
      setSaving(false)
    }
  }, [values, t])

  return (
    <section className="space-y-2">
      {loadError && (
        <SettingsError>{t("loadFailed", { detail: loadError })}</SettingsError>
      )}
      <ScopeMarkLine kind="account" className="px-3">
        <h2 className="text-sm font-semibold">{tNav("agents")}</h2>
      </ScopeMarkLine>
      <SettingCard>
        {ROWS.map((row) => {
          const meta = AGENT_TOOL_GROUPS[row.slug]
          if (!meta) return null
          // Running code means nothing while the browser is off: shown off
          // and not touchable until it is on.
          const available = row.key === "enabled" || values.enabled
          return (
            <SettingRow
              key={row.key}
              icon={meta.icon}
              title={tools(meta.label)}
              description={tools(
                agentToolHintKey(row.slug, isDesktop()) ?? meta.hint
              )}
              htmlFor={row.id}
              control={
                <Switch
                  id={row.id}
                  checked={values[row.key] && available}
                  onCheckedChange={(next) =>
                    setValues((prev) => ({ ...prev, [row.key]: next }))
                  }
                  // Not while a save is on its way: its answer replaces both.
                  disabled={!known || saving || !available}
                />
              }
            />
          )
        })}
      </SettingCard>
      <SettingsSaveBar
        onSave={() => void save()}
        saving={saving}
        disabled={!known || !dirty}
        label={t("save")}
        savingLabel={t("saving")}
      />
    </section>
  )
}
