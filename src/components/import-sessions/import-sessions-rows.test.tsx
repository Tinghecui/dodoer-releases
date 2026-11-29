import { cleanup, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it } from "vitest"
import enMessages from "@/i18n/messages/en.json"
import zhMessages from "@/i18n/messages/zh-CN.json"
import type { ScanSession } from "@/lib/types"
import { SessionRow } from "./import-sessions-rows"

function session(startedAt: string): ScanSession {
  return {
    external_id: "s1",
    agent_type: "codex",
    title: "hello",
    started_at: startedAt,
    ended_at: null,
    message_count: 1,
    model: null,
    git_branch: null,
    status: "new",
  }
}

function renderRow(locale: "en" | "zh-CN", startedAt: string) {
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? enMessages : zhMessages}
    >
      <SessionRow
        session={session(startedAt)}
        checked={false}
        disabled={false}
        includeDeleted={false}
        onToggle={() => {}}
      />
    </NextIntlClientProvider>
  )
}

// The row's age used to be hard-coded English ("5m") whatever the interface
// language, unlike the sidebar (upstream #1629).
describe("SessionRow age", () => {
  afterEach(cleanup)

  it("follows the interface language", () => {
    const fiveMinutesAgo = new Date(
      Date.now() - 5 * 60_000 - 1000
    ).toISOString()
    renderRow("zh-CN", fiveMinutesAgo)
    expect(screen.getByText("5分钟")).toBeTruthy()
    cleanup()
    renderRow("en", fiveMinutesAgo)
    expect(screen.getByText("5m")).toBeTruthy()
  })
})
