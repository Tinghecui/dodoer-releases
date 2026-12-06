import { act, cleanup, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { toast } from "sonner"

import { BranchDropdown } from "./branch-dropdown"
import type { FolderDetail } from "@/lib/types"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"

/**
 * 推送成功的提示：同一个文件夹开着几个会话，就挂着几个分支按钮，每个都在听
 * 「推送成功」的广播。提示必须带按文件夹固定的 id，让 sonner 合成一个，
 * 不能一次叠出好几个一样的。
 */

type Handler = (payload: unknown) => void
const listeners = new Map<string, Set<Handler>>()
// 订阅什么时候算「接上了」由测试控制，用来测卸载早于订阅完成的情况。
let holdSubscribe = false
const pendingResolves: Array<() => void> = []

vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn((event: string, handler: Handler) => {
    const add = () => {
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(handler)
      return () => {
        set!.delete(handler)
      }
    }
    if (!holdSubscribe) return Promise.resolve(add())
    return new Promise<() => void>((resolve) => {
      pendingResolves.push(() => resolve(add()))
    })
  }),
  emitEvent: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  gitInit: vi.fn(),
  gitNewBranch: vi.fn(),
  gitWorktreeAdd: vi.fn(),
  gitListAllBranches: vi.fn(async () => ({
    local: [],
    remote: [],
    worktree_branches: [],
    main_worktree_branch: null,
  })),
  gitMerge: vi.fn(),
  gitRebase: vi.fn(),
  gitDeleteBranch: vi.fn(),
  gitDeleteRemoteBranch: vi.fn(),
  gitRemoveWorktree: vi.fn(),
  getFolder: vi.fn(),
  // 推送、提交成功后分支按钮会马上重读分支（#2651），要给个真的答案。
  getGitHead: vi.fn(async () => ({
    is_repo: true,
    branch: "main",
    detached: false,
    short_sha: "abc1234",
  })),
  listAllConversations: vi.fn(async () => []),
  listAllFolderDetails: vi.fn(async () => []),
  listFolderGroups: vi.fn(async () => []),
  listOpenFolderDetails: vi.fn(async () => []),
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

vi.mock("@/contexts/tab-context", () => ({
  useTabActions: () => ({
    openNewConversationTab: vi.fn(),
    setDraftWorktree: vi.fn(),
  }),
  useTabStore: (selector: (s: { tabs: never[] }) => unknown) =>
    selector({ tabs: [] }),
}))

vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({ openConversations: vi.fn() }),
}))

vi.mock("@/contexts/git-credential-context", () => ({
  useGitCredential: () => ({ withCredentialRetry: vi.fn() }),
}))

vi.mock("@/hooks/use-switch-to-branch", () => ({
  useSwitchToBranch: () => vi.fn(),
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

function folder(id: number): FolderDetail {
  return {
    id,
    name: `folder-${id}`,
    path: `/repo/folder-${id}`,
    git_branch: null,
    default_agent_type: null,
    last_opened_at: "2026-01-01T00:00:00Z",
    sort_order: id,
    color: "blue",
    parent_id: null,
    kind: "regular",
    alias: null,
    group_id: null,
  }
}

function emit(event: string, payload: unknown) {
  for (const handler of listeners.get(event) ?? []) handler(payload)
}

const PUSH = "folder://git-push-succeeded"

beforeEach(() => {
  resetAppWorkspaceStore()
  useAppWorkspaceStore.getState().applyGitHead(7, {
    is_repo: true,
    branch: "main",
    detached: false,
    short_sha: "abc1234",
  })
  listeners.clear()
  holdSubscribe = false
  pendingResolves.length = 0
  vi.mocked(toast.success).mockClear()
})

afterEach(() => cleanup())

describe("BranchDropdown — 推送成功提示", () => {
  it("同一个文件夹挂几个分支按钮，推送成功的提示都用同一个 id", async () => {
    await act(async () => {
      render(
        <>
          <BranchDropdown folder={folder(7)} isChatMode={false} />
          <BranchDropdown folder={folder(7)} isChatMode={false} />
        </>
      )
    })

    act(() => {
      emit(PUSH, { folder_id: 7, pushed_commits: 1, upstream_set: false })
    })

    const calls = vi
      .mocked(toast.success)
      .mock.calls.filter(([title]) => title === "toasts.pushCodeCompleted")
    expect(calls).toHaveLength(2)
    for (const [, options] of calls) {
      expect(options).toMatchObject({ id: "git-push-succeeded:7" })
    }
  })

  it("订阅还没接上就卸载的，接上以后马上退订，不再弹提示", async () => {
    holdSubscribe = true
    const { unmount } = render(
      <BranchDropdown folder={folder(7)} isChatMode={false} />
    )
    unmount()

    await act(async () => {
      for (const resolve of pendingResolves) resolve()
      await Promise.resolve()
    })

    act(() => {
      emit(PUSH, { folder_id: 7, pushed_commits: 1, upstream_set: false })
      emit("folder://git-commit-succeeded", {
        folder_id: 7,
        committed_files: 1,
      })
    })

    expect(toast.success).not.toHaveBeenCalled()
  })
})
