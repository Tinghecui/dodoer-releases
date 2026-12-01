import { describe, expect, it } from "vitest"
import {
  isConnectionBusy,
  type ConnectionWork,
} from "@/lib/connection-teardown"
import type { AsyncTaskRecord } from "@/lib/types"

/** 两轮之间什么都没在跑的连接。 */
const IDLE: ConnectionWork = {
  status: "connected",
  backgroundOutstanding: 0,
  asyncTasks: [] as AsyncTaskRecord[],
  remoteControl: null,
  delegatedChildren: [] as string[],
  goalActive: false,
}

describe("isConnectionBusy", () => {
  // #2105：目标在跑（两轮之间、或者跑长命令时）断开会把目标一起断掉。
  it("counts a running goal as busy when nothing else is", () => {
    expect(isConnectionBusy({ ...IDLE, goalActive: true })).toBe(true)
  })

  it("leaves the verdict unchanged when no goal is running", () => {
    expect(isConnectionBusy(IDLE)).toBe(false)
    expect(isConnectionBusy({ ...IDLE, status: "prompting" })).toBe(true)
    expect(isConnectionBusy({ ...IDLE, backgroundOutstanding: 1 })).toBe(true)
    expect(
      isConnectionBusy({ ...IDLE, remoteControl: { session_url: null } })
    ).toBe(true)
    expect(isConnectionBusy({ ...IDLE, delegatedChildren: ["child"] })).toBe(
      true
    )
  })
})
