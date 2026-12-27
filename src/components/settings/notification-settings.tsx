"use client"

/**
 * 「设置 → 通知」：原来分在「常规」（桌面通知、提示音、手机通知）和「消息
 * 渠道」（机器人推送哪些事件）里的选择，合成一张表。一行一个事件，一列一种
 * 通知方式；手机布局放不下四列，顶上切换，一次看一列。
 *
 * 只是换了地方：桌面、声音还是那两个 localStorage 键（`desktop-notification-
 * prefs.ts`、`notification-sound-prefs.ts`，改了立即写），手机还是控制面的
 * `cowork_notify`，机器人还是 `chat_event_filter` 那几个接口。
 *
 * 还没配置好的一列（浏览器没给权限、没有登记过手机、没有渠道和 Webhook）整列
 * 合成一个「去设置」；没有这个事件的格子是「—」。
 */

import {
  Fragment,
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { ClearUnreadSettingsSection } from "@/components/settings/clear-unread-settings"
import { ScopeMark, type ScopeMarkKind } from "@/components/settings/scope-mark"
import { useSettingsTarget } from "@/components/settings/settings-scope"
import { useBotEvents } from "@/components/settings/use-bot-events"
import { usePhoneNotifications } from "@/components/settings/use-phone-notifications"
import { WindowAttentionSettingsSection } from "@/components/settings/window-attention-settings"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Slider } from "@/components/ui/slider"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useIsMobile } from "@/hooks/use-mobile"
import { usePlatform } from "@/hooks/use-platform"
import { toErrorMessage } from "@/lib/app-error"
import type { ChatEventId } from "@/lib/chat-event-filter"
import { sendTestNotification } from "@/lib/desktop-notification"
import {
  NOTIFY_WHEN_IDS,
  saveDesktopNotificationPrefs,
  useDesktopNotificationPrefs,
  type NotifyEventId,
  type NotifyWhen,
} from "@/lib/desktop-notification-prefs"
import { isMobileLayout } from "@/lib/in-page-navigation"
import {
  getNotificationIdentity,
  getNotificationPermission,
  openSystemNotificationSettings,
  requestNotificationPermission,
  type NotificationIdentity,
  type NotificationPermissionState,
} from "@/lib/notification"
import { previewTone } from "@/lib/notification-sound"
import {
  SOUND_TONE_IDS,
  saveNotificationSoundPrefs,
  useNotificationSoundPrefs,
  type SoundEventId,
  type SoundToneId,
} from "@/lib/notification-sound-prefs"
import { hasServerSettings } from "@/lib/settings-scope"
import { detectEnvironment, isIosShell } from "@/lib/transport/detect"
import { cn } from "@/lib/utils"

type ColumnId = "desktop" | "sound" | "phone" | "bots"

interface EventRow {
  id: string
  label:
    | "eventPermission"
    | "eventQuestion"
    | "eventDone"
    | "eventError"
    | "eventUserMessage"
    | "eventBackgroundTask"
    | "eventWorkTask"
  /** 各列里这个事件的编号；没写的是这一列没有这个事件 */
  desktop?: NotifyEventId
  sound?: SoundEventId
  phone?: true
  bots?: ChatEventId
}

const EVENT_ROWS: readonly EventRow[] = [
  {
    id: "permission_request",
    label: "eventPermission",
    desktop: "permission_request",
    sound: "permission_request",
    phone: true,
    bots: "permission_request",
  },
  {
    id: "question_request",
    label: "eventQuestion",
    desktop: "question_request",
    sound: "question_request",
    phone: true,
    bots: "question_request",
  },
  {
    id: "turn_complete",
    label: "eventDone",
    desktop: "turn_complete",
    sound: "turn_complete",
    phone: true,
    bots: "turn_complete",
  },
  {
    id: "error",
    label: "eventError",
    desktop: "error",
    sound: "error",
    phone: true,
    bots: "error",
  },
  {
    id: "user_prompt_sent",
    label: "eventUserMessage",
    sound: "user_prompt_sent",
    bots: "user_prompt_sent",
  },
  {
    id: "background_task",
    label: "eventBackgroundTask",
    desktop: "background_task",
  },
  { id: "work_task", label: "eventWorkTask", desktop: "work_task" },
]

