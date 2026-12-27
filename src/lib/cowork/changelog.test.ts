import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const call = vi.hoisted(() => vi.fn())
vi.mock("@/lib/transport", () => ({ getTransport: () => ({ call }) }))
vi.mock("@/lib/telemetry", () => ({ reportError: vi.fn() }))

import { useChangelogStore } from "@/stores/cowork-changelog-store"
import {
  changelogDay,
  changelogTime,
  fetchChangelog,
  fetchChangelogShot,
  markChangelogSeen,
  normalizeChangelog,
  resetChangelogForTests,
} from "./changelog"
import {
  probeCoworkTeam,
  refreshCoworkTeamSummary,
  resetCoworkTeamForTests,
} from "./team"

const hint = () => useChangelogStore.getState().hint
const entry = (more: object) => ({
  kind: "fixed",
  title: "甲",
  body: "好了。",
  page: { name: "侧栏", href: "/workspace" },
  stage: "live",
  batch: 1,
  ...more,
})

beforeEach(() => {
  call.mockReset()
  resetCoworkTeamForTests()
  resetChangelogForTests()
})

describe("normalizeChangelog", () => {
  it("按批分好，新的在前；没有条目的批不留；没上线的另放", () => {
    const log = normalizeChangelog({
      generatedAt: "2026-01-02T10:00:00+08:00",
      channel: "测试版",
      batches: [
        { batch: 1, at: "2026-01-01", restarted: false },
        { batch: 3, at: "2026-01-02", restarted: true },
        { batch: 2, at: "2026-01-02", restarted: false },
      ],
      fresh: [3, 2],
      entries: [
        entry({ stage: "doing", title: "在做的", next: "先出图" }),
        entry({ title: "旧的" }),
        entry({ title: "新的", batch: 3, prs: [7, "x"] }),
      ],
      images: {},
    })
    expect(log.batches.map((b) => [b.batch, b.restarted, b.fresh])).toEqual([
      [3, true, true],
      [1, false, false],
    ])
    expect(log.batches[0].entries[0]).toMatchObject({ title: "新的", prs: [7] })
    expect(log.open).toMatchObject([
      { title: "在做的", batch: null, next: "先出图" },
    ])
  })

  it("认不出的分类、档位、图跳过，别的照常；什么都没有也不坏", () => {
    const { batches } = normalizeChangelog({
      batches: [{ batch: 1, at: "2026-01-01" }],
      entries: [
        entry({ kind: "fun" }),
        entry({ stage: "done" }),
        null,
        entry({
          shots: [{ old: "gone", new: "k" }, { new: "constructor" }, "x"],
        }),
      ],
      images: { k: { width: 30, height: 20 } },
    })
    expect(batches[0].entries).toHaveLength(1)
    expect(batches[0].entries[0].shots).toEqual([
      { old: null, new: { key: "k", width: 30, height: 20 } },
    ])
    for (const raw of [null, "x", [], {}])
      expect(normalizeChangelog(raw)).toMatchObject({ batches: [], open: [] })
  })
})

describe("日期", () => {
  const year = new Date().getFullYear()
  afterEach(() => {
    vi.unstubAllEnvs()
  })
  it("按北京时间；只记了日期的不写几点；不是今年的带年份", () => {
    // 看的人在别的时区也一样；跑测试的机器自己就在北京时间时，不换就查不出来
    vi.stubEnv("TZ", "America/New_York")
    expect(new Date(`${year}-01-01T00:00:00Z`).getHours()).toBe(19)
    expect(changelogDay(`${year}-03-04T17:00:00Z`, "zh-CN")).toBe("3月5日")
    expect(changelogTime(`${year}-03-04T17:05:00Z`, "zh-CN")).toBe(
      "3月5日 01:05"
    )
    expect(changelogTime(`${year}-03-04`, "zh-CN")).toBe("3月4日")
    expect(changelogDay("2020-03-04", "zh-CN")).toBe("2020年3月4日")
    expect(changelogDay("2020-03-04", "en")).toBe("Mar 4, 2020")
  })
  it("读不懂的原样写", () => {
    expect(changelogDay("昨天", "en")).toBe("昨天")
  })
})

