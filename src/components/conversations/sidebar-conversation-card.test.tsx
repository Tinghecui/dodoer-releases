import { type ReactElement } from "react"
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi, beforeEach } from "vitest"

import { SidebarConversationCard } from "./sidebar-conversation-card"
import { formatRelative } from "./sidebar-conversation-grouping"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import { useTabStore, type TabItem } from "@/stores/tab-store"
import {
  isConversationUnreadNow,
  useConversationSeenStore,
} from "@/stores/conversation-seen-store"
import {
  publishAwaitingUser,
  publishTaskAwaiting,
  useAwaitingUserStore,
} from "@/stores/awaiting-user-store"
import {
  publishCanceledTasks,
  useCanceledTaskStore,
} from "@/stores/canceled-task-store"
import {
  publishBackgroundPending,
  replaceServerBackgroundPending,
  useBackgroundPendingStore,
} from "@/stores/background-pending-store"
import {
  resetConversationTagsStore,
  useConversationTagsStore,
} from "@/stores/conversation-tags-store"
import {
  ATTACH_SESSION_TO_SESSION_EVENT,
  type AttachSessionToSessionDetail,
} from "@/lib/session-attachment-events"
import type {
  DbConversationSummary,
  MessageTurn,
  QuestionSpec,
  WorkTask,
} from "@/lib/types"
import enMessages from "@/i18n/messages/en.json"
import {
  resetAssistantsStore,
  useAssistantsStore,
} from "@/stores/assistants-store"
import * as api from "@/lib/api"
import {
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"
import { useWorkingScopeStore } from "@/stores/working-scope-store"
import {
  CONVERSATION_DND_MIME,
  useConversationDragStore,
} from "@/lib/conversation-dnd"
import * as transport from "@/lib/transport"
import { resetConversationGoalSnapshotStore } from "@/stores/conversation-goal-snapshot-store"
import {
  useSessionUsageStore,
  type SessionUse,
} from "@/lib/cowork/session-usage"

// The goal lookup of never-opened rows goes through the API; every other test
// here leaves it answering "no goal".
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  getConversationGoalMarkers: vi.fn(async () => []),
}))

// AgentIcon renders exactly once per card body execution, so counting its
// renders counts how many cards actually re-rendered (a card that bails out via
// memo never re-runs its body, hence never re-renders AgentIcon). Cheap leaf →
// easy, unambiguous render probe.
const probe = vi.hoisted(() => ({ agentIconRenders: 0 }))
vi.mock("@/components/agent-icon", () => ({
  AgentIcon: () => {
    probe.agentIconRenders++
    return null
  },
}))

const MINUTE = 60_000
const NOW = 1_700_000_000_000

// Stable callback identities shared across renders — the production list hands
// memoized callbacks down, so the test must too.
const onSelect = vi.fn()
const onDoubleClick = vi.fn()
const onRename = vi.fn(async () => {})
const onDelete = vi.fn(async () => {})
const onStatusChange = vi.fn(async () => {})
const onTogglePin = vi.fn()

function conv(id: number): DbConversationSummary {
  // 5 minutes ago → label "5m"; one extra minute later it ages to "6m".
  const createdAt = new Date(NOW - 5 * MINUTE).toISOString()
  return {
    id,
    folder_id: 1,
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
  }
}

function CardList({
  conversations,
  now,
  select = onSelect,
}: {
  conversations: DbConversationSummary[]
  now: number
  select?: (id: number, agentType: string, folderId: number) => void
}) {
  return (
    <>
      {conversations.map((c) => (
        <SidebarConversationCard
          key={c.id}
          conversation={c}
          isSelected={false}
          isOpenInTab={false}
          timeLabel={formatRelative(c.created_at, now)}
          onSelect={select}
          onDoubleClick={onDoubleClick}
          onRename={onRename}
          onDelete={onDelete}
          onStatusChange={onStatusChange}
        />
      ))}
    </>
  )
}

function renderWithIntl(ui: ReactElement) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {ui}
    </NextIntlClientProvider>
  )
}

const BASE = [conv(1), conv(2), conv(3), conv(4), conv(5)]

describe("SidebarConversationCard memo (sidebar perf Phase 1 gate)", () => {
  beforeEach(() => {
    probe.agentIconRenders = 0
  })

  it("re-renders only the card whose summary object changed", () => {
    const { rerender } = renderWithIntl(
      <CardList conversations={BASE} now={NOW} />
    )

    // Control: an identical re-render must bail out for every card.
    probe.agentIconRenders = 0
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <CardList conversations={BASE} now={NOW} />
      </NextIntlClientProvider>
    )
    expect(probe.agentIconRenders).toBe(0)

    // Replace exactly one summary (new object ref) — mirrors a single
    // `conversation_status_changed` patch in updateConversationLocal.
    const next = BASE.slice()
    next[2] = { ...BASE[2], status: "completed" }

    probe.agentIconRenders = 0
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <CardList conversations={next} now={NOW} />
      </NextIntlClientProvider>
    )
    expect(probe.agentIconRenders).toBe(1)
  })

  it("re-renders all cards (only) once per minute as the shared now advances", () => {
    const { rerender } = renderWithIntl(
      <CardList conversations={BASE} now={NOW} />
    )

    // Advancing the shared `now` past a unit boundary ages every label
    // "5m" → "6m", so every card re-renders — but just this once. This is the
    // bounded cost that justifies threading a single `now` instead of letting
    // each row read Date.now() on every unrelated render.
    probe.agentIconRenders = 0
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <CardList conversations={BASE} now={NOW + MINUTE} />
      </NextIntlClientProvider>
    )
    expect(probe.agentIconRenders).toBe(BASE.length)
  })

  it("re-renders every card when callback identity is unstable (defeats memo)", () => {
    const { rerender } = renderWithIntl(
      <CardList conversations={BASE} now={NOW} select={() => {}} />
    )

    // A fresh onSelect each render is exactly the R1b regression: stable
    // conversations + stable now, yet every card re-renders.
    probe.agentIconRenders = 0
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <CardList conversations={BASE} now={NOW} select={() => {}} />
      </NextIntlClientProvider>
    )
    expect(probe.agentIconRenders).toBe(BASE.length)
  })
})

describe("SidebarConversationCard pin action", () => {
  beforeEach(() => {
    onTogglePin.mockClear()
  })

  function renderCard(c: DbConversationSummary) {
    return renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel=""
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
        onTogglePin={onTogglePin}
      />
    )
  }

  it("offers Pin for an unpinned conversation and requests pinning", () => {
    const { getByText } = renderCard(conv(1)) // pinned_at: null
    fireEvent.contextMenu(getByText("conv-1"))
    fireEvent.click(getByText("Pin"))
    expect(onTogglePin).toHaveBeenCalledWith(1, true)
  })

  it("offers Unpin for a pinned conversation and requests unpinning", () => {
    const pinned: DbConversationSummary = {
      ...conv(2),
      pinned_at: new Date(NOW).toISOString(),
    }
    const { getByText } = renderCard(pinned)
    fireEvent.contextMenu(getByText("conv-2"))
    fireEvent.click(getByText("Unpin"))
    expect(onTogglePin).toHaveBeenCalledWith(2, false)
  })
})