const WHEN_LABEL_KEYS = {
  always: "whenAlways",
  unfocused: "whenUnfocused",
  hidden: "whenHidden",
} as const satisfies Record<NotifyWhen, string>

const TONE_LABEL_KEYS = {
  none: "toneNone",
  chime: "toneChime",
  ding: "toneDing",
  blip: "toneBlip",
  pop: "tonePop",
  alert: "toneAlert",
  descend: "toneDescend",
} as const satisfies Record<SoundToneId, string>

/** 一列怎么画。`setUp` 有值时下面几行合成这一格 */
interface Column {
  id: ColumnId
  name: string
  scope: ScopeMarkKind
  /** 列头的总开关；手机布局里是最上面一行 */
  master?: { label: string; control: ReactNode }
  setUp?: ReactNode
  event?: (row: EventRow) => ReactNode
  /** 事件名称下面的小字；没有要说的是 null */
  note?: (row: EventRow) => string | null
  when?: ReactNode
  hideContent?: ReactNode
  actions?: ReactNode
}

function PickOne<T extends string>({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string
  value: T
  options: readonly { value: T; label: string }[]
  disabled?: boolean
  onChange: (value: T) => void
}) {
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(next) => onChange(next as T)}
    >
      <SelectTrigger
        size="sm"
        className="mx-auto w-32 bg-background text-xs"
        aria-label={label}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="center">
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/** 去设置里的另一页：带着查询串，走法和左侧菜单一样（settings-shell.tsx） */
function useOpenSettingsPage(): (href: string) => void {
  const router = useRouter()
  const { isWindows } = usePlatform()
  return useCallback(
    (href: string) => {
      const target = `${href}${window.location.search}`
      if (isWindows) window.location.assign(target)
      else if (detectEnvironment() !== "tauri" && isMobileLayout()) {
        router.replace(target)
      } else router.push(target)
    },
    [isWindows, router]
  )
}

const subscribeNever = () => () => {}

