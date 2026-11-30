import type { ContentBlock, ImageData, MessageTurn } from "@/lib/types"

/**
 * 会话图片按需加载（#1815）的前端小工具。
 *
 * 打开会话时请求带 `imagesByRef: true`，服务器把 base64 长度超过
 * `INLINE_IMAGE_MAX_B64_LEN` 的图换成「空 `data` + `image_id` + `byte_len`」，
 * 前端滚到眼前再按编号取。老服务器不认识这个开关，照旧内联（`data` 不为空、
 * 没有 `image_id`），前端照老样子直接显示。
 */

/** 和服务器（`conversation_images.rs`）一致：不超过这个长度的小图照旧内联。 */
export const INLINE_IMAGE_MAX_B64_LEN = 16 * 1024

/** 只有编号、还没带数据的图（按需加载模式下的大图）。 */
export interface ImageRefFields {
  data: string
  image_id?: string
  byte_len?: number
  conversation_id?: number
}

export function isImageRef(image: ImageRefFields): boolean {
  return !image.data && !!image.image_id
}

// ---- sha256（同步）：算出和服务器一样的 image_id -----------------------------

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

/** 文本按 UTF-8 编码后的 sha256，十六进制。 */
export function sha256Hex(text: string): string {
  const msg = new TextEncoder().encode(text)
  const bitLen = msg.length * 8
  const total = Math.ceil((msg.length + 9) / 64) * 64
  const buf = new Uint8Array(total)
  buf.set(msg)
  buf[msg.length] = 0x80
  const view = new DataView(buf.buffer)
  view.setUint32(total - 8, Math.floor(bitLen / 0x100000000))
  view.setUint32(total - 4, bitLen >>> 0)

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ])
  const w = new Uint32Array(64)
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4)
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15]
      const b = w[i - 2]
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3)
      const s1 =
        ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0
    }
    let [a, b, c, d, e, f, g, hh] = h
    for (let i = 0; i < 64; i++) {
      const s1 =
        ((e >>> 6) | (e << 26)) ^
        ((e >>> 11) | (e << 21)) ^
        ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const t1 = (hh + s1 + ch + K[i] + w[i]) | 0
      const s0 =
        ((a >>> 2) | (a << 30)) ^
        ((a >>> 13) | (a << 19)) ^
        ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (s0 + maj) | 0
      hh = g
      g = f
      f = e
      e = (d + t1) | 0
      d = c
      c = b
      b = a
      a = (t1 + t2) | 0
    }
    h[0] += a
    h[1] += b
    h[2] += c
    h[3] += d
    h[4] += e
    h[5] += f
    h[6] += g
    h[7] += hh
  }
  return Array.from(h, (x) => x.toString(16).padStart(8, "0")).join("")
}

/** 服务器给的图片编号：base64 文本 sha256 的前 16 位十六进制。 */
export function imageIdOf(data: string): string {
  return sha256Hex(data).slice(0, 16)
}

// 同一张大图会被反复算（每次重建前缀都比一遍），记住最近几张的结果。
const idMemo = new Map<string, string>()
const ID_MEMO_MAX = 32

/**
 * 一张图「是哪张」：只有编号的用编号；带数据的大图算出同样的编号（这样乐观
 * 消息、实时推送带数据的那份，和按需加载回来只带编号的那份能对上）；小图
 * 两边都内联，直接用数据。
 */
export function imageIdentity(image: ImageRefFields): string {
  if (image.image_id) return `id:${image.image_id}`
  const data = image.data
  if (data.length <= INLINE_IMAGE_MAX_B64_LEN) return `d:${data}`
  let id = idMemo.get(data)
  if (id === undefined) {
    id = imageIdOf(data)
    if (idMemo.size >= ID_MEMO_MAX) {
      const first = idMemo.keys().next().value
      if (first !== undefined) idMemo.delete(first)
    }
    idMemo.set(data, id)
  }
  return `id:${id}`
}

// ---- 响应里的图：标上是哪个会话的，按需取的时候用 ----------------------------

function forEachImage(
  turns: readonly MessageTurn[],
  visit: (image: ImageRefFields) => void
): void {
  for (const turn of turns) {
    for (const block of turn.blocks as ContentBlock[]) {
      if (block.type === "image") visit(block)
      else if (block.type === "image_generation" && block.image)
        visit(block.image)
      else if (block.type === "tool_result" && block.images)
        block.images.forEach((img: ImageData) => visit(img))
    }
  }
}

/**
 * 给刚取回来的响应里只带编号的图标上会话 id（就地改，响应是新解析出来的
 * 对象）：画图的组件不管挂在哪个面板下面，都能自己按编号去取。
 */
export function stampImageSource(
  turns: readonly MessageTurn[] | null | undefined,
  conversationId: number
): void {
  if (!turns) return
  forEachImage(turns, (image) => {
    if (isImageRef(image)) image.conversation_id = conversationId
  })
}

/** 这些轮次里有没有还没带数据、只有编号的图。 */
export function hasImageRefs(
  turns: readonly MessageTurn[] | null | undefined
): boolean {
  if (!turns) return false
  let found = false
  forEachImage(turns, (image) => {
    if (isImageRef(image)) found = true
  })
  return found
}

/** 占位框上显示的大小：`820 KB`、`1.4 MB`。 */
export function formatImageSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  const mb = bytes / (1024 * 1024)
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`
}
