import { describe, expect, it } from "vitest"

import type { AdaptedContentPart } from "@/lib/adapters/ai-elements-adapter"
import { splitAskNote } from "./ask-note"

const text = (value: string): AdaptedContentPart => ({
  type: "text",
  text: value,
})

describe("splitAskNote", () => {
  it("takes the line the backend added out of what the dispatcher wrote", () => {
    const image = text("附件")
    expect(
      splitAskNote([
        text(
          "〔来自调度员〕\n修一下登录页\n\n先看报错\n\n〔系统附加〕需要用户定的，用提问工具问。"
        ),
        image,
      ])
    ).toEqual({
      parts: [text("〔来自调度员〕\n修一下登录页\n\n先看报错"), image],
      note: "需要用户定的，用提问工具问。",
    })
  })

  it("leaves every other message as it is", () => {
    for (const value of [
      "〔来自调度员〕\n接着做",
      // 用户自己写的，提到了这个记号。
      "这句是什么\n\n〔系统附加〕需要用户定的，用提问工具问。",
      // 引用在正文中间，不是加在最后的那一段。
      "〔来自调度员〕\n上次写了\n\n〔系统附加〕那句\n\n还要吗",
    ]) {
      const parts = [text(value)]
      expect(splitAskNote(parts)).toEqual({ parts, note: null })
    }
    expect(splitAskNote([])).toEqual({ parts: [], note: null })
  })
})
