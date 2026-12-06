// Same-origin portal links. Cowork's nginx answers both paths on every
// employee domain and redirects to the portal, so they work without knowing
// the portal's own hostname.
//
// A desktop window bound to a remote workspace has no portal session (it
// holds the workspace token itself), so there the account page opens in the
// system browser, on the workspace's own domain, and there is no sign-out.
//
// "Open in desktop app" asks cowork-web (via nginx, with the portal session
// cookie) for a one-time `codeg://cowork/connect` link and follows it; the
// desktop app takes over from there. Browser only: a desktop window already
// is the desktop app. iOS 壳里也不提供：壳按网页版运行，但 iPhone 上没有桌面应用接
// codeg:// 链接。

import { isDesktop, isRemoteDesktopWindow, openUrl } from "@/lib/platform"
import { getServerBaseUrl } from "@/lib/transport"
import { navigateInPage } from "@/lib/in-page-navigation"
import { isIosShell } from "@/lib/transport/detect"
import {
  forgetCurrentShellCredential,
  hasShellCredentials,
  hasShellServers,
} from "./shell-servers"
import { clearStoredToken } from "./sso"
import { purgeOfflineCacheBeforeLeave } from "@/lib/offline-cache"
import { clearWorkspaceLocalStateOnSignOut } from "./sign-out-local-state"

export const COWORK_ACCOUNT_URL = "/_cowork/account"
export const COWORK_LOGOUT_URL = "/_cowork/logout"
export const COWORK_DESKTOP_LINK_URL = "/_cowork/desktop-link"

export function openCoworkAccount(): void {
  if (isRemoteDesktopWindow()) {
    void openUrl(`${getServerBaseUrl()}${COWORK_ACCOUNT_URL}`)
    return
  }
  window.location.assign(COWORK_ACCOUNT_URL)
}

/** Whether "sign out" means anything here (see the header comment). */
export function coworkCanSignOut(): boolean {
  return !isRemoteDesktopWindow()
}

/**
 * 退出登录。iOS 壳带凭证接口时（#2064）先让手机忘记这一台记着的登录（不然下次
 * 打开壳又把令牌设回来、自动登录进去），不管成没成功再照旧退出；别的服务器记着
 * 的登录不动。
 *
 * #2660：跳走前先等离线缓存清完（最多约 1.5 秒），再清掉本机的标签、已读记录、
 * 项目路径（草稿和界面偏好保留），最后才跳转。
 */
export async function coworkSignOut(): Promise<void> {
  if (hasShellCredentials()) await forgetCurrentShellCredential()
  clearStoredToken()
  // #2161：这台设备上这个服务器的离线缓存（会话列表和内容）一起清掉。页面一跳
  // 走没做完的删除就被中止，所以等它；超时了标记还在，下次打开时先清。
  await purgeOfflineCacheBeforeLeave()
  // 放在等待之后：等的时候界面可能又写了一遍标签、已读记录。
  clearWorkspaceLocalStateOnSignOut()
  window.location.assign(COWORK_LOGOUT_URL)
}

/** Whether "open in desktop app" makes sense here (see the header comment). */
export function coworkCanOpenInDesktop(): boolean {
  return !isDesktop() && !isIosShell()
}

/**
 * Get a one-time desktop link and hand it to the OS. Rejects with the portal's
 * message (not signed in, not a codeg workspace, ...) for the caller to show.
 */
export async function openCoworkInDesktop(): Promise<void> {
  const res = await fetch(COWORK_DESKTOP_LINK_URL, {
    method: "POST",
    credentials: "same-origin",
    redirect: "manual",
    headers: { Accept: "application/json" },
  })
  const body = (await res.json().catch(() => null)) as {
    link?: unknown
    error?: { message?: unknown }
  } | null
  if (!res.ok) {
    const message = body?.error?.message
    throw new Error(
      typeof message === "string" && message ? message : `HTTP ${res.status}`
    )
  }
  const link = body?.link
  if (typeof link !== "string" || !link.startsWith("codeg://cowork/connect?")) {
    throw new Error("unexpected response")
  }
  window.location.assign(link)
}

/**
 * iOS 壳里「切换服务器」要去的固定地址。从服务器的 https 页面不能直接跳壳的本地协议，
 * 所以导航到这个地址，由壳的导航规则拦下、换成本地启动页（和
 * `mobile/ios-shell/src/navigation.rs` 的 `RETURN_TO_LAUNCHER_URL` 一致）。
 */
export const COWORK_SHELL_LAUNCHER_URL = "https://coteam-shell.invalid/launcher"

/** 「切换服务器」只在 iOS 壳里有意义：浏览器和桌面窗口没有启动页可回。 */
export function coworkCanSwitchServer(): boolean {
  return isIosShell()
}

/** 「设置 → 账户」里「服务器」一节的地址（#1986），打开时滚到那一节。 */
export const COWORK_ACCOUNT_SERVERS_PATH = "/settings/account?focus=servers"

/**
 * 换一个服务器。壳带服务器管理接口时（#1986）去「设置 → 账户」的服务器一节；
 * 旧版壳没有这个接口，照旧回壳的启动页。
 */
export function switchCoworkServer(): void {
  if (hasShellServers()) {
    navigateInPage(COWORK_ACCOUNT_SERVERS_PATH)
    return
  }
  window.location.assign(COWORK_SHELL_LAUNCHER_URL)
}
