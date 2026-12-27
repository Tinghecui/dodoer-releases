// ccr 页面内登录的接口层：后端回来的东西照不可信数据读；授权码只在请求体里。
import { beforeEach, describe, expect, it, vi } from "vitest"

const env = vi.hoisted(() => ({
  call: vi.fn(),
  team: vi.fn(),
}))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: env.call }),
  getActiveRemoteConnectionId: () => null,
}))
vi.mock("@/lib/cowork/team", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cowork/team")>()),
  callCoworkTeam: env.team,
}))

import {
  ccrAccountStatus,
  ccrLoginCancel,
  ccrLoginFinish,
  ccrLoginStart,
  ccrSessionPath,
  newCcrAttemptId,
  ccrSignOut,
  isCcrCodeShape,
  normalizeCcrAccount,
  normalizeCcrLoginReply,
  noteCcrLogin,
} from "./ccr-login"

const LINK =
  "https://relay.example.test/cai/oauth/authorize?client_id=c1&state=S1"
const CODE = "PASTED-CODE-abcdef0123456789#STATE-ONE-1234567890"

const STATES = [
  "replying",
  "awaiting",
  "background",
  "ongoing",
  "resuming",
  "idle",
]

beforeEach(() => {
  env.call.mockReset()
  env.team.mockReset()
  env.team.mockResolvedValue({})
})

describe("账户", () => {
  it("只取登录状态和邮箱、组织、套餐；多出来的字段不带", () => {
    const account = normalizeCcrAccount({
      supported: true,
      installed: true,
      loggedIn: true,
      accountKnown: true,
      email: "tester@example.test",
      orgName: "Test Org",
      subscriptionType: "max",
      pendingSecs: null,
      accessToken: "TOKEN-MARKER",
    })
    expect(account).toEqual({
      installed: true,
      loggedIn: true,
      accountKnown: true,
      email: "tester@example.test",
      orgName: "Test Org",
      subscriptionType: "max",
      pendingSecs: null,
      finishing: false,
      recent: [],
    })
    expect(JSON.stringify(account)).not.toContain("TOKEN-MARKER")
  })

  it("后端没有这个功能（老版本、被关掉、回的不是对象）：null", async () => {
    expect(normalizeCcrAccount(undefined)).toBeNull()
    expect(normalizeCcrAccount("x")).toBeNull()
    expect(normalizeCcrAccount({ installed: true })).toBeNull()
    expect(
      normalizeCcrAccount({ supported: false, installed: true })
    ).toBeNull()
    env.call.mockRejectedValueOnce(new Error("501"))
    expect(await ccrAccountStatus()).toBeNull()
  })

  it("没登录时不带账户字段；文字去控制字符、限长", () => {
    expect(
      normalizeCcrAccount({
        supported: true,
        loggedIn: false,
        email: "ghost@example.test",
      })?.email
    ).toBeNull()
    const account = normalizeCcrAccount({
      supported: true,
      loggedIn: true,
      email: "a\u0000b\u001b[31m@example.test",
      orgName: "x".repeat(500),
      subscriptionType: 7,
      pendingSecs: 99999,
    })
    expect(account?.email).toBe("a b [31m@example.test")
    expect(account?.orgName).toHaveLength(200)
    expect(account?.subscriptionType).toBeNull()
    expect(account?.pendingSecs).toBe(3600)
  })
})

