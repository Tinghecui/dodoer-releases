import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

// Cowork fork: a message that can never be sent is flagged failed instead of
// waiting in the queue forever. The pieces are unit-tested where they live
// (`useMessageQueue.failHead`, the queue display's hint, `worktree-start`);
// these assert they stay wired into the panel, the same way
// `conversation-detail-panel-jenny.test.ts` guards the jenny send path.
const source = readFileSync(
  join(__dirname, "conversation-detail-panel.tsx"),
  "utf8"
)
const chatInput = readFileSync(
  join(__dirname, "..", "chat", "chat-input.tsx"),
  "utf8"
)

// #2112：排队区等连接的那组保护抽成了 `useQueueConnectWatchdog`（画布卡片和
// 调度员页面也用），计时和标失败的行为由它旁边的测试跑；这里守着它的判断和
// 面板传给它的参数。
const watchdog = readFileSync(
  join(__dirname, "..", "..", "hooks", "use-queue-connect-watchdog.ts"),
  "utf8"
)

function sliceBetween(text: string, start: string, end: string): string {
  const from = text.indexOf(start)
  expect(from).toBeGreaterThan(-1)
  const to = text.indexOf(end, from)
  expect(to).toBeGreaterThan(from)
  return text.slice(from, to)
}

function between(start: string, end: string): string {
  return sliceBetween(source, start, end)
}

function inWatchdog(start: string, end: string): string {
  return sliceBetween(watchdog, start, end)
}

/** 面板调用 `useQueueConnectWatchdog` 的那一段（传的参数）。 */
function watchdogCall(): string {
  return between("useQueueConnectWatchdog({", "})")
}

// #2161：网页和服务器之间断了的时候，排队保护整组暂停（行为由
// use-queue-connect-watchdog.test.ts 跑）；这里守着面板把网页连接状态传进去。
describe("the queue watchdog pauses while the web link is down", () => {
  it("passes the web link state into the watchdog", () => {
    expect(watchdogCall()).toContain("linkUp: webLinkUp,")
    // webLinkUp 要在调用之前算好。
    expect(source.indexOf("const webLinkUp =")).toBeLessThan(
      source.indexOf("useQueueConnectWatchdog({")
    )
  })
})

describe("no usable agent fails the waiting message", () => {
  it("never counts a connection that is still coming up", () => {
    const predicate = between(
      "const connectFailed =",
      "const agentUnavailableReason ="
    )
    expect(predicate).toContain('connStatus === "error"')
    expect(predicate).toContain("autoConnectError != null")
    expect(predicate).toContain("selectedAgentNotInstalled")
    expect(predicate).toContain("agentsLoaded && usableAgentCount === 0")
    // `connecting` and `prompting` are the waits the queue exists for.
    expect(predicate).not.toContain('"connecting"')
    expect(predicate).not.toContain('"prompting"')
  })

  it("flags the head failed while the agent is unusable, and only then", () => {
    const effect = inWatchdog(
      "if (agentUnavailable == null) return",
      "}, [agentUnavailable"
    )
    expect(effect).toContain("if (queueLength === 0 || headFailed) return")
    expect(effect).toContain('failHead("send_failed")')
    const call = watchdogCall()
    // #2745：服务端那几条由服务端发，等连接的保护只看前端还排着的
    expect(call).toContain("queue: localMsgQueue,")
    expect(call).toContain("agentUnavailable,")
    expect(call).toContain("failHead: mqFailHead,")
  })

  it("keeps the send path's own wait for a connection that is not ready", () => {
    // The send still parks the message and retries a dropped connection; it
    // is the effect above, not the send, that decides the wait is hopeless.
    const start = source.indexOf("if (!connectionReady) {")
    const block = source.slice(start, start + 300)
    expect(block).toContain("keepInQueue()")
    expect(block).not.toContain("mqFailHead")
  })

  it("does not un-fail a message while there is still no usable agent", () => {
    const retry = between(
      "const handleQueueRetry = useCallback(",
      "const queueHeadFailure ="
    )
    expect(retry).toContain("if (agentUnavailableReason == null) {")
    expect(retry.indexOf("mqRetry(id)")).toBeLessThan(
      retry.indexOf("handleFocus()")
    )
    // #2985：按钮由 `agentFixAction` 定（门户模式下没装的是「复制给管理员」，
    // 别的照旧打开智能体设置）。
    expect(retry).toContain("action: agentFixAction")
  })

  it("reconnects a dropped connection when a usable agent's message is retried (#200)", () => {
    const retry = between(
      "const handleQueueRetry = useCallback(",
      "const queueHeadFailure ="
    )
    const usable = retry.slice(
      retry.indexOf("if (agentUnavailableReason == null) {"),
      retry.indexOf("return\n")
    )
    // Un-fail first, then start the connection the auto-flush waits for —
    // the same states handleSend reconnects from.
    expect(usable.indexOf("mqRetry(id)")).toBeGreaterThan(-1)
    expect(usable.indexOf("mqRetry(id)")).toBeLessThan(
      usable.indexOf("handleFocus()")
    )
    expect(usable).toContain("connStatusRef.current")
    expect(usable).toContain("status == null")
    expect(usable).toContain('status === "disconnected"')
    expect(usable).toContain('status === "error"')
    // A connection coming up, up, or mid-turn is left alone.
    expect(usable).not.toContain('"connecting"')
    expect(usable).not.toContain('"connected"')
    expect(usable).not.toContain('"prompting"')
  })

  // #1323：连接失败过、服务又好了，点一次「重试」就重连并在连上后发出去，
  // 不弹「打开 Agents 设置」（Cowork 下凭据在门户，这个指引有误导）。
  it("reconnects and then retries on a failed connection, without the Agents settings toast (#1323)", () => {
    for (const [start, target] of [
      ["const handleQueueRetry = useCallback(", "retryAfterReconnect.note(id)"],
      [
        "const handleQueueRetryAll = useCallback(",
        'retryAfterReconnect.note("all")',
      ],
    ]) {
      const fn = between(start, "const queueHeadFailure =")
      const branch = fn.slice(
        fn.indexOf('if (agentUnavailable === "connect_failed") {'),
        fn.indexOf("toast.error")
      )
      expect(branch).toContain(target)
      expect(branch).toContain("handleFocus()")
      expect(branch).toContain("return")
    }
    const effect = between(
      "retryAfterReconnect.observe({",
      "// Cowork 加的（#423）"
    )
    // #1640：连接错误一清掉就重试，不等就绪（由自动发送去等）。
    expect(effect).not.toContain("ready: connectionReady")
    expect(effect).toContain("unavailable: agentUnavailable")
    expect(effect).toContain("mqRetryAll()")
    expect(effect).toContain("mqRetry(target)")
  })

  it("routes both composers' retry and hint through the panel", () => {
    expect(source).not.toContain("onQueueRetry={mqRetry}")
    expect(source.split("onQueueRetry={handleQueueRetry}")).toHaveLength(3)
    expect(
      source.split("queueFailedHeadNotice={queueFailedHeadNotice}")
    ).toHaveLength(3)
  })

  it("routes both composers' Retry all through the panel", () => {
    expect(source.split("onQueueRetryAll={handleQueueRetryAll}")).toHaveLength(
      3
    )
  })

  it("does not un-fail anything on Retry all while there is no usable agent", () => {
    const retryAll = between(
      "const handleQueueRetryAll = useCallback(",
      "const queueHeadFailure ="
    )
    expect(retryAll).toContain("agentUnavailableReason")
    expect(retryAll).toContain("toast.error")
    expect(retryAll).toContain("`queue-agent-unavailable:${tabId}`")
    expect(retryAll).toContain("action: agentFixAction")
    const usable = retryAll.slice(
      retryAll.indexOf("if (agentUnavailableReason == null) {"),
      retryAll.indexOf("return\n")
    )
    // Reconnect only when something was cleared and the connection is down.
    expect(usable).toContain("mqRetryAll()")
    expect(usable.indexOf("mqRetryAll()")).toBeLessThan(
      usable.indexOf("handleFocus()")
    )
    expect(usable).toContain("cleared > 0")
    expect(usable).toContain('status === "disconnected"')
    expect(usable).toContain('status === "error"')
    expect(usable).toContain("status == null")
  })

  it("drops the waiting-for-the-agent line once the head is failed", () => {
    const start = chatInput.indexOf("data-jenny-queue-waiting")
    const condition = chatInput.slice(start - 500, start)
    expect(condition).toContain("!queue[0].failed &&")
  })
})

