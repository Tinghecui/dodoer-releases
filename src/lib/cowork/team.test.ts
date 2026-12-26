import { renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const env = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: env.call }),
}))
const tel = vi.hoisted(() => ({ reportError: vi.fn() }))
vi.mock("@/lib/telemetry", () => ({ reportError: tel.reportError }))

import { teamInboxMode, useCoworkTeamStore } from "@/stores/cowork-team-store"
import {
  COWORK_TEAM_COMMAND,
  CoworkTeamError,
  TEAM_PROBE_MS,
  TEAM_PROBE_RETRY_MS,
  TEAM_PROJECT_ACCEPT_TIMEOUT_MS,
  TEAM_SUMMARY_MS,
  normalizeTeamComments,
  normalizeTeamEntries,
  normalizeTeamHandoffs,
  normalizeTeamShared,
  normalizeTeamSummary,
  normalizeTeamView,
  probeCoworkTeam,
  refreshCoworkTeamSummary,
  resetCoworkTeamForTests,
  startCoworkTeamPolling,
  normalizeTeamShares,
  normalizeTeamStatus,
  normalizeTeamTargets,
  teamCommentAdd,
  teamCommentDelete,
  teamCommentForwarded,
  teamCommentsSeen,
  teamEntries,
  teamGroupInviteAccept,
  teamGroupInviteDecline,
  teamGroupNoticeDismiss,
  teamHandoffs,
  teamProjectInviteAccept,
  teamProjectInviteDecline,
  teamInboxSeen,
  isUnknownTeamOpError,
  teamSearch,
  teamSessionId,
  teamStateLabelKey,
  teamShare,
  teamShared,
  teamShares,
  teamTargets,
  teamUnshare,
  teamView,
  toCoworkTeamError,
  useCoworkTeamPolling,
} from "./team"
import { TEAM_CONTRACT_FIXTURE } from "./team-contract.fixture"

const STATUS = {
  applicable: true,
  enabled: true,
  me: { name: "alice", label: "爱丽丝" },
  leaderOf: [{ id: "1", name: "前端组" }],
  portalUrl: "https://portal.example.com",
}

const SUMMARY = {
  sharedNew: 2,
  commentUnread: {
    total: 3,
    sessions: [
      {
        owner: "alice",
        ownerLabel: "爱丽丝",
        id: "12",
        title: "修登录",
        mine: true,
        count: 3,
      },
    ],
  },
  groupNotices: [{ id: "3", groupName: "前端组", leaders: ["鲍勃"] }],
  groupInvites: [],
  projectInvites: [],
}

/** 假的命令层：按 op 回答。 */
function answer(byOp: Record<string, unknown | (() => unknown)>) {
  env.call.mockImplementation(
    async (command: string, args: Record<string, unknown>) => {
      expect(command).toBe(COWORK_TEAM_COMMAND)
      const reply = byOp[String(args.op)]
      if (reply === undefined)
        throw { error: { code: "invalid", message: "no op" } }
      return typeof reply === "function" ? (reply as () => unknown)() : reply
    }
  )
}

const ops = () =>
  env.call.mock.calls.map(([, args]) => (args as { op: string }).op)

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  })
  document.dispatchEvent(new Event("visibilitychange"))
}

beforeEach(() => {
  env.call.mockReset()
  tel.reportError.mockReset()
  resetCoworkTeamForTests()
  setVisibility("visible")
})

afterEach(() => {
  resetCoworkTeamForTests()
  vi.useRealTimers()
})

describe("我是谁（#2461）：探测 status 时记下身份", () => {
  it("团队功能可用时记下显示名、用户名和管理员标记", async () => {
    answer({ status: { ...STATUS, admin: true } })
    expect(await probeCoworkTeam()).toBe(true)
    expect(useCoworkTeamStore.getState().identity).toEqual({
      name: "alice",
      label: "爱丽丝",
      admin: true,
    })
  })

  it("个人模式（applicable 为假）团队功能不可用，身份照样拿得到，status 也存着（抢先版 G）", async () => {
    answer({ status: { ...STATUS, applicable: false } })
    expect(await probeCoworkTeam()).toBe(false)
    const s = useCoworkTeamStore.getState()
    expect(s.available).toBe(false)
    expect(s.status?.applicable).toBe(false)
    expect(s.probeFailure).toEqual({ reason: "not_applicable" })
    expect(s.identity).toEqual({ name: "alice", label: "爱丽丝", admin: false })
  })

  it("服务器回 501、回 signedOut、从没探通过时请求失败：没有身份", async () => {
    answer({ status: STATUS })
    await probeCoworkTeam()
    expect(useCoworkTeamStore.getState().identity).not.toBeNull()

    env.call.mockRejectedValue({
      error: { code: "not_implemented", message: "501" },
    })
    await probeCoworkTeam()
    expect(useCoworkTeamStore.getState().identity).toBeNull()

    answer({ status: STATUS })
    await probeCoworkTeam()
    answer({ status: { signedOut: true } })
    await probeCoworkTeam()
    expect(useCoworkTeamStore.getState().identity).toBeNull()

    resetCoworkTeamForTests()
    env.call.mockRejectedValue(new Error("network down"))
    await probeCoworkTeam()
    expect(useCoworkTeamStore.getState().probed).toBe(true)
    expect(useCoworkTeamStore.getState().identity).toBeNull()
  })

  it("探通过以后 status 偶尔调不通（网络抖动）：留着上一次的名字，下次调通再更新", async () => {
    answer({ status: STATUS })
    await probeCoworkTeam()
    env.call.mockRejectedValue(new Error("network down"))
    await probeCoworkTeam()
    expect(useCoworkTeamStore.getState().identity).toEqual({
      name: "alice",
      label: "爱丽丝",
      admin: false,
    })

    answer({ status: { ...STATUS, me: { name: "alice", label: "艾丽" } } })
    await probeCoworkTeam()
    expect(useCoworkTeamStore.getState().identity?.label).toBe("艾丽")
  })

  it("别的命令收到 signedOut（门户会话过期）马上清掉上一次的名字", async () => {
    answer({ status: STATUS, targets: { signedOut: true } })
    await probeCoworkTeam()
    expect(useCoworkTeamStore.getState().identity?.name).toBe("alice")
    await expect(teamTargets()).rejects.toMatchObject({ code: "signed_out" })
    expect(useCoworkTeamStore.getState().identity).toBeNull()
  })

  it("同时探两次只发一次 status", async () => {
    answer({ status: STATUS })
    const [a, b] = await Promise.all([probeCoworkTeam(), probeCoworkTeam()])
    expect([a, b]).toEqual([true, true])
    expect(ops()).toEqual(["status"])
  })
})

describe("团队功能可不可用（status）", () => {
  it("命令不存在：服务器回 501", async () => {
    env.call.mockRejectedValue({
      code: "not_implemented",
      message: "API endpoint 'cowork_team' is not available in web mode",
    })
    expect(await probeCoworkTeam()).toBe(false)
    expect(useCoworkTeamStore.getState().available).toBe(false)
    expect(useCoworkTeamStore.getState().probed).toBe(true)
  })

  it("命令不存在：本机桌面调用失败", async () => {
    env.call.mockRejectedValue("Command cowork_team not found")
    expect(await probeCoworkTeam()).toBe(false)
    expect(useCoworkTeamStore.getState().available).toBe(false)
  })

  it("signedOut", async () => {
    answer({ status: { signedOut: true } })
    expect(await probeCoworkTeam()).toBe(false)
    expect(useCoworkTeamStore.getState().available).toBe(false)
  })

  it("applicable 为 false", async () => {
    answer({ status: { ...STATUS, applicable: false } })
    expect(await probeCoworkTeam()).toBe(false)
    expect(useCoworkTeamStore.getState().available).toBe(false)
  })

  it("enabled 为 false", async () => {
    answer({ status: { ...STATUS, enabled: false } })
    expect(await probeCoworkTeam()).toBe(false)
    expect(useCoworkTeamStore.getState().available).toBe(false)
  })

  it("可用时把 status 的结果存进全局 store", async () => {
    answer({ status: { ...STATUS, extra: "忽略" } })
    expect(await probeCoworkTeam()).toBe(true)
    const state = useCoworkTeamStore.getState()
    expect(state.available).toBe(true)
    expect(state.status).toEqual({ ...STATUS, admin: false, capabilities: [] })
    expect(env.call).toHaveBeenCalledWith(COWORK_TEAM_COMMAND, { op: "status" })
  })

  it("admin：只有 === true 才算兼管理员，老服务器不回时为假（#1882）", () => {
    expect(normalizeTeamStatus(STATUS).admin).toBe(false)
    expect(normalizeTeamStatus({ ...STATUS, admin: true }).admin).toBe(true)
    expect(normalizeTeamStatus({ ...STATUS, admin: "true" }).admin).toBe(false)
    expect(normalizeTeamStatus({ ...STATUS, admin: 1 }).admin).toBe(false)
  })

  it("可用之后再变成不可用：清掉 status 和 summary", async () => {
    answer({ status: STATUS })
    await probeCoworkTeam()
    useCoworkTeamStore.getState().setSummary(normalizeTeamSummary(SUMMARY))
    answer({ status: { signedOut: true } })
    await probeCoworkTeam()
    const state = useCoworkTeamStore.getState()
    expect(state.status).toBeNull()
    expect(state.summary).toBeNull()
  })
})

