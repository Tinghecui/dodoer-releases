/**
 * 停止安装（设置菜单收尾复核「必须改」2，2026-12-26）：卡住的安装原来停不掉，刷新、
 * 换窗口、再点一次都不行，只能重启服务。现在在装、在卸的时候旁边有「停止安装」。
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { toast } from "sonner"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import zhMessages from "@/i18n/messages/zh-CN.json"
import {
  acpClearBinaryCache,
  acpDetectAgentLocalVersion,
  acpDownloadAgentBinary,
  acpGetAgentStatus,
  acpInstallUvTool,
  acpListAgents,
  acpPreflight,
  acpPrepareNpxAgent,
  acpRunningInstalls,
  acpStopInstall,
  acpUninstallAgent,
  listModelProviders,
} from "@/lib/api"
import { subscribe } from "@/lib/platform"
import type {
  AcpAgentInfo,
  AgentInstallEvent,
  RunningInstall,
  StopInstallOutcome,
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

function agent(overrides: Partial<AcpAgentInfo> = {}): AcpAgentInfo {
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
const running = (overrides: Partial<RunningInstall> = {}): RunningInstall => ({
  target: { kind: "agent", agent_type: "gemini" },
  action: "install",
  task_id: "t-1",
  stopping: false,
  ...overrides,
})
const preflight = (checks: unknown[] = []) =>
  ({
    agent_type: "gemini",
    agent_name: "Gemini CLI",
    passed: checks.length === 0,
    checks,
  }) as unknown as Awaited<ReturnType<typeof acpPreflight>>
const uvMissing = preflight([
  {
    check_id: "uv_available",
    label: "uv runtime",
    status: "fail",
    message: "uv is not installed",
    fixes: [{ label: "Install uv", kind: "install_uv", payload: "uv" }],
  },
])
/** 服务端那一头报的「被停了」 */
const stoppedError = () => new Error("protocol error: stopped on request")

