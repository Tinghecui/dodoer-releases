import type { ReactNode } from "react"
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { TeamInboxItem, TeamInboxItems } from "@/lib/cowork/inbox-items"
import type {
  CoworkTeamSummary,
  TeamShareTarget,
  TeamShares,
  TeamTargets,
} from "@/lib/cowork/team"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"
import { ShareSessionDialog } from "./share-session-dialog"
import { TeamInbox, teamInboxUnread } from "./team-inbox"

// 假的命令层：收件箱、分享框用到的 op 换掉，其余用真的。
const api = vi.hoisted(() => ({
  teamShared: vi.fn(),
  teamSharedSeen: vi.fn(),
  teamCommentsSeen: vi.fn(),
  teamGroupNoticeDismiss: vi.fn(),
  teamTargets: vi.fn<() => Promise<TeamTargets>>(),
  teamShares: vi.fn<(id: string) => Promise<TeamShares>>(),
  teamShare:
    vi.fn<
      (
        id: string,
        targets: TeamShareTarget[],
        note?: string,
        intent?: string
      ) => Promise<TeamShares>
    >(),
  teamUnshare: vi.fn(),
  teamHandoffs: vi.fn(),
  teamInboxSeen: vi.fn(),
  teamInboxItems: vi.fn<() => Promise<TeamInboxItems>>(),
  teamInboxItemsRead: vi.fn<(ids: readonly string[]) => Promise<unknown>>(),
  teamInboxItemHandle:
    vi.fn<
      (
        id: string,
        result: string,
        note?: string
      ) => Promise<{ changed: boolean; item: TeamInboxItem | null }>
    >(),
  call: vi.fn(),
}))
vi.mock("@/lib/cowork/team", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/cowork/team")>()
  return {
    ...actual,
    teamShared: api.teamShared,
    teamSharedSeen: api.teamSharedSeen,
    teamCommentsSeen: api.teamCommentsSeen,
    teamGroupNoticeDismiss: api.teamGroupNoticeDismiss,
    teamTargets: api.teamTargets,
    teamShares: api.teamShares,
    teamShare: api.teamShare,
    teamUnshare: api.teamUnshare,
    teamHandoffs: api.teamHandoffs,
    teamInboxSeen: api.teamInboxSeen,
  }
})
vi.mock("@/lib/cowork/inbox-items", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/cowork/inbox-items")>()
  return {
    ...actual,
    teamInboxItems: api.teamInboxItems,
    teamInboxItemsRead: api.teamInboxItemsRead,
    teamInboxItemHandle: api.teamInboxItemHandle,
  }
})
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: api.call }),
  isDesktop: () => false,
}))

function request(partial: Partial<TeamInboxItem> = {}): TeamInboxItem {
  return {
    id: "7",
    kind: "request",
    owner: "member-b",
    ownerLabel: "Lee",
    session: "75",
    title: "Fix login",
    actor: "member-b",
    actorLabel: "Lee",
    intent: "review",
    excerpt: "<b>please</b> review",
    count: 1,
    createdAt: "2026-12-15T08:00:00.000Z",
    updatedAt: "2026-12-15T08:00:00.000Z",
    read: false,
    handledAt: null,
    result: null,
    ...partial,
  }
}

const HANDLED = request({
  id: "6",
  session: "74",
  title: "Old fix",
  intent: "review",
  read: true,
  handledAt: "2026-12-14T08:00:00.000Z",
  result: "issue",
  excerpt: "",
})

const SUMMARY: CoworkTeamSummary = {
  sharedNew: 1,
  commentUnread: { total: 5, sessions: [] },
  groupNotices: [{ id: "n1", groupName: "Backend", leaders: ["Chen"] }],
  inboxItems: { todo: 1, unread: 2 },
}

/** 控制面能力：新控制面带 `inbox_items`，老控制面给空的。 */
function makeAvailable(
  summary: CoworkTeamSummary = SUMMARY,
  capabilities: string[] = ["inbox_items"]
) {
  act(() => {
    useCoworkTeamStore.getState().setStatus({
      applicable: true,
      enabled: true,
      me: { name: "member-c", label: "丙" },
      leaderOf: [],
      portalUrl: null,
      admin: false,
      capabilities,
    })
    useCoworkTeamStore.getState().setSummary(summary)
  })
}

function intl(ui: ReactNode) {
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {ui}
    </NextIntlClientProvider>
  )
}

function openInbox() {
  const button = document.querySelector<HTMLElement>("[data-team-inbox-button]")
  if (!button) throw new Error("no inbox button")
  fireEvent.click(button)
}

