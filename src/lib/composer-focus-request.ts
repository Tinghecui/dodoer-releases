/**
 * 从侧栏点开会话后，把光标放进那个会话的输入框（#2451）。
 *
 * 有消息的会话，输入框平时收成一条、切过去也不自动聚焦（只想翻看记录时不挡
 * 内容）。但从侧栏点开一个会话多半是要接着说话：点的时候在这里给目标标签记
 * 一次「请聚焦输入框」，那个标签的输入框成为当前、准备好时拿走它，展开并
 * 聚焦一次。只用一次，过一会儿没人来拿就作废，免得以后切过去时突然抢焦点。
 * 触屏上不记（聚焦会弹出软键盘）。
 */

/** 记下的请求多久没人来拿就作废。 */
export const COMPOSER_FOCUS_REQUEST_TTL_MS = 5000

let pending: { tabId: string; at: number } | null = null
const listeners = new Set<(tabId: string) => void>()

function isCoarsePointer(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches
  )
}

/** 用户从侧栏点开了这个标签的会话：请它的输入框聚焦一次。 */
export function requestComposerFocus(tabId: string | null | undefined) {
  if (!tabId || isCoarsePointer()) return
  pending = { tabId, at: Date.now() }
  for (const listener of Array.from(listeners)) listener(tabId)
}

/** 这个标签有没给它的请求；有就拿走（只用一次）。 */
export function takeComposerFocusRequest(
  tabId: string | null | undefined
): boolean {
  if (!tabId || !pending || pending.tabId !== tabId) return false
  const fresh = Date.now() - pending.at <= COMPOSER_FOCUS_REQUEST_TTL_MS
  pending = null
  return fresh
}

/** 标签已经是当前的、输入框已经挂着时，靠这个收到新请求。 */
export function subscribeComposerFocusRequest(
  listener: (tabId: string) => void
): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function resetComposerFocusRequestForTests() {
  pending = null
  listeners.clear()
}
