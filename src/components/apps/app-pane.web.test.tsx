import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import zhMessages from "@/i18n/messages/zh-CN.json"
import type { WorkbenchApp, WorkbenchAppStatus } from "@/lib/types"
import { useWorkbenchAppsStore } from "@/stores/workbench-apps-store"

// 网页和手机上的「应用」页：页面打不开的三种情况都换成中文卡片，
// 启动、停止、重启、日志按钮照常在。
const api = vi.hoisted(() => ({
  bridgeStatus: vi.fn(),
  bridgeOpen: vi.fn(),
  bridgeClose: vi.fn(() => Promise.resolve()),
  probeBridge: vi.fn(() => Promise.resolve(true)),
  openUrl: vi.fn(() => Promise.resolve()),
}))

vi.mock("@/lib/browser/browser-bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/browser/browser-bridge")>()),
  bridgeStatus: api.bridgeStatus,
  bridgeOpen: api.bridgeOpen,
  bridgeClose: api.bridgeClose,
  probeBridge: api.probeBridge,
}))
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  isDesktop: () => false,
}))
vi.mock("@/lib/platform", () => ({
  openUrl: api.openUrl,
  subscribe: vi.fn().mockResolvedValue(() => {}),
  onTransportReconnect: vi.fn(() => () => {}),
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({ routeId: "apps" }),
}))
vi.mock("@/lib/browser/use-browser-capabilities", () => ({
  useBrowserCapabilities: () => null,
}))
vi.mock("./app-actions", () => ({
  runAppAction: vi.fn(() => Promise.resolve()),
}))

import { AppPane } from "./app-pane"

const ENABLED = {
  enabled: true,
  ports: [0],
  publicHost: null,
  hostPattern: null,
}
const OFF = { ...ENABLED, enabled: false, ports: [] }

function app(url: string): WorkbenchApp {
  return {
    id: "demo-board",
    name: "演示看板",
    url,
    startCommand: "node server.mjs",
    launch: "auto",
  }
}

const running: WorkbenchAppStatus = {
  id: "demo-board",
  reachable: true,
  process: "running",
  managed: true,
}

const stopped: WorkbenchAppStatus = {
  ...running,
  reachable: false,
  process: "exited",
}

const NOT_OWNED = {
  code: "permission_denied",
  message: "port 3000 is not served by this user",
  detail: null,
  i18n_key: "browser.bridge.errors.notOwned",
  i18n_params: { port: "3000" },
}

const OPENED = {
  targetPort: 3000,
  bridgePort: 3081,
  bridgeHost: null,
  entryPath: "/__codeg_bridge/enter/cap-one",
  publicHost: null,
  path: "/",
}

function paneTree(target: WorkbenchApp, status: WorkbenchAppStatus) {
  return (
    <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
      <AppPane app={target} status={status} active onShowLog={() => {}} />
    </NextIntlClientProvider>
  )
}

function renderPane(target: WorkbenchApp) {
  useWorkbenchAppsStore.setState({
    statuses: { [running.id]: running },
    openedIds: [],
  })
  return render(paneTree(target, running))
}

function expectServiceButtons() {
  for (const action of ["restart", "stop", "log"]) {
    expect(
      document.querySelector(`[data-app-action="${action}"]`)
    ).not.toBeNull()
  }
}

beforeEach(() => {
  api.bridgeStatus.mockReset()
  api.bridgeOpen.mockReset()
  api.bridgeClose.mockClear()
  api.openUrl.mockClear()
})

