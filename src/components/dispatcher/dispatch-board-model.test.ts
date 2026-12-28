import { describe, expect, it } from "vitest"

import type {
  ConversationStatus,
  DbConversationSummary,
  DispatchBoardSession,
  DispatchMatter,
} from "@/lib/types"

import {
  canAccept,
  canAcceptMatter,
  countDispatchRows,
  dispatchItems,
  dispatchRows,
  dispatchStateOf,
  isDispatched,
  isMoving,
  matchingLast,
  type DispatchState,
} from "./dispatch-board-model"

const TAG = 7
const T0 = Date.parse("2026-12-27T10:00:00Z")
/** `minutes` 分钟以前。 */
const ago = (minutes: number) => new Date(T0 - minutes * 60_000).toISOString()

function conv(
  id: number,
  status: ConversationStatus,
  extra: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  return {
    id,
    folder_id: 4,
    title: `Task ${id}`,
    title_locked: false,
    agent_type: "claude_code",
    status,
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 0,
    child_count: 0,
    created_at: ago(60),
    updated_at: ago(id),
    pinned_at: null,
    tag_ids: [TAG],
    ...extra,
  }
}

const live = (
  id: number,
  extra: Partial<DispatchBoardSession> = {}
): DispatchBoardSession => ({ conversation_id: id, ...extra })

const running = (stalled: boolean) => ({
  last_progress_at: ago(1),
  stalled,
  steps_done: 0,
})

const question = (minutes: number) => ({
  reason: "question" as const,
  since: ago(minutes),
  via_child: false,
})

describe("which sessions count as handed out", () => {
  it("takes top-level regular sessions with the tag, whether or not still watched", () => {
    expect(isDispatched(conv(1, "in_progress"), TAG)).toBe(true)
    expect(isDispatched(conv(1, "completed"), TAG)).toBe(true)
    expect(isDispatched(conv(1, "in_progress", { tag_ids: [3] }), TAG)).toBe(
      false
    )
    expect(
      isDispatched(conv(1, "in_progress", { tag_ids: undefined }), TAG)
    ).toBe(false)
    expect(isDispatched(conv(1, "in_progress", { parent_id: 9 }), TAG)).toBe(
      false
    )
    expect(isDispatched(conv(1, "in_progress", { kind: "chat" }), TAG)).toBe(
      false
    )
  })

  it("has nothing before the tag exists", () => {
    expect(isDispatched(conv(1, "in_progress"), null)).toBe(false)
  })
})

describe("the state of one session", () => {
  const cases: [
    string,
    DbConversationSummary,
    DispatchBoardSession | undefined,
    boolean,
    DispatchState,
  ][] = [
    [
      "asks the user something mid-turn",
      conv(1, "in_progress"),
      live(1, { awaiting: question(1), running: running(true) }),
      false,
      "waiting",
    ],
    [
      "waits for the user after its turn",
      conv(1, "pending_review"),
      live(1, { awaiting: question(1) }),
      true,
      "waiting",
    ],
    ["runs", conv(1, "in_progress"), live(1), false, "running"],
    ["runs, not read yet", conv(1, "in_progress"), undefined, false, "running"],
    [
      "runs but went quiet",
      conv(1, "in_progress"),
      live(1, { running: running(true) }),
      false,
      "stalled",
    ],
    [
      "failed",
      conv(1, "cancelled"),
      live(1, { last: { at: ago(1), kind: "error" } }),
      true,
      "error",
    ],
    [
      "was stopped",
      conv(1, "cancelled"),
      live(1, { last: { at: ago(1), kind: "stopped" } }),
      true,
      "interrupted",
    ],
    [
      "lost its connection",
      conv(1, "cancelled"),
      live(1, { last: { at: ago(1), kind: "lost" } }),
      true,
      "interrupted",
    ],
    [
      "was cut off by a restart after an earlier failed turn",
      conv(1, "cancelled", { interrupted_at: ago(1) }),
      live(1, { last: { at: ago(30), kind: "error" } }),
      true,
      "interrupted",
    ],
    [
      "was cut off, with nothing on record",
      conv(1, "cancelled"),
      undefined,
      true,
      "interrupted",
    ],
    [
      "was stopped with background work left: still cut off, not in progress",
      conv(1, "cancelled"),
      live(1, { background: 2 }),
      true,
      "interrupted",
    ],
    [
      "failed and was accepted",
      conv(1, "cancelled"),
      live(1, { last: { at: ago(1), kind: "error" } }),
      false,
      "accepted",
    ],
    ["finished", conv(1, "pending_review"), undefined, true, "unread"],
    [
      "finished with background work left",
      conv(1, "pending_review"),
      live(1, { background: 1 }),
      true,
      "background",
    ],
    [
      "finished its turn with a sub-session still at work",
      conv(1, "pending_review"),
      live(1, { children: 1 }),
      true,
      "background",
    ],
    [
      "was stopped with a sub-session still at work",
      conv(1, "cancelled"),
      live(1, { children: 1 }),
      true,
      "interrupted",
    ],
    [
      "finished and was accepted",
      conv(1, "pending_review"),
      undefined,
      false,
      "accepted",
    ],
    ["was marked completed", conv(1, "completed"), live(1), false, "accepted"],
  ]
  it.each(cases)("%s", (_name, conversation, session, unread, expected) => {
    expect(dispatchStateOf(conversation, session, unread)).toBe(expected)
  })
})

