import { describe, expect, it } from "vitest"

import { buildFileTabId } from "@/lib/file-tab-id"
import { workingDiffTabIdsForFolder } from "./working-diff-refresh"

// 提交成功后要重读的：这个项目里开着的四种 HEAD ↔ 工作区差异标签
// （ACanvasHERE/dodoer#2258）。分支比较、提交差异、别的项目都不算。
describe("workingDiffTabIdsForFolder", () => {
  const all = buildFileTabId({ kind: "diff-working-all", folderId: 7 })
  const one = buildFileTabId({
    kind: "diff-working",
    folderId: 7,
    path: "src/a.ts",
  })
  const unified = buildFileTabId({
    kind: "diff-working-unified",
    folderId: 7,
    path: "src/a.ts",
  })
  const overview = buildFileTabId({
    kind: "diff-working-overview",
    folderId: 7,
    path: "b.md",
  })

  it("picks every working tree diff of the folder, in tab order", () => {
    expect(
      workingDiffTabIdsForFolder([one, all, unified, overview], 7)
    ).toEqual([one, all, unified, overview])
  })

  it("leaves out other folders, branch and commit diffs, files and junk", () => {
    const ids = [
      buildFileTabId({ kind: "diff-working-all", folderId: 8 }),
      buildFileTabId({ kind: "diff-working", folderId: 8, path: "src/a.ts" }),
      buildFileTabId({
        kind: "diff-branch",
        folderId: 7,
        branch: "main",
        path: null,
      }),
      buildFileTabId({
        kind: "diff-branch-overview",
        folderId: 7,
        branch: "main",
        path: "src/a.ts",
      }),
      buildFileTabId({
        kind: "diff-commit",
        folderId: 7,
        commit: "abc1234",
        path: null,
      }),
      buildFileTabId({ kind: "file", path: "/repo/src/a.ts" }),
      buildFileTabId({ kind: "browser", id: "t1" }),
      "diff:working:x:broken",
      "",
      all,
    ]
    expect(workingDiffTabIdsForFolder(ids, 7)).toEqual([all])
  })

  it("is empty when the folder has no working tree diff open", () => {
    expect(workingDiffTabIdsForFolder([], 7)).toEqual([])
    expect(
      workingDiffTabIdsForFolder(
        [buildFileTabId({ kind: "diff-working-all", folderId: 1 })],
        7
      )
    ).toEqual([])
  })
})
