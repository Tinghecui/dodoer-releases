"use client"

// 调度员聊天上方「派出去的活」：派出去的每件事一行，写着状态、标题、一句话、多久了。一件
// 事有几个会话的，点一下展开，里面每个会话一行。一个活都没派过时整条不显示。点一个会话
// 交给页面从右边滑出它。
//
// 一句话里的问题、步骤、结果是智能体写的，只当纯文字放进元素里，不渲染标记、链接、图片。

import { useId, useState, type ReactElement, type ReactNode } from "react"
import {
  Check,
  ChevronRight,
  CircleAlert,
  Clock,
  Hourglass,
  ListTodo,
  Loader2,
  MessageCircleQuestionMark,
  ShieldAlert,
  XCircle,
} from "lucide-react"
import { useFormatter, useLocale, useTranslations } from "next-intl"
import { toast } from "sonner"

import { formatRelative } from "@/components/conversations/sidebar-conversation-grouping"
import { Button } from "@/components/ui/button"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { useImeGuard } from "@/hooks/use-ime-guard"
import { useIsMobile } from "@/hooks/use-mobile"
import { moveDispatchSession, renameDispatchMatter } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { formatConversationTitle } from "@/lib/conversation-title"
import { AGENT_LABELS, type DbConversationSummary } from "@/lib/types"
import { cn } from "@/lib/utils"
import { markConversationAccepted } from "@/stores/conversation-seen-store"

import {
  canAccept,
  canAcceptMatter,
  countDispatchRows,
  matchingLast,
  type DispatchItem,
  type DispatchRow,
  type DispatchState,
} from "./dispatch-board-model"
import { useDispatchBoard } from "./use-dispatch-board"

/** 桌面上收起还是展开，记在这台设备上。手机每次进来都是收起的。 */
export const DISPATCH_BOARD_OPEN_KEY = "dodoer:dispatch-board-open:v1"

function readStoredOpen(): boolean {
  try {
    return localStorage.getItem(DISPATCH_BOARD_OPEN_KEY) !== "0"
  } catch {
    return true
  }
}

function storeOpen(open: boolean): void {
  try {
    localStorage.setItem(DISPATCH_BOARD_OPEN_KEY, open ? "1" : "0")
  } catch {
    // 存不进去只是下次照默认展开。
  }
}

/** 一件事的名字最多几个字，和服务端截短的是同一个数。 */
const MAX_NAME_CHARS = 60

const STATE_INK: Record<DispatchState, string> = {
  waiting: "text-[var(--st-run-ink)]",
  error: "text-[var(--st-fail-ink)]",
  stalled: "text-[var(--st-fail-ink)]",
  interrupted: "text-[var(--st-fail-ink)]",
  unread: "text-[var(--st-unread-ink)]",
  running: "text-muted-foreground",
  background: "text-muted-foreground",
  accepted: "text-muted-foreground",
}

/** 智能体报的错误代码 → 对话里已有的那句翻译。 */
const ERROR_TEXT = {
  turn_failed_refusal: "turnFailedRefusal",
  turn_failed_max_tokens: "turnFailedMaxTokens",
  turn_failed_max_turn_requests: "turnFailedMaxTurnRequests",
  turn_failed_unknown: "turnFailedUnknown",
  turn_failed_empty: "turnFailedEmpty",
  turn_failed_empty_protocol: "turnFailedEmptyProtocol",
  turn_failed_empty_metadata: "turnFailedEmptyMetadata",
  session_lost: "sessionLost",
  process_exited: "processExited",
} as const

function errorTextKey(code: string | undefined) {
  return code != null && Object.prototype.hasOwnProperty.call(ERROR_TEXT, code)
    ? ERROR_TEXT[code as keyof typeof ERROR_TEXT]
    : null
}

