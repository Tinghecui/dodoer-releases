import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import zhCNMessages from "@/i18n/messages/zh-CN.json"
import zhTWMessages from "@/i18n/messages/zh-TW.json"
import { coworkText } from "@/lib/cowork/i18n"
import { MOBILE_LAYOUT_QUERY } from "@/lib/in-page-navigation"
import type {
  CoworkTeamSummary,
  TeamHandoffItem,
  TeamProjectInvite,
  TeamSharedItem,
} from "@/lib/cowork/team"
import type { DbConversationSummary } from "@/lib/types"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { teamInboxMode, useCoworkTeamStore } from "@/stores/cowork-team-store"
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
  teamProjectInviteAccept: vi.fn<(project: string) => Promise<void>>(),
  teamProjectInviteDecline: vi.fn<(project: string) => Promise<void>>(),
  teamHandoffs: vi.fn<() => Promise<TeamHandoffItem[]>>(),
  openUrl: vi.fn<(url: string) => Promise<void>>(),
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
    teamProjectInviteAccept: api.teamProjectInviteAccept,
    teamProjectInviteDecline: api.teamProjectInviteDecline,
    teamHandoffs: api.teamHandoffs,
    teamInboxSeen: api.teamInboxSeen,
  }
})
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  openUrl: api.openUrl,
}))
// 团队功能不可用时一个请求都不能发：命令层也盯着。
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: api.call }),
  isDesktop: () => false,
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
  api.teamProjectInviteAccept.mockReset().mockResolvedValue(undefined)
  api.teamProjectInviteDecline.mockReset().mockResolvedValue(undefined)
  api.teamHandoffs.mockReset().mockResolvedValue([])
  api.openUrl.mockReset().mockResolvedValue(undefined)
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

