"use client"

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import {
  MESSAGE_QUEUE_CHANGED_EVENT,
  type MessageQueueChange,
  type MessageQueuePlacement,
  type MessageTurn,
  type PromptDraft,
  type PromptInputBlock,
  type ServerQueuedMessage,
} from "@/lib/types"
import {
  deleteMessageQueueItem,
  enqueueMessageQueueItem,
  listMessageQueue,
  reorderMessageQueue,
  retryMessageQueueItem,
} from "@/lib/api"
import { onTransportReconnect, subscribe } from "@/lib/platform"
import { isServerUnreachableError } from "@/lib/app-error"
import {
  getWebConnectionServerSnapshot,
  getWebConnectionSnapshot,
  subscribeWebConnection,
} from "@/lib/transport/web-connection-store"
import { randomUUID } from "@/lib/utils"
import {
  CLAIM_REFRESH_MS,
  acquireStoredQueue,
  canClaimStoredQueue,
  claimStoredQueue,
  EDIT_REFRESH_UNSENT_MESSAGE,
  LEGACY_UNCERTAIN_SEND_MESSAGE,
  readStoredQueue,
  registerLiveQueue,
  releaseStoredQueue,
  subscribeStoredQueueLanded,
  subscribeStoredQueueLeft,
  writeStoredQueue,
} from "@/lib/cowork/message-queue-storage"

export {
  draftMessageQueueStorageKey,
  messageQueueStorageKey,
} from "@/lib/cowork/message-queue-storage"

export interface QueuedMessage {
  id: string
  draft: PromptDraft
  /**
   * The mode this message will be sent under. `null` means "leave the agent's
   * mode alone" — an explicit choice for the answer / plan-notes retry paths,
   * which must not switch mode on their way out.
   *
   * That is why {@link QueuedMessage.adoptSendTimeMode} exists as a separate
   * flag rather than being spelled `modeId === null`: "unknown yet" and
   * "deliberately none" are different intents.
   */
  modeId: string | null
  /**
   * Resolve the mode when this message actually SENDS, ignoring `modeId`.
   *
   * For messages queued before their tab could know its modes — a prompt parked
   * on a brand-new draft by "ask about this selection", which is enqueued while
   * the connection is still coming up. Without it the agent would run in
   * whatever mode it happened to start in while the composer above displayed the
   * user's saved mode.
   */
  adoptSendTimeMode?: boolean
  /**
   * jenny fork: it went out and the send failed (network drop, 413, a failed
   * create). It stays at the head, visible, with a retry button, and holds
   * the items behind it so they do not overtake it. Retry clears the flag.
   */
  failed?: boolean
  /**
   * Cowork fork: what kind of failure it was, when the panel knows and the
   * queue's hint has something to offer for it. `auth` — the agent refused
   * the turn for credentials, so the hint links to where the agent signs in.
   * （#2745 去掉了 `restored`：刷新前正在发、不知道发出去没有的那条读回成
   * `send_failed` 加 {@link QueuedMessage.uncertain}，见 `message-queue-storage.ts`。）
   * `turn_failed` — it went out, but the turn failed before the agent
   * answered anything (#424): retrying sends it again.
   * `send_failed` — it never went out (no usable agent, a connection that
   * would not come up, a worktree that could not be created, #1640): the
   * queue's own row already says it failed, so the panel adds nothing, and
   * reading it back from storage keeps it this kind.
   * `not_ready` — it never went out: it waited for the agent to become ready
   * longer than STALE_TARGET_FAIL_MS (#1539). The panel says why and retries
   * it once by itself when the connection does become ready; read back from
   * storage it becomes `send_failed`, so it is not resent on its own again.
   * `offline` — it never went out: the page could not reach the server at all
   * (#1962). The panel resends it once by itself when the link comes back;
   * read back from storage it becomes `send_failed`, like `not_ready`.
   * Only ever set together with `failed`; retry clears both.
   */
  failure?: QueueFailureKind
  /**
   * #970：这条发出去时带的 clientMessageId（乐观用户轮次的 id）。后端把它
   * 当成这条用户消息的 message_id 广播、放进会话快照。发送途中退出、重开后
   * 读回成不确定（`uncertain`）的这条，只要在会话里看到同一个 id，就是已经
   * 送到了，用 `dropDelivered` 拿掉，不再挂「发送失败」。
   */
  clientMessageId?: string
  /**
   * #970 返工：发这条时会话里还一条消息都没有（新会话的第一条）。这一轮在
   * 重开前就回完了的话，快照里没有进行中的用户消息，历史里的用户轮次 id 也
   * 换回了解析器的 `turn-N`，按 id 对不上；这时只要历史从头加载、第一条用户
   * 消息就是这条的文字，它就是这次发出去的那条（会话是这次发送建的，第一条
   * 不会是别的），见 `dropDelivered`。
   */
  firstOfConversation?: boolean
  /**
   * #2745：这条存在服务端（已保存会话的排队区），由服务端按顺序发。前端只
   * 显示、编辑、删除、排序；绝不自己出队发送。
   */
  onServer?: true
  /** #2745：服务端的状态：排队中，还是正在交给智能体（`sending`）。 */
  serverStatus?: "queued" | "sending"
  /** #2745：失败原文（服务端记下的，或交给服务端时被拒的中文原因）。 */
  failureMessage?: string
  /**
   * #2745：还在前端、等着交给服务端的这条，交过去时放队首还是队尾（默认队尾）。
   * 放回队首的（`requeueFront`、点重试）排在已经在服务端的那些前面。
   */
  serverPlacement?: "head" | "tail"
  /**
   * #2745：刷新或升级前正在发、不知道发出去没有，读回来的（总是和
   * `failed` / `send_failed` 一起）。不会自己再发；`dropDelivered` 在会话里认出
   * 它已经送到了就拿掉。点重试清掉。
   */
  uncertain?: true
  /**
   * #2745：出了队（`dequeue` / `hold`）、正在发的这条。只在「在路上」那一份
   * 上有，跟着存进存储，刷新后读回来就知道它可能已经发出去了。
   */
  inFlight?: true
  /**
   * #2745：从存储读回来的（刷新或升级前存下的）。已保存的会话交给服务端时，
   * 失败的这几条也以失败交过去（服务端不会自动发它）；前端自己失败的不交。
   * 点重试清掉。
   */
  fromStorage?: true
}

/** 点重试清掉的那些标记。 */
const RETRY_CLEARS = {
  failed: false,
  failure: undefined,
  failureMessage: undefined,
  uncertain: undefined,
  fromStorage: undefined,
} as const

export type QueueFailureKind =
  | "auth"
  | "turn_failed"
  | "send_failed"
  | "not_ready"
  | "offline"
  /**
   * #2764：等就绪标了 `not_ready` 以后再等满一个时限还没就绪（前端），或者服务端
   * 发队首时已有的连接一直没就绪：这个会话的智能体起不来。不再自动重发，
   * 给「再连一次」和「在新会话里发出这条」。
   */
  | "agent_stuck"

