import { describe, expect, it } from "vitest"

import {
  acpErrorNotificationKey,
  acpErrorNotifiesDesktop,
  agentErrorIsLog,
  agentHitProcessLimit,
  agentProcessExited,
  processLimitLine,
  isFailedTurnVerdict,
  isTurnFailureCode,
  rejectedPromptHeadline,
  rejectedPromptText,
  routeAcpError,
} from "./acp-error-presentation"

describe("routeAcpError", () => {
  it("keeps session-state failures as the session's own error", () => {
    for (const code of [
      "initialize_timeout",
      "process_exited",
      "turn_failed_refusal",
      "turn_failed_empty",
      "turn_failed_auth_required",
    ]) {
      expect(routeAcpError(code)).toMatchObject({
        kind: "session",
        level: "error",
      })
    }
  })

  it("defaults unknown and absent codes to the conservative session error", () => {
    const fallback = { kind: "session", level: "error", rawAsDetail: false }
    expect(routeAcpError("some_future_code")).toEqual(fallback)
    expect(routeAcpError(null)).toEqual(fallback)
    expect(routeAcpError(undefined)).toEqual(fallback)
    expect(routeAcpError("")).toEqual(fallback)
  })

  it("treats the answer to a click as that and nothing more", () => {
    expect(routeAcpError("set_mode_failed")).toMatchObject({
      kind: "action",
      level: "error",
    })
    expect(routeAcpError("set_config_option_failed")).toMatchObject({
      kind: "action",
      level: "error",
    })
    expect(routeAcpError("goal_control_failed")).toMatchObject({
      kind: "action",
      level: "error",
    })
    expect(routeAcpError("grok_model_switch_incompatible_agent")).toMatchObject(
      { kind: "action", level: "warning" }
    )
    expect(routeAcpError("image_dropped")).toMatchObject({
      kind: "action",
      level: "warning",
    })
  })

  it("leaves a failure the transcript's card shows to that card", () => {
    const route = routeAcpError("compaction_failed")
    expect(route.kind).toBe("transcript")
    expect(acpErrorNotifiesDesktop(route)).toBe(false)
  })

  it("sends an outdated agent runtime to its settings, with the instructions", () => {
    // The localized line says only that the runtime is too old; the backend's
    // message says which version is needed and how to install it.
    expect(routeAcpError("agent_runtime_outdated")).toEqual({
      kind: "session",
      level: "error",
      rawAsDetail: true,
      opensAgentSettings: true,
    })
    expect(routeAcpError("process_exited").opensAgentSettings).toBeFalsy()
  })

  it("sends a broken agent install to its settings, raw error folded", () => {
    // #1111: the localized line says the agent is not fully installed; the
    // agent's own error (a Node stack) is folded behind the alert's disclosure,
    // not the toast's second line.
    expect(routeAcpError("agent_install_broken")).toEqual({
      kind: "session",
      level: "error",
      rawAsDetail: false,
      rawAsEvidence: true,
      opensAgentSettings: true,
      // #2985：门户模式下换成「复制给管理员」。
      adminReinstalls: true,
    })
  })

  it("keeps a session restored as new as an amber session state", () => {
    expect(routeAcpError("session_load_fallback")).toMatchObject({
      kind: "session",
      level: "warning",
      rawAsDetail: true,
    })
  })

  it("keeps the raw reason where the localized line drops it", () => {
    // The localized line for these names only the agent; the backend's own
    // reason must not be lost.
    for (const code of [
      "set_mode_failed",
      "set_config_option_failed",
      "goal_control_failed",
      "image_dropped",
      "session_load_fallback",
    ]) {
      expect(routeAcpError(code).rawAsDetail).toBe(true)
    }
    // …while this one's localized sentence is complete on its own.
    expect(
      routeAcpError("grok_model_switch_incompatible_agent").rawAsDetail
    ).toBe(false)
  })
})

