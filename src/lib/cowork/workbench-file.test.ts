import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { AI_ACCOUNTS_CAPABILITY } from "./ai-accounts"

describe("工作台自己报有哪些面板（public/cowork-workbench.json）", () => {
  it("报着「模型和账户」：控制面读到它，门户才把 AI 账户收成一行", () => {
    // 控制面那边的测试照这个内容写（control/tests/core/workbench.test.ts），改了两边一起改
    const text = readFileSync(
      join(process.cwd(), "public/cowork-workbench.json"),
      "utf8"
    )
    expect(JSON.parse(text)).toEqual({ panels: [AI_ACCOUNTS_CAPABILITY] })
    expect(AI_ACCOUNTS_CAPABILITY).toBe("ai_accounts")
  })
})
