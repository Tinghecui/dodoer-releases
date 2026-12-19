import { describe, expect, it } from "vitest"

import { parseCodegMcpToolCall } from "./codeg-mcp-tool"

const progress = (output: string | null, extra = {}) =>
  parseCodegMcpToolCall({
    tool: "task_progress",
    input: JSON.stringify({ message: "tests passing" }),
    output,
    state: "output-available",
    ...extra,
  })

/** The MCP CallToolResult `render_task_ack` (companion.rs) builds. */
const callToolResult = (text: string, structured: Record<string, unknown>) => ({
  content: [{ type: "text", text }],
  isError: false,
  structuredContent: structured,
})

const RECORDED = { recorded: true, note: null }

describe("parseCodegMcpToolCall: work-task report acks", () => {
  it("reads the bare structured ack Claude Code and Codex persist", () => {
    // What a work task's own transcript holds for every report: the model is
    // shown only `structuredContent`, so the "Recorded." text never survives.
    const model = progress('{"recorded":true}')
    expect(model.ack).toEqual(RECORDED)
    expect(model.resultText).toBeNull()
    expect(model.detail).toBe("tests passing")
  })

  it("keeps a refusal's reason", () => {
    expect(
      progress('{"recorded":false,"note":"the task moved on to a new run"}').ack
    ).toEqual({ recorded: false, note: "the task moved on to a new run" })
    expect(progress('{"recorded":false}').ack).toEqual({
      recorded: false,
      note: null,
    })
  })

  it("prefers the structured half of a full CallToolResult", () => {
    const refused = callToolResult(
      "this session is not executing a work task",
      {
        recorded: false,
        note: "this session is not executing a work task",
      }
    )
    expect(progress(JSON.stringify(refused)).ack).toEqual({
      recorded: false,
      note: "this session is not executing a work task",
    })
  })

  it("peels codex-acp's {result, error} envelope and Codex's Wall time wrap", () => {
    const result = callToolResult("Recorded.", { recorded: true })
    expect(progress(JSON.stringify({ result, error: null })).ack).toEqual(
      RECORDED
    )
    expect(
      progress("Wall time: 0.0031 seconds\nOutput:\n" + JSON.stringify(result))
        .ack
    ).toEqual(RECORDED)
    expect(
      progress('Wall time: 0.0031 seconds\nOutput:\n{"recorded":true}').ack
    ).toEqual(RECORDED)
  })

  it("reads JSON-of-JSON and a bare content-block array", () => {
    expect(progress(JSON.stringify('{"recorded":true}')).ack).toEqual(RECORDED)
    expect(
      progress(JSON.stringify([{ type: "text", text: '{"recorded":true}' }]))
        .ack
    ).toEqual(RECORDED)
  })

  it("recognizes the companion's own text when only content survived", () => {
    // OpenCode keeps `content` and drops `structuredContent`.
    expect(progress("Recorded.").ack).toEqual(RECORDED)
    expect(progress("Not recorded.").ack).toEqual({
      recorded: false,
      note: null,
    })
    expect(
      progress(
        JSON.stringify({ content: [{ type: "text", text: "Recorded." }] })
      ).ack
    ).toEqual(RECORDED)
  })

  it("leaves text it cannot positively identify to resultText", () => {
    // OpenCode's half of a refusal is the bare reason — indistinguishable from
    // any other text, so it is shown as-is rather than guessed at.
    const model = progress("the task moved on to a new run")
    expect(model.ack).toBeNull()
    expect(model.resultText).toBe("the task moved on to a new run")
  })

  it("has no ack in flight, on a failed call, or for a host failure envelope", () => {
    expect(progress(null, { state: "input-available" }).ack).toBeNull()

    const failed = progress('{"recorded":true}', {
      errorText: "socket closed",
      state: "output-error",
    })
    expect(failed.ack).toBeNull()
    expect(failed.status).toBe("err")
    expect(failed.resultText).toBe("socket closed")

    const hostFailure = progress(
      JSON.stringify({ result: null, error: "tool call timed out" })
    )
    expect(hostFailure.ack).toBeNull()
    expect(hostFailure.resultText).toBe("tool call timed out")
  })

  it("reads task_complete's ack the same way", () => {
    const model = parseCodegMcpToolCall({
      tool: "task_complete",
      input: JSON.stringify({ verdict: "success", summary: "shipped" }),
      output: '{"recorded":true}',
      state: "output-available",
    })
    expect(model.ack).toEqual(RECORDED)
    expect(model.verdict).toBe("success")
    expect(model.detail).toBe("shipped")
    expect(model.resultText).toBeNull()
  })

  it("never reads an ack off the other workbench tools", () => {
    // Only the two reporting tools return one; anything else that happens to
    // carry a `recorded` key is that tool's own payload.
    const model = parseCodegMcpToolCall({
      tool: "get_session_info",
      input: JSON.stringify({ session_id: 7 }),
      output: '{"recorded":true}',
      state: "output-available",
    })
    expect(model.ack).toBeNull()
    expect(model.resultText).toBe('{"recorded":true}')
  })
})

