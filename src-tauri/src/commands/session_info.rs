//! `get_session_info` backing logic + settings persistence.
//!
//! Two surfaces live here, mirroring `crate::commands::question`:
//!
//!   * [`DbSessionInfoLookup`] — the production [`SessionInfoAccess`] impl the
//!     delegation listener calls to resolve a referenced session
//!     (`codeg://session/<id>`) into metadata + token stats and, on demand, a
//!     bounded compacted view of its recent messages. It reuses
//!     [`get_folder_conversation_core`] (which reads the conversation row, uses
//!     its bound `external_id` + `agent_type` to pick the right parser, and parses
//!     the on-disk transcript off the runtime via `spawn_blocking`).
//!   * The `session_info.enabled` settings knob (**default true**) — read at MCP
//!     injection time via [`SessionInfoRuntimeConfig`]. Persist + apply + broadcast
//!     follows the exact shape of the ask-question / feedback toggles.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};

use crate::acp::session_info::{
    turn_state_of, ListSessionsQuery, LiveSessionSource, LiveSnapshot, LiveStateKind,
    NoLiveSessions, ProjectList, ProjectListItem, ProjectWorktree, SessionInfo, SessionInfoAccess,
    SessionInfoConfig, SessionInfoRuntimeConfig, SessionList, SessionListItem, SessionLive,
    SessionMessageItem, SessionMessages, SessionProject, SessionProjectRoot, SessionReadOptions,
    SessionTurnError, SessionTurnPage, TurnPick, LIST_SESSIONS_DEFAULT_LIMIT,
    LIST_SESSIONS_MAX_LIMIT, LIST_TITLE_MAX_CHARS, MAX_SESSION_MESSAGES, TURN_PAGE_MAX_CHARS,
};
use crate::app_error::AppCommandError;
use crate::commands::conversations::get_folder_conversation_core;
use crate::db::service::{app_metadata_service, conversation_service, folder_service};
use crate::db::AppDatabase;
use crate::models::agent::AgentType;
use crate::models::message::{ContentBlock, MessageTurn, TurnRole};
use crate::web::event_bridge::{emit_event, EventEmitter, SESSION_INFO_SETTINGS_CHANGED_EVENT};

/// Upper bound on a single compacted turn's text. Keeps one chatty turn from
/// dominating the budget; longer text is truncated with an ellipsis marker.
/// 思考过程不算在里面（默认不给；`include_thinking` 时单独截这么多）。
const PER_TURN_CHARS: usize = 1_500;

/// Overall character budget across all included turns (text, thinking when
/// asked for, AND tool names).
/// Walked newest-first so the most recent context survives; older turns are
/// dropped once this is exhausted.
const OVERALL_CHARS: usize = 16_000;

/// Per-turn caps on the collected tool names, so a turn with thousands of
/// `ToolUse` blocks (or one with a pathologically long tool name) can't inflate
/// the payload past the text budget. Tool-name chars are ALSO charged against
/// [`OVERALL_CHARS`].
const MAX_TOOLS_PER_TURN: usize = 16;
const MAX_TOOL_NAME_CHARS: usize = 64;

/// How long the transcript parse may run before the resolver gives up and returns
/// metadata only. The session keeps existing; the agent simply gets no messages
/// this call (with a `note` explaining why). Generous for large session files,
/// bounded so a pathological file can't pin the round-trip.
///
/// NOTE: this bounds the *response latency*, not the underlying work — the parse
/// runs on tokio's blocking pool (`spawn_blocking` inside
/// `get_folder_conversation_core`), which cannot be canceled, so a timed-out parse
/// keeps running to completion in the background. [`MAX_CONCURRENT_PARSES`] is what
/// actually protects the blocking pool from a flood of large-session reads.
const PARSE_TIMEOUT: Duration = Duration::from_secs(8);

/// Cap on concurrent transcript parses across all `get_session_info` calls. A
/// small bound keeps a burst of reads on large sessions from saturating tokio's
/// blocking pool (each parse pins one blocking thread, uncancelable). Excess
/// concurrent callers do NOT queue — `bounded_parse` uses a non-blocking
/// `try_acquire`, so a call that finds every slot taken returns `Busy` and
/// degrades to metadata-only immediately.
const MAX_CONCURRENT_PARSES: usize = 4;

/// Production [`SessionInfoAccess`]: resolves a session by codeg conversation id
/// against the DB + on-disk transcript. Wraps an `Arc<AppDatabase>` (like
/// `DbDepthLookup` / `DbChildStatusLookup`) plus a semaphore bounding concurrent
/// transcript parses. Construct via [`DbSessionInfoLookup::new`].
pub struct DbSessionInfoLookup {
    pub db: Arc<AppDatabase>,
    /// Limits concurrent `get_folder_conversation_core` parses (see
    /// [`MAX_CONCURRENT_PARSES`]).
    parse_limit: Arc<tokio::sync::Semaphore>,
    /// `list_sessions` 的实时状态从这里一次取齐。默认 [`NoLiveSessions`]（全是闲着），
    /// 生产上用 [`Self::with_live`] 接上连接管理器。
    live: Arc<dyn LiveSessionSource>,
}

impl DbSessionInfoLookup {
    pub fn new(db: Arc<AppDatabase>) -> Self {
        Self {
            db,
            parse_limit: Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_PARSES)),
            live: Arc::new(NoLiveSessions),
        }
    }

    /// 接上实时状态的来源（[`ConnectionManagerLiveSessions`]）。
    pub fn with_live(mut self, live: Arc<dyn LiveSessionSource>) -> Self {
        self.live = live;
        self
    }
}

/// 生产上的 [`LiveSessionSource`]：从连接管理器各取一次全量的集合——侧栏的
/// 「等你回答」、`running_conversations`、后台沙漏的 `list_background_pending`。
pub struct ConnectionManagerLiveSessions {
    pub manager: Arc<crate::acp::manager::ConnectionManager>,
}

#[async_trait]
impl LiveSessionSource for ConnectionManagerLiveSessions {
    async fn snapshot(&self) -> LiveSnapshot {
        LiveSnapshot {
            awaiting: self.manager.awaiting_by_conversation().await,
            running: self
                .manager
                .running_conversations()
                .await
                .into_iter()
                .collect(),
            background: self
                .manager
                .list_background_pending()
                .await
                .into_iter()
                .map(|entry| entry.conversation_id)
                .collect(),
        }
    }
}

#[async_trait]
impl SessionInfoAccess for DbSessionInfoLookup {
    async fn resolve(&self, session_id: i32, max_messages: u32) -> SessionInfo {
        self.resolve_with(session_id, max_messages, &SessionReadOptions::default())
            .await
    }

    async fn resolve_with(
        &self,
        session_id: i32,
        max_messages: u32,
        read: &SessionReadOptions,
    ) -> SessionInfo {
        let conn = &self.db.conn;
        // get_by_id is the authoritative existence + metadata source (cheap PK
        // lookup, already filters soft-deleted). Resolve it FIRST so a missing
        // session is cleanly "not found" rather than conflated with a parse error.
        let summary = match conversation_service::get_by_id(conn, session_id).await {
            Ok(s) => s,
            Err(_) => return SessionInfo::not_found(session_id),
        };

        let (workspace_path, workspace_name) =
            match folder_service::get_folder_by_id(conn, summary.folder_id).await {
                Ok(Some(folder)) => (Some(folder.path), Some(folder.name)),
                _ => (None, None),
            };

        let mut info = SessionInfo {
            found: true,
            session_id: summary.id,
            external_id: summary.external_id.clone(),
            agent_type: Some(agent_type_str(summary.agent_type)),
            title: summary.title.clone().filter(|t| !t.trim().is_empty()),
            status: Some(summary.status.clone()),
            turn_state: Some(turn_state_of(&summary.status)),
            interrupted: summary.interrupted_at.is_some(),
            last_error: incomplete_turn_error(conn, summary.id, &summary.status).await,
            model: summary.model.clone(),
            git_branch: summary.git_branch.clone(),
            workspace_path,
            workspace_name,
            // 库里的消息数对智能体会话一直是建行时的 0，不给；解析了记录再填（#2966）。
            message_count: None,
            created_at: Some(summary.created_at),
            updated_at: Some(summary.updated_at),
            parent_id: summary.parent_id,
            is_delegation_child: summary.parent_id.is_some(),
            stats: None,
            messages: None,
            turn: None,
            note: None,
        };

        // 要读某一轮时，就算 max_messages 是 0 也要解析记录。
        if max_messages == 0 && read.turn.is_none() {
            return info;
        }
        let max = max_messages.min(MAX_SESSION_MESSAGES);

        // Parse the transcript off the hot path, gated by `parse_limit` and bounded
        // by PARSE_TIMEOUT (see `bounded_parse`). A busy / timeout / parse error all
        // degrade to metadata-only with an explanatory note rather than failing the
        // whole tool call.
        let conn_owned = self.db.conn.clone();
        let parse =
            async move { get_folder_conversation_core(&conn_owned, session_id).await };
        match bounded_parse(self.parse_limit.clone(), PARSE_TIMEOUT, parse).await {
            ParseSlot::Ready(Ok((detail, parsed_title))) => {
                if info.title.is_none() {
                    info.title = parsed_title.filter(|t| !t.trim().is_empty());
                }
                // get_folder_conversation_core sets summary.message_count to the
                // parsed turn count — more accurate than the stored row.
                info.message_count = Some(detail.summary.message_count);
                info.stats = detail.session_stats;
                if max > 0 {
                    info.messages = Some(compact_turns(&detail.turns, max, read.include_thinking));
                }
                if let Some(pick) = read.turn {
                    match turn_page(&detail.turns, pick, read) {
                        Ok(page) => info.turn = Some(page),
                        Err(note) => info.note = Some(note),
                    }
                }
            }
            ParseSlot::Ready(Err(_)) => {
                info.note = Some(
                    "Recent messages are unavailable — the session transcript could not be parsed."
                        .to_string(),
                );
            }
            ParseSlot::Busy => {
                info.note = Some(
                    "Recent messages are unavailable — too many session reads are in progress. \
                     Retry, or call again with max_messages: 0 for metadata only."
                        .to_string(),
                );
            }
            ParseSlot::TimedOut => {
                info.note = Some(
                    "Recent messages are unavailable — reading the session transcript timed out. \
                     Retry, or call again with max_messages: 0 for metadata only."
                        .to_string(),
                );
            }
        }
        info
    }

    async fn list_sessions(&self, query: ListSessionsQuery, self_id: Option<i32>) -> SessionList {
        list_sessions_from_db(&self.db.conn, self.live.as_ref(), query, self_id).await
    }

    async fn list_projects(&self) -> ProjectList {
        list_projects_from_db(&self.db.conn, self.live.as_ref()).await
    }

    async fn is_dispatcher_session(&self, session_id: i32) -> bool {
        is_dispatcher_conversation(&self.db.conn, session_id).await
    }

    async fn is_brainstorm_session(&self, session_id: i32) -> bool {
        is_conversation_in_kind(
            &self.db.conn,
            session_id,
            crate::db::entities::folder::FolderKind::Brainstorm,
        )
        .await
    }
}

/// 会话 `session_id` 没删除，并且在没删除的调度员文件夹里。读库出错时按「不是」算：
/// 宁可拒掉调度员的一次调用，也不放过别的会话。
async fn is_dispatcher_conversation(conn: &DatabaseConnection, session_id: i32) -> bool {
    is_conversation_in_kind(
        conn,
        session_id,
        crate::db::entities::folder::FolderKind::Dispatcher,
    )
    .await
}

/// 会话 `session_id` 没删除，并且所在的文件夹没删除、种类是 `kind`。读库出错时按
/// 「不是」算。
async fn is_conversation_in_kind(
    conn: &DatabaseConnection,
    session_id: i32,
    kind: crate::db::entities::folder::FolderKind,
) -> bool {
    let Ok(summary) = conversation_service::get_by_id(conn, session_id).await else {
        return false;
    };
    matches!(
        folder_service::get_folder_by_id(conn, summary.folder_id).await,
        Ok(Some(folder)) if folder.kind == kind
    )
}

