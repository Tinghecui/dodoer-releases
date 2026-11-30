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
}))
vi.mock("@/hooks/use-connection-lifecycle", () => ({
  useConnectionLifecycle: () => ({
    conn: lifecycle.conn,
    modeLoading: false,
    configOptionsLoading: false,
    selectorsLoading: false,
    autoConnectError: null,
    handleFocus: vi.fn(),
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
}))
vi.mock("@/lib/api", () => api)

vi.mock("@/lib/notify", () => ({ notify: vi.fn() }))

const prefs = vi.hoisted(() => ({
  getSavedModeId: vi.fn((): string | null => null),
  saveModePreference: vi.fn(),
}))
vi.mock("@/lib/selector-prefs-storage", () => prefs)

import { CanvasConversationSurface } from "@/components/canvas/canvas-conversation-surface"
import { notify } from "@/lib/notify"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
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

// A card has no message queue. Its composer holds a message written while the
// card can SEE the agent answering, but a send can still meet a turn the card
// hadn't heard of yet — one started from another surface, or its `prompting`
// still on the way — and the backend turns it away. That bounce used to roll
// the message back and stop there: no notice, and the composer had already
// cleared itself for it, so the message was simply gone (#991).
describe("a send the running turn turns away", () => {
  beforeEach(() => {
    shell.props = null
    registry.agents = [agent("codex", "2.0.0")]
    lifecycle.conn = connection("codex", "connected")
    lifecycle.handleSend.mockReset()
    api.createConversation.mockReset()
    vi.mocked(notify).mockReset()
    resetConversationRuntimeStore()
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

  it("hands the message back to the composer and says why", async () => {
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
    // ...and back in the composer, whole, with the reason on screen.
    expect(shell.props?.injectContent).toEqual({ handBack: message.blocks })
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "info", title: "heldWhileResponding" })
    )

    // Handed back once: the composer has it now.
    act(() => (shell.props?.onInjectConsumed as () => void)())
    expect(shell.props?.injectContent).toBeNull()
  })

  it("offers a second bounced message once the composer has taken the first", async () => {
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
    const offered = shell.props?.injectContent
    await send(second)

    // The first stays on offer, the SAME object: a new one would cancel the
    // frame the composer scheduled to take it.
    expect(shell.props?.injectContent).toBe(offered)
    expect(offered).toEqual({ handBack: first.blocks })
    act(() => (shell.props?.onInjectConsumed as () => void)())
    expect(shell.props?.injectContent).toEqual({ handBack: second.blocks })
    act(() => (shell.props?.onInjectConsumed as () => void)())
    expect(shell.props?.injectContent).toBeNull()
  })

  it("hands back a draft card's first message the same way", async () => {
    sendEndsIn("turn-in-progress")
    api.createConversation.mockResolvedValue(42)
    renderDraftCard()

    await send(draft)

    expect(lifecycle.handleSend).toHaveBeenCalledTimes(1)
    expect(shell.props?.injectContent).toEqual({ handBack: draft.blocks })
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
  // 清空了，用户打的话就没了。失败提示由发送那一层弹过了，这里只把原话还回去。
  it("hands any other failed send back to the composer too, without a second notice", async () => {
    sendEndsIn("error")
    renderPinnedCard()

    await send(draft)

    expect(getTimelineTurns(5)).toHaveLength(0)
    expect(shell.props?.injectContent).toEqual({ handBack: draft.blocks })
    expect(notify).not.toHaveBeenCalled()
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
