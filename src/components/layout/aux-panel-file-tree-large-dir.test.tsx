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
    pendingRevealPath: null,
    consumePendingRevealPath: vi.fn(),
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

// 工作区快照：一个目录 many（快照不往下读，展开时懒加载出 manyCount 个文件）。
const TREE: FileTreeNode[] = [
  { kind: "dir", name: "many", path: "many", children: [] },
  { kind: "file", name: "readme.md", path: "readme.md" },
]

// 每一行都带一整套右键菜单，在 jsdom 里挂一行约 10 毫秒；点一次「再显示」，已经
// 显示的行还要全部重画。1000 个文件分 5 批全显示出来，前后一共画 3000 行，机器忙
// 时要 15 秒以上，刚好超时（2026-12-24 实测）。所以要把行真的显示出来的用例只放
// 两批多一点：整批、不满一批、全部显示完都走得到。
const SHOW_ALL_COUNT = 450
let manyCount = 1000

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
      return Array.from({ length: manyCount }, (_, i) => ({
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
  await act(async () => {
    fireEvent.click(row)
  })
}

describe("文件树：很大的目录分批显示", () => {
  beforeEach(() => {
    activeFile.path = null
    manyCount = 1000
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
    manyCount = SHOW_ALL_COUNT
    render(<FileTreeTab />)
    await screen.findByText("many")
    await expandMany()
    await screen.findByText(fileName(0))

    await act(async () => {
      fireEvent.click(screen.getByTestId("file-tree-show-more"))
    })
    expect(rowsUnder("many")).toHaveLength(400)
    expect(screen.queryByText(fileName(399))).not.toBeNull()

    // 剩下的不满一批：按钮上写剩几个，点了就全出来
    const more = screen.getByTestId("file-tree-show-more")
    expect(more.textContent).toContain('"count":50')
    await act(async () => {
      fireEvent.click(more)
    })
    expect(rowsUnder("many")).toHaveLength(SHOW_ALL_COUNT)
    expect(screen.queryByTestId("file-tree-show-more")).toBeNull()
  })

  it("当前打开的文件排在上限之外时也会显示出来", async () => {
    manyCount = SHOW_ALL_COUNT
    const last = fileName(SHOW_ALL_COUNT - 1)
    activeFile.path = `${ROOT}/many/${last}`
    render(<FileTreeTab />)
    await screen.findByText("many")

    await expandMany()
    await waitFor(() => expect(screen.queryByText(last)).not.toBeNull(), {
      timeout: 10_000,
    })
  })
})
