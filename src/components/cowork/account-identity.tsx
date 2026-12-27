"use client"

// 账户菜单最上面的身份区（#2461，「设置 → 账户」那一行自己画）：第一行显示名（和显示名
// 不同时跟着用户名）、兼管理员的标记；第二行服务器主机名。不知道是谁时只有
// 主机名那一行，不留空行。名字是用户自己填的，按纯文本渲染、过长截断，
// `dir="auto"` 让从右到左的名字自己排。

import { Badge } from "@/components/ui/badge"
import type { CoworkIdentityView } from "@/lib/cowork/identity"
import { useCoworkText } from "@/lib/cowork/i18n"
import { cn } from "@/lib/utils"

export function CoworkAccountIdentity({
  identity,
  host,
  className,
}: {
  identity: CoworkIdentityView | null
  host: string
  className?: string
}) {
  const t = useCoworkText()
  if (!identity && !host) return null
  return (
    <div
      data-testid="cowork-account-identity"
      className={cn("min-w-0 space-y-0.5", className)}
    >
      {identity && (
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            dir="auto"
            className="truncate text-sm font-medium text-foreground"
            title={identity.displayName}
          >
            {identity.displayName}
          </span>
          {identity.username && (
            <span
              dir="auto"
              className="truncate text-xs text-muted-foreground"
              title={identity.username}
            >
              {identity.username}
            </span>
          )}
          {identity.admin && (
            <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
              {t("accountAdmin")}
            </Badge>
          )}
        </div>
      )}
      {host && (
        <div className="truncate text-xs text-muted-foreground" title={host}>
          {host}
        </div>
      )}
    </div>
  )
}
