// 编辑中的排队消息：那条留在服务端先不发，改到一半的字按条目编号存进这台浏览器。
// 刷新、关标签、直接去改另一条以后，点「接着改」就回来；换一台设备看到的是原话。
//
// 输入框（`MessageInput`）知道现在的内容，排队区（`useMessageQueue`）知道是哪条、
// 什么时候开始和结束，两边隔着好几层组件，在这里按条目编号碰头。

import type { PromptDraft, PromptInputBlock } from "@/lib/types"
import { getActiveRemoteConnectionId } from "@/lib/transport"
import { randomUUID } from "@/lib/utils"

/** 改过的内容没收：那条在别处先改掉、发走或删了。存下来的是这句中文，显示时按
 *  界面语言写（见 `message-queue-display.tsx`）。 */
export const EDITED_ELSEWHERE_MESSAGE =
  "这条在别处改过或发走了，这里改的这份没有发出去。"

/** 服务端的失败种类是不是「编辑中」（`EDITING_FAILURE_KIND`；原来就失败的后面还
 *  跟着原来的种类）：不是失败，是没改完、先停着。 */
export function isQueueEditKind(kind: string | null | undefined): boolean {
  return kind === "editing" || kind?.startsWith("editing:") === true
}

/** 改着的页面有动静时，最多隔这么久向服务端报一次「还在改」（服务端两分钟没收到
 *  就当走开了，`EDIT_AWAY_AFTER`）。 */
export const EDIT_RENEW_MS = 30_000

/** 存着的那份这么久没动、那条又已经不在编辑中，才当成没人要的交还给用户：别的
 *  标签页可能正改着，只是一时没打字。 */
export const EDIT_ABANDONED_MS = 120_000

/** 排队区变了以后等这么久再看有没有没人要的：保存、照原样发的那个标签页要等请求
 *  回来才清掉存着的那份。 */
export const EDIT_SETTLE_MS = 3_000

/** 存着的那份最多留多久：会话删掉以后没有别的时候能清。 */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

const PREFIX = "cowork:queue-edit:v1"

/** 一条改到一半的排队消息。 */
export interface QueueEditProgress {
  itemId: string
  conversationId: number
  modeId: string | null
  /** 开始改时服务端那条内容的指纹；还没问到就关了页面的是 `null`。 */
  base: string | null
  draft: PromptDraft
  /** 最后一次改动的时间（毫秒）。 */
  at: number
  /** 上次保存没存上的原因。 */
  error?: string
}

function scopePrefix(): string {
  const remoteId = getActiveRemoteConnectionId()
  return `${PREFIX}:${remoteId == null ? "local" : `remote-${remoteId}`}:`
}

