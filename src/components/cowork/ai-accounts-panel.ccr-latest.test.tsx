// 设置 → 智能体 → 模型和账户：ccr 有没有新版本（设置收拢第 2 步）。
// 现在是哪个、最新是哪个；有新版给「更新」；查不到不报错、不挡按钮；老控制面
// 不回这几个字段时和原来一样。只在传输层造假应答。
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: async () => undefined }),
  getActiveRemoteConnectionId: () => null,
}))

const srv = vi.hoisted(() => ({
  version: "2.1.339" as string | null,
  installing: false,
  latest: undefined as string | null | undefined,
  latestCheckedAt: null as string | null,
  latestError: false,
  onCheck: null as (() => void) | null,
  // 安装的请求卡在路上：服务端还没回「开始装了」
  hold: null as Promise<void> | null,
  installed: true,
  calls: [] as string[],
}))

function accountsView() {
  const tool = (kind: string, label: string) => ({
    kind,
    label,
    current: null,
    oauth: { supported: false, loggedIn: false },
    accounts: [],
  })
  return {
    name: "wang",
    clis: { claude: "2.1.0", codex: "0.1.0", grok: "0.2.0" },
    managedEnv: null,
    tools: [
      tool("claude", "Claude Code"),
      tool("codex", "Codex"),
      tool("grok", "Grok"),
    ],
  }
}

function ccrView() {
  return {
    installed: srv.installed,
    version: srv.installed ? srv.version : null,
    loggedIn: true,
    enabled: true,
    configured: false,
    binding: null,
    installing: srv.installing,
    installError: null,
    // 老控制面：没有这三个字段
    ...(srv.latest === undefined
      ? {}
      : {
          latest: srv.latest,
          latestCheckedAt: srv.latestCheckedAt,
          latestError: srv.latestError,
        }),
  }
}

vi.mock("@/lib/cowork/info", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cowork/info")>()),
  useCoworkInfo: () => ({ projectsRoot: null, portal: true }),
}))
vi.mock("@/lib/cowork/team", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cowork/team")>()),
  callCoworkTeam: async (op: string) => {
    srv.calls.push(op)
    switch (op) {
      case "status":
        return { capabilities: ["ai_accounts"] }
      case "ai_accounts":
        return accountsView()
      case "ccr":
        return ccrView()
      case "ccr_check":
        srv.onCheck?.()
        return ccrView()
      case "ccr_install":
        if (srv.hold) await srv.hold
        srv.installing = true
        return ccrView()
      default:
        throw new Error(`unexpected op ${op}`)
    }
  },
}))

import { dismissSelfCcrUpdate, selfCcr } from "@/lib/cowork/ai-accounts"
import {
  dismissCcrModelsAdded,
  markCcrModelsUpdated,
  noteCcrModels,
  snapshotCcrModels,
} from "@/lib/cowork/ccr-models"
import {
  resetSelectorsCacheForTests,
  selectorsCache,
} from "@/lib/selectors-cache"
import { AgentAccountsSection } from "./ai-accounts-panel"

async function openClaude() {
  render(
    <NextIntlClientProvider locale="zh-CN" messages={{}}>
      <AgentAccountsSection />
    </NextIntlClientProvider>
  )
  fireEvent.click(await screen.findByRole("button", { name: /Claude Code/ }))
  return screen.findByTestId("cowork-ai-accounts-ccr")
}

const latestRow = () => screen.queryByTestId("cowork-ccr-latest")
const count = (op: string) => srv.calls.filter((c) => c === op).length

beforeEach(async () => {
  Object.assign(srv, {
    version: "2.1.339",
    installing: false,
    latest: undefined,
    latestCheckedAt: null,
    latestError: false,
    onCheck: null,
    hold: null,
    installed: true,
  })
  localStorage.clear()
  resetSelectorsCacheForTests()
  await selfCcr()
  dismissSelfCcrUpdate()
  dismissCcrModelsAdded()
  localStorage.clear()
  srv.calls = []
})
afterEach(() => {
  vi.useRealTimers()
})

