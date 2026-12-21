import { describe, expect, it } from "vitest"
import type { FileTreeNode } from "@/lib/types"
import {
  FILE_TREE_CHILD_PAGE_SIZE,
  childLimitFor,
  limitChildren,
  nextChildLimit,
  revealChildLimits,
  showMoreChildren,
} from "./file-tree-child-limit"
import { buildVisibleTreeRows } from "./file-tree-keyboard"

const ROOT = "__root__"

function files(dir: string, count: number): FileTreeNode[] {
  return Array.from({ length: count }, (_, i) => ({
    kind: "file" as const,
    name: `f${i}.txt`,
    path: `${dir}/f${i}.txt`,
  }))
}

describe("文件树分批显示的上限", () => {
  it("没记过的目录按一页算，截出前一页", () => {
    expect(childLimitFor(new Map(), "a")).toBe(FILE_TREE_CHILD_PAGE_SIZE)
    const list = files("a", 450)
    expect(limitChildren(list, 200)).toHaveLength(200)
    const short = files("a", 3)
    expect(limitChildren(short, 200)).toBe(short)
  })

  it("再显示一页，不超过总数", () => {
    expect(nextChildLimit(200, 450)).toBe(400)
    expect(nextChildLimit(400, 450)).toBe(450)
    const limits = showMoreChildren(new Map(), "a", 450)
    expect(limits.get("a")).toBe(400)
  })

  it("定位到排在上限之外的文件：沿路的上限调大到能盖住它", () => {
    const nodes: FileTreeNode[] = [
      { kind: "dir", name: "big", path: "big", children: files("big", 1000) },
    ]
    const before = new Map<string, number>()
    const after = revealChildLimits(nodes, before, "big/f999.txt", ROOT)
    expect(after.get("big")).toBe(1000)
    expect(after.has(ROOT)).toBe(false)
    // 已经能显示的不用改，返回原表
    expect(revealChildLimits(nodes, after, "big/f10.txt", ROOT)).toBe(after)
    // 不在树里的路径也不改
    expect(revealChildLimits(nodes, before, "nope/x", ROOT)).toBe(before)
  })

  it("根下的子项排在上限之外时，根的上限也调大", () => {
    const nodes: FileTreeNode[] = Array.from({ length: 300 }, (_, i) => ({
      kind: "dir" as const,
      name: `d${i}`,
      path: `d${i}`,
      children: [],
    }))
    const after = revealChildLimits(nodes, new Map(), "d250/x.txt", ROOT)
    expect(after.get(ROOT)).toBe(400)
  })

  it("键盘导航只算已经显示出来的行", () => {
    const nodes: FileTreeNode[] = [
      { kind: "dir", name: "big", path: "big", children: files("big", 450) },
    ]
    const expanded = new Set([ROOT, "big"])
    expect(buildVisibleTreeRows(nodes, expanded, ROOT)).toHaveLength(452)
    expect(buildVisibleTreeRows(nodes, expanded, ROOT, new Map())).toHaveLength(
      202
    )
    expect(
      buildVisibleTreeRows(nodes, expanded, ROOT, new Map([["big", 400]]))
    ).toHaveLength(402)
  })
})