describe("the last result on record", () => {
  const done = { at: ago(30), kind: "done" as const, text: "All green" }
  const failed = { at: ago(30), kind: "error" as const, text: "Boom" }

  it("is used only when it is of the turn the status is about", () => {
    expect(matchingLast(conv(1, "pending_review"), done)).toBe(done)
    expect(matchingLast(conv(1, "cancelled"), failed)).toBe(failed)
    // 更早一轮的：现在的状态是另一回事。
    expect(matchingLast(conv(1, "cancelled"), done)).toBeUndefined()
    expect(matchingLast(conv(1, "pending_review"), failed)).toBeUndefined()
    expect(
      matchingLast(conv(1, "cancelled", { interrupted_at: ago(1) }), failed)
    ).toBeUndefined()
    expect(matchingLast(conv(1, "pending_review"), undefined)).toBeUndefined()
  })
})

describe("the rows", () => {
  it("go: waiting, failed or stalled, cut off, finished, running, accepted", () => {
    const conversations = [
      conv(1, "in_progress"),
      conv(2, "pending_review"),
      conv(3, "pending_review"),
      conv(4, "cancelled"),
      conv(5, "in_progress"),
      conv(6, "cancelled"),
      conv(7, "in_progress"),
      conv(8, "pending_review"),
      conv(9, "in_progress", { tag_ids: [] }),
    ]
    const sessions = new Map(
      [
        live(4, { last: { at: ago(4), kind: "stopped" } }),
        live(5, { running: { ...running(true), since: ago(5) } }),
        live(6, { last: { at: ago(6), kind: "error" } }),
        live(7, { awaiting: question(7) }),
        live(8, { background: 1 }),
      ].map((session) => [session.conversation_id, session])
    )
    const rows = dispatchRows(
      conversations,
      TAG,
      sessions,
      (conversation) => conversation.id !== 2
    )
    expect(rows.map((row) => [row.conversation.id, row.state])).toEqual([
      [7, "waiting"],
      [5, "stalled"],
      [6, "error"],
      [4, "interrupted"],
      [3, "unread"],
      [1, "running"],
      [8, "background"],
      [2, "accepted"],
    ])
    expect(countDispatchRows(rows)).toEqual({
      waiting: 1,
      problems: 3,
      unread: 1,
      running: 2,
      accepted: 1,
    })
  })

  it("put the longest wait first, and otherwise the latest first", () => {
    const waiting = dispatchRows(
      [conv(1, "in_progress"), conv(2, "in_progress")],
      TAG,
      new Map([
        [1, live(1, { awaiting: question(3) })],
        [2, live(2, { awaiting: question(40) })],
      ]),
      () => false
    )
    expect(waiting.map((row) => row.conversation.id)).toEqual([2, 1])

    const finished = dispatchRows(
      [
        conv(1, "pending_review", { updated_at: ago(20) }),
        conv(2, "pending_review", { updated_at: ago(5) }),
      ],
      TAG,
      new Map(),
      () => true
    )
    expect(finished.map((row) => row.conversation.id)).toEqual([2, 1])
  })

  it("count time from the question, the turn's start, or the end", () => {
    const since = (
      conversation: DbConversationSummary,
      session?: DispatchBoardSession
    ) =>
      dispatchRows(
        [conversation],
        TAG,
        new Map(session ? [[conversation.id, session]] : []),
        () => true
      )[0].since

    expect(
      since(conv(1, "in_progress"), live(1, { awaiting: question(9) }))
    ).toBe(ago(9))
    expect(
      since(
        conv(1, "in_progress"),
        live(1, { running: { ...running(false), since: ago(12) } })
      )
    ).toBe(ago(12))
    expect(
      since(
        conv(1, "pending_review"),
        live(1, { last: { at: ago(8), kind: "done" } })
      )
    ).toBe(ago(8))
    // 更早一轮的结果不算。
    expect(
      since(
        conv(1, "cancelled", { interrupted_at: ago(2) }),
        live(1, { last: { at: ago(50), kind: "done" } })
      )
    ).toBe(ago(2))
    expect(since(conv(3, "pending_review"))).toBe(ago(3))
  })
})

