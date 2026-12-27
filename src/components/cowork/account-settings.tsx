"use client"

// 「设置 → 账户」（#1986）。从上到下：我是谁、连的哪台（#2461），右边是在桌面 app
// 里打开、退出；项目（邀请和交接，`account-projects.tsx`）；我的设备
// （`account-devices.tsx`）；登录安全（去门户的密码、两步验证）；最下面是升级提示、反馈、门户，哪些显示的条件和账户菜单
// （`account-menu.tsx`）一样。
// 在带服务器管理接口的 iOS 壳里，「门户」上面多一节「服务器」：壳里保存的服务器
// 列表，添加、改名改地址、删除，点一台不是当前的就切过去（接口见
// `lib/cowork/shell-servers.ts`）。导航里的入口和直接开地址时的「这一页不可用」
// 由设置外壳管（`settings-shell.tsx`）。
//
// 壳还带凭证接口时（#2064，`hasShellCredentials()`），每一行多显示这台在手机上
// 记没记着登录，没在用、记着的那几台可以「忘记登录」，添加时可以填访问令牌；
// 门户模式下当前那台还没记着时自动换一个「我的设备」令牌记住
// （`lib/cowork/shell-credentials.ts`），没做成的在那一行显示原因和「重试」。

import { useCallback, useEffect, useId, useRef, useState } from "react"
import {
  ArrowUpCircle,
  Check,
  KeyRound,
  MessageSquareWarning,
  Pencil,
  Plus,
  RotateCcw,
  Server,
  Trash2,
  UserRound,
} from "lucide-react"
import { useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { ScopeMarkLine } from "@/components/settings/scope-mark"
import { SettingCard } from "@/components/shared/setting-card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import { AccountDevices } from "@/components/cowork/account-devices"
import { AccountProjects } from "@/components/cowork/account-projects"
import {
  AccountPortalButton,
  AccountRow,
  AccountRowName,
  AccountSection,
} from "@/components/cowork/account-rows"
import {
  CoworkFeedbackDialog,
  useTelemetryOn,
} from "@/components/cowork/feedback-dialog"
import { openPortalPage } from "@/components/cowork/project-inbox"
import {
  coworkCanOpenInDesktop,
  coworkCanSignOut,
  coworkSignOut,
  openCoworkAccount,
  openCoworkInDesktop,
  switchCoworkServer,
} from "@/lib/cowork/account"
import { useCoworkText, type CoworkTextKey } from "@/lib/cowork/i18n"
import {
  useCoworkIdentity,
  type CoworkIdentityView,
} from "@/lib/cowork/identity"
import { useCoworkInfo } from "@/lib/cowork/info"
import {
  maybeRememberShellLogin,
  retryRememberShellLogin,
  useShellRememberState,
} from "@/lib/cowork/shell-credentials"
import {
  addShellServer,
  clearShellCredential,
  hasShellCredentials,
  hasShellServers,
  listShellServers,
  openShellServer,
  removeShellServer,
  shellServerLabel,
  updateShellServer,
  type ShellServer,
  type ShellServerList,
  type ShellServerResult,
} from "@/lib/cowork/shell-servers"
import { openCoworkUpgrade, useCoworkUpgradeHint } from "@/lib/cowork/upgrade"
import { isIosShell } from "@/lib/transport/detect"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"

type Text = ReturnType<typeof useCoworkText>

export function CoworkAccountSettings() {
  const info = useCoworkInfo()
  const t = useCoworkText()
  const tNav = useTranslations("SettingsShell.nav")
  const portal = info?.portal === true
  const session = coworkCanSignOut()
  const upgrade = useCoworkUpgradeHint(portal && session)
  const telemetryOn = useTelemetryOn()
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  // 壳在页面脚本运行前就注入好了，挂载时看一次就够
  const [shellServers] = useState(() => hasShellServers())
  const [legacyShell] = useState(() => isIosShell() && !hasShellServers())
  // 「账户」一节最上面的我是谁、连的哪台（#2461）
  const { identity, host } = useCoworkIdentity(portal)
  const passwordId = useId()
  const twoFactorId = useId()

  const portalUrl = useCoworkTeamStore((s) => s.status?.portalUrl ?? null)
  // 不知道门户在哪（没登录、连不上）时走 nginx 认得的那个地址，落在门户首页
  const openPortal = (path: string) => {
    if (portalUrl) openPortalPage(portalUrl, path)
    else openCoworkAccount()
  }

  return (
    <ScrollArea className="h-full">
      <div className="w-full space-y-6 p-3 md:p-4">
        {portal && (
          <>
            <ScopeMarkLine kind="account">
              <h1 className="text-sm font-semibold">{tNav("account")}</h1>
            </ScopeMarkLine>
            <AccountIdentityRow
              t={t}
              identity={identity}
              host={host}
              canSignOut={session}
            />
            <AccountProjects onOpenPortal={openPortal} />
            <AccountDevices onOpenPortal={openPortal} />
            <AccountSection title={t("accountSecurity")}>
              <AccountRow
                actions={
                  <AccountPortalButton
                    nameId={passwordId}
                    label={t("accountPasswordAction")}
                    shortLabel={t("accountPortalShort")}
                    onClick={() => openPortal("/password")}
                  />
                }
              >
                <AccountRowName id={passwordId} name={t("accountPassword")} />
              </AccountRow>
              <AccountRow
                actions={
                  <AccountPortalButton
                    nameId={twoFactorId}
                    label={t("accountTwoFactorAction")}
                    shortLabel={t("accountPortalShort")}
                    onClick={() => openPortal("/password#two-factor")}
                  />
                }
              >
                <AccountRowName id={twoFactorId} name={t("accountTwoFactor")} />
              </AccountRow>
            </AccountSection>
          </>
        )}
        {shellServers && <ShellServersSection t={t} portal={portal} />}
        {/* 旧版 iOS 壳没有服务器管理接口：留一个回启动页换服务器的入口 */}
        {legacyShell && (
          <div className="max-w-md">
            <Button
              variant="outline"
              className="w-full justify-start"
              onClick={() => switchCoworkServer()}
            >
              <Server className="h-3.5 w-3.5 shrink-0" />
              {t("switchServer")}
            </Button>
          </div>
        )}
        {portal && (
          <div className="flex flex-wrap gap-2">
            {upgrade && (
              <Button
                variant="outline"
                size="sm"
                disabled={!upgrade.url}
                onClick={() => openCoworkUpgrade(upgrade)}
              >
                <ArrowUpCircle className="h-3.5 w-3.5 shrink-0" />
                {t("upgradeAvailable", { version: upgrade.latest })}
              </Button>
            )}
            {telemetryOn && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setFeedbackOpen(true)}
              >
                <MessageSquareWarning className="h-3.5 w-3.5 shrink-0" />
                {t("feedback")}
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={() => openCoworkAccount()}
            >
              <UserRound className="h-3.5 w-3.5 shrink-0" />
              {t("accountPortal")}
            </Button>
            <CoworkFeedbackDialog
              open={feedbackOpen}
              onOpenChange={setFeedbackOpen}
            />
          </div>
        )}
      </div>
    </ScrollArea>
  )
}

/**
 * 我是谁、连的哪台。名字是用户自己填的，按纯文本画、过长截断；不知道是谁时只有
 * 服务器主机名那一行，不留空行。
 */
function AccountIdentityRow({
  t,
  identity,
  host,
  canSignOut,
}: {
  t: Text
  identity: CoworkIdentityView | null
  host: string
  canSignOut: boolean
}) {
  const inDesktop = coworkCanOpenInDesktop()
  const where = [identity?.username, host].filter(Boolean)
  return (
    <SettingCard>
      <AccountRow
        stack={inDesktop && canSignOut}
        actions={
          <>
            {inDesktop && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => openCoworkInDesktop()}
              >
                {t("openInDesktop")}
              </Button>
            )}
            {canSignOut && (
              <Button
                variant="outline"
                size="sm"
                className="min-w-17"
                onClick={() => void coworkSignOut()}
              >
                {t("accountSignOut")}
              </Button>
            )}
          </>
        }
      >
        <div
          data-testid="cowork-account-identity"
          className="flex min-w-0 flex-wrap items-center gap-x-2 max-md:flex-col max-md:items-start"
        >
          {identity && (
            <div className="flex max-w-full min-w-0 items-center gap-1.5">
              <span
                dir="auto"
                className="truncate text-sm font-medium"
                title={identity.displayName}
              >
                {identity.displayName}
              </span>
              {identity.admin && (
                <Badge variant="secondary" className="h-4 px-1.5 text-2xs">
                  {t("accountAdmin")}
                </Badge>
              )}
            </div>
          )}
          {where.length > 0 && (
            <div
              className="max-w-full truncate text-xs text-muted-foreground"
              title={where.join(" · ")}
            >
              {where.join(" · ")}
            </div>
          )}
        </div>
      </AccountRow>
    </SettingCard>
  )
}

