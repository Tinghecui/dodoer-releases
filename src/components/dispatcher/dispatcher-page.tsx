"use client"

// 调度员页面（#1730 第 5 行）：全局唯一的调度员。左边是「新对话」和它的全部
// 对话（新建的在前），右边是选中的那个对话，用的是画布卡片那一套现成的对话
// 界面（对话记录、输入框、权限 / 提问 / 计划卡片、模式和模型选择），不开标签页。
//
// 一进来选中「当前对话」：后端说的最近聊过的那个（`updated_at` 最新），不是
// 最新建的。对话连在调度员自己的文件夹里（后端第一次调用时建好），这个文件夹
// 不进 allFolders、不进侧栏，所以工作目录直接从接口返回的文件夹拿。

import { useCallback, useEffect, useMemo, useState } from "react"
import { ChevronDown, Loader2, Plus, RotateCw } from "lucide-react"
import { useLocale, useTranslations } from "next-intl"
import { toast } from "sonner"

import { CanvasConversationSurface } from "@/components/canvas/canvas-conversation-surface"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { GLASS_CARD_CLASS, glassClassName } from "@/components/ui/glass"
import { WorkbenchPageTitle } from "@/components/workbench/workbench-page-title"
import { useAcpActions } from "@/contexts/acp-connections-context"
import { useAcpAgents } from "@/hooks/use-acp-agents"
import { useIsMobile } from "@/hooks/use-mobile"
import {
  createDispatcherConversation,
  getDispatcherCurrentConversation,
  listDispatcherConversations,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { formatConversationTitle } from "@/lib/conversation-title"
import { getAgentLabel } from "@/lib/custom-agents"
import { formatTimeAgo } from "@/lib/relative-time"
import type {
  AgentType,
  DbConversationSummary,
  FolderDetail,
} from "@/lib/types"
import { cn } from "@/lib/utils"

/** 登记在用界面时的来源名（`registerLiveSurfaceKeys`），和画布的分开。 */
const LIVE_SURFACE_SOURCE = "dispatcher"

/** 调度员对话的连接键：按对话固定，换对话时整个对话界面重新挂。 */
export function dispatcherContextKey(conversationId: number): string {
  return `dispatcher-conversation-${conversationId}`
}

export function DispatcherPageTitle() {
  const t = useTranslations("Dispatcher")
  return <WorkbenchPageTitle title={t("title")} />
}

type LoadState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; folder: FolderDetail }

