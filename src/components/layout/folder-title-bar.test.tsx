import { render } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"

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
})
