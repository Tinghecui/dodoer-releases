"use client"

// 项目邀请和「交给我的」：收件箱（`team-inbox.tsx`）和「设置 → 账户」的「项目」
// 一组（`account-projects.tsx`）共用的数据和动作。邀请两边看的是 store 里同一份
// `summary`：在一边接受或拒绝，另一边那条同时没有。

import { useCallback, useEffect, useRef, useState } from "react"
import { markHandoffsSeen } from "@/lib/cowork/handoffs-seen"
import { lastSeenText } from "@/lib/cowork/host-devices"
import type { useCoworkText } from "@/lib/cowork/i18n"
import {
  TEAM_SIGNED_OUT_CODE,
  refreshCoworkTeamSummary,
  teamHandoffs,
  teamProjectInviteAccept,
  teamProjectInviteDecline,
  toCoworkTeamError,
  type CoworkTeamSummary,
  type TeamHandoffItem,
  type TeamProjectInvite,
} from "@/lib/cowork/team"
import { openUrl } from "@/lib/platform"
import { isDesktop } from "@/lib/transport"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  PROJECT_INVITES_CAPABILITY,
  useCoworkTeamStore,
} from "@/stores/cowork-team-store"

type SummaryPatch = (summary: CoworkTeamSummary) => CoworkTeamSummary

/**
 * 本地改一下 store 里的 `summary`（标了已读之后先把数字减掉）。返回写进去的
 * 那个对象，收件箱靠它认出「这是自己改的，不用重拉分享列表」。
 */
export function patchTeamSummary(
  patch: SummaryPatch
): CoworkTeamSummary | null {
  const store = useCoworkTeamStore.getState()
  const summary = store.summary
  if (!summary) return null
  const next = patch(summary)
  store.setSummary(next)
  return useCoworkTeamStore.getState().summary === next ? next : null
}

function withoutProjectInvite(project: string): SummaryPatch {
  return (s) => ({
    ...s,
    projectInvites: (s.projectInvites ?? []).filter(
      (i) => i.project !== project
    ),
  })
}

/** 老控制面没有项目邀请这一套，也就没有 `handoffs`：不去问。 */
export function useProjectInvitesSupported(): boolean {
  return useCoworkTeamStore(
    (s) => s.status?.capabilities?.includes(PROJECT_INVITES_CAPABILITY) ?? false
  )
}

/** 组件还挂着没有：请求回来时用。 */
function useMounted() {
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  return mounted
}

/**
 * 接受或拒绝一份项目邀请：成功了才拿掉、马上重拉 summary；接受成功后重新读一次
 * 文件夹列表，项目马上出现在侧栏。没成功留在原处可重试。
 *
 * `patch` 是把邀请从 summary 里拿掉的办法，收件箱要多记一笔，自己给。
 */
export function useProjectInviteAnswers(
  patch: (fn: SummaryPatch) => void = patchTeamSummary
) {
  const mounted = useMounted()
  // 项目名 → 正在接受还是拒绝（接受要在服务器上拉项目，等得久）。
  const [busy, setBusy] = useState<
    Readonly<Record<string, "accept" | "decline">>
  >({})
  // 没成功的：项目名 → 出错的说明。
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({})

  const answer = useCallback(
    (invite: TeamProjectInvite, accept: boolean) => {
      const name = invite.project
      setBusy((prev) => ({ ...prev, [name]: accept ? "accept" : "decline" }))
      setErrors((prev) => {
        if (!(name in prev)) return prev
        const next = { ...prev }
        delete next[name]
        return next
      })
      const call = accept ? teamProjectInviteAccept : teamProjectInviteDecline
      const settle = () => {
        if (!mounted.current) return
        setBusy((prev) => {
          const next = { ...prev }
          delete next[name]
          return next
        })
      }
      call(name).then(
        () => {
          settle()
          patch(withoutProjectInvite(name))
          void refreshCoworkTeamSummary().catch(() => false)
          if (accept)
            void useAppWorkspaceStore
              .getState()
              .fetchFolders()
              .catch(() => {})
        },
        (err: unknown) => {
          settle()
          const e = toCoworkTeamError(err)
          if (!mounted.current || e.code === TEAM_SIGNED_OUT_CODE) return
          setErrors((prev) => ({ ...prev, [name]: e.message || e.code }))
        }
      )
    },
    [mounted, patch]
  )

  return { busy, errors, answer }
}

