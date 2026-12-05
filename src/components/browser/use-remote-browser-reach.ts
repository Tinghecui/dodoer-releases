"use client"

/**
 * 远端窗口里，服务器上的智能体要看到这台电脑的浏览器标签还缺哪几样
 * （#1060、#2579）：这台电脑的浏览器工具开没开（关着就不向服务器借出标签），
 * 服务器连着几台电脑、当前对话的浏览器选没选这台。状态栏的 Chrome 面板和
 * 内置浏览器标签的分享按钮共用这一份：两处给的提示和「打开」「选这台」按钮
 * 一样，都不替用户自动开。
 */

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { useTabStore } from "@/contexts/tab-context"
import { toErrorMessage } from "@/lib/app-error"
import {
  useConversationDeviceState,
  type ConversationDeviceState,
} from "@/lib/cowork/conversation-device"
import { getThisDevice } from "@/lib/cowork/host-devices"
import {
  lendBrowserSwitch,
  remoteBrowserReach,
  type RemoteBrowserReach,
} from "@/lib/cowork/remote-browser"
import { isRemoteDesktopMode } from "@/lib/transport"

export interface RemoteBrowserReachState {
  /** 问到的情况；本地窗口、还没问、没在问时是 `null`。 */
  reach: RemoteBrowserReach | null
  /** 当前对话的设备选择（服务器不认、没有打开的对话时是 `null`）。 */
  deviceState: ConversationDeviceState | null
  /** 当前对话的浏览器已经选了这台：不用再提选电脑。 */
  pickedHere: boolean
  /** 能在这里替当前对话选这台。 */
  canPickHere: boolean
  /** 再问一次（设置窗口里也能改）。 */
  recheck: () => void
  /** 打开这台电脑的浏览器工具，打开后再问一次；失败出提示。 */
  turnOnBrowserTools: () => Promise<void>
  /** 给当前对话选这台：能分开选时只改浏览器那一样，命令行那台不动。 */
  pickThisComputer: () => Promise<void>
}

/** 还缺的两样：浏览器工具关着；服务器连着几台、当前对话的浏览器不在这台。 */
export function reachGaps(
  reach: RemoteBrowserReach | null,
  pickedHere: boolean
): { tools: boolean; pick: boolean } | null {
  if (!reach) return null
  return { tools: !reach.browserTools, pick: reach.devices > 1 && !pickedHere }
}

/**
 * `enabled` 为假时不问（面板关着、标签没分享），也不轮询当前对话的设备。
 * 本地窗口一律不问。打开时、窗口回到前台时、`recheck` 时各问一次。
 */
export function useRemoteBrowserReach(
  enabled: boolean
): RemoteBrowserReachState {
  const t = useTranslations("ChromeSettings")
  const active = enabled && isRemoteDesktopMode()
  const [reach, setReach] = useState<RemoteBrowserReach | null>(null)
  const [asked, setAsked] = useState(0)
  /** 这台电脑在服务器设备簿里的 id；老版本的 app 没有。 */
  const [thisDeviceId, setThisDeviceId] = useState<string | null>(null)
  // 当前对话在数据库里的编号（新对话还没存进去时没有），和输入框下面的
  // 「选电脑」按钮问的是同一个；不问的时候不传，免得多一路定时轮询
  const activeConversationId = useTabStore((s) => {
    const tab = s.tabs.find((x) => x.id === s.activeTabId)
    if (!tab || tab.kind !== "conversation") return null
    return tab.conversationId ?? null
  })
  const deviceState = useConversationDeviceState(
    active ? activeConversationId : null
  )

  const recheck = useCallback(() => setAsked((n) => n + 1), [])

  useEffect(() => {
    if (!active) return
    let cancelled = false
    remoteBrowserReach()
      .then((next) => {
        if (!cancelled) setReach(next)
      })
      .catch(() => {})
    getThisDevice()
      .then((device) => {
        if (!cancelled) setThisDeviceId(device?.id ?? null)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [active, asked])

  // 设置窗口里改了再回来：窗口回到前台时再问一次
  useEffect(() => {
    if (!active) return
    window.addEventListener("focus", recheck)
    return () => window.removeEventListener("focus", recheck)
  }, [active, recheck])

  const turnOnBrowserTools = useCallback(async () => {
    try {
      await lendBrowserSwitch("browser")
    } catch (error) {
      console.error("[RemoteBrowserReach] failed to lend the browser:", error)
      toast.error(t("lendFailed", { message: toErrorMessage(error) }))
    }
    recheck()
  }, [recheck, t])

  const pickThisComputer = useCallback(async () => {
    if (!deviceState || !thisDeviceId) return
    try {
      await deviceState.pick(
        thisDeviceId,
        deviceState.canSplit ? "browser" : undefined
      )
    } catch (error) {
      toast.error(t("reachPickFailed", { message: toErrorMessage(error) }))
    }
  }, [deviceState, thisDeviceId, t])

  // 当前对话浏览器用的那台：能分开选的服务器看浏览器那一样，否则只有一台
  const conversationBrowser = deviceState
    ? deviceState.canSplit
      ? (deviceState.answer.browserDevice ?? null)
      : deviceState.answer.device
    : null
  const pickedHere =
    thisDeviceId !== null && conversationBrowser?.id === thisDeviceId
  const canPickHere =
    deviceState !== null && deviceState.canPick && thisDeviceId !== null

  return {
    reach: active ? reach : null,
    deviceState,
    pickedHere,
    canPickHere,
    recheck,
    turnOnBrowserTools,
    pickThisComputer,
  }
}
