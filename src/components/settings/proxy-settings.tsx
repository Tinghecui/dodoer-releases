"use client"

import { useCallback, useEffect, useState, type ReactNode } from "react"
import { RotateCw, Wifi } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useHideDesktopOnly } from "@/hooks/use-hide-desktop-only"
import { getSystemProxySettings, updateSystemProxySettings } from "@/lib/api"
import {
  extractAppCommandError,
  toErrorMessage,
  toLocalizedErrorMessage,
  type AppErrorTranslator,
} from "@/lib/app-error"

const PROXY_EXAMPLE = "http://127.0.0.1:7890"
// 后端报「代理地址非法」时带的 i18n key（app_error.rs 的 PROXY_I18N_KEY_INVALID_URL）。
const PROXY_INVALID_URL_I18N_KEY = "systemProxy.error.invalidUrl"
// Written exactly as the backend stores the list — comma-separated, no spaces —
// so the example, the placeholder and the saved value all read the same.
const PROXY_BYPASS_EXAMPLE = "git.example.com,.example.org,192.168.1.10"

// A value in a hint, set apart from the prose so its punctuation is not read
// as the sentence's. `dir="ltr"` keeps it intact in Arabic, where the leading
// `.` of `.example.com` would otherwise move to the far end.
const hintLiteral = (chunks: ReactNode) => (
  <code dir="ltr" className="rounded bg-muted px-1 font-mono break-words">
    {chunks}
  </code>
)

/**
 * 「网络代理」：在「终端和网络」页，原来在「系统」。手机布局不显示（#1335）。
 */
export function ProxySettingsSection() {
  return useHideDesktopOnly() ? null : <ProxyCard />
}

function ProxyCard() {
  const t = useTranslations("SystemSettings")
  const tRoot = useTranslations()

  // `ready`：读到过存着的代理。没读到之前卡片里是占位的空值，不能存
  const [ready, setReady] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [enabled, setEnabled] = useState(false)
  const [proxyUrl, setProxyUrl] = useState("")
  const [proxyUrlError, setProxyUrlError] = useState<string | null>(null)
  const [noProxy, setNoProxy] = useState("")

  // Never rejects: a failed read is shown on the card, with a retry.
  const load = useCallback(async () => {
    try {
      const settings = await getSystemProxySettings()
      setEnabled(settings.enabled)
      setProxyUrl(settings.proxy_url ?? "")
      setNoProxy(settings.no_proxy ?? "")
      setLoadError(null)
      setReady(true)
    } catch (err) {
      setLoadError(toErrorMessage(err))
      console.error("[Settings] load proxy settings failed:", err)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const saveProxySettings = useCallback(
    async (
      nextEnabled: boolean,
      nextProxyUrl: string,
      nextNoProxy: string,
      previousEnabled: boolean
    ) => {
      if (nextEnabled && !nextProxyUrl.trim()) return
      // The fields hold placeholders, not the stored proxy, until a read
      // succeeds; a blur can still reach here, so refuse it too.
      if (!ready) return

      setSaving(true)
      try {
        const next = await updateSystemProxySettings({
          enabled: nextEnabled,
          proxy_url: nextProxyUrl.trim() || null,
          no_proxy: nextNoProxy.trim() || null,
        })
        setEnabled(next.enabled)
        setProxyUrl(next.proxy_url ?? "")
        setNoProxy(next.no_proxy ?? "")
      } catch (err) {
        // 没存进去：勾选框退回保存前的样子，和刷新后读到的一致。
        setEnabled(previousEnabled)
        const message = toLocalizedErrorMessage(
          err,
          tRoot as unknown as AppErrorTranslator
        )
        // 地址不对就在地址框下面直接说，不只靠右下角一闪而过的提示。
        if (
          extractAppCommandError(err)?.i18n_key === PROXY_INVALID_URL_I18N_KEY
        ) {
          setProxyUrlError(message)
        }
        toast.error(t("saveFailed", { message }))
      } finally {
        setSaving(false)
      }
    },
    [ready, t, tRoot]
  )

  // Without the saved proxy the card holds `enabled: false` and empty fields,
  // and every control here saves the whole card on change or blur — one
  // stray click would overwrite the real proxy. Lock it until a load succeeds.
  const proxyLocked = saving || !ready

  // 第一次读回来之前不画：先画一张空卡片，会被当成「没设代理」
  if (!ready && loadError === null) return null

  return (
    <section className="rounded-xl border bg-card p-4 space-y-4">
      <div className="flex items-center gap-2">
        <Wifi className="h-4 w-4 text-muted-foreground" />
        <h2 className="text-sm font-semibold">{t("proxyTitle")}</h2>
      </div>

      <p className="text-xs text-muted-foreground leading-5">
        {t("proxyDescription")}
      </p>

      {loadError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-md border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-red-400"
        >
          <span className="min-w-0 break-words">
            {t("loadFailed", { message: loadError })}
          </span>
          <Button
            size="sm"
            variant="outline"
            className="shrink-0"
            onClick={() => void load()}
          >
            <RotateCw className="h-3.5 w-3.5" />
            {t("retry")}
          </Button>
        </div>
      )}

      <label className="inline-flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={enabled}
          disabled={proxyLocked}
          onChange={(event) => {
            const next = event.target.checked
            if (next && !proxyUrl.trim()) {
              setProxyUrlError(t("proxyRequired"))
              return
            }
            setProxyUrlError(null)
            setEnabled(next)
            saveProxySettings(next, proxyUrl, noProxy, enabled)
          }}
        />
        {t("enableProxy")}
      </label>

      <div className="space-y-2">
        <label className="text-xs font-medium text-muted-foreground">
          {t("proxyAddress")}
        </label>
        <Input
          value={proxyUrl}
          onChange={(event) => {
            setProxyUrl(event.target.value)
            if (event.target.value.trim()) setProxyUrlError(null)
          }}
          onBlur={() => {
            if (enabled && !proxyUrl.trim()) {
              setProxyUrlError(t("proxyRequired"))
              return
            }
            setProxyUrlError(null)
            saveProxySettings(enabled, proxyUrl, noProxy, enabled)
          }}
          placeholder={PROXY_EXAMPLE}
          disabled={proxyLocked}
          aria-invalid={proxyUrlError ? true : undefined}
        />
        {proxyUrlError && (
          <p className="text-2xs text-destructive">{proxyUrlError}</p>
        )}
        <p className="text-2xs text-muted-foreground">
          {t("proxyHint", { example: PROXY_EXAMPLE })}
        </p>
      </div>

      <div className="space-y-2">
        <label
          htmlFor="system-proxy-bypass"
          className="text-xs font-medium text-muted-foreground"
        >
          {t("proxyBypass")}
        </label>
        <Input
          id="system-proxy-bypass"
          // Hosts read left to right in every locale; in Arabic an entry
          // typed first as `.example.com` would show its dot at the end.
          dir="ltr"
          value={noProxy}
          onChange={(event) => setNoProxy(event.target.value)}
          onBlur={() => saveProxySettings(enabled, proxyUrl, noProxy, enabled)}
          placeholder={PROXY_BYPASS_EXAMPLE}
          disabled={proxyLocked}
        />
        <p className="text-2xs text-muted-foreground">
          {t.rich("proxyBypassHint", {
            example: PROXY_BYPASS_EXAMPLE,
            code: hintLiteral,
          })}
        </p>
      </div>
    </section>
  )
}
