import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"
import { setInPageRouter } from "@/lib/in-page-navigation"

// #3244：宽屏网页版的设置页（工作区另开的、直接打开的）左上角有「返回工作区」

const state = vi.hoisted(() => ({ mobile: false, desktop: false }))

vi.mock("next/navigation", () => ({
  usePathname: () => "/settings/system",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => state.mobile }))
vi.mock("@/lib/transport/detect", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport/detect")>()),
  detectEnvironment: () => (state.desktop ? "tauri" : "web"),
}))
vi.mock("@/components/layout/app-title-bar", () => ({
  AppTitleBar: ({ left }: { left?: React.ReactNode }) => (
    <div data-testid="title-bar">{left}</div>
  ),
}))
vi.mock("@/components/ui/app-toaster", () => ({ AppToaster: () => null }))

import { SettingsShell } from "./settings-shell"

const router = { push: vi.fn(), back: vi.fn() }
let unregister: () => void = () => {}

const shell = () => (
  <NextIntlClientProvider locale="en" messages={en}>
    <SettingsShell>
      <div />
    </SettingsShell>
  </NextIntlClientProvider>
)

beforeEach(() => {
  state.mobile = false
  state.desktop = false
  router.push.mockReset()
  router.back.mockReset()
  window.sessionStorage.clear()
  unregister = setInPageRouter(router)
})
afterEach(() => {
  unregister()
  vi.restoreAllMocks()
})

const workspaceButton = () =>
  screen.queryByRole("button", { name: "Back to workspace" })

describe("设置页的「返回工作区」", () => {
  it("宽屏网页版直接打开的：有，点了在当前页回到工作区", () => {
    render(shell())
    fireEvent.click(workspaceButton()!)
    expect(router.push).toHaveBeenCalledWith("/workspace")
  })

  it("桌面版没有", () => {
    state.desktop = true
    render(shell())
    expect(workspaceButton()).toBeNull()
  })

  it("手机布局没有（用原来的返回按钮）", () => {
    state.mobile = true
    render(shell())
    expect(workspaceButton()).toBeNull()
  })
})
