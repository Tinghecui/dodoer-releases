/**
 * A draft card's agent picker stays usable while the card connects, and
 * `connect()` tears the previous agent's connection down only once the new
 * pick gets past its preflight. Until then — and for good when the pick can't
 * connect at all (not installed) — the connection under the card's key still
 * belongs to the agent the user just left, often already `connected`.
 *
 * These pin what the card shows and does in that state: the composer must not
 * offer the old agent's session as the picked one's (its status, its mode and
 * config chips, its commands), a send must not reach it, and a mode change must
 * not file the old agent's mode list under the new agent's saved preference.
 * The heavy children (shell, transcript, picker) are stubbed; the card's own
 * wiring is real.
 */
import { act, cleanup, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  AcpAgentInfo,
  DbConversationSummary,
  PromptDraft,
} from "@/lib/types"

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => "en",
}))

const shell = vi.hoisted(() => ({
  props: null as Record<string, unknown> | null,
}))
vi.mock("@/components/chat/conversation-shell", () => ({
  ConversationShell: (props: Record<string, unknown>) => {
    shell.props = props
    return <>{props.children as React.ReactNode}</>
  },
}))

const picker = vi.hoisted(() => ({
  props: null as Record<string, unknown> | null,
}))
vi.mock("@/components/chat/agent-selector", () => ({
  AgentSelector: (props: Record<string, unknown>) => {
    picker.props = props
    return null
  },
}))

vi.mock("@/components/message/message-list-view", () => ({
  MessageListView: () => null,
}))

const cachedSelectors = vi.hoisted(
  () =>
    new Map<
      string,
      { modes: unknown; configOptions: unknown; availableCommands?: unknown }
    >()
)
vi.mock("@/contexts/acp-connections-context", () => {
  // One identity for the card's whole life, like the real provider's actions:
  // the live-message sink effect depends on it.
  const actions = {
    registerLiveMessageSink: () => () => {},
    answerQuestion: vi.fn(),
    answerPlanApproval: vi.fn(),
    dismissSessionFailures: vi.fn(),
  }
  return {
    useAcpActions: () => actions,
    getCachedSelectors: (agentType: string) =>
      cachedSelectors.get(agentType) ?? null,
  }
})

const lifecycle = vi.hoisted(() => ({
  conn: {} as Record<string, unknown>,
  handleSend: vi.fn(),
  handleSetConfigOption: vi.fn(),
  handleFocus: vi.fn(),
  retargetConnection: vi.fn(),
  forceReconnect: vi.fn(async () => {}),
  autoConnectError: null as string | null,
}))
vi.mock("@/hooks/use-connection-lifecycle", () => ({
  useConnectionLifecycle: () => ({
    conn: lifecycle.conn,
    modeLoading: false,
    configOptionsLoading: false,
    selectorsLoading: false,
    autoConnectError: lifecycle.autoConnectError,
    handleFocus: lifecycle.handleFocus,
    retargetConnection: lifecycle.retargetConnection,
    forceReconnect: lifecycle.forceReconnect,
    handleSend: lifecycle.handleSend,
    handleSetConfigOption: lifecycle.handleSetConfigOption,
    handleCancel: vi.fn(),
    handleRespondPermission: vi.fn(),
  }),
}))

vi.mock("@/hooks/use-conversation-detail", () => ({
  useConversationDetail: () => ({
    detail: null,
    loading: false,
    error: null,
    acpLoadError: null,
  }),
}))

const registry = vi.hoisted(() => ({ agents: [] as AcpAgentInfo[] }))
vi.mock("@/hooks/use-acp-agents", () => ({
  useAcpAgents: () => ({
    agents: registry.agents,
    fresh: true,
    refresh: vi.fn(),
  }),
}))

const api = vi.hoisted(() => ({
  acpStopAsyncTask: vi.fn(),
  createChatConversation: vi.fn(),
  createConversation: vi.fn(),
  createChatDir: vi.fn(),
  // #2745：已保存会话的排队区在服务端。默认服务端队列是空的，交过去的请求
  // 一直不回（排着的消息就一直留在这张卡片的排队区里显示）。
  listMessageQueue: vi.fn(async () => []),
  enqueueMessageQueueItem: vi.fn<
    (params: { id: string; conversationId: number }) => Promise<unknown>
  >(() => new Promise(() => {})),
  deleteMessageQueueItem: vi.fn(async () => true),
  reorderMessageQueue: vi.fn(async () => []),
  retryMessageQueueItem: vi.fn(async () => true),
}))
vi.mock("@/lib/api", () => api)
vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(async () => () => {}),
  onTransportReconnect: vi.fn(() => () => {}),
}))

