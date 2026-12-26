// 「常规」拆掉、「系统」搬空（2026-12-24）以后，原来两页里的每一项都还在
// 某一页里，而且只在一页里。名单是照拆之前的两页一项一项抄下来的，不要因为
// 哪一项「好像没用」就从这里删掉。
import type { ComponentType } from "react"
import { render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"
import { settingsTargetFor } from "@/lib/settings-scope"
import type { SettingsPageKey } from "@/lib/settings-paths"

const m = vi.hoisted(() => ({
  desktop: true,
  phone: false,
  managed: false,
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
    isDesktop: () => m.desktop,
    isRemoteDesktopMode: () => false,
    getActiveRemoteConnectionId: () => null,
  }
})
// 硬件加速只在 Windows 和 Linux 上有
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
}))
vi.mock("@/lib/cowork/info", async (original) => {
  const info = () =>
    m.managed
      ? {
          product: "Cowork",
          projectsRoot: null,
          portal: true,
          updateDisabled: true,
        }
      : null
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
// 外观页里和这次无关、又要另外一堆接口的几张卡
vi.mock("./pet-manager-section", () => ({ PetManagerSection: () => null }))
vi.mock("./workspace-background-section", () => ({
  WorkspaceBackgroundSection: () => null,
}))
vi.mock("./font-settings-section", () => ({ FontSettingsSection: () => null }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import SettingsAppearancePage from "@/app/settings/appearance/page"
import SettingsDataPage from "@/app/settings/data/page"
import SettingsNotificationsPage from "@/app/settings/notifications/page"
import SettingsSystemPage from "@/app/settings/system/page"
import SettingsTerminalPage from "@/app/settings/terminal/page"
import { AppearanceProvider } from "@/components/appearance-provider"
import { isSettingsPageListed } from "@/lib/settings-paths"

const PAGES: Partial<Record<SettingsPageKey, ComponentType>> = {
  notifications: SettingsNotificationsPage,
  appearance: SettingsAppearancePage,
  terminal: SettingsTerminalPage,
  system: SettingsSystemPage,
  data: SettingsDataPage,
}

interface Item {
  /** 拆之前在哪一页 */
  from: "常规" | "系统"
  name: string
  /** 页面上认它的字：标题，或者标签页的名字 */
  text: string
  role?: "tab" | "button"
  to: SettingsPageKey
  /** 网页版普通员工原来有没有 */
  web: boolean
  /** 手机上原来有没有 */
  phone: boolean
}

const ITEMS: Item[] = [
  {
    from: "常规",
    name: "默认终端",
    text: en.GeneralSettings.terminalTitle,
    to: "terminal",
    web: true,
    phone: true,
  },
  {
    from: "常规",
    name: "命令着色",
    text: en.GeneralSettings.colorizeCommandOutput,
    to: "terminal",
    web: true,
    phone: true,
  },
  {
    from: "常规",
    name: "硬件加速",
    text: en.GeneralSettings.disableHardwareAcceleration,
    to: "system",
    web: false,
    phone: false,
  },
  {
    from: "常规",
    name: "清零未读",
    text: en.ClearUnreadSettings.title,
    to: "notifications",
    web: true,
    phone: true,
  },
  {
    from: "常规",
    name: "提及面板",
    text: en.MentionPanelSettings.title,
    to: "appearance",
    web: true,
    phone: true,
  },
  {
    from: "常规",
    name: "关闭按钮",
    text: en.CloseBehaviorSettings.title,
    to: "system",
    web: false,
    phone: false,
  },
  {
    from: "常规",
    name: "诊断数据",
    text: en.CrashReportSettings.title,
    to: "system",
    web: false,
    phone: false,
  },
  {
    from: "系统",
    name: "软件更新",
    text: en.SystemSettings.versionTitle,
    to: "system",
    web: false,
    phone: false,
  },
  {
    from: "系统",
    name: "开机自启",
    text: en.SystemSettings.autostartTitle,
    to: "system",
    web: false,
    phone: false,
  },
  {
    from: "系统",
    name: "命令行访问",
    text: en.SystemSettings.cliAccessTitle,
    to: "terminal",
    web: true,
    phone: true,
  },
  {
    from: "系统",
    name: "网络代理",
    text: en.SystemSettings.proxyTitle,
    to: "terminal",
    web: true,
    phone: false,
  },
  {
    from: "系统",
    name: "语言",
    text: en.SystemSettings.languageTitle,
    to: "appearance",
    web: true,
    phone: true,
  },
  {
    from: "系统",
    name: "数据与同步：配置同步",
    text: en.ConfigSyncSettings.title,
    role: "tab",
    to: "data",
    web: true,
    phone: true,
  },
  {
    from: "系统",
    name: "数据与同步：备份",
    text: en.BackupSettings.tabs.backup,
    role: "tab",
    to: "data",
    web: true,
    phone: true,
  },
  {
    from: "系统",
    name: "数据与同步：恢复",
    text: en.BackupSettings.tabs.restore,
    role: "tab",
    to: "data",
    web: true,
    phone: true,
  },
]

const count = (item: Item) =>
  screen.queryAllByRole(item.role ?? "heading", { name: item.text }).length

function show(page: SettingsPageKey) {
  const Page = PAGES[page] as ComponentType
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <AppearanceProvider>
        <Page />
      </AppearanceProvider>
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  m.desktop = true
  m.phone = false
  m.managed = false
  localStorage.clear()
  m.answers = {
    get_system_terminal_settings: {
      default_shell: null,
      colorize_command_output: false,
    },
    get_available_terminal_shells: {
      resolved_shell: "/bin/zsh",
      options: [
        {
          id: "system",
          label_key: "terminalSystemDefault",
          value: null,
          exists: true,
          accepts_custom_path: false,
        },
      ],
    },
    get_system_rendering_settings: { disable_hardware_acceleration: false },
    get_system_close_behavior_settings: {
      behavior: "ask",
      tray_available: true,
    },
    get_crash_report_settings: { enabled: true },
    get_system_autostart_settings: { enabled: false },
    get_system_proxy_settings: { enabled: false, proxy_url: null },
    cli_access_status: {
      enabled: true,
      running: true,
      endpointFile: "/data/cli/endpoint-1.json",
    },
    cli_tool_status: { method: "none", installed: false },
    backup_list_safety_snapshots: [],
    backup_active_agents: [],
  }
})

describe("桌面版（原来两页里的东西最全）", () => {
  it.each(ITEMS)("原「$from」里的$name，在新的一页里", async (item) => {
    show(item.to)
    await waitFor(() => expect(count(item)).toBe(1))
  })

  // 一页一页看：这一页该有的都有，别的页的一样也没有
  it.each(Object.keys(PAGES) as SettingsPageKey[])(
    "%s 页里没有搬到别处去的",
    async (page) => {
      show(page)
      for (const item of ITEMS.filter((entry) => entry.to === page)) {
        await waitFor(() => expect(count(item), item.name).toBe(1))
      }
      for (const item of ITEMS.filter((entry) => entry.to !== page)) {
        expect(count(item), item.name).toBe(0)
      }
    }
  )
})

const WEB = settingsTargetFor("web", null, null)

describe("公司网页版普通员工原来有的，还都有", () => {
  it.each(ITEMS.filter((item) => item.web))(
    "$name：菜单里有那一页，页里有它",
    async (item) => {
      m.desktop = false
      m.managed = true
      expect(
        isSettingsPageListed(item.to, "web", WEB, false, false, true, true)
      ).toBe(true)
      show(item.to)
      await waitFor(() => expect(count(item)).toBe(1))
    }
  )
})

describe("手机上原来有的，还都有", () => {
  it.each(ITEMS.filter((item) => item.phone))(
    "$name：菜单里有那一页，页里有它",
    async (item) => {
      m.desktop = false
      m.managed = true
      m.phone = true
      expect(
        isSettingsPageListed(item.to, "web", WEB, true, false, true, true)
      ).toBe(true)
      show(item.to)
      await waitFor(() => expect(count(item)).toBe(1))
    }
  )

  it("网络代理照旧不在手机上", async () => {
    m.desktop = false
    m.phone = true
    show("terminal")
    await screen.findByRole("heading", {
      name: en.SystemSettings.cliAccessTitle,
    })
    expect(
      screen.queryByRole("heading", { name: en.SystemSettings.proxyTitle })
    ).toBeNull()
  })
})
