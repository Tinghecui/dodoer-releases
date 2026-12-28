// 「设置 → 账户」（#1986）：门户那几项和账户菜单一样按条件显示；iOS 壳带
// 服务器管理接口时多一节「服务器」，接口用 mock 的 postMessage 代替。
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { CoworkInfo } from "@/lib/cowork/info"

const state = vi.hoisted(() => ({ info: null as CoworkInfo | null }))
vi.mock("@/lib/cowork/info", () => ({ useCoworkInfo: () => state.info }))

const account = vi.hoisted(() => ({
  openCoworkAccount: vi.fn(),
  coworkSignOut: vi.fn(),
  coworkCanSignOut: () => true,
  canOpenInDesktop: false,
  coworkCanOpenInDesktop: () => account.canOpenInDesktop,
  openCoworkInDesktop: vi.fn(() => Promise.resolve()),
  switchCoworkServer: vi.fn(),
  COWORK_SHELL_LAUNCHER_URL: "https://coteam-shell.invalid/launcher",
  COWORK_DESKTOP_LINK_URL: "/_cowork/desktop-link",
}))
vi.mock("@/lib/cowork/account", () => account)

const toast = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
}))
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
}))
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  getTransport: () => ({ call: transport.call }),
  getServerBaseUrl: () => transport.base,
}))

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
import { resetCoworkTeamForTests } from "@/lib/cowork/team"
import { CoworkAccountSettings } from "./account-settings"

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

function renderPage(locale: "en" | "zh-CN" = "zh-CN") {
  return render(
    <NextIntlClientProvider locale={locale} messages={{}}>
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
})

afterEach(() => {
  vi.unstubAllGlobals()
  delete win.__CODEG_SHELL__
  delete win.__CODEG_SHELL_SERVERS__
  delete win.__CODEG_SHELL_CREDENTIALS__
  delete win.webkit
})

describe("CoworkAccountSettings — 账户", () => {
  it("门户模式下有反馈、我的账户、退出登录，点了调对应的函数", async () => {
    state.info = portalInfo
    renderPage("en")
    await userEvent.click(screen.getByRole("button", { name: "My account" }))
    expect(account.openCoworkAccount).toHaveBeenCalled()
    await userEvent.click(
      screen.getByRole("button", { name: "Sign out / switch account" })
    )
    expect(account.coworkSignOut).toHaveBeenCalled()
    expect(
      screen.getByRole("button", { name: "Report a problem" })
    ).toBeInTheDocument()
  })

  it("在桌面版打开、反馈的显示条件和账户菜单一样", () => {
    state.info = portalInfo
    telemetry.on = false
    account.canOpenInDesktop = true
    renderPage("en")
    expect(
      screen.getByRole("button", { name: "Open in desktop app" })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Report a problem" })
    ).not.toBeInTheDocument()
  })

  // #3415：和账户菜单一样，跳到桌面版以后提示要 1.5.0 以上，带下载新版的按钮。
  it("在桌面版打开以后提示要 1.5.0 以上，并给下载新版的按钮", async () => {
    state.info = portalInfo
    account.canOpenInDesktop = true
    renderPage("zh-CN")
    await userEvent.click(
      screen.getByRole("button", { name: "在桌面 app 里打开" })
    )
    await vi.waitFor(() => expect(toast.info).toHaveBeenCalledTimes(1))
    const [message, opts] = toast.info.mock.calls[0] as [
      string,
      { action: { label: string } },
    ]
    expect(message).toContain("1.5.0")
    expect(opts.action.label).toBe("下载新版")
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

  it("「账户」一节最上面是显示名、用户名、服务器主机名，原来的说明还在", async () => {
    state.info = portalInfo
    transport.call.mockResolvedValue(STATUS)
    renderPage("en")
    const block = await screen.findByTestId("cowork-account-identity")
    await waitFor(() => expect(block).toHaveTextContent("Alice Chen"))
    expect(block).toHaveTextContent("alice")
    expect(block).toHaveTextContent("ws-alice.example.test")
    expect(block).not.toHaveTextContent("Admin")
    expect(
      screen.getByText("Your CoTeam account on this server.")
    ).toBeInTheDocument()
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
