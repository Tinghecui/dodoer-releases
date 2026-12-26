import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type {
  AsyncTaskRecord,
  BackgroundPendingEntry,
  BackgroundUncertainReason,
  ConnectionStatus,
} from "@/lib/types"
import {
  applyServerBackgroundPending,
  backgroundMarkFor,
  backgroundMarkOf,
  backgroundPendingOf,
  countsAsRunning,
  holdsBackUnread,
  isConversationActive,
  publishBackgroundPending,
  replaceServerBackgroundPending,
  reportsBackgroundPending,
  scheduleWatchFiring,
  scheduleWatchKey,
  useBackgroundPending,
  useBackgroundPendingStore,
  useBackgroundPendingSync,
} from "./background-pending-store"

// Cowork fork: the server feed the sync hook wires up.
const h = vi.hoisted(() => ({
  channel: null as null | string,
  handler: null as null | ((entry: unknown) => void),
  reconnect: null as null | (() => void),
  dispose: vi.fn(),
  offReconnect: vi.fn(),
  list: vi.fn(async (): Promise<unknown[]> => []),
}))

vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(async (channel: string, handler: (e: unknown) => void) => {
    h.channel = channel
    h.handler = handler
    return h.dispose
  }),
  onTransportReconnect: vi.fn((cb: () => void) => {
    h.reconnect = cb
    return h.offReconnect
  }),
}))

vi.mock("@/lib/api", () => ({
  acpListBackgroundPending: h.list,
}))

const entry = (
  conversationId: number,
  count: number,
  names: string[] = []
): BackgroundPendingEntry => ({ conversation_id: conversationId, count, names })

function task(id: string, state: string, name = `task ${id}`): AsyncTaskRecord {
  return {
    task_id: id,
    name,
    task_type: "shell",
    description: "",
    show_in_transcript: false,
    can_stop: true,
    state,
  }
}

const conn = (
  sessionId: string | null,
  asyncTasks: AsyncTaskRecord[] = [],
  backgroundOutstanding = 0
) => ({ sessionId, asyncTasks, backgroundOutstanding })

beforeEach(() => {
  useBackgroundPendingStore.setState({
    bySession: new Map(),
    byConversation: new Map(),
  })
})

describe("backgroundPendingOf", () => {
  it("is null with nothing live", () => {
    expect(backgroundPendingOf(conn("s"))).toBeNull()
    expect(
      backgroundPendingOf(
        conn("s", [task("1", "completed"), task("2", "failed")])
      )
    ).toBeNull()
  })

  it("counts live tasks and the watcher's outstanding as overlapping, not summed", () => {
    expect(
      backgroundPendingOf(
        conn(
          "s",
          [task("1", "running", "Wait for CI"), task("2", "stopped")],
          1
        )
      )
    ).toEqual({ count: 1, names: ["Wait for CI"] })
    // The watcher can see work AIR never announced (and vice versa).
    expect(backgroundPendingOf(conn("s", [], 2))).toEqual({
      count: 2,
      names: [],
    })
    expect(
      backgroundPendingOf(
        conn("s", [task("1", "paused"), task("2", "running")])
      )
    ).toEqual({ count: 2, names: ["task 1", "task 2"] })
  })
})

