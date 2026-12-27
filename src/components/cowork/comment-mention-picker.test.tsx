import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import zhMessages from "@/i18n/messages/zh-CN.json"
import type { TeamComment, TeamTargets } from "@/lib/cowork/team"
import {
  applyMention,
  mentionMatches,
  mentionQuery,
} from "./comment-mention-picker"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"
import { CommentComposer, useSessionComments } from "./session-comments"

const api = vi.hoisted(() => ({
  teamTargets: vi.fn<() => Promise<TeamTargets>>(),
  teamComments: vi.fn(),
  teamCommentsSeen: vi.fn(),
  teamCommentAdd: vi.fn(),
}))
vi.mock("@/lib/cowork/team", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/cowork/team")>()
  return {
    ...actual,
    teamTargets: api.teamTargets,
    teamComments: api.teamComments,
    teamCommentsSeen: api.teamCommentsSeen,
    teamCommentAdd: api.teamCommentAdd,
  }
})
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: vi.fn() }),
}))

const USERS = [
  { name: "lee", label: "Lee" },
  { name: "dana", label: "Dana" },
  { name: "sun", label: "小孙" },
]

beforeEach(() => {
  api.teamTargets.mockResolvedValue({ users: USERS, groups: [] })
  localStorage.clear()
})

afterEach(() => {
  vi.clearAllMocks()
})

describe("@ 的写法", () => {
  it("光标前面是行首或空白后的 @ 才算在打 @；邮箱不算", () => {
    expect(mentionQuery("@", 1)).toEqual({ start: 0, query: "" })
    expect(mentionQuery("hi @le", 6)).toEqual({ start: 3, query: "le" })
    expect(mentionQuery("line\n@d", 7)).toEqual({ start: 5, query: "d" })
    expect(mentionQuery("mail me@le", 10)).toBeNull()
    expect(mentionQuery("@le done", 8)).toBeNull()
    expect(mentionQuery("hi @le", 3)).toBeNull()
  })

  it("按登录名开头或显示名包含筛", () => {
    expect(mentionMatches(USERS, "").map((u) => u.name)).toEqual([
      "lee",
      "dana",
      "sun",
    ])
    expect(mentionMatches(USERS, "d").map((u) => u.name)).toEqual(["dana"])
    expect(mentionMatches(USERS, "孙").map((u) => u.name)).toEqual(["sun"])
  })

  it("选了以后把 @ 到光标那段换成 @登录名 和一个空格", () => {
    expect(applyMention("hi @le there", 6, 3, "lee")).toEqual({
      text: "hi @lee  there",
      caret: 8,
    })
  })
})

function fakeApi(extra: Record<string, unknown> = {}) {
  return {
    draftKey: "test-draft",
    page: null,
    error: null,
    target: null,
    setTarget: vi.fn(),
    add: vi.fn(async () => true),
    addError: null,
    sending: false,
    remove: vi.fn(),
    retry: vi.fn(),
    ...extra,
  }
}

describe("useSessionComments 带回没通知到的人", () => {
  const COMMENT: TeamComment = {
    id: "9",
    seq: null,
    parentId: null,
    author: "alice",
    authorLabel: "Alice",
    former: false,
    body: "@sun hi",
    createdAt: "2026-12-15T08:00:00.000Z",
    mine: true,
    canDelete: true,
    anchor: null,
    forwardedAt: null,
  }

  it("发完留言把 mentionSkipped 交给留言框；下一次发送先清掉", async () => {
    api.teamComments.mockResolvedValue({
      isOwner: false,
      ids: [],
      comments: [],
    })
    api.teamCommentsSeen.mockResolvedValue({})
    api.teamCommentAdd
      .mockResolvedValueOnce({
        ...COMMENT,
        mentionSkipped: [{ name: "sun", label: "小孙" }],
      })
      .mockResolvedValueOnce(COMMENT)
    const { result } = renderHook(() =>
      useSessionComments("alice", "75", false)
    )
    await act(async () => {
      await result.current.add("@sun hi")
    })
    expect(result.current.mentionSkipped).toEqual([
      { name: "sun", label: "小孙" },
    ])
    await act(async () => {
      await result.current.add("hi again")
    })
    expect(result.current.mentionSkipped).toEqual([])
  })
})

/** 探测写进来的 status：新控制面带 `inbox_items`，老控制面给空的。 */
function signIn(capabilities: string[]) {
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
  })
}

describe("留言框里 @ 人", () => {
  beforeEach(() => signIn(["inbox_items"]))
  afterEach(() => useCoworkTeamStore.getState().reset())

  it("老控制面（capabilities 没有 inbox_items）：打 @ 不弹、不拉名单（@ 不会通知任何人）", () => {
    signIn(["ai_accounts", "project_invites"])
    // 草稿按 draftKey 留在内存里：用自己的，免得下一个测试打同样的字不触发 change。
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <CommentComposer
          api={fakeApi({ draftKey: "old-server-draft" })}
          placeholder="Leave a comment"
        />
      </NextIntlClientProvider>
    )
    const box = screen.getByLabelText("Leave a comment") as HTMLTextAreaElement
    fireEvent.change(box, {
      target: { value: "please @d", selectionStart: 9, selectionEnd: 9 },
    })
    expect(document.querySelector("[data-comment-mention-picker]")).toBeNull()
    expect(api.teamTargets).not.toHaveBeenCalled()
  })

  it("打 @ 弹出能提到的人（复用 targets），点一个插进去", async () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <CommentComposer api={fakeApi()} placeholder="Leave a comment" />
      </NextIntlClientProvider>
    )
    const box = screen.getByLabelText("Leave a comment") as HTMLTextAreaElement
    fireEvent.change(box, {
      target: { value: "please @d", selectionStart: 9, selectionEnd: 9 },
    })
    await waitFor(() =>
      expect(
        document.querySelector('[data-comment-mention="dana"]')
      ).not.toBeNull()
    )
    expect(api.teamTargets).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-comment-mention="lee"]')).toBeNull()
    fireEvent.click(document.querySelector('[data-comment-mention="dana"]')!)
    expect(box.value).toBe("please @dana ")
    expect(document.querySelector("[data-comment-mention-picker]")).toBeNull()
  })

  it("Esc 收起这一次；没在打 @ 时不拉名单", async () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <CommentComposer api={fakeApi()} placeholder="Leave a comment" />
      </NextIntlClientProvider>
    )
    const box = screen.getByLabelText("Leave a comment") as HTMLTextAreaElement
    fireEvent.change(box, {
      target: { value: "plain text", selectionStart: 10, selectionEnd: 10 },
    })
    expect(api.teamTargets).not.toHaveBeenCalled()
    fireEvent.change(box, {
      target: { value: "@", selectionStart: 1, selectionEnd: 1 },
    })
    await waitFor(() =>
      expect(
        document.querySelector("[data-comment-mention-picker]")
      ).not.toBeNull()
    )
    fireEvent.keyDown(box, { key: "Escape" })
    expect(document.querySelector("[data-comment-mention-picker]")).toBeNull()
  })

  it("发出去以后有人没通知到：写明他们看不到这个会话", () => {
    render(
      <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
        <CommentComposer
          api={fakeApi({
            mentionSkipped: [
              { name: "sun", label: "小孙" },
              { name: "dana", label: "Dana" },
            ],
          })}
          placeholder="留言"
        />
      </NextIntlClientProvider>
    )
    expect(
      document.querySelector("[data-comment-mention-skipped]")?.textContent
    ).toBe("小孙、Dana 看不到这个会话，没有通知他们")
  })
})
