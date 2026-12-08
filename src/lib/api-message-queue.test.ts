import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * 用户排队消息（#2745）：入队和发消息一样走 HTTP 请求体时，已经上传过的图片
 * 只带 `file://` 引用、不带 base64，免得大截图撞上入队路由的请求体上限，
 * 也免得服务端把已上传的图片再落一份盘。本机桌面端（Tauri IPC）原样带过去。
 */

const mocks = vi.hoisted(() => ({
  call: vi.fn(),
  desktop: false,
  remoteId: null as string | null,
}))

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: mocks.call }),
  getShellTransport: () => ({ call: vi.fn() }),
  isDesktop: () => mocks.desktop,
  isRemoteDesktopMode: () => mocks.remoteId !== null,
  getActiveRemoteConnectionId: () => mocks.remoteId,
  notifyRemoteDesktopUnauthorized: vi.fn(),
}))

import { enqueueMessageQueueItem } from "@/lib/api"
import type { PromptInputBlock } from "@/lib/types"

function blocks(): PromptInputBlock[] {
  return [
    { type: "text", text: "看这张图" },
    {
      type: "image",
      data: "QUJD",
      mime_type: "image/png",
      uri: "file:///uploads/shot.png",
    },
    {
      type: "resource",
      uri: "file:///uploads/embedded.png",
      mime_type: "image/png",
      blob: "QUJD",
    },
    // 本机内联、没有上传过的图片：没有 file:// 引用，照原样带过去。
    { type: "image", data: "REVG", mime_type: "image/png" },
  ] as PromptInputBlock[]
}

function sentBlocks(): PromptInputBlock[] {
  const [, args] = mocks.call.mock.calls[0]
  return (args as { blocks: PromptInputBlock[] }).blocks
}

describe("enqueueMessageQueueItem", () => {
  beforeEach(() => {
    mocks.call.mockReset()
    mocks.call.mockResolvedValue({})
    mocks.desktop = false
    mocks.remoteId = null
  })

  it("网页端：已上传图片的 base64 去掉，只留文件引用", async () => {
    await enqueueMessageQueueItem({
      conversationId: 7,
      id: "item-1",
      blocks: blocks(),
      modeId: null,
    })
    expect(mocks.call).toHaveBeenCalledWith(
      "enqueue_message_queue_item",
      expect.objectContaining({ conversationId: 7, id: "item-1" })
    )
    const sent = sentBlocks()
    expect(sent[1]).toMatchObject({
      type: "image",
      data: "",
      uri: "file:///uploads/shot.png",
    })
    expect(sent[2]).toMatchObject({
      type: "resource",
      blob: "",
      uri: "file:///uploads/embedded.png",
    })
    expect(sent[3]).toMatchObject({ type: "image", data: "REVG" })
  })

  it("桌面端连着远端工作区：同样去掉", async () => {
    mocks.desktop = true
    mocks.remoteId = "remote-1"
    await enqueueMessageQueueItem({
      conversationId: 7,
      id: "item-2",
      blocks: blocks(),
      modeId: "plan",
    })
    expect(sentBlocks()[1]).toMatchObject({ data: "" })
  })

  it("本机桌面端：原样带过去", async () => {
    mocks.desktop = true
    await enqueueMessageQueueItem({
      conversationId: 7,
      id: "item-3",
      blocks: blocks(),
      modeId: null,
    })
    expect(sentBlocks()).toEqual(blocks())
  })
})
