import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  createDispatcherConversation,
  getDispatcherCurrentConversation,
  listDispatcherConversations,
} from "@/lib/api"
import type { DbConversationSummary, FolderDetail } from "@/lib/types"

import { DispatcherPage, DispatcherPageTitle } from "./dispatcher-page"

const spies = vi.hoisted(() => ({
  registerLiveSurfaceKeys: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  listDispatcherConversations: vi.fn(),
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
vi.mock("@/hooks/use-acp-agents", () => ({
  useAcpAgents: () => ({
    agents: [
      { agent_type: "claude_code", enabled: true, available: true },
      { agent_type: "codex", enabled: true, available: true },
      { agent_type: "gemini", enabled: false, available: true },
    ],
    fresh: true,
    error: null,
    refresh: vi.fn(),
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
  }) => (
    <div
      data-testid="dispatcher-surface"
      data-conversation-id={props.conversationId}
      data-context-key={props.contextKey}
      data-agent={props.agentType}
      data-working-dir={props.draftTarget?.workingDir}
    />
  ),
}))

const mockList = vi.mocked(listDispatcherConversations)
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

// 新建的在前；「当前对话」是最近聊过的那个（第 1 个是新建的，但第 2 个刚聊过）。
const NEWER = conv(
  12,
  "Plan the release",
  "2026-11-29T10:00:00Z",
  "2026-11-29T10:05:00Z"
)
const OLDER = conv(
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
const historyList = () =>
  screen.getByRole("list", { name: "Dispatcher conversations" })

beforeEach(() => {
  mockList.mockReset()
  mockCurrent.mockReset()
  mockCreate.mockReset()
  spies.registerLiveSurfaceKeys.mockReset()
})

describe("DispatcherPage", () => {
  it("opens on the current conversation, with the history listed newest first", async () => {
    mockList.mockResolvedValue({
      folder: FOLDER,
      conversations: [NEWER, OLDER],
    })
    mockCurrent.mockResolvedValue({ folder: FOLDER, conversation: OLDER })
    renderPage()

    expect(screen.getByText("Dispatcher")).toBeInTheDocument()
    await waitFor(() =>
      expect(surface()).toHaveAttribute("data-conversation-id", "11")
    )
    // 在调度员自己的文件夹里连
    expect(surface()).toHaveAttribute("data-working-dir", "/data/dispatcher")
    const rows = within(historyList()).getAllByRole("button")
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining("Plan the release"),
      expect.stringContaining("Triage the backlog"),
    ])
    expect(rows[1]).toHaveAttribute("aria-current", "true")
    expect(rows[0]).not.toHaveAttribute("aria-current")
    // 开着的这个对话登记成在用的界面，空闲回收不会把它的智能体关掉
    expect(spies.registerLiveSurfaceKeys).toHaveBeenLastCalledWith(
      "dispatcher",
      new Set([surface()!.getAttribute("data-context-key")])
    )
  })

  it("switches to an older conversation picked from the history", async () => {
    mockList.mockResolvedValue({
      folder: FOLDER,
      conversations: [NEWER, OLDER],
    })
    mockCurrent.mockResolvedValue({ folder: FOLDER, conversation: OLDER })
    renderPage()
    await waitFor(() =>
      expect(surface()).toHaveAttribute("data-conversation-id", "11")
    )

    await userEvent.click(
      within(historyList()).getByRole("button", { name: /Plan the release/ })
    )
    expect(surface()).toHaveAttribute("data-conversation-id", "12")
    expect(
      within(historyList()).getByRole("button", { name: /Plan the release/ })
    ).toHaveAttribute("aria-current", "true")
  })

  it("starts a new conversation with the default agent and shows it on top", async () => {
    mockList.mockResolvedValue({ folder: FOLDER, conversations: [OLDER] })
    mockCurrent.mockResolvedValue({ folder: FOLDER, conversation: OLDER })
    const fresh = conv(13, null, "2026-11-30T08:00:00Z", "2026-11-30T08:00:00Z")
    mockCreate.mockResolvedValue({ folder: FOLDER, conversation: fresh })
    renderPage()
    await waitFor(() =>
      expect(surface()).toHaveAttribute("data-conversation-id", "11")
    )

    await userEvent.click(
      screen.getByRole("button", { name: "New conversation" })
    )
    expect(mockCreate).toHaveBeenCalledWith({})
    await waitFor(() =>
      expect(surface()).toHaveAttribute("data-conversation-id", "13")
    )
    const rows = within(historyList()).getAllByRole("button")
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent("Untitled conversation")
    expect(rows[0]).toHaveAttribute("aria-current", "true")
  })

  it("starts a new conversation with an agent chosen from the menu", async () => {
    mockList.mockResolvedValue({ folder: FOLDER, conversations: [] })
    mockCurrent.mockResolvedValue({ folder: FOLDER, conversation: null })
    const fresh = conv(
      14,
      null,
      "2026-11-30T08:00:00Z",
      "2026-11-30T08:00:00Z",
      "codex"
    )
    mockCreate.mockResolvedValue({ folder: FOLDER, conversation: fresh })
    renderPage()
    await screen.findByText("No dispatcher conversations yet")

    await userEvent.click(
      screen.getByRole("button", { name: "Choose the agent" })
    )
    // 关掉的智能体不列
    expect(screen.queryByRole("menuitem", { name: /Gemini/ })).toBeNull()
    await userEvent.click(screen.getByRole("menuitem", { name: /Codex/ }))
    expect(mockCreate).toHaveBeenCalledWith({ agentType: "codex" })
    await waitFor(() =>
      expect(surface()).toHaveAttribute("data-conversation-id", "14")
    )
    expect(surface()).toHaveAttribute("data-agent", "codex")
  })

  it("shows an empty state without a conversation surface when there is none yet", async () => {
    mockList.mockResolvedValue({ folder: FOLDER, conversations: [] })
    mockCurrent.mockResolvedValue({ folder: FOLDER, conversation: null })
    renderPage()
    await screen.findByText("No dispatcher conversations yet")
    expect(surface()).toBeNull()
    expect(
      screen.getByRole("button", { name: "New conversation" })
    ).toBeInTheDocument()
  })

  it("says why the dispatcher can't open and retries on request", async () => {
    mockList.mockRejectedValueOnce(
      new Error("dispatcher folder is registered as a project")
    )
    mockCurrent.mockResolvedValue({ folder: FOLDER, conversation: OLDER })
    renderPage()
    await screen.findByText("Couldn't open the dispatcher")
    expect(
      screen.getByText("dispatcher folder is registered as a project")
    ).toBeInTheDocument()
    expect(surface()).toBeNull()

    mockList.mockResolvedValue({ folder: FOLDER, conversations: [OLDER] })
    await userEvent.click(screen.getByRole("button", { name: "Retry" }))
    await waitFor(() =>
      expect(surface()).toHaveAttribute("data-conversation-id", "11")
    )
  })
})
