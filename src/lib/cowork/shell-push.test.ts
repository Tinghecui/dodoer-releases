// iOS 壳的推送接口（#2244），壳用 mock 的 postMessage 代替。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { hasShellPush, shellPushEnable, shellPushStatus } from "./shell-push"

const win = window as unknown as Record<string, unknown>
const post = vi.fn<(request: Record<string, unknown>) => Promise<unknown>>()

/** `push: null` 表示壳没注入推送标记。 */
function installShell({
  shell = "ios",
  push = 1 as unknown,
  handler = true,
}: { shell?: string; push?: unknown; handler?: boolean } = {}) {
  win.__CODEG_SHELL__ = shell
  if (push !== null) win.__CODEG_SHELL_PUSH__ = push
  if (handler) {
    win.webkit = { messageHandlers: { coteamShell: { postMessage: post } } }
  }
}

beforeEach(() => {
  post.mockReset()
})

afterEach(() => {
  delete win.__CODEG_SHELL__
  delete win.__CODEG_SHELL_PUSH__
  delete win.webkit
})

describe("hasShellPush", () => {
  it("iOS 壳、推送标记为 1、有 coteamShell 时为真", () => {
    installShell()
    expect(hasShellPush()).toBe(true)
  })

  it.each([
    ["不是 iOS 壳", { shell: "android" }],
    ["没有推送标记", { push: null }],
    ["推送标记不是 1", { push: 2 }],
    ["没有 coteamShell", { handler: false }],
  ])("%s 时为假", (_name, opts) => {
    installShell(opts)
    expect(hasShellPush()).toBe(false)
  })

  it("什么都没注入（浏览器、电脑版）时为假", () => {
    expect(hasShellPush()).toBe(false)
  })
})

describe("pushStatus / pushEnable", () => {
  it("pushStatus 发 {op:'pushStatus'}，原样读回授权、令牌、环境", async () => {
    installShell()
    post.mockResolvedValue({
      permission: "granted",
      token: "opaque-token",
      env: "sandbox",
    })
    await expect(shellPushStatus()).resolves.toEqual({
      permission: "granted",
      token: "opaque-token",
      env: "sandbox",
    })
    expect(post).toHaveBeenCalledWith({ op: "pushStatus" })
  })

  it("pushEnable 发 {op:'pushEnable'}", async () => {
    installShell()
    post.mockResolvedValue({
      permission: "denied",
      token: null,
      env: "production",
    })
    await expect(shellPushEnable()).resolves.toEqual({
      permission: "denied",
      token: null,
      env: "production",
    })
    expect(post).toHaveBeenCalledWith({ op: "pushEnable" })
  })

  it("令牌是不透明字符串：很长也不截断、不校验格式", async () => {
    installShell()
    const token = "a.b/c+d=".repeat(128)
    post.mockResolvedValue({ permission: "granted", token, env: "production" })
    expect((await shellPushStatus()).token).toBe(token)
  })

  it("壳回的字段不认识时：授权当 undetermined，令牌当 null，环境当 production", async () => {
    installShell()
    post.mockResolvedValue({ permission: "maybe", token: "", env: 3 })
    await expect(shellPushStatus()).resolves.toEqual({
      permission: "undetermined",
      token: null,
      env: "production",
    })
  })

  it("没有壳时 reject，不发消息", async () => {
    await expect(shellPushStatus()).rejects.toThrow()
    expect(post).not.toHaveBeenCalled()
  })
})
