"use client"

// CoTeam 的收件箱（#1235 第 6 行）：侧栏「新建会话」下面一行，带字和未读数（U1，
// 原来是顶部铃铛右边一个小图标）；侧栏收着、手机抽屉关着时，左上角「显示侧边栏」
// 按钮上一个蓝点（`useTeamInboxChromeUnread`、`TeamInboxDot`）。
// 点开是一条流：新分享、我的会话上的新留言、对我留言的回复、被加入组的提示、
// 还没接受的进组邀请（#2591，带「接受 / 拒绝」）。
//
// 未读数 = 新分享数 + 未读留言数 + 未处理的进组提示数 + 没处理的进组邀请数，全部来自 `summary`
// （交接还要和浏览器里记的「看到哪了」比）。
// 进组邀请要本人点接受或拒绝才算处理，「全部标已读」不替人做这个决定。
// 留言、回复、进组提示的条目直接用 `summary` 里的；新分享的说明和标题要从
// `shared` 拿：只在收件箱打开时拉，开着期间每来一次新的 `summary` 再拉（不自己
// 另起轮询）。团队功能不可用时按钮不画，什么请求都不发。
//
// 点一条：分享 → 主区域只读打开并调 `shared_seen`；自己会话的留言 → 切到那个
// 会话、打开留言栏并调 `comments_seen`；别人会话里的回复 → 只读打开那个会话并调
// `comments_seen`。每条可以单独标已读，也可以全部标已读（一次 `inbox_seen`，
// 老控制面不认时退回逐条；「待我处理」「与我有关」的条目另发 `inbox_item_read`）；
// 进组提示是「知道了」，调 `group_notice_dismiss`。标完先在本地把 `summary` 的
// 数字减掉，下一次轮询再以服务端为准。别人写的字（名字、标题、说明）一律按纯文字画。
//
// 抢先版 G：项目邀请（`summary.projectInvites`，接受要在服务器上拉项目，等得久，
// 有进度、失败可重试）也算未读；「交给我的」（`handoffs`）每次打开时拉一次，有
// 没看过的交接算一条未读，列出来看到了就清（`lib/cowork/handoffs-seen.ts`）。分享
// 总开关关着时（`teamInboxMode` 为 `invites`）收件箱只有这三样，不拉分享列表、
// 不画筛选和「全部标已读」。

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Check, CheckCheck, Inbox, Loader2 } from "lucide-react"
import { useLocale, useTranslations } from "next-intl"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { formatBadgeCount } from "@/components/conversations/sidebar-unread-badge"
import { useIsMobile } from "@/hooks/use-mobile"
import { markHandoffsSeen } from "@/lib/cowork/handoffs-seen"
import { useCoworkText } from "@/lib/cowork/i18n"
import {
  TEAM_INBOX_SEEN_MAX,
  TEAM_SIGNED_OUT_CODE,
  refreshCoworkTeamSummary,
  teamCommentsSeen,
  teamGroupInviteAccept,
  teamGroupInviteDecline,
  teamGroupNoticeDismiss,
  teamInboxSeen,
  isUnknownTeamOpError,
  teamShared,
  teamSharedSeen,
  teamView,
  toCoworkTeamError,
  useCoworkTeamPolling,
  type CoworkTeamSummary,
  type TeamCommentUnreadSession,
  type TeamGroupInvite,
  type TeamGroupNotice,
  type TeamGroupRef,
  type TeamProjectInvite,
  type TeamSharedItem,
} from "@/lib/cowork/team"
import type { DbConversationSummary } from "@/lib/types"
import { cn } from "@/lib/utils"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabStore } from "@/stores/tab-store"
import {
  openSharedItem,
  type SharedSessionTarget,
  type TeamInboxMode,
  teamInboxMode,
  USER_NAV_TARGETS,
  useCoworkTeamInboxMode,
  useCoworkTeamStore,
  withoutCommentSession,
} from "@/stores/cowork-team-store"
import {
  InboxColumnTabs,
  InboxItemList,
  InboxItemsError,
  openInboxItem,
  useInboxItems,
  type InboxColumn,
} from "./inbox-items-section"
import {
  handoffLine,
  openPortalPage,
  patchTeamSummary,
  useHandoffsSeen,
  useProjectInviteAnswers,
  useProjectInvitesSupported,
  useTeamHandoffs,
} from "./project-inbox"
import { openOwnSessionComments } from "./session-comments"
import { sortSharedItems } from "./shared-with-me-list"
import type { TeamInboxItem } from "@/lib/cowork/inbox-items"

/**
 * 收件箱的未读数：新分享数 + 未读留言数 + 未处理的进组提示数 + 进组邀请数 +
 * 项目邀请数 + 没读过的条目数（抢先版收件箱第二步，服务端有才算）+ 有没有没看过
 * 的交接（几次都算一条；`handoffsSeenAt` 是看到哪了，null 是还不知道，不算）。只收
 * 邀请时（分享总开关关着）只算两种邀请和交接。
 */
export function teamInboxUnread(
  summary: CoworkTeamSummary | null,
  mode: TeamInboxMode = "full",
  handoffsSeenAt: string | null = null
): number {
  if (!summary) return 0
  const handed =
    handoffsSeenAt !== null && (summary.handoffsLatestAt ?? "") > handoffsSeenAt
  const invites =
    (summary.groupInvites ?? []).length +
    (summary.projectInvites ?? []).length +
    (handed ? 1 : 0)
  if (mode === "invites") return invites
  return (
    summary.sharedNew +
    summary.commentUnread.total +
    summary.groupNotices.length +
    invites +
    (summary.inboxItems?.unread ?? 0)
  )
}

/**
 * U1：左上角「显示侧边栏」按钮（桌面 `LeftEdgeChrome`、手机 `FolderTitleBar`）
 * 用的收件箱未读数，和侧栏那一行的数字同源；没有收件箱时是 0。
 *
 * 团队功能的探测和 `summary` 轮询也从这里起：这两个按钮和工作区一起挂着，不随
 * 侧栏卸掉。手机上侧栏是抽屉，抽屉一关整个卸掉，挂在侧栏上的轮询会跟着停，
 * 蓝点就不准了。
 */
export function useTeamInboxChromeUnread(): number {
  useCoworkTeamPolling()
  return useCoworkTeamStore((s) => {
    const mode = teamInboxMode(s)
    return mode ? teamInboxUnread(s.summary, mode, s.handoffsSeenAt) : 0
  })
}