describe("a failed head says what to do about it", () => {
  it("links to where the agent signs in for a turn refused for credentials", () => {
    const notice = between(
      "const queueFailedHeadNotice = useMemo",
      "// Click-to-insert for a queued row"
    )
    const auth = notice.slice(
      notice.indexOf('if (queueHeadFailure === "auth") {'),
      notice.indexOf('if (queueHeadFailure === "turn_failed") {')
    )
    expect(auth).toContain('tSessionFailure("action.login")')
    // Behind the portal: its AI accounts, and the label says so (#158).
    expect(auth).toContain("signInViaPortal(selectedAgent, coworkInfo)")
    expect(auth).toContain('coworkT("signInViaPortal")')
    expect(auth).toContain("onClick: () => openAgentSignIn(selectedAgent)")
  })

  // #2745：刷新后读回的不再是「为免重复发送，不会自动续发」：排着的照旧排队、
  // 由服务端续发；不确定送没送到的那条显示它自己的原因（排队区的提示里）。
  it("no longer says a message read back after a reload is not resent (#2745)", () => {
    const notice = between(
      "const queueFailedHeadNotice = useMemo",
      "// Click-to-insert for a queued row"
    )
    expect(notice).not.toContain("restored")
    expect(notice).not.toContain("queueRestoredReason")
    const coworkText = readFileSync(
      join(__dirname, "..", "..", "lib", "cowork", "i18n.ts"),
      "utf8"
    )
    expect(coworkText).not.toContain("不会自动续发")
    expect(coworkText).not.toContain("queueRestoredReason")
    // 详情面板拿会话详情比对过，读回来不确定的才交给服务端
    expect(source).toContain("checksDelivered: true")
    expect(source).toContain("deliveryCheckReady")
  })

  it("sends the failure notice's Sign in where the agent signs in (#158)", () => {
    const handler = between('case "login":', 'case "new_session":')
    expect(handler).toContain("openAgentSignIn(selectedAgent)")
    expect(handler).not.toContain("handleOpenAgentsSettings")
  })

  it("keeps the queue of a saved conversation across a reload (#159)", () => {
    const hook = between(
      "const messageQueue = useMessageQueue(",
      "const {\n    queue: msgQueue,"
    )
    // 没有会话号的草稿按标签存（#650），见下面那组。
    expect(hook).toContain(
      "dbConversationId != null\n      ? messageQueueStorageKey(dbConversationId)"
    )
  })

  it("learns of the refusal from the error event of the turn in flight", () => {
    const listener = between(
      "// Cowork fork: note a turn refused for credentials",
      "// A turn the agent runs on its own"
    )
    expect(listener).toContain('envelope.type !== "error"')
    expect(listener).toContain("envelope.connection_id !== conn.connectionId")
    expect(listener).toContain('"turn_failed_auth_required"')
    // A new send must not inherit the previous turn's verdict.
    const send = between(
      "lastSentRef.current = {",
      "const onTurnInProgress = () => {"
    )
    expect(send).toContain("turnAuthFailedRef.current = false")
  })
})

describe("a worktree that cannot be created fails the message", () => {
  it("toasts the reason and flags the parked message failed", () => {
    const handler = between(
      "const failWorktreeStart = useCallback(",
      "const handleSend = useCallback("
    )
    // #833：分支名太长时换成翻译好的说明，别的错误照旧带上原因
    expect(handler).toContain("description: isBranchNameTooLongError(error)")
    expect(handler).toContain('tBranch("dialogs.branchNameTooLong"')
    expect(handler).toContain(": commandErrorReason(error)")
    expect(handler).toContain('mqFailHead("send_failed")')
    // …and the send's worktree branch hands its failure to it.
    const failure = between(
      "notifyWorktreeCreated(created, tBranch)",
      "// Connected AND the connection's cwd matches"
    )
    expect(failure).toContain("worktreeCreatePendingRef.current = false")
    expect(failure).toContain("failWorktreeStart(e)")
    expect(failure).not.toContain("toErrorMessage(e)")
  })
})

