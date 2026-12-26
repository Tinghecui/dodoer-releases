// ccr 的最新版本（设置收拢第 2 步）：控制面在 ccr 的应答里带 latest、
// latestCheckedAt、latestError。前端再认一遍格式，老控制面没有这几个字段时
// 不画新版本提示。
import { beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  call: vi.fn(async (): Promise<unknown> => undefined),
}))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: h.call }),
  getActiveRemoteConnectionId: () => null,
}))

const base = {
  installed: true,
  version: "2.1.339",
  loggedIn: true,
  enabled: true,
  configured: false,
  binding: null,
  installing: false,
  installError: null,
}

async function load() {
  vi.resetModules()
  return import("./ai-accounts")
}

beforeEach(() => {
  h.call.mockReset()
  localStorage.clear()
})

describe("selfCcr：最新版本", () => {
  it("带着 latest 的应答：有新版本", async () => {
    const m = await load()
    h.call.mockResolvedValue({
      ...base,
      latest: "2.1.354",
      latestCheckedAt: "2026-12-24T01:00:00.000Z",
      latestError: false,
    })
    const ccr = await m.selfCcr()
    expect(ccr.latestKnown).toBe(true)
    expect(ccr.latest).toBe("2.1.354")
    expect(ccr.latestCheckedAt).toBe("2026-12-24T01:00:00.000Z")
    expect(ccr.latestError).toBe(false)
    expect(m.ccrNewVersion(ccr)).toBe("2.1.354")
    expect(m.selfCcrNewVersionNow()).toBe("2.1.354")
  })

  it("老控制面没有这几个字段：不知道，不提示", async () => {
    const m = await load()
    h.call.mockResolvedValue(base)
    const ccr = await m.selfCcr()
    expect(ccr.latestKnown).toBe(false)
    expect(ccr.latest).toBeNull()
    expect(m.ccrNewVersion(ccr)).toBeNull()
    expect(m.selfCcrNewVersionNow()).toBeNull()
  })

  it("格式不对的版本号、时间当没有（不原样进页面）", async () => {
    const m = await load()
    h.call.mockResolvedValue({
      ...base,
      latest: "<img src=x onerror=alert(1)>",
      latestCheckedAt: "昨天",
      latestError: "yes",
    })
    const ccr = await m.selfCcr()
    expect(ccr.latestKnown).toBe(true)
    expect(ccr.latest).toBeNull()
    expect(ccr.latestCheckedAt).toBeNull()
    expect(ccr.latestError).toBe(false)
  })

  it("没装、一样新、本机更新：不提示", async () => {
    const m = await load()
    expect(
      m.ccrNewVersion({ installed: false, version: null, latest: "2.1.354" })
    ).toBeNull()
    expect(
      m.ccrNewVersion({
        installed: true,
        version: "2.1.354",
        latest: "2.1.354",
      })
    ).toBeNull()
    expect(
      m.ccrNewVersion({
        installed: true,
        version: "2.1.360",
        latest: "2.1.354",
      })
    ).toBeNull()
  })

  it("再查一次发的是 ccr_check", async () => {
    const m = await load()
    h.call.mockResolvedValue({ ...base, latest: "2.1.354" })
    await m.selfCcr("ccr_check")
    expect(h.call).toHaveBeenCalledWith("cowork_team", { op: "ccr_check" })
  })
})

describe("primeSelfCcr：模型菜单要知道有没有新版本，自己问一次", () => {
  it("控制面有 ai_accounts 才问；10 分钟内只问一次；问不到不抛", async () => {
    const m = await load()
    m.resetAiAccountsCapabilityForTests(true)
    h.call.mockResolvedValue({ ...base, latest: "2.1.354" })
    m.primeSelfCcr()
    m.primeSelfCcr()
    await vi.waitFor(() => expect(m.selfCcrNewVersionNow()).toBe("2.1.354"))
    expect(h.call).toHaveBeenCalledTimes(1)
    expect(h.call).toHaveBeenCalledWith("cowork_team", { op: "ccr" })

    const m2 = await load()
    m2.resetAiAccountsCapabilityForTests(false)
    h.call.mockClear()
    m2.primeSelfCcr()
    await Promise.resolve()
    expect(h.call).not.toHaveBeenCalled()

    const m3 = await load()
    m3.resetAiAccountsCapabilityForTests(true)
    h.call.mockRejectedValue(new Error("offline"))
    expect(() => m3.primeSelfCcr()).not.toThrow()
    await Promise.resolve()
    expect(m3.selfCcrNewVersionNow()).toBeNull()
  })
})

describe("团队管理：员工的 ccr 带 latest", () => {
  it("normalizeAdminCcr 认 latest，格式不对当没有", async () => {
    const { normalizeAdminCcr } = await import("./admin")
    expect(
      normalizeAdminCcr({
        installed: true,
        version: "2.1.339",
        latest: "2.1.354",
      }).latest
    ).toBe("2.1.354")
    expect(
      normalizeAdminCcr({ installed: true, latest: "x; y" }).latest
    ).toBeNull()
    expect(normalizeAdminCcr({ installed: true }).latest).toBeNull()
  })
})
