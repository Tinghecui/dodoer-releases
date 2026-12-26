"use client"

// 首页带锁的卡片、输入框「+」菜单里带锁的项：点一下先启用，再照常使用。
// 两处共用这一个钩子，规则只写一遍。

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { useLocale, useTranslations } from "next-intl"
import { toast } from "sonner"

import {
  acpListAgents,
  acpListConnections,
  expertsApplyLinks,
  officecliSkillApplyLinks,
  openSettingsWindow,
  scienceApplyLinks,
  type SettingsSection,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { getAgentLabel } from "@/lib/custom-agents"
import { joinNames } from "@/lib/join-names"
import { skillPickupFor, splitSkillAgents } from "@/lib/skill-agents"
import { invalidateAgentSkillsCache } from "@/hooks/use-agent-skills"
import { useSkillFailureText } from "@/hooks/use-skill-failure-text"
import {
  peekEnabledSkillSnapshot,
  refreshEnabledSkillSnapshot,
} from "@/hooks/use-enabled-skill-ids"
import type { AgentType, LinkOp, LinkOpResult } from "@/lib/types"

/** 首页和「+」菜单里能一键启用的三套内置技能 */
export type QuickSkillPack = "experts" | "science" | "office"

// 写成函数：模块加载时不去碰这几个接口（有的宿主测试只顶替了一部分接口）
function applyLinks(
  pack: QuickSkillPack,
  ops: LinkOp[]
): Promise<LinkOpResult[]> {
  switch (pack) {
    case "science":
      return scienceApplyLinks(ops)
    case "office":
      return officecliSkillApplyLinks(ops)
    default:
      return expertsApplyLinks(ops)
  }
}

/** 「去处理」打开的设置页 */
const FIX_SECTION: Record<QuickSkillPack, SettingsSection> = {
  experts: "experts",
  science: "science",
  office: "office-tools",
}

/**
 * 输入框所在的会话。只有「只认新会话」的智能体用得到：
 * - `fresh`：这个会话还没发过消息（首页那个），重连一次不丢东西；
 * - `reconnect`：断开再连上，让智能体重新读技能目录。草稿在输入框里，不受影响。
 */
export interface SkillSessionControl {
  fresh: boolean
  reconnect: () => Promise<void>
}

const SkillSessionContext = createContext<SkillSessionControl | null>(null)

export function SkillSessionProvider({
  value,
  children,
}: {
  value: SkillSessionControl | null
  children: ReactNode
}) {
  return (
    <SkillSessionContext.Provider value={value}>
      {children}
    </SkillSessionContext.Provider>
  )
}

export interface SkillQuickEnable {
  /** 正在启用的技能（卡片上转圈） */
  pendingId: string | null
  /**
   * 启用 `skill`，成功后调 `apply` 把它放进输入框；点「撤销」时再调 `takeBack`
   * 把它拿出来。先开当前这个智能体，成了才给别的在用的也开：当前这个开不了时
   * 哪儿都没动，给「去处理」。启用的这会儿换了智能体、消息发出去了的，只启用、
   * 不放进输入框。
   */
  enableThenUse: (
    pack: QuickSkillPack,
    skill: { id: string; label: string },
    apply: () => void,
    takeBack: () => void
  ) => Promise<void>
}

export function useSkillQuickEnable(
  agentType: AgentType | null,
  logLabel = "SkillQuickEnable"
): SkillQuickEnable {
  const t = useTranslations("Folder.chat.welcomePanel.quickActions.enable")
  const session = useContext(SkillSessionContext)
  const locale = useLocale()
  const failureText = useSkillFailureText()
  const [pendingId, setPendingId] = useState<string | null>(null)
  const busyRef = useRef(false)
  // 此刻输入框是给哪个智能体用的；这一处已经收起来了是 null
  const hereRef = useRef<AgentType | null>(null)
  useEffect(() => {
    hereRef.current = agentType
    return () => {
      hereRef.current = null
    }
  }, [agentType])

  const enableThenUse = useCallback(
    async (
      pack: QuickSkillPack,
      skill: { id: string; label: string },
      apply: () => void,
      takeBack: () => void
    ) => {
      if (!agentType || busyRef.current) return
      busyRef.current = true
      setPendingId(skill.id)
      const openFix = () => {
        void openSettingsWindow(FIX_SECTION[pack], { skill: skill.id }).catch(
          (err: unknown) =>
            console.error(`[${logLabel}] failed to open settings:`, err)
        )
      }
      const fail = (detail?: string | null) => {
        toast.error(t("failed", { skill: skill.label }), {
          description: failureText(detail),
          action: { label: t("fix"), onClick: openFix },
        })
      }
      try {
        // 「读不出版本但有会话在用」也算在用的；问不到连接就当没有
        const sessionAgents = await Promise.resolve()
          .then(() => acpListConnections())
          .then(
            (list) =>
              new Set(
                (Array.isArray(list) ? list : []).map((c) => c.agent_type)
              )
          )
          .catch(() => new Set<AgentType>())
        // 点的时候现问一次智能体列表；问不到就只给当前这个开
        const agents = await Promise.resolve()
          .then(() => acpListAgents())
          .then((list) => (Array.isArray(list) ? list : []))
          .catch(() => [])
        const targets = new Set<AgentType>(
          splitSkillAgents(agents, sessionAgents).inUse.map((a) => a.agent_type)
        )
        targets.delete(agentType)
        // 已经开着的不再发：撤销时只拿掉这次新放的链接，原来开着的不动。上次读
        // 的状态可能是旧的，先重读
        await refreshEnabledSkillSnapshot()
        const already = new Set(
          (peekEnabledSkillSnapshot() ?? [])
            .filter(
              (s) => s.expertId === skill.id && s.state === "linked_to_codeg"
            )
            .map((s) => s.agentType)
        )
        /** 没开着的开上；每一个的结果都有，接口整个失败的算每一个都没成 */
        const enable = async (
          agentTypes: AgentType[]
        ): Promise<{ agentType: AgentType; error: string | null }[]> => {
          const ops: LinkOp[] = agentTypes
            .filter((target) => !already.has(target))
            .map((target) => ({
              expertId: skill.id,
              agentType: target,
              enable: true,
            }))
          if (ops.length === 0) return []
          let results: LinkOpResult[] = []
          let broken = ""
          try {
            results = await applyLinks(pack, ops)
          } catch (err) {
            broken = toErrorMessage(err)
          }
          return ops.map((op) => {
            const result = results.find((r) => r.agentType === op.agentType)
            return {
              agentType: op.agentType,
              error: result?.ok ? null : (result?.error ?? broken),
            }
          })
        }

        const mine = await enable([agentType])
        const blocked = mine.find((r) => r.error !== null)
        const others = blocked ? [] : await enable([...targets])
        const done = [...mine, ...others]
          .filter((r) => r.error === null)
          .map((r) => r.agentType)
        for (const touched of done) invalidateAgentSkillsCache(touched)
        // 不等窗口重新获得焦点，锁马上跟着变
        await refreshEnabledSkillSnapshot()
        if (blocked) {
          fail(blocked.error)
          return
        }

        const newSessionOnly = skillPickupFor(agentType) === "new_session"
        const stale = newSessionOnly && session != null && !session.fresh
        if (newSessionOnly && session?.fresh) {
          // 这个会话是启用之前连上的：重连一次，智能体才认得刚启用的技能
          await session.reconnect().catch((err: unknown) => {
            console.error(`[${logLabel}] reconnect after enable failed:`, err)
          })
        }
        // 已经聊着的会话不去动它，也不放一个它不认识的技能进去
        const put = !stale && hereRef.current === agentType
        if (put) apply()

        // 别的智能体没成的也说一声，原因一样的写在一起
        const failedBy = new Map<string, AgentType[]>()
        for (const r of others) {
          if (r.error === null) continue
          const reason = failureText(r.error)
          failedBy.set(reason, [...(failedBy.get(reason) ?? []), r.agentType])
        }
        const notes = Array.from(failedBy, ([reason, agentTypes]) =>
          t("othersFailed", {
            agents: joinNames(agentTypes.map(getAgentLabel), locale),
            reason,
          })
        )
        if (stale) notes.unshift(t("newSessionOnly"))

        toast.success(t("done", { skill: skill.label }), {
          description: notes.length > 0 ? notes.join("\n") : undefined,
          descriptionClassName: "whitespace-pre-line",
          action:
            done.length === 0
              ? undefined
              : {
                  label: t("undo"),
                  onClick: () => {
                    if (put) takeBack()
                    applyLinks(
                      pack,
                      done.map((target) => ({
                        expertId: skill.id,
                        agentType: target,
                        enable: false,
                      }))
                    )
                      .then((undone) => {
                        for (const r of undone)
                          invalidateAgentSkillsCache(r.agentType)
                        const failed = undone.find((r) => !r.ok)
                        if (failed) {
                          toast.error(t("undoFailed", { skill: skill.label }), {
                            description: failureText(failed.error),
                            action: { label: t("fix"), onClick: openFix },
                          })
                        }
                      })
                      .catch((err: unknown) => {
                        toast.error(t("undoFailed", { skill: skill.label }), {
                          description: failureText(toErrorMessage(err)),
                          action: { label: t("fix"), onClick: openFix },
                        })
                      })
                      .finally(() => refreshEnabledSkillSnapshot())
                  },
                },
        })
      } finally {
        busyRef.current = false
        setPendingId(null)
      }
    },
    [agentType, failureText, locale, logLabel, session, t]
  )

  return { pendingId, enableThenUse }
}