// 控制面的 INBOX_SEEN_MAX = 100（control/src/core/service/team.ts 的 inbox_seen）：
// 留言、分享、进组提示每类各最多 100 条，哪一类超过都整个请求回 400 `invalid`、
// 一条都不标。下面的假控制面照着做：按到达的顺序标，回标完那一刻的 summary。
describe("全部标已读超过控制面一次的上限（inbox_seen 每类最多 100 条）", () => {
  const LIMIT = 100
  type SeenRequest = {
    comments: { owner: string; id: string; upTo?: number }[]
    shares: { owner: string; id: string }[]
    notices: string[]
  }

  function fakeControl(size: {
    comments?: number
    shares?: number
    notices?: number
  }) {
    // 每个会话还没看过的留言号；分享、进组提示记还没看过的。
    const comments = new Map<string, number[]>()
    for (let i = 1; i <= (size.comments ?? 0); i++)
      comments.set(String(i), [i * 1000])
    const shares = new Set<string>()
    for (let i = 1; i <= (size.shares ?? 0); i++) shares.add(`s${i}`)
    const notices = new Set<string>()
    for (let i = 1; i <= (size.notices ?? 0); i++) notices.add(`n${i}`)

    const summary = (): CoworkTeamSummary => {
      const sessions = [...comments]
        .filter(([, unread]) => unread.length > 0)
        .map(([id, unread]) => ({
          owner: "member-a",
          ownerLabel: "小王",
          id,
          title: `Session ${id}`,
          mine: false,
          count: unread.length,
          lastId: Math.max(...unread),
        }))
      return {
        sharedNew: shares.size,
        commentUnread: {
          total: sessions.reduce((n, s) => n + s.count, 0),
          sessions,
        },
        groupNotices: [...notices].map((id) => ({
          id,
          groupName: `Group ${id}`,
          leaders: [],
        })),
      }
    }
    const control = {
      requests: [] as SeenRequest[],
      /** 第几次请求（从 1 数）怎么处理：抛错就是这一批失败，一条都没标。 */
      before: (() => {}) as (n: number) => void,
      summary,
      newComment: (id: string, commentId: number) =>
        comments.get(id)!.push(commentId),
    }
    api.teamShared.mockImplementation(async () =>
      [...shares].map((id) =>
        item({ owner: "member-b", id, title: `Share ${id}`, isNew: true })
      )
    )
    api.teamInboxSeen.mockImplementation(async (req: SeenRequest) => {
      control.requests.push(req)
      control.before(control.requests.length)
      for (const kind of ["comments", "shares", "notices"] as const)
        if (req[kind].length > LIMIT)
          throw {
            error: {
              code: "invalid",
              message: `${kind} 要是不超过 ${LIMIT} 项的列表`,
            },
          }
      for (const c of req.comments)
        comments.set(
          c.id,
          comments.get(c.id)!.filter((x) => x > (c.upTo ?? Infinity))
        )
      for (const x of req.shares) shares.delete(x.id)
      for (const n of req.notices) notices.delete(n)
      return { skipped: 0, summary: summary() }
    })
    return control
  }

  const sizes = (r: SeenRequest) => [
    r.comments.length,
    r.shares.length,
    r.notices.length,
  ]
  const unread = () =>
    teamInboxUnread(useCoworkTeamStore.getState().summary) ?? 0
  const markAll = () =>
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }))
  /** 让几批请求都跑完。 */
  const drain = () =>
    act(async () => {
      for (let i = 0; i < 40; i++) await Promise.resolve()
    })
  const expectNoSingles = () => {
    expect(api.teamCommentsSeen).not.toHaveBeenCalled()
    expect(api.teamSharedSeen).not.toHaveBeenCalled()
    expect(api.teamGroupNoticeDismiss).not.toHaveBeenCalled()
  }

  async function open(control: ReturnType<typeof fakeControl>, cards: number) {
    makeAvailable(control.summary())
    renderInbox()
    fireEvent.click(inboxButton())
    await waitFor(() => expect(itemKeys()).toHaveLength(cards))
  }

  it("每类正好 100 条：只发一次，全在里面", async () => {
    const control = fakeControl({ comments: 100, shares: 100, notices: 100 })
    await open(control, 300)
    markAll()
    await drain()
    expect(control.requests.map(sizes)).toEqual([[100, 100, 100]])
    expect(unread()).toBe(0)
    expect(itemKeys()).toEqual([])
    expectNoSingles()
  })

  it("101 条留言：分两批发，服务器上全标掉，一条都不冒出来", async () => {
    const control = fakeControl({ comments: 101 })
    await open(control, 101)
    markAll()
    expect(itemKeys()).toEqual([])
    await drain()
    expect(control.requests.map(sizes)).toEqual([
      [100, 0, 0],
      [1, 0, 0],
    ])
    expect(control.summary().commentUnread.total).toBe(0)
    expect(unread()).toBe(0)
    expect(itemKeys()).toEqual([])
    expectNoSingles()
  })

  it("250 条留言、120 条分享、1 条进组提示：分三批，每类都不超过上限；前几批的 summary 还数着没发的，未读数不跳回去", async () => {
    const control = fakeControl({ comments: 250, shares: 120, notices: 1 })
    await open(control, 371)
    markAll()
    const seen: number[] = [unread()]
    const stop = useCoworkTeamStore.subscribe(() => seen.push(unread()))
    await drain()
    stop()
    expect(control.requests.map(sizes)).toEqual([
      [100, 100, 1],
      [100, 20, 0],
      [50, 0, 0],
    ])
    expect(new Set(seen)).toEqual(new Set([0]))
    expect(itemKeys()).toEqual([])
    expectNoSingles()
  })

  it("中间一批失败：那 100 条回到未读，前后两批照样标掉；再点一次只补发这 100 条", async () => {
    const control = fakeControl({ comments: 250 })
    control.before = (n) => {
      if (n === 2) throw { error: { code: "internal", message: "boom" } }
    }
    await open(control, 250)
    markAll()
    await drain()
    expect(control.requests.map(sizes)).toEqual([
      [100, 0, 0],
      [100, 0, 0],
      [50, 0, 0],
    ])
    expect(unread()).toBe(100)
    const failed = control.requests[1].comments.map((c) => c.id)
    expect(itemKeys()).toEqual(failed.map((id) => `reply:member-a/${id}`))
    markAll()
    await drain()
    expect(control.requests).toHaveLength(4)
    expect(control.requests[3].comments.map((c) => c.id)).toEqual(failed)
    expect(unread()).toBe(0)
    expectNoSingles()
  })

  it("最后一批失败：前面标掉的不回来，失败的分享连卡片带数字回到未读", async () => {
    const control = fakeControl({ shares: 120 })
    control.before = (n) => {
      if (n === 2) throw new TypeError("Failed to fetch")
    }
    await open(control, 120)
    markAll()
    await drain()
    expect(control.requests.map(sizes)).toEqual([
      [0, 100, 0],
      [0, 20, 0],
    ])
    expect(unread()).toBe(20)
    await waitFor(() =>
      expect(itemKeys().sort()).toEqual(
        control.requests[1].shares.map((x) => `share:member-b/${x.id}`).sort()
      )
    )
  })

  it("一批都没标成（断网）：卡片和未读数马上全部回来，不假装标成了；网络好了再点能标掉", async () => {
    const control = fakeControl({ comments: 101, shares: 2, notices: 1 })
    let offline = true
    control.before = () => {
      if (offline) throw new TypeError("Failed to fetch")
    }
    await open(control, 104)
    const keys = itemKeys()
    markAll()
    expect(unread()).toBe(0)
    await drain()
    expect(unread()).toBe(104)
    expect(itemKeys().sort()).toEqual([...keys].sort())
    // 分享列表没有重拉：断着网也要能把卡片放回来。
    expect(api.teamShared).toHaveBeenCalledTimes(1)
    offline = false
    markAll()
    await drain()
    expect(unread()).toBe(0)
    expect(control.summary().commentUnread.total).toBe(0)
  })

  it("失败之前轮询已经带回来过：卡片不重复，未读数以再问一次服务器的为准，不加两遍", async () => {
    const control = fakeControl({ comments: 3, shares: 2, notices: 1 })
    const poll = () =>
      useCoworkTeamStore.getState().setSummary(control.summary())
    api.refreshCoworkTeamSummary.mockImplementation(async () => {
      poll()
      return true
    })
    control.before = () => {
      poll()
      throw { error: { code: "internal", message: "boom" } }
    }
    await open(control, 6)
    markAll()
    await drain()
    expect(control.requests).toHaveLength(1)
    expect(unread()).toBe(6)
    await waitFor(() => expect(itemKeys()).toHaveLength(6))
    expect(new Set(itemKeys()).size).toBe(6)
  })

  it("失败之前轮询已经带回来过、再问服务器也没问到：留言和进组提示不重复", async () => {
    const control = fakeControl({ comments: 3, notices: 1 })
    control.before = () => {
      useCoworkTeamStore.getState().setSummary(control.summary())
      throw new TypeError("Failed to fetch")
    }
    await open(control, 4)
    markAll()
    await drain()
    expect(unread()).toBe(4)
    expect(itemKeys()).toHaveLength(4)
  })

  it("一批失败时不等后面几批：这一批马上回到未读", async () => {
    const control = fakeControl({ comments: 101 })
    let release: () => void = () => {}
    const real = api.teamInboxSeen.getMockImplementation()!
    api.teamInboxSeen.mockImplementation(async (req: SeenRequest) => {
      if (control.requests.length === 1)
        await new Promise<void>((r) => (release = r))
      return real(req)
    })
    control.before = (n) => {
      if (n === 1) throw new TypeError("Failed to fetch")
    }
    await open(control, 101)
    markAll()
    await drain()
    expect(api.teamInboxSeen).toHaveBeenCalledTimes(2)
    expect(unread()).toBe(100)
    await act(async () => release())
    await drain()
    expect(unread()).toBe(100)
  })

  it("标的途中来的新留言：后面的批次只标到点的时候卡片上那条，新的还算未读", async () => {
    const control = fakeControl({ comments: 101 })
    control.before = (n) => {
      // 第一批到了服务器以后，第 1 个（已经标过）和第 101 个（还没发）会话都来了新留言
      if (n !== 2) return
      control.newComment("1", 1001)
      control.newComment("101", 101_001)
    }
    await open(control, 101)
    markAll()
    await drain()
    expect(control.requests[1].comments).toEqual([
      { owner: "member-a", id: "101", upTo: 101_000 },
    ])
    expect(itemKeys()).toEqual(["reply:member-a/1", "reply:member-a/101"])
    expect(unread()).toBe(2)
  })

  it("老控制面不认 inbox_seen：第一批就退回逐条，101 条各标一次，不再发第二批", async () => {
    const control = fakeControl({ comments: 101, notices: 1 })
    control.before = () => {
      throw { error: { code: "invalid", message: "不认识的操作：inbox_seen" } }
    }
    await open(control, 102)
    markAll()
    await drain()
    expect(control.requests).toHaveLength(1)
    expect(api.teamCommentsSeen).toHaveBeenCalledTimes(101)
    expect(api.teamCommentsSeen).toHaveBeenLastCalledWith(
      "member-a",
      "101",
      101_000
    )
    expect(api.teamGroupNoticeDismiss).toHaveBeenCalledTimes(1)
    expect(unread()).toBe(0)
    expect(itemKeys()).toEqual([])
  })

  it("两批之间换到只收邀请：后面的不再发，这一档的 summary 不动", async () => {
    const control = fakeControl({ comments: 101 })
    const invites: CoworkTeamSummary = {
      sharedNew: 0,
      commentUnread: { total: 0, sessions: [] },
      groupNotices: [],
      groupInvites: [{ id: "g9", groupName: "Platform", leaders: [] }],
    }
    control.before = () => {
      const store = useCoworkTeamStore.getState()
      store.setStatus(
        {
          ...store.status!,
          enabled: false,
          capabilities: ["project_invites"],
        },
        { reason: "disabled" }
      )
      store.setSummary(invites)
    }
    await open(control, 101)
    markAll()
    await drain()
    expect(control.requests).toHaveLength(1)
    expect(useCoworkTeamStore.getState().summary).toBe(invites)
  })
})

