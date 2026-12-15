// CoTeam 的会话分享（#1230）：工作界面和 CoTeam 服务端之间唯一的命令
// `cowork_team` 的封装、类型、可用性探测和 `summary` 轮询。
//
// 命令走现成的 `getTransport().call`：浏览器里是同源的 POST /api/cowork_team，
// 由 CoTeam 的 nginx 接走；桌面版远程窗口由 Rust 原样代发。codeg-server 自己
// 没有这条路由（回 501），本机桌面没有这条 Tauri 命令（调用失败），这两种都
// 当作「团队功能不可用」，入口不画。
//
// 谁能看哪个会话只由服务端判断，这里不做任何可见性判断。返回值宽容地读：
// 缺字段当空、多字段忽略（服务端和前端谁先发版都不能坏）。
//
// 轮询：启动后探一次 `status`；不可用（调用失败、signedOut、applicable 或
// enabled 为假）就每 10 分钟再探一次。调用本身暂时失败（网络断了等，不含
// 服务器没有这条命令的 not_implemented）时改为 15 秒起退避重试，网络恢复
// （online）、切回窗口时也马上再探，入口自己回来（#3026）。可用时每 30 秒调一次 `summary`，页面
// 不可见时不调，切回标签页或窗口时马上补一次。收到 signedOut 立刻停掉 `summary`，等下一次探测（登录过期
// 后继续轮询会被服务器的防猜密码规则当成攻击）。

import { useEffect } from "react"
import { reportError } from "@/lib/telemetry"
import { getTransport } from "@/lib/transport"
import {
  useCoworkTeamStore,
  type CoworkTeamIdentity,
} from "@/stores/cowork-team-store"

export const COWORK_TEAM_COMMAND = "cowork_team"
/** 不可用时多久再探一次 `status`。 */
export const TEAM_PROBE_MS = 10 * 60_000
/**
 * 探测因为暂时的原因失败（网络断了、超时、5xx，#3026）时的退避间隔：
 * 15 秒起逐次翻倍，封顶 TEAM_PROBE_MS；探测成功后从头算。
 */
export const TEAM_PROBE_RETRY_MS = 15_000
/** 网络恢复、切回窗口时提前再探的最小间隔：离上次探测不到这么久就不探。 */
export const TEAM_PROBE_REFOCUS_MS = 5_000
/** 可用时多久调一次 `summary`（新留言数、新分享数最多落后这么久，#2095）。 */
export const TEAM_SUMMARY_MS = 30_000
/** 切回窗口时补拉 `summary` 的最小间隔：离上次拉不到这么久就不补，免得来回切窗口刷请求。 */
export const TEAM_SUMMARY_REFOCUS_MS = 5_000

// ─── 类型 ─────────────────────────────────────────────────────────────────

/**
 * 探测 `status` 为什么不可用（#2172），排查和远程窗口的提示用：
 * - `call_failed`：调用本身失败，带错误码（本机桌面没有这条命令、codeg-server
 *   回 501、网络断了等）；
 * - `signed_out`：服务器回 `{ signedOut: true }`；
 * - `not_applicable` / `disabled`：applicable、enabled 为假；
 * - `no_user`：前两个都为真，但没回是谁（`me.name` 为空）。
 */
export type TeamProbeFailure =
  | { reason: "call_failed"; code: string }
  | { reason: "signed_out" }
  | { reason: "not_applicable" }
  | { reason: "disabled" }
  | { reason: "no_user" }

/** 服务端算好的会话状态：进行中、等人回答、已结束。 */
export type TeamSessionState = "running" | "waiting" | "done"

/** 服务端 `waiting` 只说明「轮到人了」：一轮做完等人看也算。真卡在等批准、
 *  等回答时另带 `awaiting`；认不出的原因记成 `null`（仍算在等人）。 */
export type TeamAwaitingReason = "permission" | "question" | "plan"

export interface TeamAwaiting {
  reason: TeamAwaitingReason | null
  title: string | null
}

export interface TeamUser {
  name: string
  label: string
}

export interface TeamGroupRef {
  id: string
  name: string
}

export interface CoworkTeamStatus {
  applicable: boolean
  enabled: boolean
  me: TeamUser
  leaderOf: TeamGroupRef[]
  portalUrl: string | null
  /** 员工兼管理员（#1882）：只有服务端回 `admin: true` 才算；老服务器不回，按假算。 */
  admin: boolean
}

export interface TeamCommentUnreadSession {
  owner: string
  ownerLabel: string
  id: string
  title: string
  mine: boolean
  count: number
  /**
   * 其中最新那一条的 id、写的人、开头一句（服务器已打码、截过，#2986）；
   * 老控制面没有这些字段，读进来就不带。标已读时带上 lastId 只标到它。
   */
  lastId?: number
  lastAuthorLabel?: string
  excerpt?: string
}

export interface TeamGroupNotice {
  id: string
  groupName: string
  leaders: string[]
}

/**
 * 别人把我加进组、我还没接受的邀请（#2591，控制面 0.18 起进组要本人接受）。
 * `id` 是组的编号，接受、拒绝时原样传回。
 */
export interface TeamGroupInvite {
  id: string
  groupName: string
  leaders: string[]
}

export interface CoworkTeamSummary {
  sharedNew: number
  commentUnread: { total: number; sessions: TeamCommentUnreadSession[] }
  groupNotices: TeamGroupNotice[]
  /** 读进来时总会填；手写的数据（测试）可以不写，当没有邀请。 */
  groupInvites?: TeamGroupInvite[]
}

export interface TeamTargets {
  users: TeamUser[]
  groups: TeamGroupRef[]
}

