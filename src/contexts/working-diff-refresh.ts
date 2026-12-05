import { parseFileTabId } from "@/lib/file-tab-id"

// 提交成功后要原地重读的标签（ACanvasHERE/dodoer#2258）：这个项目里开着的
// 四种 HEAD ↔ 工作区差异。分支比较（diff-branch*）、提交差异、别的项目的
// 差异都不在内。按标签原来的顺序返回。
const WORKING_DIFF_KINDS = new Set([
  "diff-working-all",
  "diff-working",
  "diff-working-unified",
  "diff-working-overview",
])

export function workingDiffTabIdsForFolder(
  tabIds: readonly string[],
  folderId: number
): string[] {
  return tabIds.filter((id) => {
    const parts = parseFileTabId(id)
    return (
      parts !== null &&
      WORKING_DIFF_KINDS.has(parts.kind) &&
      "folderId" in parts &&
      parts.folderId === folderId
    )
  })
}
