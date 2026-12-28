import { describe, expect, it } from "vitest"

import {
  SKILL_PICKUP,
  skillPickupFor,
  splitSkillAgents,
} from "@/lib/skill-agents"
import type { AcpAgentInfo } from "@/lib/types"

function agent(over: Partial<AcpAgentInfo>): AcpAgentInfo {
  return {
    agent_type: "claude_code",
    enabled: true,
    available: true,
    installed_version: "1.0.0",
    skills_capable: true,
    env: {},
    ...over,
  } as AcpAgentInfo
}

describe("技能开关作用在哪些智能体上", () => {
  it("装着的进「在用的」，没装的进「其他」", () => {
    const { inUse, others } = splitSkillAgents([
      agent({ agent_type: "claude_code" }),
      agent({ agent_type: "codex", installed_version: null }),
    ])
    expect(inUse.map((a) => a.agent_type)).toEqual(["claude_code"])
    expect(others.map((a) => a.agent_type)).toEqual(["codex"])
  })

  it("读不出版本但有会话在用，也算在用的", () => {
    const { inUse } = splitSkillAgents(
      [agent({ agent_type: "grok", installed_version: null })],
      new Set(["grok"])
    )
    expect(inUse.map((a) => a.agent_type)).toEqual(["grok"])
  })

  it("没有技能目录的、用自定义目录的 pi，两边都不进", () => {
    const { inUse, others } = splitSkillAgents([
      agent({ agent_type: "gemini", skills_capable: false }),
      agent({
        agent_type: "pi",
        env: { PI_CODING_AGENT_DIR: "/somewhere/pi" },
      }),
      agent({ agent_type: "pi" }),
    ])
    expect(inUse.map((a) => a.agent_type)).toEqual(["pi"])
    expect(others).toEqual([])
  })
})

describe("启用以后什么时候生效", () => {
  it("Claude Code 实测只有新会话认；Codex、Grok 没测，先按同样处理", () => {
    expect(SKILL_PICKUP.claude_code).toBe("new_session")
    expect(skillPickupFor("codex")).toBe("new_session")
    expect(skillPickupFor("grok")).toBe("new_session")
  })

  it("表里没有的按只有新会话认处理；表里写了开着也认的照表来", () => {
    expect(skillPickupFor("cline")).toBe("new_session")
    expect(skillPickupFor(null)).toBe("new_session")
    expect(skillPickupFor("codex", { codex: "live" })).toBe("live")
  })
})
