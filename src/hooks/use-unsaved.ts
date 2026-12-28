"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import { guardLeave } from "@/lib/leave-guard"

export interface Unsaved {
  /** 有没保存的改动时先问，答应了才做 `proceed` */
  leave: (proceed: () => void) => void
  /** 正在问（正问着别的时来的，轮到它才算） */
  leaving: boolean
  /** 要离开、还没走成：正在问的，和排在别的后面还没问到的 */
  leaveWanted: boolean
  confirm: () => void
  cancel: () => void
}

/**
 * 写着东西的地方（编辑器、「新建技能」）离开前问一声。页面里的动作自己走 `leave`；
 * 菜单、标签、网页上的后退、刷新、关窗口由 `lib/leave-guard.ts` 来问。桌面版关窗口
 * 不问：那里没有接浏览器的离开提醒，没存的字会没。
 *
 * `discard`：答应不要了，先把改动扔掉，再去要去的地方。
 *
 * `asking`：正问着别的。这时候要离开就先记着，那句答完、`busy`（答应了以后在存、在
 * 读）也完了再说：已经没有没保存的就直接走，还有才问。
 */
export function useUnsaved(
  dirty: boolean,
  discard: () => void,
  { asking = false, busy = false } = {}
): Unsaved {
  const [pending, setPending] = useState<{
    go: () => void
    queued: boolean
  } | null>(null)
  // 关窗口、后退的那一下来不及等下一次渲染
  const dirtyRef = useRef(false)
  const askingRef = useRef(false)
  useEffect(() => {
    dirtyRef.current = dirty
    askingRef.current = asking
  }, [dirty, asking])

  // 不能跟着 `asking` 换：一换就重新挂一次 `guardLeave`，几处一起问的先后就乱了
  const leave = useCallback((go: () => void) => {
    if (dirtyRef.current) setPending({ go, queued: askingRef.current })
    else go()
  }, [])
  const confirm = useCallback(() => {
    dirtyRef.current = false
    setPending(null)
    discard()
    pending?.go()
  }, [pending, discard])
  const cancel = useCallback(() => setPending(null), [])

  const waiting = pending !== null && pending.queued && (asking || busy)
  const saved = pending !== null && pending.queued && !waiting && !dirty
  useEffect(() => {
    if (!saved) return
    let current = true
    queueMicrotask(() => {
      if (current) confirm()
    })
    return () => {
      current = false
    }
  }, [saved, confirm])

  useEffect(() => {
    if (!dirty) return
    return guardLeave({ unsaved: () => dirtyRef.current, ask: leave })
  }, [dirty, leave])

  const leaving = pending !== null && !waiting && !saved
  return { leave, leaving, leaveWanted: pending !== null, confirm, cancel }
}
