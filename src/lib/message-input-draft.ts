"use client"

import type { JSONContent } from "@tiptap/core"

import { sanitizeComposerDraftDoc } from "./composer-draft-sanitize"
import {
  moveDraftImages,
  subscribeDraftImageIndex,
  sweepOrphanDraftImages,
} from "./draft-images"

interface PersistedDraftState {
  text: string
}

/** v2 draft payload: the composer's Tiptap document (preserves reference badges,
 *  which a Markdown round-trip would downgrade to plain links). */
interface PersistedDraftStateV2 {
  doc: JSONContent
}

const STORAGE_PREFIX = "codeg:message-input-draft:v1"
const STORAGE_PREFIX_V2 = "codeg:message-input-draft:v2"
const draftTextCache = new Map<string, string>()
const draftDocCache = new Map<string, JSONContent>()
const pendingPersistDrafts = new Map<string, string>()
const pendingPersistDocs = new Map<string, JSONContent>()
let idlePersistHandle: number | null = null
let persistenceListenersBound = false

/**
 * #2047：草稿存储的变更通知。侧栏「未发送的草稿」那一行按存下的草稿列出来，
 * 标签和当前标签都没变（留在原草稿里把字删光、再打字）时也要跟着更新，靠订阅
 * 这里。版本号在微任务里才加、通知也在那时发：读草稿时可能顺手把防抖里的保存
 * 落下来（`flushPendingDraftSave`），那时可能正在渲染，不能同步通知。
 */
let draftChangeVersion = 0
let draftChangeScheduled = false
const draftChangeListeners = new Set<() => void>()

function notifyDraftChanged(): void {
  if (draftChangeScheduled) return
  draftChangeScheduled = true
  queueMicrotask(() => {
    draftChangeScheduled = false
    draftChangeVersion += 1
    for (const listener of Array.from(draftChangeListeners)) listener()
  })
}

// #2093：草稿存下的图片有了、没了，侧栏「未发送的草稿」那一行也跟着变
subscribeDraftImageIndex(notifyDraftChanged)

/** 订阅草稿的变化（存、清、输入框报的未存内容），返回退订函数。 */
export function subscribeDraftChanges(listener: () => void): () => void {
  draftChangeListeners.add(listener)
  return () => {
    draftChangeListeners.delete(listener)
  }
}

/** 草稿变化的版本号，每批变化加一；给 `useSyncExternalStore` 当快照。 */
export function getDraftChangeVersion(): number {
  return draftChangeVersion
}

function storageKeyForDraftKey(draftKey: string): string {
  return `${STORAGE_PREFIX}:${draftKey}`
}

function storageKeyForDraftKeyV2(draftKey: string): string {
  return `${STORAGE_PREFIX_V2}:${draftKey}`
}

/** A persisted v2 payload's `doc` is only trusted when it is a ProseMirror doc
 *  root (a non-array object whose `type` is "doc"); anything else (corrupt or
 *  partial payload, array, …) is rejected so we fall back to v1 / null rather
 *  than hand garbage to the editor. */
function isTiptapDoc(value: unknown): value is JSONContent {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { type?: unknown }).type === "doc"
  )
}

function flushPendingDraftPersistence(): void {
  if (typeof window === "undefined") return
  if (pendingPersistDrafts.size === 0 && pendingPersistDocs.size === 0) {
    idlePersistHandle = null
    return
  }

  const textEntries = Array.from(pendingPersistDrafts.entries())
  pendingPersistDrafts.clear()
  const docEntries = Array.from(pendingPersistDocs.entries())
  pendingPersistDocs.clear()
  idlePersistHandle = null

  for (const [draftKey, text] of textEntries) {
    try {
      localStorage.setItem(
        storageKeyForDraftKey(draftKey),
        JSON.stringify({ text })
      )
    } catch {
      // Ignore storage quota/permission failures.
    }
  }
  for (const [draftKey, doc] of docEntries) {
    let persisted = false
    try {
      localStorage.setItem(
        storageKeyForDraftKeyV2(draftKey),
        JSON.stringify({ doc } satisfies PersistedDraftStateV2)
      )
      persisted = true
    } catch {
      // Keep the legacy v1 draft as a fallback when the v2 write fails
      // (quota / permission / serialization), so the draft is not lost.
    }
    // Only retire the legacy v1 draft once the v2 document is durably written.
    if (persisted) clearMessageInputDraft(draftKey)
  }
}

