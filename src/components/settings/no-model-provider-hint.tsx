"use client"

import { useTranslations } from "next-intl"

import { useCoworkText } from "@/lib/cowork/i18n"
import { useCoworkInfo } from "@/lib/cowork/info"
import { PORTAL_SIGN_IN_AGENTS } from "@/lib/cowork/sign-in"
import { getAgentLabel } from "@/lib/custom-agents"
import type { AgentType } from "@/lib/types"

/**
 * 「认证方式」选了「模型供应商」、一个都没有时的提示：说去哪里加。
 * 门户下 Claude Code、Codex 在「模型供应商」标签里加不了，归上面的「模型和账户」管
 * （和 `model-provider-settings.tsx` 用的是同一张名单）。
 */
export function NoModelProviderHint({ agentType }: { agentType: AgentType }) {
  const t = useTranslations("AcpAgentSettings")
  const tCowork = useCoworkText()
  const portal = useCoworkInfo()?.portal === true
  return (
    <p className="text-2xs text-muted-foreground">
      {portal && PORTAL_SIGN_IN_AGENTS.has(agentType)
        ? t("noModelProviderInPortal", {
            agent: getAgentLabel(agentType),
            panel: tCowork("aiAccTitle"),
          })
        : t("noModelProviderAvailable")}
    </p>
  )
}
