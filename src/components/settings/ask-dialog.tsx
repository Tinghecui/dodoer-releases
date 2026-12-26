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
import {
  askAnswered,
  askShown,
  useAskTurn,
  useNextRaised,
} from "@/hooks/use-ask-turn"
import { useReturnFocus } from "@/hooks/use-return-focus"

export interface Ask {
  title: string
  action: string
  run: () => void
}

/** 刚问出来的这一会儿不认点击：双击的第二下，点的是还没看过的一句 */
const UNREAD_MS = 300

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
  const nextRaised = useNextRaised()
  const open = ask !== null && turn
  // 收起来的那一会儿字还留着，也不挪地方
  const [wasOpen, setWasOpen] = useState(false)
  const [shown, setShown] = useState({ title: "", action: "", raised: false })
  if (open !== wasOpen) setWasOpen(open)
  if (
    open &&
    (!wasOpen || ask.title !== shown.title || ask.action !== shown.action)
  ) {
    setShown({ title: ask.title, action: ask.action, raised: nextRaised })
  }
  // 一句接着一句问的时候弹窗不关：焦点回到「继续编辑」，回车按重了不会连着答应
  const stayRef = useRef<HTMLButtonElement | null>(null)
  const askedAtRef = useRef(0)
  useEffect(() => {
    if (!open) return
    askShown(shown.raised)
    askedAtRef.current = performance.now()
    stayRef.current?.focus()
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
      <AlertDialogContent
        size="sm"
        data-raised={shown.raised || undefined}
        // 直接换过去，不滑：滑的那一会儿，老地方还是下一句的按钮
        className="transition-none data-raised:-translate-y-24 [@media(max-height:28rem)]:data-raised:-translate-y-14"
        {...returnFocus}
        onClickCapture={(event) => {
          if (performance.now() - askedAtRef.current < UNREAD_MS) {
            event.stopPropagation()
          }
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{shown.title}</AlertDialogTitle>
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
            {shown.action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
