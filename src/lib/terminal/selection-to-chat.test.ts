import { describe, expect, it } from "vitest"
import { formatTerminalSelectionForChat } from "./selection-to-chat"

describe("formatTerminalSelectionForChat", () => {
  it("包成 text 代码块，去掉行尾补的空格和前后空行", () => {
    expect(
      formatTerminalSelectionForChat("\nREADME.md   \n  src     \n\n")
    ).toBe("```text\nREADME.md\n  src\n```")
  })

  it("中间的空行原样保留", () => {
    expect(formatTerminalSelectionForChat("a\n\nb")).toBe(
      "```text\na\n\nb\n```"
    )
  })

  it("只有空白时没东西可发", () => {
    expect(formatTerminalSelectionForChat("   \n  \n")).toBeNull()
    expect(formatTerminalSelectionForChat("")).toBeNull()
  })

  it("选区里自带 ``` 时用更长的围栏", () => {
    expect(formatTerminalSelectionForChat("x\n```\ny")).toBe(
      "````text\nx\n```\ny\n````"
    )
  })
})
