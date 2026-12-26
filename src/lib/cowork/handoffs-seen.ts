// 交接「看到哪了」：控制面在 `summary` 里给最近一次交接给我的时间
// （`handoffsLatestAt`），比上次看过的新，收件箱未读就多一条。
//
// 记在这个浏览器里，按服务器和账户分开（桌面版几台服务器共用一份存储）；换一台设备
// 各记各的。记的是控制面给的那个时间，不是看的时候几点：两边的钟对不上也不影响。
// 第一次用（没有记录）把当时最近的一次当看过，不提示旧的。

import type { CoworkTeamStatus, CoworkTeamSummary } from "@/lib/cowork/team"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"

export const HANDOFFS_SEEN_PREFIX = "cowork:handoffs-seen:v1:"

// 存不下（隐私模式之类）时，这次打开期间先记在内存里。
const memory = new Map<string, string>()

function recordKey(status: CoworkTeamStatus | null): string | null {
  return status?.me.name
    ? `${HANDOFFS_SEEN_PREFIX}${status.portalUrl ?? ""}|${status.me.name}`
    : null
}

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key) ?? memory.get(key) ?? null
  } catch {
    return memory.get(key) ?? null
  }
}

function write(key: string, at: string): void {
  memory.set(key, at)
  try {
    window.localStorage.setItem(key, at)
  } catch {
    // 只留在内存里，刷新后当第一次用
  }
}

/**
 * 每拉到一份 `summary` 对一次：没有记录就从现在最近的一次记起（从来没有是空字符串，
 * 之后来的第一次就算新的），有就读回来，别的窗口可能刚看过。老控制面、或者控制面
 * 这次不知道，都没有这个字段，什么都不动。
 */
export function syncHandoffsSeen(summary: CoworkTeamSummary): void {
  const store = useCoworkTeamStore.getState()
  const key = recordKey(store.status)
  if (key === null || summary.handoffsLatestAt === undefined) return
  let seen = read(key)
  if (seen === null) {
    seen = summary.handoffsLatestAt ?? ""
    write(key, seen)
  }
  store.setHandoffsSeenAt(seen)
}

/** 看到了 `at` 那一次（和更早的）。只往新的方向记。 */
export function markHandoffsSeen(at: string | null | undefined): void {
  const store = useCoworkTeamStore.getState()
  const key = recordKey(store.status)
  if (key === null || !at || at <= (read(key) ?? "")) return
  write(key, at)
  store.setHandoffsSeenAt(at)
}

/** 仅供测试：等于刷新了页面。 */
export function resetHandoffsSeenForTests(): void {
  memory.clear()
}
