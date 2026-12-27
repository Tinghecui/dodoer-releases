"use client"

// 设置 → 智能体 → 模型和账户 → Claude 的 ccr 那一块里：现在登录的是哪个账户，
// 在页面里登录、换账户、退出登录（设置收拢第 4 步，方案第 7 节）。
//
// 后端（src-tauri/src/acp/ccr_login.rs）起 `ccr auth login`、给出授权链接；用户在自己的
// 浏览器里登录中继，把授权码贴回这里。授权码只放在请求体里，交出去以后就从页面上清掉；
// 失败只显示固定的句子，不显示后端或子进程的原话。
//
// 后端没有这组接口（老版本、被关掉）时画 `fallback`（第 1 步的终端登录说明）。
//
// 页面随时可能不在了（切到别的设置页、关标签页），每一步都按这个来：
// - 开始的应答回来时这一块已经卸掉：立刻拿句柄取消，不留一个没人认领的登录；
// - 开始的应答还没回来页面就在关：凭这一次自己的编号取消（别的窗口开的对不上，不动）；
// - 等授权码时离开：取消（带 keepalive）。关标签页时这一条不保证送得到，后端 5 分钟
//   自己作废，所以页面上不说「关掉页面就取消」；
// - 授权码交出去以后离开：不取消（收不回来），后端自己把它做完。成功了照样记审计；
//   连页面都关了的，本机记着那一次（ccr-login-finishing.ts），下次打开时看到结果、
//   补记审计；
// - 完成的请求断了：问后端那一次成了没有，没问到结果之前不说成了也不说没成；
// - 页面从缓存里恢复（手机上切走再切回来）：离开时已经让后端取消了，回来把框收掉、
//   重新查一次状态。授权码已经交出去的那一次不动。
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { Loader2 } from "lucide-react"
import { useLocale } from "next-intl"

import { BrowserLink } from "@/components/ui/browser-link"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  ccrAccountStatus,
  ccrLoginCancel,
  ccrLoginFinish,
  ccrLoginStart,
  ccrSignOut,
  isCcrCodeShape,
  ccrSessionPath,
  newCcrAttemptId,
  noteCcrLogin,
  type CcrAccount,
  type CcrConfirm,
  type CcrLoginErrorKind,
  type CcrLoginReply,
  type CcrSession,
  type CcrSessionState,
} from "@/lib/cowork/ccr-login"
import {
  claimFinishing,
  forgetFinishing,
  recallFinishing,
  rememberFinishing,
  type FinishingMark,
} from "@/lib/cowork/ccr-login-finishing"
import { useCoworkText } from "@/lib/cowork/i18n"
import { useCoworkIdentity } from "@/lib/cowork/identity"
import { navigateInPage } from "@/lib/in-page-navigation"
import { focusConversation } from "@/lib/pet/api"
import { isDesktop, isIosShell, isRemoteDesktopMode } from "@/lib/transport"
import { copyTextToClipboard } from "@/lib/utils"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"

/** 没登录时叫人在终端里跑的命令（ccr 一律装在家目录的这个位置） */
const TERMINAL_COMMAND = "~/.claude-relay/bin/ccr"
const COPIED_MS = 2000
/** 完成的请求断了以后，隔多久问一次后端「那一次成了没有」，这样等多久 */
const SETTLE_EVERY_MS = 3000
const SETTLE_MS = 90_000
/** 连着几次都问到「还在等授权码」，就是完成的请求没送到 */
const UNTAKEN_TRIES = 3

type Action = "login" | "logout"

type Phase =
  | { kind: "idle" }
  /** 链接给出来了，等授权码 */
  | { kind: "waiting"; handle: string; authUrl: string; deadline: number }
  /** 别的窗口开的那一次 */
  | { kind: "other"; deadline: number }
  /** 有一次的授权码已经交出去了，在等它做完（上次打开时交的、别的窗口交的） */
  | { kind: "finishing" }
  /** 有不能断的会话（正在回复、在等用户、有后台任务）：不能做 */
  | { kind: "blocked"; sessions: CcrSession[] }
  /** 只有能断的会话（空闲、在等自动续跑）：确认以后断开 */
  | { kind: "confirmSessions"; action: Action; sessions: CcrSession[] }
  | { kind: "confirmSignOut" }

