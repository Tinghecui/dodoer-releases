"use client"

import { useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"
import { extractAppCommandError } from "@/lib/app-error"

// 文件树里「展开时被拒绝读取」的目录（绝对路径）。后端对无权读取的目录返回
// `permission_denied`，不再当成空目录；这里记下来，让目录行旁边显示「权限不足」。
// 放在模块级：懒加载在树组件里发生，读结果的是每一行，两边不必再传一层 props。
const unreadableDirs = new Set<string>()
const listeners = new Set<() => void>()

function notify() {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * 记一次目录展开的结果：`error` 是权限错误时记下这个目录，读成功或者是别的
 * 错误时清掉。只有集合真的变了才通知订阅者。
 */
export function recordDirExpand(absolutePath: string, error?: unknown) {
  const denied =
    error !== undefined &&
    extractAppCommandError(error)?.code === "permission_denied"
  const had = unreadableDirs.has(absolutePath)
  if (denied === had) return
  if (denied) unreadableDirs.add(absolutePath)
  else unreadableDirs.delete(absolutePath)
  notify()
}

/** 测试用：清空记录。 */
export function resetUnreadableDirs() {
  if (unreadableDirs.size === 0) return
  unreadableDirs.clear()
  notify()
}

export function useDirUnreadable(absolutePath: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => unreadableDirs.has(absolutePath),
    () => false
  )
}

export function UnreadableDirNote() {
  const t = useTranslations("DirectoryBrowser")
  return (
    <span
      className="text-[11px] text-destructive not-first:ml-1"
      data-testid="file-tree-unreadable-dir"
    >
      {t("permissionDenied")}
    </span>
  )
}
