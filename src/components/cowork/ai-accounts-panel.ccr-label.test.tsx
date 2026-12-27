// 走 ccr 的人：「模型和账户」那排按钮写「Claude Code · ccr」，不写「未设置」；
// 点开不说「命令行还没登录」（那说的是官方那套登录）。智能体设置里那张受管卡片
// 同一个意思的地方一起改。只在能确定走的是 ccr（装了、登录了、启用了）时这样写，
// 没配好的、还不知道的照旧。只在传输层（callCoworkTeam）造假应答。
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

const srv = vi.hoisted(() => ({
  installed: true,
  loggedIn: true,
  enabled: false,
  ccrDown: false,
  current: null as string | null,
  calls: [] as string[],
}))

function accountsView() {
  const account = {
    id: "a00000001",
    name: "网关 A",
    preset: null,
    auth: "api_key",
    baseUrl: "https://gw-a.example.test",
    key: { set: true, hint: "…1234" },
    keyField: null,
    model: "",
    models: [],
    env: [],
    current: srv.current === "a00000001",
  }
  return {
    name: "wang",
    clis: { claude: "2.1.0", codex: "0.1.0", grok: null },
    managedEnv: { claude_code: ["ANTHROPIC_BASE_URL"], codex: [], grok: [] },
    tools: [
      {
        kind: "claude",
        label: "Claude Code",
        current: srv.current,
        oauth: { supported: true, loggedIn: false },
        accounts: srv.current ? [account] : [],
      },
      {
        kind: "codex",
        label: "Codex",
        current: null,
        oauth: { supported: true, loggedIn: false },
        accounts: [],
      },
    ],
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
        if (srv.ccrDown) throw new Error("ccr 状态没读到")
        return {
          installed: srv.installed,
          version: srv.installed ? "2.1.354" : null,
          loggedIn: srv.loggedIn,
          enabled: srv.enabled,
          configured: true,
          binding: null,
          installing: false,
          installError: null,
        }
      default:
        throw new Error(`unexpected op ${op}`)
    }
  },
}))

import { aiAccounts, selfCcr } from "@/lib/cowork/ai-accounts"
import { AgentAccountsSection } from "./ai-accounts-panel"
import { ManagedAccountCard } from "./managed-account-card"

function renderSection() {
  return render(
    <NextIntlClientProvider locale="zh-CN" messages={{}}>
      <AgentAccountsSection />
    </NextIntlClientProvider>
  )
}

function renderCard(agentType: string) {
  return render(
    <NextIntlClientProvider locale="zh-CN" messages={{}}>
      <ManagedAccountCard
        agentType={agentType}
        names={["ANTHROPIC_BASE_URL"]}
        withModel={false}
        shown={false}
        onShownChange={() => {}}
      />
    </NextIntlClientProvider>
  )
}

beforeEach(async () => {
  srv.installed = true
  srv.loggedIn = true
  srv.enabled = false
  srv.ccrDown = false
  srv.current = null
  // 上一次问到的状态记在模块里，比面板活得久：每条测试从自己设的状态开始
  await selfCcr()
  await aiAccounts()
  srv.calls = []
})

