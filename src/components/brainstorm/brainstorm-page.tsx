"use client"

// 头脑风暴页面（#2067 第 3 行）。左栏：顶上一个输入框随手记点子，下面是全部
// 头脑风暴会话（最近更新的在前）；右栏：选中的会话，用和调度员页面同一个对话
// 界面。随手记只建会话、不叫智能体；「刚记下」的会话在对话上面显示记下的原文
// 和「开始讨论」，点了先让服务器记下「已经开始」，拿到「第一次」才把原文当第一条
// 消息发出去（刷新、换窗口后再点不会重发）。
// 会话都在全局的头脑风暴文件夹里（后端第一次调用时建好），这个文件夹不进
// allFolders、不进侧栏，所以工作目录直接从接口返回的文件夹拿；会话也不在侧栏
// 的会话列表里，状态和标题靠 `conversation://changed` 自己跟。

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react"
import {
  ArrowRight,
  FileText,
  Loader2,
  Pencil,
  RotateCw,
  Send,
  Trash2,
} from "lucide-react"
import { useTranslations } from "next-intl"

import { CanvasConversationSurface } from "@/components/canvas/canvas-conversation-surface"
import {
  brainstormHandoffText,
  queueDispatcherHandoff,
} from "@/components/dispatcher/dispatcher-handoff"
import {
  ListDetailSplit,
  SplitPane,
} from "@/components/layout/list-detail-split"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { WorkbenchPageTitle } from "@/components/workbench/workbench-page-title"
import { useAcpActions } from "@/contexts/acp-connections-context"
import { useWorkbenchRoute } from "@/contexts/workbench-route-context"
import { useWebOffline } from "@/hooks/use-web-offline"
import {
  createBrainstormSession,
  deleteConversation,
  listBrainstormSessions,
  startBrainstormDiscussion,
  updateConversationTitle,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { formatConversationTitle } from "@/lib/conversation-title"
import { subscribe } from "@/lib/platform"
import {
  BRAINSTORM_RESULTS_CHANGED_EVENT,
  CONVERSATION_CHANGED_EVENT,
  type BrainstormResult,
  type BrainstormResultsChanged,
  type BrainstormSession,
  type ConversationChange,
  type FolderDetail,
} from "@/lib/types"
import { cn } from "@/lib/utils"
import { useAwaitingUser } from "@/stores/awaiting-user-store"

/** 登记在用界面时的来源名（`registerLiveSurfaceKeys`），和画布、调度员的分开。 */
const LIVE_SURFACE_SOURCE = "brainstorm"

/** 随手记输入框里还没记下的字存在这里：刷新、切走都不丢（产品原则）。 */
export const QUICK_NOTE_DRAFT_KEY = "brainstorm:quick-note-draft"

/** 头脑风暴会话的连接键：按会话固定，换会话时整个对话界面重新挂。 */
export function brainstormContextKey(conversationId: number): string {
  return `brainstorm-conversation-${conversationId}`
}

export function BrainstormPageTitle() {
  const t = useTranslations("Brainstorm")
  return <WorkbenchPageTitle title={t("title")} />
}

/** 列表里一行的状态。 */
export type BrainstormStatus =
  | { kind: "awaiting" }
  | { kind: "running" }
  | { kind: "results"; count: number }
  | { kind: "noted" }
  | { kind: "discussing" }

/**
 * 一条会话的状态，先到先得：等你回答 > 刚记下 > 在跑 > 有结果 > 讨论中。
 * 「刚记下」= 有记下的原文、服务器没记过「已经开始」（`session.started`）、这个
 * 窗口里也没点过「开始讨论」。列表接口给的消息数一直是 0，不能拿它判断；它不为 0
 * （会话变动事件带来的）时当然也算开始过了。
 * 它要排在「在跑」前面：后端新建会话时状态默认就是 in_progress，随手记又不起
 * 智能体，不先判断的话刚记下的点子会全显示成「在跑」。
 * 「有结果」的项数是所有结果文件的待完成项加起来。
 */
export function brainstormStatusOf(
  session: BrainstormSession,
  { awaiting, started }: { awaiting: boolean; started: boolean }
): BrainstormStatus {
  if (awaiting) return { kind: "awaiting" }
  if (isJustNoted(session, started)) return { kind: "noted" }
  if (session.conversation.status === "in_progress") return { kind: "running" }
  if (session.results.length > 0) {
    return {
      kind: "results",
      count: session.results.reduce((sum, r) => sum + r.total, 0),
    }
  }
  return { kind: "discussing" }
}

function isJustNoted(session: BrainstormSession, started: boolean): boolean {
  return (
    !started &&
    !session.started &&
    session.note != null &&
    session.note.trim() !== "" &&
    session.conversation.message_count === 0
  )
}

function loadQuickNoteDraft(): string {
  try {
    return window.localStorage.getItem(QUICK_NOTE_DRAFT_KEY) ?? ""
  } catch {
    return ""
  }
}

function saveQuickNoteDraft(text: string) {
  try {
    if (text) window.localStorage.setItem(QUICK_NOTE_DRAFT_KEY, text)
    else window.localStorage.removeItem(QUICK_NOTE_DRAFT_KEY)
  } catch {
    // 存不了（隐私模式、配额满）就只留在输入框里。
  }
}

type LoadState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; folder: FolderDetail }

