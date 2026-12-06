import type React from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// Controllable stand-in for the connection store. `vi.hoisted` guarantees the
// shared object exists before the hoisted `vi.mock` factory runs.
const store = vi.hoisted(() => {
  type State =
    | "connected"
    | "reconnecting"
    | "unauthorized"
    | "proxyUnauthorized"
  let state: State = "connected"
  const listeners = new Set<() => void>()
  return {
    getState: () => state,
    setState: (s: State) => {
      state = s
      for (const l of listeners) l()
    },
    subscribe: (cb: () => void) => {
      listeners.add(cb)
      return () => {
        listeners.delete(cb)
      }
    },
    reset: () => {
      state = "connected"
      listeners.clear()
    },
    reconnectWebNow: vi.fn(),
    // Stands in for WebTransport.noteNetworkLost: only a live link drops.
    noteWebNetworkLost: vi.fn(() => {
      if (state !== "connected") return
      state = "reconnecting"
      for (const l of listeners) l()
    }),
    redirectToCodegLogin: vi.fn(),
    reloadThroughPortalLogin: vi.fn(),
    pathname: "/workspace",
    // #2462：门户模式的三个条件（Cowork 构建、服务器有门户、不是 iOS 壳）
    coworkBuild: true,
    iosShell: false,
    coworkInfo: null as { portal: boolean } | null,
  }
})

vi.mock("next/navigation", () => ({ usePathname: () => store.pathname }))

vi.mock("@/lib/transport/web-connection-store", () => ({
  subscribeWebConnection: store.subscribe,
  getWebConnectionSnapshot: store.getState,
  getWebConnectionServerSnapshot: () => "connected",
  reconnectWebNow: store.reconnectWebNow,
  noteWebNetworkLost: store.noteWebNetworkLost,
  notifyWebUnauthorized: vi.fn(),
}))

vi.mock("@/lib/transport/web-auth", () => ({
  redirectToCodegLogin: store.redirectToCodegLogin,
  reloadThroughPortalLogin: store.reloadThroughPortalLogin,
  getCodegToken: () => "tok",
  PROBE_TIMEOUT_MS: 8_000,
}))

vi.mock("@/lib/cowork/brand", () => ({
  get COWORK_BUILD() {
    return store.coworkBuild
  },
}))

vi.mock("@/lib/transport/detect", () => ({
  isIosShell: () => store.iosShell,
}))

vi.mock("@/lib/cowork/info", () => ({
  getCachedCoworkInfo: () => store.coworkInfo,
}))

import { WebConnectionGuard } from "./web-connection-guard"
import enMessages from "@/i18n/messages/en.json"

const BANNER_TEXT = "Connection lost, reconnecting…"

function renderGuard(extra?: React.ReactNode) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {extra}
      <WebConnectionGuard />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  vi.useFakeTimers()
  store.reset()
  store.reconnectWebNow.mockClear()
  store.noteWebNetworkLost.mockClear()
  store.redirectToCodegLogin.mockClear()
  store.reloadThroughPortalLogin.mockClear()
  store.pathname = "/workspace"
  store.coworkBuild = true
  store.iosShell = false
  store.coworkInfo = null
})

afterEach(() => {
  vi.useRealTimers()
})