/** 完成登录时被会话挡住：这次登录、输入框、授权码都留着 */
type Held = { kind: "busy" | "idle"; sessions: CcrSession[] }

type Problem = CcrLoginErrorKind | "sign_out" | "no_answer"

/** 完成的请求断了，问到的结果 */
type Settled =
  | { how: "done"; account: CcrAccount }
  | { how: "failed"; error: CcrLoginErrorKind }
  /** 没有结果，也没有登录在进行 */
  | { how: "gone" }
  /** 后端还在等授权码：请求没送到 */
  | { how: "untaken" }
  | { how: "unknown" }

const PROBLEM_TEXT = {
  disabled: "ccrLoginErrDisabled",
  not_installed: "ccrLoginErrNotInstalled",
  relay_unknown: "ccrLoginErrRelayUnknown",
  no_link: "ccrLoginErrNoLink",
  bad_host: "ccrLoginErrBadHost",
  expired: "ccrLoginErrExpired",
  // 句柄对不上：那一次已经没了，对用户来说和过期一样
  not_pending: "ccrLoginErrExpired",
  bad_code: "ccrLoginErrBadCode",
  rejected: "ccrLoginErrRejected",
  rate_limited: "ccrLoginErrRateLimited",
  cancelled: "ccrLoginErrCancelled",
  unreachable: "ccrLoginErrUnreachable",
  failed: "ccrLoginErrFailed",
  sign_out: "ccrLoginErrSignOut",
  no_answer: "ccrLoginNoAnswer",
} as const

/** 不能断的几种，各说各的原因；按这个顺序列 */
const BUSY_GROUPS = [
  ["replying", "ccrLoginSessionsBusy"],
  ["awaiting", "ccrLoginSessionsAwaiting"],
  ["background", "ccrLoginSessionsBackground"],
  // 不会自己结束的（远程控制、目标、定时任务）：说「先停掉」，不说「跑完再换」
  ["ongoing", "ccrLoginSessionsOngoing"],
] as const satisfies readonly (readonly [CcrSessionState, string])[]

/** 确认以后能断的两种 */
const END_GROUPS = [
  ["idle", "ccrLoginSessionsIdle"],
  ["resuming", "ccrLoginSessionsResuming"],
] as const satisfies readonly (readonly [CcrSessionState, string])[]

const UNKNOWN_ACCOUNT: CcrAccount = {
  installed: true,
  loggedIn: false,
  accountKnown: false,
  email: null,
  orgName: null,
  subscriptionType: null,
  pendingSecs: null,
  finishing: false,
  recent: [],
}

/** 名单里有哪几种，点「断开并继续」就确认哪几种 */
function confirmOf(sessions: CcrSession[]): CcrConfirm {
  return {
    idle: sessions.some((session) => session.state === "idle"),
    resuming: sessions.some((session) => session.state === "resuming"),
  }
}

