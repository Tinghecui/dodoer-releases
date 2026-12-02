/**
 * #2161 第 3 行：离线阅读时会话区的说明。
 * - 显示的是本机存的那份：上面一行「离线，显示的是 X 时间存的内容」，内容照常画；
 * - 离线、本机没存过：说「离线，这个会话还没存到本机」，不是「加载失败」；
 * - 在线时的失败照旧是原来的错误页。
 *
 * 渲染真的 `MessageListView`，虚拟列表换成桩（同 message-list-view-live-runs）。
 */
import { cleanup, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import zhMessages from "@/i18n/messages/zh-CN.json"
import type { DbConversationDetail, MessageTurn } from "@/lib/types"
import {
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
  type ConversationRuntimeSession,
} from "@/stores/conversation-runtime-store"
import type { ThreadRenderItem } from "./message-list-view"

const { rendered } = vi.hoisted(() => ({
  rendered: {
    rows: [] as { key: string; item: ThreadRenderItem }[],
  },
}))

vi.mock("@/lib/api", () => ({
  getFolderConversation: vi.fn(() => new Promise(() => {})),
  getFolderConversationTurns: vi.fn(),
  getFolderConversationOutline: vi.fn(() => new Promise(() => {})),
  readFileBase64: vi.fn(),
  readWorkspaceFileBase64: vi.fn(),
}))
vi.mock("@/components/message/virtualized-message-thread", () => ({
  VirtualizedMessageThread: ({
    items,
    getItemKey,
  }: {
    items: ThreadRenderItem[]
    getItemKey: (item: ThreadRenderItem, index: number) => string
  }) => {
    rendered.rows = items.map((item, index) => ({
      key: getItemKey(item, index),
      item,
    }))
    return null
  },
}))
vi.mock("@/components/ai-elements/message-thread", () => ({
  MessageThread: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  MessageThreadScrollButton: () => null,
}))
// jenny fork: the transcript is wrapped in `ConversationMessageThread`, which
// owns the stick-to-bottom instance.
vi.mock("@/components/message/conversation-message-thread", () => ({
  ConversationMessageThread: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
}))
vi.mock("use-stick-to-bottom", () => ({
  useStickToBottomContext: () => ({ scrollToBottom: () => {} }),
}))
vi.mock("@/components/chat/agent-plan-overlay", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/components/chat/agent-plan-overlay")
  >()),
  AgentPlanOverlay: () => null,
}))
vi.mock("@/components/chat/sub-agent-overlay", () => ({
  SubAgentOverlay: () => null,
}))
vi.mock("@/components/message/session-viewer-host", () => ({
  SessionViewerHost: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
vi.mock("@/components/message/selection-action-bubble", () => ({
  SelectionActionBubble: () => null,
}))
vi.mock("@/components/message/use-transcript-known-invocations", () => ({
  useTranscriptKnownInvocations: () => null,
}))
vi.mock("@/hooks/use-model-labels", () => ({
  useModelLabels: () => (id: string | null | undefined) => id ?? null,
}))
vi.mock("@/hooks/use-appearance", () => ({
  useChatAnimationsEnabled: () => false,
}))
vi.mock("@/contexts/workspace-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/workspace-context")>()),
  useWorkspaceActions: () => ({ openFilePreview: vi.fn() }),
}))
const offline = vi.hoisted(() => ({ value: false }))
vi.mock("@/hooks/use-web-offline", () => ({
  useWebOffline: () => offline.value,
}))
vi.mock("@/lib/browser/use-page-handoff-name", () => ({
  usePageHandoffName: () => "page",
}))

import { MessageListView, type LiveRunsSource } from "./message-list-view"

const CID = 41
const at = (n: number) => new Date(1_700_000_000_000 + n * 1000).toISOString()

const TURNS: MessageTurn[] = [
  {
    id: "u1",
    role: "user",
    blocks: [{ type: "text", text: "Read me on the plane" }],
    timestamp: at(1),
  },
]

