import type { FileTreeNode } from "@/lib/types"

/**
 * 文件树分批显示子项（#3210）。
 *
 * 文件树是直接递归渲染的（没有虚拟列表），一个有几千个文件的目录展开时会把
 * 每一行连同右键菜单一起挂进 DOM，主线程卡好几秒。所以每个展开的目录先只显示
 * 前 FILE_TREE_CHILD_PAGE_SIZE 个子项，末尾放一行「再显示 N 个」，点一下再多
 * 显示一批。每个目录显示到第几个记在一张表里（目录路径 → 上限），没记的按默认
 * 一页算。
 */
export const FILE_TREE_CHILD_PAGE_SIZE = 200

export type FileTreeChildLimits = ReadonlyMap<string, number>

/** 这个目录现在最多显示几个子项。 */
export function childLimitFor(
  limits: FileTreeChildLimits | undefined,
  dirPath: string
): number {
  return limits?.get(dirPath) ?? FILE_TREE_CHILD_PAGE_SIZE
}

/** 按上限截出要渲染的子项；没超过上限时原样返回（不复制数组）。 */
export function limitChildren<T>(
  children: readonly T[],
  limit: number
): readonly T[] {
  return children.length > limit ? children.slice(0, limit) : children
}

/** 点「再显示」以后的新上限：多显示一页，不超过总数。 */
export function nextChildLimit(current: number, total: number): number {
  return Math.min(total, current + FILE_TREE_CHILD_PAGE_SIZE)
}

/** 往表里多显示一页；返回新表。 */
export function showMoreChildren(
  limits: FileTreeChildLimits,
  dirPath: string,
  total: number
): FileTreeChildLimits {
  const next = new Map(limits)
  next.set(dirPath, nextChildLimit(childLimitFor(limits, dirPath), total))
  return next
}

function isOnPath(nodePath: string, targetPath: string): boolean {
  return nodePath === targetPath || targetPath.startsWith(`${nodePath}/`)
}

/**
 * 让 targetPath 这一行能被渲染出来：从根往下走，路上每一层如果通往目标的那个
 * 子项排在上限之外，就把这一层的上限调大（按整页对齐）到能盖住它。
 * 不用改时返回原来的表（同一个引用），方便 setState 跳过重渲染。
 */
export function revealChildLimits(
  nodes: readonly FileTreeNode[],
  limits: FileTreeChildLimits,
  targetPath: string,
  rootPath: string
): FileTreeChildLimits {
  let next: Map<string, number> | null = null
  let items = nodes
  let parentPath = rootPath
  for (;;) {
    const index = items.findIndex((item) => isOnPath(item.path, targetPath))
    if (index === -1) break
    const current =
      (next ?? limits).get(parentPath) ?? FILE_TREE_CHILD_PAGE_SIZE
    if (index >= current) {
      next ??= new Map(limits)
      next.set(
        parentPath,
        Math.ceil((index + 1) / FILE_TREE_CHILD_PAGE_SIZE) *
          FILE_TREE_CHILD_PAGE_SIZE
      )
    }
    const item = items[index]
    if (item.path === targetPath || item.kind !== "dir") break
    items = item.children
    parentPath = item.path
  }
  return next ?? limits
}