function cancelScheduledDraftPersistence(): void {
  if (typeof window === "undefined") return
  if (idlePersistHandle == null) return
  if ("cancelIdleCallback" in window) {
    window.cancelIdleCallback(idlePersistHandle)
  }
  idlePersistHandle = null
}

function ensurePersistenceListeners(): void {
  if (typeof window === "undefined") return
  if (persistenceListenersBound) return
  persistenceListenersBound = true

  const flushNow = () => {
    // 先把输入框还在 300ms 防抖里的保存做掉，刷新、关页前刚打的字才不会丢。
    // 两层都先拷一份再遍历（flush 里会注销自己）；一个出错不影响别的。
    for (const flushers of Array.from(pendingDraftSaveFlushers.values())) {
      for (const flush of Array.from(flushers.values())) {
        try {
          flush()
        } catch {
          // 单个输入框落盘失败不挡别的输入框
        }
      }
    }
    cancelScheduledDraftPersistence()
    flushPendingDraftPersistence()
  }

  window.addEventListener("pagehide", flushNow)
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      flushNow()
    }
  })
}

function scheduleDraftPersistence(): void {
  if (typeof window === "undefined") return
  if (idlePersistHandle != null) return

  ensurePersistenceListeners()
  if ("requestIdleCallback" in window) {
    idlePersistHandle = window.requestIdleCallback(() => {
      flushPendingDraftPersistence()
    })
    return
  }

  // Fallback for runtimes without requestIdleCallback.
  flushPendingDraftPersistence()
}

export function buildConversationDraftStorageKey(
  conversationId: number
): string {
  return `conv:${conversationId}`
}

/** Draft key prefix for an unbound (new-conversation) tab. Split groups each own
 *  their own draft tab, so the composer text is keyed PER TAB — the old shared
 *  `"new"` key made two groups' drafts overwrite each other. Draft tab ids
 *  survive a restart (they ride the group blob), so the text comes back with the
 *  tab. See {@link LEGACY_NEW_CONVERSATION_DRAFT_KEY} for the one-time handover. */
const NEW_CONVERSATION_DRAFT_PREFIX = "draft:"

/** The pre-per-tab shared key, adopted once by the first draft tab that finds
 *  no draft of its own (see {@link adoptLegacyNewConversationDraft}). */
export const LEGACY_NEW_CONVERSATION_DRAFT_KEY = "new"

export function buildNewConversationDraftStorageKey(tabId: string): string {
  return `${NEW_CONVERSATION_DRAFT_PREFIX}${tabId}`
}

/** Move a draft (v1 text + v2 doc + caches) from one key to another, e.g. when a
 *  closing draft tab hands its unsent text to the replacement draft. No-op when
 *  the source has nothing. */
export function moveMessageInputDraft(fromKey: string, toKey: string): void {
  if (fromKey === toKey) return
  // #2093：存下的图片也跟过去（只有图片、没有字的草稿也算）
  moveDraftImages(fromKey, toKey)
  const loaded = loadMessageInputDraftV2(fromKey)
  if (!loaded) return
  if (loaded.kind === "doc") {
    saveMessageInputDraftV2(toKey, loaded.doc)
  } else {
    saveMessageInputDraft(toKey, loaded.markdown)
  }
  clearMessageInputDraftV2(fromKey)
}

/**
 * #2450：新建会话建好、标签绑上会话时，把草稿标签那份草稿交给会话的 key。
 * 回车发出第一条到会话建好之间，用户还在首屏的输入框里接着打字，这些字可能
 * 还在防抖里没存：先把它落下来，再搬过去。首屏的输入框随后换成会话里的输入
 * 框，新输入框按会话的 key 读草稿，刚打的字就跟过去了。
 */
