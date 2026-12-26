import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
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

// 服务换了进程，页面要重新拿一次授权、重新打开：codeg 重启后旧授权全部作废。
// 状态的顺序照后端实际广播的（workbench_apps/mod.rs）：菜单「重启」停进程时
// reachable 还没清，先广播一次旧的 running，接着 starting、running，中间没有
// stopped；codeg 重启后随它启动的应用直接以新进程的 running 回来。
describe("AppPane in a browser, when the service is restarted", () => {
  const T0 = "2026-12-18T10:00:00Z"
  const T1 = "2026-12-18T10:05:00Z"
  const up = (startedAt?: string): WorkbenchAppStatus => ({
    ...running,
    startedAt,
  })
  const stopping: WorkbenchAppStatus = {
    ...running,
    process: "idle",
    managed: false,
    startedAt: T0,
  }
  const down: WorkbenchAppStatus = {
    ...stopping,
    reachable: false,
  }
  const starting: WorkbenchAppStatus = {
    ...running,
    reachable: false,
    process: "starting",
    startedAt: T1,
  }

  async function play(target: WorkbenchApp, sequence: WorkbenchAppStatus[]) {
    api.bridgeStatus.mockResolvedValue(ENABLED)
    api.bridgeOpen.mockResolvedValue(OPENED)
    useWorkbenchAppsStore.setState({
      statuses: { [running.id]: sequence[0] },
      openedIds: [],
    })
    const view = render(paneTree(target, sequence[0]))
    await waitFor(() => expect(document.querySelector("iframe")).not.toBeNull())
    for (const status of sequence.slice(1)) {
      view.rerender(paneTree(target, status))
    }
    return view
  }

  it("takes a new grant once after Restart from the menu", async () => {
    await play(app("http://127.0.0.1:3000/"), [
      up(T0),
      stopping,
      starting,
      up(T1),
    ])
    expect(api.bridgeOpen).toHaveBeenCalledTimes(2)
  })

  it("takes a new grant once after Stop and then Start", async () => {
    await play(app("http://127.0.0.1:3000/"), [up(T0), down, starting, up(T1)])
    expect(api.bridgeOpen).toHaveBeenCalledTimes(2)
  })

  it("takes a new grant when the service answers from a process started later", async () => {
    await play(app("http://127.0.0.1:3000/"), [up(T0), up(T1)])
    expect(api.bridgeOpen).toHaveBeenCalledTimes(2)
  })

  it("keeps the grant when the same process is reported again", async () => {
    await play(app("http://127.0.0.1:3000/"), [up(T0), up(T0)])
    expect(api.bridgeOpen).toHaveBeenCalledTimes(1)
  })
})

