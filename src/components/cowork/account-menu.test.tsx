import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { CoworkInfo } from "@/lib/cowork/info"

const state = vi.hoisted(() => ({ info: null as CoworkInfo | null }))
vi.mock("@/lib/cowork/info", () => ({ useCoworkInfo: () => state.info }))

const account = vi.hoisted(() => ({
  openCoworkAccount: vi.fn(),
  coworkSignOut: vi.fn(),
  canSignOut: true,
  coworkCanSignOut: () => account.canSignOut,
  canOpenInDesktop: true,
  coworkCanOpenInDesktop: () => account.canOpenInDesktop,
  openCoworkInDesktop: vi.fn(),
  canSwitchServer: false,
  coworkCanSwitchServer: () => account.canSwitchServer,
  switchCoworkServer: vi.fn(),
}))
vi.mock("@/lib/cowork/account", () => account)

const toast = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
}))
vi.mock("sonner", () => ({ toast }))

const telemetry = vi.hoisted(() => ({
  on: false,
  isTelemetryOn: () => telemetry.on,
  subscribeTelemetry: () => () => {},
  sendFeedback: vi.fn(() => true),
  reportError: vi.fn(),
}))
vi.mock("@/lib/telemetry", () => telemetry)

const tabs = vi.hoisted(() => ({
  state: {
    activeTabId: "t2",
    rawTabs: [
      { id: "t1", conversationId: 5, agentType: "codex" },
      { id: "t2", conversationId: 42, agentType: "claude_code" },
    ],
  },
}))
vi.mock("@/stores/tab-store", () => ({
  useTabStore: { getState: () => tabs.state },
}))

const upgrade = vi.hoisted(() => ({
  hint: null as null | { current: string; latest: string; url: string | null },
  enabledWith: [] as boolean[],
  openCoworkUpgrade: vi.fn(),
}))
vi.mock("@/lib/cowork/upgrade", () => ({
  useCoworkUpgradeHint: (enabled: boolean) => {
    upgrade.enabledWith.push(enabled)
    return enabled ? upgrade.hint : null
  },
  openCoworkUpgrade: upgrade.openCoworkUpgrade,
}))

// 身份区（#2461）：`cowork_team` 走假的命令层，服务器地址固定。
const transport = vi.hoisted(() => ({
  call: vi.fn(),
  base: "https://ws-alice.example.test",
}))
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  getTransport: () => ({ call: transport.call }),
  getServerBaseUrl: () => transport.base,
}))

import { resetCoworkTeamForTests } from "@/lib/cowork/team"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"
import { CoworkAccountMenu } from "./account-menu"

function renderMenu(
  locale: "en" | "zh-CN" = "en",
  props: { showName?: boolean } = {}
) {
  return render(
    <NextIntlClientProvider locale={locale} messages={{}}>
      <CoworkAccountMenu {...props} />
    </NextIntlClientProvider>
  )
}

/** `status` 回这个人；`null` 是服务器回 501（没有控制面）。 */
function statusAnswers(status: unknown) {
  transport.call.mockImplementation(async () => {
    if (status === null)
      throw { error: { code: "not_implemented", message: "501" } }
    return status
  })
}

const portalInfo: CoworkInfo = {
  product: "Cowork",
  projectsRoot: "/home/cw-a/work",
  portal: true,
  updateDisabled: true,
}

beforeEach(() => {
  vi.clearAllMocks()
  resetCoworkTeamForTests()
  transport.call.mockReset()
  transport.base = "https://ws-alice.example.test"
  statusAnswers(null)
  state.info = null
  upgrade.hint = null
  upgrade.enabledWith = []
  account.canSignOut = true
  account.canOpenInDesktop = true
  account.canSwitchServer = false
  account.openCoworkInDesktop.mockResolvedValue(undefined)
  telemetry.on = false
  telemetry.sendFeedback.mockReturnValue(true)
})