export type TeamShareTarget =
  | { type: "user"; name: string }
  | { type: "group"; id: string }

export type TeamShare =
  | {
      type: "user"
      name: string
      label: string
      note: string
      createdAt: string
    }
  | { type: "group"; id: string; name: string; note: string; createdAt: string }

export interface TeamShares {
  id: string
  shares: TeamShare[]
}

export interface TeamSummaryText {
  text: string
}

export interface TeamSharedVia {
  type: string
  id?: string
  name?: string
}

export interface TeamSharedItem {
  owner: string
  ownerLabel: string
  id: string
  title: string
  state: TeamSessionState
  /** 读进来时总会填；手写的数据（测试）可以不写，当 `null`。 */
  awaiting?: TeamAwaiting | null
  updatedAt: string
  note: string
  sharedAt: string
  isNew: boolean
  summary: TeamSummaryText | null
  via: TeamSharedVia[]
}

export interface TeamSeen {
  owner: string
  id: string
  seenAt: string
}

export type TeamEntryKind = "user" | "assistant" | "thought" | "tool"

export interface TeamEntry {
  seq: number
  kind: TeamEntryKind
  text: string
  ts: string
}

export interface TeamAgentInfo {
  owner: string
  ownerLabel: string
  id: string
  title: string
  state: TeamSessionState
  /** 读进来时总会填；手写的数据（测试）可以不写，当 `null`。 */
  awaiting?: TeamAwaiting | null
  updatedAt: string
}

export interface TeamEntriesPage {
  agent: TeamAgentInfo
  entries: TeamEntry[]
  total: number
  reason: string | null
}

export interface TeamComment {
  id: string
  seq: number | null
  parentId: string | null
  author: string
  authorLabel: string
  former: boolean
  body: string
  createdAt: string
  mine: boolean
  canDelete: boolean
  anchor: string | null
  /** 会话主人把这条交给智能体的时间（服务器记的）；没转过、或不是主人看时是 null。 */
  forwardedAt: string | null
}

export interface TeamCommentsPage {
  isOwner: boolean
  ids: string[]
  comments: TeamComment[]
}

export interface TeamCommentDeleted {
  id: string
  replies: number
}

export interface TeamCommentsSeen {
  owner: string
  id: string
  seenId: string | null
}

export interface TeamMemberSession {
  owner: string
  id: string
  title: string
  state: TeamSessionState
  /** 读进来时总会填；手写的数据（测试）可以不写，当 `null`。 */
  awaiting?: TeamAwaiting | null
  updatedAt: string
  summary: TeamSummaryText | null
}

export interface TeamMember {
  name: string
  label: string
  running: number
  waiting: number
  sessions: TeamMemberSession[]
}

export interface TeamView {
  id: string
  name: string
  since: string
  members: TeamMember[]
  /**
   * 已经加进组、本人还没接受邀请的人（只给组长，只有名字，#2591）。读进来时
   * 总会填；手写的数据（测试）可以不写，当没有。
   */
  pending?: TeamUser[]
}

export interface TeamSearchHit {
  owner: string
  ownerLabel: string
  id: string
  title: string
  seq: number | null
  snippet: string
}

// ─── 宽容地读 ───────────────────────────────────────────────────────────────

type Raw = Record<string, unknown>

function obj(raw: unknown): Raw {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Raw)
    : {}
}

function arr(raw: unknown): unknown[] {
  return Array.isArray(raw) ? raw : []
}

function str(raw: unknown): string {
  if (typeof raw === "string") return raw
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw)
  return ""
}

function strOrNull(raw: unknown): string | null {
  const s = str(raw)
  return s ? s : null
}

function num(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 0
}

function numOrNull(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null
}

function count(raw: unknown): number {
  return Math.max(0, Math.floor(num(raw)))
}

/** 只认三种状态；不认识的当「已结束」（不自己从别的字段推）。 */
function sessionState(raw: unknown): TeamSessionState {
  return raw === "running" || raw === "waiting" ? raw : "done"
}

/** 没有这个字段（老服务端）或不是对象时当没在等；只在 `waiting` 时才有意义。 */
function awaitingOf(
  state: TeamSessionState,
  raw: unknown
): TeamAwaiting | null {
  if (state !== "waiting") return null
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const r = raw as Raw
  const reason =
    r.reason === "permission" || r.reason === "question" || r.reason === "plan"
      ? r.reason
      : null
  return { reason, title: strOrNull(r.title) }
}

/** 会话状态的文案 key：做完等人看的写「待查看」，真在等的写在等什么。 */
export type TeamStateLabelKey =
  | "stateRunning"
  | "stateDone"
  | "stateReview"
  | "stateWaiting"
  | "stateAwaitingPermission"
  | "stateAwaitingQuestion"
  | "stateAwaitingPlan"

export function teamStateLabelKey(
  state: TeamSessionState,
  awaiting: TeamAwaiting | null | undefined
): TeamStateLabelKey {
  if (state === "running") return "stateRunning"
  if (state === "done") return "stateDone"
  if (!awaiting) return "stateReview"
  switch (awaiting.reason) {
    case "permission":
      return "stateAwaitingPermission"
    case "question":
      return "stateAwaitingQuestion"
    case "plan":
      return "stateAwaitingPlan"
    default:
      return "stateWaiting"
  }
}

function stateAndAwaiting(r: Raw): {
  state: TeamSessionState
  /** 读进来时总会填；手写的数据（测试）可以不写，当 `null`。 */
  awaiting?: TeamAwaiting | null
} {
  const state = sessionState(r.state)
  return { state, awaiting: awaitingOf(state, r.awaiting) }
}

