import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { CoworkTeamStatus, CoworkTeamSummary } from "@/lib/cowork/team"
import type { DbConversationSummary, FolderDetail } from "@/lib/types"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import { useAwaitingUserStore } from "@/stores/awaiting-user-store"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"
import { useWorkingScopeStore } from "@/stores/working-scope-store"
import {
  CONVERSATION_DND_MIME,
  useConversationDragStore,
} from "@/lib/conversation-dnd"
import {
  TEAM_SCOPE_STORAGE_KEY,
  TeamScopeSwitch,
  loadTeamScope,
  resolveTeamScope,
  useTeamScope,
} from "./team-scope-switch"

const transportCall = vi.hoisted(() => vi.fn())
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: transportCall }),
  getActiveRemoteConnectionId: () => null,
}))
const mobileState = vi.hoisted(() => ({ isMobile: false }))
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mobileState.isMobile,
}))

function status(leaderOf: CoworkTeamStatus["leaderOf"] = []): CoworkTeamStatus {
  return {
    applicable: true,
    enabled: true,
    me: { name: "member-a", label: "甲" },
    leaderOf,
    portalUrl: "https://portal.example.com",
    admin: false,
  }
}

function summary(sharedNew: number): CoworkTeamSummary {
  return {
    sharedNew,
    commentUnread: { total: 0, sessions: [] },
    groupNotices: [],
  }
}

function makeAvailable(
  leaderOf: CoworkTeamStatus["leaderOf"] = [],
  sharedNew = 0
) {
  act(() => {
    useCoworkTeamStore.getState().setStatus(status(leaderOf))
    useCoworkTeamStore.getState().setSummary(summary(sharedNew))
  })
}

/** 和侧栏一样：useTeamScope 接 TeamScopeSwitch，再把实际的一档写出来。 */
function Harness() {
  const { scope, setScope } = useTeamScope()
  return (
    <>
      <TeamScopeSwitch scope={scope} onChange={setScope} />
      <output data-testid="scope">{scope}</output>
    </>
  )
}

function renderHarness() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <Harness />
    </NextIntlClientProvider>
  )
}

function scopeOrder(): (string | null)[] {
  return Array.from(document.querySelectorAll("[data-team-scope]")).map((el) =>
    el.getAttribute("data-team-scope")
  )
}

function workingCount(): HTMLElement | null {
  return (
    scopeButton("working")?.querySelector<HTMLElement>(
      "[data-team-scope-count]"
    ) ?? null
  )
}

function scopeButton(scope: string): HTMLElement | null {
  return document.querySelector(`[data-team-scope="${scope}"]`)
}

function running(id: number): DbConversationSummary {
  return {
    id,
    folder_id: 1,
    title: `conv-${id}`,
    agent_type: "claude_code",
    status: "in_progress",
    kind: "regular",
    external_id: null,
    parent_id: null,
    created_at: "2026-12-23T10:00:00Z",
    updated_at: "2026-12-23T10:00:00Z",
    pinned_at: null,
  } as unknown as DbConversationSummary
}

function seedRunning(...ids: number[]) {
  act(() => {
    useAppWorkspaceStore.setState({
      folders: [{ id: 1, name: "repo" } as unknown as FolderDetail],
      conversations: ids.map(running),
    })
  })
}

const NO_AWAITING = {
  bySession: new Map(),
  byTaskConversation: new Set<number>(),
  byConversation: new Map(),
  attachedSessions: new Set<string>(),
}

beforeEach(() => {
  useCoworkTeamStore.getState().reset()
  resetAppWorkspaceStore()
  useAwaitingUserStore.setState(NO_AWAITING)
  window.localStorage.clear()
  transportCall.mockReset()
})

afterEach(() => {
  useCoworkTeamStore.getState().reset()
})