describe("全部标已读回来以后（#2986 第 6 行）", () => {
  it("标的途中别人又分享了一条：刚标的分享不再占着「标记中」，采用服务器的新分享数并重拉分享列表", async () => {
    api.teamInboxSeen.mockResolvedValue({
      skipped: 0,
      summary: {
        sharedNew: 1,
        commentUnread: { total: 0, sessions: [] },
        groupNotices: [],
      },
    })
    makeAvailable()
    renderInbox()
    await openInbox()
    api.teamShared.mockResolvedValue([
      item({ owner: "member-b", id: "12", title: "Just shared", isNew: true }),
    ])
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }))
    await waitFor(() => expect(itemKeys()).toEqual(["share:member-b/12"]))
    expect(useCoworkTeamStore.getState().summary?.sharedNew).toBe(1)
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

describe("项目邀请和「交给我的」（抢先版 G）", () => {
  const INVITE: TeamProjectInvite = {
    project: "web-app",
    owner: "member-b",
    ownerLabel: "Lee",
    by: "member-a",
    byLabel: "小王",
    at: "2026-12-15T08:00:00Z",
  }
  const HANDOFF: TeamHandoffItem = {
    project: "api",
    ownerLabel: "Lee",
    at: "2026-12-15T09:00:00Z",
    sharedByLabel: null,
    sharedAt: null,
    handoffs: [
      {
        from: "member-a",
        fromLabel: "小王",
        at: "2026-12-15T09:00:00Z",
        doc: "handoff.md",
      },
    ],
  }
  const WITH_PROJECT: CoworkTeamSummary = {
    ...SUMMARY,
    projectInvites: [INVITE],
  }
  const CAPS = ["ai_accounts", "project_invites"]

  /** 探测写进来的 status：`enabled` 为假时是分享总开关关着。 */
  function signIn(
    enabled: boolean,
    summary?: CoworkTeamSummary,
    capabilities: string[] = CAPS
  ) {
    act(() => {
      useCoworkTeamStore.getState().setStatus(
        {
          applicable: true,
          enabled,
          me: { name: "member-c", label: "丙" },
          leaderOf: [],
          portalUrl: "https://portal.example.com/",
          admin: false,
          capabilities,
        },
        enabled ? null : { reason: "disabled" }
      )
      if (summary) useCoworkTeamStore.getState().setSummary(summary)
    })
  }

  function button(key: string, text: string): HTMLButtonElement {
    const found = Array.from(
      inboxItem(key).querySelectorAll<HTMLButtonElement>("button")
    ).find((b) => b.textContent === text)
    if (!found) throw new Error(`no button ${text} in ${key}`)
    return found
  }

  async function openUntil(key: string) {
    fireEvent.click(inboxButton())
    await waitFor(() => expect(itemKeys()).toContain(key))
  }

  /** 换掉文件夹列表的重读，结束后放回去。 */
  function stubFetchFolders() {
    const original = useAppWorkspaceStore.getState().fetchFolders
    const fetchFolders = vi.fn(async () => {})
    useAppWorkspaceStore.setState({ fetchFolders })
    return {
      fetchFolders,
      restore: () => useAppWorkspaceStore.setState({ fetchFolders: original }),
    }
  }

  it("项目邀请算进未读数，写明谁邀请、接受后项目成员能看到在里面开的会话；筛「项目」只看它", async () => {
    signIn(true, WITH_PROJECT)
    renderInbox()
    expect(
      inboxButton().querySelector("[data-team-inbox-count]")?.textContent
    ).toBe("8")
    await openUntil("project:web-app")
    const text = inboxItem("project:web-app").textContent ?? ""
    expect(text).toContain("小王 invited you to the project web-app")
    expect(text).toContain("its members can see the sessions you start in it")
    expect(
      Array.from(inboxItem("project:web-app").querySelectorAll("button")).map(
        (b) => b.textContent
      )
    ).toEqual(["Accept", "Decline"])
    fireEvent.click(screen.getByRole("button", { name: "Projects" }))
    expect(itemKeys()).toEqual(["project:web-app"])
    fireEvent.click(screen.getByRole("button", { name: "Groups" }))
    expect(itemKeys()).not.toContain("project:web-app")
  })

  it("负责人和邀请人不是同一个人时多写一句负责人，同一个人时不写", async () => {
    signIn(true, {
      ...SUMMARY,
      projectInvites: [
        INVITE,
        { ...INVITE, project: "own-app", by: "member-b", byLabel: "Lee" },
        // 两个账号显示名碰巧一样：按账号名比，照样写负责人
        { ...INVITE, project: "twin-app", by: "member-d", byLabel: "Lee" },
      ],
    })
    renderInbox()
    await openUntil("project:own-app")
    expect(inboxItem("project:web-app").textContent).toContain(
      "小王 invited you to the project web-app (owner: Lee)."
    )
    expect(inboxItem("project:twin-app").textContent).toContain(
      "Lee invited you to the project twin-app (owner: Lee)."
    )
    const own = inboxItem("project:own-app").textContent ?? ""
    expect(own).toContain(
      "Lee invited you to the project own-app. Once you accept, its members can see the sessions you start in it (not earlier ones)"
    )
    expect(own).not.toContain("owner")
    const values = { by: "小王", project: "web-app", owner: "Lee" }
    expect(
      coworkText("zh-CN", "inboxProjectInviteWithOwner", values)
    ).toContain("小王邀请你加入项目 web-app（负责人 Lee）")
    expect(
      coworkText("zh-TW", "inboxProjectInviteWithOwner", values)
    ).toContain("小王邀請你加入專案 web-app（負責人 Lee）")
  })

  it("点接受：按钮写「加入中」，两个都点不了；成功后这条消失，重拉 summary 和文件夹列表", async () => {
    const stub = stubFetchFolders()
    try {
      let finish = () => {}
      api.teamProjectInviteAccept.mockImplementation(
        () => new Promise<void>((resolve) => (finish = resolve))
      )
      signIn(true, WITH_PROJECT)
      renderInbox()
      await openUntil("project:web-app")
      fireEvent.click(button("project:web-app", "Accept"))
      expect(api.teamProjectInviteAccept).toHaveBeenCalledWith("web-app")
      const accept = button("project:web-app", "Joining…")
      expect(accept.disabled).toBe(true)
      expect(button("project:web-app", "Decline").disabled).toBe(true)
      expect(stub.fetchFolders).not.toHaveBeenCalled()
      await act(async () => finish())
      await waitFor(() => expect(itemKeys()).not.toContain("project:web-app"))
      expect(useCoworkTeamStore.getState().summary?.projectInvites).toEqual([])
      expect(api.refreshCoworkTeamSummary).toHaveBeenCalled()
      expect(stub.fetchFolders).toHaveBeenCalledTimes(1)
    } finally {
      stub.restore()
    }
  })

  it("接受失败：邀请留在原处，写出原因，按钮还能再点；再点成功", async () => {
    const stub = stubFetchFolders()
    try {
      api.teamProjectInviteAccept.mockRejectedValueOnce(
        new Error("~/work/web-app already exists")
      )
      signIn(true, WITH_PROJECT)
      renderInbox()
      await openUntil("project:web-app")
      fireEvent.click(button("project:web-app", "Accept"))
      await waitFor(() =>
        expect(inboxItem("project:web-app").textContent).toContain(
          "already exists"
        )
      )
      expect(
        useCoworkTeamStore.getState().summary?.projectInvites
      ).toHaveLength(1)
      expect(stub.fetchFolders).not.toHaveBeenCalled()
      fireEvent.click(button("project:web-app", "Accept"))
      await waitFor(() => expect(itemKeys()).not.toContain("project:web-app"))
      expect(api.teamProjectInviteAccept).toHaveBeenCalledTimes(2)
    } finally {
      stub.restore()
    }
  })

  it("点拒绝调 project_invite_decline，不重读文件夹列表", async () => {
    const stub = stubFetchFolders()
    try {
      signIn(true, WITH_PROJECT)
      renderInbox()
      await openUntil("project:web-app")
      fireEvent.click(button("project:web-app", "Decline"))
      expect(api.teamProjectInviteDecline).toHaveBeenCalledWith("web-app")
      expect(api.teamProjectInviteAccept).not.toHaveBeenCalled()
      await waitFor(() => expect(itemKeys()).not.toContain("project:web-app"))
      expect(stub.fetchFolders).not.toHaveBeenCalled()
    } finally {
      stub.restore()
    }
  })

  it("全部标已读不替人接受项目邀请", async () => {
    signIn(true, WITH_PROJECT)
    renderInbox()
    await openInbox()
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }))
    expect(api.teamProjectInviteAccept).not.toHaveBeenCalled()
    expect(api.teamProjectInviteDecline).not.toHaveBeenCalled()
    expect(itemKeys()).toContain("project:web-app")
  })

  it("「交给我的」打开时拉一次（老控制面不给最近一次的时间，不算未读）；筛「留言」时不显示；交接文档去门户「我的账户」看", async () => {
    api.teamHandoffs.mockResolvedValue([HANDOFF])
    signIn(true, SUMMARY)
    renderInbox()
    expect(api.teamHandoffs).not.toHaveBeenCalled()
    expect(
      inboxButton().querySelector("[data-team-inbox-count]")?.textContent
    ).toBe("7")
    await openInbox()
    await waitFor(() =>
      expect(
        document.querySelector('[data-inbox-handoff="api"]')
      ).not.toBeNull()
    )
    expect(api.teamHandoffs).toHaveBeenCalledTimes(1)
    const row = document.querySelector<HTMLElement>(
      '[data-inbox-handoff="api"]'
    )!
    expect(row.textContent).toContain("小王 handed it over to you")
    fireEvent.click(
      screen.getByRole("button", { name: "Handoff notes in the portal" })
    )
    expect(api.openUrl).toHaveBeenCalledWith("https://portal.example.com/me")

    fireEvent.click(screen.getByRole("button", { name: "Comments" }))
    expect(document.querySelector("[data-team-inbox-handoffs]")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Projects" }))
    expect(document.querySelector('[data-inbox-handoff="api"]')).not.toBeNull()
    // 开着期间来了新的 summary 不再拉
    act(() => useCoworkTeamStore.getState().setSummary({ ...SUMMARY }))
    expect(api.teamHandoffs).toHaveBeenCalledTimes(1)
  })

  it("「交给我的」没拉到：写出原因，可以重试", async () => {
    api.teamHandoffs.mockRejectedValueOnce(new Error("audit busy"))
    api.teamHandoffs.mockResolvedValueOnce([HANDOFF])
    signIn(true, SUMMARY)
    renderInbox()
    await openInbox()
    await waitFor(() =>
      expect(
        document.querySelector("[data-team-inbox-handoffs]")?.textContent
      ).toContain("audit busy")
    )
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    await waitFor(() =>
      expect(
        document.querySelector('[data-inbox-handoff="api"]')
      ).not.toBeNull()
    )
  })

  it("老控制面（capabilities 没有 project_invites）不去问「交给我的」", async () => {
    makeAvailable()
    renderInbox()
    await openInbox()
    expect(api.teamHandoffs).not.toHaveBeenCalled()
  })

  it("分享总开关关着、服务器支持：只收邀请，只画邀请和「交给我的」，没有筛选和全部标已读，不拉分享列表", async () => {
    api.teamHandoffs.mockResolvedValue([HANDOFF])
    signIn(false, {
      // 服务器这时本来给的就是空的；故意留着，确认界面也不画、不算数
      ...SUMMARY,
      groupInvites: [{ id: "5", groupName: "研发组", leaders: ["Alice"] }],
      projectInvites: [INVITE],
    })
    renderInbox()
    expect(
      inboxButton().querySelector("[data-team-inbox-count]")?.textContent
    ).toBe("2")
    await openUntil("project:web-app")
    await waitFor(() =>
      expect(
        document.querySelector('[data-inbox-handoff="api"]')
      ).not.toBeNull()
    )
    expect(itemKeys().sort()).toEqual(["invite:5", "project:web-app"])
    expect(screen.queryByRole("group", { name: /filter/i })).toBeNull()
    expect(screen.queryByRole("button", { name: "Mark all read" })).toBeNull()
    expect(api.teamShared).not.toHaveBeenCalled()
  })

  it("分享总开关关着、老控制面：没有收件箱，什么都不发", () => {
    signIn(false, undefined, ["ai_accounts"])
    renderInbox()
    expect(document.querySelector("[data-team-inbox-button]")).toBeNull()
    expect(api.teamShared).not.toHaveBeenCalled()
    expect(api.teamHandoffs).not.toHaveBeenCalled()
  })

  it("teamInboxUnread：只收邀请时只算两种邀请和交接", () => {
    const summary = {
      ...WITH_PROJECT,
      groupInvites: [{ id: "5", groupName: "研发组", leaders: [] }],
    }
    expect(teamInboxUnread(summary)).toBe(1 + 5 + 1 + 1 + 1)
    expect(teamInboxUnread(summary, "invites")).toBe(2)
    // 交接：比上次看过的新才算，几次都算一条；不知道上次看到哪就不算
    const handed = { ...summary, handoffsLatestAt: "2026-12-20T08:00:00.000Z" }
    const before = "2026-12-19T08:00:00.000Z"
    expect(teamInboxUnread(handed, "full", before)).toBe(10)
    expect(teamInboxUnread(handed, "invites", before)).toBe(3)
    expect(teamInboxUnread(handed, "invites", "")).toBe(3)
    expect(teamInboxUnread(handed, "invites", handed.handoffsLatestAt)).toBe(2)
    expect(teamInboxUnread(handed, "invites", null)).toBe(2)
  })

  const DISABLED = {
    error: { code: "sharing_disabled", message: "会话分享功能已关闭" },
  }
  const INVITES_ONLY: CoworkTeamSummary = {
    sharedNew: 0,
    commentUnread: { total: 0, sessions: [] },
    groupNotices: [],
    groupInvites: [],
    projectInvites: [INVITE],
    sharingEnabled: false,
  }

  it("弹层开着时开关被关掉：全部档拉分享拿到 sharing_disabled，切到只收邀请后错误行消失、不再拉分享，关掉再打开也没有；开回来时旧错误不再冒出来", async () => {
    signIn(true, WITH_PROJECT)
    renderInbox()
    await openInbox()
    expect(api.teamShared).toHaveBeenCalledTimes(1)
    // summary 先到、status 还没重探：仍是全部档，又拉了一次分享，拿到 403
    api.teamShared.mockRejectedValue(DISABLED)
    act(() =>
      useCoworkTeamStore
        .getState()
        .setSummary({ ...WITH_PROJECT, sharingEnabled: false })
    )
    await waitFor(() =>
      expect(document.body.textContent).toContain("会话分享功能已关闭")
    )
    const calls = api.teamShared.mock.calls.length

    // 重探出开关关了：只收邀请
    signIn(false, INVITES_ONLY)
    expect(document.body.textContent).not.toContain("会话分享功能已关闭")
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull()
    expect(itemKeys()).toEqual(["project:web-app"])
    act(() => useCoworkTeamStore.getState().setSummary({ ...INVITES_ONLY }))
    fireEvent.click(inboxButton())
    await openUntil("project:web-app")
    expect(document.body.textContent).not.toContain("会话分享功能已关闭")
    expect(api.teamShared).toHaveBeenCalledTimes(calls)

    // 开关又打开：重新拉分享，还没回来时也不显示上一次的「已关闭」
    let finish: (list: TeamSharedItem[]) => void = () => {}
    api.teamShared.mockImplementation(
      () => new Promise<TeamSharedItem[]>((resolve) => (finish = resolve))
    )
    signIn(true, WITH_PROJECT)
    await waitFor(() =>
      expect(api.teamShared.mock.calls.length).toBeGreaterThan(calls)
    )
    expect(document.body.textContent).not.toContain("会话分享功能已关闭")
    await act(async () => finish(SHARED))
    await waitFor(() => expect(itemKeys()).toContain("share:member-b/11"))
  })

  it("重探先回来：全部档发出的分享请求还在路上就换到只收邀请，它晚回来的 sharing_disabled 不画、没有「重试」", async () => {
    signIn(true, WITH_PROJECT)
    renderInbox()
    await openInbox()
    let fail = () => {}
    api.teamShared.mockImplementation(
      () =>
        new Promise<TeamSharedItem[]>(
          (_, reject) => (fail = () => reject(DISABLED))
        )
    )
    act(() =>
      useCoworkTeamStore
        .getState()
        .setSummary({ ...WITH_PROJECT, sharingEnabled: false })
    )
    await waitFor(() => expect(api.teamShared).toHaveBeenCalledTimes(2))
    signIn(false, INVITES_ONLY)
    await act(async () => fail())
    expect(itemKeys()).toEqual(["project:web-app"])
    expect(document.body.textContent).not.toContain("会话分享功能已关闭")
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull()
    expect(api.teamShared).toHaveBeenCalledTimes(2)
  })

  it("条目两栏也一样：全部档拉条目拿到 sharing_disabled、重探出开关关了以后，条目的错误行不画，也不再拉条目", async () => {
    const caps = [...CAPS, "inbox_items"]
    api.call.mockImplementation(
      async (_command: string, args: { op: string }) => {
        if (args.op === "inbox_items") throw DISABLED
        if (args.op === "status")
          return {
            applicable: true,
            enabled: false,
            me: { name: "member-c", label: "丙" },
            leaderOf: [],
            portalUrl: null,
            capabilities: caps,
          }
        return {}
      }
    )
    const itemCalls = () =>
      api.call.mock.calls.filter(
        ([, args]) => (args as { op: string }).op === "inbox_items"
      ).length
    signIn(true, { ...WITH_PROJECT, inboxItems: { todo: 0, unread: 0 } }, caps)
    renderInbox()
    fireEvent.click(inboxButton())
    await waitFor(() =>
      expect(teamInboxMode(useCoworkTeamStore.getState())).toBe("invites")
    )
    expect(itemCalls()).toBe(1)
    // 换档时 summary 清掉，轮询随即补拉一份只收邀请的
    act(() => useCoworkTeamStore.getState().setSummary({ ...INVITES_ONLY }))
    expect(itemKeys()).toEqual(["project:web-app"])
    expect(document.body.textContent).not.toContain("会话分享功能已关闭")
    fireEvent.click(inboxButton())
    await openUntil("project:web-app")
    expect(document.body.textContent).not.toContain("会话分享功能已关闭")
    expect(itemCalls()).toBe(1)

    // 开关又打开：重新拉条目，还没回来时也不显示上一次的「已关闭」
    let release = () => {}
    api.call.mockImplementation(
      (_command: string, args: { op: string }) =>
        new Promise((resolve) => {
          if (args.op !== "inbox_items") return resolve({})
          release = () => resolve({ todo: [], related: [] })
        })
    )
    signIn(true, { ...WITH_PROJECT, inboxItems: { todo: 0, unread: 0 } }, caps)
    await waitFor(() => expect(itemCalls()).toBeGreaterThan(1))
    expect(document.body.textContent).not.toContain("会话分享功能已关闭")
    await act(async () => release())
    expect(document.body.textContent).not.toContain("会话分享功能已关闭")
  })
})

