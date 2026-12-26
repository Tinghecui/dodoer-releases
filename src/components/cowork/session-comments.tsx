"use client"

// CoTeam 的会话留言（#1235 第 5 行）：
// - 只读看同事会话时：底部的留言输入（不会发给对方的智能体）和右侧的留言栏；
// - 自己的会话：顶栏的「留言」入口（有新留言时写「留言（N 条新）」）、右侧
//   留言栏，每条留言上「交给我的智能体」把它放进这个会话的排队区。
//
// 留言在这几个时候拉 `comments`：打开留言栏或只读视图时、自己发了或删了一条
// 之后、`summary` 每次轮询回来这个会话还有未读留言时（条数和上次一样也重拉），
// 以及留言栏开着、页面在前台时每 `COMMENTS_POLL_MS` 一次（#2096：不算我未读的
// 留言，比如只读视图里别人写给主人的，summary 不会提醒）。拉到的和上次不一样
// （或 summary 说有未读）时才调一次 `comments_seen`。
//
// 别人写的字（留言正文、名字、记录开头）一律按纯文字画。交给智能体的文字只来自
// 主人点的那一条留言，前面加一行固定的来源说明；留言不会自己进智能体。

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react"
import {
  Bot,
  Check,
  CornerDownRight,
  MessageSquare,
  Trash2,
  X,
} from "lucide-react"
import { useLocale, useTranslations } from "next-intl"
import { create } from "zustand"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { useOptionalAuxPanelContext } from "@/contexts/aux-panel-context"
import { useIsMobile } from "@/hooks/use-mobile"
import {
  TEAM_SIGNED_OUT_CODE,
  COMMENT_MAX_CHARS,
  teamCommentAdd,
  teamTextLength,
  teamCommentDelete,
  teamCommentForwarded,
  teamComments,
  teamCommentsSeen,
  teamMaxCommentId,
  teamSessionId,
  toCoworkTeamError,
  type TeamComment,
  type TeamCommentsPage,
  type CoworkTeamSummary,
  type TeamUser,
} from "@/lib/cowork/team"
import { useCoworkText } from "@/lib/cowork/i18n"
import { useInboxItemsSupported } from "@/lib/cowork/inbox-items"
import {
  CommentMentionPicker,
  applyMention,
  mentionMatches,
  mentionQuery,
  useMentionCandidates,
} from "./comment-mention-picker"
import { noteTeamError, teamErrorText } from "@/lib/cowork/team-errors"
import {
  loadMessageInputDraft,
  saveMessageInputDraft,
} from "@/lib/message-input-draft"
import { cn } from "@/lib/utils"
import {
  commentUnreadCount,
  useCoworkTeamAvailable,
  useCoworkTeamStore,
  withoutCommentSession,
} from "@/stores/cowork-team-store"

// ─── 交给智能体的文字 ───────────────────────────────────────────────────────

/**
 * 交给智能体的那条消息：固定的来源说明、空一行、留言原文（#1230 定的固定
 * 说明，给智能体看，不随界面语言变）。
 */
export function forwardedCommentText(
  authorLabel: string,
  body: string
): string {
  return `以下是同事 ${authorLabel} 在这个会话上的留言，由我转给你：\n\n${body}`
}

// ─── 自己会话的留言栏开没开、哪些已经交给了智能体 ─────────────────────────

interface OwnCommentsState {
  /** 打开着留言栏的自己的会话（契约里的会话号）；没开是 null。 */
  openFor: string | null
  /**
   * 这次打开期间刚交给智能体的留言：`<会话号>/<留言 id>`。刷新以后靠服务器在
   * 留言列表里给的 `forwardedAt`。
   */
  forwarded: Record<string, true>
  /**
   * 已经放进排队区、但服务器登记（`comment_forwarded`）最近一次没成功的留言：
   * `<会话号>/<留言 id>`（#2986）。留言旁边显示「登记没成功 · 重试」。
   */
  unrecorded: Record<string, true>
  open: (id: string) => void
  close: () => void
  markForwarded: (id: string, commentId: string) => void
  setUnrecorded: (id: string, commentId: string, on: boolean) => void
  reset: () => void
}

export const useOwnCommentsStore = create<OwnCommentsState>((set) => ({
  openFor: null,
  forwarded: {},
  unrecorded: {},
  open: (id) => set({ openFor: id }),
  close: () => set((s) => (s.openFor ? { openFor: null } : {})),
  markForwarded: (id, commentId) =>
    set((s) => ({
      forwarded: { ...s.forwarded, [`${id}/${commentId}`]: true },
    })),
  setUnrecorded: (id, commentId, on) =>
    set((s) => {
      const key = `${id}/${commentId}`
      if (on === (s.unrecorded[key] === true)) return {}
      const unrecorded = { ...s.unrecorded }
      if (on) unrecorded[key] = true
      else delete unrecorded[key]
      return { unrecorded }
    }),
  reset: () => set({ openFor: null, forwarded: {}, unrecorded: {} }),
}))

/** 收件箱等处用：打开自己某个会话的留言栏（会话本身由调用方切过去）。 */
export function openOwnSessionComments(conversationId: unknown): void {
  const id = teamSessionId(conversationId)
  if (id) useOwnCommentsStore.getState().open(id)
}

/**
 * 自己会话的留言标了已读：先在本地把 `summary` 里这个会话的未读去掉，顶栏
 * 「留言（N 条新）」和侧栏那一行的提示马上消失；下一次轮询以服务器为准。
 */
function clearOwnUnread(id: string): void {
  const store = useCoworkTeamStore.getState()
  const summary = store.summary
  const hit = summary?.commentUnread.sessions.find((x) => x.id === id && x.mine)
  if (!summary || !hit) return
  store.setSummary(withoutCommentSession(hit)(summary))
}

/** `summary` 里这个会话还有几条未读留言。 */
function useUnreadCount(owner: string, id: string, mine: boolean): number {
  return useCoworkTeamStore((s) =>
    commentUnreadCount(s.summary, owner, id, mine)
  )
}

/**
 * 这个会话有未读留言时返回那一次的 `summary`（每次轮询都是新对象），没有时是
 * null。拉到留言后已经标了已读，下一次轮询还说有未读，就是又来了新的——哪怕
 * 条数和上次一样，也要重拉。
 */