describe("SidebarConversationCard share item (#1235)", () => {
  beforeEach(() => {
    useCoworkTeamStore.getState().reset()
  })
  afterEach(() => {
    useCoworkTeamStore.getState().reset()
  })

  function renderCard(c: DbConversationSummary) {
    return renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel=""
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
      />
    )
  }

  it("#1390：自己的会话有未读留言时，时间旁边画留言图标和条数", () => {
    useCoworkTeamStore.getState().setStatus({
      applicable: true,
      enabled: true,
      me: { name: "member-c", label: "C" },
      leaderOf: [],
      portalUrl: null,
      admin: false,
    })
    useCoworkTeamStore.getState().setSummary({
      sharedNew: 0,
      commentUnread: {
        total: 2,
        sessions: [
          {
            owner: "member-c",
            ownerLabel: "C",
            id: "7",
            title: "t",
            mine: true,
            count: 2,
          },
        ],
      },
      groupNotices: [],
    })
    renderWithIntl(
      <>
        <SidebarConversationCard
          conversation={conv(7)}
          isSelected={false}
          timeLabel="5m"
          onSelect={onSelect}
          onDoubleClick={onDoubleClick}
          onRename={onRename}
          onDelete={onDelete}
          onStatusChange={onStatusChange}
        />
        <SidebarConversationCard
          conversation={conv(8)}
          isSelected={false}
          timeLabel="5m"
          onSelect={onSelect}
          onDoubleClick={onDoubleClick}
          onRename={onRename}
          onDelete={onDelete}
          onStatusChange={onStatusChange}
        />
      </>
    )
    const marks = document.querySelectorAll<HTMLElement>(
      "[data-session-comment-unread]"
    )
    expect(marks).toHaveLength(1)
    expect(marks[0].title).toBe("2 new comments")
    expect(
      marks[0].closest("[data-conv-key]")?.getAttribute("data-conv-key")
    ).toBe("claude_code:7")
  })

  it("offers no Share item while the team feature is unavailable", () => {
    const { getByText, queryByText } = renderCard(conv(1))
    fireEvent.contextMenu(getByText("conv-1"))
    expect(getByText("Rename")).toBeInTheDocument()
    expect(queryByText("Share…")).toBeNull()
  })

  it("offers no Share item on mobile even while available", () => {
    useCoworkTeamStore.getState().setStatus({
      applicable: true,
      enabled: true,
      me: { name: "member-c", label: "C" },
      leaderOf: [],
      portalUrl: null,
      admin: false,
    })
    const real = window.matchMedia
    window.matchMedia = ((query: string) => ({
      matches: query.includes("max-width"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia
    try {
      const { getByText, queryByText } = renderCard(conv(7))
      fireEvent.contextMenu(getByText("conv-7"))
      expect(getByText("Rename")).toBeInTheDocument()
      expect(queryByText("Share…")).toBeNull()
    } finally {
      window.matchMedia = real
    }
  })

  it("offers Share… while available and opens the share dialog", async () => {
    useCoworkTeamStore.getState().setStatus({
      applicable: true,
      enabled: true,
      me: { name: "member-c", label: "C" },
      leaderOf: [],
      portalUrl: null,
      admin: false,
    })
    const call = vi.spyOn(transport, "getTransport").mockReturnValue({
      call: vi.fn(async (_cmd: string, args?: Record<string, unknown>) =>
        args?.op === "targets" ? { users: [], groups: [] } : { id: "7" }
      ),
    } as unknown as ReturnType<typeof transport.getTransport>)
    const { getByText } = renderCard(conv(7))
    fireEvent.contextMenu(getByText("conv-7"))
    fireEvent.click(getByText("Share…"))
    expect(await screen.findByText("Share conversation")).toBeInTheDocument()
    call.mockRestore()
  })
})

describe("SidebarConversationCard move to folder", () => {
  const onMoveToFolder = vi.fn()
  const onManageConversations = vi.fn()
  beforeEach(() => {
    onMoveToFolder.mockClear()
    onManageConversations.mockClear()
    resetAppWorkspaceStore()
    const base = {
      git_branch: null,
      default_agent_type: null,
      last_opened_at: "2026-11-12T00:00:00Z",
      color: "inherit",
      parent_id: null,
      alias: null,
      group_id: null,
    } as const
    useAppWorkspaceStore.setState({
      folders: [
        {
          ...base,
          id: 1,
          name: "repo",
          path: "/w/repo",
          sort_order: 1,
          kind: "regular",
        },
        {
          ...base,
          id: 2,
          name: "other",
          path: "/w/other",
          sort_order: 2,
          kind: "regular",
        },
      ],
    })
  })

  function renderCard(c: DbConversationSummary) {
    return renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel=""
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
        onMoveToFolder={onMoveToFolder}
        onManageConversations={onManageConversations}
      />
    )
  }

  function openMoveSubmenu() {
    fireEvent.keyDown(screen.getByText("Move to"), { key: "ArrowRight" })
  }

  it("lists the other open folders and hands the pick over", async () => {
    const c = conv(1)
    const { getByText } = renderCard(c)
    fireEvent.contextMenu(getByText("conv-1"))
    openMoveSubmenu()
    const other = await screen.findByText("other")
    // The conversation's own folder is no destination.
    expect(screen.queryByText("repo")).toBeNull()
    fireEvent.click(other)
    expect(onMoveToFolder).toHaveBeenCalledWith(c, 2)
  })

  it("says so when there is no other folder", async () => {
    useAppWorkspaceStore.setState({
      folders: useAppWorkspaceStore.getState().folders.slice(0, 1),
    })
    const { getByText } = renderCard(conv(1))
    fireEvent.contextMenu(getByText("conv-1"))
    openMoveSubmenu()
    expect(await screen.findByText("No other open folder")).toBeDefined()
  })

  it("offers the move on a chat conversation", () => {
    const { getByText } = renderCard({ ...conv(2), kind: "chat" })
    fireEvent.contextMenu(getByText("conv-2"))
    expect(screen.getByText("Move to")).toBeDefined()
  })

  // Cowork fork: its branch and pull request are the worktree's.
  it("keeps a conversation that lives in a worktree where it is", () => {
    const folders = useAppWorkspaceStore.getState().folders
    const worktree = {
      ...folders[0],
      id: 3,
      name: "repo-feature",
      path: "/w/repo-feature",
      parent_id: 1,
    }
    useAppWorkspaceStore.setState({
      folders: [...folders, worktree],
      allFolders: [...folders, worktree],
    })
    const { getByText } = renderCard({ ...conv(5), folder_id: 3 })
    fireEvent.contextMenu(getByText("conv-5"))
    const row = screen.getByText("Move to").closest('[role="menuitem"]')
    expect(row?.hasAttribute("data-disabled")).toBe(true)
    expect(screen.getByText("Stays with its worktree")).toBeDefined()
    // No submenu to open: nothing lists a destination.
    expect(row?.getAttribute("aria-haspopup")).toBeNull()
  })

  it("does not offer it on a sub-session — it moves with its root", () => {
    const child: DbConversationSummary = {
      ...conv(3),
      kind: "delegate",
      parent_id: 1,
    }
    const { getByText } = renderCard(child)
    fireEvent.contextMenu(getByText("conv-3"))
    expect(screen.queryByText("Move to")).toBeNull()
  })

  it("opens Manage conversations for a folder conversation", () => {
    const c = conv(4)
    const { getByText } = renderCard(c)
    fireEvent.contextMenu(getByText("conv-4"))
    fireEvent.click(getByText("Manage conversations…"))
    expect(onManageConversations).toHaveBeenCalledWith(c)
  })

  it("leaves Manage conversations off a sub-session", () => {
    const child: DbConversationSummary = {
      ...conv(6),
      kind: "delegate",
      parent_id: 1,
    }
    const { getByText } = renderCard(child)
    fireEvent.contextMenu(getByText("conv-6"))
    expect(screen.queryByText("Manage conversations…")).toBeNull()
  })

  it("leaves Manage conversations off a chat — no folder scope names it", () => {
    const { getByText } = renderCard({ ...conv(5), kind: "chat" })
    fireEvent.contextMenu(getByText("conv-5"))
    expect(screen.queryByText("Manage conversations…")).toBeNull()
  })
})

describe("SidebarConversationCard command-line badge", () => {
  function renderCard(c: DbConversationSummary) {
    return renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel=""
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
      />
    )
  }

  it("marks a conversation codeg-cli started, and only that one", () => {
    const fromCli = renderCard({ ...conv(1), source: "cli" })
    expect(fromCli.getByTitle("Started from the command line")).toBeTruthy()
    fromCli.unmount()
    const fromWindow = renderCard(conv(2))
    expect(fromWindow.queryByTitle("Started from the command line")).toBeNull()
    fromWindow.unmount()
    // A source this build does not know is shown as nothing.
    const unknown = renderCard({ ...conv(3), source: "future" })
    expect(unknown.queryByTitle("Started from the command line")).toBeNull()
  })
})

describe("SidebarConversationCard running badge", () => {
  it("turns a span around its icon, never the icon itself", () => {
    // An SVG element's turn animates on the main thread and lays the page out
    // every frame, for as long as the conversation runs.
    const { getByTitle } = renderWithIntl(
      <SidebarConversationCard
        conversation={{ ...conv(1), status: "in_progress" }}
        isSelected={false}
        timeLabel=""
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
      />
    )
    const badge = getByTitle("Running")
    const turning = badge.querySelector(".animate-spin")
    expect(turning?.tagName).toBe("SPAN")
    expect(turning?.querySelector("svg")).not.toBeNull()
    expect(badge.querySelector("svg.animate-spin")).toBeNull()
  })
})

// The hover-reveal icon buttons live in the row's right slot as siblings of the
// clickable row button (never nested). They carry only an aria-label (icon, no
// text), so getByLabelText addresses them unambiguously — distinct from the
// context-menu items, which are matched by getByText. CSS hides them until
// hover, but fireEvent dispatches directly on the node regardless of
// pointer-events, so the wiring is testable without a real pointer.
describe("SidebarConversationCard hover quick actions", () => {
  beforeEach(() => {
    onTogglePin.mockClear()
    onStatusChange.mockClear()
  })

  function renderCard(
    c: DbConversationSummary,
    { withPin = true }: { withPin?: boolean } = {}
  ) {
    return renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel="5m"
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
        onTogglePin={withPin ? onTogglePin : undefined}
      />
    )
  }

  it("pins an unpinned conversation via the hover pin button", () => {
    const { getByLabelText } = renderCard(conv(1)) // pinned_at: null
    fireEvent.click(getByLabelText("Pin"))
    expect(onTogglePin).toHaveBeenCalledWith(1, true)
  })

  it("unpins a pinned conversation via the hover pin button", () => {
    const pinned: DbConversationSummary = {
      ...conv(2),
      pinned_at: new Date(NOW).toISOString(),
    }
    const { getByLabelText } = renderCard(pinned)
    fireEvent.click(getByLabelText("Unpin"))
    expect(onTogglePin).toHaveBeenCalledWith(2, false)
  })

  it("marks an unfinished conversation completed via the hover done button", () => {
    const { getByLabelText } = renderCard(conv(3)) // status: pending
    fireEvent.click(getByLabelText("Mark as completed"))
    expect(onStatusChange).toHaveBeenCalledWith(3, "completed")
  })

  it("reopens a completed conversation via the hover done button", () => {
    const done: DbConversationSummary = { ...conv(4), status: "completed" }
    const { getByLabelText } = renderCard(done)
    fireEvent.click(getByLabelText("Reopen"))
    // Cowork fork: back to "to review" — `in_progress` says the agent runs
    // (AI QA #164).
    expect(onStatusChange).toHaveBeenCalledWith(4, "pending_review")
  })

  it("omits the pin button when onTogglePin is absent but keeps the done button", () => {
    const { queryByLabelText } = renderCard(conv(5), { withPin: false })
    expect(queryByLabelText("Pin")).toBeNull()
    expect(queryByLabelText("Mark as completed")).not.toBeNull()
  })

  it("hides both hover quick actions for a delegation sub-session (parent_id set)", () => {
    // A sub-session has a parent — pinning it to the root Pinned section or
    // hand-toggling its status doesn't fit, so neither hover button renders even
    // though onTogglePin is supplied.
    const child: DbConversationSummary = { ...conv(6), parent_id: 1 }
    const { queryByLabelText } = renderCard(child)
    expect(queryByLabelText("Pin")).toBeNull()
    expect(queryByLabelText("Unpin")).toBeNull()
    expect(queryByLabelText("Mark as completed")).toBeNull()
    expect(queryByLabelText("Reopen")).toBeNull()
  })
})

// "Add to session" mirrors the file tree's action: it drops an `@`-style mention
// of the right-clicked conversation into the ACTIVE conversation tab's composer,
// addressed by a window event the composer listens for. The target tab is read
// from the tab store when the menu opens (not subscribed), so each test seeds the
// store before firing the context menu.
// Cowork fork (AI QA #164): "In progress" is what the sidebar shows while the
// agent runs (spinner, "N in progress"); set by hand it stayed on for good.
describe("SidebarConversationCard status menu", () => {
  beforeEach(() => {
    onStatusChange.mockClear()
  })

  function openStatusMenu(c: DbConversationSummary) {
    renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel=""
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
      />
    )
    fireEvent.contextMenu(screen.getByText(c.title!))
    fireEvent.keyDown(screen.getByText("Status"), { key: "ArrowRight" })
  }

  it("offers only the statuses a user may set, never In Progress", async () => {
    openStatusMenu({ ...conv(5), status: "completed" })
    expect(await screen.findByText("Review")).toBeDefined()
    expect(screen.getByText("Cancelled")).toBeDefined()
    expect(screen.queryByText("In Progress")).toBeNull()
    // The current status is not offered either.
    expect(screen.queryByText("Completed")).toBeNull()
    fireEvent.click(screen.getByText("Review"))
    expect(onStatusChange).toHaveBeenCalledWith(5, "pending_review")
  })

  it("lets a row already marked In Progress by hand be set to any of the three", async () => {
    openStatusMenu({ ...conv(6), status: "in_progress" })
    expect(await screen.findByText("Review")).toBeDefined()
    expect(screen.getByText("Completed")).toBeDefined()
    expect(screen.getByText("Cancelled")).toBeDefined()
    expect(screen.queryByText("In Progress")).toBeNull()
    fireEvent.click(screen.getByText("Completed"))
    expect(onStatusChange).toHaveBeenCalledWith(6, "completed")
  })
})