function user(raw: unknown): TeamUser | null {
  const r = obj(raw)
  const name = str(r.name)
  if (!name) return null
  return { name, label: str(r.label) || name }
}

function group(raw: unknown): TeamGroupRef | null {
  const r = obj(raw)
  const id = str(r.id)
  if (!id) return null
  return { id, name: str(r.name) || id }
}

function summaryText(raw: unknown): TeamSummaryText | null {
  const text = str(obj(raw).text)
  return text ? { text } : null
}

function compact<T>(items: (T | null)[]): T[] {
  return items.filter((item): item is T => item !== null)
}

/** `signedOut` 是独立的一种结果：登录过期，要停掉轮询。 */
export function isSignedOut(raw: unknown): boolean {
  return obj(raw).signedOut === true
}

export function normalizeTeamStatus(raw: unknown): CoworkTeamStatus {
  const r = obj(raw)
  return {
    applicable: r.applicable === true,
    enabled: r.enabled === true,
    me: user(r.me) ?? { name: "", label: "" },
    leaderOf: compact(arr(r.leaderOf).map(group)),
    portalUrl: strOrNull(r.portalUrl),
    admin: r.admin === true,
  }
}

/** 团队功能可用：applicable、enabled 都为真，并且知道「我」是谁。 */
export function isTeamStatusUsable(raw: unknown): boolean {
  return teamStatusFailure(raw) === null
}

/** `status` 的结果为什么不可用；可用时是 null。 */
export function teamStatusFailure(raw: unknown): TeamProbeFailure | null {
  if (isSignedOut(raw)) return { reason: "signed_out" }
  const status = normalizeTeamStatus(raw)
  if (!status.applicable) return { reason: "not_applicable" }
  if (!status.enabled) return { reason: "disabled" }
  if (status.me.name === "") return { reason: "no_user" }
  return null
}

export function normalizeTeamSummary(raw: unknown): CoworkTeamSummary {
  const r = obj(raw)
  const unread = obj(r.commentUnread)
  const sessions = compact(
    arr(unread.sessions).map((item): TeamCommentUnreadSession | null => {
      const s = obj(item)
      const id = str(s.id)
      if (!id) return null
      const owner = str(s.owner)
      const out: TeamCommentUnreadSession = {
        owner,
        ownerLabel: str(s.ownerLabel) || owner,
        id,
        title: str(s.title),
        mine: s.mine === true,
        count: count(s.count),
      }
      const lastId = numOrNull(s.lastId)
      if (lastId !== null && lastId > 0 && Number.isSafeInteger(lastId))
        out.lastId = lastId
      const author = str(s.lastAuthorLabel)
      if (author) out.lastAuthorLabel = author
      const excerpt = str(s.excerpt)
      if (excerpt) out.excerpt = excerpt
      return out
    })
  )
  return {
    sharedNew: count(r.sharedNew),
    commentUnread: { total: count(unread.total), sessions },
    groupNotices: compact(
      arr(r.groupNotices).map((item): TeamGroupNotice | null => {
        const n = obj(item)
        const id = str(n.id)
        if (!id) return null
        return {
          id,
          groupName: str(n.groupName),
          leaders: arr(n.leaders).map(str).filter(Boolean),
        }
      })
    ),
    groupInvites: compact(
      arr(r.groupInvites).map((item): TeamGroupInvite | null => {
        const n = obj(item)
        const id = str(n.id)
        if (!id) return null
        return {
          id,
          groupName: str(n.groupName) || str(n.name),
          // 组长写成名字的文字；给的是 { name, label } 也认
          leaders: arr(n.leaders)
            .map((l) => (typeof l === "string" ? l : (user(l)?.label ?? "")))
            .filter(Boolean),
        }
      })
    ),
  }
}

export function normalizeTeamTargets(raw: unknown): TeamTargets {
  const r = obj(raw)
  return {
    users: compact(arr(r.users).map(user)),
    groups: compact(arr(r.groups).map(group)),
  }
}

export function normalizeTeamShares(raw: unknown): TeamShares {
  const r = obj(raw)
  return {
    id: str(r.id),
    shares: compact(
      arr(r.shares).map((item): TeamShare | null => {
        const s = obj(item)
        const note = str(s.note)
        const createdAt = str(s.createdAt)
        if (s.type === "user") {
          const name = str(s.name)
          if (!name) return null
          return {
            type: "user",
            name,
            label: str(s.label) || name,
            note,
            createdAt,
          }
        }
        if (s.type === "group") {
          const id = str(s.id)
          if (!id) return null
          return { type: "group", id, name: str(s.name) || id, note, createdAt }
        }
        return null
      })
    ),
  }
}

function sharedVia(raw: unknown): TeamSharedVia | null {
  const v = obj(raw)
  const type = str(v.type)
  if (!type) return null
  const via: TeamSharedVia = { type }
  const id = str(v.id)
  const name = str(v.name)
  if (id) via.id = id
  if (name) via.name = name
  return via
}

export function normalizeTeamShared(raw: unknown): TeamSharedItem[] {
  return compact(
    arr(raw).map((item): TeamSharedItem | null => {
      const s = obj(item)
      const owner = str(s.owner)
      const id = str(s.id)
      if (!owner || !id) return null
      return {
        owner,
        ownerLabel: str(s.ownerLabel) || owner,
        id,
        title: str(s.title),
        ...stateAndAwaiting(s),
        updatedAt: str(s.updatedAt),
        note: str(s.note),
        sharedAt: str(s.sharedAt),
        isNew: s.isNew === true,
        summary: summaryText(s.summary),
        via: compact(arr(s.via).map(sharedVia)),
      }
    })
  )
}

