import { act, render, screen, waitFor } from "@testing-library/react"
import { useLocale } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { SystemLanguageSettings } from "@/lib/types"

const api = vi.hoisted(() => ({
  getSystemLanguageSettings: vi.fn<() => Promise<SystemLanguageSettings>>(),
}))
vi.mock("@/lib/api", () => api)

// 语言包：默认走真的实现，个别测试改成失败或一直不返回
const i18nMessages = vi.hoisted(() => ({
  getMessagesForLocale: vi.fn(),
}))
vi.mock("@/i18n/messages", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/i18n/messages")>()
  i18nMessages.getMessagesForLocale.mockImplementation(
    actual.getMessagesForLocale
  )
  return {
    ...actual,
    getMessagesForLocale: i18nMessages.getMessagesForLocale,
  }
})

// 网页连接「就绪」的回调：测试里手动触发，模拟断网后重新连上
const platform = vi.hoisted(() => {
  const readyCallbacks = new Set<() => void>()
  return {
    readyCallbacks,
    onTransportReady: vi.fn((cb: () => void) => {
      readyCallbacks.add(cb)
      return () => {
        readyCallbacks.delete(cb)
      }
    }),
  }
})
vi.mock("@/lib/platform", () => ({
  onTransportReady: platform.onTransportReady,
}))

// 桩在最底层的 invoke 上：所有桌面命令都从这里出去
const core = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: unknown) => Promise<void>>(() =>
    Promise.resolve()
  ),
}))
vi.mock("@tauri-apps/api/core", () => core)
// 先把 @/lib/tauri 载进缓存，组件里的动态 import 才能在 settle 之内跑完
await import("@/lib/tauri")

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { AppI18nProvider } from "./i18n-provider"
import { LANGUAGE_SETTINGS_STORAGE_KEY } from "@/lib/i18n"
import * as actualMessages from "@/i18n/messages"

function renderTabs() {
  render(
    <AppI18nProvider>
      <Tabs defaultValue="one">
        <TabsList>
          <TabsTrigger value="one">One</TabsTrigger>
        </TabsList>
        <TabsContent value="one">Body</TabsContent>
      </Tabs>
    </AppI18nProvider>
  )
}

const tabsRoot = () => screen.getByText("Body").closest('[data-slot="tabs"]')

describe("AppI18nProvider direction", () => {
  afterEach(() => {
    document.documentElement.dir = ""
    window.localStorage.clear()
  })

  // Radix components read their direction from context, not from the page:
  // without a provider a Tabs root stamps `dir="ltr"` on itself, and
  // everything inside it — switches, rows, menus — stays left-to-right in an
  // Arabic window whose page is right-to-left.
  it("hands Radix components the page's right-to-left direction", async () => {
    api.getSystemLanguageSettings.mockResolvedValue({
      mode: "manual",
      language: "ar",
    })
    renderTabs()
    await waitFor(() => expect(tabsRoot()).toHaveAttribute("dir", "rtl"))
    expect(document.documentElement.dir).toBe("rtl")
  })

  it("keeps them left-to-right otherwise", async () => {
    api.getSystemLanguageSettings.mockResolvedValue({
      mode: "manual",
      language: "en",
    })
    renderTabs()
    await waitFor(() => expect(tabsRoot()).toHaveAttribute("dir", "ltr"))
    expect(document.documentElement.dir).toBe("ltr")
  })
})

// iOS 壳也注入 __TAURI_INTERNALS__，但按网页版运行：不去刷新托盘语言（#1342）
describe("AppI18nProvider tray locale", () => {
  type ShellWindow = Window & {
    __TAURI_INTERNALS__?: unknown
    __CODEG_SHELL__?: string
  }
  const w = window as ShellWindow

  afterEach(() => {
    delete w.__TAURI_INTERNALS__
    delete w.__CODEG_SHELL__
    core.invoke.mockClear()
    window.localStorage.clear()
  })

  const settle = () => new Promise((r) => setTimeout(r, 50))

  it("does not push the locale to the tray inside the iOS shell", async () => {
    w.__TAURI_INTERNALS__ = {}
    w.__CODEG_SHELL__ = "ios"
    api.getSystemLanguageSettings.mockResolvedValue({
      mode: "manual",
      language: "ja",
    })
    renderTabs()
    await waitFor(() => expect(screen.getByText("Body")).toBeInTheDocument())
    await settle()
    expect(core.invoke).not.toHaveBeenCalled()
  })

  it("still pushes it in the desktop app", async () => {
    w.__TAURI_INTERNALS__ = {}
    api.getSystemLanguageSettings.mockResolvedValue({
      mode: "manual",
      language: "ja",
    })
    renderTabs()
    await waitFor(() =>
      expect(core.invoke).toHaveBeenCalledWith("set_tray_locale", {
        locale: "ja",
      })
    )
  })
})

