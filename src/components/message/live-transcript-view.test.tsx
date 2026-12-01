import { renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { ConnectionState } from "@/contexts/acp-connections-context"
import type { ConnectionStatus } from "@/lib/types"

const runtime = vi.hoisted(() => ({
  setLiveMessage: vi.fn(),
  completeTurn: vi.fn(),
  syncTurnMetadata: vi.fn(() => () => {}),
  removeConversation: vi.fn(),
}))

vi.mock("@/stores/conversation-runtime-store", () => ({
  useConversationRuntimeActions: () => runtime,
}))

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

describe("useLiveTranscriptBridge 回合结束", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  // #1969：窗口开着时第一轮走 prompting → connected 收尾；断网重连补发的第二轮
  // 开始和结束在同一批里应用完，只看得到 connected → connected 和结束计数 +1，
  // 也要收尾，不然一直显示进行中。
  it("completes a turn replayed whole after a reconnect", () => {
    const { rerender } = renderHook(
      ({ state }) => useLiveTranscriptBridge(CONVERSATION, state),
      { initialProps: { state: conn("prompting", 0, reply("a")) } }
    )
    rerender({ state: conn("connected", 1, reply("a")) })
    expect(runtime.completeTurn).toHaveBeenCalledTimes(1)
    expect(runtime.completeTurn).toHaveBeenLastCalledWith(
      CONVERSATION,
      reply("a")
    )

    rerender({ state: conn("connected", 2, reply("b")) })
    expect(runtime.completeTurn).toHaveBeenCalledTimes(2)
    expect(runtime.completeTurn).toHaveBeenLastCalledWith(
      CONVERSATION,
      reply("b")
    )
  })

  it("completes a replayed turn after adopting a settled reply on open", () => {
    const { rerender } = renderHook(
      ({ state }) => useLiveTranscriptBridge(CONVERSATION, state),
      { initialProps: { state: conn("connected", 3, reply("a")) } }
    )
    // 打开时接手已完成的回复，只收一次。
    expect(runtime.completeTurn).toHaveBeenCalledTimes(1)

    rerender({ state: conn("connected", 4, reply("b")) })
    expect(runtime.completeTurn).toHaveBeenCalledTimes(2)
    expect(runtime.completeTurn).toHaveBeenLastCalledWith(
      CONVERSATION,
      reply("b")
    )
  })

  it("does not complete twice when the connection shows up already settled", () => {
    const { rerender } = renderHook(
      ({ state }: { state: ConnectionState | undefined }) =>
        useLiveTranscriptBridge(CONVERSATION, state),
      { initialProps: { state: undefined as ConnectionState | undefined } }
    )
    // 连接晚到、而且已经结束过几轮：只由接手 effect 收一次。
    rerender({ state: conn("connected", 2, reply("a")) })
    expect(runtime.completeTurn).toHaveBeenCalledTimes(1)
  })
})
