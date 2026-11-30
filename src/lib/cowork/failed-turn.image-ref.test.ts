import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  getConversationImage: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  getConversationImage: mocks.getConversationImage,
}))

import { resetConversationImageCacheForTests } from "@/lib/conversation-image-cache"
import {
  keptSendMatchesTurn,
  lostTurnRetryPlan,
  withRetryTurnImages,
} from "@/lib/cowork/failed-turn"
import { imageIdOf } from "@/lib/image-ref"
import type { MessageTurn } from "@/lib/types"

/**
 * 会话图片按需加载（#1815）以后，对话里的那条用户消息可能只带图片编号：
 * 重试重发要先把图取回来，不能把空图片发给智能体；当初发出去的原样（带数据）
 * 也要能和只带编号的那条对上。
 */

const BIG = "QUJD".repeat(5000) // 20000 个字符，超过内联门槛
const ID = imageIdOf(BIG)

function turns(): MessageTurn[] {
  return [
    {
      id: "u1",
      role: "user",
      timestamp: "2026-11-30T00:00:00Z",
      blocks: [
        { type: "text", text: "看看这张图" },
        {
          type: "image",
          data: "",
          mime_type: "image/png",
          image_id: ID,
          byte_len: 15000,
          conversation_id: 8,
        },
      ],
    },
    {
      id: "e1",
      role: "system",
      timestamp: "2026-11-30T00:00:01Z",
      blocks: [{ type: "turn_error", message: "x", kind: "connection_lost" }],
    },
  ] as MessageTurn[]
}

describe("重试重发只带编号的图", () => {
  beforeEach(() => {
    resetConversationImageCacheForTests()
    mocks.getConversationImage.mockReset()
  })

  it("当初发出去的原样（带数据）和只带编号的那条对得上", () => {
    const kept = {
      draft: {
        blocks: [
          { type: "text" as const, text: "看看这张图" },
          {
            type: "image" as const,
            data: BIG,
            mime_type: "image/png",
            uri: null,
          },
        ],
        displayText: "看看这张图",
      },
      modeId: null,
      queueItemId: null,
    }
    expect(keptSendMatchesTurn(kept, turns()[0])).toBe(true)
  })

  it("重发前先取回图片数据，草稿里不是空图片", async () => {
    mocks.getConversationImage.mockResolvedValue({
      data: BIG,
      mimeType: "image/png",
    })
    const hydrated = await withRetryTurnImages(turns())
    expect(mocks.getConversationImage).toHaveBeenCalledWith(8, ID)
    const plan = lostTurnRetryPlan({
      turns: hydrated,
      kept: null,
      queue: [],
      selectedModeId: null,
    })
    expect(plan).toMatchObject({ kind: "enqueue" })
    const image =
      plan?.kind === "enqueue"
        ? plan.draft.blocks.find((b) => b.type === "image")
        : null
    expect(image).toMatchObject({ data: BIG, mime_type: "image/png" })
  })
})