describe("WebConnectionGuard", () => {
  it("renders nothing while connected", () => {
    const { container } = renderGuard()
    expect(container.firstChild).toBeNull()
    expect(screen.queryByText("Connection lost")).not.toBeInTheDocument()
  })

  it("shows the session-expired dialog immediately (no grace) for unauthorized", () => {
    renderGuard()
    act(() => store.setState("unauthorized"))
    // No timer advance: a rejected token is surfaced at once.
    expect(screen.getByText("Session expired")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Go to login" }))
    expect(store.redirectToCodegLogin).toHaveBeenCalledTimes(1)
  })

  it("offers a reload, not the token login, when the proxy's sign-in expired", () => {
    const reload = vi.fn()
    vi.stubGlobal("location", { ...window.location, reload })
    renderGuard()
    act(() => store.setState("proxyUnauthorized"))
    // Surfaced at once, like unauthorized: a rejected session is definitive.
    expect(screen.getByText("Sign-in expired")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Reload" }))
    expect(reload).toHaveBeenCalledTimes(1)
    expect(store.redirectToCodegLogin).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it("still offers the token login from the proxy dialog", () => {
    renderGuard()
    act(() => store.setState("proxyUnauthorized"))
    fireEvent.click(screen.getByRole("button", { name: "Go to login" }))
    expect(store.redirectToCodegLogin).toHaveBeenCalledTimes(1)
  })

  it("probes immediately on network restore while reconnecting", () => {
    renderGuard()
    act(() => store.setState("reconnecting"))
    store.reconnectWebNow.mockClear()

    act(() => {
      window.dispatchEvent(new Event("online"))
    })
    expect(store.reconnectWebNow).toHaveBeenCalledTimes(1)
  })

  it("does not nudge on network events while connected", () => {
    renderGuard()
    act(() => {
      window.dispatchEvent(new Event("online"))
    })
    expect(store.reconnectWebNow).not.toHaveBeenCalled()
  })

  // #71: an offline browser keeps the event socket open, so the link would
  // never leave "connected" on its own.
  it("drops into reconnecting when the browser goes offline, and probes once back", () => {
    renderGuard()
    act(() => {
      window.dispatchEvent(new Event("offline"))
    })
    expect(store.noteWebNetworkLost).toHaveBeenCalledTimes(1)
    expect(store.getState()).toBe("reconnecting")

    act(() => {
      window.dispatchEvent(new Event("online"))
    })
    expect(store.reconnectWebNow).toHaveBeenCalledTimes(1)
  })

  it("stops listening for offline once unmounted", () => {
    const { unmount } = renderGuard()
    unmount()
    window.dispatchEvent(new Event("offline"))
    expect(store.noteWebNetworkLost).not.toHaveBeenCalled()
  })

  // #1440：在登录页上「去登录」没有去处，弹框又关不掉，会挡住令牌表单。
  it("does not cover the login page with the session-expired dialog", () => {
    store.pathname = "/login"
    renderGuard()
    act(() => store.setState("unauthorized"))
    expect(screen.queryByText("Session expired")).not.toBeInTheDocument()
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("does not cover the login page with the proxy sign-in dialog", () => {
    store.pathname = "/login"
    renderGuard()
    act(() => store.setState("proxyUnauthorized"))
    expect(screen.queryByText("Sign-in expired")).not.toBeInTheDocument()
  })

  it("still shows the session-expired dialog off the login page", () => {
    store.pathname = "/workspace"
    renderGuard()
    act(() => store.setState("unauthorized"))
    expect(screen.getByText("Session expired")).toBeInTheDocument()
  })

  // #2161：顶部居中的浮层压住了会话标题，换成侧栏顶部 / 手机标题栏里的小
  // 「离线 · 重试」标记（WebOfflineBadge）。这里断线多久都不再画任何东西。
  it("no longer floats a reconnecting banner over the page while offline", () => {
    const { container } = renderGuard()
    act(() => store.setState("reconnecting"))
    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(screen.queryByText(BANNER_TEXT)).not.toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Reconnect now" })
    ).not.toBeInTheDocument()
    expect(container.firstChild).toBeNull()
  })

  it("keeps the session-expired and proxy sign-in prompts as dialogs", () => {
    renderGuard()
    act(() => store.setState("unauthorized"))
    let dialog = screen.getByRole("alertdialog")
    expect(dialog).toHaveTextContent("Session expired")
    expect(screen.getByRole("button", { name: "Go to login" })).toBeTruthy()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()

    act(() => store.setState("proxyUnauthorized"))
    dialog = screen.getByRole("alertdialog")
    expect(dialog).toHaveTextContent("Sign-in expired")
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Go to login" })).toBeTruthy()
  })

  // #2462：有门户的服务器上，「去登录」直接整页重新打开当前地址，nginx 把没
  // 登录的导航送到门户登录页并带上原地址，登录完回到这一页。
  describe("go to login behind the portal (#2462)", () => {
    it("reloads the current address through the portal login", () => {
      store.coworkInfo = { portal: true }
      renderGuard()
      act(() => store.setState("unauthorized"))
      fireEvent.click(screen.getByRole("button", { name: "Go to login" }))
      expect(store.reloadThroughPortalLogin).toHaveBeenCalledTimes(1)
      expect(store.redirectToCodegLogin).not.toHaveBeenCalled()
    })

    it("keeps the /login route on a server without the portal", () => {
      store.coworkInfo = { portal: false }
      renderGuard()
      act(() => store.setState("unauthorized"))
      fireEvent.click(screen.getByRole("button", { name: "Go to login" }))
      expect(store.redirectToCodegLogin).toHaveBeenCalledTimes(1)
      expect(store.reloadThroughPortalLogin).not.toHaveBeenCalled()
    })

    it("keeps the /login route while the server's info is unknown", () => {
      store.coworkInfo = null
      renderGuard()
      act(() => store.setState("unauthorized"))
      fireEvent.click(screen.getByRole("button", { name: "Go to login" }))
      expect(store.redirectToCodegLogin).toHaveBeenCalledTimes(1)
      expect(store.reloadThroughPortalLogin).not.toHaveBeenCalled()
    })

    it("keeps the /login route outside a Cowork build", () => {
      store.coworkBuild = false
      store.coworkInfo = { portal: true }
      renderGuard()
      act(() => store.setState("unauthorized"))
      fireEvent.click(screen.getByRole("button", { name: "Go to login" }))
      expect(store.redirectToCodegLogin).toHaveBeenCalledTimes(1)
      expect(store.reloadThroughPortalLogin).not.toHaveBeenCalled()
    })

    it("keeps the /login route in the iOS shell", () => {
      store.iosShell = true
      store.coworkInfo = { portal: true }
      renderGuard()
      act(() => store.setState("unauthorized"))
      fireEvent.click(screen.getByRole("button", { name: "Go to login" }))
      expect(store.redirectToCodegLogin).toHaveBeenCalledTimes(1)
      expect(store.reloadThroughPortalLogin).not.toHaveBeenCalled()
    })

    // #2658：清了 cookie 以后被 nginx 拦下，弹的是「登录已过期」（代理那种）。
    // 它的「去登录」也要经门户回到原页，不能先跳 /login（回来落在首页）。
    it("reloads through the portal from the proxy sign-in dialog too", () => {
      store.coworkInfo = { portal: true }
      renderGuard()
      act(() => store.setState("proxyUnauthorized"))
      fireEvent.click(screen.getByRole("button", { name: "Go to login" }))
      expect(store.reloadThroughPortalLogin).toHaveBeenCalledTimes(1)
      expect(store.reloadThroughPortalLogin).toHaveBeenCalledWith("cowork-sso")
      expect(store.redirectToCodegLogin).not.toHaveBeenCalled()
    })

    it("keeps the proxy dialog's /login route on a server without the portal", () => {
      store.coworkInfo = { portal: false }
      renderGuard()
      act(() => store.setState("proxyUnauthorized"))
      fireEvent.click(screen.getByRole("button", { name: "Go to login" }))
      expect(store.redirectToCodegLogin).toHaveBeenCalledTimes(1)
      expect(store.reloadThroughPortalLogin).not.toHaveBeenCalled()
    })

    it("keeps the proxy dialog's /login route in the iOS shell", () => {
      store.iosShell = true
      store.coworkInfo = { portal: true }
      renderGuard()
      act(() => store.setState("proxyUnauthorized"))
      fireEvent.click(screen.getByRole("button", { name: "Go to login" }))
      expect(store.redirectToCodegLogin).toHaveBeenCalledTimes(1)
      expect(store.reloadThroughPortalLogin).not.toHaveBeenCalled()
    })
  })
})
