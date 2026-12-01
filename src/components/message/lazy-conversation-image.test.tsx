import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { UserImageDisplay } from "@/lib/adapters/ai-elements-adapter"

/**
 * 会话图片按需加载（#1815）的界面：只带编号的图先画占位框，进入可视区域
 * 才取；失败给重试；同一张图只取一次；复制、下载先取再做；带数据的
 * （老服务器内联、刚发的乐观消息）照旧直接画、不发请求。
 */

const mocks = vi.hoisted(() => ({
  getConversationImage: vi.fn(),
  copyImageToClipboard: vi.fn(async () => {}),
  downloadImage: vi.fn(async () => true),
}))

vi.mock("@/lib/api", () => ({
  getConversationImage: mocks.getConversationImage,
}))

vi.mock("@/lib/copy-image", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/copy-image")>()
  return {
    ...actual,
    canCopyImageToClipboard: () => true,
    copyImageToClipboard: mocks.copyImageToClipboard,
  }
})

vi.mock("@/lib/image-download", () => ({ downloadImage: mocks.downloadImage }))

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { resetConversationImageCacheForTests } from "@/lib/conversation-image-cache"
import { GeneratedImagesBlock } from "./generated-images-block"
import { UserImageAttachments } from "./user-image-attachments"

// 可控的 IntersectionObserver：`reveal()` 让所有被观察的元素「进入可视区域」。
type IOCallback = (entries: Array<{ isIntersecting: boolean }>) => void
let observers: Array<{
  cb: IOCallback
  targets: Element[]
  options?: unknown
}> = []
function reveal() {
  act(() => {
    for (const o of [...observers]) {
      if (o.targets.length > 0) o.cb([{ isIntersecting: true }])
    }
  })
}

const REF_IMAGE: UserImageDisplay = {
  name: "image.png",
  data: "",
  mime_type: "image/png",
  uri: null,
  image_id: "0123456789abcdef",
  byte_len: 512_000,
  conversation_id: 77,
}

function wrap(node: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {node}
    </NextIntlClientProvider>
  )
}

const flush = () => act(() => new Promise((r) => setTimeout(r, 0)))

