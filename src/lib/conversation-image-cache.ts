import { getConversationImage } from "@/lib/api"
import { isImageRef, type ImageRefFields } from "@/lib/image-ref"

/**
 * 会话图片按需加载（#1815）的前端缓存：按（会话 id，image_id）记住取回来的
 * 图，总共不超过 `MAX_CACHE_BYTES`（最久没用的先丢）；同一张图同时只发一次
 * 请求；同时进行的请求最多 `MAX_CONCURRENT` 个，多出来的排队。
 */

export const MAX_CACHE_BYTES = 64 * 1024 * 1024
export const MAX_CONCURRENT = 3

export interface LoadedImage {
  data: string
  mime_type: string
}

const cache = new Map<string, LoadedImage>()
let cachedBytes = 0
const inflight = new Map<string, Promise<LoadedImage>>()
const waiting: Array<() => void> = []
let active = 0
// 新取回一张图时通知的订阅者（#1953）：下载、复制、放大顺带取回的图，
// 已经画成占位框、失败格的那几格据此重新渲染成图。
const listeners = new Set<(key: string) => void>()

function keyOf(conversationId: number, imageId: string): string {
  return `${conversationId}:${imageId}`
}

function costOf(image: LoadedImage): number {
  return image.data.length + image.mime_type.length
}

function remember(key: string, image: LoadedImage): void {
  const cost = costOf(image)
  if (cost > MAX_CACHE_BYTES) return
  const old = cache.get(key)
  if (old) {
    cache.delete(key)
    cachedBytes -= costOf(old)
  }
  while (cachedBytes + cost > MAX_CACHE_BYTES && cache.size > 0) {
    const oldest = cache.keys().next().value as string
    cachedBytes -= costOf(cache.get(oldest)!)
    cache.delete(oldest)
  }
  cache.set(key, image)
  cachedBytes += cost
  for (const listener of [...listeners]) listener(key)
}

/**
 * 订阅「又取回一张图」：回调收到（会话 id:image_id）。只在新图写进缓存时
 * 通知，挤掉旧图、取失败都不通知。返回退订函数。
 */
export function subscribeConversationImages(
  listener: (key: string) => void
): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 已经取回来的图（顺带标成最近用过）；没有给 null，不发请求。 */
export function peekConversationImage(
  conversationId: number,
  imageId: string
): LoadedImage | null {
  const key = keyOf(conversationId, imageId)
  const hit = cache.get(key)
  if (!hit) return null
  cache.delete(key)
  cache.set(key, hit)
  return hit
}

async function withSlot<T>(run: () => Promise<T>): Promise<T> {
  // 满了就排队；轮到时名额是前一个直接交过来的（`active` 不变），免得交接
  // 的空档里被新来的插队，超过上限。
  if (active >= MAX_CONCURRENT) {
    await new Promise<void>((resolve) => waiting.push(resolve))
  } else {
    active += 1
  }
  try {
    return await run()
  } finally {
    const next = waiting.shift()
    if (next) next()
    else active -= 1
  }
}

/**
 * 取一张图：缓存里有直接给；同一张正在取的跟着等那一次；都没有才排队发请求。
 * 失败不进缓存，下次（重试）重新请求。
 */
export function loadConversationImage(
  conversationId: number,
  imageId: string
): Promise<LoadedImage> {
  const hit = peekConversationImage(conversationId, imageId)
  if (hit) return Promise.resolve(hit)
  const key = keyOf(conversationId, imageId)
  const pending = inflight.get(key)
  if (pending) return pending
  const request = withSlot(async () => {
    const res = await getConversationImage(conversationId, imageId)
    return { data: res.data, mime_type: res.mimeType }
  })
    .then((image) => {
      remember(key, image)
      return image
    })
    .finally(() => {
      inflight.delete(key)
    })
  inflight.set(key, request)
  return request
}

/**
 * 一张图的数据：带着数据的（老服务器内联的、小图、刚发的、实时推送的）直接
 * 给；只有编号的先取回来。复制、下载、放大、重发都走这里，不会拿空数据去用。
 */
export async function resolveImageData(
  image: ImageRefFields & { mime_type: string }
): Promise<LoadedImage> {
  if (!isImageRef(image))
    return { data: image.data, mime_type: image.mime_type }
  if (image.conversation_id == null) {
    throw new Error("image is not loaded and has no conversation to load from")
  }
  const loaded = await loadConversationImage(
    image.conversation_id,
    image.image_id!
  )
  return { data: loaded.data, mime_type: loaded.mime_type || image.mime_type }
}

/** 测试用：清空缓存和排队。 */
export function resetConversationImageCacheForTests(): void {
  cache.clear()
  cachedBytes = 0
  inflight.clear()
  waiting.length = 0
  active = 0
  listeners.clear()
}
