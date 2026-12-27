"use client"

// 留言里 @ 人（抢先版收件箱第二步 4d）：留言框里光标前面是「@」加几个字母时，
// 弹出可以提到的人（复用 `targets`：没停用的同事，不含自己），点一个把那段
// 换成「@登录名 」。认不认、通不通知由服务端决定：@ 前面要是行首或空白，只认
// 没停用的员工；看不到这个会话的人不通知，发完告诉写的人（mentionSkipped）。

import { useEffect, useState } from "react"
import { useCoworkText } from "@/lib/cowork/i18n"
import { teamTargets, type TeamUser } from "@/lib/cowork/team"

/** 最多列几个人。 */
export const MENTION_PICKER_MAX = 6

/**
 * 光标前面是不是正在打的一个 @：「@」在行首或空白后面，后面只有登录名能用的
 * 字符（可以还没打）。是就给出「@」的位置和已经打的那段。
 */
export function mentionQuery(
  text: string,
  caret: number
): { start: number; query: string } | null {
  const before = text.slice(0, caret)
  const m = /(^|\s)@([a-z0-9]{0,20})$/.exec(before)
  if (!m) return null
  return { start: before.length - m[2].length - 1, query: m[2] }
}

/** 按登录名开头或显示名包含来筛。 */
export function mentionMatches(
  users: readonly TeamUser[],
  query: string
): TeamUser[] {
  const q = query.toLocaleLowerCase()
  return users
    .filter(
      (u) => u.name.startsWith(q) || u.label.toLocaleLowerCase().includes(q)
    )
    .slice(0, MENTION_PICKER_MAX)
}

/** 把「@」到光标这一段换成「@登录名 」，返回新文字和新的光标位置。 */
export function applyMention(
  text: string,
  caret: number,
  start: number,
  name: string
): { text: string; caret: number } {
  const insert = `@${name} `
  return {
    text: text.slice(0, start) + insert + text.slice(caret),
    caret: start + insert.length,
  }
}

/**
 * 第一次用到时拉一次能提到的人；拉不到就当没有（不弹）。`active` 为假时不拉。
 */
export function useMentionCandidates(active: boolean): TeamUser[] | null {
  const [users, setUsers] = useState<TeamUser[] | null>(null)
  const [asked, setAsked] = useState(false)
  if (active && !asked) setAsked(true)
  useEffect(() => {
    if (!asked) return
    let alive = true
    teamTargets().then(
      (targets) => {
        if (alive) setUsers(targets.users)
      },
      () => {
        if (alive) setUsers([])
      }
    )
    return () => {
      alive = false
    }
  }, [asked])
  return users
}

export function CommentMentionPicker({
  users,
  onPick,
}: {
  users: readonly TeamUser[]
  onPick: (user: TeamUser) => void
}) {
  const ct = useCoworkText()
  if (users.length === 0) return null
  return (
    <ul
      aria-label={ct("commentMentionPicker")}
      data-comment-mention-picker=""
      className="flex flex-col rounded-md border bg-popover p-0.5 text-[0.75rem] shadow-sm"
    >
      {users.map((u) => (
        <li key={u.name}>
          <button
            type="button"
            data-comment-mention={u.name}
            // 按下时不抢走输入框的焦点和光标位置。
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onPick(u)}
            className="flex w-full min-w-0 items-center gap-2 rounded px-2 py-1 text-left hover:bg-[var(--g-hover)]"
          >
            <span dir="auto" className="min-w-0 flex-1 truncate">
              {u.label}
            </span>
            <span className="shrink-0 text-muted-foreground">{u.name}</span>
          </button>
        </li>
      ))}
    </ul>
  )
}