/// `list_projects` 的实现：没删除的 regular 根文件夹，各带工作树和会话计数。只查库
/// 和内存里的连接状态，不读任何会话文件。会话的口径和 `list_sessions` 默认列出的
/// 一样（没删除、不含子会话和 loop），状态计数用同一个 [`SessionLive::classify`]。
async fn list_projects_from_db(
    conn: &DatabaseConnection,
    live: &dyn LiveSessionSource,
) -> ProjectList {
    use crate::db::entities::conversation::ConversationKind;
    use crate::db::entities::folder::{self, FolderKind};
    use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};

    let read_failed = || ProjectList {
        projects: Vec::new(),
        note: Some("Could not read the project list. Retry in a moment.".to_string()),
    };
    let folders: Vec<folder::Model> = match folder::Entity::find()
        .filter(folder::Column::DeletedAt.is_null())
        .all(conn)
        .await
    {
        Ok(rows) => rows,
        Err(error) => {
            tracing::warn!(%error, "list_projects: read folders");
            return read_failed();
        }
    };
    let mut rows = match conversation_service::list_all_filtered(
        conn, None, None, None, None, None, false, false,
    )
    .await
    {
        Ok(rows) => rows,
        Err(error) => {
            tracing::warn!(%error, "list_projects: read conversations");
            return read_failed();
        }
    };
    rows.retain(|r| matches!(r.kind, ConversationKind::Regular | ConversationKind::Chat));

    // 实时状态一次取齐，「等你回答」含子会话往上传的，和 list_sessions 同一份。
    let LiveSnapshot {
        awaiting,
        running,
        background,
    } = live.snapshot().await;
    crate::acp::awaiting::fill_list_awaiting_from(awaiting, conn, &mut rows).await;

    // 文件夹 → 它算在哪个根项目下（根项目自己，或工作树的 parent_id）。
    let root_of: HashMap<i32, i32> = folders
        .iter()
        .filter(|f| f.kind == FolderKind::Regular)
        .map(|f| (f.id, f.parent_id.unwrap_or(f.id)))
        .collect();
    let mut projects: Vec<ProjectListItem> = folders
        .iter()
        .filter(|f| f.kind == FolderKind::Regular && f.parent_id.is_none())
        .map(|f| ProjectListItem {
            folder_id: f.id,
            name: f.name.clone(),
            alias: clean_alias(f.alias.as_deref()).map(String::from),
            path: f.path.clone(),
            worktrees: folders
                .iter()
                .filter(|w| w.kind == FolderKind::Regular && w.parent_id == Some(f.id))
                .map(|w| ProjectWorktree {
                    folder_id: w.id,
                    name: w.name.clone(),
                    path: w.path.clone(),
                    git_branch: w.git_branch.clone(),
                })
                .collect(),
            session_count: 0,
            running: 0,
            awaiting_user: 0,
            last_activity: None,
        })
        .collect();
    let index: HashMap<i32, usize> = projects
        .iter()
        .enumerate()
        .map(|(i, p)| (p.folder_id, i))
        .collect();

    for row in &rows {
        // 聊天会话的文件夹不是 regular，不属于任何项目；根项目被删了的工作树也跳过。
        let Some(i) = root_of.get(&row.folder_id).and_then(|root| index.get(root)) else {
            continue;
        };
        let p = &mut projects[*i];
        p.session_count += 1;
        match SessionLive::classify(
            row.awaiting.as_ref(),
            running.contains(&row.id),
            background.contains(&row.id),
        )
        .state
        {
            LiveStateKind::AwaitingUser => p.awaiting_user += 1,
            LiveStateKind::Running => p.running += 1,
            LiveStateKind::Background | LiveStateKind::Idle => {}
        }
        if p.last_activity.is_none_or(|t| row.updated_at > t) {
            p.last_activity = Some(row.updated_at);
        }
    }

    // 最近活动从新到旧，没有会话的排最后；同一时刻（或都没有会话）按编号，结果稳定。
    projects.sort_by(|a, b| {
        b.last_activity
            .cmp(&a.last_activity)
            .then(a.folder_id.cmp(&b.folder_id))
    });
    ProjectList {
        projects,
        note: None,
    }
}

/// `list_sessions` 的实现。不带 `query` 时只查库和内存里的连接状态，不读任何会话
/// 文件；带 `query` 时走现有的会话搜索，沿用它的时间和数量预算。
async fn list_sessions_from_db(
    conn: &DatabaseConnection,
    live: &dyn LiveSessionSource,
    query: ListSessionsQuery,
    self_id: Option<i32>,
) -> SessionList {
    use crate::db::entities::conversation::ConversationKind;
    use crate::db::entities::folder;
    use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};

    let limit = query
        .limit
        .unwrap_or(LIST_SESSIONS_DEFAULT_LIMIT)
        .clamp(1, LIST_SESSIONS_MAX_LIMIT) as usize;

    let folders: HashMap<i32, folder::Model> = match folder::Entity::find()
        .filter(folder::Column::DeletedAt.is_null())
        .all(conn)
        .await
    {
        Ok(rows) => rows.into_iter().map(|f| (f.id, f)).collect(),
        Err(error) => {
            tracing::warn!(%error, "list_sessions: read folders");
            return SessionList {
                note: Some("Could not read the session list. Retry in a moment.".to_string()),
                ..Default::default()
            };
        }
    };

    // `project`：一个都没命中时直接返回空列表和说明，不退回到全部会话。
    let scope: Option<Vec<i32>> = match query.project.as_deref().map(str::trim) {
        Some(wanted) if !wanted.is_empty() => {
            let ids = project_scope(&folders, wanted);
            if ids.is_empty() {
                return SessionList {
                    note: Some(format!(
                        "No project matches \"{wanted}\". `project` must equal a project's \
                         name or alias (case-insensitive) or its full path; call \
                         list_projects first to see the projects' names, aliases and paths."
                    )),
                    ..Default::default()
                };
            }
            Some(ids)
        }
        _ => None,
    };

    // 和侧栏同一个口径：没删除、所在文件夹没删除、不含子会话和 loop，从新到旧。
    let mut rows = match conversation_service::list_all_filtered(
        conn,
        scope.clone(),
        None,
        None,
        None,
        None,
        false,
        false,
    )
    .await
    {
        Ok(rows) => rows,
        Err(error) => {
            tracing::warn!(%error, "list_sessions: read conversations");
            return SessionList {
                note: Some("Could not read the session list. Retry in a moment.".to_string()),
                ..Default::default()
            };
        }
    };
    rows.retain(|r| matches!(r.kind, ConversationKind::Regular | ConversationKind::Chat));

    // 调度员文件夹的对话不在上面的列表里（`list_all_filtered` 排除了）。调用者自己
    // 是调度员的对话时，把它自己那一行按更新时间补回去，后面的条件照样筛。
    // 补回来时记下这一行：后面的关键词搜索也排除了它，要单独搜它自己。
    let mut self_dispatcher_row = None;
    if scope.is_none() {
        if let Some(me) = self_id.filter(|id| !rows.iter().any(|r| r.id == *id)) {
            if let Ok(row) = conversation_service::get_by_id(conn, me).await {
                let in_dispatcher = folders
                    .get(&row.folder_id)
                    .is_some_and(|f| f.kind == crate::db::entities::folder::FolderKind::Dispatcher);
                if in_dispatcher && row.parent_id.is_none() {
                    let at = rows
                        .iter()
                        .position(|r| r.updated_at < row.updated_at)
                        .unwrap_or(rows.len());
                    self_dispatcher_row = Some(row.clone());
                    rows.insert(at, row);
                }
            }
        }
    }

    if let Some(days) = query.updated_within_days {
        let cutoff = chrono::Utc::now() - chrono::Duration::days(i64::from(days));
        rows.retain(|r| r.updated_at >= cutoff);
    }

    // `query`：会话编号 → (标题命中, 正文片段)。
    let mut partial = false;
    let mut matched: Option<HashMap<i32, (bool, Option<String>)>> = None;
    if let Some(text) = query
        .query
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
    {
        // 结果条数要现有搜索允许的最多（它自己压到上限），后面还要和别的条件取交集。
        match crate::commands::conversations::search_conversation_messages_core(
            conn,
            scope.clone(),
            None,
            text.to_string(),
            Some(usize::MAX),
        )
        .await
        {
            Ok(found) => {
                partial = found.stopped.is_some();
                let mut hits: HashMap<i32, (bool, Option<String>)> = found
                    .results
                    .into_iter()
                    .map(|r| {
                        let snippet = r.hits.into_iter().next().map(|h| h.snippet);
                        (r.conversation.id, (r.title_match, snippet))
                    })
                    .collect();
                // 调度员自己那一行：只搜它自己（标题和会话记录），不和别的调度员对话
                // 一起搜，免得被搜索的条数上限挤掉。
                if let Some(row) = self_dispatcher_row.take() {
                    match crate::commands::conversations::search_one_conversation_core(
                        conn,
                        row,
                        text.to_string(),
                    )
                    .await
                    {
                        Ok(Some(r)) => {
                            let snippet = r.hits.into_iter().next().map(|h| h.snippet);
                            hits.insert(r.conversation.id, (r.title_match, snippet));
                        }
                        Ok(None) => {}
                        Err(error) => {
                            tracing::warn!(error = %error.message, "list_sessions: search own");
                            partial = true;
                        }
                    }
                }
                matched = Some(hits);
            }
            Err(error) => {
                tracing::warn!(error = %error.message, "list_sessions: search");
                return SessionList {
                    partial: true,
                    note: Some(
                        "The keyword search failed. Retry, or call without `query`.".to_string(),
                    ),
                    ..Default::default()
                };
            }
        }
    }
    if let Some(matched) = &matched {
        rows.retain(|r| matched.contains_key(&r.id));
    }

    // 实时状态一次取齐；「等你回答」和列表行上的 `awaiting` 同一份（含子会话往上传的）。
    let LiveSnapshot {
        awaiting,
        running,
        background,
    } = live.snapshot().await;
    crate::acp::awaiting::fill_list_awaiting_from(awaiting, conn, &mut rows).await;

    let mut sessions = Vec::new();
    for row in rows {
        let live = SessionLive::classify(
            row.awaiting.as_ref(),
            running.contains(&row.id),
            background.contains(&row.id),
        );
        if query.state.is_some_and(|wanted| wanted != live.state) {
            continue;
        }
        if sessions.len() >= limit {
            break;
        }
        let (match_kind, snippet) = match matched.as_ref().and_then(|m| m.get(&row.id)) {
            Some((true, snippet)) => (Some("title".to_string()), snippet.clone()),
            Some((false, snippet)) => (Some("message".to_string()), snippet.clone()),
            None => (None, None),
        };
        sessions.push(SessionListItem {
            session_id: row.id,
            title: row
                .title
                .as_deref()
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(|t| truncate_chars(t, LIST_TITLE_MAX_CHARS)),
            agent_type: agent_type_str(row.agent_type),
            model: row.model,
            turn_state: turn_state_of(&row.status),
            interrupted: row.interrupted_at.is_some(),
            last_error: incomplete_turn_error(conn, row.id, &row.status).await,
            status: row.status,
            git_branch: row.git_branch,
            created_at: row.created_at,
            updated_at: row.updated_at,
            pinned: row.pinned_at.is_some(),
            link: format!("codeg://session/{}", row.id),
            project: session_project(&folders, row.folder_id),
            live,
            is_self: self_id == Some(row.id),
            match_kind,
            snippet,
        });
    }
    SessionList {
        sessions,
        partial,
        note: None,
    }
}

/// 上一轮的失败说明：只在本轮未完成（`cancelled`）时给。失败说明只在 TurnComplete 时清，
/// 重试后在跑、手动标完成、后台轮次结束的会话库里还留着旧的，交出去调度员会误报失败。
async fn incomplete_turn_error(
    conn: &DatabaseConnection,
    conversation_id: i32,
    status: &str,
) -> Option<SessionTurnError> {
    if status != "cancelled" {
        return None;
    }
    crate::acp::turn_failure::load(conn, conversation_id)
        .await
        .map(Into::into)
}

/// `project` 参数命中的文件夹：和 `name`、`alias` 不分大小写整词相等，或者和
/// `path` 完全相等。命中根项目时带上它名下的工作树。故意不做模糊匹配：认错项目
/// 的代价比找不到大。隐藏的聊天文件夹不算项目。
fn project_scope(
    folders: &HashMap<i32, crate::db::entities::folder::Model>,
    wanted: &str,
) -> Vec<i32> {
    use crate::db::entities::folder::FolderKind;
    let hit = |f: &crate::db::entities::folder::Model| folder_matches_project(f, wanted);
    let mut ids = std::collections::BTreeSet::new();
    for f in folders
        .values()
        .filter(|f| f.kind == FolderKind::Regular && hit(f))
    {
        ids.insert(f.id);
        if f.parent_id.is_none() {
            ids.extend(
                folders
                    .values()
                    .filter(|w| w.parent_id == Some(f.id))
                    .map(|w| w.id),
            );
        }
    }
    ids.into_iter().collect()
}

/// 文件夹 `f` 本身是不是 `project` 参数说的那个：和 `name`、`alias` 不分大小写
/// 整词相等，或者和 `path` 完全相等。不看种类，也不带工作树，调用方自己筛。
/// 调度员的 `start_session` / `get_project_memory`（`commands::dispatch_tools`）
/// 用同一条规则。
pub(crate) fn folder_matches_project(f: &crate::db::entities::folder::Model, wanted: &str) -> bool {
    let wanted_lower = wanted.to_lowercase();
    f.path == wanted
        || f.name.to_lowercase() == wanted_lower
        || clean_alias(f.alias.as_deref()).is_some_and(|a| a.to_lowercase() == wanted_lower)
}

