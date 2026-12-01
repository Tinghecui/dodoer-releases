import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  createDispatcherConversation,
  getDispatcherCurrentConversation,
} from "@/lib/api"
import {
  clearMessageInputDraftV2,
  loadMessageInputDraftV2,
  saveMessageInputDraftV2,
} from "@/lib/message-input-draft"
import type { DbConversationSummary, FolderDetail } from "@/lib/types"

import {
  DISPATCHER_HANDOFF_STORAGE_KEY,
  queueDispatcherHandoff,
} from "./dispatcher-handoff"

import { DispatcherPage, DispatcherPageTitle } from "./dispatcher-page"

const spies = vi.hoisted(() => ({
  registerLiveSurfaceKeys: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  getDispatcherCurrentConversation: vi.fn(),
  createDispatcherConversation: vi.fn(),
}))
vi.mock("@/contexts/acp-connections-context", () => ({
  useAcpActions: () => ({
    registerLiveSurfaceKeys: spies.registerLiveSurfaceKeys,
  }),
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({
    routeId: "dispatcher",
    openConversations: vi.fn(),
  }),
}))
// 对话本身用的是现成的对话界面（画布卡片那一套），这里只看页面把哪个对话、
// 在哪个目录交给了它。
vi.mock("@/components/canvas/canvas-conversation-surface", () => ({
  CanvasConversationSurface: (props: {
    contextKey: string
    conversationId: number
    agentType: string
    draftTarget?: { kind: string; folderId?: number; workingDir?: string }
    sendRequest?: { id: string; text: string } | null
  }) => (
    <div
      data-testid="dispatcher-surface"
      data-conversation-id={props.conversationId}
      data-context-key={props.contextKey}
      data-agent={props.agentType}
      data-working-dir={props.draftTarget?.workingDir}
      data-send-text={props.sendRequest?.text ?? ""}
    />
  ),
}))

const mockCurrent = vi.mocked(getDispatcherCurrentConversation)
const mockCreate = vi.mocked(createDispatcherConversation)

const FOLDER = {
  id: 90,
  name: "dispatcher",
  path: "/data/dispatcher",
  kind: "dispatcher",
} as unknown as FolderDetail

function conv(
  id: number,
  title: string | null,
  created_at: string,
  updated_at: string,
  agent_type: DbConversationSummary["agent_type"] = "claude_code"
): DbConversationSummary {
  return {
    id,
    folder_id: FOLDER.id,
    title,
    title_locked: false,
    agent_type,
    status: "pending_review",
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 0,
    child_count: 0,
    created_at,
    updated_at,
    pinned_at: null,
  }
}

const CURRENT = conv(
  11,
  "Triage the backlog",
  "2026-11-28T09:00:00Z",
  "2026-11-29T11:00:00Z"
)

function renderPage() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <DispatcherPageTitle />
      <DispatcherPage />
    </NextIntlClientProvider>
  )
}

const surface = () => screen.queryByTestId("dispatcher-surface")

beforeEach(() => {
  mockCurrent.mockReset()
  mockCreate.mockReset()
  spies.registerLiveSurfaceKeys.mockReset()
  localStorage.clear()
  clearMessageInputDraftV2(DRAFT_KEY)
})

/** 调度员当前对话（11）输入框的草稿 key：对话界面按连接键存草稿。 */
const DRAFT_KEY = "canvas-draft:dispatcher-conversation-11"

/** 草稿里每一段的文字。 */
function draftParagraphs(): string[] {
  const loaded = loadMessageInputDraftV2(DRAFT_KEY)
  if (loaded?.kind !== "doc") return []
  return (loaded.doc.content ?? []).map((p) =>
    (p.content ?? []).map((n) => n.text ?? "").join("")
  )
}

