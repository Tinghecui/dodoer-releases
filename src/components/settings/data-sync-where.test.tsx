// 「数据与同步」每一步说的是哪里的数据：网页版和连着服务器的窗口里，备份的、
// 恢复时换掉的、导入时改的都在服务器上，不是手里这台设备；只用本机的桌面说的
// 还是这台设备。恢复和导入会盖掉东西，说错地方就会丢数据。
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { SettingsTargetKind } from "@/lib/settings-scope"

const m = vi.hoisted(() => ({ target: "web" as SettingsTargetKind }))
const isDesktop = () => m.target !== "web"
const remoteId = () => (m.target === "remote" ? "7" : null)

vi.mock("@/components/settings/settings-scope", () => ({
  useSettingsTarget: () => ({ kind: m.target }),
}))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: vi.fn(), subscribe: vi.fn() }),
  isDesktop: () => isDesktop(),
  isRemoteDesktopMode: () => m.target === "remote",
  getActiveRemoteConnectionId: () => remoteId(),
}))
vi.mock("@/lib/platform", () => ({
  isDesktop: () => isDesktop(),
  isLocalDesktop: () => isDesktop() && m.target !== "remote",
  openUrl: vi.fn(),
}))
vi.mock("@/lib/cowork/info", () => ({
  useCoworkInfo: () => null,
  loadCoworkInfo: async () => null,
}))
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: async () => "/backups/b.codegbak",
}))
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() },
}))
vi.mock("@/lib/updater", () => ({
  relaunchApp: vi.fn(),
  restartApp: vi.fn(),
  waitForServerHealthy: vi.fn(async () => true),
}))
vi.mock("@/components/settings/history-archive-section", () => ({
  HistoryArchiveSection: () => null,
}))
vi.mock("@/components/settings/claude-retention-notice", () => ({
  ClaudeRetentionNotice: () => null,
}))

const prepared = vi.hoisted(() => ({
  sourceId: "s1",
  preview: {
    encrypted: false,
    needsPassphrase: false,
    compatible: true,
    manifest: {
      createdAt: "2026-06-06T00:00:00Z",
      appVersion: "0.30.0",
      includesExternalTranscripts: false,
    },
  },
}))
const staged = vi.hoisted(() => ({
  stagingDir: "/data/staging",
  restoredExternalPath: null,
  skippedConflicts: [],
  externalDowngraded: null,
}))
vi.mock("@/lib/api", () => ({
  listenBackupProgress: vi.fn(async () => () => {}),
  listSafetySnapshots: vi.fn(async () => [
    {
      id: "20260901-120000-op1",
      path: "/data/backup/op1",
      createdAt: "2026-09-01T12:00:00Z",
      sizeBytes: 1024,
      rollbackSupported: true,
    },
  ]),
  exportBackupDesktop: vi.fn(),
  exportBackupWeb: vi.fn(),
  prepareBackupSourceDesktop: vi.fn(async () => prepared),
  prepareBackupSourceWeb: vi.fn(async () => prepared),
  releaseBackupSource: vi.fn(async () => true),
  scanExternalConflicts: vi.fn(async () => []),
  backupActiveAgents: vi.fn(async () => []),
  cancelBackup: vi.fn(),
  discardPendingRestore: vi.fn(),
  rollbackToSnapshot: vi.fn(),
  stageRestoreDesktop: vi.fn(async () => staged),
  stageRestoreWeb: vi.fn(async () => ({ staged })),
  uploadBackupWeb: vi.fn(async () => "u1"),
}))
vi.mock("@/lib/config-sync", async (original) => {
  const manifest = {
    schemaVersion: 1,
    encryption: "none",
    createdAt: "2026-06-06T10:00:00Z",
    appVersion: "0.30.0",
    sourceDevice: "work-laptop",
    config: { size: 2048, sha256: "abc" },
    counts: { modelProviders: 3 },
  }
  return {
    ...(await original<typeof import("@/lib/config-sync")>()),
    getConfigSyncSettings: vi.fn(async () => ({
      enabled: true,
      serverUrl: "https://dav.example.com/dav/",
      username: "alice",
      hasPassword: true,
      encrypt: true,
      hasPassphrase: false,
      remoteDir: "codeg",
      profile: "default",
      autoSync: true,
      intervalMinutes: 5,
    })),
    getConfigSyncState: vi.fn(async () => ({
      lastUploadedSha256: null,
      lastUploadedTarget: null,
      lastSyncAt: null,
      lastError: null,
    })),
    peekRemoteConfig: vi.fn(async () => manifest),
    pickConfigFileToImport: vi.fn(async () => ({
      source: { kind: "path", path: "/c.json", label: "/c.json" },
      preview: { manifest, counts: { modelProviders: 3 } },
    })),
    listConfigRollbacks: vi.fn(async () => [
      { id: "r1", createdAt: "2026-06-06T10:00:00Z", counts: {} },
    ]),
    listenConfigSyncStatus: vi.fn(async () => () => {}),
  }
})

