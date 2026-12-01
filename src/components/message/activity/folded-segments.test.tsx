import { render } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import { buildActivity } from "@/lib/activity/build-activity"
import { foldSegments } from "@/lib/activity/fold-segments"
import type { AdaptedContentPart } from "@/lib/adapters/ai-elements-adapter"
import { resetDisclosureStore } from "./disclosure-store"
import { FoldedSegments } from "./folded-segments"

const LESSON =
  "## 第 1 课\n\n训练在跑，趁这会儿讲讲原理。\n\n```python\nfit()\n```"
const WRAP_UP = "## 小结\n\n- 测试都过了\n- 下一步看日志"

const bash = (id: string, command: string): AdaptedContentPart => ({
  type: "tool-call",
  toolCallId: id,
  toolName: "Bash",
  input: JSON.stringify({ command }),
  state: "output-available",
  output: "ok",
})

function entryLabels(parts: AdaptedContentPart[]): string[] {
  const model = buildActivity(parts, { isStreaming: false })
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <FoldedSegments segments={foldSegments(model.items)} model={model} />
    </NextIntlClientProvider>
  )
  return [...document.querySelectorAll("[data-fold-segment] > button")].map(
    (button) => button.textContent ?? ""
  )
}

afterEach(() => resetDisclosureStore())

describe("FoldedSegments", () => {
  it("有工具步骤的条目写步数", () => {
    expect(
      entryLabels([
        { type: "text", text: LESSON },
        bash("b1", "pnpm test"),
        bash("b2", "pnpm lint"),
        { type: "text", text: WRAP_UP },
      ])
    ).toEqual(["2 steps"])
  })

  it("只有思考的条目写「思考」，不借头部的「执行过程」", () => {
    expect(
      entryLabels([
        { type: "reasoning", content: "想一想", isStreaming: false },
        { type: "text", text: LESSON },
        bash("b1", "pnpm test"),
        { type: "text", text: WRAP_UP },
      ])
    ).toEqual(["Thought", "1 step"])
  })
})
