//! 调度员（#1730 第 4 行）：`get_pending_prompt`、`answer_session_prompt`、代答记录，
//! 以及「允许调度员代答」开关（`app_metadata` 的 [`KEY_ALLOW_ANSWER`]，默认开）。
//!
//! 读卡和答卡都看目标会话最新那条没断开的连接（和侧栏「等你回答」同一个口径，
//! `acp::awaiting::blocking_prompt`）；目标自己没卡着、它没结束的子会话卡着的
//! （显示在父会话的委托卡片上），读、答的都是那个子会话的。
//!
//! 回答走和界面上点按钮相同的后端路径（`ConnectionManager` 的
//! `respond_permission_from` / `answer_question` / `answer_plan_approval`），
//! 不另写一条：权限请求的回答来源记成 `PermissionAnswerOrigin::Dispatcher`，带着
//! 授权原话。每次代答在这个进程里留一条 [`AnswerRecord`]，并发
//! [`DISPATCH_ANSWER_RECORDED_EVENT`]，给目标会话的卡片显示「由调度员代答」。
//!
//! 授权由调度员自己判断（已定的决定 9），这里只做三件事：要求填授权原话、记录、
//! 可以整体关掉。`prompt_id` 对不上一律 `stale`，不答「最新的那个」。
//!
//! 调用者是不是调度员，由 `DelegationListener::require_dispatcher` 在调用时查过了
//! 才会到这里。

use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::acp::awaiting::{
    blocking_prompt, is_plan_approval_permission, BlockingPrompt, ConversationAwaiting,
};
use crate::acp::manager::ConnectionManager;
use crate::acp::plan_approval::{PlanApprovalAnswer, PlanApprovalDecision};
use crate::acp::question::{QuestionAnswer, QuestionAnswerItem};
use crate::acp::session_state::{SessionState, ToolCallState};
use crate::acp::types::PermissionAnswerOrigin;
use crate::app_error::AppCommandError;
use crate::db::service::{app_metadata_service, conversation_service};
use crate::db::AppDatabase;
use crate::web::event_bridge::{emit_event, EventEmitter};

/// `app_metadata` 里「允许调度员代答」的键，默认开。
pub const KEY_ALLOW_ANSWER: &str = "dispatch.allow_answer";
/// #3540：用户改了 [`KEY_ALLOW_ANSWER`] 以后、巡检还没告诉调度员之前，这里存着改成的
/// 值（`true` / `false`）。巡检把这句真的发给调度员（或巡检关着丢掉）以后才删。
pub const KEY_ANSWER_SWITCH_NOTICE: &str = "dispatch.answer_switch_notice";
/// 开关改了以后发给界面的事件。
pub const DISPATCH_SETTINGS_CHANGED_EVENT: &str = "dispatch-settings://changed";
/// 调度员代答了一张卡以后发给界面的事件（带一条 [`AnswerRecord`]）。
pub const DISPATCH_ANSWER_RECORDED_EVENT: &str = "dispatch-answer://recorded";
/// 授权原话最多这么多个字符，超了直接拒绝代答（不截断）。
pub const AUTHORIZATION_MAX_CHARS: usize = 2_000;
/// 代答记录最多留这么多条（只在内存里，codeg 重启就没了）。
const RECORDS_KEEP: usize = 500;
/// 找卡着的子会话时，委托链最多往上找几层（防止数据坏了一直查库）。
const MAX_DEPTH: usize = 16;
/// 会话链接的前缀，和 `list_sessions` 的 `link` 一样。
const SESSION_LINK_PREFIX: &str = "codeg://session/";

// -------- 卡着的提示 ---------------------------------------------------------

/// 权限请求的一个可选项。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PromptOption {
    /// 回答时填进 `answer` 的编号。
    pub option_id: String,
    pub name: String,
    /// `allow_once`、`allow_always`、`reject_once`、`reject_always`……
    pub kind: String,
}

/// 提问里的一个选项。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PromptChoice {
    pub label: String,
    pub description: String,
}

/// 提问里的一个问题。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PromptQuestion {
    /// 回答时 `answer` 对象里的键。
    pub id: String,
    pub question: String,
    pub header: String,
    pub multi_select: bool,
    pub options: Vec<PromptChoice>,
    /// 能不能不选现成的选项、自己写答案。
    pub allow_other: bool,
}

/// 卡着的是什么。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PromptBody {
    Permission {
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_kind: Option<String>,
        /// 工具的命令或参数。
        #[serde(skip_serializing_if = "Option::is_none")]
        input: Option<Value>,
        /// 其实是计划审批（Claude Code 的 ExitPlanMode 这类），照样按选项回答。
        plan_approval: bool,
        options: Vec<PromptOption>,
    },
    Question {
        questions: Vec<PromptQuestion>,
    },
    Plan {
        plan: String,
    },
}

/// 一张卡着的卡。
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PendingPrompt {
    /// 回答时原样带回来；卡换了就对不上（`stale`）。
    pub prompt_id: String,
    /// 从什么时候开始等。
    pub since: DateTime<Utc>,
    #[serde(flatten)]
    pub body: PromptBody,
    /// 卡在哪条连接上。
    #[serde(skip)]
    pub conn_id: String,
    /// 连接自己的编号：`request_id` / `question_id` / `approval_id`。
    #[serde(skip)]
    pub native_id: String,
}

/// 从一条连接的状态读出它卡着的那张卡，顺序和侧栏一样（权限、提问、计划）。
pub fn read_pending(state: &SessionState, conn_id: &str) -> Option<PendingPrompt> {
    let (prompt_id, native_id, since, body) = match blocking_prompt(state)? {
        BlockingPrompt::Permission(p) => {
            let live = state.active_tool_calls.get(&p.tool_call_id);
            (
                format!("permission:{conn_id}:{}", p.request_id),
                p.request_id.clone(),
                p.created_at,
                permission_body(&p.tool_call, live, &p.options),
            )
        }
        BlockingPrompt::Question(q) => (
            format!("question:{}", q.question_id),
            q.question_id.clone(),
            q.created_at,
            PromptBody::Question {
                questions: q
                    .questions
                    .iter()
                    .map(|spec| PromptQuestion {
                        id: spec.id.clone(),
                        question: spec.question.clone(),
                        header: spec.header.clone(),
                        multi_select: spec.multi_select,
                        options: spec
                            .options
                            .iter()
                            .map(|o| PromptChoice {
                                label: o.label.clone(),
                                description: o.description.clone(),
                            })
                            .collect(),
                        allow_other: spec.allow_other || spec.options.is_empty(),
                    })
                    .collect(),
            },
        ),
        BlockingPrompt::Plan(plan) => (
            format!("plan:{}", plan.approval_id),
            plan.approval_id.clone(),
            plan.created_at,
            PromptBody::Plan {
                plan: plan.plan_markdown.clone(),
            },
        ),
    };
    Some(PendingPrompt {
        prompt_id,
        since,
        body,
        conn_id: conn_id.to_string(),
        native_id,
    })
}

/// 权限请求的全文：请求里写了的为准，没写的用会话里记着的这条工具调用补上。
fn permission_body(
    tool_call: &Value,
    live: Option<&ToolCallState>,
    options: &[crate::acp::types::PermissionOptionInfo],
) -> PromptBody {
    let parsed;
    let call = match tool_call {
        Value::String(text) => {
            parsed = serde_json::from_str::<Value>(text).ok();
            parsed.as_ref()
        }
        other => Some(other),
    }
    .and_then(Value::as_object);
    let field = |key: &str| call.and_then(|c| c.get(key));
    let text = |key: &str| field(key).and_then(Value::as_str).map(str::to_string);
    let claude_tool = |meta: Option<&Value>| {
        meta.and_then(|m| m.get("claudeCode"))
            .and_then(|c| c.get("toolName"))
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    let title = text("title").or_else(|| live.map(|l| l.label.clone()));
    let tool_name = claude_tool(field("_meta"))
        .or_else(|| claude_tool(live.and_then(|l| l.meta.as_ref())))
        .or_else(|| text("name"))
        .or_else(|| text("toolName"))
        .or_else(|| text("tool_name"));
    let tool_kind = text("kind").or_else(|| {
        live.and_then(|l| match serde_json::to_value(&l.kind) {
            Ok(Value::String(kind)) => Some(kind),
            _ => None,
        })
    });
    let input = ["rawInput", "raw_input", "input"]
        .iter()
        .find_map(|key| field(key).filter(|v| !v.is_null()).cloned())
        .or_else(|| live.and_then(|l| l.input.clone()));
    PromptBody::Permission {
        title: title.filter(|t| !t.trim().is_empty()),
        tool_name,
        tool_kind,
        input,
        plan_approval: is_plan_approval_permission(tool_call, live),
        options: options
            .iter()
            .map(|o| PromptOption {
                option_id: o.option_id.clone(),
                name: o.name.clone(),
                kind: o.kind.clone(),
            })
            .collect(),
    }
}

impl PromptBody {
    fn kind(&self) -> &'static str {
        match self {
            Self::Permission { .. } => "permission",
            Self::Question { .. } => "question",
            Self::Plan { .. } => "plan",
        }
    }
}

