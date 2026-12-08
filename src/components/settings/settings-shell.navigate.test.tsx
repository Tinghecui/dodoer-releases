import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"

// #2740：在当前页打开的设置（手机布局、iOS 壳）里切分类用替换、不加历史；
// 点到的那一项马上显示选中；打开后预取所有分类

const state = vi.hoisted(() => ({
  pathname: "/settings/general",
  router: {
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
    back: vi.fn(),
  },
}))

vi.mock("next/navigation", () => ({
  usePathname: () => state.pathname,
  useRouter: () => state.router,
}))
// 宽屏的侧栏布局：导航直接画出来，不用先开抽屉
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }))
vi.mock("@/components/layout/app-title-bar", () => ({
  AppTitleBar: ({ left }: { left?: React.ReactNode }) => (
    <div data-testid="title-bar">{left}</div>
  ),
}))
vi.mock("@/components/ui/app-toaster", () => ({ AppToaster: () => null }))

import { SettingsShell } from "./settings-shell"

function stubMatchMedia(matches: boolean) {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        matches,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList
  )
}

const shell = () => (
  <NextIntlClientProvider locale="en" messages={en}>
    <SettingsShell>
      <div />
    </SettingsShell>
  </NextIntlClientProvider>
)

const navButton = (key: keyof typeof en.SettingsShell.nav) =>
  screen.getByRole("button", { name: en.SettingsShell.nav[key] })

beforeEach(() => {
  state.pathname = "/settings/general"
  for (const fn of Object.values(state.router)) fn.mockReset()
  window.history.replaceState({}, "", "/settings/general?remoteConnectionId=3")
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  window.history.replaceState({}, "", "/")
})

describe("切分类（navigateTo）", () => {
  it("手机布局下用替换、不推新历史，查询参数照旧带过去", () => {
    stubMatchMedia(true)
    render(shell())
    fireEvent.click(navButton("appearance"))
    expect(state.router.replace).toHaveBeenCalledWith(
      "/settings/appearance?remoteConnectionId=3"
    )
    expect(state.router.push).not.toHaveBeenCalled()
  })

  it("宽屏另开的设置窗口照旧推新历史", () => {
    stubMatchMedia(false)
    render(shell())
    fireEvent.click(navButton("appearance"))
    expect(state.router.push).toHaveBeenCalledWith(
      "/settings/appearance?remoteConnectionId=3"
    )
    expect(state.router.replace).not.toHaveBeenCalled()
  })
})

describe("点到的分类马上显示选中", () => {
  it("点击后不等路由变化就是选中，原来那项不再选中", () => {
    stubMatchMedia(true)
    render(shell())
    expect(navButton("general")).toHaveAttribute("aria-current", "page")
    fireEvent.click(navButton("appearance"))
    // 路由还没变（pathname 还是 general）
    expect(navButton("appearance")).toHaveAttribute("aria-current", "page")
    expect(navButton("appearance")).toHaveAttribute("data-variant", "secondary")
    expect(navButton("general")).not.toHaveAttribute("aria-current")
  })

  it("导航一直没落地：过一会儿回到实际的分类", () => {
    vi.useFakeTimers()
    stubMatchMedia(true)
    render(shell())
    fireEvent.click(navButton("appearance"))
    expect(navButton("appearance")).toHaveAttribute("aria-current", "page")
    act(() => {
      vi.advanceTimersByTime(5_000)
    })
    expect(navButton("general")).toHaveAttribute("aria-current", "page")
    expect(navButton("appearance")).not.toHaveAttribute("aria-current")
  })

  it("路由变了以后跟着实际路径走", () => {
    stubMatchMedia(true)
    const view = render(shell())
    fireEvent.click(navButton("appearance"))
    // 路由落到了别的页（比如被重定向）
    state.pathname = "/settings/system"
    view.rerender(shell())
    expect(navButton("system")).toHaveAttribute("aria-current", "page")
    expect(navButton("appearance")).not.toHaveAttribute("aria-current")
  })
})

describe("预取分类", () => {
  it("打开后预取导航里的每一页，重画不再预取", () => {
    stubMatchMedia(true)
    const view = render(shell())
    const prefetched = state.router.prefetch.mock.calls.map((c) => c[0])
    expect(prefetched).toContain("/settings/appearance")
    expect(prefetched).toContain("/settings/system")
    expect(prefetched).toContain("/settings/agents")
    expect(new Set(prefetched).size).toBe(prefetched.length)
    const count = state.router.prefetch.mock.calls.length
    view.rerender(shell())
    fireEvent.click(navButton("appearance"))
    expect(state.router.prefetch).toHaveBeenCalledTimes(count)
  })
})
