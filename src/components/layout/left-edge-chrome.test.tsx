import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { LeftEdgeChrome } from "./left-edge-chrome"
import enMessages from "@/i18n/messages/en.json"
import zhCNMessages from "@/i18n/messages/zh-CN.json"
import zhTWMessages from "@/i18n/messages/zh-TW.json"
import type { CoworkTeamSummary } from "@/lib/cowork/team"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"

const spies = vi.hoisted(() => ({
  setSearchOpen: vi.fn(),
  toggleSidebar: vi.fn(),
}))
const sidebar = vi.hoisted(() => ({ isOpen: true }))

vi.mock("@/contexts/sidebar-context", () => ({
  useSidebarContext: () => ({
    isOpen: sidebar.isOpen,
    toggle: spies.toggleSidebar,
  }),
}))
// CoTeam：轮询换成假的，团队功能可不可用、summary 由测试直接写 store。
const teamApi = vi.hoisted(() => ({ polling: vi.fn() }))
vi.mock("@/lib/cowork/team", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cowork/team")>()),
  useCoworkTeamPolling: teamApi.polling,
}))
vi.mock("@/contexts/search-dialog-context", () => ({
  useSearchDialog: () => ({ open: false, setOpen: spies.setSearchOpen }),
}))
vi.mock("@/hooks/use-is-mac", () => ({ useIsMac: () => false }))
vi.mock("@/hooks/use-platform", () => ({
  usePlatform: () => ({ isMac: false }),
}))
vi.mock("@/hooks/use-shortcut-settings", () => ({
  useShortcutSettings: () => ({
    shortcuts: { toggle_search: "mod+k", toggle_sidebar: "mod+b" },
  }),
}))
vi.mock("@/hooks/use-appearance", () => ({
  useZoomLevel: () => ({ zoomLevel: 100, setZoomLevel: () => {} }),
}))
vi.mock("@/lib/platform", () => ({ isDesktop: () => true }))

function renderChrome(
  locale: "en" | "zh-CN" | "zh-TW" = "en",
  messages: typeof enMessages | typeof zhCNMessages = enMessages
) {
  return render(
    <NextIntlClientProvider locale={locale} messages={messages}>
      <LeftEdgeChrome />
    </NextIntlClientProvider>
  )
}

describe("LeftEdgeChrome", () => {
  beforeEach(() => {
    spies.setSearchOpen.mockClear()
    spies.toggleSidebar.mockClear()
  })

  it("opens the shared search dialog from the search button", () => {
    renderChrome()
    fireEvent.click(screen.getByRole("button", { name: "Search" }))
    expect(spies.setSearchOpen).toHaveBeenCalledWith(true)
  })

  it("advertises the search shortcut on the button's tooltip", () => {
    renderChrome()
    // isMac=false → "mod" formats as "Ctrl". The sidebar row this replaced
    // carried the hint as a visible badge; here it lives in the title.
    expect(screen.getByRole("button", { name: "Search" }).title).toBe(
      "Search (Ctrl+K)"
    )
  })

  it("no longer carries the remote-workspace picker", () => {
    renderChrome()
    // It moved to the sidebar list's context menu + the status bar's quick
    // actions; this always-visible slot went to the far more frequent search.
    expect(
      screen.queryByRole("button", { name: "Open remote workspace" })
    ).toBeNull()
    // Only the two intended controls remain.
    expect(screen.getAllByRole("button")).toHaveLength(2)
  })

  it("keeps the sidebar toggle", () => {
    renderChrome()
    fireEvent.click(screen.getByRole("button", { name: /Hide Sidebar/ }))
    expect(spies.toggleSidebar).toHaveBeenCalled()
  })

  it("ends where its buttons end, leaving the space after search uncovered", () => {
    const { container } = renderChrome()
    const overlay = container.firstElementChild as HTMLElement
    // Lead + pl-2 + two 24px buttons 2px apart, no trailing
    // filler: the open sidebar's bell sits right after search and must not
    // end up underneath this box.
    expect(overlay.style.width).toBe("66px")
    expect(
      overlay.lastElementChild?.contains(
        screen.getByRole("button", { name: "Search" })
      )
    ).toBe(true)
  })
})

