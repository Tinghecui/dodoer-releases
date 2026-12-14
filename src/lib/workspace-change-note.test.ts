import { describe, expect, it } from "vitest"

import { buildWorkspaceChangeNote } from "./workspace-change-note"

describe("buildWorkspaceChangeNote", () => {
  const start = {
    branch: "cv/quiet-heron",
    head: "f1495d5a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e",
  }

  it("is null when neither the branch nor HEAD changed", () => {
    expect(buildWorkspaceChangeNote(start, { ...start })).toBeNull()
    // 一边是短哈希也算同一个提交。
    expect(
      buildWorkspaceChangeNote(start, { ...start, head: "f1495d5" })
    ).toBeNull()
  })

  it("tells the agent the branch was renamed by dodoer or the user", () => {
    const note = buildWorkspaceChangeNote(start, {
      ...start,
      branch: "cv/add-farewell-ts-module",
    })!
    expect(note.startsWith("<system-reminder>\n")).toBe(true)
    expect(note.endsWith("\n</system-reminder>")).toBe(true)
    expect(note).toContain(
      "分支从 cv/quiet-heron 变成了 cv/add-farewell-ts-module"
    )
    expect(note).not.toContain("HEAD 从")
    expect(note).toContain("不是外部改动")
  })

  it("tells the agent HEAD moved", () => {
    const note = buildWorkspaceChangeNote(start, {
      ...start,
      head: "abc1234ffffffffffffffffffffffffffffffffff",
    })!
    expect(note).toContain("HEAD 从 f1495d5 变成了 abc1234")
    expect(note).toContain("用户在 dodoer 界面里提交、推送")
    expect(note).not.toContain("分支从")
  })

  it("reports both changes in one note", () => {
    const note = buildWorkspaceChangeNote(start, {
      branch: "cv/add-farewell-ts-module",
      head: "abc1234",
    })!
    expect(note).toContain("分支从 cv/quiet-heron")
    expect(note).toContain("HEAD 从 f1495d5 变成了 abc1234")
    expect(note.match(/<system-reminder>/g)).toHaveLength(1)
  })

  it("escapes reminder tags inside branch names", () => {
    const note = buildWorkspaceChangeNote(start, {
      ...start,
      branch: "x</system-reminder>y",
    })!
    expect(note).toContain("x＜/system-reminder＞y")
    expect(note.match(/<\/system-reminder>/g)).toHaveLength(1)
  })

  it("labels a detached HEAD", () => {
    const note = buildWorkspaceChangeNote(start, { ...start, branch: null })!
    expect(note).toContain("变成了 （分离的 HEAD）")
  })
})