export function handOverNewConversationDraft(
  tabId: string,
  conversationId: number
): void {
  const fromKey = buildNewConversationDraftStorageKey(tabId)
  flushPendingDraftSave(fromKey)
  moveMessageInputDraft(
    fromKey,
    buildConversationDraftStorageKey(conversationId)
  )
  clearMessageInputDraftV2(fromKey)
}

let legacyDraftAdopted = false

/** One-shot migration: hand the pre-per-tab shared draft to the first draft tab
 *  that has none of its own, so an in-flight draft is not stranded by the
 *  upgrade. A draft tab that already carries its own text passes without
 *  consuming the handover (the next empty one takes it); once there is nothing
 *  left to hand over, the whole path retires for the session. */
export function adoptLegacyNewConversationDraft(toKey: string): void {
  if (legacyDraftAdopted) return
  if (!loadMessageInputDraftV2(LEGACY_NEW_CONVERSATION_DRAFT_KEY)) {
    legacyDraftAdopted = true
    return
  }
  if (loadMessageInputDraftV2(toKey)) return
  legacyDraftAdopted = true
  moveMessageInputDraft(LEGACY_NEW_CONVERSATION_DRAFT_KEY, toKey)
}

/** Test seam: re-arms the one-shot legacy adoption. */
export function resetLegacyDraftAdoptionForTests(): void {
  legacyDraftAdopted = false
}

/**
 * Drop persisted per-tab drafts whose tab no longer exists — a crash (or an
 * older build) can leave keys behind that nothing will ever clear. Scheduled on
 * idle and run once per launch by the tab store, right after hydration.
 *
 * The live set is a THUNK, read when the sweep actually runs: idle can land well
 * after the call, and a draft created in between (post-hydration recovery, the
 * user hitting "+") would otherwise look orphaned and lose its text.
 */
export function sweepOrphanDraftKeys(
  getLiveDraftTabIds: () => Set<string>
): void {
  if (typeof window === "undefined") return
  const run = () => {
    const liveDraftTabIds = getLiveDraftTabIds()
    // Track both halves: the storage key to remove and the draft key whose
    // caches must go with it (they can't be derived from each other by string
    // search — the storage prefix itself contains "draft:").
    const stale: { storageKey: string; draftKey: string }[] = []
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i)
        if (!key) continue
        for (const prefix of [STORAGE_PREFIX, STORAGE_PREFIX_V2]) {
          const head = `${prefix}:${NEW_CONVERSATION_DRAFT_PREFIX}`
          if (!key.startsWith(head)) continue
          const tabId = key.slice(head.length)
          if (liveDraftTabIds.has(tabId)) continue
          stale.push({
            storageKey: key,
            draftKey: buildNewConversationDraftStorageKey(tabId),
          })
        }
      }
      for (const { storageKey } of stale) localStorage.removeItem(storageKey)
    } catch {
      /* ignore storage access failures */
    }
    for (const { draftKey } of stale) {
      draftTextCache.delete(draftKey)
      draftDocCache.delete(draftKey)
      pendingPersistDrafts.delete(draftKey)
      pendingPersistDocs.delete(draftKey)
    }
    if (stale.length > 0) notifyDraftChanged()
    // #2093：存下的图片按同样的规则扫（只管新会话草稿的 key）
    sweepOrphanDraftImages(
      (draftKey) =>
        !draftKey.startsWith(NEW_CONVERSATION_DRAFT_PREFIX) ||
        liveDraftTabIds.has(
          draftKey.slice(NEW_CONVERSATION_DRAFT_PREFIX.length)
        )
    )
  }
  if ("requestIdleCallback" in window) {
    window.requestIdleCallback(() => run())
    return
  }
  run()
}

export function loadMessageInputDraft(draftKey: string): string | null {
  const cached = draftTextCache.get(draftKey)
  if (typeof cached === "string") return cached
  if (typeof window === "undefined") return null

  try {
    const raw = localStorage.getItem(storageKeyForDraftKey(draftKey))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<PersistedDraftState>
    if (typeof parsed.text !== "string") return null
    draftTextCache.set(draftKey, parsed.text)
    return parsed.text
  } catch {
    return null
  }
}

