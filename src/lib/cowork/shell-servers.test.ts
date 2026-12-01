// iOS 壳的服务器接口（#1986）和每台服务器记住登录的凭证接口（#2064），
// 壳用 mock 的 postMessage 代替。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  addShellServer,
  clearShellCredential,
  forgetCurrentShellCredential,
  hasShellCredentials,
  hasShellServers,
  listShellServers,
  previousShellCredential,
  setShellCredential,
} from "./shell-servers"

const win = window as unknown as Record<string, unknown>
const post = vi.fn<(request: Record<string, unknown>) => Promise<unknown>>()

function installShell({
  servers = true,
  credentials = true,
  handler = true,
}: { servers?: boolean; credentials?: boolean; handler?: boolean } = {}) {
  win.__CODEG_SHELL__ = "ios"
  if (servers) win.__CODEG_SHELL_SERVERS__ = 1
  if (credentials) win.__CODEG_SHELL_CREDENTIALS__ = 1
  if (handler) {
    win.webkit = { messageHandlers: { coteamShell: { postMessage: post } } }
  }
}

beforeEach(() => {
  post.mockReset()
  post.mockResolvedValue({ ok: true })
})

afterEach(() => {
  delete win.__CODEG_SHELL__
  delete win.__CODEG_SHELL_SERVERS__
  delete win.__CODEG_SHELL_CREDENTIALS__
  delete win.webkit
})

describe("hasShellCredentials", () => {
  it("iOS 壳、服务器接口、凭证接口、postMessage 都在时为真", () => {
    installShell()
    expect(hasShellCredentials()).toBe(true)
  })

  it.each([
    ["没有凭证接口（只有服务器接口的壳）", { credentials: false }],
    ["没有服务器接口", { servers: false }],
    ["没有 postMessage", { handler: false }],
  ])("%s 时为假", (_name, opts) => {
    installShell(opts)
    expect(hasShellCredentials()).toBe(false)
  })

  it("不是 iOS 壳时为假", () => {
    installShell()
    delete win.__CODEG_SHELL__
    expect(hasShellCredentials()).toBe(false)
    expect(hasShellServers()).toBe(false)
  })
})

describe("凭证请求", () => {
  it("list 的每一项带上 account，没有或不是字符串时是 null", async () => {
    installShell()
    post.mockResolvedValue({
      servers: [
        { url: "https://a.example.test", name: "A", account: "小明" },
        { url: "https://b.example.test", name: "", account: "" },
        { url: "https://c.example.test", name: "", account: null },
        { url: "https://d.example.test", name: "" },
      ],
      current: "https://a.example.test",
    })
    const list = await listShellServers()
    expect(list.servers.map((s) => s.account)).toEqual(["小明", "", null, null])
  })

  it("add 填了令牌时带 token，没填或只有空格时不带", async () => {
    installShell()
    await addShellServer("a.example.test", "A", "  tok-1 ")
    expect(post).toHaveBeenLastCalledWith({
      op: "add",
      url: "a.example.test",
      name: "A",
      token: "tok-1",
    })
    await addShellServer("a.example.test", "A", "   ")
    expect(post).toHaveBeenLastCalledWith({
      op: "add",
      url: "a.example.test",
      name: "A",
    })
    await addShellServer("a.example.test", "A")
    expect(post).toHaveBeenLastCalledWith({
      op: "add",
      url: "a.example.test",
      name: "A",
    })
  })

  it("setCredential / clearCredential / previousCredential 的请求和结果", async () => {
    installShell()
    expect(
      await setShellCredential("https://a.example.test", "tok", "小明")
    ).toEqual({ ok: true })
    expect(post).toHaveBeenLastCalledWith({
      op: "setCredential",
      url: "https://a.example.test",
      token: "tok",
      account: "小明",
    })
    post.mockResolvedValueOnce({ ok: false, error: "notFound" })
    expect(await clearShellCredential("https://a.example.test")).toEqual({
      ok: false,
      error: "notFound",
    })
    expect(post).toHaveBeenLastCalledWith({
      op: "clearCredential",
      url: "https://a.example.test",
    })
    post.mockResolvedValueOnce({ token: "old-tok" })
    expect(await previousShellCredential("https://a.example.test")).toBe(
      "old-tok"
    )
    expect(post).toHaveBeenLastCalledWith({
      op: "previousCredential",
      url: "https://a.example.test",
    })
    post.mockResolvedValueOnce({ token: null })
    expect(await previousShellCredential("https://a.example.test")).toBeNull()
  })
})

describe("forgetCurrentShellCredential", () => {
  it("让手机忘记正在用的那一台", async () => {
    installShell()
    post.mockImplementation(async (request) =>
      request.op === "list"
        ? { servers: [], current: "https://a.example.test" }
        : { ok: true }
    )
    await forgetCurrentShellCredential()
    expect(post).toHaveBeenCalledWith({
      op: "clearCredential",
      url: "https://a.example.test",
    })
  })

  it("壳出错也不抛", async () => {
    installShell()
    post.mockRejectedValue(new Error("boom"))
    await expect(forgetCurrentShellCredential()).resolves.toBeUndefined()
  })

  it("没有凭证接口时什么都不发", async () => {
    installShell({ credentials: false })
    await forgetCurrentShellCredential()
    expect(post).not.toHaveBeenCalled()
  })
})
