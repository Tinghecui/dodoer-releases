import { afterEach, describe, expect, it } from "vitest"

import type { QueueFailureKind } from "@/hooks/use-message-queue"

import {
  restoreStatusAfterUndeliveredDelete,
  shouldClearUndeliveredMark,
  shouldMarkUndeliveredMessage,
  type UndeliveredMark,
  type UndeliveredMessageInput,
  readUndeliveredMark,
  writeUndeliveredMark,
} from "./undelivered-first-message"

const base: UndeliveredMessageInput = {
  queueHeadFailed: true,
  rowStatus: "pending_review",
  rowMessageCount: 0,
  loadedTurnCount: 0,
}

describe("shouldMarkUndeliveredMessage", () => {
  it("新会话第一条消息没送达：标成本轮未完成", () => {
    expect(shouldMarkUndeliveredMessage(base)).toBe(true)
  })

  it("队首没失败不标", () => {
    expect(
      shouldMarkUndeliveredMessage({ ...base, queueHeadFailed: false })
    ).toBe(false)
  })

  it("新会话进行中、已完成、已经是未完成的不标", () => {
    for (const rowStatus of ["in_progress", "completed", "cancelled", null]) {
      expect(shouldMarkUndeliveredMessage({ ...base, rowStatus })).toBe(false)
    }
  })

  it("不知道有几条消息（还没有这一行）的新会话不标", () => {
    expect(
      shouldMarkUndeliveredMessage({ ...base, rowMessageCount: null })
    ).toBe(false)
  })

  // #2045：已经回完的老会话里后来的消息没发出去，同样是本轮未完成
  it("已经回完的老会话里后来的消息没发出去：标成本轮未完成", () => {
    for (const rowStatus of ["pending_review", "completed"]) {
      expect(
        shouldMarkUndeliveredMessage({
          ...base,
          rowStatus,
          rowMessageCount: 4,
          loadedTurnCount: 2,
          queueHeadFailure: "send_failed",
        })
      ).toBe(true)
      // 只知道其中一样（会话文件的条数、或详情里的轮次）也算老会话
      expect(
        shouldMarkUndeliveredMessage({ ...base, rowStatus, rowMessageCount: 4 })
      ).toBe(true)
      expect(
        shouldMarkUndeliveredMessage({
          ...base,
          rowStatus,
          rowMessageCount: null,
          loadedTurnCount: 2,
        })
      ).toBe(true)
    }
  })

  it("老会话进行中、已经是未完成的不标", () => {
    for (const rowStatus of ["in_progress", "cancelled", null]) {
      expect(
        shouldMarkUndeliveredMessage({
          ...base,
          rowStatus,
          rowMessageCount: 4,
          loadedTurnCount: 2,
        })
      ).toBe(false)
    }
  })

  it("刷新后读回、不知道送没送到的那条不标（#1821）", () => {
    // 回车后马上刷新：这条可能已经送到、甚至回完了，后端会自己写状态；
    // 读回成不确定（#2745 起是 send_failed 加 uncertain）的队首不能当成
    // 「没送达」把会话改成本轮未完成
    for (const rowMessageCount of [0, 4]) {
      expect(
        shouldMarkUndeliveredMessage({
          ...base,
          rowMessageCount,
          queueHeadFailure: "send_failed",
          queueHeadUncertain: true,
        })
      ).toBe(false)
    }
  })

  it("确定没发出去的队首照旧标", () => {
    const kinds: (QueueFailureKind | null)[] = [
      "send_failed",
      "not_ready",
      "auth",
      null,
    ]
    for (const queueHeadFailure of kinds) {
      expect(shouldMarkUndeliveredMessage({ ...base, queueHeadFailure })).toBe(
        true
      )
    }
  })

  // #1962：断网时没发出去、连接恢复后会自动重发的，这一轮还没开始，不标红叉
  it("连接恢复后会自动重发的不标", () => {
    for (const rowMessageCount of [0, 4]) {
      expect(
        shouldMarkUndeliveredMessage({
          ...base,
          rowMessageCount,
          queueHeadFailure: "offline",
        })
      ).toBe(false)
    }
    expect(
      shouldMarkUndeliveredMessage({
        ...base,
        queueHeadFailure: "send_failed",
      })
    ).toBe(true)
  })
})