describe("TeamScopeSwitch", () => {
  it("团队功能不可用时只有「我的 / 工作中」，也不发请求", () => {
    window.localStorage.setItem(TEAM_SCOPE_STORAGE_KEY, "shared")
    renderHarness()
    expect(scopeOrder()).toEqual(["mine", "working"])
    // 记着「分享给我」也按「我的」显示。
    expect(screen.getByTestId("scope").textContent).toBe("mine")
    fireEvent.click(scopeButton("working")!)
    expect(screen.getByTestId("scope").textContent).toBe("working")
    expect(transportCall).not.toHaveBeenCalled()
  })

  it("「工作中」排在「我的」和「分享给我」中间", () => {
    makeAvailable([{ id: "g1", name: "后端组" }])
    renderHarness()
    expect(scopeOrder()).toEqual(["mine", "working", "shared", "team"])
    expect(
      scopeButton("working")?.querySelector("[data-team-scope-label]")
        ?.textContent
    ).toBe("Working")
  })

  it("「工作中」显示会话数，没有时不显示", () => {
    makeAvailable([])
    renderHarness()
    expect(workingCount()).toBeNull()
    seedRunning(1, 2)
    expect(workingCount()?.querySelector("[aria-hidden]")?.textContent).toBe(
      "2"
    )
    expect(workingCount()?.getAttribute("data-awaiting")).toBeNull()
    expect(workingCount()?.querySelector(".sr-only")?.textContent).toBe(
      "2 sessions in progress"
    )
  })

  it("有会话在等回复时「工作中」的数字变黄，读屏读得出来", () => {
    makeAvailable([])
    seedRunning(1, 2)
    renderHarness()
    act(() => {
      useAwaitingUserStore.setState({
        ...NO_AWAITING,
        byConversation: new Map([[2, "question" as const]]),
      })
    })
    expect(workingCount()?.getAttribute("data-awaiting")).toBe("true")
    expect(workingCount()?.className).toContain("bg-[var(--st-run-dot)]")
    expect(workingCount()?.querySelector(".sr-only")?.textContent).toBe(
      "2 sessions in progress, 1 waiting for you"
    )
  })

  // 刷新以后：启用时间和手动放进来的会话从本机读回来。没有这一步，启用时间
  // 会变成「现在」，手动放的全不见了。
  it("刷新后读回启用时间和手动放进「工作中」的会话", () => {
    const enabledAt = Date.parse("2026-12-01T00:00:00Z")
    window.localStorage.setItem(
      "cowork:working-scope:v1:local",
      JSON.stringify({ enabledAt, manual: { "5": enabledAt + 1 } })
    )
    // 新开的页面：内存里什么都没有。
    useWorkingScopeStore.setState({
      scope: null,
      enabledAt: Date.now(),
      manual: {},
    })
    act(() => {
      useAppWorkspaceStore.setState({
        folders: [{ id: 1, name: "repo" } as unknown as FolderDetail],
        // 5：闲着的、手动放的；6：闲着的、没放。
        conversations: [
          { ...running(5), status: "pending" },
          { ...running(6), status: "pending" },
        ],
      })
    })
    renderHarness()
    expect(useWorkingScopeStore.getState()).toMatchObject({
      scope: "cowork:working-scope:v1:local",
      enabledAt,
      manual: { "5": enabledAt + 1 },
    })
    expect(workingCount()?.textContent).toContain("1")
  })

  it("选「工作中」记在本机，重新挂载后还在", () => {
    makeAvailable([])
    const { unmount } = renderHarness()
    fireEvent.click(scopeButton("working")!)
    expect(window.localStorage.getItem(TEAM_SCOPE_STORAGE_KEY)).toBe("working")
    expect(loadTeamScope()).toBe("working")
    unmount()
    renderHarness()
    expect(screen.getByTestId("scope").textContent).toBe("working")
    expect(scopeButton("working")?.getAttribute("aria-pressed")).toBe("true")
  })

  it("四档放不下时文字截断：每档带悬停提示，选中的一档不被压缩", () => {
    makeAvailable([{ id: "g1", name: "后端组" }])
    renderHarness()
    expect(scopeButton("shared")?.getAttribute("title")).toBe("Shared")
    expect(scopeButton("mine")?.className).toContain("shrink-0")
    expect(scopeButton("shared")?.className).not.toContain("shrink-0")
    expect(scopeButton("shared")?.className).toContain("min-w-0")
  })

  it("可用、不是组长：有「我的 / 分享给我」，没有「团队」", () => {
    makeAvailable([])
    renderHarness()
    expect(
      screen.getByRole("group", { name: "Conversation scope" })
    ).toBeTruthy()
    expect(scopeButton("mine")?.textContent).toBe("Mine")
    // 英文档位写短，三档同时出现时窄侧栏里不被截断。
    expect(scopeButton("shared")?.textContent).toBe("Shared")
    expect(scopeButton("team")).toBeNull()
    expect(scopeButton("mine")?.getAttribute("aria-pressed")).toBe("true")
  })

  it("当组长时有「团队」", () => {
    makeAvailable([{ id: "g1", name: "后端组" }])
    renderHarness()
    expect(scopeButton("team")?.textContent).toBe("Team")
  })

  it("「分享给我」的数字等于 summary.sharedNew，0 时不显示", () => {
    makeAvailable([], 3)
    renderHarness()
    const count = scopeButton("shared")?.querySelector(
      "[data-team-scope-count]"
    )
    expect(count?.querySelector("[aria-hidden]")?.textContent).toBe("3")
    act(() => useCoworkTeamStore.getState().setSummary(summary(0)))
    expect(
      scopeButton("shared")?.querySelector("[data-team-scope-count]")
    ).toBeNull()
  })

  it("新分享超过 99 条时显示实际数量", () => {
    makeAvailable([], 120)
    renderHarness()
    const count = scopeButton("shared")?.querySelector(
      "[data-team-scope-count]"
    )
    expect(count?.querySelector("[aria-hidden]")?.textContent).toBe("120")
  })

  it("选中的一档记在本机，重新挂载后还在", () => {
    makeAvailable([])
    const { unmount } = renderHarness()
    fireEvent.click(scopeButton("shared")!)
    expect(screen.getByTestId("scope").textContent).toBe("shared")
    expect(window.localStorage.getItem(TEAM_SCOPE_STORAGE_KEY)).toBe("shared")
    unmount()
    renderHarness()
    expect(screen.getByTestId("scope").textContent).toBe("shared")
    expect(scopeButton("shared")?.getAttribute("aria-pressed")).toBe("true")
  })

  it("手机布局下每档的点击区域加高到 32 像素（#2171），宽屏不变", () => {
    makeAvailable([{ id: "g1", name: "后端组" }])
    mobileState.isMobile = true
    try {
      const { unmount } = renderHarness()
      const group = document.querySelector("[data-team-scope-switch]")!
      // 外框 36 像素减去上下各 2 像素内边距，每档 32 像素高。
      expect(group.className).toContain("h-9")
      expect(group.className).toContain("p-0.5")
      expect(group.className).not.toContain("h-7")
      expect(
        Array.from(document.querySelectorAll("[data-team-scope]")).map((el) =>
          el.getAttribute("data-team-scope")
        )
      ).toEqual(["mine", "working", "shared", "team"])
      unmount()
    } finally {
      mobileState.isMobile = false
    }
    renderHarness()
    expect(
      document.querySelector("[data-team-scope-switch]")!.className
    ).toContain("h-7")
  })

  it("记着「团队」但不是组长时按「我的」显示", () => {
    window.localStorage.setItem(TEAM_SCOPE_STORAGE_KEY, "team")
    makeAvailable([])
    renderHarness()
    expect(screen.getByTestId("scope").textContent).toBe("mine")
  })
})

