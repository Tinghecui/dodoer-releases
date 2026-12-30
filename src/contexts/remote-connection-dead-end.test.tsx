import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { RemoteTransportConfig } from "@/lib/transport"
import type { RemoteWorkspaceConnection } from "@/lib/types"

// The gate's two dead ends — a connection that could not be loaded, and one
// whose credentials expired — render instead of the whole workspace, Quick
// actions included. These tests pin the way back to the local workspace that
// those screens carry themselves.
const mocks = vi.hoisted(() => ({
  desktop: true,
  configureRemoteDesktopTransport: vi.fn(),
  getRemoteWorkspaceConnection: vi.fn(),
  openLocalWorkspace: vi.fn(() => Promise.resolve()),
  openUrl: vi.fn(() => Promise.resolve()),
  // 门户「在桌面 app 里打开」换好令牌后发的事件：测试里自己发
  tokenUpdated: null as ((connectionId: number) => void) | null,
  // 服务器的 cowork_info：undefined = 还没读到
  coworkInfo: undefined as { portal: boolean } | null | undefined,
}))

vi.mock("next/navigation", () => {
  const params = new URLSearchParams(
    "remoteConnectionId=12&remoteWindowId=rw-test"
  )
  return { useSearchParams: () => params }
})

vi.mock("@/lib/transport", () => ({
  updateRemoteDesktopTransportTarget: vi.fn(),
  clearRemoteDesktopTransport: vi.fn(),
  configureRemoteDesktopTransport: mocks.configureRemoteDesktopTransport,
  getTransport: vi.fn(),
}))

vi.mock("@/lib/platform", () => ({
  isDesktop: () => mocks.desktop,
  openUrl: mocks.openUrl,
}))

vi.mock("@/lib/cowork/info", () => ({
  getCachedCoworkInfo: () => mocks.coworkInfo ?? null,
  isCoworkInfoLoaded: () => mocks.coworkInfo !== undefined,
}))

// The gate shows the connection pill while it lets the workspace through.
vi.mock("@/components/connection/remote-connection-status", () => ({
  RemoteConnectionStatus: () => null,
}))

vi.mock("@/lib/remote-workspace", () => ({
  listenRemoteConnectionChanged: async () => () => {},
  getRemoteWorkspaceConnection: mocks.getRemoteWorkspaceConnection,
  openLocalWorkspace: mocks.openLocalWorkspace,
  listenRemoteConnectionTokenUpdated: async (
    cb: (connectionId: number) => void
  ) => {
    mocks.tokenUpdated = cb
    return () => {
      if (mocks.tokenUpdated === cb) mocks.tokenUpdated = null
    }
  },
}))

vi.mock("@/stores/backend-scoped-store-reset", () => ({
  resetBackendScopedStores: vi.fn(),
  registerBackendScopedStoreReset: vi.fn(),
  __clearRegisteredBackendScopedStoreResets: vi.fn(),
}))

import { RemoteConnectionGate } from "./remote-connection-context"
import enMessages from "@/i18n/messages/en.json"

const CONNECTION: RemoteWorkspaceConnection = {
  id: 12,
  name: "lab-box",
  base_url: "https://lab.example",
  token: "t",
  headers: [],
  sort_order: 0,
  created_at: "",
  updated_at: "",
}

const OPEN_LOCAL = { name: "Open local workspace" }
const RELOGIN = { name: "Sign in again" }
const EXPIRED_HINT = /This device's sign-in to "lab-box" is no longer valid/

function mountGate() {
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <RemoteConnectionGate>
        <div>WORKSPACE</div>
      </RemoteConnectionGate>
    </NextIntlClientProvider>
  )
}

/** Let the connection load, then have the transport report a 401. */
async function mountExpired(
  notice: RegExp = /Remote connection "lab-box" is expired/
) {
  mocks.getRemoteWorkspaceConnection.mockResolvedValue(CONNECTION)
  mountGate()
  expect(await screen.findByText("WORKSPACE")).toBeVisible()
  const [config] = mocks.configureRemoteDesktopTransport.mock.calls[0] as [
    RemoteTransportConfig,
  ]
  act(() => config.onUnauthorized?.())
  expect(await screen.findByText(notice)).toBeVisible()
}

beforeEach(() => {
  mocks.desktop = true
  // 原有用例：服务器已经答过、不是 Cowork 服务器，文案和按钮照旧
  mocks.coworkInfo = null
  mocks.tokenUpdated = null
  vi.clearAllMocks()
})

