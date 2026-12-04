"use client"

// #2172：桌面版远程窗口里，团队功能（分享、「分享给我的」、收件箱）探测回
// 「没登录」时，在侧栏范围切换的位置说一句为什么、怎么办。
//
// 判断依据：远程窗口的请求由 Rust 代发，不带 cookie。连接用的是设备凭据时，
// 服务器要么认出人、要么回 401（整个窗口登出）；只有不是设备凭据（比如以前
// 用访问密码手动加的连接）才会回 `{ signedOut: true }`。以后 Rust 客户端带上
// cookie 了，这个判断要跟着改。
//
// 网页版回 signedOut 是门户登录过期，保持原样（不提示，等下一次探测）；本机
// 窗口没有这条命令，调用失败，也不提示。
//
// 提示可以关掉：按连接记在本机，关掉后这个连接不再显示，直到探测结果变成
// 别的（可用了、别的原因不可用）再回到「没登录」。

import { useEffect, useState } from "react"
import { X } from "lucide-react"
import { useTranslations } from "next-intl"
import { getActiveRemoteConnectionId } from "@/lib/transport"
import { isRemoteDesktopWindow } from "@/lib/platform"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"

/** 关掉提示记在本机的键，按远程连接分开。 */
export function teamConnectHintKey(connectionId: number): string {
  return `cowork.team.connectHintDismissed.${connectionId}`
}

function readDismissed(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === "1"
  } catch {
    return false
  }
}

function writeDismissed(key: string, dismissed: boolean): void {
  try {
    if (dismissed) window.localStorage.setItem(key, "1")
    else window.localStorage.removeItem(key)
  } catch {
    // 存不了（隐私模式等）：这次照样关掉，下次打开窗口还会显示。
  }
}

export function TeamConnectHint() {
  const t = useTranslations("CoworkTeam")
  const signedOut = useCoworkTeamStore(
    (s) => s.probeFailure?.reason === "signed_out"
  )
  // 探测结果明确不是「没登录」：可用了，或者探测写了别的不可用原因。只看
  // probed 不够：别的命令（含探测自己的 status）收到 signedOut 时先不带原因
  // 收起入口，这一下 probed 为真、probeFailure 还是 null（#2358）。
  const notSignedOut = useCoworkTeamStore(
    (s) =>
      s.available ||
      (s.probeFailure !== null && s.probeFailure.reason !== "signed_out")
  )
  const remote = isRemoteDesktopWindow()
  const connectionId = remote ? getActiveRemoteConnectionId() : null
  const key = connectionId === null ? null : teamConnectHintKey(connectionId)
  // 这次打开窗口期间点过关掉；记在本机的那份在下面的 effect 里跟着结果清掉。
  const [dismissedNow, setDismissedNow] = useState(false)

  // 探测结果不再是「没登录」：清掉关掉的记录，下次再回「没登录」时重新提示。
  useEffect(() => {
    if (!key || !notSignedOut) return
    writeDismissed(key, false)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDismissedNow(false)
  }, [key, notSignedOut])

  if (!key || !signedOut || dismissedNow || readDismissed(key)) return null

  return (
    <div className="shrink-0 px-2 pb-1">
      <div
        role="status"
        data-team-connect-hint=""
        className="flex items-start gap-1.5 rounded-[0.625rem] bg-[var(--g-hover)] px-2 py-1.5 text-[0.75rem] leading-snug text-[var(--ink2)]"
      >
        <span className="min-w-0 flex-1">{t("connectHint")}</span>
        <button
          type="button"
          aria-label={t("connectHintDismiss")}
          onClick={() => {
            writeDismissed(key, true)
            setDismissedNow(true)
          }}
          className="-mr-0.5 shrink-0 rounded p-0.5 outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="size-3" aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
