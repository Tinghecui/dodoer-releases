"use client"

import { useCallback, useEffect, useState } from "react"

import {
  DEFAULT_TOUCH_ENTER_KEY,
  TOUCH_ENTER_KEY_STORAGE_KEY,
  TOUCH_ENTER_KEY_UPDATED_EVENT,
  readTouchEnterKey,
  writeTouchEnterKey,
  type TouchEnterKeyMode,
} from "@/lib/keyboard-shortcuts"

interface UseTouchEnterKeyResult {
  touchEnterKey: TouchEnterKeyMode
  setTouchEnterKey: (mode: TouchEnterKeyMode) => void
}

/**
 * 「手机上回车键」设置（发送 / 换行）。设置页改了以后，已经打开的输入框立即跟着
 * 变（同一页靠自定义事件，别的标签页靠 storage 事件），不用刷新。
 */
export function useTouchEnterKey(): UseTouchEnterKeyResult {
  const [touchEnterKey, setState] = useState<TouchEnterKeyMode>(
    DEFAULT_TOUCH_ENTER_KEY
  )

  useEffect(() => {
    const sync = () => setState(readTouchEnterKey())
    sync()
    const onStorage = (event: StorageEvent) => {
      if (event.key && event.key !== TOUCH_ENTER_KEY_STORAGE_KEY) return
      sync()
    }
    window.addEventListener("storage", onStorage)
    window.addEventListener(TOUCH_ENTER_KEY_UPDATED_EVENT, sync)
    return () => {
      window.removeEventListener("storage", onStorage)
      window.removeEventListener(TOUCH_ENTER_KEY_UPDATED_EVENT, sync)
    }
  }, [])

  const setTouchEnterKey = useCallback((mode: TouchEnterKeyMode) => {
    setState(mode)
    writeTouchEnterKey(mode)
  }, [])

  return { touchEnterKey, setTouchEnterKey }
}