/** 「显示侧边栏」按钮右上角的蓝点：按钮自己要 `relative`。 */
export function TeamInboxDot() {
  return (
    <span
      data-sidebar-inbox-dot=""
      aria-hidden="true"
      className="pointer-events-none absolute top-1 right-1 h-2 w-2 rounded-full bg-[var(--st-unread)] ring-2 ring-background"
    />
  )
}

export type TeamInboxFilter =
  | "all"
  | "shares"
  | "comments"
  | "groups"
  | "projects"

const FILTERS: readonly TeamInboxFilter[] = [
  "all",
  "shares",
  "comments",
  "groups",
  "projects",
]

const FILTER_LABEL_KEYS = {
  all: "inboxFilterAll",
  shares: "inboxFilterShares",
  comments: "inboxFilterComments",
  groups: "inboxFilterGroups",
} as const satisfies Record<Exclude<TeamInboxFilter, "projects">, string>

type InboxEntry =
  | { kind: "share"; key: string; item: TeamSharedItem }
  | { kind: "comment"; key: string; session: TeamCommentUnreadSession }
  | { kind: "reply"; key: string; session: TeamCommentUnreadSession }
  | { kind: "group"; key: string; notice: TeamGroupNotice }
  | { kind: "invite"; key: string; invite: TeamGroupInvite }
  | { kind: "project"; key: string; invite: TeamProjectInvite }

function sessionKey(x: { owner: string; id: string }): string {
  return `${x.owner}/${x.id}`
}

function matchesFilter(entry: InboxEntry, filter: TeamInboxFilter): boolean {
  if (filter === "all") return true
  if (filter === "shares") return entry.kind === "share"
  if (filter === "comments")
    return entry.kind === "comment" || entry.kind === "reply"
  if (filter === "projects") return entry.kind === "project"
  return entry.kind === "group" || entry.kind === "invite"
}

/**
 * 别人会话里给我的回复：我是怎么看得到这个会话的，决定只读条写「由对方分享」
 * 还是「你是××组长」。分享列表（含已看过的）里有它就是分享来的；没有、而我
 * 当组长，就是组长身份：只当一个组的组长直接用那个组，好几个组时查一遍各组
 * 的成员，找对方在哪个组（查不出就用第一个组）。既没分享也不是组长时，只可能
 * 是分享来的。分享列表没拉到时，只有查到对方确实在我当组长的组里才写组长身份，
 * 否则按分享来的写。
 */
export async function resolveReplyVia(
  session: { owner: string; id: string },
  sharedList: TeamSharedItem[] | null,
  leaderOf: TeamGroupRef[]
): Promise<SharedSessionTarget["via"]> {
  const list = sharedList ?? (await teamShared().catch(() => null))
  const key = sessionKey(session)
  if (list?.some((x) => sessionKey(x) === key)) return { kind: "shared" }
  if (leaderOf.length === 0) return { kind: "shared" }
  // 分享列表拿到了、里面没有它，又只当一个组的组长：只能是组长身份。
  if (list && leaderOf.length === 1)
    return { kind: "leader", groupName: leaderOf[0].name }
  const views = await Promise.all(
    leaderOf.map((g) => teamView(g.id).catch(() => null))
  )
  const index = views.findIndex((v) =>
    v?.members.some((m) => m.name === session.owner)
  )
  if (index >= 0) return { kind: "leader", groupName: leaderOf[index].name }
  // 分享列表没拿到、也查不出对方在我哪个组里：说不准是不是分享来的，按分享
  // 来的写（只有组长才能写「你是××组长」，不能凭猜）。
  if (!list) return { kind: "shared" }
  return { kind: "leader", groupName: leaderOf[0].name }
}

/**
 * 从现在起盯着用户有没有自己换到别的地方：点了侧栏里的会话或标签、活动标签
 * 变了、又打开了别的只读视图。收件箱要先等一会儿（查访问来源、等会话列表）
 * 才能打开的，等完先看一眼，换过了就不再盖上去、不再抢着切过去。
 */
export function watchUserNavigation(): {
  moved: () => boolean
  stop: () => void
} {
  let moved = false
  const startTab = useTabStore.getState().activeTabId
  const startOpen = useCoworkTeamStore.getState().openCount
  const onPointer = (event: Event) => {
    const target = event.target
    if (target instanceof Element && target.closest(USER_NAV_TARGETS))
      moved = true
  }
  document.addEventListener("pointerdown", onPointer, true)
  document.addEventListener("click", onPointer, true)
  const unsubscribe = useTabStore.subscribe((state, prev) => {
    if (state.activeTabId !== prev.activeTabId) moved = true
  })
  return {
    moved: () =>
      moved ||
      useTabStore.getState().activeTabId !== startTab ||
      useCoworkTeamStore.getState().openCount !== startOpen,
    stop: () => {
      document.removeEventListener("pointerdown", onPointer, true)
      document.removeEventListener("click", onPointer, true)
      unsubscribe()
    },
  }
}

/** 等会话列表最多这么久；再长就当没有。 */
const OWN_CONVERSATION_WAIT_MS = 30_000

/**
 * 收件箱里点了自己会话上的留言：找到这个会话（切过去要它的项目和智能体）。
 * 会话列表还在首次加载时等它回来；加载完了却没有（比如会话是刚建的）就刷新
 * 一次再找。还是没有、等太久、或者等的时候用户自己换到了别处，给 null。
 */
export function waitForOwnConversation(
  conversationId: number
): Promise<DbConversationSummary | null> {
  const find = () =>
    useAppWorkspaceStore
      .getState()
      .conversations.find((c) => c.id === conversationId) ?? null
  const hit = find()
  if (hit) return Promise.resolve(hit)
  return new Promise((resolve) => {
    const nav = watchUserNavigation()
    let refreshed = false
    let finished = false
    const finish = (value: DbConversationSummary | null) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      unsubscribe()
      unsubscribeTabs()
      nav.stop()
      resolve(value)
    }
    const check = () => {
      if (finished) return
      if (nav.moved()) return finish(null)
      const found = find()
      if (found) return finish(found)
      const state = useAppWorkspaceStore.getState()
      if (!state.conversationsLoaded || state.conversationsLoading) return
      if (refreshed) return finish(null)
      refreshed = true
      void Promise.resolve(state.refreshConversations()).then(check, () =>
        finish(null)
      )
    }
    const timer = setTimeout(() => finish(null), OWN_CONVERSATION_WAIT_MS)
    const unsubscribe = useAppWorkspaceStore.subscribe(check)
    // 用户换标签不一定改会话列表：标签一变也看一眼。
    const unsubscribeTabs = useTabStore.subscribe(check)
    check()
  })
}

