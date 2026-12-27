// 本人 ccr 的更新 / 重装（设置 → 智能体 → 模型和账户）：点下去时记住原来的版本，
// 装完说得出「原来 X，现在 Y」。装一次一两分钟，期间面板可能收起、页面可能关掉
// 重开，所以进度记在模块里、原来的版本另存一份在 localStorage。
import { beforeEach, describe, expect, it, vi } from "vitest"

const env = vi.hoisted(() => ({
  call: vi.fn(),
  remote: null as number | null,
}))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: env.call }),
  getActiveRemoteConnectionId: () => env.remote,
}))
vi.mock("@/lib/telemetry", () => ({ reportError: vi.fn() }))

const view = (over: Record<string, unknown> = {}) => ({
  installed: true,
  version: "2.1.339",
  loggedIn: true,
  enabled: true,
  configured: false,
  binding: null,
  installing: false,
  installError: null,
  ...over,
})

async function load() {
  vi.resetModules()
  return import("./ai-accounts")
}

beforeEach(() => {
  localStorage.clear()
  env.call.mockReset()
  env.remote = null
})

describe("selfCcrUpdate", () => {
  it("没点过更新：没有进度", async () => {
    const m = await load()
    env.call.mockResolvedValue(view())
    await m.selfCcr()
    expect(m.selfCcrUpdateNow()).toBeNull()
  })

  it("装完版本变了：原来 X，现在 Y", async () => {
    const m = await load()
    env.call.mockResolvedValueOnce(view())
    await m.selfCcr()
    env.call.mockResolvedValueOnce(view({ installing: true }))
    await m.selfCcrUpdate()
    expect(env.call).toHaveBeenLastCalledWith("cowork_team", {
      op: "ccr_install",
    })
    expect(m.selfCcrUpdateNow()).toEqual({ phase: "running", from: "2.1.339" })

    // 还在装：进度不变
    env.call.mockResolvedValueOnce(view({ installing: true }))
    await m.selfCcr()
    expect(m.selfCcrUpdateNow()).toEqual({ phase: "running", from: "2.1.339" })

    env.call.mockResolvedValueOnce(view({ version: "2.1.354" }))
    await m.selfCcr()
    expect(m.selfCcrUpdateNow()).toEqual({
      phase: "done",
      from: "2.1.339",
      to: "2.1.354",
    })
  })

  it("装完版本没变：也算做完，from 和 to 一样", async () => {
    const m = await load()
    env.call.mockResolvedValueOnce(view({ version: "2.1.354" }))
    await m.selfCcr()
    env.call.mockResolvedValueOnce(
      view({ version: "2.1.354", installing: true })
    )
    await m.selfCcrUpdate()
    env.call.mockResolvedValueOnce(view({ version: "2.1.354" }))
    await m.selfCcr()
    expect(m.selfCcrUpdateNow()).toEqual({
      phase: "done",
      from: "2.1.354",
      to: "2.1.354",
    })
  })

  it("没装上：带服务端给的原因", async () => {
    const m = await load()
    env.call.mockResolvedValueOnce(view())
    await m.selfCcr()
    env.call.mockResolvedValueOnce(view({ installing: true }))
    await m.selfCcrUpdate()
    env.call.mockResolvedValueOnce(view({ installError: "下载超时" }))
    await m.selfCcr()
    expect(m.selfCcrUpdateNow()).toEqual({
      phase: "failed",
      from: "2.1.339",
      message: "下载超时",
    })
  })

  it("点下去到服务端开始装之间来的旧应答，不当成装完了", async () => {
    const m = await load()
    env.call.mockResolvedValueOnce(view())
    await m.selfCcr()
    let started!: (v: unknown) => void
    env.call.mockReturnValueOnce(new Promise((r) => (started = r)))
    const pending = m.selfCcrUpdate()
    // 面板自己的轮询、窗口拿到焦点时的那一次：这时服务端还没开始装
    env.call.mockResolvedValueOnce(view())
    await m.selfCcr()
    expect(m.selfCcrUpdateNow()).toEqual({ phase: "running", from: "2.1.339" })
    started(view({ installing: true }))
    await pending
    expect(m.selfCcrUpdateNow()).toEqual({ phase: "running", from: "2.1.339" })
  })

  it("请求本身失败：不留进度，错误照样抛给面板", async () => {
    const m = await load()
    env.call.mockResolvedValueOnce(view())
    await m.selfCcr()
    env.call.mockRejectedValueOnce(new Error("连不上"))
    await expect(m.selfCcrUpdate()).rejects.toThrow()
    expect(m.selfCcrUpdateNow()).toBeNull()
    expect(localStorage.length).toBe(0)
  })

  it("第一次安装（原来没装）：from 是 null", async () => {
    const m = await load()
    env.call.mockResolvedValueOnce(view({ installed: false, version: null }))
    await m.selfCcr()
    env.call.mockResolvedValueOnce(
      view({ installed: false, version: null, installing: true })
    )
    await m.selfCcrUpdate()
    env.call.mockResolvedValueOnce(view({ version: "2.1.354" }))
    await m.selfCcr()
    expect(m.selfCcrUpdateNow()).toEqual({
      phase: "done",
      from: null,
      to: "2.1.354",
    })
  })

  it("装到一半关掉页面再回来：还在装就接着显示，装完了说得出原来的版本", async () => {
    let m = await load()
    env.call.mockResolvedValueOnce(view())
    await m.selfCcr()
    env.call.mockResolvedValueOnce(view({ installing: true }))
    await m.selfCcrUpdate()

    // 页面重开：模块里的状态没了
    m = await load()
    expect(m.selfCcrUpdateNow()).toBeNull()
    env.call.mockResolvedValueOnce(view({ installing: true }))
    await m.selfCcr()
    expect(m.selfCcrUpdateNow()).toEqual({ phase: "running", from: "2.1.339" })

    // 又重开一次，这回已经装完了
    m = await load()
    env.call.mockResolvedValueOnce(view({ version: "2.1.354" }))
    await m.selfCcr()
    expect(m.selfCcrUpdateNow()).toEqual({
      phase: "done",
      from: "2.1.339",
      to: "2.1.354",
    })
    // 结果只报一次：存的那份用掉了
    m = await load()
    env.call.mockResolvedValueOnce(view({ version: "2.1.354" }))
    await m.selfCcr()
    expect(m.selfCcrUpdateNow()).toBeNull()
  })

  it("存了很久的不算（装一次最多十五分钟）", async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date("2026-12-24T08:00:00Z"))
      let m = await load()
      env.call.mockResolvedValueOnce(view())
      await m.selfCcr()
      env.call.mockResolvedValueOnce(view({ installing: true }))
      await m.selfCcrUpdate()
      vi.setSystemTime(new Date("2026-12-24T09:00:00Z"))
      m = await load()
      env.call.mockResolvedValueOnce(view({ version: "2.1.354" }))
      await m.selfCcr()
      expect(m.selfCcrUpdateNow()).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it("点「知道了」以后结果收起来", async () => {
    const m = await load()
    env.call.mockResolvedValueOnce(view())
    await m.selfCcr()
    env.call.mockResolvedValueOnce(view({ version: "2.1.354" }))
    await m.selfCcrUpdate()
    expect(m.selfCcrUpdateNow()?.phase).toBe("done")
    m.dismissSelfCcrUpdate()
    expect(m.selfCcrUpdateNow()).toBeNull()
  })
})

