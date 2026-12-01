// iOS 壳管「已保存的服务器」的接口（#1986）。壳在每个页面脚本运行前注入
// `window.__CODEG_SHELL__ = "ios"` 和 `window.__CODEG_SHELL_SERVERS__ = 1`，网页
// 调 `window.webkit.messageHandlers.coteamShell.postMessage(请求)`，拿回一个
// Promise（iOS 14 起 WKScriptMessageHandlerWithReply 的行为），结果是普通对象；
// 请求格式不对时 Promise reject。
//
// 地址的补全（不写协议时补 https，IP、localhost、没有点的名字补 http）由壳做，
// 网页原样传用户输入。旧版壳没有这个接口：`hasShellServers()` 为假，「服务器」
// 一节不显示，「切换服务器」照旧回壳的启动页。

import { isIosShell } from "@/lib/transport/detect"

declare global {
  interface Window {
    /// iOS 壳带「服务器管理」接口时注入的版本号，现在是 1（#1986）。
    __CODEG_SHELL_SERVERS__?: number
  }
}

export interface ShellServer {
  url: string
  /** 没起名字时是空字符串，界面显示地址的主机名（带端口）。 */
  name: string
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
  | { op: "add"; url: string; name: string }
  | { op: "update"; url: string; newUrl: string; name: string }
  | { op: "remove"; url: string }
  | { op: "open"; url: string }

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
        const entry = item as { url?: unknown; name?: unknown } | null
        if (typeof entry?.url !== "string") return []
        return [
          {
            url: entry.url,
            name: typeof entry.name === "string" ? entry.name : "",
          },
        ]
      })
    : []
  return {
    servers,
    current: typeof raw?.current === "string" ? raw.current : null,
  }
}

export async function addShellServer(
  url: string,
  name: string
): Promise<ShellServerResult> {
  return asResult(await call({ op: "add", url, name }))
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

/** 没起名字的服务器显示的名字：地址的主机名，带端口。 */
export function shellServerLabel(server: ShellServer): string {
  if (server.name.trim()) return server.name
  try {
    return new URL(server.url).host || server.url
  } catch {
    return server.url
  }
}
