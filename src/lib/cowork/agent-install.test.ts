import { afterEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  copy: vi.fn<(text: string) => Promise<boolean>>(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  base: "https://team.example.test:8443",
}))

vi.mock("@/lib/utils", () => ({ copyTextToClipboard: h.copy }))
// 桌面端连远端门户时页面地址是 localhost / tauri.localhost，服务器地址要从
// transport 取。
vi.mock("@/lib/transport", () => ({ getServerBaseUrl: () => h.base }))
vi.mock("sonner", () => ({
  toast: { success: h.toastSuccess, error: h.toastError },
}))

import {
  agentInstallAdminNote,
  agentInstallBrokenTextKey,
  agentInstallFixAction,
  copyForAdminAction,
  isPortalMode,
} from "./agent-install"
import { coworkText, type CoworkTextKey } from "./i18n"
import type { CoworkInfo } from "./info"

const PORTAL: CoworkInfo = {
  product: "Cowork",
  projectsRoot: null,
  portal: true,
  updateDisabled: false,
}

const text = (locale: string, info: CoworkInfo | null) =>
  coworkText(locale, agentInstallBrokenTextKey(info), { agent: "Codex" })

describe("agentInstallBrokenTextKey", () => {
  it("behind the portal, sends the employee to an administrator (#1111)", () => {
    expect(text("zh-CN", PORTAL)).toBe(
      "Codex 没装完整（缺少本机平台的程序包），请管理员在门户 Agent 页重装。"
    )
    expect(text("en", PORTAL)).toContain(
      "Ask an administrator to reinstall it on the portal's Agents page"
    )
  })

  it("elsewhere, points at the agent's own settings", () => {
    expect(text("zh-CN", null)).toBe(
      "Codex 没装完整（缺少本机平台的程序包），请到智能体设置里重装。"
    )
    expect(text("zh-CN", { ...PORTAL, portal: false })).toContain("智能体设置")
  })
})

const zhT = (key: CoworkTextKey, values?: Record<string, string>) =>
  coworkText("zh-CN", key, values)

describe("copy for administrator (#2985)", () => {
  afterEach(() => {
    h.copy.mockReset()
    h.toastSuccess.mockReset()
    h.toastError.mockReset()
  })

  it("only the portal counts as portal mode; unknown is not", () => {
    expect(isPortalMode(PORTAL)).toBe(true)
    expect(isPortalMode({ ...PORTAL, portal: false })).toBe(false)
    expect(isPortalMode(null)).toBe(false)
  })

  it("the note names the server and the agent", () => {
    expect(agentInstallAdminNote(zhT, "Codex", "team.example.test")).toBe(
      "服务器 team.example.test 上的 Codex 要安装或重装（命令行和适配器都要装完整），请在门户的智能体页处理。"
    )
    // 拿不到地址时也不留空。
    expect(agentInstallAdminNote(zhT, "Codex", "")).toContain("这台服务器")
  })

  it("by default names the connected server, not the page's own host", () => {
    h.base = "https://team.example.test:8443"
    expect(agentInstallAdminNote(zhT, "Codex")).toContain(
      "服务器 team.example.test:8443 上的 Codex"
    )
    // 地址解析不了时退回「这台服务器」。
    h.base = ""
    expect(agentInstallAdminNote(zhT, "Codex")).toContain("这台服务器")
  })

  it("copies the note and says it was copied", async () => {
    h.copy.mockResolvedValue(true)
    const action = copyForAdminAction(zhT, "Codex")
    expect(action.label).toBe("复制给管理员")
    action.onClick()
    await vi.waitFor(() => expect(h.toastSuccess).toHaveBeenCalled())
    expect(h.copy.mock.calls[0]![0]).toContain("Codex")
    expect(h.toastSuccess).toHaveBeenCalledWith("已复制，发给管理员就行。")
  })

  it("says so when the clipboard refuses", async () => {
    h.copy.mockResolvedValue(false)
    copyForAdminAction(zhT, "Codex").onClick()
    await vi.waitFor(() => expect(h.toastError).toHaveBeenCalled())
    expect(h.toastSuccess).not.toHaveBeenCalled()
  })

  const openSettings = vi.fn()
  const fix = (portal: boolean, notInstalled: boolean) =>
    agentInstallFixAction({
      portal,
      notInstalled,
      coworkT: zhT,
      agent: "Codex",
      openSettingsLabel: "打开 Agents 设置",
      openSettings,
    })

  it("behind the portal, a missing agent gets the copy button, not settings", () => {
    expect(fix(true, true).label).toBe("复制给管理员")
    expect(fix(true, true).onClick).not.toBe(openSettings)
  })

  it("a disabled / unreachable agent, or no portal, still opens settings", () => {
    // 已禁用、连不上：员工自己能在设置里处理。
    expect(fix(true, false)).toEqual({
      label: "打开 Agents 设置",
      onClick: openSettings,
    })
    expect(fix(false, true)).toEqual({
      label: "打开 Agents 设置",
      onClick: openSettings,
    })
  })
})
