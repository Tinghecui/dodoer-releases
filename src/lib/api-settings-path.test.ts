import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * #2740：手机布局（窄屏或 iOS 壳）下打开设置不问后端，地址在前端算，和
 * 后端 `web/handlers/folders.rs` 的 `open_settings_window` 算出来的一样；
 * 已经在设置里时不再推新历史。
 */

const mocks = vi.hoisted(() => ({
  call: vi.fn(),
  shellCall: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
}))

const desktop = vi.hoisted(() => ({ on: false }))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: mocks.call }),
  getShellTransport: () => ({ call: mocks.shellCall }),
  isDesktop: () => desktop.on,
  isRemoteDesktopMode: () => false,
  getActiveRemoteConnectionId: () => null,
  notifyRemoteDesktopUnauthorized: vi.fn(),
}))

import { openSettingsWindow, settingsPagePath } from "@/lib/api"
import type { AgentType } from "@/lib/types"
import { navigateInPage, setInPageRouter } from "@/lib/in-page-navigation"

function stubMatchMedia(matches: boolean) {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        matches,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList
  )
}

let unregister: () => void = () => {}
// 连点保护按时间算：每个用例把钟往后拨，前一个用例的那一下不算连点
let clock = Date.UTC(2026, 11, 8)

beforeEach(() => {
  clock += 60_000
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(clock)
  for (const fn of Object.values(mocks)) fn.mockReset()
  desktop.on = false
  unregister = setInPageRouter({
    push: mocks.push,
    replace: mocks.replace,
    back: mocks.back,
  })
  window.history.replaceState({}, "", "/workspace")
})

afterEach(() => {
  navigateInPage("/workspace")
  unregister()
  vi.useRealTimers()
  vi.restoreAllMocks()
  window.history.replaceState({}, "", "/")
})

// 和 folders.rs 的 open_settings_window 逐项对照
const BACKEND_ROUTES: [string | undefined, string][] = [
  ["notifications", "/settings/notifications"],
  ["appearance", "/settings/appearance"],
  ["agents", "/settings/agents"],
  ["mcp", "/settings/mcp"],
  ["skills", "/settings/skills"],
  // 「技能包」并进「技能」以后，旧的三个分区一次跳到新页面的那一组
  ["experts", "/settings/skills?tab=builtin&group=coding"],
  ["science", "/settings/skills?tab=builtin&group=science"],
  ["office-tools", "/settings/skills?tab=builtin&group=office"],
  ["collaboration", "/settings/collaboration"],
  ["browser", "/settings/browser"],
  ["computer-use", "/settings/computer-use"],
  ["version-control", "/settings/version-control"],
  ["shortcuts", "/settings/shortcuts"],
  ["system", "/settings/system"],
  ["changelog", "/settings/changelog"],
  // 后端不认识的都落到外观
  ["general", "/settings/appearance"],
  ["web-service", "/settings/appearance"],
  [undefined, "/settings/appearance"],
]

describe("settingsPagePath 和后端一致", () => {
  it.each(BACKEND_ROUTES)("%s → %s", (section, path) => {
    expect(settingsPagePath(section as never)).toBe(path)
  })

  it("agents 带合法的 agentType 才加 ?agent=", () => {
    expect(settingsPagePath("agents", { agentType: "claude_code" })).toBe(
      "/settings/agents?agent=claude_code"
    )
    expect(
      settingsPagePath("agents", { agentType: " codex " as AgentType })
    ).toBe("/settings/agents?agent=codex")
    for (const bad of ["Claude", "a-b", "x?y=1", "", "  "]) {
      expect(settingsPagePath("agents", { agentType: bad as AgentType })).toBe(
        "/settings/agents"
      )
    }
    // 别的分区不带
    expect(settingsPagePath("mcp", { agentType: "claude_code" })).toBe(
      "/settings/mcp"
    )
  })

  it("技能页带技能名：滚到那一行；不合规的名字丢掉，别的页不认", () => {
    expect(settingsPagePath("experts", { skill: "systematic-debugging" })).toBe(
      "/settings/skills?tab=builtin&group=coding&skill=systematic-debugging"
    )
    expect(settingsPagePath("skills", { skill: " ui-render " })).toBe(
      "/settings/skills?tab=builtin&skill=ui-render"
    )
    expect(settingsPagePath("experts", { skill: "a&b=1" })).toBe(
      "/settings/skills?tab=builtin&group=coding"
    )
    expect(settingsPagePath("skills", { skill: "" })).toBe("/settings/skills")
    expect(settingsPagePath("mcp", { skill: "ui-render" })).toBe(
      "/settings/mcp"
    )
  })

  it("浏览器页的 focus=chrome 照后端的白名单", () => {
    expect(settingsPagePath("browser", { focus: "chrome" })).toBe(
      "/settings/browser?focus=chrome"
    )
    expect(settingsPagePath("system", { focus: "chrome" })).toBe(
      "/settings/system"
    )
  })
})