/** 等着别人来定结果的请求 */
function later<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
async function open() {
  const view = render(
    <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
      <AcpAgentSettings active />
    </NextIntlClientProvider>
  )
  await pass(50)
  expect(screen.getAllByText("Gemini CLI").length).toBeGreaterThan(0)
  return view
}
const button = (name: string) => screen.getByRole("button", { name })
const noButton = (name: string) =>
  expect(screen.queryByRole("button", { name })).toBeNull()

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  vi.mocked(subscribe).mockResolvedValue(() => {})
  vi.mocked(acpListAgents).mockResolvedValue([agent()])
  vi.mocked(listModelProviders).mockResolvedValue([])
  vi.mocked(acpRunningInstalls).mockResolvedValue([])
  vi.mocked(acpDetectAgentLocalVersion).mockResolvedValue(null)
  vi.mocked(acpGetAgentStatus).mockResolvedValue({
    available: true,
  } as unknown as Awaited<ReturnType<typeof acpGetAgentStatus>>)
  vi.mocked(acpPreflight).mockResolvedValue(preflight())
  vi.mocked(acpClearBinaryCache).mockResolvedValue(undefined)
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("停止安装", () => {
  it("没有在装的：没有这个按钮", async () => {
    await open()
    noButton("停止安装")
  })

  it("自己点的卡住了：点停止，说停了，不当成出错，马上能再装", async () => {
    const request = later<string>()
    vi.mocked(acpPrepareNpxAgent).mockReturnValueOnce(request.promise)
    const stop = later<StopInstallOutcome>()
    vi.mocked(acpStopInstall).mockReturnValue(stop.promise)
    await open()
    fireEvent.click(button("安装"))
    await pass(50)
    fireEvent.click(button("停止安装"))
    await pass(50)
    const taskId = vi.mocked(acpPrepareNpxAgent).mock.calls[0][2]
    expect(vi.mocked(acpStopInstall).mock.calls).toEqual([[taskId]])
    // 还在收尾：说正在停，点不动第二次
    expect(button("正在停止…")).toBeDisabled()
    expect(button("安装")).toBeDisabled()

    await act(async () => {
      request.reject(stoppedError())
      stop.resolve("stopped")
    })
    await pass(50)
    expect(toast.info).toHaveBeenCalledExactlyOnceWith("已停止安装 Gemini CLI")
    expect(toast.error).not.toHaveBeenCalled()
    noButton("停止安装")
    noButton("正在停止…")

    vi.mocked(acpPrepareNpxAgent).mockReturnValueOnce(new Promise(() => {}))
    fireEvent.click(button("安装"))
    await pass(50)
    expect(acpPrepareNpxAgent).toHaveBeenCalledTimes(2)
    // 再来的那一次又停得掉，按的是新的号
    fireEvent.click(button("停止安装"))
    await pass(50)
    expect(vi.mocked(acpStopInstall).mock.calls[1][0]).toBe(
      vi.mocked(acpPrepareNpxAgent).mock.calls[1][2]
    )
  })

  it("点停的那一刻装成了：照装好了报，不说停了", async () => {
    const request = later<string>()
    vi.mocked(acpPrepareNpxAgent).mockReturnValueOnce(request.promise)
    const stop = later<StopInstallOutcome>()
    vi.mocked(acpStopInstall).mockReturnValue(stop.promise)
    await open()
    fireEvent.click(button("安装"))
    await pass(50)
    fireEvent.click(button("停止安装"))
    vi.mocked(acpDetectAgentLocalVersion).mockResolvedValue("0.60.0")
    await act(async () => {
      request.resolve("0.60.0")
      stop.resolve("finished")
    })
    await pass(50)
    expect(toast.success).toHaveBeenCalledTimes(1)
    expect(toast.info).not.toHaveBeenCalled()
    expect(button("卸载")).toBeEnabled()
    noButton("停止安装")
  })

  it("请求刚发出去、服务端还没记上：接着停，直到停掉", async () => {
    const request = later<string>()
    vi.mocked(acpPrepareNpxAgent).mockReturnValueOnce(request.promise)
    vi.mocked(acpStopInstall)
      .mockResolvedValueOnce("not_running")
      .mockResolvedValueOnce("not_running")
      .mockResolvedValue("stopped")
    await open()
    fireEvent.click(button("安装"))
    await pass(10)
    fireEvent.click(button("停止安装"))
    await pass(3_000)
    expect(acpStopInstall).toHaveBeenCalledTimes(3)
    await act(async () => request.reject(stoppedError()))
    await pass(3_000)
    expect(acpStopInstall).toHaveBeenCalledTimes(3)
    expect(button("安装")).toBeEnabled()
  })

  it("下载的那种：清缓存的时候点停也停得掉", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([
      agent({ distribution_type: "binary", installed_version: "0.50.0" }),
    ])
    const clearing = later<void>()
    vi.mocked(acpClearBinaryCache).mockReturnValue(clearing.promise)
    const request = later<void>()
    vi.mocked(acpDownloadAgentBinary).mockReturnValue(request.promise)
    vi.mocked(acpStopInstall).mockResolvedValue("not_running")
    await open()
    fireEvent.click(button("升级"))
    await pass(10)
    fireEvent.click(button("停止安装"))
    await pass(1_000)
    expect(acpDownloadAgentBinary).not.toHaveBeenCalled()
    await act(async () => clearing.resolve())
    vi.mocked(acpStopInstall).mockResolvedValue("stopped")
    await pass(1_000)
    expect(acpDownloadAgentBinary).toHaveBeenCalledTimes(1)
    await act(async () => request.reject(stoppedError()))
    await pass(50)
    // 旧的已经清掉了：显示的版本跟着磁盘走
    expect(button("安装")).toBeEnabled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("卸载：在确认框里就能停", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([
      agent({ installed_version: "0.60.0" }),
    ])
    vi.mocked(acpDetectAgentLocalVersion).mockResolvedValue("0.60.0")
    const request = later<void>()
    vi.mocked(acpUninstallAgent).mockReturnValue(request.promise)
    vi.mocked(acpStopInstall).mockResolvedValue("stopped")
    await open()
    fireEvent.click(button("版本状态 通过"))
    fireEvent.click(button("卸载"))
    fireEvent.click(button("确认卸载"))
    await pass(50)
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "停止卸载",
      })
    )
    await pass(50)
    expect(vi.mocked(acpStopInstall).mock.calls).toEqual([
      [vi.mocked(acpUninstallAgent).mock.calls[0][1]],
    ])
    await act(async () => request.reject(stoppedError()))
    await pass(50)
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(toast.info).toHaveBeenCalledExactlyOnceWith("已停止卸载 Gemini CLI")
    expect(toast.error).not.toHaveBeenCalled()
    expect(button("卸载")).toBeEnabled()
  })

  it("刷新以后、另一个窗口里：停得掉那一次，停完能再装", async () => {
    vi.mocked(acpRunningInstalls).mockResolvedValue([running()])
    const stop = later<StopInstallOutcome>()
    vi.mocked(acpStopInstall).mockReturnValue(stop.promise)
    await open()
    fireEvent.click(button("停止安装"))
    await pass(50)
    expect(vi.mocked(acpStopInstall).mock.calls).toEqual([["t-1"]])
    vi.mocked(acpRunningInstalls).mockResolvedValue([])
    await act(async () => stop.resolve("stopped"))
    // 停掉了马上放开，不等下一轮去问
    await pass(100)
    expect(button("安装")).toBeEnabled()
    expect(toast.info).toHaveBeenCalledExactlyOnceWith("已停止安装 Gemini CLI")
    noButton("停止安装")
  })

  it("别的窗口点了停：这边看得到正在停，停完放开，不多报一遍", async () => {
    vi.mocked(acpRunningInstalls).mockResolvedValue([running()])
    await open()
    expect(button("停止安装")).toBeEnabled()
    vi.mocked(acpRunningInstalls).mockResolvedValue([
      running({ stopping: true }),
    ])
    await pass(2_100)
    expect(button("正在停止…")).toBeDisabled()
    vi.mocked(acpRunningInstalls).mockResolvedValue([])
    await pass(2_100)
    expect(button("安装")).toBeEnabled()
    noButton("正在停止…")
    expect(acpStopInstall).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
  })

  it("自己点的、被别的窗口停了：说停了，不当成出错", async () => {
    const request = later<string>()
    vi.mocked(acpPrepareNpxAgent).mockReturnValueOnce(request.promise)
    await open()
    fireEvent.click(button("安装"))
    await pass(50)
    await act(async () => request.reject(stoppedError()))
    await pass(50)
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.info).toHaveBeenCalledTimes(1)
    expect(button("安装")).toBeEnabled()
  })

  it("停的请求没发出去：说清楚，还能再点", async () => {
    vi.mocked(acpRunningInstalls).mockResolvedValue([running()])
    vi.mocked(acpStopInstall).mockRejectedValue(new Error("offline"))
    await open()
    fireEvent.click(button("停止安装"))
    await pass(50)
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("Gemini CLI 没停下来", {
      description: "offline",
    })
    expect(button("停止安装")).toBeEnabled()
  })

  it("等了很久还没收完：说一声，接着显示正在停", async () => {
    vi.mocked(acpRunningInstalls).mockResolvedValue([running()])
    vi.mocked(acpStopInstall).mockResolvedValue("stopping")
    await open()
    fireEvent.click(button("停止安装"))
    vi.mocked(acpRunningInstalls).mockResolvedValue([
      running({ stopping: true }),
    ])
    await pass(2_100)
    expect(toast.warning).toHaveBeenCalledTimes(1)
    expect(button("正在停止…")).toBeDisabled()
  })

  it("只有在装的那一个旁边有：换看别的智能体没有", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([
      agent(),
      agent({ agent_type: "cline", name: "Cline", sort_order: 1 }),
    ])
    vi.mocked(acpRunningInstalls).mockResolvedValue([
      running({ target: { kind: "agent", agent_type: "cline" } }),
    ])
    await open()
    noButton("停止安装")
    fireEvent.click(screen.getAllByText("Cline")[0])
    await pass(50)
    expect(button("停止安装")).toBeEnabled()
  })

  it("装 uv：自己点的停得掉", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([
      agent({ distribution_type: "uvx" }),
    ])
    vi.mocked(acpPreflight).mockResolvedValue(uvMissing)
    const request = later<void>()
    vi.mocked(acpInstallUvTool).mockReturnValue(request.promise)
    vi.mocked(acpStopInstall).mockResolvedValue("stopped")
    await open()
    fireEvent.click(button("Install uv"))
    await pass(50)
    fireEvent.click(button("停止安装"))
    await pass(50)
    expect(vi.mocked(acpStopInstall).mock.calls).toEqual([
      [vi.mocked(acpInstallUvTool).mock.calls[0][0]],
    ])
    await act(async () => request.reject(stoppedError()))
    await pass(50)
    expect(toast.info).toHaveBeenCalledExactlyOnceWith("已停止安装 uv")
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("装 uv：刷新以后还看得到在装，也停得掉", async () => {
    vi.mocked(acpListAgents).mockResolvedValue([
      agent({ distribution_type: "uvx" }),
    ])
    vi.mocked(acpPreflight).mockResolvedValue(uvMissing)
    vi.mocked(acpRunningInstalls).mockResolvedValue([
      running({ target: { kind: "uv" }, task_id: "t-uv" }),
    ])
    vi.mocked(acpStopInstall).mockResolvedValue("stopped")
    await open()
    expect(button("Install uv")).toBeDisabled()
    vi.mocked(acpRunningInstalls).mockResolvedValue([])
    fireEvent.click(button("停止安装"))
    await pass(100)
    expect(vi.mocked(acpStopInstall).mock.calls).toEqual([["t-uv"]])
    expect(toast.info).toHaveBeenCalledExactlyOnceWith("已停止安装 uv")
    expect(button("Install uv")).toBeEnabled()
  })

  it("日志里那一行不写成报错；下载半天没动静的说人话", async () => {
    let send: (event: AgentInstallEvent) => void = () => {}
    vi.mocked(subscribe).mockImplementation(async (event, handler) => {
      if (event === "app://agent-install") {
        send = handler as unknown as typeof send
      }
      return () => {}
    })
    vi.mocked(acpRunningInstalls).mockResolvedValue([running()])
    await open()
    act(() =>
      send({
        task_id: "t-1",
        kind: "failed",
        payload: "protocol error: stopped on request",
      })
    )
    expect(screen.queryByText(/^ERROR:/)).toBeNull()

    vi.mocked(acpRunningInstalls).mockResolvedValue([])
    await pass(2_100)
    vi.mocked(acpPrepareNpxAgent).mockRejectedValue(
      new Error("download failed: download timed out: no data for 60s")
    )
    fireEvent.click(button("安装"))
    await pass(50)
    expect(vi.mocked(toast.error).mock.calls[0][1]).toEqual({
      description: "下载半天没有动静，已经停下。看看网络，再试一次。",
    })
  })
})