function useUnreadSummary(
  owner: string,
  id: string,
  mine: boolean
): CoworkTeamSummary | null {
  return useCoworkTeamStore((s) =>
    commentUnreadCount(s.summary, owner, id, mine) > 0 ? s.summary : null
  )
}

// ─── 拉留言、发留言 ─────────────────────────────────────────────────────────

/** 正在对哪条记录、或回复哪条留言写。 */
export type CommentTarget =
  | { kind: "entry"; seq: number; preview: string }
  | { kind: "reply"; commentId: string; authorLabel: string }

/** 发送或删除留言失败：哪一种、错误码（显示时按它写人话）。 */
interface CommentActionError {
  /** `replyGone`：回复的那条留言已经删了，目标已改成普通留言（#1669）。 */
  kind: "add" | "delete" | "replyGone"
  code: string
}

interface SessionCommentsApi {
  /** 这个会话留言框的草稿存哪（带上当前团队账号，见 commentDraftKey），切走再回来、刷新后还在。 */
  draftKey: string
  page: TeamCommentsPage | null
  /** 拉留言失败的错误码；没出错是 null。 */
  error: string | null
  target: CommentTarget | null
  setTarget: (target: CommentTarget | null) => void
  add: (body: string) => Promise<boolean>
  addError: CommentActionError | null
  /** 上一条留言里 @ 了、但看不到这个会话、所以没通知到的人（抢先版收件箱第二步）。 */
  mentionSkipped?: TeamUser[]
  sending: boolean
  remove: (commentId: string) => void
  /** 马上重新拉一次留言（读取失败时的「重试」）。 */
  retry: () => void
}

/** 读取留言失败、还一条都没拉到时，隔多久自动再拉一次（#1591）。 */
export const COMMENTS_RETRY_MS = 5000

/**
 * 留言栏开着、页面在前台时，隔多久重拉一次留言（#2096）：别人会话上同事写的
 * 留言不算我的未读，`summary` 不会提醒，只能靠这里自己拉。和门户留言区一样
 * 几秒一次。
 */
export const COMMENTS_POLL_MS = 5000

/** 留言草稿属于哪个团队账号：门户地址 + 我的账号名。 */
export interface CommentDraftViewer {
  name: string
  portalUrl: string | null
}

/**
 * 留言草稿的键。前缀不用 `draft:`：那是新会话草稿的前缀，清理孤儿草稿时
 * 只扫它，留言草稿不能被顺手删掉。键里带上当前团队账号（门户地址和我的
 * 账号名）：同一台机器换了账号，就算会话的 owner/id 一样，也看不到上一个
 * 账号没发的留言，不会被误发到别的账号的会话里。
 */
export function commentDraftKey(
  viewer: CommentDraftViewer,
  owner: string,
  id: string
): string {
  const account = `${encodeURIComponent(viewer.portalUrl ?? "")}|${encodeURIComponent(viewer.name)}`
  return `comment:${account}:${owner}/${id}`
}

/**
 * 交给了智能体、服务器还没登记上（`comment_forwarded` 没成功）的留言存在哪
 * （#2986）：写法照 `commentDraftKey`，带上当前团队账号，换了账号看不到、
 * 也不会替别的账号补登。值是留言 id 的 JSON 数组。
 */
export function commentForwardPendingKey(
  viewer: CommentDraftViewer,
  owner: string,
  id: string
): string {
  const account = `${encodeURIComponent(viewer.portalUrl ?? "")}|${encodeURIComponent(viewer.name)}`
  return `comment-forward:${account}:${owner}/${id}`
}

function readForwardPending(key: string): string[] {
  try {
    const raw = window.localStorage.getItem(key)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : []
  } catch {
    return []
  }
}

function writeForwardPending(key: string, ids: string[]): void {
  try {
    if (ids.length > 0) window.localStorage.setItem(key, JSON.stringify(ids))
    else window.localStorage.removeItem(key)
  } catch {
    // 存不下（隐私模式、满了）：这次打开期间内存里的「已交」照样挡住重复入队。
  }
}

function addForwardPending(key: string, commentId: string): void {
  const ids = readForwardPending(key)
  if (!ids.includes(commentId)) writeForwardPending(key, [...ids, commentId])
}

function removeForwardPending(key: string, commentId: string): void {
  const ids = readForwardPending(key)
  if (ids.includes(commentId)) {
    writeForwardPending(
      key,
      ids.filter((x) => x !== commentId)
    )
  }
}

/**
 * 告诉服务器这条留言交给了智能体（#2986）。成功了清掉本地的待登记记录；
 * 留言已经不在了（not_found）也清掉，没什么可登记的；别的失败留着记录，
 * 留言旁边显示「登记没成功 · 重试」，下次打开留言栏再补。服务器重复登记
 * 只记第一次（#2984），补登多一次没关系。
 */
function registerForward(
  pendingKey: string,
  id: string,
  commentId: string
): void {
  const store = useOwnCommentsStore.getState()
  store.setUnrecorded(id, commentId, false)
  teamCommentForwarded(id, commentId).then(
    () => {
      removeForwardPending(pendingKey, commentId)
      useOwnCommentsStore.getState().setUnrecorded(id, commentId, false)
    },
    (err: unknown) => {
      const e = toCoworkTeamError(err)
      if (e.code === "not_found") {
        removeForwardPending(pendingKey, commentId)
        return
      }
      useOwnCommentsStore.getState().setUnrecorded(id, commentId, true)
    }
  )
}

/**
 * 一个会话的留言：挂上时拉一次、之后每次 `summary` 轮询回来这个会话还有未读
 * 就再拉一次，页面在前台时还每 `COMMENTS_POLL_MS` 拉一次；拉到新内容后调
 * `comments_seen`，只标到这一页显示的最大 id（#2986）。`mine` = 这是我自己
 * 的会话。`visible` = 留言这会儿用户看得见（手机上不画、留言栏收起时是
 * false）：看不见时照样拉（数新留言要用），但不标已读；变成看得见时重拉一次
 * 再标。
 */
