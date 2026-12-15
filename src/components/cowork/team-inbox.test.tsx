import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import zhCNMessages from "@/i18n/messages/zh-CN.json"
import type { CoworkTeamSummary, TeamSharedItem } from "@/lib/cowork/team"
import type { DbConversationSummary } from "@/lib/types"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"
import { useTabStore } from "@/stores/tab-store"
import { useOwnCommentsStore } from "./session-comments"
import {
  resolveReplyVia,
  TeamInbox,
  teamInboxUnread,
  waitForOwnConversation,
} from "./team-inbox"

const api = vi.hoisted(() => ({
  teamShared: vi.fn<() => Promise<TeamSharedItem[]>>(),
  teamSharedSeen: vi.fn(),
  teamCommentsSeen: vi.fn(),
  teamGroupNoticeDismiss: vi.fn(),
  teamGroupInviteAccept: vi.fn<(id: string) => Promise<void>>(),
  teamGroupInviteDecline: vi.fn<(id: string) => Promise<void>>(),
  refreshCoworkTeamSummary: vi.fn<() => Promise<boolean>>(),
  teamView: vi.fn(),
  teamInboxSeen: vi.fn(),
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
    teamGroupInviteAccept: api.teamGroupInviteAccept,
    teamGroupInviteDecline: api.teamGroupInviteDecline,
    refreshCoworkTeamSummary: api.refreshCoworkTeamSummary,
    teamView: api.teamView,
    teamInboxSeen: api.teamInboxSeen,
  }
})
// 团队功能不可用时一个请求都不能发：命令层也盯着。
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: api.call }),
}))

function item(partial: Partial<TeamSharedItem>): TeamSharedItem {
  return {
    owner: "member-a",
    ownerLabel: "小王",
    id: "1",
    title: "",
    state: "done",
    updatedAt: "2026-11-22T08:00:00Z",
    note: "",
    sharedAt: "2026-11-22T08:00:00Z",
    isNew: false,
    summary: null,
    via: [{ type: "user" }],
    ...partial,
  }
}

const SHARED: TeamSharedItem[] = [
  item({ id: "10", title: "Old fix", isNew: false }),
  item({
    owner: "member-b",
    ownerLabel: "Lee",
    id: "11",
    title: "Newest <b>refactor</b> **bold**",
    note: "please look",
    isNew: true,
  }),
]

const SUMMARY: CoworkTeamSummary = {
  sharedNew: 1,
  commentUnread: {
    total: 5,
    sessions: [
      {
        owner: "member-c",
        ownerLabel: "丙",
        id: "42",
        title: "My session",
        mine: true,
        count: 3,
      },
      {
        owner: "member-a",
        ownerLabel: "小王",
        id: "7",
        title: "Their session",
        mine: false,
        count: 2,
      },
    ],
  },
  groupNotices: [{ id: "n1", groupName: "Backend", leaders: ["Chen"] }],
}

function makeAvailable(
  summary: CoworkTeamSummary = SUMMARY,
  leaderOf: { id: string; name: string }[] = []
) {
  act(() => {
    useCoworkTeamStore.getState().setStatus({
      applicable: true,
      enabled: true,
      me: { name: "member-c", label: "丙" },
      leaderOf,
      portalUrl: null,
      admin: false,
    })
    useCoworkTeamStore.getState().setSummary(summary)
  })
}

function renderInbox(
  onOpenOwnSession?: (id: number) => void,
  onOpenEntry?: () => void
) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <TeamInbox
        onOpenOwnSession={onOpenOwnSession}
        onOpenEntry={onOpenEntry}
      />
    </NextIntlClientProvider>
  )
}

function inboxButton(): HTMLElement {
  const el = document.querySelector<HTMLElement>("[data-team-inbox-button]")
  if (!el) throw new Error("no inbox button")
  return el
}

function itemKeys(): string[] {
  return Array.from(document.querySelectorAll("[data-inbox-item]")).map(
    (el) => el.getAttribute("data-inbox-item") ?? ""
  )
}

function inboxItem(key: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`[data-inbox-item="${key}"]`)
  if (!el) throw new Error(`no item ${key}`)
  return el
}

async function openInbox() {
  fireEvent.click(inboxButton())
  await waitFor(() => expect(itemKeys()).toContain("share:member-b/11"))
}

beforeEach(() => {
  useCoworkTeamStore.getState().reset()
  useOwnCommentsStore.getState().reset()
  api.teamShared.mockReset().mockResolvedValue(SHARED)
  api.teamSharedSeen.mockReset().mockResolvedValue({})
  api.teamCommentsSeen.mockReset().mockResolvedValue({})
  api.teamGroupNoticeDismiss.mockReset().mockResolvedValue(undefined)
  api.teamGroupInviteAccept.mockReset().mockResolvedValue(undefined)
  api.teamGroupInviteDecline.mockReset().mockResolvedValue(undefined)
  api.refreshCoworkTeamSummary.mockReset().mockResolvedValue(true)
  api.teamView.mockReset().mockRejectedValue(new Error("not called"))
  api.teamInboxSeen.mockReset().mockResolvedValue({ skipped: 0, summary: null })
  api.call.mockReset().mockResolvedValue({})
})