const column = (name: "todo" | "related") =>
  document.querySelector<HTMLElement>(`[data-inbox-column="${name}"]`)

beforeEach(() => {
  useCoworkTeamStore.getState().reset()
  api.teamShared.mockResolvedValue([])
  api.teamSharedSeen.mockResolvedValue({})
  api.teamCommentsSeen.mockResolvedValue({})
  api.teamGroupNoticeDismiss.mockResolvedValue(undefined)
  api.teamInboxItems.mockResolvedValue({
    todo: [request()],
    related: [HANDLED],
  })
  api.teamInboxItemsRead.mockResolvedValue({ read: 1, skipped: 0 })
  api.teamHandoffs.mockResolvedValue([])
  api.teamInboxSeen.mockResolvedValue({ skipped: 0, summary: null })
})

afterEach(() => {
  vi.clearAllMocks()
  useCoworkTeamStore.getState().reset()
})

describe("收件箱的两栏（抢先版收件箱第二步）", () => {
  it("未读数算上没读过的条目", () => {
    expect(teamInboxUnread(SUMMARY)).toBe(1 + 5 + 1 + 2)
    expect(teamInboxUnread({ ...SUMMARY, inboxItems: undefined })).toBe(7)
  })

  it("分享总开关刚关上、旧 summary 还带着条目数：只收邀请那一档不拉条目、不画两栏，也不算进未读", async () => {
    act(() => {
      useCoworkTeamStore.getState().setStatus(
        {
          applicable: true,
          enabled: false,
          me: { name: "member-c", label: "丙" },
          leaderOf: [],
          portalUrl: null,
          admin: false,
          capabilities: ["project_invites", "inbox_items"],
        },
        { reason: "disabled" }
      )
      useCoworkTeamStore.getState().setSummary(SUMMARY)
    })
    render(intl(<TeamInbox />))
    openInbox()
    await waitFor(() =>
      expect(document.querySelector("[data-team-inbox]")).not.toBeNull()
    )
    expect(column("todo")).toBeNull()
    expect(column("related")).toBeNull()
    expect(api.teamInboxItems).not.toHaveBeenCalled()
    expect(teamInboxUnread(SUMMARY, "invites")).toBe(0)
  })

  it("有没处理的请求时一打开就是「待我处理」：卡片写谁请我做什么，别人的字按纯文字画", async () => {
    makeAvailable()
    render(intl(<TeamInbox />))
    openInbox()
    await waitFor(() => expect(api.teamInboxItems).toHaveBeenCalledTimes(1))
    expect(column("todo")?.getAttribute("aria-selected")).toBe("true")
    expect(column("todo")?.textContent).toBe("To do (1)")
    const card = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-inbox-entry="item:7"]'
      )
      if (!el) throw new Error("no card")
      return el
    })
    expect(card.textContent).toContain("Lee · Review it")
    expect(card.textContent).toContain("Fix login")
    expect(card.textContent).toContain("<b>please</b> review")
    expect(card.querySelector("b")).toBeNull()
    // 原来的分类和那条流收起来了
    expect(
      document.querySelector("[data-team-inbox-list]")?.hasAttribute("hidden")
    ).toBe(true)
  })

  it("点开一条：别人的会话只读打开，这一条标已读，收件箱收起", async () => {
    makeAvailable()
    render(intl(<TeamInbox />))
    openInbox()
    const open = await screen.findByText("Fix login")
    fireEvent.click(open.closest("button")!)
    await waitFor(() =>
      expect(useCoworkTeamStore.getState().viewing).toMatchObject({
        owner: "member-b",
        id: "75",
        via: { kind: "shared" },
      })
    )
    expect(api.teamInboxItemsRead).toHaveBeenCalledWith(["7"])
    expect(useCoworkTeamStore.getState().summary?.inboxItems).toEqual({
      todo: 1,
      unread: 1,
    })
    await waitFor(() =>
      expect(document.querySelector("[data-team-inbox]")).toBeNull()
    )
  })

  it("点开一条凭组长身份看到的：只读条写组长身份（和回复条目一样查访问来源），不写成分享来的", async () => {
    makeAvailable()
    act(() => {
      const status = useCoworkTeamStore.getState().status!
      useCoworkTeamStore
        .getState()
        .setStatus({ ...status, leaderOf: [{ id: "g1", name: "Backend" }] })
    })
    render(intl(<TeamInbox />))
    openInbox()
    await waitFor(() => expect(api.teamShared).toHaveBeenCalled())
    const open = await screen.findByText("Fix login")
    fireEvent.click(open.closest("button")!)
    await waitFor(() =>
      expect(useCoworkTeamStore.getState().viewing).toMatchObject({
        owner: "member-b",
        id: "75",
        via: { kind: "leader", groupName: "Backend" },
      })
    )
  })

  it("点开一条、查访问来源期间用户切走了：不再盖上去", async () => {
    makeAvailable()
    let reply: (list: never[]) => void = () => {}
    api.teamShared.mockImplementation(
      () => new Promise((resolve) => (reply = resolve))
    )
    render(intl(<TeamInbox />))
    openInbox()
    const open = await screen.findByText("Fix login")
    fireEvent.click(open.closest("button")!)
    const own = document.createElement("div")
    own.setAttribute("data-conversation-id", "42")
    document.body.appendChild(own)
    fireEvent.pointerDown(own)
    await act(async () => reply([]))
    expect(useCoworkTeamStore.getState().viewing).toBeNull()
    own.remove()
  })

  it("「与我有关」：原来的流照旧，下面接着处理过的请求（写我怎么答复的）", async () => {
    makeAvailable({ ...SUMMARY, inboxItems: { todo: 0, unread: 0 } })
    render(intl(<TeamInbox />))
    openInbox()
    await waitFor(() => expect(api.teamInboxItems).toHaveBeenCalled())
    expect(column("related")?.getAttribute("aria-selected")).toBe("true")
    expect(column("todo")?.textContent).toBe("To do")
    const handled = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-inbox-entry="item:6"]'
      )
      if (!el) throw new Error("no handled card")
      return el
    })
    expect(handled.textContent).toContain(
      "Lee · Review it · you answered: Has issues"
    )
    expect(handled.querySelector("[data-inbox-item-read]")).toBeNull()
    // 原来的进组提示还在
    expect(screen.getByText(/Backend/)).toBeInTheDocument()
    // 切到「待我处理」
    fireEvent.click(column("todo")!)
    expect(document.querySelector('[data-inbox-entry="item:7"]')).not.toBeNull()
  })

  it("全部标已读：条目也一起标（只标已读，请求还在「待我处理」）", async () => {
    makeAvailable()
    render(intl(<TeamInbox />))
    openInbox()
    await screen.findByText("Fix login")
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }))
    expect(api.teamInboxItemsRead).toHaveBeenCalledWith(["7"])
    expect(
      document
        .querySelector('[data-inbox-entry="item:7"]')
        ?.getAttribute("data-read")
    ).toBe("true")
  })

  it("老控制面（capabilities 没有 inbox_items）：没有两栏，也不拉条目", async () => {
    makeAvailable({ ...SUMMARY, inboxItems: undefined }, [])
    render(intl(<TeamInbox />))
    openInbox()
    await waitFor(() => expect(api.teamShared).toHaveBeenCalled())
    expect(column("todo")).toBeNull()
    expect(api.teamInboxItems).not.toHaveBeenCalled()
  })

  it("有没有两栏只看 capabilities，不看 summary 里有没有数", async () => {
    makeAvailable(SUMMARY, ["ai_accounts"])
    render(intl(<TeamInbox />))
    openInbox()
    await waitFor(() => expect(api.teamShared).toHaveBeenCalled())
    expect(column("todo")).toBeNull()
    expect(api.teamInboxItems).not.toHaveBeenCalled()
  })
})