export function useSessionComments(
  owner: string,
  id: string,
  mine: boolean,
  visible = true
): SessionCommentsApi {
  const [page, setPage] = useState<TeamCommentsPage | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [target, setTargetState] = useState<CommentTarget | null>(null)
  const [addError, setAddError] = useState<CommentActionError | null>(null)
  const [mentionSkipped, setMentionSkipped] = useState<TeamUser[]>([])
  const [sending, setSending] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const unreadSummary = useUnreadSummary(owner, id, mine)
  const seenSummary = useRef(unreadSummary)
  const alive = useRef(true)
  // 发送那一刻的目标；发送期间用户改选了别的，成功后不能把新选的清掉。
  const targetRef = useRef<CommentTarget | null>(null)
  const setTarget = useCallback((next: CommentTarget | null) => {
    targetRef.current = next
    setTargetState(next)
  }, [])

  // 上一次拉到的留言（整页的 JSON）：定时重拉回来一模一样时不重画、不再标
  // 已读（#2096）。换了会话时清掉。
  const lastSig = useRef<{ key: string; sig: string } | null>(null)
  // summary 说这个会话还有未读：下一次拉到时哪怕内容没变也要再标一次已读。
  const forceSeen = useRef(false)
  // 页面上显示着的这一页的最大留言 id（哪个会话的）：发留言时告诉服务器
  // 「发之前看到这里」，别人刚写的还算新的（#2986）。
  const shown = useRef<{ key: string; maxId: number } | null>(null)
  // 留言看不看得见：看不见时拉到也不标已读；变成看得见时重拉、再标一次。
  const visibleRef = useRef(visible)
  useEffect(() => {
    if (visibleRef.current === visible) return
    visibleRef.current = visible
    if (visible) {
      forceSeen.current = true
      setReloadKey((k) => k + 1)
    }
  }, [visible])

  // 轮询到这个会话还有未读（新的一次 summary）就重拉；挂上时那一次不算，
  // 下面的 effect 本来就会拉。
  useEffect(() => {
    if (unreadSummary === seenSummary.current) return
    seenSummary.current = unreadSummary
    if (unreadSummary) {
      forceSeen.current = true
      setReloadKey((k) => k + 1)
    }
  }, [unreadSummary])

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    if (!owner || !id) return
    let current = true
    teamComments(owner, id, 0).then(
      (next) => {
        if (!current) return
        setError(null)
        const key = `${owner}/${id}`
        const sig = JSON.stringify(next)
        const same = lastSig.current?.key === key && lastSig.current.sig === sig
        if (same && !forceSeen.current) return
        forceSeen.current = false
        lastSig.current = { key, sig }
        if (!same) setPage(next)
        // 正在回复的那条留言已经不在了（别人删的、另一个窗口删的）：回复条
        // 跟着去掉，框里的字当普通留言发（#1669）。
        const cur = targetRef.current
        if (
          cur?.kind === "reply" &&
          !next.comments.some((c) => c.id === cur.commentId)
        ) {
          setTarget(null)
        }
        // 看不见（手机上、留言栏收起）不标，也不算「显示到这里」：收起时底部
        // 输入框还能发，发留言只能算看到收起前显示的那条。变成看得见时上面会
        // 重拉再标。
        if (!visibleRef.current) return
        const maxId = teamMaxCommentId(next.comments)
        shown.current = { key, maxId }
        teamCommentsSeen(owner, id, maxId).then(
          () => {
            if (mine) clearOwnUnread(id)
          },
          () => {}
        )
      },
      (err: unknown) => {
        if (!current) return
        const e = toCoworkTeamError(err)
        if (e.code === TEAM_SIGNED_OUT_CODE) return
        setError(noteTeamError("comments", e))
      }
    )
    return () => {
      current = false
    }
    // reloadKey：自己发删之后、轮询到新留言时重新拉（只更新留言栏和提示）。
  }, [owner, id, mine, reloadKey, setTarget])

  const add = useCallback(
    async (body: string) => {
      const text = body.trim()
      if (!text) return false
      setSending(true)
      setAddError(null)
      setMentionSkipped([])
      const sentTarget = target
      const options: { seq?: number; replyTo?: string; seenUpTo?: number } = {}
      if (sentTarget?.kind === "entry") options.seq = sentTarget.seq
      if (sentTarget?.kind === "reply") options.replyTo = sentTarget.commentId
      // 发之前显示到的那条；这个会话还没拉到过就是什么都没看到（0）。
      const seen = shown.current
      options.seenUpTo = seen?.key === `${owner}/${id}` ? seen.maxId : 0
      try {
        const added = await teamCommentAdd(owner, id, text, options)
        if (!alive.current) return true
        setMentionSkipped(added.mentionSkipped ?? [])
        // 只清掉这次发出去的目标；发送期间改选的新目标留着。
        if (targetRef.current === sentTarget) setTarget(null)
        setReloadKey((k) => k + 1)
        return true
      } catch (err) {
        if (alive.current) {
          const e = toCoworkTeamError(err)
          const code = noteTeamError("comment_add", e)
          if (sentTarget?.kind === "reply" && code === "not_found") {
            // 回复的那条留言删了：不说笼统的「找不到了」（像整个会话没了），
            // 改成普通留言，字留着，再点发送就行（#1669）。
            if (targetRef.current === sentTarget) setTarget(null)
            setAddError({ kind: "replyGone", code })
          } else {
            setAddError({ kind: "add", code })
          }
        }
        return false
      } finally {
        if (alive.current) setSending(false)
      }
    },
    [owner, id, target, setTarget]
  )

  const remove = useCallback(
    (commentId: string) => {
      teamCommentDelete(owner, id, commentId).then(
        () => {
          if (!alive.current) return
          // 删的正是在回复的那条：回复条跟着去掉（#1669）。
          const cur = targetRef.current
          if (cur?.kind === "reply" && cur.commentId === commentId) {
            setTarget(null)
          }
          setReloadKey((k) => k + 1)
        },
        (err: unknown) => {
          if (!alive.current) return
          const e = toCoworkTeamError(err)
          setAddError({
            kind: "delete",
            code: noteTeamError("comment_delete", e),
          })
        }
      )
    },
    [owner, id, setTarget]
  )

  const retry = useCallback(() => setReloadKey((k) => k + 1), [])

  // 读取失败、还没拉到过留言：正文那边每 3 秒自己会重读，留言栏也要跟着
  // 恢复，不然故障好了以后一直停在「读取失败」（#1591）。页面藏起来时不拉，
  // 等切回来再拉；拉到了 error 清空，这个 effect 就不再排下一次。
  const failed = error !== null && page === null
  useEffect(() => {
    if (!failed) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const onVisible = () => {
      if (document.hidden) return
      document.removeEventListener("visibilitychange", onVisible)
      retry()
    }
    timer = setTimeout(() => {
      timer = null
      if (document.hidden) {
        document.addEventListener("visibilitychange", onVisible)
      } else {
        retry()
      }
    }, COMMENTS_RETRY_MS)
    return () => {
      if (timer !== null) clearTimeout(timer)
      document.removeEventListener("visibilitychange", onVisible)
    }
    // reloadKey：每重试一次还失败，就再排下一次。
  }, [failed, reloadKey, retry])

  // 留言栏开着时定时重拉（#2096）：同事在别人会话上写的留言不算我的未读，
  // summary 不会提醒。拉到过一次以后才开始（还没拉到时走上面的失败重试，
  // 不叠两套定时器）；页面藏起来时不拉，切回前台马上拉一次。
  const loaded = page !== null
  useEffect(() => {
    if (!loaded) return
    const timer = setInterval(() => {
      if (!document.hidden) retry()
    }, COMMENTS_POLL_MS)
    const onVisibility = () => {
      if (!document.hidden) retry()
    }
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [loaded, retry])

  const viewerName = useCoworkTeamStore((s) => s.status?.me.name ?? "")
  const viewerPortal = useCoworkTeamStore((s) => s.status?.portalUrl ?? null)
  const draftKey = commentDraftKey(
    { name: viewerName, portalUrl: viewerPortal },
    owner,
    id
  )
  return {
    draftKey,
    page,
    error,
    target,
    setTarget,
    add,
    addError,
    mentionSkipped,
    sending,
    remove,
    retry,
  }
}

