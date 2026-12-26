import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import {
  codexCatalogErrorText,
  describeCodexSaveError,
  parseCodexCatalogError,
  type CodexCatalogTranslator,
} from "@/lib/codex-catalog-error"
import { coworkText } from "@/lib/cowork/i18n"

/** A translator knowing one message, the way next-intl's scoped one acts. */
function translator(messages: Record<string, string>): CodexCatalogTranslator {
  const t = ((key: string, values?: Record<string, string | number>) =>
    (messages[key] ?? key).replace(/\{(\w+)\}/g, (_, name) =>
      String(values?.[name] ?? `{${name}}`)
    )) as CodexCatalogTranslator
  t.has = (key: string) => key in messages
  return t
}

const T = translator({
  "codexCatalog.unauthorized": "Key rejected (HTTP {status}).",
})

describe("codex catalog errors", () => {
  it("reads the marker line a save command's error text ends with", () => {
    const text =
      'the key was rejected (HTTP 401): nope\n[codexCatalog] {"code":"unauthorized","params":{"status":"401"}}'
    const parsed = parseCodexCatalogError(new Error(text))
    expect(parsed.message).toBe("the key was rejected (HTTP 401): nope")
    expect(parsed.catalog).toEqual({
      code: "unauthorized",
      message: "the key was rejected (HTTP 401): nope",
      params: { status: "401" },
    })
    expect(describeCodexSaveError(new Error(text), T)).toBe(
      "Key rejected (HTTP 401)."
    )
  })

  it("reads the structured hint a provider-list command returns", () => {
    const error = {
      code: "authentication_failed",
      message: "the key was rejected",
      i18n_key: "codexCatalog.unauthorized",
      i18n_params: { status: "403" },
    }
    expect(describeCodexSaveError(error, T)).toBe("Key rejected (HTTP 403).")
  })

  it("falls back to the English message for a code it cannot localize", () => {
    expect(
      codexCatalogErrorText({ code: "brand_new", message: "Something new" }, T)
    ).toBe("Something new")
    // Not a catalog error at all, or a broken marker: the text as it is.
    expect(describeCodexSaveError(new Error("disk full"), T)).toBe("disk full")
    expect(
      describeCodexSaveError(new Error("bad\n[codexCatalog] {oops"), T)
    ).toBe("bad")
  })
})

// Portal mode: the AI account was switched after the page loaded and the
// Codex draft had unsaved edits, so the save sends back a masked key the
// server no longer has anything to restore from. Only a reload brings the
// current config; "enter the real value" points at a read-only field.
describe("a save carrying a masked key the server no longer has", () => {
  afterEach(() => {
    document.documentElement.lang = ""
  })

  // The 400 body a real save got back.
  const stale = {
    code: "invalid_input",
    message:
      'configJson apiKey is the redaction placeholder "********" and there is no stored value to keep; enter the real value',
  }

  it("tells the user to reload the page, in the page's language", () => {
    document.documentElement.lang = "zh-CN"
    const zhCN = describeCodexSaveError(stale, T)
    expect(zhCN).toContain("账户刚换过")
    expect(zhCN).toContain("刷新页面")
    document.documentElement.lang = "zh-TW"
    const zhTW = describeCodexSaveError(stale, T)
    expect(zhTW).toContain("帳戶剛換過")
    expect(zhTW).toContain("重新整理頁面")
    document.documentElement.lang = "en"
    const en = describeCodexSaveError(stale, T)
    expect(en).toContain("the account was just switched")
    expect(en).toMatch(/reload the page/i)
    for (const text of [zhCN, zhTW, en]) {
      expect(text).not.toMatch(/redaction placeholder|enter the real value/)
    }
  })

  it("recognizes it for every field and however the error arrives", () => {
    document.documentElement.lang = "zh-CN"
    const hint = describeCodexSaveError(stale, T)
    const sameCause: unknown[] = [
      {
        code: "invalid_input",
        message:
          'env OPENAI_API_KEY is the redaction placeholder "********" and there is no stored value to keep; enter the real value',
      },
      {
        code: "invalid_input",
        message:
          'codexModelCatalog is the redaction placeholder "********" and there is no stored value to keep; enter the real value',
      },
      // A transport that hands the error body over as an Error's message.
      new Error(JSON.stringify(stale)),
    ]
    for (const error of sameCause) {
      expect(describeCodexSaveError(error, T)).toBe(hint)
    }
  })

  it("leaves every other error as it was", () => {
    document.documentElement.lang = "zh-CN"
    // A new provider given the placeholder as its key: nothing went stale,
    // a real key has to be typed.
    const newKey =
      "The API key is the redaction placeholder; enter the real key"
    expect(
      describeCodexSaveError({ code: "invalid_input", message: newKey }, T)
    ).toBe(newKey)
    expect(
      describeCodexSaveError(
        { code: "invalid_input", message: "configJson is not valid JSON" },
        T
      )
    ).toBe("configJson is not valid JSON")
    expect(describeCodexSaveError(new Error("disk full"), T)).toBe("disk full")
    const catalog =
      'the key was rejected (HTTP 401): nope\n[codexCatalog] {"code":"unauthorized","params":{"status":"401"}}'
    expect(describeCodexSaveError(new Error(catalog), T)).toBe(
      "Key rejected (HTTP 401)."
    )
  })

  it("needs the whole sentence, not just its second half", () => {
    document.documentElement.lang = "zh-CN"
    const secondHalfOnly =
      "env OPENAI_API_KEY was removed and there is no stored value to keep; enter the real value"
    expect(
      describeCodexSaveError(
        { code: "invalid_input", message: secondHalfOnly },
        T
      )
    ).toBe(secondHalfOnly)
  })
})

