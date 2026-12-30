//! 调度员的定时消息：`schedule_message` / `list_scheduled_messages` /
//! `cancel_scheduled_message`，和到点发出去的后台定时任务。
//!
//! 会话说「X 点做 Y」时，一轮结束后它不会自己到点醒来；拿后台 shell `sleep` 当闹钟，
//! 超过保活上限（默认 1 小时）没动静就会被空闲回收连同智能体进程一起杀掉。这里让
//! 调度员约好「到点给会话 X 发一条消息」：
//!
//!   * 约好的消息存在 `dispatch_scheduled_message` 表里，codeg 重启也不丢；
//!   * [`DispatchScheduler`] 每 [`SCHEDULE_TICK`] 看一次（新约的、取消的会马上叫醒它），
//!     到点的照 `send_to_session` 的路发（[`ScheduledSender`]，生产上是
//!     [`SessionsSender`]）：`queue` 时目标在忙就排进调度员的排队、没有连接就先恢复会话；
//!     用户 30 分钟内亲自说过话时同样被挡下，记成失败，不绕过；
//!   * 发出去的写成 `sent`，没发出去的写成 `failed` 并经巡检告诉调度员
//!     （[`ScheduleReporter`]，生产上是 `DispatchWatch::push_notice`）；
//!   * 重启后：到点没发的，晚了不超过 [`MISSED_GRACE`] 的照发（消息里写明晚了多久），
//!     超过的标成失败并报告；重启时正在发的（`sending`）不知道发出去没有，标成失败、
//!     不重发。
//!
//! 另外，空闲回收停掉还挂着后台任务的连接时（`acp::manager::idle_reap`），会话在巡检
//! 名单里的，也经巡检告诉调度员（[`spawn_reap_reporter`]）。
//!
//! 调用者是不是调度员，由 `DelegationListener::require_dispatcher` 在调用时查过了才会到这里。

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use sea_orm::sea_query::Expr;
use sea_orm::{
    ActiveEnum, ActiveModelTrait, ColumnTrait, EntityTrait, PaginatorTrait, QueryFilter,
    QueryOrder, QuerySelect, Set,
};
use serde::Serialize;

use crate::acp::delegation::transport::{DispatchOp, DispatchSendMode};
use crate::db::entities::conversation::ConversationKind;
use crate::db::entities::dispatch_scheduled_message::{self as scheduled, ScheduledMessageStatus};
use crate::db::service::conversation_service;
use crate::db::AppDatabase;

use super::dispatch_send::{DispatchSessions, SendOutcome};
use super::dispatch_tools::DispatchAnswer;
use super::dispatch_watch::{session_link, DispatchWatch};

/// 定时任务多久看一次（新约的、取消的会马上叫醒它）。和自动化的轮询一样 30 秒。
pub const SCHEDULE_TICK: Duration = Duration::from_secs(30);
/// 到点时 codeg 没在运行、重启后才看到的：晚了这么久以内照发，再晚就标成失败、报告，
/// 不发过时的指令。
pub const MISSED_GRACE: chrono::Duration = chrono::Duration::hours(2);
/// 晚了这么久以上，发出去的消息里写明晚了几分钟。
const LATE_NOTE_AFTER: chrono::Duration = chrono::Duration::minutes(2);
/// 最远能约到多久以后。
pub const MAX_AHEAD: chrono::Duration = chrono::Duration::days(30);
/// `at` 比现在早这么多以内算「现在」（两边时钟、模型算时间的误差）；再早就拒绝。
const PAST_SLACK: chrono::Duration = chrono::Duration::seconds(60);
/// 还在等的定时消息最多这么多条。
pub const MAX_PENDING: u64 = 200;
/// 一条定时消息最多这么多个字符。
pub const TEXT_MAX_CHARS: usize = 20_000;
/// `list_scheduled_messages` 除了还在等的，再列最近结束的这么多条。
const LIST_FINISHED_MAX: u64 = 20;
/// 报给巡检时带原文的前这么多个字符。
const REPORT_EXCERPT_CHARS: usize = 100;
/// 到点发出去的消息里，「〔来自调度员〕」下面那一行的开头。
pub const SCHEDULED_MARK: &str = "〔定时消息〕";

// -------- 发送和报告 ---------------------------------------------------------

/// 到点时怎么发：生产上是 [`SessionsSender`]（`send_to_session` 同一条路）。
#[async_trait]
pub trait ScheduledSender: Send + Sync {
    async fn send(
        &self,
        creator: i32,
        target: i32,
        text: &str,
        mode: DispatchSendMode,
    ) -> Result<SendOutcome, String>;
}

/// 生产上的 [`ScheduledSender`]：调度员的 `send_to_session`，排队、恢复会话、用户接手
/// 30 分钟内挡下、打「调度」标签，都和调度员自己发一样。
pub struct SessionsSender(pub Arc<DispatchSessions>);

#[async_trait]
impl ScheduledSender for SessionsSender {
    async fn send(
        &self,
        creator: i32,
        target: i32,
        text: &str,
        mode: DispatchSendMode,
    ) -> Result<SendOutcome, String> {
        self.0.send_to_session(creator, target, text, mode).await
    }
}

/// 告诉调度员：生产上是巡检（`DispatchWatch`）。
#[async_trait]
pub trait ScheduleReporter: Send + Sync {
    /// 放一件事进巡检的待发列表（不看名单），`key` 去重。
    async fn report(&self, conversation_id: i32, title: String, key: String, text: String);
    /// 会话在不在巡检名单里。
    async fn watched(&self, conversation_id: i32) -> bool;
}

#[async_trait]
impl ScheduleReporter for DispatchWatch {
    async fn report(&self, conversation_id: i32, title: String, key: String, text: String) {
        self.push_notice(conversation_id, title, key, text).await;
    }

