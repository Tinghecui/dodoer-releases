// 账户菜单和真的壳检测、导航函数的接线：不替换 @/lib/cowork/account，
// 只设 iOS 壳标记，点「切换服务器」要真的跳到壳的启动页地址。
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { CoworkInfo } from "@/lib/cowork/info"

const state = vi.hoisted(() => ({ info: null as CoworkInfo | null }))
vi.mock("@/lib/cowork/info", () => ({ useCoworkInfo: () => state.info }))

vi.mock("@/lib/cowork/upgrade", () => ({
  useCoworkUpgradeHint: () => null,
  openCoworkUpgrade: vi.fn(),
}))

vi.mock("@/lib/telemetry", () => ({
  isTelemetryOn: () => false,
  subscribeTelemetry: () => () => {},
  sendFeedback: vi.fn(() => true),
  // 菜单挂载时探一次 `status`（#2461），没有服务器时探测失败会记一笔
  reportError: vi.fn(),
}))

import { CoworkAccountMenu } from "./account-menu"

const portalInfo: CoworkInfo = {
  product: "Cowork",
  projectsRoot: "/home/cw-a/work",
  portal: true,
  updateDisabled: true,
}

function renderMenu() {
  return render(
    <NextIntlClientProvider locale="en" messages={{}}>
      <CoworkAccountMenu />
    </NextIntlClientProvider>
  )
}

describe("CoworkAccountMenu in the iOS shell (real account helpers)", () => {
  const assign = vi.fn()
  const original = window.location

  beforeEach(() => {
    assign.mockReset()
    state.info = portalInfo
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...original, assign },
    })
  })
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__CODEG_SHELL__
    delete (window as unknown as Record<string, unknown>)
      .__CODEG_SHELL_SERVERS__
    delete (window as unknown as Record<string, unknown>).webkit
    Object.defineProperty(window, "location", {
      configurable: true,
      value: original,
    })
  })

  it("goes back to the shell's launcher from Switch server", async () => {
    ;(window as unknown as Record<string, unknown>).__CODEG_SHELL__ = "ios"
    renderMenu()
    await userEvent.click(screen.getByRole("button", { name: "Account" }))
    const items = await screen.findAllByRole("menuitem")
    // 壳里没有桌面应用接 codeg:// 链接，「在桌面 app 里打开」不出现。
    expect(items.map((i) => i.textContent)).toEqual([
      "My account",
      "Switch server",
      "Sign out / switch account",
    ])
    await userEvent.click(
      screen.getByRole("menuitem", { name: "Switch server" })
    )
    // 和壳的导航规则拦的地址一致（mobile/ios-shell/src/navigation.rs）。
    expect(assign).toHaveBeenCalledWith("https://coteam-shell.invalid/launcher")
  })

  it("opens Settings → Account at the servers section when the shell manages servers", async () => {
    const w = window as unknown as Record<string, unknown>
    w.__CODEG_SHELL__ = "ios"
    w.__CODEG_SHELL_SERVERS__ = 1
    w.webkit = {
      messageHandlers: {
        coteamShell: { postMessage: vi.fn(async () => ({ ok: true })) },
      },
    }
    renderMenu()
    await userEvent.click(screen.getByRole("button", { name: "Account" }))
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Switch server" })
    )
    // #1986：新版壳的服务器管理在设置里，不再回启动页
    expect(assign).toHaveBeenCalledWith("/settings/account?focus=servers")
    expect(assign).not.toHaveBeenCalledWith(
      "https://coteam-shell.invalid/launcher"
    )
  })

  it("keeps Open in desktop app and has no Switch server in a plain browser", async () => {
    renderMenu()
    await userEvent.click(screen.getByRole("button", { name: "Account" }))
    const items = await screen.findAllByRole("menuitem")
    expect(items.map((i) => i.textContent)).toEqual([
      "Open in desktop app",
      "My account",
      "Sign out / switch account",
    ])
  })

  it("opens the portal's Desktop card in a new tab; a browser never asks for a link itself", async () => {
    const open = vi.fn()
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 404,
      json: async () => null,
    }))
    const { resetShellRememberForTests } =
      await import("@/lib/cowork/shell-credentials")
    resetShellRememberForTests()
    vi.stubGlobal("open", open)
    vi.stubGlobal("fetch", fetchMock)
    // 浏览器里门户登录时存的就是这个占位令牌：自动记住登录只在 iOS 壳里走
    localStorage.setItem("codeg_token", "cowork-sso")
    try {
      renderMenu()
      await userEvent.click(screen.getByRole("button", { name: "Account" }))
      await userEvent.click(
        await screen.findByRole("menuitem", { name: "Open in desktop app" })
      )
      expect(open.mock.calls).toEqual([
        ["/_cowork/account#desktop", "_blank", "noreferrer"],
      ])
      expect(assign).not.toHaveBeenCalled()
      expect(JSON.stringify(fetchMock.mock.calls)).not.toContain("desktop-link")
    } finally {
      vi.unstubAllGlobals()
      localStorage.clear()
    }
  })
})

