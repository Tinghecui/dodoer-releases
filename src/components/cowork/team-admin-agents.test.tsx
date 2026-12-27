import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"

const env = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: env.call }),
}))

import { ADMIN_LONG_TIMEOUT_MS, COWORK_ADMIN_COMMAND } from "@/lib/cowork/admin"
import { coworkText } from "@/lib/cowork/i18n"
import {
  AGENTS_INSTALL_POLL_MS,
  TeamAdminAgents,
  cliInstallTarget,
} from "./team-admin-agents"

// 账户、版本、时间都是编的。
const ct = (
  key: Parameters<typeof coworkText>[1],
  values?: Record<string, string>
) => coworkText("en", key, values)

const AGENTS = {
  clis: [
    { cli: "claude", version: "2.1.289", latest: "2.1.300" },
    { cli: "codex", version: null, latest: "0.160.0" },
    { cli: "grok", version: "1.0.49", latest: "1.0.49" },
  ],
  adapters: [
    { cli: "claude-agent-acp", version: "0.106.0", pinned: "0.106.0" },
    { cli: "codex-acp", version: null, pinned: "2.6.0" },
  ],
  install: null,
}

const RUNNING = {
  state: "running",
  by: "alice",
  startedAt: "2026-12-16T01:00:00Z",
  summary: "正在装 claude@2.1.300",
  error: null,
}

type Handler = (args: Record<string, unknown>) => unknown

function route(handlers: Record<string, Handler>) {
  env.call.mockImplementation(
    async (command: string, args: Record<string, unknown>) => {
      expect(command).toBe(COWORK_ADMIN_COMMAND)
      const handler = handlers[String(args.op)]
      if (!handler) throw new Error(`没料到的 op ${String(args.op)}`)
      const out = handler(args)
      if (out instanceof Error) throw out
      return out
    }
  )
}

function failWith(code: string, message: string) {
  return Object.assign(new Error(message), { error: { code, message } })
}

function agentCalls() {
  return env.call.mock.calls.filter(
    ([, args]) => (args as Record<string, unknown>).op === "agents"
  ) as [string, Record<string, unknown>, { timeoutMs?: number }][]
}

function renderAgents() {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <TeamAdminAgents portalUrl={null} />
    </NextIntlClientProvider>
  )
}

async function rowOf(cli: string) {
  await screen.findByText(cli)
  return document.querySelector(`[data-agent-cli="${cli}"]`) as HTMLElement
}