import { DataSyncSettings } from "./data-sync-settings"
import en from "@/i18n/messages/en.json"

const backup = en.BackupSettings
const sync = en.ConfigSyncSettings

const ON_SERVER: SettingsTargetKind[] = ["web", "remote"]
const ON_THIS_MACHINE: SettingsTargetKind[] = ["child", "embedded", "client"]
const said = () => document.body.textContent ?? ""
const button = (name: string) => screen.findByRole("button", { name })

function show(kind: SettingsTargetKind) {
  m.target = kind
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <DataSyncSettings />
    </NextIntlClientProvider>
  )
}

function openTab(label: string) {
  const tab = screen.getByRole("tab", { name: new RegExp(label) })
  fireEvent.focus(tab)
  fireEvent.click(tab)
}

/** 从选文件一路走到「已暂存」，再打开回退的确认框，把每一步说的话都收下来 */
async function walkThroughRestore(kind: SettingsTargetKind) {
  show(kind)
  const steps: Record<string, string> = {}
  openTab(backup.tabs.backup)
  await button(backup.export.button)
  steps.backup = screen.getByRole("tabpanel").textContent ?? ""
  fireEvent.change(
    screen.getByPlaceholderText(backup.export.passphrasePlaceholder),
    { target: { value: "secret" } }
  )
  steps.encrypted = screen.getByRole("tabpanel").textContent ?? ""
  openTab(backup.tabs.restore)
  const pick = await button(backup.restore.selectFile)
  if (kind === "web") {
    const input = document.querySelector(
      'input[type="file"][accept*=".codegbak"]'
    ) as HTMLInputElement
    Object.defineProperty(input, "files", { value: [new File(["x"], "b.zip")] })
    fireEvent.change(input)
  } else {
    fireEvent.click(pick)
  }
  await screen.findByText(backup.restore.preview.title)
  steps.restore = screen.getByRole("tabpanel").textContent ?? ""

  const start = await button(backup.restore.button)
  await waitFor(() => expect(start).toBeEnabled())
  fireEvent.click(start)
  steps.confirm = (await screen.findByRole("alertdialog")).textContent ?? ""
  fireEvent.click(await button(backup.restore.confirmAction))
  await screen.findByText(backup.restore.result.title)
  steps.staged = screen.getByRole("alertdialog").textContent ?? ""
  fireEvent.click(await button(backup.restore.result.later))

  fireEvent.click(await button(backup.snapshots.rollback))
  await screen.findByText(backup.snapshots.rollbackConfirmTitle)
  steps.rollback = screen.getByRole("alertdialog").textContent ?? ""
  cleanup()
  return steps
}

/** 导入、从远程还原的确认框，回退和口令的说明 */
async function walkThroughSync(kind: SettingsTargetKind) {
  show(kind)
  const steps: Record<string, string> = {}
  fireEvent.click(await button(sync.importButton))
  await screen.findByText(sync.importConfirmTitle)
  steps.import = screen.getByRole("alertdialog").textContent ?? ""
  fireEvent.click(await button(sync.cancel))
  fireEvent.click(await button(sync.restoreButton))
  await screen.findByText(sync.restoreConfirmTitle)
  steps.restore = screen.getByRole("alertdialog").textContent ?? ""
  fireEvent.click(await button(sync.cancel))
  fireEvent.click(
    await screen.findByRole("button", { name: new RegExp(sync.rollbackTitle) })
  )
  await screen.findByRole("button", { name: sync.rollbackAction })
  // 回退的说明在弹出的小窗里，不在面板里面
  steps.panel = said()
  cleanup()
  return steps
}

