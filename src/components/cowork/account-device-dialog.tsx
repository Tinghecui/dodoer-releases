"use client"

// 「添加设备」对话框（`account-devices.tsx`）。先填名称、登录密码（开了两步验证的加
// 验证码），添加成功后换成地址和令牌。
//
// 令牌、密码、验证码只在这个组件自己的状态里：不写状态库、本地存储、提示条、日志、
// 错误上报。令牌默认不进页面结构，点「显示」才画出来。组件一卸载就都没了，所以关
// 对话框、离开页面、切到后台满 5 分钟都是调 `onClose` 让上层把它卸掉。

import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { Loader2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { teamDeviceAdd, type NewTeamDevice } from "@/lib/cowork/devices"
import { useCoworkText } from "@/lib/cowork/i18n"
import { toCoworkTeamError } from "@/lib/cowork/team"
import { copyTextToClipboard } from "@/lib/utils"

/** 切到后台这么久，没存下来的令牌就不留了。 */
export const DEVICE_SECRET_HIDDEN_MS = 5 * 60_000
const NAME_MAX = 40
const MASK = "•".repeat(16)

/** 离开页面、切到后台满 5 分钟时叫一次。后台的定时器可能被浏览器停掉，切回来再查。 */
function useLeavingPage(onLeave: () => void) {
  const latest = useRef(onLeave)
  useEffect(() => {
    latest.current = onLeave
  })
  useEffect(() => {
    let hiddenAt: number | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    const leave = () => latest.current()
    const onVisibility = () => {
      clearTimeout(timer)
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now()
        timer = setTimeout(leave, DEVICE_SECRET_HIDDEN_MS)
        return
      }
      if (hiddenAt !== null && Date.now() - hiddenAt >= DEVICE_SECRET_HIDDEN_MS)
        leave()
      hiddenAt = null
    }
    onVisibility()
    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("pagehide", leave)
    return () => {
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("pagehide", leave)
    }
  }, [])
}

