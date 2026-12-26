import { describe, expect, it } from "vitest"

import { parseSkillFailure } from "./skill-link-errors"

describe("parseSkillFailure：后端的原话归类，路径单独取出来", () => {
  it.each([
    [
      "a real directory already exists at '/home/u/.codex/skills/x' — delete or rename it first",
      "folder",
      "/home/u/.codex/skills/x",
    ],
    // 办公那一套的说法没有后半句
    [
      "a real directory already exists at '/home/u/.codex/skills/docx'",
      "folder",
      "/home/u/.codex/skills/docx",
    ],
    [
      "a different link already exists at '/home/u/.grok/skills/x' (points to '/opt/x') — remove it first",
      "link",
      "/home/u/.grok/skills/x",
    ],
    ["io error: Permission denied (os error 13)", "permission", null],
    ["io error: Operation not permitted (os error 1)", "permission", null],
    ["io error: Read-only file system (os error 30)", "permission", null],
    // Windows 的文字跟着系统语言走，只认编号
    ["io error: 拒绝访问。 (os error 5)", "permission", null],
    [
      "io error: remove link /home/u/.claude/skills/x: Permission denied (os error 13)",
      "permission",
      "/home/u/.claude/skills/x",
    ],
    ["io error: No space left on device (os error 28)", "diskFull", null],
    ["io error: Disk quota exceeded (os error 122)", "diskFull", null],
    ["io error: 磁盘空间不足。 (os error 112)", "diskFull", null],
  ] as const)("%s", (raw, kind, path) => {
    expect(parseSkillFailure(raw)).toMatchObject({ kind, path })
  })

  it("路径里有单引号也整段取出来", () => {
    expect(
      parseSkillFailure(
        "a real directory already exists at '/home/u/it's mine/skills/x' — delete or rename it first"
      ).path
    ).toBe("/home/u/it's mine/skills/x")
  })

  it("认不出的照原话；Linux 的 5 号错误是读写出错，不当成没权限", () => {
    expect(parseSkillFailure("central expert store is unavailable: x")).toEqual(
      {
        kind: null,
        path: null,
        text: "central expert store is unavailable: x",
      }
    )
    expect(
      parseSkillFailure("io error: Input/output error (os error 5)").kind
    ).toBeNull()
  })

  it("Claude 配置目录不能用的说明，去掉前面那半句英文", () => {
    expect(
      parseSkillFailure(
        'agent does not support skills: ClaudeCode：CLAUDE_CONFIG_DIR ("~/.x") 不是绝对路径，这里不管理 Claude Code 的全局技能'
      ).text
    ).toBe(
      'CLAUDE_CONFIG_DIR ("~/.x") 不是绝对路径，这里不管理 Claude Code 的全局技能'
    )
  })

  it.each([
    ["this skill is no longer there: /home/u/.gemini/skills/x", "gone"],
    ["custom skill not found: lib-x", "gone"],
    // 老后端的说法
    ["ACP protocol error: skill not found: x", "gone"],
    ["invalid skill source: path does not exist: /home/u/x", "gone"],
    ["this skill was changed since it was opened: /home/u/x", "changed"],
    ["this save would leave the skill empty: /home/u/x", "empty"],
    ["Failed to buffer the request body: length limit exceeded", "tooLarge"],
    ["HTTP 413", "tooLarge"],
    [
      "io error: 'ext-lib' is a symlink, not an editable custom skill",
      "linkedOut",
    ],
    [
      "io error: skill 'officecli-xlsx' is not synced — run sync first",
      "notSynced",
    ],
  ])("打开的那一份变了、不能在这里改、没同步：%s", (raw, kind) => {
    expect(parseSkillFailure(raw)).toEqual({ kind, path: null, text: raw })
  })

  it.each([
    [
      "/home/u/.gemini/skills: ACP protocol error: failed to read skills directory: Permission denied (os error 13)",
      "readDenied",
      "/home/u/.gemini/skills",
    ],
    [
      "C:\\Users\\u\\.gemini\\skills: ACP protocol error: failed to read skills directory: Not a directory (os error 20)",
      "unreadable",
      "C:\\Users\\u\\.gemini\\skills",
    ],
    // 读不出来不能说成「没有权限写入」
    [
      "ACP protocol error: failed to read skill content: Permission denied (os error 13)",
      "readDenied",
      null,
    ],
  ])("读不出来：%s", (raw, kind, path) => {
    expect(parseSkillFailure(raw)).toEqual({ kind, path, text: raw })
  })

  it.each([
    ["a skill with id 'notes' already exists", "exists"],
    [
      "'brainstorming' is a built-in skill id and can't be used for a custom skill",
      "reserved",
    ],
    ["skill id can only include letters, numbers, '-', '_' and '.'", "badName"],
    ["skill id cannot start with a dot (.)", "badName"],
    ["skill id cannot contain path separators", "badName"],
  ])("新建时名字不行：%s", (raw, kind) => {
    expect(parseSkillFailure(raw)).toEqual({ kind, path: null, text: raw })
  })
})
