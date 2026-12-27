/** The built-in agents codeg ships hand-written support for. */
export type BuiltinAgentType =
  | "claude_code"
  | "codex"
  | "open_code"
  | "gemini"
  | "open_claw"
  | "cline"
  | "hermes"
  | "code_buddy"
  | "kimi_code"
  | "minimax_code"
  | "pi"
  | "grok"
  | "cursor"
  | "deepseek"
  | "qoder"
  | "antigravity"
  | "kiro"
  | "zcode"
  | "trae"
  | "command_code"

/**
 * Which agent backs a conversation.
 *
 * Open-ended on purpose: besides the built-ins, a user can register any ACP
 * agent, which arrives as `custom:<registry-id>` (mirrors Rust's
 * `AgentType::Custom`). The `(string & {})` arm keeps editor autocomplete for
 * the built-ins while accepting those ids.
 *
 * Never index a `Record` with this directly — use `getAgentLabel` /
 * `getAgentColor`, which fall back for custom agents.
 */
export type AgentType = BuiltinAgentType | (string & {})

/** Wire prefix marking a custom (user-registered) ACP agent. */
export const CUSTOM_AGENT_PREFIX = "custom:"

/** True for a user-registered ACP agent. */
export function isCustomAgentType(agentType: AgentType): boolean {
  return agentType.startsWith(CUSTOM_AGENT_PREFIX)
}

/** The registry id behind `custom:<id>`, or `null` for a built-in. */
export function customAgentId(agentType: AgentType): string | null {
  return isCustomAgentType(agentType)
    ? agentType.slice(CUSTOM_AGENT_PREFIX.length)
    : null
}

export type AppErrorCode =
  | "invalid_input"
  | "configuration_missing"
  | "configuration_invalid"
  | "not_found"
  | "not_a_git_repository"
  | "already_exists"
  | "permission_denied"
  | "dependency_missing"
  | "network_error"
  | "authentication_failed"
  | "database_error"
  | "io_error"
  | "external_command_failed"
  | "window_operation_failed"
  | "task_execution_failed"
  | "turn_in_progress"
  | (string & {})

export interface AppCommandError {
  code: AppErrorCode
  message: string
  detail?: string | null
  /** Optional dotted i18n key used to render a localized message. */
  i18n_key?: string | null
  /** Optional named parameters substituted into the localized template. */
  i18n_params?: Record<string, string> | null
}

export interface RemoteWorkspaceHeader {
  name: string
  value: string
}

export interface RemoteWorkspaceConnection {
  id: number
  name: string
  base_url: string
  token: string
  headers: RemoteWorkspaceHeader[]
  sort_order: number
  created_at: string
  updated_at: string
  /** 令牌在系统钥匙串里、这次没读出来（弹框被拒绝等），token 为空 */
  token_unreadable?: boolean
}

export interface RemoteWorkspaceConnectionInput {
  name: string
  baseUrl: string
  token: string
  headers: RemoteWorkspaceHeader[]
}

export interface ConversationSummary {
  id: string
  agent_type: AgentType
  folder_path: string | null
  folder_name: string | null
  title: string | null
  started_at: string
  ended_at: string | null
  message_count: number
  model: string | null
  git_branch: string | null
}

export type MessageRole = "user" | "assistant" | "system" | "tool"

export interface AgentToolCall {
  tool_name: string
  input_preview?: string | null
  output_preview?: string | null
  is_error: boolean
}

export interface AgentExecutionStats {
  agent_type?: string | null
  status?: string | null
  total_duration_ms?: number | null
  total_tokens?: number | null
  total_tool_use_count?: number | null
  read_count?: number | null
  search_count?: number | null
  bash_count?: number | null
  edit_file_count?: number | null
  lines_added?: number | null
  lines_removed?: number | null
  other_tool_count?: number | null
  tool_calls?: AgentToolCall[]
  /** The child's thinking/text/tool activity in arrival order, from the same
   *  transcript pass that produced `tool_calls` (Rust mirror:
   *  `AgentExecutionStats.timeline`; a `tool_call` entry's `childIndex`
   *  anchors into `tool_calls` at the same ordinal). Lets the settled card
   *  replay the child's mixed timeline when the live transcript is gone. */
  timeline?: AgentTranscriptEntry[]
  /** What the child's task file filed as its outcome (Qoder): for a
   *  `status: "completed"` run, its final report, recovered after the parent
   *  turn died before the async result was delivered (the card's tool_result
   *  is then an error); other statuses file an error message or a
   *  placeholder. Rendered ONLY on an errored card whose `status` is
   *  `completed` — a normally completed async child delivered its result via
   *  the notification turn, so this field stays invisible there (display
   *  policy lives in the card, parsers attach it blindly). */
  recovered_result?: string
  /** The child's own session id, when the sub-agent ran as a standalone session
   *  on disk instead of as chunks folded into the parent (Grok: every
   *  `spawn_subagent` child). Drives the Agent card's "open the sub-agent's
   *  session" action — `getConversation` resolves it even though the session is
   *  hidden from the sidebar. Absent for every other agent. */
  child_session_id?: string | null
}

/**
 * One entry of a subagent transcript. Two data sources share this shape: the
 * LIVE channel (a running capsule's stream; entries arrive pre-merged — the
 * reducer/backend split blocks only at kind/attribution boundaries, so
 * consecutive same-kind chunks of one subagent are a single growing entry)
 * and history (`AgentExecutionStats.timeline`, parsed from the child's own
 * JSONL by the Rust parsers — one entry per thinking/text/tool block, in
 * arrival order).
 */
export type AgentTranscriptEntry =
  | { type: "text" | "thinking"; text: string }
  | {
      /**
       * A marker into the mixed timeline: the child's OWN tool call, keeping
       * its chronological position among the prose around it. `childIndex` is
       * the call's ordinal among this parent's children — `agent_stats.
       * tool_calls` carries no ids, and both lists are appended in the same
       * arrival pass, so the ordinal is exact.
       */
      type: "tool_call"
      childIndex: number
    }

/**
 * Image payload shared across `ContentBlock::Image` /
 * `ContentBlock::ImageGeneration` / ACP wire `ToolCallImageInfo`. Mirror of
 * Rust `models::message::ImageData`.
 */
export interface ImageData {
  data: string
  mime_type: string
  uri?: string | null
  /**
   * 按需加载（请求带 `imagesByRef: true`，#1815）时大图的编号：这时 `data`
   * 是空字符串，要用 `getConversationImage` 按编号取。老服务器、小图没有它。
   */
  image_id?: string
  /** 和 `image_id` 一起出现：图片解码后的字节数。 */
  byte_len?: number
  /**
   * 前端自己标的（服务器不给）：只带编号的图是哪个会话的，按需取图时用
   * （`stampImageSource`，#1815）。
   */
  conversation_id?: number
}

export type ContentBlock =
  | { type: "text"; text: string }
  | {
      type: "image"
      data: string
      mime_type: string
      uri?: string | null
      /** 见 `ImageData.image_id`（#1815）。 */
      image_id?: string
      /** 见 `ImageData.byte_len`（#1815）。 */
      byte_len?: number
      /** 见 `ImageData.conversation_id`（#1815）。 */
      conversation_id?: number
    }
  | {
      /**
       * codex-acp v0.14+ image generation. Distinct from `image` because
       * codex-acp positions image generation as a first-class
       * `ToolCall(title="Image generation")` carrying revised_prompt + image.
       * Rendered with the dedicated `<GeneratedImagesBlock>` component, not
       * mixed with regular tool-call cards.
       *
       * Singular `image` (not array): codex-acp emits exactly one image per
       * `ToolCall`. Multi-image turns produce N separate ToolCalls. `null`
       * during the in-flight placeholder window between
       * `ImageGenerationBegin` and `ImageGenerationEnd`.
       *
       * `status` mirrors the underlying ToolCallStatus during live streaming
       * so the renderer can distinguish in-flight vs. failed when no image
       * arrives. Absent on Rust-emitted blocks (JSONL replay only emits
       * blocks with a present image, so absence is treated as success).
       */
      type: "image_generation"
      revised_prompt?: string | null
      image?: ImageData | null
      status?: ToolCallStatus | null
      /** Real tool/page name when this card is not Codex image generation. */
      label?: string | null
    }
  | {
      type: "tool_use"
      tool_use_id: string | null
      tool_name: string
      input_preview: string | null
      /**
       * ACP tool-call status when known. Live and promoted turns forward it
       * from `ToolCallInfo.status` in `buildStreamingTurnsFromLiveMessage`;
       * DB-persisted rows omit it (`undefined`). Lets the render layer tell a
       * still-unsettled orphan (interrupted/retried arg-less call promoted into
       * `localTurns`) from a completed no-op. See `dropEmptyInFlightToolCalls`.
       */
      status?: string | null
      /**
       * ACP extensibility metadata for this tool call. Opaque pass-through
       * — both the live snapshot (`ToolCallState.meta`) and the persisted
       * message-row variant carry the same shape. Delegation writes
       * `meta["codeg.delegation"] = { status, child_connection_id,
       * child_conversation_id, error_code? }` here.
       */
      meta?: Record<string, unknown> | null
      /** 在跑的调用开始的时刻（本机时钟的毫秒），中途打开会话时从快照得到
       *  （`ToolCallInfo.started_at_ms`）；只在实时的轮次里有（#3245）。 */
      started_at_ms?: number
    }
  | {
      type: "tool_result"
      tool_use_id: string | null
      output_preview: string | null
      is_error: boolean
      agent_stats?: AgentExecutionStats | null
      /**
       * Images returned in a tool result (e.g. Claude Code's `Read` of a
       * PNG/JPEG, or a multi-page PDF read returning one image per page).
       * Mirror of Rust `ContentBlock::ToolResult.images`. The adapter renders
       * these in-position as `generated-image` cards so the historical (JSONL
       * replay) path matches the live ACP stream — which surfaces the same
       * bytes via `ToolCallInfo.images` and an `image_generation` block.
       * Absent/empty for the common text-only tool result.
       */
      images?: ImageData[] | null
      /**
       * The exit code of a command call's process, when the transcript keeps
       * it as a field (pi, Cursor, Antigravity). Mirror of Rust
       * `ContentBlock::ToolResult.exit_code`; absent means unknown, and the
       * code is read from the output text instead.
       */
      exit_code?: number | null
      /**
       * LIVE-stream data: the in-flight transcript of a native subagent —
       * a marker per child tool call, plus (Claude Code only) the text/
       * thinking chunks attributed to this Agent tool call via
       * `_meta.claudeCode.parentToolUseId` (claude-agent-acp ≥0.63) —
       * rendered inside the live Agent capsule. Still attached at settle so
       * the finished card keeps the interleaved order it showed live; once
       * history reloads from disk, the parsed `agent_stats.timeline` takes
       * over as the card's timeline source.
       */
      agent_transcript?: AgentTranscriptEntry[] | null
    }
  | { type: "thinking"; text: string }
  /**
   * The turn FAILED, in the agent's own words. Mirror of Rust
   * `ContentBlock::TurnError`: a parser puts it alone in a `system` turn
   * closing the round, and the live stream does the same with the failure the
   * adapter reported (`buildStreamingTurnsFromLiveMessage`). Drawn as one muted
   * line, never as a reply.
   *
   * Cowork 加的（#1120）：`kind` 是哪一类失败（见 `TurnErrorKind`），界面据此
   * 换成本地化的说明和按钮；多数失败没有。
   */
  | { type: "turn_error"; message: string; kind?: TurnErrorKind | null }
  /**
   * Frontend-only, LIVE-stream synthetic block. It is NEVER persisted and
   * NEVER emitted by the Rust JSONL parsers — the persisted plan path is a
   * `TodoWrite` tool_use block. It exists purely so a live plan can survive
   * `buildStreamingTurnsFromLiveMessage` → `adaptContentBlock` without being
   * down-converted into a `thinking`/reasoning block. Mirrors the reducer's
   * `LiveContentBlock` plan variant in `acp-connections-context.tsx` (NOT the
   * `kind`-tagged snapshot type lower in this file). Because it is live-only,
   * persistence/export switches over `ContentBlock` never receive it.
   */
  | { type: "plan"; entries: PlanEntryInfo[] }

export type TurnRole = "user" | "assistant" | "system"

export interface TurnUsage {
  input_tokens: number
  output_tokens: number
  cache_creation_input_tokens: number
  cache_read_input_tokens: number
}

export interface SessionStats {
  total_usage: TurnUsage | null
  total_tokens?: number | null
  total_duration_ms: number
  context_window_used_tokens?: number | null
  context_window_max_tokens?: number | null
  context_window_usage_percent?: number | null
}

export interface MessageTurn {
  id: string
  role: TurnRole
  blocks: ContentBlock[]
  timestamp: string
  usage?: TurnUsage | null
  duration_ms?: number | null
  model?: string | null
  /** Wall-clock completion time (ISO). Each Rust parser sets this to its
   * own end-marker (e.g. OpenCode's `time.completed`, or just the event-log
   * `timestamp` for agents that log post-generation). Notably this is NOT
   * `timestamp + duration_ms` — those two fields encode unrelated spans in
   * most parsers. */
  completed_at?: string | null
  /** The id the AGENT knows this turn's message by, when codeg can name it the
   * same way the agent does — `id` above is positional (`turn-3`) and names
   * nothing an agent could look up.
   *
   * Present only where the turn can be a fork point ("fork from here"), which
   * includes Codex, Claude and DeepSeek assistant turns. A transcript without
   * an id can still fork by a content fingerprint, resolved in the backend, so
   * never gate the fork affordance on this. */
  agent_message_id?: string | null
  /** CLIENT-ONLY, never on the wire. The id the PARSER gave this turn.
   *
   * A turn produced in the current session is named
   * `live-<conversationId>-<liveMessageId>` by `buildStreamingTurnsFromLiveMessage`
   * and keeps that name after it settles into `localTurns`. The backend has
   * never heard of it — it resolves turns against a fresh parse, whose turns are
   * `turn-N` — so asking the backend to act on "this turn" by its live id
   * silently finds nothing. "Fork from here" hit exactly that: it degraded to a
   * tail fork, and the forked session came out identical to its parent.
   *
   * Backfilled by the post-turn reparse (`computeTurnMetadataPatches`), which
   * already aligns parsed turns onto local ones to fill in usage/duration.
   * Absent on turns that came from the parser to begin with — those already ARE
   * `turn-N` — so read it as `turn.source_turn_id ?? turn.id`. */
  source_turn_id?: string | null
}

export interface ConversationDetail {
  summary: ConversationSummary
  turns: MessageTurn[]
  session_stats?: SessionStats | null
  /**
   * Byte length of the source transcript this parse consumed (Claude only;
   * absent elsewhere). Retires background-overlay turns whose
   * `background_activity` watermark it has caught up to — see
   * `BackgroundOverlayEntry` in the conversation runtime store.
   */
  transcript_watermark?: number | null
}

export interface FolderInfo {
  path: string
  name: string
  agent_types: AgentType[]
  conversation_count: number
}

export interface AgentConversationCount {
  agent_type: AgentType
  conversation_count: number
}

export interface AgentStats {
  total_conversations: number
  total_messages: number
  by_agent: AgentConversationCount[]
}

export interface SidebarData {
  folders: FolderInfo[]
  stats: AgentStats
}

export interface FolderHistoryEntry {
  id: number
  path: string
  name: string
  last_opened_at: string
}

export interface FolderDetail {
  id: number
  name: string
  path: string
  git_branch: string | null
  default_agent_type: AgentType | null
  last_opened_at: string
  sort_order: number
  color: string
  /**
   * Root folder this one was created under (worktree folders only); null for
   * top-level folders. Flattened — a worktree of a worktree still points at the
   * original root. Drives the sidebar merge and worktree-branch detection.
   */
  parent_id: number | null
  /**
   * Folder classification. `chat` folders back folderless chat-mode
   * conversations: kept in `allFolders` so cwd / active-folder resolve, but
   * hidden from user-facing folder lists; their conversations route to the
   * sidebar "Chat" group and folder-bound chrome is hidden while one is active.
   */
  kind: FolderKind
  /**
   * User-supplied display alias, or null when unset. When present, the sidebar
   * folder header and conversation header render `alias [name]`
   * (see `formatFolderLabelWithAlias`). Display-only — never used for the
   * folder's real `path`/`id`.
   */
  alias: string | null
  /**
   * Sidebar folder group this folder sits in, or null for top level. Purely a
   * sidebar-organisation concept: never consulted for cwd, agent or
   * conversation resolution. Always null on worktree children — they follow
   * their repo, which is what carries the whole family into a group.
   *
   * May name a group that no longer exists (deleted in another window between
   * this snapshot and the group list's); `buildSidebarLayout` falls such a
   * folder back to the top level rather than hiding it.
   */
  group_id: number | null
}

/**
 * A sidebar folder group: a named, optionally colored band that holds folders.
 * Groups never nest and never hold conversations directly.
 *
 * `sort_order` is its position among TOP-LEVEL siblings, sharing one numeric
 * space with the `sort_order` of ungrouped folders — that shared sequence is
 * what lets groups and loose folders interleave in a single list.
 */
export interface FolderGroupDetail {
  id: number
  name: string
  /**
   * A {@link FolderThemeColor} value, or `"inherit"` for the app theme. Tints
   * only the group's own header row; member folders keep their own color.
   */
  color: string
  sort_order: number
}

/** Which kind of sidebar entry a {@link SidebarLayoutEntry} names. */
export type SidebarEntryKind = "folder" | "group"

/**
 * One row of the sidebar's desired layout, as submitted after a drag. The
 * client sends the COMPLETE visible layout — the top-level sequence followed by
 * each group's members, in render order — and the backend assigns `sort_order`
 * from a per-container counter. Positional, so the client never computes
 * `sort_order` values itself; idempotent, so a replay is a no-op.
 */
export interface SidebarLayoutEntry {
  kind: SidebarEntryKind
  id: number
  /** Only meaningful for `folder` entries: the group it lands in, or null for
   *  top level. Always null for `group` entries — groups never nest. */
  groupId: number | null
}

/**
 * Payload for the global `folder-group://changed` side-channel. Group CRUD
 * carries its detail so clients apply it without a re-fetch; `layout` carries
 * nothing on purpose — one drag rewrites `group_id`/`sort_order` across every
 * visible folder, so a single "re-read both lists" nudge is smaller and
 * order-independent compared to a burst of per-row upserts. Mirrors the Rust
 * `FolderGroupChange` (serde `tag = "kind"`).
 */
export type FolderGroupChange =
  | { kind: "upsert"; group: FolderGroupDetail }
  | { kind: "deleted"; id: number }
  | { kind: "layout" }

export const FOLDER_GROUP_CHANGED_EVENT = "folder-group://changed"

/**
 * A conversation tag: a label (name + one colour) the user can put on
 * conversations, several per conversation.
 *
 * `folder_id` is the tag's scope: `null` for a GLOBAL tag, offered on every
 * conversation (chat-mode ones included); otherwise the ROOT folder that owns
 * it, offered only on that folder's conversations and its worktrees'. A
 * worktree child never owns tags — creating one there lands on its root.
 *
 * `color` is always a normalized `#rrggbb`; both theme treatments are derived
 * from it (see `tagChipStyle`). `sort_order` is the position within the scope.
 */
export interface ConversationTagDetail {
  id: number
  folder_id: number | null
  name: string
  color: string
  sort_order: number
}

/**
 * The branch tag: every conversation's `git_branch` drawn as a chip beside its
 * tags — whether at all, and in which colour (normalized `#rrggbb`). One
 * setting for the whole app. Mirrors the Rust `ConversationBranchTag`.
 */
export interface ConversationBranchTag {
  enabled: boolean
  color: string
}

/** When codeg starts an app's service (`workbench_apps::AppLaunch`). */
export type WorkbenchAppLaunch = "auto" | "manual"

/** One app of the Apps page: a local web page shown in place, and optionally
 *  the command that serves it (`workbench_apps::WorkbenchApp`). */
export interface WorkbenchApp {
  id: string
  name: string
  url: string
  startCommand?: string | null
  workingDir?: string | null
  launch: WorkbenchAppLaunch
}

/** What codeg's own process for an app is doing. */
export type WorkbenchAppProcess =
  | "idle"
  | "starting"
  | "running"
  | "exited"
  | "failed"

/** Why an app is not up (`workbench_apps::AppProblem`). */
export type WorkbenchAppProblem =
  | { kind: "spawnFailed"; message: string }
  | { kind: "workingDirMissing"; path: string }
  | { kind: "exited"; code: number | null }
  | { kind: "gaveUp"; attempts: number }
  | { kind: "notAnswering" }

/** One app's live state; payload items of `workbench-apps://status`. */
export interface WorkbenchAppStatus {
  id: string
  /** Something answers at the address, whoever started it. */
  reachable: boolean
  process: WorkbenchAppProcess
  /** codeg holds a live process for the app — the one Stop ends. */
  managed: boolean
  pid?: number
  startedAt?: string
  problem?: WorkbenchAppProblem
}

/** The list with every app's status; payload of `workbench-apps://changed`. */
export interface WorkbenchAppsSnapshot {
  apps: WorkbenchApp[]
  statuses: WorkbenchAppStatus[]
}

/** jenny fork: whether the agent registered the end of a session's latest
 *  turn — mirror of `jenny_progress::Registration`. */
export type JennyRegistration = "current" | "pending" | "missed" | "none"

/** jenny fork: what a Jenny Loop is doing, as far as its files can prove —
 *  mirror of `jenny_loop::LoopRunState`. */
export type JennyLoopRunState =
  | "running"
  | "paused"
  | "stopped"
  | "blocked"
  | "completed"

/** Mirror of `jenny_loop::LoopSessionRole`. */
export type JennyLoopSessionRole =
  | "stage"
  | "node"
  | "reflection"
  | "subagent"
  | "launcher"

/** One agent session of a Loop stage (`jenny_loop::LoopSession`). */
export interface JennyLoopSession {
  agentType: AgentType
  sessionId: string
  role: JennyLoopSessionRole
  /** Node id, or helper nickname. */
  label: string | null
  parentSessionId: string | null
  startedAt: string | null
  updatedAt: string | null
}

/** One stage of a Loop (`jenny_loop::LoopStage`). */
export interface JennyLoopStage {
  /** Jenny's round id, such as `impl-03`. */
  id: string
  phase: string
  number: number | null
  cycle: number | null
  /** Null until Jenny accepts the stage. */
  result: string | null
  summary: string | null
  evidence: string[]
  startedAt: string | null
  completedAt: string | null
  durationMinutes: number | null
  /** The stage the running Loop is in now. */
  current: boolean
  sessions: JennyLoopSession[]
}

/** One Loop of a folder (`jenny_loop::LoopEntry`). */
export interface JennyLoopEntry {
  id: string
  title: string
  /** False when only sessions are left and `loop.json` is gone. */
  hasRecord: boolean
  status: string
  phase: string | null
  cycle: number | null
  testRound: number | null
  runState: JennyLoopRunState
  framework: string | null
  model: string | null
  updatedAt: string | null
  summary: string | null
  nextAction: string | null
  stageStartedAt: string | null
  stageDeadlineAt: string | null
  estimatedCompletionAt: string | null
  remainingCycles: number | null
  exitConditions: {
    id: string
    label: string
    done: boolean
    evidence: string[]
  }[]
  metrics: {
    id: string
    label: string
    unit: string
    goal: string | null
    target: number | null
    value: number | null
    history: { at: string; value: number }[]
  }[]
  /** What only a person can settle. */
  humanIntervention: string | null
  requirementChallenge: string | null
  stages: JennyLoopStage[]
}

/** A folder's Loop conversation, oldest Loop first
 *  (`get_loop_conversation`, mirror of `jenny_loop::LoopConversationDetail`). */
export interface JennyLoopConversation {
  folderPath: string
  loops: JennyLoopEntry[]
}

/** One window of a Loop session's transcript (`get_loop_session_page`). */
export interface JennyLoopSessionPage {
  sessionId: string
  agentType: AgentType
  totalTurns: number
  /** Index of `turns[0]`. */
  firstIndex: number
  turns: MessageTurn[]
  /** Steps of `turns[0]` left out because that one turn is over the page size. */
  omittedBlocks: number
}

/** What Jenny answered to a message for a running stage (`steer_loop`). */
export interface JennyLoopSteerResult {
  steered: boolean
  reason: string | null
}

/** jenny fork: one Jenny progress record: how the latest turn ended, what only
 *  the user can do, and a long task's key numbers over time
 *  (`get_jenny_progress`, mirror of `jenny_progress::JennyProgressDetail`). */
export interface JennyProgressDetail {
  sessionId: string
  taskStatus: "pending" | "active" | "blocked" | "completed" | "failed"
  completionState: "open" | "completed" | "blocked"
  registration: JennyRegistration
  updatedAt: string
  /** What only the user can do; the agent keeps working on the rest. */
  humanSummary: string | null
  /** Set only while a requirement is questioned. */
  challengeSummary: string | null
  /** The first one is the main chart. */
  metrics: {
    id: string
    label: string
    value: number
    unit: string
    /** Null for an open-ended metric. */
    target: number | null
    history: { at: string; value: number }[]
  }[]
  revision: number
}

/** The output codeg kept of an app's process. */
export interface WorkbenchAppLog {
  lines: string[]
  path?: string
}

/**
 * Payload for `conversation-tag://changed` — tag DEFINITIONS, plus the branch
 * tag setting. Which tags a conversation carries rides on
 * `conversation://changed` instead (the summary's `tag_ids`). `reordered`
 * carries nothing on purpose: re-read the list. Mirrors the Rust
 * `ConversationTagChange` (serde `tag = "kind"`).
 */
export type ConversationTagChange =
  | { kind: "upsert"; tag: ConversationTagDetail }
  | { kind: "deleted"; id: number }
  | { kind: "reordered" }
  | { kind: "branch_tag"; setting: ConversationBranchTag }

export const CONVERSATION_TAG_CHANGED_EVENT = "conversation-tag://changed"

/**
 * Result of `createChatConversation`: the new conversation id plus the hidden
 * chat folder backing it, so the caller can drop the folder straight into
 * `allFolders` (resolving cwd / active-folder) without a refetch.
 */
export interface CreateChatConversationResult {
  conversationId: number
  folderId: number
  folder: FolderDetail
}

/** 调度员（#1730）的全部对话，新建的在前（`list_dispatcher_conversations`）。 */
export interface DispatcherConversations {
  folder: FolderDetail
  conversations: DbConversationSummary[]
}

/** 调度员的当前对话：最近聊过的那个（`updated_at` 最新），一个都没有时是 null。 */
export interface DispatcherCurrentConversation {
  folder: FolderDetail
  conversation: DbConversationSummary | null
}

/** 新建的调度员对话（`create_dispatcher_conversation`）。 */
export interface DispatcherCreatedConversation {
  folder: FolderDetail
  conversation: DbConversationSummary
}

/** 调度员页上方「派出去的活」那一条的实时状态（`list_dispatch_board`）。镜像 Rust
 *  `commands::dispatch_board::DispatchBoard`。 */
export interface DispatchBoard {
  /** 服务器现在的时间（ISO）。 */
  now: string
  /** 「调度」标签的编号，带它的会话就是派出去的活；还没派过活是 null。 */
  tag_id: number | null
  sessions: DispatchBoardSession[]
}

/** 一个派出去的会话这一刻的样子；没有的项不出现。里面的文字都来自智能体，只当纯
 *  文字显示（后端已经打过码、压成一行）。 */
export interface DispatchBoardSession {
  conversation_id: number
  awaiting?: ConversationAwaiting & { text?: string }
  running?: DispatchBoardRunning
  /** 这一轮跑完了、后台还没完的有几件。 */
  background?: number
  /** 它派出去的子会话（含子会话的子会话）还有几个没跑完。 */
  children?: number
  last?: DispatchLastResult
}

export interface DispatchBoardRunning {
  since?: string
  last_progress_at: string
  /** 安静够了设置里的「疑似卡住」分钟数，又不在等人。 */
  stalled: boolean
  /** 智能体列了待办时：做到第几步、一共几步。 */
  plan?: { step: number; total: number }
  /** 这一轮已经做完几个操作。 */
  steps_done: number
  doing?: string
  /** 同一个操作跑了 5 分钟以上才有：是什么、什么时候开始的。 */
  long_step?: { label?: string; since: string }
}

/** 上一轮怎么收的场：跑完、出错、被停下、连接断了。 */
export interface DispatchLastResult {
  at: string
  kind: "done" | "error" | "stopped" | "lost"
  text?: string
  /** 出错时的错误代码（`turn_failed_refusal` 这类）。 */
  code?: string
}

/** 头脑风暴（#2067）登记过的一份结果（`brainstorm_result` 工具写）。镜像 Rust
 *  `commands::brainstorm::BrainstormResult`。 */
export interface BrainstormResult {
  /** 项目名。 */
  project: string
  /** 结果文件的绝对路径。 */
  path: string
  /** 结果文件第一行的标题。 */
  title: string
  /** 待完成项一共几项。 */
  total: number
  /** 已经勾上的项数。 */
  done: number
  registeredAt: string
}

/** 一条头脑风暴会话：会话本身、随手记下的原文（没有时是 null）和结果列表。 */
export interface BrainstormSession {
  conversation: DbConversationSummary
  note: string | null
  results: BrainstormResult[]
  /** 服务器记着这个点子已经点过「开始讨论」（刷新、换窗口都在）。 */
  started: boolean
}

/** 「开始讨论」（`start_brainstorm_discussion`）的结果：`first` 为真才把原文发出去，
 *  假的是早就开始过了（别的窗口或刷新前点过），不能再发。 */
export interface BrainstormDiscussionStart {
  first: boolean
}

/** 头脑风暴的全部会话，最近更新的在前（`list_brainstorm_sessions`）。 */
export interface BrainstormSessions {
  folder: FolderDetail
  sessions: BrainstormSession[]
}

/** 新建的头脑风暴会话（`create_brainstorm_session`）。 */
export interface BrainstormCreatedSession {
  folder: FolderDetail
  session: BrainstormSession
}

/** 登记结果后广播的载荷：哪条会话、它现在的全部结果。 */
export interface BrainstormResultsChanged {
  conversationId: number
  results: BrainstormResult[]
}

export const BRAINSTORM_RESULTS_CHANGED_EVENT = "brainstorm://results-changed"