beforeEach(() => {
  m.target = "web"
})

describe("备份和恢复", () => {
  it("网页版：每一步说的都是服务器上的数据", async () => {
    const steps = await walkThroughRestore("web")
    for (const [step, text] of Object.entries(steps)) {
      expect(text, step).toMatch(/on the server/)
      expect(text, step).not.toMatch(/this machine/)
    }
    expect(steps.backup).toContain(backup.export.descriptionOnServer)
    expect(steps.restore).toContain(backup.restore.descriptionOnServer)
    expect(steps.restore).toContain(backup.restore.replaceWarningOnServer)
    expect(steps.confirm).toContain(backup.restore.confirmTitleOnServer)
    expect(steps.confirm).toContain(backup.restore.confirmBodyOnServer)
    expect(steps.staged).toContain(backup.restore.result.needsRestartOnServer)
    expect(steps.rollback).toContain(
      backup.snapshots.rollbackConfirmBodyOnServer
    )
  })

  it.each(ON_THIS_MACHINE)("只用本机的桌面（%s）：照旧", async (kind) => {
    const steps = await walkThroughRestore(kind)
    for (const [step, text] of Object.entries(steps))
      expect(text, step).not.toMatch(/on the server/)
    expect(steps.backup).toContain(backup.export.description)
    expect(steps.restore).toContain(backup.restore.description)
    expect(steps.restore).toContain(backup.restore.replaceWarning)
    expect(steps.confirm).toContain(backup.restore.confirmTitle)
    expect(steps.confirm).toContain(backup.restore.confirmBody)
    expect(steps.staged).toContain(backup.restore.result.needsRestart)
    expect(steps.rollback).toContain(backup.snapshots.rollbackConfirmBody)
  })

  // 说法和实际对齐：哪种运行方式都说
  it.each(["web", ...ON_THIS_MACHINE] as const)(
    "%s：导出和恢复都说备份里有登录令牌",
    async (kind) => {
      const steps = await walkThroughRestore(kind)
      expect(steps.backup).toContain(backup.export.noPassphraseWarning)
      expect(steps.encrypted).toContain(backup.export.passphraseLossWarning)
      expect(steps.restore).toContain(backup.restore.tokensNote)
    }
  )

  it("连着服务器的窗口：两个标签都请人去服务器上管，不提这台设备", async () => {
    show("remote")
    for (const tab of [backup.tabs.backup, backup.tabs.restore]) {
      openTab(tab)
      await waitFor(() =>
        expect(screen.getByRole("tabpanel")).toHaveTextContent(
          backup.remoteUnsupported
        )
      )
      expect(said()).not.toMatch(/this machine/)
    }
  })
})

describe("配置同步", () => {
  const filled = (text: string) => text.split("{")[0]

  it.each(ON_SERVER)("%s：改的、存的都在服务器上", async (kind) => {
    const steps = await walkThroughSync(kind)
    for (const [step, text] of Object.entries(steps))
      expect(text, step).not.toMatch(/this machine/)
    expect(steps.import).toContain(sync.importConfirmBodyOnServer)
    expect(steps.restore).toContain("to your settings on the dodoer server")
    expect(steps.panel).toContain(sync.rollbackHintOnServer)
    expect(steps.panel).toContain(sync.passphraseHintOnServer)
  })

  it.each(ON_THIS_MACHINE)("只用本机的桌面（%s）：照旧", async (kind) => {
    const steps = await walkThroughSync(kind)
    expect(steps.import).toContain(sync.importConfirmBody)
    expect(steps.restore).toContain(filled(sync.restoreConfirmBody))
    expect(steps.restore).toContain("applied to this machine")
    expect(steps.panel).toContain(sync.rollbackHint)
    expect(steps.panel).toContain(sync.passphraseHint)
  })
})
