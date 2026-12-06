import { useTabStore } from "@/stores/tab-store"
import type { AgentType } from "@/lib/types"

/**
 * #2592：「从此处分叉」以后，原会话的那一行不动（编号、分享、留言、分类都留在
 * 它上面），分叉是后端新插的一行，连接已经改挂到分叉上。把当前标签换成分叉：
 * 在原标签右边打开分叉的标签（固定、激活），再关掉原标签。
 *
 * 原标签是按会话编号起名的，不能原地改绑到分叉上：之后在侧栏点原会话，会按名字
 * 找回这个已经显示分叉的标签。关掉的原标签照常记进「重新打开关闭的标签」。
 */
export function switchTabToFork(args: {
  tabId: string
  folderId: number
  forkedConversationId: number
  agentType: AgentType
  title?: string
}): void {
  const store = useTabStore.getState()
  const slot = store.rawTabs.findIndex((tab) => tab.id === args.tabId)
  store.openTab(
    args.folderId,
    args.forkedConversationId,
    args.agentType,
    true,
    args.title,
    slot >= 0 ? { index: slot + 1 } : undefined
  )
  if (slot >= 0) useTabStore.getState().closeTab(args.tabId)
}
