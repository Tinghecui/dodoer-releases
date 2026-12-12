import { act, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import type { ReactElement } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  openFilePreview: vi.fn(),
}))

vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceActions: () => ({ openFilePreview: mocks.openFilePreview }),
}))

import enMessages from "@/i18n/messages/en.json"
import {
  StaticConnectionStoreProvider,
  type ConnectionState,
  type ConnectionStoreApi,
} from "@/contexts/acp-connections-context"
import type { AsyncTaskRecord } from "@/lib/types"
import { LiveRunsChip, type LiveRunsList } from "./live-runs-chip"

const m = enMessages.Folder.chat

function task(overrides: Partial<AsyncTaskRecord> = {}): AsyncTaskRecord {
  return {
    task_id: "t1",
    name: "pnpm test",
    task_type: "shell",
    description: "pnpm test --watch",
    show_in_transcript: false,
    can_stop: true,
    state: "running",
    ...overrides,
  }
}

function runs(overrides: Partial<LiveRunsList> = {}): LiveRunsList {
  const base: Omit<LiveRunsList, "count"> = {
    tasks: [task()],
    subagents: [
      {
        key: "bg:a1",
        part: null,
        background: true,
        description: "Survey the runners",
        startedAt: null,
      },
    ],
    delegations: [{ childConnectionId: "child-1", binding: null }],
    ...overrides,
  }
  return {
    ...base,
    count: base.tasks.length + base.subagents.length + base.delegations.length,
  }
}

function store(
  connections: Record<string, Partial<ConnectionState>> = {}
): ConnectionStoreApi {
  return {
    getConnection: (key) => connections[key] as ConnectionState | undefined,
    getConnectPending: () => undefined,
    getConnectError: () => undefined,
    getActiveKey: () => null,
    subscribeKey: () => () => {},
    subscribeActiveKey: () => () => {},
  }
}

function renderChip(ui: ReactElement, connectionStore = store()) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <StaticConnectionStoreProvider store={connectionStore}>
        {ui}
      </StaticConnectionStoreProvider>
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  mocks.openFilePreview.mockReset()
})

describe("LiveRunsChip", () => {
  it("says how many are running, every row counted", () => {
    renderChip(<LiveRunsChip runs={runs()} interactive />)
    expect(screen.getByRole("button", { name: "3 running" })).toBeVisible()
  })

  it("opens the list, a group per kind headed by what it holds", async () => {
    renderChip(
      <LiveRunsChip
        runs={runs()}
        interactive
        agentName="Claude"
        onStopAsyncTask={vi.fn()}
      />
    )
    await userEvent.click(screen.getByRole("button", { name: "3 running" }))
    const list = await screen.findByRole("dialog")
    const headings = within(list)
      .getAllByRole("heading")
      .map((h) => h.textContent)
    expect(headings).toEqual([
      `${m.asyncTasks.title}1`,
      `${m.subAgentOverlay.title}1`,
      `${m.liveRuns.groupDelegations}1`,
    ])
    expect(within(list).getByText("pnpm test")).toBeVisible()
    // A background sub-agent whose card isn't loaded: the producer's words.
    expect(within(list).getByText("Survey the runners")).toBeVisible()
    expect(within(list).getByText(m.liveRuns.background)).toBeVisible()
    // A delegation with no card: listed bare, and never with a stop.
    expect(within(list).getByText(m.liveRuns.delegatedFallback)).toBeVisible()
    expect(
      within(list).getAllByRole("button", { name: m.asyncTasks.stop })
    ).toHaveLength(1)
  })

  it("leaves out the groups with nothing in them", async () => {
    renderChip(
      <LiveRunsChip
        runs={runs({ subagents: [], delegations: [] })}
        interactive
      />
    )
    await userEvent.click(screen.getByRole("button", { name: "1 running" }))
    const list = await screen.findByRole("dialog")
    expect(within(list).getAllByRole("heading")).toHaveLength(1)
  })

  it("stops a task, and keeps the stop on its way through closing the list", async () => {
    let resolveStop: (stopped: boolean) => void = () => {}
    const onStop = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveStop = resolve
        })
    )
    renderChip(
      <LiveRunsChip runs={runs()} interactive onStopAsyncTask={onStop} />
    )
    const chip = screen.getByRole("button", { name: "3 running" })
    await userEvent.click(chip)
    await userEvent.click(
      await screen.findByRole("button", { name: m.asyncTasks.stop })
    )
    expect(onStop).toHaveBeenCalledWith("t1")

    // Closed and opened again before the adapter answered: no second stop.
    await userEvent.keyboard("{Escape}")
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    await userEvent.click(chip)
    expect(
      await screen.findByRole("button", { name: m.asyncTasks.stop })
    ).toBeDisabled()

    // The adapter declined: the button comes back, to try again.
    await act(async () => {
      resolveStop(false)
    })
    expect(
      screen.getByRole("button", { name: m.asyncTasks.stop })
    ).toBeEnabled()
  })

  it("offers no stop without a live connection to send it on", async () => {
    renderChip(<LiveRunsChip runs={runs()} interactive />)
    await userEvent.click(screen.getByRole("button", { name: "3 running" }))
    await screen.findByRole("dialog")
    expect(
      screen.queryByRole("button", { name: m.asyncTasks.stop })
    ).not.toBeInTheDocument()
  })

  it("marks the chip while a delegated sub-agent waits on the user", () => {
    renderChip(
      <LiveRunsChip runs={runs()} interactive />,
      store({
        "child-1": {
          pendingPermission: {
            request_id: "r1",
          } as ConnectionState["pendingPermission"],
          pendingAskQuestion: null,
          pendingPlanApproval: null,
        },
      })
    )
    expect(
      screen.getByRole("button", {
        name: `3 running · ${m.liveRuns.awaiting}`,
      })
    ).toBeVisible()
  })

  it("closes the list and stops answering while the row slides away", async () => {
    const { rerender } = renderChip(<LiveRunsChip runs={runs()} interactive />)
    await userEvent.click(screen.getByRole("button", { name: "3 running" }))
    expect(await screen.findByRole("dialog")).toBeVisible()
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <StaticConnectionStoreProvider store={store()}>
          <LiveRunsChip runs={runs()} interactive={false} />
        </StaticConnectionStoreProvider>
      </NextIntlClientProvider>
    )
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "3 running" })).toBeDisabled()
  })
})

