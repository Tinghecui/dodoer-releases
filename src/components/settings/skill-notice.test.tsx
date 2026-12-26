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
