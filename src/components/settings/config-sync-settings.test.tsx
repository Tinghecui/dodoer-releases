import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// Flipped per-test. The panel is runtime-agnostic now, so the only thing
// `desktop: false` can still catch here is a re-introduced `return null` gate —
// which is exactly what the availability tests below are for. The runtime
// branch itself lives in `@/lib/config-sync` (mocked in this file) and is
// pinned by `src/lib/config-sync.test.ts`.
const env = vi.hoisted(() => ({
  desktop: true,
  remoteId: null as string | null,
  portal: false,
  asked: false,
}))

// 门户模式由 Cowork 信息里的 portal 决定（#1648）。`asked`：信息还没读到时
// 就点了，被拒以后再问服务器一次，答的是不是门户。
vi.mock("@/lib/cowork/info", () => {
  const info = (portal: boolean) =>
    portal
      ? {
          product: "Cowork",
          projectsRoot: null,
          portal: true,
          updateDisabled: false,
        }
      : null
  return {
    useCoworkInfo: () => info(env.portal),
    loadCoworkInfo: async () => info(env.portal || env.asked),
  }
})

vi.mock("@/lib/platform", () => ({
  isDesktop: () => env.desktop,
  isLocalDesktop: () => env.desktop,
  openUrl: vi.fn(),
}))

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: vi.fn(), subscribe: vi.fn() }),
  isDesktop: () => env.desktop,
  isRemoteDesktopMode: () => env.remoteId !== null,
  getActiveRemoteConnectionId: () => env.remoteId,
}))

// Captured so a test can push a background-sync status frame.
let statusHandler: ((e: unknown) => void) | null = null

vi.mock("@/lib/config-sync", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/config-sync")>(
      "@/lib/config-sync"
    )
  return {
    ...actual,
    getConfigSyncSettings: vi.fn(),
    getConfigSyncState: vi.fn(),
    updateConfigSyncSettings: vi.fn(),
    testConfigSyncConnection: vi.fn(),
    uploadConfigNow: vi.fn(),
    peekRemoteConfig: vi.fn(),
    downloadAndApplyConfig: vi.fn(),
    exportConfigToFile: vi.fn(),
    pickConfigFileToImport: vi.fn(),
    importPickedConfig: vi.fn(),
    listConfigRollbacks: vi.fn(),
    applyConfigRollback: vi.fn(),
    listenConfigSyncStatus: vi.fn(async (handler: (e: unknown) => void) => {
      statusHandler = handler
      return () => {}
    }),
  }
})

const toastError = vi.fn()
const toastSuccess = vi.fn()
vi.mock("sonner", () => ({
  toast: {
    success: (m: string, ...options: unknown[]) => toastSuccess(m, ...options),
    error: (m: string) => toastError(m),
    message: vi.fn(),
  },
}))

import { ConfigSyncSettings } from "./config-sync-settings"
import enMessages from "@/i18n/messages/en.json"
import {
  applyConfigRollback,
  downloadAndApplyConfig,
  exportConfigToFile,
  getConfigSyncSettings,
  getConfigSyncState,
  importPickedConfig,
  listConfigRollbacks,
  peekRemoteConfig,
  pickConfigFileToImport,
  testConfigSyncConnection,
  updateConfigSyncSettings,
  uploadConfigNow,
} from "@/lib/config-sync"

const t = enMessages.ConfigSyncSettings

const SAVED = {
  enabled: true,
  serverUrl: "https://dav.example.com/dav/",
  username: "alice",
  hasPassword: true,
  encrypt: false,
  hasPassphrase: false,
  remoteDir: "codeg",
  profile: "default",
  autoSync: true,
  intervalMinutes: 5,
}

/** The shape `pickConfigFileToImport` returns on a local desktop. */
function pickedPath(counts: Record<string, number> = { modelProviders: 3 }) {
  return {
    source: {
      kind: "path" as const,
      path: "/tmp/config.json",
      label: "/tmp/config.json",
    },
    preview: { manifest: manifest(), counts },
  }
}

function manifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    encryption: "none",
    createdAt: "2026-06-06T10:00:00Z",
    appVersion: "0.30.0",
    sourceDevice: "work-laptop",
    config: { size: 2048, sha256: "abc" },
    counts: { modelProviders: 3, preferences: 7 },
    ...overrides,
  }
}

function renderPanel() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ConfigSyncSettings />
    </NextIntlClientProvider>
  )
}

/** Render and wait until the saved settings have populated the form. */
async function renderLoaded() {
  const view = renderPanel()
  await screen.findByRole("button", { name: t.saveButton })
  return view
}

