/**
 * #2181：纯文字回复在本页跑完时，回合的耗时取直播计时器量到的时间。
 *
 * Claude Code 的会话文件不记耗时，解析出来的耗时按记录时间戳推，纯文字回复常常
 * 不到 1 秒，回复头写成「回复 0 秒」。本页跑完的回复记下开始到结束的实际时间；
 * 拆成几个回合的回复、本页不在时结束的回复不动，照旧等解析补。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"
import type { LiveMessage } from "@/contexts/acp-connections-context"
import type { MessageTurn } from "@/lib/types"

vi.mock("@/lib/api", () => ({
  getFolderConversation: vi.fn(),
}))

const STARTED = Date.UTC(2026, 11, 2, 10, 0, 0)

function actions() {
  return useConversationRuntimeStore.getState().actions
}

function localTurns(conversationId = 7): MessageTurn[] {
  return (
    useConversationRuntimeStore.getState().byConversationId.get(conversationId)
      ?.localTurns ?? []
  )
}

function textReply(id: string): LiveMessage {
  return {
    id,
    role: "assistant",
    startedAt: STARTED,
    content: [
      { type: "thinking", text: "Counting." },
      { type: "text", text: "1\n2\n3" },
    ],
  }
}

beforeEach(() => {
  resetConversationRuntimeStore()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  resetConversationRuntimeStore()
})

describe("COMPLETE_TURN 记下直播耗时", () => {
  it("纯文字回复的回合耗时是开始到本页看到结束的时间", () => {
    actions().setLiveMessage(7, textReply("lm-1"), true)
    vi.setSystemTime(STARTED + 4_200)
    actions().completeTurn(7)

    const assistant = localTurns().filter((t) => t.role === "assistant")
    expect(assistant).toHaveLength(1)
    expect(assistant[0].duration_ms).toBe(4_200)
  })

  it("拆成几个回合的回复不记，各回合等解析分段补", () => {
    const withTool: LiveMessage = {
      id: "lm-2",
      role: "assistant",
      startedAt: STARTED,
      content: [
        { type: "text", text: "Looking." },
        {
          type: "tool_call",
          info: {
            tool_call_id: "toolu_1",
            title: "ls",
            kind: "execute",
            status: "completed",
            content: "a.txt",
            raw_input: JSON.stringify({ command: "ls" }),
            raw_output_chunks: [],
            raw_output_total_bytes: 0,
            locations: null,
            meta: { claudeCode: { toolName: "Bash" } },
            images: [],
          },
        },
        { type: "text", text: "Done." },
      ],
    }
    actions().setLiveMessage(7, withTool, true)
    vi.setSystemTime(STARTED + 9_000)
    actions().completeTurn(7)

    const assistant = localTurns().filter((t) => t.role === "assistant")
    expect(assistant.length).toBeGreaterThan(1)
    for (const turn of assistant) expect(turn.duration_ms).toBeUndefined()
  })

  it("本页不在时结束的回复不拿现在的时间算", () => {
    actions().setLiveMessage(7, textReply("lm-3"), true)
    actions().setExternalId(7, "sess-unseen")
    actions().markTurnEndUnseen("sess-unseen")
    vi.setSystemTime(STARTED + 600_000)
    actions().completeTurn(7)

    const assistant = localTurns().filter((t) => t.role === "assistant")
    expect(assistant).toHaveLength(1)
    expect(assistant[0].duration_ms).toBeUndefined()
  })
})
