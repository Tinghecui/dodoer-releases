import { useEffect, useRef, useState, type RefObject } from "react"

/** 对话列至少留这么宽（和留言栏的 MIN_CONVERSATION_PX 同一个口径）。 */
export const CONVERSATION_MIN_PX = 420
/** 对话列原来的最小宽度（百分比），窗口够宽时照旧用它。 */
export const CONVERSATION_DEFAULT_MIN_PERCENT = 25
/** 文件列的最小宽度（百分比），对话列抬高最小宽度时给它留这么多。 */
const FILES_MIN_PERCENT = 20
/** 辅助面板滑动（PANEL_SLIDE_MS 240ms 加收尾）期间量的宽度不作数，等这么久再量。 */
const AUX_SLIDE_SETTLE_MS = 400

type Phase = "idle" | "collapsing" | "collapsed"

/**
 * #3142：「辅助面板是自动收起的、用户没动过」存在 sessionStorage 里（同一个
 * 窗口刷新还在，关掉窗口就没了），刷新后关文件标签照样能把辅助面板打开回来。
 */
export const AUTO_COLLAPSED_STORAGE_KEY = "workspace:aux-auto-collapsed"

function readAutoCollapsed(): boolean {
  try {
    return sessionStorage.getItem(AUTO_COLLAPSED_STORAGE_KEY) === "1"
  } catch {
    return false
  }
}

function writeAutoCollapsed(on: boolean) {
  try {
    if (on) sessionStorage.setItem(AUTO_COLLAPSED_STORAGE_KEY, "1")
    else sessionStorage.removeItem(AUTO_COLLAPSED_STORAGE_KEY)
  } catch {
    // 存不了（隐私模式等）就只记在内存里，和原来一样
  }
}

/**
 * #3104：打开文件标签（fusion）以后，对话列和文件列平分中间那一块，窄窗口
 * （1024 宽、侧栏和辅助面板都开着）对话列只剩两百来像素，回复一字一行。
 * 照留言栏的让位（useRoomForComments，#1649）：
 *
 * - 有文件标签、没有最大化、辅助面板开着、对话列不到 `CONVERSATION_MIN_PX`：
 *   收起辅助面板。一次进入文件标签只收一次。
 * - 文件标签都关掉（离开 fusion）时，收过的再把辅助面板打开；这期间用户自己
 *   开过、关过辅助面板，就不再自动打开，也不再收（不跟用户抢）。
 * - 辅助面板关着时，对话列的最小宽度按 420px 折算成中间那一块的百分比
 *   （返回值，给对话 Panel 的 minSize），让文件列让出宽度；最多给文件列留 20%。
 *   中间那一块的宽度等辅助面板滑完再量，免得半路的宽度把对话列撑得过宽。
 */
export function useRoomForConversation({
  fusion,
  active,
  aux,
  conversationRef,
  areaRef,
}: {
  /** 有文件标签（对话列和文件列并排）。 */
  fusion: boolean
  /** 对话列真在并排显示：没有最大化、当前是对话页面。 */
  active: boolean
  aux: { isOpen: boolean; setOpen: (open: boolean) => void }
  /** 对话列（并排时就是它的宽度）。 */
  conversationRef: RefObject<HTMLElement | null>
  /** 对话列和文件列所在的中间那一块。 */
  areaRef: RefObject<HTMLElement | null>
}): number {
  const auxRef = useRef(aux)
  const phaseRef = useRef<Phase>("idle")
  // 收过以后用户自己动过辅助面板。
  const touchedRef = useRef(false)
  useEffect(() => {
    auxRef.current = aux
  })

  // 收过的辅助面板：看到它真的收起来、或用户又打开了。
  useEffect(() => {
    // 辅助面板开着、这一轮也没收过：存着的「自动收起」已经不作数了。
    if (aux.isOpen && phaseRef.current === "idle") writeAutoCollapsed(false)
    if (!fusion) return
    if (!aux.isOpen && phaseRef.current === "idle" && readAutoCollapsed()) {
      // 刷新前自动收起过、用户没动过（#3142）：接着当成收过的。
      phaseRef.current = "collapsed"
    } else if (!aux.isOpen && phaseRef.current === "collapsing") {
      phaseRef.current = "collapsed"
    } else if (aux.isOpen && phaseRef.current !== "idle") {
      touchedRef.current = true
      writeAutoCollapsed(false)
    }
  }, [fusion, aux.isOpen])

  // 对话列太窄时收起辅助面板。
  useEffect(() => {
    if (!fusion || !active || !aux.isOpen) return
    const el = conversationRef.current
    if (!el) return
    const check = () => {
      const current = auxRef.current
      if (!current.isOpen || phaseRef.current !== "idle") return
      const width = el.getBoundingClientRect().width
      // 0 是还没排版（或量不到），不当成窄屏。
      if (width > 0 && width < CONVERSATION_MIN_PX) {
        phaseRef.current = "collapsing"
        writeAutoCollapsed(true)
        current.setOpen(false)
      }
    }
    check()
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(check)
    observer?.observe(el)
    return () => observer?.disconnect()
  }, [fusion, active, aux.isOpen, conversationRef])

  // 文件标签都关掉：收过、用户没动过的，把辅助面板打开回来。
  const prevFusionRef = useRef(fusion)
  useEffect(() => {
    if (prevFusionRef.current && !fusion) {
      if (phaseRef.current !== "idle" && !touchedRef.current) {
        auxRef.current.setOpen(true)
      }
      phaseRef.current = "idle"
      touchedRef.current = false
      writeAutoCollapsed(false)
    }
    prevFusionRef.current = fusion
  }, [fusion])

  // 中间那一块的宽度和当时辅助面板开没开，一起记：尺寸变了、辅助面板开关了，
  // 都等滑完再记一次。
  const [snapshot, setSnapshot] = useState<{
    width: number
    auxOpen: boolean
  }>({ width: 0, auxOpen: aux.isOpen })
  const scheduleRef = useRef<(() => void) | null>(null)
  useEffect(() => {
    const el = areaRef.current
    if (!el) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const take = () =>
      setSnapshot({
        width: el.getBoundingClientRect().width,
        auxOpen: auxRef.current.isOpen,
      })
    const schedule = () => {
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        take()
      }, AUX_SLIDE_SETTLE_MS)
    }
    take()
    scheduleRef.current = schedule
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(schedule)
    observer?.observe(el)
    return () => {
      scheduleRef.current = null
      if (timer !== null) clearTimeout(timer)
      observer?.disconnect()
    }
  }, [areaRef])
  useEffect(() => {
    scheduleRef.current?.()
  }, [aux.isOpen])

  // 辅助面板开着时不抬高：先让辅助面板让位（用户自己又打开的，也随用户）。
  if (snapshot.auxOpen || snapshot.width <= 0) {
    return CONVERSATION_DEFAULT_MIN_PERCENT
  }
  const percent = (CONVERSATION_MIN_PX / snapshot.width) * 100
  return Math.min(
    100 - FILES_MIN_PERCENT,
    Math.max(CONVERSATION_DEFAULT_MIN_PERCENT, percent)
  )
}