// -------- 碰连接的几步 -------------------------------------------------------

#[async_trait]
pub trait PromptDriver: Send + Sync {
    /// 每个会话自己在等什么（最新那条没断开的连接）。
    async fn awaiting(&self) -> HashMap<i32, ConversationAwaiting>;
    /// 会话 `conversation_id` 自己卡着的那张卡。
    async fn pending(&self, conversation_id: i32) -> Option<PendingPrompt>;
    /// 下面三个回答：`Ok(true)` 是这次答上了；`Ok(false)` 是卡在这之前已经被别人
    /// （用户点了按钮等）答掉、或者不在了，这次什么都没答。
    async fn answer_permission(
        &self,
        conn_id: &str,
        request_id: &str,
        option_id: &str,
        origin: PermissionAnswerOrigin,
    ) -> Result<bool, String>;
    async fn answer_question(
        &self,
        conn_id: &str,
        question_id: &str,
        answer: QuestionAnswer,
    ) -> Result<bool, String>;
    async fn answer_plan(
        &self,
        conn_id: &str,
        approval_id: &str,
        answer: PlanApprovalAnswer,
    ) -> Result<bool, String>;
}

/// 生产上的 [`PromptDriver`]：界面上点按钮走的同一组方法。
pub struct ManagerPromptDriver {
    pub manager: ConnectionManager,
}

#[async_trait]
impl PromptDriver for ManagerPromptDriver {
    async fn awaiting(&self) -> HashMap<i32, ConversationAwaiting> {
        self.manager.awaiting_by_conversation().await
    }

    async fn pending(&self, conversation_id: i32) -> Option<PendingPrompt> {
        let (conn_id, prompt) = self
            .manager
            .read_newest_for_conversation(conversation_id, |s| read_pending(s, ""))
            .await?;
        prompt.map(|p| PendingPrompt { conn_id, ..p })
    }

    async fn answer_permission(
        &self,
        conn_id: &str,
        request_id: &str,
        option_id: &str,
        origin: PermissionAnswerOrigin,
    ) -> Result<bool, String> {
        self.manager
            .respond_permission_confirmed(conn_id, request_id, option_id, origin)
            .await
            .map_err(|e| e.to_string())
    }

    async fn answer_question(
        &self,
        conn_id: &str,
        question_id: &str,
        answer: QuestionAnswer,
    ) -> Result<bool, String> {
        self.manager
            .try_answer_question(conn_id, question_id, answer)
            .await
            .map_err(|e| e.to_string())
    }

    async fn answer_plan(
        &self,
        conn_id: &str,
        approval_id: &str,
        answer: PlanApprovalAnswer,
    ) -> Result<bool, String> {
        self.manager
            .try_answer_plan_approval(conn_id, approval_id, answer)
            .await
            .map_err(|e| e.to_string())
    }
}

// -------- 结果 ---------------------------------------------------------------

/// `get_pending_prompt` 的结果。
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PendingReport {
    pub session_id: i32,
    /// `waiting` 或 `none`。
    pub status: &'static str,
    /// 卡着的是哪个会话：目标自己，或者它的子会话。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_session_id: Option<i32>,
    pub via_child: bool,
    /// 「允许调度员代答」现在开没开。
    pub answer_allowed: bool,
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<PendingPrompt>,
}

/// `answer_session_prompt` 答成了。
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct AnsweredPrompt {
    pub status: &'static str,
    pub session_id: i32,
    pub prompt_session_id: i32,
    pub prompt_id: String,
    /// `permission` / `question` / `plan`。
    pub kind: &'static str,
    /// 答了什么，给人看的一句。
    pub answer: String,
    pub link: String,
}

/// `answer_session_prompt` 没答。`status` 是 `stale`、`not_allowed` 或 `refused`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnswerFailure {
    pub status: &'static str,
    pub message: String,
}

/// 一次代答的记录。
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct AnswerRecord {
    /// 卡在哪个会话上（子会话卡着时是子会话）。
    pub conversation_id: i32,
    /// 调度员问的是哪个会话（卡显示在它上面）。
    pub shown_on: i32,
    /// 哪个调度员对话代答的。
    pub dispatcher_conversation_id: i32,
    pub prompt_id: String,
    pub kind: &'static str,
    pub answer: String,
    /// 用户授权的原话。
    pub authorization: String,
    pub answered_at: DateTime<Utc>,
}

// -------- 代答 ---------------------------------------------------------------

/// 这个进程的读卡、代答和代答记录。
pub struct DispatchAnswers {
    db: AppDatabase,
    emitter: EventEmitter,
    driver: Arc<dyn PromptDriver>,
    records: StdMutex<Vec<AnswerRecord>>,
}

impl DispatchAnswers {
    pub fn new(db: AppDatabase, emitter: EventEmitter, driver: Arc<dyn PromptDriver>) -> Self {
        Self {
            db,
            emitter,
            driver,
            records: StdMutex::new(Vec::new()),
        }
    }

    /// `get_pending_prompt`：会话 `session_id` 正卡着的那张卡的全文。
    pub async fn pending_prompt(
        &self,
        caller: i32,
        session_id: i32,
    ) -> Result<PendingReport, String> {
        self.check_target(caller, session_id).await?;
        let answer_allowed = load_dispatch_settings(&self.db.conn).await.allow_answer;
        let report = match self.locate(session_id).await {
            Some((prompt_session_id, prompt)) => PendingReport {
                session_id,
                status: "waiting",
                prompt_session_id: Some(prompt_session_id),
                via_child: prompt_session_id != session_id,
                answer_allowed,
                prompt: Some(prompt),
            },
            None => PendingReport {
                session_id,
                status: "none",
                prompt_session_id: None,
                via_child: false,
                answer_allowed,
                prompt: None,
            },
        };
        Ok(report)
    }

    /// 能不能对会话 `session_id` 读卡、代答：不是调度员自己，会话还在。
    async fn check_target(&self, caller: i32, session_id: i32) -> Result<(), String> {
        if session_id == caller {
            return Err("You cannot read or answer your own conversation's prompts.".to_string());
        }
        conversation_service::get_by_id(&self.db.conn, session_id)
            .await
            .map(|_| ())
            .map_err(|_| {
                format!(
                    "No session with id {session_id}: it does not exist or was deleted. \
                     Find sessions with list_sessions."
                )
            })
    }

    /// 会话 `session_id` 卡着的那张卡：自己的；自己没有时，它没结束的子孙里排在最前
    /// （权限、提问、计划，再比等得最久）的那个。和侧栏把子会话的卡挂到父会话上
    /// （`acp::awaiting::roll_up`）同一个挑法。
    async fn locate(&self, session_id: i32) -> Option<(i32, PendingPrompt)> {
        if let Some(own) = self.driver.pending(session_id).await {
            return Some((session_id, own));
        }
        let awaiting = self.driver.awaiting().await;
        let mut best: Option<(i32, &ConversationAwaiting)> = None;
        for (&id, value) in &awaiting {
            if id == session_id || !self.descends_from(id, session_id).await {
                continue;
            }
            let better =
                best.is_none_or(|(_, b)| (value.reason, value.since) < (b.reason, b.since));
            if better {
                best = Some((id, value));
            }
        }
        let (child, _) = best?;
        let prompt = self.driver.pending(child).await?;
        Some((child, prompt))
    }

