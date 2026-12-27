// 设置 → 智能体 → 模型和账户：在页面里登录、换账户、退出 ccr（设置收拢第 4 步）。
//
// 后端是 src-tauri/src/acp/ccr_login.rs：它起 `ccr auth login`，把授权链接给这里，
// 这里把用户贴的授权码交回去。令牌不经过这里；后端回的账户只有邮箱、组织、套餐。
//
// 后端回来的东西照不可信数据读：字段不对就当没有，链接只认 https，文字去掉控制字符、
// 限长。老后端没有这组接口时 `ccrAccountStatus()` 回 null，页面不画登录按钮。
import { getTransport } from "@/lib/transport"
import { callCoworkTeam } from "@/lib/cowork/team"

export type CcrLoginErrorKind =
  | "disabled"
  | "not_installed"
  | "relay_unknown"
  | "no_link"
  | "bad_host"
  | "busy"
  | "expired"
  | "not_pending"
  | "bad_code"
  | "rejected"
  | "rate_limited"
  | "cancelled"
  | "unreachable"
  | "failed"
  | "sessions_busy"
  | "sessions_idle"

const ERROR_KINDS = new Set<string>([
  "disabled",
  "not_installed",
  "relay_unknown",
  "no_link",
  "bad_host",
  "busy",
  "expired",
  "not_pending",
  "bad_code",
  "rejected",
  "rate_limited",
  "cancelled",
  "unreachable",
  "failed",
  "sessions_busy",
  "sessions_idle",
])

export interface CcrAccount {
  installed: boolean
  loggedIn: boolean
  /** `ccr auth status` 读出来了；登录成功但读不出时是 false */
  accountKnown: boolean
  email: string | null
  orgName: string | null
  subscriptionType: string | null
  /** 有一个登录在进行（正在起、等授权码、正在完成；别的窗口开的也算）：还剩多少秒 */
  pendingSecs: number | null
  /** 那一个的授权码已经交出去了，在等它做完：取消不了 */
  finishing: boolean
  /** 最近几次完成登录的结果，新的在后：完成的请求断了的页面拿自己的句柄来认 */
  recent: CcrAttempt[]
}

/** 一次完成登录的结果；`error` 是 null 就是成了 */
export interface CcrAttempt {
  handle: string
  error: CcrLoginErrorKind | null
}

/**
 * 一个 Claude 会话为什么挡着：正在回复、在等用户批准或回答、有后台任务在跑（会自己
 * 跑完）、开着不会自己结束的活（远程控制、目标、定时任务，ongoing）。后两种确认以后
 * 可以断开：在等自动续跑（resuming，断开后不会自己继续）、空闲的（idle）。
 */
export type CcrSessionState =
  | "replying"
  | "awaiting"
  | "background"
  | "ongoing"
  | "resuming"
  | "idle"

const SESSION_STATES = new Set<string>([
  "replying",
  "awaiting",
  "background",
  "ongoing",
  "resuming",
  "idle",
])

export interface CcrSession {
  conversationId: number | null
  title: string | null
  state: CcrSessionState
  /** 在哪个文件夹里（只有名字） */
  folder: string | null
  /** 什么时候开的（毫秒） */
  openedAt: number | null
  /** 点哪里能过去；没有对话记录的是 null */
  link: CcrSessionLink | null
}

export interface CcrSessionLink {
  folderId: number
  conversationId: number
  agentType: string
}

/** 用户看着名单确认过断开哪几种会话 */
export interface CcrConfirm {
  idle: boolean
  /** 在等自动续跑的：名单里有它时点的确认才算 */
  resuming: boolean
}

export interface CcrLoginReply {
  ok: boolean
  /** 没成的原因；后端回了不认识的分类也归到 failed */
  error: CcrLoginErrorKind | null
  handle: string | null
  authUrl: string | null
  expiresInSecs: number | null
  exitCode: number | null
  sessions: CcrSession[]
  account: CcrAccount | null
  /** 请求本身没到（超时、掉线）：后端做没做成不知道 */
  lost: boolean
}

/**
 * 等多久。默认的 60 秒不够：后端完成登录最长是等子进程 60 秒、收尾、再查账户，
 * 约 90 秒；退出登录约 70 秒。页面先超时的话，会把后端其实做成了的说成「没成功」。
 */
const FINISH_TIMEOUT_MS = 150_000
const SIGN_OUT_TIMEOUT_MS = 120_000

