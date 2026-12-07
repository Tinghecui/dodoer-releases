import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  invoke: vi.fn(),
}))

vi.mock("@/lib/platform", () => ({ isDesktop: () => true }))
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: mocks.save }))
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }))

import { downloadImage } from "./image-download"

describe("downloadImage 桌面保存框", () => {
  beforeEach(() => {
    mocks.save.mockReset()
    mocks.invoke.mockReset()
    mocks.save.mockResolvedValue("/tmp/out")
  })

  it("默认名是 image.jpeg 时，过滤器第一个扩展名是 jpeg，也允许 jpg", async () => {
    await downloadImage({
      data: "AAAA",
      mime_type: "image/jpeg",
      suggestedName: "image.jpeg",
    })
    const arg = mocks.save.mock.calls[0][0]
    expect(arg.defaultPath).toBe("image.jpeg")
    expect(arg.filters[0].extensions[0]).toBe("jpeg")
    expect(arg.filters[0].extensions).toContain("jpg")
  })

  it("默认名是 photo.jpg 时，第一个是 jpg，也允许 jpeg", async () => {
    await downloadImage({
      data: "AAAA",
      mime_type: "image/jpeg",
      suggestedName: "photo.jpg",
    })
    const arg = mocks.save.mock.calls[0][0]
    expect(arg.filters[0].extensions[0]).toBe("jpg")
    expect(arg.filters[0].extensions).toContain("jpeg")
  })

  it("shot.png 只给 png", async () => {
    await downloadImage({
      data: "AAAA",
      mime_type: "image/png",
      suggestedName: "shot.png",
    })
    const arg = mocks.save.mock.calls[0][0]
    expect(arg.defaultPath).toBe("shot.png")
    expect(arg.filters[0].extensions).toEqual(["png"])
  })

  it("默认名没有扩展名时，按 mime 补上", async () => {
    await downloadImage({
      data: "AAAA",
      mime_type: "image/png",
      suggestedName: "diagram",
    })
    const arg = mocks.save.mock.calls[0][0]
    expect(arg.defaultPath).toBe("diagram.png")
    expect(arg.filters[0].extensions).toEqual(["png"])
  })

  it("用户取消时不写文件", async () => {
    mocks.save.mockResolvedValue(null)
    const ok = await downloadImage({
      data: "AAAA",
      mime_type: "image/png",
      suggestedName: "shot.png",
    })
    expect(ok).toBe(false)
    expect(mocks.invoke).not.toHaveBeenCalled()
  })
})
