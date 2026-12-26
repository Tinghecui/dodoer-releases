"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import {
  AlertTriangle,
  ExternalLink,
  FileText,
  Loader2,
  Play,
  RotateCw,
  Square,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { BrowserTabView } from "@/components/browser/browser-tab-view"
import { WorkbenchStripScope } from "@/components/workbench/workbench-strip-slot"
import { Button } from "@/components/ui/button"
import { extractAppCommandError, toErrorMessage } from "@/lib/app-error"
import { browserReload } from "@/lib/browser/browser-api"
import {
  bridgeStatus,
  bridgeStatusSnapshot,
  isBridgeableUrl,
} from "@/lib/browser/browser-bridge"
import { useBrowserCapabilities } from "@/lib/browser/use-browser-capabilities"
import { openUrl } from "@/lib/platform"
import { isDesktop } from "@/lib/transport"
import { useWorkbenchRoute } from "@/contexts/workbench-route-context"
import type { WorkbenchApp, WorkbenchAppStatus } from "@/lib/types"
import {
  appAddressLabel,
  appBrowserTab,
  appDisplayState,
  appStartable,
  appSurfaceId,
  type AppDisplayState,
} from "@/lib/workbench-apps"
import { cn } from "@/lib/utils"
import {
  markAppOpened,
  useWorkbenchAppsStore,
} from "@/stores/workbench-apps-store"

import { runAppAction } from "./app-actions"
import { AppStatusDot } from "./app-status"

/**
 * One app's side of the page: its own page once it answers, and until then
 * what is going on with its service and what can be done about it.
 *
 * The page, once shown, stays: kept mounted while another app is on screen
 * (hidden), its native surface alive — so coming back to it is instant and
 * finds it where it was, as a browser tab would be. If the service goes away
 * the page stays too, under a bar saying so, and is reloaded once the service
 * answers again.
 */
export function AppPane({
  app,
  status,
  active,
  onShowLog,
}: {
  app: WorkbenchApp
  status: WorkbenchAppStatus | undefined
  /** This app is the one on screen. */
  active: boolean
  onShowLog: () => void
}) {
  const display = appDisplayState(status)
  const opened = useWorkbenchAppsStore((s) => s.openedIds.includes(app.id))
  const capabilities = useBrowserCapabilities()
  const nativeUnavailable = isDesktop() && capabilities?.available === false
  // The kept page stays mounted under other routes: only the one on screen
  // may put its address bar in the strip.
  const { routeId } = useWorkbenchRoute()
  const webBlock = useWebBlock(app.url, display)
  // 网页上端口桥开没开还没问到时先不打开页面，免得白拿一次授权。
  const blocked = webBlock.kind !== null || webBlock.pending

  // The page is shown the first time the address answers while the app is on
  // screen; from then on it is kept.
  useEffect(() => {
    if (active && display === "running" && !nativeUnavailable && !blocked) {
      markAppOpened(app.id)
    }
  }, [active, display, app.id, nativeUnavailable, blocked])

  if (webBlock.kind !== null) {
    return (
      <div
        data-app-pane={app.id}
        data-app-display={display}
        className={cn("h-full", !active && "hidden")}
      >
        <AppWebBlockedPanel
          app={app}
          display={display}
          kind={webBlock.kind}
          onShowLog={onShowLog}
        />
      </div>
    )
  }
  if (nativeUnavailable) {
    return (
      <div className={cn("h-full", !active && "hidden")}>
        <AppStatusPanel
          app={app}
          display="running"
          status={status}
          onShowLog={onShowLog}
          browserUnavailable
        />
      </div>
    )
  }
  return (
    <div
      data-app-pane={app.id}
      data-app-display={display}
      className={cn("flex h-full min-h-0 flex-col", !active && "hidden")}
    >
      {opened ? (
        <WorkbenchStripScope active={active && routeId === "apps"}>
          <AppPageView
            app={app}
            display={display}
            startedAt={status?.startedAt}
            onShowLog={onShowLog}
            onBridgeError={webBlock.reportOpenError}
          />
        </WorkbenchStripScope>
      ) : (
        <AppStatusPanel
          app={app}
          display={display}
          status={status}
          onShowLog={onShowLog}
        />
      )}
    </div>
  )
}

