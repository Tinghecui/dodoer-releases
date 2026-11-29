import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  AUTO_RESUME_EVENT,
  resetAutoResumeForTest,
  type AutoResumeUpdate,
} from "@/lib/auto-resume"

const call = vi.fn()
let emit: ((update: AutoResumeUpdate) => void) | null = null
let reconnect: (() => void) | null = null

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call }),
}))
vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(
    async (event: string, handler: (update: AutoResumeUpdate) => void) => {
      if (event === AUTO_RESUME_EVENT) emit = handler
      return () => {
        emit = null
      }
    }
  ),
  onTransportReconnect: (callback: () => void) => {
    reconnect = callback
    return () => {
      reconnect = null
    }
  },
}))

import { AutoResumeStrip } from "./auto-resume-strip"

const NOW = 1_700_000_000_000

function scheduled(
  connection: string,
  attempt: number,
  delayMs: number
): Extract<AutoResumeUpdate, { state: "scheduled" }> {
  return {
    connection_id: connection,
    conversation_id: 7,
    state: "scheduled",
    attempt,
    max_attempts: 20,
    delay_ms: delayMs,
    due_at_ms: Date.now() + delayMs,
    failure_title: "API Error: 503",
  }
}

async function renderStrip(connectionId: string | null = "conn-1") {
  const view = render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <AutoResumeStrip connectionId={connectionId} />
    </NextIntlClientProvider>
  )
  // Let the subscription and the pending-list read settle.
  await act(async () => {})
  return view
}

function send(update: AutoResumeUpdate) {
  act(() => emit?.(update))
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] })
  vi.setSystemTime(NOW)
  call.mockReset()
  call.mockImplementation(async (command: string) =>
    command === "auto_resume_pending" ? [] : true
  )
})

afterEach(() => {
  resetAutoResumeForTest()
  vi.useRealTimers()
})

describe("AutoResumeStrip", () => {
  it("renders nothing while no wait is running", async () => {
    const { container } = await renderStrip()
    expect(container).toBeEmptyDOMElement()
    expect(call).toHaveBeenCalledWith("auto_resume_pending")
  })

  it("counts down to the automatic continue and names the attempt", async () => {
    await renderStrip()
    send(scheduled("conn-1", 2, 30_000))
    expect(screen.getByRole("status")).toHaveTextContent(
      "Service temporarily unavailable, continuing automatically in 30 s (attempt 2)"
    )
    act(() => vi.advanceTimersByTime(12_000))
    expect(screen.getByRole("status")).toHaveTextContent(
      "continuing automatically in 18 s (attempt 2)"
    )
    act(() => vi.advanceTimersByTime(20_000))
    expect(screen.getByRole("status")).toHaveTextContent(
      "continuing automatically now (attempt 2)"
    )
  })

  it("shows only this connection's wait", async () => {
    const { container } = await renderStrip("conn-1")
    send(scheduled("conn-2", 1, 30_000))
    expect(container).toBeEmptyDOMElement()
  })

  it("cancel asks the backend and hides the strip at once", async () => {
    await renderStrip()
    send(scheduled("conn-1", 1, 30_000))
    fireEvent.click(
      screen.getByRole("button", { name: "Cancel auto-continue" })
    )
    expect(screen.queryByRole("status")).toBeNull()
    expect(call).toHaveBeenCalledWith("auto_resume_cancel", {
      connectionId: "conn-1",
    })
  })

  it("a failed cancel reads the waits again, so a live one comes back", async () => {
    await renderStrip()
    send(scheduled("conn-1", 1, 30_000))
    const live = scheduled("conn-1", 1, 30_000)
    call.mockImplementation(async (command: string) => {
      if (command === "auto_resume_cancel") throw new Error("offline")
      return [live]
    })
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Cancel auto-continue" })
      )
    })
    expect(screen.getByRole("status")).toHaveTextContent("attempt 1")
  })

  it.each([
    ["the user sent a message", { state: "cleared", reason: "user_message" }],
    ["it was cancelled elsewhere", { state: "cleared", reason: "cancelled" }],
    ["the continue went out", { state: "sent", attempt: 1 }],
    ["a cap was reached", { state: "exhausted", attempts: 20 }],
  ] as const)("leaves when %s", async (_label, state) => {
    await renderStrip()
    send(scheduled("conn-1", 1, 30_000))
    expect(screen.getByRole("status")).toBeInTheDocument()
    send({ connection_id: "conn-1", conversation_id: 7, ...state })
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("a window that opens mid-wait picks it up from the pending list", async () => {
    call.mockImplementation(async () => [scheduled("conn-1", 3, 60_000)])
    await renderStrip()
    expect(screen.getByRole("status")).toHaveTextContent("in 60 s (attempt 3)")
  })

  it("re-reads the pending list after the connection comes back", async () => {
    await renderStrip()
    send(scheduled("conn-1", 1, 30_000))
    call.mockImplementation(async () => [])
    await act(async () => reconnect?.())
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("never counts down from longer than the scheduled delay", async () => {
    await renderStrip()
    // The backend's clock runs ten minutes ahead of this window's.
    send({ ...scheduled("conn-1", 1, 30_000), due_at_ms: NOW + 630_000 })
    expect(screen.getByRole("status")).toHaveTextContent("in 30 s")
  })
})
