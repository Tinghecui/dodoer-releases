// 「派出去的活」什么时候去读一次实时状态。
//
// 步骤没有推送，只能隔几秒问一次。省着问：有会话在跑（或在等人、后台没完）而且页面看得见
// 才每 3 秒读；会话列表一有变化马上读；读失败越隔越久。一个窗口最多每分钟 20 次，工作台
// 入口的限速是每分钟 600 次。

import { listDispatchBoard } from "@/lib/api"
import { onTransportReconnect } from "@/lib/platform"
import type { DispatchBoard } from "@/lib/types"

/** 有会话在动时隔这么久读一次。 */
export const POLL_MS = 3_000
/** 会话列表变了，等这么久再读：一次变好几个只读一回。 */
export const KICK_DELAY_MS = 300
/** 一阵一阵地变时，两次读之间至少隔这么久。 */
const MIN_GAP_MS = 1_000
/** 变化以后接着多读一会儿：状态先广播、结果后写进库的，第二次读得到。 */
const SETTLE_MS = 4_000
/** 连着失败时隔多久再试。 */
export const RETRY_MS = [3_000, 6_000, 12_000, 30_000] as const

export interface BoardPolling {
  /** 有东西变了：马上（稍等一下合并）读一次。 */
  kick: () => void
  stop: () => void
}

export function startBoardPolling({
  ids,
  moving,
  onBoard,
}: {
  /** 要点名读的会话；`tagId` 是「调度」标签的编号，读过一次才知道。 */
  ids: (tagId: number | null) => number[]
  /** 有没有会话还会自己变。 */
  moving: () => boolean
  onBoard: (board: DispatchBoard) => void
}): BoardPolling {
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  let reading = false
  let kickedWhileReading = false
  let failures = 0
  let lastReadAt = 0
  let settleUntil = 0
  let tagId: number | null = null

  const hidden = () => document.visibilityState === "hidden"

  function schedule(delay: number) {
    if (timer != null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void read()
    }, delay)
  }

  async function read() {
    // 看不见时不读；回来的那一下 `visibilitychange` 会补上。
    if (stopped || hidden()) return
    reading = true
    lastReadAt = Date.now()
    try {
      const asked = ids(tagId)
      let board = await listDispatchBoard(asked)
      if (stopped) return
      if (board.tag_id !== tagId) {
        // 这才知道派出去的是哪些：点上名再读一次。先给出去的话，它们的结果还没读到，
        // 出错的会先闪成「没跑完就断了」。
        tagId = board.tag_id
        const named = ids(tagId)
        if (named.some((id) => !asked.includes(id))) {
          board = await listDispatchBoard(named)
          if (stopped) return
        }
      }
      failures = 0
      onBoard(board)
    } catch {
      // 留着上一次的内容，过一会儿再试。
      failures += 1
    } finally {
      reading = false
    }
    if (stopped) return
    if (kickedWhileReading) {
      kickedWhileReading = false
      kick()
    } else if (failures > 0) {
      schedule(RETRY_MS[Math.min(failures, RETRY_MS.length) - 1])
    } else if (moving() || Date.now() < settleUntil) {
      schedule(POLL_MS)
    }
  }

  function kick() {
    if (stopped) return
    settleUntil = Date.now() + SETTLE_MS
    if (reading) {
      kickedWhileReading = true
      return
    }
    schedule(Math.max(KICK_DELAY_MS, lastReadAt + MIN_GAP_MS - Date.now()))
  }

  const onVisibility = () => {
    if (!hidden()) kick()
  }
  document.addEventListener("visibilitychange", onVisibility)
  const offReconnect = onTransportReconnect(kick)

  return {
    kick,
    stop: () => {
      stopped = true
      if (timer != null) clearTimeout(timer)
      document.removeEventListener("visibilitychange", onVisibility)
      offReconnect?.()
    },
  }
}
