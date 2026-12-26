"use client"

// #2093：草稿里没发出去的图片存在这台电脑的浏览器里（IndexedDB），刷新以后
// 侧栏「未发送的草稿」那一行和输入框里的图片都还在。
//
// - 按草稿 key 存（和文字草稿同一个 key），一份草稿一条：这份草稿当前的全部
//   图片。图片删光、发出去了就整条删掉。
// - 有没有存图片要能同步判断（侧栏、标签那边判断「空草稿」都是同步的），所以
//   另在 localStorage 里记一份索引：草稿 key → 存下的图片大小。图片本身只在
//   IndexedDB 里。
// - 上限：单张 `DRAFT_IMAGE_MAX_BYTES`，所有草稿加起来 `DRAFT_IMAGES_TOTAL_MAX_BYTES`
//   （按 base64 的长度算）。超了的那几张不存，调用方提示用户「刷新后不会保留」，
//   图片本身照样留在输入框里能发。
// - 没有 IndexedDB 的环境什么都不做（也不提示）。

/** 存下来的一张图片：输入框图片附件里要留的字段（不带上传中的标记）。 */
export interface StoredDraftImage {
  id: string
  /** base64，不带 data-URI 前缀。 */
  data: string
  uri: string | null
  name: string
  mimeType: string
}

/** 单张图片最多存多大（base64 的长度）。 */
export const DRAFT_IMAGE_MAX_BYTES = 20 * 1024 * 1024
/** 所有草稿的图片加起来最多存多大（base64 的长度）。 */
export const DRAFT_IMAGES_TOTAL_MAX_BYTES = 100 * 1024 * 1024

const INDEX_STORAGE_KEY = "codeg:message-input-draft-images:v1"
const DB_NAME = "codeg-draft-images"
const DB_VERSION = 1
const STORE = "images"

/** 存储后端：真实环境是 IndexedDB，测试里换成内存版。 */
export interface DraftImageBackend {
  get(draftKey: string): Promise<StoredDraftImage[] | undefined>
  put(draftKey: string, images: StoredDraftImage[]): Promise<void>
  delete(draftKey: string): Promise<void>
}