beforeEach(() => {
  vi.clearAllMocks()
  statusHandler = null
  env.desktop = true
  env.remoteId = null
  env.portal = false
  env.asked = false
  vi.mocked(getConfigSyncSettings).mockResolvedValue({ ...SAVED })
  vi.mocked(getConfigSyncState).mockResolvedValue({
    lastUploadedSha256: null,
    lastUploadedTarget: null,
    lastSyncAt: null,
    lastError: null,
  })
  vi.mocked(updateConfigSyncSettings).mockResolvedValue({ ...SAVED })
  vi.mocked(listConfigRollbacks).mockResolvedValue([])
})

describe("ConfigSyncSettings — availability", () => {
  /// Regression: the panel used to `return null` for anything but a local
  /// desktop window, because the commands were registered on the Tauri
  /// runtime only. They exist on the HTTP API now, and a browser pointed at a
  /// codeg-server has exactly the same configuration worth syncing.
  it("renders in a browser, where the commands now exist too", async () => {
    env.desktop = false
    renderPanel()
    await screen.findByRole("button", { name: t.saveButton })
    expect(getConfigSyncSettings).toHaveBeenCalled()
  })

  it("renders for a remote-desktop window", async () => {
    env.remoteId = "remote-1"
    renderPanel()
    await screen.findByRole("button", { name: t.saveButton })
  })

  it("shows the file actions even before WebDAV is set up", async () => {
    vi.mocked(getConfigSyncSettings).mockResolvedValue({
      ...SAVED,
      enabled: false,
    })
    renderPanel()
    await screen.findByRole("button", { name: t.exportButton })
    expect(
      screen.queryByRole("button", { name: t.uploadButton })
    ).not.toBeInTheDocument()
  })
})

describe("ConfigSyncSettings — credentials", () => {
  it("sends a null password when the field is untouched, keeping the stored one", async () => {
    await renderLoaded()
    fireEvent.click(screen.getByRole("button", { name: t.saveButton }))
    await waitFor(() => expect(updateConfigSyncSettings).toHaveBeenCalled())
    expect(vi.mocked(updateConfigSyncSettings).mock.calls[0][0]).toMatchObject({
      username: "alice",
      password: null,
    })
  })

  it("sends a typed password and then clears the field", async () => {
    const { container } = await renderLoaded()
    const password = container.querySelector(
      "#config-sync-password"
    ) as HTMLInputElement
    fireEvent.change(password, { target: { value: "s3cret" } })
    fireEvent.click(screen.getByRole("button", { name: t.saveButton }))
    await waitFor(() => expect(updateConfigSyncSettings).toHaveBeenCalled())
    expect(vi.mocked(updateConfigSyncSettings).mock.calls[0][0]).toMatchObject({
      password: "s3cret",
    })
    // Cleared so a second save does not resend a value the user cannot see.
    await waitFor(() => expect(password.value).toBe(""))
  })

  /// Regression: every control including Save lives inside the block the
  /// switch hides, so a toggle that only moved local state could be turned on
  /// but never off — the uploader kept running against settings the panel
  /// showed as disabled.
  it("persists the master switch on click, so sync can be turned off", async () => {
    vi.mocked(updateConfigSyncSettings).mockResolvedValue({
      ...SAVED,
      enabled: false,
    })
    await renderLoaded()
    fireEvent.click(screen.getByRole("switch", { name: t.webdavTitle }))
    await waitFor(() => expect(updateConfigSyncSettings).toHaveBeenCalled())
    expect(vi.mocked(updateConfigSyncSettings).mock.calls[0][0]).toMatchObject({
      enabled: false,
    })
    // The credential form (and with it the Save button) is gone; the change
    // must already be stored.
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: t.saveButton })
      ).not.toBeInTheDocument()
    )
  })

  /// The backend refuses to send a saved password to an account it was not
  /// typed for, so the field must stop offering to reuse it.
  it("asks for the password again once the account is edited", async () => {
    const { container } = await renderLoaded()
    const password = container.querySelector(
      "#config-sync-password"
    ) as HTMLInputElement
    expect(password.placeholder).toBe(t.passwordKeep)

    fireEvent.change(container.querySelector("#config-sync-url")!, {
      target: { value: "https://dav.other.example/dav/" },
    })
    await waitFor(() =>
      expect(password.placeholder).toBe(t.passwordPlaceholder)
    )
  })

  it("disables the remote actions until a server and user are filled in", async () => {
    vi.mocked(getConfigSyncSettings).mockResolvedValue({
      ...SAVED,
      serverUrl: "",
      username: "",
      hasPassword: false,
    })
    await renderLoaded()
    expect(screen.getByRole("button", { name: t.saveButton })).toBeDisabled()
    expect(screen.getByRole("button", { name: t.uploadButton })).toBeDisabled()
    // 按钮灰着要说清缺什么（#743）
    expect(screen.getByText(t.credentialsMissingHint)).toBeInTheDocument()
  })

  it("hides the missing-fields hint once server and user are filled in", async () => {
    await renderLoaded()
    expect(screen.queryByText(t.credentialsMissingHint)).not.toBeInTheDocument()
  })

  /// #743：地址不合法时，提示要说地址，不能说成远程目录；地址框标红，改了就恢复。
  it("blames the server address when the backend says the URL is invalid", async () => {
    vi.mocked(testConfigSyncConnection).mockRejectedValue({
      code: "invalid_input",
      message: "invalid WebDAV server URL",
      i18n_key: "configSync.error.invalidUrl",
    })
    const { container } = await renderLoaded()
    const url = container.querySelector("#config-sync-url") as HTMLInputElement
    fireEvent.change(url, { target: { value: "not a url" } })
    fireEvent.click(screen.getByRole("button", { name: t.testButton }))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        enMessages.configSync.error.invalidUrl
      )
    )
    expect(toastError).not.toHaveBeenCalledWith(
      enMessages.configSync.error.remotePath
    )
    expect(url).toHaveAttribute("aria-invalid", "true")

    fireEvent.change(url, { target: { value: "https://dav.example.com/" } })
    expect(url).not.toHaveAttribute("aria-invalid", "true")
  })
})