    async fn watched(&self, conversation_id: i32) -> bool {
        match self.roster().await {
            Ok(roster) => roster.includes(conversation_id),
            Err(e) => {
                tracing::warn!("[dispatch-schedule] read the watch list: {e}");
                false
            }
        }
    }
}

// -------- 工具的结果 ---------------------------------------------------------

/// 一条定时消息（三个工具返回的）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ScheduledView {
    pub schedule_id: i32,
    pub session_id: i32,
    pub link: String,
    pub text: String,
    pub mode: String,
    pub due_at: DateTime<Utc>,
    pub status: ScheduledMessageStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure_reason: Option<String>,
    /// 发出去时 `send_to_session` 的结果（JSON）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    pub created_by: i32,
    pub created_at: DateTime<Utc>,
}

impl From<scheduled::Model> for ScheduledView {
    fn from(row: scheduled::Model) -> Self {
        Self {
            schedule_id: row.id,
            session_id: row.target_conversation_id,
            link: session_link(row.target_conversation_id),
            text: row.text,
            mode: row.mode,
            due_at: row.due_at,
            status: row.status,
            failure_reason: row.failure_reason,
            result: row.result,
            created_by: row.creator_conversation_id,
            created_at: row.created_at,
        }
    }
}

/// `schedule_message` 的参数（companion 只做了类型上的整理）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScheduleRequest {
    pub session_id: i32,
    pub text: String,
    pub at: Option<String>,
    pub delay_seconds: Option<u64>,
    pub mode: DispatchSendMode,
}

pub fn mode_name(mode: DispatchSendMode) -> &'static str {
    match mode {
        DispatchSendMode::Queue => "queue",
        DispatchSendMode::Steer => "steer",
        DispatchSendMode::Interrupt => "interrupt",
    }
}

fn utc(at: DateTime<Utc>) -> String {
    at.format("%Y-%m-%d %H:%M:%S UTC").to_string()
}

fn excerpt(text: &str) -> String {
    let text = text.trim();
    let head: String = text
        .chars()
        .take(REPORT_EXCERPT_CHARS)
        .map(|c| if c == '\n' || c == '\r' { ' ' } else { c })
        .collect();
    if text.chars().count() > REPORT_EXCERPT_CHARS {
        format!("{head}…")
    } else {
        head
    }
}

/// `at` / `delay_seconds` 换成发送时间。
fn resolve_due(
    at: Option<&str>,
    delay_seconds: Option<u64>,
    now: DateTime<Utc>,
) -> Result<DateTime<Utc>, String> {
    let due = match (at.map(str::trim).filter(|a| !a.is_empty()), delay_seconds) {
        (Some(_), Some(_)) => {
            return Err("Give either `at` or `delay_seconds`, not both.".to_string())
        }
        (None, None) => {
            return Err(
                "`at` (an ISO 8601 time with a time zone) or `delay_seconds` is required."
                    .to_string(),
            )
        }
        (Some(at), None) => DateTime::parse_from_rfc3339(at)
            .map_err(|_| {
                format!(
                    "`at` must be an ISO 8601 time with a time zone, like \
                     2026-12-30T16:52:00Z or 2026-12-31T00:52:00+08:00 (got `{at}`)."
                )
            })?
            .with_timezone(&Utc),
        (None, Some(secs)) => {
            let secs = i64::try_from(secs).unwrap_or(i64::MAX);
            match chrono::Duration::try_seconds(secs).and_then(|d| now.checked_add_signed(d)) {
                Some(due) => due,
                None => return Err(too_far()),
            }
        }
    };
    if due < now - PAST_SLACK {
        return Err(format!(
            "`at` {} is in the past (it is now {}).",
            utc(due),
            utc(now)
        ));
    }
    if due > now + MAX_AHEAD {
        return Err(too_far());
    }
    Ok(due.max(now))
}

fn too_far() -> String {
    format!(
        "A message can be scheduled at most {} days ahead.",
        MAX_AHEAD.num_days()
    )
}

// -------- 定时任务 -----------------------------------------------------------

/// 调度员的定时消息。进程里一份。
pub struct DispatchScheduler {
    db: AppDatabase,
    sender: Arc<dyn ScheduledSender>,
    reporter: Arc<dyn ScheduleReporter>,
    wake: tokio::sync::Notify,
}

static SCHEDULER: OnceLock<Arc<DispatchScheduler>> = OnceLock::new();

/// 在这个进程里接上定时消息，只接一次。
pub fn install(scheduler: Arc<DispatchScheduler>) {
    if SCHEDULER.set(scheduler).is_err() {
        tracing::warn!("[dispatch-schedule] the scheduler was installed twice");
    }
}

pub fn installed() -> Option<&'static Arc<DispatchScheduler>> {
    SCHEDULER.get()
}

/// `dispatch` 组里三个定时消息工具的回答（`DispatchTools::answer` 转过来）。
pub async fn answer(caller: i32, op: DispatchOp) -> DispatchAnswer {
    match installed() {
        Some(scheduler) => scheduler.answer(caller, op, Utc::now()).await,
        None => DispatchAnswer::unavailable(),
    }
}

impl DispatchScheduler {
    pub fn new(
        db: AppDatabase,
        sender: Arc<dyn ScheduledSender>,
        reporter: Arc<dyn ScheduleReporter>,
    ) -> Self {
        Self {
            db,
            sender,
            reporter,
            wake: tokio::sync::Notify::new(),
        }
    }

