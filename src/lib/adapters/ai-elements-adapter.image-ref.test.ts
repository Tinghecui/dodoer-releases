import { describe, expect, it } from "vitest"

import {
  adaptMessageTurn,
  type AdaptedContentPart,
} from "./ai-elements-adapter"

/**
 * 会话图片按需加载（#1815）：服务器只给编号的图（`data` 为空、带 `image_id`）
 * 不能被当成「没有图」跳过，也不能因为数据都是空的被当成同一张合并掉。
 */

const msgText = {
  attachedResources: "Attached resources",
  toolCallFailed: "Tool failed",
  pageHandoffName: () => "page",
}

function ref(id: string, bytes: number) {
  return {
    data: "",
    mime_type: "image/png",
    image_id: id,
    byte_len: bytes,
    conversation_id: 5,
  }
}

describe("只带编号的图", () => {
  it("用户消息里两张不同的、还没加载的图都留着，带上编号和大小", () => {
    const adapted = adaptMessageTurn(
      {
        id: "u1",
        role: "user",
        timestamp: "2026-11-30T00:00:00.000Z",
        blocks: [
          { type: "text", text: "两张截图" },
          { type: "image", ...ref("aaaaaaaaaaaaaaaa", 500_000) },
          { type: "image", ...ref("bbbbbbbbbbbbbbbb", 400_000) },
          // 同一张图出现两次仍然只算一张。
          { type: "image", ...ref("aaaaaaaaaaaaaaaa", 500_000) },
        ],
      },
      msgText
    )
    expect(adapted.userImages).toEqual([
      {
        name: "image.png",
        uri: null,
        ...ref("aaaaaaaaaaaaaaaa", 500_000),
      },
      {
        name: "image.png",
        uri: null,
        ...ref("bbbbbbbbbbbbbbbb", 400_000),
      },
    ])
  })

  it("工具结果和生成的图只带编号时也画成图片卡片", () => {
    const adapted = adaptMessageTurn(
      {
        id: "a1",
        role: "assistant",
        timestamp: "2026-11-30T00:00:00.000Z",
        blocks: [
          {
            type: "tool_use",
            tool_use_id: "t1",
            tool_name: "Read",
            input_preview: '{"file_path":"/tmp/a.png"}',
          },
          {
            type: "tool_result",
            tool_use_id: "t1",
            output_preview: null,
            is_error: false,
            images: [ref("cccccccccccccccc", 300_000)],
          },
          {
            type: "image_generation",
            revised_prompt: null,
            image: ref("dddddddddddddddd", 200_000),
          },
        ],
      },
      msgText
    )
    const images = adapted.content
      .filter(
        (p): p is Extract<AdaptedContentPart, { type: "generated-image" }> =>
          p.type === "generated-image"
      )
      .map((p) => p.image?.image_id)
    expect(images).toEqual(["cccccccccccccccc", "dddddddddddddddd"])
  })
})
