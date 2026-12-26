// 交接算进收件箱未读：控制面在 `summary` 里给最近一次交接给我的时间
// （`handoffsLatestAt`），比「上次看过」新就算一条。从命令层往上都是真的：轮询一次
// → 状态库 → 侧栏的数字 → 打开收件箱看过就清。

import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const transport = vi.hoisted(() => ({ call: vi.fn(), desktop: false }))
vi.mock("@/lib/transport", () => ({
  getTransport: () => transport,
  isDesktop: () => transport.desktop,
}))
vi.mock("@/lib/telemetry", () => ({ reportError: vi.fn() }))

import {
  HANDOFFS_SEEN_PREFIX,
  resetHandoffsSeenForTests,
} from "@/lib/cowork/handoffs-seen"
import {
  probeCoworkTeam,
  refreshCoworkTeamSummary,
  resetCoworkTeamForTests,
} from "@/lib/cowork/team"
import enMessages from "@/i18n/messages/en.json"
import { TeamInbox, useTeamInboxChromeUnread } from "./team-inbox"

type Args = { op: string }

const OLD = "2026-12-10T08:00:00.000Z"
const NEW = "2026-12-20T08:00:00.000Z"
const NEWER = "2026-12-21T08:00:00.000Z"

let summary: Record<string, unknown>
let status: Record<string, unknown>
let handoffs: () => unknown

const handed = (at: string, project = "report-tool") => ({
  project,
  ownerLabel: "鲍勃",
  at,
  sharedByLabel: null,
  sharedAt: null,
  handoffs: [{ from: "bob", fromLabel: "鲍勃", at, doc: "handoff.md" }],
})

/** 控制面那边：最近一次交接是 `at`，列表里也有它。 */
function handedAt(at: string) {
  summary = { ...summary, handoffsLatestAt: at }
  handoffs = () => [handed(at)]
}

function Chrome() {
  return <output data-testid="chrome">{useTeamInboxChromeUnread()}</output>
}

/** 一个窗口：探测、拉一次 summary，画出侧栏那一行。 */
async function openWindow() {
  await probeCoworkTeam()
  await refreshCoworkTeamSummary()
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <TeamInbox />
      <Chrome />
    </NextIntlClientProvider>
  )
}

const poll = () => act(async () => void (await refreshCoworkTeamSummary()))
const count = () =>
  document.querySelector("[data-team-inbox-count]")?.textContent ?? "0"
const inboxButton = () =>
  document.querySelector<HTMLElement>("[data-team-inbox-button]")!
const toggleInbox = () => userEvent.click(inboxButton())
const row = (project = "report-tool") =>
  document.querySelector(`[data-inbox-handoff="${project}"]`)
const asked = (op: string) =>
  transport.call.mock.calls.filter((c) => (c[1] as Args).op === op).length
const records = () =>
  Object.keys(localStorage).filter((k) => k.startsWith(HANDOFFS_SEEN_PREFIX))

beforeEach(() => {
  resetCoworkTeamForTests()
  resetHandoffsSeenForTests()
  localStorage.clear()
  status = {
    applicable: true,
    enabled: true,
    me: { name: "alice", label: "爱丽丝" },
    leaderOf: [],
    portalUrl: "https://portal.example.test",
    admin: false,
    capabilities: ["project_invites", "inbox_items"],
  }
  summary = { sharedNew: 0, sharingEnabled: true, handoffsLatestAt: null }
  handoffs = () => []
  transport.desktop = false
  transport.call.mockReset()
  transport.call.mockImplementation(async (_cmd: string, args: Args) => {
    if (args.op === "status") return status
    if (args.op === "summary") return summary
    if (args.op === "handoffs") return handoffs()
    if (args.op === "shared") return []
    if (args.op === "inbox_items") return { todo: [], related: [] }
    if (args.op === "inbox_seen") return { skipped: 0 }
    throw new Error(`没想到会调 ${args.op}`)
  })
})

afterEach(() => {
  resetCoworkTeamForTests()
  vi.restoreAllMocks()
})

