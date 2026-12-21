import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  remoteCall: vi.fn(),
  localCall: vi.fn(),
  remote: false,
}))

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({
    call: mocks.remote ? mocks.remoteCall : mocks.localCall,
  }),
  getLocalTransport: () => ({ call: mocks.localCall }),
  getShellTransport: () => ({ call: vi.fn() }),
  isDesktop: () => true,
  isRemoteDesktopMode: () => mocks.remote,
  getActiveRemoteConnectionId: () => (mocks.remote ? 4 : null),
  notifyRemoteDesktopUnauthorized: vi.fn(),
}))

import { updateSystemLanguageSettings } from "@/lib/api"
import type { SystemLanguageSettings } from "@/lib/types"

const ENGLISH: SystemLanguageSettings = { mode: "manual", language: "en" }

// 界面语言是这台电脑上 app 的设置：开机时按本机库里存的显示。远端窗口里改
// 语言要本机和远端服务器各存一份，不然重启后又变回原来的语言。
describe("updateSystemLanguageSettings", () => {
  beforeEach(() => {
    mocks.remoteCall.mockReset().mockResolvedValue(ENGLISH)
    mocks.localCall.mockReset().mockResolvedValue(ENGLISH)
    mocks.remote = false
  })

  it("远端窗口里改语言，本机和远端都存一份", async () => {
    mocks.remote = true

    await expect(updateSystemLanguageSettings(ENGLISH)).resolves.toEqual(
      ENGLISH
    )

    expect(mocks.localCall).toHaveBeenCalledWith(
      "update_system_language_settings",
      { settings: ENGLISH }
    )
    expect(mocks.remoteCall).toHaveBeenCalledWith(
      "update_system_language_settings",
      { settings: ENGLISH }
    )
  })

  it("远端窗口里本机存失败时报错，不只存到远端", async () => {
    mocks.remote = true
    mocks.localCall.mockRejectedValue(new Error("db locked"))

    await expect(updateSystemLanguageSettings(ENGLISH)).rejects.toThrow(
      "db locked"
    )
    expect(mocks.remoteCall).not.toHaveBeenCalled()
  })

  it("本机窗口只发一次", async () => {
    await updateSystemLanguageSettings(ENGLISH)

    expect(mocks.localCall).toHaveBeenCalledTimes(1)
    expect(mocks.remoteCall).not.toHaveBeenCalled()
  })
})