describe("acpErrorNotifiesDesktop", () => {
  it("notifies only for a session that broke", () => {
    expect(acpErrorNotifiesDesktop(routeAcpError("process_exited"))).toBe(true)
    expect(acpErrorNotifiesDesktop(routeAcpError(null))).toBe(true)
    expect(
      acpErrorNotifiesDesktop(routeAcpError("session_load_fallback"))
    ).toBe(false)
    expect(acpErrorNotifiesDesktop(routeAcpError("set_mode_failed"))).toBe(
      false
    )
  })
})

describe("isTurnFailureCode", () => {
  it("recognizes codeg's verdicts on a failed turn", () => {
    for (const code of [
      "turn_failed_refusal",
      "turn_failed_empty",
      "turn_failed_empty_protocol",
      "turn_failed_auth_required",
    ]) {
      expect(isTurnFailureCode(code)).toBe(true)
    }
  })

  it("leaves every other failure alone", () => {
    for (const code of [
      "process_exited",
      "initialize_timeout",
      "session_load_fallback",
      "",
      null,
      undefined,
    ]) {
      expect(isTurnFailureCode(code)).toBe(false)
    }
  })
})

describe("isFailedTurnVerdict", () => {
  it("is the verdicts where nothing came back or the agent would not run", () => {
    for (const code of [
      "turn_failed_auth_required",
      "turn_failed_empty",
      "turn_failed_empty_protocol",
      "turn_failed_empty_metadata",
      "turn_failed_unknown",
    ]) {
      expect(isFailedTurnVerdict(code)).toBe(true)
    }
  })

  it("is not a turn that ended early with output, nor any other code", () => {
    for (const code of [
      "turn_failed_refusal",
      "turn_failed_max_tokens",
      "turn_failed_max_turn_requests",
      "set_mode_failed",
      null,
      undefined,
    ]) {
      expect(isFailedTurnVerdict(code)).toBe(false)
    }
  })
})

describe("rejectedPromptText", () => {
  it("drops the prefix the backend's protocol error adds", () => {
    expect(rejectedPromptText("ACP protocol error: API key expired.")).toBe(
      "API key expired."
    )
  })

  it("leaves any other message as it is", () => {
    expect(rejectedPromptText("API key expired.")).toBe("API key expired.")
  })
})

// #423：智能体不认这个会话了。这一轮没开始，算失败的一轮（对话里留一行说明），
// 但会自动重连重发一次，所以只是提醒，不弹系统通知。
describe("session_lost", () => {
  it("closes the turn with a failure line and only warns", () => {
    expect(isFailedTurnVerdict("session_lost")).toBe(true)
    const route = routeAcpError("session_lost")
    expect(route).toMatchObject({ kind: "session", level: "warning" })
    expect(acpErrorNotifiesDesktop(route)).toBe(false)
  })
})

// #1393：没有 code 的智能体报错，哪些不能原样进弹窗。
describe("agent errors without a code", () => {
  it("recognizes the agent's process being killed or exiting", () => {
    expect(
      agentProcessExited(
        'ACP protocol error: Internal error: "Process exited with signal: 9 (SIGKILL): …'
      )
    ).toBe(true)
    expect(agentProcessExited("Process exited with code 1")).toBe(true)
    expect(agentProcessExited("API key expired.")).toBe(false)
  })

  it("treats a multi-line or very long message as a log, not a one-liner", () => {
    expect(agentErrorIsLog("ACP protocol error: boom\nat a")).toBe(true)
    expect(agentErrorIsLog("x".repeat(201))).toBe(true)
    expect(
      agentErrorIsLog(
        'ACP protocol error: The command "/mcp" is not supported in this mode.'
      )
    ).toBe(false)
  })

  it("keeps only the first line for the transcript", () => {
    expect(rejectedPromptHeadline("ACP protocol error: boom\nat a")).toBe(
      "boom"
    )
  })
})