describe("publishBackgroundPending", () => {
  it("keys by session, skips sessionless connections, keeps the busiest of a shared session", () => {
    publishBackgroundPending([
      conn(null, [task("1", "running")]),
      conn("a", [task("1", "running")]),
      conn("a", [task("1", "running"), task("2", "running")]),
      conn("b"),
    ])
    const map = useBackgroundPendingStore.getState().bySession
    expect([...map.keys()]).toEqual(["a"])
    expect(map.get("a")?.count).toBe(2)
  })

  it("leaves the map reference alone when nothing changed", () => {
    publishBackgroundPending([conn("a", [task("1", "running")])])
    const before = useBackgroundPendingStore.getState().bySession
    publishBackgroundPending([conn("a", [task("1", "running")])])
    expect(useBackgroundPendingStore.getState().bySession).toBe(before)
    publishBackgroundPending([conn("a", [task("1", "completed")])])
    expect(useBackgroundPendingStore.getState().bySession.size).toBe(0)
  })

  it("skips a disconnected or errored connection, keeps a live one of the same session", () => {
    const disconnected: ConnectionStatus = "disconnected"
    const errored: ConnectionStatus = "error"
    const connected: ConnectionStatus = "connected"
    publishBackgroundPending([
      {
        ...conn("a", [task("1", "running"), task("2", "running")]),
        status: disconnected,
      },
      { ...conn("b", [], 3), status: errored },
      { ...conn("a", [task("1", "running")]), status: connected },
      { ...conn("c", [], 1), status: "prompting" as const },
    ])
    const map = useBackgroundPendingStore.getState().bySession
    expect([...map.keys()].sort()).toEqual(["a", "c"])
    expect(map.get("a")?.count).toBe(1)
  })

  it("drops a session's count once its only connection disconnects", () => {
    publishBackgroundPending([
      { ...conn("a", [], 2), status: "connected" as const },
    ])
    expect(useBackgroundPendingStore.getState().bySession.get("a")?.count).toBe(
      2
    )
    publishBackgroundPending([
      { ...conn("a", [], 2), status: "disconnected" as const },
    ])
    expect(useBackgroundPendingStore.getState().bySession.size).toBe(0)
  })
})

describe("reportsBackgroundPending", () => {
  it("is false only for a disconnected or errored connection", () => {
    expect(reportsBackgroundPending("disconnected")).toBe(false)
    expect(reportsBackgroundPending("error")).toBe(false)
    expect(reportsBackgroundPending("connected")).toBe(true)
    expect(reportsBackgroundPending("prompting")).toBe(true)
    expect(reportsBackgroundPending("connecting")).toBe(true)
    expect(reportsBackgroundPending(undefined)).toBe(true)
  })
})

describe("useBackgroundPending", () => {
  it("follows the session behind an external id", () => {
    const { result } = renderHook(() => useBackgroundPending("a"))
    expect(result.current).toBeNull()
    act(() => publishBackgroundPending([conn("a", [task("1", "running")])]))
    expect(result.current).toEqual({ count: 1, names: ["task 1"] })
    act(() => publishBackgroundPending([conn("a", [task("1", "completed")])]))
    expect(result.current).toBeNull()
  })

  it("is null for a conversation without an external id", () => {
    act(() => publishBackgroundPending([conn("a", [task("1", "running")])]))
    const { result } = renderHook(() => useBackgroundPending(null))
    expect(result.current).toBeNull()
  })
})

describe("server background pending (Cowork fork)", () => {
  beforeEach(() => {
    h.list.mockClear()
    h.dispose.mockClear()
    h.offReconnect.mockClear()
  })

  it("covers a conversation this client holds no connection to", () => {
    const { result } = renderHook(() => useBackgroundPending("sess-9", 9))
    expect(result.current).toBeNull()
    act(() => replaceServerBackgroundPending([entry(9, 1, ["Watch CI"])]))
    expect(result.current).toEqual({ count: 1, names: ["Watch CI"] })
    act(() => applyServerBackgroundPending(entry(9, 0)))
    expect(result.current).toBeNull()
  })

  it("lets this client's own connection win where both know the session", () => {
    act(() => {
      replaceServerBackgroundPending([entry(9, 2)])
      publishBackgroundPending([conn("sess-9", [task("1", "running")])])
    })
    const { result } = renderHook(() => useBackgroundPending("sess-9", 9))
    expect(result.current).toEqual({ count: 1, names: ["task 1"] })
  })

  it("applies a broadcast as the conversation's whole state, a no-op when unchanged", () => {
    applyServerBackgroundPending(entry(4, 1, ["a"]))
    const before = useBackgroundPendingStore.getState().byConversation
    applyServerBackgroundPending(entry(4, 1, ["a"]))
    expect(useBackgroundPendingStore.getState().byConversation).toBe(before)
    applyServerBackgroundPending(entry(4, 2, ["a", "b"]))
    expect(useBackgroundPendingStore.getState().byConversation.get(4)).toEqual({
      count: 2,
      names: ["a", "b"],
    })
    // Clearing one it never had is a no-op too.
    const after = useBackgroundPendingStore.getState().byConversation
    applyServerBackgroundPending(entry(5, 0))
    expect(useBackgroundPendingStore.getState().byConversation).toBe(after)
  })

  it("syncs: subscribes, then reads the listing, and re-reads after a reconnect", async () => {
    h.list.mockResolvedValueOnce([entry(7, 1, ["Watch CI"])])
    const { unmount } = renderHook(() => useBackgroundPendingSync())
    await waitFor(() =>
      expect(
        useBackgroundPendingStore.getState().byConversation.get(7)
      ).toEqual({ count: 1, names: ["Watch CI"] })
    )
    expect(h.channel).toBe("conversation://background")

    act(() => h.handler?.(entry(7, 0)))
    expect(useBackgroundPendingStore.getState().byConversation.size).toBe(0)

    h.list.mockResolvedValueOnce([entry(8, 2)])
    act(() => h.reconnect?.())
    await waitFor(() =>
      expect(
        useBackgroundPendingStore.getState().byConversation.get(8)?.count
      ).toBe(2)
    )

    unmount()
    expect(h.dispose).toHaveBeenCalledTimes(1)
    expect(h.offReconnect).toHaveBeenCalledTimes(1)
  })

  it("keeps the rows to what connections know when the server lacks the command", async () => {
    h.list.mockRejectedValueOnce(new Error("not_implemented"))
    renderHook(() => useBackgroundPendingSync())
    await waitFor(() => expect(h.list).toHaveBeenCalled())
    expect(useBackgroundPendingStore.getState().byConversation.size).toBe(0)
  })
})