vi.mock("@/lib/notify", () => ({ notify: vi.fn() }))

vi.mock("@/hooks/use-feedback-enabled", () => ({
  useFeedbackEnabled: () => true,
}))

// The steering channel as the session reports it; `steer` is what the
// composer's steer button and a queued row's steer reach.
const feedback = vi.hoisted(() => ({
  steerAvailable: false,
  channel: "native" as "native" | "pull",
  steer: vi.fn(),
}))
vi.mock("@/hooks/use-session-feedback", () => ({
  useSessionFeedback: () => ({
    notes: [],
    featureEnabled: true,
    canSubmit: false,
    channel: feedback.channel,
    steerAvailable: feedback.steerAvailable,
    showList: false,
    notesExpired: false,
    resendNote: vi.fn(),
    dismissNote: vi.fn(),
    submitting: false,
    dialogOpen: false,
    openDialog: vi.fn(),
    closeDialog: vi.fn(),
    submit: vi.fn(),
    steer: feedback.steer,
  }),
}))

const prefs = vi.hoisted(() => ({
  getSavedModeId: vi.fn((): string | null => null),
  saveModePreference: vi.fn(),
}))
vi.mock("@/lib/selector-prefs-storage", () => prefs)

import { CanvasConversationSurface } from "@/components/canvas/canvas-conversation-surface"
import {
  messageQueueStorageKey,
  type QueuedMessage,
} from "@/hooks/use-message-queue"
import {
  readStoredQueue,
  registerLiveQueue,
} from "@/lib/cowork/message-queue-storage"
import { notify } from "@/lib/notify"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  getRuntimeSession,
  getTimelineTurns,
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"

const CLAUDE_MODES = {
  current_mode_id: "default",
  available_modes: [
    { id: "default", name: "Default" },
    { id: "plan", name: "Plan" },
  ],
}
const CLAUDE_CONFIG = [
  {
    id: "model",
    name: "Model",
    type: "select",
    current_value: "sonnet",
    options: [{ value: "sonnet", name: "Sonnet" }],
  },
]
const CODEX_MODES = {
  current_mode_id: "auto",
  available_modes: [{ id: "auto", name: "Auto" }],
}
const CODEX_CONFIG = [
  {
    id: "model",
    name: "Model",
    type: "select",
    current_value: "gpt-5.5",
    options: [
      { value: "gpt-5.5", name: "GPT-5.5" },
      { value: "gpt-5.4", name: "GPT-5.4" },
    ],
  },
]

function agent(
  agentType: string,
  installedVersion: string | null
): AcpAgentInfo {
  return {
    agent_type: agentType,
    enabled: true,
    available: true,
    installed_version: installedVersion,
    is_acp_adapter: false,
  } as unknown as AcpAgentInfo
}

function connection(agentType: string, status: string) {
  return {
    connectionId: `${agentType}-conn`,
    agentType,
    status,
    sessionId: `${agentType}-session`,
    modes: agentType === "claude_code" ? CLAUDE_MODES : null,
    configOptions: agentType === "claude_code" ? CLAUDE_CONFIG : null,
    availableCommands:
      agentType === "claude_code" ? [{ name: "review", description: "" }] : [],
  }
}

function renderDraftCard() {
  return render(
    <CanvasConversationSurface
      contextKey="canvas-draft-1"
      conversationId={null}
      agentType="codex"
      onAgentTypeChange={vi.fn()}
      draftTarget={{ kind: "folder", folderId: 7, workingDir: "/tmp/proj" }}
      isActive
    />
  )
}

const draft: PromptDraft = {
  blocks: [{ type: "text", text: "hello" }],
  displayText: "hello",
}

