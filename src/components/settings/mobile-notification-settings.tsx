"use client"

/**
 * 「设置 → 通用 → 手机通知」（#2244）：iPhone 应用里的总开关和「隐藏通知内容」。
 *
 * 只在壳带推送标记时渲染（`hasShellPush()`），浏览器、电脑版、旧版 iPhone 应用
 * 里整节不画、一个请求都不发。授权框只在用户打开总开关时弹；向服务器登记由网页
 * 调 `cowork_notify` 做，偏好存在控制面，不碰桌面通知那几节的 localStorage。
 *
 * 控制面或壳还没上线时安静降级：`status` 失败（404、网络错）或 `available`
 * 为假，总开关禁用，下面写一行「这台服务器还没配置手机通知」，不弹错误。
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"
import { EyeOff, Info, Smartphone } from "lucide-react"

import { SettingCard, SettingRow } from "@/components/shared/setting-card"
import { SettingsSection } from "@/components/shared/settings-section"
import { Switch } from "@/components/ui/switch"
import {
  notifyRegister,
  notifySetHideContent,
  notifyStatus,
  notifyUnregister,
  type CoworkNotifyStatus,
} from "@/lib/cowork/notify"
import {
  hasShellPush,
  shellPushEnable,
  shellPushStatus,
  type ShellPushState,
} from "@/lib/cowork/shell-push"
import { TEAM_SIGNED_OUT_CODE } from "@/lib/cowork/team"

type Notice =
  | { kind: "denied" }
  | {
      kind: "error"
      key: "enableFailed" | "disableFailed" | "saveFailed"
      reason: string
    }

const NO_PUSH: ShellPushState = {
  permission: "undetermined",
  token: null,
  env: "production",
}

// 壳的标记在页面脚本运行前就注入好了，之后不会变，不用订阅。
const subscribeNever = () => () => {}

export function MobileNotificationSettingsSection() {
  // 静态导出的首轮渲染没有 window，先当没有，水合后再读真实的标记。
  const supported = useSyncExternalStore(
    subscribeNever,
    hasShellPush,
    () => false
  )
  if (!supported) return null
  return <MobileNotificationSettingsBody />
}

function MobileNotificationSettingsBody() {
  const t = useTranslations("MobileNotificationSettings")
  const [loading, setLoading] = useState(true)
  const [status, setStatus] = useState<CoworkNotifyStatus | null>(null)
  const [push, setPush] = useState<ShellPushState>(NO_PUSH)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)

  useEffect(() => {
    let cancelled = false
    void Promise.allSettled([shellPushStatus(), notifyStatus()]).then(
      ([pushResult, statusResult]) => {
        if (cancelled) return
        if (pushResult.status === "fulfilled") setPush(pushResult.value)
        setStatus(
          statusResult.status === "fulfilled" ? statusResult.value : null
        )
        setLoading(false)
      }
    )
    return () => {
      cancelled = true
    }
  }, [])

  const reasonOf = useCallback(
    (err: unknown): string => {
      const code = (err as { code?: unknown } | null)?.code
      if (code === TEAM_SIGNED_OUT_CODE) return t("signedOut")
      const message = err instanceof Error ? err.message : ""
      return message || t("unknownError")
    },
    [t]
  )

  const available = status?.available === true
  const checked = available && status.enabled && push.permission === "granted"

  const enable = useCallback(async () => {
    setBusy(true)
    setNotice(null)
    try {
      const next = await shellPushEnable()
      setPush(next)
      if (next.permission === "denied") {
        setNotice({ kind: "denied" })
        return
      }
      if (next.permission !== "granted" || !next.token) {
        setNotice({ kind: "error", key: "enableFailed", reason: t("noToken") })
        return
      }
      await notifyRegister(next.token, next.env)
      setStatus((prev) =>
        prev ? { ...prev, enabled: true, tokenCurrent: true } : prev
      )
    } catch (err) {
      setNotice({ kind: "error", key: "enableFailed", reason: reasonOf(err) })
    } finally {
      setBusy(false)
    }
  }, [reasonOf, t])

  const disable = useCallback(async () => {
    setBusy(true)
    setNotice(null)
    try {
      let token = push.token
      if (!token) {
        const current = await shellPushStatus()
        setPush(current)
        token = current.token
      }
      if (!token) throw new Error(t("noToken"))
      await notifyUnregister(token)
      setStatus((prev) =>
        prev ? { ...prev, enabled: false, tokenCurrent: false } : prev
      )
    } catch (err) {
      setNotice({ kind: "error", key: "disableFailed", reason: reasonOf(err) })
    } finally {
      setBusy(false)
    }
  }, [push.token, reasonOf, t])

  const setHideContent = useCallback(
    async (hideContent: boolean) => {
      setBusy(true)
      setNotice(null)
      try {
        await notifySetHideContent(hideContent)
        setStatus((prev) => (prev ? { ...prev, hideContent } : prev))
      } catch (err) {
        setNotice({ kind: "error", key: "saveFailed", reason: reasonOf(err) })
      } finally {
        setBusy(false)
      }
    },
    [reasonOf]
  )

  // 服务器开着、手机却没授权（用户在系统设置里关了）时，也提示去系统设置里允许。
  const showDenied =
    available &&
    (notice?.kind === "denied" ||
      (notice === null && push.permission === "denied"))

  return (
    <SettingsSection
      icon={Smartphone}
      title={t("title")}
      description={t("description")}
      htmlFor="mobile-notification-enabled"
      control={
        <Switch
          id="mobile-notification-enabled"
          aria-label={t("title")}
          checked={checked}
          disabled={loading || !available || busy}
          onCheckedChange={(next) => void (next ? enable() : disable())}
        />
      }
    >
      {!loading && (
        <SettingCard>
          {(!available || showDenied || notice?.kind === "error") && (
            <SettingRow
              icon={Info}
              title={
                !available
                  ? t("unavailable")
                  : notice?.kind === "error"
                    ? t(notice.key, { reason: notice.reason })
                    : t("denied")
              }
            />
          )}
          <SettingRow
            icon={EyeOff}
            title={t("hideContent")}
            description={t("hideContentHint")}
            htmlFor="mobile-notification-hide-content"
            control={
              <Switch
                id="mobile-notification-hide-content"
                checked={status?.hideContent === true}
                disabled={!checked || busy}
                onCheckedChange={(next) => void setHideContent(next)}
              />
            }
          />
        </SettingCard>
      )}
    </SettingsSection>
  )
}
