"use client"

import { useCallback } from "react"
import {
  Menu,
  PanelRight,
  Search,
  Settings,
  SquarePen,
  SquareTerminal,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { openSettingsWindow } from "@/lib/api"
import { isDesktop } from "@/lib/platform"
import { armComposerTypeahead } from "@/lib/composer-typeahead"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useIsActiveChatMode } from "@/hooks/use-is-active-chat-mode"
import { usePlatform } from "@/hooks/use-platform"
import { Button } from "@/components/ui/button"
import { FilePanelToggle } from "@/components/files/file-panel-toggle"
import { useSearchDialog } from "@/contexts/search-dialog-context"
import { useSidebarContext } from "@/contexts/sidebar-context"
import { useAuxPanelContext } from "@/contexts/aux-panel-context"
import { useTerminalContext } from "@/contexts/terminal-context"
import { useTabActions } from "@/contexts/tab-context"
import { useWorkbenchRoute } from "@/contexts/workbench-route-context"
import { WorkbenchRouteChromeActions } from "@/components/workbench/workbench-content"
import { MAC_TRAFFIC_LIGHT_INSET } from "@/lib/window-chrome"
import { cn } from "@/lib/utils"
import { MOBILE_PORTRAIT_SIDE_SAFE_AREA_CLASS } from "@/lib/mobile-safe-area"
import { WebOfflineBadge } from "@/components/connection/web-offline-badge"
import {
  ChangelogDot,
  useSettingsButtonHint,
} from "@/components/cowork/changelog-hint"
import {
  TeamInboxDot,
  useTeamInboxChromeUnread,
} from "@/components/cowork/team-inbox"
import { useCoworkText } from "@/lib/cowork/i18n"
import { useWebOffline } from "@/hooks/use-web-offline"
import { WindowControls } from "./window-controls"

/**
 * Mobile-only workspace title bar (`h-10`, matching the desktop column strip).
 *
 * On desktop the full-width title bar was removed: its buttons were relocated
 * into fixed corner overlays (`LeftEdgeChrome` / `RightEdgeChrome`) and its
 * global shortcuts + dialogs moved to `WorkspaceChromeController`. This bar is
 * mounted only on the mobile path (`FolderLayoutShell`), where the sidebar / aux
 * / terminal are `Drawer` overlays that need a compact bar to summon them.
 *
 * It mirrors the desktop chrome directly (rather than via `AppTitleBar`): the
 * left holds the sidebar toggle + a new-conversation shortcut; the right holds
 * the same terminal / aux / settings cluster as `RightEdgeChrome` (active
 * `bg-accent`, same disabled predicates). The empty middle is a full-height
 * `data-tauri-drag-region` filler so the window drags by it — plus a macOS
 * traffic-light inset and the Windows/Linux caption buttons (`WindowControls`
 * self-nulls elsewhere), exactly like the desktop edges.
 */
