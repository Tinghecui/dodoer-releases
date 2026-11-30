"use client"

/**
 * 目标会话输入框上方的调度员提示（#1730 第 6 行）：
 *
 * - 「调度员排队的消息」：调度员用 `send_to_session` 的 `queue` 排在后端、等这一轮
 *   结束才发的消息，每条一个取消按钮。排队只在后端内存里，这里只是看和取消；
 *   列表以后端为准（`list_dispatch_queue` 加 `dispatch-queue://changed`）。
 * - 「由调度员代答」：调度员在用户授权后代答的权限请求、提问、计划审批，写明答了
 *   什么和用户授权的原话（`list_dispatch_answers` 加 `dispatch-answer://recorded`）。
 *   卡片答掉以后就从输入框上方消失了，代答的记录留在这里，用户看过可以收起。
 *
 * 两样都没有时什么都不画。
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Bot, X } from "lucide-react"
import { toast } from "sonner"

import {
  cancelDispatchQueueItem,
  listDispatchAnswers,
  listDispatchQueue,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { onTransportReconnect, subscribe } from "@/lib/platform"
import {
  DISPATCH_ANSWER_RECORDED_EVENT,
  DISPATCH_QUEUE_CHANGED_EVENT,
  type DispatchAnswerRecord,
  type DispatchQueueChange,
  type DispatchQueuedMessage,
} from "@/lib/types"
import { cn } from "@/lib/utils"
import { COARSE_BOX_32, COARSE_HIT_32 } from "@/lib/touch-target"

/** 一次最多显示几条代答记录（新的那几条）。 */
const ANSWERS_SHOWN = 3

/** 用户收起过的代答记录。只在这个窗口里记着：记录本身也只在后端内存里。 */
const dismissedAnswers = new Set<string>()

function answerKey(record: DispatchAnswerRecord): string {
  return `${record.conversation_id}:${record.prompt_id}@${record.answered_at}`
}

function mergeAnswers(
  prev: DispatchAnswerRecord[],
  incoming: DispatchAnswerRecord[]
): DispatchAnswerRecord[] {
  const seen = new Set(prev.map(answerKey))
  const next = [...prev]
  for (const record of incoming) {
    const key = answerKey(record)
    if (seen.has(key)) continue
    seen.add(key)
    next.push(record)
  }
  return next
}

type AnswerKind = "permission" | "question" | "plan" | "other"

function kindOf(record: DispatchAnswerRecord): AnswerKind {
  return record.kind === "permission" ||
    record.kind === "question" ||
    record.kind === "plan"
    ? record.kind
    : "other"
}

