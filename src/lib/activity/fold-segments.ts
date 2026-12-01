/**
 * 一轮回复结束、折叠以后的排法：智能体写给用户的成段文字（讲解、阶段汇报）
 * 按原来的先后顺序留在外面，夹在它们之间的工具步骤、思考、计划和过渡句
 * 收成一个个可展开的条目。展开整轮时还是原来的时间线，这里只管折叠后的样子。
 */

import type { AdaptedContentPart } from "@/lib/adapters/ai-elements-adapter"
import { summarizeActivity } from "./summarize"
import type { ActivityItem, ActivityStep, NotePart } from "./types"

/** 去掉空白后不到这么多个字符、只有一行的文字算过渡句。 */
export const TRANSITION_MAX_CHARS = 80

/** markdown 的标题、代码块、列表、表格：带这些的文字是写给人看的成段内容。 */
const STRUCTURE = [
  /^ {0,3}#{1,6}\s+\S/m, // 标题
  /^ {0,3}(```|~~~)/m, // 代码块
  /^ {0,3}([-*+]|\d{1,9}[.)])\s+\S/m, // 列表
  /^ {0,3}\|.*\|\s*$/m, // 表格的一行
]

/**
 * 这段文字是不是成段的讲解，折叠后要留在外面（不是的就是过渡句，比如
 * 「先看一下文件：」，跟它后面的工具步骤一起收起来）。
 *
 * - 带 markdown 标题、代码块、列表或表格的，一律算成段；
 * - 否则去掉空白后不到 `TRANSITION_MAX_CHARS` 个字符、且只有一行的，算过渡句；
 * - 其余的算成段。
 */
export function isStandaloneProse(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0) return false
  if (STRUCTURE.some((pattern) => pattern.test(trimmed))) return true
  const chars = [...trimmed.replace(/\s+/g, "")].length
  return chars >= TRANSITION_MAX_CHARS || trimmed.includes("\n")
}

export type FoldSegment =
  /** 留在外面的成段文字：`index` 是它在回复里的位置（动画键用）。 */
  | {
      type: "prose"
      key: string
      index: number
      part: NotePart
      /** 只装它一个的数组，交给渲染器（按数组缓存，所以在这里建一次）。 */
      parts: AdaptedContentPart[]
    }
  /** 两段成段文字之间收起来的那些行；`steps` 按头部摘要的口径数。 */
  | { type: "steps"; key: string; items: ActivityItem[]; steps: number }

/** `note:<anchor>:<index>` 里的 index。 */
function noteIndex(key: string): number {
  return Number(key.slice(key.lastIndexOf(":") + 1))
}

function standaloneNote(
  item: ActivityItem
): { key: string; part: NotePart } | null {
  if (item.type !== "step" || item.step.type !== "note") return null
  const { part } = item.step
  return part.type === "text" && isStandaloneProse(part.text)
    ? { key: item.step.key, part }
    : null
}

function stepsOf(items: ActivityItem[]): ActivityStep[] {
  return items.flatMap((item) =>
    item.type === "group" ? item.steps : [item.step]
  )
}

/** 一轮的行（`ActivityModel.items`）按成段文字切开。 */
export function foldSegments(items: ActivityItem[]): FoldSegment[] {
  const segments: FoldSegment[] = []
  let run: ActivityItem[] = []
  const flush = () => {
    if (run.length === 0) return
    segments.push({
      type: "steps",
      // 用第一行的键：回复变长、重建以后不变，条目的展开状态记在它上面。
      key: `fold:${run[0]!.key}`,
      items: run,
      steps: summarizeActivity(stepsOf(run)).steps,
    })
    run = []
  }
  for (const item of items) {
    const note = standaloneNote(item)
    if (!note) {
      run.push(item)
      continue
    }
    flush()
    segments.push({
      type: "prose",
      key: note.key,
      index: noteIndex(note.key),
      part: note.part,
      parts: [note.part],
    })
  }
  flush()
  return segments
}

/** 某一步（或含它的行）在哪个收起来的条目里。 */
export function segmentHolding(
  segments: FoldSegment[],
  stepKey: string
): Extract<FoldSegment, { type: "steps" }> | null {
  for (const segment of segments) {
    if (segment.type !== "steps") continue
    if (stepsOf(segment.items).some((step) => holds(step, stepKey))) {
      return segment
    }
  }
  return null
}

function holds(step: ActivityStep, key: string): boolean {
  if (step.key === key) return true
  return (
    step.type === "goal" && step.model.steps.some((inner) => holds(inner, key))
  )
}
