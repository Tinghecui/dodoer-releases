"use client"

// 「『某某』有没保存的改动」：配 `useUnsaved` 用的那一句，和填字的对话框怎么关。

import { useTranslations } from "next-intl"

import { AskDialog } from "@/components/settings/ask-dialog"
import { useUnsaved, type Unsaved } from "@/hooks/use-unsaved"

/** 「继续编辑」还是「不保存，离开」。`name`：哪一处的改动 */
export function UnsavedQuestion({
  name,
  unsaved,
}: {
  name: string
  unsaved: Pick<Unsaved, "leaving" | "confirm" | "cancel">
}) {
  const t = useTranslations("SkillsPage.mine.unsaved")
  return (
    <AskDialog
      ask={
        unsaved.leaving
          ? {
              title: t("title", { name }),
              action: t("discard"),
              run: unsaved.confirm,
            }
          : null
      }
      onClose={unsaved.cancel}
    />
  )
}

/**
 * 填字的对话框怎么关。点外面、按 Esc、点叉、点「取消」都走 `requestClose`：
 *   - 填过字的先问一句，答应了才关；
 *   - 正在保存时不关：关了就不知道存没存上，人多半会再填一遍，存出两份来。
 * 存好了由对话框自己调 `close`，不经过这里。`question` 放在对话框旁边。
 */
export function useDialogLeave({
  name,
  dirty,
  saving,
  close,
}: {
  name: string
  dirty: boolean
  saving: boolean
  close: () => void
}) {
  // 浏览器的后退不归对话框管，正存着时先记下，存完了再说
  const unsaved = useUnsaved(dirty, close, { asking: saving, busy: saving })
  return {
    requestClose: () => {
      if (!saving) unsaved.leave(close)
    },
    question: <UnsavedQuestion name={name} unsaved={unsaved} />,
  }
}
