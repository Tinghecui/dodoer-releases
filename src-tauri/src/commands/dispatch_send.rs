//! 调度员（#1730 第 3 行）：`send_to_session`（排队 / 插话 / 打断）、后端排队、
//! `wait_sessions`。
//!
//! 碰连接的几步（看目标现在在不在跑、恢复没有连接的会话、发话、插话、停止、
//! 连接上有动静时叫醒）都在 [`SessionDriver`] 后面：生产上是 [`ManagerDriver`]，
//! 测试里换成桩。排队在内存里走（[`DispatchSessions`]），每次变化写一遍库
//! （[`super::dispatch_queue_store`]）：codeg 重启后 [`DispatchSessions::restore_queue`]
//! 读回来接着发，排队编号照旧能在 `wait_sessions` 里查。
//!
//! 调用者是不是调度员，由 `DelegationListener::require_dispatcher` 在调用时查过了
//! 才会到这里。不限制同时在跑的会话数（已定的决定 4）。

use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::Serialize;
use tokio::sync::broadcast;

use crate::acp::delegation::transport::DispatchSendMode;
use crate::acp::manager::ConnectionManager;
use crate::acp::session_info::{LiveSessionSource, LiveSnapshot, SessionLive};
use crate::acp::types::PromptInputBlock;
use crate::db::entities::conversation::ConversationKind;
use crate::db::service::conversation_service;
use crate::db::AppDatabase;
use crate::models::DbConversationSummary;
use crate::web::event_bridge::{emit_event, EventEmitter};

use super::dispatch_tools::FROM_DISPATCHER;
use super::dispatch_watch::WatchFact;
use super::dispatch_watch::{DirectUserRecord, DIRECT_USER_HOLD};

/// `wait_sessions` 一次最多等这么多个会话。
pub const WAIT_MAX_SESSIONS: usize = 20;
/// `wait_ms` 不给时等多久。
pub const WAIT_MS_DEFAULT: u64 = 120_000;
/// `wait_ms` 的上限。
pub const WAIT_MS_MAX: u64 = 600_000;
/// `interrupt` 停掉这一轮以后最多等它停下这么久。
pub const INTERRUPT_TIMEOUT: Duration = Duration::from_secs(30);
/// `last_reply` 最多这么多个字符。
pub const LAST_REPLY_MAX_CHARS: usize = 2_000;
/// 排队在等的消息有变化时发给界面的事件（第 6 行的排队提示用）。
pub const DISPATCH_QUEUE_CHANGED_EVENT: &str = "dispatch-queue://changed";
/// 已经发出、丢掉的排队记录最多留这么多条（给 `wait_sessions` 报状态）。
const FINISHED_KEEP: usize = 500;
/// `wait_sessions` 每个会话最多报这么多条排队记录（新的在后）。
const QUEUE_REPORT_MAX: usize = 20;
/// #2705：用户取消的那条，原因里带原文的前这么多个字符。
const CANCELLED_REASON_EXCERPT_CHARS: usize = 60;
/// 排队的消息在等目标空下来时，除了连接事件，隔这么久也再看一眼：防止某种
/// 没有事件的收尾（比如后台那一轮悄悄结束）让消息一直卡着。
const QUEUE_RECHECK: Duration = Duration::from_secs(15);
/// 恢复会话时连接的属主，和 `start_session` 一样。
const OWNER_LABEL: &str = "dispatcher";
/// 会话链接的前缀，和 `list_sessions` 的 `link` 一样。
const SESSION_LINK_PREFIX: &str = "codeg://session/";
/// `wait_sessions` 报给调度员的事，每个会话记最近这么多件（巡检去重用）。
const TOLD_KEEP: usize = 16;
/// 重启后读回的排队消息，过这么久才开始发：让页面先把开着的会话重新连上，排队
/// 发到页面那条连接上，不另起一条（和 #2764 一类的「两条连接续同一个会话」）。
const RESTORE_GRACE: Duration = Duration::from_secs(20);

// -------- 碰连接的几步 -------------------------------------------------------

/// 目标会话这一刻的样子：看它最新那条没断开的连接。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TargetNow {
    /// 能用来发话的连接（没断开、没出错）；`None` 时要先恢复会话。
    pub conn_id: Option<String>,
    /// 有一轮在跑。
    pub running: bool,
    /// 这个会话自己卡在权限、提问或计划审批上。
    pub awaiting: bool,
    /// 上一轮结束的时间。
    pub turn_ended_at: Option<DateTime<Utc>>,
    /// 上一轮 agent 最后一段文字。
    pub last_reply: Option<String>,
    /// 连接最近报的错。
    pub error: Option<String>,
    /// #1993：用户最近一次亲自在这个会话里发话（这条连接上记的，和巡检同一个口径）。
    pub direct_user: Option<DirectUserRecord>,
}

impl TargetNow {
    /// 在跑或者在等用户（权限、提问、计划）。用户排队消息（`message_queue`）也按这个口径等。
    pub(crate) fn busy(&self) -> bool {
        self.running || self.awaiting
    }
}

/// [`SessionDriver`] 发话、插话失败的原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DriverError {
    /// 目标有一轮在跑（`AcpError::TurnInProgress`）。
    Busy,
    /// 插话时目标没有在跑的一轮（`AcpError::NoActiveTurn`）。
    NoActiveTurn,
    /// 这个会话没有插话的通道（`AcpError::FeedbackDisabled`）。
    SteerUnavailable,
    Other(String),
}

impl std::fmt::Display for DriverError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Busy => f.write_str("a turn is already running"),
            Self::NoActiveTurn => f.write_str("no turn is running"),
            Self::SteerUnavailable => f.write_str("this session cannot take a mid-turn note"),
            Self::Other(message) => f.write_str(message),
        }
    }
}

#[async_trait]
pub trait SessionDriver: Send + Sync {
    /// 目标会话这一刻的样子。
    async fn now(&self, conversation_id: i32) -> TargetNow;
    /// 所有会话的实时状态（`wait_sessions` 的 `live` 用，和 `list_sessions` 同一份）。
    async fn live(&self) -> LiveSnapshot;
    /// 目标没有活着的连接：起一条连接接着原来的 agent 会话，返回连接编号。
    async fn resume(&self, conversation: &DbConversationSummary) -> Result<String, String>;
    /// 把 `text` 作为一条普通消息发给 `conn_id`。
    async fn send(
        &self,
        conn_id: &str,
        folder_id: i32,
        conversation_id: i32,
        text: String,
    ) -> Result<(), DriverError>;
    /// 把 `text` 送进正在跑的这一轮。
    async fn steer(&self, conn_id: &str, text: String) -> Result<(), DriverError>;
    /// 停掉这一轮（和界面上点停止同一条路）。
    async fn cancel(&self, conn_id: &str) -> Result<(), String>;
    /// 连接上有动静（一轮结束、开始等人、出错、状态变了）时收到一个 `()`。
    fn wakes(&self) -> broadcast::Receiver<()>;
}

/// 生产上的 [`SessionDriver`]。
pub struct ManagerDriver {
    db: AppDatabase,
    emitter: EventEmitter,
    manager: ConnectionManager,
    data_dir: PathBuf,
    wakes: broadcast::Sender<()>,
}

impl ManagerDriver {
    /// 接上连接管理器，并起一个任务把进程内事件总线上相关的事件转成叫醒。
    /// 只订阅这一次：每个等待的调用订阅的是这里的 `wakes`，调用结束就退订。
    pub fn new(
        db: AppDatabase,
        emitter: EventEmitter,
        manager: ConnectionManager,
        data_dir: PathBuf,
        bus: &crate::acp::InternalEventBus,
    ) -> Self {
        let (wakes, _) = broadcast::channel(64);
        let mut events = bus.subscribe();
        let tx = wakes.clone();
        tokio::spawn(async move {
            use tokio::sync::broadcast::error::RecvError;
            loop {
                match events.recv().await {
                    Ok(envelope) => {
                        if wakes_dispatcher(&envelope.payload) {
                            let _ = tx.send(());
                        }
                    }
                    // 落后了就当有动静，大家各自再看一眼。
                    Err(RecvError::Lagged(_)) => {
                        let _ = tx.send(());
                    }
                    Err(RecvError::Closed) => break,
                }
            }
        });
        Self {
            db,
            emitter,
            manager,
            data_dir,
            wakes,
        }
    }

    /// 连接管理器和数据库（用户排队消息的 driver 用）。
    pub(crate) fn manager(&self) -> &ConnectionManager {
        &self.manager
    }

    pub(crate) fn db(&self) -> &AppDatabase {
        &self.db
    }

    /// 起一条连接接着会话原来的 agent 会话，属主写 `owner`。错误保留原样（用户排队消息
    /// 要分出「没登录」）。调度员的 [`SessionDriver::resume`] 和用户排队消息共用。
    pub(crate) async fn resume_as(
        &self,
        conversation: &DbConversationSummary,
        owner: &str,
    ) -> Result<String, crate::acp::error::AcpError> {
        use crate::acp::error::AcpError;
        // 照聊天频道恢复会话的做法（`chat_channel::session_commands` 的
        // `spawn_chat_connection_for_conversation`）：接着原来的 agent 会话起连接，
        // 发的时候 `send_prompt_linked` 把连接认回这个会话。
        let folder = crate::db::service::folder_service::get_folder_by_id(
            &self.db.conn,
            conversation.folder_id,
        )
        .await
        // `InvalidInput` 显示的就是原文：调度员看到的错误和原来一字不差。
        .map_err(|e| AcpError::InvalidInput(e.to_string()))?
        .ok_or_else(|| AcpError::InvalidInput("the session's folder is gone".to_string()))?;
        let runtime_env = crate::commands::acp::build_session_runtime_env(
            &self.db,
            conversation.agent_type,
            conversation.external_id.as_deref(),
            &self.data_dir,
        )
        .await?;
        crate::commands::acp::verify_agent_installed(conversation.agent_type).await?;
        // 和页面重连同一个口径（`session_prefs`）：接着的会话套它自己记下的
        // 模型和模式。不套的话连接起在智能体的默认模型上，`record_current`
        // 又把这个默认记成会话自己的，下次页面重连也跟着变（调度员一直回到
        // Fable）。
        let prefs = crate::acp::session_prefs::resolve_connect_prefs(
            &self.db.conn,
            conversation.agent_type,
            conversation.external_id.as_deref(),
            None,
            BTreeMap::new(),
        )
        .await;
        self.manager
            .spawn_agent(
                conversation.agent_type,
                Some(folder.path.clone()),
                conversation.external_id.clone(),
                runtime_env,
                owner.to_string(),
                self.emitter.clone(),
                prefs.mode_id,
                prefs.config_values,
            )
            .await
    }
}

/// 哪些连接事件可能改变 [`TargetNow`]。
fn wakes_dispatcher(event: &crate::acp::types::AcpEvent) -> bool {
    use crate::acp::types::AcpEvent;
    matches!(
        event,
        AcpEvent::TurnComplete { .. }
            | AcpEvent::StatusChanged { .. }
            | AcpEvent::Error { .. }
            | AcpEvent::SessionFailure { .. }
            | AcpEvent::ConversationLinked { .. }
            | AcpEvent::ConversationStatusChanged { .. }
            | AcpEvent::BackgroundTurn { .. }
            | AcpEvent::PermissionRequest { .. }
            | AcpEvent::PermissionResolved { .. }
            | AcpEvent::QuestionRequest { .. }
            | AcpEvent::QuestionResolved { .. }
            | AcpEvent::PlanApprovalRequest { .. }
            | AcpEvent::PlanApprovalResolved { .. }
            | AcpEvent::UserMessage { .. }
    )
}

#[async_trait]
impl SessionDriver for ManagerDriver {
    async fn now(&self, conversation_id: i32) -> TargetNow {
        use crate::acp::types::ConnectionStatus;
        let read = self
            .manager
            .read_newest_for_conversation(conversation_id, |s| {
                let errored = s.status == ConnectionStatus::Error;
                let now = TargetNow {
                    conn_id: None,
                    running: !errored
                        && (s.turn_in_flight || s.status == ConnectionStatus::Prompting),
                    awaiting: !errored && crate::acp::awaiting::blocking_prompt(s).is_some(),
                    turn_ended_at: s.turn_ended_at,
                    last_reply: s.last_assistant_text.clone(),
                    error: s.last_error.as_ref().map(|e| e.message.clone()),
                    direct_user: super::dispatch_watch::direct_user_of(s),
                };
                (now, errored)
            })
            .await;
        match read {
            Some((conn_id, (mut now, errored))) => {
                if !errored {
                    now.conn_id = Some(conn_id);
                }
                now
            }
            None => TargetNow::default(),
        }
    }

    async fn live(&self) -> LiveSnapshot {
        crate::commands::session_info::ConnectionManagerLiveSessions {
            manager: Arc::new(self.manager.clone_ref()),
        }
        .snapshot()
        .await
    }

    async fn resume(&self, conversation: &DbConversationSummary) -> Result<String, String> {
        // 页面自己连着这个智能体会话（刷新、重启后接上、还没发过消息，`now` 看不到）：
        // 发到它上面，不另起一条续同一个会话（和用户排队区 #3188 同一个口径）。
        if let Some(conn_id) =
            super::message_queue::same_session_connection(&self.manager, &self.db, conversation)
                .await
        {
            return Ok(conn_id);
        }
        self.resume_as(conversation, OWNER_LABEL)
            .await
            .map_err(|e| e.to_string())
    }

    async fn send(
        &self,
        conn_id: &str,
        folder_id: i32,
        conversation_id: i32,
        text: String,
    ) -> Result<(), DriverError> {
        use crate::acp::error::AcpError;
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
            .map(|_| ())
            .map_err(|e| match e {
                AcpError::TurnInProgress => DriverError::Busy,
                other => DriverError::Other(other.to_string()),
            })
    }

    async fn steer(&self, conn_id: &str, text: String) -> Result<(), DriverError> {
        use crate::acp::error::AcpError;
        self.manager
            .submit_feedback(conn_id, text, None)
            .await
            .map(|_| ())
            .map_err(|e| match e {
                AcpError::NoActiveTurn => DriverError::NoActiveTurn,
                AcpError::FeedbackDisabled => DriverError::SteerUnavailable,
                other => DriverError::Other(other.to_string()),
            })
    }

    async fn cancel(&self, conn_id: &str) -> Result<(), String> {
        self.manager
            .cancel(&self.db.conn, conn_id)
            .await
            .map_err(|e| e.to_string())
    }

    fn wakes(&self) -> broadcast::Receiver<()> {
        self.wakes.subscribe()
    }
}

// -------- 排队 ---------------------------------------------------------------

/// 一条排队消息的状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueStatus {
    Waiting,
    Sent,
    Dropped,
}

/// 调度员排队的一条消息。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct QueuedMessage {
    pub queue_id: String,
    pub session_id: i32,
    /// 调度员给的原文，不带开头那一行「〔来自调度员〕」。
    pub text: String,
    pub created_at: DateTime<Utc>,
    pub status: QueueStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// 发给界面的 [`DISPATCH_QUEUE_CHANGED_EVENT`]：这个会话里还在等的排队消息。
