import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import {
  resetTabStore,
  useTabStore,
  type TabItemInternal,
} from "@/stores/tab-store"
import type { FolderDetail } from "@/lib/types"
import { switchTabToFork } from "./fork-tab-switch"

vi.mock("@/lib/api", () => ({
  listOpenedTabs: vi.fn(),
  saveOpenedTabs: vi.fn(),
  getFolderConversation: vi.fn(),
}))

vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(),
  onTransportReconnect: vi.fn(),
}))

const folder = {
  id: 1,
  name: "repo",
  path: "/repo",
} as unknown as FolderDetail

function tabId(conversationId: number): string {
  return `conv-1-claude_code-${conversationId}`
}

function conversationTab(conversationId: number): TabItemInternal {
  return {
    id: tabId(conversationId),
    kind: "conversation",
    folderId: 1,
    conversationId,
    agentType: "claude_code",
    title: `t${conversationId}`,
    isPinned: true,
  }
}

beforeEach(() => {
  resetTabStore()
  resetAppWorkspaceStore()
  useAppWorkspaceStore.setState({ folders: [folder], allFolders: [folder] })
})

describe("switchTabToFork (#2592)", () => {
  it("puts the fork in the original's slot, active, and closes the original tab", () => {
    useTabStore.setState({
      rawTabs: [conversationTab(5), conversationTab(21), conversationTab(7)],
      activeTabId: tabId(21),
    })

    switchTabToFork({
      tabId: tabId(21),
      folderId: 1,
      forkedConversationId: 29,
      agentType: "claude_code",
      title: "[Fork] 回复确认",
    })

    const st = useTabStore.getState()
    expect(st.rawTabs.map((t) => t.id)).toEqual([tabId(5), tabId(29), tabId(7)])
    expect(st.activeTabId).toBe(tabId(29))
    expect(st.rawTabs[1].conversationId).toBe(29)
  })

  it("lets the original conversation open in a tab of its own afterwards", () => {
    useTabStore.setState({
      rawTabs: [conversationTab(21)],
      activeTabId: tabId(21),
    })
    switchTabToFork({
      tabId: tabId(21),
      folderId: 1,
      forkedConversationId: 29,
      agentType: "claude_code",
    })

    useTabStore.getState().openTab(1, 21, "claude_code", true)

    const st = useTabStore.getState()
    expect(st.rawTabs.map((t) => [t.id, t.conversationId])).toEqual([
      [tabId(29), 29],
      [tabId(21), 21],
    ])
    expect(st.activeTabId).toBe(tabId(21))
  })
})