export function normalizeTeamSeen(raw: unknown): TeamSeen {
  const r = obj(raw)
  return { owner: str(r.owner), id: str(r.id), seenAt: str(r.seenAt) }
}

function entryKind(raw: unknown): TeamEntryKind | null {
  return raw === "user" ||
    raw === "assistant" ||
    raw === "thought" ||
    raw === "tool"
    ? raw
    : null
}

export function normalizeTeamEntries(raw: unknown): TeamEntriesPage {
  const r = obj(raw)
  const a = obj(r.agent)
  const owner = str(a.owner)
  return {
    agent: {
      owner,
      ownerLabel: str(a.ownerLabel) || owner,
      id: str(a.id),
      title: str(a.title),
      ...stateAndAwaiting(a),
      updatedAt: str(a.updatedAt),
    },
    entries: compact(
      arr(r.entries).map((item): TeamEntry | null => {
        const e = obj(item)
        const seq = numOrNull(e.seq)
        const kind = entryKind(e.kind)
        if (seq === null || kind === null) return null
        return { seq, kind, text: str(e.text), ts: str(e.ts) }
      })
    ),
    total: count(r.total),
    reason: strOrNull(r.reason),
  }
}

export function normalizeTeamComment(raw: unknown): TeamComment | null {
  const c = obj(raw)
  const id = str(c.id)
  if (!id) return null
  const author = str(c.author)
  return {
    id,
    seq: numOrNull(c.seq),
    parentId: strOrNull(c.parentId),
    author,
    authorLabel: str(c.authorLabel) || author,
    former: c.former === true,
    body: str(c.body),
    createdAt: str(c.createdAt),
    mine: c.mine === true,
    canDelete: c.canDelete === true,
    anchor: strOrNull(c.anchor),
    forwardedAt: strOrNull(c.forwardedAt),
  }
}

export function normalizeTeamComments(raw: unknown): TeamCommentsPage {
  const r = obj(raw)
  return {
    isOwner: r.isOwner === true,
    ids: arr(r.ids).map(str).filter(Boolean),
    comments: compact(arr(r.comments).map(normalizeTeamComment)),
  }
}

export function normalizeTeamView(raw: unknown): TeamView {
  const r = obj(raw)
  return {
    id: str(r.id),
    name: str(r.name),
    since: str(r.since),
    members: compact(
      arr(r.members).map((item): TeamMember | null => {
        const m = user(item)
        if (!m) return null
        const raw = obj(item)
        return {
          ...m,
          running: count(raw.running),
          waiting: count(raw.waiting),
          sessions: compact(
            arr(raw.sessions).map((s): TeamMemberSession | null => {
              const x = obj(s)
              const id = str(x.id)
              if (!id) return null
              return {
                owner: str(x.owner) || m.name,
                id,
                title: str(x.title),
                ...stateAndAwaiting(x),
                updatedAt: str(x.updatedAt),
                summary: summaryText(x.summary),
              }
            })
          ),
        }
      })
    ),
    pending: compact(arr(r.pending).map(user)),
  }
}

export function normalizeTeamSearch(raw: unknown): TeamSearchHit[] {
  return compact(
    arr(raw).map((item): TeamSearchHit | null => {
      const h = obj(item)
      const owner = str(h.owner)
      const id = str(h.id)
      if (!owner || !id) return null
      return {
        owner,
        ownerLabel: str(h.ownerLabel) || owner,
        id,
        title: str(h.title),
        seq: numOrNull(h.seq),
        snippet: str(h.snippet),
      }
    })
  )
}

// ─── 错误 ───────────────────────────────────────────────────────────────────

/**
 * `cowork_team` 失败。`code` 是服务端的错误码（`not_found`、`forbidden`、
 * `sharing_disabled`、`invalid`、`rate_limited`；codeg-server 没有这条命令时
 * 是 `not_implemented`），`message` 是能直接给人看的原文。
 */
export class CoworkTeamError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = "CoworkTeamError"
    this.code = code
  }
}

function errorFields(raw: unknown): { code: string; message: string } | null {
  const r = obj(raw)
  const nested = obj(r.error)
  const code = str(nested.code) || str(r.code)
  const message = str(nested.message) || str(r.message)
  if (!code && !message) return null
  return { code, message }
}

/**
 * 各条通道报错的样子不一样，统一成 `CoworkTeamError`：
 * - 浏览器：非 2xx 的响应体原样抛出，CoTeam 是 `{ error: { code, message } }`，
 *   codeg-server 是 `{ code, message }`；
 * - 桌面版远程窗口：Rust 把 CoTeam 的 message 放进 `detail`、code 放进
 *   `i18n_params.remote_code`（`remote_proxy.rs` 的 `REMOTE_ERROR_CODE_PARAM`，
 *   两边要一起改）；旧版本把整段响应体原文放进 `detail`，也认；
 * - 其余（网络断了、超时、本机没有这条命令）：一个 Error 或一段字符串。
 */
export function toCoworkTeamError(err: unknown): CoworkTeamError {
  if (err instanceof CoworkTeamError) return err
  const r = obj(err)
  const detail = typeof r.detail === "string" ? r.detail : ""
  const remoteCode = str(obj(r.i18n_params).remote_code)
  if (remoteCode) return new CoworkTeamError(remoteCode, detail || remoteCode)
  if (detail) {
    try {
      const fromDetail = errorFields(JSON.parse(detail))
      if (fromDetail?.code)
        return new CoworkTeamError(fromDetail.code, fromDetail.message)
    } catch {
      // detail 不是 JSON：照常往下读。
    }
  }
  const fields = errorFields(err)
  if (fields)
    return new CoworkTeamError(
      fields.code || "unknown",
      fields.message || detail || fields.code
    )
  if (err instanceof Error) return new CoworkTeamError("unknown", err.message)
  return new CoworkTeamError("unknown", typeof err === "string" ? err : "")
}