describe("resolveTeamScope", () => {
  it("不可用一律「我的」，不是组长的「团队」回「我的」", () => {
    expect(resolveTeamScope("shared", false, true)).toBe("mine")
    expect(resolveTeamScope("team", true, false)).toBe("mine")
    expect(resolveTeamScope("team", true, true)).toBe("team")
    expect(resolveTeamScope("shared", true, false)).toBe("shared")
  })

  it("「工作中」不靠团队功能：不可用、不是组长都照样是它", () => {
    expect(resolveTeamScope("working", false, false)).toBe("working")
    expect(resolveTeamScope("working", true, false)).toBe("working")
  })
})

describe("TeamScopeSwitch — dropping a session on the Working tab", () => {
  beforeEach(() => {
    localStorage.clear()
    useConversationDragStore.setState({ active: false })
    useWorkingScopeStore.setState({
      scope: "cowork:working-scope:v1:local",
      enabledAt: Date.now(),
      manual: {},
    })
  })

  const tab = (scope: string) =>
    document.querySelector<HTMLElement>(`[data-team-scope="${scope}"]`)!
  function transferOf(entries: Record<string, string>) {
    return {
      dropEffect: "none",
      getData: (format: string) => entries[format] ?? "",
      types: Object.keys(entries),
    }
  }
  const session = (id: number) =>
    transferOf({ [CONVERSATION_DND_MIME]: String(id) })
  const manual = () => Object.keys(useWorkingScopeStore.getState().manual)

  it("shows the tab can take the row while a session is being dragged", () => {
    renderHarness()
    expect(tab("working").hasAttribute("data-drop-ready")).toBe(false)
    act(() => useConversationDragStore.setState({ active: true }))
    expect(tab("working").hasAttribute("data-drop-ready")).toBe(true)
    expect(tab("mine").hasAttribute("data-drop-ready")).toBe(false)
    act(() => useConversationDragStore.setState({ active: false }))
    expect(tab("working").hasAttribute("data-drop-ready")).toBe(false)
  })

  it("lights up under the row, takes it on drop, and stays on the current tab", () => {
    renderHarness()
    expect(screen.getByTestId("scope").textContent).toBe("mine")
    const dataTransfer = session(7)

    // `false`: the handler called preventDefault, which is what allows a drop.
    expect(fireEvent.dragEnter(tab("working"), { dataTransfer })).toBe(false)
    expect(fireEvent.dragOver(tab("working"), { dataTransfer })).toBe(false)
    expect(dataTransfer.dropEffect).toBe("copy")
    expect(tab("working").getAttribute("data-drop-over")).toBe("true")

    expect(fireEvent.drop(tab("working"), { dataTransfer })).toBe(false)
    expect(manual()).toEqual(["7"])
    expect(tab("working").hasAttribute("data-drop-over")).toBe(false)
    // No jump: the user keeps looking at the list the row came from.
    expect(screen.getByTestId("scope").textContent).toBe("mine")
    expect(tab("mine").getAttribute("aria-pressed")).toBe("true")
  })

  // One look at a time: the dashed "can take it" outline gives way to the
  // solid "drop here" one, so the two cannot fight over the same edge.
  it("swaps the ready look for the over look, and back", () => {
    renderHarness()
    act(() => useConversationDragStore.setState({ active: true }))
    const dataTransfer = session(7)
    fireEvent.dragEnter(tab("working"), { dataTransfer })
    expect(tab("working").getAttribute("data-drop-over")).toBe("true")
    expect(tab("working").hasAttribute("data-drop-ready")).toBe(false)
    fireEvent.dragLeave(tab("working"), { dataTransfer })
    expect(tab("working").hasAttribute("data-drop-over")).toBe(false)
    expect(tab("working").hasAttribute("data-drop-ready")).toBe(true)
  })

  it("stops lighting up when the row is dragged off it", () => {
    renderHarness()
    const dataTransfer = session(7)
    fireEvent.dragEnter(tab("working"), { dataTransfer })
    expect(tab("working").getAttribute("data-drop-over")).toBe("true")
    fireEvent.dragLeave(tab("working"), { dataTransfer })
    expect(tab("working").hasAttribute("data-drop-over")).toBe(false)
    expect(manual()).toEqual([])
  })

  // Moving from the button onto its own label or count reports a leave too.
  it("stays lit while the row moves over the tab's own label and count", () => {
    seedRunning(1)
    renderHarness()
    const dataTransfer = session(7)
    // jsdom's drag events drop `relatedTarget` from the init: set it after.
    const leaveTo = (relatedTarget: Element) => {
      const event = createEvent.dragLeave(tab("working"), { dataTransfer })
      Object.defineProperty(event, "relatedTarget", { value: relatedTarget })
      fireEvent(tab("working"), event)
    }
    fireEvent.dragEnter(tab("working"), { dataTransfer })
    for (const inner of [
      tab("working").querySelector("[data-team-scope-label]")!,
      tab("working").querySelector("[data-team-scope-count]")!,
    ]) {
      leaveTo(inner)
      expect(tab("working").getAttribute("data-drop-over")).toBe("true")
    }
    leaveTo(tab("mine"))
    expect(tab("working").hasAttribute("data-drop-over")).toBe(false)
  })

  it("takes no row with a broken id", () => {
    renderHarness()
    for (const bad of ["", "abc", "-3", "1.5", "0", "007"]) {
      const dataTransfer = transferOf({ [CONVERSATION_DND_MIME]: bad })
      fireEvent.dragOver(tab("working"), { dataTransfer })
      fireEvent.drop(tab("working"), { dataTransfer })
      expect(tab("working").hasAttribute("data-drop-over")).toBe(false)
    }
    expect(manual()).toEqual([])
  })

  it("takes nothing but a session row: files and file-tree entries pass by", () => {
    renderHarness()
    for (const dataTransfer of [
      transferOf({ Files: "" }),
      transferOf({
        "application/x-codeg-tree-entry": "{}",
        "text/plain": "/tmp/a",
      }),
      transferOf({ "text/plain": "7" }),
    ]) {
      // `true`: not prevented, so the browser refuses the drop there.
      expect(fireEvent.dragOver(tab("working"), { dataTransfer })).toBe(true)
      expect(tab("working").hasAttribute("data-drop-over")).toBe(false)
      fireEvent.drop(tab("working"), { dataTransfer })
    }
    expect(manual()).toEqual([])
  })

  it("leaves the other tabs alone", () => {
    renderHarness()
    const dataTransfer = session(7)
    expect(fireEvent.dragOver(tab("mine"), { dataTransfer })).toBe(true)
    fireEvent.drop(tab("mine"), { dataTransfer })
    expect(tab("mine").hasAttribute("data-drop-over")).toBe(false)
    expect(manual()).toEqual([])
  })
})

