// 设置的每一个旧地址都还打得开（2026-12-24 菜单重新分组）：一个地址一条，
// 地址里带的参数也要在。桌面窗口靠 `?remoteConnectionId=` 认是哪台服务器，
// 丢了就会改到本机上。
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"

import type { ComponentType } from "react"
import { render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"

const m = vi.hoisted(() => ({
  pathname: "",
  router: { push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() },
  call: vi.fn(),
  info: { value: null as unknown, loaded: true },
  mobile: false,
}))

vi.mock("next/navigation", () => ({
  usePathname: () => m.pathname,
  useRouter: () => m.router,
  useSearchParams: () => new URLSearchParams(window.location.search),
}))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: m.call }),
  isDesktop: () => "__TAURI_INTERNALS__" in window,
}))
vi.mock("@/lib/cowork/info", () => ({
  useCoworkInfo: () => m.info.value,
  useCoworkInfoLoaded: () => m.info.loaded,
}))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => m.mobile }))
vi.mock("@/components/layout/app-title-bar", () => ({
  AppTitleBar: () => null,
}))
vi.mock("@/components/ui/app-toaster", () => ({ AppToaster: () => null }))

// 每一页的内容换成一块写着名字的牌子：这里只看地址到不到得了，页里有什么
// 由各页自己的测试管。
const sign = vi.hoisted(
  () => (name: string) =>
    function Sign() {
      return <div data-testid="settings-page">{name}</div>
    }
)
vi.mock("@/components/cowork/account-settings", () => ({
  CoworkAccountSettings: sign("account"),
}))
vi.mock("@/components/cowork/ai-accounts-panel", () => ({
  AgentAccountsSection: () => null,
}))
vi.mock("@/components/settings/acp-agent-settings", () => ({
  AcpAgentSettings: sign("agents"),
}))
vi.mock("@/components/settings/appearance-settings", () => ({
  AppearanceSettings: sign("appearance"),
}))
vi.mock("@/components/settings/browser-settings", () => ({
  BrowserSettings: sign("browser"),
}))
vi.mock("@/components/settings/chat-channel-settings", () => ({
  ChatChannelSettings: sign("chat-channels"),
}))
vi.mock("@/components/settings/collaboration-settings", () => ({
  CollaborationSettings: sign("collaboration"),
}))
vi.mock("@/components/settings/computer-use-settings", () => ({
  ComputerUseSettings: sign("computer-use"),
}))
vi.mock("@/components/settings/logs-settings", () => ({
  LogsSettings: sign("logs"),
}))
vi.mock("@/components/settings/mcp-settings", () => ({
  McpSettings: sign("mcp"),
}))
vi.mock("@/components/settings/model-provider-settings", () => ({
  ModelProviderSettings: sign("providers"),
}))
vi.mock("@/components/settings/notification-settings", () => ({
  NotificationSettings: sign("notifications"),
}))
vi.mock("@/components/settings/quick-messages-settings", () => ({
  QuickMessagesSettings: sign("quick-messages"),
}))
vi.mock("@/components/settings/shortcut-settings", () => ({
  ShortcutSettings: sign("shortcuts"),
}))
vi.mock("@/components/settings/skills-page", () => ({
  SkillsPage: sign("skills"),
}))
vi.mock("@/components/settings/system-network-settings", () => ({
  SystemNetworkSettings: sign("system"),
}))
vi.mock("@/components/cowork/team-admin-settings", () => ({
  TeamAdminSettings: sign("team-admin"),
}))
vi.mock("@/components/settings/version-control-settings", () => ({
  VersionControlSettings: sign("version-control"),
}))
vi.mock("@/components/settings/web-service-settings", () => ({
  WebServiceSettings: sign("web-service"),
}))

import { SettingsShell } from "@/components/settings/settings-shell"
import { resetTeamAdminAccessForTests } from "@/lib/cowork/admin"

const HERE = join(process.cwd(), "src/app/settings")
const QUERY = "?remoteConnectionId=3&focus=chrome&agent=codex&skill=a.b"