describe("提示从哪来", () => {
  const STATUS = {
    applicable: true,
    enabled: true,
    me: { name: "alice", label: "" },
    leaderOf: [],
    portalUrl: null,
  }
  const answer = (byOp: Record<string, unknown>) =>
    call.mockImplementation(async (_c: string, body: { op: string }) => {
      const raw = byOp[body.op]
      if (raw instanceof Error) throw raw
      return raw
    })

  it("status、summary 里都有；summary 里变了跟着变", async () => {
    expect(hint()).toBeUndefined()
    answer({
      status: { ...STATUS, changelog: { batch: 2, unseen: 1 } },
      summary: { changelog: { batch: 3, unseen: 4 } },
    })
    await probeCoworkTeam()
    expect(hint()).toEqual({ batch: 2, unseen: 1 })
    await refreshCoworkTeamSummary()
    expect(hint()).toEqual({ batch: 3, unseen: 4 })
    // 没变就还是原来那个对象，画着提示的地方不用重画
    const before = hint()
    await refreshCoworkTeamSummary()
    expect(hint()).toBe(before)
  })

  it("老控制面、没有内容的机器没有这一项；登录过期也收起来", async () => {
    answer({ status: STATUS })
    await probeCoworkTeam()
    expect(hint()).toBeNull()

    answer({ status: { ...STATUS, changelog: { batch: 2, unseen: 1 } } })
    await probeCoworkTeam()
    expect(hint()).not.toBeNull()
    answer({ status: { signedOut: true } })
    await probeCoworkTeam()
    expect(hint()).toBeNull()
  })

  it("偶尔连不上：留着上一次的", async () => {
    answer({ status: { ...STATUS, changelog: { batch: 2, unseen: 1 } } })
    await probeCoworkTeam()
    answer({ status: new Error("offline") })
    await probeCoworkTeam()
    expect(hint()).toEqual({ batch: 2, unseen: 1 })
  })

  it("个人模式、分享关着也有", async () => {
    answer({
      status: {
        ...STATUS,
        applicable: false,
        enabled: false,
        changelog: { batch: 2, unseen: 1 },
      },
    })
    await probeCoworkTeam()
    expect(hint()).toEqual({ batch: 2, unseen: 1 })
  })
})

describe("看过", () => {
  it("马上不提示，再告诉服务器；没有上线过的不用记", async () => {
    call.mockResolvedValue({ batch: 3, unseen: 0 })
    const done = markChangelogSeen(3)
    expect(useChangelogStore.getState().dismissed).toBe(3)
    await done
    expect(call).toHaveBeenCalledWith("cowork_team", {
      op: "changelog_seen",
      batch: 3,
    })
    expect(hint()).toEqual({ batch: 3, unseen: 0 })
    call.mockClear()
    await markChangelogSeen(0)
    expect(call).not.toHaveBeenCalled()
  })

  it("没记上：不报错，这次打开里也不再冒出来", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    call.mockRejectedValue(new Error("offline"))
    await markChangelogSeen(3)
    expect(useChangelogStore.getState().dismissed).toBe(3)
    // 另一个窗口里开着的旧内容再报一次第 2 批，不往回退
    await markChangelogSeen(2)
    expect(useChangelogStore.getState().dismissed).toBe(3)
  })
})

describe("取内容", () => {
  it("被撤下来了：回 null，入口跟着收起；别的失败照抛", async () => {
    call.mockRejectedValueOnce({ error: { code: "not_found", message: "" } })
    expect(await fetchChangelog()).toBeNull()
    expect(hint()).toBeNull()
    call.mockRejectedValueOnce(new Error("offline"))
    await expect(fetchChangelog()).rejects.toThrow()
  })

  it("没有控制面、老控制面不认这个操作、登录过期了：也是没有，入口收起", async () => {
    const answers: (() => void)[] = [
      () => call.mockRejectedValueOnce({ code: "not_implemented" }),
      () =>
        call.mockRejectedValueOnce({
          error: { code: "invalid", message: "不认识的操作：changelog" },
        }),
      () => call.mockResolvedValueOnce({ signedOut: true }),
    ]
    for (const answer of answers) {
      useChangelogStore.setState({ hint: undefined })
      answer()
      expect(await fetchChangelog()).toBeNull()
      expect(hint()).toBeNull()
    }
    // 别的 invalid 不是「没有」
    call.mockRejectedValueOnce({ error: { code: "invalid", message: "别的" } })
    await expect(fetchChangelog()).rejects.toThrow()
  })

  it("图取到过的不再取；没取到的下次再取", async () => {
    call.mockRejectedValueOnce(new Error("offline"))
    await expect(fetchChangelogShot("k")).rejects.toThrow()
    call.mockResolvedValue({ width: 1, height: 1, data: "AAAA" })
    expect(await fetchChangelogShot("k")).toBe("data:image/png;base64,AAAA")
    await fetchChangelogShot("k")
    expect(call).toHaveBeenCalledTimes(2)
  })
})
