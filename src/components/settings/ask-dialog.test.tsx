import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { useEffect, useState } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { useAskTurn } from "@/hooks/use-ask-turn"
import zhCN from "@/i18n/messages/zh-CN.json"
import { AskDialog, type Ask } from "./ask-dialog"

const { stay } = zhCN.SkillsPage.mine.unsaved

let now: number
beforeEach(() => {
  now = 5_000
  vi.spyOn(performance, "now").mockImplementation(() => now)
})
afterEach(() => vi.restoreAllMocks())

const answered = vi.fn()
let put: (title: string) => void
/** 别处的弹窗（删除确认那种），只占个位置 */
let putOther: (open: boolean) => void
function Host() {
  const [title, setTitle] = useState<string | null>(null)
  const [other, setOther] = useState(false)
  useAskTurn(other)
  useEffect(() => {
    put = (next) => act(() => setTitle(next))
    putOther = (next) => act(() => setOther(next))
  }, [])
  const ask: Ask | null =
    title === null
      ? null
      : {
          title,
          action: "就这么做",
          run: () => {
            answered(title)
            if (title === "第一句") setTitle("第二句")
          },
        }
  return (
    <NextIntlClientProvider locale="zh-CN" messages={zhCN}>
      <AskDialog
        ask={ask}
        onClose={() => {
          answered("收起")
          setTitle(null)
        }}
      />
    </NextIntlClientProvider>
  )
}
const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }))

beforeEach(() => {
  answered.mockReset()
  render(<Host />)
})

it("双击：第二下点中的是刚换上来的一句，不算", () => {
  put("第一句")
  now += 1_000
  click("就这么做")
  expect(answered.mock.calls).toEqual([["收起"], ["第一句"]])
  expect(screen.getByRole("alertdialog")).toHaveTextContent("第二句")
  answered.mockClear()

  now += 150
  click("就这么做")
  // 「继续编辑」也一样：点掉了就不知道问过什么
  click(stay)
  expect(answered).not.toHaveBeenCalled()
  expect(screen.getByRole("alertdialog")).toHaveTextContent("第二句")

  now += 150
  click("就这么做")
  expect(answered.mock.calls).toEqual([["收起"], ["第二句"]])
})

it("刚弹出来的也一样：前一句可能是另一个弹窗问的；同一句再问一次照样重新算", () => {
  for (let i = 0; i < 2; i++) {
    put("别的")
    now += 150
    click("就这么做")
    expect(answered).not.toHaveBeenCalled()
    now += 150
    click(stay)
    expect(answered.mock.calls).toEqual([["收起"]])
    expect(screen.queryByRole("alertdialog")).toBeNull()
    answered.mockClear()
    now += 1_000
  }
})

it("紧接着出的一句换个高度，两句的按钮不在同一个地方；隔久了还在中间", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  const raised = () =>
    screen.getByRole("alertdialog").hasAttribute("data-raised")
  put("第一句")
  expect(raised()).toBe(false)
  now += 1_000
  click("就这么做")
  expect(screen.getByRole("alertdialog")).toHaveTextContent("第二句")
  expect(raised()).toBe(true)
  // 滑过去的话，画面卡住的那一会儿老地方还是「就这么做」
  expect(screen.getByRole("alertdialog")).toHaveClass("transition-none")
  // 最高只挪到离上沿 1rem：界面放大以后弹窗高了，标题不能挪出屏。jsdom 不排版，
  // 这里只认写法，位置在真页面上量
  expect(screen.getByRole("alertdialog").className).toContain(
    "calc(50%_+_1rem_-_50dvh)"
  )
  expect(screen.getByRole("alertdialog").className).not.toContain("max-height")
  // 看着的时候不会自己挪
  act(() => vi.advanceTimersByTime(60_000))
  expect(raised()).toBe(true)
  now += 60_000
  click("就这么做")
  put("第三句")
  expect(raised()).toBe(false)
  now += 1_000
  click(stay)
  put("第四句")
  expect(raised()).toBe(true)
  now += 1_000
  click(stay)
  act(() => vi.advanceTimersByTime(60_000))
  put("第五句")
  expect(raised()).toBe(false)
  now += 1_000
  click(stay)
  act(() => vi.advanceTimersByTime(60_000))
  put("第六句")
  expect(raised()).toBe(false)
  now += 1_000
  click(stay)

  // 中间插了一个别的弹窗（在中间的），下一句还是要挪
  put("第七句")
  expect(raised()).toBe(true)
  now += 1_000
  click(stay)
  putOther(true)
  putOther(false)
  put("第八句")
  expect(raised()).toBe(true)
  now += 1_000
  click(stay)
  act(() => vi.advanceTimersByTime(60_000))
  vi.useRealTimers()
})

it("有别的弹窗开着：等它关了再出", () => {
  putOther(true)
  put("第一句")
  expect(screen.queryByRole("alertdialog")).toBeNull()
  putOther(false)
  expect(screen.getByRole("alertdialog")).toHaveTextContent("第一句")
  now += 1_000
  click(stay)
})

it("名字很长又不断开的，标题在哪儿都能折行：不折的话整个弹窗被撑宽，按钮出屏", () => {
  put(
    "「weekly_release_notes_and_changelog_writer_for_the_mobile_app_v2x」有没保存的改动"
  )
  // jsdom 不排版，这里只认写法，按钮在不在屏幕里在真页面上量
  expect(screen.getByRole("heading")).toHaveClass("wrap-anywhere")
})
