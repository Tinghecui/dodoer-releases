// 设置菜单按「想做什么」分成六组（2026-12-24）：每种身份看到的菜单各一条，
// 组、次序、有哪几项都写死，多一项少一项都会红。
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import ar from "@/i18n/messages/ar.json"
import de from "@/i18n/messages/de.json"
import en from "@/i18n/messages/en.json"
import es from "@/i18n/messages/es.json"
import fr from "@/i18n/messages/fr.json"
import ja from "@/i18n/messages/ja.json"
import ko from "@/i18n/messages/ko.json"
import pt from "@/i18n/messages/pt.json"
import zhCN from "@/i18n/messages/zh-CN.json"
import zhTW from "@/i18n/messages/zh-TW.json"
import type { SettingsTarget } from "@/lib/settings-scope"

const m = vi.hoisted(() => ({
  call: vi.fn(),
  info: { value: null as unknown, loaded: true },
  target: { kind: "web" } as unknown,
  mobile: false,
  narrow: false,
}))

vi.mock("next/navigation", () => ({
  usePathname: () => "/settings/appearance",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: m.call }),
  isDesktop: () => "__TAURI_INTERNALS__" in window,
}))
vi.mock("@/lib/cowork/info", () => ({
  useCoworkInfo: () => m.info.value,
  useCoworkInfoLoaded: () => m.info.loaded,
}))
vi.mock("@/hooks/use-hide-desktop-only", () => ({
  useHideDesktopOnly: () => m.mobile,
}))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => m.narrow }))
vi.mock("@/components/settings/settings-scope", async (original) => ({
  ...(await original<object>()),
  useSettingsTarget: () => m.target,
}))
vi.mock("@/components/layout/app-title-bar", () => ({
  AppTitleBar: ({ left }: { left?: ReactNode }) => (m.narrow ? left : null),
}))
vi.mock("@/components/ui/app-toaster", () => ({ AppToaster: () => null }))

import { resetTeamAdminAccessForTests } from "@/lib/cowork/admin"
import { resetChangelogForTests } from "@/lib/cowork/changelog"
import { useChangelogStore } from "@/stores/cowork-changelog-store"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"
import { SettingsShell } from "./settings-shell"

const win = window as unknown as Record<string, unknown>
const PORTAL = {
  product: "Cowork",
  projectsRoot: "/home/cw-a/work",
  portal: true,
  updateDisabled: true,
}
const REMOTE: SettingsTarget = {
  kind: "remote",
  serverName: "Cowork",
  serverUrl: "https://ws.example",
}

/** 用中文画出来，读成「组：页、页」 */
async function menu(who: {
  env?: "web" | "tauri"
  target?: SettingsTarget
  phone?: boolean
  /** 窄屏：菜单收在标题栏的按钮后面，没打开时一组都读不到。 */
  narrow?: boolean
  admin?: boolean
  info?: unknown
  changelog?: { batch: number; unseen: number }
}): Promise<string[]> {
  if (who.env === "tauri") win.__TAURI_INTERNALS__ = {}
  m.target = who.target ?? { kind: "web" }
  m.mobile = who.phone ?? false
  m.narrow = who.narrow ?? false
  m.info.value = who.info ?? null
  m.call.mockImplementation(async (command: string) => {
    if (command !== "cowork_team") throw new Error(command)
    return {
      applicable: true,
      enabled: true,
      admin: who.admin === true,
      me: { name: "alice", label: "爱丽丝" },
      leaderOf: [],
      portalUrl: null,
      ...(who.changelog ? { changelog: who.changelog } : {}),
    }
  })
  render(
    <NextIntlClientProvider locale="zh-CN" messages={zhCN}>
      <SettingsShell>
        <div />
      </SettingsShell>
    </NextIntlClientProvider>
  )
  await waitFor(() => expect(m.call).toHaveBeenCalled())
  if (who.narrow) return []
  if (who.changelog) await screen.findByRole("button", { name: /^更新日志/ })
  else if (who.admin) await screen.findByRole("button", { name: /^团队管理/ })
  else await new Promise((resolve) => setTimeout(resolve, 0))
  return [...document.querySelectorAll("[data-settings-group]")].map(
    (group) => {
      const heading = group.firstElementChild?.textContent
      const pages = within(group as HTMLElement)
        .getAllByRole("button")
        .map((button) => button.textContent)
      return `${heading}：${pages.join("、")}`
    }
  )
}

