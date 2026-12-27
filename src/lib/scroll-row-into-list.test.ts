import { afterEach, describe, expect, it, vi } from "vitest"

import { scrollRowIntoList } from "./scroll-row-into-list"

/** jsdom 不排版：位置自己给。`top` 是屏幕上的位置 */
function box(top: number, height: number, scrollTop = 0) {
  const element = document.createElement("div")
  element.getBoundingClientRect = () => new DOMRect(0, top, 100, height)
  element.scrollTop = scrollTop
  element.scrollTo = vi.fn() as typeof element.scrollTo
  return element
}
const scrolledTo = (list: HTMLElement) =>
  vi
    .mocked(list.scrollTo as (options: ScrollToOptions) => void)
    .mock.calls.map(([options]) => options.top)

afterEach(() => vi.restoreAllMocks())

describe("scrollRowIntoList", () => {
  it.each([
    ["整行看得到：不滚", box(100, 200, 50), box(150, 40), []],
    ["在下面露不全：往下滚到露出整行", box(100, 200, 50), box(280, 40), [70]],
    ["在上面：往上滚到它", box(100, 200, 50), box(70, 40), [20]],
    ["行比列表高：对齐顶上", box(100, 17, 0), box(120, 40), [20]],
  ])("%s", (_name, list, row, expected) => {
    scrollRowIntoList(list, row)
    expect(scrolledTo(list)).toEqual(expected)
  })

  it("只滚列表，不用会带着外面一起滚的 scrollIntoView", () => {
    const row = box(280, 40)
    row.scrollIntoView = vi.fn()
    scrollRowIntoList(box(100, 200), row)
    expect(row.scrollIntoView).not.toHaveBeenCalled()
  })
})