describe("ConfigSyncSettings — restore from remote", () => {
  it("never downloads without a confirmation naming the source snapshot", async () => {
    vi.mocked(peekRemoteConfig).mockResolvedValue(manifest())
    await renderLoaded()
    fireEvent.click(screen.getByRole("button", { name: t.restoreButton }))
    await screen.findByText(t.restoreConfirmTitle)
    expect(downloadAndApplyConfig).not.toHaveBeenCalled()
    expect(screen.getByText(/work-laptop/)).toBeInTheDocument()

    vi.mocked(downloadAndApplyConfig).mockResolvedValue({
      manifest: manifest(),
      applied: { domains: { modelProviders: 3 }, total: 3 },
      rollbackPath: null,
    })
    fireEvent.click(
      screen.getByRole("button", { name: t.restoreConfirmAction })
    )
    await waitFor(() => expect(downloadAndApplyConfig).toHaveBeenCalled())
  })

  it("reports an empty remote instead of opening the dialog", async () => {
    vi.mocked(peekRemoteConfig).mockResolvedValue(null)
    await renderLoaded()
    fireEvent.click(screen.getByRole("button", { name: t.restoreButton }))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(t.noRemoteSnapshot)
    )
    expect(screen.queryByText(t.restoreConfirmTitle)).not.toBeInTheDocument()
  })
})

describe("ConfigSyncSettings — file import", () => {
  it("previews the file and applies it only after confirmation", async () => {
    const picked = pickedPath()
    vi.mocked(pickConfigFileToImport).mockResolvedValue(picked)
    vi.mocked(importPickedConfig).mockResolvedValue({
      applied: { domains: { modelProviders: 3 }, total: 3 },
      rollbackPath: null,
    })
    await renderLoaded()
    fireEvent.click(screen.getByRole("button", { name: t.importButton }))
    await screen.findByText(t.importConfirmTitle)
    expect(importPickedConfig).not.toHaveBeenCalled()

    // Regression: the confirm button used to be gated on a `preview.importable`
    // field the backend never sends, so it was `undefined` on every real file
    // and importing was impossible.
    const confirm = screen.getByRole("button", {
      name: t.importConfirmAction,
    })
    expect(confirm).toBeEnabled()
    fireEvent.click(confirm)
    await waitFor(() =>
      expect(importPickedConfig).toHaveBeenCalledWith(picked.source)
    )
  })

  it("says when assistants were renamed on the way in", async () => {
    vi.mocked(pickConfigFileToImport).mockResolvedValue(pickedPath())
    vi.mocked(importPickedConfig).mockResolvedValue({
      applied: { domains: { assistants: 2 }, total: 2, renamed: 1 },
      rollbackPath: null,
    })
    await renderLoaded()
    fireEvent.click(screen.getByRole("button", { name: t.importButton }))
    await screen.findByText(t.importConfirmTitle)
    fireEvent.click(screen.getByRole("button", { name: t.importConfirmAction }))
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled())
    const [, options] =
      toastSuccess.mock.calls[toastSuccess.mock.calls.length - 1]
    expect(options.description).toContain(t.restartHint)
    expect(options.description).toContain("1 assistant was renamed")
  })

  /// The panel is deliberately blind to which runtime produced the pick: it
  /// hands the `source` back exactly as given. Which source a real browser
  /// produces is decided inside `@/lib/config-sync` — mocked here — and is
  /// pinned by `config-sync.test.ts` instead, where the branch actually lives.
  it("passes a by-content source straight back, untouched", async () => {
    const picked = {
      source: {
        kind: "content" as const,
        content: '{"schemaVersion":1,"domains":{}}',
        label: "codeg-config.json",
      },
      preview: { manifest: manifest(), counts: { quickMessages: 1 } },
    }
    vi.mocked(pickConfigFileToImport).mockResolvedValue(picked)
    vi.mocked(importPickedConfig).mockResolvedValue({
      applied: { domains: { quickMessages: 1 }, total: 1 },
      rollbackPath: null,
    })
    await renderLoaded()
    fireEvent.click(screen.getByRole("button", { name: t.importButton }))
    await screen.findByText(t.importConfirmTitle)
    fireEvent.click(screen.getByRole("button", { name: t.importConfirmAction }))
    await waitFor(() =>
      expect(importPickedConfig).toHaveBeenCalledWith(picked.source)
    )
  })

  /// `peek` recounts the payload; the file's own manifest is just a claim.
  it("counts what will be applied, not what the file says about itself", async () => {
    vi.mocked(pickConfigFileToImport).mockResolvedValue({
      ...pickedPath({ modelProviders: 2 }),
      preview: {
        manifest: manifest({ counts: { modelProviders: 99 } }),
        counts: { modelProviders: 2 },
      },
    })
    await renderLoaded()
    fireEvent.click(screen.getByRole("button", { name: t.importButton }))
    await screen.findByText(t.importConfirmTitle)
    expect(screen.getByText("2 model providers")).toBeInTheDocument()
    expect(screen.queryByText("99 model providers")).not.toBeInTheDocument()
  })

  it("reports a file the backend refused instead of opening a dialog", async () => {
    vi.mocked(pickConfigFileToImport).mockRejectedValue(
      new Error("Not a codeg config snapshot")
    )
    await renderLoaded()
    fireEvent.click(screen.getByRole("button", { name: t.importButton }))
    await waitFor(() => expect(toastError).toHaveBeenCalled())
    expect(screen.queryByText(t.importConfirmTitle)).not.toBeInTheDocument()
  })

  it("stays quiet when the file dialog is dismissed", async () => {
    vi.mocked(pickConfigFileToImport).mockResolvedValue(null)
    await renderLoaded()
    fireEvent.click(screen.getByRole("button", { name: t.importButton }))
    await waitFor(() => expect(pickConfigFileToImport).toHaveBeenCalled())
    expect(screen.queryByText(t.importConfirmTitle)).not.toBeInTheDocument()
    expect(toastError).not.toHaveBeenCalled()
  })
})