/** The app's page in the built-in browser, under a bar when its service has
 *  stopped answering. */
function AppPageView({
  app,
  display,
  startedAt,
  onShowLog,
  onBridgeError,
}: {
  app: WorkbenchApp
  display: AppDisplayState
  /** When codeg started the process now serving the app, if it did. */
  startedAt: string | undefined
  onShowLog: () => void
  onBridgeError: (error: unknown) => void
}) {
  const t = useTranslations("Apps.pane")
  const tab = useMemo(() => appBrowserTab(app), [app])
  // In a browser the page is an iframe through the port bridge, and a new
  // mount is how it loads again; on the desktop the native surface reloads.
  const [mountKey, setMountKey] = useState(0)
  const [stuck, setStuck] = useState(false)
  const reload = () => {
    if (isDesktop()) {
      void browserReload(appSurfaceId(app)).catch(() => {})
    } else {
      setStuck(false)
      setMountKey((n) => n + 1)
    }
  }
  const reloadRef = useRef(reload)
  useEffect(() => {
    reloadRef.current = reload
  })
  // In a browser the frame's grant lives in codeg's memory only: once codeg
  // restarts or the listener idles away, whatever the page asks for is
  // refused, and the refusal page tells the workbench so. Believed only from
  // this pane's own frame, on that frame's own origin (the bridge's), and
  // answered with a new grant and a fresh load. A refusal right after one
  // means a new grant does not help (a browser that keeps no cookie for the
  // frame, say): the pane says so instead of going round. Only while the
  // service answers: with nobody serving the port codeg refuses the grant as
  // not the user's, and the load once it answers again takes a new one.
  const frameBoxRef = useRef<HTMLDivElement>(null)
  const regrantedAtRef = useRef<number | null>(null)
  useEffect(() => {
    if (isDesktop() || display !== "running") return
    const onMessage = (event: MessageEvent) => {
      if (event.data !== BRIDGE_EXPIRED_MESSAGE) return
      const frame = frameBoxRef.current?.querySelector("iframe")
      if (!frame || event.source !== frame.contentWindow) return
      if (event.origin !== originOf(frame.src)) return
      const now = Date.now()
      const last = regrantedAtRef.current
      if (last !== null && now - last < REGRANT_QUIET_MS) {
        setStuck(true)
        return
      }
      regrantedAtRef.current = now
      reloadRef.current()
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [display])
  const reopen = () => {
    regrantedAtRef.current = Date.now()
    reload()
  }
  // Down, then up again: the page lost its server under it, so it gets a
  // fresh load rather than whatever half-state it was left in. Starting
  // counts as down (it only shows while the address does not answer): a
  // restart goes running → starting → running. So does answering from
  // another process than last time without having been seen down — how an
  // app codeg starts comes back after codeg itself restarted, and in a
  // browser the frame's grant died with the old codeg.
  const wasDownRef = useRef(false)
  const startedAtRef = useRef(startedAt)
  useEffect(() => {
    if (display === "running") {
      const anotherProcess =
        startedAt !== undefined &&
        startedAtRef.current !== undefined &&
        startedAt !== startedAtRef.current
      if (wasDownRef.current || anotherProcess) reloadRef.current()
      wasDownRef.current = false
      if (startedAt !== undefined) startedAtRef.current = startedAt
    } else if (display !== "unknown") {
      wasDownRef.current = true
    }
  }, [display, startedAt])

  const down = display !== "running" && display !== "unknown"
  return (
    <>
      {down ? (
        <div
          role="status"
          data-app-down-bar=""
          className="flex shrink-0 items-center gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs"
        >
          {display === "starting" ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-amber-600" />
          ) : (
            <AlertTriangle className="size-3.5 shrink-0 text-amber-600" />
          )}
          <span className="min-w-0 flex-1 truncate">
            {display === "starting"
              ? t("restarting", { name: app.name })
              : t("disconnected", { address: appAddressLabel(app.url) })}
          </span>
          <AppServiceButtons
            app={app}
            display={display}
            onShowLog={onShowLog}
            size="xs"
          />
        </div>
      ) : null}
      <div ref={frameBoxRef} className="min-h-0 flex-1">
        {stuck ? (
          <AppBridgeExpiredPanel name={app.name} onReopen={reopen} />
        ) : (
          <BrowserTabView
            key={mountKey}
            tab={tab}
            onBridgeError={onBridgeError}
          />
        )}
      </div>
    </>
  )
}

/** What the port bridge's refusal page says to the workbench around its
 *  frame (`EXPIRED_MESSAGE` in `src-tauri/src/web/browser_bridge.rs`). */
const BRIDGE_EXPIRED_MESSAGE = "codeg-bridge:expired"

/** A refusal this soon after the last new grant: another one will not help. */
const REGRANT_QUIET_MS = 30_000

function originOf(url: string): string | null {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

/** 网页和手机上，端口桥的授权刚重新拿过又失效了：说一声，让人自己再开一次。 */
function AppBridgeExpiredPanel({
  name,
  onReopen,
}: {
  name: string
  onReopen: () => void
}) {
  const t = useTranslations("Apps.pane")
  return (
    <div
      data-app-bridge-expired=""
      className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center"
    >
      <AlertTriangle className="size-10 text-muted-foreground/40" />
      <div className="text-sm font-medium" data-app-status-title="">
        {t("webExpiredTitle", { name })}
      </div>
      <p className="max-w-md text-xs text-muted-foreground">
        {t("webExpiredHint")}
      </p>
      <Button type="button" size="sm" variant="outline" onClick={onReopen}>
        <RotateCw className="size-3.5" />
        {t("webReopen")}
      </Button>
    </div>
  )
}

/** 网页和手机上这个应用的页面为什么打不开：不是服务器本机的 http 地址、
 *  服务器没开放端口桥、端口不是本人的程序开的。 */
type WebBlockKind = "public" | "off" | "notOwned"

const NOT_OWNED_KEY = "browser.bridge.errors.notOwned"
const OFF_KEY = "browser.bridge.errors.off"

/**
 * 网页和手机上，打开页面之前先看能不能打开：地址不经服务器的直接算打不开；
 * 端口桥开没开问一次服务器（`bridgeStatus` 整个会话缓存，不会每张卡片都
 * 请求）；打开时服务器说端口不是本人的，也记下来。桌面版一律不拦。
 */
function useWebBlock(
  url: string,
  display: AppDisplayState
): {
  kind: WebBlockKind | null
  /** 网页上还没问到端口桥开没开。 */
  pending: boolean
  reportOpenError: (error: unknown) => void
} {
  const web = !isDesktop()
  // 问过一次的直接用缓存，不闪一下「正在检查」。
  const [bridgeEnabled, setBridgeEnabled] = useState<boolean | null>(
    () => bridgeStatusSnapshot()?.enabled ?? null
  )
  // 记的是哪个地址被拒：地址改了就重新试。
  const [refused, setRefused] = useState<{
    url: string
    kind: "off" | "notOwned"
  } | null>(null)
  // 被拒的记录在两种时候忘掉、重新去拿授权：地址改了（改回原来的也算），
  // 服务停过又跑起来了（用户点了卡片上的启动或重启，端口可能已经是自己的）。
  const [seen, setSeen] = useState({ url, display })
  if (seen.url !== url || seen.display !== display) {
    const backUp = display === "running" && seen.display !== "running"
    if (refused && (seen.url !== url || backUp)) setRefused(null)
    setSeen({ url, display })
  }
  const bridgeable = isBridgeableUrl(url)

  useEffect(() => {
    if (!web || !bridgeable) return
    let cancelled = false
    void bridgeStatus().then((status) => {
      if (!cancelled) setBridgeEnabled(status.enabled)
    })
    return () => {
      cancelled = true
    }
  }, [web, bridgeable])

  const reportOpenError = (error: unknown) => {
    const key = extractAppCommandError(error)?.i18n_key
    if (key === NOT_OWNED_KEY) setRefused({ url, kind: "notOwned" })
    else if (key === OFF_KEY) setRefused({ url, kind: "off" })
  }

  let kind: WebBlockKind | null = null
  if (web) {
    if (!bridgeable) kind = "public"
    else if (bridgeEnabled === false) kind = "off"
    else if (refused && refused.url === url) kind = refused.kind
  }
  const pending = web && bridgeable && bridgeEnabled === null
  return { kind, pending, reportOpenError }
}

/** 网页和手机上页面打不开时的卡片：为什么打不开，加上照常的服务按钮；
 *  地址不经服务器的，多一个用系统浏览器打开原地址的按钮。 */
function AppWebBlockedPanel({
  app,
  display,
  kind,
  onShowLog,
}: {
  app: WorkbenchApp
  display: AppDisplayState
  kind: WebBlockKind
  onShowLog: () => void
}) {
  const t = useTranslations("Apps.pane")
  const tState = useTranslations("Apps.state")
  const name = app.name
  const address = appAddressLabel(app.url)
  const { title, hint } =
    kind === "public"
      ? {
          title: t("webPublicTitle", { name }),
          hint: t("webPublicHint", { address }),
        }
      : kind === "off"
        ? {
            title: t("webBridgeOffTitle"),
            hint: t("webBridgeOffHint", { name }),
          }
        : {
            title: t("webNotOwnedTitle", { name }),
            hint: t("webNotOwnedHint", { address }),
          }
  return (
    <div
      data-app-web-blocked={kind}
      className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center"
    >
      <AlertTriangle className="size-10 text-muted-foreground/40" />
      <div className="text-sm font-medium" data-app-status-title="">
        {title}
      </div>
      <p className="max-w-md text-xs text-muted-foreground">{hint}</p>
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <AppStatusDot state={display} />
        {tState(display)}
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <AppServiceButtons app={app} display={display} onShowLog={onShowLog} />
        {kind === "public" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void openUrl(app.url)}
          >
            <ExternalLink className="size-3.5" />
            {t("webOpenInBrowser")}
          </Button>
        ) : null}
      </div>
      <code className="text-[0.6875rem] text-muted-foreground/80">
        {app.url}
      </code>
    </div>
  )
}

