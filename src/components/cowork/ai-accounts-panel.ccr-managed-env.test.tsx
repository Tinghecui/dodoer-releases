// 设置 → 智能体顶上的 ccr：启用状态一变，下面智能体设置用的受管名单不刷新页面就跟着变。
// 控制面里 ccr 变成启用（点启用、重新写入登录顺手启用、后台装完自动启用）会让
// Claude 的受管名单多出 CLAUDE_CODE_EXECUTABLE、CLAUDE_CONFIG_DIR，可 ccr 的应答
// 不带 managedEnv。只在传输层（callCoworkTeam）造假应答，ai-accounts.ts 的
// aiAccounts / remember / useManagedEnvKeys 用真的。
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const srv = vi.hoisted(() => ({
  installed: true,
  installing: false,
  enabled: false,
  bound: false,
  accountsDown: false,
  calls: [] as string[],
}))

const BEFORE = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]
const AFTER = [...BEFORE, "CLAUDE_CODE_EXECUTABLE", "CLAUDE_CONFIG_DIR"]
// 控制面的名单只增不减：停用以后还是四项
let owned = BEFORE

function accountsView() {
  return {
    name: "wang",
    clis: { claude: "2.1.0", codex: null, grok: null },
    managedEnv: { claude_code: owned, codex: [], grok: [] },
    tools: [
      {
        kind: "claude",
        label: "Claude Code",
        current: "a00000001",
        oauth: { supported: true, loggedIn: false },
        accounts: [
          {
            id: "a00000001",
            name: "网关 A",
            preset: null,
            auth: "api_key",
            baseUrl: "https://gw-a.test",
            key: { set: true, hint: "sk-…1234" },
            keyField: null,
            model: "",
            models: [],
            env: [],
            current: true,
          },
        ],
      },
    ],
  }
}

function ccrView() {
  return {
    installed: srv.installed,
    version: srv.installed ? "2.1.284" : null,
    loggedIn: srv.installed,
    enabled: srv.enabled,
    configured: true,
    binding: srv.bound ? { by: "self", email: "w@x.test", admin: null } : null,
    installing: srv.installing,
    installError: null,
  }
}

function turnOn() {
  srv.enabled = true
  owned = AFTER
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
        if (srv.accountsDown) throw new Error("AI 账户没读到")
        return accountsView()
      case "ccr":
        return ccrView()
      case "ccr_enable":
        turnOn()
        return ccrView()
      case "ccr_disable":
        srv.enabled = false
        return ccrView()
      case "ccr_relogin":
        // 已装没启用时，重新写入登录顺手启用（control/src/root/agents.ts userCcrLogin）
        if (srv.installed) turnOn()
        return ccrView()
      case "ccr_install":
        srv.installing = true
        return ccrView()
      default:
        throw new Error(`unexpected op ${op}`)
    }
  },
}))

import { selfCcr, useManagedEnvKeys } from "@/lib/cowork/ai-accounts"
import { AgentAccountsSection, AiAccountsPanel } from "./ai-accounts-panel"

function Probe() {
  const keys = useManagedEnvKeys("claude_code")
  return <div data-testid="probe">{keys.join(",")}</div>
}

const probe = () => screen.getByTestId("probe").textContent
const accountLoads = () => srv.calls.filter((c) => c === "ai_accounts").length

async function openClaude() {
  render(
    <NextIntlClientProvider locale="zh-CN" messages={{}}>
      <AgentAccountsSection />
      <Probe />
    </NextIntlClientProvider>
  )
  await waitFor(() => expect(probe()).toBe(owned.join(",")))
  fireEvent.click(await screen.findByRole("button", { name: /Claude Code/ }))
  await screen.findByTestId("cowork-ai-accounts-ccr")
}

// 上一次问到的 ccr 状态记在模块里，比面板活得久：每条测试从自己设的状态开始
async function ccrKnown() {
  await selfCcr()
  srv.calls = []
}

