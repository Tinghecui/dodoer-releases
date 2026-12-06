import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const desktop = vi.hoisted(() => ({
  desktop: false,
  remote: false,
  openUrl: vi.fn(),
}))
vi.mock("@/lib/platform", () => ({
  isDesktop: () => desktop.desktop,
  isRemoteDesktopWindow: () => desktop.remote,
  openUrl: desktop.openUrl,
}))
vi.mock("@/lib/transport", () => ({
  getServerBaseUrl: () => "https://james.example.com",
}))

import {
  COWORK_ACCOUNT_URL,
  COWORK_DESKTOP_LINK_URL,
  COWORK_LOGOUT_URL,
  COWORK_SHELL_LAUNCHER_URL,
  coworkCanOpenInDesktop,
  coworkCanSwitchServer,
  coworkCanSignOut,
  coworkSignOut,
  openCoworkAccount,
  openCoworkInDesktop,
  switchCoworkServer,
} from "@/lib/cowork/account"

describe("cowork account navigation", () => {
  const assign = vi.fn()
  const original = window.location

  beforeEach(() => {
    assign.mockReset()
    desktop.desktop = false
    desktop.remote = false
    desktop.openUrl.mockReset()
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...original, assign },
    })
  })
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__CODEG_SHELL__
    vi.unstubAllGlobals()
    Object.defineProperty(window, "location", {
      configurable: true,
      value: original,
    })
  })

  it("uses the same-origin portal paths", () => {
    expect(COWORK_ACCOUNT_URL).toBe("/_cowork/account")
    expect(COWORK_LOGOUT_URL).toBe("/_cowork/logout")
  })

  it("opens the account page", () => {
    openCoworkAccount()
    expect(assign).toHaveBeenCalledWith("/_cowork/account")
  })

  it("opens the account page in the browser from a remote desktop window", () => {
    desktop.remote = true
    openCoworkAccount()
    expect(assign).not.toHaveBeenCalled()
    expect(desktop.openUrl).toHaveBeenCalledWith(
      "https://james.example.com/_cowork/account"
    )
    expect(coworkCanSignOut()).toBe(false)
  })

  // #2161：退出登录清掉这台设备上这个服务器的离线缓存。页面马上跳走，异步的
  // 删除不一定做完，所以同步打的标记也要让下次打开时读不到旧内容。
  it("wipes this server's offline cache on sign-out", async () => {
    const cache = await import("@/lib/offline-cache")
    const backend = cache.createMemoryOfflineCacheBackend()
    cache.__setOfflineCacheForTests({
      backend,
      scope: "https://james.example.com",
    })
    try {
      await cache.saveConversationListToCache([])
      expect(backend.dump().size).toBe(1)
      await coworkSignOut()
      expect(assign).toHaveBeenCalledWith("/_cowork/logout")
      expect(await cache.loadConversationListFromCache()).toBeNull()
      expect(backend.dump().size).toBe(0)
    } finally {
      cache.__setOfflineCacheForTests({ backend: null })
      localStorage.clear()
    }
  })

  // #2660：页面一跳走，没做完的 IndexedDB 删除就被浏览器中止了，所以要清完
  // 才跳转。
  it("waits for the offline cache to be wiped before leaving", async () => {
    const cache = await import("@/lib/offline-cache")
    const backend = cache.createMemoryOfflineCacheBackend()
    const realDelete = backend.delete
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    backend.delete = async (keys) => {
      await gate
      await realDelete(keys)
    }
    cache.__setOfflineCacheForTests({
      backend,
      scope: "https://james.example.com",
    })
    try {
      await cache.saveConversationListToCache([])
      const done = coworkSignOut()
      await new Promise((r) => setTimeout(r, 20))
      expect(assign).not.toHaveBeenCalled()
      release()
      await done
      expect(backend.dump().size).toBe(0)
      expect(assign).toHaveBeenCalledWith("/_cowork/logout")
    } finally {
      cache.__setOfflineCacheForTests({ backend: null })
      localStorage.clear()
    }
  })

  it("still leaves when wiping the offline cache hangs", async () => {
    const cache = await import("@/lib/offline-cache")
    const backend = cache.createMemoryOfflineCacheBackend()
    backend.delete = () => new Promise<void>(() => {})
    cache.__setOfflineCacheForTests({
      backend,
      scope: "https://james.example.com",
    })
    vi.useFakeTimers()
    try {
      await cache.saveConversationListToCache([])
      const done = coworkSignOut()
      await vi.advanceTimersByTimeAsync(3000)
      await done
      expect(assign).toHaveBeenCalledWith("/_cowork/logout")
      // 标记还在：下次打开这个页面时照样先清。
      expect(localStorage.getItem("codeg.offline_cache_purge")).toBe("1")
    } finally {
      vi.useRealTimers()
      cache.__setOfflineCacheForTests({ backend: null })
      localStorage.clear()
    }
  })

  // #2660（定了）：标签、已读记录、项目路径一起清；没发出的草稿和主题、布局
  // 这类偏好保留。
  it("forgets tabs, read marks and project paths but keeps drafts and preferences", async () => {
    const tabGroups = {
      layout: { type: "leaf", id: "g1" },
      assignments: { "conv-1-claude_code-7": "g1" },
      selection: { g1: "conv-1-claude_code-7" },
      tileByGroup: { g1: false },
      drafts: [
        {
          id: "draft-a",
          group: "g1",
          index: 1,
          folderId: 1,
          workingDir: "/srv/demo",
        },
      ],
      activeDraft: null,
      activeConversation: "conv-1-claude_code-7",
      unsyncedConversations: [
        { folderId: 1, agentType: "claude_code", conversationId: 8, index: 0 },
      ],
      views: { "scope:1": { layout: { type: "leaf", id: "g1" } } },
      activeScope: 1,
    }
    localStorage.setItem("workspace:tab-groups:v1", JSON.stringify(tabGroups))
    localStorage.setItem("jenny:conversation-seen:v1:local", "{}")
    localStorage.setItem("workspace:file-tabs:v2:srv:1", "[]")
    localStorage.setItem("browser:tabs:main", "[]")
    localStorage.setItem("codeg:gitlog:selection:/srv/demo", "{}")
    localStorage.setItem("codeg:gitlog:recent-authors:/srv/demo", "[]")
    localStorage.setItem('codeg:advertised-commands:["a","/srv/demo"]', "[]")
    localStorage.setItem("codeg:last-active-context:v1", "{}")
    localStorage.setItem("jenny:mindmap-project:v1", "1")
    localStorage.setItem("lastCmd:1", "3")
    sessionStorage.setItem("codeg:terminal-session:v1", "{}")
    // 要留的
    localStorage.setItem("codeg:message-input-draft:v2:draft-a", "hello")
    localStorage.setItem("workspace:left-sidebar", "open")
    localStorage.setItem("theme-color", "blue")
    try {
      await coworkSignOut()
      for (const key of [
        "jenny:conversation-seen:v1:local",
        "workspace:file-tabs:v2:srv:1",
        "browser:tabs:main",
        "codeg:gitlog:selection:/srv/demo",
        "codeg:gitlog:recent-authors:/srv/demo",
        'codeg:advertised-commands:["a","/srv/demo"]',
        "codeg:last-active-context:v1",
        "jenny:mindmap-project:v1",
        "lastCmd:1",
      ]) {
        expect(localStorage.getItem(key), key).toBeNull()
      }
      expect(sessionStorage.getItem("codeg:terminal-session:v1")).toBeNull()
      expect(localStorage.getItem("codeg:message-input-draft:v2:draft-a")).toBe(
        "hello"
      )
      expect(localStorage.getItem("workspace:left-sidebar")).toBe("open")
      expect(localStorage.getItem("theme-color")).toBe("blue")
      // 标签组记录只留草稿标签（不然下次登录时草稿文字会被当成孤儿扫掉）
      const kept = JSON.parse(
        localStorage.getItem("workspace:tab-groups:v1") ?? "null"
      ) as Record<string, unknown>
      expect(kept.drafts).toEqual(tabGroups.drafts)
      expect(kept.layout).toEqual(tabGroups.layout)
      expect(JSON.stringify(kept)).not.toContain("conv-1-claude_code-7")
      expect(kept.unsyncedConversations).toBeUndefined()
      expect(kept.views).toBeUndefined()
      expect(assign).toHaveBeenCalledWith("/_cowork/logout")
    } finally {
      localStorage.clear()
      sessionStorage.clear()
    }
  })

  it("clears the token before signing out", async () => {
    expect(coworkCanSignOut()).toBe(true)
    localStorage.setItem("codeg_token", "cowork-sso")
    await coworkSignOut()
    expect(localStorage.getItem("codeg_token")).toBeNull()
    expect(assign).toHaveBeenCalledWith("/_cowork/logout")
  })

  // #2064：壳带凭证接口时先让手机忘记这一台，不管成没成功再照旧退出。
  describe("with the iOS shell's credential API", () => {
    const win = window as unknown as Record<string, unknown>
    const post = vi.fn<(request: Record<string, unknown>) => Promise<unknown>>()
    beforeEach(() => {
      post.mockReset()
      win.__CODEG_SHELL__ = "ios"
      win.__CODEG_SHELL_SERVERS__ = 1
      win.__CODEG_SHELL_CREDENTIALS__ = 1
      win.webkit = { messageHandlers: { coteamShell: { postMessage: post } } }
    })
    afterEach(() => {
      delete win.__CODEG_SHELL_SERVERS__
      delete win.__CODEG_SHELL_CREDENTIALS__
      delete win.webkit
    })

    it("forgets the current server's credential before signing out", async () => {
      post.mockImplementation(async (request) =>
        request.op === "list"
          ? { servers: [], current: "https://alpha.example.test" }
          : { ok: true }
      )
      localStorage.setItem("codeg_token", "cwdev_x")
      await coworkSignOut()
      expect(post).toHaveBeenCalledWith({
        op: "clearCredential",
        url: "https://alpha.example.test",
      })
      const clearAt = post.mock.calls.findIndex(
        (c) => c[0].op === "clearCredential"
      )
      expect(post.mock.invocationCallOrder[clearAt]).toBeLessThan(
        assign.mock.invocationCallOrder[0]
      )
      expect(localStorage.getItem("codeg_token")).toBeNull()
      expect(assign).toHaveBeenCalledWith("/_cowork/logout")
    })

    it("still signs out when the shell fails", async () => {
      post.mockImplementation(async (request) =>
        request.op === "list"
          ? { servers: [], current: "https://alpha.example.test" }
          : { ok: false, error: "notFound" }
      )
      await coworkSignOut()
      expect(assign).toHaveBeenCalledWith("/_cowork/logout")
      post.mockRejectedValue(new Error("boom"))
      assign.mockReset()
      await coworkSignOut()
      expect(assign).toHaveBeenCalledWith("/_cowork/logout")
    })

    it("sends nothing to a shell without the credential API", async () => {
      delete win.__CODEG_SHELL_CREDENTIALS__
      await coworkSignOut()
      expect(assign).toHaveBeenCalledWith("/_cowork/logout")
      expect(post).not.toHaveBeenCalled()
    })
  })

  it("offers the desktop app only in the browser", () => {
    expect(coworkCanOpenInDesktop()).toBe(true)
    desktop.desktop = true
    desktop.remote = true
    expect(coworkCanOpenInDesktop()).toBe(false)
  })

  it("does not offer the desktop app inside the iOS shell", () => {
    // 壳里按网页版运行（isDesktop() 为 false），但 iPhone 上没有桌面应用接 codeg:// 链接。
    ;(window as unknown as Record<string, unknown>).__CODEG_SHELL__ = "ios"
    expect(coworkCanOpenInDesktop()).toBe(false)
  })

  it("asks the portal for a one-time desktop link and follows it", async () => {
    const link =
      "codeg://cowork/connect?url=https%3A%2F%2Fjames.example.com&code=abc"
    const fetch = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ link }), { status: 200 })
      )
    vi.stubGlobal("fetch", fetch)
    await openCoworkInDesktop()
    expect(fetch).toHaveBeenCalledWith(
      COWORK_DESKTOP_LINK_URL,
      expect.objectContaining({ method: "POST", credentials: "same-origin" })
    )
    expect(COWORK_DESKTOP_LINK_URL).toBe("/_cowork/desktop-link")
    expect(assign).toHaveBeenCalledWith(link)
  })

  it("rejects with the portal's message, and never follows a foreign link", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: { code: "invalid", message: "你的工作环境是 Paseo" },
          }),
          { status: 400 }
        )
      )
    )
    await expect(openCoworkInDesktop()).rejects.toThrow("你的工作环境是 Paseo")

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("<html>", { status: 404 }))
    )
    await expect(openCoworkInDesktop()).rejects.toThrow("HTTP 404")

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ link: "https://evil.example/" }), {
          status: 200,
        })
      )
    )
    await expect(openCoworkInDesktop()).rejects.toThrow()
    expect(assign).not.toHaveBeenCalled()
  })

  it("offers switching servers only inside the iOS shell", () => {
    expect(coworkCanSwitchServer()).toBe(false)
    ;(window as unknown as Record<string, unknown>).__CODEG_SHELL__ = "android"
    expect(coworkCanSwitchServer()).toBe(false)
    ;(window as unknown as Record<string, unknown>).__CODEG_SHELL__ = "ios"
    expect(coworkCanSwitchServer()).toBe(true)
  })

  it("switches servers through the shell's fixed back-to-launcher address", () => {
    // 和壳的导航规则拦的地址一致（mobile/ios-shell/src/navigation.rs）。
    expect(COWORK_SHELL_LAUNCHER_URL).toBe(
      "https://coteam-shell.invalid/launcher"
    )
    switchCoworkServer()
    expect(assign).toHaveBeenCalledWith("https://coteam-shell.invalid/launcher")
  })
})
