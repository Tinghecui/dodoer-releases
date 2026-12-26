// 每一页的「影响到谁」标在哪、标的是哪一种（2026-12-24 定的表）：整页一样的
// 只在页标题标一次，混着的每张卡各标一个，总在标题那一行的最右边。
import type { ComponentType } from "react"
import { cleanup, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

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
import type { SettingsPageKey } from "@/lib/settings-paths"
import type { SettingsTargetKind } from "@/lib/settings-scope"

const m = vi.hoisted(() => ({
  target: "web" as string,
  phone: false,
  portal: true,
  search: "",
  answers: {} as Record<string, unknown>,
}))

vi.mock("@/lib/transport", async (original) => {
  const transport = {
    call: async (command: string) => {
      if (command in m.answers) return m.answers[command]
      throw new Error(`no answer for ${command}`)
    },
    subscribe: async () => () => {},
  }
  return {
    ...(await original<object>()),
    getTransport: () => transport,
    getShellTransport: () => transport,
    isDesktop: () => m.target !== "web",
    isRemoteDesktopMode: () => m.target === "remote",
    getActiveRemoteConnectionId: () => (m.target === "remote" ? 1 : null),
  }
})
vi.mock("@/components/settings/settings-scope", () => ({
  useSettingsTarget: () => ({ kind: m.target }),
}))
vi.mock("@/hooks/use-platform", () => ({
  usePlatform: () => ({
    platform: "windows",
    isMac: false,
    isWindows: true,
    isLinux: false,
  }),
}))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => m.phone }))
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(m.search),
  usePathname: () => "/settings",
}))
vi.mock("@/lib/cowork/info", async (original) => {
  const info = () => ({
    product: "Cowork",
    projectsRoot: null,
    portal: m.portal,
    updateDisabled: false,
  })
  return {
    ...(await original<object>()),
    useCoworkInfo: info,
    useCoworkInfoLoaded: () => true,
    isCoworkInfoLoaded: () => true,
    loadCoworkInfo: async () => info(),
  }
})
vi.mock("@/components/i18n-provider", () => ({
  useAppI18n: () => ({
    languageSettings: { mode: "system", language: "en" },
    languageSettingsLoaded: true,
    setLanguageSettings: vi.fn(),
  }),
}))
vi.mock("@/components/providers/update-provider", () => ({
  useAppUpdate: () => ({
    state: { seq: 0, status: "idle" },
    isUpdating: false,
    restartCountdown: null,
    isRollingBack: false,
    isRestarting: false,
    hydrated: true,
    isBusy: false,
    available: null,
    currentVersion: "1.2.3",
    channel: null,
    blocked: false,
    checking: false,
    checkError: null,
    lastCheckedAt: null,
    selfUpdateSupported: false,
    liveProgress: false,
    runtime: undefined,
    rollbackAvailable: false,
    selfUpdateBlocker: null,
    canInstallInPlace: false,
    checkNow: async () => {},
    refreshLocalStatus: async () => {},
    startUpdate: async () => {},
    restart: async () => {},
    rollback: async () => {},
  }),
}))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import SettingsAccountPage from "@/app/settings/account/page"
import SettingsAgentsPage from "@/app/settings/agents/page"
import SettingsAppearancePage from "@/app/settings/appearance/page"
import SettingsBrowserPage from "@/app/settings/browser/page"
import SettingsChatChannelsPage from "@/app/settings/chat-channels/page"
import SettingsCollaborationPage from "@/app/settings/collaboration/page"
import SettingsComputerUsePage from "@/app/settings/computer-use/page"
import SettingsDataPage from "@/app/settings/data/page"
import SettingsLogsPage from "@/app/settings/logs/page"
import SettingsMcpPage from "@/app/settings/mcp/page"
import SettingsNotificationsPage from "@/app/settings/notifications/page"
import SettingsQuickMessagesPage from "@/app/settings/quick-messages/page"
import SettingsShortcutsPage from "@/app/settings/shortcuts/page"
import SettingsSkillsPage from "@/app/settings/skills/page"
import SettingsSystemPage from "@/app/settings/system/page"
import SettingsTeamAdminPage from "@/app/settings/team-admin/page"
import SettingsTerminalPage from "@/app/settings/terminal/page"
import SettingsVersionControlPage from "@/app/settings/version-control/page"
import { AppearanceProvider } from "@/components/appearance-provider"
import { resetTeamAdminAccessForTests } from "@/lib/cowork/admin"
import { SETTINGS_PAGE_SCOPE } from "@/lib/settings-paths"

const PAGES: Partial<Record<SettingsPageKey, ComponentType>> = {
  account: SettingsAccountPage,
  notifications: SettingsNotificationsPage,
  chat_channels: SettingsChatChannelsPage,
  appearance: SettingsAppearancePage,
  shortcuts: SettingsShortcutsPage,
  agents: SettingsAgentsPage,
  mcp: SettingsMcpPage,
  skills: SettingsSkillsPage,
  collaboration: SettingsCollaborationPage,
  quick_messages: SettingsQuickMessagesPage,
  terminal: SettingsTerminalPage,
  version_control: SettingsVersionControlPage,
  browser: SettingsBrowserPage,
  computer_use: SettingsComputerUsePage,
  team_admin: SettingsTeamAdminPage,
  system: SettingsSystemPage,
  data: SettingsDataPage,
  logs: SettingsLogsPage,
}

