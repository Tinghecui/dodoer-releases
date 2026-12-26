import { useEffect } from "react"
import { act, render, screen, waitFor } from "@testing-library/react"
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
import { resetChangelogForTests } from "@/lib/cowork/changelog"
import { noteChangelogHint } from "@/stores/cowork-changelog-store"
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
  resetChangelogForTests()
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
      // A window bound to a server: that server is already on.
      expect(
        isSettingsPageHidden(
          path,
          "tauri",
          settingsTargetFor("tauri", null, {
            name: "Cowork",
            base_url: "https://ws.example",
          })
        )
      ).toBe(true)
    }
    expect(isSettingsPageHidden("/settings/logs", "web")).toBe(false)
  })

  it("网页版没有「电脑操作」；桌面版（含连服务器的窗口）照旧", () => {
    expect(isSettingsPageHidden("/settings/computer-use", "web")).toBe(true)
    expect(isSettingsPageHidden("/settings/computer-use", "tauri")).toBe(false)
    const remote = settingsTargetFor("tauri", null, {
      name: "Cowork",
      base_url: "https://ws.example",
    })
    expect(
      isSettingsPageHidden("/settings/computer-use", "tauri", remote)
    ).toBe(false)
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

  it("网页版直接开「电脑操作」的地址：说不可用，不挂载", () => {
    renderShell("/settings/computer-use")
    expect(screen.getByRole("status")).toHaveTextContent(
      coworkText("en", "settingsPageUnavailable")
    )
    expect(mounted).not.toHaveBeenCalled()
  })

  it("says so in the reader's language", () => {
    renderShell("/settings/web-service", "zh-CN")

    expect(screen.getByRole("status")).toHaveTextContent(
      "这个设置页在这里不可用。这台服务器由管理员管理。"
    )
  })

  it("mounts every page the nav does list", () => {
    renderShell("/settings/logs")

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
  // 那一行还带着「会影响别人」的标记，读屏接在页名后面念
  const teamAdminLabel = `${en.SettingsShell.nav.team_admin} ${en.SettingsShell.scopeMark.others}`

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
    renderShell("/settings/logs")
    expect(
      await screen.findByRole("button", { name: teamAdminLabel })
    ).toBeInTheDocument()
    expect(transport.call).toHaveBeenCalledWith("cowork_team", {
      op: "status",
    })
  })

  it("组长：导航里有", async () => {
    answer({ ...STATUS, leaderOf: [{ id: 1, name: "预发测试组" }] })
    renderShell("/settings/logs")
    expect(
      await screen.findByRole("button", { name: teamAdminLabel })
    ).toBeInTheDocument()
  })

  it("普通员工：导航里没有，直接开地址显示「这一页不可用」", async () => {
    answer(STATUS)
    renderShell("/settings/team-admin")
    expect(await navHasTeamAdmin()).toBe(false)
    expect(
      await screen.findByText(coworkText("en", "settingsPageUnavailable"))
    ).toBeInTheDocument()
    expect(mounted).not.toHaveBeenCalled()
  })

  it("status 调不通：导航里没有，直接开地址显示「这一页不可用」", async () => {
    renderShell("/settings/team-admin")
    expect(await navHasTeamAdmin()).toBe(false)
    expect(
      await screen.findByText(coworkText("en", "settingsPageUnavailable"))
    ).toBeInTheDocument()
    expect(mounted).not.toHaveBeenCalled()
  })

  it("登录过期（signedOut）：导航里没有", async () => {
    answer({ signedOut: true })
    renderShell("/settings/logs")
    expect(await navHasTeamAdmin()).toBe(false)
  })

  it("能进时直接开地址就是这一页", async () => {
    answer({ ...STATUS, admin: true })
    renderShell("/settings/team-admin")
    expect(await screen.findByTestId("page")).toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("还在探的时候说「正在读」，不闪「这一页不可用」，也不挂这一页", () => {
    transport.call.mockReturnValue(new Promise(() => {}))
    renderShell("/settings/team-admin")
    expect(screen.getByRole("status")).toHaveTextContent(
      en.Folder.common.loading
    )
    expect(
      screen.queryByText(coworkText("en", "settingsPageUnavailable"))
    ).not.toBeInTheDocument()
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

describe("更新日志：服务器有内容才有这一页", () => {
  const status = (more: object) => ({
    applicable: true,
    enabled: true,
    admin: false,
    me: { name: "alice", label: "" },
    leaderOf: [],
    portalUrl: null,
    ...more,
  })

  it("还在问的时候说「正在读」，问到有就打开", async () => {
    let answer: (raw: unknown) => void = () => {}
    transport.call.mockImplementation(
      () => new Promise((resolve) => (answer = resolve))
    )
    renderShell("/settings/changelog")
    await waitFor(() => expect(transport.call).toHaveBeenCalled())
    expect(screen.getByRole("status")).toHaveTextContent(
      en.Folder.common.loading
    )
    expect(mounted).not.toHaveBeenCalled()
    answer(status({ changelog: { batch: 1, unseen: 0 } }))
    expect(await screen.findByTestId("page")).toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it.each([
    ["没有内容、老控制面", () => Promise.resolve(status({}))],
    ["登录过期", () => Promise.resolve({ signedOut: true })],
  ])("%s：说这里没有这一页", async (_name, call) => {
    transport.call.mockImplementation(call)
    renderShell("/settings/changelog")
    expect(
      await screen.findByText(coworkText("en", "settingsPageUnavailable"))
    ).toBeInTheDocument()
    expect(mounted).not.toHaveBeenCalled()
  })

  it("没问到（控制面停着、网断了）：不说这里没有，放那一页出来自己去读；菜单里不多这一项", async () => {
    transport.call.mockRejectedValue(new Error("offline"))
    renderShell("/settings/changelog")
    expect(await screen.findByTestId("page")).toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: en.SettingsShell.nav.changelog })
    ).not.toBeInTheDocument()
    // 那一页读到的是真没有：换成说这里没有
    act(() => noteChangelogHint(null))
    expect(
      await screen.findByText(coworkText("en", "settingsPageUnavailable"))
    ).toBeInTheDocument()
    expect(screen.queryByTestId("page")).not.toBeInTheDocument()
  })

  it("没问到时别的藏着的页照旧说不可用", async () => {
    transport.call.mockRejectedValue(new Error("offline"))
    renderShell("/settings/team-admin")
    expect(
      await screen.findByText(coworkText("en", "settingsPageUnavailable"))
    ).toBeInTheDocument()
    expect(mounted).not.toHaveBeenCalled()
  })

  it("只连本机的桌面版没有控制面可问：还是说这里没有", async () => {
    tauriWindow.__TAURI_INTERNALS__ = {}
    transport.call.mockRejectedValue(new Error("Command cowork_team not found"))
    renderShell("/settings/changelog")
    expect(
      await screen.findByText(coworkText("en", "settingsPageUnavailable"))
    ).toBeInTheDocument()
    expect(mounted).not.toHaveBeenCalled()
  })
})