    /// 回答一次工具调用。不是定时消息的三个工具时回 unavailable。
    pub async fn answer(&self, caller: i32, op: DispatchOp, now: DateTime<Utc>) -> DispatchAnswer {
        match op {
            DispatchOp::ScheduleMessage {
                session_id,
                text,
                at,
                delay_seconds,
                mode,
            } => {
                let request = ScheduleRequest {
                    session_id,
                    text,
                    at,
                    delay_seconds,
                    mode,
                };
                match self.schedule(caller, request, now).await {
                    Ok(view) => {
                        let minutes = (view.due_at - now).num_minutes();
                        DispatchAnswer::done(
                            format!(
                                "Scheduled message {} to session {} at {} (in about {} minute(s)), \
                                 mode `{}`. codeg sends it then, also after a restart (one found more \
                                 than {} hours late is not sent: it fails and is reported). If it \
                                 cannot be sent (the user took over the session, the session is gone, \
                                 …) a 〔巡检〕 note tells you. See it with list_scheduled_messages, \
                                 cancel it with cancel_scheduled_message.",
                                view.schedule_id,
                                view.session_id,
                                utc(view.due_at),
                                minutes.max(0),
                                view.mode,
                                MISSED_GRACE.num_hours(),
                            ),
                            serde_json::to_value(&view).unwrap_or_default(),
                        )
                    }
                    Err(message) => DispatchAnswer::refused(message),
                }
            }
            DispatchOp::ListScheduledMessages { session_id } => match self.list(session_id).await {
                Ok(views) => {
                    let pending = views
                        .iter()
                        .filter(|v| v.status == ScheduledMessageStatus::Pending)
                        .count();
                    DispatchAnswer::done(
                        format!(
                            "{} scheduled message(s) waiting; {} listed in all (waiting ones \
                                 first, then the most recently finished).",
                            pending,
                            views.len()
                        ),
                        serde_json::json!({ "messages": views }),
                    )
                }
                Err(message) => DispatchAnswer::refused(message),
            },
            DispatchOp::CancelScheduledMessage { schedule_id } => {
                match self.cancel(schedule_id).await {
                    Ok(view) => DispatchAnswer::done(
                        format!(
                            "Cancelled scheduled message {} to session {} (it was due at {}); it \
                             will not be sent.",
                            view.schedule_id,
                            view.session_id,
                            utc(view.due_at)
                        ),
                        serde_json::to_value(&view).unwrap_or_default(),
                    ),
                    Err(message) => DispatchAnswer::refused(message),
                }
            }
            _ => DispatchAnswer::unavailable(),
        }
    }

