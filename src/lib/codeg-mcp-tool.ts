/**
 * Parsing helpers for the codeg-mcp *workbench* companion tools — the ones that
 * report back into codeg itself rather than driving a sub-agent:
 * `get_session_info`, `list_sessions`, `list_projects`, `task_progress`,
 * `task_complete`, `create_automation` and `create_work_task` — plus
 * `resume_delegation`, and the dispatcher's six (`start_session`,
 * `send_to_session`, `wait_sessions`, `get_pending_prompt`,
 * `answer_session_prompt`, `get_project_memory`, #1730), and its seventh,
 * `watch_sessions` (#1910).
 *
 * `resume_delegation` is the odd one out: it revives a sub-agent, so its
 * primary renderer is the timeline's `DelegationResumeRow`, which states
 * WHICH sub-agent came back rather than echoing a task id. This module still
 * parses it, for two jobs the delegation row can't do — supplying that row's
 * `task_id` / `reason`, and being the fallback when the resume was REFUSED
 * (`not_resumable`, unknown task): there is no sub-agent to draw then, only a
 * reason to read.
 *
 * The delegation trio (`delegate_to_agent` / `get_delegation_status` /
 * `cancel_delegation`), `ask_user_question` and `check_user_feedback` each own a
 * richer, purpose-built card; these five had none, so they fell through to the
 * generic tool shell and rendered as a raw argument dump under a name like
 * `"task_progress (codeg-mcp MCP Server)"`. This module resolves the one detail
 * each call is actually about (which session, which message, which verdict) plus
 * its result text, so `CodegMcpToolCard` can state it in one line.
 *
 * Both sides of the wire are host-dependent, so parsing mirrors what the
 * delegation cards already do:
 *   - ARGUMENTS may be nested under a relay's wrapper key (`arguments`,
 *     `params`, `args`, …) and may be double-encoded JSON — see
 *     `ARGS_WRAPPER_KEYS` in `delegation-card.ts`, which this walker matches.
 *   - RESULTS may arrive as the bare text, the full MCP `CallToolResult`, a
 *     codex-acp `{result, error}` envelope, or Codex's `"Wall time:…\nOutput:\n
 *     <json>"` wrap — peeled via `peelMcpResultEnvelope` /
 *     `extractEmbeddedJsonObject`.
 */

import { extractEmbeddedJsonObject } from "@/lib/embedded-json"
import { peelMcpResultEnvelope } from "@/lib/mcp-result-envelope"
import type { ToolCallState } from "@/lib/adapters/ai-elements-adapter"

/**
 * The canonical (post-`normalizeToolName`) names this module covers. Kept in
 * sync with the `*_SUFFIX_RE` rules in `tool-call-normalization.ts`, which
 * collapse every host spelling (`mcp__codeg-mcp__task_progress`,
 * `codeg-mcp/task_progress`, …) onto exactly these.
 */
export const CODEG_MCP_WORKBENCH_TOOLS = [
  "get_session_info",
  "task_progress",
  "task_complete",
  "create_automation",
  "create_work_task",
  "resume_delegation",
  "list_sessions",
  "list_projects",
  // 调度员（#1730）的六个工具。
  "start_session",
  "send_to_session",
  "wait_sessions",
  "get_pending_prompt",
  "answer_session_prompt",
  "get_project_memory",
  // 调度员的第 7 个工具：巡检名单（#1910）。
  "watch_sessions",
] as const

export type CodegMcpWorkbenchTool = (typeof CODEG_MCP_WORKBENCH_TOOLS)[number]

const TOOL_SET: ReadonlySet<string> = new Set(CODEG_MCP_WORKBENCH_TOOLS)

/** Whether `name` is one of the workbench companions, in canonical form. */
export function isCodegMcpWorkbenchTool(
  name: string
): name is CodegMcpWorkbenchTool {
  return TOOL_SET.has(name.toLowerCase().trim())
}

/** `task_complete`'s three allowed verdicts (validated companion-side). */
export type TaskVerdict = "success" | "needs_review" | "blocked"

/** `send_to_session` 的三种发法（#1730）：排队、插话、打断。 */
export type DispatchSendMode = "queue" | "steer" | "interrupt"