describe("走 ccr 时「模型和账户」的写法", () => {
  it("启用了 ccr：按钮写「Claude Code · ccr」，别家照旧", async () => {
    srv.enabled = true
    await selfCcr()
    renderSection()

    expect(
      await screen.findByRole("button", { name: "Claude Code · ccr" })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Codex · 未设置" })
    ).toBeInTheDocument()
  })

  it("启用了 ccr、又选着一个网关账户：还是写 ccr（开了 ccr 就整个走 ccr）", async () => {
    srv.enabled = true
    srv.current = "a00000001"
    await selfCcr()
    renderSection()

    expect(
      await screen.findByRole("button", { name: "Claude Code · ccr" })
    ).toBeInTheDocument()
  })

  it("启用了 ccr：点开 Claude 不说「命令行还没登录」；Codex 照旧说", async () => {
    srv.enabled = true
    await selfCcr()
    renderSection()

    fireEvent.click(
      await screen.findByRole("button", { name: "Claude Code · ccr" })
    )
    await screen.findByTestId("cowork-ai-accounts-claude")
    expect(screen.queryByText("命令行还没登录")).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Codex · 未设置" }))
    await screen.findByTestId("cowork-ai-accounts-codex")
    expect(screen.getByText("命令行还没登录")).toBeInTheDocument()
  })

  it("没启用 ccr：和原来一样，「未设置」和「命令行还没登录」都在", async () => {
    renderSection()

    fireEvent.click(
      await screen.findByRole("button", { name: "Claude Code · 未设置" })
    )
    await screen.findByTestId("cowork-ai-accounts-claude")
    expect(screen.getByText("命令行还没登录")).toBeInTheDocument()
  })

  it("启用了但没登录（没配好）：照旧写「未设置」，点开照旧说没登录", async () => {
    srv.enabled = true
    srv.loggedIn = false
    await selfCcr()
    renderSection()

    fireEvent.click(
      await screen.findByRole("button", { name: "Claude Code · 未设置" })
    )
    await screen.findByTestId("cowork-ai-accounts-claude")
    expect(screen.getByText("命令行还没登录")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /· ccr$/ })).toBeNull()
  })

  it("没配好的选着一个网关账户：照旧写那个账户的名字", async () => {
    srv.current = "a00000001"
    renderSection()

    expect(
      await screen.findByRole("button", { name: "Claude Code · 网关 A" })
    ).toBeInTheDocument()
  })

  it("没展开 Claude 那一栏也知道走的是 ccr：面板自己问一次", async () => {
    srv.enabled = true
    // 十分钟里只问一次：前面几条测试刚问过，这里把钟拨到一小时以后
    const later = Date.now() + 60 * 60_000
    const clock = vi.spyOn(Date, "now").mockReturnValue(later)
    try {
      renderSection()

      expect(
        await screen.findByRole("button", { name: "Claude Code · ccr" })
      ).toBeInTheDocument()
      expect(srv.calls).toContain("ccr")
    } finally {
      clock.mockRestore()
    }
  })
})

describe("智能体设置里的受管卡片", () => {
  it("启用了 ccr：Claude 那张写 ccr，不写「未设置」", async () => {
    srv.enabled = true
    await selfCcr()
    renderCard("claude_code")

    const card = await screen.findByTestId("cowork-managed-account")
    await waitFor(() => expect(card).toHaveTextContent("ccr"))
    expect(card).not.toHaveTextContent("未设置")
  })

  it("启用了 ccr、又选着网关账户：不带那个账户的地址和 Key", async () => {
    srv.enabled = true
    srv.current = "a00000001"
    await selfCcr()
    await aiAccounts()
    renderCard("claude_code")

    const card = await screen.findByTestId("cowork-managed-account")
    await waitFor(() => expect(card).toHaveTextContent("ccr"))
    expect(card).not.toHaveTextContent("网关 A")
    expect(card).not.toHaveTextContent("gw-a.example.test")
  })

  it("启用了但没装好、没登录：Claude 那张照旧写「未设置」", async () => {
    srv.enabled = true
    srv.loggedIn = false
    await selfCcr()
    const first = renderCard("claude_code")
    await waitFor(() =>
      expect(screen.getByTestId("cowork-managed-account")).toHaveTextContent(
        "未设置"
      )
    )
    first.unmount()

    srv.loggedIn = true
    srv.installed = false
    await selfCcr()
    renderCard("claude_code")
    await waitFor(() =>
      expect(screen.getByTestId("cowork-managed-account")).toHaveTextContent(
        "未设置"
      )
    )
    expect(screen.getByTestId("cowork-managed-account")).not.toHaveTextContent(
      "ccr"
    )
  })

  it("Codex 那张不受影响；没启用 ccr 时 Claude 那张照旧", async () => {
    srv.enabled = true
    await selfCcr()
    const { unmount } = renderCard("codex")
    await waitFor(() =>
      expect(screen.getByTestId("cowork-managed-account")).toHaveTextContent(
        "未设置"
      )
    )
    unmount()

    srv.enabled = false
    await selfCcr()
    renderCard("claude_code")
    await waitFor(() =>
      expect(screen.getByTestId("cowork-managed-account")).toHaveTextContent(
        "未设置"
      )
    )
  })
})
