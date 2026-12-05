// 在 Changes 面板提交成功后，这个项目里开着的工作区差异原地重读（ACanvasHERE/dodoer#2258）。
// 用真实的工作区上下文和 Changes 面板，全程不发任何文件监视事件：
// 只靠提交成功这一步本身把差异刷新到新的 HEAD。
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { GitChangesTab } from "./aux-panel-git-changes-tab"
import {
  WorkspaceProvider,
  useWorkspaceActions,
  useWorkspaceContext,
} from "@/contexts/workspace-context"
import enMessages from "@/i18n/messages/en.json"
import { buildFileTabId } from "@/lib/file-tab-id"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import { resetFolderTabsStore } from "@/stores/folder-tabs-store"
import { resetTabStore } from "@/stores/tab-store"

// 工作区的 HEAD 和磁盘：提交前工作区比 HEAD 多两行，提交后两者相同。
const repo = vi.hoisted(() => ({
  committed: false,
  // 每次渲染返回同一个数组，和真的 store 一样。
  before: [{ path: "notes.md", status: "M", additions: 2, deletions: 0 }],
  after: [] as {
    path: string
    status: string
    additions: number
    deletions: number
  }[],
  tree: [] as never[],
  folder: { id: 1, path: "/repo", name: "repo", color: "inherit" },
}))
const TWO_ADDED = [
  "diff --git a/notes.md b/notes.md",
  "--- a/notes.md",
  "+++ b/notes.md",
  "@@ -1 +1,3 @@",
  " one",
  "+two",
  "+three",
].join("\n")

const api = vi.hoisted(() => ({
  gitDiff: vi.fn(),
  gitDiffWithBranch: vi.fn(),
  gitShowDiff: vi.fn(),
  gitShowFile: vi.fn(),
  readFilePreview: vi.fn(),
  gitCommit: vi.fn(),
}))

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  gitDiff: api.gitDiff,
  gitDiffWithBranch: api.gitDiffWithBranch,
  gitShowDiff: api.gitShowDiff,
  gitShowFile: api.gitShowFile,
  readFilePreview: api.readFilePreview,
  gitCommit: api.gitCommit,
  gitStatus: vi.fn(async () => []),
}))

// 后端事件一律不来：不发文件监视事件。
vi.mock(import("@/lib/platform"), async (importOriginal) => ({
  ...(await importOriginal()),
  subscribe: vi.fn(async () => () => {}) as never,
}))

vi.mock("@/hooks/use-workspace-state-store", () => ({
  useWorkspaceStateStore: () => ({
    rootPath: "/repo",
    seq: 1,
    version: 1,
    health: "healthy" as const,
    tree: repo.tree,
    git: repo.committed ? repo.after : repo.before,
    error: null,
    degraded: false,
    isGitRepo: true,
    requestResync: async () => {},
    restart: async () => {},
    subscribeEnvelopes: () => () => {},
  }),
  getWorkspaceStateStore: () => ({
    acquire: () => {},
    release: () => {},
    subscribeEnvelopes: () => () => {},
  }),
}))

vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({
    activeFolder: repo.folder,
    activeFolderId: 1,
  }),
}))

vi.mock("@/hooks/use-sorted-available-agents", () => ({
  useSortedAvailableAgents: () => ({
    sortedTypes: ["claude_code"],
    defaultOrder: ["claude_code"],
    fresh: true,
    refresh: async () => {},
  }),
}))

vi.mock("@/hooks/use-git-quick-actions", () => ({
  useGitQuickActions: () => ({
    running: false,
    runGitTask: vi.fn(),
    pull: vi.fn(),
    fetchAll: vi.fn(),
    updateBranch: vi.fn(),
    reportConflict: vi.fn(),
    openCommitWindow: vi.fn(),
    openPushWindow: vi.fn(),
    openStashDialog: vi.fn(),
    openUnstashWindow: vi.fn(),
    dialogs: null,
  }),
}))

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    dismiss: vi.fn(),
  }),
}))

const WORKING_ALL = buildFileTabId({ kind: "diff-working-all", folderId: 1 })
const OTHER_FOLDER = buildFileTabId({ kind: "diff-working-all", folderId: 2 })

// 当前标签的增删行数，按统一差异的 +/- 行数。
function stat(content: string): string {
  let add = 0
  let del = 0
  for (const line of content.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue
    if (line.startsWith("+")) add += 1
    else if (line.startsWith("-")) del += 1
  }
  return `+${add} -${del}`
}