describe("这台控制面有没有 ai_accounts，问过就记着", () => {
  it("没问过是 null；问到了记下来；没问成不记", async () => {
    const m = await load()
    expect(m.aiAccountsCapable()).toBeNull()
    env.call.mockRejectedValueOnce(new Error("断了"))
    await m.coworkCapabilities()
    expect(m.aiAccountsCapable()).toBeNull()
    env.call.mockResolvedValueOnce({ capabilities: ["ai_accounts"] })
    await m.coworkCapabilities()
    expect(m.aiAccountsCapable()).toBe(true)
    env.call.mockResolvedValueOnce({ capabilities: [] })
    await m.coworkCapabilities()
    expect(m.aiAccountsCapable()).toBe(false)
  })
})

describe("能力探测：没问成不马上再问", () => {
  it("问失败以后一分钟内不再问；过了一分钟再问；问到了就不再问", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-24T08:00:00Z"))
    try {
      const m = await load()
      env.call.mockRejectedValue(new Error("断了"))
      m.primeAiAccountsCapability()
      await vi.advanceTimersByTimeAsync(0)
      expect(env.call).toHaveBeenCalledTimes(1)
      // 出错提示每画一次都会来催一次
      for (let i = 0; i < 20; i++) m.primeAiAccountsCapability()
      await vi.advanceTimersByTimeAsync(59_000)
      m.primeAiAccountsCapability()
      await vi.advanceTimersByTimeAsync(0)
      expect(env.call).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(2_000)
      env.call.mockResolvedValue({ capabilities: ["ai_accounts"] })
      m.primeAiAccountsCapability()
      await vi.advanceTimersByTimeAsync(0)
      expect(env.call).toHaveBeenCalledTimes(2)
      expect(m.aiAccountsCapable()).toBe(true)

      await vi.advanceTimersByTimeAsync(120_000)
      m.primeAiAccountsCapability()
      await vi.advanceTimersByTimeAsync(0)
      expect(env.call).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("同时来的只问一个", async () => {
    const m = await load()
    let release: (value: unknown) => void = () => {}
    env.call.mockImplementation(
      () => new Promise((resolve) => (release = resolve))
    )
    m.primeAiAccountsCapability()
    m.primeAiAccountsCapability()
    expect(env.call).toHaveBeenCalledTimes(1)
    release({ capabilities: [] })
    await Promise.resolve()
  })
})

describe("更新进度存在本机：按主机分开", () => {
  it("连着远程主机时键带主机；换一台主机看不到上一台装到一半的进度", async () => {
    env.remote = 7
    const m = await load()
    env.call.mockResolvedValueOnce(view())
    await m.selfCcr()
    env.call.mockResolvedValueOnce(view({ installing: true }))
    await m.selfCcrUpdate()
    expect(localStorage.getItem(`${m.CCR_UPDATE_KEY}:remote-7`)).not.toBeNull()
    expect(localStorage.getItem(m.CCR_UPDATE_KEY)).toBeNull()

    // 页面重开，连的是另一台：那边没人点过更新，装完不该说「已从 X 更新到 Y」
    env.remote = 8
    const other = await load()
    env.call.mockResolvedValueOnce(view({ version: "2.1.354" }))
    await other.selfCcr()
    expect(other.selfCcrUpdateNow()).toBeNull()

    // 回到原来那台：接得上
    env.remote = 7
    const back = await load()
    env.call.mockResolvedValueOnce(view({ version: "2.1.354" }))
    await back.selfCcr()
    expect(back.selfCcrUpdateNow()).toEqual({
      phase: "done",
      from: "2.1.339",
      to: "2.1.354",
    })
  })
})
