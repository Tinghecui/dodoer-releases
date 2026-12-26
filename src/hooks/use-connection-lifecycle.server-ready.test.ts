/**
 * #2580：本机服务重启后，传输层重新就绪了，可开着的对话一直停在「已断开」，
 * 模型选择器也不回来，要切走再切回来才好。自动连接的 effect 故意不随状态重跑，
 * 所以要靠「服务就绪」这一下替当前标签重连一次。服务刚回来时，前端可能还没发现
 * 旧连接没了（状态还是 connected），要等保活探测把它标成断开，这时也要连上。
 */

import { act, renderHook } from "@testing-library/react"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest"

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

vi.mock("@/contexts/acp-connections-context", () => {
  const actions = {
    setActiveKey: vi.fn(),
    releaseActiveKey: vi.fn(),
    registerSurfaceReconnect: vi.fn(() => () => {}),
    touchActivity: vi.fn(),
    detach: vi.fn().mockResolvedValue(undefined),
  }
  return { useAcpActions: () => actions }
})

vi.mock("@/contexts/task-context", () => {
  const context = { addTask: vi.fn(), updateTask: vi.fn(), removeTask: vi.fn() }
  return { useTaskContext: () => context }
})

const ready = vi.hoisted(() => ({
  callbacks: new Set<() => void>(),
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    onTransportReady: (callback: () => void) => {
      ready.callbacks.add(callback)
      return () => {
        ready.callbacks.delete(callback)
      }
    },
  }
})

function fireReady() {
  act(() => {
    for (const cb of [...ready.callbacks]) cb()
  })
}

const conn = vi.hoisted(() => ({
  status: null as string | null,
  connect: null as unknown as Mock,
  disconnect: null as unknown as Mock,
}))

vi.mock("@/hooks/use-connection", async () => {
  const { vi } = await import("vitest")
  conn.connect = vi.fn().mockResolvedValue(undefined)
  conn.disconnect = vi.fn().mockResolvedValue(undefined)
  const noop = vi.fn().mockResolvedValue(undefined)
  return {
    useConnection: () => ({
      status: conn.status,
      agentType: null,
      connectError: null,
      selectorsReady: false,
      hasCachedSelectors: false,
      connect: conn.connect,
      disconnect: conn.disconnect,
      sendPrompt: noop,
      setMode: noop,
      setConfigOption: noop,
      cancel: noop,
      respondPermission: noop,
      modes: null,
      configOptions: null,
      isViewer: false,
      backgroundOutstanding: 0,
      asyncTasks: [],
      remoteControl: null,
      delegatedChildren: [],
    }),
  }
})

import {
  SERVER_READY_RECONNECT_WINDOW_MS,
  useConnectionLifecycle,
} from "@/hooks/use-connection-lifecycle"

function renderTab(isActive = true) {
  return renderHook(
    ({ active }: { active: boolean }) =>
      useConnectionLifecycle({
        contextKey: "tab-1",
        agentType: "claude_code",
        isActive: active,
        workingDir: "/tmp/proj",
        sessionId: "s1",
        conversationId: 7,
      }),
    { initialProps: { active: isActive } }
  )
}

describe("useConnectionLifecycle 服务就绪后重连（#2580）", () => {
  beforeEach(() => {
    conn.status = null
    conn.connect.mockClear()
    ready.callbacks.clear()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("服务就绪时当前标签已断开：重连一次", () => {
    conn.status = "disconnected"
    renderTab()
    conn.connect.mockClear() // 挂载时的自动连接不算
    fireReady()
    expect(conn.connect).toHaveBeenCalledTimes(1)
    expect(conn.connect).toHaveBeenCalledWith(
      "claude_code",
      "/tmp/proj",
      "s1",
      7
    )
  })

  it("服务就绪时还显示已连接，之后被标成断开：那时重连一次", () => {
    conn.status = "connected"
    const { rerender } = renderTab()
    conn.connect.mockClear()
    fireReady()
    expect(conn.connect).not.toHaveBeenCalled()
    conn.status = "disconnected"
    rerender({ active: true })
    expect(conn.connect).toHaveBeenCalledTimes(1)
    // 一次就绪只连一次：连接再失败也不会反复重连。
    conn.status = "connecting"
    rerender({ active: true })
    conn.status = "error"
    rerender({ active: true })
    expect(conn.connect).toHaveBeenCalledTimes(1)
  })

  it("就绪后过了等待时间才断开的不管（交给原来的入口）", () => {
    vi.useFakeTimers()
    conn.status = "connected"
    const { rerender } = renderTab()
    conn.connect.mockClear()
    fireReady()
    act(() => {
      vi.advanceTimersByTime(SERVER_READY_RECONNECT_WINDOW_MS + 1)
    })
    conn.status = "disconnected"
    rerender({ active: true })
    expect(conn.connect).not.toHaveBeenCalled()
  })

  it("后台标签不连", () => {
    conn.status = "disconnected"
    const { rerender } = renderTab(false)
    fireReady()
    rerender({ active: false })
    expect(conn.connect).not.toHaveBeenCalled()
  })

  it("连着的标签不连；连续两次就绪也不叠加", () => {
    conn.status = "connected"
    renderTab()
    conn.connect.mockClear()
    fireReady()
    fireReady()
    expect(conn.connect).not.toHaveBeenCalled()
  })

  it("连续两次就绪、断开后只连一次", () => {
    conn.status = "connected"
    const { rerender } = renderTab()
    conn.connect.mockClear()
    fireReady()
    fireReady()
    conn.status = "disconnected"
    rerender({ active: true })
    rerender({ active: true })
    expect(conn.connect).toHaveBeenCalledTimes(1)
  })

  it("卸载时取消订阅", () => {
    const { unmount } = renderTab()
    expect(ready.callbacks.size).toBe(1)
    unmount()
    expect(ready.callbacks.size).toBe(0)
  })
})
