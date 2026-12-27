"use client"

import { History } from "lucide-react"
import { useTranslations } from "next-intl"

import { useTabStore } from "@/contexts/tab-context"
import { looksAlreadySent, userPromptHistory } from "@/lib/composer-history"
import {
  selectTimelineTurns,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"

/**
 * 输入框里从草稿读回来的字，和这个会话里发过的一条一样时，在输入框下面那一行
 * 写明「这条可能已经发过」。只是说明：字照样留着、能发、能删——拿不准发没发
 * 出去的时候宁可留着，但不能让人以为是没发过的，再点一次就把做过的活重派一遍。
 * 会话按标签找，不在标签页里的输入框用 `conversationId`（同 ComposerContextUsage）。
 */
export function ComposerMaybeSentHint({
  tabId,
  conversationId,
  text,
}: {
  tabId: string | null
  conversationId: number | null
  text: string
}) {
  const t = useTranslations("Folder.chat.messageInput")
  const tabConversationId = useTabStore((s) => {
    const tab = s.tabs.find((x) => x.id === tabId)
    return tab?.runtimeConversationId ?? tab?.conversationId ?? null
  })
  const id = tabConversationId ?? conversationId
  const maybeSent = useConversationRuntimeStore((s) =>
    id == null
      ? false
      : looksAlreadySent(
          text,
          userPromptHistory(selectTimelineTurns(s, id).map((e) => e.turn))
        )
  )
  if (!maybeSent) return null
  return (
    <span
      data-composer-maybe-sent=""
      title={t("maybeSentHint")}
      className="flex min-w-0 max-w-[14rem] items-center gap-1 text-2xs text-amber-600 dark:text-amber-500"
    >
      <History className="size-3 shrink-0" aria-hidden="true" />
      <span className="truncate">{t("maybeSent")}</span>
    </span>
  )
}