describe("the matters", () => {
  const matter = (id: string, ids: number[]): DispatchMatter => ({
    id,
    conversation_ids: ids,
  })
  /** 会话编号 → 状态；没写的不在列表里。 */
  const itemsOf = (
    states: Record<number, DispatchState>,
    matters: DispatchMatter[]
  ) => {
    const status: Record<DispatchState, ConversationStatus> = {
      waiting: "in_progress",
      stalled: "in_progress",
      running: "in_progress",
      error: "cancelled",
      interrupted: "cancelled",
      unread: "pending_review",
      background: "pending_review",
      accepted: "pending_review",
    }
    const session = (id: number, state: DispatchState) =>
      live(
        id,
        {
          waiting: { awaiting: question(id) },
          stalled: { running: running(true) },
          running: { running: running(false) },
          background: { background: 1 },
          error: { last: { at: ago(id), kind: "error" as const } },
          interrupted: {},
          unread: {},
          accepted: {},
        }[state]
      )
    const entries = Object.entries(states).map(
      ([id, state]) => [Number(id), state] as const
    )
    const rows = dispatchRows(
      entries.map(([id, state]) => conv(id, status[state])),
      TAG,
      new Map(entries.map(([id, state]) => [id, session(id, state)])),
      (conversation) => states[conversation.id] !== "accepted"
    )
    expect(
      Object.fromEntries(rows.map((row) => [row.conversation.id, row.state]))
    ).toEqual(states)
    return dispatchItems(rows, matters)
  }
  const shape = (items: ReturnType<typeof itemsOf>) =>
    items.map((item) => [
      item.matter?.id ?? null,
      item.state,
      item.rows.map((row) => row.conversation.id),
    ])

  it("are one item each, the most urgent session first; the rest stay as they were", () => {
    const items = itemsOf(
      { 1: "unread", 2: "running", 3: "waiting", 4: "error", 5: "accepted" },
      [matter("a", [1, 2, 3])]
    )
    expect(shape(items)).toEqual([
      ["a", "waiting", [3, 2, 1]],
      [null, "error", [4]],
      [null, "accepted", [5]],
    ])
    expect(items[0].since).toBe(ago(3))
    // 上面的数目按件数：一件事只算在它最急的那一类里。
    expect(countDispatchRows(items)).toEqual({
      waiting: 1,
      problems: 1,
      unread: 0,
      running: 0,
      accepted: 1,
    })
  })

  it("are not finished while one of their sessions still runs", () => {
    for (const busy of ["running", "background"] as const) {
      const items = itemsOf({ 1: "unread", 2: busy, 3: "unread" }, [
        matter("a", [1, 2]),
      ])
      // 做完没看的单个会话排在还在跑的那件前面。
      expect(shape(items)).toEqual([
        [null, "unread", [3]],
        ["a", busy, [2, 1]],
      ])
      expect(items.some(canAcceptMatter)).toBe(false)
    }
  })

  it("can be accepted as a whole only once everything in them finished", () => {
    const accept = (states: DispatchState[]) => {
      const byId = Object.fromEntries(
        states.map((state, index) => [index + 1, state])
      )
      const [item] = itemsOf(byId, [matter("a", Object.keys(byId).map(Number))])
      return canAcceptMatter(item)
    }
    expect(accept(["unread", "unread"])).toBe(true)
    expect(accept(["unread", "accepted"])).toBe(true)
    expect(accept(["accepted", "accepted"])).toBe(false)
    for (const state of [
      "waiting",
      "error",
      "stalled",
      "interrupted",
      "running",
      "background",
    ] as const) {
      expect(accept(["unread", state, "accepted"])).toBe(false)
    }
  })

  it("with one session left in the list look like that session", () => {
    const items = itemsOf({ 1: "unread" }, [matter("a", [1, 2])])
    expect(shape(items)).toEqual([[null, "unread", [1]]])
    expect(canAcceptMatter(items[0])).toBe(false)
  })
})

it("offers “accepted” for what ended, and keeps reading what still changes", () => {
  const states: DispatchState[] = [
    "waiting",
    "error",
    "stalled",
    "interrupted",
    "unread",
    "running",
    "background",
    "accepted",
  ]
  expect(states.filter(canAccept)).toEqual(["error", "interrupted", "unread"])
  expect(states.filter(isMoving)).toEqual([
    "waiting",
    "stalled",
    "running",
    "background",
  ])
})