// ─── 留言列表 ───────────────────────────────────────────────────────────────

function byTime(a: TeamComment, b: TeamComment): number {
  const at = Date.parse(a.createdAt) || 0
  const bt = Date.parse(b.createdAt) || 0
  return at - bt
}

/** 顶层留言按时间排，回复挂在它下面；父留言已经没了的回复当顶层。 */
export function commentThreads(
  comments: TeamComment[]
): { comment: TeamComment; replies: TeamComment[] }[] {
  const ids = new Set(comments.map((c) => c.id))
  const tops = comments
    .filter((c) => !c.parentId || !ids.has(c.parentId))
    .sort(byTime)
  return tops.map((comment) => ({
    comment,
    replies: comments.filter((c) => c.parentId === comment.id).sort(byTime),
  }))
}

function CommentItem({
  comment,
  reply,
  onReply,
  onDelete,
  forward,
}: {
  comment: TeamComment
  reply: boolean
  onReply?: () => void
  onDelete: () => void
  forward?: ReactNode
}) {
  const t = useTranslations("CoworkTeam")
  const author = comment.former
    ? `${comment.authorLabel} ${t("commentFormer")}`
    : comment.authorLabel
  return (
    <li
      data-comment-id={comment.id}
      className={cn("flex flex-col gap-1", reply && "ms-4")}
    >
      {!reply && comment.anchor && (
        <p
          data-comment-anchor=""
          className="truncate border-s-2 border-border ps-2 text-[0.6875rem] text-muted-foreground"
        >
          {t("commentAnchor", { text: comment.anchor })}
        </p>
      )}
      <div className="flex items-baseline gap-2">
        <span className="min-w-0 truncate text-[0.75rem] font-medium">
          {author}
        </span>
      </div>
      <p
        data-comment-body=""
        dir="auto"
        className="whitespace-pre-wrap break-words text-[0.8125rem]"
      >
        {comment.body}
      </p>
      <div className="flex flex-wrap items-center gap-1">
        {onReply && (
          <button
            type="button"
            onClick={onReply}
            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[0.6875rem] text-muted-foreground hover:bg-[var(--g-hover)] hover:text-foreground"
          >
            <CornerDownRight aria-hidden="true" className="h-3 w-3" />
            {t("commentReply")}
          </button>
        )}
        {comment.canDelete && (
          <button
            type="button"
            onClick={onDelete}
            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[0.6875rem] text-muted-foreground hover:bg-[var(--g-hover)] hover:text-destructive"
          >
            <Trash2 aria-hidden="true" className="h-3 w-3" />
            {t("commentDelete")}
          </button>
        )}
        {forward}
      </div>
    </li>
  )
}

/** 留言栏里的列表；`renderForward` 给出每条留言上的「交给我的智能体」。 */
export function CommentThreadList({
  api,
  renderForward,
}: {
  api: SessionCommentsApi
  renderForward?: (comment: TeamComment) => ReactNode
}) {
  const t = useTranslations("CoworkTeam")
  const threads = useMemo(
    () => commentThreads(api.page?.comments ?? []),
    [api.page]
  )
  if (api.error !== null && api.page === null) {
    return (
      <div className="flex flex-col items-start gap-1">
        <p className="break-words text-[0.75rem] text-destructive">
          {t("sharedLoadFailed", { message: teamErrorText(api.error, t) })}
        </p>
        <button
          type="button"
          onClick={api.retry}
          className="inline-flex h-6 items-center rounded-md px-1.5 text-[0.6875rem] text-muted-foreground hover:bg-[var(--g-hover)] hover:text-foreground"
        >
          {t("retry")}
        </button>
      </div>
    )
  }
  if (api.page === null) {
    return (
      <p className="text-[0.75rem] text-muted-foreground">
        {t("sharedViewLoading")}
      </p>
    )
  }
  if (threads.length === 0) {
    return (
      <p className="text-[0.75rem] text-muted-foreground">
        {t("commentsEmpty")}
      </p>
    )
  }
  return (
    <ul data-comment-list="" className="flex flex-col gap-3">
      {threads.map(({ comment, replies }) => (
        <li key={comment.id} className="flex flex-col gap-2">
          <ul className="flex flex-col gap-2">
            <CommentItem
              comment={comment}
              reply={false}
              onReply={() =>
                api.setTarget({
                  kind: "reply",
                  commentId: comment.id,
                  authorLabel: comment.authorLabel,
                })
              }
              onDelete={() => api.remove(comment.id)}
              forward={renderForward?.(comment)}
            />
            {replies.map((r) => (
              <CommentItem
                key={r.id}
                comment={r}
                reply
                onDelete={() => api.remove(r.id)}
                forward={renderForward?.(r)}
              />
            ))}
          </ul>
        </li>
      ))}
    </ul>
  )
}

