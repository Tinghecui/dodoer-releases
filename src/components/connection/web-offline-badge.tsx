"use client"

import { useEffect, useState, useSyncExternalStore } from "react"
import { RotateCw, WifiOff } from "lucide-react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import {
  getWebOfflineServerSnapshot,
  getWebOfflineSnapshot,
  reconnectWebNow,
  subscribeWebConnection,
} from "@/lib/transport/web-connection-store"

// 断开多久才露出离线标记：服务器重启、网络抖一下、电脑睡醒通常几秒内就好，
// 每次都提示会一闪一闪（#1888 定的 4 秒，#2161 照旧）。
export const WEB_OFFLINE_NOTICE_GRACE_MS = 4_000

/**
 * 离线已经持续满 4 秒时是 true。连接一变（恢复、转成会话过期）就清零，
 * 下一次断开重新计时，不会一断就闪出来。
 */
export function useWebOfflineNotice(): boolean {
  const offline = useSyncExternalStore(
    subscribeWebConnection,
    getWebOfflineSnapshot,
    getWebOfflineServerSnapshot
  )
  const [graceElapsed, setGraceElapsed] = useState(false)
  useEffect(() => {
    if (!offline) return
    const id = setTimeout(
      () => setGraceElapsed(true),
      WEB_OFFLINE_NOTICE_GRACE_MS
    )
    return () => {
      clearTimeout(id)
      setGraceElapsed(false)
    }
  }, [offline])
  return offline && graceElapsed
}

/**
 * #2161：替掉 #1888 的顶部居中浮层（它压住了会话标题）。一个小的「离线」
 * 标记加「重试」，放在所在那一行里一起排版（侧栏顶部、手机标题栏的按钮组），
 * 不浮在内容上，所以盖不住标题和正文。重试和原来的「立即重连」一样；
 * 恢复后自己消失，不弹「已恢复」。
 *
 * `compact`：手机标题栏里地方小，只放一个和旁边按钮一样大的图标按钮，
 * 读屏和悬停说明照样写「离线」。
 */
export function WebOfflineBadge({ compact = false }: { compact?: boolean }) {
  const t = useTranslations("WebConnection")
  const show = useWebOfflineNotice()
  if (!show) return null

  if (compact) {
    const label = `${t("offlineBadge")} · ${t("offlineRetry")}`
    return (
      <Button
        type="button"
        variant="ghost"
        size="icon"
        data-web-offline-badge=""
        className="h-8 w-8 shrink-0 text-destructive"
        title={t("offlineBadgeHint")}
        aria-label={label}
        onClick={() => reconnectWebNow()}
      >
        <WifiOff className="h-4 w-4" aria-hidden="true" />
      </Button>
    )
  }

  return (
    <div
      role="status"
      data-web-offline-badge=""
      title={t("offlineBadgeHint")}
      className={cn(
        "flex w-fit max-w-full shrink-0 items-center gap-1 rounded-full",
        "border border-destructive/40 bg-destructive/10 py-0.5 pr-0.5 pl-2",
        "text-xs font-medium text-destructive"
      )}
    >
      <WifiOff className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">{t("offlineBadge")}</span>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        className="h-5 shrink-0 gap-1 rounded-full px-1.5 text-xs text-destructive hover:text-destructive"
        onClick={() => reconnectWebNow()}
      >
        <RotateCw className="size-3" aria-hidden="true" />
        {t("offlineRetry")}
      </Button>
    </div>
  )
}
