"use client"

import { useEffect, useState } from "react"
import {
  ArrowUpCircle,
  LogOut,
  MessageSquareWarning,
  MonitorDown,
  Server,
  UserRound,
} from "lucide-react"
import { toast } from "sonner"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Button } from "@/components/ui/button"
import { CoworkAccountIdentity } from "@/components/cowork/account-identity"
import {
  CoworkFeedbackDialog,
  useTelemetryOn,
} from "@/components/cowork/feedback-dialog"
import {
  coworkCanOpenInDesktop,
  coworkCanSignOut,
  coworkCanSwitchServer,
  coworkSignOut,
  openCoworkAccount,
  openCoworkInDesktop,
  switchCoworkServer,
} from "@/lib/cowork/account"
import { useCoworkText } from "@/lib/cowork/i18n"
import { useCoworkIdentity } from "@/lib/cowork/identity"
import { useCoworkInfo } from "@/lib/cowork/info"
import { maybeRememberShellLogin } from "@/lib/cowork/shell-credentials"
import { openCoworkUpgrade, useCoworkUpgradeHint } from "@/lib/cowork/upgrade"
import { cn } from "@/lib/utils"

/**
 * Account menu, shown only when served behind the Cowork portal. On desktop
 * widths it ends the status bar's left half (StatusBarLeft) at the sidebar's
 * foot, or in the bottom-left capsule while the sidebar is collapsed, so it is
 * on screen whatever the panels do; on mobile it ends the status bar.
 * The entries are full-page navigations to same-origin paths that Cowork's
 * nginx redirects to the portal. An admin with a newer cowork release waiting
 * also gets an "upgrade" entry (and a dot on the trigger) that opens the
 * portal's version page; the upgrade itself happens there.
 *
 * In the browser it also offers "Open in desktop app" (a one-time
 * `codeg://cowork/connect` link from the portal); not in the iOS shell, where
 * no desktop app is there to take the link.
 *
 * In a desktop window bound to a remote Cowork workspace the menu keeps only
 * "My account" (opened in the system browser): the upgrade hint and sign-out
 * both ride on the portal session cookie, which the desktop app doesn't have.
 *
 * While the server collects telemetry, "Report a problem" opens a box whose
 * text goes there too (`feedback-dialog.tsx`), in either kind of window.
 *
 * 在 iOS 壳里（`window.__CODEG_SHELL__ === "ios"`）多一项「切换服务器」，回壳的启动页。
 * 这一项不靠门户，所以壳里连的是没有门户的服务器时菜单也显示，只剩这一项，
 * 不然在壳里就没有回启动页的路。
 *
 * 菜单在工作区里一直挂着，所以 iOS 壳带凭证接口时（#2064）由它在页面加载后
 * 自动记住这台服务器的登录（条件和「一个页面加载最多一次」见
 * `lib/cowork/shell-credentials.ts`；没有凭证接口时什么都不发）。
 *
 * 菜单最上面是不可点的身份区（#2461）：显示名、服务器主机名、兼管理员的标记
 * （`lib/cowork/identity.ts`）。`showName` 时（侧栏展开、在侧栏底部）按钮图标
 * 右边也显示显示名；只有图标时按钮的悬停说明是「显示名 · 服务器主机名」。
 */
export function CoworkAccountMenu({
  className,
  iconClassName,
  side = "top",
  showName = false,
}: {
  className?: string
  iconClassName?: string
  /** Which way the menu opens: up from the status bar, down from the top chrome. */
  side?: "top" | "bottom"
  /** 图标右边显示显示名（侧栏展开时的侧栏底部）。 */
  showName?: boolean
} = {}) {
  const info = useCoworkInfo()
  const t = useCoworkText()
  const portal = info?.portal === true
  const session = coworkCanSignOut()
  const upgrade = useCoworkUpgradeHint(portal && session)
  const telemetryOn = useTelemetryOn()
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const canSwitchServer = coworkCanSwitchServer()
  const shown = portal || canSwitchServer
  const { identity, host } = useCoworkIdentity(shown)
  useEffect(() => {
    void maybeRememberShellLogin(portal)
  }, [portal])
  if (!shown) return null
  const triggerTitle = identity
    ? host
      ? t("accountTriggerTitle", { name: identity.displayName, host })
      : identity.displayName
    : host || t("account")
  const nameOnTrigger = showName && identity !== null

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size={nameOnTrigger ? "sm" : "icon"}
            className={cn(
              "relative h-6 hover:text-foreground/80",
              nameOnTrigger ? "w-auto max-w-32 min-w-0 gap-1 px-1.5" : "w-6",
              className
            )}
            title={triggerTitle}
            aria-label={t("account")}
          >
            <UserRound className={cn("h-3.5 w-3.5 shrink-0", iconClassName)} />
            {nameOnTrigger && (
              <span
                dir="auto"
                data-testid="cowork-account-name"
                className="min-w-0 truncate text-xs font-normal"
              >
                {identity.displayName}
              </span>
            )}
            {upgrade && (
              <span
                data-testid="cowork-upgrade-dot"
                className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-primary"
              />
            )}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          side={side}
          className="max-w-72 min-w-52"
        >
          {(identity || host) && (
            <>
              <CoworkAccountIdentity
                identity={identity}
                host={host}
                className="px-2 py-1.5"
              />
              <DropdownMenuSeparator />
            </>
          )}
          {upgrade && (
            <>
              <DropdownMenuItem
                disabled={!upgrade.url}
                onSelect={() => openCoworkUpgrade(upgrade)}
              >
                <ArrowUpCircle className="h-3.5 w-3.5 shrink-0" />
                {t("upgradeAvailable", { version: upgrade.latest })}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          {portal && coworkCanOpenInDesktop() && (
            <DropdownMenuItem
              onSelect={() => {
                openCoworkInDesktop().catch((err: unknown) => {
                  toast.error(
                    t("openInDesktopFailed", {
                      message: err instanceof Error ? err.message : String(err),
                    })
                  )
                })
              }}
            >
              <MonitorDown className="h-3.5 w-3.5 shrink-0" />
              {t("openInDesktop")}
            </DropdownMenuItem>
          )}
          {portal && telemetryOn && (
            <DropdownMenuItem onSelect={() => setFeedbackOpen(true)}>
              <MessageSquareWarning className="h-3.5 w-3.5 shrink-0" />
              {t("feedback")}
            </DropdownMenuItem>
          )}
          {portal && (
            <DropdownMenuItem onSelect={() => openCoworkAccount()}>
              <UserRound className="h-3.5 w-3.5 shrink-0" />
              {t("myAccount")}
            </DropdownMenuItem>
          )}
          {canSwitchServer && (
            <DropdownMenuItem onSelect={() => switchCoworkServer()}>
              <Server className="h-3.5 w-3.5 shrink-0" />
              {t("switchServer")}
            </DropdownMenuItem>
          )}
          {portal && session && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => coworkSignOut()}>
                <LogOut className="h-3.5 w-3.5 shrink-0" />
                {t("signOut")}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <CoworkFeedbackDialog
        open={feedbackOpen}
        onOpenChange={setFeedbackOpen}
      />
    </>
  )
}
