import { WS_READY_CHANNEL } from "./constants"
import type { AttachTransportHost } from "./web-event-stream"
import { WebEventStream } from "./web-event-stream"
import { ServerInfoChannel } from "./server-info"
import { WakeWatcher } from "./wake-watch"
import type {
  CallOptions,
  EventStream,
  Transport,
  UnsubscribeFn,
} from "./types"
import type { ServerCompat } from "@/lib/cowork/compat"
import { buildCodegWebSocketProtocols } from "./ws-auth"
import { parseJsonOrThrow } from "../json-parse-error"
import { isFetchNetworkError, RATE_LIMITED_CODE } from "../app-error"
import { coworkText } from "../cowork/i18n"
import { beginApiCall, noteWs } from "../telemetry"
import {
  codegAuthHeaders,
  getCodegToken,
  hasCodegCredentials,
  probeProxyAuthentication,
  unauthorizedSource,
  type UnauthorizedSource,
} from "./web-auth"

// 60s covers the worst-case ACP probe path: some agents (Gemini in
// particular) burn 8–10s on the Initialize handshake before session/new
// can even start. The backend probe timeout in `ConnectionManager::
// probe_agent_options` is 60s, so the transport-level cap must be at
// least that high — otherwise the UI aborts with "Request timed out"
// while the backend is still holding a live probe process.
const WEB_CALL_TIMEOUT_MS = 60_000

// Cowork fork (#336): 门户前面的 nginx 按员工限速，工作区一加载就并发几十个
// 接口，连续刷新几次就会被回 429。读接口（名字以 list_ / get_ / read_ 开头，
// 带不带 acp_ 前缀都算）等一会儿自己重试：有 Retry-After 按它，没有就 1s、2s、
// 4s 退避，加一点抖动，最多重试 3 次。写操作不重试，免得同一件事做两遍。
const RATE_LIMIT_MAX_RETRIES = 3
const RATE_LIMIT_BASE_DELAY_MS = 1_000
const RATE_LIMIT_MAX_DELAY_MS = 30_000
const RATE_LIMIT_JITTER_MS = 250
const RETRYABLE_READ_COMMAND = /^(acp_)?(list|get|read)_/

function isRetryableRead(command: string): boolean {
  return RETRYABLE_READ_COMMAND.test(command)
}

/** 下一次重试前等多久：Retry-After（秒数或 HTTP 日期）优先，没有就指数退避。 */
function rateLimitDelayMs(retryAfter: string | null, attempt: number): number {
  const jitter = Math.random() * RATE_LIMIT_JITTER_MS
  const fromHeader = retryAfterMsOf(retryAfter)
  if (fromHeader !== null) {
    return Math.min(fromHeader, RATE_LIMIT_MAX_DELAY_MS) + jitter
  }
  return RATE_LIMIT_BASE_DELAY_MS * 2 ** attempt + jitter
}

/** Retry-After（秒数或 HTTP 日期）换成毫秒；没有或看不懂就是 null。 */
function retryAfterMsOf(retryAfter: string | null): number | null {
  if (retryAfter === null || retryAfter.trim() === "") return null
  const seconds = Number(retryAfter)
  const fromHeader = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(retryAfter) - Date.now()
  return Number.isFinite(fromHeader) ? Math.max(fromHeader, 0) : null
}

/**
 * 限流时抛给调用方的错误：`rate_limited`。服务端在响应体里写了原因的
 * （团队服务是 `{ error: { code, message } }`，codeg 是 `{ code, message }`），
 * 照抄它的文字；没写（nginx 自己的 HTML 页）就用看得懂的「请求太频繁」。
 */
function rateLimitedError(
  serverMessage: string | null,
  retryAfter: string | null
): {
  code: string
  message: string
  retryAfterMs?: number
} {
  const error: { code: string; message: string; retryAfterMs?: number } = {
    code: RATE_LIMITED_CODE,
    message: serverMessage || coworkText(pageLocale(), "rateLimited"),
  }
  // #3452：服务器说了要等多久的，带给调用方，侧栏据此写「约 N 秒后自动重试」、
  // 到点再取。
  const retryAfterMs = retryAfterMsOf(retryAfter)
  if (retryAfterMs !== null) error.retryAfterMs = retryAfterMs
  return error
}

/** 页面显示的语言（i18n provider 写在 <html lang> 上），兜底文案用。 */
function pageLocale(): string {
  return typeof document === "undefined" ? "en" : document.documentElement.lang
}

/** 从 429 的响应体里取服务端写的原因；不是 JSON 或没写就是 null。 */
function rateLimitMessage(body: unknown): string | null {
  if (!body || typeof body !== "object") return null
  const r = body as Record<string, unknown>
  const nested =
    r.error && typeof r.error === "object"
      ? (r.error as Record<string, unknown>)
      : null
  const message = nested?.message ?? r.message
  return typeof message === "string" && message.trim() !== "" ? message : null
}