export function DispatchNotices({
  conversationId,
}: {
  conversationId: number | null | undefined
}) {
  const t = useTranslations("Folder.chat.dispatchNotices")
  const [queue, setQueue] = useState<DispatchQueuedMessage[]>([])
  const [answers, setAnswers] = useState<DispatchAnswerRecord[]>([])
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(
    () => new Set(dismissedAnswers)
  )
  const [cancelling, setCancelling] = useState<ReadonlySet<string>>(
    () => new Set()
  )
  // 读列表的请求还在路上时来了事件：事件比这次读到的新，读到的排队列表不要了。
  const queueGenRef = useRef(0)

  const reload = useCallback((id: number, isCurrent: () => boolean) => {
    const gen = queueGenRef.current
    listDispatchQueue(id)
      .then((items) => {
        if (!isCurrent() || queueGenRef.current !== gen) return
        setQueue(items.filter((item) => item.status === "waiting"))
      })
      // 读不到（老后端没有这个接口、还没连上）就当没有，不打扰用户。
      .catch(() => {})
    listDispatchAnswers(id)
      .then((records) => {
        if (!isCurrent()) return
        setAnswers((prev) => mergeAnswers(prev, records))
      })
      .catch(() => {})
  }, [])

  useEffect(() => {
    setQueue([])
    setAnswers([])
    if (conversationId == null) return
    const id = conversationId
    let disposed = false
    const isCurrent = () => !disposed
    const unsubs: Array<() => void> = []
    const keep = (fn: () => void) => {
      if (disposed) fn()
      else unsubs.push(fn)
    }

    void subscribe<DispatchQueueChange>(
      DISPATCH_QUEUE_CHANGED_EVENT,
      (change) => {
        if (disposed || change.conversation_id !== id) return
        queueGenRef.current += 1
        setQueue(change.items.filter((item) => item.status === "waiting"))
      }
    )
      .then(keep)
      .catch(() => {})
    void subscribe<DispatchAnswerRecord>(
      DISPATCH_ANSWER_RECORDED_EVENT,
      (record) => {
        if (disposed) return
        if (record.conversation_id !== id && record.shown_on !== id) return
        setAnswers((prev) => mergeAnswers(prev, [record]))
      }
    )
      .then(keep)
      .catch(() => {})
    // 断线期间的事件丢了，重连后再读一遍。
    const offReconnect = onTransportReconnect(() => reload(id, isCurrent))
    if (offReconnect) unsubs.push(offReconnect)

    reload(id, isCurrent)
    return () => {
      disposed = true
      for (const fn of unsubs) fn()
    }
  }, [conversationId, reload])

  const cancel = useCallback(
    async (queueId: string) => {
      setCancelling((prev) => new Set(prev).add(queueId))
      try {
        const cancelled = await cancelDispatchQueueItem(queueId)
        // 取消成功和「已经发出去了」都从列表里拿掉：这条都不会再等着发了。
        setQueue((prev) => prev.filter((item) => item.queue_id !== queueId))
        if (!cancelled) toast.info(t("alreadySent"))
      } catch (error) {
        toast.error(t("cancelFailed"), {
          description: toErrorMessage(error),
        })
      } finally {
        setCancelling((prev) => {
          const next = new Set(prev)
          next.delete(queueId)
          return next
        })
      }
    },
    [t]
  )

  const dismiss = useCallback((record: DispatchAnswerRecord) => {
    const key = answerKey(record)
    dismissedAnswers.add(key)
    setDismissed((prev) => new Set(prev).add(key))
  }, [])

  const shownAnswers = answers
    .filter((record) => !dismissed.has(answerKey(record)))
    .slice(-ANSWERS_SHOWN)

  if (queue.length === 0 && shownAnswers.length === 0) return null

  return (
    <div className="flex flex-col gap-1.5" data-dispatch-notices="">
      {queue.length > 0 && (
        <section
          aria-label={t("queueTitle")}
          className="flex flex-col gap-1"
          data-dispatch-queue=""
        >
          <div className="flex items-center gap-1 px-1 text-3xs text-muted-foreground">
            <Bot aria-hidden="true" className="size-3 shrink-0" />
            <span>{t("queueTitle")}</span>
            <span className="text-muted-foreground/70">{t("queueHint")}</span>
          </div>
          <ul className="flex flex-col gap-1">
            {queue.map((item) => (
              <li
                key={item.queue_id}
                data-dispatch-queue-item={item.queue_id}
                className="flex items-center gap-1 rounded-md bg-[var(--g-fill1)] px-1.5 py-1 text-3xs"
              >
                <span
                  className="min-w-0 flex-1 truncate text-foreground/90"
                  title={item.text}
                >
                  {item.text}
                </span>
                <button
                  type="button"
                  onClick={() => void cancel(item.queue_id)}
                  disabled={cancelling.has(item.queue_id)}
                  aria-label={t("cancel")}
                  title={t("cancel")}
                  className={cn(
                    "flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50",
                    COARSE_BOX_32,
                    COARSE_HIT_32
                  )}
                >
                  <X aria-hidden="true" className="size-3" />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {shownAnswers.map((record) => (
        <div
          key={answerKey(record)}
          data-dispatch-answer={record.prompt_id}
          className="flex items-start gap-1.5 rounded-md border border-border bg-card px-2 py-1.5 text-3xs"
        >
          <Bot
            aria-hidden="true"
            className="mt-px size-3 shrink-0 text-muted-foreground"
          />
          <div className="min-w-0 flex-1">
            <div className="break-words text-foreground/90">
              <span className="font-medium">{t("answeredBy")}</span>
              {" · "}
              {record.answer
                ? t("answered", {
                    kind: t(`kind.${kindOf(record)}`),
                    answer: record.answer,
                  })
                : t(`kind.${kindOf(record)}`)}
            </div>
            <div className="break-words whitespace-pre-wrap text-muted-foreground">
              {t("authorization", { text: record.authorization })}
            </div>
          </div>
          <button
            type="button"
            onClick={() => dismiss(record)}
            aria-label={t("dismiss")}
            title={t("dismiss")}
            className={cn(
              "flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
              COARSE_BOX_32,
              COARSE_HIT_32
            )}
          >
            <X aria-hidden="true" className="size-3" />
          </button>
        </div>
      ))}
    </div>
  )
}
