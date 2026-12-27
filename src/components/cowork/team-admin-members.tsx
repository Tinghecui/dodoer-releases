"use client"

// 「设置 → 团队管理」的「成员」标签（#1882 第 2 行），只有兼管理员的员工有：
// 成员列表（登录名、显示名、在用 / 已停用、是不是兼管理员、所在的组）、开通
// 员工、停用 / 启用、重置密码，展开一行看 ccr 并安装 / 启用 / 停用。控制面能替
// 员工配 AI 账户时（抢先版 7b），展开的一行上面多一块他的 AI 账户和「从同事复制」。
// 展开后分「AI 账户」「ccr」两块，只画现在能点的按钮（第三轮 U3）。
//
// 谁能做什么全由服务端判断；出错时 `forbidden`、`not_implemented`、登录过期
// 给固定的一句，别的错误码一律显示服务端给的 message（给人看的中文）。
// 初始密码、新密码只放在这个组件的内存里显示一次：不进 store、不落盘、不打
// 日志，关掉提示或离开这一页就没了。

import { useCallback, useEffect, useId, useRef, useState } from "react"
import { ChevronRight, Loader2, Route } from "lucide-react"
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
import { AiAccountsPanel } from "@/components/cowork/ai-accounts-panel"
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
  adminUsers,
  type AdminCcr,
  type AdminUser,
} from "@/lib/cowork/admin"
import { adminAiAccountCopy, ccrInUse } from "@/lib/cowork/ai-accounts"
import { ccrVersionNewer } from "@/lib/cowork/ccr-version"
import { useCoworkText } from "@/lib/cowork/i18n"
import {
  CoworkTeamError,
  TEAM_SIGNED_OUT_CODE,
  toCoworkTeamError,
} from "@/lib/cowork/team"
import { cn, copyTextToClipboard } from "@/lib/utils"

// 第一次拿到的最新版本是空的（控制面刚起来、还没问过中继）：隔这么久再拿一次
const CCR_LATEST_RETRY_MS = 4000
const CCR_LATEST_RETRY_MAX = 3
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

/** 展开一行时两块里的按钮：字和正文一样 13 像素，和 AI 账户条上的按钮一样高。 */
const BLOCK_BUTTON = "h-7 text-[13px]"

/**
 * 展开一行时的「ccr」那块：一行写完状态和现在能点的按钮，下面是绑定、进度和
 * 装了没登录时的说明。
 *
 * 只画现在能点的按钮（第三轮 U3）：没装只有「安装」；装了是「启用 ccr」「停用
 * ccr」里和当前状态相反的那个（#1966），加「更新」（和安装是同一个调用）。还在
 * 读状态时一个都不画；读不出来只剩「安装」（原来这时也只有它点得了）。等服务端
 * 回、还在安装时，画着的按钮锁住，不收起来。
 *
 * 服务端回了绑定字段时（#2071）多一行「绑的是谁的中继账户」，和「用我的
 * ccr」或「收回」「重新写入登录」；服务器太老不回这些字段时界面和原来一样。
 *
 * `ccr_install` 在服务端要等十几秒才回（#1966）：等的这段时间显示「正在安装」
 * 和转圈；装完说清楚现在是不是已经启用（服务端装完可能顺手启用，会改掉这位
 * 同事的工作区走哪个 Claude）。
 */