type CallOutcome<T> =
  | { kind: "ok"; value: T }
  | {
      kind: "rateLimited"
      retryAfter: string | null
      serverMessage: string | null
    }
// Upper bound on how long `subscribe()` will wait for the server `__ready__`
// frame. Generous enough to cover slow local servers and remote round-trips
// (typical: <100ms local, <1s WAN), but bounded so an older server (no
// `__ready__` support), a hung backend task, or a buffering proxy can't
// permanently lock the UI. On timeout we proceed without confirmation — the
// pre-fix race window reopens, but the UI stays responsive.
const READY_TIMEOUT_MS = 5_000

// #1842：网页版心跳。浏览器不会替我们发心跳，电脑睡醒后事件连接常常已经死了，
// 页面却还以为连着。页面在前台时每 25 秒发一次服务器已有的 ping，发出后 10 秒
// 内服务器什么都没回，就当作网络丢了、走 `noteNetworkLost` 重连。
const WEB_HEARTBEAT_INTERVAL_MS = 25_000
const WEB_HEARTBEAT_TIMEOUT_MS = 10_000
// Exponential backoff bounds, in milliseconds: 1s → 2s → 4s → … capped at
// 32s. Cap matches the Rust-side WS_BACKOFF_MAX_SECS. We never stop retrying:
// a dropped WS is treated as a transient connectivity problem (server
// restart, network blip, laptop sleep), surfaced via the reconnect dialog,
// not as a reason to discard the token and bounce to /login.
const WS_BACKOFF_INITIAL_MS = 1_000
const WS_BACKOFF_MAX_MS = 32_000
// Upper bound on the `/api/health` probe that classifies a dropped WS. The
// browser's native WebSocket can't read the HTTP status of a rejected
// handshake (onclose only reports code 1006), so we can't tell "token
// rejected" from "server unreachable" off the socket alone. An authenticated
// probe disambiguates: 200 = token valid + server up (reconnect),
// 401 = token rejected (session expired), network error / timeout = server
// unreachable (keep retrying). Bounded so a SYN black-hole (dead server still
// completing the TCP handshake) can't hang the "Reconnect now" button.
const HEALTH_PROBE_TIMEOUT_MS = 8_000

// Connection health of the web transport, surfaced to React via
// `subscribeConnection`/`getConnectionSnapshot` so a single global dialog can
// reflect it. Distinct from the per-ACP-agent `ConnectionStatus` — this is
// the browser↔server transport link, not an agent session.
// "proxyUnauthorized" is a 401 that did not come from Codeg: the session of a
// proxy in front of it expired while the Codeg token is still good.
export type WebConnState =
  | "connected"
  | "reconnecting"
  | "unauthorized"
  | "proxyUnauthorized"

interface WebEvent {
  channel: string
  payload: unknown
}

const getToken = getCodegToken