describe("CoworkAccountMenu", () => {
  it("renders nothing outside the portal", () => {
    const { container } = renderMenu()
    expect(container).toBeEmptyDOMElement()
    state.info = { ...portalInfo, portal: false }
    const again = renderMenu()
    expect(again.container).toBeEmptyDOMElement()
  })

  it("links to the account page and signs out", async () => {
    state.info = portalInfo
    renderMenu()
    await userEvent.click(screen.getByRole("button", { name: "Account" }))
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "My account" })
    )
    expect(account.openCoworkAccount).toHaveBeenCalledTimes(1)

    await userEvent.click(screen.getByRole("button", { name: "Account" }))
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Sign out / switch account" })
    )
    expect(account.coworkSignOut).toHaveBeenCalledTimes(1)
  })

  it("only asks for the upgrade hint behind the portal", () => {
    renderMenu()
    expect(upgrade.enabledWith).toEqual([false])
    state.info = portalInfo
    renderMenu()
    expect(upgrade.enabledWith[upgrade.enabledWith.length - 1]).toBe(true)
  })

  it("shows nothing about upgrades without a hint", async () => {
    state.info = portalInfo
    renderMenu()
    expect(screen.queryByTestId("cowork-upgrade-dot")).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "Account" }))
    expect(await screen.findAllByRole("menuitem")).toHaveLength(3)
  })

  it("offers the portal's upgrade page when a newer cowork is out", async () => {
    state.info = portalInfo
    upgrade.hint = {
      current: "0.8.2",
      latest: "0.9.0",
      url: "https://portal.example.com/admin/upgrade",
    }
    renderMenu()
    expect(screen.getByTestId("cowork-upgrade-dot")).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "Account" }))
    await userEvent.click(
      await screen.findByRole("menuitem", {
        name: "CoTeam 0.9.0 is available — upgrade in the portal",
      })
    )
    expect(upgrade.openCoworkUpgrade).toHaveBeenCalledWith(upgrade.hint)
  })

  it("keeps only My account in a remote desktop window", async () => {
    state.info = portalInfo
    account.canSignOut = false
    upgrade.hint = {
      current: "0.8.2",
      latest: "0.9.0",
      url: "https://portal.example.com/admin/upgrade",
    }
    account.canOpenInDesktop = false
    renderMenu()
    // No portal cookie there: the upgrade hint is not even asked for.
    expect(upgrade.enabledWith[upgrade.enabledWith.length - 1]).toBe(false)
    expect(screen.queryByTestId("cowork-upgrade-dot")).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "Account" }))
    const items = await screen.findAllByRole("menuitem")
    expect(items.map((i) => i.textContent)).toEqual(["My account"])
  })

  it("opens the workspace in the desktop app from the browser", async () => {
    state.info = portalInfo
    renderMenu()
    await userEvent.click(screen.getByRole("button", { name: "Account" }))
    const items = await screen.findAllByRole("menuitem")
    expect(items.map((i) => i.textContent)).toEqual([
      "Open in desktop app",
      "My account",
      "Sign out / switch account",
    ])
    await userEvent.click(items[0])
    expect(account.openCoworkInDesktop).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
  })

  // #3415：1.5.0 以前的桌面版连现在的服务器只会说「链接已失效」，所以跳过去以后
  // 提示一句要 1.5.0 以上，并给下载新版的按钮。
  it("tells which desktop version is needed and where to get it after handing off", async () => {
    state.info = portalInfo
    const open = vi.spyOn(window, "open").mockReturnValue(null)
    renderMenu("zh-CN")
    await userEvent.click(screen.getByRole("button", { name: "账户" }))
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "在桌面 app 里打开" })
    )
    await vi.waitFor(() => expect(toast.info).toHaveBeenCalledTimes(1))
    const [message, opts] = toast.info.mock.calls[0] as [
      string,
      {
        description: string
        action: { label: string; onClick: () => void }
      },
    ]
    expect(message).toContain("1.5.0")
    // 后半句放说明里，标题限三行时不会被截掉（#3465）
    expect(opts.description).toContain("链接已失效")
    expect(opts.action.label).toBe("下载新版")
    opts.action.onClick()
    await vi.waitFor(() =>
      expect(open).toHaveBeenCalledWith(
        "https://github.com/Tinghecui/dodoer-releases/releases/latest/download/dodoer-macos-arm64.zip",
        "_blank",
        "noreferrer"
      )
    )
    open.mockRestore()
  })

  it("doesn't show the version hint when the link couldn't be had", async () => {
    state.info = portalInfo
    account.openCoworkInDesktop.mockRejectedValue(new Error("请先登录门户"))
    renderMenu("zh-CN")
    await userEvent.click(screen.getByRole("button", { name: "账户" }))
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "在桌面 app 里打开" })
    )
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(toast.info).not.toHaveBeenCalled()
  })

  it("says why when the desktop link can't be had", async () => {
    state.info = portalInfo
    account.openCoworkInDesktop.mockRejectedValue(new Error("请先登录门户"))
    renderMenu("zh-CN")
    await userEvent.click(screen.getByRole("button", { name: "账户" }))
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "在桌面 app 里打开" })
    )
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("没能打开桌面 app：请先登录门户")
    )
  })

  it("takes the corner chrome's button look and opens downward from there", async () => {
    state.info = portalInfo
    render(
      <NextIntlClientProvider locale="en" messages={{}}>
        <CoworkAccountMenu className="chrome-btn" side="bottom" />
      </NextIntlClientProvider>
    )
    const trigger = screen.getByRole("button", { name: "Account" })
    expect(trigger.className).toContain("chrome-btn")
    await userEvent.click(trigger)
    const menu = await screen.findByRole("menu")
    expect(menu).toHaveAttribute("data-side", "bottom")
  })

  it("takes a problem report while telemetry is on", async () => {
    state.info = portalInfo
    telemetry.on = true
    renderMenu()
    await userEvent.click(screen.getByRole("button", { name: "Account" }))
    const items = await screen.findAllByRole("menuitem")
    expect(items.map((i) => i.textContent)).toEqual([
      "Open in desktop app",
      "Report a problem",
      "My account",
      "Sign out / switch account",
    ])
    await userEvent.click(items[1])
    const dialog = await screen.findByRole("dialog")
    expect(dialog).toHaveTextContent("never what the conversation says")
    const send = screen.getByRole("button", { name: "Send" })
    expect(send).toBeDisabled()
    await userEvent.type(
      screen.getByRole("textbox", { name: "Report a problem" }),
      "stuck in progress"
    )
    await userEvent.click(send)
    expect(telemetry.sendFeedback).toHaveBeenCalledWith("stuck in progress", {
      conversationId: 42,
      agent: "claude_code",
    })
    expect(toast.success).toHaveBeenCalledWith("Sent. Thank you!")
    await vi.waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    )
  })

  it("keeps the report when it could not be sent", async () => {
    state.info = portalInfo
    telemetry.on = true
    telemetry.sendFeedback.mockReturnValue(false)
    renderMenu("zh-CN")
    await userEvent.click(screen.getByRole("button", { name: "账户" }))
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "反馈问题" })
    )
    const box = await screen.findByRole("textbox", { name: "反馈问题" })
    await userEvent.type(box, "卡住了")
    await userEvent.click(screen.getByRole("button", { name: "发送" }))
    expect(toast.error).toHaveBeenCalledWith(
      "没发出去：这台服务器没有开诊断数据上报。"
    )
    expect(box).toHaveValue("卡住了")
  })

  it("offers the problem report in a remote desktop window too", async () => {
    state.info = portalInfo
    telemetry.on = true
    account.canSignOut = false
    account.canOpenInDesktop = false
    renderMenu()
    await userEvent.click(screen.getByRole("button", { name: "Account" }))
    const items = await screen.findAllByRole("menuitem")
    expect(items.map((i) => i.textContent)).toEqual([
      "Report a problem",
      "My account",
    ])
  })

  it("is translated", async () => {
    state.info = portalInfo
    renderMenu("zh-CN")
    await userEvent.click(screen.getByRole("button", { name: "账户" }))
    expect(
      await screen.findByRole("menuitem", { name: "退出 / 切换账户" })
    ).toBeInTheDocument()
  })

  it("translates the upgrade entry; without a portal url it is disabled", async () => {
    state.info = portalInfo
    upgrade.hint = { current: "0.8.2", latest: "0.9.0", url: null }
    renderMenu("zh-CN")
    await userEvent.click(screen.getByRole("button", { name: "账户" }))
    expect(
      await screen.findByRole("menuitem", {
        name: "CoTeam 0.9.0 可以升级，去门户升级",
      })
    ).toHaveAttribute("aria-disabled", "true")
  })

  it("offers switching servers inside the iOS shell", async () => {
    state.info = portalInfo
    account.canSwitchServer = true
    renderMenu()
    await userEvent.click(screen.getByRole("button", { name: "Account" }))
    const items = await screen.findAllByRole("menuitem")
    expect(items.map((i) => i.textContent)).toEqual([
      "Open in desktop app",
      "My account",
      "Switch server",
      "Sign out / switch account",
    ])
    await userEvent.click(items[2])
    expect(account.switchCoworkServer).toHaveBeenCalledTimes(1)
  })

  it("has no switch-server entry outside the iOS shell", async () => {
    state.info = portalInfo
    renderMenu()
    await userEvent.click(screen.getByRole("button", { name: "Account" }))
    expect(
      screen.queryByRole("menuitem", { name: "Switch server" })
    ).not.toBeInTheDocument()
  })

  it("keeps the way back to the launcher on a server without the portal", async () => {
    state.info = { ...portalInfo, portal: false }
    account.canSwitchServer = true
    renderMenu()
    // 没有门户：只有「切换服务器」，门户的账户页、退出都不出现。
    expect(upgrade.enabledWith[upgrade.enabledWith.length - 1]).toBe(false)
    await userEvent.click(screen.getByRole("button", { name: "Account" }))
    const items = await screen.findAllByRole("menuitem")
    expect(items.map((i) => i.textContent)).toEqual(["Switch server"])
    await userEvent.click(items[0])
    expect(account.switchCoworkServer).toHaveBeenCalledTimes(1)
  })

  it("translates the switch-server entry", async () => {
    state.info = portalInfo
    account.canSwitchServer = true
    renderMenu("zh-CN")
    await userEvent.click(screen.getByRole("button", { name: "账户" }))
    expect(
      await screen.findByRole("menuitem", { name: "切换服务器" })
    ).toBeInTheDocument()
  })
})

