/**
 * #2112：排队区等连接的那组保护（工作区标签、画布卡片、调度员页面共用）：
 * 没人去连的等满时限标 not_ready 并再连一次，连接出错立刻标 send_failed，
 * 只是慢的给已等秒数和「重新连接」，就绪后自动重试一次。
 */

import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { STALE_TARGET_FAIL_MS } from "@/lib/queue-flush"
import type { QueuedMessage } from "./use-message-queue"
import {
  type QueueAgentUnavailable,
  useQueueConnectWatchdog,
} from "./use-queue-connect-watchdog"

type Props = {
  queue: QueuedMessage[]
  connStatus: string | null
  connectionReady: boolean
  selectorsLoading: boolean
  isActive: boolean
  canAutoConnect: boolean
  agentUnavailable: QueueAgentUnavailable
  /** #2161：网页和服务器之间的连接是好的（桌面端一直是 true）。 */
  linkUp: boolean
}

function item(failure?: QueuedMessage["failure"]): QueuedMessage {
  return {
    id: "q1",
    draft: { blocks: [{ type: "text", text: "hi" }], displayText: "hi" },
    modeId: null,
    ...(failure ? { failed: true, failure } : {}),
  }
}

const base: Props = {
  queue: [item()],
  connStatus: "disconnected",
  connectionReady: false,
  selectorsLoading: false,
  isActive: true,
  canAutoConnect: true,
  agentUnavailable: null,
  linkUp: true,
}

function setup(initial: Partial<Props>) {
  const failHead = vi.fn()
  const retry = vi.fn()
  const handleFocus = vi.fn()
  const retargetConnection = vi.fn()
  const forceReconnect = vi.fn(async () => {})
  const hook = renderHook(
    (p: Props) =>
      useQueueConnectWatchdog({
        queue: p.queue,
        connStatus: p.connStatus,
        composerConnStatus: p.connStatus,
        connectionReady: p.connectionReady,
        selectorsLoading: p.selectorsLoading,
        isActive: p.isActive,
        canAutoConnect: p.canAutoConnect,
        agentUnavailable: p.agentUnavailable,
        linkUp: p.linkUp,
        failHead,
        retry,
        handleFocus,
        retargetConnection,
        forceReconnect,
      }),
    { initialProps: { ...base, ...initial } }
  )
  return {
    ...hook,
    failHead,
    retry,
    handleFocus,
    retargetConnection,
    forceReconnect,
  }
}

