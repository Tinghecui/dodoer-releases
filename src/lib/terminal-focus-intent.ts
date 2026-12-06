/**
 * 用户亲手让哪个终端成为当前终端（#2451）。
 *
 * 终端常驻挂载，切项目、切会话也会让某个终端变成当前终端；那时不能把光标
 * 抢进终端（字会打进 shell）。所以只有用户在终端面板里点选、新建、关掉终端
 * 落到下一个时，在这里记一下目标终端，那个终端变成当前时拿走它、聚焦一次。
 * 不靠「焦点现在在哪」去猜：点标签栏、关会话标签、macOS 上点按钮后焦点都会
 * 落在页面上，分不出是不是用户在操作终端。
 *
 * 只用一次，过一会儿没人来拿就作废：点的是已经选中的终端时它不会再变成当前，
 * 留着的记录不能等到以后切项目时才被拿走。
 *
 * 点的是已经选中的终端时（#2657），它不会再「变成当前」，所以记下时还要通知
 * 一下正在当前、看得见的终端：是自己就当场拿走、聚焦。
 */

/** 记下的终端多久没变成当前就作废。 */
export const TERMINAL_FOCUS_INTENT_TTL_MS = 1000

let intent: { terminalId: string; at: number } | null = null

const listeners = new Set<(terminalId: string) => void>()

/** 用户在终端面板里让这个终端成为当前终端（点选、新建、关掉别的落到它）。 */
export function markTerminalFocusIntent(terminalId: string | null | undefined) {
  intent = terminalId ? { terminalId, at: Date.now() } : null
  if (!terminalId) return
  for (const listener of Array.from(listeners)) listener(terminalId)
}

/**
 * 当前且看得见的终端订阅：用户又点了哪个终端（可能就是已经选中的自己，
 * #2657）。返回取消订阅的函数。
 */
export function subscribeTerminalFocusIntent(
  listener: (terminalId: string) => void
): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 这个终端刚变成当前时问一下：是不是用户让它当前的；是就拿走（只用一次）。 */
export function takeTerminalFocusIntent(terminalId: string): boolean {
  if (!intent || intent.terminalId !== terminalId) return false
  const fresh = Date.now() - intent.at <= TERMINAL_FOCUS_INTENT_TTL_MS
  intent = null
  return fresh
}

export function resetTerminalFocusIntentForTests() {
  intent = null
  listeners.clear()
}
