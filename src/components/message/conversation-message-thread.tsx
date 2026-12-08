"use client"

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import {
  useStickToBottom,
  useStickToBottomContext,
  type ScrollToBottom,
  type StickToBottomState,
} from "use-stick-to-bottom"
import { cn } from "@/lib/utils"
import {
  MessageThread,
  type MessageThreadProps,
} from "@/components/ai-elements/message-thread"

type ConversationMessageThreadProps = MessageThreadProps & {
  loading: boolean
}

function pinToBottom(state: StickToBottomState, viewport: HTMLElement) {
  // Use the library's imperative setter so its scroll handler recognises this
  // write as programmatic, including when virtual measurements shrink content.
  state.scrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
}

/** 视图里有选中的文字（用户在拖选）。 */
function hasSelection(viewport: HTMLElement) {
  const selection = viewport.ownerDocument.getSelection()
  if (!selection || selection.isCollapsed || !selection.rangeCount) return false
  return viewport.contains(selection.getRangeAt(0).commonAncestorContainer)
}

/** Keyed by conversation/visibility so cached tabs also enter at the bottom. */
// Entry reveal: the thread stays transparent until its rows stop resizing for
// REVEAL_QUIET_MS (capped at REVEAL_MAX_MS), then fades in already at the
// bottom — so opening a conversation never shows rows measuring and the view
// shifting under them.
const REVEAL_QUIET_MS = 90
const REVEAL_MAX_MS = 450

/** 锁挂着时，视图离底部超过这么多（px）就算没停在底部。 */
const SETTLED_SLACK_PX = 2

/**
 * 锁挂着（`isAtBottom`）就要真的停在底部。不画东西，放在会话的
 * stick-to-bottom 上下文里。
 *
 * 库只在内容变高时往下追，别的情况下视图被挪离底部，它都不管：
 *
 * - 内容变矮的同一帧里视图被挪到了中间（虚拟列表量出来的行比估的矮、改正
 *   滚动位置）。库在 resize 期间不认滚动事件，锁还挂着，视图却停在中间；
 * - 窗口在后台时没有画面、没有动画帧，回来时视图停在哪儿就是哪儿。
 *
 * 这两种都是锁挂着、「回到最新」按钮也不出现（它跟着 `isAtBottom`），用户只能
 * 自己往下滚。这里在视图滚动、内容或视口变大小、窗口回到前台之后看一眼：锁
 * 挂着、库没在滚、视图却不在底部，就直接放回底部。用户往上翻会松开锁
 * （`EscapeLockOnUserScroll`、库自己的判断），松开以后这里什么都不做。
 */
function SettleAtBottomWhileLocked() {
  const { scrollRef, contentRef, scrollToBottom, state } =
    useStickToBottomContext()

  useEffect(() => {
    const viewport = scrollRef.current
    if (!viewport) return
    const content = contentRef.current

    const settle = () => {
      if (!state.isAtBottom || state.animation) return
      // 整个藏起来（display: none）时量不到，等它出来
      if (viewport.clientHeight === 0) return
      if (state.scrollDifference <= SETTLED_SLACK_PX) return
      scrollToBottom({ animation: "instant", preserveScrollPosition: true })
    }

    // 等库先处理完：它对滚动事件的判断在 1ms 的 timeout 里，对内容变大小的
    // 跟随从下一帧开始。
    let frame: number | null = null
    let timer: number | undefined
    const schedule = () => {
      if (frame !== null) return
      frame = requestAnimationFrame(() => {
        frame = null
        window.clearTimeout(timer)
        timer = window.setTimeout(settle, 2)
      })
    }
    const onVisibilityChange = () => {
      if (document.visibilityState !== "hidden") schedule()
    }

    const observer = new ResizeObserver(schedule)
    observer.observe(viewport)
    if (content) observer.observe(content)
    viewport.addEventListener("scroll", schedule, { passive: true })
    document.addEventListener("visibilitychange", onVisibilityChange)
    window.addEventListener("focus", schedule)
    return () => {
      observer.disconnect()
      viewport.removeEventListener("scroll", schedule)
      document.removeEventListener("visibilitychange", onVisibilityChange)
      window.removeEventListener("focus", schedule)
      if (frame !== null) cancelAnimationFrame(frame)
      window.clearTimeout(timer)
    }
  }, [scrollRef, contentRef, scrollToBottom, state])

  return null
}

