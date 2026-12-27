// 「设置 → 账户」（#1986）：门户那几项和账户菜单一样按条件显示；iOS 壳带
// 服务器管理接口时多一节「服务器」，接口用 mock 的 postMessage 代替。
import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import zhCN from "@/i18n/messages/zh-CN.json"
import type { CoworkInfo } from "@/lib/cowork/info"

const state = vi.hoisted(() => ({ info: null as CoworkInfo | null }))
vi.mock("@/lib/cowork/info", () => ({ useCoworkInfo: () => state.info }))

const account = vi.hoisted(() => ({
  openCoworkAccount: vi.fn(),
  coworkSignOut: vi.fn(),
  canSignOut: true,
  coworkCanSignOut: () => account.canSignOut,
  canOpenInDesktop: false,
  coworkCanOpenInDesktop: () => account.canOpenInDesktop,
  openCoworkInDesktop: vi.fn(),
  switchCoworkServer: vi.fn(),
  COWORK_SHELL_LAUNCHER_URL: "https://coteam-shell.invalid/launcher",
}))
vi.mock("@/lib/cowork/account", () => account)

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }))
vi.mock("sonner", () => ({ toast }))

const telemetry = vi.hoisted(() => ({
  on: true,
  isTelemetryOn: () => telemetry.on,
  subscribeTelemetry: () => () => {},
  sendFeedback: vi.fn(() => true),
  reportError: vi.fn(),
}))
vi.mock("@/lib/telemetry", () => telemetry)

// 「账户」一节的身份区（#2461）：`cowork_team` 走假的命令层，服务器地址固定。
const transport = vi.hoisted(() => ({
  call: vi.fn(),
  base: "https://ws-alice.example.test",
  desktop: false,
}))
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  getTransport: () => ({ call: transport.call }),
  getServerBaseUrl: () => transport.base,
  isDesktop: () => transport.desktop,
}))

// 桌面窗口里「用系统浏览器开」走的就是这个插件。
const opener = vi.hoisted(() => ({ openUrl: vi.fn(async () => {}) }))
vi.mock("@tauri-apps/plugin-opener", () => opener)

const screenSize = vi.hoisted(() => ({ mobile: false }))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => screenSize.mobile }))

vi.mock("@/lib/cowork/upgrade", () => ({
  useCoworkUpgradeHint: () => null,
  openCoworkUpgrade: vi.fn(),
}))

const nav = vi.hoisted(() => ({ focus: null as string | null }))
vi.mock("next/navigation", () => ({
  useSearchParams: () =>
    new URLSearchParams(nav.focus ? `focus=${nav.focus}` : ""),
}))

import { resetShellRememberForTests } from "@/lib/cowork/shell-credentials"
import { resetHandoffsSeenForTests } from "@/lib/cowork/handoffs-seen"
import { coworkText } from "@/lib/cowork/i18n"
import {
  refreshCoworkTeamSummary,
  resetCoworkTeamForTests,
} from "@/lib/cowork/team"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"
import { CoworkAccountSettings } from "./account-settings"
import { teamInboxUnread } from "./team-inbox"

const portalInfo: CoworkInfo = {
  product: "Cowork",
  projectsRoot: "/home/cw-a/work",
  portal: true,
  updateDisabled: true,
}

const win = window as unknown as Record<string, unknown>
const post = vi.fn<(request: Record<string, unknown>) => Promise<unknown>>()

const SERVERS = {
  servers: [
    { url: "https://alpha.example.test", name: "阿尔法" },
    { url: "http://beta.example.test:8080", name: "" },
  ],
  current: "https://alpha.example.test",
}

function installShell(listAnswer: unknown = SERVERS) {
  win.__CODEG_SHELL__ = "ios"
  win.__CODEG_SHELL_SERVERS__ = 1
  win.webkit = { messageHandlers: { coteamShell: { postMessage: post } } }
  post.mockImplementation(async (request) =>
    request.op === "list" ? listAnswer : { ok: true }
  )
}

/** 接受、拒绝、重试这几个词和收件箱用同一份（`messages/*.json`）。 */
const MESSAGES = {
  SettingsShell: zhCN.SettingsShell,
  CoworkTeam: {
    retry: "重试",
    inboxGroupInviteAccept: "接受",
    inboxGroupInviteDecline: "拒绝",
    inboxGroupInviteFailed: "没处理成：{message}",
  },
}

