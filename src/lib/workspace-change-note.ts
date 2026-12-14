/**
 * #2963：Claude Code 在会话开始时把当时的分支和提交（gitStatus）放进上下文。
 * 之后 dodoer 在后台给新工作树的分支改了名、用户在界面「变更」里提交推送，
 * 智能体都不知道；它看到分支和提交跟快照对不上，就以为工作区被外人动过。
 *
 * 用户发下一条消息时，比一下智能体上次看到的分支和 HEAD 跟现在的，有变化就
 * 附一段只给智能体看的说明（和 #2940 的停止说明一样走后端的
 * `internal_suffix`，包在 `<system-reminder>` 里）。
 */

/** 工作区的分支和 HEAD。 */
export interface WorkspaceGitState {
  /** 当前分支；分离 HEAD 时为 `null`。 */
  branch: string | null
  /** HEAD 指向的提交（完整或短哈希）；空仓库的未出生分支为 `null`。 */
  head: string | null
}

const NOTE_OPEN = "<system-reminder>\n"
const NOTE_CLOSE = "\n</system-reminder>"
const NOTE_HEADER = "[codeg] 上一条消息之后，工作区的 git 状态变了"

/** 分支名里出现 `<system-reminder>` 时换成全角尖括号，免得提前截断说明。 */
function escapeTags(text: string): string {
  return text.replace(/<(\/?system-reminder)>/gi, "＜$1＞")
}

function branchLabel(branch: string | null): string {
  return branch ? escapeTags(branch) : "（分离的 HEAD）"
}

function headLabel(head: string | null): string {
  return head ? escapeTags(head.slice(0, 7)) : "（还没有提交）"
}

function sameHead(a: string | null, b: string | null): boolean {
  if (!a || !b) return a === b
  // 一边是短哈希时按前缀比。
  return a.startsWith(b) || b.startsWith(a)
}

/**
 * 智能体上次看到的状态（`before`）和现在（`after`）不一样时的说明；没变化
 * 时返回 `null`。
 */
export function buildWorkspaceChangeNote(
  before: WorkspaceGitState,
  after: WorkspaceGitState
): string | null {
  const lines: string[] = []
  if (before.branch !== after.branch) {
    lines.push(
      `- 分支从 ${branchLabel(before.branch)} 变成了 ${branchLabel(after.branch)}` +
        "（dodoer 按对话内容自动给新工作树的分支改了名，或者用户在 dodoer 界面里改名、切换了分支）"
    )
  }
  if (!sameHead(before.head, after.head)) {
    lines.push(
      `- HEAD 从 ${headLabel(before.head)} 变成了 ${headLabel(after.head)}` +
        "（用户在 dodoer 界面里提交、推送或拉取了，也可能是你自己上一轮做的提交）"
    )
  }
  if (lines.length === 0) return null
  return (
    `${NOTE_OPEN}${NOTE_HEADER}：\n` +
    lines.join("\n") +
    "\n这些是用户和 dodoer 做的，不是外部改动。会话开始时的 gitStatus 快照已经过时，" +
    "以现在的状态为准，照常继续。" +
    NOTE_CLOSE
  )
}
