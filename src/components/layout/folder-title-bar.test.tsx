import { render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"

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
vi.mock("@/contexts/sidebar-context", () => ({
  useSidebarContext: () => ({ isOpen: false, toggle: vi.fn() }),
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
})
