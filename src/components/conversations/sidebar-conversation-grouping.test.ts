import { describe, expect, it } from "vitest"
import type { DbConversationSummary } from "@/lib/types"
import {
  FOLDER_PAGE_SIZE,
  applyReorder,
  buildOwnerHeaderIndex,
  buildRows,
  compareByAttention,
  computeStickyState,
  conversationRowTimestamp,
  flatIndexOfConversation,
  folderHeaderFlatIndices,
  formatRelative,
  groupByFolderWithReuse,
  headerIndexForFolder,
  hiddenAsCompleted,
  mergeChildrenById,
  nextHeaderAfter,
  pointerYToTargetIndex,
  RECENT_PAGE_SIZE,
  reuseSelected,
  reuseSet,
  selectChatConversationsWithReuse,
  selectFolderConversations,
  selectPinnedWithReuse,
  selectRecentConversationsWithReuse,
  worktreeChildrenByParent,
  withQueuedFirst,
  worktreeHeaderAlias,
  type ConversationRow,
  type SidebarRow,
} from "./sidebar-conversation-grouping"
import {
  isConversationActive,
  replaceServerBackgroundPending,
  useBackgroundPendingStore,
} from "@/stores/background-pending-store"

const MINUTE = 60_000

function conv(
  id: number,
  folderId: number,
  overrides: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  const createdAt = new Date(1_700_000_000_000 + id * MINUTE).toISOString()
  return {
    id,
    folder_id: folderId,
    title: `conv-${id}`,
    title_locked: false,
    agent_type: "claude_code",
    status: "pending",
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 0,
    child_count: 0,
    created_at: createdAt,
    updated_at: createdAt,
    pinned_at: null,
    ...overrides,
  }
}

describe("formatRelative", () => {
  const now = 1_700_000_000_000

  it("returns an empty string for an unparseable timestamp", () => {
    expect(formatRelative("", now)).toBe("")
    expect(formatRelative("not-a-date", now)).toBe("")
  })

  it("buckets the elapsed time into compact units", () => {
    expect(formatRelative(new Date(now - 30_000).toISOString(), now)).toBe(
      "now"
    )
    expect(formatRelative(new Date(now - 5 * MINUTE).toISOString(), now)).toBe(
      "5m"
    )
    expect(
      formatRelative(new Date(now - 3 * 60 * MINUTE).toISOString(), now)
    ).toBe("3h")
    expect(
      formatRelative(new Date(now - 2 * 24 * 60 * MINUTE).toISOString(), now)
    ).toBe("2d")
  })

  it("is deterministic for a given `now` regardless of the wall clock", () => {
    const iso = new Date(now - 5 * MINUTE).toISOString()
    // Same inputs → identical string, which is what keeps the card memo hit
    // across re-renders within one minute.
    expect(formatRelative(iso, now)).toBe(formatRelative(iso, now))
  })

  it("ages the label when `now` crosses a unit boundary", () => {
    const iso = new Date(now - 59 * MINUTE).toISOString()
    expect(formatRelative(iso, now)).toBe("59m")
    expect(formatRelative(iso, now + MINUTE)).toBe("1h")
  })

  // 每一档的边界：0、59 秒、1 分、59 分、1 小时、23 小时、1 天、29 天、
  // 1 个月、11 个月、1 年。
  const HOUR = 60 * MINUTE
  const DAY = 24 * HOUR
  const STEPS: [number, string, string, string][] = [
    [0, "now", "刚刚", "剛剛"],
    [59_000, "now", "刚刚", "剛剛"],
    [MINUTE, "1m", "1分钟", "1分鐘"],
    [59 * MINUTE, "59m", "59分钟", "59分鐘"],
    [HOUR, "1h", "1小时", "1小時"],
    [23 * HOUR, "23h", "23小时", "23小時"],
    [DAY, "1d", "1天", "1天"],
    [29 * DAY, "29d", "29天", "29天"],
    [30 * DAY, "1mo", "1个月", "1個月"],
    [11 * 30 * DAY, "11mo", "11个月", "11個月"],
    [12 * 30 * DAY, "1y", "1年", "1年"],
  ]

  it("writes Chinese compact units in zh-CN and zh-TW", () => {
    for (const [ago, , cn, tw] of STEPS) {
      const iso = new Date(now - ago).toISOString()
      expect(formatRelative(iso, now, "zh-CN"), `zh-CN ${ago}`).toBe(cn)
      expect(formatRelative(iso, now, "zh-TW"), `zh-TW ${ago}`).toBe(tw)
    }
  })

  it("every other locale reads exactly as before", () => {
    for (const [ago, en] of STEPS) {
      const iso = new Date(now - ago).toISOString()
      expect(formatRelative(iso, now), `default ${ago}`).toBe(en)
      for (const locale of ["en", "ja", "ko", "de", "ar"]) {
        expect(formatRelative(iso, now, locale), `${locale} ${ago}`).toBe(en)
      }
    }
    expect(formatRelative("", now, "zh-CN")).toBe("")
  })
})

describe("conversationRowTimestamp", () => {
  // Created long ago, touched recently: the two stamps disagree, so every
  // assertion pins which one a row's label reads.
  const created = new Date(1_000).toISOString()
  const updated = new Date(9_000_000).toISOString()
  const parent = conv(1, 10, {
    child_count: 1,
    created_at: created,
    updated_at: updated,
  })
  const kid = conv(2, 10, {
    parent_id: 1,
    created_at: created,
    updated_at: updated,
  })
  // The parent is listed under its folder and in Recent, expanded both times,
  // so each conversation comes out twice: its canonical row, then its Recent
  // copy.
  const rows = buildRows({
    pinned: [],
    pinnedExpanded: true,
    orderedFolderIds: [10],
    byFolder: new Map([[10, [parent]]]),
    folderExpanded: { 10: true },
    folderTotalCounts: new Map([[10, 1]]),
    foldersExpanded: true,
    chatConversations: [],
    chatsExpanded: true,
    recentConversations: [parent],
    showRecent: true,
    conversationExpanded: new Set([1]),
    childrenByParent: new Map([[1, [kid]]]),
  }).filter((r): r is ConversationRow => r.kind === "conversation")
  const parents = rows.filter((r) => r.conversation.id === 1)
  const kids = rows.filter((r) => r.conversation.id === 2)

  it("reads the last activity on Recent's own rows, whatever the sort mode", () => {
    expect(parents.map((r) => r.recent ?? false)).toEqual([false, true])
    expect(conversationRowTimestamp(parents[1])).toBe(updated)
  })

  it("reads the last activity under the folder too, whatever the sort mode", () => {
    // #1557：文件夹下的行和「最近」里的同一个会话写同一个时间，回完一轮两处都是「刚刚」。
    expect(conversationRowTimestamp(parents[0])).toBe(updated)
    expect(conversationRowTimestamp(parents[0])).toBe(
      conversationRowTimestamp(parents[1])
    )
  })

  it("reads the last activity on sub-sessions too", () => {
    // #1557：「所有地方」都显示最后一次活动。子会话在父会话下面照旧按创建顺序排，
    // 时间却读最近活动：子会话又跑了一轮，文件夹下和「最近」里都写「刚刚」。
    expect(kids.map((r) => [r.depth, r.recent ?? false])).toEqual([
      [1, false],
      [1, true],
    ])
    expect(kids.map((r) => conversationRowTimestamp(r))).toEqual([
      updated,
      updated,
    ])
  })

  it("reads the last activity on worktree rows nested under their repo", () => {
    // Under Show worktrees a repo's own rows and its worktree's rows both sit
    // at depth 1; they read their last activity like every other row.
    const rootConv = conv(5, 10, { created_at: created, updated_at: updated })
    const wtConv = conv(6, 11, { created_at: created, updated_at: updated })
    const nested = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([
        [10, [rootConv]],
        [11, [wtConv]],
      ]),
      folderExpanded: {},
      folderTotalCounts: new Map([
        [10, 1],
        [11, 1],
      ]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      containerChildren: new Map([[10, [11]]]),
    }).filter((r): r is ConversationRow => r.kind === "conversation")
    expect(nested.map((r) => [r.conversation.id, r.depth])).toEqual([
      [5, 1],
      [6, 1],
    ])
    expect(nested.map((r) => conversationRowTimestamp(r))).toEqual([
      updated,
      updated,
    ])
  })

  it("reads the last activity on Chat rows, which are sorted by it", () => {
    const chat = conv(3, 99, {
      kind: "chat",
      created_at: created,
      updated_at: updated,
    })
    // Pinned chats leave the Chat bucket for Pinned, which is ordered by pin
    // time; like every other row they read their last activity (#1557).
    const pinnedChat = conv(4, 99, {
      kind: "chat",
      created_at: created,
      updated_at: updated,
      pinned_at: updated,
    })
    const chatRows = buildRows({
      pinned: [pinnedChat],
      pinnedExpanded: true,
      orderedFolderIds: [],
      byFolder: new Map(),
      folderExpanded: {},
      folderTotalCounts: new Map(),
      foldersExpanded: true,
      chatConversations: [chat],
      chatsExpanded: true,
    }).filter((r): r is ConversationRow => r.kind === "conversation")
    expect(chatRows.map((r) => r.conversation.id)).toEqual([4, 3])
    expect(chatRows.map((r) => conversationRowTimestamp(r))).toEqual([
      updated,
      updated,
    ])
  })
})

