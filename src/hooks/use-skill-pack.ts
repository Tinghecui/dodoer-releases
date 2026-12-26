"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import type { LucideIcon } from "lucide-react"

import { invalidateAgentSkillsCache } from "@/hooks/use-agent-skills"
import { useLatestCall } from "@/hooks/use-latest-call"
import { toErrorMessage } from "@/lib/app-error"
import { buildStatusMap, statusKey } from "@/lib/skill-links"
import type { ExpertInstallStatus, LinkOp, LinkOpResult } from "@/lib/types"

// 一套能按智能体开关的技能：四套内置的各一套，自己做的那些是第五套。
// 设置 → 技能 的两个标签共用。

export interface PackSkill {
  id: string
  name: string
  description: string
  icon: LucideIcon
  /** 能不能启用（办公技能要先同步；界面技能的名字被占了不行） */
  ready: boolean
  badge?: { label: string; tone: "amber" | "muted" }
  /** 用户改过，升级时把改过的那份挪成了备份（在「我自己的」里） */
  modified?: boolean
  /** 名字被用户自己的技能占着，那一个也在「我自己的」里 */
  nameTaken?: boolean
  order: number
}

export interface PackApi<T extends PackSkill = PackSkill> {
  list: () => Promise<T[]>
  statuses: () => Promise<ExpertInstallStatus[]>
  apply: (ops: LinkOp[]) => Promise<LinkOpResult[]>
  content: (skillId: string) => Promise<string>
}

export interface Pack<T extends PackSkill = PackSkill> {
  skills: T[]
  statuses: Map<string, ExpertInstallStatus>
  loading: boolean
  error: string | null
  /** 上一次没成的那几格，和后端说的原因 */
  failures: Map<string, string>
  pending: Set<string>
  reload: () => Promise<void>
  /** 发一批操作；一项失败其余照做。返回每一项的结果，接口整个失败时抛出 */
  run: (ops: LinkOp[]) => Promise<LinkOpResult[]>
  content: (skillId: string) => Promise<string>
}

export function useSkillPack<T extends PackSkill>(api: PackApi<T>): Pack<T> {
  const [skills, setSkills] = useState<T[]>([])
  const [statuses, setStatuses] = useState<Map<string, ExpertInstallStatus>>(
    () => new Map()
  )
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [failures, setFailures] = useState<Map<string, string>>(() => new Map())
  const [pending, setPending] = useState<Set<string>>(() => new Set())
  // 旧请求迟到不覆盖新的
  const beginLoad = useLatestCall()
  // 开关的状态有两处在读：刷新、每次拨完。后发的先到了，先发的就不要了，
  // 不然刚拨开的会显示回关着
  const askedRef = useRef(0)
  const shownRef = useRef(0)
  const beginStatuses = useCallback(() => {
    const asked = ++askedRef.current
    return (snapshot: ExpertInstallStatus[]) => {
      if (asked < shownRef.current) return
      shownRef.current = asked
      setStatuses(buildStatusMap(snapshot))
    }
  }, [])
  /** 拨完过几批：刷新的这会儿刚拨完、没成的那几格，标记要留着 */
  const runsRef = useRef(0)

  const reload = useCallback(async () => {
    const current = beginLoad()
    const showStatuses = beginStatuses()
    const runs = runsRef.current
    setLoading(true)
    setError(null)
    try {
      const [list, snapshot] = await Promise.all([api.list(), api.statuses()])
      if (!current()) return
      setSkills([...list].sort((a, b) => a.order - b.order))
      showStatuses(snapshot)
      if (runsRef.current === runs) setFailures(new Map())
    } catch (err) {
      if (!current()) return
      setError(toErrorMessage(err))
    } finally {
      if (current()) setLoading(false)
    }
  }, [api, beginLoad, beginStatuses])

  useEffect(() => {
    reload().catch((err: unknown) => {
      console.error("[useSkillPack] load failed:", err)
    })
  }, [reload])

  const run = useCallback(
    async (ops: LinkOp[]) => {
      if (ops.length === 0) return []
      const keys = ops.map((op) => statusKey(op.expertId, op.agentType))
      setPending((prev) => new Set([...prev, ...keys]))
      try {
        const results = await api.apply(ops)
        runsRef.current += 1
        setFailures((prev) => {
          const next = new Map(prev)
          for (const r of results) {
            const key = statusKey(r.expertId, r.agentType)
            if (r.ok) next.delete(key)
            else next.set(key, r.error ?? "")
          }
          return next
        })
        return results
      } finally {
        // 以磁盘上的为准（共用目录的连带效果、每一项的成败都在里面）
        const showStatuses = beginStatuses()
        try {
          showStatuses(await api.statuses())
        } catch (err) {
          console.warn("[useSkillPack] reconcile failed:", err)
        }
        for (const agentType of new Set(ops.map((op) => op.agentType))) {
          invalidateAgentSkillsCache(agentType)
        }
        setPending((prev) => {
          const next = new Set(prev)
          for (const key of keys) next.delete(key)
          return next
        })
      }
    },
    [api, beginStatuses]
  )

  return {
    skills,
    statuses,
    loading,
    error,
    failures,
    pending,
    reload,
    run,
    content: api.content,
  }
}
