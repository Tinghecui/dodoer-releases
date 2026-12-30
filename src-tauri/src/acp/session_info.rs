//! Session-info lookup domain types — backing the `get_session_info` MCP tool.
//!
//! When the user references a session in the composer it serializes into the
//! agent's prompt as `[title](codeg://session/<conversation_id>)`. The agent
//! reads the numeric id out of that link and calls `get_session_info`, which
//! resolves it to the session's metadata + token-usage stats and, on demand, a
//! bounded compacted view of its recent messages.
//!
//! This module holds the layer-shared pieces (mirroring [`crate::acp::question`]
//! / [`crate::acp::feedback`]):
//!   * [`SessionInfo`] / [`SessionMessages`] / [`SessionMessageItem`] — the
//!     self-describing outcome delivered over the broker socket to the tool (so
//!     the companion renders it without re-querying).
//!   * [`SessionInfoAccess`] — the listener-facing trait the production
//!     `DbSessionInfoLookup` (in `crate::commands::session_info`) implements; kept
//!     here so the listener can be unit-tested with an in-memory stub.
//!   * [`SessionInfoRuntimeConfig`] — the hot-swappable "is the feature on?" flag,
//!     read at MCP injection time (mirrors [`crate::acp::question`]).

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;

use crate::acp::awaiting::{AwaitingReason, ConversationAwaiting};
use crate::models::conversation::SessionStats;

/// Hard cap on how many recent turns a single `get_session_info` call may
/// request. The companion clamps the agent-supplied `max_messages` to this, and
/// the resolver treats it as the authoritative ceiling so a pathological value
/// can't blow up the UDS frame or the LLM context.
pub const MAX_SESSION_MESSAGES: u32 = 200;

/// One compacted turn from the referenced session's transcript. NEVER carries a
/// raw `MessageTurn` / image bytes — only role + truncated text + tool names — so
/// the UDS frame and the agent's context window stay bounded.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionMessageItem {
    /// 这一轮在整个会话里的序号（从 0 起），传给 `get_session_info` 的 `turn`
    /// 能读这一轮的全文。
    #[serde(default)]
    pub index: u32,
    /// `"user"` | `"assistant"` | `"system"`.
    pub role: String,
    /// Concatenated text content of the turn (no thinking — see `thinking`),
    /// truncated to a per-turn character budget.
    pub text: String,
    /// `text` 被截过时，这一轮正文的总字数（按字符）。没截时不出现。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chars: Option<u32>,
    /// 思考过程。只在 `include_thinking` 时给，单独截、不占正文的额度。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    /// Tool names invoked in this turn (deduped, first-seen order); empty when
    /// the turn ran no tools.
    pub tools: Vec<String>,
}

/// 读某一轮时的一页默认（也是最多）这么多个字符。
pub const TURN_PAGE_MAX_CHARS: u32 = 20_000;

/// `get_session_info` 要读哪一轮。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnPick {
    /// 按序号：`>= 0` 是会话里的第几轮（和 `messages.items[].index` 一样），负数从末尾
    /// 倒着数（`-1` 是最后一轮）。
    Index(i64),
    /// 最后一段回复：最后一个 assistant 轮里、最后一次工具调用之后的正文，和巡检、
    /// `wait_sessions` 的 `last_reply` 是同一段（去掉首尾空白）。
    LastReply,
}

/// `get_session_info` 的读法：不读某一轮时全是默认，行为和以前一样（只是思考过程
/// 默认不再算进每轮的正文）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionReadOptions {
    /// 读这一轮的全文（分页）。`None` 时只给最近几轮的摘要。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<TurnPick>,
    /// 从第几个字符读起（按字符，不是字节）。只在读某一轮时有用。
    #[serde(default)]
    pub offset: u32,
    /// 这一页最多几个字符，默认也是上限 [`TURN_PAGE_MAX_CHARS`]。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_chars: Option<u32>,
    /// 带上思考过程（单独的字段，不算进正文的字数）。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub include_thinking: bool,
}

