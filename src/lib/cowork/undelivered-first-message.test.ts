import { describe, expect, it } from "vitest"

import type { QueueFailureKind } from "@/hooks/use-message-queue"

import {
  shouldMarkUndeliveredFirstMessage,
  type UndeliveredFirstMessageInput,
} from "./undelivered-first-message"

const base: UndeliveredFirstMessageInput = {
  queueHeadFailed: true,
  rowStatus: "pending_review",
  rowMessageCount: 0,
  loadedTurnCount: 0,
}

describe("shouldMarkUndeliveredFirstMessage", () => {
  it("新会话第一条消息没送达：标成本轮未完成", () => {
    expect(shouldMarkUndeliveredFirstMessage(base)).toBe(true)
  })

  it("队首没失败不标", () => {
    expect(
      shouldMarkUndeliveredFirstMessage({ ...base, queueHeadFailed: false })
    ).toBe(false)
  })

  it("进行中、已完成、已经是未完成的不标", () => {
    for (const rowStatus of ["in_progress", "completed", "cancelled", null]) {
      expect(shouldMarkUndeliveredFirstMessage({ ...base, rowStatus })).toBe(
        false
      )
    }
  })

  it("已经有过一轮的老会话不标", () => {
    expect(
      shouldMarkUndeliveredFirstMessage({ ...base, rowMessageCount: 4 })
    ).toBe(false)
    expect(
      shouldMarkUndeliveredFirstMessage({ ...base, loadedTurnCount: 2 })
    ).toBe(false)
    expect(
      shouldMarkUndeliveredFirstMessage({ ...base, rowMessageCount: null })
    ).toBe(false)
  })

  it("刷新后读回、不知道送没送到的那条不标（#1821）", () => {
    // 回车后马上刷新：这条可能已经送到、甚至回完了，后端会自己写状态；
    // 读回成 restored 的队首不能当成「没送达」把会话改成本轮未完成
    expect(
      shouldMarkUndeliveredFirstMessage({
        ...base,
        queueHeadFailure: "restored",
      })
    ).toBe(false)
  })

  it("确定没发出去的队首照旧标", () => {
    const kinds: (QueueFailureKind | null)[] = [
      "send_failed",
      "not_ready",
      "auth",
      null,
    ]
    for (const queueHeadFailure of kinds) {
      expect(
        shouldMarkUndeliveredFirstMessage({ ...base, queueHeadFailure })
      ).toBe(true)
    }
  })

  // #1962：断网时没发出去、连接恢复后会自动重发的，这一轮还没开始，不标红叉
  it("连接恢复后会自动重发的不标", () => {
    expect(
      shouldMarkUndeliveredFirstMessage({
        ...base,
        queueHeadFailure: "offline",
      })
    ).toBe(false)
    expect(
      shouldMarkUndeliveredFirstMessage({
        ...base,
        queueHeadFailure: "send_failed",
      })
    ).toBe(true)
  })
})
