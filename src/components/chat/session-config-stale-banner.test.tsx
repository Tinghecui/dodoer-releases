import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"

const mockConnection = vi.hoisted(() => ({
  value: {
    configStale: true,
    configStaleKind: "agent_config" as string | null,
    configStaleDismissed: false,
    isViewer: false,
    isDelegationChild: false,
    status: "connected" as string | null,
    backgroundOutstanding: 0,
    asyncTasks: [] as unknown[],
    remoteControl: null as unknown,
    delegatedChildren: [] as string[],
    goalActive: false,
    reapplyConfig: vi.fn(async () => true),
    dismissConfigStale: vi.fn(),
  },
}))

vi.mock("@/hooks/use-connection", () => ({
  useConnection: () => mockConnection.value,
}))

// #2130 给忙时判断加了「目标在跑」（goalActive）。这里照那条规则补上，测的是
// 横幅把连接上的整份状态交给忙时判断、没有自己挑字段漏掉这一种。
vi.mock("@/lib/connection-teardown", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/connection-teardown")>()
  return {
    ...real,
    isConnectionBusy: (conn: Parameters<typeof real.isConnectionBusy>[0]) =>
      real.isConnectionBusy(conn) ||
      (conn as { goalActive?: boolean }).goalActive === true,
  }
})

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

import { SessionConfigStaleBanner } from "./session-config-stale-banner"

const copy = enMessages.Folder.chat.configStale
const connCopy = enMessages.Folder.statusBar.connection

function renderBanner() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <SessionConfigStaleBanner contextKey="tab-1" />
    </NextIntlClientProvider>
  )
}

describe("SessionConfigStaleBanner", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockConnection.value = {
      configStale: true,
      configStaleKind: "agent_config",
      configStaleDismissed: false,
      isViewer: false,
      isDelegationChild: false,
      status: "connected",
      backgroundOutstanding: 0,
      asyncTasks: [],
      remoteControl: null,
      delegatedChildren: [],
      goalActive: false,
      reapplyConfig: vi.fn(async () => true),
      dismissConfigStale: vi.fn(),
    }
  })

  it("restarts to apply from the window that spawned the agent", async () => {
    renderBanner()

    await userEvent.click(screen.getByRole("button", { name: copy.reconnect }))

    await waitFor(() =>
      expect(mockConnection.value.reapplyConfig).toHaveBeenCalledTimes(1)
    )
  })

  // #2101：刷新后、另一个标签页、手机上接入别的窗口起的进程的窗口，也是本人，
  // 一样看得到横幅、点了一样重启应用配置。
  it("shows and restarts in a window that attached to another window's process", async () => {
    mockConnection.value = { ...mockConnection.value, isViewer: true }
    renderBanner()

    expect(screen.getByText(copy.agentConfigTitle)).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: copy.reconnect }))

    await waitFor(() =>
      expect(mockConnection.value.reapplyConfig).toHaveBeenCalledTimes(1)
    )
  })

  // #2101 完成标准 4：有后台任务、开着远程控制、有委托在跑时，横幅的重启也会把
  // 这些工作打断，先问一句，确认了才重启。
  it.each([
    ["background work", { backgroundOutstanding: 1 }],
    ["Remote Control", { remoteControl: { url: "rc-link" } }],
    ["a running delegation", { delegatedChildren: ["child-conn"] }],
    ["a running goal", { goalActive: true }],
  ])(
    "asks before restarting an agent with %s, and restarts once confirmed",
    async (_label, busy) => {
      mockConnection.value = { ...mockConnection.value, ...busy }
      renderBanner()

      await userEvent.click(
        screen.getByRole("button", { name: copy.reconnect })
      )
      expect(mockConnection.value.reapplyConfig).not.toHaveBeenCalled()
      expect(screen.getByText(connCopy.reconnectInterrupts)).toBeInTheDocument()

      await userEvent.click(
        screen.getByRole("button", { name: connCopy.reconnectConfirm })
      )
      await waitFor(() =>
        expect(mockConnection.value.reapplyConfig).toHaveBeenCalledTimes(1)
      )
    }
  )

  it("restarts nothing when the confirmation is cancelled", async () => {
    mockConnection.value = { ...mockConnection.value, backgroundOutstanding: 2 }
    renderBanner()

    await userEvent.click(screen.getByRole("button", { name: copy.reconnect }))
    await userEvent.click(
      screen.getByRole("button", { name: connCopy.reconnectCancel })
    )

    expect(mockConnection.value.reapplyConfig).not.toHaveBeenCalled()
    expect(
      screen.queryByText(connCopy.reconnectInterrupts)
    ).not.toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: copy.reconnect })
    ).toBeInTheDocument()
  })

  it("restarts at once when nothing would be interrupted", async () => {
    renderBanner()

    await userEvent.click(screen.getByRole("button", { name: copy.reconnect }))

    expect(
      screen.queryByText(connCopy.reconnectInterrupts)
    ).not.toBeInTheDocument()
    await waitFor(() =>
      expect(mockConnection.value.reapplyConfig).toHaveBeenCalledTimes(1)
    )
  })

  // Delegation children are the broker's: restarting one would kill a child the
  // user never spawned.
  it("stays hidden for a delegation child", () => {
    mockConnection.value = { ...mockConnection.value, isDelegationChild: true }
    renderBanner()

    expect(screen.queryByText(copy.agentConfigTitle)).not.toBeInTheDocument()
  })
})