export interface UseMessageQueueReturn {
  queue: QueuedMessage[]
  enqueue: (
    draft: PromptDraft,
    modeId: string | null,
    opts?: { adoptSendTimeMode?: boolean }
  ) => void
  /**
   * Put a draft back at the FRONT of the queue. Used when an auto-flushed item
   * was dequeued, sent, and bounced (TurnBusyError): it must return to the head
   * so it retries before items that were already behind it (FIFO preserved).
   */
  requeueFront: (draft: PromptDraft, modeId: string | null) => void
  /**
   * Put a draft whose send failed back at the FRONT, flagged `failed`.
   * Returns the new item's id (Cowork fork #984: the panel takes it back out
   * once the server turns out to have received the message after all).
   */
  requeueFailed: (
    draft: PromptDraft,
    modeId: string | null,
    failure?: QueueFailureKind
  ) => string
  /**
   * Cowork fork: flag the item at the head `failed` where it stands (same id,
   * same place). For a message that never went out and, as things are, never
   * will — no usable agent, or the worktree it was to start in could not be
   * created — so it shows the retry / delete row instead of waiting forever.
   * Does nothing on an empty queue or a head that is already failed.
   * #2764：给了 `over` 就反过来，只把已经是 `over` 失败的队首改标成
   * `failure`（同一条、原位），别的都不动。
   */
  failHead: (failure?: QueueFailureKind, over?: QueueFailureKind) => void
  /** Clear an item's `failed` flag so the auto-flush sends it again. */
  retry: (id: string) => void
  /**
   * Cowork fork: clear `failed` / `failure` on every failed item except the
   * one under edit, in one commit, keeping order and ids. The auto-flush then
   * sends them one per turn in queue order. Returns how many it cleared — a
   * second call in the same tick finds none and changes nothing.
   */
  retryAll: () => number
  /**
   * Returns nothing while the head is a failed item: it waits for retry.
   * #650 第 10 次返工：出队的那条从排队区拿掉，但存储里还留着（「在路上」），
   * 直到调用方 `settle(id)`：后端收下了、或者已经按别的 id 放回排队区。
   * 发送途中刷新，刷新回来它读回成失败、带重试，不会丢。
   */
  dequeue: () => QueuedMessage | undefined
  /** #650：`dequeue` 出去的那条有了着落，从存储里拿掉。别的 id 不做事。 */
  settle: (id: string) => void
  /**
   * #650 第 12 次返工：不进排队区、直接发出去的这条，当场按「在路上」存下
   * （和 `dequeue` 出去的那条一样），返回它的 id，有了着落以后 `settle(id)`。
   * 新会话回车直接发、建会话途中刷新，刷新回来读回成失败、带重试。
   */
  hold: (
    draft: PromptDraft,
    modeId: string | null,
    clientMessageId?: string,
    firstOfConversation?: boolean
  ) => string
  /**
   * #970：`dequeue` / `hold` 出去、还没有着落的那条，记下这次发送带的
   * clientMessageId（当场写进存储）。不是在路上的 id 不做事。
   */
  stampInFlight: (
    id: string,
    clientMessageId: string,
    firstOfConversation?: boolean
  ) => void
  /**
   * #970：读回成不确定（`uncertain`）的条目里，clientMessageId 在 `delivered`
   * 里的（会话里已经有这条用户消息了）拿掉。按 id 对，不按文字对；唯一的例外是
   * 新会话的第一条（`firstOfConversation`）：`firstUserText`（从头加载的历史
   * 里第一条用户消息的文字，见 `firstUserTurnText`）和它的文字一样也拿掉。
   * #2745：`checked` 为 true 表示会话详情已经读到了、这次比对算数：剩下的
   * 不确定条目（已保存的会话）这才以失败交给服务端。
   * #2823：`confirmedEmpty` 为 true（和 `checked` 一起给）表示会话确定一条
   * 消息都没收到（见 `conversationConfirmedEmpty`）：新会话第一条
   * （`firstOfConversation`）那条不确定的条目就是确定没发出去，去掉失败和
   * 不确定、放回队首，照普通排队发出去（已保存的会话交给服务端由它发）。
   */
  dropDelivered: (
    delivered: ReadonlySet<string>,
    firstUserText?: string | null,
    checked?: boolean,
    confirmedEmpty?: boolean
  ) => void
  remove: (id: string) => void
  /**
   * Cowork fork (#984 第 1 次返工): remove `id` only if it still holds this
   * exact `draft` (the user has not saved an edit over it) and is not open in
   * the editor. Returns whether it removed it. For a failed copy that the
   * server turns out to have received after all: a copy the user changed is
   * their own message now and stays.
   */
  removeIfUnchanged: (id: string, draft: PromptDraft) => boolean
  reorder: (items: QueuedMessage[]) => void
  /** Prioritize a still-queued item using its latest draft and mode. */
  moveToFront: (id: string) => void
  updateItem: (id: string, draft: PromptDraft) => void
  /**
   * The queue length, read SYNCHRONOUSLY from the authoritative ref — it
   * reflects the same-tick result of an enqueue/requeue/dequeue, before React
   * commits the next render. Callers gating on "is the queue non-empty right
   * now" — the direct-send routing — must use this rather than `queue.length`
   * (which lags a render).
   */
  getQueueLength: () => number
  /**
   * #650 第 9 次返工：当场把排队区（内存里的和 `storageKey` 存着、还没读回的）
   * 挪到 `key` 下，之后改队列都写 `key`，不等调用方下一次渲染换 key。草稿
   * 标签绑上会话时用：刷新回来的标签 id 按会话号重新生成，按标签读不回。
   * 别的窗口占着 `key` 的不挪。
   */
  moveStorageTo: (key: string) => void
  editingItemId: string | null
  startEditing: (id: string) => void
  cancelEditing: () => void
  /**
   * #2745：告诉排队区这个标签现在的模式（还不知道时给 `undefined`）。
   * `adoptSendTimeMode` 的条目等它知道了，再带上这个模式交给服务端。
   * 不是服务端排队区的不做事。
   */
  setSendTimeMode: (modeId: string | null | undefined) => void
}

/**
 * #970：会话里已经有的用户消息 id：快照里进行中那条（`pendingUserMessage`）
 * 和详情里的用户轮次（进行中那轮的用户轮次被后端标成发送时的
 * clientMessageId）。给 `dropDelivered` 用。
 */
export function deliveredClientMessageIds(
  pendingUserMessageId: string | null | undefined,
  turns: readonly MessageTurn[] | null | undefined
): ReadonlySet<string> {
  const ids = new Set<string>()
  if (pendingUserMessageId) ids.add(pendingUserMessageId)
  for (const turn of turns ?? []) {
    if (turn.role === "user" && turn.id) ids.add(turn.id)
  }
  return ids
}

/**
 * #970 返工：历史从头加载（`turnsOffset` 为 0）时第一条用户消息的文字（文字
 * 块拼起来、去掉首尾空白）；历史只加载了尾部、没有用户消息或没有文字的给
 * null。给 `dropDelivered` 认新会话的第一条用。还有用户消息在路上
 * （`pendingUserMessageId` 不为空，智能体还在回）时也给 null：这时只按发送的
 * id 认，id 对不上就留着，不拿文字猜。
 */
export function firstUserTurnText(
  turns: readonly MessageTurn[] | null | undefined,
  turnsOffset: number | null | undefined,
  pendingUserMessageId?: string | null
): string | null {
  if (pendingUserMessageId) return null
  if (!turns || (turnsOffset ?? 0) !== 0) return null
  const first = turns.find((turn) => turn.role === "user")
  if (!first) return null
  const text = first.blocks
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim()
  return text || null
}

/**
 * #2823：会话确定一条消息都没收到：详情读到了、历史从头加载、里面没有用户
 * 轮次、快照里没有进行中的用户消息、后端也没认出进行中的用户轮次。这时退出前
 * 正在发的新会话第一条就是确定没发出去。
 * #3103：不再拿「绑上了智能体会话」（external_id）当收到过消息的证据：刷新
 * 回来页面自己先连上智能体，Claude Code 一连上就建会话、写上 external_id，
 * 这时一条消息都还没收到。剩下拿不准的只有消息刚到后端、快照和详情都还没
 * 显示出来的那一小段：这时放回去会再发一次，按产品原则宁可重复也不丢。
 */
export function conversationConfirmedEmpty(
  detail:
    | {
        turns: readonly MessageTurn[]
        turns_offset?: number | null
        in_flight_user_turn_id?: string | null
      }
    | null
    | undefined,
  pendingUserMessageId: string | null | undefined
): boolean {
  if (!detail) return false
  if (pendingUserMessageId) return false
  if (detail.in_flight_user_turn_id) return false
  if ((detail.turns_offset ?? 0) !== 0) return false
  return !detail.turns.some((turn) => turn.role === "user")
}

/** #970 返工：草稿的文字，和 `firstUserTurnText` 同样拼法。 */
function draftTexts(draft: PromptDraft): string[] {
  const joined = draft.blocks
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim()
  return [joined, draft.displayText.trim()].filter((text) => text !== "")
}

/**
 * 把 `queue` 写进 `key` 的存储。返回 false 表示认领是这个窗口的、但已经被
 * 别的窗口拿走了（调用方 loseClaim）。
 * #650 第 7 次返工：认领还没确认（挂载或换 key 后 150 毫秒内），这时排进来
 * 的消息也要马上落进存储，不然按回车后、会话刚建好时刷新就丢了。别的
 * 窗口占着的不写；存着、还没读回来的那些原样留在前面，确认后照常读回。
 * 这期间写进去、后来又出了队（发出去、删了）的，要从存储里拿掉，不然
 * 确认后会被当成刷新前没发的读回来。
 */
function persistQueue(
  key: string | null,
  queue: QueuedMessage[],
  ownedKey: string | null,
  earlyWrittenRef: { current: { key: string | null; ids: Set<string> } }
): boolean {
  if (!key) return true
  if (ownedKey !== key) {
    const early = earlyWrittenRef.current
    const mine = early.key === key ? early.ids : new Set<string>()
    if (queue.length === 0 && mine.size === 0) return true
    if (!canClaimStoredQueue(key)) return true
    const ids = new Set(queue.map((item) => item.id))
    const stored = readStoredQueue(key).filter(
      (item) => !ids.has(item.id) && !mine.has(item.id)
    )
    writeStoredQueue(key, [...stored, ...queue])
    earlyWrittenRef.current = { key, ids }
    return true
  }
  if (!claimStoredQueue(key)) return false
  writeStoredQueue(key, queue)
  return true
}

