import { useEffect } from "react"
import { render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider, type Locale } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"
import { coworkText } from "@/lib/cowork/i18n"
import { settingsTargetFor } from "@/lib/settings-scope"
import type { TransportEnvironment } from "@/lib/transport/detect"

const nav = vi.hoisted(() => ({ pathname: "/settings/web-service" }))
// 团队管理的入口要先探一次 `cowork_team` 的 status（#1882）；默认调不通。
const transport = vi.hoisted(() => ({ call: vi.fn() }))

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: transport.call }),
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

const mounted = vi.fn()
const tauriWindow = window as unknown as Record<string, unknown>

// Stands in for a settings page: what matters is whether it mounts at all
// (the Web service page loads the server's status and auto-saves on mount).
function Page() {
  useEffect(() => {
    mounted()
  }, [])
  return <div data-testid="page" />
}

function renderShell(pathname: string, locale: Locale = "en") {
  nav.pathname = pathname
  return render(
    <NextIntlClientProvider locale={locale} messages={en}>
      <SettingsShell>
        <Page />
      </SettingsShell>
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  resetTeamAdminAccessForTests()
  transport.call.mockReset()
  transport.call.mockRejectedValue(new Error("Command cowork_team not found"))
})

afterEach(() => {
  mounted.mockClear()
  delete tauriWindow.__TAURI_INTERNALS__
})

describe("isSettingsPageHidden", () => {
  it("is the nav filter, asked about an address", () => {
    const everyPage = settingsNavItemsFor("tauri")
    const runtimes: [TransportEnvironment, { mode: "client" } | null][] = [
      ["web", null],
      ["tauri", null],
      ["tauri", { mode: "client" }],
    ]
    for (const [env, daemon] of runtimes) {
      const target = settingsTargetFor(env, daemon, null)
      const shown = settingsNavItemsFor(env, target).map((item) => item.href)
      for (const item of everyPage) {
        expect(isSettingsPageHidden(item.href, env, target)).toBe(
          !shown.includes(item.href)
        )
      }
    }
  })

  it("hides the Web service page in a browser, however it is addressed", () => {
    for (const path of [
      "/settings/web-service",
      "/settings/web-service/",
      "/settings/web-service.html",
      "/settings/web-service/index.html",
    ]) {
      expect(isSettingsPageHidden(path, "web")).toBe(true)
      expect(isSettingsPageHidden(path, "tauri")).toBe(false)
    }
    expect(isSettingsPageHidden("/settings/system", "web")).toBe(false)
  })

  it("leaves a route the nav never lists alone", () => {
    expect(isSettingsPageHidden("/settings/experts", "web")).toBe(false)
    expect(isSettingsPageHidden("/settings", "web")).toBe(false)
  })
})

describe("SettingsShell — a page the nav hides, opened by its address", () => {
  it("shows a notice instead of mounting the Web service page in a browser", () => {
    renderShell("/settings/web-service")

    expect(screen.queryByTestId("page")).not.toBeInTheDocument()
    expect(mounted).not.toHaveBeenCalled()
    const notice = screen.getByRole("status")
    expect(notice).toHaveTextContent(
      coworkText("en", "settingsPageUnavailable")
    )
    expect(notice).toHaveTextContent(coworkText("en", "settingsPageManaged"))
  })

  it("says so in the reader's language", () => {
    renderShell("/settings/web-service", "zh-CN")

    expect(screen.getByRole("status")).toHaveTextContent(
      "这个设置页在这里不可用。这台服务器由管理员管理。"
    )
  })

  it("mounts every page the nav does list", () => {
    renderShell("/settings/system")

    expect(screen.getByTestId("page")).toBeInTheDocument()
    expect(mounted).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("mounts the Web service page in the desktop app", () => {
    tauriWindow.__TAURI_INTERNALS__ = {}
    renderShell("/settings/web-service")

    expect(screen.getByTestId("page")).toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })
})

describe("SettingsShell — 团队管理（#1882）", () => {
  const STATUS = {
    applicable: true,
    enabled: true,
    me: { name: "alice", label: "爱丽丝" },
    leaderOf: [],
    portalUrl: null,
  }
  const teamAdminLabel = en.SettingsShell.nav.team_admin

  function answer(status: unknown) {
    transport.call.mockImplementation(async (command: string) =>
      command === "cowork_team" ? status : Promise.reject(new Error(command))
    )
  }

  async function navHasTeamAdmin(): Promise<boolean> {
    // 等探测回来：status 只调一次
    await waitFor(() => expect(transport.call).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 0))
    return screen.queryByRole("button", { name: teamAdminLabel }) !== null
  }

  it("兼管理员的员工：导航里有，分享总开关关着也有", async () => {
    answer({ ...STATUS, enabled: false, admin: true })
    renderShell("/settings/system")
    expect(
      await screen.findByRole("button", { name: teamAdminLabel })
    ).toBeInTheDocument()
    expect(transport.call).toHaveBeenCalledWith("cowork_team", {
      op: "status",
    })
  })

  it("组长：导航里有", async () => {
    answer({ ...STATUS, leaderOf: [{ id: 1, name: "预发测试组" }] })
    renderShell("/settings/system")
    expect(
      await screen.findByRole("button", { name: teamAdminLabel })
    ).toBeInTheDocument()
  })

  it("普通员工：导航里没有，直接开地址显示「这一页不可用」", async () => {
    answer(STATUS)
    renderShell("/settings/team-admin")
    expect(await navHasTeamAdmin()).toBe(false)
    expect(await screen.findByRole("status")).toHaveTextContent(
      coworkText("en", "settingsPageUnavailable")
    )
    expect(mounted).not.toHaveBeenCalled()
  })

  it("status 调不通：导航里没有，直接开地址显示「这一页不可用」", async () => {
    renderShell("/settings/team-admin")
    expect(await navHasTeamAdmin()).toBe(false)
    expect(await screen.findByRole("status")).toHaveTextContent(
      coworkText("en", "settingsPageUnavailable")
    )
    expect(mounted).not.toHaveBeenCalled()
  })

  it("登录过期（signedOut）：导航里没有", async () => {
    answer({ signedOut: true })
    renderShell("/settings/system")
    expect(await navHasTeamAdmin()).toBe(false)
  })

  it("能进时直接开地址就是这一页", async () => {
    answer({ ...STATUS, admin: true })
    renderShell("/settings/team-admin")
    expect(await screen.findByTestId("page")).toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("还在探的时候不闪「这一页不可用」，也不挂这一页", () => {
    transport.call.mockReturnValue(new Promise(() => {}))
    renderShell("/settings/team-admin")
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.queryByTestId("page")).not.toBeInTheDocument()
  })
})

describe("settingsNavItemsFor — 团队管理（#1882）", () => {
  it("只有能管团队时才列出", () => {
    const labels = (teamAdmin: boolean) =>
      settingsNavItemsFor(
        "web",
        settingsTargetFor("web", null, null),
        false,
        teamAdmin
      ).map((item) => item.labelKey)
    expect(labels(false)).not.toContain("team_admin")
    expect(labels(true)).toContain("team_admin")
    expect(
      settingsNavItemsFor("web", undefined, false, true).find(
        (item) => item.labelKey === "team_admin"
      )?.href
    ).toBe("/settings/team-admin")
  })
})
