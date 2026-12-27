import { create } from "zustand"
import type {
  CoworkTeamStatus,
  CoworkTeamSummary,
  TeamAgentInfo,
  TeamCommentUnreadSession,
  TeamSharedItem,
  TeamProbeFailure,
  TeamSharedVia,
} from "@/lib/cowork/team"

// CoTeam 的会话分享（#1230）：工作界面里「团队功能可不可用」和最近一次
// `summary` 的结果。只由 `@/lib/cowork/team` 的探测和轮询写；界面只读。
//
// 两件事分开记（抢先版 G）：「已登录 CoTeam」是 `status` 不为 null；「分享
// 功能可用」是 `available`。`available` 为假时，分享、「分享给我的」、留言、
// 部门视图这些入口都不画；收件箱看 `teamInboxMode`，分享总开关关着时只收邀请。
// 不落盘：刷新后重新探测。

/**
 * 主区域里正在只读查看的同事会话（#1235 第 2 行）。从「分享给我」打开的是
 * `shared`；组长从「团队」档打开的是 `leader`，带组名（第 3 行接上）。
 */
export interface SharedSessionTarget {
  owner: string
  ownerLabel: string
  id: string
  /** 列表里已经知道的标题；拉到 `entries` 后以它的为准。 */
  title: string
  via: { kind: "shared" } | { kind: "leader"; groupName: string }
  /**
   * 从「分享给我」打开时，那一条的 `via`（直接分享给我、分享给了我所在的哪些
   * 组）。只读条按它把所有成立的原因都列出来；没给（别处打开的）时视图自己
   * 去「分享给我」列表里找。
   */
  sharedVia?: TeamSharedVia[]
}

/**
 * 只读视图最近一次拉到的会话信息（#1515）：辅助面板的「会话详情」靠它画
 * 分享会话的卡片。`agent` 为 null 是对方取消了分享、或者我已经不在组里。
 */
export interface SharedSessionInfo {
  owner: string
  id: string
  agent: TeamAgentInfo | null
  /** 拉到的时间，「几分钟前」以它为参照。 */
  fetchedAt: number
}

/**
 * 当前登录的是谁（#2461）：账户菜单和「设置 → 账户」显示用。来自最近一次探测
 * `status` 的 `me` 和 `admin`，和团队功能可不可用无关：个人模式（applicable
 * 为假）、开关关着时也有。从没探通过时调用失败（没有控制面、网络断了）、被
 * 服务器明确拒绝（含命令没了）、signedOut、没回是谁时是 null；探通过以后偶尔
 * 连不上（网络错、超时）留着上一次的；任何命令收到 signedOut 都马上清掉，不留
 * 上一次的名字。
 */
export interface CoworkTeamIdentity {
  /** 用户名。 */
  name: string
  /** 显示名，没填时是空字符串。 */
  label: string
  admin: boolean
}

