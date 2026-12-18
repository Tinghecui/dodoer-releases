import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  CONVERSATION_DEFAULT_MIN_PERCENT,
  useRoomForConversation,
} from "./use-room-for-conversation"

// 量宽度用的假元素：宽度改了以后手动通知观察者（jsdom 没有排版）。
const observers: Array<{ cb: () => void; els: Element[] }> = []
class FakeResizeObserver {
  private entry: { cb: () => void; els: Element[] }
  constructor(cb: () => void) {
    this.entry = { cb, els: [] }
    observers.push(this.entry)
  }
  observe(el: Element) {
    this.entry.els.push(el)
  }
  disconnect() {
    const i = observers.indexOf(this.entry)
    if (i >= 0) observers.splice(i, 1)
  }
}

function box(width: number) {
  const el = document.createElement("div")
  let w = width
  el.getBoundingClientRect = () => ({ width: w }) as DOMRect
  return {
    el,
    resize(next: number) {
      w = next
      for (const o of [...observers]) if (o.els.includes(el)) o.cb()
    },
  }
}

interface Props {
  fusion: boolean
  active: boolean
  auxOpen: boolean
}

function setup(initial: Props, conversationPx: number, areaPx: number) {
  const conversation = box(conversationPx)
  const area = box(areaPx)
  const setOpen = vi.fn()
  const conversationRef = { current: conversation.el }
  const areaRef = { current: area.el }
  const hook = renderHook(
    (p: Props) =>
      useRoomForConversation({
        fusion: p.fusion,
        active: p.active,
        aux: { isOpen: p.auxOpen, setOpen },
        conversationRef,
        areaRef,
      }),
    { initialProps: initial }
  )
  return { hook, setOpen, conversation, area }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal("ResizeObserver", FakeResizeObserver)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  observers.length = 0
  sessionStorage.clear()
})