const uncertain = (
  conversationId: number,
  reason: BackgroundUncertainReason | null = "agent_exited",
  tasks: { task_id: string; name: string }[] = []
): BackgroundPendingEntry => ({
  conversation_id: conversationId,
  count: 0,
  names: [],
  state: "uncertain",
  reason,
  tasks,
})

// Cowork fork (#386): the server's「?」— a conversation that claims to run or
// wait on background work, but no live process is moving it.
describe("server uncertain entries (Cowork fork)", () => {
  const idle = (conversationId: number): BackgroundPendingEntry => ({
    conversation_id: conversationId,
    count: 0,
    names: [],
    state: "idle",
    reason: null,
    tasks: [],
  })

  it("keeps a count-0 uncertain entry from a full listing", () => {
    replaceServerBackgroundPending([
      uncertain(3, "agent_exited", [{ task_id: "t1", name: "Watch CI" }]),
    ])
    expect(useBackgroundPendingStore.getState().byConversation.get(3)).toEqual({
      count: 0,
      names: ["Watch CI"],
      state: "uncertain",
      reason: "agent_exited",
    })
  })

  it("keeps a count-0 uncertain broadcast, and an idle one clears it", () => {
    applyServerBackgroundPending(uncertain(3, "background_process_exited"))
    expect(
      useBackgroundPendingStore.getState().byConversation.get(3)?.state
    ).toBe("uncertain")
    const before = useBackgroundPendingStore.getState().byConversation
    applyServerBackgroundPending(uncertain(3, "background_process_exited"))
    expect(useBackgroundPendingStore.getState().byConversation).toBe(before)
    applyServerBackgroundPending(idle(3))
    expect(useBackgroundPendingStore.getState().byConversation.has(3)).toBe(
      false
    )
  })

  it("drops idle entries from a listing, and reads waiting ones as before", () => {
    replaceServerBackgroundPending([
      idle(1),
      {
        ...entry(2, 1, ["a"]),
        state: "waiting",
        reason: null,
        tasks: [{ task_id: "t", name: "a" }],
      },
    ])
    const map = useBackgroundPendingStore.getState().byConversation
    expect(map.has(1)).toBe(false)
    expect(map.get(2)).toEqual({ count: 1, names: ["a"] })
  })

  it("lets the server's「?」win over this client's own waiting connection", () => {
    act(() => {
      publishBackgroundPending([conn("sess-9", [task("1", "running")])])
      replaceServerBackgroundPending([uncertain(9)])
    })
    const { result } = renderHook(() => useBackgroundPending("sess-9", 9))
    expect(result.current?.state).toBe("uncertain")
    expect(result.current?.reason).toBe("agent_exited")
  })

  it("shows no hourglass once the server clears a session whose connection here is disconnected", () => {
    act(() => {
      replaceServerBackgroundPending([uncertain(9)])
      publishBackgroundPending([
        {
          ...conn("sess-9", [task("1", "running")], 1),
          status: "disconnected" as const,
        },
      ])
    })
    const conv = { id: 9, external_id: "sess-9", status: "pending_review" }
    expect(
      backgroundMarkFor(useBackgroundPendingStore.getState(), conv).uncertain
    ).not.toBeNull()
    act(() =>
      applyServerBackgroundPending({
        conversation_id: 9,
        count: 0,
        names: [],
        state: "idle",
      })
    )
    const { result } = renderHook(() => useBackgroundPending("sess-9", 9))
    expect(result.current).toBeNull()
    expect(
      backgroundMarkFor(useBackgroundPendingStore.getState(), conv)
    ).toEqual({ waiting: null, uncertain: null })
    expect(
      backgroundMarkFor(useBackgroundPendingStore.getState(), {
        ...conv,
        status: "completed",
      })
    ).toEqual({ waiting: null, uncertain: null })
  })
})