describe("SidebarConversationCard add to session", () => {
  function tab(id: string, conversationId: number | null): TabItem {
    return {
      id,
      kind: "conversation",
      folderId: 1,
      conversationId,
      agentType: "claude_code",
      title: "tab",
      isPinned: false,
    }
  }

  function seedTabs(tabs: TabItem[], activeTabId: string | null) {
    useTabStore.setState({ tabs, activeTabId })
  }

  let events: AttachSessionToSessionDetail[]
  let listener: (event: Event) => void

  beforeEach(() => {
    events = []
    listener = (event: Event) => {
      events.push((event as CustomEvent<AttachSessionToSessionDetail>).detail)
    }
    window.addEventListener(ATTACH_SESSION_TO_SESSION_EVENT, listener)
    seedTabs([], null)
  })

  afterEach(() => {
    window.removeEventListener(ATTACH_SESSION_TO_SESSION_EVENT, listener)
    seedTabs([], null)
  })

  function renderCard(c: DbConversationSummary) {
    return renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel="5m"
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
      />
    )
  }

  it("emits the mention for the active conversation tab", () => {
    seedTabs([tab("tab-1", 7), tab("tab-2", 9)], "tab-2")
    const target = conv(3)
    const { getByText } = renderCard(target)
    fireEvent.contextMenu(getByText("conv-3"))
    fireEvent.click(getByText("Add to session"))
    expect(events).toHaveLength(1)
    expect(events[0].tabId).toBe("tab-2")
    // The whole summary rides along so the composer can build the badge through
    // the same adapter the `@` panel uses.
    expect(events[0].conversation).toBe(target)
  })

  it("disables the item when no conversation tab is open", () => {
    seedTabs([], null)
    const { getByText } = renderCard(conv(4))
    fireEvent.contextMenu(getByText("conv-4"))
    const item = getByText("Add to session")
    expect(item.getAttribute("aria-disabled")).toBe("true")
    fireEvent.click(item)
    expect(events).toHaveLength(0)
  })

  it("allows mentioning the conversation the active tab already holds", () => {
    // Self-mention is permitted, matching the composer's own `@` panel — it
    // lists every session including the one being typed in.
    seedTabs([tab("tab-1", 5)], "tab-1")
    const { getByText } = renderCard(conv(5))
    fireEvent.contextMenu(getByText("conv-5"))
    const item = getByText("Add to session")
    expect(item.getAttribute("aria-disabled")).not.toBe("true")
    fireEvent.click(item)
    expect(events).toHaveLength(1)
    expect(events[0].tabId).toBe("tab-1")
  })

  // The open-time snapshot only drives the disabled state. `mod+tab` / `mod+w`
  // live on a document keydown handler that Radix lets modifier combos through
  // to, so the active tab CAN move under an open menu — the click must therefore
  // re-read the store rather than post to a stale (possibly closed) tab.
  it("re-resolves the target at click time when the active tab moved", () => {
    seedTabs([tab("tab-1", 7), tab("tab-2", 9)], "tab-1")
    const { getByText } = renderCard(conv(3))
    fireEvent.contextMenu(getByText("conv-3"))
    // Menu is open, snapshot says tab-1 — now the active tab moves under it.
    seedTabs([tab("tab-1", 7), tab("tab-2", 9)], "tab-2")
    fireEvent.click(getByText("Add to session"))
    expect(events).toHaveLength(1)
    expect(events[0].tabId).toBe("tab-2")
  })

  it("emits nothing when the target tab was closed under the open menu", () => {
    seedTabs([tab("tab-1", 7)], "tab-1")
    const { getByText } = renderCard(conv(3))
    fireEvent.contextMenu(getByText("conv-3"))
    seedTabs([], null)
    fireEvent.click(getByText("Add to session"))
    expect(events).toHaveLength(0)
  })

  it("stays enabled for an unsaved draft tab (no bound conversation yet)", () => {
    seedTabs([tab("tab-draft", null)], "tab-draft")
    const { getByText } = renderCard(conv(6))
    fireEvent.contextMenu(getByText("conv-6"))
    fireEvent.click(getByText("Add to session"))
    expect(events).toHaveLength(1)
    expect(events[0].tabId).toBe("tab-draft")
  })
})

describe("SidebarConversationCard sub-session chevron", () => {
  const onToggleExpand = vi.fn()
  beforeEach(() => {
    onToggleExpand.mockClear()
    onSelect.mockClear()
  })

  function renderCard(
    c: DbConversationSummary,
    props: { hasChildren?: boolean; expanded?: boolean; depth?: number } = {}
  ) {
    return renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel="5m"
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
        onToggleExpand={onToggleExpand}
        hasChildren={props.hasChildren}
        expanded={props.expanded}
        depth={props.depth}
      />
    )
  }

  it("renders no chevron when the conversation has no children", () => {
    const { queryByLabelText } = renderCard(conv(1), { hasChildren: false })
    expect(queryByLabelText("Expand sub-conversations")).toBeNull()
    expect(queryByLabelText("Collapse sub-conversations")).toBeNull()
  })

  it("renders an Expand chevron for a collapsed parent and toggles without selecting", () => {
    const { getByLabelText } = renderCard(conv(1), {
      hasChildren: true,
      expanded: false,
    })
    fireEvent.click(getByLabelText("Expand sub-conversations"))
    expect(onToggleExpand).toHaveBeenCalledWith(1)
    // The chevron is a sibling button with stopPropagation — a toggle must not
    // also select the row.
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("renders a Collapse chevron when the subtree is expanded", () => {
    const { getByLabelText, queryByLabelText } = renderCard(conv(2), {
      hasChildren: true,
      expanded: true,
    })
    expect(getByLabelText("Collapse sub-conversations")).not.toBeNull()
    expect(queryByLabelText("Expand sub-conversations")).toBeNull()
  })

  it("overlays the chevron on the rail axis (the agent-icon position)", () => {
    const { getByLabelText } = renderCard(conv(2), {
      hasChildren: true,
      expanded: false,
    })
    // The chevron now sits at the agent-icon's rail-axis x (revealed on hover),
    // not in the right-hand time/action slot.
    const chevron = getByLabelText("Expand sub-conversations")
    expect(chevron.style.left).toContain("--conv-rail-axis")
  })

  it("indents deeper rows by CONV_RAIL_DEPTH_STEP per level so the child icon aligns under the parent title", () => {
    const { container } = renderCard(conv(3), { hasChildren: false, depth: 2 })
    const outer = container.querySelector("[data-conv-key]") as HTMLElement
    // 0.875rem root axis + depth · 1.25rem (gap 0.875 + half glyph 0.375) lands
    // the child icon glyph's left edge under the parent title text start.
    expect(outer.style.getPropertyValue("--conv-rail-axis")).toBe(
      "calc(0.875rem + 2 * 1.25rem)"
    )
  })

  it("draws one ancestor guide rail per nesting level so the child rail aligns under its parent", () => {
    const { container } = renderCard(conv(4), { depth: 3 })
    expect(container.querySelectorAll("[data-subsession-rail]")).toHaveLength(3)
  })

  it("draws no ancestor guide rails for a root row", () => {
    const { container } = renderCard(conv(5), { depth: 0 })
    expect(container.querySelectorAll("[data-subsession-rail]")).toHaveLength(0)
  })
})

// The row truncates to one line and never says where the session lives, so
// resting the pointer on it floats a read-only bubble out to the right with the
// folder, its absolute path, and the branch. Radix portals the content to the
// body, hence the `screen` queries.
describe("SidebarConversationCard hover details bubble", () => {
  const FOLDER_PATH = "/Users/dev/projects/codeg"

  function renderCard(c: DbConversationSummary) {
    return renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel="5m"
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
      />
    )
  }

  function rowOf(container: HTMLElement): HTMLElement {
    return container.querySelector("[data-conv-key]") as HTMLElement
  }

  beforeEach(() => {
    vi.useFakeTimers()
    resetAppWorkspaceStore()
    useAppWorkspaceStore.setState({
      allFolders: [
        {
          id: 1,
          name: "codeg",
          path: FOLDER_PATH,
          git_branch: null,
          default_agent_type: null,
          last_opened_at: new Date(NOW).toISOString(),
          sort_order: 0,
          color: "inherit",
          parent_id: null,
          kind: "regular",
          alias: null,
          group_id: null,
        },
      ],
    })
  })

  afterEach(() => {
    // Unmount before resetting: the reset is a zustand write, and a bubble still
    // mounted when it lands would re-render outside `act()`.
    cleanup()
    resetAppWorkspaceStore()
    vi.useRealTimers()
  })

  it("opens on pointer enter, but only after the open delay", () => {
    const { container } = renderCard(conv(1))
    fireEvent.pointerEnter(rowOf(container), { pointerType: "mouse" })

    // Sweeping the pointer down the list must stay quiet, so nothing yet.
    expect(screen.queryByText(FOLDER_PATH)).toBeNull()

    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.getByText(FOLDER_PATH)).toBeDefined()
    expect(screen.getByText("codeg")).toBeDefined()
  })

  // Companion to the `select-none` pin in the content's own test: with the
  // bubble unpointable, a press always lands outside it and the dismissable
  // layer tears it down before Radix can latch onto a stray document selection
  // and refuse to ever close. jsdom models neither selections nor hit-testing,
  // so this pins the CSS contract; the behaviour was verified in a real browser.
  it("renders the bubble inert to the pointer", () => {
    const { container } = renderCard(conv(1))
    fireEvent.pointerEnter(rowOf(container), { pointerType: "mouse" })
    act(() => {
      vi.advanceTimersByTime(600)
    })

    const content = document.querySelector('[data-slot="hover-card-content"]')
    expect(content?.className).toContain("pointer-events-none")
  })

  it("closes again once the pointer leaves", () => {
    const { container } = renderCard(conv(1))
    const row = rowOf(container)
    fireEvent.pointerEnter(row, { pointerType: "mouse" })
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.getByText(FOLDER_PATH)).toBeDefined()

    fireEvent.pointerLeave(row, { pointerType: "mouse" })
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.queryByText(FOLDER_PATH)).toBeNull()
  })

  // Radix's trigger opens on ANY focus, and its touch filter covers only
  // pointer enter/leave. Tapping a row focuses the button inside it, so without
  // the `isKeyboardFocus` guard a tap would strand a bubble on screen with no
  // pointer that could ever leave and dismiss it.
  it("does not open on a non-keyboard focus", () => {
    const { container } = renderCard(conv(1))
    const focusIn = new FocusEvent("focusin", {
      bubbles: true,
      cancelable: true,
    })
    rowOf(container).dispatchEvent(focusIn)

    // The card's guard default-prevents, which is what makes Radix's composed
    // handler bail — asserting it here keeps the "stays closed" check below from
    // passing vacuously (i.e. because the event never reached React at all).
    expect(focusIn.defaultPrevented).toBe(true)
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.queryByText(FOLDER_PATH)).toBeNull()
  })

  it("drops the bubble when the context menu takes the row over", () => {
    const { container } = renderCard(conv(1))
    const row = rowOf(container)
    fireEvent.pointerEnter(row, { pointerType: "mouse" })
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.getByText(FOLDER_PATH)).toBeDefined()

    fireEvent.contextMenu(row)
    expect(screen.queryByText(FOLDER_PATH)).toBeNull()
  })

  it("leaves a removed source worktree to the bubble, with no mark on the row", () => {
    const origin = "/Users/dev/projects/codeg-feature-x"
    const { container } = renderCard({ ...conv(1), origin_cwd: origin })

    expect(screen.queryByText("Original working directory")).toBeNull()
    expect(screen.queryByTitle("Original working directory")).toBeNull()

    fireEvent.pointerEnter(rowOf(container), { pointerType: "mouse" })
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.getByText("Original working directory")).toBeDefined()
    expect(screen.getByText(origin)).toBeDefined()
  })

  // NOT covered here: touch. Radix's `excludeTouch` drops enter/leave whose
  // `pointerType === "touch"`, so a tap never strands a bubble on screen — but
  // jsdom ships no `PointerEvent`, so every synthetic pointer event arrives as a
  // `MouseEvent` with `pointerType: undefined` and the branch can't be reached.
  // Verify that one in a real browser, not here.
})

