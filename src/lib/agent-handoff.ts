// 换智能体接着聊（#2182）：在已有会话的某条回复上选「用其他智能体从此处继续」，
// 新开一个所选智能体的会话，把原会话到这条回复为止的记录整理成一段交接文字，
// 放进新会话的输入框。原会话不动；交接文字里带原会话的链接，点了能跳回去。
//
// 只带用户的话和每一轮的最终回复（这一轮最后一次调用工具之后的文字），不带
// 思考、工具调用：新智能体要的是聊到哪了，不是上一个智能体的操作过程。

import { parkContinuePrompt } from "@/lib/cowork/continue-handoff"
import type { AgentType, MessageTurn } from "@/lib/types"

export interface HandoffRound {
  /** 用户这一轮说的话（文字部分）。 */
  user: string
  /** 这一轮的最终回复；智能体没说话（只调了工具）时是空串。 */
  reply: string
}

/** 交接文字默认最长多少字：超了从最早的几轮开始丢，并注明。 */
export const HANDOFF_MAX_CHARS = 24000

function turnText(turn: MessageTurn): string {
  return turn.blocks
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim()
}

/** 一轮里所有回复块排在一起，取最后一次调用工具之后的文字。 */
function finalReply(turns: MessageTurn[]): string {
  const blocks = turns.flatMap((t) => t.blocks)
  let start = 0
  blocks.forEach((b, i) => {
    if (b.type === "tool_use" || b.type === "tool_result") start = i + 1
  })
  const tail = blocks
    .slice(start)
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text.trim())
    .filter((s) => s.length > 0)
  if (tail.length > 0) return tail.join("\n\n")
  // 工具调用之后没再说话：退回这一轮最后一段文字。
  for (let i = turns.length - 1; i >= 0; i--) {
    const text = turnText(turns[i])
    if (text) return text
  }
  return ""
}

/**
 * 把时间线上的回合整理成一轮一轮的（用户的话 + 最终回复），截到 `upToTurnId`
 * 那条回复所在的那一轮为止。找不到 `upToTurnId` 时整段都带上。
 * 系统回合（失败行这类）不算。
 */
export function collectHandoffRounds(
  turns: readonly MessageTurn[],
  upToTurnId: string | null
): HandoffRound[] {
  let end = turns.length
  if (upToTurnId != null) {
    const idx = turns.findIndex(
      (t) => t.id === upToTurnId || t.source_turn_id === upToTurnId
    )
    if (idx >= 0) end = idx + 1
  }
  const rounds: HandoffRound[] = []
  let user: string | null = null
  let replies: MessageTurn[] = []
  const flush = () => {
    if (user === null && replies.length === 0) return
    rounds.push({ user: user ?? "", reply: finalReply(replies) })
    user = null
    replies = []
  }
  for (const turn of turns.slice(0, end)) {
    if (turn.role === "user") {
      flush()
      user = turnText(turn)
    } else if (turn.role === "assistant") {
      replies.push(turn)
    }
  }
  flush()
  return rounds.filter((r) => r.user || r.reply)
}

export interface HandoffPromptLabels {
  /** 开头的说明，已经填好原智能体名和原会话标题。 */
  intro: string
  /** 「用户」 */
  user: string
  /** 「回复」 */
  reply: string
  /** 丢了前面几轮时的说明。 */
  truncated: (count: number) => string
  /** 结尾：请新智能体接着做。 */
  outro: string
}

/**
 * 交接文字：说明 + 原会话链接 + 逐轮记录 + 结尾。超过 `maxChars` 时从最早的
 * 几轮开始丢（最近的几轮最要紧），丢了几轮写在记录前面；只剩一轮还超时把
 * 这一轮的回复截短。
 */
export function buildAgentHandoffPrompt(input: {
  labels: HandoffPromptLabels
  conversationId: number
  rounds: readonly HandoffRound[]
  maxChars?: number
}): string {
  const { labels, conversationId, rounds } = input
  const maxChars = input.maxChars ?? HANDOFF_MAX_CHARS
  const head = `${labels.intro}\ncodeg://session/${conversationId}`
  const renderRound = (r: HandoffRound) => {
    const lines: string[] = []
    if (r.user) lines.push(`### ${labels.user}\n${r.user}`)
    if (r.reply) lines.push(`### ${labels.reply}\n${r.reply}`)
    return lines.join("\n\n")
  }
  const assemble = (kept: readonly HandoffRound[], dropped: number) => {
    const parts = [head]
    if (dropped > 0) parts.push(labels.truncated(dropped))
    for (const r of kept) parts.push(renderRound(r))
    parts.push(labels.outro)
    return parts.join("\n\n")
  }
  let dropped = 0
  let text = assemble(rounds, 0)
  while (text.length > maxChars && dropped < rounds.length - 1) {
    dropped += 1
    text = assemble(rounds.slice(dropped), dropped)
  }
  if (text.length > maxChars && rounds.length > 0) {
    const last = rounds[rounds.length - 1]
    const over = text.length - maxChars
    const reply = last.reply.slice(0, Math.max(0, last.reply.length - over - 1))
    text = assemble([{ ...last, reply: `${reply}…` }], dropped)
  }
  return text
}

/** 开草稿的结果：store 说好的标签、智能体和项目（同 `OpenedDraftTarget`）。 */
export interface HandoffDraftTarget {
  tabId: string
  agentType: AgentType
  folderId: number
}

/**
 * 点了「用其他智能体从此处继续」：整理到 `upToTurnId` 为止的记录，用 `openDraft`
 * 开一个 `agentType` 的空白草稿，把交接文字存给它的输入框（草稿挂上或改挂
 * 落地时自己来取，见 `useContinuePromptDrain`）。不发送，用户看过再发。
 */
export function startAgentHandoff(input: {
  turns: readonly MessageTurn[]
  upToTurnId: string | null
  conversationId: number
  labels: HandoffPromptLabels
  agentType: AgentType
  openDraft: (agentType: AgentType) => HandoffDraftTarget
}): HandoffDraftTarget {
  const prompt = buildAgentHandoffPrompt({
    labels: input.labels,
    conversationId: input.conversationId,
    rounds: collectHandoffRounds(input.turns, input.upToTurnId),
  })
  const target = input.openDraft(input.agentType)
  // 按 store 说好的项目和智能体存：复用的草稿改挂完才取。
  parkContinuePrompt(target.tabId, {
    prompt,
    agentType: target.agentType,
    folderId: target.folderId,
  })
  return target
}
