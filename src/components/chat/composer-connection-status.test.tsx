import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type {
  ConnectErrorInfo,
  ConnectionState,
} from "@/contexts/acp-connections-context"

const fake = vi.hoisted(() => {
  const state = {
    // The store entry for the tab under test. `undefined` is the real shape of
    // a disconnected composer — teardown REMOVES the entry, it doesn't park a
    // "disconnected" one.
    conn: undefined as ConnectionState | undefined,
    /** Why the last connect failed (the store's side table). */
    connectError: undefined as ConnectErrorInfo | undefined,
    reconnectInfo: null as {
      agentType: string
      workingDir: string | null
      sessionId: string | null
    } | null,
    reconnect: vi.fn(async () => true),
    /** contextKeys the component asked to reconnect, in order. */
    reconnectedKeys: [] as string[],
  }
  return {
    state,
    // Stable across renders — the component's useCallback deps include it, and
    // `getConnection` must return a stable reference for useSyncExternalStore.
    store: {
      getConnection: () => state.conn,
      getConnectPending: () => undefined,
      getConnectError: () => state.connectError,
      getActiveKey: () => null,
      subscribeKey: () => () => {},
      subscribeActiveKey: () => () => {},
    },
    actions: {
      reconnect: (key: string) => {
        state.reconnectedKeys.push(key)
        return state.reconnect()
      },
      getReconnectInfo: () => state.reconnectInfo,
    },
  }
})

vi.mock("@/contexts/acp-connections-context", () => ({
  useConnectionStore: () => fake.store,
  useAcpActions: () => fake.actions,
}))

// 只读这个标签的 conversationId：用来找侧栏「?」的那条服务器记录。
vi.mock("@/contexts/tab-context", () => ({
  useTabStore: (sel: (s: unknown) => unknown) =>
    sel({
      tabs: [{ id: "tab-1", kind: "conversation", conversationId: 42 }],
    }),
}))

// #2161：网页和服务器之间断了没有。
const net = vi.hoisted(() => ({ offline: false }))
vi.mock("@/hooks/use-web-offline", () => ({
  useWebOffline: () => net.offline,
}))

import { useBackgroundPendingStore } from "@/stores/background-pending-store"
import { ComposerConnectionStatus } from "./composer-connection-status"

const copy = enMessages.Folder.statusBar.connection

/** A live, idle owner connection — only the fields this component reads. */
function connected(over: Partial<ConnectionState> = {}): ConnectionState {
  return {
    agentType: "claude_code",
    workingDir: "/Users/dev/repo",
    sessionId: "sess-abc-123",
    status: "connected",
    error: null,
    isViewer: false,
    backgroundOutstanding: 0,
    backgroundTasks: [],
    asyncTasks: [],
    remoteControl: null,
    delegatedChildren: [],
    ...over,
  } as unknown as ConnectionState
}

function renderStatus(tabId: string | null = "tab-1") {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ComposerConnectionStatus tabId={tabId} />
    </NextIntlClientProvider>
  )
}

async function openPopover() {
  await userEvent.click(
    screen.getByRole("button", {
      name: new RegExp(copy.title, "i"),
    })
  )
}

/**
 * The agent label, NOT the `<title>` lucide/AgentIcon puts inside its SVG —
 * both carry the same text, so an undisambiguated query matches twice.
 */
function findAgentLabel(label: string) {
  return screen.findByText(label, { selector: "span" })
}

