import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

const env = vi.hoisted(() => ({
  remote: true,
  health: {} as unknown,
  version: "1.2.0",
  // 这个远端窗口连的是哪个连接。
  connectionId: 7 as number | null,
  call: vi.fn(),
  // The transport's WS `server_info` listeners (`server-info.ts`).
  serverInfo: new Set<(info: unknown) => void>(),
}))
vi.mock("@/lib/transport", () => ({
  isRemoteDesktopMode: () => env.remote,
  getActiveRemoteConnectionId: () => env.connectionId,
  getTransport: () => ({
    call: env.call,
    onServerInfo: (cb: (info: unknown) => void) => {
      env.serverInfo.add(cb)
      return () => env.serverInfo.delete(cb)
    },
  }),
}))
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => env.version }))

// #3448：「管理服务器」里改了这个窗口的连接（`remote-connection://changed`）。
const changed = vi.hoisted(() => ({
  handlers: new Set<(change: { id: number; moved: boolean }) => void>(),
}))
vi.mock("@/lib/remote-workspace", () => ({
  listenRemoteConnectionChanged: async (
    handler: (change: { id: number; moved: boolean }) => void
  ) => {
    changed.handlers.add(handler)
    return () => changed.handlers.delete(handler)
  },
}))

function emitConnectionChanged(moved: boolean, id = 7) {
  act(() => {
    for (const handler of changed.handlers) handler({ id, moved })
  })
}

// #3161：提示不再走右下角 toast（会被内置浏览器的原生网页盖住）。
const toast = vi.hoisted(() => ({ warning: vi.fn(), dismiss: vi.fn() }))
vi.mock("sonner", () => ({ toast }))

// 横幅读的 useAppUpdate()：测试里直接改字段，组件下次渲染就读到新值。
// 每次渲染给一个新对象，和真的 context 值一样（字段变了引用就变）。
const update = vi.hoisted(() => ({
  checkNow: vi.fn(),
  startUpdate: vi.fn(),
  restart: vi.fn(),
  available: null as { version: string } | null,
  checkError: null as string | null,
  checking: false,
  isUpdating: false,
  isRestarting: false,
  state: { seq: 0, status: "idle" } as {
    seq: number
    status: string
    version?: string
    downloaded?: number
    total?: number | null
    error?: string
  },
}))
vi.mock("@/components/providers/update-provider", () => ({
  useAppUpdate: () => ({ ...update }),
}))

import {
  RemoteCompatBanner,
  RemoteCompatNotice,
  resetRemoteCompatForTests,
} from "./remote-compat-notice"

function renderNotice() {
  return render(
    <NextIntlClientProvider locale="en" messages={{}}>
      <RemoteCompatNotice />
      <RemoteCompatBanner />
    </NextIntlClientProvider>
  )
}

function emitServerInfo(info: unknown) {
  act(() => {
    for (const cb of env.serverInfo) cb(info)
  })
}