/**
 * Result of `createChatDir`: a freshly created chat-mode scratch directory
 * (filesystem only — no DB rows). Used to connect ACP at a real cwd the instant
 * "no-folder mode" is selected; the conversation is still created lazily on the
 * first send, reusing this path.
 */
export interface CreateChatDirResult {
  path: string
}

export interface OpenedTab {
  id: number
  folder_id: number
  conversation_id: number | null
  agent_type: AgentType
  position: number
  is_active: boolean
  is_pinned: boolean
}

export interface DbConversationSummary {
  id: number
  folder_id: number
  title: string | null
  /** True once the user renamed this conversation by hand; the backend then
   *  stops auto-deriving its title from the session file. */
  title_locked: boolean
  agent_type: AgentType
  status: string
  /** Mirrors `conversation.kind` — drives sidebar visibility and grouping. */
  kind: ConversationKind
  model: string | null
  git_branch: string | null
  external_id: string | null
  message_count: number
  /** Number of direct, non-deleted delegation children (computed by the backend
   *  `fill_child_counts` aggregate). `child_count > 0` means this conversation is
   *  expandable into its sub-session subtree — drives the sidebar chevron. */
  child_count: number
  created_at: string
  updated_at: string
  /** When the user pinned this conversation (ISO string), or null if not pinned.
   *  Drives the sidebar's "Pinned" section (sorted by this descending); a pinned
   *  conversation is shown there instead of in its folder group. */
  pinned_at: string | null
  parent_id?: number | null
  parent_tool_use_id?: string | null
  delegation_call_id?: string | null
  /** The directory this conversation's session was recorded in, when that
   *  differs from its current folder's path: set when it was re-parented out of
   *  a removed worktree, or moved to another project by the user (a moved chat
   *  conversation remembers its scratch dir). Drives the "original working
   *  directory" line of the hover details. */
  origin_cwd?: string | null
  /** The assistant a delegation child ran as, and its name when the
   *  delegation started (off the child row's snapshot). Absent on every other
   *  row. Prefer the assistant store's current name when it knows the id. */
  assistant_id?: number
  assistant_name?: string
  /** Where the conversation was started from, when not the window: `"cli"`
   *  for a `codeg-cli` run. Absent on every other row; another value (from a
   *  newer build) is shown as nothing. */
  source?: string | null
  /** 这一轮没跑完程序就关了、崩了或被杀了时，服务器标上的时间（ISO 字符串）；
   *  这时 `status` 是 `cancelled`。用户自己点「停止」的、老服务器发来的行都
   *  没有它。下一次状态写入就清掉（#369）。 */
  interrupted_at?: string | null
  /** 这个会话的任务被取消过（任务删了也算，#788）。服务器只在为真时带上。
   *  列表里还有这个任务时，前端以任务列表为准。 */
  task_canceled?: boolean
  /** 这个会话的任务已经删掉了（#2179）：侧栏标「任务已删除」、不算未读。
   *  服务器只在为真时带上。 */
  task_deleted?: boolean
  /**
   * Ids of the {@link ConversationTagDetail tags} on this conversation,
   * ascending. Absent when it has none (the backend omits an empty list). May
   * name a tag this client has already seen deleted — the tag-deleted broadcast
   * is not followed by per-conversation upserts — so always resolve ids against
   * the tag store and skip unknown ones rather than trusting the count.
   */
  tag_ids?: number[]
  /**
   * Cowork（dodoer #797 的格式）：这个对话在等用户做什么。只有
   * `list_all_conversations` 从活着的连接填上，什么都没等时没有这个字段。网页端
   * 不读它（侧栏「等你回答」走 `acp_list_awaiting_user`），给手机 app 用。
   */
  awaiting?: ConversationAwaiting
}

/** Mirrors the Rust `acp::awaiting::ConversationAwaiting`. */
export interface ConversationAwaiting {
  reason: "permission" | "question" | "plan"
  /** ISO time the wait began (the prompt's own creation time). */
  since: string
  /** The wait is a delegated child's, rolled up onto this row. */
  via_child: boolean
}

/** Payload for the global `conversation://changed` side-channel that keeps
 *  every client's sidebar list/status in sync across desktop + browsers.
 *  Mirrors the Rust `ConversationChange` enum (serde `tag = "kind"`). */
export type ConversationChange =
  | { kind: "upsert"; summary: DbConversationSummary }
  | { kind: "deleted"; id: number }
  | { kind: "status"; id: number; status: string }

export const CONVERSATION_CHANGED_EVENT = "conversation://changed"

/** Cowork fork: one conversation's background work still out after its turn
 *  ended, for the sidebar's hourglass on rows this client holds no connection
 *  to. Mirrors the Rust `BackgroundPendingEntry`; `count: 0` clears it. Listed
 *  by `acp_list_background_pending`, then kept current on
 *  `BACKGROUND_PENDING_EVENT`.
 *
 *  `state` / `reason` / `tasks` 是 #386 加的，老服务器的条目没有它们（那时照
 *  `count` 判断）。`state` 是 `uncertain`（侧栏的「?」）时 `count` 照旧是 0。 */
export interface BackgroundPendingEntry {
  conversation_id: number
  count: number
  names: string[]
  state?: BackgroundPendingEntryState
  reason?: BackgroundUncertainReason | null
  tasks?: BackgroundPendingTask[]
}

/** Cowork fork (#386): `idle` 什么都没有，`waiting` 等后台，`uncertain`「?」。
 *  `abandoned`（#817）：回合没跑完就断开，没跑完的后台任务，只给红叉的悬停写任务名。 */
export type BackgroundPendingEntryState =
  | "idle"
  | "waiting"
  | "uncertain"
  | "abandoned"

/** Cowork fork (#386): 为什么是「?」。 */
export type BackgroundUncertainReason =
  | "agent_exited"
  | "background_process_exited"
  | "silent_without_children"
  /** #1681：服务重启过，停机前的「?」或还在等的后台任务跟着停掉了。 */
  | "server_restarted"

/** Cowork fork (#386): 一个还没完的后台任务。 */
export interface BackgroundPendingTask {
  task_id: string
  name: string
  /** upstream #1176：会话自己设的定时任务（`session_schedules`），到点前不算在跑。
   *  老服务器不带。 */
  scheduled?: boolean
  /** 定时任务下次运行的时间（RFC 3339），后端知道时才有。 */
  next_fire_at?: string | null
  /** #1747：智能体自己开的一轮（Claude Code 的「Claude is working」，task_type
   *  `turn`）。老服务器不带。 */
  autonomous_turn?: boolean
}

export const BACKGROUND_PENDING_EVENT = "conversation://background"

/** Cowork fork (#707): a conversation parked on the user — a permission
 *  request, a question, a plan approval — as the server reads its live
 *  connection. Mirrors the Rust `AwaitingUserEntry`; listed by
 *  `acp_list_awaiting_user` for sidebar rows this client holds no connection
 *  to (after a reload only the open conversation re-attaches). `tool_call`
 *  rides along on a permission so a plan approval asked through one can be
 *  told apart. */
export interface AwaitingUserEntry {
  conversation_id: number
  external_id?: string | null
  kind: "permission" | "question" | "plan"
  tool_call?: unknown
}

/** Why `moveConversations` left a conversation where it was. Mirrors the Rust
 *  `MoveSkipReason`. */
export type MoveSkipReason =
  | "not_found"
  | "not_movable"
  | "already_there"
  | "task_owned"
  | "busy"
  | "conflict"
  | "target_unavailable"
  // Cowork fork: it lives in a worktree of its project, and stays with it.
  | "in_worktree"

/** Result of `moveConversations`: the root conversations moved (their
 *  delegation children moved with them) and, per conversation, why the rest
 *  were left alone. */
export interface MoveConversationsResult {
  moved: number[]
  skipped: { conversationId: number; reason: MoveSkipReason }[]
}

/** Payload for the global `folder://changed` side-channel. A folder created or
 *  updated headlessly — e.g. the automation engine minting a per-run worktree —
 *  reaches every client's workspace list so a conversation produced inside it can
 *  be grouped/rendered in the sidebar. `deleted` is its mirror image: a folder
 *  row that is gone for good (a work task's worktree, once removed from disk) is
 *  dropped from the list without waiting for a full refetch. Mirrors the Rust
 *  `FolderChange` enum (serde `tag = "kind"`). Distinct from
 *  `folder://open-in-workspace`, whose listener also opens + focuses a tab. */
export type FolderChange =
  | { kind: "upsert"; folder: FolderDetail }
  | { kind: "deleted"; id: number }

export const FOLDER_CHANGED_EVENT = "folder://changed"

/** Payload for `folder://links-changed`: a workspace folder's set of linked
 *  directories was created, renamed, repaired, or removed. Carries only the id
 *  — listeners re-fetch, so a dropped event self-heals on the next change.
 *  Mirrors the Rust `FolderLinksChanged`. */
export interface FolderLinksChanged {
  folder_id: number
}

export const FOLDER_LINKS_CHANGED_EVENT = "folder://links-changed"

/** Global side-channel announcing a live-feedback enable/disable (payload is
 *  `FeedbackSettings`). The settings UI runs in a separate window, so the
 *  conversation feedback bar converges on this backend broadcast rather than a
 *  frontend-only cache. Mirrors the Rust `FEEDBACK_SETTINGS_CHANGED_EVENT`. */
export const FEEDBACK_SETTINGS_CHANGED_EVENT = "feedback-settings://changed"

/** Global side-channel announcing a create-from-chat switch move (payload is
 *  `ChatAuthoringSettings`). Load-bearing rather than cosmetic: these two flags
 *  share one record and have two editors — the settings form, which writes the
 *  pair, and the status-bar codeg-mcp popover, which writes one key. Without
 *  this broadcast an open settings form keeps a stale value for the switch it
 *  did not touch and reverts it on the next save. Mirrors the Rust
 *  `CHAT_AUTHORING_SETTINGS_CHANGED_EVENT`. */
export const CHAT_AUTHORING_SETTINGS_CHANGED_EVENT =
  "chat-authoring-settings://changed"

/** Global side-channel announcing a browser-tools switch move (payload is
 *  `BrowserToolsSettings`). The same two-editor problem as
 *  [CHAT_AUTHORING_SETTINGS_CHANGED_EVENT], and for the same reason: the
 *  group and `browser_eval` are two keys of one record, the settings form
 *  writes the pair, and the status-bar codeg-mcp popover — which now carries
 *  both rows — writes one key. Mirrors the Rust
 *  `BROWSER_TOOLS_SETTINGS_CHANGED_EVENT`. */
export const BROWSER_TOOLS_SETTINGS_CHANGED_EVENT =
  "browser-tools-settings://changed"

/** Global side-channel announcing a delegation-settings write (payload is
 *  `DelegationSettings`). Same two-editor problem as
 *  [CHAT_AUTHORING_SETTINGS_CHANGED_EVENT]: the settings form writes all four
 *  keys, the status-bar codeg-mcp popover writes only `enabled`. Mirrors the
 *  Rust `DELEGATION_SETTINGS_CHANGED_EVENT`. */
export const DELEGATION_SETTINGS_CHANGED_EVENT = "delegation-settings://changed"

/** 调度员（#1730）排队的消息变了：那个会话里还在等的全部排队消息（Rust
 *  `DISPATCH_QUEUE_CHANGED_EVENT`，带 [DispatchQueueChange]）。 */
export const DISPATCH_QUEUE_CHANGED_EVENT = "dispatch-queue://changed"
/** 调度员代答了一张卡（Rust `DISPATCH_ANSWER_RECORDED_EVENT`，带一条
 *  [DispatchAnswerRecord]）。 */
export const DISPATCH_ANSWER_RECORDED_EVENT = "dispatch-answer://recorded"
/** 「允许调度员代答」改了（Rust `DISPATCH_SETTINGS_CHANGED_EVENT`）。 */
export const DISPATCH_SETTINGS_CHANGED_EVENT = "dispatch-settings://changed"

/** 调度员排队的一条消息（Rust `QueuedMessage`）。 */
export interface DispatchQueuedMessage {
  queue_id: string
  session_id: number
  /** 调度员给的原文，不带开头那一行「〔来自调度员〕」。 */
  text: string
  /** ISO 时间。 */
  created_at: string
  status: "waiting" | "sent" | "dropped"
  reason?: string
}

/** Rust `DispatchQueueChange`。 */
export interface DispatchQueueChange {
  conversation_id: number
  items: DispatchQueuedMessage[]
}

/** 用户排队消息（#2745）变了：那个会话现在的整个队列（Rust
 *  `MESSAGE_QUEUE_CHANGED_EVENT`，带 [MessageQueueChange]）。 */
export const MESSAGE_QUEUE_CHANGED_EVENT = "message-queue://changed"

/** 服务端排队消息的状态（Rust `MessageQueueStatus`）。列表和事件里只会有
 *  `queued` / `sending` / `failed`；`sent` 只在入队时撞上已经发过的 id 才会返回。 */
export type MessageQueueStatus = "queued" | "sending" | "sent" | "failed"

/** 服务端存的一条用户排队消息（Rust `QueuedUserMessage`）。 */
export interface ServerQueuedMessage {
  /** 客户端生成的条目 id（UUID），同一个 id 只排一次、只发一次。 */
  id: string
  conversationId: number
  /** 图片只带 `file://` 引用，不带字节。 */
  blocks: PromptInputBlock[]
  /** 入队时用户看到的模式；`null` 表示发送时不动模式。 */
  modeId: string | null
  status: MessageQueueStatus
  /** 失败种类（如 `auth`、`send_failed`），只有 `failed` 才有。 */
  failureKind: string | null
  /** 失败原文，只有 `failed` 才有。 */
  failureMessage: string | null
  /** ISO 时间。 */
  createdAt: string
  updatedAt: string
}

/** Rust `MessageQueueChange`。 */
export interface MessageQueueChange {
  conversationId: number
  items: ServerQueuedMessage[]
}

/** 入队时新的一条放在哪：队尾（平常），还是队首（编辑队首后放回去）。 */
export type MessageQueuePlacement = "tail" | "head"

/** 调度员代答的一次记录（Rust `AnswerRecord`）。 */
export interface DispatchAnswerRecord {
  /** 卡在哪个会话上（子会话卡着时是子会话）。 */
  conversation_id: number
  /** 卡显示在哪个会话上。 */
  shown_on: number
  dispatcher_conversation_id: number
  prompt_id: string
  /** `permission` / `question` / `plan`，别的值当作不认识。 */
  kind: string
  /** 答了什么（后端写的一句摘要）。 */
  answer: string
  /** 用户授权代答时说的原话。 */
  authorization: string
  /** ISO 时间。 */
  answered_at: string
}

/** Payload for the global `tabs://changed` side-channel that keeps every
 *  client's open-tab set in sync across desktop + browsers. Mirrors the Rust
 *  `TabsChanged` struct. The full conversation-bound tab set is sent as a
 *  snapshot (idempotent apply); `is_active` marks the focused tab, which is
 *  mirrored across clients. `origin` is echoed so the originator ignores its
 *  own broadcast; the sentinel `"server"` marks cascade changes every client
 *  applies. */
export interface TabsChanged {
  version: number
  origin: string
  tabs: OpenedTab[]
}

export const TABS_CHANGED_EVENT = "tabs://changed"

/** Response of `list_opened_tabs`: the persisted set + current workspace tab
 *  version (clients seed their compare-and-set / echo logic from it). */
export interface OpenedTabsSnapshot {
  items: OpenedTab[]
  version: number
}

/** Response of the `save_opened_tabs` compare-and-set. When `accepted` is false
 *  the save was stale (another client won) and `tabs` is the current truth to
 *  reconcile against. */
export interface SaveTabsOutcome {
  accepted: boolean
  version: number
  tabs: OpenedTab[]
}

export interface ImportResult {
  imported: number
  updated: number
  skipped: number
  /** Soft-deleted conversations this import brought back. Only ever non-zero
   *  for the picker, which imports sessions the user checked one by one. */
  restored: number
}

/** Mirrors Rust `ScanSessionStatus` — how one locally-discovered session
 *  reconciles against the DB by `(external_id, agent_type)`. `deleted` means
 *  only soft-deleted rows exist — deletion is a soft delete, so importing such
 *  a session RESTORES the existing row (id, history and all) instead of
 *  inserting a second one. The picker gates that behind an explicit
 *  "include deleted" opt-in so a select-all can never mass-resurrect. */
export type ScanSessionStatus = "new" | "imported" | "deleted"

/** Mirrors Rust `ScanSession`: one locally-discovered agent session in the
 *  import-picker scan. */
export interface ScanSession {
  external_id: string
  agent_type: AgentType
  title: string | null
  started_at: string
  ended_at: string | null
  message_count: number
  model: string | null
  git_branch: string | null
  status: ScanSessionStatus
}

/** Mirrors Rust `ScanFolder`: sessions sharing a normalize-matched cwd, plus
 *  how that path reconciles against the folder table. `exists_in_codeg: false`
 *  with a `folder_id` means the row is soft-deleted and import will reopen it. */
export interface ScanFolder {
  path: string
  name: string
  exists_in_codeg: boolean
  folder_id: number | null
  agent_types: AgentType[]
  sessions: ScanSession[]
}

/** Mirrors Rust `ScanResult` — response of `scan_importable_sessions`. */
export interface ScanResult {
  folders: ScanFolder[]
  /** Sessions with no cwd in their transcript — not importable, count only. */
  no_folder_count: number
  total_sessions: number
  importable_count: number
}

/** Mirrors Rust `SelectedSessionKey` (camelCase over the wire): identifies one
 *  scanned session for `import_selected_sessions`. */
export interface SelectedSessionKey {
  agentType: AgentType
  externalId: string
}

/** Mirrors Rust `ImportFolderOutcome`: per-folder tally of one batch import. */
export interface ImportFolderOutcome {
  path: string
  folder_id: number
  created: boolean
  imported: number
  updated: number
  skipped: number
  restored: number
}

/** Mirrors Rust `ImportSelectedResult` — response of
 *  `import_selected_sessions`. */
export interface ImportSelectedResult {
  imported: number
  updated: number
  skipped: number
  /** Soft-deleted conversations the user re-selected, brought back in place. */
  restored: number
  not_found: number
  failed: number
  created_folders: number
  folders: ImportFolderOutcome[]
  errors: string[]
}

/** Mirrors Rust `ImportScanProgress` — payload of the per-agent
 *  `import-scan://progress` broadcast while `scan_importable_sessions` walks
 *  the local session stores. */
export interface ImportScanProgress {
  agent_type: AgentType
  done: number
  total: number
  session_count: number
}

export const IMPORT_SCAN_PROGRESS_EVENT = "import-scan://progress"

/** Payload of the one-shot `conversations://bulk-changed` nudge a batch import
 *  broadcasts on completion. Clients respond with a single full conversation
 *  refetch (covers inserted rows and refreshed titles alike) instead of
 *  applying thousands of per-row upserts. */
export interface ConversationsBulkChanged {
  imported: number
  updated: number
  folder_ids: number[]
}

export const CONVERSATIONS_BULK_CHANGED_EVENT = "conversations://bulk-changed"

// ─── Conversation canvas ───

/** What a canvas node is bound to. Mirrors the Rust `CanvasNodeKind`. */
export type CanvasNodeKind =
  | "folder"
  | "group"
  | "agent"
  | "conversation"
  | "custom"
  | "note"
  | "file"
  | "terminal"

/** One element on the conversation canvas. Mirrors the Rust `CanvasNode`:
 *  a binding region (folder / folder group / agent / single conversation), a
 *  hand-curated `custom` region, a sticky `note`, a read-only `file` card or a
 *  `terminal`. `folder_id` / `folder_group_id` / `conversation_id` / `path` are
 *  soft references — a binding whose target is gone renders as unresolved. */
export interface CanvasNode {
  id: number
  /** The canvas (`CanvasBoard.id`) this node sits on. Fixed for the node's
   *  life — which is what lets a client scope the global event stream to the
   *  one board it shows. */
  board_id: number
  kind: CanvasNodeKind
  folder_id: number | null
  /** kind=group: the sidebar folder group this region mirrors. */
  folder_group_id: number | null
  agent_type: string | null
  conversation_id: number | null
  /** kind=custom: pinned conversation ids in insertion order; `[]` otherwise. */
  member_ids: number[]
  title: string | null
  content: string | null
  /** kind=file: the document's absolute path. kind=terminal: the working
   *  directory its shell runs in. `null` for every other kind. */
  path: string | null
  color: string | null
  collapsed: boolean
  /**
   * Region grid shape. `0` on an axis means AUTO — columns are derived from the
   * region width, rows are capped by `MAX_VISIBLE_MEMBERS`. A non-zero value
   * pins that axis, which is what makes a resize step by whole cards. Always 0
   * on pinned cards and notes.
   */
  grid_columns: number
  grid_rows: number
  x: number
  y: number
  width: number
  height: number
  created_at: string
  updated_at: string
}

/** Response of `canvas_list_nodes`: one board's full node set plus the
 *  revision it was read at (single read transaction server-side). Seeds
 *  `lastRevision`. The revision is workspace-global, not per board. */
export interface CanvasSnapshot {
  /** The board `nodes` belongs to — echoed so an answer that arrives after the
   *  client switched boards can be recognised as someone else's. */
  board_id: number
  nodes: CanvasNode[]
  revision: number
}

/** Envelope of every canvas mutation: the result plus the revision its single
 *  broadcast event carries. Responses never advance `lastRevision` — the event
 *  stream is the only ordered channel (see canvas-store). */
export interface CanvasMutation<T> {
  value: T
  revision: number
}

export interface CanvasNodeMovePayload {
  id: number
  x: number
  y: number
}

/** Payload for the global `canvas://changed` side-channel: exactly one event
 *  per committed mutation, carrying a dense server revision. Payloads are
 *  full-state and idempotent, so every client — including the originator —
 *  applies them identically. Mirrors the Rust `CanvasChange` enum. */
export type CanvasChange =
  | { kind: "upsert"; node: CanvasNode; revision: number }
  | { kind: "moved"; moves: CanvasNodeMovePayload[]; revision: number }
  | { kind: "deleted"; id: number; revision: number }
  | {
      kind: "detached"
      removed_from: number | null
      node: CanvasNode
      revision: number
    }
  | {
      kind: "grouped"
      node: CanvasNode
      /** Pinned cards the new region absorbed, deleted in the same commit. */
      deleted_ids: number[]
      revision: number
    }
  | {
      kind: "pruned"
      deleted_ids: number[]
      updated: CanvasNode[]
      revision: number
    }

export const CANVAS_CHANGED_EVENT = "canvas://changed"

/** One canvas on the canvas list. Mirrors the Rust `CanvasBoard`. `name` is
 *  null until the user names it (render a localized "Untitled canvas"). */
export interface CanvasBoard {
  id: number
  name: string | null
  description: string | null
  /** Theme-preset color name (FolderThemeColor vocabulary), or null. */
  color: string | null
  created_at: string
  /** Last change to the board OR anything on it — node writes stamp it too,
   *  which is what the list is ordered by. */
  updated_at: string
}

/** One node's footprint on a board's list card. */
export interface CanvasBoardPreviewRect {
  kind: CanvasNodeKind
  x: number
  y: number
  width: number
  height: number
  color: string | null
}

/** Row of `canvas_list_boards`: the board plus what its card shows about the
 *  nodes on it. Mirrors the Rust `CanvasBoardSummary`. */
export interface CanvasBoardSummary {
  board: CanvasBoard
  node_count: number
  /** Terminal cards on the board — shells a board delete would stop. */
  terminal_count: number
  /** Largest-first footprints, capped server-side (a thumbnail, not a render). */
  preview: CanvasBoardPreviewRect[]
}

/** Payload of the `canvas-board://changed` side-channel: a board was created
 *  or edited (full row), or deleted. Mirrors the Rust `CanvasBoardChange`. */
export type CanvasBoardChange =
  | { kind: "upsert"; board: CanvasBoard }
  | { kind: "deleted"; id: number }

export const CANVAS_BOARD_CHANGED_EVENT = "canvas-board://changed"

export interface DbConversationDetail {
  summary: DbConversationSummary
  turns: MessageTurn[]
  session_stats?: SessionStats | null
  /** See `ConversationDetail.transcript_watermark` (threaded through the DB
   *  fetch path from the same parser detail). */
  transcript_watermark?: number | null
  /**
   * Id of the persisted user turn the backend identified as the in-flight prompt
   * (present only while a turn is running on this conversation's connection). The
   * timeline uses it to locate — and, while the live reply is in hand, hide — the
   * partial assistant turn some agents (OpenCode, Gemini) persist after the prompt
   * mid-stream, which would otherwise double-render against the live reply.
   */
  in_flight_user_turn_id?: string | null
  /**
   * Turn-window metadata, present only when the request asked for a window
   * (`tailTurns`/`fromIndex`); their absence marks a legacy full response
   * (old server) and disables windowed merging. `turns` then holds
   * `full[turns_offset..]` while every other field still describes the full
   * transcript. See `src/lib/turn-window.ts` for the derivation helpers.
   */
  turns_offset?: number | null
  turns_total?: number | null
  /** Assistant turns in `full[0..turns_offset)` (baseline globalization). */
  assistant_turns_before_offset?: number | null
  /**
   * User turns in `full[0..turns_offset)`: the messages above the loaded
   * window, which the message navigator counts without loading them. Absent
   * from servers that predate the navigator outline
   * (`getFolderConversationOutline`), so it doubles as that capability flag.
   */
  user_turns_before_offset?: number | null
  /**
   * Structural fingerprint of `full[0..turns_offset)` as a fixed-width 16-hex
   * string (a raw u64 JSON number would be rounded past 2^53-1). Compared on
   * window refreshes to detect prefix rewrites (compaction), and used as the
   * seed for client-side chain extension.
   */
  prefix_hash?: string | null
  /**
   * Max timestamp across `full[0..turns_offset)`; absent when the window
   * covers the whole transcript. A background overlay turn may only be
   * retired by the watermark rule when its timestamp is STRICTLY greater
   * than this bound (its persisted twin is then provably inside the window).
   */
  uncovered_prefix_max_ts?: string | null
}

/** One conversation's goal markers: its transcript's turns reduced to the
 *  `create_goal` / `update_goal` calls and their results (empty turns
 *  dropped), oldest first — enough for `findLatestGoalStatus`. */
export interface ConversationGoalMarkers {
  conversation_id: number
  turns: MessageTurn[]
}

/** One round of a transcript whose text matched a conversation search. */
export interface ConversationMessageHit {
  /** The user turn that opens the matching round — the jump target. */
  turn_id: string
  /** That user turn's index in the full transcript (`turns_offset`
   *  coordinates), for paging it in above a loaded window. */
  turn_index: number
  /** 这条用户消息是整段记录里的第几条用户消息（从 0 数）；这个标签页里刚发的
   *  消息在前端是本地 id，按 `turn_id` 找不到时按它找。round 前面没有用户消息
   *  时为 null；老服务端没有这个字段。 */
  user_index?: number | null
  /** Which side of the round the text matched in. */
  role: TurnRole
  /** The matched text with some context, whitespace collapsed. */
  snippet: string
}

/** One conversation a search found, by title, by messages, or both. */
export interface ConversationSearchResult {
  conversation: DbConversationSummary
  title_match: boolean
  hits: ConversationMessageHit[]
}

/** Why a message search stopped before reading every transcript in scope:
 *  only the most recent conversations are read, the time budget ran out, or
 *  enough matched. */
export type ConversationSearchStop = "conversations" | "time" | "results"

export interface ConversationSearchResponse {
  /** Most recently updated first. */
  results: ConversationSearchResult[]
  /** Conversations in scope that have a transcript. */
  candidate_count: number
  /** Of those, how many were read. */
  scanned_count: number
  /** Set when the search was not exhaustive. */
  stopped: ConversationSearchStop | null
}

/** One page of older history for reverse infinite scroll:
 *  `full[turns_offset .. turns_offset + turns.length)`. */
export interface ConversationTurnsPage {
  turns: MessageTurn[]
  turns_offset: number
  turns_total: number
  assistant_turns_before_offset: number
  /** User turns in `full[0..turns_offset)`; absent from older servers. */
  user_turns_before_offset?: number | null
  /** H(0..turns_offset) — adopted as the window fingerprint after a prepend. */
  prefix_hash: string
  /** H(0..min(beforeIndex, total)) — must equal the client's current window
   *  fingerprint for the page to legally join the loaded window. */
  prefix_hash_before_index: string
  uncovered_prefix_max_ts?: string | null
}

/**
 * The message navigator's outline of the history above the loaded window:
 * `full[0..min(beforeIndex, total))`, one entry per turn (`turns[i]` is
 * global turn `i`), each cut down by the backend to what
 * `extractSessionFilesGrouped` reads — so it indexes exactly like the full
 * turns would. Ids, roles and timestamps are kept, so any prefix of it can be
 * fingerprinted and checked against the window before it is used.
 */
export interface ConversationOutline {
  turns: MessageTurn[]
  turns_total: number
  /** H(0..turns.length). */
  prefix_hash: string
}

export type ConversationStatus =
  | "in_progress"
  | "pending_review"
  | "completed"
  | "cancelled"

/** Mirrors Rust `ConversationKind` (src-tauri/src/db/entities/conversation.rs).
 *  `loop` rows belong to the Loop Engineering workbench and never appear in
 *  the sidebar list; `delegate` rows nest under their parent's tool-call view. */
export type ConversationKind = "regular" | "chat" | "loop" | "delegate"

/** Mirrors Rust `FolderKind` (src-tauri/src/db/entities/folder.rs).
 *  `loop_worktree` is reserved for M2+ — add it here when the variant lands.
 *  `dispatcher` 是全局唯一的调度员文件夹（#1730）：和 `chat` 一样不进任何文件夹
 *  列表，只有调度员页面拿得到它。`brainstorm` 是全局唯一的头脑风暴文件夹
 *  （#2067），同样不进任何文件夹列表，只有头脑风暴页面拿得到它。 */
export type FolderKind = "regular" | "chat" | "dispatcher" | "brainstorm"

export const STATUS_ORDER: ConversationStatus[] = [
  "in_progress",
  "pending_review",
  "completed",
  "cancelled",
]

/**
 * Cowork fork (AI QA #164): the statuses a user may set by hand. Not
 * `in_progress`: the sidebar reads it as "the agent is running" (spinner,
 * "N in progress"), and only a turn the agent actually runs may say that —
 * set by hand it spun forever. Filters and display keep `STATUS_ORDER`.
 */