describe("交接算进收件箱未读", () => {
  it("第一次用不提示旧的；之后来了新的加 1，侧栏和左上角同一个数；打开看过就清，再轮询也不回来", async () => {
    handedAt(OLD)
    await openWindow()
    expect(count()).toBe("0")

    handedAt(NEW)
    await poll()
    expect(count()).toBe("1")
    expect(screen.getByTestId("chrome")).toHaveTextContent("1")

    await toggleInbox()
    await waitFor(() => expect(row()).not.toBeNull())
    await waitFor(() => expect(count()).toBe("0"))
    expect(screen.getByTestId("chrome")).toHaveTextContent("0")
    await poll()
    expect(count()).toBe("0")
  })

  it("从来没有交接、也没打开过收件箱的人：第一次有人交接给他就提示", async () => {
    await openWindow()
    expect(count()).toBe("0")
    handedAt(NEW)
    await poll()
    expect(count()).toBe("1")
  })

  it("刷新页面以后还记得：没看的还提示，看过的不再提示", async () => {
    handedAt(OLD)
    const first = await openWindow()
    handedAt(NEW)
    first.unmount()
    resetCoworkTeamForTests()
    resetHandoffsSeenForTests()
    const second = await openWindow()
    expect(count()).toBe("1")
    await toggleInbox()
    await waitFor(() => expect(count()).toBe("0"))
    second.unmount()
    resetCoworkTeamForTests()
    resetHandoffsSeenForTests()
    await openWindow()
    expect(count()).toBe("0")
  })

  it("别的窗口看过了：这边下一次轮询跟着清", async () => {
    handedAt(OLD)
    await openWindow()
    handedAt(NEW)
    await poll()
    expect(count()).toBe("1")
    expect(records()).toHaveLength(1)
    localStorage.setItem(records()[0], NEW)
    await poll()
    expect(count()).toBe("0")
  })

  it("记录按服务器和账户分开：别人的「看过」不算我的", async () => {
    handedAt(OLD)
    const first = await openWindow()
    first.unmount()
    resetCoworkTeamForTests()
    status = { ...status, me: { name: "bob", label: "鲍勃" } }
    handedAt(NEW)
    const second = await openWindow()
    expect(count()).toBe("0")
    second.unmount()
    resetCoworkTeamForTests()
    status = { ...status, me: { name: "alice", label: "爱丽丝" } }
    const third = await openWindow()
    expect(count()).toBe("1")
    expect(records()).toHaveLength(2)
    third.unmount()
    resetCoworkTeamForTests()
    status = { ...status, portalUrl: "https://other.example.test" }
    await openWindow()
    expect(count()).toBe("0")
    expect(records()).toHaveLength(3)
  })

  it("打开以后第一份 summary 才到：列表不重拉第二次", async () => {
    await probeCoworkTeam()
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <TeamInbox />
      </NextIntlClientProvider>
    )
    await toggleInbox()
    await waitFor(() => expect(asked("handoffs")).toBe(1))
    handedAt(NEW)
    await poll()
    await act(async () => {})
    expect(asked("handoffs")).toBe(1)
  })

  it("控制面这次不知道（没带这个字段）：不当成「从来没有」，后面带回来的旧交接不提示", async () => {
    summary = { sharedNew: 0, sharingEnabled: true }
    await openWindow()
    expect(records()).toHaveLength(0)
    handedAt(OLD)
    await poll()
    expect(count()).toBe("0")
  })

  it("本地存储用不了：这次打开期间照样提示、照样清", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked")
    })
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked")
    })
    handedAt(OLD)
    await openWindow()
    expect(count()).toBe("0")
    handedAt(NEW)
    await poll()
    expect(count()).toBe("1")
    await toggleInbox()
    await waitFor(() => expect(count()).toBe("0"))
    await poll()
    expect(count()).toBe("0")
  })

  it("分享总开关关着（只收邀请）也算", async () => {
    status = { ...status, enabled: false }
    summary = { ...summary, sharingEnabled: false }
    await openWindow()
    handedAt(NEW)
    await poll()
    expect(count()).toBe("1")
    await toggleInbox()
    await waitFor(() => expect(count()).toBe("0"))
  })
})

