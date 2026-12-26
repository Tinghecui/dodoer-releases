"use client"

import { useCallback, useRef, useState } from "react"

import { acpStopInstall } from "@/lib/api"
import type { StopInstallOutcome } from "@/lib/types"

const RETRY_MS = 500

/**
 * 停掉正在装、正在卸的一次（`acp_stop_install`，按任务号）。
 *
 * 这一页自己发的请求从 `send` 走：刚点了安装就点停，服务端可能还没记上这一次，会答
 * 「没有」；请求还没回来就隔一会儿再停，直到它回来。
 */
export function useStopInstall() {
  const sentRef = useRef(new Set<string>())
  // 点了停的号。停成了也留着：等那一次的请求回来之前，按钮不能又变回「停止」
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set())

  const send = useCallback(
    async <T>(taskId: string, request: () => Promise<T>): Promise<T> => {
      sentRef.current.add(taskId)
      try {
        return await request()
      } finally {
        sentRef.current.delete(taskId)
      }
    },
    []
  )

  /** 是不是这一页自己发的、还没回来的 */
  const isSent = useCallback(
    (taskId: string) => sentRef.current.has(taskId),
    []
  )

  const stop = useCallback(
    async (taskId: string): Promise<StopInstallOutcome> => {
      setAsked((prev) => new Set(prev).add(taskId))
      try {
        for (;;) {
          const outcome = await acpStopInstall(taskId)
          if (outcome !== "not_running" || !sentRef.current.has(taskId)) {
            return outcome
          }
          await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
        }
      } catch (err) {
        setAsked((prev) => {
          const next = new Set(prev)
          next.delete(taskId)
          return next
        })
        throw err
      }
    },
    []
  )

  return { asked, isSent, send, stop }
}