/// 一条会话的 `project`。聊天会话的文件夹是隐藏的临时目录，只带编号和名字。
fn session_project(
    folders: &HashMap<i32, crate::db::entities::folder::Model>,
    folder_id: i32,
) -> SessionProject {
    use crate::db::entities::folder::FolderKind;
    let Some(f) = folders.get(&folder_id) else {
        return SessionProject {
            folder_id,
            name: String::new(),
            alias: None,
            path: None,
            root: None,
        };
    };
    if f.kind == FolderKind::Chat {
        return SessionProject {
            folder_id,
            name: f.name.clone(),
            alias: None,
            path: None,
            root: None,
        };
    }
    let root = f
        .parent_id
        .and_then(|pid| folders.get(&pid))
        .map(|r| SessionProjectRoot {
            folder_id: r.id,
            name: r.name.clone(),
            alias: clean_alias(r.alias.as_deref()).map(String::from),
            path: r.path.clone(),
        });
    SessionProject {
        folder_id,
        name: f.name.clone(),
        alias: clean_alias(f.alias.as_deref()).map(String::from),
        path: Some(f.path.clone()),
        root,
    }
}

/// 空白的别名当作没有。
fn clean_alias(alias: Option<&str>) -> Option<&str> {
    alias.map(str::trim).filter(|a| !a.is_empty())
}

/// Outcome of a permit-gated, timeout-bounded parse (see [`bounded_parse`]).
enum ParseSlot<T> {
    /// The parse completed within the timeout; carries its result.
    Ready(T),
    /// No parse slot was free — work was NOT started (caller should degrade now).
    Busy,
    /// A slot was taken and the parse started, but the caller's wait elapsed. The
    /// detached worker keeps its permit until the (uncancelable) work finishes, so
    /// the slot count keeps bounding real blocking concurrency.
    TimedOut,
}

/// Run `parse` under a real concurrency bound: acquire one of `parse_limit`'s
/// permits with a NON-blocking `try_acquire` (so a flood returns [`ParseSlot::Busy`]
/// instead of queueing), spawn the work into a detached task that holds the permit
/// until `parse` actually returns, and wait for it for at most `timeout`.
///
/// The permit lives with the spawned task — NOT with the caller's `timeout` future
/// — so when the caller gives up ([`ParseSlot::TimedOut`]) the permit stays held
/// until the underlying (uncancelable `spawn_blocking`) parse completes. That is
/// what makes `MAX_CONCURRENT_PARSES` bound the number of in-flight blocking parses
/// even under repeated timeouts, rather than just the number of waiting callers.
async fn bounded_parse<Fut, T>(
    parse_limit: Arc<tokio::sync::Semaphore>,
    timeout: Duration,
    parse: Fut,
) -> ParseSlot<T>
where
    Fut: std::future::Future<Output = T> + Send + 'static,
    T: Send + 'static,
{
    // try_acquire (not acquire): don't queue behind busy parses — fail fast so the
    // caller can return metadata-only immediately instead of piling up tasks.
    let Ok(permit) = parse_limit.try_acquire_owned() else {
        return ParseSlot::Busy;
    };
    let handle = tokio::spawn(async move {
        // Hold the permit for the WHOLE parse; released only when `parse` returns.
        let _permit = permit;
        parse.await
    });
    match tokio::time::timeout(timeout, handle).await {
        Ok(Ok(value)) => ParseSlot::Ready(value),
        // Task panicked — treat as a failed parse (no value).
        Ok(Err(_join)) => ParseSlot::TimedOut,
        // Caller's wait elapsed; the detached task keeps running with its permit.
        Err(_) => ParseSlot::TimedOut,
    }
}

/// Snake_case wire form of an [`AgentType`] (e.g. `claude_code`) — matches the
/// `conversation.agent_type` column and the frontend's `ALL_AGENT_TYPES`.
fn agent_type_str(at: AgentType) -> String {
    serde_json::to_value(at)
        .ok()
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_default()
}

/// Compact the most recent `max` turns into [`SessionMessages`]. Walks the turns
/// newest-first so the freshest context is kept under [`OVERALL_CHARS`], always
/// retaining at least the newest turn, then restores chronological order.
fn compact_turns(turns: &[MessageTurn], max: u32, include_thinking: bool) -> SessionMessages {
    let total = turns.len();
    let max = max as usize;
    let mut items: Vec<SessionMessageItem> = Vec::new();
    let mut budget = OVERALL_CHARS;

    for (index, turn) in turns.iter().enumerate().rev() {
        if items.len() >= max {
            break;
        }
        let item = compact_turn(turn, index, include_thinking);
        // Charge the text, the thinking (when asked for) and the (bounded) tool
        // names against the budget so a turn can't smuggle an oversized payload
        // through `tools`.
        let cost = item.text.chars().count()
            + item.thinking.as_deref().map_or(0, |t| t.chars().count())
            + item.tools.iter().map(|t| t.chars().count()).sum::<usize>();
        // Always keep the newest turn; stop once the budget can't fit the next.
        if !items.is_empty() && cost > budget {
            break;
        }
        budget = budget.saturating_sub(cost);
        items.push(item);
    }
    items.reverse();

    let included = items.len();
    SessionMessages {
        total: total as u32,
        included: included as u32,
        truncated: included < total,
        items,
    }
}

/// 一轮里拆出来的几样：正文（Text 和失败说明）、思考过程、工具名。
struct TurnParts<'a> {
    text: Vec<&'a str>,
    thinking: Vec<&'a str>,
    tools: Vec<String>,
}

fn turn_parts(turn: &MessageTurn) -> TurnParts<'_> {
    let mut parts = TurnParts {
        text: Vec::new(),
        thinking: Vec::new(),
        tools: Vec::new(),
    };
    for block in &turn.blocks {
        match block {
            ContentBlock::Text { text } | ContentBlock::TurnError { message: text, .. } => {
                let t = text.trim();
                if !t.is_empty() {
                    parts.text.push(t);
                }
            }
            ContentBlock::Thinking { text } => {
                let t = text.trim();
                if !t.is_empty() {
                    parts.thinking.push(t);
                }
            }
            // Bound the count per turn and each name's length; dedup on the
            // truncated form so the collected `tools` can't exceed
            // MAX_TOOLS_PER_TURN * MAX_TOOL_NAME_CHARS. Once the cap is hit the
            // guard fails and further ToolUse blocks fall through to `_`.
            ContentBlock::ToolUse { tool_name, .. }
                if parts.tools.len() < MAX_TOOLS_PER_TURN && !tool_name.is_empty() =>
            {
                let name = truncate_chars(tool_name, MAX_TOOL_NAME_CHARS);
                if !parts.tools.contains(&name) {
                    parts.tools.push(name);
                }
            }
            // Tool results, images, and image-generation carry no useful plain
            // text for a compact preview — skipped to keep the payload lean.
            _ => {}
        }
    }
    parts
}

fn role_str(role: &TurnRole) -> String {
    match role {
        TurnRole::User => "user",
        TurnRole::Assistant => "assistant",
        TurnRole::System => "system",
    }
    .to_string()
}

/// One turn → role + truncated text (Text blocks, and a failed turn's account of
/// the failure) + tool names. 思考过程不算进正文：默认不给，`include_thinking` 时
/// 放进单独的 `thinking`，另截 [`PER_TURN_CHARS`]。
fn compact_turn(turn: &MessageTurn, index: usize, include_thinking: bool) -> SessionMessageItem {
    let parts = turn_parts(turn);
    let full = parts.text.join("\n");
    let chars = full.chars().count();
    let text = truncate_chars(&full, PER_TURN_CHARS);
    let thinking = (include_thinking && !parts.thinking.is_empty())
        .then(|| truncate_chars(&parts.thinking.join("\n"), PER_TURN_CHARS));
    SessionMessageItem {
        index: index as u32,
        role: role_str(&turn.role),
        text,
        chars: (chars > PER_TURN_CHARS).then_some(chars as u32),
        thinking,
        tools: parts.tools,
    }
}

