import {
  createRef,
  type ReactNode,
  type Ref,
  useEffect,
  useImperativeHandle,
  useState,
} from "react"
import { act, fireEvent, render, within } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { toast } from "sonner"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest"

import {
  SidebarConversationList,
  type SidebarConversationListHandle,
} from "./sidebar-conversation-list"
import { FOLDER_PAGE_SIZE } from "./sidebar-conversation-grouping"
import type { DbConversationSummary, FolderDetail } from "@/lib/types"
import {
  resetComposerFocusRequestForTests,
  takeComposerFocusRequest,
} from "@/lib/composer-focus-request"
import type { TagFilter } from "@/lib/conversation-tags"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import enMessages from "@/i18n/messages/en.json"
import {
  markConversationAccepted,
  useConversationSeenStore,
} from "@/stores/conversation-seen-store"
import { useWorkingScopeStore } from "@/stores/working-scope-store"
import {
  buildNewConversationDraftStorageKey,
  clearMessageInputDraftV2,
  saveMessageInputDraftV2,
} from "@/lib/message-input-draft"
import {
  replaceServerBackgroundPending,
  useBackgroundPendingStore,
} from "@/stores/background-pending-store"
import {
  useAwaitingUserStore,
  type AwaitingUserKind,
} from "@/stores/awaiting-user-store"
import {
  resetFolderTabsStore,
  useFolderTabsStore,
} from "@/stores/folder-tabs-store"

// ── Probes ────────────────────────────────────────────────────────────────
// AgentIcon renders once per card body → counts card re-renders. The Folder /
// FolderOpen lucide icon renders once per FolderHeader body → counts folder
// re-renders. Both increment only when the owning memoized component does NOT
// bail out, so they measure exactly the production memo path.
const probes = vi.hoisted(() => ({ card: 0, folder: 0, root: 0 }))

// Mutable backing store the mocked tab-context hook reads from (workspace data
// now lives in the real zustand store, seeded per test below). `tabs` is
// rebuilt fresh every render to mirror tab-context re-deriving it on each
// `conversations` change.
const store = vi.hoisted(() => ({
  activeTabId: null as string | null,
  tabSpec: [] as Array<{
    id: string
    conversationId: number | null
    agentType: string
    folderId: number
    title: string
    isPinned: boolean
  }>,
}))

// Action spies installed into the workspace store before each test. zustand
// keeps these referentially stable across renders (as the real store's action
// fields are), so the list's folder callbacks that close over them stay
// memoized.
const stableWorkspaceFns = vi.hoisted(() => ({
  refreshConversations: async () => {},
  updateConversationLocal: () => {},
  removeFolderFromWorkspace: async () => {},
  applySidebarLayout: vi.fn(() => Promise.resolve()),
  openFolder: async () => ({}) as FolderDetail,
  refreshFolder: async () => {},
}))

const stableTabFns = vi.hoisted(() => ({
  switchTab: vi.fn(),
  openTab: () => {},
  closeConversationTab: () => {},
  closeTabsByFolder: () => {},
  openNewConversationTab: () => {},
}))

const stableAgents = vi.hoisted(() => ({ sortedTypes: ["claude_code"] }))

// Context functions are stable refs in production (useCallback values); the
// mocks must be too, else the list's folder callbacks (which close over them)
// would churn and mask the memo behaviour under test.
const stableTask = vi.hoisted(() => ({
  addTask: () => {},
  updateTask: () => {},
}))
const stableTerminal = vi.hoisted(() => ({
  createTerminalInDirectory: () => {},
  closeTerminalsByFolder: vi.fn(),
}))

// The worktree clean-up offered after deleting a worktree's last conversation
// talks to the backend; only these calls are stubbed, the rest stays real.
const api = vi.hoisted(() => ({
  deleteConversation: vi.fn(() => Promise.resolve()),
  getGitBranch: vi.fn(() => Promise.resolve("feature-x")),
  gitRemoveWorktree: vi.fn(() => Promise.resolve()),
  // 侧栏会为没解析过 HEAD 的 folder 读一次（`ensureGitHead`），这里不走真的传输层。
  getGitHead: vi.fn((path: string) =>
    Promise.resolve({
      is_repo: true,
      branch: path === "/p/2" ? "test/relocate-1" : null,
      detached: false,
      short_sha: "abc1234",
    })
  ),
}))
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  ...api,
}))
// That offer is a plain `toast(title, { action })`; record its options so a
// test can press the action. `toast.success` / `toast.error` stay real.
type ToastOffer = { action?: { onClick: () => void } }
const toastOffers = vi.hoisted(() => [] as ToastOffer[])
vi.mock("sonner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("sonner")>()
  const toast = Object.assign((...args: Parameters<typeof actual.toast>) => {
    toastOffers.push((args[1] ?? {}) as ToastOffer)
    return actual.toast(...args)
  }, actual.toast)
  return { ...actual, toast }
})

// Cowork brand switch, read live so one suite can flip it (AI QA #93). Off by
// default, like the vitest env, so every other suite sees the upstream UI.
const brand = vi.hoisted(() => ({ cowork: false }))
vi.mock("@/lib/cowork/brand", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/cowork/brand")>()
  return {
    ...actual,
    get COWORK_BUILD() {
      return brand.cowork
    },
  }
})

// #1335：手机布局（不是桌面版）时藏起导入本机会话；默认按宽屏跑
const hideDesktop = vi.hoisted(() => ({ value: false }))
vi.mock("@/hooks/use-hide-desktop-only", () => ({
  useHideDesktopOnly: () => hideDesktop.value,
}))
vi.mock("@/components/agent-icon", () => ({
  AgentIcon: () => {
    probes.card++
    return null
  },
}))

// Controllable virtua geometry for the sticky-overlay tests. All rows are 32px
// (h-[2rem]), so offsets are index*32 and findItemIndex is floor(offset/32).
const virtuaCtl = vi.hoisted(() => ({
  scrollOffset: 0,
  onScroll: null as ((offset: number) => void) | null,
  scrollToIndex: vi.fn(),
}))

// Render EVERY row (data.map) rather than only a window, so the render-count
// probes stay meaningful in jsdom (which has no real layout/scroll). This is
// exactly why virtua's windowing itself needs manual QA on a large dataset. The
// mock also forwards a settable VirtualizerHandle (ref-as-prop, React 19) so the
// list's scroll-driven sticky logic can be exercised; with scrollOffset left at
// 0 the overlay stays hidden, so the memo-scope tests below are unaffected.
vi.mock("virtua", () => ({
  Virtualizer: ({
    data,
    children,
    onScroll,
    ref,
  }: {
    data: unknown[]
    children: (row: unknown, index: number) => ReactNode
    onScroll?: (offset: number) => void
    ref?: Ref<unknown>
  }) => {
    virtuaCtl.onScroll = onScroll ?? null
    useImperativeHandle(ref, () => ({
      get scrollOffset() {
        return virtuaCtl.scrollOffset
      },
      get scrollSize() {
        return data.length * 32
      },
      get viewportSize() {
        return 600
      },
      findItemIndex: (offset: number) =>
        Math.max(0, Math.min(data.length - 1, Math.floor(offset / 32))),
      getItemOffset: (index: number) => index * 32,
      getItemSize: () => 32,
      scrollToIndex: virtuaCtl.scrollToIndex,
      scrollTo: () => {},
      scrollBy: () => {},
    }))
    return <>{data.map((row, i) => children(row, i))}</>
  },
}))

// FolderHeader renders exactly one glyph in its body per variant: FolderClosed/
// FolderOpen (a repo / plain folder / repo container header) → `probes.folder`,
// or FolderRoot (a container's "root" sub-group header) → `probes.root`. Every
// other icon stays real. FolderRoot is used ONLY by the root sub-group, so it is
// an exact re-render probe. Worktree headers use FolderGit2, which the Folders
// section header's Clone action ALSO renders — so it is deliberately left real
// (not a probe); worktree headers are asserted via `data-folder-id` + the branch
// label instead.
vi.mock("lucide-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("lucide-react")>()
  return {
    ...actual,
    FolderClosed: () => {
      probes.folder++
      return null
    },
    FolderOpen: () => {
      probes.folder++
      return null
    },
    FolderRoot: () => {
      probes.root++
      return null
    },
  }
})

// The list mounts the Virtualizer only once OverlayScrollbars surfaces its
// viewport; the mock fires that bridge synchronously after mount.
vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: ({
    children,
    onViewportRef,
  }: {
    children?: ReactNode
    onViewportRef?: (el: HTMLElement | null) => void
  }) => {
    useEffect(() => {
      onViewportRef?.(document.createElement("div"))
    }, [onViewportRef])
    return <>{children}</>
  },
}))

vi.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: "light" }),
}))

vi.mock("@/hooks/use-appearance", () => ({
  useThemeColor: () => ({ themeColor: "blue" }),
  // 100% — the folder-drag row height reads this, so the drag cases below
  // measure against the same 32px row the real hook yields at that zoom.
  useZoomLevel: () => ({ zoomLevel: 100, setZoomLevel: () => {} }),
}))

vi.mock("@/hooks/use-sorted-available-agents", () => ({
  useSortedAvailableAgents: () => ({
    sortedTypes: stableAgents.sortedTypes,
    fresh: true,
    refresh: () => {},
  }),
}))

vi.mock("@/contexts/terminal-context", () => ({
  useTerminalContext: () => stableTerminal,
}))

vi.mock("@/contexts/task-context", () => ({
  useTaskContext: () => stableTask,
}))

vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: null }),
}))

vi.mock("@/contexts/tab-context", () => ({
  useTabActions: () => stableTabFns,
  useTabStore: Object.assign(
    (
      selector: (s: {
        activeTabId: string | null
        tabs: Array<Record<string, unknown>>
        rawTabs: typeof store.tabSpec
      }) => unknown
    ) =>
      selector({
        activeTabId: store.activeTabId,
        // Fresh array + fresh objects every render → worst-case churn, exactly
        // what the list's reuseSelected/reuseSet must absorb to keep folders
        // memoized.
        tabs: store.tabSpec.map((t) => ({ ...t })),
        rawTabs: store.tabSpec,
      }),
    {
      // A card's context menu reads it on open.
      getState: () => ({
        activeTabId: store.activeTabId,
        tabs: store.tabSpec.map((t) => ({ ...t })),
      }),
    }
  ),
}))
vi.mock("@/contexts/workbench-route-context", () => {
  // Stable singleton — the real provider memoizes these (useCallback([])), so a
  // fresh object per render would break the list's callback-identity memoization
  // probes.
  const value = {
    routeId: "conversations",
    isConversations: true,
    setRoute: () => {},
    openConversations: () => {},
  }
  return { useWorkbenchRoute: () => value }
})

// These only mount when their state opens (never in these tests); stub to keep
// the import graph light.
vi.mock("./conversation-manage-dialog", () => ({
  ConversationManageDialog: () => null,
}))

// The two "add a folder" dialogs matter here only for what the list hands them
// — whether they are open, and what happens to the folder they report — so
// they render nothing and record their latest props.
type FolderDialogProbe = {
  open: boolean
  onFolderOpened?: (folder: FolderDetail) => void
}
const folderDialogs = vi.hoisted(() => ({
  clone: null as FolderDialogProbe | null,
  browser: null as FolderDialogProbe | null,
}))
vi.mock("@/components/layout/clone-dialog", () => ({
  CloneDialog: (props: FolderDialogProbe) => {
    folderDialogs.clone = props
    return null
  },
}))
vi.mock("@/components/layout/workspace-folder-dialog", () => ({
  WorkspaceFolderDialog: (props: FolderDialogProbe & { folder?: unknown }) => {
    // The links manager (opened ON a folder) is a separate instance.
    if (!props.folder) folderDialogs.browser = props
    return null
  },
}))
// The sub-session realtime sync hook reaches @/lib/platform (transport), which
// these tests don't load; stub it to a no-op — it has its own unit tests.
vi.mock("@/hooks/use-subsession-sync", () => ({ useSubsessionSync: () => {} }))
vi.mock("@/components/shared/directory-browser-dialog", () => ({
  DirectoryBrowserDialog: () => null,
}))

const MINUTE = 60_000
const FIXED = 1_700_000_000_000

function conv(
  id: number,
  folderId: number,
  overrides: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  const createdAt = new Date(FIXED - 5 * MINUTE).toISOString()
  return {
    id,
    folder_id: folderId,
    title: `conv-${id}`,
    title_locked: false,
    agent_type: "claude_code",
    status: "pending",
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 0,
    child_count: 0,
    created_at: createdAt,
    updated_at: createdAt,
    pinned_at: null,
    ...overrides,
  }
}

function folder(
  id: number,
  name: string,
  parentId: number | null = null
): FolderDetail {
  return {
    id,
    name,
    path: `/p/${id}`,
    color: "blue",
    default_agent_type: null,
    parent_id: parentId,
  } as unknown as FolderDetail
}

// Re-render only the list, leaving the intl provider mounted once — mirrors
// production, where NextIntlClientProvider sits high in the tree and stays
// stable (so `useTranslations` returns a stable `t`) while the list re-renders
// on each conversations change.
const harness: { rerender: () => void } = { rerender: () => {} }
function Harness() {
  const [, setTick] = useState(0)
  useEffect(() => {
    harness.rerender = () => setTick((n) => n + 1)
  }, [])
  return <SidebarConversationList showCompleted sortMode="created" />
}

function tree() {
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <Harness />
    </NextIntlClientProvider>
  )
}

// Reset the virtua geometry and the workspace store before every test (runs
// before each describe's own beforeEach) so a scrolled overlay test never
// bleeds into the memo-scope or drag suites, which all assume scrollOffset 0 →
// overlay hidden. The store reset restores pristine state; the setState then
// flips the loading flags off and installs the stable action spies, and each
// describe's own beforeEach seeds its folders/conversations fixture on top.
beforeEach(() => {
  resetAppWorkspaceStore()
  useAppWorkspaceStore.setState({
    conversationsLoading: false,
    conversationsError: null,
    // 多数用例当项目列表已经取到过；#872 的用例自己改回 false。
    foldersHydrated: true,
    ...stableWorkspaceFns,
  })
  virtuaCtl.scrollOffset = 0
  virtuaCtl.onScroll = null
  virtuaCtl.scrollToIndex.mockClear()
  brand.cowork = false
})

// #439: 会话列表没加载出来时说清楚、给「重试」，不只剩一行错误。
describe("SidebarConversationList — load failure offers a retry", () => {
  it("shows the reason and a Retry button that refetches", async () => {
    const refresh = vi.fn(async () => {})
    useAppWorkspaceStore.setState({
      folders: [],
      conversations: [],
      conversationsError: "qa injected 500",
      refreshConversations: refresh,
    })
    const { getByRole, getByText } = render(tree())
    expect(getByText(enMessages.Folder.sidebar.loadFailed)).not.toBeNull()
    expect(getByText("qa injected 500")).not.toBeNull()
    await act(async () => {
      fireEvent.click(
        getByRole("button", { name: enMessages.Folder.sidebar.retry })
      )
    })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  // #540: 项目列表没取到时不能显示成新员工空态，要说清楚、给「重试」。
  it("shows a projects load failure instead of the empty workspace", async () => {
    brand.cowork = true
    const fetchFolders = vi.fn(async () => {})
    useAppWorkspaceStore.setState({
      folders: [],
      conversations: [],
      foldersHydrated: false,
      foldersLoading: false,
      foldersError: "folders-boom",
      fetchFolders,
    })
    const { getByRole, getByText, queryByRole } = render(tree())
    expect(
      getByText(enMessages.Folder.sidebar.foldersLoadFailed)
    ).not.toBeNull()
    expect(getByText("folders-boom")).not.toBeNull()
    expect(queryByRole("button", { name: "New or open project" })).toBeNull()
    await act(async () => {
      fireEvent.click(
        getByRole("button", { name: enMessages.Folder.sidebar.retry })
      )
    })
    expect(fetchFolders).toHaveBeenCalledTimes(1)
  })
})

// #2161：断网时拉列表失败，已经有的列表照常显示，上面加一行小字和「重试」；
// 一条都没有时才是上面那个错误页。
describe("SidebarConversationList — failed refresh keeps the last list", () => {
  const sidebar = enMessages.Folder.sidebar

  it("keeps showing the rows it has, with a small offline line and Retry", async () => {
    const refresh = vi.fn(async () => {})
    const folders = [folder(1, "demo")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1)],
      conversationsLoaded: true,
      conversationsError: "Failed to fetch",
      refreshConversations: refresh,
    })
    const { getByRole, getByText, queryByText } = render(tree())
    expect(queryByText(sidebar.loadFailed)).toBeNull()
    expect(queryByText("Failed to fetch")).toBeNull()
    expect(getByText("demo")).not.toBeNull()
    expect(getByText("conv-11")).not.toBeNull()
    const notice = getByText(sidebar.staleListNotice)
    expect(notice.closest('[role="alert"]')).toBeNull()
    await act(async () => {
      fireEvent.click(getByRole("button", { name: sidebar.retry }))
    })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("drops the offline line once a refresh succeeds", () => {
    const folders = [folder(1, "demo")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1)],
      conversationsLoaded: true,
      conversationsError: "Failed to fetch",
    })
    const { queryByText } = render(tree())
    expect(queryByText(sidebar.staleListNotice)).not.toBeNull()
    act(() => {
      useAppWorkspaceStore.setState({ conversationsError: null })
    })
    expect(queryByText(sidebar.staleListNotice)).toBeNull()
    expect(queryByText("conv-11")).not.toBeNull()
  })
})