    /// `id` 是不是 `ancestor` 没结束的子孙（中间哪一层结束、删掉了都不算）。
    async fn descends_from(&self, id: i32, ancestor: i32) -> bool {
        use crate::db::entities::conversation::{self, ConversationStatus};
        use sea_orm::EntityTrait;
        let mut at = id;
        for _ in 0..MAX_DEPTH {
            let row = match conversation::Entity::find_by_id(at)
                .one(&self.db.conn)
                .await
            {
                Ok(Some(row)) => row,
                _ => return false,
            };
            let finished = row.deleted_at.is_some()
                || matches!(
                    row.status,
                    ConversationStatus::Completed | ConversationStatus::Cancelled
                );
            if finished {
                return false;
            }
            match row.parent_id {
                Some(parent) if parent == ancestor => return true,
                Some(parent) => at = parent,
                None => return false,
            }
        }
        false
    }

    /// `answer_session_prompt`：替用户回答会话 `session_id` 卡着的 `prompt_id`。
    pub async fn answer(
        &self,
        caller: i32,
        session_id: i32,
        prompt_id: &str,
        answer: &Value,
        user_authorization: &str,
    ) -> Result<AnsweredPrompt, AnswerFailure> {
        if !load_dispatch_settings(&self.db.conn).await.allow_answer {
            return Err(AnswerFailure::new(
                "not_allowed",
                "Answering for the user is switched off in settings (\"允许调度员代答\"). \
                 Pass the prompt on to the user and let them answer it themselves. \
                 The user can switch it back on at any time: call get_pending_prompt \
                 again before telling them answering is off.",
            ));
        }
        // 只去掉首尾空白；超长直接拒绝，不截断，免得记下来的授权原话缺一截。
        let authorization = user_authorization.trim().to_string();
        if authorization.chars().count() > AUTHORIZATION_MAX_CHARS {
            return Err(AnswerFailure::refused(
                "授权原话太长（超过 2000 字），请只引用用户授权代答的那一句或几句原话。\
                 (user_authorization is over 2000 characters; nothing was answered.)",
            ));
        }
        if authorization.is_empty() {
            return Err(AnswerFailure::refused(
                "`user_authorization` is required: quote the words in which the user \
                 authorized you to answer this (in this conversation, or a standing \
                 authorization that covers it). Without it, pass the prompt on to the user.",
            ));
        }
        self.check_target(caller, session_id)
            .await
            .map_err(AnswerFailure::refused)?;
        let stale = || {
            AnswerFailure::new(
                "stale",
                format!(
                    "Prompt {prompt_id} is no longer what session {session_id} is waiting on \
                     (it was answered, withdrawn or replaced). Read it again with \
                     get_pending_prompt; nothing was answered."
                ),
            )
        };
        let (prompt_session_id, prompt) = self.locate(session_id).await.ok_or_else(stale)?;
        if prompt.prompt_id != prompt_id {
            return Err(stale());
        }
        let kind = prompt.body.kind();
        // 三支各返回（答了什么，这次是不是答上了）。
        let (summary, landed) = match &prompt.body {
            PromptBody::Permission { options, .. } => {
                let chosen = pick_option(options, answer).map_err(AnswerFailure::refused)?;
                let summary = format!("{} ({})", chosen.name, chosen.option_id);
                let landed = self
                    .driver
                    .answer_permission(
                        &prompt.conn_id,
                        &prompt.native_id,
                        &chosen.option_id,
                        PermissionAnswerOrigin::Dispatcher {
                            authorization: authorization.clone(),
                        },
                    )
                    .await
                    .map_err(AnswerFailure::refused)?;
                (summary, landed)
            }
            PromptBody::Question { questions } => {
                let mapped =
                    map_question_answer(questions, answer).map_err(AnswerFailure::refused)?;
                let summary = mapped
                    .answers
                    .iter()
                    .map(|a| format!("{}: {}", a.question_id, a.labels.join(", ")))
                    .collect::<Vec<_>>()
                    .join("; ");
                let landed = self
                    .driver
                    .answer_question(&prompt.conn_id, &prompt.native_id, mapped)
                    .await
                    .map_err(AnswerFailure::refused)?;
                (summary, landed)
            }
            PromptBody::Plan { .. } => {
                let mapped = map_plan_answer(answer).map_err(AnswerFailure::refused)?;
                let decision = match mapped.decision {
                    PlanApprovalDecision::Approve => "approve",
                    PlanApprovalDecision::RequestChanges => "request_changes",
                    PlanApprovalDecision::Abandon => "abandon",
                };
                let feedback = mapped.normalized_feedback();
                let summary = if feedback.is_empty() {
                    decision.to_string()
                } else {
                    format!("{decision}: {feedback}")
                };
                let landed = self
                    .driver
                    .answer_plan(&prompt.conn_id, &prompt.native_id, mapped)
                    .await
                    .map_err(AnswerFailure::refused)?;
                (summary, landed)
            }
        };
        // 读卡以后、提交以前，这张卡已经被别人（用户点了按钮等）答掉了：
        // 这次不是调度员答的，不报成功、不记代答记录。
        if !landed {
            return Err(stale());
        }
        let record = AnswerRecord {
            conversation_id: prompt_session_id,
            shown_on: session_id,
            dispatcher_conversation_id: caller,
            prompt_id: prompt.prompt_id.clone(),
            kind,
            answer: summary.clone(),
            authorization,
            answered_at: Utc::now(),
        };
        tracing::info!(
            target_session = prompt_session_id,
            shown_on = session_id,
            dispatcher = caller,
            prompt_id = %record.prompt_id,
            kind,
            "[dispatcher] answered a prompt for the user"
        );
        {
            let mut records = self.records.lock().unwrap_or_else(|p| p.into_inner());
            records.push(record.clone());
            if records.len() > RECORDS_KEEP {
                let excess = records.len() - RECORDS_KEEP;
                records.drain(..excess);
            }
        }
        emit_event(&self.emitter, DISPATCH_ANSWER_RECORDED_EVENT, &record);
        Ok(AnsweredPrompt {
            status: "answered",
            session_id,
            prompt_session_id,
            prompt_id: prompt.prompt_id,
            kind,
            answer: summary,
            link: format!("{SESSION_LINK_PREFIX}{session_id}"),
        })
    }

    /// 界面用：会话 `conversation_id` 上（自己的卡，或者显示在它上面的子会话的卡）
    /// 调度员代答过的记录，旧的在前。
    pub fn records_for(&self, conversation_id: i32) -> Vec<AnswerRecord> {
        self.records
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .filter(|r| r.conversation_id == conversation_id || r.shown_on == conversation_id)
            .cloned()
            .collect()
    }
}

impl AnswerFailure {
    fn new(status: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }

    fn refused(message: impl Into<String>) -> Self {
        Self::new("refused", message)
    }
}

/// 权限请求选哪一项：`answer` 是选项编号（`option_id`），也认选项名（不分大小写）。
fn pick_option<'a>(
    options: &'a [PromptOption],
    answer: &Value,
) -> Result<&'a PromptOption, String> {
    let listed = || {
        options
            .iter()
            .map(|o| format!("`{}` ({})", o.option_id, o.name))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let Some(raw) = answer.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
        return Err(format!(
            "For a permission request `answer` is the option_id to pick, one of: {}",
            listed()
        ));
    };
    options
        .iter()
        .find(|o| o.option_id == raw)
        .or_else(|| {
            options
                .iter()
                .find(|o| o.name.trim().eq_ignore_ascii_case(raw))
        })
        .ok_or_else(|| {
            format!(
                "No option `{raw}` on this permission request; pick one of: {}",
                listed()
            )
        })
}

