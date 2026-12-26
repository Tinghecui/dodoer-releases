"use client"

// 收件箱的条目（抢先版收件箱第二步）：收件箱上面分「待我处理」「与我有关」两栏。
// 「待我处理」是别人分享时请我做的事（请看一下 / 请验收 / 请接手）；「与我有关」
// 是原来那条流（新分享、留言、进组），再加上回执、@、我处理过的请求。
//
// 条目只在收件箱打开时拉（`inbox_items`），开着期间 `summary` 里的两个数变了再拉；
// 服务端没有条目（老控制面，`status.capabilities` 里没有 `inbox_items`）或者收件箱
// 只收邀请（分享总开关关着）时这里什么都不画、不去拉，收件箱和原来一样。谁能看
// 哪一条只由服务端判断。别人写的字（名字、标题、那一句话）一律按纯文字画。

import { useCallback, useEffect, useRef, useState } from "react"
import { Check } from "lucide-react"
import { useTranslations } from "next-intl"
import {
  INBOX_INTENT_RESULTS,
  INBOX_READ_MAX,
  teamInboxItemHandle,
  teamInboxItems,
  teamInboxItemsRead,
  useInboxItemsSupported,
  type TeamInboxItem,
  type TeamInboxItems,
  type TeamInboxResult,
} from "@/lib/cowork/inbox-items"
import { useCoworkText, type CoworkTextKey } from "@/lib/cowork/i18n"
import {
  TEAM_SIGNED_OUT_CODE,
  toCoworkTeamError,
  type CoworkTeamSummary,
} from "@/lib/cowork/team"
import { cn } from "@/lib/utils"
import {
  useCoworkTeamInboxMode,
  useCoworkTeamStore,
} from "@/stores/cowork-team-store"
import { SHARE_INTENT_TEXT } from "./share-session-dialog"

export type InboxColumn = "todo" | "related"

export const INBOX_RESULT_TEXT = {
  seen: "inboxResultSeen",
  pass: "inboxResultPass",
  issue: "inboxResultIssue",
  accept: "inboxResultAccept",
  decline: "inboxResultDecline",
} as const satisfies Partial<Record<TeamInboxResult, CoworkTextKey>>

type Patch = (fn: (summary: CoworkTeamSummary) => CoworkTeamSummary) => void

function withoutUnread(count: number) {
  return (s: CoworkTeamSummary): CoworkTeamSummary =>
    s.inboxItems
      ? {
          ...s,
          inboxItems: {
            ...s.inboxItems,
            unread: Math.max(0, s.inboxItems.unread - count),
          },
        }
      : s
}

function markReadLocally(items: TeamInboxItems, ids: Set<string>) {
  const read = (x: TeamInboxItem) => (ids.has(x.id) ? { ...x, read: true } : x)
  return { todo: items.todo.map(read), related: items.related.map(read) }
}

/**
 * 收件箱开着时的条目。`patch` 是收件箱改本地 `summary` 的那个函数（标了已读
 * 先把数字减掉）。标已读先在本地改掉，再发 `inbox_item_read`；失败不提示，下一次
 * 轮询以服务端为准。
 */
