"use client"

import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { askAnswered, useAskPlace, useAskTurn } from "@/hooks/use-ask-turn"
import { useReturnFocus } from "@/hooks/use-return-focus"

export interface Ask {
  title: string
  action: string
  run: () => void
}

/** 只有一句话的确认：接着编辑，还是真的这么做。前面还有别的在问就先等着 */
export function AskDialog({
  ask,
  onClose,
}: {
  ask: Ask | null
  onClose: () => void
}) {
  const t = useTranslations("SkillsPage")
  const returnFocus = useReturnFocus()
  const turn = useAskTurn(ask !== null)
  const open = ask !== null && turn
  // 收起来的那一会儿字还留着
  const [text, setText] = useState({ title: "", action: "" })
  if (open && (ask.title !== text.title || ask.action !== text.action)) {
    setText({ title: ask.title, action: ask.action })
  }
  // 紧跟着上一句的换个高度，头 0.3 秒不认点击
  const { shown, place } = useAskPlace(
    open,
    ask ? `${ask.title}\n${ask.action}` : ""
  )
  // 一句接着一句问的时候弹窗不关：焦点回到「继续编辑」，回车按重了不会连着答应
  const stayRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    if (open) stayRef.current?.focus()
  }, [open, shown])
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (next) return
        onClose()
        askAnswered()
      }}
    >
      <AlertDialogContent size="sm" {...returnFocus} {...place}>
        <AlertDialogHeader>
          {/* 名字很长又不断开的也折行：不折的话整个弹窗被撑宽，按钮出屏 */}
          <AlertDialogTitle className="wrap-anywhere">
            {text.title}
          </AlertDialogTitle>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel ref={stayRef}>
            {t("mine.unsaved.stay")}
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={(event) => {
              // 先收起这一句再去做：做的时候可能接着问下一句，等弹窗自己来收，
              // 会把下一句也收掉
              event.preventDefault()
              onClose()
              askAnswered()
              ask?.run()
            }}
          >
            {text.action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
