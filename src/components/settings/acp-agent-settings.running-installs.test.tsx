/**
 * 正在装智能体时切走再回来、刷新、另开一个窗口（设置菜单收尾第 6 项，2026-12-26）：
 * 原来看不到在装，「安装」还能点，再点就发出第二个。现在打开时问服务端，接着显示在装，
 * 装完重新体检；服务端同一个智能体同时只装一个，没接的那次说清楚，再跟上正在装的。
 */
import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { toast } from "sonner"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import zhMessages from "@/i18n/messages/zh-CN.json"
import {
  acpDetectAgentLocalVersion,
  acpGetAgentStatus,
  acpListAgents,
  acpPreflight,
  acpPrepareNpxAgent,
  acpRunningInstalls,
  listModelProviders,
} from "@/lib/api"
import { subscribe } from "@/lib/platform"
import type {
  AcpAgentInfo,
  AgentInstallEvent,
  RunningInstall,
} from "@/lib/types"

import { AcpAgentSettings } from "./acp-agent-settings"

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      typeof value === "function" ? vi.fn(() => new Promise(() => {})) : value,
    ])
  )
})
vi.mock("next/navigation", () => {
  const params = new URLSearchParams()
  return { useSearchParams: () => params }
})
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  subscribe: vi.fn(async () => () => {}),
}))
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}))

function agent(overrides: Partial<AcpAgentInfo>): AcpAgentInfo {
  return {
    agent_type: "gemini",
    skills_capable: true,
    registry_id: "gemini",
    registry_version: "0.60.0",
    supports_custom_version: false,
    name: "Gemini CLI",
    description: "",
    available: true,
    distribution_type: "npx",
    is_acp_adapter: false,
    custom_source: null,
    enabled: true,
    sort_order: 0,
    installed_version: null,
    host_tools_agent_mode: false,
    env: {},
    config_json: null,
    config_file_path: null,
    codex_auth_json: null,
    cline_secrets_json: null,
    codex_config_toml: null,
    codex_model_catalog: null,
    codex_sandbox_settings: null,
    grok_config_toml: null,
    grok_settings: null,
    hermes_config_yaml: null,
    cursor_cli_config_json: null,
    cursor_settings: null,
    model_provider_id: null,
    icon_url: null,
    ...overrides,
  }
}
const installing = (task_id = "t-1"): RunningInstall => ({
  target: { kind: "agent", agent_type: "gemini" },
  action: "install",
  task_id,
})

