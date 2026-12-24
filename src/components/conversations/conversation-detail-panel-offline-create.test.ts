import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

// #3273：新会话断网发第一句，要先建会话；建会话的请求根本没到服务器时，和
// 已有会话的发送失败（onSendFailed，#1962 / #2899）一样标成 offline，排队区
// 显示「等待联网」，联网后由 useOfflineSendAutoRetry 自动重发一次；不再弹
// 「无法创建会话」的红框。别的失败照旧是普通失败加红框。
const source = readFileSync(
  join(__dirname, "conversation-detail-panel.tsx"),
  "utf8"
)

function createCatchBlock(): string {
  const from = source.indexOf('"[ConversationTabView] create conversation:"')
  expect(from).toBeGreaterThan(-1)
  const to = source.indexOf("} finally {", from)
  expect(to).toBeGreaterThan(from)
  return source.slice(from, to)
}

describe("a new conversation's create failing while offline", () => {
  it("marks the requeued first message offline when the server was unreachable", () => {
    const block = createCatchBlock()
    expect(block).toContain("isServerUnreachableError(e)")
    expect(block).toContain("!wasOfflineAutoRetried(sentQueueItemId)")
    expect(block).toMatch(
      /mqRequeueFailed\(\s*draft,\s*selectedModeIdArg \?\? null,\s*autoResend \? "offline" : undefined\s*\)/
    )
  })

  it("shows the create-failed banner only for failures that are not offline", () => {
    const block = createCatchBlock()
    const banner = block.indexOf(
      'setAgentConnectError(tWelcome("createConversationFailed"))'
    )
    expect(banner).toBeGreaterThan(-1)
    const guard = block.lastIndexOf("if (", banner)
    expect(block.slice(guard, banner)).toContain("!autoResend")
  })
})
