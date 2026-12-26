import { act, cleanup, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import zhCNMessages from "@/i18n/messages/zh-CN.json"
import zhTWMessages from "@/i18n/messages/zh-TW.json"
import { resetCoworkTeamForTests, TEAM_SUMMARY_MS } from "@/lib/cowork/team"

// CoTeam（U1）：收件箱的探测和轮询是真的，只把命令层换成假的，数它发了几次。
const transport = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: transport.call }),
}))
vi.mock("@/lib/api", () => ({ openSettingsWindow: vi.fn(async () => {}) }))
vi.mock("@/lib/platform", () => ({ isDesktop: () => false }))
vi.mock("@/lib/composer-typeahead", () => ({ armComposerTypeahead: vi.fn() }))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: null }),
}))
vi.mock("@/hooks/use-is-active-chat-mode", () => ({
  useIsActiveChatMode: () => false,
}))
vi.mock("@/hooks/use-platform", () => ({
  usePlatform: () => ({ isMac: false, isWindows: false, isLinux: false }),
}))
vi.mock("@/components/files/file-panel-toggle", () => ({
  FilePanelToggle: () => null,
}))
vi.mock("@/contexts/search-dialog-context", () => ({
  useSearchDialog: () => ({ setOpen: vi.fn() }),
}))
// 手机上侧栏是抽屉：isOpen 为假就是抽屉关着，侧栏整个卸掉。
const drawer = vi.hoisted(() => ({ isOpen: false }))
vi.mock("@/contexts/sidebar-context", () => ({
  useSidebarContext: () => ({ isOpen: drawer.isOpen, toggle: vi.fn() }),
}))
vi.mock("@/contexts/aux-panel-context", () => ({
  useAuxPanelContext: () => ({ isOpen: false, toggle: vi.fn() }),
}))
vi.mock("@/contexts/terminal-context", () => ({
  useTerminalContext: () => ({ isOpen: false, toggle: vi.fn() }),
}))
vi.mock("@/contexts/tab-context", () => ({
  useTabActions: () => ({
    openNewConversationTab: vi.fn(),
    openChatModeTab: vi.fn(),
  }),
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({
    isConversations: true,
    openConversations: vi.fn(),
  }),
}))
vi.mock("@/components/workbench/workbench-content", () => ({
  WorkbenchRouteChromeActions: () => null,
}))
vi.mock("./window-controls", () => ({ WindowControls: () => null }))
// #2161：网页和服务器之间断了没有；离线标记本身另有测试。
const net = vi.hoisted(() => ({ offline: false }))
vi.mock("@/hooks/use-web-offline", () => ({
  useWebOffline: () => net.offline,
}))
vi.mock("@/components/connection/web-offline-badge", () => ({
  WebOfflineBadge: ({ compact }: { compact?: boolean }) =>
    net.offline ? (
      <span data-testid="offline-badge" data-compact={compact ? "" : undefined}>
        Offline
      </span>
    ) : null,
}))

import { FolderTitleBar } from "./folder-title-bar"

// 先卸载再清轮询：反过来的话，卸载时的退订会把轮询的计数减成负的，下一条
// 测试就起不来轮询。
afterEach(() => {
  cleanup()
  resetCoworkTeamForTests()
})

