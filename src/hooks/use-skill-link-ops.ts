"use client"

import { useCallback } from "react"
import { useTranslations } from "next-intl"

import { useSkillNotice } from "@/components/settings/skill-notice"
import {
  useSkillFailureLines,
  useSkillFailureText,
} from "@/hooks/use-skill-failure-text"
import type { Pack } from "@/hooks/use-skill-pack"
import { toErrorMessage } from "@/lib/app-error"
import { isLinkEnabled, statusKey } from "@/lib/skill-links"
import type { AgentType, LinkOp, LinkOpResult } from "@/lib/types"

type LinkPack = Pick<Pack, "statuses" | "run">

/** 点了开关以后：发出去，没成的在页面底下说一声。两个标签共用 */
export function useSkillLinkOps(): {
  /** `keepNotice`：不是人刚点的，底下的提示留着 */
  apply: (
    pack: LinkPack,
    ops: LinkOp[],
    options?: { keepNotice?: boolean }
  ) => Promise<void>
  toggleAgent: (
    pack: LinkPack,
    skillId: string,
    agentType: AgentType
  ) => Promise<void>
} {
  const t = useTranslations("SkillsPage")
  const { notify, clear } = useSkillNotice()
  const failureText = useSkillFailureText()
  const failureLines = useSkillFailureLines()

  const apply = useCallback(
    async (
      pack: LinkPack,
      ops: LinkOp[],
      { keepNotice = false }: { keepNotice?: boolean } = {}
    ) => {
      if (ops.length === 0) return
      if (!keepNotice) clear()
      const enable = ops[0].enable
      let results: LinkOpResult[]
      try {
        results = await pack.run(ops)
      } catch (err) {
        notify({
          tone: "error",
          title: t("applyFailed"),
          description: failureText(toErrorMessage(err)),
        })
        return
      }
      // 全部成功不提示，开关已经看得到。失败的那几格在各自的行上一直标着，
      // 这里只按技能报个数，加上原因
      const failed = results.filter((r) => !r.ok)
      const failedSkills = new Set(failed.map((r) => r.expertId))
      if (failedSkills.size === 0) return
      const ok = new Set(ops.map((op) => op.expertId)).size - failedSkills.size
      const counts = { ok, failed: failedSkills.size }
      notify({
        tone: "error",
        title:
          ok === 0
            ? t("notices.failed", counts)
            : t(
                enable ? "notices.enabledPartial" : "notices.disabledPartial",
                counts
              ),
        description: failureLines(failed.map((r) => r.error)),
      })
    },
    [t, notify, clear, failureText, failureLines]
  )

  const toggleAgent = useCallback(
    async (pack: LinkPack, skillId: string, agentType: AgentType) => {
      // 失效的链接（原来指向中央目录的）和没开的一样直接启用，后端会换成新的
      const status = pack.statuses.get(statusKey(skillId, agentType))
      await apply(pack, [
        { expertId: skillId, agentType, enable: !isLinkEnabled(status) },
      ])
    },
    [apply]
  )

  return { apply, toggleAgent }
}