/// 读某一轮时的一页。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionTurnPage {
    /// 这一轮在会话里的序号。
    pub index: u32,
    pub role: String,
    /// 这一页是「最后一段回复」（`TurnPick::LastReply`），不是整轮的正文。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub last_reply: bool,
    /// 这一轮（或最后一段回复）正文的总字数（按字符）。
    pub total_chars: u32,
    /// 这一页从第几个字符起。
    pub offset: u32,
    pub text: String,
    /// 下一页从哪里读；读完了是 `null`。
    pub next_offset: Option<u32>,
    pub tools: Vec<String>,
    /// 思考过程（只在 `include_thinking` 时给）：前 `max_chars` 个字符，不分页。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    /// 思考过程的总字数。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_chars: Option<u32>,
}

/// The recent-messages slice of a [`SessionInfo`], present only when the caller
/// asked for messages (`max_messages > 0`) and the transcript parsed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionMessages {
    /// Total number of turns in the session.
    pub total: u32,
    /// How many turns are included in `items` (the most recent ones).
    pub included: u32,
    /// True when older turns were dropped to fit `included` / the char budget.
    pub truncated: bool,
    pub items: Vec<SessionMessageItem>,
}

/// The resolved session description handed back to the `get_session_info` tool.
/// `found == false` is a soft "no such session" result the LLM reads (not an
/// error), produced via [`SessionInfo::not_found`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SessionInfo {
    pub found: bool,
    /// The id that was queried (codeg's internal conversation PK). Echoed so the
    /// companion can render a precise not-found message.
    pub session_id: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// 按侧栏口径给的这一轮状态，见 [`turn_state_of`]。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_state: Option<String>,
    /// 上一轮没跑完程序就停了（进程被杀、退出、崩溃）。只在为真时出现。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub interrupted: bool,
    /// 上一轮以失败收尾时存下来的失败说明（刷新后还在的那条）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<SessionTurnError>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_branch: Option<String>,
    /// Absolute path of the session's workspace folder.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_name: Option<String>,
    /// 解析过会话记录（`max_messages > 0`）时才有：库里那一列对智能体会话一直是 0，
    /// 不可靠（#2966）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<DateTime<Utc>>,
    /// The parent conversation id when this session is a delegation child.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<i32>,
    /// `true` when this session was spawned by a `delegate_to_agent` call.
    pub is_delegation_child: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stats: Option<SessionStats>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub messages: Option<SessionMessages>,
    /// 要了某一轮（`turn` / `last_reply`）时的那一页。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<SessionTurnPage>,
    /// Human-readable note for a not-found result, or a partial one (e.g. the
    /// transcript parse timed out so `messages` is absent). `None` on a clean
    /// full result.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// 上一轮以失败收尾时存下来的说明（`acp::turn_failure`），给 `list_sessions` /
/// `get_session_info` 用。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionTurnError {
    /// 适配器写的原话。
    pub message: String,
    /// `connection_lost`：智能体的进程没了、连接断了，重试会先重新连上。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub at: DateTime<Utc>,
}

impl From<crate::acp::turn_failure::PersistedTurnFailure> for SessionTurnError {
    fn from(f: crate::acp::turn_failure::PersistedTurnFailure) -> Self {
        Self {
            message: f.message,
            kind: f.kind,
            at: f.at,
        }
    }
}

/// #2966：把库里的状态换成侧栏的口径，免得模型照字面把 `cancelled` 说成「已取消」、
/// 把 `pending_review` 说成「待审阅」。
/// - `in_progress` → `in_progress`
/// - `pending_review` → `completed_unread`（侧栏「已完成，尚未查看」）
/// - `completed` → `completed`
/// - `cancelled` → `incomplete`（侧栏「本轮未完成」：上一轮被停止、进程被杀或连接
///   断了，消息都还在，可以重试）
///
/// 不认识的值原样返回。
pub fn turn_state_of(status: &str) -> String {
    match status {
        "pending_review" => "completed_unread",
        "cancelled" => "incomplete",
        other => other,
    }
    .to_string()
}