describe("ConfigSyncSettings — encryption", () => {
  it("asks for a passphrase only once encryption is switched on", async () => {
    const { container } = await renderLoaded()
    expect(
      container.querySelector("#config-sync-passphrase")
    ).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("switch", { name: t.encryptLabel }))
    await waitFor(() =>
      expect(
        container.querySelector("#config-sync-passphrase")
      ).toBeInTheDocument()
    )
    // And the warning stops claiming the upload is plaintext.
    expect(screen.queryByText(t.plaintextWarning)).not.toBeInTheDocument()
    expect(screen.getByText(t.encryptedNotice)).toBeInTheDocument()
  })

  it("sends the typed passphrase and then clears the field", async () => {
    vi.mocked(getConfigSyncSettings).mockResolvedValue({
      ...SAVED,
      encrypt: true,
      hasPassphrase: false,
    })
    vi.mocked(updateConfigSyncSettings).mockResolvedValue({
      ...SAVED,
      encrypt: true,
      hasPassphrase: true,
    })
    const { container } = await renderLoaded()
    const passphrase = container.querySelector(
      "#config-sync-passphrase"
    ) as HTMLInputElement
    expect(passphrase.placeholder).toBe(t.passphrasePlaceholder)

    fireEvent.change(passphrase, { target: { value: "correct horse" } })
    fireEvent.click(screen.getByRole("button", { name: t.saveButton }))
    await waitFor(() => expect(updateConfigSyncSettings).toHaveBeenCalled())
    expect(vi.mocked(updateConfigSyncSettings).mock.calls[0][0]).toMatchObject({
      encrypt: true,
      passphrase: "correct horse",
    })
    await waitFor(() => expect(passphrase.value).toBe(""))
    // Stored now, so an untouched field means "keep it".
    await waitFor(() => expect(passphrase.placeholder).toBe(t.passphraseKeep))
  })

  /// A passphrase typed and then withdrawn — the switch goes back off before
  /// Save — must not be stored. The field is hidden at that point, so state
  /// left behind there would ride along on a later Save about something else
  /// entirely, and `hasPassphrase` would then claim a protection the user
  /// never confirmed.
  it("drops a typed passphrase when encryption is switched back off", async () => {
    const { container } = await renderLoaded()
    fireEvent.click(screen.getByRole("switch", { name: t.encryptLabel }))
    const passphrase = (await waitFor(() => {
      const field = container.querySelector("#config-sync-passphrase")
      expect(field).toBeInTheDocument()
      return field
    })) as HTMLInputElement
    fireEvent.change(passphrase, { target: { value: "withdrawn" } })

    fireEvent.click(screen.getByRole("switch", { name: t.encryptLabel }))
    await waitFor(() =>
      expect(
        container.querySelector("#config-sync-passphrase")
      ).not.toBeInTheDocument()
    )

    fireEvent.click(screen.getByRole("button", { name: t.saveButton }))
    await waitFor(() => expect(updateConfigSyncSettings).toHaveBeenCalled())
    expect(vi.mocked(updateConfigSyncSettings).mock.calls[0][0]).toMatchObject({
      encrypt: false,
      // `null` is "unchanged", which leaves whatever is already stored alone —
      // that copy is what still decrypts the snapshot on the remote.
      passphrase: null,
    })
  })
})