describe("useRoomForConversation（#3104）", () => {
  it("开了文件标签、对话列不到 420px、辅助面板开着：收起辅助面板", () => {
    const { setOpen } = setup(
      { fusion: true, active: true, auxOpen: true },
      234,
      525
    )
    expect(setOpen).toHaveBeenCalledWith(false)
  })

  it("对话列够宽时不动辅助面板", () => {
    const { setOpen } = setup(
      { fusion: true, active: true, auxOpen: true },
      600,
      1100
    )
    expect(setOpen).not.toHaveBeenCalled()
  })

  it("没有文件标签或对话最大化时不收", () => {
    const a = setup({ fusion: false, active: true, auxOpen: true }, 234, 525)
    expect(a.setOpen).not.toHaveBeenCalled()
    const b = setup({ fusion: true, active: false, auxOpen: true }, 234, 525)
    expect(b.setOpen).not.toHaveBeenCalled()
  })

  it("先开文件标签、再缩窄窗口时也收", () => {
    const { setOpen, conversation } = setup(
      { fusion: true, active: true, auxOpen: true },
      600,
      1100
    )
    expect(setOpen).not.toHaveBeenCalled()
    act(() => conversation.resize(300))
    expect(setOpen).toHaveBeenCalledWith(false)
  })

  it("文件标签都关掉后把辅助面板打开回来", () => {
    const { hook, setOpen } = setup(
      { fusion: true, active: true, auxOpen: true },
      234,
      525
    )
    hook.rerender({ fusion: true, active: true, auxOpen: false })
    setOpen.mockClear()
    hook.rerender({ fusion: false, active: true, auxOpen: false })
    expect(setOpen).toHaveBeenCalledWith(true)
  })

  it("用户中途自己开过辅助面板，关标签时不再自动打开，也不再收", () => {
    const { hook, setOpen, conversation } = setup(
      { fusion: true, active: true, auxOpen: true },
      234,
      525
    )
    hook.rerender({ fusion: true, active: true, auxOpen: false })
    // 用户自己点开
    hook.rerender({ fusion: true, active: true, auxOpen: true })
    act(() => conversation.resize(200))
    hook.rerender({ fusion: true, active: true, auxOpen: false })
    setOpen.mockClear()
    hook.rerender({ fusion: false, active: true, auxOpen: false })
    expect(setOpen).not.toHaveBeenCalled()
  })

  it("自己没收过辅助面板（本来就关着），关标签时不去打开", () => {
    const { hook, setOpen } = setup(
      { fusion: true, active: true, auxOpen: false },
      234,
      774
    )
    hook.rerender({ fusion: false, active: true, auxOpen: false })
    expect(setOpen).not.toHaveBeenCalled()
  })

  it("自动收起后刷新，再关文件标签：辅助面板照样打开回来（#3142）", () => {
    const first = setup({ fusion: true, active: true, auxOpen: true }, 234, 525)
    first.hook.rerender({ fusion: true, active: true, auxOpen: false })
    // 刷新：hook 卸掉重挂，文件标签和辅助面板（收着）都恢复回来
    first.hook.unmount()
    const second = setup(
      { fusion: false, active: true, auxOpen: false },
      234,
      525
    )
    second.hook.rerender({ fusion: true, active: true, auxOpen: false })
    second.hook.rerender({ fusion: false, active: true, auxOpen: false })
    expect(second.setOpen).toHaveBeenCalledWith(true)
  })

  it("刷新后文件标签一开始就恢复好了：关标签也打开回来（#3142）", () => {
    const first = setup({ fusion: true, active: true, auxOpen: true }, 234, 525)
    first.hook.rerender({ fusion: true, active: true, auxOpen: false })
    first.hook.unmount()
    const second = setup(
      { fusion: true, active: true, auxOpen: false },
      234,
      525
    )
    second.hook.rerender({ fusion: false, active: true, auxOpen: false })
    expect(second.setOpen).toHaveBeenCalledWith(true)
  })

  it("收起后用户自己开过、关过辅助面板，刷新后关标签不自动打开（#3142）", () => {
    const first = setup({ fusion: true, active: true, auxOpen: true }, 234, 525)
    first.hook.rerender({ fusion: true, active: true, auxOpen: false })
    first.hook.rerender({ fusion: true, active: true, auxOpen: true })
    first.hook.rerender({ fusion: true, active: true, auxOpen: false })
    first.hook.unmount()
    const second = setup(
      { fusion: true, active: true, auxOpen: false },
      234,
      525
    )
    second.hook.rerender({ fusion: false, active: true, auxOpen: false })
    expect(second.setOpen).not.toHaveBeenCalled()
  })

  it("关完标签打开回来以后，刷新再开、关标签不再误开（#3142）", () => {
    const first = setup({ fusion: true, active: true, auxOpen: true }, 234, 525)
    first.hook.rerender({ fusion: true, active: true, auxOpen: false })
    first.hook.rerender({ fusion: false, active: true, auxOpen: false })
    first.hook.unmount()
    // 刷新后用户自己关着辅助面板打开文件、再关掉
    const second = setup(
      { fusion: true, active: true, auxOpen: false },
      234,
      525
    )
    second.hook.rerender({ fusion: false, active: true, auxOpen: false })
    expect(second.setOpen).not.toHaveBeenCalled()
  })

  it("辅助面板收起后仍不够宽：对话列最小宽度按 420px 折算", () => {
    const { hook, area } = setup(
      { fusion: true, active: true, auxOpen: true },
      234,
      525
    )
    // 辅助面板开着时不抬高（先让辅助面板让位）
    expect(hook.result.current).toBe(CONVERSATION_DEFAULT_MIN_PERCENT)
    hook.rerender({ fusion: true, active: true, auxOpen: false })
    // 辅助面板还在滑出去：中途的宽度不作数
    act(() => area.resize(650))
    expect(hook.result.current).toBe(CONVERSATION_DEFAULT_MIN_PERCENT)
    act(() => area.resize(700))
    act(() => vi.advanceTimersByTime(500))
    expect(hook.result.current).toBeCloseTo(60, 5)
  })

  it("窗口宽的时候最小宽度还是 25%，太窄时给文件列留 20%", () => {
    const wide = setup(
      { fusion: true, active: true, auxOpen: false },
      800,
      2000
    )
    expect(wide.hook.result.current).toBe(CONVERSATION_DEFAULT_MIN_PERCENT)
    const narrow = setup(
      { fusion: true, active: true, auxOpen: false },
      200,
      450
    )
    expect(narrow.hook.result.current).toBe(80)
  })
})
