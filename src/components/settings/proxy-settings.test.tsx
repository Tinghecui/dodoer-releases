import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/api", () => ({
  getSystemProxySettings: vi.fn(),
  updateSystemProxySettings: vi.fn(),
}))
vi.mock("@/lib/transport", () => ({
  isDesktop: () => false,
  isRemoteDesktopMode: () => false,
}))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
// #1335：手机布局（只看宽度，桌面版窗口不算）
const phone = vi.hoisted(() => ({ mobile: false }))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => phone.mobile }))

import arMessages from "@/i18n/messages/ar.json"
import deMessages from "@/i18n/messages/de.json"
import enMessages from "@/i18n/messages/en.json"
import esMessages from "@/i18n/messages/es.json"
import frMessages from "@/i18n/messages/fr.json"
import jaMessages from "@/i18n/messages/ja.json"
import koMessages from "@/i18n/messages/ko.json"
import ptMessages from "@/i18n/messages/pt.json"
import zhCNMessages from "@/i18n/messages/zh-CN.json"
import zhTWMessages from "@/i18n/messages/zh-TW.json"
import { getSystemProxySettings, updateSystemProxySettings } from "@/lib/api"
import { ProxySettingsSection } from "./proxy-settings"

const mockGet = vi.mocked(getSystemProxySettings)
const mockSet = vi.mocked(updateSystemProxySettings)

function renderWithIntl() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ProxySettingsSection />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  mockGet.mockReset()
  mockSet.mockReset()
  phone.mobile = false
})

describe("网络代理：什么时候画", () => {
  it("手机布局不显示，也不去读（#1335）", async () => {
    phone.mobile = true
    renderWithIntl()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(screen.queryByRole("heading")).not.toBeInTheDocument()
    expect(mockGet).not.toHaveBeenCalled()
  })

  it("没读回来之前不画，免得像是没设过代理", async () => {
    let answer!: (settings: { enabled: boolean; proxy_url: string }) => void
    mockGet.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      })
    )
    renderWithIntl()
    expect(screen.queryByRole("heading")).not.toBeInTheDocument()
    answer({ enabled: true, proxy_url: "http://proxy.example.test:3128" })
    expect(
      await screen.findByDisplayValue("http://proxy.example.test:3128")
    ).toBeInTheDocument()
    expect(screen.getByLabelText("Enable system proxy")).toBeChecked()
  })
})

describe("网络代理：proxy bypass list", () => {
  it("saves the list with the proxy and shows what the backend stored", async () => {
    mockGet.mockResolvedValue({
      enabled: true,
      proxy_url: "http://proxy.example.test:3128",
      no_proxy: "corp.example.com",
    })
    // The backend canonicalizes the list; the field follows its answer.
    mockSet.mockResolvedValue({
      enabled: true,
      proxy_url: "http://proxy.example.test:3128",
      no_proxy: "corp.example.com,build.example.test",
    })

    renderWithIntl()

    const bypass = await screen.findByLabelText("Bypass proxy for")
    expect(bypass).toHaveValue("corp.example.com")

    fireEvent.change(bypass, {
      target: { value: " corp.example.com;build.example.test " },
    })
    fireEvent.blur(bypass)

    await waitFor(() =>
      expect(bypass).toHaveValue("corp.example.com,build.example.test")
    )
    expect(mockSet).toHaveBeenCalledWith({
      enabled: true,
      proxy_url: "http://proxy.example.test:3128",
      no_proxy: "corp.example.com;build.example.test",
    })
  })

  it("keeps the list when the proxy address or switch is saved", async () => {
    // Every save sends the whole settings row, so saving one field must not
    // wipe the bypass list the backend already has.
    mockGet.mockResolvedValue({
      enabled: false,
      proxy_url: "http://proxy.example.test:3128",
      no_proxy: "corp.example.com",
    })
    mockSet.mockImplementation(async (settings) => settings)

    renderWithIntl()

    const address = await screen.findByDisplayValue(
      "http://proxy.example.test:3128"
    )
    fireEvent.blur(address)
    await waitFor(() => expect(mockSet).toHaveBeenCalledTimes(1))
    expect(mockSet).toHaveBeenLastCalledWith({
      enabled: false,
      proxy_url: "http://proxy.example.test:3128",
      no_proxy: "corp.example.com",
    })

    fireEvent.click(screen.getByLabelText("Enable system proxy"))
    await waitFor(() => expect(mockSet).toHaveBeenCalledTimes(2))
    expect(mockSet).toHaveBeenLastCalledWith({
      enabled: true,
      proxy_url: "http://proxy.example.test:3128",
      no_proxy: "corp.example.com",
    })
  })

  it("一个非法地址存不进去时就地提示，勾选框退回没勾（#1420）", async () => {
    mockGet.mockResolvedValue({
      enabled: false,
      proxy_url: null,
      no_proxy: null,
    })
    const invalid = {
      code: "configuration_invalid",
      message: "Invalid proxy URL",
      detail: "invalid international domain name",
      i18n_key: "systemProxy.error.invalidUrl",
    }
    mockSet.mockRejectedValue(invalid)

    renderWithIntl()

    const address = await screen.findByPlaceholderText("http://127.0.0.1:7890")
    fireEvent.change(address, { target: { value: "not a url!!" } })
    fireEvent.blur(address)
    await waitFor(() => expect(mockSet).toHaveBeenCalledTimes(1))
    const hint = enMessages.systemProxy.error.invalidUrl
    expect(await screen.findByText(hint)).toBeInTheDocument()
    expect(address).toHaveAttribute("aria-invalid", "true")

    const checkbox = screen.getByLabelText("Enable system proxy")
    fireEvent.click(checkbox)
    await waitFor(() => expect(mockSet).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(checkbox).not.toBeChecked())
    expect(screen.getByText(hint)).toBeInTheDocument()
    // toast 也用本地化的文案，不出 url 库的英文原文。
    const { toast } = await import("sonner")
    for (const [message] of vi.mocked(toast.error).mock.calls) {
      expect(String(message)).not.toContain("invalid international domain")
    }
  })

  it("clears the list with an empty field", async () => {
    mockGet.mockResolvedValue({
      enabled: true,
      proxy_url: "http://proxy.example.test:3128",
      no_proxy: "corp.example.com",
    })
    mockSet.mockImplementation(async (settings) => settings)

    renderWithIntl()

    const bypass = await screen.findByLabelText("Bypass proxy for")
    fireEvent.change(bypass, { target: { value: "   " } })
    fireEvent.blur(bypass)

    await waitFor(() => expect(mockSet).toHaveBeenCalledTimes(1))
    expect(mockSet).toHaveBeenCalledWith({
      enabled: true,
      proxy_url: "http://proxy.example.test:3128",
      no_proxy: null,
    })
    await waitFor(() => expect(bypass).toHaveValue(""))
  })

  it("states the list format with the same literals as the placeholder", async () => {
    mockGet.mockResolvedValue({
      enabled: false,
      proxy_url: null,
      no_proxy: null,
    })

    renderWithIntl()

    const bypass = await screen.findByLabelText("Bypass proxy for")
    const example = bypass.getAttribute("placeholder") ?? ""
    // The form the backend stores and shows back: commas, no spaces.
    expect(example).toMatch(/^[^\s,]+(,[^\s,]+)+$/)
    // Hosts read left to right even in Arabic.
    expect(bypass).toHaveAttribute("dir", "ltr")

    const hint = screen.getByText(/Separate entries with commas and no spaces/)
    for (const literal of [
      example,
      "example.com",
      ".example.com",
      "localhost,127.0.0.1,::1",
    ]) {
      const node = within(hint).getByText(literal)
      expect(node.tagName).toBe("CODE")
      // Kept whole in Arabic, where a leading `.` would otherwise move.
      expect(node).toHaveAttribute("dir", "ltr")
    }
  })

  it("shows an empty list for a server that predates the setting", async () => {
    // A remote workspace on an older server never sends `no_proxy`.
    mockGet.mockResolvedValue({
      enabled: true,
      proxy_url: "http://proxy.example.test:3128",
    })

    renderWithIntl()

    expect(await screen.findByLabelText("Bypass proxy for")).toHaveValue("")
    expect(screen.queryByText(/Load failed/)).not.toBeInTheDocument()
  })
})

