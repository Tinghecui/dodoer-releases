import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import zhMessages from "@/i18n/messages/zh-CN.json"
import {
  CoworkTeamError,
  type TeamEntriesPage,
  type TeamEntry,
  type TeamSharedItem,
  type TeamView,
} from "@/lib/cowork/team"
import {
  useCoworkTeamStore,
  type SharedSessionTarget,
} from "@/stores/cowork-team-store"
import { useTabStore } from "@/stores/tab-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  consumeContinuePrompt,
  resetContinuePromptsForTests,
} from "@/lib/cowork/continue-handoff"
import {
  draftMessageQueueStorageKey,
  readStoredQueue,
} from "@/lib/cowork/message-queue-storage"
import type { FolderDetail } from "@/lib/types"
import { useOverlayHostHidden } from "@/components/ui/overlay-host-hidden"
import { leftChromeReserve, rightChromeReserve } from "@/lib/window-chrome"
import {
  RightChromePortal,
  RightChromeSlot,
} from "@/components/layout/right-chrome-slot"
import {
  COMMENTS_POLL_MS,
  SessionCommentsButton,
  useOwnCommentsStore,
} from "./session-comments"
import {
  SHARED_VIEW_POLL_MS,
  SharedSessionHost,
  sharedSessionPortalLink,
} from "./shared-session-view"

const api = vi.hoisted(() => ({
  teamEntries:
    vi.fn<
      (owner: string, id: string, after: number) => Promise<TeamEntriesPage>
    >(),
  copy: vi.fn<(text: string) => Promise<boolean>>(),
  teamComments: vi.fn(),
  teamCommentsSeen: vi.fn(),
  teamCommentAdd: vi.fn(),
  teamTargets: vi.fn(),
  teamShared: vi.fn<() => Promise<TeamSharedItem[]>>(),
  teamView: vi.fn<(group: string) => Promise<TeamView>>(),
  openConversations: vi.fn(),
  activateConversationPane: vi.fn(),
}))
// 窗口四角浮层要让出的位置跟着侧栏、辅助面板和工作区模式走：换成能改的替身。
const chrome = vi.hoisted(() => ({
  sidebarOpen: true,
  auxOpen: false,
  mode: "conversation" as "conversation" | "files" | "fusion",
  mobile: false,
}))
// #2171：手机上关掉只读视图时要重新打开侧栏抽屉，换成能看到调用的替身。
const sidebarSetOpen = vi.hoisted(() => vi.fn<(open: boolean) => void>())
vi.mock("@/contexts/sidebar-context", () => {
  const ctx = () => ({ isOpen: chrome.sidebarOpen, setOpen: sidebarSetOpen })
  return { useSidebarContext: ctx, useOptionalSidebarContext: ctx }
})
const auxSetOpen = vi.hoisted(() => vi.fn<(open: boolean) => void>())
vi.mock("@/contexts/aux-panel-context", () => ({
  useAuxPanelContext: () => ({ isOpen: chrome.auxOpen }),
  useOptionalAuxPanelContext: () => ({
    isOpen: chrome.auxOpen,
    setOpen: auxSetOpen,
  }),
}))
vi.mock("@/hooks/use-appearance", () => ({
  useZoomLevel: () => ({ zoomLevel: 100, setZoomLevel: vi.fn() }),
}))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => chrome.mobile }))
// 打开只读视图时要切回会话工作区、放下铺满的文件区：换成能看到调用的替身。
vi.mock("@/contexts/workbench-route-context", () => ({
  useOptionalWorkbenchRoute: () => ({
    routeId: "conversations",
    isConversations: true,
    setRoute: vi.fn(),
    openConversations: api.openConversations,
  }),
}))
vi.mock("@/contexts/workspace-context", () => ({
  useOptionalWorkspaceActions: () => ({
    activateConversationPane: api.activateConversationPane,
  }),
  useWorkspaceView: () => ({
    mode: chrome.mode,
    conversationMaximized: false,
  }),
}))
vi.mock("@/lib/cowork/team", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/cowork/team")>()
  return {
    ...actual,
    teamEntries: api.teamEntries,
    teamComments: api.teamComments,
    teamCommentsSeen: api.teamCommentsSeen,
    teamCommentAdd: api.teamCommentAdd,
    teamTargets: api.teamTargets,
    teamShared: api.teamShared,
    teamView: api.teamView,
  }
})
vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return { ...actual, copyTextToClipboard: api.copy }
})
// MessageResponse（Streamdown）在 jsdom 里太重：换成一个能看出「走了 markdown
// 渲染」的替身。
vi.mock("@/components/ai-elements/message", () => ({
  MessageResponse: ({ children }: { children: string }) => (
    <div data-md="">{children}</div>
  ),
}))

const NOW = Date.parse("2026-11-23T10:00:00Z")

const TARGET: SharedSessionTarget = {
  owner: "member-a",
  ownerLabel: "Wang",
  id: "42",
  title: "Fix login",
  via: { kind: "shared" },
}

function entry(seq: number, kind: TeamEntry["kind"], text: string): TeamEntry {
  return { seq, kind, text, ts: "2026-11-23T09:50:00Z" }
}

function page(
  entries: TeamEntry[],
  agent: Partial<TeamEntriesPage["agent"]> = {}
): TeamEntriesPage {
  return {
    agent: {
      owner: "member-a",
      ownerLabel: "Wang",
      id: "42",
      title: "Fix login",
      state: "running",
      updatedAt: "2026-11-23T09:57:00Z",
      ...agent,
    },
    entries,
    total: entries.length,
    reason: null,
  }
}

function makeAvailable(
  portalUrl: string | null = "https://portal.example.com/",
  leaderOf: { id: string; name: string }[] = []
) {
  act(() => {
    useCoworkTeamStore.getState().setStatus({
      applicable: true,
      enabled: true,
      me: { name: "member-c", label: "Chen" },
      leaderOf,
      portalUrl,
      admin: false,
    })
  })
}

function renderHost() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <SharedSessionHost>
        <div data-testid="conversation-below">own conversation</div>
      </SharedSessionHost>
    </NextIntlClientProvider>
  )
}

async function flush() {
  await act(async () => {
    await Promise.resolve()
  })
}

async function open(target: SharedSessionTarget = TARGET) {
  act(() => {
    useCoworkTeamStore.getState().openSharedSession(target)
  })
  await flush()
}

function view(): HTMLElement | null {
  return document.querySelector("[data-shared-session-view]")
}

let hidden = false

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: false })
  vi.setSystemTime(NOW)
  hidden = false
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hidden,
  })
  useCoworkTeamStore.getState().reset()
  api.teamEntries.mockReset()
  api.copy.mockReset()
  api.copy.mockResolvedValue(true)
  api.teamComments.mockReset()
  api.teamComments.mockResolvedValue({ isOwner: false, ids: [], comments: [] })
  api.teamCommentsSeen.mockReset()
  api.teamCommentsSeen.mockResolvedValue({ owner: "", id: "", seenId: null })
  api.teamCommentAdd.mockReset()
  api.teamCommentAdd.mockResolvedValue(undefined)
  api.teamTargets.mockReset()
  api.teamTargets.mockResolvedValue({ users: [], groups: [] })
  api.teamShared.mockReset()
  api.teamShared.mockResolvedValue([])
  api.teamView.mockReset()
  api.teamView.mockRejectedValue(new CoworkTeamError("forbidden", ""))
  api.openConversations.mockReset()
  api.activateConversationPane.mockReset()
  chrome.sidebarOpen = true
  chrome.auxOpen = false
  chrome.mode = "conversation"
  chrome.mobile = false
  sidebarSetOpen.mockReset()
  auxSetOpen.mockReset()
  auxSetOpen.mockImplementation((open) => {
    chrome.auxOpen = open
  })
})

afterEach(() => {
  vi.useRealTimers()
  useCoworkTeamStore.getState().reset()
})

describe("sharedSessionPortalLink", () => {
  it("joins the portal address with /s/<owner>/<id>", () => {
    expect(
      sharedSessionPortalLink("https://portal.example.com/", "member-a", "42")
    ).toBe("https://portal.example.com/s/member-a/42")
    expect(
      sharedSessionPortalLink("https://portal.example.com", "member-a", "42")
    ).toBe("https://portal.example.com/s/member-a/42")
    expect(sharedSessionPortalLink(null, "member-a", "42")).toBeNull()
  })
})

