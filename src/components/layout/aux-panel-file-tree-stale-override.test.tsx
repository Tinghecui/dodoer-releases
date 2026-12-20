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

// 文件树里删空一个展开着的目录（懒加载把空列表记成覆盖），之后文件在终端里被
// 恢复：后端快照已经有这个文件，「从磁盘重新加载」或文件变化通知到了以后，
// 文件树要按后端的真实内容显示它。用真实的文件树面板，只把外部依赖换掉。

const ROOT = "/tmp/fixture-repo"

const mocks = vi.hoisted(() => ({
  getFileTree: vi.fn(),
  requestResync: vi.fn(async () => undefined),
  subscribeEnvelopes: vi.fn(() => () => undefined),
  restart: vi.fn(async () => undefined),
}))

vi.mock("next-intl", () => ({
  useTranslations: (ns?: string) => (key: string) => {
    if (ns === "DirectoryBrowser" && key === "permissionDenied") {
      return "Permission denied"
    }
    return key
  },
}))

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}))

vi.mock("@/lib/platform", () => ({
  isRemoteDesktopWindow: () => false,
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
  useWorkspaceFileTabs: () => ({ activeFilePath: null }),
}))

// 删掉 docs/notes.md 以后的快照：docs 是空目录。
const EMPTY_TREE: FileTreeNode[] = [
  { kind: "dir", name: "docs", path: "docs", children: [] },
]
// 终端里 git checkout 恢复以后的快照：docs 下又有 notes.md。
const RESTORED_TREE: FileTreeNode[] = [
  {
    kind: "dir",
    name: "docs",
    path: "docs",
    children: [{ kind: "file", name: "notes.md", path: "docs/notes.md" }],
  },
]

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
  tree: EMPTY_TREE,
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

type EnvelopeListener = (envelope: { changed_paths?: string[] }) => void
let envelopeListeners: EnvelopeListener[] = []

function folderRow(name: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(
    `button[data-tree-row-path="${name}"]`
  )
  if (!row) throw new Error(`no row for ${name}`)
  return row
}

// 删空的 docs 展开着（懒加载拿到空列表），然后文件被恢复、快照更新了。
async function renderWithStaleEmptyDocs() {
  const view = render(<FileTreeTab />)
  await screen.findByText("docs")
  await act(async () => {
    fireEvent.click(folderRow("docs"))
  })
  await waitFor(() =>
    expect(mocks.getFileTree).toHaveBeenCalledWith(`${ROOT}/docs`, 1)
  )
  await act(async () => {})

  workspaceState.tree = RESTORED_TREE
  workspaceState.seq = 2
  workspaceState.version = 2
  view.rerender(<FileTreeTab />)
  await act(async () => {})
  return view
}

describe("文件树：删空的目录里文件被恢复", () => {
  beforeEach(() => {
    workspaceState.tree = EMPTY_TREE
    workspaceState.seq = 1
    workspaceState.version = 1
    envelopeListeners = []
    mocks.getFileTree.mockReset()
    mocks.getFileTree.mockImplementation(async () => [])
    mocks.requestResync.mockClear()
    mocks.subscribeEnvelopes.mockImplementation(((
      listener: EnvelopeListener
    ) => {
      envelopeListeners.push(listener)
      return () => {
        envelopeListeners = envelopeListeners.filter((l) => l !== listener)
      }
    }) as never)
  })

  afterEach(() => {
    cleanup()
  })

  it("右键目录「从磁盘重新加载」：恢复的文件出现", async () => {
    await renderWithStaleEmptyDocs()
    // 这时文件树还盖着那份空列表。
    expect(screen.queryByText("notes.md")).toBeNull()

    fireEvent.contextMenu(folderRow("docs"))
    const item = await screen.findByRole("menuitem", {
      name: "reloadFromDisk",
    })
    await act(async () => {
      fireEvent.click(item)
    })

    expect(mocks.requestResync).toHaveBeenCalled()
    await screen.findByText("notes.md")
  })

  it("文件变化通知带上恢复的文件：不用手动刷新也出现", async () => {
    await renderWithStaleEmptyDocs()
    expect(screen.queryByText("notes.md")).toBeNull()

    await act(async () => {
      for (const listener of envelopeListeners) {
        listener({ changed_paths: ["docs/notes.md"] })
      }
    })

    await screen.findByText("notes.md")
  })
})