function useDesktopColumn(): { column: Column; notice: string | null } {
  const t = useTranslations("NotificationSettings")
  const td = useTranslations("DesktopNotificationSettings")
  const prefs = useDesktopNotificationPrefs()

  // Read after mount only. The static export renders without a browser, so
  // reading `Notification.permission` during the first pass would make the
  // server and client markup disagree; `null` is the "not known yet" state.
  const [permission, setPermission] =
    useState<NotificationPermissionState | null>(null)
  const [busy, setBusy] = useState(false)
  // Which app the OS files our notifications under. Desktop-only.
  const [identity, setIdentity] = useState<NotificationIdentity | null>(null)

  useEffect(() => {
    setPermission(getNotificationPermission())
  }, [])

  const enabled = prefs.enabled
  useEffect(() => {
    // The first read is what claims the identity on the backend, and there is
    // no reason to do that while notifications are switched off.
    if (!enabled) return
    let cancelled = false
    void getNotificationIdentity()
      .then((next) => {
        if (!cancelled) setIdentity(next)
      })
      // A backend that cannot answer: we don't know, so say nothing.
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [enabled])

  const requestPermission = async () => {
    setBusy(true)
    try {
      // Called directly out of the click handler: browsers only honour a
      // permission request that carries user activation, and awaiting anything
      // first would spend it.
      const next = await requestNotificationPermission()
      setPermission(next)
      if (next === "granted") toast.success(td("permissionGrantedToast"))
      else if (next === "denied") toast.error(td("permissionDeniedToast"))
    } catch (err) {
      toast.error(td("permissionDeniedToast"), {
        description: toErrorMessage(err),
      })
    } finally {
      setBusy(false)
    }
  }

  const sendTest = async () => {
    setBusy(true)
    try {
      await sendTestNotification(td("testTitle"), td("testBody"))
      toast.success(td("testSent"))
    } catch (err) {
      toast.error(td("testFailed"), { description: toErrorMessage(err) })
    } finally {
      setBusy(false)
      // A browser can revoke permission from its own UI while this page is
      // open, and a failed send is the first moment we'd notice.
      setPermission(getNotificationPermission())
    }
  }

  const openSystemSettings = async () => {
    try {
      await openSystemNotificationSettings()
    } catch (err) {
      toast.error(td("openSystemSettingsFailed"), {
        description: toErrorMessage(err),
      })
    }
  }

  const name = t("columnDesktop")
  const cellName = (row: string) => `${row} · ${name}`
  const base: Column = {
    id: "desktop",
    name,
    scope: "device",
    master: {
      label: name,
      control: (
        <Switch
          aria-label={name}
          checked={prefs.enabled}
          onCheckedChange={(next) =>
            saveDesktopNotificationPrefs({ ...prefs, enabled: next })
          }
        />
      ),
    },
  }
  if (permission === null) return { column: base, notice: null }

  if (permission === "default") {
    return {
      column: {
        ...base,
        setUp: (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            aria-label={cellName(t("setUp"))}
            onClick={() => void requestPermission()}
          >
            {t("setUp")}
          </Button>
        ),
      },
      notice: null,
    }
  }
  // The browser has answered no (or cannot ask at all here): the prompt cannot
  // be raised from script again, so say what does change it.
  if (permission === "denied" || permission === "unsupported") {
    return {
      column: {
        ...base,
        setUp: (
          <Popover>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={cellName(t("setUp"))}
              >
                {t("setUp")}
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-72 text-sm">
              {td(
                permission === "denied"
                  ? "permissionDeniedHint"
                  : "permissionUnsupportedHint"
              )}
            </PopoverContent>
          </Popover>
        ),
      },
      notice: null,
    }
  }

  return {
    column: {
      ...base,
      event: (row) => {
        const id = row.desktop
        if (!id) return null
        return (
          <Checkbox
            aria-label={cellName(t(row.label))}
            checked={prefs.events[id]}
            disabled={!prefs.enabled}
            onCheckedChange={(checked) =>
              saveDesktopNotificationPrefs({
                ...prefs,
                events: { ...prefs.events, [id]: checked === true },
              })
            }
          />
        )
      },
      when: (
        <PickOne
          label={cellName(t("when"))}
          value={prefs.when}
          options={NOTIFY_WHEN_IDS.map((id) => ({
            value: id,
            label: td(WHEN_LABEL_KEYS[id]),
          }))}
          disabled={!prefs.enabled}
          onChange={(when) => saveDesktopNotificationPrefs({ ...prefs, when })}
        />
      ),
      hideContent: (
        <Switch
          aria-label={cellName(t("hideContent"))}
          checked={prefs.hideBody}
          disabled={!prefs.enabled}
          onCheckedChange={(hideBody) =>
            saveDesktopNotificationPrefs({ ...prefs, hideBody })
          }
        />
      ),
      actions: (
        <div className="flex flex-col items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || !prefs.enabled}
            onClick={() => void sendTest()}
          >
            {t("sendTest")}
          </Button>
          {permission === "managed_by_os" ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void openSystemSettings()}
            >
              {td("openSystemSettings")}
            </Button>
          ) : null}
        </div>
      ),
    },
    // The user would otherwise be tuning an app that receives nothing.
    notice:
      prefs.enabled && identity?.degraded
        ? td("identityDegradedHint", { bundleId: identity.bundleId })
        : null,
  }
}