function CcrPanel({
  name,
  portalUrl,
  onInUseChange,
}: {
  name: string
  portalUrl: string | null
  /** 这个员工的 Claude 是不是确定走 ccr（还不知道是 null）：上面「AI 账户」的按钮要写 */
  onInUseChange?: (inUse: boolean | null) => void
}) {
  const t = useTranslations("CoworkTeam")
  const ct = useCoworkText()
  const [ccr, setCcr] = useState<AdminCcr | null>(null)
  const inUse = ccr ? ccrInUse(ccr) : null
  useEffect(() => {
    onInUseChange?.(inUse)
  }, [inUse, onInUseChange])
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

  // 控制面刚起来：第一次看装着 ccr 的人时它还没问过中继，回的 latest 是空的
  // （同时在后台去问）。过几秒自己再看一次，拿到为止，最多三次——和设置里
  // 本人那块一个办法。查失败的、老控制面、没装的、正在装的不算。
  const [latestRetries, setLatestRetries] = useState(0)
  const latestPending =
    !!ccr &&
    ccr.latestKnown &&
    ccr.installed &&
    !ccr.latest &&
    !ccr.latestError &&
    !ccr.installing &&
    !busy
  useEffect(() => {
    if (!latestPending || latestRetries >= CCR_LATEST_RETRY_MAX) return
    const timer = setTimeout(() => {
      // 记数也是为了再等一轮：拿回来的还是空的时，别的依赖都没变
      setLatestRetries((n) => n + 1)
      adminCcr(name).then(
        (next) => {
          if (mounted.current) setCcr(next)
        },
        // 只是顺手补一个版本号：没拿到不报错，也不再试
        () => {
          if (mounted.current) setLatestRetries(CCR_LATEST_RETRY_MAX)
        }
      )
    }, CCR_LATEST_RETRY_MS)
    return () => clearTimeout(timer)
  }, [latestPending, latestRetries, name])

  const locked = busy || ccr?.installing === true
  // 点下安装、还没回：用「正在安装」；回了 `installing`、在轮询：用「还在安装」
  const installing = pending === "install" || ccr?.installing === true
  // 展开后第一次读状态还没回：不知道能点什么，一个按钮都不画
  const reading = ccr === null && busy && pending === null

  // 还在安装时状态由转圈的那行说明代替
  let state: string | null = null
  if (!ccr || ccr.installing) state = null
  else if (!ccr.installed) state = ct("adminCcrStateNotInstalled")
  else if (!ccr.loggedIn) state = ct("adminCcrStateNotLoggedIn")
  else state = ct("adminCcrStateLoggedIn")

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
    <div
      role="group"
      aria-label={t("adminCcrShow")}
      className="space-y-1.5 rounded-md border bg-muted/40 px-3 py-2"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="flex items-center gap-1.5 font-medium">
          <Route
            aria-hidden="true"
            className="size-3.5 text-muted-foreground"
          />
          {t("adminCcrShow")}
        </span>
        {reading && (
          <span className="text-muted-foreground">
            {ct("adminCcrStateLoading")}
          </span>
        )}
        {state && <span>{state}</span>}
        {ccr && (
          <span className="text-muted-foreground">
            {ccr.enabled ? t("adminCcrOn") : t("adminCcrOff")}
          </span>
        )}
        {ccr?.version && (
          <span dir="ltr" className="text-muted-foreground">
            {t("adminCcrVersion", { version: ccr.version })}
          </span>
        )}
        {ccr && ccrVersionNewer(ccr.version, ccr.latest) && (
          <span
            data-testid="cowork-admin-ccr-new-version"
            className="text-amber-700 dark:text-amber-400"
          >
            {ct("adminCcrNewVersion", { latest: ccr.latest ?? "" })}
          </span>
        )}
        {!reading && (
          <div className="flex flex-wrap gap-2">
            {ccr?.installed && !ccr.enabled && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className={BLOCK_BUTTON}
                disabled={locked}
                onClick={() => run("enable", () => adminCcrEnable(name))}
              >
                {t("adminCcrEnable")}
              </Button>
            )}
            {ccr?.enabled && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className={BLOCK_BUTTON}
                disabled={locked}
                onClick={() => run("disable", () => adminCcrDisable(name))}
              >
                {t("adminCcrDisable")}
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="outline"
              className={BLOCK_BUTTON}
              disabled={locked}
              onClick={() => run("install", () => adminCcrInstall(name))}
            >
              {ccr?.installed
                ? ct("adminCcrUpdate")
                : ct("adminCcrInstallAction")}
            </Button>
            {ccr && !binding && ccr.bindable && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className={BLOCK_BUTTON}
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
                  className={BLOCK_BUTTON}
                  disabled={locked}
                  onClick={() => setConfirmUnbind(true)}
                >
                  {t("adminCcrUnbind")}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className={BLOCK_BUTTON}
                  disabled={locked}
                  onClick={() => run("relogin", () => adminCcrRelogin(name))}
                >
                  {t("adminCcrRelogin")}
                </Button>
              </>
            )}
          </div>
        )}
      </div>
      {bindingText && <p>{bindingText}</p>}
      {bindWorking && (
        <p
          role="status"
          className="flex items-center gap-1.5 text-muted-foreground"
        >
          <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
          {t("adminCcrBindWorking")}
        </p>
      )}
      {installing && (
        <p
          role="status"
          className="flex items-center gap-1.5 text-muted-foreground"
        >
          <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
          {pending === "install"
            ? t("adminCcrInstallingNow", { seconds: installSeconds })
            : t("adminCcrInstalling")}
        </p>
      )}
      {afterInstall && !installing && ccr?.installed && (
        <p role="status">
          {ccr.enabled
            ? t("adminCcrInstalledEnabled")
            : t("adminCcrInstalledNotEnabled")}
        </p>
      )}
      {ccr && ccr.installed && !ccr.loggedIn && !ccr.installing && !binding && (
        <p className="text-muted-foreground">{t("adminCcrLoginHint")}</p>
      )}
      {error && (
        <TeamAdminErrorNotice
          error={error}
          portalUrl={portalUrl}
          className="text-[13px]"
        />
      )}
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