// U1：入口从侧栏顶上那排小图标挪到「新建会话」下面，是一行：图标、字、行尾的
// 未读数（和原来同一个数）。点开还是原来的弹层，宽屏往右开，手机往下开。
describe("侧栏里的收件箱那一行（U1）", () => {
  const ME = { name: "member-c", label: "丙" }
  const INVITES: CoworkTeamSummary = {
    sharedNew: 0,
    commentUnread: { total: 0, sessions: [] },
    groupNotices: [],
    groupInvites: [{ id: "5", groupName: "研发组", leaders: [] }],
    projectInvites: [
      {
        project: "web-app",
        owner: "member-b",
        ownerLabel: "Lee",
        by: "member-a",
        byLabel: "小王",
        at: "2026-12-15T08:00:00Z",
      },
    ],
  }

  type Tier = "personal" | "none" | "invites" | "full"

  /** 探测结果写进 store：个人模式、没有收件箱档位、只收邀请、全部。 */
  function setTier(tier: Tier) {
    act(() => {
      const store = useCoworkTeamStore.getState()
      if (tier === "full") {
        store.setStatus({
          applicable: true,
          enabled: true,
          me: ME,
          leaderOf: [],
          portalUrl: null,
          admin: false,
        })
        store.setSummary(SUMMARY)
        return
      }
      store.setStatus(
        {
          applicable: tier !== "personal",
          enabled: false,
          me: ME,
          leaderOf: [],
          portalUrl: null,
          admin: false,
          // 分享关着时只有服务器认 project_invites 才只收邀请；老控制面没有收件箱。
          capabilities:
            tier === "none"
              ? ["ai_accounts"]
              : ["ai_accounts", "project_invites"],
        },
        { reason: tier === "personal" ? "not_applicable" : "disabled" }
      )
      store.setSummary(INVITES)
    })
  }

  const row = () =>
    document.querySelector<HTMLElement>("[data-team-inbox-button]")

  it.each([
    ["个人模式：没有这一行", "personal", null],
    [
      "团队模式、分享关着、老控制面（没有收件箱档位）：没有这一行",
      "none",
      null,
    ],
    ["只收邀请：照样有，数字只算两种邀请", "invites", "2"],
    ["全部：数字和原来的角标同一个数", "full", "7"],
  ] as const)("%s", (_label, tier, count) => {
    setTier(tier)
    renderInbox()
    if (count === null) {
      expect(row()).toBeNull()
      expect(api.call).not.toHaveBeenCalled()
      return
    }
    const el = row()!
    // 和「待办任务」「应用」一样有字，数字在行尾。
    expect(el.textContent).toBe(`Inbox${count}`)
    const badge = el.querySelector("[data-team-inbox-count]")
    expect(badge?.textContent).toBe(count)
    expect(el.lastElementChild).toBe(badge)
    expect(el.getAttribute("aria-label")).toBe(`Inbox, ${count} unread`)
  })

  it("没有未读时这一行照样在，只是不带数字", () => {
    setTier("full")
    act(() =>
      useCoworkTeamStore.getState().setSummary({
        sharedNew: 0,
        commentUnread: { total: 0, sessions: [] },
        groupNotices: [],
      })
    )
    renderInbox()
    expect(row()?.textContent).toBe("Inbox")
    expect(row()?.querySelector("[data-team-inbox-count]")).toBeNull()
  })

  it.each([
    ["en", enMessages, "Inbox"],
    ["zh-CN", zhCNMessages, "收件箱"],
    ["zh-TW", zhTWMessages, "收件匣"],
  ] as const)("%s 的字", (locale, messages, text) => {
    setTier("full")
    render(
      <NextIntlClientProvider locale={locale} messages={messages}>
        <TeamInbox />
      </NextIntlClientProvider>
    )
    expect(row()?.textContent).toBe(`${text}7`)
  })

  /**
   * 点开弹层，读它最后放在哪一边、离这一行多远（这一行在 jsdom 里是 0×0、贴着
   * 左上角，所以定位层的位移就是 `sideOffset`）。jsdom 里视口也是 0×0，弹层放
   * 哪边都算出界、会被翻到另一边，量之前先给一个 1440×900 的视口。
   */
  async function openPopover(): Promise<{
    side: string | null
    transform: string | undefined
  }> {
    const html = document.documentElement
    Object.defineProperty(html, "clientWidth", {
      configurable: true,
      value: 1440,
    })
    Object.defineProperty(html, "clientHeight", {
      configurable: true,
      value: 900,
    })
    try {
      fireEvent.click(row()!)
      await waitFor(() =>
        expect(document.querySelector("[data-team-inbox]")).not.toBeNull()
      )
      return {
        side: document
          .querySelector("[data-team-inbox]")!
          .getAttribute("data-side"),
        transform: document.querySelector<HTMLElement>(
          "[data-radix-popper-content-wrapper]"
        )?.style.transform,
      }
    } finally {
      delete (html as { clientWidth?: number }).clientWidth
      delete (html as { clientHeight?: number }).clientHeight
    }
  }

  it("宽屏：点这一行弹出原来那个收件箱，贴着这一行往右开，隔开 16 像素", async () => {
    setTier("full")
    renderInbox()
    // 16：越过侧栏玻璃卡片的边和阴影，不压在侧栏上。
    expect(await openPopover()).toEqual({
      side: "right",
      transform: "translate(16px, 0px)",
    })
    await waitFor(() => expect(itemKeys()).toContain("share:member-b/11"))
  })

  it("手机：右边没地方，弹层在这一行下面开，隔开 4 像素", async () => {
    const matchMedia = window.matchMedia
    window.matchMedia = ((query: string) => ({
      ...matchMedia(query),
      matches: query === MOBILE_LAYOUT_QUERY,
    })) as typeof window.matchMedia
    try {
      setTier("full")
      renderInbox()
      expect(await openPopover()).toEqual({
        side: "bottom",
        transform: "translate(0px, 4px)",
      })
    } finally {
      window.matchMedia = matchMedia
    }
  })
})
