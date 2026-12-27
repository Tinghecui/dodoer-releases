import { beforeEach, describe, expect, it, vi } from "vitest"

const env = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: env.call }),
}))
vi.mock("@/lib/telemetry", () => ({ reportError: vi.fn() }))

import {
  INBOX_INTENT_RESULTS,
  INBOX_ITEMS_CAPABILITY,
  inboxItemsSupported,
  normalizeTeamInboxItem,
  normalizeTeamInboxItems,
  teamInboxItemHandle,
  teamInboxItems,
  teamInboxItemsRead,
} from "./inbox-items"
import {
  COWORK_TEAM_COMMAND,
  normalizeTeamStatus,
  normalizeTeamSummary,
  teamCommentAdd,
} from "./team"

// 和控制面 inbox_items 一样形状的一条（账户都是编的：alice、bob）。
const REQUEST = {
  id: 7,
  kind: "request",
  owner: "alice",
  ownerLabel: "爱丽丝",
  session: "75",
  title: "修登录",
  actor: "alice",
  actorLabel: "爱丽丝",
  intent: "review",
  excerpt: "帮我验收一下",
  count: 1,
  createdAt: "2026-12-15T08:00:00.000Z",
  updatedAt: "2026-12-15T08:00:00.000Z",
  read: false,
  handledAt: null,
  result: null,
}

function lastCall(): [string, Record<string, unknown>] {
  const calls = env.call.mock.calls
  return calls[calls.length - 1] as [string, Record<string, unknown>]
}

describe("宽容地读条目", () => {
  it("按契约读出一条请求，条目号成文字", () => {
    expect(normalizeTeamInboxItem(REQUEST)).toEqual({
      ...REQUEST,
      id: "7",
    })
  })

  it("认不出的种类、没有条目号或会话号的丢掉；认不出的意图、结果当没有", () => {
    const r = normalizeTeamInboxItems({
      todo: [
        REQUEST,
        { ...REQUEST, id: 8, kind: "weird" },
        { ...REQUEST, id: undefined },
        { ...REQUEST, id: 9, session: "" },
      ],
      related: [
        { ...REQUEST, id: 10, kind: "receipt", intent: "?", result: "odd" },
        "not an object",
      ],
    })
    expect(r.todo.map((x) => x.id)).toEqual(["7"])
    expect(r.related.map((x) => [x.id, x.intent, x.result])).toEqual([
      ["10", null, null],
    ])
    expect(normalizeTeamInboxItems(null)).toEqual({ todo: [], related: [] })
  })

  it("缺名字时用登录名；条数至少是 1；read 只认 true", () => {
    const item = normalizeTeamInboxItem({
      id: 3,
      kind: "mention",
      session: "12",
      owner: "bob",
      actor: "alice",
      count: -2,
      read: "yes",
    })
    expect(item).toMatchObject({
      ownerLabel: "bob",
      actorLabel: "alice",
      count: 1,
      read: false,
      intent: null,
      handledAt: null,
    })
  })

  it("summary.inboxItems：服务端回了才有这个字段，老控制面不回就没有", () => {
    expect(
      normalizeTeamSummary({ inboxItems: { todo: 2, unread: 5.7 } }).inboxItems
    ).toEqual({ todo: 2, unread: 5 })
    expect("inboxItems" in normalizeTeamSummary({})).toBe(false)
    expect("inboxItems" in normalizeTeamSummary({ inboxItems: [1] })).toBe(
      false
    )
  })

  it("有没有条目看 status.capabilities 里的 inbox_items，和控制面同名；老控制面没有", () => {
    expect(INBOX_ITEMS_CAPABILITY).toBe("inbox_items")
    expect(
      inboxItemsSupported(
        normalizeTeamStatus({
          capabilities: ["ai_accounts", "project_invites", "inbox_items"],
        })
      )
    ).toBe(true)
    expect(
      inboxItemsSupported(
        normalizeTeamStatus({
          capabilities: ["ai_accounts", "project_invites"],
        })
      )
    ).toBe(false)
    expect(inboxItemsSupported(normalizeTeamStatus({}))).toBe(false)
    expect(inboxItemsSupported({})).toBe(false)
    expect(inboxItemsSupported(null)).toBe(false)
  })

  it("每种请求能怎么处理和控制面一致", () => {
    expect(INBOX_INTENT_RESULTS).toEqual({
      look: ["seen"],
      review: ["pass", "issue"],
      takeover: ["accept", "decline"],
    })
  })
})

