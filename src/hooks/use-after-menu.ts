"use client"

import { useCallback, useMemo, useRef } from "react"

/**
 * 菜单里的一项要打开弹窗、详情的：等菜单收好、焦点回到打开菜单的按钮上再做。
 * 不然弹窗记下的「打开以前的焦点」是菜单里的那一项，弹窗关掉以后焦点没地方回。
 *
 * `run` 在菜单项的 `onSelect` 里调，`onCloseAutoFocus` 给菜单的内容。
 */
export function useAfterMenu(): {
  run: (action: () => void) => void
  onCloseAutoFocus: () => void
} {
  const next = useRef<(() => void) | null>(null)
  const run = useCallback((action: () => void) => {
    next.current = action
  }, [])
  const onCloseAutoFocus = useCallback(() => {
    const action = next.current
    next.current = null
    // 菜单在这个回调之后才把焦点还回去
    if (action) window.setTimeout(action)
  }, [])
  return useMemo(() => ({ run, onCloseAutoFocus }), [run, onCloseAutoFocus])
}