    /// `schedule_message`：查过参数和目标，存一行，叫醒定时任务。
    pub async fn schedule(
        &self,
        caller: i32,
        request: ScheduleRequest,
        now: DateTime<Utc>,
    ) -> Result<ScheduledView, String> {
        let text = request.text.trim();
        if text.is_empty() {
            return Err("`text` is required and must not be empty".to_string());
        }
        if text.chars().count() > TEXT_MAX_CHARS {
            return Err(format!(
                "`text` is too long: at most {TEXT_MAX_CHARS} characters."
            ));
        }
        let due = resolve_due(request.at.as_deref(), request.delay_seconds, now)?;
        let session_id = request.session_id;
        if session_id == caller {
            return Err(
                "You cannot schedule a message to your own conversation; to be reminded \
                 yourself, schedule it to the session the reminder is about."
                    .to_string(),
            );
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
                "Session {session_id} is a delegated sub-session; schedule the message to its \
                 parent session instead."
            ));
        }
        let pending = scheduled::Entity::find()
            .filter(scheduled::Column::Status.eq(ScheduledMessageStatus::Pending))
            .count(&self.db.conn)
            .await
            .map_err(|e| format!("Could not read the scheduled messages: {e}"))?;
        if pending >= MAX_PENDING {
            return Err(format!(
                "There are already {pending} scheduled messages waiting (at most \
                 {MAX_PENDING}); cancel some with cancel_scheduled_message first."
            ));
        }
        let inserted = scheduled::ActiveModel {
            target_conversation_id: Set(session_id),
            creator_conversation_id: Set(caller),
            text: Set(text.to_string()),
            mode: Set(mode_name(request.mode).to_string()),
            due_at: Set(due),
            status: Set(ScheduledMessageStatus::Pending),
            failure_reason: Set(None),
            result: Set(None),
            created_at: Set(now),
            updated_at: Set(now),
            ..Default::default()
        }
        .insert(&self.db.conn)
        .await
        .map_err(|e| format!("Could not save the scheduled message: {e}"))?;
        self.wake.notify_one();
        Ok(inserted.into())
    }

    /// `list_scheduled_messages`：还在等的（按时间先后），再加最近结束的几条。
    pub async fn list(&self, session_id: Option<i32>) -> Result<Vec<ScheduledView>, String> {
        let scoped = || {
            let query = scheduled::Entity::find();
            match session_id {
                Some(id) => query.filter(scheduled::Column::TargetConversationId.eq(id)),
                None => query,
            }
        };
        let read = |e: sea_orm::DbErr| format!("Could not read the scheduled messages: {e}");
        let mut rows = scoped()
            .filter(scheduled::Column::Status.is_in([
                ScheduledMessageStatus::Pending,
                ScheduledMessageStatus::Sending,
            ]))
            .order_by_asc(scheduled::Column::DueAt)
            .order_by_asc(scheduled::Column::Id)
            .limit(MAX_PENDING)
            .all(&self.db.conn)
            .await
            .map_err(read)?;
        rows.extend(
            scoped()
                .filter(scheduled::Column::Status.is_not_in([
                    ScheduledMessageStatus::Pending,
                    ScheduledMessageStatus::Sending,
                ]))
                .order_by_desc(scheduled::Column::UpdatedAt)
                .order_by_desc(scheduled::Column::Id)
                .limit(LIST_FINISHED_MAX)
                .all(&self.db.conn)
                .await
                .map_err(read)?,
        );
        Ok(rows.into_iter().map(ScheduledView::from).collect())
    }

    /// `cancel_scheduled_message`：只有还在等的能取消。
    pub async fn cancel(&self, schedule_id: i32) -> Result<ScheduledView, String> {
        let row = scheduled::Entity::find_by_id(schedule_id)
            .one(&self.db.conn)
            .await
            .map_err(|e| format!("Could not read the scheduled messages: {e}"))?
            .ok_or_else(|| {
                format!("No scheduled message {schedule_id}; see list_scheduled_messages.")
            })?;
        if row.status != ScheduledMessageStatus::Pending {
            return Err(format!(
                "Scheduled message {schedule_id} is no longer waiting (it is `{}`), so it cannot \
                 be cancelled.",
                status_name(row.status)
            ));
        }
        let now = Utc::now();
        let changed = scheduled::Entity::update_many()
            .col_expr(
                scheduled::Column::Status,
                Expr::value(ScheduledMessageStatus::Cancelled.to_value()),
            )
            .col_expr(scheduled::Column::UpdatedAt, Expr::value(now))
            .filter(scheduled::Column::Id.eq(schedule_id))
            .filter(scheduled::Column::Status.eq(ScheduledMessageStatus::Pending))
            .exec(&self.db.conn)
            .await
            .map_err(|e| format!("Could not cancel scheduled message {schedule_id}: {e}"))?;
        if changed.rows_affected == 0 {
            return Err(format!(
                "Scheduled message {schedule_id} was being sent just now, so it could not be \
                 cancelled; see list_scheduled_messages."
            ));
        }
        self.wake.notify_one();
        Ok(ScheduledView {
            status: ScheduledMessageStatus::Cancelled,
            ..ScheduledView::from(row)
        })
    }

    /// 起定时任务：先处理上次没收尾的，然后每 `tick`（或者有新约的、取消的）看一次。
    pub fn spawn(self: Arc<Self>, tick: Duration) {
        tokio::spawn(async move { self.run(tick).await });
    }

    async fn run(self: Arc<Self>, tick: Duration) {
        self.recover_after_restart(Utc::now()).await;
        loop {
            self.run_due(Utc::now()).await;
            let wait = match self.next_due().await {
                Some(at) => (at - Utc::now())
                    .to_std()
                    .unwrap_or(Duration::ZERO)
                    .clamp(Duration::from_secs(1), tick),
                None => tick,
            };
            tokio::select! {
                _ = self.wake.notified() => {}
                _ = tokio::time::sleep(wait) => {}
            }
        }
    }

    async fn next_due(&self) -> Option<DateTime<Utc>> {
        scheduled::Entity::find()
            .filter(scheduled::Column::Status.eq(ScheduledMessageStatus::Pending))
            .order_by_asc(scheduled::Column::DueAt)
            .one(&self.db.conn)
            .await
            .ok()
            .flatten()
            .map(|row| row.due_at)
    }

    /// 启动时：上次正在发（`sending`）的，不知道发出去没有，标成失败并报告，不重发
    /// （重发可能让会话把同一件事做两遍）。
    pub async fn recover_after_restart(&self, now: DateTime<Utc>) {
        let rows = match scheduled::Entity::find()
            .filter(scheduled::Column::Status.eq(ScheduledMessageStatus::Sending))
            .all(&self.db.conn)
            .await
        {
            Ok(rows) => rows,
            Err(e) => {
                tracing::warn!("[dispatch-schedule] read the scheduled messages: {e}");
                return;
            }
        };
        for row in rows {
            self.fail(
                row,
                "codeg 重启时这条正在发，不知道发出去没有，没有重发（要发请重新约或直接 send_to_session）"
                    .to_string(),
                now,
            )
            .await;
        }
    }

    /// 发到点的：按时间先后一条一条发，结果写回表。返回这次处理了几条。
    pub async fn run_due(&self, now: DateTime<Utc>) -> usize {
        let due = match scheduled::Entity::find()
            .filter(scheduled::Column::Status.eq(ScheduledMessageStatus::Pending))
            .filter(scheduled::Column::DueAt.lte(now))
            .order_by_asc(scheduled::Column::DueAt)
            .order_by_asc(scheduled::Column::Id)
            .all(&self.db.conn)
            .await
        {
            Ok(rows) => rows,
            Err(e) => {
                tracing::warn!("[dispatch-schedule] read the due messages: {e}");
                return 0;
            }
        };
        let mut handled = 0;
        for row in due {
            if self.claim(row.id, now).await {
                handled += 1;
                self.deliver(row, now).await;
            }
        }
        handled
    }

    /// 把一条从 `pending` 改成 `sending`；别人（取消、另一次处理）先动了就是 `false`。
    async fn claim(&self, id: i32, now: DateTime<Utc>) -> bool {
        scheduled::Entity::update_many()
            .col_expr(
                scheduled::Column::Status,
                Expr::value(ScheduledMessageStatus::Sending.to_value()),
            )
            .col_expr(scheduled::Column::UpdatedAt, Expr::value(now))
            .filter(scheduled::Column::Id.eq(id))
            .filter(scheduled::Column::Status.eq(ScheduledMessageStatus::Pending))
            .exec(&self.db.conn)
            .await
            .is_ok_and(|r| r.rows_affected == 1)
    }

    async fn deliver(&self, row: scheduled::Model, now: DateTime<Utc>) {
        let late = now - row.due_at;
        if late > MISSED_GRACE {
            let reason = format!(
                "到点（{}）时 codeg 没在运行，重启后已经晚了 {} 分钟，超过 {} 小时没有补发，免得发出过时的安排",
                utc(row.due_at),
                late.num_minutes(),
                MISSED_GRACE.num_hours()
            );
            self.fail(row, reason, now).await;
            return;
        }
        let Some(mode) = DispatchSendMode::parse(&row.mode) else {
            let reason = format!("记下的发送模式 `{}` 不认识", row.mode);
            self.fail(row, reason, now).await;
            return;
        };
        let mut head = format!(
            "{SCHEDULED_MARK}调度员 {} 约好在 {} 发给你的：",
            utc(row.created_at),
            utc(row.due_at)
        );
        if late > LATE_NOTE_AFTER {
            head.push_str(&format!(
                "（codeg 当时没在运行或在忙，晚了 {} 分钟才发）",
                late.num_minutes()
            ));
        }
        let body = format!("{head}\n{}", row.text);
        match self
            .sender
            .send(
                row.creator_conversation_id,
                row.target_conversation_id,
                &body,
                mode,
            )
            .await
        {
            Ok(outcome) => {
                let result = serde_json::to_string(&outcome).unwrap_or_default();
                let mut active: scheduled::ActiveModel = row.into();
                active.status = Set(ScheduledMessageStatus::Sent);
                active.result = Set(Some(result));
                active.updated_at = Set(Utc::now());
                if let Err(e) = active.update(&self.db.conn).await {
                    tracing::warn!("[dispatch-schedule] record a sent message: {e}");
                }
            }
            Err(reason) => self.fail(row, reason, now).await,
        }
    }

    /// 标成失败，经巡检告诉调度员。
    async fn fail(&self, row: scheduled::Model, reason: String, now: DateTime<Utc>) {
        tracing::warn!(
            schedule_id = row.id,
            target = row.target_conversation_id,
            "[dispatch-schedule] a scheduled message was not sent: {reason}"
        );
        let id = row.id;
        let target = row.target_conversation_id;
        let due = row.due_at;
        let text = row.text.clone();
        let mut active: scheduled::ActiveModel = row.into();
        active.status = Set(ScheduledMessageStatus::Failed);
        active.failure_reason = Set(Some(reason.clone()));
        active.updated_at = Set(now);
        if let Err(e) = active.update(&self.db.conn).await {
            tracing::warn!("[dispatch-schedule] record a failed message: {e}");
        }
        let title = title_of(&self.db, target).await;
        self.reporter
            .report(
                target,
                title,
                format!("scheduled:{id}"),
                format!(
                    "定时消息 {id}（约在 {}）没有发出去：{}（原文：「{}」）",
                    utc(due),
                    reason.trim(),
                    excerpt(&text)
                ),
            )
            .await;
    }
}

