// 「我的设备」（`cowork_team` 的 devices、device_add、device_revoke，契约在
// control/docs/accounts-and-sharing.md）。设备令牌是进工作环境的钥匙：只在
// `teamDeviceAdd` 的返回值里出现一次，拿到的人只能放在自己的组件内存里，不进状态库、
// 本地存储、提示条、日志、错误上报。

import {
  callCoworkTeam,
  CoworkTeamError,
  toCoworkTeamError,
} from "@/lib/cowork/team"

/** `status` 的 `capabilities` 里有这一项才有这几个操作；老控制面没有。 */
export const DEVICES_CAPABILITY = "devices"

export interface TeamDevice {
  id: string
  name: string
  /** `desktop` 是一键连接的桌面版，别的是自己填地址和令牌的。 */
  kind: "desktop" | "app"
  lastUsedAt: string | null
  lastIp: string | null
  /** 发这个请求的就是这一台。凭门户会话来的浏览器没有「这台」。 */
  current: boolean
}

export interface TeamDeviceList {
  devices: TeamDevice[]
  max: number
  /** 这里能不能添加；凭设备令牌连的窗口不能，是 null。 */
  add: { twoFactor: boolean } | null
}

export interface NewTeamDevice {
  name: string
  url: string
  token: string
}

type Raw = Record<string, unknown>
const obj = (raw: unknown): Raw =>
  raw !== null && typeof raw === "object" ? (raw as Raw) : {}
const text = (raw: unknown): string => (typeof raw === "string" ? raw : "")

export async function teamDevices(): Promise<TeamDeviceList> {
  const r = obj(await callCoworkTeam("devices"))
  const list = Array.isArray(r.devices) ? r.devices : []
  return {
    max: typeof r.max === "number" ? r.max : 0,
    add: r.add ? { twoFactor: obj(r.add).twoFactor === true } : null,
    devices: list.map(obj).flatMap((d): TeamDevice[] =>
      text(d.id)
        ? [
            {
              id: text(d.id),
              name: text(d.name) || text(d.id),
              kind: d.kind === "desktop" ? "desktop" : "app",
              lastUsedAt: text(d.lastUsedAt) || null,
              lastIp: text(d.lastIp) || null,
              current: d.current === true,
            },
          ]
        : []
    ),
  }
}

/**
 * 控制面明确说了没添加的错误码（发令牌之前就拒绝了），原因给人看。不在这里的——网关
 * 502 / 504、服务器 500、断网、超时、响应残缺——都算不知道添加没添加。
 */
const ADD_REFUSED: ReadonlySet<string> = new Set([
  "bad_password",
  "second_factor_required",
  "bad_code",
  "locked",
  "rate_limited",
  "invalid",
  "portal_session_required",
  // 认人那一步就拒绝了的
  "must_change_password",
  "two_factor_setup",
  "notice_required",
  "bad_origin",
  "forbidden",
])

/**
 * 添加一台，令牌只在这一次的返回里。不知道添加没添加的一律抛 `unknown`，不带说明：
 * 说明里可能有响应的原文。
 */
export async function teamDeviceAdd(input: {
  name: string
  password: string
  code?: string
}): Promise<NewTeamDevice> {
  let r: Raw
  try {
    r = obj(await callCoworkTeam("device_add", { ...input }))
  } catch (err) {
    const e = toCoworkTeamError(err)
    throw ADD_REFUSED.has(e.code) ? e : new CoworkTeamError("unknown", "")
  }
  const token = text(r.token)
  if (!token) throw new CoworkTeamError("unknown", "")
  return { name: text(r.name) || input.name, url: text(r.url), token }
}

/** 吊销一台。`false`：吊销了，但它已经开着的连接没断成。 */
export async function teamDeviceRevoke(id: string): Promise<boolean> {
  const r = obj(await callCoworkTeam("device_revoke", { id }))
  return typeof r.disconnected === "number"
}