describe("groupByFolderWithReuse", () => {
  it("groups by folder and sorts each bucket by created-at descending", () => {
    const list = [conv(1, 10), conv(3, 10), conv(2, 20), conv(4, 10)]
    const grouped = groupByFolderWithReuse(list, "created", new Map())

    expect([...grouped.keys()].sort()).toEqual([10, 20])
    expect(grouped.get(10)!.map((c) => c.id)).toEqual([4, 3, 1])
    expect(grouped.get(20)!.map((c) => c.id)).toEqual([2])
  })

  it("sorts by updated-at descending in updated mode", () => {
    const a = conv(1, 10, { updated_at: new Date(1000).toISOString() })
    const b = conv(2, 10, { updated_at: new Date(5000).toISOString() })
    const grouped = groupByFolderWithReuse([a, b], "updated", new Map())
    expect(grouped.get(10)!.map((c) => c.id)).toEqual([2, 1])
  })

  it("reuses the prior bucket array for folders whose membership is unchanged", () => {
    const a1 = conv(1, 10)
    const a2 = conv(2, 10)
    const b1 = conv(3, 20)
    const first = groupByFolderWithReuse([a1, a2, b1], "created", new Map())

    // Simulate a status event on folder 10: one summary is replaced by a new
    // object (slice + spread), every other summary keeps its identity.
    const a2Patched = { ...a2, status: "completed" }
    const second = groupByFolderWithReuse([a1, a2Patched, b1], "created", first)

    // Folder 20 is untouched → same array reference (memo can bail out).
    expect(second.get(20)).toBe(first.get(20))
    // Folder 10 changed → a fresh array reference.
    expect(second.get(10)).not.toBe(first.get(10))
    // …but the untouched summary inside folder 10 keeps its object identity,
    // so its card memo still bails out.
    expect(second.get(10)).toContain(a1)
    expect(second.get(10)).toContain(a2Patched)
    expect(second.get(10)).not.toContain(a2)
  })

  it("reuses every bucket when nothing changed at all", () => {
    const list = [conv(1, 10), conv(2, 20)]
    const first = groupByFolderWithReuse(list, "created", new Map())
    const second = groupByFolderWithReuse(list, "created", first)
    expect(second.get(10)).toBe(first.get(10))
    expect(second.get(20)).toBe(first.get(20))
  })

  it("merges worktree child folders into their parent bucket", () => {
    // folder 11 + 12 are worktrees of root folder 10.
    const childToParent = new Map<number, number>([
      [11, 10],
      [12, 10],
    ])
    const list = [conv(1, 10), conv(2, 11), conv(3, 12), conv(4, 20)]
    const grouped = groupByFolderWithReuse(
      list,
      "created",
      new Map(),
      childToParent
    )

    // No child folder gets its own bucket; everything lands under the root (10).
    expect([...grouped.keys()].sort((a, b) => a - b)).toEqual([10, 20])
    expect(
      grouped
        .get(10)!
        .map((c) => c.id)
        .sort()
    ).toEqual([1, 2, 3])
    // The merge never rewrites folder_id — each conversation keeps its own.
    const merged = grouped.get(10)!
    expect(merged.find((c) => c.id === 2)!.folder_id).toBe(11)
    expect(merged.find((c) => c.id === 3)!.folder_id).toBe(12)
  })

  it("sorts the merged parent+worktree bucket as one list", () => {
    const childToParent = new Map<number, number>([[11, 10]])
    // ids encode created-at order (higher id = newer), interleaved across folders.
    const list = [conv(1, 10), conv(4, 11), conv(2, 11), conv(3, 10)]
    const grouped = groupByFolderWithReuse(
      list,
      "created",
      new Map(),
      childToParent
    )
    expect(grouped.get(10)!.map((c) => c.id)).toEqual([4, 3, 2, 1])
  })

  it("leaves grouping unchanged when childToParent is empty/omitted", () => {
    const list = [conv(1, 10), conv(2, 11)]
    const withEmpty = groupByFolderWithReuse(
      list,
      "created",
      new Map(),
      new Map()
    )
    expect([...withEmpty.keys()].sort((a, b) => a - b)).toEqual([10, 11])
  })
  it("orders each folder running, then unread, then the rest", () => {
    const list = [
      conv(1, 10),
      conv(2, 10, { status: "in_progress" }),
      conv(3, 10),
      conv(4, 10),
      conv(5, 10, { status: "completed" }),
    ]
    const unread = new Set([1, 3])
    const grouped = groupByFolderWithReuse(
      list,
      "created",
      new Map(),
      undefined,
      (c) => unread.has(c.id)
    )
    expect(grouped.get(10)!.map((c) => c.id)).toEqual([2, 3, 1, 5, 4])
  })

  it("puts a running unread conversation in the running band", () => {
    const list = [
      conv(1, 10, { status: "in_progress" }),
      conv(2, 10, { status: "in_progress" }),
      conv(3, 10),
    ]
    const unread = new Set([1, 3])
    const grouped = groupByFolderWithReuse(
      list,
      "created",
      new Map(),
      undefined,
      (c) => unread.has(c.id)
    )
    expect(grouped.get(10)!.map((c) => c.id)).toEqual([2, 1, 3])
  })

  describe("orders within a band by the sidebar sort mode", () => {
    const at = (ms: number) => new Date(1_700_000_000_000 + ms).toISOString()
    const list = [
      conv(1, 10, { updated_at: at(9 * MINUTE) }),
      conv(2, 10, { updated_at: at(8 * MINUTE) }),
      conv(3, 10, { updated_at: at(7 * MINUTE) }),
      conv(4, 10, { updated_at: at(1 * MINUTE) }),
    ]
    const unread = new Set([1, 2])
    const order = (mode: "created" | "updated") =>
      groupByFolderWithReuse(list, mode, new Map(), undefined, (c) =>
        unread.has(c.id)
      )
        .get(10)!
        .map((c) => c.id)

    it("newest created first in created mode", () => {
      expect(order("created")).toEqual([2, 1, 4, 3])
    })

    it("newest activity first in updated mode", () => {
      expect(order("updated")).toEqual([1, 2, 3, 4])
    })
  })

  it("keeps a Loop conversation on top of its folder above every band", () => {
    const list = [
      conv(1, 10, { kind: "loop" }),
      conv(2, 10, { status: "in_progress" }),
      conv(3, 10),
    ]
    const grouped = groupByFolderWithReuse(
      list,
      "created",
      new Map(),
      undefined,
      (c) => c.id === 3
    )
    expect(grouped.get(10)!.map((c) => c.id)).toEqual([1, 2, 3])
  })

  it("refreshes only the folder whose read state changed", () => {
    const a1 = conv(1, 10)
    const a2 = conv(2, 10)
    const b1 = conv(3, 20)
    const b2 = conv(4, 20)
    const list = [a1, a2, b1, b2]
    const unread = new Set([1, 3])
    const first = groupByFolderWithReuse(
      list,
      "created",
      new Map(),
      undefined,
      (c) => unread.has(c.id)
    )
    expect(first.get(10)!.map((c) => c.id)).toEqual([1, 2])

    unread.delete(1)
    const second = groupByFolderWithReuse(
      list,
      "created",
      first,
      undefined,
      (c) => unread.has(c.id)
    )
    expect(second.get(10)!.map((c) => c.id)).toEqual([2, 1])
    expect(second.get(10)).not.toBe(first.get(10))
    expect(second.get(20)).toBe(first.get(20))
  })

  it("refreshes only the folder whose conversation started running", () => {
    const a1 = conv(1, 10)
    const a2 = conv(2, 10)
    const b1 = conv(3, 20)
    const first = groupByFolderWithReuse([a1, a2, b1], "created", new Map())
    const a1Running = { ...a1, status: "in_progress" }
    const second = groupByFolderWithReuse([a1Running, a2, b1], "created", first)
    expect(second.get(10)!.map((c) => c.id)).toEqual([1, 2])
    expect(second.get(10)).not.toBe(first.get(10))
    expect(second.get(20)).toBe(first.get(20))
  })
})

describe("worktreeChildrenByParent", () => {
  const folder = (
    id: number,
    parent_id: number | null,
    sort_order = 0,
    name = `folder-${id}`
  ) => ({ id, parent_id, sort_order, name })

  it("returns an empty map when no repo has worktree children", () => {
    const folders = [folder(10, null), folder(20, null)]
    expect(worktreeChildrenByParent([10, 20], folders).size).toBe(0)
  })

  it("groups each repo's open worktree children under it", () => {
    const folders = [
      folder(10, null),
      folder(12, 10, 2, "beta"),
      folder(11, 10, 1, "alpha"),
      folder(20, null),
      folder(21, 20, 0, "wt"),
    ]
    const map = worktreeChildrenByParent([10, 20], folders)
    // 11 (sort_order 1) before 12 (sort_order 2).
    expect(map.get(10)).toEqual([11, 12])
    expect(map.get(20)).toEqual([21])
    // Only repos WITH children are keys.
    expect([...map.keys()].sort((a, b) => a - b)).toEqual([10, 20])
  })

  it("orders children by sort_order, then name, then id", () => {
    const folders = [
      folder(10, null),
      folder(13, 10, 0, "b"),
      folder(12, 10, 0, "a"),
      folder(11, 10, 0, "a"),
    ]
    // equal sort_order → by name ("a" < "b"): 11/12 before 13; tie on name → id.
    expect(worktreeChildrenByParent([10], folders).get(10)).toEqual([
      11, 12, 13,
    ])
  })

  it("omits an orphan worktree whose parent is not a top-level entry", () => {
    // Parent 10 is closed → absent from the top-level set, so worktree 11 is
    // nobody's child here and no container is produced.
    const folders = [folder(11, 10), folder(20, null)]
    expect(worktreeChildrenByParent([11, 20], folders).size).toBe(0)
  })

  it("does not mutate the inputs", () => {
    const folders = [folder(10, null), folder(11, 10)]
    const top = [10]
    worktreeChildrenByParent(top, folders)
    expect(top).toEqual([10])
    expect(folders.map((f) => f.id)).toEqual([10, 11])
  })
})

describe("worktreeHeaderAlias", () => {
  it("prefers the alias — where the seeded branch name lands", () => {
    expect(worktreeHeaderAlias("task/49", "task/49")).toBe("task/49")
  })

  it("lets a renamed worktree win over its branch", () => {
    expect(worktreeHeaderAlias("Payment rewrite", "task/49")).toBe(
      "Payment rewrite"
    )
  })

  it("falls back to the branch", () => {
    expect(worktreeHeaderAlias(null, "task/49")).toBe("task/49")
  })

  it("gives up rather than inventing one, leaving the bare directory name", () => {
    expect(worktreeHeaderAlias(null, null)).toBeNull()
    // Blank-but-present values (a cleared alias round-tripping as "") must not
    // win the chain and render `[ … ]` against an empty label.
    expect(worktreeHeaderAlias("  ", "  ")).toBeNull()
    expect(worktreeHeaderAlias(undefined, undefined)).toBeNull()
  })
})

describe("reuseSet", () => {
  it("returns the previous set when membership is unchanged", () => {
    const prev = new Set(["a:1", "b:2"])
    const next = new Set(["b:2", "a:1"])
    expect(reuseSet(prev, next)).toBe(prev)
  })

  it("returns the next set when membership differs", () => {
    const prev = new Set(["a:1"])
    expect(reuseSet(prev, new Set(["a:1", "b:2"]))).not.toBe(prev)
    expect(reuseSet(new Set(["a:1", "b:2"]), new Set(["a:1"]))).toEqual(
      new Set(["a:1"])
    )
    expect(reuseSet(new Set(["a:1"]), new Set(["b:2"]))).toEqual(
      new Set(["b:2"])
    )
  })
})

describe("reuseSelected", () => {
  it("returns the previous ref when it denotes the same conversation", () => {
    const prev = { id: 1, agentType: "claude_code" }
    expect(reuseSelected(prev, { id: 1, agentType: "claude_code" })).toBe(prev)
  })

  it("returns the next value when the selection changed or cleared", () => {
    const prev = { id: 1, agentType: "claude_code" }
    expect(reuseSelected(prev, { id: 2, agentType: "claude_code" })).toEqual({
      id: 2,
      agentType: "claude_code",
    })
    expect(reuseSelected(prev, { id: 1, agentType: "codex" })).toEqual({
      id: 1,
      agentType: "codex",
    })
    expect(reuseSelected(prev, null)).toBeNull()
    expect(reuseSelected(null, prev)).toBe(prev)
  })
})

/** The section headers a row list emits, top to bottom. */
function sectionSequence(rows: readonly SidebarRow[]): string[] {
  return rows.flatMap((r) => (r.kind === "section" ? [r.section] : []))
}