// #538: 会话列表第一次还没取回来时，项目照常显示，「暂无…」换成「加载中…」，
// 不能看起来像会话全没了。
describe("SidebarConversationList — first conversations load", () => {
  const sidebar = enMessages.Folder.sidebar
  const loadingText = enMessages.Folder.common.loading

  it("shows loading instead of the empty hints before the first load lands", () => {
    const folders = [folder(1, "demo"), folder(2, "docs-site")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [],
      conversationsLoading: true,
      conversationsLoaded: false,
    })
    const { getByText, queryAllByText, getAllByText } = render(tree())
    expect(getByText("demo")).not.toBeNull()
    expect(getByText("docs-site")).not.toBeNull()
    expect(queryAllByText(sidebar.emptyFolderHint)).toHaveLength(0)
    expect(queryAllByText(sidebar.noRecent)).toHaveLength(0)
    expect(queryAllByText(sidebar.noChats)).toHaveLength(0)
    expect(getAllByText(loadingText).length).toBeGreaterThan(0)
  })

  it("still says empty once the load finished with nothing", () => {
    const folders = [folder(1, "demo")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [],
      conversationsLoading: false,
      conversationsLoaded: true,
    })
    const { getAllByText, queryByText } = render(tree())
    expect(getAllByText(sidebar.emptyFolderHint).length).toBeGreaterThan(0)
    expect(queryByText(loadingText)).toBeNull()
  })

  it("keeps the list while a later refresh is in flight", () => {
    const folders = [folder(1, "demo")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1)],
      conversationsLoading: true,
      conversationsLoaded: true,
    })
    const { getAllByText, queryByText } = render(tree())
    expect(getAllByText("conv-11").length).toBeGreaterThan(0)
    expect(queryByText(loadingText)).toBeNull()
  })

  // ACanvasHERE/dodoer#2438：后台刷新不再在顶上弹一个悬浮转圈挡住按钮。
  it("shows no floating spinner over the list during a background refresh", () => {
    const folders = [folder(1, "demo")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1)],
      conversationsLoading: true,
      conversationsLoaded: true,
    })
    const { container, getAllByText } = render(tree())
    expect(getAllByText("conv-11").length).toBeGreaterThan(0)
    expect(container.querySelectorAll(".animate-spin")).toHaveLength(0)
  })

  it("shows six placeholder bars on the first load with no projects yet", () => {
    useAppWorkspaceStore.setState({
      folders: [],
      allFolders: [],
      conversations: [],
      conversationsLoading: true,
      conversationsLoaded: false,
    })
    const { container } = render(tree())
    expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(6)
  })
})

// #1639：「让我的智能体接着做」在已有草稿有字时另开第二份草稿，界面上没有
// 标签栏、「新建会话」只回到第一份：侧栏要把每份带字的草稿都列出来，点了打开。
describe("SidebarConversationList — unsent drafts", () => {
  const typeDraft = (tabId: string, text: string) =>
    saveMessageInputDraftV2(buildNewConversationDraftStorageKey(tabId), {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    })
  const draftTab = (id: string, folderId: number) => ({
    id,
    conversationId: null,
    agentType: "claude_code",
    folderId,
    title: "New conversation",
    isPinned: true,
  })

  beforeEach(() => {
    stableTabFns.switchTab.mockClear()
    const folders = [folder(1, "demo")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1)],
      conversationsLoaded: true,
    })
  })
  afterEach(() => {
    clearMessageInputDraftV2(buildNewConversationDraftStorageKey("new-a"))
    clearMessageInputDraftV2(buildNewConversationDraftStorageKey("new-b"))
    store.tabSpec = []
    store.activeTabId = null
  })

  it("lists both drafts holding text and opens the second one on click", () => {
    typeDraft("new-a", "草稿A")
    typeDraft("new-b", "接着做这件事 草稿B")
    store.tabSpec = [
      draftTab("new-a", 1),
      draftTab("new-b", 1),
      draftTab("new-blank", 1),
      {
        id: "conv-11",
        conversationId: 11,
        agentType: "claude_code",
        folderId: 1,
        title: "conv-11",
        isPinned: true,
      },
    ]
    store.activeTabId = "conv-11"
    const { container, getByText } = render(tree())
    const rows = container.querySelectorAll("[data-unsent-draft]")
    expect([...rows].map((r) => r.getAttribute("data-unsent-draft"))).toEqual([
      "new-a",
      "new-b",
    ])
    expect(getByText("草稿A")).not.toBeNull()
    fireEvent.click(getByText("接着做这件事 草稿B"))
    expect(stableTabFns.switchTab).toHaveBeenCalledWith("new-b")
  })

  it("shows no draft row when every draft is blank", () => {
    store.tabSpec = [draftTab("new-blank", 1)]
    const { container } = render(tree())
    expect(container.querySelectorAll("[data-unsent-draft]")).toHaveLength(0)
  })

  // #2047：留在草稿里不动、把字删光，侧栏那一行要随即消失；再打字又随即出现。
  // 标签和当前标签都没变，只有草稿存储变了。
  it("drops and restores the row as the draft is cleared and retyped in place", async () => {
    typeDraft("new-a", "请先读一下共享的东西")
    store.tabSpec = [draftTab("new-a", 1)]
    store.activeTabId = "new-a"
    const { container, queryByText } = render(tree())
    expect(container.querySelectorAll("[data-unsent-draft]")).toHaveLength(1)

    await act(async () => {
      clearMessageInputDraftV2(buildNewConversationDraftStorageKey("new-a"))
      await Promise.resolve()
    })
    expect(container.querySelectorAll("[data-unsent-draft]")).toHaveLength(0)

    await act(async () => {
      typeDraft("new-a", "重新打的字")
      await Promise.resolve()
    })
    expect(container.querySelectorAll("[data-unsent-draft]")).toHaveLength(1)
    expect(queryByText("重新打的字")).not.toBeNull()
  })
})

// #872: 项目列表还没取回来（比如被限流、store 正在重试）时，侧栏不能显示成
// 「没有打开的文件夹 / 新建或打开项目」，像是项目都没了；显示「加载中」。
describe("SidebarConversationList — projects not fetched yet", () => {
  const loadingText = enMessages.Folder.common.loading

  it("shows loading instead of the empty Folders section", () => {
    brand.cowork = true
    useAppWorkspaceStore.setState({
      folders: [],
      conversations: [conv(3, 99, { kind: "chat" })],
      foldersHydrated: false,
      foldersError: null,
    })
    const { queryByText, queryByRole, getAllByText } = render(tree())
    expect(queryByText(enMessages.Folder.sidebar.noFolders)).toBeNull()
    expect(queryByRole("button", { name: "New or open project" })).toBeNull()
    expect(getAllByText(loadingText).length).toBeGreaterThan(0)
  })

  it("does not show the empty workspace before the projects arrive", () => {
    brand.cowork = true
    useAppWorkspaceStore.setState({
      folders: [],
      conversations: [],
      conversationsLoaded: true,
      foldersHydrated: false,
      foldersError: null,
    })
    const { queryByRole, getAllByText } = render(tree())
    expect(queryByRole("button", { name: "New or open project" })).toBeNull()
    expect(getAllByText(loadingText).length).toBeGreaterThan(0)
  })
})

// Cowork (AI QA #93): a newcomer's first step has a button of its own, not
// only the Folders header's hover actions.
describe("SidebarConversationList — Cowork first project button", () => {
  it("leads the empty workspace with New or open project", () => {
    brand.cowork = true
    useAppWorkspaceStore.setState({ folders: [], conversations: [] })
    const { getByRole } = render(tree())
    fireEvent.click(getByRole("button", { name: "New or open project" }))
    expect(folderDialogs.browser?.open).toBe(true)
  })

  it("adds the button under the empty Folders section", () => {
    brand.cowork = true
    useAppWorkspaceStore.setState({
      folders: [],
      conversations: [conv(3, 99, { kind: "chat" })],
    })
    const { getByText, getByRole } = render(tree())
    expect(getByText("No folders open")).not.toBeNull()
    fireEvent.click(getByRole("button", { name: "New or open project" }))
    expect(folderDialogs.browser?.open).toBe(true)
  })

  it("keeps the upstream Open Folder outside a Cowork build", () => {
    useAppWorkspaceStore.setState({ folders: [], conversations: [] })
    const { getByRole, queryByRole } = render(tree())
    expect(getByRole("button", { name: "Open Folder" })).not.toBeNull()
    expect(queryByRole("button", { name: "New or open project" })).toBeNull()
  })
})

describe("SidebarConversationList - session activity", () => {
  it("flattens reachable sessions, sorts live updates, and restores collapsed groups", () => {
    const conversations = [
      conv(1, 10, { updated_at: "2026-01-05" }),
      conv(2, 20, { status: "in_progress", updated_at: "2026-01-02" }),
      conv(3, 99, { kind: "chat", updated_at: "2026-01-04" }),
      conv(4, 10, { status: "in_progress", updated_at: "2026-01-03" }),
      conv(5, 10, { status: "completed" }),
      conv(6, 88),
      conv(7, 88, {
        pinned_at: "2026-01-01",
        status: "completed",
        updated_at: "2026-01-01",
      }),
    ]
    useAppWorkspaceStore.setState({
      folders: [folder(10, "repo"), folder(20, "worktree", 10)],
      conversations,
    })
    const ref = createRef<SidebarConversationListHandle>()
    const renderTree = (sessionActivity: boolean) => (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          ref={ref}
          showCompleted={false}
          showRecent
          showWorktrees
          sessionActivity={sessionActivity}
        />
      </NextIntlClientProvider>
    )
    const { container, rerender } = render(renderTree(false))
    act(() => ref.current?.collapseAll())
    expect(container.querySelectorAll("[data-conversation-id]")).toHaveLength(0)
    rerender(renderTree(true))
    const ids = () =>
      Array.from(container.querySelectorAll("[data-conversation-id]"), (el) =>
        Number(el.getAttribute("data-conversation-id"))
      )
    expect(ids()).toEqual([4, 2, 1, 3, 7])
    expect(container.querySelector("[data-folder-id]")).toBeNull()
    act(() =>
      useAppWorkspaceStore.setState({
        conversations: conversations.map((c) =>
          c.id === 3
            ? { ...c, status: "in_progress", updated_at: "2026-01-06" }
            : c
        ),
      })
    )
    expect(ids()).toEqual([3, 4, 2, 1, 7])
    rerender(renderTree(false))
    expect(ids()).toEqual([])
    act(() => ref.current?.expandAll())
    expect(ids()).toContain(1)
  })
})

describe("SidebarConversationList — single status event re-render scope", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: FIXED })
    probes.card = 0
    probes.folder = 0
    const folders = [folder(1, "Folder 1"), folder(2, "Folder 2")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1),
        conv(12, 1),
        conv(21, 2),
        conv(22, 2),
        conv(23, 2),
      ],
    })
    // One open tab in folder 1 → exercises the selectedConversation object and
    // openTabKeys Set reuse paths (these churn refs every render via the mock).
    store.activeTabId = "tab-11"
    store.tabSpec = [
      {
        id: "tab-11",
        conversationId: 11,
        agentType: "claude_code",
        folderId: 1,
        title: "conv-11",
        isPinned: false,
      },
    ]
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("re-renders exactly one card and no folder headers when a single summary changes", () => {
    render(tree())

    // Sanity: initial mount rendered all 5 cards and both folders.
    expect(probes.card).toBe(5)
    expect(probes.folder).toBe(2)

    // Mirror updateConversationLocal: replace exactly one summary (folder 2,
    // conv 22) with a new object; every other summary keeps its identity.
    const prev = useAppWorkspaceStore.getState().conversations
    const next = prev.slice()
    const idx = next.findIndex((c) => c.id === 22)
    next[idx] = { ...next[idx], status: "completed" }

    probes.card = 0
    probes.folder = 0
    act(() => {
      useAppWorkspaceStore.setState({ conversations: next })
    })
    act(() => harness.rerender())

    // Card-level gate: only the changed card re-renders (R1 + R1b + shared now).
    expect(probes.card).toBe(1)
    // Folder headers are fully decoupled from their conversation rows in the
    // flat model — a status event leaves every header's props (count, expanded,
    // stable callbacks) unchanged, so no header re-renders at all.
    expect(probes.folder).toBe(0)
  })

  it("re-renders nothing when conversations are unchanged despite tab churn", () => {
    render(tree())

    probes.card = 0
    probes.folder = 0
    // Same conversations reference; tabs still churns (fresh array each render).
    act(() => harness.rerender())

    expect(probes.card).toBe(0)
    expect(probes.folder).toBe(0)
  })
})

describe("SidebarConversationList — Pinned section (migration semantics)", () => {
  beforeEach(() => {
    probes.card = 0
    probes.folder = 0
    const folders = [folder(1, "Folder 1"), folder(2, "Folder 2")]
    store.activeTabId = null
    store.tabSpec = []
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1),
        conv(12, 1, { pinned_at: new Date(FIXED).toISOString() }), // pinned
        conv(21, 2),
      ],
    })
  })

  it("moves a pinned conversation into the Pinned section above Folders, without duplicating it", () => {
    render(tree())
    const text = document.body.textContent ?? ""
    // The Pinned section header exists only because something is pinned, and it
    // sits above the Folders section.
    expect(text).toContain("Pinned")
    expect(text).toContain("Folders")
    const iPinned = text.indexOf("Pinned")
    const iFolders = text.indexOf("Folders")
    const iConv12 = text.indexOf("conv-12") // the pinned conversation
    const iConv11 = text.indexOf("conv-11") // unpinned → stays in its folder
    // conv-12 renders under the Pinned header and above the Folders section…
    expect(iPinned).toBeLessThan(iConv12)
    expect(iConv12).toBeLessThan(iFolders)
    // …while the unpinned conv-11 lives down in the folders section.
    expect(iFolders).toBeLessThan(iConv11)
    // Migration, not duplication: 3 conversations → exactly 3 rendered cards.
    expect(probes.card).toBe(3)
  })

  it("omits the Pinned section entirely when nothing is pinned", () => {
    useAppWorkspaceStore.setState({ conversations: [conv(11, 1), conv(21, 2)] })
    render(tree())
    const text = document.body.textContent ?? ""
    expect(text).not.toContain("Pinned")
    expect(text).toContain("Folders")
  })
})

// jsdom has no PointerEvent and no layout, so the gesture is driven with plain
// bubbling events plus a mocked getBoundingClientRect. This exercises the
// component wiring (threshold → surface gating → commit/abort) that the pure
// index-math unit tests can't reach; real virtua scrolling/autoscroll still
// needs manual QA.
function firePointer(
  target: EventTarget,
  type: string,
  props: {
    clientX?: number
    clientY?: number
    pointerId?: number
    button?: number
  } = {}
) {
  const ev = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(ev, {
    pointerId: 1,
    button: 0,
    clientX: 0,
    clientY: 0,
    ...props,
  })
  target.dispatchEvent(ev)
}

describe("SidebarConversationList — folder drag gesture", () => {
  let rectSpy: MockInstance

  beforeEach(() => {
    vi.useFakeTimers({ now: FIXED })
    stableWorkspaceFns.applySidebarLayout.mockClear()
    const folders = [folder(1, "F1"), folder(2, "F2"), folder(3, "F3")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1), conv(21, 2), conv(31, 3)],
    })
    store.activeTabId = null
    store.tabSpec = []
    // Fixed geometry: viewport / drag surface anchored at top=0 and tall enough
    // that the test pointer Ys stay clear of the autoscroll edges.
    rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({
        top: 0,
        bottom: 600,
        left: 0,
        right: 200,
        width: 200,
        height: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect)
  })

  afterEach(() => {
    // A committed drag leaves a one-shot capture-phase "click" suppressor on
    // window whose rAF-based removal does not fire under fake timers. Drain it
    // with a throwaway window click (target=window never reaches the React root)
    // so it cannot swallow a later test's click.
    window.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    rectSpy.mockRestore()
    vi.useRealTimers()
  })

  function grip(folderId: number): HTMLElement {
    const button = document.querySelector(`[data-folder-id="${folderId}"]`)
    const el = button?.parentElement
    if (!el) throw new Error(`grip for folder ${folderId} not found`)
    return el
  }

  // Press folder 1, cross the 6px threshold (mounts the collapsed surface), then
  // move to y=40 → slot floor(40/32)=1 (a MIDDLE slot, distinct from the
  // bottom-clamp value the old bug produced), i.e. order [1,2,3] → [2,1,3].
  function dragFolderOneToSlotOne() {
    act(() => firePointer(grip(1), "pointerdown", { clientY: 100 }))
    // Threshold crossing flips into drag mode. The surface is not mounted yet,
    // so this move must NOT retarget (the regression Codex flagged).
    act(() => firePointer(window, "pointermove", { clientY: 120 }))
    // Surface mounted now → retarget to slot 1.
    act(() => firePointer(window, "pointermove", { clientY: 40 }))
  }

  it("commits the reorder to the targeted slot on pointerup", async () => {
    render(tree())
    dragFolderOneToSlotOne()
    await act(async () => {
      firePointer(window, "pointerup", { clientY: 40 })
    })
    expect(stableWorkspaceFns.applySidebarLayout).toHaveBeenCalledTimes(1)
    // A middle slot — not the last — so this can only pass with correct
    // surface-relative targeting, not the old bottom-clamp behavior. The wire
    // format is the full layout: with no groups, three top-level folders.
    expect(stableWorkspaceFns.applySidebarLayout).toHaveBeenCalledWith([
      { kind: "folder", id: 2, groupId: null },
      { kind: "folder", id: 1, groupId: null },
      { kind: "folder", id: 3, groupId: null },
    ])
  })

  // Cowork: the Working scope shows the folders of "Mine" in their order; a
  // drag there would reorder "Mine" from a list that shows only part of it.
  it("does not start a folder drag in the Working scope", async () => {
    useAppWorkspaceStore.setState({
      conversations: [
        conv(11, 1, { status: "in_progress" }),
        conv(21, 2, { status: "in_progress" }),
        conv(31, 3, { status: "in_progress" }),
      ],
    })
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList showCompleted sortMode="created" working />
      </NextIntlClientProvider>
    )
    dragFolderOneToSlotOne()
    await act(async () => {
      firePointer(window, "pointerup", { clientY: 40 })
    })
    expect(stableWorkspaceFns.applySidebarLayout).not.toHaveBeenCalled()
  })

  it("reconciles the drop against a folder closed after the last pointer move", async () => {
    render(tree())
    dragFolderOneToSlotOne()
    // Another window removes folder 3 from the workspace in the window between
    // the last pointermove and the release. The RENDERED layout reconciles on
    // every render, but the drop persists a snapshot taken at that last move —
    // and `apply_sidebar_layout` is authoritative for every row it names, so
    // writing the pre-removal view would silently undo the other window's
    // change. The user's own move must still survive the reconcile.
    act(() => {
      const folders = [folder(1, "F1"), folder(2, "F2")]
      useAppWorkspaceStore.setState({ folders, allFolders: folders })
    })
    await act(async () => {
      firePointer(window, "pointerup", { clientY: 40 })
    })
    expect(stableWorkspaceFns.applySidebarLayout).toHaveBeenCalledWith([
      { kind: "folder", id: 2, groupId: null },
      { kind: "folder", id: 1, groupId: null },
    ])
  })

  it("does not reorder when released right after crossing the threshold (before the surface can retarget)", async () => {
    render(tree())
    act(() => firePointer(grip(1), "pointerdown", { clientY: 100 }))
    // Cross the threshold from a 'scrolled' position, then release immediately.
    // The collapsed surface mounts only after this move, so there is no valid
    // target yet — the old viewport-fallback would have bottom-clamped here.
    act(() => firePointer(window, "pointermove", { clientY: 200 }))
    await act(async () => {
      firePointer(window, "pointerup", { clientY: 200 })
    })
    expect(stableWorkspaceFns.applySidebarLayout).not.toHaveBeenCalled()
  })

  it("aborts without persisting on pointercancel", () => {
    render(tree())
    dragFolderOneToSlotOne()
    act(() => firePointer(window, "pointercancel", { clientY: 40 }))
    expect(stableWorkspaceFns.applySidebarLayout).not.toHaveBeenCalled()
  })

  it("aborts without persisting on Escape", () => {
    render(tree())
    dragFolderOneToSlotOne()
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      )
    })
    expect(stableWorkspaceFns.applySidebarLayout).not.toHaveBeenCalled()
  })

  it("does nothing when the press never crosses the drag threshold", async () => {
    render(tree())
    act(() => firePointer(grip(1), "pointerdown", { clientY: 100 }))
    act(() => firePointer(window, "pointermove", { clientY: 103 })) // 3px < 6px
    await act(async () => {
      firePointer(window, "pointerup", { clientY: 103 })
    })
    expect(stableWorkspaceFns.applySidebarLayout).not.toHaveBeenCalled()
  })
})

