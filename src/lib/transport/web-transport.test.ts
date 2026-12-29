import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest"
import { WebTransport } from "./web-transport"
import { toErrorMessage } from "../app-error"

// Minimal controllable WebSocket stand-in: records instances and lets the test
// drive the lifecycle (open / __ready__ frame / drop) deterministically. The
// real browser WS is event-driven and opaque; this exposes the transitions the
// state machine reacts to.
class MockWebSocket {
  static OPEN = 1
  static CONNECTING = 0
  static CLOSING = 2
  static CLOSED = 3
  static instances: MockWebSocket[] = []
  readyState = MockWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  sent: string[] = []
  // 像真的服务器一样回心跳（#1842）；测「服务器不回」时关掉。
  answerPings = true
  constructor(
    public url: string,
    public protocols?: string | string[]
  ) {
    MockWebSocket.instances.push(this)
  }
  send(data: string) {
    this.sent.push(data)
    if (this.answerPings && data.includes('"ping"')) {
      void Promise.resolve().then(() =>
        this.onmessage?.({ data: JSON.stringify({ type: "pong" }) })
      )
    }
  }
  close() {
    this.readyState = MockWebSocket.CLOSED
  }
  // ── test drivers ──
  open() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.()
  }
  ready() {
    this.onmessage?.({
      data: JSON.stringify({ channel: "__ready__", payload: null }),
    })
  }
  drop() {
    this.readyState = MockWebSocket.CLOSED
    this.onclose?.()
  }
}

function lastWs(): MockWebSocket {
  return MockWebSocket.instances[MockWebSocket.instances.length - 1]
}

let fetchMock: Mock