/** 别的命令收到 `{ signedOut: true }` 时抛的错误码。 */
/**
 * 留言和分享说明的字数上限（#1466）：要和控制面 control/src/core/service/
 * comments.ts 的 COMMENT_MAX、sharing.ts 的 SHARE_NOTE_MAX 保持一致。
 */
export const COMMENT_MAX_CHARS = 2000
export const SHARE_NOTE_MAX_CHARS = 200

/**
 * 按控制面的算法数字数：去掉前后空白后按字符（`[...s].length`）算，表情这类
 * 占两个 UTF-16 单元的也只算一个字。
 */
export function teamTextLength(text: string): number {
  return [...text.trim()].length
}

export const TEAM_SIGNED_OUT_CODE = "signed_out"

/** `status`、`summary` 由探测和轮询自己看 signedOut，原样返回。 */
const RAW_OPS = new Set(["status", "summary"])

/**
 * 调一次 `cowork_team`；失败一律抛 `CoworkTeamError`。
 * 任何命令回 `{ signedOut: true }`，都马上收起入口（轮询器看到后停掉
 * `summary`，10 分钟后才再探）；除 `status`、`summary` 外再抛
 * `signed_out`，免得调用方把它当成正常结果。
 */
export async function callCoworkTeam(
  op: string,
  args: Record<string, unknown> = {}
): Promise<unknown> {
  let raw: unknown
  try {
    raw = await getTransport().call<unknown>(COWORK_TEAM_COMMAND, {
      ...args,
      op,
    })
  } catch (err) {
    throw toCoworkTeamError(err)
  }
  if (isSignedOut(raw)) {
    useCoworkTeamStore.getState().markUnavailable()
    // 登录过期了：账户菜单不能接着显示上一次的名字（#2461）。
    useCoworkTeamStore.getState().setIdentity(null)
    if (!RAW_OPS.has(op)) throw new CoworkTeamError(TEAM_SIGNED_OUT_CODE, "")
  }
  return raw
}

// ─── 发请求时的编号 ─────────────────────────────────────────────────────────

/**
 * 组、留言、回复的上一条、进组提示的编号：界面里存成文字，按契约发成 JSON
 * 数字（服务端要 `typeof === "number"`）。只认正的十进制整数、在安全整数
 * 以内；别的一律不发请求，抛 `invalid`。会话号 `id` 照旧发文字，不走这里。
 */
export function teamNumericId(raw: string): number {
  const n = /^[1-9][0-9]*$/.test(raw) ? Number(raw) : NaN
  if (!Number.isSafeInteger(n)) throw new CoworkTeamError("invalid", "")
  return n
}

/**
 * 这一页留言里最大的 id（回复也算），标已读时告诉服务器「显示到这里」。
 * 不是数字的 id 不算；一条都没有给 0（什么都没看到）。
 */
export function teamMaxCommentId(comments: readonly { id: string }[]): number {
  let max = 0
  for (const c of comments) {
    const n = /^[1-9][0-9]*$/.test(c.id) ? Number(c.id) : NaN
    if (Number.isSafeInteger(n) && n > max) max = n
  }
  return max
}

/** 分享对象里组的 `id` 换成数字，个人对象原样。 */
function wireShareTarget(target: TeamShareTarget): Record<string, unknown> {
  return target.type === "group"
    ? { type: "group", id: teamNumericId(target.id) }
    : target
}

// ─── 各个 op ────────────────────────────────────────────────────────────────

/** `status` 的原始结果（可能是 `{ signedOut: true }`）。 */
export function teamStatusRaw(): Promise<unknown> {
  return callCoworkTeam("status")
}

/** `summary` 的原始结果（可能是 `{ signedOut: true }`）。 */
export function teamSummaryRaw(): Promise<unknown> {
  return callCoworkTeam("summary")
}

export async function teamTargets(): Promise<TeamTargets> {
  return normalizeTeamTargets(await callCoworkTeam("targets"))
}

export async function teamShares(id: string): Promise<TeamShares> {
  return normalizeTeamShares(await callCoworkTeam("shares", { id }))
}

export async function teamShare(
  id: string,
  targets: TeamShareTarget[],
  note?: string
): Promise<TeamShares> {
  const args: Record<string, unknown> = {
    id,
    targets: targets.map(wireShareTarget),
  }
  if (note) args.note = note
  return normalizeTeamShares(await callCoworkTeam("share", args))
}

/** 不给 `target` = 全部取消。 */
export async function teamUnshare(
  id: string,
  target?: TeamShareTarget
): Promise<TeamShares> {
  const args: Record<string, unknown> = { id }
  if (target) args.target = wireShareTarget(target)
  return normalizeTeamShares(await callCoworkTeam("unshare", args))
}

export async function teamShared(): Promise<TeamSharedItem[]> {
  return normalizeTeamShared(await callCoworkTeam("shared"))
}

export async function teamSharedSeen(
  owner: string,
  id: string
): Promise<TeamSeen> {
  return normalizeTeamSeen(await callCoworkTeam("shared_seen", { owner, id }))
}

