import { readFileSync } from "node:fs"
import { resolve } from "node:path"

import { describe, expect, it } from "vitest"

const panelSource = readFileSync(
  resolve(process.cwd(), "src/components/files/file-workspace-panel.tsx"),
  "utf8"
)

// #1637：读失败的标签里放的是报错文字，编辑器要只读，保存按钮和快捷键
// 都跟着 canEdit 失效
describe("file-workspace-panel load-failed tab is read-only", () => {
  it("canEdit is false for a load-failed file tab", () => {
    expect(panelSource).toMatch(
      /const fileLoadFailed = isFileTab\s*\?\s*activeFileTab\.loadFailed === true\s*:\s*false/
    )
    expect(panelSource).toMatch(
      /const canEdit = isFileTab && !fileReadonly && !fileLoadFailed/
    )
  })

  it("the Monaco editor readOnly option follows canEdit", () => {
    expect(panelSource).toMatch(
      /readOnly: !canEdit \|\| activeFileTab\.loading/
    )
  })
})