describe("RemoteCompatNotice + RemoteCompatBanner", () => {
  beforeEach(() => {
    env.remote = true
    env.version = "1.2.0"
    env.call.mockReset()
    env.call.mockImplementation(async () => env.health)
    toast.warning.mockReset()
    toast.dismiss.mockReset()
    update.checkNow.mockReset()
    update.checkNow.mockResolvedValue(undefined)
    update.startUpdate.mockReset()
    update.startUpdate.mockResolvedValue(undefined)
    update.restart.mockReset()
    update.available = null
    update.checkError = null
    update.checking = false
    update.isUpdating = false
    update.isRestarting = false
    update.state = { seq: 0, status: "idle" }
    env.serverInfo.clear()
    changed.handlers.clear()
    resetRemoteCompatForTests()
  })

  it("stays quiet when the app and the server match", async () => {
    env.health = { api_version: 2, min_desktop_version: "1.2.0" }
    renderNotice()
    await waitFor(() =>
      expect(env.call).toHaveBeenCalledWith("health", {}, { timeoutMs: 8000 })
    )
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByTestId("remote-compat-banner")).toBeNull()
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it("asks to update an app older than the server's minimum, in a pinned banner", async () => {
    env.health = { api_version: 2, min_desktop_version: "1.3.0" }
    renderNotice()
    const banner = await screen.findByTestId("remote-compat-banner")
    expect(banner.textContent).toMatch(/too old/)
    expect(banner.textContent).toContain("1.3.0")
    expect(banner.textContent).toContain("1.2.0")
    // 不再弹右下角 toast：那里会被浏览器面板盖住。
    expect(toast.warning).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Check for update" }))
    expect(update.checkNow).toHaveBeenCalledWith({ silent: false })
  })

  it("asks for a server upgrade when the server is from before the 0.43 base", async () => {
    env.health = { api_version: 1, min_desktop_version: "1.2.0" }
    renderNotice()
    const banner = await screen.findByTestId("remote-compat-banner")
    expect(banner.textContent).toMatch(/server is too old/i)
    // Updating the app would not help, so there is no update button.
    expect(
      screen.queryByRole("button", { name: "Check for update" })
    ).toBeNull()
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it("stays closed after the close button until a different verdict comes", async () => {
    env.health = { api_version: 2, min_desktop_version: "1.3.0" }
    renderNotice()
    await screen.findByTestId("remote-compat-banner")
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(screen.queryByTestId("remote-compat-banner")).toBeNull()

    // 重连带来同样的判断：不再出来。
    emitServerInfo({ apiVersion: 2, minDesktopVersion: "1.3.0", features: [] })
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByTestId("remote-compat-banner")).toBeNull()

    // 服务端又升级了，要求更高的版本：重新出来。
    emitServerInfo({ apiVersion: 2, minDesktopVersion: "1.4.0", features: [] })
    const banner = await screen.findByTestId("remote-compat-banner")
    expect(banner.textContent).toContain("1.4.0")
  })

  it("goes away when the verdict turns ok", async () => {
    env.health = { api_version: 2, min_desktop_version: "1.3.0" }
    renderNotice()
    await screen.findByTestId("remote-compat-banner")
    emitServerInfo({ apiVersion: 2, minDesktopVersion: "1.2.0", features: [] })
    await waitFor(() =>
      expect(screen.queryByTestId("remote-compat-banner")).toBeNull()
    )
  })

  it("does nothing outside a remote-desktop window", async () => {
    env.remote = false
    env.health = { min_desktop_version: "9.0.0" }
    renderNotice()
    await new Promise((r) => setTimeout(r, 20))
    expect(env.call).not.toHaveBeenCalled()
    expect(screen.queryByTestId("remote-compat-banner")).toBeNull()
  })

  it("says nothing when the server can't be reached", async () => {
    env.call.mockRejectedValue(new Error("offline"))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    renderNotice()
    await waitFor(() => expect(warn).toHaveBeenCalled())
    expect(screen.queryByTestId("remote-compat-banner")).toBeNull()
    warn.mockRestore()
  })

  it("judges again on the server_info a reconnect brings", async () => {
    env.health = { api_version: 2, min_desktop_version: "1.2.0" }
    const { unmount } = renderNotice()
    await waitFor(() => expect(env.call).toHaveBeenCalled())
    expect(screen.queryByTestId("remote-compat-banner")).toBeNull()

    // Cowork upgraded the server; the socket came back with a new minimum.
    emitServerInfo({ apiVersion: 2, minDesktopVersion: "1.3.0", features: [] })
    const banner = await screen.findByTestId("remote-compat-banner")
    expect(banner.textContent).toContain("1.3.0")

    unmount()
    expect(env.serverInfo.size).toBe(0)
  })

  it("drops the update button when the verdict flips to server too old", async () => {
    env.health = { api_version: 2, min_desktop_version: "1.3.0" }
    renderNotice()
    await screen.findByRole("button", { name: "Check for update" })

    // 服务端换成了更老的版本，重连带来新的 hello。
    emitServerInfo({ apiVersion: 1, minDesktopVersion: "1.2.0", features: [] })
    await waitFor(() =>
      expect(screen.getByTestId("remote-compat-banner").textContent).toMatch(
        /server is too old/i
      )
    )
    expect(
      screen.queryByRole("button", { name: "Check for update" })
    ).toBeNull()
  })

  // #3448：窗口开着时连接改到了另一台服务器。老服务器不会在 WS 上说
  // server_info，只能重新问一次 health。
  it("checks again when the connection is moved to another server", async () => {
    env.health = { api_version: 2, min_desktop_version: "1.2.0" }
    renderNotice()
    await waitFor(() => expect(env.call).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(changed.handlers.size).toBe(1))

    env.health = { api_version: 1, min_desktop_version: "1.2.0" }
    emitConnectionChanged(true)
    const banner = await screen.findByTestId("remote-compat-banner")
    expect(banner.textContent).toMatch(/server is too old/i)
    expect(env.call).toHaveBeenCalledTimes(2)
  })

  it("forgets a close made for the old server once the connection moves", async () => {
    env.health = { api_version: 2, min_desktop_version: "1.3.0" }
    renderNotice()
    await screen.findByTestId("remote-compat-banner")
    await waitFor(() => expect(changed.handlers.size).toBe(1))
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(screen.queryByTestId("remote-compat-banner")).toBeNull()

    // 新服务器要求同样的版本：那是另一台服务器，要重新提示。
    emitConnectionChanged(true)
    await screen.findByTestId("remote-compat-banner")
  })

  // 事件是全局 listen 收的，别的远端窗口的连接改址也会收到：不是这个窗口的
  // 连接，不能清掉这里关过的横幅。
  it("ignores a move of another window's connection", async () => {
    env.health = { api_version: 2, min_desktop_version: "1.3.0" }
    renderNotice()
    await screen.findByTestId("remote-compat-banner")
    await waitFor(() => expect(changed.handlers.size).toBe(1))
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(screen.queryByTestId("remote-compat-banner")).toBeNull()

    emitConnectionChanged(true, 8)
    await new Promise((r) => setTimeout(r, 20))
    expect(env.call).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId("remote-compat-banner")).toBeNull()
  })

  it("does not ask again when only the name changed", async () => {
    env.health = { api_version: 2, min_desktop_version: "1.2.0" }
    renderNotice()
    await waitFor(() => expect(env.call).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(changed.handlers.size).toBe(1))
    emitConnectionChanged(false)
    await new Promise((r) => setTimeout(r, 20))
    expect(env.call).toHaveBeenCalledTimes(1)
  })

  // #3444：「检查更新」以前只在后台查一下，查到新版也要看「自动更新」开没开、
  // 6 小时内下过没有，横幅里什么都不说，点了像没反应。
  describe("check for update button (#3444)", () => {
    async function showTooOld() {
      env.health = { api_version: 2, min_desktop_version: "1.3.0" }
      return renderNotice()
    }

    it("installs the newer release it finds, keeping the banner up", async () => {
      update.checkNow.mockImplementation(async () => {
        update.available = { version: "1.6.0" }
      })
      await showTooOld()
      fireEvent.click(
        await screen.findByRole("button", { name: "Check for update" })
      )
      expect(update.checkNow).toHaveBeenCalledWith({ silent: false })
      await waitFor(() => expect(update.startUpdate).toHaveBeenCalledTimes(1))
      expect(screen.getByTestId("remote-compat-banner")).toBeTruthy()
    })

    it("says so when there is no newer release", async () => {
      await showTooOld()
      fireEvent.click(
        await screen.findByRole("button", { name: "Check for update" })
      )
      const banner = screen.getByTestId("remote-compat-banner")
      await waitFor(() =>
        expect(banner.textContent).toMatch(/no newer version/i)
      )
      expect(update.startUpdate).not.toHaveBeenCalled()
    })

    it("says the check failed when it did", async () => {
      update.checkNow.mockImplementation(async () => {
        update.checkError = "offline"
      })
      await showTooOld()
      fireEvent.click(
        await screen.findByRole("button", { name: "Check for update" })
      )
      const banner = screen.getByTestId("remote-compat-banner")
      await waitFor(() => expect(banner.textContent).toMatch(/couldn't check/i))
      expect(update.startUpdate).not.toHaveBeenCalled()
    })

    it("shows the download in the banner", async () => {
      // 后端在下载阶段不填 state.version（只有下完才填），版本号取 available。
      update.available = { version: "1.6.0" }
      update.isUpdating = true
      update.state = {
        seq: 3,
        status: "downloading",
        downloaded: 50,
        total: 200,
      }
      await showTooOld()
      const banner = await screen.findByTestId("remote-compat-banner")
      expect(banner.textContent).toMatch(/Downloading 1\.6\.0.*25%/)
      expect(
        screen.queryByRole("button", { name: "Check for update" })
      ).toBeNull()
    })

    it("leaves out the version when it isn't known yet", async () => {
      update.isUpdating = true
      update.state = { seq: 3, status: "downloading" }
      await showTooOld()
      const status = await screen.findByTestId("compat-update-status")
      expect(status.textContent).toBe("Downloading the update…")
    })

    it("does not download a release found later without a click", async () => {
      const view = await showTooOld()
      fireEvent.click(
        await screen.findByRole("button", { name: "Check for update" })
      )
      const banner = screen.getByTestId("remote-compat-banner")
      await waitFor(() =>
        expect(banner.textContent).toMatch(/no newer version/i)
      )
      // 之后后台定时检查查到了新版：不是这次点击查到的，不该自己下载。
      update.available = { version: "1.6.0" }
      view.rerender(
        <NextIntlClientProvider locale="en" messages={{}}>
          <RemoteCompatNotice />
          <RemoteCompatBanner />
        </NextIntlClientProvider>
      )
      await new Promise((r) => setTimeout(r, 20))
      expect(update.startUpdate).not.toHaveBeenCalled()
    })

    it("says the update is restarting and offers no button meanwhile", async () => {
      update.isRestarting = true
      update.state = { seq: 5, status: "restarting", version: "1.6.0" }
      await showTooOld()
      const status = await screen.findByTestId("compat-update-status")
      expect(status.textContent).toMatch(/restarting/i)
      expect(
        screen.queryByRole("button", { name: "Check for update" })
      ).toBeNull()
      expect(
        screen.queryByRole("button", { name: "Restart to update" })
      ).toBeNull()
    })

    it("says the update failed when the download or install did", async () => {
      update.available = { version: "1.6.0" }
      update.state = { seq: 6, status: "error", error: "network" }
      await showTooOld()
      const status = await screen.findByTestId("compat-update-status")
      expect(status.textContent).toMatch(/couldn't install/i)
      // 还能再点一次重试。
      expect(
        screen.getByRole("button", { name: "Check for update" })
      ).toBeTruthy()
    })

    it("offers the restart once the update is downloaded", async () => {
      update.state = { seq: 4, status: "ready_to_restart", version: "1.6.0" }
      await showTooOld()
      fireEvent.click(
        await screen.findByRole("button", { name: "Restart to update" })
      )
      expect(update.restart).toHaveBeenCalledTimes(1)
    })
  })
})
