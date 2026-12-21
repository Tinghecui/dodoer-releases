/**
 * #2940：用户点停止打断了一条正在跑的命令，Claude Code 交给模型的工具结果是
 * 「The user doesn't want to proceed with this tool use…」，模型因此以为命令
 * 根本没执行。用户在这个会话发下一条消息时，附上一段给智能体看的说明：哪些
 * 调用是被中途停止的、停止前输出了什么。
 *
 * 说明走只发给智能体的附加内容（后端的 `internal_suffix`），不进用户消息、
 * 广播和存档；Claude Code 会把它写进自己的会话记录，所以包在
 * `<system-reminder>` 里，Claude 的解析器读历史时把它从用户消息里去掉。
 */

/** Claude Code 写给「用户拒绝 / 用户停止」的调用的那句结果。 */
const CLAUDE_DECLINED_RE =
  /^\s*The user doesn't want to proceed with this tool use/

/** 这段文字是 Claude Code 写给被拒绝或被停止的调用的那句结果。 */
export function isClaudeDeclinedResult(
  text: string | null | undefined
): boolean {
  return !!text && CLAUDE_DECLINED_RE.test(text)
}

const NOTE_OPEN = "<system-reminder>\n"
const NOTE_CLOSE = "\n</system-reminder>"
const NOTE_HEADER = "[codeg] 上一轮被用户点「停止」中途打断"

/** 每个调用附上的输出最多这么多字（取最后的部分）。 */
export const STOPPED_TOOL_NOTE_OUTPUT_CHARS = 2_000
/** 最多附几个调用。 */
const MAX_CALLS = 5

/** 说明用到的调用字段（`ToolCallInfo` 的一部分）。 */
export interface StoppedToolCall {
  title: string
  status: string
  raw_input: string | null
  raw_output_chunks: string[]
}

/** 命令和输出里的 `<system-reminder>` / `</system-reminder>` 换成全角尖括号：
 *  解析器按 `<system-reminder>.*?</system-reminder>` 去掉说明，里面再出现
 *  结束标签会提前截断，剩下的半截就显示进用户消息了。 */
function escapeTags(text: string): string {
  return text.replace(/<(\/?system-reminder)>/gi, "＜$1＞")
}

function commandOf(call: StoppedToolCall): string {
  if (call.raw_input) {
    try {
      const input = JSON.parse(call.raw_input) as unknown
      if (input && typeof input === "object") {
        const command = (input as Record<string, unknown>).command
        if (typeof command === "string" && command.trim()) return command
      }
    } catch {
      // 不是 JSON，用标题。
    }
  }
  return call.title
}

function outputOf(call: StoppedToolCall): string {
  const text = call.raw_output_chunks.join("").replace(/\n+$/, "")
  if (isClaudeDeclinedResult(text)) return ""
  return escapeTags(
    text.length > STOPPED_TOOL_NOTE_OUTPUT_CHARS
      ? `…${text.slice(-STOPPED_TOOL_NOTE_OUTPUT_CHARS)}`
      : text
  )
}

/**
 * 上一轮被停止打断（状态是 `cancelled`）的调用的说明；没有这样的调用时返回
 * `null`。
 */
export function buildStoppedToolNote(
  calls: readonly StoppedToolCall[]
): string | null {
  const stopped = calls.filter((call) => call.status === "cancelled")
  if (stopped.length === 0) return null
  const parts = stopped.slice(0, MAX_CALLS).map((call) => {
    const output = outputOf(call)
    return [
      `命令：${escapeTags(commandOf(call))}`,
      output
        ? `停止前已经输出（最多保留最后 ${STOPPED_TOOL_NOTE_OUTPUT_CHARS} 字）：\n${output}`
        : // Claude Code 的命令跑的时候不送输出，停止时一行都没收到不等于
          // 命令没输出过；说拿不到，免得模型以为命令没执行。
          "拿不到停止前的输出（命令跑的时候没有把输出传过来），命令可能已经输出了一部分，不是没有执行。",
    ].join("\n")
  })
  return (
    [
      `${NOTE_OPEN}${NOTE_HEADER}。下面的工具调用已经开始执行，是被用户中途停止的；` +
        "工具结果里的「The user doesn't want to proceed with this tool use」指的就是这次停止，" +
        "不是用户拒绝了执行。",
      ...parts,
    ].join("\n\n") + NOTE_CLOSE
  )
}
