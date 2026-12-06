import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { useGitQuickActions } from "./use-git-quick-actions"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"

// #2651：初始化 Git 仓库（以及切分支、新建分支）成功以后，
// 分支按钮要马上重读当前分支，不能等非仓库那 60 秒一次的轮询。

vi.mock("@/lib/api", () => ({
  gitFetch: vi.fn(),
  gitPull: vi.fn(),
  gitUpdateBranch: vi.fn(),
  openCommitWindow: vi.fn(),
  openPushWindow: vi.fn(),
  openStashWindow: vi.fn(),
  getFolder: vi.fn(async () => ({ id: 7, git_branch: null })),
  getGitHead: vi.fn(),
  listOpenFolderDetails: vi.fn(async () => []),
  listAllFolderDetails: vi.fn(async () => []),
  listFolderGroups: vi.fn(async () => []),
  listAllConversations: vi.fn(async () => []),
  openFolder: vi.fn(),
  openFolderById: vi.fn(),
  openWorktreeFolder: vi.fn(),
  removeFolderFromWorkspace: vi.fn(),
  applySidebarLayout: vi.fn(),
  createFolderGroup: vi.fn(),
  updateFolderGroup: vi.fn(),
  deleteFolderGroup: vi.fn(),
  setFolderGroup: vi.fn(),
}))

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

vi.mock("@/contexts/task-context", () => ({
  useTaskContext: () => ({
    addTask: vi.fn(),
    updateTask: vi.fn(),
    removeTask: vi.fn(),
  }),
}))

vi.mock("@/contexts/alert-context", () => ({
  useAlertContext: () => ({ pushAlert: vi.fn() }),
}))

vi.mock("@/contexts/git-credential-context", () => ({
  useGitCredential: () => ({ withCredentialRetry: vi.fn() }),
}))

const { getGitHead } = await import("@/lib/api")
const mockGetGitHead = vi.mocked(getGitHead)

beforeEach(() => {
  resetAppWorkspaceStore()
  mockGetGitHead.mockReset()
})

describe("useGitQuickActions — 任务成功后重读分支 (#2651)", () => {
  it("初始化 Git 仓库成功以后，记成「不是仓库」的文件夹马上变成 master", async () => {
    useAppWorkspaceStore.getState().applyGitHead(7, {
      is_repo: false,
      branch: null,
      detached: false,
      short_sha: null,
    })
    mockGetGitHead.mockResolvedValue({
      is_repo: true,
      branch: "master",
      detached: false,
      short_sha: null,
    })

    const { result } = renderHook(() =>
      useGitQuickActions({ folderId: 7, folderPath: "/tmp/plain-folder" })
    )

    await act(async () => {
      await result.current.runGitTask("init", async () => undefined)
    })

    await vi.waitFor(() => {
      expect(useAppWorkspaceStore.getState().branches.get(7)).toBe("master")
    })
    expect(useAppWorkspaceStore.getState().gitHeads.get(7)?.is_repo).toBe(true)
    expect(mockGetGitHead).toHaveBeenCalledWith("/tmp/plain-folder")
  })
})
