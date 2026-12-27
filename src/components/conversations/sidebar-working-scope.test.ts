import { describe, expect, it } from "vitest"

import type { DbConversationSummary } from "@/lib/types"
import {
  EMPTY_WORKING_ORDER,
  groupWorkingByFolder,
  heldInWorking,
  holdWorkingOrder,
  reconcileWorkingOrder,
  selectWorking,
  summarizeWorking,
  workingEntryOf,
  type WorkingContext,
} from "./sidebar-working-scope"

const T0 = Date.parse("2026-12-23T10:00:00Z")
const iso = (ms: number) => new Date(ms).toISOString()

function conv(
  id: number,
  status: string,
  extra: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  return {
    id,
    folder_id: 1,
    title: `conv-${id}`,
    title_locked: false,
    agent_type: "claude_code",
    status,
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 0,
    child_count: 0,
    created_at: iso(T0),
    updated_at: iso(T0 + 1000),
    pinned_at: null,
    ...extra,
  } as DbConversationSummary
}

function ctx(over: Partial<WorkingContext> = {}): WorkingContext {
  return {
    awaiting: {
      bySession: new Map(),
      byTaskConversation: new Set(),
      byConversation: new Map(),
      attachedSessions: new Set(),
    },
    background: { bySession: new Map(), byConversation: new Map() },
    seen: { baselineAt: 0, seen: {}, markedUnread: {} },
    enabledAt: T0,
    manual: {},
    openFolderIds: new Set([1, 2]),
    ...over,
  }
}

const awaitingOn = (...ids: number[]) =>
  ctx({
    awaiting: {
      bySession: new Map(),
      byTaskConversation: new Set(),
      byConversation: new Map(ids.map((id) => [id, "permission" as const])),
      attachedSessions: new Set(),
    },
  })

describe("workingEntryOf", () => {
  it("puts a session parked on the user first, ahead of its running turn", () => {
    expect(workingEntryOf(conv(1, "in_progress"), awaitingOn(1))).toMatchObject(
      { tier: 0, counted: true }
    )
  })

  it("takes a running turn and one waiting on background work as running", () => {
    expect(workingEntryOf(conv(1, "in_progress"), ctx())?.tier).toBe(1)
    const waiting = ctx({
      background: {
        bySession: new Map(),
        byConversation: new Map([[2, { count: 1, names: ["ci"] }]]),
      },
    })
    expect(workingEntryOf(conv(2, "pending_review"), waiting)).toMatchObject({
      tier: 1,
      counted: true,
    })
  })

  it("takes a「?」session as running but leaves it out of the count", () => {
    const uncertain = ctx({
      background: {
        bySession: new Map(),
        byConversation: new Map([
          [3, { count: 0, names: [], state: "uncertain" as const }],
        ]),
      },
    })
    expect(workingEntryOf(conv(3, "pending_review"), uncertain)).toMatchObject({
      tier: 1,
      counted: false,
    })
  })

  it("leaves out a session only its own timers keep going", () => {
    const scheduled = ctx({
      background: {
        bySession: new Map(),
        byConversation: new Map([
          [4, { count: 1, names: [], schedule: { nextFireAt: T0 + 9e6 } }],
          [
            5,
            {
              count: 1,
              names: [],
              schedule: { nextFireAt: null, firing: true },
            },
          ],
        ]),
      },
    })
    expect(workingEntryOf(conv(4, "pending_review"), scheduled)).toBeNull()
    // The turn a timer fired by itself is the schedule's, not the user's work.
    expect(workingEntryOf(conv(5, "in_progress"), scheduled)).toBeNull()
  })

  it("keeps a failed turn ahead of a finished one until each is accepted", () => {
    expect(workingEntryOf(conv(1, "cancelled"), ctx())?.tier).toBe(2)
    expect(workingEntryOf(conv(2, "pending_review"), ctx())?.tier).toBe(3)
    const accepted = ctx({
      seen: { baselineAt: 0, seen: { "2": T0 + 5000 }, markedUnread: {} },
    })
    expect(workingEntryOf(conv(2, "pending_review"), accepted)).toBeNull()
    expect(workingEntryOf(conv(6, "completed"), ctx())).toBeNull()
  })

  it("does not take unread that piled up before the feature first ran", () => {
    const old = conv(1, "pending_review", { updated_at: iso(T0 - 1000) })
    expect(workingEntryOf(old, ctx())).toBeNull()
    // Marked unread by hand: the time of the mark decides.
    const marked = (at: number) =>
      ctx({ seen: { baselineAt: 0, seen: {}, markedUnread: { "1": at } } })
    expect(workingEntryOf(old, marked(T0 - 500))).toBeNull()
    expect(workingEntryOf(old, marked(T0 + 500))?.tier).toBe(3)
  })

  it("leaves out sub-sessions and sessions of a closed folder, keeps chats", () => {
    expect(
      workingEntryOf(conv(1, "in_progress", { parent_id: 9 }), ctx())
    ).toBeNull()
    expect(
      workingEntryOf(conv(2, "in_progress", { folder_id: 7 }), ctx())
    ).toBeNull()
    expect(
      workingEntryOf(
        conv(3, "in_progress", { folder_id: 7, kind: "chat" }),
        ctx()
      )?.tier
    ).toBe(1)
  })
})