function detail(): DbConversationDetail {
  return {
    summary: {
      id: CID,
      folder_id: 1,
      agent_type: "claude_code",
      title: "t",
      title_locked: false,
      status: "completed",
      kind: "regular",
      model: null,
      git_branch: null,
      external_id: "ext-41",
      message_count: TURNS.length,
      child_count: 0,
      created_at: at(0),
      updated_at: at(1),
      pinned_at: null,
    },
    turns: TURNS,
    session_stats: null,
  }
}

function seed(patch: Partial<ConversationRuntimeSession>): void {
  const session: ConversationRuntimeSession = {
    conversationId: CID,
    externalId: "ext-41",
    dbConversationId: CID,
    detail: null,
    detailLoading: false,
    detailError: null,
    acpLoadError: null,
    localTurns: [],
    backgroundTurns: [],
    pendingBackgroundSettlements: [],
    pendingCancelledTurnReports: null,
    optimisticTurns: [],
    liveMessage: null,
    syncState: "idle",
    activeTurnToken: null,
    lastTurnOwned: false,
    liveOwnsActiveTurn: false,
    delegationKickoffText: null,
    sessionStats: null,
    historyAssistantBaseline: null,
    batchBoundaryIndex: null,
    batchBoundaryPrefixHash: null,
    loadingOlderTurns: false,
    olderTurnsPrependEpoch: 0,
    pendingOutOfTurnContent: false,
    pendingCleanup: false,
    ...patch,
  }
  useConversationRuntimeStore.setState({
    byConversationId: new Map([[CID, session]]),
  })
}

const NO_RUNS: LiveRunsSource = {
  connectionId: "conn-1",
  asyncTasks: [],
  backgroundTasks: [],
  delegatedChildren: [],
}

function view(
  props: { detailError?: string | null; locale?: "en" | "zh-CN" } = {}
) {
  const locale = props.locale ?? "en"
  return (
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? enMessages : zhMessages}
    >
      <MessageListView
        conversationId={CID}
        imageRoot={null}
        agentType="claude_code"
        availableCommands={[]}
        connStatus="connected"
        liveRuns={NO_RUNS}
        detailError={props.detailError ?? null}
        onReload={() => {}}
      />
    </NextIntlClientProvider>
  )
}

const m = enMessages.Folder.chat.messageList

beforeEach(() => {
  resetConversationRuntimeStore()
  rendered.rows = []
  offline.value = false
})

afterEach(() => {
  cleanup()
  resetConversationRuntimeStore()
})

describe("MessageListView offline reading (#2161)", () => {
  it("marks content read from this device with the time it was saved", () => {
    offline.value = true
    const savedAt = new Date(2026, 11, 1, 9, 30).getTime()
    seed({
      detail: detail(),
      detailCachedAt: savedAt,
      detailError: "Can't reach the server",
    })
    render(view({ detailError: "Can't reach the server", locale: "zh-CN" }))
    const notice = document.querySelector("[data-offline-snapshot]")
    expect(notice?.textContent).toContain("离线，显示的是")
    expect(notice?.textContent).toContain("存的内容")
    expect(notice?.textContent).toMatch(/09:30/)
    // 内容照常画出来，没有换成错误页。
    expect(rendered.rows.length).toBeGreaterThan(0)
    expect(screen.queryByText(m.errorTitle)).toBeNull()
  })

  it("shows no offline line for the server's own content", () => {
    seed({ detail: detail() })
    render(view())
    expect(document.querySelector("[data-offline-snapshot]")).toBeNull()
  })

  it("says the conversation is not saved here yet when offline", () => {
    offline.value = true
    seed({ detailError: "Can't reach the server" })
    render(view({ detailError: "Can't reach the server" }))
    expect(screen.getByText(m.offlineNotCachedTitle)).not.toBeNull()
    expect(screen.getByText(m.offlineNotCachedHint)).not.toBeNull()
    expect(screen.queryByText(m.errorTitle)).toBeNull()
  })

  it("keeps the usual error page when online", () => {
    seed({ detailError: "Could not read the transcript" })
    render(view({ detailError: "Could not read the transcript" }))
    expect(screen.getByText(m.errorTitle)).not.toBeNull()
    expect(screen.getByText("Could not read the transcript")).not.toBeNull()
    expect(screen.queryByText(m.offlineNotCachedTitle)).toBeNull()
  })
})
