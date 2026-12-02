"use client"

import { WifiOff } from "lucide-react"
import { useTranslations } from "next-intl"
import { useWebOffline } from "@/hooks/use-web-offline"

/**
 * #2161：网页和服务器之间断了的时候，在输入框下面那一行写明「离线，联网后
 * 发送」。只是说明：点发送照旧排进排队区，连上、智能体就绪后自动发出
 * （#1962，useOfflineSendAutoRetry），这里不改那套行为。连着、桌面端什么都不画。
 */
export function ComposerOfflineHint() {
  const t = useTranslations("WebConnection")
  const offline = useWebOffline()
  if (!offline) return null
  const text = t("offlineComposerHint")
  return (
    <span
      data-composer-offline-hint=""
      title={text}
      className="flex min-w-0 max-w-[14rem] items-center gap-1 text-2xs text-amber-600 dark:text-amber-500"
    >
      <WifiOff className="size-3 shrink-0" aria-hidden="true" />
      <span className="truncate">{text}</span>
    </span>
  )
}