describe("backgroundMarkOf (Cowork fork)", () => {
  const waiting = { count: 1, names: ["a"] }
  const unclear = {
    count: 0,
    names: [],
    state: "uncertain" as const,
    reason: "agent_exited" as const,
  }

  it("shows the hourglass only after the turn ended", () => {
    expect(backgroundMarkOf("pending_review", waiting)).toEqual({
      waiting,
      uncertain: null,
    })
    expect(backgroundMarkOf("in_progress", waiting)).toEqual({
      waiting: null,
      uncertain: null,
    })
  })

  it("shows「?」unless the conversation is completed or cancelled", () => {
    expect(backgroundMarkOf("pending_review", unclear).uncertain).toBe(unclear)
    expect(backgroundMarkOf("in_progress", unclear).uncertain).toBe(unclear)
    expect(backgroundMarkOf("completed", unclear)).toEqual({
      waiting: null,
      uncertain: null,
    })
    expect(backgroundMarkOf("cancelled", unclear)).toEqual({
      waiting: null,
      uncertain: null,
    })
  })

  // #817：回合没跑完就断开，服务器发「没跑完的后台任务」而不是「?」。只给取消（红叉）的
  // 行写任务名，不画沙漏、不画「?」，也不压住未读。
  it("puts a server's abandoned tasks on a cancelled row only, never as hourglass or「?」", () => {
    replaceServerBackgroundPending([
      {
        conversation_id: 5,
        count: 0,
        names: [],
        state: "abandoned",
        reason: null,
        tasks: [{ task_id: "b1", name: "Watch CI" }],
      },
    ])
    const state = useBackgroundPendingStore.getState()
    const abandoned = {
      count: 0,
      names: ["Watch CI"],
      state: "abandoned" as const,
    }
    expect(state.byConversation.get(5)).toEqual(abandoned)
    const conv = { id: 5, external_id: null, status: "cancelled" }
    expect(backgroundMarkFor(state, conv)).toEqual({
      waiting: null,
      uncertain: null,
      abandoned,
    })
    expect(isConversationActive(state, conv)).toBe(false)
    expect(countsAsRunning(state, conv)).toBe(false)
    expect(
      backgroundMarkFor(state, { ...conv, status: "pending_review" })
    ).toEqual({ waiting: null, uncertain: null })
  })

  it("reads a conversation's mark straight from the store", () => {
    replaceServerBackgroundPending([uncertain(5)])
    const state = useBackgroundPendingStore.getState()
    expect(
      backgroundMarkFor(state, {
        id: 5,
        external_id: null,
        status: "pending_review",
      }).uncertain?.reason
    ).toBe("agent_exited")
    expect(
      isConversationActive(state, {
        id: 5,
        external_id: null,
        status: "pending_review",
      })
    ).toBe(true)
    expect(
      isConversationActive(state, {
        id: 6,
        external_id: null,
        status: "pending_review",
      })
    ).toBe(false)
  })
})