export function saveMessageInputDraft(draftKey: string, text: string): void {
  if (text.length === 0) {
    clearMessageInputDraft(draftKey)
    return
  }

  if (draftTextCache.get(draftKey) === text) return
  draftTextCache.set(draftKey, text)
  notifyDraftChanged()
  if (typeof window === "undefined") return

  pendingPersistDrafts.set(draftKey, text)
  scheduleDraftPersistence()
}

export function clearMessageInputDraft(draftKey: string): void {
  draftTextCache.delete(draftKey)
  pendingPersistDrafts.delete(draftKey)
  notifyDraftChanged()
  if (typeof window === "undefined") return

  try {
    localStorage.removeItem(storageKeyForDraftKey(draftKey))
  } catch {
    /* ignore */
  }
}

/**
 * Result of loading a v2 draft: a parsed composer document, a legacy v1 Markdown
 * string to hydrate via `setText` (migration), or null when no draft exists.
 */
export type LoadedDraftV2 =
  | { kind: "doc"; doc: JSONContent }
  | { kind: "legacyMarkdown"; markdown: string }
  | null

/**
 * Load the persisted composer draft for a key. Prefers the v2 document; falls
 * back to a v1 text draft (returned as `legacyMarkdown` for the host to hydrate
 * as Markdown), or null. The v1 draft is left in place on read — it is only
 * cleared once a v2 document is actually saved ({@link saveMessageInputDraftV2}),
 * so an unedited migration is never lost.
 */
export function loadMessageInputDraftV2(draftKey: string): LoadedDraftV2 {
  const cached = draftDocCache.get(draftKey)
  if (cached) return { kind: "doc", doc: cached }

  if (typeof window !== "undefined") {
    try {
      const raw = localStorage.getItem(storageKeyForDraftKeyV2(draftKey))
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedDraftStateV2>
        if (isTiptapDoc(parsed?.doc)) {
          // Down-migrate a draft saved by the old rich-text composer: a stale
          // heading/list/codeBlock/mark would otherwise make `setContent`
          // silently discard the WHOLE doc (losing the user's text and badges).
          // A draft already in the plain-text schema passes through untouched.
          const doc = sanitizeComposerDraftDoc(parsed.doc)
          draftDocCache.set(draftKey, doc)
          return { kind: "doc", doc }
        }
      }
    } catch {
      // Fall through to the legacy v1 draft.
    }
  }

  const legacy = loadMessageInputDraft(draftKey)
  if (legacy != null && legacy.length > 0) {
    return { kind: "legacyMarkdown", markdown: legacy }
  }
  return null
}

/**
 * Persist the composer document for a key (v2). The host calls this only for a
 * non-empty document and {@link clearMessageInputDraftV2} otherwise. The in-memory
 * `draftDocCache` makes the v2 document win immediately; any legacy v1 text draft
 * is only removed once the v2 write is durably flushed (see the flush path), so a
 * deferred write that later fails cannot lose the draft.
 */
export function saveMessageInputDraftV2(
  draftKey: string,
  doc: JSONContent
): void {
  draftDocCache.set(draftKey, doc)
  notifyDraftChanged()
  if (typeof window === "undefined") return

  pendingPersistDocs.set(draftKey, doc)
  scheduleDraftPersistence()
}

export function clearMessageInputDraftV2(draftKey: string): void {
  draftDocCache.delete(draftKey)
  pendingPersistDocs.delete(draftKey)
  notifyDraftChanged()
  // Also drop any legacy v1 draft so a cleared composer stays cleared.
  clearMessageInputDraft(draftKey)
  if (typeof window === "undefined") return

  try {
    localStorage.removeItem(storageKeyForDraftKeyV2(draftKey))
  } catch {
    /* ignore */
  }
}

/** 草稿开头的字，给侧栏「未发送的草稿」那一行当预览（#1639）：文字、引用
 *  标签按顺序连起来，换行和段落都当一个空格。没存下字（只有图片，或者还在
 *  保存的防抖里）时是空字符串。 */