const SEND_MODES: readonly DispatchSendMode[] = ["queue", "steer", "interrupt"]

/**
 * What the board did with a `task_progress` / `task_complete` report: the
 * companion's `{ recorded, note? }` ack (`TaskReportAck` in
 * `src-tauri/src/acp/work_task_tools.rs`).
 */
export interface TaskReportAck {
  /** Whether the report landed on the task (its timeline, or its verdict). */
  recorded: boolean
  /**
   * The companion's reason when it did not ("the task moved on to a new run",
   * …). Agent-facing English, shown as-is; `null` when none survived.
   */
  note: string | null
}

export interface CodegMcpToolModel {
  /**
   * The single argument worth stating in the collapsed row: the session id,
   * the progress message, the completion summary, the automation/task title.
   * `null` when the arguments haven't streamed yet or didn't parse.
   *
   * For `task_progress` / `task_complete` this is also the panel's body: the
   * report is the whole point of the call, and the row cuts it off at one line.
   */
  detail: string | null
  /** `task_complete` only; `null` for every other tool and for a bad verdict. */
  verdict: TaskVerdict | null
  /**
   * The `prompt` argument of `create_automation` / `create_work_task` — the
   * instruction the automation or board task will actually run. `null` for every
   * other tool.
   *
   * Surfaced because these two tools CREATE something persistent, and the prompt
   * is the one argument worth auditing: the companion's `render_authoring_result`
   * reports back id / title / folder / agent / schedule but never echoes it, so
   * without this it would be visible nowhere in the UI — a regression against the
   * generic tool shell this card replaced, which dumped every argument.
   */
  prompt: string | null
  /**
   * `create_work_task`'s `attachments` — the file paths handed to the task
   * (images are stored in it, other files referenced). Empty for every other
   * tool and when none were passed. Surfaced like `prompt`: the result only
   * reports how many were attached, never which.
   */
  attachments: string[]
  /**
   * `resume_delegation`'s optional `reason` argument — why the run was being
   * revived. `null` for every other tool and when the LLM omitted it.
   *
   * Surfaced for the same reason as `prompt` above: it is the only free-form
   * text a resume carries, it is injected into the child's continuation
   * prompt, and nothing echoes it back in the result — so without this it
   * would be visible nowhere.
   */
  reason: string | null
  /**
   * `send_to_session` 用的是排队、插话还是打断（#1730）。别的工具、参数还没到
   * 或者不认识的取值都是 `null`。
   */
  sendMode: DispatchSendMode | null
  /**
   * `answer_session_prompt` 的 `user_authorization`：用户授权代答时说的原话
   * （#1730）。和 `prompt` 一样只在参数里有，结果里不回显，所以展开面板里给出来。
   * 别的工具是 `null`。
   */
  authorization: string | null
  /**
   * `watch_sessions` 这次要往巡检名单里加几个、移出几个会话（#1910），按参数
   * 里认得出的会话编号数。别的工具、参数还没到时是 `null`。
   */
  watchCounts: { added: number; removed: number } | null
  /**
   * `answer_session_prompt` 答成了时，从结构化结果里读出来的那一次代答（#3164）。
   * 读到了 `resultText` 就是 `null`：伴生进程的文字是写给智能体看的英文加一段
   * JSON，卡片上改由它拼一句中文。别的工具、还在跑、失败、读不出来时是 `null`。
   */
  answered: DispatchAnswered | null
  /**
   * `get_pending_prompt` 查到的结果（#3164），用法同 `answered`。
   */
  pending: DispatchPending | null
  /**
   * `task_progress` / `task_complete` only: the ack, read from whichever half
   * of the result the host kept. `null` for every other tool, while the call is
   * in flight, for a failed call, and when the result is not an ack at all —
   * which `resultText` then carries verbatim.
   */
  ack: TaskReportAck | null
  /**
   * The result text, envelopes peeled. `null` while the call is in flight, and
   * when the result was an ack: that is `ack`'s to state, because what Claude
   * Code and Codex persist is the bare `{"recorded":true}`.
   */
  resultText: string | null
  status: "running" | "ok" | "err"
}