/** 第一次 `after` 给 -1，之后给上次最后一条的 `seq`。 */
export async function teamEntries(
  owner: string,
  id: string,
  after: number
): Promise<TeamEntriesPage> {
  return normalizeTeamEntries(
    await callCoworkTeam("entries", { owner, id, after })
  )
}

/** 第一次 `after` 给 0。 */
export async function teamComments(
  owner: string,
  id: string,
  after: number
): Promise<TeamCommentsPage> {
  return normalizeTeamComments(
    await callCoworkTeam("comments", { owner, id, after })
  )
}

export async function teamCommentAdd(
  owner: string,
  id: string,
  body: string,
  options: { seq?: number; replyTo?: string; seenUpTo?: number } = {}
): Promise<TeamComment> {
  const args: Record<string, unknown> = { owner, id, body }
  if (options.seq !== undefined) args.seq = options.seq
  if (options.replyTo !== undefined)
    args.replyTo = teamNumericId(options.replyTo)
  // 发之前页面上显示到的最大留言 id：服务器只把它之前的算看过（#2986）。
  if (options.seenUpTo !== undefined) args.seenUpTo = options.seenUpTo
  const comment = normalizeTeamComment(
    await callCoworkTeam("comment_add", args)
  )
  if (!comment) throw new CoworkTeamError("invalid", "")
  return comment
}

export async function teamCommentDelete(
  owner: string,
  id: string,
  commentId: string
): Promise<TeamCommentDeleted> {
  const r = obj(
    await callCoworkTeam("comment_delete", {
      owner,
      id,
      commentId: teamNumericId(commentId),
    })
  )
  return { id: str(r.id) || commentId, replies: count(r.replies) }
}

/**
 * 标已读。`upTo`：页面上显示到的最大留言 id，给了服务器只标到它（拉到以后
 * 别人刚写的还算新的，#2986）；老控制面不认这个字段，照旧标到最新一条。
 */
export async function teamCommentsSeen(
  owner: string,
  id: string,
  upTo?: number
): Promise<TeamCommentsSeen> {
  const args: Record<string, unknown> = { owner, id }
  if (upTo !== undefined) args.upTo = upTo
  const r = obj(await callCoworkTeam("comments_seen", args))
  return { owner: str(r.owner), id: str(r.id), seenId: strOrNull(r.seenId) }
}

export async function teamCommentForwarded(
  id: string,
  commentId: string
): Promise<void> {
  await callCoworkTeam("comment_forwarded", {
    id,
    commentId: teamNumericId(commentId),
  })
}

/** `since` 不给 = 服务器当地今天零点。 */
export async function teamView(
  groupId: string,
  since?: string
): Promise<TeamView> {
  const args: Record<string, unknown> = { group: teamNumericId(groupId) }
  if (since) args.since = since
  return normalizeTeamView(await callCoworkTeam("team", args))
}

export async function teamSearch(
  q: string,
  scope: { group?: string; shared?: boolean } = {}
): Promise<TeamSearchHit[]> {
  const args: Record<string, unknown> = { q }
  if (scope.group !== undefined) args.group = teamNumericId(scope.group)
  if (scope.shared) args.shared = true
  return normalizeTeamSearch(await callCoworkTeam("search", args))
}

export async function teamGroupNoticeDismiss(noticeId: string): Promise<void> {
  await callCoworkTeam("group_notice_dismiss", {
    noticeId: teamNumericId(noticeId),
  })
}

/** 收件箱「全部标已读」一次要标的东西（#2986 第 6 行）。进组邀请不在里面。 */
export interface TeamInboxSeenRequest {
  /** `upTo`：卡片上最新那条的 id，服务器只标到它；老控制面没给时不带。 */
  comments: { owner: string; id: string; upTo?: number }[]
  shares: { owner: string; id: string }[]
  /** 进组提示的编号（界面里是文字，发成数字）。 */
  notices: string[]
}

export interface TeamInboxSeen {
  skipped: number
  /** 标完以后服务器的 summary；没回（或格式不对）时是 null。 */
  summary: CoworkTeamSummary | null
}

/**
 * 收件箱「全部标已读」一次做完（`inbox_seen`）：留言、分享、进组提示放在一个
 * 请求里，服务器回标完以后的 summary。老控制面没有这个操作，回 400「不认识的
 * 操作」，用 `isUnknownTeamOpError` 认出来以后调用方退回一条一条标。
 */
export async function teamInboxSeen(
  req: TeamInboxSeenRequest
): Promise<TeamInboxSeen> {
  const comments = req.comments.map((c) => {
    const x: Record<string, unknown> = { owner: c.owner, id: c.id }
    if (c.upTo !== undefined) x.upTo = c.upTo
    return x
  })
  const shares = req.shares.map((x) => ({ owner: x.owner, id: x.id }))
  const notices = req.notices.map(teamNumericId)
  const r = obj(
    await callCoworkTeam("inbox_seen", { comments, shares, notices })
  )
  const summary =
    r.summary && typeof r.summary === "object" && !Array.isArray(r.summary)
      ? normalizeTeamSummary(r.summary)
      : null
  return { skipped: count(r.skipped), summary }
}

/**
 * 控制面不认识这个操作（老版本，回 400 `invalid`「不认识的操作：…」，
 * control/src/core/service/team.ts 的 workspaceTeam）。
 */
export function isUnknownTeamOpError(err: unknown): boolean {
  if (!(err instanceof CoworkTeamError)) return false
  return err.code === "invalid" && err.message.startsWith("不认识的操作")
}

/**
 * 接受 / 拒绝进组邀请（#2591）。组的编号 `group` 和 `id` 两个名字都给：
 * 本仓库这时拉到的控制面还没有这两个操作，两种写法都认得。
 */
