"use client"

import { useState } from "react"
import { Loader2 } from "lucide-react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { FOCUS_FIRST, useReturnFocus } from "@/hooks/use-return-focus"
import { useSkillFailureText } from "@/hooks/use-skill-failure-text"
import { useStillMounted } from "@/hooks/use-still-mounted"
import { toErrorMessage } from "@/lib/app-error"
import { copySkill, type CopySource } from "@/lib/copy-skill"

export interface CopySkillRequest {
  /** 界面上的名字 */
  name: string
  source: CopySource
  suggestedId: string
  /** 要复制的那份还在存的话，等它存完 */
  ready?: () => Promise<unknown> | undefined
}

/** 复制好了；`stillOpen` 是对话框还开着（没等到就关掉的，不再打开那一份） */
type OnCopied = (id: string, stillOpen: boolean) => void

/** 「复制一份」：起个新名字，放进中央目录 */
export function CopySkillDialog({
  request,
  onClose,
  onCopied,
}: {
  request: CopySkillRequest | null
  onClose: () => void
  onCopied: OnCopied
}) {
  const returnFocus = useReturnFocus()
  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent
        className="sm:max-w-[27.5rem]"
        {...returnFocus}
        aria-describedby={undefined}
      >
        {request && (
          <CopySkillForm
            request={request}
            onClose={onClose}
            onCopied={onCopied}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function CopySkillForm({
  request,
  onClose,
  onCopied,
}: {
  request: CopySkillRequest
  onClose: () => void
  onCopied: OnCopied
}) {
  const t = useTranslations("SkillsPage")
  const failureText = useSkillFailureText()
  const [id, setId] = useState(request.suggestedId)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const stillOpen = useStillMounted()

  const submit = async () => {
    const newId = id.trim()
    if (!newId || busy) return
    setBusy(true)
    setError(null)
    try {
      await request.ready?.()
      // 等的时候取消了：还没发出去，就不复制了
      if (!stillOpen()) return
      const item = await copySkill(request.source, newId)
      onCopied(item.id, stillOpen())
    } catch (err) {
      setError(failureText(toErrorMessage(err)))
      setBusy(false)
    }
  }

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <DialogHeader>
        {/* 名字很长又不断开的也折行：不折的话整个弹窗被撑宽，按钮出屏 */}
        <DialogTitle className="wrap-anywhere">
          {t("copyDialog.title", { name: request.name })}
        </DialogTitle>
      </DialogHeader>
      <div className="space-y-1.5">
        <Input
          {...FOCUS_FIRST}
          value={id}
          // 等的时候锁住：框里写着什么，就是要用的什么。不用 `disabled`，焦点会丢
          readOnly={busy}
          className={busy ? "opacity-50" : undefined}
          onChange={(e) => {
            setId(e.target.value)
            setError(null)
          }}
          aria-label={t("mine.newName")}
          aria-invalid={error != null || undefined}
        />
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          {t("cancel")}
        </Button>
        <Button type="submit" disabled={busy || !id.trim()}>
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {t("copyDialog.confirm")}
        </Button>
      </DialogFooter>
    </form>
  )
}