/** 调度员代答、查看待回答时卡着的是哪种卡。 */
export type DispatchPromptKind = "permission" | "question" | "plan"

/** `answer_session_prompt` 答成了（`AnsweredPrompt`，dispatch_answer.rs）。 */
export interface DispatchAnswered {
  kind: DispatchPromptKind
  /**
   * 答了什么。权限请求只留选项名：后端给的是「选项名 (option_id)」，
   * Claude Code 的 option_id 是一串 UUID，给人看没有意义。
   */
  answer: string
  /** 调度员问的那个会话。 */
  sessionId: string
  /** 卡真正在的会话（子会话卡着时是子会话）。 */
  promptSessionId: string
}

/** `get_pending_prompt` 的结果（`PendingReport`，dispatch_answer.rs）。 */
export interface DispatchPending {
  /** `false`：会话没在等用户。 */
  waiting: boolean
  /** 卡着的是哪种卡；没在等时是 `null`。 */
  kind: DispatchPromptKind | null
  sessionId: string
  /** 卡真正在的会话；没在等时是 `null`。 */
  promptSessionId: string | null
  /** 「允许调度员代答」开没开。 */
  answerAllowed: boolean
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function str(obj: Record<string, unknown>, key: string): string | null {
  const value = obj[key]
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

/** 会话编号：伴生进程既认 JSON 数字也认数字字符串（有的宿主把整数参数转成字符串）。 */
function sessionIdOf(args: Record<string, unknown>): string | null {
  const raw = args.session_id ?? args.sessionId
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw)
  if (typeof raw === "string" && raw.trim()) return raw.trim()
  return null
}

/** 会话编号列表（`watch_sessions` 的 `add` / `remove`）：数字和数字字符串都认，
 *  别的丢掉。不是数组时当空列表。 */
function sessionIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((id) =>
      typeof id === "number" && Number.isFinite(id)
        ? String(id)
        : typeof id === "string" && id.trim()
          ? id.trim()
          : null
    )
    .filter((id): id is string => id !== null)
}

/** `create_work_task`'s `attachments`, read the way the companion reads them:
 *  an array of paths or a lone path, blanks dropped and repeats collapsed. */
function attachmentPaths(obj: Record<string, unknown>): string[] {
  const value = obj.attachments
  const items = Array.isArray(value) ? value : [value]
  const paths: string[] = []
  for (const item of items) {
    if (typeof item !== "string") continue
    const path = item.trim()
    if (path && !paths.includes(path)) paths.push(path)
  }
  return paths
}

// Same wrapper keys `delegation-card.ts` peels — JSON-RPC/MCP relays pack a
// call as `{name, arguments}` or `{params: {…}}`, Cursor as
// `{providerIdentifier, toolName, args}`, and some agents stash the payload
// under a generic `input`/`payload` key.
const ARGS_WRAPPER_KEYS = [
  "arguments",
  "input",
  "params",
  "payload",
  "_meta",
  "args",
] as const

/**
 * Walk to the object that actually carries this tool's arguments, peeling any
 * host wrapping (and one layer of double-encoding). `hasFields` positively
 * identifies the destination, so a wrapper key that happens to hold something
 * else is skipped rather than mistaken for the payload.
 *
 * DEEPEST match wins: a wrapper is descended BEFORE the current object is
 * accepted. That ordering matters because `create_automation`'s own `name`
 * argument collides with the `name` of the very `{name, arguments}` relay
 * envelope this walker exists to peel — accepting the outer object first would
 * label the card with the TOOL's name ("Creating automation
 * mcp__codeg-mcp__create_automation") instead of the automation's. Safe for all
 * five tools because none of their schemas
 * (`src-tauri/src/acp/delegation/tool_schema.json`) has an argument named after
 * a wrapper key, so a descent can only ever reach a real payload.
 */
function findArgs(
  value: unknown,
  hasFields: (obj: Record<string, unknown>) => boolean,
  depth = 0
): Record<string, unknown> | null {
  if (depth > 4 || value === null || value === undefined) return null
  if (typeof value === "string") {
    try {
      return findArgs(JSON.parse(value), hasFields, depth + 1)
    } catch {
      return null
    }
  }
  const obj = asRecord(value)
  if (!obj) return null
  for (const key of ARGS_WRAPPER_KEYS) {
    if (obj[key] === undefined) continue
    const found = findArgs(obj[key], hasFields, depth + 1)
    if (found) return found
  }
  return hasFields(obj) ? obj : null
}