export const MANUAL_STATUS_ORDER: ConversationStatus[] = [
  "pending_review",
  "completed",
  "cancelled",
]

export const STATUS_LABELS: Record<ConversationStatus, string> = {
  in_progress: "In Progress",
  pending_review: "Review",
  completed: "Completed",
  cancelled: "Cancelled",
}

// Liquid Glass status colours (handoff 6.8): fixed, not the theme accent.
export const STATUS_COLORS: Record<ConversationStatus, string> = {
  in_progress: "bg-[var(--st-run-dot)]",
  pending_review: "bg-[var(--st-unread)]",
  completed: "bg-[var(--st-ok)]",
  cancelled: "bg-[var(--st-fail)]",
}

export const AGENT_DISPLAY_ORDER: BuiltinAgentType[] = [
  "codex",
  "claude_code",
  "open_code",
  "gemini",
  "open_claw",
  "cline",
  "hermes",
  "code_buddy",
  "kimi_code",
  "minimax_code",
  "pi",
  "grok",
  "cursor",
  "deepseek",
  "qoder",
  "antigravity",
  "kiro",
  "zcode",
  "trae",
  "command_code",
]

const AGENT_DISPLAY_ORDER_INDEX = new Map<AgentType, number>(
  AGENT_DISPLAY_ORDER.map((agent, index) => [agent, index])
)

/**
 * Sort built-ins into their curated order. Custom agents have no pinned
 * position, so they fall to the end and tie-break alphabetically among
 * themselves — a stable order that does not shuffle as agents are added.
 */
export function compareAgentType(a: AgentType, b: AgentType): number {
  const aIndex = AGENT_DISPLAY_ORDER_INDEX.get(a) ?? Number.MAX_SAFE_INTEGER
  const bIndex = AGENT_DISPLAY_ORDER_INDEX.get(b) ?? Number.MAX_SAFE_INTEGER
  if (aIndex !== bIndex) return aIndex - bIndex
  return a.localeCompare(b)
}

export const ALL_AGENT_TYPES: BuiltinAgentType[] = [
  "claude_code",
  "codex",
  "open_code",
  "gemini",
  "open_claw",
  "cline",
  "hermes",
  "code_buddy",
  "kimi_code",
  "minimax_code",
  "pi",
  "grok",
  "cursor",
  "deepseek",
  "qoder",
  "antigravity",
  "kiro",
  "zcode",
  "trae",
  "command_code",
]

export const MODEL_PROVIDER_AGENT_TYPES: BuiltinAgentType[] = [
  "claude_code",
  "codex",
  "gemini",
]

/**
 * How a Hermes provider's credentials are supplied:
 * - `apiKey`: codeg writes the key to `~/.hermes/.env`.
 * - `oauth`: set through the terminal `--setup` flow (no API-key field).
 * - `aws`: resolved from the AWS SDK credential chain (no API-key field).
 */
export type HermesProviderKind = "apiKey" | "oauth" | "aws"

/**
 * Curated Hermes providers the settings panel edits via structured fields.
 * Mirrors the backend `HERMES_PROVIDERS` table (commands/acp.rs), whose ids and
 * `.env` key vars come from Hermes' own `hermes_cli/auth.py` PROVIDER_REGISTRY.
 * The provider choice drives the linkage between the API key (~/.hermes/.env)
 * and the general config (~/.hermes/config.yaml `model.provider`/`base_url`).
 */
export interface HermesProviderOption {
  /** Canonical `model.provider` id written to config.yaml. */
  id: string
  /** Brand display name shown in the provider dropdown (not localized). */
  label: string
  /** Whether the provider takes a user-supplied base URL (OpenAI-compatible). */
  needsBaseUrl: boolean
  kind: HermesProviderKind
}