describe("ccr 的新版本提示", () => {
  it("有新版本：写出最新是哪个，旁边给「更新」，按了走和「更新 / 重装」一样的确认", async () => {
    srv.latest = "2.1.354"
    srv.latestCheckedAt = "2026-12-24T01:00:00.000Z"
    const box = await openClaude()
    await waitFor(() => expect(latestRow()).toBeTruthy())
    expect(box.textContent).toContain("已装 2.1.339")
    expect(latestRow()?.textContent).toContain("有新版本 2.1.354")

    fireEvent.click(screen.getByRole("button", { name: "更新" }))
    expect(screen.getByTestId("cowork-ccr-update-confirm")).toBeTruthy()
    expect(count("ccr_install")).toBe(0)
    fireEvent.click(screen.getByRole("button", { name: "开始更新" }))
    await waitFor(() => expect(count("ccr_install")).toBe(1))
  })

  it("已经是最新：只说已是最新，没有那个醒目的「更新」；「更新 / 重装」照旧在", async () => {
    srv.version = "2.1.354"
    srv.latest = "2.1.354"
    srv.latestCheckedAt = "2026-12-24T01:00:00.000Z"
    await openClaude()
    await waitFor(() => expect(latestRow()?.textContent).toContain("已是最新"))
    expect(screen.queryByRole("button", { name: "更新" })).toBeNull()
    expect(screen.getByRole("button", { name: "更新 / 重装" })).toBeTruthy()
  })

  it("本机比「最新」还新（中继回退了）：不提示更新", async () => {
    srv.version = "2.1.360"
    srv.latest = "2.1.354"
    await openClaude()
    await waitFor(() => expect(latestRow()).toBeTruthy())
    expect(latestRow()?.textContent).not.toContain("有新版本")
    expect(screen.queryByRole("button", { name: "更新" })).toBeNull()
  })

  it("查不到：不报错、不挡按钮，写上次查到的；从没查到过只说查不到", async () => {
    srv.latest = "2.1.354"
    srv.latestCheckedAt = "2026-12-23T01:12:00.000Z"
    srv.latestError = true
    const box = await openClaude()
    await waitFor(() =>
      expect(latestRow()?.textContent).toContain("查不到最新版本")
    )
    expect(latestRow()?.textContent).toContain("上次查到 2.1.354")
    expect(box.querySelector(".text-destructive")).toBeNull()
    expect(
      (screen.getByRole("button", { name: "更新 / 重装" }) as HTMLButtonElement)
        .disabled
    ).toBe(false)
    // 上次查到的比本机新：照样可以点更新
    expect(screen.getByRole("button", { name: "更新" })).toBeTruthy()
  })

  it("从没查到过：只显示本机版本，加一句查不到", async () => {
    srv.latest = null
    srv.latestError = true
    const box = await openClaude()
    await waitFor(() =>
      expect(latestRow()?.textContent).toContain("查不到最新版本")
    )
    expect(latestRow()?.textContent).not.toContain("上次查到")
    expect(box.textContent).toContain("已装 2.1.339")
  })

  it("还没查过（控制面刚起来）：不写最新是哪个，只留「再查一次」", async () => {
    srv.latest = null
    await openClaude()
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "再查一次" })).toBeTruthy()
    )
    expect(latestRow()?.textContent).not.toContain("查不到")
    expect(latestRow()?.textContent).not.toContain("有新版本")
  })

  it("「再查一次」发 ccr_check，查到新版本就显示出来", async () => {
    srv.version = "2.1.354"
    srv.latest = "2.1.354"
    srv.onCheck = () => {
      srv.latest = "2.1.360"
    }
    await openClaude()
    await waitFor(() => expect(latestRow()?.textContent).toContain("已是最新"))
    fireEvent.click(screen.getByRole("button", { name: "再查一次" }))
    await waitFor(() =>
      expect(latestRow()?.textContent).toContain("有新版本 2.1.360")
    )
    expect(count("ccr_check")).toBe(1)
  })

  it("老控制面（不回 latest）：没有这一行，别的和原来一样", async () => {
    const box = await openClaude()
    await waitFor(() => expect(box.textContent).toContain("已装 2.1.339"))
    expect(latestRow()).toBeNull()
    expect(screen.queryByRole("button", { name: "再查一次" })).toBeNull()
    expect(screen.getByRole("button", { name: "更新 / 重装" })).toBeTruthy()
  })

  it("正在装的时候不提示有新版本", async () => {
    srv.latest = "2.1.354"
    srv.installing = true
    const box = await openClaude()
    await waitFor(() =>
      expect(screen.getByTestId("cowork-ccr-installing")).toBeTruthy()
    )
    expect(box.textContent).not.toContain("有新版本")
  })

  it("装完的版本和中继说的最新不一样：说清楚装上的是哪个、最新是哪个，不当成失败", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    srv.latest = "2.1.354"
    const box = await openClaude()
    await waitFor(() => expect(latestRow()).toBeTruthy())
    fireEvent.click(screen.getByRole("button", { name: "更新" }))
    fireEvent.click(screen.getByRole("button", { name: "开始更新" }))
    await waitFor(() => expect(count("ccr_install")).toBe(1))
    srv.installing = false
    srv.version = "2.1.350"
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100)
    })
    const done = await screen.findByTestId("cowork-ccr-update-done")
    expect(done.textContent).toContain("2.1.350")
    expect(done.textContent).toContain("最新是 2.1.354")
    expect(box.querySelector(".text-destructive")).toBeNull()
  })
})

