//! 调度员（#1730）的 codeg-mcp 工具：`dispatch` 组里会动手的那几个。
//!
//! 这里有开会话和读记忆两个；`send_to_session`、`wait_sessions` 和后端排队在
//! `commands::dispatch_send`，这里只把调用转过去：
//!
//!   * `start_session`（[`start_session_core`]）：在某个项目开一个普通会话
//!     （`kind = regular`、不是子会话），打上全局标签「调度」，标题给了就锁住，
//!     发出第一条消息（开头一行 [`FROM_DISPATCHER`]）；
//!   * `get_project_memory`（[`project_memory_core`]）：只读，项目根目录的说明文件、
//!     `.cowork/` 的交接和日志、Claude Code 给这个项目路径记的自动记忆。
//!
//! 调用者是不是调度员，由 `DelegationListener::require_dispatcher` 在调用时查过了
//! 才会到这里（[`DispatchTools::answer`] 拿到的 `caller` 就是查出来的调度员对话）。
//! 不限制同时在跑的会话数（已定的决定 4）。

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use async_trait::async_trait;
use sea_orm::{ColumnTrait, DatabaseConnection, EntityTrait, QueryFilter};
use serde::Serialize;
use serde_json::Value;

use super::dispatch_matter;
use crate::acp::delegation::transport::{DispatchOp, MatterAsk};
use crate::acp::manager::{ConnectionManager, FirstTurn, FIRST_TURN_TIMEOUT};
use crate::acp::types::PromptInputBlock;
use crate::db::entities::folder::{self, FolderKind};
use crate::db::service::dispatch_matter_service::DispatcherTurn;
use crate::db::service::{
    agent_setting_service, app_metadata_service, conversation_service, conversation_tag_service,
    dispatch_watch_service,
};
use crate::db::AppDatabase;
use crate::models::agent::AgentType;
use crate::web::event_bridge::{emit_event, ConversationTagChange, EventEmitter};

/// 调度员发出去的每条消息开头的那一行：让目标会话（和它的 agent）知道这条不是
/// 用户亲手发的（风险和注意 6）。
pub const FROM_DISPATCHER: &str = "〔来自调度员〕";
/// 后端自己加在正文后面的那一段的开头。页面按它把这一段从气泡里分出来，写明是系统加的
/// （前端 `components/message/ask-note.ts`）。
pub const ASK_NOTE_MARK: &str = "〔系统附加〕";
/// 派活时固定交代的一句，一个会话只交代一次。用普通文字问完就停的，后端看不出它在等人，
/// 只会当成「跑完了」。
pub const ASK_NOTE: &str = "〔系统附加〕需要用户定的，用提问工具问，别用普通文字问完就停；没有提问工具，就把问题单独放在最后一段。";
/// 调度员开的会话带的全局标签。
pub const DISPATCH_TAG_NAME: &str = "调度";
/// 「调度」标签第一次建时的颜色。用户改了颜色不覆盖。
const DISPATCH_TAG_COLOR: &str = "#6366f1";
/// `app_metadata` 里记「调度」标签编号的键。
pub use crate::db::service::dispatch_watch_service::DISPATCH_TAG_KEY;
/// 调度员开的会话的连接属主。
const OWNER_LABEL: &str = "dispatcher";
/// 会话链接的前缀，和 `list_sessions` 的 `link` 一样。
const SESSION_LINK_PREFIX: &str = "codeg://session/";
/// 没给标题时，界面上的标题由自动标题来补，这里不编。
/// 给了的标题最多这么多个字符，多的截掉。
const MAX_TITLE_CHARS: usize = 120;

/// `get_project_memory` 每个文件最多返回这么多个字符，超了截断并标明。
pub const MEMORY_MAX_CHARS: usize = 20_000;
/// `.cowork/journal/` 最多列这么多个文件名（最新的在前）。
pub const JOURNAL_MAX_FILES: usize = 30;
/// Claude 自动记忆的文件名最多列这么多个。
const CLAUDE_MEMORY_MAX_FILES: usize = 200;
/// 项目根目录下读的说明文件。
pub const PROJECT_RULE_FILES: [&str; 3] = ["CLAUDE.md", "AGENTS.md", "COWORK.md"];
/// `get_project_memory` 返回里写给调度员的话。
pub const MEMORY_READ_HINT: &str =
    "要看全文用你自己的读文件工具读这些路径（use your own file-reading tool on these paths for the full text）";

/// 调度员工具的回答：给智能体读的 `text`，成功时 `result` 是结构化的结果。
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct DispatchAnswer {
    pub ok: bool,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
}

impl DispatchAnswer {
    /// 被拒或失败。
    pub fn refused(text: impl Into<String>) -> Self {
        Self {
            ok: false,
            text: text.into(),
            result: None,
        }
    }

    /// 这个进程没有接上调度员工具。
    pub fn unavailable() -> Self {
        Self::refused("The dispatcher tools are not available here.")
    }

    /// 没做成，`result` 里带一个 `status`（`stale`、`not_allowed`……）让调度员分得清。
    pub fn failed(text: impl Into<String>, status: &str) -> Self {
        Self {
            ok: false,
            text: text.into(),
            result: Some(serde_json::json!({ "status": status })),
        }
    }

    fn done(text: impl Into<String>, result: Value) -> Self {
        Self {
            ok: true,
            text: text.into(),
            result: Some(result),
        }
    }
}

// -------- 开会话需要的动作 ---------------------------------------------------

/// `start_session` 碰连接和广播的那几步。生产上是 [`ManagerLauncher`]，测试里换成
/// 桩，库里的事（建会话行、标签、锁标题）在 [`start_session_core`] 里照常做。
#[async_trait]
pub trait SessionLauncher: Send + Sync {
    /// 在 `working_dir` 起一条新连接（不接旧的 agent 会话），返回连接编号。
    async fn spawn(
        &self,
        agent: AgentType,
        working_dir: &str,
        model: Option<&str>,
    ) -> Result<String, String>;
    /// 让侧栏认得这个文件夹和这个会话（会话行已经建好、标签已经打上）。
    async fn announce(&self, folder_id: i32, conversation_id: i32);
    /// 把第一条消息发给 `conn_id`，并把连接认到 `conversation_id` 上，再等它真的
    /// 交给了智能体（[`FirstTurn`]）：放进连接的通道不算送到，握手失败时通道连同
    /// 消息一起丢掉。
    async fn send(
        &self,
        conn_id: &str,
        folder_id: i32,
        conversation_id: i32,
        text: String,
    ) -> Result<FirstTurn, String>;
    /// 没开成时收尾：断开连接；会话行已经建了的，标成已取消，别一直显示「进行中」。
    async fn abandon(&self, conn_id: &str, conversation_id: Option<i32>);
}

/// 生产上的 [`SessionLauncher`]：和自动化开会话（`automation::engine` 的 `launch`）
/// 同一套做法。
pub struct ManagerLauncher {
    pub db: AppDatabase,
    pub emitter: EventEmitter,
    pub manager: ConnectionManager,
    pub data_dir: PathBuf,
}

#[async_trait]
impl SessionLauncher for ManagerLauncher {
    async fn spawn(
        &self,
        agent: AgentType,
        working_dir: &str,
        model: Option<&str>,
    ) -> Result<String, String> {
        let runtime_env =
            crate::commands::acp::build_session_runtime_env(&self.db, agent, None, &self.data_dir)
                .await
                .map_err(|e| e.to_string())?;
        crate::commands::acp::verify_agent_installed(agent)
            .await
            .map_err(|e| e.to_string())?;
        // 新会话和页面上新开的一样，套这个智能体的默认模型和模式
        // （`session_prefs`）；调度员指定了模型时用它指定的。
        let named =
            crate::acp::claude_named_model::of_launch(agent, &runtime_env, Some(working_dir));
        let prefs = crate::acp::session_prefs::resolve_connect_prefs(
            &self.db.conn,
            agent,
            None,
            None,
            std::collections::BTreeMap::new(),
            named.as_ref(),
        )
        .await;
        let mut config = prefs.config_values;
        if let Some(model) = model {
            config.insert("model".to_string(), model.to_string());
        }
        self.manager
            .spawn_agent(
                agent,
                Some(working_dir.to_string()),
                None,
                runtime_env,
                OWNER_LABEL.to_string(),
                self.emitter.clone(),
                prefs.mode_id,
                config,
            )
            .await
            .map_err(|e| e.to_string())
    }

    async fn announce(&self, folder_id: i32, conversation_id: i32) {
        if let Ok(detail) = crate::commands::folders::get_folder_core(&self.db, folder_id).await {
            crate::commands::folders::emit_folder_upsert(&self.emitter, detail);
        }
        crate::commands::conversations::emit_conversation_upsert(
            &self.emitter,
            &self.db.conn,
            conversation_id,
        )
        .await;
    }

    async fn send(
        &self,
        conn_id: &str,
        folder_id: i32,
        conversation_id: i32,
        text: String,
    ) -> Result<FirstTurn, String> {
        // 发之前取：连接结束后就从表里摘掉了。
        let state = self.manager.get_state(conn_id).await;
        self.manager
            .send_prompt_linked(
                &self.db,
                conn_id,
                vec![PromptInputBlock::Text { text }],
                Some(folder_id),
                Some(conversation_id),
                None,
            )
            .await
            .map_err(|e| e.to_string())?;
        Ok(match state {
            Some(state) => ConnectionManager::wait_first_turn(&state, FIRST_TURN_TIMEOUT).await,
            // 发送成功说明连接当时还在，取状态时不在只可能是刚刚没了。
            None => FirstTurn::NotStarted(None),
        })
    }

    async fn abandon(&self, conn_id: &str, conversation_id: Option<i32>) {
        let _ = self.manager.disconnect(conn_id).await;
        let Some(conversation_id) = conversation_id else {
            return;
        };
        let _ = crate::commands::conversations::update_conversation_status_core(
            &self.db.conn,
            conversation_id,
            "cancelled".to_string(),
        )
        .await;
        crate::commands::conversations::emit_conversation_upsert(
            &self.emitter,
            &self.db.conn,
            conversation_id,
        )
        .await;
    }
}

// -------- 装在进程里的工具 ---------------------------------------------------

/// 这个进程的调度员工具。
pub struct DispatchTools {
    db: AppDatabase,
    emitter: EventEmitter,
    launcher: Arc<dyn SessionLauncher>,
    /// `send_to_session`、`wait_sessions` 和后端排队（`commands::dispatch_send`）。
    sessions: Arc<crate::commands::dispatch_send::DispatchSessions>,
    /// `get_pending_prompt`、`answer_session_prompt` 和代答记录
    /// （`commands::dispatch_answer`）；没接上时这两个工具回 unavailable。
    answers: Option<Arc<crate::commands::dispatch_answer::DispatchAnswers>>,
}

static TOOLS: OnceLock<Arc<DispatchTools>> = OnceLock::new();

/// 在这个进程里接上调度员工具，只接一次。
pub fn install(tools: Arc<DispatchTools>) {
    if TOOLS.set(tools).is_err() {
        tracing::warn!("[dispatcher] the dispatch tools were installed twice");
    }
}

pub fn installed() -> Option<&'static Arc<DispatchTools>> {
    TOOLS.get()
}

impl DispatchTools {
    pub fn new(
        db: AppDatabase,
        emitter: EventEmitter,
        launcher: Arc<dyn SessionLauncher>,
        sessions: Arc<crate::commands::dispatch_send::DispatchSessions>,
    ) -> Self {
        Self {
            db,
            emitter,
            launcher,
            sessions,
            answers: None,
        }
    }

    /// 接上读卡和代答（`commands::dispatch_answer`）。
    pub fn with_answers(
        mut self,
        answers: Arc<crate::commands::dispatch_answer::DispatchAnswers>,
    ) -> Self {
        self.answers = Some(answers);
        self
    }

    /// 调度员的代答记录（界面上显示「由调度员代答」用）。
    pub fn answers(&self) -> Option<&Arc<crate::commands::dispatch_answer::DispatchAnswers>> {
        self.answers.as_ref()
    }

    /// 调度员的发话和排队（界面上看、取消排队的消息用）。
    pub fn sessions(&self) -> &Arc<crate::commands::dispatch_send::DispatchSessions> {
        &self.sessions
    }