/** 行首的图标，和侧栏那一行用的是同一套样子。 */
function StateMark({ row }: { row: DispatchRow }) {
  const { state, live } = row
  if (state === "waiting") {
    const reason = live?.awaiting?.reason
    const Icon =
      reason === "permission"
        ? ShieldAlert
        : reason === "plan"
          ? ListTodo
          : MessageCircleQuestionMark
    return (
      <span className="inline-flex size-[1.125rem] items-center justify-center rounded-full bg-[var(--st-run-dot)] text-black">
        <Icon className="size-3" strokeWidth={2.25} />
      </span>
    )
  }
  switch (state) {
    case "error":
      return <CircleAlert className="size-3.5 text-destructive" />
    case "stalled":
      return <Clock className="size-3.5 text-destructive" />
    case "interrupted":
      return <XCircle className="size-3.5 text-destructive" />
    case "unread":
      return <span className="size-2 rounded-full bg-[var(--st-unread)]" />
    case "running":
      return (
        <span className="inline-flex motion-safe:animate-spin">
          <Loader2 className="size-3.5 text-[var(--st-run)]" />
        </span>
      )
    case "background":
      return <Hourglass className="size-3.5 text-[var(--st-run)]" />
    case "accepted":
      return <Check className="size-3.5 text-muted-foreground/70" />
  }
}

/** 这一行的那句话。 */
function useRowLine(row: DispatchRow, now: number): string {
  const t = useTranslations("Dispatcher.board")
  const tError = useTranslations("Folder.chat.acpConnections.backendErrors")
  const locale = useLocale()
  const { conversation, state, live } = row

  if (state === "waiting") {
    const { reason, text, via_child: viaChild } = live?.awaiting ?? {}
    const line =
      reason === "plan"
        ? t("waitingPlan")
        : reason === "permission"
          ? text
            ? t("waitingPermission", { text })
            : t("waitingPermissionNoText")
          : (text ?? t("waitingQuestion"))
    return viaChild ? t("viaChild", { line }) : line
  }

  if (state === "running" || state === "stalled") {
    const running = live?.running
    if (!running) return t("runningNoDetail")
    const step = running.plan
      ? t("runningPlan", running.plan)
      : running.steps_done > 0
        ? t("runningSteps", { count: running.steps_done })
        : running.doing
          ? null
          : t("runningJustStarted")
    const quiet =
      state === "stalled"
        ? t("stalledFor", {
            duration: formatRelative(running.last_progress_at, now, locale),
          })
        : null
    // 一个操作跑了很久：写是哪一个、多久了，挂住的命令靠它看出来。
    const long = running.long_step
    const longFor = long
      ? t("longStep", { duration: formatRelative(long.since, now, locale) })
      : null
    return [quiet, step, long?.label ?? running.doing, longFor]
      .filter(Boolean)
      .join(" · ")
  }

  const last = matchingLast(conversation, live?.last)
  if (state === "background") {
    const { background, children } = live ?? {}
    return [
      background ? t("background", { count: background }) : null,
      children ? t("children", { count: children }) : null,
      last?.text,
    ]
      .filter(Boolean)
      .join(" · ")
  }
  if (conversation.status !== "cancelled") return last?.text ?? t("done")
  if (conversation.interrupted_at) return t("interruptedByRestart")
  if (last?.kind === "lost") return t("interruptedLost")
  if (last?.kind !== "error") return t("interrupted")
  const agent =
    AGENT_LABELS[conversation.agent_type as keyof typeof AGENT_LABELS] ??
    conversation.agent_type
  if (last.code === "turn_failed_auth_required") {
    return t("errorSignIn", { agent })
  }
  const key = errorTextKey(last.code)
  return key ? tError(key, { agent }) : (last.text ?? t("error"))
}

const STATE_LABEL = {
  waiting: "stateWaiting",
  error: "stateError",
  stalled: "stateStalled",
  interrupted: "stateInterrupted",
  unread: "stateUnread",
  running: "stateRunning",
  background: "stateBackground",
  accepted: "stateAccepted",
} as const satisfies Record<DispatchState, string>

