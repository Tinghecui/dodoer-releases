"use client"

import { useEffect, useSyncExternalStore } from "react"
import { ShieldAlert } from "lucide-react"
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
import {
  redirectToCodegLogin,
  reloadThroughPortalLogin,
} from "@/lib/transport/web-auth"
import { COWORK_BUILD } from "@/lib/cowork/brand"
import { getCachedCoworkInfo } from "@/lib/cowork/info"
import { COWORK_SSO_TOKEN } from "@/lib/cowork/sso"
import { isIosShell } from "@/lib/transport/detect"

/**
 * #2462：会话过期后的「去登录」（#2658 起前置代理登录过期那种也用它）。Cowork 构建、服务器在门户后面（已经知道
 * `cowork_info` 的 portal 为真）时整页重新打开当前地址，经门户登录回到这一页；
 * 没有门户、还不知道、非 Cowork 构建和 iOS 壳（壳有自己记着的令牌，走登录页
 * 那条路）照旧去 /login。
 */
function goToLoginAfterSessionExpired(): void {
  if (COWORK_BUILD && !isIosShell() && getCachedCoworkInfo()?.portal === true) {
    reloadThroughPortalLogin(COWORK_SSO_TOKEN)
    return
  }
  redirectToCodegLogin()
}

/**
 * Global, single-instance guard mounted once at the root layout. Watches the
 * web transport's connection health and renders a blocking dialog when the
 * session has expired (prompting re-login). While the link is merely lost it
 * draws nothing here: #2161 moved that notice into a small "Offline · Retry"
 * badge in the sidebar head / mobile title bar (`WebOfflineBadge`), so it no
 * longer floats over the conversation title. It still owns the browser
 * online / offline / wake listeners that drive reconnecting. Inert outside web
 * mode — the store returns "connected" for SSR / desktop / remote-desktop.
 */
export function WebConnectionGuard() {
  const t = useTranslations("WebConnection")
  const state = useSyncExternalStore(
    subscribeWebConnection,
    getWebConnectionSnapshot,
    getWebConnectionServerSnapshot
  )
  const pathname = usePathname()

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
  // 断线时的离线标记不归这里（见 WebOfflineBadge）。
  const onLoginPage = pathname?.startsWith("/login") ?? false
  const showUnauthorized = state === "unauthorized" && !onLoginPage
  // A proxy in front of Codeg (e.g. Cloudflare Access) rejected the request:
  // its session expired, not the Codeg token. A top-level reload lets the
  // proxy run its own login flow and keeps the token; "Go to login" stays as
  // the way out should the proxy keep refusing after the reload.
  const showProxyUnauthorized = state === "proxyUnauthorized" && !onLoginPage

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
              {/* #2658：门户后面清了 cookie 时被 nginx 拦下，弹的是这一种；
                  「去登录」同样经门户回到原页，不先跳 /login */}
              <Button
                variant="outline"
                onClick={() => goToLoginAfterSessionExpired()}
              >
                {t("goToLogin")}
              </Button>
              <Button onClick={() => window.location.reload()}>
                {t("reloadPage")}
              </Button>
            </>
          ) : (
            <Button onClick={() => goToLoginAfterSessionExpired()}>
              {t("goToLogin")}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
