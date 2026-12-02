import { beforeEach, describe, expect, it, vi } from "vitest"
import { createHyperframesProject, createShadcnProject } from "./api"

const { call } = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call }),
  isDesktop: () => false,
}))

// #2092：建项目要跑脚手架、装依赖，慢网下两三分钟；网页默认 60 秒就放弃，
// 界面报「Request timed out」，后台却把项目建好了。两个入口都要等够 10 分钟。
describe("创建项目的请求超时", () => {
  beforeEach(() => {
    call.mockReset().mockResolvedValue("/tmp/demo")
  })

  it("shadcn 建项目至少等 10 分钟", async () => {
    await createShadcnProject({
      projectName: "demo",
      template: "next",
      presetCode: "",
      packageManager: "npm",
      targetDir: "/tmp",
    })
    expect(call).toHaveBeenCalledWith(
      "create_shadcn_project",
      expect.any(Object),
      expect.objectContaining({ timeoutMs: expect.any(Number) })
    )
    expect(call.mock.calls[0][2].timeoutMs).toBeGreaterThanOrEqual(600_000)
  })

  it("HyperFrames 建项目至少等 10 分钟", async () => {
    await createHyperframesProject({
      projectName: "demo",
      example: "x",
      resolution: "1080p",
      packageManager: "npm",
      targetDir: "/tmp",
    })
    expect(call.mock.calls[0][2].timeoutMs).toBeGreaterThanOrEqual(600_000)
  })
})