describe("ConfigSyncSettings — a file dialog does not gate the panel", () => {
  /// A dialog is open for as long as the user is reading their filesystem, and
  /// on an engine with no `cancel` event a dismissed one never reports back at
  /// all (see `pickLocalFile`). Disabling the section for the duration would
  /// therefore mean a Settings page that can be bricked by pressing Import and
  /// pressing Escape. Nothing is written until the confirmation dialog, so
  /// there is nothing here worth locking.
  it("leaves every other action usable while the picker is open", async () => {
    // Never resolves — exactly the dismissed-picker case.
    vi.mocked(pickConfigFileToImport).mockReturnValue(new Promise(() => {}))
    await renderLoaded()

    fireEvent.click(screen.getByRole("button", { name: t.importButton }))

    await waitFor(() =>
      expect(screen.getByRole("button", { name: t.saveButton })).toBeEnabled()
    )
    expect(screen.getByRole("button", { name: t.exportButton })).toBeEnabled()
    expect(screen.getByRole("button", { name: t.testButton })).toBeEnabled()
    expect(screen.getByRole("switch", { name: t.webdavTitle })).toBeEnabled()
  })
})

describe("ConfigSyncSettings — the master switch is not a Save button", () => {
  /// It has to write something (see the handler's comment), but a credential
  /// typed into a field and never submitted is not part of that something.
  /// Otherwise a user who types a password, thinks better of it and turns sync
  /// OFF has just stored the password instead of discarding it.
  it("does not submit a typed password or passphrase", async () => {
    const { container } = await renderLoaded()
    const password = container.querySelector(
      "#config-sync-password"
    ) as HTMLInputElement
    fireEvent.change(password, { target: { value: "half-typed" } })

    fireEvent.click(screen.getByRole("switch", { name: t.webdavTitle }))
    await waitFor(() => expect(updateConfigSyncSettings).toHaveBeenCalled())
    const sent = vi.mocked(updateConfigSyncSettings).mock.calls[0][0]
    expect(sent).toMatchObject({ enabled: false, password: null })
    expect(JSON.stringify(sent)).not.toContain("half-typed")

    // And the text survives, so the explicit Save the user may still want is
    // one click away rather than retyped.
    await waitFor(() => expect(password.value).toBe("half-typed"))
  })
})

