/**
 * 任务新增的图片在详情里按图片看（#2184）：变更列表不写 +0 -0，点开是图片
 * 前后对比，而不是一句「二进制文件」。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { WorkTask } from "@/lib/types"

import { TaskDetailSheet } from "./task-detail-sheet"

const api = vi.hoisted(() => ({
  readFileBase64: vi.fn(),
  readWorkspaceFileBase64: vi.fn(),
  gitShowFileBase64: vi.fn(),
  getFolderConversation: vi.fn(),
  workTaskChangedFiles: vi.fn(),
  workTaskDiff: vi.fn(),
  workTaskDiffAnchor: vi.fn(),
  workTaskEvents: vi.fn(),
}))
vi.mock("@/lib/api", () => api)
vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn().mockResolvedValue(() => {}),
  onTransportReconnect: vi.fn(() => () => {}),
}))
vi.mock("@/stores/app-workspace-store", () => {
  const state = {
    allFolders: [
      { id: 1, path: "/repo", default_agent_type: null },
      { id: 9, path: "/repo/.worktrees/task-7", default_agent_type: null },
    ],
  }
  const useStore = (selector: (s: typeof state) => unknown) => selector(state)
  return { useAppWorkspaceStore: useStore }
})
vi.mock("@/components/ai-elements/message", () => ({
  MessageResponse: () => <div />,
}))
// 文字差异预览：画出来就说明走了「二进制文件」那条路。
vi.mock("@/components/diff/unified-diff-preview", () => ({
  UnifiedDiffPreview: ({ diffText }: { diffText: string }) => (
    <div data-testid="text-diff">{diffText}</div>
  ),
}))
vi.mock("./task-message-composer", () => ({
  TaskMessageComposer: () => <div />,
}))
vi.mock("./task-transcript-dialog", () => ({
  TaskTranscriptDialog: () => null,
}))

const PNG_BASE64 = "iVBORw0KGgo="

function task(): WorkTask {
  return {
    id: 7,
    folder_id: 1,
    title: "Capture the login page",
    config: null,
    status: "done",
    work_branch: "task/7",
    worktree_folder_id: 9,
    conversation_id: null,
    archived_at: null,
    scheduled_at: null,
    cleanup_state: null,
    preflight: null,
    files_changed: 1,
    base_sha: "abc1234",
    base_branch: "main",
    result_summary: null,
  } as unknown as WorkTask
}

function mount() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <TaskDetailSheet
        open
        onOpenChange={() => {}}
        task={task()}
        folderName="repo"
        onMerge={() => {}}
        onComplete={() => {}}
        onDeliverPr={() => {}}
        onCancel={() => {}}
        onEdit={() => {}}
        onSchedule={() => {}}
      />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  api.getFolderConversation.mockRejectedValue(new Error("no transcript"))
  api.workTaskEvents.mockResolvedValue([])
  api.workTaskChangedFiles.mockResolvedValue([
    { file: "shot.png", additions: 0, deletions: 0, binary: true },
  ])
  api.workTaskDiff.mockResolvedValue(
    "diff --git a/shot.png b/shot.png\nnew file mode 100644\nBinary files /dev/null and b/shot.png differ\n"
  )
  api.workTaskDiffAnchor.mockResolvedValue({
    worktree_path: "/repo/.worktrees/task-7",
    base: "abc1234",
    file: "shot.png",
    original_file: "shot.png",
  })
  api.gitShowFileBase64.mockResolvedValue({
    exists: false,
    ref_missing: false,
    too_large: false,
    byte_size: 0,
    data: "",
  })
  api.readFileBase64.mockResolvedValue(PNG_BASE64)
})

describe("task diff of an image", () => {
  it("lists the new image without +0 -0", async () => {
    mount()
    const row = await screen.findByRole("button", { name: /shot\.png/ })
    expect(row).not.toHaveTextContent("+0")
    expect(row).not.toHaveTextContent("-0")
    expect(row).toHaveTextContent(enMessages.Tasks.detailFileImage)
  })

  it("opens as a picture, read from the task worktree", async () => {
    mount()
    fireEvent.click(await screen.findByRole("button", { name: /shot\.png/ }))
    await waitFor(() =>
      expect(
        document.querySelector(`img[src="data:image/png;base64,${PNG_BASE64}"]`)
      ).not.toBeNull()
    )
    expect(api.workTaskDiffAnchor).toHaveBeenCalledWith(7, "shot.png")
    expect(api.readFileBase64).toHaveBeenCalledWith(
      "/repo/.worktrees/task-7/shot.png",
      expect.any(Number)
    )
    expect(api.gitShowFileBase64).toHaveBeenCalledWith(
      "/repo/.worktrees/task-7",
      "shot.png",
      "abc1234",
      expect.any(Number)
    )
    expect(screen.queryByTestId("text-diff")).toBeNull()
  })

  it("falls back to the text diff when the server cannot locate the sides", async () => {
    api.workTaskDiffAnchor.mockRejectedValue(new Error("no such route"))
    mount()
    fireEvent.click(await screen.findByRole("button", { name: /shot\.png/ }))
    expect(await screen.findByTestId("text-diff")).toHaveTextContent(
      "Binary files"
    )
  })
})
