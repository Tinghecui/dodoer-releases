/**
 * #2753：带截图的消息发出去以后、这一轮还在跑时断线重连（或重新拉取会话），
 * 对话里那条消息只显示一次，这一轮的步骤只有一段。
 *
 * 发送方先插一条乐观消息（id 就是发给后端的消息 id），重新拉取回来的记录里
 * 同一条消息由后端按这个 id 打上标记（`in_flight_user_turn_id`），前端按 id
 * 去重，并把记录里这一轮已经写下的半截回复藏起来，由实时那份显示。记录里的
 * 图可能被智能体缩小改写过，和乐观那份字节不同，所以这里两份图故意不一样：
 * 去重只看 id，不看图。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { LiveMessage } from "@/contexts/acp-connections-context"
import {
  resetConversationRuntimeStore,
  selectTimelineTurns,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"
import type { DbConversationDetail, MessageTurn } from "@/lib/types"

vi.mock("@/lib/api", () => ({
  getFolderConversation: vi.fn(),
  getFolderConversationTurns: vi.fn(),
}))

const { getFolderConversation } = await import("@/lib/api")
const mockGetFolderConversation = vi.mocked(getFolderConversation)

const CONV = 239

const OLD_USER: MessageTurn = {
  id: "turn-1",
  role: "user",
  blocks: [{ type: "text", text: "看一下昨天的进度" }],
  timestamp: "2026-12-08T08:00:00.000Z",
}
const OLD_REPLY: MessageTurn = {
  id: "turn-2",
  role: "assistant",
  blocks: [{ type: "text", text: "昨天合了两个 PR。" }],
  timestamp: "2026-12-08T08:00:04.000Z",
}

/** 发送方插的乐观消息：截图原图加一句话。 */
const SENT: MessageTurn = {
  id: "optimistic-2753",
  role: "user",
  blocks: [
    { type: "image", data: "T1JJR0lOQUwtUE5H", mime_type: "image/png" },
    { type: "text", text: "这个报错是怎么回事" },
  ],
  timestamp: "2026-12-08T09:00:00.000Z",
}

/** 实时那份回复：从这一轮开头一直到现在。 */
const LIVE: LiveMessage = {
  id: "live-2753",
  role: "assistant",
  content: [{ type: "text", text: "先跑两条命令看看。然后读取会话 #239。" }],
  startedAt: Date.parse("2026-12-08T09:00:01.000Z"),
}

/** 记录里的同一条消息：后端按发送时的 id 打了标记，图被智能体改写过。 */
const PERSISTED_SENT: MessageTurn = {
  id: SENT.id,
  role: "user",
  blocks: [
    { type: "image", data: "UkVTSVpFRC1KUEVH", mime_type: "image/jpeg" },
    { type: "text", text: "这个报错是怎么回事" },
  ],
  timestamp: "2026-12-08T09:00:00.500Z",
}
/** 记录里这一轮已经写下的前半截回复。 */
const PERSISTED_PARTIAL: MessageTurn = {
  id: "turn-4",
  role: "assistant",
  blocks: [{ type: "text", text: "先跑两条命令看看。" }],
  timestamp: "2026-12-08T09:00:05.000Z",
}

function actions() {
  return useConversationRuntimeStore.getState().actions
}

function timeline() {
  return selectTimelineTurns(useConversationRuntimeStore.getState(), CONV)
}

function detail(
  turns: MessageTurn[],
  inFlightUserTurnId: string | null
): DbConversationDetail {
  return {
    summary: {
      id: CONV,
      folder_id: 1,
      title: "调度员",
      title_locked: false,
      agent_type: "claude_code",
      status: inFlightUserTurnId ? "in_progress" : "completed",
      kind: "regular",
      model: null,
      git_branch: null,
      external_id: "sess-dispatcher",
      message_count: turns.length,
      child_count: 0,
      created_at: "2026-12-08T08:00:00.000Z",
      updated_at: "2026-12-08T09:00:05.000Z",
      pinned_at: null,
    },
    turns,
    session_stats: null,
    in_flight_user_turn_id: inFlightUserTurnId,
  }
}

async function loadDetail(next: DbConversationDetail) {
  mockGetFolderConversation.mockResolvedValueOnce(next)
  actions().refetchDetail(CONV)
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  resetConversationRuntimeStore()
  mockGetFolderConversation.mockReset()
  mockGetFolderConversation.mockImplementation(() => new Promise(() => {}))
})

afterEach(() => {
  resetConversationRuntimeStore()
})

describe("带图消息在回合进行中重新拉取（#2753）", () => {
  it("乐观消息和记录里打了标记的同一条合成一条，这一轮的步骤只有一段", async () => {
    await loadDetail(detail([OLD_USER, OLD_REPLY], null))
    actions().appendOptimisticTurn(CONV, SENT, SENT.id)
    actions().setSyncState(CONV, "awaiting_persist")
    actions().setLiveMessage(CONV, LIVE, true)

    // 断线重连后重新拉取：记录里已经有这条消息和前半截回复。
    await loadDetail(
      detail([OLD_USER, OLD_REPLY, PERSISTED_SENT, PERSISTED_PARTIAL], SENT.id)
    )

    const items = timeline()
    const prompts = items.filter(
      (item) =>
        item.turn.role === "user" &&
        item.turn.blocks.some(
          (b) => b.type === "text" && b.text === "这个报错是怎么回事"
        )
    )
    expect(prompts).toHaveLength(1)

    // 这条消息后面只有实时那一段回复，记录里的前半截不再单独成段。
    const idx = items.indexOf(prompts[0]!)
    const after = items.slice(idx + 1)
    expect(after.map((item) => item.turn.role)).toEqual(["assistant"])
    expect(after[0]!.phase).toBe("streaming")
    expect(items.some((item) => item.turn.id === PERSISTED_PARTIAL.id)).toBe(
      false
    )
  })
})