describe("TeamScopeSwitch — how many wait on the user", () => {
  beforeEach(() => {
    resetAppWorkspaceStore()
    useAwaitingUserStore.setState({
      bySession: new Map(),
      byTaskConversation: new Set(),
      byConversation: new Map(),
    })
  })

  // The bell's yellow number used to say this; the tab's count carries it.
  it("carries the number of sessions waiting on the user", () => {
    const row = (id: number) =>
      ({
        id,
        folder_id: 1,
        title: `conv-${id}`,
        agent_type: "claude_code",
        status: "in_progress",
        kind: "regular",
        external_id: null,
        created_at: "2026-01-01",
        updated_at: "2026-01-02",
        pinned_at: null,
      }) as DbConversationSummary
    useAppWorkspaceStore.setState({
      conversations: [row(1), row(2), row(3)],
      folders: [{ id: 1 }] as FolderDetail[],
    })
    renderHarness()
    const count = () =>
      document.querySelector(
        '[data-team-scope="working"] [data-team-scope-count]'
      )!
    expect(count().textContent).toContain("3")
    expect(count().hasAttribute("data-awaiting-count")).toBe(false)
    act(() =>
      useAwaitingUserStore.setState({
        byConversation: new Map([
          [1, "permission" as const],
          [2, "question" as const],
        ]),
      })
    )
    expect(count().getAttribute("data-awaiting-count")).toBe("2")
  })
})