beforeEach(() => {
  vi.useFakeTimers()
  MockWebSocket.instances = []
  vi.stubGlobal("WebSocket", MockWebSocket)
  localStorage.setItem("codeg_token", "tok")
  fetchMock = vi.fn()
  vi.stubGlobal("fetch", fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  localStorage.clear()
})

// Bring a fresh transport to the application-ready "connected" state.
// `eventStream()` synchronously triggers the WS connect (no await, unlike
// `subscribe()`), which keeps the timer/promise interleaving simple.
function connectReady() {
  const t = new WebTransport("http://localhost")
  t.eventStream()
  const ws = lastWs()
  ws.open()
  ws.ready()
  return { t, ws }
}

const ok200 = () => ({ status: 200, ok: true, json: async () => ({}) })
// Codeg's own 401 carries its bearer challenge (`web/auth.rs`); a 401 from an
// identity-aware proxy in front of it carries the proxy's challenge instead.
const resp401 = () => ({
  status: 401,
  ok: false,
  headers: new Headers({ "WWW-Authenticate": 'Bearer realm="codeg"' }),
  json: async () => ({}),
})
const proxy401 = () => ({
  status: 401,
  ok: false,
  headers: new Headers({
    "WWW-Authenticate":
      'Cloudflare-Access resource_metadata="https://example.test/.well-known/x"',
  }),
  json: async () => ({}),
})

describe("WebTransport connection state machine", () => {
  it("starts connected and the first __ready__ does not fire reconnect callbacks", () => {
    const t = new WebTransport("http://localhost")
    const onReconnect = vi.fn()
    const onReady = vi.fn()
    t.onReconnect(onReconnect)
    t.onReady(onReady)
    expect(t.getConnectionSnapshot()).toBe("connected")

    t.eventStream()
    const ws = lastWs()
    ws.open()
    ws.ready()

    expect(t.getConnectionSnapshot()).toBe("connected")
    // First ready = initial connect, not a reconnect.
    expect(onReconnect).not.toHaveBeenCalled()
    expect(onReady).toHaveBeenCalledTimes(1)
  })

  it("treats a dropped socket as reconnecting — never logs out or wipes the token", () => {
    const { t, ws } = connectReady()

    ws.drop()

    expect(t.getConnectionSnapshot()).toBe("reconnecting")
    // The token survives a transient drop (this is the whole point of the fix).
    expect(localStorage.getItem("codeg_token")).toBe("tok")
    // Probe is scheduled on backoff, not fired synchronously.
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("probes /api/health on backoff and reconnects on 200; the 2nd ready fires reconnect callbacks", async () => {
    const { t, ws } = connectReady()
    const onReconnect = vi.fn()
    const onReady = vi.fn()
    t.onReconnect(onReconnect)
    t.onReady(onReady)
    fetchMock.mockResolvedValue(ok200())

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000) // first backoff tick → probe

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost/api/health",
      expect.objectContaining({ method: "POST" })
    )
    const ws2 = lastWs()
    expect(ws2).not.toBe(ws) // a fresh socket was opened

    ws2.open()
    ws2.ready()
    expect(t.getConnectionSnapshot()).toBe("connected")
    // Reconnect (2nd ready) refreshes consumer state exactly once.
    expect(onReconnect).toHaveBeenCalledTimes(1)
    expect(onReady).toHaveBeenCalledTimes(1)
  })

  it("enters unauthorized on a 401 probe and stops retrying (token left intact)", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(resp401())

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)

    expect(t.getConnectionSnapshot()).toBe("unauthorized")
    // markUnauthorized must NOT clear the token — only the user's "Go to
    // login" action does, so a spurious 401 can't silently wipe a session.
    expect(localStorage.getItem("codeg_token")).toBe("tok")

    const callsSoFar = fetchMock.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock.mock.calls.length).toBe(callsSoFar) // no further probing
  })

  it("stays reconnecting on an unreachable probe and keeps backing off", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"))

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000) // first probe fails
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
    const calls1 = fetchMock.mock.calls.length

    await vi.advanceTimersByTimeAsync(2000) // second backoff tick (2s)
    expect(fetchMock.mock.calls.length).toBeGreaterThan(calls1)
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
  })

  it("reconnectNow() probes immediately without waiting for backoff", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(ok200())

    ws.drop() // schedules a probe at 1s
    t.reconnectNow() // should fire one now and cancel the scheduled one
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const ws2 = lastWs()
    ws2.open()
    ws2.ready()
    expect(t.getConnectionSnapshot()).toBe("connected")
  })

  // #1440：登录页换了新令牌后，被拒过的连接要能回到 connected。
  it("resumeAfterLogin() re-probes with the new token after an unauthorized and reconnects", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(resp401())
    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.getConnectionSnapshot()).toBe("unauthorized")

    localStorage.setItem("codeg_token", "new-tok")
    fetchMock.mockClear()
    fetchMock.mockResolvedValue(ok200())
    t.resumeAfterLogin()
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
      Authorization: "Bearer new-tok",
    })
    const ws2 = lastWs()
    expect(ws2).not.toBe(ws)
    ws2.open()
    ws2.ready()
    expect(t.getConnectionSnapshot()).toBe("connected")
  })

  it("resumeAfterLogin() leaves a healthy link alone", async () => {
    const { t, ws } = connectReady()
    t.resumeAfterLogin()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(lastWs()).toBe(ws)
    expect(t.getConnectionSnapshot()).toBe("connected")
  })

  it("de-dupes concurrent probes (a button mash fires a single fetch)", () => {
    const { t, ws } = connectReady()
    // A probe that never settles, so the in-flight guard stays set.
    fetchMock.mockReturnValue(new Promise(() => {}))

    ws.drop()
    t.reconnectNow()
    t.reconnectNow()

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("aborts a hung probe at the timeout and resumes reconnecting", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockImplementation(
      (_url: string, opts: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts.signal.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError"))
          )
        })
    )

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000) // probe starts, fetch hangs
    expect(t.getConnectionSnapshot()).toBe("reconnecting")

    await vi.advanceTimersByTimeAsync(8000) // HEALTH_PROBE_TIMEOUT_MS → abort
    expect(t.getConnectionSnapshot()).toBe("reconnecting") // recovered, not hung
  })

  it("ignores a late onclose after destroy() and schedules nothing", async () => {
    const { t, ws } = connectReady()
    const lateClose = ws.onclose // capture before destroy detaches it

    t.destroy()
    lateClose?.() // simulate the browser's async close landing post-destroy

    expect(t.getConnectionSnapshot()).toBe("connected") // guard short-circuits
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock).not.toHaveBeenCalled() // no backoff was scheduled
  })

  it("notifies subscribers on state change and stops after unsubscribe", () => {
    const { t, ws } = connectReady()
    const listener = vi.fn()
    const unsub = t.subscribeConnection(listener)

    ws.drop()
    expect(listener).toHaveBeenCalledTimes(1) // connected → reconnecting

    unsub()
    t.reconnectNow() // would transition, but we're unsubscribed
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it("ignores a probe that resolves 200 after a definitive 401 (no resurrection)", async () => {
    const { t, ws } = connectReady()
    let resolveProbe: (v: unknown) => void = () => {}
    fetchMock.mockReturnValue(
      new Promise((resolve) => {
        resolveProbe = resolve
      })
    )

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000) // probe starts, stays pending
    expect(t.getConnectionSnapshot()).toBe("reconnecting")

    // A definitive 401 arrives via another path while the probe is in flight.
    t.markUnauthorized()
    expect(t.getConnectionSnapshot()).toBe("unauthorized")

    // The stale probe now resolves 200 — it must NOT reopen the socket.
    resolveProbe(ok200())
    await vi.advanceTimersByTimeAsync(0)
    expect(t.getConnectionSnapshot()).toBe("unauthorized")
    expect(MockWebSocket.instances).toHaveLength(1) // no second socket opened

    const calls = fetchMock.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock.mock.calls.length).toBe(calls) // no further probing
  })

  it("treats a token cleared between probe and reconnect as unauthorized", async () => {
    const { t, ws } = connectReady()
    // The probe succeeds, but the token is gone by the time connectWs runs
    // (e.g. a logout in another tab landed mid-probe).
    fetchMock.mockImplementation(async () => {
      localStorage.removeItem("codeg_token")
      return ok200()
    })

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)

    // Must not dead-end in "reconnecting" with no socket and no timer.
    expect(t.getConnectionSnapshot()).toBe("unauthorized")
  })

  it("enters reconnecting when the very first connect fails (server unreachable at load)", () => {
    const t = new WebTransport("http://localhost")
    t.eventStream() // opens the socket
    const ws = lastWs()

    ws.drop() // closes before it ever opened or readied
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
    expect(localStorage.getItem("codeg_token")).toBe("tok") // token preserved
  })

  it("sends X-Requested-With on health probes so a proxy answers 401, not a redirect", async () => {
    const { ws } = connectReady()
    fetchMock.mockResolvedValue(ok200())

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)

    const [, init] = fetchMock.mock.calls[0]
    expect(init.headers).toMatchObject({
      Authorization: "Bearer tok",
      "X-Requested-With": "XMLHttpRequest",
    })
  })

  it("enters proxyUnauthorized on a 401 without Codeg's challenge, keeps the token, stops retrying", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(proxy401())

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)

    expect(t.getConnectionSnapshot()).toBe("proxyUnauthorized")
    // The Codeg token is still valid; only the proxy's session expired.
    expect(localStorage.getItem("codeg_token")).toBe("tok")

    const callsSoFar = fetchMock.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock.mock.calls.length).toBe(callsSoFar)
  })
})

