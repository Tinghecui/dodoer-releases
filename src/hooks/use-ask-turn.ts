"use client"

import { useEffect, useState, useSyncExternalStore } from "react"

// 技能页要问的话散在几处：编辑器、「新建技能」、删除确认。同一时间只出一句，先来的
// 先问，答完了再出下一句：人正看着的那句不会被换掉，也不会被另一句盖住。

/**
 * 答完这么久以内接着出的，算「紧跟着的一句」，换个高度出（见 `ask-dialog.tsx`）：
 * 按钮还在原来的地方，手没离开就点中下一句的了。
 */
const RIGHT_AFTER_MS = 5000

const line: object[] = []
/** 最近一句是不是挪高了的；现在再出一句，该不该挪高 */
let lastRaised = false
let nextRaised = false
let timer: ReturnType<typeof setTimeout> | undefined

const listeners = new Set<() => void>()
const emit = () => listeners.forEach((listener) => listener())
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}
const never = () => false

/** 要问的时候排上队；轮到了没有 */
export function useAskTurn(wanted: boolean): boolean {
  const [me] = useState(() => ({}))
  useEffect(() => {
    if (!wanted) return
    line.push(me)
    emit()
    return () => {
      if (line[0] === me) {
        askAnswered()
        lastRaised = false
      }
      line.splice(line.indexOf(me), 1)
      emit()
    }
  }, [wanted, me])
  return useSyncExternalStore(subscribe, () => line[0] === me, never)
}

/** 现在再出一句，该不该挪高 */
export const useNextRaised = () =>
  useSyncExternalStore(subscribe, () => nextRaised, never)

/** 出了一句 */
export function askShown(raised: boolean) {
  lastRaised = raised
}

/** 答完一句 */
export function askAnswered() {
  nextRaised = !lastRaised
  clearTimeout(timer)
  timer = setTimeout(() => {
    nextRaised = false
    emit()
  }, RIGHT_AFTER_MS)
  emit()
}
