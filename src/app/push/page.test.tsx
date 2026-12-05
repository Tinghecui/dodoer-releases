import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest"

const mocks = vi.hoisted(() => ({
  isDesktop: vi.fn(() => false),
  tauriClose: vi.fn(async () => {}),
  toastSuccess: vi.fn(),
  search: "folderId=1",
}))

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(mocks.search),
}))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({}),
  isDesktop: mocks.isDesktop,
  getActiveRemoteConnectionId: () => null,
}))
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ close: mocks.tauriClose }),
}))
vi.mock("@/lib/api", () => ({
  getFolder: async () => ({
    id: 1,
    name: "repo",
    path: "/repo",
    parent_id: null,
  }),
}))
vi.mock("@/contexts/remote-connection-context", () => ({
  RemoteConnectionGate: ({ children }: { children: React.ReactNode }) =>
    children,
}))
vi.mock("@/components/layout/app-title-bar", () => ({
  AppTitleBar: () => null,
}))
vi.mock("@/components/ui/app-toaster", () => ({ AppToaster: () => null }))
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess } }))
vi.mock("@/components/layout/push-workspace", () => ({
  PushWorkspace: ({ onPushed }: { onPushed: () => void }) => (
    <button onClick={onPushed}>push</button>
  ),
}))

import PushPage from "./page"
import { navigateInPage, setInPageRouter } from "@/lib/in-page-navigation"
import enMessages from "@/i18n/messages/en.json"
import zhTWMessages from "@/i18n/messages/zh-TW.json"

let close: MockInstance<() => void>

beforeEach(() => {
  mocks.isDesktop.mockReturnValue(false)
  mocks.tauriClose.mockClear()
  mocks.toastSuccess.mockClear()
  mocks.search = "folderId=1"
})
afterEach(() => {
  close.mockRestore()
  Reflect.deleteProperty(window, "closed")
})

const renderPage = () =>
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <PushPage />
    </NextIntlClientProvider>
  )

describe("push page", () => {
  it("closes its browser window after a push", async () => {
    let closed = false
    close = vi.spyOn(window, "close").mockImplementation(() => {
      closed = true
    })
    // jsdom has no `window.closed`; a browser sets it as the close begins.
    Object.defineProperty(window, "closed", {
      configurable: true,
      get: () => closed,
    })
    renderPage()
    fireEvent.click(await screen.findByRole("button", { name: "push" }))
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1))
    expect(mocks.tauriClose).not.toHaveBeenCalled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it("confirms the push in a tab that won't close", async () => {
    close = vi.spyOn(window, "close").mockImplementation(() => {})
    renderPage()
    fireEvent.click(await screen.findByRole("button", { name: "push" }))
    await vi.waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith("Push successful")
    )
  })

  it("在当前页打开的（手机）：推送成功后返回，回去的页面上也有成功提示", async () => {
    close = vi.spyOn(window, "close").mockImplementation(() => {})
    const back = vi.fn()
    const unregister = setInPageRouter({ push: vi.fn(), back })
    navigateInPage("/push?folderId=1")
    window.history.replaceState({}, "", "/push?folderId=1")
    try {
      renderPage()
      fireEvent.click(await screen.findByRole("button", { name: "push" }))
      await vi.waitFor(() =>
        expect(mocks.toastSuccess).toHaveBeenCalledWith("Push successful")
      )
      expect(close).not.toHaveBeenCalled()
    } finally {
      unregister()
      navigateInPage("/workspace")
      window.sessionStorage.clear()
      window.history.replaceState({}, "", "/")
    }
  })

  // ACanvasHERE/dodoer#2275：「无效文件夹」提示跟着界面语言走，不再写死英文。
  it("shows the invalid folder notice in the interface language", () => {
    close = vi.spyOn(window, "close").mockImplementation(() => {})
    mocks.search = "folderId=abc"
    render(
      <NextIntlClientProvider locale="zh-TW" messages={zhTWMessages}>
        <PushPage />
      </NextIntlClientProvider>
    )
    expect(
      screen.getByText(zhTWMessages.CommitPage.invalidFolderId)
    ).toBeTruthy()
    expect(screen.queryByText("Invalid folder ID")).toBeNull()
  })
})