/// 提问的答案：对象，键是问题的 `id`，值是选中的选项（单选一个字符串，多选一个
/// 字符串列表；允许自己写的问题也可以写自己的话）。只有一个问题时也可以直接给
/// 一个字符串或列表。每个问题都要答。
fn map_question_answer(
    questions: &[PromptQuestion],
    answer: &Value,
) -> Result<QuestionAnswer, String> {
    let ids = || {
        questions
            .iter()
            .map(|q| format!("`{}`", q.id))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let labels_of = |value: &Value| -> Option<Vec<String>> {
        let labels: Vec<String> = match value {
            Value::String(s) => vec![s.trim().to_string()],
            Value::Array(items) => items
                .iter()
                .map(|v| v.as_str().map(|s| s.trim().to_string()))
                .collect::<Option<Vec<_>>>()?,
            _ => return None,
        };
        (!labels.is_empty() && labels.iter().all(|l| !l.is_empty())).then_some(labels)
    };
    let mut by_id: HashMap<String, Vec<String>> = HashMap::new();
    match answer {
        Value::Object(map) => {
            for (key, value) in map {
                if !questions.iter().any(|q| &q.id == key) {
                    return Err(format!(
                        "No question `{key}` here; the questions are {}",
                        ids()
                    ));
                }
                let labels = labels_of(value).ok_or_else(|| {
                    format!("The answer to `{key}` must be a non-empty string or list of strings")
                })?;
                by_id.insert(key.clone(), labels);
            }
        }
        single if questions.len() == 1 => {
            let labels = labels_of(single).ok_or_else(|| {
                "`answer` must be a non-empty string or list of strings".to_string()
            })?;
            by_id.insert(questions[0].id.clone(), labels);
        }
        _ => {
            return Err(format!(
                "For questions `answer` is an object keyed by question id ({}), each value \
                 the chosen label (a list for multi-select)",
                ids()
            ))
        }
    }
    let mut answers = Vec::with_capacity(questions.len());
    for q in questions {
        let Some(labels) = by_id.remove(&q.id) else {
            return Err(format!(
                "Question `{}` (\"{}\") has no answer",
                q.id, q.question
            ));
        };
        if !q.multi_select && labels.len() != 1 {
            return Err(format!("Question `{}` takes exactly one answer", q.id));
        }
        if !q.allow_other {
            if let Some(bad) = labels
                .iter()
                .find(|l| !q.options.iter().any(|o| &o.label == *l))
            {
                let choices = q
                    .options
                    .iter()
                    .map(|o| format!("\"{}\"", o.label))
                    .collect::<Vec<_>>()
                    .join(", ");
                return Err(format!(
                    "\"{bad}\" is not an option of question `{}`; pick from {choices}",
                    q.id
                ));
            }
        }
        answers.push(QuestionAnswerItem {
            question_id: q.id.clone(),
            labels,
        });
    }
    Ok(QuestionAnswer {
        answers,
        declined: false,
    })
}

/// 计划审批的答案：`"approve"` / `"request_changes"` / `"abandon"`，或者
/// `{"decision": …, "feedback": "…"}`（打回时写意见）。
fn map_plan_answer(answer: &Value) -> Result<PlanApprovalAnswer, String> {
    let usage = "For a plan `answer` is \"approve\", \"request_changes\" or \"abandon\", \
                 or {\"decision\": …, \"feedback\": \"…\"}";
    let (decision, feedback) = match answer {
        Value::String(s) => (s.trim(), None),
        Value::Object(map) => (
            map.get("decision")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or_default(),
            map.get("feedback")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|f| !f.is_empty())
                .map(str::to_string),
        ),
        _ => return Err(usage.to_string()),
    };
    let decision = match decision {
        "approve" => PlanApprovalDecision::Approve,
        "request_changes" => PlanApprovalDecision::RequestChanges,
        "abandon" => PlanApprovalDecision::Abandon,
        _ => return Err(usage.to_string()),
    };
    Ok(PlanApprovalAnswer { decision, feedback })
}

// -------- 「允许调度员代答」开关和巡检设置 -----------------------------------

/// `app_metadata` 里「调度员巡检」总开关的键，默认开（#1910）。
pub const KEY_WATCH_ENABLED: &str = "dispatch.watch_enabled";
/// 疑似卡住的分钟数，默认 [`DEFAULT_WATCH_STALL_MINUTES`]；`0` = 不报疑似卡住。
pub const KEY_WATCH_STALL_MINUTES: &str = "dispatch.watch_stall_minutes";
/// 汇总间隔分钟数，默认 [`DEFAULT_WATCH_HEARTBEAT_MINUTES`]；`0` = 不发汇总。
pub const KEY_WATCH_HEARTBEAT_MINUTES: &str = "dispatch.watch_heartbeat_minutes";
pub const DEFAULT_WATCH_STALL_MINUTES: u32 = 20;
pub const DEFAULT_WATCH_HEARTBEAT_MINUTES: u32 = 60;
/// 疑似卡住的分钟数不是 0 时的范围。
pub const WATCH_STALL_MINUTES_RANGE: std::ops::RangeInclusive<u32> = 5..=240;
/// 汇总间隔不是 0 时的范围。
pub const WATCH_HEARTBEAT_MINUTES_RANGE: std::ops::RangeInclusive<u32> = 15..=1440;

/// 调度员的设置：代答开关和巡检三项（#1910）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct DispatchSettings {
    pub allow_answer: bool,
    pub watch_enabled: bool,
    pub watch_stall_minutes: u32,
    pub watch_heartbeat_minutes: u32,
}

impl Default for DispatchSettings {
    fn default() -> Self {
        Self {
            allow_answer: true,
            watch_enabled: true,
            watch_stall_minutes: DEFAULT_WATCH_STALL_MINUTES,
            watch_heartbeat_minutes: DEFAULT_WATCH_HEARTBEAT_MINUTES,
        }
    }
}

/// `set_dispatch_settings` 的请求：只改给了的项。老客户端只发 `{allow_answer}`，
/// 巡检三项不变（不能被冲回默认值）。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct DispatchSettingsPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_answer: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch_stall_minutes: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch_heartbeat_minutes: Option<u32>,
}

/// 分钟数：`0` 表示关掉这一项，否则要在 `range` 里。
fn minutes_in_range(minutes: u32, range: &std::ops::RangeInclusive<u32>) -> bool {
    minutes == 0 || range.contains(&minutes)
}

/// 读一个存着的分钟数；没存过、存坏了、超出范围都用默认值。
async fn load_minutes(
    conn: &DatabaseConnection,
    key: &str,
    range: &std::ops::RangeInclusive<u32>,
    default: u32,
) -> u32 {
    match app_metadata_service::get_value(conn, key).await {
        Ok(Some(raw)) => raw
            .trim()
            .parse::<u32>()
            .ok()
            .filter(|m| minutes_in_range(*m, range))
            .unwrap_or(default),
        _ => default,
    }
}

/// 读设置；没存过、存坏了的项用默认值（代答开、巡检开、20 分钟、60 分钟）。
pub async fn load_dispatch_settings(conn: &DatabaseConnection) -> DispatchSettings {
    let mut settings = DispatchSettings::default();
    if let Ok(Some(raw)) = app_metadata_service::get_value(conn, KEY_ALLOW_ANSWER).await {
        if let Ok(v) = raw.trim().parse::<bool>() {
            settings.allow_answer = v;
        }
    }
    if let Ok(Some(raw)) = app_metadata_service::get_value(conn, KEY_WATCH_ENABLED).await {
        if let Ok(v) = raw.trim().parse::<bool>() {
            settings.watch_enabled = v;
        }
    }
    settings.watch_stall_minutes = load_minutes(
        conn,
        KEY_WATCH_STALL_MINUTES,
        &WATCH_STALL_MINUTES_RANGE,
        DEFAULT_WATCH_STALL_MINUTES,
    )
    .await;
    settings.watch_heartbeat_minutes = load_minutes(
        conn,
        KEY_WATCH_HEARTBEAT_MINUTES,
        &WATCH_HEARTBEAT_MINUTES_RANGE,
        DEFAULT_WATCH_HEARTBEAT_MINUTES,
    )
    .await;
    settings
}

/// #3540：巡检读「用户刚改了代答开关」这一句：改成了开是 `Some(true)`，关是
/// `Some(false)`，没改过是 `None`。只读不删：真的发给调度员以后再用
/// [`clear_answer_switch_notice`] 删，中间服务重启了也不会丢。
pub async fn peek_answer_switch_notice(conn: &DatabaseConnection) -> Option<bool> {
    app_metadata_service::get_value(conn, KEY_ANSWER_SWITCH_NOTICE)
        .await
        .ok()??
        .trim()
        .parse::<bool>()
        .ok()
}

/// #3540：这一句已经说过（或巡检关着要丢掉）：只删值等于 `said` 的那条，
/// 这期间用户又改成别的值的留给下一次。
pub async fn clear_answer_switch_notice(conn: &DatabaseConnection, said: bool) {
    use crate::db::entities::app_metadata;
    use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};
    if let Err(e) = app_metadata::Entity::delete_many()
        .filter(app_metadata::Column::Key.eq(KEY_ANSWER_SWITCH_NOTICE))
        .filter(app_metadata::Column::Value.eq(said.to_string()))
        .exec(conn)
        .await
    {
        tracing::warn!("[dispatch-watch] clear the answer switch notice: {e}");
    }
}