// #2161：没网时打开或刷新页面，界面不回落英文
describe("AppI18nProvider offline startup", () => {
  afterEach(() => {
    window.localStorage.clear()
    platform.readyCallbacks.clear()
    api.getSystemLanguageSettings.mockReset()
  })

  // 每次子组件渲染时记下当时的语言，用来确认首屏不是英文
  function renderLocaleProbe() {
    const seen: string[] = []
    function Probe() {
      const locale = useLocale()
      seen.push(locale)
      return <div data-testid="locale">{locale}</div>
    }
    render(
      <AppI18nProvider>
        <Probe />
      </AppI18nProvider>
    )
    return seen
  }

  function storeLocal(settings: SystemLanguageSettings) {
    window.localStorage.setItem(
      LANGUAGE_SETTINGS_STORAGE_KEY,
      JSON.stringify(settings)
    )
  }

  it("uses the stored Chinese copy on first paint when the backend is unreachable", async () => {
    storeLocal({ mode: "manual", language: "zh_cn" })
    api.getSystemLanguageSettings.mockRejectedValue(new Error("offline"))
    const seen = renderLocaleProbe()
    await waitFor(() =>
      expect(screen.getByTestId("locale")).toHaveTextContent("zh-CN")
    )
    expect(seen[0]).toBe("zh-CN")
    expect(seen).not.toContain("en")
  })

  it("switches to the backend's language once it answers", async () => {
    storeLocal({ mode: "manual", language: "zh_cn" })
    api.getSystemLanguageSettings.mockResolvedValue({
      mode: "manual",
      language: "en",
    })
    renderLocaleProbe()
    await waitFor(() =>
      expect(screen.getByTestId("locale")).toHaveTextContent("en")
    )
    expect(
      JSON.parse(
        window.localStorage.getItem(LANGUAGE_SETTINGS_STORAGE_KEY) ?? "null"
      )
    ).toEqual({ mode: "manual", language: "en" })
  })

  it("fetches again after reconnecting when the first fetch failed", async () => {
    api.getSystemLanguageSettings.mockRejectedValueOnce(new Error("offline"))
    renderLocaleProbe()
    await waitFor(() =>
      expect(screen.getByTestId("locale")).toHaveTextContent("en")
    )
    expect(api.getSystemLanguageSettings).toHaveBeenCalledTimes(1)

    api.getSystemLanguageSettings.mockResolvedValue({
      mode: "manual",
      language: "ja",
    })
    await act(async () => {
      for (const cb of platform.readyCallbacks) cb()
    })
    await waitFor(() =>
      expect(screen.getByTestId("locale")).toHaveTextContent("ja")
    )
    expect(api.getSystemLanguageSettings).toHaveBeenCalledTimes(2)

    // 已经取到了：之后每次重连不再重复取
    await act(async () => {
      for (const cb of platform.readyCallbacks) cb()
    })
    expect(api.getSystemLanguageSettings).toHaveBeenCalledTimes(2)
  })

  it("ignores a malformed stored copy", async () => {
    window.localStorage.setItem(LANGUAGE_SETTINGS_STORAGE_KEY, "{not json")
    api.getSystemLanguageSettings.mockRejectedValue(new Error("offline"))
    renderLocaleProbe()
    await waitFor(() =>
      expect(screen.getByTestId("locale")).toHaveTextContent("en")
    )
  })
})