impl SessionInfo {
    /// A "no session matches this id" outcome — the id was well-formed but no
    /// non-deleted conversation row exists for it.
    pub fn not_found(session_id: i32) -> Self {
        Self {
            found: false,
            session_id,
            note: Some(format!(
                "No session matches id {session_id}. It may have been deleted, \
                 or never imported into codeg."
            )),
            ..Default::default()
        }
    }
}

// ---------------------------------------------------------------------------
// `list_sessions`：按项目、实时状态、关键词列出会话（只读）。
// ---------------------------------------------------------------------------

/// `list_sessions` 不给 `limit` 时返回几条。
pub const LIST_SESSIONS_DEFAULT_LIMIT: u32 = 30;
/// `limit` 的上限，超了按它算。
pub const LIST_SESSIONS_MAX_LIMIT: u32 = 100;
/// 列表里的标题超过这么多字符就截断：结果是给模型看的，要控制大小。
pub const LIST_TITLE_MAX_CHARS: usize = 120;

/// 会话现在的实时状态。同时满足几种时按声明顺序取第一个：
/// 等你回答 > 在跑 > 后台任务 > 闲着。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LiveStateKind {
    AwaitingUser,
    Running,
    Background,
    Idle,
}

impl LiveStateKind {
    /// 工具参数里的 `state`；不是四个值之一时 `None`。
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "awaiting_user" => Some(Self::AwaitingUser),
            "running" => Some(Self::Running),
            "background" => Some(Self::Background),
            "idle" => Some(Self::Idle),
            _ => None,
        }
    }
}

/// 一条会话的 `live`。`awaiting_user` 时带 `reason` / `since` / `via_child`，
/// 值和列表行上的 `awaiting` 相同；不带提示本身的内容（命令、提问文字、计划正文）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionLive {
    pub state: LiveStateKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<AwaitingReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via_child: Option<bool>,
}

impl SessionLive {
    /// 按优先顺序定一条会话的状态。`awaiting` 是这条会话列表行上的 `awaiting`
    /// （含子会话往上传的），`running` / `background` 是它在不在那两个集合里。
    pub fn classify(
        awaiting: Option<&ConversationAwaiting>,
        running: bool,
        background: bool,
    ) -> Self {
        if let Some(a) = awaiting {
            return Self {
                state: LiveStateKind::AwaitingUser,
                reason: Some(a.reason),
                since: Some(a.since),
                via_child: Some(a.via_child),
            };
        }
        let state = if running {
            LiveStateKind::Running
        } else if background {
            LiveStateKind::Background
        } else {
            LiveStateKind::Idle
        };
        Self {
            state,
            reason: None,
            since: None,
            via_child: None,
        }
    }
}

/// 从活着的连接一次取齐的实时状态（各取一次全量，再按会话编号对）。
#[derive(Debug, Clone, Default)]
pub struct LiveSnapshot {
    /// 每个会话自己在等什么（`ConnectionManager::awaiting_by_conversation`），
    /// 还没往祖先会话上传。
    pub awaiting: HashMap<i32, ConversationAwaiting>,
    /// 有一轮在跑的会话（`ConnectionManager::running_conversations`）。
    pub running: HashSet<i32>,
    /// 侧栏显示后台沙漏的会话（`ConnectionManager::list_background_pending`）。
    pub background: HashSet<i32>,
}

/// 实时状态的来源。生产上读 `ConnectionManager`，测试里给一个现成的快照。
#[async_trait]
pub trait LiveSessionSource: Send + Sync {
    async fn snapshot(&self) -> LiveSnapshot;
}

/// 没有连接管理器时用的：所有会话都是闲着。
pub struct NoLiveSessions;

