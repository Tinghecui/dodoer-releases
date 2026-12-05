/**
 * 分叉失败时给用户看什么（#2493）。
 *
 * 后端分叉写库失败时，错误会被包成 `ACP protocol error: …`，里面是数据库的
 * 英文原文（`UNIQUE constraint failed`、`SQLITE_BUSY` 这类）。这些对用户没有
 * 意义，归为「说不清」，界面换成固定的 CoTeam 文案，原文只打到控制台。
 * 其余错误照原样带上原因。
 *
 * 另外认出发送被 `AcpError::ForkUnsaved` 拒绝的情况：和 `conversation-moved.ts`
 * 一样按后端的字样认，后端那句话改了要一起改这里。
 */

export type ForkFailureReason =
  | { kind: "unexplained" }
  | { kind: "said"; text: string }

/** 出现这些字样的错误是后端内部的原文，不给用户看。 */
const UNEXPLAINED_PATTERNS = [
  /ACP protocol error/i,
  /UNIQUE constraint/i,
  /\bSQLITE_/i,
]

/** `AcpError::ForkUnsaved` 的 Display 原文里的一段。 */
const FORK_UNSAVED_MARKER = "the fork was not saved"

/** 和会话面板原来一样把错误转成文字：Error 取 message，对象整个转成 JSON。 */
function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "object" && err !== null) {
    try {
      return JSON.stringify(err)
    } catch {
      return String(err)
    }
  }
  return String(err ?? "")
}

export function forkFailureReason(err: unknown): ForkFailureReason {
  const text = errorText(err)
  if (!text.trim() || UNEXPLAINED_PATTERNS.some((p) => p.test(text))) {
    return { kind: "unexplained" }
  }
  return { kind: "said", text }
}

/** 分叉失败提示的标题：说不清的用 `unexplained`，其余用 `said(原因)`。 */
export function forkFailureTitle(
  err: unknown,
  texts: { unexplained: string; said: (reason: string) => string }
): string {
  const reason = forkFailureReason(err)
  return reason.kind === "unexplained"
    ? texts.unexplained
    : texts.said(reason.text)
}

/** 发送是不是因为分叉没存上而被后端拒绝（Tauri 是字符串，网页是错误体）。 */
export function isForkUnsavedError(err: unknown): boolean {
  let message: unknown = err
  if (err && typeof err === "object") {
    message = (err as { message?: unknown }).message
  }
  return typeof message === "string" && message.includes(FORK_UNSAVED_MARKER)
}
