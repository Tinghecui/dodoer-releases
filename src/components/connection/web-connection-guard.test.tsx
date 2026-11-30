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
    pathname: "/workspace",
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
  getCodegToken: () => "tok",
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
  store.pathname = "/workspace"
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

  it("stays hidden during the grace window, then shows the reconnecting banner", () => {
    renderGuard()
    act(() => store.setState("reconnecting"))
    // Within the grace window — a brief blip must not flash anything.
    expect(screen.queryByText(BANNER_TEXT)).not.toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(4000)
    })
    expect(screen.getByText(BANNER_TEXT)).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Reconnect now" })
    ).toBeInTheDocument()
  })

  it("fires reconnectWebNow when the reconnect button is clicked", () => {
    renderGuard()
    act(() => store.setState("reconnecting"))
    act(() => {
      vi.advanceTimersByTime(4000)
    })
    fireEvent.click(screen.getByRole("button", { name: "Reconnect now" }))
    expect(store.reconnectWebNow).toHaveBeenCalledTimes(1)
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

  it("dismisses automatically once the connection recovers", () => {
    renderGuard()
    act(() => store.setState("reconnecting"))
    act(() => {
      vi.advanceTimersByTime(4000)
    })
    expect(screen.getByText(BANNER_TEXT)).toBeInTheDocument()

    act(() => store.setState("connected"))
    expect(screen.queryByText(BANNER_TEXT)).not.toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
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
  it("shows the reconnecting banner after the grace window when the browser goes offline, and clears it once back", () => {
    renderGuard()
    act(() => {
      window.dispatchEvent(new Event("offline"))
    })
    expect(store.noteWebNetworkLost).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(BANNER_TEXT)).not.toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(4000)
    })
    expect(screen.getByText(BANNER_TEXT)).toBeInTheDocument()

    act(() => {
      window.dispatchEvent(new Event("online"))
    })
    expect(store.reconnectWebNow).toHaveBeenCalledTimes(1)
    // The probe answered and the socket is back.
    act(() => store.setState("connected"))
    expect(screen.queryByText(BANNER_TEXT)).not.toBeInTheDocument()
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

  // #1888：断线重连改成顶上一条提示，不再用遮全屏的弹框。
  it("shows a non-modal top banner, not a dialog, once the grace window passes", () => {
    const onPageClick = vi.fn()
    renderGuard(
      <button type="button" onClick={onPageClick}>
        Earlier message
      </button>
    )
    act(() => store.setState("reconnecting"))
    act(() => {
      vi.advanceTimersByTime(4000)
    })

    const banner = screen.getByRole("status")
    expect(banner).toHaveTextContent(BANNER_TEXT)
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(document.querySelector('[aria-modal="true"]')).toBeNull()
    expect(
      document.querySelector('[data-slot="alert-dialog-overlay"]')
    ).toBeNull()
    // 模态框会把页面其余部分藏起来（aria-hidden）、把 body 设成不可点。
    expect(document.body.style.pointerEvents).not.toBe("none")
    const pageButton = screen.getByRole("button", { name: "Earlier message" })
    fireEvent.click(pageButton)
    expect(onPageClick).toHaveBeenCalledTimes(1)
  })

  it("pins the banner to the top, below the safe area", () => {
    renderGuard()
    act(() => store.setState("reconnecting"))
    act(() => {
      vi.advanceTimersByTime(4000)
    })
    const banner = screen.getByRole("status")
    expect(banner.className).toContain("fixed")
    expect(banner.className).toContain("env(safe-area-inset-top)")
    expect(banner.className).toContain("mx-auto")
    expect(banner.className).not.toContain("bottom-")
  })

  it("shows no banner when the link recovers within the grace window", () => {
    renderGuard()
    act(() => store.setState("reconnecting"))
    act(() => {
      vi.advanceTimersByTime(3000)
    })
    act(() => store.setState("connected"))
    act(() => {
      vi.advanceTimersByTime(5000)
    })
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.queryByText(BANNER_TEXT)).not.toBeInTheDocument()
  })

  it("reconnects from the banner's button", () => {
    renderGuard()
    act(() => store.setState("reconnecting"))
    act(() => {
      vi.advanceTimersByTime(4000)
    })
    const banner = screen.getByRole("status")
    const button = screen.getByRole("button", { name: "Reconnect now" })
    expect(banner).toContainElement(button)
    fireEvent.click(button)
    expect(store.reconnectWebNow).toHaveBeenCalledTimes(1)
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
})