    /// 回答一次工具调用。`caller` 是查过身份的调度员对话。
    pub async fn answer(&self, caller: i32, op: DispatchOp) -> DispatchAnswer {
        match op {
            DispatchOp::SendToSession {
                session_id,
                text,
                mode,
                matter,
            } => {
                let turn = self.sessions.turn_of(caller).await;
                match self
                    .sessions
                    .send_to_session(caller, session_id, &text, mode)
                    .await
                {
                    Ok(sent) => {
                        let note = dispatch_matter::place(
                            &self.db.conn,
                            session_id,
                            turn.as_ref(),
                            &matter,
                        )
                        .await;
                        DispatchAnswer::done(
                            send_answer_text(&sent) + note.as_deref().unwrap_or_default(),
                            serde_json::to_value(&sent).unwrap_or_default(),
                        )
                    }
                    Err(message) => DispatchAnswer::refused(message),
                }
            }
            DispatchOp::WaitSessions {
                session_ids,
                wait_ms,
                queue_ids,
            } => match self
                .sessions
                .wait_sessions(&session_ids, wait_ms, &queue_ids)
                .await
            {
                Ok(waited) => DispatchAnswer::done(
                    wait_answer_text(&waited),
                    serde_json::to_value(&waited).unwrap_or_default(),
                ),
                Err(message) => DispatchAnswer::refused(message),
            },
            DispatchOp::StartSession {
                project,
                prompt,
                agent_type,
                model,
                title,
                worktree,
                branch,
                matter,
            } => {
                let params = StartSessionParams {
                    project,
                    prompt,
                    agent_type,
                    model,
                    title,
                    worktree,
                    branch,
                    turn: self.sessions.turn_of(caller).await,
                    matter,
                };
                match start_session_core(&self.db, &self.emitter, self.launcher.as_ref(), params)
                    .await
                {
                    Ok(started) => {
                        let text = start_answer_text(&started);
                        DispatchAnswer::done(
                            text,
                            serde_json::to_value(&started).unwrap_or_default(),
                        )
                    }
                    Err(message) => DispatchAnswer::refused(message),
                }
            }
            DispatchOp::GetPendingPrompt { session_id } => {
                let Some(answers) = self.answers.as_ref() else {
                    return DispatchAnswer::unavailable();
                };
                match answers.pending_prompt(caller, session_id).await {
                    Ok(report) => DispatchAnswer::done(
                        pending_answer_text(&report),
                        serde_json::to_value(&report).unwrap_or_default(),
                    ),
                    Err(message) => DispatchAnswer::refused(message),
                }
            }
            DispatchOp::AnswerSessionPrompt {
                session_id,
                prompt_id,
                answer,
                user_authorization,
            } => {
                let Some(answers) = self.answers.as_ref() else {
                    return DispatchAnswer::unavailable();
                };
                match answers
                    .answer(caller, session_id, &prompt_id, &answer, &user_authorization)
                    .await
                {
                    Ok(done) => DispatchAnswer::done(
                        format!(
                            "Answered {} {} in session {} on the user's behalf ({}): {}. \
                             The session shows it was answered by the dispatcher. Tell the user \
                             what you answered, with this link.",
                            done.kind,
                            done.prompt_id,
                            done.prompt_session_id,
                            done.answer,
                            done.link
                        ),
                        serde_json::to_value(&done).unwrap_or_default(),
                    ),
                    Err(failure) => DispatchAnswer::failed(failure.message, failure.status),
                }
            }
            DispatchOp::GetProjectMemory { project } => {
                let conn = self.db.conn.clone();
                let claude_config_dir = claude_config_dir(&conn).await;
                match project_memory_core(&conn, &project, claude_config_dir.as_deref()).await {
                    Ok(memory) => DispatchAnswer::done(
                        format!(
                            "Instructions and memory of project \"{}\".",
                            memory.project.name
                        ),
                        serde_json::to_value(&memory).unwrap_or_default(),
                    ),
                    Err(message) => DispatchAnswer::refused(message),
                }
            }
            DispatchOp::WatchSessions {
                add,
                remove,
                handback,
            } => {
                match watch_sessions_core(
                    &self.db,
                    &self.emitter,
                    caller,
                    &add,
                    &remove,
                    &handback,
                    self.sessions.as_ref(),
                )
                .await
                {
                    Ok(watched) => watch_answer(watched),
                    Err(message) => DispatchAnswer::refused(message),
                }
            }
        }
    }
}

/// `watch_sessions` 的回答：有拒绝的编号、而且这次要加要减的一个都没处理成时算失败，
/// 部分拒绝时照常返回、在文字里写明哪个编号为什么没处理。
fn watch_answer(watched: WatchOutcome) -> DispatchAnswer {
    let mut text = format!("Watching {} session(s).", watched.sessions.len());
    if !watched.added.is_empty() {
        text.push_str(&format!(" Added: {}.", join_ids(&watched.added)));
    }
    if !watched.removed.is_empty() {
        text.push_str(&format!(" Removed: {}.", join_ids(&watched.removed)));
    }
    if !watched.handed_back.is_empty() {
        text.push_str(&format!(
            " Handed back: {} (you may send to them again).",
            join_ids(&watched.handed_back)
        ));
    }
    for refusal in &watched.refused {
        text.push_str(&format!(
            " Refused session {}: {}.",
            refusal.session_id, refusal.reason
        ));
    }
    let ok = watched.refused.is_empty()
        || !watched.added.is_empty()
        || !watched.removed.is_empty()
        || !watched.handed_back.is_empty();
    DispatchAnswer {
        ok,
        text,
        result: Some(serde_json::to_value(&watched).unwrap_or_default()),
    }
}

fn join_ids(ids: &[i32]) -> String {
    ids.iter()
        .map(i32::to_string)
        .collect::<Vec<_>>()
        .join(", ")
}

/// `send_to_session` 回给调度员读的那句话。
fn send_answer_text(sent: &crate::commands::dispatch_send::SendOutcome) -> String {
    use crate::commands::dispatch_send::SendResult;
    let what = match sent.result {
        SendResult::Sent => "Sent the message to session".to_string(),
        SendResult::Queued => format!(
            "Queued the message (queue_id {}) for session",
            sent.queue_id.as_deref().unwrap_or("?")
        ),
        SendResult::Steered => "Added the message to the running turn of session".to_string(),
        SendResult::InterruptedAndSent => {
            "Stopped the running turn and sent the message to session".to_string()
        }
    };
    let queued_hint = if sent.result == SendResult::Queued {
        " It goes out once that session's turn ends and nothing waits on the user; \
         wait_sessions reports when it is sent, or `dropped` with the reason (for example \
         the user cancelled it in the session). The queue_id is internal, only for \
         wait_sessions: never show it to the user, refer to the message by its content."
    } else {
        ""
    };
    format!(
        "{what} {}: {}.{queued_hint} Tell the user which session you used, with this link.",
        sent.session_id, sent.link
    )
}

/// `get_pending_prompt` 回给调度员读的那句话。
fn pending_answer_text(report: &crate::commands::dispatch_answer::PendingReport) -> String {
    let Some(prompt) = report.prompt.as_ref() else {
        return format!(
            "Session {} is not waiting on the user (status none).",
            report.session_id
        );
    };
    let whose = if report.via_child {
        format!(
            "its sub-session {}",
            report.prompt_session_id.unwrap_or(report.session_id)
        )
    } else {
        "it".to_string()
    };
    let next = if report.answer_allowed {
        "Pass the full text on to the user and strongly recommend they decide themselves; \
         call answer_session_prompt with this prompt_id only if the user authorized you, \
         quoting their words in user_authorization."
    } else {
        "Answering for the user is switched off in settings: pass the full text on to the \
         user and let them answer it in that session."
    };
    format!(
        "Session {} waits on the user: {whose} shows a {} card ({}). {next}",
        report.session_id,
        match prompt.body {
            crate::commands::dispatch_answer::PromptBody::Permission { .. } => "permission",
            crate::commands::dispatch_answer::PromptBody::Question { .. } => "question",
            crate::commands::dispatch_answer::PromptBody::Plan { .. } => "plan approval",
        },
        prompt.prompt_id
    )
}

/// `wait_sessions` 回给调度员读的那句话。
fn wait_answer_text(waited: &crate::commands::dispatch_send::WaitOutcome) -> String {
    use crate::commands::dispatch_send::WaitReason;
    match waited.reason {
        WaitReason::Changed => "Something happened in at least one of the sessions.",
        WaitReason::Timeout => "Nothing happened before wait_ms ran out.",
        WaitReason::NothingRunning => {
            "None of these sessions is running or has a queued message, so there was nothing \
             to wait for."
        }
    }
    .to_string()
}

/// Claude Code 按全局默认环境用的配置目录（和解析 Claude 会话记录时同一个函数）。
async fn claude_config_dir(conn: &DatabaseConnection) -> Option<PathBuf> {
    let env = agent_setting_service::load_agent_env(conn, AgentType::ClaudeCode).await;
    Some(crate::parsers::claude::resolve_claude_config_dir_for_env(
        &env,
    ))
}

// -------- 项目匹配 -----------------------------------------------------------

/// 工具结果里的项目。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DispatchProject {
    pub folder_id: i32,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
    pub path: String,
    /// 是工作树时，它所在的根项目的名字。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root: Option<String>,
}

/// `project` 必须正好命中一个没删除的普通文件夹（根项目或工作树），规则和
/// `list_sessions` 的 `project` 一样（`session_info::folder_matches_project`）。没命中
/// 或命中多个时报错并列出候选。调度员文件夹、聊天文件夹都不算项目。
pub async fn resolve_project(
    conn: &DatabaseConnection,
    wanted: &str,
) -> Result<(folder::Model, DispatchProject), String> {
    let wanted = wanted.trim();
    let folders = folder::Entity::find()
        .filter(folder::Column::DeletedAt.is_null())
        .all(conn)
        .await
        .map_err(|e| format!("Could not read the project list: {e}"))?;
    let mut projects: Vec<&folder::Model> = folders
        .iter()
        .filter(|f| f.kind == FolderKind::Regular)
        .collect();
    projects.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then(a.id.cmp(&b.id))
    });
    let hits: Vec<&folder::Model> = projects
        .iter()
        .copied()
        .filter(|f| crate::commands::session_info::folder_matches_project(f, wanted))
        .collect();
    let describe = |f: &folder::Model| to_project(f, &folders);
    match hits.as_slice() {
        [one] => Ok(((*one).clone(), describe(one))),
        [] => Err(format!(
            "No project matches \"{wanted}\". `project` must equal exactly one project's or \
             worktree folder's name, alias (case-insensitive) or full path. Candidates:\n{}",
            candidate_lines(&projects, &folders)
        )),
        many => Err(format!(
            "{} projects match \"{wanted}\"; pass the full path of the one you mean:\n{}",
            many.len(),
            candidate_lines(many, &folders)
        )),
    }
}

/// 候选最多列这么多行。
const MAX_CANDIDATES: usize = 50;

fn to_project(f: &folder::Model, folders: &[folder::Model]) -> DispatchProject {
    DispatchProject {
        folder_id: f.id,
        name: f.name.clone(),
        alias: f
            .alias
            .as_deref()
            .map(str::trim)
            .filter(|a| !a.is_empty())
            .map(String::from),
        path: f.path.clone(),
        root: f
            .parent_id
            .and_then(|pid| folders.iter().find(|r| r.id == pid))
            .map(|r| r.name.clone()),
    }
}

/// 一行一个候选：名字、别名、路径，工作树写明它属于哪个项目。
fn candidate_lines(candidates: &[&folder::Model], folders: &[folder::Model]) -> String {
    if candidates.is_empty() {
        return "(no projects are open in codeg)".to_string();
    }
    let mut out: Vec<String> = candidates
        .iter()
        .take(MAX_CANDIDATES)
        .map(|f| {
            let p = to_project(f, folders);
            let alias = p.alias.map(|a| format!(" (alias {a})")).unwrap_or_default();
            let root = p
                .root
                .map(|r| format!(" [worktree of {r}]"))
                .unwrap_or_default();
            format!("- {}{alias}{root}: {}", p.name, p.path)
        })
        .collect();
    if candidates.len() > MAX_CANDIDATES {
        out.push(format!(
            "- … and {} more",
            candidates.len() - MAX_CANDIDATES
        ));
    }
    out.join("\n")
}

// -------- start_session ------------------------------------------------------

/// `start_session` 的参数。
#[derive(Debug, Clone, Default)]
pub struct StartSessionParams {
    pub project: String,
    pub prompt: String,
    pub agent_type: Option<String>,
    pub model: Option<String>,
    pub title: Option<String>,
    /// #2111：开在新的工作树里（新分支），不动项目目录的分支。
    pub worktree: bool,
    /// #2111：`worktree` 时新分支的名字；没给就起一个 `dispatch/` 开头的。
    pub branch: Option<String>,
    /// 调度员正在跑的这一轮：同一轮里派出去的算一件事。
    pub turn: Option<DispatcherTurn>,
    pub matter: MatterAsk,
}

/// `start_session` 的结果。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct StartedSession {
    pub session_id: i32,
    pub link: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub project: DispatchProject,
    pub agent_type: String,
    /// #2111：会话所在的分支（测不出来时没有）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// #2111：开在工作树里时工作树的路径。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    /// 写的 `same_matter_as` 没用上时，要跟调度员说的一句。
    #[serde(skip)]
    pub matter_note: Option<String>,
}

