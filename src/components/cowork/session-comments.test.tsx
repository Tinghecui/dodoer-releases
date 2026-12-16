import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { useCallback } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import zhMessages from "@/i18n/messages/zh-CN.json"
import {
  type CoworkTeamSummary,
  type TeamComment,
  type TeamCommentsPage,
  type TeamEntriesPage,
} from "@/lib/cowork/team"
import { useMessageQueue } from "@/hooks/use-message-queue"
import { clearMessageInputDraft } from "@/lib/message-input-draft"
import {
  useCoworkTeamStore,
  type SharedSessionTarget,
} from "@/stores/cowork-team-store"
import { SharedSessionHost } from "./shared-session-view"
import {
  COMMENTS_POLL_MS,
  COMMENTS_RETRY_MS,
  OwnSessionComments,
  SessionCommentsButton,
  forwardedCommentText,
  commentDraftKey,
  commentForwardPendingKey,
  useOwnCommentsStore,
} from "./session-comments"

const api = vi.hoisted(() => ({
  teamEntries:
    vi.fn<
      (owner: string, id: string, after: number) => Promise<TeamEntriesPage>
    >(),
  teamComments:
    vi.fn<
      (owner: string, id: string, after: number) => Promise<TeamCommentsPage>
    >(),
  teamCommentAdd:
    vi.fn<
      (
        owner: string,
        id: string,
        body: string,
        options?: { seq?: number; replyTo?: string }
      ) => Promise<TeamComment>
    >(),
  teamCommentDelete:
    vi.fn<
      (
        owner: string,
        id: string,
        commentId: string
      ) => Promise<{ id: string; replies: number }>
    >(),
  teamCommentsSeen: vi.fn(),
  teamCommentForwarded:
    vi.fn<(id: string, commentId: string) => Promise<void>>(),
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useOptionalWorkbenchRoute: () => null,
}))
vi.mock("@/contexts/workspace-context", () => ({
  useOptionalWorkspaceActions: () => null,
}))
vi.mock("@/lib/cowork/team", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/cowork/team")>()
  return {
    ...actual,
    teamEntries: api.teamEntries,
    teamComments: api.teamComments,
    teamCommentAdd: api.teamCommentAdd,
    teamCommentDelete: api.teamCommentDelete,
    teamCommentsSeen: api.teamCommentsSeen,
    teamCommentForwarded: api.teamCommentForwarded,
  }
})
vi.mock("@/components/ai-elements/message", () => ({
  MessageResponse: ({ children }: { children: string }) => (
    <div data-md="">{children}</div>
  ),
}))
// 手机宽度：默认是桌面，个别用例改成 true（#3029）。
const mobile = vi.hoisted(() => ({ value: false }))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mobile.value }))
// 右侧辅助面板：留言栏窄屏时会把它先收起来（#1649），这里用一个能看的替身。
const aux = vi.hoisted(() => ({
  isOpen: false,
  setOpen: vi.fn<(open: boolean) => void>(),
}))
vi.mock("@/contexts/aux-panel-context", () => ({
  useOptionalAuxPanelContext: () => ({
    isOpen: aux.isOpen,
    setOpen: aux.setOpen,
  }),
}))
// 顶栏给窗口角上的浮层留位置要读侧栏、辅助面板这些布局状态，这里不测它。
vi.mock("@/components/layout/conversation-corner-reserve", () => ({
  ConversationCornerReserve: () => null,
}))

const TARGET: SharedSessionTarget = {
  owner: "member-a",
  ownerLabel: "Wang",
  id: "42",
  title: "Fix login",
  via: { kind: "shared" },
}

function comment(over: Partial<TeamComment>): TeamComment {
  return {
    id: "c1",
    seq: null,
    parentId: null,
    author: "member-b",
    authorLabel: "Li",
    former: false,
    body: "hello",
    createdAt: "2026-11-23T09:00:00Z",
    mine: false,
    canDelete: false,
    anchor: null,
    forwardedAt: null,
    ...over,
  }
}

function commentsPage(
  comments: TeamComment[],
  isOwner = false
): TeamCommentsPage {
  return { isOwner, ids: comments.map((c) => c.id), comments }
}

function entriesPage(): TeamEntriesPage {
  return {
    agent: {
      owner: "member-a",
      ownerLabel: "Wang",
      id: "42",
      title: "Fix login",
      state: "running",
      updatedAt: "2026-11-23T09:57:00Z",
    },
    entries: [
      { seq: 3, kind: "assistant", text: "changed the cookie", ts: "" },
    ],
    total: 1,
    reason: null,
  }
}

function makeAvailable() {
  act(() => {
    useCoworkTeamStore.getState().setStatus({
      applicable: true,
      enabled: true,
      me: { name: "member-c", label: "Chen" },
      leaderOf: [],
      portalUrl: "https://portal.example.com",
      admin: false,
    })
  })
}

function setSummary(unread: { id: string; count: number; mine: boolean }[]) {
  const summary: CoworkTeamSummary = {
    sharedNew: 0,
    commentUnread: {
      total: unread.reduce((n, u) => n + u.count, 0),
      sessions: unread.map((u) => ({
        owner: u.mine ? "member-c" : "member-a",
        ownerLabel: u.mine ? "Chen" : "Wang",
        id: u.id,
        title: "t",
        mine: u.mine,
        count: u.count,
      })),
    },
    groupNotices: [],
  }
  act(() => {
    useCoworkTeamStore.getState().setSummary(summary)
  })
}

function wrap(ui: React.ReactNode) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {ui}
    </NextIntlClientProvider>
  )
}

async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

beforeEach(() => {
  useCoworkTeamStore.getState().reset()
  useOwnCommentsStore.getState().reset()
  for (const fn of Object.values(api)) fn.mockReset()
  api.teamEntries.mockResolvedValue(entriesPage())
  api.teamComments.mockResolvedValue(commentsPage([]))
  api.teamCommentsSeen.mockResolvedValue({
    owner: "",
    id: "",
    seenId: null,
  })
  api.teamCommentForwarded.mockResolvedValue(undefined)
  window.localStorage.clear()
  // 留言草稿还有一层内存缓存，localStorage.clear() 清不到。
  for (const viewer of ["member-c", "member-d"]) {
    for (const id of ["42", "43"]) {
      clearMessageInputDraft(
        commentDraftKey(
          { name: viewer, portalUrl: "https://portal.example.com" },
          "member-a",
          id
        )
      )
    }
  }
})

afterEach(() => {
  useCoworkTeamStore.getState().reset()
  useOwnCommentsStore.getState().reset()
  mobile.value = false
})

// ─── 完成标准 6：只读视图的留言 ─────────────────────────────────────────────