#[derive(Debug, Clone, Serialize)]
pub struct DispatchQueueChange {
    pub conversation_id: i32,
    pub items: Vec<QueuedMessage>,
}

#[derive(Default)]
struct QueueBook {
    items: Vec<QueuedMessage>,
    /// 有排队任务在跑的目标会话。
    pumping: HashSet<i32>,
    next: u64,
}

// -------- send_to_session / wait_sessions -----------------------------------

/// `send_to_session` 的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SendResult {
    Sent,
    Queued,
    Steered,
    InterruptedAndSent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SendOutcome {
    pub session_id: i32,
    pub link: String,
    pub result: SendResult,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue_id: Option<String>,
    /// 目标原来没有活着的连接，先恢复了会话。
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub resumed: bool,
    /// 排队（`queued`）时它在等什么，只有排队才有（#3454）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub waiting_on: Option<QueuedBehind>,
}

/// 排队的消息在等什么：调度员靠它跟用户说清会话是在跑还是停在等用户（#3454）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum QueuedBehind {
    /// 会话停在权限请求、提问或计划审批上，要用户在那个会话里答了才会发。
    AwaitingUser,
    /// 会话有一轮在跑，这一轮结束才会发。
    RunningTurn,
    /// 会话空着，但前面还有调度员排着的消息，按顺序发。
    EarlierQueued,
}

impl QueuedBehind {
    /// 按目标这一刻的样子判断排队在等什么；卡在用户身上的优先（一边跑一边等批准时，
    /// 用户不答这一轮也结束不了）。
    fn of(now: &TargetNow) -> Self {
        if now.awaiting {
            Self::AwaitingUser
        } else if now.running {
            Self::RunningTurn
        } else {
            Self::EarlierQueued
        }
    }
}

/// `wait_sessions` 为什么返回。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WaitReason {
    /// 有会话这一轮结束、开始等人、出错，或者有排队消息发出、丢弃。
    Changed,
    /// 等到 `wait_ms` 也没动静。
    Timeout,
    /// 一开始就没有在跑的会话、也没有在等的排队消息，没什么可等的。
    NothingRunning,
}

/// `wait_sessions` 里一条排队记录。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct QueueEntry {
    pub queue_id: String,
    pub status: QueueStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// `wait_sessions` 里一个会话。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WaitedSession {
    pub session_id: i32,
    pub link: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub live: Option<SessionLive>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_ended_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_reply: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub queue: Vec<QueueEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WaitOutcome {
    pub reason: WaitReason,
    pub sessions: Vec<WaitedSession>,
}

/// 等待时看的那几样。
#[derive(Debug, Clone, PartialEq, Eq)]
struct Observed {
    now: TargetNow,
    queue: Vec<QueueEntry>,
}

/// 排着的一条为什么没发（巡检消息里按它写）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QueueDropWhy {
    /// #1993：排队以后用户亲自在这个会话里说了话。
    UserTookOver,
    /// #2705：用户在会话里点了取消。
    UserCancelled,
    /// 轮到它发的时候出错了（恢复不了会话、会话删了、智能体报错），带原文。
    SendFailed(String),
    /// codeg 重启时它正在发：不知道发出去没有，没有补发。
    InterruptedByRestart,
    /// codeg 重启后读回来，已经排了这么多小时，作废了。
    ExpiredAfterRestart { hours: i64 },
}

/// #1993：排队以后用户亲自接手、没发出去的一条，交给巡检在下一条消息里报；
/// #2705：用户在会话里取消的一条也一样。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DroppedForWatch {
    pub session_id: i32,
    pub queue_id: String,
    /// 调度员给的原文（不带「〔来自调度员〕」那一行）。
    pub text: String,
    pub why: QueueDropWhy,
}

/// #1993：用户亲自接手着一个会话（[`DIRECT_USER_HOLD`] 之内亲自说过话、之后没交还）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserTakeOver {
    pub at: DateTime<Utc>,
    pub excerpt: String,
    pub minutes_ago: i64,
    /// 还要等几分钟（向上取整，至少 1）。
    pub minutes_left: i64,
}

