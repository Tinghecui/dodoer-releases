"use client"

import { useEffect, useState, useSyncExternalStore } from "react"
import { Loader2, ShieldAlert } from "lucide-react"
import { usePathname } from "next/navigation"
import { useTranslations } from "next-intl"
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import {
  getWebConnectionServerSnapshot,
  getWebConnectionSnapshot,
  noteWebNetworkLost,
  reconnectWebNow,
  subscribeWebConnection,
} from "@/lib/transport/web-connection-store"
import { redirectToCodegLogin } from "@/lib/transport/web-auth"

// Debounce before the "reconnecting" banner is shown. Server restarts, brief
// network blips, and laptop sleep/wake usually recover within a few seconds —
// surfacing a notice for every transient drop would flicker. The transport's
// state machine flips to "reconnecting" instantly; this delay is purely the
// UI deciding when the interruption is worth interrupting the user over.
// `unauthorized` and `proxyUnauthorized` bypass this — a rejected session is a
// definitive signal worth telling the user about immediately.
const RECONNECT_DIALOG_GRACE_MS = 4_000

/**
 * Global, single-instance guard mounted once at the root layout. Watches the
 * web transport's connection health and renders a non-blocking top banner
 * while the link is lost (auto-reconnecting, with a manual "Reconnect now"),
 * or a blocking dialog when the session has expired (prompting re-login). Inert outside web mode — the store
 * returns "connected" for SSR / desktop / remote-desktop, so this renders
 * nothing there.
 */
export function WebConnectionGuard() {
  const t = useTranslations("WebConnection")
  const state = useSyncExternalStore(
    subscribeWebConnection,
    getWebConnectionSnapshot,
    getWebConnectionServerSnapshot
  )
  const pathname = usePathname()

  // Grace debounce: only reveal the reconnecting banner once the link has been
  // down continuously for RECONNECT_DIALOG_GRACE_MS. `graceElapsed` is set
  // true only from the timer callback; the cleanup resets it to false whenever
  // `state` changes (recovered, or escalated to unauthorized), so the next
  // outage starts a fresh grace window rather than flashing instantly.
  const [graceElapsed, setGraceElapsed] = useState(false)
  useEffect(() => {
    if (state !== "reconnecting") return
    const id = setTimeout(
      () => setGraceElapsed(true),
      RECONNECT_DIALOG_GRACE_MS
    )
    return () => {
      clearTimeout(id)
      setGraceElapsed(false)
    }
  }, [state])

  // Fast recovery on network restore / tab wake. Backoff caps at 32s, but the
  // browser signals the instant connectivity returns (`online`) or the tab
  // becomes visible after sleep — probe right away instead of waiting out the
  // remaining backoff (sleep/wake and Wi‑Fi flaps are the common triggers).
  // Guarded to "reconnecting" so a healthy link is never torn down; the store
  // accessors are no-ops off web, so this is inert on desktop/SSR.
  useEffect(() => {
    const nudgeIfReconnecting = () => {
      if (getWebConnectionSnapshot() === "reconnecting") reconnectWebNow()
    }
    const onVisible = () => {
      if (document.visibilityState === "visible") nudgeIfReconnecting()
    }
    window.addEventListener("online", nudgeIfReconnecting)
    // Cowork fork: the other direction. An offline browser keeps the event
    // socket open, so the link would stay "connected" with every request
    // failing; this drops into "reconnecting" (and its grace period) at once.
    window.addEventListener("offline", noteWebNetworkLost)
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      window.removeEventListener("online", nudgeIfReconnecting)
      window.removeEventListener("offline", noteWebNetworkLost)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [])

  // #1440：人已经在登录页上，「去登录」按了等于没按，弹框又关不掉，会把
  // 令牌表单挡住。登录页自己有表单和失败说明，被拒的两种状态在这里不弹框；
  // 断线重连的提示条照旧（登录页同样需要服务器）。
  const onLoginPage = pathname?.startsWith("/login") ?? false
  const showReconnecting = state === "reconnecting" && graceElapsed
  const showUnauthorized = state === "unauthorized" && !onLoginPage
  // A proxy in front of Codeg (e.g. Cloudflare Access) rejected the request:
  // its session expired, not the Codeg token. A top-level reload lets the
  // proxy run its own login flow and keeps the token; "Go to login" stays as
  // the way out should the proxy keep refusing after the reload.
  const showProxyUnauthorized = state === "proxyUnauthorized" && !onLoginPage

  // #1888：断线重连只是等它自己恢复，不需要人处理，改成顶上一条不挡内容的
  // 提示条，断线时照样能翻看对话。贴顶、让开刘海 / 灵动岛（iOS 壳里状态栏
  // 隐藏时安全区可能是 0，再加一点边距），手机和桌面都水平居中。
  if (showReconnecting) {
    return (
      <div
        role="status"
        className="fixed inset-x-4 top-[calc(env(safe-area-inset-top)+0.5rem)] z-50 mx-auto flex w-fit max-w-[calc(100%_-_2rem)] items-center gap-3 rounded-xl border bg-background py-2 pr-2 pl-4 text-sm shadow-lg"
      >
        <Loader2 className="size-4 shrink-0 animate-spin" />
        <span className="min-w-0">{t("reconnectingBanner")}</span>
        <Button
          size="sm"
          variant="outline"
          className="shrink-0"
          onClick={() => reconnectWebNow()}
        >
          {t("reconnectNow")}
        </Button>
      </div>
    )
  }

  if (!showUnauthorized && !showProxyUnauthorized) return null

  // 会话过期、前置代理登录过期要人去重新登录，仍然是关不掉的弹框。
  return (
    <AlertDialog open onOpenChange={() => {}}>
      <AlertDialogContent
        // Forced state: block Esc/outside dismissal. The dialog is driven
        // entirely by connection health — it closes when the session is
        // restored, not on user whim.
        onEscapeKeyDown={(e) => e.preventDefault()}
      >
        <AlertDialogHeader>
          <AlertDialogMedia>
            <ShieldAlert className="text-destructive" />
          </AlertDialogMedia>
          <AlertDialogTitle>
            {showProxyUnauthorized
              ? t("proxySignInTitle")
              : t("sessionExpiredTitle")}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {showProxyUnauthorized
              ? t("proxySignInDescription")
              : t("sessionExpiredDescription")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          {showProxyUnauthorized ? (
            <>
              <Button variant="outline" onClick={() => redirectToCodegLogin()}>
                {t("goToLogin")}
              </Button>
              <Button onClick={() => window.location.reload()}>
                {t("reloadPage")}
              </Button>
            </>
          ) : (
            <Button onClick={() => redirectToCodegLogin()}>
              {t("goToLogin")}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