describe("WebTransport.call", () => {
  it("sends X-Requested-With alongside the bearer token", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      text: async () => "{}",
    })

    await t.call("list_things")

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe("http://localhost/api/list_things")
    expect(init.headers).toMatchObject({
      Authorization: "Bearer tok",
      "X-Requested-With": "XMLHttpRequest",
    })
  })

  it("classifies a 401 by its challenge: Codeg's → unauthorized, a proxy's → proxyUnauthorized", async () => {
    const codeg = new WebTransport("http://localhost")
    fetchMock.mockResolvedValueOnce(resp401())
    await expect(codeg.call("x")).rejects.toThrow("Unauthorized")
    expect(codeg.getConnectionSnapshot()).toBe("unauthorized")

    const proxied = new WebTransport("http://localhost")
    fetchMock.mockResolvedValueOnce(proxy401())
    await expect(proxied.call("x")).rejects.toThrow("Unauthorized")
    expect(proxied.getConnectionSnapshot()).toBe("proxyUnauthorized")
  })
})

describe("WebTransport signed in through a proxy (no token)", () => {
  beforeEach(() => {
    localStorage.removeItem("codeg_token")
    localStorage.setItem("codeg_proxy_auth", "1")
  })

  it("opens the event socket without a token protocol", () => {
    const t = new WebTransport("http://localhost")
    t.eventStream()
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(lastWs().protocols).toEqual(["codeg-events"])
  })

  it("calls the API without an Authorization header", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      text: async () => "{}",
    })
    await t.call("list_things")
    const [, init] = fetchMock.mock.calls[0]
    expect(init.headers).not.toHaveProperty("Authorization")
  })

  it("probes health after a drop instead of declaring the session gone", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(ok200())
    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetchMock).toHaveBeenCalled()
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
  })

  it("treats any 401 as the proxy's: a reload is the only way back in", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(resp401())
    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.getConnectionSnapshot()).toBe("proxyUnauthorized")
  })
})