export function loadDraftPreviewText(draftKey: string, maxLength = 80): string {
  const loaded = loadMessageInputDraftV2(draftKey)
  if (!loaded) return ""
  let text: string
  if (loaded.kind === "legacyMarkdown") {
    text = loaded.markdown
  } else {
    const parts: string[] = []
    const walk = (node: JSONContent) => {
      if (typeof node.text === "string") parts.push(node.text)
      else if (typeof node.attrs?.label === "string")
        parts.push(node.attrs.label)
      else if (node.type === "hardBreak") parts.push(" ")
      for (const child of node.content ?? []) walk(child)
      if (node.type === "paragraph") parts.push(" ")
    }
    walk(loaded.doc)
    text = parts.join("")
  }
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > maxLength ? flat.slice(0, maxLength) : flat
}

/**
 * Mounted composers holding content their saved draft may not show (yet):
 * text still inside the save debounce, or image attachments (saved
 * separately and asynchronously, see `draft-images.ts`). Keyed by draft key,
 * then by composer, since two composers can share a key. Lets code that tidies drafts away tell a blank draft from one the
 * user is writing in, which the saved draft alone cannot.
 */
const liveComposerContent = new Map<string, Set<string>>()

export function setLiveComposerContent(
  draftKey: string,
  composerId: string,
  hasContent: boolean
): void {
  const had = liveComposerContent.has(draftKey)
  const composers = liveComposerContent.get(draftKey) ?? new Set<string>()
  if (hasContent) composers.add(composerId)
  else composers.delete(composerId)
  if (composers.size > 0) liveComposerContent.set(draftKey, composers)
  else liveComposerContent.delete(draftKey)
  // 「有没有未存的内容」变了，侧栏判断空草稿的结果可能跟着变（#2047）
  if (had !== liveComposerContent.has(draftKey)) notifyDraftChanged()
}

export function hasLiveComposerContent(draftKey: string): boolean {
  return liveComposerContent.has(draftKey)
}

/**
 * #1677：挂着的输入框里有存下的草稿文字装不下的东西（图片附件，或者还在读、
 * 还在传的文件），按草稿 key、再按输入框分。存下的文字只有原样的「接着做」
 * 预填句、但用户另外加了图片的草稿，靠这个才认得出是用户自己的。
 */
const liveComposerUnsavedAttachments = new Map<string, Set<string>>()

export function setLiveComposerUnsavedAttachments(
  draftKey: string,
  composerId: string,
  has: boolean
): void {
  const composers =
    liveComposerUnsavedAttachments.get(draftKey) ?? new Set<string>()
  if (has) composers.add(composerId)
  else composers.delete(composerId)
  if (composers.size > 0)
    liveComposerUnsavedAttachments.set(draftKey, composers)
  else liveComposerUnsavedAttachments.delete(draftKey)
}

export function hasLiveComposerUnsavedAttachments(draftKey: string): boolean {
  return liveComposerUnsavedAttachments.has(draftKey)
}

/**
 * #1677：挂着的输入框把「还在防抖里没存的那次保存」登记在这里，按草稿 key、
 * 再按输入框分。标签那边要按存下的草稿判断内容时（比如认「只装着原样预填句」
 * 的草稿），先调 {@link flushPendingDraftSave} 把刚打的字落进缓存，免得读到
 * 打字之前的旧内容。
 */
const pendingDraftSaveFlushers = new Map<string, Map<string, () => void>>()

export function registerPendingDraftSave(
  draftKey: string,
  composerId: string,
  flush: (() => void) | null
): void {
  const flushers =
    pendingDraftSaveFlushers.get(draftKey) ?? new Map<string, () => void>()
  if (flush) {
    flushers.set(composerId, flush)
    // 第一次打字后 300ms 内就刷新时，监听也得已经绑上
    ensurePersistenceListeners()
  } else flushers.delete(composerId)
  if (flushers.size > 0) pendingDraftSaveFlushers.set(draftKey, flushers)
  else pendingDraftSaveFlushers.delete(draftKey)
}

/** 把 `draftKey` 还在防抖里的保存立刻做掉（没有就什么都不做）。 */
export function flushPendingDraftSave(draftKey: string): void {
  const flushers = pendingDraftSaveFlushers.get(draftKey)
  if (!flushers) return
  for (const flush of Array.from(flushers.values())) flush()
}