export interface CoworkTeamState {
  /**
   * 最近一次探测 `status` 的结果：调通了、不是 signedOut、知道是谁就存下来，
   * 个人模式、分享总开关关着也存（收件箱要看它的 `applicable`、`capabilities`）。
   * 不为 null 就是已登录 CoTeam；分享功能能不能用看 `available`。
   */
  status: CoworkTeamStatus | null
  /** 当前登录的是谁，见 `CoworkTeamIdentity`；不知道时是 null。 */
  identity: CoworkTeamIdentity | null
  /** 团队功能可用：`status` 调通了，没有 signedOut，applicable、enabled 都为真。 */
  available: boolean
  /** 探测过至少一次（不论结果）。 */
  probed: boolean
  /**
   * 最近一次探测 `status` 为什么不可用（#2172）；可用时、还没探过时是 null。
   * 只由探测写：别的命令收到 signedOut 收起入口时不改它，等下一次探测。
   */
  probeFailure: TeamProbeFailure | null
  /** 最近一次 `summary`；没有收件箱（`teamInboxMode` 为 null）时是 null。 */
  summary: CoworkTeamSummary | null
  /**
   * 交接看到哪了（`lib/cowork/handoffs-seen.ts`，存在浏览器里）：`summary` 的
   * `handoffsLatestAt` 比它新就算一条未读。null = 还不知道，不算。
   */
  handoffsSeenAt: string | null
  /** 主区域盖着的只读视图在看哪个会话；没开是 null。 */
  viewing: SharedSessionTarget | null
  /** `viewing` 那个会话最近一次拉到的信息；还没拉到、没开视图时是 null。 */
  viewingInfo: SharedSessionInfo | null
  /**
   * 顶栏分享按钮：自己的会话（契约里的会话号）分享给了几个对象。键在 = 这次
   * 打开期间已经问过 `shares`（不再问）；值是 null = 还没回来或者没问到。
   */
  shareCounts: Record<string, number | null>
  /**
   * 每打开一次（含再点同一条）加一：外壳靠它在每次打开时都回到会话区域，
   * 只看 `viewing` 的话，再点同一条时它没变、不会再回。
   */
  openCount: number
  /**
   * 探测 `status` 调通、知道是谁时写。`failure` 是分享功能为什么不可用
   * （个人模式、开关关着）；不给 = 可用。
   */
  setStatus: (
    status: CoworkTeamStatus,
    failure?: TeamProbeFailure | null
  ) => void
  /** 探测 `status` 后写当前是谁；signedOut 时写 null。 */
  setIdentity: (identity: CoworkTeamIdentity | null) => void
  setSummary: (summary: CoworkTeamSummary) => void
  setHandoffsSeenAt: (at: string) => void
  /**
   * 探测失败（探通过以后偶尔连不上的不算）、signedOut、不知道是谁、`summary`
   * 说功能没了（老控制面开关关着回 `sharing_disabled`）：收起所有入口（含
   * 收件箱），丢掉旧数据和 `status`。探测时带上不可用的原因；不带时
   * `probeFailure` 保持原样。
   */
  markUnavailable: (failure?: TeamProbeFailure) => void
  reset: () => void
  /** 在主区域打开只读视图（不新增标签页）；已经开着别的就换成这个。 */
  openSharedSession: (target: SharedSessionTarget) => void
  /** 收起只读视图，下面的会话原样还在。 */
  closeSharedSession: () => void
  /**
   * 只读视图拉到（或确认没有了，`agent` 给 null）会话信息时写进来；不是
   * 当前 `viewing` 的那条（已经换看别的、已经收起）不记。
   */
  setViewingAgent: (
    target: { owner: string; id: string },
    agent: TeamAgentInfo | null,
    fetchedAt: number
  ) => void
  /** 记下一个会话分享给了几个对象（null = 问过了、还没有数）；不可用时不记。 */
  setShareCount: (id: string, count: number | null) => void
}

const INITIAL = {
  status: null,
  identity: null,
  available: false,
  probed: false,
  probeFailure: null,
  summary: null,
  handoffsSeenAt: null,
  viewing: null,
  viewingInfo: null,
  openCount: 0,
  shareCounts: {},
} as const

/** 状态里有 `capabilities` 的这一项，分享总开关关着时收件箱才收邀请（抢先版 G）。 */
export const PROJECT_INVITES_CAPABILITY = "project_invites"

/** 收件箱画哪一档：全部，或者只收邀请（进组、项目）。 */
export type TeamInboxMode = "full" | "invites"

/**
 * 收件箱画哪一档（抢先版 G）：分享功能可用时全部；已登录、团队模式
 * （applicable 为真）、分享总开关关着时只收邀请。老控制面开关关着时 `summary`
 * 回 `sharing_disabled`，所以 `capabilities` 里没有 `project_invites` 就没有
 * 收件箱。没有收件箱时是 null。
 */
export function teamInboxMode(
  state: Pick<CoworkTeamState, "available" | "status">
): TeamInboxMode | null {
  if (state.available) return "full"
  const status = state.status
  if (!status?.applicable) return null
  return status.capabilities?.includes(PROJECT_INVITES_CAPABILITY)
    ? "invites"
    : null
}

