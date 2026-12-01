"use client"

// 「设置 → 账户」（#1986）。上面是账户菜单（`account-menu.tsx`）里的那几项：
// 升级提示、在桌面版打开、反馈、我的账户、退出登录，哪些显示的条件和账户菜单
// 一样。在带服务器管理接口的 iOS 壳里，下面多一节「服务器」：壳里保存的服务器
// 列表，添加、改名改地址、删除，点一台不是当前的就切过去（接口见
// `lib/cowork/shell-servers.ts`）。导航里的入口和直接开地址时的「这一页不可用」
// 由设置外壳管（`settings-shell.tsx`）。

import { useCallback, useEffect, useId, useRef, useState } from "react"
import {
  ArrowUpCircle,
  Check,
  LogOut,
  MessageSquareWarning,
  MonitorDown,
  Pencil,
  Plus,
  Server,
  Trash2,
  UserRound,
} from "lucide-react"
import { useSearchParams } from "next/navigation"
import { toast } from "sonner"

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
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  CoworkFeedbackDialog,
  useTelemetryOn,
} from "@/components/cowork/feedback-dialog"
import {
  coworkCanOpenInDesktop,
  coworkCanSignOut,
  coworkSignOut,
  openCoworkAccount,
  openCoworkInDesktop,
  switchCoworkServer,
} from "@/lib/cowork/account"
import { useCoworkText, type CoworkTextKey } from "@/lib/cowork/i18n"
import { useCoworkInfo } from "@/lib/cowork/info"
import {
  addShellServer,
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

type Text = ReturnType<typeof useCoworkText>

export function CoworkAccountSettings() {
  const info = useCoworkInfo()
  const t = useCoworkText()
  const portal = info?.portal === true
  const session = coworkCanSignOut()
  const upgrade = useCoworkUpgradeHint(portal && session)
  const telemetryOn = useTelemetryOn()
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  // 壳在页面脚本运行前就注入好了，挂载时看一次就够
  const [shellServers] = useState(() => hasShellServers())
  const [legacyShell] = useState(() => isIosShell() && !hasShellServers())

  return (
    <ScrollArea className="h-full">
      <div className="w-full space-y-6 p-3 md:p-4">
        {portal && (
          <section className="space-y-3" aria-labelledby="cowork-account">
            <div className="space-y-1">
              <h1 id="cowork-account" className="text-sm font-semibold">
                {t("account")}
              </h1>
              <p className="text-xs text-muted-foreground">
                {t("accountDescription")}
              </p>
            </div>
            <div className="flex max-w-md flex-col gap-2">
              {upgrade && (
                <Button
                  variant="outline"
                  className="justify-start"
                  disabled={!upgrade.url}
                  onClick={() => openCoworkUpgrade(upgrade)}
                >
                  <ArrowUpCircle className="h-3.5 w-3.5 shrink-0" />
                  {t("upgradeAvailable", { version: upgrade.latest })}
                </Button>
              )}
              {coworkCanOpenInDesktop() && (
                <Button
                  variant="outline"
                  className="justify-start"
                  onClick={() => {
                    openCoworkInDesktop().catch((err: unknown) => {
                      toast.error(
                        t("openInDesktopFailed", {
                          message:
                            err instanceof Error ? err.message : String(err),
                        })
                      )
                    })
                  }}
                >
                  <MonitorDown className="h-3.5 w-3.5 shrink-0" />
                  {t("openInDesktop")}
                </Button>
              )}
              {telemetryOn && (
                <Button
                  variant="outline"
                  className="justify-start"
                  onClick={() => setFeedbackOpen(true)}
                >
                  <MessageSquareWarning className="h-3.5 w-3.5 shrink-0" />
                  {t("feedback")}
                </Button>
              )}
              <Button
                variant="outline"
                className="justify-start"
                onClick={() => openCoworkAccount()}
              >
                <UserRound className="h-3.5 w-3.5 shrink-0" />
                {t("myAccount")}
              </Button>
              {session && (
                <Button
                  variant="outline"
                  className="justify-start"
                  onClick={() => coworkSignOut()}
                >
                  <LogOut className="h-3.5 w-3.5 shrink-0" />
                  {t("signOut")}
                </Button>
              )}
            </div>
            <CoworkFeedbackDialog
              open={feedbackOpen}
              onOpenChange={setFeedbackOpen}
            />
          </section>
        )}
        {shellServers && <ShellServersSection t={t} />}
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
      </div>
    </ScrollArea>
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

type ServerForm = { mode: "add" } | { mode: "edit"; url: string }

function ShellServersSection({ t }: { t: Text }) {
  const headingId = useId()
  const urlId = useId()
  const nameId = useId()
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
  }

  const save = () => {
    if (!form) return
    void run(
      () =>
        form.mode === "add"
          ? addShellServer(formUrl, formName)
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
        <h2 id={headingId} className="text-sm font-semibold">
          {t("servers")}
        </h2>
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