describe("buildRows", () => {
  const foldersHeader = (count: number) =>
    ({ kind: "section", section: "folders", expanded: true, count }) as const

  // Folder-only convenience wrapper (no pinned section), matching the original
  // positional tests but through the new options-object signature. The Chat
  // section is always present now (a permanent entry point), but it is exercised
  // by its own tests below — so this wrapper trims it off to keep the focused
  // folder assertions exact.
  function folderRows(
    orderedFolderIds: number[],
    byFolder: Map<number, DbConversationSummary[]>,
    folderExpanded: Record<number, boolean>,
    folderTotalCounts: Map<number, number>,
    foldersExpanded = true
  ): SidebarRow[] {
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds,
      byFolder,
      folderExpanded,
      folderTotalCounts,
      foldersExpanded,
      chatConversations: [],
      chatsExpanded: true,
    })
    const chatsIdx = rows.findIndex(
      (r) => r.kind === "section" && r.section === "chats"
    )
    return chatsIdx === -1 ? rows : rows.slice(0, chatsIdx)
  }

  it("emits a Folders section header above the folder rows", () => {
    const byFolder = new Map([[10, [conv(1, 10)]]])
    const rows = folderRows([10], byFolder, { 10: true }, new Map([[10, 1]]))
    expect(rows[0]).toEqual(foldersHeader(1))
  })

  it("emits header + a single folder row for a collapsed folder", () => {
    const byFolder = new Map([[10, [conv(1, 10), conv(2, 10)]]])
    const rows = folderRows([10], byFolder, { 10: false }, new Map([[10, 2]]))
    expect(rows).toEqual([foldersHeader(1), { kind: "folder", folderId: 10 }])
  })

  it("defaults to expanded when folderExpanded has no entry", () => {
    const byFolder = new Map([[10, [conv(1, 10)]]])
    const rows = folderRows([10], byFolder, {}, new Map([[10, 1]]))
    expect(rows.map((r) => r.kind)).toEqual([
      "section",
      "folder",
      "conversation",
    ])
  })

  it("emits header + empty-hint row for an expanded folder with no visible rows", () => {
    const rows = folderRows([10], new Map(), { 10: true }, new Map([[10, 3]]))
    expect(rows).toEqual([
      foldersHeader(1),
      { kind: "folder", folderId: 10 },
      { kind: "empty", folderId: 10, totalConversationCount: 3 },
    ])
  })

  it("carries the unfiltered total count on the empty-hint row", () => {
    // byFolder is empty (all filtered out) but the folder has 5 conversations
    // total → renderer shows "no unfinished conversations", not "empty folder".
    const rows = folderRows([10], new Map(), { 10: true }, new Map([[10, 5]]))
    const empty = rows.find((r) => r.kind === "empty")
    expect(empty).toMatchObject({ totalConversationCount: 5 })
  })

  it("emits header + each conversation row, passing summary references through", () => {
    const a = conv(1, 10)
    const b = conv(2, 10)
    const byFolder = new Map([[10, [a, b]]])
    const rows = folderRows([10], byFolder, { 10: true }, new Map([[10, 2]]))
    // [folders-header, folder, conv a, conv b]
    expect(rows).toHaveLength(4)
    expect(rows[1]).toEqual({ kind: "folder", folderId: 10 })
    // The exact summary object references survive (identity, not a copy) — this
    // is what keeps the card memo alive through the flat row model.
    expect(
      (rows[2] as { conversation: DbConversationSummary }).conversation
    ).toBe(a)
    expect(
      (rows[3] as { conversation: DbConversationSummary }).conversation
    ).toBe(b)
  })

  it("follows orderedFolderIds order across multiple folders", () => {
    const byFolder = new Map([
      [10, [conv(1, 10)]],
      [20, [conv(2, 20)]],
    ])
    const expanded = { 10: true, 20: false }
    const counts = new Map([
      [10, 1],
      [20, 1],
    ])
    // Folder 20 first (collapsed → header only), then 10 (expanded).
    const rows = folderRows([20, 10], byFolder, expanded, counts)
    expect(rows).toEqual([
      foldersHeader(2),
      { kind: "folder", folderId: 20 },
      { kind: "folder", folderId: 10 },
      { kind: "conversation", conversation: byFolder.get(10)![0], depth: 0 },
    ])
  })

  it("emits the Folders header + empty hint when there are no open folders", () => {
    // folderRows trims the trailing Chat section, so this is just the Folders
    // portion: the header is always present (a permanent entry point) and an
    // expanded empty section shows a single folders-empty hint.
    expect(folderRows([], new Map(), {}, new Map())).toEqual([
      foldersHeader(0),
      { kind: "folders-empty" },
    ])
  })

  it("hides every folder row when the Folders section is collapsed", () => {
    const byFolder = new Map([[10, [conv(1, 10)]]])
    const rows = folderRows(
      [10],
      byFolder,
      { 10: true },
      new Map([[10, 1]]),
      false
    )
    expect(rows).toEqual([
      { kind: "section", section: "folders", expanded: false, count: 1 },
    ])
  })

  it("emits a Pinned section above Folders when conversations are pinned", () => {
    const p1 = conv(1, 10, { pinned_at: new Date(2000).toISOString() })
    const byFolder = new Map([[10, [conv(2, 10)]]])
    const rows = buildRows({
      pinned: [p1],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder,
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
    })
    expect(rows[0]).toEqual({
      kind: "section",
      section: "pinned",
      expanded: true,
      count: 1,
    })
    expect(rows[1]).toEqual({
      kind: "conversation",
      conversation: p1,
      depth: 0,
    })
    expect(rows[2]).toEqual({
      kind: "section",
      section: "folders",
      expanded: true,
      count: 1,
    })
  })

  it("hides pinned conversations when the Pinned section is collapsed", () => {
    const p1 = conv(1, 10, { pinned_at: new Date(2000).toISOString() })
    const rows = buildRows({
      pinned: [p1],
      pinnedExpanded: false,
      orderedFolderIds: [],
      byFolder: new Map(),
      folderExpanded: {},
      folderTotalCounts: new Map(),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
    })
    // Pinned section collapsed → header only; the always-present Folders and Chat
    // sections trail (both empty → header + hint).
    expect(rows).toEqual([
      { kind: "section", section: "pinned", expanded: false, count: 1 },
      { kind: "section", section: "folders", expanded: true, count: 0 },
      { kind: "folders-empty" },
      { kind: "section", section: "chats", expanded: true, count: 0 },
      { kind: "chats-empty" },
    ])
  })

  it("omits the Pinned section entirely when nothing is pinned", () => {
    const byFolder = new Map([[10, [conv(1, 10)]]])
    const rows = folderRows([10], byFolder, { 10: true }, new Map([[10, 1]]))
    expect(
      rows.some((r) => r.kind === "section" && r.section === "pinned")
    ).toBe(false)
  })

  it("emits a flat Chat section below the folders section", () => {
    const c1 = conv(1, 99)
    const c2 = conv(2, 99)
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [conv(3, 10)]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [c1, c2],
      chatsExpanded: true,
    })
    const foldersIdx = rows.findIndex(
      (r) => r.kind === "section" && r.section === "folders"
    )
    const chatsIdx = rows.findIndex(
      (r) => r.kind === "section" && r.section === "chats"
    )
    expect(foldersIdx).toBeGreaterThanOrEqual(0)
    expect(chatsIdx).toBeGreaterThan(foldersIdx)
    expect(rows[chatsIdx]).toEqual({
      kind: "section",
      section: "chats",
      expanded: true,
      count: 2,
    })
    expect(rows[chatsIdx + 1]).toEqual({
      kind: "conversation",
      conversation: c1,
      depth: 0,
    })
    expect(rows[chatsIdx + 2]).toEqual({
      kind: "conversation",
      conversation: c2,
      depth: 0,
    })
    // Flat — no folder headers inside the chat section.
    expect(rows.slice(chatsIdx + 1).some((r) => r.kind === "folder")).toBe(
      false
    )
  })

  it("follows sectionOrder for Folders/Chat/Recent, keeping Pinned on top", () => {
    const p1 = conv(1, 10, { pinned_at: new Date(2000).toISOString() })
    const rows = buildRows({
      pinned: [p1],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [conv(2, 10)]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [conv(3, 99)],
      chatsExpanded: true,
      recentConversations: [conv(2, 10)],
      showRecent: true,
      sectionOrder: ["recent", "chats", "folders"],
    })
    // Pinned stays at the very top; the other three follow the given order.
    expect(sectionSequence(rows)).toEqual([
      "pinned",
      "recent",
      "chats",
      "folders",
    ])
  })

  it("places Folders above Chat by default, with no Recent section at all", () => {
    const args = {
      pinned: [] as DbConversationSummary[],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [conv(1, 10)]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [conv(2, 99)],
      chatsExpanded: true,
    }
    // The explicit default order and the omitted one agree — and neither emits
    // a Recent section, since `showRecent` is off unless a caller opts in.
    expect(sectionSequence(buildRows(args))).toEqual(["folders", "chats"])
    expect(
      sectionSequence(
        buildRows({ ...args, sectionOrder: ["folders", "chats", "recent"] })
      )
    ).toEqual(["folders", "chats"])
  })

  it("normalizes a partial or repeated sectionOrder into a full permutation", () => {
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [conv(1, 10)]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      recentConversations: [conv(1, 10)],
      showRecent: true,
      // Repeated entry + a missing section: "recent" is emitted once, up front,
      // and the omitted sections fall in behind it in default order.
      sectionOrder: ["recent", "recent"],
    })
    expect(sectionSequence(rows)).toEqual(["recent", "folders", "chats"])
  })

  it("always emits the Chat section, with an empty hint when there are no chat conversations", () => {
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [conv(1, 10)]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
    })
    const chatsIdx = rows.findIndex(
      (r) => r.kind === "section" && r.section === "chats"
    )
    // The header is present (count 0) even with no chat conversations — it is a
    // permanent entry point — and an expanded empty section shows a single hint.
    expect(rows[chatsIdx]).toEqual({
      kind: "section",
      section: "chats",
      expanded: true,
      count: 0,
    })
    expect(rows[chatsIdx + 1]).toEqual({ kind: "chats-empty" })
  })

  it("shows only the Chat header (no empty hint) when the empty section is collapsed", () => {
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [],
      byFolder: new Map(),
      folderExpanded: {},
      folderTotalCounts: new Map(),
      // Folders collapsed too, so this test stays focused on the Chat section:
      // both sections show only their header (no empty hint) when collapsed.
      foldersExpanded: false,
      chatConversations: [],
      chatsExpanded: false,
    })
    expect(rows).toEqual([
      { kind: "section", section: "folders", expanded: false, count: 0 },
      { kind: "section", section: "chats", expanded: false, count: 0 },
    ])
  })

  it("hides chat conversations when the Chat section is collapsed", () => {
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [],
      byFolder: new Map(),
      folderExpanded: {},
      folderTotalCounts: new Map(),
      foldersExpanded: false,
      chatConversations: [conv(1, 99)],
      chatsExpanded: false,
    })
    expect(rows).toEqual([
      { kind: "section", section: "folders", expanded: false, count: 0 },
      { kind: "section", section: "chats", expanded: false, count: 1 },
    ])
  })

  it("always emits the Folders section, with an empty hint when no folders are open", () => {
    // Mirrors the Chat section: with chats present but no open folders, the
    // Folders header + a single folders-empty hint still render. (The fully-empty
    // initial workspace — no folders AND no conversations — is handled by the
    // list's open-folder call-to-action, not buildRows.)
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [],
      byFolder: new Map(),
      folderExpanded: {},
      folderTotalCounts: new Map(),
      foldersExpanded: true,
      chatConversations: [conv(1, 99)],
      chatsExpanded: true,
    })
    const foldersIdx = rows.findIndex(
      (r) => r.kind === "section" && r.section === "folders"
    )
    expect(rows[foldersIdx]).toEqual({
      kind: "section",
      section: "folders",
      expanded: true,
      count: 0,
    })
    expect(rows[foldersIdx + 1]).toEqual({ kind: "folders-empty" })
  })

  // ── Delegation sub-session subtree (recursive expansion) ─────────────────

  it("recurses into an expanded conversation's cached children at depth+1", () => {
    const parent = conv(1, 10, { child_count: 2 })
    const childA = conv(100, 10, { kind: "delegate", parent_id: 1 })
    const childB = conv(101, 10, { kind: "delegate", parent_id: 1 })
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [parent]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      conversationExpanded: new Set([1]),
      childrenByParent: new Map([[1, [childA, childB]]]),
    })
    expect(rows.filter((r) => r.kind === "conversation")).toEqual([
      { kind: "conversation", conversation: parent, depth: 0 },
      { kind: "conversation", conversation: childA, depth: 1 },
      { kind: "conversation", conversation: childB, depth: 1 },
    ])
  })

  it("does not recurse when the conversation is collapsed", () => {
    const parent = conv(1, 10, { child_count: 2 })
    const childA = conv(100, 10, { parent_id: 1 })
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [parent]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      conversationExpanded: new Set(),
      childrenByParent: new Map([[1, [childA]]]),
    })
    expect(rows.filter((r) => r.kind === "conversation")).toEqual([
      { kind: "conversation", conversation: parent, depth: 0 },
    ])
  })

  it("emits a loading row when expanded but children are not yet fetched", () => {
    const parent = conv(1, 10, { child_count: 3 })
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [parent]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      conversationExpanded: new Set([1]),
      childrenByParent: new Map(),
    })
    expect(rows).toContainEqual({
      kind: "subsession-loading",
      parentId: 1,
      depth: 1,
    })
  })

  it("renders nothing extra when expanded children loaded empty (stale count)", () => {
    const parent = conv(1, 10, { child_count: 1 })
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [parent]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      conversationExpanded: new Set([1]),
      childrenByParent: new Map([[1, []]]),
    })
    expect(rows.some((r) => r.kind === "subsession-loading")).toBe(false)
    expect(rows.filter((r) => r.kind === "conversation")).toEqual([
      { kind: "conversation", conversation: parent, depth: 0 },
    ])
  })

  it("recurses grandchildren when nested conversations are expanded", () => {
    const parent = conv(1, 10, { child_count: 1 })
    const child = conv(100, 10, { child_count: 1, parent_id: 1 })
    const grandchild = conv(200, 10, { parent_id: 100 })
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [parent]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      conversationExpanded: new Set([1, 100]),
      childrenByParent: new Map([
        [1, [child]],
        [100, [grandchild]],
      ]),
    })
    expect(rows.filter((r) => r.kind === "conversation")).toEqual([
      { kind: "conversation", conversation: parent, depth: 0 },
      { kind: "conversation", conversation: child, depth: 1 },
      { kind: "conversation", conversation: grandchild, depth: 2 },
    ])
  })

  it("passes child summary references through untouched (card memo stability)", () => {
    const parent = conv(1, 10, { child_count: 1 })
    const child = conv(100, 10, { parent_id: 1 })
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [parent]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      conversationExpanded: new Set([1]),
      childrenByParent: new Map([[1, [child]]]),
    })
    const childRow = rows.find(
      (r) => r.kind === "conversation" && r.conversation.id === 100
    ) as { conversation: DbConversationSummary }
    expect(childRow.conversation).toBe(child)
  })

  it("shows a loading row for an in-flight placeholder (empty array + loading)", () => {
    const parent = conv(1, 10, { child_count: 2 })
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([[10, [parent]]]),
      folderExpanded: { 10: true },
      folderTotalCounts: new Map([[10, 1]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      conversationExpanded: new Set([1]),
      childrenByParent: new Map([[1, []]]),
      childrenLoading: new Set([1]),
    })
    expect(rows).toContainEqual({
      kind: "subsession-loading",
      parentId: 1,
      depth: 1,
    })
  })
})

