import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type {
  ComputerStatus,
  ComputerToolsSettings,
  DriverInfo,
} from "@/lib/computer/types"

const api = vi.hoisted(() => ({
  computerAvailable: vi.fn(() => true),
  useComputerAvailable: () => api.computerAvailable(),
  askComputerServed: vi.fn(async () => api.computerAvailable()),
  subscribeComputerServed: vi.fn(() => () => {}),
  computerServerPlatform: vi.fn(() => null),
  /** 桌面版（本机或远端窗口）为真；默认按网页版算，`computerAvailable`
   *  就是服务器开没开放。 */
  computerSettingsAreThisComputer: vi.fn(() => false),
  subscribeComputerToolsSettings: (handler: (p: unknown) => void) => {
    handlers.set("computer-tools-settings://changed", handler)
    return Promise.resolve(() => {})
  },
  getComputerToolsSettings: vi.fn<() => Promise<ComputerToolsSettings>>(),
  setComputerToolsEnabled:
    vi.fn<(enabled: boolean) => Promise<ComputerToolsSettings>>(),
  setComputerToolsPreferences: vi.fn(),
  computerStopKeyStatus: vi.fn(async () => ({})),
  computerStatus: vi.fn<() => Promise<ComputerStatus>>(),
  computerRequestPermission: vi.fn(async () => ({
    report: { required: true, accessibility: true, screenRecording: false },
    prompted: false,
  })),
  computerOpenPermissionSettings: vi.fn(async () => {}),
  computerRevealHelper: vi.fn(async () => {}),
  computerDriverInfo: vi.fn<() => Promise<DriverInfo>>(),
  computerDriverInstall: vi.fn<() => Promise<DriverInfo>>(),
  computerDriverUninstall: vi.fn<() => Promise<DriverInfo>>(),
}))
vi.mock("@/lib/computer/computer-api", () => api)
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock("@/hooks/use-is-mac", () => ({ useIsMac: () => true }))
const handlers = new Map<string, (p: unknown) => void>()
const where = vi.hoisted(() => ({ local: true }))
vi.mock("@/lib/platform", () => ({
  isLocalDesktop: () => where.local,
  subscribe: vi.fn((event: string, handler: (p: unknown) => void) => {
    handlers.set(event, handler)
    return Promise.resolve(() => {})
  }),
}))

import { ComputerUseSettings } from "./computer-use-settings"
import enMessages from "@/i18n/messages/en.json"

function settings(enabled: boolean): ComputerToolsSettings {
  return {
    enabled,
    grantTtlMinutes: 30,
    blocklist: [],
    blocklistRemoved: [],
    blocklistDefaults: [],
    stopShortcut: "Control+Command+Escape",
    showIndicator: true,
    allowForeground: false,
    defaultDelivery: "background",
  }
}

function driver(overrides: Partial<DriverInfo> = {}): DriverInfo {
  return {
    version: "0.28.2",
    supported: true,
    installed: [],
    ...overrides,
  }
}

function status(overrides: Partial<ComputerStatus> = {}): ComputerStatus {
  return {
    enabled: true,
    platform: "macos",
    verifiedPlatform: false,
    backend: { state: "ready", driverVersion: "0.28.2", peer: "verified" },
    permissions: {
      required: true,
      accessibility: true,
      screenRecording: false,
    },
    codeg: {
      accessibility: false,
      screenRecording: false,
      selfResponsible: true,
    },
    shared: [],
    ...overrides,
  }
}

function mount() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ComputerUseSettings />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  handlers.clear()
  api.computerAvailable.mockReturnValue(true)
  api.computerSettingsAreThisComputer.mockReturnValue(false)
  where.local = true
  api.getComputerToolsSettings.mockResolvedValue(settings(false))
  api.setComputerToolsEnabled.mockImplementation(async (enabled) =>
    settings(enabled)
  )
  api.computerDriverInfo.mockResolvedValue(driver())
  api.computerStatus.mockResolvedValue(status())
})

