import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"
import { setInPageRouter } from "@/lib/in-page-navigation"

// #1332：手机布局下设置页在当前页打开，标题栏左边有返回按钮

const state = vi.hoisted(() => ({ mobile: true }))

vi.mock("next/navigation", () => ({
  usePathname: () => "/settings/general",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => state.mobile }))
vi.mock("@/components/layout/app-title-bar", () => ({
  AppTitleBar: ({ left }: { left?: React.ReactNode }) => (
    <div data-testid="title-bar">{left}</div>
  ),
}))
vi.mock("@/components/ui/app-toaster", () => ({ AppToaster: () => null }))
const platform = vi.hoisted(() => ({ closeAppWindow: vi.fn() }))
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  closeAppWindow: platform.closeAppWindow,
}))

import { SettingsShell } from "./settings-shell"

const router = { push: vi.fn(), back: vi.fn() }
let unregister: () => void = () => {}
let historyLength = 1

const shell = () => (
  <NextIntlClientProvider locale="en" messages={en}>
    <SettingsShell>
      <div />
    </SettingsShell>
  </NextIntlClientProvider>
)

beforeEach(() => {
  state.mobile = true
  historyLength = 1
  router.push.mockReset()
  router.back.mockReset()
  vi.spyOn(window.history, "length", "get").mockImplementation(
    () => historyLength
  )
  unregister = setInPageRouter(router)
})
afterEach(() => {
  Object.defineProperty(window, "opener", { value: null, configurable: true })
  platform.closeAppWindow.mockReset()
  unregister()
  vi.restoreAllMocks()
})

const backButton = () =>
  screen.queryByRole("button", { name: en.Folder.windowControls.back })

describe("设置页的返回按钮", () => {
  it("手机布局下有，有历史记录就后退", () => {
    historyLength = 4
    render(shell())
    fireEvent.click(backButton()!)
    expect(router.back).toHaveBeenCalledTimes(1)
  })

  it("没有历史记录就回到工作区", () => {
    render(shell())
    fireEvent.click(backButton()!)
    expect(router.push).toHaveBeenCalledWith("/workspace")
  })

  it("宽屏没有", () => {
    state.mobile = false
    render(shell())
    expect(backButton()).toBeNull()
  })
})

// #2985：宽屏网页另开的设置窗口左上角有「返回工作区」
describe("宽屏设置窗口的「返回工作区」", () => {
  const workspaceButton = () =>
    screen.queryByRole("button", { name: en.SettingsShell.backToWorkspace })
  const clickWorkspaceButton = () =>
    fireEvent.click(
      screen.getByRole("button", { name: en.SettingsShell.backToWorkspace })
    )

  beforeEach(() => {
    state.mobile = false
  })

  it("手机布局下没有（用的是返回按钮）", () => {
    state.mobile = true
    render(shell())
    expect(workspaceButton()).toBeNull()
  })

  it("有打开它的原窗口时关掉设置窗口，不在这一页跳走", async () => {
    const opener = { closed: false, focus: vi.fn() }
    Object.defineProperty(window, "opener", {
      value: opener,
      configurable: true,
    })
    platform.closeAppWindow.mockResolvedValue(true)
    render(shell())
    clickWorkspaceButton()
    await waitFor(() =>
      expect(platform.closeAppWindow).toHaveBeenCalledTimes(1)
    )
    expect(opener.focus).toHaveBeenCalled()
    expect(router.push).not.toHaveBeenCalled()
  })

  it("关不掉时在当前页跳回工作区", async () => {
    Object.defineProperty(window, "opener", {
      value: { closed: false, focus: vi.fn() },
      configurable: true,
    })
    platform.closeAppWindow.mockResolvedValue(false)
    render(shell())
    clickWorkspaceButton()
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/workspace"))
  })

  it("没有原窗口时直接在当前页跳回工作区", async () => {
    render(shell())
    clickWorkspaceButton()
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/workspace"))
    expect(platform.closeAppWindow).not.toHaveBeenCalled()
  })
})
