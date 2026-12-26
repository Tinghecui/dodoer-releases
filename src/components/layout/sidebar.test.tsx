import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Ref } from "react"

import { Sidebar } from "./sidebar"
// Type-only (erased at runtime, so it does not defeat the mock below): pins the
// stub's imperative handle to the real component's contract.
import type { SidebarConversationListHandle } from "@/components/conversations/sidebar-conversation-list"
import enMessages from "@/i18n/messages/en.json"
import type { TagFilter } from "@/lib/conversation-tags"
import {
  resetConversationTagsStore,
  useConversationTagsStore,
} from "@/stores/conversation-tags-store"
import {
  resetFolderTabsStore,
  useFolderTabsStore,
} from "@/stores/folder-tabs-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  publishTaskAwaiting,
  useAwaitingUserStore,
  type AwaitingUserKind,
} from "@/stores/awaiting-user-store"
import { useChangelogStore } from "@/stores/cowork-changelog-store"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"
import type { DbConversationSummary, FolderDetail, WorkTask } from "@/lib/types"

// Stable spies + mutable active-folder, referenced from the hoisted mock
// factories below (vi.mock is hoisted above imports).
const spies = vi.hoisted(() => ({
  openUrl: vi.fn<() => Promise<void>>(),
  openNewConversationTab: vi.fn(),
  openChatModeTab: vi.fn(),
  openTab: vi.fn(),
  setRoute: vi.fn(),
  openConversations: vi.fn(),
  // 侧栏的开关：手机上就是收起抽屉。
  toggle: vi.fn(),
  // The list's imperative handle, driven by the header buttons.
  scrollToActive: vi.fn(),
  expandAll: vi.fn(),
  collapseAll: vi.fn(),
  // The tag manager the tag filter's footer leads to.
  openConversationTagsManager: vi.fn(),
  // Latest props the (stubbed) conversation list was rendered with, so tests can
  // assert what the sidebar threads down (e.g. showWorktrees / showCompleted).
  listProps: null as {
    sessionActivity?: boolean
    working?: boolean
    showWorktrees?: boolean
    showCompleted?: boolean
    showRecent?: boolean
    sectionOrder?: readonly string[]
    tagFilter?: TagFilter
  } | null,
}))
const mockState = vi.hoisted(() => ({
  isOpen: true,
  activeFolder: { id: 7, path: "/x" } as { id: number; path: string } | null,
  // The counts the Automations / To-dos rows badge.
  unseenFailures: 0,
  attentionCount: 0,
  // #2161：网页和服务器之间断了没有。
  offline: false,
}))

vi.mock("@/lib/platform", () => ({
  isDesktop: () => false,
  // #2172：「从门户重新连一次」的提示只在远程窗口出现；这里是网页版。
  isRemoteDesktopWindow: () => false,
  openUrl: spies.openUrl,
}))

beforeEach(() => {
  mockState.isOpen = true
  mockState.unseenFailures = 0
  mockState.attentionCount = 0
  spies.openUrl.mockReset().mockResolvedValue(undefined)
})

// The conversation list is irrelevant here — stub it so the test exercises only
// the sidebar's header + fixed nav region. The stub still fulfils the imperative
// handle (React 19 hands `ref` to a function component as a plain prop, which is
// how the real component takes it), so the header buttons that drive the list
// are asserted against real calls instead of clicking into a null ref.
vi.mock("@/components/conversations/sidebar-conversation-list", async () => {
  const { useImperativeHandle } = await import("react")
  return {
    SidebarConversationList: ({
      ref,
      ...props
    }: {
      ref?: Ref<SidebarConversationListHandle>
      showWorktrees?: boolean
      showCompleted?: boolean
      showRecent?: boolean
      sectionOrder?: readonly string[]
      tagFilter?: TagFilter
    }) => {
      spies.listProps = props
      useImperativeHandle(ref, () => ({
        scrollToActive: spies.scrollToActive,
        expandAll: spies.expandAll,
        collapseAll: spies.collapseAll,
      }))
      return null
    },
  }
})
// Polls the backend and subscribes to its pushes; this file is about the
// sidebar's own controls, and its `@/lib/platform` mock has no transport.
vi.mock("@/components/conversations/pr-status-poller", () => ({
  PrStatusPoller: () => null,
}))
// CoTeam：轮询换成假的（这里的 `@/lib/platform` 没有 transport），团队功能
// 可不可用由测试直接写 store；`shared` 也是假的。
const teamApi = vi.hoisted(() => ({
  polling: vi.fn(),
  teamShared: vi.fn(),
  teamView: vi.fn(),
  teamCommentsSeen: vi.fn(),
}))
vi.mock("@/lib/cowork/team", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/cowork/team")>()
  return {
    ...actual,
    useCoworkTeamPolling: teamApi.polling,
    teamShared: teamApi.teamShared,
    teamView: teamApi.teamView,
    teamCommentsSeen: teamApi.teamCommentsSeen,
  }
})
vi.mock("@/components/conversations/conversation-tags-manager", () => ({
  openConversationTagsManager: spies.openConversationTagsManager,
}))
vi.mock("@/contexts/sidebar-context", () => ({
  useSidebarContext: () => ({
    isOpen: mockState.isOpen,
    toggle: spies.toggle,
  }),
}))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: mockState.activeFolder }),
}))
vi.mock("@/contexts/tab-context", () => ({
  useTabActions: () => ({
    openNewConversationTab: spies.openNewConversationTab,
    openChatModeTab: spies.openChatModeTab,
    openTab: spies.openTab,
  }),
}))
vi.mock("@/contexts/automations-view-context", () => ({
  useAutomationsView: () => ({
    automations: [],
    unseenFailures: mockState.unseenFailures,
    refetch: async () => {},
  }),
}))
vi.mock("@/contexts/tasks-view-context", () => ({
  useTasksView: () => ({
    tasks: [],
    attentionCount: mockState.attentionCount,
    refetch: async () => {},
  }),
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({
    routeId: "conversations",
    isConversations: true,
    setRoute: spies.setRoute,
    openConversations: spies.openConversations,
  }),
}))
vi.mock("@/hooks/use-is-mac", () => ({ useIsMac: () => false }))
vi.mock("@/hooks/use-shortcut-settings", () => ({
  useShortcutSettings: () => ({
    shortcuts: { toggle_search: "mod+k", new_conversation: "mod+t" },
  }),
}))
const mobileState = vi.hoisted(() => ({ isMobile: false }))
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mobileState.isMobile,
}))
vi.mock("@/hooks/use-web-offline", () => ({
  useWebOffline: () => mockState.offline,
}))
// 离线标记本身另有测试（web-offline-badge.test.tsx）；这里只看它放在哪。
vi.mock("@/components/connection/web-offline-badge", () => ({
  WebOfflineBadge: () =>
    mockState.offline ? <div data-testid="offline-badge">Offline</div> : null,
}))
vi.mock("@/hooks/use-appearance", () => ({
  useZoomLevel: () => ({ zoomLevel: 100, setZoomLevel: () => {} }),
}))

function renderSidebar() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <Sidebar />
    </NextIntlClientProvider>
  )
}

/**
 * Walk into one of the view-options menu's two visibility inventories, which
 * live behind submenus. Clicking a sub-trigger opens it synchronously; opening
 * it by HOVER runs on a 100ms Radix timer and is asserted separately below.
 *
 * This — and every click on a row inside the submenu — deliberately uses the
 * module-level `userEvent` instead of a `setup()` instance, matching the
 * quick-actions submenu tests. A shared instance remembers where the pointer
 * was, so the next click drags it off the sub-trigger first; Radix answers a
 * trigger-leave with its grace-area check, which needs real element geometry,
 * and jsdom reports every rect as 0×0. The check fails, the root menu takes
 * focus back, and the submenu closes out from under the click. A fresh
 * instance has no previous position, so nothing ever leaves the trigger.
 */
async function openViewOptionsGroup(
  group: "Filter by tags" | "Conversation list" | "Navigation items"
) {
  await userEvent.click(screen.getByRole("button", { name: "View options" }))
  await userEvent.click(screen.getByRole("menuitem", { name: group }))
}