describe("处理请求和回执（抢先版收件箱第二步 4c）", () => {
  const handled = (result: string): TeamInboxItem =>
    request({
      read: true,
      handledAt: "2026-12-15T09:00:00.000Z",
      result: result as TeamInboxItem["result"],
    })
  // 「待我处理」那一栏里的 7 号；「与我有关」里的另找。
  const card7 = () =>
    document.querySelector<HTMLElement>(
      '[data-team-inbox-todo] [data-inbox-entry="item:7"]'
    )
  const related7 = () =>
    document.querySelector<HTMLElement>(
      '[data-team-inbox-list] [data-inbox-entry="item:7"]'
    )

  async function openTodo() {
    makeAvailable()
    render(intl(<TeamInbox />))
    openInbox()
    await screen.findByText("Fix login")
    return card7()!
  }

  it("请验收的卡片有「通过」「有问题」；点「通过」发 inbox_item_handle，卡片挪到「与我有关」", async () => {
    api.teamInboxItemHandle.mockResolvedValue({
      changed: true,
      item: handled("pass"),
    })
    const card = await openTodo()
    const buttons = Array.from(
      card.querySelectorAll("[data-inbox-handle-result]")
    ).map((b) => [b.getAttribute("data-inbox-handle-result"), b.textContent])
    expect(buttons).toEqual([
      ["pass", "Approved"],
      ["issue", "Has issues"],
    ])
    fireEvent.click(card.querySelector('[data-inbox-handle-result="pass"]')!)
    await waitFor(() =>
      expect(api.teamInboxItemHandle).toHaveBeenCalledWith(
        "7",
        "pass",
        undefined
      )
    )
    await waitFor(() => expect(card7()).toBeNull())
    expect(screen.getByText("Nothing for you to do.")).toBeInTheDocument()
    expect(useCoworkTeamStore.getState().summary?.inboxItems).toEqual({
      todo: 0,
      unread: 1,
    })
    fireEvent.click(column("related")!)
    expect(related7()?.textContent).toContain("you answered: Approved")
  })

  it("「有问题」先展开一行附言，发出去带着那句话", async () => {
    api.teamInboxItemHandle.mockResolvedValue({
      changed: true,
      item: handled("issue"),
    })
    const card = await openTodo()
    fireEvent.click(card.querySelector('[data-inbox-handle-result="issue"]')!)
    expect(api.teamInboxItemHandle).not.toHaveBeenCalled()
    fireEvent.change(card.querySelector("[data-inbox-handle-note]")!, {
      target: { value: "  step 3 fails  " },
    })
    fireEvent.click(card.querySelector("[data-inbox-handle-send]")!)
    await waitFor(() =>
      expect(api.teamInboxItemHandle).toHaveBeenCalledWith(
        "7",
        "issue",
        "step 3 fails"
      )
    )
  })

  it("没处理成：卡片留着，写明原因，按钮还能再点", async () => {
    api.teamInboxItemHandle.mockRejectedValueOnce(new Error("offline"))
    const card = await openTodo()
    fireEvent.click(card.querySelector('[data-inbox-handle-result="pass"]')!)
    expect(
      await screen.findByText("Couldn't do that: offline")
    ).toBeInTheDocument()
    const again = card.querySelector<HTMLButtonElement>(
      '[data-inbox-handle-result="pass"]'
    )!
    expect(again.disabled).toBe(false)
    expect(card7()).not.toBeNull()
  })

  it("「与我有关」里的回执：处理结果和附的话；留言转交写明只是进了排队区", async () => {
    api.teamInboxItems.mockResolvedValue({
      todo: [],
      related: [
        request({
          id: "20",
          kind: "receipt",
          owner: "member-c",
          ownerLabel: "丙",
          actor: "member-b",
          actorLabel: "Lee",
          intent: "review",
          result: "issue",
          excerpt: "step 3 fails",
        }),
        request({
          id: "21",
          kind: "receipt",
          actor: "member-b",
          actorLabel: "Lee",
          intent: null,
          result: "forwarded",
          excerpt: "add a null check",
        }),
      ],
    })
    makeAvailable({ ...SUMMARY, inboxItems: { todo: 0, unread: 2 } })
    render(intl(<TeamInbox />))
    openInbox()
    const receipt = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-inbox-entry="item:20"]'
      )
      if (!el) throw new Error("no receipt")
      return el
    })
    expect(receipt.textContent).toContain("Lee · Review it · Has issues")
    expect(receipt.textContent).toContain("step 3 fails")
    expect(receipt.querySelector("[data-inbox-handle]")).toBeNull()
    const forwarded = document.querySelector<HTMLElement>(
      '[data-inbox-entry="item:21"]'
    )!
    expect(forwarded.textContent).toContain(
      "Lee handed your comment to their agent"
    )
    expect(forwarded.textContent).toContain(
      "It is in their queue; that does not mean the agent has done it yet."
    )
  })
})

