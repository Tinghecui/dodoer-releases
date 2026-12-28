"use client"

// 「设置 → 团队管理」的「成员」标签（#1882 第 2 行），只有兼管理员的员工有：
// 成员列表（登录名、显示名、在用 / 已停用、是不是兼管理员、所在的组）、开通
// 员工、停用 / 启用、重置密码，展开一行看 ccr 并安装 / 启用 / 停用。
//
// 谁能做什么全由服务端判断；出错时 `forbidden`、`not_implemented`、登录过期
// 给固定的一句，别的错误码一律显示服务端给的 message（给人看的中文）。
// 初始密码、新密码只放在这个组件的内存里显示一次：不进 store、不落盘、不打
// 日志，关掉提示或离开这一页就没了。

import { useCallback, useEffect, useId, useRef, useState } from "react"
import { ChevronRight, Loader2 } from "lucide-react"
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
import { BrowserLink } from "@/components/ui/browser-link"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  adminCcr,
  adminCcrBindMine,
  adminCcrDisable,
  adminCcrEnable,
  adminCcrInstall,
  adminCcrRelogin,
  adminCcrUnbind,
  adminUserAdd,
  adminUserDisable,
  adminUserEnable,
  adminUserResetPassword,
  adminUsersList,
  type AdminCcr,
  type AdminResetConfirm,
  type AdminUser,
} from "@/lib/cowork/admin"
import {
  CoworkTeamError,
  TEAM_SIGNED_OUT_CODE,
  toCoworkTeamError,
} from "@/lib/cowork/team"
import { cn, copyTextToClipboard } from "@/lib/utils"

/** `ccr_install` 回 `installing` 以后，隔多久调一次 `ccr` 看装完没有。 */
export const CCR_INSTALL_POLL_MS = 3000

/** 只显示一次的密码：开号的初始密码或重置后的新密码。 */
interface OneTimeSecret {
  kind: "created" | "reset"
  name: string
  password: string
}

type PendingAction = { kind: "disable" | "enable" | "reset"; user: AdminUser }

/** ccr 面板上正在等服务端回的那一个按钮。 */
type CcrAction =
  | "install"
  | "enable"
  | "disable"
  | "bind"
  | "unbind"
  | "relogin"

/** 绑定那三个按钮（#2071）：服务端可能要跑一两分钟，等的时候转圈。 */
const CCR_BIND_ACTIONS: readonly CcrAction[] = ["bind", "unbind", "relogin"]

/**
 * 一次 `cowork_admin` 失败给人看的样子：登录过期带门户链接（有的话），
 * `forbidden`、`not_implemented` 是固定的一句，别的用服务端给的 message。
 * 开号时给了 `existsName`：`exists` 也换成自己的一句（服务端那句叫人去用
 * 门户的「检查修复」和命令行，这个页面上都没有，而且总是中文）。
 */
export function TeamAdminErrorNotice({
  error,
  portalUrl,
  className,
  existsName,
}: {
  error: CoworkTeamError
  portalUrl: string | null
  className?: string
  existsName?: string
}) {
  const t = useTranslations("CoworkTeam")
  let text: string
  if (error.code === TEAM_SIGNED_OUT_CODE) text = t("adminSignedOut")
  else if (error.code === "forbidden") text = t("adminForbidden")
  else if (error.code === "not_implemented") text = t("adminNotImplemented")
  else if (error.code === "exists" && existsName)
    text = t("adminAddExists", { name: existsName })
  else text = error.message || t("errorGeneric")
  return (
    <div role="alert" className={cn("text-xs text-destructive", className)}>
      <p>{text}</p>
      {error.code === TEAM_SIGNED_OUT_CODE && portalUrl && (
        <BrowserLink href={portalUrl} className="underline underline-offset-2">
          {t("adminOpenPortal")}
        </BrowserLink>
      )}
    </div>
  )
}

function SecretNotice({
  secret,
  onDismiss,
}: {
  secret: OneTimeSecret
  onDismiss: () => void
}) {
  const t = useTranslations("CoworkTeam")
  const [copied, setCopied] = useState(false)
  return (
    <section
      role="status"
      className="space-y-2 rounded-lg border border-border bg-muted/40 p-3"
    >
      <p className="text-xs font-medium">
        {secret.kind === "created"
          ? t("adminInitialPasswordFor", { name: secret.name })
          : t("adminNewPasswordFor", { name: secret.name })}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <code
          dir="ltr"
          className="rounded bg-background px-2 py-1 font-mono text-sm select-all"
        >
          {secret.password}
        </code>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => {
            void copyTextToClipboard(secret.password).then((ok) => {
              if (ok) setCopied(true)
            })
          }}
        >
          {copied ? t("adminCopied") : t("adminCopy")}
        </Button>
        <Button type="button" size="xs" variant="ghost" onClick={onDismiss}>
          {t("adminDismiss")}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t("adminPasswordOnce")}</p>
    </section>
  )
}