/** What is going on with an app that has not answered yet, with the actions
 *  that can change that. */
function AppStatusPanel({
  app,
  display,
  status,
  onShowLog,
  browserUnavailable = false,
}: {
  app: WorkbenchApp
  display: AppDisplayState
  status: WorkbenchAppStatus | undefined
  onShowLog: () => void
  browserUnavailable?: boolean
}) {
  const t = useTranslations("Apps.pane")
  const address = appAddressLabel(app.url)
  const startable = appStartable(app)
  const { title, hint } = describe(t, app, display, status, address, startable)
  const busy = display === "starting" || display === "unknown"

  return (
    <div
      data-app-status-panel={display}
      className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center"
    >
      {browserUnavailable ? (
        <AlertTriangle className="size-10 text-muted-foreground/40" />
      ) : busy ? (
        <Loader2 className="size-10 animate-spin text-muted-foreground/40" />
      ) : display === "failed" || display === "exited" ? (
        <AlertTriangle className="size-10 text-destructive/60" />
      ) : (
        <Square className="size-10 text-muted-foreground/40" />
      )}
      <div className="text-sm font-medium" data-app-status-title="">
        {browserUnavailable ? t("browserUnavailableTitle") : title}
      </div>
      <p className="max-w-md text-xs text-muted-foreground">
        {browserUnavailable ? t("browserUnavailableHint") : hint}
      </p>
      <div className="flex flex-wrap items-center justify-center gap-2">
        {browserUnavailable ? null : (
          <AppServiceButtons
            app={app}
            display={display}
            onShowLog={onShowLog}
          />
        )}
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => void openUrl(app.url)}
        >
          <ExternalLink className="size-3.5" />
          {t("openInBrowser")}
        </Button>
      </div>
      <code className="text-[0.6875rem] text-muted-foreground/80">
        {app.url}
      </code>
    </div>
  )
}