fn status_name(status: ScheduledMessageStatus) -> &'static str {
    match status {
        ScheduledMessageStatus::Pending => "pending",
        ScheduledMessageStatus::Sending => "sending",
        ScheduledMessageStatus::Sent => "sent",
        ScheduledMessageStatus::Failed => "failed",
        ScheduledMessageStatus::Cancelled => "cancelled",
    }
}

async fn title_of(db: &AppDatabase, conversation_id: i32) -> String {
    conversation_service::get_by_id(&db.conn, conversation_id)
        .await
        .ok()
        .and_then(|row| row.title)
        .unwrap_or_default()
}

// -------- 后台任务被空闲回收停掉 ---------------------------------------------

/// 订阅空闲回收（`acp::manager::idle_reap`）：停掉的连接还挂着后台任务、会话在巡检名单里
/// 时，经巡检告诉调度员。不在名单里的只有回收那边记的那条警告日志。
pub fn spawn_reap_reporter(db: AppDatabase, reporter: Arc<dyn ScheduleReporter>) {
    let mut reaped = crate::acp::manager::reaped_background_work();
    tokio::spawn(async move {
        use tokio::sync::broadcast::error::RecvError;
        loop {
            match reaped.recv().await {
                Ok(work) => report_reaped(&db, reporter.as_ref(), work).await,
                Err(RecvError::Lagged(n)) => {
                    tracing::warn!("[dispatch-schedule] missed {n} reaped-background reports");
                }
                Err(RecvError::Closed) => return,
            }
        }
    });
}

/// 一条「后台任务被空闲回收停掉」的巡检说明。
pub fn reaped_note(work: &crate::acp::manager::ReapedBackgroundWork) -> String {
    let tasks = work
        .tasks
        .iter()
        .map(|t| format!("「{}」", excerpt(t)))
        .collect::<Vec<_>>()
        .join("、");
    format!(
        "后台任务 {tasks} 已经超过 {} 分钟没有任何动静，也看不到它的进程还活着，codeg 空闲回收时\
         把它连同智能体进程一起停掉了。会话不会自己到点醒来：它要是在等某个时间再做事，\
         用 schedule_message 到点叫醒它，或者用 send_to_session 让它接着做",
        work.keepalive_minutes
    )
}

