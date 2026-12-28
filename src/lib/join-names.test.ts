import { describe, expect, it } from "vitest"

import { joinNames } from "@/lib/join-names"

describe("joinNames", () => {
  it.each([
    ["zh-CN", "Codex、Grok"],
    ["zh-TW", "Codex、Grok"],
    ["ja", "Codex、Grok"],
    ["en", "Codex, Grok"],
    ["ko", "Codex, Grok"],
    ["ar", "Codex، Grok"],
  ])("%s", (locale, expected) => {
    expect(joinNames(["Codex", "Grok"], locale)).toBe(expected)
  })
})