/**
 * 「交给我的」：服务器要读整份审计日志，只在 `active` 变成真的时候拉一次，不跟着
 * 轮询；开着的时候又有人交接过来（`summary` 说的最近一次变新了）再拉一次。没拉过、
 * 老控制面没有时 `list` 是 null。
 */
export function useTeamHandoffs(active: boolean) {
  const mounted = useMounted()
  const seq = useRef(0)
  const [list, setList] = useState<TeamHandoffItem[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(() => {
    const mine = ++seq.current
    teamHandoffs().then(
      (items) => {
        if (!mounted.current || mine !== seq.current) return
        setList(items)
        setError(null)
      },
      (err: unknown) => {
        if (!mounted.current || mine !== seq.current) return
        const e = toCoworkTeamError(err)
        if (e.code === TEAM_SIGNED_OUT_CODE) return
        setError(e.message || e.code)
      }
    )
  }, [mounted])

  useEffect(() => {
    if (active) load()
  }, [active, load])

  const latestAt = useCoworkTeamStore((s) => s.summary?.handoffsLatestAt)
  const known = useRef(latestAt)
  useEffect(() => {
    // 控制面这次不知道：等它知道了再和上次比
    if (latestAt === undefined) return
    const before = known.current
    known.current = latestAt
    // 刚打开、第一份 summary 才到：上面已经拉过了
    if (before === undefined || !latestAt || latestAt <= (before ?? "")) return
    if (active) load()
  }, [active, latestAt, load])

  return { list, error, load }
}

/**
 * 窗口在用户眼前。桌面版看焦点：设置是单独的窗口，常开在后面。浏览器和手机看这一页
 * 在不在前台：手机壳里没点过页面时，焦点可能一直不在。
 */
function windowInFront(): boolean {
  return isDesktop()
    ? document.hasFocus()
    : document.visibilityState !== "hidden"
}

/**
 * 「交给我的」画出来了（`shown`）：列出来的这几次交接算看过，收件箱不再提示。
 * 窗口开在后面时来的，等切回来再算。
 */
export function useHandoffsSeen(
  list: TeamHandoffItem[] | null,
  shown: boolean
): void {
  useEffect(() => {
    if (!shown || list === null) return
    const times = list.flatMap((item) => item.handoffs.map((h) => h.at))
    const latest = times.sort().pop()
    const mark = () => {
      if (windowInFront()) markHandoffsSeen(latest)
    }
    mark()
    window.addEventListener("focus", mark)
    document.addEventListener("visibilitychange", mark)
    return () => {
      window.removeEventListener("focus", mark)
      document.removeEventListener("visibilitychange", mark)
    }
  }, [list, shown])
}

/** 服务器给的时间写成「2 小时前」；认不出时是空字符串。 */
export function teamTimeText(at: string, locale: string): string {
  const ms = Date.parse(at)
  return Number.isNaN(ms) ? "" : lastSeenText(ms, locale)
}

/** 「交给我的」一项下面那一行：最近一次交接，没有交接时是谁拉我进来的。 */
export function handoffLine(
  item: TeamHandoffItem,
  locale: string,
  ct: ReturnType<typeof useCoworkText>
): string {
  const latest = item.handoffs[0]
  if (latest)
    return ct("inboxHandoffFrom", {
      name: latest.fromLabel,
      time: teamTimeText(latest.at, locale),
    })
  if (item.sharedByLabel)
    return ct("inboxHandoffShared", {
      name: item.sharedByLabel,
      time: teamTimeText(item.sharedAt ?? item.at, locale),
    })
  return teamTimeText(item.at, locale)
}

/**
 * 打开门户的一页。桌面窗口用系统浏览器（那里才有门户的登录），浏览器里开新标签页，
 * 工作界面留着。
 */
export function openPortalPage(portalUrl: string, path: string): void {
  void openUrl(`${portalUrl.replace(/\/+$/, "")}${path}`).catch(() => {})
}