const FIELD_MAX = 200
const LINK_MAX = 2048
const HANDLE_MAX = 100
const SESSIONS_MAX = 50
/** 和后端留的一样多（ccr_login.rs 的 RECENT_MAX） */
const RECENT_MAX = 8
/** 毫秒时间的上限：再大 Date 就认不出了 */
const TIME_MAX = 8.64e15
/** 长度和字符和后端一样（ccr_login.rs 的 valid_code），不合格的不发；少了 # 那一半由后端说 */
const CODE_SHAPE = /^[A-Za-z0-9\-_.~#+/=%]{8,2048}$/

function record(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null
}

function text(raw: unknown, max = FIELD_MAX): string | null {
  if (typeof raw !== "string") return null
  let clean = ""
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0
    // 控制字符换成空格
    clean += code < 0x20 || (code >= 0x7f && code <= 0x9f) ? " " : ch
  }
  return clean.trim().slice(0, max) || null
}

function seconds(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0
    ? Math.min(Math.floor(raw), 3600)
    : null
}

/** 只认 https 的链接；别的一律不显示 */
function link(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > LINK_MAX) return null
  if (!/^[\x21-\x7e]+$/.test(raw)) return null
  try {
    const url = new URL(raw)
    return url.protocol === "https:" && !url.username && !url.password
      ? raw
      : null
  } catch {
    return null
  }
}

function errorKind(raw: unknown): CcrLoginErrorKind {
  return typeof raw === "string" && ERROR_KINDS.has(raw)
    ? (raw as CcrLoginErrorKind)
    : "failed"
}

function attempts(raw: unknown): CcrAttempt[] {
  if (!Array.isArray(raw)) return []
  return raw.slice(-RECENT_MAX).flatMap((item) => {
    const r = record(item)
    const handle = text(r?.handle, HANDLE_MAX)
    if (!r || !handle) return []
    // 只有明说了 null 才算成了
    return [{ handle, error: r.error === null ? null : errorKind(r.error) }]
  })
}

function sessionLink(raw: unknown): CcrSessionLink | null {
  const r = record(raw)
  const { folderId, conversationId, agentType } = r ?? {}
  return typeof folderId === "number" &&
    Number.isSafeInteger(folderId) &&
    typeof conversationId === "number" &&
    Number.isSafeInteger(conversationId) &&
    typeof agentType === "string" &&
    /^[a-z0-9_]{1,40}$/.test(agentType)
    ? { folderId, conversationId, agentType }
    : null
}

/** 工作台里打开那个会话的地址（`deep-link-bootstrap.tsx` 认的） */
export function ccrSessionPath(to: CcrSessionLink): string {
  return `/workspace?folderId=${to.folderId}&conversationId=${to.conversationId}&agent=${to.agentType}`
}

export function normalizeCcrAccount(raw: unknown): CcrAccount | null {
  const r = record(raw)
  if (!r || r.supported !== true) return null
  const loggedIn = r.loggedIn === true
  return {
    installed: r.installed === true,
    loggedIn,
    accountKnown: r.accountKnown === true,
    email: loggedIn ? text(r.email) : null,
    orgName: loggedIn ? text(r.orgName) : null,
    subscriptionType: loggedIn ? text(r.subscriptionType) : null,
    pendingSecs: seconds(r.pendingSecs),
    finishing: r.finishing === true,
    recent: attempts(r.recent),
  }
}

export function normalizeCcrLoginReply(
  raw: unknown,
  lost = false
): CcrLoginReply {
  const r = record(raw)
  const ok = r?.ok === true
  const sessions = Array.isArray(r?.sessions) ? r.sessions : []
  return {
    ok,
    error: ok ? null : errorKind(r?.error),
    handle: text(r?.handle, HANDLE_MAX),
    authUrl: ok ? link(r?.authUrl) : null,
    expiresInSecs: seconds(r?.expiresInSecs),
    exitCode:
      typeof r?.exitCode === "number" && Number.isInteger(r.exitCode)
        ? r.exitCode
        : null,
    sessions: sessions.slice(0, SESSIONS_MAX).map((item) => {
      const s = record(item)
      return {
        conversationId:
          typeof s?.conversationId === "number" ? s.conversationId : null,
        title: text(s?.title),
        // 不认识的状态当成正在回复：宁可不让换
        state:
          typeof s?.state === "string" && SESSION_STATES.has(s.state)
            ? (s.state as CcrSessionState)
            : "replying",
        folder: text(s?.folder),
        openedAt:
          typeof s?.openedAt === "number" &&
          s.openedAt > 0 &&
          s.openedAt <= TIME_MAX
            ? s.openedAt
            : null,
        link: sessionLink(s?.link),
      }
    }),
    account: normalizeCcrAccount(r?.account),
    lost,
  }
}