describe("a draft card whose connection still belongs to the previous agent", () => {
  beforeEach(() => {
    shell.props = null
    picker.props = null
    cachedSelectors.clear()
    registry.agents = [agent("claude_code", "1.0.0"), agent("codex", "2.0.0")]
    lifecycle.handleSend.mockReset()
    api.createConversation.mockReset()
    api.createChatConversation.mockReset()
    prefs.saveModePreference.mockReset()
  })
  afterEach(() => cleanup())

  it("keeps the picker usable while the draft is still connecting", () => {
    lifecycle.conn = connection("codex", "connecting")
    renderDraftCard()
    expect(picker.props).not.toBeNull()
    expect(picker.props?.disabled).toBeFalsy()
  })

  it("shows the picked agent's own session once it is the one connected", () => {
    lifecycle.conn = { ...connection("codex", "connected"), modes: CODEX_MODES }
    renderDraftCard()
    expect(shell.props?.status).toBe("connected")
    expect(shell.props?.modes).toEqual(CODEX_MODES.available_modes)
  })

  it("presents the switch as still connecting, with no chips until the picked agent reports", () => {
    // Codex is installed, so its connect is on its way and will replace this.
    // Cowork fork: what the cache remembers for Codex is another
    // conversation's values, so it never stands in for this session's.
    cachedSelectors.set("codex", {
      modes: CODEX_MODES,
      configOptions: CODEX_CONFIG,
    })
    lifecycle.conn = connection("claude_code", "connected")
    renderDraftCard()

    expect(shell.props?.status).toBe("connecting")
    // Not Claude's either: the connection still belongs to it.
    expect(shell.props?.modes).toEqual([])
    expect(shell.props?.configOptions).toEqual([])
    expect(shell.props?.onConfigOptionChange).toBe(
      lifecycle.handleSetConfigOption
    )
    expect(shell.props?.selectedModeId).toBeNull()
    expect(shell.props?.availableCommands).toEqual([])
  })

  it("reads as disconnected when the picked agent is not installed", () => {
    // The preflight refused Codex before tearing Claude's connection down, so
    // that connection stays here, live, for as long as Codex is selected.
    registry.agents = [agent("claude_code", "1.0.0"), agent("codex", null)]
    lifecycle.conn = connection("claude_code", "connected")
    renderDraftCard()
    expect(shell.props?.status).toBe("disconnected")
  })

  it("does not send to the previous agent or file a conversation for it", async () => {
    registry.agents = [agent("claude_code", "1.0.0"), agent("codex", null)]
    lifecycle.conn = connection("claude_code", "connected")
    renderDraftCard()

    const onSend = shell.props?.onSend as (draft: PromptDraft) => void
    await act(async () => {
      onSend(draft)
    })

    expect(api.createConversation).not.toHaveBeenCalled()
    expect(api.createChatConversation).not.toHaveBeenCalled()
    expect(lifecycle.handleSend).not.toHaveBeenCalled()
  })

  it("does not save the previous agent's modes as the picked agent's preference", () => {
    lifecycle.conn = connection("claude_code", "connected")
    renderDraftCard()

    const onModeChange = shell.props?.onModeChange as (id: string) => void
    act(() => onModeChange("plan"))

    expect(prefs.saveModePreference).not.toHaveBeenCalled()
  })

  it("still sends once the connection is the picked agent's", async () => {
    api.createConversation.mockResolvedValue(42)
    lifecycle.conn = connection("codex", "connected")
    renderDraftCard()

    const onSend = shell.props?.onSend as (draft: PromptDraft) => void
    await act(async () => {
      onSend(draft)
    })

    expect(api.createConversation).toHaveBeenCalledWith(7, "codex", "hello")
    expect(lifecycle.handleSend).toHaveBeenCalledTimes(1)
  })
})

