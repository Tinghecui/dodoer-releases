"use client"

// CoTeam「让我的智能体接着做」（#1235 第 7 行）的交接：只读视图里点了按钮，
// 在我自己的工作环境里开一个新草稿，把一句预填的话交给那个草稿的输入框。
//
// 和「就选中内容提问」（`ask-selection-handoff.ts`）同一种交接方式：按标签页
// 存在模块里（新草稿可能还没挂上，挂上时自己来取），再发一个事件给已经挂着
// 的草稿（每个分组复用一个草稿，可能早就挂着）。不同的是这句话放进**输入框**，
// 不进排队区、不发送：用户补完自己点发送。
//
// 取的时候也要对上打开时说好的项目和智能体：复用别的项目、别的智能体的草稿时
// 改挂是异步的，没改完之前取走，话就落在旧项目的输入框里。

import { useEffect, useRef } from "react"
import type { LoadedDraftV2 } from "@/lib/message-input-draft"
import type { AgentType } from "@/lib/types"

export const CONTINUE_PROMPT_PARKED_EVENT = "codeg:cowork-continue-parked"

export interface ContinuePromptParkedDetail {
  tabId: string
}

export interface ParkedContinuePrompt {
  /** 要放进输入框的那句话。 */
  prompt: string
  /** 打开草稿时 store 说好的智能体和项目（见 `OpenedDraftTarget`）。 */
  agentType: AgentType
  folderId: number
}

export interface ContinueDrainState {
  agentType: AgentType
  folderId: number
}

/** 预填的话里写的会话引用：`登录名/会话号`，cowork-context shared-read 和 team-read 都认这个。 */
export function continueSessionRef(owner: string, id: string): string {
  return `${owner}/${id}`
}

const parked = new Map<string, ParkedContinuePrompt>()

/**
 * #1677：每个草稿最后一次放进输入框的那句预填的话。用来认出「只装着原样预填
 * 句」的草稿：再点「接着做」时复用它（同一个文件夹只留一份），普通的「新建
 * 会话」跳过它、另开一个空白的，免得用户在预填句后面接着打字一起发出去。
 */
const seeded = new Map<string, string>()

// 草稿文字和标签刷新、重启后会从存储里恢复，所以这份记录也要存下来
// （按标签存一条），不然恢复后认不出原样预填句，新建会话又会把它带出来。
// 草稿的存储 key 不分远程连接，这里也不分。
const SEEDED_PREFIX = "cowork:continue-seeded:v1:"

function localStore(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

function setSeeded(tabId: string, prompt: string | null): void {
  if (prompt == null) seeded.delete(tabId)
  else seeded.set(tabId, prompt)
  const store = localStore()
  if (!store) return
  try {
    if (prompt == null) store.removeItem(SEEDED_PREFIX + tabId)
    else store.setItem(SEEDED_PREFIX + tabId, prompt)
  } catch {
    // 存不下：只留在内存里，刷新前照样认得出来
  }
}

function getSeeded(tabId: string): string | undefined {
  const cached = seeded.get(tabId)
  if (cached != null) return cached
  const store = localStore()
  if (!store) return undefined
  try {
    const raw = store.getItem(SEEDED_PREFIX + tabId)
    if (raw == null) return undefined
    seeded.set(tabId, raw)
    return raw
  } catch {
    return undefined
  }
}

/**
 * 给 `tabId` 存一句预填的话，草稿已经挂着就通知它来取。同一个草稿只留最后
 * 一句：连点两次（或先后点两个同事的会话）只要最后那次的，不叠两句。
 */
export function parkContinuePrompt(
  tabId: string,
  entry: ParkedContinuePrompt
): void {
  parked.set(tabId, entry)
  if (typeof window === "undefined") return
  window.dispatchEvent(
    new CustomEvent<ContinuePromptParkedDetail>(CONTINUE_PROMPT_PARKED_EVENT, {
      detail: { tabId },
    })
  )
}

/** 取走给 `tabId` 存的、和它现在的项目和智能体对得上的那句话；没有就是 null。 */
export function consumeContinuePrompt(
  tabId: string,
  state: ContinueDrainState
): string | null {
  const entry = parked.get(tabId)
  if (!entry) return null
  if (entry.agentType !== state.agentType || entry.folderId !== state.folderId)
    return null
  parked.delete(tabId)
  setSeeded(tabId, entry.prompt)
  return entry.prompt
}

/** 标签关掉时清掉它的记录（存着没取的和放进过输入框的）。 */
export function discardContinuePrompts(tabId: string): void {
  parked.delete(tabId)
  setSeeded(tabId, null)
}

/**
 * 关掉的草稿把文字交给补出来的草稿时（closeTab），它的记录也跟过去：
 * 接手的标签装着同一句原样预填句，照样要认得出来。
 */
export function moveContinuePrompts(fromTabId: string, toTabId: string): void {
  const entry = parked.get(fromTabId)
  if (entry) parked.set(toTabId, entry)
  const prompt = getSeeded(fromTabId)
  if (prompt != null) setSeeded(toTabId, prompt)
  parked.delete(fromTabId)
  setSeeded(fromTabId, null)
}

/**
 * 删掉已经没有这个标签的记录（崩溃、旧版本留下来的，没人会再清）。和
 * `sweepOrphanDraftKeys` 一样，活着的标签在真正扫的时候再取。
 */
export function sweepOrphanContinuePrompts(
  getLiveDraftTabIds: () => Set<string>
): void {
  const store = localStore()
  if (!store) return
  const run = () => {
    const live = getLiveDraftTabIds()
    try {
      const stale: string[] = []
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i)
        if (!key?.startsWith(SEEDED_PREFIX)) continue
        const tabId = key.slice(SEEDED_PREFIX.length)
        if (!live.has(tabId)) stale.push(tabId)
      }
      for (const tabId of stale) setSeeded(tabId, null)
    } catch {
      // 读不了存储：下次启动再扫
    }
  }
  if ("requestIdleCallback" in window) {
    window.requestIdleCallback(() => run())
    return
  }
  run()
}

