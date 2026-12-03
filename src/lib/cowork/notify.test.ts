// 控制面的手机通知命令 cowork_notify 和加载时的令牌核对（#2244）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const env = vi.hoisted(() => ({
  call: vi.fn<
    (command: string, args: Record<string, unknown>) => Promise<unknown>
  >(),
}))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: env.call }),
}))

import {
  checkShellPushToken,
  COWORK_NOTIFY_COMMAND,
  notifyRegister,
  notifySetHideContent,
  notifyStatus,
  notifyUnregister,
  resetShellPushTokenCheckForTests,
} from "./notify"
import { CoworkTeamError } from "./team"

const win = window as unknown as Record<string, unknown>
const post = vi.fn<(request: Record<string, unknown>) => Promise<unknown>>()

function installShell() {
  win.__CODEG_SHELL__ = "ios"
  win.__CODEG_SHELL_PUSH__ = 1
  win.webkit = { messageHandlers: { coteamShell: { postMessage: post } } }
}

beforeEach(() => {
  env.call.mockReset()
  post.mockReset()
  resetShellPushTokenCheckForTests()
})

afterEach(() => {
  delete win.__CODEG_SHELL__
  delete win.__CODEG_SHELL_PUSH__
  delete win.webkit
})

describe("cowork_notify", () => {
  it("命令名是 cowork_notify", () => {
    expect(COWORK_NOTIFY_COMMAND).toBe("cowork_notify")
  })

  it("status 不带令牌时只发 op，读回四个布尔值", async () => {
    env.call.mockResolvedValue({
      available: true,
      enabled: true,
      tokenCurrent: false,
      hideContent: true,
      extra: 1,
    })
    await expect(notifyStatus()).resolves.toEqual({
      available: true,
      enabled: true,
      tokenCurrent: false,
      hideContent: true,
    })
    expect(env.call).toHaveBeenCalledWith("cowork_notify", { op: "status" })
  })

  it("status 带令牌时原样传 token；缺字段当 false", async () => {
    env.call.mockResolvedValue({ available: true })
    await expect(notifyStatus("tok-1")).resolves.toEqual({
      available: true,
      enabled: false,
      tokenCurrent: false,
      hideContent: false,
    })
    expect(env.call).toHaveBeenCalledWith("cowork_notify", {
      op: "status",
      token: "tok-1",
    })
  })

  it("register、unregister、set 按约定发参数", async () => {
    env.call.mockResolvedValue({ ok: true })
    await notifyRegister("tok-1", "sandbox")
    await notifyUnregister("tok-1")
    await notifySetHideContent(true)
    expect(env.call.mock.calls).toEqual([
      ["cowork_notify", { op: "register", token: "tok-1", env: "sandbox" }],
      ["cowork_notify", { op: "unregister", token: "tok-1" }],
      ["cowork_notify", { op: "set", hideContent: true }],
    ])
  })

  it("回的不是 {ok:true} 时抛错", async () => {
    env.call.mockResolvedValue({ ok: false })
    await expect(notifyRegister("tok-1", "production")).rejects.toBeInstanceOf(
      CoworkTeamError
    )
  })

  it("signedOut 当错误抛（signed_out），不当成正常结果", async () => {
    env.call.mockResolvedValue({ signedOut: true })
    await expect(notifyStatus()).rejects.toMatchObject({ code: "signed_out" })
  })

  it("服务端错误统一成 CoworkTeamError，带原文", async () => {
    env.call.mockRejectedValue({
      error: { code: "invalid", message: "bad token" },
    })
    await expect(notifyUnregister("x")).rejects.toMatchObject({
      code: "invalid",
      message: "bad token",
    })
  })
})

describe("checkShellPushToken", () => {
  it("没有推送标记时一个请求都不发", async () => {
    await checkShellPushToken()
    expect(post).not.toHaveBeenCalled()
    expect(env.call).not.toHaveBeenCalled()
  })

  it("已授权、服务器开着但令牌不是最新：静默 register", async () => {
    installShell()
    post.mockResolvedValue({
      permission: "granted",
      token: "tok-2",
      env: "production",
    })
    env.call.mockImplementation(async (_c, args) =>
      args.op === "status"
        ? {
            available: true,
            enabled: true,
            tokenCurrent: false,
            hideContent: false,
          }
        : { ok: true }
    )
    await checkShellPushToken()
    expect(post).toHaveBeenCalledWith({ op: "pushStatus" })
    expect(env.call.mock.calls).toEqual([
      ["cowork_notify", { op: "status", token: "tok-2" }],
      ["cowork_notify", { op: "register", token: "tok-2", env: "production" }],
    ])
  })

  it("同一次页面加载只核对一次", async () => {
    installShell()
    post.mockResolvedValue({
      permission: "granted",
      token: "tok-2",
      env: "production",
    })
    env.call.mockResolvedValue({
      available: true,
      enabled: true,
      tokenCurrent: true,
    })
    await Promise.all([checkShellPushToken(), checkShellPushToken()])
    await checkShellPushToken()
    expect(post).toHaveBeenCalledTimes(1)
    expect(env.call).toHaveBeenCalledTimes(1)
  })

  it("令牌已是最新、或服务器没开：不 register", async () => {
    installShell()
    post.mockResolvedValue({
      permission: "granted",
      token: "tok-2",
      env: "production",
    })
    env.call.mockResolvedValue({
      available: true,
      enabled: false,
      tokenCurrent: false,
    })
    await checkShellPushToken()
    expect(env.call).toHaveBeenCalledTimes(1)
  })

  it("没授权或没有令牌：不调 status", async () => {
    installShell()
    post.mockResolvedValue({
      permission: "undetermined",
      token: null,
      env: "production",
    })
    await checkShellPushToken()
    expect(env.call).not.toHaveBeenCalled()
  })

  it("哪一步失败都不抛", async () => {
    installShell()
    post.mockRejectedValue(new Error("unknown op"))
    await expect(checkShellPushToken()).resolves.toBeUndefined()
    resetShellPushTokenCheckForTests()
    post.mockResolvedValue({
      permission: "granted",
      token: "t",
      env: "production",
    })
    env.call.mockRejectedValue({ status: 404 })
    await expect(checkShellPushToken()).resolves.toBeUndefined()
  })
})