// Drives the sticky overlay via the controllable virtua handle. The overlay is
// resolved from the layout effect at mount (no scroll event needed): set
// virtuaCtl.scrollOffset before render and assert the duplicated header. Real
// virtua scrolling / handoff smoothness still needs manual QA.
describe("SidebarConversationList — sticky folder header overlay", () => {
  beforeEach(() => {
    localStorage.clear() // folderExpanded persists across tests otherwise
    const folders = [folder(1, "Folder 1"), folder(2, "Folder 2")]
    // rows: F1(0) c11(1) c12(2) F2(3) c21(4) c22(5) c23(6)
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1),
        conv(12, 1),
        conv(21, 2),
        conv(22, 2),
        conv(23, 2),
      ],
    })
    store.activeTabId = null
    store.tabSpec = []
  })

  function headerCount(folderId: number): number {
    return document.querySelectorAll(`[data-folder-id="${folderId}"]`).length
  }

  it("hides the overlay at the top of the list", () => {
    virtuaCtl.scrollOffset = 0
    render(tree())
    // Only the real in-list header exists for each folder.
    expect(headerCount(1)).toBe(1)
    expect(headerCount(2)).toBe(1)
  })

  it("shows a sticky overlay for the folder scrolled through", () => {
    virtuaCtl.scrollOffset = 40 // past F1's header (offset 0), inside conv 11
    render(tree())
    // Folder 1 header is duplicated in the DOM (in-list + overlay); folder 2 is
    // not.
    expect(headerCount(1)).toBe(2)
    expect(headerCount(2)).toBe(1)
    // Only one of the two is accessible: the in-list copy is suppressed
    // (inert + aria-hidden) so the overlay is the sole tab stop / announcement.
    const f1 = document.querySelectorAll('[data-folder-id="1"]')
    expect(
      (f1[0] as HTMLElement).closest('[aria-hidden="true"]')
    ).not.toBeNull()
    expect((f1[1] as HTMLElement).closest('[aria-hidden="true"]')).toBeNull()
    // The accessible (overlay) toggle exposes its expanded state to AT.
    expect((f1[1] as HTMLElement).getAttribute("aria-expanded")).toBe("true")
  })

  it("tracks the active folder as the scroll moves into the next folder", () => {
    virtuaCtl.scrollOffset = 130 // inside folder 2 (F2 header at offset 96)
    render(tree())
    expect(headerCount(1)).toBe(1)
    expect(headerCount(2)).toBe(2)
  })

  it("collapses from the overlay and scrolls the folder header to the top", () => {
    // rAF runs synchronously so the deferred scrollToIndex is observable.
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    })
    try {
      virtuaCtl.scrollOffset = 130 // overlay shows folder 2
      render(tree())
      const headers = document.querySelectorAll('[data-folder-id="2"]')
      expect(headers.length).toBe(2)
      // headers[1] is the overlay copy (rendered after ScrollArea in DOM order).
      act(() => {
        fireEvent.click(headers[1] as HTMLElement)
      })
      // The folder collapsed (its conversation rows are gone).
      expect(document.body.textContent).not.toContain("conv-21")
      // The "Folders" section header occupies flat index 0, so folder 2's header
      // is flat index 4 → scrolled to the top, instant.
      expect(virtuaCtl.scrollToIndex).toHaveBeenCalledWith(
        4,
        expect.objectContaining({ align: "start" })
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("hides the overlay while a folder drag is in progress", () => {
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({
        top: 0,
        bottom: 600,
        left: 0,
        right: 200,
        width: 200,
        height: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect)
    try {
      virtuaCtl.scrollOffset = 40 // overlay shows folder 1
      render(tree())
      expect(headerCount(1)).toBe(2) // suppressed in-list + overlay
      // Drag a NON-sticky folder (folder 2) from its in-list header — folder 1's
      // in-list header is inert while its overlay is showing, and the overlay
      // itself has no drag grip.
      const grip = (
        document.querySelector('[data-folder-id="2"]') as HTMLElement
      ).parentElement as HTMLElement
      act(() => firePointer(grip, "pointerdown", { clientY: 100 }))
      act(() => firePointer(window, "pointermove", { clientY: 120 })) // cross 6px
      // Virtualizer unmounted → drag surface shows each folder once, overlay gone.
      expect(headerCount(1)).toBe(1)
      act(() => firePointer(window, "pointercancel", { clientY: 120 }))
    } finally {
      rectSpy.mockRestore()
    }
  })
})

describe("SidebarConversationList — scrollToActive across a worktree merge", () => {
  const EXPANDED_KEY = "workspace:sidebar-folder-expanded"

  beforeEach(() => {
    // Root folder 1 + worktree child folder 2 (parent_id = 1), one conversation
    // in each. Select the worktree conversation via the active tab.
    const folders = [folder(1, "Root"), folder(2, "Worktree", 1)]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1), conv(21, 2)],
    })
    store.activeTabId = "tab-21"
    store.tabSpec = [
      {
        id: "tab-21",
        conversationId: 21,
        agentType: "claude_code",
        folderId: 2,
        title: "conv-21",
        isPinned: false,
      },
    ]
    // Collapse the parent (root) group so the merged worktree row is initially
    // absent from the flat model.
    localStorage.setItem(EXPANDED_KEY, JSON.stringify({ 1: false }))
  })

  afterEach(() => {
    localStorage.removeItem(EXPANDED_KEY)
  })

  it("expands the parent group to reveal and scroll to a merged worktree conversation", () => {
    const ref = createRef<SidebarConversationListHandle>()
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList showCompleted sortMode="created" ref={ref} />
      </NextIntlClientProvider>
    )

    // Parent collapsed → the worktree row is not in the flat model, so no scroll
    // can resolve yet.
    expect(virtuaCtl.scrollToIndex).not.toHaveBeenCalled()

    act(() => {
      ref.current?.scrollToActive()
    })

    // The fix resolves the *display group* (parent folder 1), expands it, and the
    // deferred scroll then finds the worktree row. Pre-fix this stayed at 0
    // because it checked/expanded the child folder id (2) — never a rendered
    // group — so the row never entered the flat model.
    expect(virtuaCtl.scrollToIndex).toHaveBeenCalled()
  })
})

describe("SidebarConversationList — folder ⋯ opens the same menu as right-click", () => {
  beforeEach(() => {
    probes.card = 0
    probes.folder = 0
    const folders = [folder(1, "Folder 1")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1)],
    })
    store.activeTabId = null
    store.tabSpec = []
  })

  it("opens the folder context menu via the ⋯ button — no right-click needed", () => {
    render(tree())
    // Closed: Radix mounts the menu content lazily, so its items aren't present.
    expect(document.body.textContent).not.toContain("Manage conversations")

    // The ⋯ button dispatches a synthetic `contextmenu` event that bubbles to the
    // same <ContextMenuTrigger> the right-click uses — single source of truth.
    const moreBtn = document.querySelector('[aria-label="More options"]')
    expect(moreBtn).not.toBeNull()
    act(() => {
      fireEvent.click(moreBtn as HTMLElement)
    })

    // The identical menu is now open — assert a label unique to the folder menu.
    expect(document.body.textContent).toContain("Manage conversations")
  })
})

// AI QA #176: the remove confirm says the folder's tabs AND terminals close.
// Terminals are shared across projects, so only the ones opened for the
// project — or for one of its worktrees, which leave with it (#142) — go.
describe("SidebarConversationList — remove from workspace closes terminals", () => {
  beforeEach(() => {
    const wt = {
      ...folder(2, "wt-feature", 1),
      git_branch: "feature-x",
    } as unknown as FolderDetail
    const folders = [folder(1, "Repo"), wt, folder(3, "Other")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1), conv(31, 3)],
      removeFolderFromWorkspace: vi.fn(() => Promise.resolve()),
    })
    store.activeTabId = null
    store.tabSpec = []
    stableTerminal.closeTerminalsByFolder.mockClear()
  })

  it("closes the project's and its worktrees' terminals, not other projects'", async () => {
    render(tree())
    // Right-click the project's own header (the ⋯ button opens the same menu).
    const header = document.querySelector('[data-folder-id="1"]')
    expect(header).toBeTruthy()
    act(() => {
      fireEvent.contextMenu(header as HTMLElement)
    })
    const item = Array.from(
      document.querySelectorAll('[role="menuitem"]')
    ).find((el) => el.textContent?.includes("Remove from workspace"))
    expect(item).toBeTruthy()
    act(() => {
      fireEvent.click(item as HTMLElement)
    })
    const dialog = document.querySelector('[role="alertdialog"]')
    expect(dialog?.textContent).toContain("terminals will close")
    const confirm = within(dialog as HTMLElement).getByRole("button", {
      name: "Confirm",
    })
    await act(async () => {
      fireEvent.click(confirm)
    })

    expect(stableTerminal.closeTerminalsByFolder).toHaveBeenCalledTimes(1)
    expect(stableTerminal.closeTerminalsByFolder).toHaveBeenCalledWith([1, 2])
    expect(
      useAppWorkspaceStore.getState().removeFolderFromWorkspace
    ).toHaveBeenCalledWith(1)
  })

  // CODEG-WEB-D: the delete used to fail as an unhandled rejection, with
  // nothing on screen.
  it("says why a delete failed, offers no clean-up and reads the list again", async () => {
    const refresh = vi.fn(() => Promise.resolve())
    useAppWorkspaceStore.setState({
      conversations: [conv(11, 1), conv(21, 2), conv(31, 3)],
      refreshConversations: refresh,
    })
    toastOffers.length = 0
    const toastError = vi.spyOn(toast, "error").mockImplementation(() => 0)
    api.deleteConversation.mockRejectedValueOnce(new Error("disk is full"))
    try {
      render(tree())
      const row = document.querySelector('[data-conversation-id="21"]')
      act(() => {
        fireEvent.contextMenu(row as HTMLElement)
      })
      const del = Array.from(
        document.querySelectorAll('[role="menuitem"]')
      ).find((el) => el.textContent?.trim() === "Delete")
      act(() => {
        fireEvent.click(del as HTMLElement)
      })
      const dialog = document.querySelector('[role="alertdialog"]')
      await act(async () => {
        fireEvent.click(
          within(dialog as HTMLElement).getByRole("button", { name: "Delete" })
        )
      })
      await act(async () => {})
      expect(api.deleteConversation).toHaveBeenCalledWith(21)
      expect(toastError).toHaveBeenCalledTimes(1)
      expect(String(toastError.mock.calls[0][0])).toContain("disk is full")
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(toastOffers).toHaveLength(0)
    } finally {
      toastError.mockRestore()
      api.deleteConversation.mockClear()
    }
  })

  it("closes a deleted worktree's terminals when its clean-up removes it", async () => {
    useAppWorkspaceStore.setState({
      conversations: [conv(11, 1), conv(21, 2), conv(31, 3)],
      fetchFolders: vi.fn(() => Promise.resolve()),
    })
    toastOffers.length = 0
    try {
      render(tree())
      const row = document.querySelector('[data-conversation-id="21"]')
      expect(row).toBeTruthy()
      act(() => {
        fireEvent.contextMenu(row as HTMLElement)
      })
      const del = Array.from(
        document.querySelectorAll('[role="menuitem"]')
      ).find((el) => el.textContent?.trim() === "Delete")
      expect(del).toBeTruthy()
      act(() => {
        fireEvent.click(del as HTMLElement)
      })
      const dialog = document.querySelector('[role="alertdialog"]')
      await act(async () => {
        fireEvent.click(
          within(dialog as HTMLElement).getByRole("button", { name: "Delete" })
        )
      })
      await act(async () => {})
      expect(api.deleteConversation).toHaveBeenCalledWith(21)
      expect(toastOffers).toHaveLength(1)
      expect(stableTerminal.closeTerminalsByFolder).not.toHaveBeenCalled()

      await act(async () => {
        toastOffers[0].action?.onClick()
      })
      await act(async () => {})
      expect(api.gitRemoveWorktree).toHaveBeenCalled()
      expect(stableTerminal.closeTerminalsByFolder).toHaveBeenCalledWith([2])
    } finally {
      api.deleteConversation.mockClear()
      api.gitRemoveWorktree.mockClear()
    }
  })
})