// Cowork fork (#435): the running counts (bell, folder, group) leave「?」out —
// no live process moves it — while it stays first in the attention order.
describe("countsAsRunning (Cowork fork)", () => {
  it("counts a running turn and background waiting, not「?」or idle", () => {
    replaceServerBackgroundPending([
      uncertain(5),
      { conversation_id: 7, count: 1, names: ["Watch CI"] },
    ])
    const state = useBackgroundPendingStore.getState()
    const at = (id: number, status: string) => ({
      id,
      external_id: null,
      status,
    })
    expect(countsAsRunning(state, at(6, "in_progress"))).toBe(true)
    expect(countsAsRunning(state, at(7, "pending_review"))).toBe(true)
    expect(countsAsRunning(state, at(5, "pending_review"))).toBe(false)
    expect(countsAsRunning(state, at(5, "in_progress"))).toBe(true)
    expect(countsAsRunning(state, at(6, "pending_review"))).toBe(false)
    // 「?」still leads the attention order.
    expect(isConversationActive(state, at(5, "pending_review"))).toBe(true)
  })
})

// #1043：回合中途被杀的会话（cancelled），本窗口的连接还留着被杀前的后台读数，
// 服务器说的是 abandoned。红叉为准：不画沙漏、不算进行中，悬停写没跑完的任务。
describe("cancelled rows with a stale live reading (#1043)", () => {
  const conv = { id: 9, external_id: "sess-9", status: "cancelled" }

  it("never shows the hourglass on a cancelled row; its tasks go to the red cross", () => {
    const stale = { count: 1, names: ["Run sleep 600 in background"] }
    expect(backgroundMarkOf("cancelled", stale)).toEqual({
      waiting: null,
      uncertain: null,
      abandoned: stale,
    })
    expect(backgroundMarkOf("cancelled", { count: 1, names: [] })).toEqual({
      waiting: null,
      uncertain: null,
    })
  })

  // 进程被杀时这一轮先以出错收尾、再断开，服务器记成「?」而不是 abandoned。红叉的行
  // 照样把带名字的任务交给悬停写「后台任务没有跑完：…」；完成的行和没名字的照旧不画。
  it("hands a server「?」with task names to the red cross on a cancelled row", () => {
    const unclear = {
      count: 0,
      names: ["Run sleep 600 in background"],
      state: "uncertain" as const,
      reason: "agent_exited" as const,
    }
    expect(backgroundMarkOf("cancelled", unclear)).toEqual({
      waiting: null,
      uncertain: null,
      abandoned: unclear,
    })
    expect(backgroundMarkOf("completed", unclear)).toEqual({
      waiting: null,
      uncertain: null,
    })
    expect(backgroundMarkOf("cancelled", { ...unclear, names: [] })).toEqual({
      waiting: null,
      uncertain: null,
    })
  })

  it("lets the server's abandoned entry win over this window's connection", () => {
    publishBackgroundPending([
      {
        sessionId: "sess-9",
        asyncTasks: [],
        backgroundOutstanding: 1,
        status: "connected",
      },
    ])
    replaceServerBackgroundPending([
      {
        conversation_id: 9,
        count: 0,
        names: [],
        state: "abandoned",
        reason: null,
        tasks: [{ task_id: "b1", name: "Run sleep 600 in background" }],
      },
    ])
    const state = useBackgroundPendingStore.getState()
    const abandoned = {
      count: 0,
      names: ["Run sleep 600 in background"],
      state: "abandoned" as const,
    }
    expect(backgroundMarkFor(state, conv)).toEqual({
      waiting: null,
      uncertain: null,
      abandoned,
    })
    expect(countsAsRunning(state, conv)).toBe(false)
    expect(isConversationActive(state, conv)).toBe(false)
  })
})

/** A one-shot schedule set for `at`, as `session_schedules` records it. */
function oneShot(id: string, at: string): AsyncTaskRecord {
  return {
    ...task(id, "scheduled", "wake up"),
    task_type: "schedule",
    summary: at,
    phase: null,
  }
}

