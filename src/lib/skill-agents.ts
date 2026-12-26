// 技能的开关作用在哪些智能体上、启用以后什么时候生效，只有这一处说了算。
// 首页带锁的卡片、输入框「+」菜单和设置 → 技能都问这里。

import {
  agentInstallStatus,
  type AgentInstallFacts,
} from "@/lib/agent-install-state"
import { piUsesCustomAgentDir } from "@/lib/pi-config"
import type { AcpAgentInfo, AgentType } from "@/lib/types"

/**
 * 启用一个技能以后，智能体什么时候认得它：
 * - `new_session`：只有之后新开的会话认，已经开着的不认；
 * - `live`：开着的会话也认。
 */
export type SkillPickup = "new_session" | "live"

/**
 * 实测表（docs 里的方案第九节）。没测过的按 `new_session` 处理，测了再改
 * 这一张表，别处不写死。
 * - claude_code：2026-12-24 实测，开着的会话不更新命令列表。
 * - codex、grok：没测（当时没有可用的账户），先按同样处理。
 */
export const SKILL_PICKUP: Readonly<Partial<Record<AgentType, SkillPickup>>> = {
  claude_code: "new_session",
  codex: "new_session",
  grok: "new_session",
}

export function skillPickupFor(
  agentType: AgentType | null | undefined,
  table: Readonly<Partial<Record<AgentType, SkillPickup>>> = SKILL_PICKUP
): SkillPickup {
  return (agentType && table[agentType]) || "new_session"
}

/** CoTeam 管不管这个智能体的技能目录：有技能目录，而且不是用自定义目录的 pi */
export function isSkillManagedAgent(agent: AcpAgentInfo): boolean {
  return agent.skills_capable && !piUsesCustomAgentDir(agent)
}

/**
 * 「在用的智能体」：技能开关默认作用的那几个。装没装用
 * `agentInstallStatus`（和设置 → 智能体的分组同一个说法），再加上
 * 「CoTeam 管它的技能目录」。
 */
export function isSkillAgentInUse(
  agent: AcpAgentInfo,
  facts: AgentInstallFacts = {}
): boolean {
  return (
    isSkillManagedAgent(agent) &&
    agentInstallStatus(agent, facts) === "installed"
  )
}

/** 按「在用的」和「其他」分开，组内顺序不变；不归 CoTeam 管的两边都不进 */
export function splitSkillAgents(
  agents: readonly AcpAgentInfo[],
  sessionAgentTypes: ReadonlySet<AgentType> = new Set()
): { inUse: AcpAgentInfo[]; others: AcpAgentInfo[] } {
  const inUse: AcpAgentInfo[] = []
  const others: AcpAgentInfo[] = []
  for (const agent of agents) {
    if (!isSkillManagedAgent(agent)) continue
    const facts = { hasSession: sessionAgentTypes.has(agent.agent_type) }
    ;(isSkillAgentInUse(agent, facts) ? inUse : others).push(agent)
  }
  return { inUse, others }
}