describe("按需加载的会话图片", () => {
  beforeEach(() => {
    resetConversationImageCacheForTests()
    mocks.getConversationImage.mockReset()
    mocks.copyImageToClipboard.mockClear()
    mocks.downloadImage.mockClear()
    observers = []
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        entry: { cb: IOCallback; targets: Element[]; options?: unknown }
        constructor(cb: IOCallback, options?: unknown) {
          this.entry = { cb, targets: [], options }
          observers.push(this.entry)
        }
        observe(el: Element) {
          this.entry.targets.push(el)
        }
        disconnect() {
          this.entry.targets = []
        }
        unobserve() {}
      }
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("先画「图片 · 大小」的占位框，进入可视区域才请求，拿到后显示", async () => {
    mocks.getConversationImage.mockResolvedValue({
      data: "QUJD",
      mimeType: "image/png",
    })
    const { container } = render(
      wrap(<UserImageAttachments images={[REF_IMAGE]} />)
    )
    expect(screen.getByText("Image · 500 KB")).toBeInTheDocument()
    expect(container.querySelector("img")).toBeNull()
    await flush()
    expect(mocks.getConversationImage).not.toHaveBeenCalled()
    // 上下各留一屏余量。
    expect(observers[0]?.options).toEqual({ rootMargin: "100% 0px 100% 0px" })

    reveal()
    await waitFor(() =>
      expect(container.querySelector("img")).toHaveAttribute(
        "src",
        "data:image/png;base64,QUJD"
      )
    )
    expect(mocks.getConversationImage).toHaveBeenCalledWith(
      77,
      "0123456789abcdef"
    )
    expect(mocks.getConversationImage).toHaveBeenCalledTimes(1)
  })

  it("失败显示「图片加载失败」和重试，重试成功后显示", async () => {
    mocks.getConversationImage
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce({ data: "QUJD", mimeType: "image/png" })
    const { container } = render(
      wrap(<GeneratedImagesBlock revisedPrompt={null} image={REF_IMAGE} />)
    )
    reveal()
    expect(await screen.findByText("Image failed to load")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    await waitFor(() =>
      expect(container.querySelector("img")).toHaveAttribute(
        "src",
        "data:image/png;base64,QUJD"
      )
    )
    expect(mocks.getConversationImage).toHaveBeenCalledTimes(2)
  })

  it("同一张图出现在两处、滚出去再回来（卸载后重新挂上），只请求一次", async () => {
    mocks.getConversationImage.mockResolvedValue({
      data: "QUJD",
      mimeType: "image/png",
    })
    const view = render(
      wrap(
        <>
          <UserImageAttachments images={[REF_IMAGE]} />
          <GeneratedImagesBlock revisedPrompt={null} image={REF_IMAGE} />
        </>
      )
    )
    reveal()
    await waitFor(() =>
      expect(view.container.querySelectorAll("img").length).toBe(2)
    )
    view.unmount()
    const again = render(wrap(<UserImageAttachments images={[REF_IMAGE]} />))
    // 缓存里有，直接画，不用等进入可视区域。
    expect(again.container.querySelector("img")).toHaveAttribute(
      "src",
      "data:image/png;base64,QUJD"
    )
    await flush()
    expect(mocks.getConversationImage).toHaveBeenCalledTimes(1)
  })

  it("老服务器内联的图、刚发的乐观消息带数据：直接画，不发请求", async () => {
    const inline: UserImageDisplay = {
      name: "shot.png",
      data: "QUJD",
      mime_type: "image/png",
      uri: null,
    }
    const { container } = render(
      wrap(
        <>
          <UserImageAttachments images={[inline]} />
          <GeneratedImagesBlock revisedPrompt={null} image={inline} />
        </>
      )
    )
    const imgs = container.querySelectorAll("img")
    expect(imgs.length).toBe(2)
    imgs.forEach((img) =>
      expect(img).toHaveAttribute("src", "data:image/png;base64,QUJD")
    )
    reveal()
    await flush()
    expect(mocks.getConversationImage).not.toHaveBeenCalled()
  })

  it("还没加载的图点下载：先取数据再下载，内容和内联时一样", async () => {
    mocks.getConversationImage.mockResolvedValue({
      data: "QUJD",
      mimeType: "image/png",
    })
    render(wrap(<UserImageAttachments images={[REF_IMAGE]} />))
    fireEvent.click(screen.getByRole("button", { name: "Download image" }))
    await waitFor(() =>
      expect(mocks.downloadImage).toHaveBeenCalledWith({
        data: "QUJD",
        mime_type: "image/png",
        suggestedName: "image.png",
      })
    )
    expect(mocks.getConversationImage).toHaveBeenCalledTimes(1)
  })

  it("失败格点下载取回成功后，那一格直接显示成图（#1953）", async () => {
    mocks.getConversationImage
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ data: "QUJD", mimeType: "image/png" })
    const { container } = render(
      wrap(<UserImageAttachments images={[REF_IMAGE]} />)
    )
    reveal()
    await waitFor(() =>
      expect(
        container.querySelector('[data-image-placeholder="error"]')
      ).not.toBeNull()
    )
    fireEvent.click(screen.getByRole("button", { name: "Download image" }))
    await waitFor(() => expect(mocks.downloadImage).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(container.querySelector("img")).toHaveAttribute(
        "src",
        "data:image/png;base64,QUJD"
      )
    )
    expect(
      container.querySelector('[data-image-placeholder="error"]')
    ).toBeNull()
    expect(mocks.getConversationImage).toHaveBeenCalledTimes(2)
  })

  it("还没加载的图右键复制：在点击里同步调用复制，取回的数据和内联时一样", async () => {
    // 取图先挂着不回：复制必须在点击里就调用（WebKit 要求剪贴板写入在
    // 用户手势内），图片数据以 Promise 交给它，而不是先 await 取图。
    let resolveImage!: (v: { data: string; mimeType: string }) => void
    mocks.getConversationImage.mockReturnValue(
      new Promise((r) => {
        resolveImage = r
      })
    )
    render(
      wrap(<GeneratedImagesBlock revisedPrompt={null} image={REF_IMAGE} />)
    )
    const trigger = document.querySelector<HTMLElement>("[data-image-actions]")
    fireEvent.contextMenu(trigger!)
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy image" }))
    expect(mocks.copyImageToClipboard).toHaveBeenCalledTimes(1)
    const calls = mocks.copyImageToClipboard.mock.calls as unknown as Array<
      [unknown]
    >
    const arg = calls[0][0]
    expect(arg).toBeInstanceOf(Promise)
    resolveImage({ data: "QUJD", mimeType: "image/png" })
    await expect(arg).resolves.toEqual({
      data: "QUJD",
      mime_type: "image/png",
    })
  })

  it("小缩略图失败时只放重试图标，悬停在重试上提示「重试」", async () => {
    mocks.getConversationImage.mockRejectedValue(new Error("offline"))
    render(wrap(<UserImageAttachments images={[REF_IMAGE]} />))
    reveal()
    const retry = await screen.findByRole("button", { name: "Retry" })
    expect(retry).toHaveAttribute("title", "Retry")
    const failed = document.querySelector('[data-image-placeholder="error"]')!
    expect(failed).toHaveAttribute("title", "Image failed to load")
    // 文字只给读屏用，不占 56px 的格子
    expect(screen.getByText("Image failed to load")).toHaveClass("sr-only")
  })

  it("还没加载的图点开放大：先取数据再打开", async () => {
    mocks.getConversationImage.mockResolvedValue({
      data: "QUJD",
      mimeType: "image/png",
    })
    render(wrap(<UserImageAttachments images={[REF_IMAGE]} />))
    fireEvent.click(screen.getByText("Image · 500 KB"))
    expect(await screen.findByRole("dialog")).toBeInTheDocument()
    expect(mocks.getConversationImage).toHaveBeenCalledTimes(1)
  })
})