/** 只认文字：空白字符不算（换行可能存成分段或换行节点）。 */
function normalizeText(text: string): string {
  return text.replace(/\s+/g, "")
}

/**
 * 输入框文档里的文字；有文字、分段、换行以外的东西（文件、图片这类徽章）
 * 时返回 null：用户自己加过东西，不算原样。
 */
function plainDocText(node: unknown): string | null {
  if (node == null || typeof node !== "object") return null
  const n = node as { type?: unknown; text?: unknown; content?: unknown }
  if (n.type === "text") return typeof n.text === "string" ? n.text : null
  if (n.type === "hardBreak") return "\n"
  if (n.type !== "doc" && n.type !== "paragraph") return null
  if (n.content == null) return ""
  if (!Array.isArray(n.content)) return null
  let out = ""
  for (const child of n.content) {
    const text = plainDocText(child)
    if (text === null) return null
    out += text
  }
  return out + (n.type === "paragraph" ? "\n" : "")
}

/**
 * 升级前存下的预填草稿没有记录，只能按文字认：各语言的预填句（
 * sharedViewContinuePromptShared / Leader）都带 cowork-context 的读命令和
 * `登录名/会话号`，并以冒号结尾，等用户在后面补话。用户补过字就不以冒号结尾了。
 * 认错的代价只是「新建会话」另开一个空白草稿，草稿本身不动。
 */
const LEGACY_PROMPT_RE = /^\S*cowork-context(?:team|shared)-read\S*\/\S*[:：]$/

/**
 * `tabId` 的输入框里是不是只有原样的那句预填的话（存下来的草稿 `saved` 和
 * 最后放进去的那句一样，用户没改、没补）。没放过预填句、输入框是空的，都不算；
 * 没有记录的（升级前存下的）按预填句的样子认。
 */
export function isUntouchedContinueDraft(
  tabId: string,
  saved: LoadedDraftV2
): boolean {
  if (saved == null) return false
  const text = saved.kind === "doc" ? plainDocText(saved.doc) : saved.markdown
  if (text === null) return false
  const got = normalizeText(text)
  const prompt = getSeeded(tabId)
  if (prompt == null) return LEGACY_PROMPT_RE.test(got)
  const want = normalizeText(prompt)
  return want.length > 0 && got === want
}

/** 测试用：清掉还存着的（连存储里的一起）。 */
export function resetContinuePromptsForTests(): void {
  parked.clear()
  seeded.clear()
  const store = localStore()
  if (!store) return
  const keys: string[] = []
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i)
    if (key?.startsWith(SEEDED_PREFIX)) keys.push(key)
  }
  for (const key of keys) store.removeItem(key)
}

/** 测试用：模拟刷新，只丢内存里的记录，存储里的留着。 */
export function forgetContinuePromptsInMemoryForTests(): void {
  parked.clear()
  seeded.clear()
}

/**
 * 会话面板这一头：挂上时、收到通知时、项目或智能体变了（改挂落地）时来取，
 * 取到就交给 `onPrompt`（面板把它放进输入框）。
 */
export function useContinuePromptDrain(
  tabId: string,
  state: ContinueDrainState,
  onPrompt: (prompt: string) => void
): void {
  const onPromptRef = useRef(onPrompt)
  useEffect(() => {
    onPromptRef.current = onPrompt
  }, [onPrompt])
  const { agentType, folderId } = state
  useEffect(() => {
    const drain = () => {
      const prompt = consumeContinuePrompt(tabId, { agentType, folderId })
      if (prompt !== null) onPromptRef.current(prompt)
    }
    drain()
    const onParked = (event: Event) => {
      const detail = (event as CustomEvent<ContinuePromptParkedDetail>).detail
      if (detail?.tabId !== tabId) return
      drain()
    }
    window.addEventListener(CONTINUE_PROMPT_PARKED_EVENT, onParked)
    return () =>
      window.removeEventListener(CONTINUE_PROMPT_PARKED_EVENT, onParked)
  }, [agentType, folderId, tabId])
}
