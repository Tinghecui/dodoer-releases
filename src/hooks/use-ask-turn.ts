"use client"

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
} from "react"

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

/** 刚问出来的这一会儿不认点击：双击的第二下，点的是还没看过的一句 */
const UNREAD_MS = 300

/**
 * 连点两下慢的有大半秒，这一句的按钮又可能正好在手底下（屏幕小挪不开，或者前一下点的
 * 是菜单）：这一会儿里，离问出来以前那一下这么近的，也不算。
 */
const SAME_SPOT_MS = 1500
const SAME_SPOT_PX = 32
type Spot = [x: number, y: number]

/**
 * 是不是用手指、鼠标点的。键盘和读屏软件也会发点击，位置都是按钮的正中，前后两下在
 * 同一处不说明没看过。`detail` 是 0 的是键盘和苹果的读屏；火狐里的 NVDA、JAWS
 * `pointerType` 是空的；安卓的 TalkBack 点击时 `buttons` 是 1。
 */
const byHand = (event: MouseEvent & { pointerType?: string }) =>
  event.detail > 0 && event.pointerType !== "" && event.buttons === 0

/**
 * 挪高的那一句放哪：底边停在屏幕正中往上 1rem，前一句的按钮都在正中以下，重不上。
 * 上半屏放不下的，顶到离上沿 1rem 为止，标题不出屏；这时按钮还可能重，靠原处再点
 * 不算挡着。直接换过去，不滑：滑的那一会儿，老地方还是这一句的按钮。
 */
const ASK_PLACE =
  "transition-none data-raised:translate-y-[max(calc(-50%_-_1rem),calc(50%_+_1rem_-_50dvh))]"

/**
 * 轮到了、问出来的一句怎么出，一句话的弹窗（`ask-dialog.tsx`）、删除和停用的确认
 * 都照这一套：紧跟着上一句的换个高度；头 0.3 秒不认点击，头 1.5 秒里在原处再点也不算。
 * `place` 整个给弹窗的内容。
 *
 * `what` 是问的哪一句：弹窗不关、换了一句的，也算新问出来的。`shown` 每问出一句
 * 换一个。
 */
export function useAskPlace(open: boolean, what = "") {
  const raisedNow = useNextRaised()
  // 收起来的那一会儿也不挪地方
  const [wasOpen, setWasOpen] = useState(false)
  const [shown, setShown] = useState({ what: "", raised: false })
  if (open !== wasOpen) setWasOpen(open)
  if (open && (!wasOpen || what !== shown.what)) {
    setShown({ what, raised: raisedNow })
  }
  const askedAtRef = useRef(0)
  /** 整页最近一次点在哪；问出这一句以前的那一下点在哪 */
  const lastTapRef = useRef<Spot | null>(null)
  const tapBeforeRef = useRef<Spot | null>(null)
  useEffect(() => {
    const note = (event: MouseEvent) => {
      if (byHand(event)) lastTapRef.current = [event.clientX, event.clientY]
    }
    document.addEventListener("click", note, true)
    return () => document.removeEventListener("click", note, true)
  }, [])
  useEffect(() => {
    if (!open) return
    askShown(shown.raised)
    askedAtRef.current = performance.now()
    tapBeforeRef.current = lastTapRef.current
  }, [open, shown])
  const onClickCapture = useCallback((event: ReactMouseEvent) => {
    const since = performance.now() - askedAtRef.current
    const before = tapBeforeRef.current
    const again =
      before !== null &&
      since < SAME_SPOT_MS &&
      byHand(event.nativeEvent) &&
      Math.hypot(event.clientX - before[0], event.clientY - before[1]) <
        SAME_SPOT_PX
    if (since < UNREAD_MS || again) event.stopPropagation()
  }, [])
  return {
    shown,
    place: {
      "data-raised": shown.raised || undefined,
      className: ASK_PLACE,
      onClickCapture,
    },
  }
}
