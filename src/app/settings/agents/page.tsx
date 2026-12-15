"use client"

import { Suspense } from "react"
import { useTranslations } from "next-intl"
import { AgentAccountsPortalNotice } from "@/components/cowork/agent-accounts-portal-notice"
import { AcpAgentSettings } from "@/components/settings/acp-agent-settings"

export default function SettingsAgentsPage() {
  const t = useTranslations("SettingsPages")

  // Cowork（#2993）：门户模式下顶上说明 AI 账户由 CoTeam 管。放在智能体设置的
  // 滚动区域外面，不盖住下面列表的标题和按钮；非门户时它不渲染，和原来一样。
  return (
    <div className="h-full flex flex-col">
      <AgentAccountsPortalNotice />
      <div className="flex-1 min-h-0">
        <Suspense
          fallback={
            <div className="h-full flex items-center justify-center text-sm text-muted-foreground">
              {t("agentsLoading")}
            </div>
          }
        >
          <AcpAgentSettings />
        </Suspense>
      </div>
    </div>
  )
}