// 控制面刚重启：第一次来拿时它还没问过中继，回的 latest 是空的（同时在后台
// 去问）。面板不该停在「不知道」等人点「再查一次」。
describe("第一次拿到的最新版本是空的：自己过几秒再取", () => {
  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })

  it("取到为止：不用人点，新版本自己出来；取到以后不再取", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    srv.latest = null
    await openClaude()
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "再查一次" })).toBeTruthy()
    )
    const before = count("ccr")
    await tick(1000)
    expect(count("ccr")).toBe(before) // 等几秒，不是马上
    srv.latest = "2.1.354"
    srv.latestCheckedAt = "2026-12-24T01:00:00.000Z"
    await tick(5000)
    expect(count("ccr")).toBe(before + 1)
    await waitFor(() =>
      expect(latestRow()?.textContent).toContain("有新版本 2.1.354")
    )
    await tick(60_000)
    expect(count("ccr")).toBe(before + 1)
    expect(count("ccr_check")).toBe(0) // 拿的是缓存，不催控制面去问中继
  })

  it("一直是空的：最多再取三次就不取了", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    srv.latest = null
    await openClaude()
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "再查一次" })).toBeTruthy()
    )
    const before = count("ccr")
    // 一轮一轮走：下一轮的定时器要等这一轮的结果画出来才挂上
    for (let round = 0; round < 8; round++) await tick(5_000)
    expect(count("ccr")).toBe(before + 3)
  })

  it("正在装的时候不去再取最新版本（装的进度另有人看）", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    srv.latest = null
    let release = () => {}
    srv.hold = new Promise<void>((resolve) => (release = resolve))
    await openClaude()
    fireEvent.click(await screen.findByRole("button", { name: "更新 / 重装" }))
    fireEvent.click(screen.getByRole("button", { name: "开始更新" }))
    await waitFor(() =>
      expect(screen.getByTestId("cowork-ccr-installing")).toBeTruthy()
    )
    // 请求还卡在路上：这段时间一次都不去拿
    const before = count("ccr")
    for (let round = 0; round < 4; round++) await tick(5_000)
    expect(count("ccr")).toBe(before)
    await act(async () => {
      release()
      await srv.hold
    })
  })

  it("查失败的、老控制面、没装 ccr 的：不自动再取", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    for (const setup of [
      () => Object.assign(srv, { latest: null, latestError: true }),
      () => Object.assign(srv, { latest: undefined }),
      () => Object.assign(srv, { latest: null, installed: false }),
    ]) {
      setup()
      const view = await openClaude()
      await waitFor(() => expect(count("ccr")).toBeGreaterThan(0))
      const before = count("ccr")
      await tick(60_000)
      expect(count("ccr")).toBe(before)
      expect(view).toBeTruthy()
      cleanup()
      Object.assign(srv, { latestError: false, installed: true, calls: [] })
    }
  })
})

describe("刚点了更新、服务端还没回", () => {
  it("请求还在路上就算正在装：转圈、按钮收起，不提示有新版本", async () => {
    srv.latest = "2.1.354"
    let release = () => {}
    srv.hold = new Promise<void>((resolve) => (release = resolve))
    const box = await openClaude()
    await waitFor(() =>
      expect(latestRow()?.textContent).toContain("有新版本 2.1.354")
    )
    fireEvent.click(screen.getByRole("button", { name: "更新 / 重装" }))
    fireEvent.click(screen.getByRole("button", { name: "开始更新" }))
    // 服务端一个字都还没回
    await waitFor(() =>
      expect(screen.getByTestId("cowork-ccr-installing")).toBeTruthy()
    )
    expect(srv.installing).toBe(false)
    expect(box.textContent).not.toContain("有新版本")
    expect(screen.queryByRole("button", { name: "更新 / 重装" })).toBeNull()
    expect(screen.queryByRole("button", { name: "开始更新" })).toBeNull()
    await act(async () => {
      release()
      await srv.hold
    })
    expect(screen.getByTestId("cowork-ccr-installing")).toBeTruthy()
  })
})

describe("更新以后多了哪些模型", () => {
  it("新会话报上来的列表多了两个：面板里列出来，点「知道了」收掉", async () => {
    srv.version = "2.1.354"
    srv.latest = "2.1.354"
    selectorsCache.set("claude_code", {
      modes: null,
      configOptions: [
        {
          id: "model",
          name: "Model",
          kind: {
            type: "select",
            current_value: "opus-5",
            options: [{ value: "opus-5", name: "Opus 5" }],
            groups: [],
          },
        },
      ],
    })
    snapshotCcrModels("2.1.339")
    markCcrModelsUpdated("2.1.354")
    noteCcrModels([
      { value: "opus-5", name: "Opus 5" },
      { value: "opus-5-6", name: "Opus 5.6" },
      { value: "sonnet-5-6", name: "Sonnet 5.6" },
    ])
    await openClaude()
    const added = await screen.findByTestId("cowork-ccr-models-added")
    expect(added.textContent).toContain("Opus 5.6")
    expect(added.textContent).toContain("Sonnet 5.6")
    expect(added.textContent).not.toContain("Opus 5、")
    fireEvent.click(
      Array.from(added.querySelectorAll("button")).find(
        (b) => b.textContent === "知道了"
      )!
    )
    await waitFor(() =>
      expect(screen.queryByTestId("cowork-ccr-models-added")).toBeNull()
    )
  })

  it("没有可比的：不显示这一行，也不编「更新后能用哪些新模型」", async () => {
    srv.latest = "2.1.354"
    const box = await openClaude()
    await waitFor(() => expect(latestRow()).toBeTruthy())
    expect(screen.queryByTestId("cowork-ccr-models-added")).toBeNull()
    expect(box.textContent).not.toContain("更新后可以用")
  })
})