// 静态导入的写法一页一行，地址写错会编译不过
const PAGES: Record<string, () => Promise<{ default: ComponentType }>> = {
  "/settings": () => import("./page"),
  "/settings/account": () => import("./account/page"),
  "/settings/agents": () => import("./agents/page"),
  "/settings/appearance": () => import("./appearance/page"),
  "/settings/browser": () => import("./browser/page"),
  "/settings/chat-channels": () => import("./chat-channels/page"),
  "/settings/collaboration": () => import("./collaboration/page"),
  "/settings/computer-use": () => import("./computer-use/page"),
  "/settings/experts": () => import("./experts/page"),
  "/settings/general": () => import("./general/page"),
  "/settings/logs": () => import("./logs/page"),
  "/settings/mcp": () => import("./mcp/page"),
  "/settings/model-providers": () => import("./model-providers/page"),
  "/settings/notifications": () => import("./notifications/page"),
  "/settings/office-tools": () => import("./office-tools/page"),
  "/settings/quick-messages": () => import("./quick-messages/page"),
  "/settings/science": () => import("./science/page"),
  "/settings/shortcuts": () => import("./shortcuts/page"),
  "/settings/skill-packs": () => import("./skill-packs/page"),
  "/settings/skills": () => import("./skills/page"),
  "/settings/system": () => import("./system/page"),
  "/settings/team-admin": () => import("./team-admin/page"),
  "/settings/version-control": () => import("./version-control/page"),
  "/settings/web-service": () => import("./web-service/page"),
}

const win = window as unknown as Record<string, unknown>
const EMPLOYEE = {
  product: "Cowork",
  projectsRoot: "/home/cw-a/work",
  portal: true,
  updateDisabled: true,
}

async function open(address: string, query = QUERY) {
  m.pathname = address
  window.history.replaceState({}, "", `${address}${query}`)
  const { default: Page } = await PAGES[address]()
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <SettingsShell>
        <Page />
      </SettingsShell>
    </NextIntlClientProvider>
  )
}

/** 跳到了哪：路径和参数分开比，参数的先后不算 */
function went() {
  expect(m.router.push).not.toHaveBeenCalled()
  expect(m.router.replace).toHaveBeenCalledTimes(1)
  const url = new URL(m.router.replace.mock.calls[0][0], "http://x.test")
  return {
    path: url.pathname,
    params: Object.fromEntries(url.searchParams),
  }
}

const CARRIED = {
  remoteConnectionId: "3",
  focus: "chrome",
  agent: "codex",
  skill: "a.b",
}

beforeEach(() => {
  resetTeamAdminAccessForTests()
  m.call.mockReset()
  m.call.mockImplementation(async (command: string) => {
    if (command !== "cowork_team") throw new Error(command)
    return {
      applicable: true,
      enabled: true,
      admin: true,
      me: { name: "alice", label: "爱丽丝" },
      leaderOf: [],
      portalUrl: null,
    }
  })
  for (const fn of Object.values(m.router)) fn.mockReset()
  m.info.value = EMPLOYEE
  m.info.loaded = true
  m.mobile = false
})

afterEach(() => {
  delete win.__TAURI_INTERNALS__
  window.history.replaceState({}, "", "/")
})

it("旧地址一个不少，都还有页面文件", () => {
  for (const address of Object.keys(PAGES)) {
    expect(
      existsSync(join(HERE, address.replace("/settings", ""), "page.tsx")),
      address
    ).toBe(true)
  }
  // 反过来：现在的页面文件，除了后来新加的，都在上面的表里
  const now = readdirSync(HERE, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `/settings/${entry.name}`)
  expect(now.filter((address) => !(address in PAGES)).sort()).toEqual([
    "/settings/changelog",
    "/settings/data",
    "/settings/terminal",
  ])
})

describe("地址没变的：打开就是那一页，不跳走，参数还在", () => {
  it.each([
    ["/settings/account", "account", "web"],
    ["/settings/agents", "agents", "web"],
    ["/settings/appearance", "appearance", "web"],
    ["/settings/browser", "browser", "web"],
    ["/settings/chat-channels", "chat-channels", "web"],
    ["/settings/collaboration", "collaboration", "web"],
    ["/settings/computer-use", "computer-use", "tauri"],
    ["/settings/logs", "logs", "web"],
    ["/settings/mcp", "mcp", "web"],
    ["/settings/notifications", "notifications", "web"],
    ["/settings/quick-messages", "quick-messages", "web"],
    ["/settings/shortcuts", "shortcuts", "web"],
    ["/settings/skills", "skills", "web"],
    ["/settings/system", "system", "tauri"],
    ["/settings/team-admin", "team-admin", "web"],
    ["/settings/version-control", "version-control", "web"],
    ["/settings/web-service", "web-service", "tauri"],
  ] as const)("%s", async (address, page, env) => {
    if (env === "tauri") win.__TAURI_INTERNALS__ = {}
    await open(address)
    expect(await screen.findByTestId("settings-page")).toHaveTextContent(page)
    expect(m.router.replace).not.toHaveBeenCalled()
    expect(m.router.push).not.toHaveBeenCalled()
    expect(window.location.pathname + window.location.search).toBe(
      `${address}${QUERY}`
    )
  })
})

