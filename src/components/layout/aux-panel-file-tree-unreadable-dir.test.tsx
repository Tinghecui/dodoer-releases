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

// 文件树展开一个无权读取的目录时（后端返回 permission_denied），目录行旁边显示
// 「权限不足」；空目录、可读目录、其他错误都不显示。用真实的文件树面板，只把
// 外部依赖换掉。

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

// 工作区快照：三个同级目录，子项都是空的（快照不往下读，展开时懒加载）。
const TREE: FileTreeNode[] = [
  { kind: "dir", name: "empty", path: "empty", children: [] },
  { kind: "dir", name: "locked", path: "locked", children: [] },
  {
    kind: "dir",
    name: "locked-link",
    path: "locked-link",
    children: [],
    symlink: true,
  },
  { kind: "dir", name: "other", path: "other", children: [] },
  { kind: "dir", name: "readable", path: "readable", children: [] },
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
import { resetUnreadableDirs } from "./file-tree-unreadable-dir"

function appError(code: string, message: string) {
  return { code, message }
}

let lockedReadable = false

function installBackend() {
  mocks.getFileTree.mockImplementation(async (path: string) => {
    if (path === `${ROOT}/locked`) {
      if (!lockedReadable) {
        throw appError("permission_denied", "Permission denied (os error 13)")
      }
      return [{ kind: "file", name: "secret.txt", path: "secret.txt" }]
    }
    if (path === `${ROOT}/locked-link`) {
      throw appError("permission_denied", "Permission denied (os error 13)")
    }
    if (path === `${ROOT}/empty`) return []
    if (path === `${ROOT}/readable`) {
      return [{ kind: "file", name: "notes.md", path: "notes.md" }]
    }
    if (path === `${ROOT}/other`) {
      throw appError("io_error", "Input/output error")
    }
    return []
  })
}

function folderRow(name: string): HTMLElement {
  // 目录行的表头按钮带 data-tree-row-path，提示就渲染在它里面（suffix）。
  const row = document.querySelector<HTMLElement>(
    `button[data-tree-row-path="${name}"]`
  )
  if (!row) throw new Error(`no row for ${name}`)
  return row
}

function noteIn(name: string): HTMLElement | null {
  return folderRow(name).querySelector(
    '[data-testid="file-tree-unreadable-dir"]'
  )
}

async function toggle(name: string) {
  await act(async () => {
    fireEvent.click(folderRow(name))
  })
}

function callsFor(name: string): number {
  return mocks.getFileTree.mock.calls.filter(
    (call) => call[0] === `${ROOT}/${name}`
  ).length
}

describe("文件树：无权读取的目录", () => {
  beforeEach(() => {
    lockedReadable = false
    workspaceState.tree = TREE
    workspaceState.seq = 1
    workspaceState.version = 1
    mocks.getFileTree.mockReset()
    installBackend()
    resetUnreadableDirs()
  })

  afterEach(() => {
    cleanup()
    resetUnreadableDirs()
  })

  it("展开被拒的目录显示「Permission denied」，空目录和可读目录没有提示", async () => {
    render(<FileTreeTab />)
    await screen.findByText("locked")

    await toggle("locked")
    await toggle("empty")
    await toggle("readable")

    await waitFor(() => expect(noteIn("locked")).not.toBeNull())
    expect(noteIn("locked")?.textContent).toBe("Permission denied")
    await screen.findByText("notes.md")
    expect(noteIn("empty")).toBeNull()
    expect(noteIn("readable")).toBeNull()
    expect(screen.getAllByTestId("file-tree-unreadable-dir")).toHaveLength(1)
  })

  it("别的读取错误不显示权限提示", async () => {
    render(<FileTreeTab />)
    await screen.findByText("other")

    await toggle("other")
    await waitFor(() => expect(callsFor("other")).toBe(1))
    // 等读取的 promise 落定再看。
    await act(async () => {})
    expect(noteIn("other")).toBeNull()
    expect(screen.queryByTestId("file-tree-unreadable-dir")).toBeNull()
  })

  it("目录改成能读以后收起再展开：重新请求，提示消失，子项出现", async () => {
    render(<FileTreeTab />)
    await screen.findByText("locked")

    await toggle("locked")
    await waitFor(() => expect(noteIn("locked")).not.toBeNull())
    expect(callsFor("locked")).toBe(1)

    lockedReadable = true
    await toggle("locked") // 收起
    await toggle("locked") // 再展开

    await waitFor(() => expect(callsFor("locked")).toBe(2))
    await screen.findByText("secret.txt")
    expect(noteIn("locked")).toBeNull()
  })

  it("权限恢复后工作区快照带出子项：提示立刻消失，收起再展开也不再出现", async () => {
    const { rerender } = render(<FileTreeTab />)
    await screen.findByText("locked")

    await toggle("locked")
    await waitFor(() => expect(noteIn("locked")).not.toBeNull())

    // 权限改回来以后，工作区刷新（例如「从磁盘重新加载」），快照里 locked
    // 有了子项。
    lockedReadable = true
    workspaceState.tree = TREE.map((node) =>
      node.path === "locked" && node.kind === "dir"
        ? {
            ...node,
            children: [
              { kind: "file", name: "secret.txt", path: "locked/secret.txt" },
            ],
          }
        : node
    )
    workspaceState.seq = 2
    workspaceState.version = 2
    rerender(<FileTreeTab />)

    await screen.findByText("secret.txt")
    await waitFor(() => expect(noteIn("locked")).toBeNull())

    await toggle("locked") // 收起
    await toggle("locked") // 再展开
    await act(async () => {})
    expect(noteIn("locked")).toBeNull()
    expect(screen.queryByTestId("file-tree-unreadable-dir")).toBeNull()
  })

  it("既是链接又被拒的目录：链接图标和提示在同一行横排", async () => {
    render(<FileTreeTab />)
    await screen.findByText("locked-link")

    await toggle("locked-link")
    await waitFor(() => expect(noteIn("locked-link")).not.toBeNull())
    const wrapper = noteIn("locked-link")?.parentElement
    // suffix 外层是 flex 子项，默认会被块化；svg 在 preflight 下也是 block，
    // 不横排的话图标和文字会上下折成两行。
    expect(wrapper?.className).toMatch(/\binline-flex\b/)
    expect(wrapper?.className).toMatch(/\bitems-center\b/)
    expect(wrapper?.querySelector("svg")).not.toBeNull()
  })
})