describe("buildRows — Recent section", () => {
  const baseArgs = {
    pinned: [] as DbConversationSummary[],
    pinnedExpanded: true,
    orderedFolderIds: [10],
    byFolder: new Map([[10, [conv(1, 10)]]]),
    folderExpanded: { 10: true },
    folderTotalCounts: new Map([[10, 1]]),
    foldersExpanded: true,
    chatConversations: [] as DbConversationSummary[],
    chatsExpanded: true,
  }

  it("flattens expanded children once and sorts all sessions by activity", () => {
    const child = conv(2, 10, { status: "in_progress", parent_id: 1 })
    const parent = conv(1, 10, { child_count: 1 })
    const rows = buildRows({
      ...baseArgs,
      sessionActivity: true,
      pinned: [child],
      pinnedExpanded: false,
      byFolder: new Map([[10, [parent]]]),
      foldersExpanded: false,
      folderExpanded: { 10: false },
      recentConversations: [parent, child],
      showRecent: true,
      recentExpanded: false,
      recentLimit: 0,
      conversationExpanded: new Set([1]),
      childrenByParent: new Map([[1, [child]]]),
      chatConversations: [conv(3, 99, { kind: "chat" })],
      chatsExpanded: false,
    })
    expect(
      rows.map((r) => r.kind === "conversation" && r.conversation.id)
    ).toEqual([2, 3, 1])
    expect(
      rows.every((r) => r.kind === "conversation" && r.depth === 0 && !r.recent)
    ).toBe(true)
  })

  it("orders the activity view running, then unread, then the rest", () => {
    const rows6 = [1, 2, 3, 4, 5, 6].map((id) =>
      conv(id, 10, id === 1 || id === 3 ? { status: "in_progress" } : {})
    )
    const unread = new Set([2, 5])
    const rows = buildRows({
      ...baseArgs,
      sessionActivity: true,
      isUnread: (c) => unread.has(c.id),
      byFolder: new Map([[10, rows6]]),
      recentConversations: [],
      showRecent: false,
      recentExpanded: false,
      recentLimit: 0,
      conversationExpanded: new Set(),
      childrenByParent: new Map(),
    })
    expect(
      rows.map((r) => r.kind === "conversation" && r.conversation.id)
    ).toEqual([3, 1, 5, 2, 6, 4])
  })

  it("emits no rows at all — not even a header — when showRecent is off", () => {
    const rows = buildRows({
      ...baseArgs,
      recentConversations: [conv(1, 10)],
      showRecent: false,
    })
    expect(sectionSequence(rows)).toEqual(["folders", "chats"])
    expect(rows.some((r) => r.kind === "recent-empty")).toBe(false)
  })

  it("tags its conversation rows `recent` so they don't collide with their twins", () => {
    const c1 = conv(1, 10)
    const rows = buildRows({
      ...baseArgs,
      recentConversations: [c1],
      showRecent: true,
    })
    const matches = rows.filter(
      (r) => r.kind === "conversation" && r.conversation.id === 1
    )
    // The same conversation appears twice: once under its folder (untagged),
    // once in Recent (tagged).
    expect(matches).toEqual([
      { kind: "conversation", conversation: c1, depth: 0 },
      { kind: "conversation", conversation: c1, depth: 0, recent: true },
    ])
  })

  it("tags a Recent parent's lazy-load placeholder and subtree too", () => {
    const parent = conv(1, 10, { child_count: 1 })
    const kid = conv(2, 10)
    const rows = buildRows({
      ...baseArgs,
      byFolder: new Map([[10, [parent]]]),
      recentConversations: [parent],
      showRecent: true,
      conversationExpanded: new Set([1]),
      childrenByParent: new Map([[1, [kid]]]),
    })
    // Child rows inherit the flag, otherwise the folder copy and the Recent
    // copy of the same child would share a React key.
    expect(
      rows.filter((r) => r.kind === "conversation" && r.conversation.id === 2)
    ).toEqual([
      { kind: "conversation", conversation: kid, depth: 1 },
      { kind: "conversation", conversation: kid, depth: 1, recent: true },
    ])

    const loadingRows = buildRows({
      ...baseArgs,
      byFolder: new Map([[10, [parent]]]),
      recentConversations: [parent],
      showRecent: true,
      conversationExpanded: new Set([1]),
      childrenByParent: new Map([[1, []]]),
      childrenLoading: new Set([1]),
    }).filter((r) => r.kind === "subsession-loading")
    expect(loadingRows).toEqual([
      { kind: "subsession-loading", parentId: 1, depth: 1 },
      { kind: "subsession-loading", parentId: 1, depth: 1, recent: true },
    ])
  })

  it("emits an empty hint when shown with nothing in it", () => {
    const rows = buildRows({
      ...baseArgs,
      recentConversations: [],
      showRecent: true,
    })
    expect(rows).toContainEqual({ kind: "recent-empty" })
  })

  it("emits only its header while collapsed", () => {
    const rows = buildRows({
      ...baseArgs,
      recentConversations: [conv(1, 10)],
      recentExpanded: false,
      showRecent: true,
    })
    expect(rows).toContainEqual({
      kind: "section",
      section: "recent",
      expanded: false,
      count: 1,
    })
    expect(rows.filter((r) => r.kind === "conversation" && r.recent)).toEqual(
      []
    )
  })

  describe("paging", () => {
    const many = Array.from({ length: 5 }, (_, i) => conv(i + 1, 10))

    it("stops at recentLimit and appends a show-more row with the remainder", () => {
      const rows = buildRows({
        ...baseArgs,
        byFolder: new Map([[10, many]]),
        folderTotalCounts: new Map([[10, many.length]]),
        recentConversations: many,
        showRecent: true,
        recentLimit: 2,
      })
      expect(
        rows.filter((r) => r.kind === "conversation" && r.recent).length
      ).toBe(2)
      expect(rows).toContainEqual({ kind: "recent-more", remaining: 3 })
      // The header keeps reporting the TOTAL, not the visible slice.
      expect(rows).toContainEqual({
        kind: "section",
        section: "recent",
        expanded: true,
        count: 5,
      })
    })

    it("omits the show-more row once the limit covers everything", () => {
      const rows = buildRows({
        ...baseArgs,
        byFolder: new Map([[10, many]]),
        folderTotalCounts: new Map([[10, many.length]]),
        recentConversations: many,
        showRecent: true,
        recentLimit: 5,
      })
      expect(rows.some((r) => r.kind === "recent-more")).toBe(false)
    })

    it("emits every conversation when no limit is given", () => {
      const rows = buildRows({
        ...baseArgs,
        byFolder: new Map([[10, many]]),
        folderTotalCounts: new Map([[10, many.length]]),
        recentConversations: many,
        showRecent: true,
      })
      expect(
        rows.filter((r) => r.kind === "conversation" && r.recent).length
      ).toBe(5)
      expect(rows.some((r) => r.kind === "recent-more")).toBe(false)
    })

    it("does not page a collapsed section", () => {
      const rows = buildRows({
        ...baseArgs,
        byFolder: new Map([[10, many]]),
        folderTotalCounts: new Map([[10, many.length]]),
        recentConversations: many,
        recentExpanded: false,
        showRecent: true,
        recentLimit: 2,
      })
      expect(rows.some((r) => r.kind === "recent-more")).toBe(false)
    })

    describe("resetting", () => {
      // Enough to page twice over: one full first page, plus a second one.
      const lots = Array.from({ length: RECENT_PAGE_SIZE + 4 }, (_, i) =>
        conv(i + 1, 10)
      )
      const pagedArgs = {
        ...baseArgs,
        byFolder: new Map([[10, lots]]),
        folderTotalCounts: new Map([[10, lots.length]]),
        recentConversations: lots,
        showRecent: true,
      }

      it("leaves the first page un-resettable", () => {
        const rows = buildRows({ ...pagedArgs, recentLimit: RECENT_PAGE_SIZE })
        // Exact equality: nothing to fold back yet, so no `canReset` at all.
        expect(rows).toContainEqual({ kind: "recent-more", remaining: 4 })
      })

      it("marks the footer resettable once past the first page", () => {
        const rows = buildRows({
          ...pagedArgs,
          recentLimit: RECENT_PAGE_SIZE + 2,
        })
        expect(rows).toContainEqual({
          kind: "recent-more",
          remaining: 2,
          canReset: true,
        })
      })

      it("keeps the footer alive after the last page, as a reset-only row", () => {
        // The regression this guards: retiring the row at `remaining === 0`
        // took the only way back to a short list away exactly when the list was
        // longest.
        const rows = buildRows({
          ...pagedArgs,
          recentLimit: RECENT_PAGE_SIZE * 2,
        })
        expect(
          rows.filter((r) => r.kind === "conversation" && r.recent).length
        ).toBe(lots.length)
        expect(rows).toContainEqual({
          kind: "recent-more",
          remaining: 0,
          canReset: true,
        })
      })

      it("drops the reset once a raised limit outlives the rows it revealed", () => {
        // Same raised limit, but the conversations are gone: collapsing back
        // would hide nothing, so the row must not offer it.
        const rows = buildRows({
          ...pagedArgs,
          byFolder: new Map([[10, many]]),
          folderTotalCounts: new Map([[10, many.length]]),
          recentConversations: many,
          recentLimit: RECENT_PAGE_SIZE * 2,
        })
        expect(rows.some((r) => r.kind === "recent-more")).toBe(false)
      })
    })
  })
})

