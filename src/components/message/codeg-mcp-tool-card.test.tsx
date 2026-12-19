import { type ReactElement } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"

import { CodegMcpToolCard } from "./codeg-mcp-tool-card"
import enMessages from "@/i18n/messages/en.json"
import zhCNMessages from "@/i18n/messages/zh-CN.json"

// MessageResponse (Streamdown) drags in the link-safety hook and async Shiki
// highlighting — too heavy for a unit test. Stub it so we can still assert the
// result goes THROUGH the Markdown renderer and arrives intact.
vi.mock("@/components/ai-elements/message", () => ({
  MessageResponse: ({ children }: { children: string }) => (
    <div data-testid="markdown-response">{children}</div>
  ),
}))

function renderWithIntl(ui: ReactElement) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {ui}
    </NextIntlClientProvider>
  )
}

/** The MCP CallToolResult envelope the companion's `render_*` helpers emit. */
function envelope(text: string, structured: Record<string, unknown>): string {
  return JSON.stringify({
    content: [{ type: "text", text }],
    isError: false,
    structuredContent: structured,
  })
}

function renderZh(ui: ReactElement) {
  return render(
    <NextIntlClientProvider locale="zh-CN" messages={zhCNMessages}>
      {ui}
    </NextIntlClientProvider>
  )
}