function AddUserForm({
  portalUrl,
  onCreated,
}: {
  portalUrl: string | null
  onCreated: (secret: OneTimeSecret) => void
}) {
  const t = useTranslations("CoworkTeam")
  const nameId = useId()
  const labelId = useId()
  const [name, setName] = useState("")
  const [label, setLabel] = useState("")
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<CoworkTeamError | null>(null)
  // 出错那次提交的登录名：`exists` 的提示里用它，不跟着输入框改
  const [failedName, setFailedName] = useState("")
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const submit = () => {
    const login = name.trim()
    if (!login || adding) return
    // 服务端会把大写悄悄转成小写再开通（#1964）：提交前就地拦下，不发请求。
    // 只拦大写；空格、中文这些照旧交给服务端，用它回的 message 提示。
    if (login !== login.toLowerCase()) {
      setError(new CoworkTeamError("invalid", t("adminAddNameLowercase")))
      return
    }
    setAdding(true)
    setError(null)
    adminUserAdd(login, label.trim()).then(
      (created) => {
        if (!mounted.current) return
        setAdding(false)
        setName("")
        setLabel("")
        onCreated({
          kind: "created",
          name: created.name || login,
          password: created.initialPassword,
        })
      },
      (err: unknown) => {
        if (!mounted.current) return
        setAdding(false)
        setError(toCoworkTeamError(err))
        setFailedName(login)
      }
    )
  }

  return (
    <form
      className="space-y-2 rounded-lg border border-border p-3"
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      <h2 className="text-xs font-semibold">{t("adminAddTitle")}</h2>
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <Label htmlFor={nameId} className="text-xs">
            {t("adminAddName")}
          </Label>
          <Input
            id={nameId}
            dir="ltr"
            autoComplete="off"
            value={name}
            disabled={adding}
            onChange={(event) => setName(event.target.value)}
            className="h-8 w-40"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={labelId} className="text-xs">
            {t("adminAddLabel")}
          </Label>
          <Input
            id={labelId}
            autoComplete="off"
            value={label}
            disabled={adding}
            onChange={(event) => setLabel(event.target.value)}
            className="h-8 w-40"
          />
        </div>
        <Button type="submit" size="sm" disabled={adding || !name.trim()}>
          {adding ? t("adminAddSubmitting") : t("adminAddSubmit")}
        </Button>
      </div>
      {error && (
        <TeamAdminErrorNotice
          error={error}
          portalUrl={portalUrl}
          existsName={failedName}
        />
      )}
    </form>
  )
}

/**
 * 展开一行时的 ccr：状态、三个按钮、装了没登录时的说明。
 *
 * 服务端回了绑定字段时（#2071）多一行「绑的是谁的中继账户」，和「用我的
 * ccr」或「收回」「重新写入登录」；服务器太老不回这些字段时界面和原来一样。
 *
 * `ccr_install` 在服务端要等十几秒才回（#1966）：等的这段时间显示「正在安装」
 * 和转圈；装完说清楚现在是不是已经启用（服务端装完可能顺手启用，会改掉这位
 * 同事的工作区走哪个 Claude）。启用、停用只能点和当前状态相反的那个。
 */