export function BrainstormPage() {
  const t = useTranslations("Brainstorm")
  const tWebConnection = useTranslations("WebConnection")
  // #2161：离线时「开始讨论」做不了，置灰并说明原因；会话照样能看。
  const offline = useWebOffline()
  const { registerLiveSurfaceKeys } = useAcpActions()
  const { setRoute } = useWorkbenchRoute()
  const [load, setLoad] = useState<LoadState>({ kind: "loading" })
  const [sessions, setSessions] = useState<BrainstormSession[]>([])
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [detailOpen, setDetailOpen] = useState(false)
  // 这个窗口里点过「开始讨论」、服务器回了「第一次」的会话：发出去的那句话交给
  // 对话界面（它负责只发一次、没连上先排队），这一块也就收起来了。是不是开始过以
  // 服务器记的 `session.started` 为准，这里只管本窗口立刻收起。
  const [sendRequests, setSendRequests] = useState<
    Record<number, { id: string; text: string }>
  >({})
  const [note, setNote] = useState(loadQuickNoteDraft)
  const [creating, setCreating] = useState(false)
  // 正在问服务器「能不能开始讨论」的会话，期间按钮禁用，免得连点。
  const [startingId, setStartingId] = useState<number | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [renamingId, setRenamingId] = useState<number | null>(null)
  const [renameText, setRenameText] = useState("")
  const [deleteTarget, setDeleteTarget] = useState<BrainstormSession | null>(
    null
  )

  // 「加载中」不在这里设：初始状态就是，重试按钮自己设。
  const fetchSessions = useCallback(async () => {
    try {
      // 第一次调用时后端顺便建好头脑风暴文件夹。
      const list = await listBrainstormSessions()
      setSessions(list.sessions)
      setSelectedId(
        (prev) =>
          (prev != null && list.sessions.some((s) => s.conversation.id === prev)
            ? prev
            : list.sessions[0]?.conversation.id) ?? null
      )
      setLoad({ kind: "ready", folder: list.folder })
    } catch (e) {
      setLoad({ kind: "error", message: toErrorMessage(e) })
    }
  }, [])

  useEffect(() => {
    void fetchSessions()
  }, [fetchSessions])

  const folderId = load.kind === "ready" ? load.folder.id : null

  // 会话不在侧栏的列表里，标题、状态、删除都从全局的会话变动事件自己跟。
  useEffect(() => {
    if (folderId == null) return
    let disposed = false
    let unlisten: (() => void) | undefined
    void subscribe<ConversationChange>(CONVERSATION_CHANGED_EVENT, (change) => {
      if (change.kind === "deleted") {
        setSessions((prev) =>
          prev.filter((s) => s.conversation.id !== change.id)
        )
        return
      }
      if (change.kind === "status") {
        setSessions((prev) =>
          prev.map((s) =>
            s.conversation.id === change.id
              ? {
                  ...s,
                  conversation: { ...s.conversation, status: change.status },
                }
              : s
          )
        )
        return
      }
      const summary = change.summary
      if (summary.folder_id !== folderId) return
      setSessions((prev) => {
        if (!prev.some((s) => s.conversation.id === summary.id)) {
          // 别的窗口新记下的：放到最上面，原文等下次读列表时再带上。
          return [
            { conversation: summary, note: null, results: [], started: false },
            ...prev,
          ]
        }
        return prev.map((s) =>
          s.conversation.id === summary.id ? { ...s, conversation: summary } : s
        )
      })
    }).then((fn) => {
      if (disposed) fn()
      else unlisten = fn
    })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [folderId])

  // 智能体登记了结果：更新那一行的结果（列表里的「有结果 · N 项」跟着变）。
  useEffect(() => {
    if (folderId == null) return
    let disposed = false
    let unlisten: (() => void) | undefined
    void subscribe<BrainstormResultsChanged>(
      BRAINSTORM_RESULTS_CHANGED_EVENT,
      (payload) => {
        setSessions((prev) =>
          prev.map((s) =>
            s.conversation.id === payload.conversationId
              ? { ...s, results: payload.results }
              : s
          )
        )
      }
    ).then((fn) => {
      if (disposed) fn()
      else unlisten = fn
    })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [folderId])

  // 选中的会话被删了（这里或别的窗口）：换到列表里的第一条。
  const selected = useMemo(
    () => sessions.find((s) => s.conversation.id === selectedId) ?? null,
    [sessions, selectedId]
  )
  useEffect(() => {
    if (selectedId != null && selected == null) {
      setSelectedId(sessions[0]?.conversation.id ?? null)
    }
  }, [selected, selectedId, sessions])

  // 开着的这个会话登记成在用的界面，免得空闲回收在用户看着的时候关掉它的智能体。
  const selectedConversationId = selected?.conversation.id ?? null
  useEffect(() => {
    if (selectedConversationId == null) return
    registerLiveSurfaceKeys(
      LIVE_SURFACE_SOURCE,
      new Set([brainstormContextKey(selectedConversationId)])
    )
    return () => registerLiveSurfaceKeys(LIVE_SURFACE_SOURCE, new Set())
  }, [selectedConversationId, registerLiveSurfaceKeys])

  const handleNoteChange = useCallback((text: string) => {
    setNote(text)
    saveQuickNoteDraft(text)
  }, [])

  const submitNote = useCallback(async () => {
    const text = note.trim()
    if (!text || creating) return
    setCreating(true)
    setActionError(null)
    try {
      const created = await createBrainstormSession({ note: text })
      const id = created.session.conversation.id
      setSessions((prev) => [
        created.session,
        ...prev.filter((s) => s.conversation.id !== id),
      ])
      setSelectedId(id)
      setDetailOpen(true)
      handleNoteChange("")
    } catch (e) {
      // 没记下：字留在输入框里。
      setActionError(t("createFailed", { error: toErrorMessage(e) }))
    } finally {
      setCreating(false)
    }
  }, [note, creating, handleNoteChange, t])

  const handleNoteKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return
      e.preventDefault()
      void submitNote()
    },
    [submitNote]
  )

  // 「开始讨论」：先让服务器记下这条已经开始，只有拿到「第一次」才把原文交给
  // 对话界面发出去；「早就开始过了」（别的窗口、刷新前点过）就不发，只收起这一块、
  // 重新读一次列表。没问成功时原文和按钮都留着，可以再点。
  const startDiscussion = useCallback(
    async (session: BrainstormSession) => {
      const text = session.note?.trim()
      if (!text) return
      const id = session.conversation.id
      setStartingId(id)
      setActionError(null)
      try {
        const { first } = await startBrainstormDiscussion(id)
        setSessions((prev) =>
          prev.map((s) =>
            s.conversation.id === id ? { ...s, started: true } : s
          )
        )
        if (first) {
          setSendRequests((prev) =>
            prev[id]
              ? prev
              : { ...prev, [id]: { id: `brainstorm-${id}`, text } }
          )
        } else {
          void fetchSessions()
        }
      } catch (e) {
        setActionError(t("startFailed", { error: toErrorMessage(e) }))
      } finally {
        setStartingId((prev) => (prev === id ? null : prev))
      }
    },
    [fetchSessions, t]
  )

  // 「交给调度员」：把那句话记成待填，切到调度员页面；调度员页面拿到当前
  // 对话后把它接到输入框的草稿后面。不替用户发。
  const handToDispatcher = useCallback(
    (result: BrainstormResult) => {
      queueDispatcherHandoff(brainstormHandoffText(result.project, result.path))
      setRoute("dispatcher")
    },
    [setRoute]
  )

  // 正在改名的会话。回车提交以后输入框卸掉时还会来一次失焦，靠它只提交一次。
  const renamingIdRef = useRef<number | null>(null)
  const beginRename = useCallback((session: BrainstormSession) => {
    renamingIdRef.current = session.conversation.id
    setRenamingId(session.conversation.id)
    setRenameText(session.conversation.title ?? "")
  }, [])
  const cancelRename = useCallback(() => {
    renamingIdRef.current = null
    setRenamingId(null)
  }, [])

  const commitRename = useCallback(async () => {
    const id = renamingIdRef.current
    renamingIdRef.current = null
    const title = renameText.trim()
    setRenamingId(null)
    if (id == null || !title) return
    const before = sessions.find((s) => s.conversation.id === id)
    if (!before || before.conversation.title === title) return
    setSessions((prev) =>
      prev.map((s) =>
        s.conversation.id === id
          ? { ...s, conversation: { ...s.conversation, title } }
          : s
      )
    )
    try {
      await updateConversationTitle(id, title)
    } catch (e) {
      setSessions((prev) =>
        prev.map((s) =>
          s.conversation.id === id
            ? {
                ...s,
                conversation: {
                  ...s.conversation,
                  title: before.conversation.title,
                },
              }
            : s
        )
      )
      setActionError(t("renameFailed", { error: toErrorMessage(e) }))
    }
  }, [renameText, sessions, t])

  const confirmDelete = useCallback(async () => {
    const target = deleteTarget
    setDeleteTarget(null)
    if (!target) return
    const id = target.conversation.id
    try {
      await deleteConversation(id)
      setSessions((prev) => prev.filter((s) => s.conversation.id !== id))
    } catch (e) {
      setActionError(t("deleteFailed", { error: toErrorMessage(e) }))
    }
  }, [deleteTarget, t])

  if (load.kind === "loading") {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2
          className="size-5 animate-spin text-muted-foreground/60"
          aria-label={t("loading")}
        />
      </div>
    )
  }

  if (load.kind === "error") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
        <div className="text-sm font-medium">{t("loadFailed")}</div>
        <p className="max-w-md text-xs text-muted-foreground">{load.message}</p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            setLoad({ kind: "loading" })
            void fetchSessions()
          }}
        >
          <RotateCw className="size-3.5" />
          {t("retry")}
        </Button>
      </div>
    )
  }

  const { folder } = load
  const selectedRequest = selected
    ? (sendRequests[selected.conversation.id] ?? null)
    : null
  const showNote =
    selected != null && isJustNoted(selected, selectedRequest != null)

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ListDetailSplit
        className="min-h-0 flex-1"
        showDetail={detailOpen && selected != null}
        onBack={() => setDetailOpen(false)}
        detailTitle={
          selected
            ? formatConversationTitle(selected.conversation.title) ||
              t("untitled")
            : undefined
        }
      >
        <SplitPane defaultSize={28} minSize={18}>
          <div className="flex h-full min-h-0 flex-col">
            <div className="shrink-0 space-y-1.5 border-b p-3">
              <div className="flex items-end gap-1.5">
                <Textarea
                  value={note}
                  onChange={(e) => handleNoteChange(e.target.value)}
                  onKeyDown={handleNoteKeyDown}
                  placeholder={t("notePlaceholder")}
                  rows={2}
                  disabled={creating}
                  className="max-h-40 min-h-[3.25rem] resize-none text-sm"
                />
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="shrink-0"
                  aria-label={t("notePlaceholder")}
                  title={t("noteHint")}
                  disabled={creating || !note.trim()}
                  onClick={() => void submitNote()}
                >
                  {creating ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <Send className="size-4" />
                  )}
                </Button>
              </div>
              <p className="text-[0.6875rem] text-muted-foreground">
                {t("noteHint")}
              </p>
              {actionError ? (
                <p role="alert" className="text-xs text-destructive">
                  {actionError}
                </p>
              ) : null}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
              {sessions.length === 0 ? (
                <p className="px-3 py-6 text-center text-xs text-muted-foreground">
                  {t("empty")}
                </p>
              ) : (
                sessions.map((s) => (
                  <BrainstormRow
                    key={s.conversation.id}
                    session={s}
                    selected={s.conversation.id === selectedConversationId}
                    started={sendRequests[s.conversation.id] != null}
                    renaming={renamingId === s.conversation.id}
                    renameText={renameText}
                    onRenameTextChange={setRenameText}
                    onCommitRename={() => void commitRename()}
                    onCancelRename={cancelRename}
                    onSelect={() => {
                      setSelectedId(s.conversation.id)
                      setDetailOpen(true)
                    }}
                    onRename={() => beginRename(s)}
                    onDelete={() => setDeleteTarget(s)}
                  />
                ))
              )}
            </div>
          </div>
        </SplitPane>
        <SplitPane defaultSize={72}>
          {selected ? (
            <div className="flex h-full min-h-0 flex-col">
              {selected.results.length > 0 ? (
                <BrainstormResultsCard
                  results={selected.results}
                  onHandToDispatcher={handToDispatcher}
                />
              ) : null}
              {showNote ? (
                <div
                  data-testid="brainstorm-note"
                  className="shrink-0 space-y-2 border-b p-3"
                >
                  <div className="text-xs font-medium text-muted-foreground">
                    {t("noteHeading")}
                  </div>
                  <p className="max-h-40 overflow-y-auto text-sm whitespace-pre-wrap break-words">
                    {selected.note}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    disabled={
                      offline || startingId === selected.conversation.id
                    }
                    title={
                      offline ? tWebConnection("offlineUnavailable") : undefined
                    }
                    onClick={() => void startDiscussion(selected)}
                  >
                    {startingId === selected.conversation.id ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : null}
                    {t("startDiscussion")}
                  </Button>
                  {offline ? (
                    // 置灰的按钮悬停说明出不来，原因直接写在旁边。
                    <p className="text-xs text-muted-foreground">
                      {tWebConnection("offlineUnavailable")}
                    </p>
                  ) : null}
                </div>
              ) : null}
              <CanvasConversationSurface
                key={selected.conversation.id}
                contextKey={brainstormContextKey(selected.conversation.id)}
                conversationId={selected.conversation.id}
                agentType={selected.conversation.agent_type}
                // 头脑风暴文件夹不在 allFolders 里，工作目录和发消息时的文件夹
                // 编号都从这里拿（和调度员页面一样）。
                draftTarget={{
                  kind: "folder",
                  folderId: folder.id,
                  workingDir: folder.path,
                }}
                // 头脑风暴会话不能换文件夹；文件夹不在 allFolders 里，这一行不画。
                folderPickerOverride={{
                  folderId: folder.id,
                  editable: false,
                  onSelectFolder: () => {},
                  onSelectChatMode: () => {},
                }}
                sendRequest={selectedRequest}
                isActive
                className="min-h-0 flex-1"
              />
            </div>
          ) : (
            <div className="flex h-full items-center justify-center p-8 text-center text-xs text-muted-foreground">
              {t("emptyDetail")}
            </div>
          )}
        </SplitPane>
      </ListDetailSplit>

      <AlertDialog
        open={deleteTarget != null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("deleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("deleteDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => void confirmDelete()}
            >
              {t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

interface BrainstormRowProps {
  session: BrainstormSession
  selected: boolean
  started: boolean
  renaming: boolean
  renameText: string
  onRenameTextChange: (text: string) => void
  onCommitRename: () => void
  onCancelRename: () => void
  onSelect: () => void
  onRename: () => void
  onDelete: () => void
}

function BrainstormRow({
  session,
  selected,
  started,
  renaming,
  renameText,
  onRenameTextChange,
  onCommitRename,
  onCancelRename,
  onSelect,
  onRename,
  onDelete,
}: BrainstormRowProps) {
  const t = useTranslations("Brainstorm")
  const { conversation } = session
  const awaiting = useAwaitingUser(conversation.external_id, conversation.id)
  const status = brainstormStatusOf(session, {
    awaiting: awaiting != null,
    started,
  })
  const title = formatConversationTitle(conversation.title) || t("untitled")

  return (
    <div
      data-testid="brainstorm-row"
      data-conversation-id={conversation.id}
      aria-current={selected ? "true" : undefined}
      className={cn(
        "group flex items-center gap-1 rounded-md px-2 py-1.5 text-sm hover:bg-muted/60",
        selected && "bg-muted"
      )}
    >
      {renaming ? (
        <Input
          autoFocus
          value={renameText}
          onChange={(e) => onRenameTextChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === "Enter") {
              e.preventDefault()
              onCommitRename()
            } else if (e.key === "Escape") {
              e.preventDefault()
              onCancelRename()
            }
          }}
          onBlur={onCommitRename}
          className="h-7 text-sm"
        />
      ) : (
        <button
          type="button"
          onClick={onSelect}
          className="min-w-0 flex-1 text-left outline-none"
        >
          <div className="truncate">{title}</div>
          <div
            data-brainstorm-status={status.kind}
            className={cn(
              "truncate text-[0.6875rem] text-muted-foreground",
              status.kind === "awaiting" && "text-primary",
              status.kind === "results" &&
                "text-emerald-600 dark:text-emerald-400"
            )}
          >
            <BrainstormStatusText status={status} />
          </div>
        </button>
      )}
      {!renaming ? (
        <div className="flex shrink-0 items-center opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-6"
            aria-label={t("rename")}
            title={t("rename")}
            onClick={onRename}
          >
            <Pencil className="size-3.5" />
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-6"
            aria-label={t("delete")}
            title={t("delete")}
            onClick={onDelete}
          >
            <Trash2 className="size-3.5" />
          </Button>
        </div>
      ) : null}
    </div>
  )
}

