// 账户菜单和真的壳检测、导航函数的接线：不替换 @/lib/cowork/account，
// 只设 iOS 壳标记，点「切换服务器」要真的跳到壳的启动页地址。
import { render, screen } from "@testing-library/react"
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
})