// #423：智能体不认这个会话了（`session_lost`），失败的那条消息自动重试一次。
// 判断在 `createSessionLostRetry`（单测在它旁边），这里守着它接在面板上。
describe("a lost session retries the message once", () => {
  it("notes the code during the turn and the message when the turn fails", () => {
    expect(source).toContain('envelope.code === "session_lost"')
    const edge = between(
      "const sessionLost = turnSessionLostRef.current",
      "// Cancel previous metadata sync"
    )
    expect(edge).toContain("mqRequeueFailed(")
    expect(edge).toContain(
      "autoResend = sessionLostRetry.noteFailed(sent.draft)"
    )
    // #1066：要自动重发的那一轮不升格进对话区（`settleEndedTurn`，单测在
    // runtime-session-lost-resend.test.ts）。
    expect(edge).toContain("settleEndedTurn(")
    expect(edge).toContain(
      "optimisticTurnId: sent.optimisticTurnId, autoResend"
    )
    expect(edge).not.toContain("    completeTurn(effectiveConversationId)")
    expect(source).toContain("optimisticTurnId: optimisticTurn.id,")
  })

  it("retries through the queue's own retry, once the old connection is gone", () => {
    const effect = between(
      "const route = sessionLostRetryRoute({",
      "reconnectInBackground,\n    sessionLostRetry,"
    )
    expect(effect).toContain(
      'if (route === "wait") return\n    if (!sessionLostRetry.takeReady(queueHead, connStatus)) return'
    )
    expect(effect).toContain("handleQueueRetry(queueHead.id)")
    // 切到别的会话以后：自己清掉失败标记、在后台重连。
    expect(effect).toContain(
      "mqRetry(queueHead.id)\n    reconnectInBackground()"
    )
  })
})

// #650：刷新后新会话的智能体还没连上就按了回车，会话当场建出来，
// 排队的消息按这个会话号存起来，刷新不丢。判断和单飞在
// `draft-early-create`（单测在它旁边），这里守着它接在面板上。
describe("a draft sent before the agent is ready is saved at once", () => {
  it("starts the create from the not-ready branch, after queueing", () => {
    const block = between(
      "if (!connectionReady) {",
      "const fromQueueFlush = opts?.fromQueueFlush ?? false"
    )
    const queuedAt = block.indexOf("keepInQueue()")
    const createAt = block.indexOf("createDraftConversationEarly(draft)")
    expect(queuedAt).toBeGreaterThan(-1)
    expect(createAt).toBeGreaterThan(queuedAt)
  })

  it("shares the send path's single-flight and binds the tab", () => {
    const early = between(
      "const createDraftConversationEarly = useCallback(",
      "const handleSend = useCallback("
    )
    expect(early).toContain("startDraftCreateEarly(")
    expect(early).toContain("createConversationPendingRef,")
    // 两条分支都经 createOrAdoptDraftConversation 建（第 2 次返工，见下面）。
    expect(early.split("createOrAdoptDraftConversation(").length).toBe(3)
    expect(early).toContain("bindConversationTab(")
    expect(early).toContain("setCreatedConversationId(newConversationId)")
    expect(early).toContain("refreshConversations()")
    // 不在这里发消息：连上以后由排队区自动发出。
    expect(early).not.toContain("lifecycleSend(")
  })

  it("re-runs the queue flush once the row is bound", () => {
    // 建会话期间连接先好了，自动发送会被单飞挡回队首（长度不变）；
    // 会话号到了要再跑一次，不然消息停在队列里。
    const start = source.indexOf("// Flush queued messages whenever the agent")
    const deps = source.slice(
      source.indexOf("}, [", source.indexOf("clearTimeout(timer)", start)),
      source.indexOf("])", source.indexOf("clearTimeout(timer)", start))
    )
    expect(deps).toMatch(/\bdbConversationId\b/)
  })

  // 返工：请求返回前刷新也不能丢。没有会话号时按标签存。
  it("keeps a draft's queue under its tab until the row exists", () => {
    const hook = between(
      "const messageQueue = useMessageQueue(",
      "const {\n    queue: msgQueue,"
    )
    expect(hook).toContain("messageQueueStorageKey(dbConversationId)")
    expect(hook).toContain("draftMessageQueueStorageKey(tabId)")
  })

  // 第 8 次返工：绑上会话以后、排队区挪过去之前刷新，回来按会话号读，
  // 标签那份也要读回来。
  it("reads the tab's draft copy back once bound", () => {
    const hook = between(
      "const messageQueue = useMessageQueue(",
      "const {\n    queue: msgQueue,"
    )
    expect(hook).toContain("alsoReadKey: draftMessageQueueStorageKey(tabId)")
  })

  // 第 9 次返工：刷新回来的已绑标签 id 按会话号重新生成，按标签读不回；
  // 每处把草稿标签绑上会话之前，先把排队区挪到会话号下。
  it("moves the queue to the conversation key before every bind", () => {
    const binds = source.split("bindConversationTab(").slice(1)
    expect(binds.length).toBe(6)
    let from = 0
    for (let i = 0; i < binds.length; i += 1) {
      const at = source.indexOf("bindConversationTab(\n", from)
      const lead = source.slice(Math.max(0, at - 400), at)
      expect(lead).toMatch(
        /moveQueueStorageTo\(\s*messageQueueStorageKey\([^)]*\)\s*\)/
      )
      from = at + 1
    }
  })

  // 第 10 次返工：连上以后自动发送出队的那条，存储里留到后端收下，或者
  // 按新 id 放回排队区以后才拿掉；发送途中刷新读得回来。
  // 第 12 次返工：连上了、排队区空着，新会话回车直接发，建会话之前就存下来。
  it("stores a direct first send before the create starts", () => {
    const send = between(
      "const handleSend = useCallback(",
      "handleSendRef.current = handleSend"
    )
    const unbound = send.slice(
      send.indexOf("createConversationPendingRef.current = true")
    )
    // #970：第三个参数是这次发送的 clientMessageId
    const held = unbound.indexOf("queueItemId ??= mqHold(")
    expect(held).toBeGreaterThan(-1)
    expect(held).toBeLessThan(unbound.indexOf("void (async () => {"))
    expect(send).toMatch(/let queueItemId = opts\?\.queueItemId/)
  })

  it("keeps the flushed message stored until the send settles", () => {
    expect(source).toContain("{ fromQueueFlush: true, queueItemId: next.id }")
    const send = between(
      "const handleSend = useCallback(",
      "handleSendRef.current = handleSend"
    )
    expect(send).toMatch(/if \(queueItemId\) mqSettle\(queueItemId\)/)
    // 两条真正发出去的路都在后端收下后才拿掉
    expect(send.split("onSendAccepted: settleQueued").length - 1).toBe(2)
    // 放回排队区（keepInQueue、撞上忙、发送失败、建会话失败）以后才拿掉
    const keep = send.slice(
      send.indexOf("const keepInQueue = () => {"),
      send.indexOf("if (!hasPersistedConversation && !canAutoConnect)")
    )
    expect(keep).toMatch(/mqRequeueFront\([^)]*\)\s*settleQueued\(\)/)
    expect(send).toMatch(
      /const onTurnInProgress = \(\) => \{[\s\S]*?settleQueued\(\)\s*\}/
    )
    expect(
      send.match(/mqRequeueFailed\([^)]*\)\s*settleQueued\(\)/g)
    ).toHaveLength(2)
    const lifecycle = readFileSync(
      join(__dirname, "..", "..", "hooks", "use-connection-lifecycle.ts"),
      "utf8"
    )
    expect(lifecycle).toMatch(
      /await sendPrompt\(draft\.blocks, opts\)\s*opts\?\.onSendAccepted\?\.\(\)/
    )
  })

  // #3455：已保存的会话由服务端排队区发，重发成功不经过 handleSend。排队区
  // 空了、服务器回传收到了，都要收掉「连接恢复后会自动发出」的告警。
  it("takes the will-resend alert back when the queue has nothing left to send", () => {
    expect(source).toMatch(
      /const queueWaitingToSend = queueAwaitsResend\(msgQueue\)\s*useEffect\(\(\) => \{\s*if \(!queueWaitingToSend\) resolveWillResendAlert\(tabId\)/
    )
    const echoes = source.match(
      /mqRemoveIfUnchanged\(uncertainCopy\.queueItemId, uncertainCopy\.draft\)\s*(?:\/\/[^\n]*\s*)?resolveWillResendAlert\(tabId\)/g
    )
    expect(echoes).toHaveLength(2)
  })

  it("re-runs the queue flush after a failed early create", () => {
    const early = between(
      "const createDraftConversationEarly = useCallback(",
      "const handleSend = useCallback("
    )
    expect(early).toContain("setEarlyCreateFailures((n) => n + 1)")
    const start = source.indexOf("// Flush queued messages whenever the agent")
    const deps = source.slice(
      source.indexOf("}, [", source.indexOf("clearTimeout(timer)", start)),
      source.indexOf("])", source.indexOf("clearTimeout(timer)", start))
    )
    expect(deps).toMatch(/\bearlyCreateFailures\b/)
  })

  it("marks the session for cleanup when the view is gone", () => {
    const early = between(
      "const createDraftConversationEarly = useCallback(",
      "const handleSend = useCallback("
    )
    const parts = early.split("if (!mountedRef.current) {")
    // chat 和普通两条分支都要标。
    expect(parts.length).toBe(3)
    for (const part of parts.slice(1)) {
      expect(part.slice(0, 300)).toContain(
        "setPendingCleanup(effectiveConversationId, true)"
      )
    }
  })

  it("creates once a chat draft's scratch dir is ready", () => {
    const effect = between(
      "queuedDraftNeedsEarlyCreate({",
      "createDraftConversationEarly(msgQueue[0].draft)"
    )
    expect(effect).toContain("connectionReady")
    expect(source).toMatch(
      /\}, \[[^\]]*chatDraftDir[^\]]*createDraftConversationEarly/
    )
  })
})

