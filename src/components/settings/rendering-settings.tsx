"use client"

import { useCallback, useEffect, useState } from "react"
import { Cpu, RefreshCw } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import {
  SettingsError,
  SettingsSection,
} from "@/components/shared/settings-section"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { usePlatform } from "@/hooks/use-platform"
import {
  getSystemRenderingSettings,
  updateSystemRenderingSettings,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { isDesktop } from "@/lib/platform"
import { getActiveRemoteConnectionId } from "@/lib/transport"
import { relaunchApp } from "@/lib/updater"

// Captured the first time the section loads: represents the value the running
// webview process was launched with. Survives settings-shell remounts so the
// "Restart now" banner doesn't vanish if the user navigates away and back
// without restarting.
let processStartDisableHwAccel: boolean | null = null

/** 「关闭硬件加速」：在「系统」页，原来在「常规」。 */
export function RenderingSettingsSection() {
  const t = useTranslations("GeneralSettings")
  const { isWindows, isLinux } = usePlatform()

  // Rendering settings are a local Tauri preference (preferences.json). They
  // are only meaningful when the active transport is the local Tauri shell —
  // remote workspace windows route every API call to a remote web server,
  // which deliberately does not expose this endpoint.
  //
  // Windows (WebView2) and Linux (WebKitGTK) each expose an env knob the
  // backend can flip at startup. macOS (WKWebView) exposes none, so showing a
  // switch that cannot do anything there would be a lie.
  const visible =
    isDesktop() &&
    getActiveRemoteConnectionId() === null &&
    (isWindows || isLinux)

  // null: not read yet
  const [disabled, setDisabled] = useState<boolean | null>(null)
  const [persisted, setPersisted] = useState<boolean | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!visible) return
    let cancelled = false
    getSystemRenderingSettings()
      .then((settings) => {
        const value = settings.disable_hardware_acceleration
        processStartDisableHwAccel ??= value
        if (cancelled) return
        setDisabled(value)
        setPersisted(value)
      })
      .catch((err) => {
        console.error("[Settings] load rendering settings failed:", err)
        if (!cancelled) setLoadError(toErrorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [visible])

  const save = useCallback(
    async (next: boolean, prev: boolean) => {
      setSaving(true)
      try {
        const result = await updateSystemRenderingSettings({
          disable_hardware_acceleration: next,
        })
        setDisabled(result.disable_hardware_acceleration)
        setPersisted(result.disable_hardware_acceleration)
      } catch (err) {
        setDisabled(prev)
        toast.error(t("renderingSaveFailed", { message: toErrorMessage(err) }))
      } finally {
        setSaving(false)
      }
    },
    [t]
  )

  const restartNow = useCallback(async () => {
    try {
      await relaunchApp()
    } catch (err) {
      toast.error(t("restartFailed", { message: toErrorMessage(err) }))
    }
  }, [t])

  if (!visible || (disabled === null && loadError === null)) return null

  return (
    // Titled by the option, not by the category it belongs to: the switch
    // turns acceleration *off*, so labelling it "Rendering" would read as the
    // opposite of what it does.
    <SettingsSection
      icon={Cpu}
      title={t("disableHardwareAcceleration")}
      description={t("renderingDescription")}
      htmlFor="disable-hardware-acceleration"
      control={
        <Switch
          id="disable-hardware-acceleration"
          checked={disabled === true}
          disabled={saving || disabled === null}
          onCheckedChange={(next) => {
            const prev = disabled === true
            setDisabled(next)
            void save(next, prev)
          }}
        />
      }
    >
      {loadError !== null && (
        <SettingsError>{t("loadFailed", { message: loadError })}</SettingsError>
      )}
      {persisted !== null && persisted !== processStartDisableHwAccel && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs">
          <span className="min-w-0 text-muted-foreground">
            {t("restartRequired")}
          </span>
          <Button
            type="button"
            size="sm"
            className="shrink-0"
            onClick={() => void restartNow()}
            disabled={saving}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t("restartNow")}
          </Button>
        </div>
      )}
    </SettingsSection>
  )
}