describe("分享框的意图（抢先版收件箱第二步）", () => {
  const TARGETS: TeamTargets = {
    users: [
      { name: "member-b", label: "Lee" },
      { name: "member-d", label: "Dana" },
    ],
    groups: [],
  }
  const SHARES: TeamShares = {
    id: "42",
    shares: [
      {
        type: "user",
        name: "member-d",
        label: "Dana",
        note: "",
        createdAt: "2026-11-22T08:00:00Z",
        intent: "review",
      },
    ],
  }

  beforeEach(() => {
    api.teamTargets.mockResolvedValue(TARGETS)
    api.teamShares.mockResolvedValue(SHARES)
    api.teamShare.mockResolvedValue(SHARES)
  })

  function renderDialog() {
    render(
      intl(
        <ShareSessionDialog
          open
          onOpenChange={vi.fn()}
          sessionId="42"
          title="Fix login"
        />
      )
    )
  }

  const candidates = () =>
    Array.from(document.querySelectorAll("[data-share-candidate]")).map((el) =>
      el.getAttribute("data-share-candidate")
    )

  it("服务端有条目时能选意图；已经分享过的也在候选里、标着现在的意图", async () => {
    makeAvailable()
    renderDialog()
    await waitFor(() =>
      expect(candidates()).toEqual(["u:member-b", "u:member-d"])
    )
    const dana = document.querySelector('[data-share-candidate="u:member-d"]')!
    expect(
      dana.querySelector("[data-share-candidate-shared]")?.textContent
    ).toBe("Shared · Review it")
    expect(
      document.querySelector('[data-share-entry-intent="review"]')?.textContent
    ).toBe("Review it")
    const select = document.querySelector<HTMLSelectElement>(
      "[data-share-intent]"
    )!
    expect(Array.from(select.options).map((o) => o.value)).toEqual([
      "fyi",
      "look",
      "review",
      "takeover",
    ])
    expect(select.value).toBe("fyi")
  })

  it("选了意图再分享：发 share 带上 intent；勾了已经分享过的写明会改它的意图", async () => {
    makeAvailable()
    renderDialog()
    await waitFor(() => expect(candidates()).toHaveLength(2))
    fireEvent.change(
      document.querySelector<HTMLSelectElement>("[data-share-intent]")!,
      { target: { value: "takeover" } }
    )
    fireEvent.click(screen.getByRole("checkbox", { name: "Lee" }))
    expect(document.querySelector("[data-share-intent-changes]")).toBeNull()
    fireEvent.click(screen.getByRole("checkbox", { name: "Dana" }))
    expect(
      document.querySelector("[data-share-intent-changes]")?.textContent
    ).toBe(
      "1 of them already have it: their request changes to the one chosen here."
    )
    const dialog = document.querySelector(
      "[data-share-session-dialog]"
    ) as HTMLElement
    fireEvent.click(within(dialog).getByRole("button", { name: "Share" }))
    await waitFor(() => expect(api.teamShare).toHaveBeenCalledTimes(1))
    expect(api.teamShare.mock.calls[0]).toEqual([
      "42",
      [
        { type: "user", name: "member-b" },
        { type: "user", name: "member-d" },
      ],
      undefined,
      "takeover",
    ])
  })

  it("老控制面：没有意图可选，已经分享过的照旧不在候选里", async () => {
    makeAvailable(SUMMARY, [])
    renderDialog()
    await waitFor(() => expect(candidates()).toEqual(["u:member-b"]))
    expect(document.querySelector("[data-share-intent]")).toBeNull()
  })
})

