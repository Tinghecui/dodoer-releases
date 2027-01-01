//! 调度员巡检的判断部分（#1910 第 2 行）：「上一次看到的样子 + 这一次看到的样子 +
//! 现在的时间 + 设置 → 事件列表」，以及每小时汇总的内容。
//!
//! 这里全是纯函数：不读真时钟、不 sleep、不碰数据库和连接管理器。读连接（最新那条
//! 没断开的，`ConnectionManager::read_newest_for_conversation` 那个口径）、订阅事件
//! 总线、定时、合并窗口、发给调度员，都是巡检任务的事（第 3 行），它把读到的东西
//! 填成 [`SessionSight`] 交给 [`WatchJudge::observe`]。
//!
//! 四种事件：跑完了、出错了、在等你、疑似卡住。去重记在 [`WatchJudge`] 里（只在
//! 内存，重启清空）：同一轮结束、同一个错误、同一张卡（按开始等的时间）、同一段
//! 安静（同一条连接上同一个 `last_progress_at`）只报一次。

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};

use crate::acp::awaiting::{AwaitingReason, ConversationAwaiting};

use super::dispatch_answer::DispatchSettings;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration as StdDuration;

use async_trait::async_trait;

use crate::acp::manager::ConnectionManager;
use crate::db::service::conversation_service;
use crate::db::AppDatabase;

use super::dispatch_send::{DispatchSessions, DriverError, QueueDropWhy};

/// 事件里带的错误最多这么多个字符。
pub const WATCH_EXCERPT_CHARS: usize = 200;

/// #2115：一轮跑完时带的最后回复最多这么多个字符，和 `wait_sessions` 的 `last_reply` 一样。
pub const WATCH_REPLY_EXCERPT_CHARS: usize = super::dispatch_send::LAST_REPLY_MAX_CHARS;

/// #1993：因为用户接手没发出去的排队消息，巡检里带原文的前这么多个字符。
pub const QUEUED_DROPPED_EXCERPT_CHARS: usize = 100;

/// #1993：用户亲自在名单会话里说过话以后，这么久之内巡检报这个会话的事时写明。
/// 不进设置；改成 0 就回到没有这个功能时的样子。
pub const DIRECT_USER_HOLD: StdDuration = StdDuration::from_secs(30 * 60);

/// #1993：连接上记的「用户最近一次亲自发话」（`SessionState::last_direct_user_at`
/// 和 `last_direct_user_excerpt`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectUserRecord {
    pub at: DateTime<Utc>,
    /// 第一个文字块的前 200 个字符（只发了附件时是空的）。
    pub excerpt: String,
}

/// #1993：报事件时附带的「用户 N 分钟前亲自说过」。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectUserNote {
    pub at: DateTime<Utc>,
    pub excerpt: String,
    /// 看到这件事时离用户发话过了几分钟。
    pub minutes_ago: i64,
}

impl DirectUserNote {
    pub fn describe(&self) -> String {
        let excerpt = self.excerpt.trim();
        if excerpt.is_empty() {
            format!("用户 {} 分钟前亲自在这个会话里发过消息", self.minutes_ago)
        } else {
            format!(
                "用户 {} 分钟前亲自在这个会话里说过：「{excerpt}」",
                self.minutes_ago
            )
        }
    }
}

/// #1993：`at` 那次亲自发话到 `now` 还在 [`DIRECT_USER_HOLD`] 之内时给出附带的说明。
pub fn direct_user_note(
    at: Option<DateTime<Utc>>,
    excerpt: Option<&str>,
    now: DateTime<Utc>,
) -> Option<DirectUserNote> {
    let at = at?;
    let hold = chrono::Duration::from_std(DIRECT_USER_HOLD).unwrap_or_default();
    let elapsed = now - at;
    if elapsed >= hold {
        return None;
    }
    Some(DirectUserNote {
        at,
        excerpt: excerpt.unwrap_or_default().to_string(),
        minutes_ago: elapsed.num_minutes().max(0),
    })
}

/// #1993：从一条连接的状态上读「用户最近一次亲自发话」。巡检（[`ManagerWatchEyes`]）
/// 和按会话查的 [`read_direct_user`] 都用它，口径一样。
pub(crate) fn direct_user_of(
    s: &crate::acp::session_state::SessionState,
) -> Option<DirectUserRecord> {
    s.last_direct_user_at.map(|at| DirectUserRecord {
        at,
        excerpt: s.last_direct_user_excerpt.clone().unwrap_or_default(),
    })
}

/// #1993：按会话查「用户最近一次亲自发话」，看它最新那条没断开的连接
/// （`read_newest_for_conversation`，和巡检同一个口径），给 `send_to_session` 用。
/// 会话换了新连接（恢复会话）以后，旧连接上的记录读不到：记录只在内存、跟着连接走，
/// 最坏就是调度员提前能发话，可以接受（#1993 已定的决定 5）。
pub async fn read_direct_user(
    manager: &ConnectionManager,
    conversation_id: i32,
) -> Option<DirectUserRecord> {
    manager
        .read_newest_for_conversation(conversation_id, direct_user_of)
        .await
        .and_then(|(_, record)| record)
}

/// 一个名单会话这一次看到的样子（巡检任务从它最新那条没断开的连接上读出来的）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionSight {
    pub conversation_id: i32,
    pub title: String,
    /// 最新那条没断开的连接；没有连接时是 `None`，其余字段都是空的。
    pub connection_id: Option<String>,
    /// 在跑：`turn_in_flight` 或 `Prompting`（和 `running_conversations` 一样）。
    pub running: bool,
    /// 在等人：含子会话往上传的（和 `list_sessions` 的 `live` 一样）。
    pub awaiting: Option<ConversationAwaiting>,
    /// 侧栏的后台沙漏。不算在跑。
    pub background: bool,
    pub turn_ended_at: Option<DateTime<Utc>>,
    /// `last_error` 的正文。
    pub last_error: Option<String>,
    /// 连接是出错状态（`ConnectionStatus::Error`）。
    pub errored: bool,
    pub last_progress_at: Option<DateTime<Utc>>,
    pub prompt_started_at: Option<DateTime<Utc>>,
    /// 最后一段回复（`last_assistant_text`）。
    pub last_reply: Option<String>,
    /// #1993：刚结束那一轮的开始时间（`last_turn_prompt_started_at`），认「这一轮是
    /// 用户亲自发的」用。
    pub last_turn_prompt_started_at: Option<DateTime<Utc>>,
    /// #1993：用户最近一次亲自在这个会话里发话的时间（`last_direct_user_at`）。
    /// 只在这条连接上：换了新连接（恢复会话）以后读不到旧连接上的记录，可以接受。
    pub last_direct_user_at: Option<DateTime<Utc>>,
    /// #1993：那次发话的前 200 个字符（`last_direct_user_excerpt`）。
    pub last_direct_user_excerpt: Option<String>,
}

impl SessionSight {
    /// #1993：到 `now` 还在 [`DIRECT_USER_HOLD`] 之内的亲自发话。
    pub fn direct_user_note(&self, now: DateTime<Utc>) -> Option<DirectUserNote> {
        direct_user_note(
            self.last_direct_user_at,
            self.last_direct_user_excerpt.as_deref(),
            now,
        )
    }

    /// #1993：刚结束的那一轮是不是用户亲自发起的：manager 接下用户亲自发的 prompt 时，
    /// 这一轮的开始时间和亲自发话的时间是同一个。后来调度员发的一轮开始得更晚、
    /// 一轮中间用户插的话更晚于开始，都不算。
    fn finished_turn_by_user(&self) -> bool {
        turn_by_user(self.last_turn_prompt_started_at, self.last_direct_user_at)
    }
}

/// 这一次该看谁：名单（「调度」标签那份）和调度员文件夹里的对话。
/// 调度员的对话就算出现在名单或输入里也不报（不会自己叫自己）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WatchRoster {
    pub watched: HashSet<i32>,
    pub dispatcher: HashSet<i32>,
}

impl WatchRoster {
    pub fn includes(&self, conversation_id: i32) -> bool {
        self.watched.contains(&conversation_id) && !self.dispatcher.contains(&conversation_id)
    }
}

/// 一件要报给调度员的事。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatchEventKind {
    /// 一轮跑完了，而且这一轮没出错。
    TurnFinished {
        ended_at: DateTime<Utc>,
        /// 最后一段回复的前 [`WATCH_REPLY_EXCERPT_CHARS`] 个字符。
        reply_excerpt: Option<String>,
        /// #2115：最后一段回复比 [`WATCH_REPLY_EXCERPT_CHARS`] 长，只摘了一部分。
        reply_cut: bool,
        /// #1993：这一轮是用户亲自在这个会话里发起的。
        by_user: bool,
    },
    /// 出现了新的错误。
    Errored { error_excerpt: String },
    /// 从不在等变成在等。
    AwaitingUser {
        reason: AwaitingReason,
        via_child: bool,
        since: DateTime<Utc>,
    },
    /// #1993：调度员排着的一条消息，排队以后用户亲自在这个会话里说了话，没发出去
    /// （`send_to_session` 的排队任务丢掉的）。
    QueuedDropped {
        queue_id: String,
        /// 原文的前 [`QUEUED_DROPPED_EXCERPT_CHARS`] 个字符。
        text_excerpt: String,
        /// #2705：用户亲自接手，还是用户在会话里取消了。
        why: QueueDropWhy,
    },
    /// 在跑，但从 `last_progress_at` 起安静了至少卡住分钟数。
    SuspectedStall {
        last_progress_at: DateTime<Utc>,
        quiet_minutes: i64,
        /// 这一轮跑了多久（有 `prompt_started_at` 时）。
        turn_minutes: Option<i64>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WatchEvent {
    pub conversation_id: i32,
    pub title: String,
    pub kind: WatchEventKind,
    /// #1993：看到这件事时，用户 [`DIRECT_USER_HOLD`] 之内亲自在这个会话里说过话。
    /// 亲自发话本身不算一件事，只跟着别的事一起报。
    pub direct_user: Option<DirectUserNote>,
}

/// 去重用的「哪一件事」：调度员通过 `wait_sessions` 已经知道的事（第 3 行）也按它比。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum WatchFact {
    TurnEnded(DateTime<Utc>),
    Error(String),
    Awaiting(DateTime<Utc>),
    Stall(DateTime<Utc>),
    /// #1993：按排队编号。
    QueueDropped(String),
}

impl WatchFact {
    /// 一个错误按巡检报的样子（去掉首尾空白、前 [`WATCH_EXCERPT_CHARS`] 个字符）记，
    /// `wait_sessions` 报过的错误和巡检看到的才对得上。
    pub fn error(text: &str) -> Self {
        Self::Error(excerpt(text))
    }
}

impl WatchEvent {
    pub fn fact(&self) -> WatchFact {
        match &self.kind {
            WatchEventKind::TurnFinished { ended_at, .. } => WatchFact::TurnEnded(*ended_at),
            WatchEventKind::Errored { error_excerpt } => WatchFact::Error(error_excerpt.clone()),
            WatchEventKind::AwaitingUser { since, .. } => WatchFact::Awaiting(*since),
            WatchEventKind::SuspectedStall {
                last_progress_at, ..
            } => WatchFact::Stall(*last_progress_at),
            WatchEventKind::QueuedDropped { queue_id, .. } => {
                WatchFact::QueueDropped(queue_id.clone())
            }
        }
    }

    /// 消息里这件事的说明（中文，一小句）。疑似卡住一律写「疑似」。
    /// 用户 [`DIRECT_USER_HOLD`] 之内亲自说过话时后面接一句（#1993）。
    pub fn describe(&self) -> String {
        match &self.direct_user {
            Some(note) => format!("{}；{}", self.describe_kind(), note.describe()),
            None => self.describe_kind(),
        }
    }

    /// 只说这件事本身，不带亲自发话那一句。
    fn describe_kind(&self) -> String {
        match &self.kind {
            WatchEventKind::TurnFinished {
                reply_excerpt,
                reply_cut,
                by_user,
                ..
            } => {
                // #1993：这一轮是用户亲自发起的，写明，免得调度员当成自己安排的结果。
                let finished = if *by_user {
                    "这一轮跑完了（这一轮是用户亲自发的）"
                } else {
                    "这一轮跑完了"
                };
                match reply_excerpt {
                    // #2115：截过的写明。get_session_info 每轮也只给 1500 字、读不到全文，
                    // 所以不指过去，只说后面的要到会话里看，让调度员如实告诉用户。
                    Some(reply) if !reply.trim().is_empty() && *reply_cut => format!(
                        "{finished}，最后的回复：「{}」（回复较长，只摘了前 {WATCH_REPLY_EXCERPT_CHARS} 字，后面的内容要到会话里看）",
                        reply.trim()
                    ),
                    Some(reply) if !reply.trim().is_empty() => {
                        format!("{finished}，最后的回复：「{}」", reply.trim())
                    }
                    _ => finished.to_string(),
                }
            }
            WatchEventKind::Errored { error_excerpt } => {
                format!("出错了：「{}」", error_excerpt.trim())
            }
            WatchEventKind::QueuedDropped {
                text_excerpt, why, ..
            } => {
                let what = match why {
                    QueueDropWhy::UserTookOver => "用户亲自接手了",
                    QueueDropWhy::UserCancelled => "用户在会话里取消了",
                };
                format!("排着的那条没发：{what}（原文：「{}」）", text_excerpt.trim())
            }
            WatchEventKind::AwaitingUser {
                reason, via_child, ..
            } => {
                let what = awaiting_label(*reason);
                if *via_child {
                    format!("在等你：它的子会话{what}")
                } else {
                    format!("在等你：{what}")
                }
            }
            WatchEventKind::SuspectedStall {
                quiet_minutes,
                turn_minutes,
                ..
            } => match turn_minutes {
                Some(turn) => format!(
                    "疑似卡住：在跑但已经 {quiet_minutes} 分钟没有任何输出或工具调用，这一轮跑了 {turn} 分钟"
                ),
                None => format!(
                    "疑似卡住：在跑但已经 {quiet_minutes} 分钟没有任何输出或工具调用"
                ),
            },
        }
    }
}

fn awaiting_label(reason: AwaitingReason) -> &'static str {
    match reason {
        AwaitingReason::Permission => "在等权限确认",
        AwaitingReason::Question => "在等回答提问",
        AwaitingReason::Plan => "在等确认计划",
    }
}

