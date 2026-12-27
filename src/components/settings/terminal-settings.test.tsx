import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"

// Shared by the module mock and by `shellsResolving` below, so a test that
// re-stubs the call can vary the resolved shell without restating the rows.
// `vi.hoisted` because the `vi.mock` factory is lifted above every plain
// `const` in this file.
const shellOptions = vi.hoisted(() => [
  {
    id: "system",
    label_key: "terminalSystemDefault",
    value: null,
    exists: true,
    accepts_custom_path: false,
  },
  {
    id: "custom",
    label_key: "terminalShellCustom",
    value: null,
    exists: true,
    accepts_custom_path: true,
  },
])

vi.mock("@/lib/api", () => ({
  getSystemTerminalSettings: vi.fn(async () => ({
    default_shell: null,
    colorize_command_output: false,
  })),
  getAvailableTerminalShells: vi.fn(async () => ({
    resolved_shell: "/bin/zsh",
    options: shellOptions,
  })),
  updateSystemTerminalSettings: vi.fn(async (v: unknown) => v),
  probeTerminalShellPath: vi.fn(async () => true),
  getCliAccessStatus: vi.fn(async () => ({
    enabled: true,
    running: true,
    endpointFile: "/data/cli/endpoint-1.json",
  })),
  setCliAccessEnabled: vi.fn(),
  getCliToolStatus: vi.fn(async () => ({ method: "none", installed: false })),
  getSystemProxySettings: vi.fn(async () => ({
    enabled: false,
    proxy_url: null,
  })),
  updateSystemProxySettings: vi.fn(),
}))

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock("@/lib/transport", () => ({
  isDesktop: () => false,
  isRemoteDesktopMode: () => false,
}))

import { toast } from "sonner"

import {
  getAvailableTerminalShells,
  getSystemTerminalSettings,
  updateSystemTerminalSettings,
} from "@/lib/api"
import { TerminalSettings } from "./terminal-settings"
import enMessages from "@/i18n/messages/en.json"

function renderSettings() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <TerminalSettings />
    </NextIntlClientProvider>
  )
}

/** The options list as the backend returns it, resolving to `path`. */
function shellsResolving(path: string) {
  return { resolved_shell: path, options: shellOptions }
}

/**
 * The page is a stack of sections rendered through the shared
 * `SettingsSection` / `SettingCard` / `SettingRow` grammar, so what is worth
 * pinning is the wiring that grammar carries: every row's label resolves to the
 * control it names (a `SettingRow` with the `htmlFor` left off still looks
 * right and silently loses the association), and each section actually mounts.
 */
