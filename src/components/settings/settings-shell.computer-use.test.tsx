// 门户模式的网页版（#3495）：服务器没开放电脑操作时，设置导航不列「电脑操作」，
// 直接开地址显示「这一页不可用」；开放了的服务器、桌面版照旧有。
import { render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"
import { coworkText } from "@/lib/cowork/i18n"
import type { CoworkInfo } from "@/lib/cowork/info"

const nav = vi.hoisted(() => ({ pathname: "/settings/general" }))
const info = vi.hoisted(() => ({
  value: null as CoworkInfo | null,
  loaded: true,
}))
const transport = vi.hoisted(() => ({ call: vi.fn() }))

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: transport.call }),
  isDesktop: () => false,
}))
vi.mock("@/lib/cowork/info", () => ({
  useCoworkInfo: () => info.value,
  useCoworkInfoLoaded: () => info.loaded,
}))
vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}))
vi.mock("@/components/layout/app-title-bar", () => ({
  AppTitleBar: () => null,
}))
vi.mock("@/components/ui/app-toaster", () => ({ AppToaster: () => null }))

import { resetTeamAdminAccessForTests } from "@/lib/cowork/admin"
import { resetComputerServedForTest } from "@/lib/computer/computer-api"
import {
  SettingsShell,
  isSettingsPageHidden,
  settingsNavItemsFor,
} from "./settings-shell"

const portalInfo: CoworkInfo = {
  product: "Cowork",
  projectsRoot: "/home/cw-a/work",
  portal: true,
  updateDisabled: true,
}
const computerLabel = (en.SettingsShell.nav as Record<string, string>)
  .computer_use
const COMPUTER = "/settings/computer-use"

function renderShell(pathname: string) {
  nav.pathname = pathname
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <SettingsShell>
        <div data-testid="page" />
      </SettingsShell>
    </NextIntlClientProvider>
  )
}

function serverSays(available: boolean | null) {
  transport.call.mockImplementation((command: string) => {
    if (command === "computer_available" && available !== null)
      return Promise.resolve({ available, platform: "linux" })
    return Promise.reject(new Error(`Command ${command} not found`))
  })
}

beforeEach(() => {
  resetTeamAdminAccessForTests()
  resetComputerServedForTest()
  transport.call.mockReset()
  serverSays(false)
  info.value = portalInfo
  info.loaded = true
})

describe("settingsNavItemsFor — 电脑操作（#3495）", () => {
  const hrefs = (
    env: "web" | "tauri",
    account: boolean,
    computerUse: boolean
  ) =>
    settingsNavItemsFor(env, undefined, false, false, account, computerUse).map(
      (item) => item.href
    )

  it("门户网页版、服务器没开放：不列", () => {
    expect(hrefs("web", true, false)).not.toContain(COMPUTER)
  })

  it("服务器开放了、或在桌面版：照旧列", () => {
    expect(hrefs("web", true, true)).toContain(COMPUTER)
    expect(hrefs("tauri", true, false)).toContain(COMPUTER)
    // 不传这个参数时保持原样
    expect(
      settingsNavItemsFor("web", undefined, false, false, true).map(
        (item) => item.href
      )
    ).toContain(COMPUTER)
  })

  it("直接开地址算藏起来的页", () => {
    expect(
      isSettingsPageHidden(
        COMPUTER,
        "web",
        undefined,
        false,
        false,
        true,
        false
      )
    ).toBe(true)
    expect(
      isSettingsPageHidden(COMPUTER, "web", undefined, false, false, true, true)
    ).toBe(false)
  })
})

describe("SettingsShell — 电脑操作（#3495）", () => {
  it("门户网页版、服务器没开放：导航里没有「电脑操作」", async () => {
    renderShell("/settings/general")
    await waitFor(() =>
      expect(transport.call).toHaveBeenCalledWith("computer_available", {})
    )
    expect(screen.queryByRole("button", { name: computerLabel })).toBeNull()
  })

  it("门户网页版、服务器没开放：直接开地址显示「这一页不可用」", async () => {
    renderShell(COMPUTER)
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        coworkText("en", "settingsPageUnavailable")
      )
    )
    expect(screen.queryByTestId("page")).toBeNull()
  })

  it("服务器开放了：导航里有，直接开地址就是这一页", async () => {
    serverSays(true)
    renderShell(COMPUTER)
    await waitFor(() => expect(screen.getByTestId("page")).toBeInTheDocument())
    expect(
      screen.getByRole("button", { name: computerLabel })
    ).toBeInTheDocument()
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("服务器还没回话时，直接开地址不闪「这一页不可用」", () => {
    transport.call.mockImplementation(() => new Promise(() => {}))
    renderShell(COMPUTER)
    expect(screen.queryByRole("status")).toBeNull()
    expect(screen.queryByTestId("page")).toBeNull()
  })

  it("服务器信息还没回来时，直接开地址不先挂这一页", () => {
    info.value = null
    info.loaded = false
    renderShell(COMPUTER)
    expect(screen.queryByTestId("page")).toBeNull()
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("服务器信息还没回来时，导航里先不出「电脑操作」", () => {
    info.value = null
    info.loaded = false
    renderShell("/settings/general")
    expect(screen.queryByRole("button", { name: computerLabel })).toBeNull()
  })

  it("不是门户：照旧列", async () => {
    info.value = { ...portalInfo, portal: false }
    renderShell("/settings/general")
    expect(
      screen.getByRole("button", { name: computerLabel })
    ).toBeInTheDocument()
  })
})
