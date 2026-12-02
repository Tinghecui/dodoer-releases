import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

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
  }
})

vi.mock("@/lib/transport/web-connection-store", () => ({
  subscribeWebConnection: store.subscribe,
  getWebConnectionSnapshot: store.getState,
  getWebConnectionServerSnapshot: () => "connected",
  getWebOfflineSnapshot: () => store.getState() === "reconnecting",
  getWebOfflineServerSnapshot: () => false,
  isWebOfflineState: (s: string) => s === "reconnecting",
  reconnectWebNow: store.reconnectWebNow,
}))

import { WebOfflineBadge } from "./web-offline-badge"
import enMessages from "@/i18n/messages/en.json"

const OFFLINE = "Offline"

function renderBadge(compact = false) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <WebOfflineBadge compact={compact} />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  vi.useFakeTimers()
  store.reset()
  store.reconnectWebNow.mockClear()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("WebOfflineBadge (#2161)", () => {
  it("renders nothing while connected", () => {
    const { container } = renderBadge()
    expect(container.firstChild).toBeNull()
  })

  it("appears only after the link has been down for 4 seconds", () => {
    renderBadge()
    act(() => store.setState("reconnecting"))
    expect(screen.queryByText(OFFLINE)).not.toBeInTheDocument()
    act(() => {
      vi.advanceTimersByTime(3_999)
    })
    expect(screen.queryByText(OFFLINE)).not.toBeInTheDocument()
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(screen.getByText(OFFLINE)).toBeInTheDocument()
    // 不是浮在顶上的层：跟着所在的那一行排版，盖不住标题。
    const badge = screen.getByRole("status")
    expect(badge.className).not.toMatch(/\bfixed\b/)
    expect(badge.className).not.toMatch(/\babsolute\b/)
  })

  it("retries right away from its button, like Reconnect now", () => {
    renderBadge()
    act(() => store.setState("reconnecting"))
    act(() => {
      vi.advanceTimersByTime(4_000)
    })
    fireEvent.click(
      screen.getByRole("button", {
        name: enMessages.WebConnection.offlineRetry,
      })
    )
    expect(store.reconnectWebNow).toHaveBeenCalledTimes(1)
  })

  it("goes away by itself once back online, with no recovered toast", () => {
    const { container } = renderBadge()
    act(() => store.setState("reconnecting"))
    act(() => {
      vi.advanceTimersByTime(4_000)
    })
    expect(screen.getByText(OFFLINE)).toBeInTheDocument()
    act(() => store.setState("connected"))
    expect(container.firstChild).toBeNull()
  })

  it("does not flash for a blip shorter than the grace window", () => {
    const { container } = renderBadge()
    act(() => store.setState("reconnecting"))
    act(() => {
      vi.advanceTimersByTime(2_000)
    })
    act(() => store.setState("connected"))
    act(() => {
      vi.advanceTimersByTime(4_000)
    })
    expect(container.firstChild).toBeNull()
  })

  it("compact form is a single retry button that still says offline", () => {
    renderBadge(true)
    act(() => store.setState("reconnecting"))
    act(() => {
      vi.advanceTimersByTime(4_000)
    })
    const btn = screen.getByRole("button")
    expect(btn.getAttribute("aria-label")).toContain(OFFLINE)
    fireEvent.click(btn)
    expect(store.reconnectWebNow).toHaveBeenCalledTimes(1)
  })

  it("does not show for an expired session", () => {
    const { container } = renderBadge()
    act(() => store.setState("unauthorized"))
    act(() => {
      vi.advanceTimersByTime(4_000)
    })
    expect(container.firstChild).toBeNull()
  })
})