describe("手机布局下 openSettingsWindow", () => {
  it("不问后端，直接在当前页打开", async () => {
    stubMatchMedia(true)
    await openSettingsWindow("agents", { agentType: "codex" })
    expect(mocks.call).not.toHaveBeenCalled()
    expect(mocks.shellCall).not.toHaveBeenCalled()
    expect(mocks.push).toHaveBeenCalledWith("/settings/agents?agent=codex")
  })

  it("iOS 壳里宽屏也一样", async () => {
    stubMatchMedia(false)
    ;(window as unknown as Record<string, unknown>).__CODEG_SHELL__ = "ios"
    try {
      await openSettingsWindow()
      expect(mocks.call).not.toHaveBeenCalled()
      expect(mocks.push).toHaveBeenCalledWith("/settings/appearance")
    } finally {
      delete (window as unknown as Record<string, unknown>).__CODEG_SHELL__
    }
  })

  it("已经在设置里：不带分区什么都不做，带分区用替换", async () => {
    stubMatchMedia(true)
    window.history.replaceState({}, "", "/settings/system")
    await openSettingsWindow()
    expect(mocks.push).not.toHaveBeenCalled()
    expect(mocks.replace).not.toHaveBeenCalled()

    await openSettingsWindow("mcp")
    expect(mocks.replace).toHaveBeenCalledWith("/settings/mcp")
    expect(mocks.push).not.toHaveBeenCalled()
    expect(mocks.call).not.toHaveBeenCalled()
  })

  it("连点几下：路由还没落地也只推一次", async () => {
    stubMatchMedia(true)
    await openSettingsWindow()
    await openSettingsWindow()
    await openSettingsWindow()
    expect(mocks.push).toHaveBeenCalledTimes(1)
  })

  it("宽屏照旧问后端、另开窗口", async () => {
    stubMatchMedia(false)
    const popup = { location: { href: "about:blank" }, close: vi.fn() }
    vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window)
    mocks.call.mockResolvedValue({ path: "/settings/appearance" })
    await openSettingsWindow()
    expect(mocks.call).toHaveBeenCalledWith(
      "open_settings_window",
      expect.objectContaining({ section: null })
    )
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it("更新日志：宽屏也不问后端（网页换了、后端还没重启时它不认这一页）", async () => {
    stubMatchMedia(false)
    const popup = { location: { href: "about:blank" }, close: vi.fn() }
    const open = vi
      .spyOn(window, "open")
      .mockReturnValue(popup as unknown as Window)
    await openSettingsWindow("changelog")
    expect(open).toHaveBeenCalledWith("", "settings-changelog")
    expect(popup.location.href).toBe("/settings/changelog")
    expect(mocks.call).not.toHaveBeenCalled()
  })

  it("桌面版：分区和要滚到的技能都交给外壳去开窗口", async () => {
    desktop.on = true
    stubMatchMedia(false)
    await openSettingsWindow("experts", { skill: "systematic-debugging" })
    expect(mocks.shellCall).toHaveBeenCalledWith(
      "open_settings_window",
      expect.objectContaining({
        section: "experts",
        skill: "systematic-debugging",
      })
    )
    expect(mocks.call).not.toHaveBeenCalled()
  })
})