// 授权失效（codeg 重启、端口桥闲置关掉）后，端口桥的 403 页给外面发一个固定的词
// （browser_bridge.rs 的 EXPIRED_MESSAGE）。只认自己这个 iframe、在端口桥自己的源上
// 发来的：重新拿一次授权、重新打开。刚重拿过马上又失效（比如浏览器不给 iframe 存
// cookie），再拿也没用，不再自己转圈，换成说明卡片。
describe("AppPane in a browser, when the bridge says the grant is gone", () => {
  const EXPIRED = "codeg-bridge:expired"
  const URL_ON_HOST = "http://127.0.0.1:3000/"
  const STUCK_TITLE = "演示看板 的页面没能重新打开"
  const external: WorkbenchAppStatus = {
    id: "demo-board",
    reachable: true,
    process: "idle",
    managed: false,
  }

  /** The page's frame once there is one that is not `previous`. */
  function frameAfter(previous: HTMLIFrameElement | null) {
    return waitFor(() => {
      const frame = document.querySelector("iframe")
      expect(frame).not.toBeNull()
      expect(frame).not.toBe(previous)
      return frame as HTMLIFrameElement
    })
  }

  function openPage(target: WorkbenchApp, status: WorkbenchAppStatus) {
    api.bridgeStatus.mockResolvedValue(ENABLED)
    api.bridgeOpen.mockResolvedValue(OPENED)
    useWorkbenchAppsStore.setState({
      statuses: { [status.id]: status },
      openedIds: [],
    })
    render(paneTree(target, status))
    return frameAfter(null)
  }

  function post(frame: HTMLIFrameElement, init: MessageEventInit = {}) {
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: EXPIRED,
          origin: new URL(frame.src).origin,
          source: frame.contentWindow,
          ...init,
        })
      )
    })
  }

  it("takes a new grant and opens the page again", async () => {
    const frame = await openPage(app(URL_ON_HOST), running)
    post(frame)
    await frameAfter(frame)
    expect(api.bridgeOpen).toHaveBeenCalledTimes(2)
  })

  it("does the same for a service codeg does not start", async () => {
    const target = { ...app(URL_ON_HOST), startCommand: undefined }
    const frame = await openPage(target, external)
    post(frame)
    await frameAfter(frame)
    expect(api.bridgeOpen).toHaveBeenCalledTimes(2)
  })

  // 服务停着时端口上没人监听，codeg 会以「端口不是你的」拒掉新授权；
  // 等服务回来、页面重新加载时再拿。「停着」的每一种都算：菜单「重启」中途的
  // starting、codeg 重启后没人起的 stopped、进程在但地址不应的、退出的、起不来的。
  it.each<[string, WorkbenchAppStatus]>([
    ["starting", { ...running, reachable: false, process: "starting" }],
    [
      "stopped",
      { ...running, reachable: false, process: "idle", managed: false },
    ],
    ["notAnswering", { ...running, reachable: false, process: "running" }],
    ["exited", stopped],
    [
      "failed",
      { ...running, reachable: false, process: "failed", managed: false },
    ],
  ])(
    "ignores the word while the service is %s, and takes a new grant once it is back",
    async (_state, down) => {
      api.bridgeStatus.mockResolvedValue(ENABLED)
      api.bridgeOpen.mockResolvedValueOnce(OPENED).mockRejectedValue(NOT_OWNED)
      useWorkbenchAppsStore.setState({
        statuses: { [running.id]: running },
        openedIds: [],
      })
      const target = app(URL_ON_HOST)
      const view = render(paneTree(target, running))
      const frame = await frameAfter(null)

      view.rerender(paneTree(target, down))
      post(frame)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
      expect(api.bridgeOpen).toHaveBeenCalledTimes(1)
      expect(screen.queryByText("不能在这里打开 演示看板")).toBeNull()
      expect(document.querySelector("iframe")).toBe(frame)

      api.bridgeOpen.mockResolvedValue(OPENED)
      view.rerender(paneTree(target, running))
      await frameAfter(frame)
      expect(api.bridgeOpen).toHaveBeenCalledTimes(2)
      expect(screen.queryByText("不能在这里打开 演示看板")).toBeNull()
    }
  )

  it("believes the word only from its own frame, on the bridge's origin", async () => {
    const frame = await openPage(app(URL_ON_HOST), running)
    const other = document.createElement("iframe")
    document.body.appendChild(other)
    post(frame, { source: other.contentWindow })
    post(frame, { source: window })
    post(frame, { origin: window.location.origin })
    post(frame, { origin: "https://elsewhere.example.test" })
    post(frame, { data: "something else" })
    post(frame, { data: { type: EXPIRED } })
    other.remove()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(api.bridgeOpen).toHaveBeenCalledTimes(1)
    expect(document.querySelector("iframe")).toBe(frame)
  })

  it("says why instead of going round when the new grant is refused at once", async () => {
    const frame = await openPage(app(URL_ON_HOST), running)
    post(frame)
    post(await frameAfter(frame))
    expect(await screen.findByText(STUCK_TITLE)).toBeTruthy()
    expect(document.querySelector("iframe")).toBeNull()
    expect(api.bridgeOpen).toHaveBeenCalledTimes(2)

    fireEvent.click(screen.getByRole("button", { name: "重新打开" }))
    await frameAfter(null)
    expect(api.bridgeOpen).toHaveBeenCalledTimes(3)
    expect(screen.queryByText(STUCK_TITLE)).toBeNull()
  })

  it("counts Reopen as a new grant: refused at once, it says so again", async () => {
    const start = Date.parse("2026-12-18T10:00:00Z")
    const now = vi.spyOn(Date, "now").mockReturnValue(start)
    try {
      const frame = await openPage(app(URL_ON_HOST), running)
      post(frame)
      post(await frameAfter(frame))
      expect(await screen.findByText(STUCK_TITLE)).toBeTruthy()

      // 隔了一阵才点「重新打开」，新页面又马上被拒。
      now.mockReturnValue(start + 60_000)
      fireEvent.click(screen.getByRole("button", { name: "重新打开" }))
      post(await frameAfter(null))
      expect(await screen.findByText(STUCK_TITLE)).toBeTruthy()
      expect(api.bridgeOpen).toHaveBeenCalledTimes(3)
    } finally {
      now.mockRestore()
    }
  })

  // 30 秒是从上次因为这个词重拿授权算起的；中间服务停起一轮、页面重新加载，
  // 不重新计时：重新加载拿到的授权马上又失效，同样说明再拿也没用。
  it("keeps the quiet window across a restart of the service", async () => {
    const start = Date.parse("2026-12-18T10:00:00Z")
    const now = vi.spyOn(Date, "now").mockReturnValue(start)
    try {
      api.bridgeStatus.mockResolvedValue(ENABLED)
      api.bridgeOpen.mockResolvedValue(OPENED)
      useWorkbenchAppsStore.setState({
        statuses: { [running.id]: running },
        openedIds: [],
      })
      const target = app(URL_ON_HOST)
      const view = render(paneTree(target, running))
      const frame = await frameAfter(null)
      post(frame)
      const regranted = await frameAfter(frame)

      view.rerender(paneTree(target, stopped))
      view.rerender(paneTree(target, running))
      const reloaded = await frameAfter(regranted)
      expect(api.bridgeOpen).toHaveBeenCalledTimes(3)

      now.mockReturnValue(start + 29_000)
      post(reloaded)
      expect(await screen.findByText(STUCK_TITLE)).toBeTruthy()
      expect(document.querySelector("iframe")).toBeNull()
      expect(api.bridgeOpen).toHaveBeenCalledTimes(3)
    } finally {
      now.mockRestore()
    }
  })

  it("takes a new grant again once the last one has held a while", async () => {
    const start = Date.parse("2026-12-18T10:00:00Z")
    const now = vi.spyOn(Date, "now").mockReturnValue(start)
    try {
      const frame = await openPage(app(URL_ON_HOST), running)
      post(frame)
      const again = await frameAfter(frame)
      now.mockReturnValue(start + 60_000)
      post(again)
      await frameAfter(again)
      expect(api.bridgeOpen).toHaveBeenCalledTimes(3)
      expect(screen.queryByText(STUCK_TITLE)).toBeNull()
    } finally {
      now.mockRestore()
    }
  })
})