/// #1993：`record` 那次亲自发话到 `now` 还在 [`DIRECT_USER_HOLD`] 之内、而且晚于
/// 交还时间 `handed_back` 时，算用户还在接手。
fn user_take_over(
    record: Option<&DirectUserRecord>,
    handed_back: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> Option<UserTakeOver> {
    let record = record?;
    if handed_back.is_some_and(|back| record.at <= back) {
        return None;
    }
    let note =
        super::dispatch_watch::direct_user_note(Some(record.at), Some(&record.excerpt), now)?;
    let hold = chrono::Duration::from_std(DIRECT_USER_HOLD).unwrap_or_default();
    let left = hold - (now - record.at);
    let minutes_left = ((left.num_seconds() + 59) / 60).max(1);
    Some(UserTakeOver {
        at: note.at,
        excerpt: note.excerpt,
        minutes_ago: note.minutes_ago,
        minutes_left,
    })
}

/// #1993：排队以后用户亲自接手、被丢掉的那条记的原因。
const DROPPED_USER_TOOK_OVER: &str = "the user took over the session after it was queued";

/// codeg 重启时正在发的那条记的原因。
const DROPPED_INTERRUPTED_BY_RESTART: &str = "codeg restarted while this message was being \
     sent; it may or may not have reached the session, so it was not sent again \
     (codeg 重启时这条正在发，不确定发出去没有，没有补发)";

/// codeg 重启后读回来、排得太久作废的那条记的原因。
fn dropped_expired_after_restart(hours: i64) -> String {
    format!(
        "codeg restarted and this message had been queued for {hours} hours, too long to \
         still send; it was not sent (codeg 重启后发现这条已经排了 {hours} 小时，作废了，没有发)"
    )
}

/// #2867：被挡下时报错里列出的、排给这个会话却没发出去的消息，最多几条。
const UNSENT_IN_REFUSAL_MAX: usize = 3;

/// #2867：被挡下时报错里引用排队原文的前几个字。
const UNSENT_EXCERPT_CHARS: usize = 40;

/// #2867：被挡下时报错里引用的排队原文，每条取前几个字、加上书名号。
fn quote_queued(texts: &[String]) -> String {
    texts
        .iter()
        .map(|text| {
            let head: String = text.trim().chars().take(UNSENT_EXCERPT_CHARS).collect();
            let more = if text.trim().chars().count() > UNSENT_EXCERPT_CHARS {
                "…"
            } else {
                ""
            };
            format!("「{head}{more}」")
        })
        .collect::<Vec<_>>()
        .join("、")
}

/// #1993：用户接手时 `send_to_session` 回的错误。#2867：`unsent` 是排给这个会话、
/// 因为用户接手而没发出去的排队原文（已经丢掉的、还在等但也会被丢掉的），写明它们
/// 没发出去、已作废，免得调度员以为已经送达。#3422：`sent` 是排给这个会话、已经
/// 发出去的排队原文，写明它们照常送达、没有被作废，免得调度员以为要重发。
fn user_took_over_error(
    session_id: i32,
    took: &UserTakeOver,
    unsent: &[String],
    sent: &[String],
) -> String {
    let said = took.excerpt.trim();
    let said = if said.is_empty() {
        "（只发了附件，没有文字）".to_string()
    } else {
        format!("「{said}」")
    };
    let mut error = format!(
        "Session {session_id} is held by the user: 用户 {} 分钟前亲自在这个会话里说过话：{said}。\
         用户说的优先，{} 分钟内后端不让调度员往这个会话发话（发送、排队、插话、打断都不行），\
         还要等 {} 分钟。需要的话先问用户，用户同意后用 `watch_sessions` 的 `handback` 交还再发。",
        took.minutes_ago,
        DIRECT_USER_HOLD.as_secs() / 60,
        took.minutes_left
    );
    if !unsent.is_empty() {
        error.push_str(&format!(
            "你之前排给这个会话的 {} 没有发出去（用户接手后已作废），不会自动再发，\
             会话里也没有这条：不要对用户说已送达，如实告诉用户没发出去；\
             要发，先问用户，用户同意后 `handback` 交还再重新发。",
            quote_queued(unsent)
        ));
    }
    if !sent.is_empty() {
        error.push_str(&format!(
            "你之前排给这个会话的 {} 在用户接手前已经发出去了，照常算送达，没有被作废，\
             不要对用户说它没发、也不用重发。",
            quote_queued(sent)
        ));
    }
    error
}

/// 调度员的发话和排队。进程里一份，装在 `DispatchTools` 里。
pub struct DispatchSessions {
    db: AppDatabase,
    emitter: EventEmitter,
    driver: Arc<dyn SessionDriver>,
    book: StdMutex<QueueBook>,
    /// 排队记录有变化时收到一个 `()`（`wait_sessions` 用）。
    changes: broadcast::Sender<()>,
    /// 这个进程的排队编号里带的一段，和重启以前发的编号区分开。
    boot: String,
    interrupt_timeout: Duration,
    queue_recheck: Duration,
    /// 重启后读回的排队消息过多久才开始发（[`RESTORE_GRACE`]）。
    restore_grace: Duration,
    /// `wait_sessions` 报给调度员的一轮结束、卡、错误（#1910）：巡检发之前去掉这些，
    /// 调度员已经知道的不再报。只在内存。
    told: StdMutex<std::collections::HashMap<i32, std::collections::VecDeque<WatchFact>>>,
    /// #1993：调度员 `handback` 交还会话的时间。只在内存，重启清空。
    handed_back: StdMutex<std::collections::HashMap<i32, DateTime<Utc>>>,
    /// #1993：因为用户接手而丢掉、还没交给巡检的排队消息。
    dropped_for_watch: StdMutex<Vec<DroppedForWatch>>,
}

impl DispatchSessions {
    pub fn new(db: AppDatabase, emitter: EventEmitter, driver: Arc<dyn SessionDriver>) -> Self {
        let (changes, _) = broadcast::channel(64);
        let boot = uuid::Uuid::new_v4().simple().to_string()[..8].to_string();
        Self {
            db,
            emitter,
            driver,
            book: StdMutex::new(QueueBook::default()),
            changes,
            boot,
            interrupt_timeout: INTERRUPT_TIMEOUT,
            queue_recheck: QUEUE_RECHECK,
            restore_grace: RESTORE_GRACE,
            told: StdMutex::new(std::collections::HashMap::new()),
            handed_back: StdMutex::new(std::collections::HashMap::new()),
            dropped_for_watch: StdMutex::new(Vec::new()),
        }
    }

    /// 测试用：换掉打断的超时和排队的复查间隔。
    #[cfg(test)]
    fn with_timings(mut self, interrupt_timeout: Duration, queue_recheck: Duration) -> Self {
        self.interrupt_timeout = interrupt_timeout;
        self.queue_recheck = queue_recheck;
        self.restore_grace = Duration::ZERO;
        self
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, QueueBook> {
        self.book
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// `send_to_session`。`caller` 是调度员自己的对话。发成了（`sent` / `queued` /
    /// `steered` / `interrupted_and_sent`）就给目标打上「调度」标签，进巡检名单
    /// （#1910）；打不上只记警告，不影响发话结果。被拒的不打。
    pub async fn send_to_session(
        self: &Arc<Self>,
        caller: i32,
        session_id: i32,
        text: &str,
        mode: DispatchSendMode,
    ) -> Result<SendOutcome, String> {
        let sent = self
            .send_to_session_untagged(caller, session_id, text, mode)
            .await?;
        if let Err(e) =
            super::dispatch_tools::tag_for_watch(&self.db, &self.emitter, session_id).await
        {
            tracing::warn!(session_id, "[dispatcher] tag the session for watching: {e}");
        }
        Ok(sent)
    }

    async fn send_to_session_untagged(
        self: &Arc<Self>,
        caller: i32,
        session_id: i32,
        text: &str,
        mode: DispatchSendMode,
    ) -> Result<SendOutcome, String> {
        let text = text.trim();
        if text.is_empty() {
            return Err("`text` is required and must not be empty".to_string());
        }
        if session_id == caller {
            return Err("You cannot send a message to your own conversation.".to_string());
        }
        let row = conversation_service::get_by_id(&self.db.conn, session_id)
            .await
            .map_err(|_| {
                format!(
                    "No session with id {session_id}: it does not exist or was deleted. \
                     Find sessions with list_sessions."
                )
            })?;
        if row.parent_id.is_some() || row.kind == ConversationKind::Delegate {
            return Err(format!(
                "Session {session_id} is a delegated sub-session; message its parent session \
                 instead."
            ));
        }
        let body = format!("{FROM_DISPATCHER}\n{text}");
        let now = self.driver.now(session_id).await;
        // #1993：用户亲自接手着这个会话：四种发法都不做，不排队、不打标签。
        if let Some(took) = self.take_over_of(&row, &now).await {
            let (unsent, sent) = self.queued_on_take_over(session_id);
            return Err(user_took_over_error(session_id, &took, &unsent, &sent));
        }
        let outcome = |result, queue_id, resumed| SendOutcome {
            session_id,
            link: format!("{SESSION_LINK_PREFIX}{session_id}"),
            result,
            queue_id,
            resumed,
            waiting_on: None,
        };
        match mode {
            DispatchSendMode::Queue => {
                // 前面还有排着的，或者目标在忙：排到最后，按顺序发。
                if now.busy() || self.has_waiting(session_id) {
                    let queue_id = self.enqueue(session_id, text).await;
                    return Ok(SendOutcome {
                        waiting_on: Some(QueuedBehind::of(&now)),
                        ..outcome(SendResult::Queued, Some(queue_id), false)
                    });
                }
                match self.deliver(&row, &now, body).await {
                    Ok(resumed) => Ok(outcome(SendResult::Sent, None, resumed)),
                    // 刚看的时候空着，发的时候又忙了（比如自己续跑的一轮）：排队。
                    Err(DriverError::Busy) => {
                        let queue_id = self.enqueue(session_id, text).await;
                        Ok(SendOutcome {
                            waiting_on: Some(QueuedBehind::RunningTurn),
                            ..outcome(SendResult::Queued, Some(queue_id), false)
                        })
                    }
                    Err(e) => Err(send_failed(session_id, &e)),
                }
            }
            DispatchSendMode::Steer => {
                if let (Some(conn_id), true) = (now.conn_id.as_deref(), now.busy()) {
                    match self.driver.steer(conn_id, body.clone()).await {
                        Ok(()) => return Ok(outcome(SendResult::Steered, None, false)),
                        // 这一轮刚好结束了：当普通消息发（和界面一样）。
                        Err(DriverError::NoActiveTurn) => {}
                        Err(DriverError::SteerUnavailable) => {
                            return Err(format!(
                                "Session {session_id} cannot take a mid-turn note (its agent \
                                 has no steering channel). Use mode `queue` to send after this \
                                 turn, or `interrupt`."
                            ))
                        }
                        Err(e) => return Err(send_failed(session_id, &e)),
                    }
                }
                let now = self.driver.now(session_id).await;
                match self.deliver(&row, &now, body).await {
                    Ok(resumed) => Ok(outcome(SendResult::Sent, None, resumed)),
                    Err(e) => Err(send_failed(session_id, &e)),
                }
            }
            DispatchSendMode::Interrupt => {
                let mut result = SendResult::Sent;
                let mut now = now;
                if let (Some(conn_id), true) = (now.conn_id.clone(), now.busy()) {
                    // 先订阅再停，停下的事件不会漏掉。
                    let mut wakes = self.driver.wakes();
                    self.driver
                        .cancel(&conn_id)
                        .await
                        .map_err(|e| format!("Could not stop session {session_id}'s turn: {e}"))?;
                    now = self
                        .settle(session_id, &mut wakes, self.interrupt_timeout)
                        .await
                        .ok_or_else(|| {
                            format!(
                                "interrupt_timeout: session {session_id} was asked to stop but \
                                 had not stopped after {} seconds; the message was not sent.",
                                self.interrupt_timeout.as_secs()
                            )
                        })?;
                    result = SendResult::InterruptedAndSent;
                }
                match self.deliver(&row, &now, body).await {
                    Ok(resumed) => Ok(outcome(result, None, resumed)),
                    Err(e) => Err(send_failed(session_id, &e)),
                }
            }
        }
    }

    /// 等目标停下（不在跑、也不卡着），最多 `timeout`；停下了返回那一刻的样子。
    async fn settle(
        &self,
        session_id: i32,
        wakes: &mut broadcast::Receiver<()>,
        timeout: Duration,
    ) -> Option<TargetNow> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let now = self.driver.now(session_id).await;
            if !now.busy() {
                return Some(now);
            }
            tokio::select! {
                _ = wakes.recv() => {}
                _ = tokio::time::sleep_until(deadline) => return None,
            }
        }
    }

    /// 发一条普通消息：没有活着的连接就先恢复会话。返回是不是恢复过。
    /// 巡检往调度员对话里发提醒也走这里（#1910）。
    pub(crate) async fn deliver(
        &self,
        row: &DbConversationSummary,
        now: &TargetNow,
        body: String,
    ) -> Result<bool, DriverError> {
        let (conn_id, resumed) = match now.conn_id.clone() {
            Some(conn_id) => (conn_id, false),
            None => (
                self.driver
                    .resume(row)
                    .await
                    .map_err(|e| DriverError::Other(format!("could not resume it: {e}")))?,
                true,
            ),
        };
        self.driver
            .send(&conn_id, row.folder_id, row.id, body)
            .await
            .map(|()| resumed)
    }

    /// 会话这一刻的样子（巡检看调度员对话在不在跑、在不在等人用）。
    pub(crate) async fn target_now(&self, session_id: i32) -> TargetNow {
        self.driver.now(session_id).await
    }

    /// 连接上有动静时收到一个 `()`（巡检订阅，和等待用的是同一份事件总线）。
    pub(crate) fn wakes(&self) -> broadcast::Receiver<()> {
        self.driver.wakes()
    }

    /// 调度员通过 `wait_sessions` 已经知道会话 `session_id` 的这件事了吗。
    pub(crate) fn dispatcher_knows(&self, session_id: i32, fact: &WatchFact) -> bool {
        self.told
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&session_id)
            .is_some_and(|facts| facts.contains(fact))
    }

    /// #1993：调度员 `handback` 交还这些会话：记下交还时间，之后用户再亲自说话才又算接手。
    /// 没在接手的也照记，不报错。
    pub fn hand_back(&self, ids: &[i32]) {
        let now = Utc::now();
        let mut handed_back = self
            .handed_back
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for id in ids {
            handed_back.insert(*id, now);
        }
    }

    /// #1993：用户亲自接手会话 `session_id` 有几分钟了；没在接手是 `None`。
    pub async fn user_took_over_minutes_ago(&self, session_id: i32) -> Option<i64> {
        let row = conversation_service::get_by_id(&self.db.conn, session_id)
            .await
            .ok()?;
        let now = self.driver.now(session_id).await;
        self.take_over_of(&row, &now).await.map(|t| t.minutes_ago)
    }

    /// #1993：用户是不是亲自接手着这个会话。调度员文件夹里的对话（用户在调度员页面上
    /// 跟调度员说话）不算接手。
    async fn take_over_of(
        &self,
        row: &DbConversationSummary,
        now: &TargetNow,
    ) -> Option<UserTakeOver> {
        let record = now.direct_user.as_ref()?;
        let handed_back = self
            .handed_back
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&row.id)
            .copied();
        let took = user_take_over(Some(record), handed_back, Utc::now())?;
        if self.in_dispatcher_folder(row.folder_id).await {
            return None;
        }
        Some(took)
    }

    /// #2867：排给会话 `session_id`、因为用户接手没发出去的排队原文（最近的几条）：
    /// 已经因为用户接手丢掉的，和还在等的（用户接手着，排队任务一看就会丢掉它）。
    /// #3422：第二个是排给这个会话、已经发出去的排队原文（最近的几条）。
    /// 调度员交还过的，只算交还以后排的。
    fn queued_on_take_over(&self, session_id: i32) -> (Vec<String>, Vec<String>) {
        let handed_back = self
            .handed_back
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&session_id)
            .copied();
        let book = self.lock();
        let mut unsent = Vec::new();
        let mut sent = Vec::new();
        for i in book
            .items
            .iter()
            .filter(|i| i.session_id == session_id)
            .filter(|i| handed_back.is_none_or(|back| i.created_at > back))
        {
            match i.status {
                QueueStatus::Waiting => unsent.push(i.text.clone()),
                QueueStatus::Dropped if i.reason.as_deref() == Some(DROPPED_USER_TOOK_OVER) => {
                    unsent.push(i.text.clone())
                }
                QueueStatus::Sent => sent.push(i.text.clone()),
                QueueStatus::Dropped => {}
            }
        }
        for list in [&mut unsent, &mut sent] {
            if list.len() > UNSENT_IN_REFUSAL_MAX {
                list.drain(..list.len() - UNSENT_IN_REFUSAL_MAX);
            }
        }
        (unsent, sent)
    }

    async fn in_dispatcher_folder(&self, folder_id: i32) -> bool {
        use crate::db::entities::folder::{self, FolderKind};
        use sea_orm::EntityTrait;
        matches!(
            folder::Entity::find_by_id(folder_id).one(&self.db.conn).await,
            Ok(Some(f)) if f.kind == FolderKind::Dispatcher
        )
    }

    /// #1993：排队的 `head` 排进去以后用户亲自在目标里说过话（调度员文件夹里的对话
    /// 除外）：这条不该再发了。
    /// #2898：用户往这个会话的排队区排了一句（还没送到智能体）也算亲自说话。
    async fn user_spoke_after_queueing(&self, head: &QueuedMessage, now: &TargetNow) -> bool {
        let spoke = now
            .direct_user
            .as_ref()
            .is_some_and(|record| record.at > head.created_at);
        if !spoke
            && !self
                .user_queued_after(head.session_id, head.created_at)
                .await
        {
            return false;
        }
        match conversation_service::get_by_id(&self.db.conn, head.session_id).await {
            Ok(row) => !self.in_dispatcher_folder(row.folder_id).await,
            Err(_) => true,
        }
    }

    /// #2898：`after` 以后用户往会话 `session_id` 的排队区排过一条（排着或正在发）。
    /// 以失败交过来的（旧队列交接、本来就没发出去的）不算。读不了数据库时不算。
    async fn user_queued_after(&self, session_id: i32, after: DateTime<Utc>) -> bool {
        use crate::db::entities::message_queue_item::{self, MessageQueueStatus};
        use sea_orm::{ColumnTrait, EntityTrait, PaginatorTrait, QueryFilter};
        message_queue_item::Entity::find()
            .filter(message_queue_item::Column::ConversationId.eq(session_id))
            .filter(
                message_queue_item::Column::Status
                    .is_in([MessageQueueStatus::Queued, MessageQueueStatus::Sending]),
            )
            .filter(message_queue_item::Column::CreatedAt.gt(after))
            .count(&self.db.conn)
            .await
            .is_ok_and(|n| n > 0)
    }

    /// #1993：取走因为用户接手而丢掉的排队消息（巡检放进待发列表）。
    pub(crate) fn take_dropped_for_watch(&self) -> Vec<DroppedForWatch> {
        std::mem::take(
            &mut *self
                .dropped_for_watch
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
        )
    }

    /// 记下 `wait_sessions` 报给调度员的事，每个会话只留最近 [`TOLD_KEEP`] 件。
    fn tell_watch(&self, facts: Vec<(i32, WatchFact)>) {
        let mut told = self
            .told
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for (session_id, fact) in facts {
            let known = told.entry(session_id).or_default();
            if known.contains(&fact) {
                continue;
            }
            known.push_back(fact);
            while known.len() > TOLD_KEEP {
                known.pop_front();
            }
        }
    }

    fn has_waiting(&self, session_id: i32) -> bool {
        self.lock()
            .items
            .iter()
            .any(|i| i.session_id == session_id && i.status == QueueStatus::Waiting)
    }

    /// 记下一条排队消息（先写库，重启后读得回来），确保这个目标有一个排队任务在跑。
    async fn enqueue(self: &Arc<Self>, session_id: i32, text: &str) -> String {
        let item = {
            let mut book = self.lock();
            book.next += 1;
            QueuedMessage {
                queue_id: format!("q{session_id}-{}-{}", self.boot, book.next),
                session_id,
                text: text.to_string(),
                created_at: Utc::now(),
                status: QueueStatus::Waiting,
                reason: None,
            }
        };
        if let Err(e) = super::dispatch_queue_store::insert(&self.db.conn, &item).await {
            tracing::warn!(session_id, "[dispatcher] save the queued message: {e}");
        }
        let queue_id = item.queue_id.clone();
        self.lock().items.push(item);
        self.announce(session_id);
        self.ensure_pump(session_id);
        queue_id
    }

    /// 确保目标 `session_id` 有一个排队任务在跑。
    fn ensure_pump(self: &Arc<Self>, session_id: i32) {
        if self.lock().pumping.insert(session_id) {
            let me = Arc::clone(self);
            tokio::spawn(async move { me.pump(session_id).await });
        }
    }

    /// codeg 启动时读回库里的排队消息：还没发完的接着排（[`RESTORE_GRACE`] 以后开始
    /// 发），最近发完的放回来给 `wait_sessions` 按编号报状态。重启前正在发的、用户
    /// 已经接手的、排得太久的（[`super::dispatch_queue_store::RESTORE_STALE_HOURS`]）
    /// 不补发，作废并交给巡检报给调度员。返回接着排的条数。
    pub async fn restore_queue(self: &Arc<Self>) -> usize {
        use super::dispatch_queue_store::{self as store, Recovery};
        let mut loaded = match store::load(&self.db.conn, FINISHED_KEEP).await {
            Ok(loaded) => loaded,
            Err(e) => {
                tracing::warn!("[dispatcher] read the saved queue: {e}");
                return 0;
            }
        };
        // 这个进程自己排的（读库之前调度员已经排了一条）已经在内存里，不再读一份。
        let mine = format!("-{}-", self.boot);
        loaded
            .unfinished
            .retain(|u| !u.item.queue_id.contains(&mine));
        loaded.finished.retain(|i| !i.queue_id.contains(&mine));
        let now = Utc::now();
        let mut keep = Vec::new();
        let mut dropped = Vec::new();
        for unfinished in loaded.unfinished {
            let item = &unfinished.item;
            let took_over = !unfinished.was_sending
                && store::user_queued_since(&self.db.conn, item.session_id, item.created_at).await
                && !self.session_in_dispatcher_folder(item.session_id).await;
            let (reason, why) = match store::recovery_of(&unfinished, took_over, now) {
                Recovery::Resend => {
                    keep.push(unfinished.item);
                    continue;
                }
                Recovery::Interrupted => (
                    DROPPED_INTERRUPTED_BY_RESTART.to_string(),
                    QueueDropWhy::InterruptedByRestart,
                ),
                Recovery::UserTookOver => (
                    DROPPED_USER_TOOK_OVER.to_string(),
                    QueueDropWhy::UserTookOver,
                ),
                Recovery::Expired { hours } => (
                    dropped_expired_after_restart(hours),
                    QueueDropWhy::ExpiredAfterRestart { hours },
                ),
            };
            if let Err(e) = store::finish(
                &self.db.conn,
                &item.queue_id,
                QueueStatus::Dropped,
                Some(reason.clone()),
            )
            .await
            {
                tracing::warn!(item.session_id, "[dispatcher] save the queue state: {e}");
            }
            dropped.push((
                QueuedMessage {
                    status: QueueStatus::Dropped,
                    reason: Some(reason),
                    ..unfinished.item.clone()
                },
                why,
            ));
        }
        let restored = keep.len();
        let mut sessions: Vec<i32> = Vec::new();
        {
            let mut book = self.lock();
            // 读回的都比这个进程里新排的早：放在前面，按原来的先后。
            let mut items = loaded.finished;
            items.extend(dropped.iter().map(|(item, _)| item.clone()));
            items.extend(keep);
            for item in &items {
                if item.status == QueueStatus::Waiting && !sessions.contains(&item.session_id) {
                    sessions.push(item.session_id);
                }
            }
            items.append(&mut book.items);
            book.items = items;
        }
        if !dropped.is_empty() {
            let mut watch = self
                .dropped_for_watch
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            for (item, why) in dropped {
                watch.push(DroppedForWatch {
                    session_id: item.session_id,
                    queue_id: item.queue_id,
                    text: item.text,
                    why,
                });
            }
        }
        for &session_id in &sessions {
            self.announce(session_id);
        }
        if !sessions.is_empty() {
            tracing::info!(
                restored,
                sessions = sessions.len(),
                "[dispatcher] restored queued messages"
            );
            let me = Arc::clone(self);
            let grace = self.restore_grace;
            tokio::spawn(async move {
                tokio::time::sleep(grace).await;
                for session_id in sessions {
                    me.ensure_pump(session_id);
                }
            });
        }
        restored
    }

    async fn session_in_dispatcher_folder(&self, session_id: i32) -> bool {
        match conversation_service::get_by_id(&self.db.conn, session_id).await {
            Ok(row) => self.in_dispatcher_folder(row.folder_id).await,
            Err(_) => false,
        }
    }

    /// 一个目标的排队任务：目标空下来（这一轮结束、没有卡着的提问）就按顺序发，
    /// 发完了就退出。
    async fn pump(self: Arc<Self>, session_id: i32) {
        let mut wakes = self.driver.wakes();
        loop {
            let head = {
                let mut book = self.lock();
                let head = book
                    .items
                    .iter()
                    .find(|i| i.session_id == session_id && i.status == QueueStatus::Waiting)
                    .cloned();
                if head.is_none() {
                    book.pumping.remove(&session_id);
                }
                head
            };
            let Some(head) = head else {
                return;
            };
            let now = self.driver.now(session_id).await;
            // #1993：排队以后用户亲自接手了：这条不发、不重新排队，告诉巡检。
            if self.user_spoke_after_queueing(&head, &now).await {
                self.drop_saved(
                    &head,
                    DROPPED_USER_TOOK_OVER.to_string(),
                    QueueDropWhy::UserTookOver,
                )
                .await;
                continue;
            }
            if !now.busy() {
                // 先在库里记「正在发」：发到一半重启的，读回来不补发（不知道发出去没有）。
                if let Err(e) =
                    super::dispatch_queue_store::mark_sending(&self.db.conn, &head.queue_id).await
                {
                    tracing::warn!(session_id, "[dispatcher] save the queue state: {e}");
                }
                match self.deliver_queued(&head, &now).await {
                    Ok(()) => {
                        self.finish_saved(&head.queue_id, QueueStatus::Sent, None)
                            .await;
                        continue;
                    }
                    // 后端说还在跑：等下一次动静。
                    Err(DriverError::Busy) => {
                        if let Err(e) =
                            super::dispatch_queue_store::mark_waiting(&self.db.conn, &head.queue_id)
                                .await
                        {
                            tracing::warn!(session_id, "[dispatcher] save the queue state: {e}");
                        }
                    }
                    // 发不出去：作废，交给巡检报给调度员（调度员不会以为发出去了）。
                    Err(e) => {
                        let reason = e.to_string();
                        self.drop_saved(&head, reason.clone(), QueueDropWhy::SendFailed(reason))
                            .await;
                        continue;
                    }
                }
            }
            tokio::select! {
                _ = wakes.recv() => {}
                _ = self.changes_or_never() => {}
                _ = tokio::time::sleep(self.queue_recheck) => {}
            }
        }
    }

    /// 排队记录有变化时醒（用户取消了队首，要接着看下一条）。
    async fn changes_or_never(&self) {
        let mut rx = self.changes.subscribe();
        let _ = rx.recv().await;
    }

    async fn deliver_queued(
        &self,
        head: &QueuedMessage,
        now: &TargetNow,
    ) -> Result<(), DriverError> {
        let row = conversation_service::get_by_id(&self.db.conn, head.session_id)
            .await
            .map_err(|_| DriverError::Other("the session was deleted".to_string()))?;
        // 看的这一会儿用户可能取消了它。
        if !self.is_waiting(&head.queue_id) {
            return Ok(());
        }
        let body = format!("{FROM_DISPATCHER}\n{}", head.text);
        self.deliver(&row, now, body).await.map(|_| ())
    }

    fn is_waiting(&self, queue_id: &str) -> bool {
        self.lock()
            .items
            .iter()
            .any(|i| i.queue_id == queue_id && i.status == QueueStatus::Waiting)
    }

    /// 把一条还在等的排队消息标成发出或丢弃。已经不在等的不动。
    fn finish(&self, queue_id: &str, status: QueueStatus, reason: Option<String>) -> bool {
        let session_id = {
            let mut book = self.lock();
            let Some(item) = book
                .items
                .iter_mut()
                .find(|i| i.queue_id == queue_id && i.status == QueueStatus::Waiting)
            else {
                return false;
            };
            item.status = status;
            item.reason = reason;
            let session_id = item.session_id;
            // 发完、丢掉的只留最近的一些。
            let finished = book
                .items
                .iter()
                .filter(|i| i.status != QueueStatus::Waiting)
                .count();
            if finished > FINISHED_KEEP {
                let mut extra = finished - FINISHED_KEEP;
                book.items.retain(|i| {
                    if extra > 0 && i.status != QueueStatus::Waiting {
                        extra -= 1;
                        false
                    } else {
                        true
                    }
                });
            }
            session_id
        };
        self.announce(session_id);
        true
    }

    /// [`Self::finish`]，改成了就写库。
    async fn finish_saved(
        &self,
        queue_id: &str,
        status: QueueStatus,
        reason: Option<String>,
    ) -> bool {
        if !self.finish(queue_id, status, reason.clone()) {
            return false;
        }
        if let Err(e) =
            super::dispatch_queue_store::finish(&self.db.conn, queue_id, status, reason).await
        {
            tracing::warn!(queue_id, "[dispatcher] save the queue state: {e}");
        }
        true
    }

    /// 把还在等的 `head` 作废：先改内存、交给巡检，再写库（等的人一看到它不在等了，
    /// 巡检那边就已经有了）。已经不在等的不动。
    async fn drop_saved(&self, head: &QueuedMessage, reason: String, why: QueueDropWhy) {
        if !self.finish(&head.queue_id, QueueStatus::Dropped, Some(reason.clone())) {
            return;
        }
        self.dropped_for_watch
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(DroppedForWatch {
                session_id: head.session_id,
                queue_id: head.queue_id.clone(),
                text: head.text.clone(),
                why,
            });
        if let Err(e) = super::dispatch_queue_store::finish(
            &self.db.conn,
            &head.queue_id,
            QueueStatus::Dropped,
            Some(reason),
        )
        .await
        {
            tracing::warn!(head.session_id, "[dispatcher] save the queue state: {e}");
        }
    }

    /// 告诉界面和等待的调用：这个会话的排队有变化。
    fn announce(&self, session_id: i32) {
        let _ = self.changes.send(());
        emit_event(
            &self.emitter,
            DISPATCH_QUEUE_CHANGED_EVENT,
            DispatchQueueChange {
                conversation_id: session_id,
                items: self.waiting_for(session_id),
            },
        );
    }

    /// 界面用：会话 `session_id` 里调度员排着、还没发的消息，按顺序。
    pub fn waiting_for(&self, session_id: i32) -> Vec<QueuedMessage> {
        self.lock()
            .items
            .iter()
            .filter(|i| i.session_id == session_id && i.status == QueueStatus::Waiting)
            .cloned()
            .collect()
    }

    /// 界面上点了取消：还没发的那条不发了，记成 `dropped`。已经发出或不认识的返回假。
    /// #2705：原因写成调度员能直接转述的话，带上原文的开头（调度员不用靠编号认是
    /// 哪条），并交给巡检，下一条巡检消息告诉调度员。
    pub fn cancel_queued(&self, queue_id: &str) -> bool {
        let Some(item) = self
            .lock()
            .items
            .iter()
            .find(|i| i.queue_id == queue_id && i.status == QueueStatus::Waiting)
            .cloned()
        else {
            return false;
        };
        let head: String = item
            .text
            .trim()
            .chars()
            .take(CANCELLED_REASON_EXCERPT_CHARS)
            .collect();
        let reason = format!(
            "cancelled by the user in the session (用户在会话里取消了这条，原文：「{head}」)"
        );
        if !self.finish(queue_id, QueueStatus::Dropped, Some(reason.clone())) {
            return false;
        }
        // 这里是同步的（界面的取消接口）：写库放到后台。库里只改还在等、正在发的行，
        // 和排队任务的写入谁先谁后都不会改错。
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            let conn = self.db.conn.clone();
            let queue_id = queue_id.to_string();
            rt.spawn(async move {
                if let Err(e) = super::dispatch_queue_store::finish(
                    &conn,
                    &queue_id,
                    QueueStatus::Dropped,
                    Some(reason),
                )
                .await
                {
                    tracing::warn!(queue_id, "[dispatcher] save the queue state: {e}");
                }
            });
        }
        self.dropped_for_watch
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(DroppedForWatch {
                session_id: item.session_id,
                queue_id: item.queue_id,
                text: item.text,
                why: QueueDropWhy::UserCancelled,
            });
        true
    }

    /// `wait_sessions`。
    pub async fn wait_sessions(
        &self,
        session_ids: &[i32],
        wait_ms: Option<u64>,
        queue_ids: &[String],
    ) -> Result<WaitOutcome, String> {
        let mut ids: Vec<i32> = Vec::new();
        for id in session_ids {
            if !ids.contains(id) {
                ids.push(*id);
            }
        }
        if ids.is_empty() || ids.len() > WAIT_MAX_SESSIONS {
            return Err(format!(
                "`session_ids` must name 1 to {WAIT_MAX_SESSIONS} sessions"
            ));
        }
        let wait = Duration::from_millis(wait_ms.unwrap_or(WAIT_MS_DEFAULT).min(WAIT_MS_MAX));
        // 先订阅再看，看完到等之间的动静不会漏。这两个订阅随这次调用一起结束。
        let mut wakes = self.driver.wakes();
        let mut changes = self.changes.subscribe();
        let base = self.observe(&ids, queue_ids).await;
        let pending = base
            .iter()
            .any(|o| o.now.running || o.queue.iter().any(|q| q.status == QueueStatus::Waiting));
        if !pending {
            return Ok(self.report(WaitReason::NothingRunning, &ids, base).await);
        }
        let deadline = tokio::time::Instant::now() + wait;
        loop {
            tokio::select! {
                _ = wakes.recv() => {}
                _ = changes.recv() => {}
                _ = tokio::time::sleep_until(deadline) => {
                    let now = self.observe(&ids, queue_ids).await;
                    return Ok(self.report(WaitReason::Timeout, &ids, now).await);
                }
            }
            let now = self.observe(&ids, queue_ids).await;
            if base.iter().zip(&now).any(|(a, b)| moved(a, b)) {
                return Ok(self.report(WaitReason::Changed, &ids, now).await);
            }
        }
    }

    async fn observe(&self, ids: &[i32], queue_ids: &[String]) -> Vec<Observed> {
        let mut out = Vec::with_capacity(ids.len());
        for &id in ids {
            let now = self.driver.now(id).await;
            out.push(Observed {
                now,
                queue: self.queue_report(id, queue_ids),
            });
        }
        out
    }

    /// 会话 `session_id` 的排队记录：最近 [`QUEUE_REPORT_MAX`] 条（重启前排的从库里
    /// 读回来了），加上调度员给的、不认识的编号（记录过期清掉了，或者是存库以前的
    /// 版本排的，重启时丢了）。
    fn queue_report(&self, session_id: i32, queue_ids: &[String]) -> Vec<QueueEntry> {
        let book = self.lock();
        let mine: Vec<&QueuedMessage> = book
            .items
            .iter()
            .filter(|i| i.session_id == session_id)
            .collect();
        let skip = mine.len().saturating_sub(QUEUE_REPORT_MAX);
        let mut out: Vec<QueueEntry> = mine
            .iter()
            .skip(skip)
            .map(|i| QueueEntry {
                queue_id: i.queue_id.clone(),
                status: i.status,
                reason: i.reason.clone(),
            })
            .collect();
        for queue_id in queue_ids {
            if queue_session(queue_id) != Some(session_id)
                || book.items.iter().any(|i| &i.queue_id == queue_id)
            {
                continue;
            }
            out.push(QueueEntry {
                queue_id: queue_id.clone(),
                status: QueueStatus::Dropped,
                reason: Some(
                    "no record of this queue_id any more (the record expired, or it was queued \
                     before an older codeg restarted); treat it as not sent"
                        .to_string(),
                ),
            });
        }
        out
    }

    async fn report(
        &self,
        reason: WaitReason,
        ids: &[i32],
        observed: Vec<Observed>,
    ) -> WaitOutcome {
        let LiveSnapshot {
            awaiting,
            running,
            background,
        } = self.driver.live().await;
        let mut rows: Vec<DbConversationSummary> = Vec::new();
        for &id in ids {
            if let Ok(row) = conversation_service::get_by_id(&self.db.conn, id).await {
                rows.push(row);
            }
        }
        crate::acp::awaiting::fill_list_awaiting_from(awaiting, &self.db.conn, &mut rows).await;
        // 报给调度员的一轮结束、卡、错误，告诉巡检（#1910），它发之前去掉这些。
        let mut told = Vec::new();
        let sessions = ids
            .iter()
            .zip(observed)
            .map(|(&id, o)| {
                let row = rows.iter().find(|r| r.id == id);
                if let Some(row) = row {
                    if let Some(ended) = o.now.turn_ended_at {
                        told.push((id, WatchFact::TurnEnded(ended)));
                    }
                    if let Some(error) = o.now.error.as_deref() {
                        told.push((id, WatchFact::error(error)));
                    }
                    if let Some(awaiting) = row.awaiting.as_ref() {
                        told.push((id, WatchFact::Awaiting(awaiting.since)));
                    }
                }
                let live = row.map(|r| {
                    SessionLive::classify(
                        r.awaiting.as_ref(),
                        running.contains(&id),
                        background.contains(&id),
                    )
                });
                let error = match row {
                    None => Some(format!(
                        "No session with id {id}: it does not exist or was deleted."
                    )),
                    Some(_) => o.now.error,
                };
                WaitedSession {
                    session_id: id,
                    link: format!("{SESSION_LINK_PREFIX}{id}"),
                    title: row
                        .and_then(|r| r.title.as_deref())
                        .map(str::trim)
                        .filter(|t| !t.is_empty())
                        .map(String::from),
                    live,
                    turn_ended_at: o.now.turn_ended_at,
                    last_reply: o
                        .now
                        .last_reply
                        .map(|t| t.chars().take(LAST_REPLY_MAX_CHARS).collect()),
                    error,
                    queue: o.queue,
                }
            })
            .collect();
        self.tell_watch(told);
        WaitOutcome { reason, sessions }
    }
}