/** 内存版后端（测试用）。 */
export function createMemoryDraftImageBackend(): DraftImageBackend & {
  dump(): Map<string, StoredDraftImage[]>
} {
  const rows = new Map<string, StoredDraftImage[]>()
  return {
    dump: () => rows,
    get: async (key) => rows.get(key)?.map((image) => ({ ...image })),
    put: async (key, images) => {
      rows.set(
        key,
        images.map((image) => ({ ...image }))
      )
    },
    delete: async (key) => {
      rows.delete(key)
    },
  }
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

function createIndexedDbBackend(factory: IDBFactory): DraftImageBackend {
  let opening: Promise<IDBDatabase> | null = null
  const open = (): Promise<IDBDatabase> => {
    if (!opening) {
      opening = new Promise<IDBDatabase>((resolve, reject) => {
        const request = factory.open(DB_NAME, DB_VERSION)
        request.onupgradeneeded = () => {
          const db = request.result
          if (!db.objectStoreNames.contains(STORE)) {
            db.createObjectStore(STORE)
          }
        }
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
        request.onblocked = () => reject(new Error("draft images blocked"))
      }).catch((err: unknown) => {
        // 打不开（隐私模式、配额被禁）就下次再试，不把失败记住。
        opening = null
        throw err
      })
    }
    return opening
  }
  return {
    async get(key) {
      const db = await open()
      const tx = db.transaction(STORE, "readonly")
      const value = await requestToPromise(tx.objectStore(STORE).get(key))
      return Array.isArray(value) ? (value as StoredDraftImage[]) : undefined
    },
    async put(key, images) {
      const db = await open()
      const tx = db.transaction(STORE, "readwrite")
      tx.objectStore(STORE).put(images, key)
      await transactionDone(tx)
    },
    async delete(key) {
      const db = await open()
      const tx = db.transaction(STORE, "readwrite")
      tx.objectStore(STORE).delete(key)
      await transactionDone(tx)
    },
  }
}

let testBackend: DraftImageBackend | null | undefined
let defaultBackend: DraftImageBackend | null | undefined

/** 测试用：换后端；`undefined` 恢复默认。同时清掉内存里的索引和写入队列。 */
export function __setDraftImageBackendForTests(
  backend: DraftImageBackend | null | undefined
): void {
  testBackend = backend
  indexCache = null
  writeChains.clear()
  draftRevisions.clear()
}

function backend(): DraftImageBackend | null {
  if (testBackend !== undefined) return testBackend
  if (typeof window === "undefined") return null
  if (defaultBackend === undefined) {
    try {
      defaultBackend =
        typeof indexedDB === "undefined" || !indexedDB
          ? null
          : createIndexedDbBackend(indexedDB)
    } catch {
      defaultBackend = null
    }
  }
  return defaultBackend
}

// ── 同步索引（localStorage）：草稿 key → 存下的图片大小 ──

let indexCache: Record<string, number> | null = null
const indexListeners = new Set<() => void>()

/** 索引变了（某份草稿有了、没了存下的图片）时通知，草稿存储那边转发给侧栏。 */
export function subscribeDraftImageIndex(listener: () => void): () => void {
  indexListeners.add(listener)
  return () => {
    indexListeners.delete(listener)
  }
}

const foreignIndexListeners = new Set<() => void>()
let foreignIndexBound = false

// 索引整份缓存在内存里、整份写回：别的标签页改过以后不重读，这一页下次写就会
// 把它清掉的写回来、把它新存的抹掉。
function bindForeignIndex(): void {
  if (foreignIndexBound || typeof window === "undefined") return
  foreignIndexBound = true
  window.addEventListener("storage", (event) => {
    if (event.key !== INDEX_STORAGE_KEY) return
    indexCache = null
    for (const listener of Array.from(indexListeners)) listener()
    for (const listener of Array.from(foreignIndexListeners)) listener()
  })
}

/** 别的标签页改了索引（存了、清了某份草稿的图片）时通知。 */
export function subscribeForeignDraftImageIndex(
  listener: () => void
): () => void {
  bindForeignIndex()
  foreignIndexListeners.add(listener)
  return () => {
    foreignIndexListeners.delete(listener)
  }
}

function readIndex(): Record<string, number> {
  bindForeignIndex()
  if (indexCache) return indexCache
  let parsed: Record<string, number> = {}
  try {
    const raw =
      typeof localStorage === "undefined"
        ? null
        : localStorage.getItem(INDEX_STORAGE_KEY)
    if (raw) {
      const value = JSON.parse(raw) as unknown
      if (value && typeof value === "object" && !Array.isArray(value)) {
        for (const [key, size] of Object.entries(value)) {
          if (typeof size === "number" && size > 0) parsed[key] = size
        }
      }
    }
  } catch {
    parsed = {}
  }
  indexCache = parsed
  return parsed
}

function writeIndex(next: Record<string, number>): void {
  const before = indexCache ?? readIndex()
  indexCache = next
  try {
    if (Object.keys(next).length === 0) {
      localStorage.removeItem(INDEX_STORAGE_KEY)
    } else {
      localStorage.setItem(INDEX_STORAGE_KEY, JSON.stringify(next))
    }
  } catch {
    /* 存不了索引：内存里这一份照样能用到这次关掉页面 */
  }
  const changed =
    Object.keys(before).length !== Object.keys(next).length ||
    Object.keys(next).some((key) => !(key in before))
  if (changed) for (const listener of Array.from(indexListeners)) listener()
}

function setIndexEntry(draftKey: string, size: number | null): void {
  const current = readIndex()
  if (size == null || size <= 0) {
    if (!(draftKey in current)) return
    const next = { ...current }
    delete next[draftKey]
    writeIndex(next)
    return
  }
  if (current[draftKey] === size) return
  writeIndex({ ...current, [draftKey]: size })
}

/** 这份草稿有没有存下的图片（同步，读索引）。 */
export function hasStoredDraftImages(draftKey: string): boolean {
  return (readIndex()[draftKey] ?? 0) > 0
}

// 同一份草稿的读写按顺序排队，后一次写入不会被前一次慢的盖掉。挪草稿
// 同时排在两份草稿的队里。
const writeChains = new Map<string, Promise<unknown>>()

// 每份草稿的图片被存、清、挪过几次（只在内存里）。读的时候记下开头的
// 次数，读回来发现变了，说明读的这段时间里草稿已经被清掉或换了图
// （#2753：发出去了），读到的是旧图，不能交回输入框。
const draftRevisions = new Map<string, number>()

function bumpDraftRevision(draftKey: string): void {
  draftRevisions.set(draftKey, (draftRevisions.get(draftKey) ?? 0) + 1)
}

function draftRevision(draftKey: string): number {
  return draftRevisions.get(draftKey) ?? 0
}

function enqueueWrite<T>(
  draftKeys: string | readonly string[],
  task: () => Promise<T>
): Promise<T> {
  const keys = typeof draftKeys === "string" ? [draftKeys] : draftKeys
  const previous = Promise.all(
    keys.map((key) => writeChains.get(key) ?? Promise.resolve())
  )
  const run = previous.then(task, task)
  const settled = run.then(
    () => undefined,
    () => undefined
  )
  for (const key of keys) writeChains.set(key, settled)
  void settled.then(() => {
    for (const key of keys) {
      if (writeChains.get(key) === settled) writeChains.delete(key)
    }
  })
  return run
}

export interface SaveDraftImagesResult {
  /** 超了上限没存下的图片。 */
  dropped: StoredDraftImage[]
  /** 写 IndexedDB 失败，这次一张都没存下。 */
  failed: boolean
}

/**
 * 把这份草稿当前的全部图片存下来（覆盖上一次存的）。空数组等于清掉。
 * 索引同步更新，图片异步写进 IndexedDB；写失败时索引退回「没存」。
 */
export function saveDraftImages(
  draftKey: string,
  images: readonly StoredDraftImage[]
): Promise<SaveDraftImagesResult> {
  const store = backend()
  if (!store) return Promise.resolve({ dropped: [], failed: false })
  if (images.length === 0) {
    clearDraftImages(draftKey)
    return Promise.resolve({ dropped: [], failed: false })
  }
  const index = readIndex()
  let othersTotal = 0
  for (const [key, size] of Object.entries(index)) {
    if (key !== draftKey) othersTotal += size
  }
  const kept: StoredDraftImage[] = []
  const dropped: StoredDraftImage[] = []
  let total = othersTotal
  for (const image of images) {
    const size = image.data.length
    if (
      size > DRAFT_IMAGE_MAX_BYTES ||
      total + size > DRAFT_IMAGES_TOTAL_MAX_BYTES
    ) {
      dropped.push(image)
      continue
    }
    total += size
    kept.push({
      id: image.id,
      data: image.data,
      uri: image.uri,
      name: image.name,
      mimeType: image.mimeType,
    })
  }
  const keptSize = kept.reduce((sum, image) => sum + image.data.length, 0)
  if (kept.length === 0) {
    clearDraftImages(draftKey)
    return Promise.resolve({ dropped, failed: false })
  }
  // 存的时候按「这次的大小」记索引：判断空草稿、算总量都马上用得上
  bumpDraftRevision(draftKey)
  setIndexEntry(draftKey, keptSize)
  return enqueueWrite(draftKey, async () => {
    try {
      await store.put(draftKey, kept)
      return { dropped, failed: false }
    } catch {
      // 只在索引还记着这一次时退回：之后又存了、清了的，以后来的为准
      if (readIndex()[draftKey] === keptSize) setIndexEntry(draftKey, null)
      return { dropped, failed: true }
    }
  })
}

/** 读这份草稿存下的图片；没有、读不了时给空数组（并把索引里的这条去掉）。 */
export function loadDraftImages(draftKey: string): Promise<StoredDraftImage[]> {
  const store = backend()
  if (!store || !hasStoredDraftImages(draftKey)) return Promise.resolve([])
  // 草稿在排队等读、或者读到一半时被清了、换了图（发出去了、删光了，
  // #2753）：读出来的是已经发走的旧图，不能交回输入框，也不能按「读出来
  // 是空的」去删别人新记的索引。
  const revision = draftRevision(draftKey)
  const changed = () => draftRevision(draftKey) !== revision
  return enqueueWrite(draftKey, async () => {
    if (changed() || !hasStoredDraftImages(draftKey)) return []
    try {
      const images = (await store.get(draftKey)) ?? []
      // 索引也再看一眼：读的这段时间里别的标签页可能把它发出去了
      if (changed() || !hasStoredDraftImages(draftKey)) return []
      const valid = images.filter(
        (image) =>
          image &&
          typeof image.id === "string" &&
          typeof image.data === "string" &&
          image.data.length > 0 &&
          typeof image.mimeType === "string"
      )
      if (valid.length === 0) setIndexEntry(draftKey, null)
      return valid.map((image) => ({
        id: image.id,
        data: image.data,
        uri: typeof image.uri === "string" ? image.uri : null,
        name: typeof image.name === "string" ? image.name : "image",
        mimeType: image.mimeType,
      }))
    } catch {
      return []
    }
  })
}

/** 清掉这份草稿存下的图片。 */
export function clearDraftImages(draftKey: string): void {
  const store = backend()
  const had = hasStoredDraftImages(draftKey)
  bumpDraftRevision(draftKey)
  setIndexEntry(draftKey, null)
  if (!store || !had) return
  void enqueueWrite(draftKey, async () => {
    try {
      await store.delete(draftKey)
    } catch {
      /* 删不掉的留着，下次扫孤儿时再删 */
    }
  })
}

/** 把一份草稿存下的图片挪给另一份（关掉的草稿把内容交给补出来的草稿）。 */
export function moveDraftImages(fromKey: string, toKey: string): void {
  if (fromKey === toKey || !hasStoredDraftImages(fromKey)) return
  const store = backend()
  if (!store) return
  const size = readIndex()[fromKey] ?? 0
  bumpDraftRevision(fromKey)
  bumpDraftRevision(toKey)
  setIndexEntry(toKey, size)
  setIndexEntry(fromKey, null)
  void enqueueWrite([fromKey, toKey], async () => {
    try {
      const images = await store.get(fromKey)
      if (images && images.length > 0) {
        await store.put(toKey, images)
      } else if (readIndex()[toKey] === size) {
        setIndexEntry(toKey, null)
      }
      await store.delete(fromKey)
    } catch {
      /* 挪不过去：图片还在原 key 下，扫孤儿时清 */
    }
  })
}

/**
 * 索引里不属于任何活着的草稿的 key 清掉（标签崩了、旧版本留下的）。
 * `isLive` 判断一个草稿 key 还在不在用。
 */
export function sweepOrphanDraftImages(isLive: (draftKey: string) => boolean) {
  for (const key of Object.keys(readIndex())) {
    if (!isLive(key)) clearDraftImages(key)
  }
}
