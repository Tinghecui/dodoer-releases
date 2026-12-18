import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

// #3139：新会话发出第一句、等回复时刷新，之后智能体退出、什么都没回，
// 这句话从对话里消失，排队区里也没有。存取和认回的判断在
// `src/lib/cowork/failed-turn.ts`，由它旁边的测试跑；这里守着面板把它们接上：
// 发出去时存、刷新回来认回成「这一轮发的是哪条」、这一轮结束和没送出去时删。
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

describe("the in-flight message survives a reload (#3139)", () => {
  it("stores the message right before each send goes out", () => {
    const send = between(
      "const handleSend = useCallback(",
      "  // Sync handleSend ref"
    )
    // 已有会话、新建会话两条路都要在发之前存。
    const sends = send.split("lifecycleSend(draft, selectedModeIdArg, {")
    expect(sends.length).toBe(3)
    for (const before of sends.slice(0, 2)) {
      const tail = before.slice(-400)
      expect(tail).toContain("noteInFlight(")
    }
  })

  it("forgets it when the send bounces or fails", () => {
    const send = between(
      "const handleSend = useCallback(",
      "  // Sync handleSend ref"
    )
    const busy = between("const onTurnInProgress = () => {", "settleQueued()")
    expect(busy).toContain("forgetInFlight()")
    const failed = between(
      "const onSendFailed: SendFailedCallback",
      "return autoResend"
    )
    expect(failed).toContain("forgetInFlight()")
    expect(send).toContain("clearInFlightSend(")
  })

  it("restores the turn's message after a reload while the turn still runs", () => {
    const restore = between(
      "// #3139：刷新回来",
      "useEffect(() => {\n    const row ="
    )
    expect(restore).toContain("inFlightSendToRestore(")
    expect(restore).toContain("readInFlightSend(")
    expect(restore).toContain("pendingUserMessageId")
    expect(restore).toContain("lastSentRef.current = {")
  })

  it("clears it when the turn ends, failed or not", () => {
    const ended = between(
      "const sent = lastSentRef.current\n    lastSentRef.current = null\n    const authFailed",
      "settleEndedTurn("
    )
    expect(ended).toContain("writeInFlightSend(failedTurnConvId, null)")
  })
})
