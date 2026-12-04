"use client"

import { useCallback, useEffect, useState } from "react"
import { Copy, KeyRound, Loader2, UserCheck, UserX } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  clearChatChannelOwner,
  createChatChannelBindCode,
  getChatChannelOwner,
} from "@/lib/api"
import type { ChatChannelBindCode } from "@/lib/types"
import { toErrorMessage } from "@/lib/app-error"

/**
 * 渠道的主人：机器人只执行主人发来的消息。没绑定时什么都不执行，这里生成一次性
 * 绑定码，主人把 `/bind 码` 发给机器人就绑上了。
 */
export function ChannelOwner({ channelId }: { channelId: number }) {
  const t = useTranslations("ChatChannelSettings.owner")
  const [ownerId, setOwnerId] = useState<string | null>(null)
  // 没读到（比如连的是还没有这项功能的老服务端）：这一行不显示。
  const [loaded, setLoaded] = useState(false)
  const [unavailable, setUnavailable] = useState(false)
  const [busy, setBusy] = useState(false)
  const [bindCode, setBindCode] = useState<ChatChannelBindCode | null>(null)

  const load = useCallback(async () => {
    try {
      const info = await getChatChannelOwner(channelId)
      setOwnerId(info.owner_id)
      setUnavailable(false)
      if (info.owner_id) setBindCode(null)
    } catch (err) {
      console.warn("[ChannelOwner] load failed:", err)
      setUnavailable(true)
    } finally {
      setLoaded(true)
    }
  }, [channelId])

  useEffect(() => {
    load().catch(console.error)
  }, [load])

  // 码只在有效期内显示；过期后收起，免得照着一个已经作废的码去发。
  useEffect(() => {
    if (!bindCode) return
    const ms = bindCode.expires_at * 1000 - Date.now()
    const timer = setTimeout(() => setBindCode(null), Math.max(ms, 0))
    return () => clearTimeout(timer)
  }, [bindCode])

  const handleBind = async () => {
    setBusy(true)
    try {
      setBindCode(await createChatChannelBindCode(channelId))
    } catch (err) {
      toast.error(t("bindFailed") + ": " + toErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const handleUnbind = async () => {
    setBusy(true)
    try {
      await clearChatChannelOwner(channelId)
      toast.success(t("unbindSuccess"))
      await load()
    } catch (err) {
      toast.error(t("unbindFailed") + ": " + toErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const handleCopy = async () => {
    if (!bindCode) return
    try {
      await navigator.clipboard.writeText(bindCode.command)
      toast.success(t("copied"))
    } catch {
      // 复制不了也没关系，命令就显示在旁边
    }
  }

  if (!loaded || unavailable) return null

  if (ownerId) {
    return (
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <UserCheck className="h-3.5 w-3.5 text-green-600" />
        <span className="truncate">{t("boundTo", { id: ownerId })}</span>
        <Button
          variant="link"
          size="sm"
          className="h-auto p-0 text-xs"
          disabled={busy}
          onClick={handleUnbind}
        >
          {t("unbind")}
        </Button>
      </div>
    )
  }

  return (
    <div className="space-y-1 text-xs">
      <div className="flex items-center gap-2 text-yellow-700 dark:text-yellow-500">
        <UserX className="h-3.5 w-3.5" />
        <span>{t("none")}</span>
        <Button
          variant="link"
          size="sm"
          className="h-auto p-0 text-xs"
          disabled={busy}
          onClick={handleBind}
        >
          {busy ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <KeyRound className="h-3 w-3 mr-1" />
          )}
          {bindCode ? t("regenerate") : t("bind")}
        </Button>
      </div>
      {bindCode && (
        <div className="flex items-center gap-2 text-muted-foreground">
          <span>{t("bindHint")}</span>
          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">
            {bindCode.command}
          </code>
          <Button
            variant="ghost"
            size="sm"
            className="h-6 w-6 p-0"
            title={t("copy")}
            onClick={handleCopy}
          >
            <Copy className="h-3 w-3" />
          </Button>
        </div>
      )}
    </div>
  )
}
