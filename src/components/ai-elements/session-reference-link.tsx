"use client"

// 回复里的会话标记（`codeg://session/<编号>`）点了就打开那个会话：离开当前的
// 整页（调度员、自动化……），在对话工作区里打开它的标签。和搜索框、思维导图
// 打开会话是同一个做法（`openConversations` + `openTab`）。老格式
// `<agent>_<external_id>` 没有对话编号，照旧只是个标记。
//
// 裸写的链接（`autoLabel`）没有自带文字：侧栏里有这个会话就显示它的标题，
// 没有就写「会话 N」，不为了取标题单独发请求。
//
// 同事分享、组长查看这些只读页面里，编号指的是对方实例里的会话，在自己这边
// 打开会是错的会话：包在 `SessionLinksInert` 里时只画标签、不能点。

import { createContext, useCallback, useContext, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { ReferenceBadge } from "@/components/chat/composer/badges/reference-badge"
import type { ReferenceAttrs } from "@/components/chat/composer/types"
import { useOptionalWorkbenchRoute } from "@/contexts/workbench-route-context"
import { getFolderConversation } from "@/lib/api"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabActions } from "@/stores/tab-store"

/** 会话标记里的对话编号；老格式（不是纯数字）返回 `null`。 */
export function sessionReferenceConversationId(
  data: ReferenceAttrs
): number | null {
  if (data.refType !== "session" || !/^\d+$/.test(data.id)) return null
  const id = Number(data.id)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

const SessionLinksInertContext = createContext(false)

/** 只读页面用：里面的会话标记只画标签，不能点。 */
export function SessionLinksInert({ children }: { children: ReactNode }) {
  return (
    <SessionLinksInertContext.Provider value={true}>
      {children}
    </SessionLinksInertContext.Provider>
  )
}

export function SessionReferenceLink({
  data,
  conversationId,
  autoLabel = false,
}: {
  data: ReferenceAttrs
  conversationId: number
  /** 链接没有自带文字（裸写的 codeg://session/N），标签文字由这里定。 */
  autoLabel?: boolean
}) {
  const t = useTranslations("Folder.chat.messageList")
  const { openTab } = useTabActions()
  const route = useOptionalWorkbenchRoute()
  const inert = useContext(SessionLinksInertContext)
  const knownTitle = useAppWorkspaceStore((state) =>
    autoLabel && !inert
      ? state.conversations.find((c) => c.id === conversationId)?.title
      : undefined
  )
  const badge = autoLabel
    ? {
        ...data,
        label: knownTitle || t("sessionLabel", { id: conversationId }),
      }
    : data

  const open = useCallback(async () => {
    try {
      // 侧栏列表里有就直接用；没有（还没加载、别的项目）就问后端要一份摘要。
      const known = useAppWorkspaceStore.getState().conversations
      let conversation = known.find((c) => c.id === conversationId)
      if (!conversation) {
        const detail = await getFolderConversation(conversationId, {
          tailTurns: 1,
        })
        conversation = detail.summary
      }
      // 整页盖在工作区上面：先离开，不然标签开在看不见的下面。
      route?.openConversations()
      openTab(
        conversation.folder_id,
        conversation.id,
        conversation.agent_type,
        true,
        conversation.title ?? undefined
      )
    } catch (err) {
      console.error("[SessionReferenceLink] open failed:", err)
      toast.error(t("openSessionFailed"))
    }
  }, [conversationId, openTab, route, t])

  if (inert) return <ReferenceBadge data={badge} />

  return (
    <button
      type="button"
      data-session-link={conversationId}
      className="inline cursor-pointer rounded-sm align-middle hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onClick={() => void open()}
    >
      <ReferenceBadge data={badge} />
    </button>
  )
}