export const useCoworkTeamStore = create<CoworkTeamState>((set) => ({
  ...INITIAL,
  setStatus: (status, failure = null) =>
    set((state) => {
      const available = failure === null
      return {
        status,
        available,
        probed: true,
        probeFailure: failure,
        // 收件箱还是同一档时（可用期间的再探测）保留旧的 summary；换了一档
        // （刚变可用、开关刚关上）旧的不算数，等下一次拉。
        summary:
          teamInboxMode(state) === teamInboxMode({ available, status })
            ? state.summary
            : null,
        // 分享功能不可用：只读视图、分享数和不可用时一样收起。
        ...(available
          ? {}
          : { viewing: null, viewingInfo: null, shareCounts: {} }),
      }
    }),
  setIdentity: (identity) => set({ identity }),
  setSummary: (summary) =>
    set((state) => (teamInboxMode(state) ? { summary } : {})),
  setHandoffsSeenAt: (handoffsSeenAt) => set({ handoffsSeenAt }),
  // 不可用（含 signedOut）时只读视图也一起收起。
  markUnavailable: (failure) =>
    set({
      status: null,
      available: false,
      probed: true,
      ...(failure ? { probeFailure: failure } : {}),
      summary: null,
      handoffsSeenAt: null,
      viewing: null,
      viewingInfo: null,
      shareCounts: {},
    }),
  reset: () => set({ ...INITIAL }),
  openSharedSession: (target) =>
    set((state) =>
      state.available
        ? {
            viewing: target,
            // 换看另一条时丢掉上一条的；再点同一条时留着，等新一次拉到再换。
            viewingInfo:
              state.viewingInfo?.owner === target.owner &&
              state.viewingInfo.id === target.id
                ? state.viewingInfo
                : null,
            openCount: state.openCount + 1,
          }
        : {}
    ),
  closeSharedSession: () =>
    set((state) =>
      state.viewing || state.viewingInfo
        ? { viewing: null, viewingInfo: null }
        : {}
    ),
  setViewingAgent: (target, agent, fetchedAt) =>
    set((state) =>
      state.viewing?.owner === target.owner && state.viewing.id === target.id
        ? {
            viewingInfo: {
              owner: target.owner,
              id: target.id,
              agent,
              fetchedAt,
            },
          }
        : {}
    ),
  setShareCount: (id, count) =>
    set((state) =>
      state.available
        ? { shareCounts: { ...state.shareCounts, [id]: count } }
        : {}
    ),
}))

/** 团队功能可不可用（界面决定画不画入口只看这个）。 */
export function useCoworkTeamAvailable(): boolean {
  return useCoworkTeamStore((state) => state.available)
}

/** 收件箱画哪一档，见 `teamInboxMode`；没有收件箱时是 null。 */
export function useCoworkTeamInboxMode(): TeamInboxMode | null {
  return useCoworkTeamStore(teamInboxMode)
}

/**
 * 点到这些就算用户自己换了地方：侧栏里自己的会话、标签栏里的标签。只读视图
 * 外壳靠它收起视图，收件箱靠它判断等完要不要再盖上去，两处共用这一份。
 */
export const USER_NAV_TARGETS = "[data-conversation-id], [data-tab-id]"

/** 「分享给我」里点了一行：在主区域只读打开它。 */
export function openSharedItem(item: TeamSharedItem): void {
  useCoworkTeamStore.getState().openSharedSession({
    owner: item.owner,
    ownerLabel: item.ownerLabel,
    id: item.id,
    title: item.title,
    via: { kind: "shared" },
    sharedVia: item.via,
  })
}

/** `summary` 里自己（`mine`）或别人（按 `owner`）的这个会话还有几条未读留言。 */
export function commentUnreadCount(
  summary: CoworkTeamSummary | null,
  owner: string,
  id: string,
  mine: boolean
): number {
  const sessions = summary?.commentUnread.sessions ?? []
  const hit = sessions.find(
    (x) => x.id === id && (mine ? x.mine : x.owner === owner)
  )
  return hit?.count ?? 0
}

/**
 * 标了已读之后先在本地把这个会话的未读留言去掉（下一次轮询以服务器为准）。
 * 收件箱和留言栏都用它。
 */
export function withoutCommentSession(session: TeamCommentUnreadSession) {
  return (s: CoworkTeamSummary): CoworkTeamSummary => {
    const sessions = s.commentUnread.sessions.filter(
      (x) =>
        !(
          x.id === session.id &&
          x.mine === session.mine &&
          x.owner === session.owner
        )
    )
    const removed = s.commentUnread.sessions.length - sessions.length
    return {
      ...s,
      commentUnread: {
        total: Math.max(
          0,
          s.commentUnread.total - (removed > 0 ? session.count : 0)
        ),
        sessions,
      },
    }
  }
}