/** 只在前端的排队区（存 sessionStorage），见下面 `useMessageQueue` 的说明。 */
function useLocalMessageQueue(
  storageKey?: string | null,
  opts?: {
    /**
     * #650 第 8 次返工：第一次读回时也读这个 key 存的那份，读完清掉（草稿
     * 标签的那份：标签刚绑上会话、排队区还没挪过去就刷新，刷新回来按会话号读）。
     */
    alsoReadKey?: string | null
  }
): LocalQueue {
  const alsoReadKey = opts?.alsoReadKey ?? null
  // What `storageKey` stored is read once its claim is confirmed (below).
  const [queue, setQueue] = useState<QueuedMessage[]>([])
  const [editingItemId, setEditingItemIdState] = useState<string | null>(null)
  // Cowork fork: same-tick copy of `editingItemId` for `retryAll`, which must
  // skip the item under edit even before React commits the new id.
  const editingItemIdRef = useRef<string | null>(null)
  const setEditingItemId = useCallback((id: string | null) => {
    editingItemIdRef.current = id
    setEditingItemIdState(id)
  }, [])
  // Authoritative copy of the queue, updated SYNCHRONOUSLY by every mutation
  // (before the React state commit). Reads that must observe the same-tick
  // result of a mutation — the direct-send queue routing — go through this
  // ref / `getQueueLength`, NOT the `queue` state (which lags until React
  // commits) and NOT a passive-effect-synced mirror (which lags a full
  // render). Without this, a bounce that re-queues a draft leaves a window
  // where a caller still sees an empty queue.
  const queueRef = useRef<QueuedMessage[]>(queue)
  // #650 第 10 次返工：出了队、还没有着落的（见 `dequeue` / `settle`）。不在
  // 排队区里显示，但跟着排队区一起存，排在前面。
  const inFlightRef = useRef<QueuedMessage[]>([])
  // #2745：在路上的那些变了（出队、hold、settle）就加一，服务端排队区等
  // 在路上的都有了着落再把前端排着的交过去。
  const [inFlightVersion, setInFlightVersion] = useState(0)
  // #3493：只存、不在排队区里的（服务端排队区编辑中、已经从服务端撤回的那条）。
  // 跟着排队区一起存在最后，刷新回来读回成失败、交回服务端，不丢。
  const parkedRef = useRef<QueuedMessage[]>([])
  // #3518：要写进存储的那份：前端排着、正在编辑的那条换成「编辑时刷新、
  // 没发出」的样子（见 `editingStoredCopy`），编辑中刷新回来不会被自动发出。
  const storedView = useCallback(
    (queue: QueuedMessage[]): QueuedMessage[] => [
      ...inFlightRef.current,
      ...queue.map((item) =>
        item.id === editingItemIdRef.current ? editingStoredCopy(item) : item
      ),
      ...parkedRef.current,
    ],
    []
  )

  // Update the authoritative ref first, then schedule the render. A plain value
  // (not a functional updater) is correct because `queueRef.current` is always
  // the latest committed value.
  // #650 第 8 次返工：每次改队列当场写存储（见 `persistQueue`），不等渲染后的
  // effect：按回车到 effect 跑之间刷新也不丢。key 跟着渲染在 layout effect 里更新。
  const storageKeyRef = useRef<string | null>(storageKey ?? null)
  useLayoutEffect(() => {
    storageKeyRef.current = storageKey ?? null
  }, [storageKey])
  const ownedKeyRef = useRef<string | null>(null)
  // #650：认领确认前写进存储的条目（见 `persistQueue`）。
  const earlyWrittenRef = useRef<{ key: string | null; ids: Set<string> }>({
    key: null,
    ids: new Set(),
  })
  const commit = useCallback(
    (next: QueuedMessage[]) => {
      queueRef.current = next
      // 认领丢了的情况留给下面的 effect 处理（它会 loseClaim）
      persistQueue(
        storageKeyRef.current,
        storedView(next),
        ownedKeyRef.current,
        earlyWrittenRef
      )
      setQueue(next)
    },
    [storedView]
  )

  // Hold the claim on `storageKey` while mounted (refreshed so it does not
  // lapse), and let it go on unmount (dodoer #416). Once the first claim of
  // this mount is confirmed, what is stored there comes back in front of what
  // was queued meanwhile. A key held by another window stays theirs for this
  // mount. Losing the claim later stops the mirror and drops the copies read
  // back and not yet retried — they are the other window's now.
  const restoredIdsRef = useRef<Set<string>>(new Set())
  const readBackRef = useRef(true)
  // #650：上一个认领到的 key。key 换了（草稿按标签存的那份换成按会话号存）、
  // 新 key 认领到以后，清掉旧 key 那份，不然刷新回来旧的那份还会被读出来。
  // 卸载时不清（刷新要靠它读回）。
  const lastOwnedKeyRef = useRef<string | null>(null)
  // #650：这次挂载第一个 key。刷新回来的草稿标签可能在认领确认之前就绑上了
  // 找回的会话，第一次读回时这个 key 存的那份也要一起读进来。
  const firstKeyRef = useRef<string | null>(null)
  const loseClaim = useCallback(() => {
    ownedKeyRef.current = null
    const restoredIds = restoredIdsRef.current
    restoredIdsRef.current = new Set()
    // A read-back item still marked `fromStorage` was never retried here
    // (retry clears it); failed or still queued (#2745: read back as queued
    // now), the other window owns it now.
    const kept = queueRef.current.filter(
      (item) => !(restoredIds.has(item.id) && item.fromStorage)
    )
    if (kept.length !== queueRef.current.length) commit(kept)
  }, [commit])
  useEffect(() => {
    ownedKeyRef.current = null
    if (!storageKey) return
    firstKeyRef.current ??= storageKey
    let cancelled = false
    let refresh: ReturnType<typeof setInterval> | undefined
    void acquireStoredQueue(storageKey).then((owned) => {
      // 第 9 次返工：已经挪到别的 key 下（moveStorageTo），这个 key 不再读写
      if (cancelled || !owned || storageKeyRef.current !== storageKey) return
      ownedKeyRef.current = storageKey
      const first = firstKeyRef.current
      const extra = [first, alsoReadKey].filter(
        (key, i, all): key is string =>
          !!key &&
          key !== storageKey &&
          all.indexOf(key) === i &&
          canClaimStoredQueue(key)
      )
      const sources = readBackRef.current ? [...extra, storageKey] : []
      // #3493 返工：编辑中存的那份是自己写的，不当旧存储读回来
      const seen = new Set(
        [...inFlightRef.current, ...queueRef.current, ...parkedRef.current].map(
          (item) => item.id
        )
      )
      const back: QueuedMessage[] = []
      for (const key of sources) {
        for (const item of readStoredQueue(key)) {
          if (seen.has(item.id)) continue
          seen.add(item.id)
          back.push(item)
        }
      }
      readBackRef.current = false
      restoredIdsRef.current = new Set(back.map((item) => item.id))
      if (back.length > 0) commit([...back, ...queueRef.current])
      else writeStoredQueue(storageKey, storedView(queueRef.current))
      const stale = new Set([lastOwnedKeyRef.current, ...sources])
      lastOwnedKeyRef.current = storageKey
      for (const key of stale) {
        if (key && key !== storageKey) writeStoredQueue(key, [])
      }
      refresh = setInterval(() => {
        if (!claimStoredQueue(storageKey)) loseClaim()
      }, CLAIM_REFRESH_MS)
    })
    return () => {
      cancelled = true
      clearInterval(refresh)
      ownedKeyRef.current = null
      releaseStoredQueue(storageKey)
    }
    // alsoReadKey 只在第一次读回时用，变了不重新认领
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey, commit, loseClaim])

  // #1042 返工：挂着的时候别处把排队消息搬到这个 key 下（「新建会话」复用
  // 了这个草稿、领回关掉的草稿寄存的消息），当场读进来排在前面，算读回的。
  // 还没认领到的不用管：认领确认后第一次读回会读到。
  useEffect(() => {
    if (!storageKey) return
    return subscribeStoredQueueLanded(storageKey, () => {
      if (
        ownedKeyRef.current !== storageKey ||
        storageKeyRef.current !== storageKey
      )
        return
      // #3493 返工：编辑中存的那份是自己写的，不当旧存储读回来
      const seen = new Set(
        [...inFlightRef.current, ...queueRef.current, ...parkedRef.current].map(
          (item) => item.id
        )
      )
      const landed = readStoredQueue(storageKey).filter(
        (item) => !seen.has(item.id)
      )
      if (landed.length === 0) return
      for (const item of landed) restoredIdsRef.current.add(item.id)
      commit([...landed, ...queueRef.current])
    })
  }, [storageKey, commit])

  // #1191 返工：挂着的时候别处把这个 key 下的排队消息搬走了（Ctrl+T 把草稿
  // 翻成聊天草稿，消息寄存到项目名下等着回项目时领），当场从排队区放下，
  // 不然还显示着、会在聊天里重试，下次改队列也会把它写回这个 key。
  useEffect(() => {
    if (!storageKey) return
    return subscribeStoredQueueLeft(storageKey, (ids) => {
      if (storageKeyRef.current !== storageKey) return
      const kept = queueRef.current.filter((item) => !ids.has(item.id))
      if (kept.length === queueRef.current.length) return
      for (const id of ids) restoredIdsRef.current.delete(id)
      commit(kept)
    })
  }, [storageKey, commit])

  // #1191 第 3 次返工：登记内存里的消息（存储存不下的也在），让标签那边
  // （「新建会话」、Ctrl+T）知道这个草稿的排队区不是空的。挪到别的 key 下
  // （moveStorageTo）以后这个 key 不再算有。第 4 次返工：交整条消息，
  // 标签那边比得出改过的内容有没有存进去。
  useEffect(() => {
    if (!storageKey) return
    return registerLiveQueue(storageKey, () =>
      storageKeyRef.current === storageKey
        ? [...inFlightRef.current, ...queueRef.current]
        : []
    )
  }, [storageKey])

  // Mirror every committed queue while the claim is ours (the key arriving
  // later — a draft that just got saved — writes what is queued once it is
  // claimed).
  useEffect(() => {
    if (!storageKey) return
    // 第 9 次返工：已经挪到别的 key 下（moveStorageTo），不再写旧 key
    if (storageKeyRef.current !== storageKey) return
    if (
      !persistQueue(
        storageKey,
        storedView(queue),
        ownedKeyRef.current,
        earlyWrittenRef
      )
    )
      loseClaim()
  }, [storageKey, queue, loseClaim, storedView])

  const moveStorageTo = useCallback((key: string) => {
    const from = storageKeyRef.current
    if (from === key || !canClaimStoredQueue(key)) return
    const memory = [...inFlightRef.current, ...queueRef.current]
    const memoryIds = new Set(memory.map((item) => item.id))
    // 旧 key 存着、还没读回内存的（刷新回来认领还没确认）一起带过去
    const fromStored =
      from && (ownedKeyRef.current === from || canClaimStoredQueue(from))
        ? readStoredQueue(from)
        : []
    const seen = new Set(memoryIds)
    const stored: QueuedMessage[] = []
    for (const item of [...readStoredQueue(key), ...fromStored]) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      stored.push(item)
    }
    writeStoredQueue(key, [...stored, ...memory])
    earlyWrittenRef.current = { key, ids: memoryIds }
    storageKeyRef.current = key
    if (!from) return
    // 新 key 确实存下了才清旧 key（超出存储上限时旧的那份留着）
    const landed = new Set(readStoredQueue(key).map((item) => item.id))
    if ([...fromStored, ...memory].every((item) => landed.has(item.id)))
      writeStoredQueue(from, [])
  }, [])

  const enqueue = useCallback(
    (
      draft: PromptDraft,
      modeId: string | null,
      opts?: { adoptSendTimeMode?: boolean }
    ) => {
      commit([
        ...queueRef.current,
        {
          id: randomUUID(),
          draft,
          modeId,
          ...(opts?.adoptSendTimeMode ? { adoptSendTimeMode: true } : {}),
        },
      ])
    },
    [commit]
  )

  const requeueFront = useCallback(
    (draft: PromptDraft, modeId: string | null) => {
      commit([{ id: randomUUID(), draft, modeId }, ...queueRef.current])
    },
    [commit]
  )

  const requeueFailed = useCallback(
    (
      draft: PromptDraft,
      modeId: string | null,
      failure?: QueueFailureKind
    ): string => {
      const id = randomUUID()
      commit([
        {
          id,
          draft,
          modeId,
          failed: true,
          ...(failure ? { failure } : {}),
        },
        ...queueRef.current,
      ])
      return id
    },
    [commit]
  )

  const failHead = useCallback(
    (failure?: QueueFailureKind, over?: QueueFailureKind) => {
      const current = queueRef.current
      if (current.length === 0) return
      if (over !== undefined) {
        const head = current[0]
        if (!head.failed || head.failure !== over || !failure) return
        commit([{ ...head, failure }, ...current.slice(1)])
        return
      }
      if (current[0].failed) return
      commit([
        { ...current[0], failed: true, ...(failure ? { failure } : {}) },
        ...current.slice(1),
      ])
    },
    [commit]
  )

  const retry = useCallback(
    (id: string) => {
      commit(
        queueRef.current.map((item) =>
          item.id === id ? { ...item, ...RETRY_CLEARS } : item
        )
      )
    },
    [commit]
  )

  const retryAll = useCallback((): number => {
    // Read the ref, not the state: a second click in the same tick (or an
    // auto-flush dequeue between them) must see this call's result.
    const editing = editingItemIdRef.current
    let cleared = 0
    const next = queueRef.current.map((item) => {
      if (!item.failed || item.id === editing) return item
      cleared += 1
      return { ...item, ...RETRY_CLEARS }
    })
    if (cleared > 0) commit(next)
    return cleared
  }, [commit])

  const dequeue = useCallback((): QueuedMessage | undefined => {
    const current = queueRef.current
    if (current.length === 0 || current[0].failed) return undefined
    // #2745：在路上的那份带上 inFlight 存下，刷新后读回成「不确定」
    inFlightRef.current = [
      ...inFlightRef.current,
      { ...current[0], inFlight: true },
    ]
    setInFlightVersion((v) => v + 1)
    commit(current.slice(1))
    return current[0]
  }, [commit])

  const hold = useCallback(
    (
      draft: PromptDraft,
      modeId: string | null,
      clientMessageId?: string,
      firstOfConversation?: boolean
    ): string => {
      const item: QueuedMessage = {
        id: randomUUID(),
        draft,
        modeId,
        ...(clientMessageId ? { clientMessageId } : {}),
        ...(firstOfConversation ? { firstOfConversation: true } : {}),
        inFlight: true,
      }
      inFlightRef.current = [...inFlightRef.current, item]
      setInFlightVersion((v) => v + 1)
      // 排队区本身没变，只是让存储当场写上这一条
      commit(queueRef.current)
      return item.id
    },
    [commit]
  )

  const stampInFlight = useCallback(
    (id: string, clientMessageId: string, firstOfConversation?: boolean) => {
      const before = inFlightRef.current
      if (!before.some((item) => item.id === id)) return
      inFlightRef.current = before.map((item) =>
        item.id === id
          ? {
              ...item,
              clientMessageId,
              ...(firstOfConversation ? { firstOfConversation: true } : {}),
            }
          : item
      )
      // 排队区本身没变，只是让存储当场写上这个 id
      commit(queueRef.current)
    },
    [commit]
  )

  const dropDeliveredItems = useCallback(
    (delivered: ReadonlySet<string>, firstUserText?: string | null) => {
      if (delivered.size === 0 && !firstUserText) return
      const current = queueRef.current
      // 新会话的第一条只认一份：同一段话读回了两条时只拿掉最前面那条
      let firstMatched = false
      const kept = current.filter((item) => {
        if (!item.failed || !item.uncertain || item.clientMessageId == null)
          return true
        if (delivered.has(item.clientMessageId)) return false
        if (
          !firstMatched &&
          item.firstOfConversation === true &&
          firstUserText &&
          draftTexts(item.draft).includes(firstUserText)
        ) {
          firstMatched = true
          return false
        }
        return true
      })
      if (kept.length === current.length) return
      const editing = editingItemIdRef.current
      if (editing != null && !kept.some((item) => item.id === editing))
        setEditingItemId(null)
      commit(kept)
    },
    [commit, setEditingItemId]
  )

  // #2745：`dropDelivered` 拿读到的会话详情比对过、没认出已经送到的不确定条目
  // （已保存的会话这才把它们以失败交给服务端）
  const checkedRef = useRef<Set<string>>(new Set())
  const [checkedVersion, setCheckedVersion] = useState(0)
  // #2823：已经按「确定没发出去」放回去发的那条（只放一次）
  const resentFirstRef = useRef(false)
  const dropDelivered = useCallback(
    (
      delivered: ReadonlySet<string>,
      firstUserText?: string | null,
      checked?: boolean,
      confirmedEmpty?: boolean
    ) => {
      dropDeliveredItems(delivered, firstUserText)
      if (!checked) return
      // #2823：会话确定是空的，新会话第一条那条不确定的就是确定没发出去：
      // 去掉失败、不确定，放回队首照常发（服务端按 id 去重，最多发一次）
      // 第一条只认一份（同一段话读回了两条时只发最前面那条，这个标签也只放
      // 一次）；正在编辑的不动
      if (confirmedEmpty && !resentFirstRef.current) {
        let undelivered = false
        const next = queueRef.current.map((item) => {
          if (
            undelivered ||
            !item.failed ||
            !item.uncertain ||
            item.firstOfConversation !== true ||
            item.id === editingItemIdRef.current
          )
            return item
          undelivered = true
          return { ...item, ...RETRY_CLEARS, serverPlacement: "head" as const }
        })
        if (undelivered) {
          resentFirstRef.current = true
          commit(next)
        }
      }
      let added = false
      for (const item of queueRef.current) {
        if (!item.uncertain || checkedRef.current.has(item.id)) continue
        checkedRef.current.add(item.id)
        added = true
      }
      if (added) setCheckedVersion((v) => v + 1)
    },
    [dropDeliveredItems, commit]
  )
  const deliveryChecked = useCallback(
    (id: string) => checkedRef.current.has(id),
    []
  )

  const settle = useCallback(
    (id: string) => {
      const before = inFlightRef.current
      if (!before.some((item) => item.id === id)) return
      inFlightRef.current = before.filter((item) => item.id !== id)
      setInFlightVersion((v) => v + 1)
      const key = storageKeyRef.current
      if (!key) return
      if (ownedKeyRef.current === key) {
        if (claimStoredQueue(key))
          writeStoredQueue(key, storedView(queueRef.current))
        return
      }
      // 认领还没确认、或者已经卸载：只拿掉这一条，别的原样留着
      if (!canClaimStoredQueue(key)) return
      const stored = readStoredQueue(key)
      if (stored.some((item) => item.id === id))
        writeStoredQueue(
          key,
          stored.filter((item) => item.id !== id)
        )
    },
    [storedView]
  )

  const remove = useCallback(
    (id: string) => {
      if (editingItemId === id) {
        setEditingItemId(null)
      }
      commit(queueRef.current.filter((item) => item.id !== id))
    },
    [commit, editingItemId, setEditingItemId]
  )

  const removeIfUnchanged = useCallback(
    (id: string, draft: PromptDraft): boolean => {
      if (editingItemIdRef.current === id) return false
      const current = queueRef.current
      const item = current.find((entry) => entry.id === id)
      if (!item || item.draft !== draft) return false
      commit(current.filter((entry) => entry.id !== id))
      return true
    },
    [commit]
  )

  const reorder = useCallback(
    (items: QueuedMessage[]) => {
      // Apply a reorder ONLY if it is a true permutation of the live queue, and
      // rebuild it from the AUTHORITATIVE items rather than the caller's
      // (possibly stale) objects. A drag emission carries the queue order from
      // the render it began in; if the live queue changed since (dequeue /
      // requeue / remove / updateItem), the dragged array is stale. Reject any
      // length mismatch, unknown id, or repeated id (e.g. `[A, A]` would
      // otherwise drop `B` and duplicate `A`); commit the current item objects
      // in the requested order so a concurrent `updateItem` isn't clobbered.
      const current = queueRef.current
      if (items.length !== current.length) return
      const byId = new Map(current.map((item) => [item.id, item]))
      const seen = new Set<string>()
      const next: QueuedMessage[] = []
      for (const item of items) {
        const authoritative = byId.get(item.id)
        if (!authoritative || seen.has(item.id)) return
        seen.add(item.id)
        next.push(authoritative)
      }
      commit(next)
    },
    [commit]
  )

  const updateItem = useCallback(
    (id: string, draft: PromptDraft) => {
      // #3518：先退出编辑，存储写的是保存后原来的样子，不再是「编辑中」那份
      setEditingItemId(null)
      commit(
        queueRef.current.map((item) =>
          item.id === id ? { ...item, draft } : item
        )
      )
    },
    [commit, setEditingItemId]
  )

  const moveToFront = useCallback(
    (id: string) => {
      const current = queueRef.current
      const index = current.findIndex((item) => item.id === id)
      if (index <= 0) return
      commit([current[index], ...current.filter((item) => item.id !== id)])
    },
    [commit]
  )

  const getQueueLength = useCallback(() => queueRef.current.length, [])

  // #2745：服务端排队区用的几个内部操作（见 `useMessageQueue`）。
  const patchItem = useCallback(
    (id: string, patch: Partial<QueuedMessage>) => {
      const current = queueRef.current
      if (!current.some((item) => item.id === id)) return
      commit(
        current.map((item) => (item.id === id ? { ...item, ...patch } : item))
      )
    },
    [commit]
  )
  const dropItem = useCallback(
    (id: string) => {
      const current = queueRef.current
      if (!current.some((item) => item.id === id)) return
      commit(current.filter((item) => item.id !== id))
    },
    [commit]
  )
  const pushFront = useCallback(
    (item: QueuedMessage) => {
      commit([item, ...queueRef.current.filter((q) => q.id !== item.id)])
    },
    [commit]
  )
  const readQueue = useCallback(() => queueRef.current, [])
  /** #3493：换掉只存不显示的那条（null 清掉），当场写进存储。 */
  const setParked = useCallback(
    (item: QueuedMessage | null) => {
      if (!item && parkedRef.current.length === 0) return
      parkedRef.current = item ? [item] : []
      // 排队区本身没变，只是让存储当场写上（或拿掉）这一条
      commit(queueRef.current)
    },
    [commit]
  )
  const inFlightCount = useCallback(() => inFlightRef.current.length, [])

  // #3518：开始、退出编辑都当场重写存储（见 `storedView`）：前端排着的那条
  // 编辑中刷新，读回来是「编辑时刷新、没发出」的失败，不会被自动发出
  const startEditing = useCallback(
    (id: string) => {
      setEditingItemId(id)
      if (queueRef.current.some((item) => item.id === id))
        commit(queueRef.current)
    },
    [commit, setEditingItemId]
  )

  const cancelEditing = useCallback(() => {
    const was = editingItemIdRef.current
    setEditingItemId(null)
    if (was != null && queueRef.current.some((item) => item.id === was))
      commit(queueRef.current)
  }, [commit, setEditingItemId])

  return {
    queue,
    enqueue,
    requeueFront,
    requeueFailed,
    failHead,
    retry,
    retryAll,
    dequeue,
    settle,
    hold,
    stampInFlight,
    dropDelivered,
    remove,
    removeIfUnchanged,
    reorder,
    moveToFront,
    updateItem,
    getQueueLength,
    moveStorageTo,
    editingItemId,
    startEditing,
    cancelEditing,
    setSendTimeMode: noopSetSendTimeMode,
    internal: {
      patchItem,
      dropItem,
      pushFront,
      readQueue,
      setParked,
      inFlightCount,
      inFlightVersion,
      deliveryChecked,
      checkedVersion,
    },
  }
}

