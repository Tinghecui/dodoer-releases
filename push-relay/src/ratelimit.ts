// 内存里的滑动窗口限速：每个键记下窗口内每一次的时间。重启就清空，可以接受
export class SlidingWindow {
  readonly limit: number;
  readonly windowMs: number;
  private readonly hits = new Map<string, number[]>();

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  // 记一次。没超回 0；超了不记，回还要等多少毫秒才能再来
  hit(key: string, now: number): number {
    const since = now - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((t) => t > since);
    if (list.length >= this.limit) {
      this.hits.set(key, list);
      return list[0] + this.windowMs - now;
    }
    list.push(now);
    this.hits.set(key, list);
    if (this.hits.size > 10_000) this.sweep(now);
    return 0;
  }

  // 去掉窗口里已经没有记录的键，免得来过一次的地址一直占着内存
  sweep(now: number): void {
    const since = now - this.windowMs;
    for (const [key, list] of this.hits) {
      if (list[list.length - 1] <= since) this.hits.delete(key);
    }
  }
}