export const HERMES_PROVIDERS: HermesProviderOption[] = [
  // API-key providers — codeg writes the key var to ~/.hermes/.env.
  {
    id: "openrouter",
    label: "OpenRouter",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "openai-api",
    label: "OpenAI / Compatible",
    needsBaseUrl: true,
    kind: "apiKey",
  },
  // Hermes' built-in `custom` provider: a user-supplied OpenAI-compatible
  // endpoint. Unlike `openai-api` (key in ~/.hermes/.env), `custom` stores its
  // key + endpoint INLINE in config.yaml (`model.api_key`/`model.base_url`);
  // the backend routes them there. Shows both API Key + API URL fields.
  {
    id: "custom",
    label: "Custom (OpenAI-compatible)",
    needsBaseUrl: true,
    kind: "apiKey",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "gemini",
    label: "Google AI Studio",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "xai",
    label: "xAI Grok",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "zai",
    label: "Z.AI / GLM",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "minimax",
    label: "MiniMax",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "minimax-cn",
    label: "MiniMax (China)",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "kimi-coding",
    label: "Kimi / Moonshot",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "kimi-coding-cn",
    label: "Kimi / Moonshot (China)",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "nvidia",
    label: "NVIDIA NIM",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "alibaba",
    label: "Qwen (DashScope)",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "alibaba-coding-plan",
    label: "Alibaba Coding Plan",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "copilot",
    label: "GitHub Copilot",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "lmstudio",
    label: "LM Studio",
    needsBaseUrl: true,
    kind: "apiKey",
  },
  {
    id: "azure-foundry",
    label: "Azure Foundry",
    needsBaseUrl: true,
    kind: "apiKey",
  },
  {
    id: "stepfun",
    label: "StepFun",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "arcee",
    label: "Arcee AI",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "gmi",
    label: "GMI Cloud",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "huggingface",
    label: "Hugging Face",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "kilocode",
    label: "Kilo Code",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "opencode-zen",
    label: "OpenCode Zen",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "opencode-go",
    label: "OpenCode Go",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "xiaomi",
    label: "Xiaomi MiMo",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "tencent-tokenhub",
    label: "Tencent TokenHub",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "ollama-cloud",
    label: "Ollama Cloud",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "novita",
    label: "Novita AI",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  // New in Hermes 0.20.0.
  {
    id: "ai-gateway",
    label: "Vercel AI Gateway",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  // OAuth / external providers — credentials set via the terminal `--setup` flow.
  {
    id: "nous",
    label: "Nous Portal",
    needsBaseUrl: false,
    kind: "oauth",
  },
  {
    id: "openai-codex",
    label: "OpenAI Codex",
    needsBaseUrl: false,
    kind: "oauth",
  },
  {
    id: "minimax-oauth",
    label: "MiniMax",
    needsBaseUrl: false,
    kind: "oauth",
  },
  {
    id: "xai-oauth",
    label: "xAI Grok",
    needsBaseUrl: false,
    kind: "oauth",
  },
  {
    id: "qwen-oauth",
    label: "Qwen",
    needsBaseUrl: false,
    kind: "oauth",
  },
  {
    id: "google-gemini-cli",
    label: "Gemini CLI",
    needsBaseUrl: false,
    kind: "oauth",
  },
  {
    id: "copilot-acp",
    label: "GitHub Copilot ACP",
    needsBaseUrl: false,
    kind: "oauth",
  },
  // AWS Bedrock — credentials from the AWS SDK chain.
  {
    id: "bedrock",
    label: "AWS Bedrock",
    needsBaseUrl: false,
    kind: "aws",
  },
  // Google Vertex AI (Hermes 0.20.0) — service-account JSON / application-
  // default credentials, configured via the terminal `--setup` flow like the
  // other no-key providers, hence `oauth` (no API-key or base-URL field).
  {
    id: "vertex",
    label: "Google Vertex AI",
    needsBaseUrl: false,
    kind: "oauth",
  },
]

/**
 * Normalized Hermes config projection returned in `AcpAgentInfo.config_json`
 * for `agent_type === "hermes"` (parsed from ~/.hermes/.env + config.yaml).
 */
export interface HermesLocalConfig {
  provider?: string
  model?: string
  baseUrl?: string
  apiKey?: string
  hermesHome?: string
  setupCommand?: string
  modelCommand?: string
}

export const AGENT_LABELS: Record<BuiltinAgentType, string> = {
  claude_code: "Claude Code",
  codex: "Codex",
  open_code: "OpenCode",
  gemini: "Gemini CLI",
  open_claw: "OpenClaw",
  cline: "Cline",
  hermes: "Hermes Agent",
  code_buddy: "CodeBuddy",
  kimi_code: "Kimi Code",
  minimax_code: "MiniMax Code",
  pi: "Pi",
  grok: "Grok",
  cursor: "Cursor",
  deepseek: "DeepSeek Harness",
  qoder: "Qoder",
  antigravity: "Google Antigravity",
  kiro: "Kiro CLI",
  zcode: "ZCode",
  trae: "TRAE CLI",
  command_code: "Command Code",
}

export const AGENT_COLORS: Record<BuiltinAgentType, string> = {
  claude_code: "bg-[#D97757]",
  codex: "bg-[#7A9DFF]",
  open_code: "bg-black",
  gemini: "bg-[#3186FF]",
  open_claw: "bg-emerald-600",
  cline: "bg-purple-500",
  hermes: "bg-amber-500",
  code_buddy: "bg-[#0052D9]",
  kimi_code: "bg-[#1783FF]",
  minimax_code: "bg-[#F23F5D]",
  pi: "bg-[#0D9488]",
  grok: "bg-neutral-900",
  cursor: "bg-zinc-800",
  deepseek: "bg-[#4D6BFE]",
  qoder: "bg-[#6C4CF1]",
  antigravity: "bg-[#1A73E8]",
  kiro: "bg-[#9046FF]",
  zcode: "bg-[#111827]",
  trae: "bg-[#32F08C]",
  command_code: "bg-black",
}

// ACP connection status (matches Rust ConnectionStatus)
export type ConnectionStatus =
  | "connecting"
  | "connected"
  | "prompting"
  | "disconnected"
  | "error"

export interface PromptCapabilitiesInfo {
  image: boolean
  audio: boolean
  embedded_context: boolean
}

export type PromptInputBlock =
  | { type: "text"; text: string }
  | {
      type: "image"
      data: string
      mime_type: string
      uri?: string | null
    }
  | {
      type: "resource"
      uri: string
      mime_type?: string | null
      text?: string | null
      blob?: string | null
    }
  | {
      type: "resource_link"
      uri: string
      name: string
      mime_type?: string | null
      description?: string | null
    }

/** `get_conversation_image` 的返回（#1815）：和内联时的 `data`、`mime_type` 一样。 */
export interface ConversationImage {
  data: string
  mimeType: string
}

export interface PromptDraft {
  blocks: PromptInputBlock[]
  displayText: string
}

// Permission option info from agent
export interface PermissionOptionInfo {
  option_id: string
  name: string
  kind: string
  /**
   * The option's ACP `_meta`, forwarded verbatim from the wire. codex-acp
   * ≥1.1.8 and claude-agent-acp ≥0.64.1 hang
   * `permission: {version: 1, changes: [...]}` here — see
   * `parsePermissionOptionChanges` in `lib/permission-request.ts`. Absent for
   * agents that send no option metadata.
   */
  meta?: Record<string, unknown> | null
}

/** Command-line access on this runtime (Rust `cli_run::CliAccessStatus`). */
export interface CliAccessStatus {
  enabled: boolean
  /** Listening, with the endpoint file published. */
  running: boolean
  /** The endpoint file this runtime publishes, whether or not it exists. */
  endpointFile: string
  /** Why access is on but not running. */
  error?: string | null
}

/** Rust `CommandToolStatus`: the desktop app's `codeg-cli` on the user's
 *  PATH (Settings → "Install command-line tool"). */
export interface CliToolStatus {
  /** `link`, `path`, `package` (on PATH already), or `none`. */
  method: "link" | "path" | "package" | "none"
  /** `codeg-cli`, or `codeg-cli-dev` for a development build. */
  command: string
  installed: boolean
  location?: string
  /** Another `codeg-cli` in the way, left as it is. */
  conflict?: string
  note?: string
}

// Who answered a permission request (Rust `PermissionAnswerOrigin`).
export type PermissionAnswerOrigin =
  | { kind: "user" }
  | { kind: "chat_channel" }
  | { kind: "cli_policy"; run_id: string }
  /** 调度员（#1730）代答，带用户授权的原话。 */
  | { kind: "dispatcher"; authorization: string }

/**
 * One answered permission request, as a record about its tool call (Rust
 * `ToolApprovalInfo`): live on the `tool_approval` event and the snapshot's
 * `tool_approvals`, and kept by the backend for reopened conversations.
 */
export interface ToolApprovalInfo {
  tool_call_id: string
  /** The chosen option's ACP kind (`allow_once`, `allow_always`,
   *  `reject_once`, `reject_always`), verbatim. */
  option_kind: string
  /** The chosen option's label in the agent's own words. */
  option_name: string
  /** `PermissionAnswerOrigin.kind` of whoever answered. */
  origin: string
  /** ISO timestamp. */
  decided_at: string
}

// --- ask_user_question (mirror of Rust `crate::acp::question`) ---

/** One selectable choice in an `ask_user_question` (mirror of `QuestionOption`). */
export interface QuestionOption {
  label: string
  description: string
}

/** A single multiple-choice question (mirror of Rust `QuestionSpec`). `id` is
 *  the backend-minted correlation key the answer is submitted against. Empty
 *  `options` means free-text: the card renders only its "Other" input (codex
 *  elicitation / MCP-server forms ask open questions this way). `is_secret`
 *  masks that input (absent on the wire for non-secret sources). */
export interface QuestionSpec {
  id: string
  question: string
  header: string
  multi_select: boolean
  options: QuestionOption[]
  is_secret?: boolean
  allow_other?: boolean
}

/** Awaiting-answer question set on the session (mirror of `PendingQuestionState`). */
export interface PendingQuestionState {
  question_id: string
  questions: QuestionSpec[]
  created_at: string
}

/** One question's answer submitted to `acp_answer_question`. `labels` carries
 *  the selected option labels plus any free-text "Other" the user typed. */
export interface QuestionAnswerItem {
  questionId: string
  labels: string[]
}

/** The full submission to `acp_answer_question`. `declined` is set when the
 *  user dismissed the card without choosing. */
export interface QuestionAnswer {
  answers: QuestionAnswerItem[]
  declined: boolean
}

// --- plan approval (mirror of Rust `crate::acp::plan_approval`) ---

/** Awaiting-decision Grok `exit_plan_mode` approval on the session (mirror of
 *  Rust `PendingPlanApprovalState`). The agent is blocked until the user acts. */
export interface PendingPlanApprovalState {
  approval_id: string
  tool_call_id: string
  plan_markdown: string
  created_at: string
}

/** Which action the user took on the plan-approval card (mirror of Rust
 *  `PlanApprovalDecision`). */
export type PlanApprovalDecision = "approve" | "request_changes" | "abandon"

/** The user's decision submitted to `acp_answer_plan_approval` (mirror of Rust
 *  `PlanApprovalAnswer`). `feedback` carries the freeform revision notes for a
 *  `request_changes` decision. */
export interface PlanApprovalAnswer {
  decision: PlanApprovalDecision
  feedback?: string | null
}

export interface SessionModeInfo {
  id: string
  name: string
  description?: string | null
}

export interface SessionModeStateInfo {
  current_mode_id: string
  available_modes: SessionModeInfo[]
}

export interface SessionConfigSelectOptionInfo {
  value: string
  name: string
  description?: string | null
}

export interface SessionConfigSelectGroupInfo {
  group: string
  name: string
  options: SessionConfigSelectOptionInfo[]
}

export interface SessionConfigSelectInfo {
  current_value: string
  options: SessionConfigSelectOptionInfo[]
  groups: SessionConfigSelectGroupInfo[]
}

/** An on/off toggle config option (ACP's unstable boolean config kind). Cline
 *  3.0.50+ ships one as `auto_approve` ("Auto-approve tools"). */
export interface SessionConfigBooleanInfo {
  current_value: boolean
}

export type SessionConfigKindInfo =
  | ({ type: "select" } & SessionConfigSelectInfo)
  | ({ type: "boolean" } & SessionConfigBooleanInfo)

export interface SessionConfigOptionInfo {
  id: string
  name: string
  description?: string | null
  category?: string | null
  kind: SessionConfigKindInfo
  /** The value the AGENT recommends (JetBrains AIR `recommendedValue`; codex-acp
   *  1.11.0+ names its default model and the current model's default reasoning
   *  effort, claude-agent-acp 0.76.0+ the same pair for model and effort).
   *  A hint only — `current_value` still says what is selected, and a
   *  recommendation matching no option simply marks nothing. Absent for agents
   *  that publish none, and on payloads predating the field. */
  recommended_value?: string | null
}

export interface AgentOptionsSnapshot {
  modes: SessionModeStateInfo | null
  config_options: SessionConfigOptionInfo[]
  /** Slash commands captured during the same transient probe as modes/config
   *  (empty when the agent advertises none in the probe window). */
  available_commands: AvailableCommandInfo[]
  /** What the agent accepts in a prompt, from the same probe. Lets a composer
   *  with no live session (the to-do task boxes) encode an attached image the
   *  way this agent takes it. Null when the agent advertised none. */
  prompt_capabilities?: PromptCapabilitiesInfo | null
  /** The options the probe was asked to set but did not end up holding —
   *  `model` here means the snapshot describes the agent's OTHER model, not
   *  the one asked for (the applied options' `current_value` is rewritten to
   *  the agent's own pick, so nothing else tells). Always sent by current
   *  backends; absent only from one that predates it. */
  unapplied_config_ids?: string[]
}

export interface AgentDelegationDefaults {
  mode_id?: string | null
  config_values: Record<string, string>
}

// ─── Assistants ────────────────────────────────────────────────────────────
// Mirrors src-tauri/src/models/assistant.rs (snake_case wire form). An
// assistant is a delegation preset the composer can @-mention: an identity, an
// agent with EVERY option it advertises picked explicitly, and standing
// instructions handed to the delegated child.

/** Palette keys an avatar colour is picked from (not colours: the UI maps each
 *  to its own light/dark treatment). Same list as the backend validates. */
export const ASSISTANT_AVATAR_COLORS = [
  "slate",
  "red",
  "orange",
  "amber",
  "green",
  "teal",
  "sky",
  "blue",
  "violet",
  "pink",
] as const
export type AssistantAvatarColor = (typeof ASSISTANT_AVATAR_COLORS)[number]

export type AssistantAvatar =
  | { kind: "monogram"; color: AssistantAvatarColor }
  | { kind: "emoji"; emoji: string; color: AssistantAvatarColor }
  /** A cropped, downscaled `data:image/(png|jpeg|webp);base64,…` URL. */
  | { kind: "image"; data_url: string }

export type AssistantOptionKind = "select" | "boolean"

/** One option of a saved selection, with the names the editor showed. */
export interface AssistantOptionLabel {
  id: string
  kind: AssistantOptionKind
  name: string
  /** The picked value's display name. A boolean's is drawn from its value. */
  value_label: string
}

/** The option list a selection was saved against. The settings list reads its
 *  names without probing; the backend checks the selection is complete
 *  against it. */
export interface AssistantLabelSnapshot {
  agent: string
  mode: string | null
  options: AssistantOptionLabel[]
}

/** The agent, its complete selection and the option list — always submitted
 *  together. */
export interface AssistantAgentConfig {
  agent_type: AgentType
  agent_options: AgentDelegationDefaults
  label_snapshot: AssistantLabelSnapshot
}

export interface AssistantInfo {
  id: number
  uid: string
  name: string
  description: string
  avatar: AssistantAvatar
  agent_type: AgentType
  /** May arrive without `config_values` when empty (serde skips it). */
  agent_options: AgentDelegationDefaults
  label_snapshot: AssistantLabelSnapshot
  instructions: string
  enabled: boolean
  sort_order: number
  /** Bumped by every write; a client keeps the higher one of two copies. */
  revision: number
  created_at: string
  updated_at: string
  /** Set on a soft-deleted assistant. Tombstones are kept so history can
   *  still draw it. */
  deleted_at: string | null
}

export interface AssistantDraft {
  name: string
  description: string
  avatar: AssistantAvatar
  agent_config: AssistantAgentConfig
  instructions: string
  enabled: boolean
}

/** An edit: only the fields present change. */
export interface AssistantPatch {
  name?: string
  description?: string
  avatar?: AssistantAvatar
  agent_config?: AssistantAgentConfig
  instructions?: string
  enabled?: boolean
}

/** Payload for `assistant://changed` — always whole rows. Mirrors the Rust
 *  `AssistantChange` (serde `tag = "kind"`). `resync`: re-read the list. */
export type AssistantChange =
  | { kind: "upsert"; assistant: AssistantInfo }
  | { kind: "reordered"; assistants: AssistantInfo[] }
  | { kind: "resync" }

export const ASSISTANT_CHANGED_EVENT = "assistant://changed"

// ─── Automations ───────────────────────────────────────────────────────────
// Mirrors src-tauri/src/models/automation.rs. Wire form is snake_case (serde
// default), matching AgentDelegationDefaults.

export type AutomationTriggerKind = "schedule" | "manual"
export type AutomationIsolation = "worktree_per_run" | "shared_in_root"
export type AutomationRunStatus =
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "skipped"

/** Display-only cache so the editor can render a value the live agent no longer
 *  offers (marked unavailable) instead of silently dropping it. */
export interface AutomationLabelSnapshot {
  agent_label?: string
  mode_label?: string
  config_labels?: Record<string, string>
  folder_label?: string
  branch_label?: string
}

/** What firing the automation does. Optional in stored configs — absent means
 *  the legacy `launch_session`. */
export type AutomationAction = "launch_session" | "enqueue_task"

/** The captured composer snapshot stored in `automation.config`. `mode_id` +
 *  `config_values` are exactly AgentDelegationDefaults; the model rides inside
 *  `config_values["model"]`, never as its own field. */
export interface AutomationConfig {
  action?: AutomationAction
  prompt_blocks: PromptInputBlock[]
  display_text: string
  mode_id?: string | null
  config_values: Record<string, string>
  label_snapshot?: AutomationLabelSnapshot | null
}

export interface Automation {
  id: number
  name: string
  enabled: boolean
  trigger_kind: AutomationTriggerKind
  cron: string | null
  timezone: string
  next_run_at: string | null
  agent_type: AgentType
  root_folder_id: number | null
  isolation: AutomationIsolation
  branch: string | null
  is_remote_branch: boolean
  // Serialized from an opaque JSON column; the backend falls back to `null`
  // when a stored blob fails to parse, so readers must guard against it.
  config: AutomationConfig | null
  last_run_at: string | null
  last_run_status: string | null
  last_run_conversation_id: number | null
  unseen_failures: number
  created_at: string
  updated_at: string
}

export interface AutomationRun {
  id: number
  automation_id: number
  status: AutomationRunStatus
  trigger: string
  scheduled_for: string | null
  started_at: string | null
  ended_at: string | null
  conversation_id: number | null
  worktree_folder_id: number | null
  stop_reason: string | null
  error: string | null
  summary: string | null
  created_at: string
}

/** Full create/update payload — the editor saves the whole automation wholesale. */
export interface AutomationDraft {
  name: string
  enabled: boolean
  trigger_kind: AutomationTriggerKind
  cron: string | null
  timezone: string
  agent_type: AgentType
  root_folder_id: number | null
  isolation: AutomationIsolation
  branch: string | null
  is_remote_branch: boolean
  config: AutomationConfig
}

// ─── Work tasks ────────────────────────────────────────────────────────────
// Mirrors src-tauri/src/models/work_task.rs. Wire form is snake_case like
// Automations. (Named WorkTask* because `Task` is taken by task-context.tsx.)

export type WorkTaskStatus =
  | "todo"
  | "queued"
  /** Out of the queue, setting up: worktree, init command, agent spawn. */
  | "preparing"
  | "running"
  | "awaiting_input"
  | "review"
  | "merging"
  | "done"
  | "failed"
  | "canceled"

/** The captured composer snapshot stored in `work_task.config`. Optional
 *  agent/mode/config fields are per-task overrides; empty = inherit the
 *  folder's task settings at launch. */
export interface WorkTaskConfig {
  prompt_blocks: PromptInputBlock[]
  display_text: string
  agent_type?: AgentType | null
  mode_id?: string | null
  config_values: Record<string, string>
  label_snapshot?: AutomationLabelSnapshot | null
  /** The branch this task is FOR: its worktree branches from that branch's tip
   *  and the merge lands back onto it. Absent/blank = the project folder's
   *  current branch when the task starts (and what every task created before
   *  the choice existed does). The branch actually used is recorded on
   *  `WorkTask.base_branch` once the worktree exists. */
  base_branch?: string | null
}

export interface WorkTask {
  id: number
  folder_id: number
  title: string
  // Serialized from an opaque JSON column; guard against a null parse fallback.
  config: WorkTaskConfig | null
  status: WorkTaskStatus
  /** agent_error | setup_error | verdict_blocked | interrupted */
  failure_reason: string | null
  last_error: string | null
  run_seq: number
  sort_order: number
  worktree_folder_id: number | null
  /** A worktree is recorded but unusable — its folder row was removed or its
   *  directory is gone from disk. Merge cannot run; review offers "complete"
   *  instead. Absent = false (stamped by the list/get commands). */
  worktree_missing?: boolean
  /** The agent that runs — or ran — this task, resolved by the list/get
   *  commands the way the engine resolves it at launch (the conversation that
   *  actually ran, else the task's override, else the folder's task settings,
   *  else the folder default). Absent/null = nothing configured anywhere. */
  agent_type?: AgentType | null
  conversation_id: number | null
  /** Live ACP connection of the current generation; stale after a settle —
   *  gate on status before attaching. */
  connection_id: string | null
  base_branch: string | null
  base_sha: string | null
  work_branch: string | null
  /** null = nothing pending; "failed" = worktree cleanup failed (retryable);
   *  "failed_delete" = 同样是清理失败，但这是删除任务时被未提交文件拦下的。 */
  cleanup_state: string | null
  verdict: string | null
  result_summary: string | null
  files_changed: number | null
  additions: number | null
  deletions: number | null
  merge_commit: string | null
  /** How a done task ended: 'merged' | 'delivered_pr' |
   *  'accepted_without_merge'. Absent on live tasks and on rows finished
   *  before the column existed. */
  completion_kind?: string | null
  /** Acceptance red/green light of the current review, if a preflight
   *  command ran. */
  preflight: WorkTaskPreflight | null
  /** The merge this reviewed task is waiting to run — the user clicked merge
   *  while another task of the same project was landing. Absent/null = not
   *  queued; the rank comes from ordering the folder's queued tasks by
   *  `queued_at`. */
  merge_queued?: WorkTaskQueuedMerge | null
  archived_at: string | null
  /** Planned start of a to-do task (ISO); null = no plan. Consumed the moment
   *  the task is claimed, by the scheduler or by hand. */
  scheduled_at: string | null
  /** The user put this reviewed / failed task aside to handle later (ISO
   *  instant; "以后处理"): the board files it under Done and the attention badge
   *  stops counting it, while it stays as resumable as it was. Cleared by every
   *  way out of review / failed — a follow-up, retry, merge, completion or
   *  cancel. Absent/null = not put aside (read it through `isDeferred`). */
  deferred_at?: string | null
  /** Forge provenance ('forge_issue' | 'forge_pr'); absent = not forge-sourced. */
  source_kind?: string | null
  /** Canonical source key ({provider}:{host}:{owner_repo}:{kind}:{number}). */
  source_key?: string | null
  /** Source snapshot (url, title, numbers …); shape mirrors ForgeSourceMeta. */
  source_meta?: ForgeSourceMeta | null
  /** Where a task WITHOUT forge provenance delivered its work, and the pull
   *  request it opened there (mirrors Rust WorkTaskDelivery). Absent until such
   *  a task is first delivered, and always on a forge-sourced task — that
   *  one's pull request is `source_meta.result_pr`. */
  delivery?: WorkTaskDelivery | null
  /** The reply drafted for each thread of a forge-sourced task, keyed by item
   *  number (JSON object keys are strings) — what the write-back posts once
   *  the task is accepted. Absent = no draft: the comment is then the outcome
   *  line alone. */
  writeback_drafts?: Record<string, string> | null
  /** Latest agent_progress milestone OF THIS GENERATION — present on live
   *  (preparing/running/awaiting/merging) rows only. Scoped by run_seq, so a
   *  merge in flight never narrates the work round it is landing. */
  latest_progress?: string | null
  /** This generation is parked on its pre-prompt context compaction: the agent
   *  is working, but on shrinking the session rather than on the task. The one
   *  thing that explains a card sitting in 准备中 / 合并中 for minutes. */
  compacting?: boolean
  /** A `merging` generation is parked on the user (a permission for its own
   *  `git status` / `git merge`, a question, a plan approval). The status
   *  stays `merging`; this is what turns the card into 合并中 · 等待输入 with
   *  去回应 (#137). Always false / absent on every other status. */
  merge_awaiting_input?: boolean
  created_at: string
  updated_at: string
  started_at: string | null
  settled_at: string | null
  finished_at: string | null
}

/** Provenance snapshot of a forge-triggered task (mirrors Rust ForgeSourceMeta). */
export interface ForgeSourceMeta {
  provider: ForgeProviderId
  server_host: string
  api_base: string
  account_id: string
  owner_repo: string
  number: number
  /** Canonical html URL, server-derived. */
  url: string
  /** Issue/PR title at trigger time. */
  title: string
  /** PR-only fields (absent on issues; filled by trigger-time hydration in M8). */
  base_ref?: string | null
  head_ref?: string | null
  head_sha?: string | null
  head_repo?: string | null
  /** URL of the PR the latest delivery reached — on a `done` task the one it
   *  finished in, on a task still in review the one its next delivery pushes
   *  into. */
  result_pr?: string | null
  /** Number of `result_pr`, recorded with it (absent on older rows). */
  result_pr_number?: number | null
  /** PR head the task's last push-back went onto (where the PR ended below
   *  the task's own work); absent until a push-back. */
  pushed_onto?: string | null
  /** The trigger dialog's write-back answer, frozen at trigger time. Absent on
   *  rows minted before the choice lived here — those stay silent. */
  writeback?: boolean | null
  /** Every issue of a task made from several related issues, lead first (the
   *  lead is also `number` / `url` / `title`). Absent on a one-item task. */
  items?: ForgeSourceItem[]
  /** Which of `items` the task's pull request closes — chosen at its first
   *  delivery and fixed from then on. Absent until then, and always on a
   *  one-item task. */
  pr_closes?: number[] | null
}

/** One issue of a task made from several related issues. */
export interface ForgeSourceItem {
  number: number
  url: string
  title: string
}

/** Where a task without forge provenance delivered its work: the repository
 *  and account its first delivery resolved from the project's `origin`
 *  (pinned from then on), and the pull request it reached there. Mirrors Rust
 *  `forge::WorkTaskDelivery`. */
export interface WorkTaskDelivery {
  provider: ForgeProviderId
  server_host: string
  account_id: string
  owner_repo: string
  pr_url: string
  pr_number: number
}

export type ForgeTab = "issues" | "prs"

/** Normalized across both forges. `merged` only reaches a pull request row —
 *  GitHub reports merged ones as plain `closed`, so the backend derives it. */
export type ForgeItemState = "open" | "closed" | "merged"

/** How the workbench list is ordered (mirrors Rust ForgeSort). Four NAMED
 *  orders rather than a field/direction pair: the two forges spell their sort
 *  fields differently and accept different sets, so this is the intersection. */
export type ForgeSort =
  | "newest"
  | "oldest"
  | "recently_updated"
  | "least_recently_updated"

/** One label as the forge paints it (mirrors Rust ForgeLabel). */
export interface ForgeLabel {
  name: string
  /** `#rrggbb`, normalized from GitHub's bare digits and GitLab's hashed ones —
   *  or null when the forge sent something that is not hex (GitLab accepts CSS
   *  colour names on write). Null draws the neutral chip. */
  color: string | null
}

/** The repository's label vocabulary (mirrors Rust ForgeLabelList). */
export interface ForgeLabelList {
  labels: ForgeLabel[]
  /** The repository has more labels than one page holds — said out loud so a
   *  filter list that stops at 100 does not read as complete. */
  truncated: boolean
}

/** One row of the forge workbench list (mirrors Rust ForgeIssueRow). */
export interface ForgeIssueRow {
  number: number
  title: string
  /** Capped body from the list payload — the trigger snapshot's source. */
  body: string | null
  state: string
  /** Draft / work-in-progress pull request. Always false for issues. */
  draft: boolean
  labels: ForgeLabel[]
  author: string | null
  /** The author's picture, `http(s)` only — under the same rule (and from the
   *  same sanitizer) as `ForgeComment.author_avatar`. Rides along with the list
   *  row on both forges, so the panel's author avatar costs no request. */
  author_avatar: string | null
  updated_at: string | null
  html_url: string
  is_pr: boolean
  /** Human comments (GitHub `comments` / GitLab `user_notes_count`) — system
   *  timeline events are excluded by both, which is what makes it mean
   *  "there is a discussion here". */
  comments: number
}

/** One page of the workbench list (mirrors Rust ForgeIssueList). */
export interface ForgeIssueList {
  rows: ForgeIssueRow[]
  /** 1-based page actually served (already clamped by the backend). */
  page: number
  per_page: number
  /** Matching items, or null when the forge declines to count — GitLab omits
   *  its totals past 10k rows, and its locally-filtered closed-MR query would
   *  report a count that includes rows the user cannot see. Null means the UI
   *  must fall back to previous/next instead of page numbers. */
  total_count: number | null
  /** How many of those matches the forge will actually PAGE through, when that
   *  is fewer than `total_count`. GitHub Search serves only the first 1000
   *  results and answers 422 past them, so page NUMBERS come from this and the
   *  "N results" summary from `total_count`. Null means every match is
   *  reachable (always so on GitLab). */
  reachable_count: number | null
  has_next: boolean
  /** GitHub search timed out; this page is partial. */
  incomplete: boolean
}

/** Who a write against a folder goes out as (mirrors Rust ForgeIdentity).
 *
 *  Resolved by the backend from the origin remote's host and an optional
 *  pinned account — the panel has no way to work it out, and the default
 *  account would be the wrong answer on any folder that is not on it.
 *  Deliberately carries no token: it is derived from the value that holds one. */
export interface ForgeIdentity {
  username: string
  /** `http(s)` only, like every other avatar the panel renders. */
  avatar_url: string | null
}

/** One human comment on a work item (mirrors Rust ForgeComment).
 *
 *  "Human" is the selection rule the backend applies: GitHub's review comments
 *  live on another endpoint and GitLab's system events ("changed the
 *  milestone") are filtered out, so this thread is exactly the set
 *  `ForgeIssueRow.comments` counts. */
export interface ForgeComment {
  /** The forge's own id, stringified — a React key and the de-duplication
   *  handle across pages, never a number to do arithmetic with. */
  id: string
  author: string | null
  /** `http(s)` only; null when the forge sent nothing usable. */
  author_avatar: string | null
  body: string
  created_at: string | null
  /** Present only when the comment was EDITED — both forges stamp an
   *  `updated_at` on creation, and the backend drops the ones that merely
   *  repeat `created_at`. */
  updated_at: string | null
  html_url: string | null
}

/** One page of an item's discussion (mirrors Rust ForgeCommentList). No total:
 *  neither forge counts this collection cheaply, and the count the panel shows
 *  is `ForgeIssueRow.comments`, which the list already paid for. */
export interface ForgeCommentList {
  comments: ForgeComment[]
  page: number
  per_page: number
  /** Whether the FORGE has another page. Not "the page came back full": GitLab
   *  drops system notes after paginating, so a page can hold no comments at
   *  all and still have a discussion behind it. */
  has_next: boolean
}

/** What the panel's state button does to an item (mirrors Rust
 *  ForgeStateAction). Two VERBS rather than a target state — that is what
 *  GitLab's API takes and what a button means. Merging is deliberately absent:
 *  it is a different operation with its own preconditions, not a state. It has
 *  its own door — see `ForgeMergeMethod`. */
export type ForgeStateAction = "close" | "reopen"

/** How a change is joined to its base branch (mirrors Rust ForgeMergeMethod).
 *
 *  One vocabulary, two very different offers behind it. GitHub takes the method
 *  per merge and lets a repository forbid any of the three. GitLab takes no
 *  method at all — the PROJECT picks between a merge commit, a rebase-merge and
 *  a fast-forward — and the only thing a caller chooses is whether to squash,
 *  so `rebase` never reaches it. Which is why the menu is built from
 *  `ForgeMergeOptions` rather than from this union. */
export type ForgeMergeMethod = "merge" | "squash" | "rebase"

/** What `merge` actually DOES to the history (mirrors Rust
 *  ForgeMergeStrategy).
 *
 *  The method and the result are the same question on GitHub — `merge` writes a
 *  merge commit, full stop. On GitLab they are not: the project's own setting
 *  picks between a merge commit, a rebase-then-merge and a fast-forward, and
 *  the API offers no override. This is what stops the menu promising a merge
 *  commit to a fast-forward-only project. */
export type ForgeMergeStrategy =
  | "merge_commit"
  | "rebase_merge"
  | "fast_forward"

/** The merge methods one repository permits (mirrors Rust ForgeMergeOptions).
 *
 *  Asked for separately from `ForgeChangeDetail` and only when the panel is
 *  about to draw the button: it is a REPOSITORY fact, and folding it into the
 *  detail would spend a request on every change opened merely to read it. */
export interface ForgeMergeOptions {
  /** In the order to offer them. EMPTY means the forge would not say — a token
   *  that reads the change but not the repository's settings gets this — and
   *  the panel then offers `merge` alone rather than entries that can only
   *  fail. */
  methods: ForgeMergeMethod[]
  /** Which one starts selected. Always a member of `methods` when that is
   *  non-empty. */
  default_method: ForgeMergeMethod
  /** What `merge` will do here — see `ForgeMergeStrategy`. */
  merge_strategy: ForgeMergeStrategy
}

/** How a check ended up, in ONE vocabulary (mirrors Rust ForgeCheckState).
 *
 *  GitHub crosses `status` with `conclusion` and keeps a second legacy
 *  commit-status vocabulary; GitLab has its own eleven job statuses. All three
 *  are folded by the backend, so this switches on five values instead of
 *  eighteen. `neutral` is deliberately not `success`: a skipped required check
 *  is not a pass. */
export type ForgeCheckState =
  | "queued"
  | "running"
  | "success"
  | "failure"
  | "neutral"

/** One CI check on a change's head commit (mirrors Rust ForgeCheck). */
export interface ForgeCheck {
  id: string
  name: string
  state: ForgeCheckState
  /** One-line detail — GitHub's status description, GitLab's stage. */
  summary: string | null
  /** `http(s)` only; null when the forge sent nothing usable. */
  url: string | null
  /** A failure here does not block the change (GitLab's `allow_failure`;
   *  always false on GitHub, which has no per-check equivalent). */
  allow_failure: boolean
}

/** A change's checks, and how much of the answer arrived (mirrors Rust
 *  ForgeCheckList).
 *
 *  `available: false` is NOT "no checks ran" — it means the forge would not
 *  say (a token without `checks:read`, CI disabled). An empty list under
 *  `available: true` means nothing is configured. Collapsing the two prints
 *  "no checks" over a repository whose pipeline is red.
 *
 *  `partial` is the same distinction one level down: GitHub keeps its checks
 *  in TWO collections behind TWO fine-grained permissions, so a token granted
 *  only one of them gets a 403 from one endpoint and an empty list from the
 *  other. That half answer must not be drawn as a complete one. */
export interface ForgeCheckList {
  checks: ForgeCheck[]
  available: boolean
  /** Some checks could not be read; this list may be missing entries. Always
   *  false when `available` is false — there is no partial answer to qualify. */
  partial: boolean
}

/** What a proposed change is, beyond what its list row says (mirrors Rust
 *  ForgeChangeDetail).
 *
 *  Every counter is nullable because the two forges answer different halves:
 *  GitHub's pull object carries additions/deletions/changed_files/commits,
 *  GitLab's merge request carries none of them. A zero would claim the change
 *  touches nothing, so absent stays absent. */
export interface ForgeChangeDetail {
  number: number
  /** Where it would land. */
  base_ref: string
  /** What would land. */
  head_ref: string
  /** `owner/repo` of the head, present ONLY when it is a fork. */
  head_repo: string | null
  head_sha: string | null
  draft: boolean
  state: string
  /** Tri-state on BOTH forges: null is "the server has not worked it out yet"
   *  (GitHub computes it asynchronously, GitLab says `unchecked`), which is a
   *  different answer from false. */
  mergeable: boolean | null
  /** The forge's own word for the situation, for a tooltip — the two
   *  vocabularies do not line up and a translation would read as a diagnosis. */
  merge_state: string | null
  additions: number | null
  deletions: number | null
  changed_files: number | null
  commits: number | null
  checks: ForgeCheckList
  /** Workflow runs held for a maintainer's approval (GitHub fork changes
   *  only). Null when there is nothing to say — not GitHub, not a fork, or
   *  Actions not readable. Held runs have produced NO check yet, which is why
   *  this sits beside `checks` rather than in it. */
  workflow_approval: ForgeWorkflowApproval | null
}

/** A workflow run held for approval (mirrors Rust ForgePendingRun). */
export interface ForgePendingRun {
  id: string
  name: string
  url: string | null
}

/** Runs a change waits on a maintainer for (mirrors Rust
 *  ForgeWorkflowApproval). */
export interface ForgeWorkflowApproval {
  runs: ForgePendingRun[]
  /** The search was cut short; there may be held runs not listed here. */
  incomplete: boolean
  /** The runs cannot be tied to this change alone (another open change from
   *  the same fork branch) — approve on the forge, not here. */
  ambiguous: boolean
  /** Whether the account can push (what approving needs); null = unknown. */
  can_approve: boolean | null
}

/** What an approval did (mirrors Rust ForgeApproveResult). */
export interface ForgeApproveResult {
  approved: number
  failed: { name: string; message: string }[]
  incomplete: boolean
}

/** A whole change's CI as one word (mirrors Rust ForgeCheckVerdict). */
export type ForgeCheckVerdict = "failure" | "running" | "success" | "neutral"

/** Mirrors Rust ForgeCheckCounts. */
export interface ForgeCheckCounts {
  passing: number
  failing: number
  pending: number
  neutral: number
  total: number
}

/** One list row's CI (mirrors Rust ForgeCheckSummary). */
export interface ForgeCheckSummary {
  number: number
  /** null = the forge says this change has no checks. */
  verdict: ForgeCheckVerdict | null
  /** null where the forge gives a verdict without a breakdown. */
  counts: ForgeCheckCounts | null
  /** Workflow runs held for approval (GitHub only; 0 elsewhere). */
  awaiting_approval: number
}

/** One page's CI summaries. A change missing from `items` is UNKNOWN — not
 *  the same as `verdict: null` — and both draw nothing. */
export interface ForgeCheckSummaryList {
  available: boolean
  items: ForgeCheckSummary[]
}

/** How a file was touched (mirrors Rust ForgeFileStatus). */
export type ForgeFileStatus = "added" | "removed" | "modified" | "renamed"

/** One file a change touches (mirrors Rust ForgeChangedFile). */
export interface ForgeChangedFile {
  /** Path AFTER the change (the old one for a deletion). */
  path: string
  /** Where a rename came from; null otherwise. */
  previous_path: string | null
  status: ForgeFileStatus
  /** Null when the forge does not count — a binary file has no line counts on
   *  either forge. */
  additions: number | null
  deletions: number | null
  binary: boolean
  /** The file's own unified diff, as the forge shipped it with the page — it
   *  costs no extra request, the backend simply stopped discarding it.
   *
   *  Null means there is nothing to open onto, for either of two reasons: the
   *  content is binary, or the forge WITHHELD the diff (GitHub omits it past
   *  its own size limit while still reporting the line counts). Neither is an
   *  empty diff, which is why the row offers no reveal rather than a reveal
   *  onto nothing. */
  patch: string | null
}

/** One page of a change's file list (mirrors Rust ForgeChangedFileList). */
export interface ForgeChangedFileList {
  files: ForgeChangedFile[]
  page: number
  per_page: number
  /** From the forge's own pagination signal, never from the row count. */
  has_next: boolean
}

/** A folder's `origin` remote parsed into forge coordinates. */
export interface ForgeRemote {
  server_host: string
  owner_repo: string
  remote_url: string
  /** The instance's web root — scheme, host, port and mount path — as the
   *  account the backend reads this host with spells it (`https://{host}`
   *  when there is none). What an SSH remote's repository link is built on.
   *  Absent from a server that predates the field — a remote codeg-server can
   *  be older than the app connected to it. */
  web_origin?: string
  /** Which forge this host is — decided by the backend from the configured
   *  accounts and the hostname, never chosen here. */
  provider: ForgeProviderId
  /** Whether `provider` is KNOWN rather than assumed — an account configured
   *  for the host, or a hostname naming one of the supported forges. `false` is
   *  a remote that parsed perfectly well but lives somewhere codeg cannot read
   *  (Bitbucket, Gitee): the panel names the forges it does support rather than
   *  spending a call that fails as a raw API error. */
  supported: boolean
}

/** The head commit's checks, counted (mirrors Rust `pr_status::PrChecksSummary`).
 *  `available: false` means the forge would not say — not "no checks". */
export interface PrChecksSummary {
  available: boolean
  total: number
  success: number
  failure: number
  /** Skipped, cancelled, neutral, and failures the forge allows. */
  neutral: number
  /** Queued or running. */
  pending: number
}

/** A worktree branch's pull request (mirrors Rust `pr_status::PrHint`). */
export interface PrHint {
  provider: ForgeProviderId
  number: number
  url: string
  state: "open" | "closed" | "merged"
  draft: boolean
  branch: string
  base_ref: string
  /** null = the forge has not worked it out yet, not "cannot merge". */
  mergeable: boolean | null
  merge_state: string | null
  /** From each reviewer's latest review; GitHub only, open only. */
  review_decision: "approved" | "changes_requested" | null
  checks: PrChecksSummary
}

/** What the sidebar shows for one worktree folder (mirrors Rust
 *  `pr_status::FolderPrStatus`). Only `pr` draws in the row; `no_account` is
 *  explained in the hover bubble; `unavailable` draws nothing. */
export type FolderPrStatus =
  | ({ kind: "pr" } & PrHint)
  | { kind: "no_pr"; branch: string }
  | { kind: "no_account"; provider: ForgeProviderId; host: string }
  | { kind: "unavailable" }

export interface FolderPrStatusEntry {
  folder_id: number
  status: FolderPrStatus
}

/** A conversation outside codeg worktrees: the pull request of the worktree
 *  its agent made, or of one it opened (mirrors Rust
 *  `pr_status::ConversationPrStatusEntry`). */
export interface ConversationPrStatusEntry {
  conversation_id: number
  status: FolderPrStatus
}

/** Latest task (any state) for a source key — the row chip's data. */
export interface ForgeTaskLink {
  source_key: string
  task_id: number
  status: WorkTaskStatus
  /** The task was put aside to handle later (see `WorkTask.deferred_at`) —
   *  the chip names that instead of its review / failure. Absent = false. */
  deferred?: boolean
  verdict: string | null
  updated_at: string
  /** The numbers of every item the task handles, lead first — more than one
   *  for a task made from several related issues. Absent on older servers. */
  items?: number[]
}

/** How the trigger dialog asks the work item to be handled. A template NAME
 *  the server resolves into its own instruction text — prompt text never
 *  crosses the wire. `fix`/`plan_first` are issue scenarios,
 *  `review_fix`/`review_only` are PR/MR scenarios.
 *
 *  Both issue templates confirm the reported problem is real before acting on
 *  it, which is why there is no "investigate only" entry: the server refuses
 *  that retired name rather than mapping it onto one of these. */
export type ForgeScenarioId =
  | "fix"
  | "plan_first"
  | "review_fix"
  | "review_only"

/** Trigger payload (client supplies coordinates + display snapshot only —
 *  the server derives everything trusted). */
export interface ForgeTaskDraftInput {
  folder_id: number
  source: {
    kind: "issue" | "pr"
    provider: ForgeProviderId
    server_host: string
    account_id?: string | null
    owner_repo: string
    number: number
  }
  snapshot: {
    title: string
    body?: string | null
    labels?: string[]
    author?: string | null
  }
  /** Absent/null = the kind's default (`fix` for issues, `review_fix` for
   *  proposed changes). */
  scenario?: ForgeScenarioId | null
  instruction?: string | null
  /** Comment the outcome back on this item once the task finishes — the
   *  trigger dialog's own box, recorded on the task and frozen at trigger
   *  time. Always sent explicitly by the dialog; ABSENT is read server-side as
   *  "silent", not as the dialog's default, because a request without it came
   *  from a client that never showed the question. */
  writeback?: boolean | null
  agent_type?: string | null
  force?: boolean
}

/** One scope's repository-panel preferences — mirrors
 *  `forge::settings::ForgePanelSettings`.
 *
 *  What lives here is the dimension this page adds on top of a folder's
 *  task-settings stage prompts: how you like an ISSUE handled, and what you
 *  always want said for a review as opposed to a fix. */
export interface ForgePanelSettings {
  /** Scenario the trigger dialog preselects for an issue; null = the built-in
   *  default. Consumed by the DIALOG — the request it then sends always names
   *  a scenario outright. */
  default_issue_scenario?: ForgeScenarioId | null
  /** Same, for a pull/merge request. */
  default_pr_scenario?: ForgeScenarioId | null
  /** What the trigger dialog's write-back switch starts as. Only the starting
   *  position: the switch is on screen every time, and what it says when the
   *  user presses Create is what the task records. */
  writeback_default: boolean
  /** End every comment codeg posts with the "🤖 Generated with Codeg" line.
   *  Optional here because a blob from a build that predates it has none,
   *  which the backend reads as on — the default. */
  comment_footer?: boolean
  /** Standing instructions appended after a scenario's built-in wording,
   *  keyed by scenario id plus the reserved `all` (every scenario). */
  scenario_prompts: Record<string, string>
  /** Auto-processing for this scope. Always sent by the backend; optional here
   *  because a blob from a build that predates it has none, which reads as
   *  auto-processing off. */
  auto?: ForgeAutoSettings
}

/** Auto-processing of one scope — mirrors `forge::settings::ForgeAutoSettings`.
 *
 *  Matching OPEN items become tasks, each at most once, picked up by a
 *  schedule, a webhook, or both. Rule patterns are case-insensitive and `*`
 *  matches any run of characters (`area/*`, `*[bot]`); exclusions always win
 *  over inclusions. */
export interface ForgeAutoSettings {
  /** Scan the repository on a timer. */
  schedule: boolean
  /** Minutes between scheduled scans (1–1440; clamped server-side). */
  interval_minutes: number
  /** Scan as soon as the forge delivers a webhook for the repository. */
  webhook: boolean
  /** What the forge signs deliveries with. Generated on save when the webhook
   *  is on and none is set; kept when it is switched off. */
  webhook_secret: string | null
  issues: boolean
  pull_requests: boolean
  /** Scenario an automatic issue task runs; null = the kind's default. */
  issue_scenario: string | null
  pr_scenario: string | null
  include_labels: string[]
  exclude_labels: string[]
  include_authors: string[]
  exclude_authors: string[]
  skip_drafts: boolean
  /** Queue the task as soon as it exists (subject to the folder's concurrency
   *  limit) instead of leaving it in To-do. */
  auto_start: boolean
  /** Comment the outcome back on the item when the task finishes. */
  writeback: boolean
  /** Also pick up items already open, untouched, before switch-on. */
  include_existing: boolean
  /** When auto-processing was switched on (ISO). SERVER-STAMPED — a value
   *  sent from here is ignored. */
  enabled_at: string | null
}

/** What set an auto-processing scan off. */
export type ForgeAutoTrigger = "schedule" | "webhook" | "manual"

/** Why a listed item was passed over — the first rule that ruled it out. */
export type ForgeAutoSkip =
  | "kind"
  | "not_open"
  | "draft"
  | "excluded_label"
  | "excluded_author"
  | "missing_label"
  | "author_not_included"

/** One scan's report — mirrors `forge::auto::ScanReport`. */
export interface ForgeAutoScanReport {
  trigger: ForgeAutoTrigger
  started_at: string
  finished_at: string
  /** Why the scan stopped before it could look at anything. */
  error: string | null
  /** The window's start; null = every open item. */
  since: string | null
  examined: number
  matched: number
  already_handled: number
  created: {
    number: number
    is_pr: boolean
    title: string
    task_id: number
    started: boolean
    start_error: string | null
  }[]
  failed: { number: number; is_pr: boolean; error: string }[]
  skipped: Partial<Record<ForgeAutoSkip, number>>
  /** The listing hit its page bound; the next scan re-reads the same window. */
  truncated: boolean
}

/** Where auto-processing stands for one folder — mirrors
 *  `forge::auto::ForgeAutoStatus`. In-memory on the backend: a restart starts
 *  the record afresh. */
export interface ForgeAutoStatus {
  /** False in a codeg that does not run auto-processing (another process
   *  holds the task engine for this data directory). */
  available: boolean
  scanning: boolean
  last_scan: ForgeAutoScanReport | null
  next_scan_at: string | null
  last_delivery_at: string | null
}

/** Every scope of the panel's preferences — mirrors
 *  `forge::settings::ForgeSettingsStore`.
 *
 *  Scoped the same way task settings are: a global row plus optional per-folder
 *  overrides, and an override wins WHOLESALE rather than merging field by
 *  field. Sent as one value because the settings dialog shows one folder while
 *  saying whether that folder is following the global row, which takes both. */
export interface ForgeSettingsStore {
  global: ForgePanelSettings
  /** Keyed by folder id (JSON has no integer keys, so they arrive as strings).
   *  A folder with no entry follows `global` — absence IS the answer, so there
   *  is no separate "follows global" flag to keep in sync. */
  folders: Record<string, ForgePanelSettings>
}

/** Reserved `scenario_prompts` key applied to every scenario. */
export const FORGE_SCENARIO_PROMPT_ALL = "all"

/** Discriminated trigger outcome — duplicate/mismatch are answers, not errors. */
export type ForgeCreateResult =
  | { outcome: "created"; task: WorkTask }
  | { outcome: "duplicate"; existing: WorkTask }
  | { outcome: "folder_mismatch"; folder_remote: ForgeRemote | null }

/** Several related issues handled as ONE task (one agent, one worktree, one
 *  pull request) — coordinates and display snapshots only, like
 *  `ForgeTaskDraftInput`. */
export interface ForgeIssuesTaskDraftInput {
  folder_id: number
  source: {
    provider: ForgeProviderId
    server_host: string
    account_id?: string | null
    owner_repo: string
  }
  /** At least two distinct issues. */
  items: {
    number: number
    snapshot: ForgeTaskDraftInput["snapshot"]
  }[]
  /** `fix` or `plan_first`; absent = `fix`. */
  scenario?: ForgeScenarioId | null
  instruction?: string | null
  /** One answer for every issue — each gets its own comment, or none does. */
  writeback?: boolean | null
  agent_type?: string | null
  force?: boolean
}

/** One issue a live task already handles, and that task. */
export interface ForgeCreateConflict {
  number: number
  existing: WorkTask
}

/** `ForgeCreateResult` for several issues: a dedup hit names every issue a
 *  live task already handles. */
export type ForgeIssuesCreateResult =
  | { outcome: "created"; task: WorkTask }
  | { outcome: "duplicate"; conflicts: ForgeCreateConflict[] }
  | { outcome: "folder_mismatch"; folder_remote: ForgeRemote | null }

/** A merge parked on a reviewed task while its project lands another one. */
export interface WorkTaskQueuedMerge {
  /** The commit message the user typed; null = the agent writes it. */
  message: string | null
  delete_worktree: boolean
  /** Extra directions for the merge agent, kept so a merge that waited its turn
   *  lands under what the user asked for when they queued it. */
  instructions?: string | null
  /** Place in line (ISO instant) — the order the engine's pump dispatches in. */
  queued_at: string
}

/** Result of the folder's preflight command for one review generation. */
export interface WorkTaskPreflight {
  status: "running" | "passed" | "failed"
  /** Display name of the folder command that ran. */
  command: string
  exit_code?: number | null
  /** Trailing combined output — present when the light is red. */
  output_tail?: string | null
}

/** One append-only timeline entry ("how the task advanced"). */
export interface WorkTaskEvent {
  id: number
  task_id: number
  kind: string
  actor: string
  payload: Record<string, unknown> | null
  created_at: string
}

export interface WorkTaskDraft {
  folder_id: number
  title: string
  config: WorkTaskConfig
}

/** A saved task blueprint (global; the folder is picked at creation time).
 *  Saving under an existing name replaces that template. */
export interface WorkTaskTemplate {
  id: number
  name: string
  title: string
  // Serialized from an opaque JSON column; guard against a null parse fallback.
  config: WorkTaskConfig | null
  created_at: string
  updated_at: string
}

/** Per-folder task defaults (work_task_settings.config). */
export interface WorkTaskFolderSettings {
  default_agent_type?: AgentType | null
  mode_id?: string | null
  config_values: Record<string, string>
  label_snapshot?: AutomationLabelSnapshot | null
  auto_process: boolean
  /** 0 = unlimited. */
  max_concurrent: number
  merge_strategy: "squash" | "merge"
  /** Land reviewed tasks automatically: when a task settles into review and is
   *  actually mergeable, the engine dispatches the same merge the button would
   *  (agent-written commit message, worktree per `delete_worktree_default`). */
  auto_merge: boolean
  delete_worktree_default: boolean
  /** Directory new task worktrees are created IN — each task still gets its
   *  own `<repo>-task-<id>` directory under it. Null/blank keeps them next to
   *  the project folder; `~` expands and a relative path resolves against the
   *  project folder. */
  worktree_root?: string | null
  /** folder_command id run in the worktree when a task settles into review
   *  (the acceptance red/green light); null = no preflight. */
  preflight_command_id?: number | null
  /** Free-form preflight shell line; wins over `preflight_command_id`. */
  preflight_command?: string | null
  /** Shell line run inside a freshly created worktree before the agent
   *  starts (deps install, env seeding). */
  init_command?: string | null
  /** Context-window occupancy (percent) at or above which a round that RESUMES
   *  the task's session compacts first: the engine sends `compact_command`,
   *  waits for that turn to land, and only then sends the round's own message.
   *  0 = off. A fresh session is never compacted — it starts empty. */
  auto_compact_percent: number
  /** The command sent to compact, verbatim (e.g. `/compact`). Null/blank
   *  resolves per agent: what the live session advertises, else a built-in
   *  default for the agents codeg knows first-hand. */
  compact_command?: string | null
  /** Extra instructions appended after the built-in prompt of a launch stage.
   *  Keys are the engine's stage ids (`work` | `retry` | `return` | `merge`)
   *  plus the reserved `all`, which applies to every stage. */
  stage_prompts?: Record<string, string> | null
}

/** Changed file of a task worktree vs its recorded base. */
export interface WorkTaskChangedFile {
  file: string
  additions: number
  deletions: number
  /** git 当二进制处理（数不出行）：列表不写 +0 -0。旧后端没有这个字段。 */
  binary?: boolean
}

/** 任务详情按图片看一个文件时，两侧去哪读（见 work_task_diff_anchor）。 */
export interface WorkTaskDiffAnchor {
  worktree_path: string
  /** 和 work_task_diff 同一个基准提交。 */
  base: string
  /** 改动后的路径。 */
  file: string
  /** 基准里的路径；重命名时和 file 不同。 */
  original_file: string
}

// --- Token usage dashboard (mirror of src-tauri/src/models/token_usage.rs) ---

export type TokenUsageBucket = "day" | "week" | "month"

export interface TokenUsageFilter {
  /** Inclusive lower bound, ISO-8601. Omit for "since the first recorded turn". */
  start?: string | null
  /** Exclusive upper bound, ISO-8601. Omit for "up to now". */
  end?: string | null
  /** Selected folders; each is expanded server-side to its worktree children. */
  folderIds?: number[] | null
  /** `conversation.agent_type` wire names. */
  agentTypes?: string[] | null
  models?: string[] | null
  bucket: TokenUsageBucket
  /** `-new Date().getTimezoneOffset()` — all buckets are local-time buckets. */
  tzOffsetMinutes: number
  /** Also compute the equally-long window before `start`, for delta chips. */
  comparePrevious?: boolean
}

export interface TokenUsageTotals {
  input_tokens: number
  output_tokens: number
  cache_creation_tokens: number
  cache_read_tokens: number
  total_tokens: number
  turn_count: number
  conversation_count: number
  /** Summed generation time of the counted turns, not time spent in the app. */
  duration_ms: number
  active_days: number
}

export interface TokenUsagePoint {
  /** `YYYY-MM-DD` (day/week) or `YYYY-MM` (month), in the viewer's local time. */
  bucket_key: string
  start: string
  end: string
  input_tokens: number
  output_tokens: number
  cache_creation_tokens: number
  cache_read_tokens: number
  total_tokens: number
  turn_count: number
  conversation_count: number
}

export interface TokenUsageBreakdownItem {
  /** Folder id as a string, agent wire name, or model name. */
  key: string
  label: string
  input_tokens: number
  output_tokens: number
  cache_creation_tokens: number
  cache_read_tokens: number
  total_tokens: number
  turn_count: number
  conversation_count: number
}

export interface TokenUsageHeatCell {
  /** 0 = Monday … 6 = Sunday, local time. */
  weekday: number
  /** 0–23, local time. */
  hour: number
  total_tokens: number
  turn_count: number
}

export interface TokenUsageConversationItem {
  conversation_id: number
  title: string | null
  agent_type: string
  folder_label: string | null
  total_tokens: number
  turn_count: number
  last_activity_at: string
}

export interface TokenUsageStreak {
  longest_days: number
  current_days: number
  current_ends_on: string | null
}

export interface TokenUsageReport {
  range_start: string | null
  range_end: string | null
  bucket: TokenUsageBucket
  totals: TokenUsageTotals
  previous_totals: TokenUsageTotals | null
  series: TokenUsagePoint[]
  by_folder: TokenUsageBreakdownItem[]
  by_agent: TokenUsageBreakdownItem[]
  by_model: TokenUsageBreakdownItem[]
  heatmap: TokenUsageHeatCell[]
  top_conversations: TokenUsageConversationItem[]
  streak: TokenUsageStreak
  first_activity_at: string | null
  last_activity_at: string | null
  /** The scan hit its row cap — the numbers cover only the most recent slice. */
  truncated: boolean
}

export interface TokenUsageFolderFacet {
  folder_id: number
  /** Compact display name: the alias when set, else the folder name. The filter
   *  list renders `alias [ name ]` from `name` + `alias` instead. */
  label: string
  /** The folder's real (on-disk) directory name, alias or not. */
  name: string
  /** User-set display alias, or null when unset. */
  alias: string | null
  path: string
  parent_id: number | null
}

export interface TokenUsageFacets {
  folders: TokenUsageFolderFacet[]
  agents: string[]
  models: string[]
  data_start: string | null
  data_end: string | null
}

export interface TokenUsageSyncStatus {
  total_conversations: number
  synced_conversations: number
  stale_conversations: number
  fact_rows: number
  last_synced_at: string | null
  running: boolean
}

export interface TokenUsageSyncResult {
  scanned: number
  synced: number
  skipped: number
  /** Real faults — retried next pass. The only counter that warrants a toast. */
  failed: number
  /** Transcripts that are gone for good: facts kept, stamp settled, never
   *  retried. Deliberately silent — the reader cannot act on it. */
  lost: number
  turns_written: number
  tokens_written: number
  pruned_conversations: number
}

/** Payload of the `token-usage-sync://progress` event. */
export interface TokenUsageSyncProgress {
  done: number
  total: number
  current_title: string | null
  /** Present only on the final tick. */
  result: TokenUsageSyncResult | null
}

export interface PlanEntryInfo {
  content: string
  priority: string
  status: string
}

export interface AvailableCommandInfo {
  name: string
  description: string
  input_hint?: string | null
  /** The agent marks the command as a skill (claude-agent-acp's AIR
   *  `kind: "skill"`). Absent when it does not. A `/` menu shows the mark only
   *  for a list the agent has marked in full; see `skillMarkedCommands`. */
  skill?: boolean
  /** The skill's `SKILL.md`, when the agent sent its path. A skill bundled
   *  with the agent CLI has none. */
  skill_path?: string | null
}

/**
 * Claude Code's Remote Control for a session that has it on (mirror of Rust
 * `RemoteControlInfo`): the session can be continued from claude.ai/code or the
 * Claude app on a phone for as long as the agent CLI runs.
 */
export interface RemoteControlInfo {
  /** The remote session's claude.ai/code URL; `null` when Claude Code turned
   *  Remote Control on without returning one. */
  session_url: string | null
}

export interface SessionUsageUpdateInfo {
  used: number
  size: number
}

/**
 * Wire-level image attached to a tool call (e.g. codex image generation).
 * Mirrors Rust's `ToolCallImageInfo`. Reused by snapshot endpoints and
 * live `tool_call(_update)` events.
 */
export interface ToolCallImageWire {
  data: string
  mime_type: string
  uri?: string | null
}

// ACP events pushed from Rust backend (discriminated by "type" field)
/**
 * One background task settled by a `<task-notification>` transcript record
 * (mirror of Rust `BackgroundSettledInfo`). `task_id` is the launch ack's
 * `agentId` (async sub-agent) or `backgroundTaskId` (background shell);
 * `status` is the notification's `<status>` verbatim (`"completed"` on
 * success). The same id may settle more than once (a resumed sub-agent
 * notifies again).
 *
 * `tool_use_id`/`result` come from the same notification's `<tool-use-id>`/
 * `<result>` tags. The `background_activity` handler uses them to flip the
 * launch card in-memory (rewriting its `[[codeg-background-task]]` marker via
 * `resolveBackgroundTask`) instead of a `refetchDetail` — which double-rendered
 * the #870-held turn and raced the transcript's last write. `tool_use_id` is
 * the launching tool call's id (`toolu_…`), NOT `task_id`. A background shell's
 * notification names its `Bash` call too, whose card has no marker to flip (the
 * store leaves it alone); absent when the notification names no call (an MCP
 * call moved to the background).
 *
 * `interim` (absent unless true) marks a notification whose note says the
 * sub-agent will notify again: it stopped while background work of its own
 * still runs, or it is being resumed. Its result may be interim, it is not the
 * task's end, and it raises no "finished" notification.
 */
export interface BackgroundSettledInfo {
  task_id: string
  status: string
  summary?: string | null
  tool_use_id?: string | null
  result?: string | null
  interim?: boolean
}

/**
 * One launched-but-unresolved background task (mirror of Rust
 * `BackgroundOutstandingTask`), as the producer of `background_activity`
 * accounts it: the Claude transcript watcher, or OpenCode's / Grok's live
 * state. `task_id` is the id its settle carries; `tool_use_id` the launching
 * call (the card a row takes its title from), absent when the launch was never
 * seen; `description` the launch's own words, capped.
 *
 * `kind: "shell"` (Claude's background shells) is also on the AIR async-task
 * channel, which lists it with a stop, so the composer's running list takes
 * only `"agent"` from here.
 */
export interface BackgroundOutstandingTask {
  task_id: string
  kind: "agent" | "shell"
  tool_use_id?: string | null
  description?: string | null
  /** When the producer first saw it launched (or resumed), Unix ms. */
  started_at_ms: number
}

export type AcpEvent =
  /**
   * `parent_tool_use_id` = subagent attribution (claude-agent-acp ≥0.63 with
   * the `subagent-transcript` capability): chunks of a live subagent carry the
   * launching Agent tool call's id and route into its capsule, never the main
   * thread. Absent/null = main-thread content (every other agent, and Claude
   * main-thread chunks).
   */
  | { type: "content_delta"; text: string; parent_tool_use_id?: string | null }
  | { type: "thinking"; text: string; parent_tool_use_id?: string | null }
  | {
      type: "claude_sdk_message"
      session_id: string
      message: unknown
    }
  | {
      type: "tool_call"
      tool_call_id: string
      title: string
      kind: string
      status: string
      content: string | null
      raw_input: string | null
      raw_output: string | null
      locations?: unknown
      meta?: unknown
      /** Present iff agent attached images (e.g. codex-acp v0.14+ image gen). */
      images?: ToolCallImageWire[]
    }
  | {
      type: "tool_call_update"
      tool_call_id: string
      title: string | null
      status: string | null
      content: string | null
      raw_input: string | null
      raw_output: string | null
      raw_output_append?: boolean
      locations?: unknown
      meta?: unknown
      /**
       * Wire-level partial update: present means "replace prior images with
       * this vec", absent means "preserve prior images". Mirrors the
       * `Option<Vec<...>>` semantics on the Rust side.
       */
      images?: ToolCallImageWire[]
    }
  | {
      type: "permission_request"
      request_id: string
      tool_call: unknown
      options: PermissionOptionInfo[]
      /**
       * How many FURTHER permission requests are queued behind this card. Only
       * one card shows at a time, so this is what tells the user "the agent is
       * waiting on me three more times" instead of leaving the rest looking
       * like a hang. Optional: absent on pre-#442 persisted envelopes.
       */
      queued?: number
    }
  | {
      type: "permission_resolved"
      request_id: string
      /** The option that took effect; absent when the request was withdrawn or drained. */
      option_id?: string
      /** Who gave the answer that took effect; absent exactly when `option_id` is. */
      origin?: PermissionAnswerOrigin
    }
  | {
      /**
       * What an answer decided about the card's tool call. Follows the
       * `permission_resolved` that retired the card, only for answers.
       */
      type: "tool_approval"
      approval: ToolApprovalInfo
    }
  | {
      /**
       * Depth-only update: a new request queued up behind the visible card,
       * which publishes no `permission_request` of its own. Without this the
       * card's `queued` count would go stale.
       */
      type: "permission_queue_depth"
      depth: number
    }
  | {
      type: "turn_complete"
      session_id: string
      stop_reason: string
    }
  | {
      // Synthetic notification-only event (chat-channel "user message" push).
      // The frontend reducer has no case for it — it is consumed backend-side.
      type: "user_prompt_sent"
      text_preview: string
    }
  | {
      type: "session_started"
      session_id: string
    }
  | {
      type: "conversation_linked"
      conversation_id: number
      folder_id: number
    }
  | {
      // Agent published a live ACP session title. The backend writes the
      // conversation row and broadcasts `conversation://changed`; the
      // frontend does not apply this event itself.
      type: "native_session_title"
      title: string
    }
  | {
      // Claude `/clear` rolled the on-disk transcript to a new uuid. The
      // backend re-points conversation.external_id; the frontend does not
      // apply this event itself.
      type: "transcript_rolled_over"
      transcript_id: string
    }
  | {
      // Cowork fork: the agent began / finished a turn no prompt asked for.
      // The backend writes the conversation row; the frontend does not apply
      // this event itself (the row change arrives as
      // `conversation_status_changed`).
      type: "background_turn"
      running: boolean
    }
  | {
      type: "conversation_status_changed"
      conversation_id: number
      status: ConversationStatus
    }
  | {
      type: "session_modes"
      modes: SessionModeStateInfo
    }
  | {
      type: "session_config_options"
      config_options: SessionConfigOptionInfo[]
    }
  | {
      // The agent settled a `session/set_config_option` somewhere other than
      // where the pick asked. Correlated backend-side (see the Rust
      // `ConfigOptionRejected`) because only that side can tell a request's
      // answer from an unsolicited option update. `requested` / `actual` are
      // display labels, already resolved against the option's value list.
      type: "config_option_rejected"
      config_id: string
      option_name: string
      requested: string
      actual: string
      /** The same two as RAW value ids — what `agent-label-vocabulary` keys on.
       *  Optional so a client stays compatible with a server that predates
       *  them. */
      requested_value?: string
      actual_value?: string
    }
  | {
      // Cowork fork: where a model switch the user asked for stands (see the
      // Rust `acp::model_switch`). One per phase.
      type: "model_switch"
      switch: ModelSwitchInfo
    }
  | {
      type: "selectors_ready"
    }
  | {
      type: "prompt_capabilities"
      prompt_capabilities: PromptCapabilitiesInfo
    }
  | {
      type: "fork_supported"
      supported: boolean
    }
  | {
      type: "mode_changed"
      mode_id: string
    }
  | {
      type: "plan_update"
      entries: PlanEntryInfo[]
    }
  | {
      type: "status_changed"
      status: ConnectionStatus
    }
  | {
      type: "error"
      message: string
      agent_type: string
      /** Stable backend error identifier for localization (e.g. "initialize_timeout"). */
      code: string | null
      /**
       * Diagnostic evidence for errors the backend *inferred* rather than
       * received — the `turn_failed_empty*` family, where the agent reported
       * success and the wire carried no error. Agent stderr tail plus a
       * summary of updates the backend could not parse.
       *
       * Already redacted and length-bounded by the backend. Render it in the
       * alert detail only: it must not reach the OS notification or the
       * connection-status tooltip.
       */
      details?: string | null
    }
  | {
      // codex-acp #289: a retryable turn error that keeps the turn alive (codex
      // auto-retries). NOT a turn failure — rendered as a transient retry
      // indicator that reuses the Claude API-retry banner and clears at the
      // next turn boundary. `error_status` is the HTTP status when codex's
      // `codexErrorInfo` carried one. With AIR advertised, codex 1.2+ replaces
      // this channel with severity-"warning" `session_failure` records, so it
      // now serves only legacy paths.
      //
      // pi shares this channel (#525): pi-acp announces `auto_retry_start` as
      // ordinary prose, so the backend classifies it out of the transcript and
      // routes it here. pi sends an EMPTY `message` — it forwards no error text,
      // only the counters below — and the banner renders its own localized line
      // in that case. All three counters are absent for codex, which reports
      // none of them.
      type: "turn_retrying"
      message: string
      error_status?: number
      attempt?: number
      max_retries?: number
      retry_delay_ms?: number
    }
  | {
      // JetBrains AIR typed session failure upsert
      // (`_meta.jetbrains.air.sessionFailure`, claude-agent-acp 0.67+/
      // codex-acp 1.2+; published because codeg advertises the client
      // capability). Wire carries UPSERTS ONLY — the reducer applies the same
      // monotonic id+revision merge as the backend snapshot store, and infers
      // resolution (warnings settle at turn boundaries; errors stay active).
      type: "session_failure"
      record: SessionFailureRecord
    }
  /**
   * One ACP Session Notice (claude-agent-acp 0.81+/codex-acp 1.13+; published
   * because codeg advertises `clientCapabilities.session.notices`).
   *
   * NOT a record — no id, no revision, no history position, and never replayed
   * (the backend drops these on the replay seam). Every emission is a distinct
   * event, so the consumer raises a toast rather than merging anything. The
   * `warning`/`error` mirror into `sessionFailures` is a presentation choice
   * made in `acp-connections-context`, not something the wire carries.
   */
  | {
      type: "session_notice"
      notice: SessionNotice
    }
  /**
   * Plugins Claude Code could not load (CLI 2.1.283+, see `PluginLoadFailure`).
   * The backend reads them off the raw SDK stream's `system/init` frames and
   * forwards a set once per connection, again only when it changes. NOT
   * replayed and not kept in the snapshot — like a notice, it is an event.
   */
  | {
      type: "plugin_load_failures"
      failures: PluginLoadFailure[]
    }
  /**
   * A JetBrains AIR async-task delta (claude + codex, and Grok workflows
   * translated to the same shape — see `AsyncTaskDelta`).
   * PARTIAL by design: the reducer merges it into the connection's task table
   * by the same rule the backend snapshot applies, and only a `spawned` delta
   * may create a row.
   */
  | {
      type: "async_task"
      delta: AsyncTaskDelta
    }
  | {
      type: "session_load_failed"
      session_id: string
      message: string
      /**
       * Stable backend identifier: `"resource_not_found"`,
       * `"session_unavailable"`, `"session_archived"`, `"session_busy"`, or
       * `"provider_mismatch"`.
       *
       * `"provider_mismatch"` does not mean gone either: codex (0.166+) keeps a
       * conversation on the model provider it started with and refuses it under
       * any other, and switching back opens it. `message` is then codex's own
       * sentence, which names both providers.
       *
       * The first three mean the session is gone. `"session_busy"` does not —
       * another live holder has it open (another Codex client — the app, the
       * CLI or an IDE extension — or, for about a minute after a fork, the
       * forking session, until codex unloads the parent it closed; for Kimi
       * Code, another Kimi process on the same home until it has been idle
       * for 3 s), and it clears when that one lets go.
       */
      code: string
    }
  | {
      type: "available_commands"
      commands: AvailableCommandInfo[]
    }
  | {
      type: "usage_update"
      used: number
      size: number
    }
  /**
   * The prompt the agent predicts the user will send next (claude-agent-acp
   * 0.92.0's `_meta.promptSuggestions`), offered as gray text in the empty
   * composer; Tab fills it in. `null` withdraws the one held. Current state,
   * like `usage_update`: the snapshot carries the last one, and a new prompt
   * clears it.
   */
  | {
      type: "prompt_suggestion"
      text: string | null
    }
  /**
   * Claude Code's Remote Control turned on (an object) or off (`null`), read
   * from claude-agent-acp 0.93.0's reply to a `/remote-control` prompt.
   * Current state, like `prompt_suggestion`: the snapshot carries it while it
   * is on.
   */
  | {
      type: "remote_control"
      remote_control: RemoteControlInfo | null
    }
  /**
   * Cowork 加的（#2105）：「目标在跑」变了（最后一次目标快照是「在跑」为真，
   * 暂停、完成、清除为假）。当前状态，只在值变了时发；快照在跑时带上它。
   */
  | {
      type: "goal_active"
      goal_active: boolean
    }
  /**
   * Out-of-turn activity surfaced from the agent's own session transcript by
   * the backend watcher (Claude only): async sub-agent / background-shell
   * `<task-notification>` completions, the agent's continued work after them,
   * and cron//loop autonomous turns (which produce no wire events at all).
   * `turns` are UPSERTs keyed by `MessageTurn.id` into the conversation
   * runtime store's background overlay; `settled` entries each raise one OS
   * notification; `outstanding` mirrors into the connection for the idle-sweep
   * exemption, and `outstanding_tasks` — the same tasks one by one, the
   * producer's WHOLE current set on every event (absent = none) — feeds the
   * composer's running list.
   */
  | {
      type: "background_activity"
      session_id: string
      turns?: MessageTurn[]
      outstanding: number
      outstanding_tasks?: BackgroundOutstandingTask[]
      settled?: BackgroundSettledInfo[]
      watermark: number
    }
  /**
   * A live progress tick for a background sub-agent whose launch card has left
   * the live message (Grok: its launching turn ended, or a later turn runs).
   * `meta` is merged into the launch card's own `meta` in memory, the way a
   * settle rewrites its lifecycle marker; nothing is persisted.
   */
  | {
      type: "background_task_progress"
      session_id: string
      tool_use_id: string
      task_id: string
      meta: Record<string, unknown>
    }
  /**
   * A `delegate_to_agent` MCP tool call from the parent agent has spawned a
   * child sub-session and the child's prompt is in flight. Emitted as soon as
   * the broker registers the pending call. Frontend uses this to build the
   * parent ↔ child mapping the delegation row reads.
   */
  | {
      type: "delegation_started"
      parent_connection_id: string
      parent_tool_use_id: string
      child_connection_id: string
      child_conversation_id: number
      agent_type: AgentType
      /** Bounded preview of the delegated task text. Labels the card on
       *  hosts whose parent tool call never carries the arguments in
       *  `raw_input` (Cursor). Optional for older-backend tolerance. */
      task_preview?: string | null
      /** Broker-minted task id (the `task_id=` embedded in the running ack). */
      task_id?: string | null
      /** The assistant the child runs as (`agent_type` is then its agent).
       *  Absent for a plain agent delegation. */
      assistant_id?: number | null
      assistant_name?: string | null
      /** 只在从快照补出来的事件上有：委托开始的时刻（本机时钟的毫秒），由快照的
       *  已跑时长换算（#3261）。服务器实时发的事件不带。 */
      started_at_ms?: number
    }
  /**
   * The child sub-session has finished (or errored / timed out / been
   * canceled). The MCP tool_result has been delivered to the parent agent;
   * frontend settles the delegation row from "running" to ok/err.
   */
  | {
      type: "delegation_completed"
      parent_connection_id: string
      parent_tool_use_id: string
      child_connection_id: string
      child_conversation_id: number
      /** Child agent type. Carried so a frontend that missed the
       *  `delegation_started` event (mounted mid-flight, reconnect, or
       *  snapshot replay) can bind the correct agent instead of a default. */
      agent_type: AgentType
      result: DelegationResultSummary
      /** Mirrors `delegation_started`'s assistant identity. */
      assistant_id?: number | null
      assistant_name?: string | null
    }
  /**
   * A codeg delegation of this (parent) connection started (`running`) or
   * reached a terminal state. Lifecycle accounting only: unlike the two events
   * above it also covers a delegation whose parent tool call couldn't be
   * identified (no card), which still dies with its parent.
   */
  | {
      type: "delegation_child_running"
      child_connection_id: string
      running: boolean
    }
  /**
   * The user's submitted prompt, broadcast on the connection stream so OTHER
   * clients viewing this conversation synthesize the user turn in real time.
   * The sending client renders its own optimistic turn and ignores this echo.
   * Emitted only for root sends (delegation children synthesize kickoff text
   * separately).
   */
  | {
      type: "user_message"
      message_id: string
      blocks: UserMessageBlock[]
    }
  /**
   * The user submitted a live-feedback note while the agent is mid-turn (the
   * `check_user_feedback` steering path). Broadcast so every client viewing
   * this conversation renders the pending note; also captured in the snapshot.
   */
  | {
      type: "feedback_submitted"
      item: FeedbackItem
    }
  /**
   * The agent read one or more pending feedback notes via `check_user_feedback`.
   * Carries the note ids + the delivery instant; clients flip those notes to
   * `delivered` (they already hold the text from `feedback_submitted` / snapshot).
   */
  | {
      type: "feedback_consumed"
      ids: string[]
      delivered_at: string
    }
  /**
   * An agent called `ask_user_question`: a blocking multiple-choice prompt the
   * user must answer. Broadcast so every client renders the interactive card
   * above the input box; also captured in the snapshot for mid-turn attach.
   */
  | {
      type: "question_request"
      question_id: string
      questions: QuestionSpec[]
    }
  /**
   * A pending question was answered (from any client) or canceled (tool call
   * aborted / connection drained). Clients clear the matching card.
   */
  | {
      type: "question_resolved"
      question_id: string
    }
  /**
   * A Grok `exit_plan_mode` call: the agent finished planning and is blocked on
   * the user's approval of the plan. Broadcast so every client renders the
   * interactive plan-approval card; also captured in the snapshot for attach.
   */
  | {
      type: "plan_approval_request"
      approval_id: string
      tool_call_id: string
      plan_markdown: string
    }
  /**
   * A pending plan approval was answered (from any client) or canceled
   * (connection drained). Clients clear the matching card.
   */
  | {
      type: "plan_approval_resolved"
      approval_id: string
    }
  /**
   * The agent's effective settings (env vars / model provider / native config)
   * changed AFTER this connection spawned, so the running process is still on
   * its launch-time config. The frontend shows a "restart to apply" banner.
   * `stale: false` means a prior drift was reverted (the setting was changed
   * back) and the banner should clear. Mirrored into `LiveSessionSnapshot` so a
   * snapshot attach (reconnect, refresh, new tile) recovers the state.
   */
  | {
      type: "session_config_stale"
      stale: boolean
      kind: ConfigStaleKind
    }

/** Which settings surface drifted (mirror of Rust `ConfigStaleKind`), used to
 *  word the "restart to apply" banner. */
export type ConfigStaleKind = "agent_config" | "model_provider"

/** A block of a broadcast user prompt (mirror of Rust `UserMessageBlock`).
 *  Narrower than the persisted `ContentBlock`: only what a viewer needs to
 *  render the user turn. Resource/resource-link prompt blocks are folded into
 *  `text` markdown links backend-side. */
export type UserMessageBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mime_type: string }

/**
 * Mirror of Rust `DelegationResultSummary`. `kind` discriminates Ok vs Err;
 * Ok carries `duration_ms` (broker-measured) and an optional `text_preview`
 * (≤ ~2 KiB of the child's final assistant text, so the parent card can render
 * the result inline without re-fetching the child session); Err carries a
 * stable code from the `DelegationError` taxonomy (e.g. `"timeout"`,
 * `"canceled"`).
 */
export type DelegationResultSummary =
  | { kind: "ok"; duration_ms: number; text_preview?: string | null }
  | { kind: "err"; error_code: string }

/**
 * Wire envelope for all ACP events. JSON shape is flat via Rust's serde
 * flatten: { seq, connection_id, type, ...variant fields }. Expressed in TS
 * as an intersection that distributes over the AcpEvent discriminated union,
 * so `envelope.type` narrows the variant fields just like on AcpEvent.
 *
 * `seq` is a monotonically-increasing per-connection sequence number. Phase 0
 * always emits 0 (placeholder); Phase 1 wires it to the real counter, after
 * which clients use it as a dedup anchor between snapshot fetches and the
 * live event stream (drop events with seq <= last_event_seq from snapshot).
 *
 * 所有 ACP 事件统一通过此 envelope 发出，详见 spec phase 0/1。
 */
export type EventEnvelope = {
  seq: number
  connection_id: string
} & AcpEvent

// --- LiveSessionSnapshot wire types (mirror src-tauri/src/acp/session_state.rs) ---

export type ToolCallStatus = "pending" | "in_progress" | "completed" | "failed"

export type ToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "other"

export type ToolCallOutput =
  | { kind: "text"; content: string }
  | { kind: "error"; message: string }
  | { kind: "json"; value: unknown }

export interface ToolCallState {
  id: string
  kind: ToolKind
  label: string
  status: ToolCallStatus
  input: unknown | null
  output: ToolCallOutput | null
  content: string | null
  /** File locations affected by this tool call. Opaque pass-through. */
  locations: unknown | null
  /** ACP extensibility metadata. Opaque pass-through. */
  meta: Record<string, unknown> | null
  /**
   * Images attached to this tool call (e.g. codex-acp v0.14+ image gen).
   * Persisted on the snapshot so a frontend reconnecting mid-turn / after
   * refresh sees the same image. May be absent on older snapshots.
   */
  images?: ToolCallImageWire[]
  /** 服务器第一次收到这个调用的时间（RFC 3339）。旧版本没有。 */
  started_at?: string | null
  /** 只在快照里、只给没结束的调用：出快照那一刻已经跑了多久（毫秒）。
   *  用本机时钟减去它当计时起点，不拿两台机器的时钟比（#3245）。 */
  elapsed_ms?: number | null
}

export type LiveContentBlock =
  /** `parent_tool_use_id`: see `AcpEvent.content_delta` — subagent attribution. */
  | { kind: "text"; text: string; parent_tool_use_id?: string | null }
  | { kind: "thinking"; text: string; parent_tool_use_id?: string | null }
  | { kind: "tool_call_ref"; tool_call_id: string }
  | { kind: "plan"; entries: unknown }

export interface LiveMessage {
  id: string
  role: MessageRole
  content: LiveContentBlock[]
  started_at: string
}

export interface PendingPermissionState {
  request_id: string
  tool_call_id: string
  /**
   * Raw ACP tool_call JSON forwarded from the agent (rawInput / content /
   * locations / patch / plan all preserved). Frontend's
   * `parsePermissionToolCall` consumes this directly to render the approval
   * dialog after a refresh; flattening to a description loses everything
   * except the title.
   */
  tool_call: unknown
  options: PermissionOptionInfo[]
  created_at: string
  /** Requests queued behind this card; kept live by `permission_queue_depth`. */
  queued?: number
}

/**
 * Snapshot-recoverable record of an in-flight (running) sub-agent delegation,
 * keyed by `parent_tool_use_id`. Mirror of Rust `ActiveDelegationState`. Only
 * running delegations are carried here — completed ones are removed (recovered
 * instead from the child's persisted DB row via `inject_delegation_meta`, or
 * the live `DelegationProvider` binding). Unlike `active_tool_calls`, these
 * survive the parent's `TurnComplete`, so a web/server client can recover the
 * running parent↔child binding from the snapshot on any attach — even when it
 * missed the transient `delegation_started` event.
 */
export interface ActiveDelegationState {
  parent_tool_use_id: string
  child_connection_id: string
  child_conversation_id: number
  agent_type: AgentType
  /** Task label + broker task id mirrored from `delegation_started` so a
   *  snapshot re-attach reseeds the binding WITH its label (required on
   *  hosts whose tool call `raw_input` never carries the arguments). */
  task_preview?: string | null
  task_id?: string | null
  /** The assistant the child runs as, mirrored for the same reason. */
  assistant_id?: number | null
  assistant_name?: string | null
  /** 服务器第一次收到这个委托的时间（RFC 3339）。旧版本没有。 */
  started_at?: string | null
  /** 只在快照里：出快照那一刻委托已经跑了多久（毫秒）。用本机时钟减去它当
   *  委托卡计时的起点，不拿两台机器的时钟比（#3261）。 */
  elapsed_ms?: number | null
}

/** Lifecycle of a live-feedback note (mirror of Rust `FeedbackStatus`). */
export type FeedbackStatus = "pending" | "delivered"

/**
 * A user-submitted live-feedback ("steering") note (mirror of Rust
 * `FeedbackItem`). Turn-scoped: the backend clears the set when the next turn's
 * `user_message` arrives. `delivered_at` is set once the agent reads it.
 */
export interface FeedbackItem {
  id: string
  text: string
  created_at: string
  status: FeedbackStatus
  delivered_at?: string | null
  /** What the user actually sent, when the note carried more than plain text
   *  (image attachments). Absent for a text-only note — every pull-channel one,
   *  and the historical native one — where `text` is the whole message.
   *
   *  Needed because `text` is the DISPLAY form the composer collapses a draft
   *  into, so a steered image would otherwise reach the live transcript as
   *  words about an image. Backend-projected by `user_blocks_from_prompt`
   *  after hydration, the same shape `user_message` broadcasts. */
  blocks?: UserMessageBlock[] | null
}

/** Snapshot of the most recent ACP runtime error. */
export interface SessionLastError {
  message: string
  code?: string | null
  /** Mirrors `AcpEvent` error `details`; already redacted by the backend. */
  details?: string | null
}

/**
 * One JetBrains AIR typed session failure record (mirror of Rust
 * `SessionFailureRecord`; claude-agent-acp 0.67+/codex-acp 1.2+, published
 * only because codeg advertises `clientCapabilities._meta.jetbrains.air`).
 *
 * The wire carries UPSERTS ONLY: a record is revised in place through
 * `id`+`revision` (per-id, from 1), and adapters never publish resolution —
 * consumers reject `revision <=` the stored one and infer lifecycle
 * themselves (see `lib/session-failures.ts`): severity-"warning" records
 * settle at CLEAN (`end_turn`) turn ends only — a cancelled/failed exit did
 * not recover, and a failed turn's terminal record arrives just before its
 * `turn_complete` (riding the prompt response) as a same-id higher-revision
 * error escalation — while severity-"error" records stay active until the
 * user acts (a new prompt settles everything; a recurrence re-arms via a
 * higher revision on the same id). Entries are retained resolved so each
 * doubles as its id's revision watermark — dropping one would let a delayed
 * stale upsert resurrect it.
 */
/**
 * One ACP Session Notice (mirror of Rust `SessionNotice`) — fire-and-forget
 * advisory text from the Session Notices RFD.
 *
 * Replaces, on connections that advertise the capability, the `**bold label:**`
 * agent-message line both adapters used to fold these into, and it OUTRANKS the
 * AIR advisory lane — which is why `warning`/`error` notices are mirrored into
 * a synthetic {@link SessionFailureRecord} so the banner keeps working.
 */
export interface SessionNotice {
  /** `info` | `warning` | `error` today; an unrecognized level renders as
   *  `info` rather than being dropped. */
  severity: string
  /** Adapter-authored, non-empty, in the adapter's own English — passed through
   *  verbatim, exactly as `SessionFailureRecord.title` already is. */
  title: string
  description?: string | null
}

/**
 * One entry of Claude Code's `system/init.plugin_errors` (CLI 2.1.283+): a
 * plugin that did not load, or loaded without one of its components.
 */
export interface PluginLoadFailure {
  /** `name@marketplace`, or the positional `inline[N]` / `synced[N]` tag of a
   *  directory entry that failed before it had a name. */
  plugin: string
  /** The CLI's category, from an open set (`path-not-found`, `generic-error`,
   *  `manifest-validation-error`, `dependency-unsatisfied`, …). */
  kind: string
  /** CLI-authored English, shown verbatim. */
  message: string
  /** The entry's path, for a directory entry that did not load at all. */
  path?: string | null
}

/**
 * Cowork 加的（#1120）：「本轮失败」那一行是哪一类失败。`connection_lost`：智能体
 * 底下的进程没了、连接断了（connection 类、建议开新会话的 error 级失败记录），
 * 要重新连上才能接着用。Rust `acp::turn_failure::KIND_CONNECTION_LOST`。
 */
export type TurnErrorKind = "connection_lost"

export interface SessionFailureRecord {
  id: string
  /** Per-id upsert revision, from 1. */
  revision: number
  /** AIR category — `connection|access|limit|request|service|unknown` today;
   *  unrecognized values fall back to the `unknown` rendering. */
  category: string
  /** `"warning"` (transient, auto-recovering) or `"error"` (terminal). */
  severity: string
  /** Adapter-authored user-facing text; may be empty (the banner then falls
   *  back to the localized category label). */
  title: string
  details?: string | null
  /** Suggested recovery actions — subset of `retry|login|new_session` today;
   *  unrecognized entries are not rendered. */
  actions?: string[]
  /** Client-inferred lifecycle (never on the wire). */
  resolved?: boolean
  /** Set when the USER closed the strip (client-local, never on the wire).
   *  Implies `resolved`, but must NOT render as "recovered": the incident was
   *  silenced, not fixed — saying otherwise would be a lie whenever the
   *  connection is still down. */
  dismissed?: boolean
}

/**
 * Cumulative cost of one async task (mirror of Rust `AsyncTaskUsage`). All
 * three counters are present together or the object is absent — the adapter
 * drops a partial one.
 */
export interface AsyncTaskUsage {
  total_tokens: number
  tool_uses: number
  duration_ms: number
}

/**
 * One JetBrains AIR async task (mirror of Rust `AsyncTaskRecord`;
 * claude-agent-acp 0.73+ and codex-acp 1.10+, published only because codeg
 * advertises the `asyncTasks` AIR capability — plus Grok's background
 * workflows, which the backend translates from Grok's own `workflow_updated`).
 *
 * The agent's NON-AGENT background work: Claude's background shells, workflows
 * and monitors; codex's background terminals; Grok's workflows. Sub-agents are
 * excluded by the adapters themselves. This is the MERGED row, not a wire
 * frame — the adapter announces a task once and then revises it with partial
 * deltas (`AsyncTaskDelta`), and the reducer applies the same merge as the
 * backend's `SessionState::apply_event` so a client hydrating from the snapshot
 * and one that saw every delta agree.
 *
 * codex fills in far less than claude: no `description`, `usage` or
 * `output_file_path`, and `task_id` simply EQUALS `tool_call_id` for a
 * root-session task. Every one of those is optional by design, so the strip
 * degrades to a name-only row rather than rendering blanks.
 */
export interface AsyncTaskRecord {
  task_id: string
  /** Adapter-authored label — claude: the workflow name, else the description;
   *  codex: the launching tool call's title, else the raw command; Grok: the
   *  workflow name. */
  name: string
  /** Already friendly: `shell` | `workflow` | `monitor` | `task`, or an
   *  unmapped future value rendered as itself. NOT the SDK's raw type.
   *  codex publishes `shell` for every background terminal. claude 0.97.0+
   *  publishes `turn` for a turn Claude Code started on its own
   *  (`AUTONOMOUS_TURN_TASK_TYPE`), and 0.98.0+ `monitor` for the task of a
   *  `Monitor` call. */
  task_type: string
  description: string
  /** Whether the task earns its own transcript card upstream. The strip renders
   *  either way and does not read this today; `false` marks work already drawn
   *  as an ordinary tool call (a background `Bash` is). */
  show_in_transcript: boolean
  /** Whether `_session/async_task/stop` is offered for this task. Always
   *  `false` for Grok, which has no such request, and for a Claude Code
   *  monitor (claude-agent-acp 0.98.0+), which the adapter will not stop. */
  can_stop: boolean
  /** `running` | `paused` | `completed` | `failed` | `stopped`. Anything
   *  outside the terminal three is treated as still live. */
  state: string
  summary?: string | null
  last_tool_name?: string | null
  usage?: AsyncTaskUsage | null
  /** Absolute path to the task's output file, when the adapter recovered one. */
  output_file_path?: string | null
  /** The tool call this task belongs to, when it has one. */
  tool_call_id?: string | null
  /** The phase a multi-step task is in (a Grok workflow's current phase).
   *  Empty = none right now. */
  phase?: string | null
  /** The child agent the task is running right now (a Grok workflow's current
   *  agent). Empty = none right now. */
  current_agent?: string | null
}

/**
 * One async-task delta as it arrived on the wire (mirror of Rust
 * `AsyncTaskDelta`). `task_id` says which row, `spawned` says whether this
 * frame may CREATE one, and every other field is an optional revision —
 * ABSENT MEANS UNCHANGED, never "clear it".
 */
export interface AsyncTaskDelta {
  task_id: string
  /** True only for a frame carrying a task's identity: AIR's
   *  `async_task_spawned`, and every Grok workflow frame (each restates the
   *  whole run). A delta naming an unknown task is dropped rather than
   *  creating a nameless placeholder row. */
  spawned: boolean
  name?: string | null
  task_type?: string | null
  description?: string | null
  show_in_transcript?: boolean | null
  can_stop?: boolean | null
  state?: string | null
  summary?: string | null
  last_tool_name?: string | null
  usage?: AsyncTaskUsage | null
  output_file_path?: string | null
  tool_call_id?: string | null
  /** Grok restates its whole workflow on every frame, so an EMPTY string here
   *  means "none any more" — absent still means unchanged. */
  phase?: string | null
  current_agent?: string | null
}

/** Cowork fork: one model switch (the Rust `ModelSwitchInfo`). */
export interface ModelSwitchInfo {
  /** The same across the phases of one switch. */
  id: string
  config_id: string
  phase: ModelSwitchPhase
  /** The model in effect when it was asked for, and the one asked for. */
  from_value: string
  from_name: string
  to_value: string
  to_name: string
  /** `failed` only. `agent_error` and `refused` carry the agent's words in
   *  `detail` (a refusal was already reported as its own error), `not_adopted`
   *  the name of the model the agent still reports. */
  failure?: "no_answer" | "agent_error" | "refused" | "not_adopted"
  detail?: string
  /** Whether it waited for a running reply to end first. */
  after_turn?: boolean
  /** When this phase was reached (RFC 3339). */
  at: string
  conversation_id?: number
}

export type ModelSwitchPhase =
  | "pending"
  | "after_turn"
  | "applied"
  | "failed"
  | "cancelled"
  // Not switches: which model answered (the Rust `acp::model_answer`). A reply
  // by another model (`to_*`) than the selected one (`from_*`), and the
  // selected one answering again after that.
  | "answered_by_other"
  | "answered_as_picked"

export interface LiveSessionSnapshot {
  connection_id: string
  conversation_id: number | null
  folder_id: number | null
  status: ConnectionStatus
  external_id: string | null
  live_message: LiveMessage | null
  active_tool_calls: ToolCallState[]
  pending_permission: PendingPermissionState | null
  /** Awaiting-answer `ask_user_question`, recoverable on mid-turn attach.
   *  Absent (omitted) when no question is pending. */
  pending_question?: PendingQuestionState | null
  /** Awaiting-decision Grok `exit_plan_mode` approval, recoverable on mid-turn
   *  attach. Absent (omitted) when no approval is pending. */
  pending_plan_approval?: PendingPlanApprovalState | null
  /** In-flight user prompt for the current turn — lets a client attaching
   *  mid-turn render the user turn. Absent (omitted) when no turn is in flight. */
  pending_user_message?: {
    message_id: string
    blocks: UserMessageBlock[]
  } | null
  /** Live sub-agent delegations recoverable from the snapshot. May be absent
   *  on older server payloads (then treated as `[]`). */
  active_delegations?: ActiveDelegationState[]
  /** Child connection ids of every codeg delegation still running, card or
   *  not (see `delegation_child_running`). Absent when empty / on older
   *  servers (then treated as `[]`). */
  delegated_children?: string[]
  /** Live-feedback notes for the current turn. Absent on older payloads /
   *  when empty (then treated as `[]`). */
  feedback?: FeedbackItem[]
  /** Launched-but-unresolved background tasks (async sub-agents / background
   *  shells) accounted from the transcript. Lets a client attaching
   *  mid-episode recover the pending count the one-shot `background_activity`
   *  events won't replay. Absent / omitted when zero. */
  background_outstanding?: number
  /** Those tasks one by one (see `BackgroundOutstandingTask`). Absent /
   *  omitted when empty. */
  background_outstanding_tasks?: BackgroundOutstandingTask[]
  /** Whether this agent has the `check_user_feedback` tool (fixed at launch).
   *  The frontend gates the feedback bar on this — the agent's real capability —
   *  not the (possibly later-toggled) global setting. Absent → `false`. */
  feedback_tool_available?: boolean
  /** Whether feedback notes ride the native `_session/steering` push channel
   *  (synthesized backend-side from advertisement + registry policy + runtime
   *  version proof — the frontend must NOT re-derive it from agent type).
   *  Absent → `false`. */
  native_steering_available?: boolean
  modes: SessionModeStateInfo | null
  current_mode: string | null
  config_options: SessionConfigOptionInfo[] | null
  /** Cowork fork: the model switch under way, if any. Absent when none is. */
  model_switch?: ModelSwitchInfo | null
  prompt_capabilities: PromptCapabilitiesInfo | null
  usage: SessionUsageUpdateInfo | null
  /** The follow-up prompt the agent last predicted (see the
   *  `prompt_suggestion` event). Absent when there is none. */
  prompt_suggestion?: string | null
  /** Claude Code's Remote Control while it is on (see the `remote_control`
   *  event). Absent when it is off. */
  remote_control?: RemoteControlInfo | null
  /** Cowork 加的（#2105）：目标在跑（见 `goal_active` 事件）。不在跑时省略。 */
  goal_active?: boolean
  fork_supported: boolean
  available_commands: AvailableCommandInfo[]
  selectors_ready: boolean
  /** Whether the running session is on stale (launch-time) config after a later
   *  settings save. Absent on older server payloads (then treated as `false`). */
  config_stale?: boolean
  /** Which settings surface drifted; present only while `config_stale`. */
  config_stale_kind?: ConfigStaleKind | null
  /** Latest agent/runtime error recoverable after reconnect. */
  last_error?: SessionLastError | null
  /** AIR typed session failure table — resolved entries and their revision
   *  watermarks included, so an attaching client seeds the same monotonic
   *  merge the live path applies. Absent while empty (the common case). */
  session_failures?: SessionFailureRecord[]
  /** The connection's recent approval records, oldest first, one per tool
   *  call. Absent while empty (the common case). */
  tool_approvals?: ToolApprovalInfo[]
  /** AIR async tasks, merged. Terminal rows included: they carry the ids the
   *  subsequent live deltas revise, so a client seeded without them would
   *  re-create a settled task as a running one on its next correction. Absent
   *  while empty (the common case). */
  async_tasks?: AsyncTaskRecord[]
  /** Goal-control action vocabulary the goal card gates its buttons on: the
   *  advertised `_meta.goal.actions` for neutral-goal adapters (claude has no
   *  "pause"), else the legacy ["pause","clear"] pair. `null` while the
   *  connection is still initializing (nothing known yet — stay fail-closed
   *  and re-read); absent only on a server too old to carry the field. */
  goal_actions?: string[] | null
  event_seq: number
}

// Connection info returned by acp_list_connections
export interface ConnectionInfo {
  id: string
  agent_type: AgentType
  status: ConnectionStatus
}

// Live connection bound to a conversation, returned by
// acp_find_connection_for_conversation. `null` means no live connection (read
// persisted detail instead of attaching). `event_seq` is the connection's
// progress at discovery time — informational only; viewers always cold-attach
// (full snapshot, no cursor), since they've applied no prior events.
export interface ConversationConnectionInfo {
  connection_id: string
  event_seq: number
}

/** #2101：`acp_restart_connection` 的结果（后端 `RestartOutcome`）。 */
export interface AcpRestartOutcome {
  /** 这个会话现在的连接。 */
  connectionId: string
  /** 请求带去的旧连接 id。 */
  previousConnectionId: string | null
  /** 这次请求真的断开旧进程、起了新进程；`false` 是别的窗口已经重启过，
   *  直接给了当前连接。 */
  restarted: boolean
}

/** #2101：重启完成后后端广播的频道（后端 `CONNECTION_RESTARTED_EVENT`）。 */
export const CONNECTION_RESTARTED_EVENT = "acp://connection-restarted"

/** #2101：[`CONNECTION_RESTARTED_EVENT`] 的载荷（后端 `ConnectionRestartedEvent`）。 */
export interface ConnectionRestartedEvent {
  oldConnectionId: string
  newConnectionId: string
  conversationId: number | null
  /** 发起重启的窗口自编的 id，用来认出是不是自己发起的。 */
  restartId: string | null
}

// ACP agent info returned by acp_list_agents
export interface AcpAgentInfo {
  agent_type: AgentType
  /**
   * Whether this agent has a codeg-known skill store — every built-in, and
   * custom agents that declared the shared `.agents/skills` store. Gates the
   * skills matrices.
   */
  skills_capable: boolean
  registry_id: string
  registry_version: string | null
  /**
   * Whether "install a specific version" can actually fetch that version.
   *
   * NOT the same as `registry_version != null`, which is what this page used to
   * infer it from: a binary agent's custom install substitutes the requested
   * version into the pinned download URL, and Antigravity's URLs carry a Google
   * build id rather than its registry version — so the substitution is a no-op
   * and the install would relabel the same bytes under a version that was never
   * fetched. The backend answers per-platform.
   */
  supports_custom_version: boolean
  name: string
  description: string
  available: boolean
  distribution_type: string
  /**
   * Whether codeg's entry for this agent is a third-party ACP *adapter*
   * wrapping a vendor CLI of a different name (Claude Code → claude-agent-acp,
   * Codex → codex-acp). Surfaces without a preflight result use it to say "the
   * ACP adapter isn't installed" rather than "the agent isn't" — the single
   * most-reported confusion.
   */
  is_acp_adapter: boolean
  /**
   * The vendor's install page for an agent codeg launches but never installs
   * (`distribution_type === "system"`, e.g. Kiro CLI). Absent for every agent
   * codeg installs itself.
   */
  install_url?: string | null
  /** Whether that install can be upgraded from Settings through the vendor's
   * own updater (`acpUpdateSystemAgent`). */
  supports_self_update?: boolean
  /**
   * For custom agents, where the definition came from ("registry" | "manual");
   * null for built-ins. A manual definition's registry_version is user-typed,
   * so the version-status check shows only the local version for those.
   */
  custom_source: string | null
  enabled: boolean
  sort_order: number
  installed_version: string | null
  env: Record<string, string>
  /**
   * The RESOLVED `CODEG_ACP_HOST_TOOLS` verdict: whether the next launch hands
   * the `fs/*` + `terminal/*` channels — and, with them, codeg-mcp's delegation
   * tools — back to the agent. Resolved by the same Rust function the launch
   * uses, so it covers BOTH the per-agent `env` above and codeg's own process
   * env; reading `env` here would miss the second.
   */
  host_tools_agent_mode: boolean
  config_json: string | null
  config_file_path: string | null
  system_instructions_file_path?: string | null
  system_instructions_content?: string | null
  codex_auth_json: string | null
  codex_config_toml: string | null
  /** Compact structured codex model-catalog source (the custom-model list),
   *  round-tripped into the settings editor. Codex + api-key mode only. */
  codex_model_catalog: string | null
  /** Parsed sandbox / approval keys backing the Codex panel's structured
   * controls. Codex agent only; derived from codex_config_toml. */
  codex_sandbox_settings: CodexSandboxSettings | null
  cline_secrets_json: string | null
  /** Raw ~/.hermes/config.yaml text, for the Hermes panel's advanced editor. */
  hermes_config_yaml: string | null
  /** Raw ~/.grok/config.toml text, for the Grok panel's config-file editor. */
  grok_config_toml: string | null
  /** Parsed scalar settings backing the Grok panel's structured controls. Only
   * populated for the Grok agent; derived from grok_config_toml. */
  grok_settings: GrokSettings | null
  /** Raw ~/.cursor/cli-config.json text, for the Cursor panel's advanced view. */
  cursor_cli_config_json: string | null
  /** Parsed scalar settings backing the Cursor panel's structured controls
   * (sandbox / permission rules; the Run Everything permission mode is a
   * launch flag, not a config key). Cursor agent only. */
  cursor_settings: CursorSettings | null
  /** The /model picker ids codeg adds for its Claude sessions while no model
   *  provider is bound (a bound provider keeps its own in its model JSON).
   *  Claude Code only. */
  claude_model_picker?: string[] | null
  model_provider_id: number | null
  /** While a model provider is bound: the user's own address and models from
   *  before, for the page to put back when it is unbound. No key in it; not
   *  there when nothing was kept, or from an older server. */
  own_endpoint?: OwnEndpoint | null
  /** Display icon for a custom ACP agent — normally an inlined
   *  `data:image/…;base64,…` URL. Always null for built-ins, which ship
   *  hand-drawn marks in `agent-icon.tsx`. */
  icon_url: string | null
}

/** `OwnEndpoint` in src-tauri/src/commands/provider_address.rs. */
export interface OwnEndpoint {
  /** The address and the models by variable name, the ones that were set. */
  env: Record<string, string>
  /** Codex: the provider table config.toml had in use. */
  codex_provider: string | null
  /** Codex: the panel's own model list, as in `codex_model_catalog`. */
  codex_model_catalog: string | null
}

/** Parsed sandbox / approval keys from ~/.codex/config.toml. Serialized
 * snake_case to match AcpAgentInfo.
 *
 * These only matter for turns codex starts SERVER-side — `/goal`, `/review`,
 * `/compact` — because codex-acp attaches its own policy to every ordinary
 * turn from the composer's mode preset. Without them a user on
 * "Agent (full access)" still gets a workspace-write sandbox inside /goal. */
export interface CodexSandboxSettings {
  /** on-request | never, or the retired `untrusted` (read so the panel can say
   * it has to go: codex refuses to load a config carrying it; never written).
   * The legacy `on-failure` spelling is a serde alias of on-request upstream
   * and is normalized on read. Null when absent or when the granular table
   * form is in use. */
  approval_policy: string | null
  /** approval_policy = { granular = { … } } — mutually exclusive with the
   * string form (the upstream enum is externally tagged). */
  granular: CodexGranularApproval | null
  /** read-only | workspace-write | danger-full-access. Null = absent, in which
   * case codex falls back to workspace-write for any directory with a
   * [projects] trust decision (read-only otherwise). */
  sandbox_mode: string | null
  /** [sandbox_workspace_write] — only consulted when the effective mode is
   * workspace-write. */
  workspace_write: CodexWorkspaceWrite
  /** default_permissions is set, so codex resolves permissions through the
   * profile pipeline and IGNORES sandbox_mode entirely. */
  shadowed_by_default_permissions: boolean
  /** A [permissions] profile table exists (a hard startup error upstream when
   * default_permissions is absent). */
  has_permissions_table: boolean
}

/** GranularApprovalConfig upstream. snake_case in BOTH directions (unlike the
 * camelCase parent payload) so one shape serves read and write. All five keys
 * are always written together: sandbox_approval / rules / mcp_elicitations have
 * no upstream default, so a partial table makes codex refuse to load. */
export interface CodexGranularApproval {
  sandbox_approval: boolean
  rules: boolean
  skill_approval: boolean
  request_permissions: boolean
  mcp_elicitations: boolean
}

/** [sandbox_workspace_write]. Every field defaults to false/empty upstream, so
 * codeg writes only the non-default ones. */
export interface CodexWorkspaceWrite {
  /** Extra writable folders. MUST be absolute: codex does not reject a
   * relative entry, it resolves it against CODEX_HOME (so "rel/dir" silently
   * becomes ~/.codex/rel/dir). */
  writable_roots: string[]
  network_access: boolean
  exclude_tmpdir_env_var: boolean
  exclude_slash_tmp: boolean
}

/** Structured-control values the Codex settings panel sends on save, merged
 * format-preservingly onto ~/.codex/config.toml server-side. camelCase on the
 * wire except the nested `granular` object.
 *
 * This is a per-field PATCH, not a snapshot: an ABSENT field leaves its key
 * exactly as the merge base has it. The panel sends the raw config.toml text
 * alongside this patch and the patch is applied last, so carrying the whole
 * group would silently revert any of these keys the user had hand-edited in the
 * raw editor — a surface the panel never parses back into its controls.
 *
 * `approvalPolicy` and `granular` move as a pair (upstream they are one
 * externally tagged key): both absent leaves it, both `null` removes it,
 * exactly one non-null writes that form. For the workspace-write fields, absent
 * leaves the key and `false`/`[]` removes it (identical to codex's defaults). */
export interface CodexSandboxStructuredConfig {
  approvalPolicy?: string | null
  granular?: CodexGranularApproval | null
  sandboxMode?: string | null
  writableRoots?: string[]
  networkAccess?: boolean
  excludeTmpdirEnvVar?: boolean
  excludeSlashTmp?: boolean
}

/** Parsed keys from ~/.grok/config.toml. `null` means the key is absent.
 * Serialized snake_case to match AcpAgentInfo. The stock per-session model is
 * NOT here — it's chosen from the composer. But a codeg-managed custom (BYO
 * endpoint) model IS: it's the `[model.<id>]` block whose id equals
 * [models].default, read back through the custom_* fields. */
export interface GrokSettings {
  default_reasoning_effort: string | null
  permission_mode: string | null
  /** The codeg-managed custom model id ([model.<id>] == [models].default). */
  custom_model_id: string | null
  /** [model.<id>].base_url — null ⇒ Grok's official xAI endpoint. */
  custom_base_url: string | null
  /** [model.<id>].api_key — inline key scoped to the custom endpoint. */
  custom_api_key: string | null
  /** [model.<id>].api_backend — chat_completions | responses | messages. */
  custom_api_backend: string | null
  /** [model.<id>].context_window — context size in tokens. */
  custom_context_window: number | null
  /** [model.<id>].reasoning_efforts — the levels the custom model declares,
   * each the lowercased `value` Grok sends to the provider, in file order.
   * Empty when absent: Grok then only has its own model catalog's levels for
   * this id (never the custom base_url's model list). */
  custom_reasoning_efforts: string[]
  /** The endpoint's other models codeg added beside the managed one: the
   * [model.<id>] tables on codeg's [model_providers.codeg]. */
  custom_extra_models?: string[]
  /** [session].auto_compact_threshold_percent — 0–100 (Grok default 85). */
  auto_compact_threshold_percent: number | null
}

/** Structured-control values the Grok settings panel sends on save. Each
 * non-null value sets its config.toml key; each null removes it. camelCase on
 * the wire to match the request body. A non-empty customModelId writes (or
 * renames to) [model.<id>] + [models].default; empty/null removes the managed
 * block. Within an active model, an empty sub-field omits its key. */
export interface GrokStructuredConfig {
  defaultReasoningEffort: string | null
  permissionMode: string | null
  customModelId: string | null
  customBaseUrl: string | null
  customApiKey: string | null
  customApiBackend: string | null
  customContextWindow: number | null
  /** The custom model's reasoning_efforts levels. Unlike the fields above,
   * null leaves the key as it is (the panel sends levels only once its chips
   * moved, so a list typed into the raw editor survives); an empty list
   * removes it. */
  customReasoningEfforts: string[] | null
  /** The endpoint's other models to offer beside the managed one; null keeps
   * the ones codeg added, a list makes them exactly those. */
  customExtraModels?: string[] | null
  autoCompactThresholdPercent: number | null
}

/** Parsed keys from ~/.cursor/cli-config.json (shared with the Cursor CLI's
 * own /config UI). Only the codeg-managed subset is projected; everything
 * else is preserved verbatim on write. */
export interface CursorSettings {
  /** sandbox.mode — "enabled" | "disabled". */
  sandbox_mode: string | null
  /** permissions.allow rules, e.g. Shell(ls). */
  permissions_allow: string[]
  /** permissions.deny rules. */
  permissions_deny: string[]
}

/** Structured-control values the Cursor settings panel sends on save. Null
 * fields leave the key untouched; non-null fields replace it (lists
 * wholesale; an empty-string scalar removes the key). camelCase on the wire
 * to match the request body. */
export interface CursorStructuredConfig {
  sandboxMode?: string | null
  permissionsAllow?: string[] | null
  permissionsDeny?: string[] | null
}

/** Result of probing for the `ccr` wrapper (Claude Code launcher card). */
export interface ClaudeCcrStatus {
  /** The wrapper exists and is executable. */
  installed: boolean
  /** `<home>/.claude-relay/bin/ccr` — reported even when missing. */
  executable: string
  /** `<home>/.claudr`, written as `CLAUDE_CONFIG_DIR` in ccr mode. */
  config_dir: string
}

/** Result of probing `cursor-agent status --format json` (auth card). */
export interface CursorAuthStatus {
  installed: boolean
  is_authenticated: boolean
  raw_status: string | null
  email: string | null
  membership: string | null
  error: string | null
  /** Absolute path to the cursor-agent binary codeg would launch; the panel
   * builds a copy-pasteable `"<binary_path>" login` command from it (the
   * managed binary isn't on PATH). Null when not installed. */
  binary_path?: string | null
  /** Whether the stored login actually worked against Cursor's backend, as
   * opposed to merely existing on disk. `is_authenticated` only means "both
   * tokens are present" — the CLI never checks the access token's expiry there,
   * while the ACP path does and has no refresh-token grant to recover with. So
   * `false` here is the state where the card would otherwise show a green
   * "signed in" next to sessions that all fail with `Authentication required`.
   * Null when there is no login to verify. */
  credential_verified?: boolean | null
}

/** One `cursor-agent models` entry: `<id> - <label> [(default)]`. The picker
 * shows `label` (falling back to `id`) and passes `id` to the CLI as --model. */
export interface CursorModelInfo {
  id: string
  label: string
  is_default: boolean
}

/** Result of `cursor-agent models` (model picker). */
export interface CursorModelsResult {
  models: CursorModelInfo[]
  default_model: string | null
  error: string | null
}

/** Result of probing `qoder status -o json` (auth card). A probe that could
 * not run reports `error` with `logged_in: false`; the panel renders that as
 * "could not check", never as "signed out". */
export interface QoderAuthStatus {
  installed: boolean
  logged_in: boolean
  username: string | null
  email: string | null
  /** Account tier, e.g. `personal_standard`. */
  user_type: string | null
  /** Version the probed binary reports — the one that would actually launch,
   * not necessarily the version codeg's registry pins. */
  version: string | null
  allow_byok: boolean | null
  error: string | null
  /** Absolute path to the qoder binary codeg would launch; the panel builds a
   * copy-pasteable `"<binary_path>" login` command from it. */
  binary_path?: string | null
}

// The newest upstream release of an agent, newer than codeg's pinned version,
// returned by acp_fetch_agent_latest_release. Unreviewed by codeg; `version` is
// already in the form Custom install accepts.
export interface AgentLatestRelease {
  version: string
}

// Lightweight agent status returned by acp_get_agent_status
export interface AcpAgentStatus {
  agent_type: AgentType
  available: boolean
  enabled: boolean
  installed_version: string | null
  /** See AcpAgentInfo.is_acp_adapter. */
  is_acp_adapter: boolean
}

// Environment diagnostics (returned by acp_env_diagnostics). Mirrors the Rust
// AgentDiagnosticsReport in src-tauri/src/acp/types.rs (snake_case response DTO).
export type DiagLevel = "ok" | "warn" | "fail" | "info"

export interface DiagCheck {
  label: string
  value: string
  status: DiagLevel
  hint: string | null
}

export interface DiagSection {
  title: string
  checks: DiagCheck[]
}

export interface DiagnosticsVerdict {
  level: DiagLevel
  // Stable id localized via DiagnosticsSettings.verdict.<code>.
  code: string
  // Pre-formatted English sentence; used only in plain_text (copy blob).
  summary: string
}

export interface AgentDiagnosticsReport {
  generated_at: string
  agent_type: AgentType | null
  verdict: DiagnosticsVerdict
  sections: DiagSection[]
  // Backend-rendered text for the "copy all" button.
  plain_text: string
}

export type AgentSkillScope = "global" | "project"
export type AgentSkillLayout = "markdown_file" | "skill_directory"

export interface AgentSkillLocation {
  scope: AgentSkillScope
  path: string
  exists: boolean
}

export interface AgentSkillItem {
  id: string
  name: string
  scope: AgentSkillScope
  layout: AgentSkillLayout
  path: string
  description: string | null
  read_only: boolean
  /**
   * Where the skill comes from. Absent from a backend older than the merged
   * Skills page, so every reader must cope with `undefined`.
   */
  origin?: AgentSkillOrigin
  /** Which bundled pack owns it, when `origin` is `"builtin"`. */
  pack?: "experts" | "science" | "office" | "ui" | null
  /** What the entry points at, when it is a link. */
  link_target?: string | null
  /**
   * Where the skill really is, every link on the way resolved: two entries with
   * the same one are the same files.
   */
  real_path?: string
  /**
   * Where the entry itself is: links above it resolved, not the entry's own.
   * Two paths with the same one are a single entry on disk.
   */
  entry_path?: string
  /** Its files live in the central store (`~/.codeg/skills`). */
  managed?: boolean
}

/**
 * Which skill a caller has in mind, as it was listed. A read, save or delete
 * that finds anything else in that place refuses instead of touching a
 * namesake. Mirror of Rust `ExpectedSkill`.
 */
export interface ExpectedSkill {
  path: string
  realPath?: string
  /** On a save: what the file held when it was opened. */
  content?: string
  /** On a save: see {@link SaveAnyway}. */
  anyway?: SaveAnyway
}

/**
 * What the user was asked about a save and said yes to; without it the save is
 * refused. Mirror of Rust `SaveAnyway`.
 */
export interface SaveAnyway {
  /** Someone else changed the skill since it was opened. */
  changed?: boolean
  /**
   * What they changed it to is not UTF-8 and could not be shown: `changed` is
   * then only for that, not for anything readable there by now. Older servers
   * leave this out of account and write over whatever is there.
   */
  unreadable?: boolean
  /** The save leaves nothing of what it held. */
  empty?: boolean
}

export type AgentSkillOrigin = "builtin" | "global" | "folder" | "agent_bundled"

export interface AgentSkillsListResult {
  supported: boolean
  message: string | null
  locations: AgentSkillLocation[]
  skills: AgentSkillItem[]
}

/**
 * One agent's own skills in one place (its global directories, or one folder's).
 * Mirror of Rust `AgentOwnSkills`.
 */
export interface AgentOwnSkills {
  agent_type: AgentType
  /** The folder asked about; `null` for the agent's global directories. */
  workspace_path: string | null
  skills: AgentSkillItem[]
  /** Why part of this place could not be read. */
  error: string | null
}

export interface AgentSkillContent {
  skill: AgentSkillItem
  content: string
}

/**
 * Built-in expert skills, sourced from obra/superpowers v7.0.1 and bundled into
 * the codeg binary. Experts live in a central store at `~/.codeg/skills/`
 * and are linked into agent skill directories on demand.
 */
export interface ExpertMetadata {
  id: string
  category: string
  icon: string | null
  sort_order: number
  display_name: Record<string, string>
  description: Record<string, string>
  bundled_hash: string
}

export interface ExpertListItem {
  metadata: ExpertMetadata
  installed_centrally: boolean
  user_modified: boolean
  central_path: string
}

export type ExpertLinkState =
  | "not_linked"
  | "linked_to_codeg"
  | "linked_elsewhere"
  | "blocked_by_real_directory"
  | "broken"

export interface ExpertInstallStatus {
  expertId: string
  agentType: AgentType
  state: ExpertLinkState
  linkPath: string
  targetPath: string | null
  expectedTargetPath: string
  copyMode: boolean
}

/** A single enable/disable request for one (skill, agent) pair. For office
 *  tools, `expertId` carries the office skill id. */
export interface LinkOp {
  expertId: string
  agentType: AgentType
  enable: boolean
}

/** Per-op outcome of a batch apply. A failed op never aborts the rest. */
export interface LinkOpResult {
  expertId: string
  agentType: AgentType
  ok: boolean
  /** Present on a successful enable; null for disables and failures. */
  status: ExpertInstallStatus | null
  error: string | null
}

/**
 * A user-authored "custom" skill. The fourth skill pack: unlike the bundled
 * experts/science/office packs, these are created/edited/imported/deleted by
 * the user, but live in the SAME central store (`~/.codeg/skills/<id>/`) and
 * reuse the experts link primitives. A skill is "custom" iff its central-store
 * directory id is not claimed by any bundled pack. Link statuses reuse
 * `ExpertInstallStatus`/`LinkOp`/`LinkOpResult` (the `expertId` field carries
 * the custom skill id).
 */
export interface CustomSkillItem {
  id: string
  /** Frontmatter `name:` if present, else the id. */
  name: string
  /** Best-effort one-line description from the SKILL.md frontmatter. */
  description: string | null
  centralPath: string
  /**
   * The built-in skill this is the user's changed version of: startup moved it
   * aside (`<id>.user-backup-<time>`) to put the original back.
   */
  backupOf?: string | null
}

/** Per-skill outcome of a batch delete (delete is skill-scoped, not per-agent). */
export interface CustomDeleteResult {
  id: string
  ok: boolean
  error: string | null
}

/**
 * Per-skill outcome of importing an agent's own skills into the central store.
 * `skipped` means the skill is already in the shared store (a linked built-in
 * skill or one imported earlier) — an idempotent no-op, not a failure.
 */
export interface CustomImportResult {
  id: string
  name: string
  ok: boolean
  skipped: boolean
  error: string | null
}

/**
 * Built-in scientific-research skills, curated from
 * K-Dense-AI/scientific-agent-skills and bundled into the codeg binary. They
 * share the central store (`~/.codeg/skills/`) and link primitives with
 * experts; link statuses reuse `ExpertInstallStatus`/`LinkOp`/`LinkOpResult`
 * (the `expertId` field carries the science skill id).
 */
export interface ScienceMetadata {
  id: string
  category: string
  icon: string | null
  sort_order: number
  /** Surface as a card in the new-session "Scientific Research" tab. */
  featured: boolean
  /** Color key indexing the ACCENTS map in quick-actions.tsx (featured only). */
  accent: string | null
  /** Primary workflow requires an external API key. */
  needs_key: boolean
  /** Ships scripts that may need a Python/uv environment. */
  needs_env: boolean
  display_name: Record<string, string>
  description: Record<string, string>
  bundled_hash: string
}

export interface ScienceListItem {
  metadata: ScienceMetadata
  installed_centrally: boolean
  user_modified: boolean
  central_path: string
}

export interface OfficecliInfo {
  installed: boolean
  version: string | null
  path: string | null
  // Set when the binary file is present (`installed = true`) but running it
  // failed — e.g. a missing system library (libicu) on a slim Linux server.
  // Carries an actionable diagnostic; null when officecli runs fine.
  runtimeError: string | null
}

export interface OfficecliSkill {
  id: string
  category: string
  icon: string
  sortOrder: number
  displayName: Record<string, string>
  description: Record<string, string>
  installedCentrally: boolean
}

export interface SkillSyncReport {
  synced: number
  errors: string[]
}

export interface SystemProxySettings {
  enabled: boolean
  proxy_url: string | null
  // Hosts that bypass the proxy, comma-separated. Optional because a server
  // that predates the setting (a remote workspace) never sends it.
  no_proxy?: string | null
}

export type AppLocale =
  | "en"
  | "zh_cn"
  | "zh_tw"
  | "ja"
  | "ko"
  | "es"
  | "de"
  | "fr"
  | "pt"
  | "ar"
export type LanguageMode = "system" | "manual"

export interface SystemLanguageSettings {
  mode: LanguageMode
  language: AppLocale
}

export interface SystemTerminalSettings {
  default_shell: string | null
  /**
   * Force ANSI color out of agent-run commands (`CLICOLOR=1`,
   * `CLICOLOR_FORCE=1`, `FORCE_COLOR=1` and `TERM=xterm-256color` on the agent
   * process) so their output renders colored in the transcript's terminal card.
   * Off by default: those are inherited by every command the agent runs, the
   * force flags outrank `NO_COLOR`, and so they break machine parsing of things
   * like `gh … --json`.
   */
  colorize_command_output: boolean
}

export interface TerminalShellOption {
  id: string
  label_key: string
  value: string | null
  exists: boolean
  accepts_custom_path: boolean
}

export interface AvailableTerminalShells {
  options: TerminalShellOption[]
  resolved_shell: string
}

export interface SystemRenderingSettings {
  disable_hardware_acceleration: boolean
}

/** "Launch at login". The OS registration is the source of truth, so an update
 * returns the state the system actually settled on — which can differ from what
 * was requested (e.g. Windows Task Manager vetoing the Run entry). */
export interface SystemAutostartSettings {
  enabled: boolean
}

/**
 * What the main window's close button does.
 *
 * `ask` is the shipped default and exists for discoverability: codeg has always
 * hidden to tray, and a user who believes the app exited never goes looking for
 * a preference. The first close offers the choice, then pins itself to one of
 * the other two.
 */
export type CloseWindowBehavior = "ask" | "minimize" | "exit"

/**
 * What the settings UI reads: the stored preference plus a live platform
 * capability, same shape of pairing as {@link LogSettingsView}. `tray_available`
 * is never persisted — where the tray is unusable (Linux without one, failed
 * tray install) hiding the window would strand the workspace, so the close
 * button force-exits and the preference cannot apply; the UI disables the
 * control and says so.
 *
 * Named for the Rust `SystemCloseBehaviorSettingsView` it mirrors: the Rust
 * `SystemCloseBehaviorSettings` is the stored row alone and has no
 * `tray_available`.
 */
export interface SystemCloseBehaviorSettingsView {
  behavior: CloseWindowBehavior
  tray_available: boolean
}

/**
 * `ask` — offer both actions plus "remember my choice".
 * `confirm_terminals` — the action is already pinned to exit; confirm the loss
 * of `running_terminals` live terminals.
 */
export interface CloseRequestPayload {
  mode: "ask" | "confirm_terminals"
  running_terminals: number
}

// --- Logging ---

export type LogLevel = "off" | "error" | "warn" | "info" | "debug" | "trace"

/** A per-target level override, e.g. `codeg_lib::acp` at `debug` while the
 * global level stays `info`. `target` is a tracing target (a Rust module path). */
export interface TargetDirective {
  target: string
  level: LogLevel
}

export interface LogSettings {
  level: LogLevel
  /** Omitted by the backend when empty; treat `undefined` as `[]`. */
  targets?: TargetDirective[]
}

/** What the Logs settings UI reads: the persisted level + per-target overrides,
 * plus whether an env var (CODEG_LOG/RUST_LOG) currently locks the controls
 * (env owns the live level). */
export interface LogSettingsView {
  level: LogLevel
  targets: TargetDirective[]
  env_locked: boolean
}

/** One enclosing span in an event's scope: its name + recorded fields. Ordered
 * root→leaf in `LogRecord.spans`. */
export interface SpanInfo {
  name: string
  fields: Record<string, string>
}

/** One captured log event. `level` is tracing's uppercase string
 * ("ERROR".."TRACE"); `target` is the emitting module path. `fields` holds the
 * event's own key-value fields and `spans` the enclosing span chain; both are
 * empty for plain-message logs. */
export interface LogRecord {
  seq: number
  timestamp_ms: number
  level: string
  target: string
  message: string
  fields: Record<string, string>
  spans: SpanInfo[]
}

export interface LogFileInfo {
  name: string
  size_bytes: number
  modified_ms: number
}

// --- Version Control ---

export interface GitCredentials {
  username: string
  password: string
}

export interface GitDetectResult {
  installed: boolean
  version: string | null
  path: string | null
}

export interface PackageManagerInfo {
  name: string
  installed: boolean
  version: string | null
}

/** Per-agent install status of the HyperFrames agent skills. */
export interface HyperframesSkillAgent {
  agent: string
  installed: boolean
}

export interface GitSettings {
  custom_path: string | null
}

/** 提交作者：全局 git 配置里的 user.name / user.email，没配的是 null。 */
export interface GitIdentity {
  name: string | null
  email: string | null
}

/** A stored forge credential. Despite the name (kept for the wire format),
 *  this is any host's account — GitHub, GitLab, or a plain git remote. */
export interface GitHubAccount {
  id: string
  server_url: string
  username: string
  scopes: string[]
  avatar_url: string | null
  is_default: boolean
  created_at: string
  /** Which forge the token is for. Absent on accounts stored before GitLab
   *  support (and on plain git credentials), where it keeps meaning "a
   *  credential for this host, whichever forge lives there". */
  provider?: ForgeProviderId | null
}

/** Mirrors `forge::ForgeProvider`. `"gitea"` covers Forgejo too — it is a
 *  Gitea fork serving the same `/api/v1`, and one wire value keeps one
 *  instance's accounts and provenance keys from splitting in two. `"cnb"` is
 *  Tencent's CNB (cnb.cool), whose OpenAPI lives on its own host. */
export type ForgeProviderId = "github" | "gitlab" | "gitea" | "cnb"

export interface GitHubAccountsSettings {
  accounts: GitHubAccount[]
}

export interface GitHubTokenValidation {
  success: boolean
  username: string | null
  scopes: string[]
  avatar_url: string | null
  message: string | null
}

export type McpAppType =
  | "claude_code"
  | "codex"
  | "gemini"
  | "open_claw"
  | "open_code"
  | "cline"
  | "hermes"
  | "code_buddy"
  | "kimi_code"
  | "minimax_code"
  | "grok"
  | "cursor"
  | "deepseek"
  | "qoder"
  | "antigravity"
  | "kiro"
  | "zcode"
  | "trae"
  | "command_code"
  | "pi"

export interface LocalMcpServer {
  id: string
  spec: Record<string, unknown>
  apps: McpAppType[]
}

/** One agent whose MCP config the scan could not read. */
export interface LocalMcpSourceWarning {
  app: McpAppType
  message: string
}

/**
 * A local MCP scan: everything codeg could read, plus a warning per source it
 * could not. A single unreadable config degrades to a warning instead of
 * failing the whole scan (issue #632).
 */
export interface LocalMcpScan {
  servers: LocalMcpServer[]
  warnings: LocalMcpSourceWarning[]
}

export interface McpMarketplaceProvider {
  id: string
  name: string
  description: string
}

export interface McpMarketplaceItem {
  provider_id: string
  server_id: string
  name: string
  description: string
  homepage: string | null
  remote: boolean
  verified: boolean
  icon_url: string | null
  latest_version: string | null
  protocols: string[]
  owner: string | null
  namespace: string | null
  downloads: number | null
  score: number | null
  is_deployed: boolean | null
}

export interface McpMarketplaceInstallParameter {
  key: string
  label: string
  description: string | null
  required: boolean
  secret: boolean
  kind: string
  default_value: unknown | null
  placeholder: string | null
  enum_values: string[]
  location: string | null
}

export interface McpMarketplaceInstallOption {
  id: string
  protocol: string
  label: string
  description: string | null
  spec: Record<string, unknown>
  parameters: McpMarketplaceInstallParameter[]
}

export interface McpMarketplaceServerDetail {
  provider_id: string
  server_id: string
  name: string
  description: string
  homepage: string | null
  remote: boolean
  verified: boolean
  icon_url: string | null
  latest_version: string | null
  protocols: string[]
  owner: string | null
  namespace: string | null
  downloads: number | null
  score: number | null
  is_deployed: boolean | null
  default_option_id: string | null
  install_options: McpMarketplaceInstallOption[]
  spec: Record<string, unknown>
}

export interface FolderCommand {
  id: number
  folder_id: number
  name: string
  command: string
  sort_order: number
  /** Run by the desktop app on its own machine, detached, instead of in a
   *  terminal on the folder's host. Absent from older servers' rows (then
   *  treated as `false`). */
  run_local?: boolean
  created_at: string
  updated_at: string
}

export interface QuickMessage {
  id: number
  title: string
  content: string
  sort_order: number
  created_at: string
  updated_at: string
}

export interface GitStatusEntry {
  status: string
  file: string
}

/**
 * A file's raw bytes at a git ref (mirrors Rust `GitBlobBase64`). The binary
 * counterpart of `gitShowFile`, which refuses anything with a NUL byte — image
 * diffs read their "before" side through this.
 */
export interface GitBlobBase64 {
  /** False when the path does not exist at that ref: an added or deleted file. */
  exists: boolean
  /** True when the *revision* is what did not resolve, rather than the path in
   *  it — only the caller knows whether that is expected (the parent of a root
   *  commit) or a failure (a branch that stopped resolving). */
  ref_missing: boolean
  /** Base64 of the blob; empty when `exists` is false or `too_large` is true. */
  data: string
  /** Size git records for the blob, reported even when the bytes were skipped. */
  byte_size: number
  too_large: boolean
}

export type GitResetMode = "soft" | "mixed" | "hard" | "keep"

export interface GitBranchList {
  local: string[]
  remote: string[]
  /** Branches checked out in some *other* worktree than the queried path. */
  worktree_branches: string[]
  /**
   * The branch checked out in the repo's main working tree, when that is not the
   * queried path itself. It appears in `worktree_branches` like any other — but
   * its checkout is the repo, so it can neither be deleted nor removed.
   */
  main_worktree_branch: string | null
}

/**
 * State of a working tree's HEAD (mirrors Rust `GitHeadInfo`). Distinguishes a
 * non-repo, a detached HEAD, and being on a branch — the branch-only
 * `getGitBranch` contract collapsed the last two into `null`, hiding git
 * operations for detached repos (issue #279).
 */
export interface GitHeadInfo {
  is_repo: boolean
  /** Branch name when on a branch (incl. unborn); null when detached or non-repo. */
  branch: string | null
  detached: boolean
  /** Short commit hash, present when detached. */
  short_sha: string | null
  /**
   * Full commit hash HEAD points at (on a branch or detached); null on an
   * unborn branch or non-repo. Optional for older backends that don't send it.
   */
  head_sha?: string | null
}

/**
 * Where a branch is checked out, resolved against registered folders (mirrors
 * Rust `WorktreeResolution`). `path` is the canonical worktree/main-tree path
 * hosting the branch, or null when it is not checked out in any worktree.
 * `folder_id` is the registered folder owning that path, or null for an
 * external/unregistered worktree. Drives the branch selector's navigate-vs-
 * checkout decision.
 */
export interface WorktreeResolution {
  path: string | null
  folder_id: number | null
}

/**
 * How a draft conversation wants its own worktree (mirrors Rust
 * `ConversationWorktreeSpec`). Carried on the draft tab until the first send
 * creates the worktree — see `createConversationWorktree`.
 */
export type ConversationWorktreeSpec =
  | {
      kind: "branch_off"
      /** The new branch's name. */
      branch: string
      /** Where it forks from (local branch, `origin/x`, or any commit-ish);
       *  `null` forks from the root checkout's HEAD. */
      base: string | null
      /** Cowork fork: `branch` is only a placeholder — after the first send
       *  an agent renames it after that message (Paseo-style; see Rust
       *  `worktree_autoname`). */
      auto_name?: boolean
    }
  | {
      kind: "checkout"
      /** An existing branch (`origin/x` checks out the tracking local `x`). */
      branch: string
    }

/** Cowork fork: the first message a new conversation worktree's branch is
 *  named after (mirrors Rust `AutoNameSeed`). `agent` names it when the
 *  commit message settings pick no agent. */
export interface ConversationWorktreeAutoName {
  message: string
  agent: AgentType | null
}

/** What `.worktreeinclude` copied into a new conversation worktree (mirrors
 *  Rust `WorktreeIncludeCopy`). Paths are relative to the worktree. */
export interface WorktreeIncludeCopy {
  copied: string[]
  /** Matched, but the worktree already had something there. */
  skipped: string[]
  /** `"<path>: <error>"` per copy that failed. */
  failed: string[]
}

/** Result of `createConversationWorktree` (mirrors Rust
 *  `ConversationWorktreeCreated`). */
export interface ConversationWorktreeCreated {
  folder: FolderDetail
  include: WorktreeIncludeCopy
  /** The folder's init command, now running in the worktree in the
   *  background; its outcome arrives on `conversation-worktree://setup`.
   *  `null` = nothing to run, so no event follows. */
  setup_command: string | null
}

/** Payload of `conversation-worktree://setup` (mirrors Rust
 *  `WorktreeSetupResult`). */
export interface ConversationWorktreeSetupResult {
  folder_id: number
  worktree_path: string
  command: string
  ok: boolean
  exit_code: number | null
  /** Trailing output on failure; empty on success. */
  output_tail: string
}

/**
 * What removing a worktree actually did (mirrors Rust `GitWorktreeRemoval`).
 * `worktree_path` is null when the branch had no worktree left to remove — what
 * a retry after a partially applied removal sees. `folder_id` is the workspace
 * folder dropped along with the directory (only the "…and branch" variant drops
 * one), and `reparented` counts the conversations it moved to the repo folder.
 */
export interface GitWorktreeRemoval {
  worktree_path: string | null
  branch_deleted: boolean
  folder_id: number | null
  reparented: number
}

export interface GitConflictInfo {
  has_conflicts: boolean
  conflicted_files: string[]
  operation: string
  upstream_commit?: string | null
}

export interface GitPullResult {
  updated_files: number
  conflict?: GitConflictInfo | null
}

export interface GitPushResult {
  pushed_commits: number
  upstream_set: boolean
}

export interface GitPushInfo {
  branch: string
  remotes: GitRemote[]
  tracking_remote: string | null
}

export interface GitMergeResult {
  merged_commits: number
  conflict?: GitConflictInfo | null
}

export interface GitRebaseResult {
  message: string
  conflict?: GitConflictInfo | null
}

export interface GitConflictFileVersions {
  base: string
  ours: string
  theirs: string
  merged: string
}

export interface GitCommitResult {
  committed_files: number
}

/** How the commit message generator runs (`commit_message` on the backend).
 *  With no agent it follows the active session, then the folder's default. */
/** How commit messages are written: globally, or for one project folder,
 *  whose own settings replace the global ones whole. */
export interface CommitMessageSettings {
  /** The agent that writes them with every option it offers picked — an
   *  assistant's kind of selection. `null` follows the active session. */
  agent: AssistantAgentConfig | null
  /** Standing instructions, e.g. "write in Chinese". */
  instructions: string
  /** Commit as soon as the message is written. */
  auto_commit: boolean
}

export interface GeneratedCommitMessage {
  message: string
  agent_type: AgentType
  /** The settings the run used want the message committed right away. */
  auto_commit: boolean
}

export interface GitRemote {
  name: string
  url: string
}

export interface GitStashEntry {
  index: number
  message: string
  branch: string
  date: string
  ref_name: string
}

export type FileTreeNode =
  | { kind: "file"; name: string; path: string }
  | {
      kind: "dir"
      name: string
      path: string
      children: FileTreeNode[]
      /**
       * The directory is a symlink on disk. Omitted (rather than `false`) for
       * ordinary directories to keep the broadcast tree snapshot small. The
       * backend does not descend through links, so `children` arrives empty
       * and the panel lazy-loads it on expand.
       */
      symlink?: boolean
    }

/** Flat gitignore-aware workspace entry returned by `list_workspace_files`. */
export interface WorkspaceFileEntry {
  name: string
  /** Path relative to the workspace root, always forward-slashed. */
  path: string
  kind: "file" | "dir"
}

/**
 * A directory the user symlinked into a workspace folder, turning one root into
 * a multi-folder workspace. `name` is the subdirectory the link occupies inside
 * the root; `targetPath` is the real directory it points at.
 */
export interface FolderLinkDetail {
  id: number
  folderId: number
  name: string
  targetPath: string
  status: FolderLinkStatus
}

/**
 * Live state of a link, recomputed from disk on every list.
 * - `ok` — the symlink is there and resolves to `targetPath`
 * - `missing` — nothing at `<root>/<name>` any more
 * - `conflicted` — a real directory (or a link elsewhere) took the name
 * - `broken` — the link is there but its target no longer resolves
 */
export type FolderLinkStatus = "ok" | "missing" | "conflicted" | "broken"

/** Why a picked directory cannot be linked. */
export type FolderLinkRejection =
  | "not_found"
  | "not_a_directory"
  | "same_as_root"
  | "ancestor_of_root"
  | "inside_root"
  | "already_linked"
  | "name_unavailable"

/**
 * Dry-run result for one picked directory: the name it would get and why it
 * would be skipped. Computed server-side so the dialog reflects what is
 * actually on disk rather than guessing.
 */
export interface FolderLinkPlan {
  targetPath: string
  /** Name derived from the directory, before disambiguation. */
  baseName: string
  /** Name that would be created; empty when `rejection` is set. */
  name: string
  /** True when `name` had to differ from `baseName`. */
  renamed: boolean
  /** The collision was with a real entry already in the root, not another link. */
  collidesWithExistingEntry: boolean
  rejection: FolderLinkRejection | null
  /** Name of the existing link, when `rejection` is `already_linked`. */
  existingLinkName: string | null
}

/** One directory to link, with an optional user-chosen name. */
export interface FolderLinkRequestItem {
  path: string
  name?: string
}

export interface DirectoryEntry {
  name: string
  path: string
  hasChildren: boolean
}

export interface DirectoryItem {
  name: string
  path: string
  isDir: boolean
  hasChildren: boolean
  size: number | null
}

export interface UploadAttachmentResult {
  path: string
  name: string
  size: number
  mimeType: string | null
}

export interface FilePreviewContent {
  path: string
  content: string
}

export interface FileEditContent {
  path: string
  content: string
  etag: string
  mtime_ms: number | null
  readonly: boolean
  line_ending: "lf" | "crlf" | "mixed" | "none"
}

export interface FileSaveResult {
  path: string
  etag: string
  mtime_ms: number | null
  readonly: boolean
  line_ending: "lf" | "crlf" | "mixed" | "none"
}

export interface WorkspaceGitEntry {
  path: string
  status: string
  additions: number
  deletions: number
}

export type WorkspaceDelta =
  | { kind: "tree_replace"; nodes: FileTreeNode[] }
  | { kind: "git_replace"; entries: WorkspaceGitEntry[] }
  | { kind: "meta"; reason: string }

export interface WorkspaceDeltaEnvelope {
  seq: number
  kind: "fs_delta" | "git_delta" | "meta" | "resync_hint" | string
  payload: WorkspaceDelta[]
  requires_resync: boolean
  changed_paths?: string[]
}

export interface WorkspaceStateEvent {
  root_path: string
  seq: number
  version: number
  kind: "fs_delta" | "git_delta" | "meta" | "resync_hint" | string
  payload: WorkspaceDelta[]
  requires_resync: boolean
  changed_paths?: string[]
}

export interface WorkspaceSnapshotResponse {
  root_path: string
  // 后端这条流的身份，服务重启或流重建后会变；老版本服务不带。
  stream_id?: string
  seq: number
  version: number
  full: boolean
  tree_snapshot: FileTreeNode[] | null
  git_snapshot: WorkspaceGitEntry[] | null
  deltas: WorkspaceDeltaEnvelope[]
  degraded: boolean
  is_git_repo: boolean
}

export interface GitLogResult {
  entries: GitLogEntry[]
  has_upstream: boolean
}

export interface GitLogEntry {
  hash: string
  full_hash: string
  author: string
  date: string
  message: string
  files: GitLogFileChange[]
  pushed: boolean | null
}

export interface GitLogFileChange {
  path: string
  status: string
  additions: number
  deletions: number
}

// Terminal types
export interface TerminalInfo {
  id: string
  title: string
}

export interface TerminalEvent {
  terminal_id: string
  data: string
  /** Cumulative chunk counter, this chunk included. A viewer that subscribes
   *  before asking for a `TerminalSnapshot` uses it to drop the events the
   *  snapshot already contains (`seq <= snapshot.seq`). Absent on the exit
   *  event, which carries no output. */
  seq?: number
  generation?: string
}

/** Recent output of a live or completed terminal.
 *  When `alive` is false, `exists` distinguishes retained final output
 *  from a missing session. */
export interface TerminalSnapshot {
  /** False after a backend restart or explicit close. Absent on old servers. */
  exists?: boolean
  /** Process exit code when a completed PTY reported one. */
  exit_code?: number | null
  generation?: string | null
  alive: boolean
  data: string
  seq: number
  /** The PTY's size, which `data` was laid out for. Absent on old servers. */
  cols?: number | null
  rows?: number | null
}

export interface TokenBreakdown {
  input: number
  output: number
  cache_input: number
  cache_output: number
}

export interface DailyTokenStats {
  date: string
  breakdown: TokenBreakdown
  total: number
}

// Preflight check types
export type FixActionKind =
  | "open_url"
  | "redownload_binary"
  | "retry_connection"
  | "open_agents_settings"
  | "manage_opencode_plugins"
  | "install_uv"

export interface FixAction {
  label: string
  kind: FixActionKind
  payload: string
}

export type CheckStatus = "pass" | "fail" | "warn"

export interface CheckItem {
  check_id: string
  label: string
  status: CheckStatus
  message: string
  fixes: FixAction[]
}

/**
 * Structured explainer data for agents whose codeg entry is a third-party ACP
 * adapter rather than the vendor's own CLI (Claude Code, Codex). The backend
 * ships only facts — the wording lives in i18n, the same way buildVersionCheck
 * owns the version card's copy.
 */
export interface AdapterInfo {
  /** npm spec codeg installs, e.g. "@agentclientprotocol/codex-acp@1.3.0". */
  adapter_package: string
  /** Command the launch gate resolves, e.g. "codex-acp". */
  adapter_cmd: string
  adapter_installed: boolean
  /** The vendor CLI, e.g. "codex". */
  native_cmd: string
  /** Display name for the vendor CLI, e.g. "Codex CLI". */
  native_label: string
  /** Where the vendor CLI was found; required runtimes use this installation. */
  native_path: string | null
  native_required?: boolean
  /** Config dir both read, so installing the adapter needs no second login. */
  shared_config_dir: string
  docs_url: string
}

export interface PreflightResult {
  agent_type: AgentType
  agent_name: string
  passed: boolean
  checks: CheckItem[]
  /** Null unless this agent is an ACP adapter. Never affects `passed`. */
  adapter: AdapterInfo | null
}

// ─── OpenCode Plugins ───

// ─── Leaked temp reclamation ───

/** One reclaimable artifact left by an agent launch from before temp isolation. */
export interface LeakedTempEntry {
  path: string
  bytes: number
  age_hours: number
  is_dir: boolean
}

export interface LeakedTempScan {
  root: string
  entries: LeakedTempEntry[]
  total_bytes: number
  /** Matched the leak shape but is still in use, or too recent to touch. */
  skipped: number
}

export interface LeakedTempReclaim {
  removed: number
  freed_bytes: number
  failed: string[]
}

/**
 * What an OpenCode plugin entry names: an npm or git package (OpenCode
 * installs it itself when a session starts), a local plugin directory, or a
 * directive (`-name` turns a plugin off; `*`, `name.*` and `opencode.*` select
 * built-in plugins).
 */
export type OpencodePluginKind = "package" | "path" | "directive"

/** What is at the directory a local plugin entry resolves to. */
export type OpencodePluginPathState = "directory" | "missing" | "not_directory"

export interface OpencodePluginEntry {
  /** As declared: the string, or the `package` of an object or 1.x pair. */
  spec: string
  kind: OpencodePluginKind
  /** Declared under OpenCode 1's `plugin` key rather than `plugins`. */
  legacy: boolean
  has_options: boolean
  /** For a local plugin: the directory OpenCode 2 loads. */
  resolved_path: string | null
  path_state: OpencodePluginPathState | null
}

export interface OpencodePluginList {
  config_path: string
  /** In the order OpenCode applies them: 1.x `plugin` entries first. */
  plugins: OpencodePluginEntry[]
}

// ─── OpenCode Provider Catalog (models.dev) ───

/** A model entry under a catalog provider, normalized from models.dev. */
export interface OpenCodeCatalogModel {
  id: string
  name: string
  reasoning: boolean
  tool_call: boolean
  context: number | null
  cost_in: number | null
  cost_out: number | null
  cost_cache_read: number | null
  cost_cache_write: number | null
}

/**
 * One provider from the models.dev catalog (the same registry OpenCode reads).
 * `auth_kind` is `"oauth"` for providers OpenCode signs into via a browser flow
 * (ChatGPT, GitHub Copilot, GitLab Duo), `"api"` otherwise.
 */
export interface OpenCodeCatalogProvider {
  id: string
  name: string
  npm: string | null
  env: string[]
  doc: string | null
  auth_kind: "api" | "oauth"
  models: OpenCodeCatalogModel[]
}

export type AgentInstallEventKind = "started" | "log" | "completed" | "failed"

export interface AgentInstallEvent {
  task_id: string
  kind: AgentInstallEventKind
  payload: string
}

/** 正在装、正在卸的一个（`acp_running_installs`）。Pi 的适配器和 `pi` 程序是两个包。 */
export interface RunningInstall {
  target:
    | { kind: "agent"; agent_type: AgentType }
    | { kind: "pi_program" }
    | { kind: "uv" }
  action: "install" | "upgrade" | "uninstall"
  /** 日志事件用的那个号，拿它接着看 */
  task_id: string
  /** 有人点了停，还在收尾 */
  stopping?: boolean
}

/** 停一次安装（`acp_stop_install`）的结果。 */
export type StopInstallOutcome =
  /** 停掉了，可以再来 */
  | "stopped"
  /** 点停的那一刻正好做完了，算做成 */
  | "finished"
  /** 没有这一次：早就做完了，或者还没开始 */
  | "not_running"
  /** 等了很久还没收完，它还占着 */
  | "stopping"

export type OfficecliInstallEventKind =
  | "started"
  | "log"
  | "completed"
  | "failed"

export interface OfficecliInstallEvent {
  task_id: string
  kind: OfficecliInstallEventKind
  payload: string
}

// ─── Chat Channels ───

export type ChannelType = "lark" | "telegram" | "weixin"

/** One configured event-notification webhook sink. */
export interface WebhookConfig {
  url: string
  enabled: boolean
}

export type ChannelConnectionStatus =
  | "connected"
  | "connecting"
  | "disconnected"
  | "error"

export interface ChatChannelInfo {
  id: number
  name: string
  channel_type: ChannelType
  enabled: boolean
  config_json: string
  event_filter_json: string | null
  daily_report_enabled: boolean
  daily_report_time: string | null
  created_at: string
  updated_at: string
}

export interface ChannelStatusInfo {
  channel_id: number
  name: string
  channel_type: ChannelType
  status: ChannelConnectionStatus
}

/** Who a chat channel takes commands from; `null` until someone binds. */
export interface ChatChannelOwnerInfo {
  channel_id: number
  owner_id: string | null
}

/** One-time code: send `command` to the bot before `expires_at` (unix s). */
export interface ChatChannelBindCode {
  channel_id: number
  command: string
  expires_at: number
}

export interface ChatChannelMessageLog {
  id: number
  channel_id: number
  direction: "outbound" | "inbound"
  message_type: string
  content_preview: string
  status: "sent" | "failed"
  error_detail: string | null
  created_at: string
}

export interface ModelProviderInfo {
  id: number
  name: string
  api_url: string
  api_key: string
  api_key_masked: string
  agent_type: AgentType
  /**
   * Model value, interpretation depends on agent_type:
   * - claude_code: JSON `ClaudeProviderModel` — {main, reasoning, haiku,
   *   sonnet, opus, fable}, the custom model option trio and `pickerModels`
   *   (`parseClaudeProviderModel`)
   * - codex: JSON `CodexModelConfig` — {customs, excludedOfficials?,
   *   default?, catalog?} (`parseCodexModelConfig`, which also reads a legacy
   *   bare slug)
   * - gemini / others: plain model name string
   */
  model: string | null
  created_at: string
  updated_at: string
}

/** Result of `updateModelProvider` (mirror of Rust `UpdateModelProviderResult`):
 *  the updated provider plus how many running sessions the credential/model
 *  cascade left on stale (launch-time) config — for the settings-side
 *  "N sessions need restart" toast. */
export interface UpdateModelProviderResult {
  provider: ModelProviderInfo
  affectedRunningSessions: number
}

export interface ClaudeProviderModel {
  main?: string
  reasoning?: string
  haiku?: string
  sonnet?: string
  opus?: string
  fable?: string
  /** ANTHROPIC_CUSTOM_MODEL_OPTION — id of a custom entry appended to the
   *  in-session /model picker (e.g. a model the gateway serves). */
  customOption?: string
  /** ANTHROPIC_CUSTOM_MODEL_OPTION_NAME — display name for that entry. */
  customOptionName?: string
  /** ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION — description for that entry. */
  customOptionDescription?: string
  /** Extra /model picker rows codeg adds for codeg's own Claude sessions
   *  (src-tauri/src/acp/claude_model_picker.rs). */
  pickerModels?: string[]
}

/** Trimmed ids, each once, in order. */
export function normalizeModelIds(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of ids) {
    const id = raw.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

export function parseClaudeProviderModel(
  raw: string | null
): ClaudeProviderModel {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object") return {}
    const out: ClaudeProviderModel = {}
    const keys: Exclude<keyof ClaudeProviderModel, "pickerModels">[] = [
      "main",
      "reasoning",
      "haiku",
      "sonnet",
      "opus",
      "fable",
      "customOption",
      "customOptionName",
      "customOptionDescription",
    ]
    for (const k of keys) {
      const v = (parsed as Record<string, unknown>)[k]
      if (typeof v === "string" && v.trim()) out[k] = v.trim()
    }
    const picker = (parsed as Record<string, unknown>).pickerModels
    if (Array.isArray(picker)) {
      const ids = normalizeModelIds(
        picker.filter((id): id is string => typeof id === "string")
      )
      if (ids.length > 0) out.pickerModels = ids
    }
    return out
  } catch {
    return {}
  }
}

export function serializeClaudeProviderModel(
  obj: ClaudeProviderModel
): string | null {
  const cleaned: ClaudeProviderModel = {}
  if (obj.main?.trim()) cleaned.main = obj.main.trim()
  if (obj.reasoning?.trim()) cleaned.reasoning = obj.reasoning.trim()
  if (obj.haiku?.trim()) cleaned.haiku = obj.haiku.trim()
  if (obj.sonnet?.trim()) cleaned.sonnet = obj.sonnet.trim()
  if (obj.opus?.trim()) cleaned.opus = obj.opus.trim()
  if (obj.fable?.trim()) cleaned.fable = obj.fable.trim()
  if (obj.customOption?.trim()) cleaned.customOption = obj.customOption.trim()
  if (obj.customOptionName?.trim())
    cleaned.customOptionName = obj.customOptionName.trim()
  if (obj.customOptionDescription?.trim())
    cleaned.customOptionDescription = obj.customOptionDescription.trim()
  const picker = normalizeModelIds(obj.pickerModels ?? [])
  if (picker.length > 0) cleaned.pickerModels = picker
  return Object.keys(cleaned).length === 0 ? null : JSON.stringify(cleaned)
}

// ── Codex structured model catalog ──
//
// Codex custom models are stored as a compact list (each entry = a snapshot
// `base` slug + sparse `overrides`) inside the same single `model` string
// column used for Claude. The backend expands each entry into a full codex
// `ModelInfo` (cloning `base` from the bundled snapshot, forcing
// `visibility:"list"` + `supported_in_api:true`) and writes a
// `model_catalog_json` file. See src-tauri/src/acp/codex_model_catalog.rs.

/** A codex `ModelInfo` entry (from `codex debug models`). Friendly fields are
 *  typed; the rest stay opaque for the advanced editor + catalog cloning. */
export interface CodexModelInfo {
  slug: string
  display_name?: string
  description?: string | null
  context_window?: number | null
  max_context_window?: number | null
  visibility?: string
  [key: string]: unknown
}

/** One user-configured **custom** codex model, stored compactly. Heavy
 *  ModelInfo fields are cloned from `base` (a live-catalog slug) at
 *  catalog-generation time; `overrides` holds only fields the user changed. */
export interface CodexCustomEntry {
  slug: string
  displayName?: string
  contextWindow?: number
  base: string
  overrides?: Record<string, unknown>
}

/** The shape a provider's model list came in: codex's own catalog
 *  (`{models:[{slug,…}]}`) or an OpenAI-style id list (`{data:[{id}]}`). */
export type CodexCatalogFormat = "native" | "openai_list"

/** Where the officials come from when they are the provider's — fetched
 *  from `base_url + "/models"` with the key, and published as a snapshot.
 *  Mirrors the Rust `CodexCatalogIntent`. */
export interface CodexCatalogSource {
  /** The list URL; omitted ⇒ derived from the base URL. */
  url?: string
  /** The shape the provider answered with when the list was applied. */
  format?: CodexCatalogFormat
  /** OpenAI list only: the ids the user picked (an allowlist, in order). */
  selected?: string[]
}

/** The compact codex model config stored in a provider's `model` column / the
 *  codex agent's catalog source sidecar. Mirrors the Rust `CodexModelConfig`.
 *  Official models are auto-included from the live catalog (or, with
 *  `catalog`, from the provider's list), so only the user's deviations
 *  (custom additions + removed officials) and the source are persisted. */
export interface CodexModelConfig {
  customs: CodexCustomEntry[]
  excludedOfficials?: string[]
  default?: string
  /** Present ⇒ the officials come from the provider. */
  catalog?: CodexCatalogSource
}

function parseCatalogSource(raw: unknown): CodexCatalogSource | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const source: CodexCatalogSource = {}
  if (typeof obj.url === "string" && obj.url.trim()) source.url = obj.url.trim()
  if (obj.format === "native" || obj.format === "openai_list")
    source.format = obj.format
  if (Array.isArray(obj.selected)) {
    const selected = uniqueIds(obj.selected)
    if (selected.length) source.selected = selected
  }
  return source
}

