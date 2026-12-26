// 设置 → 智能体 → 模型和账户：ccr 的更新 / 重装、没登录时的说明、从别的窗口
// 点「管理模型和账户」过来时展开对应那一栏（设置收拢第 1 步，只改前端）。
// 只在传输层（callCoworkTeam）造假应答，ai-accounts.ts 用真的：更新进度记在它
// 的模块里，面板收起、卸掉以后还在。
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const srv = vi.hoisted(() => ({
  installed: true,
  version: "2.1.339" as string | null,
  loggedIn: true,
  installing: false,
  installError: null as string | null,
  bound: false,
  caps: ["ai_accounts"] as string[],
  calls: [] as string[],
  copied: [] as string[],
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
    version: srv.version,
    loggedIn: srv.loggedIn,
    enabled: srv.installed,
    configured: srv.bound,
    binding: srv.bound ? { by: "self", email: "w@x.test", admin: null } : null,
    installing: srv.installing,
    installError: srv.installError,
  }
}

vi.mock("@/lib/cowork/info", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cowork/info")>()),
  useCoworkInfo: () => ({ projectsRoot: null, portal: true }),
}))
vi.mock("@/lib/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/utils")>()),
  copyTextToClipboard: async (text: string) => {
    srv.copied.push(text)
    return true
  },
}))
vi.mock("@/lib/cowork/team", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cowork/team")>()),
  callCoworkTeam: async (op: string) => {
    srv.calls.push(op)
    switch (op) {
      case "status":
        return { capabilities: srv.caps }
      case "ai_accounts":
        return accountsView()
      case "ccr":
        return ccrView()
      case "ccr_install":
        srv.installing = true
        srv.installError = null
        return ccrView()
      default:
        throw new Error(`unexpected op ${op}`)
    }
  },
}))

import { dismissSelfCcrUpdate, selfCcr } from "@/lib/cowork/ai-accounts"
import {
  MODELS_ACCOUNTS_REQUEST_KEY,
  requestModelsAccounts,
} from "@/lib/cowork/models-accounts-link"
import { AgentAccountsSection } from "./ai-accounts-panel"

const installs = () => srv.calls.filter((c) => c === "ccr_install").length

function renderSection() {
  return render(
    <NextIntlClientProvider locale="zh-CN" messages={{}}>
      <AgentAccountsSection />
    </NextIntlClientProvider>
  )
}

const claudeButton = () => screen.findByRole("button", { name: /Claude Code/ })

async function openClaude() {
  renderSection()
  fireEvent.click(await claudeButton())
  return screen.findByTestId("cowork-ai-accounts-ccr")
}

/** 面板里的轮询（3 秒一次）走一拍 */
async function poll() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3100)
  })
}

beforeEach(async () => {
  Object.assign(srv, {
    installed: true,
    version: "2.1.339",
    loggedIn: true,
    installing: false,
    installError: null,
    bound: false,
    caps: ["ai_accounts"],
    copied: [],
  })
  localStorage.clear()
  // 上一条测试留在模块里的 ccr 状态和更新进度：从这一条自己设的开始
  await selfCcr()
  dismissSelfCcrUpdate()
  localStorage.clear()
  srv.calls = []
})

afterEach(() => {
  vi.useRealTimers()
})

describe("标题", () => {
  it("叫「模型和账户」，不再叫「AI 账户」", async () => {
    renderSection()
    const panel = await screen.findByTestId("cowork-ai-accounts")
    expect(panel.textContent).toContain("模型和账户")
    expect(panel.textContent).not.toContain("AI 账户")
  })
})