#[async_trait]
impl LiveSessionSource for NoLiveSessions {
    async fn snapshot(&self) -> LiveSnapshot {
        LiveSnapshot::default()
    }
}

/// `list_sessions` 的参数，已经在 companion 那边校验过类型。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListSessionsQuery {
    /// 和文件夹的 `name` / `alias` 不分大小写整词相等，或者和 `path` 完全相等。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<LiveStateKind>,
    /// 关键词，走现有的会话搜索（标题 + 消息正文）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_within_days: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

/// 会话所在文件夹是工作树时，指向的根项目。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionProjectRoot {
    pub folder_id: i32,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
    pub path: String,
}

/// 一条会话的 `project`。聊天会话（隐藏的临时文件夹）只带 `folder_id` 和 `name`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionProject {
    pub folder_id: i32,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root: Option<SessionProjectRoot>,
}

/// `list_sessions` 里的一行。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionListItem {
    pub session_id: i32,
    pub title: Option<String>,
    pub agent_type: String,
    pub model: Option<String>,
    /// 库里的状态（`in_progress` / `pending_review` / `completed` / `cancelled`）。
    pub status: String,
    /// 按侧栏口径给的这一轮状态，见 [`turn_state_of`]。
    pub turn_state: String,
    /// 上一轮没跑完程序就停了（进程被杀、退出、崩溃）。只在为真时出现。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub interrupted: bool,
    /// 上一轮以失败收尾时存下来的失败说明。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<SessionTurnError>,
    pub git_branch: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub pinned: bool,
    /// `codeg://session/<id>`。
    pub link: String,
    pub project: SessionProject,
    pub live: SessionLive,
    /// 只在调用这个工具的会话自己那一行出现，值是 `true`。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_self: bool,
    /// 带 `query` 时命中在哪：`title` 或 `message`。
    #[serde(rename = "match", default, skip_serializing_if = "Option::is_none")]
    pub match_kind: Option<String>,
    /// 命中正文时，现有搜索给的那段片段。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snippet: Option<String>,
}

/// `list_sessions` 的结果。令牌无效时是空的默认值。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionList {
    pub sessions: Vec<SessionListItem>,
    /// 带 `query` 时搜索因为时间或数量预算提前停了。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub partial: bool,
    /// 给模型看的说明，比如 `project` 一个都没命中。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

// ---------------------------------------------------------------------------
// `list_projects`：列出侧栏里的项目（根文件夹）和各自的会话计数（只读）。
// ---------------------------------------------------------------------------

/// 项目名下的一个工作树文件夹。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectWorktree {
    pub folder_id: i32,
    pub name: String,
    pub path: String,
    pub git_branch: Option<String>,
}

/// `list_projects` 里的一行：一个根项目（`parent_id` 为空的 regular 文件夹）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectListItem {
    pub folder_id: i32,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
    pub path: String,
    pub worktrees: Vec<ProjectWorktree>,
    /// 名下会话数（含工作树里的），口径和 `list_sessions` 默认列出的一样。
    pub session_count: u32,
    /// `live.state` 是 `running` 的会话数。
    pub running: u32,
    /// `live.state` 是 `awaiting_user` 的会话数。
    pub awaiting_user: u32,
    /// 名下会话最新的 `updated_at`；没有会话时不出现。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_activity: Option<DateTime<Utc>>,
}

/// `list_projects` 的结果。令牌无效时是空的默认值。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectList {
    pub projects: Vec<ProjectListItem>,
    /// 给模型看的说明，比如读库失败。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Listener-facing access to resolve a session by its codeg conversation id. The