// #3536：员工的进程数用满时起智能体失败的几种原文。
describe("agentHitProcessLimit", () => {
  it("recognizes EAGAIN, os error 11 and a SIGABRT exit", () => {
    expect(
      agentHitProcessLimit(
        'ACP protocol error: Internal error: "Failed to spawn Claude Code process: spawn /opt/agents/claude EAGAIN"'
      )
    ).toBe(true)
    expect(
      agentHitProcessLimit(
        "agent process failed to spawn: Resource temporarily unavailable (os error 11)"
      )
    ).toBe(true)
    expect(
      agentHitProcessLimit(
        'ACP protocol error: Internal error: "Process exited with signal: 6 (SIGABRT) (core dumped)"'
      )
    ).toBe(true)
  })

  it("leaves ordinary errors alone", () => {
    expect(agentHitProcessLimit("API key expired.")).toBe(false)
    expect(
      agentHitProcessLimit("Process exited with signal: 9 (SIGKILL): …")
    ).toBe(false)
    expect(agentHitProcessLimit("")).toBe(false)
    expect(agentHitProcessLimit(null)).toBe(false)
  })
})

// #3536（返工）：对话失败行的悬停提示里放哪一行原文：报错本身认得出就用它的第一行，
// 认不出（「Agent process exited」）就到后端带的 stderr 尾巴里找那一行。
describe("processLimitLine", () => {
  it("takes the matching line from the message or from the details", () => {
    expect(
      processLimitLine(
        "Process exited with signal: 6 (SIGABRT) (core dumped)\nmore",
        null
      )
    ).toBe("Process exited with signal: 6 (SIGABRT) (core dumped)")
    expect(
      processLimitLine(
        "Agent process exited",
        "node:internal\nError: spawn /opt/agents/claude EAGAIN\n  at x"
      )
    ).toBe("Error: spawn /opt/agents/claude EAGAIN")
    expect(agentHitProcessLimit("killed by signal 6")).toBe(true)
  })
})

describe("acpErrorNotificationKey (#1556)", () => {
  it("keys a connection that never came up per surface, not per connection", () => {
    const first = acpErrorNotificationKey({
      code: "agent_auth_required",
      message: "Authentication required",
      contextKey: "tab-1",
      connectionId: "conn-a",
      agentType: "codex",
    })
    const retried = acpErrorNotificationKey({
      code: "agent_auth_required",
      message: "Authentication required",
      contextKey: "tab-1",
      connectionId: "conn-b",
      agentType: "codex",
    })
    const beforeConnectionId = acpErrorNotificationKey({
      code: "agent_auth_required",
      message: "Authentication required",
      contextKey: "tab-1",
      connectionId: null,
      agentType: "codex",
    })
    expect(retried).toBe(first)
    expect(beforeConnectionId).toBe(first)
    expect(
      acpErrorNotificationKey({
        code: "agent_auth_required",
        message: "Authentication required",
        contextKey: "tab-2",
        connectionId: "conn-c",
        agentType: "codex",
      })
    ).not.toBe(first)
  })

  it("keys it per conversation when one is known, across surfaces", () => {
    const tab = acpErrorNotificationKey({
      code: "agent_auth_required",
      message: "Authentication required",
      contextKey: "tab-1",
      connectionId: "conn-a",
      conversationId: 42,
      agentType: "codex",
    })
    const canvas = acpErrorNotificationKey({
      code: "agent_auth_required",
      message: "Authentication required",
      contextKey: "canvas-card",
      connectionId: "conn-b",
      conversationId: 42,
      agentType: "codex",
    })
    expect(canvas).toBe(tab)
    expect(
      acpErrorNotificationKey({
        code: "agent_auth_required",
        message: "Authentication required",
        contextKey: "tab-1",
        connectionId: "conn-c",
        conversationId: 43,
        agentType: "codex",
      })
    ).not.toBe(tab)
  })

  it("keeps other errors per connection and code", () => {
    expect(
      acpErrorNotificationKey({
        code: "process_exited",
        message: "agent process exited",
        contextKey: "tab-1",
        connectionId: "conn-a",
      })
    ).toBe("acp-error:conn-a:process_exited")
    expect(
      acpErrorNotificationKey({
        code: null,
        message: "boom",
        contextKey: "tab-1",
        connectionId: null,
      })
    ).toBe("acp-error:tab-1:boom")
  })
})
