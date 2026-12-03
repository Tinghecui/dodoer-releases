// 手机通知（#2244）：控制面命令 `cowork_notify` 的封装，和工作区加载时的令牌核对。
//
// 调法和 `cowork_team` 一样走 `getTransport().call`：浏览器里是同源的
// POST /api/cowork_notify，由 CoTeam 的 nginx 交给控制面。四个 op：
//   - `status`（可带 `token`）→ `{available, enabled, tokenCurrent, hideContent}`；
//   - `register`（`token`、`env`）、`unregister`（`token`）、`set`（`hideContent`）
//     → `{ok: true}`。
// 错误格式和 `cowork_team` 一样，复用它的 `toCoworkTeamError`；会话过期时回
// `{signedOut: true}`，这里当 `signed_out` 错误抛，不重试。控制面还没上线时命令
// 404（或 codeg-server 回 501），调用方当作「这台服务器还没配置手机通知」。
//
// 偏好存在控制面（跟账户走），这里不读写 localStorage。令牌原样传，不写日志。

import { useEffect } from "react"

import { getTransport } from "@/lib/transport"

import { hasShellPush, shellPushStatus, type ShellPushEnv } from "./shell-push"
import {
  CoworkTeamError,
  isSignedOut,
  TEAM_SIGNED_OUT_CODE,
  toCoworkTeamError,
} from "./team"

export const COWORK_NOTIFY_COMMAND = "cowork_notify"

export interface CoworkNotifyStatus {
  /** 这台服务器配好了手机通知。 */
  available: boolean
  /** 这个账户开着手机通知（有登记过的手机）。 */
  enabled: boolean
  /** 带来的 `token` 就是服务器记着的那个。 */
  tokenCurrent: boolean
  hideContent: boolean
}

/** 调一次 `cowork_notify`；失败、signedOut 一律抛 `CoworkTeamError`。 */
async function callNotify(
  op: string,
  args: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  let raw: unknown
  try {
    raw = await getTransport().call<unknown>(COWORK_NOTIFY_COMMAND, {
      ...args,
      op,
    })
  } catch (err) {
    throw toCoworkTeamError(err)
  }
  if (isSignedOut(raw)) throw new CoworkTeamError(TEAM_SIGNED_OUT_CODE, "")
  return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
}

async function callOk(op: string, args: Record<string, unknown>) {
  const raw = await callNotify(op, args)
  if (raw.ok !== true) throw new CoworkTeamError("unknown", "")
}

export async function notifyStatus(
  token?: string
): Promise<CoworkNotifyStatus> {
  const raw = await callNotify("status", token ? { token } : {})
  return {
    available: raw.available === true,
    enabled: raw.enabled === true,
    tokenCurrent: raw.tokenCurrent === true,
    hideContent: raw.hideContent === true,
  }
}

export function notifyRegister(
  token: string,
  env: ShellPushEnv | string
): Promise<void> {
  return callOk("register", { token, env })
}

export function notifyUnregister(token: string): Promise<void> {
  return callOk("unregister", { token })
}

export function notifySetHideContent(hideContent: boolean): Promise<void> {
  return callOk("set", { hideContent })
}

// ─── 加载时核对令牌 ─────────────────────────────────────────────────────────

let checking: Promise<void> | null = null

async function runCheck(): Promise<void> {
  try {
    const push = await shellPushStatus()
    if (push.permission !== "granted" || !push.token) return
    const status = await notifyStatus(push.token)
    if (status.enabled && !status.tokenCurrent) {
      await notifyRegister(push.token, push.env)
    }
  } catch {
    // 壳没有这个操作、控制面没上线、登录过期：都不提示，下次加载再核对
  }
}

/**
 * 手机的推送令牌会变（重装、换机、系统刷新）。这部手机开着通知、服务器记着的
 * 却不是现在的令牌时，静默重新登记。没有推送标记时一个请求都不发；同一次页面
 * 加载最多核对一次，任何一步失败都不提示用户。
 */
export function checkShellPushToken(): Promise<void> {
  if (checking) return checking
  if (!hasShellPush()) return Promise.resolve()
  checking = runCheck()
  return checking
}

/** 工作区挂载时核对一次令牌（见 `checkShellPushToken`）。 */
export function ShellPushTokenSync(): null {
  useEffect(() => {
    void checkShellPushToken()
  }, [])
  return null
}

/** 只给测试用：回到页面刚加载时的样子。 */
export function resetShellPushTokenCheckForTests(): void {
  checking = null
}