function parseArgs(
  raw: string | null | undefined,
  hasFields: (obj: Record<string, unknown>) => boolean
): Record<string, unknown> | null {
  if (!raw || typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    return findArgs(JSON.parse(trimmed), hasFields)
  } catch {
    return null
  }
}

/** Which argument each tool's row is about, and how to recognize its payload. */
const ARG_SPECS: Record<
  CodegMcpWorkbenchTool,
  {
    /** Keys that identify the arguments object (any one present is enough). */
    fields: readonly string[]
    /** The value the collapsed row states, read from that object. */
    detail: (args: Record<string, unknown>) => string | null
  }
> = {
  get_session_info: {
    fields: ["session_id", "sessionId"],
    // The companion accepts a JSON number OR a numeric string (some hosts
    // stringify integer args), so both have to render.
    detail: sessionIdOf,
  },
  list_sessions: {
    // 每个参数都是可选的，不带参数的调用（`{}`）也要认得出：detail 为空时
    // 卡片显示「列出会话」，带 project / query 时把它们接在后面。
    fields: ["project", "query", "state", "limit", "updated_within_days"],
    detail: (args) => {
      const parts = [str(args, "project"), str(args, "query")].filter(
        (part): part is string => part !== null
      )
      return parts.length > 0 ? parts.join(" · ") : null
    },
  },
  list_projects: {
    // 不带参数，卡片上只有工具名。
    fields: [],
    detail: () => null,
  },
  // 调度员（#1730）：卡片上写开在哪个项目、发给哪个会话、等哪几个会话。
  start_session: {
    fields: ["project", "prompt"],
    detail: (args) => str(args, "project"),
  },
  send_to_session: {
    fields: ["session_id", "sessionId", "text", "mode"],
    detail: (args) => {
      const id = sessionIdOf(args)
      return id ? `#${id}` : null
    },
  },
  wait_sessions: {
    fields: ["session_ids", "wait_ms"],
    detail: (args) => {
      const ids = Array.isArray(args.session_ids) ? args.session_ids : []
      const shown = ids
        .map((id) =>
          typeof id === "number" && Number.isFinite(id)
            ? String(id)
            : typeof id === "string" && id.trim()
              ? id.trim()
              : null
        )
        .filter((id): id is string => id !== null)
        .map((id) => `#${id}`)
      return shown.length > 0 ? shown.join(", ") : null
    },
  },
  get_pending_prompt: {
    fields: ["session_id", "sessionId"],
    detail: (args) => {
      const id = sessionIdOf(args)
      return id ? `#${id}` : null
    },
  },
  answer_session_prompt: {
    fields: ["session_id", "sessionId", "prompt_id", "user_authorization"],
    detail: (args) => {
      const id = sessionIdOf(args)
      return id ? `#${id}` : null
    },
  },
  get_project_memory: {
    fields: ["project"],
    detail: (args) => str(args, "project"),
  },
  // #1910：加几个、移出几个由 `watchCounts` 给，这里没有单独要写的参数。
  watch_sessions: {
    fields: ["add", "remove"],
    detail: () => null,
  },
  task_progress: {
    fields: ["message"],
    detail: (args) => str(args, "message"),
  },
  task_complete: {
    // `summary` alone identifies the payload too: a `blocked` call may carry
    // only the explanation once the verdict has been read off separately.
    fields: ["verdict", "summary"],
    detail: (args) => str(args, "summary"),
  },
  create_automation: {
    fields: ["name", "cron", "prompt"],
    detail: (args) => str(args, "name"),
  },
  create_work_task: {
    fields: ["title", "prompt"],
    detail: (args) => str(args, "title"),
  },
  resume_delegation: {
    // `task_id` alone identifies the payload; the optional `reason` never
    // appears without it.
    fields: ["task_id"],
    detail: (args) => str(args, "task_id"),
  },
}

