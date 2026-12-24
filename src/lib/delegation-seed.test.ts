import { afterEach, describe, expect, it, vi } from "vitest"

import { buildDelegationSeedEnvelopes } from "@/lib/delegation-seed"
import type { ActiveDelegationState } from "@/lib/types"

function dele(
  overrides: Partial<ActiveDelegationState> & { parent_tool_use_id: string }
): ActiveDelegationState {
  return {
    child_connection_id: "c1",
    child_conversation_id: 99,
    agent_type: "codex",
    ...overrides,
  }
}

describe("buildDelegationSeedEnvelopes", () => {
  it("seeds a delegation_started per running delegation, carrying the parent connection id", () => {
    const env = buildDelegationSeedEnvelopes(
      "parent-conn",
      [dele({ parent_tool_use_id: "pt-1" })],
      42
    )
    expect(env).toHaveLength(1)
    expect(env[0]).toMatchObject({
      seq: 42,
      connection_id: "parent-conn",
      type: "delegation_started",
      parent_connection_id: "parent-conn",
      parent_tool_use_id: "pt-1",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
      // Absent on older-backend snapshots → normalized to null.
      task_preview: null,
      task_id: null,
      assistant_id: null,
      assistant_name: null,
    })
  })

  it("re-seeds the assistant a running delegation runs as", () => {
    const env = buildDelegationSeedEnvelopes(
      "parent-conn",
      [
        dele({
          parent_tool_use_id: "pt-1",
          assistant_id: 3,
          assistant_name: "Reviewer",
        }),
      ],
      1
    )
    expect(env[0]).toMatchObject({
      assistant_id: 3,
      assistant_name: "Reviewer",
    })
  })

  it("passes the snapshot's task label + task id through to the seeded envelope", () => {
    const env = buildDelegationSeedEnvelopes(
      "parent-conn",
      [
        dele({
          parent_tool_use_id: "pt-1",
          task_preview: "执行 pnpm build",
          task_id: "task-uuid-3",
        }),
      ],
      1
    )
    expect(env[0]).toMatchObject({
      task_preview: "执行 pnpm build",
      task_id: "task-uuid-3",
    })
  })

  it("preserves order and emits one started envelope per delegation", () => {
    const env = buildDelegationSeedEnvelopes(
      "p",
      [
        dele({ parent_tool_use_id: "pt-a", child_conversation_id: 1 }),
        dele({ parent_tool_use_id: "pt-b", child_conversation_id: 2 }),
        dele({ parent_tool_use_id: "pt-c", child_conversation_id: 3 }),
      ],
      5
    )
    expect(env.map((e) => e.type)).toEqual([
      "delegation_started",
      "delegation_started",
      "delegation_started",
    ])
    expect(
      env.map((e) =>
        "parent_tool_use_id" in e ? e.parent_tool_use_id : undefined
      )
    ).toEqual(["pt-a", "pt-b", "pt-c"])
  })

  it("returns an empty array for no delegations", () => {
    expect(buildDelegationSeedEnvelopes("p", [], 0)).toEqual([])
  })

  // #3261：刷新后委托卡的计时要从委托真正开始的时候算。快照给的是已跑时长，
  // 换算成本机时钟上的开始时刻；旧版本的快照没有，就不带。
  describe("start time", () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it("turns the snapshot's elapsed time into a local start time", () => {
      vi.useFakeTimers()
      vi.setSystemTime(100_000)
      const env = buildDelegationSeedEnvelopes(
        "parent-conn",
        [dele({ parent_tool_use_id: "pt-1", elapsed_ms: 21_000 })],
        1
      )
      expect(env[0]).toMatchObject({ started_at_ms: 79_000 })
    })

    it("leaves the start time out when the snapshot has none", () => {
      const env = buildDelegationSeedEnvelopes(
        "parent-conn",
        [dele({ parent_tool_use_id: "pt-1" })],
        1
      )
      expect("started_at_ms" in env[0]!).toBe(false)
    })
  })
})