describe("CodegMcpToolCard", () => {
  it("names a bare list_sessions call 列出会话", () => {
    renderZh(
      <CodegMcpToolCard
        tool="list_sessions"
        input={JSON.stringify({})}
        state="output-available"
      />
    )
    expect(screen.getByText("列出会话")).toBeInTheDocument()
  })

  it("appends the project and query a list_sessions call filters on", () => {
    renderZh(
      <CodegMcpToolCard
        tool="list_sessions"
        input={JSON.stringify({ project: "work", query: "团队", limit: 10 })}
        state="output-available"
      />
    )
    expect(screen.getByText("列出会话 work · 团队")).toBeInTheDocument()
  })

  it("appends a lone query or project too", () => {
    const { unmount } = renderZh(
      <CodegMcpToolCard
        tool="list_sessions"
        input={JSON.stringify({ query: "登录" })}
        state="output-available"
      />
    )
    expect(screen.getByText("列出会话 登录")).toBeInTheDocument()
    unmount()
    renderZh(
      <CodegMcpToolCard
        tool="list_sessions"
        input={JSON.stringify({ project: "demo-app", state: "running" })}
        state="output-available"
      />
    )
    expect(screen.getByText("列出会话 demo-app")).toBeInTheDocument()
  })

  it("names a list_projects call 列出项目", () => {
    renderZh(
      <CodegMcpToolCard
        tool="list_projects"
        input={JSON.stringify({})}
        state="input-available"
      />
    )
    expect(screen.getByText("列出项目")).toBeInTheDocument()
  })

  // #1730：调度员的六个工具各有中文显示名。
  it.each([
    [
      "start_session",
      { project: "demo-app", prompt: "跑一下测试" },
      "开会话 demo-app",
    ],
    ["wait_sessions", { session_ids: [12, "13"] }, "等会话 #12, #13"],
    ["get_pending_prompt", { session_id: 12 }, "查看待回答 #12"],
    [
      "answer_session_prompt",
      {
        session_id: "12",
        prompt_id: "question:q1",
        answer: "yes",
        user_authorization: "你帮我回",
      },
      "代答 #12",
    ],
    ["get_project_memory", { project: "demo-app" }, "读项目记忆 demo-app"],
  ] as const)("names a %s call in Chinese", (tool, args, label) => {
    renderZh(
      <CodegMcpToolCard
        tool={tool}
        input={JSON.stringify(args)}
        state="output-available"
      />
    )
    expect(screen.getByText(label)).toBeInTheDocument()
  })

  it.each([
    ["start_session", "开会话"],
    ["send_to_session", "发给会话"],
    ["wait_sessions", "等会话"],
    ["get_pending_prompt", "查看待回答"],
    ["answer_session_prompt", "代答"],
    ["get_project_memory", "读项目记忆"],
  ] as const)("names a %s call without arguments %s", (tool, label) => {
    renderZh(<CodegMcpToolCard tool={tool} state="input-streaming" />)
    expect(screen.getByText(label)).toBeInTheDocument()
  })

  // #1910：调度员的第 7 个工具 watch_sessions，中文显示名「巡检名单」，
  // 卡片上写加了几个、移出几个。
  it.each([
    [{ add: [3, "4"], remove: [9] }, "巡检名单 · 加 2 个、移出 1 个"],
    [{ add: [3] }, "巡检名单 · 加 1 个"],
    [{ remove: [5, 6] }, "巡检名单 · 移出 2 个"],
    [{}, "巡检名单"],
    [{ add: [], remove: [] }, "巡检名单"],
  ] as const)("names a watch_sessions call %j in Chinese", (args, label) => {
    renderZh(
      <CodegMcpToolCard
        tool="watch_sessions"
        input={JSON.stringify(args)}
        state="output-available"
      />
    )
    expect(screen.getByText(label)).toBeInTheDocument()
  })

  it("names a watch_sessions call without arguments 巡检名单", () => {
    renderZh(<CodegMcpToolCard tool="watch_sessions" state="input-streaming" />)
    expect(screen.getByText("巡检名单")).toBeInTheDocument()
  })

  it("counts a watch_sessions call in English", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="watch_sessions"
        input={JSON.stringify({ add: [1, 2], remove: [3] })}
        state="output-available"
      />
    )
    expect(
      screen.getByText("Watch list · added 2, removed 1")
    ).toBeInTheDocument()
  })

  it.each([
    ["queue", "发给会话 #7 · 排队"],
    ["steer", "发给会话 #7 · 插话"],
    ["interrupt", "发给会话 #7 · 打断"],
  ])("says a send_to_session call used %s", (mode, label) => {
    renderZh(
      <CodegMcpToolCard
        tool="send_to_session"
        input={JSON.stringify({ session_id: 7, text: "顺便看下日志", mode })}
        state="output-available"
      />
    )
    expect(screen.getByText(label)).toBeInTheDocument()
  })

  it("shows what the dispatcher sent and the user's authorization when expanded", () => {
    const { unmount } = renderZh(
      <CodegMcpToolCard
        tool="send_to_session"
        input={JSON.stringify({
          session_id: 7,
          text: "顺便看下日志",
          mode: "queue",
        })}
        state="input-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByText("顺便看下日志")).toBeInTheDocument()
    unmount()

    renderZh(
      <CodegMcpToolCard
        tool="answer_session_prompt"
        input={JSON.stringify({
          session_id: 7,
          prompt_id: "plan:p1",
          answer: "approve",
          user_authorization: "计划你看着批",
        })}
        state="input-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByText("用户授权原话")).toBeInTheDocument()
    expect(screen.getByText("计划你看着批")).toBeInTheDocument()
  })

  it("labels the dispatcher tools in English as well", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="send_to_session"
        input={JSON.stringify({ session_id: 7, text: "hi", mode: "interrupt" })}
        state="output-available"
      />
    )
    expect(
      screen.getByText("Sending to session #7 · interrupt")
    ).toBeInTheDocument()
  })

  it("labels both listing tools in English as well", () => {
    const { unmount } = renderWithIntl(
      <CodegMcpToolCard
        tool="list_sessions"
        input={JSON.stringify({ project: "work" })}
        state="output-available"
      />
    )
    expect(screen.getByText("Listing sessions · work")).toBeInTheDocument()
    unmount()
    renderWithIntl(
      <CodegMcpToolCard tool="list_projects" state="output-available" />
    )
    expect(screen.getByText("Listing projects")).toBeInTheDocument()
  })

  it("states which session a get_session_info call is reading", () => {
    const { container } = renderWithIntl(
      <CodegMcpToolCard
        tool="get_session_info"
        input={JSON.stringify({ session_id: 2122, max_messages: 20 })}
        state="input-available"
      />
    )
    expect(screen.getByText("Reading session #2122")).toBeInTheDocument()
    // In flight with no result → spinner, and nothing to expand.
    expect(container.querySelector(".animate-spin")).toBeInTheDocument()
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })

  it("accepts the stringified session id some hosts send", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="get_session_info"
        input={JSON.stringify({ session_id: "2122" })}
        state="output-available"
      />
    )
    expect(screen.getByText("Reading session #2122")).toBeInTheDocument()
  })

  it("puts the progress message itself in the row", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message: "tests passing, starting cleanup" })}
        output={envelope("Recorded.", { recorded: true })}
        state="output-available"
      />
    )
    expect(
      screen.getByText("Progress: tests passing, starting cleanup")
    ).toBeInTheDocument()
  })

  it("leads a task_complete row with the verdict, then the summary", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="task_complete"
        input={JSON.stringify({
          verdict: "needs_review",
          summary: "works, but check the migration",
        })}
        output={envelope("Recorded.", { recorded: true })}
        state="output-available"
      />
    )
    expect(
      screen.getByText(
        "Task finished · needs review: works, but check the migration"
      )
    ).toBeInTheDocument()
  })

  it("falls back to an unknown verdict rather than dropping the row", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="task_complete"
        input={JSON.stringify({ verdict: "sorta-done" })}
        state="output-available"
      />
    )
    expect(screen.getByText("Task finished · unknown")).toBeInTheDocument()
  })

  it("names the automation and the work task being created", () => {
    const { unmount } = renderWithIntl(
      <CodegMcpToolCard
        tool="create_automation"
        input={JSON.stringify({ name: "nightly sweep", cron: "7 3 * * *" })}
        state="output-available"
      />
    )
    expect(
      screen.getByText("Creating automation nightly sweep")
    ).toBeInTheDocument()
    unmount()

    renderWithIntl(
      <CodegMcpToolCard
        tool="create_work_task"
        input={JSON.stringify({ title: "fix the flaky test", prompt: "…" })}
        state="output-available"
      />
    )
    expect(
      screen.getByText("Creating work task fix the flaky test")
    ).toBeInTheDocument()
  })

  it("looks past a JSON-RPC {name, arguments} relay envelope", () => {
    // `create_automation`'s own `name` argument collides with the `name` of the
    // `{name, arguments}` envelope some MCP relays wrap a call in, so accepting
    // the outer object would label the card with the TOOL's name. The walker
    // takes the deepest match for exactly this reason.
    renderWithIntl(
      <CodegMcpToolCard
        tool="create_automation"
        input={JSON.stringify({
          name: "mcp__codeg-mcp__create_automation",
          arguments: { name: "nightly sweep", prompt: "sweep the logs" },
        })}
        state="output-available"
      />
    )
    expect(
      screen.getByText("Creating automation nightly sweep")
    ).toBeInTheDocument()
  })

  it("still reads flat arguments, which is what every known host sends", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="task_complete"
        input={JSON.stringify({ verdict: "success", summary: "shipped" })}
        state="output-available"
      />
    )
    expect(
      screen.getByText("Task finished \u00b7 success: shipped")
    ).toBeInTheDocument()
  })

  it("exposes the untruncated label on hover", () => {
    // The row is CSS-truncated; `title` gives a long message back without
    // opening the panel.
    const message = "a".repeat(200)
    renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message })}
        state="output-available"
      />
    )
    expect(screen.getByText(`Progress: ${message}`)).toHaveAttribute(
      "title",
      `Progress: ${message}`
    )
  })

  it("surfaces the prompt an authoring call will actually run", () => {
    // `create_automation` / `create_work_task` create something persistent, and
    // the companion's result echoes id/title/folder/schedule but never the
    // prompt — so the panel is the only place it can be audited. The generic
    // shell this card replaced dumped every argument; this keeps parity.
    renderWithIntl(
      <CodegMcpToolCard
        tool="create_work_task"
        input={JSON.stringify({
          title: "fix the flaky test",
          prompt: "Investigate why auth.spec.ts retries, then fix it.",
        })}
        state="input-available"
      />
    )
    // Expandable from frame 1 — the prompt arrives with the arguments, long
    // before any result.
    fireEvent.click(screen.getByRole("button"))
    expect(
      screen.getByText("Investigate why auth.spec.ts retries, then fix it.")
    ).toBeInTheDocument()
  })

  it("lists the files handed to a work task", () => {
    // The result only says how many were attached; the panel names them.
    renderWithIntl(
      <CodegMcpToolCard
        tool="create_work_task"
        input={JSON.stringify({
          title: "fix the layout",
          prompt: "Match the mockup.",
          attachments: ["/tmp/mockup.png", "/repo/app/run.log"],
        })}
        state="input-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByText("Attachments")).toBeInTheDocument()
    expect(screen.getByText("/tmp/mockup.png")).toBeInTheDocument()
    expect(screen.getByText("/repo/app/run.log")).toBeInTheDocument()
  })

  it("shows the prompt above the result once both exist", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="create_automation"
        input={JSON.stringify({ name: "nightly sweep", prompt: "sweep logs" })}
        output={envelope("Created automation #12.", {
          created: true,
          kind: "automation",
          id: 12,
        })}
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByText("sweep logs")).toBeInTheDocument()
    expect(screen.getByTestId("markdown-response")).toHaveTextContent(
      "Created automation #12."
    )
  })

  it("does not show a prompt block for the non-authoring tools", () => {
    // `task_progress` has no `prompt` argument; a stray one must not leak into
    // the panel, which carries the report instead.
    const { container, unmount } = renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message: "halfway", prompt: "not mine" })}
        state="input-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByTestId("markdown-response")).toHaveTextContent("halfway")
    expect(screen.queryByText("Prompt")).not.toBeInTheDocument()
    expect(container.textContent).not.toContain("not mine")
    unmount()

    // Nor may it make an in-flight call with nothing to read expandable.
    renderWithIntl(
      <CodegMcpToolCard
        tool="get_session_info"
        input={JSON.stringify({ session_id: 7, prompt: "not mine" })}
        state="input-available"
      />
    )
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })

  it("expands a progress report to the whole message and what became of it", () => {
    // Claude Code and Codex persist only the structured half of the result, so
    // `{"recorded":true}` is all the transcript holds — it must not be the
    // panel's text.
    const message =
      "Located it: the card showed the ack as its result. " + "x".repeat(200)
    const { container } = renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message })}
        output='{"recorded":true}'
        state="output-available"
      />
    )
    // The report is readable in full from the arguments alone; the panel stays
    // out of the tree until it is opened.
    expect(screen.queryByTestId("markdown-response")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByTestId("markdown-response")).toHaveTextContent(message)
    expect(screen.getByText("Recorded on the work task")).toBeInTheDocument()
    expect(container.textContent).not.toContain('{"recorded"')
  })

  it("reads a progress report in full while the call is still in flight", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message: "tests passing" })}
        state="input-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByTestId("markdown-response")).toHaveTextContent(
      "tests passing"
    )
    expect(
      screen.queryByText("Recorded on the work task")
    ).not.toBeInTheDocument()
  })

  it("says when a report was not recorded, and why", () => {
    const { container, unmount } = renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message: "halfway" })}
        output={JSON.stringify({
          recorded: false,
          note: "this session is not executing a work task",
        })}
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(
      screen.getByText(
        "Not recorded on the work task: this session is not executing a work task"
      )
    ).toBeInTheDocument()
    // A refusal is not a failed call: it keeps the ordinary frame.
    expect(container.querySelector(".border-destructive\\/30")).toBeNull()
    unmount()

    renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message: "halfway" })}
        output="Not recorded."
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(
      screen.getByText("Not recorded on the work task")
    ).toBeInTheDocument()
  })

  it("expands a completion to the whole summary", () => {
    const summary =
      "Bumped both pins.\n\n- Cursor `e3cb207`\n- Antigravity 1.4.1"
    renderWithIntl(
      <CodegMcpToolCard
        tool="task_complete"
        input={JSON.stringify({ verdict: "success", summary })}
        output='{"recorded":true}'
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    // Through the Markdown renderer, like the drawer's result summary.
    expect(screen.getByTestId("markdown-response").textContent).toBe(summary)
    expect(screen.getByText("Recorded on the work task")).toBeInTheDocument()
  })

  it("keeps the report above a failed call's error", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message: "halfway" })}
        errorText="socket closed"
        state="output-error"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    const blocks = screen.getAllByTestId("markdown-response")
    expect(blocks.map((block) => block.textContent)).toEqual([
      "halfway",
      "socket closed",
    ])
    expect(
      screen.queryByText("Recorded on the work task")
    ).not.toBeInTheDocument()
  })

  it("expands to the result text, rendered as Markdown", () => {
    renderWithIntl(
      <CodegMcpToolCard
        tool="get_session_info"
        input={JSON.stringify({ session_id: 7 })}
        output={envelope("Session #7 (codex)\nTitle: probe", {
          found: true,
          session_id: 7,
        })}
        state="output-available"
      />
    )
    expect(screen.queryByTestId("markdown-response")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByTestId("markdown-response")).toHaveTextContent(
      "Session #7 (codex) Title: probe"
    )
  })

  it("peels codex-acp's live {result, error} envelope", () => {
    // codex-acp forwards every MCP outcome as `{result: <CallToolResult>,
    // error: null}`; without the peel the whole envelope lands in the card.
    const { container } = renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message: "halfway" })}
        output={JSON.stringify({
          result: {
            content: [{ type: "text", text: "Recorded." }],
            isError: false,
            structuredContent: { recorded: true },
          },
          error: null,
        })}
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByTestId("markdown-response")).toHaveTextContent("halfway")
    expect(screen.getByText("Recorded on the work task")).toBeInTheDocument()
    expect(container.textContent).not.toContain("Recorded.")
  })

  it("reads Codex's Wall time / Output wrap", () => {
    const { container } = renderWithIntl(
      <CodegMcpToolCard
        tool="task_complete"
        input={JSON.stringify({ verdict: "success", summary: "shipped" })}
        output={
          "Wall time: 0.0031 seconds\nOutput:\n" +
          envelope("Recorded.", { recorded: true })
        }
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByTestId("markdown-response")).toHaveTextContent("shipped")
    expect(screen.getByText("Recorded on the work task")).toBeInTheDocument()
    expect(container.textContent).not.toContain("Wall time")
  })

  it("reads the companion's ack text from hosts that keep only content", () => {
    // OpenCode drops `structuredContent` and keeps the companion's text.
    const { container } = renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message: "halfway" })}
        output="Recorded."
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByText("Recorded on the work task")).toBeInTheDocument()
    expect(container.textContent).not.toContain("Recorded.")
  })

  it("shows a result it cannot identify as an ack verbatim", () => {
    // OpenCode's half of a refusal is the bare reason, which no reader can tell
    // from any other text — so it is shown as-is, not relabelled.
    renderWithIntl(
      <CodegMcpToolCard
        tool="task_progress"
        input={JSON.stringify({ message: "halfway" })}
        output="the task moved on to a new run"
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    const blocks = screen.getAllByTestId("markdown-response")
    expect(blocks.map((block) => block.textContent)).toEqual([
      "halfway",
      "the task moved on to a new run",
    ])
    expect(screen.queryByText(/work task/)).not.toBeInTheDocument()
  })

  it("surfaces a real tool error and tints the card", () => {
    const { container } = renderWithIntl(
      <CodegMcpToolCard
        tool="get_session_info"
        input={JSON.stringify({ session_id: 7 })}
        errorText="socket closed"
        state="output-error"
      />
    )
    expect(container.querySelector(".border-destructive\\/30")).not.toBeNull()
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByTestId("markdown-response")).toHaveTextContent(
      "socket closed"
    )
  })

  it("keeps a soft refusal out of the error state", () => {
    // These tools report "couldn't do it, here's why" as ordinary isError:false
    // text — an err badge must mean the CALL failed, not that it was refused.
    const { container } = renderWithIntl(
      <CodegMcpToolCard
        tool="create_automation"
        input={JSON.stringify({ name: "nightly sweep" })}
        output={envelope("Automation creation from chat is turned off.", {
          created: false,
          kind: "automation",
        })}
        state="output-available"
      />
    )
    expect(container.querySelector(".border-destructive\\/30")).toBeNull()
  })

  it("still renders a row when the arguments never arrived", () => {
    renderWithIntl(
      <CodegMcpToolCard tool="task_progress" state="input-streaming" />
    )
    expect(screen.getByText("Reporting task progress")).toBeInTheDocument()
  })
})