describe("CoworkAccountMenu — 我是谁、在哪台（#2461）", () => {
  const STATUS = {
    applicable: true,
    enabled: true,
    me: { name: "alice", label: "Alice Chen" },
    leaderOf: [],
    portalUrl: null,
  }

  async function openMenu() {
    await userEvent.click(screen.getByRole("button", { name: "Account" }))
    return screen.findByRole("menu")
  }

  it("有显示名：最上面是显示名、用户名和服务器主机名，不可点", async () => {
    state.info = portalInfo
    statusAnswers(STATUS)
    renderMenu()
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Account" })).toHaveAttribute(
        "title",
        "Alice Chen · ws-alice.example.test"
      )
    )
    const menu = await openMenu()
    const block = within(menu).getByTestId("cowork-account-identity")
    expect(block).toHaveTextContent("Alice Chen")
    expect(block).toHaveTextContent("alice")
    expect(block).toHaveTextContent("ws-alice.example.test")
    expect(block).not.toHaveTextContent("https://")
    expect(block).not.toHaveTextContent("Admin")
    expect(block.closest("[role=menuitem]")).toBeNull()
    // 身份区在第一项菜单之前
    const first = within(menu).getAllByRole("menuitem")[0]
    expect(
      block.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it("只有用户名：显示用户名一次", async () => {
    state.info = portalInfo
    statusAnswers({ ...STATUS, me: { name: "alice", label: "" } })
    renderMenu()
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Account" })).toHaveAttribute(
        "title",
        "alice · ws-alice.example.test"
      )
    )
    const block = within(await openMenu()).getByTestId(
      "cowork-account-identity"
    )
    expect(within(block).getAllByText("alice")).toHaveLength(1)
  })

  it("兼管理员有「管理员」标记", async () => {
    state.info = portalInfo
    statusAnswers({ ...STATUS, admin: true })
    renderMenu("zh-CN")
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "账户" })).toHaveAttribute(
        "title",
        "Alice Chen · ws-alice.example.test"
      )
    )
    await userEvent.click(screen.getByRole("button", { name: "账户" }))
    const block = within(await screen.findByRole("menu")).getByTestId(
      "cowork-account-identity"
    )
    expect(within(block).getByText("管理员")).toBeInTheDocument()
  })

  it("拿不到身份（服务器回 501）只显示服务器主机名，不报错、不留空行", async () => {
    state.info = portalInfo
    statusAnswers(null)
    renderMenu()
    await waitFor(() => expect(transport.call).toHaveBeenCalled())
    expect(screen.getByRole("button", { name: "Account" })).toHaveAttribute(
      "title",
      "ws-alice.example.test"
    )
    const block = within(await openMenu()).getByTestId(
      "cowork-account-identity"
    )
    expect(block.children).toHaveLength(1)
    expect(block).toHaveTextContent(/^ws-alice\.example\.test$/)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("个人模式（applicable 为假）也显示名字", async () => {
    state.info = portalInfo
    statusAnswers({ ...STATUS, applicable: false })
    renderMenu()
    const block = within(await openMenu()).getByTestId(
      "cowork-account-identity"
    )
    await waitFor(() => expect(block).toHaveTextContent("Alice Chen"))
  })

  it("侧栏展开时按钮上显示显示名，只有图标时不显示", async () => {
    state.info = portalInfo
    statusAnswers(STATUS)
    const { unmount } = renderMenu("en", { showName: true })
    expect(await screen.findByTestId("cowork-account-name")).toHaveTextContent(
      "Alice Chen"
    )
    unmount()
    renderMenu()
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Account" })).toHaveAttribute(
        "title",
        "Alice Chen · ws-alice.example.test"
      )
    )
    expect(screen.queryByTestId("cowork-account-name")).toBeNull()
  })

  it("新版本的小圆点照旧", async () => {
    state.info = portalInfo
    statusAnswers(STATUS)
    upgrade.hint = { current: "0.1.0", latest: "0.2.0", url: "/u" }
    renderMenu("en", { showName: true })
    await screen.findByTestId("cowork-account-name")
    expect(screen.getByTestId("cowork-upgrade-dot")).toBeInTheDocument()
  })

  it("登录过期（signedOut）后不再显示上一次的名字", async () => {
    state.info = portalInfo
    statusAnswers(STATUS)
    renderMenu("en", { showName: true })
    await screen.findByTestId("cowork-account-name")
    act(() => useCoworkTeamStore.getState().setIdentity(null))
    expect(screen.queryByTestId("cowork-account-name")).toBeNull()
    expect(screen.getByRole("button", { name: "Account" })).toHaveAttribute(
      "title",
      "ws-alice.example.test"
    )
  })

  it("不在门户（非 Cowork 构建）时不探 status", () => {
    renderMenu()
    expect(transport.call).not.toHaveBeenCalled()
  })
})
