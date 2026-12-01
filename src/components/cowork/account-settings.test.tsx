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
}))
vi.mock("@/lib/cowork/account", () => account)

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }))
vi.mock("sonner", () => ({ toast }))

const telemetry = vi.hoisted(() => ({
  on: true,
  isTelemetryOn: () => telemetry.on,
  subscribeTelemetry: () => () => {},
  sendFeedback: vi.fn(() => true),
}))
vi.mock("@/lib/telemetry", () => telemetry)

vi.mock("@/lib/cowork/upgrade", () => ({
  useCoworkUpgradeHint: () => null,
  openCoworkUpgrade: vi.fn(),
}))

const nav = vi.hoisted(() => ({ focus: null as string | null }))
vi.mock("next/navigation", () => ({
  useSearchParams: () =>
    new URLSearchParams(nav.focus ? `focus=${nav.focus}` : ""),
}))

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
  vi.clearAllMocks()
  post.mockReset()
  state.info = null
  nav.focus = null
  telemetry.on = true
  account.canOpenInDesktop = false
})

afterEach(() => {
  delete win.__CODEG_SHELL__
  delete win.__CODEG_SHELL_SERVERS__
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