/**
 * 正挂着的留言框按草稿键登记：发送完成时，同一会话所有挂着的留言框（包括
 * 发送中切走、又重新打开的那个新留言框）都要去掉已发出的那段。
 */
const commentDraftListeners = new Map<
  string,
  Set<(shrink: (cur: string) => string) => void>
>()

/**
 * 正在发的留言按草稿键记数：发送中切走又打开同一会话时，新留言框自己的
 * 「发送中」是空闲的，要靠这里知道上一个还没发完，不能让同一段字再发一次。
 */
const commentSendsInFlight = new Map<string, number>()

function notifyCommentDraft(key: string, shrink: (cur: string) => string) {
  for (const listener of commentDraftListeners.get(key) ?? []) {
    listener(shrink)
  }
}

/**
 * 留言输入：Enter 换行，Ctrl/⌘+Enter 或按钮发送。发失败时文字留着，按错误码
 * 说人话（发送失败「没发出去：」，删除失败「没删掉：」）。
 */
export function CommentComposer({
  api,
  placeholder,
}: {
  api: SessionCommentsApi
  placeholder: string
}) {
  const t = useTranslations("CoworkTeam")
  const draftKey = api.draftKey
  // 没发出去的字按会话存成草稿：只读视图切走会整个卸载，回来要还在。
  const [draft, setDraft] = useState(() => ({
    key: draftKey,
    text: loadMessageInputDraft(draftKey) ?? "",
  }))
  // 同一个输入框换了会话：换成那个会话自己的草稿。
  const current =
    draft.key === draftKey
      ? draft
      : { key: draftKey, text: loadMessageInputDraft(draftKey) ?? "" }
  if (current !== draft) setDraft(current)
  const text = current.text
  const setText = useCallback((key: string, next: (cur: string) => string) => {
    setDraft((prev) => {
      if (prev.key !== key) return prev
      const value = next(prev.text)
      saveMessageInputDraft(key, value)
      return { key, text: value }
    })
  }, [])
  useEffect(() => {
    const listener = (shrink: (cur: string) => string) =>
      setText(draftKey, shrink)
    let set = commentDraftListeners.get(draftKey)
    if (!set) {
      set = new Set()
      commentDraftListeners.set(draftKey, set)
    }
    set.add(listener)
    return () => {
      set.delete(listener)
      if (set.size === 0) commentDraftListeners.delete(draftKey)
    }
  }, [draftKey, setText])
  const sending = api.sending || commentSendsInFlight.has(draftKey)
  // 超了字数：字留着让用户自己删，按钮和 Ctrl+Enter 都不发（#1466）。
  const length = teamTextLength(text)
  const tooLong = length > COMMENT_MAX_CHARS
  const send = useCallback(() => {
    if (
      api.sending ||
      commentSendsInFlight.has(draftKey) ||
      !text.trim() ||
      teamTextLength(text) > COMMENT_MAX_CHARS
    )
      return
    const sent = text
    const key = draftKey
    commentSendsInFlight.set(key, (commentSendsInFlight.get(key) ?? 0) + 1)
    // 让同一会话别的留言框也重画一次，按钮跟着变成不能点。
    notifyCommentDraft(key, (cur) => cur)
    void api.add(sent).then((ok) => {
      const left = (commentSendsInFlight.get(key) ?? 1) - 1
      if (left > 0) commentSendsInFlight.set(key, left)
      else commentSendsInFlight.delete(key)
      if (!ok) {
        // 没发出去：字留着，按钮恢复能点。
        notifyCommentDraft(key, (cur) => cur)
        return
      }
      // 发送期间输入框还能写：只去掉已经发出去的那段，后来写的留着。
      // 已经卸载（切走了）时组件状态不会再更新，直接改存着的草稿；发送中
      // 切走又打开的新留言框已经读进了旧草稿，也要通知它去掉。
      const shrink = (cur: string) => {
        if (cur === sent) return ""
        if (cur.startsWith(sent)) return cur.slice(sent.length).trimStart()
        return cur
      }
      saveMessageInputDraft(key, shrink(loadMessageInputDraft(key) ?? ""))
      notifyCommentDraft(key, shrink)
    })
  }, [api, text, draftKey])
  // @ 人（抢先版收件箱第二步 4d）：光标前面正在打一个 @ 时弹出能提到的人；
  // Esc 收起这一次。选了以后光标放到插进去的名字后面。老控制面不认 @（不会
  // 通知任何人），不弹。
  const ct = useCoworkText()
  const locale = useLocale()
  const mentionsOn = useInboxItemsSupported()
  const [caret, setCaret] = useState<number | null>(null)
  const [mentionClosed, setMentionClosed] = useState<string | null>(null)
  const pendingCaret = useRef<number | null>(null)
  const mention =
    mentionsOn && caret !== null ? mentionQuery(text, caret) : null
  const mentionKey = mention ? `${mention.start}:${mention.query}` : null
  const mentionUsers = useMentionCandidates(mention !== null)
  const mentionPicks =
    mention && mentionUsers && mentionKey !== mentionClosed
      ? mentionMatches(mentionUsers, mention.query)
      : []
  const pickMention = (user: TeamUser) => {
    if (!mention || caret === null) return
    const next = applyMention(text, caret, mention.start, user.name)
    pendingCaret.current = next.caret
    setText(draftKey, () => next.text)
    setCaret(next.caret)
  }
  const trackCaret = (el: HTMLTextAreaElement) => setCaret(el.selectionStart)
  const skipped = api.mentionSkipped ?? []
  const target = api.target
  // 点了「回复」「对这条留言」（包括再点一次同一条）：光标进留言框、放到字末尾，
  // 接着打的字才不会丢。每次点都是一个新的目标对象，按对象比；取消（null）和
  // 挂上时已有的目标不抢焦点。
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const focusedTarget = useRef(target)
  useEffect(() => {
    if (target === focusedTarget.current) return
    focusedTarget.current = target
    const el = textareaRef.current
    if (!target || !el) return
    el.focus()
    const end = el.value.length
    el.setSelectionRange(end, end)
  }, [target])
  // 选了一个 @ 以后：文字换好了再把光标放回去。
  useEffect(() => {
    const at = pendingCaret.current
    const el = textareaRef.current
    if (at === null || !el) return
    pendingCaret.current = null
    el.focus()
    el.setSelectionRange(at, at)
  }, [text])
  return (
    <div data-comment-composer="" className="flex flex-col gap-1.5">
      {target && (
        <div className="flex min-w-0 items-center gap-1 text-[0.6875rem] text-muted-foreground">
          <span data-comment-target="" className="min-w-0 flex-1 truncate">
            {target.kind === "entry"
              ? t("commentOnEntry", { text: target.preview })
              : t("commentReplyingTo", { name: target.authorLabel })}
          </span>
          <button
            type="button"
            onClick={() => api.setTarget(null)}
            aria-label={t("commentCancelTarget")}
            title={t("commentCancelTarget")}
            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-[var(--g-hover)]"
          >
            <X aria-hidden="true" className="h-3 w-3" />
          </button>
        </div>
      )}
      {mentionPicks.length > 0 && (
        <CommentMentionPicker users={mentionPicks} onPick={pickMention} />
      )}
      <div className="flex items-end gap-2">
        <Textarea
          ref={textareaRef}
          value={text}
          onChange={(e) => {
            const value = e.target.value
            setText(draftKey, () => value)
            trackCaret(e.target)
          }}
          onSelect={(e) => trackCaret(e.currentTarget)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && mentionPicks.length > 0) {
              e.preventDefault()
              setMentionClosed(mentionKey)
              return
            }
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              send()
            }
          }}
          placeholder={placeholder}
          aria-label={placeholder}
          rows={2}
          className="min-h-0 flex-1 resize-none text-[0.8125rem]"
        />
        <Button
          type="button"
          size="sm"
          onClick={send}
          disabled={sending || !text.trim() || tooLong}
        >
          {t("commentSend")}
        </Button>
      </div>
      <div className="flex items-start gap-2 text-[0.6875rem]">
        {tooLong ? (
          <p className="min-w-0 flex-1 text-destructive">
            {t("commentTooLong", { max: COMMENT_MAX_CHARS })}
          </p>
        ) : (
          <span className="flex-1" />
        )}
        <span
          data-comment-count=""
          data-over={tooLong ? "true" : "false"}
          className={
            tooLong
              ? "shrink-0 tabular-nums text-destructive"
              : "shrink-0 tabular-nums text-muted-foreground"
          }
        >
          {`${length}/${COMMENT_MAX_CHARS}`}
        </span>
      </div>
      {skipped.length > 0 && (
        <p
          data-comment-mention-skipped=""
          className="break-words text-[0.75rem] text-muted-foreground"
        >
          {ct(
            skipped.length === 1
              ? "commentMentionSkippedOne"
              : "commentMentionSkippedMany",
            {
              names: skipped
                .map((u) => u.label)
                .join(/^(zh|ja)/.test(locale) ? "、" : ", "),
            }
          )}
        </p>
      )}
      {api.addError !== null && (
        <p className="break-words text-[0.75rem] text-destructive">
          {api.addError.kind === "replyGone"
            ? t("commentReplyTargetGone")
            : t(
                api.addError.kind === "delete"
                  ? "commentDeleteFailed"
                  : "commentAddFailed",
                {
                  message: teamErrorText(api.addError.code, t, {
                    input: api.addError.kind === "add",
                  }),
                }
              )}
        </p>
      )}
    </div>
  )
}

