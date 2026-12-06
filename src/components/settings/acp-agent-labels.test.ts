import { createTranslator } from "next-intl"
import { describe, expect, it } from "vitest"

import en from "@/i18n/messages/en.json"
import zhCN from "@/i18n/messages/zh-CN.json"

import {
  agentCheckStatusLabel,
  agentDescriptionLabel,
  type AgentLabelTranslator,
} from "./acp-agent-labels"

function translator(
  locale: "en" | "zh-CN",
  messages: typeof en | typeof zhCN
): AgentLabelTranslator {
  return createTranslator({
    locale,
    messages,
    namespace: "AcpAgentSettings",
  }) as unknown as AgentLabelTranslator
}

describe("智能体设置页的状态徽章按界面语言显示（#2456）", () => {
  const zh = translator("zh-CN", zhCN)

  it("中文下不出现 Checking / PASS / FAIL / WARN", () => {
    const labels = (
      ["checking", "pass", "fail", "warn", "unchecked"] as const
    ).map((s) => agentCheckStatusLabel(s, zh))
    expect(labels).toEqual(["检测中", "通过", "失败", "有警告", "未检测"])
  })

  it("英文下仍是英文", () => {
    const enT = translator("en", en)
    expect(agentCheckStatusLabel("checking", enT)).toBe("Checking")
    expect(agentCheckStatusLabel("pass", enT)).toBe("Pass")
  })
})

describe("智能体简介按界面语言显示（#2456）", () => {
  const zh = translator("zh-CN", zhCN)

  it("内置智能体显示中文简介", () => {
    expect(
      agentDescriptionLabel(
        {
          agent_type: "claude_code",
          description: "ACP wrapper for Anthropic's Claude",
        },
        zh
      )
    ).not.toMatch(/ACP wrapper/)
  })

  it("自定义智能体、没翻译的类型回退到原文", () => {
    expect(
      agentDescriptionLabel(
        { agent_type: "custom:demo-agent", description: "Demo agent" },
        zh
      )
    ).toBe("Demo agent")
    expect(
      agentDescriptionLabel(
        { agent_type: "not_a_builtin", description: "Something" },
        zh
      )
    ).toBe("Something")
  })
})
