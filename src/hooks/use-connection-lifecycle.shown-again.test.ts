/**
 * 看着的会话以外不再一直续命（见 acp-connections-context 的保活），所以离开屏幕久了
 * （页面隐藏、被放大的文件或别的整页盖住）再回来，连接可能已经被后端收掉。标签一直是
 * 选中的，自动连接不会重跑，要靠「重新看得见」这一下补连一次。
 */

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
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

import { useConnectionLifecycle } from "@/hooks/use-connection-lifecycle"
import { CONNECTION_RECENTLY_SEEN_MS } from "@/lib/constants"

interface TabProps {
  active?: boolean
  onScreen?: boolean
}

function renderTab(initialProps: TabProps = {}) {
  return renderHook(
    ({ active = true, onScreen = true }: TabProps) =>
      useConnectionLifecycle({
        contextKey: "tab-1",
        agentType: "claude_code",
        isActive: active,
        isOnScreen: onScreen,
        workingDir: "/tmp/proj",
        sessionId: "s1",
        conversationId: 7,
      }),
    { initialProps }
  )
}

let pageHidden = false

function setPageHidden(hidden: boolean) {
  pageHidden = hidden
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"))
  })
}

function wait(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}

describe("useConnectionLifecycle：离开久了再回来", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    pageHidden = false
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() =>
      pageHidden ? "hidden" : "visible"
    )
    conn.status = "connected"
    conn.connect.mockClear()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("页面隐藏久了、连接被收掉：回来就自动连上，只连一次", () => {
    const { rerender } = renderTab()
    conn.connect.mockClear() // 挂载时的自动连接不算
    setPageHidden(true)
    wait(CONNECTION_RECENTLY_SEEN_MS)
    conn.status = "disconnected"
    rerender({})
    expect(conn.connect).not.toHaveBeenCalled() // 没人看，不连

    setPageHidden(false)
    expect(conn.connect).toHaveBeenCalledTimes(1)
    expect(conn.connect).toHaveBeenCalledWith(
      "claude_code",
      "/tmp/proj",
      "s1",
      7
    )
    conn.status = "error"
    rerender({})
    expect(conn.connect).toHaveBeenCalledTimes(1)
  })

  it("回来时还显示连着、随后才发现没了：那时连上", () => {
    const { rerender } = renderTab()
    conn.connect.mockClear()
    setPageHidden(true)
    wait(CONNECTION_RECENTLY_SEEN_MS)
    setPageHidden(false)
    expect(conn.connect).not.toHaveBeenCalled()
    conn.status = "disconnected"
    rerender({})
    expect(conn.connect).toHaveBeenCalledTimes(1)
  })

  it("被放大的文件或整页盖住久了，回来也自动连上", () => {
    const { rerender } = renderTab()
    conn.connect.mockClear()
    rerender({ onScreen: false })
    wait(CONNECTION_RECENTLY_SEEN_MS)
    conn.status = "disconnected"
    rerender({ onScreen: false })
    expect(conn.connect).not.toHaveBeenCalled()
    rerender({ onScreen: true })
    expect(conn.connect).toHaveBeenCalledTimes(1)
  })

  it("只离开一会儿的不管：那时连接不会因为没人看被收", () => {
    const { rerender } = renderTab()
    conn.connect.mockClear()
    conn.status = "disconnected"
    rerender({})
    setPageHidden(true)
    wait(CONNECTION_RECENTLY_SEEN_MS - 1)
    setPageHidden(false)
    expect(conn.connect).not.toHaveBeenCalled()
  })

  it("没选中的标签不连；点回去由自动连接连，只连一次", () => {
    conn.status = "disconnected"
    const { rerender } = renderTab({ active: false, onScreen: false })
    setPageHidden(true)
    wait(CONNECTION_RECENTLY_SEEN_MS)
    setPageHidden(false)
    expect(conn.connect).not.toHaveBeenCalled()
    rerender({ active: true, onScreen: true })
    expect(conn.connect).toHaveBeenCalledTimes(1)
  })
})

describe("对话页接上了「看得见」", () => {
  // ConversationTabView 太重，这里渲染不了，和 tab-first-show-auto-connect 一样看源码。
  const panel = readFileSync(
    resolve(
      process.cwd(),
      "src/components/conversations/conversation-detail-panel.tsx"
    ),
    "utf8"
  )

  it("显示着的标签登记给保活，也告诉连接的 hook", () => {
    expect(panel).toContain("const isOnScreen = isVisible && !hostHidden")
    expect(panel).toMatch(
      /if \(!isOnScreen\) return\s+return registerOnScreenKey\(tabId\)/
    )
    expect(panel).toMatch(/isActive: isActive && canAutoConnect,\s+isOnScreen,/)
  })
})
