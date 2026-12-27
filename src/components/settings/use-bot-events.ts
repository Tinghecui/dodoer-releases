"use client"

// 「设置 → 通知」里机器人那一列：推送哪些事件、是不是只推顶层会话，渠道和
// Webhook 共用。存在这个工作环境的服务里，点一下存一次；存成功了才换显示。

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import {
  getChatEventFilter,
  getChatEventTopLevelOnly,
  getChatEventWebhooks,
  listChatChannels,
  setChatEventFilter,
  setChatEventTopLevelOnly,
} from "@/lib/api"
import {
  parseChatEventFilter,
  serializeChatEventFilter,
  type ChatEventId,
} from "@/lib/chat-event-filter"

interface Loaded {
  events: ReadonlySet<string>
  topLevelOnly: boolean
  /** 有渠道或 Webhook，事件有地方可推 */
  configured: boolean
}

export type BotEvents =
  | { state: "loading" }
  | { state: "failed"; retry: () => void }
  | ({
      state: "ready"
      saving: boolean
      toggle: (event: ChatEventId, on: boolean) => void
      setTopLevelOnly: (on: boolean) => void
    } & Loaded)

export function useBotEvents(enabled: boolean): BotEvents {
  const t = useTranslations("ChatChannelSettings.events")
  const [loaded, setLoaded] = useState<Loaded | "failed" | null>(null)
  const [saving, setSaving] = useState(false)

  const load = useCallback(
    () =>
      Promise.all([
        getChatEventFilter(),
        getChatEventTopLevelOnly(),
        getChatEventWebhooks(),
        listChatChannels(),
      ]).then(
        ([filter, topLevelOnly, webhooks, channels]): Loaded => ({
          events: parseChatEventFilter(filter),
          topLevelOnly,
          configured: webhooks.length > 0 || channels.length > 0,
        }),
        // 读不到就不画勾：照默认值画出来，一点就会把没读到的设置盖掉
        () => "failed" as const
      ),
    []
  )

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    void load().then((next) => {
      if (!cancelled) setLoaded(next)
    })
    return () => {
      cancelled = true
    }
  }, [enabled, load])

  const retry = useCallback(() => {
    setLoaded(null)
    void load().then(setLoaded)
  }, [load])

  const save = useCallback(
    async (write: () => Promise<void>, patch: Partial<Loaded>) => {
      setSaving(true)
      try {
        await write()
        setLoaded((prev) =>
          prev && prev !== "failed" ? { ...prev, ...patch } : prev
        )
        toast.success(t("saved"))
      } catch {
        toast.error(t("saveFailed"))
      } finally {
        setSaving(false)
      }
    },
    [t]
  )

  if (loaded === null) return { state: "loading" }
  if (loaded === "failed") return { state: "failed", retry }
  return {
    state: "ready",
    ...loaded,
    saving,
    toggle: (event, on) => {
      const events = new Set(loaded.events)
      if (on) events.add(event)
      else events.delete(event)
      void save(() => setChatEventFilter(serializeChatEventFilter(events)), {
        events,
      })
    },
    setTopLevelOnly: (topLevelOnly) =>
      void save(() => setChatEventTopLevelOnly(topLevelOnly), { topLevelOnly }),
  }
}