afterEach(() => {
  useCoworkTeamStore.getState().reset()
  useOwnCommentsStore.getState().reset()
})

describe("teamInboxUnread", () => {
  it("未读数 = 新分享数 + 未读留言数 + 未处理的进组提示数", () => {
    expect(teamInboxUnread(SUMMARY)).toBe(1 + 5 + 1)
    expect(teamInboxUnread(null)).toBe(0)
  })
})

describe("TeamInbox", () => {
  it("团队功能不可用时没有收件箱按钮，也不发请求", () => {
    renderInbox()
    expect(document.querySelector("[data-team-inbox-button]")).toBeNull()
    expect(api.teamShared).not.toHaveBeenCalled()
    expect(api.call).not.toHaveBeenCalled()
  })

  it("按钮带未读数，0 时不显示数字", () => {
    makeAvailable()
    renderInbox()
    expect(
      inboxButton().querySelector("[data-team-inbox-count]")?.textContent
    ).toBe("7")
    act(() =>
      useCoworkTeamStore.getState().setSummary({
        sharedNew: 0,
        commentUnread: { total: 0, sessions: [] },
        groupNotices: [],
      })
    )
    expect(inboxButton().querySelector("[data-team-inbox-count]")).toBeNull()
    // 没打开不拉分享列表。
    expect(api.teamShared).not.toHaveBeenCalled()
  })

  it("四类条目都能画出来，别人写的字按纯文字显示", async () => {
    makeAvailable()
    renderInbox()
    await openInbox()
    expect(itemKeys().sort()).toEqual(
      [
        "share:member-b/11",
        "comment:member-c/42",
        "reply:member-a/7",
        "group:n1",
      ].sort()
    )
    // 看过的分享不进收件箱。
    expect(itemKeys()).not.toContain("share:member-a/10")
    const share = inboxItem("share:member-b/11")
    expect(share.textContent).toContain("Lee")
    expect(share.textContent).toContain("Newest <b>refactor</b> **bold**")
    expect(share.textContent).toContain("please look")
    expect(share.querySelector("b")).toBeNull()
    expect(inboxItem("comment:member-c/42").textContent).toContain("My session")
    expect(inboxItem("reply:member-a/7").textContent).toContain("Their session")
    expect(inboxItem("group:n1").textContent).toContain("Backend")
    expect(inboxItem("group:n1").textContent).toContain("Chen")
  })

  it("别人会话上的新回复说成「你参与的留言」，回复你的和你参与讨论的都适用", async () => {
    makeAvailable()
    renderInbox()
    await openInbox()
    const reply = inboxItem("reply:member-a/7").textContent ?? ""
    expect(reply).toContain(
      "2 new replies in comment threads you're in on 小王's session"
    )
    expect(reply).not.toContain("to you")
  })

  it("中文的新回复说法：你参与的留言有几条新回复", async () => {
    makeAvailable()
    render(
      <NextIntlClientProvider locale="zh-CN" messages={zhCNMessages}>
        <TeamInbox />
      </NextIntlClientProvider>
    )
    await openInbox()
    expect(inboxItem("reply:member-a/7").textContent).toContain(
      "小王的会话里，你参与的留言有 2 条新回复"
    )
  })

  it("筛选只看对应类型", async () => {
    makeAvailable()
    renderInbox()
    await openInbox()
    fireEvent.click(screen.getByRole("button", { name: "Shares" }))
    expect(itemKeys()).toEqual(["share:member-b/11"])
    fireEvent.click(screen.getByRole("button", { name: "Comments" }))
    expect(itemKeys().sort()).toEqual(
      ["comment:member-c/42", "reply:member-a/7"].sort()
    )
    fireEvent.click(screen.getByRole("button", { name: "Groups" }))
    expect(itemKeys()).toEqual(["group:n1"])
    fireEvent.click(screen.getByRole("button", { name: "All" }))
    expect(itemKeys()).toHaveLength(4)
  })

  it("点分享条目打开只读视图并调 shared_seen", async () => {
    makeAvailable()
    renderInbox()
    await openInbox()
    fireEvent.click(
      inboxItem("share:member-b/11").querySelector<HTMLElement>(
        "[data-inbox-open]"
      )!
    )
    expect(api.teamSharedSeen).toHaveBeenCalledWith("member-b", "11")
    expect(useCoworkTeamStore.getState().viewing).toEqual(
      expect.objectContaining({
        owner: "member-b",
        id: "11",
        via: { kind: "shared" },
      })
    )
    expect(useCoworkTeamStore.getState().summary?.sharedNew).toBe(0)
  })

  it("点自己会话的留言条目：切到那个会话、打开留言栏并调 comments_seen", async () => {
    makeAvailable()
    const onOpenOwn = vi.fn()
    renderInbox(onOpenOwn)
    await openInbox()
    fireEvent.click(
      inboxItem("comment:member-c/42").querySelector<HTMLElement>(
        "[data-inbox-open]"
      )!
    )
    expect(onOpenOwn).toHaveBeenCalledWith(42)
    expect(useOwnCommentsStore.getState().openFor).toBe("42")
    expect(api.teamCommentsSeen).toHaveBeenCalledWith("member-c", "42")
    expect(useCoworkTeamStore.getState().viewing).toBeNull()
    expect(useCoworkTeamStore.getState().summary?.commentUnread.total).toBe(2)
  })

  it("点回复条目：只读打开对方的会话并调 comments_seen", async () => {
    makeAvailable()
    const onOpenOwn = vi.fn()
    renderInbox(onOpenOwn)
    await openInbox()
    fireEvent.click(
      inboxItem("reply:member-a/7").querySelector<HTMLElement>(
        "[data-inbox-open]"
      )!
    )
    expect(onOpenOwn).not.toHaveBeenCalled()
    expect(api.teamCommentsSeen).toHaveBeenCalledWith("member-a", "7")
    await waitFor(() =>
      expect(useCoworkTeamStore.getState().viewing).toEqual(
        expect.objectContaining({
          owner: "member-a",
          id: "7",
          via: { kind: "shared" },
        })
      )
    )
    expect(useCoworkTeamStore.getState().summary?.commentUnread.total).toBe(3)
  })

  it("点任何一种条目都先告诉侧栏（手机上收起抽屉，#2171），弹出层收起", async () => {
    makeAvailable()
    const onOpenEntry = vi.fn()
    renderInbox(vi.fn(), onOpenEntry)
    for (const key of [
      "share:member-b/11",
      "comment:member-c/42",
      "reply:member-a/7",
    ]) {
      onOpenEntry.mockClear()
      await openInbox()
      fireEvent.click(
        inboxItem(key).querySelector<HTMLElement>("[data-inbox-open]")!
      )
      expect(onOpenEntry).toHaveBeenCalledTimes(1)
      await waitFor(() =>
        expect(document.querySelector("[data-team-inbox]")).toBeNull()
      )
    }
  })

  it("弹出层不超出窄屏：宽度封顶在屏宽以内，高度封顶在可用高度以内能滚动", async () => {
    makeAvailable()
    renderInbox()
    await openInbox()
    const content = document.querySelector<HTMLElement>("[data-team-inbox]")!
    expect(content.className).toContain("max-w-[calc(100vw-1rem)]")
    expect(content.className).toContain(
      "max-h-(--radix-popover-content-available-height)"
    )
    // 条目区自己滚，横屏矮的时候标题和筛选还在。
    const list = content.querySelector<HTMLElement>("[data-team-inbox-list]")
    expect(list?.className).toContain("overflow-y-auto")
    expect(list?.className).toContain("min-h-0")
  })

  function clickReply() {
    fireEvent.click(
      inboxItem("reply:member-a/7").querySelector<HTMLElement>(
        "[data-inbox-open]"
      )!
    )
  }

  it("回复条目：会话分享给了我（已看过也算）时按「由对方分享」打开", async () => {
    api.teamShared.mockResolvedValue([
      ...SHARED,
      item({ id: "7", title: "Their session", isNew: false }),
    ])
    makeAvailable(SUMMARY, [{ id: "g1", name: "Backend" }])
    renderInbox()
    await openInbox()
    clickReply()
    await waitFor(() =>
      expect(useCoworkTeamStore.getState().viewing?.via).toEqual({
        kind: "shared",
      })
    )
    expect(api.teamView).not.toHaveBeenCalled()
  })

  it("回复条目：没分享给我、我是对方的组长时按组长身份打开", async () => {
    makeAvailable(SUMMARY, [{ id: "g1", name: "Backend" }])
    renderInbox()
    await openInbox()
    clickReply()
    await waitFor(() =>
      expect(useCoworkTeamStore.getState().viewing).toEqual(
        expect.objectContaining({
          owner: "member-a",
          id: "7",
          via: { kind: "leader", groupName: "Backend" },
        })
      )
    )
  })

  it("回复条目：当好几个组的组长时，查出对方在哪个组", async () => {
    api.teamView.mockImplementation(async (groupId: string) => ({
      id: groupId,
      name: groupId === "g1" ? "Backend" : "Frontend",
      since: "",
      members:
        groupId === "g2"
          ? [
              {
                name: "member-a",
                label: "小王",
                running: 0,
                waiting: 0,
                sessions: [],
              },
            ]
          : [],
    }))
    makeAvailable(SUMMARY, [
      { id: "g1", name: "Backend" },
      { id: "g2", name: "Frontend" },
    ])
    renderInbox()
    await openInbox()
    clickReply()
    await waitFor(() =>
      expect(useCoworkTeamStore.getState().viewing?.via).toEqual({
        kind: "leader",
        groupName: "Frontend",
      })
    )
  })

  it("进组提示的「知道了」调 group_notice_dismiss", async () => {
    makeAvailable()
    renderInbox()
    await openInbox()
    fireEvent.click(screen.getByRole("button", { name: "Got it" }))
    expect(api.teamGroupNoticeDismiss).toHaveBeenCalledWith("n1")
    await waitFor(() => expect(itemKeys()).not.toContain("group:n1"))
    expect(useCoworkTeamStore.getState().summary?.groupNotices).toEqual([])
  })

  it("一条条标已读，也能全部标已读", async () => {
    makeAvailable()
    renderInbox()
    await openInbox()
    fireEvent.click(
      inboxItem("reply:member-a/7").querySelector<HTMLElement>(
        "[data-inbox-mark-read]"
      )!
    )
    expect(api.teamCommentsSeen).toHaveBeenCalledWith("member-a", "7")
    expect(itemKeys()).not.toContain("reply:member-a/7")
    // 标已读不打开会话。
    expect(useCoworkTeamStore.getState().viewing).toBeNull()

    api.teamSharedSeen.mockClear()
    api.teamCommentsSeen.mockClear()
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }))
    // 全部标已读只发一个 inbox_seen（#2986 第 6 行），不再一条一条发。
    expect(api.teamInboxSeen).toHaveBeenCalledTimes(1)
    expect(api.teamInboxSeen).toHaveBeenCalledWith({
      comments: [{ owner: "member-c", id: "42" }],
      shares: [{ owner: "member-b", id: "11" }],
      notices: ["n1"],
    })
    expect(api.teamSharedSeen).not.toHaveBeenCalled()
    expect(api.teamCommentsSeen).not.toHaveBeenCalled()
    expect(api.teamGroupNoticeDismiss).not.toHaveBeenCalled()
    await waitFor(() => expect(itemKeys()).toEqual([]))
    expect(teamInboxUnread(useCoworkTeamStore.getState().summary)).toBe(0)
    expect(useOwnCommentsStore.getState().openFor).toBeNull()
  })

  it("全部标已读用 inbox_seen 回来的 summary 刷新收件箱（标的时候别人刚写的那条还在）", async () => {
    const after: CoworkTeamSummary = {
      sharedNew: 0,
      commentUnread: {
        total: 1,
        sessions: [
          {
            owner: "member-a",
            ownerLabel: "小王",
            id: "7",
            title: "Their session",
            mine: false,
            count: 1,
          },
        ],
      },
      groupNotices: [],
    }
    api.teamInboxSeen.mockResolvedValue({ skipped: 0, summary: after })
    makeAvailable()
    renderInbox()
    await openInbox()
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }))
    await waitFor(() =>
      expect(useCoworkTeamStore.getState().summary).toEqual(after)
    )
    await waitFor(() => expect(itemKeys()).toEqual(["reply:member-a/7"]))
    expect(teamInboxUnread(useCoworkTeamStore.getState().summary)).toBe(1)
    // 这是自己标完拿回来的，不再重拉分享列表。
    expect(api.teamShared).toHaveBeenCalledTimes(1)
  })

  it("老控制面不认 inbox_seen（400 不认识的操作）：退回一条一条标", async () => {
    api.teamInboxSeen.mockRejectedValue({
      error: { code: "invalid", message: "不认识的操作：inbox_seen" },
    })
    makeAvailable()
    renderInbox()
    await openInbox()
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }))
    expect(api.teamInboxSeen).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(api.teamGroupNoticeDismiss).toHaveBeenCalledWith("n1")
    )
    expect(api.teamSharedSeen).toHaveBeenCalledTimes(1)
    expect(api.teamSharedSeen).toHaveBeenCalledWith("member-b", "11")
    expect(api.teamCommentsSeen).toHaveBeenCalledTimes(2)
    expect(api.teamCommentsSeen).toHaveBeenCalledWith("member-c", "42")
    expect(api.teamCommentsSeen).toHaveBeenCalledWith("member-a", "7")
    expect(api.teamGroupNoticeDismiss).toHaveBeenCalledTimes(1)
    // 本地的数字只减一次，不会减成负的。
    expect(useCoworkTeamStore.getState().summary?.sharedNew).toBe(0)
    expect(teamInboxUnread(useCoworkTeamStore.getState().summary)).toBe(0)
    expect(itemKeys()).toEqual([])
  })

  it("inbox_seen 别的失败（比如断网）不退回逐条做", async () => {
    api.teamInboxSeen.mockRejectedValue(new Error("network down"))
    makeAvailable()
    renderInbox()
    await openInbox()
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(api.teamSharedSeen).not.toHaveBeenCalled()
    expect(api.teamCommentsSeen).not.toHaveBeenCalled()
    expect(api.teamGroupNoticeDismiss).not.toHaveBeenCalled()
  })

  it("分享列表还在加载时，全部标已读也把新分享标掉", async () => {
    makeAvailable({
      sharedNew: 1,
      commentUnread: { total: 0, sessions: [] },
      groupNotices: [],
    })
    // 打开时那一次一直不回来；全部标已读时现拉的那一次才回来。
    api.teamShared
      .mockReset()
      .mockReturnValueOnce(new Promise<TeamSharedItem[]>(() => {}))
      .mockResolvedValue(SHARED)
    renderInbox()
    fireEvent.click(inboxButton())
    const markAll = screen.getByRole("button", { name: "Mark all read" })
    expect(markAll).not.toBeDisabled()
    fireEvent.click(markAll)
    await waitFor(() =>
      expect(api.teamSharedSeen).toHaveBeenCalledWith("member-b", "11")
    )
    expect(api.teamSharedSeen).toHaveBeenCalledTimes(1)
    expect(useCoworkTeamStore.getState().summary?.sharedNew).toBe(0)
    expect(itemKeys()).toEqual([])
  })

  it("分享列表加载失败时，全部标已读重新拉一次再把新分享标掉", async () => {
    makeAvailable()
    api.teamShared
      .mockReset()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue(SHARED)
    renderInbox()
    fireEvent.click(inboxButton())
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy()
    )
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }))
    // 手上没有分享列表：留言和进组提示先一次标掉，分享现拉回来再标。
    expect(api.teamInboxSeen).toHaveBeenCalledWith({
      comments: [
        { owner: "member-c", id: "42" },
        { owner: "member-a", id: "7" },
      ],
      shares: [],
      notices: ["n1"],
    })
    await waitFor(() =>
      expect(api.teamSharedSeen).toHaveBeenCalledWith("member-b", "11")
    )
    await waitFor(() => expect(itemKeys()).toEqual([]))
    expect(teamInboxUnread(useCoworkTeamStore.getState().summary)).toBe(0)
  })

  // 分享列表没拉到时全部标已读：现拉分享和 inbox_seen 同时在路上。服务器回来的
  // summary 还数着没标的新分享（inbox_seen 里没有它们），不能拿它顶掉现拉的补标，
  // 也不能把本地减掉的新分享数盖回去。
  const AFTER_WITH_SHARE: CoworkTeamSummary = {
    sharedNew: 1,
    commentUnread: { total: 0, sessions: [] },
    groupNotices: [],
  }

  it("分享列表加载失败时全部标已读：inbox_seen 先回来（还数着新分享），现拉的补标照样做完", async () => {
    makeAvailable()
    let resolveList: (list: TeamSharedItem[]) => void = () => {}
    api.teamShared
      .mockReset()
      .mockRejectedValueOnce(new Error("boom"))
      .mockReturnValueOnce(
        new Promise<TeamSharedItem[]>((r) => {
          resolveList = r
        })
      )
      .mockResolvedValue(SHARED)
    api.teamInboxSeen.mockResolvedValue({
      skipped: 0,
      summary: AFTER_WITH_SHARE,
    })
    renderInbox()
    fireEvent.click(inboxButton())
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy()
    )
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }))
    await waitFor(() => expect(api.teamInboxSeen).toHaveBeenCalledTimes(1))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    // 现拉的那次还在路上，不再拉第三次把它顶掉。
    expect(api.teamShared).toHaveBeenCalledTimes(2)
    await act(async () => {
      resolveList(SHARED)
    })
    await waitFor(() =>
      expect(api.teamSharedSeen).toHaveBeenCalledWith("member-b", "11")
    )
    expect(useCoworkTeamStore.getState().summary?.sharedNew).toBe(0)
    expect(itemKeys()).toEqual([])
  })

  it("分享列表加载失败时全部标已读：现拉的补标先做完，晚回来的 summary 不把新分享数盖回去", async () => {
    makeAvailable()
    let resolveSeen: (r: {
      skipped: number
      summary: CoworkTeamSummary | null
    }) => void = () => {}
    api.teamShared
      .mockReset()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue(SHARED)
    api.teamInboxSeen.mockReturnValue(
      new Promise((r) => {
        resolveSeen = r
      })
    )
    renderInbox()
    fireEvent.click(inboxButton())
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy()
    )
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }))
    await waitFor(() =>
      expect(api.teamSharedSeen).toHaveBeenCalledWith("member-b", "11")
    )
    expect(useCoworkTeamStore.getState().summary?.sharedNew).toBe(0)
    await act(async () => {
      resolveSeen({ skipped: 0, summary: AFTER_WITH_SHARE })
    })
    expect(useCoworkTeamStore.getState().summary?.sharedNew).toBe(0)
    expect(teamInboxUnread(useCoworkTeamStore.getState().summary)).toBe(0)
    expect(itemKeys()).toEqual([])
    expect(api.teamShared).toHaveBeenCalledTimes(2)
  })
})