describe("FolderTitleBar", () => {
  it("竖屏时自己让出左右安全区（根容器竖屏不再整列让出）", () => {
    const { container } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <FolderTitleBar />
      </NextIntlClientProvider>
    )
    const classes = (
      container.firstElementChild as HTMLElement
    ).className.split(/\s+/)
    expect(classes).toContain("portrait:pl-[env(safe-area-inset-left)]")
    expect(classes).toContain("portrait:pr-[env(safe-area-inset-right)]")
  })

  // #2161：手机上标题栏里放一个紧凑的离线标记（在左边那组按钮里，不压标题），
  // 离线时「新建会话」置灰并说明原因。
  describe("offline (#2161)", () => {
    afterEach(() => {
      net.offline = false
    })

    function renderBar() {
      return render(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <FolderTitleBar />
        </NextIntlClientProvider>
      )
    }

    it("puts a compact offline badge in the left button cluster", () => {
      net.offline = true
      renderBar()
      const badge = screen.getByTestId("offline-badge")
      expect(badge.hasAttribute("data-compact")).toBe(true)
      expect(badge.closest("[data-chrome-cluster]")).not.toBeNull()
    })

    it("greys out New conversation while offline, saying why", () => {
      net.offline = true
      renderBar()
      const btn = screen.getByRole("button", {
        name: enMessages.Folder.conversationCard.newConversation,
      }) as HTMLButtonElement
      expect(btn.disabled).toBe(true)
      expect(btn.title).toBe(enMessages.WebConnection.offlineUnavailable)
    })

    it("keeps New conversation enabled and shows no badge while online", () => {
      renderBar()
      expect(screen.queryByTestId("offline-badge")).toBeNull()
      const btn = screen.getByRole("button", {
        name: enMessages.Folder.conversationCard.newConversation,
      }) as HTMLButtonElement
      expect(btn.disabled).toBe(false)
    })
  })

  // U1：手机上抽屉关着时侧栏整个卸掉，收件箱的轮询原来挂在侧栏上，也就停了，
  // 菜单按钮上的蓝点不会准。现在探测和轮询挂在这条一直在的标题栏上。
  describe("inbox dot and polling (U1)", () => {
    const STATUS = {
      applicable: true,
      enabled: true,
      me: { name: "member-a", label: "甲" },
      leaderOf: [],
      portalUrl: null,
    }
    const UNREAD = {
      sharedNew: 1,
      commentUnread: { total: 2, sessions: [] },
      groupNotices: [],
    }

    beforeEach(() => {
      vi.useFakeTimers()
      transport.call
        .mockReset()
        .mockImplementation(async (_command: string, args: { op: string }) => {
          if (args.op === "status") return STATUS
          if (args.op === "summary") return UNREAD
          throw { error: { code: "invalid", message: args.op } }
        })
    })
    afterEach(() => {
      transport.call.mockReset()
      drawer.isOpen = false
      vi.useRealTimers()
    })

    const asked = (op: string) =>
      transport.call.mock.calls.filter(
        ([, args]) => (args as { op: string }).op === op
      ).length
    const dot = () => document.querySelector("[data-sidebar-inbox-dot]")

    function renderBar(
      locale: "en" | "zh-CN" | "zh-TW" = "en",
      messages: typeof enMessages | typeof zhCNMessages = enMessages
    ) {
      return render(
        <NextIntlClientProvider locale={locale} messages={messages}>
          <FolderTitleBar />
        </NextIntlClientProvider>
      )
    }

    it("probes and fetches the summary with the drawer closed, then dots the menu button", async () => {
      renderBar()
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(asked("status")).toBe(1)
      expect(asked("summary")).toBe(1)
      const menu = screen.getByRole("button", {
        name: "Show Sidebar (3 unread in inbox)",
      })
      expect(menu.contains(dot())).toBe(true)
      // 读屏不念蓝点：未读数已经在按钮的说明里。
      expect(dot()?.getAttribute("aria-hidden")).toBe("true")
    })

    it.each([
      ["zh-CN", zhCNMessages, "显示侧边栏（收件箱 3 条未读）"],
      ["zh-TW", zhTWMessages, "顯示側邊欄（收件匣 3 則未讀）"],
    ] as const)(
      "says the unread count on the menu button in %s",
      async (locale, messages, name) => {
        renderBar(locale, messages)
        await act(() => vi.advanceTimersByTimeAsync(0))
        const menu = screen.getByRole("button", { name })
        expect(menu.title).toBe(name)
        expect(menu.contains(dot())).toBe(true)
      }
    )

    it("keeps one poller: opening and closing the drawer neither restarts nor doubles it", async () => {
      const { rerender } = renderBar()
      await act(() => vi.advanceTimersByTimeAsync(0))
      for (const open of [true, false, true, false]) {
        drawer.isOpen = open
        rerender(
          <NextIntlClientProvider locale="en" messages={enMessages}>
            <FolderTitleBar />
          </NextIntlClientProvider>
        )
        await act(() => vi.advanceTimersByTimeAsync(TEAM_SUMMARY_MS))
      }
      expect(asked("status")).toBe(1)
      expect(asked("summary")).toBe(1 + 4)
    })

    it("更新日志有没看过的：设置图标上一个点，抽屉开着时不画", async () => {
      transport.call.mockImplementation(async () => ({
        ...STATUS,
        ...UNREAD,
        changelog: { batch: 3, unseen: 2 },
      }))
      const view = renderBar("zh-CN", zhCNMessages)
      await act(() => vi.advanceTimersByTimeAsync(0))
      const mark = () => document.querySelector("[data-changelog-dot]")
      const settings = screen.getByRole("button", {
        name: "打开设置 · 更新了 2 处",
      })
      expect(settings.contains(mark())).toBe(true)
      view.unmount()
      drawer.isOpen = true
      renderBar("zh-CN", zhCNMessages)
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(mark()).toBeNull()
    })

    it("draws no dot while the drawer is open", async () => {
      drawer.isOpen = true
      renderBar()
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(asked("summary")).toBe(1)
      expect(dot()).toBeNull()
      expect(screen.getByRole("button", { name: "Hide Sidebar" })).toBeTruthy()
    })

    it("draws no dot and asks for no summary without an inbox (personal mode)", async () => {
      transport.call.mockImplementation(
        async (_command: string, args: { op: string }) => {
          if (args.op === "status") return { ...STATUS, applicable: false }
          throw { error: { code: "invalid", message: args.op } }
        }
      )
      renderBar()
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(asked("status")).toBe(1)
      expect(asked("summary")).toBe(0)
      expect(dot()).toBeNull()
      expect(screen.getByRole("button", { name: "Show Sidebar" })).toBeTruthy()
    })
  })
})
