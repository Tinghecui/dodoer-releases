import { act, render, screen, waitFor, within } from "@testing-library/react"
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
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  isConversationUnreadNow,
  useConversationSeenStore,
} from "@/stores/conversation-seen-store"

import {
  DISPATCHER_HANDOFF_STORAGE_KEY,
  queueDispatcherHandoff,
} from "./dispatcher-handoff"

import { DispatcherPage, DispatcherPageTitle } from "./dispatcher-page"

const spies = vi.hoisted(() => ({
  registerLiveSurfaceKeys: vi.fn(),
  setActiveKey: vi.fn(),
  listDispatchBoard: vi.fn(),
  openConversations: vi.fn(),
  openTab: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  getDispatcherCurrentConversation: vi.fn(),
  createDispatcherConversation: vi.fn(),
  listDispatchBoard: spies.listDispatchBoard,
}))
// 服务端说它有「派出去的活」的接口；断线重连这里用不到。
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  getTransport: () => ({
    onServerInfo: (listener: (info: { features: string[] }) => void) => {
      listener({ features: ["dispatch_board"] })
      return () => {}
    },
  }),
}))
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  onTransportReconnect: () => null,
  subscribe: async () => () => {},
}))
vi.mock("@/contexts/acp-connections-context", () => ({
  useAcpActions: () => ({
    registerLiveSurfaceKeys: spies.registerLiveSurfaceKeys,
    setActiveKey: spies.setActiveKey,
  }),
}))
vi.mock("@/contexts/tab-context", () => ({
  useTabActions: () => ({ openTab: spies.openTab }),
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({
    routeId: "dispatcher",
    openConversations: spies.openConversations,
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
  for (const spy of Object.values(spies)) spy.mockReset()
  spies.listDispatchBoard.mockResolvedValue({
    now: new Date().toISOString(),
    tag_id: null,
    sessions: [],
  })
  localStorage.clear()
  useAppWorkspaceStore.setState({ conversations: [] })
  useConversationSeenStore.setState({
    scope: null,
    baselineAt: 0,
    seen: {},
    markedUnread: {},
  })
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

describe("DispatcherPage: what it handed out", () => {
  const TAG = 7

  function handedOut(
    id: number,
    title: string,
    status: DbConversationSummary["status"]
  ): DbConversationSummary {
    const at = new Date(Date.now() - 5 * 60_000).toISOString()
    return { ...conv(id, title, at, at), folder_id: 4, status, tag_ids: [TAG] }
  }

  const board = () => screen.findByRole("region", { name: "Dispatched work" })

  function surfaceOf(conversationId: number) {
    return screen
      .queryAllByTestId("dispatcher-surface")
      .find((el) => el.dataset.conversationId === String(conversationId))
  }

  beforeEach(() => {
    // 上次打开以前就在的会话不算未读；这里要的是「做完没看」，基线放到很早。
    localStorage.setItem(
      "jenny:conversation-seen:v1:local",
      JSON.stringify({ baselineAt: 1, seen: {} })
    )
    mockCurrent.mockResolvedValue({ folder: FOLDER, conversation: CURRENT })
    spies.listDispatchBoard.mockResolvedValue({
      now: new Date().toISOString(),
      tag_id: TAG,
      sessions: [],
    })
  })

  it("shows nothing above the chat until something was handed out", async () => {
    useAppWorkspaceStore.setState({
      conversations: [
        { ...handedOut(21, "My own", "in_progress"), tag_ids: [] },
      ],
    })
    renderPage()
    await waitFor(() => expect(surfaceOf(11)).toBeTruthy())
    await act(async () => {})
    expect(screen.queryByRole("region", { name: "Dispatched work" })).toBeNull()
  })

  it("lists every session it handed out, with how many run and how many are unseen", async () => {
    useAppWorkspaceStore.setState({
      conversations: [
        handedOut(21, "Fix the login page", "pending_review"),
        handedOut(22, "Write the report", "in_progress"),
        { ...handedOut(23, "Not from here", "in_progress"), tag_ids: [3] },
      ],
    })
    renderPage()

    const region = await board()
    expect(within(region).getByText("Fix the login page")).toBeInTheDocument()
    expect(within(region).getByText("Write the report")).toBeInTheDocument()
    expect(within(region).queryByText("Not from here")).toBeNull()
    expect(within(region).getByText("1 running")).toBeInTheDocument()
    expect(within(region).getByText("1 not viewed")).toBeInTheDocument()
    // 调度员自己的对话照旧在下面。
    expect(surfaceOf(11)).toBeTruthy()
  })

  it("opens a row's session in a side panel, both sessions kept as on-screen", async () => {
    useAppWorkspaceStore.setState({
      conversations: [handedOut(22, "Write the report", "in_progress")],
    })
    renderPage()
    const region = await board()
    await userEvent.click(within(region).getByText("Write the report"))

    await waitFor(() => expect(surfaceOf(22)).toBeTruthy())
    const drawerKey = surfaceOf(22)!.dataset.contextKey
    await waitFor(() =>
      expect(spies.registerLiveSurfaceKeys).toHaveBeenLastCalledWith(
        "dispatcher",
        new Set(["dispatcher-conversation-11", drawerKey])
      )
    )
  })

  it("shares “accepted” with the sidebar", async () => {
    const done = handedOut(21, "Fix the login page", "pending_review")
    useAppWorkspaceStore.setState({ conversations: [done] })
    renderPage()
    const region = await board()
    expect(isConversationUnreadNow(done)).toBe(true)

    await userEvent.click(
      within(region).getByRole("button", { name: /^Accept/ })
    )
    expect(isConversationUnreadNow(done)).toBe(false)
    await waitFor(() =>
      expect(within(region).queryByText("1 not viewed")).toBeNull()
    )
  })
})