// ---- 第二轮复核：后点的赢、开关在收件箱开着时关掉、列表末尾的顺序 ----

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

/** 每次 `shared` 都挂起，等测试自己放行：查访问来源要等它。 */
function holdShared() {
  const calls: ReturnType<typeof deferred<unknown[]>>[] = []
  api.teamShared.mockImplementation(() => {
    const d = deferred<unknown[]>()
    calls.push(d)
    return d.promise
  })
  return calls
}

/** 点一下，返回这一下发出去的那次 `shared`（查访问来源用的）。 */
function clickAndCatch(
  calls: ReturnType<typeof holdShared>,
  target: HTMLElement
): ReturnType<typeof deferred<unknown[]>> {
  const before = calls.length
  fireEvent.click(target)
  const call = calls[before]
  if (!call) throw new Error("no shared call")
  return call
}

/** 分享总开关关掉：探测写进只收邀请那一档，下一次 summary 只有邀请。 */
function switchOff() {
  act(() => {
    useCoworkTeamStore.getState().setStatus(
      {
        applicable: true,
        enabled: false,
        me: { name: "member-c", label: "丙" },
        leaderOf: [],
        portalUrl: null,
        admin: false,
        capabilities: ["project_invites", "inbox_items"],
      },
      { reason: "disabled" }
    )
    useCoworkTeamStore.getState().setSummary({
      sharedNew: 0,
      commentUnread: { total: 0, sessions: [] },
      groupNotices: [],
      groupInvites: [{ id: "g9", groupName: "Platform", leaders: ["Chen"] }],
      projectInvites: [],
    })
  })
}