function CcrPanel({
  name,
  portalUrl,
}: {
  name: string
  portalUrl: string | null
}) {
  const t = useTranslations("CoworkTeam")
  const [ccr, setCcr] = useState<AdminCcr | null>(null)
  const [busy, setBusy] = useState(true)
  const [pending, setPending] = useState<CcrAction | null>(null)
  // 最近一次操作是这里点的安装：装完（包括轮询到装完）要说清楚启用没有
  const [afterInstall, setAfterInstall] = useState(false)
  const [error, setError] = useState<CoworkTeamError | null>(null)
  // 「收回」先确认：员工本机的 ccr 会马上用不了
  const [confirmUnbind, setConfirmUnbind] = useState(false)
  const mounted = useRef(true)
  // 点下安装的时刻和已用秒数：装多久看网络，不写死预计时间，改成显示已经等了多久
  const installStartedAt = useRef(0)
  const [installSeconds, setInstallSeconds] = useState(0)

  const run = useCallback(
    (action: CcrAction, call: () => Promise<AdminCcr>) => {
      setBusy(true)
      setPending(action)
      if (action === "install") {
        installStartedAt.current = Date.now()
        setInstallSeconds(0)
      }
      setAfterInstall(false)
      setError(null)
      call().then(
        (next) => {
          if (!mounted.current) return
          setCcr(next)
          setAfterInstall(action === "install")
          setPending(null)
          setBusy(false)
        },
        (err: unknown) => {
          if (!mounted.current) return
          setError(toCoworkTeamError(err))
          setPending(null)
          setBusy(false)
        }
      )
    },
    []
  )

  // 展开时看一次
  useEffect(() => {
    mounted.current = true
    adminCcr(name).then(
      (next) => {
        if (mounted.current) {
          setCcr(next)
          setBusy(false)
        }
      },
      (err: unknown) => {
        if (mounted.current) {
          setError(toCoworkTeamError(err))
          setBusy(false)
        }
      }
    )
    return () => {
      mounted.current = false
    }
  }, [name])

  // 点下安装、还没回：每秒更新一次已用秒数；回了或卸载时清掉
  useEffect(() => {
    if (pending !== "install") return
    const timer = setInterval(() => {
      setInstallSeconds(
        Math.floor((Date.now() - installStartedAt.current) / 1000)
      )
    }, 1000)
    return () => clearInterval(timer)
  }, [pending])

  // 还在安装：隔一阵子再看，直到没有 `installing`
  useEffect(() => {
    if (!ccr?.installing) return
    const timer = setTimeout(() => {
      adminCcr(name).then(
        (next) => {
          if (mounted.current) setCcr(next)
        },
        (err: unknown) => {
          if (!mounted.current) return
          setError(toCoworkTeamError(err))
          // 没看到装完，不能说「装好了」
          setAfterInstall(false)
          // 看不了就停在这里，不再一直调
          setCcr((prev) => (prev ? { ...prev, installing: false } : prev))
        }
      )
    }, CCR_INSTALL_POLL_MS)
    return () => clearTimeout(timer)
  }, [ccr, name])

  const locked = busy || ccr?.installing === true
  // 点下安装、还没回：用「正在安装」；回了 `installing`、在轮询：用「还在安装」
  const installing = pending === "install" || ccr?.installing === true
  // 没装时「启用」点不了：服务端那句报错给的是命令行，这里改成提示先点安装
  const needsInstall = ccr !== null && !ccr.installed && !ccr.installing

  // 还在安装时状态由转圈的那行说明代替
  let state: string | null = null
  if (!ccr || ccr.installing) state = null
  else if (!ccr.installed) state = t("adminCcrNotInstalled")
  else if (!ccr.loggedIn) state = t("adminCcrNotLoggedIn")
  else state = t("adminCcrLoggedIn")

  const binding = ccr?.binding ?? null
  let bindingText: string | null = null
  if (binding?.by === "self")
    bindingText = t("adminCcrBindingSelf", { email: binding.email })
  else if (binding?.by === "admin")
    bindingText = t("adminCcrBindingAdmin", {
      admin: binding.admin ?? binding.email,
    })
  const bindWorking = pending !== null && CCR_BIND_ACTIONS.includes(pending)

  return (
    <div className="space-y-2 border-t border-border px-3 py-2">
      {!ccr && busy && (
        <p className="text-xs text-muted-foreground">{t("adminCcrLoading")}</p>
      )}
      {ccr && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          {state && <span>{state}</span>}
          <span className="text-muted-foreground">
            {ccr.enabled ? t("adminCcrOn") : t("adminCcrOff")}
          </span>
          {ccr.version && (
            <span dir="ltr" className="text-muted-foreground">
              {t("adminCcrVersion", { version: ccr.version })}
            </span>
          )}
        </div>
      )}
      {bindingText && <p className="text-xs">{bindingText}</p>}
      {bindWorking && (
        <p
          role="status"
          className="flex items-center gap-1.5 text-xs text-muted-foreground"
        >
          <Loader2 aria-hidden="true" className="size-3 animate-spin" />
          {t("adminCcrBindWorking")}
        </p>
      )}
      {installing && (
        <p
          role="status"
          className="flex items-center gap-1.5 text-xs text-muted-foreground"
        >
          <Loader2 aria-hidden="true" className="size-3 animate-spin" />
          {pending === "install"
            ? t("adminCcrInstallingNow", { seconds: installSeconds })
            : t("adminCcrInstalling")}
        </p>
      )}
      {afterInstall && !installing && ccr?.installed && (
        <p role="status" className="text-xs">
          {ccr.enabled
            ? t("adminCcrInstalledEnabled")
            : t("adminCcrInstalledNotEnabled")}
        </p>
      )}
      {ccr && ccr.installed && !ccr.loggedIn && !ccr.installing && !binding && (
        <p className="text-xs text-muted-foreground">
          {t("adminCcrLoginHint")}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={locked}
          onClick={() => run("install", () => adminCcrInstall(name))}
        >
          {t("adminCcrInstall")}
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={locked || !ccr || ccr.enabled || needsInstall}
          onClick={() => run("enable", () => adminCcrEnable(name))}
        >
          {t("adminCcrEnable")}
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={locked || !ccr || !ccr.enabled}
          onClick={() => run("disable", () => adminCcrDisable(name))}
        >
          {t("adminCcrDisable")}
        </Button>
        {ccr && !binding && ccr.bindable && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={locked}
            onClick={() => run("bind", () => adminCcrBindMine(name))}
          >
            {t("adminCcrBindMine")}
          </Button>
        )}
        {binding && (
          <>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={locked}
              onClick={() => setConfirmUnbind(true)}
            >
              {t("adminCcrUnbind")}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={locked}
              onClick={() => run("relogin", () => adminCcrRelogin(name))}
            >
              {t("adminCcrRelogin")}
            </Button>
          </>
        )}
      </div>
      {needsInstall && (
        <p className="text-xs text-muted-foreground">
          {t("adminCcrInstallFirst")}
        </p>
      )}
      {error && <TeamAdminErrorNotice error={error} portalUrl={portalUrl} />}
      <AlertDialog open={confirmUnbind} onOpenChange={setConfirmUnbind}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("adminCcrConfirmUnbindTitle", { name })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("adminCcrConfirmUnbindBody")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("adminCancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmUnbind(false)
                run("unbind", () => adminCcrUnbind(name))
              }}
            >
              {t("adminConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

/**
 * 重置密码的确认框，控制面要先确认是本人时用（控制面 0.18.6 起，#3421）：
 * 输自己的登录密码，开着两步验证的再输验证码（或一个备用码）。服务端回
 * `second_factor_required`（打开这一页以后才开的两步验证）时补出验证码框、
 * 密码留着；密码、验证码不对用界面语言提示，锁住这些照服务端原话。
 * 出错时框不关，改了再点确认就是重试。密码只在这个框的内存里，关掉就没了。
 */
function ResetPasswordDialog({
  user,
  confirm,
  portalUrl,
  onReset,
  onClose,
}: {
  user: AdminUser
  confirm: AdminResetConfirm
  portalUrl: string | null
  onReset: (secret: OneTimeSecret) => void
  onClose: () => void
}) {
  const t = useTranslations("CoworkTeam")
  const passwordId = useId()
  const codeId = useId()
  const [password, setPassword] = useState("")
  const [code, setCode] = useState("")
  const [needCode, setNeedCode] = useState(confirm.twoFactor)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<CoworkTeamError | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const name = user.name
  const ready = !!password && (!needCode || !!code.trim()) && !submitting

  const submit = () => {
    if (!ready) return
    setSubmitting(true)
    setError(null)
    adminUserResetPassword(name, {
      password,
      code: needCode ? code.trim() : undefined,
    }).then(
      (reset) => {
        if (!mounted.current) return
        setSubmitting(false)
        onReset({
          kind: "reset",
          name: reset.name || name,
          password: reset.initialPassword,
        })
      },
      (err: unknown) => {
        if (!mounted.current) return
        setSubmitting(false)
        const e = toCoworkTeamError(err)
        if (e.code === "bad_password") {
          setPassword("")
          setCode("")
          setError(new CoworkTeamError(e.code, t("adminResetBadPassword")))
        } else if (e.code === "bad_code") {
          setCode("")
          setError(new CoworkTeamError(e.code, t("adminResetBadCode")))
        } else if (e.code === "second_factor_required") {
          setNeedCode(true)
          setError(new CoworkTeamError(e.code, t("adminResetNeedCode")))
        } else {
          setError(e)
        }
      }
    )
  }

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting) onClose()
      }}
    >
      <AlertDialogContent>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("adminConfirmResetTitle", { name })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("adminConfirmResetBody")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-1">
            <Label htmlFor={passwordId} className="text-xs">
              {t("adminResetSelfPassword")}
            </Label>
            <Input
              id={passwordId}
              type="password"
              autoComplete="current-password"
              value={password}
              disabled={submitting}
              onChange={(event) => setPassword(event.target.value)}
            />
          </div>
          {needCode && (
            <div className="space-y-1">
              <Label htmlFor={codeId} className="text-xs">
                {t("adminResetSelfCode")}
              </Label>
              <Input
                id={codeId}
                dir="ltr"
                autoComplete="one-time-code"
                value={code}
                disabled={submitting}
                onChange={(event) => setCode(event.target.value)}
              />
            </div>
          )}
          {error && (
            <TeamAdminErrorNotice error={error} portalUrl={portalUrl} />
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={submitting}>
              {t("adminCancel")}
            </AlertDialogCancel>
            <Button type="submit" disabled={!ready}>
              {t("adminConfirm")}
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function MemberRow({
  user,
  self,
  busy,
  error,
  portalUrl,
  onAsk,
}: {
  user: AdminUser
  self: boolean
  busy: boolean
  error: CoworkTeamError | null
  portalUrl: string | null
  onAsk: (action: PendingAction) => void
}) {
  const t = useTranslations("CoworkTeam")
  const [open, setOpen] = useState(false)
  const groups = user.groups.map((group) =>
    group.role === "leader"
      ? t("adminGroupLeader", { group: group.name })
      : group.name
  )
  return (
    <li data-admin-user={user.name} className="rounded-lg border border-border">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2">
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <ChevronRight
            aria-hidden
            className={cn("transition-transform", open && "rotate-90")}
          />
          {t("adminCcrShow")}
        </Button>
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-x-2 text-sm">
            <span className="font-medium">{user.label}</span>
            <span dir="ltr" className="text-xs text-muted-foreground">
              {user.name}
            </span>
            {user.admin && (
              <span className="rounded bg-muted px-1.5 text-[0.6875rem]">
                {t("adminIsAdmin")}
              </span>
            )}
            <span
              className={cn(
                "text-xs",
                user.disabled ? "text-destructive" : "text-muted-foreground"
              )}
            >
              {user.disabled
                ? t("adminStatusDisabled")
                : t("adminStatusActive")}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            {groups.length > 0 ? groups.join(", ") : t("adminNoGroups")}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {/* 自己那一行不画「停用」：服务端也不让停用自己 */}
          {!self && (
            <Button
              type="button"
              size="xs"
              variant={user.disabled ? "outline" : "destructive"}
              disabled={busy}
              onClick={() =>
                onAsk({ kind: user.disabled ? "enable" : "disable", user })
              }
            >
              {user.disabled ? t("adminEnable") : t("adminDisable")}
            </Button>
          )}
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => onAsk({ kind: "reset", user })}
          >
            {t("adminResetPassword")}
          </Button>
        </div>
      </div>
      {error && (
        <TeamAdminErrorNotice
          error={error}
          portalUrl={portalUrl}
          className="px-3 pb-2"
        />
      )}
      {open && <CcrPanel name={user.name} portalUrl={portalUrl} />}
    </li>
  )
}

export function TeamAdminMembers({
  me,
  portalUrl,
}: {
  /** 自己的登录名：自己那一行不画「停用」。 */
  me: string
  portalUrl: string | null
}) {
  const t = useTranslations("CoworkTeam")
  const [users, setUsers] = useState<AdminUser[] | null>(null)
  // 重置前要不要先确认是本人；老控制面为 null，照旧点一下就重置
  const [resetConfirm, setResetConfirm] = useState<AdminResetConfirm | null>(
    null
  )
  const [loadError, setLoadError] = useState<CoworkTeamError | null>(null)
  const [secret, setSecret] = useState<OneTimeSecret | null>(null)
  const [pending, setPending] = useState<PendingAction | null>(null)
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set())
  const [rowErrors, setRowErrors] = useState<
    Readonly<Record<string, CoworkTeamError>>
  >({})
  const mounted = useRef(true)

  const load = useCallback(() => {
    adminUsersList().then(
      (next) => {
        if (!mounted.current) return
        setUsers(next.users)
        setResetConfirm(next.confirm)
        setLoadError(null)
      },
      (err: unknown) => {
        if (mounted.current) setLoadError(toCoworkTeamError(err))
      }
    )
  }, [])

  useEffect(() => {
    mounted.current = true
    load()
    return () => {
      mounted.current = false
    }
  }, [load])

  const setRowBusy = (name: string, on: boolean) =>
    setBusy((prev) => {
      const next = new Set(prev)
      if (on) next.add(name)
      else next.delete(name)
      return next
    })

  const setRowError = (name: string, error: CoworkTeamError | null) =>
    setRowErrors((prev) => {
      const next = { ...prev }
      if (error) next[name] = error
      else delete next[name]
      return next
    })

  const run = (action: PendingAction) => {
    const name = action.user.name
    setRowBusy(name, true)
    setRowError(name, null)
    const done = () => {
      if (mounted.current) setRowBusy(name, false)
    }
    const fail = (err: unknown) => {
      if (!mounted.current) return
      setRowError(name, toCoworkTeamError(err))
      done()
    }
    if (action.kind === "reset") {
      adminUserResetPassword(name).then((reset) => {
        if (!mounted.current) return
        setSecret({
          kind: "reset",
          name: reset.name || name,
          password: reset.initialPassword,
        })
        done()
      }, fail)
      return
    }
    const call = action.kind === "disable" ? adminUserDisable : adminUserEnable
    call(name).then((state) => {
      if (!mounted.current) return
      setUsers((prev) =>
        prev
          ? prev.map((user) =>
              user.name === name ? { ...user, disabled: state.disabled } : user
            )
          : prev
      )
      done()
    }, fail)
  }

  // 要确认是本人的重置用自己的框（带密码输入），别的走下面的通用确认框
  const resetWithConfirm =
    pending?.kind === "reset" && resetConfirm !== null ? pending : null

  const confirmTexts = pending
    ? {
        disable: [
          t("adminConfirmDisableTitle", { name: pending.user.name }),
          t("adminConfirmDisableBody"),
        ],
        enable: [
          t("adminConfirmEnableTitle", { name: pending.user.name }),
          t("adminConfirmEnableBody"),
        ],
        reset: [
          t("adminConfirmResetTitle", { name: pending.user.name }),
          t("adminConfirmResetBody"),
        ],
      }[pending.kind]
    : null

  return (
    <div className="space-y-3">
      {secret && (
        <SecretNotice
          // 换了一个密码时复制状态从头来
          key={`${secret.kind}:${secret.name}:${secret.password}`}
          secret={secret}
          onDismiss={() => setSecret(null)}
        />
      )}
      {loadError ? (
        <TeamAdminErrorNotice error={loadError} portalUrl={portalUrl} />
      ) : users === null ? (
        <p className="text-xs text-muted-foreground">
          {t("adminMembersLoading")}
        </p>
      ) : (
        <>
          <AddUserForm
            portalUrl={portalUrl}
            onCreated={(next) => {
              setSecret(next)
              load()
            }}
          />
          {users.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t("adminMembersEmpty")}
            </p>
          ) : (
            <ul className="space-y-2">
              {users.map((user) => (
                <MemberRow
                  key={user.name}
                  user={user}
                  self={user.name === me}
                  busy={busy.has(user.name)}
                  error={rowErrors[user.name] ?? null}
                  portalUrl={portalUrl}
                  onAsk={setPending}
                />
              ))}
            </ul>
          )}
        </>
      )}
      {resetWithConfirm && resetConfirm && (
        <ResetPasswordDialog
          key={resetWithConfirm.user.name}
          user={resetWithConfirm.user}
          confirm={resetConfirm}
          portalUrl={portalUrl}
          onReset={(next) => {
            setPending(null)
            setRowError(resetWithConfirm.user.name, null)
            setSecret(next)
          }}
          onClose={() => setPending(null)}
        />
      )}
      <AlertDialog
        open={pending !== null && resetWithConfirm === null}
        onOpenChange={(open) => {
          if (!open) setPending(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmTexts?.[0]}</AlertDialogTitle>
            <AlertDialogDescription>{confirmTexts?.[1]}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("adminCancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const action = pending
                setPending(null)
                if (action) run(action)
              }}
            >
              {t("adminConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
