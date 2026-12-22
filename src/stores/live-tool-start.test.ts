/**
 * #3245：中途打开会话时，快照带来的调用开始时间（`ToolCallInfo.started_at_ms`）
 * 要一路传到命令卡用的部件上（`AdaptedToolCallPart.startedAtMs`），计时才能从
 * 命令真正开始时算。
 */

import { describe, expect, it, vi } from "vitest"

import { buildStreamingTurnsFromLiveMessage } from "@/stores/conversation-runtime-store"
import type {
  LiveMessage,
  ToolCallInfo,
} from "@/contexts/acp-connections-context"
import {
  adaptMessageTurn,
  type AdaptedToolCallPart,
  type AdapterMessageText,
} from "@/lib/adapters/ai-elements-adapter"

vi.mock("@/lib/api", () => ({
  getFolderConversation: vi.fn(),
}))

const TEXT: AdapterMessageText = {
  attachedResources: "attached",
  toolCallFailed: "Tool failed",
  pageHandoffName: () => "",
}

function running(overrides: Partial<ToolCallInfo>): ToolCallInfo {
  return {
    tool_call_id: "call-1",
    title: "pnpm build",
    kind: "execute",
    status: "in_progress",
    content: null,
    raw_input: JSON.stringify({ command: "pnpm build" }),
    raw_output_chunks: [],
    raw_output_total_bytes: 0,
    locations: null,
    meta: null,
    images: [],
    ...overrides,
  }
}

function toolParts(info: ToolCallInfo): AdaptedToolCallPart[] {
  const message: LiveMessage = {
    id: "lm-1",
    role: "assistant",
    startedAt: 0,
    content: [{ type: "tool_call", info }],
  }
  const built = buildStreamingTurnsFromLiveMessage(1, message)
  return built.turns.flatMap((turn) =>
    adaptMessageTurn(
      turn,
      TEXT,
      true,
      built.inProgressToolCallIds
    ).content.flatMap((p) => (p.type === "tool-call" ? [p] : []))
  )
}

describe("live tool call start time", () => {
  it("reaches the adapted part of a running call with no output yet", () => {
    const parts = toolParts(running({ started_at_ms: 1_000 }))
    expect(parts).toHaveLength(1)
    expect(parts[0]!.startedAtMs).toBe(1_000)
  })

  it("reaches the adapted part of a running call that has streamed output", () => {
    const parts = toolParts(
      running({
        started_at_ms: 2_000,
        raw_output_chunks: ["building…\n"],
        raw_output_total_bytes: 10,
      })
    )
    expect(parts).toHaveLength(1)
    expect(parts[0]!.startedAtMs).toBe(2_000)
  })

  it("is absent when the start time is not known", () => {
    const parts = toolParts(running({}))
    expect(parts).toHaveLength(1)
    expect("startedAtMs" in parts[0]!).toBe(false)
  })
})
