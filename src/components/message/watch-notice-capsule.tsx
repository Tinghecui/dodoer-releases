"use client"

// 调度员巡检发进对话的提醒（`watch-notice.ts`）。技术上是用户消息，但不是用户
// 说的话：画成和「执行过程」一样的胶囊，默认收起，点开看提醒全文。

import { memo, useId, useState } from "react"
import { useTranslations } from "next-intl"

import type { AdaptedContentPart } from "@/lib/adapters/ai-elements-adapter"
import { RowChevron } from "./activity/activity-row"

export const WatchNoticeCapsule = memo(function WatchNoticeCapsule({
  parts,
}: {
  parts: AdaptedContentPart[]
}) {
  const t = useTranslations("Folder.chat.messageList")
  const [open, setOpen] = useState(false)
  const bodyId = useId()

  const text = parts
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n")
    .trim()
  const firstLine = text.split("\n").find((line) => line.trim()) ?? ""

  return (
    <div className="flex w-full min-w-0 flex-col gap-2" data-watch-notice="">
      <button
        type="button"
        className="activity-capsule group/row flex h-8 w-fit max-w-full min-w-0 cursor-pointer select-none items-center gap-2 rounded-full bg-activity-capsule px-4 text-xs transition-colors hover:bg-activity-capsule-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-expanded={open}
        aria-controls={bodyId}
        title={t("watchNoticeHint")}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="shrink-0 font-semibold text-foreground">
          {t("watchNotice")}
        </span>
        {firstLine ? (
          <span className="activity-mono min-w-0 truncate text-activity-muted-strong">
            {firstLine}
          </span>
        ) : null}
        <RowChevron open={open} always className="mb-0 mt-0" />
      </button>
      {open ? (
        <div
          id={bodyId}
          className="whitespace-pre-wrap break-words px-4 text-xs text-muted-foreground"
        >
          <div className="mb-1 text-activity-muted-strong">
            {t("watchNoticeHint")}
          </div>
          {text}
        </div>
      ) : null}
    </div>
  )
})
