"use client"

import { useCallback, useEffect, useMemo, useState } from "react"

import { useLatestCall } from "@/hooks/use-latest-call"
import {
  acpListAgentSkills,
  acpListAgents,
  acpListConnections,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { splitSkillAgents } from "@/lib/skill-agents"
import type { AcpAgentInfo, AgentType } from "@/lib/types"

export interface SkillAgents {
  /** 技能开关默认作用的那几个 */
  inUse: AcpAgentInfo[]
  others: AcpAgentInfo[]
  inUseTypes: AgentType[]
  /** Claude Code 的配置目录不能用时后端给的说明：它的技能目录这时不归这里管 */
  claudeNote: string | null
  loading: boolean
  error: string | null
  reload: () => Promise<void>
}

/** 设置 → 技能 两个标签共用：哪些智能体在用、哪些没装 */
export function useSkillAgents(): SkillAgents {
  const [agents, setAgents] = useState<AcpAgentInfo[]>([])
  const [sessionAgents, setSessionAgents] = useState<ReadonlySet<AgentType>>(
    () => new Set()
  )
  const [error, setError] = useState<string | null>(null)
  const [claudeNote, setClaudeNote] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const beginLoad = useLatestCall()

  const reload = useCallback(async () => {
    const current = beginLoad()
    try {
      const [list, connections, claude] = await Promise.all([
        acpListAgents(),
        Promise.resolve()
          .then(() => acpListConnections())
          .catch(() => []),
        Promise.resolve()
          .then(() => acpListAgentSkills({ agentType: "claude_code" }))
          .catch(() => null),
      ])
      if (!current()) return
      setAgents(list)
      setSessionAgents(
        new Set(
          (Array.isArray(connections) ? connections : []).map(
            (c) => c.agent_type
          )
        )
      )
      setClaudeNote(claude?.message ?? null)
      setError(null)
    } catch (err) {
      if (current()) setError(toErrorMessage(err))
    } finally {
      if (current()) setLoading(false)
    }
  }, [beginLoad])

  useEffect(() => {
    // 推到下一拍：读回来以后才写状态，不在 effect 里同步写
    void Promise.resolve().then(reload)
  }, [reload])

  const { inUse, others } = useMemo(() => {
    const managed = claudeNote
      ? agents.filter((a) => a.agent_type !== "claude_code")
      : agents
    return splitSkillAgents(managed, sessionAgents)
  }, [agents, sessionAgents, claudeNote])
  const inUseTypes = useMemo(() => inUse.map((a) => a.agent_type), [inUse])

  return { inUse, others, inUseTypes, claudeNote, loading, error, reload }
}