describe("ConfigSyncSettings — rollback snapshots", () => {
  const SNAPSHOT = {
    id: "config-20260606T120000000",
    createdAt: "2026-06-06T12:00:00Z",
    size: 4096,
    counts: { modelProviders: 2 },
  }

  const OLDER = {
    id: "config-20260601T090000000",
    createdAt: "2026-06-01T09:00:00Z",
    size: 2048,
    counts: { quickMessages: 5 },
  }

  /**
   * The restore points live behind the entry on the file-actions row — a list
   * of up to ten of them inline pushed everything else off the panel. Opens it
   * and hands back one undo button per listed snapshot, in list order.
   */
  async function openRollbackList() {
    fireEvent.click(
      await screen.findByRole("button", { name: new RegExp(t.rollbackTitle) })
    )
    return screen.findAllByRole("button", { name: t.rollbackAction })
  }

  it("hides the entry when there is nothing to undo", async () => {
    await renderLoaded()
    expect(screen.queryByText(t.rollbackTitle)).not.toBeInTheDocument()
  })

  /// Regression: every import and restore wrote a pre-apply snapshot and
  /// returned its path, but nothing listed or applied one — the safety net
  /// existed on disk and was unreachable from the product.
  it("lists saved configurations and applies the one that was picked", async () => {
    vi.mocked(listConfigRollbacks).mockResolvedValue([SNAPSHOT, OLDER])
    vi.mocked(applyConfigRollback).mockResolvedValue({
      applied: { domains: { quickMessages: 5 }, total: 5 },
      rollbackPath: null,
    })
    await renderLoaded()
    const [, undoOlder] = await openRollbackList()
    expect(screen.getByText("2 model providers")).toBeInTheDocument()
    expect(screen.getByText("5 quick messages")).toBeInTheDocument()

    // The second row, so the id travelling to the backend proves the rows are
    // wired to their own snapshot rather than to whichever one is first.
    fireEvent.click(undoOlder)
    await screen.findByText(t.rollbackConfirmTitle)
    expect(applyConfigRollback).not.toHaveBeenCalled()

    fireEvent.click(
      screen.getByRole("button", { name: t.rollbackConfirmAction })
    )
    await waitFor(() =>
      expect(applyConfigRollback).toHaveBeenCalledWith(OLDER.id)
    )
  })

  /// The undo writes its own rollback point, so the list has to be re-read
  /// rather than left showing the state from before the click.
  it("re-reads the list after an undo", async () => {
    vi.mocked(listConfigRollbacks).mockResolvedValue([SNAPSHOT])
    vi.mocked(applyConfigRollback).mockResolvedValue({
      applied: { domains: {}, total: 0 },
      rollbackPath: null,
    })
    await renderLoaded()
    const [undo] = await openRollbackList()
    expect(listConfigRollbacks).toHaveBeenCalledTimes(1)

    fireEvent.click(undo)
    await screen.findByText(t.rollbackConfirmTitle)
    fireEvent.click(
      screen.getByRole("button", { name: t.rollbackConfirmAction })
    )
    await waitFor(() => expect(listConfigRollbacks).toHaveBeenCalledTimes(2))
  })

  /// A snapshot pruned since the list was drawn must leave the list rather
  /// than sit there offering a button that fails every time.
  it("drops a snapshot the backend can no longer find", async () => {
    vi.mocked(listConfigRollbacks).mockResolvedValueOnce([SNAPSHOT])
    vi.mocked(applyConfigRollback).mockRejectedValue(
      new Error("That rollback snapshot is no longer on this machine")
    )
    vi.mocked(listConfigRollbacks).mockResolvedValue([])
    await renderLoaded()
    const [undo] = await openRollbackList()

    fireEvent.click(undo)
    await screen.findByText(t.rollbackConfirmTitle)
    fireEvent.click(
      screen.getByRole("button", { name: t.rollbackConfirmAction })
    )
    await waitFor(() => expect(toastError).toHaveBeenCalled())
    await waitFor(() =>
      expect(screen.queryByText(t.rollbackTitle)).not.toBeInTheDocument()
    )
  })
})

describe("ConfigSyncSettings — background status", () => {
  it("reflects an upload performed by the periodic loop", async () => {
    await renderLoaded()
    expect(screen.getByText(t.neverSynced)).toBeInTheDocument()
    act(() => {
      statusHandler?.({ lastSyncAt: "2026-06-06T12:00:00Z", lastError: null })
    })
    await waitFor(() =>
      expect(screen.queryByText(t.neverSynced)).not.toBeInTheDocument()
    )
  })

  it("surfaces the last background failure", async () => {
    await renderLoaded()
    act(() => {
      statusHandler?.({ lastSyncAt: null, lastError: "connection refused" })
    })
    await screen.findByText(/connection refused/)
  })
})

describe("ConfigSyncSettings — load failure", () => {
  const tSystem = enMessages.SystemSettings

  /// Regression: a failed read used to mark the panel loaded with every field
  /// at its default, and the master switch saves the whole form on click —
  /// one flip overwrote the stored server, folder and schedule.
  it("locks the WebDAV controls and offers a retry until the read succeeds", async () => {
    vi.mocked(getConfigSyncSettings).mockRejectedValueOnce(
      new Error("server unreachable")
    )
    renderPanel()

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent(/Load failed: .*server unreachable/)
    const toggle = screen.getByRole("switch", { name: t.webdavTitle })
    expect(toggle).toBeDisabled()
    expect(
      screen.queryByRole("button", { name: t.saveButton })
    ).not.toBeInTheDocument()
    fireEvent.click(toggle)
    expect(updateConfigSyncSettings).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: tSystem.retry }))
    await screen.findByRole("button", { name: t.saveButton })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByRole("switch", { name: t.webdavTitle })).toBeEnabled()
    expect(
      (document.querySelector("#config-sync-url") as HTMLInputElement).value
    ).toBe(SAVED.serverUrl)

    fireEvent.click(screen.getByRole("button", { name: t.saveButton }))
    await waitFor(() => expect(updateConfigSyncSettings).toHaveBeenCalled())
    expect(vi.mocked(updateConfigSyncSettings).mock.calls[0][0]).toMatchObject({
      serverUrl: SAVED.serverUrl,
      username: SAVED.username,
    })
  })

  it("hides the form while a reload is pending and after it fails", async () => {
    const view = await renderLoaded()

    // A new translator (locale switch) reads the settings again.
    let fail!: (err: Error) => void
    vi.mocked(getConfigSyncSettings).mockReturnValueOnce(
      new Promise((_, reject) => (fail = reject))
    )
    view.rerender(
      <NextIntlClientProvider locale="en" messages={{ ...enMessages }}>
        <ConfigSyncSettings />
      </NextIntlClientProvider>
    )
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: t.saveButton })
      ).not.toBeInTheDocument()
    )
    expect(screen.getByRole("switch", { name: t.webdavTitle })).toBeDisabled()

    await act(async () => fail(new Error("server unreachable")))
    await screen.findByRole("alert")
    expect(
      screen.queryByRole("button", { name: t.saveButton })
    ).not.toBeInTheDocument()
    expect(updateConfigSyncSettings).not.toHaveBeenCalled()
  })

  it("shows no failure notice and keeps saving when the read succeeds", async () => {
    await renderLoaded()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: tSystem.retry })
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: t.saveButton }))
    await waitFor(() => expect(updateConfigSyncSettings).toHaveBeenCalled())
  })
})