beforeEach(() => {
  env.call.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("团队管理的「智能体」标签（抢先版 7b）", () => {
  it("打开时查一次最新版；列出命令行和适配器的版本，只有要装的才有按钮", async () => {
    route({ agents: () => AGENTS })
    renderAgents()
    const claude = await rowOf("claude")
    expect(
      within(claude).getByRole("button", {
        name: ct("adminAgentsUpgrade", { version: "2.1.300" }),
      })
    ).toBeInTheDocument()
    expect(agentCalls()[0][1]).toEqual({ op: "agents", latest: true })
    expect(agentCalls()[0][2]).toEqual({ timeoutMs: ADMIN_LONG_TIMEOUT_MS })

    const codex = await rowOf("codex")
    expect(
      within(codex).getByText(ct("adminAgentsNotInstalled"))
    ).toBeInTheDocument()
    expect(
      within(codex).getByRole("button", {
        name: ct("adminAgentsInstall", { version: "0.160.0" }),
      })
    ).toBeInTheDocument()
    expect(within(await rowOf("grok")).queryByRole("button")).toBeNull()
    expect(
      within(await rowOf("claude-agent-acp")).queryByRole("button")
    ).toBeNull()
    expect(
      within(await rowOf("codex-acp")).getByRole("button", {
        name: ct("adminAgentsInstall", { version: "2.6.0" }),
      })
    ).toBeInTheDocument()
  })

  it("装之前先确认是全机操作；取消就不装", async () => {
    route({ agents: () => AGENTS })
    renderAgents()
    fireEvent.click(
      within(await rowOf("claude")).getByRole("button", {
        name: ct("adminAgentsUpgrade", { version: "2.1.300" }),
      })
    )
    const dialog = await screen.findByRole("alertdialog")
    expect(
      within(dialog).getByText(
        ct("adminAgentsConfirmTitle", { cli: "claude", version: "2.1.300" })
      )
    ).toBeInTheDocument()
    expect(
      within(dialog).getByText(ct("adminAgentsConfirmBody"))
    ).toBeInTheDocument()
    fireEvent.click(
      within(dialog).getByRole("button", { name: ct("aiAccCancel") })
    )
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
    expect(
      env.call.mock.calls.some(
        ([, args]) => (args as Record<string, unknown>).op === "agents_install"
      )
    ).toBe(false)
  })

  it("确认后装：马上显示安装中、按钮锁住；每 3 秒问一次进度（不查最新版），装完显示完成和新版本", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let phase: "idle" | "running" | "done" = "idle"
    route({
      agents: () =>
        phase === "idle"
          ? AGENTS
          : {
              ...AGENTS,
              clis: [
                {
                  cli: "claude",
                  version: phase === "done" ? "2.1.300" : "2.1.289",
                  latest: null,
                },
                ...AGENTS.clis.slice(1),
              ],
              install:
                phase === "done"
                  ? {
                      ...RUNNING,
                      state: "ok",
                      summary: "装好了：claude 2.1.300",
                    }
                  : RUNNING,
            },
      agents_install: (args) => {
        expect(args.packages).toEqual({ claude: "2.1.300" })
        phase = "running"
        return { install: RUNNING }
      },
    })
    renderAgents()
    fireEvent.click(
      within(await rowOf("claude")).getByRole("button", {
        name: ct("adminAgentsUpgrade", { version: "2.1.300" }),
      })
    )
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: ct("adminAgentsConfirm"),
      })
    )
    const record = await screen.findByText(ct("adminAgentsStateRunning"))
    expect(record.closest("[data-agents-install]")?.textContent).toContain(
      "正在装 claude@2.1.300"
    )
    expect(
      within(await rowOf("codex")).getByRole("button", {
        name: ct("adminAgentsInstall", { version: "0.160.0" }),
      })
    ).toBeDisabled()
    const install = env.call.mock.calls.find(
      ([, args]) => (args as Record<string, unknown>).op === "agents_install"
    )
    expect(install?.[2]).toEqual({ timeoutMs: ADMIN_LONG_TIMEOUT_MS })

    // 第一次问：还在装
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AGENTS_INSTALL_POLL_MS + 10)
    })
    await waitFor(() => expect(agentCalls().length).toBe(2))
    // 问进度不带 latest，用默认超时；没查的最新版沿用上次的
    expect(agentCalls()[1][1]).toEqual({ op: "agents" })
    expect(agentCalls()[1][2]).toEqual({ timeoutMs: undefined })
    expect(
      within(await rowOf("claude")).getByText("2.1.300")
    ).toBeInTheDocument()

    phase = "done"
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AGENTS_INSTALL_POLL_MS + 10)
    })
    expect(
      await screen.findByText(ct("adminAgentsStateOk"))
    ).toBeInTheDocument()
    expect(screen.getByText("装好了：claude 2.1.300")).toBeInTheDocument()
    expect(within(await rowOf("claude")).queryByRole("button")).toBeNull()
    const polled = agentCalls().length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AGENTS_INSTALL_POLL_MS * 3)
    })
    expect(agentCalls().length).toBe(polled)
  })

  it("已经有一次在装（conflict）：显示服务端的话，接着看那一次的进度", async () => {
    let installing = false
    route({
      agents: () => (installing ? { ...AGENTS, install: RUNNING } : AGENTS),
      agents_install: () => {
        installing = true
        return failWith(
          "conflict",
          "已经有安装在跑了（claude@2.1.300，2026-12-16T01:00:00Z 开始）"
        )
      },
    })
    renderAgents()
    fireEvent.click(
      within(await rowOf("codex")).getByRole("button", {
        name: ct("adminAgentsInstall", { version: "0.160.0" }),
      })
    )
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: ct("adminAgentsConfirm"),
      })
    )
    expect(await screen.findByText(/已经有安装在跑了/)).toBeInTheDocument()
    expect(
      await screen.findByText(ct("adminAgentsStateRunning"))
    ).toBeInTheDocument()
  })

  it("上次没装上：显示失败和原因；检查更新再查一次最新版", async () => {
    route({
      agents: () => ({
        ...AGENTS,
        install: {
          ...RUNNING,
          state: "failed",
          summary: "没装上：npm 装不上",
          error: "npm 装不上",
        },
      }),
    })
    renderAgents()
    expect(
      await screen.findByText(ct("adminAgentsStateFailed"))
    ).toBeInTheDocument()
    expect(screen.getByText("没装上：npm 装不上")).toBeInTheDocument()
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: ct("adminAgentsRefresh") })
      ).toBeEnabled()
    )
    fireEvent.click(
      screen.getByRole("button", { name: ct("adminAgentsRefresh") })
    )
    await waitFor(() => expect(agentCalls().length).toBe(2))
    expect(agentCalls()[1][1]).toEqual({ op: "agents", latest: true })
  })

  it("没权限、登录过期：显示团队管理那几句固定的话", async () => {
    route({ agents: () => failWith("forbidden", "x") })
    renderAgents()
    expect(
      await screen.findByText(en.CoworkTeam.adminForbidden)
    ).toBeInTheDocument()
  })
})

describe("什么时候给命令行「升级」（复核 C2）", () => {
  it("只有最新版比装着的新才升级；没装就装最新版；读不懂的不给", () => {
    expect(cliInstallTarget("2.1.289", "2.1.300")).toBe("2.1.300")
    expect(cliInstallTarget("2.1.9", "2.1.10")).toBe("2.1.10")
    expect(cliInstallTarget(null, "0.160.0")).toBe("0.160.0")
    expect(cliInstallTarget("2.1.300", "2.1.300")).toBeNull()
    // 装着的比「最新」还新：预发布版、npm 镜像落后
    expect(cliInstallTarget("2.1.301", "2.1.300")).toBeNull()
    expect(cliInstallTarget("2.1.300-beta.1", "2.1.300")).toBeNull()
    expect(cliInstallTarget("2.1.289", null)).toBeNull()
    expect(cliInstallTarget("nightly", "2.1.300")).toBeNull()
  })

  it("装着的比最新版还新：那一行没有按钮", async () => {
    route({
      agents: () => ({
        ...AGENTS,
        clis: [{ cli: "claude", version: "2.1.301", latest: "2.1.300" }],
      }),
    })
    renderAgents()
    const claude = await rowOf("claude")
    expect(within(claude).getByText("2.1.301")).toBeInTheDocument()
    expect(within(claude).queryByRole("button")).toBeNull()
  })
})

describe("离开这一页（复核 C1）", () => {
  it("卸载以后不再问进度", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    route({ agents: () => ({ ...AGENTS, install: RUNNING }) })
    const { unmount } = renderAgents()
    expect(
      await screen.findByText(ct("adminAgentsStateRunning"))
    ).toBeInTheDocument()
    // 还开着的时候确实在问
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AGENTS_INSTALL_POLL_MS + 10)
    })
    await waitFor(() => expect(agentCalls().length).toBe(2))
    unmount()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AGENTS_INSTALL_POLL_MS * 5)
    })
    expect(agentCalls().length).toBe(2)
  })
})