/** 只读视图里每条记录旁边的「对这条留言」。 */
export function CommentOnEntryButton({ onClick }: { onClick: () => void }) {
  const t = useTranslations("CoworkTeam")
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={t("commentOnThisEntry")}
      title={t("commentOnThisEntry")}
      data-comment-on-entry=""
      className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground opacity-60 hover:bg-[var(--g-hover)] hover:text-foreground hover:opacity-100 focus-visible:opacity-100"
    >
      <MessageSquare aria-hidden="true" className="h-3.5 w-3.5" />
    </button>
  )
}

/** 记录开头：留言输入上方「对这条记录留言：…」用。 */
export function entryPreview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > 60 ? `${flat.slice(0, 60)}…` : flat
}

// ─── 自己会话：顶栏入口和留言栏 ─────────────────────────────────────────────

/**
 * 自己会话顶栏的「留言」：团队功能可用、会话有数字号时才有；有新留言时写
 * 「留言（N 条新）」。点了打开（再点收起）右侧留言栏。
 */
export function SessionCommentsButton({
  conversationId,
}: {
  conversationId: unknown
}) {
  const t = useTranslations("CoworkTeam")
  const available = useCoworkTeamAvailable()
  const isMobile = useIsMobile()
  const me = useCoworkTeamStore((s) => s.status?.me.name ?? "")
  const id = teamSessionId(conversationId)
  const unread = useUnreadCount(me, id ?? "", true)
  const openFor = useOwnCommentsStore((s) => s.openFor)
  if (!available || !id || isMobile) return null
  const isOpen = openFor === id
  const label =
    unread > 0 ? t("commentsButtonNew", { count: unread }) : t("commentsButton")
  return (
    <button
      type="button"
      data-session-comments-button=""
      aria-pressed={isOpen}
      title={label}
      aria-label={label}
      onClick={() => {
        const store = useOwnCommentsStore.getState()
        if (isOpen) store.close()
        else store.open(id)
      }}
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-[0.75rem] text-muted-foreground outline-none hover:bg-[var(--g-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
        isOpen && "bg-[var(--g-hover)] text-foreground",
        unread > 0 && "text-primary"
      )}
    >
      <MessageSquare aria-hidden="true" className="h-3.5 w-3.5" />
      {unread > 0 && <span>{label}</span>}
    </button>
  )
}

/**
 * 自己会话右侧的留言栏：只在这个会话是当前会话、留言栏对它开着时画。
 * 手机宽度不画（#3029）：和顶栏的「留言」按钮、只读视图一样手机上不留言；
 * 开着的状态不清，拉回桌面宽度时留言栏照原样回来。
 * `onForward` 是这个会话的排队区入队（和实时反馈重发用同一个）。
 */