const FAILED = /Couldn.t load the inbox/

// 「全部标已读」：留言、分享、进组提示一次 inbox_seen（#2986），条目另走
// inbox_item_read。两个请求同时在路上，谁先到服务器不一定。
describe("全部标已读：inbox_seen 和条目的 inbox_item_read 一起发", () => {
  const markAll = () =>
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }))
  const inboxCounts = () =>
    useCoworkTeamStore.getState().summary?.inboxItems ?? null

  it("inbox_seen 回来的 summary 还数着刚标的条目：条目的未读数不弹回来，也不重拉条目；别人刚写的留言照样算新的", async () => {
    const seen = deferred<unknown>()
    api.teamInboxSeen.mockReturnValue(seen.promise)
    makeAvailable({
      ...SUMMARY,
      sharedNew: 0,
      inboxItems: { todo: 1, unread: 1 },
    })
    render(intl(<TeamInbox />))
    openInbox()
    await screen.findByText("Fix login")
    markAll()
    expect(api.teamInboxSeen).toHaveBeenCalledTimes(1)
    expect(api.teamInboxItemsRead).toHaveBeenCalledWith(["7"])
    expect(inboxCounts()).toEqual({ todo: 1, unread: 0 })
    await act(async () =>
      seen.resolve({
        skipped: 0,
        summary: {
          sharedNew: 0,
          commentUnread: {
            total: 1,
            sessions: [
              {
                owner: "member-a",
                ownerLabel: "小王",
                id: "9",
                title: "Just now",
                mine: false,
                count: 1,
              },
            ],
          },
          groupNotices: [],
          inboxItems: { todo: 1, unread: 1 },
        },
      })
    )
    expect(inboxCounts()).toEqual({ todo: 1, unread: 0 })
    expect(teamInboxUnread(useCoworkTeamStore.getState().summary)).toBe(1)
    expect(api.teamInboxItems).toHaveBeenCalledTimes(1)
  })

  it("只有条目没读过、别的什么都没有：只发 inbox_item_read，不发空的 inbox_seen", async () => {
    makeAvailable({
      sharedNew: 0,
      commentUnread: { total: 0, sessions: [] },
      groupNotices: [],
      inboxItems: { todo: 1, unread: 1 },
    })
    render(intl(<TeamInbox />))
    openInbox()
    await screen.findByText("Fix login")
    markAll()
    expect(api.teamInboxItemsRead).toHaveBeenCalledWith(["7"])
    expect(api.teamInboxSeen).not.toHaveBeenCalled()
    expect(inboxCounts()).toEqual({ todo: 1, unread: 0 })
  })

  it("控制面不认 inbox_seen：留言、进组提示逐条补发，条目只标一次，两种邀请不动", async () => {
    api.teamInboxSeen.mockRejectedValue({
      error: { code: "invalid", message: "不认识的操作：inbox_seen" },
    })
    makeAvailable({
      ...SUMMARY,
      sharedNew: 0,
      commentUnread: {
        total: 2,
        sessions: [
          {
            owner: "member-a",
            ownerLabel: "小王",
            id: "9",
            title: "Reply",
            mine: false,
            count: 2,
            lastId: 15,
          },
        ],
      },
      groupInvites: [{ id: "g9", groupName: "Platform", leaders: ["Chen"] }],
      projectInvites: [
        {
          project: "web-app",
          owner: "member-b",
          ownerLabel: "Lee",
          by: "member-b",
          byLabel: "Lee",
          at: "2026-12-15T08:00:00Z",
        },
      ],
    })
    render(intl(<TeamInbox />))
    openInbox()
    await screen.findByText("Fix login")
    markAll()
    await waitFor(() =>
      expect(api.teamGroupNoticeDismiss).toHaveBeenCalledWith("n1")
    )
    expect(api.teamCommentsSeen.mock.calls).toEqual([["member-a", "9", 15]])
    expect(api.teamInboxItemsRead.mock.calls).toEqual([[["7"]]])
    const s = useCoworkTeamStore.getState().summary
    expect(s?.groupInvites).toHaveLength(1)
    expect(s?.projectInvites).toHaveLength(1)
    expect(api.call).not.toHaveBeenCalled()
  })

  it("标的途中开关关掉、换到只收邀请：晚回来的 inbox_seen 不盖掉这一档的 summary，也不拉分享列表", async () => {
    const seen = deferred<unknown>()
    api.teamInboxSeen.mockReturnValue(seen.promise)
    makeAvailable(SUMMARY, ["inbox_items", "project_invites"])
    render(intl(<TeamInbox />))
    openInbox()
    await screen.findByText("Fix login")
    markAll()
    switchOff()
    const invites = useCoworkTeamStore.getState().summary
    api.teamShared.mockClear()
    await act(async () =>
      seen.resolve({
        skipped: 0,
        summary: { ...SUMMARY, sharedNew: 1, sharingEnabled: true },
      })
    )
    expect(useCoworkTeamStore.getState().summary).toBe(invites)
    expect(api.teamShared).not.toHaveBeenCalled()
  })
})