function useSoundColumn(): Column {
  const t = useTranslations("NotificationSettings")
  const td = useTranslations("DesktopNotificationSettings")
  const ts = useTranslations("NotificationSoundSettings")
  const prefs = useNotificationSoundPrefs()
  const name = t("columnSound")
  const cellName = (row: string) => `${row} · ${name}`
  const volumePercent = Math.round(prefs.volume * 100)

  return {
    id: "sound",
    name,
    scope: "device",
    master: {
      label: name,
      control: (
        <Switch
          aria-label={name}
          checked={prefs.enabled}
          onCheckedChange={(enabled) =>
            saveNotificationSoundPrefs({ ...prefs, enabled })
          }
        />
      ),
    },
    event: (row) => {
      const id = row.sound
      if (!id) return null
      return (
        <PickOne
          label={cellName(t(row.label))}
          value={prefs.tones[id]}
          options={SOUND_TONE_IDS.map((tone) => ({
            value: tone,
            label: ts(TONE_LABEL_KEYS[tone]),
          }))}
          disabled={!prefs.enabled}
          onChange={(tone) => {
            saveNotificationSoundPrefs({
              ...prefs,
              tones: { ...prefs.tones, [id]: tone },
            })
            // Play what was just picked, so choosing a tone is how you hear
            // it. (Only unlocks audio in THIS window; the workspace arms its
            // own gesture — see primeNotificationSoundOutput.)
            previewTone(tone, prefs.volume)
          }}
        />
      )
    },
    when: (
      <PickOne
        label={cellName(t("when"))}
        value={prefs.onlyWhenUnfocused ? "unfocused" : "any"}
        options={[
          { value: "any", label: t("anyTime") },
          { value: "unfocused", label: td("whenUnfocused") },
        ]}
        disabled={!prefs.enabled}
        onChange={(when) =>
          saveNotificationSoundPrefs({
            ...prefs,
            onlyWhenUnfocused: when === "unfocused",
          })
        }
      />
    ),
    actions: (
      <div className="flex flex-col items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!prefs.enabled}
          onClick={() => previewTone("chime", prefs.volume)}
        >
          {ts("preview")}
        </Button>
        <div className="flex w-32 items-center gap-2">
          <Slider
            value={[volumePercent]}
            min={0}
            max={100}
            step={5}
            disabled={!prefs.enabled}
            aria-label={ts("volume")}
            onValueChange={([value]) =>
              saveNotificationSoundPrefs({ ...prefs, volume: value / 100 })
            }
          />
          <span className="w-8 shrink-0 text-end text-xs text-muted-foreground tabular-nums">
            {volumePercent}%
          </span>
        </div>
      </div>
    ),
  }
}