describe("发请求", () => {
  beforeEach(() => {
    env.call.mockReset()
  })

  it("inbox_items 读两栏", async () => {
    env.call.mockResolvedValue({ todo: [REQUEST], related: [] })
    const r = await teamInboxItems()
    expect(lastCall()).toEqual([COWORK_TEAM_COMMAND, { op: "inbox_items" }])
    expect(r.todo.map((x) => x.id)).toEqual(["7"])
  })

  it("inbox_item_read 把条目号发成数字", async () => {
    env.call.mockResolvedValue({ read: 1, skipped: 1 })
    expect(await teamInboxItemsRead(["7", "12"])).toEqual({
      read: 1,
      skipped: 1,
    })
    expect(lastCall()[1]).toEqual({ op: "inbox_item_read", ids: [7, 12] })
  })

  it("条目号不是正整数的不发请求", async () => {
    await expect(teamInboxItemsRead(["7a"])).rejects.toMatchObject({
      code: "invalid",
    })
    await expect(teamInboxItemHandle("-1", "seen")).rejects.toMatchObject({
      code: "invalid",
    })
    expect(env.call).not.toHaveBeenCalled()
  })

  it("inbox_item_handle 发条目号和结果，读回 changed 和那一条", async () => {
    env.call.mockResolvedValue({
      changed: true,
      item: {
        ...REQUEST,
        handledAt: "2026-12-15T09:00:00.000Z",
        result: "pass",
      },
    })
    const r = await teamInboxItemHandle("7", "pass")
    expect(lastCall()[1]).toEqual({
      op: "inbox_item_handle",
      id: 7,
      result: "pass",
    })
    expect([r.changed, r.item?.result, r.item?.handledAt]).toEqual([
      true,
      "pass",
      "2026-12-15T09:00:00.000Z",
    ])
  })

  it("inbox_item_handle 带着附的话；没写就不带 note", async () => {
    env.call.mockResolvedValue({ changed: true, item: REQUEST })
    await teamInboxItemHandle("7", "issue", "step 3 fails")
    expect(lastCall()[1]).toEqual({
      op: "inbox_item_handle",
      id: 7,
      result: "issue",
      note: "step 3 fails",
    })
    await teamInboxItemHandle("7", "pass", "")
    expect(lastCall()[1]).toEqual({
      op: "inbox_item_handle",
      id: 7,
      result: "pass",
    })
  })

  it("comment_add 回了没通知到的人（mentionSkipped）就带上；都通知到了就没有这个字段", async () => {
    const comment = {
      id: 9,
      seq: null,
      parentId: null,
      author: "alice",
      authorLabel: "爱丽丝",
      body: "@sun hi",
      createdAt: "2026-12-15T08:00:00.000Z",
      mine: true,
      canDelete: true,
    }
    env.call.mockResolvedValue({
      ...comment,
      mentionSkipped: [{ name: "sun", label: "小孙" }, { label: "no name" }],
    })
    const added = await teamCommentAdd("alice", "75", "@sun hi")
    expect(added.mentionSkipped).toEqual([{ name: "sun", label: "小孙" }])
    env.call.mockResolvedValue({ ...comment, mentionSkipped: [] })
    expect(
      "mentionSkipped" in (await teamCommentAdd("alice", "75", "hi"))
    ).toBe(false)
  })

  it("登录过期（signedOut）抛 signed_out，不当正常结果", async () => {
    env.call.mockResolvedValue({ signedOut: true })
    await expect(teamInboxItems()).rejects.toMatchObject({
      code: "signed_out",
    })
  })
})