// A send can meet a turn the card hadn't heard of yet — one started from
// another surface, or its `prompting` still on the way — and the backend turns
// it away. The composer had already cleared itself for it, so the message used
// to be simply gone (#991). A bound card now keeps it in its queue, like a
// workspace tab; a draft card, which has no queue yet, hands it back to the
// composer and says why.
describe("a send the running turn turns away", () => {
  beforeEach(() => {
    shell.props = null
    registry.agents = [agent("codex", "2.0.0")]
    lifecycle.conn = connection("codex", "connected")
    lifecycle.handleSend.mockReset()
    api.createConversation.mockReset()
    vi.mocked(notify).mockReset()
    resetConversationRuntimeStore()
    window.localStorage.clear()
  })
  afterEach(() => cleanup())

  type SendOpts = {
    onTurnInProgress?: () => void
    onSendFailed?: (error: unknown) => void
  }

  /** The backend's verdict on the send, as the lifecycle hook reports it. */
  function sendEndsIn(outcome: "turn-in-progress" | "error") {
    lifecycle.handleSend.mockImplementation(
      (_draft: PromptDraft, _modeId: unknown, opts: SendOpts) => {
        if (outcome === "turn-in-progress") opts.onTurnInProgress?.()
        else opts.onSendFailed?.(new Error("payload too large"))
      }
    )
  }

  function renderPinnedCard(draftTarget?: {
    kind: "folder"
    folderId: number
    workingDir: string
  }) {
    return render(
      <CanvasConversationSurface
        contextKey="canvas-node-1"
        conversationId={5}
        agentType="codex"
        draftTarget={draftTarget}
        isActive
      />
    )
  }

  async function send(message: PromptDraft) {
    const onSend = shell.props?.onSend as (draft: PromptDraft) => void
    await act(async () => {
      onSend(message)
    })
  }

  function queued() {
    return (shell.props?.queue ?? []) as QueuedMessage[]
  }

  it("keeps a bounced message in the queue, out of the transcript", async () => {
    sendEndsIn("turn-in-progress")
    renderPinnedCard()
    const message: PromptDraft = {
      blocks: [{ type: "text", text: "12" }],
      displayText: "12",
    }

    await send(message)

    // Out of the transcript, since it was never delivered, without leaving the
    // session pinned to a persist that will never come...
    expect(getTimelineTurns(5)).toHaveLength(0)
    expect(
      useConversationRuntimeStore.getState().byConversationId.get(5)?.syncState
    ).toBe("idle")
    // ...and waiting in the queue to go out after the running turn, not
    // handed back to the composer.
    expect(queued()).toHaveLength(1)
    expect(queued()[0]).toMatchObject({ draft: message })
    expect(queued()[0].failed).toBeFalsy()
    expect(shell.props?.injectContent).toBeNull()
  })

  it("queues a second message behind a bounced one instead of sending it", async () => {
    sendEndsIn("turn-in-progress")
    renderPinnedCard()
    const first: PromptDraft = {
      blocks: [{ type: "text", text: "first" }],
      displayText: "first",
    }
    const second: PromptDraft = {
      blocks: [{ type: "text", text: "second" }],
      displayText: "second",
    }

    await send(first)
    await send(second)

    // FIFO: the second never overtakes the first.
    expect(lifecycle.handleSend).toHaveBeenCalledTimes(1)
    expect(queued().map((item) => item.draft)).toEqual([first, second])
  })

  it("hands back a draft card's first message the same way", async () => {
    sendEndsIn("turn-in-progress")
    api.createConversation.mockResolvedValue(42)
    renderDraftCard()

    await send(draft)

    expect(lifecycle.handleSend).toHaveBeenCalledTimes(1)
    expect(shell.props?.injectContent).toEqual({ handBack: draft.blocks })
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "info", title: "heldWhileResponding" })
    )
  })

  // #1818: the dispatcher page shows its conversations in this surface, but
  // their folder is left out of every workspace list, so there is no summary
  // to read the folder from; the page passes it as the draft target.
  it("sends an existing conversation with the draft target's folder when no list carries it", async () => {
    renderPinnedCard({ kind: "folder", folderId: 6, workingDir: "/d" })

    await send(draft)

    expect(lifecycle.handleSend).toHaveBeenCalledTimes(1)
    expect(lifecycle.handleSend.mock.calls[0][2]).toMatchObject({
      folderId: 6,
      conversationId: 5,
    })
  })

  // #1818：别的失败（后端拒收、413、断线）原来只撤掉消息，输入框发送时已经
  // 清空了，用户打的话就没了。失败提示由发送那一层弹过了，这里不再弹；
  // 消息留在排队区队首，标成失败，带重试和删除。
  it("keeps any other failed send at the head of the queue as failed, without a second notice", async () => {
    sendEndsIn("error")
    renderPinnedCard()

    await send(draft)

    expect(getTimelineTurns(5)).toHaveLength(0)
    expect(queued()).toHaveLength(1)
    expect(queued()[0]).toMatchObject({ draft, failed: true })
    expect(shell.props?.injectContent).toBeNull()
    expect(notify).not.toHaveBeenCalled()
  })
})

