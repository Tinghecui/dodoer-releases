// ccr 的版本号怎么认、怎么比（设置收拢第 2 步）。规则和控制面的
// control/src/core/service/ccr-latest.ts 一样：只认点分数字。控制面已经验过
// 中继回的版本号，这里再认一遍：这个字符串最后要显示在页面上、拿来比大小，
// 不该因为中间哪一层放过了就原样进来。

// 2 到 4 段数字，每段最多 5 位（2.1.354）。v 开头、带后缀、带空白的都不认
const CCR_VERSION_RE = /^\d{1,5}(?:\.\d{1,5}){1,3}$/

export function isCcrVersion(value: unknown): value is string {
  return typeof value === "string" && CCR_VERSION_RE.test(value)
}

/**
 * 本机的版本是不是比最新的旧：按点分的数字逐段比（缺的段当 0）。哪边看不懂
 * 都不算旧；本机比「最新」还新（中继回退了）也不算。
 */
export function ccrVersionNewer(
  current: string | null | undefined,
  latest: string | null | undefined
): boolean {
  if (!isCcrVersion(current) || !isCcrVersion(latest)) return false
  const a = current.split(".").map(Number)
  const b = latest.split(".").map(Number)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0)
    if (d !== 0) return d < 0
  }
  return false
}