describe("探测失败的原因（#2172）", () => {
  let warn: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  })
  afterEach(() => {
    warn.mockRestore()
  })

  const failure = () => useCoworkTeamStore.getState().probeFailure

  it("调用失败：记下错误码", async () => {
    env.call.mockRejectedValue({
      code: "not_implemented",
      message: "API endpoint 'cowork_team' is not available in web mode",
    })
    await probeCoworkTeam()
    expect(failure()).toEqual({
      reason: "call_failed",
      code: "not_implemented",
    })
  })

  it("本机桌面没有这条命令：调用失败，错误码是 unknown", async () => {
    env.call.mockRejectedValue("Command cowork_team not found")
    await probeCoworkTeam()
    expect(failure()).toEqual({ reason: "call_failed", code: "unknown" })
  })

  it("signedOut、applicable 为假、enabled 为假、没回是谁各记各的", async () => {
    answer({ status: { signedOut: true } })
    await probeCoworkTeam()
    expect(failure()).toEqual({ reason: "signed_out" })
    answer({ status: { ...STATUS, applicable: false } })
    await probeCoworkTeam()
    expect(failure()).toEqual({ reason: "not_applicable" })
    answer({ status: { ...STATUS, enabled: false } })
    await probeCoworkTeam()
    expect(failure()).toEqual({ reason: "disabled" })
    answer({ status: { ...STATUS, me: { name: "", label: "" } } })
    await probeCoworkTeam()
    expect(failure()).toEqual({ reason: "no_user" })
  })

  it("可用时清掉原因；别的命令收到 signedOut 收起入口时不改原因", async () => {
    answer({ status: { signedOut: true } })
    await probeCoworkTeam()
    answer({ status: STATUS })
    await probeCoworkTeam()
    expect(failure()).toBeNull()
    useCoworkTeamStore.getState().markUnavailable()
    expect(failure()).toBeNull()
  })

  it("控制台和遥测各记一条：只带原因和错误码，不带服务端原文", async () => {
    env.call.mockRejectedValue({
      code: "forbidden",
      message: "secret-token-abc 不该出现在日志里",
    })
    await probeCoworkTeam()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0].join(" "))).toContain("call_failed")
    expect(String(warn.mock.calls[0].join(" "))).toContain("forbidden")
    expect(tel.reportError).toHaveBeenCalledTimes(1)
    const [error, context] = tel.reportError.mock.calls[0]
    expect(context).toEqual({ reason: "call_failed", code: "forbidden" })
    const logged = JSON.stringify([warn.mock.calls, String(error), context])
    expect(logged).not.toContain("secret-token-abc")
  })

  it("同一种原因只在变化时记一次，不会每 10 分钟刷一条", async () => {
    vi.useFakeTimers()
    answer({ status: { signedOut: true } })
    const stop = startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS * 3)
    expect(ops().filter((op) => op === "status").length).toBe(4)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(tel.reportError).toHaveBeenCalledTimes(1)

    // 换了原因：再记一次。
    answer({ status: { ...STATUS, enabled: false } })
    await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(tel.reportError).toHaveBeenCalledTimes(2)
    expect(tel.reportError.mock.calls[1][1]).toEqual({ reason: "disabled" })
    stop()
  })

  it("可用之后再失败，同一种原因重新记一次", async () => {
    answer({ status: { signedOut: true } })
    await probeCoworkTeam()
    answer({ status: STATUS })
    await probeCoworkTeam()
    answer({ status: { signedOut: true } })
    await probeCoworkTeam()
    expect(warn).toHaveBeenCalledTimes(2)
    expect(tel.reportError).toHaveBeenCalledTimes(2)
  })
})

describe("探测和 summary 轮询", () => {
  it("不可用时不发 summary，每 10 分钟再探一次 status", async () => {
    vi.useFakeTimers()
    env.call.mockRejectedValue({ code: "not_implemented", message: "" })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(0)
    expect(ops()).toEqual(["status"])
    await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS - 1)
    expect(ops()).toEqual(["status"])
    await vi.advanceTimersByTimeAsync(1)
    expect(ops()).toEqual(["status", "status"])
    await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS * 3)
    expect(ops().every((op) => op === "status")).toBe(true)
  })

  it("hook 关着（enabled 为假）什么都不发", async () => {
    vi.useFakeTimers()
    answer({ status: STATUS, summary: SUMMARY })
    renderHook(() => useCoworkTeamPolling(false))
    await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS * 2)
    expect(env.call).not.toHaveBeenCalled()
  })

  it("可用时马上拉 summary 存进 store，之后每 TEAM_SUMMARY_MS 一次", async () => {
    vi.useFakeTimers()
    answer({ status: STATUS, summary: SUMMARY })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(0)
    expect(ops()).toEqual(["status", "summary"])
    expect(useCoworkTeamStore.getState().summary).toEqual(SUMMARY)
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS - 1)
    expect(ops()).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(ops()).toEqual(["status", "summary", "summary"])
  })

  it("页面不可见时不调 summary，回到前台补一次", async () => {
    vi.useFakeTimers()
    answer({ status: STATUS, summary: SUMMARY })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(0)
    expect(ops()).toEqual(["status", "summary"])
    setVisibility("hidden")
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS * 5)
    expect(ops()).toEqual(["status", "summary"])
    setVisibility("visible")
    await vi.advanceTimersByTimeAsync(0)
    expect(ops()).toEqual(["status", "summary", "summary"])
    // 回到前台后照常每 60 秒一次，不因为切换多发。
    setVisibility("visible")
    await vi.advanceTimersByTimeAsync(0)
    expect(ops()).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
    expect(ops()).toHaveLength(4)
  })

  it("summary 收到 signedOut：立刻停掉轮询、收起入口，10 分钟后才再探", async () => {
    vi.useFakeTimers()
    let signedOut = false
    answer({
      status: () => (signedOut ? { signedOut: true } : STATUS),
      summary: () => (signedOut ? { signedOut: true } : SUMMARY),
    })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(0)
    signedOut = true
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
    expect(ops()).toEqual(["status", "summary", "summary"])
    expect(useCoworkTeamStore.getState().available).toBe(false)
    expect(useCoworkTeamStore.getState().summary).toBeNull()
    // 切到前台也不补发。
    setVisibility("hidden")
    setVisibility("visible")
    await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS - 1)
    expect(ops()).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(ops()).toEqual(["status", "summary", "summary", "status"])
    // 还是 signedOut：不拉 summary，接着等 10 分钟。
    await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS - 1)
    expect(ops()).toHaveLength(4)
  })

  it("summary 回 sharing_disabled（老控制面关了开关）：马上重探一次，收起入口，回到每 10 分钟探测", async () => {
    vi.useFakeTimers()
    let off = false
    answer({
      status: () => ({ ...STATUS, enabled: !off }),
      summary: () => {
        if (off)
          throw { error: { code: "sharing_disabled", message: "已关闭" } }
        return SUMMARY
      },
    })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(0)
    off = true
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
    const s = useCoworkTeamStore.getState()
    expect(s.available).toBe(false)
    expect(teamInboxMode(s)).toBeNull()
    expect(ops()).toEqual(["status", "summary", "summary", "status"])
    await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS - 1)
    expect(ops()).toEqual(["status", "summary", "summary", "status"])
  })

  it("summary 偶尔失败（网络）：保留旧数据，下次照常", async () => {
    vi.useFakeTimers()
    let fail = false
    answer({
      status: STATUS,
      summary: () => {
        if (fail) throw new Error("Request timed out")
        return SUMMARY
      },
    })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(0)
    fail = true
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
    expect(useCoworkTeamStore.getState().available).toBe(true)
    expect(useCoworkTeamStore.getState().summary).toEqual(SUMMARY)
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
    expect(ops()).toEqual(["status", "summary", "summary", "summary"])
  })

  it("可用期间也每 10 分钟重新探一次 status，变了就更新 store", async () => {
    vi.useFakeTimers()
    let status: unknown = STATUS
    answer({ status: () => status, summary: SUMMARY })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(0)
    expect(ops()).toEqual(["status", "summary"])
    // 期间不再是组长了。
    status = { ...STATUS, leaderOf: [] }
    await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS - 1)
    expect(ops().filter((op) => op === "status")).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(ops().filter((op) => op === "status")).toHaveLength(2)
    expect(useCoworkTeamStore.getState().status?.leaderOf).toEqual([])
    expect(useCoworkTeamStore.getState().available).toBe(true)
    // 再过 10 分钟，探到 signedOut：收起入口，不再拉 summary。
    status = { signedOut: true }
    await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS)
    expect(ops().filter((op) => op === "status")).toHaveLength(3)
    expect(useCoworkTeamStore.getState().available).toBe(false)
    const n = ops().length
    expect(ops()[n - 1]).toBe("status")
    await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS - 1)
    expect(ops()).toHaveLength(n)
  })

  it("summary 每次要 10 秒才回来：重新探 status 仍在 10 分钟整到点，不被推迟", async () => {
    vi.useFakeTimers()
    answer({
      status: STATUS,
      summary: () =>
        new Promise((resolve) => setTimeout(() => resolve(SUMMARY), 10_000)),
    })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(0)
    expect(ops()).toEqual(["status", "summary"])
    await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS - 1)
    expect(ops().filter((op) => op === "status")).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(ops().filter((op) => op === "status")).toHaveLength(2)
    // 两次探测之间 summary 照旧每 60 秒一次，不因为探测多拉。
    expect(ops().filter((op) => op === "summary").length).toBeLessThanOrEqual(
      TEAM_PROBE_MS / TEAM_SUMMARY_MS
    )
  })

  it("回到前台补取时取消原来到期的定时器，不重复拉", async () => {
    vi.useFakeTimers()
    // summary 要 10 毫秒才回来，好让原来的定时器在请求途中到点。
    answer({
      status: STATUS,
      summary: () =>
        new Promise((resolve) => setTimeout(() => resolve(SUMMARY), 10)),
    })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(10)
    expect(ops()).toEqual(["status", "summary"])
    // 下一次 summary 已经到期、定时器还差 1 毫秒没跑时切回前台。
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS - 1)
    vi.setSystemTime(Date.now() + 2)
    setVisibility("visible")
    await vi.advanceTimersByTimeAsync(0)
    expect(ops()).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(10)
    expect(ops()).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS - 20)
    expect(ops()).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(20)
    expect(ops()).toHaveLength(4)
  })

  it("别的命令收到 signedOut：报错、收起入口、停掉 summary，10 分钟后才再探", async () => {
    vi.useFakeTimers()
    let signedOut = false
    answer({
      status: () => (signedOut ? { signedOut: true } : STATUS),
      summary: () => (signedOut ? { signedOut: true } : SUMMARY),
      shares: () =>
        signedOut ? { signedOut: true } : { id: "12", shares: [] },
    })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(0)
    expect(ops()).toEqual(["status", "summary"])
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS / 2)
    signedOut = true
    const err = await teamShares("12").catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CoworkTeamError)
    expect((err as CoworkTeamError).code).toBe("signed_out")
    expect(useCoworkTeamStore.getState().available).toBe(false)
    expect(useCoworkTeamStore.getState().summary).toBeNull()
    // 原来排着的 summary 不再发；切回前台也不补。
    setVisibility("hidden")
    setVisibility("visible")
    await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS - 1)
    expect(ops()).toEqual(["status", "summary", "shares"])
    await vi.advanceTimersByTimeAsync(1)
    expect(ops()).toEqual(["status", "summary", "shares", "status"])
  })

  it("别的命令收到 signedOut 时 summary 正在途中：回来以后也不再接着拉", async () => {
    vi.useFakeTimers()
    let signedOut = false
    answer({
      status: STATUS,
      summary: () =>
        new Promise((resolve) => setTimeout(() => resolve(SUMMARY), 10)),
      targets: () => (signedOut ? { signedOut: true } : { users: [] }),
    })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(10)
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
    // 第二次 summary 在途中，这时别的命令发现登录过期。
    expect(ops()).toEqual(["status", "summary", "summary"])
    signedOut = true
    await expect(teamTargets()).rejects.toMatchObject({ code: "signed_out" })
    await vi.advanceTimersByTimeAsync(10)
    expect(useCoworkTeamStore.getState().available).toBe(false)
    expect(useCoworkTeamStore.getState().summary).toBeNull()
    await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS - 20)
    expect(ops()).toEqual(["status", "summary", "summary", "targets"])
  })

  it("新留言数最多落后 30 秒：summary 每 30 秒拉一次（#2095）", () => {
    expect(TEAM_SUMMARY_MS).toBeGreaterThanOrEqual(20_000)
    expect(TEAM_SUMMARY_MS).toBeLessThanOrEqual(30_000)
  })

  it("切回窗口（focus）时没到点也马上补拉一次，5 秒内连着切只拉一次（#2095）", async () => {
    vi.useFakeTimers()
    answer({ status: STATUS, summary: SUMMARY })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(0)
    expect(ops()).toEqual(["status", "summary"])
    // 上次拉完才 3 秒：不补，免得来回切窗口刷请求。
    await vi.advanceTimersByTimeAsync(3_000)
    window.dispatchEvent(new Event("focus"))
    await vi.advanceTimersByTimeAsync(0)
    expect(ops()).toHaveLength(2)
    // 过了 10 秒（离下次定时还早）切回来：马上补拉。
    await vi.advanceTimersByTimeAsync(7_000)
    window.dispatchEvent(new Event("focus"))
    await vi.advanceTimersByTimeAsync(0)
    expect(ops()).toEqual(["status", "summary", "summary"])
    // 紧接着又切一次：5 秒内只拉一次。
    await vi.advanceTimersByTimeAsync(1_000)
    window.dispatchEvent(new Event("focus"))
    await vi.advanceTimersByTimeAsync(0)
    expect(ops()).toHaveLength(3)
    // 补拉之后的定时从补拉那一刻重新算，不会紧跟着再拉一次。
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS - 1_001)
    expect(ops()).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(ops()).toHaveLength(4)
  })

  it("标签页切回前台（visibilitychange）时没到点也马上补拉（#2095）", async () => {
    vi.useFakeTimers()
    answer({ status: STATUS, summary: SUMMARY })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(0)
    setVisibility("hidden")
    await vi.advanceTimersByTimeAsync(10_000)
    setVisibility("visible")
    await vi.advanceTimersByTimeAsync(0)
    expect(ops()).toEqual(["status", "summary", "summary"])
  })

  it("切回窗口时团队功能不可用：不补拉 summary（#2095）", async () => {
    vi.useFakeTimers()
    env.call.mockRejectedValue({ code: "not_implemented", message: "" })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(10_000)
    window.dispatchEvent(new Event("focus"))
    await vi.advanceTimersByTimeAsync(0)
    expect(ops()).toEqual(["status"])
  })

  it("探测因网络失败（#3026）：很快退避重试，恢复后入口自己回来", async () => {
    vi.useFakeTimers()
    let offline = true
    answer({
      status: () => {
        if (offline) throw new TypeError("Failed to fetch")
        return STATUS
      },
      summary: SUMMARY,
    })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(0)
    expect(useCoworkTeamStore.getState().available).toBe(false)
    offline = false
    await vi.advanceTimersByTimeAsync(30_000)
    expect(useCoworkTeamStore.getState().available).toBe(true)
    expect(ops().slice(-1)).toEqual(["summary"])
  })

  it("探测因网络失败：退避间隔逐次加长，封顶 10 分钟", async () => {
    vi.useFakeTimers()
    env.call.mockRejectedValue(new TypeError("Failed to fetch"))
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(0)
    expect(ops()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(ops()).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(ops()).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(ops()).toHaveLength(4)
    // 一小时里最多探十几次，不会一直密集重试。
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(ops().length).toBeLessThan(20)
    const n = ops().length
    await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS - 1)
    expect(ops().length).toBeLessThanOrEqual(n + 1)
  })

  it("探测因网络失败后网络恢复（online）：马上再探一次", async () => {
    vi.useFakeTimers()
    let offline = true
    answer({
      status: () => {
        if (offline) throw new TypeError("Failed to fetch")
        return STATUS
      },
      summary: SUMMARY,
    })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(6_000)
    offline = false
    window.dispatchEvent(new Event("online"))
    await vi.advanceTimersByTimeAsync(0)
    expect(ops()).toEqual(["status", "status", "summary"])
    expect(useCoworkTeamStore.getState().available).toBe(true)
  })

  it("探测因网络失败后切回窗口：马上再探一次", async () => {
    vi.useFakeTimers()
    let offline = true
    answer({
      status: () => {
        if (offline) throw new TypeError("Failed to fetch")
        return STATUS
      },
      summary: SUMMARY,
    })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(6_000)
    offline = false
    window.dispatchEvent(new Event("focus"))
    await vi.advanceTimersByTimeAsync(0)
    expect(ops()).toEqual(["status", "status", "summary"])
  })

  it("signedOut、命令不存在（not_implemented）：照旧 10 分钟再探，online 也不提前探", async () => {
    vi.useFakeTimers()
    answer({ status: { signedOut: true } })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(10_000)
    window.dispatchEvent(new Event("online"))
    window.dispatchEvent(new Event("focus"))
    await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS - 10_001)
    expect(ops()).toEqual(["status"])
    resetCoworkTeamForTests()
    env.call.mockReset()
    env.call.mockRejectedValue({ code: "not_implemented", message: "" })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(10_000)
    window.dispatchEvent(new Event("online"))
    await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS - 10_001)
    expect(ops()).toEqual(["status"])
  })

  it("几处同时挂着只跑一份；全部退订后停下", async () => {
    vi.useFakeTimers()
    answer({ status: STATUS, summary: SUMMARY })
    const a = startCoworkTeamPolling()
    const b = startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(0)
    expect(ops()).toEqual(["status", "summary"])
    a()
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
    expect(ops()).toHaveLength(3)
    b()
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS * 3)
    expect(ops()).toHaveLength(3)
  })
})