describe("ComputerUseSettings", () => {
  /** The switch is the page's first line, and writes the one setting every
   *  other switch for computer use writes too. */
  it("switches computer use on", async () => {
    mount()
    const toggle = await screen.findByRole("switch", {
      name: "Enable computer use",
    })
    await waitFor(() => expect(toggle).not.toBeDisabled())
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    await waitFor(() =>
      expect(api.setComputerToolsEnabled).toHaveBeenCalledWith(true)
    )
    await waitFor(() => expect(toggle).toBeChecked())
  })

  /** Another window's write that lands while this one's is on its way is
   *  newer than this one's answer. */
  it("keeps a broadcast over its own older answer", async () => {
    let answer: (s: ComputerToolsSettings) => void = () => {}
    api.setComputerToolsEnabled.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      })
    )
    mount()
    const toggle = await screen.findByRole("switch", {
      name: "Enable computer use",
    })
    await waitFor(() => expect(toggle).not.toBeDisabled())
    fireEvent.click(toggle)
    act(() =>
      handlers.get("computer-tools-settings://changed")!(settings(false))
    )
    await act(async () => answer(settings(true)))
    expect(toggle).not.toBeChecked()
  })

  /** No driver yet: it says so and offers to fetch it now. */
  it("installs the driver", async () => {
    api.computerDriverInstall.mockResolvedValue(
      driver({ installed: ["0.28.2"], path: "/cache/cua-driver" })
    )
    mount()
    expect(await screen.findByText(/^Not installed\./)).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Install" }))
    await waitFor(() => expect(api.computerDriverInstall).toHaveBeenCalled())
    expect(await screen.findByText("Installed · 0.28.2")).toBeInTheDocument()
    expect(screen.getByText("/cache/cua-driver")).toBeInTheDocument()
  })

  /** An older release in the cache is an upgrade to the one this codeg
   *  runs — never a choice of another. */
  it("offers the pinned release over an older one", async () => {
    api.computerDriverInfo.mockResolvedValue(driver({ installed: ["0.27.0"] }))
    mount()
    expect(
      await screen.findByText("0.27.0 is installed; this dodoer runs 0.28.2.")
    ).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Upgrade to 0.28.2" })
    ).toBeInTheDocument()
  })

  /** A download reports how far it has got, as it goes. */
  it("shows how far an install has got", async () => {
    mount()
    await screen.findByText(/^Not installed\./)
    await waitFor(() => expect(handlers.get("computer://driver")).toBeDefined())
    act(() =>
      handlers.get("computer://driver")!(
        driver({
          task: { kind: "installing", downloadedMb: 12, totalMb: 41.6 },
        })
      )
    )
    expect(
      await screen.findByText("Downloading… 12 / 41.6 MB")
    ).toBeInTheDocument()
    expect(screen.getByRole("progressbar")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Install" })).toBeNull()
  })

  /** Removing it is confirmed first — it switches computer use off. */
  it("uninstalls the driver after asking", async () => {
    api.computerDriverInfo.mockResolvedValue(
      driver({ installed: ["0.28.2"], path: "/cache/cua-driver" })
    )
    api.computerDriverUninstall.mockResolvedValue(driver())
    mount()
    fireEvent.click(await screen.findByRole("button", { name: "Uninstall" }))
    expect(
      await screen.findByText(/Computer use will be switched off/)
    ).toBeInTheDocument()
    expect(api.computerDriverUninstall).not.toHaveBeenCalled()
    const confirm = screen
      .getAllByRole("button", { name: "Uninstall" })
      .find((b) => b.closest("[role=alertdialog]"))!
    fireEvent.click(confirm)
    await waitFor(() => expect(api.computerDriverUninstall).toHaveBeenCalled())
  })

  /** The helper's permissions are only there to ask about while computer
   *  use is on; then each missing one can be requested — and codeg holding
   *  one itself is said, not held against anything. */
  it("shows the helper's permissions while computer use is on", async () => {
    mount()
    expect(
      await screen.findByText(
        "Switch computer use on to check and grant permissions."
      )
    ).toBeInTheDocument()
    expect(api.computerStatus).not.toHaveBeenCalled()

    api.computerStatus.mockResolvedValue(
      status({
        codeg: {
          accessibility: true,
          screenRecording: false,
          selfResponsible: true,
        },
      })
    )
    await waitFor(() =>
      expect(handlers.get("computer-tools-settings://changed")).toBeDefined()
    )
    act(() =>
      handlers.get("computer-tools-settings://changed")!(settings(true))
    )
    fireEvent.click(await screen.findByRole("button", { name: "Grant…" }))
    await waitFor(() =>
      expect(api.computerRequestPermission).toHaveBeenCalledWith(
        "screenRecording"
      )
    )
    expect(
      screen.getByText(/dodoer itself has Accessibility/)
    ).toBeInTheDocument()
  })

  /** In a browser session there is no screen here to manage: the switch and
   *  the sharing settings stay, the driver and permissions do not. */
  it("keeps only the settings in a browser session", async () => {
    api.computerAvailable.mockReturnValue(false)
    mount()
    expect(
      await screen.findByRole("switch", { name: "Enable computer use" })
    ).toBeInTheDocument()
    expect(screen.queryByText("Driver")).toBeNull()
    expect(screen.queryByText("Permissions")).toBeNull()
    expect(api.computerDriverInfo).not.toHaveBeenCalled()
  })

  /** A server that does not share its screen has no computer use to switch
   *  on: off, the switch is greyed out, and the page says it is the desktop
   *  app's. */
  it("greys the switch out where the server does not serve it", async () => {
    api.computerAvailable.mockReturnValue(false)
    mount()
    const toggle = await screen.findByRole("switch", {
      name: "Enable computer use",
    })
    await waitFor(() => expect(api.getComputerToolsSettings).toHaveBeenCalled())
    await act(async () => {})
    expect(toggle).toBeDisabled()
    expect(toggle).not.toBeChecked()
    expect(
      screen.getByText(enMessages.ComputerUse.settings.switch.unavailableHere)
    ).toBeInTheDocument()
    fireEvent.click(toggle)
    expect(api.setComputerToolsEnabled).not.toHaveBeenCalled()
  })

  /** Stored on where the server does not serve it: still switchable off,
   *  so it does not come on by itself once the server serves it. */
  it("lets a stored-on switch be turned off where it is not served", async () => {
    api.computerAvailable.mockReturnValue(false)
    api.getComputerToolsSettings.mockResolvedValue(settings(true))
    mount()
    const toggle = await screen.findByRole("switch", {
      name: "Enable computer use",
    })
    await waitFor(() => expect(toggle).toBeChecked())
    expect(toggle).not.toBeDisabled()
    expect(
      screen.getByText(enMessages.ComputerUse.settings.switch.unavailableHere)
    ).toBeInTheDocument()
    fireEvent.click(toggle)
    await waitFor(() =>
      expect(api.setComputerToolsEnabled).toHaveBeenCalledWith(false)
    )
    expect(api.setComputerToolsEnabled).not.toHaveBeenCalledWith(true)
  })

  /** Where it is served, no such note. */
  it("says nothing of the desktop app where it is served", async () => {
    mount()
    const toggle = await screen.findByRole("switch", {
      name: "Enable computer use",
    })
    await waitFor(() => expect(toggle).not.toBeDisabled())
    expect(
      screen.queryByText(enMessages.ComputerUse.settings.switch.unavailableHere)
    ).toBeNull()
  })

  /** 桌面版连远端服务器的窗口（#3447）：服务器没开放电脑操作，开关照样是
   *  这台电脑上 app 的、能打开，不写「这里用不了」；驱动和权限去问的是窗口
   *  连着的服务器，这里不显示。 */
  it("in a remote desktop window, switches this computer's computer use", async () => {
    api.computerAvailable.mockReturnValue(false)
    api.computerSettingsAreThisComputer.mockReturnValue(true)
    where.local = false
    api.getComputerToolsSettings.mockResolvedValue(settings(false))
    api.setComputerToolsEnabled.mockResolvedValue(settings(true))
    mount()
    const toggle = await screen.findByRole("switch", {
      name: "Enable computer use",
    })
    await waitFor(() => expect(toggle).not.toBeDisabled())
    expect(
      screen.queryByText(enMessages.ComputerUse.settings.switch.unavailableHere)
    ).toBeNull()
    expect(screen.queryByText("Driver")).toBeNull()
    expect(screen.queryByText("Permissions")).toBeNull()
    expect(api.computerDriverInfo).not.toHaveBeenCalled()
    fireEvent.click(toggle)
    await waitFor(() =>
      expect(api.setComputerToolsEnabled).toHaveBeenCalledWith(true)
    )
  })

  it("keeps the sharing settings in a browser session", async () => {
    api.computerAvailable.mockReturnValue(false)
    mount()
    await screen.findByRole("switch", { name: "Enable computer use" })
    expect(screen.queryByText("Driver")).toBeNull()
    expect(screen.queryByText("Permissions")).toBeNull()
    expect(api.computerDriverInfo).not.toHaveBeenCalled()
  })
})
