import { render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { AdaptedToolCallPart } from "@/lib/adapters/ai-elements-adapter"
import { ContentPartsRenderer } from "../../content-parts-renderer"

function renderEdit(filePath: string) {
  const part: AdaptedToolCallPart = {
    type: "tool-call",
    toolCallId: "e1",
    toolName: "Edit",
    input: JSON.stringify({
      file_path: filePath,
      old_string: "beta",
      new_string: "gamma",
      _start_line: 2,
    }),
    output: "ok",
    state: "output-available",
  }
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ContentPartsRenderer parts={[part]} role="assistant" />
    </NextIntlClientProvider>
  )
}

// #3067：对话列不宽时，Edited 行里的文件名溢出路径那块，和后面的「L2」画在一处。
// jsdom 量不了布局，只能查类名：路径那块裁掉溢出、文件名能截成省略号、
// 只有目录收缩（截完了文件名才截）、行号不缩。
describe("Edited row title in a narrow column", () => {
  it("keeps the file name inside its box so it cannot run into the line", () => {
    renderEdit("/tmp/demo-project/docs/notes.txt")
    const name = screen.getByText("notes.txt")
    const box = name.parentElement!
    expect(box).toHaveClass("min-w-0", "overflow-hidden")
    // 文件名不参与收缩（否则目录还没截完，文件名就被分摊掉零点几像素、
    // 提前出省略号），只在比整块还宽时被 max-w-full 卡住再截断
    expect(name).toHaveClass("shrink-0", "min-w-0", "max-w-full", "truncate")
    const dir = box.firstElementChild!
    expect(dir).not.toBe(name)
    expect(dir).toHaveClass("min-w-0", "truncate")
    expect(dir).not.toHaveClass("shrink-0")

    const line = screen.getByText("L2")
    expect(line).toHaveClass("shrink-0")
    // 行号紧跟在路径那块后面，不在它里面
    expect(box.contains(line)).toBe(false)
  })
})