/** 结果文件的文件名（路径最后一段）。 */
function fileNameOf(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

/** 会话上方的结果卡片：每份结果一行（项目、文件名、已勾/总项数）和「交给调度员」。 */
function BrainstormResultsCard({
  results,
  onHandToDispatcher,
}: {
  results: BrainstormResult[]
  onHandToDispatcher: (result: BrainstormResult) => void
}) {
  const t = useTranslations("Brainstorm")
  return (
    <div
      data-testid="brainstorm-results"
      className="shrink-0 space-y-1.5 border-b p-3"
    >
      <div className="text-xs font-medium text-muted-foreground">
        {t("resultsHeading")}
      </div>
      <ul className="space-y-1">
        {results.map((r) => (
          <li
            key={r.path}
            data-testid="brainstorm-result"
            className="flex items-center gap-2 rounded-md border px-2 py-1.5 text-sm"
          >
            <FileText className="size-3.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1" title={r.path}>
              <div className="truncate">
                <span className="font-medium">{r.project}</span>
                <span className="text-muted-foreground"> · </span>
                <span>{fileNameOf(r.path)}</span>
              </div>
              {r.title ? (
                <div className="truncate text-[0.6875rem] text-muted-foreground">
                  {r.title}
                </div>
              ) : null}
            </div>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {t("resultProgress", { done: r.done, total: r.total })}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="shrink-0"
              onClick={() => onHandToDispatcher(r)}
            >
              <ArrowRight className="size-3.5" />
              {t("handToDispatcher")}
            </Button>
          </li>
        ))}
      </ul>
    </div>
  )
}

function BrainstormStatusText({ status }: { status: BrainstormStatus }) {
  const t = useTranslations("Brainstorm")
  switch (status.kind) {
    case "awaiting":
      return <>{t("statusAwaiting")}</>
    case "running":
      return <>{t("statusRunning")}</>
    case "results":
      return <>{t("statusResults", { count: status.count })}</>
    case "noted":
      return <>{t("statusNoted")}</>
    case "discussing":
      return <>{t("statusDiscussing")}</>
  }
}
