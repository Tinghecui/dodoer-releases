import { hasImageRefs } from "@/lib/image-ref"
import { isWindowedDetail } from "@/lib/turn-window"
import type { DbConversationDetail, MessageTurn } from "@/lib/types"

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
