import { createTranslator } from "next-intl"
import { describe, expect, it } from "vitest"

import ko from "./messages/ko.json"

// ACanvasHERE/dodoer#2275：ICU 把单引号里的花括号当普通文字，韩语的
// '{title}' 会原样显示成 {title}。改成弯引号以后标题能填进去。
describe("Korean Forge confirm copy fills in the title", () => {
  const t = createTranslator({ locale: "ko", messages: ko as never })

  it.each([
    "Forge.closeConfirmBody",
    "Forge.reopenConfirmBody",
    "Forge.mergeConfirmBody",
  ])("%s", (key) => {
    const text = t(key as never, { title: "버그 수정", base: "main" } as never)
    expect(text).toContain("“버그 수정”")
    expect(text).not.toContain("{title}")
  })
})