// A browser that opens the workspace directly (a bookmark, a restored tab)
// holds neither a token nor the proxy mark, though a proxy in front of the
// server may already vouch for it: HTTP calls then succeed without either,
// so only asking the server can tell whether to open the event socket.
describe("WebTransport opened without any credential", () => {
  beforeEach(() => {
    localStorage.removeItem("codeg_token")
    localStorage.removeItem("codeg_proxy_auth")
  })

  it("asks the server, and opens the socket once a proxy admits the browser", async () => {
    fetchMock.mockResolvedValue(ok200())
    const t = new WebTransport("http://localhost")
    const handler = vi.fn()
    let resolved = false
    const subscribed = t.subscribe("folders", handler).then(() => {
      resolved = true
    })
    await vi.advanceTimersByTimeAsync(0)

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe("/api/health")
    expect(init.headers).not.toHaveProperty("Authorization")
    expect(localStorage.getItem("codeg_proxy_auth")).toBe("1")
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(lastWs().protocols).toEqual(["codeg-events"])

    // subscribe() still resolves only once the server-side receiver is in.
    lastWs().open()
    await vi.advanceTimersByTimeAsync(0)
    expect(resolved).toBe(false)
    lastWs().ready()
    await subscribed
    expect(resolved).toBe(true)
    lastWs().onmessage?.({
      data: JSON.stringify({ channel: "folders", payload: 1 }),
    })
    expect(handler).toHaveBeenCalledWith(1)
  })

  it("changes nothing when the server wants a token, and asks only once", async () => {
    fetchMock.mockResolvedValue(resp401())
    const t = new WebTransport("http://localhost")
    t.eventStream()
    await vi.advanceTimersByTimeAsync(0)
    await t.subscribe("folders", () => {})
    await vi.advanceTimersByTimeAsync(60_000)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(MockWebSocket.instances).toHaveLength(0)
    // No dialog: on the login page there is nothing to sign back in to.
    expect(t.getConnectionSnapshot()).toBe("connected")
    expect(localStorage.getItem("codeg_proxy_auth")).toBeNull()
  })

  it("asks again, quietly, while the server cannot be reached", async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue(ok200())
    const t = new WebTransport("http://localhost")
    t.eventStream()
    await vi.advanceTimersByTimeAsync(0)
    expect(MockWebSocket.instances).toHaveLength(0)
    expect(t.getConnectionSnapshot()).toBe("connected")

    await vi.advanceTimersByTimeAsync(1000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it("stops asking once destroyed", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"))
    const t = new WebTransport("http://localhost")
    t.eventStream()
    await vi.advanceTimersByTimeAsync(0)
    t.destroy()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

// #71: a browser gone offline keeps an established WebSocket open, so the
// socket alone never noticed and every request just failed with the engine's
// "Failed to fetch". A call that gets no response now drops into the same
// reconnecting state (and dialog grace period) as a dropped socket.
describe("WebTransport when an HTTP call cannot reach the server", () => {
  const offline = () => new TypeError("Failed to fetch")

  it("drops the socket, enters reconnecting and probes health at once", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockRejectedValueOnce(offline()).mockReturnValue(
      new Promise(() => {}) // the probe stays in flight
    )

    await expect(t.call("save_task")).rejects.toThrow("Failed to fetch")

    expect(t.getConnectionSnapshot()).toBe("reconnecting")
    expect(ws.readyState).toBe(MockWebSocket.CLOSED)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1][0]).toBe("http://localhost/api/health")
  })

  it("comes back on its own once the probe answers, refreshing consumers", async () => {
    const { t } = connectReady()
    const onReconnect = vi.fn()
    t.onReconnect(onReconnect)
    fetchMock.mockRejectedValueOnce(offline()).mockResolvedValue(ok200())

    await expect(t.call("save_task")).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(0)

    expect(MockWebSocket.instances).toHaveLength(2)
    lastWs().open()
    lastWs().ready()
    expect(t.getConnectionSnapshot()).toBe("connected")
    expect(onReconnect).toHaveBeenCalledTimes(1)
  })

  it("keeps backing off while the server stays unreachable", async () => {
    const { t } = connectReady()
    fetchMock.mockRejectedValue(offline())

    await expect(t.call("save_task")).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(2) // the call + one probe

    await vi.advanceTimersByTimeAsync(1000) // first backoff tick
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
  })

  it("starts one cycle for a burst of failures, none while already reconnecting", async () => {
    const { t } = connectReady()
    fetchMock
      .mockRejectedValueOnce(offline())
      .mockRejectedValueOnce(offline())
      .mockReturnValue(new Promise(() => {}))

    await Promise.allSettled([t.call("a"), t.call("b")])
    // Two calls, one probe; the second failure found the link already down.
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/health"))
    ).toHaveLength(1)
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it("leaves the link alone for a timeout or an error status", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockRejectedValueOnce(new DOMException("Aborted", "AbortError"))
    await expect(t.call("slow")).rejects.toThrow("Request timed out")
    fetchMock.mockResolvedValueOnce({
      status: 500,
      ok: false,
      json: async () => ({ code: "internal", message: "boom" }),
    })
    await expect(t.call("broken")).rejects.toMatchObject({ message: "boom" })

    expect(t.getConnectionSnapshot()).toBe("connected")
    expect(ws.readyState).not.toBe(MockWebSocket.CLOSED)
    expect(fetchMock).toHaveBeenCalledTimes(2) // no health probe
  })

  it("ignores a request the browser refused to build", async () => {
    const { t } = connectReady()
    fetchMock.mockRejectedValueOnce(
      new TypeError("Failed to read the 'headers' property from 'RequestInit'")
    )
    await expect(t.call("x")).rejects.toThrow()
    expect(t.getConnectionSnapshot()).toBe("connected")
  })

  it("does nothing before the event socket exists", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockRejectedValue(offline())
    await expect(t.call("x")).rejects.toThrow()
    expect(t.getConnectionSnapshot()).toBe("connected")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("noteNetworkLost() (the browser's offline event) does the same", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockReturnValue(new Promise(() => {}))
    t.noteNetworkLost()
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
    expect(ws.readyState).toBe(MockWebSocket.CLOSED)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

// Cowork fork (#336): 门户的 nginx 按员工限速，连续刷新几次就回 429。读接口
// 等一会儿自己重试；重试用完、或者是写操作，抛 `rate_limited`，不再是「HTTP 429」。
describe("WebTransport.call when the server rate-limits (429)", () => {
  const resp429 = (retryAfter: string | null = "0") => ({
    status: 429,
    ok: false,
    headers: new Headers(
      retryAfter === null ? {} : { "Retry-After": retryAfter }
    ),
    json: async () => {
      throw new SyntaxError("not json")
    },
  })
  const ok = (body: string) => ({
    status: 200,
    ok: true,
    text: async () => body,
  })

  it("retries a read after Retry-After and returns its result", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock
      .mockResolvedValueOnce(resp429("0"))
      .mockResolvedValueOnce(ok('{"n":1}'))
    const result = expect(
      t.call<{ n: number }>("list_all_folder_details")
    ).resolves.toEqual({ n: 1 })
    await vi.runAllTimersAsync()
    await result
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(t.getConnectionSnapshot()).toBe("connected")
  })

  it("backs off without Retry-After, and gives up with rate_limited after 3 retries", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue(resp429(null))
    const result = t.call("acp_list_agents")
    const settled = result.catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(500)
    expect(fetchMock).toHaveBeenCalledTimes(1) // 第一次至少等 1 秒
    await vi.runAllTimersAsync()
    const err = await settled
    expect(err).toMatchObject({ code: "rate_limited" })
    expect((err as { message: string }).message).not.toContain("HTTP 429")
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  // #3452：侧栏要自己告诉用户「被限流了、约 N 秒后重试」，不能让传输层悄悄
  // 等上一分半钟。传 rateLimitRetries: 0 时第一次 429 就抛，带上要等多久。
  it("rateLimitRetries: 0 throws on the first 429 with retryAfterMs", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue(resp429("30"))
    const result = t
      .call("list_all_conversations", {}, { rateLimitRetries: 0 })
      .catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(0)
    expect(await result).toMatchObject({
      code: "rate_limited",
      retryAfterMs: 30_000,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("still retries a read 3 times by default before reporting retryAfterMs", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue(resp429("1"))
    const result = t.call("list_all_conversations").catch((e: unknown) => e)
    await vi.runAllTimersAsync()
    expect(await result).toMatchObject({
      code: "rate_limited",
      retryAfterMs: 1_000,
    })
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it("does not retry a write, but still reports rate_limited", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue(resp429("0"))
    const result = t.call("create_folder_group").catch((e: unknown) => e)
    await vi.runAllTimersAsync()
    expect(await result).toMatchObject({ code: "rate_limited" })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  // 团队服务（cowork_team）限流时回 `{ error: { code, message } }`，message 是
  // 能直接给人看的原因，不能被换成通用的「请求太频繁」。
  it("keeps the server's own message from a JSON 429 body", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue({
      ...resp429("0"),
      json: async () => ({
        error: { code: "rate_limited", message: "留言太频繁，1 分钟后再试" },
      }),
    })
    const result = t.call("cowork_team", { op: "comment_add" })
    const settled = result.catch((e: unknown) => e)
    await vi.runAllTimersAsync()
    expect(await settled).toEqual({
      code: "rate_limited",
      message: "留言太频繁，1 分钟后再试",
      retryAfterMs: 0,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("keeps a flat { code, message } 429 body's message too", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue({
      ...resp429("0"),
      json: async () => ({ code: "rate_limited", message: "慢一点" }),
    })
    const result = t.call("create_folder_group").catch((e: unknown) => e)
    await vi.runAllTimersAsync()
    expect(await result).toEqual({
      code: "rate_limited",
      message: "慢一点",
      retryAfterMs: 0,
    })
  })
})

// #2466：门户前面的 nginx 回 403 / 429 时带 `{ error: { code, message } }`，
// message 是给人看的说明，错误提示要显示它，不显示 JSON 原文；没带说明
// （HTML 页、空的）时用看得懂的兜底文案。
describe("WebTransport.call when the server refuses with 403", () => {
  const resp403 = (json: () => Promise<unknown>) => ({
    status: 403,
    ok: false,
    headers: new Headers(),
    json,
  })

  afterEach(() => {
    document.documentElement.lang = ""
  })

  it("shows the server's message from a nested JSON 403 body", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue(
      resp403(async () => ({
        error: { code: "forbidden", message: "测试用的说明：地址被暂时封禁" },
      }))
    )
    const err = await t.call("list_all_folder_details").catch((e) => e)
    expect(toErrorMessage(err)).toBe("测试用的说明：地址被暂时封禁")
    expect(toErrorMessage(err)).not.toContain("{")
    // 403 不重试
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("says it may be blocked, and whom to ask, when a 403 has no explanation", async () => {
    document.documentElement.lang = "zh-CN"
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue(
      resp403(async () => {
        throw new SyntaxError("not json")
      })
    )
    const err = await t.call("list_all_folder_details").catch((e) => e)
    const text = toErrorMessage(err)
    expect(text).not.toContain("HTTP 403")
    expect(text).toContain("可能")
    expect(text).toContain("管理员")
  })

  it("leaves other statuses without a body as HTTP <status>", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue({
      status: 502,
      ok: false,
      headers: new Headers(),
      json: async () => {
        throw new SyntaxError("not json")
      },
    })
    const err = await t.call("list_all_folder_details").catch((e) => e)
    expect(err).toEqual({ code: "network_error", message: "HTTP 502" })
  })
})

describe("WebTransport.call 429 message shown to the user", () => {
  it("shows the server's message from a nested JSON 429 body once retries run out", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue({
      status: 429,
      ok: false,
      headers: new Headers({ "Retry-After": "0" }),
      json: async () => ({
        error: { code: "rate_limited", message: "测试用的说明：请求太频繁" },
      }),
    })
    const settled = t.call("list_all_folder_details").catch((e) => e)
    await vi.runAllTimersAsync()
    expect(toErrorMessage(await settled)).toBe("测试用的说明：请求太频繁")
  })

  it("falls back to 'too many requests' when a 429 has no explanation", async () => {
    document.documentElement.lang = "zh-CN"
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue({
      status: 429,
      ok: false,
      headers: new Headers({ "Retry-After": "0" }),
      json: async () => {
        throw new SyntaxError("not json")
      },
    })
    const settled = t.call("create_folder_group").catch((e) => e)
    await vi.runAllTimersAsync()
    expect(toErrorMessage(await settled)).toBe("请求太频繁，稍后自动重试。")
    document.documentElement.lang = ""
  })
})

// #1842 第 5 条：睡醒、长时间后台回来的兜底刷新。
describe("WebTransport wake fallback refresh", () => {
  let visibility: DocumentVisibilityState
  beforeEach(() => {
    visibility = "visible"
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    })
  })
  afterEach(() => {
    delete (document as { visibilityState?: unknown }).visibilityState
  })

  function setVisibility(next: DocumentVisibilityState) {
    visibility = next
    document.dispatchEvent(new Event("visibilitychange"))
  }

  function connectWithAttach() {
    const { t, ws } = connectReady()
    const onReconnect = vi.fn()
    t.onReconnect(onReconnect)
    t.eventStream().attach(
      "agent-connection",
      { sinceSeq: 7 },
      {
        onSnapshot: vi.fn(),
        onReplay: vi.fn(),
        onEvent: vi.fn(),
        onDetached: vi.fn(),
      }
    )
    return { t, ws, onReconnect }
  }

  function attachFrames(ws: MockWebSocket) {
    return ws.sent
      .map((text) => JSON.parse(text) as Record<string, unknown>)
      .filter((frame) => frame.action === "attach")
  }

  it("refreshes once and re-sends attaches with their cursor after 3 minutes hidden", async () => {
    const { ws, onReconnect } = connectWithAttach()
    expect(attachFrames(ws)).toHaveLength(1)

    setVisibility("hidden")
    await vi.advanceTimersByTimeAsync(3 * 60_000)
    expect(onReconnect).not.toHaveBeenCalled()
    setVisibility("visible")

    expect(onReconnect).toHaveBeenCalledTimes(1)
    expect(attachFrames(ws)).toHaveLength(2)
    expect(attachFrames(ws)[1].since_seq).toBe(7)
  })

  it("does not refresh after only 30 seconds hidden", async () => {
    const { ws, onReconnect } = connectWithAttach()
    setVisibility("hidden")
    await vi.advanceTimersByTimeAsync(30_000)
    setVisibility("visible")
    expect(onReconnect).not.toHaveBeenCalled()
    expect(attachFrames(ws)).toHaveLength(1)
  })

  it("refreshes once when the 30s timer jumps 10 minutes (the machine slept)", async () => {
    const { ws, onReconnect } = connectWithAttach()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(onReconnect).not.toHaveBeenCalled()

    vi.setSystemTime(Date.now() + 10 * 60_000)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(onReconnect).toHaveBeenCalledTimes(1)
    expect(attachFrames(ws)).toHaveLength(2)
  })

  it("refreshes once when coming back to the foreground and the timer both notice the same sleep", async () => {
    const { onReconnect } = connectWithAttach()
    setVisibility("hidden")
    vi.setSystemTime(Date.now() + 10 * 60_000)
    setVisibility("visible")
    expect(onReconnect).toHaveBeenCalledTimes(1)
    // 计时器醒来后的第一跳也看到隔了 10 分钟，两分钟内不再做。
    await vi.advanceTimersByTimeAsync(30_000)
    expect(onReconnect).toHaveBeenCalledTimes(1)
  })

  it("skips the fallback when a normal reconnect just refreshed", async () => {
    const { ws, onReconnect } = connectWithAttach()
    fetchMock.mockResolvedValue(ok200())
    setVisibility("hidden")
    vi.setSystemTime(Date.now() + 5 * 60_000)
    ws.drop()
    await vi.advanceTimersByTimeAsync(1_000)
    const next = lastWs()
    expect(next).not.toBe(ws)
    next.open()
    next.ready()
    expect(onReconnect).toHaveBeenCalledTimes(1)
    setVisibility("visible")
    expect(onReconnect).toHaveBeenCalledTimes(1)
  })

  it("does not start watching before the event socket is used", async () => {
    vi.clearAllTimers()
    const t = new WebTransport("http://localhost")
    expect(vi.getTimerCount()).toBe(0)
    t.destroy()
  })

  it("stops watching once destroyed", async () => {
    vi.clearAllTimers()
    const { t, ws, onReconnect } = connectWithAttach()
    t.destroy()
    expect(vi.getTimerCount()).toBe(0)
    setVisibility("hidden")
    vi.setSystemTime(Date.now() + 10 * 60_000)
    setVisibility("visible")
    await vi.advanceTimersByTimeAsync(60_000)
    expect(onReconnect).not.toHaveBeenCalled()
    expect(attachFrames(ws)).toHaveLength(1)
  })
})

// #1842 第 4 条：网页版心跳和假连接检测。
describe("WebTransport heartbeat", () => {
  let visibility: DocumentVisibilityState
  beforeEach(() => {
    visibility = "visible"
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    })
  })
  afterEach(() => {
    delete (document as { visibilityState?: unknown }).visibilityState
  })

  function setVisibility(next: DocumentVisibilityState) {
    visibility = next
    document.dispatchEvent(new Event("visibilitychange"))
  }

  function pings(ws: MockWebSocket) {
    return ws.sent.filter(
      (text) => (JSON.parse(text) as { action?: unknown }).action === "ping"
    )
  }

  it("pings every 25 seconds and stays connected while the server answers", async () => {
    const { t, ws } = connectReady()
    await vi.advanceTimersByTimeAsync(24_000)
    expect(pings(ws)).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(pings(ws)).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(pings(ws).length).toBeGreaterThanOrEqual(5)
    expect(t.getConnectionSnapshot()).toBe("connected")
    expect(ws.readyState).not.toBe(MockWebSocket.CLOSED)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("treats 10 silent seconds after a ping as a lost network and reconnects", async () => {
    const { t, ws } = connectReady()
    ws.answerPings = false
    fetchMock.mockReturnValue(new Promise(() => {})) // 探测一直没回
    await vi.advanceTimersByTimeAsync(25_000)
    expect(pings(ws)).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(9_000)
    expect(t.getConnectionSnapshot()).toBe("connected")

    await vi.advanceTimersByTimeAsync(1_000)
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
    expect(ws.readyState).toBe(MockWebSocket.CLOSED)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost/api/health")
  })

  it("any frame from the server counts as an answer", async () => {
    const { t, ws } = connectReady()
    ws.answerPings = false
    await vi.advanceTimersByTimeAsync(25_000)
    ws.onmessage?.({
      data: JSON.stringify({ channel: "some_event", payload: null }),
    })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(t.getConnectionSnapshot()).toBe("connected")
  })

  it("does not ping on a timer while the page is hidden, and pings at once when it comes back", async () => {
    const { ws } = connectReady()
    setVisibility("hidden")
    await vi.advanceTimersByTimeAsync(60_000)
    expect(pings(ws)).toHaveLength(0)

    setVisibility("visible")
    expect(pings(ws)).toHaveLength(1)
  })

  it("pings at once when the network comes back", () => {
    const { ws } = connectReady()
    window.dispatchEvent(new Event("online"))
    expect(pings(ws)).toHaveLength(1)
  })

  it("does not stack a wake ping on one still waiting for its answer", async () => {
    const { ws } = connectReady()
    ws.answerPings = false
    fetchMock.mockReturnValue(new Promise(() => {}))
    vi.setSystemTime(Date.now() + 10 * 60_000)
    await vi.advanceTimersByTimeAsync(24_000)
    expect(pings(ws)).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(6_000)
    // 25 秒那次常规心跳 + 30 秒睡醒检测那次不叠加：已有一个心跳在等回复。
    expect(pings(ws)).toHaveLength(1)
  })

  it("pings right away on a sleep-detected wake even before the regular beat", async () => {
    const { t, ws } = connectReady()
    ws.answerPings = false
    fetchMock.mockReturnValue(new Promise(() => {}))
    setVisibility("hidden")
    vi.setSystemTime(Date.now() + 10 * 60_000)
    setVisibility("visible")
    expect(pings(ws)).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
  })

  it("only judges a silent ping while connected", async () => {
    const { t, ws } = connectReady()
    ws.answerPings = false
    fetchMock.mockReturnValue(new Promise(() => {}))
    await vi.advanceTimersByTimeAsync(25_000)
    expect(pings(ws)).toHaveLength(1)
    // 等回复期间连接先断了：走正常的退避，不再因为心跳超时多探测一次。
    ws.drop()
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
    await vi.advanceTimersByTimeAsync(999)
    expect(fetchMock).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(9_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("stops pinging once destroyed", async () => {
    vi.clearAllTimers()
    const { t, ws } = connectReady()
    ws.answerPings = false
    t.destroy()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    setVisibility("hidden")
    setVisibility("visible")
    window.dispatchEvent(new Event("online"))
    expect(pings(ws)).toHaveLength(0)
  })

  it("destroy while a ping waits for its answer leaves no timer behind", async () => {
    const { t, ws } = connectReady()
    ws.answerPings = false
    await vi.advanceTimersByTimeAsync(25_000)
    expect(pings(ws)).toHaveLength(1)
    t.destroy()
    expect(vi.getTimerCount()).toBe(0)
  })
})