/** 标记不在上面这张表里的页，各有各的说法 */
const ELSEWHERE: Partial<Record<SettingsPageKey, string>> = {
  web_service: "只有只用本机的桌面 app 才有这一页，那里不画",
  changelog: "只能看，没有能改的，说不上影响到谁",
}

const ALL = { ar, de, en, es, fr, ja, ko, pt, "zh-CN": zhCN, "zh-TW": zhTW }
const nav = en.SettingsShell.nav
const look = en.AppearanceSettings
type Marks = [title: string, kind: "device" | "account" | "others"][]

/** 页标题的字；没列的就是菜单上的名字 */
const TITLE: Partial<Record<SettingsPageKey, string>> = {
  chat_channels: en.ChatChannelSettings.sectionTitle,
  agents: en.AcpAgentSettings.title,
  shortcuts: en.ShortcutSettings.sectionTitle,
  collaboration: en.CollaborationSettings.sectionTitle,
  quick_messages: en.QuickMessagesSettings.title,
  version_control: en.VersionControlSettings.sectionTitle,
  computer_use: en.ComputerUse.settings.pageTitle,
  team_admin: en.CoworkTeam.adminTitle,
  data: en.SystemSettings.dataTitle,
  logs: en.LogsSettings.sectionTitle,
}
const whole = (page: SettingsPageKey, kind: Marks[number][1]): Marks => [
  [TITLE[page] ?? nav[page], kind],
]

const WEB: Partial<Record<SettingsPageKey, Marks>> = {
  account: whole("account", "account"),
  // 按列标；「手机」那一列要服务器说能推才有，见 notification-settings.test.tsx
  notifications: [
    [en.NotificationSettings.columnDesktop, "device"],
    [en.NotificationSettings.columnSound, "device"],
    [en.NotificationSettings.columnBots, "account"],
    // 看没看过记在这个浏览器里
    [en.ClearUnreadSettings.title, "device"],
  ],
  chat_channels: whole("chat_channels", "account"),
  appearance: [
    [en.SystemSettings.languageTitle, "account"],
    [look.sectionTitle, "device"],
    [look.themeColor.sectionTitle, "device"],
    // 标题按钮里还写着现在用没用自定义
    [look.customStyle.sectionTitle + look.customStyle.summaryDefault, "device"],
    [look.zoomLevel.sectionTitle, "device"],
    [look.fonts.sectionTitle, "device"],
    [look.workspaceBackground.sectionTitle, "device"],
    [look.welcomePanel.sectionTitle, "device"],
    [look.chatAnimations.sectionTitle, "device"],
    [en.HtmlCodePreview.settingsTitle, "device"],
    [look.chatWidth.sectionTitle, "device"],
    [en.MentionPanelSettings.title, "device"],
    // 宠物装在服务器上，换一个浏览器也在
    [en.Pet.manager.title, "account"],
  ],
  shortcuts: whole("shortcuts", "device"),
  agents: whole("agents", "account"),
  mcp: whole("mcp", "account"),
  // 存在服务器上，两个标签都是
  skills: whole("skills", "account"),
  collaboration: whole("collaboration", "account"),
  quick_messages: whole("quick_messages", "account"),
  terminal: whole("terminal", "account"),
  version_control: whole("version_control", "account"),
  browser: [
    [nav.agents, "account"],
    [en.BrowserSettings.rulesTitle, "device"],
    [en.BrowserSettings.sourceTerminal, "device"],
  ],
  team_admin: whole("team_admin", "others"),
  // 网页版里更新的是服务器
  system: [[en.SystemSettings.versionTitle, "account"]],
  data: whole("data", "account"),
  logs: whole("logs", "account"),
}

/** 画出来的标记，从上到下：在哪个标题那一行、是哪一种 */
function marks(): Marks {
  return [
    ...document.querySelectorAll<HTMLElement>("button[data-scope-mark]"),
  ].map((mark) => {
    // 最右边：同一行里它后面没有别的了
    expect(mark.nextElementSibling).toBeNull()
    let line: HTMLElement | null = mark.parentElement
    const heading = "h1, h2, th[scope=col], [data-slot=label]"
    const find = (node: HTMLElement | null) =>
      node?.matches(heading) ? node : node?.querySelector(heading)
    while (line && !find(line)) line = line.parentElement
    // 标记里可能有名字的首字，不算标题的字
    const title = find(line)?.cloneNode(true) as HTMLElement | undefined
    title?.querySelectorAll("[data-scope-mark]").forEach((el) => el.remove())
    return [
      title?.textContent ?? "",
      mark.dataset.scopeMark as Marks[number][1],
    ]
  })
}