function noopSetSendTimeMode() {}

interface LocalQueue extends UseMessageQueueReturn {
  internal: {
    patchItem: (id: string, patch: Partial<QueuedMessage>) => void
    dropItem: (id: string) => void
    pushFront: (item: QueuedMessage) => void
    readQueue: () => QueuedMessage[]
    setParked: (item: QueuedMessage | null) => void
    inFlightCount: () => number
    inFlightVersion: number
    deliveryChecked: (id: string) => boolean
    checkedVersion: number
  }
}

// ─── #2745：已保存会话的排队区放在服务端 ──────────────────────────────────

/** 服务端失败种类 → 排队区的失败种类（`auth` 才有「去登录」；旧队列以
 *  `turn_failed` 交过去的还是「已经发出，本轮中途失败」）。 */
function failureKindFromServer(kind: string | null): QueueFailureKind {
  return kind === "auth" || kind === "turn_failed" || kind === "agent_stuck"
    ? kind
    : "send_failed"
}

/** 文字块拼起来，比对缓存的草稿是不是同一份内容用。 */
function blocksTextKey(blocks: readonly PromptInputBlock[]): string {
  return blocks
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
}

/** 服务端只存 `PromptInputBlock` 列表；没有这一份的原草稿时由它还原一份。 */
export function draftFromServerBlocks(
  blocks: readonly PromptInputBlock[]
): PromptDraft {
  const text = blocksTextKey(blocks).trim()
  const names = blocks.flatMap((block) =>
    block.type === "resource_link" ? [block.name] : []
  )
  return {
    blocks: [...blocks],
    displayText: text || names.join(", "),
  }
}

