"use client"

// 往调度员输入框里填一句话（#2067 第 4 行：头脑风暴结果的「交给调度员」）。
// 点按钮的页面和调度员页面不会同时挂着（切路由时前一个页面卸掉），而调度员
// 当前是哪个对话要等调度员页面问过后端才知道，所以分两步：
//   1. 点按钮时把这句话记成「待填」（存 localStorage，刷新也不丢）；
//   2. 调度员页面拿到当前对话、对话界面挂上去之前，把待填的接到那个对话的
//      草稿后面（另起一行），输入框挂上时就从草稿里读出来。
// 只填不发；草稿里原来有字时不覆盖（产品原则：用户打的字不能丢）。

import type { JSONContent } from "@tiptap/core"

import {
  flushPendingDraftSave,
  loadMessageInputDraftV2,
  saveMessageInputDraft,
  saveMessageInputDraftV2,
} from "@/lib/message-input-draft"

/** 待填的话存在这里。 */
export const DISPATCHER_HANDOFF_STORAGE_KEY = "dispatcher:pending-handoff"

/** 头脑风暴结果交给调度员时填的那句话。这是发给智能体的，调度员的内置规矩
 *  按这个说法认，不随界面语言变。 */
export function brainstormHandoffText(project: string, path: string): string {
  return `处理 ${project} 的头脑风暴结果 ${path}`
}

function readPending(): string {
  try {
    return window.localStorage.getItem(DISPATCHER_HANDOFF_STORAGE_KEY) ?? ""
  } catch {
    return ""
  }
}

function writePending(text: string) {
  try {
    if (text) window.localStorage.setItem(DISPATCHER_HANDOFF_STORAGE_KEY, text)
    else window.localStorage.removeItem(DISPATCHER_HANDOFF_STORAGE_KEY)
  } catch {
    // 存不了就算了：这一句用户可以再点一次按钮。
  }
}

/** 记下一句待填的话。还没填进去时又点了一次，接在后面另起一行。 */
export function queueDispatcherHandoff(text: string): void {
  const line = text.trim()
  if (!line) return
  const pending = readPending()
  writePending(pending ? `${pending}\n${line}` : line)
}

function paragraph(text: string): JSONContent {
  return text
    ? { type: "paragraph", content: [{ type: "text", text }] }
    : { type: "paragraph" }
}

/**
 * 把待填的话接到 `draftKey` 的草稿后面（另起一行），然后清掉待填。没有待填
 * 的什么都不做。返回有没有填。要在这个草稿的输入框挂上之前调。
 */
export function applyPendingDispatcherHandoff(draftKey: string): boolean {
  const pending = readPending()
  if (!pending) return false
  // 防抖里还没存的字先落下来，免得接在旧内容后面、把刚打的字盖掉。
  flushPendingDraftSave(draftKey)
  const lines = pending.split("\n")
  const loaded = loadMessageInputDraftV2(draftKey)
  if (loaded?.kind === "legacyMarkdown") {
    saveMessageInputDraft(draftKey, `${loaded.markdown}\n${pending}`)
  } else {
    const before = loaded?.kind === "doc" ? (loaded.doc.content ?? []) : []
    saveMessageInputDraftV2(draftKey, {
      ...(loaded?.kind === "doc" ? loaded.doc : {}),
      type: "doc",
      content: [...before, ...lines.map(paragraph)],
    })
  }
  writePending("")
  return true
}
