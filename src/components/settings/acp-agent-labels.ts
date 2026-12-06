import type { useTranslations } from "next-intl"

import {
  isCustomAgentType,
  type AgentType,
  type CheckStatus,
} from "@/lib/types"

// 智能体设置页上自己写的几处文字（检测状态、智能体简介）按界面语言显示（#2456）。
// 抽成纯函数，方便不渲染整页就能测。

export type AgentLabelTranslator = ReturnType<
  typeof useTranslations<"AcpAgentSettings">
>

/** 简介的 key 由智能体类型拼出来，类型系统认不出，用宽松的签名取。 */
interface LooseTranslator {
  (key: string): string
  has(key: string): boolean
}

/** 检测状态（列表徽章和每一项检查的右上角）：检测中 / 通过 / 失败 / 有警告 / 未检测。 */
export function agentCheckStatusLabel(
  status: CheckStatus | "unchecked" | "checking",
  t: AgentLabelTranslator
): string {
  return t(`status.${status}`)
}

/**
 * 智能体简介：内置智能体按类型取本地化文案，没有翻译的（自定义智能体、
 * 新加还没补翻译的）回退到注册表给的英文原文。
 */
export function agentDescriptionLabel(
  agent: { agent_type: AgentType; description: string },
  t: AgentLabelTranslator
): string {
  if (isCustomAgentType(agent.agent_type)) return agent.description
  const loose = t as unknown as LooseTranslator
  const key = `descriptions.${agent.agent_type}`
  return loose.has(key) ? loose(key) : agent.description
}