describe("ConfigSyncSettings — export warns about API keys first", () => {
  // 导出的文件里有模型服务商的 API 密钥明文：先弹确认框说清楚，
  // 并让用户可以选不导出密钥（#1113）。
  it("asks before exporting and exports with keys by default", async () => {
    vi.mocked(exportConfigToFile).mockResolvedValue({ path: "x", counts: {} })
    await renderLoaded()

    fireEvent.click(screen.getByRole("button", { name: t.exportButton }))

    expect(await screen.findByText(t.exportConfirmTitle)).toBeInTheDocument()
    expect(screen.getByText(t.exportConfirmBody)).toBeInTheDocument()
    expect(exportConfigToFile).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: t.exportConfirmAction }))
    await waitFor(() =>
      expect(exportConfigToFile).toHaveBeenCalledWith({ includeSecrets: true })
    )
  })

  it("leaves the keys out when the user ticks the box", async () => {
    vi.mocked(exportConfigToFile).mockResolvedValue({ path: "x", counts: {} })
    await renderLoaded()

    fireEvent.click(screen.getByRole("button", { name: t.exportButton }))
    fireEvent.click(
      await screen.findByRole("checkbox", { name: t.exportOmitSecrets })
    )
    fireEvent.click(screen.getByRole("button", { name: t.exportConfirmAction }))

    await waitFor(() =>
      expect(exportConfigToFile).toHaveBeenCalledWith({ includeSecrets: false })
    )
  })

  it("does nothing when the user cancels", async () => {
    await renderLoaded()

    fireEvent.click(screen.getByRole("button", { name: t.exportButton }))
    fireEvent.click(await screen.findByRole("button", { name: t.cancel }))

    await waitFor(() =>
      expect(screen.queryByText(t.exportConfirmTitle)).not.toBeInTheDocument()
    )
    expect(exportConfigToFile).not.toHaveBeenCalled()
  })
})

describe("ConfigSyncSettings — portal mode blocks export and upload", () => {
  // 门户模式下服务器拒绝导出和上传（会带走 API 密钥明文）：按钮置灰、
  // 写明原因，而不是点了以后什么都没发生（#1648）。
  it("greys out export and upload and says why", async () => {
    env.portal = true
    await renderLoaded()

    const exportButton = screen.getByRole("button", { name: t.exportButton })
    expect(exportButton).toBeDisabled()
    expect(screen.getByText(t.portalExportDisabled)).toBeInTheDocument()
    fireEvent.click(exportButton)
    expect(screen.queryByText(t.exportConfirmTitle)).not.toBeInTheDocument()

    expect(screen.getByRole("button", { name: t.uploadButton })).toBeDisabled()
    expect(screen.getByText(t.portalUploadDisabled)).toBeInTheDocument()
  })

  it("keeps export and upload enabled outside the portal", async () => {
    await renderLoaded()
    expect(screen.getByRole("button", { name: t.exportButton })).toBeEnabled()
    expect(screen.getByRole("button", { name: t.uploadButton })).toBeEnabled()
    expect(screen.queryByText(t.portalExportDisabled)).not.toBeInTheDocument()
  })

  it("explains a permission_denied export instead of echoing the server", async () => {
    env.asked = true
    vi.mocked(exportConfigToFile).mockRejectedValue({
      code: "permission_denied",
      message:
        "Config export is disabled behind the Cowork portal: it would export the stored API keys",
    })
    await renderLoaded()

    fireEvent.click(screen.getByRole("button", { name: t.exportButton }))
    fireEvent.click(
      await screen.findByRole("button", { name: t.exportConfirmAction })
    )
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(t.portalExportDisabled)
    )
  })

  it("explains a permission_denied upload instead of echoing the server", async () => {
    env.asked = true
    vi.mocked(uploadConfigNow).mockRejectedValue({
      code: "permission_denied",
      message:
        "Config sync upload is disabled behind the Cowork portal: it would export the stored API keys",
    })
    await renderLoaded()

    fireEvent.click(screen.getByRole("button", { name: t.uploadButton }))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(t.portalUploadDisabled)
    )
  })

  // 写文件被系统拒绝，和门户拒绝导出是同一个代号（permission_denied）
  const DENIED = {
    code: "permission_denied",
    message: "Permission denied",
    detail: "Permission denied (os error 13)",
  }

  it("says the folder is not writable when that is what stopped the export", async () => {
    vi.mocked(exportConfigToFile).mockRejectedValue(DENIED)
    await renderLoaded()

    fireEvent.click(screen.getByRole("button", { name: t.exportButton }))
    fireEvent.click(
      await screen.findByRole("button", { name: t.exportConfirmAction })
    )
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(toastError).toHaveBeenCalledWith(t.exportNoPermission)
  })

  it("does not blame a folder in a browser, which picks none", async () => {
    env.desktop = false
    vi.mocked(exportConfigToFile).mockRejectedValue(DENIED)
    await renderLoaded()

    fireEvent.click(screen.getByRole("button", { name: t.exportButton }))
    fireEvent.click(
      await screen.findByRole("button", { name: t.exportConfirmAction })
    )
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(toastError).toHaveBeenCalledWith(DENIED.detail)
  })

  it("does not blame the portal for an upload refused elsewhere", async () => {
    vi.mocked(uploadConfigNow).mockRejectedValue(DENIED)
    await renderLoaded()

    fireEvent.click(screen.getByRole("button", { name: t.uploadButton }))
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(toastError).toHaveBeenCalledWith(DENIED.detail)
  })
})

