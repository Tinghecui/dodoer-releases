import { type ComponentProps, type ReactElement } from "react"
import { render, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi, beforeEach } from "vitest"

import enMessages from "@/i18n/messages/en.json"

// The header is a SINGLE instance reused across active tabs, and the global
// tab-switch / close-tab shortcuts still fire while a rename/delete dialog is
// open. These tests pin the regression Codex flagged: a confirm must act on the
// conversation the dialog was OPENED for, not whatever is active at confirm
// time. We open the dialog for A, rerender the same instance as B (simulating a
// mid-dialog tab switch), then confirm — and assert A is mutated, never B.
const h = vi.hoisted(() => ({
  updateConversationTitle: vi.fn(async () => {}),
  deleteConversation: vi.fn(async () => {}),
  updateConversationStatus: vi.fn(async () => {}),
  updateConversationPinned: vi.fn(async () => {}),
  closeTab: vi.fn(),
  openNewConversationTab: vi.fn(),
  updateConversationLocal: vi.fn(),
  refreshConversations: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  updateConversationTitle: h.updateConversationTitle,
  deleteConversation: h.deleteConversation,
  updateConversationStatus: h.updateConversationStatus,
  updateConversationPinned: h.updateConversationPinned,
}))
vi.mock("@/contexts/tab-context", () => ({
  useTabActions: () => ({
    closeTab: h.closeTab,
    openNewConversationTab: h.openNewConversationTab,
  }),
}))
vi.mock("@/stores/app-workspace-store", () => {
  const state = {
    updateConversationLocal: h.updateConversationLocal,
    refreshConversations: h.refreshConversations,
    conversations: [] as unknown[],
  }
  const useStore = (selector: (s: typeof state) => unknown) => selector(state)
  useStore.getState = () => state
  return { useAppWorkspaceStore: useStore }
})
vi.mock("@/stores/conversation-runtime-store", () => ({
  getRuntimeSession: () => null,
}))
vi.mock("./session-details-dialog", () => ({
  SessionDetailsDialog: () => null,
}))
// The header now embeds the folder picker (self-contained, store-driven); stub
// it so these tests exercise only the header's own menu/dialog logic.
// The mind map trail reads the project's taxonomy over the transport; it has
// its own place in the header and is not what these tests look at.
vi.mock("./conversation-mindmap-trail", () => ({
  ConversationMindMapTrail: () => null,
}))
vi.mock("@/components/chat/conversation-context-bar", () => ({
  ConversationHeaderFolderPicker: ({ tabId }: { tabId: string }) => (
    <span>{tabId === "tab-a" ? "Folder A" : "Folder B"}</span>
  ),
}))

import { ConversationDetailHeader } from "./conversation-detail-header"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"

type Props = ComponentProps<typeof ConversationDetailHeader>

const A: Props = {
  tabId: "tab-a",
  conversationId: 1,
  runtimeConversationId: null,
  folderId: 1,
  folderPath: "/a",
  title: "conv-a",
  status: "in_progress",
}
const B: Props = {
  ...A,
  tabId: "tab-b",
  conversationId: 2,
  title: "conv-b",
}

function withIntl(ui: ReactElement) {
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {ui}
    </NextIntlClientProvider>
  )
}