function renderPage(locale: "en" | "zh-CN" = "zh-CN") {
  return render(
    <NextIntlClientProvider locale={locale} messages={MESSAGES}>
      <CoworkAccountSettings />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  resetShellRememberForTests()
  resetCoworkTeamForTests()
  transport.call.mockReset()
  transport.call.mockRejectedValue({
    error: { code: "not_implemented", message: "501" },
  })
  localStorage.clear()
  vi.clearAllMocks()
  post.mockReset()
  state.info = null
  nav.focus = null
  telemetry.on = true
  account.canOpenInDesktop = false
  account.canSignOut = true
  transport.desktop = false
  screenSize.mobile = false
})

afterEach(() => {
  vi.unstubAllGlobals()
  delete win.__CODEG_SHELL__
  delete win.__CODEG_SHELL_SERVERS__
  delete win.__CODEG_SHELL_CREDENTIALS__
  delete win.webkit
})

describe("CoworkAccountSettings — 账户", () => {
  it("门户模式下有反馈、门户、退出登录，点了调对应的函数", async () => {
    state.info = portalInfo
    renderPage("en")
    await userEvent.click(screen.getByRole("button", { name: "Portal" }))
    expect(account.openCoworkAccount).toHaveBeenCalled()
    await userEvent.click(screen.getByRole("button", { name: "Sign out" }))
    expect(account.coworkSignOut).toHaveBeenCalled()
    expect(
      screen.getByRole("button", { name: "Report a problem" })
    ).toBeInTheDocument()
  })

  it("在桌面版打开、反馈的显示条件和账户菜单一样", async () => {
    state.info = portalInfo
    telemetry.on = false
    account.canOpenInDesktop = true
    renderPage("en")
    expect(
      screen.queryByRole("button", { name: "Report a problem" })
    ).not.toBeInTheDocument()
    await userEvent.click(
      screen.getByRole("button", { name: "Open in desktop app" })
    )
    expect(account.openCoworkInDesktop).toHaveBeenCalledTimes(1)
  })

  it("浏览器里没有「服务器」一节，也不调壳的接口", () => {
    state.info = portalInfo
    renderPage()
    expect(screen.queryByRole("region", { name: "服务器" })).toBeNull()
    expect(post).not.toHaveBeenCalled()
  })

  it("只有 iOS 壳标记、没有服务器接口（旧版壳）时没有这一节", () => {
    win.__CODEG_SHELL__ = "ios"
    renderPage()
    expect(screen.queryByRole("region", { name: "服务器" })).toBeNull()
  })
})

