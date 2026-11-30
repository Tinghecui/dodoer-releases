// #1842：电脑睡醒、窗口在后台放久了回来时的兜底刷新。
//
// 正常情况下连接断了再连上，transport 自己会走「重连后刷新」。但睡眠时
// 连接可能看起来一直连着（断线通知漏掉、浏览器里的假连接），醒来以后界面
// 就停在睡前的样子。这里只管发现「刚睡醒 / 刚从长时间后台回来」，具体怎么
// 刷新由 transport 决定（复用它的重连回调，不另起一套）。
//
// 两种发现方式，都用墙上时钟（Date.now()），睡眠的时间算在里面：
//   1. 页面从隐藏变回可见，且隐藏了 2 分钟以上；
//   2. 每 30 秒走一次的计时器发现两次之间隔了 2 分钟以上（电脑睡过）。
// 两分钟内已经刷新过（包括正常重连的那次刷新）就不再做。

/** 隐藏多久 / 计时器停了多久算「睡过」，也是两次兜底刷新的最短间隔。 */
export const WAKE_REFRESH_THRESHOLD_MS = 2 * 60_000
/** 睡眠检测计时器的间隔。 */
export const WAKE_CHECK_INTERVAL_MS = 30_000

/** visible = 从长时间后台回到前台；sleep = 计时器发现电脑睡过。 */
export type WakeReason = "visible" | "sleep"

let runningWatchers = 0

/** 正在跑的睡眠检测计时器个数。测试数「还挂着多少计时器」时扣掉它们。 */
export function runningWakeWatcherCount(): number {
  return runningWatchers
}

export class WakeWatcher {
  private started = false
  private destroyed = false
  private timer: ReturnType<typeof setInterval> | null = null
  private lastTick = 0
  private hiddenAt: number | null = null
  private lastRefreshAt: number | null = null

  constructor(
    private readonly onWake: (reason: WakeReason, gapMs: number) => void
  ) {}

  /** 开始盯着；重复调用无害。transport 真正开始连服务器时才调。 */
  start(): void {
    if (this.started || this.destroyed) return
    this.started = true
    const now = Date.now()
    this.lastTick = now
    if (typeof document !== "undefined") {
      if (document.visibilityState === "hidden") this.hiddenAt = now
      document.addEventListener("visibilitychange", this.handleVisibility)
    }
    this.timer = setInterval(this.tick, WAKE_CHECK_INTERVAL_MS)
    runningWatchers++
  }

  /** 刚做过一次「重连后的刷新」（正常重连的也算），两分钟内不再兜底。 */
  noteRefreshed(): void {
    this.lastRefreshAt = Date.now()
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
      runningWatchers--
    }
    if (this.started && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.handleVisibility)
    }
  }

  private isHidden(): boolean {
    return (
      typeof document !== "undefined" && document.visibilityState === "hidden"
    )
  }

  private tick = (): void => {
    const now = Date.now()
    const gap = now - this.lastTick
    this.lastTick = now
    // 后台标签页的计时器会被浏览器压慢，隔得久不代表睡过；回到前台时由
    // visibilitychange 那条路判断。
    if (this.isHidden()) return
    if (gap >= WAKE_REFRESH_THRESHOLD_MS) this.fire("sleep", gap)
  }

  private handleVisibility = (): void => {
    const now = Date.now()
    if (this.isHidden()) {
      this.hiddenAt ??= now
      return
    }
    const hiddenAt = this.hiddenAt
    this.hiddenAt = null
    if (hiddenAt === null) return
    const gap = now - hiddenAt
    if (gap >= WAKE_REFRESH_THRESHOLD_MS) this.fire("visible", gap)
  }

  private fire(reason: WakeReason, gapMs: number): void {
    if (this.destroyed) return
    const now = Date.now()
    if (
      this.lastRefreshAt !== null &&
      now - this.lastRefreshAt < WAKE_REFRESH_THRESHOLD_MS
    ) {
      return
    }
    this.lastRefreshAt = now
    try {
      this.onWake(reason, gapMs)
    } catch (err) {
      console.error("[WakeWatcher] wake handler threw:", err)
    }
  }
}
