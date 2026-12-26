import { beforeEach, describe, expect, it, vi } from "vitest"

import { resetClosedTabStackForTests } from "@/lib/closed-tab-stack"
import {
  draftMessageQueueStorageKey,
  readStoredQueue,
} from "@/lib/cowork/message-queue-storage"
import { listOpenedTabs } from "@/lib/api"
import {
  buildNewConversationDraftStorageKey,
  clearMessageInputDraftV2,
  loadMessageInputDraftV2,
  registerPendingDraftSave,
  saveMessageInputDraftV2,
  setLiveComposerContent,
  setLiveComposerUnsavedAttachments,
} from "@/lib/message-input-draft"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "./app-workspace-store"
import { resetFolderTabsStore } from "./folder-tabs-store"
import { listUnsentDrafts, resetTabStore, useTabStore } from "./tab-store"
import {
  __setDraftImageBackendForTests,
  createMemoryDraftImageBackend,
  saveDraftImages,
} from "@/lib/draft-images"
import { openContinueDraft } from "@/components/cowork/shared-session-view"
import {
  consumeContinuePrompt,
  forgetContinuePromptsInMemoryForTests,
  resetContinuePromptsForTests,
} from "@/lib/cowork/continue-handoff"
import type { AgentType, FolderDetail } from "@/lib/types"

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

const storeQueue = (draftTabId: string) =>
  localStorage.setItem(
    draftMessageQueueStorageKey(draftTabId),
    JSON.stringify([
      {
        id: "q1",
        draft: {
          blocks: [{ type: "text", text: "unsent" }],
          displayText: "unsent",
        },
        modeId: null,
        failure: "send",
      },
    ])
  )

const queued = (tabId: string) =>
  readStoredQueue(draftMessageQueueStorageKey(tabId))

beforeEach(() => {
  resetTabStore()
  resetAppWorkspaceStore()
  resetFolderTabsStore()
  resetClosedTabStackForTests()
  localStorage.clear()
  useAppWorkspaceStore.setState({ folders: [folder], allFolders: [folder] })
  useTabStore.setState({ tabsHydrated: true })
})

// #1235 第 7 行：「让我的智能体接着做」要的是一个空白草稿，排队区是空的。
describe("freshDraft", () => {
  it("does not reuse the group's draft whose queue holds an unsent message", () => {
    const old = useTabStore.getState().openNewConversationTab(1, "/demo")
    storeQueue(old.tabId)
    const fresh = useTabStore
      .getState()
      .openNewConversationTab(1, "/demo", { freshDraft: true })
    expect(fresh.tabId).not.toBe(old.tabId)
    expect(useTabStore.getState().activeTabId).toBe(fresh.tabId)
    expect(queued(fresh.tabId)).toEqual([])
    // 原来那个草稿和它的消息原样留着。
    expect(queued(old.tabId).map((i) => i.id)).toEqual(["q1"])
  })

  it("does not reuse a draft the user is typing in", () => {
    const old = useTabStore.getState().openNewConversationTab(1, "/demo")
    setLiveComposerContent(
      buildNewConversationDraftStorageKey(old.tabId),
      "composer-1",
      true
    )
    const fresh = useTabStore
      .getState()
      .openNewConversationTab(1, "/demo", { freshDraft: true })
    expect(fresh.tabId).not.toBe(old.tabId)
    setLiveComposerContent(
      buildNewConversationDraftStorageKey(old.tabId),
      "composer-1",
      false
    )
  })

  it("still reuses a blank draft", () => {
    const old = useTabStore.getState().openNewConversationTab(1, "/demo")
    const fresh = useTabStore
      .getState()
      .openNewConversationTab(1, "/demo", { freshDraft: true })
    expect(fresh.tabId).toBe(old.tabId)
  })

  it("does not claim a closed draft's parked queue (#1042)", () => {
    const old = useTabStore.getState().openNewConversationTab(1, "/demo")
    storeQueue(old.tabId)
    useTabStore.getState().openTab(1, 7, "claude_code", true)
    useTabStore.getState().closeTab(old.tabId)
    const fresh = useTabStore
      .getState()
      .openNewConversationTab(1, "/demo", { freshDraft: true })
    expect(queued(fresh.tabId)).toEqual([])
    // 寄存的那份留给之后普通的新建草稿。
    const next = useTabStore.getState().openNewConversationTab(1, "/demo")
    expect(queued(next.tabId).map((i) => i.id)).toEqual(["q1"])
  })

  it("chat mode: does not reuse a chat draft whose queue holds a message", () => {
    const old = useTabStore.getState().openChatModeTab()
    storeQueue(old.tabId)
    const fresh = useTabStore.getState().openChatModeTab({ freshDraft: true })
    expect(fresh.tabId).not.toBe(old.tabId)
    expect(queued(fresh.tabId)).toEqual([])
    expect(queued(old.tabId).map((i) => i.id)).toEqual(["q1"])
  })
})