const tree = (active = true) => (
  <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
    <AcpAgentSettings active={active} />
  </NextIntlClientProvider>
)
/** 过几毫秒，把这段时间里该回的都回了 */
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
async function open() {
  const view = render(tree())
  await pass(50)
  // 没装的在「可以添加的智能体」里；只有它一个，默认就选中
  expect(screen.getAllByText("Gemini CLI").length).toBeGreaterThan(0)
  return view
}
const installButton = () => screen.getByRole("button", { name: "安装" })
const spinning = () => installButton().querySelector(".animate-spin") !== null

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  vi.mocked(subscribe).mockResolvedValue(() => {})
  vi.mocked(acpListAgents).mockResolvedValue([agent({})])
  vi.mocked(listModelProviders).mockResolvedValue([])
  vi.mocked(acpRunningInstalls).mockResolvedValue([])
  vi.mocked(acpDetectAgentLocalVersion).mockResolvedValue(null)
  vi.mocked(acpGetAgentStatus).mockResolvedValue({
    available: true,
  } as unknown as Awaited<ReturnType<typeof acpGetAgentStatus>>)
  vi.mocked(acpPreflight).mockResolvedValue({
    agent_type: "gemini",
    agent_name: "Gemini CLI",
    passed: true,
    checks: [],
  } as unknown as Awaited<ReturnType<typeof acpPreflight>>)
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("智能体：正在装时切走再回来", () => {
  it("没有在装的：能点；不一直问", async () => {
    await open()
    expect(installButton()).toBeEnabled()
    const asked = vi.mocked(acpRunningInstalls).mock.calls.length
    await pass(20_000)
    expect(acpRunningInstalls).toHaveBeenCalledTimes(asked)
  })

  it("回来时还在装：转着圈、点不动；装完显示装好的版本", async () => {
    vi.mocked(acpRunningInstalls).mockResolvedValue([installing()])
    await open()
    expect(installButton()).toBeDisabled()
    expect(spinning()).toBe(true)
    fireEvent.click(installButton())
    expect(acpPrepareNpxAgent).not.toHaveBeenCalled()

    await pass(6_000)
    expect(installButton()).toBeDisabled()
    vi.mocked(acpRunningInstalls).mockResolvedValue([])
    vi.mocked(acpDetectAgentLocalVersion).mockResolvedValue("0.60.0")
    await pass(3_000)
    expect(screen.queryByRole("button", { name: "安装" })).toBeNull()
    expect(screen.getByRole("button", { name: "卸载" })).toBeEnabled()
    const asked = vi.mocked(acpRunningInstalls).mock.calls.length
    await pass(20_000)
    expect(acpRunningInstalls).toHaveBeenCalledTimes(asked)
  })

  it("回来以后的安装日志接着显示", async () => {
    let send: (event: AgentInstallEvent) => void = () => {}
    vi.mocked(subscribe).mockImplementation(async (event, handler) => {
      if (event === "app://agent-install") {
        send = handler as unknown as typeof send
      }
      return () => {}
    })
    vi.mocked(acpRunningInstalls).mockResolvedValue([installing("t-9")])
    await open()
    act(() =>
      send({ task_id: "t-9", kind: "log", payload: "added 12 packages" })
    )
    act(() => send({ task_id: "other", kind: "log", payload: "别的" }))
    expect(screen.getByText("added 12 packages")).toBeInTheDocument()
    expect(screen.queryByText("别的")).toBeNull()
  })

  it("装失败了：又能点", async () => {
    vi.mocked(acpRunningInstalls).mockResolvedValue([installing()])
    await open()
    vi.mocked(acpRunningInstalls).mockResolvedValue([])
    await pass(3_000)
    expect(installButton()).toBeEnabled()
    expect(spinning()).toBe(false)
  })

  it("中间断了一下网：接着问，装完照样放开", async () => {
    vi.mocked(acpRunningInstalls).mockResolvedValue([installing()])
    await open()
    vi.mocked(acpRunningInstalls).mockRejectedValue(new Error("offline"))
    await pass(5_000)
    expect(installButton()).toBeDisabled()
    vi.mocked(acpRunningInstalls).mockResolvedValue([])
    await pass(3_000)
    expect(installButton()).toBeEnabled()
  })

  it("回到前面的那一问正好失败：接着问，不会一直转圈", async () => {
    vi.mocked(acpRunningInstalls).mockResolvedValue([installing()])
    const view = await open()
    view.rerender(tree(false))
    await pass(50)
    vi.mocked(acpRunningInstalls).mockRejectedValueOnce(new Error("offline"))
    view.rerender(tree(true))
    await pass(50)
    expect(spinning()).toBe(true)
    vi.mocked(acpRunningInstalls).mockResolvedValue([])
    await pass(5_000)
    expect(installButton()).toBeEnabled()
    expect(spinning()).toBe(false)
  })

  it("老的服务端没有这个接口：照旧能点，不反复问", async () => {
    vi.mocked(acpRunningInstalls).mockRejectedValue(new Error("404"))
    await open()
    expect(installButton()).toBeEnabled()
    const asked = vi.mocked(acpRunningInstalls).mock.calls.length
    await pass(20_000)
    expect(acpRunningInstalls).toHaveBeenCalledTimes(asked)
  })

  it("打开以后别处才开始装：点了没被接，说正在装，再跟上那一次", async () => {
    await open()
    vi.mocked(acpRunningInstalls).mockResolvedValue([installing()])
    vi.mocked(acpPrepareNpxAgent).mockRejectedValue(
      new Error(
        "protocol error: Gemini CLI is already being installed or removed"
      )
    )
    fireEvent.click(installButton())
    await pass(50)
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(vi.mocked(toast.error).mock.calls[0][1]).toEqual({
      description: "Gemini CLI 正在安装或卸载，等它完成再试。",
    })
    expect(installButton()).toBeDisabled()
    expect(spinning()).toBe(true)
  })

  it("自己点的：只发一次，装的时候不反复问", async () => {
    let done: (version: string) => void = () => {}
    vi.mocked(acpPrepareNpxAgent).mockReturnValue(
      new Promise((resolve) => {
        done = resolve
      })
    )
    await open()
    vi.mocked(acpRunningInstalls).mockResolvedValue([installing()])
    fireEvent.click(installButton())
    await pass(50)
    const asked = vi.mocked(acpRunningInstalls).mock.calls.length
    await pass(20_000)
    expect(acpRunningInstalls).toHaveBeenCalledTimes(asked)
    expect(spinning()).toBe(true)

    vi.mocked(acpRunningInstalls).mockResolvedValue([])
    vi.mocked(acpDetectAgentLocalVersion).mockResolvedValue("0.60.0")
    await act(async () => done("0.60.0"))
    await pass(50)
    expect(screen.getByRole("button", { name: "卸载" })).toBeEnabled()
    expect(acpPrepareNpxAgent).toHaveBeenCalledTimes(1)
  })

  it("藏在别的标签后面时不问；回到前面问", async () => {
    vi.mocked(acpRunningInstalls).mockResolvedValue([installing()])
    const view = await open()
    view.rerender(tree(false))
    const asked = vi.mocked(acpRunningInstalls).mock.calls.length
    await pass(20_000)
    expect(acpRunningInstalls).toHaveBeenCalledTimes(asked)
    vi.mocked(acpRunningInstalls).mockResolvedValue([])
    view.rerender(tree(true))
    await pass(50)
    expect(installButton()).toBeEnabled()
  })
})