describe("搬走了的：换成新地址，参数原样带上，不加历史", () => {
  it("/settings → 外观", async () => {
    await open("/settings")
    await waitFor(() => expect(m.router.replace).toHaveBeenCalled())
    expect(went()).toEqual({ path: "/settings/appearance", params: CARRIED })
  })

  it("/settings/general（常规）→ 终端和网络", async () => {
    await open("/settings/general")
    await waitFor(() => expect(m.router.replace).toHaveBeenCalled())
    expect(went()).toEqual({ path: "/settings/terminal", params: CARRIED })
  })

  it("/settings/general 在手机上、在桌面版里也一样", async () => {
    m.mobile = true
    const phone = await open("/settings/general")
    await waitFor(() => expect(m.router.replace).toHaveBeenCalled())
    expect(went().path).toBe("/settings/terminal")
    phone.unmount()

    m.mobile = false
    m.router.replace.mockReset()
    win.__TAURI_INTERNALS__ = {}
    await open("/settings/general")
    await waitFor(() => expect(m.router.replace).toHaveBeenCalled())
    expect(went()).toEqual({ path: "/settings/terminal", params: CARRIED })
  })

  it("没有参数时地址后面不留问号", async () => {
    await open("/settings/general", "")
    await waitFor(() =>
      expect(m.router.replace).toHaveBeenCalledWith("/settings/terminal")
    )
  })

  it.each(["web", "tauri", "phone"])(
    "/settings/model-providers（模型供应商）→ 智能体的那个标签：%s",
    async (where) => {
      if (where === "tauri") win.__TAURI_INTERNALS__ = {}
      m.mobile = where === "phone"
      await open("/settings/model-providers")
      await waitFor(() => expect(m.router.replace).toHaveBeenCalled())
      expect(went()).toEqual({
        path: "/settings/agents",
        params: { ...CARRIED, tab: "providers" },
      })
    }
  )

  it("旧地址自己带着 tab，也落在供应商上；没有别的参数时只有 tab", async () => {
    const first = await open(
      "/settings/model-providers",
      "?tab=mine&remoteConnectionId=3"
    )
    await waitFor(() => expect(m.router.replace).toHaveBeenCalled())
    expect(went()).toEqual({
      path: "/settings/agents",
      params: { remoteConnectionId: "3", tab: "providers" },
    })
    first.unmount()

    m.router.replace.mockReset()
    await open("/settings/model-providers", "")
    await waitFor(() =>
      expect(m.router.replace).toHaveBeenCalledWith(
        "/settings/agents?tab=providers"
      )
    )
  })

  it("跳到的地址打开就是供应商", async () => {
    await open("/settings/agents", "?remoteConnectionId=3&tab=providers")
    expect(await screen.findByTestId("settings-page")).toHaveTextContent(
      "providers"
    )
    expect(m.router.replace).not.toHaveBeenCalled()
  })

  it.each([
    ["/settings/skill-packs", undefined],
    ["/settings/experts", "coding"],
    ["/settings/science", "science"],
    ["/settings/office-tools", "office"],
  ] as const)("%s → 技能", async (address, group) => {
    await open(address)
    await waitFor(() => expect(m.router.replace).toHaveBeenCalled())
    expect(went()).toEqual({
      path: "/settings/skills",
      params: { ...CARRIED, tab: "builtin", ...(group ? { group } : {}) },
    })
  })
})

describe("/settings/system（系统）：这里没有「系统」时去外观，语言在那", () => {
  it("公司网页版：更新由管理员管，去外观，参数带上", async () => {
    await open("/settings/system")
    await waitFor(() => expect(m.router.replace).toHaveBeenCalled())
    expect(went()).toEqual({ path: "/settings/appearance", params: CARRIED })
    expect(screen.queryByTestId("settings-page")).toBeNull()
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("手机上：去外观，不说「请在电脑上使用」", async () => {
    m.mobile = true
    m.info.value = { ...EMPLOYEE, updateDisabled: false }
    await open("/settings/system")
    await waitFor(() => expect(m.router.replace).toHaveBeenCalled())
    expect(went()).toEqual({ path: "/settings/appearance", params: CARRIED })
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("自己装的服务器：能更新，照旧是系统页", async () => {
    m.info.value = null
    await open("/settings/system")
    expect(await screen.findByTestId("settings-page")).toHaveTextContent(
      "system"
    )
    expect(m.router.replace).not.toHaveBeenCalled()
  })

  it("还不知道更新归谁管：先说「正在读」，不跳，也不说不可用", async () => {
    m.info.value = null
    m.info.loaded = false
    await open("/settings/system")
    expect(screen.queryByTestId("settings-page")).toBeNull()
    expect(screen.getByRole("status").textContent).toBe(
      en.Folder.common.loading
    )
    expect(m.router.replace).not.toHaveBeenCalled()
  })
})