describe("backgroundPendingOf one-shot schedules (upstream #1185)", () => {
  const at = "2026-11-26T10:00:00Z"
  const fire = Date.parse(at)

  it("counts a one-shot until its fire time plus the grace, like the backend", () => {
    const c = conn("s", [oneShot("w", at)])
    expect(backgroundPendingOf(c, fire + 4 * 60_000)?.count).toBe(1)
    expect(backgroundPendingOf(c, fire + 5 * 60_000)).toBeNull()
  })

  it("drops only the expired one-shot from the rows", () => {
    const c = conn("s", [oneShot("w", at), task("1", "running")])
    expect(backgroundPendingOf(c, fire + 10 * 60_000)).toEqual({
      count: 1,
      names: ["task 1"],
    })
  })

  it.each([
    "2026-11-26T10:00:00",
    "2026-11-26",
    "Nov 26 2026 10:00 UTC",
    // RFC 3339 in shape, not on the calendar: `Date.parse` would roll these
    // over, chrono refuses them.
    "2026-02-30T10:00:00Z",
    "2026-11-31T10:00:00Z",
    "2026-11-26T24:00:00Z",
    "2026-11-26T10:60:00Z",
    "2026-11-26T10:00:00+24:00",
  ])(
    "keeps a one-shot whose time is not RFC 3339 (%s), like the backend",
    (summary) => {
      const c = conn("s", [oneShot("w", summary)])
      expect(backgroundPendingOf(c, fire + 24 * 3600_000)?.count).toBe(1)
    }
  )

  it("reads the RFC 3339 forms chrono accepts", () => {
    for (const summary of [
      "2026-11-26 18:00:00+08:00",
      "2026-11-26t10:00:00z",
      "2026-11-26T05:00:00.000-05:00",
    ]) {
      const c = conn("s", [oneShot("w", summary)])
      expect(backgroundPendingOf(c, fire + 4 * 60_000)?.count).toBe(1)
      expect(backgroundPendingOf(c, fire + 5 * 60_000)).toBeNull()
    }
  })

  it("reads a February 29th only in a leap year", () => {
    const leap = conn("s", [oneShot("w", "2028-02-29T10:00:00Z")])
    expect(
      backgroundPendingOf(leap, Date.parse("2028-02-29T10:05:00Z"))
    ).toBeNull()
    const plain = conn("s", [oneShot("w", "2027-02-29T10:00:00Z")])
    expect(
      backgroundPendingOf(plain, Date.parse("2027-03-02T10:05:00Z"))?.count
    ).toBe(1)
  })

  it("keeps a recurring schedule past its next fire time", () => {
    const c = conn("s", [{ ...oneShot("w", at), phase: "*/5 * * * *" }])
    expect(backgroundPendingOf(c, fire + 60 * 60_000)?.count).toBe(1)
  })
})

describe("publishBackgroundPending and one-shot schedules (upstream #1185)", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("re-publishes when a one-shot schedule expires, with no dispatch", () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse("2026-11-26T10:00:00Z"))
    publishBackgroundPending([
      conn("a", [oneShot("w", "2026-11-26T10:01:00Z")]),
    ])
    expect(useBackgroundPendingStore.getState().bySession.size).toBe(1)
    vi.advanceTimersByTime(5 * 60_000)
    expect(useBackgroundPendingStore.getState().bySession.size).toBe(1)
    vi.advanceTimersByTime(60_000)
    expect(useBackgroundPendingStore.getState().bySession.size).toBe(0)
  })
})