// 第 2 次返工：「让我的智能体接着做」开出来的草稿用我当前标签的智能体，
// 复用的空白草稿原来是别的智能体也要改过来。
describe("openContinueDraft", () => {
  beforeEach(() => resetContinuePromptsForTests())

  it("no project open: re-points a reused blank chat draft to my current agent", () => {
    const chat = useTabStore
      .getState()
      .openChatModeTab({ forceAgent: "claude_code" })
    useTabStore.getState().openTab(1, 7, "gemini", true)
    useAppWorkspaceStore.setState({ activeFolderId: null })
    openContinueDraft("hello")
    const st = useTabStore.getState()
    const active = st.rawTabs.find((t) => t.id === st.activeTabId)
    expect(active?.id).toBe(chat.tabId)
    expect(active?.agentType).toBe("gemini")
    expect(
      consumeContinuePrompt(chat.tabId, { agentType: "gemini", folderId: 0 })
    ).toBe("hello")
  })

  it("project open: the draft runs on my current agent, not the folder default", () => {
    useAppWorkspaceStore.setState({
      folders: [{ ...folder, default_agent_type: "codex" } as FolderDetail],
      allFolders: [{ ...folder, default_agent_type: "codex" } as FolderDetail],
      activeFolderId: 1,
    })
    useTabStore.getState().openTab(1, 7, "gemini", true)
    openContinueDraft("hello")
    const st = useTabStore.getState()
    const active = st.rawTabs.find((t) => t.id === st.activeTabId)
    expect(active?.conversationId).toBeNull()
    expect(active?.agentType).toBe("gemini")
  })
})

