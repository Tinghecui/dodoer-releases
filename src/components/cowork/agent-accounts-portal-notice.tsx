"use client"

import { KeyRound } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useCoworkText } from "@/lib/cowork/i18n"
import { useCoworkInfo } from "@/lib/cowork/info"
import { openCoworkAiAccounts } from "@/lib/cowork/sign-in"
import type { AgentType } from "@/lib/types"

/** 门户管 AI 账户的三家，按钮上的名字是产品名，不翻译。 */
const PORTAL_AGENTS: ReadonlyArray<{ type: AgentType; name: string }> = [
  { type: "claude_code", name: "Claude Code" },
  { type: "codex", name: "Codex" },
  { type: "grok", name: "Grok" },
]

/**
 * #2993：门户模式下设置 → 智能体页最上面的一条说明。Claude Code、Codex、Grok
 * 的 AI 账户由门户管（下面表单里的密钥是门户投过来的，读出来是星号），
 * 三个按钮各自打开门户 AI 账户里那个智能体的一栏。只是说明，不动下面的表单；
 * 非门户部署不显示。只看服务器信息里的 portal，不看是不是 Cowork 构建：桌面包
 * 连远程门户服务器的窗口也要显示；本机工作区读不到服务器信息，不会误显示。
 */
export function AgentAccountsPortalNotice() {
  const t = useCoworkText()
  const info = useCoworkInfo()
  if (info?.portal !== true) return null
  return (
    <div
      data-testid="cowork-agent-accounts-notice"
      className="mx-3 mt-3 md:mx-4 md:mt-4 rounded-md border bg-muted/40 px-3 py-2 text-xs"
    >
      <p className="text-muted-foreground">{t("agentAccountsManaged")}</p>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <span className="text-muted-foreground">
          {t("agentAccountsManagedOpen")}
        </span>
        {PORTAL_AGENTS.map(({ type, name }) => (
          <Button
            key={type}
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            onClick={() => openCoworkAiAccounts(type)}
          >
            <KeyRound className="h-3.5 w-3.5" />
            {name}
          </Button>
        ))}
      </div>
    </div>
  )
}