describe("留言卡片显示谁说了什么（#2986 第 5 行）", () => {
  const WITH_LAST: CoworkTeamSummary = {
    sharedNew: 0,
    commentUnread: {
      total: 2,
      sessions: [
        {
          owner: "member-a",
          ownerLabel: "小王",
          id: "7",
          title: "Their session",
          mine: false,
          count: 2,
          lastId: 15,
          lastAuthorLabel: "Eve",
          excerpt: "see <b>this</b> **now**",
        },
      ],
    },
    groupNotices: [],
  }

  it("有最新一条时卡片显示「谁：开头一句」（纯文字），单条标已读带上它的 id", async () => {
    makeAvailable(WITH_LAST)
    renderInbox()
    fireEvent.click(inboxButton())
    await waitFor(() => expect(itemKeys()).toContain("reply:member-a/7"))
    const card = inboxItem("reply:member-a/7")
    expect(card.textContent).toContain("Eve: see <b>this</b> **now**")
    expect(card.querySelector("b")).toBeNull()
    expect(card.querySelector("strong")).toBeNull()
    fireEvent.click(card.querySelector<HTMLElement>("[data-inbox-mark-read]")!)
    expect(api.teamCommentsSeen).toHaveBeenCalledWith("member-a", "7", 15)
  })

  it("全部标已读：留言带上卡片上那条的 id", async () => {
    makeAvailable(WITH_LAST)
    renderInbox()
    fireEvent.click(inboxButton())
    await waitFor(() => expect(itemKeys()).toContain("share:member-b/11"))
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }))
    expect(api.teamInboxSeen).toHaveBeenCalledTimes(1)
    expect(api.teamInboxSeen).toHaveBeenCalledWith({
      comments: [{ owner: "member-a", id: "7", upTo: 15 }],
      shares: [{ owner: "member-b", id: "11" }],
      notices: [],
    })
  })

  it("中文用全角冒号", async () => {
    makeAvailable(WITH_LAST)
    render(
      <NextIntlClientProvider locale="zh-CN" messages={zhCNMessages}>
        <TeamInbox />
      </NextIntlClientProvider>
    )
    fireEvent.click(inboxButton())
    await waitFor(() => expect(itemKeys()).toContain("reply:member-a/7"))
    expect(inboxItem("reply:member-a/7").textContent).toContain(
      "Eve：see <b>this</b> **now**"
    )
  })

  it("老控制面没有这些字段：照旧只显示条数，标已读不带 upTo", async () => {
    makeAvailable()
    renderInbox()
    await openInbox()
    const card = inboxItem("reply:member-a/7")
    expect(card.querySelector("[data-inbox-excerpt]")).toBeNull()
    fireEvent.click(card.querySelector<HTMLElement>("[data-inbox-mark-read]")!)
    expect(api.teamCommentsSeen).toHaveBeenCalledTimes(1)
    expect(api.teamCommentsSeen.mock.calls[0]).toEqual(["member-a", "7"])
  })
})