describe("useQueueConnectWatchdog", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("fails the head not_ready and reconnects once nothing connects for two timeouts", () => {
    const { failHead, handleFocus } = setup({ connStatus: "disconnected" })
    act(() => {
      vi.advanceTimersByTime(STALE_TARGET_FAIL_MS)
    })
    act(() => {
      vi.advanceTimersByTime(STALE_TARGET_FAIL_MS - 1)
    })
    expect(failHead).not.toHaveBeenCalled()
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(failHead).toHaveBeenCalledWith("not_ready")
    expect(handleFocus).toHaveBeenCalledTimes(2)
  })

  it("does not time out a background surface", () => {
    const { failHead } = setup({ isActive: false })
    act(() => {
      vi.advanceTimersByTime(STALE_TARGET_FAIL_MS * 2)
    })
    expect(failHead).not.toHaveBeenCalled()
  })

  it("fails the head send_failed at once when the agent can't be used", () => {
    const { failHead } = setup({
      connStatus: "error",
      agentUnavailable: "connect_failed",
    })
    expect(failHead).toHaveBeenCalledWith("send_failed")
  })

  it("leaves a failed head alone", () => {
    const { failHead } = setup({
      queue: [item("send_failed")],
      agentUnavailable: "connect_failed",
    })
    act(() => {
      vi.advanceTimersByTime(STALE_TARGET_FAIL_MS)
    })
    expect(failHead).not.toHaveBeenCalled()
  })

  it("retargets a connection stuck on another target, then fails the head", () => {
    const { failHead, retargetConnection, forceReconnect } = setup({
      connStatus: "connected",
      connectionReady: false,
    })
    act(() => {
      vi.advanceTimersByTime(STALE_TARGET_FAIL_MS)
    })
    act(() => {
      vi.advanceTimersByTime(STALE_TARGET_FAIL_MS)
    })
    expect(retargetConnection).toHaveBeenCalledTimes(2)
    expect(forceReconnect).not.toHaveBeenCalled()
    expect(failHead).toHaveBeenCalledWith("not_ready")
  })

  it("force-reconnects a session that never finishes initializing", () => {
    const { failHead, forceReconnect } = setup({
      connStatus: "connected",
      connectionReady: true,
      selectorsLoading: true,
    })
    act(() => {
      vi.advanceTimersByTime(STALE_TARGET_FAIL_MS)
    })
    act(() => {
      vi.advanceTimersByTime(STALE_TARGET_FAIL_MS)
    })
    expect(forceReconnect).toHaveBeenCalledTimes(1)
    expect(failHead).toHaveBeenCalledWith("not_ready")
  })

  it("reports a slow connect without failing it, with a reconnect", () => {
    const { result, failHead, forceReconnect } = setup({
      connStatus: "connecting",
    })
    expect(result.current.queueSlowWaitSeconds).toBeNull()
    act(() => {
      vi.advanceTimersByTime(STALE_TARGET_FAIL_MS + 1000)
    })
    expect(result.current.queueSlowWaitSeconds).not.toBeNull()
    expect(failHead).not.toHaveBeenCalled()
    result.current.onQueueReconnect?.()
    expect(forceReconnect).toHaveBeenCalledTimes(1)
  })

  it("offers no reconnect when it can't connect", () => {
    const { result } = setup({
      connStatus: "connecting",
      canAutoConnect: false,
    })
    expect(result.current.onQueueReconnect).toBeUndefined()
  })

  it("retries a not_ready head once the connection is ready", () => {
    const { rerender, retry } = setup({ queue: [item("not_ready")] })
    expect(retry).not.toHaveBeenCalled()
    rerender({
      ...base,
      queue: [item("not_ready")],
      connStatus: "connected",
      connectionReady: true,
    })
    expect(retry).toHaveBeenCalledWith("q1")
  })

  // #2161：网页和服务器之间断了的时候，重连智能体的请求根本到不了服务器：
  // 不白白重连、不把队首标「没就绪」或「发送失败」，也不显示「启动较慢」。
  // 消息继续排着，联网后由排队区照常发出（或由 #1962 的离线自动重发接手）。
  describe("while the web link is down (#2161)", () => {
    it("does not reconnect or mark not_ready when nothing connects", () => {
      const { failHead, handleFocus } = setup({
        connStatus: "disconnected",
        linkUp: false,
      })
      act(() => {
        vi.advanceTimersByTime(STALE_TARGET_FAIL_MS * 3)
      })
      expect(failHead).not.toHaveBeenCalled()
      expect(handleFocus).not.toHaveBeenCalled()
    })

    it("does not force-reconnect a stale connected target", () => {
      const { failHead, forceReconnect, retargetConnection } = setup({
        connStatus: "connected",
        connectionReady: true,
        selectorsLoading: true,
        linkUp: false,
      })
      act(() => {
        vi.advanceTimersByTime(STALE_TARGET_FAIL_MS * 3)
      })
      expect(failHead).not.toHaveBeenCalled()
      expect(forceReconnect).not.toHaveBeenCalled()
      expect(retargetConnection).not.toHaveBeenCalled()
    })

    it("does not fail the head send_failed when the agent errors offline", () => {
      const { failHead } = setup({
        connStatus: "error",
        agentUnavailable: "connect_failed",
        linkUp: false,
      })
      expect(failHead).not.toHaveBeenCalled()
    })

    it("shows no slow-start wait and no reconnect button", () => {
      const { result } = setup({ connStatus: "connecting", linkUp: false })
      act(() => {
        vi.advanceTimersByTime(STALE_TARGET_FAIL_MS + 1000)
      })
      expect(result.current.queueSlowWaitSeconds).toBeNull()
      expect(result.current.onQueueReconnect).toBeUndefined()
    })

    it("does not retry a not_ready head until the link is back", () => {
      const { rerender, retry } = setup({
        queue: [item("not_ready")],
        connStatus: "connected",
        connectionReady: true,
        linkUp: false,
      })
      expect(retry).not.toHaveBeenCalled()
      rerender({
        ...base,
        queue: [item("not_ready")],
        connStatus: "connected",
        connectionReady: true,
        linkUp: true,
      })
      expect(retry).toHaveBeenCalledTimes(1)
      expect(retry).toHaveBeenCalledWith("q1")
    })

    it("leaves an offline-failed head to the offline auto-retry, never retrying it itself", () => {
      // 同一条消息不能被两套自动重试各发一次：离线失败的归 #1962 那套。
      const { rerender, retry } = setup({
        queue: [item("offline")],
        linkUp: false,
      })
      rerender({
        ...base,
        queue: [item("offline")],
        connStatus: "connected",
        connectionReady: true,
        linkUp: true,
      })
      act(() => {
        vi.advanceTimersByTime(STALE_TARGET_FAIL_MS * 2)
      })
      expect(retry).not.toHaveBeenCalled()
    })

    it("resumes the usual timeout once the link is back", () => {
      const { rerender, failHead, handleFocus } = setup({
        connStatus: "disconnected",
        linkUp: false,
      })
      act(() => {
        vi.advanceTimersByTime(STALE_TARGET_FAIL_MS * 2)
      })
      rerender({ ...base, connStatus: "disconnected", linkUp: true })
      act(() => {
        vi.advanceTimersByTime(STALE_TARGET_FAIL_MS)
      })
      act(() => {
        vi.advanceTimersByTime(STALE_TARGET_FAIL_MS)
      })
      expect(failHead).toHaveBeenCalledWith("not_ready")
      expect(handleFocus).toHaveBeenCalledTimes(2)
    })
  })

  // #1539 复测：服务重启后智能体读回长会话常常超过 15 秒。第一次到点只再连
  // 一次（已连上、只是会话还在初始化的连重连都不做，接着等），不标失败；
  // 第二个时限到了还没就绪才标 not_ready。
  describe("the first timeout only reconnects (#1539)", () => {
    it("does not fail the head at the first timeout of an idle connection", () => {
      const { failHead, handleFocus } = setup({ connStatus: "disconnected" })
      act(() => {
        vi.advanceTimersByTime(STALE_TARGET_FAIL_MS)
      })
      expect(handleFocus).toHaveBeenCalledTimes(1)
      expect(failHead).not.toHaveBeenCalled()
      act(() => {
        vi.advanceTimersByTime(STALE_TARGET_FAIL_MS)
      })
      expect(handleFocus).toHaveBeenCalledTimes(2)
      expect(failHead).toHaveBeenCalledWith("not_ready")
    })

    it("keeps waiting on a session still initializing, without interrupting it", () => {
      const { failHead, forceReconnect } = setup({
        connStatus: "connected",
        connectionReady: true,
        selectorsLoading: true,
      })
      act(() => {
        vi.advanceTimersByTime(STALE_TARGET_FAIL_MS)
      })
      expect(forceReconnect).not.toHaveBeenCalled()
      expect(failHead).not.toHaveBeenCalled()
    })

    it("marks nothing failed when the session gets ready during the second window", () => {
      const { rerender, failHead, result } = setup({
        connStatus: "connected",
        connectionReady: true,
        selectorsLoading: true,
      })
      act(() => {
        vi.advanceTimersByTime(STALE_TARGET_FAIL_MS + 1000)
      })
      // 等待期间写「启动较慢，已等待 N 秒」，不标红
      expect(result.current.queueSlowWaitSeconds).not.toBeNull()
      rerender({
        ...base,
        connStatus: "connected",
        connectionReady: true,
        selectorsLoading: false,
      })
      act(() => {
        vi.advanceTimersByTime(STALE_TARGET_FAIL_MS * 3)
      })
      expect(failHead).not.toHaveBeenCalled()
    })

    it("retargets once at the first timeout without failing the head", () => {
      const { failHead, retargetConnection } = setup({
        connStatus: "connected",
        connectionReady: false,
      })
      act(() => {
        vi.advanceTimersByTime(STALE_TARGET_FAIL_MS)
      })
      expect(retargetConnection).toHaveBeenCalledTimes(1)
      expect(failHead).not.toHaveBeenCalled()
    })
  })

  // #2764：标了 not_ready 以后，连接一直没就绪（自动重试那一次也就不会来），
  // 以前就停在「等待就绪」不再变。再等满一个时限还没就绪，改标 agent_stuck：
  // 排队区说这个会话的智能体起不来，不再说「就绪后自动再发」。
  describe("a not_ready head that never gets ready (#2764)", () => {
    it("re-marks it agent_stuck after one more timeout", () => {
      const { failHead } = setup({
        queue: [item("not_ready")],
        connStatus: "connected",
        connectionReady: false,
      })
      act(() => {
        vi.advanceTimersByTime(STALE_TARGET_FAIL_MS - 1)
      })
      expect(failHead).not.toHaveBeenCalled()
      act(() => {
        vi.advanceTimersByTime(1)
      })
      expect(failHead).toHaveBeenCalledWith("agent_stuck", "not_ready")
    })

    it("also re-marks it when nothing is connecting at all", () => {
      const { failHead } = setup({
        queue: [item("not_ready")],
        connStatus: "disconnected",
      })
      act(() => {
        vi.advanceTimersByTime(STALE_TARGET_FAIL_MS)
      })
      expect(failHead).toHaveBeenCalledWith("agent_stuck", "not_ready")
    })

    it("leaves it to the auto-retry once the connection gets ready", () => {
      const { rerender, failHead, retry } = setup({
        queue: [item("not_ready")],
        connStatus: "connected",
        connectionReady: false,
      })
      act(() => {
        vi.advanceTimersByTime(STALE_TARGET_FAIL_MS / 2)
      })
      rerender({
        ...base,
        queue: [item("not_ready")],
        connStatus: "connected",
        connectionReady: true,
      })
      act(() => {
        vi.advanceTimersByTime(STALE_TARGET_FAIL_MS * 2)
      })
      expect(retry).toHaveBeenCalledWith("q1")
      expect(failHead).not.toHaveBeenCalled()
    })

    it("does not re-mark it while the link to the server is down", () => {
      const { failHead } = setup({
        queue: [item("not_ready")],
        connStatus: "connected",
        connectionReady: false,
        linkUp: false,
      })
      act(() => {
        vi.advanceTimersByTime(STALE_TARGET_FAIL_MS * 2)
      })
      expect(failHead).not.toHaveBeenCalled()
    })

    it("leaves other failures alone", () => {
      const { failHead } = setup({
        queue: [item("send_failed")],
        connStatus: "connected",
        connectionReady: false,
      })
      act(() => {
        vi.advanceTimersByTime(STALE_TARGET_FAIL_MS * 2)
      })
      expect(failHead).not.toHaveBeenCalled()
    })
  })
})