describe("comments in the read-only view", () => {
  async function openView() {
    makeAvailable()
    wrap(
      <SharedSessionHost>
        <div>own conversation</div>
      </SharedSessionHost>
    )
    act(() => {
      useCoworkTeamStore.getState().openSharedSession(TARGET)
    })
    await flush()
  }

  function composer(): HTMLTextAreaElement {
    return screen.getByPlaceholderText(
      "Leave a comment for Wang — it won't be sent to their agent"
    )
  }

  it("the composer in place of the input sends comment_add, then reloads the thread", async () => {
    api.teamCommentAdd.mockResolvedValue(comment({ id: "c9", body: "nice" }))
    await openView()
    expect(api.teamComments).toHaveBeenCalledWith("member-a", "42", 0)
    expect(api.teamCommentsSeen).toHaveBeenCalledWith("member-a", "42", 0)

    fireEvent.change(composer(), { target: { value: "  nice  " } })
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    await flush()

    expect(api.teamCommentAdd).toHaveBeenCalledWith("member-a", "42", "nice", {
      seenUpTo: 0,
    })
    expect(api.teamComments).toHaveBeenCalledTimes(2)
    expect(composer().value).toBe("")
  })

  it("#2986：拉到 [1] 后标已读传 upTo=1；发留言带上发之前显示到的 id", async () => {
    api.teamComments.mockResolvedValue(
      commentsPage([
        comment({ id: "1" }),
        comment({ id: "3", parentId: "1" }),
        comment({ id: "2" }),
      ])
    )
    api.teamCommentAdd.mockResolvedValue(comment({ id: "9" }))
    await openView()
    expect(api.teamCommentsSeen).toHaveBeenCalledTimes(1)
    expect(api.teamCommentsSeen).toHaveBeenCalledWith("member-a", "42", 3)

    // 显示的还是 1、2、3，服务器那边别人刚写了 4：发留言只算看到 3。
    api.teamComments.mockResolvedValue(
      commentsPage([
        comment({ id: "1" }),
        comment({ id: "3", parentId: "1" }),
        comment({ id: "2" }),
        comment({ id: "4" }),
      ])
    )
    fireEvent.change(composer(), { target: { value: "ok" } })
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    await flush()
    expect(api.teamCommentAdd).toHaveBeenCalledWith("member-a", "42", "ok", {
      seenUpTo: 3,
    })
    // 发完重拉到 4、显示出来，才标到 4。
    expect(api.teamCommentsSeen).toHaveBeenLastCalledWith("member-a", "42", 4)
  })

  it("#2986：留言栏收起时拉到的新留言不算显示过，从底部输入框发留言只算看到收起前的那条", async () => {
    api.teamComments.mockResolvedValue(commentsPage([comment({ id: "1" })]))
    api.teamCommentAdd.mockResolvedValue(comment({ id: "9" }))
    await openView()
    expect(api.teamCommentsSeen).toHaveBeenCalledTimes(1)
    expect(api.teamCommentsSeen).toHaveBeenLastCalledWith("member-a", "42", 1)
    fireEvent.click(screen.getByRole("button", { name: "Close comments" }))
    await flush()
    expect(document.querySelector("[data-comments-sidebar]")).toBeNull()

    // 收起期间别人写了 2，轮询拉到了：不标已读，也不算「显示到 2」。
    api.teamComments.mockResolvedValue(
      commentsPage([comment({ id: "1" }), comment({ id: "2" })])
    )
    setSummary([{ id: "42", count: 1, mine: false }])
    await flush()
    expect(api.teamComments).toHaveBeenCalledTimes(2)
    expect(api.teamCommentsSeen).toHaveBeenCalledTimes(1)

    fireEvent.change(composer(), { target: { value: "ok" } })
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    await flush()
    expect(api.teamCommentAdd).toHaveBeenCalledWith("member-a", "42", "ok", {
      seenUpTo: 1,
    })
    expect(api.teamCommentsSeen).toHaveBeenCalledTimes(1)
  })

  it("#2986：老控制面不认 upTo、标已读不回 seenId 时界面照常，不报错", async () => {
    api.teamComments.mockResolvedValue(
      commentsPage([comment({ id: "1", body: "old portal" })])
    )
    api.teamCommentsSeen.mockResolvedValue({})
    await openView()
    const sidebar = document.querySelector("[data-comments-sidebar]")!
    expect(sidebar.textContent).toContain("old portal")
    expect(
      Array.from(sidebar.querySelectorAll("button")).some(
        (b) => b.textContent === "Retry"
      )
    ).toBe(false)
  })

  it("#2986：只拉到第 1 条时 upTo=1，不是服务器上的最新一条", async () => {
    api.teamComments.mockResolvedValue(commentsPage([comment({ id: "1" })]))
    await openView()
    expect(api.teamCommentsSeen).toHaveBeenCalledWith("member-a", "42", 1)
  })

  it("draws the thread in the right column as plain text, replies under their parent", async () => {
    api.teamComments.mockResolvedValue(
      commentsPage([
        comment({
          id: "c1",
          body: "<b>*hi*</b> <img src=x>",
          anchor: "changed the <i>cookie</i>",
          seq: 3,
        }),
        comment({
          id: "c2",
          parentId: "c1",
          authorLabel: "<Wang>",
          body: "**ok**",
        }),
      ])
    )
    await openView()
    const sidebar = document.querySelector("[data-comments-sidebar]")!
    expect(sidebar).not.toBeNull()
    const bodies = Array.from(
      sidebar.querySelectorAll("[data-comment-body]")
    ).map((el) => el.textContent)
    expect(bodies).toEqual(["<b>*hi*</b> <img src=x>", "**ok**"])
    expect(sidebar.querySelector("b, img, i, strong")).toBeNull()
    expect(sidebar.querySelector("[data-comment-anchor]")?.textContent).toBe(
      "On: changed the <i>cookie</i>"
    )
    expect(sidebar.textContent).toContain("<Wang>")
    // 回复挂在顶层留言下面，没有自己的「回复」。
    const reply = sidebar.querySelector('[data-comment-id="c2"]')!
    expect(reply.className).toContain("ms-4")
    expect(
      Array.from(reply.querySelectorAll("button")).map((b) => b.textContent)
    ).not.toContain("Reply")
  })

  it("comments on one entry with its seq", async () => {
    api.teamCommentAdd.mockResolvedValue(comment({ id: "c9" }))
    await openView()
    fireEvent.click(
      screen.getByRole("button", { name: "Comment on this entry" })
    )
    expect(document.querySelector("[data-comment-target]")?.textContent).toBe(
      "Commenting on: changed the cookie"
    )
    fireEvent.change(composer(), { target: { value: "why?" } })
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    await flush()
    expect(api.teamCommentAdd).toHaveBeenCalledWith("member-a", "42", "why?", {
      seq: 3,
      seenUpTo: 0,
    })
    expect(document.querySelector("[data-comment-target]")).toBeNull()
  })

  it("replies to a top-level comment", async () => {
    api.teamComments.mockResolvedValue(commentsPage([comment({ id: "c1" })]))
    api.teamCommentAdd.mockResolvedValue(comment({ id: "c9" }))
    await openView()
    fireEvent.click(screen.getByRole("button", { name: "Reply" }))
    expect(document.querySelector("[data-comment-target]")?.textContent).toBe(
      "Replying to Li"
    )
    fireEvent.change(composer(), { target: { value: "thanks" } })
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    await flush()
    expect(api.teamCommentAdd).toHaveBeenCalledWith(
      "member-a",
      "42",
      "thanks",
      { replyTo: "c1", seenUpTo: 0 }
    )
  })

  it("#1650：点「回复」后光标进留言框，再点一次同一条也进；取消不抢焦点", async () => {
    api.teamComments.mockResolvedValue(commentsPage([comment({ id: "c1" })]))
    await openView()
    fireEvent.change(composer(), { target: { value: "hi" } })
    const reply = screen.getByRole("button", { name: "Reply" })
    reply.focus()
    fireEvent.click(reply)
    expect(document.activeElement).toBe(composer())
    expect(composer().selectionStart).toBe(2)
    expect(composer().selectionEnd).toBe(2)

    reply.focus()
    fireEvent.click(reply)
    expect(document.activeElement).toBe(composer())

    const cancel = screen.getByRole("button", { name: "Cancel" })
    cancel.focus()
    fireEvent.click(cancel)
    expect(document.querySelector("[data-comment-target]")).toBeNull()
    // X 点完自己就不在了，焦点落回页面；留言框不把它抢过去。
    expect(document.activeElement).not.toBe(composer())
  })

  it("#1650：点「对这条留言」后光标进留言框", async () => {
    await openView()
    const button = screen.getByRole("button", { name: "Comment on this entry" })
    button.focus()
    fireEvent.click(button)
    expect(document.activeElement).toBe(composer())
  })

  it("only comments with canDelete have Delete, and it sends comment_delete", async () => {
    api.teamComments.mockResolvedValue(
      commentsPage([
        comment({ id: "c1", canDelete: true, mine: true }),
        comment({ id: "c2", canDelete: false }),
      ])
    )
    api.teamCommentDelete.mockResolvedValue({ id: "c1", replies: 0 })
    await openView()
    const deletes = screen.getAllByRole("button", { name: "Delete" })
    expect(deletes).toHaveLength(1)
    expect(
      deletes[0].closest("[data-comment-id]")?.getAttribute("data-comment-id")
    ).toBe("c1")
    fireEvent.click(deletes[0])
    await flush()
    expect(api.teamCommentDelete).toHaveBeenCalledWith("member-a", "42", "c1")
    expect(api.teamComments).toHaveBeenCalledTimes(2)
  })

  it("#1669：删掉正在回复的那条留言，「回复 某某」条跟着消失，字直接当普通留言发", async () => {
    api.teamComments.mockResolvedValueOnce(
      commentsPage([comment({ id: "c1", canDelete: true, mine: true })])
    )
    api.teamComments.mockResolvedValue(commentsPage([]))
    api.teamCommentDelete.mockResolvedValue({ id: "c1", replies: 0 })
    api.teamCommentAdd.mockResolvedValue(comment({ id: "c9" }))
    await openView()
    fireEvent.change(composer(), { target: { value: "draft" } })
    fireEvent.click(screen.getByRole("button", { name: "Reply" }))
    expect(document.querySelector("[data-comment-target]")).not.toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Delete" }))
    await flush()
    expect(document.querySelector("[data-comment-target]")).toBeNull()
    expect(composer().value).toBe("draft")
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    await flush()
    expect(api.teamCommentAdd).toHaveBeenCalledWith("member-a", "42", "draft", {
      seenUpTo: 0,
    })
  })

  it("#1669：删的是别的留言，回复目标留着", async () => {
    api.teamComments.mockResolvedValueOnce(
      commentsPage([
        comment({ id: "c1" }),
        comment({ id: "c2", canDelete: true, mine: true }),
      ])
    )
    api.teamComments.mockResolvedValue(commentsPage([comment({ id: "c1" })]))
    api.teamCommentDelete.mockResolvedValue({ id: "c2", replies: 0 })
    await openView()
    const c1 = document.querySelector('[data-comment-id="c1"]')!
    fireEvent.click(
      Array.from(c1.querySelectorAll("button")).find(
        (b) => b.textContent === "Reply"
      )!
    )
    fireEvent.click(screen.getByRole("button", { name: "Delete" }))
    await flush()
    expect(document.querySelector("[data-comment-target]")?.textContent).toBe(
      "Replying to Li"
    )
  })

  it("#1669：重拉的留言里没有正在回复的那条（别处删的），回复目标被清掉", async () => {
    api.teamComments.mockResolvedValueOnce(
      commentsPage([comment({ id: "c1" })])
    )
    api.teamComments.mockResolvedValue(commentsPage([]))
    await openView()
    fireEvent.click(screen.getByRole("button", { name: "Reply" }))
    expect(document.querySelector("[data-comment-target]")).not.toBeNull()
    setSummary([{ id: "42", count: 1, mine: false }])
    await flush()
    expect(api.teamComments).toHaveBeenCalledTimes(2)
    expect(document.querySelector("[data-comment-target]")).toBeNull()
  })

  it("#1669：回复的留言已经删了，发送时说清楚、改成普通留言，字留着，再发不带 replyTo", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { CoworkTeamError } = await import("@/lib/cowork/team")
    api.teamComments.mockResolvedValue(commentsPage([comment({ id: "c1" })]))
    api.teamCommentAdd.mockRejectedValueOnce(
      new CoworkTeamError("not_found", "comment not found")
    )
    api.teamCommentAdd.mockResolvedValue(comment({ id: "c9" }))
    await openView()
    fireEvent.click(screen.getByRole("button", { name: "Reply" }))
    fireEvent.change(composer(), { target: { value: "thanks" } })
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    await flush()
    expect(api.teamCommentAdd).toHaveBeenLastCalledWith(
      "member-a",
      "42",
      "thanks",
      { replyTo: "c1", seenUpTo: 0 }
    )
    expect(
      screen.getByText(
        "The comment you were replying to was deleted. It's now a regular comment — press Send again."
      )
    ).toBeTruthy()
    expect(document.querySelector("[data-comment-target]")).toBeNull()
    expect(composer().value).toBe("thanks")
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    await flush()
    expect(api.teamCommentAdd).toHaveBeenLastCalledWith(
      "member-a",
      "42",
      "thanks",
      { seenUpTo: 0 }
    )
    warn.mockRestore()
  })

  it("keeps the text and says what went wrong in plain words when sending fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { CoworkTeamError } = await import("@/lib/cowork/team")
    api.teamCommentAdd.mockRejectedValue(
      new CoworkTeamError("rate_limited", "Slow down")
    )
    await openView()
    fireEvent.change(composer(), { target: { value: "hey" } })
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    await flush()
    expect(composer().value).toBe("hey")
    expect(
      screen.getByText(
        "Couldn't send: Too many actions — try again in a moment"
      )
    ).toBeTruthy()
    expect(screen.queryByText(/Slow down/)).toBeNull()
    warn.mockRestore()
  })

  it("#1466：留言超过 2000 字时计数变红、发送按钮不能点，Ctrl+Enter 也不发，字留着", async () => {
    await openView()
    const long = "字".repeat(2001)
    fireEvent.change(composer(), { target: { value: long } })
    const count = document.querySelector("[data-comment-count]")
    expect(count?.textContent).toBe("2001/2000")
    expect(count?.getAttribute("data-over")).toBe("true")
    expect(
      screen.getByText("Comments can be up to 2000 characters")
    ).toBeTruthy()
    const send = screen.getByRole("button", { name: "Send" })
    expect((send as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(send)
    fireEvent.keyDown(composer(), { key: "Enter", ctrlKey: true })
    await flush()
    expect(api.teamCommentAdd).not.toHaveBeenCalled()
    expect(composer().value).toBe(long)
  })

  it("#1466：正好 2000 字能发；表情按一个字算", async () => {
    api.teamCommentAdd.mockResolvedValue(comment({ id: "c9" }))
    await openView()
    // 😀 在 JS 里是两个 UTF-16 单元，服务端按 [...s].length 算一个字。
    const text = "😀".repeat(2000)
    fireEvent.change(composer(), { target: { value: text } })
    const count = document.querySelector("[data-comment-count]")
    expect(count?.textContent).toBe("2000/2000")
    expect(count?.getAttribute("data-over")).toBe("false")
    expect(
      screen.queryByText("Comments can be up to 2000 characters")
    ).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    await flush()
    expect(api.teamCommentAdd).toHaveBeenCalledTimes(1)
  })

  async function openViewZh() {
    makeAvailable()
    render(
      <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
        <SharedSessionHost>
          <div>own conversation</div>
        </SharedSessionHost>
      </NextIntlClientProvider>
    )
    act(() => {
      useCoworkTeamStore.getState().openSharedSession(TARGET)
    })
    await flush()
  }

  it("中文界面：发送失败写「没发出去：」加人话，查不到服务端原文", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { CoworkTeamError } = await import("@/lib/cowork/team")
    api.teamCommentAdd.mockRejectedValue(
      new CoworkTeamError("invalid", "replyTo 要是整数")
    )
    await openViewZh()
    const box = screen.getByPlaceholderText("留言给Wang，不会发给Wang的智能体")
    fireEvent.change(box, { target: { value: "hey" } })
    fireEvent.click(screen.getByRole("button", { name: "发送" }))
    await flush()
    expect(
      screen.getByText("没发出去：内容不符合要求，改一下再发")
    ).toBeTruthy()
    expect(screen.queryByText(/要是整数/)).toBeNull()
    warn.mockRestore()
  })

  it("中文界面：删除失败写「没删掉：」，不写「没发出去」", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { CoworkTeamError } = await import("@/lib/cowork/team")
    api.teamComments.mockResolvedValue(
      commentsPage([comment({ id: "9", canDelete: true, mine: true })])
    )
    api.teamCommentDelete.mockRejectedValue(
      new CoworkTeamError("invalid", "commentId 要是整数")
    )
    await openViewZh()
    fireEvent.click(screen.getByRole("button", { name: "删除" }))
    await flush()
    expect(screen.getByText("没删掉：出了点问题，稍后再试")).toBeTruthy()
    expect(screen.queryByText(/没发出去/)).toBeNull()
    expect(screen.queryByText(/要是整数/)).toBeNull()
    warn.mockRestore()
  })

  it("中文界面：读取留言失败只说人话", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { CoworkTeamError } = await import("@/lib/cowork/team")
    api.teamComments.mockRejectedValue(
      new CoworkTeamError("invalid", "after 要是整数")
    )
    await openViewZh()
    expect(
      document.querySelector("[data-comments-sidebar]")?.textContent
    ).toContain("读取失败：出了点问题，稍后再试")
    expect(screen.queryByText(/要是整数/)).toBeNull()
    warn.mockRestore()
  })

  it("#1591：读取留言失败后几秒内自动重读，故障好了就显示留言", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    })
    try {
      const { CoworkTeamError } = await import("@/lib/cowork/team")
      api.teamComments.mockRejectedValueOnce(
        new CoworkTeamError("internal", "boom")
      )
      api.teamComments.mockResolvedValue(
        commentsPage([comment({ id: "c1", body: "back again" })])
      )
      await openView()
      const sidebar = () => document.querySelector("[data-comments-sidebar]")
      expect(sidebar()?.textContent).toContain("Couldn't load")
      expect(api.teamComments).toHaveBeenCalledTimes(1)
      await act(async () => {
        vi.advanceTimersByTime(COMMENTS_RETRY_MS)
      })
      await flush()
      expect(api.teamComments).toHaveBeenCalledTimes(2)
      expect(sidebar()?.textContent).toContain("back again")
      expect(sidebar()?.textContent).not.toContain("Couldn't load")
      // 恢复以后失败重读停了，只剩留言栏平常的定时重拉（#2096），一个周期
      // 只拉一次，不叠两套定时器。
      for (let i = 1; i <= 3; i++) {
        await act(async () => {
          vi.advanceTimersByTime(COMMENTS_POLL_MS)
        })
        await flush()
        expect(api.teamComments).toHaveBeenCalledTimes(2 + i)
      }
      expect(sidebar()?.textContent).toContain("back again")
    } finally {
      vi.useRealTimers()
      warn.mockRestore()
    }
  })

  it("#1591：读取留言失败时有「重试」按钮，点了马上重读", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { CoworkTeamError } = await import("@/lib/cowork/team")
    api.teamComments.mockRejectedValueOnce(
      new CoworkTeamError("internal", "boom")
    )
    await openView()
    const sidebar = document.querySelector("[data-comments-sidebar]")!
    const retry = Array.from(sidebar.querySelectorAll("button")).find(
      (b) => b.textContent === "Retry"
    )
    expect(retry).toBeTruthy()
    fireEvent.click(retry!)
    await flush()
    expect(api.teamComments).toHaveBeenCalledTimes(2)
    expect(
      document.querySelector("[data-comments-sidebar]")?.textContent
    ).toContain("No comments yet")
    warn.mockRestore()
  })

  it("#2096：留言栏开着时同事新写的留言几秒内自己出现，不用刷新", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    })
    try {
      // summary 里没有这个会话的未读（别人会话上的顶层留言不算我的未读）。
      setSummary([])
      await openView()
      const sidebar = () => document.querySelector("[data-comments-sidebar]")
      expect(sidebar()?.textContent).toContain("No comments yet")
      expect(api.teamCommentsSeen).toHaveBeenCalledTimes(1)

      api.teamComments.mockResolvedValue(
        commentsPage([comment({ id: "c7", body: "live comment two" })])
      )
      await act(async () => {
        vi.advanceTimersByTime(COMMENTS_POLL_MS)
      })
      await flush()
      expect(sidebar()?.textContent).toContain("live comment two")
      expect(api.teamCommentsSeen).toHaveBeenCalledTimes(2)

      // 内容没变：照样拉，但不再标已读。
      const calls = api.teamComments.mock.calls.length
      await act(async () => {
        vi.advanceTimersByTime(COMMENTS_POLL_MS * 2)
      })
      await flush()
      expect(api.teamComments.mock.calls.length).toBeGreaterThan(calls)
      expect(api.teamCommentsSeen).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("#2096：页面藏起来时不拉留言，切回前台马上拉一次", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    })
    const hidden = vi.spyOn(document, "hidden", "get")
    try {
      await openView()
      const calls = api.teamComments.mock.calls.length
      hidden.mockReturnValue(true)
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"))
      })
      await act(async () => {
        vi.advanceTimersByTime(COMMENTS_POLL_MS * 3)
      })
      await flush()
      expect(api.teamComments.mock.calls.length).toBe(calls)

      api.teamComments.mockResolvedValue(
        commentsPage([comment({ id: "c8", body: "while away" })])
      )
      hidden.mockReturnValue(false)
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"))
      })
      await flush()
      expect(api.teamComments.mock.calls.length).toBe(calls + 1)
      expect(
        document.querySelector("[data-comments-sidebar]")?.textContent
      ).toContain("while away")
    } finally {
      hidden.mockRestore()
      vi.useRealTimers()
    }
  })

  it("keeps what was typed while the comment was being sent", async () => {
    let resolveAdd: (c: TeamComment) => void = () => {}
    api.teamCommentAdd.mockImplementation(
      () =>
        new Promise<TeamComment>((resolve) => {
          resolveAdd = resolve
        })
    )
    await openView()
    fireEvent.change(composer(), { target: { value: "first" } })
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    // 请求还没回来时接着写：先在原文后面接着打，再整段换成下一条。
    fireEvent.change(composer(), { target: { value: "first and more" } })
    await act(async () => {
      resolveAdd(comment({ id: "c9", body: "first" }))
    })
    await flush()
    expect(composer().value).toBe("and more")

    api.teamCommentAdd.mockImplementation(
      () =>
        new Promise<TeamComment>((resolve) => {
          resolveAdd = resolve
        })
    )
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    fireEvent.change(composer(), { target: { value: "next one" } })
    await act(async () => {
      resolveAdd(comment({ id: "c10", body: "and more" }))
    })
    await flush()
    expect(composer().value).toBe("next one")
  })

  it("keeps an unsent comment draft after switching away and back", async () => {
    await openView()
    fireEvent.change(composer(), { target: { value: "QA draft" } })
    // 切到自己的会话：只读视图卸载；再从「分享给我」点开同一条。
    act(() => {
      useCoworkTeamStore.getState().closeSharedSession()
    })
    await flush()
    expect(
      screen.queryByPlaceholderText(
        "Leave a comment for Wang — it won't be sent to their agent"
      )
    ).toBeNull()
    act(() => {
      useCoworkTeamStore.getState().openSharedSession(TARGET)
    })
    await flush()
    expect(composer().value).toBe("QA draft")

    // 换一条分享：是它自己的（空的）草稿，不串。
    act(() => {
      useCoworkTeamStore.getState().openSharedSession({ ...TARGET, id: "43" })
    })
    await flush()
    expect(composer().value).toBe("")
    act(() => {
      useCoworkTeamStore.getState().openSharedSession(TARGET)
    })
    await flush()
    expect(composer().value).toBe("QA draft")
  })

  it("does not show another team account's comment draft", async () => {
    await openView()
    fireEvent.change(composer(), { target: { value: "old account" } })
    act(() => {
      useCoworkTeamStore.getState().closeSharedSession()
    })
    await flush()
    // 换了团队账号：同一个 owner/id 的会话，看到的不能是上一个账号的草稿。
    act(() => {
      useCoworkTeamStore.getState().setStatus({
        applicable: true,
        enabled: true,
        me: { name: "member-d", label: "Du" },
        leaderOf: [],
        portalUrl: "https://portal.example.com",
        admin: false,
      })
    })
    await flush()
    act(() => {
      useCoworkTeamStore.getState().openSharedSession(TARGET)
    })
    await flush()
    expect(composer().value).toBe("")
    fireEvent.change(composer(), { target: { value: "new account" } })

    // 换回原来的账号：它自己的草稿还在。
    makeAvailable()
    await flush()
    expect(composer().value).toBe("old account")
  })

  it("drops the draft once it is sent, keeping only what was typed after", async () => {
    let resolveAdd: (c: TeamComment) => void = () => {}
    api.teamCommentAdd.mockImplementation(
      () =>
        new Promise<TeamComment>((resolve) => {
          resolveAdd = resolve
        })
    )
    await openView()
    fireEvent.change(composer(), { target: { value: "first" } })
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    fireEvent.change(composer(), { target: { value: "first and more" } })
    await act(async () => {
      resolveAdd(comment({ id: "c9", body: "first" }))
    })
    await flush()
    act(() => {
      useCoworkTeamStore.getState().closeSharedSession()
    })
    await flush()
    act(() => {
      useCoworkTeamStore.getState().openSharedSession(TARGET)
    })
    await flush()
    expect(composer().value).toBe("and more")

    api.teamCommentAdd.mockResolvedValue(comment({ id: "c10" }))
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    await flush()
    act(() => {
      useCoworkTeamStore.getState().closeSharedSession()
    })
    await flush()
    act(() => {
      useCoworkTeamStore.getState().openSharedSession(TARGET)
    })
    await flush()
    expect(composer().value).toBe("")
  })

  it("clears the sent text from a reopened view when the send finishes", async () => {
    let resolveAdd: (c: TeamComment) => void = () => {}
    api.teamCommentAdd.mockImplementation(
      () =>
        new Promise<TeamComment>((resolve) => {
          resolveAdd = resolve
        })
    )
    await openView()
    fireEvent.change(composer(), { target: { value: "first" } })
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    // 还没发完就切走、再打开同一条：新留言框先读到的是旧草稿。
    act(() => {
      useCoworkTeamStore.getState().closeSharedSession()
    })
    await flush()
    act(() => {
      useCoworkTeamStore.getState().openSharedSession(TARGET)
    })
    await flush()
    expect(composer().value).toBe("first")
    // 上一次还没发完：新留言框不能再把同一段发一次。
    const sendButton = screen.getByRole("button", { name: "Send" })
    expect((sendButton as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(sendButton)
    fireEvent.keyDown(composer(), { key: "Enter", ctrlKey: true })
    await flush()
    expect(api.teamCommentAdd).toHaveBeenCalledTimes(1)
    await act(async () => {
      resolveAdd(comment({ id: "c9", body: "first" }))
    })
    await flush()
    // 发出去的字不能还留在新留言框里，不然再点发送就重复了。
    expect(composer().value).toBe("")
  })

  it("lets a reopened view resend once the earlier send failed", async () => {
    let rejectAdd: (e: unknown) => void = () => {}
    api.teamCommentAdd.mockImplementation(
      () =>
        new Promise<TeamComment>((_resolve, reject) => {
          rejectAdd = reject
        })
    )
    await openView()
    fireEvent.change(composer(), { target: { value: "first" } })
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    act(() => {
      useCoworkTeamStore.getState().closeSharedSession()
    })
    await flush()
    act(() => {
      useCoworkTeamStore.getState().openSharedSession(TARGET)
    })
    await flush()
    const button = () =>
      screen.getByRole("button", { name: "Send" }) as HTMLButtonElement
    expect(button().disabled).toBe(true)
    await act(async () => {
      rejectAdd(new Error("offline"))
    })
    await flush()
    // 没发出去：字留着，按钮恢复能点。
    expect(composer().value).toBe("first")
    expect(button().disabled).toBe(false)
  })

  it("keeps a target picked while the previous comment was being sent", async () => {
    api.teamComments.mockResolvedValue(commentsPage([comment({ id: "c1" })]))
    let resolveAdd: (c: TeamComment) => void = () => {}
    api.teamCommentAdd.mockImplementation(
      () =>
        new Promise<TeamComment>((resolve) => {
          resolveAdd = resolve
        })
    )
    await openView()
    fireEvent.change(composer(), { target: { value: "first" } })
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    // 请求还没回来时，选了下一条要回复的留言。
    fireEvent.click(screen.getByRole("button", { name: "Reply" }))
    await act(async () => {
      resolveAdd(comment({ id: "c9", body: "first" }))
    })
    await flush()
    expect(document.querySelector("[data-comment-target]")?.textContent).toBe(
      "Replying to Li"
    )

    api.teamCommentAdd.mockResolvedValue(comment({ id: "c10" }))
    fireEvent.change(composer(), { target: { value: "second" } })
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    await flush()
    expect(api.teamCommentAdd).toHaveBeenLastCalledWith(
      "member-a",
      "42",
      "second",
      { replyTo: "c1", seenUpTo: 0 }
    )
  })

  it("reloads when a later summary still has unread comments, even with the same count", async () => {
    makeAvailable()
    setSummary([{ id: "42", count: 1, mine: false }])
    await openView()
    expect(api.teamComments).toHaveBeenCalledTimes(1)

    // 拉过、标过已读以后，下一次轮询又说有一条未读：是新来的，条数虽然一样。
    api.teamComments.mockResolvedValue(
      commentsPage([comment({ id: "c7", body: "new one" })])
    )
    setSummary([{ id: "42", count: 1, mine: false }])
    await flush()
    expect(api.teamComments).toHaveBeenCalledTimes(2)
    expect(screen.getByText("new one")).toBeTruthy()
  })
})