describe("应答", () => {
  it("链接只认 https、不带用户名密码；别的不显示", () => {
    const ok = (authUrl: unknown) =>
      normalizeCcrLoginReply({ ok: true, handle: "h1", authUrl }).authUrl
    expect(ok(LINK)).toBe(LINK)
    for (const bad of [
      "http://relay.example.test/x",
      "javascript:alert(1)",
      "https://user:pw@relay.example.test/x",
      "https://relay.example.test/a b",
      `https://relay.example.test/${"a".repeat(3000)}`,
      42,
      null,
    ]) {
      expect(ok(bad), String(bad)).toBeNull()
    }
    // 没成的应答里就算带了链接也不要
    expect(
      normalizeCcrLoginReply({ ok: false, error: "bad_host", authUrl: LINK })
        .authUrl
    ).toBeNull()
  })

  it("不认识的分类、乱的应答、请求没到：都算 failed，不带原文", async () => {
    expect(normalizeCcrLoginReply({ ok: false, error: "weird" }).error).toBe(
      "failed"
    )
    expect(normalizeCcrLoginReply("boom").error).toBe("failed")
    env.call.mockRejectedValueOnce(new Error("secret detail from the server"))
    const reply = await ccrLoginStart()
    expect(reply).toMatchObject({ ok: false, error: "failed" })
    expect(JSON.stringify(reply)).not.toContain("secret detail")
  })

  it("挡住操作的会话：标题限长，最多 50 个", () => {
    const reply = normalizeCcrLoginReply({
      ok: false,
      error: "sessions_busy",
      sessions: [
        { conversationId: 3, title: "修登录页", state: "background" },
        { conversationId: "x", title: 9, state: "nonsense" },
        ...Array.from({ length: 80 }, () => ({ title: "t".repeat(999) })),
      ],
    })
    expect(reply.sessions).toHaveLength(50)
    expect(reply.sessions[0]).toEqual({
      conversationId: 3,
      title: "修登录页",
      state: "background",
      folder: null,
      openedAt: null,
      link: null,
    })
    expect(reply.sessions[1]).toEqual({
      conversationId: null,
      title: null,
      // 不认识的状态当成正在回复：宁可不让换
      state: "replying",
      folder: null,
      openedAt: null,
      link: null,
    })
    expect(reply.sessions[2].title).toHaveLength(200)
    expect(reply.sessions[2].state).toBe("replying")
    const states = normalizeCcrLoginReply({
      ok: false,
      error: "sessions_idle",
      sessions: STATES.map((state) => ({ state })),
    }).sessions.map((session) => session.state)
    expect(states).toEqual(STATES)
  })

  it("新加的两种分类认得；请求本身没到和后端说没成分得开", async () => {
    for (const error of ["rate_limited", "cancelled"]) {
      expect(normalizeCcrLoginReply({ ok: false, error }).error).toBe(error)
    }
    env.call.mockResolvedValueOnce({ ok: false, error: "failed" })
    expect((await ccrLoginFinish("h", "c")).lost).toBe(false)
    env.call.mockRejectedValueOnce(new Error("Request timed out"))
    const lost = await ccrLoginFinish("h", "c")
    expect(lost).toMatchObject({ ok: false, error: "failed", lost: true })
    expect(JSON.stringify(lost)).not.toContain("timed out")
  })

  it("账户里带着：正在完成的有没有、最近几次的结果；乱的丢掉，最多 8 个", () => {
    const base = { supported: true, installed: true, loggedIn: true }
    expect(normalizeCcrAccount(base)).toMatchObject({
      finishing: false,
      recent: [],
    })
    expect(normalizeCcrAccount({ ...base, finishing: "yes" })?.finishing).toBe(
      false
    )
    expect(normalizeCcrAccount({ ...base, finishing: true })?.finishing).toBe(
      true
    )
    expect(
      normalizeCcrAccount({
        ...base,
        recent: [
          { handle: "h1", error: null },
          { handle: "h2", error: "rejected" },
          // 不认识的原因：没成，归到 failed，不能当成成了
          { handle: "h3", error: "weird" },
          { handle: "h4", error: 7 },
          { handle: "h5" },
          { handle: 9, error: null },
          "junk",
        ],
      })?.recent
    ).toEqual([
      { handle: "h1", error: null },
      { handle: "h2", error: "rejected" },
      { handle: "h3", error: "failed" },
      { handle: "h4", error: "failed" },
      { handle: "h5", error: "failed" },
    ])
    expect(normalizeCcrAccount({ ...base, recent: "h1" })?.recent).toEqual([])
    const many = Array.from({ length: 20 }, (_, i) => ({
      handle: `h${i}`,
      error: null,
    }))
    // 新的在后：留后面的
    expect(
      normalizeCcrAccount({ ...base, recent: many })?.recent.map(
        (attempt) => attempt.handle
      )
    ).toEqual(many.slice(-8).map((attempt) => attempt.handle))
  })

  it("会话带着在哪个文件夹、什么时候开的、怎么点过去；不全的链接不要", () => {
    const one = (session: Record<string, unknown>) =>
      normalizeCcrLoginReply({
        ok: false,
        error: "sessions_idle",
        sessions: [session],
      }).sessions[0]
    const link = { folderId: 3, conversationId: 7, agentType: "claude_code" }
    expect(
      one({
        conversationId: 7,
        state: "resuming",
        folder: "demo\u0007app",
        openedAt: 1_700_000_000_000,
        link: { ...link, extra: "x" },
      })
    ).toEqual({
      conversationId: 7,
      title: null,
      state: "resuming",
      folder: "demo app",
      openedAt: 1_700_000_000_000,
      link,
    })
    for (const bad of [
      null,
      "x",
      { ...link, folderId: "3" },
      { ...link, folderId: 1.5 },
      { ...link, conversationId: null },
      { ...link, agentType: "a&b=c" },
      { ...link, agentType: 5 },
    ]) {
      expect(one({ link: bad }).link, JSON.stringify(bad)).toBeNull()
    }
    for (const bad of [null, "x", -1, 0, Infinity, 9e15]) {
      expect(one({ openedAt: bad }).openedAt, String(bad)).toBeNull()
    }
    expect(ccrSessionPath(link)).toBe(
      "/workspace?folderId=3&conversationId=7&agent=claude_code"
    )
  })
})