/// 开一个普通会话并发出第一条消息。见模块说明。
pub async fn start_session_core(
    db: &AppDatabase,
    emitter: &EventEmitter,
    launcher: &dyn SessionLauncher,
    params: StartSessionParams,
) -> Result<StartedSession, String> {
    let prompt = params.prompt.trim();
    if prompt.is_empty() {
        return Err("`prompt` is required and must not be empty".to_string());
    }
    let (mut folder, mut project) = resolve_project(&db.conn, &params.project).await?;
    let agent = match non_blank(params.agent_type.as_deref()) {
        Some(raw) => parse_agent(raw).ok_or_else(|| {
            format!("Unknown agent_type \"{raw}\". Use an agent id such as `claude_code` or `codex`, or omit it.")
        })?,
        None => match folder.default_agent_type.as_deref().and_then(parse_agent) {
            Some(agent) => agent,
            None => crate::commands::dispatcher::global_default_agent(db).await,
        },
    };
    let model = non_blank(params.model.as_deref()).map(String::from);
    let title = non_blank(params.title.as_deref())
        .map(|t| t.chars().take(MAX_TITLE_CHARS).collect::<String>());

    // #2111：要工作树时先从项目开一个新分支的工作树，会话开在工作树里，项目目录
    // 的分支不动。agent 按原项目的默认选（上面已经选好）。
    let mut worktree_path = None;
    if params.worktree {
        let branch = match non_blank(params.branch.as_deref()) {
            Some(b) => b.to_string(),
            None => default_dispatch_branch(),
        };
        let created = crate::commands::folders::create_conversation_worktree_core(
            emitter,
            db,
            folder.id,
            crate::commands::folders::ConversationWorktreeSpec::BranchOff { branch, base: None },
        )
        .await
        .map_err(|e| {
            let detail = e
                .detail
                .as_deref()
                .map(|d| format!(" ({d})"))
                .unwrap_or_default();
            format!(
                "Could not open a worktree for project \"{}\": {}{detail}. Nothing was started. \
                 Fix it, or omit `worktree` to work in the project folder itself without \
                 switching its branch.",
                project.name, e.message
            )
        })?;
        crate::commands::folders::emit_folder_upsert(emitter, created.folder.clone());
        (folder, project) = resolve_project(&db.conn, &created.folder.path).await?;
        worktree_path = Some(folder.path.clone());
    }

    // 先起连接再建会话行（和自动化一样）：起不来就什么都不留。
    let conn_id = launcher
        .spawn(agent, &folder.path, model.as_deref())
        .await?;
    let conversation_id = match crate::commands::conversations::create_conversation_core(
        &db.conn,
        folder.id,
        agent,
        title.clone(),
    )
    .await
    {
        Ok(id) => id,
        Err(e) => {
            launcher.abandon(&conn_id, None).await;
            return Err(format!("Could not create the session: {e}"));
        }
    };
    // 给了标题就当成用户起的名字：在任何广播之前锁住，自动标题不会再改它。
    if title.is_some() {
        if let Err(e) = conversation_service::lock_title(&db.conn, conversation_id).await {
            tracing::warn!(conversation_id, "[dispatcher] lock title: {e}");
        }
    }
    if let Some(model) = model.as_deref() {
        if let Err(e) =
            conversation_service::seed_model_if_empty(&db.conn, conversation_id, model).await
        {
            tracing::warn!(conversation_id, "[dispatcher] seed model: {e}");
        }
    }
    // 「调度」标签打不上只记警告，不耽误会话本身。
    match ensure_dispatch_tag(db, emitter).await {
        Ok(tag_id) => {
            if let Err(e) = conversation_tag_service::update_conversation_tags(
                &db.conn,
                conversation_id,
                &[tag_id],
                &[],
            )
            .await
            {
                tracing::warn!(conversation_id, "[dispatcher] tag the session: {e}");
            }
        }
        Err(e) => tracing::warn!(conversation_id, "[dispatcher] dispatch tag: {e}"),
    }
    let matter_note = dispatch_matter::place(
        &db.conn,
        conversation_id,
        params.turn.as_ref(),
        &params.matter,
    )
    .await;
    // 标签打好、归好以后再广播，侧栏第一次看到它时就带着「调度」。
    launcher.announce(folder.id, conversation_id).await;

    let text = dispatched_text(prompt, true);
    let mut conn_id = conn_id;
    let mut retried = false;
    loop {
        match launcher
            .send(&conn_id, folder.id, conversation_id, text.clone())
            .await
        {
            Err(e) => {
                launcher.abandon(&conn_id, Some(conversation_id)).await;
                return Err(format!(
                    "Session {conversation_id} was created but its first message could not be sent: {e}"
                ));
            }
            Ok(FirstTurn::Started) => break,
            Ok(FirstTurn::TimedOut) => {
                // 连接还在、消息还排在通道里，没有丢：照常回会话，它开起来就会跑。
                tracing::warn!(
                    conversation_id,
                    "[dispatcher] the first message is still waiting for the agent's session"
                );
                break;
            }
            // 连接在拿到会话之前就没了，消息跟着丢了。这类失败多半是偶发的（智能体
            // 起来时被打断）：换一条新连接重发一次，还不行就如实告诉调度员。
            Ok(FirstTurn::NotStarted(reason)) => {
                let reason = reason.unwrap_or_else(|| "no error was reported".to_string());
                tracing::warn!(
                    conversation_id,
                    retried,
                    "[dispatcher] the agent's connection ended before the first message reached it: {reason}"
                );
                if retried {
                    launcher.abandon(&conn_id, Some(conversation_id)).await;
                    return Err(format!(
                        "Session {conversation_id} was created, but its first message never reached \
                         the agent: the agent's connection ended before its session started, twice \
                         ({reason}). Nothing is running in it. Try `start_session` again, or \
                         `send_to_session` to session {conversation_id}."
                    ));
                }
                retried = true;
                launcher.abandon(&conn_id, None).await;
                conn_id = match launcher.spawn(agent, &folder.path, model.as_deref()).await {
                    Ok(id) => id,
                    Err(e) => {
                        launcher.abandon(&conn_id, Some(conversation_id)).await;
                        return Err(format!(
                            "Session {conversation_id} was created, but its first message never \
                             reached the agent ({reason}), and the agent could not be started \
                             again: {e}"
                        ));
                    }
                };
            }
        }
    }
    // 第一条已经带着那句交代，之后再发话不重复加。
    if let Err(e) = dispatch_watch_service::claim_ask_note(&db.conn, conversation_id).await {
        tracing::warn!(conversation_id, "[dispatcher] record the ask note: {e}");
    }
    let agent_type = serde_json::to_value(agent)
        .ok()
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_default();
    // #2111：建会话时测到的分支，汇报里写明会话在哪个分支上。
    let branch = conversation_service::get_by_id(&db.conn, conversation_id)
        .await
        .ok()
        .and_then(|row| row.git_branch);
    Ok(StartedSession {
        session_id: conversation_id,
        link: format!("{SESSION_LINK_PREFIX}{conversation_id}"),
        title,
        project,
        agent_type,
        branch,
        worktree_path,
        matter_note,
    })
}

/// 调度员发给会话的一条话：开头写明是调度员发的；`with_ask_note` 时后面另起一段带上
/// [`ASK_NOTE`]。
pub(crate) fn dispatched_text(text: &str, with_ask_note: bool) -> String {
    if with_ask_note {
        format!("{FROM_DISPATCHER}\n{text}\n\n{ASK_NOTE}")
    } else {
        format!("{FROM_DISPATCHER}\n{text}")
    }
}

/// 去掉 [`dispatched_text`] 加在后面的那一段，拿这条话起标题时用。别的话原样还回去。
pub(crate) fn without_ask_note(text: &str) -> &str {
    text.trim_end()
        .strip_suffix(ASK_NOTE)
        .filter(|rest| rest.trim_start().starts_with(FROM_DISPATCHER))
        .map_or(text, str::trim_end)
}

/// #2111：`start_session` 要工作树又没给分支名时用的新分支：`dispatch/` 加一段
/// 随机的短串，几个会话同时开也不会撞名。
fn default_dispatch_branch() -> String {
    let id = uuid::Uuid::new_v4().simple().to_string();
    format!("dispatch/{}", &id[..8])
}

/// `start_session` 回给调度员的话：开了哪个会话、链接，和它在哪个分支、哪个工作树
/// （#2111：汇报时要写明）。
fn start_answer_text(started: &StartedSession) -> String {
    let mut text = format!(
        "Started session {} in project \"{}\": {}.",
        started.session_id, started.project.name, started.link
    );
    match (&started.worktree_path, &started.branch) {
        (Some(path), Some(branch)) => text.push_str(&format!(
            " It works in its own worktree `{path}` on the new branch `{branch}`; the project \
             folder stays on its own branch."
        )),
        (Some(path), None) => text.push_str(&format!(" It works in its own worktree `{path}`.")),
        (None, Some(branch)) => text.push_str(&format!(
            " It works in the project folder itself, on branch `{branch}`."
        )),
        (None, None) => {}
    }
    text.push_str(
        " Tell the user which session you started, with this link, and which branch and \
         worktree it works in.",
    );
    text.push_str(started.matter_note.as_deref().unwrap_or_default());
    text
}

/// 空白当没给。
fn non_blank(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|v| !v.is_empty())
}

/// agent 的线上名字（`claude_code`、`codex` ……）。
fn parse_agent(raw: &str) -> Option<AgentType> {
    serde_json::from_value(Value::String(raw.to_string())).ok()
}

/// 「调度」标签的编号：`app_metadata` 里记着、标签还在就用它（用户改过名字和颜色
/// 也不动）；不在就建一个全局标签并记下。已经有一个同名的全局标签（比如用户自己
/// 建过）时认它。
pub async fn ensure_dispatch_tag(db: &AppDatabase, emitter: &EventEmitter) -> Result<i32, String> {
    let conn = &db.conn;
    let tags = conversation_tag_service::list_tags(conn)
        .await
        .map_err(|e| format!("read tags: {e}"))?;
    let recorded = app_metadata_service::get_value(conn, DISPATCH_TAG_KEY)
        .await
        .map_err(|e| format!("read {DISPATCH_TAG_KEY}: {e}"))?
        .and_then(|raw| raw.trim().parse::<i32>().ok());
    if let Some(id) = recorded.filter(|id| tags.iter().any(|t| t.id == *id)) {
        return Ok(id);
    }
    let id = match conversation_tag_service::create_tag(
        conn,
        None,
        DISPATCH_TAG_NAME,
        DISPATCH_TAG_COLOR,
    )
    .await
    {
        Ok(tag) => {
            let id = tag.id;
            emit_event(
                emitter,
                crate::web::event_bridge::CONVERSATION_TAG_CHANGED_EVENT,
                ConversationTagChange::Upsert { tag },
            );
            id
        }
        Err(conversation_tag_service::TagError::DuplicateName(_)) => tags
            .iter()
            .find(|t| {
                t.folder_id.is_none() && t.name.to_lowercase() == DISPATCH_TAG_NAME.to_lowercase()
            })
            .map(|t| t.id)
            .ok_or_else(|| {
                format!("a tag named {DISPATCH_TAG_NAME} exists but could not be found")
            })?,
        Err(e) => return Err(format!("create the {DISPATCH_TAG_NAME} tag: {e}")),
    };
    app_metadata_service::upsert_value(conn, DISPATCH_TAG_KEY, &id.to_string())
        .await
        .map_err(|e| format!("record {DISPATCH_TAG_KEY}: {e}"))?;
    Ok(id)
}

// -------- 巡检名单和 watch_sessions（#1910） ---------------------------------

/// `watch_sessions` 的 `add`、`remove`（#1993 加的 `handback` 也一样）每个最多这么多个会话编号。
pub const WATCH_MAX_SESSIONS: usize = 50;

/// 巡检名单上的一个会话（`watch_sessions` 返回的，`live` 和 `list_sessions` 同一结构）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct WatchedSession {
    pub session_id: i32,
    pub title: Option<String>,
    pub link: String,
    pub live: crate::acp::session_info::SessionLive,
    /// #1993：用户亲自接手这个会话有几分钟了（后端这时挡住调度员发话）；没在接手不出现。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_took_over_minutes_ago: Option<i64>,
}

/// `watch_sessions` 没处理的一个编号和原因。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct WatchRefusal {
    pub session_id: i32,
    pub reason: String,
}

/// `watch_sessions` 的结果：这次加进、移出的（已经在或本来就不在的也算处理过），
/// 拒绝的，和改完以后的整个名单。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct WatchOutcome {
    pub added: Vec<i32>,
    pub removed: Vec<i32>,
    /// #1993：这次交还的（没在接手的也算处理过）。
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub handed_back: Vec<i32>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub refused: Vec<WatchRefusal>,
    pub sessions: Vec<WatchedSession>,
}