describe("buildRows — Show worktrees container tree", () => {
  // Trim the trailing (always-present) Chat section for exact folder assertions.
  const trimChats = (rows: SidebarRow[]): SidebarRow[] => {
    const i = rows.findIndex(
      (r) => r.kind === "section" && r.section === "chats"
    )
    return i === -1 ? rows : rows.slice(0, i)
  }

  it("nests a container repo's root sub-group + worktrees, both at depth 1", () => {
    const rootConv = conv(1, 10)
    const wtConv = conv(2, 11)
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([
        [10, [rootConv]],
        [11, [wtConv]],
      ]),
      folderExpanded: {},
      folderTotalCounts: new Map([
        [10, 1],
        [11, 1],
      ]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      containerChildren: new Map([[10, [11]]]),
    })
    expect(trimChats(rows)).toEqual([
      { kind: "section", section: "folders", expanded: true, count: 1 },
      { kind: "folder", folderId: 10 }, // container
      { kind: "root-group", folderId: 10 }, // repo's own sessions
      { kind: "conversation", conversation: rootConv, depth: 1 },
      { kind: "folder", folderId: 11 }, // worktree
      { kind: "conversation", conversation: wtConv, depth: 1 },
    ])
  })

  it("hides the whole subtree when the container is collapsed", () => {
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([
        [10, [conv(1, 10)]],
        [11, [conv(2, 11)]],
      ]),
      folderExpanded: { 10: false },
      folderTotalCounts: new Map(),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      containerChildren: new Map([[10, [11]]]),
    })
    // Container header only — no root-group, no worktree rows.
    expect(trimChats(rows)).toEqual([
      { kind: "section", section: "folders", expanded: true, count: 1 },
      { kind: "folder", folderId: 10 },
    ])
  })

  it("collapses only the root sub-group, leaving worktrees visible", () => {
    const wtConv = conv(2, 11)
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map([
        [10, [conv(1, 10)]],
        [11, [wtConv]],
      ]),
      folderExpanded: {},
      folderTotalCounts: new Map(),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      containerChildren: new Map([[10, [11]]]),
      rootGroupCollapsed: new Set([10]),
    })
    expect(trimChats(rows)).toEqual([
      { kind: "section", section: "folders", expanded: true, count: 1 },
      { kind: "folder", folderId: 10 },
      { kind: "root-group", folderId: 10 }, // header shown, sessions hidden
      { kind: "folder", folderId: 11 },
      { kind: "conversation", conversation: wtConv, depth: 1 },
    ])
  })

  it("emits an empty hint for an empty root sub-group / worktree", () => {
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10],
      byFolder: new Map(),
      folderExpanded: {},
      folderTotalCounts: new Map([
        [10, 4],
        [11, 0],
      ]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      containerChildren: new Map([[10, [11]]]),
    })
    expect(trimChats(rows)).toEqual([
      { kind: "section", section: "folders", expanded: true, count: 1 },
      { kind: "folder", folderId: 10 },
      { kind: "root-group", folderId: 10 },
      { kind: "empty", folderId: 10, totalConversationCount: 4 },
      { kind: "folder", folderId: 11 },
      { kind: "empty", folderId: 11, totalConversationCount: 0 },
    ])
  })

  it("renders a repo with no worktree children flat at depth 0 (no root-group)", () => {
    const c = conv(1, 20)
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [10, 20],
      byFolder: new Map([
        [11, [conv(9, 11)]],
        [20, [c]],
      ]),
      folderExpanded: {},
      folderTotalCounts: new Map(),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      // Only repo 10 is a container; repo 20 stays a plain flat folder.
      containerChildren: new Map([[10, [11]]]),
    })
    const trimmed = trimChats(rows)
    // Repo 20 (plain): header + its own session at depth 0 — no root-group.
    expect(trimmed).toContainEqual({ kind: "folder", folderId: 20 })
    expect(trimmed).toContainEqual({
      kind: "conversation",
      conversation: c,
      depth: 0,
    })
    expect(
      trimmed.some((r) => r.kind === "root-group" && r.folderId === 20)
    ).toBe(false)
  })
})

describe("mergeChildrenById", () => {
  it("keeps live events over the snapshot by id and adds new children", () => {
    const snapA = conv(100, 1, { status: "pending" })
    const snapB = conv(102, 1)
    const eventA = conv(100, 1, { status: "completed" }) // newer status, same id
    const eventC = conv(101, 1) // new child absent from the snapshot
    const merged = mergeChildrenById([snapA, snapB], [eventA, eventC])
    // created_at descending / newest-first (the factory derives created_at from
    // id, so higher id == newer)
    expect(merged.map((c) => c.id)).toEqual([102, 101, 100])
    // the live event wins over the snapshot for the shared id
    expect(merged.find((c) => c.id === 100)!.status).toBe("completed")
  })

  it("sorts the snapshot newest-first when nothing is buffered", () => {
    const snap = [conv(100, 1), conv(101, 1)]
    expect(mergeChildrenById(snap, []).map((c) => c.id)).toEqual([101, 100])
  })
})

describe("selectChatConversationsWithReuse", () => {
  it("keeps a completed chat that is unread, until it is read (#1172)", () => {
    const done = conv(1, 99, { kind: "chat", status: "completed" })
    const unread = new Set([1])
    const pick = () =>
      selectChatConversationsWithReuse(
        [done],
        false,
        [],
        undefined,
        undefined,
        (c) => unread.has(c.id)
      ).map((c) => c.id)
    expect(pick()).toEqual([1])
    unread.clear()
    expect(pick()).toEqual([])
  })

  it("selects only chat-kind conversations, newest-updated first, excluding pinned", () => {
    const a = conv(1, 99, { kind: "chat" })
    const b = conv(2, 99, { kind: "chat" }) // higher id → later updated_at
    const pinnedChat = conv(3, 99, {
      kind: "chat",
      pinned_at: new Date(5000).toISOString(),
    })
    const folderConv = conv(4, 10)
    const out = selectChatConversationsWithReuse(
      [a, b, pinnedChat, folderConv],
      true,
      []
    )
    expect(out.map((c) => c.id)).toEqual([2, 1])
  })

  it("excludes completed conversations unless showCompleted", () => {
    const done = conv(1, 99, { kind: "chat", status: "completed" })
    const active = conv(2, 99, { kind: "chat" })
    expect(
      selectChatConversationsWithReuse([done, active], false, []).map(
        (c) => c.id
      )
    ).toEqual([2])
    expect(
      selectChatConversationsWithReuse([done, active], true, [])
        .map((c) => c.id)
        .sort()
    ).toEqual([1, 2])
  })

  it("keeps a completed chat that waits on the user, until the wait ends", () => {
    const done = conv(1, 99, { kind: "chat", status: "completed" })
    const waiting = new Set([1])
    const isAwaiting = (c: DbConversationSummary) => waiting.has(c.id)
    const first = selectChatConversationsWithReuse(
      [done],
      false,
      [],
      isAwaiting
    )
    expect(first.map((c) => c.id)).toEqual([1])
    waiting.clear()
    expect(
      selectChatConversationsWithReuse([done], false, first, isAwaiting)
    ).toEqual([])
  })

  it("returns the prev array when membership is referentially unchanged", () => {
    const a = conv(1, 99, { kind: "chat" })
    const first = selectChatConversationsWithReuse([a], true, [])
    const second = selectChatConversationsWithReuse([a], true, first)
    expect(second).toBe(first)
  })
})

