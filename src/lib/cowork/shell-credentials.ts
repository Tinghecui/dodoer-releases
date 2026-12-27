// iOS 壳里自动记住这台服务器的登录（#2064）。
//
// 门户模式下网页只拿着占位符令牌，靠门户 cookie 登录，门户一过期、在哪台上点了
// 退出，同一个域名下的服务器全都要重新登录。壳带凭证接口时，照电脑版「在桌面
// app 里打开」那一套换一个「我的设备」令牌交给壳存进钥匙串：
//   1. `POST /_cowork/desktop-link`（带门户 cookie）拿一次性链接，取里面的 `code`；
//   2. 向壳要这台上次的令牌（`previousCredential`），换令牌时当 `previous` 交给门户，
//      沿用「我的设备」里的同一条，不会每退出一次就多一台设备；
//   3. `POST /_cowork/desktop-token`（`{code, device, previous}`）换到 `{token, name}`；
//   4. `setCredential` 交给壳，再把本地令牌换成新令牌。
// 只在当前那台还没记着（`account` 是 `null`）、门户模式、本地令牌是占位符时走，
// 一个页面加载最多自动走一次；失败不弹窗、不重试，「设置 → 账户 → 服务器」里那
// 一行显示原因和「重试」按钮。

import { useSyncExternalStore } from "react"

import {
  hasShellCredentials,
  listShellServers,
  previousShellCredential,
  setShellCredential,
} from "./shell-servers"
import { COWORK_SSO_TOKEN } from "./sso"

/**
 * 现在只有这里（iOS 壳）用它，别再加新的调用方：电脑上的「在桌面 app 里打开」去门户的
 * 「桌面版」卡片上点。改从门户记住登录的新版应用发出去、旧版没人用了以后，这条和控制面
 * 的 `/api/_desktop_link` 一起去掉。
 */
export const COWORK_DESKTOP_LINK_URL = "/_cowork/desktop-link"
export const COWORK_DESKTOP_TOKEN_URL = "/_cowork/desktop-token"

/** 换令牌时报给门户的设备名，在门户「我的设备」里显示。 */
export const SHELL_DEVICE_NAME = "iPhone（CoTeam 应用）"

const TOKEN_KEY = "codeg_token"

export type ShellRememberState =
  | { status: "idle" }
  | { status: "running"; url: string }
  | { status: "done"; url: string; account: string }
  /** `error` 是壳的错误代码（`notFound`、`invalid`）或门户、网络给的原话。 */
  | { status: "failed"; url: string; error: string }

let state: ShellRememberState = { status: "idle" }
let attempted = false
let checking: Promise<void> | null = null
const listeners = new Set<() => void>()

function setState(next: ShellRememberState) {
  state = next
  for (const listener of listeners) listener()
}

function storedToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function postJson(
  url: string,
  body?: unknown
): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    redirect: "manual",
    headers:
      body === undefined
        ? { Accept: "application/json" }
        : { Accept: "application/json", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = (await res.json().catch(() => null)) as Record<
    string,
    unknown
  > | null
  if (!res.ok) {
    const message = (json?.error as { message?: unknown } | undefined)?.message
    throw new Error(
      typeof message === "string" && message ? message : `HTTP ${res.status}`
    )
  }
  return json ?? {}
}

/** 一次性链接 `codeg://cowork/connect?url=…&code=…` 里的 `code`。 */
function linkCode(link: unknown): string {
  if (typeof link !== "string" || !link.startsWith("codeg://cowork/connect?")) {
    throw new Error("unexpected response")
  }
  const code = new URLSearchParams(link.slice(link.indexOf("?") + 1)).get(
    "code"
  )
  if (!code) throw new Error("unexpected response")
  return code
}

async function remember(url: string): Promise<void> {
  setState({ status: "running", url })
  try {
    const link = await postJson(COWORK_DESKTOP_LINK_URL)
    const code = linkCode(link.link)
    const previous = await previousShellCredential(url)
    const answer = await postJson(COWORK_DESKTOP_TOKEN_URL, {
      code,
      device: SHELL_DEVICE_NAME,
      ...(previous ? { previous } : {}),
    })
    const token = answer.token
    if (typeof token !== "string" || !token) {
      throw new Error("unexpected response")
    }
    const account = typeof answer.name === "string" ? answer.name : ""
    const saved = await setShellCredential(url, token, account)
    if (!saved.ok) {
      setState({ status: "failed", url, error: saved.error })
      return
    }
    try {
      localStorage.setItem(TOKEN_KEY, token)
    } catch {
      // 存不了本地令牌：壳下次加载页面时会设好
    }
    setState({ status: "done", url, account })
  } catch (err) {
    setState({ status: "failed", url, error: messageOf(err) })
  }
}

/**
 * 条件满足时自动记住当前这台的登录（见文件头）。`portal` 是门户模式
 * （`useCoworkInfo().portal`）。一个页面加载最多真正走一次。
 */
export function maybeRememberShellLogin(portal: boolean): Promise<void> {
  if (attempted || checking) return checking ?? Promise.resolve()
  if (!portal || !hasShellCredentials()) return Promise.resolve()
  if (storedToken() !== COWORK_SSO_TOKEN) return Promise.resolve()
  checking = (async () => {
    try {
      const list = await listShellServers()
      const current = list.servers.find((s) => s.url === list.current)
      if (!current || current.account !== null) return
      attempted = true
      await remember(current.url)
    } catch {
      // 壳的 list 没接住：这次不走，下次挂载再看
    } finally {
      checking = null
    }
  })()
  return checking
}

/** 「重试」按钮：对这台重走一遍。 */
export function retryRememberShellLogin(url: string): Promise<void> {
  if (state.status === "running") return Promise.resolve()
  attempted = true
  return remember(url)
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function snapshot(): ShellRememberState {
  return state
}

export function useShellRememberState(): ShellRememberState {
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}

/** 只给测试用：回到页面刚加载时的样子。 */
export function resetShellRememberForTests(): void {
  attempted = false
  checking = null
  state = { status: "idle" }
}