/// production impl (`crate::commands::session_info::DbSessionInfoLookup`) reads
/// the DB + parses the on-disk transcript; tests use an in-memory stub. Mirrors
/// [`crate::acp::feedback::SessionFeedbackAccess`] and
/// [`crate::acp::question::SessionQuestionAccess`].
#[async_trait]
pub trait SessionInfoAccess: Send + Sync {
    /// Resolve `session_id` (codeg's internal conversation PK) into a
    /// [`SessionInfo`]. When `max_messages > 0`, include up to that many of the
    /// most recent compacted turns (capped at [`MAX_SESSION_MESSAGES`]). A
    /// missing / deleted id yields [`SessionInfo::not_found`].
    async fn resolve(&self, session_id: i32, max_messages: u32) -> SessionInfo;

    /// 带读法的 [`Self::resolve`]：读某一轮全文（分页）、带不带思考过程。默认忽略
    /// 读法（测试里的桩不用管）；生产实现覆盖它。
    async fn resolve_with(
        &self,
        session_id: i32,
        max_messages: u32,
        _read: &SessionReadOptions,
    ) -> SessionInfo {
        self.resolve(session_id, max_messages).await
    }

    /// `list_sessions`：按 `query` 列出会话。`self_id` 是调用者自己所在的会话，
    /// 它那一行带 `is_self`。默认什么都不列（测试里的桩不用管这个工具）。
    async fn list_sessions(&self, _query: ListSessionsQuery, _self_id: Option<i32>) -> SessionList {
        SessionList::default()
    }

    /// `list_projects`：列出全部根项目和各自的会话计数。默认什么都不列。
    async fn list_projects(&self) -> ProjectList {
        ProjectList::default()
    }

    /// 调度员（#1730）：`session_id` 这个会话在不在调度员文件夹里。`dispatch` 组的
    /// 工具调用时按它查调用者的身份。默认不在（测试里的桩一律当普通会话）。
    async fn is_dispatcher_session(&self, _session_id: i32) -> bool {
        false
    }

    /// 头脑风暴（#2067）：`session_id` 这个会话在不在头脑风暴文件夹里。
    /// `brainstorm_result` 调用时按它查调用者的身份。默认不在。
    async fn is_brainstorm_session(&self, _session_id: i32) -> bool {
        false
    }
}

/// The hot-swappable feature config read at MCP injection time. Kept tiny and
/// separate from the other feature configs so the `sessions` tool group toggles
/// independently — `codeg-mcp` is injected when ANY feature is enabled, and each
/// tool is listed only when its own feature is on.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionInfoConfig {
    pub enabled: bool,
}

/// Shared, hot-swappable handle to [`SessionInfoConfig`]. Cloned into
/// `DelegationInjection` (read at injection) and `AppState` (updated on save).
/// Byte-for-byte mirror of [`crate::acp::question::QuestionRuntimeConfig`].
#[derive(Clone, Default)]
pub struct SessionInfoRuntimeConfig {
    inner: Arc<RwLock<SessionInfoConfig>>,
}

impl SessionInfoRuntimeConfig {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn snapshot(&self) -> SessionInfoConfig {
        self.inner.read().await.clone()
    }

    pub async fn set(&self, cfg: SessionInfoConfig) {
        *self.inner.write().await = cfg;
    }

