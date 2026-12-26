// 本机记着「授权码已经交出去、还不知道结果」的登录：页面关了、请求断了，下次打开时
// 照后端说的结果补记审计（设置 → 模型和账户，ccr-login-card.tsx）。
//
// 一次一个键：`cowork:ccr-login:finishing:<工作台的登录名>:<句柄>`，值是存的时间。
// 没有授权码、没有账户。同一个浏览器可能换人登录工作台：别人的键不读也不删，过了
// 期限（7 天）的谁都可以清。
import { useCoworkTeamStore } from "@/stores/cowork-team-store"

const PREFIX = "cowork:ccr-login:finishing"
const KEEP_MS = 7 * 24 * 3600 * 1000

export interface FinishingMark {
  handle: string
  /** 存在哪个键里；没存成（本机存不了、当时不知道工作台是谁）是 null */
  key: string | null
  /** 什么时候交出去的（毫秒） */
  at: number
}

/** 这个人的键都以什么开头；不知道现在是谁（没接控制面、还没探到）回 null */
function minePrefix(): string | null {
  const user = useCoworkTeamStore.getState().identity?.name
  if (!user) return null
  try {
    return `${PREFIX}:${encodeURIComponent(user)}:`
  } catch {
    // 半个代理对：编不了，当成不知道是谁
    return null
  }
}

/**
 * 授权码要交出去了：记下这一次。存不进去也回一个记号（`key` 是 null），这个页面自己
 * 等到结果时照样记审计，只是关了页面以后补不了。
 */
export function rememberFinishing(handle: string): FinishingMark {
  const at = Date.now()
  const mine = minePrefix()
  if (!mine) return { handle, key: null, at }
  const key = `${mine}${handle}`
  try {
    window.localStorage.setItem(key, String(at))
    return { handle, key, at }
  } catch {
    return { handle, key: null, at }
  }
}

/** 这个人记着的那几次。顺手清掉过期的、认不出的，不管是谁的；没过期的别人的不动 */
export function recallFinishing(): FinishingMark[] {
  const mine = minePrefix()
  const now = Date.now()
  const marks: FinishingMark[] = []
  const stale: string[] = []
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i)
      if (!key || (key !== PREFIX && !key.startsWith(`${PREFIX}:`))) continue
      const at = Number(window.localStorage.getItem(key))
      // 认不出的是 NaN，和过期的一样比不过
      if (!(Math.abs(now - at) <= KEEP_MS)) stale.push(key)
      else if (mine && key.startsWith(mine)) {
        marks.push({ handle: key.slice(mine.length), key, at })
      }
    }
    for (const key of stale) window.localStorage.removeItem(key)
  } catch {
    // 本机存储用不了：能读到几个算几个
  }
  return marks.sort((a, b) => a.at - b.at)
}

/** 那一次没成，或者再也问不到了 */
export function forgetFinishing(mark: FinishingMark): void {
  if (!mark.key) return
  try {
    window.localStorage.removeItem(mark.key)
  } catch {
    // 删不掉：过期以后再清
  }
}

/**
 * 那一次成了，这一条审计归不归这个页面记：
 * - 从来没存成功的：别的窗口看不到它，直接记；
 * - 存进去过、现在不在了：别的窗口已经认领了，不记；
 * - 工作台现在登录的不是当时那个人：审计会记到后一个人名下，不记，键留给前一个人。
 */
export function claimFinishing(mark: FinishingMark): boolean {
  if (!mark.key) return true
  const mine = minePrefix()
  if (!mine || !mark.key.startsWith(mine)) return false
  try {
    if (window.localStorage.getItem(mark.key) === null) return false
    window.localStorage.removeItem(mark.key)
    return true
  } catch {
    return true
  }
}