/// `app_metadata` 里记着的「调度」标签编号；没记过、记坏了是 `None`。不建标签。
async fn recorded_dispatch_tag(conn: &DatabaseConnection) -> Result<Option<i32>, String> {
    dispatch_watch_service::recorded_tag(conn)
        .await
        .map_err(|e| format!("read {DISPATCH_TAG_KEY}: {e}"))
}

/// 巡检名单：带「调度」标签的、没删除的普通会话（`kind = regular`、不是子会话），移出去的
/// （`dispatch_watch_service` 记着）不算，调度员文件夹里的对话就算被手动打了标签也不算。
/// 从小到大，不按条数截断。
pub async fn watched_session_ids(conn: &DatabaseConnection) -> Result<Vec<i32>, String> {
    use crate::db::entities::conversation::{self as conv_entity, ConversationKind};
    let Some(tag_id) = recorded_dispatch_tag(conn).await? else {
        return Ok(Vec::new());
    };
    let let_go = dispatch_watch_service::let_go_ids(conn)
        .await
        .map_err(|e| format!("read the watch list: {e}"))?;
    let mut ids = conversation_tag_service::conversation_ids_with_tag(conn, tag_id)
        .await
        .map_err(|e| format!("read the watch list: {e}"))?;
    ids.retain(|id| !let_go.contains(id));
    if ids.is_empty() {
        return Ok(ids);
    }
    let rows = conv_entity::Entity::find()
        .filter(conv_entity::Column::Id.is_in(ids))
        .filter(conv_entity::Column::DeletedAt.is_null())
        .all(conn)
        .await
        .map_err(|e| format!("read the watch list: {e}"))?;
    // 调度员、头脑风暴文件夹里的对话不在名单里。
    let dispatcher_folders: std::collections::HashSet<i32> = folder::Entity::find()
        .filter(folder::Column::Kind.is_in(FolderKind::HIDDEN_SPECIAL))
        .all(conn)
        .await
        .map_err(|e| format!("read the watch list: {e}"))?
        .into_iter()
        .map(|f| f.id)
        .collect();
    let mut out: Vec<i32> = rows
        .into_iter()
        .filter(|r| {
            r.kind == ConversationKind::Regular
                && r.parent_id.is_none()
                && !dispatcher_folders.contains(&r.folder_id)
        })
        .map(|r| r.id)
        .collect();
    out.sort_unstable();
    Ok(out)
}

/// 会话 `id` 能不能进出巡检名单；不能时是给调度员看的原因。
async fn watch_refusal(conn: &DatabaseConnection, caller: i32, id: i32) -> Option<String> {
    use crate::db::entities::conversation::{self as conv_entity, ConversationKind};
    if id == caller {
        return Some("it is your own conversation".to_string());
    }
    let row = match conv_entity::Entity::find_by_id(id)
        .filter(conv_entity::Column::DeletedAt.is_null())
        .one(conn)
        .await
    {
        Ok(Some(row)) => row,
        Ok(None) => return Some("it does not exist or was deleted".to_string()),
        Err(e) => return Some(format!("could not read it: {e}")),
    };
    match folder::Entity::find_by_id(row.folder_id).one(conn).await {
        Ok(Some(f)) if f.kind == FolderKind::Dispatcher => {
            return Some("it is a dispatcher conversation".to_string());
        }
        Ok(Some(f)) if f.kind == FolderKind::Brainstorm => {
            return Some("it is a brainstorm conversation".to_string());
        }
        _ => {}
    }
    if row.parent_id.is_some() || row.kind == ConversationKind::Delegate {
        return Some("it is a delegated sub-session; watch its parent session instead".to_string());
    }
    if row.kind != ConversationKind::Regular {
        return Some("it is not an ordinary session".to_string());
    }
    None
}

/// 开始盯这个会话：打上「调度」标签（已经有就不动）并广播给侧栏。移出过名单的（标签还在）
/// 从这里重新盯上。
pub async fn tag_for_watch(
    db: &AppDatabase,
    emitter: &EventEmitter,
    conversation_id: i32,
) -> Result<(), String> {
    let tag_id = ensure_dispatch_tag(db, emitter).await?;
    let row = conversation_service::get_by_id(&db.conn, conversation_id)
        .await
        .map_err(|e| format!("read session {conversation_id}: {e}"))?;
    if !row.tag_ids.contains(&tag_id) {
        crate::commands::conversation_tags::update_conversation_tags_core(
            emitter,
            db,
            conversation_id,
            vec![tag_id],
            Vec::new(),
        )
        .await
        .map_err(|e| e.message)?;
    }
    dispatch_watch_service::start_watching(&db.conn, conversation_id)
        .await
        .map_err(|e| format!("watch session {conversation_id}: {e}"))
}

/// 不再盯这个会话。「调度」标签留着：它还是派出去的活。没带标签的本来就没盯，不用记。
async fn stop_watching_session(db: &AppDatabase, conversation_id: i32) -> Result<(), String> {
    let failed = |e: String| format!("stop watching session {conversation_id}: {e}");
    if !dispatch_watch_service::is_dispatched(&db.conn, conversation_id)
        .await
        .map_err(|e| failed(e.to_string()))?
    {
        return Ok(());
    }
    dispatch_watch_service::stop_watching(&db.conn, conversation_id)
        .await
        .map_err(|e| failed(e.to_string()))
}

/// #1993：`watch_sessions` 除了读实时状态（`live`），还要交还会话、读「用户亲自接手」。
/// 生产上是 `DispatchSessions`；默认什么都不做（测试里只关心实时状态的桩）。
#[async_trait]
pub trait WatchListSource: crate::acp::session_info::LiveSessionSource {
    /// 交还这些会话：清掉「用户亲自接手」，之后马上可以发话。
    fn hand_back(&self, _ids: &[i32]) {}
    /// 用户亲自接手这个会话有几分钟了；没在接手是 `None`。
    async fn user_took_over_minutes_ago(&self, _session_id: i32) -> Option<i64> {
        None
    }
}

/// `watch_sessions`：`add` 打标签并开始盯、`remove` 只是不再盯（「调度」标签留着），
/// 都没给时只列名单。#1993：`handback` 交还用户亲自接手的会话（不改名单）。`caller` 是调度员自己的对话。
pub async fn watch_sessions_core(
    db: &AppDatabase,
    emitter: &EventEmitter,
    caller: i32,
    add: &[i32],
    remove: &[i32],
    handback: &[i32],
    live: &dyn WatchListSource,
) -> Result<WatchOutcome, String> {
    for (key, ids) in [("add", add), ("remove", remove), ("handback", handback)] {
        if ids.len() > WATCH_MAX_SESSIONS {
            return Err(format!(
                "`{key}` takes at most {WATCH_MAX_SESSIONS} session ids"
            ));
        }
    }
    if let Some(both) = add.iter().find(|id| remove.contains(id)) {
        return Err(format!(
            "Session {both} is in both `add` and `remove`; name it in only one of them"
        ));
    }
    let mut added = Vec::new();
    let mut removed = Vec::new();
    let mut refused = Vec::new();
    for (adding, ids) in [(false, remove), (true, add)] {
        let mut seen = Vec::new();
        for &id in ids {
            if seen.contains(&id) {
                continue;
            }
            seen.push(id);
            if let Some(reason) = watch_refusal(&db.conn, caller, id).await {
                refused.push(WatchRefusal {
                    session_id: id,
                    reason,
                });
                continue;
            }
            let done = if adding {
                tag_for_watch(db, emitter, id).await
            } else {
                stop_watching_session(db, id).await
            };
            match (done, adding) {
                (Ok(()), true) => added.push(id),
                (Ok(()), false) => removed.push(id),
                (Err(reason), _) => refused.push(WatchRefusal {
                    session_id: id,
                    reason,
                }),
            }
        }
    }
    // #1993：交还：能进名单的会话才收（规则和 `add` / `remove` 一样），不改名单。
    let mut handed_back = Vec::new();
    let mut seen = Vec::new();
    for &id in handback {
        if seen.contains(&id) {
            continue;
        }
        seen.push(id);
        if let Some(reason) = watch_refusal(&db.conn, caller, id).await {
            refused.push(WatchRefusal {
                session_id: id,
                reason,
            });
            continue;
        }
        handed_back.push(id);
    }
    if !handed_back.is_empty() {
        live.hand_back(&handed_back);
    }
    let sessions = watched_sessions(&db.conn, live).await?;
    Ok(WatchOutcome {
        added,
        removed,
        handed_back,
        refused,
        sessions,
    })
}

/// 巡检名单上的会话，带标题、链接和 `live`（和 `list_sessions` 同一算法，等人含子会话
/// 往上传的）。
async fn watched_sessions(
    conn: &DatabaseConnection,
    live: &dyn WatchListSource,
) -> Result<Vec<WatchedSession>, String> {
    use crate::acp::session_info::{LiveSnapshot, SessionLive};
    let ids = watched_session_ids(conn).await?;
    let mut rows = Vec::with_capacity(ids.len());
    for id in ids {
        if let Ok(row) = conversation_service::get_by_id(conn, id).await {
            rows.push(row);
        }
    }
    let LiveSnapshot {
        awaiting,
        running,
        background,
    } = live.snapshot().await;
    crate::acp::awaiting::fill_list_awaiting_from(awaiting, conn, &mut rows).await;
    let mut took_over = Vec::with_capacity(rows.len());
    for row in &rows {
        took_over.push(live.user_took_over_minutes_ago(row.id).await);
    }
    Ok(rows
        .into_iter()
        .zip(took_over)
        .map(|(row, user_took_over_minutes_ago)| WatchedSession {
            session_id: row.id,
            title: row
                .title
                .as_deref()
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(|t| t.chars().take(MAX_TITLE_CHARS).collect()),
            link: format!("{SESSION_LINK_PREFIX}{}", row.id),
            live: SessionLive::classify(
                row.awaiting.as_ref(),
                running.contains(&row.id),
                background.contains(&row.id),
            ),
            user_took_over_minutes_ago,
        })
        .collect())
}

// -------- get_project_memory -------------------------------------------------

/// 读出来的一个文件。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct MemoryFile {
    pub name: String,
    pub path: String,
    pub content: String,
    pub truncated: bool,
}

/// 一个目录里的文件名。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct MemoryListing {
    pub path: String,
    pub files: Vec<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

/// Claude Code 给这个项目路径记的自动记忆。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ClaudeMemory {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub index: Option<MemoryFile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<MemoryListing>,
}

/// `get_project_memory` 的结果。没有的项不出现。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ProjectMemory {
    pub project: DispatchProject,
    /// 项目根目录的 `CLAUDE.md`、`AGENTS.md`、`COWORK.md` 和 `.cowork/handoff.md`。
    pub files: Vec<MemoryFile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub journal: Option<MemoryListing>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub claude_memory: Option<ClaudeMemory>,
    pub note: String,
}

/// 只读：`project` 的说明和记忆文件（见模块说明）。`claude_config_dir` 是 Claude
/// Code 的配置目录，`None` 时不看 Claude 的自动记忆。
pub async fn project_memory_core(
    conn: &DatabaseConnection,
    project: &str,
    claude_config_dir: Option<&Path>,
) -> Result<ProjectMemory, String> {
    let (folder, project) = resolve_project(conn, project).await?;
    let root = PathBuf::from(&folder.path);
    let claude_config_dir = claude_config_dir.map(Path::to_path_buf);
    // 只读这几处固定位置，读之前规范化，确认还在项目目录（或 Claude 配置目录）里面。
    let read = tokio::task::spawn_blocking(move || {
        let mut files = Vec::new();
        let mut journal = None;
        if let Ok(inside) = std::fs::canonicalize(&root) {
            for name in PROJECT_RULE_FILES
                .iter()
                .copied()
                .chain([".cowork/handoff.md"])
            {
                if let Some(file) = read_inside(&root.join(name), &inside, name) {
                    files.push(file);
                }
            }
            journal = list_inside(
                &root.join(".cowork/journal"),
                &inside,
                JOURNAL_MAX_FILES,
                true,
                None,
            );
        }
        let claude_memory = claude_config_dir.and_then(|dir| {
            let inside = std::fs::canonicalize(&dir).ok()?;
            let memory_dir = dir
                .join("projects")
                .join(claude_project_dir_name(&root.to_string_lossy()))
                .join("memory");
            let index = read_inside(&memory_dir.join("MEMORY.md"), &inside, "MEMORY.md");
            let files = list_inside(
                &memory_dir,
                &inside,
                CLAUDE_MEMORY_MAX_FILES,
                false,
                Some("MEMORY.md"),
            );
            (index.is_some() || files.is_some()).then_some(ClaudeMemory { index, files })
        });
        (files, journal, claude_memory)
    })
    .await
    .map_err(|e| format!("Could not read the project's files: {e}"))?;
    let (files, journal, claude_memory) = read;
    Ok(ProjectMemory {
        project,
        files,
        journal,
        claude_memory,
        note: MEMORY_READ_HINT.to_string(),
    })
}