// #1639：「接着做」另开的第二份草稿要在侧栏找得到。两份带字的草稿都列出来，
// 预览是草稿开头的字；刷新（重新读标签）以后两份都还在。
describe("listUnsentDrafts", () => {
  const typeDraft = (tabId: string, text: string) =>
    saveMessageInputDraftV2(buildNewConversationDraftStorageKey(tabId), {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    })

  it("lists every draft holding text, the fresh one too", () => {
    const old = useTabStore.getState().openNewConversationTab(1, "/demo")
    typeDraft(old.tabId, "草稿A")
    const fresh = useTabStore
      .getState()
      .openNewConversationTab(1, "/demo", { freshDraft: true })
    typeDraft(fresh.tabId, "接着做这件事 草稿B")
    useTabStore.getState().openTab(1, 7, "claude_code", true)

    const drafts = listUnsentDrafts(useTabStore.getState().rawTabs)
    expect(drafts).toEqual([
      { tabId: old.tabId, folderId: 1, isChat: false, preview: "草稿A" },
      {
        tabId: fresh.tabId,
        folderId: 1,
        isChat: false,
        preview: "接着做这件事 草稿B",
      },
    ])
    // 新建会话照旧回到原来那份，第二份不被它覆盖。
    const back = useTabStore.getState().openNewConversationTab(1, "/demo")
    expect(back.tabId).toBe(old.tabId)
    expect(listUnsentDrafts(useTabStore.getState().rawTabs)).toHaveLength(2)
  })

  // 第 2 次返工：没有字、只有没发的图片（输入框还挂着）或排队区里没发的消息，
  // 也算没发的内容，照样列一行，预览为空（侧栏只显示「未发送的草稿」）。
  it("lists a draft holding only images or queued messages, with no preview", () => {
    const withImage = useTabStore.getState().openNewConversationTab(1, "/demo")
    const imageKey = buildNewConversationDraftStorageKey(withImage.tabId)
    setLiveComposerContent(imageKey, "composer-1", true)
    const withQueue = useTabStore
      .getState()
      .openNewConversationTab(1, "/demo", { freshDraft: true })
    storeQueue(withQueue.tabId)
    try {
      expect(listUnsentDrafts(useTabStore.getState().rawTabs)).toEqual([
        { tabId: withImage.tabId, folderId: 1, isChat: false, preview: "" },
        { tabId: withQueue.tabId, folderId: 1, isChat: false, preview: "" },
      ])
    } finally {
      setLiveComposerContent(imageKey, "composer-1", false)
    }
  })

  // #2093：只贴了图片、没打字的草稿，刷新后输入框还没挂上（侧栏看不到它的
  // 图片附件），靠存在浏览器里的图片照样列一行。
  it("lists an image-only draft after a reload, before its composer mounts", async () => {
    const backend = createMemoryDraftImageBackend()
    __setDraftImageBackendForTests(backend)
    try {
      const draft = useTabStore.getState().openNewConversationTab(1, "/demo")
      await saveDraftImages(buildNewConversationDraftStorageKey(draft.tabId), [
        {
          id: "img-1",
          data: "aGk=",
          uri: null,
          name: "shot.png",
          mimeType: "image/png",
        },
      ])
      // 刷新：内存里的索引丢掉，存在浏览器里的留着；没有挂着的输入框。
      __setDraftImageBackendForTests(backend)
      expect(listUnsentDrafts(useTabStore.getState().rawTabs)).toEqual([
        { tabId: draft.tabId, folderId: 1, isChat: false, preview: "" },
      ])
    } finally {
      __setDraftImageBackendForTests(undefined)
    }
  })

  it("leaves blank drafts out", () => {
    useTabStore.getState().openNewConversationTab(1, "/demo")
    expect(listUnsentDrafts(useTabStore.getState().rawTabs)).toEqual([])
  })

  it("both drafts come back after a reload", async () => {
    vi.mocked(listOpenedTabs).mockResolvedValue({
      version: 1,
      items: [],
    } as never)
    useTabStore.setState({ tabsHydrated: false })
    useTabStore.getState().hydrate()
    await vi.waitFor(() =>
      expect(useTabStore.getState().tabsRestoring).toBe(false)
    )
    const old = useTabStore.getState().openNewConversationTab(1, "/demo")
    typeDraft(old.tabId, "草稿A")
    const fresh = useTabStore
      .getState()
      .openNewConversationTab(1, "/demo", { freshDraft: true })
    typeDraft(fresh.tabId, "草稿B")
    useTabStore.getState().runSaveEffect()

    resetTabStore()
    useTabStore.getState().hydrate()
    await vi.waitFor(() =>
      expect(useTabStore.getState().tabsRestoring).toBe(false)
    )
    expect(
      listUnsentDrafts(useTabStore.getState().rawTabs).map((d) => d.preview)
    ).toEqual(["草稿A", "草稿B"])
  })
})