/** 服务端的一条 → 排队区的一条。`cached` 是这个标签交过去时的原草稿。 */
export function queuedFromServer(
  item: ServerQueuedMessage,
  cached?: PromptDraft
): QueuedMessage {
  const draft =
    cached && blocksTextKey(cached.blocks) === blocksTextKey(item.blocks)
      ? cached
      : draftFromServerBlocks(item.blocks)
  const failed = item.status === "failed"
  return {
    id: item.id,
    draft,
    modeId: item.modeId,
    onServer: true,
    serverStatus: item.status === "sending" ? "sending" : "queued",
    ...(failed
      ? {
          failed: true,
          failure: failureKindFromServer(item.failureKind),
          ...(item.failureMessage
            ? { failureMessage: item.failureMessage }
            : {}),
        }
      : {}),
  }
}

/**
 * #2832：服务端模式下前端那几条怎么显示。服务端已经有同一个 id 的（交的请求
 * 还没返回、事件先到了）不显示（`hidden`）；失败的、要放队首的排在服务端那几条
 * 前面（`front`），等着交到队尾的排在后面（`back`）。
 */
function splitLocalQueue(
  local: readonly QueuedMessage[],
  serverItems: readonly QueuedMessage[],
  heldId: string | null
): {
  front: QueuedMessage[]
  back: QueuedMessage[]
  hidden: QueuedMessage[]
} {
  const onServer = new Set(serverItems.map((item) => item.id))
  if (heldId != null) onServer.add(heldId)
  const front: QueuedMessage[] = []
  const back: QueuedMessage[] = []
  const hidden: QueuedMessage[] = []
  for (const item of local) {
    if (onServer.has(item.id)) hidden.push(item)
    else if (item.failed || item.serverPlacement === "head") front.push(item)
    else back.push(item)
  }
  return { front, back, hidden }
}