describe("ccr 已装：更新 / 重装", () => {
  it("已装也有「更新 / 重装」；按了先问一句，说清要下载多大、要多久、旧会话怎样，取消就什么都不做", async () => {
    const box = await openClaude()
    await waitFor(() => expect(box.textContent).toContain("已装 2.1.339"))
    fireEvent.click(screen.getByRole("button", { name: "更新 / 重装" }))

    expect(box.textContent).toContain("一百多 MB")
    expect(box.textContent).toContain("一两分钟")
    expect(box.textContent).toContain("已经开着的会话继续用旧版")
    // 没实测过的话不写死
    expect(box.textContent).not.toContain("不受影响")
    expect(installs()).toBe(0)

    fireEvent.click(screen.getByRole("button", { name: "取消" }))
    expect(box.textContent).not.toContain("一百多 MB")
    expect(installs()).toBe(0)
    expect(screen.getByRole("button", { name: "更新 / 重装" })).toBeTruthy()
  })

  it("确认以后才装；更新中写着原来的版本，按钮收起来不能再点", async () => {
    const box = await openClaude()
    fireEvent.click(await screen.findByRole("button", { name: "更新 / 重装" }))
    fireEvent.click(screen.getByRole("button", { name: "开始更新" }))
    await waitFor(() => expect(installs()).toBe(1))
    await waitFor(() =>
      expect(box.textContent).toContain("正在更新 ccr（现在是 2.1.339）")
    )
    expect(screen.queryByRole("button", { name: "更新 / 重装" })).toBeNull()
    expect(screen.queryByRole("button", { name: "开始更新" })).toBeNull()
  })

  it("装完版本变了：原来 X、现在 Y、新开的会话才生效；点「知道了」收起", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const box = await openClaude()
    fireEvent.click(await screen.findByRole("button", { name: "更新 / 重装" }))
    fireEvent.click(screen.getByRole("button", { name: "开始更新" }))
    await waitFor(() => expect(box.textContent).toContain("正在更新 ccr"))

    srv.installing = false
    srv.version = "2.1.354"
    await poll()
    await waitFor(() =>
      expect(box.textContent).toContain("已从 2.1.339 更新到 2.1.354")
    )
    expect(box.textContent).toContain("新开的会话才用新版")
    expect(box.textContent).toContain("已经开着的会话继续用旧版")
    expect(box.textContent).toContain("已装 2.1.354")
    expect(box.textContent).not.toContain("正在更新")

    fireEvent.click(screen.getByRole("button", { name: "知道了" }))
    expect(box.textContent).not.toContain("已从 2.1.339 更新到")
    expect(screen.getByRole("button", { name: "更新 / 重装" })).toBeTruthy()
  })

  it("装完版本没变：说清楚已经是最新，不说「更新到」", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    srv.version = "2.1.354"
    const box = await openClaude()
    fireEvent.click(await screen.findByRole("button", { name: "更新 / 重装" }))
    fireEvent.click(screen.getByRole("button", { name: "开始更新" }))
    await waitFor(() => expect(box.textContent).toContain("正在更新 ccr"))

    srv.installing = false
    await poll()
    await waitFor(() => expect(box.textContent).toContain("版本没变"))
    expect(box.textContent).toContain("2.1.354 已经是")
    expect(box.textContent).toContain("最新")
    expect(box.textContent).not.toContain("更新到")
  })

  it("没更新成：写原因，写现在装着的还是哪个版本，可以再点一次", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const box = await openClaude()
    fireEvent.click(await screen.findByRole("button", { name: "更新 / 重装" }))
    fireEvent.click(screen.getByRole("button", { name: "开始更新" }))
    await waitFor(() => expect(box.textContent).toContain("正在更新 ccr"))

    srv.installing = false
    srv.installError = "下载超时"
    await poll()
    await waitFor(() => expect(box.textContent).toContain("没更新成：下载超时"))
    expect(box.textContent).toContain("现在装着的还是 2.1.339")
    // 同一个原因不说两遍
    expect(box.textContent?.split("下载超时").length).toBe(2)
    expect(screen.getByRole("button", { name: "更新 / 重装" })).toBeTruthy()
  })

  it("更新中收起 Claude 那一栏再打开：还写着正在更新；收着的时候装完了，打开就是结果", async () => {
    const box = await openClaude()
    fireEvent.click(await screen.findByRole("button", { name: "更新 / 重装" }))
    fireEvent.click(screen.getByRole("button", { name: "开始更新" }))
    await waitFor(() => expect(box.textContent).toContain("正在更新 ccr"))

    fireEvent.click(await claudeButton())
    expect(screen.queryByTestId("cowork-ai-accounts-ccr")).toBeNull()
    fireEvent.click(await claudeButton())
    const again = await screen.findByTestId("cowork-ai-accounts-ccr")
    await waitFor(() =>
      expect(again.textContent).toContain("正在更新 ccr（现在是 2.1.339）")
    )

    fireEvent.click(await claudeButton())
    srv.installing = false
    srv.version = "2.1.354"
    fireEvent.click(await claudeButton())
    const done = await screen.findByTestId("cowork-ai-accounts-ccr")
    await waitFor(() =>
      expect(done.textContent).toContain("已从 2.1.339 更新到 2.1.354")
    )
  })

  it("更新中离开设置页再回来（整页卸掉重挂）：状态接得上", async () => {
    const first = renderSection()
    fireEvent.click(await claudeButton())
    fireEvent.click(await screen.findByRole("button", { name: "更新 / 重装" }))
    fireEvent.click(screen.getByRole("button", { name: "开始更新" }))
    await waitFor(() => expect(installs()).toBe(1))
    await screen.findByText(/正在更新 ccr/)
    first.unmount()

    srv.installing = false
    srv.version = "2.1.354"
    const box = await openClaude()
    await waitFor(() =>
      expect(box.textContent).toContain("已从 2.1.339 更新到 2.1.354")
    )
  })

  it("没装时的「安装」照旧一按就装，装好了说装的是哪个版本", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    srv.installed = false
    srv.version = null
    const box = await openClaude()
    fireEvent.click(await screen.findByRole("button", { name: "安装" }))
    await waitFor(() => expect(installs()).toBe(1))
    await waitFor(() => expect(box.textContent).toContain("正在装"))

    srv.installing = false
    srv.installed = true
    srv.version = "2.1.354"
    await poll()
    await waitFor(() => expect(box.textContent).toContain("ccr 2.1.354 装好了"))
    expect(box.textContent).toContain("新开的会话")
  })
})

