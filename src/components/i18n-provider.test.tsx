import { act, render, screen, waitFor } from "@testing-library/react"
import { useLocale } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { SystemLanguageSettings } from "@/lib/types"

const api = vi.hoisted(() => ({
  getSystemLanguageSettings: vi.fn<() => Promise<SystemLanguageSettings>>(),
}))
vi.mock("@/lib/api", () => api)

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