/**
 * The `task_id` argument of a `resume_delegation` call — the handle everything
 * about a resumed sub-agent is resolved by (its own tool_call_id is never a
 * delegation binding key). Exported for callers that need only this and not the
 * whole model, notably `collectDelegationSources`.
 */
export function parseResumeTaskId(
  input: string | null | undefined
): string | null {
  const args = parseArgs(input, (obj) => obj.task_id !== undefined)
  return args ? str(args, "task_id") : null
}

function parseVerdict(
  args: Record<string, unknown> | null
): TaskVerdict | null {
  const raw = args ? str(args, "verdict") : null
  return raw === "success" || raw === "needs_review" || raw === "blocked"
    ? raw
    : null
}

/** Whether `obj` is already a shape we can read a result out of. Stops the
 *  host-envelope peel at a `CallToolResult` that itself owns a `result` key. */
function isResolvableResult(obj: Record<string, unknown>): boolean {
  return Array.isArray(obj.content) || asRecord(obj.structuredContent) !== null
}

/**
 * The human-readable result text.
 *
 * Every one of these tools returns its message as `content[0].text` (the
 * companion's `render_*` helpers), so that is the preferred read; the
 * `structuredContent.note` fallback covers a host that forwarded only the
 * structured half. A result that never parses as JSON is the plain text itself
 * — which is exactly what claude-agent-acp hands over.
 */
function parseResultText(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    // Not JSON. It may still be Codex's `"Wall time:…\nOutput:\n<json>"` wrap
    // around one — try the embedded scanner before settling for the raw text.
    const embedded = extractEmbeddedJsonObject(trimmed)
    return embedded ? (readResultObject(embedded) ?? trimmed) : trimmed
  }
  // Some hosts re-stringify the result exactly as they do arguments; unwrap one
  // layer of JSON-of-JSON before giving up on the structured read.
  if (typeof parsed === "string") return parseResultText(parsed)
  const obj = asRecord(parsed)
  if (!obj) return trimmed
  return readResultObject(obj) ?? trimmed
}

function readResultObject(obj: Record<string, unknown>): string | null {
  const { obj: result, hostError } = peelMcpResultEnvelope(
    obj,
    isResolvableResult
  )
  if (hostError) return hostError
  if (Array.isArray(result.content)) {
    const first = asRecord(result.content[0])
    const text = first ? str(first, "text") : null
    if (text) return text
  }
  const structured = asRecord(result.structuredContent)
  if (structured) {
    const note = str(structured, "note")
    if (note) return note
  }
  return null
}

/**
 * The texts `render_task_ack` (companion.rs) puts in `content` when the ack has
 * no note — all a host that keeps only that half (OpenCode) leaves behind.
 */
const ACK_TEXT_RECORDED = "Recorded."
const ACK_TEXT_NOT_RECORDED = "Not recorded."

function ackFrom(obj: Record<string, unknown>): TaskReportAck | null {
  return typeof obj.recorded === "boolean"
    ? { recorded: obj.recorded, note: str(obj, "note") }
    : null
}

/**
 * Read a task report's ack out of a raw result, whatever the host wrapped it in:
 * the bare structured `{"recorded":true}` (what Claude Code and Codex persist,
 * since they show the model only `structuredContent`), the full MCP
 * `CallToolResult`, a host `{result, error}` / `{Ok}` envelope, Codex's
 * `"Wall time:…\nOutput:\n<json>"` wrap, JSON-of-JSON, a bare content-block
 * array, or the companion's own `content` text.
 *
 * Positive identification only. A note-bearing plain-text result (OpenCode's
 * half of a refusal) is indistinguishable from any other text, so it returns
 * `null` and the caller shows it verbatim — never mislabelled as an ack.
 */