// Queue and steering on a bound card, the same as in a workspace tab: the
// canvas and the dispatcher page show ordinary sessions.
describe("a bound card's queue and steering", () => {
  beforeEach(() => {
    shell.props = null
    registry.agents = [agent("codex", "2.0.0")]
    lifecycle.handleSend.mockReset()
    feedback.steerAvailable = false
    feedback.channel = "native"
    feedback.steer.mockReset()
    resetConversationRuntimeStore()
    window.localStorage.clear()
  })
  afterEach(() => cleanup())

  // A fresh element per render: `rerender` with the same one would bail out
  // and never read the new connection.
  const card = () => (
    <CanvasConversationSurface
      contextKey="canvas-node-7"
      conversationId={7}
      agentType="codex"
      isActive
    />
  )

  type Enqueue = (draft: PromptDraft, modeId: string | null) => void
  type QueueSteer = (id: string) => Promise<void>

  function queued() {
    return (shell.props?.queue ?? []) as QueuedMessage[]
  }

  async function enqueue(message: PromptDraft) {
    const onEnqueue = shell.props?.onEnqueue as Enqueue
    await act(async () => {
      onEnqueue(message, null)
    })
  }

  /** Let the flush's zero-delay timer run. */
  async function flush() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  it("queues a message written while the agent answers instead of sending it", async () => {
    lifecycle.conn = connection("codex", "prompting")
    render(card())

    // The composer enqueues through this while prompting.
    expect(shell.props?.onEnqueue).toEqual(expect.any(Function))
    await enqueue(draft)
    await flush()

    expect(lifecycle.handleSend).not.toHaveBeenCalled()
    expect(queued()).toHaveLength(1)
    expect(queued()[0]).toMatchObject({ draft })
  })

  it("queues a send while the connection is not ready yet", async () => {
    lifecycle.conn = connection("codex", "connecting")
    render(card())

    const onSend = shell.props?.onSend as (draft: PromptDraft) => void
    await act(async () => {
      onSend(draft)
    })

    expect(lifecycle.handleSend).not.toHaveBeenCalled()
    expect(queued()).toHaveLength(1)
  })

  // #2745：已保存会话的排队区由服务端发：这一轮结束时卡片自己一条都不发，
  // 排着的按顺序交给服务端（带卡片的会话号），由服务端在这一轮结束时发。
  it("hands queued messages to the server in order and sends none itself when the turn ends", async () => {
    const second: PromptDraft = {
      blocks: [{ type: "text", text: "second" }],
      displayText: "second",
    }
    api.enqueueMessageQueueItem.mockReset()
    api.enqueueMessageQueueItem.mockImplementation(
      async (params: { id: string; conversationId: number }) => ({
        id: params.id,
        conversationId: params.conversationId,
        blocks: [],
        modeId: null,
        status: "queued",
        failureKind: null,
        failureMessage: null,
        createdAt: "",
        updatedAt: "",
      })
    )
    try {
      lifecycle.conn = connection("codex", "prompting")
      const { rerender } = render(card())
      await enqueue(draft)
      await enqueue(second)
      await flush()

      lifecycle.conn = connection("codex", "connected")
      rerender(card())
      await flush()

      expect(lifecycle.handleSend).not.toHaveBeenCalled()
      const calls = api.enqueueMessageQueueItem.mock.calls as unknown as Array<
        [{ conversationId: number; blocks: unknown; placement: string }]
      >
      expect(calls.map((call) => call[0].blocks)).toEqual([
        draft.blocks,
        second.blocks,
      ])
      expect(calls[0][0]).toMatchObject({
        conversationId: 7,
        placement: "tail",
      })
      expect(queued().every((item) => item.onServer)).toBe(true)
    } finally {
      api.enqueueMessageQueueItem.mockReset()
      api.enqueueMessageQueueItem.mockImplementation(
        () => new Promise(() => {})
      )
    }
  })

  // #2067 第 3 行：头脑风暴的「开始讨论」把记下的原文交给对话界面，走和输入框
  // 同一条发送路：连上了就发，没连上先进排队区、连上再发。同一个请求只发一次。
  const brainstormCard = (sendRequest: { id: string; text: string } | null) => (
    <CanvasConversationSurface
      contextKey="canvas-node-7"
      conversationId={7}
      agentType="codex"
      sendRequest={sendRequest}
      isActive
    />
  )

  it("sends a handed-in message once when connected", async () => {
    lifecycle.conn = connection("codex", "connected")
    const { rerender } = render(brainstormCard({ id: "a", text: "my idea" }))
    await flush()
    expect(lifecycle.handleSend).toHaveBeenCalledTimes(1)
    expect(lifecycle.handleSend.mock.calls[0][0]).toEqual({
      blocks: [{ type: "text", text: "my idea" }],
      displayText: "my idea",
    })
    expect(lifecycle.handleSend.mock.calls[0][2]).toMatchObject({
      conversationId: 7,
    })
    // 再渲染一次（同一个请求）不会再发。
    rerender(brainstormCard({ id: "a", text: "my idea" }))
    await flush()
    expect(lifecycle.handleSend).toHaveBeenCalledTimes(1)
    // 切走再切回来（对话界面重新挂）也不会再发。
    cleanup()
    render(brainstormCard({ id: "a", text: "my idea" }))
    await flush()
    expect(lifecycle.handleSend).toHaveBeenCalledTimes(1)
  })

  it("queues a handed-in message while the connection is not ready", async () => {
    lifecycle.conn = connection("codex", "connecting")
    render(brainstormCard({ id: "b", text: "later idea" }))
    await flush()
    expect(lifecycle.handleSend).not.toHaveBeenCalled()
    expect(queued().map((item) => item.draft)).toEqual([
      {
        blocks: [{ type: "text", text: "later idea" }],
        displayText: "later idea",
      },
    ])
  })

  it("sends nothing without a request", async () => {
    lifecycle.conn = connection("codex", "connected")
    render(brainstormCard(null))
    await flush()
    expect(lifecycle.handleSend).not.toHaveBeenCalled()
    expect(queued()).toHaveLength(0)
  })

  it("offers no queue on a draft card", () => {
    lifecycle.conn = connection("codex", "prompting")
    renderDraftCard()

    expect(shell.props?.onEnqueue).toBeUndefined()
    expect(shell.props?.queue).toBeUndefined()
  })

  it("wires the composer's steer and a queued row's steer when the session can steer", async () => {
    feedback.steerAvailable = true
    feedback.steer.mockResolvedValue({ id: "note-1", status: "delivered" })
    lifecycle.conn = connection("codex", "prompting")
    render(card())

    expect(shell.props?.steerChannel).toBe("native")
    const onSteer = shell.props?.onSteer as (text: string) => Promise<void>
    await act(async () => {
      await onSteer("look at the tests")
    })
    expect(feedback.steer).toHaveBeenCalledWith("look at the tests", undefined)

    await enqueue(draft)
    const onQueueSteer = shell.props?.onQueueSteer as QueueSteer
    await act(async () => {
      await onQueueSteer(queued()[0].id)
    })
    // Delivered into the running turn, so it leaves the queue.
    expect(feedback.steer).toHaveBeenLastCalledWith("hello", undefined)
    expect(queued()).toHaveLength(0)
  })

  it("offers no steer when the session has no channel for it", () => {
    lifecycle.conn = connection("codex", "prompting")
    render(card())

    expect(shell.props?.onSteer).toBeUndefined()
    expect(shell.props?.onQueueSteer).toBeUndefined()
  })

  // The same conversation open in a workspace tab of this window already
  // holds the stored queue; the card queues in memory only, so neither reads
  // the other's messages back as failed copies.
  it("keeps its queue in memory when another surface holds the stored one", async () => {
    const key = messageQueueStorageKey(7)
    const unregister = registerLiveQueue(key, () => [])
    lifecycle.conn = connection("codex", "prompting")
    render(card())

    await enqueue(draft)

    expect(queued()).toHaveLength(1)
    expect(readStoredQueue(key)).toHaveLength(0)

    // Leaving the canvas hands what still waits to the stored queue, so the
    // surface holding it shows it instead of losing it. #2745：读回来还是
    // 排队中（不再一律标失败），那边接着交给服务端排队。
    cleanup()
    expect(readStoredQueue(key)).toEqual([
      expect.objectContaining({ draft, fromStorage: true }),
    ])
    expect(readStoredQueue(key)[0].failed).toBeFalsy()
    unregister()
  })

  it("stores its queue when no other surface holds it", async () => {
    lifecycle.conn = connection("codex", "prompting")
    render(card())

    await enqueue(draft)

    expect(readStoredQueue(messageQueueStorageKey(7))).toHaveLength(1)
  })
})

