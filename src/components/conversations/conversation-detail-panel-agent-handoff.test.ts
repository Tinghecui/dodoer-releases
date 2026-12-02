import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

// #2182：已有会话的回复下面能换别的智能体接着聊。交接本身在
// `agent-handoff.test.ts` 测，这里只守住会话面板把它接上了。
const source = readFileSync(
  join(__dirname, "conversation-detail-panel.tsx"),
  "utf8"
)

describe("会话面板接上「用其他智能体从此处继续」", () => {
  it("存过的会话把处理函数和可选的智能体交给消息列表", () => {
    expect(source).toMatch(
      /onContinueFromTurn=\{\s*hasPersistedConversation && canAskSelection\s*\? handleContinueFromTurn/
    )
    expect(source).toContain("continueAgents={continueAgents}")
  })

  it("开的是所选智能体的空白草稿，不是这个会话自己的智能体", () => {
    const start = source.indexOf("const handleContinueFromTurn = useCallback(")
    const block = source.slice(start, start + 2000)
    expect(block).toContain("startAgentHandoff(")
    expect(block).toContain("forceAgent,")
    expect(block).toContain("freshDraft: true")
  })

  it("可选的智能体里不含这个会话自己的", () => {
    expect(source).toContain("a.agent_type !== selectedAgent")
  })
})
