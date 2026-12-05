"use client"

import { FileWarning } from "lucide-react"
import { useTranslations } from "next-intl"

import { gitShowFile, readFilePreview } from "@/lib/api"
import {
  extractAppCommandError,
  isNotFoundError,
  toErrorMessage,
} from "@/lib/app-error"

// 提交页右侧文本差异的两侧内容，或者说明为什么没法以文本预览。
export type CommitDiffNotice =
  | { kind: "too-large" }
  | { kind: "binary" }
  | { kind: "error"; message: string }

export type CommitTextDiffResult =
  | { kind: "text"; original: string; modified: string }
  | CommitDiffNotice

// 后端 git_show_file（HEAD 一侧）对二进制报「Binary files are not supported」，
// read_text_full（工作区一侧，read_file_preview 用它）对二进制报「Binary files
// are not supported in preview」、超过上限报「File is too large to open in
// editor」。这几句原话是 AppCommandError 的 message，detail 里放的是文件名或
// 大小，所以 message 和 detail 都看。
const BINARY_PATTERN = /^Binary files are not supported/i
const TOO_LARGE_PATTERN = /too large/i

function errorTexts(error: unknown): string[] {
  const appError = extractAppCommandError(error)
  if (appError) return [appError.message, appError.detail ?? ""]
  return [toErrorMessage(error)]
}

function matches(error: unknown, pattern: RegExp): boolean {
  return errorTexts(error).some((text) => pattern.test(text.trim()))
}

/**
 * 并发读提交页一个文本文件的两侧：HEAD 一侧按 `originalFile`（改名的文件用旧名，
 * #527）取，untracked 的当作空；工作区一侧读预览，文件已删（not_found）当作空。
 * 两侧都读到就是文本差异；否则按 二进制 > 过大 > 其他 的顺序给出原因：
 * 任一侧报二进制算二进制，工作区一侧报过大算过大，其余算读取失败并带原文。
 */
export async function loadTextDiffSides(
  folderPath: string,
  file: string,
  originalFile: string,
  isUntracked: boolean
): Promise<CommitTextDiffResult> {
  const [head, worktree] = await Promise.allSettled([
    isUntracked ? Promise.resolve("") : gitShowFile(folderPath, originalFile),
    readFilePreview(folderPath, file).then(
      (r) => r.content,
      (error: unknown) => {
        if (isNotFoundError(error)) return ""
        throw error
      }
    ),
  ])

  if (head.status === "fulfilled" && worktree.status === "fulfilled") {
    return { kind: "text", original: head.value, modified: worktree.value }
  }

  const headError = head.status === "rejected" ? head.reason : undefined
  const worktreeError =
    worktree.status === "rejected" ? worktree.reason : undefined
  const failures = [headError, worktreeError].filter(
    (error) => error !== undefined
  )

  if (failures.some((error) => matches(error, BINARY_PATTERN))) {
    return { kind: "binary" }
  }
  if (
    worktreeError !== undefined &&
    matches(worktreeError, TOO_LARGE_PATTERN)
  ) {
    return { kind: "too-large" }
  }
  return {
    kind: "error",
    message: toErrorMessage(worktreeError ?? headError),
  }
}

export function CommitDiffNoticeView({ notice }: { notice: CommitDiffNotice }) {
  const t = useTranslations("Folder.commitDialog")
  const text =
    notice.kind === "binary"
      ? t("diffBinary")
      : notice.kind === "too-large"
        ? t("diffTooLarge")
        : t("diffLoadFailed", { message: notice.message })
  return (
    <>
      <div className="flex h-9 items-center gap-3 border-b bg-muted/50 px-3 text-xs text-muted-foreground">
        <span className="font-medium">{t("head")}</span>
        <span className="text-muted-foreground/60">↔</span>
        <span className="font-medium">{t("workingTree")}</span>
      </div>
      <div
        role="status"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-sm text-muted-foreground"
      >
        <FileWarning className="h-6 w-6" aria-hidden />
        <span className="max-w-md break-words">{text}</span>
      </div>
    </>
  )
}