/// 会话链接，和 `list_sessions` 的 `link` 一样。
pub fn session_link(conversation_id: i32) -> String {
    format!("codeg://session/{conversation_id}")
}

fn excerpt(text: &str) -> String {
    text.trim().chars().take(WATCH_EXCERPT_CHARS).collect()
}

/// #2115：最后回复的摘录和它有没有被截。
fn reply_excerpt(text: &str) -> (String, bool) {
    let text = text.trim();
    let cut = text.chars().count() > WATCH_REPLY_EXCERPT_CHARS;
    (text.chars().take(WATCH_REPLY_EXCERPT_CHARS).collect(), cut)
}

/// 一个会话上一次看到的样子和已经报过的东西。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionMemory {
    turn_ended_at: Option<DateTime<Utc>>,
    /// 上一次看到的错误：（连接，正文）。
    error: Option<(Option<String>, String)>,
    /// 上一次看到的那张卡（按开始等的时间）。
    awaiting_since: Option<DateTime<Utc>>,
    /// 已经报过疑似卡住的那段安静：（连接，`last_progress_at`）。
    stall_reported: Option<(Option<String>, DateTime<Utc>)>,
}

/// 这一次看到的错误：`last_error` 的正文，没有正文但连接是出错状态时写「连接出错」。
fn sighted_error(sight: &SessionSight) -> Option<String> {
    sight
        .last_error
        .as_deref()
        .map(str::trim)
        .filter(|e| !e.is_empty())
        .map(excerpt)
        .or_else(|| sight.errored.then(|| "连接出错".to_string()))
}

/// 判一个会话：上一次的样子 + 这一次的样子 + 现在 + 设置 → 这个会话的事件和新的记忆。
/// 第一次看到时上一次的样子当作「什么都没有」（重启后没有在跑的连接，不会误报）。
/// 但第一次看到时它正在跑新一轮的话，`turn_ended_at` 是上一轮的，只记作基线、不报「跑完了」。
/// 总开关关着时照样记下这一次的样子，但不产出事件。
pub fn judge_session(
    prev: Option<&SessionMemory>,
    sight: &SessionSight,
    now: DateTime<Utc>,
    settings: &DispatchSettings,
) -> (Vec<WatchEventKind>, SessionMemory) {
    // 第一次看到、而且正在跑新一轮：`turn_ended_at` 是上一轮的（开新一轮时不清空），
    // 记作基线、不报「跑完了」。
    let first_sight_running = prev.is_none() && sight.running;
    let empty = SessionMemory::default();
    let prev = prev.unwrap_or(&empty);
    let mut events = Vec::new();
    let mut next = SessionMemory::default();

    // 出错了：错误变了（或连接变成出错状态）。
    let error = sighted_error(sight).map(|text| (sight.connection_id.clone(), text));
    if let Some((_, text)) = &error {
        if prev.error.as_ref() != error.as_ref() {
            events.push(WatchEventKind::Errored {
                error_excerpt: text.clone(),
            });
        }
    }
    next.error = error.clone();

    // 跑完了：`turn_ended_at` 变新，而且这一轮没出错（出错的由上面报）。
    if let Some(ended_at) = sight.turn_ended_at {
        let newer = prev.turn_ended_at.is_none_or(|before| ended_at > before);
        if newer && error.is_none() && !first_sight_running {
            let (reply, reply_cut) = sight
                .last_reply
                .as_deref()
                .map(reply_excerpt)
                .unwrap_or_default();
            events.push(WatchEventKind::TurnFinished {
                ended_at,
                reply_excerpt: Some(reply).filter(|r| !r.is_empty()),
                reply_cut,
                by_user: sight.finished_turn_by_user(),
            });
        }
    }
    next.turn_ended_at = match (prev.turn_ended_at, sight.turn_ended_at) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (a, b) => b.or(a),
    };

    // 在等你：从不在等变成在等；同一张卡（按开始等的时间）只报一次。
    if let Some(awaiting) = &sight.awaiting {
        if prev.awaiting_since != Some(awaiting.since) {
            events.push(WatchEventKind::AwaitingUser {
                reason: awaiting.reason,
                via_child: awaiting.via_child,
                since: awaiting.since,
            });
        }
    }
    next.awaiting_since = sight.awaiting.as_ref().map(|a| a.since);

    // 疑似卡住：在跑（后台沙漏不算）、不在等人，安静够了卡住分钟数；同一段安静只报一次。
    next.stall_reported = None;
    if sight.running && sight.awaiting.is_none() {
        if let Some(progress) = sight.last_progress_at {
            let key = (sight.connection_id.clone(), progress);
            let quiet = now - progress;
            let threshold = chrono::Duration::minutes(i64::from(settings.watch_stall_minutes));
            if prev.stall_reported.as_ref() == Some(&key) {
                // 这段安静已经报过：记着，直到有了新进展或这一轮结束。
                next.stall_reported = Some(key);
            } else if settings.watch_stall_minutes > 0 && quiet >= threshold {
                events.push(WatchEventKind::SuspectedStall {
                    last_progress_at: progress,
                    quiet_minutes: quiet.num_minutes(),
                    turn_minutes: sight
                        .prompt_started_at
                        .map(|started| (now - started).num_minutes().max(0)),
                });
                if settings.watch_enabled {
                    next.stall_reported = Some(key);
                }
            }
        }
    }

    if !settings.watch_enabled {
        events.clear();
    }
    (events, next)
}

/// 巡检的判断：每个名单会话一份 [`SessionMemory`]。只在内存，重启清空。
#[derive(Debug, Default)]
pub struct WatchJudge {
    memory: HashMap<i32, SessionMemory>,
}

impl WatchJudge {
    pub fn new() -> Self {
        Self::default()
    }

    /// 看一遍：`sights` 里不在名单上的、调度员的对话都跳过；离开名单的会话忘掉
    /// （再加回来时从头看）。`partial` 为真时 `sights` 只是名单的一部分（有动静时
    /// 只重看了几个），这时不忘掉没出现的会话。
    pub fn observe(
        &mut self,
        roster: &WatchRoster,
        sights: &[SessionSight],
        now: DateTime<Utc>,
        settings: &DispatchSettings,
        partial: bool,
    ) -> Vec<WatchEvent> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for sight in sights {
            let id = sight.conversation_id;
            if !roster.includes(id) || !seen.insert(id) {
                continue;
            }
            let (events, next) = judge_session(self.memory.get(&id), sight, now, settings);
            self.memory.insert(id, next);
            // #1993：亲自发话不单独成事，只附在这个会话这一次报的事上。
            let direct_user = sight.direct_user_note(now);
            out.extend(events.into_iter().map(|kind| WatchEvent {
                conversation_id: id,
                title: sight.title.clone(),
                kind,
                direct_user: direct_user.clone(),
            }));
        }
        if partial {
            self.memory.retain(|id, _| roster.includes(*id));
        } else {
            self.memory.retain(|id, _| seen.contains(id));
        }
        out
    }

    /// 记着的会话数（测试和重启检查用）。
    pub fn remembered(&self) -> usize {
        self.memory.len()
    }
}

/// 汇总里一个会话的状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HeartbeatState {
    Running,
    Background,
    AwaitingUser,
}

/// 汇总里的一行。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeartbeatEntry {
    pub conversation_id: i32,
    pub title: String,
    pub state: HeartbeatState,
    /// 离上一次进展多少分钟。
    pub quiet_minutes: Option<i64>,
    /// 这一轮跑了多久（有 `prompt_started_at` 时）。
    pub turn_minutes: Option<i64>,
    /// #1993：用户 [`DIRECT_USER_HOLD`] 之内亲自在这个会话里说过话。
    pub user_took_over: bool,
}

impl HeartbeatEntry {
    pub fn describe(&self) -> String {
        let state = match self.state {
            HeartbeatState::Running => "在跑",
            HeartbeatState::Background => "后台任务在跑",
            HeartbeatState::AwaitingUser => "在等你",
        };
        let mut text = state.to_string();
        if let Some(quiet) = self.quiet_minutes {
            text.push_str(&format!("，离上一次进展 {quiet} 分钟"));
        }
        if let Some(turn) = self.turn_minutes {
            text.push_str(&format!("，这一轮跑了 {turn} 分钟"));
        }
        if self.user_took_over {
            text.push_str("，用户亲自接手中");
        }
        text
    }
}

/// 每小时汇总的内容：名单里在跑、后台、在等你的会话各一行（按编号）。名单里一个在跑
/// 或有后台任务的都没有、总开关关着、汇总间隔为 0 时是 `None`（跳过这一次）。
/// 什么时候汇总由巡检任务定（第 3 行）。
pub fn heartbeat_entries(
    roster: &WatchRoster,
    sights: &[SessionSight],
    now: DateTime<Utc>,
    settings: &DispatchSettings,
) -> Option<Vec<HeartbeatEntry>> {
    if !settings.watch_enabled || settings.watch_heartbeat_minutes == 0 {
        return None;
    }
    let mut seen = HashSet::new();
    let mut entries: Vec<HeartbeatEntry> = sights
        .iter()
        .filter(|s| roster.includes(s.conversation_id) && seen.insert(s.conversation_id))
        .filter_map(|s| {
            let state = if s.awaiting.is_some() {
                HeartbeatState::AwaitingUser
            } else if s.running {
                HeartbeatState::Running
            } else if s.background {
                HeartbeatState::Background
            } else {
                return None;
            };
            Some(HeartbeatEntry {
                conversation_id: s.conversation_id,
                title: s.title.clone(),
                state,
                quiet_minutes: s.last_progress_at.map(|p| (now - p).num_minutes().max(0)),
                turn_minutes: s
                    .prompt_started_at
                    .filter(|_| s.running || s.awaiting.is_some())
                    .map(|started| (now - started).num_minutes().max(0)),
                user_took_over: s.direct_user_note(now).is_some(),
            })
        })
        .collect();
    // 在等你的会话连接上这一轮也没结束（`running` 为真），但不算在跑：只剩它们时跳过。
    let busy = entries
        .iter()
        .any(|e| e.state != HeartbeatState::AwaitingUser);
    if !busy {
        return None;
    }
    entries.sort_by_key(|e| e.conversation_id);
    Some(entries)
}

// -------- 巡检任务（#1910 第 3 行） ------------------------------------------

/// 合并窗口：第一件事进来以后等这么久，把这期间的事合成一条发。
pub const WATCH_COALESCE_SECS: i64 = 120;
/// 调度员一轮结束以后至少等这么久再发，给页面上用户自己排的消息先发的机会。
pub const WATCH_AFTER_TURN_SECS: i64 = 10;
/// 没有事件时隔这么久看一次：疑似卡住和汇总要靠时间推进，没有事件。
pub const WATCH_TICK: StdDuration = StdDuration::from_secs(60);
/// 发给调度员失败（不是忙，比如恢复不了连接）以后隔这么久再试，免得每分钟起一次连接。
const WATCH_FAILURE_BACKOFF_SECS: i64 = 300;
/// 巡检消息开头的标记（#1993：manager 据它认出不是用户亲自发的话）。
macro_rules! watch_mark {
    () => {
        "〔巡检〕"
    };
}
/// 巡检消息开头的标记。
pub const WATCH_MARK: &str = watch_mark!();
/// 巡检消息的第一行（以 [`WATCH_MARK`] 开头）。
pub const WATCH_HEADER: &str = concat!(watch_mark!(), "codeg 后端自动发的提醒，不是用户说的话。");
/// 巡检消息的最后一行。
pub const WATCH_FOOTER: &str =
    "按内置规矩处理：看清楚、写结论、告诉用户；跑完的先把结果和会话链接告诉用户再移出名单，只说「已移出」不算汇报；等人回答的把原话转告用户；插话、打断、代答照旧要用户授权。";
/// 汇总那一段的标题。
pub const WATCH_HEARTBEAT_HEADER: &str = "每小时汇总（名单里还在跑的会话）：";
/// #3540：用户改了「允许调度员代答」以后，下一条巡检消息里带的那一句。
pub const ANSWER_SWITCHED_ON_NOTE: &str = "用户刚在设置里把「允许调度员代答」打开了：\
     有用户授权时可以用 answer_session_prompt 代答，之前说它关着的结论作废。\
     这个开关随时会变，要说能不能代答之前先调 get_pending_prompt 看 answer_allowed。";
pub const ANSWER_SWITCHED_OFF_NOTE: &str = "用户刚在设置里把「允许调度员代答」关掉了：\
     现在不能代答，卡要交给用户自己在会话里回答。\
     这个开关随时会变，要说能不能代答之前先调 get_pending_prompt 看 answer_allowed。";

/// 巡检用的时钟：生产上是真时钟，测试里换成手动拨的。
pub trait WatchClock: Send + Sync {
    fn now(&self) -> DateTime<Utc>;
}

pub struct SystemClock;

impl WatchClock for SystemClock {
    fn now(&self) -> DateTime<Utc> {
        Utc::now()
    }
}

/// 读名单会话这一刻的样子。生产上读连接管理器（[`ManagerWatchEyes`]），测试里换成桩。
#[async_trait]
pub trait WatchEyes: Send + Sync {
    async fn sights(&self, ids: &[i32]) -> Vec<SessionSight>;
}

/// 生产上的 [`WatchEyes`]：每个会话看它最新那条没断开的连接
/// （`read_newest_for_conversation`，不用 `find_connection_by_conversation_id`，#1802），
/// 在等人含子会话往上传的（和 `list_sessions` 的 `live` 一样）。
pub struct ManagerWatchEyes {
    pub db: AppDatabase,
    pub manager: ConnectionManager,
}

/// 从一条连接上读出来的那几样。巡检和通知读口（`notify_sights`，#2243）共用这一份读法。
pub(crate) struct ConnectionRead {
    pub errored: bool,
    /// 在跑：和 `running_conversations` 一样，出错的连接不算。
    pub running: bool,
    pub turn_ended_at: Option<DateTime<Utc>>,
    pub last_error: Option<String>,
    pub last_progress_at: DateTime<Utc>,
    pub prompt_started_at: Option<DateTime<Utc>>,
    pub last_reply: Option<String>,
    /// #1993：刚结束那一轮的开始时间、用户最近一次亲自发话。
    pub last_turn_prompt_started_at: Option<DateTime<Utc>>,
    pub direct: Option<DirectUserRecord>,
}