describe("收件箱：后点的赢、开关关掉、列表末尾（第二轮复核）", () => {
  it("先点条目 A、再点条目 B，A 的来源先查到：打开的是后点的 B", async () => {
    makeAvailable({ ...SUMMARY, inboxItems: { todo: 2, unread: 2 } })
    api.teamInboxItems.mockResolvedValue({
      todo: [
        request({ id: "7", title: "Item A" }),
        request({ id: "8", owner: "member-d", session: "76", title: "Item B" }),
      ],
      related: [],
    })
    const calls = holdShared()
    render(intl(<TeamInbox />))
    openInbox()
    const a = clickAndCatch(
      calls,
      (await screen.findByText("Item A")).closest("button")!
    )
    openInbox()
    const b = clickAndCatch(
      calls,
      (await screen.findByText("Item B")).closest("button")!
    )
    await act(async () => a.resolve([]))
    expect(useCoworkTeamStore.getState().viewing).toBeNull()
    await act(async () => b.resolve([]))
    expect(useCoworkTeamStore.getState().viewing).toMatchObject({
      owner: "member-d",
      id: "76",
    })
  })

  it("回复条目也一样：先点回复 A、再点回复 B，A 的来源先查到：打开的是 B", async () => {
    const reply = (owner: string, id: string, title: string) => ({
      owner,
      ownerLabel: owner,
      id,
      title,
      mine: false,
      count: 1,
    })
    makeAvailable({
      ...SUMMARY,
      commentUnread: {
        total: 2,
        sessions: [
          reply("member-a", "7", "Reply A"),
          reply("member-d", "9", "Reply B"),
        ],
      },
      inboxItems: { todo: 0, unread: 0 },
    })
    const calls = holdShared()
    render(intl(<TeamInbox />))
    openInbox()
    const open = (key: string) =>
      document.querySelector<HTMLElement>(
        `[data-inbox-item="${key}"] [data-inbox-open]`
      )!
    await waitFor(() => expect(open("reply:member-a/7")).not.toBeNull())
    const a = clickAndCatch(calls, open("reply:member-a/7"))
    openInbox()
    await waitFor(() => expect(open("reply:member-d/9")).not.toBeNull())
    const b = clickAndCatch(calls, open("reply:member-d/9"))
    await act(async () => a.resolve([]))
    expect(useCoworkTeamStore.getState().viewing).toBeNull()
    await act(async () => b.resolve([]))
    expect(useCoworkTeamStore.getState().viewing).toMatchObject({
      owner: "member-d",
      id: "9",
    })
  })

  it("「与我有关」的条目已经拉到，开关关掉：旧条目、两栏都不再画，邀请照常画", async () => {
    makeAvailable({ ...SUMMARY, inboxItems: { todo: 0, unread: 0 } }, [
      "inbox_items",
      "project_invites",
    ])
    render(intl(<TeamInbox />))
    openInbox()
    await screen.findByText("Old fix")
    switchOff()
    await screen.findByText(/Platform/)
    expect(document.body.textContent).not.toContain("Old fix")
    expect(column("related")).toBeNull()
  })

  it("正停在「待我处理」时开关关掉：待办块收起，邀请那一档的列表不被藏起来", async () => {
    makeAvailable({ ...SUMMARY, inboxItems: { todo: 1, unread: 1 } }, [
      "inbox_items",
      "project_invites",
    ])
    render(intl(<TeamInbox />))
    openInbox()
    await screen.findByText("Fix login")
    expect(column("todo")?.getAttribute("aria-selected")).toBe("true")
    switchOff()
    await screen.findAllByText(/Platform/)
    expect(document.querySelector("[data-team-inbox-todo]")).toBeNull()
    expect(
      document.querySelector("[data-team-inbox-list]")?.hasAttribute("hidden")
    ).toBe(false)
    expect(document.body.textContent).not.toContain("Fix login")
  })

  it("条目加载失败后开关关掉：只收邀请那一档不显示这条错误", async () => {
    makeAvailable({ ...SUMMARY, inboxItems: { todo: 0, unread: 0 } }, [
      "inbox_items",
      "project_invites",
    ])
    api.teamInboxItems.mockRejectedValue(new Error("boom"))
    render(intl(<TeamInbox />))
    openInbox()
    await screen.findAllByText(FAILED)
    switchOff()
    await screen.findAllByText(/Platform/)
    expect(document.body.textContent).not.toMatch(FAILED)
  })

  it("列表末尾的顺序：原来那条流 → 「与我有关」的条目 → 「交给我的」（带小标题）；有东西时不说「Nothing new」", async () => {
    makeAvailable({ ...SUMMARY, inboxItems: { todo: 0, unread: 0 } }, [
      "inbox_items",
      "project_invites",
    ])
    api.teamShared.mockResolvedValue([
      {
        owner: "member-b",
        ownerLabel: "Lee",
        id: "75",
        title: "Shared one",
        state: "idle",
        awaiting: null,
        updatedAt: "2026-12-15T08:00:00.000Z",
        note: "",
        sharedAt: "2026-12-15T08:00:00.000Z",
        isNew: true,
        summary: null,
        via: [],
      },
    ])
    api.teamHandoffs.mockResolvedValue([
      {
        project: "api",
        ownerLabel: "Lee",
        at: "2026-12-15T09:00:00Z",
        sharedByLabel: null,
        sharedAt: null,
        handoffs: [
          {
            from: "member-a",
            fromLabel: "W",
            at: "2026-12-15T09:00:00Z",
            doc: null,
          },
        ],
      },
    ])
    render(intl(<TeamInbox />))
    openInbox()
    const find = (selector: string) =>
      waitFor(() => {
        const el = document.querySelector(selector)
        if (!el) throw new Error(`no ${selector}`)
        return el
      })
    const share = await find('[data-inbox-item="share:member-b/75"]')
    const related = await find('[data-inbox-entry="item:6"]')
    const handoff = await find('[data-inbox-handoff="api"]')
    const follows = (a: Element, b: Element) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
    expect(follows(share, related)).toBe(true)
    expect(follows(related, handoff)).toBe(true)
    expect(document.body.textContent).not.toContain("Nothing new")
  })

  it("只有「与我有关」的条目、别的什么都没有：不说「Nothing new」；条目也没有时才说", async () => {
    const quiet: CoworkTeamSummary = {
      sharedNew: 0,
      commentUnread: { total: 0, sessions: [] },
      groupNotices: [],
      inboxItems: { todo: 0, unread: 0 },
    }
    makeAvailable(quiet)
    const { unmount } = render(intl(<TeamInbox />))
    openInbox()
    await screen.findByText("Old fix")
    expect(document.body.textContent).not.toContain("Nothing new")
    unmount()

    api.teamInboxItems.mockResolvedValue({ todo: [], related: [] })
    makeAvailable(quiet)
    render(intl(<TeamInbox />))
    openInbox()
    await waitFor(() => expect(api.teamInboxItems).toHaveBeenCalledTimes(2))
    await screen.findByText("Nothing new")
  })
})

describe("收件箱的筛选和两栏（收尾）", () => {
  const filterBar = () =>
    document.querySelector<HTMLElement>('[role="group"][aria-label="Filter"]')

  it("「与我有关」的条目只在「全部」下面画：换到别的筛选就收起，换回来又有", async () => {
    makeAvailable({ ...SUMMARY, inboxItems: { todo: 0, unread: 0 } })
    render(intl(<TeamInbox />))
    openInbox()
    await screen.findByText("Old fix")
    fireEvent.click(within(filterBar()!).getByText("Shares"))
    expect(screen.queryByText("Old fix")).toBeNull()
    fireEvent.click(within(filterBar()!).getByText("All"))
    expect(screen.getByText("Old fix")).toBeTruthy()
  })

  it("停在「待我处理」时筛选条跟着收起，换到「与我有关」再出来", async () => {
    makeAvailable()
    render(intl(<TeamInbox />))
    openInbox()
    await screen.findByText("Fix login")
    expect(column("todo")?.getAttribute("aria-selected")).toBe("true")
    expect(filterBar()?.hasAttribute("hidden")).toBe(true)
    fireEvent.click(column("related")!)
    expect(filterBar()?.hasAttribute("hidden")).toBe(false)
  })
})