// #1677：「接着做」的预填草稿不能被普通的「新建会话」带出来误发。
describe("untouched continue draft", () => {
  beforeEach(() => resetContinuePromptsForTests())

  const PROMPT = "请先读同事的会话 someone/1，然后在我这里接着做："

  /** 模拟会话面板把预填句取走、放进输入框并存下草稿。 */
  const seedComposer = (tabId: string, agentType: AgentType, text: string) => {
    const got = consumeContinuePrompt(tabId, { agentType, folderId: 1 })
    expect(got).toBe(text)
    saveMessageInputDraftV2(buildNewConversationDraftStorageKey(tabId), {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    })
  }

  const draftIds = () =>
    useTabStore
      .getState()
      .rawTabs.filter((t) => t.conversationId == null)
      .map((t) => t.id)

  const openContinue = (prompt: string) => {
    useAppWorkspaceStore.setState({ activeFolderId: 1 })
    openContinueDraft(prompt)
    const st = useTabStore.getState()
    const tab = st.rawTabs.find((t) => t.id === st.activeTabId)!
    seedComposer(tab.id, tab.agentType, prompt)
    return tab.id
  }

  it("new conversation skips a draft holding only the prefilled prompt and keeps it", () => {
    const continueId = openContinue(PROMPT)
    const next = useTabStore.getState().openNewConversationTab(1, "/demo")
    expect(next.tabId).not.toBe(continueId)
    expect(useTabStore.getState().activeTabId).toBe(next.tabId)
    // 预填草稿留在标签栏里。
    expect(draftIds()).toContain(continueId)
  })

  it("new conversation still reuses a continue draft the user has typed in", () => {
    const continueId = openContinue(PROMPT)
    saveMessageInputDraftV2(buildNewConversationDraftStorageKey(continueId), {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: PROMPT + "看看第 3 步" }],
        },
      ],
    })
    const next = useTabStore.getState().openNewConversationTab(1, "/demo")
    expect(next.tabId).toBe(continueId)
  })

  it("new conversation reuses a continue draft whose typing is still inside the save debounce", () => {
    const continueId = openContinue(PROMPT)
    const key = buildNewConversationDraftStorageKey(continueId)
    // 用户刚在预填句后面补了字，输入框的保存还在防抖里没写下去
    registerPendingDraftSave(key, "composer-1", () => {
      registerPendingDraftSave(key, "composer-1", null)
      saveMessageInputDraftV2(key, {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: PROMPT + "补的字" }],
          },
        ],
      })
    })
    const next = useTabStore.getState().openNewConversationTab(1, "/demo")
    expect(next.tabId).toBe(continueId)
  })

  it("new conversation reuses a continue draft the user attached an image to", () => {
    const continueId = openContinue(PROMPT)
    const key = buildNewConversationDraftStorageKey(continueId)
    // 文字还是原样的预填句，但输入框里另外加了一张图片（图片不存进草稿）
    setLiveComposerContent(key, "composer-1", true)
    setLiveComposerUnsavedAttachments(key, "composer-1", true)
    try {
      const next = useTabStore.getState().openNewConversationTab(1, "/demo")
      expect(next.tabId).toBe(continueId)
    } finally {
      setLiveComposerUnsavedAttachments(key, "composer-1", false)
      setLiveComposerContent(key, "composer-1", false)
    }
  })

  it("continue does not take over a prefilled draft the user attached an image to", () => {
    const first = openContinue(PROMPT)
    const key = buildNewConversationDraftStorageKey(first)
    setLiveComposerContent(key, "composer-1", true)
    setLiveComposerUnsavedAttachments(key, "composer-1", true)
    try {
      useAppWorkspaceStore.setState({ activeFolderId: 1 })
      openContinueDraft("第二句")
      const st = useTabStore.getState()
      expect(st.activeTabId).not.toBe(first)
      expect(draftIds()).toContain(first)
    } finally {
      setLiveComposerUnsavedAttachments(key, "composer-1", false)
      setLiveComposerContent(key, "composer-1", false)
    }
  })

  it("new conversation prefers a blank draft over one holding the user's text", () => {
    const typed = useTabStore.getState().openNewConversationTab(1, "/demo")
    saveMessageInputDraftV2(buildNewConversationDraftStorageKey(typed.tabId), {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "我的草稿" }] },
      ],
    })
    const blank = useTabStore
      .getState()
      .openNewConversationTab(1, "/demo", { freshDraft: true })
    expect(blank.tabId).not.toBe(typed.tabId)
    expect(draftIds()).toEqual([typed.tabId, blank.tabId])
    const next = useTabStore.getState().openNewConversationTab(1, "/demo")
    expect(next.tabId).toBe(blank.tabId)
    expect(draftIds()).toContain(typed.tabId)
  })

  it("#1793: a draft just emptied whose clear is still in the save debounce counts as blank", () => {
    const typed = useTabStore.getState().openNewConversationTab(1, "/demo")
    saveMessageInputDraftV2(buildNewConversationDraftStorageKey(typed.tabId), {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "我的草稿" }] },
      ],
    })
    const emptied = useTabStore
      .getState()
      .openNewConversationTab(1, "/demo", { freshDraft: true })
    expect(emptied.tabId).not.toBe(typed.tabId)
    const key = buildNewConversationDraftStorageKey(emptied.tabId)
    // 存下的还是删之前的「草稿A」，用户已经把字删光，清空这次保存还在防抖里
    saveMessageInputDraftV2(key, {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "草稿A" }] },
      ],
    })
    registerPendingDraftSave(key, "composer-1", () => {
      registerPendingDraftSave(key, "composer-1", null)
      clearMessageInputDraftV2(key)
    })
    const next = useTabStore.getState().openNewConversationTab(1, "/demo")
    expect(next.tabId).toBe(emptied.tabId)
    expect(loadMessageInputDraftV2(key)).toBeNull()
  })

  it("#1793: switching away from a just-emptied draft lands the pending clear at once", () => {
    useTabStore.getState().openTab(1, 7, "claude_code" as AgentType, true)
    const conversationTabId = useTabStore.getState().activeTabId!
    const draft = useTabStore.getState().openNewConversationTab(1, "/demo")
    expect(useTabStore.getState().activeTabId).toBe(draft.tabId)
    const key = buildNewConversationDraftStorageKey(draft.tabId)
    saveMessageInputDraftV2(key, {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "草稿A" }] },
      ],
    })
    registerPendingDraftSave(key, "composer-1", () => {
      registerPendingDraftSave(key, "composer-1", null)
      clearMessageInputDraftV2(key)
    })
    // 删光后立刻点另一个会话：不等 300 毫秒防抖，缓存里就该是清空后的
    useTabStore.getState().switchTab(conversationTabId)
    expect(useTabStore.getState().activeTabId).toBe(conversationTabId)
    expect(loadMessageInputDraftV2(key)).toBeNull()
  })

  it("a replacement draft inheriting the prefilled text is still skipped by new conversation", () => {
    const continueId = openContinue(PROMPT)
    expect(draftIds()).toEqual([continueId])
    useTabStore.getState().closeTab(continueId)
    const st = useTabStore.getState()
    expect(st.rawTabs).toHaveLength(1)
    const replacementId = st.rawTabs[0].id
    expect(replacementId).not.toBe(continueId)
    const next = useTabStore.getState().openNewConversationTab(1, "/demo")
    expect(next.tabId).not.toBe(replacementId)
    expect(draftIds()).toContain(replacementId)
  })

  it("new conversation still skips the prefilled draft after a reload", () => {
    const continueId = openContinue(PROMPT)
    // 刷新或重启：内存里的记录没了，草稿文字和标签从存储里恢复
    forgetContinuePromptsInMemoryForTests()
    const next = useTabStore.getState().openNewConversationTab(1, "/demo")
    expect(next.tabId).not.toBe(continueId)
    expect(draftIds()).toContain(continueId)
  })

  // 升级前存下的预填草稿：只有文字和标签，没有预填记录
  const LEGACY_PROMPT =
    "请先用 cowork-context team-read 读同事甲的会话 member-x/1，弄清 TA 做到哪了、还剩什么，然后在我这里接着做："
  const legacyDraft = (text: string) => {
    const tab = useTabStore
      .getState()
      .openNewConversationTab(1, "/demo", { freshDraft: true })
    saveMessageInputDraftV2(buildNewConversationDraftStorageKey(tab.tabId), {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    })
    return tab.tabId
  }

  it("new conversation skips a prefilled draft saved before the upgrade", () => {
    const legacyId = legacyDraft(LEGACY_PROMPT)
    const next = useTabStore.getState().openNewConversationTab(1, "/demo")
    expect(next.tabId).not.toBe(legacyId)
    expect(draftIds()).toContain(legacyId)
  })

  it("new conversation reuses a pre-upgrade prefilled draft the user typed after", () => {
    const legacyId = legacyDraft(LEGACY_PROMPT + "看看第 3 步")
    const next = useTabStore.getState().openNewConversationTab(1, "/demo")
    expect(next.tabId).toBe(legacyId)
  })

  it("continue takes over a prefilled draft saved before the upgrade", () => {
    const legacyId = legacyDraft(LEGACY_PROMPT)
    useAppWorkspaceStore.setState({ activeFolderId: 1 })
    openContinueDraft("第二句")
    const st = useTabStore.getState()
    expect(st.activeTabId).toBe(legacyId)
    expect(draftIds()).toEqual([legacyId])
  })

  it("clicking continue twice leaves one prefilled draft holding the second prompt", () => {
    const first = openContinue(PROMPT)
    useAppWorkspaceStore.setState({ activeFolderId: 1 })
    openContinueDraft("第二句")
    const st = useTabStore.getState()
    expect(st.activeTabId).toBe(first)
    expect(draftIds()).toEqual([first])
    const agentType = st.rawTabs.find((t) => t.id === first)!.agentType
    expect(consumeContinuePrompt(first, { agentType, folderId: 1 })).toBe(
      "第二句"
    )
  })
})