function withoutShares(count: number) {
  return (s: CoworkTeamSummary): CoworkTeamSummary => ({
    ...s,
    sharedNew: Math.max(0, s.sharedNew - count),
  })
}

function withoutNotice(noticeId: string) {
  return (s: CoworkTeamSummary): CoworkTeamSummary => ({
    ...s,
    groupNotices: s.groupNotices.filter((n) => n.id !== noticeId),
  })
}

function withoutInvite(groupId: string) {
  return (s: CoworkTeamSummary): CoworkTeamSummary => ({
    ...s,
    groupInvites: (s.groupInvites ?? []).filter((i) => i.id !== groupId),
  })
}

export function TeamInbox({
  onOpenOwnSession,
  onOpenEntry,
}: {
  /** 切到自己的某个会话（工作界面的数字会话号）；留言栏由收件箱打开。 */
  onOpenOwnSession?: (conversationId: number) => void | Promise<void>
  /** 点开任何一条时先调（#2171：手机上侧栏用它收起抽屉，再打开视图）。 */
  onOpenEntry?: () => void
}) {
  const mode = useCoworkTeamInboxMode()
  if (!mode) return null
  return (
    <TeamInboxButton
      mode={mode}
      onOpenOwnSession={onOpenOwnSession}
      onOpenEntry={onOpenEntry}
    />
  )
}

/** 「全部标已读」一个 `inbox_seen` 里要标的条目。 */
interface SeenBatch {
  comments: TeamCommentUnreadSession[]
  shares: TeamSharedItem[]
  notices: TeamGroupNotice[]
}

/**
 * 按控制面一次的上限切成几批，每批每类最多 `TEAM_INBOX_SEEN_MAX` 条；没超过就
 * 一批，什么都没有就一批也没有。
 */
function seenBatches(all: SeenBatch): SeenBatch[] {
  const longest = Math.max(
    all.comments.length,
    all.shares.length,
    all.notices.length
  )
  const batches: SeenBatch[] = []
  for (let from = 0; from < longest; from += TEAM_INBOX_SEEN_MAX) {
    const to = from + TEAM_INBOX_SEEN_MAX
    batches.push({
      comments: all.comments.slice(from, to),
      shares: all.shares.slice(from, to),
      notices: all.notices.slice(from, to),
    })
  }
  return batches
}

/**
 * 没标成的一批放回 `summary`，还算未读。期间轮询已经带回来的留言会话、进组提示
 * 以它的为准，不再加一遍。
 */
function withBatchBack(batch: SeenBatch) {
  return (s: CoworkTeamSummary): CoworkTeamSummary => {
    const sessions = s.commentUnread.sessions
    const comments = batch.comments.filter(
      (x) =>
        !sessions.some(
          (y) => y.id === x.id && y.mine === x.mine && y.owner === x.owner
        )
    )
    const notices = batch.notices.filter(
      (x) => !s.groupNotices.some((y) => y.id === x.id)
    )
    return {
      ...s,
      sharedNew: s.sharedNew + batch.shares.length,
      commentUnread: {
        total: comments.reduce((n, x) => n + x.count, s.commentUnread.total),
        sessions: [...sessions, ...comments],
      },
      groupNotices: [...s.groupNotices, ...notices],
    }
  }
}

/** 「全部标已读」里的留言会话：找不出是谁的会话的跳过；有卡片上那条的 id 就带上。 */
function compactComments(
  sessions: readonly TeamCommentUnreadSession[],
  ownerOf: (s: TeamCommentUnreadSession) => string
): { owner: string; id: string; upTo?: number }[] {
  const out: { owner: string; id: string; upTo?: number }[] = []
  for (const s of sessions) {
    const owner = ownerOf(s)
    if (!owner) continue
    out.push(
      s.lastId === undefined
        ? { owner, id: s.id }
        : { owner, id: s.id, upTo: s.lastId }
    )
  }
  return out
}

