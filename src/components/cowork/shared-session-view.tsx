"use client"

// CoTeam 的会话分享（#1235 第 2 行）：在主区域只读查看同事的会话。
//
// 不新增标签页：`SharedSessionHost` 包在会话面板的内容外面，打开时只读视图
// 盖在上面，下面的会话照旧挂着（只是看不见、不能聚焦），收起后原样还在、
// 不重连。点侧栏里自己的会话、点任何标签、切到别的标签，视图就收起。
//
// 内容只来自 `entries`：打开时 `after` 给 -1，之后每 3 秒带上次最后一条的
// `seq` 增量拉；页面不可见时不拉，回到可见时马上补一次。`not_found`（对方
// 取消了分享、或者我已经不在这个组里）清空内容、不再拉。
//
// 顶部「在等 TA ……」只在服务端说了真在等（带 `awaiting`）时出：`waiting`
// 本身也包括一轮做完、只是等人看的会话（#1513）。
//
// 这里没有任何能给对方智能体发话、停止、批准的控件。谁能看由服务端判断。
// 输入框的位置是留言输入（第 5 行），右侧一栏是这个会话的留言线程；每条记录
// 旁边能「对这条留言」。留言不会发给对方的智能体。
// 「让我的智能体接着做」（第 7 行）在我自己的工作环境里开一个草稿，只预填
// 输入框（叫我的智能体先读这个会话：分享给我或我所在的组的用 cowork-context
// shared-read，只因为我是组长才看得到的用 team-read，#1721），不发送；
// 碰不到对方的智能体和文件。
// 正文：提问、回复、思考、工具记录四种块都走现成的 markdown 渲染（带净化），
// 别人会话里的 HTML 不会原样插进页面。

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react"
import { Bot, Check, Eye, Link2, MessageSquare, X } from "lucide-react"
import { useLocale, useTranslations } from "next-intl"
import { MessageResponse } from "@/components/ai-elements/message"
import { SessionLinksInert } from "@/components/ai-elements/session-reference-link"
import { ConversationCornerReserve } from "@/components/layout/conversation-corner-reserve"
import { OverlayHostHiddenProvider } from "@/components/ui/overlay-host-hidden"
import { useOptionalWorkbenchRoute } from "@/contexts/workbench-route-context"
import { useOptionalWorkspaceActions } from "@/contexts/workspace-context"
import { useOptionalSidebarContext } from "@/contexts/sidebar-context"
import { useOptionalAuxPanelContext } from "@/contexts/aux-panel-context"
import { useIsMobile } from "@/hooks/use-mobile"
import { useStatusCapsuleLift } from "@/hooks/use-status-capsule-lift"
import {
  TEAM_SIGNED_OUT_CODE,
  teamEntries,
  teamShared,
  teamView,
  toCoworkTeamError,
  type TeamAgentInfo,
  type TeamAwaitingReason,
  type TeamComment,
  type TeamEntry,
  type TeamSharedVia,
} from "@/lib/cowork/team"
import { noteTeamError, teamErrorText } from "@/lib/cowork/team-errors"
import {
  continueSessionRef,
  parkContinuePrompt,
} from "@/lib/cowork/continue-handoff"
import { MOBILE_PORTRAIT_SIDE_SAFE_AREA_CLASS } from "@/lib/mobile-safe-area"
import { formatTimeAgo } from "@/lib/relative-time"
import { cn, copyTextToClipboard } from "@/lib/utils"
import {
  CommentComposer,
  CommentOnEntryButton,
  CommentsSidebar,
  COMMENTS_PANEL_PX,
  entryPreview,
  MIN_CONVERSATION_PX,
  useRoomForComments,
  useSessionComments,
} from "@/components/cowork/session-comments"
import {
  USER_NAV_TARGETS,
  useCoworkTeamStore,
  type SharedSessionTarget,
} from "@/stores/cowork-team-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabStore } from "@/stores/tab-store"

/** 只读视图多久增量拉一次。 */
export const SHARED_VIEW_POLL_MS = 3_000

/**
 * 会话看不到了（取消分享、不在组里）以后，每几次轮询才再问一次（约 15 秒），
 * 对方重新分享时开着的视图自己恢复（#2964）。
 */
export const SHARED_VIEW_GONE_EVERY = 5

/** 门户上这个会话的地址；没有门户地址时是 null（不画「复制链接」）。 */
export function sharedSessionPortalLink(
  portalUrl: string | null,
  owner: string,
  id: string
): string | null {
  const base = portalUrl?.trim().replace(/\/+$/, "")
  if (!base) return null
  return `${base}/s/${encodeURIComponent(owner)}/${encodeURIComponent(id)}`
}

