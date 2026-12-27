import { render } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import zhMessages from "@/i18n/messages/zh-CN.json"
import type { WorkbenchApp, WorkbenchAppStatus } from "@/lib/types"
import { useWorkbenchAppsStore } from "@/stores/workbench-apps-store"

// 电脑版「应用」页：服务换了进程，打开着的原生页面要重新加载一次。
// 状态的顺序照后端实际广播的（workbench_apps/mod.rs）：菜单「重启」停进程时
// reachable 还没清，先广播一次旧的 running，接着 starting、running，中间没有
// stopped；「停止」先探一次再广播，所以有 stopped。
const env = vi.hoisted(() => ({
  reload: vi.fn(() => Promise.resolve()),
}))

vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  isDesktop: () => true,
}))
vi.mock("@/lib/browser/browser-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/browser/browser-api")>()),
  browserReload: env.reload,
}))
vi.mock("@/components/browser/browser-tab-view", () => ({
  BrowserTabView: () => <div data-testid="native-page" />,
}))
vi.mock("@/lib/platform", () => ({
  openUrl: vi.fn(() => Promise.resolve()),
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

const APP: WorkbenchApp = {
  id: "demo-board",
  name: "演示看板",
  url: "http://127.0.0.1:3000/",
  startCommand: "node server.mjs",
  launch: "auto",
}

const T0 = "2026-12-18T10:00:00Z"
const T1 = "2026-12-18T10:05:00Z"

const up = (startedAt?: string): WorkbenchAppStatus => ({
  id: APP.id,
  reachable: true,
  process: "running",
  managed: true,
  startedAt,
})
const stopping: WorkbenchAppStatus = {
  id: APP.id,
  reachable: true,
  process: "idle",
  managed: false,
  startedAt: T0,
}
const stopped: WorkbenchAppStatus = {
  id: APP.id,
  reachable: false,
  process: "idle",
  managed: false,
  startedAt: T0,
}
const starting: WorkbenchAppStatus = {
  id: APP.id,
  reachable: false,
  process: "starting",
  managed: true,
  startedAt: T1,
}

/** No status for the app: the list was read again and did not carry it. */
const lost = undefined

function tree(status: WorkbenchAppStatus | undefined) {
  return (
    <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
      <AppPane app={APP} status={status} active onShowLog={() => {}} />
    </NextIntlClientProvider>
  )
}

function play(
  sequence: [WorkbenchAppStatus, ...(WorkbenchAppStatus | undefined)[]]
) {
  useWorkbenchAppsStore.setState({
    statuses: { [APP.id]: sequence[0] },
    openedIds: [APP.id],
  })
  const view = render(tree(sequence[0]))
  for (const status of sequence.slice(1)) view.rerender(tree(status))
}

beforeEach(() => {
  env.reload.mockClear()
})

describe("AppPane on the desktop, when the service is restarted", () => {
  it("reloads the page once after Restart from the menu", () => {
    play([up(T0), stopping, starting, up(T1)])
    expect(env.reload).toHaveBeenCalledTimes(1)
  })

  it("reloads the page once after Stop and then Start", () => {
    play([up(T0), stopped, starting, up(T1)])
    expect(env.reload).toHaveBeenCalledTimes(1)
  })

  it("counts starting as down, whatever the start time says", () => {
    play([up(), { ...starting, startedAt: undefined }, up()])
    expect(env.reload).toHaveBeenCalledTimes(1)
  })

  it("reloads the page when the service answers from a process started later", () => {
    play([up(T0), up(T1)])
    expect(env.reload).toHaveBeenCalledTimes(1)
  })

  it("leaves the page alone when the same process is reported again", () => {
    play([up(T0), up(T0)])
    expect(env.reload).not.toHaveBeenCalled()
  })

  it("leaves the page of a service codeg did not start alone while it answers", () => {
    play([up(), up()])
    expect(env.reload).not.toHaveBeenCalled()
  })

  // 记账的边角：重启那一次刷新以后，「断过」要清掉、记下的启动时间要换成新的；
  // 状态一时没了（unknown）不算断过。
  it("reloads once for a restart, and not again when a lost status comes back", () => {
    play([up(T0), stopped, starting, up(T1), lost, up(T1)])
    expect(env.reload).toHaveBeenCalledTimes(1)
  })

  // 只有两个都知道、又不一样，才算换了进程：启动时间从无到有、从有到无都不算。
  it("does not take a start time appearing or going away for another process", () => {
    play([up(), up(T0), up()])
    expect(env.reload).not.toHaveBeenCalled()
  })
})