function inviteArgs(groupId: string): Record<string, unknown> {
  const id = teamNumericId(groupId)
  return { group: id, id }
}

export async function teamGroupInviteAccept(groupId: string): Promise<void> {
  await callCoworkTeam("group_invite_accept", inviteArgs(groupId))
}

export async function teamGroupInviteDecline(groupId: string): Promise<void> {
  await callCoworkTeam("group_invite_decline", inviteArgs(groupId))
}

/** 工作界面会话的数字 id 转成契约里的 `id`（十进制字符串）；草稿等没有数字号的给 null。 */
export function teamSessionId(conversationId: unknown): string | null {
  return typeof conversationId === "number" &&
    Number.isSafeInteger(conversationId) &&
    conversationId > 0
    ? String(conversationId)
    : null
}

// ─── 探测和轮询 ─────────────────────────────────────────────────────────────

// 上一次探测的结果（`ok` 或不可用原因加错误码）：同一种原因只在变化时记
// 一次，不可用期间每 10 分钟的再探测不重复刷日志。
let lastProbeOutcome: string | null = null

/**
 * 记下这次探测的结果（#2172）：和上一次一样就不记；不可用时控制台和遥测
 * 各记一条，只带原因和错误码，不带服务端原文和请求内容。
 */
function noteProbeOutcome(failure: TeamProbeFailure | null): void {
  const outcome = failure
    ? failure.reason === "call_failed"
      ? `${failure.reason}:${failure.code}`
      : failure.reason
    : "ok"
  if (outcome === lastProbeOutcome) return
  lastProbeOutcome = outcome
  if (!failure) return
  console.warn(`[cowork-team] team features unavailable: ${outcome}`)
  reportError(new Error(`cowork_team status unavailable: ${outcome}`), {
    ...failure,
  })
}

/**
 * `status` 的结果里当前是谁（#2461）：signedOut、没回 `me.name` 时是 null；
 * applicable、enabled 为假（个人模式、开关关着）照样有。
 */
export function teamStatusIdentity(raw: unknown): CoworkTeamIdentity | null {
  if (isSignedOut(raw)) return null
  const status = normalizeTeamStatus(raw)
  if (status.me.name === "") return null
  return { name: status.me.name, label: status.me.label, admin: status.admin }
}

// 正在路上的那次探测：轮询器和账户菜单、设置页挂载时同时要探，合成一次请求。
let probeInFlight: Promise<boolean> | null = null

/** 探一次 `status`，结果写进 store。返回现在可不可用。永不 reject。 */
export function probeCoworkTeam(): Promise<boolean> {
  if (!probeInFlight) {
    probeInFlight = probeCoworkTeamOnce().finally(() => {
      probeInFlight = null
    })
  }
  return probeInFlight
}

async function probeCoworkTeamOnce(): Promise<boolean> {
  const store = useCoworkTeamStore.getState()
  let raw: unknown
  try {
    raw = await teamStatusRaw()
  } catch (err) {
    const failure: TeamProbeFailure = {
      reason: "call_failed",
      code: toCoworkTeamError(err).code || "unknown",
    }
    noteProbeOutcome(failure)
    store.markUnavailable(failure)
    store.setIdentity(null)
    return false
  }
  const failure = teamStatusFailure(raw)
  noteProbeOutcome(failure)
  // 团队功能不可用（个人模式等）时也记下是谁，账户菜单要显示。
  store.setIdentity(teamStatusIdentity(raw))
  if (failure) {
    store.markUnavailable(failure)
    return false
  }
  store.setStatus(normalizeTeamStatus(raw))
  return true
}

/** `summary` 失败时，这几种说明这台服务器现在不提供团队功能。 */
const UNAVAILABLE_CODES = new Set(["sharing_disabled", "not_implemented"])

/**
 * 调一次 `summary`，结果写进 store。返回还能不能接着轮询：
 * signedOut、总开关关了、命令没了 → false（store 收起入口）；
 * 别的失败（网络、限流）保留旧数据，下次照常再试。永不 reject。
 */
export async function refreshCoworkTeamSummary(): Promise<boolean> {
  const store = useCoworkTeamStore.getState()
  if (!store.available) return false
  let raw: unknown
  try {
    raw = await teamSummaryRaw()
  } catch (err) {
    if (UNAVAILABLE_CODES.has(toCoworkTeamError(err).code)) {
      store.markUnavailable()
      return false
    }
    return true
  }
  if (isSignedOut(raw)) {
    store.markUnavailable()
    return false
  }
  // 请求途中别的命令发现登录过期、收起了入口：也停下。
  if (!useCoworkTeamStore.getState().available) return false
  useCoworkTeamStore.getState().setSummary(normalizeTeamSummary(raw))
  return true
}

function pageVisible(): boolean {
  return (
    typeof document === "undefined" || document.visibilityState !== "hidden"
  )
}

/**
 * 上次探测失败是不是暂时的（#3026）：调用本身失败且不是服务器没有这条命令
 * （not_implemented）。signedOut、个人模式、开关关着都不算。
 */
function transientProbeFailure(): boolean {
  const failure = useCoworkTeamStore.getState().probeFailure
  return failure?.reason === "call_failed" && failure.code !== "not_implemented"
}

let pollers = 0
let stopPoller: (() => void) | null = null