async fn report_reaped(
    db: &AppDatabase,
    reporter: &dyn ScheduleReporter,
    work: crate::acp::manager::ReapedBackgroundWork,
) {
    let Some(conversation_id) = work.conversation_id else {
        return;
    };
    if !reporter.watched(conversation_id).await {
        return;
    }
    let title = title_of(db, conversation_id).await;
    reporter
        .report(
            conversation_id,
            title,
            format!("reaped:{}", work.connection_id),
            reaped_note(&work),
        )
        .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::session_info::LiveSnapshot;
    use crate::commands::dispatch_send::{DriverError, SessionDriver, TargetNow};
    use crate::commands::dispatch_tools::FROM_DISPATCHER;
    use crate::commands::dispatch_watch::DirectUserRecord;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use crate::models::agent::AgentType;
    use crate::models::DbConversationSummary;
    use crate::web::event_bridge::EventEmitter;
    use chrono::TimeZone;
    use std::collections::HashMap;
    use std::sync::Mutex as StdMutex;
    use tokio::sync::broadcast;

    fn t0() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 30, 14, 35, 0).unwrap()
    }

    fn mins(m: i64) -> chrono::Duration {
        chrono::Duration::minutes(m)
    }

    /// 桩：每个会话的样子由测试摆好，发出去的记下来。
    struct StubDriver {
        now: StdMutex<HashMap<i32, TargetNow>>,
        sent: StdMutex<Vec<(i32, String)>>,
        /// 留着发送端：排队任务等动静时不会因为通道关了而空转。
        wakes: broadcast::Sender<()>,
    }

    impl Default for StubDriver {
        fn default() -> Self {
            Self {
                now: StdMutex::new(HashMap::new()),
                sent: StdMutex::new(Vec::new()),
                wakes: broadcast::channel(4).0,
            }
        }
    }

    impl StubDriver {
        fn set(&self, id: i32, edit: impl FnOnce(&mut TargetNow)) {
            edit(self.now.lock().unwrap().entry(id).or_default());
        }
        fn sent(&self) -> Vec<(i32, String)> {
            self.sent.lock().unwrap().clone()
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
            LiveSnapshot::default()
        }
        async fn resume(&self, conversation: &DbConversationSummary) -> Result<String, String> {
            let conn_id = format!("conn-r{}", conversation.id);
            self.set(conversation.id, |n| n.conn_id = Some(conn_id.clone()));
            Ok(conn_id)
        }
        async fn send(
            &self,
            _conn_id: &str,
            _folder_id: i32,
            conversation_id: i32,
            text: String,
        ) -> Result<(), DriverError> {
            if self.now(conversation_id).await.running {
                return Err(DriverError::Busy);
            }
            self.sent.lock().unwrap().push((conversation_id, text));
            self.set(conversation_id, |n| n.running = true);
            Ok(())
        }
        async fn steer(&self, _conn_id: &str, _text: String) -> Result<(), DriverError> {
            Err(DriverError::NoActiveTurn)
        }
        async fn cancel(&self, _conn_id: &str) -> Result<(), String> {
            Ok(())
        }
        fn wakes(&self) -> broadcast::Receiver<()> {
            self.wakes.subscribe()
        }
    }

    /// 桩：记下报给巡检的事；名单由测试摆好。
    #[derive(Default)]
    struct StubReporter {
        reports: StdMutex<Vec<(i32, String, String)>>,
        watched: StdMutex<Vec<i32>>,
    }

    impl StubReporter {
        fn reports(&self) -> Vec<(i32, String, String)> {
            self.reports.lock().unwrap().clone()
        }
    }

    #[async_trait]
    impl ScheduleReporter for StubReporter {
        async fn report(&self, conversation_id: i32, _title: String, key: String, text: String) {
            self.reports
                .lock()
                .unwrap()
                .push((conversation_id, key, text));
        }
        async fn watched(&self, conversation_id: i32) -> bool {
            self.watched.lock().unwrap().contains(&conversation_id)
        }
    }

    struct Fixture {
        db: AppDatabase,
        driver: Arc<StubDriver>,
        reporter: Arc<StubReporter>,
        scheduler: DispatchScheduler,
        /// 调度员自己的对话。
        caller: i32,
        folder_id: i32,
    }

    async fn fixture() -> Fixture {
        let db = fresh_in_memory_db().await;
        let folder_id = seed_folder(&db, "/tmp/proj-schedule").await;
        let caller = seed_conversation(&db, folder_id, AgentType::ClaudeCode).await;
        let driver = Arc::new(StubDriver::default());
        let sessions = Arc::new(DispatchSessions::new(
            AppDatabase {
                conn: db.conn.clone(),
            },
            EventEmitter::Noop,
            driver.clone(),
        ));
        let reporter = Arc::new(StubReporter::default());
        let scheduler = DispatchScheduler::new(
            AppDatabase {
                conn: db.conn.clone(),
            },
            Arc::new(SessionsSender(sessions)),
            reporter.clone(),
        );
        Fixture {
            db,
            driver,
            reporter,
            scheduler,
            caller,
            folder_id,
        }
    }

    impl Fixture {
        async fn target(&self) -> i32 {
            seed_conversation(&self.db, self.folder_id, AgentType::ClaudeCode).await
        }

        async fn schedule_in(&self, target: i32, delay: u64, text: &str) -> ScheduledView {
            self.scheduler
                .schedule(
                    self.caller,
                    ScheduleRequest {
                        session_id: target,
                        text: text.to_string(),
                        at: None,
                        delay_seconds: Some(delay),
                        mode: DispatchSendMode::Queue,
                    },
                    t0(),
                )
                .await
                .expect("scheduled")
        }

        async fn row(&self, id: i32) -> scheduled::Model {
            scheduled::Entity::find_by_id(id)
                .one(&self.db.conn)
                .await
                .unwrap()
                .unwrap()
        }
    }

    /// 到点前不发；到点后照 `send_to_session` 的路发（目标没有连接就先恢复），
    /// 第一行「〔来自调度员〕」，第二行写明是定时消息、原定时间；表里记成 `sent`。
    #[tokio::test]
    async fn a_due_message_is_sent_once_at_its_time() {
        let f = fixture().await;
        let target = f.target().await;
        let view = f
            .schedule_in(target, 2 * 3600, "到点了，连那两台机器")
            .await;
        assert_eq!(view.status, ScheduledMessageStatus::Pending);
        assert_eq!(view.due_at, t0() + chrono::Duration::hours(2));

        assert_eq!(f.scheduler.run_due(t0() + mins(119)).await, 0);
        assert!(f.driver.sent().is_empty());

        assert_eq!(f.scheduler.run_due(t0() + mins(120)).await, 1);
        let sent = f.driver.sent();
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert_eq!(sent[0].0, target);
        let lines: Vec<&str> = sent[0].1.lines().collect();
        assert_eq!(lines[0], FROM_DISPATCHER);
        assert!(lines[1].starts_with(SCHEDULED_MARK), "{}", lines[1]);
        assert!(lines[1].contains("2026-12-30 16:35:00 UTC"), "{}", lines[1]);
        assert!(!lines[1].contains("晚了"), "{}", lines[1]);
        assert_eq!(lines[2], "到点了，连那两台机器");
        let row = f.row(view.schedule_id).await;
        assert_eq!(row.status, ScheduledMessageStatus::Sent);
        assert!(row.result.as_deref().unwrap().contains("\"sent\""));
        assert!(f.reporter.reports().is_empty());

        // 不会再发第二次。
        assert_eq!(f.scheduler.run_due(t0() + mins(150)).await, 0);
        assert_eq!(f.driver.sent().len(), 1);
    }

    /// `queue`：目标在跑时进调度员的排队，不打断它；表里照样是 `sent`，结果写明 `queued`。
    #[tokio::test]
    async fn a_busy_target_gets_it_queued() {
        let f = fixture().await;
        let target = f.target().await;
        f.driver.set(target, |n| {
            n.conn_id = Some("conn-busy".into());
            n.running = true;
        });
        let view = f.schedule_in(target, 60, "做完以后再跑一遍测试").await;
        assert_eq!(f.scheduler.run_due(t0() + mins(1)).await, 1);
        assert!(f.driver.sent().is_empty());
        let row = f.row(view.schedule_id).await;
        assert_eq!(row.status, ScheduledMessageStatus::Sent);
        assert!(
            row.result.as_deref().unwrap().contains("\"queued\""),
            "{:?}",
            row.result
        );
    }

    /// 取消以后到点不发；已经不在等的取消不了。
    #[tokio::test]
    async fn a_cancelled_message_is_not_sent() {
        let f = fixture().await;
        let target = f.target().await;
        let view = f.schedule_in(target, 60, "取消我").await;
        let cancelled = f.scheduler.cancel(view.schedule_id).await.unwrap();
        assert_eq!(cancelled.status, ScheduledMessageStatus::Cancelled);
        assert_eq!(f.scheduler.run_due(t0() + mins(5)).await, 0);
        assert!(f.driver.sent().is_empty());
        assert_eq!(
            f.row(view.schedule_id).await.status,
            ScheduledMessageStatus::Cancelled
        );
        let again = f.scheduler.cancel(view.schedule_id).await.unwrap_err();
        assert!(again.contains("no longer waiting"), "{again}");
        assert!(f.scheduler.cancel(9999).await.is_err());
    }

    /// 用户 30 分钟内亲自在目标里说过话：和 `send_to_session` 一样被挡下，不发、不绕过；
    /// 记成失败，原因写明，经巡检报给调度员。
    #[tokio::test]
    async fn a_message_held_by_the_user_fails_and_is_reported() {
        let f = fixture().await;
        let target = f.target().await;
        f.driver.set(target, |n| {
            n.conn_id = Some("conn-held".into());
            n.direct_user = Some(DirectUserRecord {
                at: Utc::now() - mins(5),
                excerpt: "先别动数据库".into(),
            });
        });
        let view = f.schedule_in(target, 60, "按计划改表").await;
        assert_eq!(f.scheduler.run_due(t0() + mins(1)).await, 1);
        assert!(f.driver.sent().is_empty(), "nothing may be sent");
        let row = f.row(view.schedule_id).await;
        assert_eq!(row.status, ScheduledMessageStatus::Failed);
        let reason = row.failure_reason.unwrap();
        assert!(reason.contains("held by the user"), "{reason}");
        assert!(reason.contains("先别动数据库"), "{reason}");
        let reports = f.reporter.reports();
        assert_eq!(reports.len(), 1, "{reports:?}");
        assert_eq!(reports[0].0, target);
        assert_eq!(reports[0].1, format!("scheduled:{}", view.schedule_id));
        assert!(reports[0].2.contains("没有发出去"), "{}", reports[0].2);
        assert!(reports[0].2.contains("按计划改表"), "{}", reports[0].2);
    }

    /// 重启以后：到点没发、晚了不到 2 小时的照发，消息里写明晚了多久；晚了超过 2 小时的
    /// 不发，标成失败并报告；重启时正在发的标成失败、不重发。
    #[tokio::test]
    async fn after_a_restart_late_ones_are_sent_or_failed_and_sending_ones_are_not_resent() {
        let f = fixture().await;
        let recent = f.target().await;
        let stale = f.target().await;
        let inflight = f.target().await;
        let a = f.schedule_in(recent, 60, "晚一点也要发").await;
        let b = f.schedule_in(stale, 60, "太晚了就别发").await;
        let c = f.schedule_in(inflight, 60, "发到一半").await;
        // 上一个进程正在发 c 时没了。
        let mut active: scheduled::ActiveModel = f.row(c.schedule_id).await.into();
        active.status = Set(ScheduledMessageStatus::Sending);
        active.update(&f.db.conn).await.unwrap();
        // b 定得更早：重启时已经晚了 3 小时。
        let mut active: scheduled::ActiveModel = f.row(b.schedule_id).await.into();
        active.due_at = Set(t0() - mins(119));
        active.update(&f.db.conn).await.unwrap();

        let restarted = t0() + mins(61);
        f.scheduler.recover_after_restart(restarted).await;
        f.scheduler.run_due(restarted).await;

        let sent = f.driver.sent();
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert_eq!(sent[0].0, recent);
        assert!(sent[0].1.contains("晚了 60 分钟"), "{}", sent[0].1);
        assert_eq!(
            f.row(a.schedule_id).await.status,
            ScheduledMessageStatus::Sent
        );

        let b_row = f.row(b.schedule_id).await;
        assert_eq!(b_row.status, ScheduledMessageStatus::Failed);
        assert!(b_row.failure_reason.unwrap().contains("没有补发"));
        let c_row = f.row(c.schedule_id).await;
        assert_eq!(c_row.status, ScheduledMessageStatus::Failed);
        assert!(c_row.failure_reason.unwrap().contains("没有重发"));

        let mut reported: Vec<i32> = f.reporter.reports().iter().map(|r| r.0).collect();
        reported.sort_unstable();
        let mut expected = vec![stale, inflight];
        expected.sort_unstable();
        assert_eq!(reported, expected);
    }

    /// 参数：`at` 和 `delay_seconds` 只能给一个；`at` 要带时区、不能在过去、最多 30 天后；
    /// 不能约给自己、不存在的会话；空的不行。`at` 刚过去一点算现在。
    #[tokio::test]
    async fn schedule_checks_its_arguments() {
        let f = fixture().await;
        let target = f.target().await;
        let request =
            |at: Option<&str>, delay: Option<u64>, session_id: i32, text: &str| ScheduleRequest {
                session_id,
                text: text.to_string(),
                at: at.map(str::to_string),
                delay_seconds: delay,
                mode: DispatchSendMode::Queue,
            };
        for (req, part) in [
            (request(None, None, target, "x"), "is required"),
            (
                request(Some("2026-12-30T16:52:00Z"), Some(5), target, "x"),
                "not both",
            ),
            (
                request(Some("2026-12-30 16:52"), None, target, "x"),
                "time zone",
            ),
            (
                request(Some("2026-12-30T10:00:00Z"), None, target, "x"),
                "in the past",
            ),
            (request(None, Some(31 * 86_400), target, "x"), "30 days"),
            (
                request(None, Some(60), f.caller, "x"),
                "your own conversation",
            ),
            (request(None, Some(60), 9999, "x"), "No session"),
            (request(None, Some(60), target, "  "), "must not be empty"),
        ] {
            let error = f.scheduler.schedule(f.caller, req, t0()).await.unwrap_err();
            assert!(error.contains(part), "`{part}` missing: {error}");
        }
        let at = f
            .scheduler
            .schedule(
                f.caller,
                request(Some("2026-12-31T00:52:00+08:00"), None, target, "到点"),
                t0(),
            )
            .await
            .unwrap();
        assert_eq!(
            at.due_at,
            Utc.with_ymd_and_hms(2026, 12, 30, 16, 52, 0).unwrap()
        );
        let just_past = f
            .scheduler
            .schedule(
                f.caller,
                request(Some("2026-12-30T14:34:30Z"), None, target, "马上"),
                t0(),
            )
            .await
            .unwrap();
        assert_eq!(just_past.due_at, t0());
    }

    /// 列表：还在等的按时间先后在前，结束的在后；可以按会话筛。
    #[tokio::test]
    async fn list_shows_waiting_first_then_finished() {
        let f = fixture().await;
        let one = f.target().await;
        let two = f.target().await;
        let late = f.schedule_in(one, 600, "后发").await;
        let early = f.schedule_in(one, 60, "先发").await;
        let other = f.schedule_in(two, 30, "别的会话").await;
        f.scheduler.cancel(other.schedule_id).await.unwrap();
        let all = f.scheduler.list(None).await.unwrap();
        let ids: Vec<i32> = all.iter().map(|v| v.schedule_id).collect();
        assert_eq!(
            ids,
            [early.schedule_id, late.schedule_id, other.schedule_id]
        );
        let only_one = f.scheduler.list(Some(one)).await.unwrap();
        assert_eq!(only_one.len(), 2);
        assert!(only_one.iter().all(|v| v.session_id == one));
        assert_eq!(only_one[0].link, session_link(one));
    }

    /// 三个工具经 `answer` 回结构化的结果；拒绝时 `ok` 是假。
    #[tokio::test]
    async fn answer_handles_the_three_tools() {
        let f = fixture().await;
        let target = f.target().await;
        let done = f
            .scheduler
            .answer(
                f.caller,
                DispatchOp::ScheduleMessage {
                    session_id: target,
                    text: "到点提醒".into(),
                    at: None,
                    delay_seconds: Some(600),
                    mode: DispatchSendMode::Queue,
                },
                t0(),
            )
            .await;
        assert!(done.ok, "{}", done.text);
        assert!(
            done.text.contains("list_scheduled_messages"),
            "{}",
            done.text
        );
        let id = done.result.as_ref().unwrap()["schedule_id"]
            .as_i64()
            .unwrap() as i32;
        let listed = f
            .scheduler
            .answer(
                f.caller,
                DispatchOp::ListScheduledMessages { session_id: None },
                t0(),
            )
            .await;
        assert!(listed.ok);
        assert_eq!(listed.result.unwrap()["messages"][0]["schedule_id"], id);
        let cancelled = f
            .scheduler
            .answer(
                f.caller,
                DispatchOp::CancelScheduledMessage { schedule_id: id },
                t0(),
            )
            .await;
        assert!(cancelled.ok, "{}", cancelled.text);
        let refused = f
            .scheduler
            .answer(
                f.caller,
                DispatchOp::CancelScheduledMessage { schedule_id: id },
                t0(),
            )
            .await;
        assert!(!refused.ok);
    }

    /// 后台任务被空闲回收停掉：会话在巡检名单里才报，说明写明停掉了什么、为什么、怎么叫醒。
    #[tokio::test]
    async fn reaped_background_work_is_reported_for_watched_sessions_only() {
        let f = fixture().await;
        let watched = f.target().await;
        let other = f.target().await;
        f.reporter.watched.lock().unwrap().push(watched);
        let work = |conversation_id: Option<i32>| crate::acp::manager::ReapedBackgroundWork {
            connection_id: format!("conn-{conversation_id:?}"),
            conversation_id,
            tasks: vec!["Wait until about 16:52 UTC".into()],
            keepalive_minutes: 60,
        };
        report_reaped(&f.db, f.reporter.as_ref(), work(Some(other))).await;
        report_reaped(&f.db, f.reporter.as_ref(), work(None)).await;
        assert!(f.reporter.reports().is_empty());
        report_reaped(&f.db, f.reporter.as_ref(), work(Some(watched))).await;
        let reports = f.reporter.reports();
        assert_eq!(reports.len(), 1, "{reports:?}");
        assert_eq!(reports[0].0, watched);
        for part in [
            "Wait until about 16:52 UTC",
            "60 分钟",
            "停掉了",
            "schedule_message",
        ] {
            assert!(
                reports[0].2.contains(part),
                "`{part}` missing: {}",
                reports[0].2
            );
        }
    }
}