/// 一轮的「最后一段回复」：最后一次工具调用之后的正文，按原样拼起来（和连接上
/// `last_assistant_text` 的拼法一样），去掉首尾空白。
fn final_reply_of(turn: &MessageTurn) -> String {
    let after_last_tool = turn
        .blocks
        .iter()
        .rposition(|b| matches!(b, ContentBlock::ToolUse { .. }))
        .map_or(0, |i| i + 1);
    turn.blocks[after_last_tool..]
        .iter()
        .filter_map(|b| match b {
            ContentBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<String>()
        .trim()
        .to_string()
}

/// 找「最后一段回复」所在的一轮：从末尾往前看 assistant 轮，跳过系统轮；
/// 遇到用户轮（新的一轮提问）就停。最后一段回复是空的、而且这一轮以工具调用
/// 收尾时也停（这一轮没有收尾的话）。
fn last_reply_turn(turns: &[MessageTurn]) -> Option<(usize, String)> {
    for (index, turn) in turns.iter().enumerate().rev() {
        match turn.role {
            TurnRole::System => continue,
            TurnRole::User => return None,
            TurnRole::Assistant => {
                let reply = final_reply_of(turn);
                if !reply.is_empty() {
                    return Some((index, reply));
                }
                if turn
                    .blocks
                    .iter()
                    .any(|b| matches!(b, ContentBlock::ToolUse { .. }))
                {
                    return None;
                }
            }
        }
    }
    None
}

/// 按字符切一页：`[offset, offset + max)`。返回这一页、总字数和下一页的起点
/// （读完了是 `None`）。
fn page_chars(text: &str, offset: usize, max: usize) -> (String, usize, Option<usize>) {
    let total = text.chars().count();
    let page: String = text.chars().skip(offset).take(max).collect();
    let end = offset.saturating_add(max);
    let next = (end < total).then_some(end);
    (page, total, next)
}

/// `get_session_info` 读某一轮：按 `read.offset`、`read.max_chars` 切一页。找不到
/// 那一轮时返回一句给模型看的说明（放进 `note`）。
fn turn_page(
    turns: &[MessageTurn],
    pick: TurnPick,
    read: &SessionReadOptions,
) -> Result<SessionTurnPage, String> {
    let total_turns = turns.len();
    let (index, body, last_reply) = match pick {
        TurnPick::LastReply => match last_reply_turn(turns) {
            Some((index, reply)) => (index, reply, true),
            None => {
                return Err(
                    "No final reply found: the session's last turn ended without \
                     text after its last tool call (or is still running). Read the recent \
                     messages, or pick a turn by `turn`."
                        .to_string(),
                )
            }
        },
        TurnPick::Index(n) => {
            let index = if n < 0 {
                usize::try_from(n.unsigned_abs())
                    .ok()
                    .and_then(|back| total_turns.checked_sub(back))
            } else {
                usize::try_from(n).ok().filter(|i| *i < total_turns)
            };
            let Some(index) = index else {
                return Err(format!(
                    "Turn {n} does not exist: the session has {total_turns} turns \
                     (0..{}; negative counts from the end, -1 is the last).",
                    total_turns.saturating_sub(1)
                ));
            };
            let body = turn_parts(&turns[index]).text.join("\n");
            (index, body, false)
        }
    };
    let turn = &turns[index];
    let parts = turn_parts(turn);
    let max = read
        .max_chars
        .unwrap_or(TURN_PAGE_MAX_CHARS)
        .clamp(1, TURN_PAGE_MAX_CHARS) as usize;
    let (text, total, next) = page_chars(&body, read.offset as usize, max);
    let (thinking, thinking_chars) = if read.include_thinking && !parts.thinking.is_empty() {
        let all = parts.thinking.join("\n");
        let (page, total, _) = page_chars(&all, 0, max);
        (Some(page), Some(total as u32))
    } else {
        (None, None)
    };
    Ok(SessionTurnPage {
        index: index as u32,
        role: role_str(&turn.role),
        last_reply,
        total_chars: total as u32,
        offset: read.offset,
        text,
        next_offset: next.map(|n| n as u32),
        tools: parts.tools,
        thinking,
        thinking_chars,
    })
}

/// Truncate to at most `cap` characters, appending an ellipsis marker when cut.
fn truncate_chars(s: &str, cap: usize) -> String {
    if s.chars().count() <= cap {
        return s.to_string();
    }
    let mut out: String = s.chars().take(cap).collect();
    out.push('…');
    out
}

// ===========================================================================
// Settings persistence — `session_info.enabled` (default ON). Mirrors
// `crate::commands::question`.
// ===========================================================================

pub const KEY_SESSION_INFO_ENABLED: &str = "session_info.enabled";

/// On by default (`enabled: true`). The `get_session_info` tool is read-only and
/// only fires when the user references a session, so — like `ask_user_question` —
/// it ships enabled; a user who never wants agents reading session data can turn
/// it off in settings.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SessionInfoSettings {
    pub enabled: bool,
}

impl Default for SessionInfoSettings {
    fn default() -> Self {
        Self { enabled: true }
    }
}

impl SessionInfoSettings {
    fn into_runtime_config(self) -> SessionInfoConfig {
        SessionInfoConfig {
            enabled: self.enabled,
        }
    }
}

/// Read the persisted key from `app_metadata`, falling back to the default
/// (enabled) for a missing or malformed value. Never errors hard.
pub async fn load_session_info_settings(conn: &DatabaseConnection) -> SessionInfoSettings {
    let mut settings = SessionInfoSettings::default();
    if let Ok(Some(raw)) = app_metadata_service::get_value(conn, KEY_SESSION_INFO_ENABLED).await {
        if let Ok(v) = raw.parse::<bool>() {
            settings.enabled = v;
        }
    }
    settings
}

/// Pull settings from the DB and push the resulting `SessionInfoConfig` onto the
/// shared runtime handle. Idempotent — safe on startup or after any save.
pub async fn apply_persisted_session_info_config(
    conn: &DatabaseConnection,
    config: &SessionInfoRuntimeConfig,
) {
    let settings = load_session_info_settings(conn).await;
    config.set(settings.into_runtime_config()).await;
}

/// Persist + apply + broadcast. Shared by the Tauri command and the HTTP handler
/// so the write + re-apply + notify chain lives in one place.
pub async fn set_session_info_settings_core(
    conn: &DatabaseConnection,
    config: &SessionInfoRuntimeConfig,
    emitter: &EventEmitter,
    desired: SessionInfoSettings,
) -> Result<SessionInfoSettings, AppCommandError> {
    app_metadata_service::upsert_value(
        conn,
        KEY_SESSION_INFO_ENABLED,
        &desired.enabled.to_string(),
    )
    .await
    .map_err(AppCommandError::from)?;
    config.set(desired.clone().into_runtime_config()).await;
    emit_event(emitter, SESSION_INFO_SETTINGS_CHANGED_EVENT, &desired);
    Ok(desired)
}

// -------- Tauri commands -----------------------------------------------------

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn get_session_info_settings(
    #[cfg(feature = "tauri-runtime")] db: tauri::State<'_, crate::db::AppDatabase>,
) -> Result<SessionInfoSettings, AppCommandError> {
    #[cfg(feature = "tauri-runtime")]
    {
        Ok(load_session_info_settings(&db.conn).await)
    }
    #[cfg(not(feature = "tauri-runtime"))]
    {
        Err(AppCommandError::configuration_invalid("tauri-only command"))
    }
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn set_session_info_settings(
    #[cfg(feature = "tauri-runtime")] app: tauri::AppHandle,
    #[cfg(feature = "tauri-runtime")] db: tauri::State<'_, crate::db::AppDatabase>,
    #[cfg(feature = "tauri-runtime")] config: tauri::State<'_, SessionInfoRuntimeConfig>,
    settings: SessionInfoSettings,
) -> Result<SessionInfoSettings, AppCommandError> {
    #[cfg(feature = "tauri-runtime")]
    {
        let emitter = EventEmitter::from_app(&app);
        set_session_info_settings_core(&db.conn, &config, &emitter, settings).await
    }
    #[cfg(not(feature = "tauri-runtime"))]
    {
        let _ = settings;
        Err(AppCommandError::configuration_invalid("tauri-only command"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use crate::models::message::ContentBlock;

    fn turn(role: TurnRole, blocks: Vec<ContentBlock>) -> MessageTurn {
        MessageTurn {
            id: "t".into(),
            role,
            blocks,
            timestamp: Utc::now(),
            usage: None,
            duration_ms: None,
            model: None,
            completed_at: None,
            agent_message_id: None,
        }
    }

    #[test]
    fn compact_turn_joins_text_and_collects_tools() {
        let item = compact_turn(
            &turn(
                TurnRole::Assistant,
                vec![
                    ContentBlock::Text {
                        text: "hello".into(),
                    },
                    ContentBlock::ToolUse {
                        tool_use_id: None,
                        tool_name: "Read".into(),
                        input_preview: None,
                        status: None,
                        meta: None,
                    },
                    ContentBlock::ToolUse {
                        tool_use_id: None,
                        tool_name: "Read".into(),
                        input_preview: None,
                        status: None,
                        meta: None,
                    },
                    ContentBlock::Thinking { text: "hmm".into() },
                ],
            ),
            3,
            false,
        );
        assert_eq!(item.role, "assistant");
        assert_eq!(item.index, 3);
        // 思考过程默认不算进正文、也不给。
        assert_eq!(item.text, "hello");
        assert_eq!(item.thinking, None);
        assert_eq!(item.chars, None);
        assert_eq!(item.tools, vec!["Read".to_string()]); // deduped
    }

    /// A failed turn reads as its system line, so an agent looking at the
    /// session sees that the turn failed, and why.
    #[test]
    fn compact_turn_keeps_a_failed_turn_s_account() {
        let item = compact_turn(
            &turn(
                TurnRole::System,
                vec![ContentBlock::TurnError {
                    message: "API Error: 503".into(),
                    kind: None,
                }],
            ),
            0,
            false,
        );
        assert_eq!(item.role, "system");
        assert_eq!(item.text, "API Error: 503");
    }

    #[test]
    fn compact_turns_keeps_most_recent_within_max() {
        let turns: Vec<MessageTurn> = (0..5)
            .map(|i| {
                turn(
                    TurnRole::User,
                    vec![ContentBlock::Text {
                        text: format!("msg{i}"),
                    }],
                )
            })
            .collect();
        let out = compact_turns(&turns, 2, false);
        assert_eq!(out.total, 5);
        assert_eq!(out.included, 2);
        assert!(out.truncated);
        // Chronological order preserved, newest two kept.
        assert_eq!(out.items[0].text, "msg3");
        assert_eq!(out.items[1].text, "msg4");
    }

    #[test]
    fn compact_turn_bounds_tool_names() {
        // A turn with thousands of distinct, long tool names must collapse to at
        // most MAX_TOOLS_PER_TURN names, each ≤ MAX_TOOL_NAME_CHARS.
        let blocks: Vec<ContentBlock> = (0..5000)
            .map(|i| ContentBlock::ToolUse {
                tool_use_id: None,
                tool_name: format!("{}_{i}", "x".repeat(500)),
                input_preview: None,
                status: None,
                meta: None,
            })
            .collect();
        let item = compact_turn(&turn(TurnRole::Assistant, blocks), 0, false);
        assert!(item.tools.len() <= MAX_TOOLS_PER_TURN);
        for name in &item.tools {
            assert!(name.chars().count() <= MAX_TOOL_NAME_CHARS + 1); // +1 for the ellipsis
        }
    }

    #[test]
    fn compact_turns_charges_tools_against_budget() {
        // Many turns, each carrying the max tool payload, must still be bounded:
        // the budget accounts for tool-name chars, so `included` stays small and
        // `truncated` is set rather than returning every turn.
        let one_turn = || {
            let blocks: Vec<ContentBlock> = (0..MAX_TOOLS_PER_TURN)
                .map(|i| ContentBlock::ToolUse {
                    tool_use_id: None,
                    tool_name: format!("{}_{i}", "t".repeat(MAX_TOOL_NAME_CHARS)),
                    input_preview: None,
                    status: None,
                    meta: None,
                })
                .collect();
            turn(TurnRole::Assistant, blocks)
        };
        let turns: Vec<MessageTurn> = (0..500).map(|_| one_turn()).collect();
        let out = compact_turns(&turns, 500, false);
        // Total payload chars (text + tools) stays within ~one turn of the budget.
        let total_chars: usize = out
            .items
            .iter()
            .map(|i| {
                i.text.chars().count()
                    + i.tools.iter().map(|t| t.chars().count()).sum::<usize>()
            })
            .sum();
        assert!(total_chars <= OVERALL_CHARS + PER_TURN_CHARS);
        assert!(out.truncated);
        assert!((out.included as usize) < out.total as usize);
    }

    #[test]
    fn compact_turns_not_truncated_when_all_fit() {
        let turns = vec![turn(
            TurnRole::User,
            vec![ContentBlock::Text {
                text: "only".into(),
            }],
        )];
        let out = compact_turns(&turns, 20, false);
        assert_eq!(out.total, 1);
        assert_eq!(out.included, 1);
        assert!(!out.truncated);
    }

    #[test]
    fn truncate_chars_marks_when_cut() {
        assert_eq!(truncate_chars("abc", 5), "abc");
        assert_eq!(truncate_chars("abcdef", 3), "abc…");
    }

    fn text(t: &str) -> ContentBlock {
        ContentBlock::Text { text: t.into() }
    }

    fn thinking(t: &str) -> ContentBlock {
        ContentBlock::Thinking { text: t.into() }
    }

    fn tool(name: &str) -> ContentBlock {
        ContentBlock::ToolUse {
            tool_use_id: None,
            tool_name: name.into(),
            input_preview: None,
            status: None,
            meta: None,
        }
    }

    fn read(turn: TurnPick, offset: u32, max_chars: Option<u32>) -> SessionReadOptions {
        SessionReadOptions {
            turn: Some(turn),
            offset,
            max_chars,
            include_thinking: false,
        }
    }

    /// 思考过程很长时不再挤掉正文：正文照样有 1500 字的额度；`include_thinking`
    /// 时思考过程放在单独的字段里，另截。
    #[test]
    fn compact_turn_keeps_thinking_out_of_the_text_budget() {
        let t = turn(
            TurnRole::Assistant,
            vec![thinking(&"想".repeat(5_000)), text(&"答".repeat(1_000))],
        );
        let item = compact_turn(&t, 0, false);
        assert_eq!(item.text, "答".repeat(1_000));
        assert_eq!(item.thinking, None);

        let item = compact_turn(&t, 0, true);
        assert_eq!(item.text, "答".repeat(1_000));
        let th = item.thinking.unwrap();
        assert_eq!(th.chars().count(), PER_TURN_CHARS + 1); // 加省略号
        assert!(th.starts_with('想'));
    }

    /// 正文被截时写明总字数和序号，模型知道可以用 `turn` 读全文。
    #[test]
    fn compact_turn_reports_total_chars_when_cut() {
        let t = turn(TurnRole::Assistant, vec![text(&"长".repeat(4_000))]);
        let item = compact_turn(&t, 9, false);
        assert_eq!(item.index, 9);
        assert_eq!(item.chars, Some(4_000));
        assert_eq!(item.text.chars().count(), PER_TURN_CHARS + 1);
    }

    /// 默认读法（不传新参数）的列表：思考过程不在序列化结果里，没截的轮也没有
    /// `chars`，其余字段和以前一样。
    #[test]
    fn default_listing_serializes_without_new_optional_fields() {
        let turns = vec![turn(
            TurnRole::Assistant,
            vec![thinking("hmm"), text("ok"), tool("Read")],
        )];
        let v = serde_json::to_value(compact_turns(&turns, 20, false)).unwrap();
        let item = &v["items"][0];
        assert_eq!(item["text"], "ok");
        assert_eq!(item["index"], 0);
        assert_eq!(item["tools"][0], "Read");
        assert!(item.get("thinking").is_none(), "{v}");
        assert!(item.get("chars").is_none(), "{v}");
    }

    /// 按字符分页：多字节的中文按字符切，不按字节；下一页的起点接得上，最后一页
    /// `next_offset` 是 None；起点正好在末尾或超过末尾时是空页。
    #[test]
    fn turn_page_pages_by_chars_with_next_offset() {
        let body = format!("{}{}", "甲".repeat(2_000), "乙".repeat(1_500));
        let turns = vec![
            turn(TurnRole::User, vec![text("问")]),
            turn(TurnRole::Assistant, vec![text(&body)]),
        ];
        let p1 = turn_page(
            &turns,
            TurnPick::Index(1),
            &read(TurnPick::Index(1), 0, Some(2_000)),
        )
        .unwrap();
        assert_eq!(p1.index, 1);
        assert_eq!(p1.total_chars, 3_500);
        assert_eq!(p1.text, "甲".repeat(2_000));
        assert_eq!(p1.next_offset, Some(2_000));

        let p2 = turn_page(
            &turns,
            TurnPick::Index(-1),
            &read(TurnPick::Index(-1), 2_000, Some(2_000)),
        )
        .unwrap();
        assert_eq!(p2.index, 1);
        assert_eq!(p2.offset, 2_000);
        assert_eq!(p2.text, "乙".repeat(1_500));
        assert_eq!(p2.next_offset, None);

        // 正好读到末尾：没有下一页。
        let exact = turn_page(
            &turns,
            TurnPick::Index(1),
            &read(TurnPick::Index(1), 1_500, Some(2_000)),
        )
        .unwrap();
        assert_eq!(exact.text.chars().count(), 2_000);
        assert_eq!(exact.next_offset, None);

        // 起点在末尾 / 超过末尾：空页，读完了。
        for offset in [3_500, 9_999] {
            let p = turn_page(
                &turns,
                TurnPick::Index(1),
                &read(TurnPick::Index(1), offset, None),
            )
            .unwrap();
            assert_eq!(p.text, "");
            assert_eq!(p.next_offset, None);
            assert_eq!(p.total_chars, 3_500);
        }

        // 不给 max_chars 时一页 20000 字；超过上限按上限算。
        let long = vec![turn(TurnRole::Assistant, vec![text(&"字".repeat(50_000))])];
        let p = turn_page(
            &long,
            TurnPick::Index(0),
            &read(TurnPick::Index(0), 0, None),
        )
        .unwrap();
        assert_eq!(p.text.chars().count(), TURN_PAGE_MAX_CHARS as usize);
        assert_eq!(p.next_offset, Some(TURN_PAGE_MAX_CHARS));
        let p = turn_page(
            &long,
            TurnPick::Index(0),
            &read(TurnPick::Index(0), 0, Some(999_999)),
        )
        .unwrap();
        assert_eq!(p.text.chars().count(), TURN_PAGE_MAX_CHARS as usize);
        // 页面序列化时读完了也带 `next_offset: null`。
        let v = serde_json::to_value(&p2).unwrap();
        assert!(
            v["next_offset"].is_null() && v.get("next_offset").is_some(),
            "{v}"
        );
    }

    /// 没有这一轮：说明里写清有几轮、负数怎么数。
    #[test]
    fn turn_page_out_of_range_explains() {
        let turns = vec![turn(TurnRole::User, vec![text("问")])];
        for n in [1, -2] {
            let err = turn_page(
                &turns,
                TurnPick::Index(n),
                &read(TurnPick::Index(n), 0, None),
            )
            .unwrap_err();
            assert!(err.contains("has 1 turns"), "{err}");
        }
    }

    /// 读某一轮时思考过程默认不给、不算进正文的字数；`include_thinking` 时放进
    /// 单独的字段。
    #[test]
    fn turn_page_thinking_only_when_asked() {
        let turns = vec![turn(
            TurnRole::Assistant,
            vec![
                thinking("先想一想"),
                text("结论"),
                tool("Bash"),
                text("收尾"),
            ],
        )];
        let mut opts = read(TurnPick::Index(0), 0, None);
        let p = turn_page(&turns, TurnPick::Index(0), &opts).unwrap();
        assert_eq!(p.text, "结论\n收尾");
        assert_eq!(p.total_chars, 5);
        assert_eq!(p.thinking, None);
        assert_eq!(p.tools, vec!["Bash".to_string()]);
        opts.include_thinking = true;
        let p = turn_page(&turns, TurnPick::Index(0), &opts).unwrap();
        assert_eq!(p.total_chars, 5);
        assert_eq!(p.thinking.as_deref(), Some("先想一想"));
        assert_eq!(p.thinking_chars, Some(4));
    }

    /// `last_reply`：最后一个 assistant 轮里最后一次工具调用之后的正文（和巡检的
    /// last_reply 同一段），跳过后面的系统轮；offset 2000 接着巡检摘的往下读。
    #[test]
    fn turn_page_last_reply_matches_the_watch_excerpt() {
        let reply = format!("{}{}", "前".repeat(2_000), "后".repeat(300));
        let turns = vec![
            turn(TurnRole::User, vec![text("去做")]),
            turn(
                TurnRole::Assistant,
                vec![text("我先看看"), tool("Read"), thinking("想好了")],
            ),
            turn(
                TurnRole::Assistant,
                vec![thinking("写总结"), text("\n\n"), text(&reply[..])],
            ),
            turn(
                TurnRole::System,
                vec![ContentBlock::TurnError {
                    message: "context compacted".into(),
                    kind: None,
                }],
            ),
        ];
        let opts = read(TurnPick::LastReply, 2_000, None);
        let p = turn_page(&turns, TurnPick::LastReply, &opts).unwrap();
        assert!(p.last_reply);
        assert_eq!(p.index, 2);
        assert_eq!(p.total_chars, 2_300);
        assert_eq!(p.text, "后".repeat(300));
        assert_eq!(p.next_offset, None);

        // 一轮里最后一次工具调用之后的才算。
        let one = vec![turn(
            TurnRole::Assistant,
            vec![text("中间的话"), tool("Bash"), text("最后的话")],
        )];
        let p = turn_page(
            &one,
            TurnPick::LastReply,
            &read(TurnPick::LastReply, 0, None),
        )
        .unwrap();
        assert_eq!(p.text, "最后的话");

        // 最后是用户新发的一轮、或以工具调用收尾：没有最后回复。
        let pending = vec![
            turn(TurnRole::Assistant, vec![text("旧的回复")]),
            turn(TurnRole::User, vec![text("新问题")]),
        ];
        assert!(turn_page(
            &pending,
            TurnPick::LastReply,
            &read(TurnPick::LastReply, 0, None)
        )
        .is_err());
        let mid = vec![turn(TurnRole::Assistant, vec![text("看看"), tool("Bash")])];
        assert!(turn_page(
            &mid,
            TurnPick::LastReply,
            &read(TurnPick::LastReply, 0, None)
        )
        .is_err());
    }

    #[test]
    fn agent_type_str_is_snake_case() {
        assert_eq!(agent_type_str(AgentType::ClaudeCode), "claude_code");
        assert_eq!(agent_type_str(AgentType::OpenClaw), "open_claw");
    }

    #[tokio::test]
    async fn bounded_parse_returns_value_within_timeout() {
        let sem = Arc::new(tokio::sync::Semaphore::new(1));
        let out = bounded_parse(sem.clone(), Duration::from_secs(5), async { 7 }).await;
        assert!(matches!(out, ParseSlot::Ready(7)));
        // The permit is released once the work completes.
        assert_eq!(sem.available_permits(), 1);
    }

    #[tokio::test]
    async fn bounded_parse_reports_busy_when_no_slot_free() {
        // A semaphore with zero permits → no slot → Busy, work never starts.
        let sem = Arc::new(tokio::sync::Semaphore::new(0));
        let out: ParseSlot<i32> =
            bounded_parse(sem, Duration::from_secs(5), async { 1 }).await;
        assert!(matches!(out, ParseSlot::Busy));
    }

    /// Regression for the review finding: a timed-out parse must keep occupying its
    /// slot until the underlying (uncancelable) work actually finishes — NOT be
    /// released the moment the caller gives up waiting.
    #[tokio::test]
    async fn bounded_parse_holds_permit_past_caller_timeout() {
        let sem = Arc::new(tokio::sync::Semaphore::new(1));
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        // A "parse" that blocks until we signal it, modeling a slow spawn_blocking.
        let parse = async move {
            let _ = release_rx.await;
            99
        };
        // Caller waits only briefly while the work is still blocked → TimedOut.
        let out = bounded_parse(sem.clone(), Duration::from_millis(50), parse).await;
        assert!(matches!(out, ParseSlot::TimedOut));
        // The permit is STILL held by the detached worker (work hasn't finished).
        assert_eq!(sem.available_permits(), 0);
        assert!(sem.try_acquire().is_err());

        // Now let the work complete; the worker drops the permit.
        release_tx.send(()).unwrap();
        // Await the permit returning (generous bound; no fixed sleep) to prove it
        // is released only after the underlying work finishes.
        let _permit = tokio::time::timeout(Duration::from_secs(2), sem.acquire())
            .await
            .expect("permit must be released once the parse completes")
            .unwrap();
    }

    #[tokio::test]
    async fn settings_default_on_and_round_trip() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        assert!(load_session_info_settings(&db.conn).await.enabled);

        let config = SessionInfoRuntimeConfig::new();
        set_session_info_settings_core(
            &db.conn,
            &config,
            &EventEmitter::Noop,
            SessionInfoSettings { enabled: false },
        )
        .await
        .unwrap();
        assert!(!load_session_info_settings(&db.conn).await.enabled);
        assert!(!config.is_enabled().await);
    }

    // -- list_sessions ------------------------------------------------------

    use crate::acp::awaiting::{AwaitingReason, ConversationAwaiting};
    use crate::acp::session_info::LiveStateKind;
    use crate::db::entities::conversation::{self as conv_entity, ConversationKind};
    use crate::db::entities::folder::{self as folder_entity, FolderKind};
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use sea_orm::{ActiveModelTrait, EntityTrait, IntoActiveModel, Set};

    /// 测试里给定的实时状态。
    struct FixedLive(LiveSnapshot);

    #[async_trait]
    impl LiveSessionSource for FixedLive {
        async fn snapshot(&self) -> LiveSnapshot {
            self.0.clone()
        }
    }

    fn lookup(db: &AppDatabase) -> DbSessionInfoLookup {
        DbSessionInfoLookup::new(Arc::new(AppDatabase {
            conn: db.conn.clone(),
        }))
    }

    fn lookup_with(db: &AppDatabase, live: LiveSnapshot) -> DbSessionInfoLookup {
        lookup(db).with_live(Arc::new(FixedLive(live)))
    }

    /// 新建一个文件夹；`parent` 有值时是那个根项目的工作树。
    async fn folder(
        db: &AppDatabase,
        path: &str,
        alias: Option<&str>,
        parent: Option<i32>,
        kind: FolderKind,
    ) -> i32 {
        let id = seed_folder(db, path).await;
        let row = folder_entity::Entity::find_by_id(id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        let mut am = row.into_active_model();
        am.alias = Set(alias.map(String::from));
        am.parent_id = Set(parent);
        am.kind = Set(kind);
        am.update(&db.conn).await.unwrap();
        id
    }

    /// 新建一个会话，`minutes_ago` 分钟前更新过。
    async fn conv(
        db: &AppDatabase,
        folder_id: i32,
        title: &str,
        kind: ConversationKind,
        parent: Option<i32>,
        minutes_ago: i64,
    ) -> i32 {
        let id = seed_conversation(db, folder_id, AgentType::ClaudeCode).await;
        let row = conv_entity::Entity::find_by_id(id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        let mut am = row.into_active_model();
        am.title = Set(Some(title.to_string()));
        am.kind = Set(kind);
        am.parent_id = Set(parent);
        am.updated_at = Set(Utc::now() - chrono::Duration::minutes(minutes_ago));
        am.update(&db.conn).await.unwrap();
        id
    }

    async fn soft_delete(db: &AppDatabase, id: i32) {
        let row = conv_entity::Entity::find_by_id(id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        let mut am = row.into_active_model();
        am.deleted_at = Set(Some(Utc::now()));
        am.update(&db.conn).await.unwrap();
    }

    fn ids(list: &SessionList) -> Vec<i32> {
        list.sessions.iter().map(|s| s.session_id).collect()
    }

    fn item(list: &SessionList, id: i32) -> &SessionListItem {
        list.sessions
            .iter()
            .find(|s| s.session_id == id)
            .unwrap_or_else(|| panic!("session {id} missing from {:?}", ids(list)))
    }

    fn q() -> ListSessionsQuery {
        ListSessionsQuery::default()
    }

    /// 完成标准 1：只列 regular 和 chat、没删除的，按 updated_at 从新到旧；
    /// 委托出去的子会话和 loop 不列。
    #[tokio::test]
    async fn list_sessions_default_lists_regular_and_chat_newest_first() {
        let db = fresh_in_memory_db().await;
        let work = folder(&db, "/tmp/ls-a/work", None, None, FolderKind::Regular).await;
        let scratch = folder(&db, "/tmp/ls-a/chat-1", None, None, FolderKind::Chat).await;
        let old = conv(&db, work, "old", ConversationKind::Regular, None, 30).await;
        let chat = conv(&db, scratch, "chat", ConversationKind::Chat, None, 1).await;
        let mid = conv(&db, work, "mid", ConversationKind::Regular, None, 10).await;
        conv(&db, work, "child", ConversationKind::Delegate, Some(mid), 0).await;
        conv(&db, work, "loop", ConversationKind::Loop, None, 0).await;
        let gone = conv(&db, work, "gone", ConversationKind::Regular, None, 0).await;
        soft_delete(&db, gone).await;

        let list = lookup(&db).list_sessions(q(), None).await;
        assert_eq!(ids(&list), vec![chat, mid, old]);
        assert!(!list.partial);
        assert!(list.note.is_none());
    }

    /// 完成标准 1、5：不给 limit 最多 30 条，给了按它，超过 100 按 100。
    #[tokio::test]
    async fn list_sessions_limit_defaults_to_30_and_caps_at_100() {
        let db = fresh_in_memory_db().await;
        let work = folder(&db, "/tmp/ls-b/work", None, None, FolderKind::Regular).await;
        for i in 0..105 {
            conv(
                &db,
                work,
                &format!("s{i}"),
                ConversationKind::Regular,
                None,
                i,
            )
            .await;
        }
        let l = lookup(&db);
        assert_eq!(l.list_sessions(q(), None).await.sessions.len(), 30);
        let five = ListSessionsQuery {
            limit: Some(5),
            ..q()
        };
        assert_eq!(l.list_sessions(five, None).await.sessions.len(), 5);
        let many = ListSessionsQuery {
            limit: Some(500),
            ..q()
        };
        assert_eq!(l.list_sessions(many, None).await.sessions.len(), 100);
    }

    /// 完成标准 2：字段齐全，`is_self` 只出现在调用者那一行；标题超过 120 字截断。
    #[tokio::test]
    async fn list_sessions_items_carry_every_field_and_is_self_only_on_caller() {
        let db = fresh_in_memory_db().await;
        let work = folder(
            &db,
            "/tmp/ls-c/work",
            Some("Team"),
            None,
            FolderKind::Regular,
        )
        .await;
        let me = conv(&db, work, "me", ConversationKind::Regular, None, 1).await;
        let long_title = "长".repeat(200);
        let other = conv(&db, work, &long_title, ConversationKind::Regular, None, 2).await;

        let list = lookup(&db).list_sessions(q(), Some(me)).await;
        assert_eq!(ids(&list), vec![me, other]);
        let v = serde_json::to_value(&list).unwrap();
        for row in v["sessions"].as_array().unwrap() {
            for key in [
                "session_id",
                "title",
                "agent_type",
                "model",
                "status",
                "turn_state",
                "git_branch",
                "created_at",
                "updated_at",
                "pinned",
                "link",
                "project",
                "live",
            ] {
                assert!(row.get(key).is_some(), "missing {key} in {row}");
            }
        }
        let rows = v["sessions"].as_array().unwrap();
        assert_eq!(rows[0]["is_self"], true);
        assert!(rows[1].get("is_self").is_none());
        assert_eq!(rows[0]["link"], format!("codeg://session/{me}"));
        assert_eq!(rows[0]["agent_type"], "claude_code");
        assert_eq!(rows[0]["pinned"], false);
        assert_eq!(rows[0]["project"]["folder_id"], work);
        assert_eq!(rows[0]["project"]["name"], "work");
        assert_eq!(rows[0]["project"]["alias"], "Team");
        assert_eq!(rows[0]["project"]["path"], "/tmp/ls-c/work");
        assert!(rows[0]["project"].get("root").is_none());
        let title = item(&list, other).title.clone().unwrap();
        assert_eq!(title.chars().count(), LIST_TITLE_MAX_CHARS_FOR_TEST + 1);
        assert!(title.ends_with('…'));
    }

    const LIST_TITLE_MAX_CHARS_FOR_TEST: usize = crate::acp::session_info::LIST_TITLE_MAX_CHARS;

    /// 完成标准 3：四种状态各一条；在跑又在等权限的是 awaiting_user；子会话在等时
    /// 父会话和列表行一样带 `via_child: true`。
    #[tokio::test]
    async fn list_sessions_live_state_follows_the_snapshot() {
        let db = fresh_in_memory_db().await;
        let work = folder(&db, "/tmp/ls-d/work", None, None, FolderKind::Regular).await;
        let both = conv(&db, work, "both", ConversationKind::Regular, None, 1).await;
        let running = conv(&db, work, "running", ConversationKind::Regular, None, 2).await;
        let background = conv(&db, work, "background", ConversationKind::Regular, None, 3).await;
        let idle = conv(&db, work, "idle", ConversationKind::Regular, None, 4).await;
        let parent = conv(&db, work, "parent", ConversationKind::Regular, None, 5).await;
        let child = conv(
            &db,
            work,
            "child",
            ConversationKind::Delegate,
            Some(parent),
            0,
        )
        .await;

        let since: chrono::DateTime<Utc> = "2026-11-29T08:00:00Z".parse().unwrap();
        let mut live = LiveSnapshot::default();
        live.awaiting.insert(
            both,
            ConversationAwaiting {
                reason: AwaitingReason::Permission,
                since,
                via_child: false,
            },
        );
        live.awaiting.insert(
            child,
            ConversationAwaiting {
                reason: AwaitingReason::Question,
                since,
                via_child: false,
            },
        );
        live.running.extend([both, running]);
        live.background.extend([background, running]);

        let list = lookup_with(&db, live).list_sessions(q(), None).await;
        let both_live = &item(&list, both).live;
        assert_eq!(both_live.state, LiveStateKind::AwaitingUser);
        assert_eq!(both_live.reason, Some(AwaitingReason::Permission));
        assert_eq!(both_live.since, Some(since));
        assert_eq!(both_live.via_child, Some(false));
        assert_eq!(item(&list, running).live.state, LiveStateKind::Running);
        assert_eq!(
            item(&list, background).live.state,
            LiveStateKind::Background
        );
        assert_eq!(item(&list, idle).live.state, LiveStateKind::Idle);
        let parent_live = &item(&list, parent).live;
        assert_eq!(parent_live.state, LiveStateKind::AwaitingUser);
        assert_eq!(parent_live.reason, Some(AwaitingReason::Question));
        assert_eq!(parent_live.via_child, Some(true));
    }

    /// 完成标准 4：工作树里的会话带 `root`；聊天会话的 project 不带 path。
    #[tokio::test]
    async fn list_sessions_worktree_sessions_point_at_their_root() {
        let db = fresh_in_memory_db().await;
        let root = folder(&db, "/tmp/ls-e/app", Some("App"), None, FolderKind::Regular).await;
        let tree = folder(
            &db,
            "/tmp/ls-e/app-wt",
            None,
            Some(root),
            FolderKind::Regular,
        )
        .await;
        let scratch = folder(&db, "/tmp/ls-e/chat-9", None, None, FolderKind::Chat).await;
        let in_root = conv(&db, root, "root", ConversationKind::Regular, None, 1).await;
        let in_tree = conv(&db, tree, "tree", ConversationKind::Regular, None, 2).await;
        let chat = conv(&db, scratch, "chat", ConversationKind::Chat, None, 3).await;

        let list = lookup(&db).list_sessions(q(), None).await;
        assert!(item(&list, in_root).project.root.is_none());
        let p = &item(&list, in_tree).project;
        assert_eq!(p.folder_id, tree);
        assert_eq!(p.path.as_deref(), Some("/tmp/ls-e/app-wt"));
        let r = p.root.as_ref().expect("worktree session carries root");
        assert_eq!(r.folder_id, root);
        assert_eq!(r.name, "app");
        assert_eq!(r.alias.as_deref(), Some("App"));
        assert_eq!(r.path, "/tmp/ls-e/app");
        let c = &item(&list, chat).project;
        assert_eq!(c.folder_id, scratch);
        assert_eq!(c.name, "chat-9");
        assert!(c.path.is_none() && c.alias.is_none() && c.root.is_none());
    }

    /// 完成标准 5 `project`：name / alias 不分大小写整词相等或 path 完全相等；根项目
    /// 带上它的工作树；没命中返回空和 note。
    #[tokio::test]
    async fn list_sessions_project_filter_matches_whole_names_and_takes_worktrees() {
        let db = fresh_in_memory_db().await;
        let root = folder(
            &db,
            "/tmp/ls-f/work",
            Some("Team"),
            None,
            FolderKind::Regular,
        )
        .await;
        let tree = folder(
            &db,
            "/tmp/ls-f/work-fix",
            None,
            Some(root),
            FolderKind::Regular,
        )
        .await;
        let other = folder(&db, "/tmp/ls-f/other", None, None, FolderKind::Regular).await;
        let a = conv(&db, root, "a", ConversationKind::Regular, None, 1).await;
        let b = conv(&db, tree, "b", ConversationKind::Regular, None, 2).await;
        conv(&db, other, "c", ConversationKind::Regular, None, 3).await;
        let l = lookup(&db);
        let by = |p: &str| ListSessionsQuery {
            project: Some(p.to_string()),
            ..q()
        };

        for name in ["work", "WORK", "team", "/tmp/ls-f/work"] {
            assert_eq!(
                ids(&l.list_sessions(by(name), None).await),
                vec![a, b],
                "{name}"
            );
        }
        // 工作树自己被点名时只要它自己的会话。
        assert_eq!(ids(&l.list_sessions(by("work-fix"), None).await), vec![b]);
        // 不做模糊匹配。
        for miss in ["wor", "/tmp/ls-f/WORK", "nope"] {
            let list = l.list_sessions(by(miss), None).await;
            assert!(list.sessions.is_empty(), "{miss}");
            let note = list.note.expect("no-match note");
            // 完成标准 5：没命中时提示先调 list_projects 看有哪些项目。
            assert!(note.contains("list_projects"), "{note}");
        }
    }

    /// 完成标准 5 `state`：只返回 live.state 等于它的。
    #[tokio::test]
    async fn list_sessions_state_filter() {
        let db = fresh_in_memory_db().await;
        let work = folder(&db, "/tmp/ls-g/work", None, None, FolderKind::Regular).await;
        let run = conv(&db, work, "run", ConversationKind::Regular, None, 1).await;
        let rest = conv(&db, work, "rest", ConversationKind::Regular, None, 2).await;
        let mut live = LiveSnapshot::default();
        live.running.insert(run);
        let l = lookup_with(&db, live);
        let by = |st| ListSessionsQuery {
            state: Some(st),
            ..q()
        };
        assert_eq!(
            ids(&l.list_sessions(by(LiveStateKind::Running), None).await),
            vec![run]
        );
        assert_eq!(
            ids(&l.list_sessions(by(LiveStateKind::Idle), None).await),
            vec![rest]
        );
        assert!(l
            .list_sessions(by(LiveStateKind::AwaitingUser), None)
            .await
            .sessions
            .is_empty());
    }

    /// 完成标准 5 `updated_within_days`。
    #[tokio::test]
    async fn list_sessions_updated_within_days_filter() {
        let db = fresh_in_memory_db().await;
        let work = folder(&db, "/tmp/ls-h/work", None, None, FolderKind::Regular).await;
        let fresh = conv(&db, work, "fresh", ConversationKind::Regular, None, 60 * 24).await;
        conv(
            &db,
            work,
            "stale",
            ConversationKind::Regular,
            None,
            60 * 24 * 10,
        )
        .await;
        let list = lookup(&db)
            .list_sessions(
                ListSessionsQuery {
                    updated_within_days: Some(3),
                    ..q()
                },
                None,
            )
            .await;
        assert_eq!(ids(&list), vec![fresh]);
    }

    /// 写一段 Claude 会话记录，并把 Claude 的配置目录指到 `config_dir`。
    async fn claude_session(
        db: &AppDatabase,
        config_dir: &std::path::Path,
        conversation_id: i32,
        session_id: &str,
        cwd: &str,
        prompt: &str,
        reply: &str,
    ) {
        let dir = config_dir.join("projects").join("-ls-search");
        std::fs::create_dir_all(&dir).unwrap();
        let lines = [
            serde_json::json!({
                "type": "user",
                "timestamp": "2026-11-29T01:00:00.000Z",
                "uuid": "u0",
                "cwd": cwd,
                "message": {"role": "user", "content": [{"type": "text", "text": prompt}]},
            })
            .to_string(),
            serde_json::json!({
                "type": "assistant",
                "timestamp": "2026-11-29T01:00:05.000Z",
                "uuid": "a0",
                "parentUuid": "u0",
                "message": {
                    "id": "msg_0",
                    "role": "assistant",
                    "model": "claude-test",
                    "content": [{"type": "text", "text": reply}],
                },
            })
            .to_string(),
        ];
        std::fs::write(dir.join(format!("{session_id}.jsonl")), lines.join("\n")).unwrap();
        use crate::db::service::agent_setting_service;
        agent_setting_service::ensure_defaults(
            &db.conn,
            &[agent_setting_service::AgentDefaultInput {
                agent_type: AgentType::ClaudeCode,
                registry_id: AgentType::ClaudeCode.to_string(),
                default_sort_order: 0,
            }],
        )
        .await
        .unwrap();
        agent_setting_service::update(
            &db.conn,
            AgentType::ClaudeCode,
            agent_setting_service::AgentSettingsUpdate {
                enabled: true,
                env_json: Some(serde_json::json!({ "CLAUDE_CONFIG_DIR": config_dir }).to_string()),
                model_provider_id: None,
            },
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, conversation_id, session_id, &[])
            .await
            .unwrap();
    }

    /// 完成标准 5 `query`：命中标题带 `match: title`，命中正文带 `match: message`
    /// 和片段；没命中的不列。
    #[tokio::test]
    async fn list_sessions_query_matches_titles_and_messages() {
        let db = fresh_in_memory_db().await;
        let config_dir = tempfile::tempdir().unwrap();
        let work = folder(&db, "/tmp/ls-i/work", None, None, FolderKind::Regular).await;
        let by_title = conv(
            &db,
            work,
            "Kiwi rollout",
            ConversationKind::Regular,
            None,
            1,
        )
        .await;
        let by_body = conv(&db, work, "untitled", ConversationKind::Regular, None, 2).await;
        conv(&db, work, "unrelated", ConversationKind::Regular, None, 3).await;
        claude_session(
            &db,
            config_dir.path(),
            by_body,
            "5d1d2e4f-5a6b-4c7d-8e9f-0a1b2c3d4e11",
            "/tmp/ls-i/work",
            "how is the kiwi import going?",
            "The kiwi import is done.",
        )
        .await;

        let list = lookup(&db)
            .list_sessions(
                ListSessionsQuery {
                    query: Some("kiwi".into()),
                    ..q()
                },
                None,
            )
            .await;
        // 绑定会话记录时 updated_at 会变，这里只看命中了哪些。
        let mut found = ids(&list);
        found.sort_unstable();
        assert_eq!(found, vec![by_title, by_body]);
        assert_eq!(item(&list, by_title).match_kind.as_deref(), Some("title"));
        let body = item(&list, by_body);
        assert_eq!(body.match_kind.as_deref(), Some("message"));
        assert!(
            body.snippet.as_deref().unwrap().contains("kiwi"),
            "{:?}",
            body.snippet
        );
        assert!(!list.partial);
    }

    /// 完成标准 5 `query`：搜索因为数量预算提前停了时顶层带 `partial: true`。
    #[tokio::test]
    async fn list_sessions_query_reports_partial_when_the_search_budget_stops_it() {
        let db = fresh_in_memory_db().await;
        let work = folder(&db, "/tmp/ls-j/work", None, None, FolderKind::Regular).await;
        // 现有搜索最多读 200 个会话的记录：多一个就读不完。
        for i in 0..201 {
            let id = conv(
                &db,
                work,
                &format!("s{i}"),
                ConversationKind::Regular,
                None,
                i,
            )
            .await;
            conversation_service::bind_external_id(
                &db.conn,
                id,
                &format!("00000000-0000-4000-8000-{i:012}"),
                &[],
            )
            .await
            .unwrap();
        }
        let list = lookup(&db)
            .list_sessions(
                ListSessionsQuery {
                    query: Some("s7".into()),
                    ..q()
                },
                None,
            )
            .await;
        assert!(list.partial);
        assert!(list
            .sessions
            .iter()
            .any(|s| s.match_kind.as_deref() == Some("title")));
    }

    /// 完成标准 5：几个参数同时给时取交集。
    #[tokio::test]
    async fn list_sessions_combined_filters_intersect() {
        let db = fresh_in_memory_db().await;
        let work = folder(&db, "/tmp/ls-k/work", None, None, FolderKind::Regular).await;
        let other = folder(&db, "/tmp/ls-k/other", None, None, FolderKind::Regular).await;
        let hit = conv(&db, work, "deploy fix", ConversationKind::Regular, None, 1).await;
        let idle = conv(
            &db,
            work,
            "deploy notes",
            ConversationKind::Regular,
            None,
            2,
        )
        .await;
        let old = conv(
            &db,
            work,
            "deploy old",
            ConversationKind::Regular,
            None,
            60 * 24 * 20,
        )
        .await;
        let elsewhere = conv(
            &db,
            other,
            "deploy there",
            ConversationKind::Regular,
            None,
            3,
        )
        .await;
        conv(&db, work, "unrelated", ConversationKind::Regular, None, 4).await;
        let mut live = LiveSnapshot::default();
        live.running.extend([hit, old, elsewhere]);
        let _ = idle;
        let list = lookup_with(&db, live)
            .list_sessions(
                ListSessionsQuery {
                    project: Some("work".into()),
                    state: Some(LiveStateKind::Running),
                    query: Some("deploy".into()),
                    updated_within_days: Some(7),
                    limit: Some(10),
                },
                None,
            )
            .await;
        assert_eq!(ids(&list), vec![hit]);
    }

    // -- list_projects ------------------------------------------------------

    async fn updated_at(db: &AppDatabase, id: i32) -> chrono::DateTime<Utc> {
        conv_entity::Entity::find_by_id(id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap()
            .updated_at
    }

    /// 完成标准 6：只列没删除的 regular 根文件夹；工作树挂在根项目下面；会话数和
    /// 在跑、等你回答两个计数都把工作树里的会话算进根项目；按最近活动从新到旧，
    /// 没有会话的排最后。
    #[tokio::test]
    async fn list_projects_counts_worktree_sessions_into_the_root() {
        let db = fresh_in_memory_db().await;
        let app = folder(&db, "/tmp/lp-a/app", Some("App"), None, FolderKind::Regular).await;
        let tree = folder(
            &db,
            "/tmp/lp-a/app-wt",
            None,
            Some(app),
            FolderKind::Regular,
        )
        .await;
        let other = folder(&db, "/tmp/lp-a/other", None, None, FolderKind::Regular).await;
        let empty = folder(&db, "/tmp/lp-a/empty", None, None, FolderKind::Regular).await;
        let scratch = folder(&db, "/tmp/lp-a/chat-1", None, None, FolderKind::Chat).await;

        // app：根里两条（一条在跑，一条在跑又在等权限），工作树里一条（子会话在等）。
        let run = conv(&db, app, "run", ConversationKind::Regular, None, 5).await;
        let both = conv(&db, app, "both", ConversationKind::Regular, None, 6).await;
        let in_tree = conv(&db, tree, "tree", ConversationKind::Regular, None, 2).await;
        // 子会话和 loop 不算；删掉的会话不算。
        let child = conv(
            &db,
            tree,
            "child",
            ConversationKind::Delegate,
            Some(in_tree),
            0,
        )
        .await;
        conv(&db, app, "loop", ConversationKind::Loop, None, 0).await;
        let gone = conv(&db, app, "gone", ConversationKind::Regular, None, 0).await;
        soft_delete(&db, gone).await;
        // other：一条闲着的，比 app 的都旧。
        let idle = conv(&db, other, "idle", ConversationKind::Regular, None, 30).await;
        // 聊天会话不属于任何项目。
        conv(&db, scratch, "chat", ConversationKind::Chat, None, 0).await;

        let since: chrono::DateTime<Utc> = "2026-11-29T08:00:00Z".parse().unwrap();
        let mut live = LiveSnapshot::default();
        live.running.extend([run, both]);
        live.awaiting.insert(
            both,
            ConversationAwaiting {
                reason: AwaitingReason::Permission,
                since,
                via_child: false,
            },
        );
        live.awaiting.insert(
            child,
            ConversationAwaiting {
                reason: AwaitingReason::Question,
                since,
                via_child: false,
            },
        );
        live.background.insert(idle);

        let list = lookup_with(&db, live).list_projects().await;
        let order: Vec<i32> = list.projects.iter().map(|p| p.folder_id).collect();
        assert_eq!(order, vec![app, other, empty]);
        assert!(list.note.is_none());

        let a = &list.projects[0];
        assert_eq!(a.name, "app");
        assert_eq!(a.alias.as_deref(), Some("App"));
        assert_eq!(a.path, "/tmp/lp-a/app");
        assert_eq!(a.worktrees.len(), 1);
        assert_eq!(a.worktrees[0].folder_id, tree);
        assert_eq!(a.worktrees[0].name, "app-wt");
        assert_eq!(a.worktrees[0].path, "/tmp/lp-a/app-wt");
        assert_eq!(a.session_count, 3);
        // 在跑又在等权限的那条算等你回答，不算在跑；工作树里子会话在等的那条也算。
        assert_eq!(a.running, 1);
        assert_eq!(a.awaiting_user, 2);
        assert_eq!(a.last_activity, Some(updated_at(&db, in_tree).await));

        let o = &list.projects[1];
        assert_eq!(o.session_count, 1);
        assert_eq!((o.running, o.awaiting_user), (0, 0));
        assert!(o.worktrees.is_empty());
        assert_eq!(o.last_activity, Some(updated_at(&db, idle).await));

        let e = &list.projects[2];
        assert_eq!(e.session_count, 0);
        assert!(e.last_activity.is_none());

        // 线上的形状：没有别名、没有会话时那两个键不出现。
        let v = serde_json::to_value(&list).unwrap();
        let rows = v["projects"].as_array().unwrap();
        for key in [
            "folder_id",
            "name",
            "alias",
            "path",
            "worktrees",
            "session_count",
            "running",
            "awaiting_user",
            "last_activity",
        ] {
            assert!(rows[0].get(key).is_some(), "missing {key} in {}", rows[0]);
        }
        assert!(rows[0]["worktrees"][0].get("git_branch").is_some());
        assert!(rows[2].get("alias").is_none());
        assert!(rows[2].get("last_activity").is_none());
    }

    /// 完成标准 6：删掉的文件夹不列；没有会话的项目之间按编号排，结果稳定。
    #[tokio::test]
    async fn list_projects_skips_deleted_folders() {
        let db = fresh_in_memory_db().await;
        let keep = folder(&db, "/tmp/lp-b/keep", None, None, FolderKind::Regular).await;
        let dropped = folder(&db, "/tmp/lp-b/dropped", None, None, FolderKind::Regular).await;
        let later = folder(&db, "/tmp/lp-b/later", None, None, FolderKind::Regular).await;
        let row = folder_entity::Entity::find_by_id(dropped)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        let mut am = row.into_active_model();
        am.deleted_at = Set(Some(Utc::now()));
        am.update(&db.conn).await.unwrap();

        let list = lookup(&db).list_projects().await;
        let order: Vec<i32> = list.projects.iter().map(|p| p.folder_id).collect();
        assert_eq!(order, vec![keep, later]);
    }

    /// 调度员（#1730）完成标准 1：调度员文件夹不进 `list_projects`、也不能当
    /// `project` 用；它的对话不进 `list_sessions`，调用者自己那一行除外。
    #[tokio::test]
    async fn dispatcher_folder_and_conversations_are_excluded_from_list_tools() {
        let db = fresh_in_memory_db().await;
        let work = folder(&db, "/tmp/disp-a/work", None, None, FolderKind::Regular).await;
        let disp = folder(
            &db,
            "/tmp/disp-a/dispatcher",
            Some("Dispatcher"),
            None,
            FolderKind::Dispatcher,
        )
        .await;
        let regular = conv(&db, work, "build", ConversationKind::Regular, None, 30).await;
        let me = conv(&db, disp, "me", ConversationKind::Regular, None, 10).await;
        let older = conv(&db, disp, "older", ConversationKind::Regular, None, 60).await;

        let projects = lookup(&db).list_projects().await;
        let ids: Vec<i32> = projects.projects.iter().map(|p| p.folder_id).collect();
        assert_eq!(ids, vec![work]);

        // 普通会话来列：调度员的对话一个都没有。
        let list = lookup(&db).list_sessions(q(), Some(regular)).await;
        assert_eq!(ids_of(&list), vec![regular]);
        let list = lookup(&db).list_sessions(q(), None).await;
        assert_eq!(ids_of(&list), vec![regular]);

        // 调度员自己来列：只多出它自己那一行，按更新时间排在该在的位置。
        let list = lookup(&db).list_sessions(q(), Some(me)).await;
        assert_eq!(ids_of(&list), vec![me, regular]);
        assert!(item(&list, me).is_self);
        assert!(!list.sessions.iter().any(|s| s.session_id == older));

        // 调度员文件夹不能当 `project`：按名字、别名、路径都找不到。
        for wanted in ["dispatcher", "Dispatcher", "/tmp/disp-a/dispatcher"] {
            let list = lookup(&db)
                .list_sessions(
                    ListSessionsQuery {
                        project: Some(wanted.to_string()),
                        ..Default::default()
                    },
                    Some(me),
                )
                .await;
            assert!(list.sessions.is_empty(), "{wanted}: {:?}", ids_of(&list));
        }
    }

    /// 头脑风暴（#2067）完成标准 2：头脑风暴文件夹不进 `list_projects`、也不能当
    /// `project` 用；它的会话不进 `list_sessions`，谁来列都一样。
    #[tokio::test]
    async fn brainstorm_folder_and_sessions_are_excluded_from_list_tools() {
        let db = fresh_in_memory_db().await;
        let work = folder(&db, "/tmp/bs-a/work", None, None, FolderKind::Regular).await;
        let bs = folder(
            &db,
            "/tmp/bs-a/brainstorm",
            Some("Brainstorm"),
            None,
            FolderKind::Brainstorm,
        )
        .await;
        let regular = conv(&db, work, "build", ConversationKind::Regular, None, 30).await;
        let idea = conv(&db, bs, "idea", ConversationKind::Regular, None, 10).await;

        let projects = lookup(&db).list_projects().await;
        let ids: Vec<i32> = projects.projects.iter().map(|p| p.folder_id).collect();
        assert_eq!(ids, vec![work]);

        for caller in [None, Some(regular), Some(idea)] {
            let list = lookup(&db).list_sessions(q(), caller).await;
            assert_eq!(ids_of(&list), vec![regular], "caller {caller:?}");
        }
        let list = lookup(&db)
            .list_sessions(
                ListSessionsQuery {
                    query: Some("idea".to_string()),
                    ..Default::default()
                },
                None,
            )
            .await;
        assert!(list.sessions.is_empty(), "{:?}", ids_of(&list));
        for wanted in ["brainstorm", "Brainstorm", "/tmp/bs-a/brainstorm"] {
            let list = lookup(&db)
                .list_sessions(
                    ListSessionsQuery {
                        project: Some(wanted.to_string()),
                        ..Default::default()
                    },
                    Some(idea),
                )
                .await;
            assert!(list.sessions.is_empty(), "{wanted}: {:?}", ids_of(&list));
        }
    }

    /// 调度员（#1730）完成标准 4：按会话所在的文件夹认调度员。
    #[tokio::test]
    async fn is_dispatcher_session_checks_the_folder_kind() {
        let db = fresh_in_memory_db().await;
        let work = folder(&db, "/tmp/disp-b/work", None, None, FolderKind::Regular).await;
        let disp = folder(
            &db,
            "/tmp/disp-b/dispatcher",
            None,
            None,
            FolderKind::Dispatcher,
        )
        .await;
        let regular = conv(&db, work, "build", ConversationKind::Regular, None, 1).await;
        let me = conv(&db, disp, "me", ConversationKind::Regular, None, 1).await;
        let gone = conv(&db, disp, "gone", ConversationKind::Regular, None, 1).await;
        soft_delete(&db, gone).await;

        let l = lookup(&db);
        assert!(l.is_dispatcher_session(me).await);
        assert!(!l.is_dispatcher_session(regular).await);
        assert!(!l.is_dispatcher_session(gone).await);
        assert!(!l.is_dispatcher_session(999_999).await);
    }

    /// 头脑风暴（#2067）完成标准 5：按会话所在的文件夹认头脑风暴会话，调度员和
    /// 普通会话都不算。
    #[tokio::test]
    async fn is_brainstorm_session_checks_the_folder_kind() {
        let db = fresh_in_memory_db().await;
        let work = folder(&db, "/tmp/bs-a/work", None, None, FolderKind::Regular).await;
        let disp = folder(
            &db,
            "/tmp/bs-a/dispatcher",
            None,
            None,
            FolderKind::Dispatcher,
        )
        .await;
        let bs = folder(
            &db,
            "/tmp/bs-a/brainstorm",
            None,
            None,
            FolderKind::Brainstorm,
        )
        .await;
        let regular = conv(&db, work, "build", ConversationKind::Regular, None, 1).await;
        let dispatcher = conv(&db, disp, "plan", ConversationKind::Regular, None, 1).await;
        let idea = conv(&db, bs, "idea", ConversationKind::Regular, None, 1).await;
        let gone = conv(&db, bs, "gone", ConversationKind::Regular, None, 1).await;
        soft_delete(&db, gone).await;

        let l = lookup(&db);
        assert!(l.is_brainstorm_session(idea).await);
        assert!(!l.is_brainstorm_session(regular).await);
        assert!(!l.is_brainstorm_session(dispatcher).await);
        assert!(!l.is_brainstorm_session(gone).await);
        assert!(!l.is_brainstorm_session(999_999).await);
        assert!(!l.is_dispatcher_session(idea).await);
    }

    /// 调度员（#1730）完成标准 1：调度员带 `query` 列会话时，关键词命中它自己那一行
    /// 照样列出来；没命中就不列；别的调度员对话照样不列。
    #[tokio::test]
    async fn dispatcher_self_row_survives_a_matching_query() {
        let db = fresh_in_memory_db().await;
        let work = folder(&db, "/tmp/disp-c/work", None, None, FolderKind::Regular).await;
        let disp = folder(
            &db,
            "/tmp/disp-c/dispatcher",
            None,
            None,
            FolderKind::Dispatcher,
        )
        .await;
        let regular = conv(&db, work, "kiwi build", ConversationKind::Regular, None, 30).await;
        let me = conv(&db, disp, "kiwi plan", ConversationKind::Regular, None, 10).await;
        let other = conv(&db, disp, "kiwi older", ConversationKind::Regular, None, 60).await;

        let with = |text: &str| ListSessionsQuery {
            query: Some(text.to_string()),
            ..Default::default()
        };
        let list = lookup(&db).list_sessions(with("kiwi"), Some(me)).await;
        assert_eq!(ids_of(&list), vec![me, regular]);
        assert_eq!(item(&list, me).match_kind.as_deref(), Some("title"));
        assert!(!list.sessions.iter().any(|s| s.session_id == other));

        let list = lookup(&db).list_sessions(with("build"), Some(me)).await;
        assert_eq!(ids_of(&list), vec![regular]);

        // 普通会话来搜：调度员的对话一个都没有。
        let list = lookup(&db).list_sessions(with("kiwi"), Some(regular)).await;
        assert_eq!(ids_of(&list), vec![regular]);
    }

    /// 调度员文件夹里有超过搜索上限（200 条）的更新的对话也命中同一个关键词时，
    /// 较旧的调用者自己那一行照样列出来。
    #[tokio::test]
    async fn dispatcher_self_row_survives_many_newer_matching_dispatcher_rows() {
        let db = fresh_in_memory_db().await;
        let disp = folder(
            &db,
            "/tmp/disp-d/dispatcher",
            None,
            None,
            FolderKind::Dispatcher,
        )
        .await;
        let me = conv(
            &db,
            disp,
            "kiwi mine",
            ConversationKind::Regular,
            None,
            10_000,
        )
        .await;
        for i in 0..201 {
            conv(&db, disp, "kiwi newer", ConversationKind::Regular, None, i).await;
        }
        let list = lookup(&db)
            .list_sessions(
                ListSessionsQuery {
                    query: Some("kiwi".to_string()),
                    ..Default::default()
                },
                Some(me),
            )
            .await;
        assert_eq!(ids_of(&list), vec![me]);
        assert_eq!(item(&list, me).match_kind.as_deref(), Some("title"));
    }

    fn ids_of(list: &SessionList) -> Vec<i32> {
        list.sessions.iter().map(|s| s.session_id).collect()
    }

    /// #2966：回合中被杀的会话（`cancelled` + `interrupted_at`，库里的消息数还是建行时的 0）。
    /// 调度员拿到的要和侧栏同一个口径：本轮未完成、被打断、带上存下来的失败说明，
    /// 不能再报「0 条消息」。
    #[tokio::test]
    async fn interrupted_session_reports_incomplete_turn_not_zero_messages() {
        let db = fresh_in_memory_db().await;
        let work = folder(&db, "/tmp/ls-int/work", None, None, FolderKind::Regular).await;
        let id = conv(&db, work, "后台 sleep", ConversationKind::Regular, None, 1).await;
        let row = conv_entity::Entity::find_by_id(id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        let mut am = row.into_active_model();
        am.status = Set(conv_entity::ConversationStatus::Cancelled);
        am.interrupted_at = Set(Some(Utc::now()));
        am.message_count = Set(0);
        am.update(&db.conn).await.unwrap();
        crate::acp::turn_failure::save(
            &db.conn,
            id,
            &crate::acp::turn_failure::PersistedTurnFailure {
                message: "Agent process exited".to_string(),
                kind: Some(crate::acp::turn_failure::KIND_CONNECTION_LOST.to_string()),
                at: Utc::now(),
                prompt_started_at: None,
            },
        )
        .await
        .unwrap();

        let list = lookup(&db).list_sessions(q(), None).await;
        let v = serde_json::to_value(&list).unwrap();
        let row = &v["sessions"][0];
        assert_eq!(row["session_id"], id);
        assert_eq!(row["status"], "cancelled");
        assert_eq!(row["turn_state"], "incomplete", "{row}");
        assert_eq!(row["interrupted"], true, "{row}");
        assert_eq!(
            row["last_error"]["message"], "Agent process exited",
            "{row}"
        );
        assert_eq!(row["last_error"]["kind"], "connection_lost", "{row}");
        assert!(row.get("message_count").is_none(), "{row}");

        let info = serde_json::to_value(lookup(&db).resolve(id, 0).await).unwrap();
        assert_eq!(info["turn_state"], "incomplete", "{info}");
        assert_eq!(info["interrupted"], true, "{info}");
        assert_eq!(info["last_error"]["kind"], "connection_lost", "{info}");
        assert!(info.get("message_count").is_none(), "{info}");
    }

    /// 失败说明只在 TurnComplete 时清；重试后在跑、标完成、后台轮次结束的会话，
    /// 库里还留着上一轮的失败说明，不能再当 `last_error` 交给调度员。
    #[tokio::test]
    async fn stale_turn_failure_is_hidden_unless_turn_incomplete() {
        let db = fresh_in_memory_db().await;
        let work = folder(&db, "/tmp/ls-stale/work", None, None, FolderKind::Regular).await;
        let mut ids = Vec::new();
        for (i, status) in [
            conv_entity::ConversationStatus::InProgress,
            conv_entity::ConversationStatus::PendingReview,
            conv_entity::ConversationStatus::Completed,
        ]
        .into_iter()
        .enumerate()
        {
            let id = conv(
                &db,
                work,
                "s",
                ConversationKind::Regular,
                None,
                i as i64 + 1,
            )
            .await;
            let row = conv_entity::Entity::find_by_id(id)
                .one(&db.conn)
                .await
                .unwrap()
                .unwrap();
            let mut am = row.into_active_model();
            am.status = Set(status);
            am.update(&db.conn).await.unwrap();
            crate::acp::turn_failure::save(
                &db.conn,
                id,
                &crate::acp::turn_failure::PersistedTurnFailure {
                    message: "上一轮断了".to_string(),
                    kind: Some(crate::acp::turn_failure::KIND_CONNECTION_LOST.to_string()),
                    at: Utc::now(),
                    prompt_started_at: None,
                },
            )
            .await
            .unwrap();
            ids.push(id);
        }
        let v = serde_json::to_value(lookup(&db).list_sessions(q(), None).await).unwrap();
        for id in &ids {
            let row = v["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["session_id"] == *id)
                .unwrap();
            assert!(row.get("last_error").is_none(), "{row}");
            let info = serde_json::to_value(lookup(&db).resolve(*id, 0).await).unwrap();
            assert!(info.get("last_error").is_none(), "{info}");
        }
    }

    /// `turn_state` 各个值和侧栏的口径对上；没被打断时不带 `interrupted`。
    #[tokio::test]
    async fn list_sessions_turn_state_maps_every_status() {
        let db = fresh_in_memory_db().await;
        let work = folder(&db, "/tmp/ls-ts/work", None, None, FolderKind::Regular).await;
        let mut expect = Vec::new();
        for (i, (status, want)) in [
            (conv_entity::ConversationStatus::InProgress, "in_progress"),
            (
                conv_entity::ConversationStatus::PendingReview,
                "completed_unread",
            ),
            (conv_entity::ConversationStatus::Completed, "completed"),
            (conv_entity::ConversationStatus::Cancelled, "incomplete"),
        ]
        .into_iter()
        .enumerate()
        {
            let id = conv(
                &db,
                work,
                "s",
                ConversationKind::Regular,
                None,
                i as i64 + 1,
            )
            .await;
            let row = conv_entity::Entity::find_by_id(id)
                .one(&db.conn)
                .await
                .unwrap()
                .unwrap();
            let mut am = row.into_active_model();
            am.status = Set(status);
            am.update(&db.conn).await.unwrap();
            expect.push((id, want));
        }
        let v = serde_json::to_value(lookup(&db).list_sessions(q(), None).await).unwrap();
        for (id, want) in expect {
            let row = v["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["session_id"] == id)
                .unwrap();
            assert_eq!(row["turn_state"], want, "{row}");
            assert!(row.get("interrupted").is_none(), "{row}");
            assert!(row.get("last_error").is_none(), "{row}");
        }
    }

    /// 从会话记录读：默认读法照旧给最近几轮（被截的轮带全文字数），不附某一轮；
    /// `last_reply` + `offset` 接着巡检摘的 2000 字往下读，只读一轮时不附列表。
    #[tokio::test]
    async fn resolve_with_reads_the_last_reply_from_the_transcript() {
        let db = fresh_in_memory_db().await;
        let config_dir = tempfile::tempdir().unwrap();
        let work = folder(&db, "/tmp/si-read/work", None, None, FolderKind::Regular).await;
        let id = conv(&db, work, "long reply", ConversationKind::Regular, None, 1).await;
        let reply = format!("{}{}", "前".repeat(2_000), "后".repeat(1_000));
        claude_session(
            &db,
            config_dir.path(),
            id,
            "6e2e3f50-6b7c-4d8e-9fa0-1b2c3d4e5f22",
            "/tmp/si-read/work",
            "写个长总结",
            &reply,
        )
        .await;
        let lookup = lookup(&db);

        let info = lookup.resolve(id, 20).await;
        assert!(info.turn.is_none());
        let messages = info.messages.expect("messages");
        let last = messages.items.last().unwrap();
        assert_eq!(last.role, "assistant");
        assert_eq!(last.chars, Some(3_000));
        assert_eq!(last.index, messages.total - 1);

        let info = lookup
            .resolve_with(
                id,
                0,
                &SessionReadOptions {
                    turn: Some(TurnPick::LastReply),
                    offset: 2_000,
                    ..Default::default()
                },
            )
            .await;
        assert!(info.messages.is_none(), "{:?}", info.messages);
        let page = info.turn.expect("turn page");
        assert!(page.last_reply);
        assert_eq!(page.total_chars, 3_000);
        assert_eq!(page.text, "后".repeat(1_000));
        assert_eq!(page.next_offset, None);
        assert_eq!(info.note, None);

        // 没有这一轮：给说明，不报错。
        let info = lookup
            .resolve_with(
                id,
                0,
                &SessionReadOptions {
                    turn: Some(TurnPick::Index(99)),
                    ..Default::default()
                },
            )
            .await;
        assert!(info.found);
        assert!(info.turn.is_none());
        assert!(info.note.unwrap().contains("does not exist"));
    }

    #[tokio::test]
    async fn resolve_unknown_id_is_not_found() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let lookup = DbSessionInfoLookup::new(Arc::new(AppDatabase {
            conn: db.conn.clone(),
        }));
        let info = lookup.resolve(999_999, 10).await;
        assert!(!info.found);
        assert_eq!(info.session_id, 999_999);
    }
}