describe("SidebarConversationList — worktree grouping (Show worktrees)", () => {
  // A repo (folder 1) with two conversations, plus a worktree child (folder 2,
  // branch "feature-x") holding one conversation.
  const wtHarness: { rerender: () => void } = { rerender: () => {} }
  function WtHarness({ showWorktrees }: { showWorktrees: boolean }) {
    const [, setTick] = useState(0)
    useEffect(() => {
      wtHarness.rerender = () => setTick((n) => n + 1)
    }, [])
    return (
      <SidebarConversationList
        showCompleted
        showWorktrees={showWorktrees}
        sortMode="created"
      />
    )
  }
  function wtTree(showWorktrees: boolean) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <WtHarness showWorktrees={showWorktrees} />
      </NextIntlClientProvider>
    )
  }

  function folderHeaderIds(): number[] {
    return Array.from(document.querySelectorAll("[data-folder-id]")).map((el) =>
      Number(el.getAttribute("data-folder-id"))
    )
  }

  beforeEach(() => {
    probes.card = 0
    probes.folder = 0
    probes.root = 0
    const wt = {
      ...folder(2, "wt-feature", 1),
      git_branch: "feature-x",
    } as unknown as FolderDetail
    const folders = [folder(1, "Repo"), wt]
    store.activeTabId = null
    store.tabSpec = []
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1), conv(12, 1), conv(21, 2)],
      // The container's live HEAD, which labels its "root" sub-group. `gitHeads`
      // has to be seeded too: it — not `branches` — is what makes the list's
      // `ensureGitHead` call short-circuit, and without it every render here
      // would fire a real transport read.
      branches: new Map([[1, "main"]]),
      gitHeads: new Map([
        [
          1,
          {
            is_repo: true,
            branch: "main",
            detached: false,
            short_sha: "abc1234",
          },
        ],
      ]),
    })
  })

  it("merges worktree conversations flat under the parent when off", () => {
    render(wtTree(false))
    // Only the repo gets a header; the worktree child is hidden and its
    // conversation is merged into the repo bucket — no container/root split.
    expect(folderHeaderIds()).toEqual([1])
    const text = document.body.textContent ?? ""
    expect(text).toContain("conv-11")
    expect(text).toContain("conv-12")
    expect(text).toContain("conv-21")
    // No worktree header → no branch label; no root sub-group (probes.root===0,
    // the unambiguous check — the "root" label is a generic word to match on).
    expect(text).not.toContain("feature-x")
    expect(probes.root).toBe(0)
  })

  it("splits the repo into a container + root sub-group + worktree sub-group when on", () => {
    render(wtTree(true))
    // Container header (repo id 1) → root sub-group header (also repo id 1, its
    // own sessions) → worktree header (id 2). The repo id appears twice: the
    // container and its root sub-group both carry it.
    expect(folderHeaderIds()).toEqual([1, 1, 2])
    const text = document.body.textContent ?? ""
    // Order: container "Repo" → "root" sub-group + its own convs → worktree
    // branch "feature-x" + the worktree's conv.
    const iRoot = text.indexOf("root")
    const iRepoConv = text.indexOf("conv-11")
    const iBranch = text.indexOf("feature-x")
    const iWtConv = text.indexOf("conv-21")
    expect(iRoot).toBeGreaterThanOrEqual(0)
    expect(iRepoConv).toBeGreaterThan(iRoot)
    expect(iBranch).toBeGreaterThan(iRepoConv)
    expect(iWtConv).toBeGreaterThan(iBranch)
    // Exactly one container header (FolderOpen) + one root sub-group (FolderRoot).
    expect(probes.folder).toBe(1)
    expect(probes.root).toBe(1)
  })

  it("labels the root sub-group with the container's live branch", () => {
    render(wtTree(true))
    // The main worktree's branch, in the same `branch [ name ]` shape the
    // worktree sibling below it uses — so the subtree reads as one column of
    // branches rather than one anonymous "root" above a list of them.
    expect(document.body.textContent).toContain("main [ root ]")
  })

  it("falls back to a bare 'root' when the container's HEAD is unknown", () => {
    // Detached HEAD, a non-repo, or simply not resolved yet. The label degrades
    // to the plain word rather than rendering empty brackets.
    useAppWorkspaceStore.setState({
      branches: new Map([[1, null]]),
      gitHeads: new Map([
        [1, { is_repo: true, branch: null, detached: true, short_sha: "abc" }],
      ]),
    })
    render(wtTree(true))
    const text = document.body.textContent ?? ""
    expect(text).not.toContain("[ root ]")
    // Still present as its own sub-group — this is a label fallback, not a
    // missing row (the glyph probe is the unambiguous check).
    expect(probes.root).toBe(1)
  })

  it("collapsing the root sub-group hides the repo's own sessions but keeps the worktree", () => {
    render(wtTree(true))
    expect(document.body.textContent).toContain("conv-11")

    // Toggle the root sub-group header (the SECOND data-folder-id=1 button, after
    // the container). Its own sessions collapse; the worktree stays visible.
    const repoHeaders = document.querySelectorAll('[data-folder-id="1"]')
    expect(repoHeaders).toHaveLength(2)
    act(() => {
      fireEvent.click(repoHeaders[1] as HTMLElement)
    })

    const text = document.body.textContent ?? ""
    expect(text).not.toContain("conv-11")
    expect(text).not.toContain("conv-12")
    // The worktree sub-group is untouched.
    expect(text).toContain("feature-x")
    expect(text).toContain("conv-21")
  })

  it("labels a worktree sub-group `branch [ directory ]`", () => {
    // What a worktree registered through `open_worktree_folder_core` looks like:
    // the alias was seeded with the branch it was created on. `git_branch` on the
    // folder row is never written by the folder flow, so without the alias every
    // worktree fell back to its (long, derived) directory name alone.
    const cur = useAppWorkspaceStore.getState()
    const aliased = cur.allFolders.map((f) =>
      f.id === 2
        ? ({
            ...f,
            git_branch: null,
            alias: "feature-x",
          } as unknown as FolderDetail)
        : f
    )
    useAppWorkspaceStore.setState({ folders: aliased, allFolders: aliased })
    render(wtTree(true))

    // Same two-part label a repo header renders: what the worktree IS in front,
    // where it lives on disk bracketed behind it.
    expect(document.body.textContent ?? "").toContain(
      "feature-x [ wt-feature ]"
    )
  })

  it("labels a worktree whose alias was cleared with its live branch", () => {
    // 清空别名后 alias 是 NULL，folder 行的 git_branch 也一直是 NULL；
    // 分支只在 store 的 branches 里（HEAD 读出来的），表头要用它。
    const cur = useAppWorkspaceStore.getState()
    const cleared = cur.allFolders.map((f) =>
      f.id === 2
        ? ({ ...f, git_branch: null, alias: null } as unknown as FolderDetail)
        : f
    )
    useAppWorkspaceStore.setState({
      folders: cleared,
      allFolders: cleared,
      branches: new Map([
        [1, "main"],
        [2, "test/relocate-1"],
      ]),
      gitHeads: new Map([
        ...cur.gitHeads,
        [
          2,
          {
            is_repo: true,
            branch: "test/relocate-1",
            detached: false,
            short_sha: "def5678",
          },
        ],
      ]),
    })
    render(wtTree(true))

    expect(document.body.textContent ?? "").toContain(
      "test/relocate-1 [ wt-feature ]"
    )
  })

  it("reads a worktree's HEAD itself when nothing has resolved it yet", async () => {
    // 工作树不是激活的 folder 时没有轮询，侧栏要自己读一次 HEAD，
    // 否则别名一清空表头就只剩目录名。
    const cur = useAppWorkspaceStore.getState()
    const cleared = cur.allFolders.map((f) =>
      f.id === 2
        ? ({ ...f, git_branch: null, alias: null } as unknown as FolderDetail)
        : f
    )
    useAppWorkspaceStore.setState({ folders: cleared, allFolders: cleared })
    api.getGitHead.mockClear()
    render(wtTree(true))
    await act(async () => {})

    expect(api.getGitHead).toHaveBeenCalledWith("/p/2")
    expect(document.body.textContent ?? "").toContain(
      "test/relocate-1 [ wt-feature ]"
    )
  })

  it("leaves a worktree with no branch or alias on its bare directory name", () => {
    const cur = useAppWorkspaceStore.getState()
    const bare = cur.allFolders.map((f) =>
      f.id === 2
        ? ({ ...f, git_branch: null, alias: null } as unknown as FolderDetail)
        : f
    )
    // HEAD 已知、但不在任何分支上（detached），不再去读。
    useAppWorkspaceStore.setState({
      folders: bare,
      allFolders: bare,
      gitHeads: new Map([
        ...cur.gitHeads,
        [2, { is_repo: true, branch: null, detached: true, short_sha: "abc" }],
      ]),
    })
    render(wtTree(true))

    const text = document.body.textContent ?? ""
    expect(text).toContain("wt-feature")
    // No alias to lead with, so no empty brackets trailing the name either.
    expect(text).not.toContain("[ wt-feature ]")
  })

  it("keeps the connector spine continuous through an empty worktree sub-group", () => {
    // Add a second worktree (folder 3) with NO conversations → it renders the
    // empty-folder hint. That empty row must still draw the container spine
    // (ancestor rail) so the vertical connector doesn't break at "no
    // conversations".
    const wtEmpty = {
      ...folder(3, "wt-empty", 1),
      git_branch: "feature-y",
    } as unknown as FolderDetail
    const cur = useAppWorkspaceStore.getState()
    useAppWorkspaceStore.setState({
      folders: [...cur.folders, wtEmpty],
      allFolders: [...cur.allFolders, wtEmpty],
    })
    render(wtTree(true))

    const hint = enMessages.Folder.sidebar.emptyFolderHint
    const hintSpan = Array.from(document.querySelectorAll("span")).find(
      (s) => s.textContent === hint
    )
    expect(hintSpan).toBeTruthy()
    // The empty row (the hint span's row container) carries an ancestor rail.
    const row = hintSpan!.closest("div")
    expect(row?.querySelector("[data-subsession-rail]")).not.toBeNull()
  })

  it("keeps the single-status-event budget (1 card, 0 headers) with worktrees on", () => {
    render(wtTree(true))
    // Initial mount: all three conversations render a card.
    expect(probes.card).toBe(3)

    // Replace exactly the worktree's conversation (conv 21) with a new object;
    // every other summary keeps its identity (mirrors updateConversationLocal).
    const prev = useAppWorkspaceStore.getState().conversations
    const next = prev.slice()
    const idx = next.findIndex((c) => c.id === 21)
    next[idx] = { ...next[idx], status: "completed" }

    probes.card = 0
    probes.folder = 0
    probes.root = 0
    act(() => {
      useAppWorkspaceStore.setState({ conversations: next })
    })
    act(() => wtHarness.rerender())

    // Only the changed card re-renders; the container header AND the root
    // sub-group header (both keyed off `folders`, unchanged by a status event)
    // bail out, so the container split costs nothing extra per event. (The
    // worktree header shares the same memo + folder-derived props, so 0 root/
    // folder re-renders is sufficient evidence it bails too.)
    expect(probes.card).toBe(1)
    expect(probes.folder).toBe(0)
    expect(probes.root).toBe(0)
  })

  describe("while tabs follow the folder", () => {
    beforeEach(() => resetFolderTabsStore())
    afterEach(() => resetFolderTabsStore())

    // The container's header and its root row both carry the repo's id; the
    // worktree's header carries its own.
    const containerHeader = () =>
      document.querySelectorAll<HTMLElement>('[data-folder-id="1"]')[0]!
    const rootHeader = () =>
      document.querySelectorAll<HTMLElement>('[data-folder-id="1"]')[1]
    const worktreeHeader = () =>
      document.querySelector<HTMLElement>('[data-folder-id="2"]')
    const marked = (header: HTMLElement | null | undefined) =>
      header?.parentElement?.hasAttribute("data-scope-selected") ?? false

    it("marks the root row, not the container above it, for the repo's own scope", () => {
      act(() => {
        useFolderTabsStore.setState({ enabled: true, scope: 1 })
      })
      render(wtTree(true))
      expect(marked(rootHeader())).toBe(true)
      expect(rootHeader()).toHaveAttribute("aria-current", "true")
      expect(marked(containerHeader())).toBe(false)
      expect(containerHeader()).not.toHaveAttribute("aria-current")

      act(() => {
        fireEvent.click(worktreeHeader()!)
      })
      expect(useFolderTabsStore.getState().scope).toBe(2)
      expect(marked(worktreeHeader())).toBe(true)
      expect(marked(rootHeader())).toBe(false)
      // Selecting the container still selects its main worktree — the root
      // row — and the container stays unmarked.
      act(() => {
        fireEvent.click(containerHeader())
      })
      expect(useFolderTabsStore.getState().scope).toBe(1)
      expect(marked(rootHeader())).toBe(true)
      expect(marked(containerHeader())).toBe(false)
      expect(marked(worktreeHeader())).toBe(false)

      act(() => {
        fireEvent.click(rootHeader()!)
      })
      expect(useFolderTabsStore.getState().scope).toBe(1)
      expect(marked(rootHeader())).toBe(true)
      expect(marked(containerHeader())).toBe(false)
    })

    it("marks a folded container for the scope folded away inside it", () => {
      act(() => {
        useFolderTabsStore.setState({ enabled: true, scope: 2 })
      })
      render(wtTree(true))
      expect(marked(containerHeader())).toBe(false)
      // Fold the container: its disclosure button sits right after its row
      // button.
      act(() => {
        fireEvent.click(containerHeader().nextElementSibling as HTMLElement)
      })
      expect(worktreeHeader()).toBeNull()
      expect(rootHeader()).toBeUndefined()
      expect(marked(containerHeader())).toBe(true)

      act(() => {
        useFolderTabsStore.setState({ scope: 1 })
      })
      expect(marked(containerHeader())).toBe(true)
      act(() => {
        useFolderTabsStore.setState({ scope: "global" })
      })
      expect(marked(containerHeader())).toBe(false)

      // Unfolded, the rows that show the scopes take the mark back.
      act(() => {
        fireEvent.click(containerHeader().nextElementSibling as HTMLElement)
      })
      act(() => {
        useFolderTabsStore.setState({ scope: 1 })
      })
      expect(marked(rootHeader())).toBe(true)
      expect(marked(containerHeader())).toBe(false)
    })
  })
})

describe("SidebarConversationList — Recent section", () => {
  function recentTree(showRecent: boolean) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent={showRecent}
          sortMode="created"
        />
      </NextIntlClientProvider>
    )
  }

  const RECENT = enMessages.Folder.sidebar.sectionRecent

  beforeEach(() => {
    probes.card = 0
    const folders = [folder(1, "Repo")]
    store.activeTabId = null
    store.tabSpec = []
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1),
        // A folderless chat-mode conversation and a conversation whose folder
        // is NOT open — Recent must take the first and drop the second.
        conv(12, 99, { kind: "chat" }),
        conv(13, 42),
      ],
    })
  })

  it("renders nothing for the section when showRecent is off", () => {
    render(recentTree(false))
    expect(document.body.textContent).not.toContain(RECENT)
    // Each conversation renders exactly one card (no Recent duplicates).
    expect(probes.card).toBe(2)
  })

  it("lists folder and chat conversations together, without duplicate React keys", () => {
    // A duplicated key would make React drop one of the two rows and log an
    // error; assert on the console as well as the card count.
    const errors: unknown[][] = []
    const spy = vi
      .spyOn(console, "error")
      .mockImplementation((...args: unknown[]) => {
        errors.push(args)
      })
    try {
      render(recentTree(true))
      // 2 reachable conversations × (canonical row + Recent row) = 4 cards.
      expect(probes.card).toBe(4)
      expect(errors).toEqual([])
    } finally {
      spy.mockRestore()
    }

    expect(document.body.textContent).toContain(RECENT)
    // conv-13 lives in a folder that is not open, so it is unreachable in the
    // Folders section and must stay out of Recent too.
    expect(document.body.textContent).not.toContain("conv-13")
  })

  it("collapses independently of the other sections", () => {
    render(recentTree(true))
    const header = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent === RECENT
    )
    expect(header).toBeTruthy()
    act(() => {
      fireEvent.click(header!)
    })
    // Its rows are gone; the Folders section's copies remain.
    expect(probes.card).toBe(4)
    expect(document.body.textContent).toContain("conv-11")
    expect(
      Array.from(document.querySelectorAll("[data-conversation-id]"))
    ).toHaveLength(2)
  })

  it("orders by last activity even though the sidebar sorts by creation time", () => {
    // The list under test is `sortMode="created"`. conv-11 was created first
    // but touched last; conv-12 is newer but idle. A section called "Recent"
    // must lead with conv-11 and show its activity stamp, not its birth date.
    // Timestamps hang off the real clock: this suite runs on real timers.
    const t0 = Date.now()
    // The collapse test above persists `{recent: true}` into
    // `workspace:sidebar-section-collapsed`, and the list hydrates from it.
    localStorage.clear()
    useAppWorkspaceStore.setState({
      conversations: [
        conv(11, 1, {
          created_at: new Date(t0 - 5 * MINUTE).toISOString(),
          updated_at: new Date(t0 - 30_000).toISOString(),
        }),
        conv(12, 1, {
          created_at: new Date(t0 - 4 * MINUTE).toISOString(),
          updated_at: new Date(t0 - 3 * MINUTE).toISOString(),
        }),
      ],
    })
    render(recentTree(true))

    // The Folders section emits the canonical copies first (creation order:
    // conv-12 is newer); everything after them is the Recent duplicate, in
    // activity order (conv-11 was touched last). Each row's text is its title
    // followed by its age label. #1557: every copy reads its last activity
    // ("now" for 30s ago, "3m"), so a conversation's Folders copy and its
    // Recent copy agree even while the folder is sorted by creation time.
    const rows = Array.from(document.querySelectorAll("[data-conv-key]"))
    expect(rows.map((el) => el.textContent)).toEqual([
      "conv-123m",
      "conv-11now",
      "conv-11now",
      "conv-123m",
    ])
  })

  describe("paging", () => {
    // `recentLimit` starts at RECENT_PAGE_SIZE and only ever grew, so a list
    // expanded a few pages deep stayed that way for the rest of the session.
    // These cover the way back out.
    //
    // A literal rather than the constant: ten rows a page is the product
    // decision these assertions pin, so a changed page size has to be a
    // deliberate edit here too.
    const PAGE = 10
    const TOTAL = PAGE + 4

    // The folder lists its first page of sessions (FOLDER_PAGE_SIZE) and Recent
    // re-lists them, so total cards = folder page + recent slice. Counting the
    // Recent slice alone keeps the assertions readable.
    const FOLDER_PAGE = 5
    const recentRowCount = () =>
      Array.from(document.querySelectorAll("[data-conversation-id]")).length -
      FOLDER_PAGE

    const buttonWithText = (text: string) =>
      Array.from(document.querySelectorAll("button")).find((b) =>
        b.textContent?.includes(text)
      )
    const resetButton = () =>
      Array.from(document.querySelectorAll("button")).find(
        (b) => b.getAttribute("aria-label") === resetLabel
      )

    const showMoreLabel = (count: number) =>
      enMessages.Folder.sidebar.showMoreRecent.replace("{count}", String(count))
    const resetLabel = enMessages.Folder.sidebar.resetRecentLimit.replace(
      "{count}",
      String(PAGE)
    )

    beforeEach(() => {
      // The collapse test above persists `{recent: true}` into
      // `workspace:sidebar-section-collapsed`, and the list hydrates from it —
      // leave it and this whole section renders collapsed (zero rows).
      localStorage.clear()
      const folders = [folder(1, "Repo")]
      useAppWorkspaceStore.setState({
        folders,
        allFolders: folders,
        conversations: Array.from({ length: TOTAL }, (_, i) => conv(i + 1, 1)),
      })
    })

    it("folds a multi-page list back to the first page", () => {
      render(recentTree(true))
      expect(recentRowCount()).toBe(PAGE)
      // No reset on an untouched first page — there is nothing to fold back.
      expect(resetButton()).toBeUndefined()

      act(() => {
        fireEvent.click(buttonWithText(showMoreLabel(TOTAL - PAGE))!)
      })
      expect(recentRowCount()).toBe(TOTAL)

      // Everything is out, so the footer survives as a reset-only row: the
      // "show more" label is gone but the row itself is still the way back.
      expect(buttonWithText(showMoreLabel(0))).toBeUndefined()
      act(() => {
        fireEvent.click(buttonWithText(resetLabel)!)
      })
      expect(recentRowCount()).toBe(PAGE)
    })

    it("offers the reset at the row's right edge while pages remain", () => {
      // 3 pages' worth, so one "show more" click still leaves a remainder and
      // the footer keeps both affordances at once.
      const conversations = Array.from({ length: PAGE * 3 }, (_, i) =>
        conv(i + 1, 1)
      )
      useAppWorkspaceStore.setState({ conversations })
      render(recentTree(true))

      act(() => {
        fireEvent.click(buttonWithText(showMoreLabel(PAGE * 2))!)
      })
      const recentRows = recentRowCount
      expect(recentRows()).toBe(PAGE * 2)
      // Still more to reveal…
      expect(buttonWithText(showMoreLabel(PAGE))).toBeDefined()
      // …and the icon-only reset is a SIBLING of the row button, not nested
      // (buttons cannot nest) — so it is reachable on its own.
      const reset = resetButton()
      expect(reset).toBeDefined()
      expect(reset!.querySelector("button")).toBeNull()

      act(() => {
        fireEvent.click(reset!)
      })
      expect(recentRows()).toBe(PAGE)
    })

    it("keeps keyboard focus on the footer through a reset", () => {
      // The icon reset unmounts itself on activation, so without an explicit
      // hand-off focus falls to <body> — a keyboard user lands back at the top
      // of the document. Covers both variants: the icon (which disappears) and
      // the reset-only row (whose button survives as "show more").
      useAppWorkspaceStore.setState({
        conversations: Array.from({ length: PAGE * 3 }, (_, i) =>
          conv(i + 1, 1)
        ),
      })
      render(recentTree(true))
      act(() => {
        fireEvent.click(buttonWithText(showMoreLabel(PAGE * 2))!)
      })

      const icon = resetButton()!
      act(() => {
        icon.focus()
        fireEvent.click(icon)
      })
      expect(document.activeElement).not.toBe(document.body)
      const footer = buttonWithText(showMoreLabel(PAGE * 2))!
      expect(document.activeElement).toBe(footer)

      // Now the reset-only variant: reveal everything, then reset from the row.
      act(() => {
        fireEvent.click(buttonWithText(showMoreLabel(PAGE * 2))!)
      })
      act(() => {
        fireEvent.click(buttonWithText(showMoreLabel(PAGE))!)
      })
      const rowReset = buttonWithText(resetLabel)!
      act(() => {
        rowReset.focus()
        fireEvent.click(rowReset)
      })
      expect(document.activeElement).not.toBe(document.body)
      expect(document.activeElement).toBe(
        buttonWithText(showMoreLabel(PAGE * 2))
      )
    })
  })

  describe("kind filter", () => {
    const FILTER_KEY = "workspace:sidebar-recent-filter"
    const { noRecent, noRecentChats, noRecentFolders } =
      enMessages.Folder.sidebar

    // Cards rendered for one conversation: its canonical row (Folders or
    // Chat), plus a second one while Recent lists it too.
    const cardsFor = (id: number) =>
      document.querySelectorAll(`[data-conversation-id="${id}"]`).length

    // Radix arms its outside-pointer listener in a `setTimeout(0)` and jsdom has
    // no `PointerEvent`, so drive the header menu with real `MouseEvent`s under
    // the pointer-event names (same recipe as sidebar-section-header.test.tsx).
    async function settle() {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    }
    function press(target: Element) {
      for (const type of ["pointerdown", "pointerup", "click"]) {
        fireEvent(
          target,
          new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 })
        )
      }
    }
    // Open the header menu from the trigger carrying `triggerLabel` and pick
    // the option whose text is `option`.
    async function pick(triggerLabel: string, option: string) {
      await settle()
      press(document.querySelector(`[aria-label="${triggerLabel}"]`)!)
      await settle()
      const item = Array.from(
        document.querySelectorAll('[role="menuitemradio"]')
      ).find((el) => el.textContent === option)
      expect(item).toBeDefined()
      press(item!)
    }

    beforeEach(() => {
      // The collapse test above persists `{recent: true}`; left in place the
      // section renders collapsed, with no rows for a filter to narrow.
      localStorage.clear()
    })

    afterEach(() => {
      // The describes after this one reset only the storage keys they use, so
      // a filter left behind would quietly narrow Recent in all of them.
      localStorage.removeItem(FILTER_KEY)
    })

    it("restores the persisted filter on mount", () => {
      localStorage.setItem(FILTER_KEY, "chats")
      render(recentTree(true))
      // conv-12 (chat) stays in Recent; conv-11 (folder) keeps only its
      // Folders row.
      expect(cardsFor(12)).toBe(2)
      expect(cardsFor(11)).toBe(1)
    })

    it.each([
      // Only a folder conversation left, so "chats" empties Recent…
      { filter: "chats", only: conv(11, 1), hint: noRecentChats },
      // …and only a chat, so "folders" does.
      {
        filter: "folders",
        only: conv(12, 99, { kind: "chat" }),
        hint: noRecentFolders,
      },
    ])(
      "names the $filter filter when it narrows Recent to nothing",
      ({ filter, only, hint }) => {
        localStorage.setItem(FILTER_KEY, filter)
        useAppWorkspaceStore.setState({ conversations: [only] })
        render(recentTree(true))
        const text = document.body.textContent
        expect(text).toContain(hint)
        // Exactly one hint: neither the other filter's nor the unfiltered one.
        for (const other of [noRecent, noRecentChats, noRecentFolders]) {
          if (other !== hint) expect(text).not.toContain(other)
        }
      }
    )

    it("applies, persists and undoes a pick from the header menu", async () => {
      render(recentTree(true))
      expect(cardsFor(11)).toBe(2)
      expect(cardsFor(12)).toBe(2)

      await pick("Show in Recent: All", "Folders")
      expect(localStorage.getItem(FILTER_KEY)).toBe("folders")
      expect(cardsFor(11)).toBe(2)
      expect(cardsFor(12)).toBe(1)

      // Back to All from the (now relabelled) trigger: both kinds return.
      await pick("Show in Recent: Folders", "All")
      expect(localStorage.getItem(FILTER_KEY)).toBe("all")
      expect(cardsFor(11)).toBe(2)
      expect(cardsFor(12)).toBe(2)
    })
  })
})