// 点到 USER_NAV_TARGETS（侧栏里自己的会话、标签栏里的标签）就收起只读视图。
// 鼠标看 pointerdown；键盘回车、空格激活只发 click（激活本来就选中的那个时，
// 活动标签也不变），所以 click 也看。

/**
 * 会话面板内容的外壳：没在看同事的会话时原样画 children；在看时 children
 * 照旧挂着但藏起来，上面盖只读视图。
 */
export function SharedSessionHost({ children }: { children: ReactNode }) {
  const viewing = useCoworkTeamStore((s) => (s.available ? s.viewing : null))
  const close = useCoworkTeamStore((s) => s.closeSharedSession)
  const open = viewing !== null
  const openCount = useCoworkTeamStore((s) => s.openCount)
  const route = useOptionalWorkbenchRoute()
  const workspace = useOptionalWorkspaceActions()
  const openConversations = route?.openConversations
  const activateConversationPane = workspace?.activateConversationPane
  const isMobile = useIsMobile()
  const setSidebarOpen = useOptionalSidebarContext()?.setOpen
  // #2171：手机上点关闭按钮，收起视图后重新打开侧栏抽屉，停在刚才的列表
  // （范围记在本机，抽屉重新挂上时照旧）。只有关闭按钮这样：点自己的会话、
  // 换标签、「接着做」收起视图时用户是要去别处，不开抽屉；宽屏也不碰侧栏。
  const closeFromButton = useCallback(() => {
    close()
    if (isMobile) setSidebarOpen?.(true)
  }, [close, isMobile, setSidebarOpen])

  // 每次打开（换看另一个、开着时再点同一条也算）都先回到会话区域：停在
  // 自动化这类整页功能上时切回会话工作区；文件区铺满时放下它（和侧栏点
  // 自己的会话时一样），不然视图被盖在下面，看起来像点了没反应。
  useEffect(() => {
    if (!open) return
    openConversations?.()
    activateConversationPane?.()
  }, [open, openCount, openConversations, activateConversationPane])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: Event) => {
      const target = event.target
      if (target instanceof Element && target.closest(USER_NAV_TARGETS)) close()
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    document.addEventListener("click", onPointerDown, true)
    // 键盘切标签、新建会话这些不经过点击的，看当前标签变没变。
    const unsubscribe = useTabStore.subscribe((state, prev) => {
      if (state.activeTabId !== prev.activeTabId) close()
    })
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true)
      document.removeEventListener("click", onPointerDown, true)
      unsubscribe()
    }
  }, [open, close])

  return (
    <>
      <div
        className={cn(
          "h-full min-h-0",
          // 和「文件铺满区域」盖住会话时一样：不卸载、不改尺寸，只是不画。
          open && "conversation-tab-hidden invisible"
        )}
        inert={open || undefined}
      >
        {/* 下面会话里挂到 body 上的抽屉（子会话查看等）不在这个子树里，
            靠这个标记一起藏起来，不然会盖在只读视图上。 */}
        <OverlayHostHiddenProvider hidden={open}>
          {children}
        </OverlayHostHiddenProvider>
      </div>
      {viewing && (
        <SharedSessionView
          // 每点一次（再点同一条也算）重新挂一次：对方取消后又重新分享时，
          // 再点就重新拉、恢复轮询，不会一直停在「已取消分享」。
          key={`${viewing.owner}/${viewing.id}/${openCount}`}
          target={viewing}
          onClose={closeFromButton}
        />
      )}
    </>
  )
}

/**
 * 「让我的智能体接着做」：在我当前的项目里开一个新草稿（智能体跟我当前标签
 * 的一样，复用的草稿也改成这个智能体；没开项目时开一个不带项目的对话），把 `prompt` 交给它的输入框。
 * 只交给输入框，不进排队区、不发送。新草稿成了当前标签，只读视图跟着收起。
 * `freshDraft`：分组里的草稿有没发的字或排队区存着消息时不复用、另开一个，
 * 也不领关掉的草稿寄存的消息，所以这个草稿的输入框和排队区都是空的。
 * #1677：分组里已有一份只装着原样预填句的草稿时复用它、换成这次的那句，
 * 连点两次（或先后点两个同事的会话）只留一份预填草稿。
 */
