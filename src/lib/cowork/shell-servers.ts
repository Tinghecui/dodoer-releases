// iOS 壳管「已保存的服务器」的接口（#1986）。壳在每个页面脚本运行前注入
// `window.__CODEG_SHELL__ = "ios"` 和 `window.__CODEG_SHELL_SERVERS__ = 1`，网页
// 调 `window.webkit.messageHandlers.coteamShell.postMessage(请求)`，拿回一个
// Promise（iOS 14 起 WKScriptMessageHandlerWithReply 的行为），结果是普通对象；
// 请求格式不对时 Promise reject。
//
// 地址的补全（不写协议时补 https，IP、localhost、没有点的名字补 http）由壳做，
// 网页原样传用户输入。旧版壳没有这个接口：`hasShellServers()` 为假，「服务器」
// 一节不显示，「切换服务器」照旧回壳的启动页。
//
// #2064：壳再带「凭证」接口时（多注入 `window.__CODEG_SHELL_CREDENTIALS__ = 1`），
// 每台服务器在手机钥匙串里记一份「我的设备」令牌：`list` 的每一项多一个
// `account`（记着时是名字，手动填令牌的是空字符串，没记着是 `null`），另有
// `setCredential` / `clearCredential` / `previousCredential` 三个请求，`add` 可以
// 带 `token`。壳在页面加载前把本地的 `codeg_token` 设成这台记着的令牌。

import { isIosShell } from "@/lib/transport/detect"

declare global {
  interface Window {
    /// iOS 壳带「服务器管理」接口时注入的版本号，现在是 1（#1986）。
    __CODEG_SHELL_SERVERS__?: number
    /// iOS 壳带「每台服务器记住登录」接口时注入的版本号，现在是 1（#2064）。
    __CODEG_SHELL_CREDENTIALS__?: number
  }
}

export interface ShellServer {
  url: string
  /** 没起名字时是空字符串，界面显示地址的主机名（带端口）。 */
  name: string
  /**
   * 手机上记着这台的登录时是名字（换令牌时门户给的；手动填令牌的是空字符串），
   * 没记着是 `null`。壳没有凭证接口时总是 `null`。
   */
  account: string | null
}

export interface ShellServerList {
  servers: ShellServer[]
  /** 正在用的那台的 `url`。 */
  current: string | null
}

export type ShellServerError = "invalid" | "duplicate" | "current" | "notFound"

export type ShellServerResult =
  | { ok: true; url?: string }
  | { ok: false; error: ShellServerError | string }

type ShellRequest =
  | { op: "list" }
  | { op: "add"; url: string; name: string; token?: string }
  | { op: "update"; url: string; newUrl: string; name: string }
  | { op: "remove"; url: string }
  | { op: "open"; url: string }
  | { op: "setCredential"; url: string; token: string; account: string }
  | { op: "clearCredential"; url: string }
  | { op: "previousCredential"; url: string }

interface ShellHandler {
  postMessage: (request: ShellRequest) => Promise<unknown>
}

function shellHandler(): ShellHandler | null {
  if (typeof window === "undefined") return null
  const webkit = (window as unknown as { webkit?: unknown }).webkit as
    | { messageHandlers?: { coteamShell?: Partial<ShellHandler> } }
    | undefined
  const handler = webkit?.messageHandlers?.coteamShell
  return typeof handler?.postMessage === "function"
    ? (handler as ShellHandler)
    : null
}

/** 是不是在带「服务器管理」接口的 iOS 壳里。 */
export function hasShellServers(): boolean {
  return (
    isIosShell() &&
    window.__CODEG_SHELL_SERVERS__ === 1 &&
    shellHandler() !== null
  )
}

/** 壳还带「每台服务器记住登录」的凭证接口（#2064）。 */
export function hasShellCredentials(): boolean {
  return hasShellServers() && window.__CODEG_SHELL_CREDENTIALS__ === 1
}

async function call(request: ShellRequest): Promise<unknown> {
  const handler = shellHandler()
  if (!handler) throw new Error("shell server API unavailable")
  return handler.postMessage(request)
}

function asResult(raw: unknown): ShellServerResult {
  const value = (raw ?? {}) as { ok?: unknown; url?: unknown; error?: unknown }
  if (value.ok === true) {
    return typeof value.url === "string"
      ? { ok: true, url: value.url }
      : { ok: true }
  }
  return {
    ok: false,
    error: typeof value.error === "string" ? value.error : "unknown",
  }
}

export async function listShellServers(): Promise<ShellServerList> {
  const raw = (await call({ op: "list" })) as {
    servers?: unknown
    current?: unknown
  } | null
  const servers = Array.isArray(raw?.servers)
    ? raw.servers.flatMap((item): ShellServer[] => {
        const entry = item as {
          url?: unknown
          name?: unknown
          account?: unknown
        } | null
        if (typeof entry?.url !== "string") return []
        return [
          {
            url: entry.url,
            name: typeof entry.name === "string" ? entry.name : "",
            account: typeof entry.account === "string" ? entry.account : null,
          },
        ]
      })
    : []
  return {
    servers,
    current: typeof raw?.current === "string" ? raw.current : null,
  }
}

/** `token` 非空时（只在有凭证接口时传）壳添加的同时记下这台的登录。 */
export async function addShellServer(
  url: string,
  name: string,
  token?: string
): Promise<ShellServerResult> {
  const trimmed = token?.trim() ?? ""
  return asResult(
    await call(
      trimmed
        ? { op: "add", url, name, token: trimmed }
        : { op: "add", url, name }
    )
  )
}

export async function updateShellServer(
  url: string,
  newUrl: string,
  name: string
): Promise<ShellServerResult> {
  return asResult(await call({ op: "update", url, newUrl, name }))
}

export async function removeShellServer(
  url: string
): Promise<ShellServerResult> {
  return asResult(await call({ op: "remove", url }))
}

/** 成功后壳把整个页面切到那台服务器，网页不用自己跳转。 */
export async function openShellServer(url: string): Promise<ShellServerResult> {
  return asResult(await call({ op: "open", url }))
}

/** 让手机记住这台的登录令牌（#2064）。 */
export async function setShellCredential(
  url: string,
  token: string,
  account: string
): Promise<ShellServerResult> {
  return asResult(await call({ op: "setCredential", url, token, account }))
}

/** 让手机忘记这台的登录。不去门户吊销设备，壳把令牌留作下次的 `previous`。 */
export async function clearShellCredential(
  url: string
): Promise<ShellServerResult> {
  return asResult(await call({ op: "clearCredential", url }))
}

/** 这台现在记着的、或上次忘记的令牌，换新令牌时当 `previous` 交给门户。 */
export async function previousShellCredential(
  url: string
): Promise<string | null> {
  const raw = (await call({ op: "previousCredential", url })) as {
    token?: unknown
  } | null
  return typeof raw?.token === "string" && raw.token ? raw.token : null
}

/**
 * 退出登录、记住的令牌被拒时：让手机忘记正在用的这一台。没有凭证接口时什么都
 * 不发；壳出错也不抛，调用方照旧往下走。
 */
export async function forgetCurrentShellCredential(): Promise<void> {
  if (!hasShellCredentials()) return
  try {
    const { current } = await listShellServers()
    if (current) await clearShellCredential(current)
  } catch {
    // 壳没接住：本地令牌照样清掉，下次打开最多再自动登录一次
  }
}

/** 没起名字的服务器显示的名字：地址的主机名，带端口。 */
export function shellServerLabel(server: ShellServer): string {
  if (server.name.trim()) return server.name
  try {
    return new URL(server.url).host || server.url
  } catch {
    return server.url
  }
}