describe("AppPane in a browser", () => {
  it("a public address: says it does not go through the server and opens it in the browser", async () => {
    api.bridgeStatus.mockResolvedValue(ENABLED)
    renderPane(app("https://board.example.com/"))
    expect(await screen.findByText("演示看板 不经过服务器")).toBeTruthy()
    expect(
      screen.getByText("board.example.com 不在服务器本机上，请在浏览器里打开。")
    ).toBeTruthy()
    expectServiceButtons()
    fireEvent.click(screen.getByRole("button", { name: "在浏览器打开" }))
    expect(api.openUrl).toHaveBeenCalledWith("https://board.example.com/")
    expect(document.querySelector("iframe")).toBeNull()
    expect(api.bridgeOpen).not.toHaveBeenCalled()
  })

  it("the bridge is off: says the server has not opened apps to phones and browsers", async () => {
    api.bridgeStatus.mockResolvedValue(OFF)
    renderPane(app("http://127.0.0.1:3000/"))
    expect(
      await screen.findByText("这台服务器还没开放从手机和网页打开应用")
    ).toBeTruthy()
    expect(
      screen.getByText(
        "演示看板 在服务器上运行。可以在电脑版里打开它；服务器开放后这里也能直接打开。"
      )
    ).toBeTruthy()
    expectServiceButtons()
    expect(screen.queryByRole("button", { name: "在浏览器打开" })).toBeNull()
    expect(document.querySelector("iframe")).toBeNull()
  })

  it("a port that is not the user's: says so, and keeps the service buttons", async () => {
    api.bridgeStatus.mockResolvedValue(ENABLED)
    api.bridgeOpen.mockRejectedValue({
      code: "permission_denied",
      message: "port 3000 is not served by this user",
      detail: null,
      i18n_key: "browser.bridge.errors.notOwned",
      i18n_params: { port: "3000" },
    })
    renderPane(app("http://127.0.0.1:3000/"))
    expect(await screen.findByText("不能在这里打开 演示看板")).toBeTruthy()
    expect(
      screen.getByText(
        "127.0.0.1:3000 这个端口不是你的程序开的，为了安全不能经服务器打开。"
      )
    ).toBeTruthy()
    expectServiceButtons()
    expect(screen.queryByRole("button", { name: "在浏览器打开" })).toBeNull()
    expect(document.querySelector("iframe")).toBeNull()
  })

  it("an own port with the bridge on: the page opens through the bridge", async () => {
    api.bridgeStatus.mockResolvedValue(ENABLED)
    api.bridgeOpen.mockResolvedValue({
      targetPort: 3000,
      bridgePort: 3081,
      bridgeHost: null,
      entryPath: "/__codeg_bridge/enter/cap-one",
      publicHost: null,
      path: "/",
    })
    renderPane(app("http://127.0.0.1:3000/"))
    await waitFor(() => expect(document.querySelector("iframe")).not.toBeNull())
    expect(screen.queryByText("不能在这里打开 演示看板")).toBeNull()
  })

  it("a refused port opens again once the user's own service is back up", async () => {
    api.bridgeStatus.mockResolvedValue(ENABLED)
    api.bridgeOpen.mockRejectedValueOnce(NOT_OWNED).mockResolvedValue(OPENED)
    const view = renderPane(app("http://127.0.0.1:3000/"))
    expect(await screen.findByText("不能在这里打开 演示看板")).toBeTruthy()
    // 用户点了卡片上的重启：服务先停下、再跑起来。
    view.rerender(paneTree(app("http://127.0.0.1:3000/"), stopped))
    view.rerender(paneTree(app("http://127.0.0.1:3000/"), running))
    await waitFor(() => expect(document.querySelector("iframe")).not.toBeNull())
    expect(screen.queryByText("不能在这里打开 演示看板")).toBeNull()
  })

  it("a refusal is forgotten when the address changes, even back to the refused one", async () => {
    api.bridgeStatus.mockResolvedValue(ENABLED)
    api.bridgeOpen.mockRejectedValueOnce(NOT_OWNED).mockResolvedValue(OPENED)
    const view = renderPane(app("http://127.0.0.1:3000/"))
    expect(await screen.findByText("不能在这里打开 演示看板")).toBeTruthy()
    view.rerender(paneTree(app("http://127.0.0.1:4000/"), running))
    view.rerender(paneTree(app("http://127.0.0.1:3000/"), running))
    await waitFor(() => expect(document.querySelector("iframe")).not.toBeNull())
    expect(screen.queryByText("不能在这里打开 演示看板")).toBeNull()
  })
})