/** 像不像授权码：长度和字符。不合格的不发给后端。 */
export function isCcrCodeShape(code: string): boolean {
  return CODE_SHAPE.test(code.trim())
}

/** 现在登录的是哪个账户；后端没有这个功能（老版本、被关掉）回 null */
export async function ccrAccountStatus(): Promise<CcrAccount | null> {
  try {
    return normalizeCcrAccount(
      await getTransport().call<unknown>("ccr_account_status", {})
    )
  } catch {
    return null
  }
}

// 命令名在每个调用处写成字面量：接口约定的清单（scripts/api-contract.mjs）靠它认出调了哪些接口
async function reply(call: Promise<unknown>): Promise<CcrLoginReply> {
  try {
    return normalizeCcrLoginReply(await call)
  } catch {
    // 请求本身没到（超时、掉线、后端重启）。不带后端的报错原文
    return normalizeCcrLoginReply(null, true)
  }
}

/** 页面给自己开的那一次登录起的编号：随机，只用来认「这是我开的那一次」 */
export function newCcrAttemptId(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

const NOTHING_CONFIRMED: CcrConfirm = { idle: false, resuming: false }

/** 等自动续跑的那一样，只有确认过才带 */
function confirmed(confirm: CcrConfirm): Record<string, boolean> {
  return confirm.resuming
    ? { disconnectIdle: confirm.idle, disconnectResuming: true }
    : { disconnectIdle: confirm.idle }
}

/**
 * `confirm`：用户已经确认断开哪几种 Claude 会话。`attempt`：这一次的编号
 * （`newCcrAttemptId()`），页面在关、应答还没回来时凭它取消自己的这一次。
 */
export function ccrLoginStart(
  confirm = NOTHING_CONFIRMED,
  attempt?: string
): Promise<CcrLoginReply> {
  return reply(
    getTransport().call<unknown>(
      "ccr_login_start",
      attempt ? { ...confirmed(confirm), attempt } : confirmed(confirm)
    )
  )
}

/**
 * 授权码只放在请求体里。`confirm`：等授权码期间又开了可以断开的 Claude 会话，用户
 * 已经确认断开它们。
 */
export function ccrLoginFinish(
  handle: string,
  code: string,
  confirm = NOTHING_CONFIRMED
): Promise<CcrLoginReply> {
  return reply(
    getTransport().call<unknown>(
      "ccr_login_finish",
      { handle, code: code.trim(), ...confirmed(confirm) },
      { timeoutMs: FINISH_TIMEOUT_MS }
    )
  )
}

/**
 * 取消哪一次：`handle` 是等着授权码的那一次；`attempt` 是这个页面自己开的那一次
 * （还没给出链接的也行，别的窗口开的对不上、不会动）；`current` 是「现在这一次，不管
 * 谁开的」，只有用户明确点了「取消那一次」才这样发。后端要恰好一样，别的回 400。
 */
export type CcrCancelTarget =
  | { handle: string }
  | { attempt: string }
  | { current: true }

/**
 * `ok` 是后端说的「取消掉了没有」：授权码已经交出去的收不回来。带 keepalive，页面
 * 正在关也送得出去。
 */
export function ccrLoginCancel(
  target: CcrCancelTarget = { current: true }
): Promise<CcrLoginReply> {
  return reply(
    getTransport().call<unknown>("ccr_login_cancel", target, {
      keepalive: true,
    })
  )
}

export function ccrSignOut(
  confirm = NOTHING_CONFIRMED
): Promise<CcrLoginReply> {
  return reply(
    getTransport().call<unknown>("ccr_sign_out", confirmed(confirm), {
      timeoutMs: SIGN_OUT_TIMEOUT_MS,
    })
  )
}

/**
 * 往控制面的审计里记一条「某人在工作台登录 / 退出了 ccr」：只有事件名，人名和时间由
 * 控制面自己填，不带邮箱。记不上不影响登录（老控制面没有这个 op）。
 */
export function noteCcrLogin(event: "login" | "logout"): void {
  callCoworkTeam("ccr_login_note", { event }).catch(() => {
    // 没接控制面、老控制面：不记
  })
}
