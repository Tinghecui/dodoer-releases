import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { useEffect } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import zhCN from "@/i18n/messages/zh-CN.json"
import { SkillNoticeArea, useSkillNotice } from "./skill-notice"

let control: ReturnType<typeof useSkillNotice>
function Grab() {
  const next = useSkillNotice()
  useEffect(() => {
    control = next
  }, [next])
  return null
}
const lines = () =>
  screen.queryAllByTestId("skill-notice").map((el) => el.textContent)
const notify = (...args: Parameters<typeof control.notify>) =>
  act(() => control.notify(...args))

beforeEach(() => {
  vi.useFakeTimers()
  render(
    <NextIntlClientProvider locale="zh-CN" messages={zhCN}>
      <SkillNoticeArea>
        <Grab />
      </SkillNoticeArea>
    </NextIntlClientProvider>
  )
})
afterEach(() => vi.useRealTimers())

it("成功的过一会儿自己收；没成的、还在等的一直留着", () => {
  notify({ tone: "success", title: "已导入" })
  act(() => vi.advanceTimersByTime(5_000))
  expect(lines()).toEqual([])
  for (const tone of ["error", "busy"] as const) {
    notify({ tone, title: tone })
    notify({ tone, title: `单独的 ${tone}`, own: "a" })
    act(() => vi.advanceTimersByTime(600_000))
    expect(lines()).toEqual([`单独的 ${tone}`, tone])
  }
})

it("单独占一条的：别的提示和操作都不动它，只有手动关、或者它自己换", () => {
  notify({ tone: "busy", title: "甲在等", own: "a" })
  notify({ tone: "busy", title: "乙在等", own: "b" })
  notify({ tone: "error", title: "甲没成", own: "a" })
  notify({ tone: "error", title: "开关没拨成" })
  expect(lines()).toEqual(["甲没成", "乙在等", "开关没拨成"])
  act(() => control.clear())
  act(() => control.dismiss("b"))
  expect(lines()).toEqual(["甲没成"])
  notify({ tone: "success", title: "已导入" })
  act(() => vi.advanceTimersByTime(5_000))
  expect(lines()).toEqual(["甲没成"])

  notify({ tone: "error", title: "丙没成", own: "c" })
  fireEvent.click(
    within(screen.getAllByTestId("skill-notice")[0]).getByRole("button", {
      name: "关闭",
    })
  )
  expect(lines()).toEqual(["丙没成"])
})

it("新来的、换了字的那一条滚到看得见的地方，只滚提示这一块", () => {
  // jsdom 不排版：每条 60 高、隔 10，提示这一块只有 150 高（放得下两条）
  const scrolled = new WeakMap<Element, number>()
  vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (
    this: Element
  ) {
    return scrolled.get(this) ?? 0
  })
  vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (
    this: Element,
    value: number
  ) {
    scrolled.set(this, value)
  })
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      const row = this.matches('[data-testid="skill-notice"]')
      const area = row ? this.parentElement! : this
      const at = row ? [...area.children].indexOf(this) : 0
      const top = 500 + (row ? at * 70 - area.scrollTop : 0)
      const height = row ? 60 : 150
      return { top, bottom: top + height, height } as DOMRect
    }
  )
  const into = vi.fn()
  Element.prototype.scrollIntoView = into
  const area = () => screen.getAllByTestId("skill-notice")[0].parentElement!

  notify({ tone: "error", title: "甲没成", own: "a" })
  notify({ tone: "error", title: "乙没成", own: "b" })
  expect(area().scrollTop).toBe(0)
  // 第三条排在下面，露不出来：滚到它的底边刚好露出来
  notify({ tone: "error", title: "丙没成", own: "c" })
  expect(area().scrollTop).toBe(50)
  // 共用的那条排在最后
  notify({ tone: "error", title: "开关没拨成" })
  expect(area().scrollTop).toBe(120)
  // 原地换了字的在上面：滚回去
  notify({ tone: "error", title: "甲又没成", own: "a" })
  expect(area().scrollTop).toBe(0)
  // 别的关掉了，留下的不跟着滚
  notify({ tone: "error", title: "开关又没拨成" })
  expect(area().scrollTop).toBe(120)
  act(() => control.dismiss("a"))
  expect(area().scrollTop).toBe(120)
  // 外面几层不动
  expect(into).not.toHaveBeenCalled()
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
  vi.restoreAllMocks()
})