describe("TerminalSettings", () => {
  it("mounts every section and wires each row's label to its control", async () => {
    renderSettings()

    // Terminal section: the heading itself names the picker.
    const shell = await screen.findByLabelText("Default Terminal")
    expect(shell).toBeInTheDocument()
    expect(screen.getByText("Currently using: /bin/zsh")).toBeInTheDocument()

    // The page is called what the nav calls it, then one heading per section.
    expect(
      screen.getByRole("heading", { level: 1, name: "Terminal & network" })
    ).toBeInTheDocument()
    await screen.findByRole("heading", { name: "Network Proxy" })
    expect(
      screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)
    ).toEqual([
      "Default Terminal",
      "Colorize command output",
      "Command-line access",
      "Network Proxy",
    ])
  })

  /**
   * The command-color switch ships OFF and has to stay that way — forcing
   * color on the agent breaks machine parsing of everything the agent runs, so
   * an accidental default flip is the regression worth catching. The save also
   * has to carry `default_shell` back unchanged: both settings share one stored
   * row, so a payload missing it would wipe the user's shell choice.
   */
  it("defaults command color off and preserves the shell when toggling it", async () => {
    renderSettings()

    const colorize = await screen.findByLabelText("Colorize command output")
    expect(colorize).toHaveAttribute("data-state", "unchecked")

    fireEvent.click(colorize)

    await waitFor(() =>
      expect(colorize).toHaveAttribute("data-state", "checked")
    )
    expect(vi.mocked(updateSystemTerminalSettings)).toHaveBeenCalledWith({
      default_shell: null,
      colorize_command_output: true,
    })
  })

  /**
   * A failed load is the one state where the switch must not be operable. The
   * save replaces the whole stored row, so a toggle made before the row was
   * read would send `default_shell: null` — indistinguishable from "the user
   * picked the system shell" — and quietly discard a configured shell path.
   * The picker is already inert here; the switch has to be too.
   */
  it("keeps the command-color switch inert when the settings fail to load", async () => {
    vi.mocked(updateSystemTerminalSettings).mockClear()
    vi.mocked(getSystemTerminalSettings).mockRejectedValueOnce(
      new Error("backend unreachable")
    )

    renderSettings()

    const colorize = await screen.findByLabelText("Colorize command output")
    expect(colorize).toBeDisabled()

    fireEvent.click(colorize)

    await waitFor(() =>
      expect(
        screen.getByText(/Load failed: backend unreachable/)
      ).toBeInTheDocument()
    )
    expect(vi.mocked(updateSystemTerminalSettings)).not.toHaveBeenCalled()
    expect(colorize).toHaveAttribute("data-state", "unchecked")
  })

  /**
   * The other end of the same coupling: once a shell save has landed, the
   * color toggle has to echo the NEW shell back. The save is followed by a
   * fallible options refresh, and a failure there used to leave the remembered
   * shell one revision behind — so the next toggle would faithfully resend the
   * superseded value and undo a save the user watched succeed.
   */
  it("keeps a just-saved shell when the options refresh fails", async () => {
    vi.mocked(updateSystemTerminalSettings).mockClear()
    vi.mocked(toast.error).mockClear()
    // A stored path outside the option list renders the custom-path row, which
    // is the save route that needs no Select interaction.
    vi.mocked(getSystemTerminalSettings).mockResolvedValueOnce({
      default_shell: "/opt/fish",
      colorize_command_output: false,
    })

    renderSettings()

    const path = await screen.findByLabelText("Shell path")
    fireEvent.change(path, { target: { value: "/opt/fish2" } })

    // The save lands; only the refresh that follows it fails.
    vi.mocked(getAvailableTerminalShells).mockRejectedValueOnce(
      new Error("options unavailable")
    )
    // Several sections have a "Save"; this one sits in the input's own row.
    const shellRow = path.parentElement as HTMLElement
    fireEvent.click(within(shellRow).getByRole("button", { name: "Save" }))

    await waitFor(() =>
      expect(vi.mocked(updateSystemTerminalSettings)).toHaveBeenCalledWith({
        default_shell: "/opt/fish2",
        colorize_command_output: false,
      })
    )

    // ...and the user is not told the save failed. It didn't: the row is
    // written, the shell is already live. Reporting the refresh as a failed
    // save sends them to re-save a setting that is already stored.
    expect(vi.mocked(toast.error)).not.toHaveBeenCalled()

    const colorize = screen.getByLabelText("Colorize command output")
    await waitFor(() => expect(colorize).toBeEnabled())
    fireEvent.click(colorize)

    await waitFor(() =>
      expect(vi.mocked(updateSystemTerminalSettings)).toHaveBeenLastCalledWith({
        default_shell: "/opt/fish2",
        colorize_command_output: true,
      })
    )
  })

  /**
   * The mirror image of "preserves the shell when toggling it": changing the
   * shell has to send the color opt-in back as it was read. Every other test
   * here starts from color OFF, where a payload that drops it looks the same.
   */
  it("keeps command color on when a different shell is saved", async () => {
    vi.mocked(updateSystemTerminalSettings).mockClear()
    vi.mocked(getSystemTerminalSettings).mockResolvedValueOnce({
      default_shell: "/opt/fish",
      colorize_command_output: true,
    })

    renderSettings()

    const path = await screen.findByLabelText("Shell path")
    fireEvent.change(path, { target: { value: "/opt/fish2" } })
    const shellRow = path.parentElement as HTMLElement
    fireEvent.click(within(shellRow).getByRole("button", { name: "Save" }))

    await waitFor(() =>
      expect(vi.mocked(updateSystemTerminalSettings).mock.calls).toEqual([
        [{ default_shell: "/opt/fish2", colorize_command_output: true }],
      ])
    )
    expect(screen.getByLabelText("Colorize command output")).toHaveAttribute(
      "data-state",
      "checked"
    )
  })

  /**
   * The picker moves ahead of the save so it feels immediate, which makes a
   * REJECTED save the one state where it can name a shell nothing uses — not
   * the line under it, not a new terminal tab, not an agent's command. The
   * toast that said so scrolls away; the wrong selection does not.
   */
  it("puts the picker back when the save is rejected", async () => {
    vi.mocked(getSystemTerminalSettings).mockResolvedValueOnce({
      default_shell: "/opt/fish",
      colorize_command_output: false,
    })
    vi.mocked(getAvailableTerminalShells).mockResolvedValueOnce(
      shellsResolving("/opt/fish")
    )
    vi.mocked(updateSystemTerminalSettings).mockRejectedValueOnce(
      new Error("disk full")
    )

    renderSettings()

    // A stored path outside the option list selects the custom row, so there
    // is a second option to switch away to.
    const picker = await screen.findByLabelText("Default Terminal")
    expect(picker).toHaveTextContent("Custom path")

    fireEvent.keyDown(picker, { key: "Enter" })
    fireEvent.click(await screen.findByText("System default"))

    await waitFor(() =>
      expect(vi.mocked(updateSystemTerminalSettings)).toHaveBeenLastCalledWith({
        default_shell: null,
        colorize_command_output: false,
      })
    )
    await waitFor(() => expect(picker).toHaveTextContent("Custom path"))
    // The stored shell is untouched, so the line under the picker keeps
    // naming it — picker and line agree again.
    expect(screen.getByText("Currently using: /opt/fish")).toBeInTheDocument()
  })

  /**
   * "Currently using" is the only place the page says what the choice actually
   * resolves to, and the backend answers that per selection — so the page has
   * to re-read it after every save. Leaving the first answer on screen is what
   * made the line read as a constant (always the host's `COMSPEC`/`SHELL`)
   * however the picker was set, which reads as "this setting does nothing".
   */
  it("re-reads the resolved shell after a save", async () => {
    vi.mocked(getSystemTerminalSettings).mockResolvedValueOnce({
      default_shell: "/opt/fish",
      colorize_command_output: false,
    })
    vi.mocked(getAvailableTerminalShells).mockResolvedValueOnce(
      shellsResolving("/opt/fish")
    )

    renderSettings()

    expect(
      await screen.findByText("Currently using: /opt/fish")
    ).toBeInTheDocument()

    const path = screen.getByLabelText("Shell path")
    fireEvent.change(path, { target: { value: "/opt/fish2" } })
    vi.mocked(getAvailableTerminalShells).mockResolvedValueOnce(
      shellsResolving("/opt/fish2")
    )
    const shellRow = path.parentElement as HTMLElement
    fireEvent.click(within(shellRow).getByRole("button", { name: "Save" }))

    await waitFor(() =>
      expect(
        screen.getByText("Currently using: /opt/fish2")
      ).toBeInTheDocument()
    )
  })
})