export function CcrLoginCard({
  bound,
  version,
  fallback = null,
  onChanged,
}: {
  /** 登录是「绑定中继账户」写进去的：不给换账户、退出，要先解绑 */
  bound: boolean
  /** 装着的 ccr 版本，只用在「复制诊断信息」里 */
  version: string | null
  /** 后端没有页面内登录时画什么 */
  fallback?: ReactNode
  /** 登录状态变了（登录成功、退出成功） */
  onChanged?: () => void
}) {
  const t = useCoworkText()
  // undefined：还在问；null：后端没有这个功能
  const [account, setAccount] = useState<CcrAccount | null | undefined>(
    undefined
  )
  const [phase, setPhase] = useState<Phase>({ kind: "idle" })
  const [problem, setProblem] = useState<Problem | null>(null)
  const [exitCode, setExitCode] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [code, setCode] = useState("")
  const [copied, setCopied] = useState<"link" | "command" | "diag" | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [held, setHeld] = useState<Held | null>(null)
  // 「取消那一次」后端说没取消掉（那一次的授权码已经交出去了）
  const [cancelRefused, setCancelRefused] = useState(false)
  const alive = useRef(true)
  // 等着授权码的那一次：页面关掉、这一块卸掉时告诉后端收掉
  const pendingHandle = useRef<string | null>(null)
  // 开始的请求发出去了、应答还没回来：这一次自己的编号
  const starting = useRef<string | null>(null)
  // 问到过状态没有：之后才知道现在是谁的，再问一次补审计
  const asked = useRef(false)
  // 这个页面自己交出去、问了很久还不知道结果的那一次（本机没存成的也在这里）
  const unsettled = useRef<FinishingMark | null>(null)
  const user = useCoworkTeamStore((state) => state.identity?.name ?? "")
  // 设置页是单独打开的，没有侧栏替它探「现在是谁」：不探的话，交出去的那一次存不下来
  useCoworkIdentity(true)
  // 授权码已经交出去的那一次：这时候不取消
  const finishing = useRef<string | null>(null)
  // 摆着授权码框的是哪一次
  const boxed = useRef<string | null>(null)
  // 框已经收掉的那几次（点了取消、到时间、切走了）：之后只管补审计，不再冒出来说没成功
  const closed = useRef(new Set<string>())
  // 有请求在路上：按钮的 disabled 要等重画，回车连按靠它挡
  const inFlight = useRef(false)
  const changed = useRef(onChanged)
  useEffect(() => {
    changed.current = onChanged
  }, [onChanged])

  useEffect(() => {
    alive.current = true
    const drop = (pageGoing: boolean) => {
      if (finishing.current) return
      const handle = pendingHandle.current
      pendingHandle.current = null
      if (handle) void ccrLoginCancel({ handle })
      // 开始的应答还没回来。整个页面要没了：应答收不到了，凭编号取消自己正在起的
      // 那一次（别的窗口开的对不上，不会动）；只是这一块卸掉：应答还会回来，到时候
      // 拿句柄取消（见 start）
      else if (pageGoing && starting.current) {
        void ccrLoginCancel({ attempt: starting.current })
      }
    }
    const onPageHide = () => drop(true)
    window.addEventListener("pagehide", onPageHide)
    return () => {
      alive.current = false
      window.removeEventListener("pagehide", onPageHide)
      drop(false)
    }
  }, [])

  /** 授权码交出去以后没等到结果的那几次：照后端说的补上审计、说为什么没成，或者忘掉 */
  const recover = useCallback((status: CcrAccount, askedAt: number) => {
    const marks = recallFinishing()
    const own = unsettled.current
    if (own && !marks.some((mark) => mark.handle === own.handle)) {
      marks.push(own)
    }
    for (const mark of marks) {
      // 这个页面正等着它的应答：应答回来时记
      if (mark.handle === finishing.current) continue
      const isOwn = unsettled.current?.handle === mark.handle
      const result = status.recent.find((one) => one.handle === mark.handle)
      if (result && !result.error) {
        if (claimFinishing(mark)) {
          noteCcrLogin("login")
          changed.current?.()
        }
      } else if (
        result ||
        // 没有结果，也没有登录在进行：后端重启过，或者过去太久了。问的时候这一次还没
        // 交出去的不算
        (!status.finishing && status.pendingSecs === null && mark.at < askedAt)
      ) {
        // 没人看得到原因：留给下一次打开
        if (result && !alive.current) continue
        forgetFinishing(mark)
        const why = result?.error ?? (isOwn && alive.current ? "failed" : null)
        if (why && !closed.current.has(mark.handle)) setProblem(why)
      } else {
        // 还在进行：留着，它结束时再看
        continue
      }
      if (isOwn) unsettled.current = null
    }
  }, [])

  const ask = useCallback(async () => {
    const askedAt = Date.now()
    const next = await ccrAccountStatus()
    if (next) {
      asked.current = true
      recover(next, askedAt)
    }
    return next
  }, [recover])

  /** 照后端说的画：有登录在进行就写出来 */
  const show = useCallback((next: CcrAccount) => {
    setAccount(next)
    // 自己这一次还等着授权码、还在完成：后端说的就是它，框不动
    if (finishing.current || pendingHandle.current) return
    if (next.finishing) {
      setPhase({ kind: "finishing" })
    } else if (next.pendingSecs) {
      const at = Date.now()
      setNow(at)
      setPhase({ kind: "other", deadline: at + next.pendingSecs * 1000 })
    } else {
      setPhase((current) =>
        current.kind === "other" || current.kind === "finishing"
          ? { kind: "idle" }
          : current
      )
    }
  }, [])

  /** 重新问一次后端。一时问不到不把整块收掉 */
  const refresh = useCallback(async () => {
    const next = await ask()
    if (next && alive.current) show(next)
    return next
  }, [ask, show])

  useEffect(() => {
    let cancelled = false
    void ask().then((next) => {
      if (cancelled) return
      if (next) show(next)
      else setAccount(null)
    })
    return () => {
      cancelled = true
    }
  }, [ask, show])

  useEffect(() => {
    boxed.current = phase.kind === "waiting" ? phase.handle : null
  }, [phase])

  /** 把授权码框收掉；`why`：要告诉用户的原因 */
  const closeBox = useCallback((why: Problem | null) => {
    if (boxed.current) closed.current.add(boxed.current)
    pendingHandle.current = null
    setCode("")
    setHeld(null)
    setProblem(why)
    setPhase({ kind: "idle" })
  }, [])

  // 打开时还不知道现在是谁（工作台的身份后探到）：知道了以后补一次
  useEffect(() => {
    if (user && asked.current && recallFinishing().length > 0) void ask()
  }, [user, ask])

  // 页面从缓存里恢复（手机上切走再切回来）：离开时 pagehide 已经让后端把等着的那一次
  // 取消了，授权码框不能还摆着。交出去了授权码的那一次不动，它的应答还会回来
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted || !alive.current) return
      if (boxed.current && !finishing.current) closeBox("cancelled")
      void refresh()
    }
    window.addEventListener("pageshow", onPageShow)
    return () => window.removeEventListener("pageshow", onPageShow)
  }, [refresh, closeBox])

  const deadline =
    phase.kind === "waiting" || phase.kind === "other" ? phase.deadline : null
  const watchingOther = phase.kind === "other"
  useEffect(() => {
    if (deadline === null) return
    const id = window.setInterval(() => {
      const at = Date.now()
      setNow(at)
      if (at < deadline) return
      // 到时间了：后端自己会收掉那一次，这里把框收起来
      if (pendingHandle.current && !finishing.current) {
        closeBox("expired")
      } else if (watchingOther) {
        // 别的窗口的那一次到点了：看看它是成了还是没了
        setCancelRefused(false)
        setPhase({ kind: "idle" })
        void refresh()
      }
    }, 1000)
    return () => window.clearInterval(id)
  }, [deadline, watchingOther, refresh, closeBox])

  // 有一次在完成：问到它有结果为止
  const watchingFinish = phase.kind === "finishing"
  useEffect(() => {
    if (!watchingFinish) return
    let stopped = false
    let id = 0
    const next = () => {
      id = window.setTimeout(() => {
        void refresh().then(() => {
          if (!stopped) next()
        })
      }, SETTLE_EVERY_MS)
    }
    next()
    return () => {
      stopped = true
      window.clearTimeout(id)
    }
  }, [watchingFinish, refresh])

  useEffect(() => {
    if (!copied) return
    const id = window.setTimeout(() => setCopied(null), COPIED_MS)
    return () => window.clearTimeout(id)
  }, [copied])

  const timeLeft = (until: number) => {
    const secs = Math.max(0, Math.ceil((until - now) / 1000))
    return secs >= 60
      ? t("ccrLoginMinSec", {
          m: String(Math.floor(secs / 60)),
          s: String(secs % 60),
        })
      : t("ccrLoginSec", { s: String(secs) })
  }

  const copy = (what: "link" | "command" | "diag", text: string) => {
    void copyTextToClipboard(text).then((ok) => {
      if (ok && alive.current) setCopied(what)
    })
  }

  /** 会话挡住了：照后端说的，列出来或者问一句 */
  const sessionsInTheWay = (action: Action, reply: CcrLoginReply) => {
    if (reply.error === "sessions_busy") {
      setPhase({ kind: "blocked", sessions: reply.sessions })
      return true
    }
    if (reply.error === "sessions_idle") {
      setPhase({ kind: "confirmSessions", action, sessions: reply.sessions })
      return true
    }
    return false
  }

  /** 一次只发一个请求；回 false 表示已经有一个在路上 */
  const begin = () => {
    if (inFlight.current) return false
    inFlight.current = true
    setBusy(true)
    setProblem(null)
    setExitCode(null)
    setCancelRefused(false)
    return true
  }
  const end = () => {
    inFlight.current = false
    if (alive.current) setBusy(false)
    return alive.current
  }

  const start = async (confirm?: CcrConfirm) => {
    if (!begin()) return
    const attempt = newCcrAttemptId()
    starting.current = attempt
    const reply = await ccrLoginStart(confirm, attempt)
    starting.current = null
    if (!end()) {
      // 这一块已经不在了：没人会来贴授权码，立刻收掉
      if (reply.handle) void ccrLoginCancel({ handle: reply.handle })
      return
    }
    if (reply.ok && reply.handle && reply.authUrl) {
      pendingHandle.current = reply.handle
      setCode("")
      setHeld(null)
      const at = Date.now()
      setNow(at)
      setPhase({
        kind: "waiting",
        handle: reply.handle,
        authUrl: reply.authUrl,
        deadline: at + (reply.expiresInSecs ?? 300) * 1000,
      })
      return
    }
    if (reply.ok) {
      // 起来了但链接不能用（不是 https）：收掉那一次
      if (reply.handle) void ccrLoginCancel({ handle: reply.handle })
      setPhase({ kind: "idle" })
      setProblem("bad_host")
      return
    }
    if (sessionsInTheWay("login", reply)) return
    if (reply.error === "busy") {
      const at = Date.now()
      setNow(at)
      setPhase({
        kind: "other",
        deadline: at + (reply.expiresInSecs ?? 300) * 1000,
      })
      return
    }
    setPhase({ kind: "idle" })
    setExitCode(reply.exitCode)
    setProblem(reply.error ?? "failed")
  }

  /**
   * 完成的请求断了，问后端那一次成了没有。`answered`：后端答了「没有这一次」，它不会
   * 再等授权码了。
   */
  const settle = async (
    handle: string,
    answered: boolean
  ): Promise<Settled> => {
    const until = Date.now() + SETTLE_MS
    let untaken = 0
    for (;;) {
      const status = await ccrAccountStatus()
      if (status) {
        const result = status.recent.find((one) => one.handle === handle)
        if (result) {
          return result.error
            ? { how: "failed", error: result.error }
            : { how: "done", account: status }
        }
        if (status.finishing) untaken = 0
        else if (answered || status.pendingSecs === null) return { how: "gone" }
        else if (++untaken >= UNTAKEN_TRIES) return { how: "untaken" }
      }
      if (Date.now() >= until) return { how: "unknown" }
      await new Promise<void>((resolve) =>
        window.setTimeout(resolve, SETTLE_EVERY_MS)
      )
    }
  }

  const finish = async (handle: string, confirm?: CcrConfirm) => {
    if (inFlight.current) return
    if (!isCcrCodeShape(code)) {
      setProblem("bad_code")
      return
    }
    if (!begin()) return
    finishing.current = handle
    if (unsettled.current?.handle === handle) unsettled.current = null
    const mark = rememberFinishing(handle)
    let reply = await ccrLoginFinish(handle, code, confirm)
    let settled: Settled | null = null
    if (reply.lost || reply.error === "not_pending") {
      // 页面先超时或掉线了，后端可能已经登录上；答「没有这一次」的，可能是前一次点的
      // 其实送到了
      settled = await settle(handle, !reply.lost)
      if (settled.how === "done") {
        reply = { ...reply, ok: true, error: null, account: settled.account }
      } else if (settled.how === "failed") {
        reply = { ...reply, error: settled.error }
      }
    }
    finishing.current = null
    const here = end()
    if (settled?.how === "untaken") {
      // 万一只是到得晚，记号留着：它成了照样补记
      unsettled.current = mark
      if (here) setProblem("no_answer")
      // 没人会来再点一次了
      else void ccrLoginCancel({ handle })
      return
    }
    if (settled?.how === "unknown") {
      // 不知道成没成：接着问（见 watchingFinish），离开了就下次打开时再看
      unsettled.current = mark
      if (!here) return
      pendingHandle.current = null
      setCode("")
      setHeld(null)
      setPhase({ kind: "finishing" })
      return
    }
    if (reply.ok) {
      // 这一块不在了也照样记
      if (claimFinishing(mark)) noteCcrLogin("login")
      changed.current?.()
      if (!here) return
      pendingHandle.current = null
      setCode("")
      setHeld(null)
      setPhase({ kind: "idle" })
      setAccount(reply.account ?? UNKNOWN_ACCOUNT)
      if (!reply.account) {
        void ccrAccountStatus().then((next) => {
          if (next && alive.current) setAccount(next)
        })
      }
      return
    }
    forgetFinishing(mark)
    if (!here) return
    // 这几种不消耗这次登录：框和授权码留着
    if (reply.error === "bad_code") {
      setProblem("bad_code")
      return
    }
    if (reply.error === "sessions_busy" || reply.error === "sessions_idle") {
      setHeld({
        kind: reply.error === "sessions_busy" ? "busy" : "idle",
        sessions: reply.sessions,
      })
      return
    }
    pendingHandle.current = null
    setCode("")
    setHeld(null)
    setPhase({ kind: "idle" })
    setProblem(reply.error ?? "failed")
  }

  const cancel = (handle: string) => {
    // 授权码已经在路上：取消不了，按钮这时是禁用的，这里再挡一次
    if (inFlight.current) return
    closeBox(null)
    void ccrLoginCancel({ handle })
  }

  /** 别的窗口开的那一次：按后端说的显示，没取消掉就不说取消了 */
  const cancelOther = async () => {
    if (!begin()) return
    const reply = await ccrLoginCancel()
    if (!end()) return
    if (reply.ok) {
      setPhase({ kind: "idle" })
      return
    }
    // 没取消掉：要么那一次的授权码已经交出去了，要么它已经结束了
    const next = await refresh()
    if (alive.current && (next?.finishing || next?.pendingSecs)) {
      setCancelRefused(true)
    }
  }

  const signOut = async (confirm?: CcrConfirm) => {
    if (!begin()) return
    const reply = await ccrSignOut(confirm)
    if (!end()) {
      if (reply.ok) {
        noteCcrLogin("logout")
        changed.current?.()
      }
      return
    }
    if (reply.ok) {
      setPhase({ kind: "idle" })
      setAccount(
        (current) =>
          reply.account ??
          (current
            ? {
                ...current,
                loggedIn: false,
                email: null,
                orgName: null,
                subscriptionType: null,
              }
            : current)
      )
      noteCcrLogin("logout")
      changed.current?.()
      return
    }
    if (sessionsInTheWay("logout", reply)) return
    setPhase({ kind: "idle" })
    setProblem(
      reply.error === "not_installed" || reply.error === "disabled"
        ? reply.error
        : "sign_out"
    )
  }

  if (account === undefined) return null
  if (account === null) return <>{fallback}</>

  const signedIn = account.loggedIn || !account.accountKnown
  // 登录成功但读不出账户：accountKnown 为假、没有邮箱
  const who = account.loggedIn
    ? [account.email, account.orgName, account.subscriptionType]
        .filter(Boolean)
        .join(" · ") || t("aiAccCcrLoggedIn")
    : account.accountKnown
      ? t("aiAccCcrLoggedOut")
      : t("ccrLoginUnknown")
  const idle = phase.kind === "idle"

  return (
    <div data-testid="cowork-ccr-login" className="space-y-1">
      <p className="flex flex-wrap items-center gap-2">
        <span className="text-muted-foreground">{t("ccrLoginAccount")}</span>
        <span className="min-w-0 break-all font-medium">{who}</span>
        {busy && (
          <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />
        )}
        {account.installed && !bound && idle && (
          <>
            {account.loggedIn ? (
              <>
                <CardButton disabled={busy} onClick={() => void start()}>
                  {t("ccrLoginSwitch")}
                </CardButton>
                <CardButton
                  disabled={busy}
                  onClick={() => {
                    setProblem(null)
                    setPhase({ kind: "confirmSignOut" })
                  }}
                >
                  {t("ccrLoginSignOut")}
                </CardButton>
              </>
            ) : (
              <CardButton disabled={busy} onClick={() => void start()}>
                {t("ccrLoginSignIn")}
              </CardButton>
            )}
          </>
        )}
      </p>
      {!account.installed && (
        <p className="text-muted-foreground">{t("ccrLoginErrNotInstalled")}</p>
      )}
      {bound && <p className="text-muted-foreground">{t("ccrLoginBound")}</p>}

      {phase.kind === "waiting" && (
        <div className="space-y-1.5 rounded-md border p-2">
          <p className="flex flex-wrap items-center gap-2">
            <span>{t("ccrLoginStep1")}</span>
            <BrowserLink
              href={phase.authUrl}
              className="inline-flex h-7 items-center rounded-md border px-2.5 text-xs font-medium hover:bg-accent"
            >
              {t("ccrLoginOpen")}
            </BrowserLink>
            <CardButton onClick={() => copy("link", phase.authUrl)}>
              {copied === "link" ? t("aiAccCcrCopied") : t("ccrLoginCopyLink")}
            </CardButton>
          </p>
          <p
            dir="ltr"
            className="truncate font-mono text-[11px] text-muted-foreground"
          >
            {phase.authUrl}
          </p>
          <p>{t("ccrLoginStep2")}</p>
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              void finish(phase.handle)
            }}
          >
            <Input
              aria-label={t("ccrLoginCode")}
              className="h-7 w-full font-mono text-xs sm:w-72"
              value={code}
              type="text"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              // 密码管理器别把它当成要记的东西
              data-1p-ignore=""
              data-lpignore="true"
              data-form-type="other"
              onChange={(event) => {
                setCode(event.target.value)
                if (problem === "bad_code") setProblem(null)
              }}
            />
            <Button
              type="submit"
              size="sm"
              className="h-7 text-xs"
              disabled={busy || !code.trim()}
            >
              {t("ccrLoginFinish")}
            </Button>
            <CardButton disabled={busy} onClick={() => cancel(phase.handle)}>
              {t("ccrLoginCancel")}
            </CardButton>
            <span className="text-muted-foreground">
              {t("ccrLoginTimeLeft", { time: timeLeft(phase.deadline) })}
            </span>
          </form>
          {held?.kind === "busy" && (
            <SessionGroups groups={BUSY_GROUPS} sessions={held.sessions} stay />
          )}
          {held?.kind === "idle" && (
            <div className="space-y-1">
              <SessionGroups
                groups={END_GROUPS}
                sessions={held.sessions}
                stay
              />
              <CardButton
                disabled={busy}
                onClick={() =>
                  void finish(phase.handle, confirmOf(held.sessions))
                }
              >
                {t("ccrLoginDisconnectGo")}
              </CardButton>
            </div>
          )}
        </div>
      )}

      {phase.kind === "other" && (
        <p className="flex flex-wrap items-center gap-2">
          <span>{t("ccrLoginOther", { time: timeLeft(phase.deadline) })}</span>
          <CardButton disabled={busy} onClick={() => void cancelOther()}>
            {t("ccrLoginCancelOther")}
          </CardButton>
          {cancelRefused && <CancelTooLate />}
        </p>
      )}

      {phase.kind === "finishing" && (
        <p role="status" className="flex flex-wrap items-center gap-2">
          <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />
          <span>{t("ccrLoginFinishing")}</span>
          {cancelRefused && <CancelTooLate />}
        </p>
      )}

      {phase.kind === "blocked" && (
        <div className="space-y-1">
          <SessionGroups groups={BUSY_GROUPS} sessions={phase.sessions} />
          <CardButton onClick={() => setPhase({ kind: "idle" })}>
            {t("aiAccCcrDismiss")}
          </CardButton>
        </div>
      )}

      {phase.kind === "confirmSessions" && (
        <div className="space-y-1">
          <SessionGroups groups={END_GROUPS} sessions={phase.sessions} />
          <p className="flex flex-wrap items-center gap-2">
            <CardButton
              disabled={busy}
              onClick={() =>
                void (phase.action === "login" ? start : signOut)(
                  confirmOf(phase.sessions)
                )
              }
            >
              {t("ccrLoginDisconnectGo")}
            </CardButton>
            <CardButton onClick={() => setPhase({ kind: "idle" })}>
              {t("ccrLoginCancel")}
            </CardButton>
          </p>
        </div>
      )}

      {phase.kind === "confirmSignOut" && (
        <p className="flex flex-wrap items-center gap-2">
          <span>{t("ccrLoginSignOutConfirm")}</span>
          <CardButton disabled={busy} onClick={() => void signOut()}>
            {t("ccrLoginSignOutGo")}
          </CardButton>
          <CardButton onClick={() => setPhase({ kind: "idle" })}>
            {t("ccrLoginCancel")}
          </CardButton>
        </p>
      )}

      {problem && problem !== "busy" && (
        <p
          role="status"
          className="flex flex-wrap items-center gap-2 text-amber-700 dark:text-amber-400"
        >
          <span>
            {t(
              PROBLEM_TEXT[
                problem === "sessions_busy" || problem === "sessions_idle"
                  ? "failed"
                  : problem
              ]
            )}
          </span>
          {problem === "no_link" && (
            <>
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">
                {TERMINAL_COMMAND}
              </code>
              <CardButton onClick={() => copy("command", TERMINAL_COMMAND)}>
                {copied === "command"
                  ? t("aiAccCcrCopied")
                  : t("aiAccCcrCopyCommand")}
              </CardButton>
              <CardButton
                onClick={() =>
                  copy(
                    "diag",
                    `ccr ${version ?? "?"}; auth login: no link; exit ${exitCode ?? "none"}`
                  )
                }
              >
                {copied === "diag"
                  ? t("aiAccCcrCopied")
                  : t("ccrLoginCopyDiag")}
              </CardButton>
            </>
          )}
        </p>
      )}

      {account.installed && !signedIn && !bound && idle && (
        <p className="flex flex-wrap items-center gap-2 text-muted-foreground">
          <span>{t("ccrLoginTerminal", { command: TERMINAL_COMMAND })}</span>
          {problem !== "no_link" && (
            <CardButton onClick={() => copy("command", TERMINAL_COMMAND)}>
              {copied === "command"
                ? t("aiAccCcrCopied")
                : t("aiAccCcrCopyCommand")}
            </CardButton>
          )}
        </p>
      )}
    </div>
  )
}