describe("selectRecentConversationsWithReuse", () => {
  const open = new Set([10])

  it("keeps a completed conversation that is unread, until it is read (#1172)", () => {
    const doneUnread = conv(1, 10, { status: "completed" })
    const doneRead = conv(2, 10, { status: "completed" })
    const doneChat = conv(3, 99, { kind: "chat", status: "completed" })
    const unread = new Set([1, 3])
    const pick = () =>
      selectRecentConversationsWithReuse(
        [doneUnread, doneRead, doneChat],
        false,
        open,
        [],
        "all",
        (c) => unread.has(c.id)
      ).map((c) => c.id)
    expect(pick()).toEqual([3, 1])
    unread.clear()
    expect(pick()).toEqual([])
  })

  it("narrows to chats or to folder sessions when a filter is set", () => {
    const folderConv = conv(1, 10)
    const chatConv = conv(2, 99, { kind: "chat" })
    const pick = (filter: "all" | "chats" | "folders") =>
      selectRecentConversationsWithReuse(
        [folderConv, chatConv],
        true,
        open,
        [],
        filter
      ).map((c) => c.id)
    expect(pick("all")).toEqual([2, 1])
    expect(pick("chats")).toEqual([2])
    expect(pick("folders")).toEqual([1])
  })

  it("narrows to what codeg-cli started under the cli filter", () => {
    const fromCli = conv(1, 10, { source: "cli" })
    const fromWindow = conv(2, 10)
    const chat = conv(3, 99, { kind: "chat" })
    const closedCli = conv(4, 20, { source: "cli" })
    expect(
      selectRecentConversationsWithReuse(
        [fromCli, fromWindow, chat, closedCli],
        true,
        open,
        [],
        "cli"
      ).map((c) => c.id)
    ).toEqual([1])
  })

  it("still drops closed-folder sessions under the folders filter", () => {
    const out = selectRecentConversationsWithReuse(
      [conv(2, 77)],
      true,
      open,
      [],
      "folders"
    )
    expect(out).toEqual([])
  })

  it("mixes folder and chat conversations, newest first, excluding pinned", () => {
    const folderConv = conv(1, 10)
    const chatConv = conv(2, 99, { kind: "chat" }) // higher id → later created_at
    const pinned = conv(3, 10, { pinned_at: new Date(5000).toISOString() })
    const out = selectRecentConversationsWithReuse(
      [folderConv, chatConv, pinned],
      true,
      open,
      []
    )
    // Pinned lives in its own section; the other two interleave by recency.
    expect(out.map((c) => c.id)).toEqual([2, 1])
  })

  it("drops folder conversations whose folder is closed, but never chats", () => {
    const inOpen = conv(1, 10)
    const inClosed = conv(2, 77)
    const chatConv = conv(3, 99, { kind: "chat" })
    const out = selectRecentConversationsWithReuse(
      [inOpen, inClosed, chatConv],
      true,
      open,
      []
    )
    // `list_all_conversations` returns rows for closed folders too; Recent must
    // apply the same reachability rule the Folders section does. Chat
    // conversations live in a hidden folder that is never in the open set.
    expect(out.map((c) => c.id)).toEqual([3, 1])
  })

  it("excludes completed conversations unless showCompleted", () => {
    const done = conv(1, 10, { status: "completed" })
    const active = conv(2, 10)
    expect(
      selectRecentConversationsWithReuse([done, active], false, open, []).map(
        (c) => c.id
      )
    ).toEqual([2])
    expect(
      selectRecentConversationsWithReuse([done, active], true, open, []).map(
        (c) => c.id
      )
    ).toEqual([2, 1])
  })

  it("keeps a completed conversation that waits on the user, until the wait ends", () => {
    const doneWaiting = conv(1, 10, { status: "completed" })
    const doneIdle = conv(2, 10, { status: "completed" })
    const doneChat = conv(3, 99, { kind: "chat", status: "completed" })
    const waiting = new Set([1, 3])
    const isAwaiting = (c: DbConversationSummary) => waiting.has(c.id)
    const pick = () =>
      selectRecentConversationsWithReuse(
        [doneWaiting, doneIdle, doneChat],
        false,
        open,
        [],
        "all",
        () => false,
        isAwaiting
      ).map((c) => c.id)
    expect(pick()).toEqual([3, 1])
    waiting.clear()
    expect(pick()).toEqual([])
  })

  it("still drops a waiting conversation whose folder is closed", () => {
    const closed = conv(1, 77, { status: "completed" })
    expect(
      selectRecentConversationsWithReuse(
        [closed],
        false,
        open,
        [],
        "all",
        () => false,
        () => true
      )
    ).toEqual([])
  })

  it("orders by last activity, not by creation time", () => {
    // A session created long ago but touched this morning must outrank one
    // created moments ago and left alone: that is what "Recent" means.
    const longRunning = conv(1, 10, {
      created_at: new Date(1_000).toISOString(),
      updated_at: new Date(9_000_000).toISOString(),
    })
    const brandNew = conv(2, 10, {
      created_at: new Date(5_000_000).toISOString(),
      updated_at: new Date(5_000_000).toISOString(),
    })
    expect(
      selectRecentConversationsWithReuse(
        [longRunning, brandNew],
        true,
        open,
        []
      ).map((c) => c.id)
    ).toEqual([1, 2])
  })

  it("puts running, then unread, then the rest, each newest first", () => {
    const rows = [1, 2, 3, 4, 5, 6].map((id) =>
      conv(id, 10, id === 1 || id === 3 ? { status: "in_progress" } : {})
    )
    const unread = new Set([2, 5, 3])
    expect(
      selectRecentConversationsWithReuse(rows, true, open, [], "all", (c) =>
        unread.has(c.id)
      ).map((c) => c.id)
    ).toEqual([3, 1, 5, 2, 6, 4])
  })

  it("returns the prev array when membership is referentially unchanged", () => {
    const a = conv(1, 10)
    const first = selectRecentConversationsWithReuse([a], true, open, [])
    const second = selectRecentConversationsWithReuse([a], true, open, first)
    expect(second).toBe(first)
  })
})

describe("hiddenAsCompleted", () => {
  const no = () => false
  const yes = () => true

  it("hides a completed conversation only while Show completed is off", () => {
    const done = conv(1, 10, { status: "completed" })
    expect(hiddenAsCompleted(done, false, no)).toBe(true)
    expect(hiddenAsCompleted(done, true, no)).toBe(false)
    expect(hiddenAsCompleted(conv(2, 10), false, no)).toBe(false)
  })

  it("never hides a conversation waiting on the user", () => {
    expect(
      hiddenAsCompleted(conv(1, 10, { status: "completed" }), false, yes)
    ).toBe(false)
  })

  it("never hides an unread conversation (#1172)", () => {
    const done = conv(1, 10, { status: "completed" })
    expect(hiddenAsCompleted(done, false, no, yes)).toBe(false)
    expect(hiddenAsCompleted(done, false, no, no)).toBe(true)
  })
})

describe("selectFolderConversations", () => {
  it("leaves out pinned and chat conversations", () => {
    const pinned = conv(1, 10, { pinned_at: new Date(5000).toISOString() })
    const chat = conv(2, 99, { kind: "chat" })
    const plain = conv(3, 10)
    expect(
      selectFolderConversations([pinned, chat, plain], true).map((c) => c.id)
    ).toEqual([3])
  })

  it("keeps a completed conversation in its folder while unread (#1172)", () => {
    const doneUnread = conv(1, 10, { status: "completed" })
    const doneRead = conv(2, 10, { status: "completed" })
    const waiting = conv(3, 20, { status: "completed" })
    const unread = new Set([1])
    const group = () =>
      groupByFolderWithReuse(
        selectFolderConversations(
          [doneUnread, doneRead, waiting],
          false,
          (c) => c.id === 3,
          (c) => unread.has(c.id)
        ),
        "created",
        new Map()
      )
    expect(
      group()
        .get(10)
        ?.map((c) => c.id)
    ).toEqual([1])
    expect(
      group()
        .get(20)
        ?.map((c) => c.id)
    ).toEqual([3])
    unread.clear()
    expect(group().get(10)).toBeUndefined()
  })
})

describe("selectPinnedWithReuse", () => {
  it("selects only pinned conversations, most-recently-pinned first", () => {
    const a = conv(1, 10, { pinned_at: new Date(1000).toISOString() })
    const b = conv(2, 10, { pinned_at: new Date(3000).toISOString() })
    const c = conv(3, 20) // not pinned
    const pinned = selectPinnedWithReuse([a, b, c], [])
    expect(pinned.map((p) => p.id)).toEqual([2, 1])
  })

  it("reuses the previous array when pinned membership is unchanged", () => {
    const a = conv(1, 10, { pinned_at: new Date(1000).toISOString() })
    const first = selectPinnedWithReuse([a], [])
    const second = selectPinnedWithReuse([a], first)
    expect(second).toBe(first)
  })

  it("returns a fresh array when a conversation is pinned or unpinned", () => {
    const a = conv(1, 10, { pinned_at: new Date(1000).toISOString() })
    const b = conv(2, 10) // unpinned
    const first = selectPinnedWithReuse([a, b], [])
    const bPinned = { ...b, pinned_at: new Date(2000).toISOString() }
    const second = selectPinnedWithReuse([a, bPinned], first)
    expect(second).not.toBe(first)
    // newest pin (b @ 2000) first, then a (@ 1000)
    expect(second.map((p) => p.id)).toEqual([2, 1])
  })
})

describe("flatIndexOfConversation", () => {
  const rows: SidebarRow[] = [
    { kind: "folder", folderId: 10 },
    { kind: "conversation", conversation: conv(1, 10), depth: 0 },
    {
      kind: "conversation",
      conversation: conv(2, 10, { agent_type: "codex" }),
      depth: 0,
    },
    { kind: "folder", folderId: 20 },
    { kind: "empty", folderId: 20, totalConversationCount: 0 },
  ]

  it("returns the flat index of the matching conversation row", () => {
    expect(flatIndexOfConversation(rows, 1, "claude_code")).toBe(1)
    expect(flatIndexOfConversation(rows, 2, "codex")).toBe(2)
  })

  it("requires both id and agent_type to match", () => {
    expect(flatIndexOfConversation(rows, 2, "claude_code")).toBe(-1)
    expect(flatIndexOfConversation(rows, 99, "claude_code")).toBe(-1)
  })

  it("prefers the canonical row over a Recent duplicate above it", () => {
    // Recent listed first, so the duplicate is the EARLIER match — "locate the
    // active conversation" must still land on the folder row.
    const withRecentFirst: SidebarRow[] = [
      { kind: "section", section: "recent", expanded: true, count: 1 },
      {
        kind: "conversation",
        conversation: conv(1, 10),
        depth: 0,
        recent: true,
      },
      { kind: "section", section: "folders", expanded: true, count: 1 },
      { kind: "folder", folderId: 10 },
      { kind: "conversation", conversation: conv(1, 10), depth: 0 },
    ]
    expect(flatIndexOfConversation(withRecentFirst, 1, "claude_code")).toBe(4)
  })

  it("falls back to the Recent row when it is the only occurrence", () => {
    // The folder section is collapsed, so Recent is the one place the row
    // exists — better to scroll there than to give up.
    const recentOnly: SidebarRow[] = [
      { kind: "section", section: "folders", expanded: false, count: 1 },
      { kind: "section", section: "recent", expanded: true, count: 1 },
      {
        kind: "conversation",
        conversation: conv(1, 10),
        depth: 0,
        recent: true,
      },
    ]
    expect(flatIndexOfConversation(recentOnly, 1, "claude_code")).toBe(2)
  })
})