impl ConnectionRead {
    /// #1993：刚结束的那一轮是不是用户亲自发起的（见 [`turn_by_user`]）。
    pub(crate) fn turn_by_user(&self) -> bool {
        turn_by_user(
            self.last_turn_prompt_started_at,
            self.direct.as_ref().map(|d| d.at),
        )
    }
}

/// 读一条连接这一刻的样子。
pub(crate) fn read_connection(s: &crate::acp::session_state::SessionState) -> ConnectionRead {
    use crate::acp::types::ConnectionStatus;
    let errored = s.status == ConnectionStatus::Error;
    ConnectionRead {
        errored,
        running: !errored && (s.turn_in_flight || s.status == ConnectionStatus::Prompting),
        turn_ended_at: s.turn_ended_at,
        last_error: s.last_error.as_ref().map(|e| e.message.clone()),
        last_progress_at: s.last_progress_at,
        prompt_started_at: s.prompt_started_at,
        last_reply: s.last_assistant_text.clone(),
        last_turn_prompt_started_at: s.last_turn_prompt_started_at,
        direct: direct_user_of(s),
    }
}

/// #1993：manager 接下用户亲自发的 prompt 时，这一轮的开始时间和亲自发话的时间是同一个。
/// 后来调度员发的一轮开始得更晚、一轮中间用户插的话更晚于开始，都不算。
pub(crate) fn turn_by_user(
    last_turn_prompt_started_at: Option<DateTime<Utc>>,
    last_direct_user_at: Option<DateTime<Utc>>,
) -> bool {
    last_direct_user_at.is_some() && last_turn_prompt_started_at == last_direct_user_at
}

#[async_trait]
impl WatchEyes for ManagerWatchEyes {
    async fn sights(&self, ids: &[i32]) -> Vec<SessionSight> {
        use crate::acp::session_info::LiveSessionSource;
        if ids.is_empty() {
            return Vec::new();
        }
        let live = crate::commands::session_info::ConnectionManagerLiveSessions {
            manager: Arc::new(self.manager.clone_ref()),
        }
        .snapshot()
        .await;
        let mut rows = Vec::with_capacity(ids.len());
        for &id in ids {
            if let Ok(row) = conversation_service::get_by_id(&self.db.conn, id).await {
                rows.push(row);
            }
        }
        crate::acp::awaiting::fill_list_awaiting_from(live.awaiting, &self.db.conn, &mut rows)
            .await;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let mut sight = SessionSight {
                conversation_id: row.id,
                title: row.title.as_deref().unwrap_or_default().trim().to_string(),
                awaiting: row.awaiting.clone(),
                background: live.background.contains(&row.id),
                ..Default::default()
            };
            let read = self
                .manager
                .read_newest_for_conversation(row.id, read_connection)
                .await;
            if let Some((conn_id, read)) = read {
                sight.connection_id = Some(conn_id);
                sight.errored = read.errored;
                sight.running = read.running;
                sight.turn_ended_at = read.turn_ended_at;
                sight.last_error = read.last_error;
                sight.last_progress_at = Some(read.last_progress_at);
                sight.prompt_started_at = read.prompt_started_at;
                sight.last_reply = read.last_reply;
                sight.last_turn_prompt_started_at = read.last_turn_prompt_started_at;
                if let Some(direct) = read.direct {
                    sight.last_direct_user_at = Some(direct.at);
                    sight.last_direct_user_excerpt = Some(direct.excerpt);
                }
            }
            out.push(sight);
        }
        out
    }
}

/// 巡检自己攒着的东西：判断的记忆、待发的事和汇总。只在内存，重启清空。
struct WatchState {
    judge: WatchJudge,
    pending: Vec<WatchEvent>,
    /// 待发列表里第一件事进来的时间（合并窗口从这里算）。
    first_pending_at: Option<DateTime<Utc>>,
    /// 待发的汇总，最多一条（新的替换旧的）。
    heartbeat: Option<Vec<HeartbeatEntry>>,
    /// 上一次汇总放进待发列表（或跳过）的时间；启动时是启动的时间。
    last_heartbeat_at: DateTime<Utc>,
    /// 到这个时间再看一次（合并窗口到点、调度员一轮结束满 10 秒）。
    retry_at: Option<DateTime<Utc>>,
    /// 上一次发送失败（不是忙），这之前不再试。
    blocked_until: Option<DateTime<Utc>>,
    /// #3540：用户改了「允许调度员代答」、还没告诉调度员：改成了开还是关。不单独发，
    /// 跟着下一条巡检消息一起说。
    answer_switched: Option<bool>,
}

/// 调度员巡检：盯着名单（「调度」标签）里的会话，有事或到了汇总的时候往调度员当前
/// 对话里发一条「〔巡检〕」消息。盯的时候不调模型。
pub struct DispatchWatch {
    db: AppDatabase,
    data_dir: PathBuf,
    eyes: Arc<dyn WatchEyes>,
    sessions: Arc<DispatchSessions>,
    clock: Arc<dyn WatchClock>,
    state: tokio::sync::Mutex<WatchState>,
}

impl DispatchWatch {
    pub fn new(
        db: AppDatabase,
        data_dir: PathBuf,
        eyes: Arc<dyn WatchEyes>,
        sessions: Arc<DispatchSessions>,
        clock: Arc<dyn WatchClock>,
    ) -> Self {
        let started = clock.now();
        Self {
            db,
            data_dir,
            eyes,
            sessions,
            clock,
            state: tokio::sync::Mutex::new(WatchState {
                judge: WatchJudge::new(),
                pending: Vec::new(),
                first_pending_at: None,
                heartbeat: None,
                last_heartbeat_at: started,
                retry_at: None,
                blocked_until: None,
                answer_switched: None,
            }),
        }
    }

    /// 起巡检任务：订阅事件总线（和 `wait_sessions` 同一份，`ManagerDriver::new` 订阅的
    /// 那一次），有动静时重看名单里的会话；另外每 `tick` 看一次。
    pub fn spawn(self: Arc<Self>, tick: StdDuration) {
        tokio::spawn(async move { self.run(tick).await });
    }

    async fn run(self: Arc<Self>, tick: StdDuration) {
        use tokio::sync::broadcast::error::{RecvError, TryRecvError};
        let mut wakes = self.sessions.wakes();
        let mut events_open = true;
        let mut next_tick = tokio::time::Instant::now() + tick;
        self.look().await;
        loop {
            let mut deadline = next_tick;
            if let Some(retry) = self.retry_at().await {
                let wait = (retry - self.clock.now())
                    .to_std()
                    .unwrap_or(StdDuration::ZERO);
                deadline = deadline.min(tokio::time::Instant::now() + wait);
            }
            tokio::select! {
                woke = wakes.recv(), if events_open => {
                    if matches!(woke, Err(RecvError::Closed)) {
                        events_open = false;
                    }
                    // 一阵动静只看一次：把已经到了的都收掉（落后了也当有动静）。
                    loop {
                        match wakes.try_recv() {
                            Ok(()) | Err(TryRecvError::Lagged(_)) => {}
                            Err(TryRecvError::Closed) => {
                                events_open = false;
                                break;
                            }
                            Err(TryRecvError::Empty) => break,
                        }
                    }
                }
                _ = tokio::time::sleep_until(deadline) => {}
            }
            if tokio::time::Instant::now() >= next_tick {
                next_tick = tokio::time::Instant::now() + tick;
            }
            self.look().await;
        }
    }

    async fn retry_at(&self) -> Option<DateTime<Utc>> {
        self.state.lock().await.retry_at
    }

    /// 这一次的名单：「调度」标签那份，和调度员文件夹里的全部对话（不报）。
    /// 每次从数据库查：用户在侧栏去掉标签，下一次看就不盯了。
    pub async fn roster(&self) -> Result<WatchRoster, String> {
        let watched = super::dispatch_tools::watched_session_ids(&self.db.conn).await?;
        let dispatcher = dispatcher_conversation_ids(&self.db.conn).await?;
        Ok(WatchRoster {
            watched: watched.into_iter().collect(),
            dispatcher,
        })
    }

    /// 待发的事（测试和检查用）。
    pub async fn pending_events(&self) -> Vec<WatchEvent> {
        self.state.lock().await.pending.clone()
    }

    /// 有没有待发的汇总（测试和检查用）。
    pub async fn heartbeat_pending(&self) -> bool {
        self.state.lock().await.heartbeat.is_some()
    }

    /// 看一次：读设置和名单，判断名单里的会话，事件放进待发列表，到点放汇总，
    /// 能发就发。
    pub async fn look(&self) {
        let now = self.clock.now();
        let settings = super::dispatch_answer::load_dispatch_settings(&self.db.conn).await;
        let roster = match self.roster().await {
            Ok(roster) => roster,
            Err(e) => {
                tracing::warn!("[dispatch-watch] read the watch list: {e}");
                // 约好的重看时间可能已经过了，留着会让任务不停地立刻重看：清掉，
                // 等下一分钟或下一次动静再查。
                self.state.lock().await.retry_at = None;
                return;
            }
        };
        let mut ids: Vec<i32> = roster
            .watched
            .iter()
            .copied()
            .filter(|id| roster.includes(*id))
            .collect();
        ids.sort_unstable();
        let sights = self.eyes.sights(&ids).await;
        // #3540：只读不删，发出去以后才删（服务重启也不丢）；库里的就是最新的一次。
        let switched = super::dispatch_answer::peek_answer_switch_notice(&self.db.conn).await;
        let mut state = self.state.lock().await;
        state.answer_switched = switched;
        let mut events = state.judge.observe(&roster, &sights, now, &settings, false);
        // #1993：因为用户接手丢掉的排队消息，作为那个会话的一件事报（总开关关着时也取走）；
        // #2705：用户在会话里取消的也一样。
        for dropped in self.sessions.take_dropped_for_watch() {
            let sight = sights
                .iter()
                .find(|s| s.conversation_id == dropped.session_id);
            events.push(WatchEvent {
                conversation_id: dropped.session_id,
                title: sight.map(|s| s.title.clone()).unwrap_or_default(),
                kind: WatchEventKind::QueuedDropped {
                    queue_id: dropped.queue_id,
                    text_excerpt: dropped
                        .text
                        .trim()
                        .chars()
                        .take(QUEUED_DROPPED_EXCERPT_CHARS)
                        .collect(),
                    why: dropped.why,
                },
                direct_user: sight.and_then(|s| s.direct_user_note(now)),
            });
        }
        if !settings.watch_enabled {
            // 总开关关着：攒着的也不发了，汇总从重新打开时算起。
            state.pending.clear();
            state.first_pending_at = None;
            state.heartbeat = None;
            state.last_heartbeat_at = now;
            state.retry_at = None;
            // #3540：关着时改的代答开关不攒着，丢掉。
            if let Some(v) = state.answer_switched.take() {
                super::dispatch_answer::clear_answer_switch_notice(&self.db.conn, v).await;
            }
            return;
        }
        for event in events {
            let fact = event.fact();
            let already = state
                .pending
                .iter()
                .any(|p| p.conversation_id == event.conversation_id && p.fact() == fact);
            if !already {
                state.pending.push(event);
            }
        }
        // 离开名单的会话（用户去掉了标签）不再报，待发的汇总里也去掉；一个都不剩就整条丢掉。
        state.pending.retain(|e| roster.includes(e.conversation_id));
        if let Some(entries) = state.heartbeat.as_mut() {
            entries.retain(|e| roster.includes(e.conversation_id));
            if entries.is_empty() {
                state.heartbeat = None;
            }
        }
        if state.pending.is_empty() {
            state.first_pending_at = None;
        } else if state.first_pending_at.is_none() {
            state.first_pending_at = Some(now);
        }
        // 汇总：间隔从上一次汇总放进待发列表（或跳过）算起；没有在跑的会话就跳过。
        if settings.watch_heartbeat_minutes == 0 {
            state.heartbeat = None;
            state.last_heartbeat_at = now;
        } else if now - state.last_heartbeat_at
            >= chrono::Duration::minutes(i64::from(settings.watch_heartbeat_minutes))
        {
            state.last_heartbeat_at = now;
            // 替换还没发的那条；这一次跳过时旧的也不留，免得调度员空下来收到过时的汇总。
            state.heartbeat = heartbeat_entries(&roster, &sights, now, &settings);
        }
        self.flush(&mut state, now).await;
    }

    /// 能发就发：合并窗口到了（只有汇总时不等），调度员当前对话不在跑、不在等人、
    /// 上一轮结束满 10 秒。后端说忙就留着等下一次动静。
    async fn flush(&self, state: &mut WatchState, now: DateTime<Utc>) {
        state.retry_at = None;
        if state.pending.is_empty() && state.heartbeat.is_none() {
            return;
        }
        if let Some(until) = state.blocked_until.filter(|until| now < *until) {
            state.retry_at = Some(until);
            return;
        }
        if state.heartbeat.is_none() {
            let due = state.first_pending_at.unwrap_or(now)
                + chrono::Duration::seconds(WATCH_COALESCE_SECS);
            if now < due {
                state.retry_at = Some(due);
                return;
            }
        }
        // 调度员通过 `wait_sessions` 已经知道的，不再报。
        state
            .pending
            .retain(|e| !self.sessions.dispatcher_knows(e.conversation_id, &e.fact()));
        if state.pending.is_empty() {
            state.first_pending_at = None;
            if state.heartbeat.is_none() {
                return;
            }
        }
        let row = match self.dispatcher_conversation().await {
            Ok(row) => row,
            Err(e) => {
                tracing::warn!("[dispatch-watch] find the dispatcher conversation: {e}");
                let until = now + chrono::Duration::seconds(WATCH_FAILURE_BACKOFF_SECS);
                state.blocked_until = Some(until);
                state.retry_at = Some(until);
                return;
            }
        };
        let target = self.sessions.target_now(row.id).await;
        if target.running || target.awaiting {
            // 调度员在忙：等它这一轮结束（会有动静）。
            return;
        }
        if let Some(ended) = target.turn_ended_at {
            let ready = ended + chrono::Duration::seconds(WATCH_AFTER_TURN_SECS);
            if now < ready {
                state.retry_at = Some(ready);
                return;
            }
        }
        let text = compose_watch_message(
            &state.pending,
            state.heartbeat.as_deref(),
            state.answer_switched,
        );
        match self.sessions.deliver(&row, &target, text).await {
            Ok(_) => {
                state.pending.clear();
                state.first_pending_at = None;
                state.heartbeat = None;
                state.blocked_until = None;
                // #3540：说过了才删库里那条（期间又改了的留给下一次）。
                if let Some(v) = state.answer_switched.take() {
                    super::dispatch_answer::clear_answer_switch_notice(&self.db.conn, v).await;
                }
            }
            // 后端说忙（用户刚好发了一条）：留着，下一次动静再发。
            Err(DriverError::Busy) => {}
            Err(e) => {
                tracing::warn!(
                    conversation_id = row.id,
                    "[dispatch-watch] send to the dispatcher: {e}"
                );
                let until = now + chrono::Duration::seconds(WATCH_FAILURE_BACKOFF_SECS);
                state.blocked_until = Some(until);
                state.retry_at = Some(until);
            }
        }
    }

