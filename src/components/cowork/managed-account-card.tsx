"use client"

// 设置 → 智能体里归 CoTeam 管的智能体（Claude Code、Codex、Grok）：锁着的认证方式、
// 地址、Key、模型、原始配置不再一项项摆出来，收成这张卡片（界面优化 2A）。写着在用的
// 账户，「去上方改」打开顶上面板里这一家；要看原样再点开，那些框回到原处、照旧只读。
// 卡片之外能改的（环境变量框、沙箱与审批……）都不动。
// Claude Code 换成新的设置卡片以后没有锁着的框了：点开看到的是 CoTeam 写入的变量
// 和值（`written`）。

import { useEffect, useState, type ReactNode } from "react"
import { ChevronRight, KeyRound } from "lucide-react"

import {
  CCR_ACCOUNT_NAME,
  hostOf,
  openAiAccountsTool,
} from "@/components/cowork/ai-accounts-panel"
import { EnvList } from "@/components/settings/claude-env-table"
import { Button } from "@/components/ui/button"
import {
  primeSelfCcr,
  useOwnAiAccounts,
  useSelfCcr,
  useSelfCcrInUse,
  type AiKind,
} from "@/lib/cowork/ai-accounts"
import { useCoworkText } from "@/lib/cowork/i18n"
import { cn } from "@/lib/utils"

const KIND_OF_AGENT: Readonly<Record<string, AiKind>> = {
  claude_code: "claude",
  codex: "codex",
  grok: "grok",
}

export function ManagedAccountCard({
  agentType,
  names,
  withModel = false,
  written,
  shown = false,
  onShownChange,
  children,
}: {
  agentType: string
  /** 归 CoTeam 管的环境变量名 */
  names: string[]
  /** Codex 的模型也归 CoTeam 管 */
  withModel?: boolean
  /** CoTeam 写入的变量和值；给了就在卡片里自己展开，不用下面两个 */
  written?: readonly { name: string; value: string }[]
  /** 锁着的框摆出来了没有 */
  shown?: boolean
  onShownChange?: (shown: boolean) => void
  /** 要处理的提醒，不收起来 */
  children?: ReactNode
}) {
  const t = useCoworkText()
  const [writtenShown, setWrittenShown] = useState(false)
  const open = written ? writtenShown : shown
  const accounts = useOwnAiAccounts()
  const kind = Object.prototype.hasOwnProperty.call(KIND_OF_AGENT, agentType)
    ? KIND_OF_AGENT[agentType]
    : null
  const tool = accounts?.tools.find((x) => x.kind === kind) ?? null
  const current = tool?.accounts.find((a) => a.id === tool.current) ?? null
  // 确定走 ccr 的人（装了、登录了、启用了），Claude 这张写 ccr，不写「未设置」，
  // 也不带选着的那个账户的地址和 Key
  const viaCcr = useSelfCcrInUse() === true && kind === "claude"
  const ccr = useSelfCcr()
  useEffect(() => {
    if (kind === "claude") primeSelfCcr()
  }, [kind])
  const detail = viaCcr
    ? written
      ? (ccr?.binding?.email ?? "")
      : ""
    : !current
      ? ""
      : current.auth === "oauth"
        ? t("aiAccOfficial")
        : [
            hostOf(current.baseUrl),
            current.key.set ? current.key.hint : "",
            current.model,
          ]
            .filter(Boolean)
            .join(" · ")

  return (
    <div
      data-testid="cowork-managed-account"
      className="space-y-1.5 rounded-md border bg-muted/40 p-3 text-xs"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="font-medium">{t("aiAccTitle")}</span>
        {tool && (
          <span>
            {viaCcr
              ? written && ccr?.version
                ? `${CCR_ACCOUNT_NAME} ${ccr.version}`
                : CCR_ACCOUNT_NAME
              : (current?.name ?? t("aiAccNone"))}
          </span>
        )}
        {detail && (
          <span className="min-w-0 truncate text-muted-foreground">
            {detail}
          </span>
        )}
        {kind && (
          <Button
            size="sm"
            variant="outline"
            className="ml-auto h-7 text-xs"
            onClick={() => openAiAccountsTool(kind)}
          >
            {t("aiAccChangeAbove")}
          </Button>
        )}
      </div>
      {children}
      {!written && (
        <p
          data-testid="cowork-managed-env"
          className="text-2xs text-muted-foreground"
        >
          {t(withModel ? "aiAccManagedEnvAndModel" : "aiAccManagedEnv", {
            names: names.join(", "),
          })}
        </p>
      )}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 gap-1 px-1 text-2xs text-muted-foreground"
        aria-expanded={open}
        hidden={written?.length === 0}
        onClick={() =>
          written ? setWrittenShown(!open) : onShownChange?.(!open)
        }
      >
        <ChevronRight
          className={cn(
            "h-3.5 w-3.5 transition-transform",
            open && "rotate-90"
          )}
        />
        {written
          ? t("aiAccCoteamWritten", { count: String(written.length) })
          : open
            ? t("aiAccCoteamConfigHide")
            : t("aiAccCoteamConfigShow")}
      </Button>
      {written && open && (
        <div className="ps-5 text-2xs text-muted-foreground">
          <EnvList rows={written} />
        </div>
      )}
    </div>
  )
}