/** Trimmed, non-empty, first occurrence kept: the user's order is the
 *  picker's order. */
function uniqueIds(ids: unknown[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    if (typeof id !== "string") continue
    const trimmed = id.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

/** Recursively sort object keys so serialized `overrides` are byte-stable (the
 *  edit dialog diffs `provider.model !== serialize(state)`). */
function sortJsonValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortJsonValue)
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      out[k] = sortJsonValue((v as Record<string, unknown>)[k])
    }
    return out
  }
  return v
}

/** Parse one custom entry (new `customs` shape or legacy `models` shape — they
 *  are structurally identical). Returns null for a slug-less entry. */
function parseCustomEntry(m: unknown): CodexCustomEntry | null {
  if (!m || typeof m !== "object") return null
  const e = m as Record<string, unknown>
  const slug = typeof e.slug === "string" ? e.slug.trim() : ""
  if (!slug) return null
  const entry: CodexCustomEntry = {
    slug,
    base: typeof e.base === "string" && e.base.trim() ? e.base.trim() : slug,
  }
  if (typeof e.displayName === "string" && e.displayName.trim())
    entry.displayName = e.displayName.trim()
  if (typeof e.contextWindow === "number" && Number.isFinite(e.contextWindow))
    entry.contextWindow = e.contextWindow
  if (
    e.overrides &&
    typeof e.overrides === "object" &&
    !Array.isArray(e.overrides) &&
    Object.keys(e.overrides as object).length > 0
  ) {
    entry.overrides = e.overrides as Record<string, unknown>
  }
  return entry
}