// U1：侧栏收着时收件箱整个看不到，「显示侧边栏」按钮上出一个蓝点表示有未读。
// 探测和轮询也从这里起：这个按钮一直挂着，不随侧栏收起卸掉。
describe("LeftEdgeChrome inbox dot (U1)", () => {
  const UNREAD: CoworkTeamSummary = {
    sharedNew: 1,
    commentUnread: { total: 2, sessions: [] },
    groupNotices: [],
  }
  const NOTHING: CoworkTeamSummary = {
    sharedNew: 0,
    commentUnread: { total: 0, sessions: [] },
    groupNotices: [],
  }

  beforeEach(() => {
    useCoworkTeamStore.getState().reset()
    teamApi.polling.mockClear()
  })
  afterEach(() => {
    sidebar.isOpen = true
    useCoworkTeamStore.getState().reset()
  })

  function signIn(summary: CoworkTeamSummary, enabled = true) {
    act(() => {
      useCoworkTeamStore.getState().setStatus(
        {
          applicable: true,
          enabled,
          me: { name: "member-a", label: "甲" },
          leaderOf: [],
          portalUrl: null,
          admin: false,
          capabilities: ["ai_accounts", "project_invites"],
        },
        enabled ? null : { reason: "disabled" }
      )
      useCoworkTeamStore.getState().setSummary(summary)
    })
  }

  const dot = () => document.querySelector("[data-sidebar-inbox-dot]")

  it("starts the team probe and polling, sidebar open or not", () => {
    sidebar.isOpen = false
    renderChrome()
    expect(teamApi.polling).toHaveBeenCalled()
    expect(teamApi.polling).not.toHaveBeenCalledWith(false)
  })

  it("puts a blue dot on Show Sidebar while collapsed with unread mail", () => {
    sidebar.isOpen = false
    signIn(UNREAD)
    renderChrome()
    // 和平时的「Show Sidebar」同一种大小写，只多一句未读数。
    const toggle = screen.getByRole("button", {
      name: "Show Sidebar (3 unread in inbox) (Ctrl+B)",
    })
    expect(dot()).not.toBeNull()
    expect(toggle.contains(dot())).toBe(true)
    // 蓝点只是个样子，读屏不念它：未读数已经在按钮的说明里。
    expect(dot()?.getAttribute("aria-hidden")).toBe("true")
    // 蓝点不是按钮：左上角还是那两个。
    expect(screen.getAllByRole("button")).toHaveLength(2)
  })

  it.each([
    ["zh-CN", zhCNMessages, "显示侧边栏（收件箱 3 条未读）（Ctrl+B）"],
    ["zh-TW", zhTWMessages, "顯示側邊欄（收件匣 3 則未讀）（Ctrl+B）"],
  ] as const)(
    "says the unread count on the toggle in %s",
    (locale, messages, name) => {
      sidebar.isOpen = false
      signIn(UNREAD)
      renderChrome(locale, messages)
      expect(screen.getByRole("button", { name }).contains(dot())).toBe(true)
    }
  )

  it("follows the summary: the dot goes once everything is read", () => {
    sidebar.isOpen = false
    signIn(UNREAD)
    renderChrome()
    expect(dot()).not.toBeNull()
    act(() => useCoworkTeamStore.getState().setSummary(NOTHING))
    expect(dot()).toBeNull()
    expect(
      screen.getByRole("button", { name: "Show Sidebar (Ctrl+B)" })
    ).toBeTruthy()
  })

  it("counts only invites when the inbox takes invites only", () => {
    sidebar.isOpen = false
    signIn(
      {
        ...UNREAD,
        projectInvites: [
          {
            project: "web-app",
            owner: "member-b",
            ownerLabel: "乙",
            by: "member-b",
            byLabel: "乙",
            at: "2026-12-15T08:00:00Z",
          },
        ],
      },
      false
    )
    renderChrome()
    expect(dot()).not.toBeNull()
    expect(
      screen.getByRole("button", {
        name: "Show Sidebar (1 unread in inbox) (Ctrl+B)",
      })
    ).toBeTruthy()
  })

  it("draws no dot while the sidebar is open: the inbox row is right there", () => {
    signIn(UNREAD)
    renderChrome()
    expect(dot()).toBeNull()
    expect(
      screen.getByRole("button", { name: "Hide Sidebar (Ctrl+B)" })
    ).toBeTruthy()
  })

  it("draws no dot with nothing unread, or without an inbox", () => {
    sidebar.isOpen = false
    signIn(NOTHING)
    const { unmount } = renderChrome()
    expect(dot()).toBeNull()
    unmount()
    // 个人模式：没有收件箱，什么都不画。
    act(() => {
      useCoworkTeamStore.getState().setStatus(
        {
          applicable: false,
          enabled: false,
          me: { name: "member-a", label: "甲" },
          leaderOf: [],
          portalUrl: null,
          admin: false,
        },
        { reason: "not_applicable" }
      )
    })
    renderChrome()
    expect(dot()).toBeNull()
    expect(
      screen.getByRole("button", { name: "Show Sidebar (Ctrl+B)" })
    ).toBeTruthy()
  })
})
