// SSR-safe adapter between the `WebTransport` connection-health state machine
// and React's `useSyncExternalStore`. Kept as plain functions (no context,
// no hooks) so the single global `<WebConnectionGuard>` can subscribe without
// threading the transport singleton through the tree.
//
// Every accessor is guarded three ways:
//   1. SSR / static-export prerender (`window` undefined) → stable "connected"
//      so the dialog never renders server-side and hydration stays clean.
//   2. Non-web runtime (Tauri desktop) → no-op; desktop has no browser WS.
//   3. Remote-desktop windows → no-op; those use their own full-screen
//      "connection expired" gate (see remote-connection-context.tsx) and must
//      not stack a second dialog.

import { detectEnvironment } from "./detect"
import { getShellTransport, isRemoteDesktopMode } from "./index"
import type { UnauthorizedSource } from "./web-auth"
import type { Transport } from "./types"
import type { WebConnState, WebTransport } from "./web-transport"

// Module-level constant so `getServerSnapshot` returns a STABLE reference on
// every call — React warns / loops if the server snapshot identity changes.
const CONNECTED: WebConnState = "connected"

const noop = () => {}

// Resolve the active WebTransport, or null when the reconnect dialog must stay
// dormant (SSR, desktop, remote-desktop). The shape check is belt-and-braces:
// the env guard already guarantees a WebTransport, but it keeps a future
// transport swap from crashing the dialog plumbing.
function webTransport(): WebTransport | null {
  if (typeof window === "undefined") return null
  if (detectEnvironment() !== "web" || isRemoteDesktopMode()) return null
  // #2161：离线状态现在被很多组件读（置灰的按钮、输入框说明），连接还造不出来
  // 的环境（单元测试里没有网页连接）就当作没有，保持安静，不让整个组件崩掉。
  let transport: Transport
  try {
    transport = getShellTransport()
  } catch {
    return null
  }
  if (
    typeof (transport as Partial<WebTransport>).subscribeConnection !==
    "function"
  ) {
    return null
  }
  return transport as WebTransport
}

/** Whether this page was served by the server it talks to — false on desktop
 *  and in remote-desktop windows, whose pages ship with the app. */
export function usesWebTransport(): boolean {
  return webTransport() !== null
}

export function subscribeWebConnection(callback: () => void): () => void {
  const transport = webTransport()
  if (!transport) return noop
  return transport.subscribeConnection(callback)
}

export function getWebConnectionSnapshot(): WebConnState {
  return webTransport()?.getConnectionSnapshot() ?? CONNECTED
}

export function getWebConnectionServerSnapshot(): WebConnState {
  return CONNECTED
}

/** Manual "Reconnect now" from the dialog: forces an immediate health probe. */
export function reconnectWebNow(): void {
  webTransport()?.reconnectNow()
}

/**
 * #1440：登录成功、进工作区之前调：之前被拒过的连接用新令牌重新探测、重连，
 * 免得工作区里又弹「会话已过期」。没被拒过时什么都不做。桌面端不做事。
 */
export function resumeWebAfterLogin(): void {
  // 只是顺带复位连接状态：这里出了任何错都不能挡住登录页跳进工作区。
  try {
    webTransport()?.resumeAfterLogin()
  } catch (err) {
    console.warn("[web-connection] resume after login failed:", err)
  }
}

/**
 * Funnel a definitive HTTP 401 (e.g. from a raw file-upload fetch in
 * `lib/api.ts` that bypasses `WebTransport.call`) into the same unauthorized
 * dialog state, rather than an abrupt redirect. No-op off the web shell.
 */
export function notifyWebUnauthorized(source: UnauthorizedSource): void {
  webTransport()?.markUnauthorized(source)
}

/**
 * Cowork fork: the browser reports the network gone (`offline`). Enters the
 * same reconnecting state as a dropped socket — an offline browser keeps an
 * established WebSocket open, so without this nothing would notice. No-op off
 * the web shell and unless the link is currently "connected".
 */
export function noteWebNetworkLost(): void {
  webTransport()?.noteNetworkLost()
}

/**
 * #2161：「现在是否离线」的唯一判断。网页和服务器之间的连接断了、正在重连
 * （`reconnecting`）就算离线；会话过期那两种不算（那是要重新登录，不是没网）。
 * 侧栏、离线标记、输入框说明、置灰的按钮都用它，不再各自猜。
 */
export function isWebOfflineState(state: WebConnState): boolean {
  return state === "reconnecting"
}

/** 当前是否离线（桌面端、远程桌面窗口、SSR 永远是 false）。 */
export function getWebOfflineSnapshot(): boolean {
  return isWebOfflineState(getWebConnectionSnapshot())
}

export function getWebOfflineServerSnapshot(): boolean {
  return false
}
