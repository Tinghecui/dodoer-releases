import { beforeEach, describe, expect, it, vi } from "vitest"

// Hoisted mocks must be declared before importing the module under test —
// these mocks gate the desktop-vs-web dispatch behaviour we're locking down.
vi.mock("@/lib/platform", () => ({
  isDesktop: vi.fn(),
}))
vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: vi.fn(),
}))
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}))

import {
  exportAsHtml,
  exportAsMarkdown,
  type ExportConversationData,
  type ExportLabels,
} from "./export-conversation"
import { isDesktop } from "@/lib/platform"
import { save } from "@tauri-apps/plugin-dialog"
import { invoke } from "@tauri-apps/api/core"

const mockIsDesktop = vi.mocked(isDesktop)
const mockSave = vi.mocked(save)
const mockInvoke = vi.mocked(invoke)

// jsdom doesn't ship `URL.createObjectURL` / `revokeObjectURL`. Both are
// only reachable from the web-mode Blob path; stubbing them lets that
// branch execute end-to-end so the test can assert it ran without
// hitting the desktop Tauri plugins.
if (typeof URL.createObjectURL !== "function") {
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: () => "blob:mock",
  })
}
if (typeof URL.revokeObjectURL !== "function") {
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: () => {},
  })
}

// jsdom logs an unimplemented-navigation warning when `<a>.click()` fires
// on a real URL. The web Blob path triggers exactly that — neutralize the
// click so it doesn't pollute CI logs while still letting the rest of the
// flow run.
Object.defineProperty(HTMLAnchorElement.prototype, "click", {
  configurable: true,
  value: () => {},
})

function makeLabels(): ExportLabels {
  return {
    untitledConversation: "Untitled",
    agent: "Agent",
    model: "Model",
    status: "Status",
    started: "Started",
    updated: "Updated",
    tokens: "Tokens",
    duration: "Duration",
    inputTokens: "Input",
    outputTokens: "Output",
    cacheRead: "Cache read",
    cacheWrite: "Cache write",
    user: "User",
    assistant: "Assistant",
    system: "System",
    toolResult: "Tool result",
    toolError: "Tool error",
    turnFailed: "Turn failed",
    unsent: "Not sent",
    statusLabels: {},
    sidebarStatusLabels: {},
  }
}

