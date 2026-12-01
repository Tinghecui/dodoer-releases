import type { AdaptedContentPart } from "@/lib/adapters/ai-elements-adapter"

/** 巡检消息开头那一行的前缀（后端 `dispatch_watch.rs` 的 `WATCH_HEADER`）。 */
export const WATCH_NOTICE_PREFIX = "〔巡检〕"

/**
 * 调度员巡检发进对话的提醒：技术上是一条用户消息，但不是用户说的话。是的话
 * 返回去掉开头那一行（「〔巡检〕codeg 后端自动发的提醒……」）以后的内容，画成
 * 系统提示；不是返回 `null`，照常画成用户气泡。
 */
export function watchNoticeBody(
  parts: AdaptedContentPart[]
): AdaptedContentPart[] | null {
  const first = parts[0]
  if (first?.type !== "text") return null
  const text = first.text.trimStart()
  if (!text.startsWith(WATCH_NOTICE_PREFIX)) return null
  const newline = text.indexOf("\n")
  const rest = newline === -1 ? "" : text.slice(newline + 1)
  return rest.trim()
    ? [{ type: "text", text: rest }, ...parts.slice(1)]
    : parts.slice(1)
}
