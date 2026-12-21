import { conversationStatusLabelKey } from "@/components/conversations/conversation-status-label"
import { isInterruptedTurn } from "@/components/conversations/interrupted-turn-bar"
import type {
  ExportLabels,
  ExportUnsentMessage,
} from "@/lib/export-conversation"
import { hasImageRefs } from "@/lib/image-ref"
import { isWindowedDetail } from "@/lib/turn-window"
import { STATUS_ORDER } from "@/lib/types"
import type {
  ConversationStatus,
  DbConversationDetail,
  DbConversationSummary,
  MessageTurn,
  ServerQueuedMessage,
} from "@/lib/types"

/** 导出要用的标签信息：正式会话号，和运行时用的 key（草稿开的标签是负数）。 */
export interface ExportTabIds {
  conversationId?: number | null
  runtimeConversationId?: number | null
}

/** 取导出数据要看的那部分运行时会话。 */
export interface ExportRuntimeSession {
  detail: DbConversationDetail | null
  dbConversationId?: number | null
  /**
   * 这次打开后新完成的轮次（`detail` 只是打开时读的那份，不含它们）。
   * 非空时本地 `detail` 不全，要从服务端整份取。
   */
  localTurns?: readonly MessageTurn[]
  /** 后台活动叠加层（异步任务完成后智能体接着做的轮次），同上。 */
  backgroundTurns?: readonly unknown[]
}

/**
 * 「导出对话」能不能点：会话已经落库（标签上有正式会话号）就能导出，
 * 导出时内容不在本地就去服务端取（见 `loadConversationExportDetail`）。
 * 不再看运行时 store 里有没有 detail：草稿新建的会话一直挂在虚拟 key 下，
 * 按正式会话号找不到它，菜单会一直是灰的，要重开 app 才能导出。
 */
export function canExportConversationTab(
  tab: ExportTabIds | null | undefined
): boolean {
  return tab?.conversationId != null
}

/**
 * 取导出用的完整会话内容。
 *
 * 只有标签直接按正式会话号挂着运行时会话、并且它的 detail 是完整的
 * （不是从中间开始的窗口、图片不是只带编号），而且打开以后没有新完成的
 * 轮次（`localTurns`、后台叠加层都为空）时才用本地那份；其余情况
 * （没有本地 detail、草稿开的标签挂在虚拟 key 下，那份 detail 不含这之后
 * 的回复）都从服务端整份取，图片照旧内联。
 */
export async function loadConversationExportDetail(
  tab: ExportTabIds | null | undefined,
  getSession: (key: number) => ExportRuntimeSession | null | undefined,
  fetchDetail: (
    conversationId: number,
    opts: { imagesByRef: false }
  ) => Promise<DbConversationDetail>
): Promise<DbConversationDetail | null> {
  const conversationId = tab?.conversationId
  if (conversationId == null) return null
  const runtimeKey = tab?.runtimeConversationId ?? conversationId
  const session = getSession(runtimeKey) ?? null
  const local = runtimeKey === conversationId ? (session?.detail ?? null) : null
  if (
    local &&
    (session?.localTurns?.length ?? 0) === 0 &&
    (session?.backgroundTurns?.length ?? 0) === 0 &&
    !(isWindowedDetail(local) && local.turns_offset > 0) &&
    !hasImageRefs(local.turns)
  ) {
    return local
  }
  return fetchDetail(session?.dbConversationId ?? conversationId, {
    imagesByRef: false,
  })
}

/**
 * 导出表头里的状态文字，和侧栏同一套说法（#3212）：`cancelled` 没被打断、
 * 也不是取消了的任务时写「本轮未完成」，不写「已取消」。
 * `taskCanceled` 由调用方按任务列表算（同 `useIsCanceledTaskConversation`）。
 */
export function exportStatusText(
  summary: Pick<
    DbConversationSummary,
    "status" | "interrupted_at" | "task_deleted"
  >,
  labels: Pick<ExportLabels, "statusLabels" | "sidebarStatusLabels">,
  taskCanceled: boolean
): string {
  const status = summary.status
  if (!(STATUS_ORDER as string[]).includes(status)) return status
  const label = conversationStatusLabelKey({
    status: status as ConversationStatus,
    interrupted: isInterruptedTurn(summary),
    taskCanceled,
    taskDeleted: summary.task_deleted === true,
  })
  const table =
    label.scope === "sidebar" ? labels.sidebarStatusLabels : labels.statusLabels
  return table[label.key] ?? status
}

/** 一条排队消息里能写进导出的文字：文字块原样，附件写名字。 */
function queuedMessageText(item: ServerQueuedMessage): string {
  return item.blocks
    .map((block) => {
      switch (block.type) {
        case "text":
          return block.text
        case "resource_link":
          return block.name
        case "resource":
          return block.uri
        default:
          return ""
      }
    })
    .filter((text) => text.trim().length > 0)
    .join("\n\n")
}

/**
 * 排队区里没发出的用户消息（#3212）：第一句就没发出去的会话，那句话不在
 * 会话记录里，只在排队区。发送失败的、还在排队的、正在发的都带上（已发出的
 * 已经在会话记录里），发送失败的附上失败原文。排队区取不到时返回空，导出照常。
 */
export async function loadUnsentMessages(
  conversationId: number,
  listQueue: (conversationId: number) => Promise<ServerQueuedMessage[]>
): Promise<ExportUnsentMessage[]> {
  let items: ServerQueuedMessage[]
  try {
    items = await listQueue(conversationId)
  } catch (err) {
    console.warn("[export] 读排队区失败，导出不带没发出的消息：", err)
    return []
  }
  return items
    .filter((item) => item.status !== "sent")
    .map((item) => ({
      text: queuedMessageText(item),
      failureMessage:
        item.status === "failed" ? (item.failureMessage ?? null) : null,
    }))
    .filter((m) => m.text.trim().length > 0)
}