export class WebTransport implements Transport {
  private ws: WebSocket | null = null
  private handlers = new Map<string, Set<(payload: unknown) => void>>()
  private baseUrl: string
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private wsFailCount = 0
  private readyPromise!: Promise<void>
  private readyResolve!: () => void
  // Tracks whether `__ready__` has ever arrived on this transport instance.
  // The first arrival is the initial connect; subsequent arrivals are
  // reconnects (after `onclose` reset the promise). Reconnect callbacks
  // run only on subsequent arrivals so consumers can refresh state that
  // may have desynced during the disconnect window.
  private hasReadiedOnce = false
  private reconnectCallbacks = new Set<() => void>()
  private readyCallbacks = new Set<() => void>()
  // Latched in `destroy()`. The async `onclose` fired by `ws.close()` inside
  // `destroy()`/`teardownWs()` would otherwise flip the state machine to
  // "reconnecting" and schedule a fresh backoff on a transport the caller
  // already let go of. Guard `onclose` (and the probe/backoff helpers) to
  // short-circuit once destroyed.
  private destroyed = false
  // Attach-protocol plumbing. The EventStream is created lazily on first
  // call to `eventStream()`; it lives for the entire transport lifetime and
  // re-attaches its subscriptions on every WS-ready transition.
  private wsOpen = false
  private wsReadyCallbacks = new Set<() => void>()
  private eventStreamInstance: WebEventStream | null = null
  // Cowork fork: the optional WS handshake (`server-info.ts`).
  private serverInfo = new ServerInfoChannel(
    "codeg-web",
    () => process.env.CODEG_APP_VERSION
  )
  // Connection-health state machine. Starts "connected" so SSR/first paint
  // never flashes the dialog; the first real transition comes from `onclose`
  // (→ reconnecting) or a 401 (→ unauthorized). `connListeners` are React
  // `useSyncExternalStore` subscribers notified on every state change.
  private connState: WebConnState = "connected"
  private connListeners = new Set<() => void>()
  // De-dupes concurrent `/api/health` probes (auto-retry tick vs. a manual
  // "Reconnect now" click) so a button mash can't fan out a burst of fetches.
  private healthProbeInFlight = false
  // Invalidates an in-flight probe whose result must be ignored because the
  // machine moved on while it was awaiting (a definitive 401 → unauthorized,
  // or teardown). `probeEpoch` is captured when a probe starts and re-checked
  // after every await; `probeController` lets us abort the fetch outright so
  // a late 200 can't reopen the socket behind the session-expired dialog.
  private probeEpoch = 0
  private probeController: AbortController | null = null
  // Asking the server whether a proxy in front of it admits this browser
  // without a token (see `discoverProxyAuth`): the request in flight, the retry
  // while the server cannot be reached, how many tries that took, and whether
  // the server already said no.
  private proxyDiscovery: Promise<void> | null = null
  private proxyDiscoveryTimer: ReturnType<typeof setTimeout> | null = null
  private proxyDiscoveryAttempts = 0
  private proxyDiscoveryRefused = false
  // #1842：睡醒、长时间后台回来时的兜底刷新（`wake-watch.ts`）。第一次开
  // 事件连接时才开始盯，销毁时停。
  private wakeWatcher = new WakeWatcher(() => this.refreshAfterWake())
  // #1842：心跳的定时器、等回复的超时，和回前台 / 网络恢复时立刻补发一次的
  // 监听。第一次开事件连接时装上，销毁时清掉。
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private heartbeatTimeout: ReturnType<typeof setTimeout> | null = null
  private heartbeatListening = false

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl
    this.resetReady()
  }

  private resetReady() {
    this.readyPromise = new Promise<void>((resolve) => {
      this.readyResolve = resolve
    })
  }

  // Bounded wait on `readyPromise`. If `__ready__` does not arrive within
  // `READY_TIMEOUT_MS`, log a warning and fall through — degrades to the
  // pre-handshake behavior instead of hanging the UI forever.
  //
  // Public so callers (e.g. `acp_connect` in the ACP context) can gate
  // HTTP commands on WS readiness, not just the initial `subscribe()`.
  // The `subscribe()`-only gate covers the initial-connect race but
  // leaves a window where `acp_connect` fired during a mid-session
  // reconnect would still race the broadcaster's `receiver_count == 0`
  // guard. Awaiting this directly before such HTTP calls closes that gap.
  async waitForReady(): Promise<void> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<"timeout">((resolve) => {
      timeoutId = setTimeout(() => resolve("timeout"), READY_TIMEOUT_MS)
    })
    const result = await Promise.race([
      this.readyPromise.then(() => "ready" as const),
      timeoutPromise,
    ])
    if (timeoutId !== undefined) clearTimeout(timeoutId)
    if (result === "timeout") {
      console.warn(
        `[WebTransport] WS __ready__ frame did not arrive within ${READY_TIMEOUT_MS}ms; ` +
          "proceeding without server-side subscribe confirmation (initial-connect race may reopen)."
      )
    }
  }

  async call<T>(
    command: string,
    args?: Record<string, unknown>,
    options?: CallOptions
  ): Promise<T> {
    const retryable = isRetryableRead(command)
    const maxRetries = options?.rateLimitRetries ?? RATE_LIMIT_MAX_RETRIES
    for (let attempt = 0; ; attempt++) {
      const outcome = await this.callOnce<T>(command, args, options)
      if (outcome.kind === "ok") return outcome.value
      if (!retryable || attempt >= maxRetries) {
        throw rateLimitedError(outcome.serverMessage, outcome.retryAfter)
      }
      const delay = rateLimitDelayMs(outcome.retryAfter, attempt)
      await new Promise<void>((resolve) => window.setTimeout(resolve, delay))
    }
  }

  private async callOnce<T>(
    command: string,
    args?: Record<string, unknown>,
    options?: CallOptions
  ): Promise<CallOutcome<T>> {
    const token = getToken()
    const controller = new AbortController()
    // Per-call override beats the transport-wide default. Used for
    // commands whose backend handler has its own long deadline that
    // would otherwise race with `WEB_CALL_TIMEOUT_MS` and surface
    // "Request timed out" before the backend can return a structured
    // error. See `describeAgentOptions` in `lib/api.ts`.
    const effectiveTimeoutMs = options?.timeoutMs ?? WEB_CALL_TIMEOUT_MS
    const timeout = window.setTimeout(
      () => controller.abort(),
      effectiveTimeoutMs
    )
    // Cowork fork: telemetry (a no-op while off), see `@/lib/telemetry`.
    const span = beginApiCall(command, "web")
    let res: Response
    try {
      res = await fetch(`${this.baseUrl}/api/${command}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...codegAuthHeaders(token),
          ...span.headers,
        },
        body: JSON.stringify(args ?? {}),
        signal: controller.signal,
      })
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        span.end("timeout")
        throw new Error("Request timed out")
      }
      span.end(isFetchNetworkError(err) ? "network" : "error")
      // Cowork fork: no response came back at all (offline, DNS, connection
      // refused). The event socket may not notice for a long while — a
      // browser gone offline keeps an established WebSocket open — so treat
      // it as the link going down. A timeout (above), any HTTP status (below)
      // or a request the browser refused to build is not a network failure.
      if (isFetchNetworkError(err)) this.noteNetworkLost()
      throw err
    } finally {
      window.clearTimeout(timeout)
    }
    span.end(res.ok ? "ok" : res.status)
    if (res.status === 401) {
      // Definitive auth failure. Surface the unified unauthorized dialog
      // rather than an abrupt redirect — a hard `location.href` here would
      // fight a reconnect dialog that may already be on screen. The user
      // re-authenticates from the dialog's "Go to login" action, or reloads
      // when the 401 came from a proxy in front of Codeg.
      this.markUnauthorized(
        unauthorizedSource(res.headers.get("www-authenticate"))
      )
      throw new Error("Unauthorized")
    }
    if (res.status === 429) {
      const body: unknown =
        typeof res.json === "function"
          ? await res.json().catch(() => null)
          : null
      return {
        kind: "rateLimited",
        retryAfter: res.headers?.get("retry-after") ?? null,
        serverMessage: rateLimitMessage(body),
      }
    }
    if (!res.ok) {
      // 有 JSON 体的原样抛出（门户 nginx 的 `{ error: { code, message } }` 由
      // `toErrorMessage` 取出 message）。403 没写原因（HTML 页、空的）时给一句
      // 看得懂的兜底：403 也用在请求来源不对上，文案只说「可能」被暂时封禁。
      const error = await res.json().catch(() => ({
        code: "network_error",
        message:
          res.status === 403
            ? coworkText(pageLocale(), "accessForbidden")
            : `HTTP ${res.status}`,
      }))
      throw error
    }
    // Read the body as text and parse it here rather than calling
    // `res.json()`. Identical on the happy path, but a truncated or malformed
    // body otherwise throws a bare engine message — `Unterminated string in
    // JSON at position 80865` — that names neither the endpoint nor anything
    // else a user could report. Exactly that error was reported against the
    // Agents settings page (#736) and could not be traced to a source.
    const body = await res.text()
    return { kind: "ok", value: parseJsonOrThrow<T>(body, `API ${command}`) }
  }

  async subscribe<T>(
    event: string,
    handler: (payload: T) => void
  ): Promise<UnsubscribeFn> {
    if (!this.handlers.has(event)) {
      this.handlers.set(event, new Set())
    }
    const wrappedHandler = handler as (payload: unknown) => void
    this.handlers.get(event)!.add(wrappedHandler)

    // If WS is not connected but we now have credentials, connect. With none,
    // ask the server whether a proxy in front of it admits this browser.
    if (!this.ws) {
      if (hasCodegCredentials()) this.connectWs()
      else await this.discoverProxyAuth()
    }

    // Gate on the server-side broadcaster receiver actually being subscribed.
    // The backend WS handler sends a `__ready__` frame after subscribing, so
    // any event emitted past this await is guaranteed to reach a receiver.
    // Without this, events fired before the server-side subscribe (e.g. the
    // ACP `Connected` event after a fast Initialize) are silently dropped
    // because the broadcaster skips `send` when receiver_count == 0, leaving
    // the UI permanently stuck on "正在连接".
    if (hasCodegCredentials()) {
      await this.waitForReady()
    }

    return () => {
      this.handlers.get(event)?.delete(wrappedHandler)
    }
  }

  isDesktop(): boolean {
    return false
  }

  onReconnect(callback: () => void): UnsubscribeFn {
    this.reconnectCallbacks.add(callback)
    return () => {
      this.reconnectCallbacks.delete(callback)
    }
  }

  onReady(callback: () => void): UnsubscribeFn {
    this.readyCallbacks.add(callback)
    return () => {
      this.readyCallbacks.delete(callback)
    }
  }

  // ── Connection-health surface (consumed by the reconnect dialog) ─────────

  /** Current transport health. Drives the global reconnect dialog. */
  getConnectionSnapshot(): WebConnState {
    return this.connState
  }

  /** Subscribe to health changes (React `useSyncExternalStore`). */
  subscribeConnection(callback: () => void): UnsubscribeFn {
    this.connListeners.add(callback)
    return () => {
      this.connListeners.delete(callback)
    }
  }

  /**
   * Manual "Reconnect now": cancel any pending backoff, drop the stale
   * socket, reset the backoff counter so the next cadence starts short, and
   * fire an immediate health probe. Safe to call from any state.
   */
  reconnectNow(): void {
    if (this.destroyed) return
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.teardownWs()
    this.wsFailCount = 0
    noteWs({ type: "reconnecting", reason: "manual" })
    this.setConnState("reconnecting")
    void this.probeHealth()
  }

  /**
   * #1440：登录页拿到新令牌、进工作区之前调。之前被明确拒过（unauthorized /
   * proxyUnauthorized）的话，状态会一直停在那里（markUnauthorized 不再重试），
   * 进了工作区「会话已过期」又会弹出来：这里用新令牌立刻探测一次，通过就重连
   * 事件连接。没被拒过的什么都不做，不去打断正常的连接。
   */
  resumeAfterLogin(): void {
    if (this.destroyed) return
    if (
      this.connState !== "unauthorized" &&
      this.connState !== "proxyUnauthorized"
    ) {
      return
    }
    this.reconnectNow()
  }

  /**
   * Cowork fork: evidence the link is down that the event socket has not
   * seen yet — an HTTP call that got no response, or the browser's `offline`
   * event. Acts only while "connected" with a live socket, so a burst of
   * failing calls, or one landing mid-reconnect, starts a single cycle and
   * never fights the backoff already running. Drops the socket (a browser
   * gone offline keeps it open) and probes `/api/health` right away: if the
   * server answers, the socket is rebuilt and the dialog never shows (it waits
   * out its grace period); if not, the usual backoff takes over.
   */
  noteNetworkLost(): void {
    if (this.destroyed || this.connState !== "connected" || !this.ws) return
    if (!hasCodegCredentials()) return
    this.teardownWs()
    // teardownWs detaches onclose, which is where this normally happens:
    // anything subscribing from now on waits for the next `__ready__`.
    this.resetReady()
    noteWs({ type: "reconnecting", reason: "network_lost" })
    this.setConnState("reconnecting")
    void this.probeHealth()
  }

  /**
   * Enter the unauthorized state: a definitive 401 was observed (token
   * rejected, or a proxy's session expired). Stop reconnecting and let the
   * dialog prompt re-login. Does NOT clear the token — that happens when the
   * user acts on "Go to login" — so a spuriously-cached 401 can't silently
   * wipe a still-valid session.
   */
  markUnauthorized(source: UnauthorizedSource = "codeg"): void {
    if (this.destroyed) return
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    // Invalidate any in-flight probe so its delayed completion can't reopen
    // the socket or re-arm the backoff behind the session-expired dialog.
    this.invalidateProbe()
    this.teardownWs()
    noteWs({ type: "unauthorized" })
    this.setConnState(source === "proxy" ? "proxyUnauthorized" : "unauthorized")
  }

  // Bump the epoch (so a pending probe's post-await guard bails) and abort its
  // fetch. Called whenever the machine transitions out from under a live probe.
  private invalidateProbe() {
    this.probeEpoch++
    this.probeController?.abort()
    this.probeController = null
  }

  /**
   * #1842 兜底刷新：睡醒或长时间后台回来，不管连接看起来怎样，都通知各处
   * 重新拉数据；连着的话把打开着的对话订阅带着原来的进度重新发一遍。
   */
  private refreshAfterWake(): void {
    if (this.destroyed) return
    this.runReconnectCallbacks()
    if (this.wsOpen) this.runWsReadyCallbacks()
    // 睡醒后连接多半已经假死：立刻试一下，不等下一次常规心跳。
    this.sendHeartbeat()
  }

  /** 开始定时发心跳，并在回前台、网络恢复时立刻补发；重复调用无害。 */
  private startHeartbeat(): void {
    if (this.destroyed || this.heartbeatTimer !== null) return
    this.heartbeatTimer = setInterval(() => {
      // 后台标签页的计时器会被浏览器压慢，判不准；回前台时再补一次。
      if (isPageHidden()) return
      this.sendHeartbeat()
    }, WEB_HEARTBEAT_INTERVAL_MS)
    if (typeof window !== "undefined" && !this.heartbeatListening) {
      this.heartbeatListening = true
      window.addEventListener("online", this.heartbeatNow)
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", this.heartbeatOnVisible)
      }
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    this.clearHeartbeatTimeout()
    if (this.heartbeatListening) {
      this.heartbeatListening = false
      window.removeEventListener("online", this.heartbeatNow)
      if (typeof document !== "undefined") {
        document.removeEventListener(
          "visibilitychange",
          this.heartbeatOnVisible
        )
      }
    }
  }

  private heartbeatNow = (): void => {
    this.sendHeartbeat()
  }

  private heartbeatOnVisible = (): void => {
    if (!isPageHidden()) this.sendHeartbeat()
  }

  private clearHeartbeatTimeout(): void {
    if (this.heartbeatTimeout !== null) {
      clearTimeout(this.heartbeatTimeout)
      this.heartbeatTimeout = null
    }
  }

  /**
   * 发一次 ping。只在「已连接」且连接开着时发；已经有一个在等回复的不叠加。
   * 10 秒内服务器什么都没回（任何一帧都算回了），而且还是这条连接、还是
   * 「已连接」，就当作网络丢了。
   */
  private sendHeartbeat(): void {
    if (this.destroyed || this.connState !== "connected" || !this.wsOpen) return
    if (this.heartbeatTimeout !== null) return
    const ws = this.ws
    // 先挂超时再发：回复再快也落在超时挂好之后。
    this.heartbeatTimeout = setTimeout(() => {
      this.heartbeatTimeout = null
      if (this.destroyed || this.connState !== "connected" || this.ws !== ws) {
        return
      }
      console.warn(
        `[WebTransport] no answer to heartbeat within ${WEB_HEARTBEAT_TIMEOUT_MS}ms; reconnecting`
      )
      this.noteNetworkLost()
    }, WEB_HEARTBEAT_TIMEOUT_MS)
    if (!this.sendWsFrame({ action: "ping" })) this.clearHeartbeatTimeout()
  }

  private runReconnectCallbacks(): void {
    this.wakeWatcher.noteRefreshed()
    for (const cb of this.reconnectCallbacks) {
      try {
        cb()
      } catch (err) {
        console.error("[WebTransport] reconnect callback threw:", err)
      }
    }
  }

  private runWsReadyCallbacks(): void {
    for (const cb of this.wsReadyCallbacks) {
      try {
        cb()
      } catch (err) {
        console.error("[WebTransport] wsReady callback threw:", err)
      }
    }
  }

  private setConnState(next: WebConnState) {
    if (this.connState === next) return
    this.connState = next
    for (const cb of this.connListeners) {
      try {
        cb()
      } catch (err) {
        console.error("[WebTransport] connection listener threw:", err)
      }
    }
  }

  onServerInfo(callback: (info: ServerCompat) => void): UnsubscribeFn {
    return this.serverInfo.subscribe(callback)
  }

  eventStream(): EventStream {
    if (!this.eventStreamInstance) {
      const host: AttachTransportHost = {
        isWsOpen: () => this.wsOpen,
        sendFrame: (frame) => this.sendWsFrame(frame),
        onWsReady: (callback) => {
          this.wsReadyCallbacks.add(callback)
          return () => {
            this.wsReadyCallbacks.delete(callback)
          }
        },
      }
      this.eventStreamInstance = new WebEventStream(host)
      // If credentials are present but the WS hasn't been opened yet (no legacy
      // subscribe has run), trigger the connect now so attach frames sent
      // by the consumer have a place to land. With none, ask the server
      // whether a proxy in front of it admits this browser.
      if (!this.ws) {
        if (hasCodegCredentials()) this.connectWs()
        else void this.discoverProxyAuth()
      }
    }
    return this.eventStreamInstance
  }

  // Signed in through a proxy, a browser that opens the workspace directly (a
  // bookmark, a restored tab, or the root page could not reach the server)
  // holds neither a token nor the proxy mark, and its HTTP calls succeed
  // without either, so nothing else would ever open the event socket. Only the
  // server can tell, so it is asked when a consumer needs the socket. A refusal
  // ends the matter without touching the connection state: the token flow
  // surfaces its own 401s, and on the login page there is nothing to reconnect.
  // An unreachable server is asked again on the reconnect backoff, quietly for
  // the same reason.
  private discoverProxyAuth(): Promise<void> {
    if (
      this.destroyed ||
      this.proxyDiscoveryRefused ||
      this.proxyDiscoveryTimer
    ) {
      return this.proxyDiscovery ?? Promise.resolve()
    }
    this.proxyDiscovery ??= probeProxyAuthentication().then((result) => {
      this.proxyDiscovery = null
      if (this.destroyed) return
      if (result === "proxy") {
        if (!this.ws) this.connectWs()
        return
      }
      if (result === "unauthorized") {
        this.proxyDiscoveryRefused = true
        return
      }
      const shift = Math.min(this.proxyDiscoveryAttempts++, 8)
      this.proxyDiscoveryTimer = setTimeout(
        () => {
          this.proxyDiscoveryTimer = null
          if (this.ws) return
          if (hasCodegCredentials()) this.connectWs()
          else void this.discoverProxyAuth()
        },
        Math.min(WS_BACKOFF_INITIAL_MS << shift, WS_BACKOFF_MAX_MS)
      )
    })
    return this.proxyDiscovery
  }

  private sendWsFrame(frame: object): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false
    try {
      this.ws.send(JSON.stringify(frame))
      return true
    } catch (err) {
      console.warn("[WebTransport] sendWsFrame failed:", err)
      return false
    }
  }

  // Returns false when there are no credentials to connect with (caller decides how to
  // surface that — probeHealth treats it as unauthorized rather than a silent
  // dead-end). Returns true once a socket has been created.
  private connectWs(): boolean {
    if (!hasCodegCredentials()) return false
    // Empty when a proxy signed this browser in: the socket then carries only
    // the event protocol, and the proxy's assertion rides on the upgrade.
    const token = getToken()

    // Drop any lingering socket before opening a new one. teardownWs detaches
    // handlers first, so the old socket's async onclose can't fire after we've
    // moved on and corrupt the state machine / schedule a duplicate backoff.
    this.teardownWs()

    this.wakeWatcher.start()
    this.startHeartbeat()
    const wsUrl = this.baseUrl.replace(/^http/, "ws") + "/ws/events"
    this.ws = new WebSocket(wsUrl, buildCodegWebSocketProtocols(token))
    noteWs({ type: "connecting" })

    this.ws.onopen = () => {
      this.wsOpen = true
      // NB: connection health is NOT flipped to "connected" here. `onopen`
      // only means the socket is physically up; the application-level
      // "ready" signal is the server's `__ready__` frame (see onmessage),
      // which is also where `reconnectCallbacks` fire to re-sync state. We
      // reset `wsFailCount` and clear the dialog there so "reconnected" and
      // "data refreshed" land together — not in the sub-second gap between
      // socket-open and the ready frame.
      // Notify the EventStream so it can re-issue attach frames for any
      // active subscriptions. Fires on initial connect AND every reconnect;
      // the EventStream uses each sub's running `lastAppliedSeq` so the
      // server can pick replay vs. snapshot. Errors in callbacks must not
      // break sibling callbacks.
      this.runWsReadyCallbacks()
    }

    this.ws.onmessage = (msg) => {
      // 服务器回了任何东西都说明连接活着，心跳不用再等。
      this.clearHeartbeatTimeout()
      try {
        const parsed = JSON.parse(msg.data) as unknown
        // Attach-protocol frames carry a `type` discriminator; legacy
        // global-broadcast frames carry a `channel` discriminator. Routing
        // by which field is present lets the two coexist on the same WS.
        if (
          parsed &&
          typeof parsed === "object" &&
          "type" in (parsed as object)
        ) {
          if (this.serverInfo.handleFrame(parsed)) return
          this.eventStreamInstance?.handleServerFrame(parsed)
          return
        }
        const event = parsed as WebEvent
        if (event.channel === WS_READY_CHANNEL) {
          this.readyResolve()
          // Application-level ready: the link is fully usable again. Reset the
          // backoff counter and clear the reconnect dialog. Reset happens here
          // (not in onopen) so a socket that opens then drops before `__ready__`
          // keeps growing its backoff instead of restarting from 1s.
          noteWs({ type: "ready", attempts: this.wsFailCount })
          this.wsFailCount = 0
          this.setConnState("connected")
          void this.serverInfo.hello((frame) => this.sendWsFrame(frame))
          for (const cb of this.readyCallbacks) {
            try {
              cb()
            } catch (err) {
              console.error("[WebTransport] ready callback threw:", err)
            }
          }
          if (this.hasReadiedOnce) {
            // Reconnect path: server-side receiver_count was 0 during the
            // disconnect window, so any event fired in that gap was dropped.
            // Notify consumers to recover state (e.g. refetch snapshots).
            // Errors in user callbacks must not break sibling callbacks.
            this.runReconnectCallbacks()
          } else {
            this.hasReadiedOnce = true
          }
          return
        }
        const handlers = this.handlers.get(event.channel)
        if (handlers) {
          for (const h of handlers) {
            h(event.payload)
          }
        }
      } catch {
        // ignore malformed messages
      }
    }

    // Cowork fork: the close event says how it went, for telemetry. Optional
    // because tests fire the handler bare.
    this.ws.onclose = (event?: CloseEvent) => {
      noteWs({
        type: "closed",
        code: event?.code ?? 0,
        wasClean: event?.wasClean ?? false,
      })
      this.ws = null
      this.wsOpen = false
      this.clearHeartbeatTimeout()
      this.serverInfo.reset()
      // New subscribers (and any concurrent subscribe() calls in flight)
      // must wait for the next connection's `__ready__` before resolving.
      this.resetReady()
      // A close fired by destroy()/teardownWs() detaches handlers first, so
      // this runs only for genuine drops. Surface "reconnecting" immediately
      // (honest, instant) and let the backoff loop + health probe drive
      // recovery. We never log out here — only a definitive 401 from the
      // health probe can do that (see probeHealth).
      if (this.destroyed) return
      if (this.connState === "connected") {
        noteWs({ type: "reconnecting", reason: "closed" })
      }
      this.setConnState("reconnecting")
      this.scheduleReconnect()
    }

    this.ws.onerror = () => {
      this.ws?.close()
    }

    return true
  }

  // Schedule the next reconnect attempt with exponential backoff. Each failed
  // cycle (a drop, or a probe that found the server unreachable) grows the
  // delay 1s → 2s → 4s → … → 32s; we keep retrying forever. The timer fires a
  // health probe (not a bare connectWs) so every attempt re-classifies the
  // failure — crucially catching a token that expired while we were offline.
  private scheduleReconnect() {
    if (this.destroyed) return
    this.wsFailCount++
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    const shift = Math.min(this.wsFailCount - 1, 8)
    const delay = Math.min(WS_BACKOFF_INITIAL_MS << shift, WS_BACKOFF_MAX_MS)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.probeHealth()
    }, delay)
  }

  // Authenticated liveness probe that classifies a dropped link into one of
  // three outcomes (see HEALTH_PROBE_TIMEOUT_MS). De-duped via
  // `healthProbeInFlight`; self-bounded by an AbortController so a dead-but-
  // listening server can't hang it.
  private async probeHealth(): Promise<void> {
    if (this.destroyed || this.healthProbeInFlight) return
    const token = getToken()
    if (!hasCodegCredentials()) {
      // No credentials to validate — treat as unauthorized rather than spin.
      this.markUnauthorized()
      return
    }
    this.healthProbeInFlight = true
    const epoch = this.probeEpoch
    const controller = new AbortController()
    this.probeController = controller
    const timeout = setTimeout(
      () => controller.abort(),
      HEALTH_PROBE_TIMEOUT_MS
    )
    try {
      const res = await fetch(`${this.baseUrl}/api/health`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...codegAuthHeaders(token),
        },
        body: "{}",
        signal: controller.signal,
      })
      // Bail if the machine moved on while awaiting (unauthorized / teardown):
      // a stale completion must not reopen the socket or re-arm the backoff.
      if (this.destroyed || epoch !== this.probeEpoch) return
      if (res.status === 401) {
        // Server (or the proxy in front of it) rejected the request → the
        // session genuinely expired.
        this.markUnauthorized(
          unauthorizedSource(res.headers.get("www-authenticate"))
        )
        return
      }
      if (res.ok) {
        // Server up + token valid → rebuild the WS. onopen and the `__ready__`
        // frame will flip the dialog back to "connected". If the credentials vanished
        // between probe start and now (e.g. logout in another tab), connectWs
        // reports false → surface unauthorized rather than a stuck "reconnecting".
        if (!this.connectWs()) this.markUnauthorized()
        return
      }
      // Reachable but unhealthy (5xx, proxy error). Server's coming up or
      // degraded; keep retrying without logging the user out.
      this.scheduleReconnect()
    } catch {
      if (this.destroyed || epoch !== this.probeEpoch) return
      // Network error / probe timeout → unreachable. Stay "reconnecting" and
      // keep backing off. Never give up, never discard the token.
      this.scheduleReconnect()
    } finally {
      clearTimeout(timeout)
      if (this.probeController === controller) this.probeController = null
      this.healthProbeInFlight = false
    }
  }

  // Detach handlers BEFORE close() so the browser's async onclose can't see
  // this instance and drive a spurious state transition / backoff schedule.
  // Shared by connectWs (pre-rebuild), reconnectNow, markUnauthorized, and
  // destroy. Idempotent — a no-op when there's no live socket.
  private teardownWs() {
    if (this.ws) {
      this.ws.onopen = null
      this.ws.onmessage = null
      this.ws.onclose = null
      this.ws.onerror = null
      try {
        this.ws.close()
      } catch {
        // close() can throw on a socket in CONNECTING; the handlers are
        // already detached so the failure is inert.
      }
      this.ws = null
    }
    this.wsOpen = false
    this.clearHeartbeatTimeout()
    this.serverInfo.reset()
  }

  destroy() {
    this.destroyed = true
    this.wakeWatcher.destroy()
    this.stopHeartbeat()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.proxyDiscoveryTimer) {
      clearTimeout(this.proxyDiscoveryTimer)
      this.proxyDiscoveryTimer = null
    }
    // Abort any in-flight health probe; the `destroyed` guard already blocks
    // its post-await branches, but this frees the request promptly.
    this.invalidateProbe()
    // Detach handlers + close via the shared teardown so the browser's async
    // onclose can't resurrect the state machine on an instance the caller
    // already discarded. The `destroyed` guard covers any handler already
    // dispatched before this detach.
    this.teardownWs()
    this.handlers.clear()
    this.reconnectCallbacks.clear()
    this.readyCallbacks.clear()
    this.wsReadyCallbacks.clear()
    this.connListeners.clear()
    this.eventStreamInstance?.destroy()
    this.eventStreamInstance = null
    this.serverInfo.destroy()
    // Settle any in-flight `subscribe()` awaiters so their promises don't
    // leak alongside the destroyed transport. Safe to call multiple times —
    // resolving an already-settled Promise is a no-op.
    this.readyResolve?.()
  }
}

function isPageHidden(): boolean {
  return (
    typeof document !== "undefined" && document.visibilityState === "hidden"
  )
}