/// 存设置并通知界面，返回存完以后的整份设置。桌面命令和 HTTP 接口共用。
/// 只改 `patch` 里给了的项；有一项超出范围就报错，什么都不存。
pub async fn set_dispatch_settings_core(
    conn: &DatabaseConnection,
    emitter: &EventEmitter,
    patch: DispatchSettingsPatch,
) -> Result<DispatchSettings, AppCommandError> {
    use crate::db::error::DbError;
    use sea_orm::TransactionTrait;
    if let Some(m) = patch.watch_stall_minutes {
        if !minutes_in_range(m, &WATCH_STALL_MINUTES_RANGE) {
            return Err(AppCommandError::invalid_input(format!(
                "watch_stall_minutes must be 0 or between {} and {}, got {m}",
                WATCH_STALL_MINUTES_RANGE.start(),
                WATCH_STALL_MINUTES_RANGE.end()
            )));
        }
    }
    if let Some(m) = patch.watch_heartbeat_minutes {
        if !minutes_in_range(m, &WATCH_HEARTBEAT_MINUTES_RANGE) {
            return Err(AppCommandError::invalid_input(format!(
                "watch_heartbeat_minutes must be 0 or between {} and {}, got {m}",
                WATCH_HEARTBEAT_MINUTES_RANGE.start(),
                WATCH_HEARTBEAT_MINUTES_RANGE.end()
            )));
        }
    }
    let mut writes: Vec<(&str, String)> = Vec::new();
    if let Some(v) = patch.allow_answer {
        writes.push((KEY_ALLOW_ANSWER, v.to_string()));
        // #3540：真的改了，留一句给巡检，下一条巡检消息里告诉调度员。
        if load_dispatch_settings(conn).await.allow_answer != v {
            writes.push((KEY_ANSWER_SWITCH_NOTICE, v.to_string()));
        }
    }
    if let Some(v) = patch.watch_enabled {
        writes.push((KEY_WATCH_ENABLED, v.to_string()));
    }
    if let Some(v) = patch.watch_stall_minutes {
        writes.push((KEY_WATCH_STALL_MINUTES, v.to_string()));
    }
    if let Some(v) = patch.watch_heartbeat_minutes {
        writes.push((KEY_WATCH_HEARTBEAT_MINUTES, v.to_string()));
    }
    // 几项一起存：中途失败时一项都不留。
    let txn = conn
        .begin()
        .await
        .map_err(|e| AppCommandError::from(DbError::from(e)))?;
    for (key, value) in &writes {
        app_metadata_service::upsert_value(&txn, key, value)
            .await
            .map_err(AppCommandError::from)?;
    }
    txn.commit()
        .await
        .map_err(|e| AppCommandError::from(DbError::from(e)))?;
    let saved = load_dispatch_settings(conn).await;
    emit_event(emitter, DISPATCH_SETTINGS_CHANGED_EVENT, &saved);
    Ok(saved)
}

/// 界面用：会话 `conversation_id` 上调度员代答过的记录（显示「由调度员代答」和
/// 授权原话）。这个进程没接上调度员工具时是空的。
pub fn list_dispatch_answers_core(conversation_id: i32) -> Vec<AnswerRecord> {
    super::dispatch_tools::installed()
        .and_then(|tools| tools.answers())
        .map(|answers| answers.records_for(conversation_id))
        .unwrap_or_default()
}