describe("restoreStatusAfterUndeliveredDelete", () => {
  const mark: UndeliveredMark = {
    conversationId: 7,
    previousStatus: "pending_review",
    previousUnread: false,
  }
  const lastDelete = {
    conversationId: 7,
    otherItemsLeft: false,
  }

  it("删掉没发出去的那条：改回原来的状态（#2045）", () => {
    expect(
      restoreStatusAfterUndeliveredDelete(mark, lastDelete, "cancelled")
    ).toEqual({ status: "pending_review", unread: false })
  })

  it("原来是未读的，改回去后照旧未读；原来已读的照旧已读", () => {
    expect(
      restoreStatusAfterUndeliveredDelete(
        { ...mark, previousUnread: true },
        lastDelete,
        "cancelled"
      )
    ).toEqual({ status: "pending_review", unread: true })
  })

  // 点过重试又发送失败：放回队首的那条是新的 id，删掉它也要改回去。
  // 所以不按标记时那条的 id 认
  it("重试又失败、队首换了新 id 后删掉：照样改回原来的状态", () => {
    expect(
      restoreStatusAfterUndeliveredDelete(mark, lastDelete, "cancelled")
    ).toEqual({ status: "pending_review", unread: false })
  })

  // 返工 2：点了重试（这条的发送失败已经清掉）、还没连上就删掉：新的一轮没开始，
  // 排队区空了，照样改回去，不能永远停在红叉
  it("点了重试、连上之前删掉（不再是发送失败）：照样改回原来的状态", () => {
    expect(
      restoreStatusAfterUndeliveredDelete(
        mark,
        { conversationId: 7, otherItemsLeft: false },
        "cancelled"
      )
    ).toEqual({ status: "pending_review", unread: false })
  })

  // 返工 2：排队区还剩别的消息（不管失败没失败）都不改回：后面那条随后可能
  // 也发送失败，又要标红叉，先改回去会把已读与否记乱
  it("排队区还剩别的消息时不改回", () => {
    expect(
      restoreStatusAfterUndeliveredDelete(
        mark,
        { conversationId: 7, otherItemsLeft: true },
        "cancelled"
      )
    ).toBeNull()
  })

  it("重试发出去以后后端已经改了状态的不动", () => {
    for (const rowStatus of ["in_progress", "pending_review", null]) {
      expect(
        restoreStatusAfterUndeliveredDelete(mark, lastDelete, rowStatus)
      ).toBeNull()
    }
  })

  it("不是这个会话、没有标记的都不动", () => {
    expect(
      restoreStatusAfterUndeliveredDelete(
        mark,
        { ...lastDelete, conversationId: 8 },
        "cancelled"
      )
    ).toBeNull()
    expect(
      restoreStatusAfterUndeliveredDelete(null, lastDelete, "cancelled")
    ).toBeNull()
  })
})

// 返工 2：重试发出去、新的一轮开始以后，标记就作废了。不然这一轮后来被停止
// 或中途崩溃（后端标成真正的「本轮未完成」），再删一条新的失败消息时，会按
// 几轮前的旧标记把它改回「已完成」
describe("shouldClearUndeliveredMark", () => {
  it("会话不再是本轮未完成（新的一轮开始了）就清掉标记", () => {
    for (const rowStatus of ["in_progress", "pending_review", "completed"]) {
      expect(shouldClearUndeliveredMark(rowStatus)).toBe(true)
    }
  })

  it("还是本轮未完成、还不知道状态的留着", () => {
    expect(shouldClearUndeliveredMark("cancelled")).toBe(false)
    expect(shouldClearUndeliveredMark(null)).toBe(false)
  })
})

// #2091：标记要存下来，刷新后删光排队区还能按原来的状态改回去
describe("存下的未送达标记", () => {
  afterEach(() => localStorage.clear())

  const mark: UndeliveredMark = {
    conversationId: 7,
    previousStatus: "completed",
    previousUnread: false,
  }

  it("存了以后（刷新后）按会话读得回来", () => {
    writeUndeliveredMark(7, mark)
    expect(readUndeliveredMark(7)).toEqual(mark)
    expect(readUndeliveredMark(8)).toBeNull()
  })

  it("刷新后读回的标记照样能改回原来的状态", () => {
    writeUndeliveredMark(7, mark)
    expect(
      restoreStatusAfterUndeliveredDelete(
        readUndeliveredMark(7),
        { conversationId: 7, otherItemsLeft: false },
        "cancelled"
      )
    ).toEqual({ status: "completed", unread: false })
  })

  it("传 null 删掉", () => {
    writeUndeliveredMark(7, mark)
    writeUndeliveredMark(7, null)
    expect(readUndeliveredMark(7)).toBeNull()
  })

  it("读不懂、会话号对不上的给 null", () => {
    writeUndeliveredMark(7, mark)
    const key = Object.keys(localStorage).find((k) => k.endsWith(":7"))!
    localStorage.setItem(key, "{bad")
    expect(readUndeliveredMark(7)).toBeNull()
    localStorage.setItem(key, JSON.stringify({ ...mark, conversationId: 9 }))
    expect(readUndeliveredMark(7)).toBeNull()
    localStorage.setItem(key, JSON.stringify({ conversationId: 7 }))
    expect(readUndeliveredMark(7)).toBeNull()
  })
})
