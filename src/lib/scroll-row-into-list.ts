/**
 * 把一行滚进它所在的列表，只动列表自己的滚动条；已经整行看得到就不动。
 *
 * `scrollIntoView` 会把外面每一层能滚的都带着滚：列表外面还有一层能滚的（手机上设置
 * 页整个标签往下滚），列表露不全时，人正在看的那一段会被带走。
 */
export function scrollRowIntoList(list: HTMLElement, row: HTMLElement): void {
  const box = list.getBoundingClientRect()
  const at = row.getBoundingClientRect()
  const above = at.top - box.top
  // 上下边框不算列表里能看到行的地方，差一两个像素，不管
  const below = at.bottom - box.bottom
  // 行比列表还高（手机横屏只露一条缝）时对齐顶上
  const by = above < 0 || at.height > box.height ? above : Math.max(below, 0)
  if (by !== 0) {
    list.scrollTo({ top: list.scrollTop + by, behavior: "smooth" })
  }
}
