"use client"

// 「设置 → 通知」里手机那一列（#2244）：iPhone 应用里的总开关和「隐藏内容」。
//
// 两种地方能看到：带推送的 iPhone 应用里（`hasShellPush()`）能开关这部手机；
// 门户模式的浏览器、桌面窗口里只看账户上开没开、改「隐藏内容」。授权框只在用户
// 打开总开关时弹；向服务器登记由网页调 `cowork_notify` 做，偏好存在控制面。
//
// 控制面还没上线、连不上（404、网络错）或 `available` 为假时没有这一列，不弹
// 错误；没有门户、也不在 iPhone 应用里时一个请求都不发。

import { useCallback, useEffect, useState, useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"

import { useCoworkInfo } from "@/lib/cowork/info"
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

const NO_PUSH: ShellPushState = {
  permission: "undetermined",
  token: null,
  env: "production",
}

// 壳的标记在页面脚本运行前就注入好了，之后不会变，不用订阅。
const subscribeNever = () => () => {}

export interface PhoneNotifications {
  /** 在带推送的 iPhone 应用里，能开关这部手机 */
  inApp: boolean
  /** iPhone 应用里是这部手机开没开；别处是账户上有没有手机开着 */
  on: boolean
  hideContent: boolean
  busy: boolean
  /** 要写给用户看的一句话：没授权、没开成、没存上 */
  notice: string | null
  setOn: (on: boolean) => void
  setHideContent: (hide: boolean) => void
}

/** `undefined` 是还在问；`null` 是没有这一列。 */
export function usePhoneNotifications(): PhoneNotifications | null | undefined {
  const t = useTranslations("MobileNotificationSettings")
  // 静态导出的首轮渲染没有 window，先当没有，水合后再读真实的标记。
  const inApp = useSyncExternalStore(subscribeNever, hasShellPush, () => false)
  const portal = useCoworkInfo()?.portal === true
  const ask = inApp || portal

  // undefined 还没问到，null 问不到
  const [status, setStatus] = useState<CoworkNotifyStatus | null>()
  const [push, setPush] = useState<ShellPushState>(NO_PUSH)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<"denied" | { text: string } | null>(null)

  useEffect(() => {
    if (!ask) return
    let cancelled = false
    void Promise.allSettled([
      inApp ? shellPushStatus() : Promise.resolve(NO_PUSH),
      notifyStatus(),
    ]).then(([pushResult, statusResult]) => {
      if (cancelled) return
      if (pushResult.status === "fulfilled") setPush(pushResult.value)
      setStatus(statusResult.status === "fulfilled" ? statusResult.value : null)
    })
    return () => {
      cancelled = true
    }
  }, [ask, inApp])

  const reasonOf = useCallback(
    (err: unknown): string => {
      const code = (err as { code?: unknown } | null)?.code
      if (code === TEAM_SIGNED_OUT_CODE) return t("signedOut")
      const message = err instanceof Error ? err.message : ""
      return message || t("unknownError")
    },
    [t]
  )

  const run = useCallback(
    async (
      failed: "enableFailed" | "disableFailed" | "saveFailed",
      work: () => Promise<void>
    ) => {
      setBusy(true)
      setNotice(null)
      try {
        await work()
      } catch (err) {
        setNotice({ text: t(failed, { reason: reasonOf(err) }) })
      } finally {
        setBusy(false)
      }
    },
    [reasonOf, t]
  )

  const setOn = useCallback(
    (on: boolean) => {
      if (on) {
        void run("enableFailed", async () => {
          const next = await shellPushEnable()
          setPush(next)
          if (next.permission === "denied") {
            setNotice("denied")
            return
          }
          if (next.permission !== "granted" || !next.token) {
            throw new Error(t("noToken"))
          }
          await notifyRegister(next.token, next.env)
          setStatus((s) => s && { ...s, enabled: true, tokenCurrent: true })
        })
        return
      }
      void run("disableFailed", async () => {
        let token = push.token
        if (!token) {
          const current = await shellPushStatus()
          setPush(current)
          token = current.token
        }
        if (!token) throw new Error(t("noToken"))
        await notifyUnregister(token)
        setStatus((s) => s && { ...s, enabled: false, tokenCurrent: false })
      })
    },
    [push.token, run, t]
  )

  const setHideContent = useCallback(
    (hideContent: boolean) => {
      void run("saveFailed", async () => {
        await notifySetHideContent(hideContent)
        setStatus((s) => s && { ...s, hideContent })
      })
    },
    [run]
  )

  if (!ask) return null
  if (status === undefined) return undefined
  if (!status?.available) return null

  // 服务器开着、手机却没授权（用户在系统设置里关了）时，也提示去系统设置里允许。
  const text =
    notice === "denied" ||
    (notice === null && inApp && push.permission === "denied")
      ? t("denied")
      : (notice?.text ?? null)
  return {
    inApp,
    on: status.enabled && (!inApp || push.permission === "granted"),
    hideContent: status.hideContent,
    busy,
    notice: text,
    setOn,
    setHideContent,
  }
}