describe("ComposerConnectionStatus", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fake.state.conn = connected()
    fake.state.connectError = undefined
    fake.state.reconnectInfo = {
      agentType: "claude_code",
      workingDir: "/Users/dev/repo",
      sessionId: "sess-abc-123",
    }
    fake.state.reconnect = vi.fn(async () => true)
    fake.state.reconnectedKeys = []
    net.offline = false
    useBackgroundPendingStore.setState({
      bySession: new Map(),
      byConversation: new Map(),
    })
  })

  it("keeps the status readable on the trigger before anything is clicked", () => {
    renderStatus()

    expect(
      screen.getByRole("button", {
        name: `${copy.title}: ${copy.connected}`,
      })
    ).toBeInTheDocument()
    // The panel is a popover — nothing is rendered until the trigger is used.
    expect(screen.queryByText(copy.workingDir)).not.toBeInTheDocument()
  })

  it("names the agent and its live details once opened", async () => {
    renderStatus()
    await openPopover()

    expect(await findAgentLabel("Claude Code")).toBeInTheDocument()
    expect(screen.getByText("/Users/dev/repo")).toBeInTheDocument()
    expect(screen.getByText("sess-abc-123")).toBeInTheDocument()
    expect(screen.getByText(copy.connected)).toBeInTheDocument()
  })

  it("tells a responding session apart from a resting one inside the popover", async () => {
    fake.state.conn = connected({ status: "prompting" })
    renderStatus()

    await openPopover()
    expect(await screen.findByText(copy.prompting)).toBeInTheDocument()
  })

  // #1394：回复进行中，悬停说明和读屏文字写「响应中」，图标还是常态的心形；
  // 回复结束后变回「已连接」。
  it("悬停说明和读屏文字在回复中写响应中，图标不变，结束后变回已连接", () => {
    fake.state.conn = connected({ status: "prompting" })
    const view = renderStatus()

    const trigger = screen.getByRole("button", {
      name: `${copy.title}: ${copy.prompting}`,
    })
    expect(trigger).toHaveAttribute("title", `Claude Code - ${copy.prompting}`)
    expect(trigger.querySelector(".lucide-heart-handshake")).not.toBeNull()

    fake.state.conn = connected({ status: "connected" })
    view.rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ComposerConnectionStatus tabId="tab-1" />
      </NextIntlClientProvider>
    )
    const after = screen.getByRole("button", {
      name: `${copy.title}: ${copy.connected}`,
    })
    expect(after).toHaveAttribute("title", `Claude Code - ${copy.connected}`)
    expect(after.querySelector(".lucide-heart-handshake")).not.toBeNull()
  })

  it("reconnects the live connection when the button is clicked", async () => {
    renderStatus()
    await openPopover()

    await userEvent.click(
      await screen.findByRole("button", { name: copy.reconnect })
    )

    expect(fake.state.reconnectedKeys).toEqual(["tab-1"])
  })

  it("still offers reconnect when no connection entry exists at all", async () => {
    fake.state.conn = undefined
    renderStatus()

    expect(
      screen.getByRole("button", {
        name: `${copy.title}: ${copy.disconnected}`,
      })
    ).toBeInTheDocument()

    await openPopover()
    // The remembered connect params still name the agent and its cwd, so a
    // disconnected composer isn't a blank panel.
    expect(await findAgentLabel("Claude Code")).toBeInTheDocument()
    expect(screen.getByText("/Users/dev/repo")).toBeInTheDocument()

    const button = await screen.findByRole("button", { name: copy.reconnect })
    expect(button).toBeEnabled()
    await userEvent.click(button)
    expect(fake.state.reconnectedKeys).toEqual(["tab-1"])
  })

  it("reconnects from a failed connection, surfacing the error", async () => {
    fake.state.conn = connected({
      status: "error",
      error: "spawn claude ENOENT",
    })
    renderStatus()
    await openPopover()

    expect(await screen.findByText("spawn claude ENOENT")).toBeInTheDocument()
    await userEvent.click(
      await screen.findByRole("button", { name: copy.reconnect })
    )
    expect(fake.state.reconnectedKeys).toEqual(["tab-1"])
  })

  it("reads a failed connect as an error, not as 'disconnected'", async () => {
    // A connect that failed leaves no store entry — the same shape as never
    // having connected. The side table is what tells the two apart.
    fake.state.conn = undefined
    fake.state.connectError = {
      agentType: "codex",
      title: "Codex connection failed",
      detail: "spawn codex-acp ENOENT",
      opensAgentSettings: false,
    }
    renderStatus()

    const trigger = screen.getByRole("button", {
      name: `${copy.title}: ${copy.error}`,
    })
    expect(trigger).toHaveAttribute(
      "title",
      "Codex - Codex connection failed · spawn codex-acp ENOENT"
    )

    await openPopover()
    expect(
      await screen.findByText(
        "Codex connection failed · spawn codex-acp ENOENT"
      )
    ).toBeInTheDocument()
    // Reconnect stays the way out of it.
    await userEvent.click(
      await screen.findByRole("button", { name: copy.reconnect })
    )
    expect(fake.state.reconnectedKeys).toEqual(["tab-1"])
  })

  it("lets a live entry's own state win over a stale connect failure", () => {
    fake.state.connectError = {
      agentType: "codex",
      title: "Codex connection failed",
      detail: null,
      opensAgentSettings: false,
    }
    renderStatus()
    expect(
      screen.getByRole("button", {
        name: `${copy.title}: ${copy.connected}`,
      })
    ).toBeInTheDocument()
  })

  it("disables the button when there is no reconnect target", async () => {
    fake.state.conn = undefined
    fake.state.reconnectInfo = null
    renderStatus()
    await openPopover()

    expect(
      await screen.findByText(copy.reconnectUnavailable)
    ).toBeInTheDocument()
    expect(screen.getByRole("button", { name: copy.reconnect })).toBeDisabled()
    expect(fake.state.reconnectedKeys).toEqual([])
  })

  // #2161：离线时重启智能体做不了（请求到不了服务器），置灰并说明原因。
  it("greys out reconnect while offline, saying why", async () => {
    net.offline = true
    renderStatus()
    await openPopover()

    const btn = await screen.findByRole("button", { name: copy.reconnect })
    expect(btn).toBeDisabled()
    expect(
      screen.getByText(enMessages.WebConnection.offlineUnavailable)
    ).toBeInTheDocument()
    await userEvent.click(btn)
    expect(fake.state.reconnectedKeys).toEqual([])
  })

  it("keeps reconnect available while online", async () => {
    renderStatus()
    await openPopover()
    expect(
      await screen.findByRole("button", { name: copy.reconnect })
    ).not.toBeDisabled()
    expect(
      screen.queryByText(enMessages.WebConnection.offlineUnavailable)
    ).toBeNull()
  })

  it("warns that reconnecting an owner mid-turn destroys the running work", async () => {
    fake.state.conn = connected({ status: "prompting" })
    renderStatus()
    await openPopover()

    expect(
      await screen.findByText(copy.reconnectInterrupts)
    ).toBeInTheDocument()
    // Still offered — the warning informs, it doesn't gate.
    expect(screen.getByRole("button", { name: copy.reconnect })).toBeEnabled()
  })

  it("warns while background work is outstanding, even between turns", async () => {
    fake.state.conn = connected({ backgroundOutstanding: 2 })
    renderStatus()
    await openPopover()

    expect(
      await screen.findByText(copy.reconnectInterrupts)
    ).toBeInTheDocument()
  })

  it("warns while an async task is running, even with nothing outstanding", async () => {
    fake.state.conn = connected({
      asyncTasks: [
        {
          task_id: "call_bg_1",
          name: "npm run dev",
          task_type: "shell",
          description: "",
          show_in_transcript: false,
          can_stop: true,
          state: "running",
        },
      ],
    })
    renderStatus()
    await openPopover()

    expect(
      await screen.findByText(copy.reconnectInterrupts)
    ).toBeInTheDocument()
  })

  // #2101：智能体在忙时，点「重新连接」先确认，确认了才重启。
  it("asks before restarting a busy agent, and restarts once confirmed", async () => {
    fake.state.conn = connected({ status: "prompting" })
    renderStatus()
    await openPopover()

    await userEvent.click(
      await screen.findByRole("button", { name: copy.reconnect })
    )
    // Not yet: the first click only asks.
    expect(fake.state.reconnectedKeys).toEqual([])
    expect(screen.getByText(copy.reconnectInterrupts)).toBeInTheDocument()

    await userEvent.click(
      screen.getByRole("button", { name: copy.reconnectConfirm })
    )
    expect(fake.state.reconnectedKeys).toEqual(["tab-1"])
  })

  it("restarts nothing when the confirmation is cancelled", async () => {
    fake.state.conn = connected({ backgroundOutstanding: 1 })
    renderStatus()
    await openPopover()

    await userEvent.click(
      await screen.findByRole("button", { name: copy.reconnect })
    )
    await userEvent.click(
      screen.getByRole("button", { name: copy.reconnectCancel })
    )

    expect(fake.state.reconnectedKeys).toEqual([])
    expect(
      screen.queryByRole("button", { name: copy.reconnectConfirm })
    ).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: copy.reconnect })).toBeEnabled()
  })

  // #2101：权限按人：接入别的窗口起的进程的窗口，重新连接一样会重启智能体，
  // 所以一样要警告、要确认，也不再写「只会重新接入当前视图」。
  it("warns and asks in a window that attached to another window's process too", async () => {
    fake.state.conn = connected({ status: "prompting", isViewer: true })
    renderStatus()
    await openPopover()

    expect(
      await screen.findByText(copy.reconnectInterrupts)
    ).toBeInTheDocument()
    expect(screen.queryByText(/re-attaches this view/)).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: copy.reconnect }))
    expect(fake.state.reconnectedKeys).toEqual([])
    await userEvent.click(
      screen.getByRole("button", { name: copy.reconnectConfirm })
    )
    expect(fake.state.reconnectedKeys).toEqual(["tab-1"])
  })

  it("shows progress and blocks a double-click while reconnecting", async () => {
    let release: (() => void) | undefined
    fake.state.reconnect = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          release = () => resolve(true)
        })
    )
    renderStatus()
    await openPopover()

    await userEvent.click(
      await screen.findByRole("button", { name: copy.reconnect })
    )

    const busy = await screen.findByRole("button", { name: copy.reconnecting })
    expect(busy).toBeDisabled()
    await userEvent.click(busy)
    expect(fake.state.reconnect).toHaveBeenCalledTimes(1)

    release?.()
    await waitFor(() =>
      expect(screen.getByRole("button", { name: copy.reconnect })).toBeEnabled()
    )
  })

  describe("智能体进程已退出、连接还在（侧栏的「?」）", () => {
    function markAgentExited(conversationId = 42) {
      useBackgroundPendingStore.setState({
        byConversation: new Map([
          [
            conversationId,
            {
              count: 0,
              names: [],
              state: "uncertain" as const,
              reason: "agent_exited" as const,
            },
          ],
        ]),
      })
    }

    it("和侧栏一致：显示进程已退出，不说已连接", async () => {
      markAgentExited()
      renderStatus()

      expect(
        screen.getByRole("button", {
          name: `${copy.title}: ${copy.agentExited}`,
        })
      ).toBeInTheDocument()

      await openPopover()
      expect(await screen.findByText(copy.agentExitedHint)).toBeInTheDocument()
      expect(screen.queryByText(copy.connected)).not.toBeInTheDocument()
      // 进程没了，没有活在跑：可以重连，也不用警告会中断工作。
      expect(
        screen.queryByText(copy.reconnectInterrupts)
      ).not.toBeInTheDocument()
      const button = screen.getByRole("button", { name: copy.reconnect })
      expect(button).toBeEnabled()
      await userEvent.click(button)
      expect(fake.state.reconnectedKeys).toEqual(["tab-1"])
    })

    it("「?」撤掉以后变回已连接", async () => {
      markAgentExited()
      renderStatus()
      expect(
        screen.getByRole("button", {
          name: `${copy.title}: ${copy.agentExited}`,
        })
      ).toBeInTheDocument()

      act(() => {
        useBackgroundPendingStore.setState({ byConversation: new Map() })
      })
      expect(
        await screen.findByRole("button", {
          name: `${copy.title}: ${copy.connected}`,
        })
      ).toBeInTheDocument()
    })

    it("别的会话的「?」、别的原因的「?」不影响这里", () => {
      markAgentExited(7)
      renderStatus()
      expect(
        screen.getByRole("button", {
          name: `${copy.title}: ${copy.connected}`,
        })
      ).toBeInTheDocument()
    })

    it("原因不是进程退出的「?」照旧显示已连接", () => {
      useBackgroundPendingStore.setState({
        byConversation: new Map([
          [
            42,
            {
              count: 0,
              names: [],
              state: "uncertain" as const,
              reason: "silent_without_children" as const,
            },
          ],
        ]),
      })
      renderStatus()
      expect(
        screen.getByRole("button", {
          name: `${copy.title}: ${copy.connected}`,
        })
      ).toBeInTheDocument()
    })

    it("连接已经断开时照旧显示未连接", () => {
      markAgentExited()
      fake.state.conn = undefined
      renderStatus()
      expect(
        screen.getByRole("button", {
          name: `${copy.title}: ${copy.disconnected}`,
        })
      ).toBeInTheDocument()
    })
  })
})
