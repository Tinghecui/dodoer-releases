import { describe, expect, it } from "vitest"

import {
  buildStatusMap,
  computeLinkDelta,
  skillSwitchState,
  skillToggleOps,
} from "@/lib/skill-links"
import type { ExpertInstallStatus, ExpertLinkState } from "@/lib/types"

function status(
  expertId: string,
  agentType: string,
  state: ExpertLinkState
): ExpertInstallStatus {
  return {
    expertId,
    agentType,
    state,
    linkPath: `/home/u/.${agentType}/skills/${expertId}`,
    targetPath: null,
    expectedTargetPath: "",
    copyMode: false,
  }
}

const AGENTS = ["claude_code", "codex", "grok"]
const ready = () => true

describe("一行的开关", () => {
  it("全开、半开（n / m）、全关", () => {
    const map = buildStatusMap([
      status("a", "claude_code", "linked_to_codeg"),
      status("a", "codex", "linked_to_codeg"),
      status("a", "grok", "linked_to_codeg"),
      status("b", "claude_code", "linked_to_codeg"),
      status("b", "codex", "linked_to_codeg"),
      status("b", "grok", "not_linked"),
    ])
    expect(skillSwitchState("a", AGENTS, map)).toMatchObject({ mode: "on" })
    expect(skillSwitchState("b", AGENTS, map)).toEqual({
      enabled: 2,
      total: 3,
      mode: "partial",
      problem: false,
    })
    expect(skillSwitchState("c", AGENTS, map)).toMatchObject({
      enabled: 0,
      mode: "off",
    })
  })

  it("没装的智能体上的旧链接不算进这一行", () => {
    const map = buildStatusMap([status("a", "cline", "linked_to_codeg")])
    expect(skillSwitchState("a", AGENTS, map)).toMatchObject({
      enabled: 0,
      mode: "off",
    })
  })

  it("被占住、指向别处、链接失效都标出来", () => {
    for (const state of [
      "blocked_by_real_directory",
      "linked_elsewhere",
      "broken",
    ] as const) {
      const map = buildStatusMap([status("a", "grok", state)])
      expect(skillSwitchState("a", AGENTS, map).problem).toBe(true)
    }
  })
})

describe("点开关发什么", () => {
  it("只对在用的智能体发启用，跳过被占住的", () => {
    const map = buildStatusMap([
      status("a", "claude_code", "linked_to_codeg"),
      status("a", "grok", "blocked_by_real_directory"),
      status("a", "cline", "not_linked"),
    ])
    expect(skillToggleOps(["a"], AGENTS, map, ready)).toEqual([
      { expertId: "a", agentType: "codex", enable: true },
    ])
  })

  it("失效的链接（我们自己的）和没开的一样补上；补好以后能关", () => {
    const at = (state: ExpertLinkState) =>
      buildStatusMap([
        status("a", "claude_code", "linked_to_codeg"),
        status("a", "codex", "linked_to_codeg"),
        status("a", "grok", state),
      ])
    expect(skillToggleOps(["a"], AGENTS, at("broken"), ready)).toEqual([
      { expertId: "a", agentType: "grok", enable: true },
    ])
    // 别人的链接不管目标还在不在，都是「指向别处」：不去动它，点一下就关
    expect(
      skillToggleOps(["a"], AGENTS, at("linked_elsewhere"), ready).map(
        (op) => op.enable
      )
    ).toEqual([false, false])
  })

  it("全开着：关掉", () => {
    const map = buildStatusMap(
      AGENTS.map((agent) => status("a", agent, "linked_to_codeg"))
    )
    expect(skillToggleOps(["a"], AGENTS, map, ready)).toEqual(
      AGENTS.map((agentType) => ({ expertId: "a", agentType, enable: false }))
    )
  })

  it("剩下的都被占住、没有能再开的：把开着的关掉", () => {
    const map = buildStatusMap([
      status("a", "claude_code", "linked_to_codeg"),
      status("a", "codex", "linked_to_codeg"),
      status("a", "grok", "blocked_by_real_directory"),
    ])
    expect(skillToggleOps(["a"], AGENTS, map, ready)).toEqual([
      { expertId: "a", agentType: "claude_code", enable: false },
      { expertId: "a", agentType: "codex", enable: false },
    ])
  })

  it("还没就绪的技能（办公技能没同步）不发启用", () => {
    expect(skillToggleOps(["a"], AGENTS, new Map(), () => false)).toEqual([])
  })

  it("整组：有没开全的就把剩下的开上", () => {
    const map = buildStatusMap(
      AGENTS.map((agent) => status("a", agent, "linked_to_codeg"))
    )
    const ops = skillToggleOps(["a", "b"], AGENTS, map, ready)
    expect(ops).toHaveLength(3)
    expect(ops.every((op) => op.expertId === "b" && op.enable)).toBe(true)
  })
})

describe("一批操作里只发真的要变的", () => {
  const map = (...list: ExpertInstallStatus[]) => buildStatusMap(list)
  const at = (skillId: string, agentType: string) => ({ skillId, agentType })

  it("启用：已经开着的不发", () => {
    const statuses = map(
      status("a", "claude_code", "linked_to_codeg"),
      status("a", "codex", "not_linked")
    )
    expect(
      computeLinkDelta(
        [at("a", "claude_code"), at("a", "codex")],
        true,
        statuses,
        ready
      )
    ).toEqual([{ expertId: "a", agentType: "codex", enable: true }])
    expect(
      computeLinkDelta([at("a", "claude_code")], true, statuses, ready)
    ).toEqual([])
  })

  it("启用：没就绪的、被占住的、指向别处的都跳过；重复的只发一次", () => {
    const statuses = map(
      status("ok", "codex", "not_linked"),
      status("blocked", "codex", "blocked_by_real_directory"),
      status("foreign", "codex", "linked_elsewhere")
    )
    expect(
      computeLinkDelta(
        ["ok", "ok", "blocked", "foreign", "unsynced"].map((id) =>
          at(id, "codex")
        ),
        true,
        statuses,
        (id) => id !== "unsynced"
      )
    ).toEqual([{ expertId: "ok", agentType: "codex", enable: true }])
  })

  it("停用：只发现在开着的，没就绪的也能关", () => {
    const statuses = map(
      status("a", "claude_code", "linked_to_codeg"),
      status("a", "codex", "not_linked"),
      status("a", "grok", "blocked_by_real_directory")
    )
    expect(
      computeLinkDelta(
        AGENTS.map((agentType) => at("a", agentType)),
        false,
        statuses,
        () => false
      )
    ).toEqual([{ expertId: "a", agentType: "claude_code", enable: false }])
  })
})