describe("parseCodegMcpToolCall: create_work_task attachments", () => {
  it("reads the paths the way the companion does", () => {
    const model = parseCodegMcpToolCall({
      tool: "create_work_task",
      input: JSON.stringify({
        title: "t",
        prompt: "p",
        attachments: [" /tmp/a.png ", "", 3, "/tmp/a.png", "logs/run.log"],
      }),
      state: "output-available",
    })
    expect(model.attachments).toEqual(["/tmp/a.png", "logs/run.log"])
  })

  it("takes a lone path as a one-item list", () => {
    const model = parseCodegMcpToolCall({
      tool: "create_work_task",
      input: JSON.stringify({ title: "t", prompt: "p", attachments: "/a.png" }),
      state: "output-available",
    })
    expect(model.attachments).toEqual(["/a.png"])
  })

  it("is empty without attachments and for every other tool", () => {
    expect(
      parseCodegMcpToolCall({
        tool: "create_work_task",
        input: JSON.stringify({ title: "t", prompt: "p" }),
        state: "output-available",
      }).attachments
    ).toEqual([])
    expect(
      parseCodegMcpToolCall({
        tool: "create_automation",
        input: JSON.stringify({ name: "n", prompt: "p", attachments: ["/a"] }),
        state: "output-available",
      }).attachments
    ).toEqual([])
  })
})

describe("parseCodegMcpToolCall: 代答和查看待回答的结果（#3164）", () => {
  const answered = {
    status: "answered",
    session_id: 7,
    prompt_session_id: 7,
    prompt_id: "permission:c1:r1",
    kind: "permission",
    answer: "Allow (3f2b1c9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f)",
    link: "codeg://session/7",
  }
  const outcome = {
    ok: true,
    text: "Answered permission permission:c1:r1 in session 7 on the user's behalf (Allow (3f2b1c9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f)): codeg://session/7. Tell the user what you answered, with this link.",
    result: answered,
  }
  const full = {
    content: [
      { type: "text", text: `${outcome.text}\n${JSON.stringify(answered)}` },
    ],
    isError: false,
    structuredContent: outcome,
  }
  const answer = (output: string, extra = {}) =>
    parseCodegMcpToolCall({
      tool: "answer_session_prompt",
      input: JSON.stringify({
        session_id: 7,
        prompt_id: "permission:c1:r1",
        answer: "allow",
        user_authorization: "替我批准这一次",
      }),
      output,
      state: "output-available",
      ...extra,
    })

  it("reads the answered prompt off every host shape and drops the English text", () => {
    const outputs = [
      JSON.stringify(full),
      JSON.stringify(outcome),
      full.content[0].text,
      `Wall time: 0.1 seconds\nOutput:\n${JSON.stringify(full)}`,
    ]
    for (const output of outputs) {
      const model = answer(output)
      expect(model.answered, output).toEqual({
        kind: "permission",
        answer: "Allow",
        sessionId: "7",
        promptSessionId: "7",
      })
      expect(model.resultText, output).toBeNull()
    }
  })

  it("keeps the error text on a refusal", () => {
    const model = answer("", {
      errorText: "Prompt p1 is no longer what session 7 is waiting on",
      state: "output-error",
    })
    expect(model.answered).toBeNull()
    expect(model.resultText).toContain("no longer")
  })

  it("reads get_pending_prompt's report and drops the English text", () => {
    const report = {
      session_id: 12,
      status: "waiting",
      prompt_session_id: 13,
      via_child: true,
      answer_allowed: true,
      prompt_id: "permission:c1:r2",
      since: "2026-12-19T00:00:00Z",
      kind: "permission",
      plan_approval: false,
      options: [],
    }
    const text = `Session 12 waits on the user: its sub-session 13 shows a permission card (permission:c1:r2). Pass the full text on.\n${JSON.stringify(report)}`
    const model = parseCodegMcpToolCall({
      tool: "get_pending_prompt",
      input: JSON.stringify({ session_id: 12 }),
      output: JSON.stringify({
        content: [{ type: "text", text }],
        isError: false,
        structuredContent: { ok: true, text, result: report },
      }),
      state: "output-available",
    })
    expect(model.pending).toEqual({
      waiting: true,
      kind: "permission",
      sessionId: "12",
      promptSessionId: "13",
      answerAllowed: true,
    })
    expect(model.resultText).toBeNull()
  })
})
