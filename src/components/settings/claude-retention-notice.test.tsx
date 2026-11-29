import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

const call = vi.fn()
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call, subscribe: vi.fn() }),
}))

const toastSuccess = vi.fn()
const toastError = vi.fn()
vi.mock("sonner", () => ({
  toast: {
    success: (m: string) => toastSuccess(m),
    error: (m: string) => toastError(m),
  },
}))

import { ClaudeRetentionNotice } from "./claude-retention-notice"
import enMessages from "@/i18n/messages/en.json"

const t = enMessages.BackupSettings.claudeRetention

function status(configuredDays: number | null, claudePresent = true) {
  const effectiveDays = configuredDays ?? 30
  const warn = claudePresent && effectiveDays < 365
  return {
    claudePresent,
    configuredDays,
    effectiveDays,
    warn,
    settingsFiles: warn ? ["~/.claudr/settings.json"] : [],
  }
}

function renderNotice() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ClaudeRetentionNotice />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  call.mockReset()
  toastSuccess.mockReset()
  toastError.mockReset()
})

describe("ClaudeRetentionNotice", () => {
  it.each([
    ["unset", null],
    ["set to 30", 30],
  ])("warns when cleanupPeriodDays is %s", async (_label, days) => {
    call.mockResolvedValueOnce(status(days))
    renderNotice()
    expect(
      await screen.findByText(t.warning.replace("{days}", "30"))
    ).toBeTruthy()
    expect(call).toHaveBeenCalledWith("claude_retention_status")
    // Reading never writes Claude's settings.
    expect(call).toHaveBeenCalledTimes(1)
  })

  it("names the settings file the button would change", async () => {
    call.mockResolvedValueOnce(status(30))
    renderNotice()
    expect(
      await screen.findByText(
        t.settingsFiles.replace("{files}", "~/.claudr/settings.json")
      )
    ).toBeTruthy()
  })

  it("says so when retention is 0", async () => {
    call.mockResolvedValueOnce(status(0))
    renderNotice()
    expect(await screen.findByText(t.warningZero)).toBeTruthy()
  })

  it.each([
    ["set to 36500", status(36500)],
    ["Claude is not used here", status(null, false)],
  ])("shows nothing when %s", async (_label, value) => {
    call.mockResolvedValueOnce(value)
    const { container } = renderNotice()
    await waitFor(() => expect(call).toHaveBeenCalledTimes(1))
    await Promise.resolve()
    expect(container.textContent).toBe("")
  })

  it("keeps forever only when the button is pressed, then hides", async () => {
    call.mockResolvedValueOnce(status(30))
    const { container } = renderNotice()
    const button = await screen.findByRole("button", { name: t.keepForever })
    call.mockResolvedValueOnce(status(36500))
    fireEvent.click(button)
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(t.keepForeverSuccess)
    )
    expect(call).toHaveBeenLastCalledWith("claude_retention_keep_forever")
    expect(container.textContent).toBe("")
  })

  it("keeps the notice and reports a failed save", async () => {
    call.mockResolvedValueOnce(status(30))
    renderNotice()
    const button = await screen.findByRole("button", { name: t.keepForever })
    call.mockRejectedValueOnce(new Error("settings.json is not valid JSON"))
    fireEvent.click(button)
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(screen.getByRole("button", { name: t.keepForever })).toBeTruthy()
  })
})