    /// Convenience read used at MCP injection time.
    pub async fn is_enabled(&self) -> bool {
        self.inner.read().await.enabled
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn not_found_is_soft_and_carries_id() {
        let info = SessionInfo::not_found(42);
        assert!(!info.found);
        assert_eq!(info.session_id, 42);
        assert!(info.messages.is_none());
        assert!(info.note.as_deref().unwrap().contains("42"));
    }

    #[test]
    fn not_found_serializes_without_absent_option_fields() {
        // The skip_serializing_if Options keep the not-found envelope compact.
        let v = serde_json::to_value(SessionInfo::not_found(7)).unwrap();
        assert_eq!(v["found"], false);
        assert_eq!(v["session_id"], 7);
        assert!(v.get("title").is_none());
        assert!(v.get("messages").is_none());
        assert!(v.get("note").is_some());
    }

    fn waiting(reason: AwaitingReason, via_child: bool) -> ConversationAwaiting {
        ConversationAwaiting {
            reason,
            since: "2026-11-29T08:00:00Z".parse().unwrap(),
            via_child,
        }
    }

    /// 四种状态各一条，`awaiting_user` 带列表行上 `awaiting` 的三个值。
    #[test]
    fn classify_each_state_on_its_own() {
        let a = waiting(AwaitingReason::Question, true);
        let live = SessionLive::classify(Some(&a), false, false);
        assert_eq!(live.state, LiveStateKind::AwaitingUser);
        assert_eq!(live.reason, Some(AwaitingReason::Question));
        assert_eq!(live.since, Some(a.since));
        assert_eq!(live.via_child, Some(true));

        let live = SessionLive::classify(None, true, false);
        assert_eq!(live.state, LiveStateKind::Running);
        assert!(live.reason.is_none() && live.since.is_none() && live.via_child.is_none());

        assert_eq!(
            SessionLive::classify(None, false, true).state,
            LiveStateKind::Background
        );
        assert_eq!(
            SessionLive::classify(None, false, false).state,
            LiveStateKind::Idle
        );
    }

    /// 同时满足几种时：等你回答 > 在跑 > 后台任务。
    #[test]
    fn classify_priority_awaiting_then_running_then_background() {
        let a = waiting(AwaitingReason::Permission, false);
        assert_eq!(
            SessionLive::classify(Some(&a), true, true).state,
            LiveStateKind::AwaitingUser
        );
        assert_eq!(
            SessionLive::classify(None, true, true).state,
            LiveStateKind::Running
        );
    }

    #[test]
    fn live_state_parses_only_the_four_values() {
        assert_eq!(
            LiveStateKind::parse("awaiting_user"),
            Some(LiveStateKind::AwaitingUser)
        );
        assert_eq!(
            LiveStateKind::parse("running"),
            Some(LiveStateKind::Running)
        );
        assert_eq!(
            LiveStateKind::parse("background"),
            Some(LiveStateKind::Background)
        );
        assert_eq!(LiveStateKind::parse("idle"), Some(LiveStateKind::Idle));
        assert_eq!(LiveStateKind::parse("busy"), None);
    }

    /// `is_self` 只在 true 时出现；`match` 用的是这个名字。
    #[test]
    fn list_item_wire_shape() {
        let item = SessionListItem {
            session_id: 3,
            title: None,
            agent_type: "codex".into(),
            model: None,
            status: "completed".into(),
            turn_state: "completed".into(),
            interrupted: false,
            last_error: None,
            git_branch: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
            pinned: false,
            link: "codeg://session/3".into(),
            project: SessionProject {
                folder_id: 1,
                name: "demo".into(),
                alias: None,
                path: None,
                root: None,
            },
            live: SessionLive::classify(None, false, false),
            is_self: false,
            match_kind: Some("title".into()),
            snippet: None,
        };
        let v = serde_json::to_value(&item).unwrap();
        assert!(v.get("is_self").is_none());
        assert!(v.get("interrupted").is_none() && v.get("last_error").is_none());
        assert_eq!(v["turn_state"], "completed");
        assert_eq!(v["match"], "title");
        assert_eq!(v["live"], serde_json::json!({ "state": "idle" }));
        assert!(v.get("model").is_some(), "model 没有值时也带着（null）");
        let v = serde_json::to_value(SessionListItem {
            is_self: true,
            ..item
        })
        .unwrap();
        assert_eq!(v["is_self"], true);
    }

    #[tokio::test]
    async fn runtime_config_round_trips() {
        let cfg = SessionInfoRuntimeConfig::new();
        assert!(!cfg.is_enabled().await);
        cfg.set(SessionInfoConfig { enabled: true }).await;
        assert!(cfg.is_enabled().await);
        assert_eq!(cfg.snapshot().await, SessionInfoConfig { enabled: true });
    }
}
