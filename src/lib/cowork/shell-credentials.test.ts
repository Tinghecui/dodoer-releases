// iOS 壳里自动记住这台服务器的登录（#2064）：门户接口用 mock 的 fetch，
// 壳用 mock 的 postMessage。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  maybeRememberShellLogin,
  resetShellRememberForTests,
  retryRememberShellLogin,
  SHELL_DEVICE_NAME,
} from "./shell-credentials"

const win = window as unknown as Record<string, unknown>
const post = vi.fn<(request: Record<string, unknown>) => Promise<unknown>>()
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>()

const CURRENT = "https://alpha.example.test"

function listAnswer(account: string | null) {
  return {
    servers: [
      { url: CURRENT, name: "阿尔法", account },
      { url: "https://beta.example.test", name: "", account: "别人" },
    ],
    current: CURRENT,
  }
}

function installShell({
  account = null as string | null,
  previous = "cwdev_old" as string | null,
  credentials = true,
} = {}) {
  win.__CODEG_SHELL__ = "ios"
  win.__CODEG_SHELL_SERVERS__ = 1
  if (credentials) win.__CODEG_SHELL_CREDENTIALS__ = 1
  win.webkit = { messageHandlers: { coteamShell: { postMessage: post } } }
  post.mockImplementation(async (request) => {
    if (request.op === "list") return listAnswer(account)
    if (request.op === "previousCredential") return { token: previous }
    return { ok: true }
  })
}

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }
}

function portalOk() {
  fetchMock.mockImplementation(async (url) =>
    url === "/_cowork/desktop-link"
      ? jsonResponse(200, {
          link: "codeg://cowork/connect?url=https%3A%2F%2Falpha.example.test&code=one-time-1",
        })
      : jsonResponse(200, { token: "cwdev_new", name: "小明" })
  )
}

/** 按先后把壳的请求和门户的请求排成一列。 */
function timeline(): string[] {
  const calls: Array<[number, string]> = []
  post.mock.calls.forEach((call, i) => {
    calls.push([post.mock.invocationCallOrder[i], `shell:${call[0].op}`])
  })
  fetchMock.mock.calls.forEach((call, i) => {
    calls.push([fetchMock.mock.invocationCallOrder[i], `fetch:${call[0]}`])
  })
  return calls.sort((a, b) => a[0] - b[0]).map((c) => c[1])
}

beforeEach(() => {
  resetShellRememberForTests()
  post.mockReset()
  fetchMock.mockReset()
  vi.stubGlobal("fetch", fetchMock)
  localStorage.clear()
  localStorage.setItem("codeg_token", "cowork-sso")
})

afterEach(() => {
  vi.unstubAllGlobals()
  delete win.__CODEG_SHELL__
  delete win.__CODEG_SHELL_SERVERS__
  delete win.__CODEG_SHELL_CREDENTIALS__
  delete win.webkit
})

describe("maybeRememberShellLogin", () => {
  it("换一个「我的设备」令牌交给壳，再把本地令牌换成新令牌", async () => {
    installShell()
    portalOk()
    await maybeRememberShellLogin(true)
    expect(timeline()).toEqual([
      "shell:list",
      "fetch:/_cowork/desktop-link",
      "shell:previousCredential",
      "fetch:/_cowork/desktop-token",
      "shell:setCredential",
    ])
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: "POST",
      credentials: "same-origin",
    })
    expect(post).toHaveBeenCalledWith({
      op: "previousCredential",
      url: CURRENT,
    })
    const tokenInit = fetchMock.mock.calls[1][1]!
    expect(tokenInit.method).toBe("POST")
    expect(JSON.parse(tokenInit.body as string)).toEqual({
      code: "one-time-1",
      device: "iPhone（CoTeam 应用）",
      previous: "cwdev_old",
    })
    expect(SHELL_DEVICE_NAME).toBe("iPhone（CoTeam 应用）")
    expect(post).toHaveBeenCalledWith({
      op: "setCredential",
      url: CURRENT,
      token: "cwdev_new",
      account: "小明",
    })
    expect(localStorage.getItem("codeg_token")).toBe("cwdev_new")
  })

  it("壳没有上次的令牌时请求体不带 previous", async () => {
    installShell({ previous: null })
    portalOk()
    await maybeRememberShellLogin(true)
    expect(JSON.parse(fetchMock.mock.calls[1][1]!.body as string)).toEqual({
      code: "one-time-1",
      device: "iPhone（CoTeam 应用）",
    })
  })

  it("一个页面加载最多自动走一次", async () => {
    installShell()
    portalOk()
    await Promise.all([
      maybeRememberShellLogin(true),
      maybeRememberShellLogin(true),
    ])
    localStorage.setItem("codeg_token", "cowork-sso")
    await maybeRememberShellLogin(true)
    expect(
      fetchMock.mock.calls.filter((c) => c[0] === "/_cowork/desktop-token")
    ).toHaveLength(1)
  })

  it("失败不重试，本地令牌不动；「重试」重走一遍", async () => {
    installShell()
    fetchMock.mockResolvedValue(
      jsonResponse(400, { error: { message: "设备数满了" } })
    )
    await maybeRememberShellLogin(true)
    await maybeRememberShellLogin(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(post).not.toHaveBeenCalledWith(
      expect.objectContaining({ op: "setCredential" })
    )
    expect(localStorage.getItem("codeg_token")).toBe("cowork-sso")

    portalOk()
    await retryRememberShellLogin(CURRENT)
    expect(localStorage.getItem("codeg_token")).toBe("cwdev_new")
  })

  it.each([
    ["当前那台已经记着登录", { account: "小明" }, true, "cowork-sso"],
    ["不在门户模式", {}, false, "cowork-sso"],
    ["本地令牌不是占位符", {}, true, "cwdev_kept"],
    ["没有凭证接口", { credentials: false }, true, "cowork-sso"],
  ])("%s 时一个请求都不发", async (_name, shell, portal, stored) => {
    installShell(shell)
    portalOk()
    localStorage.setItem("codeg_token", stored)
    await maybeRememberShellLogin(portal)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalledWith(
      expect.objectContaining({ op: "previousCredential" })
    )
    expect(post).not.toHaveBeenCalledWith(
      expect.objectContaining({ op: "setCredential" })
    )
    expect(localStorage.getItem("codeg_token")).toBe(stored)
  })
})