const ERROR_TEXT: Record<string, CoworkTextKey> = {
  invalid: "serversErrorInvalid",
  duplicate: "serversErrorDuplicate",
  current: "serversErrorCurrent",
  notFound: "serversErrorNotFound",
}

function errorText(t: Text, error: string): string {
  const key = ERROR_TEXT[error]
  return key ? t(key) : t("serversErrorFailed", { message: error })
}

/** 自动记住登录失败的原因：壳的错误代码换成中文说明，门户、网络的原话照登。 */
function rememberErrorText(t: Text, error: string): string {
  const key = ERROR_TEXT[error]
  return key ? t(key) : error
}

type ServerForm = { mode: "add" } | { mode: "edit"; url: string }

function ShellServersSection({ t, portal }: { t: Text; portal: boolean }) {
  const headingId = useId()
  const urlId = useId()
  const nameId = useId()
  const tokenId = useId()
  const [credentials] = useState(() => hasShellCredentials())
  const remember = useShellRememberState()
  const sectionRef = useRef<HTMLElement | null>(null)
  const scrolled = useRef(false)
  // 账户菜单的「切换服务器」带 `?focus=servers` 打开本页，滚到这一节
  const focusServers = useSearchParams()?.get("focus") === "servers"
  const [list, setList] = useState<ShellServerList | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [form, setForm] = useState<ServerForm | null>(null)
  const [formUrl, setFormUrl] = useState("")
  const [formName, setFormName] = useState("")
  const [formToken, setFormToken] = useState("")
  const [pendingRemove, setPendingRemove] = useState<ShellServer | null>(null)

  const failed = useCallback(
    (err: unknown) =>
      setError(
        t("serversErrorFailed", {
          message: err instanceof Error ? err.message : String(err),
        })
      ),
    [t]
  )

  const refresh = useCallback(async () => {
    try {
      setList(await listShellServers())
    } catch (err) {
      failed(err)
    }
  }, [failed])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // 门户模式下当前那台还没记着登录时自动记住（一个页面加载最多一次）
  useEffect(() => {
    if (credentials) void maybeRememberShellLogin(portal)
  }, [credentials, portal])

  // 记住了：重新 list，那一行换成「已登录」
  const rememberedUrl = remember.status === "done" ? remember.url : null
  useEffect(() => {
    if (rememberedUrl) void refresh()
  }, [rememberedUrl, refresh])

  useEffect(() => {
    if (!focusServers || !list || scrolled.current) return
    scrolled.current = true
    sectionRef.current?.scrollIntoView?.({ block: "start" })
  }, [focusServers, list])

  // 发一个请求；成功后（切换以外）重新 list，失败按 error 显示中文说明
  const run = async (
    request: () => Promise<ShellServerResult>,
    after?: () => void
  ) => {
    setBusy(true)
    setError(null)
    try {
      const result = await request()
      if (!result.ok) {
        setError(errorText(t, result.error))
        return
      }
      after?.()
      await refresh()
    } catch (err) {
      failed(err)
    } finally {
      setBusy(false)
    }
  }

  const openForm = (next: ServerForm, server?: ShellServer) => {
    setError(null)
    setForm(next)
    setFormUrl(server?.url ?? "")
    setFormName(server?.name ?? "")
    setFormToken("")
  }

  const save = () => {
    if (!form) return
    void run(
      () =>
        form.mode === "add"
          ? credentials
            ? addShellServer(formUrl, formName, formToken)
            : addShellServer(formUrl, formName)
          : updateShellServer(form.url, formUrl, formName),
      () => setForm(null)
    )
  }

  const switchTo = async (server: ShellServer) => {
    setBusy(true)
    setError(null)
    try {
      // 成功后壳把整个页面切过去，这里什么都不用做
      const result = await openShellServer(server.url)
      if (!result.ok) setError(errorText(t, result.error))
    } catch (err) {
      failed(err)
    } finally {
      setBusy(false)
    }
  }

  const formView = form && (
    <form
      className="space-y-2 rounded-md border p-3"
      onSubmit={(event) => {
        event.preventDefault()
        save()
      }}
    >
      <div className="space-y-1">
        <Label htmlFor={urlId}>{t("serversUrl")}</Label>
        <Input
          id={urlId}
          value={formUrl}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          inputMode="url"
          onChange={(event) => setFormUrl(event.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={nameId}>{t("serversName")}</Label>
        <Input
          id={nameId}
          value={formName}
          placeholder={t("serversNamePlaceholder")}
          onChange={(event) => setFormName(event.target.value)}
        />
      </div>
      {credentials && form.mode === "add" && (
        <div className="space-y-1">
          <Label htmlFor={tokenId}>{t("serversToken")}</Label>
          <Input
            id={tokenId}
            type="password"
            value={formToken}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoComplete="off"
            placeholder={t("serversTokenPlaceholder")}
            onChange={(event) => setFormToken(event.target.value)}
          />
        </div>
      )}
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => setForm(null)}
        >
          {t("serversCancel")}
        </Button>
        <Button type="submit" size="sm" disabled={busy || !formUrl.trim()}>
          {t("serversSave")}
        </Button>
      </div>
    </form>
  )

  return (
    <section
      ref={sectionRef}
      className="space-y-3"
      aria-labelledby={headingId}
      data-account-section="servers"
    >
      <div className="space-y-1">
        {/* 服务器名单存在这台手机的壳里 */}
        <ScopeMarkLine kind="device">
          <h2 id={headingId} className="text-sm font-semibold">
            {t("servers")}
          </h2>
        </ScopeMarkLine>
        <p className="text-xs text-muted-foreground">
          {t("serversDescription")}
        </p>
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="max-w-md space-y-2">
        {list && list.servers.length === 0 && (
          <p className="text-xs text-muted-foreground">{t("serversEmpty")}</p>
        )}
        {list && list.servers.length > 0 && (
          <ul className="divide-y rounded-md border">
            {list.servers.map((server) => {
              const label = shellServerLabel(server)
              const current = server.url === list.current
              const rememberHere =
                current &&
                remember.status !== "idle" &&
                remember.url === server.url
                  ? remember
                  : null
              const body = (
                <span className="flex min-w-0 flex-1 flex-col text-left">
                  <span className="flex items-center gap-1.5 truncate text-sm">
                    <span className="truncate">{label}</span>
                    {current && (
                      <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-primary/10 px-1.5 text-2xs text-primary">
                        <Check className="h-3 w-3" />
                        {t("serversCurrent")}
                      </span>
                    )}
                  </span>
                  <span className="truncate text-xs text-muted-foreground">
                    {server.url}
                  </span>
                  {credentials && (
                    <span
                      className="truncate text-xs text-muted-foreground"
                      data-testid="shell-server-account"
                    >
                      {server.account === null
                        ? rememberHere?.status === "running"
                          ? t("serversRemembering")
                          : t("serversSignedOut")
                        : server.account
                          ? t("serversSignedIn", { account: server.account })
                          : t("serversSignedInNoName")}
                    </span>
                  )}
                  {credentials && rememberHere?.status === "failed" && (
                    <span className="text-xs text-destructive">
                      {t("serversRememberFailed", {
                        message: rememberErrorText(t, rememberHere.error),
                      })}
                    </span>
                  )}
                </span>
              )
              return (
                <li key={server.url} className="flex items-center gap-1 p-2">
                  {current ? (
                    <div className="flex min-w-0 flex-1 px-1">{body}</div>
                  ) : (
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 rounded px-1 hover:bg-muted disabled:opacity-50"
                      aria-label={t("serversSwitchTo", { name: label })}
                      disabled={busy}
                      onClick={() => void switchTo(server)}
                    >
                      {body}
                    </button>
                  )}
                  {credentials && rememberHere?.status === "failed" && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-8 shrink-0"
                      onClick={() => void retryRememberShellLogin(server.url)}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      {t("serversRememberRetry")}
                    </Button>
                  )}
                  {/* 正在用的那一台用「退出登录」，不在这里忘记 */}
                  {credentials && !current && server.account !== null && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-8 shrink-0"
                      aria-label={t("serversForgetLabel", { name: label })}
                      title={t("serversForgetLabel", { name: label })}
                      disabled={busy}
                      onClick={() =>
                        void run(() => clearShellCredential(server.url))
                      }
                    >
                      <KeyRound className="h-3.5 w-3.5" />
                      {t("serversForget")}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 shrink-0"
                    aria-label={t("serversEdit", { name: label })}
                    title={t("serversEdit", { name: label })}
                    onClick={() =>
                      openForm({ mode: "edit", url: server.url }, server)
                    }
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 shrink-0"
                    aria-label={t("serversRemove", { name: label })}
                    title={t("serversRemove", { name: label })}
                    onClick={() => setPendingRemove(server)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </li>
              )
            })}
          </ul>
        )}
        {formView}
        {!form && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => openForm({ mode: "add" })}
          >
            <Plus className="h-3.5 w-3.5" />
            {t("serversAdd")}
          </Button>
        )}
      </div>
      <AlertDialog
        open={pendingRemove !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemove(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("serversRemoveAction")}</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingRemove &&
                t("serversRemoveConfirm", {
                  name: shellServerLabel(pendingRemove),
                })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("serversCancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const server = pendingRemove
                setPendingRemove(null)
                if (server) void run(() => removeShellServer(server.url))
              }}
            >
              {t("serversRemoveAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