describe("SidebarConversationCard tag chips", () => {
  beforeEach(() => {
    resetConversationTagsStore()
    probe.agentIconRenders = 0
    const store = useConversationTagsStore.getState()
    for (const [id, name] of [
      [1, "bug"],
      [2, "idea"],
      [3, "ui"],
    ] as const) {
      store.applyChange({
        kind: "upsert",
        tag: { id, folder_id: null, name, color: "#cf222e", sort_order: id },
      })
    }
  })

  it("draws two chips, folds the rest into +N, and skips unknown tags", () => {
    const tagged = { ...conv(1), tag_ids: [1, 2, 3, 99] }
    renderWithIntl(<CardList conversations={[tagged]} now={NOW} />)
    expect(screen.getByText("bug")).toBeTruthy()
    expect(screen.getByText("idea")).toBeTruthy()
    expect(screen.queryByText("ui")).toBeNull()
    // 99 names no tag this client knows: it is neither drawn nor counted.
    expect(screen.getByText("+1")).toBeTruthy()
    expect(screen.getByTitle("ui")).toBeTruthy()
  })

  it("re-renders only the cards showing a tag whose definition changed", () => {
    const list = [
      { ...conv(1), tag_ids: [1] },
      { ...conv(2), tag_ids: [2] },
      conv(3),
    ]
    renderWithIntl(<CardList conversations={list} now={NOW} />)
    probe.agentIconRenders = 0
    act(() => {
      useConversationTagsStore.getState().applyChange({
        kind: "upsert",
        tag: {
          id: 1,
          folder_id: null,
          name: "Bug!",
          color: "#cf222e",
          sort_order: 1,
        },
      })
    })
    expect(screen.getByText("Bug!")).toBeTruthy()
    expect(probe.agentIconRenders).toBe(1)
  })
})

describe("SidebarConversationCard branch chip", () => {
  beforeEach(() => {
    resetConversationTagsStore()
    probe.agentIconRenders = 0
    const store = useConversationTagsStore.getState()
    for (const [id, name] of [
      [1, "bug"],
      [2, "idea"],
    ] as const) {
      store.applyChange({
        kind: "upsert",
        tag: { id, folder_id: null, name, color: "#cf222e", sort_order: id },
      })
    }
  })

  const setBranchTag = (enabled: boolean, color = "#0969da") =>
    act(() => {
      useConversationTagsStore
        .getState()
        .applyChange({ kind: "branch_tag", setting: { enabled, color } })
    })

  const follows = (a: Node, b: Node) =>
    (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0

  it("comes first after the title, in the branch tag's colour, and counts toward the two chips", () => {
    setBranchTag(true)
    const row = { ...conv(1), git_branch: "feature/x", tag_ids: [1, 2] }
    renderWithIntl(<CardList conversations={[row]} now={NOW} />)

    const title = screen.getByText("conv-1")
    const chip = screen.getByTitle("Branch: feature/x")
    const bug = screen.getByText("bug")
    expect(follows(title, chip)).toBe(true)
    expect(follows(chip, bug)).toBe(true)
    expect(chip.style.getPropertyValue("--fl-bg")).toBe("#0969da")
    // Branch + one tag is the row's two chips; the other tag folds away.
    expect(screen.queryByText("idea")).toBeNull()
    expect(screen.getByText("+1")).toBeTruthy()
    // The title grows only as far as its own text, so the chips follow it
    // rather than the row's far end (layout itself is checked in a browser).
    expect(title.className).toMatch(/(^|\s)max-w-max(\s|$)/)
  })

  it("follows the setting live, and skips rows without a branch and sub-sessions", () => {
    const list = [
      { ...conv(1), git_branch: "main" },
      conv(2),
      { ...conv(3), git_branch: "main", parent_id: 1 },
    ]
    renderWithIntl(<CardList conversations={list} now={NOW} />)
    expect(screen.queryByTitle("Branch: main")).toBeNull()

    setBranchTag(true)
    // One chip, on the root row: conv(2) has no branch, conv(3) is a
    // sub-session.
    const rowOf = (id: number) =>
      document.querySelector(`[data-conv-key="claude_code:${id}"]`)!
    expect(screen.getAllByTitle("Branch: main")).toHaveLength(1)
    expect(rowOf(1).contains(screen.getByTitle("Branch: main"))).toBe(true)
    expect(rowOf(3).querySelector("[data-branch-chip]")).toBeNull()

    setBranchTag(true, "#1a7f37")
    expect(
      screen.getByTitle("Branch: main").style.getPropertyValue("--fl-bg")
    ).toBe("#1a7f37")

    setBranchTag(false, "#1a7f37")
    expect(screen.queryByTitle("Branch: main")).toBeNull()
  })
})

describe("SidebarConversationCard — assistant sub-sessions", () => {
  beforeEach(() => {
    resetAssistantsStore()
  })

  function renderChild(c: DbConversationSummary) {
    return renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel=""
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
      />
    )
  }

  it("shows the assistant's avatar where the agent icon goes", () => {
    useAssistantsStore.getState().merge([
      {
        id: 3,
        uid: "u-3",
        name: "Reviewer",
        description: "",
        avatar: { kind: "emoji", emoji: "🦉", color: "teal" },
        agent_type: "codex",
        agent_options: { config_values: {} },
        label_snapshot: { agent: "Codex", mode: null, options: [] },
        instructions: "",
        enabled: true,
        sort_order: 1,
        revision: 1,
        created_at: "2026-10-16T00:00:00Z",
        updated_at: "2026-10-16T00:00:00Z",
        deleted_at: null,
      },
    ])
    const before = probe.agentIconRenders
    const { container } = renderChild({
      ...conv(7),
      parent_id: 1,
      assistant_id: 3,
      assistant_name: "Reviewer",
    })
    expect(
      container.querySelector('[data-slot="assistant-avatar"]')
    ).toHaveTextContent("🦉")
    expect(probe.agentIconRenders).toBe(before)
  })

  it("draws the generic assistant glyph when the store lacks the row", () => {
    const before = probe.agentIconRenders
    const { container } = renderChild({
      ...conv(8),
      parent_id: 1,
      assistant_id: 9,
      assistant_name: "Planner",
    })
    const avatar = container.querySelector('[data-slot="assistant-avatar"]')
    expect(avatar?.querySelector("svg")).not.toBeNull()
    // Still not the agent's icon: the row ran as an assistant.
    expect(probe.agentIconRenders).toBe(before)
  })
})

// jenny fork: mark a session unread, or accept it, from its context menu.
describe("SidebarConversationCard unread action", () => {
  beforeEach(() => {
    localStorage.clear()
    useConversationSeenStore.setState({
      scope: null,
      baselineAt: 0,
      seen: {},
      markedUnread: {},
    })
  })

  function renderCard(c: DbConversationSummary) {
    return renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel=""
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
      />
    )
  }

  const markedUnread = () => useConversationSeenStore.getState().markedUnread

  it("marks the session unread, then offers Accepted", () => {
    const { getByText } = renderCard(conv(7))
    fireEvent.contextMenu(getByText("conv-7"))
    const item = screen.getByRole("menuitem", { name: /Mark as Unread/ })
    // The item shows the default shortcut (⌘⇧U / Ctrl+Shift+U).
    expect(item.textContent).toMatch(/U$/)
    fireEvent.click(item)
    expect(markedUnread()["7"]).toBeGreaterThan(0)

    fireEvent.contextMenu(getByText("conv-7"))
    expect(screen.queryByRole("menuitem", { name: /Mark as/ })).toBeNull()
    fireEvent.click(screen.getByRole("menuitem", { name: /^Accepted$/ }))
    expect(markedUnread()["7"]).toBeUndefined()
  })

  it("accepting a finished turn clears unread until the next turn ends", () => {
    const ended = {
      ...conv(13),
      status: "pending_review",
      updated_at: new Date(Date.now() + 1_000).toISOString(),
    }
    const { getByText, rerender } = renderCard(ended)
    fireEvent.contextMenu(getByText("conv-13"))
    fireEvent.click(screen.getByRole("menuitem", { name: /^Accepted$/ }))
    fireEvent.contextMenu(getByText("conv-13"))
    expect(
      screen.getByRole("menuitem", { name: /Mark as Unread/ })
    ).toBeTruthy()
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" })

    const nextTurn = {
      ...ended,
      updated_at: new Date(Date.now() + 120_000).toISOString(),
    }
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationCard
          conversation={nextTurn}
          isSelected={false}
          timeLabel=""
          onSelect={onSelect}
          onDoubleClick={onDoubleClick}
          onRename={onRename}
          onDelete={onDelete}
          onStatusChange={onStatusChange}
        />
      </NextIntlClientProvider>
    )
    fireEvent.contextMenu(getByText("conv-13"))
    expect(screen.getByRole("menuitem", { name: /^Accepted$/ })).toBeTruthy()
  })

  it("the shortcut on an unread row's menu does not clear unread", () => {
    const { getByText } = renderCard(conv(14))
    fireEvent.contextMenu(getByText("conv-14"))
    fireEvent.click(screen.getByRole("menuitem", { name: /Mark as Unread/ }))
    fireEvent.contextMenu(getByText("conv-14"))
    fireEvent.keyDown(screen.getByRole("menu"), {
      key: "u",
      metaKey: true,
      shiftKey: true,
    })
    expect(markedUnread()["14"]).toBeGreaterThan(0)
  })

  it("applies the shortcut to the right-clicked row while the menu is open", () => {
    const { getByText } = renderCard(conv(8))
    fireEvent.contextMenu(getByText("conv-8"))
    fireEvent.keyDown(screen.getByRole("menu"), {
      key: "u",
      metaKey: true,
      shiftKey: true,
    })
    expect(markedUnread()["8"]).toBeGreaterThan(0)
  })

  it("keeps the shortcut from reaching the active tab on a sub-session menu", () => {
    const { getByText } = renderCard({ ...conv(12), parent_id: 1 })
    fireEvent.contextMenu(getByText("conv-12"))
    const event = createEvent.keyDown(screen.getByRole("menu"), {
      key: "u",
      metaKey: true,
      shiftKey: true,
    })
    fireEvent(screen.getByRole("menu"), event)
    expect(event.defaultPrevented).toBe(true)
    expect(markedUnread()["12"]).toBeUndefined()
  })

  it("is not offered for a delegation sub-session", () => {
    const { getByText } = renderCard({ ...conv(9), parent_id: 1 })
    fireEvent.contextMenu(getByText("conv-9"))
    expect(screen.queryByRole("menuitem", { name: /Mark as/ })).toBeNull()
    expect(screen.queryByRole("menuitem", { name: /Accepted/ })).toBeNull()
  })
})

