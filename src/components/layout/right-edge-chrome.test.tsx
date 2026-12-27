import { act, fireEvent, render } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { RightEdgeChrome } from "./right-edge-chrome"
import enMessages from "@/i18n/messages/en.json"
import { useChangelogStore } from "@/stores/cowork-changelog-store"
import { useRightStatusCapsuleStore } from "@/stores/right-status-capsule-store"

const env = vi.hoisted(() => ({
  auxOpen: false,
  isConversations: true,
  sidebarOpen: false,
  toggleAux: vi.fn(),
  setAuxOpen: vi.fn(),
  openConversations: vi.fn(),
}))

vi.mock("@/contexts/aux-panel-context", () => ({
  useAuxPanelContext: () => ({
    isOpen: env.auxOpen,
    toggle: env.toggleAux,
    setOpen: env.setAuxOpen,
  }),
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({
    isConversations: env.isConversations,
    openConversations: env.openConversations,
  }),
}))
vi.mock("@/contexts/sidebar-context", () => ({
  useSidebarContext: () => ({ isOpen: env.sidebarOpen }),
}))
vi.mock("@/contexts/terminal-context", () => ({
  useTerminalContext: () => ({ isOpen: false, toggle: () => {} }),
}))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: { id: 1 } }),
}))
vi.mock("@/hooks/use-is-active-chat-mode", () => ({
  useIsActiveChatMode: () => false,
}))
vi.mock("@/hooks/use-is-mac", () => ({ useIsMac: () => true }))
vi.mock("@/hooks/use-shortcut-settings", () => ({
  useShortcutSettings: () => ({ shortcuts: {} }),
}))
vi.mock("@/lib/keyboard-shortcuts", () => ({ formatShortcutLabel: () => "" }))
vi.mock("@/lib/api", () => ({ openSettingsWindow: vi.fn() }))
vi.mock("@/components/files/file-panel-toggle", () => ({
  FilePanelToggle: () => null,
}))
vi.mock("@/components/workbench/workbench-content", () => ({
  WorkbenchRouteChromeActions: () => null,
}))
vi.mock("@/components/cowork/status-indicator", () => ({
  StatusIndicator: () => <button data-testid="status-indicator" />,
}))
vi.mock("@/components/cowork/account-menu", () => ({
  CoworkAccountMenu: () => <div data-testid="cowork-account" />,
}))

function renderChrome() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <RightEdgeChrome />
    </NextIntlClientProvider>
  )
}

const topCapsule = () =>
  document.querySelector<HTMLElement>('[data-status-capsule="right"]')

describe("RightEdgeChrome status capsule", () => {
  beforeEach(() => {
    env.auxOpen = false
    env.isConversations = true
    useRightStatusCapsuleStore.setState({ width: 0 })
  })

  it("leads the one corner capsule while the aux panel is collapsed", () => {
    renderChrome()
    const capsule = topCapsule()
    expect(capsule).not.toBeNull()
    expect(
      capsule?.querySelector('[data-testid="status-indicator"]')
    ).toBeTruthy()
    const corner = document.querySelector("[data-right-chrome-capsule]")
    expect(corner?.firstElementChild).toBe(capsule)
    expect(corner?.className).toContain("lg-raised")
    expect(capsule?.querySelector("[data-right-chrome-slot]")).toBeTruthy()
  })

  it("is up there on a full-page route too", () => {
    env.auxOpen = true
    env.isConversations = false
    renderChrome()
    expect(topCapsule()).not.toBeNull()
  })

  it("leaves the top to the aux panel's foot while that panel is open", () => {
    env.auxOpen = true
    renderChrome()
    expect(topCapsule()).toBeNull()
  })

  it("reports its width for the strips' reserve, and 0 once it goes", () => {
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 132.4 } as DOMRect)
    const view = renderChrome()
    expect(useRightStatusCapsuleStore.getState().width).toBe(132)
    view.unmount()
    expect(useRightStatusCapsuleStore.getState().width).toBe(0)
    rect.mockRestore()
  })
  it("leaves the account menu to the sidebar foot", () => {
    for (const auxOpen of [false, true]) {
      env.auxOpen = auxOpen
      const view = renderChrome()
      expect(view.queryByTestId("cowork-account")).toBeNull()
      view.unmount()
    }
  })
})

// Cowork (AI QA #59): the tester could not find a way to the changes panel at
// 1280px — on the forge page the aux toggle was hidden and the buttons had
// only a `title`.
describe("RightEdgeChrome aux-panel toggle", () => {
  beforeEach(() => {
    env.auxOpen = false
    env.isConversations = true
    env.toggleAux.mockClear()
    env.setAuxOpen.mockClear()
    env.openConversations.mockClear()
  })

  it("names its buttons with the plain labels", () => {
    const view = renderChrome()
    expect(
      view.getByRole("button", { name: "Toggle Auxiliary Panel" })
    ).toBeTruthy()
    expect(view.getByRole("button", { name: "Toggle Terminal" })).toBeTruthy()
    expect(view.getByRole("button", { name: "Open Settings" })).toBeTruthy()
  })

  it("toggles the panel in the conversations", () => {
    const view = renderChrome()
    fireEvent.click(
      view.getByRole("button", { name: "Toggle Auxiliary Panel" })
    )
    expect(env.toggleAux).toHaveBeenCalledTimes(1)
    expect(env.openConversations).not.toHaveBeenCalled()
  })

  it("stays on a full-page route and goes back to the conversations with the panel open", () => {
    env.isConversations = false
    const view = renderChrome()
    expect(view.queryByRole("button", { name: "Toggle Terminal" })).toBeNull()
    fireEvent.click(
      view.getByRole("button", { name: "Toggle Auxiliary Panel" })
    )
    expect(env.openConversations).toHaveBeenCalledTimes(1)
    expect(env.setAuxOpen).toHaveBeenCalledWith(true)
    expect(env.toggleAux).not.toHaveBeenCalled()
  })
})

// 侧栏收着时看不到底部那一行「更新了 N 处」，改在设置图标上出点
describe("RightEdgeChrome 更新日志的点", () => {
  const dot = () => document.querySelector("[data-changelog-dot]")
  beforeEach(() => {
    env.auxOpen = false
    env.isConversations = true
    useChangelogStore.setState({ hint: { batch: 3, unseen: 2 }, dismissed: 0 })
  })
  afterEach(() => {
    env.sidebarOpen = false
    useChangelogStore.getState().reset()
  })

  it("侧栏收着才画，读屏也念；看过就没有了", () => {
    const view = renderChrome()
    const settings = view.getByRole("button", {
      name: "Open Settings · What's new: 2",
    })
    expect(settings.contains(dot())).toBe(true)
    act(() => useChangelogStore.getState().dismiss(3))
    expect(dot()).toBeNull()
    view.getByRole("button", { name: "Open Settings" })
  })

  it("侧栏开着：看得到那一行，图标上不画", () => {
    env.sidebarOpen = true
    renderChrome()
    expect(dot()).toBeNull()
  })
})