describe("ccr 没登录", () => {
  it("写出在终端里怎么登录，命令一键复制", async () => {
    srv.loggedIn = false
    const box = await openClaude()
    await waitFor(() => expect(box.textContent).toContain("没登录"))
    // 后端没有页面内登录（这里的假传输层不回 ccr_account_status）：问过以后才画这段说明
    await waitFor(() => expect(box.textContent).toContain("终端"))
    expect(box.textContent).toContain("/login")
    expect(box.textContent).toContain("~/.claude-relay/bin/ccr")

    fireEvent.click(screen.getByRole("button", { name: "复制命令" }))
    await waitFor(() => expect(srv.copied).toEqual(["~/.claude-relay/bin/ccr"]))
    expect(await screen.findByRole("button", { name: "已复制" })).toBeTruthy()
  })

  it("登录了、没装、或者登录是绑定写进去的：不出这段说明", async () => {
    const box = await openClaude()
    await waitFor(() => expect(box.textContent).toContain("已登录"))
    expect(box.textContent).not.toContain("/login")
    expect(screen.queryByRole("button", { name: "复制命令" })).toBeNull()
  })

  it("绑定了中继账户但登录还没写进去：叫人点「重新写入登录」，不叫人去终端", async () => {
    srv.loggedIn = false
    srv.bound = true
    const box = await openClaude()
    await waitFor(() => expect(box.textContent).toContain("绑定 w@x.test"))
    expect(box.textContent).not.toContain("/login")
  })
})

describe("从别处点「管理模型和账户」过来", () => {
  it("打开设置时带着要展开的那一栏：面板一挂上就展开它，只用一次", async () => {
    requestModelsAccounts("claude_code")
    const first = renderSection()
    expect(await screen.findByTestId("cowork-ai-accounts-claude")).toBeTruthy()
    expect(localStorage.getItem(MODELS_ACCOUNTS_REQUEST_KEY)).toBeNull()
    first.unmount()

    renderSection()
    await claudeButton()
    expect(screen.queryByTestId("cowork-ai-accounts-claude")).toBeNull()
  })

  it("设置窗口本来就开着：别的窗口点过来，换到那一栏", async () => {
    renderSection()
    fireEvent.click(await claudeButton())
    await screen.findByTestId("cowork-ai-accounts-claude")

    requestModelsAccounts("codex")
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: MODELS_ACCOUNTS_REQUEST_KEY })
      )
    })
    expect(await screen.findByTestId("cowork-ai-accounts-codex")).toBeTruthy()
    expect(screen.queryByTestId("cowork-ai-accounts-claude")).toBeNull()
  })

  it("控制面没有 ai_accounts：点过来不是空的，有去门户的说明和三家的按钮", async () => {
    srv.caps = []
    requestModelsAccounts("claude_code")
    renderSection()
    const notice = await screen.findByTestId("cowork-agent-accounts-notice")
    expect(notice.textContent).toContain("CoTeam")
    expect(screen.getByRole("button", { name: "Claude Code" })).toBeTruthy()
  })
})
