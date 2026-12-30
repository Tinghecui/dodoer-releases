// 设置导航里的「账户」（#1986）：门户模式或 iOS 壳里才有，和账户菜单
// `return null` 的条件一致；10 种语言都有文案。
import { render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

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
import { coworkText } from "@/lib/cowork/i18n"
import type { CoworkInfo } from "@/lib/cowork/info"

const nav = vi.hoisted(() => ({ pathname: "/settings/system" }))
const info = vi.hoisted(() => ({
  value: null as CoworkInfo | null,
  loaded: true,
}))
const transport = vi.hoisted(() => ({ call: vi.fn() }))

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: transport.call }),
  // 门户网页版会问一次服务器开没开放电脑操作（#3495）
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
const win = window as unknown as Record<string, unknown>
const accountLabel = (en.SettingsShell.nav as Record<string, string>).account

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

beforeEach(() => {
  resetTeamAdminAccessForTests()
  transport.call.mockReset()
  transport.call.mockRejectedValue(new Error("Command cowork_team not found"))
  info.value = null
  info.loaded = true
})

afterEach(() => {
  delete win.__CODEG_SHELL__
})

describe("settingsNavItemsFor — 账户（#1986）", () => {
  const labels = (account: boolean) =>
    settingsNavItemsFor("web", undefined, false, false, account).map(
      (item) => item.labelKey
    )

  it("只在要显示账户时列出，路径是 /settings/account，手机上也有", () => {
    expect(labels(false)).not.toContain("account")
    expect(labels(true)).toContain("account")
    const item = settingsNavItemsFor("web", undefined, true, false, true).find(
      (entry) => entry.labelKey === "account"
    )
    expect(item?.href).toBe("/settings/account")
  })

  it("不能显示时直接开地址算藏起来的页", () => {
    expect(
      isSettingsPageHidden("/settings/account", "web", undefined, false, false)
    ).toBe(true)
    expect(
      isSettingsPageHidden(
        "/settings/account",
        "web",
        undefined,
        false,
        false,
        true
      )
    ).toBe(false)
  })
})

describe("SettingsShell — 账户（#1986）", () => {
  it("门户模式：导航里有「账户」", () => {
    info.value = portalInfo
    renderShell("/settings/system")
    expect(
      screen.getByRole("button", { name: accountLabel })
    ).toBeInTheDocument()
  })

  it("iOS 壳里、没有门户：导航里也有", () => {
    win.__CODEG_SHELL__ = "ios"
    renderShell("/settings/system")
    expect(
      screen.getByRole("button", { name: accountLabel })
    ).toBeInTheDocument()
  })

  it("不是门户、也不在 iOS 壳里：没有，直接开地址显示「这一页不可用」", () => {
    info.value = { ...portalInfo, portal: false }
    renderShell("/settings/account")
    expect(screen.queryByRole("button", { name: accountLabel })).toBeNull()
    expect(screen.getByRole("status")).toHaveTextContent(
      coworkText("en", "settingsPageUnavailable")
    )
    expect(screen.queryByTestId("page")).toBeNull()
  })

  it("门户模式下直接开地址就是这一页", () => {
    info.value = portalInfo
    renderShell("/settings/account")
    expect(screen.getByTestId("page")).toBeInTheDocument()
  })

  it("服务器信息还没回来时不闪「这一页不可用」", () => {
    info.loaded = false
    renderShell("/settings/account")
    expect(screen.queryByRole("status")).toBeNull()
    expect(screen.queryByTestId("page")).toBeNull()
  })

  it("10 种语言都有「账户」的文案", () => {
    for (const messages of [ar, de, en, es, fr, ja, ko, pt, zhCN, zhTW]) {
      const label = (messages.SettingsShell.nav as Record<string, string>)
        .account
      expect(typeof label === "string" && label.length > 0).toBe(true)
    }
  })
})