describe("SidebarConversationList — time labels", () => {
  beforeEach(() => {
    // Section collapse and folder expansion persist across tests otherwise.
    localStorage.clear()
    const folders = [folder(1, "Repo")]
    store.activeTabId = null
    store.tabSpec = []
    useAppWorkspaceStore.setState({ folders, allFolders: folders })
  })

  it("labels Chat rows with the last activity they are ordered by", () => {
    // The list under test is `sortMode="created"`, and Chat orders by last
    // activity regardless. Timestamps hang off the real clock: this suite runs
    // on real timers, and the list's `now` is read at mount.
    const t0 = Date.now()
    const HOUR = 60 * MINUTE
    useAppWorkspaceStore.setState({
      conversations: [
        // Started two days ago, used 30s ago: Chat lists it first.
        conv(21, 99, {
          kind: "chat",
          created_at: new Date(t0 - 48 * HOUR).toISOString(),
          updated_at: new Date(t0 - 30_000).toISOString(),
        }),
        conv(22, 99, {
          kind: "chat",
          created_at: new Date(t0 - HOUR).toISOString(),
          updated_at: new Date(t0 - HOUR).toISOString(),
        }),
        // Pinned (ordered by pin time) and Folders (ordered by creation here)
        // read their last activity too (#1557).
        conv(23, 99, {
          kind: "chat",
          created_at: new Date(t0 - 3 * HOUR).toISOString(),
          updated_at: new Date(t0 - 30_000).toISOString(),
          pinned_at: new Date(t0 - 30_000).toISOString(),
        }),
        conv(24, 1, {
          created_at: new Date(t0 - 5 * MINUTE).toISOString(),
          updated_at: new Date(t0 - 30_000).toISOString(),
        }),
      ],
    })
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList showCompleted sortMode="created" />
      </NextIntlClientProvider>
    )

    // Pinned, Folders, then Chat; each row's text is its title followed by
    // its age label. Chat reads "now" above "1h" (its order), not "2d" above
    // "1h".
    const rows = Array.from(document.querySelectorAll("[data-conv-key]"))
    expect(rows.map((el) => el.textContent)).toEqual([
      "conv-23now",
      "conv-24now",
      "conv-21now",
      "conv-221h",
    ])
  })
})

describe("SidebarConversationList — expand / collapse all", () => {
  const SECTION_COLLAPSED_KEY = "workspace:sidebar-section-collapsed"
  const FOLDER_EXPANDED_KEY = "workspace:sidebar-folder-expanded"
  const { sectionPinned, sectionFolders, sectionChats, sectionRecent } =
    enMessages.Folder.sidebar
  const ALL_SECTIONS = [
    sectionPinned,
    sectionFolders,
    sectionChats,
    sectionRecent,
  ]

  // The section header's toggle carries the state under test; its textContent is
  // exactly the label (the chevron is an svg).
  const sectionHeader = (label: string) =>
    Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent === label
    )
  const expandedOf = (label: string) =>
    sectionHeader(label)?.getAttribute("aria-expanded")

  function renderList() {
    const ref = createRef<SidebarConversationListHandle>()
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          sortMode="created"
          ref={ref}
        />
      </NextIntlClientProvider>
    )
    return ref
  }

  beforeEach(() => {
    localStorage.removeItem(SECTION_COLLAPSED_KEY)
    localStorage.removeItem(FOLDER_EXPANDED_KEY)
    const folders = [folder(1, "Repo")]
    store.activeTabId = null
    store.tabSpec = []
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        // conv-11 is folder-bound (Folders + Recent), conv-12 is folderless
        // chat mode (Chat + Recent only), conv-14 is pinned (Pinned only).
        conv(11, 1),
        conv(12, 99, { kind: "chat" }),
        conv(14, 1, { pinned_at: new Date(FIXED).toISOString() }),
      ],
    })
  })

  afterEach(() => {
    localStorage.removeItem(SECTION_COLLAPSED_KEY)
    localStorage.removeItem(FOLDER_EXPANDED_KEY)
  })

  it("closes all four section headers, not just the folder groups", () => {
    const ref = renderList()
    for (const label of ALL_SECTIONS) expect(expandedOf(label)).toBe("true")

    act(() => ref.current?.collapseAll())

    for (const label of ALL_SECTIONS) expect(expandedOf(label)).toBe("false")
    // Not just the header state — every row is actually gone. The three
    // conversations cover the three ways a row can reach the list: conv-11 via
    // a folder group, conv-12 (folderless chat mode) via Chat + Recent, conv-14
    // via Pinned. What is left is four headers and nothing under them.
    for (const title of ["conv-11", "conv-12", "conv-14"])
      expect(document.body.textContent).not.toContain(title)
    expect(document.querySelectorAll("[data-conversation-id]")).toHaveLength(0)
    expect(
      JSON.parse(localStorage.getItem(SECTION_COLLAPSED_KEY) ?? "{}")
    ).toMatchObject({ pinned: true, folders: true, chats: true, recent: true })
  })

  it("re-opens every section AND the folder groups under them on expandAll", () => {
    const ref = renderList()
    act(() => ref.current?.collapseAll())
    act(() => ref.current?.expandAll())

    for (const label of ALL_SECTIONS) expect(expandedOf(label)).toBe("true")
    // Section collapse and per-folder collapse are stored separately, so
    // re-opening "Folders" is not enough on its own — conv-11 is only back if
    // its folder group was restored too.
    for (const title of ["conv-11", "conv-12", "conv-14"])
      expect(document.body.textContent).toContain(title)
    expect(
      JSON.parse(localStorage.getItem(SECTION_COLLAPSED_KEY) ?? "{}")
    ).toMatchObject({
      pinned: false,
      folders: false,
      chats: false,
      recent: false,
    })
  })

  it("is idempotent — a second collapseAll writes nothing new", () => {
    const ref = renderList()
    act(() => ref.current?.collapseAll())
    const afterFirst = localStorage.getItem(SECTION_COLLAPSED_KEY)

    act(() => ref.current?.collapseAll())

    expect(localStorage.getItem(SECTION_COLLAPSED_KEY)).toBe(afterFirst)
    for (const label of ALL_SECTIONS) expect(expandedOf(label)).toBe("false")
  })
})

describe("SidebarConversationList — folder groups", () => {
  function group(
    id: number,
    name: string,
    sortOrder: number,
    color = "inherit"
  ) {
    return { id, name, color, sort_order: sortOrder }
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: FIXED })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("renders a group heading and nests its member folder under it", () => {
    // sort_order 1/2/3 across the shared top-level space: loose folder, then
    // the group, then another loose folder — the interleaving the feature is for.
    const folders = [
      { ...folder(1, "Loose A"), sort_order: 1, group_id: null },
      { ...folder(5, "Member"), sort_order: 1, group_id: 7 },
      { ...folder(9, "Loose B"), sort_order: 3, group_id: null },
    ] as FolderDetail[]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      folderGroups: [group(7, "Work", 2)],
      conversations: [],
    })
    const { getByText, container } = render(tree())

    expect(getByText("Work")).not.toBeNull()
    // Rendered order follows the shared sort_order space, not "groups last".
    const labels = Array.from(
      container.querySelectorAll("[data-folder-id], [data-folder-group-id]")
    ).map((el) =>
      el.getAttribute("data-folder-group-id")
        ? `group:${el.getAttribute("data-folder-group-id")}`
        : `folder:${el.getAttribute("data-folder-id")}`
    )
    expect(labels).toEqual(["folder:1", "group:7", "folder:5", "folder:9"])
  })

  it("shows the empty hint for a group with no folders", () => {
    useAppWorkspaceStore.setState({
      folders: [],
      allFolders: [],
      folderGroups: [group(7, "Work", 1)],
      conversations: [conv(11, 1)],
    })
    const { getByText } = render(tree())
    // A freshly created group is empty and must still render something to
    // drag into.
    expect(getByText("No folders in this group")).not.toBeNull()
  })

  it("collapsing a group hides its members and persists the state", () => {
    const folders = [
      { ...folder(5, "Member"), sort_order: 1, group_id: 7 },
    ] as FolderDetail[]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      folderGroups: [group(7, "Work", 1)],
      conversations: [],
    })
    const { container, getByText } = render(tree())
    expect(container.querySelector('[data-folder-id="5"]')).not.toBeNull()

    act(() => {
      fireEvent.click(getByText("Work"))
    })
    expect(container.querySelector('[data-folder-id="5"]')).toBeNull()
    expect(
      JSON.parse(
        localStorage.getItem("workspace:sidebar-folder-group-expanded") ?? "{}"
      )
    ).toEqual({ 7: false })
  })

  // The heading's badge counts RUNNING sessions across the whole group (the
  // folder header's badge, one level up) — not how many folders it holds.
  function groupWith(
    members: number[],
    conversations: DbConversationSummary[],
    groupColor = "inherit"
  ) {
    // The collapse test above persists `{7: false}` and nothing clears
    // localStorage between tests, so a group seeded here would start collapsed
    // (members hidden) purely because of test order.
    localStorage.removeItem("workspace:sidebar-folder-group-expanded")
    const folders = members.map(
      (id, i) =>
        ({
          ...folder(id, `Member ${id}`),
          sort_order: i + 1,
          group_id: 7,
        }) as FolderDetail
    )
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      folderGroups: [group(7, "Work", 1, groupColor)],
      conversations,
    })
  }

  it("badges the group with the running sessions of ALL its folders", () => {
    groupWith(
      [5, 6],
      [
        conv(11, 5, { status: "in_progress" }),
        conv(12, 5, { status: "done" }),
        conv(13, 6, { status: "in_progress" }),
      ]
    )
    const { container } = render(tree())

    const heading = container.querySelector('[data-folder-group-id="7"]')
    expect(heading?.textContent).toContain("2")
    // Same label the folder headers use, so the two badges read as one signal.
    expect(
      heading?.querySelector('[title="2 sessions running"]')
    ).not.toBeNull()
  })

  // #435: a「?」session has no live process moving it — not running.
  it("leaves a「?」session out of the folder and group running badges", () => {
    groupWith([5], [conv(11, 5, { status: "pending_review" })])
    act(() =>
      replaceServerBackgroundPending([
        {
          conversation_id: 11,
          count: 0,
          names: [],
          state: "uncertain",
          reason: "agent_exited",
          tasks: [],
        },
      ])
    )
    try {
      const { container } = render(tree())
      const heading = container.querySelector('[data-folder-group-id="7"]')
      expect(heading?.textContent).toBe("Work")
      expect(container.querySelector('[title$="running"]')).toBeNull()
    } finally {
      useBackgroundPendingStore.setState({
        bySession: new Map(),
        byConversation: new Map(),
      })
    }
  })

  // #2793：等批准的会话只算「等你回复」，不进文件夹和分组的「进行中」角标。
  it("leaves a session waiting on the user out of the running badges", () => {
    groupWith(
      [5],
      [
        conv(11, 5, { status: "in_progress" }),
        conv(12, 5, { status: "in_progress" }),
      ]
    )
    act(() =>
      useAwaitingUserStore.setState({
        byConversation: new Map([[12, "permission" as const]]),
      })
    )
    try {
      const { container } = render(tree())
      expect(
        container.querySelector('[title="1 session running"]')
      ).not.toBeNull()
      expect(container.querySelector('[title="2 sessions running"]')).toBeNull()

      act(() => useAwaitingUserStore.setState({ byConversation: new Map() }))
      expect(container.querySelector('[title="1 session running"]')).toBeNull()
      expect(
        container.querySelector('[title="2 sessions running"]')
      ).not.toBeNull()
    } finally {
      useAwaitingUserStore.setState({ byConversation: new Map() })
    }
  })

  it("renders no group badge when nothing in it is running", () => {
    groupWith([5], [conv(11, 5, { status: "done" })])
    const { container } = render(tree())

    const heading = container.querySelector('[data-folder-group-id="7"]')
    expect(heading?.textContent).toBe("Work")
  })

  // A folder / group colour is a label for the ROW, not a skin for the sessions
  // under it: the list must not wrap anything in a `data-theme` scope any more.
  it("never re-themes conversation cards with the folder colour", () => {
    groupWith([5], [conv(11, 5)])
    const { container } = render(tree())

    expect(container.querySelector("[data-conversation-id]")).not.toBeNull()
    expect(container.querySelectorAll("[data-theme]")).toHaveLength(0)
  })

  // The colour lands on the title text of both row kinds, through the same
  // mechanism, so a group and a folder tint identically.
  it("tints the group and folder titles with the chosen colour", () => {
    groupWith([5], [], "red")
    const { getByText } = render(tree())

    // `folder()` seeds every folder as "blue".
    for (const title of [getByText("Member 5"), getByText("Work")]) {
      expect(title.className).toContain("folder-title-tint")
      expect(title.className).not.toContain("text-sidebar-foreground/")
      const style = title.getAttribute("style") ?? ""
      expect(style).toContain("--folder-title-light")
      expect(style).toContain("--folder-title-dark")
    }
  })

  // `inherit` is the default, and it must stay on the plain sidebar colour —
  // the same one a folder title falls back to — rather than pick a tint.
  it("leaves an uncoloured group title on the default sidebar colour", () => {
    groupWith([5], [])
    const title = render(tree()).getByText("Work")

    expect(title.className).toContain("text-sidebar-foreground/75")
    expect(title.className).not.toContain("folder-title-tint")
    expect(title.getAttribute("style")).toBeNull()
  })

  // A group heading carries the Folders heading's Clone Repository / Open
  // Folder pair, and whatever folder they open is filed into that group.
  describe("adding a folder from a group heading", () => {
    const GROUP_EXPANDED_KEY = "workspace:sidebar-folder-group-expanded"
    const setFolderGroup = vi.fn<
      (folderId: number, groupId: number | null) => Promise<void>
    >(() => Promise.resolve())

    // Collapsing persists, and nothing else clears this key between tests.
    afterEach(() => {
      localStorage.removeItem(GROUP_EXPANDED_KEY)
    })

    beforeEach(() => {
      setFolderGroup.mockClear()
      folderDialogs.clone = null
      folderDialogs.browser = null
      localStorage.removeItem(GROUP_EXPANDED_KEY)
      const folders = [
        { ...folder(5, "Member"), sort_order: 1, group_id: 7 },
        { ...folder(9, "Loose"), sort_order: 2, group_id: null },
      ] as FolderDetail[]
      useAppWorkspaceStore.setState({
        folders,
        allFolders: folders,
        folderGroups: [group(7, "Work", 1)],
        conversations: [],
        setFolderGroup,
      })
    })

    /** The heading row of group 7 — the toggle and its trailing actions. */
    function groupRow() {
      const toggle = document.querySelector('[data-folder-group-id="7"]')
      if (!toggle?.parentElement) throw new Error("group 7 heading not found")
      return within(toggle.parentElement)
    }

    /** The Folders section heading's action with this label — the one copy of
     *  it that is NOT inside a group heading. */
    function headingAction(label: string): HTMLElement {
      const groupHeading = document.querySelector('[data-folder-group-id="7"]')
        ?.parentElement as HTMLElement | null | undefined
      const match = Array.from(
        document.querySelectorAll<HTMLElement>(`[aria-label="${label}"]`)
      ).find((el) => !groupHeading?.contains(el))
      if (!match) throw new Error(`Folders heading action ${label} not found`)
      return match
    }

    /** A folder as `openFolder` resolves it: brand new, so at the top level. */
    function opened(id: number, overrides: Partial<FolderDetail> = {}) {
      return {
        ...folder(id, `Opened ${id}`),
        sort_order: 3,
        group_id: null,
        ...overrides,
      } as FolderDetail
    }

    async function report(
      dialog: FolderDialogProbe | null,
      detail: FolderDetail
    ) {
      await act(async () => {
        dialog?.onFolderOpened?.(detail)
        // The placement awaits the (stubbed) move before it opens the group.
        await Promise.resolve()
      })
    }

    it("files a folder opened from the group's Open Folder into the group", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })
      expect(folderDialogs.browser?.open).toBe(true)

      await report(folderDialogs.browser, opened(42))

      expect(setFolderGroup).toHaveBeenCalledTimes(1)
      expect(setFolderGroup).toHaveBeenCalledWith(42, 7)
    })

    it("files a repository cloned from the group into the group", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Clone Repository"))
      })
      expect(folderDialogs.clone?.open).toBe(true)

      await report(folderDialogs.clone, opened(42))

      expect(setFolderGroup).toHaveBeenCalledTimes(1)
      expect(setFolderGroup).toHaveBeenCalledWith(42, 7)
    })

    it("leaves folders added from the Folders heading at the top level", async () => {
      render(tree())
      act(() => {
        fireEvent.click(headingAction("Open Folder"))
      })
      expect(folderDialogs.browser?.open).toBe(true)
      await report(folderDialogs.browser, opened(42))

      act(() => {
        fireEvent.click(headingAction("Clone Repository"))
      })
      expect(folderDialogs.clone?.open).toBe(true)
      await report(folderDialogs.clone, opened(43))

      expect(setFolderGroup).not.toHaveBeenCalled()
    })

    it("files a clone into the group it started from, even if the dialog is reopened elsewhere", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Clone Repository"))
      })
      // What a slow clone keeps hold of: the callback of the render its Clone
      // click happened in (see the CloneDialog test pinning that side).
      const startedFromGroup = folderDialogs.clone?.onFolderOpened
      act(() => {
        fireEvent.click(headingAction("Clone Repository"))
      })
      expect(folderDialogs.clone?.onFolderOpened).not.toBe(startedFromGroup)

      await act(async () => {
        startedFromGroup?.(opened(42))
        await Promise.resolve()
      })

      expect(setFolderGroup).toHaveBeenCalledTimes(1)
      expect(setFolderGroup).toHaveBeenCalledWith(42, 7)
    })

    it("files every root one open-folder session opens", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })

      // The dialog's "Change" step goes back and opens another root; both
      // were opened from this group.
      await report(folderDialogs.browser, opened(42))
      await report(folderDialogs.browser, opened(43))

      expect(setFolderGroup.mock.calls).toEqual([
        [42, 7],
        [43, 7],
      ])
    })

    it("does not carry a group into a later opening from the Folders heading", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })
      // The dialog is closed without opening anything, then reopened from the
      // section heading: that opening names no group, so none may stick.
      act(() => {
        fireEvent.click(headingAction("Open Folder"))
      })

      await report(folderDialogs.browser, opened(42))

      expect(setFolderGroup).not.toHaveBeenCalled()
    })

    it("opens a collapsed group to show the folder that landed in it", async () => {
      render(tree())
      act(() => {
        fireEvent.click(document.querySelector('[data-folder-group-id="7"]')!)
      })
      expect(document.querySelector('[data-folder-id="5"]')).toBeNull()

      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })
      await report(folderDialogs.browser, opened(42))

      expect(setFolderGroup).toHaveBeenCalledWith(42, 7)
      expect(document.querySelector('[data-folder-id="5"]')).not.toBeNull()
      expect(
        JSON.parse(localStorage.getItem(GROUP_EXPANDED_KEY) ?? "{}")
      ).toEqual({ 7: true })
    })

    it("leaves a folder that is already in the group where it is", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })

      // Re-moving a member would only shuffle it to the end of the group.
      await report(folderDialogs.browser, opened(5, { group_id: 7 }))

      expect(setFolderGroup).not.toHaveBeenCalled()
    })

    it("leaves a worktree of an open repo with its repo", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })

      // Folder 9 is open, so this worktree renders under it wherever it sits
      // and has no row of its own to file.
      await report(folderDialogs.browser, opened(43, { parent_id: 9 }))

      expect(setFolderGroup).not.toHaveBeenCalled()
    })

    it("keeps the folder at the top level when the group is gone by the time it opens", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })
      // Deleted from another window while the dialog was open.
      act(() => {
        useAppWorkspaceStore.setState({ folderGroups: [] })
      })

      await report(folderDialogs.browser, opened(42))

      expect(setFolderGroup).not.toHaveBeenCalled()
    })

    it("says so when the folder cannot be filed, and leaves the group shut", async () => {
      const toastError = vi.spyOn(toast, "error").mockImplementation(() => 0)
      setFolderGroup.mockImplementationOnce(() =>
        Promise.reject(new Error("boom"))
      )
      try {
        render(tree())
        act(() => {
          fireEvent.click(document.querySelector('[data-folder-group-id="7"]')!)
        })
        act(() => {
          fireEvent.click(groupRow().getByLabelText("Open Folder"))
        })

        await report(folderDialogs.browser, opened(42))

        expect(toastError).toHaveBeenCalledWith("Failed to move folder: boom")
        // Nothing landed, so there is nothing to open the group for.
        expect(document.querySelector('[data-folder-id="5"]')).toBeNull()
      } finally {
        toastError.mockRestore()
      }
    })
  })
})