function useTitleOf(): (conversation: DbConversationSummary) => string {
  const t = useTranslations("Dispatcher.board")
  return (conversation) =>
    conversation.title
      ? formatConversationTitle(conversation.title)
      : t("untitled")
}

/** 一件事叫什么：只有一个会话的就是它的标题；没起过名字的用最早那个会话的标题。 */
function useNameOf(): (item: DispatchItem) => string {
  const titleOf = useTitleOf()
  return ({ matter, rows }) => {
    if (matter?.name) return matter.name
    const oldest = rows.reduce((a, b) =>
      b.conversation.id < a.conversation.id ? b : a
    )
    return titleOf(oldest.conversation)
  }
}

/** 能挪过去的一件事；`conversationId` 是里面随便一个会话，服务端靠它认。 */
interface MoveTarget {
  key: string
  conversationId: number
  name: string
}

interface MatterActions {
  targets: MoveTarget[]
  /** `to` 是 null：单独成一件。 */
  move: (conversationId: number, to: number | null) => void
  rename: (item: DispatchItem) => void
}

/** 右键、长按出菜单；没东西可选时和没有菜单一样。 */
function WithMenu({
  menu,
  children,
}: {
  menu: ReactNode
  children: ReactElement
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild disabled={menu == null}>
        {children}
      </ContextMenuTrigger>
      {menu != null && <ContextMenuContent>{menu}</ContextMenuContent>}
    </ContextMenu>
  )
}

function RenameMenuItem({
  item,
  actions,
}: {
  item: DispatchItem
  actions: MatterActions
}) {
  const t = useTranslations("Dispatcher.board")
  return (
    <ContextMenuItem onSelect={() => actions.rename(item)}>
      {t("renameMatter")}
    </ContextMenuItem>
  )
}

/** 一个会话的菜单；一样都没有时是 null。 */
function sessionMenu(
  item: DispatchItem,
  row: DispatchRow,
  actions: MatterActions | null
): ReactNode {
  if (!actions) return null
  const targets = actions.targets.filter((target) => target.key !== item.key)
  if (!item.matter && targets.length === 0) return null
  return (
    <SessionMenuItems
      item={item}
      row={row}
      targets={targets}
      actions={actions}
    />
  )
}

