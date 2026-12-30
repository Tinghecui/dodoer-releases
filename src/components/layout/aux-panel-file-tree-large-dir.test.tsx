import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FileTreeNode } from "@/lib/types"

// 展开一个有上千个文件的目录时，文件树先只显示前 200 个，末尾一行「再显示」，
// 点了再多显示一批；当前打开的文件排在后面时也要显示出来（#3210）。用真实的
// 文件树面板，只把外部依赖换掉。

const ROOT = "/tmp/fixture-repo"

const activeFile = vi.hoisted(() => ({ path: null as string | null }))
// 辅助面板的状态：面板开没开、前台是哪一页、有没有待定位的路径。
const auxPanel = vi.hoisted(() => ({
  isOpen: true,
  activeTab: "file_tree" as string,
  pendingRevealPath: null as string | null,
}))

const mocks = vi.hoisted(() => ({
  getFileTree: vi.fn(),
  requestResync: vi.fn(async () => undefined),
  subscribeEnvelopes: vi.fn(() => () => undefined),
  restart: vi.fn(async () => undefined),
}))

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}))

vi.mock("@/lib/platform", () => ({
  revealItemInDir: vi.fn(),
  subscribe: vi.fn(async () => () => undefined),
}))

vi.mock("@/lib/transport", () => ({
  isDesktop: () => false,
  isRemoteDesktopMode: () => false,
}))

vi.mock("@/lib/api", () => {
  const noop = vi.fn(async () => undefined)
  return {
    getFileTree: mocks.getFileTree,
    createFileTreeEntry: noop,
    deleteFileTreeEntry: noop,
    downloadWorkspaceDir: noop,
    downloadWorkspaceFile: noop,
    gitAddFiles: noop,
    getGitBranch: vi.fn(async () => "main"),
    gitListAllBranches: vi.fn(async () => ({
      local: [],
      remote: [],
      worktree_branches: [],
      main_worktree_branch: null,
    })),
    gitRollbackFile: noop,
    gitStatus: vi.fn(async () => []),
    moveFileTreeEntry: noop,
    readFilePreview: vi.fn(async () => ({ content: "" })),
    openCommitWindow: noop,
    openInCode: noop,
    renameFileTreeEntry: noop,
    WORKSPACE_DOWNLOAD_CANCELLED: "cancelled",
  }
})

vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({
    activeFolder: { id: 1, path: ROOT, name: "fixture-repo" },
  }),
}))

vi.mock("@/contexts/aux-panel-context", () => ({
  useAuxPanelContext: () => ({
    isOpen: auxPanel.isOpen,
    activeTab: auxPanel.activeTab,
    pendingRevealPath: auxPanel.pendingRevealPath,
    consumePendingRevealPath: () => {
      auxPanel.pendingRevealPath = null
    },
    setOpen: vi.fn(),
  }),
}))

vi.mock("@/contexts/tab-context", () => ({
  useTabStore: (selector: (s: unknown) => unknown) =>
    selector({ tabs: [], activeTabId: null }),
}))

vi.mock("@/contexts/terminal-context", () => ({
  useTerminalContext: () => ({ createTerminalInDirectory: vi.fn() }),
}))

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }))

vi.mock("@/hooks/use-open-file-preview-target", () => ({
  useOpenFilePreviewTarget: () => vi.fn(),
}))

vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceActions: () => ({
    openBranchDiff: vi.fn(),
    openWorkingTreeDiff: vi.fn(),
    retargetFilePaths: vi.fn(),
  }),
  useWorkspaceFileTabs: () => ({ activeFilePath: activeFile.path }),
}))

// 工作区快照：一个目录 many（快照不往下读，展开时懒加载出 1000 个文件）。
const TREE: FileTreeNode[] = [
  { kind: "dir", name: "many", path: "many", children: [] },
  { kind: "file", name: "readme.md", path: "readme.md" },
]

const MANY_COUNT = 1000

function fileName(i: number): string {
  return `file${String(i).padStart(4, "0")}.txt`
}

const workspaceState: {
  tree: FileTreeNode[]
  seq: number
  version: number
  [key: string]: unknown
} = {
  rootPath: ROOT,
  seq: 1,
  version: 1,
  health: "healthy" as const,
  tree: TREE,
  git: [],
  error: null,
  degraded: false,
  isGitRepo: true,
  requestResync: mocks.requestResync,
  restart: mocks.restart,
  subscribeEnvelopes: mocks.subscribeEnvelopes,
}