export function DispatcherPage() {
  const t = useTranslations("Dispatcher")
  const locale = useLocale()
  const isMobile = useIsMobile()
  const { registerLiveSurfaceKeys } = useAcpActions()
  const { agents } = useAcpAgents()
  const [load, setLoad] = useState<LoadState>({ kind: "loading" })
  const [conversations, setConversations] = useState<DbConversationSummary[]>(
    []
  )
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [creating, setCreating] = useState(false)

  const fetchAll = useCallback(async () => {
    setLoad({ kind: "loading" })
    try {
      const [list, current] = await Promise.all([
        listDispatcherConversations(),
        getDispatcherCurrentConversation(),
      ])
      setConversations(list.conversations)
      setSelectedId(current.conversation?.id ?? null)
      setLoad({ kind: "ready", folder: list.folder })
    } catch (e) {
      setLoad({ kind: "error", message: toErrorMessage(e) })
    }
  }, [])

  useEffect(() => {
    // 进页面就取一次（第一次调用时后端顺便建好调度员文件夹）。
    void fetchAll()
  }, [fetchAll])

  const selected = useMemo(
    () => conversations.find((c) => c.id === selectedId) ?? null,
    [conversations, selectedId]
  )

  // 开着的这个对话登记成在用的界面，免得空闲回收在用户看着的时候关掉它的智能体。
  useEffect(() => {
    if (!selected) return
    registerLiveSurfaceKeys(
      LIVE_SURFACE_SOURCE,
      new Set([dispatcherContextKey(selected.id)])
    )
    return () => registerLiveSurfaceKeys(LIVE_SURFACE_SOURCE, new Set())
  }, [selected, registerLiveSurfaceKeys])

  // 「换一个智能体新建」的菜单：启用了、可用的。
  const agentChoices = useMemo(
    () =>
      agents
        .filter((a) => a.enabled && a.available)
        .map((a) => a.agent_type as AgentType),
    [agents]
  )

  const startNew = useCallback(
    async (agentType?: AgentType) => {
      if (creating) return
      setCreating(true)
      try {
        const res = await createDispatcherConversation(
          agentType ? { agentType } : {}
        )
        setConversations((prev) => [
          res.conversation,
          ...prev.filter((c) => c.id !== res.conversation.id),
        ])
        setSelectedId(res.conversation.id)
        setLoad({ kind: "ready", folder: res.folder })
      } catch (e) {
        toast.error(t("createFailed"), { description: toErrorMessage(e) })
      } finally {
        setCreating(false)
      }
    },
    [creating, t]
  )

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
          onClick={() => void fetchAll()}
        >
          <RotateCw className="size-3.5" />
          {t("retry")}
        </Button>
      </div>
    )
  }

  const folder = load.folder
  const now = Date.now()

  const newButtons = (
    <div className="flex shrink-0 items-center gap-1">
      <Button
        type="button"
        size="sm"
        className="min-w-0 flex-1 justify-start"
        disabled={creating}
        onClick={() => void startNew()}
      >
        {creating ? (
          <Loader2 className="size-3.5 animate-spin" />
        ) : (
          <Plus className="size-3.5" />
        )}
        {t("newConversation")}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="px-1.5"
            disabled={creating || agentChoices.length === 0}
            aria-label={t("chooseAgent")}
            title={t("chooseAgent")}
          >
            <ChevronDown className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {agentChoices.map((agent) => (
            <DropdownMenuItem key={agent} onSelect={() => void startNew(agent)}>
              {t("newWithAgent", { agent: getAgentLabel(agent) })}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )

  const history = (
    <ul
      aria-label={t("historyLabel")}
      className={cn(
        "flex min-h-0 gap-0.5",
        isMobile ? "overflow-x-auto" : "flex-1 flex-col overflow-y-auto"
      )}
    >
      {conversations.map((c) => {
        const active = c.id === selectedId
        return (
          <li key={c.id} className="shrink-0">
            <button
              type="button"
              aria-current={active ? "true" : undefined}
              onClick={() => setSelectedId(c.id)}
              className={cn(
                "flex w-full min-w-0 flex-col items-start gap-0.5 rounded-[0.625rem] px-2.5 py-1.5 text-left text-[0.8125rem] transition-colors",
                active ? "bg-[var(--g-sel)]" : "hover:bg-[var(--g-hover)]"
              )}
            >
              <span className="w-full truncate">
                {c.title ? formatConversationTitle(c.title) : t("untitled")}
              </span>
              <span className="text-[0.6875rem] text-muted-foreground">
                {getAgentLabel(c.agent_type)} ·{" "}
                {formatTimeAgo(Date.parse(c.updated_at), now, locale)}
              </span>
            </button>
          </li>
        )
      })}
    </ul>
  )

  return (
    <div
      className={cn("flex h-full min-h-0", isMobile ? "flex-col" : "flex-row")}
    >
      <div
        className={cn("shrink-0", !isMobile && "w-64 p-2")}
        data-dispatcher-list=""
      >
        <nav
          aria-label={t("title")}
          className={cn(
            "flex gap-2 p-1.5",
            isMobile
              ? "flex-col border-b border-border/50"
              : cn(
                  glassClassName({ material: "pane" }),
                  GLASS_CARD_CLASS,
                  "h-full flex-col overflow-hidden rounded-[1.125rem]"
                )
          )}
        >
          {newButtons}
          {history}
        </nav>
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {selected ? (
          <CanvasConversationSurface
            // 换对话就重新挂：对话界面挂上时就定死了它的运行时会话。
            key={selected.id}
            contextKey={dispatcherContextKey(selected.id)}
            conversationId={selected.id}
            agentType={selected.agent_type}
            // 已经建好的对话也给：调度员文件夹不在 allFolders 里，工作目录从这里拿。
            draftTarget={{
              kind: "folder",
              folderId: folder.id,
              workingDir: folder.path,
            }}
            // 调度员的对话不能换文件夹；文件夹不在 allFolders 里，这一行不画。
            folderPickerOverride={{
              folderId: folder.id,
              editable: false,
              onSelectFolder: () => {},
              onSelectChatMode: () => {},
            }}
            isActive
            className="min-h-0 flex-1"
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center">
            <div className="text-sm font-medium">{t("empty")}</div>
            <p className="max-w-md text-xs text-muted-foreground">
              {t("emptyHint")}
            </p>
          </div>
        )}
      </div>
    </div>
  )
}