describe("Sidebar — fixed nav region", () => {
  beforeEach(() => {
    spies.openNewConversationTab.mockClear()
    spies.openChatModeTab.mockClear()
    spies.setRoute.mockClear()
    spies.openConversations.mockClear()
    mockState.activeFolder = { id: 7, path: "/x" }
  })

  // 更新日志的提示在列表下面、状态栏上面；没有时一点都不占
  it("shows what's new at the foot of the pane, only when there is something", () => {
    const hint = () => document.querySelector("[data-changelog-hint]")
    const view = renderSidebar()
    expect(hint()).toBeNull()
    act(() => useChangelogStore.setState({ hint: { batch: 3, unseen: 2 } }))
    expect(hint()).toHaveTextContent("What's new: 2")
    const list = document.querySelector("[data-sidebar-list-slot]")
    expect(list?.compareDocumentPosition(hint()!)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    )
    act(() => useChangelogStore.getState().reset())
    expect(hint()).toBeNull()
    view.unmount()
  })

  // Cowork: the bell is gone. What it switched — the list by time instead of
  // by folder — is a choice in the View options menu, under the same storage
  // key, so whoever had the bell pressed keeps the list by time.
  const SESSION_ACTIVITY_KEY = "workspace:sidebar-session-activity"

  it("has no bell, and switches the list by folder / by time from View options", async () => {
    localStorage.clear()
    const user = userEvent.setup()
    const { container } = renderSidebar()
    expect(container.querySelector("[data-sidebar-bell]")).toBeNull()
    expect(spies.listProps?.sessionActivity).toBe(false)

    await user.click(screen.getByRole("button", { name: "View options" }))
    const byFolder = () =>
      screen.getByRole("menuitemradio", { name: "By folder" })
    const byTime = () => screen.getByRole("menuitemradio", { name: "By time" })
    expect(byFolder()).toHaveAttribute("aria-checked", "true")
    expect(byTime()).toHaveAttribute("aria-checked", "false")

    await user.click(byTime())
    expect(spies.listProps?.sessionActivity).toBe(true)
    expect(localStorage.getItem(SESSION_ACTIVITY_KEY)).toBe("true")
    // The menu stays open, like its other choices.
    expect(byTime()).toHaveAttribute("aria-checked", "true")

    await user.click(byFolder())
    expect(spies.listProps?.sessionActivity).toBe(false)
    expect(localStorage.getItem(SESSION_ACTIVITY_KEY)).toBe("false")
    await user.keyboard("{Escape}")
    localStorage.clear()
  })

  it("keeps the list by time for someone who had the bell pressed (#1879)", async () => {
    localStorage.clear()
    localStorage.setItem(SESSION_ACTIVITY_KEY, "true")
    const user = userEvent.setup()
    // 手机上关掉抽屉再打开 = 卸载再挂载：每次都读回来。
    const first = renderSidebar()
    expect(spies.listProps?.sessionActivity).toBe(true)
    first.unmount()
    renderSidebar()
    expect(spies.listProps?.sessionActivity).toBe(true)
    await user.click(screen.getByRole("button", { name: "View options" }))
    expect(
      screen.getByRole("menuitemradio", { name: "By time" })
    ).toHaveAttribute("aria-checked", "true")
    await user.keyboard("{Escape}")
    localStorage.clear()
  })

  // The Working scope is always by folder: a choice that does nothing there
  // is not offered there.
  it("does not offer by folder / by time in the Working scope", async () => {
    localStorage.clear()
    const user = userEvent.setup()
    renderSidebar()
    fireEvent.click(document.querySelector('[data-team-scope="working"]')!)
    await user.click(screen.getByRole("button", { name: "View options" }))
    // Control: the menu is open.
    expect(screen.getAllByRole("menuitemradio").length).toBeGreaterThan(0)
    expect(screen.queryByRole("menuitemradio", { name: "By time" })).toBeNull()
    expect(
      screen.queryByRole("menuitemradio", { name: "By folder" })
    ).toBeNull()
    expect(screen.queryByText("List")).toBeNull()
    await user.keyboard("{Escape}")

    fireEvent.click(document.querySelector('[data-team-scope="mine"]')!)
    await user.click(screen.getByRole("button", { name: "View options" }))
    expect(screen.getByRole("menuitemradio", { name: "By time" })).toBeTruthy()
    await user.keyboard("{Escape}")
    localStorage.clear()
  })

  it("starts by folder when nothing is stored (#1879)", () => {
    localStorage.clear()
    renderSidebar()
    expect(spies.listProps?.sessionActivity).toBe(false)
  })

  // What the bell's yellow count said, the Working tab says now: how many
  // sessions wait on the user. Same sources, same rows.
  const awaitingOnTab = () =>
    document
      .querySelector('[data-team-scope="working"] [data-team-scope-count]')
      ?.getAttribute("data-awaiting-count") ?? null

  it("counts the sessions waiting on the user, a sub-agent under its parent", () => {
    const row = (c: Partial<DbConversationSummary>) =>
      ({
        id: 0,
        folder_id: 10,
        title: "session",
        title_locked: false,
        agent_type: "claude_code",
        status: "in_progress",
        kind: "regular",
        model: null,
        git_branch: null,
        external_id: null,
        message_count: 0,
        child_count: 0,
        created_at: "2026-01-01",
        pinned_at: null,
        updated_at: "2026-01-02",
        ...c,
      }) as DbConversationSummary
    useAppWorkspaceStore.setState({
      conversations: [
        row({ id: 1, external_id: "a" }),
        row({ id: 2, external_id: "b" }),
        // The sub-agent that asks: its parent (id 1) already stands for it.
        row({ id: 3, external_id: "a-child", parent_id: 1 }),
        // A closed folder has no row to answer from.
        row({ id: 4, external_id: "c", folder_id: 50 }),
      ],
      folders: [{ id: 10 }] as FolderDetail[],
    })
    const { unmount } = renderSidebar()
    expect(awaitingOnTab()).toBeNull()
    act(() => {
      useAwaitingUserStore.setState({
        bySession: new Map<string, AwaitingUserKind>([
          ["a", "question"],
          ["a-child", "question"],
          ["c", "permission"],
        ]),
      })
    })
    expect(awaitingOnTab()).toBe("1")
    act(() => {
      useAwaitingUserStore.setState({ bySession: new Map() })
    })
    expect(awaitingOnTab()).toBeNull()
    unmount()
    useAppWorkspaceStore.setState({ conversations: [], folders: [] })
  })

  it("counts a completed session waiting on the user, the row the list keeps", () => {
    // dodoer #315: marking a session completed hides it from the list, but not
    // while it waits on the user — the list keeps that row (see
    // sidebar-conversation-list.test.tsx, "completed but waiting on the
    // user"), so the bell's yellow count can include it and still point at a
    // row the user can find. Both sources count: a live connection and the
    // task engine's headless session (#167).
    const row = (c: Partial<DbConversationSummary>) =>
      ({
        id: 0,
        folder_id: 10,
        title: "session",
        title_locked: false,
        agent_type: "claude_code",
        status: "completed",
        kind: "regular",
        model: null,
        git_branch: null,
        external_id: null,
        message_count: 0,
        child_count: 0,
        created_at: "2026-01-01",
        pinned_at: null,
        updated_at: "2026-01-02",
        ...c,
      }) as DbConversationSummary
    useAppWorkspaceStore.setState({
      conversations: [
        row({ id: 1, external_id: "folder-wait" }),
        row({ id: 2, external_id: "chat-wait", kind: "chat", folder_id: 99 }),
        row({ id: 3, external_id: "idle" }),
        row({ id: 4, external_id: "task-wait" }),
      ],
      folders: [{ id: 10 }] as FolderDetail[],
    })
    act(() => {
      useAwaitingUserStore.setState({
        bySession: new Map<string, AwaitingUserKind>([
          ["folder-wait", "permission"],
          ["chat-wait", "permission"],
        ]),
        byTaskConversation: new Set([4]),
      })
    })
    const { unmount } = renderSidebar()
    expect(awaitingOnTab()).toBe("3")
    // The list is told to hide completed rows; it still keeps these three.
    expect(spies.listProps?.showCompleted).toBe(false)
    act(() => {
      useAwaitingUserStore.setState({
        bySession: new Map(),
        byTaskConversation: new Set(),
      })
    })
    expect(awaitingOnTab()).toBeNull()
    unmount()
    useAppWorkspaceStore.setState({ conversations: [], folders: [] })
  })

  it("counts a headless merge waiting on approval once, whatever says so", () => {
    // #167: the task engine's merge session has no connection here until it
    // is opened; the task list marks it by conversation id instead.
    const row = (c: Partial<DbConversationSummary>) =>
      ({
        id: 0,
        folder_id: 10,
        title: "session",
        title_locked: false,
        agent_type: "claude_code",
        status: "in_progress",
        kind: "regular",
        model: null,
        git_branch: null,
        external_id: null,
        message_count: 0,
        child_count: 0,
        created_at: "2026-01-01",
        pinned_at: null,
        updated_at: "2026-01-02",
        ...c,
      }) as DbConversationSummary
    useAppWorkspaceStore.setState({
      conversations: [
        row({ id: 1, external_id: "merge" }),
        row({ id: 2, external_id: "other" }),
        // A closed folder has no row to answer from.
        row({ id: 4, external_id: "c", folder_id: 50 }),
      ],
      folders: [{ id: 10 }] as FolderDetail[],
    })
    const { unmount } = renderSidebar()
    act(() => {
      useAwaitingUserStore.setState({ byTaskConversation: new Set([1, 4]) })
    })
    expect(awaitingOnTab()).toBe("1")
    // Opened: its connection reports the same wait — still one session.
    act(() => {
      useAwaitingUserStore.setState({
        bySession: new Map<string, AwaitingUserKind>([["merge", "permission"]]),
      })
    })
    expect(awaitingOnTab()).toBe("1")
    act(() => {
      useAwaitingUserStore.setState({
        bySession: new Map(),
        byTaskConversation: new Set(),
      })
    })
    expect(awaitingOnTab()).toBeNull()
    unmount()
    useAppWorkspaceStore.setState({ conversations: [], folders: [] })
  })

  it("counts a task run waiting on approval once, merges and live connections alike", () => {
    // #167 (cont.): a plain task run the engine parked at awaiting_input marks
    // its row the way a headless merge does — one per session row, however
    // many sources say it waits.
    const row = (c: Partial<DbConversationSummary>) =>
      ({
        id: 0,
        folder_id: 10,
        title: "session",
        title_locked: false,
        agent_type: "claude_code",
        status: "in_progress",
        kind: "regular",
        model: null,
        git_branch: null,
        external_id: null,
        message_count: 0,
        child_count: 0,
        created_at: "2026-01-01",
        pinned_at: null,
        updated_at: "2026-01-02",
        ...c,
      }) as DbConversationSummary
    const task = (
      id: number,
      status: WorkTask["status"],
      over: Partial<WorkTask> = {}
    ) =>
      ({
        id,
        status,
        conversation_id: id,
        merge_awaiting_input: false,
        ...over,
      }) as WorkTask
    useAppWorkspaceStore.setState({
      conversations: [
        row({ id: 1, external_id: "run" }),
        row({ id: 2, external_id: "merge" }),
        row({ id: 3, external_id: "busy" }),
      ],
      folders: [{ id: 10 }] as FolderDetail[],
    })
    const { unmount } = renderSidebar()
    const count = awaitingOnTab
    act(() => {
      publishTaskAwaiting([
        task(1, "awaiting_input"),
        task(2, "merging", { merge_awaiting_input: true }),
        task(3, "running"),
      ])
    })
    expect(count()).toBe("2")
    // Both get opened: their connections report the same waits — still two.
    act(() => {
      useAwaitingUserStore.setState({
        bySession: new Map<string, AwaitingUserKind>([
          ["run", "question"],
          ["merge", "permission"],
        ]),
      })
    })
    expect(count()).toBe("2")
    // The run's question is answered; the connection says so before the task
    // list catches up — the row is still one wait until it does.
    act(() => {
      useAwaitingUserStore.setState({
        bySession: new Map<string, AwaitingUserKind>([["merge", "permission"]]),
      })
    })
    expect(count()).toBe("2")
    act(() => {
      publishTaskAwaiting([
        task(1, "running"),
        task(2, "merging", { merge_awaiting_input: true }),
        task(3, "running"),
      ])
    })
    expect(count()).toBe("1")
    act(() => {
      publishTaskAwaiting([])
      useAwaitingUserStore.setState({ bySession: new Map() })
    })
    expect(count()).toBeNull()
    unmount()
    useAppWorkspaceStore.setState({ conversations: [], folders: [] })
  })

  it("is a card lifted on a bottom shadow, with no frame", () => {
    const { container } = renderSidebar()
    const pane = container.querySelector("aside")!
    expect(pane.className).toContain("lg-card")
    expect(pane.className).toContain("lg-raised")
    expect(pane.className).not.toContain("ring-[3px]")
  })

  // Cowork: the workspace's two <aside> landmarks (this and the aux panel)
  // carry names, so assistive tech — and role lookups — can tell them apart.
  it("names its landmark", () => {
    renderSidebar()
    expect(
      screen.getByRole("complementary", { name: "Conversations" })
    ).toBeInTheDocument()
  })

  it("has no Active loops row and no conversation-list fold", () => {
    renderSidebar()
    expect(screen.queryByRole("button", { name: "Active loops" })).toBeNull()
    expect(document.querySelector('[data-sidebar-nav="loops"]')).toBeNull()
    expect(document.querySelector("[data-sidebar-fold-toggle]")).toBeNull()
    expect(spies.listProps).not.toBeNull()
  })

  it("leads its header with the window chrome's reserve, then the list tools", () => {
    const { container } = renderSidebar()
    const tools = container.querySelector<HTMLElement>(
      "[data-sidebar-header-controls]"
    )!
    // The reserve ends where the overlay's buttons end (66px in the browser),
    // less the 8px the glass pane sits in from the window; with the bell gone
    // the tools follow it directly.
    expect((tools.previousElementSibling as HTMLElement).style.width).toBe(
      "58px"
    )
    expect(
      within(tools)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label"))
    ).toEqual([
      "Locate Active Conversation",
      "Collapse All Groups",
      "View options",
    ])
  })

  it("Automations navigates to the automations route", () => {
    const { getByText } = renderSidebar()
    fireEvent.click(getByText("Automations"))
    expect(spies.setRoute).toHaveBeenCalledWith("automations")
  })

  it("Apps navigates to the apps route", () => {
    const { getByText } = renderSidebar()
    fireEvent.click(getByText("Apps"))
    expect(spies.setRoute).toHaveBeenCalledWith("apps")
  })

  // #1730 第 5 行：「调度员」在「应用」下面，点了进调度员页面。#2067 起中间
  // 隔着「头脑风暴」。
  it("Dispatcher sits under Brainstorm and opens the dispatcher route", () => {
    renderSidebar()
    const brainstorm = screen.getByRole("button", { name: "Brainstorm" })
    const dispatcher = screen.getByRole("button", { name: "Dispatcher" })
    expect(brainstorm.nextElementSibling).toBe(dispatcher)
    fireEvent.click(dispatcher)
    expect(spies.setRoute).toHaveBeenCalledWith("dispatcher")
  })

  // #2067 第 3 行：「头脑风暴」在「应用」正下方、「调度员」上面，点了进头脑风暴页面。
  it("Brainstorm sits between Apps and Dispatcher and opens its route", () => {
    renderSidebar()
    const apps = screen.getByRole("button", { name: "Apps" })
    const brainstorm = screen.getByRole("button", { name: "Brainstorm" })
    expect(apps.nextElementSibling).toBe(brainstorm)
    fireEvent.click(brainstorm)
    expect(spies.setRoute).toHaveBeenCalledWith("brainstorm")
  })

  it("New chat returns to the conversation workspace", () => {
    const { getByText } = renderSidebar()
    fireEvent.click(getByText("New chat"))
    expect(spies.openConversations).toHaveBeenCalled()
  })

  it("New chat opens a conversation tab in the active folder", () => {
    const { getByText } = renderSidebar()
    fireEvent.click(getByText("New chat"))
    expect(spies.openNewConversationTab).toHaveBeenCalledWith(7, "/x")
  })

  // #2161：离线时新建会话做不了，置灰并说明原因，不是点了才报错。
  it("greys out New chat while offline, saying why", () => {
    mockState.offline = true
    try {
      const { getByText } = renderSidebar()
      const btn = getByText("New chat").closest("button") as HTMLButtonElement
      expect(btn.disabled).toBe(true)
      expect(btn.title).toBe(enMessages.WebConnection.offlineUnavailable)
      fireEvent.click(btn)
      expect(spies.openNewConversationTab).not.toHaveBeenCalled()
    } finally {
      mockState.offline = false
    }
  })

  it("shows the offline badge in its own row at the top of the sidebar", () => {
    mockState.offline = true
    try {
      const { getByTestId } = renderSidebar()
      const badge = getByTestId("offline-badge")
      // 在「新建会话」那组按钮上面，侧栏自己的一行里。
      const newChat = screen.getByText("New chat")
      expect(
        badge.compareDocumentPosition(newChat) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
    } finally {
      mockState.offline = false
    }
  })

  it("New chat stays enabled while online", () => {
    const { getByText } = renderSidebar()
    const btn = getByText("New chat").closest("button") as HTMLButtonElement
    expect(btn.disabled).toBe(false)
  })

  it("renders the New chat shortcut hint", () => {
    const { getByText } = renderSidebar()
    // isMac=false → "mod" formats as "Ctrl". The badge is opacity-0 until the
    // row is hovered/focused but stays in the DOM, so getByText resolves it.
    expect(getByText("Ctrl+T")).toBeTruthy()
  })

  it("no longer carries a Search row — it moved to the window chrome", () => {
    const { queryByText } = renderSidebar()
    // The sidebar unmounts when collapsed, which left ⌘K as the only path to
    // search; the button now lives in LeftEdgeChrome / FolderTitleBar instead.
    expect(queryByText("Search")).toBeNull()
    expect(queryByText("Ctrl+K")).toBeNull()
  })

  it("falls back to chat mode (never disabled) when no folder is active", () => {
    mockState.activeFolder = null
    const { getByText } = renderSidebar()
    const btn = getByText("New chat").closest("button") as HTMLButtonElement
    // Defense-in-depth: the button stays clickable so a workspace that recovered
    // to no active folder is never a dead end — it opens folderless chat mode.
    expect(btn.disabled).toBe(false)
    fireEvent.click(btn)
    expect(spies.openChatModeTab).toHaveBeenCalled()
    expect(spies.openNewConversationTab).not.toHaveBeenCalled()
  })
})

describe("Sidebar — View options grouping", () => {
  beforeEach(() => {
    localStorage.clear()
    mockState.activeFolder = { id: 7, path: "/x" }
  })

  it("keeps both visibility inventories out of the root menu", async () => {
    const user = userEvent.setup()
    renderSidebar()
    await user.click(screen.getByRole("button", { name: "View options" }))

    // Six checkboxes inline turned the root into a wall; they now sit one hop
    // in, behind their group. Sort by / Section order stay inline — the
    // control on the right is the proof this is about the two inventories and
    // not the menu failing to render.
    expect(
      screen.queryByRole("menuitemcheckbox", { name: "Show worktree branches" })
    ).toBeNull()
    expect(
      screen.queryByRole("menuitemcheckbox", { name: "Automations" })
    ).toBeNull()
    expect(
      screen.getByRole("menuitemradio", { name: "Created time" })
    ).toBeTruthy()

    expect(
      screen.getByRole("menuitem", { name: "Conversation list" })
    ).toBeTruthy()
    expect(
      screen.getByRole("menuitem", { name: "Navigation items" })
    ).toBeTruthy()
    await user.keyboard("{Escape}")
  })

  it("opens a group on hover alone, with no click", async () => {
    const user = userEvent.setup()
    renderSidebar()
    await user.click(screen.getByRole("button", { name: "View options" }))

    // Load-bearing: without this the assertion below would also pass on a menu
    // that never nested the toggles in the first place.
    expect(
      screen.queryByRole("menuitemcheckbox", { name: "Automations" })
    ).toBeNull()

    // Pointing at the row is the whole interaction — Radix opens the submenu on
    // a short pointer-move timer, so this resolves without a second click.
    await user.hover(screen.getByRole("menuitem", { name: "Navigation items" }))

    expect(
      await screen.findByRole("menuitemcheckbox", { name: "Automations" })
    ).toBeTruthy()
    // Escape inside a submenu closes the whole stack, root included.
    await user.keyboard("{Escape}")
  })
})

describe("Sidebar — Tag filter inside View options", () => {
  beforeEach(() => {
    localStorage.clear()
    spies.listProps = null
    spies.openConversationTagsManager.mockClear()
    mockState.activeFolder = { id: 7, path: "/x" }
    resetConversationTagsStore()
    useConversationTagsStore.getState().applyChange({
      kind: "upsert",
      tag: {
        id: 1,
        folder_id: null,
        name: "bug",
        color: "#0969da",
        sort_order: 1,
      },
    })
  })

  it("has no header button of its own any more", () => {
    renderSidebar()
    expect(screen.queryByRole("button", { name: "Filter by tags" })).toBeNull()
    // Control: the header cluster itself rendered.
    expect(screen.getByRole("button", { name: "View options" })).toBeTruthy()
  })

  it("leads the View options menu", async () => {
    renderSidebar()
    await userEvent.click(screen.getByRole("button", { name: "View options" }))

    const rows = screen.getAllByRole("menuitem")
    expect(rows[0].textContent).toBe("Filter by tags")
    expect(rows[1].textContent).toBe("Conversation list")
  })

  it("narrows the list to a picked tag, persists it and stays open", async () => {
    renderSidebar()
    expect(spies.listProps?.tagFilter).toEqual({ tagIds: [], mode: "any" })

    await openViewOptionsGroup("Filter by tags")
    const panel = await screen.findByRole("dialog", { name: "Filter by tags" })
    await userEvent.click(within(panel).getByText("bug"))

    expect(spies.listProps?.tagFilter).toEqual({ tagIds: [1], mode: "any" })
    expect(
      JSON.parse(localStorage.getItem("workspace:sidebar-tag-filter") ?? "")
    ).toEqual({ tagIds: [1], mode: "any" })
    // Picking is iterative, like every option here: the panel stays up, and
    // the row now counts the pick.
    expect(screen.getByRole("dialog", { name: "Filter by tags" })).toBe(panel)
    expect(
      within(
        screen.getByRole("menuitem", { name: "Filter by tags" })
      ).getByText("1")
    ).toBeTruthy()
  })

  // 「工作中」不跟标签筛选走，筛选条也不画；回到「我的」筛选还在。
  it("draws no filter bar in the Working scope", async () => {
    renderSidebar()
    await openViewOptionsGroup("Filter by tags")
    const panel = await screen.findByRole("dialog", { name: "Filter by tags" })
    await userEvent.click(within(panel).getByText("bug"))
    await userEvent.keyboard("{Escape}{Escape}")
    const bar = () => screen.queryByRole("status", { name: "Filtered by tags" })
    expect(bar()).not.toBeNull()

    fireEvent.click(document.querySelector('[data-team-scope="working"]')!)
    expect(bar()).toBeNull()
    fireEvent.click(document.querySelector('[data-team-scope="mine"]')!)
    expect(bar()).not.toBeNull()
  })

  it("closes the whole menu on the way to the tag manager", async () => {
    renderSidebar()
    await openViewOptionsGroup("Filter by tags")
    const panel = await screen.findByRole("dialog", { name: "Filter by tags" })
    await userEvent.click(within(panel).getByText("Manage tags…"))

    expect(spies.openConversationTagsManager).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
    expect(screen.queryByRole("dialog")).toBeNull()
  })
})

describe("Sidebar — Show worktree branches toggle", () => {
  beforeEach(() => {
    localStorage.clear()
    spies.listProps = null
    mockState.activeFolder = { id: 7, path: "/x" }
  })

  it("defaults Show worktree branches on and threads it to the conversation list", () => {
    renderSidebar()
    expect(spies.listProps?.showWorktrees).toBe(true)
  })

  it("respects an explicitly-stored 'false' from localStorage", () => {
    localStorage.setItem("workspace:sidebar-show-worktrees", "false")
    renderSidebar()
    // Hydration runs in a mount effect (flushed by render's act): a user who
    // unchecked it keeps it off despite the default-on.
    expect(spies.listProps?.showWorktrees).toBe(false)
  })

  it("toggling the view-options item off persists the choice and threads it down", async () => {
    renderSidebar()
    // Default on with a cleared store.
    expect(spies.listProps?.showWorktrees).toBe(true)

    await openViewOptionsGroup("Conversation list")
    await userEvent.click(
      screen.getByRole("menuitemcheckbox", { name: "Show worktree branches" })
    )

    expect(localStorage.getItem("workspace:sidebar-show-worktrees")).toBe(
      "false"
    )
    expect(spies.listProps?.showWorktrees).toBe(false)
  })
})

describe("Sidebar — Show completed default", () => {
  beforeEach(() => {
    localStorage.clear()
    spies.listProps = null
    mockState.activeFolder = { id: 7, path: "/x" }
  })

  it("defaults Show completed off and threads it to the conversation list", () => {
    renderSidebar()
    expect(spies.listProps?.showCompleted).toBe(false)
  })

  it("respects an explicitly-stored 'true' from localStorage", () => {
    localStorage.setItem("workspace:sidebar-show-completed", "true")
    renderSidebar()
    expect(spies.listProps?.showCompleted).toBe(true)
  })
})

describe("Sidebar — Show Recent group toggle", () => {
  beforeEach(() => {
    localStorage.clear()
    spies.listProps = null
    mockState.activeFolder = { id: 7, path: "/x" }
  })

  it("defaults Show Recent on and threads it to the conversation list", () => {
    renderSidebar()
    expect(spies.listProps?.showRecent).toBe(true)
  })

  it("respects an explicitly-stored 'false' from localStorage", () => {
    localStorage.setItem("workspace:sidebar-show-recent", "false")
    renderSidebar()
    expect(spies.listProps?.showRecent).toBe(false)
  })

  it("toggling the view-options item off persists the choice and keeps the menu open", async () => {
    renderSidebar()

    await openViewOptionsGroup("Conversation list")
    await userEvent.click(
      screen.getByRole("menuitemcheckbox", { name: "Show Recent group" })
    )

    expect(localStorage.getItem("workspace:sidebar-show-recent")).toBe("false")
    expect(spies.listProps?.showRecent).toBe(false)
    // The view-options menu is a settings panel: flipping one option must not
    // dismiss it — nor the submenu it lives in — or changing two costs two
    // trips back through the trigger.
    expect(
      screen.getByRole("menuitemcheckbox", { name: "Show Recent group" })
    ).toBeTruthy()
  })
})

describe("Sidebar — Tabs follow folder", () => {
  beforeEach(() => {
    localStorage.clear()
    resetFolderTabsStore()
    mockState.activeFolder = { id: 7, path: "/x" }
  })

  // Cowork 里这个模式默认开（#338），管文件标签和终端，View options 里要有
  // 关掉它的地方。
  it("is offered in View options, checked by default, and switches off", async () => {
    // 没存过偏好：hydrate 以后就是开着的。
    useFolderTabsStore.getState().hydratePreference()
    expect(useFolderTabsStore.getState().enabled).toBe(true)
    renderSidebar()
    await userEvent.click(screen.getByRole("button", { name: "View options" }))
    const row = screen.getByRole("menuitemcheckbox", {
      name: "Tabs follow folder",
    })
    expect(row.getAttribute("aria-checked")).toBe("true")
    await userEvent.click(row)
    expect(useFolderTabsStore.getState().enabled).toBe(false)
    expect(localStorage.getItem("workspace:tabs-follow-folder:local")).toBe(
      "false"
    )
  })
})

describe("Sidebar — Navigation item visibility", () => {
  beforeEach(() => {
    localStorage.clear()
    mockState.activeFolder = { id: 7, path: "/x" }
  })

  // The nav rows are `button`s; the menu's toggles are `menuitemcheckbox`es, so
  // the two never collide even while the menu is open.
  const navRow = (name: string | RegExp) =>
    screen.queryByRole("button", { name })
  const FORGE_ROW = "Repository panel"

  it("shows every route row by default", () => {
    renderSidebar()
    expect(navRow("Automations")).toBeTruthy()
    expect(navRow("To-dos")).toBeTruthy()
    expect(navRow(FORGE_ROW)).toBeTruthy()
    expect(navRow("Apps")).toBeTruthy()
  })

  it("hides a row when its menu toggle is switched off, and persists it", async () => {
    renderSidebar()

    await openViewOptionsGroup("Navigation items")
    await userEvent.click(
      screen.getByRole("menuitemcheckbox", { name: "Automations" })
    )
    // Like every other option here, flipping one must not dismiss the menu —
    // and the submenu it lives in has to survive too.
    expect(
      screen.getByRole("menuitemcheckbox", { name: "Automations" })
    ).toBeTruthy()
    // Close it before looking at the rows: an open Radix menu is modal and
    // aria-hides the sidebar behind it, which would make "the row is gone" true
    // for the wrong reason. Escape inside a submenu closes the whole stack.
    await userEvent.keyboard("{Escape}")

    expect(navRow("Automations")).toBeNull()
    // Control: the other rows are still there, so the assertion above is about
    // this one row rather than a hidden subtree.
    expect(navRow("To-dos")).toBeTruthy()
    expect(
      JSON.parse(localStorage.getItem("workspace:sidebar-nav-items") ?? "{}")
    ).toEqual({ automations: false })
  })

  // #1730 第 5 行：「调度员」和别的入口一样能在显示设置里关掉。
  it("hides the Dispatcher row from its own menu toggle, and persists it", async () => {
    renderSidebar()
    expect(navRow("Dispatcher")).toBeTruthy()
    await openViewOptionsGroup("Navigation items")
    await userEvent.click(
      screen.getByRole("menuitemcheckbox", { name: "Dispatcher" })
    )
    await userEvent.keyboard("{Escape}")
    expect(navRow("Dispatcher")).toBeNull()
    expect(navRow("Apps")).toBeTruthy()
    expect(
      JSON.parse(localStorage.getItem("workspace:sidebar-nav-items") ?? "{}")
    ).toEqual({ dispatcher: false })
  })

  // #2067 第 3 行：「头脑风暴」也能在显示设置里关掉。
  it("hides the Brainstorm row from its own menu toggle, and persists it", async () => {
    renderSidebar()
    expect(navRow("Brainstorm")).toBeTruthy()
    await openViewOptionsGroup("Navigation items")
    await userEvent.click(
      screen.getByRole("menuitemcheckbox", { name: "Brainstorm" })
    )
    await userEvent.keyboard("{Escape}")
    expect(navRow("Brainstorm")).toBeNull()
    expect(navRow("Dispatcher")).toBeTruthy()
    expect(
      JSON.parse(localStorage.getItem("workspace:sidebar-nav-items") ?? "{}")
    ).toEqual({ brainstorm: false })
  })

  it("leaves the canvas row out on mobile (#1335)", () => {
    // 画布只认右键、中键拖动，手机上不做，入口不列
    mobileState.isMobile = true
    try {
      renderSidebar()
      expect(navRow("Infinite Canvas")).toBeNull()
      expect(navRow("Automations")).toBeTruthy()
    } finally {
      mobileState.isMobile = false
    }
  })

  it("respects an explicitly-stored hidden row from localStorage", () => {
    localStorage.setItem(
      "workspace:sidebar-nav-items",
      JSON.stringify({ forge: false })
    )
    renderSidebar()
    expect(navRow(FORGE_ROW)).toBeNull()
    expect(navRow("Automations")).toBeTruthy()
  })

  it("ignores a stored entry for a route that no longer exists", () => {
    localStorage.setItem(
      "workspace:sidebar-nav-items",
      JSON.stringify({ retired: false, tasks: false })
    )
    renderSidebar()
    expect(navRow("To-dos")).toBeNull()
    expect(navRow("Automations")).toBeTruthy()
  })
})

describe("Sidebar — Expand / collapse all groups", () => {
  beforeEach(() => {
    localStorage.clear()
    spies.collapseAll.mockClear()
    spies.expandAll.mockClear()
    mockState.activeFolder = { id: 7, path: "/x" }
  })

  it("is an icon-only header button on desktop, no longer a menu row", async () => {
    const user = userEvent.setup()
    renderSidebar()

    // Icon-only, so the accessible name comes from aria-label and names the
    // action the click performs.
    const toggle = screen.getByRole("button", { name: "Collapse All Groups" })
    expect(toggle.textContent).toBe("")

    await user.click(screen.getByRole("button", { name: "View options" }))
    expect(
      screen.queryByRole("menuitem", { name: "Collapse All Groups" })
    ).toBeNull()
    await user.keyboard("{Escape}")
  })

  it("drives the list from the header in one click, and flips direction", async () => {
    const user = userEvent.setup()
    renderSidebar()

    // One click, from the header — it used to cost a trip through the menu.
    await user.click(
      screen.getByRole("button", { name: "Collapse All Groups" })
    )
    expect(spies.collapseAll).toHaveBeenCalledTimes(1)
    expect(spies.expandAll).not.toHaveBeenCalled()

    // The button now offers the opposite action, and performs it.
    await user.click(screen.getByRole("button", { name: "Expand All Groups" }))
    expect(spies.expandAll).toHaveBeenCalledTimes(1)
    expect(
      screen.getByRole("button", { name: "Collapse All Groups" })
    ).toBeTruthy()
  })
})

describe("Sidebar — Section order control", () => {
  beforeEach(() => {
    localStorage.clear()
    spies.listProps = null
    mockState.activeFolder = { id: 7, path: "/x" }
  })

  // The order rows are `menuitem`s labelled "<name> — position N of 3"; the
  // move buttons inside them are labelled "<name> — Move up/down".
  const orderRowNames = () =>
    screen
      .getAllByRole("menuitem")
      .map((el) => el.getAttribute("aria-label") ?? "")
      .filter((label) => label.includes("position"))

  it("defaults to Folders → Chat → Recent", async () => {
    const user = userEvent.setup()
    renderSidebar()
    await user.click(screen.getByRole("button", { name: "View options" }))

    expect(orderRowNames()).toEqual([
      "Folders — position 1 of 3",
      "Chat — position 2 of 3",
      "Recent — position 3 of 3",
    ])
    expect(spies.listProps?.sectionOrder).toEqual([
      "folders",
      "chats",
      "recent",
    ])
  })

  it("moves a section up, persists the new order and threads it down", async () => {
    const user = userEvent.setup()
    renderSidebar()
    await user.click(screen.getByRole("button", { name: "View options" }))
    await user.click(screen.getByRole("button", { name: "Recent — Move up" }))

    expect(orderRowNames()).toEqual([
      "Folders — position 1 of 3",
      "Recent — position 2 of 3",
      "Chat — position 3 of 3",
    ])
    expect(spies.listProps?.sectionOrder).toEqual([
      "folders",
      "recent",
      "chats",
    ])
    expect(
      JSON.parse(localStorage.getItem("workspace:sidebar-section-order") ?? "")
    ).toEqual(["folders", "recent", "chats"])
  })

  it("disables the move buttons that would fall off an end", async () => {
    const user = userEvent.setup()
    renderSidebar()
    await user.click(screen.getByRole("button", { name: "View options" }))

    expect(
      screen.getByRole("button", { name: "Folders — Move up" })
    ).toBeDisabled()
    expect(
      screen.getByRole("button", { name: "Recent — Move down" })
    ).toBeDisabled()
    expect(
      screen.getByRole("button", { name: "Folders — Move down" })
    ).not.toBeDisabled()
  })

  it("reorders from the keyboard with Alt+Arrow on the focused row", async () => {
    const user = userEvent.setup()
    renderSidebar()
    await user.click(screen.getByRole("button", { name: "View options" }))

    // The nested move buttons are unreachable by Tab (Radix's menu swallows it)
    // and by the roving focus, so Alt+Arrow on the row is the ONLY keyboard
    // path — if this regresses, the control becomes mouse-only.
    const foldersRow = screen.getByRole("menuitem", {
      name: "Folders — position 1 of 3",
    })
    // Focusing a menu item updates Radix's roving-focus state, so it has to run
    // inside act().
    act(() => foldersRow.focus())
    await user.keyboard("{Alt>}{ArrowDown}{/Alt}")

    expect(orderRowNames()).toEqual([
      "Chat — position 1 of 3",
      "Folders — position 2 of 3",
      "Recent — position 3 of 3",
    ])
    // Focus follows the row it moved, so a second press keeps going.
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Folders — position 2 of 3"
    )
  })

  it("restores a legacy 'chats-first' preference from an older build", async () => {
    const user = userEvent.setup()
    localStorage.setItem("workspace:sidebar-section-order", "chats-first")
    renderSidebar()
    await user.click(screen.getByRole("button", { name: "View options" }))

    expect(orderRowNames()).toEqual([
      "Chat — position 1 of 3",
      "Folders — position 2 of 3",
      "Recent — position 3 of 3",
    ])
  })

  it("keeps a hidden Recent section listed and reorderable", async () => {
    const user = userEvent.setup()
    localStorage.setItem("workspace:sidebar-show-recent", "false")
    renderSidebar()
    await user.click(screen.getByRole("button", { name: "View options" }))

    // Hiding is a separate preference from position: the row stays so the user
    // can park it where it will reappear.
    await user.click(screen.getByRole("button", { name: "Recent — Move up" }))
    expect(spies.listProps?.sectionOrder).toEqual([
      "folders",
      "recent",
      "chats",
    ])
    expect(spies.listProps?.showRecent).toBe(false)
  })
})