function legacyBareSlug(raw: string): CodexModelConfig {
  const slug = raw.trim()
  return slug
    ? { customs: [{ slug, base: slug }], default: slug }
    : { customs: [] }
}

/** Parse the compact codex model config, with migration:
 *  - new shape `{customs,excludedOfficials,default}` → parsed;
 *  - legacy `{models}` → each model migrated to a custom;
 *  - a bare slug string → a single custom (matches the Rust `parse_model_config`
 *    back-compat so pre-existing providers keep working). */
export function parseCodexModelConfig(raw: string | null): CodexModelConfig {
  if (!raw || !raw.trim()) return { customs: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return legacyBareSlug(raw)
  }
  if (typeof parsed === "string") return legacyBareSlug(parsed)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return legacyBareSlug(raw)
  }
  const obj = parsed as Record<string, unknown>
  const rawList = Array.isArray(obj.customs)
    ? obj.customs
    : Array.isArray(obj.models)
      ? obj.models
      : null
  const customs: CodexCustomEntry[] = []
  for (const m of rawList ?? []) {
    const entry = parseCustomEntry(m)
    if (entry) customs.push(entry)
  }
  const result: CodexModelConfig = { customs }
  if (Array.isArray(obj.excludedOfficials)) {
    const excluded = obj.excludedOfficials
      .filter((s): s is string => typeof s === "string" && !!s.trim())
      .map((s) => s.trim())
    if (excluded.length) result.excludedOfficials = excluded
  }
  if (typeof obj.default === "string" && obj.default)
    result.default = obj.default
  const catalog = parseCatalogSource(obj.catalog)
  if (catalog) result.catalog = catalog
  return result
}