// #1818：store 里没有这条会话时回落到调用方给的文件夹（上面那组测了）；
// 这一组测 store 里有这条会话时，仍以 store 记的文件夹为准（会话可能已经移走）。
describe("a persisted conversation the workspace store does list", () => {
  beforeEach(() => {
    shell.props = null
    registry.agents = [agent("claude_code", "1.0.0")]
    lifecycle.conn = connection("claude_code", "connected")
    lifecycle.handleSend.mockReset()
    resetConversationRuntimeStore()
    useAppWorkspaceStore.setState({ conversations: [] })
  })
  afterEach(() => {
    cleanup()
    useAppWorkspaceStore.setState({ conversations: [] })
  })

  function renderDispatcherCard() {
    return render(
      <CanvasConversationSurface
        contextKey="dispatcher-conversation-2"
        conversationId={2}
        agentType="claude_code"
        draftTarget={{
          kind: "folder",
          folderId: 6,
          workingDir: "/tmp/dispatcher",
        }}
        isActive
      />
    )
  }

  async function sendDraft() {
    const onSend = shell.props?.onSend as (draft: PromptDraft) => void
    await act(async () => {
      onSend(draft)
    })
  }

  it("still prefers the folder the store files it under", async () => {
    useAppWorkspaceStore.setState({
      conversations: [
        { id: 2, folder_id: 9 } as unknown as DbConversationSummary,
      ],
    })
    renderDispatcherCard()

    await sendDraft()

    expect(lifecycle.handleSend.mock.calls[0][2]).toEqual(
      expect.objectContaining({ folderId: 9, conversationId: 2 })
    )
  })
})