describe("Sidebar — quick links fold", () => {
  beforeEach(() => {
    localStorage.clear()
    spies.listProps = null
    mockState.activeFolder = { id: 7, path: "/x" }
  })
  afterEach(() => vi.useRealTimers())

  const QUICK_LINKS = [
    "Automations",
    "To-dos",
    "Repository panel",
    "Infinite Canvas",
    "Apps",
    "Dispatcher",
  ]
  const NAV_FOLDED_KEY = "workspace:sidebar-nav-folded"

  const navFoldToggle = () =>
    document.querySelector(
      "[data-sidebar-nav-fold-toggle]"
    ) as HTMLButtonElement
  const shownQuickLinks = () =>
    QUICK_LINKS.filter((name) => screen.queryByRole("button", { name }))
  // [row id, what the chip shows, the name it reads out] for each count chip
  // the toggle carries.
  const foldCounts = () =>
    [...navFoldToggle().querySelectorAll("[data-nav-fold-count]")].map(
      (chip) => [
        chip.getAttribute("data-nav-fold-count"),
        chip.querySelector('span[aria-hidden="true"]')?.textContent,
        chip.querySelector(".sr-only")?.textContent,
      ]
    )
  const foldChip = (id: string) =>
    navFoldToggle().querySelector(`[data-nav-fold-count="${id}"]`)!
  // A badged row's own count chip: the last child of its button.
  const rowBadge = (name: string) =>
    screen
      .getByRole("button", { name: new RegExp(`^${name}`) })
      .querySelector(":scope > span:last-child")!
  const tone = (chip: Element) =>
    chip.className.includes("text-destructive")
      ? "failure"
      : chip.className.includes("text-primary")
        ? "attention"
        : "none"

  it("sits right under New chat, unfolded by default with every quick link shown", () => {
    renderSidebar()
    const toggle = navFoldToggle()
    expect(
      screen.getByText("New chat").closest("button")?.nextElementSibling
    ).toBe(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(toggle).toHaveTextContent("Hide quick links")
    expect(shownQuickLinks()).toEqual(QUICK_LINKS)
    // The toggle stays put under the pointer only because every row it folds
    // sits below it.
    for (const name of QUICK_LINKS) {
      const position = toggle.compareDocumentPosition(
        screen.getByRole("button", { name })
      )
      expect(position & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
  })

  it("folds every quick link away in one click, keeps New chat and the list, and persists", () => {
    renderSidebar()
    fireEvent.click(navFoldToggle())

    expect(navFoldToggle()).toHaveAttribute("aria-expanded", "false")
    expect(navFoldToggle()).toHaveTextContent("Show quick links")
    expect(shownQuickLinks()).toEqual([])
    expect(screen.getByRole("button", { name: /New chat/ })).toBeTruthy()
    // The conversation list stays mounted.
    expect(spies.listProps).not.toBeNull()
    expect(localStorage.getItem(NAV_FOLDED_KEY)).toBe("true")

    fireEvent.click(navFoldToggle())
    expect(navFoldToggle()).toHaveAttribute("aria-expanded", "true")
    expect(shownQuickLinks()).toEqual(QUICK_LINKS)
    expect(localStorage.getItem(NAV_FOLDED_KEY)).toBe("false")
  })

  it("restores a persisted fold on mount", () => {
    localStorage.setItem(NAV_FOLDED_KEY, "true")
    renderSidebar()
    expect(navFoldToggle()).toHaveAttribute("aria-expanded", "false")
    expect(shownQuickLinks()).toEqual([])
  })

  it("folds and unfolds from the keyboard", async () => {
    const user = userEvent.setup()
    renderSidebar()
    act(() => navFoldToggle().focus())
    await user.keyboard("{Enter}")
    expect(navFoldToggle()).toHaveAttribute("aria-expanded", "false")
    await user.keyboard(" ")
    expect(navFoldToggle()).toHaveAttribute("aria-expanded", "true")
    expect(shownQuickLinks()).toEqual(QUICK_LINKS)
  })

  it("carries the hidden rows' counts while folded, tinted like their rows", async () => {
    mockState.unseenFailures = 2
    mockState.attentionCount = 4
    renderSidebar()
    await act(async () => {})
    // Unfolded, the counts sit on their own rows and the toggle carries none.
    expect(rowBadge("Automations")).toHaveTextContent(/^2$/)
    expect(rowBadge("To-dos")).toHaveTextContent(/^4$/)
    const rowTones = {
      automations: tone(rowBadge("Automations")),
      tasks: tone(rowBadge("To-dos")),
    }
    expect(rowTones).toEqual({
      automations: "failure",
      tasks: "attention",
    })
    expect(foldCounts()).toEqual([])

    fireEvent.click(navFoldToggle())
    expect(foldCounts()).toEqual([
      ["automations", "2", "Automations 2"],
      ["tasks", "4", "To-dos 4"],
    ])
    // Each chip wears its row's tint — a failure stays destructive — and its
    // row's icon, so two same-tinted numbers never read alike.
    for (const [id, rowTone] of Object.entries(rowTones)) {
      expect(tone(foldChip(id))).toBe(rowTone)
      expect(foldChip(id).querySelector("svg")).not.toBeNull()
    }
    expect(foldChip("automations")).toHaveAttribute("title", "Automations 2")

    // Unfolded again, the counts move back onto their rows.
    fireEvent.click(navFoldToggle())
    expect(foldCounts()).toEqual([])
    expect(rowBadge("Automations")).toHaveTextContent(/^2$/)
  })

  it("shows 99+ past 99 like the rows, while tooltip and name keep the exact count", async () => {
    mockState.unseenFailures = 100
    mockState.attentionCount = 99
    localStorage.setItem(NAV_FOLDED_KEY, "true")
    renderSidebar()
    await act(async () => {})
    expect(foldCounts()).toEqual([
      ["automations", "99+", "Automations 100"],
      ["tasks", "99", "To-dos 99"],
    ])
    expect(foldChip("automations")).toHaveAttribute("title", "Automations 100")
  })

  it("carries no chip when nothing needs attention", async () => {
    localStorage.setItem(NAV_FOLDED_KEY, "true")
    renderSidebar()
    await act(async () => {})
    expect(foldCounts()).toEqual([])
    expect(navFoldToggle().textContent).toBe("Show quick links")
  })

  it("keeps a row switched off in View options silent while folded", async () => {
    mockState.unseenFailures = 2
    mockState.attentionCount = 3
    localStorage.setItem(
      "workspace:sidebar-nav-items",
      JSON.stringify({ automations: false })
    )
    localStorage.setItem(NAV_FOLDED_KEY, "true")
    renderSidebar()
    await act(async () => {})
    expect(foldCounts().map(([id]) => id)).toEqual(["tasks"])
  })

  it("brings back only the rows View options shows when unfolding", () => {
    localStorage.setItem(
      "workspace:sidebar-nav-items",
      JSON.stringify({ forge: false })
    )
    renderSidebar()
    fireEvent.click(navFoldToggle())
    fireEvent.click(navFoldToggle())
    expect(shownQuickLinks()).toEqual([
      "Automations",
      "To-dos",
      "Infinite Canvas",
      "Apps",
      "Dispatcher",
    ])
  })

  it("still opens a route after unfolding", () => {
    localStorage.setItem(NAV_FOLDED_KEY, "true")
    renderSidebar()
    fireEvent.click(navFoldToggle())
    spies.setRoute.mockClear()
    fireEvent.click(screen.getByRole("button", { name: "To-dos" }))
    expect(spies.setRoute).toHaveBeenCalledWith("tasks")
  })
})

describe("Sidebar — CoTeam scope switch", () => {
  beforeEach(() => {
    localStorage.clear()
    useCoworkTeamStore.getState().reset()
    teamApi.polling.mockClear()
    teamApi.teamShared.mockReset().mockResolvedValue([])
    teamApi.teamView
      .mockReset()
      .mockResolvedValue({ id: "g1", name: "后端组", since: "", members: [] })
    spies.listProps = null
  })
  afterEach(() => {
    useCoworkTeamStore.getState().reset()
  })

  function makeAvailable(leaderOf: { id: string; name: string }[] = []) {
    act(() => {
      useCoworkTeamStore.getState().setStatus({
        applicable: true,
        enabled: true,
        me: { name: "member-a", label: "甲" },
        leaderOf,
        portalUrl: null,
        admin: false,
      })
    })
  }

  const scopeSwitch = () => document.querySelector("[data-team-scope-switch]")
  const scopeOrder = () =>
    Array.from(document.querySelectorAll("[data-team-scope]")).map((el) =>
      el.getAttribute("data-team-scope")
    )
  const sharedList = () => document.querySelector("[data-shared-with-me-list]")

  // 「工作中」：还是同一个会话列表，只是告诉它只列手上的活；选了以后刷新还在。
  it("shows the same list in its Working scope, and remembers the choice", async () => {
    const first = renderSidebar()
    await act(async () => {})
    expect(spies.listProps?.working).toBe(false)
    fireEvent.click(document.querySelector('[data-team-scope="working"]')!)
    expect(spies.listProps?.working).toBe(true)
    // 列表没有被藏起来，也没有换成「分享给我」的列表。
    expect(document.querySelector("[data-sidebar-list-slot]")).not.toHaveClass(
      "hidden"
    )
    expect(sharedList()).toBeNull()
    expect(localStorage.getItem("cowork.team.scope")).toBe("working")
    first.unmount()
    renderSidebar()
    await act(async () => {})
    expect(spies.listProps?.working).toBe(true)
    // 回到「我的」：还是全部会话。
    fireEvent.click(document.querySelector('[data-team-scope="mine"]')!)
    expect(spies.listProps?.working).toBe(false)
  })

  // U1：探测和轮询挂在一直在的左上角按钮（手机是标题栏）上，侧栏自己不再起一份。
  it("leaves the team probe and polling to the window chrome", () => {
    renderSidebar()
    expect(teamApi.polling).not.toHaveBeenCalled()
  })

  // U1：收件箱是「新建会话」下面的一行，在「收起功能入口」上面，收起后还在；
  // 顶上那排小图标里不再有它。
  it("puts the inbox row right under New chat, above the quick-links fold", async () => {
    makeAvailable()
    act(() => {
      useCoworkTeamStore.getState().setSummary({
        sharedNew: 1,
        commentUnread: { total: 1, sessions: [] },
        groupNotices: [],
      })
    })
    renderSidebar()
    await act(async () => {})
    const row = document.querySelector("[data-team-inbox-button]")
    const newChat = screen.getByRole("button", { name: /New chat/ })
    expect(newChat.nextElementSibling).toBe(row)
    expect(
      row?.nextElementSibling?.hasAttribute("data-sidebar-nav-fold-toggle")
    ).toBe(true)
    expect(row?.textContent).toBe("Inbox2")
    expect(
      document
        .querySelector("[data-sidebar-header-controls]")
        ?.parentElement?.querySelector("[data-team-inbox-button]")
    ).toBeNull()

    fireEvent.click(
      document.querySelector("[data-sidebar-nav-fold-toggle]") as HTMLElement
    )
    expect(screen.queryByRole("button", { name: "Automations" })).toBeNull()
    expect(document.querySelector("[data-team-inbox-button]")).toBe(row)
  })

  it("draws only Mine and Working, and requests nothing, while the team feature is unavailable", async () => {
    // 记着「分享给我」也不行：不可用时是原来的会话列表。
    localStorage.setItem("cowork.team.scope", "shared")
    renderSidebar()
    await act(async () => {})
    // 「工作中」不靠团队功能，所以切换还在，只有两档。
    expect(scopeOrder()).toEqual(["mine", "working"])
    expect(spies.listProps?.working).toBe(false)
    expect(sharedList()).toBeNull()
    expect(teamApi.teamShared).not.toHaveBeenCalled()
    expect(spies.listProps).not.toBeNull()
    // 收件箱按钮也不画（#1235 第 6 行）。
    expect(document.querySelector("[data-team-inbox-button]")).toBeNull()
  })

  describe("on mobile (#2171)", () => {
    beforeEach(() => {
      mobileState.isMobile = true
      spies.toggle.mockClear()
    })
    afterEach(() => {
      mobileState.isMobile = false
    })

    const sharedRow = {
      owner: "member-a",
      ownerLabel: "小王",
      id: "42",
      title: "Fix login",
      state: "running" as const,
      updatedAt: "2026-11-22T08:00:00Z",
      note: "",
      sharedAt: "2026-11-22T08:00:00Z",
      isNew: true,
      summary: null,
      via: [{ type: "user" as const }],
    }

    // U1：抽屉一关侧栏就卸掉，挂在这里的轮询会跟着停；改由标题栏起。
    it("does not poll from the drawer: the title bar does", () => {
      renderSidebar()
      expect(teamApi.polling).not.toHaveBeenCalled()
    })

    it("draws only Mine and Working while the team feature is unavailable", async () => {
      localStorage.setItem("cowork.team.scope", "shared")
      renderSidebar()
      await act(async () => {})
      expect(scopeOrder()).toEqual(["mine", "working"])
      expect(sharedList()).toBeNull()
      expect(teamApi.teamShared).not.toHaveBeenCalled()
      expect(spies.listProps).not.toBeNull()
      expect(document.querySelector("[data-team-inbox-button]")).toBeNull()
    })

    it("shows three scopes in the drawer for a member", async () => {
      makeAvailable()
      renderSidebar()
      await act(async () => {})
      expect(scopeSwitch()).toBeTruthy()
      expect(scopeOrder()).toEqual(["mine", "working", "shared"])
    })

    it("shows four scopes for a leader and keeps the remembered scope", async () => {
      localStorage.setItem("cowork.team.scope", "shared")
      makeAvailable([{ id: "g1", name: "后端组" }])
      renderSidebar()
      await act(async () => {})
      expect(scopeOrder()).toEqual(["mine", "working", "shared", "team"])
      // 记着的「分享给我」在手机上也生效，不再强制回「我的」。
      expect(sharedList()).toBeTruthy()
      expect(teamApi.teamShared).toHaveBeenCalledTimes(1)
    })

    it("closes the drawer and opens the read-only view from 'Shared with me'", async () => {
      makeAvailable()
      teamApi.teamShared.mockResolvedValue([sharedRow])
      renderSidebar()
      await act(async () => {})
      fireEvent.click(document.querySelector('[data-team-scope="shared"]')!)
      await act(async () => {})
      // 先收起抽屉，再盖上只读视图（风险和注意第 2 条）。
      let viewingWhenClosed: unknown = "unset"
      spies.toggle.mockImplementation(() => {
        viewingWhenClosed = useCoworkTeamStore.getState().viewing
      })
      fireEvent.click(
        document.querySelector('[data-shared-session="member-a/42"]')!
      )
      expect(spies.toggle).toHaveBeenCalledTimes(1)
      expect(viewingWhenClosed).toBeNull()
      expect(useCoworkTeamStore.getState().viewing).toMatchObject({
        owner: "member-a",
        id: "42",
        via: { kind: "shared" },
      })
      spies.toggle.mockReset()
    })

    it("closes the drawer and opens the read-only view from 'Team'", async () => {
      makeAvailable([{ id: "g1", name: "后端组" }])
      teamApi.teamView.mockResolvedValue({
        id: "g1",
        name: "后端组",
        since: "",
        members: [
          {
            name: "member-a",
            label: "小王",
            running: 1,
            waiting: 0,
            sessions: [
              {
                owner: "member-a",
                id: "42",
                title: "Fix login",
                state: "running",
                updatedAt: "2026-11-22T08:00:00Z",
                summary: null,
              },
            ],
          },
        ],
      })
      renderSidebar()
      await act(async () => {})
      fireEvent.click(document.querySelector('[data-team-scope="team"]')!)
      await act(async () => {})
      fireEvent.click(
        document.querySelector(
          '[data-team-member="member-a"] [data-team-member-row]'
        )!
      )
      // 展开成员不是打开会话：抽屉不收。
      expect(spies.toggle).not.toHaveBeenCalled()
      fireEvent.click(
        document.querySelector('[data-team-session="member-a/42"]')!
      )
      expect(spies.toggle).toHaveBeenCalledTimes(1)
      expect(useCoworkTeamStore.getState().viewing).toMatchObject({
        owner: "member-a",
        id: "42",
        via: { kind: "leader", groupName: "后端组" },
      })
    })

    it("puts the inbox under New chat and closes the drawer when a share is opened", async () => {
      makeAvailable()
      teamApi.teamShared.mockResolvedValue([sharedRow])
      act(() => {
        useCoworkTeamStore.getState().setSummary({
          sharedNew: 1,
          commentUnread: { total: 0, sessions: [] },
          groupNotices: [],
        })
      })
      renderSidebar()
      await act(async () => {})
      const newChat = screen.getByRole("button", { name: /New chat/ })
      expect(
        newChat.nextElementSibling?.hasAttribute("data-team-inbox-button")
      ).toBe(true)
      expect(
        document.querySelector("[data-team-inbox-count]")?.textContent
      ).toBe("1")
      fireEvent.click(document.querySelector("[data-team-inbox-button]")!)
      await act(async () => {})
      fireEvent.click(
        document.querySelector(
          '[data-inbox-item="share:member-a/42"] [data-inbox-open]'
        )!
      )
      await act(async () => {})
      expect(spies.toggle).toHaveBeenCalledTimes(1)
      expect(useCoworkTeamStore.getState().viewing).toMatchObject({
        owner: "member-a",
        id: "42",
      })
      // 弹出层也收起了。
      expect(document.querySelector("[data-team-inbox]")).toBeNull()
    })
  })

  it("does not close anything on the wide layout when a shared row is opened", async () => {
    spies.toggle.mockClear()
    makeAvailable()
    teamApi.teamShared.mockResolvedValue([
      {
        owner: "member-a",
        ownerLabel: "小王",
        id: "42",
        title: "Fix login",
        state: "running",
        updatedAt: "2026-11-22T08:00:00Z",
        note: "",
        sharedAt: "2026-11-22T08:00:00Z",
        isNew: false,
        summary: null,
        via: [{ type: "user" }],
      },
    ])
    renderSidebar()
    await act(async () => {})
    fireEvent.click(document.querySelector('[data-team-scope="shared"]')!)
    await act(async () => {})
    fireEvent.click(
      document.querySelector('[data-shared-session="member-a/42"]')!
    )
    expect(spies.toggle).not.toHaveBeenCalled()
  })

  it("puts the switch between the nav block and the list once available", async () => {
    makeAvailable()
    renderSidebar()
    await act(async () => {})
    const group = screen.getByRole("group", { name: "Conversation scope" })
    const newChat = screen.getByRole("button", { name: /New chat/ })
    expect(
      newChat.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(
      document
        .querySelector('[data-team-scope="mine"]')
        ?.getAttribute("aria-pressed")
    ).toBe("true")
    expect(document.querySelector('[data-team-scope="team"]')).toBeNull()
    // 「我的」：原来的会话列表照旧，不拉「分享给我」。
    expect(sharedList()).toBeNull()
    expect(teamApi.teamShared).not.toHaveBeenCalled()
    // 收件箱那一行在「新建会话」下面（U1），也在切换上面；没打开不拉分享列表。
    const inbox = document.querySelector("[data-team-inbox-button]")
    expect(newChat.nextElementSibling).toBe(inbox)
    expect(
      inbox!.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it("opens the own session from an inbox comment once the list has loaded", async () => {
    // 收件箱里点自己会话上的留言，会话列表还在首次加载：等它回来再切过去。
    teamApi.teamCommentsSeen.mockReset().mockResolvedValue({})
    spies.openTab.mockClear()
    useAppWorkspaceStore.setState({
      conversations: [],
      conversationsLoaded: false,
      conversationsLoading: true,
    })
    makeAvailable()
    act(() => {
      useCoworkTeamStore.getState().setSummary({
        sharedNew: 0,
        commentUnread: {
          total: 1,
          sessions: [
            {
              owner: "member-a",
              ownerLabel: "甲",
              id: "42",
              title: "Mine",
              mine: true,
              count: 1,
            },
          ],
        },
        groupNotices: [],
      })
    })
    renderSidebar()
    await act(async () => {})
    fireEvent.click(document.querySelector("[data-team-inbox-button]")!)
    await act(async () => {})
    fireEvent.click(
      document.querySelector(
        '[data-inbox-item="comment:member-a/42"] [data-inbox-open]'
      )!
    )
    await act(async () => {})
    expect(spies.openTab).not.toHaveBeenCalled()
    await act(async () => {
      useAppWorkspaceStore.setState({
        conversations: [
          {
            id: 42,
            folder_id: 7,
            agent_type: "claude_code",
          } as unknown as DbConversationSummary,
        ],
        conversationsLoaded: true,
        conversationsLoading: false,
      })
    })
    expect(spies.openTab).toHaveBeenCalledWith(7, 42, "claude_code", false)
    useAppWorkspaceStore.setState({ conversations: [], folders: [] })
  })

  it("shows the shared list for 'Shared with me' and keeps the list mounted", async () => {
    makeAvailable([{ id: "g1", name: "后端组" }])
    renderSidebar()
    await act(async () => {})
    expect(document.querySelector('[data-team-scope="team"]')).toBeTruthy()
    fireEvent.click(document.querySelector('[data-team-scope="shared"]')!)
    await act(async () => {})
    expect(sharedList()).toBeTruthy()
    expect(teamApi.teamShared).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem("cowork.team.scope")).toBe("shared")
    // 定位当前会话、全部展开/收起只对「我的」列表有效：别的范围里不能点。
    const headerButton = (name: string) =>
      document
        .querySelector("[data-sidebar-header-controls]")!
        .querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)
    expect(headerButton("Locate Active Conversation")?.disabled).toBe(true)
    const expandToggle =
      headerButton("Expand All Groups") ?? headerButton("Collapse All Groups")
    expect(expandToggle?.disabled).toBe(true)
    // 切回「我的」：会话列表一直挂着，「分享给我」收起。
    spies.listProps = null
    fireEvent.click(document.querySelector('[data-team-scope="mine"]')!)
    expect(sharedList()).toBeNull()
    expect(spies.listProps).not.toBeNull()
    expect(headerButton("Locate Active Conversation")?.disabled).toBe(false)
  })

  it("opens a shared row as the read-only view in the main area", async () => {
    makeAvailable([])
    teamApi.teamShared.mockResolvedValue([
      {
        owner: "member-a",
        ownerLabel: "小王",
        id: "42",
        title: "Fix login",
        state: "running",
        updatedAt: "2026-11-22T08:00:00Z",
        note: "",
        sharedAt: "2026-11-22T08:00:00Z",
        isNew: false,
        summary: null,
        via: [{ type: "user" }],
      },
    ])
    renderSidebar()
    await act(async () => {})
    fireEvent.click(document.querySelector('[data-team-scope="shared"]')!)
    await act(async () => {})
    fireEvent.click(
      document.querySelector('[data-shared-session="member-a/42"]')!
    )
    expect(useCoworkTeamStore.getState().viewing).toEqual({
      owner: "member-a",
      ownerLabel: "小王",
      id: "42",
      title: "Fix login",
      via: { kind: "shared" },
      // #1390：带上这一条的 via，只读条按它写可见原因。
      sharedVia: [{ type: "user" }],
    })
  })

  it("shows the team members for 'Team' and opens a row as the leader's view", async () => {
    makeAvailable([{ id: "g1", name: "后端组" }])
    teamApi.teamView.mockResolvedValue({
      id: "g1",
      name: "后端组",
      since: "",
      members: [
        {
          name: "member-a",
          label: "小王",
          running: 1,
          waiting: 0,
          sessions: [
            {
              owner: "member-a",
              id: "42",
              title: "Fix login",
              state: "running",
              updatedAt: "2026-11-22T08:00:00Z",
              summary: null,
            },
          ],
        },
      ],
    })
    renderSidebar()
    await act(async () => {})
    expect(document.querySelector("[data-team-members-list]")).toBeNull()
    expect(teamApi.teamView).not.toHaveBeenCalled()
    fireEvent.click(document.querySelector('[data-team-scope="team"]')!)
    await act(async () => {})
    expect(document.querySelector("[data-team-members-list]")).toBeTruthy()
    expect(teamApi.teamView).toHaveBeenCalledWith("g1", undefined)
    fireEvent.click(
      document.querySelector(
        '[data-team-member="member-a"] [data-team-member-row]'
      )!
    )
    fireEvent.click(
      document.querySelector('[data-team-session="member-a/42"]')!
    )
    expect(useCoworkTeamStore.getState().viewing).toEqual({
      owner: "member-a",
      ownerLabel: "小王",
      id: "42",
      title: "Fix login",
      via: { kind: "leader", groupName: "后端组" },
    })
    // 切回「我的」：成员列表收起，会话列表一直挂着。
    fireEvent.click(document.querySelector('[data-team-scope="mine"]')!)
    expect(document.querySelector("[data-team-members-list]")).toBeNull()
    expect(spies.listProps).not.toBeNull()
  })
})