function CancelTooLate() {
  const t = useCoworkText()
  return (
    <span role="status" className="text-amber-700 dark:text-amber-400">
      {t("ccrLoginCancelTooLate")}
    </span>
  )
}

/** 挡着的会话，按原因分组。`stay`：这一页正等着授权码，离开就把这次登录取消了 */
function SessionGroups({
  groups,
  sessions,
  stay = false,
}: {
  groups: typeof BUSY_GROUPS | typeof END_GROUPS
  sessions: CcrSession[]
  stay?: boolean
}) {
  const t = useCoworkText()
  return (
    <>
      {groups.map(([state, lead]) => {
        const group = sessions.filter((session) => session.state === state)
        return group.length > 0 ? (
          <div key={state} data-ccr-sessions={state}>
            <p>{t(lead, { count: String(group.length) })}</p>
            <ul className="list-disc ps-5 text-muted-foreground">
              {group.map((session, index) => (
                <li key={`${session.conversationId ?? "none"}-${index}`}>
                  <SessionName session={session} stay={stay} />
                </li>
              ))}
            </ul>
          </div>
        ) : null
      })}
    </>
  )
}

/** 会话叫什么；没有标题的写在哪个文件夹、什么时候开的。有对话记录的能点过去 */
function SessionName({
  session,
  stay,
}: {
  session: CcrSession
  stay: boolean
}) {
  const t = useCoworkText()
  const locale = useLocale()
  const { title, folder, openedAt, link } = session
  let name = title ?? folder ?? t("ccrLoginUntitled")
  if (!title && openedAt) {
    const time = new Date(openedAt).toLocaleString(locale, {
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    })
    name = t("ccrLoginOpenedAt", { name, time })
  }
  // 连着远程服务器的桌面窗口叫不动自己那边的工作台窗口；iOS 壳里没有新标签，只能在这一页
  // 跳走，等着授权码的时候不行：都只写名字
  if (!link || isRemoteDesktopMode() || (stay && isIosShell())) {
    return <>{name}</>
  }
  const path = ccrSessionPath(link)
  return (
    // 在新标签打开，不离开这一页
    <BrowserLink
      href={path}
      className="underline underline-offset-2 hover:text-foreground"
      onClick={(event) => {
        if (isDesktop()) {
          event.preventDefault()
          focusConversation(
            link.folderId,
            link.conversationId,
            link.agentType
          ).catch((error) => {
            console.error("[CcrLoginCard] open conversation failed:", error)
          })
        } else if (isIosShell()) {
          event.preventDefault()
          navigateInPage(path)
        }
      }}
    >
      {name}
    </BrowserLink>
  )
}

function CardButton({
  disabled,
  onClick,
  children,
}: {
  disabled?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className="h-7 text-xs"
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </Button>
  )
}