type PaneTranslator = ReturnType<typeof useTranslations<"Apps.pane">>

function describe(
  t: PaneTranslator,
  app: WorkbenchApp,
  display: AppDisplayState,
  status: WorkbenchAppStatus | undefined,
  address: string,
  startable: boolean
): { title: string; hint: string } {
  const name = app.name
  const problem = status?.problem
  switch (display) {
    case "unknown":
      return { title: t("checkingTitle", { name }), hint: "" }
    case "starting":
      return {
        title: t("startingTitle", { name }),
        hint: t("startingHint", { address }),
      }
    case "running":
      return { title: t("checkingTitle", { name }), hint: "" }
    case "notAnswering":
      return {
        title: t("notAnsweringTitle", { name }),
        hint: t("notAnsweringHint", { address }),
      }
    case "exited":
      return {
        title: t("exitedTitle", { name }),
        hint:
          problem?.kind === "exited" && problem.code !== null
            ? t("exitedHint", { code: problem.code })
            : t("exitedHintNoCode"),
      }
    case "failed":
      if (problem?.kind === "workingDirMissing") {
        return {
          title: t("cannotStartTitle", { name }),
          hint: t("dirMissingHint", { path: problem.path }),
        }
      }
      if (problem?.kind === "spawnFailed") {
        return {
          title: t("cannotStartTitle", { name }),
          hint: t("spawnFailedHint", { message: problem.message }),
        }
      }
      if (problem?.kind === "gaveUp") {
        return {
          title: t("gaveUpTitle", { name }),
          hint: t("gaveUpHint", { attempts: problem.attempts }),
        }
      }
      return { title: t("cannotStartTitle", { name }), hint: "" }
    case "stopped":
      if (!startable) {
        return {
          title: t("externalTitle", { name }),
          hint: t("externalHint", { address }),
        }
      }
      return app.launch === "manual"
        ? { title: t("manualTitle", { name }), hint: t("manualHint") }
        : { title: t("stoppedTitle", { name }), hint: t("stoppedHint") }
  }
}