describe("宽容地读返回值", () => {
  it("summary 缺字段当空", () => {
    expect(normalizeTeamSummary({})).toEqual({
      sharedNew: 0,
      commentUnread: { total: 0, sessions: [] },
      groupNotices: [],
      groupInvites: [],
      projectInvites: [],
    })
    expect(normalizeTeamSummary(null).sharedNew).toBe(0)
  })

  it("shared：state 只认三种，缺 owner/id 的行丢掉", () => {
    const list = normalizeTeamShared([
      { owner: "bob", id: "7", state: "waiting", isNew: true, summary: null },
      { owner: "bob", id: 8, state: "weird", summary: { text: "摘要" } },
      { id: "9" },
      "垃圾",
    ])
    expect(list.map((s) => [s.id, s.state, s.isNew, s.summary])).toEqual([
      ["7", "waiting", true, null],
      ["8", "done", false, { text: "摘要" }],
    ])
    expect(list[0].ownerLabel).toBe("bob")
    expect(normalizeTeamShared({ not: "an array" })).toEqual([])
  })

  it("entries：不认识的种类丢掉", () => {
    const page = normalizeTeamEntries({
      agent: { owner: "bob", id: "7", state: "running" },
      entries: [
        { seq: 0, kind: "user", text: "问", ts: "t" },
        { seq: 1, kind: "image", text: "?" },
        { seq: 2, kind: "tool", text: "ls" },
      ],
      total: 3,
    })
    expect(page.entries.map((e) => e.seq)).toEqual([0, 2])
    expect(page.agent.state).toBe("running")
    expect(page.reason).toBeNull()
  })

  it("comments：seq、parentId、anchor 可为 null", () => {
    const page = normalizeTeamComments({
      isOwner: true,
      ids: ["5", 6],
      comments: [{ id: 5, body: "<b>*hi*</b>", seq: null, canDelete: 1 }],
    })
    expect(page.isOwner).toBe(true)
    expect(page.ids).toEqual(["5", "6"])
    expect(page.comments[0]).toMatchObject({
      id: "5",
      body: "<b>*hi*</b>",
      seq: null,
      parentId: null,
      anchor: null,
      canDelete: false,
    })
  })

  it("comments：forwardedAt 是服务器记下的转交时间，没有或是空的时是 null", () => {
    const page = normalizeTeamComments({
      isOwner: true,
      comments: [
        { id: 5, body: "a", forwardedAt: "2026-11-23T08:05:00Z" },
        { id: 6, body: "b" },
        { id: 7, body: "c", forwardedAt: "" },
      ],
    })
    expect(page.comments.map((c) => c.forwardedAt)).toEqual([
      "2026-11-23T08:05:00Z",
      null,
      null,
    ])
  })

  it("team：会话缺 owner 时用成员名", () => {
    const view = normalizeTeamView({
      id: 1,
      members: [
        { name: "bob", running: 1, sessions: [{ id: "3", state: "running" }] },
        { label: "没名字" },
      ],
    })
    expect(view.members).toHaveLength(1)
    expect(view.members[0]).toMatchObject({ running: 1, waiting: 0 })
    expect(view.members[0].sessions[0].owner).toBe("bob")
  })
})