// The turn ended, but a background shell / monitor it launched is still out.
describe("SidebarConversationCard waiting on background work", () => {
  beforeEach(() => {
    localStorage.clear()
    useConversationSeenStore.setState({
      scope: null,
      baselineAt: 0,
      seen: {},
      markedUnread: {},
    })
    useBackgroundPendingStore.setState({
      bySession: new Map(),
      byConversation: new Map(),
    })
  })

  const ended = {
    ...conv(21),
    status: "pending_review",
    external_id: "sess-21",
    updated_at: new Date(Date.now() + 1_000).toISOString(),
  }

  function renderCard(c: DbConversationSummary) {
    return renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel="5m"
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
      />
    )
  }

  const pending = (names: string[]) =>
    publishBackgroundPending([
      {
        sessionId: "sess-21",
        backgroundOutstanding: names.length,
        asyncTasks: names.map((name, i) => ({
          task_id: String(i),
          name,
          task_type: "shell",
          description: "",
          show_in_transcript: false,
          can_stop: true,
          state: "running",
        })),
      },
    ])

  const badge = (container: HTMLElement) =>
    container.querySelector("[data-background-pending]")

  it("shows an hourglass instead of the unread dot, then the dot once the work is in", () => {
    act(() => pending(["Wait for docs PR CI"]))
    const { container, queryByText } = renderCard(ended)
    expect(badge(container)?.getAttribute("title")).toBe(
      "Waiting on 1 background task: Wait for docs PR CI"
    )
    expect(container.querySelector("[data-jenny-unread-dot]")).toBeNull()
    expect(queryByText("5m")).toBeNull()

    act(() => publishBackgroundPending([]))
    expect(badge(container)).toBeNull()
    expect(queryByText("5m")).not.toBeNull()
    expect(container.querySelector("[data-jenny-unread-dot]")).not.toBeNull()
  })

  it("keeps the context menu's unread state: accepting still works while waiting", () => {
    act(() => pending(["Wait for CI"]))
    const { getByText } = renderCard(ended)
    fireEvent.contextMenu(getByText("conv-21"))
    expect(screen.getByRole("menuitem", { name: /^Accepted$/ })).toBeTruthy()
  })

  it("a running turn shows the spinner, not the hourglass", () => {
    act(() => pending(["Wait for CI"]))
    const { container } = renderCard({ ...ended, status: "in_progress" })
    expect(badge(container)).toBeNull()
  })

  it("another session's background work does not touch this row", () => {
    act(() =>
      publishBackgroundPending([
        { sessionId: "other", backgroundOutstanding: 1, asyncTasks: [] },
      ])
    )
    const { container } = renderCard(ended)
    expect(badge(container)).toBeNull()
  })

  // Cowork fork: a row whose session has no connection in this window still
  // shows the hourglass, from the server's reading.
  it("shows the server's hourglass for a session with no connection here", () => {
    act(() =>
      replaceServerBackgroundPending([
        { conversation_id: 21, count: 1, names: ["Watch CI"] },
      ])
    )
    const { container } = renderCard(ended)
    expect(badge(container)?.getAttribute("title")).toBe(
      "Waiting on 1 background task: Watch CI"
    )
    expect(container.querySelector("[data-jenny-unread-dot]")).toBeNull()

    act(() => replaceServerBackgroundPending([]))
    expect(badge(container)).toBeNull()
  })

  // #1747：定时任务到点，transcript watcher 读到智能体自己开的一轮，把会话行改成
  // `in_progress`。这时仍是日历图标、「定时任务执行中」，不是转圈。
  it("keeps a firing timer's calendar while the row says in progress", () => {
    act(() =>
      replaceServerBackgroundPending([
        {
          conversation_id: 21,
          count: 2,
          names: ["Reply with the time"],
          state: "waiting",
          tasks: [
            {
              task_id: "autonomous-turn-1",
              name: "Claude is working",
              autonomous_turn: true,
            },
            {
              task_id: "claude-cron:a1",
              name: "Reply with the time",
              scheduled: true,
            },
          ],
        },
      ])
    )
    const { container, queryByTitle } = renderCard({
      ...ended,
      status: "in_progress",
    })
    const watch = container.querySelector("[data-schedule-watch]")
    expect(watch).not.toBeNull()
    expect(watch?.hasAttribute("data-schedule-firing")).toBe(true)
    expect(queryByTitle("Running")).toBeNull()
    expect(badge(container)).toBeNull()

    act(() => replaceServerBackgroundPending([]))
  })
})

// Cowork fork (#386): the server says no live process is moving this
// conversation any more — a「?」instead of the hourglass, still no unread dot.
describe("SidebarConversationCard status unclear", () => {
  // Later suites reuse conversation 31: leave no「?」behind.
  afterEach(() => {
    useBackgroundPendingStore.setState({
      bySession: new Map(),
      byConversation: new Map(),
    })
  })
  beforeEach(() => {
    localStorage.clear()
    useConversationSeenStore.setState({
      scope: null,
      baselineAt: 0,
      seen: {},
      markedUnread: {},
    })
    useBackgroundPendingStore.setState({
      bySession: new Map(),
      byConversation: new Map(),
    })
    useAwaitingUserStore.setState({
      bySession: new Map(),
      byTaskConversation: new Set(),
    })
  })

  const ended = {
    ...conv(31),
    status: "pending_review",
    external_id: "sess-31",
    updated_at: new Date(Date.now() + 1_000).toISOString(),
  }

  function renderCard(c: DbConversationSummary) {
    return renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel="5m"
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
      />
    )
  }

  const unclear = () =>
    replaceServerBackgroundPending([
      {
        conversation_id: 31,
        count: 0,
        names: [],
        state: "uncertain",
        reason: "agent_exited",
        tasks: [{ task_id: "t1", name: "Watch CI" }],
      },
    ])

  it("shows a question mark with the reason and tasks, and no unread dot", () => {
    act(() => unclear())
    const { container, queryByText } = renderCard(ended)
    const mark = container.querySelector(
      '[data-background-uncertain="agent_exited"]'
    )
    expect(mark).not.toBeNull()
    expect(mark?.getAttribute("title")).toBe(
      [
        "Status unclear: no live process is moving this conversation",
        "The agent process has exited",
        "Tasks: Watch CI",
      ].join("\n")
    )
    expect(container.querySelector("[data-jenny-unread-dot]")).toBeNull()
    expect(container.querySelector("[data-background-pending]")).toBeNull()
    expect(queryByText("5m")).toBeNull()
  })

  it("outranks the spinner of a turn that claims to run", () => {
    act(() => unclear())
    const { container } = renderCard({ ...ended, status: "in_progress" })
    expect(
      container.querySelector("[data-background-uncertain]")
    ).not.toBeNull()
    expect(container.querySelector(".animate-spin")).toBeNull()
  })

  it("gives way to a question the agent asks the user", () => {
    act(() => {
      unclear()
      publishAwaitingUser([
        {
          connectionId: "c",
          sessionId: "sess-31",
          parentConnectionId: null,
          pendingPermission: null,
          pendingAskQuestion: {
            question_id: "q",
            questions: [{} as QuestionSpec],
            created_at: "2026-11-12T00:00:00Z",
          },
          pendingPlanApproval: null,
        },
      ])
    })
    const { container } = renderCard({ ...ended, status: "in_progress" })
    expect(container.querySelector("[data-awaiting-user]")).not.toBeNull()
    expect(container.querySelector("[data-background-uncertain]")).toBeNull()
  })

  it("is never shown on a completed or cancelled conversation", () => {
    act(() => unclear())
    const { container } = renderCard({ ...ended, status: "completed" })
    expect(container.querySelector("[data-background-uncertain]")).toBeNull()
    cleanup()
    const cancelled = renderCard({ ...ended, status: "cancelled" })
    expect(
      cancelled.container.querySelector("[data-background-uncertain]")
    ).toBeNull()
  })
})

