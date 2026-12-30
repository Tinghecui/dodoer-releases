"use client"

import { useEffect, useRef, useState, useSyncExternalStore } from "react"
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
import { listenRemoteConnectionChanged } from "@/lib/remote-workspace"
import {
  getActiveRemoteConnectionId,
  getTransport,
  isRemoteDesktopMode,
} from "@/lib/transport"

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

/** #3448：连接改到了另一台服务器，旧服务器的判断和关闭记录都不算数了。 */
function forgetServer() {
  setState({ verdict: { kind: "ok" }, dismissedKey: null })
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

    // #3448：「管理服务器」里把这个窗口的连接改到了别的地址：窗口不重载，
    // 这里重新问一次新服务器。老服务器不在 WS 上说 server_info，只能靠这次。
    // 事件是全局 listen 收的，别的远端窗口的连接改了也会收到，只认这个窗口的。
    let unlistenChanged: (() => void) | null = null
    listenRemoteConnectionChanged(({ id, moved }) => {
      if (!moved || cancelled) return
      if (id !== getActiveRemoteConnectionId()) return
      forgetServer()
      void check()
    })
      .then((fn) => {
        if (cancelled) fn()
        else unlistenChanged = fn
      })
      .catch((err) => console.warn("[RemoteCompatNotice] listen failed:", err))

    void check()
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      cancelled = true
      unsubscribe?.()
      unlistenChanged?.()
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
  // #3444：「检查更新」是用户明确要升级：查到新版就直接下载（不看「自动更新」
  // 开关和 6 小时限频），查的结果、下载进度、「重启并更新」都写在横幅上。
  // 不用右下角 toast：内置浏览器开着时会被盖住（#3161）。
  const [check, setCheck] = useState<"idle" | "checking" | "checked">("idle")
  // 这次点击的检查结果还没看过：只在检查刚结束的那次渲染里看一次。看过就
  // 清掉，之后后台定时检查、别的窗口查到新版都不会让横幅自己开始下载。
  const installPending = useRef(false)
  // 检查结束后的那次渲染里，update 已经是新的结果了：查到新版就下载。
  useEffect(() => {
    if (check !== "checked" || !installPending.current) return
    installPending.current = false
    if (!update || update.checkError || !update.available) return
    void update.startUpdate()
  }, [check, update])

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

  const lifecycle = update?.state
  // 正在重启换包（macOS 拷贝、换包、等管理员密码可能要好一会儿）：只说在
  // 重启，不给按钮，免得连点重启或者中途又去查、去下。
  const restarting =
    !!update?.isRestarting || lifecycle?.status === "restarting"
  const ready = !restarting && lifecycle?.status === "ready_to_restart"
  const downloading = !restarting && !ready && !!update?.isUpdating
  const busy = restarting || ready || downloading
  const checking = !busy && check === "checking"
  const checked = !busy && check === "checked" && !!update
  let updateStatus: string | null = null
  if (restarting) {
    updateStatus = t("updateRestarting")
  } else if (downloading) {
    // 后端下完才填 state.version，下载中版本号取查到的那一版。
    const version = lifecycle?.version || update?.available?.version || ""
    const percent =
      lifecycle?.status === "downloading" &&
      lifecycle.total &&
      lifecycle.total > 0
        ? Math.min(
            100,
            Math.round(((lifecycle.downloaded ?? 0) / lifecycle.total) * 100)
          )
        : null
    if (version) {
      updateStatus =
        percent === null
          ? t("updateDownloading", { version })
          : t("updateDownloadingPercent", {
              version,
              percent: String(percent),
            })
    } else {
      updateStatus =
        percent === null
          ? t("updateDownloadingUnknown")
          : t("updateDownloadingUnknownPercent", { percent: String(percent) })
    }
  } else if (checking) {
    updateStatus = null
  } else if (checked && update.checkError) {
    updateStatus = t("updateCheckFailed")
  } else if (lifecycle?.status === "error") {
    // 下载、验签或安装失败：后端把状态置成 error，不弹提示，写在横幅上；
    // 按钮还是「检查更新」，再点一次就重试。
    updateStatus = t("updateInstallFailed")
  } else if (checked && !update.available) {
    updateStatus = t("noNewerVersion")
  }

  const onUpdateClick = () => {
    if (!update) return
    if (ready) {
      void update.restart()
      return
    }
    installPending.current = true
    setCheck("checking")
    // checkNow 不会抛错：查失败记在 checkError 里（并弹错误提示）。
    void update.checkNow({ silent: false }).finally(() => setCheck("checked"))
  }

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
      {desktopTooOld && updateStatus && (
        <span
          className="leading-snug shrink-0"
          data-testid="compat-update-status"
        >
          {updateStatus}
        </span>
      )}
      {desktopTooOld && !downloading && !restarting && (
        <Button
          variant="ghost"
          size="xs"
          className="h-5 px-1.5 -my-0.5 shrink-0 text-amber-700 dark:text-amber-400 hover:bg-amber-200/60 dark:hover:bg-amber-900/40"
          disabled={checking}
          onClick={onUpdateClick}
        >
          {ready
            ? t("restartToUpdate")
            : checking
              ? t("checkingForUpdate")
              : t("checkForUpdate")}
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