describe("selectWorking / summarizeWorking", () => {
  it("counts every entry but the「?」ones, and the ones parked on the user", () => {
    const c = awaitingOn(1)
    c.background = {
      bySession: new Map(),
      byConversation: new Map([
        [4, { count: 0, names: [], state: "uncertain" as const }],
      ]),
    }
    const entries = selectWorking(
      [
        conv(1, "in_progress"),
        conv(2, "in_progress"),
        conv(3, "pending_review"),
        conv(4, "pending_review"),
        conv(5, "completed"),
      ],
      c
    )
    expect(entries.map((e) => e.conversation.id)).toEqual([1, 2, 3, 4])
    expect(summarizeWorking(entries)).toEqual({ count: 3, awaiting: 1 })
  })
})

describe("reconcileWorkingOrder", () => {
  const ids = (list: DbConversationSummary[]) => list.map((c) => c.id)
  const run = (id: number, updatedAt: number) =>
    conv(id, "in_progress", { updated_at: iso(updatedAt) })

  it("orders by tier, and within a tier by who got there first", () => {
    const entries = selectWorking(
      [run(1, T0 + 3000), run(2, T0 + 1000), conv(3, "cancelled"), run(4, T0)],
      awaitingOn(4)
    )
    const { list } = reconcileWorkingOrder(EMPTY_WORKING_ORDER, entries)
    // 4 waits on the user; 2 was active before 1; the failed one is last.
    expect(ids(list)).toEqual([4, 2, 1, 3])
  })

  it("keeps the order of a tier when activity times change", () => {
    const first = reconcileWorkingOrder(
      EMPTY_WORKING_ORDER,
      selectWorking([run(1, T0 + 1000), run(2, T0 + 2000)], ctx())
    )
    expect(ids(first.list)).toEqual([1, 2])
    const second = reconcileWorkingOrder(
      first.order,
      selectWorking([run(1, T0 + 9000), run(2, T0 + 2000)], ctx())
    )
    expect(ids(second.list)).toEqual([1, 2])
  })

  it("puts a newcomer, and a session that changed tier, last in its tier", () => {
    const first = reconcileWorkingOrder(
      EMPTY_WORKING_ORDER,
      selectWorking([run(1, T0 + 1000), run(2, T0 + 2000)], ctx())
    )
    // 3 starts running — with an older activity time than the others.
    const second = reconcileWorkingOrder(
      first.order,
      selectWorking([run(3, T0), run(1, T0 + 1000), run(2, T0 + 2000)], ctx())
    )
    expect(ids(second.list)).toEqual([1, 2, 3])
    // 1 ends its turn: last among the finished; 2 and 3 keep their places.
    const third = reconcileWorkingOrder(
      second.order,
      selectWorking(
        [
          run(3, T0),
          conv(1, "pending_review", { updated_at: iso(T0 + 5000) }),
          run(2, T0 + 2000),
          conv(9, "pending_review", { updated_at: iso(T0 + 4000) }),
        ],
        ctx()
      )
    )
    expect(ids(third.list)).toEqual([2, 3, 9, 1])
  })
})