/** Start / stop / restart / log, as far as each applies: codeg can only start
 *  an app with a command, and only stop what it started. */
export function AppServiceButtons({
  app,
  display,
  onShowLog,
  size = "sm",
}: {
  app: WorkbenchApp
  display: AppDisplayState
  onShowLog: () => void
  size?: "sm" | "xs"
}) {
  const t = useTranslations("Apps")
  const status = useWorkbenchAppsStore((s) => s.statuses[app.id])
  const [pending, setPending] = useState<string | null>(null)
  const startable = appStartable(app)
  const managed = status?.managed ?? false
  const run = async (action: "start" | "stop" | "restart") => {
    setPending(action)
    try {
      await runAppAction(action, app.id)
    } catch (error) {
      toast.error(t(`toast.${action}Failed`, { name: app.name }), {
        description: toErrorMessage(error),
      })
    } finally {
      setPending(null)
    }
  }
  const buttonClass = size === "xs" ? "h-6 px-2 text-xs" : undefined
  const iconClass = size === "xs" ? "size-3" : "size-3.5"
  const canStart =
    startable &&
    !managed &&
    (display === "stopped" ||
      display === "exited" ||
      display === "failed" ||
      display === "unknown")
  return (
    <>
      {canStart ? (
        <Button
          type="button"
          size="sm"
          className={buttonClass}
          data-app-action="start"
          disabled={pending !== null}
          onClick={() => void run("start")}
        >
          {pending === "start" ? (
            <Loader2 className={cn(iconClass, "animate-spin")} />
          ) : (
            <Play className={iconClass} />
          )}
          {t("actions.start")}
        </Button>
      ) : null}
      {managed ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={buttonClass}
          data-app-action="restart"
          disabled={pending !== null}
          onClick={() => void run("restart")}
        >
          {pending === "restart" ? (
            <Loader2 className={cn(iconClass, "animate-spin")} />
          ) : (
            <RotateCw className={iconClass} />
          )}
          {t("actions.restart")}
        </Button>
      ) : null}
      {managed ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={buttonClass}
          data-app-action="stop"
          disabled={pending !== null}
          onClick={() => void run("stop")}
        >
          {pending === "stop" ? (
            <Loader2 className={cn(iconClass, "animate-spin")} />
          ) : (
            <Square className={iconClass} />
          )}
          {t("actions.stop")}
        </Button>
      ) : null}
      {startable ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className={buttonClass}
          data-app-action="log"
          onClick={onShowLog}
        >
          <FileText className={iconClass} />
          {t("actions.viewLog")}
        </Button>
      ) : null}
    </>
  )
}
