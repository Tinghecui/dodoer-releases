// 智能体「没装」是什么意思，只有这一处说了算（设置页体检第 7 条）。
// 首页智能体那一排的橙点、设置 → 智能体列表里的「没装」和「可以添加的
// 智能体」那一组，问的都是这里，免得同一个智能体在两处说法不一样。

import type { AcpAgentInfo } from "@/lib/types"

/** 没装：读不到本机版本。不是出错，装一下就好。 */
export function isAgentNotInstalled(
  agent: Pick<AcpAgentInfo, "installed_version">
): boolean {
  return !agent.installed_version
}

/**
 * 预检里有没有「其实装着」的证据：有的智能体装了但读不出版本号，这时系统
 * 命令找得到（`system_cli`）或程序包已经在本机（`binary_cached`）就不算没装。
 */
export function hasInstallEvidence(
  checks: readonly { check_id: string; status: string }[] | null | undefined
): boolean {
  return (checks ?? []).some(
    (check) =>
      (check.check_id === "system_cli" || check.check_id === "binary_cached") &&
      check.status === "pass"
  )
}

/**
 * 这个平台没有它的程序包：装不了，不是「没装」。只有按平台发程序包（binary）
 * 和走 npx 的会这样；uvx 哪儿都能跑，缺的是 uv，装得上。
 */
export function isAgentPlatformUnsupported(
  agent: Partial<Pick<AcpAgentInfo, "available" | "distribution_type">>
): boolean {
  return (
    agent.available === false &&
    (agent.distribution_type === "binary" || agent.distribution_type === "npx")
  )
}

/**
 * 一个智能体装没装，只有这一个说法：列表的分组、行上的徽标和橙点、首页的橙点
 * 都拿它的结果，不各判各的。
 * - `installed`：读得到版本；或者预检说装着；或者启用着而且现在有会话连着
 *   （读不出版本、但确实在跑）。
 * - `unsupported`：这个平台用不了，没有可装的东西。
 * - `not_installed`：没装，装一下就好。
 */
export type AgentInstallStatus = "installed" | "not_installed" | "unsupported"

export interface AgentInstallFacts {
  /** 预检里有「其实装着」的证据（`hasInstallEvidence`） */
  evidence?: boolean
  /** 现在有会话连着这个智能体 */
  hasSession?: boolean
}

export function agentInstallStatus(
  agent: Pick<AcpAgentInfo, "installed_version" | "enabled"> &
    Partial<Pick<AcpAgentInfo, "available" | "distribution_type">>,
  facts: AgentInstallFacts = {}
): AgentInstallStatus {
  if (!isAgentNotInstalled(agent) || facts.evidence) return "installed"
  if (agent.enabled && facts.hasSession) return "installed"
  return isAgentPlatformUnsupported(agent) ? "unsupported" : "not_installed"
}

/** 设置页列表里的两组：在用的放上面，没装的收进「可以添加的智能体」 */
export type AgentListGroup = "in_use" | "addable"

/** 在用的 = 装着的（`agentInstallStatus`）；其余放进「可以添加的智能体」。 */
export function agentListGroup(
  agent: Parameters<typeof agentInstallStatus>[0],
  facts: AgentInstallFacts = {}
): AgentListGroup {
  return agentInstallStatus(agent, facts) === "installed" ? "in_use" : "addable"
}

/** 按组分开，组内顺序不变 */
export function splitAgentList<T>(
  agents: readonly T[],
  groupOf: (agent: T) => AgentListGroup
): { inUse: T[]; addable: T[] } {
  const inUse: T[] = []
  const addable: T[] = []
  for (const agent of agents) {
    ;(groupOf(agent) === "in_use" ? inUse : addable).push(agent)
  }
  return { inUse, addable }
}
