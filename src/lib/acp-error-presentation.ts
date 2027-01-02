/**
 * What an ACP `error` event is, keyed on its stable `code` — which decides
 * what it leaves behind besides its notification.
 *
 * The backend raises one `error` event for very different things: a turn that
 * failed, an agent process that died, a mode switch the agent refused, an image
 * Grok dropped. Every one the user should hear about is a notification (a toast,
 * recorded in the status-bar alert list — see `lib/notify`); none is a strip
 * under the composer, which is kept for what is still in progress. They differ
 * in what else happens:
 *
 * - `session` — this session's state went wrong (the turn, the connection, the
 *   restore). It also becomes the session's current error (`conn.error`, read
 *   by the connection-status popover) until the next prompt, and an
 *   `error`-level one raises an OS notification for a user who is away.
 * - `action` — the answer to something the user just did (switch mode, pick a
 *   model or option, pause a goal, attach an image). The notification is all:
 *   no session state, no OS notification — the user is looking already.
 * - `transcript` — already shown by a card in the transcript; nothing at all.
 *   The backend still raises the `error` for readers that only see the event
 *   stream (chat-channel bridges, the pet), not for the app.
 *
 * Unknown and absent codes take the conservative default, a `session` error, so
 * a failure the table does not know about is never demoted.
 */

export type AcpErrorKind = "session" | "action" | "transcript"
export type AcpErrorLevel = "error" | "warning"

export interface AcpErrorRoute {
  kind: AcpErrorKind
  level: AcpErrorLevel
  /**
   * The localized text for this code does NOT include the backend's raw
   * message, so the raw message rides along as the notification's second line
   * instead of being lost.
   */
  rawAsDetail: boolean
  /**
   * Cowork 加的（#1111）：原文是机器输出（比如 Node 调用栈），不当弹窗的第二行，
   * 而是收进警报列表那条的折叠区（`evidence`），默认收起。
   */
  rawAsEvidence?: boolean
  /** The fix lives in the agent's own settings panel (install, update,
   *  configure), so the notification offers to open it. */
  opensAgentSettings?: boolean
  /** Cowork 加的（#2985）：要重装智能体才修得好。门户模式下智能体是管理员
   *  全机装的，员工侧的按钮换成「复制给管理员」，不打开智能体设置。 */
  adminReinstalls?: boolean
}

const DEFAULT_ROUTE: AcpErrorRoute = {
  kind: "session",
  level: "error",
  rawAsDetail: false,
}

const ROUTES: Readonly<Record<string, AcpErrorRoute>> = {
  // The agent's own runtime is too old for the adapter codeg pins, so no
  // session opens until it is updated. The backend's message says which version
  // is needed and how to get it; the agent's settings panel is where to do it.
  agent_runtime_outdated: {
    kind: "session",
    level: "error",
    rawAsDetail: true,
    opensAgentSettings: true,
  },
  // Cowork 加的（#1111）：智能体没装完整（比如 Codex 缺本机平台的程序包），一拉起
  // 就退出。本地化的那句只说没装完整、该找谁重装；智能体的原文（Node 调用栈）
  // 折叠在第二行（警报列表的折叠区），不进弹窗正文。
  agent_install_broken: {
    kind: "session",
    level: "error",
    rawAsDetail: false,
    rawAsEvidence: true,
    opensAgentSettings: true,
    adminReinstalls: true,
  },
  // The session could not be restored and the agent started a new one. It is
  // the session's state from here on — the agent no longer has the earlier
  // context — but not a failure of anything the user can retry: amber, and no
  // OS notification.
  session_load_fallback: {
    kind: "session",
    level: "warning",
    rawAsDetail: true,
  },
  // Cowork 加的（#423）：智能体不认这个会话了，这条消息没执行。会话面板会重连、
  // 自动再发一次，所以只是提醒：琥珀色，不弹系统通知。
  session_lost: { kind: "session", level: "warning", rawAsDetail: false },
  // Verdicts on a selector the user just changed. The selector itself snaps
  // back (or keeps the agent's value), so the notification only says why.
  set_mode_failed: { kind: "action", level: "error", rawAsDetail: true },
  set_config_option_failed: {
    kind: "action",
    level: "error",
    rawAsDetail: true,
  },
  grok_model_switch_incompatible_agent: {
    kind: "action",
    level: "warning",
    rawAsDetail: false,
  },
  goal_control_failed: { kind: "action", level: "error", rawAsDetail: true },
  // Grok dropped an attached image before sending the prompt. The turn still
  // runs; the user needs to know the model never saw that image.
  image_dropped: { kind: "action", level: "warning", rawAsDetail: true },
  // A grok compaction that failed: the transcript's compaction card shows it
  // in its failed state, with the reason.
  compaction_failed: {
    kind: "transcript",
    level: "warning",
    rawAsDetail: false,
  },
}

export function routeAcpError(code: string | null | undefined): AcpErrorRoute {
  return (code && ROUTES[code]) || DEFAULT_ROUTE
}

/**
 * Cowork 加的（#1556）：连接没建起来的原因（缺登录凭据、版本太旧、没装完整、
 * 拉不起进程……）。这些跟是哪一条连接无关：同一个会话重连一次还是同一个原因，
 * 用户看到的是同一件事。
 */
const CONNECT_FAILURE_CODES: ReadonlySet<string> = new Set([
  "agent_auth_required",
  "agent_runtime_outdated",
  "agent_install_broken",
  "sdk_not_installed",
  "platform_not_supported",
  "spawn_failed",
  "download_failed",
  "initialize_timeout",
  "mcp_rejected_by_agent",
])

