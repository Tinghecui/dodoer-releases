"use client"

import { useCallback, useEffect, useRef } from "react"

import { acpRunningInstalls } from "@/lib/api"
import type { RunningInstall } from "@/lib/types"

const POLL_MS = 2_000

/**
 * 服务端正在装、正在卸的智能体：刷新以前、切走以前、别的窗口里点的，这一页自己不
 * 知道。返回的函数问一次，问到了调 `onList`；它答 `true` 就隔两秒再问，直到答
 * `false`。`active` 为假（页面藏着、卸了）时不问。
 *
 * 靠隔一会儿问，不靠完成事件：事件可能在这一页打开之前、断线的那几秒里已经发过了，
 * 等它会一直转圈。老的服务端没有这个接口，当作没有在装的。
 */
export function useRunningInstalls(
  active: boolean,
  onList: (running: RunningInstall[]) => boolean
): () => void {
  const onListRef = useRef(onList)
  useEffect(() => {
    onListRef.current = onList
  })
  const askRef = useRef(() => {})
  // 上一次答的「还要接着问」。藏起来再回来也记着：回来的那一问要是正好失败，得接着问，
  // 不能从此一直转圈
  const followingRef = useRef(false)

  useEffect(() => {
    if (!active) return
    let timer: ReturnType<typeof setTimeout> | undefined
    // 只认最后一次问的；停了以后回来的都不认
    let latest = 0
    const ask = async () => {
      clearTimeout(timer)
      const mine = ++latest
      try {
        const running = await acpRunningInstalls()
        if (mine !== latest) return
        followingRef.current = onListRef.current(running)
      } catch (err) {
        if (mine !== latest) return
        // 正跟着的时候断了一下网：接着问
        console.warn("[Settings] ask for running installs failed:", err)
      }
      if (followingRef.current) timer = setTimeout(() => void ask(), POLL_MS)
    }
    askRef.current = () => void ask()
    return () => {
      latest = -1
      clearTimeout(timer)
      askRef.current = () => {}
    }
  }, [active])

  return useCallback(() => askRef.current(), [])
}