export function openContinueDraft(prompt: string): void {
  const { activeFolderId, allFolders } = useAppWorkspaceStore.getState()
  const folder =
    activeFolderId != null
      ? (allFolders.find((f) => f.id === activeFolderId) ?? null)
      : null
  const tabs = useTabStore.getState()
  // 第 2 次返工：智能体跟我当前标签的一样，明确传 forceAgent。只靠
  // inheritFromActive 时，项目的默认智能体会盖过当前的；没开项目时复用的
  // 空白聊天草稿还留着它原来的智能体。认当前标签的规则和 store 的
  // inherit 一样：已有会话，或者智能体不是系统猜的。
  const active = tabs.rawTabs.find((t) => t.id === tabs.activeTabId)
  const currentAgent =
    active && (active.conversationId != null || !active.agentTypeProvisional)
      ? active.agentType
      : null
  const agentOption = currentAgent != null ? { forceAgent: currentAgent } : {}
  const target = folder
    ? tabs.openNewConversationTab(folder.id, folder.path, {
        inheritFromActive: true,
        freshDraft: true,
        ...agentOption,
      })
    : tabs.openChatModeTab({ freshDraft: true, ...agentOption })
  // 按 store 说好的项目和智能体存：复用的草稿改挂完才取。
  parkContinuePrompt(target.tabId, {
    prompt,
    agentType: target.agentType,
    folderId: target.folderId,
  })
}

/** 只读视图顶部「在等 TA ……」按在等什么换文案；认不出的原因用笼统的那句。 */
function sharedViewAwaitingKey(reason: TeamAwaitingReason | null) {
  switch (reason) {
    case "permission":
      return "sharedViewAwaitingPermission" as const
    case "question":
      return "sharedViewAwaitingQuestion" as const
    case "plan":
      return "sharedViewAwaitingPlan" as const
    default:
      return "sharedViewWaiting" as const
  }
}

type TeamText = ReturnType<typeof useTranslations<"CoworkTeam">>

/** 我为什么看得到这个会话：直接分享给我、分享给了我所在的组、我是对方组长。 */
export interface SharedViewReasons {
  /** 直接分享给我（`via` 里有 `user`）。 */
  direct: boolean
  /** 分享给了我所在的这些组（组名）。 */
  groups: string[]
  /** 我当组长、对方在里面的这些组（组名）。 */
  leaderOf: string[]
}

/**
 * 只读条上的原因：按「直接分享 → 分享给组 → 组长」的顺序、每种（每个组）
 * 最多一次，用「 · 」连起来。组名是别人起的，原样当纯文字。
 */
export function sharedViewReasonsText(
  reasons: SharedViewReasons,
  ownerLabel: string,
  t: TeamText
): string {
  const parts: string[] = []
  const push = (text: string) => {
    if (!parts.includes(text)) parts.push(text)
  }
  if (reasons.direct) push(t("sharedViewViaShared", { owner: ownerLabel }))
  for (const group of reasons.groups) push(t("sharedViewViaGroup", { group }))
  for (const group of reasons.leaderOf)
    push(t("sharedViewViaLeader", { group }))
  return parts.join(" · ")
}

/**
 * 「让我的智能体接着做」预填哪条读会话的命令（#1721）：直接分享给我或分享给了
 * 我所在的组 → shared-read；只因为我是组长才看得到 → team-read；两种都成立时
 * 用 shared-read。三项都空（不该出现）按分享写，和只读条的老规矩一致。
 */
export function continuePromptKind(
  reasons: SharedViewReasons
): "shared" | "leader" {
  if (reasons.direct || reasons.groups.length > 0) return "shared"
  return reasons.leaderOf.length > 0 ? "leader" : "shared"
}

function viaReasons(
  via: TeamSharedVia[]
): Pick<SharedViewReasons, "direct" | "groups"> {
  const groups: string[] = []
  for (const v of via) {
    if (v.type !== "group") continue
    const name = v.name || v.id || ""
    if (name && !groups.includes(name)) groups.push(name)
  }
  return { direct: via.some((v) => v.type === "user"), groups }
}

function sessionKeyOf(x: { owner: string; id: string }): string {
  return `${x.owner}/${x.id}`
}

/**
 * 只读条的可见原因（#1390）。从「分享给我」打开的：`sharedVia` 给出直接分享和
 * 分享给组；再用 `team` 查我当组长的各组里有没有对方（查不到、失败就不写）。
 * 从「团队」打开的：组长那一条直接用打开时的组，再去「分享给我」里找这个会话，
 * 有就按它的 `via` 加上前两种。别处打开、没带 `via` 的分享，同样去列表里找，
 * 找不到按「由对方分享」写（原来的写法）。
 */