function store(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

function parse(raw: string | null, itemId: string): QueueEditProgress | null {
  if (!raw) return null
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (!value || typeof value !== "object") return null
  const v = value as Partial<QueueEditProgress>
  if (
    typeof v.conversationId !== "number" ||
    typeof v.at !== "number" ||
    typeof v.draft?.displayText !== "string" ||
    !Array.isArray(v.draft.blocks)
  )
    return null
  return {
    itemId,
    conversationId: v.conversationId,
    modeId: typeof v.modeId === "string" ? v.modeId : null,
    base: typeof v.base === "string" ? v.base : null,
    draft: v.draft,
    at: v.at,
    ...(typeof v.error === "string" ? { error: v.error } : {}),
  }
}

/** 去掉已经在服务端的图片的字节（有 `file://` 引用就够了），只比对、存引用。 */
function withoutStoredBytes(blocks: PromptInputBlock[]): PromptInputBlock[] {
  return blocks.map((block) => {
    if (block.type === "image" && block.uri?.startsWith("file://"))
      return { ...block, data: "" }
    if (
      block.type === "resource" &&
      block.blob &&
      block.mime_type?.startsWith("image/") &&
      block.uri.startsWith("file://")
    )
      return { ...block, blob: "" }
    return block
  })
}

export function readQueueEdit(itemId: string): QueueEditProgress | null {
  try {
    return parse(store()?.getItem(scopePrefix() + itemId) ?? null, itemId)
  } catch {
    return null
  }
}

export function writeQueueEdit(progress: QueueEditProgress): void {
  const key = scopePrefix() + progress.itemId
  const blocks = withoutStoredBytes(progress.draft.blocks)
  const save = (kept: PromptInputBlock[]) =>
    store()?.setItem(
      key,
      JSON.stringify({
        ...progress,
        draft: { ...progress.draft, blocks: kept },
      })
    )
  try {
    save(blocks)
  } catch {
    // 放不下（贴了大图）：至少把字留住
    try {
      save(blocks.filter((block) => block.type !== "image"))
    } catch {
      // 浏览器不给存：只剩输入框里这一份
    }
  }
}

export function clearQueueEdit(itemId: string): void {
  try {
    store()?.removeItem(scopePrefix() + itemId)
  } catch {
    // 删不掉就留着，过期再清
  }
}

/** 会话 `conversationId` 存着的几条；顺手清掉过期的。 */
export function listQueueEdits(conversationId: number): QueueEditProgress[] {
  const storage = store()
  if (!storage) return []
  const prefix = scopePrefix()
  const found: QueueEditProgress[] = []
  try {
    const keys = Array.from({ length: storage.length }, (_, i) =>
      storage.key(i)
    )
    for (const key of keys) {
      if (!key?.startsWith(prefix)) continue
      const itemId = key.slice(prefix.length)
      const progress = parse(storage.getItem(key), itemId)
      if (!progress || Date.now() - progress.at > MAX_AGE_MS)
        storage.removeItem(key)
      else if (progress.conversationId === conversationId) found.push(progress)
    }
  } catch {
    // 读不了就当没有
  }
  return found
}

// ── 这个页面正在改的那几条 ──

interface LiveEdit {
  conversationId: number
  modeId: string | null
  base: string | null
  /** 点开时已经存着的那份：取消、改回原样时放回它。 */
  opened: QueueEditProgress | null
  /** 输入框；还没放好内容、已经卸掉的是 `null`，用 `changed`。 */
  composer: QueueEditComposer | null
  /** 刚放进输入框时的样子，还没放好是 `null`。 */
  baseline: string | null
  changed: boolean
  /** 打字以后防抖的那次保存。 */
  timer?: ReturnType<typeof setTimeout>
  /** 别处这一会儿也在改，还没告诉用户。 */
  elsewhere: boolean
}

/** 正拿来改这条的输入框。 */
export interface QueueEditComposer {
  /** 现在的内容，空的是 `null`；编辑器不在、读不到是 `undefined`。 */
  read: () => PromptDraft | null | undefined
  /** 告诉用户别处也在改这条。 */
  warnElsewhere: () => void
}

const live = new Map<string, LiveEdit>()
let landsOnPageHide = false

function sameShape(draft: PromptDraft | null): string {
  return JSON.stringify(draft && withoutStoredBytes(draft.blocks))
}

/** 开始改这条：之后输入框里的改动会存下来。返回上次改到一半的那份（没有是 `null`）。 */
export function openQueueEdit(
  itemId: string,
  conversationId: number,
  modeId: string | null
): QueueEditProgress | null {
  const opened = readQueueEdit(itemId)
  live.set(itemId, {
    conversationId,
    modeId,
    base: opened?.base ?? null,
    opened,
    composer: null,
    baseline: null,
    changed: false,
    elsewhere: false,
  })
  if (!landsOnPageHide && typeof window !== "undefined") {
    landsOnPageHide = true
    // 刚打的字还在防抖里就刷新、关标签
    window.addEventListener("pagehide", () => {
      for (const id of live.keys()) landQueueEdit(id)
    })
  }
  return opened
}

/** 服务端答了这条内容的指纹。接着改上次那份的，用那份自己的：期间那条在别处改过，
 *  保存时就认得出来，不会盖掉。返回保存、取消时该带的指纹。 */
export function setQueueEditBase(itemId: string, base: string): string {
  const edit = live.get(itemId)
  if (!edit) return base
  edit.base ??= base
  return edit.base
}

/** 服务端说别处这一会儿也在改这条。 */
export function warnQueueEditElsewhere(itemId: string): void {
  const edit = live.get(itemId)
  if (!edit) return
  if (edit.composer) edit.composer.warnElsewhere()
  else edit.elsewhere = true
}

/** 输入框放好这条的内容以后登记；返回的函数在换一条、卸掉时调，先把改动存下。 */
export function attachQueueEditComposer(
  itemId: string,
  composer: QueueEditComposer
): () => void {
  const edit = live.get(itemId)
  if (!edit) return () => {}
  edit.composer = composer
  const shown = composer.read()
  if (shown !== undefined) edit.baseline ??= sameShape(shown)
  if (edit.elsewhere) {
    edit.elsewhere = false
    composer.warnElsewhere()
  }
  return () => {
    landQueueEdit(itemId)
    if (edit.composer === composer) edit.composer = null
  }
}

/** 输入框里的内容变了：稍后存下。 */
export function touchQueueEdit(itemId: string): void {
  const edit = live.get(itemId)
  if (!edit) return
  clearTimeout(edit.timer)
  edit.timer = setTimeout(() => landQueueEdit(itemId), 300)
}

/** 把输入框里现在的内容存下，返回和点开时比动过没有。没动过、删光了的不存，
 *  留着点开前的那份。 */
export function landQueueEdit(itemId: string): boolean {
  const edit = live.get(itemId)
  if (!edit) return false
  const draft = edit.composer?.read()
  // 读不到不等于删光了：别动存着的
  if (draft === undefined) return edit.changed
  edit.changed = sameShape(draft) !== edit.baseline
  if (edit.changed && draft) {
    const { conversationId, modeId, base } = edit
    writeQueueEdit({
      itemId,
      conversationId,
      modeId,
      base,
      draft,
      at: Date.now(),
    })
  } else restoreOpened(itemId, edit)
  return edit.changed
}

function restoreOpened(itemId: string, edit: LiveEdit): void {
  if (edit.opened) writeQueueEdit(edit.opened)
  else clearQueueEdit(itemId)
}

/** 这个页面不改这条了。`keep`：改到一半的字留着，给下次「接着改」；不留的回到
 *  点开之前。 */
export function closeQueueEdit(itemId: string, keep: boolean): void {
  const edit = live.get(itemId)
  if (!edit) return
  clearTimeout(edit.timer)
  live.delete(itemId)
  if (!keep) restoreOpened(itemId, edit)
}

/** 这个页面正在改这条。 */
export function isQueueEditLive(itemId: string): boolean {
  return live.has(itemId)
}

let editor: string | null = null
const EDITOR_KEY = "cowork:queue-editor"

/** 这个标签页的编号：告诉服务端是谁在改。刷新以后还是它，不会把自己当成「别处」。 */
export function queueEditorId(): string {
  if (editor) return editor
  let id: string | null = null
  try {
    id = window.sessionStorage.getItem(EDITOR_KEY)
  } catch {
    // 不给存：这次打开期间用同一个
  }
  if (!id) {
    id = randomUUID()
    try {
      window.sessionStorage.setItem(EDITOR_KEY, id)
    } catch {
      // 同上
    }
  }
  editor = id
  return id
}