// #102: a turn the agent refused or could not run (not signed in) is stored as
// `cancelled`, and it ended, so the row is unread too. One red mark, not a
// "finished, not viewed" dot beside a "cancelled" cross.
describe("SidebarConversationCard turn that did not finish", () => {
  beforeEach(() => {
    localStorage.clear()
    useConversationSeenStore.setState({
      scope: null,
      baselineAt: 0,
      seen: {},
      markedUnread: {},
    })
    useBackgroundPendingStore.setState({ bySession: new Map() })
    useAwaitingUserStore.setState({ bySession: new Map() })
    useCanceledTaskStore.setState({ conversationIds: new Set() })
  })

  const ended = (status: string): DbConversationSummary => ({
    ...conv(41),
    status,
    external_id: "sess-41",
    updated_at: new Date(Date.now() + 1_000).toISOString(),
  })

  function renderCard(c: DbConversationSummary) {
    return renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel="5m"
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
      />
    )
  }

  const unfinished = (container: HTMLElement) =>
    container.querySelector("[data-turn-unfinished]")

  it("shows one red mark carrying unread, and no separate unread dot", () => {
    const { container } = renderCard(ended("cancelled"))
    expect(container.querySelector("[data-jenny-unread-dot]")).toBeNull()
    expect(unfinished(container)?.getAttribute("title")).toBe(
      "Turn didn't finish — not viewed yet"
    )
    expect(unfinished(container)?.hasAttribute("data-unread")).toBe(true)
    expect(container.textContent).not.toContain("Finished — not viewed yet")
  })

  it("drops the unread part once accepted", () => {
    const c = ended("cancelled")
    const { container, getByText } = renderCard(c)
    fireEvent.contextMenu(getByText("conv-41"))
    fireEvent.click(screen.getByRole("menuitem", { name: /^Accepted$/ }))
    expect(unfinished(container)?.getAttribute("title")).toBe(
      "Turn didn't finish"
    )
    expect(unfinished(container)?.hasAttribute("data-unread")).toBe(false)
    expect(container.querySelector("[data-jenny-unread-dot]")).toBeNull()
  })

  it("a finished unread turn keeps the unread dot and no red mark", () => {
    const { container } = renderCard(ended("pending_review"))
    expect(container.querySelector("[data-jenny-unread-dot]")).not.toBeNull()
    expect(unfinished(container)).toBeNull()
  })

  // #178: the session of a work task the user canceled.
  const canceledTask = (conversationId: number) =>
    ({
      id: 7,
      status: "canceled",
      conversation_id: conversationId,
    }) as WorkTask

  it("says a canceled task's turn was cancelled, not finished", () => {
    act(() => publishCanceledTasks([canceledTask(41)]))
    const { container } = renderCard(ended("cancelled"))
    expect(unfinished(container)?.getAttribute("title")).toBe(
      "Cancelled — not viewed yet"
    )
    expect(unfinished(container)?.textContent).toBe(
      "Cancelled — not viewed yet"
    )
    expect(container.querySelector("[data-jenny-unread-dot]")).toBeNull()
    expect(container.textContent).not.toContain("Finished — not viewed yet")
  })

  it("a task canceled after its turn ended says cancelled on the dot", () => {
    act(() => publishCanceledTasks([canceledTask(41)]))
    const { container } = renderCard(ended("pending_review"))
    const dot = container.querySelector("[data-jenny-unread-dot]")
    expect(dot?.getAttribute("title")).toBe("Cancelled — not viewed yet")
    expect(dot?.textContent).toBe("Cancelled — not viewed yet")
    expect(container.textContent).not.toContain("Finished — not viewed yet")
  })

  // #788：取消的任务删掉以后，任务列表里没有它了，靠会话自己带的标记。
  it("a deleted canceled task's session still says cancelled", () => {
    act(() => publishCanceledTasks([]))
    const { container } = renderCard({
      ...ended("pending_review"),
      task_canceled: true,
    })
    const dot = container.querySelector("[data-jenny-unread-dot]")
    expect(dot?.getAttribute("title")).toBe("Cancelled — not viewed yet")
    expect(container.textContent).not.toContain("Finished — not viewed yet")
  })

  it("another task's cancel leaves this row's wording alone", () => {
    act(() => publishCanceledTasks([canceledTask(99)]))
    const { container } = renderCard(ended("cancelled"))
    expect(unfinished(container)?.getAttribute("title")).toBe(
      "Turn didn't finish — not viewed yet"
    )
  })

  // #1043：回合中途被杀，本窗口的连接还留着被杀前的后台读数：红叉为准，
  // 不画沙漏，悬停写没跑完的任务。
  it("a cancelled row with a stale background reading shows the red cross", () => {
    act(() =>
      publishBackgroundPending([
        {
          sessionId: "sess-41",
          asyncTasks: [
            {
              task_id: "b1",
              name: "Run sleep 600 in background",
              task_type: "shell",
              description: "",
              show_in_transcript: false,
              can_stop: true,
              state: "running",
            },
          ],
          backgroundOutstanding: 1,
          status: "connected",
        },
      ])
    )
    const { container } = renderCard(ended("cancelled"))
    expect(container.querySelector("[data-background-pending]")).toBeNull()
    expect(unfinished(container)?.getAttribute("title")).toBe(
      "Turn didn't finish — not viewed yet\n" +
        "Background tasks did not finish: Run sleep 600 in background"
    )
    expect(unfinished(container)?.hasAttribute("data-unread")).toBe(true)
  })

  // #369：程序停了、这一轮没跑完的，画暂停圈，不画红叉。
  it("marks a turn interrupted by a shutdown with the pause mark", () => {
    const { container } = renderCard({
      ...ended("cancelled"),
      interrupted_at: "2026-11-16T08:00:00Z",
    })
    const mark = container.querySelector("[data-turn-interrupted]")
    expect(mark).not.toBeNull()
    expect(mark?.hasAttribute("data-unread")).toBe(true)
    expect(unfinished(container)).toBeNull()
    expect(container.querySelector("[data-jenny-unread-dot]")).toBeNull()
  })

  it("reads plainly unfinished once accepted, canceled task or not", () => {
    act(() => publishCanceledTasks([canceledTask(41)]))
    const { container, getByText } = renderCard(ended("cancelled"))
    fireEvent.contextMenu(getByText("conv-41"))
    fireEvent.click(screen.getByRole("menuitem", { name: /^Accepted$/ }))
    expect(unfinished(container)?.getAttribute("title")).toBe(
      "Turn didn't finish"
    )
  })
})

// Mid-turn the agent stopped to ask the user something: the row is still
// `in_progress`, but it is the user's move.
describe("SidebarConversationCard awaiting the user", () => {
  beforeEach(() => {
    localStorage.clear()
    useAwaitingUserStore.setState({
      bySession: new Map(),
      byTaskConversation: new Set(),
    })
  })

  const asking = { ...conv(31), status: "in_progress", external_id: "sess-31" }

  function renderCard(c: DbConversationSummary) {
    return renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel="5m"
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
      />
    )
  }

  const publish = (
    sessionId: string,
    prompt: Partial<
      Parameters<typeof publishAwaitingUser>[0] extends Iterable<infer C>
        ? C
        : never
    >
  ) =>
    publishAwaitingUser([
      {
        connectionId: "c",
        sessionId,
        parentConnectionId: null,
        pendingPermission: null,
        pendingAskQuestion: null,
        pendingPlanApproval: null,
        ...prompt,
      },
    ])
  const question = {
    pendingAskQuestion: {
      question_id: "q",
      questions: [{} as QuestionSpec],
      created_at: "2026-11-12T00:00:00Z",
    },
  }

  const mark = (container: HTMLElement) =>
    container.querySelector("[data-awaiting-user]")

  it("swaps the spinner for the question mark, and back once answered", () => {
    const { container } = renderCard(asking)
    expect(mark(container)).toBeNull()
    expect(container.querySelector('[title="Running"]')).not.toBeNull()

    act(() => publish("sess-31", question))
    expect(mark(container)?.getAttribute("data-awaiting-user")).toBe("question")
    expect(mark(container)?.getAttribute("title")).toBe("Needs your answer")
    expect(container.querySelector('[title="Running"]')).toBeNull()

    act(() => publishAwaitingUser([]))
    expect(mark(container)).toBeNull()
    expect(container.querySelector('[title="Running"]')).not.toBeNull()
  })

  it("says which decision it waits for", () => {
    act(() =>
      publish("sess-31", {
        pendingPermission: { request_id: "r", tool_call: null, options: [] },
      })
    )
    const { container } = renderCard(asking)
    expect(mark(container)?.getAttribute("title")).toBe("Needs your approval")
  })

  it("another session's question does not touch this row", () => {
    act(() => publish("other", question))
    const { container } = renderCard(asking)
    expect(mark(container)).toBeNull()
  })

  it("marks a headless merge the task list says waits, as an approval", () => {
    // #167: the task engine's merge session, not attached here yet.
    const { container } = renderCard(asking)
    act(() =>
      useAwaitingUserStore.setState({ byTaskConversation: new Set([31]) })
    )
    expect(mark(container)?.getAttribute("data-awaiting-user")).toBe(
      "permission"
    )
    expect(mark(container)?.getAttribute("title")).toBe("Needs your approval")
    expect(container.querySelector('[title="Running"]')).toBeNull()

    act(() =>
      useAwaitingUserStore.setState({ byTaskConversation: new Set([32]) })
    )
    expect(mark(container)).toBeNull()
    expect(container.querySelector('[title="Running"]')).not.toBeNull()
  })

  it("marks a task run the engine parked at awaiting_input, as an approval", () => {
    // #167 (cont.): a plain task run, not only a merge, waits headless.
    const run = (status: WorkTask["status"]) =>
      ({ id: 3, status, conversation_id: 31 }) as WorkTask
    const { container } = renderCard(asking)
    act(() => publishTaskAwaiting([run("awaiting_input")]))
    expect(mark(container)?.getAttribute("data-awaiting-user")).toBe(
      "permission"
    )
    expect(container.querySelector('[title="Running"]')).toBeNull()

    act(() => publishTaskAwaiting([run("running")]))
    expect(mark(container)).toBeNull()
    expect(container.querySelector('[title="Running"]')).not.toBeNull()
  })
})

