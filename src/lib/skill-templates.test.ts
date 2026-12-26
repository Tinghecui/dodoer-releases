import { describe, expect, it } from "vitest"

import { parseYamlFrontMatter } from "./skill-frontmatter"
import { newSkillTemplate } from "./skill-templates"
import type { AgentType } from "./types"

describe("新建技能的模板", () => {
  it.each([
    ["gemini", "Instructions for the agent when this skill is active."],
    ["open_code", "Describe what this skill helps with."],
    ["open_claw", "user-invocable: true"],
    ["codex", "## When to use"],
    ["custom:my-agent", "## When to use"],
  ] as [AgentType, string][])("%s 有自己的写法", (agentType, text) => {
    expect(newSkillTemplate(agentType)).toContain(text)
  })

  it("每一份开头都有 name 和 description", () => {
    for (const agentType of [null, "gemini", "open_code", "open_claw", "pi"]) {
      const { fields } = parseYamlFrontMatter(
        newSkillTemplate(agentType as AgentType | null)
      )
      expect(fields.map((f) => f.key)).toEqual(
        expect.arrayContaining(["name", "description"])
      )
    }
  })
})