describe("schedule watch (upstream #1176)", () => {
  const now = Date.parse("2026-11-26T08:00:00Z")
  const cron: AsyncTaskRecord = {
    ...task("claude-cron:a1", "scheduled", "patrol"),
    task_type: "schedule",
    phase: "0 */2 * * *",
  }
  const scheduled = (id: string, next?: string) => ({
    task_id: id,
    name: id,
    scheduled: true,
    next_fire_at: next ?? null,
  })

  it("marks a connection that waits on nothing but its own timers", () => {
    expect(
      backgroundPendingOf(
        conn("s", [cron, oneShot("w", "2026-11-26T09:30:00Z")]),
        now
      )
    ).toEqual({
      count: 2,
      names: ["patrol", "wake up"],
      schedule: { nextFireAt: Date.parse("2026-11-26T09:30:00Z") },
    })
    // A rule alone states no time; the server works that out.
    expect(backgroundPendingOf(conn("s", [cron]), now)?.schedule).toEqual({
      nextFireAt: null,
    })
  })

  it("is no watch beside other background work", () => {
    const mixed = backgroundPendingOf(
      conn("s", [cron, task("1", "running")]),
      now
    )
    expect(mixed).toEqual({ count: 2, names: ["patrol", "task 1"] })
    // The watcher's work (a background sub-agent AIR does not list) adds to
    // the timers rather than hiding behind them.
    expect(backgroundPendingOf(conn("s", [cron], 1), now)).toEqual({
      count: 2,
      names: ["patrol"],
    })
  })

  it("reads the server's timers and their next fire", () => {
    applyServerBackgroundPending({
      ...entry(3, 2, ["a", "b"]),
      state: "waiting",
      tasks: [
        scheduled("a", "2026-11-26T10:00:00+00:00"),
        scheduled("b", "2026-11-26T09:00:00+00:00"),
      ],
    })
    expect(
      useBackgroundPendingStore.getState().byConversation.get(3)?.schedule
    ).toEqual({ nextFireAt: Date.parse("2026-11-26T09:00:00Z") })
    // One task that is not a timer: no watch. An older server sends no flag.
    applyServerBackgroundPending({
      ...entry(4, 2, ["a", "b"]),
      tasks: [scheduled("a"), { task_id: "b", name: "b" }],
    })
    expect(
      useBackgroundPendingStore.getState().byConversation.get(4)?.schedule
    ).toBeUndefined()
  })

  it("keys the watch: none while running, the time from either source", () => {
    act(() => {
      applyServerBackgroundPending({
        ...entry(9, 1, ["patrol"]),
        tasks: [scheduled("claude-cron:a1", "2026-11-26T10:00:00+00:00")],
      })
      publishBackgroundPending([conn("sess-9", [cron])])
    })
    const state = useBackgroundPendingStore.getState()
    // This window's row states no time: the server's answers.
    expect(scheduleWatchKey(state, "sess-9", 9, false, now)).toBe(
      Date.parse("2026-11-26T10:00:00Z")
    )
    expect(scheduleWatchKey(state, "sess-9", 9, true, now)).toBe(-1)
    // A time already past says nothing.
    expect(
      scheduleWatchKey(
        state,
        "sess-9",
        9,
        false,
        Date.parse("2026-11-26T11:00:00Z")
      )
    ).toBe(0)
    expect(scheduleWatchKey(state, "sess-x", 99, false, now)).toBe(-1)
  })

  // #2355：只剩定时任务的守候（日历图标「定时守候中」）不算进行中；
  // 排序和未读照旧（还排在前面、不冒未读）。
  it("leaves a watch out of the running counts, still first and holding unread", () => {
    act(() => {
      applyServerBackgroundPending({
        ...entry(9, 1, ["patrol"]),
        tasks: [scheduled("claude-cron:a1", "2026-11-26T10:00:00+00:00")],
      })
      applyServerBackgroundPending({
        ...entry(10, 2, ["patrol", "Watch CI"]),
        tasks: [
          scheduled("claude-cron:b1"),
          { task_id: "c", name: "Watch CI" },
        ],
      })
      publishBackgroundPending([conn("sess-11", [cron])])
    })
    const state = useBackgroundPendingStore.getState()
    const watch = { id: 9, external_id: null, status: "completed" }
    expect(countsAsRunning(state, watch)).toBe(false)
    expect(isConversationActive(state, watch)).toBe(true)
    expect(holdsBackUnread(state, watch)).toBe(true)
    // 这一轮在跑：照旧算。
    expect(countsAsRunning(state, { ...watch, status: "in_progress" })).toBe(
      true
    )
    // 定时任务旁边还有别的后台任务：沙漏，照旧算。
    expect(
      countsAsRunning(state, { id: 10, external_id: null, status: "completed" })
    ).toBe(true)
    // 本窗口的连接只剩定时任务：一样不算。
    expect(
      countsAsRunning(state, {
        id: 11,
        external_id: "sess-11",
        status: "completed",
      })
    ).toBe(false)
  })
})