describe("DispatcherPage", () => {
  it("opens the current conversation full-page, with no history or new-conversation controls", async () => {
    mockCurrent.mockResolvedValue({ folder: FOLDER, conversation: CURRENT })
    renderPage()

    expect(screen.getByText("Dispatcher")).toBeInTheDocument()
    await waitFor(() =>
      expect(surface()).toHaveAttribute("data-conversation-id", "11")
    )
    // 在调度员自己的文件夹里连
    expect(surface()).toHaveAttribute("data-working-dir", "/data/dispatcher")
    expect(mockCreate).not.toHaveBeenCalled()
    expect(
      screen.queryByRole("list", { name: "Dispatcher conversations" })
    ).toBeNull()
    expect(
      screen.queryByRole("button", { name: "New conversation" })
    ).toBeNull()
    // 开着的这个对话登记成在用的界面，空闲回收不会把它的智能体关掉。登记在
    // effect 里，画面出来时可能还没跑，所以也要等。
    await waitFor(() =>
      expect(spies.registerLiveSurfaceKeys).toHaveBeenLastCalledWith(
        "dispatcher",
        new Set([surface()!.getAttribute("data-context-key")])
      )
    )
  })

  it("creates the first conversation with the default agent when there is none yet", async () => {
    mockCurrent.mockResolvedValue({ folder: FOLDER, conversation: null })
    const fresh = conv(13, null, "2026-11-30T08:00:00Z", "2026-11-30T08:00:00Z")
    mockCreate.mockResolvedValue({ folder: FOLDER, conversation: fresh })
    renderPage()

    await waitFor(() =>
      expect(surface()).toHaveAttribute("data-conversation-id", "13")
    )
    expect(mockCreate).toHaveBeenCalledTimes(1)
    expect(mockCreate).toHaveBeenCalledWith({})
  })

  it("says why the dispatcher can't open and retries on request", async () => {
    mockCurrent.mockRejectedValueOnce(
      new Error("dispatcher folder is registered as a project")
    )
    renderPage()
    await screen.findByText("Couldn't open the dispatcher")
    expect(
      screen.getByText("dispatcher folder is registered as a project")
    ).toBeInTheDocument()
    expect(surface()).toBeNull()

    mockCurrent.mockResolvedValue({ folder: FOLDER, conversation: CURRENT })
    await userEvent.click(screen.getByRole("button", { name: "Retry" }))
    await waitFor(() =>
      expect(surface()).toHaveAttribute("data-conversation-id", "11")
    )
  })

  it("fills a handed-off sentence into the current conversation's input without sending", async () => {
    queueDispatcherHandoff("处理 alpha 的头脑风暴结果 /work/alpha/plan.md")
    mockCurrent.mockResolvedValue({ folder: FOLDER, conversation: CURRENT })
    renderPage()
    await waitFor(() =>
      expect(surface()).toHaveAttribute("data-conversation-id", "11")
    )
    expect(draftParagraphs()).toEqual([
      "处理 alpha 的头脑风暴结果 /work/alpha/plan.md",
    ])
    // 只填不发，填过一次就不再填
    expect(surface()).toHaveAttribute("data-send-text", "")
    expect(localStorage.getItem(DISPATCHER_HANDOFF_STORAGE_KEY)).toBeNull()
  })

  it("appends the handed-off sentence on a new line after an existing draft", async () => {
    saveMessageInputDraftV2(DRAFT_KEY, {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "my notes" }] },
      ],
    })
    queueDispatcherHandoff("处理 alpha 的头脑风暴结果 /work/alpha/plan.md")
    mockCurrent.mockResolvedValue({ folder: FOLDER, conversation: CURRENT })
    renderPage()
    await waitFor(() =>
      expect(surface()).toHaveAttribute("data-conversation-id", "11")
    )
    expect(draftParagraphs()).toEqual([
      "my notes",
      "处理 alpha 的头脑风暴结果 /work/alpha/plan.md",
    ])
  })

  it("leaves the draft alone when nothing was handed off", async () => {
    mockCurrent.mockResolvedValue({ folder: FOLDER, conversation: CURRENT })
    renderPage()
    await waitFor(() =>
      expect(surface()).toHaveAttribute("data-conversation-id", "11")
    )
    expect(loadMessageInputDraftV2(DRAFT_KEY)).toBeNull()
  })
})