function useSharedViewReasons(target: SharedSessionTarget): SharedViewReasons {
  const fromLeader = target.via.kind === "leader" ? target.via.groupName : null
  const [reasons, setReasons] = useState<SharedViewReasons>(() => ({
    ...(target.sharedVia
      ? viaReasons(target.sharedVia)
      : { direct: fromLeader === null, groups: [] }),
    leaderOf: fromLeader !== null ? [fromLeader] : [],
  }))
  const { owner, id, sharedVia } = target

  // 打开期间只查一次（视图每次打开都重新挂）。
  useEffect(() => {
    let alive = true
    if (!sharedVia) {
      teamShared().then(
        (list) => {
          if (!alive) return
          const hit = list.find(
            (x) => sessionKeyOf(x) === sessionKeyOf({ owner, id })
          )
          if (hit) setReasons((prev) => ({ ...prev, ...viaReasons(hit.via) }))
        },
        () => {}
      )
    }
    // 我当组长的组：打开那一刻的；之后 status 再探测换了也不重查。
    const leaderGroups = useCoworkTeamStore.getState().status?.leaderOf ?? []
    const groups = fromLeader === null ? leaderGroups : []
    if (groups.length > 0) {
      void Promise.all(
        groups.map((g) =>
          teamView(g.id).then(
            (v) => (v.members.some((m) => m.name === owner) ? g.name : null),
            () => null
          )
        )
      ).then((names) => {
        if (!alive) return
        const leaderOf = names.filter((n): n is string => n !== null)
        if (leaderOf.length > 0) setReasons((prev) => ({ ...prev, leaderOf }))
      })
    }
    return () => {
      alive = false
    }
    // 视图每次打开都重新挂，target 在一次打开期间不变：只查这一次。
  }, [owner, id, sharedVia, fromLeader])
  return reasons
}

/**
 * #2452：只读视图窄于这个宽度时，头部的复制链接、留言、接着做只留图标（悬停
 * 看文字），更新时间藏起来，关闭按钮才放得下（1024 宽开着文件栏时对话列只有
 * 两三百像素）。
 */
export const SHARED_VIEW_COMPACT_PX = 560

/** 量元素自己的宽度（挂上时先量一次，之后跟着尺寸变）；量不到是 0。 */
function useElementWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => setWidth(el.getBoundingClientRect().width)
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [ref])
  return width
}

function timeOf(raw: string): number {
  const at = Date.parse(raw)
  return Number.isFinite(at) ? at : 0
}