describe("回复条目和访问来源（第 3 次返工）", () => {
  it("查访问来源期间切到了自己的会话：回来后不再盖上只读视图", async () => {
    const resolvers: ((v: unknown) => void)[] = []
    const resolveView = (v: unknown) => resolvers.forEach((r) => r(v))
    api.teamView.mockImplementation(
      () => new Promise((resolve) => resolvers.push(resolve))
    )
    makeAvailable(SUMMARY, [
      { id: "g1", name: "Backend" },
      { id: "g2", name: "Frontend" },
    ])
    renderInbox()
    await openInbox()
    fireEvent.click(
      inboxItem("reply:member-a/7").querySelector<HTMLElement>(
        "[data-inbox-open]"
      )!
    )
    // 查各组成员还没回来，用户在侧栏点了自己的会话。
    const own = document.createElement("div")
    own.setAttribute("data-conversation-id", "42")
    document.body.appendChild(own)
    fireEvent.pointerDown(own)
    own.remove()
    await act(async () => {
      resolveView({ id: "g", name: "x", since: "", members: [] })
      await Promise.resolve()
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(useCoworkTeamStore.getState().viewing).toBeNull()
  })

  it("查访问来源期间切了标签：回来后不再盖上只读视图", async () => {
    const resolvers: ((v: unknown) => void)[] = []
    const resolveView = (v: unknown) => resolvers.forEach((r) => r(v))
    api.teamView.mockImplementation(
      () => new Promise((resolve) => resolvers.push(resolve))
    )
    makeAvailable(SUMMARY, [
      { id: "g1", name: "Backend" },
      { id: "g2", name: "Frontend" },
    ])
    renderInbox()
    await openInbox()
    fireEvent.click(
      inboxItem("reply:member-a/7").querySelector<HTMLElement>(
        "[data-inbox-open]"
      )!
    )
    act(() => {
      useTabStore.setState({ activeTabId: "some-other-tab" })
    })
    await act(async () => {
      resolveView({ id: "g", name: "x", since: "", members: [] })
      await Promise.resolve()
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(useCoworkTeamStore.getState().viewing).toBeNull()
  })

  it("分享列表查不到、我又是组长：不确定对方在我组里时按分享来的写", async () => {
    api.teamShared.mockReset().mockRejectedValue(new Error("boom"))
    const via = await resolveReplyVia({ owner: "member-a", id: "7" }, null, [
      { id: "g1", name: "Backend" },
    ])
    expect(via).toEqual({ kind: "shared" })
  })

  it("分享列表查不到、查得到对方在我当组长的组里：按组长身份写", async () => {
    api.teamShared.mockReset().mockRejectedValue(new Error("boom"))
    api.teamView.mockResolvedValue({
      id: "g1",
      name: "Backend",
      since: "",
      members: [
        {
          name: "member-a",
          label: "小王",
          running: 0,
          waiting: 0,
          sessions: [],
        },
      ],
    })
    const via = await resolveReplyVia({ owner: "member-a", id: "7" }, null, [
      { id: "g1", name: "Backend" },
    ])
    expect(via).toEqual({ kind: "leader", groupName: "Backend" })
  })
})

describe("重新打开收件箱时的旧分享列表（第 4 次返工）", () => {
  const NO_SHARES: CoworkTeamSummary = {
    sharedNew: 0,
    commentUnread: { total: 0, sessions: [] },
    groupNotices: [],
  }

  async function openThenClose() {
    fireEvent.click(inboxButton())
    await waitFor(() => expect(api.teamShared).toHaveBeenCalledTimes(1))
    await act(async () => {
      await Promise.resolve()
    })
    fireEvent.click(inboxButton())
    await waitFor(() =>
      expect(document.querySelector("[data-team-inbox]")).toBeNull()
    )
  }

  it("关着期间来了新分享，重新打开、新列表回来前全部标已读：也把新分享标掉", async () => {
    makeAvailable(NO_SHARES)
    api.teamShared.mockReset().mockResolvedValueOnce([SHARED[0]])
    renderInbox()
    await openThenClose()
    // 关着期间来了一条新分享。
    act(() => {
      useCoworkTeamStore.getState().setSummary({ ...NO_SHARES, sharedNew: 1 })
    })
    // 重新打开时那一次一直不回来；全部标已读时现拉的那一次才回来。
    api.teamShared
      .mockReturnValueOnce(new Promise<TeamSharedItem[]>(() => {}))
      .mockResolvedValue(SHARED)
    fireEvent.click(inboxButton())
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }))
    await waitFor(() =>
      expect(api.teamSharedSeen).toHaveBeenCalledWith("member-b", "11")
    )
    expect(useCoworkTeamStore.getState().summary?.sharedNew).toBe(0)
  })

  it("旧列表里的分享已在别处看过、关着期间又来一条新分享：全部标已读也把新的标掉", async () => {
    makeAvailable({ ...NO_SHARES, sharedNew: 1 })
    // 第一次打开时 11 还是新的。
    api.teamShared.mockReset().mockResolvedValueOnce(SHARED)
    renderInbox()
    await openThenClose()
    // 关着期间 11 在别处看过了，又来了一条新分享 12：数字还是 1。
    act(() => {
      useCoworkTeamStore.getState().setSummary({ ...NO_SHARES, sharedNew: 1 })
    })
    const fresh = item({ owner: "member-d", id: "12", isNew: true })
    api.teamShared
      .mockReturnValueOnce(new Promise<TeamSharedItem[]>(() => {}))
      .mockResolvedValue([{ ...SHARED[1], isNew: false }, fresh])
    fireEvent.click(inboxButton())
    // 新列表回来前手上还是旧的，里面有已经看过的 11。
    await waitFor(() => expect(itemKeys()).toContain("share:member-b/11"))
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }))
    await waitFor(() =>
      expect(api.teamSharedSeen).toHaveBeenCalledWith("member-d", "12")
    )
    expect(useCoworkTeamStore.getState().summary?.sharedNew).toBe(0)
  })

  it("关着期间同事分享了会话又回复，重新打开、新列表回来前点回复：按分享来的写", async () => {
    makeAvailable(NO_SHARES, [{ id: "g1", name: "Backend" }])
    api.teamShared.mockReset().mockResolvedValueOnce([])
    renderInbox()
    await openThenClose()
    act(() => {
      useCoworkTeamStore.getState().setSummary(SUMMARY)
    })
    api.teamShared
      .mockReturnValueOnce(new Promise<TeamSharedItem[]>(() => {}))
      .mockResolvedValue([
        ...SHARED,
        item({ id: "7", title: "Their session", isNew: false }),
      ])
    fireEvent.click(inboxButton())
    fireEvent.click(
      inboxItem("reply:member-a/7").querySelector<HTMLElement>(
        "[data-inbox-open]"
      )!
    )
    await waitFor(() =>
      expect(useCoworkTeamStore.getState().viewing?.via).toEqual({
        kind: "shared",
      })
    )
  })
})