describe("awaiting：做完等人看和真在等人分开（#1513）", () => {
  it("三处都读 awaiting；没有、不是对象、不在 waiting 时当 null", () => {
    const shared = normalizeTeamShared([
      {
        owner: "bob",
        id: "1",
        state: "waiting",
        awaiting: { reason: "permission", title: "运行 rm" },
      },
      { owner: "bob", id: "2", state: "waiting", awaiting: null },
      { owner: "bob", id: "3", state: "waiting" },
      { owner: "bob", id: "4", state: "waiting", awaiting: { reason: "x" } },
      { owner: "bob", id: "5", state: "done", awaiting: { reason: "plan" } },
      { owner: "bob", id: "6", state: "waiting", awaiting: "question" },
    ])
    expect(shared.map((s) => s.awaiting)).toEqual([
      { reason: "permission", title: "运行 rm" },
      null,
      null,
      { reason: null, title: null },
      null,
      null,
    ])

    const page = normalizeTeamEntries({
      agent: {
        owner: "bob",
        id: "7",
        state: "waiting",
        awaiting: { reason: "question", title: null },
      },
    })
    expect(page.agent.awaiting).toEqual({ reason: "question", title: null })
    expect(
      normalizeTeamEntries({ agent: { id: "7", state: "waiting" } }).agent
        .awaiting
    ).toBeNull()

    const view = normalizeTeamView({
      members: [
        {
          name: "bob",
          sessions: [
            { id: "1", state: "waiting", awaiting: { reason: "plan" } },
            { id: "2", state: "waiting" },
          ],
        },
      ],
    })
    expect(view.members[0].sessions.map((s) => s.awaiting)).toEqual([
      { reason: "plan", title: null },
      null,
    ])
  })

  it("文案：做完的写待查看，在等的写等什么", () => {
    expect(teamStateLabelKey("running", null)).toBe("stateRunning")
    expect(teamStateLabelKey("done", null)).toBe("stateDone")
    expect(teamStateLabelKey("waiting", null)).toBe("stateReview")
    const wait = (reason: "permission" | "question" | "plan" | null) =>
      teamStateLabelKey("waiting", { reason, title: null })
    expect(wait("permission")).toBe("stateAwaitingPermission")
    expect(wait("question")).toBe("stateAwaitingQuestion")
    expect(wait("plan")).toBe("stateAwaitingPlan")
    expect(wait(null)).toBe("stateWaiting")
  })
})

describe("命令和错误", () => {
  it("share 按契约发 op、id、targets、note", async () => {
    answer({ share: { id: "12", shares: [] } })
    await teamShare("12", [{ type: "user", name: "bob" }], "看看")
    expect(env.call).toHaveBeenCalledWith(COWORK_TEAM_COMMAND, {
      op: "share",
      id: "12",
      targets: [{ type: "user", name: "bob" }],
      note: "看看",
    })
  })

  it("unshare 不给 target = 全部取消（不带 target 字段）", async () => {
    answer({ unshare: { id: "12", shares: [] } })
    await teamUnshare("12")
    expect(env.call).toHaveBeenLastCalledWith(COWORK_TEAM_COMMAND, {
      op: "unshare",
      id: "12",
    })
    await teamUnshare("12", { type: "group", id: "1" })
    expect(env.call).toHaveBeenLastCalledWith(COWORK_TEAM_COMMAND, {
      op: "unshare",
      id: "12",
      target: { type: "group", id: 1 },
    })
  })

  it("entries、comment_add、team 按契约发参数", async () => {
    answer({
      entries: { entries: [] },
      comment_add: { id: 9, body: "好" },
      team: { id: 1, members: [] },
    })
    await teamEntries("bob", "7", -1)
    expect(env.call).toHaveBeenLastCalledWith(COWORK_TEAM_COMMAND, {
      op: "entries",
      owner: "bob",
      id: "7",
      after: -1,
    })
    await teamCommentAdd("bob", "7", "好", { seq: 3 })
    expect(env.call).toHaveBeenLastCalledWith(COWORK_TEAM_COMMAND, {
      op: "comment_add",
      owner: "bob",
      id: "7",
      body: "好",
      seq: 3,
    })
    await teamView("1")
    expect(env.call).toHaveBeenLastCalledWith(COWORK_TEAM_COMMAND, {
      op: "team",
      group: 1,
    })
  })

  it("服务端错误原文保留成 CoworkTeamError", async () => {
    env.call.mockRejectedValue({
      error: { code: "not_found", message: "没有这个会话" },
    })
    const err = await teamShares("12").catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CoworkTeamError)
    expect(err).toMatchObject({ code: "not_found", message: "没有这个会话" })
  })

  it("桌面远程窗口：Rust 把响应体放进 detail", () => {
    const err = toCoworkTeamError({
      code: "network_error",
      message: "Remote returned HTTP 403 Forbidden",
      detail: JSON.stringify({
        error: { code: "forbidden", message: "你已不是组长" },
      }),
    })
    expect(err).toMatchObject({ code: "forbidden", message: "你已不是组长" })
  })

  it("桌面远程窗口：Rust 把说明放进 detail、错误码放进 i18n_params", () => {
    const err = toCoworkTeamError({
      code: "network_error",
      message: "Remote returned HTTP 403 Forbidden",
      detail: "团队功能已关闭",
      i18n_params: { remote_code: "sharing_disabled" },
    })
    expect(err).toMatchObject({
      code: "sharing_disabled",
      message: "团队功能已关闭",
    })
  })

  it("别的失败：code 为 unknown，留着原文", () => {
    expect(toCoworkTeamError(new Error("Request timed out"))).toMatchObject({
      code: "unknown",
      message: "Request timed out",
    })
  })

  it("会话号：只有正整数才有", () => {
    expect(teamSessionId(42)).toBe("42")
    expect(teamSessionId(0)).toBeNull()
    expect(teamSessionId(-3)).toBeNull()
    expect(teamSessionId("42")).toBeNull()
    expect(teamSessionId(undefined)).toBeNull()
  })
})

/** 最后一次发出去的参数。 */
function lastArgs(): Record<string, unknown> {
  const calls = env.call.mock.calls
  return calls[calls.length - 1][1] as Record<string, unknown>
}

/** 什么 op 都回一个空对象，只看发出去的参数。 */
function answerAnything() {
  env.call.mockImplementation(async () => ({}))
}

describe("编号按契约发成数字（#1390）", () => {
  beforeEach(answerAnything)

  it("team、search 的 group 是数字", async () => {
    await teamView("1")
    expect(typeof lastArgs().group).toBe("number")
    expect(lastArgs().group).toBe(1)
    await teamSearch("q", { group: "1" })
    expect(typeof lastArgs().group).toBe("number")
    expect(lastArgs()).toEqual({ op: "search", q: "q", group: 1 })
  })

  it("group_notice_dismiss 的 noticeId 是数字", async () => {
    await teamGroupNoticeDismiss("3")
    expect(typeof lastArgs().noticeId).toBe("number")
    expect(lastArgs().noticeId).toBe(3)
  })

  it("comment_delete、comment_forwarded 的 commentId 是数字，会话号仍是文字", async () => {
    await teamCommentDelete("alice", "75", "9")
    expect(typeof lastArgs().commentId).toBe("number")
    expect(lastArgs().commentId).toBe(9)
    expect(typeof lastArgs().id).toBe("string")
    expect(lastArgs().id).toBe("75")
    expect(typeof lastArgs().owner).toBe("string")
    await teamCommentForwarded("75", "9")
    expect(typeof lastArgs().commentId).toBe("number")
    expect(lastArgs().commentId).toBe(9)
    expect(typeof lastArgs().id).toBe("string")
  })

  it("comment_add 的 replyTo 是数字", async () => {
    env.call.mockImplementation(async () => ({ id: 10, body: "好" }))
    await teamCommentAdd("alice", "75", "好", { replyTo: "9" })
    expect(typeof lastArgs().replyTo).toBe("number")
    expect(lastArgs().replyTo).toBe(9)
    expect(typeof lastArgs().id).toBe("string")
    expect(typeof lastArgs().owner).toBe("string")
  })

  it("#2986：comments_seen 带 upTo、comment_add 带 seenUpTo，都是数字；不给就不带", async () => {
    await teamCommentsSeen("alice", "75", 12)
    expect(lastArgs()).toEqual({
      op: "comments_seen",
      owner: "alice",
      id: "75",
      upTo: 12,
    })
    await teamCommentsSeen("alice", "75")
    expect(lastArgs()).toEqual({
      op: "comments_seen",
      owner: "alice",
      id: "75",
    })
    env.call.mockImplementation(async () => ({ id: 10, body: "好" }))
    await teamCommentAdd("alice", "75", "好", { seenUpTo: 0 })
    expect(lastArgs().seenUpTo).toBe(0)
    await teamCommentAdd("alice", "75", "好", { replyTo: "9", seenUpTo: 9 })
    expect(lastArgs().seenUpTo).toBe(9)
  })

  it("#2986：老控制面不认 upTo、不回 seenId 时不报错，seenId 是 null", async () => {
    env.call.mockImplementation(async () => ({}))
    await expect(teamCommentsSeen("alice", "75", 3)).resolves.toEqual({
      owner: "",
      id: "",
      seenId: null,
    })
  })

  it("share、unshare 里组对象的 id 是数字，个人对象原样", async () => {
    await teamShare("75", [
      { type: "group", id: "1" },
      { type: "user", name: "bob" },
    ])
    const targets = lastArgs().targets as Record<string, unknown>[]
    expect(typeof targets[0].id).toBe("number")
    expect(targets[0]).toEqual({ type: "group", id: 1 })
    expect(targets[1]).toEqual({ type: "user", name: "bob" })
    expect(typeof lastArgs().id).toBe("string")
    await teamUnshare("75", { type: "group", id: "1" })
    const target = lastArgs().target as Record<string, unknown>
    expect(typeof target.id).toBe("number")
    expect(target).toEqual({ type: "group", id: 1 })
    await teamUnshare("75", { type: "user", name: "bob" })
    expect(lastArgs().target).toEqual({ type: "user", name: "bob" })
  })
})