export function ConversationMessageThread({
  loading,
  resize,
  className,
  children,
  ...props
}: ConversationMessageThreadProps) {
  const [entering, setEntering] = useState(true)
  const [revealed, setRevealed] = useState(false)
  const instance = useStickToBottom({
    initial: "instant",
    resize: entering ? "instant" : resize,
  })
  const { scrollRef, contentRef, state, scrollToBottom, stopScroll } = instance
  // 有人明确要离开底部：用户往上翻（`EscapeLockOnUserScroll` 的
  // `onUserScrollUp`，锁已经被库松开时也会报）、跳到某条消息（`scrollToIndex`
  // 经过 `stopScroll`）。库自己从滚动事件里判断出来的「往上翻」不算，进场时
  // 那多半是虚拟列表的修正，不是用户。
  const leftBottomRef = useRef(false)
  const markLeftBottom = useCallback(() => {
    leftBottomRef.current = true
  }, [])
  const stop = useCallback(() => {
    leftBottomRef.current = true
    stopScroll()
  }, [stopScroll])
  const scroll: ScrollToBottom = useCallback(
    (options) => {
      const preserve =
        typeof options === "object" && options.preserveScrollPosition
      if (!preserve) leftBottomRef.current = false
      return scrollToBottom(
        entering
          ? {
              ...(typeof options === "object" ? options : {}),
              animation: "instant",
            }
          : options
      )
    },
    [entering, scrollToBottom]
  )

  useLayoutEffect(() => {
    if (!entering) return
    const viewport = scrollRef.current
    const content = contentRef.current
    if (!viewport || !content) return

    // The library's instant scroll still waits for rAF. Pin before paint, and
    // again after virtual-row measurements, using the current DOM extent.
    // 手指按在屏幕上时，往上拖的头几像素还没被认成「往上翻」，不跟它抢
    let touching = false
    const pin = () => {
      if (!state.isAtBottom) {
        // 用户要离开、或正在拖选文字：不拉回
        if (leftBottomRef.current || touching || hasSelection(viewport)) return
        // 没人要离开底部，是库把进场时的滚动修正当成了往上翻：把锁接回来
        scrollToBottom({ animation: "instant" })
      }
      pinToBottom(state, viewport)
    }
    pin()
    const observer = new ResizeObserver(pin)
    observer.observe(content)
    observer.observe(viewport)

    // 进场时的滚动修正可能在最后一次大小变化之后才来，库把它当成往上翻松开
    // 了锁，之后再没有大小变化来触发 pin。滚动事件之后也看一眼：等库在它
    // 1ms 的 timeout 里判断完、用户的滚轮等输入都报过了，再决定接不接回来。
    let timer: number | undefined
    const onScroll = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        if (state.isAtBottom && state.scrollDifference <= SETTLED_SLACK_PX) {
          return
        }
        pin()
      }, 2)
    }
    const onTouchStart = () => {
      touching = true
    }
    const onTouchEnd = () => {
      touching = false
    }
    viewport.addEventListener("scroll", onScroll, { passive: true })
    viewport.addEventListener("touchstart", onTouchStart, { passive: true })
    viewport.addEventListener("touchend", onTouchEnd, { passive: true })
    viewport.addEventListener("touchcancel", onTouchEnd, { passive: true })
    return () => {
      observer.disconnect()
      window.clearTimeout(timer)
      viewport.removeEventListener("scroll", onScroll)
      viewport.removeEventListener("touchstart", onTouchStart)
      viewport.removeEventListener("touchend", onTouchEnd)
      viewport.removeEventListener("touchcancel", onTouchEnd)
    }
  }, [entering, scrollRef, contentRef, state, scrollToBottom])

  useLayoutEffect(() => {
    if (revealed) return
    const reveal = () => setRevealed(true)
    let quiet = window.setTimeout(reveal, REVEAL_QUIET_MS)
    const cap = window.setTimeout(reveal, REVEAL_MAX_MS)
    const content = contentRef.current
    const observer = new ResizeObserver(() => {
      window.clearTimeout(quiet)
      quiet = window.setTimeout(reveal, REVEAL_QUIET_MS)
    })
    if (content) observer.observe(content)
    return () => {
      window.clearTimeout(quiet)
      window.clearTimeout(cap)
      observer.disconnect()
    }
  }, [revealed, contentRef])

  useLayoutEffect(() => {
    // Slow history loads must not spend the entry interval on a placeholder.
    if (loading) return
    const timer = setTimeout(() => setEntering(false), 1500)
    return () => clearTimeout(timer)
  }, [loading])

  return (
    <MessageThread
      {...props}
      data-thread-revealed={revealed ? "" : undefined}
      className={cn(
        className,
        "transition-opacity duration-200 ease-out motion-reduce:transition-none",
        revealed ? "opacity-100" : "opacity-0"
      )}
      instance={{ ...instance, scrollToBottom: scroll, stopScroll: stop }}
      onUserScrollUp={markLeftBottom}
    >
      {(context) => (
        <>
          <SettleAtBottomWhileLocked />
          {typeof children === "function" ? children(context) : children}
        </>
      )}
    </MessageThread>
  )
}