/// `watch_sessions` 返回名单时的 `live` 和 `wait_sessions` 同一份来源。
#[async_trait]
impl LiveSessionSource for DispatchSessions {
    async fn snapshot(&self) -> LiveSnapshot {
        self.driver.live().await
    }
}

/// #1993：`watch_sessions` 的 `handback` 和 `user_took_over_minutes_ago`。
#[async_trait]
impl super::dispatch_tools::WatchListSource for DispatchSessions {
    fn hand_back(&self, ids: &[i32]) {
        Self::hand_back(self, ids)
    }

    async fn user_took_over_minutes_ago(&self, session_id: i32) -> Option<i64> {
        Self::user_took_over_minutes_ago(self, session_id).await
    }
}

/// 从 `a` 到 `b` 算不算「有动静」：一轮结束、开始等人、出了新的错、排队消息发出或丢弃。
fn moved(a: &Observed, b: &Observed) -> bool {
    let turn_ended =
        (a.now.running && !b.now.running) || a.now.turn_ended_at != b.now.turn_ended_at;
    let started_waiting = !a.now.awaiting && b.now.awaiting;
    let new_error = b.now.error.is_some() && a.now.error != b.now.error;
    let queue_moved = b.queue.iter().any(|q| {
        q.status != QueueStatus::Waiting
            && a.queue
                .iter()
                .find(|p| p.queue_id == q.queue_id)
                .is_none_or(|p| p.status == QueueStatus::Waiting)
    });
    turn_ended || started_waiting || new_error || queue_moved
}

/// 排队编号里的目标会话（`q<会话>-<进程>-<序号>`）。
fn queue_session(queue_id: &str) -> Option<i32> {
    queue_id.strip_prefix('q')?.split('-').next()?.parse().ok()
}

fn send_failed(session_id: i32, error: &DriverError) -> String {
    match error {
        DriverError::Busy => format!(
            "Session {session_id} is busy with a turn. Use mode `queue` to send after it, \
             `steer` to add to it, or `interrupt` to stop it first."
        ),
        other => format!("Could not send to session {session_id}: {other}"),
    }
}

// -------- 界面上看、取消排队的消息 ------------------------------------------