beforeEach(() => {
  resetTeamAdminAccessForTests()
  resetChangelogForTests()
  m.call.mockReset()
  m.info.loaded = true
})
afterEach(() => {
  delete win.__TAURI_INTERNALS__
})

const MINE = "我的：账户、通知、消息渠道"
const AI = "AI：智能体、技能、MCP、分工和工具、快捷消息"

describe("每种身份看到的设置菜单", () => {
  it("网页版普通员工（15 项）", async () => {
    expect(await menu({ info: PORTAL })).toEqual([
      MINE,
      "界面：外观、快捷键",
      AI,
      "工作环境：终端和网络、版本控制、内置浏览器",
      "维护：数据与同步、运行日志",
    ])
  })

  it("网页版兼管理员：多「团队」一组", async () => {
    expect(await menu({ info: PORTAL, admin: true })).toEqual([
      MINE,
      "界面：外观、快捷键",
      AI,
      "工作环境：终端和网络、版本控制、内置浏览器",
      "团队：团队管理",
      "维护：数据与同步、运行日志",
    ])
  })

  it("菜单里只有「团队管理」带标记，读屏接着页名念那句话", async () => {
    await menu({ info: PORTAL, admin: true })
    const marks = document.querySelectorAll("[data-scope-mark]")
    expect(marks).toHaveLength(1)
    expect(
      screen.getByRole("button", {
        name: `团队管理 ${zhCN.SettingsShell.scopeMark.others}`,
      })
    ).toContainElement(marks[0] as HTMLElement)
    // 它在菜单按钮里，自己不能再是按钮
    expect(marks[0].tagName).toBe("SPAN")
  })

  // 西语的「团队管理」比菜单栏宽，把标记挤出去过。jsdom 量不出宽度，这里守住
  // 做法；真的宽度在无头浏览器里量过 10 种语言
  it("名字放不下时截断名字，不挤标记，读屏照样念全名", async () => {
    await menu({ info: PORTAL, admin: true })
    const rows = [
      ...document.querySelectorAll<HTMLElement>("[data-settings-group] button"),
    ]
    expect(rows).toHaveLength(16)
    for (const row of rows) {
      const name = row.querySelector<HTMLElement>(".truncate")
      expect(name?.textContent).toBe(row.textContent)
      // 能截断的那一层，外面到按钮为止都得允许缩
      expect(name?.parentElement).toHaveClass("min-w-0")
      expect(name?.parentElement?.parentElement).toBe(row)
    }
    const mark = document.querySelector("[data-scope-mark]")
    expect(mark?.closest(".truncate")).toBeNull()
    expect(mark).toHaveClass("shrink-0")
  })

  it("手机普通员工：没有快捷键", async () => {
    expect(await menu({ info: PORTAL, phone: true })).toEqual([
      MINE,
      "界面：外观",
      AI,
      "工作环境：终端和网络、版本控制、内置浏览器",
      "维护：数据与同步、运行日志",
    ])
  })

  it("服务器有更新日志：「维护」最后多一项，有没看过的带一个点", async () => {
    expect(
      (await menu({ info: PORTAL, changelog: { batch: 3, unseen: 2 } })).pop()
    ).toBe("维护：数据与同步、运行日志、更新日志")
    screen.getByRole("button", { name: "更新日志 更新了 2 处" })
  })

  it("都看过了：没有点；手机上、连着服务器的桌面窗口也有这一项", async () => {
    const changelog = { batch: 3, unseen: 0 }
    expect((await menu({ info: PORTAL, phone: true, changelog })).pop()).toBe(
      "维护：数据与同步、运行日志、更新日志"
    )
    screen.getByRole("button", { name: "更新日志" })
    cleanup()
    resetTeamAdminAccessForTests()
    expect(
      (
        await menu({ env: "tauri", target: REMOTE, info: PORTAL, changelog })
      ).pop()
    ).toBe("维护：系统、数据与同步、运行日志、更新日志")
  })

  it("窄屏上菜单收着：点出在打开菜单的按钮上，看过就没了", async () => {
    await menu({
      info: PORTAL,
      narrow: true,
      changelog: { batch: 3, unseen: 2 },
    })
    const button = await screen.findByRole("button", {
      name: "设置 · 更新了 2 处",
    })
    expect(button.querySelector("[data-changelog-dot]")).not.toBeNull()
    act(() => useChangelogStore.getState().dismiss(3))
    expect(button).toHaveAccessibleName("设置")
    expect(button.querySelector("[data-changelog-dot]")).toBeNull()
  })

  it("桌面 app，只用本机：有电脑操作、系统、Web 服务", async () => {
    expect(await menu({ env: "tauri", target: { kind: "child" } })).toEqual([
      "我的：通知、消息渠道",
      "界面：外观、快捷键",
      AI,
      "工作环境：终端和网络、版本控制、内置浏览器、电脑操作",
      "维护：系统、数据与同步、Web 服务、运行日志",
    ])
  })

  it("桌面 app，连着公司服务器：不列 Web 服务，有系统", async () => {
    expect(await menu({ env: "tauri", target: REMOTE, info: PORTAL })).toEqual([
      MINE,
      "界面：外观、快捷键",
      AI,
      "工作环境：终端和网络、版本控制、内置浏览器、电脑操作",
      "维护：系统、数据与同步、运行日志",
    ])
  })

  it("关掉本机服务的桌面 app：只有 app 自己的几页", async () => {
    expect(await menu({ env: "tauri", target: { kind: "client" } })).toEqual([
      "我的：通知",
      "界面：外观、快捷键",
      "工作环境：终端和网络、内置浏览器、电脑操作",
      "维护：系统、数据与同步",
    ])
  })

  it("自己装的服务器、没有门户：没有账户，能更新所以有系统", async () => {
    expect(await menu({ info: null })).toEqual([
      "我的：通知、消息渠道",
      "界面：外观、快捷键",
      AI,
      "工作环境：终端和网络、版本控制、内置浏览器",
      "维护：系统、数据与同步、运行日志",
    ])
  })

  it("还不知道更新归谁管：先不列系统", async () => {
    m.info.loaded = false
    expect((await menu({ info: null })).slice(-1)).toEqual([
      "维护：数据与同步、运行日志",
    ])
  })
})