describe("SidebarConversationList — tag filter", () => {
  // Rendered with its own filter prop; the provider stays mounted so `t` is
  // stable, exactly like `tree()`.
  const filterHarness: { set: (f: TagFilter) => void } = { set: () => {} }
  function FilteredHarness({ initial }: { initial: TagFilter }) {
    const [filter, setFilter] = useState(initial)
    useEffect(() => {
      filterHarness.set = setFilter
    }, [])
    return (
      <SidebarConversationList
        showCompleted
        sortMode="created"
        tagFilter={filter}
      />
    )
  }
  const filtered = (initial: TagFilter) => (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <FilteredHarness initial={initial} />
    </NextIntlClientProvider>
  )

  beforeEach(() => {
    probes.card = 0
    probes.folder = 0
    store.activeTabId = null
    store.tabSpec = []
    const folders = [folder(1, "Folder 1"), folder(2, "Folder 2")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1, { tag_ids: [5] }),
        conv(12, 1),
        conv(21, 2, { tag_ids: [6] }),
        conv(31, 9, { kind: "chat" }),
      ],
    })
  })

  const shownIds = (container: HTMLElement) =>
    [...container.querySelectorAll("[data-conversation-id]")].map((el) =>
      Number(el.getAttribute("data-conversation-id"))
    )

  it("shows only matching conversations and drops folders with no match", () => {
    const { container, getByText } = render(
      filtered({ tagIds: [5], mode: "any" })
    )
    expect(shownIds(container)).toEqual([11])
    expect(container.querySelector('[data-folder-id="1"]')).not.toBeNull()
    expect(container.querySelector('[data-folder-id="2"]')).toBeNull()
    // The Chat section is still there, saying why it is empty.
    expect(getByText("No conversations with these tags")).toBeTruthy()
  })

  it("matches all selected tags in all mode", () => {
    useAppWorkspaceStore.setState({
      conversations: [
        conv(11, 1, { tag_ids: [5, 6] }),
        conv(12, 1, { tag_ids: [5] }),
      ],
    })
    const { container } = render(filtered({ tagIds: [5, 6], mode: "all" }))
    expect(shownIds(container)).toEqual([11])
  })

  it("puts every folder back once the filter is cleared", () => {
    const { container } = render(filtered({ tagIds: [5], mode: "any" }))
    act(() => filterHarness.set({ tagIds: [], mode: "any" }))
    expect(shownIds(container).sort()).toEqual([11, 12, 21, 31])
    expect(container.querySelector('[data-folder-id="2"]')).not.toBeNull()
  })

  it("still re-renders only the changed card under an active filter", () => {
    render(filtered({ tagIds: [5, 6], mode: "any" }))
    const prev = useAppWorkspaceStore.getState().conversations
    const next = prev.slice()
    const idx = next.findIndex((c) => c.id === 21)
    next[idx] = { ...next[idx], status: "completed" }
    probes.card = 0
    probes.folder = 0
    act(() => {
      useAppWorkspaceStore.setState({ conversations: next })
    })
    expect(probes.card).toBe(1)
    expect(probes.folder).toBe(0)
  })
})

describe("SidebarConversationList — folder session paging", () => {
  const cardIds = (folderId: number) =>
    Array.from(document.querySelectorAll("[data-conversation-id]"))
      .map((el) => Number(el.getAttribute("data-conversation-id")))
      .filter((id) => Math.floor(id / 100) === folderId)
  const showMore = (folderId: number) =>
    document.querySelector<HTMLButtonElement>(
      `[data-folder-show-more="${folderId}"]`
    )
  const header = (folderId: number) =>
    document.querySelector<HTMLButtonElement>(
      `button[data-folder-id="${folderId}"]`
    )

  beforeEach(() => {
    localStorage.clear()
    const folders = [folder(1, "Big"), folder(2, "Other"), folder(3, "Small")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        ...Array.from({ length: 12 }, (_, i) => conv(101 + i, 1)),
        ...Array.from({ length: 8 }, (_, i) => conv(201 + i, 2)),
        ...Array.from({ length: 5 }, (_, i) => conv(301 + i, 3)),
      ],
    })
  })

  it("shows five sessions at a time and drops the button once all are out", () => {
    render(tree())
    expect(cardIds(1)).toHaveLength(5)
    expect(showMore(1)?.textContent).toContain("7 left")

    act(() => {
      fireEvent.click(showMore(1)!)
    })
    expect(cardIds(1)).toHaveLength(10)
    expect(showMore(1)?.textContent).toContain("2 left")

    act(() => {
      fireEvent.click(showMore(1)!)
    })
    expect(cardIds(1)).toHaveLength(12)
    expect(showMore(1)).toBeNull()
  })

  it("pages each folder independently and omits the button at five or fewer", () => {
    render(tree())
    act(() => {
      fireEvent.click(showMore(1)!)
    })
    expect(cardIds(1)).toHaveLength(10)
    expect(cardIds(2)).toHaveLength(5)
    expect(showMore(2)).not.toBeNull()
    expect(cardIds(3)).toHaveLength(5)
    expect(showMore(3)).toBeNull()
  })

  it("resets to the first page when the folder is collapsed and reopened", () => {
    render(tree())
    act(() => {
      fireEvent.click(showMore(1)!)
    })
    act(() => {
      fireEvent.click(showMore(2)!)
    })
    act(() => {
      fireEvent.click(header(1)!)
    })
    expect(cardIds(1)).toHaveLength(0)
    expect(showMore(1)).toBeNull()
    act(() => {
      fireEvent.click(header(1)!)
    })
    expect(cardIds(1)).toHaveLength(5)
    // The other folder keeps its revealed pages.
    expect(cardIds(2)).toHaveLength(8)
  })
})

describe("SidebarConversationList — folder header and folder-tabs mode", () => {
  beforeEach(() => {
    const folders = [folder(1, "Folder 1"), folder(2, "Folder 2")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1), conv(21, 2)],
    })
    store.activeTabId = null
    store.tabSpec = []
    resetFolderTabsStore()
  })
  afterEach(() => resetFolderTabsStore())

  const header = (folderId: number) =>
    document.querySelector(`[data-folder-id="${folderId}"]`) as HTMLElement
  const disclosureButtons = () =>
    document.querySelectorAll('[aria-label="Expand or collapse folder"]')

  it("normal mode keeps the row button as the disclosure, with no extra button", () => {
    render(tree())
    const before = header(1).getAttribute("aria-expanded")
    expect(before === "true" || before === "false").toBe(true)
    expect(header(1)).not.toHaveAttribute("aria-current")
    expect(header(1).parentElement).not.toHaveAttribute("data-scope-selected")
    expect(disclosureButtons()).toHaveLength(0)
    act(() => {
      fireEvent.click(header(1))
    })
    expect(header(1)).toHaveAttribute(
      "aria-expanded",
      before === "true" ? "false" : "true"
    )
    expect(useFolderTabsStore.getState().scope).toBe("global")
  })

  it("folder-tabs mode: the row selects the folder, a separate chevron button toggles it", () => {
    act(() => {
      useFolderTabsStore.setState({ enabled: true, scope: 2 })
    })
    render(tree())
    expect(header(1)).not.toHaveAttribute("aria-expanded")
    expect(header(2)).toHaveAttribute("aria-current", "true")
    // The folder on screen wears the selected-row tint, not only the ARIA.
    const row = (folderId: number) => header(folderId).parentElement!
    expect(row(2)).toHaveAttribute("data-scope-selected", "true")
    expect(row(2).className).toContain("bg-sidebar-primary/8")
    expect(row(1)).not.toHaveAttribute("data-scope-selected")
    expect(row(1).className).not.toContain("bg-sidebar-primary/8")
    act(() => {
      fireEvent.click(header(1))
    })
    expect(useFolderTabsStore.getState().scope).toBe(1)
    expect(header(1)).toHaveAttribute("aria-current", "true")
    expect(row(1)).toHaveAttribute("data-scope-selected", "true")
    expect(row(2)).not.toHaveAttribute("data-scope-selected")
    // The row's own disclosure button sits right after the row button.
    const toggle = () => header(1).nextElementSibling as HTMLElement
    expect(toggle()).toHaveAttribute("aria-label", "Expand or collapse folder")
    expect(disclosureButtons()).toHaveLength(2)
    const before = toggle().getAttribute("aria-expanded")
    expect(before === "true" || before === "false").toBe(true)
    act(() => {
      fireEvent.click(toggle())
    })
    expect(toggle()).toHaveAttribute(
      "aria-expanded",
      before === "true" ? "false" : "true"
    )
    expect(useFolderTabsStore.getState().scope).toBe(1)
  })
})

describe("SidebarConversationList — completed but waiting on the user", () => {
  // dodoer #315: the bell's yellow count must always lead to a row to answer
  // from. With "Show completed" off, a completed conversation whose agent is
  // parked on a permission stays in every section that would hold it —
  // Folders, Chat and Recent — and hides again once the wait ends. Both of
  // the bell's sources count: a live connection (`bySession`) and the task
  // engine's headless session (`byTaskConversation`, #167).
  function waitingTree(showRecent: boolean) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted={false}
          showRecent={showRecent}
          sortMode="created"
        />
      </NextIntlClientProvider>
    )
  }

  beforeEach(() => {
    localStorage.clear()
    const folders = [folder(1, "Repo")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(21, 1, { status: "completed", external_id: "folder-wait" }),
        conv(22, 99, {
          kind: "chat",
          status: "completed",
          external_id: "chat-wait",
        }),
        conv(23, 1, { status: "completed", external_id: "idle" }),
        conv(24, 1),
        // A headless task run parked on the user: no connection, only the
        // task list's conversation id.
        conv(25, 1, { status: "completed", external_id: "task-wait" }),
      ],
    })
    useAwaitingUserStore.setState({
      bySession: new Map<string, AwaitingUserKind>([
        ["folder-wait", "permission"],
        ["chat-wait", "permission"],
      ]),
      byTaskConversation: new Set([25]),
    })
  })
  afterEach(() => {
    useAwaitingUserStore.setState({
      bySession: new Map(),
      byTaskConversation: new Set(),
    })
  })
  const stopWaiting = () =>
    act(() => {
      useAwaitingUserStore.setState({
        bySession: new Map(),
        byTaskConversation: new Set(),
      })
    })

  const rowsOf = (id: number) =>
    document.querySelectorAll(`[data-conversation-id="${id}"]`)

  it("keeps the folder row and the chat row, each with its yellow mark", () => {
    render(waitingTree(false))
    expect(rowsOf(21)).toHaveLength(1)
    expect(rowsOf(22)).toHaveLength(1)
    expect(rowsOf(25)).toHaveLength(1)
    // Completed and not waiting: hidden as before.
    expect(rowsOf(23)).toHaveLength(0)
    expect(rowsOf(24)).toHaveLength(1)
    for (const id of ["21", "22", "25"]) {
      const card = document
        .querySelector(`[data-conversation-id="${id}"]`)!
        .closest("[data-conv-key]")!
      expect(
        card.querySelector('[data-awaiting-user="permission"]')
      ).not.toBeNull()
    }
    expect(document.querySelectorAll("[data-awaiting-user]")).toHaveLength(3)

    stopWaiting()
    expect(rowsOf(21)).toHaveLength(0)
    expect(rowsOf(22)).toHaveLength(0)
    expect(rowsOf(25)).toHaveLength(0)
    expect(rowsOf(24)).toHaveLength(1)
  })

  it("keeps the Recent copy too, and drops it once the wait ends", () => {
    render(waitingTree(true))
    // Canonical row (Folders / Chat) + the Recent copy.
    expect(rowsOf(21)).toHaveLength(2)
    expect(rowsOf(22)).toHaveLength(2)
    expect(rowsOf(25)).toHaveLength(2)
    expect(rowsOf(23)).toHaveLength(0)

    stopWaiting()
    expect(rowsOf(21)).toHaveLength(0)
    expect(rowsOf(22)).toHaveLength(0)
    expect(rowsOf(25)).toHaveLength(0)
    expect(rowsOf(24)).toHaveLength(2)
  })
})

// #1335：导入本机会话手机上不做，侧栏里所有入口都不列
describe("SidebarConversationList — import local sessions on mobile", () => {
  afterEach(() => {
    hideDesktop.value = false
  })

  function menuTexts() {
    return Array.from(document.querySelectorAll('[role="menuitem"]')).map(
      (el) => el.textContent ?? ""
    )
  }

  it("空工作区：宽屏有导入按钮，手机上没有", () => {
    useAppWorkspaceStore.setState({ folders: [], conversations: [] })
    const wide = render(tree())
    expect(
      wide.queryByRole("button", { name: "Import local sessions" })
    ).not.toBeNull()
    wide.unmount()

    hideDesktop.value = true
    const { queryByRole } = render(tree())
    expect(queryByRole("button", { name: "Import local sessions" })).toBeNull()
    expect(queryByRole("button", { name: "Open Folder" })).not.toBeNull()
  })

  it("列表区域的右键菜单：手机上不列导入本机会话", () => {
    const folders = [folder(1, "Folder 1")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1)],
    })
    hideDesktop.value = true
    render(tree())
    // 文件夹标题自己的菜单先试，再试列表区域的菜单
    act(() => {
      fireEvent.contextMenu(document.querySelector('[data-folder-id="1"]')!)
    })
    expect(menuTexts().some((t) => t.includes("Manage conversations"))).toBe(
      true
    )
    expect(menuTexts().some((t) => t.includes("Import local sessions"))).toBe(
      false
    )
    act(() => {
      fireEvent.keyDown(document.activeElement ?? document.body, {
        key: "Escape",
      })
    })
    const scroll = document.querySelector(
      'div.flex-1.min-h-0.relative[data-slot="context-menu-trigger"]'
    )
    expect(scroll).toBeTruthy()
    act(() => {
      fireEvent.contextMenu(scroll as HTMLElement)
    })
    expect(menuTexts().some((t) => t.includes("Clone Repository"))).toBe(true)
    expect(menuTexts().some((t) => t.includes("Import local sessions"))).toBe(
      false
    )
  })

  it("列表区域的右键菜单：宽屏照旧列导入本机会话", () => {
    const folders = [folder(1, "Folder 1")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1)],
    })
    render(tree())
    const scroll = document.querySelector(
      'div.flex-1.min-h-0.relative[data-slot="context-menu-trigger"]'
    )
    expect(scroll).toBeTruthy()
    act(() => {
      fireEvent.contextMenu(scroll as HTMLElement)
    })
    expect(menuTexts().some((t) => t.includes("Clone Repository"))).toBe(true)
    expect(menuTexts().some((t) => t.includes("Import local sessions"))).toBe(
      true
    )
  })
})

