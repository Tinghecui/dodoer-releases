// 「我是谁、连的是哪台」（#2461）：账户菜单和「设置 → 账户」最上面显示的身份。
//
// 名字来自 `cowork_team` 的 `status`（store 的 `identity`，由探测写，个人模式
// 下也有）；服务器是 `getServerBaseUrl()` 的主机名（带端口，不带协议）。
// 不新加请求：工作区里侧栏的轮询器已经在探 `status`；设置页单独打开时 store
// 还没探过，挂载时探一次（和轮询器同时探时合成一次请求）。

import { useEffect } from "react"
import { probeCoworkTeam } from "@/lib/cowork/team"
import { getServerBaseUrl } from "@/lib/transport"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"

export interface CoworkIdentityView {
  /** 显示名，没填显示名时是用户名。 */
  displayName: string
  /** 显示名和用户名不同时的用户名，作次要文字跟在后面；相同时是空字符串。 */
  username: string
  admin: boolean
}

/** 服务器的主机名（带端口）；地址解析不了时是空字符串。 */
export function coworkServerHost(): string {
  try {
    return new URL(getServerBaseUrl()).host
  } catch {
    return ""
  }
}

/** store 里的身份换成界面要显示的样子；不知道是谁时是 null。 */
export function coworkIdentityView(
  identity: { name: string; label: string; admin: boolean } | null
): CoworkIdentityView | null {
  if (!identity || identity.name === "") return null
  const label = identity.label.trim()
  const displayName = label || identity.name
  return {
    displayName,
    username: displayName === identity.name ? "" : identity.name,
    admin: identity.admin,
  }
}

/**
 * 当前身份和服务器主机名。`probe` 为真且 store 还没探过 `status` 时，挂载时
 * 探一次（只这一次，之后跟着轮询器的结果走）。
 */
export function useCoworkIdentity(probe: boolean): {
  identity: CoworkIdentityView | null
  host: string
} {
  const raw = useCoworkTeamStore((state) => state.identity)
  useEffect(() => {
    if (!probe) return
    if (useCoworkTeamStore.getState().probed) return
    void probeCoworkTeam()
  }, [probe])
  return { identity: coworkIdentityView(raw), host: coworkServerHost() }
}
