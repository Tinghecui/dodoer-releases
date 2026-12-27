"use client"

// 「设置 → 账户」的「我的设备」：连工作环境的 App、桌面版，一台一行，能吊销；最后一行
// 是台数和「添加设备」。凭设备令牌连的窗口、iPhone 应用不能在这里添加，按钮去门户。
// 老控制面没有这几个操作时只有一行「在门户里管理」。

import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react"
import { Loader2 } from "lucide-react"
import { useLocale } from "next-intl"
import { toast } from "sonner"

import { AccountDeviceDialog } from "@/components/cowork/account-device-dialog"
import {
  AccountPortalButton,
  AccountRow,
  AccountRowButton,
  AccountRowName,
  AccountRowNote,
  AccountSection,
} from "@/components/cowork/account-rows"
import { teamTimeText } from "@/components/cowork/project-inbox"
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
import { useIsMobile } from "@/hooks/use-mobile"
import {
  DEVICES_CAPABILITY,
  teamDeviceRevoke,
  teamDevices,
  type TeamDevice,
  type TeamDeviceList,
} from "@/lib/cowork/devices"
import { useCoworkText } from "@/lib/cowork/i18n"
import { TEAM_SIGNED_OUT_CODE, toCoworkTeamError } from "@/lib/cowork/team"
import { isIosShell } from "@/lib/transport/detect"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"

/** 这一组右边的按钮一样宽。 */
const ACTION_WIDTH = "min-w-26"

export function AccountDevices({
  onOpenPortal,
}: {
  onOpenPortal: (path: string) => void
}) {
  const t = useCoworkText()
  const supported = useCoworkTeamStore(
    (s) => s.status?.capabilities?.includes(DEVICES_CAPABILITY) ?? false
  )
  return (
    <AccountSection title={t("accountDevices")}>
      {supported ? (
        <DeviceRows onOpenPortal={onOpenPortal} />
      ) : (
        <AccountRow
          actions={
            <AccountPortalButton
              label={t("accountDevicesManage")}
              onClick={() => onOpenPortal("/me")}
            />
          }
        />
      )}
    </AccountSection>
  )
}