// #650 第 2 次返工：按回车后马上刷新，建会话请求可能已经在后端成功、浏览器
// 没收到会话号。刷新回来点重试要找回那一行，不再建一个。找回的逻辑在
// `createOrAdoptDraftConversation`（单测在 draft-early-create 旁边），
// 这里守着面板上建会话的四个地方都经它走、绑好以后清掉票据。
describe("a retried draft reuses the row an interrupted create made", () => {
  const early = () =>
    between(
      "const createDraftConversationEarly = useCallback(",
      "const handleSend = useCallback("
    )
  const sendCreate = () =>
    between(
      "if (createConversationPendingRef.current) {\n        keepInQueue()",
      '} catch (e) {\n          console.error("[ConversationTabView] create conversation:"'
    )

  for (const [name, block] of [
    ["early create", early],
    ["send path", sendCreate],
  ] as const) {
    it(`${name}: chat and normal both create through the ticket`, () => {
      const b = block()
      expect(b.split("createOrAdoptDraftConversation(").length).toBe(3)
      expect(b).not.toMatch(/await createChatConversation\(/)
      expect(b).not.toMatch(/await createConversation\(/)
    })

    it(`${name}: clears the ticket once bound, mounted or not`, () => {
      const b = block()
      for (const part of b.split("if (!mountedRef.current) {").slice(1)) {
        expect(part.slice(0, 300)).toContain("clearDraftCreateTicket(tabId)")
      }
      const binds = b.split("bindConversationTab(").length - 1
      expect(binds).toBe(2)
      expect(b.split("clearDraftCreateTicket(tabId)").length - 1).toBe(3)
    })
  }
})

// #650 第 5 次返工（人定的）：按回车后建好的那条会话就是这条消息的归宿。
// 刷新回来，草稿标签要当场绑上刷新前那次建出来的会话（排队区随之换成按
// 会话号存），不等点重试；建好或找回的行不能一直算「进行中」。找回和标记的
// 逻辑在 `recoverDraftConversation` / `createOrAdoptDraftConversation`
// （单测在 draft-early-create 旁边），这里守着它们接在面板上。
describe("a reloaded draft lands on the conversation its Enter made", () => {
  const recovery = () =>
    between(
      "recoverDraftConversation(tabId, DRAFT_CREATE_DEPS",
      "// 只在挂载时跑一次（见上）。"
    )

  it("marks created rows not running through the status write", () => {
    const deps = between(
      "const DRAFT_CREATE_DEPS: DraftCreateDeps = {",
      "function buildVirtualConversationId"
    )
    expect(deps).toContain("markConversationNotRunning:")
    expect(deps).toContain('updateConversationStatus(id, "pending_review")')
  })

  it("looks the row up once on mount, for a draft only", () => {
    const effect = between(
      "// #650 第 5 次返工：刷新回来的草稿标签",
      "recoverDraftConversation(tabId, DRAFT_CREATE_DEPS"
    )
    expect(effect).toContain("dbConvIdRef.current != null")
    expect(effect).toContain("pendingWorktree")
    // 和建会话共用单飞：找的时候点重试不会另建一个。
    expect(effect).toContain("createConversationPendingRef.current = true")
  })

  it("binds the tab to the found row and leaves the welcome page", () => {
    const b = recovery()
    expect(b).toContain("setCreatedConversationId(res.conversationId)")
    expect(b).toContain("bindConversationTab(")
    expect(b).toContain("upsertFolder(res.folder)")
    expect(b).toContain("clearDraftCreateTicket(tabId)")
    expect(b).toContain("setHasSentMessage(true)")
    expect(b).toContain("createConversationPendingRef.current = false")
    expect(b).toContain("setDraftRecoveryDone(true)")
  })

  it("re-runs the queue flush once the lookup is done", () => {
    const start = source.indexOf("// Flush queued messages whenever the agent")
    const deps = source.slice(
      source.indexOf("}, [", source.indexOf("clearTimeout(timer)", start)),
      source.indexOf("])", source.indexOf("clearTimeout(timer)", start))
    )
    expect(deps).toMatch(/\bdraftRecoveryDone\b/)
  })
  // 第 7 次返工（P1）：找不到时当场建，但只在这个标签还有排队的消息时；
  // 刚挂载时排队区还没读回来，要看存储里那份。
  it("tells the lookup whether a message is waiting under the tab", () => {
    const b = recovery()
    expect(b).toContain("hasQueued:")
    expect(b).toContain("readStoredQueue(draftMessageQueueStorageKey(tabId))")
  })

  // 第 7 次返工（P1）：按回车那一刻就记下要建会话，请求发出去之前刷新也知道。
  it("notes the create the moment Enter is pressed", () => {
    const early = between(
      "const createDraftConversationEarly = useCallback(",
      "startDraftCreateEarly("
    )
    expect(early).toContain("noteDraftCreateIntent(")
  })

  // 第 7 次返工（P2）：标成「待复查」会改更新时间，不能因此显示「已完成，尚未查看」。
  it("keeps a row it marks not running from reading unread", () => {
    const deps = between(
      "const DRAFT_CREATE_DEPS: DraftCreateDeps = {",
      "function buildVirtualConversationId"
    )
    expect(deps).toContain("markConversationSeen(id)")
  })
})

// 第 11 次返工（收件箱 #716 的 P1）：聊天模式回车后 0.3～0.8 秒刷新再点重试，
// 会话卡在「进行中」、最后消息消失。判断在 `sessionIdForBoundDraft`、
// `lostTurnRequeueKind`（各自有单测），这里查它们接在面板上。
describe("a chat draft bound after a reload retries on a fresh session", () => {
  it("drops the new dir's session in every chat bind", () => {
    const calls = source.match(/sessionIdForBoundDraft\(\{/g) ?? []
    // 提前建会话、发送那条路、挂载时找回，三处 chat 绑定
    expect(calls.length).toBe(3)
    expect(source).not.toContain(
      "setExternalId(effectiveConversationId, sessionIdRef.current ?? null)\n            setDbConversationId(effectiveConversationId, newConversationId)\n            if (!mountedRef.current) {\n              setPendingCleanup(effectiveConversationId, true)\n              clearDraftCreateTicket(tabId)\n              refreshConversations()\n              return\n            }\n            upsertFolder(res.folder)"
    )
  })

  it("clears the session before the recovered chat row is bound", () => {
    const recover = between(
      "const res = await recoverDraftConversation(",
      "clearDraftCreateTicket(tabId)"
    )
    const keep = recover.indexOf("sessionIdForBoundDraft(")
    expect(keep).toBeGreaterThan(-1)
    expect(recover.indexOf("bindConversationTab(", keep)).toBeGreaterThan(keep)
  })

  it("puts the message back when the agent quits mid-turn", () => {
    expect(source).toContain(
      "failedTurnRequeueKind(liveContent, authFailed) ??\n      lostTurnRequeueKind(liveContent, connStatus)"
    )
  })
})

// #792：连上了、但连的还是上一个会话的目录时，排队的消息不能一直等就绪。
describe("a connection bound to another target does not hold the queue forever", () => {
  it("re-requests the connection from the send path", () => {
    const start = source.indexOf("if (!connectionReady) {")
    const block = source.slice(start, start + 600)
    expect(block).toContain("notReadyRecovery(connStatusRef.current)")
    expect(block).toContain('recovery === "retarget"')
    expect(block).toContain("retargetConnection()")
  })

  it("fails the head after the stale-target timeout", () => {
    const effect = inWatchdog("const staleConnectedTarget =", "// #1118")
    expect(effect).toContain(
      'connStatus === "connected" && (!connectionReady || selectorsLoading)'
    )
    // 计时本身（满 15 秒、加消息不清零）由 use-stale-target-fail.test.ts 跑
    expect(effect).toContain("useStaleTargetFail({")
    expect(effect).toContain("stale: staleConnectedTarget")
    expect(effect).toContain("queueLength,")
    expect(effect).toContain("headFailed,")
    expect(effect).toContain("isReady: () => connectionReadyRef.current")
    expect(effect).toContain("retargetConnection()")
    expect(effect).toContain('failHead("not_ready")')
    const call = watchdogCall()
    expect(call).toContain("connStatus,")
    expect(call).toContain("connectionReady,")
    expect(call).toContain("selectorsLoading,")
    expect(call).toContain("retargetConnection,")
    expect(call).toContain("forceReconnect,")
  })
})

// #868：连的目录和智能体都对，会话却一直没初始化完（selectorsLoading 一直为真），
// 排队自动发送被它挡住；兜底计时也要管这种，到点强制重连（同参数的
// retargetConnection 会被 connect 去重）。
describe("a session that never finishes initializing does not hold the queue forever", () => {
  it("counts a never-ready session as stale", () => {
    const effect = inWatchdog("const staleConnectedTarget =", "// #1118")
    expect(effect).toContain(
      'connStatus === "connected" && (!connectionReady || selectorsLoading)'
    )
    expect(effect).toContain(
      "isReady: () => connectionReadyRef.current && !selectorsLoadingRef.current"
    )
  })

  it("force-reconnects a right-target connection, retargets a wrong one", () => {
    const effect = inWatchdog("const staleConnectedTarget =", "// #1118")
    const onTimeout = effect.slice(effect.indexOf("onTimeout:"))
    expect(onTimeout).toContain("if (!connectionReadyRef.current)")
    expect(onTimeout).toContain("retargetConnection()")
    expect(onTimeout).toContain("void forceReconnect()")
    expect(onTimeout).toContain('failHead("not_ready")')
  })

  // 审查打回：发完就切到别的标签，后台标签到点也要重连，只看能不能连。
  it("force-reconnects a background tab too, as long as it can connect", () => {
    const effect = inWatchdog("const staleConnectedTarget =", "// #1118")
    const onTimeout = effect.slice(effect.indexOf("onTimeout:"))
    expect(onTimeout).toContain(
      "else if (canForceReconnectRef.current) void forceReconnect()"
    )
    const refs = inWatchdog(
      "const canForceReconnect =",
      "const staleConnectedTarget ="
    )
    expect(refs).toContain("canAutoConnect && agentUnavailable == null")
    expect(refs).not.toContain("isActive")
    expect(watchdogCall()).toContain("canAutoConnect,")
  })
})

// #1118：自动重发也没连上，连接停在「未连接」又没留下失败记录时，没有谁会再去连，
// 排队区不能一直写「启动较慢，已等待 N 秒」：满时限再连一次，并把队首标失败、带重试。
// 判断「没有连接在进行」的是 `queueWaitsOnIdleConnection`（queue-flush.test.ts）。
describe("a queue waiting on a connection nobody is starting", () => {
  it("fails the head after the timeout and tries the connection once more", () => {
    const effect = inWatchdog(
      "const queueIdleDisconnected =",
      "const queueWaitingForConnect ="
    )
    expect(effect).toContain("queueWaitsOnIdleConnection(composerConnStatus)")
    expect(effect).toContain("isActive &&")
    expect(effect).toContain("canAutoConnect &&")
    expect(effect).toContain("agentUnavailable == null")
    expect(effect).toContain("stale: queueIdleDisconnected")
    expect(effect).toContain("queueLength,")
    expect(effect).toContain("headFailed,")
    expect(effect).toContain(
      "isReady: () => !queueWaitsOnIdleConnection(composerConnStatus)"
    )
    const onTimeout = effect.slice(effect.indexOf("onTimeout:"))
    expect(onTimeout).toContain("handleFocus()")
    expect(onTimeout).toContain('failHead("not_ready")')
    const call = watchdogCall()
    expect(call).toContain("composerConnStatus,")
    expect(call).toContain("isActive,")
    expect(call).toContain("handleFocus,")
  })

  it("does not tell the user the message will send by itself while nothing connects", () => {
    const waiting = inWatchdog(
      "const queueWaitingForConnect =",
      "const queueSlowWaitSeconds ="
    )
    expect(waiting).toContain("!queueIdleDisconnected")
  })
})

// #1539：服务重启后智能体要先读回被打断的那一轮，超过 15 秒才就绪，排队的
// 「继续」被标成失败、没有原因，就绪以后也不自动发。到点标成 not_ready，
// 就绪后自动重试一次（计时和只重试一次由各自的 hook 测试跑），提示里写原因。
describe("a message that timed out waiting for the agent to be ready", () => {
  it("retries a not_ready head once the connection is ready", () => {
    const wiring = inWatchdog("useNotReadyAutoRetry({", "// #1006")
    expect(wiring).toContain("head,")
    expect(wiring).toContain("ready: connectionReady && !selectorsLoading")
    expect(wiring).toContain("retry,")
    expect(watchdogCall()).toContain("retry: mqRetry,")
  })

  it("says why the head failed", () => {
    const notice = between(
      "const queueFailedHeadNotice = useMemo",
      "// Click-to-insert for a queued row"
    )
    expect(notice).toContain('queueHeadFailure === "not_ready"')
    expect(notice).toContain('coworkT("queueNotReadyReason"')
  })
})

// #2457：断网没发出去、等智能体就绪的那条会自己再发，排队区不能同时写「发送失败」。
describe("a queued head that resends by itself", () => {
  const notice = () =>
    between(
      "const queueFailedHeadNotice = useMemo",
      "// Click-to-insert for a queued row"
    )

  it("marks the offline head as waiting for the connection", () => {
    expect(notice()).toMatch(
      /queueHeadFailure === "offline"\)\s*\{\s*return \{\s*reason: coworkT\("queueOfflineReason"\),\s*autoResend: "connection",?\s*\}/
    )
  })

  it("marks the not_ready head as waiting for the agent", () => {
    const n = notice()
    const branch = n.slice(n.indexOf('queueHeadFailure === "not_ready"'))
    expect(branch.slice(0, branch.indexOf("}\n    }"))).toContain(
      'autoResend: "agent"'
    )
  })
})

// #970：发出去的那条带着 clientMessageId 存下，退出重开后会话里有同一个 id
// 的用户消息时，读回的「发送失败」拿掉。
describe("a send that reached the backend before a quit", () => {
  it("stores the send's clientMessageId with the held and the dequeued item", () => {
    const send = between("const handleSend = useCallback(", "    [\n")
    expect(send).toMatch(
      /if \(queueItemId\)\s*mqStampInFlight\(queueItemId, optimisticTurn\.id, firstOfConversation\)/
    )
    expect(send).toMatch(
      /mqHold\(\s*draft,\s*selectedModeIdArg \?\? null,\s*optimisticTurn\.id,\s*firstOfConversation\s*\)/
    )
    // 发之前会话里有没有消息，在加乐观轮次之前看
    expect(send.indexOf("const firstOfConversation =")).toBeGreaterThan(-1)
    expect(send.indexOf("const firstOfConversation =")).toBeLessThan(
      send.indexOf("appendOptimisticTurn(")
    )
  })

  it("drops the restored copy once the conversation shows that id", () => {
    const effect = between(
      "const pendingUserMessageId =",
      "const connStatusRef = useRef(connStatus)"
    )
    expect(effect).toContain("conn.pendingUserMessage?.messageId")
    expect(effect).toContain(
      "deliveredClientMessageIds(pendingUserMessageId, detail?.turns)"
    )
    // 智能体还在回时不按文字认：把进行中的用户消息 id 一起交给它
    expect(effect).toMatch(
      /firstUserTurnText\(\s*detail\?\.turns,\s*detail\?\.turns_offset,\s*pendingUserMessageId\s*\)/
    )
    // #2745：第三个参数说详情读到了没有（比对过才把不确定的交给服务端）
    // #2823：第四个参数说会话确定是空的（确定没发出去的第一条放回去发）
    expect(effect).toMatch(
      /mqDropDelivered\(\s*deliveredUserTurnIds,\s*deliveredFirstUserText,\s*deliveryCheckReady,\s*deliveryConfirmedEmpty\s*\)/
    )
    expect(effect).toMatch(
      /conversationConfirmedEmpty\(\s*detail,\s*pendingUserMessageId\s*\)/
    )
  })
})

// #984：发送请求没等到回应，服务器其实收下了：不留「发送失败」的副本。
// 判断逻辑在 `uncertain-send.ts` 里单测，这里守住它接在面板上。
describe("a send that got no answer but reached the server", () => {
  it("is not rolled back when the server already echoed it", () => {
    const failed = between(
      "const onSendFailed: SendFailedCallback = (error, info) => {",
      "// Pin the tab if it was a temporary preview"
    )
    const delivered = failed.indexOf(
      "info?.uncertain && uncertainSends.echoed(optimisticTurn.id)"
    )
    expect(delivered).toBeGreaterThan(-1)
    expect(failed.indexOf('return "delivered"')).toBeGreaterThan(delivered)
    expect(failed.indexOf('return "delivered"')).toBeLessThan(
      failed.indexOf("removeOptimisticTurn(")
    )
    // 没回传过的：照旧放回排队区标失败，并记下它的排队 id。
    expect(failed.replace(/\s+/g, " ")).toContain(
      "const queueItemId = mqRequeueFailed( draft, selectedModeIdArg ?? null,"
    )
    // 第 1 次返工：记下的是放回去的那份草稿本身，迟到的回传靠它认出用户改没改过。
    expect(failed.replace(/\s+/g, " ")).toContain(
      "uncertainSends.noteUncertain(optimisticTurn.id, { queueItemId, draft, })"
    )
  })

  // #1962：连不上服务器的标成 offline、告诉发送那层会自动重发；已经是自动
  // 重发的那次又失败，照普通失败处理，不会一直重发。
  // #2899：反代回的 502、503（服务停着）也算连不上，见 isServerUnreachableError。
  it("marks a send that could not reach the server for one resend", () => {
    const failed = between(
      "const onSendFailed: SendFailedCallback = (error, info) => {",
      "// Pin the tab if it was a temporary preview"
    ).replace(/\s+/g, " ")
    expect(failed).toContain(
      "isServerUnreachableError(error) && !wasOfflineAutoRetried(sentQueueItemId)"
    )
    expect(failed).toContain('autoResend ? "offline" : undefined')
    expect(failed).toContain('return autoResend ? "auto_resend" : undefined')
  })

  it("takes the failed copy out when the server echoes it later", () => {
    const live = between(
      'if (envelope.type !== "user_message") return',
      "appendViewerUserTurn("
    )
    expect(live).toContain("uncertainSends.noteEcho(envelope.message_id)")
    // 第 1 次返工：只拿掉原样没动过的副本（用户改过、正在改的留着）。
    const takeBack =
      "mqRemoveIfUnchanged(uncertainCopy.queueItemId, uncertainCopy.draft)"
    expect(live).toContain(takeBack)
    expect(live).not.toContain("mqRemove(uncertainCopy")
    const snapshot = between(
      "const pending = conn.pendingUserMessage",
      "appendViewerUserTurn("
    )
    expect(snapshot).toContain("uncertainSends.noteEcho(pending.messageId)")
    expect(snapshot).toContain(takeBack)
    expect(snapshot).not.toContain("mqRemove(uncertainCopy")
  })
})

// #1651：新会话第一条消息没送达（队首发送失败），建行时标的「待复查」改成
// 「本轮未完成」，侧栏、团队档不再当成待查看。判断见 undelivered-first-message。
describe("undelivered first message ends the turn as not finished", () => {
  it("writes cancelled to the row and the local list when the head fails", () => {
    const effect = between("shouldMarkUndeliveredMessage({", "}, [\n")
    expect(effect).toContain("queueHeadFailed")
    expect(effect).toContain("rowStatus")
    expect(effect).toContain('updateConversationStatus(id, "cancelled")')
    expect(effect).toContain(
      'updateConversationLocal(id, { status: "cancelled" })'
    )
  })

  // #1821：队首失败种类要传进判断（restored、offline 不标），也要进依赖，
  // 不然种类变了 effect 不重跑；参数在类型上是可选的，漏传编译不报错
  it("passes the head failure kind and depends on it", () => {
    const effect = between("shouldMarkUndeliveredMessage({", "}, [\n")
    expect(effect).toContain("queueHeadFailure: queueHeadFailureKind,")
    const deps = between(
      "shouldMarkUndeliveredMessage({",
      "// 排队区等连接的那组保护"
    )
    const depList = deps.slice(deps.indexOf("}, [\n"))
    expect(depList).toContain("queueHeadFailureKind,")
  })

  // #2045：老会话标「本轮未完成」时记下原来的状态，排队区删掉那条后改回去
  it("remembers the old status and restores it when the message is deleted", () => {
    const effect = between("shouldMarkUndeliveredMessage({", "}, [\n")
    expect(effect).toContain("undeliveredMarkRef.current =")
    expect(effect).toContain("previousStatus: rowStatus")
    // 改之前算不算未读也记下，改回去时原来已读的不变成蓝点
    expect(effect).toContain("previousUnread: isConversationUnreadNow(row)")
    const del = between(
      "const handleQueueDelete = useCallback(",
      "// 排队区等连接的那组保护"
    )
    expect(del).toContain("restoreStatusAfterUndeliveredDelete(")
    expect(del).toContain("mqRemove(itemId)")
    expect(del).toContain("updateConversationStatus(id, restore.status)")
    expect(del).toContain("if (restore.unread) return")
    // 等接口回来时已经又换了状态的不记成看过
    expect(del).toContain(
      "if (now?.status === restore.status) markConversationSeen(id)"
    )
    // 不按 id、不按删的是否失败认，按删完排队区还剩不剩消息认
    expect(del).toContain(
      "otherItemsLeft: msgQueue.some((item) => item.id !== itemId)"
    )
    // 新的一轮开始以后旧标记作废，清标记的 effect 写在记标记的前面
    const clearAt = source.indexOf("shouldClearUndeliveredMark(rowStatus)")
    expect(clearAt).toBeGreaterThan(-1)
    expect(clearAt).toBeLessThan(
      source.indexOf("shouldMarkUndeliveredMessage({")
    )
    expect(source).not.toContain("onQueueDelete={mqRemove}")
    expect(source).toContain("onQueueDelete={handleQueueDelete}")
  })
})

// #2091：「本轮未完成」之前的状态要存下来，刷新后删光排队区还能改回去
describe("the undelivered mark survives a reload", () => {
  it("reads the stored mark when the conversation changes", () => {
    const load = between(
      "const undeliveredMarkRef =",
      "shouldClearUndeliveredMark(rowStatus))"
    )
    expect(load).toContain("readUndeliveredMark(dbConversationId)")
  })

  it("stores the mark when marking and clears it when done", () => {
    const mark = between(
      "shouldClearUndeliveredMark(rowStatus))",
      "const handleQueueDelete"
    )
    expect(mark).toContain(
      "writeUndeliveredMark(id, undeliveredMarkRef.current)"
    )
    expect(mark).toContain("writeUndeliveredMark(dbConversationId, null)")
    const del = between("const handleQueueDelete", "// 排队区等连接的那组保护")
    expect(del).toContain("writeUndeliveredMark(id, null)")
  })
})

// #2745：已保存会话的排队区放在服务端、由服务端发。面板的自动发送对已保存
// 的会话一条都不发（多个窗口加服务端会发好几遍），排队区读写服务端。
describe("the saved conversation's queue lives on the server (#2745)", () => {
  it("hands the queue hook the saved conversation id", () => {
    const call = between(
      "const messageQueue = useMessageQueue(",
      "const {\n    queue: msgQueue,"
    )
    expect(call).toContain("serverConversationId: dbConversationId,")
  })

  it("never dequeues a saved conversation's queue in the auto-flush", () => {
    const effect = between(
      "    if (!connectionReady) return\n",
      "autoSendQueueRef.current()"
    )
    expect(effect).toContain("if (dbConversationId != null) return")
  })

  it("tells the queue the tab's mode once it is known", () => {
    const effect = between("mqSetSendTimeMode(", "}, [connectionReady")
    expect(effect).toContain("connectionReady && !selectorsLoading")
    expect(effect).toContain("selectedModeIdRef.current")
  })
})

// #2764：等就绪超时、又一直没就绪的那条，watchdog 改标 agent_stuck（行为由
// use-queue-connect-watchdog.test.ts 跑）。这里守着面板和画布卡片给它的提示：
// 说清智能体起不来、不再写「自动再发」，给「再连一次」（面板还给「在新会话里
// 发出这条」）。
describe("a message whose agent will not start (#2764)", () => {
  const canvas = readFileSync(
    join(__dirname, "..", "canvas", "canvas-conversation-surface.tsx"),
    "utf8"
  )

  it("says the agent will not start, with reconnect and send-in-new", () => {
    const branch = between(
      'if (queueHeadFailure === "agent_stuck") {',
      "return null"
    )
    expect(branch).toContain('coworkT("queueAgentStuckReason"')
    expect(branch).toContain("onClick: handleStuckReconnect")
    expect(branch).toContain("onClick: handleStuckSendInNew")
    expect(branch).not.toContain("autoResend")
  })

  it("reconnects and then releases the message on reconnect", () => {
    const handler = between("const handleStuckReconnect = useCallback(", "}, [")
    expect(handler).toContain("void forceReconnect()")
    expect(handler).toContain("mqRetry(queueStuckHeadId)")
  })

  it("hands the text to a new conversation of the same agent", () => {
    const handler = between("const handleStuckSendInNew = useMemo(", "}, [")
    expect(handler).toContain("openNewConversationTab(")
    expect(handler).toContain("forceAgent: selectedAgent")
    expect(handler).toContain("parkAskSelectionPrompt(target.tabId")
  })

  it("gives the canvas card the same reason and a reconnect", () => {
    const branch = sliceBetween(
      canvas,
      'if (queueHeadFailure === "agent_stuck") {',
      "return null"
    )
    expect(branch).toContain('coworkT("queueAgentStuckReason"')
    expect(branch).toContain("onClick: handleStuckReconnect")
    expect(branch).not.toContain("autoResend")
  })
})

// #2823 第 2 次返工：重开后认回的是已经收到消息的会话时，标签要读它的内容、
// 接回它原来的智能体会话，排队区才认得出那条已送到。判断在
// `recoverDraftConversation`（有单测），这里查它接在面板上。
describe("a reopened draft that finds its started conversation", () => {
  const recovery = () =>
    between(
      "recoverDraftConversation(tabId, DRAFT_CREATE_DEPS",
      "// 只在挂载时跑一次（见上）。"
    )

  it("loads that conversation and takes its session id", () => {
    const b = recovery()
    const started = b.indexOf("if (started) {")
    expect(started).toBeGreaterThan(-1)
    const block = b.slice(started, b.indexOf("}", started))
    expect(block).toContain(
      "setExternalId(effectiveConversationId, started.externalId)"
    )
    // 会话号要在读内容之前绑好，读的才是那条会话
    expect(
      b.indexOf("setDbConversationId(effectiveConversationId")
    ).toBeLessThan(started)
    // chat 那条不再拿草稿新目录里的会话号盖掉它
    expect(b).toContain(
      "if (!started) setExternalId(effectiveConversationId, keptSessionId)"
    )
  })

  // #2823 第 1 次返工（PR 返工）：认回的是没收过消息的会话、或者当场补建的，
  // 也要读它的内容：标签挂载时用的是虚拟 id，不会自己去读，详情一直是空的，
  // 排队区就判断不了「会话确定是空的」，退出前那条第一句不会自动发出。
  it("loads the recovered conversation whether or not it had started", () => {
    const b = recovery()
    const bound = b.indexOf("setDbConversationId(effectiveConversationId")
    const started = b.indexOf("if (started) {")
    const startedEnd = b.indexOf("}", started)
    const refetch = b.indexOf("refetchDetail(effectiveConversationId)")
    expect(refetch).toBeGreaterThan(bound)
    // 不只写在 started 那一支里
    expect(refetch < started || refetch > startedEnd).toBe(true)
    expect(refetch).toBeLessThan(b.indexOf("bindConversationTab("))
  })

  it("reconnects onto it when the connection's folder did not change", () => {
    const b = recovery()
    expect(b.replace(/\s+/g, " ")).toContain(
      "reattachRecoveredRef.current = res.folder == null || res.folder.path === workingDirForConnectionRef.current"
    )
    const effect = between(
      "if (!reattachRecoveredRef.current || dbConversationId == null) return",
      "}, [dbConversationId, forceReconnect])"
    )
    expect(effect).toContain("reattachRecoveredRef.current = false")
    expect(effect).toContain("void forceReconnect()")
  })
})

// #2897：没配 AI 账户失败的队首，门户模式下排队区写明原因（刷新前后一样），
// 不靠交给服务端时存的那句「没有发出去」
describe("an auth-failed head says why in portal mode", () => {
  it("gives the portal's no-AI-account reason with the portal link", () => {
    const branch = between(
      'if (queueHeadFailure === "auth") {',
      'if (queueHeadFailure === "turn_failed")'
    )
    expect(branch).toContain('coworkT("turnFailedAuthRequiredPortal"')
    expect(branch).toContain("signInViaPortal(selectedAgent, coworkInfo)")
    expect(branch).toContain("agent: getAgentLabel(selectedAgent)")
  })
})
