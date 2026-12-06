// #2161 第 3 行：离线阅读用的本机缓存。
//
// 网页模式（浏览器、iOS 壳）下，每次成功拉到会话列表、打开一个会话拿到内容，
// 就在浏览器自带的本机数据库（IndexedDB）里存一份；断网时侧栏和会话从这里读。
//
// - 存什么：会话列表，加上最近打开过的 `OFFLINE_CACHE_MAX_CONVERSATIONS` 个会话
//   的内容（打开时从服务器拿到的那一段，不另外拉更早的消息）。图片只留占位，
//   不存原始数据；内容里碰巧带着登录令牌的整份不存。令牌、请求头从来不经过这里。
// - 上限：会话内容总共约 `OFFLINE_CACHE_MAX_BYTES`，超了或超过个数，按最久没
//   打开的先删。
// - 怎么分开：键前面是服务器地址（`getServerBaseUrl`）。前端拿不到「是哪个
//   员工」，所以只按服务器地址分（Cowork 一个员工一个地址）；IndexedDB 本身也
//   按来源隔开。
// - 什么时候清：退出登录时清掉这个服务器的全部缓存，清完（最多等
//   `OFFLINE_CACHE_PURGE_TIMEOUT_MS`）再跳走（#2660）。先同步打一个标记
//   （localStorage），超时没清完的，下次任何读写之前按标记先清。
// - 桌面 App 连本机后端、断网不影响，不存（`usesWebTransport`）。
//
// 读出来的东西只用于离线时显示，联网后由服务器的新数据整份替换（见
// conversation-runtime-store 的 `detailCachedAt`）。

import { isFetchNetworkError } from "@/lib/app-error"
import { getServerBaseUrl } from "@/lib/transport"
import { getCodegToken } from "@/lib/transport/web-auth"
import {
  getWebOfflineSnapshot,
  usesWebTransport,
} from "@/lib/transport/web-connection-store"
import type { DbConversationDetail, DbConversationSummary } from "@/lib/types"

/** 最多存几个会话的内容。 */
export const OFFLINE_CACHE_MAX_CONVERSATIONS = 20
/** 会话内容总共大约占多少（按字符数 × 2 估算，IndexedDB 存的是 UTF-16）。 */
export const OFFLINE_CACHE_MAX_BYTES = 50 * 1024 * 1024

/** 退出登录时同步打的标记：有它就先清掉这个服务器的缓存再读写。 */
const PURGE_MARKER_KEY = "codeg.offline_cache_purge"

const DB_NAME = "codeg-offline-cache"
const DB_VERSION = 1
const META_STORE = "meta"
const DATA_STORE = "data"

export interface OfflineCacheMeta {
  key: string
  /** 服务器地址。 */
  scope: string
  kind: "list" | "detail"
  /** 存的时间（毫秒）。会话内容每次打开都重存，所以它也是「最近打开」的时间。 */
  savedAt: number
  /** 估算的字节数。 */
  size: number
}

/** 存储后端：真实环境是 IndexedDB，测试里换成内存版。 */
export interface OfflineCacheBackend {
  listMeta(): Promise<OfflineCacheMeta[]>
  getPayload(key: string): Promise<string | undefined>
  put(meta: OfflineCacheMeta, payload: string): Promise<void>
  delete(keys: string[]): Promise<void>
}

