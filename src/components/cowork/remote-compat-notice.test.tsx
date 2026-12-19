import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

const env = vi.hoisted(() => ({
  remote: true,
  health: {} as unknown,
  version: "1.2.0",
  call: vi.fn(),
  // The transport's WS `server_info` listeners (`server-info.ts`).
  serverInfo: new Set<(info: unknown) => void>(),
}))
vi.mock("@/lib/transport", () => ({
  isRemoteDesktopMode: () => env.remote,
  getTransport: () => ({
    call: env.call,
    onServerInfo: (cb: (info: unknown) => void) => {
      env.serverInfo.add(cb)
      return () => env.serverInfo.delete(cb)
    },
  }),
}))
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => env.version }))

// #3161：提示不再走右下角 toast（会被内置浏览器的原生网页盖住）。
const toast = vi.hoisted(() => ({ warning: vi.fn(), dismiss: vi.fn() }))
vi.mock("sonner", () => ({ toast }))

const update = vi.hoisted(() => ({ checkNow: vi.fn() }))
vi.mock("@/components/providers/update-provider", () => ({
  useAppUpdate: () => update,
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
    env.serverInfo.clear()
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
})