function makeData(): ExportConversationData {
  return {
    summary: {
      id: 1,
      folder_id: 1,
      title: "Test Conversation",
      title_locked: false,
      agent_type: "claude_code",
      status: "completed",
      kind: "regular",
      model: null,
      git_branch: null,
      external_id: null,
      message_count: 1,
      child_count: 0,
      created_at: "2026-05-27T00:00:00Z",
      updated_at: "2026-05-27T00:00:00Z",
      pinned_at: null,
    },
    turns: [
      {
        id: "t1",
        role: "user",
        blocks: [{ type: "text", text: "hello" }],
        timestamp: "2026-05-27T00:00:00Z",
      },
    ],
    sessionStats: null,
    labels: makeLabels(),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

// ---------------------------------------------------------------------------
// exportAsMarkdown — the function that triggered issue #202.
//
// The bug was: macOS WKWebView denied the legacy `<a download>` write at the
// TCC layer, but the front-end couldn't observe the failure and reported
// success. These tests lock the new contract:
//
//   - desktop happy path     → opens save dialog, invokes save_text_file,
//                              returns "saved"
//   - desktop cancellation   → returns "cancelled", does NOT invoke
//   - desktop write failure  → propagates as an exception (caller renders
//                              an error toast instead of a false success)
//   - web fallback           → uses the legacy Blob path, returns "saved",
//                              never imports the Tauri plugins
//
// If a future edit reverts to the bug pattern (synchronous Blob link from
// a desktop code path), one of these expectations will fail loudly.
// ---------------------------------------------------------------------------

describe("exportAsMarkdown", () => {
  describe("desktop mode", () => {
    beforeEach(() => {
      mockIsDesktop.mockReturnValue(true)
    })

    it("opens a save dialog with the Markdown filter and writes via save_text_file", async () => {
      mockSave.mockResolvedValue("/Users/me/out.md")
      mockInvoke.mockResolvedValue(undefined)

      const result = await exportAsMarkdown(makeData())

      expect(result).toBe("saved")
      expect(mockSave).toHaveBeenCalledTimes(1)
      const saveArgs = mockSave.mock.calls[0][0]!
      expect(saveArgs.filters).toEqual([
        { name: "Markdown", extensions: ["md"] },
      ])
      expect(saveArgs.defaultPath).toMatch(/\.md$/)

      expect(mockInvoke).toHaveBeenCalledTimes(1)
      const [command, payload] = mockInvoke.mock.calls[0]
      expect(command).toBe("save_text_file")
      expect(payload).toMatchObject({ path: "/Users/me/out.md" })
      expect(typeof (payload as { contents: string }).contents).toBe("string")
      expect((payload as { contents: string }).contents.length).toBeGreaterThan(
        0
      )
    })

    it("returns 'cancelled' and skips invoke when the user dismisses the dialog", async () => {
      mockSave.mockResolvedValue(null)

      const result = await exportAsMarkdown(makeData())

      expect(result).toBe("cancelled")
      expect(mockInvoke).not.toHaveBeenCalled()
    })

    it("propagates the error when the underlying write fails (no false success)", async () => {
      mockSave.mockResolvedValue("/Users/me/out.md")
      mockInvoke.mockRejectedValue(new Error("PermissionDenied"))

      await expect(exportAsMarkdown(makeData())).rejects.toThrow(
        "PermissionDenied"
      )
    })
  })

  describe("web mode", () => {
    beforeEach(() => {
      mockIsDesktop.mockReturnValue(false)
    })

    it("uses the Blob download path and never touches Tauri plugins", async () => {
      const result = await exportAsMarkdown(makeData())

      expect(result).toBe("saved")
      expect(mockSave).not.toHaveBeenCalled()
      expect(mockInvoke).not.toHaveBeenCalled()
    })
  })
})

// ---------------------------------------------------------------------------
// exportAsHtml — same dispatch contract as markdown; lock the HTML-specific
// filter so editors can't accidentally swap the suggested extension.
// ---------------------------------------------------------------------------

describe("exportAsHtml", () => {
  it("uses the HTML filter and routes through save_text_file on desktop", async () => {
    mockIsDesktop.mockReturnValue(true)
    mockSave.mockResolvedValue("/Users/me/out.html")
    mockInvoke.mockResolvedValue(undefined)

    const result = await exportAsHtml(makeData())

    expect(result).toBe("saved")
    expect(mockSave.mock.calls[0][0]!.filters).toEqual([
      { name: "HTML", extensions: ["html"] },
    ])
    expect(mockInvoke.mock.calls[0][0]).toBe("save_text_file")
  })
})

// A failed turn's line exports under its own label, never as text someone
// said — and its message is escaped like any other agent text.
describe("a failed turn", () => {
  function dataWithFailure(): ExportConversationData {
    const data = makeData()
    data.turns.push({
      id: "t2",
      role: "system",
      blocks: [{ type: "turn_error", message: "API Error: 503\n<overloaded>" }],
      timestamp: "2026-05-27T00:00:01Z",
    })
    return data
  }

  async function exported(
    run: (data: ExportConversationData) => Promise<unknown>
  ): Promise<string> {
    mockIsDesktop.mockReturnValue(true)
    mockSave.mockResolvedValue("/Users/me/out")
    mockInvoke.mockResolvedValue(undefined)
    await run(dataWithFailure())
    return (mockInvoke.mock.calls[0][1] as { contents: string }).contents
  }

  it("exports to Markdown as a labeled quote", async () => {
    const contents = await exported(exportAsMarkdown)
    expect(contents).toContain(
      "> **Turn failed**\n>\n> API Error: 503\n> <overloaded>"
    )
  })

  it("exports to HTML as a labeled, escaped line", async () => {
    const contents = await exported(exportAsHtml)
    expect(contents).toContain(
      '<div class="turn-error"><strong>Turn failed</strong><br>API Error: 503<br>&lt;overloaded&gt;</div>'
    )
  })
})

// Note on exportAsImage: deliberately not unit-tested here.
//
// The image flow needs an iframe-rendered DOM (`iframe.onload` via
// `srcdoc`, body `scrollHeight`, `requestAnimationFrame`) and a canvas
// for `html-to-image` to rasterize — none of which jsdom supports. After
// `toPng` returns, the function is a thin wrapper that strips the
// `data:image/png;base64,` prefix and delegates to `downloadImage`, which
// owns the same desktop/web dispatch contract locked down above and is
// already shipped in production. Re-asserting that contract here would
// require mocking the entire iframe pipeline for marginal additional
// regression coverage.

// 导出时遮掉密钥（#2581）：智能体列进程时工具输出里带出了内部令牌，导出的文件
// 常被转发，内部令牌和常见的密码、密钥写法都换成 <redacted>。
describe("secrets in an exported conversation", () => {
  const TOKEN = "3b1bc30f-6b6c-4d1d-afe2-2e92f54ba95c"
  const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJtYWRlLXVwIn0.c2lnbmF0dXJl"

  function dataWithSecrets(): ExportConversationData {
    const data = makeData()
    data.turns[0].blocks = [
      { type: "text", text: "my password=hunter2-made-up please keep it" },
    ]
    data.turns.push({
      id: "t2",
      role: "assistant",
      blocks: [
        {
          type: "tool_use",
          tool_use_id: "call-1",
          tool_name: "bash",
          input_preview: JSON.stringify({ command: "ps -eo pid,user,args" }),
        },
        {
          type: "tool_result",
          tool_use_id: "call-1",
          output_preview: [
            `4242 devuser claude --mcp-config {"mcpServers":{"codeg-mcp":{"env":{"CODEG_MCP_TOKEN":"${TOKEN}"}}}}`,
            `4244 devuser claude --mcp-config {"mcpServers":{"codeg":{"args":["--token-file","/tmp/codeg-mcp-made-up.token"]}}}`,
            `4243 devuser codeg-mcp --parent-connection-id conn-1 --token ${TOKEN}`,
            `curl -H "Authorization: Bearer ${JWT}" localhost`,
            "api_key: sk-made-up-0123456789",
          ].join("\n"),
          is_error: false,
        },
        {
          type: "text",
          text: "Done. Output tokens: 1234, see the token file next door.",
        },
      ],
      timestamp: "2026-05-27T00:00:01Z",
    })
    return data
  }

  async function exported(
    run: (data: ExportConversationData) => Promise<unknown>
  ): Promise<string> {
    mockIsDesktop.mockReturnValue(true)
    mockSave.mockResolvedValue("/Users/me/out")
    mockInvoke.mockResolvedValue(undefined)
    await run(dataWithSecrets())
    return (mockInvoke.mock.calls[0][1] as { contents: string }).contents
  }

  for (const [format, run] of [
    ["Markdown", exportAsMarkdown],
    ["HTML", exportAsHtml],
  ] as const) {
    it(`hides tokens, passwords and keys in ${format}`, async () => {
      const contents = await exported(run)
      expect(contents).not.toContain(TOKEN)
      expect(contents).not.toContain("hunter2-made-up")
      expect(contents).not.toContain(JWT)
      expect(contents).not.toContain("sk-made-up-0123456789")
      expect(contents).not.toContain("/tmp/codeg-mcp-made-up.token")
      expect(contents).toContain("--token ")
      expect(contents).toContain("password=")
    })

    it(`keeps ordinary text intact in ${format}`, async () => {
      const contents = await exported(run)
      expect(contents).toContain("ps -eo pid,user,args")
      expect(contents).toContain("--parent-connection-id conn-1")
      expect(contents).toContain("Output tokens: 1234")
      expect(contents).toContain("see the token file next door")
    })
  }

  // 命令以 --token 结尾时，下一行的 description 字段名不能被当成令牌值遮掉（#3138）。
  it("keeps the description key after a command ending with --token in Markdown", async () => {
    mockIsDesktop.mockReturnValue(true)
    mockSave.mockResolvedValue("/Users/me/out")
    mockInvoke.mockResolvedValue(undefined)
    const data = makeData()
    data.turns.push({
      id: "t2",
      role: "assistant",
      blocks: [
        {
          type: "tool_use",
          tool_use_id: "call-1",
          tool_name: "bash",
          input_preview: JSON.stringify({
            command: "ps -eo args | grep -A1 -- --token",
            description: "Extract token",
          }),
        },
      ],
      timestamp: "2026-05-27T00:00:01Z",
    })
    await exportAsMarkdown(data)
    const contents = (mockInvoke.mock.calls[0][1] as { contents: string })
      .contents
    expect(contents).toContain("description: Extract token")
    expect(contents).not.toContain("<redacted>: Extract token")
  })

  // 回复里的代码块以 --token 结尾时，结束的 ``` 不能被当成令牌值遮掉；行内代码收尾的
  // 反引号也要留着（#3162）。
  it("keeps code fences and inline backticks after --token in Markdown", async () => {
    mockIsDesktop.mockReturnValue(true)
    mockSave.mockResolvedValue("/Users/me/out")
    mockInvoke.mockResolvedValue(undefined)
    const data = makeData()
    data.turns.push({
      id: "t2",
      role: "assistant",
      blocks: [
        {
          type: "text",
          text:
            "输出：\n\n```\nhello -- --token\n```\n\n" +
            "`echo --token abcdEFGH12345678wxyz`，输出为：",
        },
      ],
      timestamp: "2026-05-27T00:00:01Z",
    })
    await exportAsMarkdown(data)
    const contents = (mockInvoke.mock.calls[0][1] as { contents: string })
      .contents
    expect(contents).toContain("hello -- --token\n```")
    expect(contents).toContain("`echo --token <redacted>`，输出为：")
    expect(contents).not.toContain("abcdEFGH12345678wxyz")
  })
})

// 导出 HTML 时，智能体回复里的 Markdown 要渲染成格式（行内代码、代码块、标题），
// 不能把反引号和井号原样留在页面上；没有能显示的内容的一轮不出空卡片（#3143）。
describe("Markdown in an exported HTML reply", () => {
  function dataWithMarkdown(): ExportConversationData {
    const data = makeData()
    data.turns[0].blocks = [
      { type: "text", text: "看看 `状态` 和 ## 不是标题" },
    ]
    data.turns.push(
      {
        id: "t2",
        role: "assistant",
        blocks: [
          {
            type: "text",
            text: [
              "运行 `git status -sb` 看看：",
              "",
              "```bash",
              "git status -sb",
              "```",
              "",
              "## 分支情况",
              "",
              "<script>alert(1)</script>",
            ].join("\n"),
          },
        ],
        timestamp: "2026-05-27T00:00:01Z",
      },
      {
        id: "t3",
        role: "assistant",
        blocks: [{ type: "thinking", text: "  " }],
        timestamp: "2026-05-27T00:00:02Z",
      }
    )
    return data
  }

  async function exportedHtml(): Promise<string> {
    mockIsDesktop.mockReturnValue(true)
    mockSave.mockResolvedValue("/Users/me/out.html")
    mockInvoke.mockResolvedValue(undefined)
    await exportAsHtml(dataWithMarkdown())
    return (mockInvoke.mock.calls[0][1] as { contents: string }).contents
  }

  it("renders inline code, code blocks and headings", async () => {
    const contents = await exportedHtml()
    expect(contents).toContain("<code>git status -sb</code>")
    expect(contents).toMatch(/<pre><code[^>]*>git status -sb/)
    expect(contents).toContain("<h2>分支情况</h2>")
    expect(contents).not.toContain("```")
    expect(contents).not.toContain("## 分支情况")
    expect(contents).not.toContain("`git status -sb`")
  })

  it("still escapes raw HTML in a reply", async () => {
    const contents = await exportedHtml()
    expect(contents).not.toContain("<script>alert(1)</script>")
  })

  it("keeps the user's own text as typed", async () => {
    const contents = await exportedHtml()
    expect(contents).toContain("看看 `状态` 和 ## 不是标题")
  })

  it("skips a turn with nothing to show", async () => {
    const contents = await exportedHtml()
    expect(contents.match(/class="message assistant"/g)).toHaveLength(1)
  })
})

// 第一句没发出去的会话（#3212）：状态照侧栏写，排队区里没发出的话写进正文。
describe("a conversation whose message was never sent", () => {
  function unsentData(): ExportConversationData {
    const data = makeData()
    data.summary.status = "cancelled"
    data.turns = []
    data.statusText = "Turn incomplete"
    data.unsentMessages = [
      {
        text: "first line <b>B</b>\nplease reply",
        failureMessage: "unsure whether it was sent",
      },
      { text: "still queued", failureMessage: null },
    ]
    return data
  }

  async function exported(
    run: (data: ExportConversationData) => Promise<unknown>
  ): Promise<string> {
    mockIsDesktop.mockReturnValue(true)
    mockSave.mockResolvedValue("/Users/me/out")
    mockInvoke.mockResolvedValue(undefined)
    await run(unsentData())
    return (mockInvoke.mock.calls[0][1] as { contents: string }).contents
  }

  it("Markdown uses the sidebar status and lists the unsent message", async () => {
    const contents = await exported(exportAsMarkdown)
    expect(contents).toContain("| **Status** | Turn incomplete |")
    expect(contents).not.toContain("| **Status** | cancelled |")
    expect(contents).toContain("## User · Not sent")
    expect(contents).toContain("first line <b>B</b>\nplease reply")
    expect(contents).toContain("> unsure whether it was sent")
    expect(contents).toContain("still queued")
  })

  it("HTML uses the sidebar status and lists the unsent message", async () => {
    const contents = await exported(exportAsHtml)
    expect(contents).toContain(
      "<tr><td>Status</td><td>Turn incomplete</td></tr>"
    )
    expect(contents).toContain('<div class="message user unsent">')
    expect(contents).toContain("User · Not sent")
    expect(contents).toContain(
      "first line &lt;b&gt;B&lt;/b&gt;<br>please reply"
    )
    expect(contents).toContain(
      '<div class="unsent-reason">unsure whether it was sent</div>'
    )
    expect(contents).toContain("still queued")
  })

  it("without statusText falls back to the status label", async () => {
    mockIsDesktop.mockReturnValue(true)
    mockSave.mockResolvedValue("/Users/me/out")
    mockInvoke.mockResolvedValue(undefined)
    const data = makeData()
    data.labels.statusLabels = { completed: "Done" }
    await exportAsMarkdown(data)
    const contents = (mockInvoke.mock.calls[0][1] as { contents: string })
      .contents
    expect(contents).toContain("| **Status** | Done |")
    expect(contents).not.toContain("Not sent")
  })
})

// 导出 Markdown 时，元数据表格的单元格里的竖线要转义，不然令牌统计会被拆成好几格，
// 表头只有两列，多出来的格子被丢掉（#3211）。
describe("the metadata table in an exported Markdown file", () => {
  async function exportedMarkdown(
    data: ExportConversationData
  ): Promise<string> {
    mockIsDesktop.mockReturnValue(true)
    mockSave.mockResolvedValue("/Users/me/out.md")
    mockInvoke.mockResolvedValue(undefined)
    await exportAsMarkdown(data)
    return (mockInvoke.mock.calls[0][1] as { contents: string }).contents
  }

  // 去掉转义过的 \| 以后数剩下的竖线：两列的一行正好 3 个。
  function cellSeparators(line: string): number {
    return line.replace(/\\\|/g, "").split("|").length - 1
  }

  function rowOf(contents: string, label: string): string {
    const row = contents.split("\n").find((l) => l.startsWith(`| **${label}**`))
    expect(row).toBeDefined()
    return row!
  }

  it("keeps all token counts in one cell", async () => {
    const data = makeData()
    data.sessionStats = {
      total_usage: {
        input_tokens: 8,
        output_tokens: 356,
        cache_read_input_tokens: 60262,
        cache_creation_input_tokens: 20418,
      },
      total_tokens: null,
      total_duration_ms: 0,
      context_window_used_tokens: null,
      context_window_max_tokens: null,
      context_window_usage_percent: null,
    }
    const row = rowOf(await exportedMarkdown(data), "Tokens")
    expect(cellSeparators(row)).toBe(3)
    expect(row).toContain("Input: 8")
    expect(row).toContain("Output: 356")
    expect(row).toContain(`Cache read: ${(60262).toLocaleString()}`)
    expect(row).toContain(`Cache write: ${(20418).toLocaleString()}`)
  })

  it("escapes a pipe in the model name", async () => {
    const data = makeData()
    data.summary.model = "made-up|model"
    const row = rowOf(await exportedMarkdown(data), "Model")
    expect(cellSeparators(row)).toBe(3)
    expect(row).toContain("made-up\\|model")
  })
})
