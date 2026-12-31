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

  it("#3492: reports the offline head as awaiting its resend until it goes", () => {
    const retry = vi.fn()
    const failed = item({ failed: true, failure: "offline" })
    const { rerender, result } = setup(
      { head: failed, linkUp: true, ready: true },
      retry
    )
    // 连接还显示连着、没看到断开过：不会自动重发，也就不算在等
    expect(result.current.awaitingRetry("q-1")).toBe(false)
    rerender({ head: failed, linkUp: false, ready: false })
    expect(result.current.awaitingRetry("q-1")).toBe(true)
    // 联网了、智能体还没好：还在等
    rerender({ head: failed, linkUp: true, ready: false })
    expect(result.current.awaitingRetry("q-1")).toBe(true)
    rerender({ head: failed, linkUp: true, ready: true })
    expect(retry).toHaveBeenCalledTimes(1)
    expect(result.current.awaitingRetry("q-1")).toBe(false)
    expect(result.current.awaitingRetry("other")).toBe(false)
  })

  it("#3492: not awaiting once another item is put in front of it", () => {
    const retry = vi.fn()
    const failed = item({ failed: true, failure: "offline" })
    const front = item({ id: "q-0" })
    const { rerender, result } = setup(
      { head: failed, linkUp: false, ready: false },
      retry
    )
    expect(result.current.awaitingRetry("q-1")).toBe(true)
    // 断连轮次点「重试」把 q-0 放到它前面：这里只盯队首，不会再重发 q-1，
    // 要是还算在等，排队区就不交 q-0，两边互相等、整排卡死
    rerender({ head: front, linkUp: false, ready: false })
    expect(result.current.awaitingRetry("q-1")).toBe(false)
    rerender({ head: front, linkUp: true, ready: true })
    expect(result.current.awaitingRetry("q-1")).toBe(false)
    expect(retry).not.toHaveBeenCalled()
    // q-0 发走了、q-1 又回到队首：断开过的标记还在，照常自动重发
    rerender({ head: failed, linkUp: true, ready: true })
    expect(retry).toHaveBeenCalledWith("q-1")
  })

  it("#3492: an offline item that is not marked failed any more is not awaiting", () => {
    const retry = vi.fn()
    const failed = item({ failed: true, failure: "offline" })
    const { rerender, result } = setup(
      { head: failed, linkUp: false, ready: false },
      retry
    )
    // 用户手动点了重试（清掉失败）：不再由这里重发
    rerender({ head: item(), linkUp: false, ready: false })
    expect(result.current.awaitingRetry("q-1")).toBe(false)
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

describe("useOfflineSendAutoRetry（#3518 编辑中的队首）", () => {
  it("队首正在编辑时联网不自动重发、不算在等；编辑结束后再重发", () => {
    const retry = vi.fn()
    const failed = item({ failed: true, failure: "offline" })
    type EP = Props & { editingId: string | null }
    const { rerender, result } = renderHook(
      (p: EP) =>
        useOfflineSendAutoRetry({
          head: p.head,
          linkUp: p.linkUp,
          ready: p.ready,
          editingId: p.editingId,
          retry,
        }),
      {
        initialProps: {
          head: failed,
          linkUp: false,
          ready: true,
          editingId: "q-1",
        } as EP,
      }
    )
    rerender({ head: failed, linkUp: true, ready: true, editingId: "q-1" })
    expect(retry).not.toHaveBeenCalled()
    expect(result.current.awaitingRetry("q-1")).toBe(false)
    rerender({ head: failed, linkUp: true, ready: true, editingId: null })
    expect(retry).toHaveBeenCalledTimes(1)
  })
})