describe("CoworkAccountSettings — 我是谁、在哪台（#2461）", () => {
  const STATUS = {
    applicable: true,
    enabled: true,
    me: { name: "alice", label: "Alice Chen" },
    leaderOf: [],
    portalUrl: null,
  }

  it("最上面一行是显示名、用户名、服务器主机名，不写复述标题的说明", async () => {
    state.info = portalInfo
    transport.call.mockResolvedValue(STATUS)
    renderPage("en")
    const block = await screen.findByTestId("cowork-account-identity")
    await waitFor(() => expect(block).toHaveTextContent("Alice Chen"))
    expect(block).toHaveTextContent("alice · ws-alice.example.test")
    expect(block).not.toHaveTextContent("Admin")
    expect(screen.queryByText("Your CoTeam account on this server.")).toBeNull()
    // 设置页单独打开时只探这一次
    expect(transport.call).toHaveBeenCalledTimes(1)
  })

  it("兼管理员有「管理员」标记", async () => {
    state.info = portalInfo
    transport.call.mockResolvedValue({ ...STATUS, admin: true })
    renderPage("zh-CN")
    expect(await screen.findByText("管理员")).toBeInTheDocument()
  })

  it("个人模式（applicable 为假）也显示名字", async () => {
    state.info = portalInfo
    transport.call.mockResolvedValue({
      ...STATUS,
      applicable: false,
      me: { name: "alice", label: "" },
    })
    renderPage("en")
    const block = await screen.findByTestId("cowork-account-identity")
    await waitFor(() => expect(block).toHaveTextContent("alice"))
    expect(within(block).getAllByText("alice")).toHaveLength(1)
    // 个人模式没有「项目」一组
    expect(screen.queryByRole("region", { name: "Projects" })).toBeNull()
  })

  it.each([
    [
      "服务器回 501",
      () =>
        transport.call.mockRejectedValue({
          error: { code: "not_implemented", message: "501" },
        }),
    ],
    [
      "回 signedOut",
      () => transport.call.mockResolvedValue({ signedOut: true }),
    ],
    [
      "请求失败",
      () => transport.call.mockRejectedValue(new Error("network down")),
    ],
  ])("%s：只显示服务器主机名，不报错、不留空行", async (_name, setup) => {
    state.info = portalInfo
    setup()
    renderPage("en")
    await waitFor(() => expect(transport.call).toHaveBeenCalled())
    const block = screen.getByTestId("cowork-account-identity")
    expect(block.children).toHaveLength(1)
    expect(block).toHaveTextContent(/^ws-alice\.example\.test$/)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("不在门户模式时没有身份区，也不探 status", () => {
    renderPage("en")
    expect(screen.queryByTestId("cowork-account-identity")).toBeNull()
    expect(transport.call).not.toHaveBeenCalled()
  })
})

describe("CoworkAccountSettings — 项目、我的设备、登录安全", () => {
  const INVITE = {
    project: "billing-api",
    owner: "lin",
    ownerLabel: "林一",
    by: "lin",
    byLabel: "林一",
    at: new Date(Date.now() - 2 * 3_600_000).toISOString(),
  }
  const HANDOFF = {
    project: "report-tool",
    ownerLabel: "周安",
    at: new Date(Date.now() - 26 * 3_600_000).toISOString(),
    sharedByLabel: null,
    sharedAt: null,
    handoffs: [
      {
        from: "zhou",
        fromLabel: "周安",
        at: new Date(Date.now() - 26 * 3_600_000).toISOString(),
        doc: "handoff.md",
      },
    ],
  }

  type Op = { op: string; project?: string }
  type Server = {
    capabilities?: string[]
    portalUrl?: string | null
    invites?: unknown[]
    handoffs?: () => Promise<unknown>
    handoffsLatestAt?: string | null
    accept?: () => Promise<unknown>
    decline?: () => Promise<unknown>
  }

  /** 假的控制面：接受或拒绝成功以后，summary 里也就没有那一条了。 */
  function installTeam(server: Server = {}) {
    let invites = server.invites ?? []
    const answered = async (run?: () => Promise<unknown>) => {
      const result = run ? await run() : { ok: true }
      invites = []
      return result
    }
    transport.call.mockImplementation(async (_cmd: string, args: Op) => {
      switch (args.op) {
        case "status":
          return {
            applicable: true,
            enabled: true,
            me: { name: "alice", label: "爱丽丝" },
            leaderOf: [],
            portalUrl:
              server.portalUrl === undefined
                ? "https://portal.example.test/"
                : server.portalUrl,
            capabilities: server.capabilities ?? ["project_invites"],
          }
        case "summary":
          return {
            sharedNew: 0,
            projectInvites: invites,
            handoffsLatestAt: server.handoffsLatestAt,
          }
        case "handoffs":
          return server.handoffs ? server.handoffs() : []
        case "project_invite_accept":
          return answered(server.accept)
        case "project_invite_decline":
          return answered(server.decline)
        default:
          throw new Error(`没想到会调 ${args.op}`)
      }
    })
    state.info = portalInfo
  }

  const opsOf = (op: string) =>
    transport.call.mock.calls
      .map((c) => c[1] as Op)
      .filter((args) => args.op === op)

  const region = (name: string) => screen.findByRole("region", { name })

  async function settled() {
    await waitFor(() => expect(opsOf("summary").length).toBeGreaterThan(0))
    await waitFor(() => expect(opsOf("handoffs").length).toBeGreaterThan(0))
    await act(async () => {})
  }

  it("邀请和交接各一行：名称、标记、下面一行是谁和什么时候", async () => {
    installTeam({ invites: [INVITE], handoffs: async () => [HANDOFF] })
    renderPage()
    const projects = await region("项目")
    await waitFor(() =>
      expect(within(projects).getAllByRole("listitem")).toHaveLength(2)
    )
    const [invite, handoff] = within(projects).getAllByRole("listitem")
    expect(invite).toHaveTextContent("billing-api")
    expect(within(invite).getByText("邀请")).toBeInTheDocument()
    expect(invite).toHaveTextContent("林一 邀请 · 2小时前")
    expect(handoff).toHaveTextContent("report-tool")
    expect(within(handoff).getByText("交接")).toBeInTheDocument()
    expect(handoff).toHaveTextContent("周安交接给你 · 昨天")
  })

  it("有邀请时直接写出接受的后果，不用悬停；和收件箱是同一句；交接那一行没有", async () => {
    installTeam({ invites: [INVITE], handoffs: async () => [HANDOFF] })
    renderPage()
    const projects = await region("项目")
    await waitFor(() =>
      expect(within(projects).getAllByRole("listitem")).toHaveLength(2)
    )
    const meaning = "接受后，你在这个项目里开的会话项目成员都能看到"
    const [invite, handoff] = within(projects).getAllByRole("listitem")
    // 整句都要看得到：不能截断
    expect(within(invite).getByText(meaning).closest("p")).not.toHaveClass(
      "truncate"
    )
    expect(coworkText("zh-CN", "projectInviteMeaning")).toBe(meaning)
    expect(handoff).not.toHaveTextContent(meaning)
    for (const button of within(invite).getAllByRole("button"))
      expect(button).not.toHaveAttribute("title")
  })

  it("点「接受」发 project_invite_accept：等的时候有进度、两个按钮都点不了；成功后收件箱那份也没有了，侧栏重读项目", async () => {
    const original = useAppWorkspaceStore.getState().fetchFolders
    const fetchFolders = vi.fn(async () => {})
    useAppWorkspaceStore.setState({ fetchFolders })
    try {
      let finish = () => {}
      installTeam({
        invites: [INVITE],
        accept: () =>
          new Promise((resolve) => (finish = () => resolve({ ok: true }))),
      })
      renderPage()
      const projects = await region("项目")
      await userEvent.click(
        within(projects).getByRole("button", { name: "billing-api 接受" })
      )
      expect(opsOf("project_invite_accept")).toEqual([
        { op: "project_invite_accept", project: "billing-api" },
      ])
      expect(within(projects).getByText("正在加入…").closest("button")).toBe(
        within(projects).getAllByRole("button")[0]
      )
      for (const b of within(projects).getAllByRole("button"))
        expect(b).toBeDisabled()
      expect(fetchFolders).not.toHaveBeenCalled()
      await act(async () => finish())
      // 没有邀请也没有交接了：整组收起
      await waitFor(() =>
        expect(screen.queryByRole("region", { name: "项目" })).toBeNull()
      )
      expect(useCoworkTeamStore.getState().summary?.projectInvites).toEqual([])
      expect(fetchFolders).toHaveBeenCalledTimes(1)
    } finally {
      useAppWorkspaceStore.setState({ fetchFolders: original })
    }
  })

  it("接受没成功：邀请留在原处，写出原因，可以再点", async () => {
    const accept = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce({ code: "exists", message: "目录已经有了" })
      .mockResolvedValue({ ok: true })
    installTeam({ invites: [INVITE], accept })
    renderPage()
    const projects = await region("项目")
    const button = () =>
      within(projects).getByRole("button", { name: "billing-api 接受" })
    await userEvent.click(button())
    expect(await within(projects).findByRole("alert")).toHaveTextContent(
      "没处理成：目录已经有了"
    )
    await userEvent.click(button())
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "项目" })).toBeNull()
    )
    expect(accept).toHaveBeenCalledTimes(2)
  })

  it("点「拒绝」发 project_invite_decline", async () => {
    installTeam({ invites: [INVITE] })
    renderPage()
    const projects = await region("项目")
    await userEvent.click(
      within(projects).getByRole("button", { name: "billing-api 拒绝" })
    )
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "项目" })).toBeNull()
    )
    expect(opsOf("project_invite_decline")).toHaveLength(1)
    expect(opsOf("project_invite_accept")).toHaveLength(0)
  })

  it("没有邀请也没有交接时整组不画；只是被拉进项目、没有交接的也不算", async () => {
    installTeam({
      handoffs: async () => [
        {
          ...HANDOFF,
          sharedByLabel: "周安",
          sharedAt: HANDOFF.at,
          handoffs: [],
        },
      ],
    })
    renderPage()
    await region("登录安全")
    await settled()
    expect(screen.queryByRole("region", { name: "项目" })).toBeNull()
  })

  it("老控制面没有项目邀请这一套：不问 summary 和「交给我的」，整组不画", async () => {
    installTeam({ capabilities: [], invites: [INVITE] })
    renderPage()
    await screen.findByText("爱丽丝")
    await act(async () => {})
    expect(opsOf("summary")).toHaveLength(0)
    expect(opsOf("handoffs")).toHaveLength(0)
    expect(screen.queryByRole("region", { name: "项目" })).toBeNull()
  })

  it("这里列出来的交接算看过：收件箱不再提示", async () => {
    localStorage.clear()
    resetHandoffsSeenForTests()
    const server: Server = { handoffsLatestAt: null }
    installTeam(server)
    const first = renderPage()
    await region("登录安全")
    await settled()
    first.unmount()

    server.handoffsLatestAt = HANDOFF.at
    server.handoffs = async () => [HANDOFF]
    const unread = () => {
      const s = useCoworkTeamStore.getState()
      return teamInboxUnread(s.summary, "full", s.handoffsSeenAt)
    }
    await refreshCoworkTeamSummary()
    expect(unread()).toBe(1)
    renderPage()
    await within(await region("项目")).findByText("report-tool")
    await waitFor(() => expect(unread()).toBe(0))
  })

  it("交接没拉到：写出原因，点重试再拉", async () => {
    const handoffs = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce({ code: "busy", message: "服务器忙" })
      .mockResolvedValue([HANDOFF])
    installTeam({ handoffs })
    renderPage()
    const projects = await region("项目")
    expect(within(projects).getByRole("alert")).toHaveTextContent("服务器忙")
    await userEvent.click(
      within(projects).getByRole("button", { name: "重试" })
    )
    expect(await within(projects).findByText("report-tool")).toBeInTheDocument()
    expect(within(projects).queryByRole("alert")).toBeNull()
  })

  it("没有 devices 能力时「我的设备」只有一行：在门户里管理", async () => {
    const open = vi.fn()
    vi.stubGlobal("open", open)
    installTeam()
    renderPage()
    const devices = await region("我的设备")
    await screen.findByText("爱丽丝")
    const buttons = within(devices).getAllByRole("button")
    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toHaveTextContent("在门户里管理")
    await userEvent.click(buttons[0])
    expect(open).toHaveBeenCalledWith(
      "https://portal.example.test/me",
      "_blank",
      "noreferrer"
    )
  })

  const ENTRIES = [
    ["密码 去门户修改", "https://portal.example.test/password"],
    ["两步验证 去门户设置", "https://portal.example.test/password#two-factor"],
  ] as const

  it.each(ENTRIES)("网页版：「%s」开新标签页到 %s", async (name, url) => {
    const open = vi.fn()
    vi.stubGlobal("open", open)
    installTeam()
    renderPage()
    await screen.findByText("爱丽丝")
    await userEvent.click(
      within(await region("登录安全")).getByRole("button", { name })
    )
    expect(open).toHaveBeenCalledWith(url, "_blank", "noreferrer")
    expect(opener.openUrl).not.toHaveBeenCalled()
  })

  it.each(ENTRIES)("桌面窗口：「%s」用系统浏览器开 %s", async (name, url) => {
    const open = vi.fn()
    vi.stubGlobal("open", open)
    transport.desktop = true
    installTeam()
    renderPage()
    await screen.findByText("爱丽丝")
    await userEvent.click(
      within(await region("登录安全")).getByRole("button", { name })
    )
    await waitFor(() => expect(opener.openUrl).toHaveBeenCalledWith(url))
    expect(open).not.toHaveBeenCalled()
  })

  it("手机宽度：按钮文字短成「去门户」「文档」", async () => {
    screenSize.mobile = true
    installTeam({ handoffs: async () => [HANDOFF] })
    renderPage()
    const projects = await region("项目")
    expect(
      within(projects).getByRole("button", { name: "report-tool 文档" })
    ).toBeInTheDocument()
    const security = await region("登录安全")
    expect(
      within(security)
        .getAllByRole("button")
        .map((b) => b.textContent)
    ).toEqual(["去门户", "去门户"])
  })

  it("不知道门户地址时（没登录、老控制面）三个入口都改走 /_cowork/account", async () => {
    installTeam({ portalUrl: null })
    renderPage()
    await screen.findByText("爱丽丝")
    await userEvent.click(
      within(await region("登录安全")).getByRole("button", {
        name: "密码 去门户修改",
      })
    )
    expect(account.openCoworkAccount).toHaveBeenCalledTimes(1)
  })

  it("各组从上到下：项目、我的设备、登录安全，「门户」按钮在最下面", async () => {
    installTeam({ invites: [INVITE] })
    installShell()
    renderPage()
    await region("项目")
    await region("服务器")
    expect(
      screen.getAllByRole("region").map((r) => {
        const id = r.getAttribute("aria-labelledby")
        return id ? document.getElementById(id)?.textContent : null
      })
    ).toEqual(["项目", "我的设备", "登录安全", "服务器"])
    const buttons = screen.getAllByRole("button")
    expect(buttons[buttons.length - 1]).toHaveTextContent("门户")
  })

  it("连 CoTeam 的桌面窗口没有门户会话：没有「退出」", async () => {
    installTeam()
    account.canSignOut = false
    renderPage()
    await screen.findByText("爱丽丝")
    expect(screen.queryByRole("button", { name: "退出" })).toBeNull()
  })
})

