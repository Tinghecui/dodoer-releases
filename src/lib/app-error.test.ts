import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import {
  REMOTE_TOKEN_REJECTED_REASON,
  isEndpointNotImplementedError,
  isFetchNetworkError,
  isServerUnreachableError,
  isRemoteTokenRejected,
  toErrorMessage,
  toLocalizedErrorMessage,
} from "./app-error"

afterEach(() => {
  document.documentElement.lang = ""
})

// #71: a save that could not reach the server showed the engine's bare
// "Failed to fetch".
describe("toErrorMessage for a request that got no response", () => {
  it("says the server cannot be reached, in each engine's wording", () => {
    for (const message of [
      "Failed to fetch", // Chrome
      "NetworkError when attempting to fetch resource.", // Firefox
      "Load failed", // Safari
    ]) {
      expect(isFetchNetworkError(new TypeError(message))).toBe(true)
      expect(toErrorMessage(new TypeError(message))).toMatch(
        /^Can't reach the server/
      )
    }
  })

  it("uses the page's language", () => {
    document.documentElement.lang = "zh-CN"
    expect(toErrorMessage(new TypeError("Failed to fetch"))).toBe(
      "连不上服务器，请检查网络。网络恢复后会自动重连。也可能是这个网络地址因为请求太频繁被暂时封禁，到时间会自动解除；一直连不上请联系团队管理员。"
    )
  })

  it("leaves other errors as they are", () => {
    expect(isFetchNetworkError(new Error("Failed to fetch"))).toBe(false)
    expect(toErrorMessage(new TypeError("x is not a function"))).toBe(
      "x is not a function"
    )
    expect(toErrorMessage(new Error("Request timed out"))).toBe(
      "Request timed out"
    )
    expect(toErrorMessage({ code: "network_error", message: "HTTP 502" })).toBe(
      "HTTP 502"
    )
  })
})

// #366: 窗口口令被拒（代理打了标记）和命令自己登录失败要分得开。
// A config text saved behind the portal, with an array item changed whose
// secret is masked (`restore_json` in src-tauri/src/cowork.rs).
describe("a masked array item that cannot be told", () => {
  const refused = {
    code: "invalid_input",
    message: "Nothing was saved: cannot tell which stored secret belongs to …",
    i18n_key: "cowork.maskedItemUnknown",
    i18n_params: { places: "servers #2 (second) db_pass" },
  }

  it("says which one and what to type, in the page's language", () => {
    document.documentElement.lang = "zh-CN"
    expect(toErrorMessage(refused)).toBe(
      "没有保存：认不准 servers #2 (second) db_pass 原来存的是哪个密钥。请在那里填上真正的值（现在显示的是 ********），再保存一次。原来的配置没有动。"
    )
    document.documentElement.lang = "de"
    expect(toErrorMessage(refused)).toMatch(
      /^Nicht gespeichert: .* servers #2 \(second\) db_pass /
    )
  })

  it("says the same on a page that translates its own errors", () => {
    document.documentElement.lang = "en"
    // As next-intl answers for a key its messages do not have.
    const translate = (key: string) => `AcpAgentSettings.${key}`
    expect(toLocalizedErrorMessage(refused, translate)).toBe(
      toErrorMessage(refused)
    )
    expect(toErrorMessage(refused)).toMatch(/^Not saved: /)
    const other = { ...refused, i18n_key: "claudeSettings.badValue" }
    expect(toLocalizedErrorMessage(other, translate)).toBe(
      "AcpAgentSettings.claudeSettings.badValue"
    )
  })
})