/**
 * 一条 ACP `error` 的弹窗和告警用哪个 key（同一个 key 只更新原来那条）。
 * 一般按连接和代码算：同一条连接上同一个报错只留一条。连接没建起来的原因按
 * 会话（`conversationId`）、智能体和代码算，不带连接 id：一次发送先连一次、
 * 失败后又连一次，或者同一个会话开在工作区标签和画布卡片上各连一次，都因为缺
 * 凭据起不来，只该有一条（#1556）。还没有存下来的会话（没有 `conversationId`）
 * 退回按界面（`contextKey`）算。
 */
export function acpErrorNotificationKey(input: {
  code: string | null | undefined
  message: string
  contextKey: string
  connectionId?: string | null
  conversationId?: number | null
  agentType?: string | null
}): string {
  const { code, message, contextKey, connectionId, conversationId, agentType } =
    input
  if (code && CONNECT_FAILURE_CODES.has(code)) {
    const owner =
      conversationId != null && conversationId > 0
        ? `conversation-${conversationId}`
        : contextKey
    return `acp-error:${owner}:${agentType ?? ""}:${code}`
  }
  return `acp-error:${connectionId ?? contextKey}:${code || message}`
}

/** OS notifications are for a session that broke while the user was away —
 *  not for warnings, and not for the answer to a click. */
export function acpErrorNotifiesDesktop(route: AcpErrorRoute): boolean {
  return route.kind === "session" && route.level === "error"
}

/**
 * codeg's verdict on a turn that ended badly (`turn_failed_refusal`,
 * `turn_failed_empty`, …). Raised at the turn's end, so it is the SAME failure
 * as any typed account the adapter published during that turn (claude's and
 * codex's AIR terminal records) — the two are told as one notification.
 */
export function isTurnFailureCode(code: string | null | undefined): boolean {
  return typeof code === "string" && code.startsWith("turn_failed_")
}

/**
 * The verdicts that mean the turn FAILED — nothing came back, or the agent
 * would not run it — as opposed to one that ended early WITH output
 * (`turn_failed_refusal`, `turn_failed_max_tokens`,
 * `turn_failed_max_turn_requests`). A failed turn closes with a failure line in
 * the transcript, as it does on reload from the agent's own record.
 */
const FAILED_TURN_VERDICTS: ReadonlySet<string> = new Set([
  "turn_failed_auth_required",
  // Cowork 加的（#423）：智能体不认这个会话了，这一轮没开始。
  "session_lost",
  "turn_failed_empty",
  "turn_failed_empty_protocol",
  "turn_failed_empty_metadata",
  "turn_failed_unknown",
])

export function isFailedTurnVerdict(code: string | null | undefined): boolean {
  return typeof code === "string" && FAILED_TURN_VERDICTS.has(code)
}

/**
 * The agent's own words in a prompt it rejected. The backend reports such a
 * rejection with no code and its message through `AcpError::protocol`, whose
 * Display prefixes it (`ACP protocol error: …`).
 */
export function rejectedPromptText(message: string): string {
  return message.replace(/^ACP protocol error:\s*/, "")
}

/**
 * Cowork 加的（#1393）：没有 code 的智能体报错里，是不是智能体底下的进程没了
 * （被杀、崩了）：claude-agent-acp 这时拒掉请求，原文是「Process exited with
 * signal: 9 (SIGKILL): …」后面跟几十行运行日志。按「连接断了」说，不显示原文。
 */
const PROCESS_EXITED = /\bProcess exited with (?:signal|code|exit status)\b/

export function agentProcessExited(message: string): boolean {
  return PROCESS_EXITED.test(message)
}

/**
 * Cowork 加的（#3536）：起智能体时系统回 EAGAIN（os error 11，「Resource
 * temporarily unavailable」），或者智能体刚起来就因为起不了线程 abort
 * （signal 6 / SIGABRT）。在服务器上多半是这个员工能开的进程/线程数用满了。
 * 和终端那边（#3358）认的是同一类原文，多认了 `EAGAIN` 字样和 SIGABRT。
 */
const PROCESS_LIMIT =
  /\bEAGAIN\b|os error 11\b|Resource temporarily unavailable|\bsignal:? 6\b|\bSIGABRT\b/i

export function agentHitProcessLimit(
  message: string | null | undefined
): boolean {
  return !!message && PROCESS_LIMIT.test(message)
}

/**
 * #3536：进程数用满的那一行原文（对话失败行的悬停提示用）：先在报错本身里找，
 * 再到后端带的 stderr 尾巴（`details`）里找；都没有就用报错的第一行。
 */
export function processLimitLine(
  message: string,
  details: string | null | undefined
): string {
  for (const text of [message, details]) {
    const line = text
      ?.split("\n")
      .map((l) => l.trim())
      .find((l) => PROCESS_LIMIT.test(l))
    if (line) return line
  }
  return message.split("\n")[0].trim()
}

/** 原文超过这么长，就算机器输出，不进弹窗（#1393）。 */
const MAX_INLINE_AGENT_ERROR = 200

/**
 * Cowork 加的（#1393）：没有 code 的智能体报错，原文是不是日志一类的机器输出
 * （多行或者很长）。这种不当弹窗标题，换一句本地化的话，原文收进警报的折叠区；
 * 一行的短句（「The command "/mcp" is not supported in this mode.」）照旧原样显示。
 */
export function agentErrorIsLog(message: string): boolean {
  const text = rejectedPromptText(message.trim())
  return text.includes("\n") || text.length > MAX_INLINE_AGENT_ERROR
}

/** 对话里「本轮失败」那一行用的原文：只留第一行（#1393）。 */
export function rejectedPromptHeadline(message: string): string {
  return rejectedPromptText(message.trim()).split("\n")[0].trim()
}
