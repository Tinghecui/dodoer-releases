// iOS 壳的推送接口（#2244）。壳带推送时多注入 `window.__CODEG_SHELL_PUSH__ = 1`，
// 网页和「服务器管理」一样调 `window.webkit.messageHandlers.coteamShell
// .postMessage(请求)` 拿回 Promise（见 `shell-servers.ts` 文件头）。两个请求：
//   - `{op: "pushStatus"}`：只读现在的授权和令牌，不弹授权框；
//   - `{op: "pushEnable"}`：没决定过时弹系统授权框，再交出令牌。
// 都回 `{ permission, token, env }`。`token` 是不透明字符串（经中转站发通知，
// 不一定是 Apple 的十六进制推送编号），原样交给 `cowork_notify`，不校验格式、
// 不截断，也不写进日志和遥测。
//
// 壳只管授权和交出令牌，向服务器登记由网页做（`notify.ts`）。旧版壳、浏览器、
// 电脑版没有这个标记：`hasShellPush()` 为假，「手机通知」一节不显示。

import { isIosShell } from "@/lib/transport/detect"

declare global {
  interface Window {
    /// iOS 壳带推送接口时注入的版本号，现在是 1（#2244）。
    __CODEG_SHELL_PUSH__?: number
  }
}

export type ShellPushPermission = "granted" | "denied" | "undetermined"
export type ShellPushEnv = "production" | "sandbox"

export interface ShellPushState {
  permission: ShellPushPermission
  /** 没授权、或手机还没拿到时是 `null`。 */
  token: string | null
  env: ShellPushEnv
}

type PushRequest = { op: "pushStatus" } | { op: "pushEnable" }

interface PushHandler {
  postMessage: (request: PushRequest) => Promise<unknown>
}

function pushHandler(): PushHandler | null {
  if (typeof window === "undefined") return null
  const webkit = (window as unknown as { webkit?: unknown }).webkit as
    | { messageHandlers?: { coteamShell?: Partial<PushHandler> } }
    | undefined
  const handler = webkit?.messageHandlers?.coteamShell
  return typeof handler?.postMessage === "function"
    ? (handler as PushHandler)
    : null
}

/** 是不是在带推送接口的 iOS 壳里。 */
export function hasShellPush(): boolean {
  return (
    isIosShell() && window.__CODEG_SHELL_PUSH__ === 1 && pushHandler() !== null
  )
}

function asState(raw: unknown): ShellPushState {
  const value = (raw ?? {}) as {
    permission?: unknown
    token?: unknown
    env?: unknown
  }
  const permission: ShellPushPermission =
    value.permission === "granted" || value.permission === "denied"
      ? value.permission
      : "undetermined"
  return {
    permission,
    token: typeof value.token === "string" && value.token ? value.token : null,
    env: value.env === "sandbox" ? "sandbox" : "production",
  }
}

async function call(request: PushRequest): Promise<ShellPushState> {
  const handler = pushHandler()
  if (!handler) throw new Error("shell push API unavailable")
  return asState(await handler.postMessage(request))
}

/** 现在的授权和令牌，不弹授权框。 */
export function shellPushStatus(): Promise<ShellPushState> {
  return call({ op: "pushStatus" })
}

/** 没决定过时弹系统授权框；只在用户打开总开关时调。 */
export function shellPushEnable(): Promise<ShellPushState> {
  return call({ op: "pushEnable" })
}
