import type {
  InlineCode,
  Link,
  Parent,
  PhrasingContent,
  Root,
  Text,
} from "mdast"
import { SKIP, visit } from "unist-util-visit"

// 裸写的会话链接（`codeg://session/<编号>`）变成 link 节点，之后照常走
// MarkdownLink → SessionReferenceLink，画成能点的会话标签。GFM 的自动识别
// 只认 http(s)://、www. 和邮箱，`codeg://` 原本留在段落里当文字：巡检提醒、
// 调度员工具返回的 link 字段、头脑风暴写的来源都是这种裸链接。
//
// 链接文字就用链接本身：MarkdownLink 看到文字和链接一样，就知道没有自带
// 标题，改用侧栏里的标题或「会话 N」。
//
// 只认现行的纯数字编号；老格式 `<agent>_<external_id>` 和别的类型
// （commit、agent……）不动。代码块不是文字节点，不会碰到；已经在链接里的
// 文字也不动。行内代码恰好就是一个会话链接时（智能体常这样包），也换成标签。

/** 前面不能紧挨字母数字（不是更长的词的一部分），编号后面不能再接字母数字、`_`、`-`。 */
const SESSION_LINK =
  /(?<![A-Za-z0-9])codeg:\/\/session\/(\d+)(?![A-Za-z0-9_-])/g
const WHOLE_SESSION_LINK = /^codeg:\/\/session\/\d+$/

/**
 * 纯文字按裸写的会话链接切开（不走 markdown 的地方用，比如巡检提醒的胶囊）：
 * 字符串是原样的文字，对象是一个会话链接。
 */
export function splitSessionLinks(
  value: string
): Array<string | { url: string }> {
  const parts: Array<string | { url: string }> = []
  let last = 0
  for (const match of value.matchAll(SESSION_LINK)) {
    const start = match.index ?? 0
    if (start > last) parts.push(value.slice(last, start))
    parts.push({ url: match[0] })
    last = start + match[0].length
  }
  if (last < value.length) parts.push(value.slice(last))
  return parts
}

function sessionLink(url: string): Link {
  return { type: "link", url, children: [{ type: "text", value: url }] }
}

/** 把一个文字节点按会话链接切开；没有会话链接时返回 null。 */
function splitText(node: Text): PhrasingContent[] | null {
  const value = node.value
  const parts: PhrasingContent[] = []
  let last = 0
  SESSION_LINK.lastIndex = 0
  for (const match of value.matchAll(SESSION_LINK)) {
    const start = match.index ?? 0
    if (start > last) {
      parts.push({ type: "text", value: value.slice(last, start) })
    }
    parts.push(sessionLink(match[0]))
    last = start + match[0].length
  }
  if (parts.length === 0) return null
  if (last < value.length)
    parts.push({ type: "text", value: value.slice(last) })
  return parts
}

export function remarkSessionLinks() {
  return (tree: Root) => {
    visit(tree, (node, index, parent) => {
      // 已经是链接（含 [标题](codeg://session/N)）的不再动它里面的文字。
      if (node.type === "link" || node.type === "linkReference") return SKIP
      if (!parent || index === undefined) return
      if (node.type === "inlineCode") {
        const code = (node as InlineCode).value.trim()
        if (!WHOLE_SESSION_LINK.test(code)) return
        ;(parent as Parent).children.splice(index, 1, sessionLink(code))
        return SKIP
      }
      if (node.type !== "text") return
      const parts = splitText(node as Text)
      if (!parts) return
      ;(parent as Parent).children.splice(index, 1, ...parts)
      // 跳过刚插进去的节点，接着看后面的兄弟。
      return [SKIP, index + parts.length]
    })
  }
}
