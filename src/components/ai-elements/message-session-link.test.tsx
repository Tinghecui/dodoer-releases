import { fireEvent, render, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

// 走真的 Streamdown：裸写的 codeg://session/<编号> 要变成能点的会话标签。
const mocks = vi.hoisted(() => ({
  openTab: vi.fn(),
  openConversations: vi.fn(),
  getFolderConversation: vi.fn(),
  conversations: [] as Array<Record<string, unknown>>,
  toastError: vi.fn(),
}))

vi.mock("next-intl", () => {
  const t = (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key
  return { useTranslations: () => t }
})
vi.mock("@/hooks/use-open-url-target", () => ({
  useOpenUrlTarget: () => () => ({ kind: "system", url: "" }),
  isPrimaryModifier: () => false,
}))
vi.mock("@/components/ai-elements/link-safety", () => ({
  useStreamdownLinkSafety: () => ({ enabled: false }),
}))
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

import { MessageResponse } from "./message"
import { ReasoningMarkdown } from "./reasoning"
import { SessionLinksInert } from "./session-reference-link"

async function sessionButton(container: HTMLElement, id: string) {
  let button: HTMLElement | null = null
  await waitFor(() => {
    button = container.querySelector<HTMLElement>(
      `button[data-session-link='${id}']`
    )
    expect(button).not.toBeNull()
  })
  return button as unknown as HTMLElement
}

describe("MessageResponse — bare session links", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.conversations = []
  })

  it("renders a bare codeg://session/<id> as a clickable session badge that opens it", async () => {
    mocks.conversations = [
      { id: 224, folder_id: 3, agent_type: "codex", title: "demo ls" },
    ]
    const { container } = render(
      <MessageResponse>
        {"派好了：会话 224 codeg://session/224。"}
      </MessageResponse>
    )
    const button = await sessionButton(container, "224")
    // 侧栏里有这个会话：标签显示它的标题，不显示裸链接。
    expect(button.textContent).toContain("demo ls")
    expect(container.textContent).not.toContain("codeg://")

    fireEvent.click(button)
    await waitFor(() =>
      expect(mocks.openTab).toHaveBeenCalledWith(
        3,
        224,
        "codex",
        true,
        "demo ls"
      )
    )
  })

  it("labels the badge 会话 N when the sidebar doesn't know the session", async () => {
    const { container } = render(
      <MessageResponse>{"`codeg://session/77`"}</MessageResponse>
    )
    const button = await sessionButton(container, "77")
    expect(button.textContent).toContain('sessionLabel:{"id":77}')
  })

  it("keeps a markdown link's own text", async () => {
    mocks.conversations = [
      { id: 5, folder_id: 1, agent_type: "codex", title: "侧栏标题" },
    ]
    const { container } = render(
      <MessageResponse>{"[自带文字](codeg://session/5)"}</MessageResponse>
    )
    const button = await sessionButton(container, "5")
    expect(button.textContent).toContain("自带文字")
  })

  it("shows the can't-open toast when the session no longer exists", async () => {
    mocks.getFolderConversation.mockRejectedValue(new Error("not found"))
    const { container } = render(
      <MessageResponse>{"codeg://session/999"}</MessageResponse>
    )
    fireEvent.click(await sessionButton(container, "999"))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("openSessionFailed")
    )
    expect(mocks.openTab).not.toHaveBeenCalled()
  })

  it("renders no button on read-only pages", async () => {
    const { container } = render(
      <SessionLinksInert>
        <MessageResponse>
          {"codeg://session/224 和 [标题](codeg://session/8)"}
        </MessageResponse>
      </SessionLinksInert>
    )
    await waitFor(() =>
      expect(
        container.querySelectorAll(
          "[data-reference-badge][data-ref-type='session']"
        )
      ).toHaveLength(2)
    )
    expect(container.querySelector("button[data-session-link]")).toBeNull()
    expect(container.querySelector("button")).toBeNull()
  })

  it("also links a bare session link inside reasoning", async () => {
    const { container } = render(
      <ReasoningMarkdown isStreaming={false}>
        {"看看 codeg://session/12"}
      </ReasoningMarkdown>
    )
    await sessionButton(container, "12")
  })
})