describe("ConversationDetailHeader dialog target snapshot", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("keeps the active folder, title and sole actions button in one top bar", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 })
    const { container, rerender, queryByText, getAllByRole, getByRole } =
      render(withIntl(<ConversationDetailHeader {...A} />))
    const bar = container.querySelector("[data-conversation-top-bar]")!
    expect(within(bar as HTMLElement).getByText("Folder A")).toBeInTheDocument()
    expect(within(bar as HTMLElement).getByText("conv-a")).toBeInTheDocument()
    await user.click(
      within(bar as HTMLElement).getByRole("button", { name: "More actions" })
    )
    await user.click(getByRole("menuitem", { name: "Pin" }))
    expect(h.updateConversationPinned).toHaveBeenCalledWith(1, true)

    rerender(withIntl(<ConversationDetailHeader {...B} />))
    expect(
      container.querySelectorAll("[data-conversation-top-bar]")
    ).toHaveLength(1)
    expect(queryByText("conv-a")).toBeNull()
    expect(queryByText("Folder A")).toBeNull()
    expect(within(bar as HTMLElement).getByText("Folder B")).toBeInTheDocument()
    expect(within(bar as HTMLElement).getByText("conv-b")).toBeInTheDocument()
    expect(getAllByRole("button", { name: "More actions" })).toHaveLength(1)
    await user.click(getByRole("button", { name: "More actions" }))
    await user.click(getByRole("menuitem", { name: "Pin" }))
    expect(h.updateConversationPinned).toHaveBeenCalledWith(2, true)
  })

  it("deletes the conversation the dialog was opened for, even after the active tab switches", async () => {
    // pointerEventsCheck off: Radix toggles body pointer-events while a menu is
    // open, which user-event's default guard would trip on in jsdom.
    const user = userEvent.setup({ pointerEventsCheck: 0 })
    const { rerender, getByLabelText, getByRole } = render(
      withIntl(<ConversationDetailHeader {...A} />)
    )

    await user.click(getByLabelText("More actions"))
    await user.click(getByRole("menuitem", { name: "Delete" }))

    // Simulate a mid-dialog tab switch: same header instance, now scoped to B.
    rerender(withIntl(<ConversationDetailHeader {...B} />))

    await user.click(getByRole("button", { name: "Delete" }))

    await waitFor(() => {
      expect(h.deleteConversation).toHaveBeenCalledWith(1)
      // `recordForReopen: false`: the row is deleted, so "reopen closed tab"
      // must not be able to mint a tab pointing back at it.
      expect(h.closeTab).toHaveBeenCalledWith("tab-a", {
        recordForReopen: false,
      })
    })
    expect(h.deleteConversation).not.toHaveBeenCalledWith(2)
    expect(h.closeTab).not.toHaveBeenCalledWith("tab-b", expect.anything())
  })

  it("renames the conversation the dialog was opened for, even after the active tab switches", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 })
    const { rerender, getByLabelText, getByRole } = render(
      withIntl(<ConversationDetailHeader {...A} />)
    )

    await user.click(getByLabelText("More actions"))
    await user.click(getByRole("menuitem", { name: "Rename" }))

    rerender(withIntl(<ConversationDetailHeader {...B} />))

    const input = getByRole("textbox")
    await user.clear(input)
    await user.type(input, "renamed")
    await user.click(getByRole("button", { name: "Save" }))

    await waitFor(() => {
      expect(h.updateConversationTitle).toHaveBeenCalledWith(1, "renamed")
    })
    expect(h.updateConversationTitle).not.toHaveBeenCalledWith(2, "renamed")
  })
})

describe("ConversationDetailHeader share button (#1235)", () => {
  beforeEach(() => {
    useCoworkTeamStore.getState().reset()
  })

  function makeTeamAvailable() {
    useCoworkTeamStore.getState().setStatus({
      applicable: true,
      enabled: true,
      me: { name: "member-c", label: "C" },
      leaderOf: [],
      portalUrl: null,
      admin: false,
    })
  }

  it("has no share button while the team feature is unavailable", () => {
    const { queryByRole } = render(
      withIntl(<ConversationDetailHeader {...A} />)
    )
    expect(queryByRole("button", { name: "Share" })).toBeNull()
  })

  it("shows the share button left of More actions on a saved conversation", () => {
    makeTeamAvailable()
    const { container, getByRole } = render(
      withIntl(<ConversationDetailHeader {...A} />)
    )
    const share = getByRole("button", { name: "Share" })
    const more = getByRole("button", { name: "More actions" })
    expect(
      share.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(
      container.querySelectorAll("[data-share-session-button]")
    ).toHaveLength(1)
  })

  it("has no share button on mobile (mobile is out of scope)", () => {
    makeTeamAvailable()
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
      const { container, queryByRole } = render(
        withIntl(<ConversationDetailHeader {...A} />)
      )
      expect(queryByRole("button", { name: "Share" })).toBeNull()
      expect(
        container.querySelectorAll("[data-share-session-button]")
      ).toHaveLength(0)
    } finally {
      window.matchMedia = real
    }
  })

  it("手机布局竖屏时，会话标题行自己让出左右安全区；桌面布局不加", () => {
    const { container, unmount } = render(
      withIntl(<ConversationDetailHeader {...A} />)
    )
    const desktopBar = container.querySelector(
      "[data-conversation-top-bar]"
    ) as HTMLElement
    expect(desktopBar.className).not.toContain("safe-area-inset")
    unmount()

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
      const { container: mobile } = render(
        withIntl(<ConversationDetailHeader {...A} />)
      )
      const classes = (
        mobile.querySelector("[data-conversation-top-bar]") as HTMLElement
      ).className.split(/\s+/)
      expect(classes).toContain("portrait:pl-[env(safe-area-inset-left)]")
      expect(classes).toContain("portrait:pr-[env(safe-area-inset-right)]")
    } finally {
      window.matchMedia = real
    }
  })

  it("has no share button on an unsaved draft", () => {
    makeTeamAvailable()
    const { queryByRole } = render(
      withIntl(<ConversationDetailHeader {...A} conversationId={null} />)
    )
    expect(queryByRole("button", { name: "Share" })).toBeNull()
  })
})
