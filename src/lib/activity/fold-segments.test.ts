import { describe, expect, it } from "vitest"

import type { AdaptedContentPart } from "@/lib/adapters/ai-elements-adapter"
import { buildActivity } from "./build-activity"
import { foldSegments, isStandaloneProse } from "./fold-segments"

describe("isStandaloneProse", () => {
  it.each([
    ["先看一下文件：", false],
    ["Checking the tests next.", false],
    ["   接下来跑测试。  \n", false],
    ["", false],
  ])("收起短的单行过渡句：%j", (text, expected) => {
    expect(isStandaloneProse(text)).toBe(expected)
  })

  it.each([
    ["## 第 1 课\n训练开始了", "标题"],
    ["看这段：\n```python\nprint(1)\n```", "代码块"],
    ["~~~\ncode\n~~~", "波浪线代码块"],
    ["- 第一条\n- 第二条", "列表"],
    ["1. 先装依赖\n2. 再跑", "有序列表"],
    ["| a | b |\n| --- | --- |\n| 1 | 2 |", "表格"],
  ])("带 markdown 结构的一律留在外面：%s（%s）", (text) => {
    expect(isStandaloneProse(text)).toBe(true)
  })

  it("超过约 80 个字符的单行算成段", () => {
    expect(isStandaloneProse("字".repeat(80))).toBe(true)
    expect(isStandaloneProse("字".repeat(79))).toBe(false)
  })

  it("长度只数去掉空白后的字符", () => {
    expect(isStandaloneProse(`${"a ".repeat(78)}a`)).toBe(false)
  })

  it("短但有好几行的算成段", () => {
    expect(isStandaloneProse("第一句。\n第二句。")).toBe(true)
  })

  it("短的单行里出现井号、减号不算结构", () => {
    expect(isStandaloneProse("看一下 #12 的 - 号")).toBe(false)
  })
})

const LESSON =
  "## 第 1 课\n\n训练在跑，趁这会儿讲讲原理。\n\n```python\nfit()\n```"

const read = (id: string, path: string): AdaptedContentPart => ({
  type: "tool-call",
  toolCallId: id,
  toolName: "Read",
  input: JSON.stringify({ file_path: path }),
  state: "output-available",
  output: "source",
})
const bash = (id: string, command: string): AdaptedContentPart => ({
  type: "tool-call",
  toolCallId: id,
  toolName: "Bash",
  input: JSON.stringify({ command }),
  state: "output-available",
  output: "ok",
})

describe("foldSegments", () => {
  it("把成段文字切出来，前后的步骤各成一段，顺序不变", () => {
    const parts: AdaptedContentPart[] = [
      { type: "text", text: "先看一下文件：" },
      read("r1", "src/a.ts"),
      { type: "reasoning", content: "想一想", isStreaming: false },
      { type: "text", text: LESSON },
      bash("b1", "pnpm test"),
      bash("b2", "pnpm lint"),
      { type: "text", text: "完成了。" },
    ]
    const model = buildActivity(parts, { isStreaming: false })
    const segments = foldSegments(model.items)

    expect(segments.map((s) => s.type)).toEqual(["steps", "prose", "steps"])
    const [first, prose, last] = segments
    // 过渡句和思考跟它前后的步骤一起收进条目。
    expect(first!.type === "steps" && first.items.map((i) => i.key)).toEqual(
      model.items.slice(0, 3).map((i) => i.key)
    )
    expect(first!.type === "steps" && first.steps).toBe(1)
    expect(prose!.type === "prose" && prose.index).toBe(3)
    expect(last!.type === "steps" && last.steps).toBe(2)
    // 条目的键在两次构建之间不变（展开状态记在它上面）。
    expect(foldSegments(model.items).map((s) => s.key)).toEqual(
      segments.map((s) => s.key)
    )
  })

  it("开头就是成段文字时它排第一，没有空条目", () => {
    const parts: AdaptedContentPart[] = [
      { type: "text", text: LESSON },
      { type: "text", text: LESSON },
      read("r2", "src/b.ts"),
      { type: "text", text: "完成了。" },
    ]
    const model = buildActivity(parts, { isStreaming: false })
    expect(foldSegments(model.items).map((s) => s.type)).toEqual([
      "prose",
      "prose",
      "steps",
    ])
  })
})