export function useInboxItems(open: boolean, patch: Patch) {
  const counts = useCoworkTeamStore((s) => s.summary?.inboxItems)
  // 分享总开关刚关上、旧 summary 还带着数的那几秒，收件箱已经换到只收邀请：
  // 不去拉，免得拿到 sharing_disabled 闪一下「加载失败」。
  const capable = useInboxItemsSupported()
  const full = useCoworkTeamInboxMode() === "full"
  const supported = capable && full
  const key = counts ? `${counts.todo}/${counts.unread}` : ""
  const [items, setItems] = useState<TeamInboxItems | null>(null)
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(true)
  const seq = useRef(0)
  // 自己标已读时改出来的数：这次变化不用重拉。
  const localKey = useRef<string | null>(null)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const reload = useCallback(() => {
    const n = ++seq.current
    teamInboxItems().then(
      (next) => {
        if (!alive.current || n !== seq.current) return
        setItems(next)
        setError(null)
      },
      (err: unknown) => {
        if (!alive.current || n !== seq.current) return
        const e = toCoworkTeamError(err)
        if (e.code === TEAM_SIGNED_OUT_CODE) return
        setError(e.message || e.code)
      }
    )
  }, [])

  // 换了档：上次的加载失败不再算数，开回来时重新拉，不把旧的「已关闭」带回来。
  const [errorFor, setErrorFor] = useState(supported)
  if (errorFor !== supported) {
    setErrorFor(supported)
    setError(null)
  }

  useEffect(() => {
    if (!open || !supported) return
    if (key === localKey.current) return
    localKey.current = null
    reload()
  }, [open, supported, key, reload])

  const markRead = useCallback(
    (list: readonly TeamInboxItem[]) => {
      const ids = list.filter((x) => !x.read).map((x) => x.id)
      if (ids.length === 0) return
      setItems((prev) => (prev ? markReadLocally(prev, new Set(ids)) : prev))
      patch(withoutUnread(ids.length))
      const next = useCoworkTeamStore.getState().summary?.inboxItems
      if (next) localKey.current = `${next.todo}/${next.unread}`
      for (let i = 0; i < ids.length; i += INBOX_READ_MAX)
        void teamInboxItemsRead(ids.slice(i, i + INBOX_READ_MAX)).catch(
          () => {}
        )
    },
    [patch]
  )

  /**
   * 处理一条请求：成功后它从「待我处理」挪到「与我有关」（照服务端回的那一条，
   * 别处已经处理过的也一样），本地的两个数跟着减。失败原样抛给卡片显示。
   */
  const handle = useCallback(
    async (item: TeamInboxItem, result: TeamInboxResult, note?: string) => {
      const r = await teamInboxItemHandle(item.id, result, note)
      if (!alive.current) return
      const done = r.item ?? { ...item, result, read: true }
      setItems((prev) =>
        prev
          ? {
              todo: prev.todo.filter((x) => x.id !== item.id),
              related: [done, ...prev.related.filter((x) => x.id !== item.id)],
            }
          : prev
      )
      patch((s) =>
        s.inboxItems
          ? {
              ...s,
              inboxItems: {
                todo: Math.max(0, s.inboxItems.todo - 1),
                unread: Math.max(0, s.inboxItems.unread - (item.read ? 0 : 1)),
              },
            }
          : s
      )
      const next = useCoworkTeamStore.getState().summary?.inboxItems
      if (next) localKey.current = `${next.todo}/${next.unread}`
    },
    [patch]
  )

  return { supported, items, error, reload, markRead, handle, setItems }
}

export type InboxItemsState = ReturnType<typeof useInboxItems>

/** 要只读打开的别人的会话。 */
export interface InboxOthersSession {
  owner: string
  ownerLabel: string
  id: string
  title: string
}

/**
 * 点开一条：自己的会话切过去；别人的会话交给 `onOpenOthers` 只读打开（它先查清
 * 是分享来的还是凭组长身份看到的，只读条和「接着做」要用）。调用方自己标已读、
 * 收起收件箱。
 */
export function openInboxItem(
  item: TeamInboxItem,
  me: string,
  handlers: {
    onOpenOwnSession?: (conversationId: number) => void | Promise<void>
    onOpenEntry?: () => void
    onOpenOthers: (session: InboxOthersSession) => void
  }
): void {
  handlers.onOpenEntry?.()
  if (item.owner === me) {
    const id = Number(item.session)
    // 盖着的只读视图先收起，不然切过去的自己的会话被它挡着。
    useCoworkTeamStore.getState().closeSharedSession()
    if (Number.isSafeInteger(id)) void handlers.onOpenOwnSession?.(id)
    return
  }
  handlers.onOpenOthers({
    owner: item.owner,
    ownerLabel: item.ownerLabel,
    id: item.session,
    title: item.title,
  })
}