// `refusal` in src-tauri/src/commands/provider_address.rs.
describe("the user's own key at a model provider's address", () => {
  const source = readFileSync(
    join(process.cwd(), "src-tauri/src/commands/provider_address.rs"),
    "utf8"
  )
  /** The text as the server words it, with `name` in it. */
  const refusal = (name: string) => {
    const written = /fn refusal[\s\S]*?format!\(\s*"([\s\S]*?[^\\])"\s*\)/
    return (written.exec(source)?.[1] ?? "")
      .replace(/\\\r?\n\s*/g, "")
      .replace(/\\"/g, '"')
      .replace("{provider}", name)
  }

  it("is said in the page's language, however the text arrives", () => {
    const text = refusal('My "own" gateway')
    expect(text).toMatch(/^Not saved: .*reload it first\.$/)
    document.documentElement.lang = "zh-CN"
    const said = expect.stringMatching(/^没有保存：.*「My "own" gateway」/)
    const body = { code: "invalid_input", message: text }
    for (const error of [
      text,
      new Error(text),
      body,
      new Error(JSON.stringify(body)),
      // Codex's save commands add a line for the page.
      new Error(
        `${text}\n[codexCatalog] {"code":"provider_address","params":{}}`
      ),
    ]) {
      expect(toErrorMessage(error)).toEqual(said)
      expect(toLocalizedErrorMessage(error, (key) => key)).toEqual(said)
    }
  })

  it("other errors keep their own text", () => {
    expect(toErrorMessage(new Error("this address belongs to us"))).toBe(
      "this address belongs to us"
    )
  })
})

describe("toErrorMessage for a plain error body", () => {
  it("takes the error field of { error } bodies instead of printing JSON", () => {
    expect(toErrorMessage({ error: "qa injected 500" })).toBe("qa injected 500")
  })

  // #2466：nginx 的 403 / 429 回 `{ error: { code, message } }`。
  it("takes the nested error.message of a 403 body instead of printing JSON", () => {
    expect(
      toErrorMessage({
        error: { code: "forbidden", message: "测试用的说明：地址被暂时封禁" },
      })
    ).toBe("测试用的说明：地址被暂时封禁")
  })

  it("takes the nested error.message of a 429 body instead of printing JSON", () => {
    expect(
      toErrorMessage({
        error: { code: "rate_limited", message: "测试用的说明：请求太频繁" },
      })
    ).toBe("测试用的说明：请求太频繁")
  })

  it("still prints JSON when the nested error has no message text", () => {
    expect(toErrorMessage({ error: { code: "forbidden" } })).toBe(
      '{"error":{"code":"forbidden"}}'
    )
  })

  it("takes the message field when there is no code", () => {
    expect(toErrorMessage({ message: "something broke" })).toBe(
      "something broke"
    )
  })
})

describe("isRemoteTokenRejected", () => {
  it("is true only for authentication_failed carrying the proxy's marker", () => {
    expect(REMOTE_TOKEN_REJECTED_REASON).toBe("remote_token_rejected")
    expect(
      isRemoteTokenRejected({
        code: "authentication_failed",
        message: "Remote Workspace token is invalid",
        i18n_params: { reason: REMOTE_TOKEN_REJECTED_REASON },
      })
    ).toBe(true)
    // 包在 Error 的 message 里的 JSON 也认得出
    expect(
      isRemoteTokenRejected(
        new Error(
          JSON.stringify({
            code: "authentication_failed",
            message: "Remote Workspace token is invalid",
            i18n_params: { reason: REMOTE_TOKEN_REJECTED_REASON },
          })
        )
      )
    ).toBe(true)
  })

  it("is false for a command's own login failure and anything else", () => {
    expect(
      isRemoteTokenRejected({
        code: "authentication_failed",
        message: "git push: authentication failed",
      })
    ).toBe(false)
    expect(
      isRemoteTokenRejected({
        code: "network_error",
        message: "Request timed out",
        i18n_params: { reason: REMOTE_TOKEN_REJECTED_REASON },
      })
    ).toBe(false)
    expect(
      isRemoteTokenRejected({
        code: "authentication_failed",
        message: "x",
        i18n_params: { reason: "other" },
      })
    ).toBe(false)
    expect(isRemoteTokenRejected(new Error("Unauthorized"))).toBe(false)
    expect(isRemoteTokenRejected(null)).toBe(false)
  })
})

describe("isEndpointNotImplementedError", () => {
  const body = {
    code: "not_implemented",
    message: "API endpoint 'x' is not available in web mode",
  }

  it("recognizes the web-mode error and the desktop proxy's wrapped one", () => {
    expect(isEndpointNotImplementedError(body)).toBe(true)
    expect(
      isEndpointNotImplementedError({
        code: "network_error",
        message: "Remote returned HTTP 501 Not Implemented",
        detail: JSON.stringify(body),
      })
    ).toBe(true)
  })

  it("leaves other failures alone", () => {
    expect(isEndpointNotImplementedError(new Error("spawn failed"))).toBe(false)
    expect(
      isEndpointNotImplementedError({
        code: "network_error",
        message: "Remote returned HTTP 502 Bad Gateway",
        detail: "Bad Gateway",
      })
    ).toBe(false)
    expect(isEndpointNotImplementedError(null)).toBe(false)
  })
})

// #2899: 服务停了以后门户的 nginx 对 /api/ 回 HTML 的 502，网页传输层抛
// `{ code: "network_error", message: "HTTP 502" }`。这条请求没进服务器，
// 和浏览器报断网一样算「连不上」，发送失败时标成离线、联网后自动重发。
describe("isServerUnreachableError", () => {
  it("counts a dropped fetch and a proxy's 502/503 as unreachable", () => {
    expect(isServerUnreachableError(new TypeError("Failed to fetch"))).toBe(
      true
    )
    expect(
      isServerUnreachableError({ code: "network_error", message: "HTTP 502" })
    ).toBe(true)
    expect(
      isServerUnreachableError({ code: "network_error", message: "HTTP 503" })
    ).toBe(true)
  })

  it("leaves a 504 (may have arrived) and the server's own errors alone", () => {
    expect(
      isServerUnreachableError({ code: "network_error", message: "HTTP 504" })
    ).toBe(false)
    expect(
      isServerUnreachableError({ code: "network_error", message: "HTTP 500" })
    ).toBe(false)
    expect(
      isServerUnreachableError({
        code: "internal_error",
        message: "agent crashed",
      })
    ).toBe(false)
    expect(
      isServerUnreachableError({ code: "forbidden", message: "HTTP 502" })
    ).toBe(false)
    expect(isServerUnreachableError(new Error("Request timed out"))).toBe(false)
  })
})