// #2064：壳带凭证接口时，退出登录先让手机忘记这一台；菜单挂上以后自动记住登录。
describe("CoworkAccountMenu with the iOS shell's credential API", () => {
  const assign = vi.fn()
  const original = window.location
  const win = window as unknown as Record<string, unknown>
  const post = vi.fn<(request: Record<string, unknown>) => Promise<unknown>>()
  const fetchMock = vi.fn()

  beforeEach(async () => {
    const { resetShellRememberForTests } =
      await import("@/lib/cowork/shell-credentials")
    resetShellRememberForTests()
    assign.mockReset()
    post.mockReset()
    fetchMock.mockReset()
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: { message: "no" } }),
    })
    vi.stubGlobal("fetch", fetchMock)
    state.info = portalInfo
    win.__CODEG_SHELL__ = "ios"
    win.__CODEG_SHELL_SERVERS__ = 1
    win.__CODEG_SHELL_CREDENTIALS__ = 1
    win.webkit = { messageHandlers: { coteamShell: { postMessage: post } } }
    post.mockImplementation(async (request) =>
      request.op === "list"
        ? {
            servers: [
              {
                url: "https://alpha.example.test",
                name: "",
                account: "小明",
              },
            ],
            current: "https://alpha.example.test",
          }
        : { ok: true }
    )
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...original, assign },
    })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
    delete win.__CODEG_SHELL__
    delete win.__CODEG_SHELL_SERVERS__
    delete win.__CODEG_SHELL_CREDENTIALS__
    delete win.webkit
    Object.defineProperty(window, "location", {
      configurable: true,
      value: original,
    })
  })

  it("sign out first makes the phone forget this server, then signs out", async () => {
    renderMenu()
    await userEvent.click(screen.getByRole("button", { name: "Account" }))
    await userEvent.click(
      await screen.findByRole("menuitem", {
        name: "Sign out / switch account",
      })
    )
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/_cowork/logout"))
    const clearAt = post.mock.calls.findIndex(
      (c) => c[0].op === "clearCredential"
    )
    expect(post.mock.calls[clearAt][0]).toEqual({
      op: "clearCredential",
      url: "https://alpha.example.test",
    })
    expect(post.mock.invocationCallOrder[clearAt]).toBeLessThan(
      assign.mock.invocationCallOrder[0]
    )
  })

  it("remembers the sign-in of a server that has none yet, once mounted", async () => {
    localStorage.setItem("codeg_token", "cowork-sso")
    post.mockImplementation(async (request) =>
      request.op === "list"
        ? {
            servers: [
              { url: "https://alpha.example.test", name: "", account: null },
            ],
            current: "https://alpha.example.test",
          }
        : { ok: true }
    )
    renderMenu()
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/_cowork/desktop-link",
        expect.objectContaining({ method: "POST" })
      )
    )
  })
})