describe("pointerYToTargetIndex", () => {
  it("maps a pointer offset to the row under it", () => {
    // surfaceTop=100, scrollTop=0, rowHeight=32 → y=148 lands in row 1 (132..164)
    expect(pointerYToTargetIndex(148, 100, 0, 32, 5)).toBe(1)
    expect(pointerYToTargetIndex(100, 100, 0, 32, 5)).toBe(0)
  })

  it("accounts for scroll offset", () => {
    // Scrolled down 64px → the same screen Y points two rows lower.
    expect(pointerYToTargetIndex(100, 100, 64, 32, 5)).toBe(2)
  })

  it("clamps above and below the surface", () => {
    expect(pointerYToTargetIndex(0, 100, 0, 32, 5)).toBe(0)
    expect(pointerYToTargetIndex(9999, 100, 0, 32, 5)).toBe(4)
  })

  it("is safe for degenerate inputs", () => {
    expect(pointerYToTargetIndex(150, 100, 0, 32, 0)).toBe(0)
    expect(pointerYToTargetIndex(150, 100, 0, 0, 5)).toBe(0)
  })
})

describe("sticky overlay helpers", () => {
  // F10 expanded (2 convs), F20 collapsed, F30 expanded (empty hint).
  const rows: SidebarRow[] = [
    { kind: "folder", folderId: 10 }, // 0
    { kind: "conversation", conversation: conv(1, 10), depth: 0 }, // 1
    { kind: "conversation", conversation: conv(2, 10), depth: 0 }, // 2
    { kind: "folder", folderId: 20 }, // 3
    { kind: "folder", folderId: 30 }, // 4
    { kind: "empty", folderId: 30, totalConversationCount: 0 }, // 5
  ]

  describe("buildOwnerHeaderIndex", () => {
    it("maps every row to the flat index of its owning folder header", () => {
      expect(Array.from(buildOwnerHeaderIndex(rows))).toEqual([
        0, 0, 0, 3, 4, 4,
      ])
    })

    it("returns an empty array for no rows", () => {
      expect(Array.from(buildOwnerHeaderIndex([]))).toEqual([])
    })

    it("treats section headers and pre-folder pinned rows as ownerless (-1)", () => {
      // Pinned section + its conversation precede any folder header, so they
      // must never resolve a folder sticky overlay.
      const withSections: SidebarRow[] = [
        { kind: "section", section: "pinned", expanded: true, count: 1 }, // 0
        { kind: "conversation", conversation: conv(5, 10), depth: 0 }, // 1 (pinned)
        { kind: "section", section: "folders", expanded: true, count: 1 }, // 2
        { kind: "folder", folderId: 10 }, // 3
        { kind: "conversation", conversation: conv(1, 10), depth: 0 }, // 4
      ]
      expect(Array.from(buildOwnerHeaderIndex(withSections))).toEqual([
        -1, -1, -1, 3, 3,
      ])
    })

    it("ends a folder's span at the next section header", () => {
      // The Chat / Recent rows below the Folders section belong to no folder:
      // without the reset they would inherit folder 10 and keep its sticky
      // header pinned over a list it has nothing to do with.
      const acrossSections: SidebarRow[] = [
        { kind: "section", section: "folders", expanded: true, count: 1 }, // 0
        { kind: "folder", folderId: 10 }, // 1
        { kind: "conversation", conversation: conv(1, 10), depth: 0 }, // 2
        { kind: "section", section: "recent", expanded: true, count: 1 }, // 3
        {
          kind: "conversation",
          conversation: conv(1, 10),
          depth: 0,
          recent: true,
        }, // 4
      ]
      expect(Array.from(buildOwnerHeaderIndex(acrossSections))).toEqual([
        -1, 1, 1, -1, -1,
      ])
    })
  })

  describe("folderHeaderFlatIndices", () => {
    it("lists folder header indices in ascending order", () => {
      expect(folderHeaderFlatIndices(rows)).toEqual([0, 3, 4])
    })

    it("ignores section headers, listing only folder header indices", () => {
      const withSections: SidebarRow[] = [
        { kind: "section", section: "pinned", expanded: true, count: 1 },
        { kind: "conversation", conversation: conv(5, 10), depth: 0 },
        { kind: "section", section: "folders", expanded: true, count: 2 },
        { kind: "folder", folderId: 10 },
        { kind: "folder", folderId: 20 },
      ]
      expect(folderHeaderFlatIndices(withSections)).toEqual([3, 4])
    })
  })

  describe("nextHeaderAfter", () => {
    it("returns the next header index strictly after the active one", () => {
      const headers = [0, 3, 4]
      expect(nextHeaderAfter(headers, 0)).toBe(3)
      expect(nextHeaderAfter(headers, 3)).toBe(4)
    })

    it("returns null for the last folder", () => {
      expect(nextHeaderAfter([0, 3, 4], 4)).toBeNull()
      expect(nextHeaderAfter([], 0)).toBeNull()
    })
  })

  describe("headerIndexForFolder", () => {
    it("finds the header row index for a folder id", () => {
      expect(headerIndexForFolder(rows, 10)).toBe(0)
      expect(headerIndexForFolder(rows, 30)).toBe(4)
    })

    it("returns -1 when the folder has no header row", () => {
      expect(headerIndexForFolder(rows, 999)).toBe(-1)
    })
  })

  describe("computeStickyState", () => {
    const base = {
      activeHeaderOffset: 0,
      nextHeaderOffset: 96,
      headerHeight: 32,
    }

    it("hides the overlay when the real header is at the top", () => {
      expect(computeStickyState({ ...base, scrollOffset: 0 })).toEqual({
        visible: false,
        translateY: 0,
      })
    })

    it("shows the overlay with no offset mid-folder", () => {
      expect(computeStickyState({ ...base, scrollOffset: 40 })).toEqual({
        visible: true,
        translateY: 0,
      })
    })

    it("pushes the overlay up as the next header enters the handoff window", () => {
      // next header at 96, scrolled to 80 → d=16 (<32) → translateY 16-32 = -16
      expect(computeStickyState({ ...base, scrollOffset: 80 })).toEqual({
        visible: true,
        translateY: -16,
      })
    })

    it("does not push while the next header is a full header height away", () => {
      // d === headerHeight is the exclusive boundary → no push yet.
      expect(computeStickyState({ ...base, scrollOffset: 64 })).toEqual({
        visible: true,
        translateY: 0,
      })
    })

    it("never pushes for the last folder (no next header)", () => {
      expect(
        computeStickyState({
          scrollOffset: 1000,
          activeHeaderOffset: 320,
          nextHeaderOffset: null,
          headerHeight: 32,
        })
      ).toEqual({ visible: true, translateY: 0 })
    })

    it("rounds the handoff offset to whole pixels", () => {
      // d = 95.4 - 80 = 15.4 → round(15.4 - 32) = round(-16.6) = -17
      expect(
        computeStickyState({
          scrollOffset: 80,
          activeHeaderOffset: 0,
          nextHeaderOffset: 95.4,
          headerHeight: 32,
        }).translateY
      ).toBe(-17)
    })
  })
})

describe("applyReorder", () => {
  it("moves an item forward", () => {
    expect(applyReorder([1, 2, 3, 4], 0, 2)).toEqual([2, 3, 1, 4])
  })

  it("moves an item backward", () => {
    expect(applyReorder([1, 2, 3, 4], 3, 1)).toEqual([1, 4, 2, 3])
  })

  it("returns a fresh copy on a no-op move", () => {
    const order = [1, 2, 3]
    const result = applyReorder(order, 1, 1)
    expect(result).toEqual([1, 2, 3])
    expect(result).not.toBe(order)
  })

  it("clamps the destination and ignores an out-of-range source", () => {
    expect(applyReorder([1, 2, 3], 0, 99)).toEqual([2, 3, 1])
    expect(applyReorder([1, 2, 3], 5, 0)).toEqual([1, 2, 3])
  })
})

describe("buildRows under a tag filter (hideEmptyFolders)", () => {
  // The caller narrows the buckets; buildRows only decides what an EMPTY one
  // means. Unfiltered it is "this folder is empty" (a hint row); filtered it is
  // "nothing here matches", and the folder is dropped.
  function rowsFor(args: {
    orderedFolderIds: number[]
    byFolder: Map<number, DbConversationSummary[]>
    hideEmptyFolders: boolean
    containerChildren?: Map<number, number[]>
    layout?: Parameters<typeof buildRows>[0]["layout"]
    unsentDrafts?: Parameters<typeof buildRows>[0]["unsentDrafts"]
  }): SidebarRow[] {
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: args.orderedFolderIds,
      byFolder: args.byFolder,
      folderExpanded: {},
      folderTotalCounts: new Map(),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      containerChildren: args.containerChildren,
      layout: args.layout,
      hideEmptyFolders: args.hideEmptyFolders,
      unsentDrafts: args.unsentDrafts,
    })
    const chatsIdx = rows.findIndex(
      (r) => r.kind === "section" && r.section === "chats"
    )
    return chatsIdx === -1 ? rows : rows.slice(0, chatsIdx)
  }

  const shape = (rows: SidebarRow[]) =>
    rows.map((r) =>
      r.kind === "section"
        ? `section:${r.section}:${r.count}`
        : r.kind === "folder" || r.kind === "root-group" || r.kind === "empty"
          ? `${r.kind}:${r.folderId}`
          : r.kind === "folder-group" || r.kind === "group-empty"
            ? `${r.kind}:${r.groupId}`
            : r.kind === "conversation"
              ? `conv:${r.conversation.id}`
              : r.kind
    )

  // #1639：筛选时没有匹配会话、但有没发出去的草稿的项目照样显示，草稿行
  // 是用户找回那份草稿的入口。
  it("keeps a folder holding only unsent drafts under the filter", () => {
    const byFolder = new Map([
      [10, [conv(1, 10)]],
      [20, []],
    ])
    expect(
      shape(
        rowsFor({
          orderedFolderIds: [10, 20, 30],
          byFolder,
          hideEmptyFolders: true,
          unsentDrafts: new Map([[20, [{ tabId: "new-b", preview: "草稿B" }]]]),
        })
      )
    ).toEqual([
      "section:folders:2",
      "folder:10",
      "conv:1",
      "folder:20",
      "unsent-draft",
    ])
  })

  it("drops folders with no match and counts only the folders shown", () => {
    const byFolder = new Map([
      [10, [conv(1, 10)]],
      [20, []],
    ])
    expect(
      shape(
        rowsFor({
          orderedFolderIds: [10, 20, 30],
          byFolder,
          hideEmptyFolders: true,
        })
      )
    ).toEqual(["section:folders:1", "folder:10", "conv:1"])
    // Unfiltered, the same buckets keep every folder and hint the empty ones.
    expect(
      shape(
        rowsFor({
          orderedFolderIds: [10, 20, 30],
          byFolder,
          hideEmptyFolders: false,
        })
      )
    ).toEqual([
      "section:folders:3",
      "folder:10",
      "conv:1",
      "folder:20",
      "empty:20",
      "folder:30",
      "empty:30",
    ])
  })

  it("says so when no folder has a match", () => {
    expect(
      shape(
        rowsFor({
          orderedFolderIds: [10, 20],
          byFolder: new Map(),
          hideEmptyFolders: true,
        })
      )
    ).toEqual(["section:folders:0", "folders-empty"])
  })

  it("keeps a container for a match in one worktree, and only that worktree", () => {
    const byFolder = new Map([
      [10, []],
      [11, [conv(5, 11)]],
      [12, []],
    ])
    expect(
      shape(
        rowsFor({
          orderedFolderIds: [10],
          byFolder,
          containerChildren: new Map([[10, [11, 12]]]),
          hideEmptyFolders: true,
        })
      )
    ).toEqual(["section:folders:1", "folder:10", "folder:11", "conv:5"])
  })

  it("keeps a container's own sessions sub-group only when they match", () => {
    const byFolder = new Map([
      [10, [conv(2, 10)]],
      [11, []],
    ])
    expect(
      shape(
        rowsFor({
          orderedFolderIds: [10],
          byFolder,
          containerChildren: new Map([[10, [11]]]),
          hideEmptyFolders: true,
        })
      )
    ).toEqual(["section:folders:1", "folder:10", "root-group:10", "conv:2"])
  })

  it("drops a group none of whose folders match, and the unmatched members", () => {
    const layout = {
      top: [
        { kind: "group" as const, id: 1 },
        { kind: "group" as const, id: 2 },
        { kind: "folder" as const, id: 30 },
      ],
      membersByGroup: new Map([
        [1, [10, 20]],
        [2, [40]],
      ]),
    }
    const byFolder = new Map([[20, [conv(7, 20)]]])
    expect(
      shape(
        rowsFor({
          orderedFolderIds: [10, 20, 40, 30],
          byFolder,
          layout,
          hideEmptyFolders: true,
        })
      )
    ).toEqual(["section:folders:1", "folder-group:1", "folder:20", "conv:7"])
  })
})