// #1378：触屏长按里层的行（文件夹、会话卡片、分组标题）只开这一行的菜单，
// 列表空白处的菜单不能跟着一起开
describe("SidebarConversationList — touch long-press opens one menu", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: FIXED })
    const folders = [
      { ...folder(1, "Folder 1"), sort_order: 1, group_id: null },
      { ...folder(5, "Member"), sort_order: 1, group_id: 7 },
    ] as FolderDetail[]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      folderGroups: [{ id: 7, name: "Work", color: "inherit", sort_order: 2 }],
      conversations: [conv(11, 1)],
    })
    store.activeTabId = null
    store.tabSpec = []
  })
  afterEach(() => {
    window.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    vi.useRealTimers()
  })

  function longPress(el: Element) {
    const down = new Event("pointerdown", { bubbles: true, cancelable: true })
    Object.assign(down, {
      pointerId: 1,
      pointerType: "touch",
      button: 0,
      clientX: 10,
      clientY: 10,
    })
    act(() => {
      el.dispatchEvent(down)
    })
    act(() => {
      vi.advanceTimersByTime(800)
    })
  }

  function menuTexts() {
    return Array.from(document.querySelectorAll('[role="menuitem"]')).map(
      (el) => el.textContent ?? ""
    )
  }

  it("长按文件夹：只开文件夹菜单", () => {
    render(tree())
    longPress(document.querySelector('[data-folder-id="1"]')!)
    expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1)
    expect(menuTexts().some((t) => t.includes("Set alias…"))).toBe(true)
    expect(menuTexts().some((t) => t.includes("Clone Repository"))).toBe(false)
  })

  it("长按会话卡片：只开会话菜单", () => {
    render(tree())
    longPress(document.querySelector('[data-conversation-id="11"]')!)
    expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1)
    expect(menuTexts().some((t) => t.trim() === "Delete")).toBe(true)
    expect(menuTexts().some((t) => t.includes("Clone Repository"))).toBe(false)
  })

  it("长按分组标题：只开分组菜单", () => {
    render(tree())
    longPress(document.querySelector('[data-folder-group-id="7"]')!)
    expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1)
    expect(menuTexts().some((t) => t.includes("Clone Repository"))).toBe(false)
  })

  it("长按列表空白处：照旧开空白处菜单", () => {
    render(tree())
    const scroll = document.querySelector(
      'div.flex-1.min-h-0.relative[data-slot="context-menu-trigger"]'
    )
    longPress(scroll!)
    expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1)
    expect(menuTexts().some((t) => t.includes("Clone Repository"))).toBe(true)
  })
})

// #1379：触屏长按「文件夹」标题打开的是列表的空白处菜单，松手后浏览器补发的
// click 不能再落到标题上把分组收起来；普通点按照旧能收起。
describe("SidebarConversationList — 触屏长按分组标题", () => {
  function touchPointer(
    type: "pointerdown" | "pointerup",
    target: Element,
    pointerType: "touch" | "mouse" = "touch"
  ) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, "pointerType", { value: pointerType })
    act(() => {
      target.dispatchEvent(event)
    })
  }

  function seed() {
    const folders = [folder(1, "demo"), folder(2, "docs-site")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1)],
    })
  }

  function header(getByRole: ReturnType<typeof render>["getByRole"]) {
    return getByRole("button", {
      name: enMessages.Folder.sidebar.sectionFolders,
    })
  }

  beforeEach(() => {
    // 分组折叠状态存在 localStorage，别让上一条用例收起的分组带过来。
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("长按弹出菜单后松手，分组不被收起", () => {
    vi.useFakeTimers()
    seed()
    const { getByRole, queryByText } = render(tree())
    const btn = header(getByRole)
    expect(btn.getAttribute("aria-expanded")).toBe("true")
    touchPointer("pointerdown", btn)
    act(() => {
      vi.advanceTimersByTime(800)
    })
    expect(document.querySelector('[role="menu"]')).not.toBeNull()
    touchPointer("pointerup", btn)
    act(() => {
      fireEvent.click(btn)
    })
    expect(btn.getAttribute("aria-expanded")).toBe("true")
    expect(queryByText("demo")).not.toBeNull()
    expect(queryByText("docs-site")).not.toBeNull()
  })

  it("普通点按照旧收起分组", () => {
    seed()
    const { getByRole, queryByText } = render(tree())
    const btn = header(getByRole)
    touchPointer("pointerdown", btn)
    touchPointer("pointerup", btn)
    act(() => {
      fireEvent.click(btn)
    })
    expect(btn.getAttribute("aria-expanded")).toBe("false")
    expect(queryByText("docs-site")).toBeNull()
  })
})