// Issue #83: after a reload the sidebar must show the goal badge on every
// session that holds one — not only on the rows this client happens to have a
// runtime copy of (the selected tab, the running session).
describe("SidebarConversationCard goal badge on never-opened rows", () => {
  const goalMarkers = vi.mocked(api.getConversationGoalMarkers)

  beforeEach(() => {
    localStorage.clear()
    resetConversationRuntimeStore()
    resetConversationGoalSnapshotStore()
    goalMarkers.mockReset()
  })

  function goalTurn(
    id: string,
    toolName: "create_goal" | "update_goal",
    goal: { status: string; objective: string } | null
  ): MessageTurn {
    return {
      id,
      role: "assistant",
      timestamp: "2026-11-04T00:00:00Z",
      blocks: [
        {
          type: "tool_use",
          tool_use_id: `${id}-call`,
          tool_name: toolName,
          input_preview: JSON.stringify(goal ?? {}),
        },
        {
          type: "tool_result",
          tool_use_id: `${id}-call`,
          output_preview: JSON.stringify({ goal }),
          is_error: false,
        },
      ],
    }
  }

  function session(id: number): DbConversationSummary {
    return {
      ...conv(id),
      status: "pending_review",
      external_id: `sess-${id}`,
    }
  }

  const badge = (container: HTMLElement, id: number) =>
    container
      .querySelector(`[data-conversation-row="${id}"]`)
      ?.querySelector("[data-goal-status]") ?? null

  function rows(list: DbConversationSummary[]) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        {list.map((c) => (
          <div key={c.id} data-conversation-row={c.id}>
            <SidebarConversationCard
              conversation={c}
              isSelected={false}
              timeLabel="46m"
              onSelect={onSelect}
              onDoubleClick={onDoubleClick}
              onRename={onRename}
              onDelete={onDelete}
              onStatusChange={onStatusChange}
            />
          </div>
        ))}
      </NextIntlClientProvider>
    )
  }

  it("shows the badge on every row holding an open goal, none of them opened", async () => {
    goalMarkers.mockResolvedValue([
      {
        conversation_id: 31,
        turns: [
          goalTurn("t1", "create_goal", {
            status: "active",
            objective: "ship the release",
          }),
        ],
      },
      {
        conversation_id: 32,
        turns: [
          goalTurn("t1", "create_goal", {
            status: "active",
            objective: "fix the flaky test",
          }),
          goalTurn("t2", "update_goal", {
            status: "paused",
            objective: "fix the flaky test",
          }),
        ],
      },
      { conversation_id: 33, turns: [] },
    ])
    const { container } = render(rows([session(31), session(32), session(33)]))

    await waitFor(() => {
      expect(badge(container, 31)?.getAttribute("data-goal-status")).toBe(
        "active"
      )
    })
    expect(badge(container, 31)?.getAttribute("title")).toContain(
      "ship the release"
    )
    expect(badge(container, 32)?.getAttribute("data-goal-status")).toBe(
      "paused"
    )
    expect(badge(container, 33)).toBeNull()
    // One batched lookup for the whole list, not one request per row.
    expect(goalMarkers).toHaveBeenCalledTimes(1)
    expect([...goalMarkers.mock.calls[0]![0]].sort()).toEqual([31, 32, 33])
  })

  it("a goal that already completed or was cleared shows no badge", async () => {
    goalMarkers.mockResolvedValue([
      {
        conversation_id: 34,
        turns: [
          goalTurn("t1", "update_goal", {
            status: "complete",
            objective: "done",
          }),
        ],
      },
      {
        conversation_id: 35,
        turns: [goalTurn("t1", "update_goal", null)],
      },
    ])
    const { container } = render(rows([session(34), session(35)]))
    await waitFor(() => expect(goalMarkers).toHaveBeenCalledTimes(1))
    await act(async () => {})
    expect(badge(container, 34)).toBeNull()
    expect(badge(container, 35)).toBeNull()
  })

  it("re-checks a row when it changes, without refetching unchanged rows", async () => {
    goalMarkers.mockResolvedValueOnce([{ conversation_id: 36, turns: [] }])
    const row = session(36)
    const other = session(38)
    const { container, rerender } = render(rows([row, other]))
    await waitFor(() => expect(goalMarkers).toHaveBeenCalledTimes(1))
    await act(async () => {})
    expect(badge(container, 36)).toBeNull()

    goalMarkers.mockReset()
    goalMarkers.mockResolvedValueOnce([
      {
        conversation_id: 36,
        turns: [
          goalTurn("t1", "create_goal", {
            status: "active",
            objective: "new goal",
          }),
        ],
      },
    ])
    const changed = {
      ...row,
      updated_at: new Date(Date.parse(row.updated_at) + MINUTE).toISOString(),
    }
    rerender(rows([changed, other]))
    await waitFor(() =>
      expect(badge(container, 36)?.getAttribute("data-goal-status")).toBe(
        "active"
      )
    )
    expect(goalMarkers).toHaveBeenCalledTimes(1)
    expect(goalMarkers.mock.calls[0]![0]).toEqual([36])
  })

  // A `/goal` session keeps running (the Stop hook), so on a client that
  // never opened it its background activity still reaches the runtime store:
  // that copy holds the turns since, not the one that set the goal.
  it("a row only background activity reached is still looked up", async () => {
    goalMarkers.mockResolvedValue([
      {
        conversation_id: 39,
        turns: [
          goalTurn("t1", "create_goal", {
            status: "active",
            objective: "keep going",
          }),
        ],
      },
    ])
    act(() => {
      useConversationRuntimeStore.getState().actions.applyBackgroundActivity(
        39,
        [
          {
            id: "bg1",
            role: "assistant",
            timestamp: "2026-11-04T00:05:00Z",
            blocks: [{ type: "text", text: "still working on it" }],
          },
        ],
        0
      )
    })
    const { container } = render(rows([session(39)]))
    await waitFor(() =>
      expect(badge(container, 39)?.getAttribute("data-goal-status")).toBe(
        "active"
      )
    )
    expect(goalMarkers.mock.calls[0]![0]).toEqual([39])
  })

  it("a row with no session file is never looked up", async () => {
    render(rows([{ ...session(37), external_id: null }]))
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(goalMarkers).not.toHaveBeenCalled()
  })
})

// Cowork fork: the row says while its agent uses the person's Chrome or a
// lent command line (`session-usage-mark.tsx`).
describe("SidebarConversationCard using the person's computer", () => {
  beforeEach(() => {
    useSessionUsageStore.setState({ byConversation: new Map() })
  })

  function renderCard(c: DbConversationSummary) {
    return renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel="5m"
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
      />
    )
  }

  const usage = (container: HTMLElement) =>
    container.querySelector<HTMLElement>("[data-session-usage]")

  it("marks the row while its agent uses Chrome on a device, beside the time", () => {
    useSessionUsageStore.setState({
      byConversation: new Map<number, SessionUse[]>([
        [51, [{ kind: "browser", device: "laptop", chrome: true, since: 1 }]],
      ]),
    })
    const { container, getByText } = renderCard(conv(51))
    expect(usage(container)?.title).toBe("Using Chrome on laptop")
    expect(getByText("5m")).toBeTruthy()
  })

  it("has no mark for a row whose agent uses nothing", () => {
    useSessionUsageStore.setState({
      byConversation: new Map<number, SessionUse[]>([
        [52, [{ kind: "shell", device: "laptop", since: 1 }]],
      ]),
    })
    const { container } = renderCard(conv(51))
    expect(usage(container)).toBeNull()
  })
})

describe("SidebarConversationCard touch ⋯ menu (#1334)", () => {
  afterEach(() => {
    cleanup()
    onRename.mockClear()
  })

  function renderCard(c: DbConversationSummary) {
    return renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel=""
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
        onTogglePin={onTogglePin}
      />
    )
  }

  function moreButton(): HTMLElement {
    return screen.getByRole("button", { name: "More options" })
  }

  it("shows the ⋯ button only where there is no hover", () => {
    renderCard(conv(1))
    const cls = moreButton().className
    // 有鼠标的设备上不占位（桌面不变），不能悬停的设备上一直显示
    expect(cls).toContain("hidden")
    expect(cls).toContain("[@media(hover:none)]:flex")
  })

  it("opens the same menu as right-click, and Rename acts the same", async () => {
    onSelect.mockClear()
    renderCard(conv(7))
    fireEvent.click(moreButton())

    // 菜单里和右键菜单是同一份：重命名、置顶、删除都在
    const rename = await screen.findByRole("menuitem", { name: "Rename" })
    expect(screen.getByRole("menuitem", { name: "Pin" })).toBeDefined()
    expect(screen.getByRole("menuitem", { name: "Delete" })).toBeDefined()
    // 点「…」不会顺带打开会话
    expect(onSelect).not.toHaveBeenCalled()

    fireEvent.click(rename)
    const input = await screen.findByDisplayValue("conv-7")
    fireEvent.change(input, { target: { value: "renamed" } })
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(onRename).toHaveBeenCalledWith(7, "renamed"))
  })

  it("is offered on a sub-session too, whose menu still has Rename", async () => {
    renderCard({ ...conv(8), parent_id: 1 })
    fireEvent.click(moreButton())
    await screen.findByRole("menuitem", { name: "Rename" })
  })

  it("keeps the row from selecting text or raising the iOS long-press callout", () => {
    const { container } = renderCard(conv(1))
    const row = container.querySelector<HTMLElement>("[data-conv-key]")
    expect(row?.className).toContain("select-none")
    expect(row?.className).toContain("[-webkit-touch-callout:none]")
  })
})

