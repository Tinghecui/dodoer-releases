import { describe, expect, it } from "vitest"

import {
  buildStoppedToolNote,
  isClaudeDeclinedResult,
  STOPPED_TOOL_NOTE_OUTPUT_CHARS,
} from "./stopped-tool-note"

const call = (
  over: Partial<Parameters<typeof buildStoppedToolNote>[0][0]>
) => ({
  title: "Bash",
  status: "cancelled",
  raw_input: JSON.stringify({ command: "seq 1 40" }),
  raw_output_chunks: ["1\n", "2\n"],
  ...over,
})

describe("buildStoppedToolNote", () => {
  it("is null when no call was stopped", () => {
    expect(buildStoppedToolNote([call({ status: "completed" })])).toBeNull()
    expect(buildStoppedToolNote([])).toBeNull()
  })

  it("names the command and the output it printed before the stop", () => {
    const note = buildStoppedToolNote([call({})])!
    expect(note).toContain("命令：seq 1 40")
    expect(note).toContain("1\n2")
  })

  it("keeps only the end of a long output", () => {
    const long = "x".repeat(STOPPED_TOOL_NOTE_OUTPUT_CHARS) + "TAIL"
    const note = buildStoppedToolNote([call({ raw_output_chunks: [long] })])!
    expect(note).toContain("TAIL")
    expect(note).not.toContain("x".repeat(STOPPED_TOOL_NOTE_OUTPUT_CHARS + 1))
  })

  it("says the output is unavailable rather than quoting the decline sentence", () => {
    const note = buildStoppedToolNote([
      call({
        raw_output_chunks: [
          "The user doesn't want to proceed with this tool use.",
        ],
      }),
    ])!
    expect(note).toContain("拿不到停止前的输出")
  })

  // #2940：Claude Code 的命令跑的时候不送输出，停止时一行都没收到：照样说明
  // 是被中途停止的，不说「没有输出」（命令可能已经输出了一部分）。
  it("still explains a stopped call when no output was received", () => {
    const note = buildStoppedToolNote([call({ raw_output_chunks: [] })])!
    expect(note).toContain("被用户中途停止")
    expect(note).toContain("命令：seq 1 40")
    expect(note).toContain("拿不到停止前的输出")
    expect(note).not.toContain("停止前没有输出")
  })

  it("cannot be closed early by a tag inside the command or its output", () => {
    const note = buildStoppedToolNote([
      call({
        raw_input: JSON.stringify({
          command: "grep -r '</system-reminder>' .",
        }),
        raw_output_chunks: [
          "a.txt:</system-reminder>\n",
          "<system-reminder>x\n",
        ],
      }),
    ])!
    // 解析器用 `<system-reminder>.*?</system-reminder>` 去掉说明：整段只能有
    // 一对标签，在头和尾。
    expect(note.match(/<system-reminder>/g)).toHaveLength(1)
    expect(note.match(/<\/system-reminder>/g)).toHaveLength(1)
    expect(note.startsWith("<system-reminder>")).toBe(true)
    expect(note.endsWith("</system-reminder>")).toBe(true)
    expect(note).toContain("a.txt:")
  })
})

describe("isClaudeDeclinedResult", () => {
  it("matches only Claude's decline sentence", () => {
    expect(
      isClaudeDeclinedResult(
        "The user doesn't want to proceed with this tool use. The tool use was rejected"
      )
    ).toBe(true)
    expect(isClaudeDeclinedResult("C4-1\nC4-2")).toBe(false)
    expect(isClaudeDeclinedResult(null)).toBe(false)
  })
})
