"use client"

// 调度员页面（#1730 第 5 行）：全局唯一的调度员。整页就是它的「当前对话」，
// 用的是画布卡片那一套现成的对话界面（对话记录、输入框、权限 / 提问 / 计划
// 卡片、模式和模型选择），不开标签页。
//
// 2026-11-30 用户：左边的对话列表和「新对话」不要。所以只有一个对话：后端说的
// 最近聊过的那个（`updated_at` 最新）；还一个都没有时进页面自动建一个。长期的
// 东西靠调度员自己的记忆文件，对话太长由智能体自己压缩。
// 对话连在调度员自己的文件夹里（后端第一次调用时建好），这个文件夹不进
// allFolders、不进侧栏，所以工作目录直接从接口返回的文件夹拿。

import { useCallback, useEffect, useState } from "react"
import { Loader2, RotateCw } from "lucide-react"
import { useTranslations } from "next-intl"

import { CanvasConversationSurface } from "@/components/canvas/canvas-conversation-surface"
import { Button } from "@/components/ui/button"
import { WorkbenchPageTitle } from "@/components/workbench/workbench-page-title"
import { useAcpActions } from "@/contexts/acp-connections-context"
import {
  createDispatcherConversation,
  getDispatcherCurrentConversation,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import type { DbConversationSummary, FolderDetail } from "@/lib/types"

import { applyPendingDispatcherHandoff } from "./dispatcher-handoff"

/** 登记在用界面时的来源名（`registerLiveSurfaceKeys`），和画布的分开。 */
const LIVE_SURFACE_SOURCE = "dispatcher"

/** 调度员对话的连接键：按对话固定，换对话时整个对话界面重新挂。 */
export function dispatcherContextKey(conversationId: number): string {
  return `dispatcher-conversation-${conversationId}`
}

/** 调度员对话输入框的草稿 key：对话界面按连接键存草稿（`canvas-draft:<键>`）。 */
export function dispatcherDraftKey(conversationId: number): string {
  return `canvas-draft:${dispatcherContextKey(conversationId)}`
}

export function DispatcherPageTitle() {
  const t = useTranslations("Dispatcher")
  return <WorkbenchPageTitle title={t("title")} />
}

type LoadState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | {
      kind: "ready"
      folder: FolderDetail
      conversation: DbConversationSummary
    }

export function DispatcherPage() {
  const t = useTranslations("Dispatcher")
  const { registerLiveSurfaceKeys } = useAcpActions()
  const [load, setLoad] = useState<LoadState>({ kind: "loading" })

  // 「加载中」不在这里设：初始状态就是，重试按钮自己设。
  const fetchCurrent = useCallback(async () => {
    try {
      // 第一次调用时后端顺便建好调度员文件夹。
      const current = await getDispatcherCurrentConversation()
      const { folder, conversation } = current.conversation
        ? { folder: current.folder, conversation: current.conversation }
        : await createDispatcherConversation({})
      // 别的页面「交给调度员」的话（#2067）：在对话界面挂上之前接到这个对话
      // 的草稿后面，输入框挂上时读出来。只填不发，原来的字不动。
      applyPendingDispatcherHandoff(dispatcherDraftKey(conversation.id))
      setLoad({ kind: "ready", folder, conversation })
    } catch (e) {
      setLoad({ kind: "error", message: toErrorMessage(e) })
    }
  }, [])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial data fetch on mount
    void fetchCurrent()
  }, [fetchCurrent])

  const conversationId = load.kind === "ready" ? load.conversation.id : null

  // 开着的这个对话登记成在用的界面，免得空闲回收在用户看着的时候关掉它的智能体。
  useEffect(() => {
    if (conversationId == null) return
    registerLiveSurfaceKeys(
      LIVE_SURFACE_SOURCE,
      new Set([dispatcherContextKey(conversationId)])
    )
    return () => registerLiveSurfaceKeys(LIVE_SURFACE_SOURCE, new Set())
  }, [conversationId, registerLiveSurfaceKeys])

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
            void fetchCurrent()
          }}
        >
          <RotateCw className="size-3.5" />
          {t("retry")}
        </Button>
      </div>
    )
  }

  const { folder, conversation } = load

  return (
    <div className="flex h-full min-h-0 flex-col">
      <CanvasConversationSurface
        key={conversation.id}
        contextKey={dispatcherContextKey(conversation.id)}
        conversationId={conversation.id}
        agentType={conversation.agent_type}
        // 已经建好的对话也给：调度员文件夹不在 allFolders 里，工作目录和
        // 发消息时的文件夹编号都从这里拿（#1818）。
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
    </div>
  )
}
