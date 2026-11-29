/**
 * #1539：智能体迟迟没就绪、队首被标成 not_ready 失败以后，连接一就绪就自动
 * 重试一次；同一条再超时一次就留着失败，不再自动重发。
 */

import { renderHook } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import type { QueuedMessage } from "./use-message-queue"
import { useNotReadyAutoRetry } from "./use-not-ready-auto-retry"

type Props = { head: QueuedMessage | null; ready: boolean }

function item(over: Partial<QueuedMessage> = {}): QueuedMessage {
  return {
    id: "q-1",
    draft: { blocks: [], displayText: "继续" },
    modeId: null,
    ...over,
  }
}

function setup(initial: Props, retry: (id: string) => void) {
  return renderHook(
    (p: Props) => useNotReadyAutoRetry({ head: p.head, ready: p.ready, retry }),
    { initialProps: initial }
  )
}

describe("useNotReadyAutoRetry", () => {
  it("retries a not_ready head once the connection becomes ready", () => {
    const retry = vi.fn()
    const failed = item({ failed: true, failure: "not_ready" })
    const { rerender } = setup({ head: failed, ready: false }, retry)
    expect(retry).not.toHaveBeenCalled()
    rerender({ head: failed, ready: true })
    expect(retry).toHaveBeenCalledTimes(1)
    expect(retry).toHaveBeenCalledWith("q-1")
  })

  it("does not retry the same message a second time", () => {
    const retry = vi.fn()
    const failed = item({ failed: true, failure: "not_ready" })
    const { rerender } = setup({ head: failed, ready: false }, retry)
    rerender({ head: failed, ready: true })
    expect(retry).toHaveBeenCalledTimes(1)
    // 自动重试后又没就绪、再次超时
    rerender({ head: item(), ready: false })
    rerender({ head: failed, ready: false })
    rerender({ head: failed, ready: true })
    expect(retry).toHaveBeenCalledTimes(1)
  })

  it("leaves other failures alone", () => {
    const retry = vi.fn()
    for (const failure of [
      "send_failed",
      "restored",
      "turn_failed",
      "auth",
    ] as const) {
      setup({ head: item({ failed: true, failure }), ready: true }, retry)
    }
    setup({ head: item(), ready: true }, retry)
    setup({ head: null, ready: true }, retry)
    expect(retry).not.toHaveBeenCalled()
  })
})
