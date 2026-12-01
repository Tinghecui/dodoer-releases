"use client"

import { memo, useMemo } from "react"
import { useTranslations } from "next-intl"

import type { FoldSegment } from "@/lib/activity/fold-segments"
import type { ActivityModel } from "@/lib/activity/types"
import { ActivityParts, ContentPartsRenderer } from "../content-parts-renderer"
import { RowChevron } from "./activity-row"
import { useDisclosure } from "./disclosure-store"

/**
 * 一轮已结束、被折叠的回复，头部下面的样子：成段文字按原来的顺序摆在外面，
 * 它们之间的步骤各收成一个条目，点开是那几步的时间线（`fold-segments.ts`）。
 */
export const FoldedSegments = memo(function FoldedSegments({
  segments,
  model,
}: {
  segments: FoldSegment[]
  /** 整轮的模型：条目借它的摘要（恢复了的失败），只换成自己那几行。 */
  model: ActivityModel
}) {
  return (
    <div className="mt-3 space-y-3" data-folded-segments="">
      {segments.map((segment) =>
        segment.type === "prose" ? (
          // 和它在时间线上（`prose:<位置>`）是同一个动画键。
          <div key={segment.key} data-motion-key={`prose:${segment.index}`}>
            <ContentPartsRenderer parts={segment.parts} role="assistant" />
          </div>
        ) : (
          <SegmentEntry key={segment.key} segment={segment} model={model} />
        )
      )}
    </div>
  )
})

const SegmentEntry = memo(function SegmentEntry({
  segment,
  model,
}: {
  segment: Extract<FoldSegment, { type: "steps" }>
  model: ActivityModel
}) {
  const t = useTranslations("Folder.chat.activity")
  // 记在外面：虚拟列表回收这一行、回复重建以后，点开的条目还开着；
  // 头部「失败几个」也从这里打开它。
  const [open, setOpen] = useDisclosure(segment.key, { defaultOpen: false })
  const chunk = useMemo(
    () => ({ ...model, items: segment.items }),
    [model, segment.items]
  )
  // 没有工具步骤时：只有思考的写「思考」，免得和头部的「执行过程」重名；
  // 混着计划、过渡句的还用「执行过程」。
  const label =
    segment.steps > 0
      ? t("header.steps", { count: segment.steps })
      : segment.items.every(
            (item) => item.type === "step" && item.step.type === "thought"
          )
        ? t("row.thought")
        : t("header.label")
  return (
    <div data-fold-segment={segment.key}>
      <button
        type="button"
        className="group/row flex min-h-6 items-start gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span className="py-1">{label}</span>
        <RowChevron open={open} always />
      </button>
      {/* 收着时，还在跑的委托、子智能体照旧露在外面。 */}
      <ActivityParts model={chunk} isStreaming={false} pinnedOnly={!open} />
    </div>
  )
})
