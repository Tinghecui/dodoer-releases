"use client"

import { useEffect, useSyncExternalStore } from "react"
import { TriangleAlert, X } from "lucide-react"
import { useAppUpdate } from "@/components/providers/update-provider"
import { Button } from "@/components/ui/button"
import {
  judgeCompat,
  readServerCompat,
  type CompatVerdict,
  type ServerCompat,
} from "@/lib/cowork/compat"
import { useCoworkText } from "@/lib/cowork/i18n"
import { getTransport, isRemoteDesktopMode } from "@/lib/transport"

/** Re-checked when the window comes back after this long: Cowork may have
 * upgraded the server (and its minimum desktop version) meanwhile. */
const RECHECK_AFTER_MS = 10 * 60 * 1000

// #3161：判断结果放在这个窗口共用的小 store 里，由对话区顶部的横幅
// （RemoteCompatBanner）来显示。以前是右下角常驻的 toast，可内置浏览器的
// 原生网页总画在最上层，toast 只在刚出现时把网页压住一小会儿，之后就被盖住。
interface CompatState {
  verdict: CompatVerdict
  /** 用户点了关闭的那次判断（verdictKey）；同样的判断再来不再显示。 */
  dismissedKey: string | null
}

let state: CompatState = { verdict: { kind: "ok" }, dismissedKey: null }
const listeners = new Set<() => void>()

function setState(next: CompatState) {
  state = next
  for (const l of listeners) l()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 同一个判断（同一边太旧、同样的版本）得到同一个键。 */
function verdictKey(verdict: CompatVerdict): string {
  switch (verdict.kind) {
    case "ok":
      return "ok"
    case "desktop_too_old":
      return `desktop:${verdict.required}:${verdict.version}`
    case "server_too_old":
      return `server:${verdict.required}:${verdict.apiVersion}`
  }
}

function setVerdict(verdict: CompatVerdict) {
  if (verdictKey(verdict) === verdictKey(state.verdict)) return
  // 判断变成 ok 时把「关过」也忘掉：以后再判出不兼容要重新提示。
  setState({
    verdict,
    dismissedKey: verdict.kind === "ok" ? null : state.dismissedKey,
  })
}

function dismissCurrent() {
  setState({ ...state, dismissedKey: verdictKey(state.verdict) })
}

/** 测试用：每个用例从「没有提示」开始。 */
export function resetRemoteCompatForTests() {
  setState({ verdict: { kind: "ok" }, dismissedKey: null })
}

/**
 * In a remote-desktop window, checks once whether this app and the server work
 * together (`src/lib/cowork/compat.ts`), again on every reconnect the server
 * answers the WS `hello` (`src/lib/transport/server-info.ts`), and records the
 * verdict for `RemoteCompatBanner` to show. Renders nothing.
 */
export function RemoteCompatNotice() {
  useEffect(() => {
    if (!isRemoteDesktopMode()) return
    let cancelled = false
    let lastCheck = 0
    let appVersion: Promise<string> | null = null
    const getAppVersion = () =>
      (appVersion ??= import("@tauri-apps/api/app")
        .then((app) => app.getVersion())
        .catch((err) => {
          appVersion = null
          throw err
        }))

    const show = (server: ServerCompat, version: string) => {
      setVerdict(judgeCompat(server, version))
    }

    const check = async () => {
      lastCheck = Date.now()
      let health: unknown
      let version: string
      try {
        health = await getTransport().call("health", {}, { timeoutMs: 8000 })
        version = await getAppVersion()
      } catch (err) {
        // Offline or restarting: the connection UI says so; try next time.
        lastCheck = 0
        console.warn("[RemoteCompatNotice] check failed:", err)
        return
      }
      if (!cancelled) show(readServerCompat(health), version)
    }

    // A server that knows the WS handshake says the same on every reconnect,
    // which is when Cowork has upgraded it; an older one never does, and the
    // check above (and on coming back) covers it.
    const unsubscribe = getTransport().onServerInfo?.((info) => {
      lastCheck = Date.now()
      getAppVersion().then(
        (version) => {
          if (!cancelled) show(info, version)
        },
        (err) => console.warn("[RemoteCompatNotice] check failed:", err)
      )
    })

    const onVisible = () => {
      if (document.visibilityState !== "visible") return
      if (Date.now() - lastCheck >= RECHECK_AFTER_MS) void check()
    }

    void check()
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      cancelled = true
      unsubscribe?.()
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [])

  return null
}

/**
 * 对话区顶部的一条横幅：这个桌面版和服务器版本不匹配时说哪边要升级。
 * 桌面版太旧时带「检查更新」（桌面版自己会更新），右边是关闭叉；关了以后
 * 同样的判断不再出现，判断变了（比如服务器又升级了）再出来。
 * 放在对话列里、不是右下角浮层，内置浏览器开着也盖不住它。
 */
export function RemoteCompatBanner() {
  const t = useCoworkText()
  const update = useAppUpdate()
  const current = useSyncExternalStore(
    subscribe,
    () => state,
    () => state
  )
  const { verdict } = current
  if (verdict.kind === "ok") return null
  if (current.dismissedKey === verdictKey(verdict)) return null

  const desktopTooOld = verdict.kind === "desktop_too_old"
  const title = desktopTooOld ? t("desktopTooOld") : t("serverTooOld")
  const hint = desktopTooOld
    ? t("desktopTooOldHint", {
        required: verdict.required,
        version: verdict.version,
      })
    : t("serverTooOldHint")

  return (
    <div
      data-testid="remote-compat-banner"
      className="flex items-start gap-2 px-3 py-1.5 text-xs text-amber-700 dark:text-amber-400 bg-amber-100/60 dark:bg-amber-900/20 border-b border-amber-300/50 dark:border-amber-800/50"
      role="status"
      aria-live="polite"
    >
      <TriangleAlert className="size-3.5 mt-0.5 shrink-0" aria-hidden />
      <div className="leading-snug flex-1 min-w-0">
        <span className="font-medium">{title}</span>
        <span className="ml-1 text-muted-foreground">{hint}</span>
      </div>
      {desktopTooOld && (
        <Button
          variant="ghost"
          size="xs"
          className="h-5 px-1.5 -my-0.5 shrink-0 text-amber-700 dark:text-amber-400 hover:bg-amber-200/60 dark:hover:bg-amber-900/40"
          onClick={() => void update?.checkNow({ silent: false })}
        >
          {t("checkForUpdate")}
        </Button>
      )}
      <Button
        variant="ghost"
        size="icon-xs"
        className="size-5 -my-0.5 shrink-0 text-amber-700 dark:text-amber-400 hover:bg-amber-200/60 dark:hover:bg-amber-900/40"
        aria-label={t("dismissCompatNotice")}
        title={t("dismissCompatNotice")}
        onClick={dismissCurrent}
      >
        <X className="size-3" aria-hidden />
      </Button>
    </div>
  )
}
