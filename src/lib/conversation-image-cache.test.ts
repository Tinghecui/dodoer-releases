import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  getConversationImage: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  getConversationImage: mocks.getConversationImage,
}))

import {
  loadConversationImage,
  MAX_CONCURRENT,
  peekConversationImage,
  resetConversationImageCacheForTests,
  resolveImageData,
} from "@/lib/conversation-image-cache"

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

describe("会话图片的前端缓存（#1815）", () => {
  beforeEach(() => {
    resetConversationImageCacheForTests()
    mocks.getConversationImage.mockReset()
  })

  it("同一张图只请求一次：同时要的跟着等，取回来以后直接从缓存拿", async () => {
    mocks.getConversationImage.mockResolvedValue({
      data: "QUJD",
      mimeType: "image/png",
    })
    const [a, b] = await Promise.all([
      loadConversationImage(1, "img-a"),
      loadConversationImage(1, "img-a"),
    ])
    expect(a).toEqual({ data: "QUJD", mime_type: "image/png" })
    expect(b).toEqual(a)
    await loadConversationImage(1, "img-a")
    expect(peekConversationImage(1, "img-a")).toEqual(a)
    expect(mocks.getConversationImage).toHaveBeenCalledTimes(1)
  })

  it("同时进行的请求最多 3 个，前面的完了后面的才发", async () => {
    const pending: Array<ReturnType<typeof deferred<unknown>>> = []
    mocks.getConversationImage.mockImplementation(() => {
      const d = deferred<unknown>()
      pending.push(d)
      return d.promise
    })
    const all = Array.from({ length: 7 }, (_, i) =>
      loadConversationImage(1, `img-${i}`)
    )
    await flush()
    expect(MAX_CONCURRENT).toBe(3)
    expect(mocks.getConversationImage).toHaveBeenCalledTimes(3)
    pending[0].resolve({ data: "QQ==", mimeType: "image/png" })
    await flush()
    expect(mocks.getConversationImage).toHaveBeenCalledTimes(4)
    // 再来一个新的也只能排队，不能插进交接的空档。
    void loadConversationImage(1, "img-late")
    await flush()
    expect(mocks.getConversationImage).toHaveBeenCalledTimes(4)
    for (let i = 1; i < 8; i++) {
      await flush()
      pending[i]?.resolve({ data: "QQ==", mimeType: "image/png" })
      await flush()
    }
    await Promise.all(all)
    expect(mocks.getConversationImage).toHaveBeenCalledTimes(8)
  })

  it("失败不进缓存，再取会重新请求", async () => {
    mocks.getConversationImage
      .mockRejectedValueOnce(new Error("not_found"))
      .mockResolvedValueOnce({ data: "QQ==", mimeType: "image/jpeg" })
    await expect(loadConversationImage(2, "x")).rejects.toThrow("not_found")
    await expect(loadConversationImage(2, "x")).resolves.toEqual({
      data: "QQ==",
      mime_type: "image/jpeg",
    })
    expect(mocks.getConversationImage).toHaveBeenCalledTimes(2)
  })

  it("带数据的图直接用，不发请求", async () => {
    await expect(
      resolveImageData({ data: "QQ==", mime_type: "image/png" })
    ).resolves.toEqual({ data: "QQ==", mime_type: "image/png" })
    expect(mocks.getConversationImage).not.toHaveBeenCalled()
  })
})
