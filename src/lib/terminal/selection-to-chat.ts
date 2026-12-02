/**
 * 把终端里选中的文字整理成发到聊天输入框的一段 Markdown 代码块。
 *
 * 终端按整行宽度补空格，选区每行末尾常常带一串空格，前后也可能拖着空行；
 * 这些都去掉，正文里的缩进和中间的空行原样保留。选区里本来就有 ``` 时，
 * 外面的围栏多加几个反引号，不让输出把代码块提前截断。
 *
 * 选区去掉空白后什么都不剩时返回 null（没东西可发）。
 */
export function formatTerminalSelectionForChat(
  selection: string
): string | null {
  const lines = selection
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
  while (lines.length > 0 && lines[0] === "") lines.shift()
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop()
  if (lines.length === 0) return null
  const body = lines.join("\n")
  const longestRun = Math.max(
    0,
    ...(body.match(/`{3,}/g) ?? []).map((run) => run.length)
  )
  const fence = "`".repeat(Math.max(3, longestRun + 1))
  return `${fence}text\n${body}\n${fence}`
}