function show(page: SettingsPageKey) {
  const Page = PAGES[page]
  if (!Page) throw new Error(`no page for ${page}`)
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <AppearanceProvider>
        <Page />
      </AppearanceProvider>
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  resetTeamAdminAccessForTests()
  m.target = "web"
  m.phone = false
  m.portal = true
  m.search = ""
  m.answers = {
    cowork_team: {
      me: { name: "lin", label: "Lin" },
      admin: true,
      applicable: true,
      enabled: true,
      leaderOf: [],
      members: [],
      capabilities: [],
      portalUrl: null,
    },
    mcp_scan_local: [],
    get_browser_tools_settings: { enabled: false, eval: false },
    get_crash_report_settings: { enabled: true },
    get_system_autostart_settings: { enabled: false },
  }
})

describe("网页版", () => {
  it("每一页都说清楚了标在哪", () => {
    // 电脑操作网页版没有，在下面连服务器的窗口里看
    const said = [
      ...Object.keys(WEB),
      ...Object.keys(ELSEWHERE),
      "computer_use",
    ]
    expect(said.sort()).toEqual(Object.keys(SETTINGS_PAGE_SCOPE).sort())
  })

  it.each(Object.entries(WEB) as [SettingsPageKey, Marks][])(
    "%s",
    async (page, want) => {
      show(page)
      await waitFor(() => expect(marks()).toEqual(want))
    }
  )
})

it("智能体的「模型供应商」标签：也只有页标题那一个", async () => {
  m.search = "tab=providers"
  m.answers.list_model_providers = []
  show("agents")
  await screen.findByText(en.ModelProviderSettings.noProviders)
  expect(marks()).toEqual(whole("agents", "account"))
})

describe("手机", () => {
  it("内置浏览器只剩智能体那一张卡", async () => {
    m.phone = true
    show("browser")
    await waitFor(() => expect(marks()).toEqual([[nav.agents, "account"]]))
  })

  it("外观里没有宠物，其余和网页版一样", async () => {
    m.phone = true
    show("appearance")
    await waitFor(() => expect(marks()).toEqual(WEB.appearance?.slice(0, -1)))
  })
})

describe("连着服务器的桌面窗口", () => {
  beforeEach(() => {
    m.target = "remote"
  })

  it("电脑操作：都在提供它的那台机器上，整页一个", async () => {
    show("computer_use")
    await waitFor(() =>
      expect(marks()).toEqual(whole("computer_use", "account"))
    )
  })

  it("系统：更新的是这台电脑上的 app", async () => {
    show("system")
    await waitFor(() =>
      expect(marks()).toEqual([
        [en.SystemSettings.versionTitle, "device"],
        [en.CrashReportSettings.title, "device"],
      ])
    )
  })

  it("内置浏览器：智能体的两个开关在服务器上，别的都在这台电脑上", async () => {
    show("browser")
    await waitFor(() =>
      expect(marks()).toEqual([
        [nav.agents, "account"],
        [en.BrowserSettings.defaultTargetTitle, "device"],
        [en.BrowserSettings.rulesTitle, "device"],
        [en.ChromeSettings.title, "device"],
        [en.BrowserSettings.sourceTerminal, "device"],
        [en.BrowserSettings.title, "device"],
      ])
    )
  })
})

describe("数据与同步：说明里写的地方", () => {
  const { dataDescription, dataDescriptionOnServer } = en.SystemSettings
  it.each([
    ["web", dataDescriptionOnServer],
    ["remote", dataDescriptionOnServer],
    ["child", dataDescription],
    ["embedded", dataDescription],
    ["client", dataDescription],
  ])("%s", async (kind, text) => {
    m.target = kind
    show("data")
    const said = [dataDescription, dataDescriptionOnServer].filter((it) =>
      screen.queryByText(it)
    )
    expect(said).toEqual([text])
  })

  const THIS_MACHINE: Record<keyof typeof ALL, string> = {
    ar: "هذا الجهاز",
    de: "dieses Geräts",
    en: "this machine",
    es: "este equipo",
    fr: "cette machine",
    ja: "このマシン",
    ko: "이 기기",
    pt: "desta máquina",
    "zh-CN": "这台设备",
    "zh-TW": "這台裝置",
  }
  it.each(Object.keys(ALL) as (keyof typeof ALL)[])(
    "%s：数据在服务器上时不说「这台设备」",
    (locale) => {
      const text = ALL[locale].SystemSettings
      expect(text.dataDescription).toContain(THIS_MACHINE[locale])
      expect(text.dataDescriptionOnServer).toBeTruthy()
      expect(text.dataDescriptionOnServer).not.toContain(THIS_MACHINE[locale])
    }
  )
})

describe("只用本机的桌面 app：一个也不画", () => {
  it.each(
    (["embedded", "child", "client"] as SettingsTargetKind[]).flatMap((kind) =>
      (["appearance", "terminal", "browser", "system", "data"] as const).map(
        (page) => [kind, page] as const
      )
    )
  )("%s：%s", async (kind, page) => {
    m.target = kind
    show(page)
    await waitFor(() => expect(document.querySelector("h1, h2")).not.toBeNull())
    expect(document.querySelectorAll("[data-scope-mark]")).toHaveLength(0)
    cleanup()
  })
})