vi.mock("@/hooks/use-workspace-state-store", () => ({
  useWorkspaceStateStore: () => workspaceState,
}))

import { FileTreeTab } from "./aux-panel-file-tree-tab"

function installBackend() {
  mocks.getFileTree.mockImplementation(async (path: string) => {
    if (path === `${ROOT}/many`) {
      return Array.from({ length: MANY_COUNT }, (_, i) => ({
        kind: "file",
        name: fileName(i),
        path: fileName(i),
      }))
    }
    return []
  })
}

function rowsUnder(dir: string): Element[] {
  return Array.from(document.querySelectorAll("[data-tree-row-path]")).filter(
    (el) => el.getAttribute("data-tree-row-path")?.startsWith(`${dir}/`)
  )
}

async function expandMany() {
  const row = document.querySelector<HTMLElement>(
    'button[data-tree-row-path="many"]'
  )
  if (!row) throw new Error("no row for many")
  // 当前打开的文件在 many 里时，文件树挂上就会自己展开它（#3494），再点就收起了。
  if (row.getAttribute("aria-expanded") === "true") return
  await act(async () => {
    fireEvent.click(row)
  })
}

describe("文件树：很大的目录分批显示", () => {
  beforeEach(() => {
    activeFile.path = null
    auxPanel.isOpen = true
    auxPanel.activeTab = "file_tree"
    auxPanel.pendingRevealPath = null
    mocks.getFileTree.mockReset()
    installBackend()
  })

  afterEach(() => {
    cleanup()
  })

  it("展开 1000 个文件的目录：先只渲染 200 行，末尾有「再显示」", async () => {
    render(<FileTreeTab />)
    await screen.findByText("many")

    await expandMany()
    await screen.findByText(fileName(0))

    expect(rowsUnder("many")).toHaveLength(200)
    expect(screen.queryByText(fileName(199))).not.toBeNull()
    expect(screen.queryByText(fileName(200))).toBeNull()
    const more = screen.getByTestId("file-tree-show-more")
    expect(more.textContent).toContain('"count":200')
    expect(more.textContent).toContain('"total":1000')
  })

  it("点「再显示」多出一批，全部显示完以后按钮消失", async () => {
    render(<FileTreeTab />)
    await screen.findByText("many")
    await expandMany()
    await screen.findByText(fileName(0))

    await act(async () => {
      fireEvent.click(screen.getByTestId("file-tree-show-more"))
    })
    expect(rowsUnder("many")).toHaveLength(400)
    expect(screen.queryByText(fileName(399))).not.toBeNull()

    for (let i = 0; i < 3; i++) {
      await act(async () => {
        fireEvent.click(screen.getByTestId("file-tree-show-more"))
      })
    }
    expect(rowsUnder("many")).toHaveLength(MANY_COUNT)
    expect(screen.queryByTestId("file-tree-show-more")).toBeNull()
  })

  it("当前打开的文件排在上限之外时也会显示出来", async () => {
    activeFile.path = `${ROOT}/many/${fileName(999)}`
    render(<FileTreeTab />)
    await screen.findByText("many")

    await expandMany()
    await waitFor(
      () => expect(screen.queryByText(fileName(999))).not.toBeNull(),
      { timeout: 10_000 }
    )
  })

  it("从别处打开排在很后面的文件：文件树滚到那一行；点树里的行不再滚（#3453）", async () => {
    const scrollSpy = vi
      .spyOn(Element.prototype, "scrollIntoView")
      .mockImplementation(() => undefined)
    try {
      activeFile.path = `${ROOT}/many/${fileName(999)}`
      const { rerender } = render(<FileTreeTab />)
      await screen.findByText("many")
      await expandMany()
      await waitFor(
        () => expect(screen.queryByText(fileName(999))).not.toBeNull(),
        { timeout: 10_000 }
      )
      const target = document.querySelector(
        `[data-tree-row-path="many/${fileName(999)}"]`
      )
      await waitFor(() =>
        expect(
          scrollSpy.mock.contexts.filter((el) => el === target)
        ).toHaveLength(1)
      )

      // 再从别处换一个文件：滚到新的那一行
      scrollSpy.mockClear()
      activeFile.path = `${ROOT}/many/${fileName(10)}`
      rerender(<FileTreeTab />)
      const second = document.querySelector(
        `[data-tree-row-path="many/${fileName(10)}"]`
      )
      await waitFor(() =>
        expect(
          scrollSpy.mock.contexts.filter((el) => el === second)
        ).toHaveLength(1)
      )

      // 点树里的一行（它本来就在眼前）：打开它不再额外滚动
      scrollSpy.mockClear()
      const clicked = document.querySelector<HTMLElement>(
        `[data-tree-row-path="many/${fileName(20)}"]`
      )
      if (!clicked) throw new Error("no row for file0020")
      await act(async () => {
        fireEvent.click(clicked)
      })
      activeFile.path = `${ROOT}/many/${fileName(20)}`
      rerender(<FileTreeTab />)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50))
      })
      expect(scrollSpy).not.toHaveBeenCalled()
    } finally {
      scrollSpy.mockRestore()
    }
  })

  it("文件页不在前台时先不滚，切回文件页再滚（#3453）", async () => {
    const scrollSpy = vi
      .spyOn(Element.prototype, "scrollIntoView")
      .mockImplementation(() => undefined)
    try {
      // 辅助面板停在别的页：文件页还挂着（forceMount），只是看不见
      auxPanel.activeTab = "git_changes"
      activeFile.path = `${ROOT}/many/${fileName(999)}`
      const { rerender } = render(<FileTreeTab />)
      await screen.findByText("many")
      await expandMany()
      await waitFor(
        () => expect(screen.queryByText(fileName(999))).not.toBeNull(),
        { timeout: 10_000 }
      )
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50))
      })
      expect(scrollSpy).not.toHaveBeenCalled()

      // 切回文件页：这时才滚到那一行
      auxPanel.activeTab = "file_tree"
      rerender(<FileTreeTab />)
      const target = document.querySelector(
        `[data-tree-row-path="many/${fileName(999)}"]`
      )
      await waitFor(() =>
        expect(
          scrollSpy.mock.contexts.filter((el) => el === target)
        ).toHaveLength(1)
      )
    } finally {
      scrollSpy.mockRestore()
    }
  })

  it("面板收起后重新打开：文件树自己展开到当前文件、滚过去并高亮（#3494）", async () => {
    const scrollSpy = vi
      .spyOn(Element.prototype, "scrollIntoView")
      .mockImplementation(() => undefined)
    try {
      // 搜索那次的定位已经在面板收起前用掉了，重新挂载时只剩「当前打开的文件」
      activeFile.path = `${ROOT}/many/${fileName(999)}`
      render(<FileTreeTab />)
      await waitFor(
        () => expect(screen.queryByText(fileName(999))).not.toBeNull(),
        { timeout: 10_000 }
      )
      const target = document.querySelector(
        `[data-tree-row-path="many/${fileName(999)}"]`
      )
      expect(target?.getAttribute("aria-selected")).toBe("true")
      await waitFor(() =>
        expect(
          scrollSpy.mock.contexts.filter((el) => el === target)
        ).toHaveLength(1)
      )
    } finally {
      scrollSpy.mockRestore()
    }
  })

  it("搜索打开子目录里的文件（同时定位父目录）：滚到文件，不滚回父目录（#3453）", async () => {
    const scrollSpy = vi
      .spyOn(Element.prototype, "scrollIntoView")
      .mockImplementation(() => undefined)
    try {
      // 顶栏搜索的做法：打开文件，同时对父目录 revealInFileTree(..., { open: false })
      activeFile.path = `${ROOT}/many/${fileName(999)}`
      auxPanel.pendingRevealPath = "many"
      render(<FileTreeTab />)
      await waitFor(
        () => expect(screen.queryByText(fileName(999))).not.toBeNull(),
        { timeout: 10_000 }
      )
      const target = document.querySelector(
        `[data-tree-row-path="many/${fileName(999)}"]`
      )
      await waitFor(() =>
        expect(
          scrollSpy.mock.contexts.filter((el) => el === target)
        ).toHaveLength(1)
      )
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50))
      })
      const parentRow = document.querySelector('[data-tree-row-path="many"]')
      expect(
        scrollSpy.mock.contexts.filter((el) => el === parentRow)
      ).toHaveLength(0)
      // 最后一次滚的是文件那一行
      const contexts = scrollSpy.mock.contexts
      expect(contexts[contexts.length - 1]).toBe(target)
    } finally {
      scrollSpy.mockRestore()
    }
  })
})