// #3359：用户点「新建会话」（项目行、Ctrl+T、侧栏顶部）时，分组里已有的草稿
// 带着字就另开一份空白的，两份都列在侧栏；空白的草稿照旧复用。
describe("newBlankDraft", () => {
  const typeDraft = (tabId: string, text: string) =>
    saveMessageInputDraftV2(buildNewConversationDraftStorageKey(tabId), {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    })

  it("opens a second blank draft beside one holding text", () => {
    const first = useTabStore
      .getState()
      .openNewConversationTab(1, "/demo", { newBlankDraft: true })
    typeDraft(first.tabId, "草稿甲：帮我看看 README 里")
    useTabStore.getState().openTab(1, 7, "claude_code", true)

    const second = useTabStore
      .getState()
      .openNewConversationTab(1, "/demo", { newBlankDraft: true })
    expect(second.tabId).not.toBe(first.tabId)
    expect(useTabStore.getState().activeTabId).toBe(second.tabId)
    expect(
      loadMessageInputDraftV2(buildNewConversationDraftStorageKey(second.tabId))
    ).toBeNull()
    typeDraft(second.tabId, "草稿乙")
    useTabStore.getState().openTab(1, 7, "claude_code", true)

    expect(
      listUnsentDrafts(useTabStore.getState().rawTabs).map((d) => [
        d.tabId,
        d.preview,
      ])
    ).toEqual([
      [first.tabId, "草稿甲：帮我看看 README 里"],
      [second.tabId, "草稿乙"],
    ])
  })

  it("does not reuse a draft whose queue holds an unsent message", () => {
    const old = useTabStore.getState().openNewConversationTab(1, "/demo")
    storeQueue(old.tabId)
    const next = useTabStore
      .getState()
      .openNewConversationTab(1, "/demo", { newBlankDraft: true })
    expect(next.tabId).not.toBe(old.tabId)
    expect(queued(old.tabId).map((i) => i.id)).toEqual(["q1"])
  })

  it("still reuses a blank draft", () => {
    const typed = useTabStore.getState().openNewConversationTab(1, "/demo")
    typeDraft(typed.tabId, "我的草稿")
    const blank = useTabStore
      .getState()
      .openNewConversationTab(1, "/demo", { newBlankDraft: true })
    const again = useTabStore
      .getState()
      .openNewConversationTab(1, "/demo", { newBlankDraft: true })
    expect(again.tabId).toBe(blank.tabId)
    expect(
      useTabStore
        .getState()
        .rawTabs.filter((t) => t.conversationId == null)
        .map((t) => t.id)
    ).toEqual([typed.tabId, blank.tabId])
  })
})