describe("CodegMcpToolCard: 代答和查看待回答的中文结果（#3164）", () => {
  it("shows the answer in Chinese without the English text or JSON", () => {
    const result = {
      status: "answered",
      session_id: 7,
      prompt_session_id: 7,
      prompt_id: "permission:c1:r1",
      kind: "permission",
      answer: "Allow (3f2b1c9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f)",
      link: "codeg://session/7",
    }
    const text = `Answered permission permission:c1:r1 in session 7 on the user's behalf (Allow (3f2b1c9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f)): codeg://session/7. Tell the user what you answered, with this link.\n${JSON.stringify(result)}`
    const { container } = renderZh(
      <CodegMcpToolCard
        tool="answer_session_prompt"
        input={JSON.stringify({
          session_id: 7,
          prompt_id: "permission:c1:r1",
          answer: "allow",
          user_authorization: "替我批准这一次",
        })}
        output={envelope(text, { ok: true, text, result })}
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByText("替我批准这一次")).toBeInTheDocument()
    expect(
      screen.getByText("已代答会话 #7 的权限请求：Allow")
    ).toBeInTheDocument()
    const shown = container.textContent ?? ""
    expect(shown).not.toContain("Answered")
    expect(shown).not.toContain('{"')
    expect(shown).not.toContain("3f2b1c9e")
  })

  it("shows what get_pending_prompt found in Chinese", () => {
    const result = {
      session_id: 12,
      status: "waiting",
      via_child: false,
      prompt_session_id: 12,
      answer_allowed: true,
      prompt_id: "question:q1",
      since: "2026-12-19T00:00:00Z",
      kind: "question",
      questions: [],
    }
    const text = `Session 12 waits on the user: it shows a question card (question:q1). Pass the full text on to the user.\n${JSON.stringify(result)}`
    const { container } = renderZh(
      <CodegMcpToolCard
        tool="get_pending_prompt"
        input={JSON.stringify({ session_id: 12 })}
        output={envelope(text, { ok: true, text, result })}
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button"))
    expect(screen.getByText("会话 #12 在等用户回答提问")).toBeInTheDocument()
    const shown = container.textContent ?? ""
    expect(shown).not.toContain("waits on the user")
    expect(shown).not.toContain('{"')
  })
})