    /// 调度员当前对话（和页面一样按 `updated_at` 取）；一个都没有时建一个，不另开新对话。
    async fn dispatcher_conversation(
        &self,
    ) -> Result<crate::models::DbConversationSummary, String> {
        let current =
            super::dispatcher::get_dispatcher_current_conversation_core(&self.db, &self.data_dir)
                .await
                .map_err(|e| e.message)?;
        if let Some(row) = current.conversation {
            return Ok(row);
        }
        super::dispatcher::create_dispatcher_conversation_core(
            &self.db,
            &self.data_dir,
            Default::default(),
        )
        .await
        .map(|created| created.conversation)
        .map_err(|e| e.message)
    }
}

/// 调度员文件夹里的全部对话。
async fn dispatcher_conversation_ids(
    conn: &sea_orm::DatabaseConnection,
) -> Result<HashSet<i32>, String> {
    use crate::db::entities::conversation as conv_entity;
    use crate::db::entities::folder::{self, FolderKind};
    use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};
    let folders: Vec<i32> = folder::Entity::find()
        .filter(folder::Column::Kind.eq(FolderKind::Dispatcher))
        .all(conn)
        .await
        .map_err(|e| format!("read the dispatcher folder: {e}"))?
        .into_iter()
        .map(|f| f.id)
        .collect();
    if folders.is_empty() {
        return Ok(HashSet::new());
    }
    Ok(conv_entity::Entity::find()
        .filter(conv_entity::Column::FolderId.is_in(folders))
        .all(conn)
        .await
        .map_err(|e| format!("read the dispatcher conversations: {e}"))?
        .into_iter()
        .map(|c| c.id)
        .collect())
}

/// 消息里一个会话的开头：编号、标题、链接。
fn session_label(conversation_id: i32, title: &str) -> String {
    let title = one_line(title);
    let link = session_link(conversation_id);
    if title.is_empty() {
        format!("会话 {conversation_id}（无标题） {link}")
    } else {
        format!("会话 {conversation_id}「{title}」 {link}")
    }
}

/// 换行换成空格，一个会话占一行。
fn one_line(text: &str) -> String {
    text.trim()
        .chars()
        .map(|c| if c == '\n' || c == '\r' { ' ' } else { c })
        .collect()
}

