import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  openTab: vi.fn(),
  openConversations: vi.fn(),
  getFolderConversation: vi.fn(),
  conversations: [] as Array<Record<string, unknown>>,
  toastError: vi.fn(),
}))

vi.mock("next-intl", () => {
  const t = (key: string) => key
  return { useTranslations: () => t }
})
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }))
vi.mock("@/stores/tab-store", () => ({
  useTabActions: () => ({ openTab: mocks.openTab }),
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useOptionalWorkbenchRoute: () => ({
    openConversations: mocks.openConversations,
  }),
}))
vi.mock("@/stores/app-workspace-store", () => {
  const state = () => ({ conversations: mocks.conversations })
  const useAppWorkspaceStore = <T,>(
    selector: (s: ReturnType<typeof state>) => T
  ) => selector(state())
  useAppWorkspaceStore.getState = state
  return { useAppWorkspaceStore }
})
vi.mock("@/lib/api", () => ({
  getFolderConversation: mocks.getFolderConversation,
}))

import type { ReferenceAttrs } from "@/components/chat/composer/types"
import {
  SessionReferenceLink,
  sessionReferenceConversationId,
} from "./session-reference-link"

function ref(id: string): ReferenceAttrs {
  return { refType: "session", id, label: "会话 " + id } as ReferenceAttrs
}

describe("sessionReferenceConversationId", () => {
  it("reads the conversation id of the current numeric format only", () => {
    expect(sessionReferenceConversationId(ref("213"))).toBe(213)
    expect(sessionReferenceConversationId(ref("claude_code_abc"))).toBeNull()
    expect(sessionReferenceConversationId(ref("0"))).toBeNull()
    const commit = { ...ref("213"), refType: "commit" } as ReferenceAttrs
    expect(sessionReferenceConversationId(commit)).toBeNull()
  })
})

describe("SessionReferenceLink", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.conversations = []
  })

  it("leaves the full-page route and opens the session's tab", async () => {
    mocks.conversations = [
      { id: 213, folder_id: 4, agent_type: "claude_code", title: "出 CSV" },
    ]
    render(<SessionReferenceLink data={ref("213")} conversationId={213} />)

    fireEvent.click(screen.getByRole("button"))

    await waitFor(() =>
      expect(mocks.openTab).toHaveBeenCalledWith(
        4,
        213,
        "claude_code",
        true,
        "出 CSV"
      )
    )
    expect(mocks.openConversations).toHaveBeenCalled()
    expect(mocks.getFolderConversation).not.toHaveBeenCalled()
  })

  it("asks the backend when the sidebar list doesn't have it", async () => {
    mocks.getFolderConversation.mockResolvedValue({
      summary: { id: 213, folder_id: 9, agent_type: "codex", title: null },
    })
    render(<SessionReferenceLink data={ref("213")} conversationId={213} />)

    fireEvent.click(screen.getByRole("button"))

    await waitFor(() =>
      expect(mocks.openTab).toHaveBeenCalledWith(
        9,
        213,
        "codex",
        true,
        undefined
      )
    )
    expect(mocks.getFolderConversation).toHaveBeenCalledWith(213, {
      tailTurns: 1,
    })
  })

  it("says so when the session can't be found", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.getFolderConversation.mockRejectedValue(new Error("not found"))
    render(<SessionReferenceLink data={ref("213")} conversationId={213} />)

    fireEvent.click(screen.getByRole("button"))

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("openSessionFailed")
    )
    expect(mocks.openTab).not.toHaveBeenCalled()
    expect(mocks.openConversations).not.toHaveBeenCalled()
  })
})