// #2235：加载画面有上限，连不上服务器时不一直转圈
describe("AppI18nProvider boot deadline", () => {
  const realGetMessages =
    i18nMessages.getMessagesForLocale.getMockImplementation()!
  const never = <T,>() => new Promise<T>(() => {})
  const languagesSpy = () => vi.spyOn(window.navigator, "languages", "get")

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    window.localStorage.clear()
    platform.readyCallbacks.clear()
    api.getSystemLanguageSettings.mockReset()
    i18nMessages.getMessagesForLocale.mockReset()
    i18nMessages.getMessagesForLocale.mockImplementation(realGetMessages)
  })

  const zhMessages = { probe: { text: "中文" } }
  const jaMessages = { probe: { text: "日本語" } }

  function renderProbe() {
    function Probe() {
      const locale = useLocale()
      return <div data-testid="locale">{locale}</div>
    }
    return render(
      <AppI18nProvider>
        <Probe />
      </AppI18nProvider>
    )
  }

  function storeLocal(settings: SystemLanguageSettings) {
    window.localStorage.setItem(
      LANGUAGE_SETTINGS_STORAGE_KEY,
      JSON.stringify(settings)
    )
  }

  const flush = async () => {
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
  }
  const bootScreen = () => document.querySelector('[data-codeg-boot="loading"]')

  it("does not wait for the backend when a stored copy exists", async () => {
    storeLocal({ mode: "manual", language: "zh_cn" })
    let answer: (s: SystemLanguageSettings) => void = () => {}
    api.getSystemLanguageSettings.mockReturnValue(
      new Promise((r) => {
        answer = r
      })
    )
    i18nMessages.getMessagesForLocale.mockImplementation(async (l) =>
      l === "zh_cn" ? zhMessages : actualMessages.getFallbackMessages()
    )
    renderProbe()
    await waitFor(() =>
      expect(screen.getByTestId("locale")).toHaveTextContent("zh-CN")
    )

    // 后端后来返回了不同的设置：照旧以后端为准
    await act(async () => {
      answer({ mode: "manual", language: "en" })
    })
    await waitFor(() =>
      expect(screen.getByTestId("locale")).toHaveTextContent("en")
    )
  })

  it("waits at most 3 seconds for the backend without a stored copy", async () => {
    vi.useFakeTimers()
    languagesSpy().mockReturnValue(["ja-JP"])
    let answer: (s: SystemLanguageSettings) => void = () => {}
    api.getSystemLanguageSettings.mockReturnValue(
      new Promise((r) => {
        answer = r
      })
    )
    i18nMessages.getMessagesForLocale.mockImplementation(async (l) =>
      l === "ja" ? jaMessages : l === "zh_cn" ? zhMessages : {}
    )
    renderProbe()
    await flush()
    await act(async () => {
      vi.advanceTimersByTime(2999)
    })
    await flush()
    expect(screen.queryByTestId("locale")).toBeNull()
    expect(bootScreen()).not.toBeNull()

    await act(async () => {
      vi.advanceTimersByTime(1)
    })
    await flush()
    // 没存过、后端没回：按系统语言（resolveAppLocale 的 system 规则）
    expect(screen.getByTestId("locale")).toHaveTextContent("ja")

    // 请求后来返回了：照旧应用
    await act(async () => {
      answer({ mode: "manual", language: "zh_cn" })
    })
    await flush()
    expect(screen.getByTestId("locale")).toHaveTextContent("zh-CN")
  })

  it("enters with English when the locale messages fail, and retries once connected", async () => {
    storeLocal({ mode: "manual", language: "zh_cn" })
    api.getSystemLanguageSettings.mockRejectedValue(new Error("offline"))
    i18nMessages.getMessagesForLocale.mockRejectedValueOnce(
      new Error("chunk load failed")
    )
    renderProbe()
    await waitFor(() =>
      expect(screen.getByTestId("locale")).toHaveTextContent("en")
    )
    expect(i18nMessages.getMessagesForLocale).toHaveBeenCalledTimes(1)

    i18nMessages.getMessagesForLocale.mockResolvedValue(zhMessages)
    await act(async () => {
      for (const cb of platform.readyCallbacks) cb()
    })
    await waitFor(() =>
      expect(screen.getByTestId("locale")).toHaveTextContent("zh-CN")
    )
    expect(i18nMessages.getMessagesForLocale).toHaveBeenLastCalledWith("zh_cn")
  })

  it("enters with English after 3 seconds when the locale messages hang", async () => {
    vi.useFakeTimers()
    storeLocal({ mode: "manual", language: "zh_cn" })
    api.getSystemLanguageSettings.mockReturnValue(never())
    let deliver: (m: typeof zhMessages) => void = () => {}
    i18nMessages.getMessagesForLocale.mockReturnValue(
      new Promise((r) => {
        deliver = r
      })
    )
    renderProbe()
    await flush()
    await act(async () => {
      vi.advanceTimersByTime(2999)
    })
    await flush()
    expect(screen.queryByTestId("locale")).toBeNull()

    await act(async () => {
      vi.advanceTimersByTime(1)
    })
    await flush()
    expect(screen.getByTestId("locale")).toHaveTextContent("en")

    await act(async () => {
      deliver(zhMessages)
    })
    await flush()
    expect(screen.getByTestId("locale")).toHaveTextContent("zh-CN")
  })
})
