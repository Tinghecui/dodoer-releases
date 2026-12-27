/**
 * 调度员派的活：后端自己加在后面的那句不混在气泡里，另起一行写明是自动加的，复制也不带它。
 * 渲染真的 `MessageListView`，只把虚拟列表换成全画出来的。
 */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { DbConversationDetail, MessageTurn } from "@/lib/types"
import {
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
  type ConversationRuntimeSession,
} from "@/stores/conversation-runtime-store"

const { stableT, copied } = vi.hoisted(() => ({
  // 译文就是它的键，带值的后面跟着值。
  stableT: (key: string, values?: Record<string, unknown>) =>
    values ? `${key}: ${Object.values(values).join()}` : key,
  copied: vi.fn(async (text: string) => text !== ""),
}))

vi.mock("next-intl", () => ({
  useTranslations: () => stableT,
  useLocale: () => "en",
}))
vi.mock("@/lib/api", () => ({
  getFolderConversation: vi.fn(() => new Promise(() => {})),
  getFolderConversationTurns: vi.fn(),
  getFolderConversationOutline: vi.fn(() => new Promise(() => {})),
  readFileBase64: vi.fn(),
  readWorkspaceFileBase64: vi.fn(),
}))
vi.mock("@/components/message/virtualized-message-thread", () => ({
  VirtualizedMessageThread: <T,>({
    items,
    renderItem,
  }: {
    items: T[]
    renderItem: (item: T, index: number) => ReactNode
  }) => (
    <div>
      {items.map((item, index) => (
        <div key={index}>{renderItem(item, index)}</div>
      ))}
    </div>
  ),
}))
vi.mock("@/components/ai-elements/message-thread", () => ({
  MessageThread: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  MessageThreadScrollButton: () => null,
}))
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
vi.mock("@/lib/browser/use-page-handoff-name", () => ({
  usePageHandoffName: () => "page",
}))
vi.mock("@/components/agent-icon", () => ({ AgentIcon: () => null }))
vi.mock("@/lib/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/utils")>()),
  copyTextToClipboard: copied,
}))

import { MessageListView } from "./message-list-view"

const CID = 41
const SESSION_ID = "ext-41"
const at = (n: number) => new Date(1_700_000_000_000 + n * 1000).toISOString()

const TURNS: MessageTurn[] = [
  "〔来自调度员〕\n修一下登录页\n\n〔系统附加〕需要用户定的，用提问工具问。",
  "〔来自调度员〕\n接着改注册页",
].map((text, i) => ({
  id: `u${i}`,
  role: "user",
  blocks: [{ type: "text", text }],
  timestamp: at(i),
}))

function detail(): DbConversationDetail {
  return {
    summary: {
      id: CID,
      folder_id: 1,
      agent_type: "claude_code",
      title: "t",
      title_locked: false,
      status: "in_progress",
      kind: "regular",
      model: null,
      git_branch: null,
      external_id: SESSION_ID,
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

function seed(): void {
  const session: ConversationRuntimeSession = {
    conversationId: CID,
    externalId: SESSION_ID,
    dbConversationId: CID,
    detail: detail(),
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
  }
  useConversationRuntimeStore.setState({
    byConversationId: new Map([[CID, session]]),
  })
}

beforeEach(resetConversationRuntimeStore)

afterEach(() => {
  cleanup()
  resetConversationRuntimeStore()
})

describe("MessageListView: the line the backend adds to dispatched work", () => {
  it("is shown apart from what the dispatcher wrote, and is not copied", async () => {
    seed()
    const { container } = render(
      <MessageListView
        conversationId={CID}
        imageRoot={null}
        agentType="claude_code"
        availableCommands={[]}
        connStatus="connected"
      />
    )
    const notes = container.querySelectorAll("[data-ask-note]")
    expect(notes).toHaveLength(1)
    expect(notes[0]).toHaveTextContent("askNote: 需要用户定的，用提问工具问。")
    expect(screen.getAllByText(/需要用户定的/)).toHaveLength(1)
    expect(screen.queryByText(/系统附加/)).not.toBeInTheDocument()
    expect(screen.getByText(/修一下登录页/)).toBeInTheDocument()
    expect(screen.getByText(/接着改注册页/)).toBeInTheDocument()

    fireEvent.click(screen.getAllByRole("button", { name: "copyMessage" })[0])
    await waitFor(() =>
      expect(copied).toHaveBeenCalledWith("〔来自调度员〕\n修一下登录页")
    )
  })
})