describe("收件箱全部标已读一次请求（#2986 第 6 行）", () => {
  beforeEach(() => {
    env.call.mockReset()
  })

  it("inbox_seen：留言带 upTo（没给就不带）、分享、进组提示编号是数字；返回的 summary 读进来", async () => {
    env.call.mockResolvedValue({
      skipped: 1,
      summary: { sharedNew: 0, commentUnread: { total: 1, sessions: [] } },
    })
    const r = await teamInboxSeen({
      comments: [
        { owner: "member-a", id: "7", upTo: 15 },
        { owner: "member-c", id: "42" },
      ],
      shares: [{ owner: "member-b", id: "11" }],
      notices: ["3"],
    })
    expect(env.call).toHaveBeenCalledTimes(1)
    expect(lastArgs()).toEqual({
      op: "inbox_seen",
      comments: [
        { owner: "member-a", id: "7", upTo: 15 },
        { owner: "member-c", id: "42" },
      ],
      shares: [{ owner: "member-b", id: "11" }],
      notices: [3],
    })
    expect(r.skipped).toBe(1)
    expect(r.summary?.commentUnread.total).toBe(1)
    expect(r.summary?.sharedNew).toBe(0)
  })

  it("没回 summary 时是 null", async () => {
    env.call.mockResolvedValue({})
    const r = await teamInboxSeen({ comments: [], shares: [], notices: [] })
    expect(r).toEqual({ skipped: 0, summary: null })
  })

  it("老控制面回 400「不认识的操作」认得出来，别的错误不算", async () => {
    env.call.mockRejectedValue({
      error: { code: "invalid", message: "不认识的操作：inbox_seen" },
    })
    const err = await teamInboxSeen({
      comments: [],
      shares: [],
      notices: [],
    }).catch((e: unknown) => e)
    expect(isUnknownTeamOpError(err)).toBe(true)
    expect(
      isUnknownTeamOpError(new CoworkTeamError("invalid", "upTo 要是整数"))
    ).toBe(false)
    expect(isUnknownTeamOpError(new CoworkTeamError("unknown", "boom"))).toBe(
      false
    )
    expect(isUnknownTeamOpError(new Error("不认识的操作：x"))).toBe(false)
  })
})

describe("坏编号不发请求（#1390）", () => {
  beforeEach(answerAnything)

  const BAD = ["", "g1", "1.5", "-1", "0", " 1", "9007199254740992"]

  async function expectInvalid(run: () => Promise<unknown>) {
    const err = await run().then(
      () => null,
      (e: unknown) => e
    )
    expect(err).toBeInstanceOf(CoworkTeamError)
    expect((err as CoworkTeamError).code).toBe("invalid")
  }

  it.each(BAD)("编号 %j：各个包装函数都抛 invalid、不调命令层", async (bad) => {
    await expectInvalid(() => teamView(bad))
    await expectInvalid(() => teamSearch("q", { group: bad }))
    await expectInvalid(() => teamGroupNoticeDismiss(bad))
    await expectInvalid(() => teamCommentDelete("alice", "75", bad))
    await expectInvalid(() => teamCommentForwarded("75", bad))
    await expectInvalid(() =>
      teamCommentAdd("alice", "75", "好", { replyTo: bad })
    )
    await expectInvalid(() => teamShare("75", [{ type: "group", id: bad }]))
    await expectInvalid(() => teamUnshare("75", { type: "group", id: bad }))
    expect(env.call).not.toHaveBeenCalled()
  })
})

describe("契约样例：读进来的编号原样发回去还是同一个数字（#1390）", () => {
  const F = TEAM_CONTRACT_FIXTURE

  beforeEach(answerAnything)

  it("status.leaderOf 的组号 → team", async () => {
    const [g] = normalizeTeamStatus(F.status).leaderOf
    await teamView(g.id)
    expect(lastArgs().group).toBe(F.status.leaderOf[0].id)
    expect(typeof lastArgs().group).toBe("number")
  })

  it("summary.projectInvites 的项目名 → project_invite_accept、project_invite_decline；handoffs 读得出交接（抢先版 G）", async () => {
    expect(normalizeTeamStatus(F.status).capabilities).toContain(
      "project_invites"
    )
    const [invite] = normalizeTeamSummary(F.summary).projectInvites ?? []
    await teamProjectInviteAccept(invite.project)
    expect(lastArgs()).toEqual({
      op: "project_invite_accept",
      project: F.summary.projectInvites[0].project,
    })
    await teamProjectInviteDecline(invite.project)
    expect(lastArgs().project).toBe("web-app")
    const [item] = normalizeTeamHandoffs(F.handoffs)
    expect(item.handoffs[0]).toEqual({
      from: "alice",
      fromLabel: "爱丽丝",
      at: "2026-12-15T09:00:00.000Z",
      doc: "handoff-alice-bob.md",
    })
  })

  it("summary.groupNotices 的编号 → group_notice_dismiss", async () => {
    const [n] = normalizeTeamSummary(F.summary).groupNotices
    await teamGroupNoticeDismiss(n.id)
    expect(lastArgs().noticeId).toBe(F.summary.groupNotices[0].id)
    expect(typeof lastArgs().noticeId).toBe("number")
  })

  it("targets.groups 的组号 → share、search", async () => {
    const [g] = normalizeTeamTargets(F.targets).groups
    await teamShare("75", [{ type: "group", id: g.id }])
    const targets = lastArgs().targets as Record<string, unknown>[]
    expect(targets[0].id).toBe(F.targets.groups[0].id)
    expect(typeof targets[0].id).toBe("number")
    await teamSearch("q", { group: g.id })
    expect(lastArgs().group).toBe(F.targets.groups[0].id)
  })

  it("shares 里的组对象 → unshare", async () => {
    const share = normalizeTeamShares(F.shares).shares.find(
      (s) => s.type === "group"
    )
    if (share?.type !== "group") throw new Error("样例里要有组对象")
    await teamUnshare("75", { type: "group", id: share.id })
    const target = lastArgs().target as Record<string, unknown>
    expect(target.id).toBe(F.shares.shares[1].id)
    expect(typeof target.id).toBe("number")
  })

  it("comments 的 id、parentId → comment_delete、comment_forwarded、comment_add", async () => {
    const [first, reply] = normalizeTeamComments(F.comments).comments
    await teamCommentDelete("alice", "75", first.id)
    expect(lastArgs().commentId).toBe(F.comments.comments[0].id)
    expect(typeof lastArgs().commentId).toBe("number")
    await teamCommentForwarded("75", first.id)
    expect(lastArgs().commentId).toBe(F.comments.comments[0].id)
    env.call.mockImplementation(async () => ({ id: 11, body: "好" }))
    await teamCommentAdd("alice", "75", "好", { replyTo: reply.parentId! })
    expect(lastArgs().replyTo).toBe(F.comments.comments[1].parentId)
    expect(typeof lastArgs().replyTo).toBe("number")
  })

  it("ownerComments 的 forwardedAt：会话主人读得出哪条转交过", () => {
    const page = normalizeTeamComments(F.ownerComments)
    expect(page.isOwner).toBe(true)
    expect(page.comments.map((c) => c.forwardedAt)).toEqual([
      F.ownerComments.comments[0].forwardedAt,
      null,
    ])
  })

  it("shared[].via 的组号、team.id → team", async () => {
    const [item] = normalizeTeamShared(F.shared)
    const via = item.via.find((v) => v.type === "group")
    await teamView(via!.id!)
    expect(lastArgs().group).toBe(F.shared[0].via[1].id)
    const view = normalizeTeamView(F.team)
    await teamView(view.id)
    expect(lastArgs().group).toBe(F.team.id)
    expect(typeof lastArgs().group).toBe("number")
  })

  it("shared、team、entries 的 awaiting：真在等的读出原因，做完等人看的当 null（#1599）", () => {
    // 样例里的 awaiting 照本仓库对话列表行上发的形状（reason、since、via_child，
    // 见 acp/awaiting.rs 的 ConversationAwaiting），不带 title。
    const shapes = [
      F.shared[0].awaiting,
      F.team.members[0].sessions[0].awaiting,
      F.entries.awaiting.agent.awaiting,
    ]
    for (const a of shapes) {
      expect(Object.keys(a).sort()).toEqual(["reason", "since", "via_child"])
    }
    const waitingPermission = { reason: "permission", title: null }
    const shared = normalizeTeamShared(F.shared)
    expect(shared.map((s) => [s.state, s.awaiting])).toEqual([
      ["waiting", waitingPermission],
      ["waiting", null],
    ])
    expect(shared.map((s) => teamStateLabelKey(s.state, s.awaiting))).toEqual([
      "stateAwaitingPermission",
      "stateReview",
    ])
    const sessions = normalizeTeamView(F.team).members[0].sessions
    expect(sessions.map((s) => [s.state, s.awaiting])).toEqual([
      ["waiting", waitingPermission],
      ["waiting", null],
    ])
    expect(sessions.map((s) => teamStateLabelKey(s.state, s.awaiting))).toEqual(
      ["stateAwaitingPermission", "stateReview"]
    )
    const agents = [F.entries.awaiting, F.entries.review].map(
      (p) => normalizeTeamEntries(p).agent
    )
    expect(agents.map((a) => [a.state, a.awaiting])).toEqual([
      ["waiting", waitingPermission],
      ["waiting", null],
    ])
    expect(agents.map((a) => teamStateLabelKey(a.state, a.awaiting))).toEqual([
      "stateAwaitingPermission",
      "stateReview",
    ])
  })
})

describe("收件箱留言卡片的最新一条（#2986 第 5 行）", () => {
  it("summary 的留言会话读出 lastId、写的人和开头一句；老控制面没有时不带", () => {
    const s = normalizeTeamSummary({
      commentUnread: {
        total: 3,
        sessions: [
          {
            owner: "member-a",
            id: "7",
            count: 2,
            lastId: 15,
            lastAuthorLabel: "小王",
            excerpt: "看一下 <b>这里</b>",
          },
          { owner: "member-b", id: "8", count: 1 },
          {
            owner: "member-b",
            id: "9",
            count: 1,
            lastId: "x",
            lastAuthorLabel: null,
            excerpt: null,
          },
        ],
      },
    })
    const [a, b, c] = s.commentUnread.sessions
    expect(a.lastId).toBe(15)
    expect(a.lastAuthorLabel).toBe("小王")
    expect(a.excerpt).toBe("看一下 <b>这里</b>")
    for (const x of [b, c]) {
      expect(x.lastId).toBeUndefined()
      expect(x.lastAuthorLabel).toBeUndefined()
      expect(x.excerpt).toBeUndefined()
    }
  })
})

