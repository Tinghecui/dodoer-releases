/**
 * #1969：只读对话窗的回合收尾对着真实的 runtime store 跑。另一份测试把 store
 * 整个 mock 掉了，测不到 COMPLETE_TURN 对已经收空的会话直接忽略的保护。
 */
import { renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { ConnectionState } from "@/contexts/acp-connections-context"
import type { ConnectionStatus } from "@/lib/types"
import {
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"
import { useLiveTranscriptBridge } from "@/components/message/live-transcript-view"

const CONVERSATION = 7

function reply(id: string): NonNullable<ConnectionState["liveMessage"]> {
  return {
    id,
    role: "assistant",
    content: [{ type: "text", text: `reply ${id}` }],
    startedAt: 1,
  }
}

function conn(
  status: ConnectionStatus,
  turnEndSeq: number,
  liveMessage: ConnectionState["liveMessage"]
): ConnectionState {
  return { status, turnEndSeq, liveMessage } as unknown as ConnectionState
}

function session() {
  return useConversationRuntimeStore
    .getState()
    .byConversationId.get(CONVERSATION)
}

function promotedText(): string[] {
  return (session()?.localTurns ?? []).flatMap((t) =>
    t.blocks.flatMap((b) => (b.type === "text" ? [b.text] : []))
  )
}

describe("useLiveTranscriptBridge 补发的整轮（真实 store）", () => {
  beforeEach(() => {
    resetConversationRuntimeStore()
    // 元数据补读要读数据库，这里不测它。
    vi.spyOn(
      useConversationRuntimeStore.getState().actions,
      "syncTurnMetadata"
    ).mockReturnValue(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    resetConversationRuntimeStore()
  })

  it("lands a reply replayed whole after the first turn settled", () => {
    const { rerender } = renderHook(
      ({ state }) => useLiveTranscriptBridge(CONVERSATION, state),
      { initialProps: { state: conn("prompting", 0, reply("a")) } }
    )
    rerender({ state: conn("connected", 1, reply("a")) })
    expect(promotedText()).toEqual(["reply a"])
    expect(session()?.liveMessage).toBeNull()

    // 断网重连：第二轮在同一批里补发完，只看到 connected → connected、计数 +1。
    rerender({ state: conn("connected", 2, reply("b")) })
    expect(promotedText()).toEqual(["reply a", "reply b"])
    expect(session()?.liveMessage).toBeNull()
  })

  it("lands a replayed reply after adopting a settled reply on open", () => {
    const { rerender } = renderHook(
      ({ state }) => useLiveTranscriptBridge(CONVERSATION, state),
      { initialProps: { state: conn("connected", 3, reply("a")) } }
    )
    expect(promotedText()).toEqual(["reply a"])

    rerender({ state: conn("connected", 4, reply("b")) })
    expect(promotedText()).toEqual(["reply a", "reply b"])
    expect(session()?.liveMessage).toBeNull()
  })
})