describe("LiveRunsChip with only the session's own timers (#1176)", () => {
  const timer = task({
    task_id: "claude-cron:a1b2c3d4",
    name: "patrol",
    task_type: "schedule",
    state: "scheduled",
    phase: "0 */2 * * *",
  })
  const timersOnly = runs({ tasks: [timer], subagents: [], delegations: [] })

  it("says it is on schedule and when it fires next", () => {
    const next = new Date()
    next.setHours(23, 45, 0, 0)
    renderChip(
      <LiveRunsChip
        runs={timersOnly}
        interactive
        scheduleWatch={{ nextFireAt: next }}
      />
    )
    expect(
      screen.getByRole("button", { name: "On schedule · next 23:45" })
    ).toBeVisible()
  })

  it("still says it is on schedule without a time", () => {
    renderChip(
      <LiveRunsChip
        runs={timersOnly}
        interactive
        scheduleWatch={{ nextFireAt: null }}
      />
    )
    expect(screen.getByRole("button", { name: "On schedule" })).toBeVisible()
  })

  it("counts as usual while the backend sees no watch", () => {
    // A turn still going, or a one-shot past its time the row still shows.
    renderChip(<LiveRunsChip runs={timersOnly} interactive />)
    expect(screen.getByRole("button", { name: "1 running" })).toBeVisible()
  })

  it("counts as usual once anything else runs too", () => {
    renderChip(
      <LiveRunsChip
        runs={runs({ tasks: [timer, task()], subagents: [], delegations: [] })}
        interactive
        scheduleWatch={{ nextFireAt: null }}
      />
    )
    expect(screen.getByRole("button", { name: "2 running" })).toBeVisible()
  })

  it("offers a stop holding on the timer's row that explains what it does", async () => {
    const onStop = vi.fn(async () => true)
    renderChip(
      <LiveRunsChip
        runs={timersOnly}
        interactive
        onStopAsyncTask={onStop}
        scheduleWatch={{ nextFireAt: null }}
      />
    )
    await userEvent.click(screen.getByRole("button", { name: "On schedule" }))
    const list = await screen.findByRole("dialog")
    const stop = within(list).getByRole("button", {
      name: m.asyncTasks.stopSchedule,
    })
    expect(stop).toHaveAttribute("title", m.asyncTasks.stopScheduleHint)
    await userEvent.click(stop)
    expect(onStop).toHaveBeenCalledWith("claude-cron:a1b2c3d4")
  })
})

// #1747：定时任务到点、智能体正在跑那一轮（多一条「Claude is working」）：任务条仍按
// 定时守候写「定时任务执行中 · 下次 HH:MM」，展开后定时任务那行的「停止守候」还在。
describe("LiveRunsChip while a timer fires (#1747)", () => {
  const timer = task({
    task_id: "claude-cron:a1b2c3d4",
    name: "patrol",
    task_type: "schedule",
    state: "scheduled",
    phase: "*/5 * * * *",
  })
  const turn = task({
    task_id: "autonomous-turn-1",
    name: "Claude is working",
    task_type: "turn",
    state: "running",
    description: "A scheduled task fired.",
  })
  const firing = runs({ tasks: [timer, turn], subagents: [], delegations: [] })

  it("says the timer is firing and keeps the stop holding", async () => {
    const next = new Date()
    next.setHours(23, 45, 0, 0)
    const onStop = vi.fn(async () => true)
    renderChip(
      <LiveRunsChip
        runs={firing}
        interactive
        onStopAsyncTask={onStop}
        scheduleWatch={{ nextFireAt: next, firing: true }}
      />
    )
    const chip = screen.getByRole("button", {
      name: "Scheduled task running · next 23:45",
    })
    await userEvent.click(chip)
    const list = await screen.findByRole("dialog")
    expect(
      within(list).getByRole("button", { name: m.asyncTasks.stopSchedule })
    ).toBeVisible()
  })

  it("counts as usual while the store sees no firing watch", () => {
    renderChip(
      <LiveRunsChip
        runs={firing}
        interactive
        scheduleWatch={{ nextFireAt: null }}
      />
    )
    expect(screen.getByRole("button", { name: "2 running" })).toBeVisible()
  })
})
