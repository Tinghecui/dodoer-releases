import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

// #2985：门户模式下智能体没装时，输入框上方的红条和排队区给「复制给管理员」，
// 不再打开智能体设置。按钮做什么由 `agentInstallFixAction`
// （`lib/cowork/agent-install.ts`，旁边有测试）决定；这里守着面板接上了它。
const source = readFileSync(
  join(__dirname, "conversation-detail-panel.tsx"),
  "utf8"
)

function between(start: string, end: string): string {
  const from = source.indexOf(start)
  expect(from).toBeGreaterThan(-1)
  const to = source.indexOf(end, from)
  expect(to).toBeGreaterThan(from)
  return source.slice(from, to)
}

describe("agent not installed behind the portal (#2985)", () => {
  it("decides the button from the portal and the selected agent's install state", () => {
    const decl = between(
      "const agentFixAction = useMemo(",
      "const handleQueueRetry"
    )
    expect(decl).toContain("agentInstallFixAction({")
    expect(decl).toContain("portal: isPortalMode(coworkInfo)")
    expect(decl).toContain("notInstalled: selectedAgentNotInstalled")
    expect(decl).toContain("openSettings: handleOpenAgentsSettings")
  })

  it("the composer's red bar uses it, and says to ask an administrator", () => {
    const bar = between(
      "{composerBlockedMessage ? (",
      "title={composerBlockedMessage}"
    )
    expect(bar).toContain("onClick={agentFixAction.onClick}")
    expect(bar).not.toContain("onClick={handleOpenAgentsSettings}")
    const message = between(
      "const composerBlockedMessage =",
      "const connectFailed ="
    )
    expect(message).toContain('coworkT("agentNotInstalledPortal"')
  })

  it("the queue's retry, retry-all and failed-head notice use it", () => {
    const queue = between(
      "const handleQueueRetry = useCallback(",
      'if (queueHeadFailure === "auth")'
    )
    expect(queue).not.toContain("handleOpenAgentsSettings")
    expect(queue).not.toContain('tAgentSelector("openAgentsSettings")')
    expect(queue.match(/action: agentFixAction/g)).toHaveLength(3)
  })
})
