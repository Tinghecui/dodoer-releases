import { describe, expect, it } from "vitest"

import { coworkText } from "@/lib/cowork/i18n"

import {
  forkFailureReason,
  forkFailureTitle,
  isForkUnsavedError,
} from "./fork-failure"

// 后端写库失败时包出来的样子（`AcpError::protocol(e.to_string())`）。
const PROTOCOL =
  "ACP protocol error: failed to save the fork: Execution Error: error returned from database: (code: 2067) UNIQUE constraint failed: conversation.external_id"
// 后端 `AcpError::ForkUnsaved` 的原文，前端按其中的字样认它。
const FORK_UNSAVED =
  "the fork was not saved, so this conversation is out of step with its agent; reopen it. Nothing was sent"

const RAW_MARKERS = [/ACP protocol error/i, /UNIQUE constraint/i, /SQLITE_/i]

/** 和会话面板一样取提示文字：说不清的用 CoTeam 文案，其余带上原因。 */
function panelTitle(err: unknown, locale = "zh-CN"): string {
  return forkFailureTitle(err, {
    unexplained: coworkText(locale, "forkFailedUnexplained"),
    said: (reason) => `会话分叉失败：${reason}`,
  })
}

describe("forkFailureReason", () => {
  it.each([
    ["a protocol-wrapped database error (Tauri string)", PROTOCOL],
    [
      "the same on the web path",
      { code: "task_execution_failed", message: PROTOCOL },
    ],
    ["a bare UNIQUE constraint", new Error("UNIQUE constraint failed: x.y")],
    ["an SQLite error code", "database is locked (SQLITE_BUSY)"],
    ["an empty error", ""],
    ["an Error without words", new Error("   ")],
  ])("treats %s as unexplained", (_name, err) => {
    expect(forkFailureReason(err)).toEqual({ kind: "unexplained" })
  })

  it("keeps any other reason as the backend said it", () => {
    expect(forkFailureReason(new Error("connection not found: c-1"))).toEqual({
      kind: "said",
      text: "connection not found: c-1",
    })
    expect(
      forkFailureReason({ code: "not_found", message: "turn t-9 not found" })
    ).toEqual({
      kind: "said",
      text: '{"code":"not_found","message":"turn t-9 not found"}',
    })
    expect(forkFailureReason("agent does not support forking")).toEqual({
      kind: "said",
      text: "agent does not support forking",
    })
  })
})

describe("forkFailureTitle", () => {
  it("never shows the database's own words", () => {
    for (const err of [
      PROTOCOL,
      { code: "task_execution_failed", message: PROTOCOL },
      new Error("SQLITE_CONSTRAINT: UNIQUE constraint failed"),
    ]) {
      for (const locale of ["en", "zh-CN", "zh-TW"]) {
        const title = panelTitle(err, locale)
        for (const marker of RAW_MARKERS) expect(title).not.toMatch(marker)
        expect(title).toBe(coworkText(locale, "forkFailedUnexplained"))
      }
    }
  })

  it("says in Chinese that nothing changed and the user can retry", () => {
    expect(panelTitle(PROTOCOL)).toBe(
      "分叉没有成功，原对话没有改动。可以稍后重试，或从别的回复分叉。"
    )
  })

  it("keeps the reason for other failures", () => {
    expect(panelTitle(new Error("connection not found: c-1"))).toBe(
      "会话分叉失败：connection not found: c-1"
    )
  })
})

describe("isForkUnsavedError", () => {
  it("recognizes the backend's refusal on both transports", () => {
    expect(isForkUnsavedError(FORK_UNSAVED)).toBe(true)
    expect(isForkUnsavedError(new Error(FORK_UNSAVED))).toBe(true)
    expect(
      isForkUnsavedError({ code: "invalid_input", message: FORK_UNSAVED })
    ).toBe(true)
  })

  it("leaves other failures alone", () => {
    expect(isForkUnsavedError("HTTP 413")).toBe(false)
    expect(isForkUnsavedError(null)).toBe(false)
    expect(isForkUnsavedError({ code: "http_error" })).toBe(false)
  })
})