describe("waitForOwnConversation", () => {
  const conv = {
    id: 42,
    folder_id: 3,
    agent_type: "claude_code",
  } as unknown as DbConversationSummary
  const initial = useAppWorkspaceStore.getState()

  afterEach(() => {
    useAppWorkspaceStore.setState({
      conversations: initial.conversations,
      conversationsLoaded: initial.conversationsLoaded,
      conversationsLoading: initial.conversationsLoading,
      refreshConversations: initial.refreshConversations,
    })
  })

  it("会话列表还在首次加载：等列表回来再给出那个会话", async () => {
    useAppWorkspaceStore.setState({
      conversations: [],
      conversationsLoaded: false,
      conversationsLoading: true,
    })
    const pending = waitForOwnConversation(42)
    act(() => {
      useAppWorkspaceStore.setState({
        conversations: [conv],
        conversationsLoaded: true,
        conversationsLoading: false,
      })
    })
    await expect(pending).resolves.toBe(conv)
  })

  it("列表已加载但没有这个会话：刷新一次再找", async () => {
    const refresh = vi.fn(async () => {
      useAppWorkspaceStore.setState({ conversationsLoading: true })
      await Promise.resolve()
      useAppWorkspaceStore.setState({
        conversations: [conv],
        conversationsLoading: false,
      })
    })
    useAppWorkspaceStore.setState({
      conversations: [],
      conversationsLoaded: true,
      conversationsLoading: false,
      refreshConversations: refresh,
    })
    await expect(waitForOwnConversation(42)).resolves.toBe(conv)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("刷新后还是没有：给 null，不一直等", async () => {
    const refresh = vi.fn(async () => {
      useAppWorkspaceStore.setState({ conversationsLoading: true })
      await Promise.resolve()
      useAppWorkspaceStore.setState({ conversationsLoading: false })
    })
    useAppWorkspaceStore.setState({
      conversations: [],
      conversationsLoaded: true,
      conversationsLoading: false,
      refreshConversations: refresh,
    })
    await expect(waitForOwnConversation(42)).resolves.toBeNull()
  })

  it("等的时候用户切到了别的标签：给 null，不再抢着切过去", async () => {
    useAppWorkspaceStore.setState({
      conversations: [],
      conversationsLoaded: false,
      conversationsLoading: true,
    })
    const pending = waitForOwnConversation(42)
    act(() => {
      useTabStore.setState({ activeTabId: "elsewhere" })
      useAppWorkspaceStore.setState({
        conversations: [conv],
        conversationsLoaded: true,
        conversationsLoading: false,
      })
    })
    await expect(pending).resolves.toBeNull()
  })
})

describe("进组邀请（#2591）", () => {
  const WITH_INVITE: CoworkTeamSummary = {
    ...SUMMARY,
    groupInvites: [{ id: "5", groupName: "研发组", leaders: ["Alice"] }],
  }

  it("邀请算进未读数，收件箱里写明组长能看到全部会话，带接受、拒绝按钮", async () => {
    makeAvailable(WITH_INVITE)
    renderInbox()
    expect(
      inboxButton().querySelector("[data-team-inbox-count]")?.textContent
    ).toBe("8")
    await openInbox()
    const entry = inboxItem("invite:5")
    expect(entry.textContent).toContain("研发组")
    expect(entry.textContent).toContain("Alice")
    expect(entry.textContent).toContain("including ones from before you join")
    expect(
      Array.from(entry.querySelectorAll("button")).map((b) => b.textContent)
    ).toEqual(["Accept", "Decline"])
    // 筛「组」也看得到
    fireEvent.click(screen.getByRole("button", { name: "Groups" }))
    expect(itemKeys()).toContain("invite:5")
  })

  it("点接受调 group_invite_accept，成功后这条消失并马上重拉 summary", async () => {
    makeAvailable(WITH_INVITE)
    renderInbox()
    await openInbox()
    fireEvent.click(
      Array.from(inboxItem("invite:5").querySelectorAll("button")).find(
        (b) => b.textContent === "Accept"
      )!
    )
    expect(api.teamGroupInviteAccept).toHaveBeenCalledWith("5")
    await waitFor(() => expect(itemKeys()).not.toContain("invite:5"))
    expect(useCoworkTeamStore.getState().summary?.groupInvites).toEqual([])
    expect(api.refreshCoworkTeamSummary).toHaveBeenCalled()
  })

  it("点拒绝调 group_invite_decline", async () => {
    makeAvailable(WITH_INVITE)
    renderInbox()
    await openInbox()
    fireEvent.click(
      Array.from(inboxItem("invite:5").querySelectorAll("button")).find(
        (b) => b.textContent === "Decline"
      )!
    )
    expect(api.teamGroupInviteDecline).toHaveBeenCalledWith("5")
    expect(api.teamGroupInviteAccept).not.toHaveBeenCalled()
    await waitFor(() => expect(itemKeys()).not.toContain("invite:5"))
  })

  it("接受失败：邀请留在原处，写出没成功，按钮还能再点", async () => {
    api.teamGroupInviteAccept.mockRejectedValue(new Error("boom"))
    makeAvailable(WITH_INVITE)
    renderInbox()
    await openInbox()
    const accept = () =>
      Array.from(inboxItem("invite:5").querySelectorAll("button")).find(
        (b) => b.textContent === "Accept"
      )!
    fireEvent.click(accept())
    await waitFor(() =>
      expect(inboxItem("invite:5").textContent).toContain("boom")
    )
    expect(useCoworkTeamStore.getState().summary?.groupInvites).toHaveLength(1)
    expect(accept().disabled).toBe(false)
  })

  it("全部标已读不替人接受或拒绝邀请", async () => {
    makeAvailable(WITH_INVITE)
    renderInbox()
    await openInbox()
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }))
    expect(api.teamGroupInviteAccept).not.toHaveBeenCalled()
    expect(api.teamGroupInviteDecline).not.toHaveBeenCalled()
    expect(itemKeys()).toContain("invite:5")
  })
})
