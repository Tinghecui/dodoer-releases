import { beforeEach, describe, expect, it, vi } from "vitest"

import { resetClosedTabStackForTests } from "@/lib/closed-tab-stack"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "./app-workspace-store"
import { resetFolderTabsStore } from "./folder-tabs-store"
import { resetTabStore, useTabStore, type TabLabels } from "./tab-store"
import type { FolderDetail } from "@/lib/types"

vi.mock("@/lib/api", () => ({
  listOpenedTabs: vi.fn(),
  saveOpenedTabs: vi.fn(() => new Promise(() => {})),
  getFolderConversation: vi.fn(),
}))

vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(),
  onTransportReconnect: vi.fn(),
}))

const folder = { id: 1, name: "demo", path: "/demo" } as unknown as FolderDetail

const EN: TabLabels = {
  loadingConversation: "Loading...",
  newConversation: "New Conversation",
  untitledConversation: "Untitled",
}
const ZH: TabLabels = {
  loadingConversation: "加载中...",
  newConversation: "新建会话",
  untitledConversation: "未命名",
}

const titleOf = (tabId: string) => {
  const st = useTabStore.getState()
  return {
    raw: st.rawTabs.find((t) => t.id === tabId)?.title,
    shown: st.tabs.find((t) => t.id === tabId)?.title,
  }
}

beforeEach(() => {
  resetTabStore()
  resetAppWorkspaceStore()
  resetFolderTabsStore()
  resetClosedTabStackForTests()
  localStorage.clear()
  useAppWorkspaceStore.setState({ folders: [folder], allFolders: [folder] })
  useTabStore.setState({ tabsHydrated: true })
  useTabStore.getState().setLabels(EN)
})

// #2824：切换界面语言后，已经开着的新建会话草稿标签要跟着换成新语言的默认名。
describe("setLabels", () => {
  it("re-labels an open draft that still carries the old default title", () => {
    const draft = useTabStore.getState().openNewConversationTab(1, "/demo")
    expect(titleOf(draft.tabId)).toEqual({
      raw: "New Conversation",
      shown: "New Conversation",
    })
    useTabStore.getState().setLabels(ZH)
    expect(titleOf(draft.tabId)).toEqual({ raw: "新建会话", shown: "新建会话" })
  })

  it("leaves a draft with its own title and conversation titles alone", () => {
    const draft = useTabStore
      .getState()
      .openNewConversationTab(1, "/demo", { freshDraft: true })
    useTabStore.setState({
      rawTabs: useTabStore
        .getState()
        .rawTabs.map((t) =>
          t.id === draft.tabId ? { ...t, title: "我起的名字" } : t
        ),
    })
    useTabStore.getState().openTab(1, 7, "claude_code", true, "修登录页")
    const convId = useTabStore.getState().activeTabId!
    useTabStore.getState().setLabels(ZH)
    expect(titleOf(draft.tabId).raw).toBe("我起的名字")
    expect(titleOf(convId).raw).toBe("修登录页")
  })

  it("re-labels a conversation tab still showing the old untitled default", () => {
    useTabStore.getState().openTab(1, 7, "claude_code", true)
    const convId = useTabStore.getState().activeTabId!
    expect(titleOf(convId).raw).toBe("Untitled")
    useTabStore.getState().setLabels(ZH)
    expect(titleOf(convId)).toEqual({ raw: "未命名", shown: "未命名" })
  })
})