export function OwnSessionComments({
  conversationId,
  isActive,
  onForward,
}: {
  conversationId: unknown
  isActive: boolean
  onForward: (text: string) => void
}) {
  const available = useCoworkTeamAvailable()
  const me = useCoworkTeamStore((s) => s.status?.me.name ?? "")
  const id = teamSessionId(conversationId)
  const openFor = useOwnCommentsStore((s) => s.openFor)
  const isMobile = useIsMobile()
  if (!available || !id || !me || !isActive || isMobile || openFor !== id)
    return null
  return <OwnSessionCommentsPanel owner={me} id={id} onForward={onForward} />
}

/** 留言栏的宽度（`w-72`），和对话列并排时从这一行里分走这么多。 */
export const COMMENTS_PANEL_PX = 288
/** 对话列至少留这么宽，标题、消息、输入框才放得下；不够就先收起辅助面板。 */
export const MIN_CONVERSATION_PX = 420
/** 辅助面板收起要滑一阵（布局里的 PANEL_SLIDE_MS 240ms 加收尾），等这么久再量。 */
const AUX_SLIDE_SETTLE_MS = 400

/**
 * #1649：留言栏和对话并排。这一行（留言栏的父元素）分给对话列的宽度不到
 * `MIN_CONVERSATION_PX`、右侧辅助面板又开着时，留言栏开着期间先把辅助面板收起，
 * 关掉留言栏（或切走会话）时再打开。一次打开只收一次：之后用户自己再打开辅助
 * 面板，不跟用户抢。同事会话的只读视图也用它（#1820）。
 *
 * `onTooNarrow`（#1820 复测）：给了时，收过一次辅助面板、看到它真的收起来以后，
 * 用户又把辅助面板打开、这一行又放不下时调它（收起留言栏）：谁后打开谁留下。
 *
 * `onNoRoom`（#2452）：给了时，辅助面板本来就没开、这一行还是放不下（文件栏占了
 * 地方、窗口本身就窄）时调它（收起留言栏）。用户自己点开留言栏以后调用方不再给，
 * 不然留言栏一重新挂上就又被收起、头部按钮点不开。收过辅助面板、它也收起来了，
 * 这一行还是放不下（辅助面板和文件栏都开着）时，等辅助面板滑完再量一次，仍放不下
 * 也调它；留言栏一收，辅助面板照 #1649 还给用户。
 */
export function useRoomForComments(
  asideRef: RefObject<HTMLElement | null>,
  onTooNarrow?: () => void,
  onNoRoom?: () => void
) {
  const aux = useOptionalAuxPanelContext()
  const auxRef = useRef(aux)
  const onTooNarrowRef = useRef(onTooNarrow)
  const onNoRoomRef = useRef(onNoRoom)
  const checkRef = useRef<(() => void) | null>(null)
  useEffect(() => {
    auxRef.current = aux
    onTooNarrowRef.current = onTooNarrow
    onNoRoomRef.current = onNoRoom
  })
  useEffect(() => {
    const row = asideRef.current?.parentElement
    if (!row) return
    // idle：还没收过；collapsing：刚叫辅助面板收起、还没看到它收；collapsed：
    // 看到收起了，之后再打开就是用户自己开的。
    let phase: "idle" | "collapsing" | "collapsed" = "idle"
    // 等辅助面板滑完再量的定时器（#2452）。
    let settleTimer: ReturnType<typeof setTimeout> | null = null
    const tooNarrow = () => {
      const width = row.getBoundingClientRect().width
      // 0 是还没排版（或量不到），不当成窄屏。
      return width > 0 && width - COMMENTS_PANEL_PX < MIN_CONVERSATION_PX
    }
    const clearSettle = () => {
      if (settleTimer !== null) clearTimeout(settleTimer)
      settleTimer = null
    }
    const settleThenCheck = () => {
      clearSettle()
      settleTimer = setTimeout(() => {
        settleTimer = null
        if (auxRef.current?.isOpen === true) return
        if (tooNarrow()) onNoRoomRef.current?.()
      }, AUX_SLIDE_SETTLE_MS)
    }
    const check = () => {
      const current = auxRef.current
      const auxOpen = current?.isOpen === true
      if (!auxOpen && phase === "collapsing") {
        // 刚看到辅助面板收起：它还在滑出去，这时量的宽度不准，不在这一下做决定。
        // 滑完以后再量一次（#2452）。
        phase = "collapsed"
        settleThenCheck()
        return
      }
      if (!tooNarrow()) {
        clearSettle()
        return
      }
      if (!current || !auxOpen) {
        // #2452：辅助面板本来就没开，窄是文件栏或窗口本身造成的，没有可让的：
        // 直接收起留言栏（头部「留言」按钮能再打开）。自己会话不传 onNoRoom，不变。
        if (phase === "idle") onNoRoomRef.current?.()
        // 收过辅助面板、它还在滑：等滑完再量，免得半路的宽度误判。
        else settleThenCheck()
        return
      }
      clearSettle()
      if (phase === "idle") {
        phase = "collapsing"
        current.setOpen(false)
      } else if (phase === "collapsed") {
        onTooNarrowRef.current?.()
      }
    }
    checkRef.current = check
    check()
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(check)
    observer?.observe(row)
    return () => {
      checkRef.current = null
      clearSettle()
      observer?.disconnect()
      if (phase !== "idle") auxRef.current?.setOpen(true)
    }
  }, [asideRef])
  // 辅助面板开、关时也看一次（不全靠这一行的尺寸变化）。
  const auxOpen = aux?.isOpen ?? false
  useEffect(() => {
    checkRef.current?.()
  }, [auxOpen])
}

/**
 * 量留言栏父元素（和对话列同一行）的宽度：挂上时先量一次，之后跟着尺寸变；
 * 量不到是 0（#3069）。留言栏变浮层时仍是这一行的子元素，量的还是这一行。
 */
function useParentWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const row = ref.current?.parentElement
    if (!row) return
    const measure = () => setWidth(row.getBoundingClientRect().width)
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(row)
    return () => observer.disconnect()
  }, [ref])
  return width
}

