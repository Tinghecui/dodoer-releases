import { readFileSync } from "node:fs"
import { resolve } from "node:path"

import { describe, expect, it } from "vitest"

// #2350：只读看同事的会话（「分享给我」「团队」）靠 SharedSessionHost 盖在
// 会话区上面。宽屏布局包了它，手机布局漏了：手机上点了那条，抽屉收起、
// store 里也记下了要看哪条，但没有组件去画，主区域停在原来的会话。
// 整个布局要一堆 provider 才挂得起来，这里按源码锁住手机布局的接线。
const layout = readFileSync(
  resolve(process.cwd(), "src/app/workspace/layout.tsx"),
  "utf8"
)

function mobileContentSource(): string {
  const match = layout.match(/function MobileWorkspaceContent\([\s\S]*?\n\}\n/)
  expect(match, "找不到 MobileWorkspaceContent").not.toBeNull()
  return match![0]
}

describe("手机布局也画只读看同事会话的视图", () => {
  it("MobileWorkspacePanes 的会话内容包在 SharedSessionHost 里", () => {
    const source = mobileContentSource()
    const panes = source.match(
      /<MobileWorkspacePanes[\s\S]*?<\/MobileWorkspacePanes>/
    )
    expect(panes, "找不到 MobileWorkspacePanes").not.toBeNull()
    expect(panes![0]).toMatch(
      /<SharedSessionHost>\s*\{children\}\s*<\/SharedSessionHost>\s*<\/MobileWorkspacePanes>/
    )
  })
})