function readTaskAck(value: unknown, depth = 0): TaskReportAck | null {
  if (depth > 4 || value === null || value === undefined) return null
  if (typeof value === "string") {
    const text = value.trim()
    if (!text) return null
    if (text === ACK_TEXT_RECORDED) return { recorded: true, note: null }
    if (text === ACK_TEXT_NOT_RECORDED) return { recorded: false, note: null }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      const embedded = extractEmbeddedJsonObject(text)
      return embedded ? readTaskAck(embedded, depth + 1) : null
    }
    return readTaskAck(parsed, depth + 1)
  }
  if (Array.isArray(value)) {
    const first = asRecord(value[0])
    return first ? readTaskAck(first.text, depth + 1) : null
  }
  const obj = asRecord(value)
  if (!obj) return null
  const direct = ackFrom(obj)
  if (direct) return direct
  const { obj: result, hostError } = peelMcpResultEnvelope(
    obj,
    isResolvableResult
  )
  // A failed host call carries an error string, not an ack.
  if (hostError) return null
  const structured = asRecord(result.structuredContent)
  const fromStructured = structured ? ackFrom(structured) : null
  if (fromStructured) return fromStructured
  return Array.isArray(result.content)
    ? readTaskAck(result.content, depth + 1)
    : null
}

/**
 * 在工具结果里找调度员工具的结构化结果，不管宿主把它包成什么样：完整的
 * `CallToolResult`（`structuredContent` 是 `{ok, text, result}`）、只剩
 * `structuredContent`、宿主的 `{result, error}` 信封、Codex 的
 * `"Wall time:…\nOutput:\n<json>"`、JSON 套 JSON、内容块数组，或者只剩
 * `content` 文字（OpenCode）——那段文字是英文说明后面换行接结果的 JSON。
 *
 * `accept` 认出要找的那个对象，认不出时返回 `null`，交给 `resultText` 原样显示。
 */
function findDispatchResult(
  value: unknown,
  accept: (obj: Record<string, unknown>) => boolean,
  depth = 0
): Record<string, unknown> | null {
  if (depth > 6 || value === null || value === undefined) return null
  if (typeof value === "string") {
    const text = value.trim()
    if (!text) return null
    try {
      return findDispatchResult(JSON.parse(text), accept, depth + 1)
    } catch {
      // 不是整段 JSON：结果的 JSON 接在某一行的开头（伴生进程的说明文字后面，
      // 或者 Codex 的 "Output:" 后面）。说明文字里也可能有「{」，所以只试行首的。
      for (let i = text.indexOf("{"); i >= 0; i = text.indexOf("{", i + 1)) {
        if (i > 0 && text[i - 1] !== "\n") continue
        const embedded = extractEmbeddedJsonObject(text.slice(i))
        const found = embedded
          ? findDispatchResult(embedded, accept, depth + 1)
          : null
        if (found) return found
      }
      return null
    }
  }
  if (Array.isArray(value)) {
    const first = asRecord(value[0])
    return first ? findDispatchResult(first.text, accept, depth + 1) : null
  }
  const obj = asRecord(value)
  if (!obj) return null
  if (accept(obj)) return obj
  // `{ok, text, result}`（伴生进程的 structuredContent）或宿主的 `{result, error}`。
  const inner = asRecord(obj.result)
  if (inner) {
    const found = findDispatchResult(inner, accept, depth + 1)
    if (found) return found
  }
  const structured = asRecord(obj.structuredContent)
  if (structured) {
    const found = findDispatchResult(structured, accept, depth + 1)
    if (found) return found
  }
  if (typeof obj.Ok === "object") {
    const found = findDispatchResult(obj.Ok, accept, depth + 1)
    if (found) return found
  }
  return Array.isArray(obj.content)
    ? findDispatchResult(obj.content, accept, depth + 1)
    : null
}

/** 结果里的会话编号：数字或数字字符串。 */
function idOf(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  if (typeof value === "string" && value.trim()) return value.trim()
  return null
}

function promptKindOf(value: unknown): DispatchPromptKind | null {
  return value === "permission" || value === "question" || value === "plan"
    ? value
    : null
}

/** `answer_session_prompt` 的结构化结果。 */
function readAnswered(
  output: string | null | undefined
): DispatchAnswered | null {
  const obj = findDispatchResult(
    output,
    (o) => o.status === "answered" && promptKindOf(o.kind) !== null
  )
  if (!obj) return null
  const kind = promptKindOf(obj.kind)
  const sessionId = idOf(obj.session_id)
  const raw = typeof obj.answer === "string" ? obj.answer.trim() : ""
  if (!kind || !sessionId || !raw) return null
  // 权限请求的摘要是「选项名 (option_id)」，去掉后面的编号。
  const answer =
    kind === "permission" ? raw.replace(/\s*\([^()]*\)$/, "") || raw : raw
  return {
    kind,
    answer,
    sessionId,
    promptSessionId: idOf(obj.prompt_session_id) ?? sessionId,
  }
}