export function FolderTitleBar() {
  const tTitleBar = useTranslations("Folder.folderTitleBar")
  const tCard = useTranslations("Folder.conversationCard")
  const tWebConnection = useTranslations("WebConnection")
  // #2161：离线时新建会话做不了，置灰并说明原因。
  const offline = useWebOffline()
  const { isOpen: sidebarOpen, toggle } = useSidebarContext()
  const { isOpen: auxPanelOpen, toggle: toggleAuxPanel } = useAuxPanelContext()
  const { isOpen: terminalOpen, toggle: toggleTerminal } = useTerminalContext()
  const { setOpen: setSearchOpen } = useSearchDialog()
  const { activeFolder } = useActiveFolder()
  const isChatMode = useIsActiveChatMode()
  const { openNewConversationTab, openChatModeTab } = useTabActions()
  const { isConversations, openConversations } = useWorkbenchRoute()
  const { isMac } = usePlatform()
  const showMacInset = isMac && isDesktop()
  // Cowork（U1）：抽屉关着时收件箱看不到，有未读就在菜单按钮上出蓝点。团队功能
  // 的探测和轮询也从这里起：抽屉一关侧栏就卸掉，这条标题栏一直在。
  const ct = useCoworkText()
  const inboxUnread = useTeamInboxChromeUnread()
  const inboxDot = !sidebarOpen && inboxUnread > 0
  const sidebarToggleLabel = inboxDot
    ? ct("sidebarInboxUnread", { count: String(inboxUnread) })
    : tTitleBar(sidebarOpen ? "hideSidebar" : "showSidebar")
  const settingsHint = useSettingsButtonHint(
    tTitleBar("openSettings"),
    sidebarOpen
  )

  const handleOpenSettings = useCallback(() => {
    openSettingsWindow().catch((err) => {
      console.error("[FolderTitleBar] failed to open settings:", err)
    })
  }, [])

  // Mirror the sidebar's "New chat": return to the conversation workspace, then
  // start a new conversation in the active folder — or folderless chat mode when
  // there's none, so this entry point is never a dead end.
  const handleNewConversation = useCallback(() => {
    openConversations()
    // #1302：新输入框晚几帧才拿到焦点，这期间打的字先接住。
    if (!activeFolder) {
      armComposerTypeahead(openChatModeTab()?.tabId)
      return
    }
    armComposerTypeahead(
      openNewConversationTab(activeFolder.id, activeFolder.path)?.tabId
    )
  }, [activeFolder, openChatModeTab, openNewConversationTab, openConversations])

  return (
    // 竖屏时自己让出左右安全区（摄像头孔在这一行的高度），见 MOBILE_PORTRAIT_SIDE_SAFE_AREA_CLASS。
    // data-*：iOS 应用里由 ios-shell.css 改成浮在会话标题行上的两个胶囊（2026-12-01）。
    <div
      data-mobile-title-bar=""
      data-over-conversation={isConversations ? "" : undefined}
      className={cn(
        "flex h-10 shrink-0 items-stretch border-b border-border ws-chrome-border bg-muted/70 select-none",
        MOBILE_PORTRAIT_SIDE_SAFE_AREA_CLASS
      )}
    >
      {/* macOS traffic-light inset — a window-drag region so the left cluster
          clears the OS-drawn lights. */}
      {showMacInset && (
        <div
          data-tauri-drag-region
          className="h-full shrink-0"
          style={{ width: MAC_TRAFFIC_LIGHT_INSET }}
        />
      )}
      {/* Left cluster: sidebar toggle + search + new conversation. Search sits
          directly after the toggle, mirroring the desktop `LeftEdgeChrome`
          order (toggle → search) so the two bars read the same. */}
      <div
        data-chrome-cluster=""
        className="flex shrink-0 items-center gap-1 pl-2"
      >
        <Button
          variant="ghost"
          size="icon"
          className="relative h-8 w-8 shrink-0"
          onClick={toggle}
          title={sidebarToggleLabel}
          aria-label={sidebarToggleLabel}
        >
          <Menu className="h-4 w-4" />
          {inboxDot && <TeamInboxDot />}
        </Button>
        {/* Mobile's counterpart to the search button in the desktop
            `LeftEdgeChrome`: this bar and the sidebar are the only chrome here,
            the sidebar is a Drawer that covers the workspace, and there is no ⌘K
            on a phone — so without this button search would have no visible
            entry point at all. No shortcut suffix on the tooltip, same reason. */}
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8 shrink-0"
          onClick={() => setSearchOpen(true)}
          data-chrome-action="search"
          title={tTitleBar("search")}
          aria-label={tTitleBar("search")}
        >
          <Search className="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8 shrink-0"
          onClick={handleNewConversation}
          disabled={offline}
          title={
            offline
              ? tWebConnection("offlineUnavailable")
              : tCard("newConversation")
          }
          aria-label={tCard("newConversation")}
        >
          <SquarePen className="h-4 w-4" />
        </Button>
        {/* #2161：断网时的离线标记。放在这组按钮里一起排版（iOS 应用里这组是
            浮在标题行左边的胶囊），只占一个按钮的位置，不压会话标题。 */}
        <WebOfflineBadge compact />
      </div>
      {/* Empty middle is a full-height window-drag region. */}
      <div data-tauri-drag-region className="h-full min-w-0 flex-1" />
      {/* Right cluster: terminal + aux + settings — the same controls the
          desktop RightEdgeChrome shows, now as direct buttons (no ⋯ menu),
          plus the active full-page route's own page-level controls. The way OUT
          of such a route is the breadcrumb at the head of its title (the route
          overlay renders the same WorkbenchRouteStrip the desktop shell does),
          so there is no back arrow here. */}
      <div
        data-chrome-cluster=""
        className="flex shrink-0 items-center gap-1 pr-2"
      >
        {/* Conversations only, exactly as on desktop (see RightEdgeChrome): a
            full-page route overlays the workspace the terminal and aux panel act
            on, so toggling either there does nothing you can see. This bar sits
            ABOVE that overlay, which is why the condition has to be repeated
            here. */}
        {isConversations && (
          <>
            <FilePanelToggle
              className="h-8 w-8 shrink-0"
              iconClassName="h-4 w-4"
            />
            <Button
              variant="ghost"
              size="icon"
              className={cn("h-8 w-8 shrink-0", terminalOpen && "bg-accent")}
              onClick={() => toggleTerminal()}
              disabled={!activeFolder}
              data-chrome-action="terminal"
              title={tTitleBar("toggleTerminal")}
              aria-label={tTitleBar("toggleTerminal")}
            >
              <SquareTerminal className="h-4 w-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className={cn("h-8 w-8 shrink-0", auxPanelOpen && "bg-accent")}
              onClick={toggleAuxPanel}
              disabled={!activeFolder && !isChatMode}
              data-chrome-action="aux"
              title={tTitleBar("toggleAuxPanel")}
              aria-label={tTitleBar("toggleAuxPanel")}
            >
              <PanelRight className="h-4 w-4" />
            </Button>
          </>
        )}
        <WorkbenchRouteChromeActions
          buttonClassName="h-8 w-8 shrink-0"
          iconClassName="h-4 w-4"
        />
        <Button
          variant="ghost"
          size="icon"
          className="relative h-8 w-8 shrink-0"
          onClick={handleOpenSettings}
          title={settingsHint.label}
          aria-label={settingsHint.label}
        >
          <Settings className="h-4 w-4" />
          {settingsHint.dot && <ChangelogDot />}
        </Button>
      </div>
      {/* Windows/Linux caption buttons; self-nulls on macOS / web. */}
      <WindowControls />
    </div>
  )
}
