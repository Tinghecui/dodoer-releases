import { render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"

const net = vi.hoisted(() => ({ offline: false }))
vi.mock("@/hooks/use-web-offline", () => ({
  useWebOffline: () => net.offline,
}))

import { ComposerOfflineHint } from "./composer-offline-hint"

function renderHint() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ComposerOfflineHint />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  net.offline = false
})

// #2161：离线时输入框旁边写明「离线，联网后发送」；排队、联网后自动重发的
// 行为不归这里（见 useOfflineSendAutoRetry）。
describe("ComposerOfflineHint (#2161)", () => {
  it("says the message will go out once back online while offline", () => {
    net.offline = true
    renderHint()
    expect(
      screen.getByText(enMessages.WebConnection.offlineComposerHint)
    ).toBeInTheDocument()
  })

  it("renders nothing while online", () => {
    const { container } = renderHint()
    expect(container.firstChild).toBeNull()
  })
})
