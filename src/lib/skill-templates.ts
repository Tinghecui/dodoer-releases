// 新建技能时的模板。放进文件夹的按智能体给（三个有自己写法的，别的用通用的），
// 放进中央目录的不分智能体。内容是给智能体看的英文，十种语言都一样，所以不放
// 在文案文件里。

import { defaultCustomSkillTemplate } from "@/lib/skill-frontmatter"
import type { AgentType } from "@/lib/types"

const GEMINI = `---
name: example-skill
description: Describe when this skill should be used.
---

# Skill Name

Instructions for the agent when this skill is active.

## Workflow

1. Add actionable step one.
2. Add actionable step two.
`

const OPEN_CODE = `---
name: example-skill
description: Describe when this skill should be used.
---

# Purpose

Describe what this skill helps with.

# Steps

1. Add actionable step one.
2. Add actionable step two.
`

const OPEN_CLAW = `---
name: example-skill
description: Describe when this skill should be used.
user-invocable: true
disable-model-invocation: false
---

# Purpose

Describe what this skill helps with.

# Instructions

1. Add actionable instruction one.
2. Add actionable instruction two.
`

const ANY_AGENT = `---
name: example-skill
description: Describe when this skill should be used.
---

# Skill: example-skill

## When to use

- Describe trigger conditions.

## Instructions

1. Add actionable instruction one.
2. Add actionable instruction two.
`

/** `agentType` 给 null 是放进中央目录的 */
export function newSkillTemplate(agentType: AgentType | null): string {
  switch (agentType) {
    case null:
      return defaultCustomSkillTemplate()
    case "gemini":
      return GEMINI
    case "open_code":
      return OPEN_CODE
    case "open_claw":
      return OPEN_CLAW
    default:
      return ANY_AGENT
  }
}