/// 界面用：会话 `conversation_id` 里调度员排着、还没发的消息，按顺序。这个进程
/// 没接上调度员工具时是空的。
pub fn list_dispatch_queue_core(conversation_id: i32) -> Vec<QueuedMessage> {
    super::dispatch_tools::installed()
        .map(|tools| tools.sessions().waiting_for(conversation_id))
        .unwrap_or_default()
}

/// 界面上点了取消：那条还没发的排队消息不发了。已经发出、不认识的返回 `false`。
pub fn cancel_dispatch_queue_item_core(queue_id: &str) -> bool {
    super::dispatch_tools::installed().is_some_and(|tools| tools.sessions().cancel_queued(queue_id))
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn list_dispatch_queue(
    conversation_id: i32,
) -> Result<Vec<QueuedMessage>, crate::app_error::AppCommandError> {
    Ok(list_dispatch_queue_core(conversation_id))
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn cancel_dispatch_queue_item(
    queue_id: String,
) -> Result<bool, crate::app_error::AppCommandError> {
    Ok(cancel_dispatch_queue_item_core(&queue_id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::entities::conversation as conv_entity;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use crate::models::agent::AgentType;
    use sea_orm::{ActiveModelTrait, EntityTrait, IntoActiveModel, Set};
    use std::collections::HashMap;

    /// 桩：每个会话的样子由测试摆好；发话时目标就进入「在跑」，和真的一样。
    struct StubDriver {
        now: StdMutex<HashMap<i32, TargetNow>>,
        calls: StdMutex<Vec<String>>,
        wakes: broadcast::Sender<()>,
        /// 插话时回 `NoActiveTurn`（这一轮刚好结束）。
        steer_misses: bool,
        /// 停止以后目标真的停下（不在跑、不卡着），并发出动静。
        cancel_settles: bool,
    }

    impl StubDriver {
        fn new() -> Self {
            Self {
                now: StdMutex::new(HashMap::new()),
                calls: StdMutex::new(Vec::new()),
                wakes: broadcast::channel(64).0,
                steer_misses: false,
                cancel_settles: true,
            }
        }

        fn set(&self, id: i32, edit: impl FnOnce(&mut TargetNow)) {
            let mut now = self.now.lock().unwrap();
            edit(now.entry(id).or_default());
        }

        /// 摆好以后发一个动静（连接事件）。
        fn poke(&self) {
            let _ = self.wakes.send(());
        }

        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }

        fn sends(&self) -> Vec<String> {
            self.calls()
                .into_iter()
                .filter(|c| c.starts_with("send "))
                .collect()
        }
    }

    #[async_trait]
    impl SessionDriver for StubDriver {
        async fn now(&self, conversation_id: i32) -> TargetNow {
            self.now
                .lock()
                .unwrap()
                .get(&conversation_id)
                .cloned()
                .unwrap_or_default()
        }
        async fn live(&self) -> LiveSnapshot {
            let now = self.now.lock().unwrap();
            LiveSnapshot {
                running: now
                    .iter()
                    .filter(|(_, n)| n.running)
                    .map(|(id, _)| *id)
                    .collect(),
                ..Default::default()
            }
        }
        async fn resume(&self, conversation: &DbConversationSummary) -> Result<String, String> {
            let conn_id = format!("conn-r{}", conversation.id);
            self.calls
                .lock()
                .unwrap()
                .push(format!("resume {}", conversation.id));
            self.set(conversation.id, |n| n.conn_id = Some(conn_id.clone()));
            Ok(conn_id)
        }
        async fn send(
            &self,
            conn_id: &str,
            _folder_id: i32,
            conversation_id: i32,
            text: String,
        ) -> Result<(), DriverError> {
            if self.now(conversation_id).await.running {
                return Err(DriverError::Busy);
            }
            self.calls
                .lock()
                .unwrap()
                .push(format!("send {conn_id} {conversation_id} {text}"));
            self.set(conversation_id, |n| n.running = true);
            Ok(())
        }
        async fn steer(&self, conn_id: &str, text: String) -> Result<(), DriverError> {
            if self.steer_misses {
                // 这一轮刚好结束了。
                let id = self
                    .now
                    .lock()
                    .unwrap()
                    .iter()
                    .find(|(_, n)| n.conn_id.as_deref() == Some(conn_id))
                    .map(|(id, _)| *id);
                if let Some(id) = id {
                    self.set(id, |n| n.running = false);
                }
                return Err(DriverError::NoActiveTurn);
            }
            self.calls
                .lock()
                .unwrap()
                .push(format!("steer {conn_id} {text}"));
            Ok(())
        }
        async fn cancel(&self, conn_id: &str) -> Result<(), String> {
            self.calls.lock().unwrap().push(format!("cancel {conn_id}"));
            if self.cancel_settles {
                let ids: Vec<i32> = self
                    .now
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|(_, n)| n.conn_id.as_deref() == Some(conn_id))
                    .map(|(id, _)| *id)
                    .collect();
                for id in ids {
                    self.set(id, |n| {
                        n.running = false;
                        n.awaiting = false;
                    });
                }
                self.poke();
            }
            Ok(())
        }
        fn wakes(&self) -> broadcast::Receiver<()> {
            self.wakes.subscribe()
        }
    }

    struct Fixture {
        db: AppDatabase,
        driver: Arc<StubDriver>,
        sessions: Arc<DispatchSessions>,
        /// 调度员自己的对话。
        caller: i32,
        folder_id: i32,
    }

    /// 排队的复查间隔设得很长：测试里排队消息只能靠连接事件发出。
    async fn fixture_with(driver: StubDriver, interrupt_timeout: Duration) -> Fixture {
        let db = fresh_in_memory_db().await;
        let folder_id = seed_folder(&db, "/tmp/proj-send").await;
        let caller = seed_conversation(&db, folder_id, AgentType::ClaudeCode).await;
        let driver = Arc::new(driver);
        let sessions = Arc::new(
            DispatchSessions::new(
                AppDatabase {
                    conn: db.conn.clone(),
                },
                EventEmitter::Noop,
                driver.clone(),
            )
            .with_timings(interrupt_timeout, Duration::from_secs(3600)),
        );
        Fixture {
            db,
            driver,
            sessions,
            caller,
            folder_id,
        }
    }

    async fn fixture() -> Fixture {
        fixture_with(StubDriver::new(), Duration::from_secs(5)).await
    }

    impl Fixture {
        async fn target(&self) -> i32 {
            seed_conversation(&self.db, self.folder_id, AgentType::ClaudeCode).await
        }

        /// 一个有活着的连接 `conn-<id>` 的目标，`running` / `awaiting` 照给的。
        async fn live_target(&self, running: bool, awaiting: bool) -> i32 {
            let id = self.target().await;
            self.driver.set(id, |n| {
                n.conn_id = Some(format!("conn-{id}"));
                n.running = running;
                n.awaiting = awaiting;
            });
            id
        }

        async fn send(
            &self,
            id: i32,
            text: &str,
            mode: DispatchSendMode,
        ) -> Result<SendOutcome, String> {
            self.sessions
                .send_to_session(self.caller, id, text, mode)
                .await
        }
    }

    fn body(text: &str) -> String {
        format!("{FROM_DISPATCHER}\n{text}")
    }

    /// 等条件成立，最多 2 秒（排队任务在别的任务里跑）。
    async fn eventually(what: &str, cond: impl Fn() -> bool) {
        for _ in 0..400 {
            if cond() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("timed out waiting for: {what}");
    }

    /// 完成标准 7：目标空闲时三种模式都直接发，开头一行「〔来自调度员〕」。
    #[tokio::test]
    async fn idle_target_gets_the_message_directly_in_every_mode() {
        for mode in [
            DispatchSendMode::Queue,
            DispatchSendMode::Steer,
            DispatchSendMode::Interrupt,
        ] {
            let f = fixture().await;
            let id = f.live_target(false, false).await;
            let out = f.send(id, "  看一下测试  ", mode).await.expect("sent");
            assert_eq!(out.result, SendResult::Sent, "{mode:?}");
            assert_eq!(out.queue_id, None);
            assert!(!out.resumed);
            assert_eq!(out.link, format!("codeg://session/{id}"));
            assert_eq!(
                f.driver.calls(),
                vec![format!("send conn-{id} {id} {}", body("看一下测试"))],
                "{mode:?}"
            );
        }
    }

    /// 目标没有活着的连接：先恢复会话再发。
    #[tokio::test]
    async fn a_target_without_a_connection_is_resumed_first() {
        let f = fixture().await;
        let id = f.target().await;
        let out = f
            .send(id, "接着做", DispatchSendMode::Queue)
            .await
            .expect("sent");
        assert_eq!(out.result, SendResult::Sent);
        assert!(out.resumed);
        assert_eq!(
            f.driver.calls(),
            vec![
                format!("resume {id}"),
                format!("send conn-r{id} {id} {}", body("接着做")),
            ]
        );
    }

    /// `queue`：目标在跑时记下，这一轮结束后自动发出。
    #[tokio::test]
    async fn queue_while_running_sends_after_the_turn_ends() {
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        let out = f
            .send(id, "然后跑一下测试", DispatchSendMode::Queue)
            .await
            .unwrap();
        assert_eq!(out.result, SendResult::Queued);
        let queue_id = out.queue_id.expect("queue id");
        assert_eq!(f.sessions.waiting_for(id).len(), 1);
        assert_eq!(f.sessions.waiting_for(id)[0].text, "然后跑一下测试");
        // 别的动静（还在跑）不会让它发出去。
        f.driver.poke();
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(f.driver.sends().is_empty());

        f.driver.set(id, |n| n.running = false);
        f.driver.poke();
        let driver = f.driver.clone();
        eventually("the queued message is sent", || driver.sends().len() == 1).await;
        assert_eq!(
            f.driver.sends(),
            vec![format!("send conn-{id} {id} {}", body("然后跑一下测试"))]
        );
        assert!(f.sessions.waiting_for(id).is_empty());
        let report = f.sessions.queue_report(id, &[]);
        assert_eq!(report.len(), 1);
        assert_eq!(report[0].queue_id, queue_id);
        assert_eq!(report[0].status, QueueStatus::Sent);
    }

    /// #3454：排队的回执说清在等什么：停在等用户（一边跑一边等批准也算）、
    /// 在跑、前面还有排着的；直接发出去的不带。
    #[tokio::test]
    async fn queued_outcome_says_what_it_waits_behind() {
        let f = fixture().await;
        let awaiting = f.live_target(false, true).await;
        let out = f
            .send(awaiting, "收到", DispatchSendMode::Queue)
            .await
            .unwrap();
        assert_eq!(out.waiting_on, Some(QueuedBehind::AwaitingUser));

        let both = f.live_target(true, true).await;
        let out = f.send(both, "收到", DispatchSendMode::Queue).await.unwrap();
        assert_eq!(out.waiting_on, Some(QueuedBehind::AwaitingUser));

        let running = f.live_target(true, false).await;
        let out = f
            .send(running, "收到", DispatchSendMode::Queue)
            .await
            .unwrap();
        assert_eq!(out.waiting_on, Some(QueuedBehind::RunningTurn));
        let out = f
            .send(running, "再一条", DispatchSendMode::Queue)
            .await
            .unwrap();
        assert_eq!(out.waiting_on, Some(QueuedBehind::RunningTurn));
        // 这一轮结束了、前一条还没来得及发：排在它后面。
        f.driver.set(running, |n| n.running = false);
        let out = f
            .send(running, "第三条", DispatchSendMode::Queue)
            .await
            .unwrap();
        assert_eq!(out.result, SendResult::Queued);
        assert_eq!(out.waiting_on, Some(QueuedBehind::EarlierQueued));

        let idle = f.live_target(false, false).await;
        let out = f.send(idle, "收到", DispatchSendMode::Queue).await.unwrap();
        assert_eq!(out.result, SendResult::Sent);
        assert_eq!(out.waiting_on, None);
    }

    /// `queue`：目标卡在提问上时，等用户回答（不卡着了）才发。
    #[tokio::test]
    async fn queue_while_awaiting_waits_for_the_answer() {
        let f = fixture().await;
        let id = f.live_target(false, true).await;
        let out = f
            .send(id, "答完再做这个", DispatchSendMode::Queue)
            .await
            .unwrap();
        assert_eq!(out.result, SendResult::Queued);
        f.driver.poke();
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(f.driver.sends().is_empty(), "still waiting on the user");

        f.driver.set(id, |n| n.awaiting = false);
        f.driver.poke();
        let driver = f.driver.clone();
        eventually("sent after the answer", || driver.sends().len() == 1).await;
    }

    /// 同一个目标排多条，按顺序一条一条发：发出一条以后要等那一轮结束才发下一条。
    #[tokio::test]
    async fn queued_messages_go_out_in_order() {
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        f.send(id, "一", DispatchSendMode::Queue).await.unwrap();
        f.send(id, "二", DispatchSendMode::Queue).await.unwrap();
        let texts: Vec<String> = f
            .sessions
            .waiting_for(id)
            .into_iter()
            .map(|m| m.text)
            .collect();
        assert_eq!(texts, vec!["一", "二"]);

        f.driver.set(id, |n| n.running = false);
        f.driver.poke();
        let driver = f.driver.clone();
        eventually("first sent", || driver.sends().len() == 1).await;
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(f.driver.sends().len(), 1, "the second waits for that turn");
        assert!(f.driver.sends()[0].ends_with(&body("一")));

        f.driver.set(id, |n| n.running = false);
        f.driver.poke();
        eventually("second sent", || driver.sends().len() == 2).await;
        assert!(f.driver.sends()[1].ends_with(&body("二")));
    }

    /// 目标空着，但前面还有排着没发的：`queue` 也排到后面，不插队。
    #[tokio::test]
    async fn queue_does_not_overtake_earlier_queued_messages() {
        let f = fixture().await;
        let id = f.live_target(false, true).await;
        f.send(id, "先", DispatchSendMode::Queue).await.unwrap();
        // 卡着的提问还没答完，目标又看起来空了一下（还没发动静）。
        f.driver.set(id, |n| n.awaiting = false);
        let out = f.send(id, "后", DispatchSendMode::Queue).await.unwrap();
        assert_eq!(out.result, SendResult::Queued);
        f.driver.poke();
        let driver = f.driver.clone();
        eventually("first sent", || driver.sends().len() == 1).await;
        assert!(f.driver.sends()[0].ends_with(&body("先")));
    }

    /// 用户在界面上取消了排队的消息：不发，记成 `dropped`。
    #[tokio::test]
    async fn a_cancelled_queued_message_is_dropped() {
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        let queue_id = f
            .send(id, "算了", DispatchSendMode::Queue)
            .await
            .unwrap()
            .queue_id
            .unwrap();
        assert!(f.sessions.cancel_queued(&queue_id));
        assert!(!f.sessions.cancel_queued(&queue_id), "only once");
        assert!(f.sessions.waiting_for(id).is_empty());
        f.driver.set(id, |n| n.running = false);
        f.driver.poke();
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(f.driver.sends().is_empty());
        let report = f.sessions.queue_report(id, &[]);
        assert_eq!(report[0].status, QueueStatus::Dropped);
        // #2705：原因写明是用户在会话里取消的，带上原文，调度员不用靠编号认。
        let reason = report[0].reason.clone().unwrap_or_default();
        assert!(
            reason.contains("cancelled by the user in the session"),
            "{reason}"
        );
        assert!(reason.contains("用户在会话里取消了这条"), "{reason}");
        assert!(reason.contains("「算了」"), "{reason}");
        // 也交给巡检，下一条巡检消息告诉调度员。
        let dropped = f.sessions.take_dropped_for_watch();
        assert_eq!(dropped.len(), 1, "{dropped:?}");
        assert_eq!(dropped[0].session_id, id);
        assert_eq!(dropped[0].queue_id, queue_id);
        assert_eq!(dropped[0].text, "算了");
    }

    /// `steer`：目标在跑时送进这一轮（插话那条路），不当新消息发。
    #[tokio::test]
    async fn steer_while_running_goes_into_the_turn() {
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        let out = f
            .send(id, "顺便改下文案", DispatchSendMode::Steer)
            .await
            .unwrap();
        assert_eq!(out.result, SendResult::Steered);
        assert_eq!(
            f.driver.calls(),
            vec![format!("steer conn-{id} {}", body("顺便改下文案"))]
        );
    }

    /// `steer`：这一轮刚好结束（`NoActiveTurn`）时当普通消息发。
    #[tokio::test]
    async fn steer_without_an_active_turn_is_sent_as_a_message() {
        let mut driver = StubDriver::new();
        driver.steer_misses = true;
        let f = fixture_with(driver, Duration::from_secs(5)).await;
        let id = f.live_target(true, false).await;
        let out = f.send(id, "补一句", DispatchSendMode::Steer).await.unwrap();
        assert_eq!(out.result, SendResult::Sent);
        assert_eq!(
            f.driver.sends(),
            vec![format!("send conn-{id} {id} {}", body("补一句"))]
        );
    }

    /// `interrupt`：目标在跑时先停掉这一轮，等它停下再发。
    #[tokio::test]
    async fn interrupt_while_running_stops_the_turn_then_sends() {
        let f = fixture().await;
        let id = f.live_target(true, true).await;
        let out = f
            .send(id, "别做了，改做这个", DispatchSendMode::Interrupt)
            .await
            .unwrap();
        assert_eq!(out.result, SendResult::InterruptedAndSent);
        assert_eq!(
            f.driver.calls(),
            vec![
                format!("cancel conn-{id}"),
                format!("send conn-{id} {id} {}", body("别做了，改做这个")),
            ]
        );
    }

    /// `interrupt`：停不下来时报 `interrupt_timeout`，消息不发。
    #[tokio::test]
    async fn interrupt_that_does_not_stop_times_out_without_sending() {
        let mut driver = StubDriver::new();
        driver.cancel_settles = false;
        let f = fixture_with(driver, Duration::from_millis(60)).await;
        let id = f.live_target(true, false).await;
        let error = f
            .send(id, "停", DispatchSendMode::Interrupt)
            .await
            .unwrap_err();
        assert!(error.starts_with("interrupt_timeout"), "{error}");
        assert!(f.driver.sends().is_empty());
    }

    /// 不能发给自己、委托子会话、已删除的会话；空消息也不行。
    #[tokio::test]
    async fn refuses_self_children_deleted_and_empty() {
        let f = fixture().await;
        let own = f
            .send(f.caller, "hi", DispatchSendMode::Queue)
            .await
            .unwrap_err();
        assert!(own.contains("your own"), "{own}");

        let child = f.target().await;
        let row = conv_entity::Entity::find_by_id(child)
            .one(&f.db.conn)
            .await
            .unwrap()
            .unwrap();
        let mut am = row.into_active_model();
        am.parent_id = Set(Some(f.caller));
        am.kind = Set(ConversationKind::Delegate);
        am.update(&f.db.conn).await.unwrap();
        let refused = f
            .send(child, "hi", DispatchSendMode::Queue)
            .await
            .unwrap_err();
        assert!(refused.contains("sub-session"), "{refused}");

        let gone = f.target().await;
        let row = conv_entity::Entity::find_by_id(gone)
            .one(&f.db.conn)
            .await
            .unwrap()
            .unwrap();
        let mut am = row.into_active_model();
        am.deleted_at = Set(Some(Utc::now()));
        am.update(&f.db.conn).await.unwrap();
        let deleted = f
            .send(gone, "hi", DispatchSendMode::Queue)
            .await
            .unwrap_err();
        assert!(deleted.contains("No session"), "{deleted}");
        let missing = f
            .send(9999, "hi", DispatchSendMode::Queue)
            .await
            .unwrap_err();
        assert!(missing.contains("No session"), "{missing}");

        let ok_target = f.live_target(false, false).await;
        let empty = f
            .send(ok_target, "  ", DispatchSendMode::Queue)
            .await
            .unwrap_err();
        assert!(empty.contains("text"), "{empty}");
        assert!(f.driver.calls().is_empty());
    }

    /// 完成标准 5：已经有好几个会话在跑时照样能发。
    #[tokio::test]
    async fn sending_is_not_limited_by_running_sessions() {
        let f = fixture().await;
        for _ in 0..6 {
            f.live_target(true, false).await;
        }
        for _ in 0..3 {
            let id = f.live_target(false, false).await;
            let out = f.send(id, "go", DispatchSendMode::Queue).await.unwrap();
            assert_eq!(out.result, SendResult::Sent);
        }
        assert_eq!(f.driver.sends().len(), 3);
    }

    // -------- wait_sessions ---------------------------------------------------

    /// 完成标准 8：这一轮结束时返回，带这一轮的最后一段文字（最多 2000 个字符）。
    #[tokio::test]
    async fn wait_returns_when_a_turn_ends() {
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        let other = f.live_target(true, false).await;
        let sessions = f.sessions.clone();
        let waiter =
            tokio::spawn(
                async move { sessions.wait_sessions(&[id, other], Some(5_000), &[]).await },
            );
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(!waiter.is_finished());

        let ended = Utc::now();
        f.driver.set(id, |n| {
            n.running = false;
            n.turn_ended_at = Some(ended);
            n.last_reply = Some("好".repeat(LAST_REPLY_MAX_CHARS + 10));
        });
        f.driver.poke();
        let out = tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .expect("returned")
            .unwrap()
            .unwrap();
        assert_eq!(out.reason, WaitReason::Changed);
        let first = &out.sessions[0];
        assert_eq!(first.session_id, id);
        assert_eq!(first.turn_ended_at, Some(ended));
        assert_eq!(
            first.last_reply.as_ref().unwrap().chars().count(),
            LAST_REPLY_MAX_CHARS
        );
        assert_eq!(
            first.live.as_ref().unwrap().state,
            crate::acp::session_info::LiveStateKind::Idle
        );
        assert_eq!(
            out.sessions[1].live.as_ref().unwrap().state,
            crate::acp::session_info::LiveStateKind::Running
        );
    }

    /// 开始等人（卡在提问上）时返回。
    #[tokio::test]
    async fn wait_returns_when_a_session_starts_waiting_on_the_user() {
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        let sessions = f.sessions.clone();
        let waiter = tokio::spawn(async move { sessions.wait_sessions(&[id], None, &[]).await });
        tokio::time::sleep(Duration::from_millis(30)).await;
        f.driver.set(id, |n| n.awaiting = true);
        f.driver.poke();
        let out = tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .expect("returned")
            .unwrap()
            .unwrap();
        assert_eq!(out.reason, WaitReason::Changed);
    }

    /// 连接出错时返回，带上错误。
    #[tokio::test]
    async fn wait_returns_on_a_connection_error() {
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        let sessions = f.sessions.clone();
        let waiter = tokio::spawn(async move { sessions.wait_sessions(&[id], None, &[]).await });
        tokio::time::sleep(Duration::from_millis(30)).await;
        f.driver
            .set(id, |n| n.error = Some("agent crashed".to_string()));
        f.driver.poke();
        let out = tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .expect("returned")
            .unwrap()
            .unwrap();
        assert_eq!(out.sessions[0].error.as_deref(), Some("agent crashed"));
    }

    /// 排队的消息发出去时返回，`queue` 里它是 `sent`。
    #[tokio::test]
    async fn wait_returns_when_a_queued_message_is_sent() {
        let f = fixture().await;
        let id = f.live_target(false, true).await;
        let queue_id = f
            .send(id, "等你空了", DispatchSendMode::Queue)
            .await
            .unwrap()
            .queue_id
            .unwrap();
        let sessions = f.sessions.clone();
        let waiter = tokio::spawn(async move { sessions.wait_sessions(&[id], None, &[]).await });
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(
            !waiter.is_finished(),
            "a waiting queued message is something to wait for"
        );
        f.driver.set(id, |n| n.awaiting = false);
        f.driver.poke();
        let out = tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .expect("returned")
            .unwrap()
            .unwrap();
        assert_eq!(out.reason, WaitReason::Changed);
        assert_eq!(
            out.sessions[0].queue,
            vec![QueueEntry {
                queue_id,
                status: QueueStatus::Sent,
                reason: None
            }]
        );
    }

    /// 没动静时等到 `wait_ms` 超时返回。
    #[tokio::test]
    async fn wait_times_out() {
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        let started = std::time::Instant::now();
        let out = f
            .sessions
            .wait_sessions(&[id], Some(80), &[])
            .await
            .unwrap();
        assert_eq!(out.reason, WaitReason::Timeout);
        assert!(started.elapsed() >= Duration::from_millis(80));
    }

    /// 一开始就没有在跑、也没有排队的：马上返回，不白等。
    #[tokio::test]
    async fn wait_returns_at_once_when_nothing_is_running() {
        let f = fixture().await;
        let id = f.live_target(false, false).await;
        let out = tokio::time::timeout(
            Duration::from_secs(1),
            f.sessions.wait_sessions(&[id], Some(60_000), &[]),
        )
        .await
        .expect("no wait")
        .unwrap();
        assert_eq!(out.reason, WaitReason::NothingRunning);
    }

    /// `session_ids` 要 1–20 个。
    #[tokio::test]
    async fn wait_needs_one_to_twenty_sessions() {
        let f = fixture().await;
        assert!(f.sessions.wait_sessions(&[], None, &[]).await.is_err());
        let many: Vec<i32> = (1..=21).collect();
        assert!(f.sessions.wait_sessions(&many, None, &[]).await.is_err());
    }

    /// codeg 重启过：调度员手里的旧排队编号报 `dropped`。
    #[tokio::test]
    async fn wait_reports_queue_ids_from_before_a_restart_as_dropped() {
        let f = fixture().await;
        let id = f.live_target(false, false).await;
        let old = format!("q{id}-deadbeef-1");
        let elsewhere = "q99999-deadbeef-2".to_string();
        let out = f
            .sessions
            .wait_sessions(&[id], None, &[old.clone(), elsewhere])
            .await
            .unwrap();
        assert_eq!(out.sessions[0].queue.len(), 1);
        assert_eq!(out.sessions[0].queue[0].queue_id, old);
        assert_eq!(out.sessions[0].queue[0].status, QueueStatus::Dropped);
    }

    /// 调用方不等了（future 被丢掉）：不留订阅。
    #[tokio::test]
    async fn an_abandoned_wait_leaves_no_subscription() {
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        let before = f.driver.wakes.receiver_count();
        let sessions = f.sessions.clone();
        let waiter = tokio::spawn(async move { sessions.wait_sessions(&[id], None, &[]).await });
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(f.driver.wakes.receiver_count(), before + 1);
        waiter.abort();
        let _ = waiter.await;
        assert_eq!(f.driver.wakes.receiver_count(), before);
    }

    // -------- #1910：发成了就进巡检名单 --------------------------------------

    impl Fixture {
        /// 会话现在带着「调度」标签（标签编号按 `app_metadata` 里记着的）。
        async fn tagged(&self, id: i32) -> bool {
            let tag = crate::db::service::app_metadata_service::get_value(
                &self.db.conn,
                super::super::dispatch_tools::DISPATCH_TAG_KEY,
            )
            .await
            .unwrap()
            .and_then(|raw| raw.parse::<i32>().ok());
            let Some(tag) = tag else {
                return false;
            };
            conversation_service::get_by_id(&self.db.conn, id)
                .await
                .map(|row| row.tag_ids.contains(&tag))
                .unwrap_or(false)
        }

        async fn mark(&self, id: i32, edit: impl FnOnce(&mut conv_entity::ActiveModel)) {
            let row = conv_entity::Entity::find_by_id(id)
                .one(&self.db.conn)
                .await
                .unwrap()
                .unwrap();
            let mut am = row.into_active_model();
            edit(&mut am);
            am.update(&self.db.conn).await.unwrap();
        }
    }

    /// 完成标准 2：`sent` / `queued` / `steered` / `interrupted_and_sent` 四种结果
    /// 都给目标打上「调度」标签，已经有了不重复打。
    #[tokio::test]
    async fn every_successful_send_tags_the_target_for_watching() {
        let f = fixture().await;
        let cases = [
            (false, DispatchSendMode::Queue, SendResult::Sent),
            (true, DispatchSendMode::Queue, SendResult::Queued),
            (true, DispatchSendMode::Steer, SendResult::Steered),
            (
                true,
                DispatchSendMode::Interrupt,
                SendResult::InterruptedAndSent,
            ),
        ];
        for (running, mode, expected) in cases {
            let id = f.live_target(running, false).await;
            assert!(!f.tagged(id).await);
            let out = f.send(id, "看一下", mode).await.expect("sent");
            assert_eq!(out.result, expected, "{mode:?}");
            assert!(f.tagged(id).await, "{expected:?} must tag session {id}");
        }
        // 再发一次：标签还是一个。
        let id = f.live_target(false, false).await;
        f.send(id, "一", DispatchSendMode::Queue).await.unwrap();
        f.driver.set(id, |n| n.running = false);
        f.send(id, "二", DispatchSendMode::Queue).await.unwrap();
        let row = conversation_service::get_by_id(&f.db.conn, id)
            .await
            .unwrap();
        assert_eq!(row.tag_ids.len(), 1, "{:?}", row.tag_ids);
        // 调度员自己的对话不会因为发话被打上标签。
        assert!(!f.tagged(f.caller).await);
    }

    /// 完成标准 2：被拒的（发给自己、子会话、已删除、空文字、发送失败）不打标签。
    #[tokio::test]
    async fn refused_sends_do_not_tag_the_target() {
        let f = fixture().await;
        assert!(f
            .send(f.caller, "hi", DispatchSendMode::Queue)
            .await
            .is_err());
        assert!(!f.tagged(f.caller).await);

        let child = f.target().await;
        f.mark(child, |am| {
            am.parent_id = Set(Some(f.caller));
            am.kind = Set(ConversationKind::Delegate);
        })
        .await;
        assert!(f.send(child, "hi", DispatchSendMode::Queue).await.is_err());
        assert!(!f.tagged(child).await);

        let gone = f.target().await;
        f.mark(gone, |am| am.deleted_at = Set(Some(Utc::now())))
            .await;
        assert!(f.send(gone, "hi", DispatchSendMode::Queue).await.is_err());
        assert!(!f.tagged(gone).await);

        let empty = f.live_target(false, false).await;
        assert!(f.send(empty, "  ", DispatchSendMode::Queue).await.is_err());
        assert!(!f.tagged(empty).await);

        // 发送失败：在跑、没有活着的连接，插话不了，恢复以后发的时候后端说忙。
        let failing = f.target().await;
        f.driver.set(failing, |n| n.running = true);
        let error = f
            .send(failing, "hi", DispatchSendMode::Steer)
            .await
            .unwrap_err();
        assert!(error.contains("busy"), "{error}");
        assert!(!f.tagged(failing).await);
    }

    // -------- #1993：用户亲自接手 -------------------------------------------

    use super::super::dispatch_watch::DirectUserRecord;

    impl Fixture {
        /// 用户 `ago` 之前亲自在会话 `id` 里说过 `excerpt`（连接上记的那份）。
        fn user_spoke(&self, id: i32, ago: chrono::Duration, excerpt: &str) {
            let at = Utc::now() - ago;
            self.driver.set(id, |n| {
                n.direct_user = Some(DirectUserRecord {
                    at,
                    excerpt: excerpt.to_string(),
                })
            });
        }
    }

    fn mins(m: i64) -> chrono::Duration {
        chrono::Duration::minutes(m)
    }

    /// 完成标准 4：用户 29 分钟前亲自说过话，调度员发话被拒，报错写明用户亲自、
    /// 几分钟前、原话、还要等几分钟和 `handback`；不发、不排队、不打标签。
    /// 31 分钟时照常发。
    #[tokio::test]
    async fn a_session_the_user_spoke_in_refuses_sends_for_thirty_minutes() {
        let f = fixture().await;
        let id = f.live_target(false, false).await;
        f.user_spoke(id, mins(29), "先别改数据库，用旧表");
        let error = f
            .send(id, "按计划改表", DispatchSendMode::Queue)
            .await
            .unwrap_err();
        for part in [
            "用户",
            "亲自",
            "29 分钟前",
            "先别改数据库，用旧表",
            "1 分钟",
            "handback",
        ] {
            assert!(error.contains(part), "`{part}` missing: {error}");
        }
        assert!(f.driver.calls().is_empty(), "{:?}", f.driver.calls());
        assert!(f.sessions.waiting_for(id).is_empty());
        assert!(!f.tagged(id).await);

        f.user_spoke(id, mins(31), "先别改数据库，用旧表");
        let out = f
            .send(id, "按计划改表", DispatchSendMode::Queue)
            .await
            .expect("after the hold");
        assert_eq!(out.result, SendResult::Sent);
    }

    /// 完成标准 4：发送、排队、插话、打断后发送四种都被挡住，连停止都不做。
    #[tokio::test]
    async fn every_send_mode_is_refused_while_the_user_holds_the_session() {
        let f = fixture().await;
        let cases = [
            (false, DispatchSendMode::Queue),
            (true, DispatchSendMode::Queue),
            (true, DispatchSendMode::Steer),
            (true, DispatchSendMode::Interrupt),
        ];
        for (running, mode) in cases {
            let id = f.live_target(running, false).await;
            f.user_spoke(id, mins(3), "我自己来");
            let error = f.send(id, "看一下", mode).await.unwrap_err();
            assert!(error.contains("亲自"), "{mode:?}: {error}");
            assert!(f.sessions.waiting_for(id).is_empty(), "{mode:?}");
            assert!(!f.tagged(id).await, "{mode:?}");
        }
        assert!(f.driver.calls().is_empty(), "{:?}", f.driver.calls());
    }

    /// 完成标准 4、5：`handback` 之后马上能发；之后用户又说话，又被挡住。
    /// 返回名单用的 `user_took_over_minutes_ago` 跟着变。
    #[tokio::test]
    async fn handback_frees_the_session_until_the_user_speaks_again() {
        let f = fixture().await;
        let id = f.live_target(false, false).await;
        f.user_spoke(id, mins(5), "我自己来");
        assert_eq!(f.sessions.user_took_over_minutes_ago(id).await, Some(5));
        assert!(f.send(id, "一", DispatchSendMode::Queue).await.is_err());

        f.sessions.hand_back(&[id]);
        assert_eq!(f.sessions.user_took_over_minutes_ago(id).await, None);
        let out = f
            .send(id, "一", DispatchSendMode::Queue)
            .await
            .expect("handed back");
        assert_eq!(out.result, SendResult::Sent);

        f.driver.set(id, |n| n.running = false);
        f.user_spoke(id, -chrono::Duration::seconds(1), "还是我来");
        let error = f.send(id, "二", DispatchSendMode::Queue).await.unwrap_err();
        assert!(error.contains("还是我来"), "{error}");
        assert!(f.sessions.user_took_over_minutes_ago(id).await.is_some());
        // 交还一个没在接手的会话：不报错，什么都不变。
        let other = f.live_target(false, false).await;
        f.sessions.hand_back(&[other]);
        assert_eq!(f.sessions.user_took_over_minutes_ago(other).await, None);
        f.send(other, "三", DispatchSendMode::Queue)
            .await
            .expect("never held");
    }

    /// 完成标准 6：排队以后用户亲自说了话，这条不发、记成丢弃（不重新排队），
    /// 交给巡检报「排着的那条没发」。
    #[tokio::test]
    async fn a_queued_message_is_dropped_when_the_user_takes_over() {
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        let out = f
            .send(id, "跑完以后接着改登录页", DispatchSendMode::Queue)
            .await
            .unwrap();
        let queue_id = out.queue_id.expect("queued");
        // 用户在这条排队以后亲自说话，那一轮跑完了。
        f.user_spoke(id, -chrono::Duration::seconds(1), "登录页我自己改");
        f.driver.set(id, |n| n.running = false);
        f.driver.poke();
        let sessions = f.sessions.clone();
        eventually("the queued message is dropped", || {
            sessions.waiting_for(id).is_empty()
        })
        .await;
        assert!(f.driver.sends().is_empty(), "{:?}", f.driver.sends());
        let report = f.sessions.queue_report(id, &[]);
        assert_eq!(report.len(), 1);
        assert_eq!(report[0].status, QueueStatus::Dropped);
        assert!(report[0]
            .reason
            .as_deref()
            .is_some_and(|r| r.contains("user")));
        let dropped = f.sessions.take_dropped_for_watch();
        assert_eq!(dropped.len(), 1, "{dropped:?}");
        assert_eq!(dropped[0].session_id, id);
        assert_eq!(dropped[0].queue_id, queue_id);
        assert_eq!(dropped[0].text, "跑完以后接着改登录页");
        // 取走就没了，不会报两次。
        assert!(f.sessions.take_dropped_for_watch().is_empty());
    }

    /// #2898：目标正忙时调度员排了一条，用户随后在这个会话的排队区排了一句（还没送到
    /// 智能体、连接上没有亲自发话的记录）：也算用户接手，这一轮结束后调度员那条不发、
    /// 记成丢弃，交给巡检报。
    #[tokio::test]
    async fn a_queued_message_is_dropped_when_the_user_queues_in_the_session() {
        use crate::commands::message_queue::{
            enqueue_message_core, EnqueueMessageParams, EnqueuePlacement,
        };
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        let out = f
            .send(id, "跑完以后接着改登录页", DispatchSendMode::Queue)
            .await
            .unwrap();
        let queue_id = out.queue_id.expect("queued");
        let uploads = tempfile::tempdir().unwrap();
        enqueue_message_core(
            &f.db.conn,
            &EventEmitter::Noop,
            uploads.path(),
            EnqueueMessageParams {
                conversation_id: id,
                id: "user-queued-1".into(),
                blocks: vec![PromptInputBlock::Text {
                    text: "我自己来".into(),
                }],
                mode_id: None,
                placement: EnqueuePlacement::Tail,
                failure_kind: None,
                failure_message: None,
            },
        )
        .await
        .expect("user enqueue");
        f.driver.set(id, |n| n.running = false);
        f.driver.poke();
        let sessions = f.sessions.clone();
        eventually("the queued message is dropped", || {
            sessions.waiting_for(id).is_empty()
        })
        .await;
        assert!(f.driver.sends().is_empty(), "{:?}", f.driver.sends());
        let report = f.sessions.queue_report(id, &[]);
        assert_eq!(report[0].status, QueueStatus::Dropped);
        let dropped = f.sessions.take_dropped_for_watch();
        assert_eq!(dropped.len(), 1, "{dropped:?}");
        assert_eq!(dropped[0].queue_id, queue_id);
        assert_eq!(dropped[0].why, QueueDropWhy::UserTookOver);
    }

    /// #2898：排队区里只有调度员排之前就排着的、或者以失败交过来的条目，不算接手，
    /// 调度员那条照发。
    #[tokio::test]
    async fn older_or_failed_user_queue_items_do_not_count_as_taking_over() {
        use crate::commands::message_queue::{
            enqueue_message_core, EnqueueMessageParams, EnqueuePlacement,
        };
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        let uploads = tempfile::tempdir().unwrap();
        let params = |item: &str, failed: bool| EnqueueMessageParams {
            conversation_id: id,
            id: item.into(),
            blocks: vec![PromptInputBlock::Text {
                text: "旧的".into(),
            }],
            mode_id: None,
            placement: EnqueuePlacement::Tail,
            failure_kind: failed.then(|| "send_failed".to_string()),
            failure_message: None,
        };
        enqueue_message_core(
            &f.db.conn,
            &EventEmitter::Noop,
            uploads.path(),
            params("before", false),
        )
        .await
        .unwrap();
        f.send(id, "跑完以后接着改登录页", DispatchSendMode::Queue)
            .await
            .unwrap();
        enqueue_message_core(
            &f.db.conn,
            &EventEmitter::Noop,
            uploads.path(),
            params("failed-handoff", true),
        )
        .await
        .unwrap();
        f.driver.set(id, |n| n.running = false);
        f.driver.poke();
        let d = f.driver.clone();
        eventually("the queued message is sent", || d.sends().len() == 1).await;
        assert!(f.sessions.take_dropped_for_watch().is_empty());
    }

    /// #2867：排着的那条因为用户接手被丢掉后，调度员再往这个会话发被挡下时，
    /// 报错里要写明它排的那条（原文片段）没有发出去、已作废，不能让它以为已经送达。
    #[tokio::test]
    async fn the_refusal_tells_the_dispatcher_its_queued_message_was_not_sent() {
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        f.send(id, "跑完以后接着改登录页", DispatchSendMode::Queue)
            .await
            .unwrap();
        f.user_spoke(id, -chrono::Duration::seconds(1), "登录页我自己改");
        f.driver.set(id, |n| n.running = false);
        f.driver.poke();
        let sessions = f.sessions.clone();
        eventually("the queued message is dropped", || {
            sessions.waiting_for(id).is_empty()
        })
        .await;
        let error = f
            .send(id, "改完了吗", DispatchSendMode::Queue)
            .await
            .unwrap_err();
        for part in ["跑完以后接着改登录页", "没有发出去", "作废", "不会自动再发"]
        {
            assert!(error.contains(part), "`{part}` missing: {error}");
        }
        assert!(f.driver.sends().is_empty(), "{:?}", f.driver.sends());
    }

    /// #2867：排队任务还没来得及把它丢掉（还在等）时被挡下，也要写明它没发出去、
    /// 不会再发；没排过的会话不写这一句。
    #[tokio::test]
    async fn the_refusal_also_mentions_a_message_still_waiting() {
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        f.send(id, "跑完以后写测试", DispatchSendMode::Queue)
            .await
            .unwrap();
        f.user_spoke(id, -chrono::Duration::seconds(1), "我自己来");
        let error = f
            .send(id, "改完了吗", DispatchSendMode::Queue)
            .await
            .unwrap_err();
        for part in ["跑完以后写测试", "没有发出去"] {
            assert!(error.contains(part), "`{part}` missing: {error}");
        }

        let other = f.live_target(false, false).await;
        f.user_spoke(other, mins(3), "我自己来");
        let error = f
            .send(other, "看一下", DispatchSendMode::Queue)
            .await
            .unwrap_err();
        assert!(!error.contains("没有发出去"), "{error}");
    }

    /// #3422：排的那条已经自动发出去了，之后用户才亲自说话：被挡下时不能说它作废、
    /// 没发出去，要写明它已经发出去、照常算送达。
    #[tokio::test]
    async fn the_refusal_does_not_call_an_already_sent_message_void() {
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        f.send(id, "做完后再输出一行 END", DispatchSendMode::Queue)
            .await
            .unwrap();
        f.driver.set(id, |n| n.running = false);
        f.driver.poke();
        let d = f.driver.clone();
        eventually("the queued message is sent", || d.sends().len() == 1).await;
        f.user_spoke(id, -chrono::Duration::seconds(1), "只回复：收到");
        let error = f
            .send(id, "再看一下", DispatchSendMode::Queue)
            .await
            .unwrap_err();
        for part in ["没有发出去", "已作废", "不会自动再发"] {
            assert!(
                !error.contains(part),
                "`{part}` should not be said: {error}"
            );
        }
        for part in ["做完后再输出一行 END", "已经发出去", "没有被作废"] {
            assert!(error.contains(part), "`{part}` missing: {error}");
        }
    }

    /// 完成标准 6：用户在排队之前说过话（已经交还过）的，照常发。
    #[tokio::test]
    async fn a_message_queued_after_the_user_spoke_still_goes_out() {
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        f.user_spoke(id, mins(2), "我自己来");
        f.sessions.hand_back(&[id]);
        let out = f.send(id, "接着做", DispatchSendMode::Queue).await.unwrap();
        assert_eq!(out.result, SendResult::Queued);
        f.driver.set(id, |n| n.running = false);
        f.driver.poke();
        let driver = f.driver.clone();
        eventually("the queued message is sent", || driver.sends().len() == 1).await;
        assert!(f.sessions.take_dropped_for_watch().is_empty());
    }

    /// 完成标准 8：调度员文件夹里的对话（用户在调度员页面上跟调度员说话）不算接手。
    #[tokio::test]
    async fn dispatcher_conversations_are_never_held() {
        use crate::db::entities::folder::{self as folder_entity, FolderKind};
        let f = fixture().await;
        let dispatcher_folder = seed_folder(&f.db, "/tmp/data/dispatcher").await;
        let row = folder_entity::Entity::find_by_id(dispatcher_folder)
            .one(&f.db.conn)
            .await
            .unwrap()
            .unwrap();
        let mut am = row.into_active_model();
        am.kind = Set(FolderKind::Dispatcher);
        am.update(&f.db.conn).await.unwrap();
        let other = seed_conversation(&f.db, dispatcher_folder, AgentType::ClaudeCode).await;
        f.driver
            .set(other, |n| n.conn_id = Some(format!("conn-{other}")));
        f.user_spoke(other, mins(1), "帮我看看");
        assert_eq!(f.sessions.user_took_over_minutes_ago(other).await, None);
        let out = f
            .send(other, "看一下", DispatchSendMode::Queue)
            .await
            .expect("not held");
        assert_eq!(out.result, SendResult::Sent);
    }

    /// 风险和注意 1：`send_to_session` 发出去、插进去的话都以「〔来自调度员〕」开头，
    /// 到 manager 不会被记成用户亲自发的。
    #[tokio::test]
    async fn what_send_to_session_sends_is_not_direct_user() {
        let f = fixture().await;
        let idle = f.live_target(false, false).await;
        f.send(idle, "  看一下测试", DispatchSendMode::Queue)
            .await
            .unwrap();
        let running = f.live_target(true, false).await;
        f.send(running, "顺便改下文案", DispatchSendMode::Steer)
            .await
            .unwrap();
        let calls = f.driver.calls();
        assert_eq!(calls.len(), 2, "{calls:?}");
        for (call, conn) in calls.iter().zip([idle, running]) {
            let prefix = if call.starts_with("send ") {
                format!("send conn-{conn} {conn} ")
            } else {
                format!("steer conn-{conn} ")
            };
            let text = call.strip_prefix(&prefix).expect(call);
            assert_eq!(
                crate::acp::manager::direct_user_excerpt_of_text(text),
                None,
                "{text}"
            );
        }
    }

    // -------- 排队存库、重启后读回 ------------------------------------------

    impl Fixture {
        /// 模拟 codeg 重启：同一个库上新建一份 `DispatchSessions`，连接都没了（新的桩）。
        /// 还没读回库里的排队（测试自己调 `restore_queue`）。
        fn restart(&self) -> (Arc<StubDriver>, Arc<DispatchSessions>) {
            let driver = Arc::new(StubDriver::new());
            let sessions = Arc::new(
                DispatchSessions::new(
                    AppDatabase {
                        conn: self.db.conn.clone(),
                    },
                    EventEmitter::Noop,
                    driver.clone(),
                )
                .with_timings(Duration::from_secs(5), Duration::from_secs(3600)),
            );
            (driver, sessions)
        }

        /// 库里这条排队消息的状态。
        async fn saved_status(
            &self,
            queue_id: &str,
        ) -> crate::db::entities::dispatch_queue_item::DispatchQueueStatus {
            use crate::db::entities::dispatch_queue_item;
            use sea_orm::{ColumnTrait, QueryFilter};
            dispatch_queue_item::Entity::find()
                .filter(dispatch_queue_item::Column::QueueId.eq(queue_id))
                .one(&self.db.conn)
                .await
                .unwrap()
                .expect("saved row")
                .status
        }

        /// 等库里这条变成 `status`（取消是在后台写库的）。
        async fn saved_becomes(
            &self,
            queue_id: &str,
            status: crate::db::entities::dispatch_queue_item::DispatchQueueStatus,
        ) {
            for _ in 0..400 {
                if self.saved_status(queue_id).await == status {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            panic!("timed out waiting for {queue_id} to be saved as {status:?}");
        }

        /// 直接改库里这条排队消息（造重启前的状态）。
        async fn edit_saved(
            &self,
            queue_id: &str,
            edit: impl FnOnce(&mut crate::db::entities::dispatch_queue_item::ActiveModel),
        ) {
            use crate::db::entities::dispatch_queue_item;
            use sea_orm::{ColumnTrait, QueryFilter};
            let row = dispatch_queue_item::Entity::find()
                .filter(dispatch_queue_item::Column::QueueId.eq(queue_id))
                .one(&self.db.conn)
                .await
                .unwrap()
                .unwrap();
            let mut am = row.into_active_model();
            edit(&mut am);
            am.update(&self.db.conn).await.unwrap();
        }
    }

    /// codeg 重启后，排着的消息从库里读回来，按原来的先后接着发（目标没有连接就先
    /// 恢复会话）；重启前拿到的排队编号在 `wait_sessions` 里报真实状态。
    #[tokio::test]
    async fn queued_messages_survive_a_restart_and_go_out_in_order() {
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        let a = f
            .send(id, "第一条", DispatchSendMode::Queue)
            .await
            .unwrap()
            .queue_id
            .unwrap();
        let b = f
            .send(id, "第二条", DispatchSendMode::Queue)
            .await
            .unwrap()
            .queue_id
            .unwrap();

        let (driver, sessions) = f.restart();
        assert_eq!(sessions.restore_queue().await, 2);
        let texts: Vec<String> = sessions
            .waiting_for(id)
            .into_iter()
            .map(|q| q.text)
            .collect();
        assert_eq!(texts, ["第一条", "第二条"]);
        let d = driver.clone();
        eventually("the first restored message is sent", || {
            d.sends().len() == 1
        })
        .await;
        assert_eq!(
            driver.calls(),
            vec![
                format!("resume {id}"),
                format!("send conn-r{id} {id} {}", body("第一条")),
            ]
        );
        // 发了第一条，目标在跑：第二条等这一轮结束。
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(driver.sends().len(), 1);
        driver.set(id, |n| n.running = false);
        driver.poke();
        let d = driver.clone();
        eventually("the second restored message is sent", || {
            d.sends().len() == 2
        })
        .await;
        assert_eq!(
            driver.sends()[1],
            format!("send conn-r{id} {id} {}", body("第二条"))
        );
        f.saved_becomes(
            &b,
            crate::db::entities::dispatch_queue_item::DispatchQueueStatus::Sent,
        )
        .await;

        let out = sessions
            .wait_sessions(&[id], Some(0), &[a.clone(), b.clone()])
            .await
            .unwrap();
        let queue: Vec<(String, QueueStatus)> = out.sessions[0]
            .queue
            .iter()
            .map(|q| (q.queue_id.clone(), q.status))
            .collect();
        assert_eq!(queue, vec![(a, QueueStatus::Sent), (b, QueueStatus::Sent)]);
    }

    /// 读库之前这个进程自己已经排了一条（热升级交接过来的调度员抢先排的）：读回时不再
    /// 读一份，不会发两遍。
    #[tokio::test]
    async fn restoring_does_not_duplicate_what_this_process_queued() {
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        f.send(id, "抢先排的", DispatchSendMode::Queue)
            .await
            .unwrap();
        assert_eq!(f.sessions.restore_queue().await, 0);
        assert_eq!(f.sessions.waiting_for(id).len(), 1);
        assert!(f.sessions.take_dropped_for_watch().is_empty());
        f.driver.set(id, |n| n.running = false);
        f.driver.poke();
        let driver = f.driver.clone();
        eventually("it is sent", || driver.sends().len() == 1).await;
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(f.driver.sends().len(), 1);
    }

    /// `wait_sessions` 跨重启：重启前发出的报 `sent`、取消的报 `dropped` 带原来的原因、
    /// 还在等的报 `waiting`，都不是「codeg 重启了」。重启前发出、取消的不会再发。
    #[tokio::test]
    async fn wait_sessions_reports_real_states_across_a_restart() {
        use crate::db::entities::dispatch_queue_item::DispatchQueueStatus;
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        let sent = f
            .send(id, "先发的", DispatchSendMode::Queue)
            .await
            .unwrap()
            .queue_id
            .unwrap();
        f.driver.set(id, |n| n.running = false);
        f.driver.poke();
        let driver = f.driver.clone();
        eventually("the first one is sent", || driver.sends().len() == 1).await;
        let cancelled = f
            .send(id, "取消的", DispatchSendMode::Queue)
            .await
            .unwrap()
            .queue_id
            .unwrap();
        assert!(f.sessions.cancel_queued(&cancelled));
        let waiting = f
            .send(id, "还在等的", DispatchSendMode::Queue)
            .await
            .unwrap()
            .queue_id
            .unwrap();
        f.saved_becomes(&cancelled, DispatchQueueStatus::Dropped)
            .await;
        f.saved_becomes(&sent, DispatchQueueStatus::Sent).await;

        let (driver, sessions) = f.restart();
        // 重启后目标一接上就在跑（比如页面续上了它自己的一轮）。
        driver.set(id, |n| {
            n.conn_id = Some(format!("conn-{id}"));
            n.running = true;
        });
        assert_eq!(sessions.restore_queue().await, 1);
        let out = sessions
            .wait_sessions(
                &[id],
                Some(0),
                &[sent.clone(), cancelled.clone(), waiting.clone()],
            )
            .await
            .unwrap();
        let queue = &out.sessions[0].queue;
        let of = |queue_id: &str| queue.iter().find(|q| q.queue_id == queue_id).unwrap();
        assert_eq!(of(&sent).status, QueueStatus::Sent);
        assert_eq!(of(&cancelled).status, QueueStatus::Dropped);
        assert!(
            of(&cancelled).reason.as_deref().unwrap().contains("取消"),
            "{queue:?}"
        );
        assert_eq!(of(&waiting).status, QueueStatus::Waiting);
        assert!(
            queue
                .iter()
                .all(|q| !q.reason.as_deref().unwrap_or("").contains("no record")),
            "{queue:?}"
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(driver.sends().is_empty(), "{:?}", driver.sends());
    }

    /// 重启前用户已经亲自接手（排队以后往这个会话的排队区排过话，已经发出去了也算）：
    /// 重启后不补发，记成用户接手作废，交给巡检。
    #[tokio::test]
    async fn a_restart_does_not_resend_what_the_user_took_over() {
        use crate::db::entities::message_queue_item::{self, MessageQueueStatus};
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        let queue_id = f
            .send(id, "跑完以后改登录页", DispatchSendMode::Queue)
            .await
            .unwrap()
            .queue_id
            .unwrap();
        // 用户随后在排队区排了一句，已经发出去了（连接上记的亲自发话随重启没了）。
        let later = Utc::now() + chrono::Duration::seconds(1);
        message_queue_item::ActiveModel {
            id: Set("user-item-1".into()),
            conversation_id: Set(id),
            position: Set(1),
            content: Set(r#"[{"type":"text","text":"我自己来"}]"#.into()),
            mode_id: Set(None),
            status: Set(MessageQueueStatus::Sent),
            failure_kind: Set(None),
            failure_message: Set(None),
            created_at: Set(later),
            updated_at: Set(later),
        }
        .insert(&f.db.conn)
        .await
        .unwrap();

        let (driver, sessions) = f.restart();
        assert_eq!(sessions.restore_queue().await, 0);
        assert!(sessions.waiting_for(id).is_empty());
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(driver.calls().is_empty(), "{:?}", driver.calls());
        let report = sessions.queue_report(id, &[]);
        assert_eq!(report.len(), 1);
        assert_eq!(report[0].status, QueueStatus::Dropped);
        assert_eq!(report[0].reason.as_deref(), Some(DROPPED_USER_TOOK_OVER));
        let dropped = sessions.take_dropped_for_watch();
        assert_eq!(dropped.len(), 1, "{dropped:?}");
        assert_eq!(dropped[0].queue_id, queue_id);
        assert_eq!(dropped[0].why, QueueDropWhy::UserTookOver);
        assert_eq!(
            f.saved_status(&queue_id).await,
            crate::db::entities::dispatch_queue_item::DispatchQueueStatus::Dropped
        );
        // 被挡下时的报错也把它算成没发出去的。
        let (unsent, _) = sessions.queued_on_take_over(id);
        assert_eq!(unsent, ["跑完以后改登录页"]);
    }

    /// 重启时正在发的（不知道发出去没有）和排得太久的不补发，各自带原因交给巡检；
    /// 别的照发。
    #[tokio::test]
    async fn a_restart_drops_half_sent_and_stale_messages() {
        use crate::db::entities::dispatch_queue_item::DispatchQueueStatus;
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        let mut ids = Vec::new();
        for text in ["发到一半的", "排太久的", "照发的"] {
            ids.push(
                f.send(id, text, DispatchSendMode::Queue)
                    .await
                    .unwrap()
                    .queue_id
                    .unwrap(),
            );
        }
        f.edit_saved(&ids[0], |am| am.status = Set(DispatchQueueStatus::Sending))
            .await;
        let hours = super::super::dispatch_queue_store::RESTORE_STALE_HOURS + 1;
        f.edit_saved(&ids[1], |am| {
            am.created_at = Set(Utc::now() - chrono::Duration::hours(hours))
        })
        .await;

        let (driver, sessions) = f.restart();
        assert_eq!(sessions.restore_queue().await, 1);
        let d = driver.clone();
        eventually("the fresh one is sent", || d.sends().len() == 1).await;
        assert_eq!(
            driver.sends(),
            vec![format!("send conn-r{id} {id} {}", body("照发的"))]
        );
        let mut dropped = sessions.take_dropped_for_watch();
        dropped.sort_by(|a, b| a.queue_id.cmp(&b.queue_id));
        let whys: Vec<(String, QueueDropWhy)> =
            dropped.into_iter().map(|d| (d.queue_id, d.why)).collect();
        assert_eq!(
            whys,
            vec![
                (ids[0].clone(), QueueDropWhy::InterruptedByRestart),
                (ids[1].clone(), QueueDropWhy::ExpiredAfterRestart { hours }),
            ]
        );
        let report = sessions.queue_report(id, &[]);
        let reason = |queue_id: &str| {
            report
                .iter()
                .find(|q| q.queue_id == queue_id)
                .unwrap()
                .reason
                .clone()
                .unwrap()
        };
        assert!(reason(&ids[0]).contains("不确定发出去没有"));
        assert!(reason(&ids[1]).contains(&format!("{hours} 小时")));
        assert_eq!(f.saved_status(&ids[0]).await, DispatchQueueStatus::Dropped);
        assert_eq!(f.saved_status(&ids[1]).await, DispatchQueueStatus::Dropped);
    }

    /// 轮到它发时出错（这里是会话被删了）：作废、记原因，交给巡检报「没发出去」；
    /// 库里也记成作废，重启后不会再发。
    #[tokio::test]
    async fn a_queued_message_that_fails_to_send_is_reported_to_the_watch() {
        use crate::db::entities::dispatch_queue_item::DispatchQueueStatus;
        let f = fixture().await;
        let id = f.live_target(true, false).await;
        let queue_id = f
            .send(id, "跑完以后提交", DispatchSendMode::Queue)
            .await
            .unwrap()
            .queue_id
            .unwrap();
        f.mark(id, |am| am.deleted_at = Set(Some(Utc::now()))).await;
        f.driver.set(id, |n| n.running = false);
        f.driver.poke();
        let sessions = f.sessions.clone();
        eventually("the queued message is dropped", || {
            sessions.waiting_for(id).is_empty()
        })
        .await;
        assert!(f.driver.sends().is_empty(), "{:?}", f.driver.sends());
        let report = f.sessions.queue_report(id, &[]);
        assert_eq!(report[0].status, QueueStatus::Dropped);
        assert_eq!(report[0].reason.as_deref(), Some("the session was deleted"));
        let dropped = f.sessions.take_dropped_for_watch();
        assert_eq!(dropped.len(), 1, "{dropped:?}");
        assert_eq!(dropped[0].queue_id, queue_id);
        assert_eq!(dropped[0].text, "跑完以后提交");
        assert_eq!(
            dropped[0].why,
            QueueDropWhy::SendFailed("the session was deleted".into())
        );
        f.saved_becomes(&queue_id, DispatchQueueStatus::Dropped)
            .await;

        let (_, restarted) = f.restart();
        assert_eq!(restarted.restore_queue().await, 0);
        assert!(restarted.take_dropped_for_watch().is_empty());
    }
}
