import { describe, expect, it } from "vitest"

import zhCNMessages from "@/i18n/messages/zh-CN.json"
import zhTWMessages from "@/i18n/messages/zh-TW.json"

import { coworkText, coworkTextKeys } from "./i18n"

// #2985 第 3 行：中文界面里智能体统一叫「智能体」（繁体「智能體 / 智慧體」），
// 不再出现 Agent、Agents。产品名、命令名、路径、环境变量照旧保留原文。
const KEPT_NAMES = [
  /Claude Agent SDK/g,
  /Agent Client Protocol/g,
  /Gemini Enterprise Agent Platform/g,
  /AGENTS\.md/g,
  /cursor-agent/g,
  /grok agent/g,
  /\.agents\//g,
  /_AGENT/g,
  /coding-agent/g,
  /claude-agent-acp/g,
  /\/agent\//g,
  /Pi agent/g,
  /delegate_to_agent/g,
  /subagent/g,
  // 占位符 {agent}、{agents}
  /\{[^}]*\}/g,
]

// 这两处的 agent 不是界面上对智能体的叫法：Kiro 自己的「agent」配置、英文技能模板正文
const SKIPPED_KEYS = new Set([
  "AcpAgentSettings.kiro.configDescription",
  "SkillsSettings.templates.gemini",
])

function stillSaysAgent(value: string): boolean {
  let rest = value
  for (const name of KEPT_NAMES) rest = rest.replace(name, "")
  return /\b[Aa]gents?\b/.test(rest)
}

function offenders(messages: unknown): string[] {
  const found: string[] = []
  const walk = (node: unknown, path: string) => {
    if (typeof node === "string") {
      if (!SKIPPED_KEYS.has(path) && stillSaysAgent(node)) {
        found.push(`${path} = ${node}`)
      }
      return
    }
    if (node && typeof node === "object") {
      for (const [key, child] of Object.entries(node)) {
        walk(child, path ? `${path}.${key}` : key)
      }
    }
  }
  walk(messages, "")
  return found
}

describe("中文界面里智能体不再叫 Agent（#2985）", () => {
  it("zh-CN 语言文件的显示值", () => {
    expect(offenders(zhCNMessages)).toEqual([])
  })

  it("zh-TW 语言文件的显示值", () => {
    expect(offenders(zhTWMessages)).toEqual([])
  })

  it("Cowork 层的简体、繁体文案", () => {
    for (const locale of ["zh-CN", "zh-TW"]) {
      const bad = coworkTextKeys()
        .map((key) => `${locale}.${key} = ${coworkText(locale, key)}`)
        .filter((line) => stillSaysAgent(line.split(" = ")[1]))
      expect(bad).toEqual([])
    }
  })

  it("产品名照旧保留", () => {
    for (const messages of [zhCNMessages, zhTWMessages]) {
      const all = JSON.stringify(messages)
      expect(all).toContain("Gemini Enterprise Agent Platform")
      expect(all).toContain("Agent Client Protocol")
    }
  })
})