// #1931：断网期间另一端跑完的一轮，重连后由服务器补发，开始和结束在同一批里
// 应用完，卡片只看到 connected → connected。连接的结束计数变了也要收尾，
// 不然那一轮一直显示进行中。
describe("a turn replayed whole after a reconnect", () => {
  beforeEach(() => {
    shell.props = null
    registry.agents = [agent("codex", "2.0.0")]
    lifecycle.handleSend.mockReset()
    resetConversationRuntimeStore()
    window.localStorage.clear()
  })
  afterEach(() => cleanup())

  const card = () => (
    <CanvasConversationSurface
      contextKey="canvas-node-9"
      conversationId={9}
      agentType="codex"
      isActive
    />
  )

  it("settles the turn when only the connection's turn-end count moved", () => {
    lifecycle.conn = connection("codex", "connected")
    const { rerender } = render(card())

    // 补发的过程事件经连接层的镜像写进运行时，按进行中写。
    act(() => {
      useConversationRuntimeStore.getState().actions.setLiveMessage(
        9,
        {
          id: "replayed-reply",
          role: "assistant",
          content: [{ type: "text", text: "来自另一端的回复" }],
          startedAt: Date.now() - 1000,
        },
        true
      )
    })
    expect(getRuntimeSession(9)?.liveMessage).not.toBeNull()

    // 同一批里那一轮也结束了：状态还是 connected，只有计数加了一。
    lifecycle.conn = { ...connection("codex", "connected"), turnEndSeq: 1 }
    rerender(card())

    expect(getRuntimeSession(9)?.liveMessage).toBeNull()
  })
})

