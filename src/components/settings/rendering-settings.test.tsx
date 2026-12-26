import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { PlatformType } from "@/hooks/use-platform"

const m = vi.hoisted(() => ({
  platform: "windows" as string,
  desktop: true,
  remote: null as number | null,
  get: vi.fn(),
  set: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  getSystemRenderingSettings: () => m.get(),
  updateSystemRenderingSettings: (v: unknown) => m.set(v),
}))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock("@/lib/platform", () => ({ isDesktop: () => m.desktop }))
vi.mock("@/lib/transport", () => ({
  getActiveRemoteConnectionId: () => m.remote,
}))
vi.mock("@/hooks/use-platform", () => ({
  usePlatform: () => ({
    platform: m.platform as PlatformType,
    isMac: m.platform === "macos",
    isWindows: m.platform === "windows",
    isLinux: m.platform === "linux",
  }),
}))
vi.mock("@/lib/updater", () => ({ relaunchApp: vi.fn() }))

import { RenderingSettingsSection } from "./rendering-settings"

const LABEL = "Disable hardware acceleration"

function show() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <RenderingSettingsSection />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  m.platform = "windows"
  m.desktop = true
  m.remote = null
  m.get.mockReset()
  m.get.mockResolvedValue({ disable_hardware_acceleration: false })
  m.set.mockReset()
  m.set.mockImplementation(async (v: unknown) => v)
})

describe("RenderingSettingsSection", () => {
  // The switch only means something where the backend has an env knob to flip
  // at startup: `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` on Windows,
  // `WEBKIT_DISABLE_*` on Linux. WKWebView has neither.
  it.each(["windows", "linux"])("offers the toggle on %s", async (platform) => {
    m.platform = platform
    show()
    const toggle = await screen.findByLabelText(LABEL)
    expect(toggle).toHaveAttribute("data-state", "unchecked")
    expect(toggle).toBeEnabled()
  })

  it.each([
    ["macOS", () => (m.platform = "macos")],
    ["a browser", () => (m.desktop = false)],
    ["a window bound to a server", () => (m.remote = 3)],
  ])("is absent on %s, and asks nobody", async (_where, set) => {
    set()
    show()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(screen.queryByLabelText(LABEL)).not.toBeInTheDocument()
    expect(m.get).not.toHaveBeenCalled()
  })

  it("saves the switch, and says a restart is needed until it is put back", async () => {
    show()
    const toggle = await screen.findByLabelText(LABEL)
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute("data-state", "checked"))
    expect(m.set).toHaveBeenCalledWith({ disable_hardware_acceleration: true })
    expect(
      await screen.findByText(enMessages.GeneralSettings.restartRequired)
    ).toBeInTheDocument()

    await waitFor(() => expect(toggle).toBeEnabled())
    fireEvent.click(toggle)
    await waitFor(() =>
      expect(
        screen.queryByText(enMessages.GeneralSettings.restartRequired)
      ).not.toBeInTheDocument()
    )
  })

  it("puts the switch back when the save is rejected", async () => {
    m.set.mockRejectedValue(new Error("disk full"))
    show()
    const toggle = await screen.findByLabelText(LABEL)
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(toggle).toHaveAttribute("data-state", "unchecked")
  })

  it("says so, and stays inert, when the stored value cannot be read", async () => {
    m.get.mockRejectedValue(new Error("backend down"))
    show()
    expect(await screen.findByRole("alert")).toHaveTextContent("backend down")
    expect(screen.getByLabelText(LABEL)).toBeDisabled()
  })
})