describe("CoworkAccountSettings — iOS 壳里的「服务器」", () => {
  async function serversRegion() {
    const region = await screen.findByRole("region", { name: "服务器" })
    await within(region).findByText("阿尔法")
    return region
  }

  it("用 list 的结果渲染列表，正在用的那台有标记，没名字的显示主机名带端口", async () => {
    installShell()
    renderPage()
    const region = await serversRegion()
    expect(post).toHaveBeenCalledWith({ op: "list" })
    const rows = within(region).getAllByRole("listitem")
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent("阿尔法")
    expect(rows[0]).toHaveTextContent("https://alpha.example.test")
    expect(within(rows[0]).getByText("正在用")).toBeInTheDocument()
    expect(rows[1]).toHaveTextContent("beta.example.test:8080")
    expect(within(rows[1]).queryByText("正在用")).toBeNull()
  })

  it("门户之外的服务器（没有门户）也显示这一节", async () => {
    installShell()
    state.info = null
    renderPage()
    expect(await serversRegion()).toBeInTheDocument()
  })

  it("页标题标「跟着你的账户」，「服务器」那张卡单独标「只在这台设备」", async () => {
    const { account: mine, device } = zhCN.SettingsShell.scopeMark
    const marks = () =>
      [...document.querySelectorAll("[data-scope-mark]")].map((mark) => [
        mark.parentElement?.querySelector("h1, h2")?.textContent,
        mark.getAttribute("aria-label"),
      ])
    installShell()
    state.info = portalInfo
    const { unmount } = renderPage()
    await serversRegion()
    expect(marks()).toEqual([
      ["账户", mine],
      ["服务器", device],
    ])
    unmount()
    // 没有门户时页里只有那份名单，不说「跟着你的账户」
    state.info = null
    renderPage()
    await serversRegion()
    expect(marks()).toEqual([["服务器", device]])
  })

  it("点一台不是当前的就切过去，点当前的不发请求", async () => {
    installShell()
    renderPage()
    const region = await serversRegion()
    await userEvent.click(
      within(region).getByRole("button", {
        name: "切换到 beta.example.test:8080",
      })
    )
    expect(post).toHaveBeenCalledWith({
      op: "open",
      url: "http://beta.example.test:8080",
    })
    expect(
      within(region).queryByRole("button", { name: "切换到 阿尔法" })
    ).toBeNull()
  })

  it("添加：原样传用户输入，成功后重新 list", async () => {
    installShell()
    renderPage()
    const region = await serversRegion()
    await userEvent.click(
      within(region).getByRole("button", { name: "添加服务器" })
    )
    await userEvent.type(within(region).getByLabelText("地址"), "beta.test")
    await userEvent.type(within(region).getByLabelText("名字"), "贝塔")
    post.mockClear()
    await userEvent.click(within(region).getByRole("button", { name: "保存" }))
    expect(post).toHaveBeenCalledWith({
      op: "add",
      url: "beta.test",
      name: "贝塔",
    })
    await waitFor(() => expect(post).toHaveBeenCalledWith({ op: "list" }))
  })

  it("改名改地址：带原地址发 update，成功后重新 list", async () => {
    installShell()
    renderPage()
    const region = await serversRegion()
    await userEvent.click(
      within(region).getByRole("button", { name: "编辑 阿尔法" })
    )
    const urlInput = within(region).getByLabelText("地址")
    const nameInput = within(region).getByLabelText("名字")
    expect(urlInput).toHaveValue("https://alpha.example.test")
    expect(nameInput).toHaveValue("阿尔法")
    await userEvent.clear(urlInput)
    await userEvent.type(urlInput, "https://gamma.example.test")
    await userEvent.clear(nameInput)
    await userEvent.type(nameInput, "伽马")
    post.mockClear()
    await userEvent.click(within(region).getByRole("button", { name: "保存" }))
    expect(post).toHaveBeenCalledWith({
      op: "update",
      url: "https://alpha.example.test",
      newUrl: "https://gamma.example.test",
      name: "伽马",
    })
    await waitFor(() => expect(post).toHaveBeenCalledWith({ op: "list" }))
  })

  it("删除：先确认，确认后发 remove，成功后重新 list", async () => {
    installShell()
    renderPage()
    const region = await serversRegion()
    await userEvent.click(
      within(region).getByRole("button", {
        name: "删除 beta.example.test:8080",
      })
    )
    const dialog = await screen.findByRole("alertdialog")
    expect(dialog).toHaveTextContent(
      "删除「beta.example.test:8080」？只是从这台手机上去掉，服务器本身不受影响。"
    )
    expect(post).not.toHaveBeenCalledWith(
      expect.objectContaining({ op: "remove" })
    )
    post.mockClear()
    await userEvent.click(within(dialog).getByRole("button", { name: "删除" }))
    expect(post).toHaveBeenCalledWith({
      op: "remove",
      url: "http://beta.example.test:8080",
    })
    await waitFor(() => expect(post).toHaveBeenCalledWith({ op: "list" }))
  })

  it.each([
    ["add", "invalid", "地址不对"],
    ["add", "duplicate", "这台服务器已经有了"],
    ["update", "notFound", "找不到这台服务器"],
    ["remove", "current", "正在用的服务器不能删"],
    ["open", "notFound", "找不到这台服务器"],
  ])("%s 返回 ok:false / %s 时显示「%s」", async (op, error, message) => {
    installShell()
    post.mockImplementation(async (request) =>
      request.op === "list"
        ? SERVERS
        : request.op === op
          ? { ok: false, error }
          : { ok: true }
    )
    renderPage()
    const region = await serversRegion()
    if (op === "add") {
      await userEvent.click(
        within(region).getByRole("button", { name: "添加服务器" })
      )
      await userEvent.type(within(region).getByLabelText("地址"), "x")
      await userEvent.click(
        within(region).getByRole("button", { name: "保存" })
      )
    } else if (op === "update") {
      await userEvent.click(
        within(region).getByRole("button", { name: "编辑 阿尔法" })
      )
      await userEvent.click(
        within(region).getByRole("button", { name: "保存" })
      )
    } else if (op === "remove") {
      await userEvent.click(
        within(region).getByRole("button", { name: "删除 阿尔法" })
      )
      const dialog = await screen.findByRole("alertdialog")
      await userEvent.click(
        within(dialog).getByRole("button", { name: "删除" })
      )
    } else {
      await userEvent.click(
        within(region).getByRole("button", {
          name: "切换到 beta.example.test:8080",
        })
      )
    }
    expect(await within(region).findByRole("alert")).toHaveTextContent(message)
  })

  it("带 ?focus=servers 打开时滚到「服务器」一节", async () => {
    installShell()
    nav.focus = "servers"
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    renderPage()
    await serversRegion()
    await waitFor(() => expect(scroll).toHaveBeenCalled())
  })
})