describe("SidebarConversationCard open in new tab", () => {
  const openSpy = vi.fn()
  const realOpen = window.open

  beforeEach(() => {
    openSpy.mockReset()
    onSelect.mockClear()
    window.open = openSpy as unknown as typeof window.open
    resetAppWorkspaceStore()
    useAppWorkspaceStore.setState({ folders: [{ id: 1 }] as never })
  })
  afterEach(() => {
    window.open = realOpen
    vi.restoreAllMocks()
    resetAppWorkspaceStore()
  })

  function renderCard(c: DbConversationSummary) {
    return renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel=""
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
      />
    )
  }
  const item = () => screen.queryByRole("menuitem", { name: "Open in new tab" })

  it("opens the session's deep link in a new tab, leaving this page alone", () => {
    const { getByText } = renderCard(conv(7))
    fireEvent.contextMenu(getByText("conv-7"))
    fireEvent.click(item()!)
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(openSpy).toHaveBeenCalledWith(
      "/workspace?folderId=1&conversationId=7&agent=claude_code",
      "_blank",
      "noopener"
    )
    // The row itself is not selected: this page keeps its conversation.
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("is not offered on the desktop app, which has no browser tabs", () => {
    vi.spyOn(transport, "isDesktop").mockReturnValue(true)
    const { getByText } = renderCard(conv(7))
    fireEvent.contextMenu(getByText("conv-7"))
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeTruthy()
    expect(item()).toBeNull()
  })

  // The iPhone shell answers `window.open` by loading the address in its one
  // web view, so the "new tab" would replace this page.
  it("is not offered in the iOS shell, which has a single page", () => {
    window.__CODEG_SHELL__ = "ios"
    try {
      const { getByText } = renderCard(conv(7))
      fireEvent.contextMenu(getByText("conv-7"))
      expect(screen.getByRole("menuitem", { name: "Rename" })).toBeTruthy()
      expect(item()).toBeNull()
    } finally {
      delete window.__CODEG_SHELL__
    }
  })

  it("is not offered on a sub-session", () => {
    const { getByText } = renderCard({ ...conv(8), parent_id: 7 })
    fireEvent.contextMenu(getByText("conv-8"))
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeTruthy()
    expect(item()).toBeNull()
  })

  // The link reopens a closed folder in the workspace, which every other tab
  // would then see: a pinned row of a closed folder does not offer it.
  it("is not offered when the session's folder is closed", () => {
    const { getByText } = renderCard({ ...conv(9), folder_id: 2 })
    fireEvent.contextMenu(getByText("conv-9"))
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeTruthy()
    expect(item()).toBeNull()
  })

  it("is offered on a chat, whose hidden folder is never listed", () => {
    const { getByText } = renderCard({
      ...conv(10),
      folder_id: 2,
      kind: "chat",
    })
    fireEvent.contextMenu(getByText("conv-10"))
    expect(item()).not.toBeNull()
  })
})

describe("SidebarConversationCard — the Working scope by hand", () => {
  beforeEach(() => {
    localStorage.clear()
    useWorkingScopeStore.setState({
      scope: "cowork:working-scope:v1:local",
      enabledAt: NOW,
      manual: {},
    })
    useAwaitingUserStore.setState({
      bySession: new Map(),
      byTaskConversation: new Set(),
      byConversation: new Map(),
    })
    useBackgroundPendingStore.setState({
      bySession: new Map(),
      byConversation: new Map(),
    })
    resetAppWorkspaceStore()
    useAppWorkspaceStore.setState({ folders: [{ id: 1 }] as never })
  })
  afterEach(() => {
    cleanup()
    resetAppWorkspaceStore()
  })

  function renderCard(c: DbConversationSummary, inWorkingScope = false) {
    return renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel=""
        inWorkingScope={inWorkingScope}
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
      />
    )
  }
  const moveIn = () =>
    screen.queryByRole("menuitem", { name: "Move to Working" })
  const moveOut = () =>
    screen.queryByRole("menuitem", { name: "Remove from Working" })
  const byHand = (...ids: number[]) =>
    useWorkingScopeStore.setState({
      manual: Object.fromEntries(ids.map((id) => [String(id), NOW])),
    })
  const manual = () => useWorkingScopeStore.getState().manual

  it("offers to move a session in, and records it on this browser", () => {
    onSelect.mockClear()
    const { getByText } = renderCard(conv(7))
    fireEvent.contextMenu(getByText("conv-7"))
    expect(moveOut()).toBeNull()
    fireEvent.click(moveIn()!)
    expect(Object.keys(manual())).toEqual(["7"])
    // Only the record: the row is not opened.
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("offers to take out one that is there by hand and idle", () => {
    byHand(7)
    const { getByText } = renderCard(conv(7))
    fireEvent.contextMenu(getByText("conv-7"))
    expect(moveIn()).toBeNull()
    fireEvent.click(moveOut()!)
    expect(manual()).toEqual({})
  })

  it("does not offer to take out one that is running", () => {
    byHand(7)
    const { getByText } = renderCard({ ...conv(7), status: "in_progress" })
    fireEvent.contextMenu(getByText("conv-7"))
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeTruthy()
    expect(moveOut()).toBeNull()
    expect(moveIn()).toBeNull()
  })

  it("still offers to move a running one in, so it stays once accepted", () => {
    const { getByText } = renderCard({ ...conv(7), status: "in_progress" })
    fireEvent.contextMenu(getByText("conv-7"))
    fireEvent.click(moveIn()!)
    expect(Object.keys(manual())).toEqual(["7"])
  })

  it("does not offer to take out one waiting on background work", () => {
    byHand(7)
    useBackgroundPendingStore.setState({
      byConversation: new Map([[7, { count: 1, names: ["ci"] }]]),
    })
    const { getByText } = renderCard({ ...conv(7), status: "pending_review" })
    fireEvent.contextMenu(getByText("conv-7"))
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeTruthy()
    expect(moveOut()).toBeNull()
  })

  it("does not offer to take out one that waits for the user's reply", () => {
    byHand(7)
    useAwaitingUserStore.setState({
      byConversation: new Map([[7, "permission" as const]]),
    })
    const { getByText } = renderCard({ ...conv(7), status: "in_progress" })
    fireEvent.contextMenu(getByText("conv-7"))
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeTruthy()
    expect(moveOut()).toBeNull()
  })

  it("offers neither on a sub-session nor on a session of a closed folder", () => {
    const sub = renderCard({ ...conv(8), parent_id: 7 })
    fireEvent.contextMenu(sub.getByText("conv-8"))
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeTruthy()
    expect(moveIn()).toBeNull()
    expect(moveOut()).toBeNull()
    cleanup()

    const closed = renderCard({ ...conv(9), folder_id: 2 })
    fireEvent.contextMenu(closed.getByText("conv-9"))
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeTruthy()
    expect(moveIn()).toBeNull()
  })

  // A pinned row is drawn even when its folder is closed, and the Working
  // scope lists it under that folder's name: so it can be put there too.
  it("offers it on a pinned session of a closed folder", () => {
    const { getByText } = renderCard({
      ...conv(9),
      folder_id: 2,
      pinned_at: "2026-01-01T00:00:00Z",
    })
    fireEvent.contextMenu(getByText("conv-9"))
    fireEvent.click(moveIn()!)
    expect(Object.keys(manual())).toEqual(["9"])
  })

  // Taken out while finished and not yet accepted, the row would stay on its
  // own state and the click would look lost: taking it out accepts it too.
  it("accepts a finished session as it is taken out", () => {
    byHand(7)
    const done = {
      ...conv(7),
      status: "pending_review",
      updated_at: new Date(NOW + 1000).toISOString(),
    }
    useConversationSeenStore.setState({
      scope: "jenny:conversation-seen:v1:local",
      baselineAt: 0,
      seen: {},
      markedUnread: {},
    })
    expect(isConversationUnreadNow(done)).toBe(true)
    const { getByText } = renderCard(done)
    fireEvent.contextMenu(getByText("conv-7"))
    fireEvent.click(moveOut()!)
    expect(manual()).toEqual({})
    expect(isConversationUnreadNow(done)).toBe(false)
  })

  it("leaves a read session's marks alone as it is taken out", () => {
    byHand(7)
    useConversationSeenStore.setState({
      scope: "jenny:conversation-seen:v1:local",
      baselineAt: 0,
      seen: {},
      markedUnread: {},
    })
    const { getByText } = renderCard(conv(7))
    fireEvent.contextMenu(getByText("conv-7"))
    fireEvent.click(moveOut()!)
    expect(useConversationSeenStore.getState().seen).toEqual({})
  })

  it("offers it on a chat, whose hidden folder is never listed", () => {
    const { getByText } = renderCard({
      ...conv(10),
      folder_id: 2,
      kind: "chat",
    })
    fireEvent.contextMenu(getByText("conv-10"))
    expect(moveIn()).not.toBeNull()
  })

  // Touch has no right-click and no drag: its ⋯ button opens this same menu.
  it("offers the same item from the touch ⋯ menu", async () => {
    renderCard(conv(7))
    fireEvent.click(screen.getByRole("button", { name: "More options" }))
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Move to Working" })
    )
    expect(Object.keys(manual())).toEqual(["7"])
  })

  it("marks a row that is there by hand, in the Working scope only", () => {
    byHand(7)
    const inScope = renderCard(conv(7), true)
    const mark = inScope.container.querySelector("[data-working-manual]")
    expect(mark).not.toBeNull()
    expect(mark!.getAttribute("title")).toBe("Added to Working by you")
    expect(mark!.textContent).toBe("Added to Working by you")
    cleanup()

    const inMine = renderCard(conv(7), false)
    expect(inMine.container.querySelector("[data-working-manual]")).toBeNull()
    cleanup()

    useWorkingScopeStore.setState({ manual: {} })
    const auto = renderCard({ ...conv(7), status: "in_progress" }, true)
    expect(auto.container.querySelector("[data-working-manual]")).toBeNull()
  })
})

describe("SidebarConversationCard — dragging a row to the Working tab", () => {
  beforeEach(() => {
    useConversationDragStore.setState({ active: false })
    resetAppWorkspaceStore()
    useAppWorkspaceStore.setState({ folders: [{ id: 1 }] as never })
  })
  afterEach(() => {
    cleanup()
    resetAppWorkspaceStore()
  })

  function renderCard(c: DbConversationSummary) {
    const view = renderWithIntl(
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel=""
        onSelect={onSelect}
        onDoubleClick={onDoubleClick}
        onRename={onRename}
        onDelete={onDelete}
        onStatusChange={onStatusChange}
      />
    )
    return view.container.querySelector<HTMLElement>("[data-conv-key]")!
  }
  // jsdom's pointer events carry no `pointerType`: set it on the event.
  function press(row: HTMLElement, pointerType: string) {
    const event = new MouseEvent("pointerdown", { bubbles: true, button: 0 })
    Object.assign(event, { pointerType })
    act(() => void row.dispatchEvent(event))
  }
  function transfer() {
    const data = new Map<string, string>()
    return {
      effectAllowed: "uninitialized",
      setData: (format: string, value: string) => void data.set(format, value),
      getData: (format: string) => data.get(format) ?? "",
      get types() {
        return Array.from(data.keys())
      },
    }
  }

  it("can be dragged with the mouse, carrying its id", () => {
    const row = renderCard(conv(7))
    press(row, "mouse")
    expect(row.draggable).toBe(true)

    const dataTransfer = transfer()
    fireEvent.dragStart(row, { dataTransfer })
    expect(dataTransfer.getData(CONVERSATION_DND_MIME)).toBe("7")
    expect(dataTransfer.types).toEqual([CONVERSATION_DND_MIME])
    expect(dataTransfer.effectAllowed).toBe("copy")
    // The tab shows it can take the row for as long as the drag lasts.
    expect(useConversationDragStore.getState().active).toBe(true)
    fireEvent.dragEnd(row, { dataTransfer })
    expect(useConversationDragStore.getState().active).toBe(false)
  })

  // A finger's long press opens the menu; a drag would fight it.
  it("cannot be dragged by touch or pen", () => {
    const row = renderCard(conv(7))
    press(row, "mouse")
    press(row, "touch")
    expect(row.draggable).toBe(false)
    press(row, "pen")
    expect(row.draggable).toBe(false)
  })

  it("cannot be dragged when the Working scope could not list it", () => {
    const sub = renderCard({ ...conv(8), parent_id: 7 })
    press(sub, "mouse")
    expect(sub.draggable).toBe(false)
    cleanup()

    const closed = renderCard({ ...conv(9), folder_id: 2 })
    press(closed, "mouse")
    expect(closed.draggable).toBe(false)
  })

  // The desktop webview takes the OS drop before the page sees it: a `drop`
  // never reaches the tab there, so the row is not draggable at all and the
  // tab never lights up. The row's menu does the same.
  it("cannot be dragged on the desktop app", () => {
    vi.spyOn(transport, "isDesktop").mockReturnValue(true)
    const row = renderCard(conv(7))
    press(row, "mouse")
    expect(row.draggable).toBe(false)
    const dataTransfer = transfer()
    // `false`: the drag was refused.
    expect(fireEvent.dragStart(row, { dataTransfer })).toBe(false)
    expect(dataTransfer.types).toEqual([])
    expect(useConversationDragStore.getState().active).toBe(false)
    vi.restoreAllMocks()
  })

  it("can drag a pinned session of a closed folder", () => {
    const row = renderCard({
      ...conv(9),
      folder_id: 2,
      pinned_at: "2026-01-01T00:00:00Z",
    })
    press(row, "mouse")
    expect(row.draggable).toBe(true)
  })

  it("does not open the session when a drag ends on it", () => {
    onSelect.mockClear()
    const row = renderCard(conv(7))
    press(row, "mouse")
    const dataTransfer = transfer()
    fireEvent.dragStart(row, { dataTransfer })
    fireEvent.dragEnd(row, { dataTransfer })
    expect(onSelect).not.toHaveBeenCalled()
  })
})