/// `path` 规范化以后还在 `inside` 里面、是个普通文件时，读出最多 [`MEMORY_MAX_CHARS`]
/// 个字符。不在、读不了的当没有。
fn read_inside(path: &Path, inside: &Path, name: &str) -> Option<MemoryFile> {
    use std::io::Read as _;
    let real = std::fs::canonicalize(path).ok()?;
    if !real.starts_with(inside) || !real.is_file() {
        return None;
    }
    let file = std::fs::File::open(&real).ok()?;
    let size = file.metadata().ok()?.len();
    // 一个字符在 UTF-8 里最多 4 个字节：读这么多一定够判断超没超。
    let limit = (MEMORY_MAX_CHARS * 4) as u64;
    let mut bytes = Vec::new();
    file.take(limit).read_to_end(&mut bytes).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    let mut truncated = size > bytes.len() as u64;
    let content = if text.chars().count() > MEMORY_MAX_CHARS {
        truncated = true;
        text.chars().take(MEMORY_MAX_CHARS).collect()
    } else {
        text.into_owned()
    };
    Some(MemoryFile {
        name: name.to_string(),
        path: path.to_string_lossy().into_owned(),
        content,
        truncated,
    })
}

/// 目录 `dir` 规范化以后还在 `inside` 里面时，列出里面的普通文件名（不列子目录和
/// 符号链接），最多 `max` 个。`newest_first` 为真时按修改时间新的在前，否则按名字。
/// 一个文件都没有时当没有。
fn list_inside(
    dir: &Path,
    inside: &Path,
    max: usize,
    newest_first: bool,
    skip: Option<&str>,
) -> Option<MemoryListing> {
    let real = std::fs::canonicalize(dir).ok()?;
    if !real.starts_with(inside) || !real.is_dir() {
        return None;
    }
    let mut entries: Vec<(std::time::SystemTime, String)> = std::fs::read_dir(&real)
        .ok()?
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if skip == Some(name.as_str()) {
                return None;
            }
            let modified = e
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(std::time::UNIX_EPOCH);
            Some((modified, name))
        })
        .collect();
    if entries.is_empty() {
        return None;
    }
    if newest_first {
        entries.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)));
    } else {
        entries.sort_by(|a, b| a.1.cmp(&b.1));
    }
    let truncated = entries.len() > max;
    Some(MemoryListing {
        path: dir.to_string_lossy().into_owned(),
        files: entries
            .into_iter()
            .take(max)
            .map(|(_, name)| name)
            .collect(),
        truncated,
    })
}

