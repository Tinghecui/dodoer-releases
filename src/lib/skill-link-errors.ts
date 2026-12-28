// 启用、停用、读、存、删、新建技能没成时，后端给的是一句英文原话（`#[error]` 的
// 文字，常带完整路径）。常见的几种归成类，界面用自己的话说；认不出的照原话给。
// 原话在 src-tauri/src/commands/{acp,experts,science,office_tools,custom_skills}.rs
// 和 src-tauri/src/acp/error.rs。

export type SkillFailureKind =
  | "folder"
  | "link"
  | "permission"
  | "diskFull"
  /** 新建、复制、导入时名字不行：重名、是内置技能的名字、有不能用的字 */
  | "exists"
  | "reserved"
  | "badName"
  /** 列表里的那一份已经不在原处 */
  | "gone"
  /** 打开以后别处改过，没有存 */
  | "changed"
  /** 存下去就什么都不剩了，没有存 */
  | "empty"
  /** 内容太大，服务器（或前面的代理）不收 */
  | "tooLarge"
  /** 中央目录里的这一个是指向别处的链接，不在这里改 */
  | "linkedOut"
  /** 办公技能要先同步 */
  | "notSynced"
  /** 技能的目录或内容读不出来：没有权限的，和别的原因 */
  | "readDenied"
  | "unreadable"

export interface SkillFailure {
  /** 认不出是 null，这时界面照 `text` 显示 */
  kind: SkillFailureKind | null
  /** 原话里带的路径（占着位置的、动不了的、读不了的那个） */
  path: string | null
  text: string
}

const FOLDER = /a real directory already exists at '(.+?)'(?= — |$)/
const LINK = /a different link already exists at '(.+?)' \(points to /
const REMOVE = /remove link (.+?): /

// 系统报的错：Unix 认文字，Windows 的文字跟着系统语言走，只能认编号。
// 5 在 Windows 上是拒绝访问，在 Linux 上是读写出错，要分开。
function ioKind(raw: string): SkillFailureKind | null {
  if (
    /no space left on device|disk quota exceeded|\(os error 112\)/i.test(raw)
  ) {
    return "diskFull"
  }
  if (
    /permission denied|operation not permitted|read-only file system|access is denied/i.test(
      raw
    ) ||
    (/\(os error 5\)/.test(raw) && !/input\/output error/i.test(raw))
  ) {
    return "permission"
  }
  return null
}

// 「<目录>: ACP protocol error: failed to read skills directory: …」
const UNREADABLE = /^(?:(.+?): )?ACP protocol error: failed to read skill/

function ownKind(raw: string): SkillFailureKind | null {
  if (
    /this skill is no longer there: |custom skill not found: |^(ACP protocol error: )?skill not found: |invalid skill source: path does not exist: /.test(
      raw
    )
  ) {
    return "gone"
  }
  if (/this skill was changed since it was opened: /.test(raw)) return "changed"
  if (/this save would leave the skill empty: /.test(raw)) return "empty"
  if (/length limit exceeded|\bHTTP 413\b/i.test(raw)) return "tooLarge"
  if (/'.+' is a symlink, not an editable custom skill/.test(raw)) {
    return "linkedOut"
  }
  if (/skill '.+' is not synced — run sync first/.test(raw)) return "notSynced"
  return null
}

function nameKind(raw: string): SkillFailureKind | null {
  if (/a skill with id '.+' already exists/.test(raw)) return "exists"
  if (/'.+' is a built-in skill id and can't be used/.test(raw)) {
    return "reserved"
  }
  if (
    /skill id (can only include letters|cannot start with a dot|cannot contain path separators)/.test(
      raw
    )
  ) {
    return "badName"
  }
  return null
}

export function parseSkillFailure(
  raw: string | null | undefined
): SkillFailure {
  const text = raw?.trim() ?? ""
  const folder = FOLDER.exec(text)
  if (folder) return { kind: "folder", path: folder[1], text }
  const link = LINK.exec(text)
  if (link) return { kind: "link", path: link[1], text }
  const name = nameKind(text) ?? ownKind(text)
  if (name) return { kind: name, path: null, text }
  const unreadable = UNREADABLE.exec(text)
  if (unreadable) {
    const denied = ioKind(text) === "permission"
    return {
      kind: denied ? "readDenied" : "unreadable",
      path: unreadable[1] ?? null,
      text,
    }
  }
  const io = ioKind(text)
  if (io) return { kind: io, path: REMOVE.exec(text)?.[1] ?? null, text }
  // 「agent does not support skills: ClaudeCode：CLAUDE_CONFIG_DIR …」：
  // 后面那半句已经说清楚了，前面的英文不要
  const note = /：(CLAUDE_CONFIG_DIR .+)$/s.exec(text)
  return { kind: null, path: null, text: note ? note[1] : text }
}

/** 读的时候：那一份不是 UTF-8（比如被存成了 GBK、UTF-16），读不成文字 */
export function isNotUtf8(raw: string): boolean {
  return raw.includes("stream did not contain valid UTF-8")
}