describe("buildRows — folder paging", () => {
  const convs = (folderId: number, n: number) =>
    Array.from({ length: n }, (_, i) => conv(folderId * 100 + i, folderId))
  const build = (folderLimits?: Record<number, number>) =>
    buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [1, 2],
      byFolder: new Map([
        [1, convs(1, 12)],
        [2, convs(2, 5)],
      ]),
      folderExpanded: {},
      folderTotalCounts: new Map([
        [1, 12],
        [2, 5],
      ]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      folderPageSize: FOLDER_PAGE_SIZE,
      folderLimits,
    })
  const convCount = (rows: SidebarRow[], folderId: number) =>
    rows.filter(
      (r) => r.kind === "conversation" && r.conversation.folder_id === folderId
    ).length
  const moreRows = (rows: SidebarRow[]) =>
    rows.filter((r) => r.kind === "folder-more")

  it("emits one page per folder plus a footer only where sessions remain", () => {
    const rows = build()
    expect(convCount(rows, 1)).toBe(5)
    expect(convCount(rows, 2)).toBe(5)
    expect(moreRows(rows)).toEqual([
      { kind: "folder-more", folderId: 1, remaining: 7, depth: 0 },
    ])
    // The footer follows the folder's last shown session.
    const footer = rows.findIndex((r) => r.kind === "folder-more")
    expect(rows[footer - 1]).toMatchObject({
      kind: "conversation",
      conversation: { id: 104 },
    })
  })

  it("lists an old unread session on the folder's first page", () => {
    const list = Array.from({ length: 7 }, (_, i) => conv(300 + i, 3))
    const byFolder = groupByFolderWithReuse(
      list,
      "created",
      new Map(),
      undefined,
      (c) => c.id === 300
    )
    const rows = buildRows({
      pinned: [],
      pinnedExpanded: true,
      orderedFolderIds: [3],
      byFolder,
      folderExpanded: {},
      folderTotalCounts: new Map([[3, 7]]),
      foldersExpanded: true,
      chatConversations: [],
      chatsExpanded: true,
      folderPageSize: FOLDER_PAGE_SIZE,
    })
    const shown = rows.flatMap((r) =>
      r.kind === "conversation" ? [r.conversation.id] : []
    )
    expect(shown).toHaveLength(FOLDER_PAGE_SIZE)
    expect(shown[0]).toBe(300)
  })

  it("honours a per-folder limit and retires the footer when all are out", () => {
    expect(convCount(build({ 1: 10 }), 1)).toBe(10)
    const all = build({ 1: 15 })
    expect(convCount(all, 1)).toBe(12)
    expect(moreRows(all)).toEqual([])
  })
})

// Cowork fork (#386): a conversation waiting on background work, or one the
// server marked「?」, counts as running — band 0, ahead of the unread ones.
describe("compareByAttention with background work", () => {
  it("puts waiting and「?」rows first, then unread, then read", () => {
    replaceServerBackgroundPending([
      { conversation_id: 1, count: 1, names: ["Watch CI"] },
      {
        conversation_id: 2,
        count: 0,
        names: [],
        state: "uncertain",
        reason: "agent_exited",
        tasks: [],
      },
    ])
    const ended = { status: "pending_review" }
    // Newest last, so the bands — not the time — decide the order.
    const waiting = conv(1, 10, ended)
    const unclear = conv(2, 10, ended)
    const unread = conv(3, 10, ended)
    const read = conv(4, 10, ended)
    const isUnread = (c: DbConversationSummary) => c.id !== 4
    const isActive = (c: DbConversationSummary) =>
      isConversationActive(useBackgroundPendingStore.getState(), c)

    const sorted = [read, unread, unclear, waiting].sort(
      compareByAttention(isUnread, undefined, isActive)
    )
    expect(sorted.map((c) => c.id)).toEqual([2, 1, 3, 4])

    const grouped = groupByFolderWithReuse(
      [read, unread, unclear, waiting],
      "updated",
      new Map(),
      undefined,
      isUnread,
      isActive
    )
    expect(grouped.get(10)!.map((c) => c.id)).toEqual([2, 1, 3, 4])

    const recent = selectRecentConversationsWithReuse(
      [read, unread, unclear, waiting],
      true,
      new Set([10]),
      [],
      "all",
      isUnread,
      undefined,
      isActive
    )
    expect(recent.map((c) => c.id)).toEqual([2, 1, 3, 4])

    useBackgroundPendingStore.setState({
      bySession: new Map(),
      byConversation: new Map(),
    })
  })

  it("keeps the old bands without an isActive predicate", () => {
    const running = conv(1, 10, { status: "in_progress" })
    const unread = conv(2, 10, { status: "pending_review" })
    const sorted = [unread, running].sort(compareByAttention(() => true))
    expect(sorted.map((c) => c.id)).toEqual([1, 2])
  })
})

// #650 第 11 次返工（收件箱 #716 的 P2）：只有失败排队消息的会话（消息没发出去、
// 智能体也没在跑）和刚建的会话一样排在前面：「最近」的第一页、文件夹的
// 「再显示 N 条」之前都看得到。不算进运行中，只影响排序。
describe("withQueuedFirst", () => {
  const isUnread = (c: DbConversationSummary) => c.id >= 100
  const queuedId = 5
  const sortsFirst = withQueuedFirst(
    isConversationActiveDefault,
    (c) => c.id === queuedId
  )
  function isConversationActiveDefault(c: DbConversationSummary) {
    return c.status === "in_progress"
  }

  it("puts a conversation with only failed queued messages on Recent's first page", () => {
    const unread = Array.from({ length: RECENT_PAGE_SIZE + 2 }, (_, i) =>
      conv(100 + i, 1, { status: "completed" })
    )
    const queued = conv(queuedId, 1, { status: "pending_review" })
    const list = selectRecentConversationsWithReuse(
      [...unread, queued],
      true,
      new Set([1]),
      [],
      "all",
      isUnread,
      () => false,
      sortsFirst
    )
    expect(list.slice(0, RECENT_PAGE_SIZE).map((c) => c.id)).toContain(queuedId)
    expect(list[0].id).toBe(queuedId)
  })

  it("puts it ahead of its folder's other sessions", () => {
    const others = Array.from({ length: FOLDER_PAGE_SIZE + 2 }, (_, i) =>
      conv(100 + i, 1, { status: "completed" })
    )
    const queued = conv(queuedId, 1, { status: "pending_review" })
    const grouped = groupByFolderWithReuse(
      [...others, queued],
      "created",
      new Map(),
      undefined,
      isUnread,
      sortsFirst
    )
    expect(grouped.get(1)?.[0].id).toBe(queuedId)
  })

  it("puts it first in the Chat section too, like Recent and folders (#768)", () => {
    const chats = [101, 102, 103].map((id) =>
      conv(id, 99, { kind: "chat", status: "completed" })
    )
    const queued = conv(queuedId, 99, {
      kind: "chat",
      status: "pending_review",
    })
    const list = selectChatConversationsWithReuse(
      [...chats, queued],
      true,
      [],
      () => false,
      sortsFirst
    )
    expect(list.map((c) => c.id)).toEqual([queuedId, 103, 102, 101])
    const recent = selectRecentConversationsWithReuse(
      [...chats, queued],
      true,
      new Set(),
      [],
      "chats",
      () => false,
      () => false,
      sortsFirst
    )
    expect(recent.map((c) => c.id)).toEqual(list.map((c) => c.id))
  })

  it("leaves everything else to the running test", () => {
    expect(sortsFirst(conv(7, 1, { status: "in_progress" }))).toBe(true)
    expect(sortsFirst(conv(8, 1, { status: "pending_review" }))).toBe(false)
  })
})

describe("buildRows — working scope", () => {
  const c = (id: number, folderId: number, kind = "regular") =>
    ({
      id,
      folder_id: folderId,
      agent_type: "claude_code",
      kind,
      child_count: 0,
      pinned_at: null,
    }) as unknown as DbConversationSummary
  const base = {
    workingScope: true,
    hideEmptyFolders: true,
    pinned: [],
    pinnedExpanded: true,
    orderedFolderIds: [1, 2],
    folderExpanded: {},
    folderTotalCounts: new Map<number, number>(),
    foldersExpanded: true,
    chatsExpanded: true,
  }
  const kinds = (rows: SidebarRow[]) =>
    rows.map((row) =>
      row.kind === "section"
        ? `section:${row.section}`
        : row.kind === "folder"
          ? `folder:${row.folderId}`
          : row.kind === "conversation"
            ? `conv:${row.conversation.id}`
            : row.kind
    )

  it("lists only folders that hold a session, and no empty Chat section", () => {
    const rows = buildRows({
      ...base,
      byFolder: new Map([[2, [c(5, 2), c(6, 2)]]]),
      chatConversations: [],
    })
    expect(kinds(rows)).toEqual([
      "section:folders",
      "folder:2",
      "conv:5",
      "conv:6",
    ])
  })

  it("drops the Folders section when only chats are in hand", () => {
    const rows = buildRows({
      ...base,
      byFolder: new Map(),
      chatConversations: [c(7, 9, "chat")],
    })
    expect(kinds(rows)).toEqual(["section:chats", "conv:7"])
  })

  it("is empty when nothing is in hand", () => {
    expect(
      buildRows({ ...base, byFolder: new Map(), chatConversations: [] })
    ).toEqual([])
  })
})