describe("SharedSessionHost", () => {
  it("covers the conversation pane without adding a tab or unmounting what is below", async () => {
    makeAvailable()
    api.teamEntries.mockResolvedValue(page([]))
    renderHost()
    const below = screen.getByTestId("conversation-below")
    expect(view()).toBeNull()
    const tabsBefore = useTabStore.getState().rawTabs

    await open()

    expect(view()).not.toBeNull()
    expect(useTabStore.getState().rawTabs).toBe(tabsBefore)
    // 下面的会话还挂着，是同一个节点。
    expect(screen.getByTestId("conversation-below")).toBe(below)

    act(() => {
      useCoworkTeamStore.getState().closeSharedSession()
    })
    expect(view()).toBeNull()
    expect(screen.getByTestId("conversation-below")).toBe(below)
  })

  it("renders the four entry kinds, all through the shared markdown renderer", async () => {
    makeAvailable()
    api.teamEntries.mockResolvedValue(
      page([
        entry(0, "user", "please fix <b>login</b>"),
        entry(1, "thought", "thinking about **cookies**"),
        entry(2, "tool", "ran tests"),
        entry(3, "assistant", "Done, see **notes**"),
      ])
    )
    renderHost()
    await open()

    const kinds = Array.from(
      document.querySelectorAll("[data-shared-entry]")
    ).map((el) => el.getAttribute("data-shared-entry"))
    expect(kinds).toEqual(["user", "thought", "tool", "assistant"])
    const md = Array.from(document.querySelectorAll("[data-md]")).map(
      (el) => el.textContent
    )
    // 四种块的正文都走现成的 markdown 渲染和净化（完成标准 5）。
    expect(md).toEqual([
      "please fix <b>login</b>",
      "thinking about **cookies**",
      "ran tests",
      "Done, see **notes**",
    ])
  })

  it("polls every 3 seconds after the last seq, and not while the page is hidden", async () => {
    makeAvailable()
    api.teamEntries
      .mockResolvedValueOnce(
        page([entry(0, "user", "a"), entry(1, "assistant", "b")])
      )
      .mockResolvedValueOnce(page([entry(2, "assistant", "c")]))
      .mockResolvedValue(page([]))
    renderHost()
    await open()

    expect(api.teamEntries).toHaveBeenCalledTimes(1)
    expect(api.teamEntries).toHaveBeenLastCalledWith("member-a", "42", -1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(api.teamEntries).toHaveBeenCalledTimes(2)
    expect(api.teamEntries).toHaveBeenLastCalledWith("member-a", "42", 1)
    expect(document.querySelectorAll("[data-shared-entry]")).toHaveLength(3)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(api.teamEntries).toHaveBeenCalledTimes(3)
    expect(api.teamEntries).toHaveBeenLastCalledWith("member-a", "42", 2)

    hidden = true
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000)
    })
    expect(api.teamEntries).toHaveBeenCalledTimes(3)

    // 关掉以后不再拉。
    hidden = false
    act(() => {
      useCoworkTeamStore.getState().closeSharedSession()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000)
    })
    expect(api.teamEntries).toHaveBeenCalledTimes(3)
  })

  it("shows the read-only bar, last update and copies the portal link", async () => {
    makeAvailable()
    api.teamEntries.mockResolvedValue(page([entry(0, "user", "a")]))
    renderHost()
    await open()

    const bar = document.querySelector("[data-shared-session-bar]")
    expect(bar?.textContent).toContain(
      "Read-only · Wang's conversation · Shared by Wang"
    )
    expect(bar?.textContent).toContain(
      "Wang only allows viewing; you can't message their agent from here"
    )
    expect(bar?.textContent).toContain("Last updated: 3 minutes ago")
    expect(screen.getByText("Fix login")).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "Copy link" }))
    await flush()
    expect(api.copy).toHaveBeenCalledWith(
      "https://portal.example.com/s/member-a/42"
    )
  })

  it("names the group for a leader and has no copy link without a portal address", async () => {
    makeAvailable(null)
    api.teamEntries.mockResolvedValue(page([]))
    renderHost()
    await open({ ...TARGET, via: { kind: "leader", groupName: "Backend" } })

    const bar = document.querySelector("[data-shared-session-bar]")
    expect(bar?.textContent).toContain(
      "Read-only · Wang's conversation · You lead Backend"
    )
    expect(screen.queryByRole("button", { name: "Copy link" })).toBeNull()
  })

  describe("只读条按可见原因写（#1390）", () => {
    const barText = () =>
      document.querySelector("[data-shared-session-bar]")?.textContent ?? ""

    function sharedItem(via: TeamSharedItem["via"]): TeamSharedItem {
      return {
        owner: "member-a",
        ownerLabel: "Wang",
        id: "42",
        title: "Fix login",
        state: "running",
        updatedAt: "2026-11-23T09:57:00Z",
        note: "",
        sharedAt: "2026-11-23T09:00:00Z",
        isNew: false,
        summary: null,
        via,
      }
    }

    function teamOf(members: string[]): TeamView {
      return {
        id: "1",
        name: "Backend",
        since: "",
        members: members.map((name) => ({
          name,
          label: name,
          running: 0,
          waiting: 0,
          sessions: [],
        })),
      }
    }

    it("只直接分享：写「由对方分享」，我不是组长时不查 team", async () => {
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([]))
      renderHost()
      await open({ ...TARGET, sharedVia: [{ type: "user" }] })
      await flush()
      expect(barText()).toContain(
        "Read-only · Wang's conversation · Shared by Wang"
      )
      expect(barText()).not.toContain("Shared with")
      expect(api.teamView).not.toHaveBeenCalled()
    })

    it("只分享给组：写「分享给了某组」，不写「由对方分享」", async () => {
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([]))
      renderHost()
      await open({
        ...TARGET,
        sharedVia: [{ type: "group", id: "1", name: "Backend" }],
      })
      await flush()
      expect(barText()).toContain(
        "Read-only · Wang's conversation · Shared with Backend"
      )
      expect(barText()).not.toContain("Shared by")
    })

    it("直接分享加组长：按「直接分享 → 分享给组 → 组长」列出，每种只出现一次", async () => {
      makeAvailable(null, [
        { id: "1", name: "Backend" },
        { id: "2", name: "Ops" },
      ])
      api.teamEntries.mockResolvedValue(page([]))
      api.teamView.mockImplementation(async (group) =>
        group === "1"
          ? teamOf(["member-a", "member-b"])
          : { ...teamOf(["member-b"]), id: "2", name: "Ops" }
      )
      renderHost()
      await open({
        ...TARGET,
        sharedVia: [
          { type: "group", id: "3", name: "Infra" },
          { type: "user" },
          { type: "user" },
          { type: "group", id: "3", name: "Infra" },
        ],
      })
      await flush()
      await flush()
      expect(barText()).toContain(
        "Read-only · Wang's conversation · Shared by Wang · Shared with Infra · You lead Backend"
      )
      expect(barText()).not.toContain("You lead Ops")
      expect(api.teamView).toHaveBeenCalledWith("1")
      expect(api.teamView).toHaveBeenCalledWith("2")
    })

    it("查 team 失败时不写组长那一条", async () => {
      makeAvailable(null, [{ id: "1", name: "Backend" }])
      api.teamEntries.mockResolvedValue(page([]))
      renderHost()
      await open({ ...TARGET, sharedVia: [{ type: "user" }] })
      await flush()
      await flush()
      expect(barText()).toContain(
        "Read-only · Wang's conversation · Shared by Wang"
      )
      expect(barText()).not.toContain("You lead")
    })

    it("只组长（从「团队」打开、分享给我里没有它）：只写「你是某组组长」", async () => {
      makeAvailable(null, [{ id: "1", name: "Backend" }])
      api.teamEntries.mockResolvedValue(page([]))
      api.teamShared.mockResolvedValue([])
      renderHost()
      await open({ ...TARGET, via: { kind: "leader", groupName: "Backend" } })
      await flush()
      await flush()
      expect(api.teamShared).toHaveBeenCalledTimes(1)
      expect(barText()).toContain(
        "Read-only · Wang's conversation · You lead Backend"
      )
      expect(barText()).not.toContain("Shared")
    })

    it("中文：从「团队」打开、分享给我里也有它，按它的 via 加上前两种", async () => {
      makeAvailable(null, [{ id: "1", name: "预发测试组" }])
      api.teamEntries.mockResolvedValue(page([]))
      api.teamShared.mockResolvedValue([
        sharedItem([
          { type: "user" },
          { type: "group", id: "1", name: "预发测试组" },
        ]),
      ])
      render(
        <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
          <SharedSessionHost>{null}</SharedSessionHost>
        </NextIntlClientProvider>
      )
      await open({
        ...TARGET,
        ownerLabel: "爱丽丝",
        via: { kind: "leader", groupName: "预发测试组" },
      })
      await flush()
      await flush()
      expect(barText()).toContain(
        "由Wang分享 · 分享给了预发测试组 · 你是预发测试组组长"
      )
    })
  })

  it("says what the agent waits for when it is blocked on its owner", async () => {
    makeAvailable()
    api.teamEntries.mockResolvedValue(
      page([], {
        state: "waiting",
        awaiting: { reason: "question", title: "Which schema?" },
      })
    )
    renderHost()
    await open()
    const banner = document.querySelector("[data-shared-session-waiting]")
    expect(banner?.getAttribute("data-shared-session-waiting")).toBe("question")
    expect(banner?.textContent).toContain(
      "Wang's agent is waiting for them to answer a question"
    )
    expect(banner?.textContent).toContain("Which schema?")
  })

  it("does not claim the agent is waiting when a finished turn only needs a look (#1513)", async () => {
    makeAvailable()
    api.teamEntries.mockResolvedValue(page([], { state: "waiting" }))
    renderHost()
    await open()
    expect(document.querySelector("[data-shared-session-waiting]")).toBeNull()
    expect(screen.queryByText(/is waiting for/)).toBeNull()
  })

  it("clears the content when the share is gone", async () => {
    makeAvailable()
    api.teamEntries
      .mockResolvedValueOnce(page([entry(0, "assistant", "secret plan")]))
      .mockRejectedValueOnce(new CoworkTeamError("not_found", "not found"))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    renderHost()
    await open()
    expect(document.querySelectorAll("[data-shared-entry]")).toHaveLength(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(document.querySelectorAll("[data-shared-entry]")).toHaveLength(0)
    expect(
      screen.getByText(
        "The share was withdrawn, or you're no longer in this group"
      )
    ).toBeTruthy()
    // 专门提示照旧，但服务端原文也记一行，方便排查。
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain(
      "not_found not found"
    )
    warn.mockRestore()
    // 不再接着拉。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000)
    })
    expect(api.teamEntries).toHaveBeenCalledTimes(2)
  })

  it("comes back by itself when the share is restored while the view stays open (#2964)", async () => {
    makeAvailable()
    api.teamEntries
      .mockResolvedValueOnce(page([entry(0, "assistant", "first")]))
      .mockRejectedValueOnce(new CoworkTeamError("not_found", "not found"))
      .mockRejectedValueOnce(new CoworkTeamError("not_found", "not found"))
      .mockResolvedValue(
        page([entry(0, "assistant", "first"), entry(1, "user", "second")])
      )
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    renderHost()
    await open()
    expect(document.querySelectorAll("[data-shared-entry]")).toHaveLength(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(document.querySelector("[data-shared-session-gone]")).not.toBeNull()

    // 对方重新分享了，用户什么都不点：30 秒内视图自己恢复。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    warn.mockRestore()
    expect(document.querySelector("[data-shared-session-gone]")).toBeNull()
    // 从头拉，内容不和取消前的拼在一起重复。
    expect(api.teamEntries).toHaveBeenCalledWith("member-a", "42", -1)
    expect(
      Array.from(document.querySelectorAll("[data-md]")).map(
        (el) => el.textContent
      )
    ).toEqual(["first", "second"])
    // 恢复后回到 3 秒一次的频率。
    const calls = api.teamEntries.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(api.teamEntries).toHaveBeenCalledTimes(calls + 1)
    expect(api.teamEntries).toHaveBeenLastCalledWith("member-a", "42", 1)
  })

  it("#2986：分享取消（留言栏不画）期间轮询拉到的新留言不标已读", async () => {
    makeAvailable()
    api.teamEntries
      .mockResolvedValueOnce(page([entry(0, "assistant", "first")]))
      .mockRejectedValue(new CoworkTeamError("not_found", "not found"))
    const comment = (id: string) => ({
      id,
      seq: null,
      parentId: null,
      author: "member-a",
      authorLabel: "Wang",
      former: false,
      body: `note ${id}`,
      createdAt: "2026-11-23T09:50:00Z",
      mine: false,
      canDelete: false,
      anchor: null,
      forwardedAt: null,
    })
    api.teamComments.mockResolvedValue({
      isOwner: false,
      ids: ["1"],
      comments: [comment("1")],
    })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    renderHost()
    await open()
    await flush()
    expect(api.teamCommentsSeen).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(document.querySelector("[data-shared-session-gone]")).not.toBeNull()
    expect(document.querySelector("[data-comments-sidebar]")).toBeNull()

    api.teamComments.mockResolvedValue({
      isOwner: false,
      ids: ["1", "2"],
      comments: [comment("1"), comment("2")],
    })
    const before = api.teamComments.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(COMMENTS_POLL_MS)
    })
    await flush()
    warn.mockRestore()
    expect(api.teamComments.mock.calls.length).toBeGreaterThan(before)
    expect(api.teamCommentsSeen).toHaveBeenCalledTimes(1)
  })

  it("中文界面：读取失败只说「出了点问题，稍后再试」，查不到服务端原文", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    makeAvailable()
    api.teamEntries.mockRejectedValue(
      new CoworkTeamError("invalid", "after 要是整数")
    )
    render(
      <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
        <SharedSessionHost>
          <div>own conversation</div>
        </SharedSessionHost>
      </NextIntlClientProvider>
    )
    await open()
    expect(screen.getByText("读取失败：出了点问题，稍后再试")).toBeTruthy()
    expect(screen.queryByText(/要是整数/)).toBeNull()
    warn.mockRestore()
  })

  it("loads again when the same share is opened after it was withdrawn", async () => {
    makeAvailable()
    api.teamEntries
      .mockRejectedValueOnce(new CoworkTeamError("not_found", "not found"))
      .mockResolvedValue(page([entry(0, "assistant", "shared again")]))
    renderHost()
    await open()
    expect(document.querySelector("[data-shared-session-gone]")).not.toBeNull()

    // 对方又分享了同一个会话，用户在列表里再点它：要重新拉、恢复轮询。
    await open()
    expect(document.querySelector("[data-shared-session-gone]")).toBeNull()
    expect(document.querySelectorAll("[data-shared-entry]")).toHaveLength(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(api.teamEntries).toHaveBeenCalledTimes(3)
    expect(api.teamEntries).toHaveBeenLastCalledWith("member-a", "42", 0)
  })

  it("has no control that could message, stop or approve the other agent", async () => {
    makeAvailable()
    api.teamEntries.mockResolvedValue(
      page([entry(0, "assistant", "need approval")], { state: "waiting" })
    )
    renderHost()
    await open()
    const root = view()!
    // 第 5 行：唯一的输入框是留言输入，写明不会发给对方的智能体。
    const inputs = Array.from(
      root.querySelectorAll("textarea, input, [contenteditable]")
    )
    expect(inputs).toHaveLength(1)
    expect(inputs[0].closest("[data-comment-composer]")).not.toBeNull()
    expect(inputs[0].getAttribute("placeholder")).toBe(
      "Leave a comment for Wang — it won't be sent to their agent"
    )
    // 留言以外的按钮只有收起和复制链接。
    // 头部的「留言」按钮只收起、打开留言栏（#1820），也算留言的界面。
    const COMMENT_UI =
      "[data-comment-composer], [data-comments-sidebar], [data-comment-on-entry], [data-shared-comments-button]"
    const buttons = Array.from(root.querySelectorAll("button"))
      .filter((b) => !b.closest(COMMENT_UI))
      .map((b) => b.getAttribute("aria-label") || b.textContent)
    expect(buttons.sort()).toEqual([
      "Close",
      "Copy link",
      "Let my agent continue",
    ])
  })

  it("folds away when one of my conversations or a tab is clicked", async () => {
    makeAvailable()
    api.teamEntries.mockResolvedValue(page([]))
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <div>
          <button data-conversation-id="7">mine</button>
          <button data-tab-id="tab-1">tab</button>
        </div>
        <SharedSessionHost>
          <div />
        </SharedSessionHost>
      </NextIntlClientProvider>
    )
    await open()
    expect(view()).not.toBeNull()
    fireEvent.pointerDown(screen.getByText("mine"))
    expect(view()).toBeNull()

    await open()
    expect(view()).not.toBeNull()
    fireEvent.pointerDown(screen.getByText("tab"))
    expect(view()).toBeNull()
  })

  it("folds away when an already selected conversation or tab is activated from the keyboard", async () => {
    makeAvailable()
    api.teamEntries.mockResolvedValue(page([]))
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <div>
          <button data-conversation-id="7">mine</button>
          <button data-tab-id="tab-1">tab</button>
        </div>
        <SharedSessionHost>
          <div />
        </SharedSessionHost>
      </NextIntlClientProvider>
    )
    // 键盘回车、空格激活按钮只发 click，不发 pointerdown；活动标签也不变。
    await open()
    fireEvent.click(screen.getByText("mine"))
    expect(view()).toBeNull()

    await open()
    fireEvent.click(screen.getByText("tab"))
    expect(view()).toBeNull()
  })

  it("brings the conversation workspace forward when it opens", async () => {
    makeAvailable()
    api.teamEntries.mockResolvedValue(page([]))
    renderHost()
    expect(api.openConversations).not.toHaveBeenCalled()
    expect(api.activateConversationPane).not.toHaveBeenCalled()
    await open()
    // 停在自动化这类整页功能上、或者文件区铺满时，都要先回到会话区域。
    expect(api.openConversations).toHaveBeenCalledTimes(1)
    expect(api.activateConversationPane).toHaveBeenCalledTimes(1)
    // 换看另一个会话也一样。
    await open({ ...TARGET, id: "43" })
    expect(api.openConversations).toHaveBeenCalledTimes(2)
    expect(api.activateConversationPane).toHaveBeenCalledTimes(2)
    // 开着时切到整页功能或铺满文件区，再点同一条分享：也要再回到会话区域，
    // 不然视图还被盖着，像点了没反应。
    await open({ ...TARGET, id: "43" })
    expect(api.openConversations).toHaveBeenCalledTimes(3)
    expect(api.activateConversationPane).toHaveBeenCalledTimes(3)
  })

  it("tells drawers portaled out of the covered conversation to hide", async () => {
    makeAvailable()
    api.teamEntries.mockResolvedValue(page([]))
    function Probe() {
      return (
        <output data-testid="probe">{String(useOverlayHostHidden())}</output>
      )
    }
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SharedSessionHost>
          <Probe />
        </SharedSessionHost>
      </NextIntlClientProvider>
    )
    expect(screen.getByTestId("probe").textContent).toBe("false")
    await open()
    expect(screen.getByTestId("probe").textContent).toBe("true")
    act(() => {
      useCoworkTeamStore.getState().closeSharedSession()
    })
    expect(screen.getByTestId("probe").textContent).toBe("false")
  })

  // #2596 / #2603：只读视图盖住自己的会话时，自己会话挂在右上胶囊里的
  // 留言按钮要退回被藏起来的原处：胶囊里看不到、点不到，留言栏也打不开。
  it("takes my own conversation's comments button out of the top-right capsule while open", async () => {
    makeAvailable()
    api.teamEntries.mockResolvedValue(page([]))
    useOwnCommentsStore.getState().reset()
    const { container } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <RightChromeSlot />
        <SharedSessionHost>
          <RightChromePortal
            enabled
            fallback={
              <div data-testid="fallback">
                <SessionCommentsButton conversationId={7} />
              </div>
            }
          >
            <SessionCommentsButton conversationId={7} />
          </RightChromePortal>
        </SharedSessionHost>
      </NextIntlClientProvider>
    )
    const slot = container.querySelector("[data-right-chrome-slot]")!
    expect(slot.querySelector("[data-session-comments-button]")).not.toBeNull()

    await open()

    expect(slot.querySelector("[data-session-comments-button]")).toBeNull()
    expect(slot.childElementCount).toBe(0)
    for (const button of document.querySelectorAll<HTMLButtonElement>(
      "[data-session-comments-button]"
    )) {
      // 还能找到的只有原处那个：它在被藏起来的子树里。
      expect(screen.getByTestId("fallback").contains(button)).toBe(true)
    }
    expect(useOwnCommentsStore.getState().openFor).toBeNull()

    act(() => {
      useCoworkTeamStore.getState().closeSharedSession()
    })
    expect(slot.querySelector("[data-session-comments-button]")).not.toBeNull()
    expect(useOwnCommentsStore.getState().openFor).toBeNull()
  })

  it("folds away when the team feature becomes unavailable", async () => {
    makeAvailable()
    api.teamEntries.mockResolvedValue(page([]))
    renderHost()
    await open()
    act(() => {
      useCoworkTeamStore.getState().markUnavailable()
    })
    expect(view()).toBeNull()
  })

  // #1401：右上角的浮动工具栏（留言、分享、终端、设置）固定在窗口角上，
  // 只读视图的顶栏要像会话顶栏一样给它留位置，不然复制链接和关闭叉号被盖住。
  it("keeps the top row's buttons clear of the window's corner overlays", async () => {
    makeAvailable()
    api.teamEntries.mockResolvedValue(page([]))
    renderHost()
    await open()
    const row = screen.getByRole("button", { name: "Close" }).parentElement!
    const last = row.lastElementChild as HTMLElement
    expect(last.classList.contains("chrome-reserve")).toBe(true)
    expect(last.style.width).toBe(`${rightChromeReserve(false, 100)}px`)
    // 侧栏开着时左上角没有浮层压在这一行上。
    const first = row.firstElementChild as HTMLElement
    expect(first.classList.contains("chrome-reserve")).toBe(true)
    expect(first.style.width).toBe("0px")
  })

  it("reserves the left corner while the sidebar is collapsed and none on the right while the aux panel is open", async () => {
    chrome.sidebarOpen = false
    chrome.auxOpen = true
    makeAvailable()
    api.teamEntries.mockResolvedValue(page([]))
    renderHost()
    await open()
    const row = screen.getByRole("button", { name: "Close" }).parentElement!
    const first = row.firstElementChild as HTMLElement
    expect(first.style.width).toBe(`${leftChromeReserve(false, 100)}px`)
    const last = row.lastElementChild as HTMLElement
    expect(last.style.width).toBe("0px")
  })

  // #1416：侧栏收起时左下角浮着状态胶囊，底部留言框和它重叠就整体往上让开，
  // 不然胶囊压住留言框左端，点那里弹的是账户菜单。
  it("lifts the comment box above the bottom-left status capsule it would sit under", async () => {
    chrome.sidebarOpen = false
    const capsule = document.createElement("div")
    capsule.setAttribute("data-status-capsule", "left")
    document.body.appendChild(capsule)
    const rect = (left: number, top: number, width: number, height: number) =>
      ({
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect
    const spy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: Element) {
        if (this === capsule) return rect(12, 854, 200, 32)
        if (this.closest("[data-shared-session-view]")) {
          return rect(100, 800, 700, 100)
        }
        return rect(0, 0, 0, 0)
      })
    try {
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([]))
      renderHost()
      await open()
      const box = screen.getByPlaceholderText(/Leave a comment/)
      const footer = box.closest(".border-t") as HTMLElement
      expect(footer.style.paddingBottom).toBe("40px")
    } finally {
      spy.mockRestore()
      capsule.remove()
    }
  })

  it("leaves the comment box where it is when no status capsule overlaps it", async () => {
    makeAvailable()
    api.teamEntries.mockResolvedValue(page([]))
    renderHost()
    await open()
    const box = screen.getByPlaceholderText(/Leave a comment/)
    const footer = box.closest(".border-t") as HTMLElement
    expect(footer.style.paddingBottom).toBe("")
  })

  // #1820：和自己会话的留言栏（#1649）一样，对话列加留言栏这一行太窄、辅助面板
  // 又开着时，先收起辅助面板；关掉只读视图时再打开。
  describe("room for the comments column (#1820)", () => {
    function measureRow(width: number | (() => number)) {
      return vi
        .spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockImplementation(function (this: HTMLElement) {
          // 留言栏那一行和只读视图本身量成同一个宽度（这一行占满视图的宽）。
          const aside =
            this.querySelector(":scope > [data-comments-sidebar]") ||
            this.hasAttribute("data-shared-session-view")
          const w = aside ? (typeof width === "function" ? width() : width) : 0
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
        })
    }

    it("too narrow: closes the aux panel, and reopens it when the view closes", async () => {
      chrome.auxOpen = true
      const spy = measureRow(600)
      try {
        makeAvailable()
        api.teamEntries.mockResolvedValue(page([]))
        renderHost()
        await open()
        expect(auxSetOpen).toHaveBeenCalledWith(false)
        expect(auxSetOpen).toHaveBeenCalledTimes(1)
        act(() => {
          useCoworkTeamStore.getState().closeSharedSession()
        })
        await flush()
        expect(view()).toBeNull()
        expect(auxSetOpen).toHaveBeenLastCalledWith(true)
        expect(auxSetOpen).toHaveBeenCalledTimes(2)
      } finally {
        spy.mockRestore()
      }
    })

    // 复测没过的那一步：收过一次辅助面板以后，用户又把它打开、还是放不下，
    // 这时收起留言栏（谁后打开谁留下），头部「留言」按钮还在，点它重新打开留言栏，
    // 辅助面板又被收起一次。
    it("aux reopened by the user while still too narrow: closes the comments column, the header button reopens it", async () => {
      chrome.auxOpen = true
      // 收起辅助面板后这一行放得下（#2452 起收起后仍放不下会直接收起留言栏）。
      const spy = measureRow(() => (chrome.auxOpen ? 600 : 800))
      try {
        makeAvailable()
        api.teamEntries.mockResolvedValue(page([]))
        renderHost()
        await open()
        expect(auxSetOpen).toHaveBeenCalledTimes(1)
        expect(auxSetOpen).toHaveBeenLastCalledWith(false)
        // 下一次轮询重画，看到辅助面板确实收起了。
        await act(async () => {
          vi.advanceTimersByTime(SHARED_VIEW_POLL_MS)
        })
        await flush()
        expect(document.querySelector("[data-comments-sidebar]")).not.toBeNull()
        // 用户自己再打开辅助面板。
        chrome.auxOpen = true
        await act(async () => {
          vi.advanceTimersByTime(SHARED_VIEW_POLL_MS)
        })
        await flush()
        expect(document.querySelector("[data-comments-sidebar]")).toBeNull()
        // 辅助面板留着，没被再收一次。
        expect(chrome.auxOpen).toBe(true)
        const button = document.querySelector(
          "[data-shared-comments-button]"
        ) as HTMLButtonElement | null
        expect(button).not.toBeNull()
        expect(button?.getAttribute("aria-pressed")).toBe("false")
        const before = auxSetOpen.mock.calls.length
        act(() => {
          button?.click()
        })
        await flush()
        expect(document.querySelector("[data-comments-sidebar]")).not.toBeNull()
        expect(auxSetOpen.mock.calls.length).toBe(before + 1)
        expect(auxSetOpen).toHaveBeenLastCalledWith(false)
      } finally {
        spy.mockRestore()
      }
    })

    it("the close button collapses the comments column and the header button shows new comments", async () => {
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([]))
      const comment = (id: string, mine = false) => ({
        id,
        seq: null,
        parentId: null,
        author: "member-a",
        authorLabel: "Wang",
        former: false,
        body: `note ${id}`,
        createdAt: "2026-11-23T09:50:00Z",
        mine,
        canDelete: mine,
        anchor: null,
        forwardedAt: null,
      })
      api.teamComments.mockResolvedValue({
        isOwner: false,
        ids: ["c1"],
        comments: [comment("c1")],
      })
      renderHost()
      await open()
      await flush()
      fireEvent.click(screen.getByRole("button", { name: "Close comments" }))
      expect(document.querySelector("[data-comments-sidebar]")).toBeNull()
      const button = document.querySelector(
        "[data-shared-comments-button]"
      ) as HTMLElement
      expect(button.getAttribute("aria-label")).toBe("Comments")
      api.teamComments.mockResolvedValue({
        isOwner: false,
        ids: ["c1", "c2", "c3"],
        comments: [comment("c1"), comment("c2"), comment("c3", true)],
      })
      await act(async () => {
        vi.advanceTimersByTime(COMMENTS_POLL_MS)
      })
      await flush()
      expect(button.getAttribute("aria-label")).toBe("Comments (1 new)")
      fireEvent.click(button)
      expect(document.querySelector("[data-comments-sidebar]")).not.toBeNull()
      expect(button.getAttribute("aria-label")).toBe("Comments")
    })

    it("#2986：留言栏收起时拉到的新留言不标已读，再打开才标到显示的那条", async () => {
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([]))
      const comment = (id: string) => ({
        id,
        seq: null,
        parentId: null,
        author: "member-a",
        authorLabel: "Wang",
        former: false,
        body: `note ${id}`,
        createdAt: "2026-11-23T09:50:00Z",
        mine: false,
        canDelete: false,
        anchor: null,
        forwardedAt: null,
      })
      api.teamComments.mockResolvedValue({
        isOwner: false,
        ids: ["1"],
        comments: [comment("1")],
      })
      renderHost()
      await open()
      await flush()
      expect(api.teamCommentsSeen).toHaveBeenCalledTimes(1)
      expect(api.teamCommentsSeen).toHaveBeenLastCalledWith("member-a", "42", 1)
      fireEvent.click(screen.getByRole("button", { name: "Close comments" }))
      api.teamComments.mockResolvedValue({
        isOwner: false,
        ids: ["1", "2"],
        comments: [comment("1"), comment("2")],
      })
      await act(async () => {
        vi.advanceTimersByTime(COMMENTS_POLL_MS)
      })
      await flush()
      const button = document.querySelector(
        "[data-shared-comments-button]"
      ) as HTMLElement
      expect(button.getAttribute("aria-label")).toBe("Comments (1 new)")
      expect(api.teamCommentsSeen).toHaveBeenCalledTimes(1)
      fireEvent.click(button)
      await flush()
      await flush()
      expect(api.teamCommentsSeen).toHaveBeenCalledTimes(2)
      expect(api.teamCommentsSeen).toHaveBeenLastCalledWith("member-a", "42", 2)
    })

    // #2452：1024 宽开着文件栏时，挤占宽度的是文件栏、辅助面板本来就没开，
    // 这时直接收起留言栏，头部「留言」按钮能再打开；辅助面板不动。
    it("#2452：辅助面板没开、这一行还是放不下时收起留言栏，头部按钮能再打开", async () => {
      chrome.auxOpen = false
      const spy = measureRow(500)
      try {
        makeAvailable()
        api.teamEntries.mockResolvedValue(page([]))
        renderHost()
        await open()
        await flush()
        expect(document.querySelector("[data-comments-sidebar]")).toBeNull()
        expect(auxSetOpen).not.toHaveBeenCalled()
        const button = document.querySelector(
          "[data-shared-comments-button]"
        ) as HTMLButtonElement | null
        expect(button?.getAttribute("aria-pressed")).toBe("false")
        expect(screen.getByRole("button", { name: "Close" })).toBeTruthy()
        // 用户自己点开：不再被自动收起，留言栏整栏盖在对话右侧（浮层），
        // 对话列保住保底宽度（#2961）。
        act(() => {
          button?.click()
        })
        await flush()
        const aside = document.querySelector("[data-comments-sidebar]")
        expect(aside).not.toBeNull()
        expect(button?.getAttribute("aria-pressed")).toBe("true")
        expect(
          aside?.parentElement?.hasAttribute("data-comments-overlay")
        ).toBe(true)
        const conversation = aside?.previousElementSibling
        expect(conversation?.className).toContain("min-w-[300px]")
        expect(conversation?.className).not.toContain("min-w-0")
        expect(auxSetOpen).not.toHaveBeenCalled()
      } finally {
        spy.mockRestore()
      }
    })

    // #2452 返工：辅助面板（文件树）和文件栏都开着，收起辅助面板以后这一行还是
    // 放不下：等辅助面板滑完再量一次，还放不下就收起留言栏，辅助面板还给用户。
    it("#2452：收起辅助面板后还是放不下时，等它滑完收起留言栏", async () => {
      chrome.auxOpen = true
      const spy = measureRow(() => (chrome.auxOpen ? 420 : 560))
      try {
        makeAvailable()
        api.teamEntries.mockResolvedValue(page([]))
        renderHost()
        await open()
        expect(auxSetOpen).toHaveBeenCalledTimes(1)
        expect(auxSetOpen).toHaveBeenLastCalledWith(false)
        // 下一次轮询重画，看到辅助面板确实收起了；这一下还在滑，不做决定。
        await act(async () => {
          vi.advanceTimersByTime(SHARED_VIEW_POLL_MS)
        })
        await flush()
        // 滑完以后再量：仍然放不下，留言栏收起，辅助面板还回去。
        await act(async () => {
          vi.advanceTimersByTime(1_000)
        })
        await flush()
        expect(document.querySelector("[data-comments-sidebar]")).toBeNull()
        expect(chrome.auxOpen).toBe(true)
        expect(screen.getByRole("button", { name: "Close" })).toBeTruthy()
        // 头部按钮重新打开：辅助面板再让一次，留言栏保持展开、整栏看得到。
        const button = document.querySelector(
          "[data-shared-comments-button]"
        ) as HTMLButtonElement | null
        act(() => {
          button?.click()
        })
        await flush()
        expect(chrome.auxOpen).toBe(false)
        await act(async () => {
          vi.advanceTimersByTime(SHARED_VIEW_POLL_MS)
        })
        await flush()
        await act(async () => {
          vi.advanceTimersByTime(1_000)
        })
        await flush()
        const aside = document.querySelector("[data-comments-sidebar]")
        expect(aside).not.toBeNull()
        expect(
          aside?.parentElement?.hasAttribute("data-comments-overlay")
        ).toBe(true)
        expect(aside?.previousElementSibling?.className).toContain(
          "min-w-[300px]"
        )
      } finally {
        spy.mockRestore()
      }
    })

    it("#2452：收起辅助面板后放得下时留言栏照常展开", async () => {
      chrome.auxOpen = true
      const spy = measureRow(() => (chrome.auxOpen ? 500 : 900))
      try {
        makeAvailable()
        api.teamEntries.mockResolvedValue(page([]))
        renderHost()
        await open()
        await act(async () => {
          vi.advanceTimersByTime(SHARED_VIEW_POLL_MS)
        })
        await flush()
        await act(async () => {
          vi.advanceTimersByTime(1_000)
        })
        await flush()
        expect(document.querySelector("[data-comments-sidebar]")).not.toBeNull()
        expect(chrome.auxOpen).toBe(false)
      } finally {
        spy.mockRestore()
      }
    })

    it("#2452：辅助面板没开、放得下时留言栏照常展开", async () => {
      chrome.auxOpen = false
      const spy = measureRow(1200)
      try {
        makeAvailable()
        api.teamEntries.mockResolvedValue(page([]))
        renderHost()
        await open()
        await flush()
        expect(document.querySelector("[data-comments-sidebar]")).not.toBeNull()
      } finally {
        spy.mockRestore()
      }
    })

    it("wide enough: leaves the aux panel alone", async () => {
      chrome.auxOpen = true
      const spy = measureRow(1200)
      try {
        makeAvailable()
        api.teamEntries.mockResolvedValue(page([]))
        renderHost()
        await open()
        expect(auxSetOpen).not.toHaveBeenCalled()
      } finally {
        spy.mockRestore()
      }
    })
  })

  // #2452 复测：1024 宽开着文件栏时只读视图本身就窄，头部按钮带着文字被挤出
  // 视图、落在文件面板下面；留言栏也要一打开就确定收起，不靠辅助面板那套流程。
  describe("窄的只读视图（#2452）", () => {
    // 只读视图根节点量到的宽度；其余元素量成 0（不触发留言栏那一行的判断）。
    let viewWidth = 0
    let observers: Array<() => void> = []
    let rectSpy: ReturnType<typeof vi.spyOn> | null = null
    const RealResizeObserver = globalThis.ResizeObserver

    beforeEach(() => {
      viewWidth = 0
      observers = []
      rectSpy = vi
        .spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockImplementation(function (this: HTMLElement) {
          const w = this.hasAttribute("data-shared-session-view")
            ? viewWidth
            : 0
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
        })
      globalThis.ResizeObserver = class {
        private cb: () => void
        constructor(cb: () => void) {
          this.cb = cb
        }
        observe() {
          observers.push(this.cb)
        }
        unobserve() {}
        disconnect() {
          observers = observers.filter((cb) => cb !== this.cb)
        }
      } as unknown as typeof ResizeObserver
    })

    afterEach(() => {
      rectSpy?.mockRestore()
      globalThis.ResizeObserver = RealResizeObserver
    })

    function resizeTo(width: number) {
      viewWidth = width
      act(() => {
        for (const cb of [...observers]) cb()
      })
    }

    it("宽 300：复制链接、留言、接着做只留图标和无障碍名称，关闭按钮常在、不跟着收缩", async () => {
      viewWidth = 300
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([entry(0, "user", "a")]))
      renderHost()
      await open()
      await flush()
      const copy = screen.getByRole("button", { name: "Copy link" })
      const comments = screen.getByRole("button", { name: "Comments" })
      const cont = screen.getByRole("button", { name: "Let my agent continue" })
      for (const b of [copy, comments, cont]) {
        expect(b.textContent).toBe("")
        expect(b.getAttribute("title")).toBeTruthy()
      }
      const close = screen.getByRole("button", { name: "Close" })
      expect(close.className).toContain("shrink-0")
      // 关闭按钮不和其他按钮放在一个能被裁掉的组里。
      expect(close.parentElement?.className).not.toContain("overflow-hidden")
      expect(cont.parentElement?.className).toContain("overflow-hidden")
      // 更新时间藏起来。
      expect(view()?.textContent).not.toContain("Last updated")
    })

    it("宽 400 打开：留言栏一开始就不画，头部按钮能再打开", async () => {
      viewWidth = 400
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([]))
      renderHost()
      await open()
      expect(document.querySelector("[data-comments-sidebar]")).toBeNull()
      const button = document.querySelector(
        "[data-shared-comments-button]"
      ) as HTMLButtonElement
      expect(button.getAttribute("aria-pressed")).toBe("false")
      fireEvent.click(button)
      await flush()
      expect(document.querySelector("[data-comments-sidebar]")).not.toBeNull()
      // 用户自己点开过：再变窄也不收。
      resizeTo(380)
      await flush()
      expect(document.querySelector("[data-comments-sidebar]")).not.toBeNull()
    })

    // #2961：放不下时用户点开的留言栏盖在对话右侧（浮层），对话列保住阅读宽度，
    // 不再被挤成一字一行；放得下时照旧并排。
    it("#2961：宽 500 点开留言：留言栏是浮层，对话列不让出保底宽度", async () => {
      viewWidth = 500
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([entry(0, "user", "a")]))
      renderHost()
      await open()
      await flush()
      expect(document.querySelector("[data-comments-sidebar]")).toBeNull()
      fireEvent.click(
        document.querySelector("[data-shared-comments-button]") as HTMLElement
      )
      await flush()
      const aside = document.querySelector("[data-comments-sidebar]")
      expect(aside).not.toBeNull()
      const row = aside?.parentElement
      expect(row?.hasAttribute("data-comments-overlay")).toBe(true)
      expect(aside?.className).toContain("absolute")
      const conversation = aside?.previousElementSibling
      expect(conversation?.className).toContain("min-w-[300px]")
      expect(conversation?.className).not.toContain("min-w-0")
      // 浮层里的关闭按钮能收起。
      fireEvent.click(screen.getByRole("button", { name: "Close comments" }))
      expect(document.querySelector("[data-comments-sidebar]")).toBeNull()
    })

    // #3024：浮层盖住了对话列底部的留言输入框和「发送」：浮层自己带输入框，
    // 对话列底部那个不画，点「回复」后在浮层里写、能发出去。
    it("#3024：浮层带自己的留言输入框，回复能在浮层里发出", async () => {
      viewWidth = 500
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([entry(0, "user", "a")]))
      api.teamComments.mockResolvedValue({
        isOwner: false,
        ids: ["7"],
        comments: [
          {
            id: "7",
            seq: null,
            parentId: null,
            author: "member-a",
            authorLabel: "Wang",
            former: false,
            body: "note 7",
            createdAt: "2026-11-23T09:50:00Z",
            mine: false,
            canDelete: false,
            anchor: null,
            forwardedAt: null,
          },
        ],
      })
      renderHost()
      await open()
      await flush()
      fireEvent.click(
        document.querySelector("[data-shared-comments-button]") as HTMLElement
      )
      await flush()
      const overlay = document.querySelector("[data-comments-overlay]")
      expect(overlay).not.toBeNull()
      const aside = document.querySelector("[data-comments-sidebar]")
      const composers = document.querySelectorAll("[data-comment-composer]")
      expect(composers).toHaveLength(1)
      expect(aside?.contains(composers[0])).toBe(true)
      fireEvent.click(screen.getByRole("button", { name: "Reply" }))
      const input = composers[0].querySelector("textarea") as HTMLElement
      fireEvent.change(input, { target: { value: "looks fine" } })
      fireEvent.click(screen.getByRole("button", { name: "Send" }))
      await flush()
      expect(api.teamCommentAdd).toHaveBeenCalledTimes(1)
      expect(api.teamCommentAdd.mock.calls[0][2]).toBe("looks fine")
      expect(api.teamCommentAdd.mock.calls[0][3]).toMatchObject({
        replyTo: "7",
      })
    })

    // 浮层（#3024）和留言里 @ 人（抢先版收件箱第二步 4d）合在一起：选人菜单跟着
    // 输入框画在浮层里，占正常的位置（不是绝对定位），不会被那一行裁掉或盖住。
    it("浮层里打 @：选人菜单在浮层里、输入框上面，选了插进去", async () => {
      viewWidth = 500
      makeAvailable()
      act(() => {
        const store = useCoworkTeamStore.getState()
        store.setStatus({ ...store.status!, capabilities: ["inbox_items"] })
      })
      api.teamEntries.mockResolvedValue(page([entry(0, "user", "a")]))
      api.teamTargets.mockResolvedValue({
        users: [{ name: "dana", label: "Dana" }],
        groups: [],
      })
      renderHost()
      await open()
      await flush()
      fireEvent.click(
        document.querySelector("[data-shared-comments-button]") as HTMLElement
      )
      await flush()
      const aside = document.querySelector<HTMLElement>(
        "[data-comments-overlay] [data-comments-sidebar]"
      )!
      const box = aside.querySelector("textarea")!
      fireEvent.change(box, {
        target: { value: "see @d", selectionStart: 6, selectionEnd: 6 },
      })
      await flush()
      const picker = aside.querySelector<HTMLElement>(
        "[data-comment-mention-picker]"
      )!
      expect(picker).not.toBeNull()
      expect(picker.className).not.toMatch(/(^|\s)(absolute|fixed)(\s|$)/)
      expect(
        picker.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
      fireEvent.click(picker.querySelector('[data-comment-mention="dana"]')!)
      expect(box.value).toBe("see @dana ")
      expect(document.querySelector("[data-comment-mention-picker]")).toBeNull()
    })

    it("#3024：并排时留言输入框仍在对话列底部，留言栏里不另画一个", async () => {
      viewWidth = 1200
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([]))
      renderHost()
      await open()
      await flush()
      const aside = document.querySelector("[data-comments-sidebar]")
      expect(aside).not.toBeNull()
      expect(document.querySelector("[data-comments-overlay]")).toBeNull()
      const composers = document.querySelectorAll("[data-comment-composer]")
      expect(composers).toHaveLength(1)
      expect(aside?.contains(composers[0])).toBe(false)
    })

    it("#2961：点开以后窗口变宽到放得下：浮层变回并排", async () => {
      viewWidth = 400
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([]))
      renderHost()
      await open()
      await flush()
      fireEvent.click(
        document.querySelector("[data-shared-comments-button]") as HTMLElement
      )
      await flush()
      expect(document.querySelector("[data-comments-overlay]")).not.toBeNull()
      resizeTo(1200)
      await flush()
      const aside = document.querySelector("[data-comments-sidebar]")
      expect(aside).not.toBeNull()
      expect(document.querySelector("[data-comments-overlay]")).toBeNull()
      expect(aside?.className).not.toContain("absolute")
    })

    it("宽度从 900 降到 400：留言栏收起；900 时按钮带文字", async () => {
      viewWidth = 900
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([]))
      renderHost()
      await open()
      await flush()
      expect(document.querySelector("[data-comments-sidebar]")).not.toBeNull()
      expect(
        screen.getByRole("button", { name: "Let my agent continue" })
          .textContent
      ).toBe("Let my agent continue")
      resizeTo(400)
      await flush()
      expect(document.querySelector("[data-comments-sidebar]")).toBeNull()
      expect(
        screen.getByRole("button", { name: "Let my agent continue" })
          .textContent
      ).toBe("")
      expect(auxSetOpen).not.toHaveBeenCalled()
    })

    it("宽 400 有新留言：留言按钮只留图标，条数在无障碍名称和悬停说明里，按钮高亮", async () => {
      viewWidth = 400
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([]))
      api.teamComments.mockResolvedValue({
        isOwner: false,
        ids: ["c1"],
        comments: [
          {
            id: "c1",
            seq: null,
            parentId: null,
            author: "member-a",
            authorLabel: "Wang",
            former: false,
            body: "note c1",
            createdAt: "2026-11-23T09:50:00Z",
            mine: false,
            canDelete: false,
            anchor: null,
            forwardedAt: null,
          },
        ],
      })
      renderHost()
      await open()
      await flush()
      const button = document.querySelector(
        "[data-shared-comments-button]"
      ) as HTMLButtonElement
      expect(button.getAttribute("aria-label")).toBe("Comments (1 new)")
      expect(button.getAttribute("title")).toBe("Comments (1 new)")
      expect(button.textContent).toBe("")
      expect(button.className).toContain("text-primary")
    })

    // 返工（审查意见）：辅助面板开着、视图窄时，留言栏那一行先叫辅助面板收起
    // 让位（#1820）。辅助面板刚收、还在滑，视图宽度还没跟着变宽，这时不能按旧
    // 宽度收起留言栏、把辅助面板又弹回来。
    it("辅助面板开着时先让辅助面板：它刚收起、视图还没变宽时不收留言栏", async () => {
      chrome.auxOpen = true
      viewWidth = 600
      rectSpy?.mockImplementation(function (this: HTMLElement) {
        let w = 0
        if (this.hasAttribute("data-shared-session-view")) w = viewWidth
        else if (this.querySelector(":scope > [data-comments-sidebar]"))
          w = chrome.auxOpen ? 500 : 900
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
      })
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([]))
      renderHost()
      await open()
      expect(auxSetOpen).toHaveBeenCalledTimes(1)
      expect(auxSetOpen).toHaveBeenLastCalledWith(false)
      // 下一次轮询重画，看到辅助面板收起了；视图宽度还是旧的 600。
      await act(async () => {
        vi.advanceTimersByTime(SHARED_VIEW_POLL_MS)
      })
      await flush()
      expect(document.querySelector("[data-comments-sidebar]")).not.toBeNull()
      expect(chrome.auxOpen).toBe(false)
      // 滑完以后视图变宽，留言栏照常展开，辅助面板没被弹回来。
      resizeTo(900)
      await act(async () => {
        vi.advanceTimersByTime(1_000)
      })
      await flush()
      expect(document.querySelector("[data-comments-sidebar]")).not.toBeNull()
      expect(chrome.auxOpen).toBe(false)
      expect(auxSetOpen).toHaveBeenCalledTimes(1)
    })
  })

  // 第 7 行：「让我的智能体接着做」只开我自己的草稿、预填输入框，不发送。
  describe("let my agent continue", () => {
    const openDraft = vi.fn()
    const openChat = vi.fn()
    let realOpenDraft: ReturnType<
      typeof useTabStore.getState
    >["openNewConversationTab"]
    let realOpenChat: ReturnType<typeof useTabStore.getState>["openChatModeTab"]

    beforeEach(() => {
      resetContinuePromptsForTests()
      openDraft.mockReset()
      openDraft.mockReturnValue({
        tabId: "draft-1",
        agentType: "codex",
        folderId: 7,
      })
      openChat.mockReset()
      openChat.mockReturnValue({
        tabId: "chat-1",
        agentType: "claude_code",
        folderId: 99,
      })
      realOpenDraft = useTabStore.getState().openNewConversationTab
      realOpenChat = useTabStore.getState().openChatModeTab
      useTabStore.setState({
        openNewConversationTab: openDraft,
        openChatModeTab: openChat,
      })
      useAppWorkspaceStore.setState({
        activeFolderId: 7,
        allFolders: [
          { id: 7, path: "/work/my-project", name: "my-project" } as never,
        ] as FolderDetail[],
      })
    })

    afterEach(() => {
      useTabStore.setState({
        openNewConversationTab: realOpenDraft,
        openChatModeTab: realOpenChat,
      })
      useAppWorkspaceStore.setState({ activeFolderId: null, allFolders: [] })
      resetContinuePromptsForTests()
    })

    it("opens my own draft in my current project with my current agent and prefills, without sending", async () => {
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([entry(0, "user", "hi")]))
      renderHost()
      await open()
      fireEvent.click(
        screen.getByRole("button", { name: "Let my agent continue" })
      )
      expect(openDraft).toHaveBeenCalledTimes(1)
      // 要一个空白草稿：分组里的草稿排队区存着消息或有没发的字时不复用。
      expect(openDraft).toHaveBeenCalledWith(7, "/work/my-project", {
        inheritFromActive: true,
        freshDraft: true,
      })
      expect(openChat).not.toHaveBeenCalled()
      // 话交给新草稿的输入框（按打开时说好的项目和智能体取）。
      expect(
        consumeContinuePrompt("draft-1", { agentType: "codex", folderId: 7 })
      ).toBe(
        "First use cowork-context shared-read to read Wang's session member-a/42, " +
          "work out how far they got and what's left, then continue here with me:"
      )
      // 排队区是空的：什么都没有发出去，也没有排着等发。
      expect(readStoredQueue(draftMessageQueueStorageKey("draft-1"))).toEqual(
        []
      )
    })

    it("uses the fixed Chinese sentence with the owner's name, login and session id", async () => {
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([], { ownerLabel: "小王" }))
      render(
        <NextIntlClientProvider locale="zh-CN" messages={zhMessages}>
          <SharedSessionHost>
            <div />
          </SharedSessionHost>
        </NextIntlClientProvider>
      )
      await open({
        ...TARGET,
        ownerLabel: "小王",
        via: { kind: "leader", groupName: "后端" },
      })
      fireEvent.click(
        screen.getByRole("button", { name: "让我的智能体接着做" })
      )
      expect(
        consumeContinuePrompt("draft-1", { agentType: "codex", folderId: 7 })
      ).toBe(
        "请先用 cowork-context team-read 读小王的会话 member-a/42，弄清 TA 做到哪了、还剩什么，然后在我这里接着做："
      )
    })

    // #1721：预填的命令按我怎么看到这个会话来选。
    const prompt = () =>
      consumeContinuePrompt("draft-1", { agentType: "codex", folderId: 7 }) ??
      ""
    const clickContinue = () =>
      fireEvent.click(
        screen.getByRole("button", { name: "Let my agent continue" })
      )

    it("uses shared-read when the session is shared with me directly", async () => {
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([]))
      renderHost()
      await open({ ...TARGET, sharedVia: [{ type: "user" }] })
      await flush()
      clickContinue()
      const text = prompt()
      expect(text).toContain("cowork-context shared-read ")
      expect(text).toContain("member-a/42")
      expect(text).not.toContain("team-read")
    })

    it("uses shared-read when the session is shared with my group", async () => {
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([]))
      renderHost()
      await open({
        ...TARGET,
        sharedVia: [{ type: "group", id: "3", name: "Infra" }],
      })
      await flush()
      clickContinue()
      const text = prompt()
      expect(text).toContain("cowork-context shared-read ")
      expect(text).toContain("member-a/42")
      expect(text).not.toContain("team-read")
    })

    it("uses team-read when I only see it as the owner's group leader", async () => {
      makeAvailable(null, [{ id: "1", name: "Backend" }])
      api.teamEntries.mockResolvedValue(page([]))
      api.teamShared.mockResolvedValue([])
      renderHost()
      await open({ ...TARGET, via: { kind: "leader", groupName: "Backend" } })
      await flush()
      await flush()
      clickContinue()
      const text = prompt()
      expect(text).toContain("cowork-context team-read ")
      expect(text).toContain("member-a/42")
      expect(text).not.toContain("shared-read")
    })

    it.each([
      ["directly", [{ type: "user" as const }], "Shared by Wang"],
      [
        "with my group",
        [{ type: "group" as const, id: "3", name: "Infra" }],
        "Shared with Infra",
      ],
    ])(
      "prefers shared-read when opened as leader but also shared %s",
      async (_label, via, reason) => {
        makeAvailable(null, [{ id: "1", name: "Backend" }])
        api.teamEntries.mockResolvedValue(page([]))
        api.teamShared.mockResolvedValue([
          {
            owner: "member-a",
            ownerLabel: "Wang",
            id: "42",
            title: "Fix login",
            state: "running",
            updatedAt: "2026-11-23T09:57:00Z",
            note: "",
            sharedAt: "2026-11-23T09:00:00Z",
            isNew: false,
            summary: null,
            via,
          },
        ])
        renderHost()
        await open({
          ...TARGET,
          via: { kind: "leader", groupName: "Backend" },
        })
        await flush()
        await flush()
        // 等只读条写出分享原因（异步查到的）再点。
        expect(
          document.querySelector("[data-shared-session-bar]")?.textContent
        ).toContain(reason)
        clickContinue()
        const text = prompt()
        expect(text).toContain("cowork-context shared-read ")
        expect(text).toContain("member-a/42")
        expect(text).not.toContain("team-read")
      }
    )

    // #1823：复用到的预填草稿正好就是当前标签时，当前标签没变，只读视图
    // 也要收起，不然草稿被盖在下面，看起来点了没反应。
    it("closes the read-only view even when the reused draft is already the active tab", async () => {
      useTabStore.setState({ activeTabId: "draft-1" })
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([]))
      renderHost()
      await open()
      expect(
        document.querySelector("[data-shared-session-view]")
      ).not.toBeNull()
      clickContinue()
      expect(useTabStore.getState().activeTabId).toBe("draft-1")
      expect(useCoworkTeamStore.getState().viewing).toBeNull()
      expect(document.querySelector("[data-shared-session-view]")).toBeNull()
      expect(prompt()).toMatch(/member-a\/42/)
    })

    it("falls back to a folderless chat draft when no project is open", async () => {
      useAppWorkspaceStore.setState({ activeFolderId: null, allFolders: [] })
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([]))
      renderHost()
      await open()
      fireEvent.click(
        screen.getByRole("button", { name: "Let my agent continue" })
      )
      expect(openDraft).not.toHaveBeenCalled()
      expect(openChat).toHaveBeenCalledTimes(1)
      expect(openChat).toHaveBeenCalledWith({ freshDraft: true })
      expect(
        consumeContinuePrompt("chat-1", {
          agentType: "claude_code",
          folderId: 99,
        })
      ).toMatch(/member-a\/42/)
    })

    it("is hidden once the share is withdrawn", async () => {
      makeAvailable()
      api.teamEntries.mockRejectedValue(
        new CoworkTeamError("not_found", "gone")
      )
      renderHost()
      await open()
      await flush()
      expect(
        screen.queryByRole("button", { name: "Let my agent continue" })
      ).toBeNull()
    })
  })

  describe("手机布局（#2171）", () => {
    it("顶部「复制链接」「接着做」只留图标、保留无障碍名称，关闭按钮常在", async () => {
      chrome.mobile = true
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([entry(0, "user", "a")]))
      renderHost()
      await open()

      const copy = screen.getByRole("button", { name: "Copy link" })
      const cont = screen.getByRole("button", { name: "Let my agent continue" })
      const close = screen.getByRole("button", { name: "Close" })
      for (const b of [copy, cont, close]) expect(b).toBeTruthy()
      // 文字标签不画：按钮里没有看得见的字。
      expect(copy.textContent).toBe("")
      expect(cont.textContent).toBe("")
      expect(close.textContent).toBe("")
      // 顶部一行竖屏让开左右安全区。
      const row = document.querySelector("[data-shared-session-bar] > div")
      expect(row?.className).toContain(
        "portrait:pl-[env(safe-area-inset-left)]"
      )
    })

    it("宽屏上按钮照旧带文字", async () => {
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([entry(0, "user", "a")]))
      renderHost()
      await open()
      expect(
        screen.getByRole("button", { name: "Copy link" }).textContent
      ).toBe("Copy link")
      expect(
        screen.getByRole("button", { name: "Let my agent continue" })
          .textContent
      ).toBe("Let my agent continue")
      const row = document.querySelector("[data-shared-session-bar] > div")
      expect(row?.className).not.toContain("safe-area-inset")
    })

    it("#2452：手机上不显示右侧留言栏，关闭按钮照常在，这一行溢出也不撑宽视图", async () => {
      chrome.mobile = true
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([entry(0, "user", "a")]))
      renderHost()
      await open()
      await flush()
      expect(view()).not.toBeNull()
      expect(document.querySelector("[data-comments-sidebar]")).toBeNull()
      expect(screen.getByRole("button", { name: "Close" })).toBeTruthy()
      const row = document.querySelector(
        "[data-shared-session-view] > header + div"
      )
      expect(row?.className).toContain("min-w-0")
      expect(row?.className).toContain("overflow-hidden")
    })

    it("手机上不显示底部留言输入框，宽屏上还在", async () => {
      chrome.mobile = true
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([entry(0, "user", "a")]))
      const { unmount } = renderHost()
      await open()
      expect(view()).not.toBeNull()
      expect(
        screen.queryByPlaceholderText(
          "Leave a comment for Wang — it won't be sent to their agent"
        )
      ).toBeNull()
      unmount()
      act(() => {
        useCoworkTeamStore.getState().closeSharedSession()
      })

      chrome.mobile = false
      renderHost()
      await open()
      expect(
        screen.queryByPlaceholderText(
          "Leave a comment for Wang — it won't be sent to their agent"
        )
      ).not.toBeNull()
    })

    it("#2986：手机上打开同事的会话不标留言已读；换回宽屏、留言栏露出来才标", async () => {
      chrome.mobile = true
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([entry(0, "user", "a")]))
      api.teamComments.mockResolvedValue({
        isOwner: false,
        ids: ["5"],
        comments: [
          {
            id: "5",
            seq: null,
            parentId: null,
            author: "member-a",
            authorLabel: "Wang",
            former: false,
            body: "reply to you",
            createdAt: "2026-11-23T09:50:00Z",
            mine: false,
            canDelete: false,
            anchor: null,
            forwardedAt: null,
          },
        ],
      })
      const { rerender } = renderHost()
      await open()
      await flush()
      expect(api.teamComments).toHaveBeenCalled()
      expect(api.teamCommentsSeen).not.toHaveBeenCalled()

      chrome.mobile = false
      rerender(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <SharedSessionHost>
            <div data-testid="conversation-below">own conversation</div>
          </SharedSessionHost>
        </NextIntlClientProvider>
      )
      await flush()
      await flush()
      expect(document.querySelector("[data-comments-sidebar]")).not.toBeNull()
      expect(api.teamCommentsSeen).toHaveBeenCalledTimes(1)
      expect(api.teamCommentsSeen).toHaveBeenCalledWith("member-a", "42", 5)
    })

    it("手机上点关闭：收起视图并重新打开侧栏抽屉", async () => {
      chrome.mobile = true
      chrome.sidebarOpen = false
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([]))
      renderHost()
      await open()
      fireEvent.click(screen.getByRole("button", { name: "Close" }))
      expect(view()).toBeNull()
      expect(sidebarSetOpen).toHaveBeenCalledWith(true)
    })

    it("宽屏上点关闭不碰侧栏", async () => {
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([]))
      renderHost()
      await open()
      fireEvent.click(screen.getByRole("button", { name: "Close" }))
      expect(view()).toBeNull()
      expect(sidebarSetOpen).not.toHaveBeenCalled()
    })

    it("手机上点自己的会话、或「接着做」收起视图时不打开抽屉", async () => {
      chrome.mobile = true
      chrome.sidebarOpen = false
      makeAvailable()
      api.teamEntries.mockResolvedValue(page([]))
      render(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <button data-conversation-id="7">mine</button>
          <SharedSessionHost>
            <div />
          </SharedSessionHost>
        </NextIntlClientProvider>
      )
      await open()
      fireEvent.pointerDown(screen.getByText("mine"))
      expect(view()).toBeNull()

      await open()
      fireEvent.click(
        screen.getByRole("button", { name: "Let my agent continue" })
      )
      expect(view()).toBeNull()
      expect(sidebarSetOpen).not.toHaveBeenCalled()
    })
  })
})