// The sentences as the server writes them, read from its source: rewording
// `placeholder_error` in src-tauri/src/cowork.rs turns this red instead of
// quietly bringing the English text back.
describe("the server's own wording (src-tauri/src/cowork.rs)", () => {
  afterEach(() => {
    document.documentElement.lang = ""
  })

  const cowork = readFileSync(
    join(__dirname, "../../src-tauri/src/cowork.rs"),
    "utf8"
  )
  const unescape = (literal: string) => literal.replace(/\\(.)/g, "$1")
  const rustString = (pattern: RegExp) => {
    const m = pattern.exec(cowork)
    return m ? unescape(m[1]) : undefined
  }

  it("turns every placeholder_error into the reload hint", () => {
    const redacted = rustString(
      /pub const REDACTED: &str = "((?:[^"\\]|\\.)*)";/
    )
    const template = rustString(
      /fn placeholder_error\(what: &str\)[^{]*\{\s*AppCommandError::invalid_input\(format!\(\s*"((?:[^"\\]|\\.)*)"/
    )
    expect(redacted).toBe("********")
    expect(template).toContain("{what}")
    // The fixed field names it is called with, plus what the `format!` ones
    // (`env {k}`, `{what} {path}`) come out as.
    const literal = [
      ...cowork.matchAll(/placeholder_error\("((?:[^"\\]|\\.)*)"\)/g),
    ].map((m) => unescape(m[1]))
    expect(literal.length).toBeGreaterThanOrEqual(2)
    const whats = [
      ...literal,
      "env OPENAI_API_KEY",
      "configJson apiKey",
      "codexAuthJson OPENAI_API_KEY",
      "grokConfigToml model_providers.cowork.api_key",
    ]
    document.documentElement.lang = "zh-CN"
    const hint = coworkText("zh-CN", "aiAccStaleSave")
    for (const what of whats) {
      const message = template!
        .replace("{what}", what)
        .replace("{REDACTED}", redacted!)
      expect(
        describeCodexSaveError({ code: "invalid_input", message }, T)
      ).toBe(hint)
    }
  })

  it("leaves the new-provider placeholder error as it is", () => {
    const newKey = rustString(
      /fn check_new_provider_key[\s\S]*?AppCommandError::invalid_input\(\s*"((?:[^"\\]|\\.)*)"/
    )
    expect(newKey).toContain("redaction placeholder")
    document.documentElement.lang = "zh-CN"
    expect(
      describeCodexSaveError({ code: "invalid_input", message: newKey! }, T)
    ).toBe(newKey)
  })
})
