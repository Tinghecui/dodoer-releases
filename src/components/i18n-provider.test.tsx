import { render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { SystemLanguageSettings } from "@/lib/types"

const api = vi.hoisted(() => ({
  getSystemLanguageSettings: vi.fn<() => Promise<SystemLanguageSettings>>(),
}))
vi.mock("@/lib/api", () => api)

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