function runPoller(): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  // 可用时下一次 `summary` 该在什么时候；页面不可见时到点也不调，等回到前台。
  let summaryDueAt = 0
  // 可用期间也每 10 分钟重新探一次 `status`（组长身份、开关、登录可能变了）。
  let probeDueAt = 0
  // 上次发 `summary` 的时间，切回窗口补拉时按它防抖。
  let summaryAt = 0
  let busy = false
  // 上次开始探测的时间、连着暂时失败了几次（退避用）。
  let probeAt = 0
  let transientFailures = 0

  const clear = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  const after = (ms: number, fn: () => void) => {
    clear()
    if (!stopped) timer = setTimeout(fn, ms)
  }

  const probe = async () => {
    timer = undefined
    if (stopped) return
    busy = true
    probeAt = Date.now()
    const ok = await probeCoworkTeam()
    busy = false
    if (stopped) return
    if (ok) {
      transientFailures = 0
      probeDueAt = Date.now() + TEAM_PROBE_MS
      summaryDueAt = 0
      void summaryTick()
    } else if (transientProbeFailure()) {
      const wait = Math.min(
        TEAM_PROBE_MS,
        TEAM_PROBE_RETRY_MS * 2 ** Math.min(transientFailures, 10)
      )
      transientFailures += 1
      after(wait, () => void probe())
    } else {
      transientFailures = 0
      after(TEAM_PROBE_MS, () => void probe())
    }
  }

  const summaryTick = async () => {
    timer = undefined
    if (stopped) return
    // summary 和重新探测谁先到点就先醒：探测按自己的 10 分钟走，不跟着
    // summary 请求的耗时往后推。
    const wait = Math.min(summaryDueAt, probeDueAt) - Date.now()
    if (wait > 0) return after(wait, () => void summaryTick())
    // 不可见：不调，也不排下一次；回到前台时由 onVisible 接上。
    if (!pageVisible()) return
    // 别处收起了入口（别的命令收到 signedOut）：不拉 summary，10 分钟后再探。
    if (!useCoworkTeamStore.getState().available)
      return after(TEAM_PROBE_MS, () => void probe())
    // 到了重新探测的时候：先探 `status`，可用的话 probe 会接着拉 summary。
    if (Date.now() >= probeDueAt) return void probe()
    busy = true
    summaryAt = Date.now()
    const keep = await refreshCoworkTeamSummary()
    busy = false
    if (stopped) return
    if (!keep) return after(TEAM_PROBE_MS, () => void probe())
    summaryDueAt = Date.now() + TEAM_SUMMARY_MS
    const next = Math.min(TEAM_SUMMARY_MS, probeDueAt - Date.now())
    after(Math.max(0, next), () => void summaryTick())
  }

  // 切回这个标签页或窗口：没到点也马上补拉一次（别人删了留言不会通知过来，
  // 数字要靠再问服务器才对，#2095）；离上次拉不到 5 秒的不补。
  const onVisible = () => {
    if (stopped || busy || !pageVisible()) return
    if (!useCoworkTeamStore.getState().available) return retryProbeNow()
    const now = Date.now()
    if (
      timer !== undefined &&
      Math.min(summaryDueAt, probeDueAt) > now &&
      now - summaryAt < TEAM_SUMMARY_REFOCUS_MS
    )
      return
    // 原来排着的定时器（可能已经到点还没跑）先取消，免得补取之后它再拉一次。
    clear()
    summaryDueAt = 0
    void summaryTick()
  }

  // 上次探测是暂时失败（网络断了等）时，网络恢复、切回窗口就马上再探，
  // 不等退避的定时器（#3026）；离上次探测不到 5 秒的不探。
  const retryProbeNow = () => {
    if (stopped || busy || !pageVisible()) return
    if (useCoworkTeamStore.getState().available) return
    if (!transientProbeFailure()) return
    if (Date.now() - probeAt < TEAM_PROBE_REFOCUS_MS) return
    clear()
    void probe()
  }
  const onOnline = () => retryProbeNow()

  // 别的命令收到 signedOut 会收起入口：立刻取消排着的 summary，10 分钟后
  // 才再探。自己的 probe、summary 在途中时由它们回来后自己排下一次。
  const unsubscribe = useCoworkTeamStore.subscribe((state, prev) => {
    if (stopped || busy || state.available || !prev.available) return
    after(TEAM_PROBE_MS, () => void probe())
  })

  if (typeof document !== "undefined")
    document.addEventListener("visibilitychange", onVisible)
  if (typeof window !== "undefined") {
    window.addEventListener("focus", onVisible)
    window.addEventListener("online", onOnline)
  }
  void probe()

  return () => {
    stopped = true
    clear()
    unsubscribe()
    if (typeof document !== "undefined")
      document.removeEventListener("visibilitychange", onVisible)
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", onVisible)
      window.removeEventListener("online", onOnline)
    }
  }
}

/**
 * 开始探测和轮询；几处同时要只跑一份。返回的函数退订，最后一个退订时停下。
 */
export function startCoworkTeamPolling(): () => void {
  pollers += 1
  if (pollers === 1) stopPoller = runPoller()
  let released = false
  return () => {
    if (released) return
    released = true
    pollers -= 1
    if (pollers === 0) {
      stopPoller?.()
      stopPoller = null
    }
  }
}

/** 组件挂着期间探测并轮询团队功能（`enabled` 为假时什么都不发）。 */
export function useCoworkTeamPolling(enabled = true): void {
  useEffect(() => {
    if (!enabled) return
    return startCoworkTeamPolling()
  }, [enabled])
}

/** 测试用：停掉轮询，清空 store。 */
export function resetCoworkTeamForTests(): void {
  stopPoller?.()
  stopPoller = null
  pollers = 0
  lastProbeOutcome = null
  probeInFlight = null
  useCoworkTeamStore.getState().reset()
}