describe("名字，10 种语言", () => {
  const ALL = { ar, de, en, es, fr, ja, ko, pt, "zh-CN": zhCN, "zh-TW": zhTW }

  it.each(Object.entries(ALL))("%s：页名各不相同，不和组名重", (_l, all) => {
    const names = Object.values(all.SettingsShell.nav)
    const groups = Object.values(all.SettingsShell.group)
    expect(groups).toHaveLength(6)
    expect(new Set(names).size).toBe(names.length)
    expect(new Set(groups).size).toBe(6)
    for (const group of groups) expect(names).not.toContain(group)
  })

  it.each(Object.entries(ALL))("%s：页标题和菜单同名", (_l, all) => {
    const { nav } = all.SettingsShell
    expect(all.SystemSettings.dataTitle).toBe(nav.data)
    expect(all.CollaborationSettings.sectionTitle).toBe(nav.collaboration)
    // 内置浏览器里说「终端和网络」里的代理，写的就是菜单上的名字
    expect(all.BrowserSettings.proxyHint).toContain(nav.terminal)
  })
})

describe("各页的标记要用的「我是谁」", () => {
  it("门户模式：打开设置时问一次，不管从哪一页打开", async () => {
    act(() => useCoworkTeamStore.setState({ probed: false, identity: null }))
    await menu({ info: PORTAL })
    await waitFor(() =>
      expect(useCoworkTeamStore.getState().identity?.label).toBe("爱丽丝")
    )
  })

  it("没有门户的服务器：不问", async () => {
    act(() => useCoworkTeamStore.setState({ probed: false, identity: null }))
    await menu({ info: null })
    expect(useCoworkTeamStore.getState().probed).toBe(false)
  })
})