/** 内存版后端（测试用）。 */
export function createMemoryOfflineCacheBackend(): OfflineCacheBackend & {
  dump(): Map<string, { meta: OfflineCacheMeta; payload: string }>
} {
  const rows = new Map<string, { meta: OfflineCacheMeta; payload: string }>()
  return {
    dump: () => rows,
    listMeta: async () => [...rows.values()].map((r) => ({ ...r.meta })),
    getPayload: async (key) => rows.get(key)?.payload,
    put: async (meta, payload) => {
      rows.set(meta.key, { meta: { ...meta }, payload })
    },
    delete: async (keys) => {
      for (const k of keys) rows.delete(k)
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

/**
 * IndexedDB 版后端。元数据（小）和内容（大）分两个表：淘汰时只读元数据，
 * 不把几十 MB 的内容全读出来。
 */
function createIndexedDbBackend(factory: IDBFactory): OfflineCacheBackend {
  let opening: Promise<IDBDatabase> | null = null
  const open = (): Promise<IDBDatabase> => {
    if (!opening) {
      opening = new Promise<IDBDatabase>((resolve, reject) => {
        const request = factory.open(DB_NAME, DB_VERSION)
        request.onupgradeneeded = () => {
          const db = request.result
          if (!db.objectStoreNames.contains(META_STORE)) {
            db.createObjectStore(META_STORE, { keyPath: "key" })
          }
          if (!db.objectStoreNames.contains(DATA_STORE)) {
            db.createObjectStore(DATA_STORE)
          }
        }
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
        request.onblocked = () => reject(new Error("offline cache blocked"))
      }).catch((err: unknown) => {
        // 打不开（隐私模式、配额被禁）就下次再试，不把失败记住。
        opening = null
        throw err
      })
    }
    return opening
  }
  return {
    async listMeta() {
      const db = await open()
      const tx = db.transaction(META_STORE, "readonly")
      return requestToPromise(
        tx.objectStore(META_STORE).getAll() as IDBRequest<OfflineCacheMeta[]>
      )
    },
    async getPayload(key) {
      const db = await open()
      const tx = db.transaction(DATA_STORE, "readonly")
      const value = await requestToPromise(tx.objectStore(DATA_STORE).get(key))
      return typeof value === "string" ? value : undefined
    },
    async put(meta, payload) {
      const db = await open()
      const tx = db.transaction([META_STORE, DATA_STORE], "readwrite")
      tx.objectStore(META_STORE).put(meta)
      tx.objectStore(DATA_STORE).put(payload, meta.key)
      await transactionDone(tx)
    },
    async delete(keys) {
      if (keys.length === 0) return
      const db = await open()
      const tx = db.transaction([META_STORE, DATA_STORE], "readwrite")
      for (const key of keys) {
        tx.objectStore(META_STORE).delete(key)
        tx.objectStore(DATA_STORE).delete(key)
      }
      await transactionDone(tx)
    },
  }
}

interface TestOverrides {
  backend: OfflineCacheBackend | null
  scope: string | null
  now: () => number
}

let testOverrides: TestOverrides | null = null
let defaultBackend: OfflineCacheBackend | null | undefined

/** 测试用：换后端、服务器地址和时钟；`backend: null` 恢复默认。 */
export function __setOfflineCacheForTests(options: {
  backend: OfflineCacheBackend | null
  scope?: string | null
  now?: () => number
}): void {
  testOverrides = options.backend
    ? {
        backend: options.backend,
        scope: options.scope ?? "https://server.example.test",
        now: options.now ?? Date.now,
      }
    : null
}

function backend(): OfflineCacheBackend | null {
  if (testOverrides) return testOverrides.backend
  // 缓存是锦上添花：判断不了环境（连接还造不出来之类）就当没有，不往外抛。
  try {
    if (typeof window === "undefined" || !usesWebTransport()) return null
    if (defaultBackend === undefined) {
      const factory =
        typeof indexedDB === "undefined"
          ? null
          : (indexedDB as IDBFactory | null)
      defaultBackend = factory ? createIndexedDbBackend(factory) : null
    }
    return defaultBackend
  } catch {
    return null
  }
}

function scope(): string {
  if (testOverrides) return testOverrides.scope ?? ""
  return getServerBaseUrl()
}

function now(): number {
  return testOverrides ? testOverrides.now() : Date.now()
}

// 键里用 \u0000 分隔：服务器地址里不会有它。
function listKey(s: string): string {
  return `${s}\u0000list`
}

function detailKey(s: string, conversationId: number): string {
  return `${s}\u0000detail\u0000${conversationId}`
}

function readPurgeMarker(): boolean {
  try {
    return localStorage.getItem(PURGE_MARKER_KEY) != null
  } catch {
    return false
  }
}

function dropPurgeMarker(): void {
  try {
    localStorage.removeItem(PURGE_MARKER_KEY)
  } catch {
    // 存不了标记的环境，下次照样先清一遍，无害。
  }
}

async function deleteScope(store: OfflineCacheBackend, s: string) {
  const metas = await store.listMeta()
  await store.delete(metas.filter((m) => m.scope === s).map((m) => m.key))
}

/** 退出登录留下的标记：先清掉这个服务器的缓存。 */
async function settlePendingPurge(store: OfflineCacheBackend): Promise<void> {
  if (!readPurgeMarker()) return
  await deleteScope(store, scope())
  dropPurgeMarker()
}

// 图片的原始数据不存（离线时显示占位）：既是图片块（`type: "image"`），又是
// 生成图片里的 `image`（ImageData），都是「有 data 字符串、有 mime_type」的对象。
function stripImageData(_key: string, value: unknown): unknown {
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as { data?: unknown }).data === "string" &&
    typeof (value as { mime_type?: unknown }).mime_type === "string"
  ) {
    return { ...(value as object), data: "" }
  }
  return value
}

/** 内容里碰巧带着当前登录令牌（比如用户把它贴进了对话）：整份不存。 */
function containsToken(payload: string): boolean {
  let token = ""
  try {
    token = getCodegToken()
  } catch {
    return false
  }
  return token.length >= 8 && payload.includes(token)
}

async function putEntry(
  kind: OfflineCacheMeta["kind"],
  key: string,
  value: unknown
): Promise<boolean> {
  const store = backend()
  if (!store) return false
  await settlePendingPurge(store)
  const payload = JSON.stringify(value, stripImageData)
  if (containsToken(payload)) return false
  await store.put(
    { key, scope: scope(), kind, savedAt: now(), size: payload.length * 2 },
    payload
  )
  return true
}

/** 超了个数或大小：按最久没打开的先删会话内容（列表不删）。 */
async function evictDetails(store: OfflineCacheBackend): Promise<void> {
  const metas = await store.listMeta()
  const details = metas
    .filter((m) => m.kind === "detail")
    .sort((a, b) => b.savedAt - a.savedAt)
  const drop: string[] = []
  const perScope = new Map<string, number>()
  let bytes = 0
  for (const meta of details) {
    const count = (perScope.get(meta.scope) ?? 0) + 1
    // 最新的一份总留着，哪怕它自己就超了大小。
    const keep =
      count <= OFFLINE_CACHE_MAX_CONVERSATIONS &&
      (bytes === 0 || bytes + meta.size <= OFFLINE_CACHE_MAX_BYTES)
    if (keep) {
      perScope.set(meta.scope, count)
      bytes += meta.size
    } else {
      drop.push(meta.key)
    }
  }
  await store.delete(drop)
}

async function readEntry<T>(
  key: string
): Promise<{ value: T; savedAt: number } | null> {
  const store = backend()
  if (!store) return null
  await settlePendingPurge(store)
  const metas = await store.listMeta()
  const meta = metas.find((m) => m.key === key)
  if (!meta) return null
  const payload = await store.getPayload(key)
  if (payload === undefined) return null
  return { value: JSON.parse(payload) as T, savedAt: meta.savedAt }
}

/**
 * 这次读取失败是不是因为离线：请求根本没到服务器（网络错误），或者网页连接
 * 已经在重连、浏览器报告没网。服务器回了错误（500 之类）不算，那时不拿本机的
 * 旧内容冒充「离线」。
 */
export function isOfflineFailure(error: unknown): boolean {
  if (isFetchNetworkError(error)) return true
  if (getWebOfflineSnapshot()) return true
  return typeof navigator !== "undefined" && navigator.onLine === false
}

/** 成功拉到会话列表后调：存一份。失败不影响调用方。 */
export async function saveConversationListToCache(
  list: DbConversationSummary[]
): Promise<void> {
  try {
    await putEntry("list", listKey(scope()), list)
  } catch (err) {
    console.warn("[offline-cache] save list failed:", err)
  }
}

/** 离线时读上次存的会话列表；没有返回 null。 */
export async function loadConversationListFromCache(): Promise<{
  conversations: DbConversationSummary[]
  savedAt: number
} | null> {
  try {
    const got = await readEntry<DbConversationSummary[]>(listKey(scope()))
    if (!got || !Array.isArray(got.value)) return null
    return { conversations: got.value, savedAt: got.savedAt }
  } catch (err) {
    console.warn("[offline-cache] load list failed:", err)
    return null
  }
}

/** 打开一个会话、拿到内容后调：存一份，再按上限淘汰。 */
export async function saveConversationDetailToCache(
  conversationId: number,
  detail: DbConversationDetail
): Promise<void> {
  if (!Number.isFinite(conversationId) || conversationId <= 0) return
  try {
    const stored = await putEntry(
      "detail",
      detailKey(scope(), conversationId),
      detail
    )
    const store = backend()
    if (stored && store) await evictDetails(store)
  } catch (err) {
    console.warn("[offline-cache] save conversation failed:", err)
  }
}

/** 离线时读一个会话存过的内容；没存过返回 null。 */
export async function loadConversationDetailFromCache(
  conversationId: number
): Promise<{ detail: DbConversationDetail; savedAt: number } | null> {
  if (!Number.isFinite(conversationId) || conversationId <= 0) return null
  try {
    const got = await readEntry<DbConversationDetail>(
      detailKey(scope(), conversationId)
    )
    if (!got || !got.value || !Array.isArray(got.value.turns)) return null
    return { detail: got.value, savedAt: got.savedAt }
  } catch (err) {
    console.warn("[offline-cache] load conversation failed:", err)
    return null
  }
}

/** 清掉这台设备上这个服务器的全部缓存。 */
export async function clearOfflineCacheForServer(): Promise<void> {
  const store = backend()
  if (!store) return
  try {
    await deleteScope(store, scope())
    dropPurgeMarker()
  } catch (err) {
    console.warn("[offline-cache] clear failed:", err)
  }
}

/**
 * 退出登录时同步调：打上标记，再开始异步清。页面随即跳走、清没做完也不要紧，
 * 下次任何读写之前会按标记先清掉。
 */
export function markOfflineCachePurge(): void {
  try {
    localStorage.setItem(PURGE_MARKER_KEY, "1")
  } catch {
    // 写不了标记就只靠下面的异步清。
  }
  void clearOfflineCacheForServer()
}

/** 退出登录时最多等清缓存多久（毫秒），超时照样跳走、靠标记兜底。 */
export const OFFLINE_CACHE_PURGE_TIMEOUT_MS = 1500

/**
 * 退出登录、页面要跳走前调（#2660）：同步打上标记，再等清除做完，最多等
 * `timeoutMs`。页面一跳走，没做完的 IndexedDB 删除会被浏览器中止，而退出后
 * 一般不会再回到这个员工的地址，标记兜不了底，所以要等。超时或出错都正常
 * 返回，标记留着，下次打开这个页面时先清。
 */
export function purgeOfflineCacheBeforeLeave(
  timeoutMs: number = OFFLINE_CACHE_PURGE_TIMEOUT_MS
): Promise<void> {
  try {
    localStorage.setItem(PURGE_MARKER_KEY, "1")
  } catch {
    // 写不了标记就只靠下面的清除。
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs)
  })
  return Promise.race([clearOfflineCacheForServer(), timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}
