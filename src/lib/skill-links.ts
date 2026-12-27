// 技能链接状态上的纯计算：一行（一个技能）在「在用的智能体」上是开、半开还是
// 关，点开关该发哪些操作。设置 → 技能 的两个标签共用。

import type { AgentType, ExpertInstallStatus, LinkOp } from "@/lib/types"

export function statusKey(skillId: string, agentType: AgentType): string {
  return `${skillId}:${agentType}`
}

export function buildStatusMap(
  list: ExpertInstallStatus[]
): Map<string, ExpertInstallStatus> {
  const map = new Map<string, ExpertInstallStatus>()
  for (const s of list) map.set(statusKey(s.expertId, s.agentType), s)
  return map
}

export function isLinkEnabled(
  status: ExpertInstallStatus | undefined
): boolean {
  return status?.state === "linked_to_codeg"
}

/** 启用不了：同名的真文件夹，或者指向别处的链接占着位置 */
export function isLinkBlocked(
  status: ExpertInstallStatus | undefined
): boolean {
  return (
    status?.state === "blocked_by_real_directory" ||
    status?.state === "linked_elsewhere"
  )
}

/** 这一格有没有要人处理的情况（被占住、指向别处、链接失效） */
export function isLinkProblem(
  status: ExpertInstallStatus | undefined
): boolean {
  return isLinkBlocked(status) || status?.state === "broken"
}

export interface DeltaTarget {
  skillId: string
  agentType: AgentType
}

/**
 * Minimal set of ops to move `targets` to `enable`. Cells already in the target
 * state are skipped; when enabling, not-ready skills and blocked cells are
 * skipped (they can't be linked). Disabling only emits currently-enabled cells.
 * Returns `[]` when nothing needs to change (the caller must not call the
 * backend for an empty delta).
 */
export function computeLinkDelta(
  targets: DeltaTarget[],
  enable: boolean,
  statuses: Map<string, ExpertInstallStatus>,
  isSkillEnableable: (skillId: string) => boolean
): LinkOp[] {
  const ops: LinkOp[] = []
  const seen = new Set<string>()
  for (const { skillId, agentType } of targets) {
    const key = statusKey(skillId, agentType)
    if (seen.has(key)) continue
    seen.add(key)
    const status = statuses.get(key)
    if (enable === isLinkEnabled(status)) continue
    if (enable) {
      if (!isSkillEnableable(skillId)) continue
      if (isLinkBlocked(status)) continue
    }
    ops.push({ expertId: skillId, agentType, enable })
  }
  return ops
}

export type SwitchMode = "on" | "partial" | "off"

export interface SkillSwitchState {
  /** 在用的智能体里开着的个数 */
  enabled: number
  /** 在用的智能体个数 */
  total: number
  mode: SwitchMode
  /** 有在用的智能体那一格要人处理 */
  problem: boolean
}

export function skillSwitchState(
  skillId: string,
  agentTypes: readonly AgentType[],
  statuses: Map<string, ExpertInstallStatus>
): SkillSwitchState {
  let enabled = 0
  let problem = false
  for (const agentType of agentTypes) {
    const status = statuses.get(statusKey(skillId, agentType))
    if (isLinkEnabled(status)) enabled += 1
    if (isLinkProblem(status)) problem = true
  }
  const total = agentTypes.length
  const mode: SwitchMode =
    total > 0 && enabled === total ? "on" : enabled > 0 ? "partial" : "off"
  return { enabled, total, mode, problem }
}

/**
 * 点一行的开关：还有能开的就把它们开上（被占住的跳过）；已经没有能再开的了
 * （全开着，或者剩下的都被占住）就把开着的关掉。
 */
export function skillToggleOps(
  skillIds: readonly string[],
  agentTypes: readonly AgentType[],
  statuses: Map<string, ExpertInstallStatus>,
  isSkillEnableable: (skillId: string) => boolean
): LinkOp[] {
  const targets = skillIds.flatMap((skillId) =>
    agentTypes.map((agentType) => ({ skillId, agentType }))
  )
  const enable = computeLinkDelta(targets, true, statuses, isSkillEnableable)
  return enable.length > 0
    ? enable
    : computeLinkDelta(targets, false, statuses, isSkillEnableable)
}