describe("待接受的进组邀请（#2591）", () => {
  beforeEach(() => {
    env.call.mockReset().mockResolvedValue({})
  })

  it("summary.groupInvites 读出组编号、组名和组长；没有这个字段是空的", () => {
    const s = normalizeTeamSummary({
      groupInvites: [
        { id: 5, groupName: "研发组", leaders: ["爱丽丝"] },
        { id: 6, name: "测试组", leaders: [{ name: "bob", label: "鲍勃" }] },
        { groupName: "没有编号的不要" },
      ],
    })
    expect(s.groupInvites).toEqual([
      { id: "5", groupName: "研发组", leaders: ["爱丽丝"] },
      { id: "6", groupName: "测试组", leaders: ["鲍勃"] },
    ])
    expect(normalizeTeamSummary({}).groupInvites).toEqual([])
  })

  it("team 的 pending 读成待接受的名单；没有这个字段是空的", () => {
    const v = normalizeTeamView({
      id: 1,
      name: "研发组",
      members: [],
      pending: [{ name: "nina", label: "妮娜" }, { name: "bob" }, {}],
    })
    expect(v.pending).toEqual([
      { name: "nina", label: "妮娜" },
      { name: "bob", label: "bob" },
    ])
    expect(normalizeTeamView({ members: [] }).pending).toEqual([])
  })

  it("接受、拒绝邀请发的组编号是数字", async () => {
    await teamGroupInviteAccept("5")
    expect(lastArgs()).toEqual({ op: "group_invite_accept", group: 5, id: 5 })
    await teamGroupInviteDecline("5")
    expect(lastArgs()).toEqual({ op: "group_invite_decline", group: 5, id: 5 })
  })
})

