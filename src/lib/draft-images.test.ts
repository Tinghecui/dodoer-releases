import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  __setDraftImageBackendForTests,
  clearDraftImages,
  createMemoryDraftImageBackend,
  DRAFT_IMAGE_MAX_BYTES,
  DRAFT_IMAGES_TOTAL_MAX_BYTES,
  hasStoredDraftImages,
  loadDraftImages,
  moveDraftImages,
  saveDraftImages,
  sweepOrphanDraftImages,
  type DraftImageBackend,
  type StoredDraftImage,
} from "./draft-images"

const image = (id: string, data = "aGk="): StoredDraftImage => ({
  id,
  data,
  uri: null,
  name: `${id}.png`,
  mimeType: "image/png",
})

let backend: ReturnType<typeof createMemoryDraftImageBackend>

/** 模拟刷新页面：内存里的索引丢掉，localStorage 和 IndexedDB 留着。 */
function reload() {
  __setDraftImageBackendForTests(backend)
}

beforeEach(() => {
  localStorage.clear()
  backend = createMemoryDraftImageBackend()
  __setDraftImageBackendForTests(backend)
})

afterEach(() => {
  __setDraftImageBackendForTests(undefined)
})

describe("draft images (#2093)", () => {
  it("keeps an image-only draft across a reload", async () => {
    await saveDraftImages("draft:a", [image("one")])
    reload()
    expect(hasStoredDraftImages("draft:a")).toBe(true)
    expect(await loadDraftImages("draft:a")).toEqual([image("one")])
  })

  it("clearing (or saving none) forgets the draft's images", async () => {
    await saveDraftImages("draft:a", [image("one")])
    await saveDraftImages("draft:a", [])
    expect(hasStoredDraftImages("draft:a")).toBe(false)
    await saveDraftImages("draft:b", [image("two")])
    clearDraftImages("draft:b")
    reload()
    expect(hasStoredDraftImages("draft:b")).toBe(false)
    expect(await loadDraftImages("draft:b")).toEqual([])
    await Promise.resolve()
    expect(backend.dump().size).toBe(0)
  })

  it("does not store an image over the single limit, and reports it", async () => {
    const big = image("big", "x".repeat(DRAFT_IMAGE_MAX_BYTES + 1))
    const result = await saveDraftImages("draft:a", [image("small"), big])
    expect(result.dropped.map((i) => i.id)).toEqual(["big"])
    expect(result.failed).toBe(false)
    expect(await loadDraftImages("draft:a")).toEqual([image("small")])
  })

  it("does not store past the total limit across drafts", async () => {
    const half = Math.floor(DRAFT_IMAGES_TOTAL_MAX_BYTES / 2) - 10
    const chunk = "x".repeat(Math.min(half, DRAFT_IMAGE_MAX_BYTES))
    let total = 0
    let n = 0
    while (total + chunk.length <= DRAFT_IMAGES_TOTAL_MAX_BYTES) {
      await saveDraftImages(`draft:${n}`, [image(`i${n}`, chunk)])
      total += chunk.length
      n += 1
    }
    const result = await saveDraftImages("draft:last", [image("last", chunk)])
    expect(result.dropped.map((i) => i.id)).toEqual(["last"])
    expect(hasStoredDraftImages("draft:last")).toBe(false)
  })

  it("a failed write takes the draft back out of the index", async () => {
    const failing: DraftImageBackend = {
      ...createMemoryDraftImageBackend(),
      put: async () => {
        throw new Error("quota")
      },
    }
    __setDraftImageBackendForTests(failing)
    const result = await saveDraftImages("draft:a", [image("one")])
    expect(result.failed).toBe(true)
    expect(hasStoredDraftImages("draft:a")).toBe(false)
  })

  it("moves images to the draft that takes over, and sweeps orphans", async () => {
    await saveDraftImages("draft:a", [image("one")])
    moveDraftImages("draft:a", "draft:b")
    expect(hasStoredDraftImages("draft:a")).toBe(false)
    expect(hasStoredDraftImages("draft:b")).toBe(true)
    expect(await loadDraftImages("draft:b")).toEqual([image("one")])

    await saveDraftImages("draft:gone", [image("two")])
    sweepOrphanDraftImages((key) => key !== "draft:gone")
    expect(hasStoredDraftImages("draft:gone")).toBe(false)
    expect(hasStoredDraftImages("draft:b")).toBe(true)
  })

  it("does nothing without a storage backend", async () => {
    __setDraftImageBackendForTests(null)
    const result = await saveDraftImages("draft:a", [image("one")])
    expect(result).toEqual({ dropped: [], failed: false })
    expect(hasStoredDraftImages("draft:a")).toBe(false)
  })
})