/** Serialize the compact codex model config to canonical JSON (fixed key order,
 *  sorted `overrides` + `excludedOfficials`), or `null` when the user has made
 *  no deviations (no customs, no removed officials, codex's own list as the
 *  source). `serialize(parse(x)) === x` for any canonical `x`, so an unedited
 *  form never reports a spurious change. */
export function serializeCodexModelConfig(
  obj: CodexModelConfig
): string | null {
  const customs = (obj.customs ?? [])
    .filter((m) => m.slug && m.slug.trim())
    .map((m) => {
      const entry: Record<string, unknown> = { slug: m.slug.trim() }
      if (m.displayName?.trim()) entry.displayName = m.displayName.trim()
      if (
        typeof m.contextWindow === "number" &&
        Number.isFinite(m.contextWindow)
      )
        entry.contextWindow = m.contextWindow
      entry.base = m.base?.trim() || m.slug.trim()
      if (m.overrides && Object.keys(m.overrides).length > 0)
        entry.overrides = sortJsonValue(m.overrides)
      return entry
    })
  const excluded = Array.from(
    new Set(
      (obj.excludedOfficials ?? [])
        .filter((s) => s && s.trim())
        .map((s) => s.trim())
    )
  ).sort()
  const catalog = obj.catalog ? serializeCatalogSource(obj.catalog) : null
  // No deviations from codex's own catalog → feature off.
  if (customs.length === 0 && excluded.length === 0 && !catalog) return null
  const out: Record<string, unknown> = { customs }
  if (excluded.length) out.excludedOfficials = excluded
  // Preserve the user's `default` verbatim (it may name an official the
  // serializer can't see); the backend validates it against the live catalog at
  // expand time and falls back if it names no listed model.
  if (obj.default && obj.default.trim()) out.default = obj.default.trim()
  if (catalog) out.catalog = catalog
  return JSON.stringify(out)
}

