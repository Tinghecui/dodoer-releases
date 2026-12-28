"use client"

// 「设置 → 团队管理」的「智能体」标签（抢先版 7b），只有兼管理员有：全机装一份、
// 所有员工共用的智能体命令行和 ACP 适配器，看版本、装 / 升级。
//
// 打开时让服务端查一次最新版，「检查更新」再查。装在服务端后台跑：点下去马上回
// 「安装中」，这里每 3 秒问一次进度（不查最新版），直到「完成」或「失败」。
// 点安装前先确认：这是全机操作，影响所有员工。谁能做全由服务端判断。

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { Loader2 } from "lucide-react"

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
import {
  adminAgents,
  adminAgentsInstall,
  type AdminAgents,
  type AdminAgentsInstall,
} from "@/lib/cowork/admin"
import { compareVersions } from "@/lib/cowork/compat"
import { useCoworkText } from "@/lib/cowork/i18n"
import { toCoworkTeamError, type CoworkTeamError } from "@/lib/cowork/team"
import { cn } from "@/lib/utils"
import { TeamAdminErrorNotice } from "./team-admin-members"

/** 装的时候隔多久问一次进度。 */
export const AGENTS_INSTALL_POLL_MS = 3000

type Text = ReturnType<typeof useCoworkText>

/** 要装的那一个：名字和版本。 */
interface InstallPick {
  cli: string
  version: string
}

/**
 * 命令行要装成哪一版：没装就装最新版；装了的，只有最新版比它新才给「升级」。
 * 装着预发布版、镜像落后时，装着的可能比「最新」还新，不能叫人升级到更低的
 * 版本；读不懂的版本号也不给按钮。
 */
export function cliInstallTarget(
  version: string | null,
  latest: string | null
): string | null {
  if (!latest) return null
  if (!version) return latest
  return compareVersions(latest, version) > 0 ? latest : null
}

/** 问进度时服务端不查最新版：沿用上一次查到的。 */
function keepLatest(prev: AdminAgents | null, next: AdminAgents): AdminAgents {
  if (!prev) return next
  const known = new Map(prev.clis.map((c) => [c.cli, c.latest]))
  return {
    ...next,
    clis: next.clis.map((c) => ({
      ...c,
      latest: c.latest ?? known.get(c.cli) ?? null,
    })),
  }
}

function stateLabel(state: string, t: Text): string {
  if (state === "running") return t("adminAgentsStateRunning")
  if (state === "ok") return t("adminAgentsStateOk")
  if (state === "failed") return t("adminAgentsStateFailed")
  return state
}

function timeText(iso: string | null): string | null {
  if (!iso) return null
  const at = new Date(iso)
  return Number.isNaN(at.getTime()) ? iso : at.toLocaleString()
}

function InstallRecord({ install }: { install: AdminAgentsInstall }) {
  const t = useCoworkText()
  const running = install.state === "running"
  const meta = [install.by, timeText(install.startedAt)].filter(Boolean)
  return (
    <section
      role="status"
      data-agents-install={install.state}
      className="space-y-1 rounded-lg border border-border p-3 text-xs"
    >
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {running && (
          <Loader2 aria-hidden="true" className="size-3 animate-spin" />
        )}
        <span
          className={cn(
            "font-medium",
            install.state === "ok" && "text-emerald-700 dark:text-emerald-400",
            install.state === "failed" && "text-destructive"
          )}
        >
          {stateLabel(install.state, t)}
        </span>
        <span>{install.summary ?? install.error}</span>
      </p>
      {meta.length > 0 && (
        <p className="text-muted-foreground">{meta.join(" · ")}</p>
      )}
    </section>
  )
}

const ROW = "grid grid-cols-[10rem_7rem_7rem_1fr] items-center gap-2 px-3"

function VersionCell({ version }: { version: string | null }) {
  const t = useCoworkText()
  return version ? (
    <span dir="ltr">{version}</span>
  ) : (
    <span className="text-amber-700 dark:text-amber-400">
      {t("adminAgentsNotInstalled")}
    </span>
  )
}

function AgentList({
  title,
  third,
  rows,
}: {
  title: string
  third: string
  rows: ReactNode
}) {
  const t = useCoworkText()
  return (
    <section className="space-y-1">
      <h2 className="text-xs font-semibold">{title}</h2>
      <div className={cn(ROW, "text-xs text-muted-foreground")}>
        <span />
        <span>{t("adminAgentsInstalled")}</span>
        <span>{third}</span>
      </div>
      <ul className="space-y-1">{rows}</ul>
    </section>
  )
}