/// 拼巡检消息：第一行写明是后端发的，每个会话一行（同一个会话的几件事合在一行），
/// 有汇总时接着汇总那一段，用户刚改了代答开关时（#3540）接一句，最后一行提醒按内置规矩处理。
pub fn compose_watch_message(
    events: &[WatchEvent],
    heartbeat: Option<&[HeartbeatEntry]>,
    answer_switched: Option<bool>,
) -> String {
    let mut lines = vec![WATCH_HEADER.to_string()];
    let mut order: Vec<i32> = Vec::new();
    for event in events {
        if !order.contains(&event.conversation_id) {
            order.push(event.conversation_id);
        }
    }
    for id in order {
        let mine: Vec<&WatchEvent> = events.iter().filter(|e| e.conversation_id == id).collect();
        let mut what: Vec<String> = mine.iter().map(|e| one_line(&e.describe_kind())).collect();
        // #1993：用户亲自说过话的，这一行后面接一句（几件事合在一行时只接一次，取最新的）。
        if let Some(note) = mine.iter().rev().find_map(|e| e.direct_user.as_ref()) {
            what.push(one_line(&note.describe()));
        }
        lines.push(format!(
            "- {}：{}",
            session_label(id, &mine[0].title),
            what.join("；")
        ));
    }
    if let Some(entries) = heartbeat.filter(|entries| !entries.is_empty()) {
        lines.push(WATCH_HEARTBEAT_HEADER.to_string());
        for entry in entries {
            lines.push(format!(
                "- {}：{}",
                session_label(entry.conversation_id, &entry.title),
                entry.describe()
            ));
        }
    }
    match answer_switched {
        Some(true) => lines.push(ANSWER_SWITCHED_ON_NOTE.to_string()),
        Some(false) => lines.push(ANSWER_SWITCHED_OFF_NOTE.to_string()),
        None => {}
    }
    lines.push(WATCH_FOOTER.to_string());
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{Duration, TimeZone};

    fn t0() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 11, 30, 9, 0, 0).unwrap()
    }

    fn mins(m: i64) -> Duration {
        Duration::minutes(m)
    }

    fn roster(watched: &[i32], dispatcher: &[i32]) -> WatchRoster {
        WatchRoster {
            watched: watched.iter().copied().collect(),
            dispatcher: dispatcher.iter().copied().collect(),
        }
    }

    fn settings() -> DispatchSettings {
        DispatchSettings::default()
    }

    /// 一个在跑的会话：连接 c-<id>，这一轮从 t0 开始，最后一次进展在 `progress`。
    fn running(id: i32, progress: DateTime<Utc>) -> SessionSight {
        SessionSight {
            conversation_id: id,
            title: format!("会话{id}"),
            connection_id: Some(format!("c-{id}")),
            running: true,
            last_progress_at: Some(progress),
            prompt_started_at: Some(t0()),
            ..Default::default()
        }
    }

    fn idle(id: i32) -> SessionSight {
        SessionSight {
            conversation_id: id,
            title: format!("会话{id}"),
            connection_id: Some(format!("c-{id}")),
            last_progress_at: Some(t0()),
            ..Default::default()
        }
    }

    /// #2115：最后回复很长时巡检带前 2000 字（和 `wait_sessions` 的 `last_reply` 一样），
    /// 并写明只摘了一部分、后面的要到会话里看，免得调度员拿半句当全文去汇报。
    #[test]
    fn a_long_reply_is_cut_at_2000_chars_and_says_so() {
        let r = roster(&[7], &[]);
        let mut judge = WatchJudge::new();
        judge.observe(&r, &[running(7, t0())], t0(), &settings(), false);
        let mut done = idle(7);
        done.turn_ended_at = Some(t0() + mins(3));
        done.last_reply = Some(format!("{}\n\n{}", "好".repeat(1500), "新分支".repeat(500)));
        let events = judge.observe(
            &r,
            std::slice::from_ref(&done),
            t0() + mins(3),
            &settings(),
            false,
        );
        assert_eq!(events.len(), 1, "{events:?}");
        match &events[0].kind {
            WatchEventKind::TurnFinished { reply_excerpt, .. } => {
                assert_eq!(reply_excerpt.as_ref().unwrap().chars().count(), 2000);
            }
            other => panic!("{other:?}"),
        }
        let text = events[0].describe();
        assert!(text.contains("只摘了前 2000 字"), "{text}");
        // get_session_info 每轮也只给 1500 字，读不到全文，不能指过去（PR #2129 审查）。
        assert!(!text.contains("get_session_info"), "{text}");
        assert!(text.contains("后面的内容要到会话里看"), "{text}");
    }

    /// 跑完了：`turn_ended_at` 变新、没出错，带最后一段回复（300 字整段带上）；同一轮只报一次。
    #[test]
    fn a_finished_turn_is_reported_once_with_the_reply() {
        let r = roster(&[7], &[]);
        let mut judge = WatchJudge::new();
        assert!(judge
            .observe(&r, &[running(7, t0())], t0(), &settings(), false)
            .is_empty());
        let mut done = idle(7);
        done.turn_ended_at = Some(t0() + mins(3));
        done.last_reply = Some("好".repeat(300));
        let events = judge.observe(
            &r,
            std::slice::from_ref(&done),
            t0() + mins(3),
            &settings(),
            false,
        );
        assert_eq!(events.len(), 1, "{events:?}");
        match &events[0].kind {
            WatchEventKind::TurnFinished {
                ended_at,
                reply_excerpt,
                ..
            } => {
                assert_eq!(*ended_at, t0() + mins(3));
                // 300 字的回复整段带上，不截（#2115）。
                assert_eq!(reply_excerpt.as_ref().unwrap().chars().count(), 300);
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(events[0].conversation_id, 7);
        assert!(events[0].describe().contains("跑完了"));
        assert!(!events[0].describe().contains("只摘了前"));
        // 同一轮结束再看一次：不再报。
        assert!(judge
            .observe(
                &r,
                std::slice::from_ref(&done),
                t0() + mins(5),
                &settings(),
                false
            )
            .is_empty());
        // 下一轮结束：再报一次。
        let mut again = done;
        again.turn_ended_at = Some(t0() + mins(9));
        assert_eq!(
            judge
                .observe(&r, &[again], t0() + mins(9), &settings(), false)
                .len(),
            1
        );
    }

    /// 出错了：`last_error` 变了或连接变成出错状态；带错误前 200 个字符；同一个错误只报一次；
    /// 这一轮带着错误结束时不报「跑完了」。
    #[test]
    fn a_new_error_is_reported_once_and_not_as_finished() {
        let r = roster(&[7, 8], &[]);
        let mut judge = WatchJudge::new();
        judge.observe(
            &r,
            &[running(7, t0()), running(8, t0())],
            t0(),
            &settings(),
            false,
        );
        let mut failed = idle(7);
        failed.turn_ended_at = Some(t0() + mins(1));
        failed.last_error = Some(format!("连接断开{}", "x".repeat(300)));
        let mut broken = idle(8);
        broken.errored = true;
        let events = judge.observe(
            &r,
            &[failed.clone(), broken.clone()],
            t0() + mins(1),
            &settings(),
            false,
        );
        assert_eq!(events.len(), 2, "{events:?}");
        match &events[0].kind {
            WatchEventKind::Errored { error_excerpt } => {
                assert!(error_excerpt.starts_with("连接断开"));
                assert_eq!(error_excerpt.chars().count(), 200);
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(events[1].conversation_id, 8);
        assert!(matches!(events[1].kind, WatchEventKind::Errored { .. }));
        assert!(events[1].describe().contains("出错了"));
        // 同一个错误：不再报。
        assert!(judge
            .observe(
                &r,
                &[failed.clone(), broken],
                t0() + mins(2),
                &settings(),
                false
            )
            .is_empty());
        // 换了一个错误：再报。
        failed.last_error = Some("另一个错误".to_string());
        let events = judge.observe(&r, &[failed], t0() + mins(3), &settings(), false);
        assert_eq!(events.len(), 1);
        assert_eq!(
            events[0].kind,
            WatchEventKind::Errored {
                error_excerpt: "另一个错误".to_string()
            }
        );
    }

    /// 在等你：从不在等变成在等，写明哪种、是不是子会话的；同一张卡只报一次，新的一张再报。
    #[test]
    fn starting_to_wait_is_reported_once_per_card() {
        let r = roster(&[7], &[]);
        let mut judge = WatchJudge::new();
        judge.observe(&r, &[running(7, t0())], t0(), &settings(), false);
        let mut waiting = running(7, t0() + mins(1));
        waiting.awaiting = Some(ConversationAwaiting {
            reason: AwaitingReason::Question,
            since: t0() + mins(1),
            via_child: true,
        });
        let events = judge.observe(
            &r,
            std::slice::from_ref(&waiting),
            t0() + mins(2),
            &settings(),
            false,
        );
        assert_eq!(events.len(), 1, "{events:?}");
        assert_eq!(
            events[0].kind,
            WatchEventKind::AwaitingUser {
                reason: AwaitingReason::Question,
                via_child: true,
                since: t0() + mins(1),
            }
        );
        let text = events[0].describe();
        assert!(text.contains("在等你") && text.contains("子会话") && text.contains("提问"));
        // 同一张卡等了很久：不再报，也不当疑似卡住。
        assert!(judge
            .observe(
                &r,
                std::slice::from_ref(&waiting),
                t0() + mins(40),
                &settings(),
                false
            )
            .is_empty());
        // 答完又来一张权限卡：再报。
        waiting.awaiting = Some(ConversationAwaiting {
            reason: AwaitingReason::Permission,
            since: t0() + mins(41),
            via_child: false,
        });
        let events = judge.observe(&r, &[waiting], t0() + mins(41), &settings(), false);
        assert_eq!(events.len(), 1);
        assert!(events[0].describe().contains("权限"));
    }

    /// 疑似卡住：19 分 59 秒不报、20 分钟报，带安静了几分钟和这一轮跑了多久，写「疑似」。
    #[test]
    fn a_stall_is_reported_at_twenty_minutes_not_before() {
        let r = roster(&[7], &[]);
        let mut judge = WatchJudge::new();
        let progress = t0() + mins(10);
        let sight = running(7, progress);
        let almost = progress + mins(20) - Duration::seconds(1);
        assert!(judge
            .observe(&r, std::slice::from_ref(&sight), almost, &settings(), false)
            .is_empty());
        let events = judge.observe(&r, &[sight], progress + mins(20), &settings(), false);
        assert_eq!(events.len(), 1, "{events:?}");
        assert_eq!(
            events[0].kind,
            WatchEventKind::SuspectedStall {
                last_progress_at: progress,
                quiet_minutes: 20,
                turn_minutes: Some(30),
            }
        );
        let text = events[0].describe();
        assert!(text.contains("疑似"), "{text}");
        assert!(
            text.contains("20 分钟") && text.contains("30 分钟"),
            "{text}"
        );
    }

    /// 同一段安静只报一次；有新进展后再安静 20 分钟再报一次；这一轮结束后清掉。
    #[test]
    fn the_same_quiet_spell_is_reported_once() {
        let r = roster(&[7], &[]);
        let mut judge = WatchJudge::new();
        let s = settings();
        let first = running(7, t0());
        assert_eq!(
            judge
                .observe(&r, std::slice::from_ref(&first), t0() + mins(20), &s, false)
                .len(),
            1
        );
        for later in [21, 30, 90] {
            assert!(judge
                .observe(
                    &r,
                    std::slice::from_ref(&first),
                    t0() + mins(later),
                    &s,
                    false
                )
                .is_empty());
        }
        // 有了新进展：这段安静结束，到再安静够 20 分钟才再报。
        let moved = running(7, t0() + mins(91));
        assert!(judge
            .observe(
                &r,
                std::slice::from_ref(&moved),
                t0() + mins(110),
                &s,
                false
            )
            .is_empty());
        assert_eq!(
            judge
                .observe(&r, &[moved], t0() + mins(111), &s, false)
                .len(),
            1
        );
    }

    /// 卡住分钟数为 0 时不报；后台任务（沙漏）不算在跑、不报；总开关关着时什么都不报。
    #[test]
    fn no_stall_when_off_background_or_disabled() {
        let r = roster(&[7], &[]);
        let off = DispatchSettings {
            watch_stall_minutes: 0,
            ..settings()
        };
        let mut judge = WatchJudge::new();
        assert!(judge
            .observe(&r, &[running(7, t0())], t0() + mins(500), &off, false)
            .is_empty());

        let mut bg = idle(7);
        bg.background = true;
        let mut judge = WatchJudge::new();
        assert!(judge
            .observe(&r, &[bg], t0() + mins(500), &settings(), false)
            .is_empty());

        let disabled = DispatchSettings {
            watch_enabled: false,
            ..settings()
        };
        let mut judge = WatchJudge::new();
        let mut everything = running(7, t0());
        everything.last_error = Some("坏了".to_string());
        everything.turn_ended_at = Some(t0());
        assert!(judge
            .observe(
                &r,
                std::slice::from_ref(&everything),
                t0() + mins(500),
                &disabled,
                false
            )
            .is_empty());
        everything.awaiting = Some(ConversationAwaiting {
            reason: AwaitingReason::Plan,
            since: t0() + mins(501),
            via_child: false,
        });
        assert!(judge
            .observe(&r, &[everything], t0() + mins(502), &disabled, false)
            .is_empty());
    }

    /// 总开关关着时卡住没报出去，重新打开后照样能报（不会被当成已经报过）。
    #[test]
    fn a_stall_unreported_while_disabled_is_reported_after_enabling() {
        let r = roster(&[7], &[]);
        let disabled = DispatchSettings {
            watch_enabled: false,
            ..settings()
        };
        let mut judge = WatchJudge::new();
        let sight = running(7, t0());
        assert!(judge
            .observe(
                &r,
                std::slice::from_ref(&sight),
                t0() + mins(30),
                &disabled,
                false
            )
            .is_empty());
        assert_eq!(
            judge
                .observe(&r, &[sight], t0() + mins(31), &settings(), false)
                .len(),
            1
        );
    }

    /// 不在名单上的会话、调度员自己的对话（就算在名单里、出现在输入里）都不报。
    #[test]
    fn sessions_off_the_roster_and_the_dispatcher_are_not_reported() {
        // 3 是调度员的对话，被手动打了「调度」标签也在 watched 里。
        let r = roster(&[3, 7], &[3]);
        let mut judge = WatchJudge::new();
        let mut finished_dispatcher = idle(3);
        finished_dispatcher.turn_ended_at = Some(t0() + mins(1));
        finished_dispatcher.last_reply = Some("我看过了".to_string());
        let mut finished_stranger = idle(9);
        finished_stranger.turn_ended_at = Some(t0() + mins(1));
        let events = judge.observe(
            &r,
            &[
                running(3, t0()),
                running(9, t0()),
                finished_dispatcher.clone(),
                finished_stranger.clone(),
            ],
            t0() + mins(60),
            &settings(),
            false,
        );
        assert!(events.is_empty(), "{events:?}");
        assert_eq!(judge.remembered(), 0);
        assert!(
            heartbeat_entries(&r, &[running(3, t0()), running(9, t0())], t0(), &settings())
                .is_none()
        );
    }

    /// 离开名单的会话被忘掉；`partial` 只重看几个时，名单上没出现的不忘。
    #[test]
    fn leaving_the_roster_forgets_the_session() {
        let mut judge = WatchJudge::new();
        let both = roster(&[7, 8], &[]);
        judge.observe(&both, &[idle(7), idle(8)], t0(), &settings(), false);
        assert_eq!(judge.remembered(), 2);
        judge.observe(&both, &[idle(7)], t0(), &settings(), true);
        assert_eq!(judge.remembered(), 2);
        let only_seven = roster(&[7], &[]);
        judge.observe(&only_seven, &[idle(7)], t0(), &settings(), true);
        assert_eq!(judge.remembered(), 1);
        judge.observe(&only_seven, &[], t0(), &settings(), false);
        assert_eq!(judge.remembered(), 0);
    }

    /// 汇总：名单里在跑、后台、在等你的各一行，带离上一次进展多少分钟、这一轮跑了多久；
    /// 闲着的不列；不在名单的、调度员的不列。
    #[test]
    fn the_heartbeat_lists_busy_sessions() {
        let r = roster(&[5, 6, 7, 8], &[]);
        let now = t0() + mins(45);
        let mut bg = idle(6);
        bg.background = true;
        let mut waiting = running(8, t0() + mins(40));
        waiting.awaiting = Some(ConversationAwaiting {
            reason: AwaitingReason::Permission,
            since: t0() + mins(40),
            via_child: false,
        });
        let entries = heartbeat_entries(
            &r,
            &[
                waiting,
                running(5, t0() + mins(30)),
                bg,
                idle(7),
                running(9, t0()),
            ],
            now,
            &settings(),
        )
        .unwrap();
        assert_eq!(
            entries,
            vec![
                HeartbeatEntry {
                    conversation_id: 5,
                    title: "会话5".to_string(),
                    state: HeartbeatState::Running,
                    quiet_minutes: Some(15),
                    turn_minutes: Some(45),
                    user_took_over: false,
                },
                HeartbeatEntry {
                    conversation_id: 6,
                    title: "会话6".to_string(),
                    state: HeartbeatState::Background,
                    quiet_minutes: Some(45),
                    turn_minutes: None,
                    user_took_over: false,
                },
                HeartbeatEntry {
                    conversation_id: 8,
                    title: "会话8".to_string(),
                    state: HeartbeatState::AwaitingUser,
                    quiet_minutes: Some(5),
                    turn_minutes: Some(45),
                    user_took_over: false,
                },
            ]
        );
        let text = entries[0].describe();
        assert!(text.contains("在跑") && text.contains("15 分钟") && text.contains("45 分钟"));
        assert!(entries[1].describe().contains("后台"));
        assert!(entries[2].describe().contains("在等你"));
    }

    /// 名单里没有在跑或后台的会话时跳过（只有在等你的也跳过）；汇总间隔为 0、总开关关着时不发。
    #[test]
    fn the_heartbeat_is_skipped_when_nothing_runs_or_it_is_off() {
        let r = roster(&[7, 8], &[]);
        let mut waiting = idle(8);
        waiting.awaiting = Some(ConversationAwaiting {
            reason: AwaitingReason::Plan,
            since: t0(),
            via_child: false,
        });
        assert!(heartbeat_entries(&r, &[idle(7), waiting], t0(), &settings()).is_none());
        assert!(heartbeat_entries(&r, &[], t0(), &settings()).is_none());
        let busy = [running(7, t0())];
        assert!(heartbeat_entries(&r, &busy, t0(), &settings()).is_some());
        let no_heartbeat = DispatchSettings {
            watch_heartbeat_minutes: 0,
            ..settings()
        };
        assert!(heartbeat_entries(&r, &busy, t0(), &no_heartbeat).is_none());
        let disabled = DispatchSettings {
            watch_enabled: false,
            ..settings()
        };
        assert!(heartbeat_entries(&r, &busy, t0(), &disabled).is_none());
    }

    /// 完成标准 9 的判断部分：调度员对话被手动打上「调度」标签，跑完一轮后不产生事件。
    #[test]
    fn the_dispatcher_finishing_a_turn_does_not_wake_itself() {
        let r = roster(&[3], &[3]);
        let mut judge = WatchJudge::new();
        judge.observe(&r, &[running(3, t0())], t0(), &settings(), false);
        let mut done = idle(3);
        done.turn_ended_at = Some(t0() + mins(2));
        assert!(judge
            .observe(&r, &[done], t0() + mins(2), &settings(), false)
            .is_empty());
    }

    /// 名单里只有「在等你」的会话时跳过汇总：卡在权限、提问、计划上的会话，连接上
    /// 这一轮还没结束（`running` 也是真），但不算在跑。
    #[test]
    fn the_heartbeat_is_skipped_when_only_awaiting_sessions_are_running() {
        let r = roster(&[7, 8], &[]);
        let mut waiting = running(8, t0());
        waiting.awaiting = Some(ConversationAwaiting {
            reason: AwaitingReason::Question,
            since: t0(),
            via_child: false,
        });
        assert!(heartbeat_entries(
            &r,
            &[idle(7), waiting.clone()],
            t0() + mins(30),
            &settings()
        )
        .is_none());
        // 同时有一个真在跑的：照常汇总，在等你的那个也列出来。
        let entries = heartbeat_entries(
            &r,
            &[running(7, t0()), waiting],
            t0() + mins(30),
            &settings(),
        )
        .unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[1].state, HeartbeatState::AwaitingUser);
    }

    /// 第一次看到一个正在跑新一轮的会话：`turn_ended_at` 是上一轮的，记作基线、不报
    /// 「跑完了」；这一轮真结束时再报。
    #[test]
    fn first_sight_of_a_running_session_does_not_report_the_previous_turn() {
        let r = roster(&[7], &[]);
        let mut judge = WatchJudge::new();
        let mut busy = running(7, t0() + mins(1));
        busy.turn_ended_at = Some(t0() - mins(30));
        busy.last_reply = Some("上一轮的回复".to_string());
        assert!(judge
            .observe(&r, &[busy], t0() + mins(1), &settings(), false)
            .is_empty());
        let mut done = idle(7);
        done.turn_ended_at = Some(t0() + mins(4));
        let events = judge.observe(&r, &[done], t0() + mins(4), &settings(), false);
        assert_eq!(events.len(), 1, "{events:?}");
        assert!(matches!(
            events[0].kind,
            WatchEventKind::TurnFinished { ended_at, .. } if ended_at == t0() + mins(4)
        ));
    }

    /// 新建的巡检判断没有记忆（重启后从头看）；没有连接的会话不产生事件。
    #[test]
    fn a_fresh_judge_remembers_nothing_and_sessions_without_connections_are_quiet() {
        let mut judge = WatchJudge::new();
        assert_eq!(judge.remembered(), 0);
        let r = roster(&[7], &[]);
        let no_connection = SessionSight {
            conversation_id: 7,
            title: "会话7".to_string(),
            ..Default::default()
        };
        assert!(judge
            .observe(&r, &[no_connection], t0() + mins(500), &settings(), false)
            .is_empty());
    }

    #[test]
    fn the_link_is_the_session_link() {
        assert_eq!(session_link(42), "codeg://session/42");
    }

    /// #1993：一个跑完了的会话，用户在 `direct_at` 亲自说过「先别改数据库」；
    /// `turn_started` 是这一轮的开始时间。
    fn finished_after_direct(
        id: i32,
        ended: DateTime<Utc>,
        turn_started: DateTime<Utc>,
        direct_at: DateTime<Utc>,
    ) -> SessionSight {
        let mut done = idle(id);
        done.turn_ended_at = Some(ended);
        done.last_turn_prompt_started_at = Some(turn_started);
        done.last_direct_user_at = Some(direct_at);
        done.last_direct_user_excerpt = Some("先别改数据库".to_string());
        done
    }

    /// #1993 完成标准 3：29 分 59 秒内报的事带「用户 N 分钟前亲自…说过」和原话，
    /// 30 分钟后不带。卡住、出错照常报。
    #[test]
    fn events_within_the_hold_carry_the_direct_user_note() {
        let r = roster(&[7], &[]);
        let direct_at = t0();
        // 29 分 59 秒：跑完了，带。这一轮是调度员早先发的（开始早于用户发话）。
        let mut judge = WatchJudge::new();
        judge.observe(
            &r,
            &[running(7, t0() - mins(40))],
            t0() - mins(1),
            &settings(),
            false,
        );
        let now = direct_at + mins(29) + Duration::seconds(59);
        let done = finished_after_direct(7, now, t0() - mins(40), direct_at);
        let events = judge.observe(&r, &[done], now, &settings(), false);
        assert_eq!(events.len(), 1, "{events:?}");
        let note = events[0].direct_user.as_ref().expect("within the hold");
        assert_eq!(note.minutes_ago, 29);
        let text = events[0].describe();
        assert!(
            text.contains("用户 29 分钟前亲自在这个会话里说过：「先别改数据库」"),
            "{text}"
        );
        assert!(!text.contains("这一轮是用户亲自发的"), "{text}");
        let message = compose_watch_message(&events, None, None);
        assert!(message.contains("用户 29 分钟前亲自"), "{message}");

        // 正好 30 分钟：不带。
        let mut judge = WatchJudge::new();
        judge.observe(
            &r,
            &[running(7, t0() - mins(40))],
            t0() - mins(1),
            &settings(),
            false,
        );
        let now = direct_at + mins(30);
        let done = finished_after_direct(7, now, t0() - mins(40), direct_at);
        let events = judge.observe(&r, &[done], now, &settings(), false);
        assert_eq!(events.len(), 1, "{events:?}");
        assert_eq!(events[0].direct_user, None);
        assert!(!events[0].describe().contains("亲自"));

        // 出错照常报，也带。
        let mut judge = WatchJudge::new();
        let mut failed = idle(7);
        failed.errored = true;
        failed.last_direct_user_at = Some(direct_at);
        failed.last_direct_user_excerpt = Some("先别改数据库".to_string());
        let events = judge.observe(&r, &[failed], direct_at + mins(3), &settings(), false);
        assert_eq!(events.len(), 1, "{events:?}");
        assert!(events[0].describe().contains("出错了"));
        assert!(events[0].describe().contains("用户 3 分钟前亲自"));
    }

    /// #1993 完成标准 3：这一轮是用户亲自发起的（这一轮的开始时间就是亲自发话的时间），
    /// 「跑完了」写明。
    #[test]
    fn a_turn_the_user_started_is_marked_as_theirs() {
        let r = roster(&[7], &[]);
        let mut judge = WatchJudge::new();
        let direct_at = t0() + mins(1);
        let mut busy = running(7, direct_at);
        busy.prompt_started_at = Some(direct_at);
        busy.last_direct_user_at = Some(direct_at);
        busy.last_direct_user_excerpt = Some("先别改数据库".to_string());
        assert!(judge
            .observe(&r, &[busy], direct_at, &settings(), false)
            .is_empty());
        let done = finished_after_direct(7, t0() + mins(6), direct_at, direct_at);
        let events = judge.observe(&r, &[done], t0() + mins(6), &settings(), false);
        assert_eq!(events.len(), 1, "{events:?}");
        assert!(matches!(
            events[0].kind,
            WatchEventKind::TurnFinished { by_user: true, .. }
        ));
        let text = events[0].describe();
        assert!(
            text.starts_with("这一轮跑完了（这一轮是用户亲自发的）"),
            "{text}"
        );
        assert!(text.contains("用户 5 分钟前亲自"), "{text}");

        // 用户在一轮中间插的话（晚于这一轮开始）：这一轮不算用户发的。
        let mut judge = WatchJudge::new();
        judge.observe(&r, &[running(7, t0())], t0(), &settings(), false);
        let done = finished_after_direct(7, t0() + mins(6), t0(), t0() + mins(2));
        let events = judge.observe(&r, &[done], t0() + mins(6), &settings(), false);
        assert!(matches!(
            events[0].kind,
            WatchEventKind::TurnFinished { by_user: false, .. }
        ));
    }

    /// #1993 完成标准 3：用户亲自发话本身不产生事件。
    #[test]
    fn a_direct_user_message_alone_is_not_an_event() {
        let r = roster(&[7], &[]);
        let mut judge = WatchJudge::new();
        assert!(judge
            .observe(&r, &[idle(7)], t0(), &settings(), false)
            .is_empty());
        let mut spoke = idle(7);
        spoke.last_direct_user_at = Some(t0() + mins(1));
        spoke.last_direct_user_excerpt = Some("我自己来".to_string());
        assert!(judge
            .observe(&r, &[spoke], t0() + mins(2), &settings(), false)
            .is_empty());
    }

    /// #1993 完成标准 3：汇总里用户 30 分钟内亲自说过话的会话那一行加「用户亲自接手中」。
    #[test]
    fn the_heartbeat_marks_sessions_the_user_took_over() {
        let r = roster(&[5, 6], &[]);
        let now = t0() + mins(60);
        let mut took_over = running(5, now - mins(2));
        took_over.last_direct_user_at = Some(now - mins(10));
        took_over.last_direct_user_excerpt = Some("我自己来".to_string());
        let mut long_ago = running(6, now - mins(2));
        long_ago.last_direct_user_at = Some(now - mins(31));
        let entries =
            heartbeat_entries(&r, &[took_over, long_ago], now, &settings()).expect("busy sessions");
        assert!(entries[0].user_took_over);
        assert!(
            entries[0].describe().ends_with("，用户亲自接手中"),
            "{}",
            entries[0].describe()
        );
        assert!(!entries[1].user_took_over);
        assert!(!entries[1].describe().contains("接手"));
        let message = compose_watch_message(&[], Some(&entries), None);
        assert!(message.contains("用户亲自接手中"), "{message}");
    }

    /// #1993 完成标准 2：按会话查的入口读最新那条没断开的连接上的记录；断开的连接、
    /// 别的会话的连接都不算。
    #[tokio::test]
    async fn read_direct_user_reads_the_newest_live_connection() {
        use crate::acp::types::ConnectionStatus;
        use crate::models::agent::AgentType;
        use crate::web::event_bridge::EventEmitter;
        let mgr = ConnectionManager::new();
        assert_eq!(read_direct_user(&mgr, 7).await, None);
        mgr.insert_test_connection("c-7", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let state = mgr.get_state("c-7").await.unwrap();
        state.write().await.conversation_id = Some(7);
        assert_eq!(
            read_direct_user(&mgr, 7).await,
            None,
            "nothing recorded yet"
        );
        {
            let mut s = state.write().await;
            s.last_direct_user_at = Some(t0());
            s.last_direct_user_excerpt = Some("我自己来".to_string());
        }
        assert_eq!(
            read_direct_user(&mgr, 7).await,
            Some(DirectUserRecord {
                at: t0(),
                excerpt: "我自己来".to_string(),
            })
        );
        assert_eq!(read_direct_user(&mgr, 8).await, None);
        state.write().await.status = ConnectionStatus::Disconnected;
        assert_eq!(read_direct_user(&mgr, 7).await, None);
    }

    /// #1993：「〔巡检〕」抽成了常量，巡检消息的第一行以它开头。
    #[test]
    fn the_watch_header_starts_with_the_watch_mark() {
        assert_eq!(WATCH_MARK, "〔巡检〕");
        assert!(WATCH_HEADER.starts_with(WATCH_MARK));
    }

    /// #3028：巡检消息的最后一行写明先把结果和链接告诉用户再移出名单，
    /// 等人回答的把原话转告用户；不能只回一句「已移出」。
    #[test]
    fn the_watch_footer_asks_to_report_results_before_removing() {
        for point in ["结果", "链接", "再移出", "原话", "已移出", "授权"] {
            assert!(
                WATCH_FOOTER.contains(point),
                "watch footer must mention `{point}`"
            );
        }
    }
}

/// 巡检任务（第 3 行）：桩 `SessionDriver`、桩 `WatchEyes`、手动拨的时钟。
#[cfg(test)]
mod task_tests {
    use super::*;
    use crate::acp::session_info::LiveSnapshot;
    use crate::commands::dispatch_answer::{set_dispatch_settings_core, DispatchSettingsPatch};
    use crate::commands::dispatch_send::{SessionDriver, TargetNow};
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use crate::models::agent::AgentType;
    use crate::models::DbConversationSummary;
    use crate::web::event_bridge::EventEmitter;
    use chrono::TimeZone;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex as StdMutex;
    use tokio::sync::broadcast;

    fn t0() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 11, 30, 9, 0, 0).unwrap()
    }

    fn secs(s: i64) -> chrono::Duration {
        chrono::Duration::seconds(s)
    }

    struct ManualClock(StdMutex<DateTime<Utc>>);

    impl WatchClock for ManualClock {
        fn now(&self) -> DateTime<Utc> {
            *self.0.lock().unwrap()
        }
    }

    #[derive(Default)]
    struct StubEyes {
        sights: StdMutex<HashMap<i32, SessionSight>>,
    }

    #[async_trait]
    impl WatchEyes for StubEyes {
        async fn sights(&self, ids: &[i32]) -> Vec<SessionSight> {
            let sights = self.sights.lock().unwrap();
            ids.iter()
                .map(|id| {
                    sights.get(id).cloned().unwrap_or(SessionSight {
                        conversation_id: *id,
                        ..Default::default()
                    })
                })
                .collect()
        }
    }

    /// 桩：调度员对话的样子由测试摆好；发出去以后调度员就进入「在跑」，和真的一样。
    struct StubDriver {
        now: StdMutex<HashMap<i32, TargetNow>>,
        calls: StdMutex<Vec<String>>,
        wakes: broadcast::Sender<()>,
        /// 发的时候后端说忙（用户刚好发了一条）。
        busy_on_send: AtomicBool,
    }

    impl StubDriver {
        fn set(&self, id: i32, edit: impl FnOnce(&mut TargetNow)) {
            edit(self.now.lock().unwrap().entry(id).or_default());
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
            LiveSnapshot::default()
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
            if self.busy_on_send.load(Ordering::SeqCst) || self.now(conversation_id).await.running {
                self.calls.lock().unwrap().push("busy".to_string());
                return Err(DriverError::Busy);
            }
            self.calls
                .lock()
                .unwrap()
                .push(format!("send {conn_id} {conversation_id} {text}"));
            self.set(conversation_id, |n| n.running = true);
            Ok(())
        }
        async fn steer(&self, conn_id: &str, _text: String) -> Result<(), DriverError> {
            self.calls.lock().unwrap().push(format!("steer {conn_id}"));
            Ok(())
        }
        async fn cancel(&self, conn_id: &str) -> Result<(), String> {
            self.calls.lock().unwrap().push(format!("cancel {conn_id}"));
            Ok(())
        }
        fn wakes(&self) -> broadcast::Receiver<()> {
            self.wakes.subscribe()
        }
    }

    struct W {
        db: AppDatabase,
        data: tempfile::TempDir,
        folder_id: i32,
        clock: Arc<ManualClock>,
        eyes: Arc<StubEyes>,
        driver: Arc<StubDriver>,
        sessions: Arc<DispatchSessions>,
        watch: Arc<DispatchWatch>,
    }

    async fn w() -> W {
        let db = fresh_in_memory_db().await;
        let folder_id = seed_folder(&db, "/tmp/proj-watch").await;
        let data = tempfile::tempdir().unwrap();
        let clock = Arc::new(ManualClock(StdMutex::new(t0())));
        let eyes = Arc::new(StubEyes::default());
        let driver = Arc::new(StubDriver {
            now: StdMutex::new(HashMap::new()),
            calls: StdMutex::new(Vec::new()),
            wakes: broadcast::channel(64).0,
            busy_on_send: AtomicBool::new(false),
        });
        let sessions = Arc::new(DispatchSessions::new(
            AppDatabase {
                conn: db.conn.clone(),
            },
            EventEmitter::Noop,
            driver.clone(),
        ));
        let watch = Arc::new(DispatchWatch::new(
            AppDatabase {
                conn: db.conn.clone(),
            },
            data.path().to_path_buf(),
            eyes.clone(),
            sessions.clone(),
            clock.clone(),
        ));
        W {
            db,
            data,
            folder_id,
            clock,
            eyes,
            driver,
            sessions,
            watch,
        }
    }

    impl W {
        /// 一个在名单上的会话（打了「调度」标签）。
        async fn watched(&self) -> i32 {
            let id = seed_conversation(&self.db, self.folder_id, AgentType::ClaudeCode).await;
            crate::commands::dispatch_tools::tag_for_watch(&self.db, &EventEmitter::Noop, id)
                .await
                .unwrap();
            id
        }

        /// 调度员的当前对话：有一条连接，闲着，上一轮早就结束了。
        async fn dispatcher(&self) -> i32 {
            let id = crate::commands::dispatcher::create_dispatcher_conversation_core(
                &self.db,
                self.data.path(),
                Default::default(),
            )
            .await
            .unwrap()
            .conversation
            .id;
            self.driver.set(id, |n| {
                n.conn_id = Some(format!("conn-{id}"));
                n.turn_ended_at = Some(t0() - secs(3600));
            });
            id
        }

        async fn dispatcher_count(&self) -> usize {
            crate::commands::dispatcher::list_dispatcher_conversations_core(
                &self.db,
                self.data.path(),
            )
            .await
            .unwrap()
            .conversations
            .len()
        }

        fn see(&self, sight: SessionSight) {
            self.eyes
                .sights
                .lock()
                .unwrap()
                .insert(sight.conversation_id, sight);
        }

        /// 把时钟拨到 t0 + `s` 秒，看一次。
        async fn at(&self, s: i64) {
            *self.clock.0.lock().unwrap() = t0() + secs(s);
            self.watch.look().await;
        }

        async fn settings(&self, patch: DispatchSettingsPatch) {
            set_dispatch_settings_core(&self.db.conn, &EventEmitter::Noop, patch)
                .await
                .unwrap();
        }
    }

    fn running(id: i32, progress: DateTime<Utc>) -> SessionSight {
        SessionSight {
            conversation_id: id,
            title: format!("任务{id}"),
            connection_id: Some(format!("c-{id}")),
            running: true,
            last_progress_at: Some(progress),
            prompt_started_at: Some(t0()),
            ..Default::default()
        }
    }

    fn finished(id: i32, ended: DateTime<Utc>) -> SessionSight {
        SessionSight {
            conversation_id: id,
            title: format!("任务{id}"),
            connection_id: Some(format!("c-{id}")),
            turn_ended_at: Some(ended),
            last_progress_at: Some(ended),
            last_reply: Some(format!("任务{id}做完了")),
            ..Default::default()
        }
    }

    /// 等条件成立，最多 2 秒（巡检任务在别的任务里跑）。
    async fn eventually<F, Fut>(what: &str, cond: F)
    where
        F: Fn() -> Fut,
        Fut: std::future::Future<Output = bool>,
    {
        for _ in 0..400 {
            if cond().await {
                return;
            }
            tokio::time::sleep(StdDuration::from_millis(5)).await;
        }
        panic!("timed out waiting for: {what}");
    }

    /// 完成标准 7：调度员在跑时不发；它这一轮结束 10 秒后才发。
    #[tokio::test]
    async fn held_while_the_dispatcher_runs_and_sent_ten_seconds_after_its_turn() {
        let w = w().await;
        let s = w.watched().await;
        let d = w.dispatcher().await;
        w.driver.set(d, |n| n.running = true);
        w.see(running(s, t0()));
        w.at(0).await;
        w.see(finished(s, t0() + secs(60)));
        w.at(60).await;
        assert_eq!(w.watch.pending_events().await.len(), 1);
        w.at(300).await;
        assert!(w.driver.calls().is_empty(), "{:?}", w.driver.calls());
        // 调度员这一轮在 400 秒时结束：409 秒还不发，410 秒发。
        w.driver.set(d, |n| {
            n.running = false;
            n.turn_ended_at = Some(t0() + secs(400));
        });
        w.at(405).await;
        w.at(409).await;
        assert!(w.driver.sends().is_empty());
        w.at(410).await;
        let sends = w.driver.sends();
        assert_eq!(sends.len(), 1, "{sends:?}");
        assert!(sends[0].starts_with(&format!("send conn-{d} {d} ")));
        assert!(sends[0].contains(&format!("codeg://session/{s}")));
        assert!(w.watch.pending_events().await.is_empty());
    }

    /// #3540：用户改了「允许调度员代答」，下一条巡检消息里带一句现在是开还是关；
    /// 光改开关不单独叫醒调度员，值没变不带，说过一次不再说。
    #[tokio::test]
    async fn the_next_watch_message_says_answering_was_switched() {
        let w = w().await;
        let s = w.watched().await;
        let d = w.dispatcher().await;
        w.see(running(s, t0()));
        w.at(0).await;
        // 关掉再打开：最后是开。
        w.settings(DispatchSettingsPatch {
            allow_answer: Some(false),
            ..Default::default()
        })
        .await;
        w.settings(DispatchSettingsPatch {
            allow_answer: Some(true),
            ..Default::default()
        })
        .await;
        w.at(300).await;
        assert!(w.driver.sends().is_empty(), "the note alone sends nothing");
        w.see(finished(s, t0() + secs(310)));
        w.at(310).await;
        w.at(430).await;
        let sends = w.driver.sends();
        assert_eq!(sends.len(), 1, "{sends:?}");
        let text = sends[0]
            .strip_prefix(&format!("send conn-{d} {d} "))
            .unwrap();
        assert!(text.contains(ANSWER_SWITCHED_ON_NOTE), "{text}");
        assert!(!text.contains(ANSWER_SWITCHED_OFF_NOTE), "{text}");
        // 说过一次；再存一次同样的值（开）不算改了。
        w.settings(DispatchSettingsPatch {
            allow_answer: Some(true),
            ..Default::default()
        })
        .await;
        w.driver.set(d, |n| {
            n.running = false;
            n.turn_ended_at = Some(t0() + secs(440));
        });
        w.see(running(s, t0() + secs(500)));
        w.at(500).await;
        w.see(finished(s, t0() + secs(510)));
        w.at(510).await;
        w.at(640).await;
        let sends = w.driver.sends();
        assert_eq!(sends.len(), 2, "{sends:?}");
        assert!(!sends[1].contains(ANSWER_SWITCHED_ON_NOTE), "{}", sends[1]);
        // 关掉：下一条说关了。
        w.settings(DispatchSettingsPatch {
            allow_answer: Some(false),
            ..Default::default()
        })
        .await;
        w.driver.set(d, |n| {
            n.running = false;
            n.turn_ended_at = Some(t0() + secs(650));
        });
        w.see(running(s, t0() + secs(700)));
        w.at(700).await;
        w.see(finished(s, t0() + secs(710)));
        w.at(710).await;
        w.at(840).await;
        let sends = w.driver.sends();
        assert_eq!(sends.len(), 3, "{sends:?}");
        assert!(sends[2].contains(ANSWER_SWITCHED_OFF_NOTE), "{}", sends[2]);
    }

    /// #3540 返工：巡检看过、还没发出去时服务重启，这句提醒不能丢，重启后的下一条照样带上。
    #[tokio::test]
    async fn the_answer_switch_note_survives_a_restart_before_it_is_sent() {
        let mut w = w().await;
        let s = w.watched().await;
        let _d = w.dispatcher().await;
        w.see(running(s, t0()));
        w.at(0).await;
        w.settings(DispatchSettingsPatch {
            allow_answer: Some(false),
            ..Default::default()
        })
        .await;
        // 巡检看过一次（还没有要发的事，不发）。
        w.at(60).await;
        assert!(w.driver.sends().is_empty());
        // 服务重启：换一个新的巡检，内存里的东西都没了。
        w.watch = Arc::new(DispatchWatch::new(
            AppDatabase {
                conn: w.db.conn.clone(),
            },
            w.data.path().to_path_buf(),
            w.eyes.clone(),
            w.sessions.clone(),
            w.clock.clone(),
        ));
        w.see(running(s, t0() + secs(300)));
        w.at(300).await;
        w.see(finished(s, t0() + secs(310)));
        w.at(310).await;
        w.at(430).await;
        let sends = w.driver.sends();
        assert_eq!(sends.len(), 1, "{sends:?}");
        assert!(sends[0].contains(ANSWER_SWITCHED_OFF_NOTE), "{}", sends[0]);
        let left = crate::db::service::app_metadata_service::get_value(
            &w.db.conn,
            crate::commands::dispatch_answer::KEY_ANSWER_SWITCH_NOTICE,
        )
        .await
        .unwrap();
        assert_eq!(left, None, "sent, so the stored note is cleared");
    }

    /// #3540：巡检总开关关着时改了代答开关，这句提醒直接丢掉，重新打开巡检后不再说。
    #[tokio::test]
    async fn the_answer_switch_note_is_dropped_while_watch_is_off() {
        let w = w().await;
        let s = w.watched().await;
        let _d = w.dispatcher().await;
        w.see(running(s, t0()));
        w.at(0).await;
        w.settings(DispatchSettingsPatch {
            watch_enabled: Some(false),
            ..Default::default()
        })
        .await;
        w.settings(DispatchSettingsPatch {
            allow_answer: Some(false),
            ..Default::default()
        })
        .await;
        w.at(60).await;
        w.settings(DispatchSettingsPatch {
            watch_enabled: Some(true),
            ..Default::default()
        })
        .await;
        w.see(running(s, t0() + secs(300)));
        w.at(300).await;
        w.see(finished(s, t0() + secs(310)));
        w.at(310).await;
        w.at(430).await;
        let sends = w.driver.sends();
        assert_eq!(sends.len(), 1, "{sends:?}");
        assert!(!sends[0].contains(ANSWER_SWITCHED_OFF_NOTE), "{}", sends[0]);
        assert!(!sends[0].contains(ANSWER_SWITCHED_ON_NOTE), "{}", sends[0]);
    }

    /// 完成标准 7：2 分钟内的三件事合成一条；消息有「〔巡检〕」开头、每个会话的链接、
    /// 结尾的规矩提醒；合并窗口没到不发。
    #[tokio::test]
    async fn three_events_within_two_minutes_go_out_as_one_message() {
        let w = w().await;
        let (a, b, c) = (w.watched().await, w.watched().await, w.watched().await);
        let d = w.dispatcher().await;
        for id in [a, b, c] {
            w.see(running(id, t0()));
        }
        w.at(0).await;
        w.see(finished(a, t0() + secs(10)));
        w.at(10).await;
        let mut broken = running(b, t0() + secs(60));
        broken.running = false;
        broken.last_error = Some("连接断开了".to_string());
        w.see(broken);
        w.at(60).await;
        let mut asking = running(c, t0() + secs(100));
        asking.awaiting = Some(crate::acp::awaiting::ConversationAwaiting {
            reason: crate::acp::awaiting::AwaitingReason::Question,
            since: t0() + secs(100),
            via_child: false,
        });
        w.see(asking);
        w.at(100).await;
        w.at(129).await;
        assert!(w.driver.sends().is_empty(), "the window is still open");
        w.at(130).await;
        let sends = w.driver.sends();
        assert_eq!(sends.len(), 1, "{sends:?}");
        let text = sends[0]
            .strip_prefix(&format!("send conn-{d} {d} "))
            .unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines[0], WATCH_HEADER);
        assert!(lines[0].starts_with("〔巡检〕"));
        assert_eq!(*lines.last().unwrap(), WATCH_FOOTER);
        assert_eq!(lines.len(), 5, "{text}");
        assert!(lines[1].contains(&format!("codeg://session/{a}")) && lines[1].contains("跑完了"));
        assert!(lines[2].contains(&format!("codeg://session/{b}")) && lines[2].contains("出错了"));
        assert!(lines[3].contains(&format!("codeg://session/{c}")) && lines[3].contains("在等你"));
        // 发过的不再发。
        w.driver.set(d, |n| {
            n.running = false;
            n.turn_ended_at = Some(t0() + secs(200));
        });
        w.at(400).await;
        assert_eq!(w.driver.sends().len(), 1);
    }

    /// 完成标准 7：调度员一个对话都没有时先建一个再发（没有连接先恢复），以后不建第二个。
    #[tokio::test]
    async fn creates_the_dispatcher_conversation_once_and_resumes_it() {
        let w = w().await;
        let s = w.watched().await;
        w.see(running(s, t0()));
        w.at(0).await;
        w.see(finished(s, t0() + secs(10)));
        w.at(10).await;
        assert_eq!(w.dispatcher_count().await, 0);
        w.at(200).await;
        assert_eq!(w.dispatcher_count().await, 1);
        let d = crate::commands::dispatcher::get_dispatcher_current_conversation_core(
            &w.db,
            w.data.path(),
        )
        .await
        .unwrap()
        .conversation
        .unwrap()
        .id;
        let calls = w.driver.calls();
        assert_eq!(calls.len(), 2, "{calls:?}");
        assert_eq!(calls[0], format!("resume {d}"));
        assert!(calls[1].starts_with(&format!("send conn-r{d} {d} 〔巡检〕")));
        // 调度员那一轮结束，再来一件事：发进同一个对话。
        w.driver.set(d, |n| {
            n.running = false;
            n.turn_ended_at = Some(t0() + secs(300));
        });
        w.see(finished(s, t0() + secs(400)));
        w.at(400).await;
        w.at(600).await;
        assert_eq!(w.driver.sends().len(), 2);
        assert_eq!(w.dispatcher_count().await, 1);
    }

    /// 完成标准 7：发的时候后端说忙就留在待发列表里，不插话、不打断，下次空了再发。
    #[tokio::test]
    async fn a_busy_backend_keeps_the_report_until_the_dispatcher_is_free() {
        let w = w().await;
        let s = w.watched().await;
        let d = w.dispatcher().await;
        w.see(running(s, t0()));
        w.at(0).await;
        w.see(finished(s, t0() + secs(10)));
        w.at(10).await;
        w.driver.busy_on_send.store(true, Ordering::SeqCst);
        w.at(200).await;
        assert_eq!(w.driver.calls(), vec!["busy".to_string()]);
        assert_eq!(w.watch.pending_events().await.len(), 1);
        w.driver.busy_on_send.store(false, Ordering::SeqCst);
        w.at(260).await;
        let calls = w.driver.calls();
        assert_eq!(calls.len(), 2, "{calls:?}");
        assert!(calls[1].starts_with(&format!("send conn-{d} {d} ")));
        assert!(calls
            .iter()
            .all(|c| !c.starts_with("steer") && !c.starts_with("cancel")));
        assert!(w.watch.pending_events().await.is_empty());
    }

    /// 完成标准 7：调度员通过 `wait_sessions` 已经知道的那一轮结束不再报；全被报过就不发。
    #[tokio::test]
    async fn what_wait_sessions_already_reported_is_dropped() {
        let w = w().await;
        let (a, b) = (w.watched().await, w.watched().await);
        let d = w.dispatcher().await;
        w.see(running(a, t0()));
        w.see(running(b, t0()));
        w.at(0).await;
        let ended = t0() + secs(30);
        w.see(finished(a, ended));
        w.see(finished(b, ended));
        w.at(30).await;
        // 调度员等 a，`wait_sessions` 把 a 这一轮结束报给了它。
        w.driver.set(a, |n| n.turn_ended_at = Some(ended));
        w.sessions.wait_sessions(&[a], Some(0), &[]).await.unwrap();
        w.at(200).await;
        let sends = w.driver.sends();
        assert_eq!(sends.len(), 1, "{sends:?}");
        assert!(sends[0].contains(&format!("codeg://session/{b}")));
        assert!(!sends[0].contains(&format!("codeg://session/{a}")));

        // 下一轮只有 a 结束，而且调度员也通过 wait_sessions 知道了：不发。
        w.driver.set(d, |n| {
            n.running = false;
            n.turn_ended_at = Some(t0() + secs(250));
        });
        w.see(running(a, t0() + secs(300)));
        w.at(300).await;
        let again = t0() + secs(320);
        w.see(finished(a, again));
        w.at(320).await;
        w.driver.set(a, |n| n.turn_ended_at = Some(again));
        w.sessions.wait_sessions(&[a], Some(0), &[]).await.unwrap();
        w.at(600).await;
        assert_eq!(w.driver.sends().len(), 1);
        assert!(w.watch.pending_events().await.is_empty());
    }

    /// #1993 完成标准 6：排队以后用户亲自接手、没发出去的那条进巡检的待发列表，下一条
    /// 巡检消息里写「排着的那条没发：用户亲自接手了」和原文前 100 个字，带上用户的原话。
    #[tokio::test]
    async fn a_queued_message_dropped_for_the_user_is_reported() {
        use crate::acp::delegation::transport::DispatchSendMode;
        use crate::commands::dispatch_send::SendResult;
        let w = w().await;
        let s = w.watched().await;
        let d = w.dispatcher().await;
        w.driver.set(s, |n| {
            n.conn_id = Some(format!("conn-{s}"));
            n.running = true;
        });
        let long = format!("跑完以后{}", "改".repeat(150));
        let out = w
            .sessions
            .send_to_session(d, s, &long, DispatchSendMode::Queue)
            .await
            .unwrap();
        assert_eq!(out.result, SendResult::Queued);
        // 用户排队以后亲自说了话，这一轮结束。
        let spoke = Utc::now() + chrono::Duration::seconds(1);
        w.driver.set(s, |n| {
            n.running = false;
            n.direct_user = Some(DirectUserRecord {
                at: spoke,
                excerpt: "我自己来".to_string(),
            });
        });
        let _ = w.driver.wakes.send(());
        let sessions = w.sessions.clone();
        eventually("the queued message is dropped", || {
            let sessions = sessions.clone();
            async move { sessions.waiting_for(s).is_empty() }
        })
        .await;
        assert!(w.driver.sends().is_empty(), "{:?}", w.driver.sends());

        w.see(SessionSight {
            conversation_id: s,
            title: format!("任务{s}"),
            connection_id: Some(format!("c-{s}")),
            last_direct_user_at: Some(t0()),
            last_direct_user_excerpt: Some("我自己来".to_string()),
            ..Default::default()
        });
        w.at(60).await;
        let pending = w.watch.pending_events().await;
        assert_eq!(pending.len(), 1, "{pending:?}");
        let event = &pending[0];
        assert_eq!(event.conversation_id, s);
        assert!(matches!(event.kind, WatchEventKind::QueuedDropped { .. }));
        let text = event.describe();
        let head: String = long.chars().take(QUEUED_DROPPED_EXCERPT_CHARS).collect();
        assert!(text.contains("排着的那条没发：用户亲自接手了"), "{text}");
        assert!(text.contains(&format!("「{head}」")), "{text}");
        assert!(
            text.contains("用户 1 分钟前亲自在这个会话里说过：「我自己来」"),
            "{text}"
        );

        w.at(60 + WATCH_COALESCE_SECS).await;
        let sends = w.driver.sends();
        assert_eq!(sends.len(), 1, "{sends:?}");
        assert!(sends[0].contains("排着的那条没发"), "{}", sends[0]);
        // 只报一次。
        w.driver.set(d, |n| {
            n.running = false;
            n.turn_ended_at = Some(t0());
        });
        w.at(1200).await;
        assert!(w.watch.pending_events().await.is_empty());
    }

    /// #2705：用户在会话里取消了调度员排着的一条：下一条巡检消息写「用户在会话里取消了」
    /// 和原文，不写「用户亲自接手了」，也不露排队编号。
    #[tokio::test]
    async fn a_queued_message_cancelled_by_the_user_is_reported() {
        use crate::acp::delegation::transport::DispatchSendMode;
        use crate::commands::dispatch_send::SendResult;
        let w = w().await;
        let s = w.watched().await;
        let d = w.dispatcher().await;
        w.driver.set(s, |n| {
            n.conn_id = Some(format!("conn-{s}"));
            n.running = true;
        });
        let out = w
            .sessions
            .send_to_session(d, s, "END-2 收尾", DispatchSendMode::Queue)
            .await
            .unwrap();
        assert_eq!(out.result, SendResult::Queued);
        let queue_id = out.queue_id.unwrap();
        assert!(w.sessions.cancel_queued(&queue_id));

        w.see(SessionSight {
            conversation_id: s,
            title: format!("任务{s}"),
            connection_id: Some(format!("c-{s}")),
            running: true,
            last_progress_at: Some(t0()),
            prompt_started_at: Some(t0()),
            ..Default::default()
        });
        w.at(60).await;
        let pending = w.watch.pending_events().await;
        let dropped: Vec<_> = pending
            .iter()
            .filter(|e| matches!(e.kind, WatchEventKind::QueuedDropped { .. }))
            .collect();
        assert_eq!(dropped.len(), 1, "{pending:?}");
        let text = dropped[0].describe();
        assert!(
            text.contains("排着的那条没发：用户在会话里取消了"),
            "{text}"
        );
        assert!(text.contains("「END-2 收尾」"), "{text}");
        assert!(!text.contains("亲自接手"), "{text}");
        assert!(!text.contains(&queue_id), "{text}");
    }

    /// 完成标准 8：到点有在跑的会话时发汇总（不等合并窗口），没有时跳过；间隔从上一次
    /// 汇总（或跳过）算起。
    #[tokio::test]
    async fn the_heartbeat_goes_out_when_sessions_run_and_is_skipped_otherwise() {
        let w = w().await;
        w.settings(DispatchSettingsPatch {
            watch_stall_minutes: Some(0),
            ..Default::default()
        })
        .await;
        let s = w.watched().await;
        let d = w.dispatcher().await;
        w.see(running(s, t0()));
        w.at(0).await;
        w.at(59 * 60).await;
        assert!(w.driver.sends().is_empty());
        w.at(60 * 60).await;
        let sends = w.driver.sends();
        assert_eq!(sends.len(), 1, "{sends:?}");
        assert!(sends[0].contains(WATCH_HEARTBEAT_HEADER));
        assert!(sends[0].contains(&format!("codeg://session/{s}")));
        assert!(sends[0].contains("在跑") && sends[0].contains("这一轮跑了 60 分钟"));
        // 没有在跑的会话了：到点跳过，下一个间隔也不补。
        w.driver.set(d, |n| {
            n.running = false;
            n.turn_ended_at = Some(t0() + secs(61 * 60));
        });
        let mut quiet = running(s, t0());
        quiet.running = false;
        w.see(quiet);
        w.at(120 * 60).await;
        w.at(150 * 60).await;
        assert_eq!(w.driver.sends().len(), 1);
        assert!(!w.watch.heartbeat_pending().await);
    }

    /// 完成标准 8：调度员忙时汇总等着，期间又到了一次也只留一条。
    #[tokio::test]
    async fn a_heartbeat_waits_for_a_busy_dispatcher_and_only_one_is_kept() {
        let w = w().await;
        w.settings(DispatchSettingsPatch {
            watch_stall_minutes: Some(0),
            ..Default::default()
        })
        .await;
        let s = w.watched().await;
        let d = w.dispatcher().await;
        w.driver.set(d, |n| n.running = true);
        w.see(running(s, t0()));
        w.at(0).await;
        w.at(60 * 60).await;
        assert!(w.watch.heartbeat_pending().await);
        w.at(120 * 60).await;
        assert!(w.driver.sends().is_empty());
        w.driver.set(d, |n| {
            n.running = false;
            n.turn_ended_at = Some(t0() + secs(120 * 60));
        });
        w.at(121 * 60).await;
        let sends = w.driver.sends();
        assert_eq!(sends.len(), 1, "{sends:?}");
        assert_eq!(sends[0].matches(WATCH_HEARTBEAT_HEADER).count(), 1);
        assert_eq!(sends[0].matches(&format!("codeg://session/{s}")).count(), 1);
        assert!(sends[0].contains("这一轮跑了 120 分钟"), "{}", sends[0]);
    }

    /// 完成标准 8：调度员忙、汇总还没发出去时，到了下一个间隔已经没有在跑的会话，
    /// 这一次跳过，旧汇总也不留：等调度员空下来不会发过时的汇总。
    #[tokio::test]
    async fn a_skipped_heartbeat_drops_the_stale_one() {
        let w = w().await;
        w.settings(DispatchSettingsPatch {
            watch_stall_minutes: Some(0),
            ..Default::default()
        })
        .await;
        let s = w.watched().await;
        let d = w.dispatcher().await;
        w.driver.set(d, |n| n.running = true);
        w.see(running(s, t0()));
        w.at(0).await;
        w.at(60 * 60).await;
        assert!(w.watch.heartbeat_pending().await);
        // 会话停了（没有一轮结束，只是不在跑了），调度员还在忙。
        let mut quiet = running(s, t0());
        quiet.running = false;
        w.see(quiet);
        w.at(120 * 60).await;
        assert!(!w.watch.heartbeat_pending().await);
        w.driver.set(d, |n| {
            n.running = false;
            n.turn_ended_at = Some(t0() + secs(120 * 60));
        });
        w.at(121 * 60).await;
        assert!(w.driver.sends().is_empty(), "{:?}", w.driver.sends());
    }

    /// 完成标准 8：待发汇总里的会话被摘掉「调度」标签以后，汇总里不再有它。
    #[tokio::test]
    async fn a_session_leaving_the_roster_leaves_the_pending_heartbeat() {
        let w = w().await;
        w.settings(DispatchSettingsPatch {
            watch_stall_minutes: Some(0),
            ..Default::default()
        })
        .await;
        let (a, b) = (w.watched().await, w.watched().await);
        let d = w.dispatcher().await;
        w.driver.set(d, |n| n.running = true);
        w.see(running(a, t0()));
        w.see(running(b, t0()));
        w.at(0).await;
        w.at(60 * 60).await;
        assert!(w.watch.heartbeat_pending().await);
        let tag = crate::commands::dispatch_tools::ensure_dispatch_tag(&w.db, &EventEmitter::Noop)
            .await
            .unwrap();
        crate::db::service::conversation_tag_service::update_conversation_tags(
            &w.db.conn,
            b,
            &[],
            &[tag],
        )
        .await
        .unwrap();
        w.at(61 * 60).await;
        w.driver.set(d, |n| {
            n.running = false;
            n.turn_ended_at = Some(t0() + secs(61 * 60));
        });
        w.at(62 * 60).await;
        let sends = w.driver.sends();
        assert_eq!(sends.len(), 1, "{sends:?}");
        assert!(sends[0].contains(&format!("codeg://session/{a}")));
        assert!(
            !sends[0].contains(&format!("codeg://session/{b}")),
            "{}",
            sends[0]
        );

        // 名单里一个都不剩了：待发的汇总整条丢掉。
        w.driver.set(d, |n| n.running = true);
        w.at(122 * 60).await;
        assert!(w.watch.heartbeat_pending().await);
        crate::db::service::conversation_tag_service::update_conversation_tags(
            &w.db.conn,
            a,
            &[],
            &[tag],
        )
        .await
        .unwrap();
        w.at(123 * 60).await;
        assert!(!w.watch.heartbeat_pending().await);
    }

    /// 查名单出错时，不留一个已经过去的重看时间：否则任务会不停地立刻重看、刷日志。
    #[tokio::test]
    async fn a_roster_error_does_not_leave_a_past_retry_time() {
        use sea_orm::ConnectionTrait;
        let w = w().await;
        let s = w.watched().await;
        w.dispatcher().await;
        w.see(running(s, t0()));
        w.at(0).await;
        w.see(finished(s, t0() + secs(10)));
        w.at(10).await;
        // 合并窗口没到：约好 130 秒再看。
        assert_eq!(w.watch.retry_at().await, Some(t0() + secs(130)));
        w.db.conn
            .execute_unprepared("DROP TABLE conversation_tag_link")
            .await
            .unwrap();
        w.at(200).await;
        assert!(w.watch.roster().await.is_err());
        let retry = w.watch.retry_at().await;
        assert!(
            retry.is_none_or(|r| r > t0() + secs(200)),
            "retry_at left in the past: {retry:?}"
        );
    }

    /// 完成标准 8：汇总间隔为 0 时不发。
    #[tokio::test]
    async fn no_heartbeat_when_the_interval_is_zero() {
        let w = w().await;
        w.settings(DispatchSettingsPatch {
            watch_stall_minutes: Some(0),
            watch_heartbeat_minutes: Some(0),
            ..Default::default()
        })
        .await;
        let s = w.watched().await;
        w.dispatcher().await;
        w.see(running(s, t0()));
        for minute in [0, 60, 120, 1440, 3000] {
            w.at(minute * 60).await;
        }
        assert!(w.driver.calls().is_empty());
        assert!(!w.watch.heartbeat_pending().await);
    }

    /// 完成标准 9：调度员对话被手动打上「调度」标签，跑完一轮也不叫醒自己；调度员
    /// 因为巡检消息跑的那一轮结束，也不会再产生巡检消息。
    #[tokio::test]
    async fn the_dispatcher_finishing_its_turn_does_not_wake_itself() {
        let w = w().await;
        let s = w.watched().await;
        let d = w.dispatcher().await;
        crate::commands::dispatch_tools::tag_for_watch(&w.db, &EventEmitter::Noop, d)
            .await
            .unwrap();
        let roster = w.watch.roster().await.unwrap();
        assert!(!roster.includes(d));
        assert!(roster.includes(s));
        w.see(running(s, t0()));
        w.see(running(d, t0()));
        w.at(0).await;
        w.see(finished(s, t0() + secs(10)));
        w.see(finished(d, t0() + secs(10)));
        w.at(10).await;
        w.at(200).await;
        assert_eq!(w.driver.sends().len(), 1);
        assert!(!w.driver.sends()[0].contains(&format!("codeg://session/{d}")));
        // 调度员处理巡检消息的那一轮结束了。
        w.driver.set(d, |n| {
            n.running = false;
            n.turn_ended_at = Some(t0() + secs(260));
        });
        w.see(finished(d, t0() + secs(260)));
        w.at(260).await;
        w.at(1000).await;
        assert_eq!(w.driver.sends().len(), 1);
        assert!(w.watch.pending_events().await.is_empty());
    }

    /// 完成标准 10：新建一个巡检实例（重启），名单从标签读出来，待发列表为空。
    #[tokio::test]
    async fn a_new_watch_reads_its_roster_from_the_tag_and_starts_empty() {
        let w = w().await;
        let (a, b) = (w.watched().await, w.watched().await);
        let _untagged = seed_conversation(&w.db, w.folder_id, AgentType::ClaudeCode).await;
        let fresh = DispatchWatch::new(
            AppDatabase {
                conn: w.db.conn.clone(),
            },
            w.data.path().to_path_buf(),
            w.eyes.clone(),
            w.sessions.clone(),
            w.clock.clone(),
        );
        let roster = fresh.roster().await.unwrap();
        assert_eq!(roster.watched, [a, b].into_iter().collect());
        assert!(fresh.pending_events().await.is_empty());
        assert!(!fresh.heartbeat_pending().await);
    }

    /// 完成标准 6：有动静时重看名单里的会话（没有动静、定时器没到时不看）。
    #[tokio::test]
    async fn an_event_makes_the_watch_look_again() {
        let w = w().await;
        let s = w.watched().await;
        w.see(running(s, t0()));
        w.watch.clone().spawn(StdDuration::from_secs(3600));
        tokio::time::sleep(StdDuration::from_millis(100)).await;
        w.see(finished(s, t0() + secs(10)));
        tokio::time::sleep(StdDuration::from_millis(100)).await;
        assert!(w.watch.pending_events().await.is_empty());
        let _ = w.driver.wakes.send(());
        let watch = w.watch.clone();
        eventually("the finished turn is picked up", || {
            let watch = watch.clone();
            async move { watch.pending_events().await.len() == 1 }
        })
        .await;
    }

    /// 完成标准 6：没有事件时，时间推进到卡住门槛也能发现疑似卡住。
    #[tokio::test]
    async fn time_alone_finds_a_stall() {
        let w = w().await;
        let s = w.watched().await;
        w.see(running(s, t0()));
        w.watch.clone().spawn(StdDuration::from_millis(20));
        tokio::time::sleep(StdDuration::from_millis(100)).await;
        assert!(w.watch.pending_events().await.is_empty());
        *w.clock.0.lock().unwrap() = t0() + secs(20 * 60);
        let watch = w.watch.clone();
        eventually("the stall is found by the timer", || {
            let watch = watch.clone();
            async move {
                watch
                    .pending_events()
                    .await
                    .iter()
                    .any(|e| matches!(e.kind, WatchEventKind::SuspectedStall { .. }))
            }
        })
        .await;
    }

    /// 消息格式：同一个会话的几件事合在一行，标题里的换行不拆行。
    #[test]
    fn one_line_per_session() {
        let events = vec![
            WatchEvent {
                conversation_id: 4,
                title: "修\n测试".to_string(),
                kind: WatchEventKind::Errored {
                    error_excerpt: "坏了".to_string(),
                },
                direct_user: None,
            },
            WatchEvent {
                conversation_id: 4,
                title: "修\n测试".to_string(),
                kind: WatchEventKind::SuspectedStall {
                    last_progress_at: t0(),
                    quiet_minutes: 25,
                    turn_minutes: None,
                },
                direct_user: None,
            },
        ];
        let text = compose_watch_message(&events, None, None);
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 3, "{text}");
        assert!(lines[1].contains("会话 4「修 测试」 codeg://session/4"));
        assert!(lines[1].contains("出错了") && lines[1].contains("疑似卡住"));
    }
}