describe("项目邀请进收件箱，不受分享总开关影响（抢先版 G）", () => {
  const INVITES_ONLY = {
    ...STATUS,
    enabled: false,
    capabilities: ["ai_accounts", "project_invites"],
  }
  const INVITE = {
    project: "web-app",
    owner: "bob",
    ownerLabel: "鲍勃",
    by: "carol",
    byLabel: "卡罗尔",
    at: "2026-12-15T08:00:00Z",
  }
  const INVITES_SUMMARY = {
    sharedNew: 0,
    commentUnread: { total: 0, sessions: [] },
    groupNotices: [],
    groupInvites: [],
    projectInvites: [INVITE],
  }

  it("开关关着、服务器有 project_invites：存下 status，只收邀请，照样每 30 秒拉 summary", async () => {
    vi.useFakeTimers()
    answer({ status: INVITES_ONLY, summary: INVITES_SUMMARY })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(0)
    const s = useCoworkTeamStore.getState()
    expect(s.available).toBe(false)
    expect(s.probeFailure).toEqual({ reason: "disabled" })
    expect(s.status?.capabilities).toEqual(["ai_accounts", "project_invites"])
    expect(teamInboxMode(s)).toBe("invites")
    expect(s.summary?.projectInvites).toEqual([INVITE])
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
    expect(ops()).toEqual(["status", "summary", "summary"])
  })

  it("开关关着、老控制面（没有 project_invites）：status 存着，但没有收件箱，不拉 summary", async () => {
    vi.useFakeTimers()
    answer({ status: { ...STATUS, enabled: false }, summary: SUMMARY })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS)
    const s = useCoworkTeamStore.getState()
    expect(s.status?.enabled).toBe(false)
    expect(teamInboxMode(s)).toBeNull()
    expect(ops()).toEqual(["status", "status"])
  })

  it("个人模式有 project_invites 也没有收件箱", async () => {
    answer({ status: { ...INVITES_ONLY, applicable: false } })
    expect(await probeCoworkTeam()).toBe(false)
    expect(teamInboxMode(useCoworkTeamStore.getState())).toBeNull()
  })

  it("只收邀请时 summary 回 sharing_disabled（老控制面的路保留）：收起收件箱，10 分钟后再探", async () => {
    vi.useFakeTimers()
    answer({
      status: INVITES_ONLY,
      summary: () => {
        throw { error: { code: "sharing_disabled", message: "已关闭" } }
      },
    })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(0)
    const s = useCoworkTeamStore.getState()
    expect(s.status).toBeNull()
    expect(teamInboxMode(s)).toBeNull()
    await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS - 1)
    expect(ops()).toEqual(["status", "summary"])
    await vi.advanceTimersByTimeAsync(1)
    expect(ops()).toEqual(["status", "summary", "status", "summary"])
  })

  it("开关打开、再关上：换档时旧的 summary 不留，只读视图收起；同一档的再探测保留 summary", async () => {
    answer({ status: INVITES_ONLY })
    await probeCoworkTeam()
    const store = useCoworkTeamStore.getState
    store().setSummary(normalizeTeamSummary(INVITES_SUMMARY))
    await probeCoworkTeam()
    expect(store().summary?.projectInvites).toHaveLength(1)

    answer({ status: { ...INVITES_ONLY, enabled: true } })
    expect(await probeCoworkTeam()).toBe(true)
    expect(teamInboxMode(store())).toBe("full")
    expect(store().summary).toBeNull()
    store().setSummary(normalizeTeamSummary(SUMMARY))
    store().openSharedSession({
      owner: "bob",
      ownerLabel: "鲍勃",
      id: "9",
      title: "",
      via: { kind: "shared" },
    })
    expect(store().viewing).not.toBeNull()

    answer({ status: INVITES_ONLY })
    expect(await probeCoworkTeam()).toBe(true)
    expect(teamInboxMode(store())).toBe("invites")
    expect(store().summary).toBeNull()
    expect(store().viewing).toBeNull()
  })

  it("分享可用时别的命令收到 sharing_disabled（开关刚被关掉）：马上重探、换到只收邀请，马上按新的一档拉 summary", async () => {
    vi.useFakeTimers()
    let off = false
    answer({
      status: () => (off ? INVITES_ONLY : { ...INVITES_ONLY, enabled: true }),
      summary: () => (off ? INVITES_SUMMARY : SUMMARY),
      shared: () => {
        if (off)
          throw { error: { code: "sharing_disabled", message: "已关闭" } }
        return []
      },
    })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(0)
    expect(teamInboxMode(useCoworkTeamStore.getState())).toBe("full")
    off = true
    await expect(teamShared()).rejects.toMatchObject({
      code: "sharing_disabled",
    })
    await vi.advanceTimersByTimeAsync(0)
    const s = useCoworkTeamStore.getState()
    expect(teamInboxMode(s)).toBe("invites")
    expect(s.summary?.projectInvites).toEqual([INVITE])
    expect(ops()).toEqual(["status", "summary", "shared", "status", "summary"])
    // 之后照常 30 秒拉一次 summary，不多探
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
    expect(ops().slice(5)).toEqual(["summary"])
  })

  it("已经知道分享不可用（只收邀请）时再收到 sharing_disabled：不重探", async () => {
    answer({
      status: INVITES_ONLY,
      shared: () => {
        throw { error: { code: "sharing_disabled", message: "已关闭" } }
      },
    })
    await probeCoworkTeam()
    await expect(teamShared()).rejects.toMatchObject({
      code: "sharing_disabled",
    })
    expect(ops()).toEqual(["status", "shared"])
  })

  it("summary 说总开关关了（sharingEnabled 为 false）、这边还以为开着：马上重探，一次轮询之内换到只收邀请", async () => {
    vi.useFakeTimers()
    let off = false
    answer({
      status: () => (off ? INVITES_ONLY : { ...INVITES_ONLY, enabled: true }),
      summary: () =>
        off
          ? { ...INVITES_SUMMARY, sharingEnabled: false }
          : { ...SUMMARY, sharingEnabled: true },
    })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(0)
    expect(teamInboxMode(useCoworkTeamStore.getState())).toBe("full")
    expect(ops()).toEqual(["status", "summary"])
    off = true
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
    const s = useCoworkTeamStore.getState()
    expect(teamInboxMode(s)).toBe("invites")
    expect(s.summary?.projectInvites).toEqual([INVITE])
    expect(ops()).toEqual(["status", "summary", "summary", "status", "summary"])
  })

  it("老控制面 summary 不带 sharingEnabled、已经只收邀请时 summary 说关着：都不多探", async () => {
    vi.useFakeTimers()
    answer({ status: STATUS, summary: SUMMARY })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS * 2)
    expect(ops()).toEqual(["status", "summary", "summary", "summary"])
    expect(useCoworkTeamStore.getState().summary).not.toHaveProperty(
      "sharingEnabled"
    )
    resetCoworkTeamForTests()
    env.call.mockReset()

    answer({
      status: INVITES_ONLY,
      summary: { ...INVITES_SUMMARY, sharingEnabled: false },
    })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
    expect(ops()).toEqual(["status", "summary", "summary"])
  })

  it("只收邀请时 summary 说开关开了（sharingEnabled 为 true）：马上重探，一次轮询之内换回全部、按全部档拉 summary；全部档里再说开着不多探", async () => {
    vi.useFakeTimers()
    let on = false
    answer({
      status: () => ({ ...INVITES_ONLY, enabled: on }),
      summary: () =>
        on
          ? { ...SUMMARY, sharingEnabled: true }
          : { ...INVITES_SUMMARY, sharingEnabled: false },
    })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
    expect(teamInboxMode(useCoworkTeamStore.getState())).toBe("invites")
    expect(ops()).toEqual(["status", "summary", "summary"])
    on = true
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
    const s = useCoworkTeamStore.getState()
    expect(teamInboxMode(s)).toBe("full")
    expect(s.summary?.sharedNew).toBe(SUMMARY.sharedNew)
    expect(ops()).toEqual([
      "status",
      "summary",
      "summary",
      "summary",
      "status",
      "summary",
    ])
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
    expect(ops().slice(6)).toEqual(["summary"])
  })

  it("status 和 summary 说法不一致：以 status 为准，同一个分歧只探一次，不来回切；对上以后再分歧才再探", async () => {
    vi.useFakeTimers()
    // 只收邀请档：status 一直说关着，summary 却说开着
    let flag = true
    answer({
      status: INVITES_ONLY,
      summary: () => ({ ...INVITES_SUMMARY, sharingEnabled: flag }),
    })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS * 3)
    expect(teamInboxMode(useCoworkTeamStore.getState())).toBe("invites")
    expect(ops()).toEqual([
      "status",
      "summary",
      "status",
      "summary",
      "summary",
      "summary",
    ])
    // 对上了（summary 也说关着）：清掉；之后再分歧，再探一次
    flag = false
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
    flag = true
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
    expect(ops().slice(6)).toEqual(["summary", "summary", "status"])
    resetCoworkTeamForTests()
    env.call.mockReset()

    // 全部档：status 一直说开着，summary 却说关着
    answer({
      status: { ...INVITES_ONLY, enabled: true },
      summary: { ...SUMMARY, sharingEnabled: false },
    })
    startCoworkTeamPolling()
    await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS * 3)
    expect(teamInboxMode(useCoworkTeamStore.getState())).toBe("full")
    expect(ops()).toEqual([
      "status",
      "summary",
      "status",
      "summary",
      "summary",
      "summary",
    ])
  })

  it("sharingEnabled 只认 true / false，别的当没带", () => {
    expect(normalizeTeamSummary({ sharingEnabled: false }).sharingEnabled).toBe(
      false
    )
    expect(normalizeTeamSummary({ sharingEnabled: true }).sharingEnabled).toBe(
      true
    )
    expect(
      normalizeTeamSummary({ sharingEnabled: "false" })
    ).not.toHaveProperty("sharingEnabled")
    expect(
      normalizeTeamSummary(TEAM_CONTRACT_FIXTURE.summary).sharingEnabled
    ).toBe(true)
  })

  it("handoffsLatestAt：时间照收，null 是从来没有；认不出的当没带", () => {
    const at = "2026-12-20T08:00:00.000Z"
    expect(normalizeTeamSummary({ handoffsLatestAt: at })).toHaveProperty(
      "handoffsLatestAt",
      at
    )
    expect(normalizeTeamSummary({ handoffsLatestAt: null })).toHaveProperty(
      "handoffsLatestAt",
      null
    )
    for (const raw of [undefined, 5, "", "昨天"])
      expect(
        normalizeTeamSummary({ handoffsLatestAt: raw })
      ).not.toHaveProperty("handoffsLatestAt")
  })

  it("别的命令收到 signedOut：status 清掉，收件箱收起", async () => {
    answer({ status: INVITES_ONLY, handoffs: { signedOut: true } })
    await probeCoworkTeam()
    await expect(teamHandoffs()).rejects.toMatchObject({ code: "signed_out" })
    const s = useCoworkTeamStore.getState()
    expect(s.status).toBeNull()
    expect(teamInboxMode(s)).toBeNull()
  })

  it("读 projectInvites、capabilities、handoffs：缺字段当空，缺名字的丢掉", () => {
    expect(
      normalizeTeamSummary({
        projectInvites: [{ project: "web-app", owner: "bob", by: "carol" }, {}],
      }).projectInvites
    ).toEqual([
      {
        project: "web-app",
        owner: "bob",
        ownerLabel: "bob",
        by: "carol",
        byLabel: "carol",
        at: "",
      },
    ])
    expect(
      normalizeTeamStatus({ capabilities: ["a", 3, "", null] }).capabilities
    ).toEqual(["a", "3"])
    expect(normalizeTeamStatus({}).capabilities).toEqual([])
    expect(
      normalizeTeamHandoffs([
        {
          project: "web-app",
          owner: "bob",
          ownerLabel: "鲍勃",
          at: "2026-12-15T09:00:00Z",
          sharedBy: null,
          sharedAt: null,
          handoffs: [
            {
              from: "carol",
              fromLabel: "卡罗尔",
              at: "2026-12-15T09:00:00Z",
              doc: "handoff.md",
              timeline: null,
              forked: 2,
            },
            {},
          ],
        },
        {
          project: "api",
          owner: "bob",
          sharedBy: "dave",
          sharedAt: "2026-12-14T09:00:00Z",
        },
        {},
      ])
    ).toEqual([
      {
        project: "web-app",
        ownerLabel: "鲍勃",
        at: "2026-12-15T09:00:00Z",
        sharedByLabel: null,
        sharedAt: null,
        handoffs: [
          {
            from: "carol",
            fromLabel: "卡罗尔",
            at: "2026-12-15T09:00:00Z",
            doc: "handoff.md",
          },
        ],
      },
      {
        project: "api",
        ownerLabel: "bob",
        at: "",
        sharedByLabel: "dave",
        sharedAt: "2026-12-14T09:00:00Z",
        handoffs: [],
      },
    ])
  })

  it("接受等得久（带更长的超时）；拒绝、交给我的按契约发", async () => {
    answer({
      project_invite_accept: { project: "web-app" },
      project_invite_decline: { project: "web-app" },
      handoffs: [],
    })
    await teamProjectInviteAccept("web-app")
    expect(env.call).toHaveBeenLastCalledWith(
      COWORK_TEAM_COMMAND,
      { op: "project_invite_accept", project: "web-app" },
      { timeoutMs: TEAM_PROJECT_ACCEPT_TIMEOUT_MS }
    )
    await teamProjectInviteDecline("web-app")
    expect(lastArgs()).toEqual({
      op: "project_invite_decline",
      project: "web-app",
    })
    expect(await teamHandoffs()).toEqual([])
    expect(lastArgs()).toEqual({ op: "handoffs" })
  })

  describe("开关切换、status 偶尔调不通时，收件箱跟得上、不掉线", () => {
    const inboxMode = () => teamInboxMode(useCoworkTeamStore.getState())
    const statusCount = () => ops().filter((op) => op === "status").length

    /**
     * 假服务器：按请求到达那一刻的开关回答；可以扣住 status 或 summary 晚点
     * 回（`held` 里按顺序放行），可以让接下来几次 status 调不通（网络错）。
     */
    function serve() {
      const srv = {
        on: true,
        holdStatus: false,
        holdSummary: false,
        failStatus: 0,
        held: [] as Array<() => void>,
      }
      const later = (reply: unknown, hold: boolean) =>
        hold
          ? new Promise((resolve) => srv.held.push(() => resolve(reply)))
          : reply
      answer({
        status: () => {
          if (srv.failStatus > 0) {
            srv.failStatus -= 1
            throw new TypeError("Failed to fetch")
          }
          return later({ ...INVITES_ONLY, enabled: srv.on }, srv.holdStatus)
        },
        summary: () =>
          later(
            srv.on
              ? { ...SUMMARY, sharingEnabled: true }
              : { ...INVITES_SUMMARY, sharingEnabled: false },
            srv.holdSummary
          ),
        shared: () => {
          if (!srv.on)
            throw { error: { code: "sharing_disabled", message: "已关闭" } }
          return []
        },
      })
      return srv
    }

    it("定期探测在路上时开关被关、收件箱里接受邀请后直接拉 summary：重探不合进那次旧的 status，旧答案回来后 30 秒内换到只收邀请", async () => {
      vi.useFakeTimers()
      const srv = serve()
      startCoworkTeamPolling()
      await vi.advanceTimersByTimeAsync(0)
      expect(inboxMode()).toBe("full")
      // 10 分钟整：定期探测发出，回得慢；答案按发出那一刻算（开着）
      srv.holdStatus = true
      await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS)
      expect(srv.held).toHaveLength(1)
      srv.holdStatus = false
      // 管理员关掉开关；用户在收件箱里接受邀请，收件箱直接拉一次 summary
      srv.on = false
      await refreshCoworkTeamSummary()
      // 在途那次的旧答案（开着）这时才回来
      srv.held.shift()!()
      await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
      expect(inboxMode()).toBe("invites")
      // 为这个分歧另问了一次 status，只多这一次
      expect(statusCount()).toBe(3)
    })

    it("命令回 sharing_disabled 时正在路上的 status 是之前发的：等它回来再问一次，以新的为准", async () => {
      vi.useFakeTimers()
      const srv = serve()
      await probeCoworkTeam()
      expect(inboxMode()).toBe("full")
      srv.holdStatus = true
      const inFlight = probeCoworkTeam()
      srv.holdStatus = false
      srv.on = false
      await expect(teamShared()).rejects.toMatchObject({
        code: "sharing_disabled",
      })
      srv.held.shift()!()
      expect(await inFlight).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(inboxMode()).toBe("invites")
      expect(statusCount()).toBe(3)
    })

    it("开关关掉前发出的 summary 晚到：别处已经重探换了档，它说的开关不算数；随后又打开，30 秒内换回全部", async () => {
      vi.useFakeTimers()
      const srv = serve()
      startCoworkTeamPolling()
      await vi.advanceTimersByTimeAsync(0)
      // 30 秒那次 summary 发出，回得慢；答案按发出那一刻算（开着）
      srv.holdSummary = true
      await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
      expect(srv.held).toHaveLength(1)
      srv.holdSummary = false
      // 管理员关掉开关；用户点开分享列表收到 sharing_disabled，马上重探换到只收邀请
      srv.on = false
      await expect(teamShared()).rejects.toMatchObject({
        code: "sharing_disabled",
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(inboxMode()).toBe("invites")
      const n = statusCount()
      // 旧 summary（说开着）这时才回来：比手上的 status 问得早，不为它重探
      srv.held.shift()!()
      await vi.advanceTimersByTimeAsync(0)
      expect(inboxMode()).toBe("invites")
      expect(statusCount()).toBe(n)
      // 管理员 5 秒后又把开关打开
      await vi.advanceTimersByTimeAsync(5_000)
      srv.on = true
      await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
      expect(inboxMode()).toBe("full")
    })

    it("关、开、关接连翻转，两份 summary 都晚到：比 status 问得早、但说法对得上的那份照样清掉去重标记，之后 30 秒内换到只收邀请", async () => {
      vi.useFakeTimers()
      const srv = serve()
      startCoworkTeamPolling()
      await vi.advanceTimersByTimeAsync(0)
      expect(inboxMode()).toBe("full")
      // 收件箱里接连两次操作各直接拉一次 summary，都回得慢：第一份发出时开关
      // 关着，管理员随即又打开，第二份发出时开着
      srv.holdSummary = true
      srv.on = false
      void refreshCoworkTeamSummary()
      await vi.advanceTimersByTimeAsync(0)
      srv.on = true
      void refreshCoworkTeamSummary()
      await vi.advanceTimersByTimeAsync(0)
      expect(srv.held).toHaveLength(2)
      srv.holdSummary = false
      // 第一份（说关着）回来：和 status 对不上，重探拿到「开着」
      srv.held.shift()!()
      await vi.advanceTimersByTimeAsync(0)
      expect(inboxMode()).toBe("full")
      // 管理员又关掉；第二份（说开着，比刚才那次 status 问得早）这时才回来
      srv.on = false
      srv.held.shift()!()
      await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
      expect(inboxMode()).toBe("invites")
    })

    it("summary 说关了、触发的那次重探碰上一次网络错：收件箱不消失、名字还在，下一轮 summary 再探，换到只收邀请", async () => {
      vi.useFakeTimers()
      const srv = serve()
      startCoworkTeamPolling()
      await vi.advanceTimersByTimeAsync(0)
      srv.on = false
      srv.failStatus = 1
      await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
      expect(srv.failStatus).toBe(0)
      expect(inboxMode()).toBe("full")
      expect(useCoworkTeamStore.getState().identity?.name).toBe("alice")
      await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
      expect(inboxMode()).toBe("invites")
    })

    it("开关没动、10 分钟一次的定期探测碰上一次网络错：档位、名字都在，summary 照常 30 秒一次", async () => {
      vi.useFakeTimers()
      const srv = serve()
      startCoworkTeamPolling()
      await vi.advanceTimersByTimeAsync(0)
      srv.failStatus = 1
      await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS)
      expect(srv.failStatus).toBe(0)
      const s = useCoworkTeamStore.getState()
      expect(teamInboxMode(s)).toBe("full")
      expect(s.available).toBe(true)
      expect(s.identity?.name).toBe("alice")
      const n = ops().length
      await vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS)
      expect(ops().slice(n)).toEqual(["summary"])
    })

    it("合上盖子 15 分钟再打开：回到前台那次探测碰上网络还没连好，收件箱不消失", async () => {
      vi.useFakeTimers()
      const srv = serve()
      startCoworkTeamPolling()
      await vi.advanceTimersByTimeAsync(0)
      setVisibility("hidden")
      await vi.advanceTimersByTimeAsync(15 * 60_000)
      srv.failStatus = 1
      setVisibility("visible")
      await vi.advanceTimersByTimeAsync(0)
      expect(ops().slice(-2)).toEqual(["status", "summary"])
      expect(inboxMode()).toBe("full")
      expect(useCoworkTeamStore.getState().identity?.name).toBe("alice")
    })

    it("一直调不通：旧档位和名字一直留着，summary 照常拉；拿到明确答复（signedOut）才收起", async () => {
      vi.useFakeTimers()
      const srv = serve()
      startCoworkTeamPolling()
      await vi.advanceTimersByTimeAsync(0)
      srv.failStatus = 3
      await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS * 3)
      expect(srv.failStatus).toBe(0)
      expect(inboxMode()).toBe("full")
      expect(useCoworkTeamStore.getState().identity?.name).toBe("alice")
      expect(ops().filter((op) => op === "summary").length).toBeGreaterThan(
        (TEAM_PROBE_MS * 3) / TEAM_SUMMARY_MS
      )

      answer({ status: { signedOut: true }, summary: SUMMARY })
      await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS)
      expect(inboxMode()).toBeNull()
      expect(useCoworkTeamStore.getState().identity).toBeNull()
    })

    it("桌面远程窗口连不上（Rust 代发回 network_error）：和网页版断网一样留着档位和名字", async () => {
      answer({ status: { ...INVITES_ONLY, enabled: true } })
      await probeCoworkTeam()
      env.call.mockRejectedValue({
        code: "network_error",
        message: "error sending request",
        detail: null,
        i18n_key: null,
        i18n_params: null,
      })
      expect(await probeCoworkTeam()).toBe(true)
      expect(inboxMode()).toBe("full")
      expect(useCoworkTeamStore.getState().identity?.name).toBe("alice")
    })

    it.each(["must_change_password", "rate_limited"])(
      "探通过以后 status 被服务器明确拒绝（%s）：不算连不上，照旧收起、清掉名字",
      async (code) => {
        answer({ status: { ...INVITES_ONLY, enabled: true } })
        await probeCoworkTeam()
        expect(inboxMode()).toBe("full")
        env.call.mockRejectedValue({ error: { code, message: "拒绝" } })
        expect(await probeCoworkTeam()).toBe(false)
        const s = useCoworkTeamStore.getState()
        expect(teamInboxMode(s)).toBeNull()
        expect(s.identity).toBeNull()
        expect(s.probeFailure).toEqual({ reason: "call_failed", code })
      }
    )

    it("探通过以后命令没了（回 not_implemented）：照旧收起、清掉名字", async () => {
      answer({ status: { ...INVITES_ONLY, enabled: true } })
      await probeCoworkTeam()
      expect(inboxMode()).toBe("full")
      env.call.mockRejectedValue({ code: "not_implemented", message: "501" })
      expect(await probeCoworkTeam()).toBe(false)
      expect(inboxMode()).toBeNull()
      expect(useCoworkTeamStore.getState().identity).toBeNull()
    })

    it("从没探通过时调不通（本机桌面、一开始就断网）：没有收件箱，退避着再探（#3026），不拉 summary", async () => {
      vi.useFakeTimers()
      env.call.mockRejectedValue(new TypeError("Failed to fetch"))
      startCoworkTeamPolling()
      await vi.advanceTimersByTimeAsync(0)
      expect(inboxMode()).toBeNull()
      expect(ops()).toEqual(["status"])
      await vi.advanceTimersByTimeAsync(TEAM_PROBE_RETRY_MS)
      expect(ops()).toEqual(["status", "status"])
      await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS)
      expect(inboxMode()).toBeNull()
      expect(new Set(ops())).toEqual(new Set(["status"]))
    })

    it("开关关着、老控制面（没有收件箱）时定期探测碰上一次网络错：名字留着，按 #3026 很快再探，这时开关已经打开就换到全部", async () => {
      vi.useFakeTimers()
      let on = false
      let fail = false
      answer({
        status: () => {
          if (fail) throw new TypeError("Failed to fetch")
          return { ...STATUS, enabled: on }
        },
        summary: SUMMARY,
      })
      startCoworkTeamPolling()
      await vi.advanceTimersByTimeAsync(0)
      expect(inboxMode()).toBeNull()
      fail = true
      await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS)
      expect(statusCount()).toBe(2)
      expect(inboxMode()).toBeNull()
      expect(useCoworkTeamStore.getState().identity?.name).toBe("alice")
      expect(useCoworkTeamStore.getState().status?.enabled).toBe(false)
      fail = false
      on = true
      await vi.advanceTimersByTimeAsync(TEAM_PROBE_RETRY_MS)
      expect(inboxMode()).toBe("full")
      expect(ops().slice(-2)).toEqual(["status", "summary"])
    })

    it.each([
      ["full", true],
      ["invites", false],
    ] as const)(
      "断网 10 分钟、有收件箱（%s）：入口一直在，不走 15 秒的退避；网络恢复、切回窗口也不多探 status",
      async (mode, on) => {
        vi.useFakeTimers()
        const srv = serve()
        srv.on = on
        startCoworkTeamPolling()
        await vi.advanceTimersByTimeAsync(0)
        expect(inboxMode()).toBe(mode)
        env.call.mockReset().mockRejectedValue(new TypeError("Failed to fetch"))
        await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS * 2)
        expect(inboxMode()).toBe(mode)
        expect(statusCount()).toBe(2)
        // summary 照旧 30 秒一次，没有因为失败加密
        expect(ops().length).toBeLessThanOrEqual(
          2 + (TEAM_PROBE_MS * 2) / TEAM_SUMMARY_MS + 2
        )
        serve().on = on
        env.call.mockClear()
        await vi.advanceTimersByTimeAsync(6_000)
        window.dispatchEvent(new Event("online"))
        window.dispatchEvent(new Event("focus"))
        await vi.advanceTimersByTimeAsync(0)
        expect(statusCount()).toBe(0)
        expect(ops()).toEqual(["summary"])
        expect(inboxMode()).toBe(mode)
      }
    )

    it("探通过以后被服务器明确拒绝（must_change_password）：收起入口，按 #3026 退避着再探；改完密码切回窗口马上回来", async () => {
      vi.useFakeTimers()
      let refuse = false
      answer({
        status: () => {
          if (refuse)
            throw { error: { code: "must_change_password", message: "拒绝" } }
          return STATUS
        },
        summary: SUMMARY,
      })
      startCoworkTeamPolling()
      await vi.advanceTimersByTimeAsync(0)
      expect(inboxMode()).toBe("full")
      refuse = true
      await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS)
      expect(inboxMode()).toBeNull()
      expect(statusCount()).toBe(2)
      await vi.advanceTimersByTimeAsync(TEAM_PROBE_RETRY_MS)
      expect(statusCount()).toBe(3)
      refuse = false
      await vi.advanceTimersByTimeAsync(6_000)
      window.dispatchEvent(new Event("focus"))
      await vi.advanceTimersByTimeAsync(0)
      expect(statusCount()).toBe(4)
      expect(inboxMode()).toBe("full")
    })

    it("探测连不上（档位留着）以后别的命令收到 signedOut：收起入口，切回窗口、网络恢复都不提前再探", async () => {
      vi.useFakeTimers()
      const srv = serve()
      startCoworkTeamPolling()
      await vi.advanceTimersByTimeAsync(0)
      srv.failStatus = 1
      await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS)
      expect(srv.failStatus).toBe(0)
      expect(inboxMode()).toBe("full")
      answer({ status: { signedOut: true }, shared: { signedOut: true } })
      await expect(teamShared()).rejects.toMatchObject({ code: "signed_out" })
      expect(inboxMode()).toBeNull()
      const n = ops().length
      await vi.advanceTimersByTimeAsync(10_000)
      window.dispatchEvent(new Event("online"))
      window.dispatchEvent(new Event("focus"))
      await vi.advanceTimersByTimeAsync(TEAM_PROBE_MS - 10_001)
      expect(ops()).toHaveLength(n)
    })
  })
})