// #1455：触屏长按会话卡片、文件夹行开的是这一行自己的菜单，松手后浏览器补发的
// click 不能再落到行上（打开会话、收起抽屉，菜单跟着关）；普通点按照旧打开。
describe("SidebarConversationList — 触屏长按行内菜单后松手", () => {
  function touchPointer(
    type: "pointerdown" | "pointerup",
    target: Element,
    pointerType: "touch" | "mouse" = "touch"
  ) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, "pointerType", { value: pointerType })
    act(() => {
      target.dispatchEvent(event)
    })
  }

  function seed() {
    const folders = [folder(1, "demo")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1)],
    })
    store.activeTabId = null
    store.tabSpec = []
  }

  beforeEach(() => {
    window.localStorage.clear()
  })

  afterEach(() => {
    window.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("长按会话卡片弹出菜单后松手：不打开会话，菜单还开着", () => {
    vi.useFakeTimers()
    seed()
    const onSelect = vi.spyOn(stableTabFns, "openTab")
    render(tree())
    const card = document.querySelector('[data-conversation-id="11"]')!
    touchPointer("pointerdown", card)
    act(() => {
      vi.advanceTimersByTime(800)
    })
    expect(document.querySelector('[role="menu"]')).not.toBeNull()
    touchPointer("pointerup", card)
    act(() => {
      fireEvent.click(card)
    })
    expect(onSelect).not.toHaveBeenCalled()
    expect(document.querySelector('[role="menu"]')).not.toBeNull()
  })

  it("长按文件夹行弹出菜单后松手：文件夹不被收起", () => {
    vi.useFakeTimers()
    seed()
    const { queryByText } = render(tree())
    const row = document.querySelector('[data-folder-id="1"]')!
    expect(queryByText("conv-11")).not.toBeNull()
    touchPointer("pointerdown", row)
    act(() => {
      vi.advanceTimersByTime(800)
    })
    expect(document.querySelector('[role="menu"]')).not.toBeNull()
    touchPointer("pointerup", row)
    act(() => {
      fireEvent.click(row)
    })
    expect(queryByText("conv-11")).not.toBeNull()
  })

  it("普通点按会话卡片照旧打开会话", () => {
    seed()
    const onSelect = vi.spyOn(stableTabFns, "openTab")
    render(tree())
    const card = document.querySelector('[data-conversation-id="11"]')!
    touchPointer("pointerdown", card)
    touchPointer("pointerup", card)
    act(() => {
      fireEvent.click(card)
    })
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  // #2451：点开会话就是要接着说话，给打开的那个标签发「请聚焦输入框」。
  it("点开会话后给它的标签发一次聚焦输入框的请求（单击、双击都算）", () => {
    seed()
    resetComposerFocusRequestForTests()
    vi.spyOn(stableTabFns, "openTab").mockImplementation(() => {
      store.activeTabId = "tab-conv-11"
    })
    render(tree())
    const card = document.querySelector('[data-conversation-id="11"]')!
    act(() => {
      fireEvent.click(card)
    })
    expect(takeComposerFocusRequest("tab-conv-11")).toBe(true)
    store.activeTabId = null
    act(() => {
      fireEvent.doubleClick(card)
    })
    expect(takeComposerFocusRequest("tab-conv-11")).toBe(true)
    resetComposerFocusRequestForTests()
  })

  it("鼠标点按会话卡片不受影响", () => {
    seed()
    const onSelect = vi.spyOn(stableTabFns, "openTab")
    render(tree())
    const card = document.querySelector('[data-conversation-id="11"]')!
    act(() => {
      fireEvent.contextMenu(card)
    })
    touchPointer("pointerdown", card, "mouse")
    touchPointer("pointerup", card, "mouse")
    act(() => {
      fireEvent.click(card)
    })
    expect(onSelect).toHaveBeenCalledTimes(1)
  })
})

// Cowork: the sidebar's "Working" scope draws the same list from the sessions
// in hand only (`working`), grouped by folder.
describe("SidebarConversationList — working scope", () => {
  const ENABLED_AT = FIXED - 60 * MINUTE
  const at = (ms: number) => new Date(ms).toISOString()

  function workingTree(
    working = true,
    extra: { showRecent?: boolean; sessionActivity?: boolean } = {}
  ) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          sortMode="created"
          working={working}
          {...extra}
        />
      </NextIntlClientProvider>
    )
  }
  const ids = (root: ParentNode = document) =>
    Array.from(root.querySelectorAll("[data-conversation-id]"), (el) =>
      Number(el.getAttribute("data-conversation-id"))
    )
  const folderIds = () =>
    Array.from(document.querySelectorAll("[data-folder-id]"), (el) =>
      Number(el.getAttribute("data-folder-id"))
    )
  const surface = () =>
    document.querySelector<HTMLElement>("[data-sidebar-list-surface]")!
  const setConversations = (conversations: DbConversationSummary[]) =>
    act(() => useAppWorkspaceStore.setState({ conversations }))

  beforeEach(() => {
    localStorage.clear()
    // Both stores as already hydrated for this backend, so nothing re-reads
    // the (cleared) storage and moves the stamps under the test.
    useWorkingScopeStore.setState({
      scope: "cowork:working-scope:v1:local",
      enabledAt: ENABLED_AT,
      manual: {},
    })
    useConversationSeenStore.setState({
      scope: "jenny:conversation-seen:v1:local",
      baselineAt: 0,
      seen: {},
      markedUnread: {},
    })
    store.activeTabId = null
    store.tabSpec = []
    useAppWorkspaceStore.setState({
      folders: [folder(1, "alpha"), folder(2, "beta"), folder(3, "gamma")],
      conversations: [],
    })
  })

  it("lists only the sessions in hand, under their folders, chats apart", () => {
    useAppWorkspaceStore.setState({
      conversations: [
        conv(1, 1),
        conv(2, 1, { status: "in_progress" }),
        conv(3, 2, { status: "pending_review", updated_at: at(FIXED) }),
        // Finished before the scope first ran here: not taken in.
        conv(4, 2, {
          status: "pending_review",
          updated_at: at(ENABLED_AT - MINUTE),
        }),
        conv(5, 9, { kind: "chat", status: "in_progress" }),
        conv(6, 9, { kind: "chat" }),
        // Pinned and running: under its folder, this scope has no Pinned.
        conv(7, 1, { status: "in_progress", pinned_at: at(FIXED) }),
      ],
    })
    const { container } = render(workingTree(true, { showRecent: true }))
    expect(ids(container).sort()).toEqual([2, 3, 5, 7])
    // gamma (3) holds nothing in hand: no header for it.
    expect(folderIds()).toEqual([1, 2])
    expect(container.textContent).not.toContain("Pinned")
    expect(container.textContent).not.toContain("Recent")
    expect(container.textContent).toContain("Chat")
  })

  it("leaves Mine as it was: every session, the ones in hand included", () => {
    useAppWorkspaceStore.setState({
      conversations: [conv(1, 1), conv(2, 1, { status: "in_progress" })],
    })
    const { container, rerender } = render(workingTree(true))
    expect(ids(container)).toEqual([2])
    rerender(workingTree(false))
    expect(ids(container).sort()).toEqual([1, 2])
    expect(folderIds()).toEqual([1, 2, 3])
  })

  it("says when sessions arrive here once nothing is in hand", () => {
    useAppWorkspaceStore.setState({ conversations: [conv(1, 1)] })
    const { container } = render(workingTree())
    const empty = container.querySelector("[data-working-empty]")
    expect(empty?.textContent).toContain("No sessions in progress")
    expect(empty?.textContent).toContain("Accepted")
    expect(ids(container)).toEqual([])
    expect(folderIds()).toEqual([])
  })

  it("keeps a tier's order as sessions speak, newcomers last", () => {
    const first = conv(1, 1, { status: "in_progress", updated_at: at(FIXED) })
    const second = conv(2, 1, {
      status: "in_progress",
      updated_at: at(FIXED + MINUTE),
    })
    useAppWorkspaceStore.setState({ conversations: [first, second] })
    const { container } = render(workingTree())
    expect(ids(container)).toEqual([1, 2])
    // 1 speaks again, 3 starts with an older activity time than both.
    setConversations([
      { ...first, updated_at: at(FIXED + 9 * MINUTE) },
      second,
      conv(3, 1, { status: "in_progress", updated_at: at(FIXED - MINUTE) }),
    ])
    expect(ids(container)).toEqual([1, 2, 3])
  })

  it("does not reorder or insert while the pointer rests on the list", () => {
    const one = conv(1, 1, { status: "in_progress", updated_at: at(FIXED) })
    const two = conv(2, 1, {
      status: "in_progress",
      updated_at: at(FIXED + MINUTE),
    })
    useAppWorkspaceStore.setState({ conversations: [one, two] })
    const { container } = render(workingTree())
    expect(ids(container)).toEqual([1, 2])

    fireEvent.pointerEnter(surface())
    // 1 ends its turn (it would drop below 2) and 3 starts.
    const oneDone = {
      ...one,
      status: "pending_review",
      updated_at: at(FIXED + 2 * MINUTE),
    }
    const three = conv(3, 2, { status: "in_progress", updated_at: at(FIXED) })
    setConversations([oneDone, two, three])
    expect(ids(container)).toEqual([1, 2])
    expect(folderIds()).toEqual([1])

    fireEvent.pointerLeave(surface())
    expect(ids(container)).toEqual([2, 1, 3])
    expect(folderIds()).toEqual([1, 2])
  })

  it("lets an accepted session leave at once, even under the pointer, without closing its tab", () => {
    const closeConversationTab = vi.fn()
    const realClose = stableTabFns.closeConversationTab
    stableTabFns.closeConversationTab = closeConversationTab
    stableTabFns.switchTab.mockClear()
    try {
      const done = conv(1, 1, {
        status: "pending_review",
        updated_at: at(FIXED),
      })
      store.activeTabId = "t1"
      store.tabSpec = [
        {
          id: "t1",
          conversationId: 1,
          agentType: "claude_code",
          folderId: 1,
          title: "conv-1",
          isPinned: false,
        },
      ]
      useAppWorkspaceStore.setState({
        conversations: [done, conv(2, 1, { status: "in_progress" })],
      })
      const { container } = render(workingTree())
      expect(ids(container)).toEqual([2, 1])
      fireEvent.pointerEnter(surface())
      act(() => markConversationAccepted(1, done.updated_at))
      expect(ids(container)).toEqual([2])
      // The conversation on screen stays: only the row left the list.
      expect(closeConversationTab).not.toHaveBeenCalled()
      expect(stableTabFns.switchTab).not.toHaveBeenCalled()
      expect(store.activeTabId).toBe("t1")
    } finally {
      stableTabFns.closeConversationTab = realClose
    }
  })

  // Accepting the last row under the pointer empties the list, and the surface
  // the pointer was on goes with it — no "leave" ever comes. The hold must not
  // outlive it, or nothing would ever be listed again.
  it("is not left held once the last session is accepted under the pointer", () => {
    const done = conv(1, 1, { status: "pending_review", updated_at: at(FIXED) })
    useAppWorkspaceStore.setState({ conversations: [done] })
    const { container } = render(workingTree())
    expect(ids(container)).toEqual([1])
    fireEvent.pointerEnter(surface())
    act(() => markConversationAccepted(1, done.updated_at))
    expect(container.querySelector("[data-working-empty]")).not.toBeNull()

    const two = conv(2, 1, { status: "in_progress" })
    setConversations([done, two])
    expect(ids(container)).toEqual([2])
    setConversations([done, two, conv(3, 2, { status: "in_progress" })])
    expect(ids(container)).toEqual([2, 3])
  })

  it("keeps a session put there by hand, marked, after it is accepted", () => {
    const done = conv(1, 1, { status: "pending_review", updated_at: at(FIXED) })
    useWorkingScopeStore.setState({ manual: { "1": FIXED, "3": FIXED } })
    useAppWorkspaceStore.setState({
      conversations: [
        done,
        conv(2, 1, { status: "in_progress" }),
        // Idle, read long ago, put there by hand.
        conv(3, 1, { updated_at: at(ENABLED_AT - MINUTE) }),
      ],
    })
    const { container, rerender } = render(workingTree())
    expect(ids(container)).toEqual([2, 1, 3])
    const marked = () =>
      Array.from(container.querySelectorAll("[data-working-manual]"), (el) =>
        Number(
          el
            .closest("[data-conv-key]")!
            .getAttribute("data-conv-key")!
            .split(":")[1]
        )
      )
    expect(marked()).toEqual([1, 3])

    act(() => markConversationAccepted(1, done.updated_at))
    // Its unread went; the row stays, now last among the idle ones.
    expect(ids(container)).toEqual([2, 3, 1])
    expect(marked()).toEqual([3, 1])

    // Mine shows no such mark.
    rerender(workingTree(false))
    expect(marked()).toEqual([])
  })

  it("takes a session out from its row's menu, at once", () => {
    useWorkingScopeStore.setState({ manual: { "1": FIXED } })
    useAppWorkspaceStore.setState({
      conversations: [conv(1, 1), conv(2, 1, { status: "in_progress" })],
    })
    const { container, getByText } = render(workingTree())
    expect(ids(container)).toEqual([2, 1])
    fireEvent.pointerEnter(surface())
    fireEvent.contextMenu(getByText("conv-1"))
    fireEvent.click(
      within(document.body).getByRole("menuitem", {
        name: "Remove from Working",
      })
    )
    expect(ids(container)).toEqual([2])
    expect(useWorkingScopeStore.getState().manual).toEqual({})
  })

  it("says how to put a session here by hand when nothing is in hand", () => {
    useAppWorkspaceStore.setState({ conversations: [conv(1, 1)] })
    const { container } = render(workingTree())
    const empty = container.querySelector("[data-working-empty]")
    expect(empty?.textContent).toContain("Move to Working")
  })

  // ---- what the scope takes in from a closed folder

  it("takes in a pinned session of a closed folder, under that folder's name", () => {
    const open = [folder(1, "alpha"), folder(2, "beta"), folder(3, "gamma")]
    useAppWorkspaceStore.setState({
      folders: open,
      // 4 is closed from the workspace: known, not listed.
      allFolders: [...open, folder(4, "delta")],
      conversations: [
        conv(1, 2, { status: "in_progress" }),
        conv(2, 4, { status: "in_progress", pinned_at: at(FIXED) }),
        // Not pinned: no row anywhere, so not here either.
        conv(3, 4, { status: "in_progress" }),
      ],
    })
    const { container, getByText } = render(workingTree())
    expect(ids(container).sort()).toEqual([1, 2])
    // After the open folders, in a group of its own.
    expect(folderIds()).toEqual([2, 4])
    expect(getByText("delta")).not.toBeNull()
    const header = document.querySelector('[data-folder-id="4"]')!
    const row = container.querySelector('[data-conversation-id="2"]')!
    expect(
      header.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it("draws a closed folder's group even when no folder is open", () => {
    useAppWorkspaceStore.setState({
      folders: [],
      allFolders: [folder(4, "delta")],
      conversations: [
        conv(2, 4, { status: "in_progress", pinned_at: at(FIXED) }),
      ],
    })
    const { container } = render(workingTree())
    expect(ids(container)).toEqual([2])
    expect(folderIds()).toEqual([4])
  })

  // ---- the hold: pointer and keyboard focus, each on its own

  // jsdom never matches `:focus-visible`; say every focus came by keyboard.
  function keyboardFocus() {
    const matches = Element.prototype.matches
    return vi.spyOn(Element.prototype, "matches").mockImplementation(function (
      this: Element,
      selector: string
    ) {
      return selector === ":focus-visible" ? true : matches.call(this, selector)
    })
  }
  const rowButton = (id: number) =>
    document.querySelector<HTMLElement>(`[data-conversation-id="${id}"]`)!

  it("holds the list while keyboard focus is inside it, and lets go when it leaves", () => {
    const spy = keyboardFocus()
    try {
      useAppWorkspaceStore.setState({
        conversations: [conv(1, 1, { status: "in_progress" })],
      })
      const { container } = render(workingTree())
      act(() => rowButton(1).focus())
      const two = conv(2, 1, { status: "in_progress" })
      setConversations([conv(1, 1, { status: "in_progress" }), two])
      expect(ids(container)).toEqual([1])
      act(() => rowButton(1).blur())
      expect(ids(container)).toEqual([1, 2])
    } finally {
      spy.mockRestore()
    }
  })

  // The focused row is accepted and leaves: focus falls to <body> and no
  // blur is ever reported. The hold must not outlive it.
  it("lets go when the focused row leaves the list", () => {
    const spy = keyboardFocus()
    try {
      const done = conv(1, 1, {
        status: "pending_review",
        updated_at: at(FIXED),
      })
      const two = conv(2, 1, { status: "in_progress" })
      useAppWorkspaceStore.setState({ conversations: [done, two] })
      const { container } = render(workingTree())
      expect(ids(container)).toEqual([2, 1])
      act(() => rowButton(1).focus())
      act(() => markConversationAccepted(1, done.updated_at))
      expect(ids(container)).toEqual([2])
      expect(container.contains(document.activeElement)).toBe(false)

      setConversations([done, two, conv(3, 1, { status: "in_progress" })])
      expect(ids(container)).toEqual([2, 3])
    } finally {
      spy.mockRestore()
    }
  })

  // The row's menu is drawn outside the list, but it was opened from it.
  it("stays held while the keyboard is in a row's menu", () => {
    const spy = keyboardFocus()
    try {
      const one = conv(1, 1, { status: "in_progress" })
      useAppWorkspaceStore.setState({ conversations: [one] })
      const { container } = render(workingTree())
      act(() => rowButton(1).focus())
      fireEvent.contextMenu(rowButton(1))
      act(() =>
        document.querySelector<HTMLElement>('[role="menuitem"]')!.focus()
      )
      expect(container.contains(document.activeElement)).toBe(false)

      setConversations([one, conv(2, 1, { status: "in_progress" })])
      expect(ids(container)).toEqual([1])
    } finally {
      spy.mockRestore()
    }
  })

  it("stays held while focus moves from one row to the next", () => {
    const spy = keyboardFocus()
    try {
      const one = conv(1, 1, { status: "in_progress" })
      const two = conv(2, 1, { status: "in_progress" })
      useAppWorkspaceStore.setState({ conversations: [one, two] })
      const { container } = render(workingTree())
      act(() => rowButton(1).focus())
      // 3 arrives while the list is held, then focus steps to the next row:
      // a release in between would let 3 in.
      setConversations([one, two, conv(3, 1, { status: "in_progress" })])
      expect(ids(container)).toEqual([1, 2])
      // The browser reports the two halves one after the other, each drawn
      // before the next: the first alone must not release.
      fireEvent.focusOut(rowButton(1), { relatedTarget: rowButton(2) })
      expect(ids(container)).toEqual([1, 2])
      act(() => rowButton(2).focus())
      expect(ids(container)).toEqual([1, 2])
      // Leaving the list for good does.
      fireEvent.focusOut(rowButton(2), { relatedTarget: document.body })
      expect(ids(container)).toEqual([1, 2, 3])
    } finally {
      spy.mockRestore()
    }
  })

  // Two holds, not one: focus passing through must not end the pointer's.
  it("stays held under the pointer when keyboard focus comes and goes", () => {
    const spy = keyboardFocus()
    try {
      const one = conv(1, 1, { status: "in_progress" })
      useAppWorkspaceStore.setState({ conversations: [one] })
      const { container } = render(workingTree())
      fireEvent.pointerEnter(surface())
      act(() => rowButton(1).focus())
      act(() => rowButton(1).blur())
      const two = conv(2, 1, { status: "in_progress" })
      setConversations([one, two])
      expect(ids(container)).toEqual([1])
      fireEvent.pointerLeave(surface())
      expect(ids(container)).toEqual([1, 2])
    } finally {
      spy.mockRestore()
    }
  })

  it("stays held by keyboard focus when the pointer comes and goes", () => {
    const spy = keyboardFocus()
    try {
      const one = conv(1, 1, { status: "in_progress" })
      useAppWorkspaceStore.setState({ conversations: [one] })
      const { container } = render(workingTree())
      act(() => rowButton(1).focus())
      fireEvent.pointerEnter(surface())
      fireEvent.pointerLeave(surface())
      setConversations([one, conv(2, 1, { status: "in_progress" })])
      expect(ids(container)).toEqual([1])
    } finally {
      spy.mockRestore()
    }
  })

  // A finger has no resting place: a touch must not freeze the list.
  it("is not held by a touch", () => {
    const one = conv(1, 1, { status: "in_progress" })
    useAppWorkspaceStore.setState({ conversations: [one] })
    const { container } = render(workingTree())
    const enter = new MouseEvent("pointerover", { bubbles: true })
    Object.defineProperty(enter, "pointerType", { value: "touch" })
    act(() => void surface().dispatchEvent(enter))
    setConversations([one, conv(2, 1, { status: "in_progress" })])
    expect(ids(container)).toEqual([1, 2])
    // Control: the same event from a mouse does hold it.
    const mouse = new MouseEvent("pointerover", { bubbles: true })
    Object.defineProperty(mouse, "pointerType", { value: "mouse" })
    act(() => void surface().dispatchEvent(mouse))
    setConversations([
      one,
      conv(2, 1, { status: "in_progress" }),
      conv(3, 1, { status: "in_progress" }),
    ])
    expect(ids(container)).toEqual([1, 2])
  })

  // ---- what "Mine" has and this scope does not

  it("stays by folder when the list is set by time", () => {
    useAppWorkspaceStore.setState({
      conversations: [
        conv(1, 1, { status: "in_progress" }),
        conv(2, 2, { status: "in_progress" }),
      ],
    })
    const { container } = render(workingTree(true, { sessionActivity: true }))
    expect(ids(container)).toEqual([1, 2])
    expect(folderIds()).toEqual([1, 2])
  })

  it('lists every session of a folder, with no "show more"', () => {
    const many = Array.from({ length: FOLDER_PAGE_SIZE + 3 }, (_, i) =>
      conv(i + 1, 1, { status: "in_progress" })
    )
    useAppWorkspaceStore.setState({ conversations: many })
    const { container, rerender } = render(workingTree())
    expect(ids(container)).toHaveLength(FOLDER_PAGE_SIZE + 3)
    // Control: Mine pages the same folder.
    rerender(workingTree(false))
    expect(ids(container)).toHaveLength(FOLDER_PAGE_SIZE)
  })

  it("shows no unsent-draft row", () => {
    const key = buildNewConversationDraftStorageKey("new-a")
    saveMessageInputDraftV2(key, {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "draft" }] },
      ],
    })
    store.tabSpec = [
      {
        id: "new-a",
        conversationId: null,
        agentType: "claude_code",
        folderId: 1,
        title: "New conversation",
        isPinned: true,
      },
    ]
    try {
      useAppWorkspaceStore.setState({
        conversations: [conv(1, 1, { status: "in_progress" })],
      })
      const { container, rerender } = render(workingTree())
      expect(ids(container)).toEqual([1])
      expect(container.querySelector("[data-unsent-draft]")).toBeNull()
      // Control: Mine shows it.
      rerender(workingTree(false))
      expect(container.querySelector("[data-unsent-draft]")).not.toBeNull()
    } finally {
      clearMessageInputDraftV2(key)
      store.tabSpec = []
    }
  })

  it('does not say "nothing in hand" before the first load lands', () => {
    useAppWorkspaceStore.setState({
      conversations: [],
      conversationsLoading: true,
      conversationsLoaded: false,
    })
    const { container } = render(workingTree())
    expect(container.querySelector("[data-working-empty]")).toBeNull()
    act(() =>
      useAppWorkspaceStore.setState({
        conversationsLoading: false,
        conversationsLoaded: true,
      })
    )
    expect(container.querySelector("[data-working-empty]")).not.toBeNull()
  })

  it("puts a folded folder's sessions away, and brings them back", () => {
    useAppWorkspaceStore.setState({
      conversations: [
        conv(1, 1, { status: "in_progress" }),
        conv(2, 2, { status: "in_progress" }),
      ],
    })
    const { container } = render(workingTree())
    expect(ids(container)).toEqual([1, 2])
    fireEvent.click(document.querySelector('[data-folder-id="1"]')!)
    expect(ids(container)).toEqual([2])
    // The header stays, to unfold from.
    expect(folderIds()).toEqual([1, 2])
    fireEvent.click(document.querySelector('[data-folder-id="1"]')!)
    expect(ids(container)).toEqual([1, 2])
  })

  it("folds a folder here without folding it in Mine, and stores nothing", () => {
    useAppWorkspaceStore.setState({
      conversations: [conv(1, 1), conv(2, 1, { status: "in_progress" })],
    })
    const { container, rerender } = render(workingTree(true))
    expect(ids(container)).toEqual([2])
    fireEvent.click(document.querySelector('[data-folder-id="1"]')!)
    expect(ids(container)).toEqual([])
    expect(localStorage.getItem("workspace:sidebar-folder-expanded")).toBeNull()
    rerender(workingTree(false))
    expect(ids(container).sort()).toEqual([1, 2])
  })

  // ---- header chips: in this scope they count what the scope lists

  // A header's chip numbers, read off the chips themselves.
  const unreadChip = (header: Element | null) =>
    Number(
      header
        ?.querySelector("[data-jenny-unread-count]")
        ?.getAttribute("data-jenny-unread-count") ?? 0
    )
  const runningChip = (header: Element | null) =>
    Number.parseInt(
      header?.querySelector('[title$=" running"]')?.getAttribute("title") ??
        "0",
      10
    )
  const folderHeader = (id: number) =>
    document.querySelector(`[data-folder-id="${id}"]`)
  const groupHeader = (id: number) =>
    document.querySelector(`[data-folder-group-id="${id}"]`)
  const finished = (id: number, folderId: number, updatedAt: number) =>
    conv(id, folderId, { status: "pending_review", updated_at: at(updatedAt) })
  // Folder 1: three sessions that finished before the scope first ran here
  // (unread in Mine, not taken in by the scope), two that finished since and
  // one running.
  const withBacklog = () => [
    finished(1, 1, ENABLED_AT - 3 * MINUTE),
    finished(2, 1, ENABLED_AT - 2 * MINUTE),
    finished(3, 1, ENABLED_AT - MINUTE),
    finished(4, 1, FIXED),
    finished(5, 1, FIXED + MINUTE),
    conv(6, 1, { status: "in_progress" }),
  ]

  it("counts on a folder only the unread sessions the scope lists, Mine still all of them", () => {
    useAppWorkspaceStore.setState({ conversations: withBacklog() })
    const { container, rerender } = render(workingTree())
    expect(ids(container).sort()).toEqual([4, 5, 6])
    // Two unread rows listed, one running: the chips say just that.
    expect(unreadChip(folderHeader(1))).toBe(2)
    expect(runningChip(folderHeader(1))).toBe(1)
    // Mine: every unread session of the folder, the old ones included.
    rerender(workingTree(false))
    expect(unreadChip(folderHeader(1))).toBe(5)
    expect(runningChip(folderHeader(1))).toBe(1)
  })

  it("takes one off the folder's number when a listed session is accepted", () => {
    const sessions = withBacklog()
    useAppWorkspaceStore.setState({ conversations: sessions })
    const { container, rerender } = render(workingTree())
    expect(unreadChip(folderHeader(1))).toBe(2)

    act(() => markConversationAccepted(4, sessions[3].updated_at))
    expect(ids(container).sort()).toEqual([5, 6])
    expect(unreadChip(folderHeader(1))).toBe(1)

    act(() => markConversationAccepted(5, sessions[4].updated_at))
    expect(ids(container)).toEqual([6])
    expect(unreadChip(folderHeader(1))).toBe(0)
    // Mine lost the same two and nothing else.
    rerender(workingTree(false))
    expect(unreadChip(folderHeader(1))).toBe(3)
  })

  // Viewing never accepts (only "Accepted" clears unread): the row stays
  // listed, so the number stays with it.
  it("keeps the number while a listed session is only opened", () => {
    useAppWorkspaceStore.setState({ conversations: withBacklog() })
    const { container } = render(workingTree())
    fireEvent.click(rowButton(4))
    expect(ids(container).sort()).toEqual([4, 5, 6])
    expect(unreadChip(folderHeader(1))).toBe(2)
  })

  it("keeps a folded folder's numbers right", () => {
    const sessions = withBacklog()
    useAppWorkspaceStore.setState({ conversations: sessions })
    const { container } = render(workingTree())
    fireEvent.click(folderHeader(1)!)
    expect(ids(container)).toEqual([])
    expect(unreadChip(folderHeader(1))).toBe(2)
    expect(runningChip(folderHeader(1))).toBe(1)

    act(() => markConversationAccepted(4, sessions[3].updated_at))
    expect(unreadChip(folderHeader(1))).toBe(1)
    // 6 ends its turn: one fewer running, one more to accept.
    setConversations(
      sessions.map((c) =>
        c.id === 6
          ? {
              ...c,
              status: "pending_review",
              updated_at: at(FIXED + 5 * MINUTE),
            }
          : c
      )
    )
    expect(unreadChip(folderHeader(1))).toBe(2)
    expect(runningChip(folderHeader(1))).toBe(0)
  })

  it("counts on a group only what the scope lists in its folders", () => {
    const members = [1, 2].map(
      (id, i) =>
        ({
          ...folder(id, `member-${id}`),
          sort_order: i + 1,
          group_id: 7,
        }) as FolderDetail
    )
    const sessions = [
      ...withBacklog(),
      finished(7, 2, ENABLED_AT - MINUTE),
      finished(8, 2, FIXED),
      conv(9, 2, { status: "in_progress" }),
    ]
    useAppWorkspaceStore.setState({
      folders: members,
      allFolders: members,
      folderGroups: [{ id: 7, name: "Work", color: "inherit", sort_order: 1 }],
      conversations: sessions,
    })
    try {
      const { container, rerender } = render(workingTree())
      expect(ids(container).sort()).toEqual([4, 5, 6, 8, 9])
      expect(unreadChip(groupHeader(7))).toBe(3)
      expect(runningChip(groupHeader(7))).toBe(2)
      expect(unreadChip(folderHeader(2))).toBe(1)

      act(() => markConversationAccepted(8, sessions[7].updated_at))
      expect(unreadChip(groupHeader(7))).toBe(2)
      expect(unreadChip(folderHeader(2))).toBe(0)

      rerender(workingTree(false))
      // Mine: all seven unread of the two folders, less the one accepted.
      expect(unreadChip(groupHeader(7))).toBe(6)
      expect(runningChip(groupHeader(7))).toBe(2)
    } finally {
      useAppWorkspaceStore.setState({ folderGroups: [] })
    }
  })

  it("does not count on a group a session the held list has not taken in yet", () => {
    const members = [1, 2].map(
      (id, i) =>
        ({
          ...folder(id, `member-${id}`),
          sort_order: i + 1,
          group_id: 7,
        }) as FolderDetail
    )
    const sessions = [
      finished(1, 1, FIXED),
      conv(2, 2, { status: "in_progress" }),
    ]
    useAppWorkspaceStore.setState({
      folders: members,
      allFolders: members,
      folderGroups: [{ id: 7, name: "Work", color: "inherit", sort_order: 1 }],
      conversations: sessions,
    })
    try {
      const { container } = render(workingTree())
      fireEvent.pointerEnter(surface())
      setConversations([
        ...sessions,
        finished(3, 2, FIXED + MINUTE),
        conv(4, 1, { status: "in_progress" }),
      ])
      expect(ids(container).sort()).toEqual([1, 2])
      expect(unreadChip(groupHeader(7))).toBe(1)
      expect(runningChip(groupHeader(7))).toBe(1)

      fireEvent.pointerLeave(surface())
      expect(ids(container).sort()).toEqual([1, 2, 3, 4])
      expect(unreadChip(groupHeader(7))).toBe(2)
      expect(runningChip(groupHeader(7))).toBe(2)
    } finally {
      useAppWorkspaceStore.setState({ folderGroups: [] })
    }
  })

  // The held list does not take a newcomer in; its header does not count one
  // the list does not show either.
  it("does not count a session the held list has not taken in yet", () => {
    const sessions = withBacklog()
    useAppWorkspaceStore.setState({ conversations: sessions })
    const { container } = render(workingTree())
    fireEvent.pointerEnter(surface())
    setConversations([
      ...sessions,
      finished(7, 1, FIXED + 2 * MINUTE),
      conv(8, 1, { status: "in_progress" }),
    ])
    expect(ids(container).sort()).toEqual([4, 5, 6])
    expect(unreadChip(folderHeader(1))).toBe(2)
    expect(runningChip(folderHeader(1))).toBe(1)

    fireEvent.pointerLeave(surface())
    expect(ids(container).sort()).toEqual([4, 5, 6, 7, 8])
    expect(unreadChip(folderHeader(1))).toBe(3)
    expect(runningChip(folderHeader(1))).toBe(2)
  })
})