export function NotificationSettings() {
  const t = useTranslations("NotificationSettings")
  const tEvents = useTranslations("ChatChannelSettings.events")
  const title = useTranslations("SettingsShell")("nav.notifications")
  const isMobile = useIsMobile()
  const openPage = useOpenSettingsPage()
  const iosShell = useSyncExternalStore(subscribeNever, isIosShell, () => false)
  const hasServer = hasServerSettings(useSettingsTarget())

  const desktop = useDesktopColumn()
  const sound = useSoundColumn()
  const phone = usePhoneNotifications()
  const bots = useBotEvents(hasServer)

  const setUpButton = (column: string, href: string) => (
    <Button
      type="button"
      variant="outline"
      size="sm"
      aria-label={`${t("setUp")} · ${column}`}
      onClick={() => openPage(href)}
    >
      {t("setUp")}
    </Button>
  )

  const columns: Column[] = []
  // 系统通知在 iPhone 应用里发不出来，那边是「手机」一列
  if (!iosShell) columns.push(desktop.column)
  columns.push(sound)

  if (phone) {
    const name = t("columnPhone")
    const dim = phone.on ? "" : "opacity-40"
    columns.push({
      id: "phone",
      name,
      scope: "account",
      master: phone.inApp
        ? {
            label: t("thisPhone"),
            control: (
              <Switch
                aria-label={t("thisPhone")}
                checked={phone.on}
                disabled={phone.busy}
                onCheckedChange={phone.setOn}
              />
            ),
          }
        : undefined,
      setUp:
        phone.inApp || phone.on
          ? undefined
          : setUpButton(name, "/settings/account"),
      event: (row) =>
        row.phone ? (
          <span className={cn("inline-block", dim)}>
            <span aria-hidden="true">●</span>
            <span className="sr-only">{t("phoneNotifies")}</span>
          </span>
        ) : null,
      hideContent: (
        <Switch
          aria-label={`${t("hideContent")} · ${name}`}
          checked={phone.hideContent}
          disabled={!phone.on || phone.busy}
          onCheckedChange={phone.setHideContent}
        />
      ),
      actions:
        phone.inApp || !phone.on ? undefined : (
          <span className="text-xs text-muted-foreground">{t("onPhone")}</span>
        ),
    })
  }

  if (hasServer) {
    const name = t("columnBots")
    const base: Column = { id: "bots", name, scope: "account" }
    if (bots.state === "failed") {
      columns.push({
        ...base,
        setUp: (
          <div className="flex flex-col items-center gap-2 text-xs text-muted-foreground">
            {tEvents("loadFailed")}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={bots.retry}
            >
              {tEvents("retry")}
            </Button>
          </div>
        ),
      })
    } else if (bots.state === "ready" && !bots.configured) {
      columns.push({
        ...base,
        setUp: setUpButton(name, "/settings/chat-channels"),
      })
    } else if (bots.state === "ready") {
      columns.push({
        ...base,
        event: (row) => {
          const id = row.bots
          if (!id) return null
          return (
            <Checkbox
              aria-label={`${t(row.label)} · ${name}`}
              checked={bots.events.has(id)}
              disabled={bots.saving}
              onCheckedChange={(checked) => bots.toggle(id, checked === true)}
            />
          )
        },
        note: (row) =>
          row.bots === "user_prompt_sent" && bots.events.has(row.bots)
            ? tEvents("userPromptSentDesc")
            : null,
        when: (
          <label className="inline-flex items-center gap-2 text-xs">
            <Checkbox
              checked={bots.topLevelOnly}
              disabled={bots.saving}
              onCheckedChange={(checked) =>
                bots.setTopLevelOnly(checked === true)
              }
            />
            {tEvents("topLevelOnly")}
          </label>
        ),
      })
    } else {
      columns.push(base)
    }
  }

  // 手机布局停在哪一列：没点过时 iPhone 应用里先看「手机」，别处先看第一列
  const [picked, setPicked] = useState<ColumnId | null>(null)
  const current =
    columns.find((column) => column.id === picked) ??
    (iosShell ? columns.find((column) => column.id === "phone") : undefined) ??
    columns[0]

  const notices = [
    !iosShell && (!isMobile || current.id === "desktop")
      ? desktop.notice
      : null,
    !isMobile || current.id === "phone" ? (phone?.notice ?? null) : null,
  ].filter((text) => text !== null)

  return (
    <ScrollArea className="h-full">
      <div className="w-full space-y-6 p-3 md:p-4">
        {isMobile ? (
          <OneColumn
            columns={columns}
            current={current}
            onPick={setPicked}
            label={title}
          />
        ) : (
          <FullTable columns={columns} label={title} />
        )}
        {notices.map((text) => (
          <p
            key={text}
            role="status"
            className="text-sm text-amber-600 dark:text-amber-400"
          >
            {text}
          </p>
        ))}
        <WindowAttentionSettingsSection />
        <ClearUnreadSettingsSection />
      </div>
    </ScrollArea>
  )
}

/** 名称下面的小字 */
function NoteLabel({ children }: { children: ReactNode }) {
  return (
    <span className="block text-xs font-normal text-muted-foreground">
      {children}
    </span>
  )
}

/** 没有这个事件 */
const NONE = <span className="text-muted-foreground">—</span>

type ExtraRow = "when" | "hideContent" | "actions"
const EXTRA_ROWS: readonly ExtraRow[] = ["when", "hideContent", "actions"]

