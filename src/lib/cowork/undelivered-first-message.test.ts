import { describe, expect, it } from "vitest"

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
})