function SessionMenuItems({
  item,
  row,
  targets,
  actions,
}: {
  item: DispatchItem
  row: DispatchRow
  targets: MoveTarget[]
  actions: MatterActions
}) {
  const t = useTranslations("Dispatcher.board")
  const { id } = row.conversation
  return (
    <>
      {targets.length > 0 && (
        <ContextMenuSub>
          <ContextMenuSubTrigger>{t("moveTo")}</ContextMenuSubTrigger>
          <ContextMenuSubContent className="max-h-[min(24rem,var(--radix-context-menu-content-available-height))] max-w-[min(18rem,calc(100vw-1rem))] overflow-y-auto">
            {targets.map((target) => (
              <ContextMenuItem
                key={target.key}
                title={target.name}
                onSelect={() => actions.move(id, target.conversationId)}
              >
                <span className="min-w-0 truncate" dir="auto">
                  {target.name}
                </span>
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>
      )}
      {item.matter && (
        <>
          <ContextMenuItem onSelect={() => actions.move(id, null)}>
            {t("splitOff")}
          </ContextMenuItem>
          <ContextMenuSeparator />
          <RenameMenuItem item={item} actions={actions} />
        </>
      )}
    </>
  )
}

function BoardRow({
  row,
  now,
  menu,
  onOpen,
}: {
  row: DispatchRow
  now: number
  menu: ReactNode
  onOpen: (conversationId: number) => void
}) {
  const t = useTranslations("Dispatcher.board")
  const tCard = useTranslations("Folder.conversationCard")
  const locale = useLocale()
  const line = useRowLine(row, now)
  const { conversation, state } = row
  const title = useTitleOf()(conversation)

  const content = (
    <li
      className="flex items-center gap-1 rounded-md pe-1 hover:bg-foreground/5"
      data-dispatch-state={state}
    >
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        onClick={() => onOpen(conversation.id)}
      >
        <span
          className="flex size-[1.125rem] shrink-0 items-center justify-center"
          aria-hidden
        >
          <StateMark row={row} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="truncate text-sm" dir="auto" title={title}>
              {title}
            </span>
            <span className={cn("shrink-0 text-xs", STATE_INK[state])}>
              {t(STATE_LABEL[state])}
            </span>
          </span>
          <span
            className="block truncate text-xs text-muted-foreground"
            dir="auto"
            title={line}
          >
            {line}
          </span>
        </span>
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {formatRelative(row.since, now, locale)}
        </span>
      </button>
      {canAccept(state) && (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="shrink-0"
          aria-label={t("acceptSession", { title })}
          onClick={() =>
            markConversationAccepted(conversation.id, conversation.updated_at)
          }
        >
          {tCard("markAccepted")}
        </Button>
      )}
    </li>
  )
  return <WithMenu menu={menu}>{content}</WithMenu>
}

/** 「等你 1 · 在跑 1 · 做完没看 1」：一件事里各有几个会话。 */
function MatterCounts({ rows }: { rows: DispatchRow[] }) {
  const t = useTranslations("Dispatcher.board")
  const { waiting, problems, running, unread, accepted } =
    countDispatchRows(rows)
  const parts = [
    { state: "waiting", count: waiting, text: "countWaiting" },
    { state: "error", count: problems, text: "countProblems" },
    { state: "running", count: running, text: "countRunning" },
    { state: "unread", count: unread, text: "countUnread" },
    { state: "accepted", count: accepted, text: "acceptedCount" },
  ] as const
  return (
    <span className="min-w-0 shrink-[4] truncate text-xs text-muted-foreground">
      {parts
        .filter((part) => part.count > 0)
        .map((part, index) => (
          <span key={part.state}>
            {index > 0 && " · "}
            <span className={STATE_INK[part.state]}>
              {t(part.text, { count: part.count })}
            </span>
          </span>
        ))}
    </span>
  )
}

/** 有几个会话的一件事：收着是一行，点一下展开成里面的会话。 */
function MatterRow({
  item,
  now,
  actions,
  onOpen,
}: {
  item: DispatchItem
  now: number
  actions: MatterActions | null
  onOpen: (conversationId: number) => void
}) {
  const t = useTranslations("Dispatcher.board")
  const locale = useLocale()
  const format = useFormatter()
  const membersId = useId()
  const [open, setOpen] = useState(false)
  const titleOf = useTitleOf()
  const name = useNameOf()(item)
  const { rows, state } = item
  const urgent = rows[0]
  const line = t("matterLine", {
    title: titleOf(urgent.conversation),
    line: useRowLine(urgent, now),
  })
  // 一点就验收好几个：点之前把是哪几个全写出来，不截断。
  const toAccept = canAcceptMatter(item)
    ? rows.filter((row) => row.state === "unread")
    : []
  const titles = format.list(toAccept.map((row) => titleOf(row.conversation)))

  return (
    <li data-dispatch-state={state} data-dispatch-matter="">
      <WithMenu
        menu={actions && <RenameMenuItem item={item} actions={actions} />}
      >
        <div className="flex items-center gap-1 rounded-md pe-1 hover:bg-foreground/5">
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            aria-expanded={open}
            aria-controls={open ? membersId : undefined}
            onClick={() => setOpen(!open)}
          >
            <span
              className="flex size-[1.125rem] shrink-0 items-center justify-center"
              aria-hidden
            >
              <StateMark row={urgent} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-baseline gap-2">
                <span className="flex min-w-0 items-center gap-1">
                  <span className="truncate text-sm" dir="auto" title={name}>
                    {name}
                  </span>
                  <ChevronRight
                    className={cn(
                      "size-3.5 shrink-0 text-muted-foreground transition-transform rtl:rotate-180",
                      open && "rotate-90 rtl:rotate-90"
                    )}
                    aria-hidden
                  />
                </span>
                <MatterCounts rows={rows} />
              </span>
              {toAccept.length > 0 ? (
                <span
                  className="block text-xs wrap-anywhere text-muted-foreground"
                  dir="auto"
                >
                  {t("toAccept", { titles })}
                </span>
              ) : (
                <span
                  className="block truncate text-xs text-muted-foreground"
                  dir="auto"
                  title={line}
                >
                  {line}
                </span>
              )}
            </span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {formatRelative(item.since, now, locale)}
            </span>
          </button>
          {toAccept.length > 0 && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="shrink-0"
              aria-label={t("acceptMatterOf", { name, titles })}
              onClick={() => {
                for (const { conversation } of toAccept) {
                  markConversationAccepted(
                    conversation.id,
                    conversation.updated_at
                  )
                }
              }}
            >
              {t("acceptMatter")}
            </Button>
          )}
        </div>
      </WithMenu>
      {open && (
        <ul
          id={membersId}
          className="ms-[1.0625rem] border-s border-border ps-1.5"
        >
          {rows.map((row) => (
            <BoardRow
              key={row.conversation.id}
              row={row}
              now={now}
              menu={sessionMenu(item, row, actions)}
              onOpen={onOpen}
            />
          ))}
        </ul>
      )}
    </li>
  )
}

function BoardList({
  items,
  now,
  actions,
  onOpen,
}: {
  items: DispatchItem[]
  now: number
  actions: MatterActions | null
  onOpen: (conversationId: number) => void
}) {
  return (
    <ul>
      {items.map((item) =>
        item.matter ? (
          <MatterRow
            key={item.key}
            item={item}
            now={now}
            actions={actions}
            onOpen={onOpen}
          />
        ) : (
          <BoardRow
            key={item.key}
            row={item.rows[0]}
            now={now}
            menu={sessionMenu(item, item.rows[0], actions)}
            onOpen={onOpen}
          />
        )
      )}
    </ul>
  )
}

/** 没存成时框和打的字都留着，可以再按一次。 */
function RenameMatterDialog({
  conversationId,
  name,
  onSaved,
  onClose,
}: {
  conversationId: number
  name: string
  onSaved: () => void
  onClose: () => void
}) {
  const t = useTranslations("Dispatcher.board")
  const tCard = useTranslations("Folder.conversationCard")
  const ime = useImeGuard()
  const [value, setValue] = useState(name)
  const [saving, setSaving] = useState(false)
  const next = value.trim()

  const save = async () => {
    if (!next || saving) return
    if (next === name) {
      onClose()
      return
    }
    setSaving(true)
    try {
      await renameDispatchMatter(conversationId, next)
      onSaved()
      onClose()
    } catch (error) {
      setSaving(false)
      toast.error(t("renameFailed", { message: toErrorMessage(error) }))
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("renameMatterTitle")}</DialogTitle>
        </DialogHeader>
        <Input
          value={value}
          aria-label={t("renameMatterTitle")}
          maxLength={MAX_NAME_CHARS}
          onChange={(event) => setValue(event.target.value)}
          {...ime.props}
          onKeyDown={(event) => {
            if (ime.isComposing(event)) return
            if (event.key === "Enter") void save()
          }}
          autoFocus
        />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {tCard("cancel")}
          </Button>
          <Button disabled={!next || saving} onClick={() => void save()}>
            {tCard("save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function Count({
  className,
  children,
}: {
  className: string
  children: ReactNode
}) {
  return <span className={cn("min-w-0 truncate", className)}>{children}</span>
}

export function DispatchBoard({
  onOpenSession,
}: {
  onOpenSession: (conversationId: number) => void
}) {
  const t = useTranslations("Dispatcher.board")
  const isMobile = useIsMobile()
  const listId = useId()
  const [storedOpen, setStoredOpen] = useState(readStoredOpen)
  const [mobileOpen, setMobileOpen] = useState(false)
  const [acceptedOpen, setAcceptedOpen] = useState(false)
  const open = isMobile ? mobileOpen : storedOpen
  const [renaming, setRenaming] = useState<{
    conversationId: number
    name: string
  } | null>(null)
  const nameOf = useNameOf()
  const { items, now, regroup } = useDispatchBoard(open && acceptedOpen)

  if (items.length === 0) return null

  const counts = countDispatchRows(items)
  const current = items.filter((item) => item.state !== "accepted")
  const accepted = items.filter((item) => item.state === "accepted")

  const move = async (conversationId: number, to: number | null) => {
    try {
      await moveDispatchSession(conversationId, to)
    } catch (error) {
      toast.error(t("moveFailed", { message: toErrorMessage(error) }))
    }
    // 没挪成多半是那个会话刚删掉：也重新读一次。
    regroup?.()
  }
  const actions: MatterActions | null = regroup && {
    targets: current.map((item) => ({
      key: item.key,
      conversationId: item.rows[0].conversation.id,
      name: nameOf(item),
    })),
    move: (conversationId, to) => void move(conversationId, to),
    rename: (item) =>
      setRenaming({
        conversationId: item.rows[0].conversation.id,
        name: nameOf(item),
      }),
  }

  const toggle = () => {
    if (isMobile) {
      setMobileOpen(!open)
      return
    }
    setStoredOpen(!open)
    storeOpen(!open)
  }

  return (
    <section
      aria-label={t("title")}
      className="shrink-0 border-b border-border"
      data-dispatch-board=""
    >
      <button
        type="button"
        className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-start text-xs outline-none hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset pointer-coarse:min-h-10"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={toggle}
      >
        <ChevronRight
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform rtl:rotate-180",
            open && "rotate-90 rtl:rotate-90"
          )}
          aria-hidden
        />
        <span
          className={cn(
            "shrink-0 font-medium",
            // 手机上位置留给数目；名字读屏还读得到。
            current.length > 0 && "max-sm:sr-only"
          )}
        >
          {t("title")}
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-3">
          {counts.waiting > 0 && (
            <Count className="font-medium text-[var(--st-run-ink)]">
              {t("countWaiting", { count: counts.waiting })}
            </Count>
          )}
          {counts.problems > 0 && (
            <Count className="font-medium text-[var(--st-fail-ink)]">
              {t("countProblems", { count: counts.problems })}
            </Count>
          )}
          {counts.unread > 0 && (
            <Count className="text-[var(--st-unread-ink)]">
              {t("countUnread", { count: counts.unread })}
            </Count>
          )}
          {counts.running > 0 && (
            <Count className="text-muted-foreground">
              {t("countRunning", { count: counts.running })}
            </Count>
          )}
          {current.length === 0 && (
            <Count className="text-muted-foreground">{t("allAccepted")}</Count>
          )}
        </span>
      </button>
      {open && (
        <div
          id={listId}
          className="max-h-[min(40vh,22rem)] overflow-y-auto overscroll-contain px-1.5 pb-1.5"
        >
          {current.length > 0 && (
            <BoardList
              items={current}
              now={now}
              actions={actions}
              onOpen={onOpenSession}
            />
          )}
          {accepted.length > 0 && (
            <>
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-xs text-muted-foreground outline-none hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-10"
                aria-expanded={acceptedOpen}
                onClick={() => setAcceptedOpen(!acceptedOpen)}
              >
                <ChevronRight
                  className={cn(
                    "size-3.5 shrink-0 transition-transform rtl:rotate-180",
                    acceptedOpen && "rotate-90 rtl:rotate-90"
                  )}
                  aria-hidden
                />
                {t("acceptedCount", { count: accepted.length })}
              </button>
              {acceptedOpen && (
                <BoardList
                  items={accepted}
                  now={now}
                  actions={actions}
                  onOpen={onOpenSession}
                />
              )}
            </>
          )}
        </div>
      )}
      {renaming && (
        <RenameMatterDialog
          {...renaming}
          onSaved={() => regroup?.()}
          onClose={() => setRenaming(null)}
        />
      )}
    </section>
  )
}