export function TeamAdminAgents({ portalUrl }: { portalUrl: string | null }) {
  const t = useCoworkText()
  const [data, setData] = useState<AdminAgents | null>(null)
  const [checking, setChecking] = useState(true)
  // 读不到（打开、检查更新、问进度时）：问进度的也停下，等人点「检查更新」
  const [error, setError] = useState<CoworkTeamError | null>(null)
  // 点安装没成（已经有一次在装、版本不对……）：不挡问进度
  const [installError, setInstallError] = useState<CoworkTeamError | null>(null)
  const [confirm, setConfirm] = useState<InstallPick | null>(null)
  const [starting, setStarting] = useState(false)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // 查一次（带最新版）：打开时、点「检查更新」时
  const load = useCallback(() => {
    adminAgents(true).then(
      (next) => {
        if (!mounted.current) return
        setData(next)
        setChecking(false)
      },
      (err: unknown) => {
        if (!mounted.current) return
        setError(toCoworkTeamError(err))
        setChecking(false)
      }
    )
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const check = () => {
    setChecking(true)
    setError(null)
    load()
  }

  const running = data?.install?.state === "running"

  useEffect(() => {
    if (!running || error) return
    const timer = setTimeout(() => {
      adminAgents().then(
        (next) => {
          if (mounted.current) setData((prev) => keepLatest(prev, next))
        },
        (err: unknown) => {
          if (mounted.current) setError(toCoworkTeamError(err))
        }
      )
    }, AGENTS_INSTALL_POLL_MS)
    return () => clearTimeout(timer)
  }, [data, running, error])

  const install = (pick: InstallPick) => {
    setStarting(true)
    setInstallError(null)
    adminAgentsInstall({ [pick.cli]: pick.version }).then(
      (state) => {
        if (!mounted.current) return
        setStarting(false)
        if (state)
          setData((prev) => (prev ? { ...prev, install: state } : prev))
      },
      (err: unknown) => {
        if (!mounted.current) return
        setStarting(false)
        setInstallError(toCoworkTeamError(err))
        // 别人刚点过、正在装：看一眼现在装到哪了，在装就接着问
        adminAgents().then(
          (next) => {
            if (mounted.current) setData((prev) => keepLatest(prev, next))
          },
          () => {}
        )
      }
    )
  }

  const locked = checking || starting || running

  const action = (
    cli: string,
    version: string | null,
    to: string | null,
    upgrade: boolean
  ) =>
    to && to !== version ? (
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={locked}
        onClick={() => setConfirm({ cli, version: to })}
      >
        {upgrade && version
          ? t("adminAgentsUpgrade", { version: to })
          : t("adminAgentsInstall", { version: to })}
      </Button>
    ) : null

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={checking || starting}
          onClick={check}
        >
          {checking && (
            <Loader2 aria-hidden="true" className="size-3 animate-spin" />
          )}
          {t("adminAgentsRefresh")}
        </Button>
        {starting && (
          <Loader2
            aria-hidden="true"
            className="size-3 animate-spin text-muted-foreground"
          />
        )}
      </div>
      {error && <TeamAdminErrorNotice error={error} portalUrl={portalUrl} />}
      {installError && (
        <TeamAdminErrorNotice error={installError} portalUrl={portalUrl} />
      )}
      {!data && checking && (
        <p className="text-xs text-muted-foreground">
          {t("adminAgentsLoading")}
        </p>
      )}
      {data?.install && <InstallRecord install={data.install} />}
      {data && (
        <AgentList
          title={t("adminAgentsClis")}
          third={t("adminAgentsLatest")}
          rows={data.clis.map((c) => (
            <li
              key={c.cli}
              data-agent-cli={c.cli}
              className={cn(
                ROW,
                "rounded-lg border border-border py-2 text-xs"
              )}
            >
              <span dir="ltr" className="font-medium">
                {c.cli}
              </span>
              <VersionCell version={c.version} />
              <span dir="ltr" className="text-muted-foreground">
                {c.latest ?? "—"}
              </span>
              <span className="justify-self-end">
                {action(
                  c.cli,
                  c.version,
                  cliInstallTarget(c.version, c.latest),
                  true
                )}
              </span>
            </li>
          ))}
        />
      )}
      {data && data.adapters.length > 0 && (
        <AgentList
          title={t("adminAgentsAdapters")}
          third={t("adminAgentsPinned")}
          rows={data.adapters.map((a) => (
            <li
              key={a.cli}
              data-agent-cli={a.cli}
              className={cn(
                ROW,
                "rounded-lg border border-border py-2 text-xs"
              )}
            >
              <span dir="ltr" className="font-medium">
                {a.cli}
              </span>
              <VersionCell version={a.version} />
              <span dir="ltr" className="text-muted-foreground">
                {a.pinned ?? "—"}
              </span>
              <span className="justify-self-end">
                {action(a.cli, a.version, a.pinned, false)}
              </span>
            </li>
          ))}
        />
      )}
      <AlertDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm &&
                t("adminAgentsConfirmTitle", {
                  cli: confirm.cli,
                  version: confirm.version,
                })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("adminAgentsConfirmBody")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("aiAccCancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const pick = confirm
                setConfirm(null)
                if (pick) install(pick)
              }}
            >
              {t("adminAgentsConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
