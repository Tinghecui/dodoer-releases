import { afterEach, describe, expect, it, vi } from "vitest"
import {
  buildAgentHandoffPrompt,
  collectHandoffRounds,
  startAgentHandoff,
  type HandoffPromptLabels,
} from "./agent-handoff"
import {
  consumeContinuePrompt,
  resetContinuePromptsForTests,
} from "./cowork/continue-handoff"
import type { MessageTurn, TurnRole } from "./types"

function turn(
  id: string,
  role: TurnRole,
  blocks: MessageTurn["blocks"],
  extra: Partial<MessageTurn> = {}
): MessageTurn {
  return { id, role, blocks, timestamp: "2026-12-01T00:00:00Z", ...extra }
}

const text = (t: string) => ({ type: "text" as const, text: t })
const tool = {
  type: "tool_use" as const,
  tool_use_id: "t1",
  tool_name: "Read",
  input_preview: null,
}

const labels: HandoffPromptLabels = {
  intro: "INTRO",
  user: "USER",
  reply: "REPLY",
  truncated: (count) => `DROPPED ${count}`,
  outro: "OUTRO",
}

describe("collectHandoffRounds", () => {
  const turns: MessageTurn[] = [
    turn("turn-1", "user", [text("第一问")]),
    turn("turn-2", "assistant", [
      { type: "thinking", text: "想一想" },
      text("我先看看"),
      tool as MessageTurn["blocks"][number],
      text("第一答"),
    ]),
    turn("turn-3", "user", [text("第二问")]),
    turn("turn-4", "assistant", [text("第二答")], {
      source_turn_id: "parser-4",
    }),
    turn("turn-5", "user", [text("第三问")]),
    turn("turn-6", "assistant", [text("第三答")]),
  ]

  it("截到所选那条回复所在的一轮，只带用户的话和最终回复", () => {
    expect(collectHandoffRounds(turns, "turn-4")).toEqual([
      { user: "第一问", reply: "第一答" },
      { user: "第二问", reply: "第二答" },
    ])
  })

  it("认解析器给的回合名", () => {
    expect(collectHandoffRounds(turns, "parser-4")).toHaveLength(2)
  })

  it("找不到回合时整段都带上", () => {
    expect(collectHandoffRounds(turns, "nope")).toHaveLength(3)
  })
})

describe("buildAgentHandoffPrompt", () => {
  it("带原会话链接和逐轮记录", () => {
    const out = buildAgentHandoffPrompt({
      labels,
      conversationId: 42,
      rounds: [{ user: "问", reply: "答" }],
    })
    expect(out).toContain("codeg://session/42")
    expect(out).toContain("### USER\n问")
    expect(out).toContain("### REPLY\n答")
    expect(out.endsWith("OUTRO")).toBe(true)
    expect(out).not.toContain("DROPPED")
  })

  it("超长时从最早的几轮丢，并注明丢了几轮", () => {
    const rounds = Array.from({ length: 5 }, (_, i) => ({
      user: `问${i}`,
      reply: "x".repeat(100),
    }))
    const out = buildAgentHandoffPrompt({
      labels,
      conversationId: 1,
      rounds,
      maxChars: 300,
    })
    expect(out.length).toBeLessThanOrEqual(300)
    expect(out).toContain("问4")
    expect(out).not.toContain("问0")
    expect(out).toMatch(/DROPPED \d/)
  })

  it("只剩一轮还超长时截短回复", () => {
    const out = buildAgentHandoffPrompt({
      labels,
      conversationId: 1,
      rounds: [{ user: "问", reply: "y".repeat(1000) }],
      maxChars: 200,
    })
    expect(out.length).toBeLessThanOrEqual(200)
    expect(out).toContain("…")
  })
})

describe("startAgentHandoff", () => {
  afterEach(() => resetContinuePromptsForTests())

  it("开所选智能体的草稿，输入框里放带原会话链接的记录", () => {
    const openDraft = vi.fn(() => ({
      tabId: "draft-9",
      agentType: "codex" as const,
      folderId: 3,
    }))
    startAgentHandoff({
      turns: [
        turn("turn-1", "user", [text("帮我改登录页")]),
        turn("turn-2", "assistant", [text("改好了")]),
        turn("turn-3", "user", [text("再加个按钮")]),
        turn("turn-4", "assistant", [text("加好了")]),
      ],
      upToTurnId: "turn-2",
      conversationId: 77,
      labels,
      agentType: "codex",
      openDraft,
    })
    expect(openDraft).toHaveBeenCalledWith("codex")
    const prompt = consumeContinuePrompt("draft-9", {
      agentType: "codex",
      folderId: 3,
    })
    expect(prompt).toContain("codeg://session/77")
    expect(prompt).toContain("帮我改登录页")
    expect(prompt).toContain("改好了")
    expect(prompt).not.toContain("再加个按钮")
  })
})