function TeamInboxButton({
  mode,
  onOpenOwnSession,
  onOpenEntry,
}: {
  mode: TeamInboxMode
  onOpenOwnSession?: (conversationId: number) => void | Promise<void>
  onOpenEntry?: () => void
}) {
  const t = useTranslations("CoworkTeam")
  const ct = useCoworkText()
  const locale = useLocale()
  const isMobile = useIsMobile()
  const summary = useCoworkTeamStore((s) => s.summary)
  const me = useCoworkTeamStore((s) => s.status?.me.name ?? "")
  const portalUrl = useCoworkTeamStore((s) => s.status?.portalUrl ?? null)
  const handoffsSupported = useProjectInvitesSupported()
  const full = mode === "full"
  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState<TeamInboxFilter>("all")
  const [shared, setShared] = useState<TeamSharedItem[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(true)
  // 最近一次拉到的完整分享列表（含已看过的），给回复条目判断访问来源用。
  const allShared = useRef<TeamSharedItem[] | null>(null)
  // 已经拉过的那个 summary、和本地标已读时改出来的那些：这些不重拉分享列表。
  const seenSummary = useRef(summary)
  // 已经标了已读、shared_seen 还没回来的分享：期间重拉回来的「新」不算数。
  const pendingSeen = useRef(new Set<string>())
  // 分享列表请求的序号：只认最后发出的那一次，早发晚回的旧列表不再盖上来。
  const sharedSeq = useRef(0)
  // 最后一次分享列表请求还没回来：这时手上的列表（上次打开时拉的）可能是旧的，
  // 全部标已读和回复条目的访问来源都不能拿它当准。
  const sharedPending = useRef(false)
  // 正在接受 / 拒绝的邀请（组编号）：期间按钮点不了。
  const [inviteBusy, setInviteBusy] = useState<ReadonlySet<string>>(
    () => new Set()
  )
  // 接受 / 拒绝没成功的邀请：组编号 → 出错的说明。邀请留在原处，可以再点。
  const [inviteErrors, setInviteErrors] = useState<
    Readonly<Record<string, string>>
  >({})
  const handoffsSeenAt = useCoworkTeamStore((s) => s.handoffsSeenAt)
  const unread = teamInboxUnread(summary, mode, handoffsSeenAt)

  // 拉一次分享列表，拉到后把列表交给 `onList`（只在这是最后一次请求时）。
  const fetchShared = useCallback(
    (onList?: (list: TeamSharedItem[]) => void) => {
      const seq = ++sharedSeq.current
      sharedPending.current = true
      teamShared().then(
        (list) => {
          if (!mounted.current || seq !== sharedSeq.current) return
          sharedPending.current = false
          allShared.current = list
          onList?.(list)
          const pending = pendingSeen.current
          setShared(
            sortSharedItems(list).filter(
              (x) => x.isNew && !pending.has(sessionKey(x))
            )
          )
          setError(null)
        },
        (err: unknown) => {
          if (!mounted.current || seq !== sharedSeq.current) return
          sharedPending.current = false
          // 这次没拉到，上次的列表也不再当准。
          allShared.current = null
          const e = toCoworkTeamError(err)
          if (e.code === TEAM_SIGNED_OUT_CODE) return
          setError(e.message || e.code)
        }
      )
    },
    []
  )

  const loadShared = useCallback(() => fetchShared(), [fetchShared])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // 打开时拉一次；开着期间轮询来了新的 summary 再拉。只收邀请时没有分享。
  useEffect(() => {
    if (!open || !full) return
    seenSummary.current = useCoworkTeamStore.getState().summary
    loadShared()
  }, [open, full, loadShared])

  useEffect(() => {
    if (!open || !full || summary === seenSummary.current) return
    seenSummary.current = summary
    if (summary) loadShared()
  }, [open, full, summary, loadShared])

  // 换了档（分享总开关开关过）：分享上次的读取失败不再算数，开回来时重新拉，
  // 不把旧的「已关闭」带回来。
  const [errorFull, setErrorFull] = useState(full)
  if (errorFull !== full) {
    setErrorFull(full)
    setError(null)
  }

  // 「交给我的」每次打开拉一次。
  const {
    list: handoffs,
    error: handoffsError,
    load: loadHandoffs,
  } = useTeamHandoffs(open && handoffsSupported)

  const patch = useCallback(
    (fn: (s: CoworkTeamSummary) => CoworkTeamSummary) => {
      const local = patchTeamSummary(fn)
      if (local) seenSummary.current = local
    },
    []
  )

  // 收件箱的条目（抢先版收件箱第二步）：「待我处理」「与我有关」两栏。
  const inbox = useInboxItems(open, patch)
  const inboxItems = inbox.items
  const markItemsRead = inbox.markRead
  const [column, setColumn] = useState<InboxColumn>("related")
  // 打开时有没处理的请求就先看「待我处理」。
  const onOpenChange = useCallback(
    (next: boolean) => {
      if (next)
        setColumn(
          (useCoworkTeamStore.getState().summary?.inboxItems?.todo ?? 0) > 0
            ? "todo"
            : "related"
        )
      setOpen(next)
    },
    [setColumn]
  )
  // 收件箱里点开的第几次（条目、回复都算）：查访问来源要等，后点的那一次赢，
  // 先点的晚回来也不再盖上去。
  const openSeq = useRef(0)
  const openItem = useCallback(
    (item: TeamInboxItem) => {
      const seq = ++openSeq.current
      // 别人的会话和回复条目一样：先查清访问来源（分享来的还是组长身份），
      // 期间用户换了地方就不盖上去。分享列表还在拉时让 resolveReplyVia 现拉。
      const known = sharedPending.current ? null : allShared.current
      openInboxItem(item, me, {
        onOpenOwnSession,
        onOpenEntry,
        onOpenOthers: (session) => {
          const nav = watchUserNavigation()
          const leaderOf = useCoworkTeamStore.getState().status?.leaderOf ?? []
          void resolveReplyVia(session, known, leaderOf).then((via) => {
            const moved = nav.moved()
            nav.stop()
            if (moved || seq !== openSeq.current) return
            useCoworkTeamStore.getState().openSharedSession({ ...session, via })
          })
        },
      })
      markItemsRead([item])
      setOpen(false)
    },
    [me, onOpenOwnSession, onOpenEntry, markItemsRead]
  )
  const markItemRead = useCallback(
    (item: TeamInboxItem) => markItemsRead([item]),
    [markItemsRead]
  )
  const showTodo = inbox.supported && column === "todo"
  // 「与我有关」的「全部」下面接着画回执、@、处理过的请求。
  const relatedShown =
    inbox.supported && filter === "all" && (inboxItems?.related.length ?? 0) > 0

  // 标已读分两步：本地先拿掉（数字减掉、列表里去掉），再发请求。「全部标已读」
  // 先把每条在本地拿掉，再一次发 inbox_seen；老控制面不认时只补发请求，本地
  // 不再减第二次。
  // 分享在本地拿掉；已经在标了（shared_seen 还没回来）返回 false。
  const hideShare = useCallback(
    (item: TeamSharedItem): boolean => {
      const key = sessionKey(item)
      if (pendingSeen.current.has(key)) return false
      pendingSeen.current.add(key)
      setShared((prev) =>
        prev ? prev.filter((x) => sessionKey(x) !== key) : prev
      )
      patch(withoutShares(1))
      return true
    },
    [patch]
  )

  const sendShareSeen = useCallback((item: TeamSharedItem) => {
    const key = sessionKey(item)
    const done = () => {
      pendingSeen.current.delete(key)
    }
    teamSharedSeen(item.owner, item.id).then(done, done)
  }, [])

  const markShareSeen = useCallback(
    (item: TeamSharedItem) => {
      if (hideShare(item)) sendShareSeen(item)
    },
    [hideShare, sendShareSeen]
  )

  const commentOwner = useCallback(
    (session: TeamCommentUnreadSession) =>
      session.owner || (session.mine ? me : ""),
    [me]
  )

  const sendCommentsSeen = useCallback(
    (session: TeamCommentUnreadSession) => {
      const owner = commentOwner(session)
      if (!owner) return
      // 卡片上那条的 id 带上，服务器只标到它：卡片画出来以后别人刚写的还算新的
      // （#2986）；老控制面不给 lastId，照旧不带。
      const seen =
        session.lastId === undefined
          ? teamCommentsSeen(owner, session.id)
          : teamCommentsSeen(owner, session.id, session.lastId)
      void seen.catch(() => {})
    },
    [commentOwner]
  )

  const markCommentsSeen = useCallback(
    (session: TeamCommentUnreadSession) => {
      patch(withoutCommentSession(session))
      sendCommentsSeen(session)
    },
    [patch, sendCommentsSeen]
  )

  const sendNoticeDismiss = useCallback((notice: TeamGroupNotice) => {
    void teamGroupNoticeDismiss(notice.id).catch(() => {})
  }, [])

  const dismissNotice = useCallback(
    (notice: TeamGroupNotice) => {
      patch(withoutNotice(notice.id))
      sendNoticeDismiss(notice)
    },
    [patch, sendNoticeDismiss]
  )

  // 接受或拒绝一份进组邀请：成功了才从收件箱拿掉（再马上重拉一次 summary）；
  // 没成功就留着，写明没成功，按钮还能再点。
  const answerInvite = useCallback(
    (invite: TeamGroupInvite, accept: boolean) => {
      const id = invite.id
      setInviteBusy((prev) => new Set(prev).add(id))
      setInviteErrors((prev) => {
        if (!(id in prev)) return prev
        const next = { ...prev }
        delete next[id]
        return next
      })
      const call = accept ? teamGroupInviteAccept : teamGroupInviteDecline
      const settle = () => {
        if (!mounted.current) return
        setInviteBusy((prev) => {
          const next = new Set(prev)
          next.delete(id)
          return next
        })
      }
      call(id).then(
        () => {
          settle()
          patch(withoutInvite(id))
          void refreshCoworkTeamSummary().catch(() => false)
        },
        (err: unknown) => {
          settle()
          const e = toCoworkTeamError(err)
          if (!mounted.current || e.code === TEAM_SIGNED_OUT_CODE) return
          setInviteErrors((prev) => ({ ...prev, [id]: e.message || e.code }))
        }
      )
    },
    [patch]
  )

  // 接受或拒绝一份项目邀请：和进组邀请一样，成功了才拿掉，没成功留在原处可重试。
  const {
    busy: projectBusy,
    errors: projectErrors,
    answer: answerProjectInvite,
  } = useProjectInviteAnswers(patch)

  const entries = useMemo((): InboxEntry[] => {
    const list: InboxEntry[] = []
    for (const invite of summary?.groupInvites ?? [])
      list.push({ kind: "invite", key: `invite:${invite.id}`, invite })
    for (const invite of summary?.projectInvites ?? [])
      list.push({ kind: "project", key: `project:${invite.project}`, invite })
    // 只收邀请（分享总开关关着）：留言、分享、进组提示一概不画。
    if (!full) return list
    for (const notice of summary?.groupNotices ?? [])
      list.push({ kind: "group", key: `group:${notice.id}`, notice })
    for (const item of shared ?? [])
      list.push({ kind: "share", key: `share:${sessionKey(item)}`, item })
    for (const session of summary?.commentUnread.sessions ?? []) {
      if (session.count <= 0) continue
      const owner = session.owner || (session.mine ? me : "")
      const kind = session.mine ? "comment" : "reply"
      list.push({
        kind,
        key: `${kind}:${owner}/${session.id}`,
        session,
      })
    }
    return list
  }, [summary, shared, me, full])

  // 只收邀请时不画筛选，条目全部显示。
  const visible = full
    ? entries.filter((entry) => matchesFilter(entry, filter))
    : entries
  const showHandoffs = !full || filter === "all" || filter === "projects"
  const handoffList = showHandoffs ? (handoffs ?? []) : []
  useHandoffsSeen(handoffs, open && showHandoffs && !showTodo)

  const openEntry = useCallback(
    (entry: InboxEntry) => {
      // 进组提示、邀请没有「打开」，这里只有分享、留言、回复三种。
      onOpenEntry?.()
      const seq = ++openSeq.current
      if (entry.kind === "share") {
        openSharedItem(entry.item)
        markShareSeen(entry.item)
        setOpen(false)
        return
      }
      if (entry.kind === "comment") {
        const id = Number(entry.session.id)
        // 盖着的只读视图先收起，不然切过去的自己的会话被它挡着。
        useCoworkTeamStore.getState().closeSharedSession()
        if (Number.isSafeInteger(id)) void onOpenOwnSession?.(id)
        openOwnSessionComments(id)
        markCommentsSeen(entry.session)
        setOpen(false)
        return
      }
      if (entry.kind === "reply") {
        const s = entry.session
        // 访问来源要先查清（可能要发请求）；期间用户切到了自己的会话、换了
        // 标签或又打开了别的会话，就不再盖上去。
        const nav = watchUserNavigation()
        const leaderOf = useCoworkTeamStore.getState().status?.leaderOf ?? []
        // 分享列表还在拉（比如刚重新打开收件箱）时手上的是旧列表，交给
        // resolveReplyVia 自己现拉一次。
        const known = sharedPending.current ? null : allShared.current
        void resolveReplyVia(s, known, leaderOf).then((via) => {
          const moved = nav.moved()
          nav.stop()
          if (moved || seq !== openSeq.current) return
          useCoworkTeamStore.getState().openSharedSession({
            owner: s.owner,
            ownerLabel: s.ownerLabel,
            id: s.id,
            title: s.title,
            via,
          })
        })
        markCommentsSeen(s)
        setOpen(false)
      }
    },
    [markShareSeen, markCommentsSeen, onOpenOwnSession, onOpenEntry]
  )

  const markEntry = useCallback(
    (entry: InboxEntry) => {
      if (entry.kind === "share") markShareSeen(entry.item)
      else if (entry.kind === "group") dismissNotice(entry.notice)
      // 邀请（进组、项目）只能本人点接受或拒绝，标已读不动它
      else if (entry.kind === "invite" || entry.kind === "project") return
      else markCommentsSeen(entry.session)
    },
    [markShareSeen, dismissNotice, markCommentsSeen]
  )

  // 「全部标已读」把几批 inbox_seen 一批一批发完。条目点的时候就从本地拿掉了，
  // 每批带的是那一刻卡片上的最后一条（upTo）：途中来的新留言还算新的。
  const sendBatches = useCallback(
    async (batches: SeenBatch[], refetching: boolean) => {
      const release = (batch: SeenBatch) => {
        for (const x of batch.shares) pendingSeen.current.delete(sessionKey(x))
      }
      // 前几批的 summary 还数着没发的那些，盖上去未读数会来回跳：只用最后标成的
      // 那一批的，全部发完再盖。
      let latest: CoworkTeamSummary | null = null
      let failed = false
      for (let i = 0; i < batches.length; i++) {
        const batch = batches[i]
        const { summary: after, error: failure } = await teamInboxSeen({
          comments: compactComments(batch.comments, commentOwner),
          shares: batch.shares.map((x) => ({ owner: x.owner, id: x.id })),
          notices: batch.notices.map((n) => n.id),
        }).then(
          (r) => ({ summary: r.summary, error: null }),
          (err: unknown) => ({ summary: null, error: toCoworkTeamError(err) })
        )
        // 标的途中开关关掉、换到只收邀请（或者登录过期、收件箱收起了）：手上的
        // 都是全部档的，不盖上去、不放回去，也不拉分享列表，后面的不再发。
        if (teamInboxMode(useCoworkTeamStore.getState()) !== "full") {
          for (const rest of batches.slice(i)) release(rest)
          return
        }
        // 老控制面不认 inbox_seen：剩下的退回一条一条标（本地已经减过，只补发
        // 请求）。
        if (isUnknownTeamOpError(failure)) {
          for (const rest of batches.slice(i)) {
            for (const x of rest.shares) sendShareSeen(x)
            for (const s of rest.comments) sendCommentsSeen(s)
            for (const n of rest.notices) sendNoticeDismiss(n)
          }
          return
        }
        release(batch)
        if (failure === null) {
          latest = after
          continue
        }
        // 别的失败：这一批没标成，马上连卡片带数字放回未读（不等后面几批），
        // 已经标成的不动，后面的照样发。
        failed = true
        setShared((prev) => {
          if (!prev) return prev
          const have = new Set(prev.map(sessionKey))
          const back = batch.shares.filter((x) => !have.has(sessionKey(x)))
          return back.length > 0 ? sortSharedItems([...prev, ...back]) : prev
        })
        patch(withBatchBack(batch))
      }
      // 用服务器标完以后的 summary 刷新：没标成的、标的时候别人刚写的都还算新的。
      const next = latest
      if (!next) {
        // 一批都没标成：上面是照本地的数放回去的，期间轮询回来过的话新分享数会
        // 多加一遍。再问一次服务器；问不到（断网）就留着放回去的。
        if (failed) void refreshCoworkTeamSummary().catch(() => false)
        return
      }
      // 分享这边还有逐条标的在路上（现拉后的补标、之前单条点的 shared_seen）时，
      // 这份 summary 的新分享数可能还数着它们：新分享数用本地的，也不重拉分享
      // 列表（重拉会顶掉现拉的那次，补标就不做了）。
      const sharesSettling = refetching || pendingSeen.current.size > 0
      // 条目走另一个请求（inbox_item_read），这份 summary 可能还数着刚标的：
      // 条目的两个数用本地的，下一次轮询再以服务器为准。
      patch((cur) => ({
        ...next,
        sharedNew: sharesSettling ? cur.sharedNew : next.sharedNew,
        ...(cur.inboxItems ? { inboxItems: cur.inboxItems } : {}),
      }))
      if (!sharesSettling && mounted.current && next.sharedNew > 0) loadShared()
    },
    [
      commentOwner,
      patch,
      sendShareSeen,
      sendCommentsSeen,
      sendNoticeDismiss,
      loadShared,
    ]
  )

  const markAll = useCallback(() => {
    // 分享列表还在加载（包括重新打开后手上还是上次的旧列表）或加载失败时，
    // 新分享不一定都在条目里：现拉一次，把拉到的新分享也逐个标掉，「全部」
    // 才名副其实。新分享数要在标条目之前取：旧列表里可能有已在别处看过的
    // 分享，标它们会先把数字减到零，再取就会以为没有新分享、跳过现拉。
    const sharedNew = useCoworkTeamStore.getState().summary?.sharedNew ?? 0
    const stale = shared === null || error !== null || sharedPending.current
    // 手上显示的条目先在本地拿掉，再一次发 inbox_seen（#2986 第 6 行；超过控制面
    // 一次的上限时分几批）。
    // 邀请（进组、项目）只能本人点接受或拒绝，不在里面。
    const shares: TeamSharedItem[] = []
    const comments: TeamCommentUnreadSession[] = []
    const notices: TeamGroupNotice[] = []
    for (const entry of entries) {
      if (entry.kind === "share") {
        if (hideShare(entry.item)) shares.push(entry.item)
      } else if (entry.kind === "group") {
        patch(withoutNotice(entry.notice.id))
        notices.push(entry.notice)
      } else if (entry.kind === "comment" || entry.kind === "reply") {
        patch(withoutCommentSession(entry.session))
        // 找不出是谁的会话的发不出去
        if (commentOwner(entry.session)) comments.push(entry.session)
      }
    }
    const refetching = stale && sharedNew > 0
    if (refetching) {
      fetchShared((list) => {
        for (const x of list) if (x.isNew) markShareSeen(x)
      })
    }
    // 条目只标已读；请求要本人处理才算完，标已读不替人处理。条目不在 inbox_seen
    // 里，走自己的 inbox_item_read：下面没有别的要标时也要发。
    if (inboxItems) markItemsRead([...inboxItems.todo, ...inboxItems.related])
    markHandoffsSeen(useCoworkTeamStore.getState().summary?.handoffsLatestAt)
    void sendBatches(seenBatches({ comments, shares, notices }), refetching)
  }, [
    entries,
    shared,
    error,
    fetchShared,
    markShareSeen,
    hideShare,
    patch,
    commentOwner,
    sendBatches,
    inboxItems,
    markItemsRead,
  ])

  // 几个组长的名字连起来：中日文用顿号，阿拉伯文用阿拉伯逗号，其余用逗号。
  const leadersOf = useCallback(
    (leaders: string[]) => {
      const sep = /^(zh|ja)/.test(locale)
        ? "、"
        : locale.startsWith("ar")
          ? "، "
          : ", "
      return leaders.join(sep)
    },
    [locale]
  )

  const label = t("inboxTitle")

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-team-inbox-button=""
          aria-label={
            unread > 0 ? t("inboxButtonUnread", { count: unread }) : label
          }
          title={label}
          // 和侧栏「待办任务」「应用」那几行同一个尺寸（sidebar.tsx 的
          // SidebarNavButton）；弹层开着时这一行是选中的底色。
          className={cn(
            "group flex h-8 w-full items-center gap-[0.5625rem] rounded-[0.625rem] pl-[0.625rem] pr-2",
            "text-[0.8125rem] text-sidebar-foreground outline-none",
            "transition-colors duration-150 hover:bg-[var(--g-hover)] aria-expanded:bg-[var(--g-sel)]",
            "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          )}
        >
          <Inbox
            aria-hidden="true"
            className="h-[0.9375rem] w-[0.9375rem] shrink-0 text-muted-foreground"
          />
          <span className="truncate">{label}</span>
          {unread > 0 && (
            <span
              data-team-inbox-count=""
              aria-hidden="true"
              // 和会话列表的未读数同一种蓝色。
              className="ml-auto inline-flex h-[0.9375rem] min-w-[0.9375rem] shrink-0 items-center justify-center rounded-full bg-[var(--st-unread)] px-[0.25rem] text-[0.625rem] font-medium leading-none text-white"
            >
              {formatBadgeCount(unread)}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        // 宽屏贴着这一行往右开，盖在会话上；手机上右边没地方，在这一行下面开。
        side={isMobile ? "bottom" : "right"}
        align="start"
        sideOffset={isMobile ? 4 : 16}
        // 手机竖屏（#2171）：宽度封顶在屏宽以内、离屏幕边留 8 像素；横屏很矮时
        // 整块不超过可用高度，条目区自己滚。
        collisionPadding={8}
        data-team-inbox=""
        aria-label={label}
        className="w-80 max-w-[calc(100vw-1rem)] max-h-(--radix-popover-content-available-height) gap-2 p-2"
      >
        <div className="flex items-center gap-2 px-1">
          <span className="flex-1 text-[0.8125rem] font-medium">{label}</span>
          {/* 只收邀请时没有能标已读的：邀请要本人接受或拒绝。 */}
          {full && (
            <button
              type="button"
              onClick={markAll}
              // 分享列表没拉到时条目里没有新分享，但数字里有，照样能点。
              disabled={entries.length === 0 && unread === 0}
              className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[0.6875rem] text-muted-foreground hover:bg-[var(--g-hover)] hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
            >
              <CheckCheck aria-hidden="true" className="h-3 w-3" />
              {t("inboxMarkAllRead")}
            </button>
          )}
        </div>
        {/* 两栏只在全的一档里有（inbox.supported 已经算上了）。 */}
        {inbox.supported && (
          <InboxColumnTabs
            column={column}
            todo={summary?.inboxItems?.todo ?? 0}
            onChange={setColumn}
          />
        )}
        {showTodo && (
          <div
            data-team-inbox-todo=""
            className="max-h-[22rem] min-h-0 overflow-y-auto"
          >
            {inbox.error !== null && (
              <InboxItemsError message={inbox.error} onRetry={inbox.reload} />
            )}
            {inboxItems !== null && (
              <InboxItemList
                items={inboxItems.todo}
                empty={ct("inboxTodoEmpty")}
                onOpen={openItem}
                onMarkRead={markItemRead}
                onHandle={inbox.handle}
              />
            )}
          </div>
        )}
        {full && (
          <div
            role="group"
            aria-label={t("inboxFilterLabel")}
            className="flex flex-wrap gap-0.5 px-1"
            hidden={showTodo}
          >
            {FILTERS.map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={filter === option}
                onClick={() => setFilter(option)}
                className={cn(
                  "inline-flex h-6 items-center rounded-full px-2 text-[0.6875rem] text-muted-foreground hover:bg-[var(--g-hover)] hover:text-foreground",
                  filter === option && "bg-[var(--g-sel)] text-foreground"
                )}
              >
                {option === "projects"
                  ? ct("inboxFilterProjects")
                  : t(FILTER_LABEL_KEYS[option])}
              </button>
            ))}
          </div>
        )}
        <div
          data-team-inbox-list=""
          className="max-h-[22rem] min-h-0 overflow-y-auto"
          hidden={showTodo}
        >
          {/* 只收邀请时没有分享：换档前发出的请求晚回来的错误不画，也就没有去拉分享的「重试」。 */}
          {full &&
            error !== null &&
            (filter === "all" || filter === "shares") && (
              <div className="flex flex-col items-start gap-1 px-2 py-1 text-[0.75rem] text-destructive">
                <span className="break-words">
                  {t("sharedLoadFailed", { message: error })}
                </span>
                <button
                  type="button"
                  onClick={loadShared}
                  className="rounded px-1 text-primary underline-offset-2 hover:underline"
                >
                  {t("retry")}
                </button>
              </div>
            )}
          {visible.length === 0 &&
            handoffList.length === 0 &&
            !relatedShown && (
              <p className="px-2 py-2 text-[0.75rem] text-muted-foreground">
                {t("inboxEmpty")}
              </p>
            )}
          <ul className="flex flex-col gap-px">
            {visible.map((entry) => (
              <li
                key={entry.key}
                data-inbox-item={entry.key}
                className="group flex min-w-0 items-start gap-1 rounded-[0.625rem] px-1 py-1 hover:bg-[var(--g-hover)]"
              >
                {entry.kind === "project" ? (
                  <div className="flex min-w-0 flex-1 flex-col gap-1 px-1">
                    <p dir="auto" className="text-[0.75rem] break-words">
                      {entry.invite.owner &&
                      entry.invite.owner !== entry.invite.by
                        ? ct("inboxProjectInviteWithOwner", {
                            by: entry.invite.byLabel,
                            project: entry.invite.project,
                            owner: entry.invite.ownerLabel,
                            meaning: ct("projectInviteMeaning"),
                          })
                        : ct("inboxProjectInvite", {
                            by: entry.invite.byLabel,
                            project: entry.invite.project,
                            meaning: ct("projectInviteMeaning"),
                          })}
                    </p>
                    {projectErrors[entry.invite.project] !== undefined && (
                      <p className="text-[0.6875rem] break-words text-destructive">
                        {t("inboxGroupInviteFailed", {
                          message: projectErrors[entry.invite.project],
                        })}
                      </p>
                    )}
                    <div className="flex gap-1">
                      <button
                        type="button"
                        data-project-invite-accept=""
                        disabled={
                          projectBusy[entry.invite.project] !== undefined
                        }
                        onClick={() => answerProjectInvite(entry.invite, true)}
                        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-primary px-2 text-[0.6875rem] text-primary-foreground hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
                      >
                        {projectBusy[entry.invite.project] === "accept" && (
                          <Loader2
                            aria-hidden="true"
                            className="size-3 animate-spin"
                          />
                        )}
                        {projectBusy[entry.invite.project] === "accept"
                          ? ct("inboxProjectJoining")
                          : t("inboxGroupInviteAccept")}
                      </button>
                      <button
                        type="button"
                        data-project-invite-decline=""
                        disabled={
                          projectBusy[entry.invite.project] !== undefined
                        }
                        onClick={() => answerProjectInvite(entry.invite, false)}
                        className="inline-flex h-6 shrink-0 items-center rounded-md px-2 text-[0.6875rem] text-muted-foreground hover:bg-[var(--g-hover)] hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
                      >
                        {t("inboxGroupInviteDecline")}
                      </button>
                    </div>
                  </div>
                ) : entry.kind === "invite" ? (
                  <div className="flex min-w-0 flex-1 flex-col gap-1 px-1">
                    <p className="text-[0.75rem] break-words">
                      {entry.invite.leaders.length > 0
                        ? t("inboxGroupInvite", {
                            group: entry.invite.groupName,
                            leaders: leadersOf(entry.invite.leaders),
                          })
                        : t("inboxGroupInviteNoLeader", {
                            group: entry.invite.groupName,
                          })}
                    </p>
                    {inviteErrors[entry.invite.id] !== undefined && (
                      <p className="text-[0.6875rem] break-words text-destructive">
                        {t("inboxGroupInviteFailed", {
                          message: inviteErrors[entry.invite.id],
                        })}
                      </p>
                    )}
                    <div className="flex gap-1">
                      <button
                        type="button"
                        disabled={inviteBusy.has(entry.invite.id)}
                        onClick={() => answerInvite(entry.invite, true)}
                        className="inline-flex h-6 shrink-0 items-center rounded-md bg-primary px-2 text-[0.6875rem] text-primary-foreground hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
                      >
                        {t("inboxGroupInviteAccept")}
                      </button>
                      <button
                        type="button"
                        disabled={inviteBusy.has(entry.invite.id)}
                        onClick={() => answerInvite(entry.invite, false)}
                        className="inline-flex h-6 shrink-0 items-center rounded-md px-2 text-[0.6875rem] text-muted-foreground hover:bg-[var(--g-hover)] hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
                      >
                        {t("inboxGroupInviteDecline")}
                      </button>
                    </div>
                  </div>
                ) : entry.kind === "group" ? (
                  <>
                    <p className="min-w-0 flex-1 px-1 text-[0.75rem] break-words">
                      {entry.notice.leaders.length > 0
                        ? t("inboxGroupAdded", {
                            group: entry.notice.groupName,
                            leaders: leadersOf(entry.notice.leaders),
                          })
                        : t("inboxGroupAddedNoLeader", {
                            group: entry.notice.groupName,
                          })}
                    </p>
                    <button
                      type="button"
                      onClick={() => markEntry(entry)}
                      className="inline-flex h-6 shrink-0 items-center rounded-md px-1.5 text-[0.6875rem] text-primary hover:bg-[var(--g-hover)]"
                    >
                      {t("inboxGotIt")}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      data-inbox-open=""
                      onClick={() => openEntry(entry)}
                      className="flex min-w-0 flex-1 flex-col items-start gap-0.5 rounded-md px-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <InboxEntryText entry={entry} />
                    </button>
                    <button
                      type="button"
                      data-inbox-mark-read=""
                      onClick={() => markEntry(entry)}
                      aria-label={t("inboxMarkRead")}
                      title={t("inboxMarkRead")}
                      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-[var(--g-hover)] hover:text-foreground"
                    >
                      <Check aria-hidden="true" className="h-3.5 w-3.5" />
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
          {/* 「全部」里先接着画回执、@、处理过的请求，「交给我的」带小标题放最后。 */}
          {inbox.supported && filter === "all" && inbox.error !== null && (
            <InboxItemsError message={inbox.error} onRetry={inbox.reload} />
          )}
          {relatedShown && inboxItems !== null && (
            <InboxItemList
              items={inboxItems.related}
              onOpen={openItem}
              onMarkRead={markItemRead}
            />
          )}
          {(handoffList.length > 0 ||
            (showHandoffs && handoffsError !== null)) && (
            <section
              data-team-inbox-handoffs=""
              aria-label={ct("inboxHandoffsTitle")}
              className="flex flex-col gap-px pt-1"
            >
              <h3 className="px-2 py-1 text-[0.6875rem] font-medium text-muted-foreground">
                {ct("inboxHandoffsTitle")}
              </h3>
              {handoffsError !== null && (
                <div className="flex flex-col items-start gap-1 px-2 py-1 text-[0.75rem] text-destructive">
                  <span className="break-words">
                    {ct("inboxHandoffsFailed", { message: handoffsError })}
                  </span>
                  <button
                    type="button"
                    onClick={loadHandoffs}
                    className="rounded px-1 text-primary underline-offset-2 hover:underline"
                  >
                    {t("retry")}
                  </button>
                </div>
              )}
              <ul className="flex flex-col gap-px">
                {handoffList.map((item) => (
                  <li
                    key={item.project}
                    data-inbox-handoff={item.project}
                    className="flex min-w-0 flex-col items-start gap-0.5 rounded-[0.625rem] px-2 py-1"
                  >
                    <span
                      dir="auto"
                      className="w-full truncate text-[0.8125rem]"
                    >
                      {item.project}
                    </span>
                    <span className="text-[0.6875rem] text-muted-foreground">
                      {handoffLine(item, locale, ct)}
                    </span>
                    {item.handoffs[0]?.doc && portalUrl && (
                      <button
                        type="button"
                        onClick={() => openPortalPage(portalUrl, "/me")}
                        className="rounded text-[0.6875rem] text-primary underline-offset-2 hover:underline"
                      >
                        {ct("inboxHandoffDoc")}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function InboxEntryText({
  entry,
}: {
  entry: Exclude<
    InboxEntry,
    { kind: "group" } | { kind: "invite" } | { kind: "project" }
  >
}) {
  const t = useTranslations("CoworkTeam")
  if (entry.kind === "share") {
    const { item } = entry
    return (
      <>
        <span className="text-[0.6875rem] text-muted-foreground">
          {t("inboxShareFrom", { owner: item.ownerLabel })}
        </span>
        <span dir="auto" className="w-full truncate text-[0.8125rem]">
          {item.title || t("untitled")}
        </span>
        {item.note && (
          <span
            dir="auto"
            className="w-full text-[0.75rem] break-words whitespace-pre-wrap text-muted-foreground"
          >
            {item.note}
          </span>
        )}
      </>
    )
  }
  const { session } = entry
  return (
    <>
      <span className="text-[0.6875rem] text-muted-foreground">
        {entry.kind === "comment"
          ? t("inboxNewComments", { count: session.count })
          : t("inboxReplies", {
              owner: session.ownerLabel,
              count: session.count,
            })}
      </span>
      <span dir="auto" className="w-full truncate text-[0.8125rem]">
        {session.title || t("untitled")}
      </span>
      {session.excerpt && (
        <span
          data-inbox-excerpt
          dir="auto"
          className="w-full truncate text-[0.75rem] text-muted-foreground"
        >
          {session.lastAuthorLabel
            ? t("inboxCommentExcerpt", {
                author: session.lastAuthorLabel,
                excerpt: session.excerpt,
              })
            : session.excerpt}
        </span>
      )}
    </>
  )
}