// -------- Tauri 命令 ---------------------------------------------------------

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn list_dispatch_answers(
    conversation_id: i32,
) -> Result<Vec<AnswerRecord>, AppCommandError> {
    Ok(list_dispatch_answers_core(conversation_id))
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn get_dispatch_settings(
    db: tauri::State<'_, crate::db::AppDatabase>,
) -> Result<DispatchSettings, AppCommandError> {
    Ok(load_dispatch_settings(&db.conn).await)
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn set_dispatch_settings(
    app: tauri::AppHandle,
    db: tauri::State<'_, crate::db::AppDatabase>,
    settings: DispatchSettingsPatch,
) -> Result<DispatchSettings, AppCommandError> {
    let emitter = EventEmitter::from_app(&app);
    set_dispatch_settings_core(&db.conn, &emitter, settings).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::awaiting::AwaitingReason;
    use crate::acp::plan_approval::{PendingPlanApprovalState, PlanApprovalDecision};
    use crate::acp::question::PendingQuestionState;
    use crate::acp::session_state::PendingPermissionState;
    use crate::acp::types::PermissionOptionInfo;
    use crate::db::entities::conversation as conv_entity;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use crate::models::agent::AgentType;
    use chrono::TimeZone;
    use sea_orm::{ActiveModelTrait, EntityTrait, IntoActiveModel, Set};
    use serde_json::json;

    fn at(minute: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 11, 30, 8, minute, 0).unwrap()
    }

    fn state() -> SessionState {
        SessionState::new(
            "conn-x".into(),
            AgentType::ClaudeCode,
            None,
            "win".into(),
            None,
        )
    }

    fn option(id: &str, name: &str, kind: &str) -> PermissionOptionInfo {
        serde_json::from_value(json!({ "option_id": id, "name": name, "kind": kind })).unwrap()
    }

    fn permission_state() -> PendingPermissionState {
        let tool_call = json!({
            "toolCallId": "tc-1",
            "title": "Run rm -rf build",
            "kind": "execute",
            "rawInput": { "command": "rm -rf build" },
            "_meta": { "claudeCode": { "toolName": "Bash" } }
        });
        PendingPermissionState {
            request_id: "r-7".into(),
            tool_call_id: "tc-1".into(),
            tool_call,
            options: vec![
                option("allow", "Allow", "allow_once"),
                option("always", "Always allow", "allow_always"),
                option("deny", "Reject", "reject_once"),
            ],
            created_at: at(1),
            queued: 0,
        }
    }

    fn question_state() -> PendingQuestionState {
        PendingQuestionState {
            question_id: "q-1".into(),
            questions: vec![
                serde_json::from_value(json!({
                    "id": "db", "question": "Which database?", "header": "DB",
                    "multi_select": false,
                    "options": [
                        { "label": "SQLite", "description": "file" },
                        { "label": "Postgres", "description": "server" }
                    ]
                }))
                .unwrap(),
                serde_json::from_value(json!({
                    "id": "langs", "question": "Which languages?", "header": "Lang",
                    "multi_select": true,
                    "options": [
                        { "label": "Rust", "description": "" },
                        { "label": "TS", "description": "" }
                    ]
                }))
                .unwrap(),
            ],
            created_at: at(2),
        }
    }

    fn plan_state() -> PendingPlanApprovalState {
        PendingPlanApprovalState {
            approval_id: "plan-1".into(),
            tool_call_id: String::new(),
            plan_markdown: "1. migrate\n2. test".into(),
            created_at: at(3),
        }
    }

    /// 完成标准 9：三种卡各从连接状态读一次，没卡着时是 `None`。
    #[test]
    fn read_pending_reads_each_kind_of_card() {
        let mut s = state();
        assert!(read_pending(&s, "c1").is_none());

        s.pending_permission = Some(permission_state());
        let p = read_pending(&s, "c1").expect("permission");
        assert_eq!(p.prompt_id, "permission:c1:r-7");
        assert_eq!(p.native_id, "r-7");
        assert_eq!(p.conn_id, "c1");
        assert_eq!(p.since, at(1));
        match &p.body {
            PromptBody::Permission {
                title,
                tool_name,
                input,
                plan_approval,
                options,
                ..
            } => {
                assert_eq!(title.as_deref(), Some("Run rm -rf build"));
                assert_eq!(tool_name.as_deref(), Some("Bash"));
                assert_eq!(input.as_ref().unwrap()["command"], "rm -rf build");
                assert!(!plan_approval);
                assert_eq!(options.len(), 3);
                assert_eq!(options[2].option_id, "deny");
            }
            other => panic!("expected a permission, got {other:?}"),
        }
        let wire = serde_json::to_value(&p).unwrap();
        assert_eq!(wire["kind"], "permission");
        assert!(wire.get("conn_id").is_none(), "{wire}");

        s.pending_permission = None;
        s.pending_question = Some(question_state());
        let q = read_pending(&s, "c1").expect("question");
        assert_eq!(q.prompt_id, "question:q-1");
        match &q.body {
            PromptBody::Question { questions } => {
                assert_eq!(questions.len(), 2);
                assert_eq!(questions[0].question, "Which database?");
                assert_eq!(questions[0].options[1].label, "Postgres");
                assert!(questions[1].multi_select);
            }
            other => panic!("expected a question, got {other:?}"),
        }

        s.pending_question = None;
        s.pending_plan_approval = Some(plan_state());
        let plan = read_pending(&s, "c1").expect("plan");
        assert_eq!(plan.prompt_id, "plan:plan-1");
        assert_eq!(
            plan.body,
            PromptBody::Plan {
                plan: "1. migrate\n2. test".into()
            }
        );
    }

    /// 桩：每个会话卡着的卡由测试摆好；回答以后卡就没了，和真的一样。
    #[derive(Default)]
    struct StubDriver {
        pending: StdMutex<HashMap<i32, PendingPrompt>>,
        calls: StdMutex<Vec<String>>,
        origins: StdMutex<Vec<PermissionAnswerOrigin>>,
        questions: StdMutex<Vec<QuestionAnswer>>,
        plans: StdMutex<Vec<PlanApprovalAnswer>>,
        /// 调度员读完卡、还没提交时，用户已经在界面上答掉了：读卡还读得到旧卡，
        /// 提交时后端回报「这次没答上」。
        beaten: StdMutex<bool>,
    }

    impl StubDriver {
        fn put(&self, conversation_id: i32, prompt: PendingPrompt) {
            self.pending.lock().unwrap().insert(conversation_id, prompt);
        }

        /// 回答以后卡就没了；返回这次是不是答上了。
        fn take_by_conn(&self, conn_id: &str) -> bool {
            self.pending
                .lock()
                .unwrap()
                .retain(|_, p| p.conn_id != conn_id);
            !*self.beaten.lock().unwrap()
        }

        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
    }

    #[async_trait]
    impl PromptDriver for StubDriver {
        async fn awaiting(&self) -> HashMap<i32, ConversationAwaiting> {
            self.pending
                .lock()
                .unwrap()
                .iter()
                .map(|(id, p)| {
                    let reason = match p.body {
                        PromptBody::Permission { .. } => AwaitingReason::Permission,
                        PromptBody::Question { .. } => AwaitingReason::Question,
                        PromptBody::Plan { .. } => AwaitingReason::Plan,
                    };
                    (
                        *id,
                        ConversationAwaiting {
                            reason,
                            since: p.since,
                            via_child: false,
                        },
                    )
                })
                .collect()
        }

        async fn pending(&self, conversation_id: i32) -> Option<PendingPrompt> {
            self.pending.lock().unwrap().get(&conversation_id).cloned()
        }

        async fn answer_permission(
            &self,
            conn_id: &str,
            request_id: &str,
            option_id: &str,
            origin: PermissionAnswerOrigin,
        ) -> Result<bool, String> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("permission {conn_id} {request_id} {option_id}"));
            self.origins.lock().unwrap().push(origin);
            Ok(self.take_by_conn(conn_id))
        }

        async fn answer_question(
            &self,
            conn_id: &str,
            question_id: &str,
            answer: QuestionAnswer,
        ) -> Result<bool, String> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("question {conn_id} {question_id}"));
            self.questions.lock().unwrap().push(answer);
            Ok(self.take_by_conn(conn_id))
        }

        async fn answer_plan(
            &self,
            conn_id: &str,
            approval_id: &str,
            answer: PlanApprovalAnswer,
        ) -> Result<bool, String> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("plan {conn_id} {approval_id}"));
            self.plans.lock().unwrap().push(answer);
            Ok(self.take_by_conn(conn_id))
        }
    }

    struct Fixture {
        db: crate::db::AppDatabase,
        driver: Arc<StubDriver>,
        answers: DispatchAnswers,
        caller: i32,
        folder_id: i32,
    }

    async fn fixture() -> Fixture {
        let db = fresh_in_memory_db().await;
        let folder_id = seed_folder(&db, "/tmp/proj-answer").await;
        let caller = seed_conversation(&db, folder_id, AgentType::ClaudeCode).await;
        let driver = Arc::new(StubDriver::default());
        let answers = DispatchAnswers::new(
            AppDatabase {
                conn: db.conn.clone(),
            },
            EventEmitter::Noop,
            driver.clone(),
        );
        Fixture {
            db,
            driver,
            answers,
            caller,
            folder_id,
        }
    }

    impl Fixture {
        async fn target(&self) -> i32 {
            seed_conversation(&self.db, self.folder_id, AgentType::ClaudeCode).await
        }

        /// 一个卡在 `which` 上的目标（`permission` / `question` / `plan`）。
        async fn waiting_on(&self, which: &str) -> (i32, String) {
            let id = self.target().await;
            let mut s = state();
            match which {
                "permission" => s.pending_permission = Some(permission_state()),
                "question" => s.pending_question = Some(question_state()),
                _ => s.pending_plan_approval = Some(plan_state()),
            }
            let prompt = read_pending(&s, &format!("conn-{id}")).expect("a card");
            let prompt_id = prompt.prompt_id.clone();
            self.driver.put(id, prompt);
            (id, prompt_id)
        }

        async fn answer(
            &self,
            id: i32,
            prompt_id: &str,
            answer: Value,
        ) -> Result<AnsweredPrompt, AnswerFailure> {
            self.answers
                .answer(self.caller, id, prompt_id, &answer, "用户说：你帮我回")
                .await
        }

        async fn set_parent(&self, child: i32, parent: i32) {
            let row = conv_entity::Entity::find_by_id(child)
                .one(&self.db.conn)
                .await
                .unwrap()
                .unwrap();
            let mut am = row.into_active_model();
            am.parent_id = Set(Some(parent));
            am.kind = Set(crate::db::entities::conversation::ConversationKind::Delegate);
            am.update(&self.db.conn).await.unwrap();
        }
    }

    /// 完成标准 9：三种卡各查一次；没在等时是 `none`。
    #[tokio::test]
    async fn get_pending_prompt_reports_each_card_and_none() {
        let f = fixture().await;
        let idle = f.target().await;
        let none = f.answers.pending_prompt(f.caller, idle).await.unwrap();
        assert_eq!(none.status, "none");
        assert!(none.prompt.is_none());
        let wire = serde_json::to_value(&none).unwrap();
        assert!(wire.get("prompt_id").is_none(), "{wire}");

        for which in ["permission", "question", "plan"] {
            let (id, prompt_id) = f.waiting_on(which).await;
            let report = f.answers.pending_prompt(f.caller, id).await.unwrap();
            assert_eq!(report.status, "waiting");
            assert_eq!(report.prompt_session_id, Some(id));
            assert!(!report.via_child);
            assert!(report.answer_allowed);
            let wire = serde_json::to_value(&report).unwrap();
            assert_eq!(wire["kind"], which, "{wire}");
            assert_eq!(wire["prompt_id"], prompt_id.as_str());
        }
    }

    /// 子会话卡着、显示在父会话上的，返回子会话的。
    #[tokio::test]
    async fn get_pending_prompt_follows_a_waiting_child() {
        let f = fixture().await;
        let parent = f.target().await;
        let (child, prompt_id) = f.waiting_on("question").await;
        f.set_parent(child, parent).await;
        let report = f.answers.pending_prompt(f.caller, parent).await.unwrap();
        assert_eq!(report.status, "waiting");
        assert_eq!(report.prompt_session_id, Some(child));
        assert!(report.via_child);
        assert_eq!(report.prompt.as_ref().unwrap().prompt_id, prompt_id);

        // 在父会话上答，答的是子会话的卡。
        let done = f
            .answer(
                parent,
                &prompt_id,
                json!({ "db": "SQLite", "langs": ["Rust"] }),
            )
            .await
            .unwrap();
        assert_eq!(done.prompt_session_id, child);
        assert_eq!(f.driver.calls(), vec![format!("question conn-{child} q-1")]);
        assert_eq!(f.answers.records_for(parent).len(), 1);
        assert_eq!(f.answers.records_for(child).len(), 1);
    }

    /// 完成标准 9：权限请求代答，来源记成「调度员」并带着授权原话，留一条记录。
    #[tokio::test]
    async fn answering_a_permission_records_the_dispatcher_as_origin() {
        let f = fixture().await;
        let (id, prompt_id) = f.waiting_on("permission").await;
        let done = f.answer(id, &prompt_id, json!("deny")).await.unwrap();
        assert_eq!(done.status, "answered");
        assert_eq!(done.kind, "permission");
        assert_eq!(done.link, format!("codeg://session/{id}"));
        assert_eq!(
            f.driver.calls(),
            vec![format!("permission conn-{id} r-7 deny")]
        );
        assert_eq!(
            f.driver.origins.lock().unwrap().clone(),
            vec![PermissionAnswerOrigin::Dispatcher {
                authorization: "用户说：你帮我回".into()
            }]
        );
        let records = f.answers.records_for(id);
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].authorization, "用户说：你帮我回");
        assert_eq!(records[0].dispatcher_conversation_id, f.caller);
        assert_eq!(records[0].prompt_id, prompt_id);
        assert!(
            records[0].answer.contains("Reject"),
            "{}",
            records[0].answer
        );
        // 选项名也认。
        let (id2, prompt_id2) = f.waiting_on("permission").await;
        f.answer(id2, &prompt_id2, json!("Allow")).await.unwrap();
        assert_eq!(
            f.driver.calls().last().unwrap(),
            &format!("permission conn-{id2} r-7 allow")
        );
    }

    /// 完成标准 9：提问代答，答案按问题编号对上。
    #[tokio::test]
    async fn answering_a_question_maps_labels_to_questions() {
        let f = fixture().await;
        let (id, prompt_id) = f.waiting_on("question").await;
        f.answer(
            id,
            &prompt_id,
            json!({ "db": "Postgres", "langs": ["Rust", "TS"] }),
        )
        .await
        .unwrap();
        let sent = f.driver.questions.lock().unwrap().clone();
        assert_eq!(sent.len(), 1);
        assert!(!sent[0].declined);
        let labels: Vec<(String, Vec<String>)> = sent[0]
            .answers
            .iter()
            .map(|a| (a.question_id.clone(), a.labels.clone()))
            .collect();
        assert_eq!(
            labels,
            vec![
                ("db".to_string(), vec!["Postgres".to_string()]),
                (
                    "langs".to_string(),
                    vec!["Rust".to_string(), "TS".to_string()]
                ),
            ]
        );
        assert_eq!(f.answers.records_for(id)[0].kind, "question");
    }

    /// 提问的答案不完整、单选给了两个：拒绝，卡不动。
    #[tokio::test]
    async fn a_bad_question_answer_is_refused() {
        let f = fixture().await;
        let (id, prompt_id) = f.waiting_on("question").await;
        for bad in [
            json!({ "db": "SQLite" }),
            json!({ "db": ["SQLite", "Postgres"], "langs": ["Rust"] }),
            json!({ "db": "SQLite", "langs": ["Rust"], "nope": "x" }),
            json!(42),
        ] {
            let err = f.answer(id, &prompt_id, bad.clone()).await.unwrap_err();
            assert_eq!(err.status, "refused", "{bad}: {}", err.message);
        }
        assert!(f.driver.calls().is_empty());
    }

    /// 完成标准 9：计划同意，或者打回加意见。
    #[tokio::test]
    async fn answering_a_plan_approves_or_requests_changes() {
        let f = fixture().await;
        let (id, prompt_id) = f.waiting_on("plan").await;
        f.answer(id, &prompt_id, json!("approve")).await.unwrap();
        let (id2, prompt_id2) = f.waiting_on("plan").await;
        f.answer(
            id2,
            &prompt_id2,
            json!({ "decision": "request_changes", "feedback": "先写测试" }),
        )
        .await
        .unwrap();
        let plans = f.driver.plans.lock().unwrap().clone();
        assert_eq!(plans[0].decision, PlanApprovalDecision::Approve);
        assert_eq!(plans[1].decision, PlanApprovalDecision::RequestChanges);
        assert_eq!(plans[1].feedback.as_deref(), Some("先写测试"));
        let (id3, prompt_id3) = f.waiting_on("plan").await;
        let err = f
            .answer(id3, &prompt_id3, json!("maybe"))
            .await
            .unwrap_err();
        assert_eq!(err.status, "refused");
    }

    /// 完成标准 9：`prompt_id` 对不上（卡换了、答过了、本来就不在等）一律 `stale`。
    #[tokio::test]
    async fn a_mismatched_prompt_id_is_stale() {
        let f = fixture().await;
        let (id, prompt_id) = f.waiting_on("permission").await;
        let err = f
            .answer(id, "permission:conn-old:r-1", json!("allow"))
            .await
            .unwrap_err();
        assert_eq!(err.status, "stale");
        f.answer(id, &prompt_id, json!("allow")).await.unwrap();
        // 答过一次，卡没了：再答同一张就是 stale，不会去答别的。
        let again = f.answer(id, &prompt_id, json!("allow")).await.unwrap_err();
        assert_eq!(again.status, "stale");
        let idle = f.target().await;
        let err = f
            .answer(idle, "question:q-1", json!("x"))
            .await
            .unwrap_err();
        assert_eq!(err.status, "stale");
        assert_eq!(f.driver.calls().len(), 1);
    }

    /// 完成标准 9：开关关了是 `not_allowed`，卡不动；默认开。
    #[tokio::test]
    async fn answering_is_not_allowed_when_switched_off() {
        let f = fixture().await;
        assert!(load_dispatch_settings(&f.db.conn).await.allow_answer);
        let (id, prompt_id) = f.waiting_on("permission").await;
        set_dispatch_settings_core(
            &f.db.conn,
            &EventEmitter::Noop,
            DispatchSettingsPatch {
                allow_answer: Some(false),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(!load_dispatch_settings(&f.db.conn).await.allow_answer);
        let err = f.answer(id, &prompt_id, json!("allow")).await.unwrap_err();
        assert_eq!(err.status, "not_allowed");
        // #3540：提醒调度员开关随时会重新打开，说关着之前先再查一次。
        assert!(
            err.message.contains("call get_pending_prompt again"),
            "{}",
            err.message
        );
        assert!(f.driver.calls().is_empty());
        // 关着时查照样能查，并说明不能代答。
        let report = f.answers.pending_prompt(f.caller, id).await.unwrap();
        assert_eq!(report.status, "waiting");
        assert!(!report.answer_allowed);
    }

    /// 完成标准 9：授权原话为空时被拒；不能答自己的、已删除的会话。
    #[tokio::test]
    async fn empty_authorization_self_and_deleted_are_refused() {
        let f = fixture().await;
        let (id, prompt_id) = f.waiting_on("permission").await;
        for blank in ["", "   "] {
            let err = f
                .answers
                .answer(f.caller, id, &prompt_id, &json!("allow"), blank)
                .await
                .unwrap_err();
            assert_eq!(err.status, "refused");
            assert!(
                err.message.contains("user_authorization"),
                "{}",
                err.message
            );
        }
        let own = f
            .answers
            .answer(f.caller, f.caller, "x", &json!("allow"), "ok")
            .await
            .unwrap_err();
        assert_eq!(own.status, "refused");
        assert!(f.answers.pending_prompt(f.caller, f.caller).await.is_err());

        let row = conv_entity::Entity::find_by_id(id)
            .one(&f.db.conn)
            .await
            .unwrap()
            .unwrap();
        let mut am = row.into_active_model();
        am.deleted_at = Set(Some(Utc::now()));
        am.update(&f.db.conn).await.unwrap();
        let gone = f.answer(id, &prompt_id, json!("allow")).await.unwrap_err();
        assert_eq!(gone.status, "refused");
        assert!(gone.message.contains("No session"), "{}", gone.message);
        assert!(f.answers.pending_prompt(f.caller, id).await.is_err());
        assert!(f.driver.calls().is_empty());
    }

    /// 已定的决定 18：授权原话正好 2000 字能答，原样完整记下；2001 字直接拒绝，不答、不记。
    #[tokio::test]
    async fn authorization_over_the_limit_is_refused_not_truncated() {
        let f = fixture().await;
        let (id, prompt_id) = f.waiting_on("permission").await;
        let too_long: String = "授".repeat(AUTHORIZATION_MAX_CHARS + 1);
        let err = f
            .answers
            .answer(f.caller, id, &prompt_id, &json!("allow"), &too_long)
            .await
            .unwrap_err();
        assert_eq!(err.status, "refused");
        assert!(err.message.contains("授权原话太长"), "{}", err.message);
        assert!(f.driver.calls().is_empty());
        assert!(f.answers.records_for(id).is_empty());

        // 正好 2000 字（首尾的空白去掉不算）：能答，记录和审批来源里一字不差。
        let exact: String = format!("「{}」", "权".repeat(AUTHORIZATION_MAX_CHARS - 2));
        assert_eq!(exact.chars().count(), AUTHORIZATION_MAX_CHARS);
        f.answers
            .answer(
                f.caller,
                id,
                &prompt_id,
                &json!("allow"),
                &format!("  {exact}\n"),
            )
            .await
            .unwrap();
        assert_eq!(
            f.driver.origins.lock().unwrap().clone(),
            vec![PermissionAnswerOrigin::Dispatcher {
                authorization: exact.clone()
            }]
        );
        let records = f.answers.records_for(id);
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].authorization, exact);
    }

    /// 权限请求的选项编号对不上：拒绝并列出可选项。
    #[tokio::test]
    async fn an_unknown_permission_option_lists_the_options() {
        let f = fixture().await;
        let (id, prompt_id) = f.waiting_on("permission").await;
        let err = f.answer(id, &prompt_id, json!("yes")).await.unwrap_err();
        assert_eq!(err.status, "refused");
        assert!(err.message.contains("allow") && err.message.contains("deny"));
        assert!(f.driver.calls().is_empty());
    }

    /// 已定的决定 18：调度员读完卡、提交前，用户已经在界面上答掉了这张卡：
    /// 回 `stale`，不报成功，代答记录里没有这一条。三种卡都一样。
    #[tokio::test]
    async fn a_card_answered_by_the_user_first_is_stale_and_not_recorded() {
        let answers = [
            ("permission", json!("allow")),
            ("question", json!({ "db": "SQLite", "langs": ["Rust"] })),
            ("plan", json!("approve")),
        ];
        for (which, answer) in answers {
            let f = fixture().await;
            let (id, prompt_id) = f.waiting_on(which).await;
            *f.driver.beaten.lock().unwrap() = true;
            let err = f.answer(id, &prompt_id, answer).await.unwrap_err();
            assert_eq!(err.status, "stale", "{which}: {err:?}");
            assert!(f.answers.records_for(id).is_empty(), "{which}");
        }
    }

    // -------- 巡检设置（#1910 完成标准 4） ------------------------------------

    /// 没存过时：代答开、巡检开、20 分钟、60 分钟。
    #[tokio::test]
    async fn watch_settings_default_when_never_saved() {
        let db = fresh_in_memory_db().await;
        let s = load_dispatch_settings(&db.conn).await;
        assert!(s.allow_answer);
        assert!(s.watch_enabled);
        assert_eq!(s.watch_stall_minutes, 20);
        assert_eq!(s.watch_heartbeat_minutes, 60);
        assert_eq!(s, DispatchSettings::default());
    }

    /// 老客户端只发 `{allow_answer}`：巡检三项不变；只改一项巡检设置时别的项不变。
    #[tokio::test]
    async fn a_partial_update_keeps_the_other_settings() {
        let db = fresh_in_memory_db().await;
        let saved = set_dispatch_settings_core(
            &db.conn,
            &EventEmitter::Noop,
            DispatchSettingsPatch {
                watch_enabled: Some(false),
                watch_stall_minutes: Some(30),
                watch_heartbeat_minutes: Some(0),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(!saved.watch_enabled);
        assert_eq!(saved.watch_stall_minutes, 30);
        assert_eq!(saved.watch_heartbeat_minutes, 0);
        assert!(saved.allow_answer);

        // 老客户端的请求体：只有 allow_answer。
        let old_client: DispatchSettingsPatch =
            serde_json::from_value(json!({ "allow_answer": false })).unwrap();
        let saved = set_dispatch_settings_core(&db.conn, &EventEmitter::Noop, old_client)
            .await
            .unwrap();
        assert!(!saved.allow_answer);
        assert!(!saved.watch_enabled);
        assert_eq!(saved.watch_stall_minutes, 30);
        assert_eq!(saved.watch_heartbeat_minutes, 0);

        let saved = set_dispatch_settings_core(
            &db.conn,
            &EventEmitter::Noop,
            DispatchSettingsPatch {
                watch_stall_minutes: Some(0),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(saved.watch_stall_minutes, 0);
        assert_eq!(saved.watch_heartbeat_minutes, 0);
        assert!(!saved.watch_enabled);
        assert!(!saved.allow_answer);
        assert_eq!(load_dispatch_settings(&db.conn).await, saved);
    }

    /// 超出范围报错、什么都不存（同一次请求里合法的项也不存）；边界值和 0 能存。
    #[tokio::test]
    async fn out_of_range_minutes_are_refused_and_nothing_is_saved() {
        let db = fresh_in_memory_db().await;
        for patch in [
            DispatchSettingsPatch {
                allow_answer: Some(false),
                watch_stall_minutes: Some(4),
                ..Default::default()
            },
            DispatchSettingsPatch {
                watch_enabled: Some(false),
                watch_stall_minutes: Some(241),
                ..Default::default()
            },
            DispatchSettingsPatch {
                watch_stall_minutes: Some(30),
                watch_heartbeat_minutes: Some(14),
                ..Default::default()
            },
            DispatchSettingsPatch {
                watch_heartbeat_minutes: Some(1441),
                ..Default::default()
            },
        ] {
            let err = set_dispatch_settings_core(&db.conn, &EventEmitter::Noop, patch.clone())
                .await
                .unwrap_err();
            assert!(err.message.contains("minutes"), "{patch:?}: {err:?}");
            assert_eq!(
                load_dispatch_settings(&db.conn).await,
                DispatchSettings::default(),
                "{patch:?}"
            );
        }
        for (stall, heartbeat) in [(5, 15), (240, 1440), (0, 0)] {
            let saved = set_dispatch_settings_core(
                &db.conn,
                &EventEmitter::Noop,
                DispatchSettingsPatch {
                    watch_stall_minutes: Some(stall),
                    watch_heartbeat_minutes: Some(heartbeat),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            assert_eq!(saved.watch_stall_minutes, stall);
            assert_eq!(saved.watch_heartbeat_minutes, heartbeat);
        }
    }

    /// 存坏了（不是数、超出范围、不是布尔）的项用默认值，别的项照读。
    #[tokio::test]
    async fn corrupt_watch_settings_fall_back_to_defaults() {
        let db = fresh_in_memory_db().await;
        app_metadata_service::upsert_value(&db.conn, KEY_WATCH_ENABLED, "maybe")
            .await
            .unwrap();
        app_metadata_service::upsert_value(&db.conn, KEY_WATCH_STALL_MINUTES, "abc")
            .await
            .unwrap();
        app_metadata_service::upsert_value(&db.conn, KEY_WATCH_HEARTBEAT_MINUTES, "3")
            .await
            .unwrap();
        app_metadata_service::upsert_value(&db.conn, KEY_ALLOW_ANSWER, "false")
            .await
            .unwrap();
        let s = load_dispatch_settings(&db.conn).await;
        assert!(!s.allow_answer);
        assert!(s.watch_enabled);
        assert_eq!(s.watch_stall_minutes, 20);
        assert_eq!(s.watch_heartbeat_minutes, 60);
        app_metadata_service::upsert_value(&db.conn, KEY_WATCH_STALL_MINUTES, "-5")
            .await
            .unwrap();
        app_metadata_service::upsert_value(&db.conn, KEY_WATCH_HEARTBEAT_MINUTES, "99999")
            .await
            .unwrap();
        let s = load_dispatch_settings(&db.conn).await;
        assert_eq!(s.watch_stall_minutes, 20);
        assert_eq!(s.watch_heartbeat_minutes, 60);
    }

    /// 改了照旧发 `dispatch-settings://changed`，带存完以后的整份设置。
    #[test]
    fn the_settings_serialize_with_all_four_fields() {
        let v = serde_json::to_value(DispatchSettings::default()).unwrap();
        assert_eq!(
            v,
            json!({
                "allow_answer": true,
                "watch_enabled": true,
                "watch_stall_minutes": 20,
                "watch_heartbeat_minutes": 60
            })
        );
    }
}
