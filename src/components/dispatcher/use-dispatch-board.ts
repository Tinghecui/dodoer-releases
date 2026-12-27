"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { useMinuteNow } from "@/hooks/use-minute-now"
import { serverHasFeature } from "@/lib/cowork/compat"
import { getTransport } from "@/lib/transport"
import type { DbConversationSummary, DispatchBoardSession } from "@/lib/types"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  ensureSeenHydrated,
  isConversationUnread,
  useConversationSeenStore,
} from "@/stores/conversation-seen-store"

import {
  dispatchRows,
  isDispatched,
  isMoving,
  type DispatchRow,
} from "./dispatch-board-model"
import { startBoardPolling, type BoardPolling } from "./dispatch-board-polling"

/** 有这个接口的服务端报的功能名（`compat.rs` 的 `FEATURES`）。 */
export const DISPATCH_BOARD_FEATURE = "dispatch_board"

interface BoardSnapshot {
  tagId: number | null
  sessions: ReadonlyMap<number, DispatchBoardSession>
  /** 服务器的钟比这台机器快多少毫秒。 */
  clockOffset: number
  readAt: number
}

const EMPTY: BoardSnapshot = {
  tagId: null,
  sessions: new Map(),
  clockOffset: 0,
  readAt: 0,
}

/** 会话列表里和这一条有关的变化：派出去的那几个的状态，和冒出来的新标签（第一次派活时
 *  「调度」标签才建出来）。别的会话怎么变都不用重新读。 */
function changeKey(
  conversations: readonly DbConversationSummary[],
  tagId: number | null
): string {
  const tags = new Set<number>()
  const sessions: string[] = []
  for (const conversation of conversations) {
    for (const id of conversation.tag_ids ?? []) tags.add(id)
    if (isDispatched(conversation, tagId)) {
      sessions.push(`${conversation.id}:${conversation.status}`)
    }
  }
  return `${[...tags].sort((a, b) => a - b).join()}|${sessions.sort().join()}`
}

function transportOrNull(): ReturnType<typeof getTransport> | null {
  try {
    return getTransport()
  } catch {
    return null
  }
}

/** 连着的服务端有没有这个接口。它说有之前一次都不读，整条也就不显示；桌面版自己就是
 *  服务端，不用问。 */
function useServerHasBoard(): boolean {
  const [has, setHas] = useState(() => {
    const transport = transportOrNull()
    return transport != null && !transport.onServerInfo && transport.isDesktop()
  })
  useEffect(
    () =>
      transportOrNull()?.onServerInfo?.((info) =>
        setHas(serverHasFeature(info, DISPATCH_BOARD_FEATURE))
      ),
    []
  )
  return has
}

/** 要点名读的：没验收的；已验收的展开着才读。 */
function namedIds(
  rows: readonly DispatchRow[],
  includeAccepted: boolean
): number[] {
  return rows
    .filter((row) => includeAccepted || row.state !== "accepted")
    .map((row) => row.conversation.id)
    .sort((a, b) => a - b)
}

/**
 * 「派出去的活」的全部行，排好了序；`now` 用来算「多久了」（按服务器的钟）。
 *
 * 会话和它们的状态来自侧栏那份列表（服务器推送，实时），「验收没有」来自侧栏的未读
 * 记录；在等什么、第几步、最后结果隔几秒问一次后端。读失败时行还在，只是那几样停在
 * 上一次读到的。`includeAccepted`：已验收的也展开着，要读它们的结果。
 */
export function useDispatchBoard(includeAccepted: boolean): {
  rows: DispatchRow[]
  now: number
} {
  const [snapshot, setSnapshot] = useState<BoardSnapshot>(EMPTY)
  const conversations = useAppWorkspaceStore((s) => s.conversations)
  const seen = useConversationSeenStore()
  useEffect(() => ensureSeenHydrated(), [])

  const { tagId, sessions } = snapshot
  const rowsFor = useCallback(
    (tag: number | null) =>
      dispatchRows(conversations, tag, sessions, (conversation) =>
        isConversationUnread(conversation, seen)
      ),
    [conversations, sessions, seen]
  )
  const rows = useMemo(() => rowsFor(tagId), [rowsFor, tagId])
  const moving = rows.some((row) => isMoving(row.state))
  const idsKey = namedIds(rows, includeAccepted).join()
  const changed = useMemo(
    () => changeKey(conversations, tagId),
    [conversations, tagId]
  )

  const wants = useRef({ rowsFor, includeAccepted, moving })
  useEffect(() => {
    wants.current = { rowsFor, includeAccepted, moving }
  }, [rowsFor, includeAccepted, moving])

  const supported = useServerHasBoard()
  const polling = useRef<BoardPolling | null>(null)
  useEffect(() => {
    if (!supported) return
    const current = startBoardPolling({
      ids: (tag) =>
        namedIds(wants.current.rowsFor(tag), wants.current.includeAccepted),
      moving: () => wants.current.moving,
      isListed: (id) =>
        useAppWorkspaceStore
          .getState()
          .conversations.some((conversation) => conversation.id === id),
      onBoard: (board) => {
        const readAt = Date.now()
        const serverNow = Date.parse(board.now)
        setSnapshot({
          tagId: board.tag_id,
          sessions: new Map(
            board.sessions.map((session) => [session.conversation_id, session])
          ),
          clockOffset: Number.isFinite(serverNow) ? serverNow - readAt : 0,
          readAt,
        })
      },
    })
    polling.current = current
    return () => {
      polling.current = null
      current.stop()
    }
  }, [supported])

  useEffect(() => {
    if (supported) polling.current?.kick()
  }, [supported, changed, idsKey, moving])

  const tick = useMinuteNow()
  return {
    rows,
    now: Math.max(tick, snapshot.readAt) + snapshot.clockOffset,
  }
}
