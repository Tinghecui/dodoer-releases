import type { AdaptedContentPart } from "@/lib/adapters/ai-elements-adapter"

/** 调度员发给会话的话开头那一行（后端 `dispatch_tools.rs` 的 `FROM_DISPATCHER`）。 */
export const FROM_DISPATCHER = "〔来自调度员〕"
/** 后端自己加在后面的那一段的开头（同一个文件的 `ASK_NOTE_MARK`）。 */
export const ASK_NOTE_MARK = "〔系统附加〕"

/**
 * 调度员派的活后面，后端会自己加一段交代（`ASK_NOTE`）。它不是谁写的话：从正文里分出来，
 * 气泡只画正文，这一段另外画，复制、建任务也不带它。没有这一段的原样还回去。
 */
export function splitAskNote(parts: AdaptedContentPart[]): {
  parts: AdaptedContentPart[]
  note: string | null
} {
  const first = parts[0]
  const plain = { parts, note: null }
  if (first?.type !== "text" || parts.length > 0) return plain
  if (!first.text.trimStart().startsWith(FROM_DISPATCHER)) return plain
  const at = first.text.lastIndexOf(`\n\n${ASK_NOTE_MARK}`)
  if (at === -1) return plain
  const note = first.text.slice(at).trim().slice(ASK_NOTE_MARK.length).trim()
  // 后面还有别的段落：是正文里引用的，不是加在最后的那一段。
  if (!note || note.includes("\n")) return plain
  const body = first.text.slice(0, at).trimEnd()
  return { parts: [{ ...first, text: body }, ...parts.slice(1)], note }
}
