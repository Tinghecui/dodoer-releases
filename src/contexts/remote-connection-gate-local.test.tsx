import { act, cleanup, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enMessages from "@/i18n/messages/en.json"

// #2446：本机窗口（daemon 是子进程）也要挂断线提示条，读本机 transport 的连接状态
const mocks = vi.hoisted(() => ({
  childDaemon: true,
  status: vi.fn(),
  transport: { id: "local-daemon-transport" },
}))

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(""),
}))
vi.mock("@/lib/transport", () => ({
  updateRemoteDesktopTransportTarget: vi.fn(),
  configureRemoteDesktopTransport: vi.fn(),
  clearRemoteDesktopTransport: vi.fn(),
  getTransport: () => mocks.transport,
  isDesktop: () => true,
}))
vi.mock("@/lib/transport/local-daemon", () => ({
  isLocalChildDaemon: () => mocks.childDaemon,
}))
vi.mock("@/lib/remote-workspace", () => ({
  listenRemoteConnectionChanged: async () => () => {},
  getRemoteWorkspaceConnection: vi.fn(),
  listenRemoteConnectionTokenUpdated: async () => () => {},
}))
vi.mock("@/stores/backend-scoped-store-reset", () => ({
  resetBackendScopedStores: vi.fn(),
}))
vi.mock("@/components/connection/remote-connection-status", () => ({
  RemoteConnectionStatus: (props: unknown) => {
    mocks.status(props)
    return <div>Connection status</div>
  },
}))

import { RemoteConnectionGate } from "./remote-connection-context"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.childDaemon = true
})
afterEach(() => cleanup())

async function renderGate() {
  await act(async () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <RemoteConnectionGate>
          <div>Local workspace</div>
        </RemoteConnectionGate>
      </NextIntlClientProvider>
    )
  })
}

describe("RemoteConnectionGate in a local window", () => {
  it("shows the connection status for the app's child daemon", async () => {
    await renderGate()
    expect(screen.getByText("Local workspace")).toBeInTheDocument()
    expect(screen.getByText("Connection status")).toBeInTheDocument()
    const props = mocks.status.mock.calls[mocks.status.mock.calls.length - 1][0]
    expect(props.transport).toBe(mocks.transport)
    expect(props.variant).toBe("local")
  })

  it("shows nothing when the daemon is inside the app or absent", async () => {
    mocks.childDaemon = false
    await renderGate()
    expect(screen.getByText("Local workspace")).toBeInTheDocument()
    expect(screen.queryByText("Connection status")).not.toBeInTheDocument()
  })
})