describe("看过才清", () => {
  beforeEach(async () => {
    handedAt(OLD)
    await openWindow()
    handedAt(NEW)
    await poll()
  })

  it("列表没拉到：没看到，数字留着；重试拉到了再清", async () => {
    handoffs = () => {
      throw { code: "busy", message: "服务器忙" }
    }
    await toggleInbox()
    await screen.findByText(/服务器忙/)
    expect(count()).toBe("1")
    handoffs = () => [handed(NEW)]
    await userEvent.click(screen.getByRole("button", { name: "Retry" }))
    await waitFor(() => expect(count()).toBe("0"))
  })

  it("停在「待我处理」那一栏：交接在另一栏，没看到不清；切过去就清", async () => {
    summary = { ...summary, inboxItems: { todo: 1, unread: 0 } }
    await poll()
    await toggleInbox()
    await waitFor(() => expect(asked("handoffs")).toBe(1))
    await act(async () => {})
    expect(count()).toBe("1")
    await userEvent.click(
      document.querySelector<HTMLElement>('[data-inbox-column="related"]')!
    )
    await waitFor(() => expect(count()).toBe("0"))
  })

  it("筛着「留言」：交接不显示，新来的不算看过；换到「项目」看到了才清", async () => {
    await toggleInbox()
    await waitFor(() => expect(count()).toBe("0"))
    await userEvent.click(screen.getByRole("button", { name: "Comments" }))
    summary = { ...summary, handoffsLatestAt: NEWER }
    handoffs = () => [handed(NEWER, "billing-api"), handed(NEW)]
    await poll()
    await waitFor(() => expect(asked("handoffs")).toBe(2))
    await act(async () => {})
    expect(row("billing-api")).toBeNull()
    expect(count()).toBe("1")
    await userEvent.click(screen.getByRole("button", { name: "Projects" }))
    await waitFor(() => expect(row("billing-api")).not.toBeNull())
    await waitFor(() => expect(count()).toBe("0"))
  })

  it("开着的时候又来一次：列表重拉一次，看到了就清", async () => {
    await toggleInbox()
    await waitFor(() => expect(count()).toBe("0"))
    expect(asked("handoffs")).toBe(1)
    summary = { ...summary, handoffsLatestAt: NEWER }
    handoffs = () => [handed(NEWER, "billing-api"), handed(NEW)]
    await poll()
    await waitFor(() => expect(row("billing-api")).not.toBeNull())
    await waitFor(() => expect(count()).toBe("0"))
    expect(asked("handoffs")).toBe(2)
  })

  it("开着的时候控制面有一次不知道，再知道时已经来了新的：列表照样重拉", async () => {
    await toggleInbox()
    await waitFor(() => expect(count()).toBe("0"))
    summary = { sharedNew: 0, sharingEnabled: true }
    await poll()
    handedAt(NEWER)
    await poll()
    await waitFor(() => expect(asked("handoffs")).toBe(2))
    await waitFor(() => expect(count()).toBe("0"))
  })

  it("别的窗口看过更新的：这边再打开一次旧列表，不把记录往回退", async () => {
    await toggleInbox()
    await waitFor(() => expect(count()).toBe("0"))
    await toggleInbox()
    localStorage.setItem(records()[0], NEWER)
    await toggleInbox()
    await waitFor(() => expect(asked("handoffs")).toBe(2))
    await act(async () => {})
    expect(localStorage.getItem(records()[0])).toBe(NEWER)
  })

  it("桌面版：窗口开在后面时列出来不算看过，切回来才算", async () => {
    transport.desktop = true
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true)
    await toggleInbox()
    await waitFor(() => expect(count()).toBe("0"))
    focused.mockReturnValue(false)
    handedAt(NEWER)
    await poll()
    await waitFor(() => expect(asked("handoffs")).toBe(2))
    await act(async () => {})
    expect(count()).toBe("1")
    focused.mockReturnValue(true)
    act(() => void window.dispatchEvent(new Event("focus")))
    expect(count()).toBe("0")
  })

  it("浏览器里：标签页在后台时不算看过，切回来才算；没点过页面（焦点不在）照样算", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false)
    await toggleInbox()
    await waitFor(() => expect(count()).toBe("0"))
    const visible = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("hidden")
    handedAt(NEWER)
    await poll()
    await waitFor(() => expect(asked("handoffs")).toBe(2))
    await act(async () => {})
    expect(count()).toBe("1")
    visible.mockReturnValue("visible")
    act(() => void document.dispatchEvent(new Event("visibilitychange")))
    expect(count()).toBe("0")
  })

  it("「全部标已读」也清", async () => {
    handoffs = () => {
      throw { code: "busy", message: "服务器忙" }
    }
    await toggleInbox()
    await screen.findByText(/服务器忙/)
    await userEvent.click(screen.getByRole("button", { name: "Mark all read" }))
    expect(count()).toBe("0")
    await poll()
    expect(count()).toBe("0")
  })
})