// #2064：壳还带凭证接口时，每一行显示这台记没记着登录，能忘记、添加时能填令牌，
// 门户模式下自动记住当前那台的登录。
describe("CoworkAccountSettings — 服务器记住登录", () => {
  const CRED_SERVERS = {
    servers: [
      { url: "https://alpha.example.test", name: "阿尔法", account: "小明" },
      { url: "http://beta.example.test:8080", name: "", account: null },
      { url: "https://gamma.example.test", name: "伽马", account: "小红" },
      { url: "https://delta.example.test", name: "德尔塔", account: "" },
    ],
    current: "https://alpha.example.test",
  }
  const fetchMock = vi.fn()

  function installCredentials(listAnswer: unknown = CRED_SERVERS) {
    installShell(listAnswer)
    win.__CODEG_SHELL_CREDENTIALS__ = 1
    vi.stubGlobal("fetch", fetchMock)
  }

  beforeEach(() => {
    fetchMock.mockReset()
  })

  async function rows() {
    const region = await screen.findByRole("region", { name: "服务器" })
    await within(region).findByText("阿尔法")
    return { region, rows: within(region).getAllByRole("listitem") }
  }

  it("每一行按 account 显示「已登录 · 名字」或「未登录」", async () => {
    installCredentials()
    renderPage()
    const { rows: items } = await rows()
    expect(items[0]).toHaveTextContent("已登录 · 小明")
    expect(items[1]).toHaveTextContent("未登录")
    expect(items[2]).toHaveTextContent("已登录 · 小红")
    // 手动填令牌的没有名字
    expect(items[3]).toHaveTextContent("已登录")
    expect(items[3]).not.toHaveTextContent("已登录 ·")
  })

  it("没有凭证接口时不显示登录状态，也没有忘记登录", async () => {
    installShell(CRED_SERVERS)
    renderPage()
    const { region } = await rows()
    expect(region).not.toHaveTextContent("已登录")
    expect(region).not.toHaveTextContent("未登录")
    expect(within(region).queryByRole("button", { name: /忘记/ })).toBeNull()
  })

  it("没在用、记着登录的行能忘记登录，正在用的和没记着的没有", async () => {
    installCredentials()
    renderPage()
    const { region } = await rows()
    expect(
      within(region).queryByRole("button", { name: "忘记 阿尔法 的登录" })
    ).toBeNull()
    expect(
      within(region).queryByRole("button", {
        name: "忘记 beta.example.test:8080 的登录",
      })
    ).toBeNull()
    expect(
      within(region).getByRole("button", { name: "忘记 德尔塔 的登录" })
    ).toBeInTheDocument()
    post.mockClear()
    await userEvent.click(
      within(region).getByRole("button", { name: "忘记 伽马 的登录" })
    )
    expect(post).toHaveBeenCalledWith({
      op: "clearCredential",
      url: "https://gamma.example.test",
    })
    await waitFor(() => expect(post).toHaveBeenCalledWith({ op: "list" }))
  })

  it("添加时可以填访问令牌（密码样式），填了带 token，没填不带", async () => {
    installCredentials()
    renderPage()
    const { region } = await rows()
    await userEvent.click(
      within(region).getByRole("button", { name: "添加服务器" })
    )
    const tokenInput = within(region).getByLabelText("访问令牌")
    expect(tokenInput).toHaveAttribute("type", "password")
    await userEvent.type(within(region).getByLabelText("地址"), "e.test")
    await userEvent.type(tokenInput, "tok-123")
    post.mockClear()
    await userEvent.click(within(region).getByRole("button", { name: "保存" }))
    expect(post).toHaveBeenCalledWith({
      op: "add",
      url: "e.test",
      name: "",
      token: "tok-123",
    })

    await userEvent.click(
      await within(region).findByRole("button", { name: "添加服务器" })
    )
    expect(within(region).getByLabelText("访问令牌")).toHaveValue("")
    await userEvent.type(within(region).getByLabelText("地址"), "f.test")
    post.mockClear()
    await userEvent.click(within(region).getByRole("button", { name: "保存" }))
    expect(post).toHaveBeenCalledWith({ op: "add", url: "f.test", name: "" })
  })

  it("没有凭证接口时添加表单没有访问令牌", async () => {
    installShell(CRED_SERVERS)
    renderPage()
    const { region } = await rows()
    await userEvent.click(
      within(region).getByRole("button", { name: "添加服务器" })
    )
    expect(within(region).queryByLabelText("访问令牌")).toBeNull()
  })

  it("门户模式下自动记住当前那台；失败时那一行显示原因和重试，重试成功后显示已登录", async () => {
    let account: string | null = null
    const answer = () => ({
      servers: [{ url: "https://alpha.example.test", name: "阿尔法", account }],
      current: "https://alpha.example.test",
    })
    installCredentials()
    post.mockImplementation(async (request) => {
      if (request.op === "list") return answer()
      if (request.op === "previousCredential") return { token: null }
      if (request.op === "setCredential") account = request.account as string
      return { ok: true }
    })
    localStorage.setItem("codeg_token", "cowork-sso")
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: { message: "设备数满了" } }),
    })
    state.info = portalInfo
    renderPage()
    const { region } = await rows()
    expect(
      await within(region).findByText("没记住登录：设备数满了")
    ).toBeInTheDocument()
    expect(toast.error).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () =>
        url === "/_cowork/desktop-link"
          ? { link: "codeg://cowork/connect?url=x&code=c1" }
          : { token: "cwdev_new", name: "小明" },
    }))
    await userEvent.click(within(region).getByRole("button", { name: "重试" }))
    expect(await within(region).findByText("已登录 · 小明")).toBeInTheDocument()
    expect(within(region).queryByText(/没记住登录/)).toBeNull()
    expect(localStorage.getItem("codeg_token")).toBe("cwdev_new")
  })

  it("不在门户模式时不自动记住", async () => {
    installCredentials({
      servers: [
        { url: "https://alpha.example.test", name: "阿尔法", account: null },
      ],
      current: "https://alpha.example.test",
    })
    localStorage.setItem("codeg_token", "cowork-sso")
    renderPage()
    await rows()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