function FullTable({ columns, label }: { columns: Column[]; label: string }) {
  const t = useTranslations("NotificationSettings")
  const rowCount = EVENT_ROWS.length + EXTRA_ROWS.length
  const open = columns.filter((column) => !column.setUp)
  const cell = "px-3 py-2.5 text-center align-middle [&>*]:align-middle"
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <table className="w-full text-sm" aria-label={label}>
        <thead>
          <tr className="border-b">
            <td />
            {columns.map((column) => (
              <th
                key={column.id}
                scope="col"
                data-column={column.id}
                className={cn(cell, "font-medium")}
              >
                <span className="inline-flex h-6 items-center gap-2">
                  {column.name}
                  {column.master?.control}
                </span>
                <span className="mt-1 flex justify-center">
                  <ScopeMark kind={column.scope} side="bottom" />
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {EVENT_ROWS.map((row, index) => (
            <tr key={row.id} className="border-b">
              <RowHeader>
                {t(row.label)}
                {open.map((column) => {
                  const note = column.note?.(row)
                  return note ? (
                    <NoteLabel key={column.id}>
                      <span className="block max-w-60 whitespace-normal">
                        {note}
                      </span>
                    </NoteLabel>
                  ) : null
                })}
              </RowHeader>
              {(index === 0 ? columns : open).map((column) =>
                column.setUp ? (
                  <td key={column.id} rowSpan={rowCount} className={cell}>
                    {column.setUp}
                  </td>
                ) : (
                  <td key={column.id} className={cell}>
                    {column.event ? (column.event(row) ?? NONE) : null}
                  </td>
                )
              )}
            </tr>
          ))}
          {EXTRA_ROWS.map((extra) => (
            <tr key={extra} className="border-b last:border-b-0">
              {extra === "actions" ? <td /> : <RowHeader>{t(extra)}</RowHeader>}
              {open.map((column) => (
                <td key={column.id} className={cell}>
                  {column[extra]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function RowHeader({ children }: { children: ReactNode }) {
  return (
    <th
      scope="row"
      className="px-3 py-2.5 text-start align-middle font-normal whitespace-nowrap"
    >
      {children}
    </th>
  )
}

/** 手机布局：顶上一排切换，下面只画选中的那一列 */
function OneColumn({
  columns,
  current,
  onPick,
  label,
}: {
  columns: Column[]
  current: Column
  onPick: (id: ColumnId) => void
  label: string
}) {
  const t = useTranslations("NotificationSettings")
  const line = (
    key: string,
    name: ReactNode,
    control: ReactNode,
    mark?: ScopeMarkKind
  ) => (
    <div
      key={key}
      className="flex min-h-12 items-center justify-between gap-3 px-3 py-2 text-sm"
    >
      <div className="min-w-0">{name}</div>
      <div className="flex shrink-0 items-center gap-3">
        {control}
        {mark && <ScopeMark kind={mark} />}
      </div>
    </div>
  )
  return (
    <div className="space-y-3">
      <Tabs
        value={current.id}
        onValueChange={(value) => onPick(value as ColumnId)}
      >
        <TabsList className="w-full" aria-label={label}>
          {columns.map((column) => (
            <TabsTrigger key={column.id} value={column.id} className="flex-1">
              {column.name}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <div className="divide-y rounded-xl border bg-card">
        {line(
          "master",
          <span className="font-medium">
            {current.master?.label ?? current.name}
          </span>,
          current.master?.control,
          // iPhone 应用里「手机」的总开关只管手里这一台
          current.id === "phone" && current.master ? "device" : current.scope
        )}
        {current.setUp ? (
          <div className="flex justify-center p-6">{current.setUp}</div>
        ) : (
          <Fragment>
            {EVENT_ROWS.map((row) => {
              const control = current.event?.(row)
              const note = current.note?.(row)
              const name = (
                <>
                  {t(row.label)}
                  {note ? <NoteLabel>{note}</NoteLabel> : null}
                </>
              )
              return control ? line(row.id, name, control) : null
            })}
            {current.when ? line("when", t("when"), current.when) : null}
            {current.hideContent
              ? line(
                  "hideContent",
                  t("hideContent"),
                  current.hideContent,
                  current.id === "phone" ? current.scope : undefined
                )
              : null}
            {current.actions ? (
              <div className="flex justify-center p-3">{current.actions}</div>
            ) : null}
          </Fragment>
        )}
      </div>
    </div>
  )
}
