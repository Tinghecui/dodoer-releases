"use client"

import { useCallback, useMemo, useRef } from "react"

import { focusLost } from "@/lib/restore-focus"

/** 弹窗打开时焦点先到这一个。不能用 `autoFocus`：那样记不下打开以前焦点在哪 */
export const FOCUS_FIRST = { "data-focus-first": "" }

/**
 * 弹窗关掉以后焦点回到打开它的地方，给 `AlertDialogContent`、`DialogContent`。
 * Radix 只认写在 `Trigger` 里的按钮，用状态打开的弹窗关掉以后焦点会丢。
 *
 * 关的时候焦点已经在该去的地方（刚打开的详情）就留着。
 */
export function useReturnFocus(): {
  onOpenAutoFocus: (event: Event) => void
  onCloseAutoFocus: (event: Event) => void
} {
  const opener = useRef<Element | null>(null)
  const onOpenAutoFocus = useCallback((event: Event) => {
    opener.current = document.activeElement
    const first = (event.currentTarget as Element).querySelector<HTMLElement>(
      "[data-focus-first]"
    )
    if (!first) return
    event.preventDefault()
    first.focus({ preventScroll: true })
  }, [])
  const onCloseAutoFocus = useCallback((event: Event) => {
    event.preventDefault()
    if (focusLost() && opener.current instanceof HTMLElement) {
      opener.current.focus({ preventScroll: true })
    }
  }, [])
  return useMemo(
    () => ({ onOpenAutoFocus, onCloseAutoFocus }),
    [onOpenAutoFocus, onCloseAutoFocus]
  )
}