describe("发出去的请求", () => {
  it("开始、完成、取消、退出：命令名和参数", async () => {
    env.call.mockResolvedValue({ ok: true })
    await ccrLoginStart()
    expect(env.call).toHaveBeenLastCalledWith("ccr_login_start", {
      disconnectIdle: false,
    })
    await ccrLoginStart({ idle: true, resuming: false })
    expect(env.call).toHaveBeenLastCalledWith("ccr_login_start", {
      disconnectIdle: true,
    })
    // 页面给这一次起的编号跟着开始的请求走
    await ccrLoginStart(undefined, "attempt-0001")
    expect(env.call).toHaveBeenLastCalledWith("ccr_login_start", {
      disconnectIdle: false,
      attempt: "attempt-0001",
    })
    // 完成、退出：等的时间比后端最长的时间长（默认 60 秒不够）
    await ccrLoginFinish("h1", `  ${CODE}\n`)
    expect(env.call).toHaveBeenLastCalledWith(
      "ccr_login_finish",
      { handle: "h1", code: CODE, disconnectIdle: false },
      { timeoutMs: 150_000 }
    )
    await ccrLoginFinish("h1", CODE, { idle: true, resuming: false })
    expect(env.call).toHaveBeenLastCalledWith(
      "ccr_login_finish",
      { handle: "h1", code: CODE, disconnectIdle: true },
      { timeoutMs: 150_000 }
    )
    // 取消：页面正在关也要送得出去
    await ccrLoginCancel({ handle: "h1" })
    expect(env.call).toHaveBeenLastCalledWith(
      "ccr_login_cancel",
      { handle: "h1" },
      { keepalive: true }
    )
    // 只取消自己开的那一次：带编号，不带句柄
    await ccrLoginCancel({ attempt: "attempt-0001" })
    expect(env.call).toHaveBeenLastCalledWith(
      "ccr_login_cancel",
      { attempt: "attempt-0001" },
      { keepalive: true }
    )
    // 用户点「取消那一次」：明说是现在这一次（什么都不带后端回 400）
    await ccrLoginCancel()
    expect(env.call).toHaveBeenLastCalledWith(
      "ccr_login_cancel",
      { current: true },
      { keepalive: true }
    )
    // 编号：随机、每次不同、后端认的形状（字母数字，8 到 100 个）
    const ids = [newCcrAttemptId(), newCcrAttemptId()]
    expect(ids[0]).not.toBe(ids[1])
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/)
    await ccrSignOut({ idle: true, resuming: false })
    expect(env.call).toHaveBeenLastCalledWith(
      "ccr_sign_out",
      { disconnectIdle: true },
      { timeoutMs: 120_000 }
    )
    // 名单里有等自动续跑的、用户确认过：单独带一样
    await ccrSignOut({ idle: false, resuming: true })
    expect(env.call).toHaveBeenLastCalledWith(
      "ccr_sign_out",
      { disconnectIdle: false, disconnectResuming: true },
      { timeoutMs: 120_000 }
    )
  })

  it("授权码的样子：长度和字符", () => {
    expect(isCcrCodeShape(CODE)).toBe(true)
    expect(isCcrCodeShape(`  ${CODE}  `)).toBe(true)
    for (const bad of [
      "",
      "short",
      "has space 1234567",
      "a;b;c;d;e;f;g;h",
      "授权码授权码授权码授权码",
    ]) {
      expect(isCcrCodeShape(bad), bad).toBe(false)
    }
    expect(isCcrCodeShape("a".repeat(2049))).toBe(false)
  })

  it("审计只报事件名：没有邮箱、授权码、链接；记不上不出声", async () => {
    noteCcrLogin("login")
    expect(env.team).toHaveBeenLastCalledWith("ccr_login_note", {
      event: "login",
    })
    env.team.mockRejectedValueOnce(new Error("unknown op"))
    expect(() => noteCcrLogin("logout")).not.toThrow()
    await Promise.resolve()
    expect(env.team).toHaveBeenLastCalledWith("ccr_login_note", {
      event: "logout",
    })
  })
})