/** 两栏的切换。 */
export function InboxColumnTabs({
  column,
  todo,
  onChange,
}: {
  column: InboxColumn
  todo: number
  onChange: (column: InboxColumn) => void
}) {
  const ct = useCoworkText()
  const tabs: { value: InboxColumn; label: string }[] = [
    {
      value: "todo",
      label:
        todo > 0
          ? ct("inboxColumnTodoCount", { count: String(todo) })
          : ct("inboxColumnTodo"),
    },
    { value: "related", label: ct("inboxColumnRelated") },
  ]
  return (
    <div role="tablist" className="flex gap-1 border-b px-1 pb-1">
      {tabs.map((tab) => (
        <button
          key={tab.value}
          type="button"
          role="tab"
          aria-selected={column === tab.value}
          data-inbox-column={tab.value}
          onClick={() => onChange(tab.value)}
          className={cn(
            "inline-flex h-6 items-center rounded-md px-2 text-[0.75rem] text-muted-foreground hover:bg-[var(--g-hover)] hover:text-foreground",
            column === tab.value &&
              "bg-[var(--g-sel)] font-medium text-foreground"
          )}
        >
          {tab.label}
        </button>
      ))}
    </div>
  )
}

/** 一张卡片的第一行：谁、要我做什么（或我怎么答复的）。 */
function headline(
  item: TeamInboxItem,
  ct: ReturnType<typeof useCoworkText>
): string {
  const intent = item.intent ? ct(SHARE_INTENT_TEXT[item.intent]) : ""
  const resultKey =
    item.result && item.result in INBOX_RESULT_TEXT
      ? INBOX_RESULT_TEXT[item.result as keyof typeof INBOX_RESULT_TEXT]
      : null
  if (item.kind === "request") {
    if (item.handledAt && resultKey)
      return ct("inboxHandledLine", {
        name: item.actorLabel,
        intent,
        result: ct(resultKey),
      })
    return ct("inboxRequestLine", { name: item.actorLabel, intent })
  }
  if (item.kind === "receipt") {
    if (item.result === "forwarded")
      return ct("inboxForwardedLine", { name: item.actorLabel })
    if (resultKey)
      return ct("inboxReceiptLine", {
        name: item.actorLabel,
        intent,
        result: ct(resultKey),
      })
  }
  return item.actorLabel
}

/**
 * 「待我处理」卡片上的处理按钮：按请求的种类给（看过了；通过 / 有问题；接手 /
 * 婉拒）。「有问题」先展开一行附言再发。没成功就留在原处，写明原因，可以再点。
 */
function InboxHandleBar({
  item,
  onHandle,
}: {
  item: TeamInboxItem
  onHandle: (
    item: TeamInboxItem,
    result: TeamInboxResult,
    note?: string
  ) => Promise<void>
}) {
  const ct = useCoworkText()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [noting, setNoting] = useState(false)
  const [note, setNote] = useState("")
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  if (!item.intent) return null
  const results: readonly TeamInboxResult[] = INBOX_INTENT_RESULTS[item.intent]

  const send = (result: TeamInboxResult, withNote?: string) => {
    setBusy(true)
    setError(null)
    onHandle(item, result, withNote?.trim() || undefined).then(
      () => {
        if (alive.current) setBusy(false)
      },
      (err: unknown) => {
        if (!alive.current) return
        setBusy(false)
        const e = toCoworkTeamError(err)
        if (e.code === TEAM_SIGNED_OUT_CODE) return
        setError(e.message || e.code)
      }
    )
  }

  return (
    <div data-inbox-handle="" className="flex flex-col gap-1 px-1">
      {noting ? (
        <div className="flex items-center gap-1">
          <input
            data-inbox-handle-note=""
            value={note}
            maxLength={200}
            disabled={busy}
            onChange={(event) => setNote(event.target.value)}
            placeholder={ct("inboxHandleNotePlaceholder")}
            aria-label={ct("inboxHandleNotePlaceholder")}
            className="h-6 min-w-0 flex-1 rounded-md border border-input bg-background px-1.5 text-[0.75rem]"
          />
          <button
            type="button"
            data-inbox-handle-send=""
            disabled={busy}
            onClick={() => send("issue", note)}
            className="inline-flex h-6 shrink-0 items-center rounded-md bg-primary px-2 text-[0.6875rem] text-primary-foreground hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
          >
            {ct("inboxHandleSend")}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setNoting(false)}
            className="inline-flex h-6 shrink-0 items-center rounded-md px-2 text-[0.6875rem] text-muted-foreground hover:bg-[var(--g-hover)] hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
          >
            {ct("inboxHandleCancel")}
          </button>
        </div>
      ) : (
        <div className="flex gap-1">
          {results.map((result, index) => (
            <button
              key={result}
              type="button"
              data-inbox-handle-result={result}
              disabled={busy}
              onClick={() =>
                result === "issue" ? setNoting(true) : send(result)
              }
              className={cn(
                "inline-flex h-6 shrink-0 items-center rounded-md px-2 text-[0.6875rem] disabled:pointer-events-none disabled:opacity-50",
                index === 0
                  ? "bg-primary text-primary-foreground hover:bg-primary/90"
                  : "text-muted-foreground hover:bg-[var(--g-hover)] hover:text-foreground"
              )}
            >
              {ct(INBOX_RESULT_TEXT[result as keyof typeof INBOX_RESULT_TEXT])}
            </button>
          ))}
        </div>
      )}
      {error !== null && (
        <p className="text-[0.6875rem] break-words text-destructive">
          {ct("inboxHandleFailed", { message: error })}
        </p>
      )}
    </div>
  )
}