/** `get_pending_prompt` 的结构化结果。 */
function readPending(
  output: string | null | undefined
): DispatchPending | null {
  const obj = findDispatchResult(
    output,
    (o) =>
      (o.status === "waiting" || o.status === "none") &&
      idOf(o.session_id) !== null &&
      typeof o.answer_allowed === "boolean"
  )
  if (!obj) return null
  const sessionId = idOf(obj.session_id)
  if (!sessionId) return null
  const waiting = obj.status === "waiting"
  // 计划审批有时是一张权限卡（Claude Code 的 ExitPlanMode），按计划说。
  const kind = !waiting
    ? null
    : obj.kind === "permission" && obj.plan_approval === true
      ? "plan"
      : promptKindOf(obj.kind)
  return {
    waiting,
    kind,
    sessionId,
    promptSessionId: waiting
      ? (idOf(obj.prompt_session_id) ?? sessionId)
      : null,
    answerAllowed: obj.answer_allowed === true,
  }
}

/** `send_to_session` 的 `mode`，不认识的取值当作没有。 */
function sendModeOf(args: Record<string, unknown>): DispatchSendMode | null {
  const mode = str(args, "mode")?.toLowerCase()
  return SEND_MODES.find((m) => m === mode) ?? null
}

/**
 * Resolve everything `CodegMcpToolCard` renders from a tool call's raw input,
 * raw output and lifecycle state.
 *
 * `errorText` (or an `output-error` state) always wins the status: these tools
 * report soft refusals — a disabled feature, an unresolvable folder, a report
 * with no work task to attribute it to — as ordinary `isError: false` text, so
 * an `err` badge really does mean the call itself failed.
 */
export function parseCodegMcpToolCall(params: {
  tool: CodegMcpWorkbenchTool
  input?: string | null
  output?: string | null
  errorText?: string | null
  state?: ToolCallState
}): CodegMcpToolModel {
  const spec = ARG_SPECS[params.tool]
  const args = parseArgs(params.input, (obj) =>
    spec.fields.some((field) => obj[field] !== undefined)
  )
  const isError = !!params.errorText?.trim() || params.state === "output-error"

  const authoring =
    params.tool === "create_automation" || params.tool === "create_work_task"
  const reporting =
    params.tool === "task_progress" || params.tool === "task_complete"
  const ack = reporting && !isError ? readTaskAck(params.output) : null
  const answered =
    params.tool === "answer_session_prompt" && !isError
      ? readAnswered(params.output)
      : null
  const pending =
    params.tool === "get_pending_prompt" && !isError
      ? readPending(params.output)
      : null
  const resultText =
    ack || answered || pending ? null : parseResultText(params.output)

  return {
    detail: args ? spec.detail(args) : null,
    verdict: params.tool === "task_complete" ? parseVerdict(args) : null,
    prompt: !args
      ? null
      : authoring || params.tool === "start_session"
        ? str(args, "prompt")
        : params.tool === "send_to_session"
          ? str(args, "text")
          : null,
    attachments:
      params.tool === "create_work_task" && args ? attachmentPaths(args) : [],
    reason:
      params.tool === "resume_delegation" && args ? str(args, "reason") : null,
    sendMode:
      params.tool === "send_to_session" && args ? sendModeOf(args) : null,
    authorization:
      params.tool === "answer_session_prompt" && args
        ? str(args, "user_authorization")
        : null,
    watchCounts:
      params.tool === "watch_sessions" && args
        ? {
            added: sessionIdList(args.add).length,
            removed: sessionIdList(args.remove).length,
          }
        : null,
    answered,
    pending,
    ack,
    resultText: isError ? (params.errorText?.trim() ?? resultText) : resultText,
    status: isError
      ? "err"
      : params.state === "input-available" || params.state === "input-streaming"
        ? "running"
        : "ok",
  }
}