function serializeCatalogSource(
  source: CodexCatalogSource
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (source.url?.trim()) out.url = source.url.trim()
  if (source.format) out.format = source.format
  const selected = uniqueIds(source.selected ?? [])
  if (selected.length) out.selected = selected
  return out
}

// ── Codex: the provider's model list ──
//
// Mirrors `src-tauri/src/commands/codex_catalog.rs` (the commands) and
// `src-tauri/src/acp/codex_catalog_commit` (what is published).

/** A failed fetch or check. `code` is stable and localized as
 *  `CodexModelEditor.catalogSource.codexCatalog.<code>`. */
export interface CodexCatalogError {
  code: string
  message: string
  params?: Record<string, string>
}

/** Where the key for a fetch comes from. A bound provider's list is always
 *  fetched with the provider's key (the backend refuses `codexAuth` then). */
// ─── OpenCode 2 integrations and credentials ───
// Mirrors `acp::opencode_credentials` (src-tauri). OpenCode lists every
// integration it knows (models.dev providers, providers declared in its
// config, OpenCode Console/Go, …) with the methods that connect it and the
// connections it has. Nothing here ever carries a secret.

/** One field an integration's connect method asks for besides the key
 *  (Azure's resource name, a Cloudflare account id, …): OpenCode's form
 *  schema, passed through. */
export interface OpenCodeFormField {
  key: string
  type: string
  title?: string
  description?: string
  required?: boolean
  /** Not asked interactively: OpenCode uses `default` unless answered. */
  hidden?: boolean
  placeholder?: string
  default?: unknown
  options?: Array<{ value: string; label?: string; description?: string }>
}

export interface OpenCodeIntegrationMethod {
  /** "key", "env", "oauth", "external" or "command". */
  type: string
  id?: string
  label?: string
  form?: OpenCodeFormField[]
  /** The environment variables an "env" method reads. */
  names?: string[]
}

export interface OpenCodeConnection {
  /** "credential" (stored by OpenCode) or "env" (a variable it found). */
  type: string
  /** The credential id, for a stored credential. */
  id?: string
  label?: string
  /** "key", "oauth" or "external", for a stored credential. */
  method?: string
  /** The variable's name, for an environment connection. */
  name?: string
  status?: { status: string; message: string; url?: string }
  /** Whether OpenCode uses this connection (the first one it lists). */
  active: boolean
}

export interface OpenCodeIntegration {
  id: string
  name: string
  methods: OpenCodeIntegrationMethod[]
  connections: OpenCodeConnection[]
}

export interface OpenCodeConnectKeyRequest {
  integrationId: string
  key: string
  /** Answers to the key method's extra form fields. */
  answer?: Record<string, unknown> | null
  /** Replace the integration's stored credentials instead of adding one. */
  replace?: boolean
}

export interface OpenCodeCredentialChange {
  integrations: OpenCodeIntegration[]
  /** Running OpenCode sessions that need a restart to see the change. */
  stale_sessions: number
}

/** A provider's wire protocol, for listing its models. Mirrors
 *  `ModelsProtocol` in src-tauri/src/acp/provider_models.rs. */
export type ProviderModelsProtocol = "openai" | "anthropic" | "gemini"

/** How the key travels, when not the protocol's usual way (`KeyHeader`). */
export type ProviderModelsKeyHeader = "bearer" | "x_api_key" | "x_goog_api_key"

export type ProviderModelsKeySource =
  | { kind: "inline"; apiKey: string }
  | { kind: "provider"; providerId: number; apiKey?: string | null }
  /** The key pi keeps for one of its providers (its auth.json). */
  | { kind: "piAuth"; provider: string }
  /** The key OpenCode 2 stores for one of its integrations, read by the
   *  backend through OpenCode; the panel never sees it. */
  | { kind: "opencodeCredential"; integrationId: string }

export interface ProviderModelsRequest {
  protocol: ProviderModelsProtocol
  baseUrl: string
  keySource: ProviderModelsKeySource
  keyHeader?: ProviderModelsKeyHeader | null
}

/** One model a provider lists (`ListedModel`). */
export interface ListedProviderModel {
  id: string
  displayName?: string
  contextWindow?: number
}

/** A provider's list (`ModelList`): the URL that answered, and the models in
 *  the provider's order. */
export interface ProviderModelList {
  url: string
  models: ListedProviderModel[]
}

export type CodexKeySource =
  | { kind: "inline"; apiKey: string }
  | { kind: "provider"; providerId: number; apiKey?: string }
  | { kind: "codexAuth" }

export interface CodexCatalogRequest {
  baseUrl: string
  catalogUrl?: string | null
  keySource: CodexKeySource
  /** The draft config.toml (its provider `query_params` / `http_headers`). */
  configToml?: string | null
  /** The config.toml the draft was loaded from: a draft key it also has was
   *  carried over, not typed, and is not sent. */
  configTomlBaseline?: string | null
  /** Only a list in this shape counts. */
  format?: CodexCatalogFormat | null
}

/** Which metadata an OpenAI-list id is built from. */
export interface CodexSynthTemplate {
  kind: "official" | "prefix" | "compat"
  slug: string
}

export interface CodexOpenAiIdView {
  id: string
  contextWindow: number | null
  template: CodexSynthTemplate | null
}

export interface CodexCatalogCounts {
  total: number
  listed: number
  usable: number
}

export interface CodexCatalogDiff {
  added: string[]
  removed: string[]
}

/** One fetched (or published, or cached) provider list. */
export interface CodexEndpointCatalogView {
  url: string
  host: string
  format: CodexCatalogFormat
  models: CodexModelInfo[] | null
  ids: CodexOpenAiIdView[] | null
  /** Picked ids the provider no longer returns, as last seen. */
  missing: CodexOpenAiIdView[]
  counts: CodexCatalogCounts
  bytes: number
  elapsedMs: number
  clientVersion: string
  clientVersionConfirmed: boolean
  requestSeq: number
  requestStartedAt: string
  fetchedAt: string
  diff: CodexCatalogDiff
  keyDigest: string
  warnings: string[]
}

export interface CodexCatalogLookup {
  catalog: CodexEndpointCatalogView | null
  /** Why there is none: nothing there, another request, another shape. */
  mismatch: "none" | "request" | "format" | null
}

export interface CodexValidatedRuntime {
  version: string
  codexJs: string
}

/** Provenance of what codeg published (`codeg-model-catalog.meta.json`). */
export interface CodexCatalogMeta {
  version: number
  intentHash: string
  binding: string
  snapshotId?: string | null
  validatedBy: CodexValidatedRuntime[]
  conflict?: CodexValidatedRuntime[]
  officialsVersion?: string
  defaultModel?: string
  counts: CodexCatalogCounts
  url?: string
  format?: CodexCatalogFormat
  clientVersion?: string
  clientVersionConfirmed?: boolean
  requestSeq?: number
  requestStartedAt?: string
  fetchedAt?: string
  /** The last time the provider confirmed its list. */
  checkedAt?: string
  bytes?: number
  /** Why the published list is a stand-in, when it is one. */
  degraded?: string
  /** The list came from another key, parameters or codex version. */
  stale: boolean
  diff: CodexCatalogDiff
  /** A refresh answered in the other shape; not published until re-picked. */
  pendingFormat?: CodexCatalogFormat
}

export interface CodexRefreshStatus {
  inProgress: boolean
  lastAttemptAt: string | null
  lastError: CodexCatalogError | null
  lastErrorAt: string | null
  consecutiveFailures: number
  nextRefreshAt: string | null
  paused: string | null
  scheduled: boolean
}

/** The configuration published under codeg's CODEX_HOME. */
/** What saving a Codex draft would make of the keys codeg manages
 *  (`PlanPreview`). */
export interface CodexPlanPreview {
  finalToml: string
  managesCatalog: boolean
  defaultModel: string | null
  counts: CodexCatalogCounts | null
  warnings: string[]
}

export interface CodexCatalogStatus {
  meta: CodexCatalogMeta | null
  source: CodexCatalogSource | null
  publishesCatalog: boolean
  refresh: CodexRefreshStatus
  refreshHours: number | null
  pendingLocalChanges: boolean
  catalogUrlHint: boolean
  foreignProvider: string | null
  missingSelected: string[]
  newIds: string[]
  runtime: {
    version: string
    confirmed: boolean
    adapterVersion: string | null
  }
  /** "Refresh now" only: why the provider could not be asked. */
  fetchError: CodexCatalogError | null
}

/** Whether a catalog entry is offered in codex's model picker. Codex flips
 *  retired models to `hide` rather than deleting them (they keep an `upgrade`
 *  migration stub), so "official the user can see" always means listable. */
function isListableModel(m: CodexModelInfo): boolean {
  return (m.visibility ?? "list") === "list"
}

/** Drop `excludedOfficials` entries that no longer name a **listable** official.
 *
 *  Codex retires models by flipping them to `visibility:"hide"` (0.147 did this
 *  to `gpt-5.4` / `gpt-5.4-mini`), which turns a past removal into a *ghost*: it
 *  is invisible in the editor yet still counts as a customization, so codeg goes
 *  on replacing codex's whole model table for no benefit. Pruning lets the
 *  config heal itself on the next save.
 *
 *  `officials` empty (catalog still loading, or codex unreachable) means "we
 *  can't tell" — the config is returned untouched so an offline session never
 *  destroys the user's removals. The trade-off when we *can* tell: temporarily
 *  running an older codex that lacks a model forgets that model's removal. That
 *  is rarer and far less harmful than ghosts accumulating forever. */
export function pruneCodexGhostExclusions(
  config: CodexModelConfig,
  officials: CodexModelInfo[]
): CodexModelConfig {
  const excluded = config.excludedOfficials ?? []
  if (!excluded.length || !officials.length) return config
  const listable = new Set(officials.filter(isListableModel).map((m) => m.slug))
  const kept = excluded.filter((slug) => listable.has(slug))
  if (kept.length === excluded.length) return config
  const next: CodexModelConfig = { ...config }
  if (kept.length) next.excludedOfficials = kept
  else delete next.excludedOfficials
  return next
}

/** Whether the user has deviated from codex's own catalog in a way that still
 *  applies — i.e. what actually justifies taking over `model_catalog_json`.
 *  Ghost exclusions (see [[pruneCodexGhostExclusions]]) don't count. */
export function hasCodexCustomization(
  config: CodexModelConfig,
  officials: CodexModelInfo[]
): boolean {
  if (config.customs.length > 0 || config.catalog) return true
  return (
    (pruneCodexGhostExclusions(config, officials).excludedOfficials ?? [])
      .length > 0
  )
}

/** ModelInfo overrides that make a cloned GPT entry speak **plain** OpenAI
 *  Responses, for third-party gateways that only implement the public API.
 *
 *  Verified by capturing what codex 0.147 actually puts on the wire: a stock
 *  `gpt-5.6-sol` sends `tools: []` plus a non-standard `additional_tools`
 *  developer input item, no `instructions`, and `reasoning.context` — nothing a
 *  compatible endpoint can serve. With these overrides the same request becomes
 *  standard: `instructions` + a plain `function` tool array + `reasoning:
 *  {effort}`. `apply_patch_tool_type:null` additionally drops the
 *  `type:"custom"` freeform-grammar tool.
 *
 *  Not included on purpose: the residual `tool_search` / `web_search` /
 *  `namespace` tools come from codex's global feature flags, not from ModelInfo,
 *  so a per-model template cannot (and shouldn't) touch them. */
export const CODEX_COMPAT_OVERRIDES: Record<string, unknown> = {
  tool_mode: null,
  multi_agent_version: null,
  use_responses_lite: false,
  apply_patch_tool_type: null,
  supports_image_detail_original: false,
}

/** Apply (or clear) the compatibility bundle on an entry's overrides, keeping
 *  the sparse-write rule the editor uses everywhere: a value equal to the clone
 *  base carries no override, so `serialize` stays byte-stable. Overrides outside
 *  the bundle are left alone. Clearing drops the bundle keys so each field falls
 *  back to the base again. */
export function applyCodexCompatOverrides(
  entry: CodexCustomEntry,
  base: Record<string, unknown>,
  enabled: boolean
): Record<string, unknown> | undefined {
  const next = { ...(entry.overrides ?? {}) }
  for (const [key, value] of Object.entries(CODEX_COMPAT_OVERRIDES)) {
    if (!enabled || Object.is(value, base[key])) delete next[key]
    else next[key] = value
  }
  return Object.keys(next).length ? next : undefined
}

/** Whether an entry's **effective** values (override, else clone base) match the
 *  compatibility bundle. Derived rather than stored, so the persisted shape
 *  stays "sparse overrides only" — and a base that already ships a compat value
 *  (e.g. `gpt-5.2` has `use_responses_lite:false`) still reads as compatible
 *  even though no override records it. */
export function isCodexCompatEntry(
  entry: CodexCustomEntry,
  base: Record<string, unknown>
): boolean {
  const overrides = entry.overrides ?? {}
  return Object.entries(CODEX_COMPAT_OVERRIDES).every(([key, value]) =>
    Object.is(key in overrides ? overrides[key] : base[key], value)
  )
}

// ── DeepSeek extra model routes ──
//
// Mirrors `src-tauri/src/commands/deepseek_settings.rs`, which reads and writes
// the `llm-pi-ai` section of `$DSH_HOME/deepseek-acp/settings.yaml`: routes to
// endpoints beyond the official DeepSeek one, whose models the composer lists
// as `<route>::<model>`.

/** What the settings panel reads about the stored routes. */
export interface DeepSeekRoutes {
  /** The agent's own settings document — the one a save writes. */
  path: string
  /** Whether that document exists. */
  exists: boolean
  /** The `llm-pi-ai` section as YAML text; empty when no route is declared. */
  yaml: string
  /** Set while the document does not exist yet and `yaml` is what sessions
   *  import read-only from this older document. The first save copies it. */
  importedFrom: string | null
  /** Why the stored document could not be read. Set only when the file exists
   *  and is unusable — editing is refused rather than overwriting it blind. */
  error: string | null
}