/**
 * 条目列表（一栏）。空的时候 `empty` 给了就显示它。给了 `onHandle`，没处理的
 * 请求下面画处理按钮。
 */
export function InboxItemList({
  items,
  empty,
  onOpen,
  onMarkRead,
  onHandle,
}: {
  items: readonly TeamInboxItem[]
  empty?: string
  onOpen: (item: TeamInboxItem) => void
  onMarkRead: (item: TeamInboxItem) => void
  onHandle?: (
    item: TeamInboxItem,
    result: TeamInboxResult,
    note?: string
  ) => Promise<void>
}) {
  const ct = useCoworkText()
  const t = useTranslations("CoworkTeam")
  if (items.length === 0)
    return empty ? (
      <p className="px-2 py-2 text-[0.75rem] text-muted-foreground">{empty}</p>
    ) : null
  return (
    <ul className="flex flex-col gap-px" data-inbox-items="">
      {items.map((item) => (
        <li
          key={item.id}
          data-inbox-entry={`item:${item.id}`}
          data-read={item.read ? "true" : "false"}
          className="group flex min-w-0 flex-col gap-1 rounded-[0.625rem] px-1 py-1 hover:bg-[var(--g-hover)]"
        >
          <div className="flex min-w-0 items-start gap-1">
            <button
              type="button"
              data-inbox-item-open=""
              onClick={() => onOpen(item)}
              className="flex min-w-0 flex-1 flex-col items-start gap-0.5 rounded-md px-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="flex w-full items-center gap-1 text-[0.6875rem] text-muted-foreground">
                {!item.read && (
                  <span
                    aria-hidden="true"
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--st-unread)]"
                  />
                )}
                <span dir="auto" className="min-w-0 truncate">
                  {headline(item, ct)}
                </span>
              </span>
              <span dir="auto" className="w-full truncate text-[0.8125rem]">
                {item.title || item.session}
              </span>
              {item.excerpt && (
                <span
                  dir="auto"
                  className="w-full text-[0.75rem] break-words whitespace-pre-wrap text-muted-foreground"
                >
                  {item.excerpt}
                </span>
              )}
              {item.kind === "receipt" && item.result === "forwarded" && (
                <span className="w-full text-[0.6875rem] text-muted-foreground">
                  {ct("inboxForwardedNote")}
                </span>
              )}
            </button>
            {!item.read && (
              <button
                type="button"
                data-inbox-item-read=""
                onClick={() => onMarkRead(item)}
                aria-label={t("inboxMarkRead")}
                title={t("inboxMarkRead")}
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-[var(--g-hover)] hover:text-foreground"
              >
                <Check aria-hidden="true" className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          {onHandle && item.kind === "request" && !item.handledAt && (
            <InboxHandleBar item={item} onHandle={onHandle} />
          )}
        </li>
      ))}
    </ul>
  )
}

/** 条目没拉到：说一句、给个重试。 */
export function InboxItemsError({
  message,
  onRetry,
}: {
  message: string
  onRetry: () => void
}) {
  const ct = useCoworkText()
  const t = useTranslations("CoworkTeam")
  return (
    <div className="flex flex-col items-start gap-1 px-2 py-1 text-[0.75rem] text-destructive">
      <span className="break-words">
        {ct("inboxItemsLoadFailed", { message })}
      </span>
      <button
        type="button"
        onClick={onRetry}
        className="rounded px-1 text-primary underline-offset-2 hover:underline"
      >
        {t("retry")}
      </button>
    </div>
  )
}