describe("holdWorkingOrder", () => {
  it("keeps what is shown where it is, drops what left, adds nothing", () => {
    const entries = selectWorking(
      [
        conv(1, "pending_review"),
        conv(2, "in_progress"),
        conv(4, "in_progress"),
      ],
      awaitingOn(4)
    )
    // Shown before: 3 (since accepted), 1, 2. 4 arrived while held.
    const held = holdWorkingOrder([3, 1, 2], entries)
    expect(held.map((c) => c.id)).toEqual([1, 2])
    // The rows carry the latest summaries, so their marks stay current.
    expect(held[0]).toBe(entries[0].conversation)
  })
})

describe("groupWorkingByFolder", () => {
  it("groups by display folder in the given order, chats apart", () => {
    const list = [
      conv(1, "in_progress", { folder_id: 2 }),
      conv(2, "in_progress", { folder_id: 5 }),
      conv(3, "in_progress", { folder_id: 7, kind: "chat" }),
      conv(4, "in_progress", { folder_id: 2, pinned_at: iso(T0) }),
    ]
    const grouped = groupWorkingByFolder(list, new Map([[5, 2]]))
    // The worktree folder 5 shows under its repo 2; a pinned session stays
    // with its folder here (this scope has no Pinned section).
    expect([...grouped.byFolder.keys()]).toEqual([2])
    expect(grouped.byFolder.get(2)!.map((c) => c.id)).toEqual([1, 2, 4])
    expect(grouped.chats.map((c) => c.id)).toEqual([3])
  })

  it("hands back the previous arrays when nothing in them changed", () => {
    const list = [
      conv(1, "in_progress"),
      conv(3, "in_progress", { kind: "chat" }),
    ]
    const first = groupWorkingByFolder(list, new Map())
    const second = groupWorkingByFolder([...list], new Map(), first)
    expect(second.byFolder.get(1)).toBe(first.byFolder.get(1))
    expect(second.chats).toBe(first.chats)
  })
})

