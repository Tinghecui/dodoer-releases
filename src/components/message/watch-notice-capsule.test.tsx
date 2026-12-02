import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  openTab: vi.fn(),
  openConversations: vi.fn(),
  conversations: [] as Array<Record<string, unknown>>,
}))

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
vi.mock("@/lib/api", () => ({ getFolderConversation: vi.fn() }))

import enMessages from "@/i18n/messages/en.json"
import { WatchNoticeCapsule } from "./watch-notice-capsule"

const copy = enMessages.Folder.chat.messageList

describe("WatchNoticeCapsule", () => {
  it("shows a folded capsule with the first line, the full text on click", () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <WatchNoticeCapsule
          parts={[
            {
              type: "text",
              text: "会话 12 已 20 分钟没有动静。\n请看一下是否卡住。",
            },
          ]}
        />
      </NextIntlClientProvider>
    )

    const capsule = screen.getByRole("button")
    expect(capsule).toHaveTextContent(copy.watchNotice)
    expect(capsule).toHaveTextContent("会话 12 已 20 分钟没有动静。")
    expect(capsule).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByText(/请看一下是否卡住/)).not.toBeInTheDocument()

    fireEvent.click(capsule)
    expect(capsule).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByText(/请看一下是否卡住/)).toBeInTheDocument()
    expect(screen.getAllByText(copy.watchNoticeHint).length).toBeGreaterThan(0)
  })

  it("turns bare session links in the expanded notice into clickable session badges", async () => {
    mocks.conversations = [
      { id: 10, folder_id: 3, agent_type: "codex", title: "demo ls" },
    ]
    const { container } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <WatchNoticeCapsule
          parts={[
            {
              type: "text",
              text: "会话 10「demo ls」 codeg://session/10 已 20 分钟没有动静。\n会话 11 codeg://session/11。",
            },
          ]}
        />
      </NextIntlClientProvider>
    )

    fireEvent.click(screen.getByRole("button"))
    const known = container.querySelector<HTMLElement>(
      "button[data-session-link='10']"
    )
    expect(known).not.toBeNull()
    expect(known).toHaveTextContent("demo ls")
    const unknown = container.querySelector<HTMLElement>(
      "button[data-session-link='11']"
    )
    expect(unknown).not.toBeNull()
    expect(unknown).toHaveTextContent(copy.sessionLabel.replace("{id}", "11"))
    // 展开的正文里不再留裸链接，前后文字照旧。
    const body = container.querySelector("[data-watch-notice] > div")
    expect(body?.textContent).not.toContain("codeg://")
    expect(body?.textContent).toContain("已 20 分钟没有动静。")

    fireEvent.click(known as HTMLElement)
    await waitFor(() =>
      expect(mocks.openTab).toHaveBeenCalledWith(
        3,
        10,
        "codex",
        true,
        "demo ls"
      )
    )
    expect(mocks.openConversations).toHaveBeenCalled()
  })
})