beforeEach(async () => {
  srv.installed = true
  srv.installing = false
  srv.enabled = false
  srv.bound = false
  srv.accountsDown = false
  owned = BEFORE
  await ccrKnown()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("ccr 启用状态一变，受管名单不刷新页面就跟着变", () => {
  it("点「启用」以后，Claude 的受管名单带上 ccr 的两个变量", async () => {
    await openClaude()
    fireEvent.click(await screen.findByRole("button", { name: "启用" }))
    await screen.findByRole("button", { name: "停用" })
    await waitFor(() => expect(probe()).toBe(AFTER.join(",")))
  })

  it("「重新写入登录」顺手启用了，也重读", async () => {
    srv.bound = true
    await openClaude()
    fireEvent.click(await screen.findByRole("button", { name: "重新写入登录" }))
    await screen.findByRole("button", { name: "停用" })
    await waitFor(() => expect(probe()).toBe(AFTER.join(",")))
  })

  it("后台装完自动启用：轮询看到变成启用就重读", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    srv.installed = false
    await openClaude()
    fireEvent.click(await screen.findByRole("button", { name: "安装" }))
    await screen.findByText("正在装…")
    srv.installing = false
    srv.installed = true
    turnOn()
    await act(() => vi.advanceTimersByTimeAsync(3000))
    await screen.findByRole("button", { name: "停用" })
    await waitFor(() => expect(probe()).toBe(AFTER.join(",")))
  })

  it("别的窗口启用了：窗口拿回焦点时看到变了也重读", async () => {
    await openClaude()
    await screen.findByRole("button", { name: "启用" })
    turnOn()
    fireEvent.focus(window)
    await screen.findByRole("button", { name: "停用" })
    await waitFor(() => expect(probe()).toBe(AFTER.join(",")))
  })

  it("停用也重读一次；启用状态没变就不多读", async () => {
    turnOn()
    await ccrKnown()
    await openClaude()
    await screen.findByRole("button", { name: "停用" })
    // 打开时看一次 ccr、拿回焦点再看一次，都没变：只有面板自己加载那一次
    fireEvent.focus(window)
    await waitFor(() =>
      expect(srv.calls.filter((c) => c === "ccr").length).toBe(2)
    )
    expect(accountLoads()).toBe(1)

    fireEvent.click(screen.getByRole("button", { name: "停用" }))
    await screen.findByRole("button", { name: "启用" })
    await waitFor(() => expect(accountLoads()).toBe(2))
    expect(probe()).toBe(AFTER.join(","))
  })

  it("整个页面第一次问到 ccr：没有上一次可比，不多读", async () => {
    vi.resetModules()
    const fresh = await import("./ai-accounts-panel")
    turnOn()
    render(
      <NextIntlClientProvider locale="zh-CN" messages={{}}>
        <fresh.AgentAccountsSection />
      </NextIntlClientProvider>
    )
    fireEvent.click(await screen.findByRole("button", { name: /Claude Code/ }))
    await screen.findByRole("button", { name: "停用" })
    await act(async () => {})
    expect(accountLoads()).toBe(1)
  })

  it("重读没成：面板上说一声；下一次变了读到就消掉", async () => {
    await openClaude()
    srv.accountsDown = true
    fireEvent.click(await screen.findByRole("button", { name: "启用" }))
    expect(await screen.findByText("AI 账户没读到")).toBeTruthy()

    srv.accountsDown = false
    fireEvent.click(await screen.findByRole("button", { name: "停用" }))
    await waitFor(() => expect(screen.queryByText("AI 账户没读到")).toBeNull())
  })

  it("团队管理里替别人配的面板：本人的 ccr 变了不读本人的账户", async () => {
    render(
      <NextIntlClientProvider locale="zh-CN" messages={{}}>
        <AiAccountsPanel target="li" />
      </NextIntlClientProvider>
    )
    turnOn()
    await act(() => selfCcr())
    expect(srv.calls).toEqual(["ccr"])
  })
})