describe("sessions put there by hand", () => {
  const byHand = (...ids: number[]) =>
    Object.fromEntries(ids.map((id) => [String(id), T0 + 5]))

  it("lists an idle one the user put there, last, and counts it", () => {
    const entry = workingEntryOf(
      conv(1, "pending_review"),
      ctx({
        manual: byHand(1),
        seen: { baselineAt: 0, seen: { "1": T0 + 1000 }, markedUnread: {} },
      })
    )
    expect(entry).toMatchObject({ tier: 4, manual: true, counted: true })
  })

  it("says which entries are there by hand, whatever their state", () => {
    const c = ctx({ manual: byHand(1) })
    expect(workingEntryOf(conv(1, "in_progress"), c)).toMatchObject({
      tier: 1,
      manual: true,
    })
    expect(workingEntryOf(conv(2, "in_progress"), c)).toMatchObject({
      tier: 1,
      manual: false,
    })
    expect(
      workingEntryOf(conv(1, "in_progress"), {
        ...awaitingOn(1),
        manual: byHand(1),
      })
    ).toMatchObject({ tier: 0, manual: true })
  })

  it("keeps it once accepted: only its unread goes", () => {
    const unread = ctx({ manual: byHand(1) })
    expect(workingEntryOf(conv(1, "pending_review"), unread)?.tier).toBe(3)
    expect(workingEntryOf(conv(1, "cancelled"), unread)?.tier).toBe(2)
    const accepted = ctx({
      manual: byHand(1),
      seen: { baselineAt: 0, seen: { "1": T0 + 1000 }, markedUnread: {} },
    })
    expect(workingEntryOf(conv(1, "pending_review"), accepted)?.tier).toBe(4)
  })

  it("shows its unread even from before the feature first ran", () => {
    const old = conv(1, "pending_review", { updated_at: iso(T0 - 60_000) })
    expect(workingEntryOf(old, ctx())).toBeNull()
    expect(workingEntryOf(old, ctx({ manual: byHand(1) }))?.tier).toBe(3)
  })

  it("keeps one only its own timers keep going, as idle", () => {
    const scheduled = ctx({
      manual: byHand(1),
      background: {
        bySession: new Map(),
        byConversation: new Map([
          [1, { count: 1, names: [], schedule: { nextFireAt: null } }],
        ]),
      },
    })
    expect(workingEntryOf(conv(1, "pending_review"), scheduled)?.tier).toBe(4)
  })

  // A pinned row is drawn whatever its folder: the user can reach it, so it
  // is taken in by the same rules. Not pinned, it has no row anywhere.
  it("takes in a pinned session of a closed folder by the same rules", () => {
    const pinned = { folder_id: 7, pinned_at: iso(T0) }
    expect(
      workingEntryOf(conv(1, "in_progress", pinned), awaitingOn(1))
    ).toMatchObject({ tier: 0, counted: true })
    expect(workingEntryOf(conv(2, "in_progress", pinned), ctx())?.tier).toBe(1)
    expect(workingEntryOf(conv(3, "pending_review", pinned), ctx())?.tier).toBe(
      3
    )
    // Read: not in hand, pinned or not.
    const read = ctx({
      seen: { baselineAt: 0, seen: { "4": T0 + 1000 }, markedUnread: {} },
    })
    expect(workingEntryOf(conv(4, "pending_review", pinned), read)).toBeNull()
    expect(
      workingEntryOf(conv(4, "pending", pinned), {
        ...read,
        manual: { "4": T0 },
      })?.tier
    ).toBe(4)
    expect(
      summarizeWorking(
        selectWorking(
          [conv(1, "in_progress", pinned), conv(5, "in_progress")],
          awaitingOn(1)
        )
      )
    ).toEqual({ count: 2, awaiting: 1 })
  })

  it("still leaves out a sub-session and a session of a closed folder", () => {
    const c = ctx({ manual: byHand(1, 2) })
    expect(workingEntryOf(conv(1, "pending", { parent_id: 9 }), c)).toBeNull()
    expect(workingEntryOf(conv(2, "pending", { folder_id: 7 }), c)).toBeNull()
  })

  it("orders the idle ones after everything else", () => {
    const c = ctx({
      manual: byHand(1),
      seen: { baselineAt: 0, seen: { "1": T0 + 1000 }, markedUnread: {} },
    })
    const entries = selectWorking(
      [
        conv(1, "pending_review"),
        conv(2, "pending_review"),
        conv(3, "in_progress"),
      ],
      c
    )
    const { list } = reconcileWorkingOrder(EMPTY_WORKING_ORDER, entries)
    expect(list.map((x) => x.id)).toEqual([3, 2, 1])
    expect(summarizeWorking(entries).count).toBe(3)
  })
})

describe("heldInWorking", () => {
  const none = { waiting: null, uncertain: null }

  it("holds a session that runs, waits on background work, is unclear or asks", () => {
    expect(heldInWorking(true, "pending_review", none)).toBe(true)
    expect(heldInWorking(false, "in_progress", none)).toBe(true)
    expect(
      heldInWorking(false, "pending_review", {
        ...none,
        waiting: { count: 1, names: ["ci"] },
      })
    ).toBe(true)
    expect(
      heldInWorking(false, "in_progress", {
        ...none,
        uncertain: { count: 0, names: [], state: "uncertain" },
      })
    ).toBe(true)
  })

  it("does not hold an idle one, nor one only its timers keep going", () => {
    expect(heldInWorking(false, "pending_review", none)).toBe(false)
    expect(
      heldInWorking(false, "in_progress", {
        ...none,
        waiting: {
          count: 1,
          names: [],
          schedule: { nextFireAt: null, firing: true },
        },
      })
    ).toBe(false)
  })
})