describe("RemoteConnectionGate dead ends", () => {
  it("offers the local workspace once the credentials expired", async () => {
    await mountExpired()
    expect(screen.queryByText("WORKSPACE")).toBeNull()
    // Offered, not done: nothing happens until the button is pressed.
    expect(mocks.openLocalWorkspace).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole("button", OPEN_LOCAL))
    expect(mocks.openLocalWorkspace).toHaveBeenCalledOnce()
  })

  it("offers it when the connection could not be loaded", async () => {
    mocks.getRemoteWorkspaceConnection.mockRejectedValue(new Error("gone"))
    mountGate()
    expect(
      await screen.findByText("Failed to load remote connection: gone")
    ).toBeVisible()
    expect(mocks.openLocalWorkspace).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole("button", OPEN_LOCAL))
    expect(mocks.openLocalWorkspace).toHaveBeenCalledOnce()
  })

  it("says why when the local workspace cannot be brought up", async () => {
    mocks.openLocalWorkspace.mockRejectedValueOnce(new Error("ipc down"))
    await mountExpired()

    await userEvent.click(screen.getByRole("button", OPEN_LOCAL))
    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("Failed to open local workspace")
    expect(alert).toHaveTextContent("ipc down")

    // A retry that works takes the old failure away.
    await userEvent.click(screen.getByRole("button", OPEN_LOCAL))
    expect(mocks.openLocalWorkspace).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => expect(screen.queryByRole("alert")).toBeNull())
  })

  it("has no local workspace to offer off the desktop", async () => {
    mocks.desktop = false
    mocks.getRemoteWorkspaceConnection.mockRejectedValue(new Error("gone"))
    mountGate()
    expect(
      await screen.findByText("Failed to load remote connection: gone")
    ).toBeVisible()
    expect(screen.queryByRole("button", OPEN_LOCAL)).toBeNull()
  })
})

// #2462：令牌失效、令牌读不到的两页，一次点击回门户重新登录，回来窗口自己恢复。
describe("RemoteConnectionGate sign in again", () => {
  it("offers sign in again on the expired page and opens the account page", async () => {
    mocks.coworkInfo = { portal: true }
    await mountExpired(EXPIRED_HINT)
    // 不再让人「更新 Token」
    expect(screen.queryByText(/Update its token/)).toBeNull()
    expect(screen.getByRole("button", OPEN_LOCAL)).toBeVisible()
    expect(mocks.openUrl).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole("button", RELOGIN))
    expect(mocks.openUrl).toHaveBeenCalledExactlyOnceWith(
      "https://lab.example/_cowork/account"
    )
  })

  it("drops a trailing slash of the base URL", async () => {
    mocks.coworkInfo = { portal: true }
    mocks.getRemoteWorkspaceConnection.mockResolvedValue({
      ...CONNECTION,
      base_url: "https://lab.example/",
    })
    mountGate()
    expect(await screen.findByText("WORKSPACE")).toBeVisible()
    const [config] = mocks.configureRemoteDesktopTransport.mock.calls[0] as [
      RemoteTransportConfig,
    ]
    act(() => config.onUnauthorized?.())
    await userEvent.click(await screen.findByRole("button", RELOGIN))
    expect(mocks.openUrl).toHaveBeenCalledExactlyOnceWith(
      "https://lab.example/_cowork/account"
    )
  })

  it("offers it when the token could not be read, before the server ever answered", async () => {
    // 钥匙串读不到时根本连不上服务器，cowork_info 一直是「不知道」
    mocks.coworkInfo = undefined
    mocks.getRemoteWorkspaceConnection.mockResolvedValue({
      ...CONNECTION,
      token: "",
      token_unreadable: true,
    })
    mountGate()
    expect(
      await screen.findByText(
        /Couldn't read this device's sign-in to "lab-box" from the system keychain/
      )
    ).toBeVisible()
    expect(screen.getByRole("button", OPEN_LOCAL)).toBeVisible()

    await userEvent.click(screen.getByRole("button", RELOGIN))
    expect(mocks.openUrl).toHaveBeenCalledExactlyOnceWith(
      "https://lab.example/_cowork/account"
    )
  })

  it("says why when the browser could not be opened", async () => {
    mocks.coworkInfo = { portal: true }
    mocks.openUrl.mockRejectedValueOnce(new Error("opener down"))
    await mountExpired(EXPIRED_HINT)

    await userEvent.click(screen.getByRole("button", RELOGIN))
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't open the browser: opener down"
    )
  })

  it("does not offer it when the connection could not be loaded", async () => {
    mocks.coworkInfo = { portal: true }
    mocks.getRemoteWorkspaceConnection.mockRejectedValue(new Error("gone"))
    mountGate()
    expect(
      await screen.findByText("Failed to load remote connection: gone")
    ).toBeVisible()
    expect(screen.queryByRole("button", RELOGIN)).toBeNull()
  })

  it("keeps the old notice for a server known to have no portal", async () => {
    mocks.coworkInfo = { portal: false }
    await mountExpired()
    expect(screen.queryByRole("button", RELOGIN)).toBeNull()
  })

  it("comes back to the workspace once the portal hands over a new token", async () => {
    mocks.coworkInfo = { portal: true }
    await mountExpired(EXPIRED_HINT)
    expect(screen.queryByText("WORKSPACE")).toBeNull()
    expect(mocks.getRemoteWorkspaceConnection).toHaveBeenCalledTimes(1)

    // 别的连接换了令牌：这个窗口不动
    act(() => mocks.tokenUpdated?.(99))
    expect(mocks.getRemoteWorkspaceConnection).toHaveBeenCalledTimes(1)

    mocks.getRemoteWorkspaceConnection.mockResolvedValue({
      ...CONNECTION,
      token: "fresh",
    })
    act(() => mocks.tokenUpdated?.(12))
    expect(await screen.findByText("WORKSPACE")).toBeVisible()
    expect(screen.queryByText(EXPIRED_HINT)).toBeNull()
    expect(mocks.getRemoteWorkspaceConnection).toHaveBeenCalledTimes(2)
    const calls = mocks.configureRemoteDesktopTransport.mock.calls
    const [config] = calls[calls.length - 1] as [RemoteTransportConfig]
    expect(config.token).toBe("fresh")
  })
})