export function AccountDeviceDialog({
  twoFactor,
  onChanged,
  onClose,
}: {
  twoFactor: boolean
  /** 添加了、或者不知道添加没添加：上层重新拉列表。不带令牌。 */
  onChanged: () => void
  onClose: () => void
}) {
  const [added, setAdded] = useState<NewTeamDevice | null>(null)
  const [busy, setBusy] = useState(false)
  useLeavingPage(onClose)
  const keepOpen = busy || added !== null
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        // 令牌只显示这一次：不能点一下外面、按一下 Esc 就没了
        showCloseButton={!keepOpen}
        onEscapeKeyDown={(event) => {
          if (keepOpen) event.preventDefault()
        }}
        onInteractOutside={(event) => {
          if (keepOpen) event.preventDefault()
        }}
      >
        {added ? (
          <AddedDevice device={added} onDone={onClose} />
        ) : (
          <AddDeviceForm
            twoFactor={twoFactor}
            busy={busy}
            onBusy={setBusy}
            onCancel={onClose}
            onAdded={(device) => {
              setAdded(device)
              onChanged()
            }}
            onUnsure={onChanged}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function Field({
  id,
  label,
  children,
}: {
  id?: string
  label: string
  children: ReactNode
}) {
  return (
    <div className="grid grid-cols-[5.5rem_minmax(0,1fr)] items-center gap-3">
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  )
}

function AddDeviceForm({
  twoFactor,
  busy,
  onBusy,
  onCancel,
  onAdded,
  onUnsure,
}: {
  twoFactor: boolean
  busy: boolean
  onBusy: (busy: boolean) => void
  onCancel: () => void
  onAdded: (device: NewTeamDevice) => void
  /** 没拿到令牌（超时、网关或服务器出错、响应残缺、对话框先关了）：服务器上可能已经多了一台。不带令牌。 */
  onUnsure: () => void
}) {
  const t = useCoworkText()
  const nameId = useId()
  const passwordId = useId()
  const codeId = useId()
  const [name, setName] = useState("")
  const [password, setPassword] = useState("")
  const [code, setCode] = useState("")
  // 拉列表以后才开的两步验证：控制面说还要验证码时补上那一行
  const [needsCode, setNeedsCode] = useState(twoFactor)
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const ready =
    name.trim() !== "" && password !== "" && (!needsCode || code.trim() !== "")

  const submit = async () => {
    if (!ready || busy) return
    onBusy(true)
    setError(null)
    try {
      const device = await teamDeviceAdd({
        name: name.trim(),
        password,
        ...(needsCode ? { code: code.trim() } : {}),
      })
      if (mounted.current) onAdded(device)
      // 对话框已经不在了：令牌到这里为止，不交给别处；只让列表多出那一台
      else onUnsure()
    } catch (err) {
      const e = toCoworkTeamError(err)
      if (e.code === "unknown") onUnsure()
      if (!mounted.current) return
      setError(e.message || t("accountDeviceAddFailed"))
      if (e.code === "second_factor_required") setNeedsCode(true)
      else if (e.code === "bad_code") setCode("")
      else setPassword("")
    } finally {
      if (mounted.current) onBusy(false)
    }
  }

  return (
    <form
      className="grid gap-6"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      <DialogHeader>
        <DialogTitle>{t("accountDeviceAdd")}</DialogTitle>
      </DialogHeader>
      <div className="space-y-3">
        <Field id={nameId} label={t("accountDeviceName")}>
          <Input
            id={nameId}
            value={name}
            maxLength={NAME_MAX}
            autoComplete="off"
            placeholder={t("accountDeviceNameExample")}
            disabled={busy}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field id={passwordId} label={t("accountDevicePassword")}>
          <Input
            id={passwordId}
            type="password"
            value={password}
            autoComplete="current-password"
            disabled={busy}
            onChange={(event) => setPassword(event.target.value)}
          />
        </Field>
        {needsCode && (
          <Field id={codeId} label={t("accountDeviceCode")}>
            <Input
              id={codeId}
              value={code}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoComplete="one-time-code"
              disabled={busy}
              onChange={(event) => setCode(event.target.value)}
            />
          </Field>
        )}
        {error !== null && (
          <p role="alert" className="text-xs break-words text-destructive">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={onCancel}
        >
          {t("serversCancel")}
        </Button>
        <Button type="submit" disabled={!ready || busy}>
          {busy && (
            <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
          )}
          {t("accountDeviceAddSubmit")}
        </Button>
      </DialogFooter>
    </form>
  )
}

function AddedDevice({
  device,
  onDone,
}: {
  device: NewTeamDevice
  onDone: () => void
}) {
  const t = useCoworkText()
  const [shown, setShown] = useState(false)
  return (
    <>
      <DialogHeader>
        <DialogTitle className="break-words">
          {t("accountDeviceAdded", { name: device.name })}
        </DialogTitle>
      </DialogHeader>
      <div className="space-y-3">
        <SecretField
          label={t("serversUrl")}
          value={device.url}
          text={device.url}
        />
        <SecretField
          label={t("accountDeviceToken")}
          value={device.token}
          text={shown ? device.token : MASK}
          // 剪贴板用不了时画出来，自己选中复制
          onCopyFailed={() => setShown(true)}
        />
        <p className="text-xs text-muted-foreground">
          {t("accountDeviceTokenOnce")}
        </p>
      </div>
      <DialogFooter>
        <Button variant="ghost" onClick={() => setShown((v) => !v)}>
          {t(shown ? "accountDeviceHide" : "accountDeviceShow")}
        </Button>
        <Button onClick={onDone}>{t("accountDeviceSaved")}</Button>
      </DialogFooter>
    </>
  )
}

/**
 * 一行「名称 · 值 · 复制」。用普通文字画，不用密码框：密码框里的值浏览器会问要不要
 * 存进密码管理器。
 */
function SecretField({
  label,
  value,
  text,
  onCopyFailed,
}: {
  label: string
  value: string
  text: string
  onCopyFailed?: () => void
}) {
  const t = useCoworkText()
  const labelId = useId()
  const buttonId = useId()
  const [copied, setCopied] = useState(false)
  return (
    <div className="grid grid-cols-[3.5rem_minmax(0,1fr)_auto] items-center gap-3">
      <span id={labelId} className="text-sm font-medium">
        {label}
      </span>
      <code
        dir="ltr"
        translate="no"
        className="rounded-md bg-muted px-2 py-1.5 text-start text-xs break-all select-all"
      >
        {text}
      </code>
      <Button
        id={buttonId}
        variant="outline"
        size="sm"
        className="min-w-17"
        aria-labelledby={`${labelId} ${buttonId}`}
        onClick={() => {
          void copyTextToClipboard(value).then((ok) => {
            setCopied(ok)
            if (!ok) onCopyFailed?.()
          })
        }}
      >
        {t(copied ? "aiAccCcrCopied" : "adminAiCopy")}
      </Button>
    </div>
  )
}