function SharedSessionView({
  target,
  onClose,
}: {
  target: SharedSessionTarget
  onClose: () => void
}) {
  const t = useTranslations("CoworkTeam")
  const locale = useLocale()
  // #2171：手机上只看、不留言；顶部按钮只留图标，免得一行挤不下。
  const isMobile = useIsMobile()
  const portalUrl = useCoworkTeamStore((s) => s.status?.portalUrl ?? null)
  const [entries, setEntries] = useState<TeamEntry[]>([])
  const [agent, setAgent] = useState<TeamAgentInfo | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [gone, setGone] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 「几分钟前」的参照时间：每次拉到时更新（不在渲染时读时钟）。
  const [now, setNow] = useState(() => Date.now())
  const [copied, setCopied] = useState(false)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const stickToBottom = useRef(true)
  const rootRef = useRef<HTMLDivElement | null>(null)
  // #2452：视图自己的宽度。0 是还没排版（或量不到），当成放得下。
  const viewWidth = useElementWidth(rootRef)
  const compact =
    !isMobile && viewWidth > 0 && viewWidth < SHARED_VIEW_COMPACT_PX
  const iconOnly = isMobile || compact
  const auxOpen = useOptionalAuxPanelContext()?.isOpen === true

  const { owner, id } = target
  const setViewingAgent = useCoworkTeamStore((s) => s.setViewingAgent)
  // #1820：右侧留言栏能收起（头部的「留言」按钮再打开）。收起时记下当时已有的
  // 留言，按钮上写之后别人新写了几条。
  const [commentsOpen, setCommentsOpen] = useState(true)
  // #2986：分享取消了、手机上不画留言栏、留言栏收起时，留言用户看不见，不标
  // 已读（和下面画留言栏的条件一致）。
  const comments = useSessionComments(
    owner,
    id,
    false,
    !gone && !isMobile && commentsOpen
  )
  const setCommentTarget = comments.setTarget
  const retryComments = comments.retry
  // #2452：用户自己点头部按钮打开过留言栏。之后放不下也不自动收起（不然一挂上
  // 就又被收起），对话列让出保底宽度，留言栏整栏（连同关闭按钮）看得到。
  const [commentsPinned, setCommentsPinned] = useState(false)
  const [seenCommentIds, setSeenCommentIds] = useState<ReadonlySet<string>>(
    () => new Set()
  )
  const commentList = comments.page?.comments
  const closeComments = useCallback(() => {
    setSeenCommentIds(new Set((commentList ?? []).map((c) => c.id)))
    setCommentsOpen(false)
  }, [commentList])
  const newComments = commentsOpen
    ? 0
    : sharedNewCommentCount(commentList ?? [], seenCommentIds)
  // #2452 复测：视图本身放不下对话列加留言栏、辅助面板又没开（没有可让的，
  // 窄是文件栏或窗口本身造成的）时，打开那一下、之后变窄时都直接收起留言栏，
  // 在画出来之前就定，不等留言栏那一行量宽度、辅助面板滑动的时机。用户自己点开
  // 过的不收。辅助面板开着时照旧走 useRoomForComments（先让辅助面板）。
  const noRoomForComments =
    viewWidth > 0 && viewWidth - COMMENTS_PANEL_PX < MIN_CONVERSATION_PX
  // 这次留言栏开着期间辅助面板开过没有。开过的（多半是 useRoomForComments 刚叫
  // 它收起让位，还在滑、视图宽度还是旧的），这里不按宽度收，交给
  // useRoomForComments 滑完再量（#1820），免得收了留言栏又把辅助面板弹回来。
  const auxSeenWhileCommentsOpen = useRef(false)
  useLayoutEffect(() => {
    if (!commentsOpen) {
      auxSeenWhileCommentsOpen.current = false
      return
    }
    if (auxOpen) {
      auxSeenWhileCommentsOpen.current = true
      return
    }
    if (auxSeenWhileCommentsOpen.current) return
    if (noRoomForComments && !commentsPinned) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- 量到的宽度是外部输入，画出来之前收起
      closeComments()
    }
  }, [noRoomForComments, auxOpen, commentsPinned, commentsOpen, closeComments])
  // #2961：用户自己点开、视图又放不下对话列加留言栏时，留言栏盖在对话右侧
  // （浮层），对话列照旧按保底宽度排版，不再被挤成一字一行；放得下时照旧并排。
  const commentsOverlay = commentsPinned && commentsOpen && noRoomForComments

  useEffect(() => {
    let alive = true
    let after = -1
    let inFlight = false
    // 会话看不到了：不停掉，降频接着问，重新分享后自己恢复（#2964）。
    let isGone = false
    let goneTicks = 0
    const pull = (force = false) => {
      if (inFlight) return
      if (typeof document !== "undefined" && document.hidden) return
      if (isGone && !force) {
        goneTicks += 1
        if (goneTicks < SHARED_VIEW_GONE_EVERY) return
      }
      goneTicks = 0
      inFlight = true
      teamEntries(owner, id, after).then(
        (page) => {
          inFlight = false
          if (!alive) return
          const fresh = page.entries
            .filter((entry) => entry.seq > after)
            .sort((a, b) => a.seq - b.seq)
          // 刚从「看不到」恢复：内容从头填，不拼在旧的后面。
          const restart = after < 0
          if (fresh.length > 0) after = fresh[fresh.length - 1].seq
          if (restart) setEntries(fresh)
          else if (fresh.length > 0) setEntries((prev) => [...prev, ...fresh])
          if (isGone) {
            isGone = false
            setGone(false)
            // 看不到期间留言栏不画、拉留言可能失败过，恢复时重拉一次。
            retryComments()
          }
          const at = Date.now()
          setAgent(page.agent)
          setLoaded(true)
          setError(null)
          setNow(at)
          // 辅助面板的「会话详情」画的是这一条（#1515）。
          setViewingAgent({ owner, id }, page.agent, at)
        },
        (err: unknown) => {
          inFlight = false
          if (!alive) return
          const e = toCoworkTeamError(err)
          // 登录过期：store 已经收起入口，视图跟着关掉。
          if (e.code === TEAM_SIGNED_OUT_CODE) return
          if (e.code === "not_found") {
            // 专门提示照旧优先，原文也记一行方便排查。
            noteTeamError("entries", e)
            isGone = true
            goneTicks = 0
            after = -1
            setEntries([])
            setAgent(null)
            setGone(true)
            setViewingAgent({ owner, id }, null, Date.now())
            return
          }
          setError(noteTeamError("entries", e))
        }
      )
    }
    pull()
    const timer = setInterval(() => pull(), SHARED_VIEW_POLL_MS)
    // 切回前台时马上问一次，看不到的也不等降频的那一下。
    const onVisibility = () => {
      if (!document.hidden) pull(true)
    }
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      alive = false
      clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [owner, id, setViewingAgent, retryComments])

  // 停在底部时，新内容进来跟着滚到底；往上翻着看时不打扰。
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight
  }, [entries])

  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    stickToBottom.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < 48
  }, [])

  const ownerLabel = agent?.ownerLabel || target.ownerLabel || owner
  const title = agent?.title || target.title || t("untitled")
  const updatedAt = agent ? timeOf(agent.updatedAt) : 0
  const awaiting = agent?.state === "waiting" ? (agent.awaiting ?? null) : null
  const link = sharedSessionPortalLink(portalUrl, owner, id)
  const reasons = useSharedViewReasons(target)
  const viaText = sharedViewReasonsText(reasons, ownerLabel, t)
  const barText = [
    t("sharedViewReadOnly"),
    t("sharedViewSessionOf", { owner: ownerLabel }),
    viaText,
  ]
    .filter(Boolean)
    .join(" · ")

  const handleCopy = useCallback(() => {
    if (!link) return
    void copyTextToClipboard(link).then((ok) => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => setCopied(false), 2_000)
    })
  }, [link])

  // 用点击那一刻的可见原因（组长、分享原因是异步补上的，reasons 在依赖里）。
  const handleContinue = useCallback(() => {
    const params = { owner: ownerLabel, ref: continueSessionRef(owner, id) }
    openContinueDraft(
      continuePromptKind(reasons) === "leader"
        ? t("sharedViewContinuePromptLeader", params)
        : t("sharedViewContinuePromptShared", params)
    )
    // #1823：复用的预填草稿正好是当前标签时，当前标签没变，外壳不会因为
    // 换标签收起只读视图，草稿被盖在下面像点了没反应。这里明确收起一次。
    useCoworkTeamStore.getState().closeSharedSession()
  }, [id, owner, ownerLabel, reasons, t])

  return (
    <div
      ref={rootRef}
      data-shared-session-view={`${owner}/${id}`}
      role="region"
      aria-label={barText}
      className="absolute inset-0 z-20 flex flex-col bg-background ws-transparent-bg"
    >
      <header
        data-shared-session-bar=""
        className="flex shrink-0 flex-col gap-1 border-b border-border px-4 py-2"
      >
        {/* #1401：这一行落在窗口左上、右上角的浮动工具栏下面，像会话顶栏一样
            给它们留出位置，复制链接和关闭叉号才点得到。 */}
        <div
          className={cn(
            "flex min-w-0 items-center gap-2",
            // 竖屏让开左右安全区，和会话标题行一样；横屏由根容器整列让出。
            isMobile && MOBILE_PORTRAIT_SIDE_SAFE_AREA_CLASS
          )}
        >
          <ConversationCornerReserve side="left" line={false} />
          <Eye
            aria-hidden="true"
            className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
          />
          <span className="min-w-0 flex-1 truncate text-[0.75rem] text-muted-foreground">
            {barText}
          </span>
          {updatedAt > 0 && !compact && (
            <span className="shrink-0 text-[0.6875rem] text-muted-foreground">
              {t("sharedViewUpdated", {
                ago: formatTimeAgo(updatedAt, now, locale),
              })}
            </span>
          )}
          {/* #2452：这几个按钮放不下时在这一组里裁掉，关闭按钮不跟着被挤出去。 */}
          <div className="flex min-w-0 items-center gap-2 overflow-hidden">
            {link && (
              <button
                type="button"
                onClick={handleCopy}
                aria-label={
                  iconOnly
                    ? copied
                      ? t("sharedViewLinkCopied")
                      : t("sharedViewCopyLink")
                    : undefined
                }
                title={iconOnly ? t("sharedViewCopyLink") : undefined}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 rounded-md text-[0.75rem] text-muted-foreground outline-none hover:bg-[var(--g-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                  isMobile ? "h-8 w-8 justify-center" : "h-6 px-1.5"
                )}
              >
                {copied ? (
                  <Check aria-hidden="true" className="h-3.5 w-3.5" />
                ) : (
                  <Link2 aria-hidden="true" className="h-3.5 w-3.5" />
                )}
                {!iconOnly &&
                  (copied
                    ? t("sharedViewLinkCopied")
                    : t("sharedViewCopyLink"))}
              </button>
            )}
            {!gone && !isMobile && (
              <SharedCommentsButton
                open={commentsOpen}
                newCount={newComments}
                iconOnly={compact}
                onClick={() => {
                  if (commentsOpen) {
                    closeComments()
                  } else {
                    setCommentsPinned(true)
                    setCommentsOpen(true)
                  }
                }}
              />
            )}
            {!gone && (
              <button
                type="button"
                onClick={handleContinue}
                aria-label={iconOnly ? t("sharedViewContinue") : undefined}
                title={t("sharedViewContinueHint")}
                data-shared-session-continue=""
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 rounded-md text-[0.75rem] text-muted-foreground outline-none hover:bg-[var(--g-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                  isMobile ? "h-8 w-8 justify-center" : "h-6 px-1.5"
                )}
              >
                <Bot aria-hidden="true" className="h-3.5 w-3.5" />
                {!iconOnly && t("sharedViewContinue")}
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("sharedViewClose")}
            title={t("sharedViewClose")}
            className={cn(
              "inline-flex shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-[var(--g-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
              isMobile ? "h-8 w-8" : "h-6 w-6"
            )}
          >
            <X aria-hidden="true" className="h-3.5 w-3.5" />
          </button>
          <ConversationCornerReserve side="right" line={false} />
        </div>
        <div className="flex min-w-0 items-baseline gap-2">
          <h2 className="min-w-0 truncate text-[0.875rem] font-medium">
            {title}
          </h2>
          <span className="min-w-0 truncate text-[0.6875rem] text-muted-foreground">
            {t("sharedViewHint", { owner: ownerLabel })}
          </span>
        </div>
        {awaiting && (
          <p
            data-shared-session-waiting={awaiting.reason ?? "other"}
            className="min-w-0 truncate text-[0.75rem] text-amber-600 dark:text-amber-400"
            title={awaiting.title ?? undefined}
          >
            {t(sharedViewAwaitingKey(awaiting.reason), { owner: ownerLabel })}
            {awaiting.title && (
              <span className="text-muted-foreground">
                {" · "}
                {awaiting.title}
              </span>
            )}
          </p>
        )}
      </header>
      {/* #2452：这一行溢出时裁在自己里面，不把整个视图（连同头部的关闭按钮）撑宽。
          relative：放不下时留言栏以浮层盖在这一行右侧（#2961）。 */}
      <div
        data-comments-overlay={commentsOverlay ? "" : undefined}
        className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
      >
        {/* 保底宽度：这一行实在排不下时宁可溢出，也不把对话挤成一窄条（#1820）。
            用户自己点开、放不下的留言栏改成浮层（#2961），不占这一行的宽度。 */}
        <div className="flex min-w-[300px] flex-1 flex-col">
          <div
            ref={scrollRef}
            onScroll={handleScroll}
            className="min-h-0 flex-1 overflow-y-auto"
          >
            <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-4">
              {gone && (
                <p
                  data-shared-session-gone=""
                  className="py-8 text-center text-[0.8125rem] text-muted-foreground"
                >
                  {t("sharedViewGone")}
                </p>
              )}
              {!gone && error !== null && (
                <p className="break-words text-[0.75rem] text-destructive">
                  {t("sharedLoadFailed", {
                    message: teamErrorText(error, t),
                  })}
                </p>
              )}
              {!gone && !loaded && error === null && (
                <p className="py-8 text-center text-[0.8125rem] text-muted-foreground">
                  {t("sharedViewLoading")}
                </p>
              )}
              {!gone && loaded && entries.length === 0 && (
                <p className="py-8 text-center text-[0.8125rem] text-muted-foreground">
                  {t("sharedViewEmpty")}
                </p>
              )}
              {entries.map((entry) => (
                <div key={entry.seq} className="group/entry relative">
                  {/* 会话链接里的编号是对方实例的，在这边打开会是错的会话：只画标签。 */}
                  <SessionLinksInert>
                    <SharedEntry entry={entry} />
                  </SessionLinksInert>
                  {/* 手机上不留言（#2171），「对这条留言」也不画。 */}
                  {!isMobile && (
                    <div className="absolute -top-1 end-0 opacity-0 group-hover/entry:opacity-100 focus-within:opacity-100">
                      <CommentOnEntryButton
                        onClick={() =>
                          setCommentTarget({
                            kind: "entry",
                            seq: entry.seq,
                            preview: entryPreview(entry.text),
                          })
                        }
                      />
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
          {/* 手机上不画右侧留言栏（下面判断 isMobile，#2452），输入框一起
              藏起来，免得只能发、看不到线程（#2171）。留言栏是浮层时它会盖住
              这里的输入框和「发送」，输入框改画在浮层里（#3024）。草稿按会话
              存，两处切换时字还在。 */}
          {!gone && !isMobile && !commentsOverlay && (
            <SharedCommentFooter>
              <CommentComposer
                api={comments}
                placeholder={t("commentPlaceholder", { owner: ownerLabel })}
              />
            </SharedCommentFooter>
          )}
        </div>
        {!gone && !isMobile && commentsOpen && (
          <SharedCommentsSidebar
            api={comments}
            onClose={closeComments}
            onNoRoom={commentsPinned ? undefined : closeComments}
            overlay={commentsOverlay}
            placeholder={
              commentsOverlay
                ? t("commentPlaceholder", { owner: ownerLabel })
                : undefined
            }
          />
        )}
      </div>
    </div>
  )
}

/** 留言栏收起以后，别人新写的留言条数（收起时已有的、我自己写的不算）。 */
export function sharedNewCommentCount(
  comments: readonly TeamComment[],
  seen: ReadonlySet<string>
): number {
  return comments.filter((c) => !c.mine && !seen.has(c.id)).length
}

/**
 * #1820：只读视图头部的「留言」：点了收起、再点打开右侧留言栏；收起期间有
 * 新留言时写「留言（N 条新）」，和自己会话顶栏的留言按钮一样。
 */
function SharedCommentsButton({
  open,
  newCount,
  iconOnly = false,
  onClick,
}: {
  open: boolean
  newCount: number
  /** 视图窄时只留图标（#2452），新留言条数在悬停说明和颜色里。 */
  iconOnly?: boolean
  onClick: () => void
}) {
  const t = useTranslations("CoworkTeam")
  const label =
    newCount > 0
      ? t("commentsButtonNew", { count: newCount })
      : t("commentsButton")
  return (
    <button
      type="button"
      data-shared-comments-button=""
      aria-pressed={open}
      title={label}
      aria-label={label}
      onClick={onClick}
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[0.75rem] text-muted-foreground outline-none hover:bg-[var(--g-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
        open && "bg-[var(--g-hover)] text-foreground",
        newCount > 0 && "text-primary"
      )}
    >
      <MessageSquare aria-hidden="true" className="h-3.5 w-3.5" />
      {newCount > 0 && !iconOnly && <span>{label}</span>}
    </button>
  )
}

/**
 * #1820：右侧留言栏。和自己会话的留言栏（#1649）一样，对话列加留言栏这一行
 * 太窄、辅助面板又开着时先收起辅助面板，留言栏收起（视图关掉、会话不在了）时
 * 再打开，免得 1024 宽下对话列被挤成一窄条。收过一次以后用户又把辅助面板打开、
 * 还是放不下时，收起留言栏（谁后打开谁留下，头部按钮能再打开）。
 */
function SharedCommentsSidebar({
  api,
  onClose,
  onNoRoom,
  overlay = false,
  placeholder,
}: {
  api: ReturnType<typeof useSessionComments>
  onClose: () => void
  /** 辅助面板没开、这一行还是放不下时收起留言栏；用户自己点开过就不给（#2452）。 */
  onNoRoom?: () => void
  /**
   * #2961：盖在对话右侧（浮层），不和对话列并排。仍是这一行的直接子元素，
   * 量的还是这一行的宽度，并排和浮层之间切换时留言栏不重新挂载。
   */
  overlay?: boolean
  /** 给了就在留言栏底部画输入框：浮层时对话列底部的输入框被盖住，改画这里（#3024）。 */
  placeholder?: string
}) {
  const asideRef = useRef<HTMLElement>(null)
  useRoomForComments(asideRef, onClose, onNoRoom)
  return (
    <CommentsSidebar
      api={api}
      asideRef={asideRef}
      onClose={onClose}
      placeholder={placeholder}
      className={
        overlay
          ? "absolute inset-y-0 end-0 z-10 max-w-[calc(100%-3rem)] shadow-lg"
          : undefined
      }
    />
  )
}

/**
 * #1416：底部留言框。侧栏收起时窗口左下角浮着状态胶囊，留言框和它重叠时
 * 像会话输入框一样整体往上让开，不然胶囊压住留言框左端、点到的是账户菜单。
 */
function SharedCommentFooter({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null)
  const lift = useStatusCapsuleLift(ref)
  return (
    <div
      ref={ref}
      className="shrink-0 border-t border-border"
      style={lift ? { paddingBottom: `${lift}px` } : undefined}
    >
      <div className="mx-auto w-full max-w-3xl px-4 py-3">{children}</div>
    </div>
  )
}

function SharedEntry({ entry }: { entry: TeamEntry }) {
  const t = useTranslations("CoworkTeam")
  switch (entry.kind) {
    case "user":
      return (
        <div data-shared-entry="user" className="flex justify-end">
          <div
            dir="auto"
            className="max-w-[85%] break-words rounded-2xl bg-muted px-3 py-2 text-[0.875rem]"
          >
            <MessageResponse>{entry.text}</MessageResponse>
          </div>
        </div>
      )
    case "assistant":
      return (
        <div data-shared-entry="assistant" className="text-[0.875rem]">
          <MessageResponse>{entry.text}</MessageResponse>
        </div>
      )
    case "thought":
      return (
        <div
          data-shared-entry="thought"
          className="border-s-2 border-border ps-3 text-[0.8125rem] text-muted-foreground"
        >
          <div className="mb-1 text-[0.6875rem] font-medium">
            {t("sharedViewThought")}
          </div>
          <MessageResponse>{entry.text}</MessageResponse>
        </div>
      )
    case "tool":
      return (
        <div
          data-shared-entry="tool"
          className="rounded-md bg-muted/50 px-3 py-1.5 text-[0.75rem] text-muted-foreground"
        >
          <div className="mb-0.5 text-[0.6875rem] font-medium">
            {t("sharedViewTool")}
          </div>
          <div className="break-words">
            <MessageResponse>{entry.text}</MessageResponse>
          </div>
        </div>
      )
  }
}
