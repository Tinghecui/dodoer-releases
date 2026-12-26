import { fireEvent, render, screen, within } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"
import { useUnsaved } from "@/hooks/use-unsaved"
import type { CoworkInfo } from "@/lib/cowork/info"
import { navigateInPage, setInPageRouter } from "@/lib/in-page-navigation"

// 主线的「返回工作区」（#3244）合进抢先版以后：
// 1. 手机、宽屏、门户、没有门户，标题栏左边回去的按钮都正好一个；
// 2. 页面上有没保存的改动时（技能编辑器，`lib/leave-guard.ts`），点「返回工作区」
//    和点左边菜单一样先问。

const state = vi.hoisted(() => ({ mobile: false, desktop: false }))
const info = vi.hoisted(() => ({ value: null as CoworkInfo | null }))

vi.mock("next/navigation", () => ({
  usePathname: () => "/settings/skills",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => state.mobile }))
vi.mock("@/lib/transport/detect", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport/detect")>()),
  detectEnvironment: () => (state.desktop ? "tauri" : "web"),
}))
vi.mock("@/lib/cowork/info", () => ({
  useCoworkInfo: () => info.value,
  useCoworkInfoLoaded: () => true,
}))
vi.mock("@/components/layout/app-title-bar", () => ({
  AppTitleBar: ({ left }: { left?: React.ReactNode }) => (
    <div data-testid="title-bar">{left}</div>
  ),
}))
vi.mock("@/components/ui/app-toaster", () => ({ AppToaster: () => null }))

import { SettingsShell } from "./settings-shell"

const portalInfo: CoworkInfo = {
  product: "Cowork",
  projectsRoot: "/home/cw-a/work",
  portal: true,
  updateDisabled: true,
}
const router = { push: vi.fn(), back: vi.fn() }
let unregister: () => void = () => {}

const shell = (page: React.ReactNode = <div />) => (
  <NextIntlClientProvider locale="en" messages={en}>
    <SettingsShell>{page}</SettingsShell>
  </NextIntlClientProvider>
)

beforeEach(() => {
  state.mobile = false
  state.desktop = false
  info.value = null
  router.push.mockReset()
  router.back.mockReset()
  window.sessionStorage.clear()
  window.history.replaceState(null, "", "/settings/skills")
  unregister = setInPageRouter(router)
})
afterEach(() => {
  // 回工作区会清掉「在当前页打开」的记录（内存里的那份也清）
  navigateInPage("/workspace")
  unregister()
  window.history.replaceState(null, "", "/")
  vi.restoreAllMocks()
})

const BACK = en.Folder.windowControls.back
const TO_WORKSPACE = en.SettingsShell.backToWorkspace

/** 标题栏左边能回去的按钮，按名字列出来（菜单键不算） */
const waysBack = () =>
  within(screen.getByTestId("title-bar"))
    .queryAllByRole("button")
    .map((button) => button.getAttribute("aria-label") ?? button.textContent)
    .filter((name) => name === BACK || name === TO_WORKSPACE)

describe("设置页回去的按钮：合并以后每种情况正好一个", () => {
  for (const portal of [false, true]) {
    const where = portal ? "门户" : "没有门户"

    it(`${where}，手机：只有原来的返回`, () => {
      info.value = portal ? portalInfo : null
      state.mobile = true
      render(shell())
      expect(waysBack()).toEqual([BACK])
    })

    it(`${where}，宽屏另开或直接打开的：只有「返回工作区」`, () => {
      info.value = portal ? portalInfo : null
      render(shell())
      expect(waysBack()).toEqual([TO_WORKSPACE])
    })

    it(`${where}，在当前页打开以后拉宽的：只有原来的返回`, () => {
      info.value = portal ? portalInfo : null
      navigateInPage("/settings/skills")
      render(shell())
      expect(waysBack()).toEqual([BACK])
    })

    it(`${where}，桌面版：没有`, () => {
      info.value = portal ? portalInfo : null
      state.desktop = true
      render(shell())
      expect(waysBack()).toEqual([])
    })
  }
})

/** 一页写着没保存的东西：照技能编辑器的用法挂 `useUnsaved` */
function Draft() {
  const unsaved = useUnsaved(true, () => {})
  if (!unsaved.leaving) return null
  return (
    <div role="alertdialog">
      <button onClick={unsaved.confirm}>discard</button>
      <button onClick={unsaved.cancel}>stay</button>
    </div>
  )
}

describe("有没保存的改动时点「返回工作区」", () => {
  const workspaceButton = () =>
    screen.getByRole("button", { name: TO_WORKSPACE })

  it("先问，不直接走；答「留下」就留在这页", () => {
    render(shell(<Draft />))
    fireEvent.click(workspaceButton())
    expect(router.push).not.toHaveBeenCalled()
    expect(screen.getByRole("alertdialog")).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "stay" }))
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(router.push).not.toHaveBeenCalled()
  })

  it("答「不要了」才回工作区", () => {
    render(shell(<Draft />))
    fireEvent.click(workspaceButton())
    fireEvent.click(screen.getByRole("button", { name: "discard" }))
    expect(router.push).toHaveBeenCalledWith("/workspace")
  })

  it("没有没保存的：照旧直接回工作区", () => {
    render(shell())
    fireEvent.click(workspaceButton())
    expect(router.push).toHaveBeenCalledWith("/workspace")
  })
})