/** #3493：编辑中撤回的那条存进浏览器的样子：没发出的失败（原因是
 *  「编辑时刷新、没发出」，排队区按界面语言显示），原来就失败的保留种类和
 *  原因。 */
function parkedCopy(item: QueuedMessage): QueuedMessage {
  const failureMessage = item.failed
    ? item.failureMessage
    : EDIT_REFRESH_UNSENT_MESSAGE
  return {
    id: item.id,
    draft: item.draft,
    modeId: item.modeId,
    failed: true,
    failure: item.failed ? (item.failure ?? "send_failed") : "send_failed",
    ...(failureMessage ? { failureMessage } : {}),
  }
}

/** #3518：前端排着、正在编辑的那条存进浏览器的样子。还排着的、断网没发出去
 *  的（offline）都存成「编辑时刷新、没发出」的失败：刷新回来留在排队区等
 *  用户点重试，不自动发，原因写编辑时刷新。原来就是别的失败的原样存。 */
function editingStoredCopy(item: QueuedMessage): QueuedMessage {
  if (item.failed && item.failure !== "offline") return item
  return {
    ...parkedCopy({ ...item, failed: undefined, failureMessage: undefined }),
    ...(item.adoptSendTimeMode ? { adoptSendTimeMode: true } : {}),
    ...(item.clientMessageId ? { clientMessageId: item.clientMessageId } : {}),
    ...(item.firstOfConversation ? { firstOfConversation: true } : {}),
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message
    if (typeof message === "string") return message
  }
  return String(error)
}

/**
 * `storageKey` (Cowork fork, #159): keep the queue across a page reload and an
 * app restart under this key (`messageQueueStorageKey`); null / omitted keeps
 * it in memory only. The queue read back at mount is all failed — see
 * `message-queue-storage.ts`. Only the window that claims the key reads and
 * writes it (dodoer #416); another window's queue stays in memory.
 *
 * #2745：`serverConversationId` 给了（已保存的会话），排队区存在服务端：
 * 列表从服务端读、订阅 `message-queue://changed`，入队、删除、排序、重试都
 * 交给服务端，由服务端在这一轮结束时按顺序发；`dequeue` 永远不出队，前端的
 * 自动发送就不会再发。前端只留两种：还没交过去的（交过去就拿掉）和交不过去 /
 * 直接发送失败的（标失败，点重试再交）。没给时和原来一样只在前端。
 */
