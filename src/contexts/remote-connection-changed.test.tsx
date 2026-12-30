import { act, cleanup, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enMessages from "@/i18n/messages/en.json"
import type { RemoteTransportConfig } from "@/lib/transport/types"
import type { RemoteConnectionChange } from "@/lib/remote-workspace"

// #3448：远端窗口开着时，连接在「管理服务器」里改了名字、地址。
const mocks = vi.hoisted(() => ({
  configure: vi.fn<(config: RemoteTransportConfig) => void>(),
  clear: vi.fn(),
  retarget: vi.fn<(target: { name: string; baseUrl: string }) => void>(),
  readConnection: vi.fn(),
  changed: [] as Array<(change: RemoteConnectionChange) => void>,
  transport: { id: "remote-transport" },
}))

vi.mock("next/navigation", () => ({
  useSearchParams: () =>
    new URLSearchParams("remoteConnectionId=17&remoteWindowId=window-instance"),
}))
vi.mock("@/lib/transport", () => ({
  configureRemoteDesktopTransport: mocks.configure,
  clearRemoteDesktopTransport: mocks.clear,
  updateRemoteDesktopTransportTarget: mocks.retarget,
  getTransport: () => mocks.transport,
  isDesktop: () => true,
}))
vi.mock("@/lib/remote-workspace", () => ({
  getRemoteWorkspaceConnection: mocks.readConnection,
  listenRemoteConnectionTokenUpdated: async () => () => {},
  listenRemoteConnectionChanged: async (
    handler: (change: RemoteConnectionChange) => void
  ) => {
    mocks.changed.push(handler)
    return () => {
      mocks.changed = mocks.changed.filter((h) => h !== handler)
    }
  },
}))
vi.mock("@/stores/backend-scoped-store-reset", () => ({
  resetBackendScopedStores: vi.fn(),
}))
vi.mock("@/components/connection/remote-connection-status", () => ({
  RemoteConnectionStatus: () => <div>Remote status</div>,
}))

import {
  RemoteConnectionGate,
  useRemoteConnection,
} from "./remote-connection-context"

const before = {
  id: 17,
  name: "Box A",
  base_url: "http://old.test:3210",
  token: "test-token",
}
const after = {
  id: 17,
  name: "Box B",
  base_url: "http://new.test:3210",
  token: "test-token",
}

function ConnectionName() {
  const name = useRemoteConnection()?.connection?.name ?? ""
  return <div data-testid="connection-name">{name}</div>
}

async function renderGate() {
  await act(async () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <RemoteConnectionGate>
          <ConnectionName />
        </RemoteConnectionGate>
      </NextIntlClientProvider>
    )
  })
}

async function announce(change: RemoteConnectionChange) {
  await act(async () => {
    for (const handler of mocks.changed) handler(change)
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.changed = []
  mocks.readConnection.mockReset()
  mocks.readConnection.mockResolvedValueOnce(before).mockResolvedValue(after)
})

afterEach(() => {
  cleanup()
})

describe("RemoteConnectionGate after the connection is edited", () => {
  it("shows the new name and points the transport at the new address, keeping the workspace", async () => {
    await renderGate()
    expect(screen.getByTestId("connection-name")).toHaveTextContent("Box A")

    await announce({ id: 17, moved: true })

    expect(mocks.readConnection).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId("connection-name")).toHaveTextContent("Box B")
    expect(mocks.retarget).toHaveBeenCalledWith({
      name: "Box B",
      baseUrl: "http://new.test:3210",
    })
    // 不拆掉 transport：标签、草稿、订阅都还在，事件连接由代理换到新地址
    expect(mocks.configure).toHaveBeenCalledTimes(1)
    expect(mocks.clear).toHaveBeenCalledTimes(1)
  })

  it("takes a rename alone too", async () => {
    mocks.readConnection.mockReset()
    mocks.readConnection
      .mockResolvedValueOnce(before)
      .mockResolvedValue({ ...before, name: "Box B" })
    await renderGate()

    await announce({ id: 17, moved: false })

    expect(screen.getByTestId("connection-name")).toHaveTextContent("Box B")
    expect(mocks.configure).toHaveBeenCalledTimes(1)
  })

  it("ignores another connection's edit", async () => {
    await renderGate()

    await announce({ id: 99, moved: true })

    expect(mocks.readConnection).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("connection-name")).toHaveTextContent("Box A")
    expect(mocks.retarget).not.toHaveBeenCalled()
  })

  it("reloads a window stuck on an expired token", async () => {
    await renderGate()
    act(() => mocks.configure.mock.calls[0][0].onUnauthorized?.())
    expect(screen.queryByTestId("connection-name")).not.toBeInTheDocument()

    await announce({ id: 17, moved: true })

    expect(mocks.configure).toHaveBeenCalledTimes(2)
    expect(mocks.configure.mock.calls[1][0].baseUrl).toBe(
      "http://new.test:3210"
    )
    expect(screen.getByTestId("connection-name")).toHaveTextContent("Box B")
  })
})
