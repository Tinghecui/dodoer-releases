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

  it("a read still waiting when the draft is sent brings nothing back (#2753)", async () => {
    // 贴了图（还在写）、输入框这时挂上开始读、紧接着发出去：发送清掉了草稿，
    // 排在后面的读不能把已经发出去的图再交回输入框。
    void saveDraftImages("draft:a", [image("one")])
    const loading = loadDraftImages("draft:a")
    clearDraftImages("draft:a")
    expect(await loading).toEqual([])
    expect(hasStoredDraftImages("draft:a")).toBe(false)
  })

  // 存储读到一半（store.get 还没回来）时草稿被清掉或换了图：读回来的是旧图，
  // 不能交回输入框，也不能把新存的那条索引误删。
  function backendWithPausedGet() {
    const memory = createMemoryDraftImageBackend()
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let started: () => void = () => {}
    const getStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    const paused: DraftImageBackend = {
      ...memory,
      get: async (key) => {
        started()
        await gate
        return memory.get(key)
      },
    }
    return { memory, paused, release, getStarted }
  }

  it("a read already in flight when the draft is sent brings nothing back (#2753)", async () => {
    const { memory, paused, release, getStarted } = backendWithPausedGet()
    await memory.put("draft:a", [image("one")])
    localStorage.setItem(
      "codeg:message-input-draft-images:v1",
      JSON.stringify({ "draft:a": 4 })
    )
    __setDraftImageBackendForTests(paused)
    const loading = loadDraftImages("draft:a")
    await getStarted
    clearDraftImages("draft:a")
    release()
    expect(await loading).toEqual([])
    expect(hasStoredDraftImages("draft:a")).toBe(false)
  })

  it("a read in flight when the draft gets new images returns nothing and keeps the new index", async () => {
    const { memory, paused, release, getStarted } = backendWithPausedGet()
    __setDraftImageBackendForTests(paused)
    // 存储里还没有这份草稿（读出来是空的），读的时候又存了一张新的
    localStorage.setItem(
      "codeg:message-input-draft-images:v1",
      JSON.stringify({ "draft:a": 4 })
    )
    const loading = loadDraftImages("draft:a")
    await getStarted
    const saving = saveDraftImages("draft:a", [image("two", "dHdv")])
    release()
    expect(await loading).toEqual([])
    await saving
    expect(hasStoredDraftImages("draft:a")).toBe(true)
    expect(
      memory
        .dump()
        .get("draft:a")
        ?.map((i) => i.id)
    ).toEqual(["two"])
  })

  it("does nothing without a storage backend", async () => {
    __setDraftImageBackendForTests(null)
    const result = await saveDraftImages("draft:a", [image("one")])
    expect(result).toEqual({ dropped: [], failed: false })
    expect(hasStoredDraftImages("draft:a")).toBe(false)
  })
})

// 索引整份缓存在每一页里、整份写回：别的标签页改过以后要重读
describe("draft image index shared by two pages", () => {
  const INDEX = "codeg:message-input-draft-images:v1"
  const elsewhere = (next: Record<string, number>) => {
    localStorage.setItem(INDEX, JSON.stringify(next))
    window.dispatchEvent(new StorageEvent("storage", { key: INDEX }))
  }

  it("neither brings back what the other page cleared nor drops what it stored", async () => {
    __setDraftImageBackendForTests(createMemoryDraftImageBackend())
    await saveDraftImages("conv:1", [image("one")])
    elsewhere({ "conv:2": 3 })
    expect(hasStoredDraftImages("conv:1")).toBe(false)

    await saveDraftImages("conv:3", [image("three")])
    expect(
      Object.keys(JSON.parse(localStorage.getItem(INDEX) ?? "{}")).sort()
    ).toEqual(["conv:2", "conv:3"])
  })

  it("does not hand back images the other page sent while they were read", async () => {
    const backend = createMemoryDraftImageBackend()
    __setDraftImageBackendForTests({
      ...backend,
      get: async (key) => {
        const images = await backend.get(key)
        elsewhere({})
        return images
      },
    })
    await saveDraftImages("conv:1", [image("one")])
    expect(await loadDraftImages("conv:1")).toEqual([])
  })
})