export function useMessageQueue(
  storageKey?: string | null,
  opts?: {
    alsoReadKey?: string | null
    serverConversationId?: number | null
    /**
     * #2745：调用方会拿会话详情调 `dropDelivered(…, checked)`（详情面板）。
     * 给了 true，读回来的不确定条目等比对过再交给服务端；不给的（画布）直接交。
     */
    checksDelivered?: boolean
    /**
     * #3492：这条（前端那条 offline 失败）还在等离线自动重发
     * （useOfflineSendAutoRetry 的 `awaitingRetry`）。有这样一条的时候，前端
     * 排着的都先不交给服务端：服务端见会话空闲马上就发，会抢在它前面。等它
     * 重发了（或用户点了重试、删了），再按排队顺序一起交过去。
     */
    awaitingOfflineResend?: (queueItemId: string) => boolean
  }
): UseMessageQueueReturn {
  const local = useLocalMessageQueue(storageKey, {
    alsoReadKey: opts?.alsoReadKey,
  })
  const serverId = opts?.serverConversationId ?? null
  const checksDelivered = opts?.checksDelivered === true
  const awaitingOfflineResendRef = useRef(opts?.awaitingOfflineResend)
  useLayoutEffect(() => {
    awaitingOfflineResendRef.current = opts?.awaitingOfflineResend
  })
  const {
    patchItem,
    dropItem,
    pushFront,
    readQueue,
    setParked,
    inFlightCount,
    inFlightVersion,
    deliveryChecked,
    checkedVersion,
  } = local.internal
  const {
    queue: localQueue,
    editingItemId,
    startEditing: localStartEditing,
    cancelEditing: localCancelEditing,
    remove: localRemove,
    retry: localRetry,
    retryAll: localRetryAll,
    reorder: localReorder,
    moveToFront: localMoveToFront,
    updateItem: localUpdateItem,
    dequeue: localDequeue,
    getQueueLength: localGetQueueLength,
    requeueFront: localRequeueFront,
    failHead: localFailHead,
    removeIfUnchanged: localRemoveIfUnchanged,
  } = local

  const serverIdRef = useRef(serverId)
  useLayoutEffect(() => {
    serverIdRef.current = serverId
  }, [serverId])
  // 状态带上是哪个会话的：换了会话，旧会话那份当场不算（不用在 effect 里清）
  const [serverState, setServerState] = useState<{
    forId: number | null
    items: QueuedMessage[]
  }>({ forId: null, items: [] })
  const serverItemsRef = useRef<QueuedMessage[]>([])
  const setServerItems = useCallback((next: QueuedMessage[]) => {
    serverItemsRef.current = next
    setServerState({ forId: serverIdRef.current, items: next })
  }, [])
  // 这个标签交过去的原草稿（带图片字节、原来的显示文字），按条目 id
  const draftCacheRef = useRef<Map<string, PromptDraft>>(new Map())
  const fromServer = useCallback(
    (items: readonly ServerQueuedMessage[]) =>
      items.map((item) =>
        queuedFromServer(item, draftCacheRef.current.get(item.id))
      ),
    []
  )
  // 编辑中、已经从服务端撤回的那条和它原来的位置（见 startEditing）
  const [heldState, setHeldState] = useState<{
    forId: number | null
    item: QueuedMessage
    index: number
  } | null>(null)
  const heldRef = useRef<{ item: QueuedMessage; index: number } | null>(null)
  // #3493：撤回的那条同时存一份到浏览器（标成没发出）：编辑中刷新，刷新回来
  // 以失败交回服务端、留在排队区等用户点重试，不自动发。放回服务端、删掉、
  // 退出编辑时跟着清掉。
  const setHeld = useCallback(
    (next: { item: QueuedMessage; index: number } | null) => {
      heldRef.current = next
      setHeldState(next && { ...next, forId: serverIdRef.current })
      setParked(next && parkedCopy(next.item))
    },
    [setParked]
  )
  const [sendTimeMode, setSendTimeModeState] = useState<
    string | null | undefined
  >(undefined)
  const sendTimeModeRef = useRef(sendTimeMode)
  const setSendTimeMode = useCallback((modeId: string | null | undefined) => {
    sendTimeModeRef.current = modeId
    setSendTimeModeState(modeId)
  }, [])

  // 改服务端队列的请求一个接一个发：编辑是「删除 + 同一个 id 放回」，顺序乱了
  // 放回的会被删掉。
  const opsRef = useRef<Promise<void>>(Promise.resolve())
  const runOp = useCallback((op: () => Promise<void>) => {
    const next = opsRef.current.then(op).catch((error) => {
      console.error("[message-queue] server queue op failed:", error)
    })
    opsRef.current = next
    return next
  }, [])

  // 读列表、订阅变化事件；断线重连后再读一遍（期间的事件丢了）。
  // 事件比列表请求新：请求发出后来过事件的，请求的结果不用。
  const genRef = useRef(0)
  const reload = useCallback(
    (id: number) => {
      const gen = ++genRef.current
      void listMessageQueue(id)
        .then((items) => {
          if (gen !== genRef.current || serverIdRef.current !== id) return
          setServerItems(fromServer(items))
        })
        .catch((error) => {
          console.error("[message-queue] list failed:", error)
        })
    },
    [fromServer, setServerItems]
  )
  useEffect(() => {
    serverItemsRef.current = []
    heldRef.current = null
    setParked(null)
    if (serverId == null) return
    const id = serverId
    let disposed = false
    const unsubs: Array<() => void> = []
    void subscribe<MessageQueueChange>(
      MESSAGE_QUEUE_CHANGED_EVENT,
      (change) => {
        if (disposed || change.conversationId !== id) return
        genRef.current += 1
        setServerItems(fromServer(change.items))
      }
    )
      .then((off) => {
        if (disposed) off()
        else unsubs.push(off)
      })
      .catch(() => {})
    const offReconnect = onTransportReconnect(() => reload(id))
    if (offReconnect) unsubs.push(offReconnect)
    reload(id)
    return () => {
      disposed = true
      for (const off of unsubs) off()
    }
  }, [serverId, reload, fromServer, setServerItems, setParked])

  /** 服务端回来的一条先放进列表（事件可能还没到），不重复放。
   * `genAtRequest` 是发请求前的 `genRef`：请求期间来过变化事件、列表里又没有
   * 这条的，事件比这份返回新（可能已经发掉了，#2856），不往列表里塞，重新读
   * 一遍真实列表。 */
  const noteServerItem = useCallback(
    (
      item: ServerQueuedMessage,
      placement: MessageQueuePlacement,
      genAtRequest: number
    ) => {
      if (item.status === "sent") return
      if (serverIdRef.current !== item.conversationId) return
      const current = serverItemsRef.current
      if (current.some((entry) => entry.id === item.id)) return
      if (genRef.current !== genAtRequest) {
        reload(item.conversationId)
        return
      }
      const mapped = queuedFromServer(item, draftCacheRef.current.get(item.id))
      setServerItems(
        placement === "head" ? [mapped, ...current] : [...current, mapped]
      )
    },
    [setServerItems, reload]
  )

  // 前端排着、还没交给服务端的，交过去：在路上的（直接发送还没着落的）都有了
  // 着落再交，不然后排的会抢在它前面发出去。编辑中的不交；
  // `adoptSendTimeMode` 的等知道了模式再交。交不过去的标失败、写上原因，留在
  // 排队区等用户点重试。
  // 失败的只交从存储读回来的（刷新或升级前存下的旧队列，以及草稿会话建好前
  // 存下的），以失败交过去，服务端不会自动发它，交完这份存储就清掉；不确定送没
  // 送到的那几条等详情面板比对过（`dropDelivered`）再交。前端这次自己失败的
  // （直接发送失败、交不过去的）不交，留在前端。
  // #2899：网页和服务器之间断着（服务停了、正在重连）时不交，留在前端排着、
  // 不标失败；连上了这个 effect 重跑，自然交过去。桌面端一直算连着。
  const handingRef = useRef(false)
  const [handOverTick, setHandOverTick] = useState(0)
  const webLinkUp =
    useSyncExternalStore(
      subscribeWebConnection,
      getWebConnectionSnapshot,
      getWebConnectionServerSnapshot
    ) === "connected"
  useEffect(() => {
    if (serverId == null || handingRef.current) return
    if (!webLinkUp) return
    if (inFlightCount() > 0) return
    // #3492：断网时直接发送失败的那条在等离线自动重发，排在它后面的不能先交
    const awaitingResend = awaitingOfflineResendRef.current
    if (
      awaitingResend &&
      localQueue.some(
        (item) =>
          item.failed && item.failure === "offline" && awaitingResend(item.id)
      )
    )
      return
    const ready = localQueue.filter((item) => {
      if (item.id === editingItemId) return false
      if (item.adoptSendTimeMode && sendTimeMode === undefined) return false
      if (!item.failed) return true
      if (!item.fromStorage) return false
      return !item.uncertain || !checksDelivered || deliveryChecked(item.id)
    })
    if (ready.length === 0) return
    const conversationId = serverId
    // 放队首的倒着交（每条都插到最前面，交完顺序和排队区里一样），再交队尾的
    const heads = ready
      .filter((item) => item.serverPlacement === "head")
      .reverse()
    const tails = ready.filter((item) => item.serverPlacement !== "head")
    const batch: Array<[QueuedMessage, MessageQueuePlacement]> = [
      ...heads.map((item) => [item, "head"] as [QueuedMessage, "head"]),
      ...tails.map((item) => [item, "tail"] as [QueuedMessage, "tail"]),
    ]
    handingRef.current = true
    void runOp(async () => {
      for (const [item, placement] of batch) {
        draftCacheRef.current.set(item.id, item.draft)
        try {
          const genAtRequest = genRef.current
          const saved = await enqueueMessageQueueItem({
            conversationId,
            id: item.id,
            blocks: item.draft.blocks,
            modeId: item.adoptSendTimeMode
              ? (sendTimeModeRef.current ?? null)
              : item.modeId,
            placement,
            ...(item.failed
              ? {
                  failure: {
                    kind: item.failure ?? "send_failed",
                    // #2823：不确定的那条前端不再存原因，交过去时补上。
                    // #2864：没写原因的发送失败（刷新时请求还挂着、被掐断的
                    // 那条就是这样）也不知道发出去没有，同样带上这句，不让
                    // 服务端补一句「没有发出去」
                    message:
                      item.failureMessage ??
                      (item.uncertain ||
                      (item.failure ?? "send_failed") === "send_failed"
                        ? LEGACY_UNCERTAIN_SEND_MESSAGE
                        : ""),
                  },
                }
              : {}),
          })
          noteServerItem(saved, placement, genAtRequest)
          if (readQueue().some((entry) => entry.id === item.id)) {
            dropItem(item.id)
          } else {
            // 交的路上用户把它删了：服务端那份也删掉
            await deleteMessageQueueItem(item.id).catch(() => false)
          }
        } catch (error) {
          draftCacheRef.current.delete(item.id)
          // 不确定的那条留着不确定（还能按 id 认出已经送到）；不再算读回来的，
          // 不会一直重交。#2899：请求没进服务器（门户回 502/503、浏览器连不上）
          // 标 offline、不写原因，联网后由离线自动重发（useOfflineSendAutoRetry）
          // 再交一次。本来就失败的旧条目（不确定送没送到的、要登录的、上一轮
          // 失败的）照旧按失败留着，不改成 offline，免得联网后被自动重发出去
          const unreachable = !item.failed && isServerUnreachableError(error)
          patchItem(item.id, {
            failed: true,
            failure: unreachable ? "offline" : "send_failed",
            failureMessage: unreachable ? undefined : errorText(error),
            serverPlacement: undefined,
            fromStorage: undefined,
          })
        }
      }
    }).finally(() => {
      handingRef.current = false
      setHandOverTick((v) => v + 1)
    })
  }, [
    serverId,
    webLinkUp,
    localQueue,
    editingItemId,
    sendTimeMode,
    inFlightVersion,
    handOverTick,
    checksDelivered,
    checkedVersion,
    deliveryChecked,
    inFlightCount,
    readQueue,
    dropItem,
    patchItem,
    noteServerItem,
    runOp,
  ])

  const serverMode = serverId != null
  const serverItems = useMemo(
    () => (serverState.forId === serverId ? serverState.items : []),
    [serverState, serverId]
  )
  const held = heldState && heldState.forId === serverId ? heldState : null
  const isServerId = useCallback(
    (id: string) =>
      serverItemsRef.current.some((item) => item.id === id) ||
      heldRef.current?.item.id === id,
    []
  )

  // 显示的排队区：前端失败的、要放队首的在前，服务端的居中，前端等着交到队尾
  // 的在后（交过去也是排在队尾）；编辑中撤回的那条放回原位（排队区不显示编辑
  // 中的那条，但位置要占着，拖动排序按它算）。
  // #2832：服务端写库后先广播、再返回，事件到了而前端那份还没拿掉的那段时间，
  // 同一个 id 两边都有：以服务端那份为准，前端那份不显示、不算数。
  const localSplit = useMemo(
    () => splitLocalQueue(localQueue, serverItems, held?.item.id ?? null),
    [localQueue, serverItems, held]
  )
  const serverView = useMemo(() => {
    if (!held || serverItems.some((item) => item.id === held.item.id))
      return serverItems
    const at = Math.max(
      0,
      Math.min(held.index - localSplit.front.length, serverItems.length)
    )
    return [...serverItems.slice(0, at), held.item, ...serverItems.slice(at)]
  }, [serverItems, held, localSplit.front.length])
  const queue = useMemo(
    () =>
      serverMode
        ? [...localSplit.front, ...serverView, ...localSplit.back]
        : localQueue,
    [serverMode, localQueue, localSplit, serverView]
  )
  /** 当下（ref）的前端那几条按上面的规则分好。 */
  const splitNow = useCallback(
    () =>
      splitLocalQueue(
        readQueue(),
        serverItemsRef.current,
        heldRef.current?.item.id ?? null
      ),
    [readQueue]
  )
  const queueRef = useRef(queue)
  useLayoutEffect(() => {
    queueRef.current = queue
  }, [queue])

  const requeueFront = useCallback(
    (draft: PromptDraft, modeId: string | null) => {
      if (!serverIdRef.current) return localRequeueFront(draft, modeId)
      pushFront({ id: randomUUID(), draft, modeId, serverPlacement: "head" })
    },
    [localRequeueFront, pushFront]
  )

  const dequeue = useCallback((): QueuedMessage | undefined => {
    // 服务端排队区由服务端发，前端的自动发送一条都不出队
    if (serverIdRef.current != null) return undefined
    return localDequeue()
  }, [localDequeue])

  const failHead = useCallback(
    (failure?: QueueFailureKind, over?: QueueFailureKind) => {
      // 服务端那几条的失败由服务端标；这里只标前端还排着的
      if (serverIdRef.current != null && readQueue().length === 0) return
      localFailHead(failure, over)
    },
    [localFailHead, readQueue]
  )

  const retry = useCallback(
    (id: string) => {
      if (serverIdRef.current == null) return localRetry(id)
      if (serverItemsRef.current.some((item) => item.id === id)) {
        setServerItems(
          serverItemsRef.current.map((item) =>
            item.id === id
              ? {
                  ...item,
                  failed: undefined,
                  failure: undefined,
                  failureMessage: undefined,
                }
              : item
          )
        )
        void runOp(async () => {
          await retryMessageQueueItem(id)
        })
        return
      }
      // 前端那条：清掉失败，放队首交给服务端
      patchItem(id, { ...RETRY_CLEARS, serverPlacement: "head" })
    },
    [localRetry, patchItem, runOp, setServerItems]
  )

  const retryAll = useCallback((): number => {
    if (serverIdRef.current == null) return localRetryAll()
    const editing = editingItemId
    let cleared = 0
    for (const item of readQueue()) {
      if (!item.failed || item.id === editing) continue
      cleared += 1
      patchItem(item.id, { ...RETRY_CLEARS, serverPlacement: "head" })
    }
    const failedServer = serverItemsRef.current.filter(
      (item) => item.failed && item.id !== editing
    )
    if (failedServer.length > 0) {
      cleared += failedServer.length
      const ids = new Set(failedServer.map((item) => item.id))
      setServerItems(
        serverItemsRef.current.map((item) =>
          ids.has(item.id)
            ? {
                ...item,
                failed: undefined,
                failure: undefined,
                failureMessage: undefined,
              }
            : item
        )
      )
      void runOp(async () => {
        for (const item of failedServer) await retryMessageQueueItem(item.id)
      })
    }
    return cleared
  }, [
    editingItemId,
    localRetryAll,
    patchItem,
    readQueue,
    runOp,
    setServerItems,
  ])

  const remove = useCallback(
    (id: string) => {
      if (serverIdRef.current == null || !isServerId(id)) return localRemove(id)
      // 清掉编辑状态（排队区里没有这一条，本身不改）
      localRemove(id)
      if (heldRef.current?.item.id === id) {
        // 编辑开始时已经从服务端撤回了
        setHeld(null)
        return
      }
      setServerItems(serverItemsRef.current.filter((item) => item.id !== id))
      void runOp(async () => {
        await deleteMessageQueueItem(id)
      })
    },
    [isServerId, localRemove, runOp, setHeld, setServerItems]
  )

  const removeIfUnchanged = useCallback(
    (id: string, draft: PromptDraft): boolean => {
      // 服务端那几条不是失败副本，不走这条路
      if (serverIdRef.current != null && isServerId(id)) return false
      return localRemoveIfUnchanged(id, draft)
    },
    [isServerId, localRemoveIfUnchanged]
  )

  /** 按 `ids`（这个会话服务端队列的新顺序）重排服务端那几条。 */
  const reorderServer = useCallback(
    (ids: string[]) => {
      const byId = new Map(
        serverItemsRef.current.map((item) => [item.id, item])
      )
      const next = ids.flatMap((id) => {
        const item = byId.get(id)
        return item ? [item] : []
      })
      if (next.length !== serverItemsRef.current.length) return
      if (next.every((item, i) => item === serverItemsRef.current[i])) return
      setServerItems(next)
      const conversationId = serverIdRef.current
      if (conversationId == null) return
      void runOp(async () => {
        await reorderMessageQueue(conversationId, ids)
      })
    },
    [runOp, setServerItems]
  )

  const reorder = useCallback(
    (items: QueuedMessage[]) => {
      if (serverIdRef.current == null) return localReorder(items)
      // 和前端排队区同样只认真正的重排；前端那几条和服务端那几条各自排
      const current = queueRef.current
      if (items.length !== current.length) return
      const known = new Set(current.map((item) => item.id))
      const seen = new Set<string>()
      for (const item of items) {
        if (!known.has(item.id) || seen.has(item.id)) return
        seen.add(item.id)
      }
      // 显示的前端那几条各自排；服务端已经有了、不显示的那几条原样排在后面
      const { front, back, hidden } = splitNow()
      const localIds = new Set([...front, ...back].map((item) => item.id))
      localReorder([
        ...items.filter((item) => localIds.has(item.id)),
        ...hidden,
      ])
      const heldId = heldRef.current?.item.id
      reorderServer(
        items
          .filter((item) => !localIds.has(item.id) && item.id !== heldId)
          .map((item) => item.id)
      )
    },
    [localReorder, splitNow, reorderServer]
  )

  const moveToFront = useCallback(
    (id: string) => {
      if (serverIdRef.current == null || !isServerId(id))
        return localMoveToFront(id)
      if (heldRef.current?.item.id === id) return
      const ids = serverItemsRef.current.map((item) => item.id)
      reorderServer([id, ...ids.filter((other) => other !== id)])
    },
    [isServerId, localMoveToFront, reorderServer]
  )

  /** 编辑中撤回的那条放回服务端：原来的位置（队首就是队首）。 */
  const putBack = useCallback(
    (item: QueuedMessage, draft: PromptDraft, index: number) => {
      const conversationId = serverIdRef.current
      if (conversationId == null) return
      draftCacheRef.current.set(item.id, draft)
      void runOp(async () => {
        try {
          const genAtRequest = genRef.current
          const saved = await enqueueMessageQueueItem({
            conversationId,
            id: item.id,
            blocks: draft.blocks,
            modeId: item.modeId,
            placement: "head",
          })
          noteServerItem(saved, "head", genAtRequest)
          if (heldRef.current?.item.id === item.id) setHeld(null)
          // 不是队首的放回原来的位置
          const at = index - splitNow().front.length
          if (at > 0) {
            const ids = serverItemsRef.current
              .map((entry) => entry.id)
              .filter((id) => id !== item.id)
            const pos = Math.min(at, ids.length)
            const ordered = [...ids.slice(0, pos), item.id, ...ids.slice(pos)]
            await reorderMessageQueue(conversationId, ordered)
          }
        } catch (error) {
          // 放不回去：留在前端、标失败，点重试再交，不丢。#2899：服务器连不上
          // 的标 offline，联网后自动重交一次
          draftCacheRef.current.delete(item.id)
          if (heldRef.current?.item.id === item.id) setHeld(null)
          const unreachable = isServerUnreachableError(error)
          pushFront({
            id: item.id,
            draft,
            modeId: item.modeId,
            failed: true,
            failure: unreachable ? "offline" : "send_failed",
            ...(unreachable ? {} : { failureMessage: errorText(error) }),
          })
        }
      })
    },
    [noteServerItem, pushFront, splitNow, runOp, setHeld]
  )

  const startEditing = useCallback(
    (id: string) => {
      localStartEditing(id)
      if (serverIdRef.current == null) return
      const index = queueRef.current.findIndex((item) => item.id === id)
      const item = serverItemsRef.current.find((entry) => entry.id === id)
      if (!item || index < 0) return
      // 先从服务端撤回，编辑期间这一轮结束了也不会发出旧内容
      setHeld({ item, index })
      setServerItems(serverItemsRef.current.filter((entry) => entry.id !== id))
      void runOp(async () => {
        const withdrawn = await deleteMessageQueueItem(id).catch(() => false)
        if (withdrawn) return
        // 已经在发了（或发出去了）：编辑不了，退出编辑
        if (heldRef.current?.item.id === id) {
          setHeld(null)
          localCancelEditing()
          if (serverIdRef.current != null) reload(serverIdRef.current)
        }
      })
    },
    [
      localCancelEditing,
      localStartEditing,
      reload,
      runOp,
      setHeld,
      setServerItems,
    ]
  )

  const cancelEditing = useCallback(() => {
    localCancelEditing()
    const h = heldRef.current
    if (serverIdRef.current == null || !h) return
    putBack(h.item, h.item.draft, h.index)
  }, [localCancelEditing, putBack])

  const updateItem = useCallback(
    (id: string, draft: PromptDraft) => {
      const h = heldRef.current
      if (serverIdRef.current == null || !h || h.item.id !== id)
        return localUpdateItem(id, draft)
      localCancelEditing()
      setHeld({ item: { ...h.item, draft }, index: h.index })
      putBack(h.item, draft, h.index)
    },
    [localCancelEditing, localUpdateItem, putBack, setHeld]
  )

  const getQueueLength = useCallback(() => {
    if (serverIdRef.current == null) return localGetQueueLength()
    const h = heldRef.current
    const heldExtra =
      h && !serverItemsRef.current.some((item) => item.id === h.item.id) ? 1 : 0
    const { front, back } = splitNow()
    return (
      front.length + back.length + serverItemsRef.current.length + heldExtra
    )
  }, [localGetQueueLength, splitNow])

  return {
    ...local,
    queue,
    requeueFront,
    failHead,
    retry,
    retryAll,
    dequeue,
    remove,
    removeIfUnchanged,
    reorder,
    moveToFront,
    updateItem,
    getQueueLength,
    startEditing,
    cancelEditing,
    setSendTimeMode,
  }
}
