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

  it("fails the head not_ready and reconnects once nothing connects for the timeout", () => {
    const { failHead, handleFocus } = setup({ connStatus: "disconnected" })
    act(() => {
      vi.advanceTimersByTime(STALE_TARGET_FAIL_MS - 1)
    })
    expect(failHead).not.toHaveBeenCalled()
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(failHead).toHaveBeenCalledWith("not_ready")
    expect(handleFocus).toHaveBeenCalledTimes(1)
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
    expect(retargetConnection).toHaveBeenCalledTimes(1)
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
})
