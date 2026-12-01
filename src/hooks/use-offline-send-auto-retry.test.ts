/**
 * #1962：断网时发的消息放回排队区、标成 offline 失败；连接断开又恢复、智能体
 * 能发了以后自动重试一次。同一条再失败就留着失败和重试按钮。
 */

import { renderHook } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import type { QueuedMessage } from "./use-message-queue"
import { useOfflineSendAutoRetry } from "./use-offline-send-auto-retry"

type Props = { head: QueuedMessage | null; linkUp: boolean; ready: boolean }

function item(over: Partial<QueuedMessage> = {}): QueuedMessage {
  return {
    id: "q-1",
    draft: { blocks: [], displayText: "你好" },
    modeId: null,
    ...over,
  }
}

function setup(initial: Props, retry: (id: string) => void) {
  return renderHook(
    (p: Props) =>
      useOfflineSendAutoRetry({
        head: p.head,
        linkUp: p.linkUp,
        ready: p.ready,
        retry,
      }),
    { initialProps: initial }
  )
}

describe("useOfflineSendAutoRetry", () => {
  it("resends an offline head once the link comes back", () => {
    const retry = vi.fn()
    const failed = item({ failed: true, failure: "offline" })
    const { rerender, result } = setup(
      { head: failed, linkUp: false, ready: true },
      retry
    )
    expect(retry).not.toHaveBeenCalled()
    rerender({ head: failed, linkUp: true, ready: true })
    expect(retry).toHaveBeenCalledTimes(1)
    expect(retry).toHaveBeenCalledWith("q-1")
    expect(result.current.wasAutoRetried("q-1")).toBe(true)
  })

  it("waits for the agent to be ready after the link is back", () => {
    const retry = vi.fn()
    const failed = item({ failed: true, failure: "offline" })
    const { rerender } = setup(
      { head: failed, linkUp: false, ready: false },
      retry
    )
    rerender({ head: failed, linkUp: true, ready: false })
    expect(retry).not.toHaveBeenCalled()
    rerender({ head: failed, linkUp: true, ready: true })
    expect(retry).toHaveBeenCalledTimes(1)
  })

  it("does not resend while the link still reads up and never went down", () => {
    const retry = vi.fn()
    const failed = item({ failed: true, failure: "offline" })
    const { rerender } = setup(
      { head: failed, linkUp: true, ready: true },
      retry
    )
    rerender({ head: failed, linkUp: true, ready: true })
    expect(retry).not.toHaveBeenCalled()
    // 浏览器随后报了断网、又恢复
    rerender({ head: failed, linkUp: false, ready: true })
    rerender({ head: failed, linkUp: true, ready: true })
    expect(retry).toHaveBeenCalledTimes(1)
  })

  it("resends the same message only once", () => {
    const retry = vi.fn()
    const failed = item({ failed: true, failure: "offline" })
    const { rerender } = setup(
      { head: failed, linkUp: false, ready: true },
      retry
    )
    rerender({ head: failed, linkUp: true, ready: true })
    rerender({ head: item(), linkUp: false, ready: true })
    rerender({ head: failed, linkUp: false, ready: true })
    rerender({ head: failed, linkUp: true, ready: true })
    expect(retry).toHaveBeenCalledTimes(1)
  })

  it("leaves other failures to the user", () => {
    const retry = vi.fn()
    const failed = item({ failed: true, failure: "send_failed" })
    const { rerender, result } = setup(
      { head: failed, linkUp: false, ready: true },
      retry
    )
    rerender({ head: failed, linkUp: true, ready: true })
    expect(retry).not.toHaveBeenCalled()
    expect(result.current.wasAutoRetried("q-1")).toBe(false)
    expect(result.current.wasAutoRetried(undefined)).toBe(false)
  })
})