function userText(user: AdminUser): string {
  return user.label === user.name ? user.name : `${user.label} (${user.name})`
}

/**
 * 展开一行时的「AI 账户」那块（抢先版 7b）：设置 → 智能体里的那个面板，换成替
 * 这个员工配。条的右边「从同事复制…」（第三轮 U3）：点了才出下拉，选了人才有
 * 「复制」，再点一次收起；用另一个员工的整套 AI 账户（含 key）覆盖他现在的，先
 * 确认；复制完收起下拉，面板重新读一次。
 */
function MemberAiAccounts({
  name,
  sources,
  portalUrl,
  viaCcr,
}: {
  name: string
  /** 能从谁那里复制（不含他自己）。 */
  sources: AdminUser[]
  portalUrl: string | null
  /** 他的 Claude 是不是确定走 ccr；还不知道是 null */
  viaCcr: boolean | null
}) {
  const t = useTranslations("CoworkTeam")
  const ct = useCoworkText()
  const [picking, setPicking] = useState(false)
  const [from, setFrom] = useState("")
  const [confirming, setConfirming] = useState(false)
  const [copying, setCopying] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)
  const [error, setError] = useState<CoworkTeamError | null>(null)
  // 复制完换一个 key，面板重新读
  const [loaded, setLoaded] = useState(0)
  const pickButton = useRef<HTMLButtonElement>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // 复制完「复制」随下拉一起收掉：焦点交给「从同事复制…」，不掉到页面顶上。
  // 放在 effect 里：复制中这个按钮是禁用的，要等这次渲染把它放开才聚焦得上
  useEffect(() => {
    if (loaded > 0) pickButton.current?.focus()
  }, [loaded])

  const copy = (source: string) => {
    setCopying(true)
    setError(null)
    setCopied(null)
    adminAiAccountCopy(name, source).then(
      () => {
        if (!mounted.current) return
        setCopying(false)
        setCopied(source)
        setFrom("")
        setPicking(false)
        setLoaded((n) => n + 1)
      },
      (err: unknown) => {
        if (!mounted.current) return
        setCopying(false)
        setError(toCoworkTeamError(err))
      }
    )
  }

  const togglePicking = () => {
    setPicking((open) => !open)
    setFrom("")
    setCopied(null)
    setError(null)
  }

  return (
    <div role="group" aria-label={ct("aiAccTitle")} className="space-y-2">
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1 basis-80">
          <AiAccountsPanel key={loaded} target={name} targetCcrInUse={viaCcr} />
        </div>
        {sources.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 pt-2">
            <Button
              ref={pickButton}
              type="button"
              size="xs"
              variant="outline"
              className={BLOCK_BUTTON}
              aria-expanded={picking}
              disabled={copying}
              onClick={togglePicking}
            >
              {ct("adminAiCopyFromOpen")}
            </Button>
            {picking && (
              <select
                aria-label={ct("adminAiCopyFrom")}
                value={from}
                disabled={copying}
                onChange={(event) => setFrom(event.target.value)}
                className="h-7 min-w-40 rounded-md border border-input bg-background px-2"
              >
                <option value="">—</option>
                {sources.map((user) => (
                  <option key={user.name} value={user.name}>
                    {userText(user)}
                  </option>
                ))}
              </select>
            )}
            {picking && from && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className={BLOCK_BUTTON}
                disabled={copying}
                onClick={() => setConfirming(true)}
              >
                {copying && (
                  <Loader2 aria-hidden="true" className="size-3 animate-spin" />
                )}
                {ct("adminAiCopy")}
              </Button>
            )}
            {copied && (
              <span role="status" className="text-muted-foreground">
                {ct("adminAiCopied", { from: copied })}
              </span>
            )}
          </div>
        )}
      </div>
      {error && (
        <TeamAdminErrorNotice
          error={error}
          portalUrl={portalUrl}
          className="text-[13px]"
        />
      )}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {ct("adminAiCopyConfirmTitle", { name, from })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {ct("adminAiCopyConfirmBody", { name, from })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("adminCancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirming(false)
                if (from) copy(from)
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

function MemberRow({
  user,
  self,
  busy,
  error,
  portalUrl,
  onAsk,
  aiAccounts,
  copySources,
}: {
  user: AdminUser
  self: boolean
  busy: boolean
  error: CoworkTeamError | null
  portalUrl: string | null
  onAsk: (action: PendingAction) => void
  /** 控制面能替员工配 AI 账户：展开时多一块 AI 账户。 */
  aiAccounts: boolean
  copySources: AdminUser[]
}) {
  const t = useTranslations("CoworkTeam")
  const ct = useCoworkText()
  const [open, setOpen] = useState(false)
  // 他的 Claude 是不是确定走 ccr：下面 ccr 那一块问到了，告诉上面的「AI 账户」
  const [memberCcrInUse, setMemberCcrInUse] = useState<boolean | null>(null)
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
          {aiAccounts ? ct("adminAiShow") : t("adminCcrShow")}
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
      {open && (
        <div className="space-y-2 border-t border-border px-3 py-2 text-[13px]">
          {aiAccounts && (
            <MemberAiAccounts
              name={user.name}
              sources={copySources.filter((other) => other.name !== user.name)}
              portalUrl={portalUrl}
              viaCcr={memberCcrInUse}
            />
          )}
          <CcrPanel
            name={user.name}
            portalUrl={portalUrl}
            onInUseChange={setMemberCcrInUse}
          />
        </div>
      )}
    </li>
  )
}

export function TeamAdminMembers({
  me,
  portalUrl,
  aiAccounts = false,
  onUsers,
}: {
  /** 自己的登录名：自己那一行不画「停用」。 */
  me: string
  portalUrl: string | null
  /** 控制面能替员工配 AI 账户（status 的 capabilities 有 admin_agents）。 */
  aiAccounts?: boolean
  /** 名单读到了、变了：页标题旁的标记要画真的同事。 */
  onUsers?: (users: readonly AdminUser[]) => void
}) {
  const t = useTranslations("CoworkTeam")
  const [users, setUsers] = useState<AdminUser[] | null>(null)
  useEffect(() => {
    if (users) onUsers?.(users)
  }, [users, onUsers])
  const [loadError, setLoadError] = useState<CoworkTeamError | null>(null)
  const [secret, setSecret] = useState<OneTimeSecret | null>(null)
  const [pending, setPending] = useState<PendingAction | null>(null)
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set())
  const [rowErrors, setRowErrors] = useState<
    Readonly<Record<string, CoworkTeamError>>
  >({})
  const mounted = useRef(true)

  const load = useCallback(() => {
    adminUsers().then(
      (next) => {
        if (!mounted.current) return
        setUsers(next)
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

  // 从同事复制 AI 账户：只从在用的人那里复制
  const copySources = users?.filter((user) => !user.disabled) ?? []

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
                  aiAccounts={aiAccounts}
                  copySources={copySources}
                />
              ))}
            </ul>
          )}
        </>
      )}
      <AlertDialog
        open={pending !== null}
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
