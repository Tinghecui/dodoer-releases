import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useUnsaved } from "@/hooks/use-unsaved"
import en from "@/i18n/messages/en.json"
import {
  leaveInPage,
  navigateInPage,
  setInPageRouter,
} from "@/lib/in-page-navigation"

const media = vi.hoisted(() => ({ mobile: true, desktop: false }))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => media.mobile }))
vi.mock("@/lib/transport", () => ({ isDesktop: () => media.desktop }))

import { MobileBackButton, useMobileBackOverride } from "./mobile-back-button"

const router = { push: vi.fn(), back: vi.fn() }
let unregister: () => void = () => {}
let historyLength = 1

const renderButton = () =>
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <MobileBackButton />
    </NextIntlClientProvider>
  )

beforeEach(() => {
  media.mobile = true
  media.desktop = false
  historyLength = 1
  router.push.mockReset()
  router.back.mockReset()
  vi.spyOn(window.history, "length", "get").mockImplementation(
    () => historyLength
  )
  unregister = setInPageRouter(router)
})

afterEach(() => {
  // 清掉「在当前页打开」的记录
  navigateInPage("/workspace")
  window.history.replaceState({}, "", "/")
  unregister()
  vi.restoreAllMocks()
  delete (window as unknown as Record<string, unknown>).__CODEG_SHELL__
})

describe("MobileBackButton（#1332）", () => {
  it("有历史记录就后退", () => {
    historyLength = 3
    renderButton()
    fireEvent.click(screen.getByRole("button", { name: "Back" }))
    expect(router.back).toHaveBeenCalledTimes(1)
    expect(router.push).not.toHaveBeenCalled()
  })

  it("没有历史记录就回到工作区", () => {
    renderButton()
    fireEvent.click(screen.getByRole("button", { name: "Back" }))
    expect(router.push).toHaveBeenCalledWith("/workspace")
    expect(router.back).not.toHaveBeenCalled()
  })

  it("宽屏不显示", () => {
    media.mobile = false
    renderButton()
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull()
  })

  it("iOS 壳里即使宽屏也显示", () => {
    media.mobile = false
    ;(window as unknown as Record<string, unknown>).__CODEG_SHELL__ = "ios"
    renderButton()
    expect(screen.getByRole("button", { name: "Back" })).toBeTruthy()
  })
  it("桌面版窗口再窄也不显示（那时这些页面是独立窗口）", () => {
    media.desktop = true
    renderButton()
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull()
  })

  it("在当前页打开以后把浏览器拉宽，仍显示", () => {
    navigateInPage("/commit?folderId=1")
    window.history.replaceState({}, "", "/commit?folderId=1")
    media.mobile = false
    renderButton()
    expect(screen.getByRole("button", { name: "Back" })).toBeTruthy()
  })

  // #2740：点击区域至少 44×44（看得见的按钮还是 32×32，往左、往上各扩
  // 12px，不往右扩，盖不住右边的菜单按钮）；iOS 壳里一直延伸到屏幕左边和上边
  it("点击区域往左上扩到 44×44，按钮本身大小不变", () => {
    renderButton()
    const button = screen.getByRole("button", { name: "Back" })
    const cls = button.className.split(/\s+/)
    expect(cls).toEqual(expect.arrayContaining(["h-8", "w-8", "relative"]))
    expect(cls).toEqual(
      expect.arrayContaining([
        "after:absolute",
        "after:-left-3",
        "after:-top-3",
        "after:right-0",
        "after:bottom-0",
      ])
    )
    expect(cls).not.toContain("after:-left-[100vw]")
  })

  it("iOS 壳里点击区域延伸到屏幕左边和上边", () => {
    ;(window as unknown as Record<string, unknown>).__CODEG_SHELL__ = "ios"
    renderButton()
    const cls = screen
      .getByRole("button", { name: "Back" })
      .className.split(/\s+/)
    expect(cls).toEqual(
      expect.arrayContaining([
        "after:-left-[100vw]",
        "after:-top-[100vh]",
        "after:right-0",
        "after:bottom-0",
      ])
    )
    expect(cls).not.toContain("after:-left-3")
  })
})

/** 写着东西的一页；`takesOver`：自己接管返回按钮（技能编辑器这样写） */
function Draft({
  takesOver = false,
  onDiscard = () => {},
}: {
  takesOver?: boolean
  onDiscard?: () => void
}) {
  const { leave, leaving, confirm, cancel } = useUnsaved(true, onDiscard)
  useMobileBackOverride(takesOver ? () => leave(leaveInPage) : null)
  return leaving ? (
    <div role="alertdialog">
      <button onClick={cancel}>Keep editing</button>
      <button onClick={confirm}>Leave</button>
    </div>
  ) : null
}

describe("MobileBackButton：页面上有没保存的字", () => {
  const press = (name: string) =>
    fireEvent.click(screen.getByRole("button", { name }))
  const question = () => screen.queryByRole("alertdialog")
  const gone = () =>
    router.back.mock.calls.length + router.push.mock.calls.length
  function open(takesOver: boolean, onDiscard?: () => void) {
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <MobileBackButton />
        <Draft takesOver={takesOver} onDiscard={onDiscard} />
      </NextIntlClientProvider>
    )
  }

  // 没有上一页：直接换到工作区，浏览器那边没有后退可拦。有上一页：没有
  // Navigation API 的浏览器（jsdom 也没有）拦不了后退。两种都要按钮自己先问
  describe.each([
    ["没有上一页", 1],
    ["有上一页，浏览器拦不了后退", 3],
  ])("%s", (_, length) => {
    it.each([
      ["页面没接管返回按钮", false],
      ["页面自己接管了返回按钮", true],
    ])("%s：先问一次，「继续编辑」留下，答应了才走", (_name, takesOver) => {
      historyLength = length
      const discarded = vi.fn()
      open(takesOver, discarded)

      press("Back")
      expect(gone()).toBe(0)
      expect(question()).not.toBeNull()
      press("Keep editing")
      expect(question()).toBeNull()
      expect(gone()).toBe(0)
      expect(discarded).not.toHaveBeenCalled()

      press("Back")
      press("Leave")
      // 答应了就走，不接着再问一遍
      expect(question()).toBeNull()
      expect(discarded).toHaveBeenCalledTimes(1)
      expect(gone()).toBe(1)
      if (length > 1) expect(router.back).toHaveBeenCalledTimes(1)
      else expect(router.push).toHaveBeenCalledWith("/workspace")
    })
  })

  it("页面接管返回按钮做别的（回到列表）：不问，也不离开", () => {
    const toList = vi.fn()
    function Detail() {
      useMobileBackOverride(toList)
      return null
    }
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <MobileBackButton />
        <Detail />
        <Draft />
      </NextIntlClientProvider>
    )
    press("Back")
    expect(toList).toHaveBeenCalledTimes(1)
    expect(question()).toBeNull()
    expect(gone()).toBe(0)
  })
})