describe("网络代理：proxy read failure", () => {
  /// Regression (#628): after a failed read the card held `enabled: false`
  /// and empty fields but stayed editable, and the switch and both fields
  /// save the whole card on change or blur — one stray click overwrote the
  /// real proxy.
  it("locks the proxy card after a failed read until a retry succeeds", async () => {
    const T = enMessages.SystemSettings
    mockGet.mockRejectedValueOnce(new Error("backend down"))
    mockSet.mockImplementation(async (settings) => settings)

    renderWithIntl()

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("Load failed: backend down")
    const toggle = screen.getByLabelText("Enable system proxy")
    const address = screen.getByPlaceholderText("http://127.0.0.1:7890")
    const bypass = screen.getByLabelText("Bypass proxy for")
    expect(toggle).toBeDisabled()
    expect(address).toBeDisabled()
    expect(bypass).toBeDisabled()
    fireEvent.click(toggle)
    fireEvent.blur(address)
    fireEvent.blur(bypass)
    expect(mockSet).not.toHaveBeenCalled()

    mockGet.mockResolvedValueOnce({
      enabled: true,
      proxy_url: "http://proxy.example.test:3128",
      no_proxy: "corp.example.com",
    })
    fireEvent.click(within(alert).getByRole("button", { name: T.retry }))

    const restored = await screen.findByDisplayValue(
      "http://proxy.example.test:3128"
    )
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(restored).toBeEnabled()
    expect(screen.getByLabelText("Bypass proxy for")).toHaveValue(
      "corp.example.com"
    )
    expect(screen.getByLabelText("Enable system proxy")).toBeChecked()
    expect(mockSet).not.toHaveBeenCalled()

    fireEvent.blur(restored)
    await waitFor(() =>
      expect(mockSet).toHaveBeenCalledWith({
        enabled: true,
        proxy_url: "http://proxy.example.test:3128",
        no_proxy: "corp.example.com",
      })
    )
  })
})

describe("网络代理：proxy bypass hint in every locale", () => {
  it.each([
    ["ar", arMessages],
    ["de", deMessages],
    ["en", enMessages],
    ["es", esMessages],
    ["fr", frMessages],
    ["ja", jaMessages],
    ["ko", koMessages],
    ["pt", ptMessages],
    ["zh-CN", zhCNMessages],
    ["zh-TW", zhTWMessages],
  ] as const)(
    "%s writes every value the way the field takes it",
    (_, messages) => {
      const hint = messages.SystemSettings.proxyBypassHint
      for (const literal of [
        "{example}",
        "example.com",
        ".example.com",
        "localhost,127.0.0.1,::1",
      ]) {
        expect(hint).toContain(`<code>${literal}</code>`)
      }
      // The local hosts appear once, as that literal — never listed with the
      // locale's own punctuation (、 ، or ", "), which reads as a separator.
      expect(hint.split("localhost")).toHaveLength(2)
    }
  )
})