// #1747：定时任务到点、智能体正在跑它自己开的那一轮时，连接上同时有定时任务行和
// 一条「Claude is working」（turn 行）。仍按定时守候算（日历图标、「定时任务执行中」），
// 不退回「等待后台任务」，也不算进「进行中」。
describe("schedule firing (#1747)", () => {
  const now = Date.parse("2026-11-26T08:00:00Z")
  const cron: AsyncTaskRecord = {
    ...task("claude-cron:a1", "scheduled", "回复当前时间"),
    task_type: "schedule",
    phase: "*/5 * * * *",
  }
  const turn: AsyncTaskRecord = {
    ...task("autonomous-turn-1", "running", "Claude is working"),
    task_type: "turn",
    description: "A scheduled task fired.",
  }

  it("keeps a connection with a firing timer on schedule", () => {
    const pending = backgroundPendingOf(conn("s", [cron, turn]), now)
    expect(pending?.schedule).toEqual({ nextFireAt: null, firing: true })
    expect(pending?.names).toEqual(["回复当前时间"])
  })

  it("is still plain waiting beside a background shell", () => {
    const pending = backgroundPendingOf(
      conn("s", [cron, turn, task("1", "running")]),
      now
    )
    expect(pending?.schedule).toBeUndefined()
    // 智能体这一轮放到后台的命令（watcher 才看得到的）也一样。
    expect(
      backgroundPendingOf(conn("s", [cron, turn], 1), now)?.schedule
    ).toBeUndefined()
  })

  it("does not take a turn row alone for a watch", () => {
    expect(
      backgroundPendingOf(conn("s", [turn]), now)?.schedule
    ).toBeUndefined()
  })

  it("reads the server's firing timer, out of the running counts", () => {
    act(() => {
      applyServerBackgroundPending({
        ...entry(21, 2, ["回复当前时间", "Claude is working"]),
        state: "waiting",
        tasks: [
          {
            task_id: "autonomous-turn-1",
            name: "Claude is working",
            autonomous_turn: true,
          },
          {
            task_id: "claude-cron:a1",
            name: "回复当前时间",
            scheduled: true,
            next_fire_at: "2026-11-26T08:05:00+00:00",
          },
        ],
      })
      applyServerBackgroundPending({
        ...entry(22, 1, ["Claude is working"]),
        state: "waiting",
        tasks: [
          {
            task_id: "autonomous-turn-2",
            name: "Claude is working",
            autonomous_turn: true,
          },
        ],
      })
    })
    const state = useBackgroundPendingStore.getState()
    const firing = state.byConversation.get(21)
    expect(firing?.schedule).toEqual({
      nextFireAt: Date.parse("2026-11-26T08:05:00Z"),
      firing: true,
    })
    expect(firing?.names).toEqual(["回复当前时间"])
    const row = { id: 21, external_id: null, status: "completed" }
    expect(countsAsRunning(state, row)).toBe(false)
    expect(scheduleWatchKey(state, null, 21, false, now)).toBe(
      Date.parse("2026-11-26T08:05:00Z")
    )
    expect(scheduleWatchFiring(state, null, 21, false)).toBe(true)
    // 只有 turn 行、没有定时任务：照旧是普通的等待。
    expect(state.byConversation.get(22)?.schedule).toBeUndefined()
  })

  // transcript watcher 读到定时任务开的那一轮，会把会话行改成 `in_progress`
  // （默认的待查看会话都会这样）。这时也仍是定时守候，不算进行中。
  it("keeps a firing timer on schedule while the row says in progress", () => {
    const pending = backgroundPendingOf(conn("s", [cron, turn]), now)
    expect(backgroundMarkOf("in_progress", pending).waiting).toBe(pending)
    // 普通的后台任务照旧：这一轮在跑时转圈，不画沙漏。
    const busy = backgroundPendingOf(conn("s", [cron, turn], 1), now)
    expect(backgroundMarkOf("in_progress", busy).waiting).toBeNull()

    act(() => {
      applyServerBackgroundPending({
        ...entry(23, 2, ["回复当前时间"]),
        state: "waiting",
        tasks: [
          {
            task_id: "autonomous-turn-3",
            name: "Claude is working",
            autonomous_turn: true,
          },
          { task_id: "claude-cron:a3", name: "回复当前时间", scheduled: true },
        ],
      })
    })
    const state = useBackgroundPendingStore.getState()
    const row = { id: 23, external_id: null, status: "in_progress" }
    expect(countsAsRunning(state, row)).toBe(false)
    // 没有定时任务的一轮照旧算进行中。
    expect(
      countsAsRunning(state, {
        id: 24,
        external_id: null,
        status: "in_progress",
      })
    ).toBe(true)
  })
})
