import { beforeEach, describe, expect, it, vi } from "vitest"
import { stageRestoreDesktop, type StagedRestore } from "./api"

const { call } = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call }),
  isDesktop: () => true,
}))

const staged: StagedRestore = {
  stagingDir: "/data/restore-staging",
  manifest: {} as StagedRestore["manifest"],
  skippedConflicts: [],
}

// 桌面版本地窗口的请求交给本机的服务器子进程，它回的是网页版那种
// { needsRestart, restartDelayMs, staged }；老的嵌入模式回的是 StagedRestore 本身。
describe("stageRestoreDesktop", () => {
  beforeEach(() => call.mockReset())

  it("unwraps the server's stage result from the desktop child", async () => {
    call.mockResolvedValue({ needsRestart: true, restartDelayMs: 0, staged })
    await expect(stageRestoreDesktop({ sourceId: "s1" })).resolves.toEqual(
      staged
    )
  })

  it("passes the app's own StagedRestore through", async () => {
    call.mockResolvedValue(staged)
    await expect(stageRestoreDesktop({ sourceId: "s1" })).resolves.toEqual(
      staged
    )
  })
})