function OwnSessionCommentsPanel({
  owner,
  id,
  onForward,
}: {
  owner: string
  id: string
  onForward: (text: string) => void
}) {
  const t = useTranslations("CoworkTeam")
  const api = useSessionComments(owner, id, true)
  const forwarded = useOwnCommentsStore((s) => s.forwarded)
  const unrecorded = useOwnCommentsStore((s) => s.unrecorded)
  const isOwner = api.page?.isOwner === true
  const asideRef = useRef<HTMLElement>(null)
  useRoomForComments(asideRef)
  // #3069：这一行放不下对话列加留言栏、辅助面板又没开（窄是文件栏或窗口本身
  // 造成的，没有可让的）时，留言栏盖在对话右侧（浮层），对话列照旧占满这一行，
  // 不再被挤成一字一行；和同事的只读视图一样（#2961）。辅助面板开着时照旧先
  // 让辅助面板收起（#1649），收起后还放不下再变浮层。
  const rowWidth = useParentWidth(asideRef)
  const auxOpen = useOptionalAuxPanelContext()?.isOpen === true
  const overlay =
    !auxOpen &&
    rowWidth > 0 &&
    rowWidth - COMMENTS_PANEL_PX < MIN_CONVERSATION_PX
  const viewerPortal = useCoworkTeamStore((s) => s.status?.portalUrl ?? null)
  const pendingKey = commentForwardPendingKey(
    { name: owner, portalUrl: viewerPortal },
    owner,
    id
  )

  // 打开留言栏时补登上次没登记上的转交（#2986）：先记成「已交」，补登期间
  // 按钮点不了，不会再放进排队区。
  useEffect(() => {
    const store = useOwnCommentsStore.getState()
    for (const commentId of readForwardPending(pendingKey)) {
      store.markForwarded(id, commentId)
      registerForward(pendingKey, id, commentId)
    }
  }, [pendingKey, id])

  const forward = useCallback(
    (comment: TeamComment) => {
      const store = useOwnCommentsStore.getState()
      if (comment.forwardedAt || store.forwarded[`${id}/${comment.id}`]) return
      // 先记下来再入队：连点两下也只进一次排队区。本地也存一份待登记的，
      // 登记没成功、刷新了也知道它已经交过（#2986）。
      store.markForwarded(id, comment.id)
      addForwardPending(pendingKey, comment.id)
      onForward(forwardedCommentText(comment.authorLabel, comment.body))
      registerForward(pendingKey, id, comment.id)
    },
    [id, onForward, pendingKey]
  )

  const renderForward = useCallback(
    (comment: TeamComment) => {
      if (!isOwner) return null
      // 服务器记下的转交（刷新、换浏览器后还在）、这次刚点的、本地还等着
      // 登记的，都算已交。
      const done =
        comment.forwardedAt !== null ||
        forwarded[`${id}/${comment.id}`] === true
      const failed = unrecorded[`${id}/${comment.id}`] === true
      return (
        <>
          <button
            type="button"
            data-comment-forward=""
            disabled={done}
            onClick={() => forward(comment)}
            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[0.6875rem] text-muted-foreground hover:bg-[var(--g-hover)] hover:text-foreground disabled:pointer-events-none disabled:opacity-60"
          >
            {done ? (
              <Check aria-hidden="true" className="h-3 w-3" />
            ) : (
              <Bot aria-hidden="true" className="h-3 w-3" />
            )}
            {done ? t("commentForwarded") : t("commentForward")}
          </button>
          {failed && (
            <span
              role="status"
              data-comment-forward-unrecorded=""
              className="inline-flex items-center gap-1 text-[0.6875rem] text-destructive"
            >
              {t("commentForwardUnrecorded")}
              <span aria-hidden="true">·</span>
              <button
                type="button"
                aria-label={t("commentForwardRetryLabel")}
                onClick={() => registerForward(pendingKey, id, comment.id)}
                className="rounded-md px-1 underline underline-offset-2 hover:bg-[var(--g-hover)]"
              >
                {t("commentForwardRetry")}
              </button>
            </span>
          )}
        </>
      )
    },
    [isOwner, forwarded, unrecorded, id, forward, pendingKey, t]
  )

  return (
    <CommentsSidebar
      api={api}
      placeholder={t("commentPlaceholderOwn")}
      renderForward={renderForward}
      onClose={() => useOwnCommentsStore.getState().close()}
      asideRef={asideRef}
      overlay={overlay}
      // 和对话列并排（#1649），从顶栏下面开始：用外边距不用内边距，顶栏那一段
      // 不画留言栏的底色，顶栏的「分享」等按钮不被挡住。放不下时是浮层（#3069），
      // 以这一行定位（这一行带 relative），同样从顶栏下面开始。
      className={cn(
        "mt-[var(--glass-top-inset,3.25rem)]",
        overlay &&
          "absolute inset-y-0 end-0 z-10 max-w-[calc(100%-3rem)] shadow-lg"
      )}
    />
  )
}

/** 右侧留言栏的外壳：标题、列表，`placeholder` 给了时底部带输入。 */
export function CommentsSidebar({
  api,
  placeholder,
  renderForward,
  onClose,
  className,
  asideRef,
  overlay,
}: {
  api: SessionCommentsApi
  placeholder?: string
  renderForward?: (comment: TeamComment) => ReactNode
  onClose?: () => void
  className?: string
  asideRef?: RefObject<HTMLElement | null>
  /** 盖在对话上（浮层）时标一下 `data-comments-overlay`（#3069）。 */
  overlay?: boolean
}) {
  const t = useTranslations("CoworkTeam")
  return (
    <aside
      ref={asideRef}
      data-comments-sidebar=""
      data-comments-overlay={overlay ? "" : undefined}
      aria-label={t("commentsTitle")}
      className={cn(
        "flex w-72 shrink-0 flex-col border-s border-border bg-background",
        className
      )}
    >
      <div className="flex shrink-0 items-center gap-2 px-3 py-2">
        <MessageSquare
          aria-hidden="true"
          className="h-3.5 w-3.5 text-muted-foreground"
        />
        <span className="flex-1 text-[0.8125rem] font-medium">
          {t("commentsTitle")}
        </span>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label={t("commentsClose")}
            title={t("commentsClose")}
            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-[var(--g-hover)] hover:text-foreground"
          >
            <X aria-hidden="true" className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        <CommentThreadList api={api} renderForward={renderForward} />
      </div>
      {placeholder && (
        <div className="shrink-0 border-t border-border p-3">
          <CommentComposer api={api} placeholder={placeholder} />
        </div>
      )}
    </aside>
  )
}