// #2112：调度员页面（借用画布卡片的对话界面）的排队消息，连接停在「未连接」
// 时一直写「正在等待就绪」、既不发也不报错。和工作区标签一样：等满时限标成
// 发送失败带重试和原因，连不上的立刻标失败，慢的时候显示已等多少秒和「重新连接」。
describe("a bound card's queue does not wait for the agent forever", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    shell.props = null
    registry.agents = [agent("codex", "2.0.0")]
    lifecycle.handleSend.mockReset()
    lifecycle.handleFocus.mockReset()
    lifecycle.retargetConnection.mockReset()
    lifecycle.forceReconnect.mockReset()
    lifecycle.autoConnectError = null
    resetConversationRuntimeStore()
    window.localStorage.clear()
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  const card = () => (
    <CanvasConversationSurface
      contextKey="canvas-node-21"
      conversationId={21}
      agentType="codex"
      draftTarget={{ kind: "folder", folderId: 3, workingDir: "/tmp/disp" }}
      isActive
    />
  )

  function queued() {
    return (shell.props?.queue ?? []) as QueuedMessage[]
  }

  async function send() {
    const onSend = shell.props?.onSend as (draft: PromptDraft) => void
    await act(async () => {
      onSend(draft)
    })
  }

  it("fails the head with a retry after the wait on an idle connection times out", async () => {
    lifecycle.conn = connection("codex", "disconnected")
    render(card())
    await send()
    expect(queued()).toHaveLength(1)
    expect(queued()[0].failed).toBeFalsy()

    // #1539：第一次到点只再连一次，不标失败
    await act(async () => {
      vi.advanceTimersByTime(15_000)
    })
    expect(queued()[0].failed).toBeFalsy()
    expect(lifecycle.handleFocus).toHaveBeenCalled()

    await act(async () => {
      vi.advanceTimersByTime(15_000)
    })

    expect(queued()[0]).toMatchObject({ failed: true, failure: "not_ready" })
    // 原因写在排队区，重试按钮由排队区给（onQueueRetry）
    expect(shell.props?.queueFailedHeadNotice).toMatchObject({
      reason: expect.any(String),
    })
    expect(shell.props?.onQueueRetry).toEqual(expect.any(Function))
    // 到点再连一次
    expect(lifecycle.handleFocus).toHaveBeenCalled()
  })

  it("fails the head at once when the connection is in error", async () => {
    lifecycle.conn = connection("codex", "error")
    render(card())
    await send()

    expect(queued()[0]).toMatchObject({ failed: true, failure: "send_failed" })
    expect(shell.props?.queueFailedHeadNotice).toMatchObject({
      reason: "agentConnectFailedHint",
    })
  })

  it("shows how long a slow connect has waited, with a reconnect", async () => {
    lifecycle.conn = connection("codex", "connecting")
    render(card())
    await send()
    expect(shell.props?.queueSlowWaitSeconds ?? null).toBeNull()

    await act(async () => {
      vi.advanceTimersByTime(16_000)
    })

    expect(shell.props?.queueSlowWaitSeconds).toBeGreaterThanOrEqual(15)
    expect(queued()[0].failed).toBeFalsy()
    const reconnect = shell.props?.onQueueReconnect as () => void
    expect(reconnect).toEqual(expect.any(Function))
    reconnect()
    expect(lifecycle.forceReconnect).toHaveBeenCalledTimes(1)
  })

  // #2745：重试以后由服务端发，卡片自己不发。
  it("retries a timed-out head by itself once the agent is ready, through the server", async () => {
    let handOver: ((value: unknown) => void) | null = null
    api.enqueueMessageQueueItem.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          handOver = resolve
        })
    )
    lifecycle.conn = connection("codex", "disconnected")
    const { rerender } = render(card())
    await send()
    await act(async () => {
      vi.advanceTimersByTime(15_000)
    })
    await act(async () => {
      vi.advanceTimersByTime(15_000)
    })
    expect(queued()[0]).toMatchObject({ failed: true, failure: "not_ready" })

    lifecycle.conn = connection("codex", "connected")
    rerender(card())
    await act(async () => {
      vi.advanceTimersByTime(1_000)
    })

    expect(queued()[0].failed).toBeFalsy()
    const id = queued()[0].id
    await act(async () => {
      handOver!({
        id,
        conversationId: 21,
        blocks: draft.blocks,
        modeId: null,
        status: "queued",
        failureKind: null,
        failureMessage: null,
        createdAt: "",
        updatedAt: "",
      })
    })
    expect(queued()).toHaveLength(1)
    expect(queued()[0]).toMatchObject({ id, onServer: true })
    expect(lifecycle.handleSend).not.toHaveBeenCalled()
  })
})