function DeviceRows({
  onOpenPortal,
}: {
  onOpenPortal: (path: string) => void
}) {
  const t = useCoworkText()
  const [data, setData] = useState<TeamDeviceList | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  // 要吊销哪一台；关框以后留着，收起的动画里名字不会先没了
  const [target, setTarget] = useState<TeamDevice | null>(null)
  const [confirming, setConfirming] = useState(false)
  // 正在吊销的、没吊销成的（编号 → 原因）
  const [revoking, setRevoking] = useState<string | null>(null)
  const [failed, setFailed] = useState<Readonly<Record<string, string>>>({})
  const mounted = useRef(true)
  const seq = useRef(0)

  const load = useCallback(() => {
    const mine = ++seq.current
    const current = () => mounted.current && mine === seq.current
    teamDevices().then(
      (list) => {
        if (!current()) return
        setData(list)
        setError(null)
      },
      (err: unknown) => {
        const e = toCoworkTeamError(err)
        if (current() && e.code !== TEAM_SIGNED_OUT_CODE)
          setError(e.message || e.code)
      }
    )
  }, [])

  useEffect(() => {
    mounted.current = true
    load()
    // 去门户添加、吊销完切回来
    window.addEventListener("focus", load)
    return () => {
      mounted.current = false
      window.removeEventListener("focus", load)
    }
  }, [load])

  const revoke = async (device: TeamDevice) => {
    setRevoking(device.id)
    setFailed({})
    try {
      const closed = await teamDeviceRevoke(device.id)
      if (!closed)
        toast.warning(t("accountDeviceStillOpen", { name: device.name }))
      if (!mounted.current) return
      setData(
        (prev) =>
          prev && {
            ...prev,
            devices: prev.devices.filter((d) => d.id !== device.id),
          }
      )
    } catch (err) {
      const e = toCoworkTeamError(err)
      if (mounted.current) setFailed({ [device.id]: e.message || e.code })
    } finally {
      if (mounted.current) {
        setRevoking(null)
        // 没吊销成也重新拉：可能别处已经吊销了，或者吊销了、只是响应没回来
        load()
      }
    }
  }

  const canAdd = data?.add && !isIosShell() ? data.add : null

  return (
    <>
      {error !== null && (
        <AccountRow
          actions={
            <Button
              variant="outline"
              size="sm"
              className={ACTION_WIDTH}
              onClick={load}
            >
              {t("serversRememberRetry")}
            </Button>
          }
        >
          <p role="alert" className="text-xs break-words text-destructive">
            {t("inboxHandoffsFailed", { message: error })}
          </p>
        </AccountRow>
      )}
      {data === null && error === null && (
        <AccountRow>
          <Loader2
            aria-hidden="true"
            className="my-2 size-4 animate-spin text-muted-foreground"
          />
        </AccountRow>
      )}
      {data && data.devices.length > 0 && (
        <ul className="divide-y divide-border/60">
          {data.devices.map((device) => (
            <DeviceRow
              key={device.id}
              device={device}
              busy={revoking === device.id}
              disabled={revoking !== null}
              error={failed[device.id]}
              onRevoke={() => {
                setTarget(device)
                setConfirming(true)
              }}
            />
          ))}
        </ul>
      )}
      {data && (
        <AccountRow
          actions={
            canAdd ? (
              <Button
                variant="outline"
                size="sm"
                className={ACTION_WIDTH}
                disabled={data.devices.length >= data.max}
                onClick={() => setAdding(true)}
              >
                {t("accountDeviceAdd")}
              </Button>
            ) : (
              <AccountPortalButton
                className={ACTION_WIDTH}
                label={t("accountDeviceAdd")}
                onClick={() => onOpenPortal("/me")}
              />
            )
          }
        >
          <AccountRowNote>
            {data.devices.length} / {data.max}
          </AccountRowNote>
        </AccountRow>
      )}
      {adding && canAdd && (
        <AccountDeviceDialog
          twoFactor={canAdd.twoFactor}
          onChanged={load}
          onClose={() => setAdding(false)}
        />
      )}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("accountDeviceRevokeTitle", { name: target?.name ?? "" })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t(
                target?.current
                  ? "accountDeviceRevokeSelf"
                  : "accountDeviceRevokeBody"
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("serversCancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (target) void revoke(target)
              }}
            >
              {t("accountDeviceRevoke")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

function DeviceRow({
  device,
  busy,
  disabled,
  error,
  onRevoke,
}: {
  device: TeamDevice
  busy: boolean
  disabled: boolean
  error: string | undefined
  onRevoke: () => void
}) {
  const t = useCoworkText()
  const locale = useLocale()
  const mobile = useIsMobile()
  const nameId = useId()
  const note = [
    t(
      device.kind === "desktop" ? "accountDeviceDesktop" : "accountDeviceClient"
    ),
    device.lastUsedAt
      ? teamTimeText(device.lastUsedAt, locale)
      : t("accountDeviceUnused"),
    // 手机宽度放不下；「这台」的地址不用说
    mobile || device.current ? null : device.lastIp,
  ].filter((part) => part !== null)
  return (
    <li>
      <AccountRow
        actions={
          <AccountRowButton
            nameId={nameId}
            className={`${ACTION_WIDTH} text-destructive hover:text-destructive`}
            disabled={disabled}
            onClick={onRevoke}
          >
            {busy && (
              <Loader2 aria-hidden="true" className="size-3 animate-spin" />
            )}
            {t("accountDeviceRevoke")}
          </AccountRowButton>
        }
      >
        <AccountRowName
          id={nameId}
          name={device.name}
          badge={device.current ? t("accountDeviceCurrent") : undefined}
          tone="ok"
        />
        <AccountRowNote>
          {note.map((part, i) => (
            // 每一段各按自己的方向排：阿拉伯语里 IPv6 地址不会被拆开
            <Fragment key={i}>
              {i > 0 && " · "}
              <bdi>{part}</bdi>
            </Fragment>
          ))}
        </AccountRowNote>
        {error !== undefined && (
          <p role="alert" className="text-xs break-words text-destructive">
            {t("accountDeviceRevokeFailed", { message: error })}
          </p>
        )}
      </AccountRow>
    </li>
  )
}
