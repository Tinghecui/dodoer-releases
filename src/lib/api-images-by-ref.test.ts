import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * 会话图片按需加载（#1815）：打开会话、往上翻页都带 `imagesByRef: true`，
 * 返回里只带编号的图标上会话 id（画图的组件靠它去取）；导出要完整数据，
 * 传 `imagesByRef: false` 照旧内联。
 */

const mocks = vi.hoisted(() => ({
  call: vi.fn(),
}))

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: mocks.call }),
  getShellTransport: () => ({ call: vi.fn() }),
  isDesktop: () => false,
  isRemoteDesktopMode: () => false,
  getActiveRemoteConnectionId: () => null,
  notifyRemoteDesktopUnauthorized: vi.fn(),
}))

import {
  getConversationImage,
  getFolderConversation,
  getFolderConversationTurns,
} from "@/lib/api"
import type { MessageTurn } from "@/lib/types"

function refTurns(): MessageTurn[] {
  return [
    {
      id: "u1",
      role: "user",
      timestamp: "2026-11-30T00:00:00Z",
      blocks: [
        { type: "text", text: "看图" },
        {
          type: "image",
          data: "",
          mime_type: "image/png",
          image_id: "aaaaaaaaaaaaaaaa",
          byte_len: 500_000,
        },
        { type: "image", data: "QQ==", mime_type: "image/png" },
      ],
    },
    {
      id: "a1",
      role: "assistant",
      timestamp: "2026-11-30T00:00:01Z",
      blocks: [
        {
          type: "tool_result",
          tool_use_id: "t1",
          output_preview: null,
          is_error: false,
          images: [
            {
              data: "",
              mime_type: "image/png",
              image_id: "bbbbbbbbbbbbbbbb",
              byte_len: 600_000,
            },
          ],
        },
        {
          type: "image_generation",
          revised_prompt: null,
          image: {
            data: "",
            mime_type: "image/png",
            image_id: "cccccccccccccccc",
            byte_len: 700_000,
          },
        },
      ],
    },
  ] as MessageTurn[]
}

describe("图片按需加载的请求参数", () => {
  beforeEach(() => {
    mocks.call.mockReset()
  })

  it("打开会话带 imagesByRef: true，并给只带编号的图标上会话 id", async () => {
    mocks.call.mockResolvedValue({ summary: {}, turns: refTurns() })
    const detail = await getFolderConversation(42, { tailTurns: 120 })
    expect(mocks.call).toHaveBeenCalledWith("get_folder_conversation", {
      conversationId: 42,
      tailTurns: 120,
      imagesByRef: true,
    })
    const [user, assistant] = detail.turns
    const userImages = user.blocks.filter((b) => b.type === "image")
    expect(userImages[0]).toMatchObject({ conversation_id: 42 })
    // 带数据的小图不标。
    expect(userImages[1]).not.toHaveProperty("conversation_id")
    const toolResult = assistant.blocks[0] as { images: unknown[] }
    expect(toolResult.images[0]).toMatchObject({ conversation_id: 42 })
    const gen = assistant.blocks[1] as { image: unknown }
    expect(gen.image).toMatchObject({ conversation_id: 42 })
  })

  it("不带窗口的调用也带 imagesByRef: true", async () => {
    mocks.call.mockResolvedValue({ summary: {}, turns: [] })
    await getFolderConversation(7)
    expect(mocks.call).toHaveBeenCalledWith("get_folder_conversation", {
      conversationId: 7,
      imagesByRef: true,
    })
  })

  it("导出用的 imagesByRef: false 不带这个参数（照旧内联）", async () => {
    mocks.call.mockResolvedValue({ summary: {}, turns: [] })
    await getFolderConversation(7, { imagesByRef: false })
    expect(mocks.call).toHaveBeenCalledWith("get_folder_conversation", {
      conversationId: 7,
    })
  })

  it("往上翻页带 imagesByRef: true，并标上会话 id", async () => {
    mocks.call.mockResolvedValue({
      turns: refTurns(),
      turns_offset: 0,
      turns_total: 2,
      assistant_turns_before_offset: 0,
      prefix_hash: "x",
    })
    const page = await getFolderConversationTurns(9, 40, 20)
    expect(mocks.call).toHaveBeenCalledWith("get_folder_conversation_turns", {
      conversationId: 9,
      beforeIndex: 40,
      limit: 20,
      imagesByRef: true,
    })
    expect(page.turns[0].blocks[1]).toMatchObject({ conversation_id: 9 })
  })

  it("按编号取图走 get_conversation_image", async () => {
    mocks.call.mockResolvedValue({ data: "QUJD", mimeType: "image/png" })
    const img = await getConversationImage(3, "aaaaaaaaaaaaaaaa")
    expect(mocks.call).toHaveBeenCalledWith("get_conversation_image", {
      conversationId: 3,
      imageId: "aaaaaaaaaaaaaaaa",
    })
    expect(img).toEqual({ data: "QUJD", mimeType: "image/png" })
  })
})