describe("ConfigSyncSettings — the password store cannot be used", () => {
  const UNREADABLE = {
    code: "io_error",
    message: "Failed to read the config sync credentials",
    detail: "token store /data/tokens.json is not readable JSON",
    i18n_key: "configSync.error.credentialsUnreadable",
  }
  const { credentialsUnreadable, credentialsUnreadableOnServer } =
    enMessages.configSync.error
  const SAID = `${credentialsUnreadableOnServer} (${UNREADABLE.detail})`
  /** What the backend answers while the store will not open. */
  const LOCKED = {
    ...SAVED,
    hasPassword: false,
    credentialsError: UNREADABLE,
  }
  const win = window as unknown as Record<string, unknown>
  afterEach(() => {
    delete win.__TAURI_INTERNALS__
  })

  it.each([
    ["on the server", false, credentialsUnreadableOnServer],
    ["on this computer", true, credentialsUnreadable],
  ])(
    "says on opening that they are out of reach: %s",
    async (_w, app, text) => {
      if (app) win.__TAURI_INTERNALS__ = {}
      vi.mocked(getConfigSyncSettings).mockResolvedValue(LOCKED)
      await renderLoaded()
      expect(screen.getByRole("alert")).toHaveTextContent(
        `${text} (${UNREADABLE.detail})`
      )
    }
  )

  it("says nothing while they can be read, or while sync is off", async () => {
    const { unmount } = await renderLoaded()
    expect(screen.queryByRole("alert")).toBeNull()
    unmount()

    vi.mocked(getConfigSyncSettings).mockResolvedValue({
      ...LOCKED,
      enabled: false,
    })
    renderPanel()
    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: t.webdavTitle })
      ).not.toBeDisabled()
    )
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("gives the same reason when testing the connection fails on it", async () => {
    vi.mocked(getConfigSyncSettings).mockResolvedValue(LOCKED)
    vi.mocked(testConfigSyncConnection).mockRejectedValue(UNREADABLE)
    await renderLoaded()
    fireEvent.click(screen.getByRole("button", { name: t.testButton }))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(SAID))
    expect(screen.getByRole("alert")).toHaveTextContent(SAID)
  })

  it("goes away once they can be read again, keeping what was typed", async () => {
    vi.mocked(getConfigSyncSettings).mockResolvedValueOnce(LOCKED)
    const { container } = await renderLoaded()
    const dir = container.querySelector("#config-sync-dir") as HTMLInputElement
    fireEvent.change(dir, { target: { value: "elsewhere" } })
    fireEvent.click(screen.getByRole("button", { name: t.testButton }))
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull())
    expect(dir.value).toBe("elsewhere")
    expect(screen.getByPlaceholderText(t.passwordKeep)).toBeInTheDocument()
  })

  /// What the backend sends when it cannot WRITE (`credentials.rs` `store`).
  it("says why the password was not saved", async () => {
    const detail =
      "token store /data/tokens.json is not readable JSON: expected value; fix or remove it"
    vi.mocked(updateConfigSyncSettings).mockRejectedValue({
      code: "io_error",
      message: "Failed to store the config sync credential",
      detail,
    })
    const { container } = await renderLoaded()
    const password = container.querySelector(
      "#config-sync-password"
    ) as HTMLInputElement
    fireEvent.change(password, { target: { value: "s3cret" } })
    fireEvent.click(screen.getByRole("button", { name: t.saveButton }))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(detail))
    expect(password.value).toBe("s3cret")
  })
})