/// Claude Code 给一个项目路径起的目录名：除了字母和数字，每个字符都换成 `-`。
pub fn claude_project_dir_name(path: &str) -> String {
    path.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::entities::conversation::{self as conv_entity, ConversationKind};

    /// #2705：排队成功的回执写明 `queue_id` 是内部编号，不要告诉用户。
    #[test]
    fn the_queued_receipt_says_the_queue_id_is_internal() {
        use crate::commands::dispatch_send::{SendOutcome, SendResult};
        let text = send_answer_text(&SendOutcome {
            session_id: 7,
            link: "codeg://conversation/7".to_string(),
            result: SendResult::Queued,
            queue_id: Some("q7-abc-1".to_string()),
            resumed: false,
        });
        assert!(text.contains("q7-abc-1"), "{text}");
        assert!(text.contains("internal"), "{text}");
        assert!(text.contains("never show it to the user"), "{text}");
    }
    use crate::db::entities::folder as folder_entity;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use sea_orm::{ActiveModelTrait, IntoActiveModel, Set};
    use serde_json::json;
    use tokio::sync::Mutex;

    /// 记下每一步的桩。`fail_send` 为真时第一条消息发不出去；前 `lost_sends` 次
    /// 发出去了，但连接在拿到会话之前就没了（消息没送到）。
    #[derive(Default)]
    struct StubLauncher {
        spawns: Mutex<Vec<(AgentType, String, Option<String>)>>,
        sends: Mutex<Vec<(String, i32, i32, String)>>,
        announced: Mutex<Vec<(i32, i32)>>,
        abandoned: Mutex<Vec<(String, Option<i32>)>>,
        fail_send: bool,
        lost_sends: usize,
    }

    #[async_trait]
    impl SessionLauncher for StubLauncher {
        async fn spawn(
            &self,
            agent: AgentType,
            working_dir: &str,
            model: Option<&str>,
        ) -> Result<String, String> {
            let mut spawns = self.spawns.lock().await;
            spawns.push((agent, working_dir.to_string(), model.map(String::from)));
            Ok(format!("conn-{}", spawns.len()))
        }
        async fn announce(&self, folder_id: i32, conversation_id: i32) {
            self.announced
                .lock()
                .await
                .push((folder_id, conversation_id));
        }
        async fn send(
            &self,
            conn_id: &str,
            folder_id: i32,
            conversation_id: i32,
            text: String,
        ) -> Result<FirstTurn, String> {
            let mut sends = self.sends.lock().await;
            sends.push((conn_id.to_string(), folder_id, conversation_id, text));
            if self.fail_send {
                return Err("agent went away".to_string());
            }
            // 前 `lost_sends` 次：连接在拿到会话前没了。
            if sends.len() <= self.lost_sends {
                return Ok(FirstTurn::NotStarted(Some(
                    "process exited with code 143".to_string(),
                )));
            }
            Ok(FirstTurn::Started)
        }
        async fn abandon(&self, conn_id: &str, conversation_id: Option<i32>) {
            self.abandoned
                .lock()
                .await
                .push((conn_id.to_string(), conversation_id));
        }
    }

    async fn set_folder(
        db: &AppDatabase,
        id: i32,
        edit: impl FnOnce(&mut folder_entity::ActiveModel),
    ) {
        let row = folder_entity::Entity::find_by_id(id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        let mut am = row.into_active_model();
        edit(&mut am);
        am.update(&db.conn).await.unwrap();
    }

    fn params(project: &str, prompt: &str) -> StartSessionParams {
        StartSessionParams {
            project: project.to_string(),
            prompt: prompt.to_string(),
            ..Default::default()
        }
    }

    /// 完成标准 6：普通会话、不是子会话、带「调度」标签、标题锁住，第一条消息
    /// 开头加「〔来自调度员〕」，开在项目原来的文件夹里。
    #[tokio::test]
    async fn start_session_opens_a_regular_tagged_session_with_a_locked_title() {
        let db = fresh_in_memory_db().await;
        let folder_id = seed_folder(&db, "/tmp/proj-alpha").await;
        let launcher = StubLauncher::default();
        let started = start_session_core(
            &db,
            &EventEmitter::Noop,
            &launcher,
            StartSessionParams {
                project: "PROJ-ALPHA".to_string(),
                prompt: "修一下登录页".to_string(),
                agent_type: Some("codex".to_string()),
                model: Some("gpt-5.5".to_string()),
                title: Some("登录页修复".to_string()),
                ..Default::default()
            },
        )
        .await
        .expect("start");

        let row = conversation_service::get_by_id(&db.conn, started.session_id)
            .await
            .unwrap();
        assert_eq!(row.kind, ConversationKind::Regular);
        assert_eq!(row.parent_id, None);
        assert_eq!(row.folder_id, folder_id);
        assert_eq!(row.agent_type, AgentType::Codex);
        assert_eq!(row.title.as_deref(), Some("登录页修复"));
        assert!(row.title_locked, "a given title is a user-given name");
        assert_eq!(row.model.as_deref(), Some("gpt-5.5"));

        let tag_id: i32 = app_metadata_service::get_value(&db.conn, DISPATCH_TAG_KEY)
            .await
            .unwrap()
            .expect("tag id recorded")
            .parse()
            .unwrap();
        assert_eq!(row.tag_ids, vec![tag_id]);
        let tags = conversation_tag_service::list_tags(&db.conn).await.unwrap();
        let tag = tags.iter().find(|t| t.id == tag_id).unwrap();
        assert_eq!(tag.name, DISPATCH_TAG_NAME);
        assert_eq!(tag.folder_id, None, "the tag is global");

        assert_eq!(
            started.link,
            format!("codeg://session/{}", started.session_id)
        );
        assert_eq!(started.title.as_deref(), Some("登录页修复"));
        assert_eq!(started.project.folder_id, folder_id);
        assert_eq!(started.project.path, "/tmp/proj-alpha");

        let spawns = launcher.spawns.lock().await;
        assert_eq!(
            *spawns,
            vec![(
                AgentType::Codex,
                "/tmp/proj-alpha".to_string(),
                Some("gpt-5.5".to_string())
            )]
        );
        let sends = launcher.sends.lock().await;
        assert_eq!(sends.len(), 1);
        assert_eq!(sends[0].0, "conn-1");
        assert_eq!((sends[0].1, sends[0].2), (folder_id, started.session_id));
        assert_eq!(
            sends[0].3,
            format!("{FROM_DISPATCHER}\n修一下登录页\n\n{ASK_NOTE}")
        );
        assert_eq!(
            *launcher.announced.lock().await,
            vec![(folder_id, started.session_id)]
        );
        // 第一条已经交代过，之后 `send_to_session` 不再重复。
        assert!(
            !dispatch_watch_service::claim_ask_note(&db.conn, started.session_id)
                .await
                .unwrap()
        );
    }

    /// 系统加的那句以它的标记开头（页面按它分出来）；拿派出去的话起标题时去掉那句，
    /// 用户自己写的话一个字不动。
    #[test]
    fn the_ask_note_is_marked_and_stays_out_of_titles() {
        assert!(ASK_NOTE.starts_with(ASK_NOTE_MARK));
        for point in ["用户定", "提问工具", "没有提问工具", "最后一段"] {
            assert!(ASK_NOTE.contains(point), "ask note must mention `{point}`");
        }
        let sent = dispatched_text("修一下登录页", true);
        assert_eq!(
            without_ask_note(&sent),
            dispatched_text("修一下登录页", false)
        );
        assert_eq!(
            crate::parsers::title_from_user_text(&sent),
            dispatched_text("修一下登录页", false)
        );
        let typed = format!("这句是什么意思：{ASK_NOTE}");
        assert_eq!(without_ask_note(&typed), typed);
        assert_eq!(without_ask_note("修一下 "), "修一下 ");
    }

    fn git(dir: &std::path::Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
            .args(args)
            .current_dir(dir)
            .output()
            .expect("run git");
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// #2111：`worktree: true` 时会话开在新的工作树里（新分支），项目目录还在
    /// 原来的分支上；结果写明分支和工作树路径，会话行记的是工作树的分支。
    #[tokio::test]
    async fn start_session_with_worktree_leaves_the_project_on_its_branch() {
        let db = fresh_in_memory_db().await;
        let tmp = tempfile::tempdir().expect("tempdir");
        let repo = tmp.path().join("demo-wt");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "init"]);
        let folder_id = seed_folder(&db, repo.to_str().unwrap()).await;
        let wt_root = tempfile::tempdir().expect("tempdir");
        let settings = crate::models::work_task::WorkTaskFolderSettings {
            worktree_root: Some(wt_root.path().to_str().unwrap().to_string()),
            ..Default::default()
        };
        crate::db::service::work_task_service::settings_set(&db.conn, folder_id, &settings)
            .await
            .unwrap();

        let launcher = StubLauncher::default();
        let started = start_session_core(
            &db,
            &EventEmitter::Noop,
            &launcher,
            StartSessionParams {
                worktree: true,
                branch: Some("aiqa/flow-k".to_string()),
                ..params("demo-wt", "建个文件并提交")
            },
        )
        .await
        .expect("start");

        let wt_path = started.worktree_path.clone().expect("worktree path");
        assert!(
            std::path::Path::new(&wt_path).starts_with(wt_root.path()),
            "{wt_path}"
        );
        assert_eq!(started.branch.as_deref(), Some("aiqa/flow-k"));
        assert_eq!(git(&repo, &["rev-parse", "--abbrev-ref", "HEAD"]), "main");
        assert_eq!(
            git(
                std::path::Path::new(&wt_path),
                &["rev-parse", "--abbrev-ref", "HEAD"]
            ),
            "aiqa/flow-k"
        );
        assert_eq!(launcher.spawns.lock().await[0].1, wt_path);
        let row = conversation_service::get_by_id(&db.conn, started.session_id)
            .await
            .unwrap();
        assert_ne!(row.folder_id, folder_id, "opened in the worktree folder");
        assert_eq!(row.git_branch.as_deref(), Some("aiqa/flow-k"));
        assert_eq!(started.project.path, wt_path);
    }

    /// #2111：没给 `branch` 时起一个 `dispatch/` 开头的新分支；不是 git 仓库的
    /// 项目要 `worktree` 时拒绝，什么都不起。不要工作树时结果里写项目当前的分支。
    #[tokio::test]
    async fn start_session_worktree_defaults_and_refusals() {
        let db = fresh_in_memory_db().await;
        let tmp = tempfile::tempdir().expect("tempdir");
        let repo = tmp.path().join("demo-auto");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "init"]);
        let folder_id = seed_folder(&db, repo.to_str().unwrap()).await;
        let wt_root = tempfile::tempdir().expect("tempdir");
        let settings = crate::models::work_task::WorkTaskFolderSettings {
            worktree_root: Some(wt_root.path().to_str().unwrap().to_string()),
            ..Default::default()
        };
        crate::db::service::work_task_service::settings_set(&db.conn, folder_id, &settings)
            .await
            .unwrap();
        let launcher = StubLauncher::default();
        let started = start_session_core(
            &db,
            &EventEmitter::Noop,
            &launcher,
            StartSessionParams {
                worktree: true,
                ..params("demo-auto", "改代码")
            },
        )
        .await
        .expect("start");
        let branch = started.branch.clone().expect("branch");
        assert!(branch.starts_with("dispatch/"), "{branch}");
        assert_eq!(git(&repo, &["rev-parse", "--abbrev-ref", "HEAD"]), "main");

        let plain = start_session_core(
            &db,
            &EventEmitter::Noop,
            &launcher,
            params("demo-auto", "只看看"),
        )
        .await
        .expect("start");
        assert_eq!(plain.branch.as_deref(), Some("main"));
        assert_eq!(plain.worktree_path, None);

        let not_git = tmp.path().join("plain-dir");
        std::fs::create_dir_all(&not_git).unwrap();
        seed_folder(&db, not_git.to_str().unwrap()).await;
        let before = launcher.spawns.lock().await.len();
        let refused = start_session_core(
            &db,
            &EventEmitter::Noop,
            &launcher,
            StartSessionParams {
                worktree: true,
                ..params("plain-dir", "改代码")
            },
        )
        .await
        .expect_err("not a git repo");
        assert!(refused.contains("worktree"), "{refused}");
        assert_eq!(launcher.spawns.lock().await.len(), before);
    }

    /// 没给标题时不锁（自动标题照常补）；没给 agent 时用文件夹的默认 agent。
    #[tokio::test]
    async fn start_session_without_title_or_agent_uses_the_folder_default() {
        let db = fresh_in_memory_db().await;
        let folder_id = seed_folder(&db, "/tmp/proj-beta").await;
        set_folder(&db, folder_id, |am| {
            am.default_agent_type = Set(Some("gemini".to_string()));
        })
        .await;
        let launcher = StubLauncher::default();
        let started = start_session_core(
            &db,
            &EventEmitter::Noop,
            &launcher,
            params("proj-beta", "看看测试"),
        )
        .await
        .expect("start");
        let row = conversation_service::get_by_id(&db.conn, started.session_id)
            .await
            .unwrap();
        assert!(!row.title_locked);
        assert_eq!(row.agent_type, AgentType::Gemini);
        assert_eq!(launcher.spawns.lock().await[0].0, AgentType::Gemini);
        assert_eq!(launcher.spawns.lock().await[0].2, None);
    }

    /// 「调度」标签只建一次；用户改了名字和颜色不覆盖；标签被删了再建一个。
    #[tokio::test]
    async fn dispatch_tag_is_created_once_and_kept_as_the_user_edited_it() {
        let db = fresh_in_memory_db().await;
        seed_folder(&db, "/tmp/proj-gamma").await;
        let launcher = StubLauncher::default();
        let first = start_session_core(
            &db,
            &EventEmitter::Noop,
            &launcher,
            params("proj-gamma", "一"),
        )
        .await
        .unwrap();
        let tag_id = conversation_service::get_by_id(&db.conn, first.session_id)
            .await
            .unwrap()
            .tag_ids[0];
        conversation_tag_service::update_tag(&db.conn, tag_id, Some("派活"), Some("#00ff00"))
            .await
            .unwrap();

        let second = start_session_core(
            &db,
            &EventEmitter::Noop,
            &launcher,
            params("proj-gamma", "二"),
        )
        .await
        .unwrap();
        let row = conversation_service::get_by_id(&db.conn, second.session_id)
            .await
            .unwrap();
        assert_eq!(row.tag_ids, vec![tag_id]);
        let tags = conversation_tag_service::list_tags(&db.conn).await.unwrap();
        assert_eq!(tags.len(), 1);
        assert_eq!(tags[0].name, "派活");
        assert_eq!(tags[0].color, "#00ff00");

        conversation_tag_service::delete_tag(&db.conn, tag_id)
            .await
            .unwrap();
        let third = start_session_core(
            &db,
            &EventEmitter::Noop,
            &launcher,
            params("proj-gamma", "三"),
        )
        .await
        .unwrap();
        let new_tag = conversation_service::get_by_id(&db.conn, third.session_id)
            .await
            .unwrap()
            .tag_ids;
        assert_eq!(new_tag.len(), 1);
        assert_ne!(new_tag[0], tag_id);
        assert_eq!(
            app_metadata_service::get_value(&db.conn, DISPATCH_TAG_KEY)
                .await
                .unwrap(),
            Some(new_tag[0].to_string())
        );
    }

    /// 用户自己建过一个叫「调度」的全局标签、库里还没记编号：认它，不重复建。
    #[tokio::test]
    async fn dispatch_tag_adopts_an_existing_global_tag_of_that_name() {
        let db = fresh_in_memory_db().await;
        seed_folder(&db, "/tmp/proj-delta").await;
        let own =
            conversation_tag_service::create_tag(&db.conn, None, DISPATCH_TAG_NAME, "#123456")
                .await
                .unwrap();
        let launcher = StubLauncher::default();
        let started = start_session_core(
            &db,
            &EventEmitter::Noop,
            &launcher,
            params("proj-delta", "x"),
        )
        .await
        .unwrap();
        let row = conversation_service::get_by_id(&db.conn, started.session_id)
            .await
            .unwrap();
        assert_eq!(row.tag_ids, vec![own.id]);
        assert_eq!(
            conversation_tag_service::list_tags(&db.conn)
                .await
                .unwrap()
                .len(),
            1
        );
    }

    /// 完成标准 6：项目必须正好命中一个；没命中、命中多个都报错并列出候选；
    /// 调度员文件夹和聊天文件夹不算项目；工作树按它自己的名字命中。
    #[tokio::test]
    async fn start_session_project_must_match_exactly_one_folder() {
        let db = fresh_in_memory_db().await;
        let root = seed_folder(&db, "/tmp/a/shop").await;
        let other = seed_folder(&db, "/tmp/b/shop").await;
        let tree = seed_folder(&db, "/tmp/a/shop-wt-fix").await;
        set_folder(&db, tree, |am| am.parent_id = Set(Some(root))).await;
        let solo = seed_folder(&db, "/tmp/solo").await;
        set_folder(&db, solo, |am| am.alias = Set(Some("Billing".to_string()))).await;
        let disp = seed_folder(&db, "/tmp/data/dispatcher").await;
        set_folder(&db, disp, |am| am.kind = Set(FolderKind::Dispatcher)).await;
        let chat = seed_folder(&db, "/tmp/data/chat-x").await;
        set_folder(&db, chat, |am| am.kind = Set(FolderKind::Chat)).await;
        let launcher = StubLauncher::default();
        let start = |project: &'static str| {
            let db = &db;
            let launcher = &launcher;
            async move {
                start_session_core(db, &EventEmitter::Noop, launcher, params(project, "do it"))
                    .await
            }
        };

        let none = start("nowhere").await.unwrap_err();
        assert!(none.contains("No project matches"), "{none}");
        assert!(
            none.contains("/tmp/solo") && none.contains("/tmp/a/shop"),
            "{none}"
        );

        let many = start("shop").await.unwrap_err();
        assert!(many.contains("2 projects match"), "{many}");
        assert!(
            many.contains("/tmp/a/shop") && many.contains("/tmp/b/shop"),
            "{many}"
        );
        assert!(!many.contains("/tmp/solo"), "{many}");

        for hidden in ["dispatcher", "/tmp/data/dispatcher", "chat-x"] {
            assert!(start(hidden).await.is_err(), "{hidden} is not a project");
        }
        assert!(launcher.spawns.lock().await.is_empty(), "nothing started");

        let by_path = start("/tmp/b/shop").await.unwrap();
        assert_eq!(by_path.project.folder_id, other);
        let by_alias = start("billing").await.unwrap();
        assert_eq!(by_alias.project.folder_id, solo);
        let worktree = start("shop-wt-fix").await.unwrap();
        assert_eq!(worktree.project.folder_id, tree);
        assert_eq!(worktree.project.root.as_deref(), Some("shop"));
        assert_eq!(launcher.spawns.lock().await[2].1, "/tmp/a/shop-wt-fix");
    }

    /// `prompt` 必填非空；不认识的 agent 报错；都不碰连接。
    #[tokio::test]
    async fn start_session_rejects_an_empty_prompt_and_an_unknown_agent() {
        let db = fresh_in_memory_db().await;
        seed_folder(&db, "/tmp/proj-eps").await;
        let launcher = StubLauncher::default();
        let empty = start_session_core(
            &db,
            &EventEmitter::Noop,
            &launcher,
            params("proj-eps", "  \n"),
        )
        .await
        .unwrap_err();
        assert!(empty.contains("prompt"), "{empty}");
        let mut bad = params("proj-eps", "hi");
        bad.agent_type = Some("no-such-agent".to_string());
        let unknown = start_session_core(&db, &EventEmitter::Noop, &launcher, bad)
            .await
            .unwrap_err();
        assert!(unknown.contains("no-such-agent"), "{unknown}");
        assert!(launcher.spawns.lock().await.is_empty());
    }

    /// 完成标准 5：已经有好几个会话在跑时照样能开。
    #[tokio::test]
    async fn start_session_is_not_limited_by_running_sessions() {
        let db = fresh_in_memory_db().await;
        let folder_id = seed_folder(&db, "/tmp/proj-busy").await;
        for _ in 0..6 {
            let id = seed_conversation(&db, folder_id, AgentType::ClaudeCode).await;
            let row = conv_entity::Entity::find_by_id(id)
                .one(&db.conn)
                .await
                .unwrap()
                .unwrap();
            let mut am = row.into_active_model();
            am.status = Set(conv_entity::ConversationStatus::InProgress);
            am.update(&db.conn).await.unwrap();
        }
        let launcher = StubLauncher::default();
        for i in 0..4 {
            start_session_core(
                &db,
                &EventEmitter::Noop,
                &launcher,
                params("proj-busy", &format!("job {i}")),
            )
            .await
            .expect("no running-session cap");
        }
        assert_eq!(launcher.sends.lock().await.len(), 4);
    }

    /// 第一条消息发不出去：报错，连接断开、会话收尾（不会一直显示进行中）。
    #[tokio::test]
    async fn start_session_send_failure_abandons_the_session() {
        let db = fresh_in_memory_db().await;
        seed_folder(&db, "/tmp/proj-fail").await;
        let launcher = StubLauncher {
            fail_send: true,
            ..Default::default()
        };
        let error = start_session_core(
            &db,
            &EventEmitter::Noop,
            &launcher,
            params("proj-fail", "hi"),
        )
        .await
        .unwrap_err();
        assert!(error.contains("agent went away"), "{error}");
        let abandoned = launcher.abandoned.lock().await;
        assert_eq!(abandoned.len(), 1);
        assert_eq!(abandoned[0].0, "conn-1");
        assert!(abandoned[0].1.is_some(), "the created row is settled too");
    }

    /// 第一条消息放进了通道，可连接在拿到会话之前就没了（消息跟着丢了）：换一条
    /// 新连接把同一条消息重发到同一个会话，成了就照常回会话。
    #[tokio::test]
    async fn start_session_resends_the_first_message_once_when_the_connection_dies_early() {
        let db = fresh_in_memory_db().await;
        seed_folder(&db, "/tmp/proj-retry").await;
        let launcher = StubLauncher {
            lost_sends: 1,
            ..Default::default()
        };
        let started = start_session_core(
            &db,
            &EventEmitter::Noop,
            &launcher,
            params("proj-retry", "hi"),
        )
        .await
        .expect("the resend reached the agent");

        assert_eq!(launcher.spawns.lock().await.len(), 2, "a fresh connection");
        let sends = launcher.sends.lock().await;
        assert_eq!(sends.len(), 2);
        assert_eq!(sends[0].0, "conn-1");
        assert_eq!(sends[1].0, "conn-2");
        assert_eq!(sends[0].2, started.session_id);
        assert_eq!(sends[1].2, started.session_id, "the same session row");
        assert_eq!(sends[0].3, sends[1].3, "the same message");
        assert_eq!(
            *launcher.abandoned.lock().await,
            vec![("conn-1".to_string(), None)],
            "only the dead connection is dropped; the row is kept"
        );
    }

    /// 重发一次还是没送到：不回会话链接，把原因回给调度员，会话行收尾成已取消。
    #[tokio::test]
    async fn start_session_reports_a_first_message_that_never_reached_the_agent() {
        let db = fresh_in_memory_db().await;
        seed_folder(&db, "/tmp/proj-lost").await;
        let launcher = StubLauncher {
            lost_sends: 2,
            ..Default::default()
        };
        let error = start_session_core(
            &db,
            &EventEmitter::Noop,
            &launcher,
            params("proj-lost", "hi"),
        )
        .await
        .unwrap_err();
        assert!(error.contains("never reached the agent"), "{error}");
        assert!(error.contains("exited with code 143"), "{error}");
        assert_eq!(launcher.spawns.lock().await.len(), 2, "resent only once");
        let abandoned = launcher.abandoned.lock().await;
        assert_eq!(abandoned.len(), 2);
        assert_eq!(abandoned[1].0, "conn-2");
        assert!(abandoned[1].1.is_some(), "the created row is settled too");
        // 那句交代也没送到：以后往这个会话发话时照样要带上。
        let id = abandoned[1].1.unwrap();
        assert!(dispatch_watch_service::claim_ask_note(&db.conn, id)
            .await
            .unwrap());
    }

    // -------- get_project_memory ---------------------------------------------

    fn write(path: &Path, content: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    }

    /// 完成标准 10：有的项带内容和路径，没有的项不出现；Claude 的自动记忆按这个
    /// 项目路径找；返回里写明用自己的读文件工具看全文。
    #[tokio::test]
    async fn project_memory_returns_the_files_that_exist() {
        let db = fresh_in_memory_db().await;
        let proj = tempfile::tempdir().unwrap();
        let path = proj.path().to_string_lossy().to_string();
        let folder_id = seed_folder(&db, &path).await;
        write(&proj.path().join("CLAUDE.md"), "rules here");
        write(&proj.path().join(".cowork/handoff.md"), "handoff");
        let claude = tempfile::tempdir().unwrap();
        let mem_dir = claude
            .path()
            .join("projects")
            .join(claude_project_dir_name(&path))
            .join("memory");
        write(&mem_dir.join("MEMORY.md"), "- [a](a.md)");
        write(&mem_dir.join("b.md"), "b");
        write(&mem_dir.join("a.md"), "a");

        let name = proj
            .path()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .to_string();
        let memory = project_memory_core(&db.conn, &name, Some(claude.path()))
            .await
            .expect("memory");
        assert_eq!(memory.project.folder_id, folder_id);
        let names: Vec<&str> = memory.files.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, vec!["CLAUDE.md", ".cowork/handoff.md"]);
        assert_eq!(memory.files[0].content, "rules here");
        assert!(!memory.files[0].truncated);
        assert!(memory.files[0].path.ends_with("CLAUDE.md"));
        assert_eq!(memory.journal, None);
        let claude_memory = memory.claude_memory.expect("claude memory");
        let index = claude_memory.index.expect("index");
        assert_eq!(index.content, "- [a](a.md)");
        assert_eq!(claude_memory.files.unwrap().files, vec!["a.md", "b.md"]);
        assert_eq!(memory.note, MEMORY_READ_HINT);

        let json = serde_json::to_value(project_memory_core(&db.conn, &name, None).await.unwrap())
            .unwrap();
        assert!(json.get("journal").is_none() && json.get("claude_memory").is_none());
    }

    /// 什么都没有时只有项目和说明。
    #[tokio::test]
    async fn project_memory_of_an_empty_project_is_empty() {
        let db = fresh_in_memory_db().await;
        let proj = tempfile::tempdir().unwrap();
        let claude = tempfile::tempdir().unwrap();
        seed_folder(&db, &proj.path().to_string_lossy()).await;
        let memory = project_memory_core(
            &db.conn,
            &proj.path().to_string_lossy(),
            Some(claude.path()),
        )
        .await
        .unwrap();
        assert!(memory.files.is_empty());
        assert_eq!(memory.journal, None);
        assert_eq!(memory.claude_memory, None);
    }

    /// 每个文件最多 20000 个字符（按字符不按字节），超了截断并标明。
    #[tokio::test]
    async fn project_memory_truncates_long_files_by_characters() {
        let db = fresh_in_memory_db().await;
        let proj = tempfile::tempdir().unwrap();
        seed_folder(&db, &proj.path().to_string_lossy()).await;
        write(
            &proj.path().join("AGENTS.md"),
            &"记".repeat(MEMORY_MAX_CHARS + 1),
        );
        write(
            &proj.path().join("COWORK.md"),
            &"x".repeat(MEMORY_MAX_CHARS),
        );
        let memory = project_memory_core(&db.conn, &proj.path().to_string_lossy(), None)
            .await
            .unwrap();
        let agents = memory.files.iter().find(|f| f.name == "AGENTS.md").unwrap();
        assert!(agents.truncated);
        assert_eq!(agents.content.chars().count(), MEMORY_MAX_CHARS);
        let cowork = memory.files.iter().find(|f| f.name == "COWORK.md").unwrap();
        assert!(!cowork.truncated);
        assert_eq!(cowork.content.chars().count(), MEMORY_MAX_CHARS);
    }

    /// `.cowork/journal/` 只列最新的 30 个文件名，新的在前，不列子目录。
    #[tokio::test]
    async fn project_memory_lists_the_newest_journal_files() {
        let db = fresh_in_memory_db().await;
        let proj = tempfile::tempdir().unwrap();
        seed_folder(&db, &proj.path().to_string_lossy()).await;
        let journal = proj.path().join(".cowork/journal");
        std::fs::create_dir_all(journal.join("sub")).unwrap();
        let base = std::time::SystemTime::now() - std::time::Duration::from_secs(10_000);
        for i in 0..35 {
            let file = journal.join(format!("entry-{i:02}.md"));
            write(&file, "x");
            std::fs::File::options()
                .write(true)
                .open(&file)
                .unwrap()
                .set_modified(base + std::time::Duration::from_secs(i * 10))
                .unwrap();
        }
        let memory = project_memory_core(&db.conn, &proj.path().to_string_lossy(), None)
            .await
            .unwrap();
        let listing = memory.journal.expect("journal");
        assert_eq!(listing.files.len(), JOURNAL_MAX_FILES);
        assert_eq!(listing.files[0], "entry-34.md");
        assert_eq!(listing.files[29], "entry-05.md");
        assert!(listing.truncated);
        assert!(!listing.files.iter().any(|f| f == "sub"));
    }

    /// 风险和注意 7：指到项目外面的符号链接不读。
    #[cfg(unix)]
    #[tokio::test]
    async fn project_memory_does_not_follow_links_out_of_the_project() {
        let db = fresh_in_memory_db().await;
        let proj = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        write(&outside.path().join("secret.txt"), "secret");
        std::os::unix::fs::symlink(
            outside.path().join("secret.txt"),
            proj.path().join("CLAUDE.md"),
        )
        .unwrap();
        std::os::unix::fs::symlink(outside.path(), proj.path().join(".cowork")).unwrap();
        seed_folder(&db, &proj.path().to_string_lossy()).await;
        let memory = project_memory_core(&db.conn, &proj.path().to_string_lossy(), None)
            .await
            .unwrap();
        assert!(memory.files.is_empty(), "{:?}", memory.files);
        assert_eq!(memory.journal, None);
    }

    /// 项目匹配不到时 `get_project_memory` 也报错并列出候选。
    #[tokio::test]
    async fn project_memory_needs_an_exact_project() {
        let db = fresh_in_memory_db().await;
        seed_folder(&db, "/tmp/proj-zeta").await;
        let error = project_memory_core(&db.conn, "zet", None)
            .await
            .unwrap_err();
        assert!(error.contains("No project matches") && error.contains("/tmp/proj-zeta"));
    }

    #[test]
    fn claude_project_dir_name_replaces_every_non_alphanumeric() {
        assert_eq!(
            claude_project_dir_name("/Users/someone/my_app.v2"),
            "-Users-someone-my-app-v2"
        );
    }

    /// 调度员工具的回答：没接上时是 unavailable，被拒时 ok 为假。
    #[test]
    fn dispatch_answer_shapes() {
        let refused = serde_json::to_value(DispatchAnswer::refused("no")).unwrap();
        assert_eq!(refused, json!({ "ok": false, "text": "no" }));
        assert!(!DispatchAnswer::unavailable().ok);
    }

    // -------- 巡检名单和 watch_sessions（#1910） -----------------------------

    /// 测试用的实时状态：给什么就是什么。
    struct FixedLive(crate::acp::session_info::LiveSnapshot);

    #[async_trait]
    impl crate::acp::session_info::LiveSessionSource for FixedLive {
        async fn snapshot(&self) -> crate::acp::session_info::LiveSnapshot {
            self.0.clone()
        }
    }

    impl WatchListSource for FixedLive {}

    fn idle() -> FixedLive {
        FixedLive(Default::default())
    }

    /// 一个项目、调度员文件夹和里面调度员的对话。
    struct WatchFixture {
        db: AppDatabase,
        folder_id: i32,
        dispatcher: i32,
        dispatcher_folder: i32,
    }

    async fn watch_fixture() -> WatchFixture {
        let db = fresh_in_memory_db().await;
        let folder_id = seed_folder(&db, "/tmp/proj-watch").await;
        let dispatcher_folder = seed_folder(&db, "/tmp/data/dispatcher").await;
        set_folder(&db, dispatcher_folder, |am| {
            am.kind = Set(FolderKind::Dispatcher)
        })
        .await;
        let dispatcher = seed_conversation(&db, dispatcher_folder, AgentType::ClaudeCode).await;
        WatchFixture {
            db,
            folder_id,
            dispatcher,
            dispatcher_folder,
        }
    }

    impl WatchFixture {
        async fn session(&self) -> i32 {
            seed_conversation(&self.db, self.folder_id, AgentType::ClaudeCode).await
        }

        async fn edit(&self, id: i32, edit: impl FnOnce(&mut conv_entity::ActiveModel)) {
            let row = conv_entity::Entity::find_by_id(id)
                .one(&self.db.conn)
                .await
                .unwrap()
                .unwrap();
            let mut am = row.into_active_model();
            edit(&mut am);
            am.update(&self.db.conn).await.unwrap();
        }

        /// 像用户在侧栏那样直接打上「调度」标签。
        async fn tag(&self, id: i32) {
            let tag = ensure_dispatch_tag(&self.db, &EventEmitter::Noop)
                .await
                .unwrap();
            conversation_tag_service::update_conversation_tags(&self.db.conn, id, &[tag], &[])
                .await
                .unwrap();
        }

        async fn untag(&self, id: i32) {
            let tag = ensure_dispatch_tag(&self.db, &EventEmitter::Noop)
                .await
                .unwrap();
            conversation_tag_service::update_conversation_tags(&self.db.conn, id, &[], &[tag])
                .await
                .unwrap();
        }

        async fn watched(&self) -> Vec<i32> {
            watched_session_ids(&self.db.conn).await.unwrap()
        }

        async fn watch(&self, add: &[i32], remove: &[i32]) -> Result<WatchOutcome, String> {
            watch_sessions_core(
                &self.db,
                &EventEmitter::Noop,
                self.dispatcher,
                add,
                remove,
                &[],
                &idle(),
            )
            .await
        }
    }

    /// 完成标准 1：名单 = 带「调度」标签的、没删除的普通会话；删除的、委托子会话、
    /// 调度员文件夹里的（即使被手动打了标签）不列；摘了标签就不再列出。
    #[tokio::test]
    async fn the_watch_list_is_the_dispatch_tag_minus_what_cannot_be_watched() {
        let f = watch_fixture().await;
        assert!(f.watched().await.is_empty(), "no tag yet, nothing watched");
        let a = f.session().await;
        let b = f.session().await;
        let untagged = f.session().await;
        let deleted = f.session().await;
        let child = f.session().await;
        f.edit(child, |am| {
            am.parent_id = Set(Some(a));
            am.kind = Set(ConversationKind::Delegate);
        })
        .await;
        let other_dispatcher =
            seed_conversation(&f.db, f.dispatcher_folder, AgentType::ClaudeCode).await;
        for id in [a, b, deleted, child, f.dispatcher, other_dispatcher] {
            f.tag(id).await;
        }
        conversation_service::soft_delete(&f.db.conn, deleted)
            .await
            .unwrap();
        assert_eq!(f.watched().await, vec![a, b]);
        assert!(!f.watched().await.contains(&untagged));

        f.untag(a).await;
        assert_eq!(f.watched().await, vec![b]);
    }

    /// 完成标准 3：`add` 打标签进名单，`remove` 只移出名单（标签留着，见
    /// `leaving_the_watch_list_keeps_the_dispatch_tag`），都不给时只列名单；返回名单上每个会话的编号、标题、链接和 `live`。
    #[tokio::test]
    async fn watch_sessions_adds_removes_and_lists() {
        let f = watch_fixture().await;
        let a = f.session().await;
        let b = f.session().await;
        f.edit(a, |am| am.title = Set(Some("  登录页  ".to_string())))
            .await;

        let added = f.watch(&[a, b, a], &[]).await.expect("add");
        assert_eq!(added.added, vec![a, b]);
        assert!(added.removed.is_empty() && added.refused.is_empty());
        assert_eq!(f.watched().await, vec![a, b]);
        let first = &added.sessions[0];
        assert_eq!(first.session_id, a);
        assert_eq!(first.title.as_deref(), Some("登录页"));
        assert_eq!(first.link, format!("codeg://session/{a}"));
        assert_eq!(
            first.live.state,
            crate::acp::session_info::LiveStateKind::Idle
        );

        let removed = f.watch(&[], &[a]).await.expect("remove");
        assert_eq!(removed.removed, vec![a]);
        assert_eq!(
            removed
                .sessions
                .iter()
                .map(|s| s.session_id)
                .collect::<Vec<_>>(),
            vec![b]
        );
        // 标签本身还在，别的会话照旧在名单上。
        let tags = conversation_tag_service::list_tags(&f.db.conn)
            .await
            .unwrap();
        assert_eq!(tags.len(), 1);
        assert_eq!(tags[0].name, DISPATCH_TAG_NAME);

        let listed = f.watch(&[], &[]).await.expect("list");
        assert!(listed.added.is_empty() && listed.removed.is_empty());
        assert_eq!(listed.sessions.len(), 1);
        assert_eq!(listed.sessions[0].session_id, b);

        // 实时状态和 list_sessions 同一结构：在跑的报 running。
        let running = FixedLive(crate::acp::session_info::LiveSnapshot {
            running: [b].into_iter().collect(),
            ..Default::default()
        });
        let live = watch_sessions_core(
            &f.db,
            &EventEmitter::Noop,
            f.dispatcher,
            &[],
            &[],
            &[],
            &running,
        )
        .await
        .unwrap();
        assert_eq!(
            live.sessions[0].live.state,
            crate::acp::session_info::LiveStateKind::Running
        );
        let json = serde_json::to_value(&live.sessions[0]).unwrap();
        assert_eq!(json["live"]["state"], "running");
        assert_eq!(json["link"], format!("codeg://session/{b}"));
    }

    /// 完成标准 3：调度员自己的对话、调度员文件夹里的会话、委托子会话、已删除或不存在
    /// 的会话都拒绝，写明编号和原因；同一次调用里合法的照常处理。
    #[tokio::test]
    async fn watch_sessions_refuses_what_cannot_be_watched() {
        let f = watch_fixture().await;
        let ok = f.session().await;
        let other_dispatcher =
            seed_conversation(&f.db, f.dispatcher_folder, AgentType::ClaudeCode).await;
        let child = f.session().await;
        f.edit(child, |am| {
            am.parent_id = Set(Some(ok));
            am.kind = Set(ConversationKind::Delegate);
        })
        .await;
        let deleted = f.session().await;
        conversation_service::soft_delete(&f.db.conn, deleted)
            .await
            .unwrap();

        let out = f
            .watch(
                &[f.dispatcher, other_dispatcher, child, deleted, 9999, ok],
                &[],
            )
            .await
            .expect("the good one still goes through");
        assert_eq!(out.added, vec![ok]);
        assert_eq!(f.watched().await, vec![ok]);
        let reason = |id: i32| {
            out.refused
                .iter()
                .find(|r| r.session_id == id)
                .unwrap_or_else(|| panic!("{id} should be refused: {:?}", out.refused))
                .reason
                .clone()
        };
        assert!(
            reason(f.dispatcher).contains("your own"),
            "{}",
            reason(f.dispatcher)
        );
        assert!(
            reason(other_dispatcher).contains("dispatcher"),
            "{}",
            reason(other_dispatcher)
        );
        assert!(reason(child).contains("sub-session"), "{}", reason(child));
        assert!(reason(deleted).contains("does not exist or was deleted"));
        assert!(reason(9999).contains("does not exist or was deleted"));
        assert_eq!(out.refused.len(), 5);
        // 没被打上标签。
        for id in [f.dispatcher, other_dispatcher, child] {
            let row = conversation_service::get_by_id(&f.db.conn, id)
                .await
                .unwrap();
            assert!(row.tag_ids.is_empty(), "{id}");
        }
        // `remove` 同样查。
        let out = f.watch(&[], &[9999]).await.unwrap();
        assert!(out.removed.is_empty());
        assert_eq!(out.refused[0].session_id, 9999);

        // 回给调度员的话：全被拒是失败，写明编号；部分拒绝照常成功。
        let all_refused = watch_answer(f.watch(&[child], &[]).await.unwrap());
        assert!(!all_refused.ok);
        assert!(
            all_refused.text.contains(&format!("session {child}")),
            "{}",
            all_refused.text
        );
        let partly = watch_answer(f.watch(&[child, ok], &[]).await.unwrap());
        assert!(partly.ok);
        assert!(
            partly.text.contains(&format!("session {child}")),
            "{}",
            partly.text
        );
    }

    /// 每个列表最多 50 个；同一个编号不能又加又减。整次调用拒绝，什么都不改。
    #[tokio::test]
    async fn watch_sessions_caps_each_list() {
        let f = watch_fixture().await;
        let a = f.session().await;
        let too_many: Vec<i32> = (1..=51).collect();
        let error = f.watch(&too_many, &[]).await.unwrap_err();
        assert!(error.contains("50"), "{error}");
        let error = f.watch(&[], &too_many).await.unwrap_err();
        assert!(error.contains("50"), "{error}");
        let error = f.watch(&[a], &[a]).await.unwrap_err();
        assert!(error.contains("both"), "{error}");
        assert!(f.watched().await.is_empty());
    }

    /// 打标签已经有了就不动；打完名单里有它。
    #[tokio::test]
    async fn tag_for_watch_is_idempotent() {
        let f = watch_fixture().await;
        let a = f.session().await;
        tag_for_watch(&f.db, &EventEmitter::Noop, a).await.unwrap();
        tag_for_watch(&f.db, &EventEmitter::Noop, a).await.unwrap();
        let row = conversation_service::get_by_id(&f.db.conn, a)
            .await
            .unwrap();
        assert_eq!(row.tag_ids.len(), 1);
        assert_eq!(f.watched().await, vec![a]);
    }

    /// 移出名单只是不再盯：「调度」标签留着（调度员页上那一行靠它），没移出的照旧盯。
    /// 再放进来、再给它发话（都走 `tag_for_watch`）就又盯上。
    #[tokio::test]
    async fn leaving_the_watch_list_keeps_the_dispatch_tag() {
        let f = watch_fixture().await;
        let (a, b) = (f.session().await, f.session().await);
        f.watch(&[a, b], &[]).await.unwrap();

        let out = f.watch(&[], &[a]).await.unwrap();
        assert_eq!(out.removed, vec![a]);
        assert_eq!(f.watched().await, vec![b]);
        for id in [a, b] {
            let row = conversation_service::get_by_id(&f.db.conn, id)
                .await
                .unwrap();
            assert_eq!(row.tag_ids.len(), 1, "{id} keeps the dispatch tag");
        }

        tag_for_watch(&f.db, &EventEmitter::Noop, a).await.unwrap();
        assert_eq!(f.watched().await, vec![a, b]);
    }

    /// 移出一个没派出去过的：没什么可移的，不留记录，以后派给它照样盯。
    #[tokio::test]
    async fn letting_go_of_a_session_never_handed_out_leaves_no_record() {
        let f = watch_fixture().await;
        let (a, b) = (f.session().await, f.session().await);
        f.watch(&[a], &[]).await.unwrap();
        let out = f.watch(&[], &[b]).await.unwrap();
        assert_eq!(out.removed, vec![b]);
        assert!(dispatch_watch_service::let_go_ids(&f.db.conn)
            .await
            .unwrap()
            .is_empty());
        assert_eq!(f.watched().await, vec![a]);
    }

    /// 用户在侧栏：标签本来就在，再点一次不会把移出去的重新盯上；摘掉再打上才算。
    #[tokio::test]
    async fn only_newly_putting_the_tag_on_starts_watching_again() {
        let f = watch_fixture().await;
        let a = f.session().await;
        f.watch(&[a], &[]).await.unwrap();
        f.watch(&[], &[a]).await.unwrap();

        f.tag(a).await;
        assert!(f.watched().await.is_empty(), "the tag was there all along");

        f.untag(a).await;
        assert!(f.watched().await.is_empty());
        f.tag(a).await;
        assert_eq!(f.watched().await, vec![a]);
    }

    // -------- #1993：handback ---------------------------------------------------

    /// 桩：记下交还了谁；`took` 里的会话算用户亲自接手着，交还就清掉。
    #[derive(Default)]
    struct TakeOverLive {
        took: std::sync::Mutex<std::collections::HashMap<i32, i64>>,
        handed: std::sync::Mutex<Vec<i32>>,
    }

    #[async_trait]
    impl crate::acp::session_info::LiveSessionSource for TakeOverLive {
        async fn snapshot(&self) -> crate::acp::session_info::LiveSnapshot {
            Default::default()
        }
    }

    #[async_trait]
    impl WatchListSource for TakeOverLive {
        fn hand_back(&self, ids: &[i32]) {
            let mut took = self.took.lock().unwrap();
            for id in ids {
                took.remove(id);
            }
            self.handed.lock().unwrap().extend_from_slice(ids);
        }
        async fn user_took_over_minutes_ago(&self, session_id: i32) -> Option<i64> {
            self.took.lock().unwrap().get(&session_id).copied()
        }
    }

    /// #1993 完成标准 5：`handback` 交还正在接手的、没在接手的（不报错）都算处理过，
    /// 非法编号写明原因、合法的照常处理；返回名单里接手中的会话带
    /// `user_took_over_minutes_ago`，没在接手的不出现这个字段。
    #[tokio::test]
    async fn watch_sessions_hands_sessions_back() {
        let f = watch_fixture().await;
        let held = f.session().await;
        let free = f.session().await;
        let child = f.session().await;
        f.edit(child, |am| {
            am.parent_id = Set(Some(held));
            am.kind = Set(ConversationKind::Delegate);
        })
        .await;
        f.watch(&[held, free], &[]).await.unwrap();
        let live = TakeOverLive::default();
        live.took.lock().unwrap().insert(held, 7);
        let core = |handback: Vec<i32>| {
            let live = &live;
            let f = &f;
            async move {
                watch_sessions_core(
                    &f.db,
                    &EventEmitter::Noop,
                    f.dispatcher,
                    &[],
                    &[],
                    &handback,
                    live,
                )
                .await
            }
        };

        let listed = core(Vec::new()).await.unwrap();
        let entry = |out: &WatchOutcome, id: i32| {
            out.sessions
                .iter()
                .find(|s| s.session_id == id)
                .cloned()
                .unwrap()
        };
        assert_eq!(entry(&listed, held).user_took_over_minutes_ago, Some(7));
        assert_eq!(entry(&listed, free).user_took_over_minutes_ago, None);
        let json = serde_json::to_value(&listed).unwrap();
        let rows = json["sessions"].as_array().unwrap();
        let row = |id: i32| rows.iter().find(|r| r["session_id"] == id).unwrap();
        assert_eq!(row(held)["user_took_over_minutes_ago"], 7);
        assert!(row(free).get("user_took_over_minutes_ago").is_none());
        assert!(json.get("handed_back").is_none());

        let out = core(vec![held, free, held, 9999, child, f.dispatcher])
            .await
            .unwrap();
        assert_eq!(out.handed_back, vec![held, free]);
        assert_eq!(*live.handed.lock().unwrap(), vec![held, free]);
        assert_eq!(entry(&out, held).user_took_over_minutes_ago, None);
        let refused: Vec<i32> = out.refused.iter().map(|r| r.session_id).collect();
        assert_eq!(refused, vec![9999, child, f.dispatcher]);
        // 交还不改名单。
        assert_eq!(f.watched().await, vec![held, free]);
        let answer = watch_answer(out);
        assert!(answer.ok);
        assert!(answer.text.contains("Handed back"), "{}", answer.text);
        assert!(answer.text.contains("session 9999"), "{}", answer.text);
        // 全是非法编号：失败。
        assert!(!watch_answer(core(vec![9999]).await.unwrap()).ok);

        let too_many: Vec<i32> = (1..=51).collect();
        let error = core(too_many).await.unwrap_err();
        assert!(
            error.contains("handback") && error.contains("50"),
            "{error}"
        );
        assert!(live.handed.lock().unwrap().len() == 2);
    }
}