// ─── 完成标准 10：自己会话的留言栏和「交给我的智能体」 ──────────────────────

/** 一个会话面板的替身：真的排队区，`onForward` 和面板里一样只入队。 */
function OwnConversation({ conversationId }: { conversationId: number }) {
  const { queue, enqueue } = useMessageQueue(null)
  const onForward = useCallback(
    (text: string) =>
      enqueue({ blocks: [{ type: "text", text }], displayText: text }, null),
    [enqueue]
  )
  return (
    <div>
      <SessionCommentsButton conversationId={conversationId} />
      <OwnSessionComments
        conversationId={conversationId}
        isActive
        onForward={onForward}
      />
      <ul data-testid="queue">
        {queue.map((item) => (
          <li key={item.id}>{item.draft.displayText}</li>
        ))}
      </ul>
    </div>
  )
}

function queueItems(): string[] {
  return Array.from(screen.getByTestId("queue").querySelectorAll("li")).map(
    (li) => li.textContent ?? ""
  )
}

describe("own conversation comments", () => {
  it("unavailable: no Comments entry, no panel, no request", async () => {
    wrap(<OwnConversation conversationId={7} />)
    act(() => {
      useOwnCommentsStore.getState().open("7")
    })
    await flush()
    expect(document.querySelector("[data-session-comments-button]")).toBeNull()
    expect(document.querySelector("[data-comments-sidebar]")).toBeNull()
    expect(api.teamComments).not.toHaveBeenCalled()
  })

  it("#3029：留言栏开着时缩到手机宽度，不画留言栏；拉回桌面宽度照原样回来", async () => {
    makeAvailable()
    const view = wrap(<OwnConversation conversationId={7} />)
    act(() => {
      useOwnCommentsStore.getState().open("7")
    })
    await flush()
    expect(document.querySelector("[data-comments-sidebar]")).not.toBeNull()

    mobile.value = true
    view.rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <OwnConversation conversationId={7} />
      </NextIntlClientProvider>
    )
    await flush()
    expect(document.querySelector("[data-comments-sidebar]")).toBeNull()
    // 只是不画，开着的状态还记着。
    expect(useOwnCommentsStore.getState().openFor).toBe("7")

    mobile.value = false
    view.rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <OwnConversation conversationId={7} />
      </NextIntlClientProvider>
    )
    await flush()
    expect(document.querySelector("[data-comments-sidebar]")).not.toBeNull()
  })

  it("the header entry reads Comments (N new) from summary and opens the panel", async () => {
    makeAvailable()
    setSummary([{ id: "7", count: 2, mine: true }])
    wrap(<OwnConversation conversationId={7} />)
    const button = document.querySelector<HTMLButtonElement>(
      "[data-session-comments-button]"
    )!
    expect(button.textContent).toBe("Comments (2 new)")
    expect(api.teamComments).not.toHaveBeenCalled()
    fireEvent.click(button)
    await flush()
    expect(document.querySelector("[data-comments-sidebar]")).not.toBeNull()
    expect(api.teamComments).toHaveBeenCalledWith("member-c", "7", 0)
    expect(api.teamCommentsSeen).toHaveBeenCalledWith("member-c", "7", 0)
  })

  it("#1390：留言栏拉到留言、comments_seen 成功后，顶栏马上变回「留言」，store 里这个会话清零", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"] })
    try {
      makeAvailable()
      setSummary([
        { id: "7", count: 2, mine: true },
        { id: "8", count: 1, mine: true },
      ])
      api.teamComments.mockResolvedValue(
        commentsPage([comment({ id: "c5" })], true)
      )
      wrap(<OwnConversation conversationId={7} />)
      const button = () =>
        document.querySelector<HTMLButtonElement>(
          "[data-session-comments-button]"
        )!
      expect(button().getAttribute("aria-label")).toBe("Comments (2 new)")
      act(() => useOwnCommentsStore.getState().open("7"))
      await flush()
      expect(api.teamCommentsSeen).toHaveBeenCalledWith("member-c", "7", 0)
      // 没推进任何定时器（没有新一次轮询），提示已经消失。
      expect(button().getAttribute("aria-label")).toBe("Comments")
      const unread = useCoworkTeamStore.getState().summary!.commentUnread
      expect(unread.sessions.map((s) => s.id)).toEqual(["8"])
      expect(unread.total).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("#1390：comments_seen 失败时不清本地的未读数", async () => {
    makeAvailable()
    setSummary([{ id: "7", count: 2, mine: true }])
    api.teamCommentsSeen.mockRejectedValue(new Error("boom"))
    wrap(<OwnConversation conversationId={7} />)
    act(() => useOwnCommentsStore.getState().open("7"))
    await flush()
    expect(
      document
        .querySelector("[data-session-comments-button]")!
        .getAttribute("aria-label")
    ).toBe("Comments (2 new)")
  })

  it("#1390：只读看同事会话时拉到留言不动 summary 里的未读（只清自己的会话）", async () => {
    makeAvailable()
    setSummary([{ id: "42", count: 1, mine: false }])
    act(() => useCoworkTeamStore.getState().openSharedSession(TARGET))
    wrap(<SharedSessionHost>{null}</SharedSessionHost>)
    await flush()
    expect(api.teamCommentsSeen).toHaveBeenCalledWith("member-a", "42", 0)
    expect(
      useCoworkTeamStore.getState().summary!.commentUnread.sessions
    ).toHaveLength(1)
  })

  it("no Give-to-my-agent when isOwner is false", async () => {
    makeAvailable()
    api.teamComments.mockResolvedValue(commentsPage([comment({})], false))
    wrap(<OwnConversation conversationId={7} />)
    act(() => useOwnCommentsStore.getState().open("7"))
    await flush()
    expect(document.querySelector("[data-comment-id]")).not.toBeNull()
    expect(document.querySelector("[data-comment-forward]")).toBeNull()
  })

  it("Give to my agent queues the comment once with the source line, then comment_forwarded", async () => {
    makeAvailable()
    api.teamComments.mockResolvedValue(
      commentsPage(
        [comment({ id: "c5", authorLabel: "Li", body: "try <b>*x*</b>" })],
        true
      )
    )
    wrap(<OwnConversation conversationId={7} />)
    act(() => useOwnCommentsStore.getState().open("7"))
    await flush()
    expect(queueItems()).toEqual([])

    const button = screen.getByRole("button", { name: "Give to my agent" })
    fireEvent.click(button)
    fireEvent.click(button)
    await flush()

    const expected =
      "以下是同事 Li 在这个会话上的留言，由我转给你：\n\ntry <b>*x*</b>"
    expect(forwardedCommentText("Li", "try <b>*x*</b>")).toBe(expected)
    expect(queueItems()).toEqual([expected])
    expect(api.teamCommentForwarded).toHaveBeenCalledTimes(1)
    expect(api.teamCommentForwarded).toHaveBeenCalledWith("7", "c5")
    const done = screen.getByRole("button", { name: "Given to agent" })
    expect((done as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(done)
    expect(queueItems()).toHaveLength(1)
  })

  it("after a refresh, a comment the server says was forwarded stays Given to agent and cannot be forwarded again", async () => {
    makeAvailable()
    api.teamComments.mockResolvedValue(
      commentsPage(
        [
          comment({ id: "c5", forwardedAt: "2026-11-23T09:05:00Z" }),
          comment({ id: "c6" }),
        ],
        true
      )
    )
    // 刷新：这次打开期间的内存记录是空的，只有服务器给的 forwardedAt。
    wrap(<OwnConversation conversationId={7} />)
    act(() => useOwnCommentsStore.getState().open("7"))
    await flush()

    const done = screen.getByRole("button", { name: "Given to agent" })
    expect((done as HTMLButtonElement).disabled).toBe(true)
    expect(
      done.closest("[data-comment-id]")?.getAttribute("data-comment-id")
    ).toBe("c5")
    fireEvent.click(done)
    await flush()
    expect(queueItems()).toEqual([])
    expect(api.teamCommentForwarded).not.toHaveBeenCalled()
    // 没转过的那条照旧能点。
    expect(
      screen.getAllByRole("button", { name: "Give to my agent" })
    ).toHaveLength(1)
  })

  // #2986 第 2 行：转交登记（comment_forwarded）失败看得见、能重试、刷新后补登。
  const PENDING_KEY = commentForwardPendingKey(
    { name: "member-c", portalUrl: "https://portal.example.com" },
    "member-c",
    "7"
  )

  it("#2986：登记失败时这条留言旁边显示「已放进排队区，登记没成功」和重试，点重试成功后提示消失", async () => {
    makeAvailable()
    api.teamComments.mockResolvedValue(
      commentsPage([comment({ id: "c5" })], true)
    )
    api.teamCommentForwarded.mockRejectedValueOnce(new Error("offline"))
    wrap(<OwnConversation conversationId={7} />)
    act(() => useOwnCommentsStore.getState().open("7"))
    await flush()
    fireEvent.click(screen.getByRole("button", { name: "Give to my agent" }))
    await flush()

    // 留言照样进了排队区，按钮是「已交」，旁边写明登记没成功。
    expect(queueItems()).toHaveLength(1)
    const done = screen.getByRole("button", { name: "Given to agent" })
    expect((done as HTMLButtonElement).disabled).toBe(true)
    const item = document.querySelector('[data-comment-id="c5"]')!
    expect(item.textContent).toContain("Added to the queue, but not recorded")
    expect(window.localStorage.getItem(PENDING_KEY)).toBe('["c5"]')

    fireEvent.click(screen.getByRole("button", { name: "Retry recording" }))
    await flush()
    expect(api.teamCommentForwarded).toHaveBeenCalledTimes(2)
    expect(api.teamCommentForwarded).toHaveBeenLastCalledWith("7", "c5")
    expect(item.textContent).not.toContain("not recorded")
    expect(screen.queryByRole("button", { name: "Retry recording" })).toBeNull()
    expect(window.localStorage.getItem(PENDING_KEY)).toBeNull()
    // 重试只补登记，不会再放进排队区。
    expect(queueItems()).toHaveLength(1)
  })

  it("#2986：刷新（重新挂载）后打开留言栏自动补登一次，期间按钮保持「已交」、不会再入队，成功后清掉本地记录", async () => {
    makeAvailable()
    api.teamComments.mockResolvedValue(
      commentsPage([comment({ id: "c5" })], true)
    )
    api.teamCommentForwarded.mockRejectedValueOnce(new Error("offline"))
    const first = wrap(<OwnConversation conversationId={7} />)
    act(() => useOwnCommentsStore.getState().open("7"))
    await flush()
    fireEvent.click(screen.getByRole("button", { name: "Give to my agent" }))
    await flush()
    expect(api.teamCommentForwarded).toHaveBeenCalledTimes(1)
    first.unmount()

    // 刷新：内存里的记录都没了，服务器也还没记下转交时间。
    act(() => useOwnCommentsStore.getState().reset())
    let finish: () => void = () => {}
    api.teamCommentForwarded.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finish = resolve))
    )
    wrap(<OwnConversation conversationId={7} />)
    act(() => useOwnCommentsStore.getState().open("7"))
    await flush()

    expect(api.teamCommentForwarded).toHaveBeenCalledTimes(2)
    expect(api.teamCommentForwarded).toHaveBeenLastCalledWith("7", "c5")
    // 补登还没回来：按钮是「已交」、点不了，排队区里没有新的。
    const done = screen.getByRole("button", { name: "Given to agent" })
    expect((done as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(done)
    expect(queueItems()).toEqual([])
    expect(
      screen.queryByRole("button", { name: "Give to my agent" })
    ).toBeNull()

    await act(async () => finish())
    await flush()
    expect(window.localStorage.getItem(PENDING_KEY)).toBeNull()
    expect(api.teamCommentForwarded).toHaveBeenCalledTimes(2)
    expect(
      document.querySelector('[data-comment-id="c5"]')!.textContent
    ).not.toContain("not recorded")
  })

  it("#2986：补登时留言已经删了（not_found），本地记录清掉、不再显示登记失败", async () => {
    makeAvailable()
    window.localStorage.setItem(PENDING_KEY, '["c9"]')
    api.teamComments.mockResolvedValue(
      commentsPage([comment({ id: "c5" })], true)
    )
    api.teamCommentForwarded.mockRejectedValueOnce({
      code: "not_found",
      message: "没有这条留言",
    })
    wrap(<OwnConversation conversationId={7} />)
    act(() => useOwnCommentsStore.getState().open("7"))
    await flush()
    expect(api.teamCommentForwarded).toHaveBeenCalledWith("7", "c9")
    expect(window.localStorage.getItem(PENDING_KEY)).toBeNull()
    expect(screen.queryByRole("button", { name: "Retry recording" })).toBeNull()
  })

  it("a polled new comment only updates the hint and thread; the queue stays as it was", async () => {
    makeAvailable()
    api.teamComments.mockResolvedValue(
      commentsPage([comment({ id: "c5" })], true)
    )
    wrap(<OwnConversation conversationId={7} />)
    act(() => useOwnCommentsStore.getState().open("7"))
    await flush()
    fireEvent.click(screen.getByRole("button", { name: "Give to my agent" }))
    await flush()
    expect(queueItems()).toHaveLength(1)

    api.teamComments.mockResolvedValue(
      commentsPage([comment({ id: "c5" }), comment({ id: "c6" })], true)
    )
    setSummary([{ id: "7", count: 1, mine: true }])
    await flush()

    // #1390：拉到新留言、标了已读后，提示在本地马上清掉（不等下一次轮询）。
    expect(api.teamCommentsSeen).toHaveBeenCalledTimes(2)
    expect(
      document.querySelector<HTMLButtonElement>(
        "[data-session-comments-button]"
      )!.textContent
    ).toBe("")
    expect(document.querySelectorAll("[data-comment-id]")).toHaveLength(2)
    expect(queueItems()).toHaveLength(1)
    expect(api.teamCommentForwarded).toHaveBeenCalledTimes(1)
  })
})

// ─── #1649：留言栏和对话并排，窄屏时先收起右侧辅助面板 ─────────────────────

describe("own conversation comments panel layout (#1649)", () => {
  let rowWidth = 0
  beforeEach(() => {
    aux.isOpen = false
    aux.setOpen.mockReset()
    aux.setOpen.mockImplementation((open) => {
      aux.isOpen = open
    })
    rowWidth = 0
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        const w = this.hasAttribute("data-testid") ? rowWidth : 0
        return {
          width: w,
          height: 600,
          top: 0,
          left: 0,
          right: w,
          bottom: 600,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect
      }
    )
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  /** 一行：对话列加留言栏，量的是这一行的宽度。 */
  function Row() {
    return (
      <div data-testid="row">
        <div />
        <OwnSessionComments conversationId={7} isActive onForward={() => {}} />
      </div>
    )
  }

  async function openPanel() {
    makeAvailable()
    wrap(<Row />)
    act(() => {
      useOwnCommentsStore.getState().open("7")
    })
    await flush()
    return document.querySelector<HTMLElement>("[data-comments-sidebar]")!
  }

  it("is a column in the row, not an overlay over the conversation and its top bar", async () => {
    const aside = await openPanel()
    expect(aside).not.toBeNull()
    expect(aside.className).not.toMatch(/(^|\s)absolute(\s|$)/)
    expect(aside.className).not.toMatch(/(^|\s)z-\d/)
    // 从顶栏下面开始，顶栏那一段不画留言栏的底色（不挡「分享」）。
    expect(aside.className).not.toMatch(/(^|\s)pt-\[var\(--glass-top-inset/)
    expect(aside.className).toMatch(/mt-\[var\(--glass-top-inset/)
  })

  it("wide enough: leaves the aux panel alone", async () => {
    aux.isOpen = true
    rowWidth = 1000
    await openPanel()
    expect(aux.setOpen).not.toHaveBeenCalled()
  })

  it("too narrow: closes the aux panel while open, and reopens it when the panel closes", async () => {
    aux.isOpen = true
    rowWidth = 600
    await openPanel()
    expect(aux.setOpen).toHaveBeenCalledWith(false)
    expect(aux.setOpen).toHaveBeenCalledTimes(1)
    act(() => {
      useOwnCommentsStore.getState().close()
    })
    await flush()
    expect(document.querySelector("[data-comments-sidebar]")).toBeNull()
    expect(aux.setOpen).toHaveBeenLastCalledWith(true)
    expect(aux.setOpen).toHaveBeenCalledTimes(2)
  })

  it("#3069 no room and the aux panel closed: overlays the conversation instead of squeezing it", async () => {
    aux.isOpen = false
    rowWidth = 600
    const aside = await openPanel()
    expect(aside.className).toMatch(/(^|\s)absolute(\s|$)/)
    expect(aside.className).toMatch(/(^|\s)end-0(\s|$)/)
    // 浮层也从顶栏下面开始。
    expect(aside.className).toMatch(/mt-\[var\(--glass-top-inset/)
    expect(aside.hasAttribute("data-comments-overlay")).toBe(true)
    // 地方不够时留言栏照旧开着（用户自己点开的），辅助面板不动。
    expect(aux.setOpen).not.toHaveBeenCalled()
  })

  it("#3069 enough room: stays a column beside the conversation", async () => {
    aux.isOpen = false
    rowWidth = 900
    const aside = await openPanel()
    expect(aside.className).not.toMatch(/(^|\s)absolute(\s|$)/)
    expect(aside.hasAttribute("data-comments-overlay")).toBe(false)
  })

  it("#3069 aux panel open and too narrow: still collapses the aux panel first, then overlays", async () => {
    aux.isOpen = true
    rowWidth = 600
    await openPanel()
    expect(aux.setOpen).toHaveBeenCalledWith(false)
    // 辅助面板收起后（测试里宽度不变，相当于文件栏还占着地方），改成浮层。
    act(() => {
      useOwnCommentsStore.getState().close()
      useOwnCommentsStore.getState().open("7")
    })
    await flush()
    const aside = document.querySelector<HTMLElement>(
      "[data-comments-sidebar]"
    )!
    expect(aside.className).toMatch(/(^|\s)absolute(\s|$)/)
  })

  it("too narrow but the aux panel was already closed: nothing to reopen", async () => {
    aux.isOpen = false
    rowWidth = 600
    await openPanel()
    act(() => {
      useOwnCommentsStore.getState().close()
    })
    await flush()
    expect(aux.setOpen).not.toHaveBeenCalled()
  })
})