function Probe() {
  const { fileTabs, activeFileTabId } = useWorkspaceContext()
  const actions = useWorkspaceActions()
  const active = fileTabs.find((tab) => tab.id === activeFileTabId)
  const working = fileTabs.find((tab) => tab.id === WORKING_ALL)
  return (
    <div>
      <output data-testid="active-tab">{activeFileTabId ?? "none"}</output>
      <output data-testid="working-open">{String(Boolean(working))}</output>
      <output data-testid="working-stat">
        {working && !working.loading ? stat(working.content) : "-"}
      </output>
      <output data-testid="active-loading">
        {String(Boolean(active?.loading))}
      </output>
      <button
        type="button"
        onClick={() => void actions.openWorkingTreeDiff(undefined)}
      >
        open working
      </button>
      <button
        type="button"
        onClick={() =>
          void actions.openWorkingTreeDiff(undefined, { folderId: 2 })
        }
      >
        open other folder
      </button>
      <button
        type="button"
        onClick={() => void actions.openBranchDiff("main", undefined)}
      >
        open branch
      </button>
      <button
        type="button"
        onClick={() =>
          void actions.openCommitDiff("abc1234", undefined, "earlier")
        }
      >
        open commit
      </button>
      <button type="button" onClick={() => actions.closeFileTab(WORKING_ALL)}>
        close working
      </button>
    </div>
  )
}

function renderAll() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <WorkspaceProvider>
        <Probe />
        <GitChangesTab />
      </WorkspaceProvider>
    </NextIntlClientProvider>
  )
}

async function commitFromChanges() {
  const box = screen.getByPlaceholderText("Commit message (Enter to commit)")
  fireEvent.change(box, { target: { value: "notes" } })
  await act(async () => {
    fireEvent.keyDown(box, { key: "Enter" })
  })
  await waitFor(() => expect(api.gitCommit).toHaveBeenCalledTimes(1))
}

async function click(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }))
  })
}

function workingDiffReadsOf(root: string): number {
  return api.gitDiff.mock.calls.filter((call) => call[0] === root).length
}

beforeEach(() => {
  repo.committed = false
  resetFolderTabsStore()
  resetTabStore()
  resetAppWorkspaceStore()
  useAppWorkspaceStore.setState({
    allFolders: [
      { id: 1, path: "/repo", name: "repo", color: "inherit" },
      { id: 2, path: "/repo2", name: "repo2", color: "inherit" },
    ] as never,
    foldersHydrated: true,
  })
  api.gitDiff.mockImplementation(async () => (repo.committed ? "" : TWO_ADDED))
  api.gitDiffWithBranch.mockImplementation(async () => TWO_ADDED)
  api.gitShowDiff.mockImplementation(async () => TWO_ADDED)
  api.gitShowFile.mockImplementation(async () => "")
  api.readFilePreview.mockImplementation(async () => ({
    path: "",
    content: "",
  }))
  // 提交成功后 HEAD 等于工作区。
  api.gitCommit.mockImplementation(async () => {
    repo.committed = true
    return { committed_files: 1 }
  })
})

afterEach(() => {
  vi.clearAllMocks()
})

describe("committing from the Changes panel", () => {
  it("re-reads the open working tree diff against the new HEAD, in place", async () => {
    renderAll()
    await click("open other folder")
    await click("open branch")
    await click("open commit")
    await click("open working")
    await waitFor(() =>
      expect(screen.getByTestId("working-stat")).toHaveTextContent("+2 -0")
    )
    expect(screen.getByTestId("active-tab")).toHaveTextContent(WORKING_ALL)
    const otherFolderReads = workingDiffReadsOf("/repo2")
    const branchReads = api.gitDiffWithBranch.mock.calls.length
    const commitReads = api.gitShowDiff.mock.calls.length
    expect(otherFolderReads).toBe(1)

    await commitFromChanges()

    await waitFor(() =>
      expect(screen.getByTestId("working-stat")).toHaveTextContent("+0 -0")
    )
    expect(workingDiffReadsOf("/repo")).toBe(2)
    // 同一个标签仍是当前标签。
    expect(screen.getByTestId("active-tab")).toHaveTextContent(WORKING_ALL)
    // 别的项目的工作区差异、分支差异、提交差异都不重读。
    expect(workingDiffReadsOf("/repo2")).toBe(otherFolderReads)
    expect(api.gitDiffWithBranch).toHaveBeenCalledTimes(branchReads)
    expect(api.gitShowDiff).toHaveBeenCalledTimes(commitReads)
    expect(screen.getByTestId("working-open")).toHaveTextContent("true")
    expect(OTHER_FOLDER).not.toBe(WORKING_ALL)
  })

  it("does not reopen a working tree diff that was closed before the commit", async () => {
    renderAll()
    await click("open working")
    await waitFor(() =>
      expect(screen.getByTestId("working-stat")).toHaveTextContent("+2 -0")
    )
    await click("close working")
    expect(screen.getByTestId("working-open")).toHaveTextContent("false")
    const reads = workingDiffReadsOf("/repo")

    await commitFromChanges()
    // 让提交之后的读取有机会跑完。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(screen.getByTestId("working-open")).toHaveTextContent("false")
    expect(workingDiffReadsOf("/repo")).toBe(reads)
  })

  it("does not re-read anything when the commit fails", async () => {
    api.gitCommit.mockImplementation(async () => {
      throw new Error("nothing to commit")
    })
    renderAll()
    await click("open working")
    await waitFor(() =>
      expect(screen.getByTestId("working-stat")).toHaveTextContent("+2 -0")
    )
    const reads = workingDiffReadsOf("/repo")

    await commitFromChanges()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(workingDiffReadsOf("/repo")).toBe(reads)
    expect(screen.getByTestId("working-stat")).toHaveTextContent("+2 -0")
  })
})
