"use client"

// #2161 第 3 行：离线阅读时会话区的两种说明。
// - 显示的是本机存的那份内容：上面一行小字「离线，显示的是 X 时间存的内容」；
// - 离线、本机也没存过：会话区原来的「加载失败」换成「离线，这个会话还没存到
//   本机」，不是空白，也不是一直转圈。
// 联网后自动重试取到服务器的内容，这两种都自己消失。

import { CloudOff } from "lucide-react"
import { useLocale, useTranslations } from "next-intl"

import { useConversationRuntimeStore } from "@/stores/conversation-runtime-store"

/** 会话区现在显示的是不是离线时从本机读出来的那份：是的话返回存的时间。 */
export function useOfflineSnapshotSavedAt(
  conversationId: number
): number | null {
  return useConversationRuntimeStore(
    (s) => s.byConversationId.get(conversationId)?.detailCachedAt ?? null
  )
}

function formatSavedAt(savedAt: number, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(savedAt))
  } catch {
    return new Date(savedAt).toLocaleString()
  }
}

/** 显示本机存的那份内容时，会话上方的一行小字。不是本机那份时什么都不画。 */
export function OfflineSnapshotNotice({
  conversationId,
}: {
  conversationId: number
}) {
  const savedAt = useOfflineSnapshotSavedAt(conversationId)
  if (savedAt == null) return null
  return <OfflineSnapshotLine savedAt={savedAt} />
}

// 拆成两层：平时（不是本机那份）只订阅一个数字，不取语言、不取文案。
function OfflineSnapshotLine({ savedAt }: { savedAt: number }) {
  const t = useTranslations("Folder.chat.messageList")
  const locale = useLocale()
  return (
    <div
      data-offline-snapshot=""
      role="status"
      className="flex shrink-0 items-center justify-center gap-1.5 px-3 py-1 text-xs text-muted-foreground"
    >
      <CloudOff aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="truncate">
        {t("offlineSnapshotNotice", { time: formatSavedAt(savedAt, locale) })}
      </span>
    </div>
  )
}
