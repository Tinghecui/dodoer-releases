"use client"

import { useCallback, useEffect, useRef } from "react"

/**
 * 给发了请求还能关掉的对话框：回音到的时候它还开着没有。关掉以后又开了一个的，
 * 晚到的回音不能把后开的那个关掉、也不能带着页面跳走。用在随对话框一起卸载的部分。
 */
export function useStillMounted(): () => boolean {
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  return useCallback(() => mounted.current, [])
}
