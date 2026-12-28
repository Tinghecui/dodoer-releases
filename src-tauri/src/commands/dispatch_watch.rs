//! 调度员巡检的判断部分（#1910 第 2 行）：「上一次看到的样子 + 这一次看到的样子 +
//! 现在的时间 + 设置 → 事件列表」，以及每小时汇总的内容。
//!
//! 这里全是纯函数：不读真时钟、不 sleep、不碰数据库和连接管理器。读连接（最新那条
//! 没断开的，`ConnectionManager::read_newest_for_conversation` 那个口径）、订阅事件
//! 总线、定时、合并窗口、发给调度员，都是巡检任务的事（第 3 行），它把读到的东西
//! 填成 [`SessionSight`] 交给 [`WatchJudge::observe`]。
//!
//! 五种事件：跑完了、出错了、断了、在等你、疑似卡住。去重记在 [`WatchJudge`] 里（只在
//! 内存，重启清空）：同一轮结束、同一个错误、同一次断开、同一张卡（按开始等的时间）、同一段
//! 安静（同一条连接上同一个 `last_progress_at`）只报一次。用户自己停下的一轮不算事件。

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};

use crate::acp::awaiting::{AwaitingReason, ConversationAwaiting};

use super::dispatch_answer::DispatchSettings;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration as StdDuration;

use async_trait::async_trait;

use crate::acp::manager::ConnectionManager;
use crate::db::service::{conversation_service, dispatch_watch_service};
use crate::db::AppDatabase;

use super::dispatch_board::{self, LongStep};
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
    /// 正在跑的这一轮什么时候开始的。智能体自己接着跑的一轮没有 prompt，按它开始说话的时间。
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
    /// 刚结束的那一轮没跑成的原因（额度用完、服务报错这类，不写 `last_error`）。
    pub failure: Option<String>,
    /// 最近结束的那一轮是被停下的（用户点了停止，或者调度员自己打断的）。
    pub stopped: bool,
    /// 上一轮没跑完就断了，到现在也没接上。
    pub lost: Option<LostTurn>,
    /// 正在跑的那个操作跑了很久。
    pub long_step: Option<LongStep>,
}

/// 一轮跑到一半断了。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LostTurn {
    pub at: DateTime<Utc>,
    /// 服务重启打断的；不是的话，是智能体的进程没了、连接断了。
    pub by_restart: bool,
    /// 断开时报的原因，已经打过码。
    pub reason: Option<String>,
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

/// 这一次该看谁：名单（带「调度」标签、还没移出的）和调度员文件夹里的对话。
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
    Errored {
        error_excerpt: String,
        /// 这一轮是因为它没跑成的（[`SessionSight::failure`]）：那一轮结束的时间。
        turn_ended_at: Option<DateTime<Utc>>,
    },
    /// 跑到一半断了，没有自己接上。
    Lost(LostTurn),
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

impl WatchEventKind {
    /// 看到以后攒多久再说：等着人处理的很快就说，跑完的多攒一会儿，几件并成一条。
    fn window_secs(&self) -> i64 {
        match self {
            Self::AwaitingUser { .. } | Self::Errored { .. } | Self::SuspectedStall { .. } => {
                WATCH_URGENT_SECS
            }
            Self::Lost(lost) if lost.by_restart => WATCH_RESTART_SECS,
            Self::Lost(_) => WATCH_URGENT_SECS,
            Self::TurnFinished { .. } | Self::QueuedDropped { .. } => WATCH_FINISHED_SECS,
        }
    }

    /// 不急的：受 [`WATCH_FINISHED_GAP_SECS`] 管。
    fn can_wait(&self) -> bool {
        matches!(self, Self::TurnFinished { .. } | Self::QueuedDropped { .. })
    }

    /// 还没说出去的这件事，现在还成不成立：用户已经答了、又有动静了、又接上了的不用再说。
    /// 跑完、出错、没发出去是已经发生的事，一直成立。
    fn still_holds(&self, sight: &SessionSight) -> bool {
        match self {
            Self::AwaitingUser { since, .. } => {
                sight.awaiting.as_ref().is_some_and(|a| a.since == *since)
            }
            Self::SuspectedStall {
                last_progress_at, ..
            } => sight.running && sight.last_progress_at == Some(*last_progress_at),
            Self::Lost(lost) => sight.lost.as_ref().is_some_and(|l| l.at == lost.at),
            Self::TurnFinished { .. } | Self::Errored { .. } | Self::QueuedDropped { .. } => true,
        }
    }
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
    Lost(DateTime<Utc>),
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
            // 调度员等过这个会话的话，它知道的是「那一轮结束了」。
            WatchEventKind::Errored {
                turn_ended_at: Some(ended_at),
                ..
            } => WatchFact::TurnEnded(*ended_at),
            WatchEventKind::Errored { error_excerpt, .. } => {
                WatchFact::Error(error_excerpt.clone())
            }
            WatchEventKind::Lost(lost) => WatchFact::Lost(lost.at),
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
            WatchEventKind::Errored { error_excerpt, .. } => {
                format!("出错了：「{}」", error_excerpt.trim())
            }
            WatchEventKind::Lost(lost) if lost.by_restart => {
                "断了：服务重启打断了这一轮，没跑完，也没有自己接上".to_string()
            }
            WatchEventKind::Lost(lost) => {
                let what = "断了：这一轮没跑完，智能体的连接断了";
                match lost.reason.as_deref().map(str::trim) {
                    Some(reason) if !reason.is_empty() => {
                        format!("{what}：「{}」", excerpt(reason))
                    }
                    _ => what.to_string(),
                }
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
    /// 最近一次看到的断开。
    lost_at: Option<DateTime<Utc>>,
    /// 这一轮已经报过出错：接着连接也断了时不用再说一遍。重新跑起来就清掉。
    failed: bool,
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
    let first_sight = prev.is_none();
    let first_sight_running = first_sight && sight.running;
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
                turn_ended_at: None,
            });
        }
    }
    next.error = error.clone();

    // 跑完了：`turn_ended_at` 变新，而且这一轮没出错（出错的由上面报）、不是被停下的（停它的
    // 人自己知道，不用说）。
    if let Some(ended_at) = sight.turn_ended_at {
        let newer = prev.turn_ended_at.is_none_or(|before| ended_at > before);
        if !newer || error.is_some() || first_sight_running || sight.stopped {
            // 报过了、由上面的错误报、是上一轮的、或者是被停下的。
        } else if let Some(failure) = &sight.failure {
            events.push(WatchEventKind::Errored {
                error_excerpt: excerpt(failure),
                turn_ended_at: Some(ended_at),
            });
        } else {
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

    // 断了：同一次只报一次。第一次看到的会话，早就断了的不翻旧账。
    next.failed = !sight.running
        && (prev.failed
            || events
                .iter()
                .any(|e| matches!(e, WatchEventKind::Errored { .. })));
    if let Some(lost) = &sight.lost {
        let old = if first_sight {
            now - lost.at >= chrono::Duration::seconds(WATCH_LOST_RECENT_SECS)
        } else {
            prev.lost_at.is_some_and(|at| at >= lost.at)
        };
        if !old && !next.failed {
            events.push(WatchEventKind::Lost(lost.clone()));
        }
    }
    next.lost_at = sight.lost.as_ref().map(|l| l.at).max(prev.lost_at);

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
    /// 正在跑的那个操作跑了很久：（是什么，多少分钟）。
    pub long_step: Option<(Option<String>, i64)>,
    /// 上一轮结束的时间：后台任务是哪一轮留下的。
    pub turn_ended_at: Option<DateTime<Utc>>,
    /// #1993：用户 [`DIRECT_USER_HOLD`] 之内亲自在这个会话里说过话。
    pub user_took_over: bool,
}

impl HeartbeatEntry {
    pub fn describe(&self) -> String {
        let state = match self.state {
            HeartbeatState::Running => "在跑",
            HeartbeatState::Background => "这一轮跑完了，后台任务还在跑",
            HeartbeatState::AwaitingUser => "在等你",
        };
        let mut text = state.to_string();
        if let Some(quiet) = self.quiet_minutes {
            text.push_str(&format!("，离上一次进展 {quiet} 分钟"));
        }
        if let Some(turn) = self.turn_minutes {
            text.push_str(&format!("，这一轮跑了 {turn} 分钟"));
        }
        if let Some((label, minutes)) = &self.long_step {
            if let Some(label) = label {
                text.push_str(&format!("，正在做「{label}」"));
            }
            text.push_str(&format!("，这一步已经 {minutes} 分钟"));
        }
        if self.user_took_over {
            text.push_str("，用户亲自接手中");
        }
        text
    }
}

impl HeartbeatEntry {
    /// 这一轮跑满了 [`WATCH_LONG_TURN_MINUTES`]。
    fn long_turn(&self) -> bool {
        self.state == HeartbeatState::Running
            && self
                .turn_minutes
                .is_some_and(|m| m >= WATCH_LONG_TURN_MINUTES)
    }
}

/// 说过「只剩后台任务」的：（会话，那批后台任务是哪一轮留下的）。
type BackgroundTold = HashSet<(i32, Option<DateTime<Utc>>)>;

/// 汇总的内容。只有两种情况要叫醒调度员，别的时候是 `None`：
///
/// - 有会话这一轮跑满了 [`WATCH_LONG_TURN_MINUTES`]；
/// - 没有会话在跑、只剩后台任务，这样已经满一个汇总间隔。同一批后台任务（`told`）只说一次。
///
/// 列出跑了很久的、剩着后台任务的和在等你的，按编号；刚跑起来的页面上看得见，不列。总开关
/// 关着、汇总间隔为 0 时是 `None`。隔多久汇总一次由巡检任务管。
fn heartbeat_entries(
    roster: &WatchRoster,
    sights: &[SessionSight],
    now: DateTime<Utc>,
    settings: &DispatchSettings,
    told: &BackgroundTold,
) -> Option<Vec<HeartbeatEntry>> {
    if !settings.watch_enabled || settings.watch_heartbeat_minutes == 0 {
        return None;
    }
    let minutes_since = |at: DateTime<Utc>| (now - at).num_minutes().max(0);
    let mut seen = HashSet::new();
    let watched: Vec<&SessionSight> = sights
        .iter()
        .filter(|s| roster.includes(s.conversation_id) && seen.insert(s.conversation_id))
        .collect();
    let mut entries: Vec<HeartbeatEntry> = watched
        .iter()
        .filter_map(|s| {
            // 在等你的会话连接上这一轮也没结束（`running` 为真），但不算在跑。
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
                quiet_minutes: s.last_progress_at.map(minutes_since),
                turn_minutes: s
                    .prompt_started_at
                    .filter(|_| s.running || s.awaiting.is_some())
                    .map(minutes_since),
                long_step: s
                    .long_step
                    .as_ref()
                    .filter(|_| state == HeartbeatState::Running)
                    .map(|step| (step.label.clone(), minutes_since(step.since))),
                turn_ended_at: s.turn_ended_at,
                user_took_over: s.direct_user_note(now).is_some(),
            })
        })
        .collect();
    let running = entries.iter().any(|e| e.state == HeartbeatState::Running);
    let new_background = entries.iter().any(|e| {
        e.state == HeartbeatState::Background
            && !told.contains(&(e.conversation_id, e.turn_ended_at))
    });
    // 从最后一个会话停下来算起，只剩后台任务多久了。
    let settled_minutes = watched
        .iter()
        .filter_map(|s| s.turn_ended_at)
        .max()
        .map_or(i64::MAX, minutes_since);
    let only_background = !running
        && new_background
        && settled_minutes >= i64::from(settings.watch_heartbeat_minutes);
    if !only_background && !entries.iter().any(HeartbeatEntry::long_turn) {
        return None;
    }
    entries.retain(|e| e.state != HeartbeatState::Running || e.long_turn());
    entries.sort_by_key(|e| e.conversation_id);
    Some(entries)
}

// -------- 巡检任务（#1910 第 3 行） ------------------------------------------

/// 等着人处理的事（在等你、出错、断了、疑似卡住）看到以后攒这么久就发，这时攒着的别的事
/// 一起带上（服务重启打断的除外，见 [`WATCH_RESTART_SECS`]）。
pub const WATCH_URGENT_SECS: i64 = 10;
/// 跑完的（和没发出去的排队消息）攒这么久，几件并成一条。
pub const WATCH_FINISHED_SECS: i64 = 30;
/// 攒着的全是跑完的时，离上一条巡检消息至少隔这么久：三十个会话陆续跑完，不至于叫醒调度员
/// 三十次。第一个跑完的不受影响。
pub const WATCH_FINISHED_GAP_SECS: i64 = 180;
/// 服务重启打断的等这么久再说：计划内的重启会自己一个个接上，接上了就不用说。没等满之前，
/// 别的事到点了也不把它带出来。
pub const WATCH_RESTART_SECS: i64 = 180;
/// 第一次看到的会话（刚进名单、服务刚起来），这么久以前断的不再提。
const WATCH_LOST_RECENT_SECS: i64 = 600;
/// 一轮跑满这么多分钟才进汇总。
pub const WATCH_LONG_TURN_MINUTES: i64 = 60;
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
    "按内置规矩处理，看清楚再向用户汇报。每件事说四样：做成了什么、凭什么这么说、还差什么、要用户做什么，带会话链接。跑完的先把结果告诉用户再移出名单，只说「已移出」不算汇报；等人回答的把原话转告用户；没有新消息就不发言，画面上看得见的（谁在跑、第几步）不复述；插话、打断、代答照旧要用户授权。";
/// 汇总那一段的标题。
pub const WATCH_HEARTBEAT_HEADER: &str = "汇总（一轮跑了一小时以上的、只剩后台任务的）：";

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

impl ManagerWatchEyes {
    /// 停在「本轮未完成」的会话里，哪些是跑到一半断的。用户自己停下的不算；又跑起来的，
    /// 状态已经不是「本轮未完成」了。
    async fn lost_turns(
        &self,
        rows: &[crate::models::DbConversationSummary],
    ) -> HashMap<i32, LostTurn> {
        use dispatch_watch_service::{last_results, LastResultKind};
        let mut out = HashMap::new();
        let mut ended = Vec::new();
        for row in rows.iter().filter(|r| r.status == "cancelled") {
            match row.interrupted_at {
                Some(at) => {
                    let lost = LostTurn {
                        at,
                        by_restart: true,
                        reason: None,
                    };
                    out.insert(row.id, lost);
                }
                None => ended.push(row.id),
            }
        }
        if ended.is_empty() {
            return out;
        }
        match last_results(&self.db.conn, &ended).await {
            Ok(last) => out.extend(
                last.into_iter()
                    .filter(|(_, last)| last.kind == LastResultKind::Lost)
                    .map(|(id, last)| {
                        let lost = LostTurn {
                            at: last.at,
                            by_restart: false,
                            reason: last.text,
                        };
                        (id, lost)
                    }),
            ),
            Err(e) => tracing::warn!("[dispatch-watch] read the last results: {e}"),
        }
        out
    }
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
        let mut lost = self.lost_turns(&rows).await;
        let now = Utc::now();
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let mut sight = SessionSight {
                conversation_id: row.id,
                title: row.title.as_deref().unwrap_or_default().trim().to_string(),
                awaiting: row.awaiting.clone(),
                background: live.background.contains(&row.id),
                lost: lost.remove(&row.id),
                ..Default::default()
            };
            let read = self
                .manager
                .read_newest_for_conversation(row.id, |s| {
                    let mut read = read_connection(s);
                    read.prompt_started_at = read
                        .prompt_started_at
                        .or_else(|| s.live_message.as_ref().map(|m| m.started_at));
                    let failure = dispatch_board::failed_turn(s);
                    let stopped = dispatch_board::stopped_turn(s);
                    (read, failure, stopped, dispatch_board::long_step(s, now))
                })
                .await;
            if let Some((conn_id, (read, failure, stopped, long_step))) = read {
                if read.running {
                    sight.lost = None;
                    sight.long_step = long_step;
                } else {
                    // 收场了才算这一轮没跑成。
                    sight.failure = failure;
                }
                sight.stopped = stopped;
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

/// 待发的一件事和看到它的时间。
struct Pending {
    since: DateTime<Utc>,
    event: WatchEvent,
}

impl Pending {
    fn window_over(&self) -> DateTime<Utc> {
        self.since + chrono::Duration::seconds(self.event.kind.window_secs())
    }

    /// 服务重启打断的、还在给它时间自己接上：这一次不发。
    fn held_back(&self, now: DateTime<Utc>) -> bool {
        matches!(&self.event.kind, WatchEventKind::Lost(lost) if lost.by_restart)
            && now < self.window_over()
    }
}

/// 巡检自己攒着的东西：判断的记忆、待发的事和汇总。只在内存，重启清空（说过哪一次「断了」
/// 另外记在库里，见 [`DispatchWatch::drop_told_breaks`]）。
struct WatchState {
    judge: WatchJudge,
    pending: Vec<Pending>,
    /// 待发的汇总。每次看都按现在的样子重写，没什么要说了就没有。
    heartbeat: Option<Vec<HeartbeatEntry>>,
    /// 上一次发汇总的时间；启动时是启动的时间。
    last_heartbeat_at: DateTime<Utc>,
    background_told: BackgroundTold,
    /// 上一次叫醒调度员的时间。
    last_sent_at: Option<DateTime<Utc>>,
    /// 到这个时间再看一次（合并窗口到点、调度员一轮结束满 10 秒）。
    retry_at: Option<DateTime<Utc>>,
    /// 上一次发送失败（不是忙），这之前不再试。
    blocked_until: Option<DateTime<Utc>>,
}

impl WatchState {
    /// 攒着的什么时候该发：最早到点的那件到点就发，别的一起带上（[`Pending::held_back`] 的
    /// 留下）。汇总不等。
    fn due(&self, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        if self.heartbeat.is_some() {
            return Some(now);
        }
        let gap_over = self
            .last_sent_at
            .map(|at| at + chrono::Duration::seconds(WATCH_FINISHED_GAP_SECS));
        self.pending
            .iter()
            .map(|p| {
                let due = p.window_over();
                match gap_over {
                    Some(gap_over) if p.event.kind.can_wait() => due.max(gap_over),
                    _ => due,
                }
            })
            .min()
    }
}

/// 调度员巡检：盯着名单（带「调度」标签、还没移出的）里的会话，有事或到了汇总的时候往调度员当前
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
                heartbeat: None,
                last_heartbeat_at: started,
                background_told: HashSet::new(),
                last_sent_at: None,
                retry_at: None,
                blocked_until: None,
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

    /// 这一次的名单（`watched_session_ids`），和调度员文件夹里的全部对话（不报）。
    /// 每次从数据库查：移出名单、用户在侧栏去掉标签，下一次看就不盯了。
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
        let state = self.state.lock().await;
        state.pending.iter().map(|p| p.event.clone()).collect()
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
        let mut state = self.state.lock().await;
        let mut events = state.judge.observe(&roster, &sights, now, &settings, false);
        self.drop_told_breaks(&mut events).await;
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
            state.heartbeat = None;
            state.last_heartbeat_at = now;
            state.retry_at = None;
            return;
        }
        for event in events {
            let fact = event.fact();
            let already = state.pending.iter().any(|p| {
                p.event.conversation_id == event.conversation_id && p.event.fact() == fact
            });
            if !already {
                state.pending.push(Pending { since: now, event });
            }
        }
        // 离开名单的会话（用户去掉了标签）不再报；攒着的这会儿已经不成立的也去掉。
        state.pending.retain(|p| {
            let id = p.event.conversation_id;
            roster.includes(id)
                && sights
                    .iter()
                    .find(|s| s.conversation_id == id)
                    .is_none_or(|s| p.event.kind.still_holds(s))
        });
        // 汇总：离上一次发汇总满一个间隔、又有要说的才有。
        state.background_told.retain(|(id, _)| roster.includes(*id));
        if settings.watch_heartbeat_minutes == 0 {
            state.last_heartbeat_at = now;
        }
        let interval = chrono::Duration::minutes(i64::from(settings.watch_heartbeat_minutes));
        state.heartbeat = if now - state.last_heartbeat_at >= interval {
            heartbeat_entries(&roster, &sights, now, &settings, &state.background_told)
        } else {
            None
        };
        self.flush(&mut state, now).await;
    }

    /// 去掉说过的「断了」：去重只在内存，服务重启以后要靠库里记着的认。读不到就当没说过，宁可
    /// 多说一遍。
    async fn drop_told_breaks(&self, events: &mut Vec<WatchEvent>) {
        let mut told = HashSet::new();
        for event in events.iter() {
            let WatchEventKind::Lost(lost) = &event.kind else {
                continue;
            };
            let id = event.conversation_id;
            match dispatch_watch_service::told_lost(&self.db.conn, id).await {
                Ok(Some(at)) if at >= lost.at => {
                    told.insert(id);
                }
                Ok(_) => {}
                Err(e) => tracing::warn!("[dispatch-watch] read what was told of {id}: {e}"),
            }
        }
        events.retain(|e| {
            !(matches!(e.kind, WatchEventKind::Lost(_)) && told.contains(&e.conversation_id))
        });
    }

    /// 能发就发：到点了（[`WatchState::due`]），调度员当前对话不在跑、不在等人、上一轮结束
    /// 满 10 秒。后端说忙就留着等下一次动静。
    async fn flush(&self, state: &mut WatchState, now: DateTime<Utc>) {
        state.retry_at = None;
        let Some(due) = state.due(now) else {
            return;
        };
        if let Some(until) = state.blocked_until.filter(|until| now < *until) {
            state.retry_at = Some(until);
            return;
        }
        if now < due {
            state.retry_at = Some(due);
            return;
        }
        // 调度员通过 `wait_sessions` 已经知道的，不再报。
        state.pending.retain(|p| {
            !self
                .sessions
                .dispatcher_knows(p.event.conversation_id, &p.event.fact())
        });
        let events: Vec<WatchEvent> = state
            .pending
            .iter()
            .filter(|p| !p.held_back(now))
            .map(|p| p.event.clone())
            .collect();
        if events.is_empty() && state.heartbeat.is_none() {
            state.retry_at = state.due(now);
            return;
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
        let text = compose_watch_message(&events, state.heartbeat.as_deref());
        match self.sessions.deliver(&row, &target, text).await {
            Ok(_) => {
                for event in &events {
                    let WatchEventKind::Lost(lost) = &event.kind else {
                        continue;
                    };
                    let id = event.conversation_id;
                    if let Err(e) =
                        dispatch_watch_service::keep_told_lost(&self.db.conn, id, lost.at).await
                    {
                        tracing::warn!("[dispatch-watch] keep what was told of {id}: {e}");
                    }
                }
                state.pending.retain(|p| p.held_back(now));
                state.last_sent_at = Some(now);
                if let Some(entries) = state.heartbeat.take() {
                    state.last_heartbeat_at = now;
                    // 有会话在跑时顺带列出来的后台任务不算说过：等只剩它们了还要说。
                    if entries.iter().all(|e| e.state != HeartbeatState::Running) {
                        let background = entries
                            .iter()
                            .filter(|e| e.state == HeartbeatState::Background)
                            .map(|e| (e.conversation_id, e.turn_ended_at));
                        state.background_told.extend(background);
                    }
                }
                state.blocked_until = None;
                state.retry_at = state.due(now);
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
/// 有汇总时接着汇总那一段，最后一行提醒按内置规矩处理。
pub fn compose_watch_message(
    events: &[WatchEvent],
    heartbeat: Option<&[HeartbeatEntry]>,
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

    /// 还没说过「只剩后台任务」时的汇总。
    fn heartbeat_entries(
        roster: &WatchRoster,
        sights: &[SessionSight],
        now: DateTime<Utc>,
        settings: &DispatchSettings,
    ) -> Option<Vec<HeartbeatEntry>> {
        super::heartbeat_entries(roster, sights, now, settings, &HashSet::new())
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
            WatchEventKind::Errored { error_excerpt, .. } => {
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
                error_excerpt: "另一个错误".to_string(),
                turn_ended_at: None,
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
        let r = roster(&[4, 5, 6, 7, 8], &[]);
        let now = t0() + mins(75);
        // 刚跑起来的：页面上看得见，不列。
        let mut fresh = running(4, now);
        fresh.prompt_started_at = Some(now - mins(59));
        let mut long = running(5, t0() + mins(60));
        long.long_step = Some(LongStep {
            label: Some("cargo test".to_string()),
            since: t0() + mins(63),
        });
        let mut bg = idle(6);
        bg.background = true;
        bg.turn_ended_at = Some(t0() + mins(20));
        let mut waiting = running(8, t0() + mins(40));
        waiting.awaiting = Some(ConversationAwaiting {
            reason: AwaitingReason::Permission,
            since: t0() + mins(40),
            via_child: false,
        });
        let entries = heartbeat_entries(
            &r,
            &[waiting, fresh, long, bg, idle(7), running(9, t0())],
            now,
            &settings(),
        )
        .unwrap();
        let entry = |id: i32, state| HeartbeatEntry {
            conversation_id: id,
            title: format!("会话{id}"),
            state,
            quiet_minutes: None,
            turn_minutes: None,
            long_step: None,
            turn_ended_at: None,
            user_took_over: false,
        };
        assert_eq!(
            entries,
            vec![
                HeartbeatEntry {
                    quiet_minutes: Some(15),
                    turn_minutes: Some(75),
                    long_step: Some((Some("cargo test".to_string()), 12)),
                    ..entry(5, HeartbeatState::Running)
                },
                HeartbeatEntry {
                    quiet_minutes: Some(75),
                    turn_ended_at: Some(t0() + mins(20)),
                    ..entry(6, HeartbeatState::Background)
                },
                HeartbeatEntry {
                    quiet_minutes: Some(35),
                    turn_minutes: Some(75),
                    ..entry(8, HeartbeatState::AwaitingUser)
                },
            ]
        );
        let text = entries[0].describe();
        assert!(text.contains("在跑") && text.contains("15 分钟") && text.contains("75 分钟"));
        assert!(
            text.contains("正在做「cargo test」，这一步已经 12 分钟"),
            "{text}"
        );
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
        // 这一轮满一小时才说，差一分钟都不说。
        let hour = t0() + mins(WATCH_LONG_TURN_MINUTES);
        assert!(heartbeat_entries(&r, &busy, hour - mins(1), &settings()).is_none());
        assert!(heartbeat_entries(&r, &busy, hour, &settings()).is_some());
        let no_heartbeat = DispatchSettings {
            watch_heartbeat_minutes: 0,
            ..settings()
        };
        assert!(heartbeat_entries(&r, &busy, hour, &no_heartbeat).is_none());
        let disabled = DispatchSettings {
            watch_enabled: false,
            ..settings()
        };
        assert!(heartbeat_entries(&r, &busy, hour, &disabled).is_none());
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
            t0() + mins(90),
            &settings()
        )
        .is_none());
        // 同时有一个真在跑的：照常汇总，在等你的那个也列出来。
        let entries = heartbeat_entries(
            &r,
            &[running(7, t0()), waiting],
            t0() + mins(90),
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
        let message = compose_watch_message(&events, None);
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
        let message = compose_watch_message(&[], Some(&entries));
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
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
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
        /// 看过几次。
        looks: AtomicUsize,
    }

    #[async_trait]
    impl WatchEyes for StubEyes {
        async fn sights(&self, ids: &[i32]) -> Vec<SessionSight> {
            self.looks.fetch_add(1, Ordering::SeqCst);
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

        /// 服务在 t0 + `s` 秒重启：巡检换一个新的，记忆清空，库还是原来那份。
        fn restart(&mut self, s: i64) {
            *self.clock.0.lock().unwrap() = t0() + secs(s);
            self.watch = Arc::new(DispatchWatch::new(
                AppDatabase {
                    conn: self.db.conn.clone(),
                },
                self.data.path().to_path_buf(),
                self.eyes.clone(),
                self.sessions.clone(),
                self.clock.clone(),
            ));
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

    /// 攒着跑完的时候来了急的：按急的那个时间，三件事合成一条发；没到点不发。消息有
    /// 「〔巡检〕」开头、每个会话的链接、结尾的规矩提醒。
    #[tokio::test]
    async fn an_urgent_event_takes_the_finished_ones_along() {
        let w = w().await;
        let (a, b, c) = (w.watched().await, w.watched().await, w.watched().await);
        let d = w.dispatcher().await;
        for id in [a, b, c] {
            w.see(running(id, t0()));
        }
        w.at(0).await;
        w.see(finished(a, t0() + secs(10)));
        w.at(10).await;
        let mut broken = running(b, t0() + secs(20));
        broken.running = false;
        broken.last_error = Some("连接断开了".to_string());
        w.see(broken);
        w.at(20).await;
        let mut asking = running(c, t0() + secs(25));
        asking.awaiting = Some(crate::acp::awaiting::ConversationAwaiting {
            reason: crate::acp::awaiting::AwaitingReason::Question,
            since: t0() + secs(25),
            via_child: false,
        });
        w.see(asking);
        w.at(25).await;
        w.at(29).await;
        assert!(w.driver.sends().is_empty(), "the window is still open");
        w.at(30).await;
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

    fn asking(id: i32, since: DateTime<Utc>) -> SessionSight {
        SessionSight {
            awaiting: Some(crate::acp::awaiting::ConversationAwaiting {
                reason: crate::acp::awaiting::AwaitingReason::Question,
                since,
                via_child: false,
            }),
            ..running(id, since)
        }
    }

    /// 跑到一半断了的会话：连接已经没了。
    fn lost(id: i32, at: DateTime<Utc>, by_restart: bool) -> SessionSight {
        SessionSight {
            conversation_id: id,
            title: format!("任务{id}"),
            lost: Some(LostTurn {
                at,
                by_restart,
                reason: (!by_restart).then(|| "进程退出了".to_string()),
            }),
            ..Default::default()
        }
    }

    /// 从 `from` 秒到 `to` 秒每 `step` 秒看一次；调度员收到巡检以后跑 20 秒结束。返回这段
    /// 时间里它被叫醒的时刻。
    async fn run_clock(w: &W, d: i32, from: i64, to: i64, step: usize) -> Vec<i64> {
        let mut woken: Vec<i64> = Vec::new();
        for s in (from..=to).step_by(step) {
            if woken.last().is_some_and(|at| s >= at + 20) && w.driver.now(d).await.running {
                w.driver.set(d, |n| {
                    n.running = false;
                    n.turn_ended_at = Some(t0() + secs(s));
                });
            }
            let before = w.driver.sends().len();
            w.at(s).await;
            if w.driver.sends().len() > before {
                woken.push(s);
            }
        }
        woken
    }

    /// 在等你、出错、断了、疑似卡住：看到以后 10 秒发，早一秒都不发；跑完的攒 30 秒。
    #[tokio::test]
    async fn urgent_events_wait_ten_seconds_and_finished_ones_thirty() {
        let seen_at = 20 * 60;
        let at = t0() + secs(seen_at);
        let failed = move |id| SessionSight {
            failure: Some("You've hit your limit".to_string()),
            ..finished(id, at)
        };
        type Sight = Box<dyn Fn(i32) -> SessionSight>;
        let cases: Vec<(&str, Sight, i64)> = vec![
            ("在等你", Box::new(move |id| asking(id, at)), 10),
            ("出错了", Box::new(failed), 10),
            ("断了", Box::new(move |id| lost(id, at, false)), 10),
            ("疑似卡住", Box::new(|id| running(id, t0())), 10),
            ("这一轮跑完了", Box::new(move |id| finished(id, at)), 30),
        ];
        for (what, sight, wait) in cases {
            let w = w().await;
            let s = w.watched().await;
            w.dispatcher().await;
            w.see(running(s, t0()));
            w.at(0).await;
            w.see(sight(s));
            w.at(seen_at).await;
            assert_eq!(w.watch.retry_at().await, Some(at + secs(wait)), "{what}");
            w.at(seen_at + wait - 1).await;
            assert!(w.driver.sends().is_empty(), "{what} went out too early");
            w.at(seen_at + wait).await;
            let sends = w.driver.sends();
            assert_eq!(sends.len(), 1, "{what} {sends:?}");
            assert!(sends[0].contains(what), "{what}: {}", sends[0]);
        }
    }

    /// 三十个会话一分钟跑完一个：第一个 30 秒就报，后面的几件并一条，离上一条至少隔 3 分钟，
    /// 不叫醒三十次；每个都报到，最晚的也不超过 3 分钟。来了急的不受这条限制。
    #[tokio::test]
    async fn thirty_sessions_finishing_in_turn_do_not_wake_it_thirty_times() {
        let w = w().await;
        let d = w.dispatcher().await;
        w.settings(DispatchSettingsPatch {
            watch_stall_minutes: Some(0),
            ..Default::default()
        })
        .await;
        let mut ids = Vec::new();
        for _ in 0..30 {
            let id = w.watched().await;
            w.see(running(id, t0()));
            ids.push(id);
        }
        w.at(0).await;
        let mut woken = Vec::new();
        for (i, id) in (1..).zip(&ids) {
            w.see(finished(*id, t0() + secs(i * 60)));
            woken.extend(run_clock(&w, d, i * 60, i * 60 + 55, 5).await);
        }
        woken.extend(run_clock(&w, d, 31 * 60, 40 * 60, 5).await);
        assert_eq!(woken[0], 90, "the first one is not held back");
        assert!(woken.len() <= 11, "{} wakes: {woken:?}", woken.len());
        assert!(
            woken
                .windows(2)
                .all(|p| p[1] - p[0] >= WATCH_FINISHED_GAP_SECS),
            "{woken:?}"
        );
        let sends = w.driver.sends();
        for (i, id) in (1..).zip(&ids) {
            let link = format!("{}：", session_link(*id));
            let told: Vec<i64> = sends
                .iter()
                .zip(&woken)
                .filter(|(text, _)| text.contains(&link))
                .map(|(_, at)| *at)
                .collect();
            assert_eq!(told.len(), 1, "session {id}: {told:?}");
            assert!(told[0] - i * 60 <= WATCH_FINISHED_GAP_SECS, "session {id}");
        }

        // 刚叫醒过，来了一个在等你的：10 秒照发，不等 3 分钟。
        let (a, b) = (ids[0], ids[1]);
        let start = 60 * 60;
        w.see(finished(a, t0() + secs(start)));
        let first = run_clock(&w, d, start, start + 60, 5).await;
        assert_eq!(first, vec![start + 30]);
        w.see(asking(b, t0() + secs(start + 65)));
        let next = run_clock(&w, d, start + 65, start + 120, 5).await;
        assert_eq!(next, vec![start + 75]);
    }

    /// 还没说出去，用户已经答了、它又有动静了、又接上了：不说了。
    #[tokio::test]
    async fn what_settled_before_it_was_told_is_dropped() {
        let seen_at = 20 * 60;
        let at = t0() + secs(seen_at);
        for (what, sight) in [
            ("asked", asking(0, at)),
            ("stalled", running(0, t0())),
            ("lost", lost(0, at, false)),
        ] {
            let w = w().await;
            let s = w.watched().await;
            w.dispatcher().await;
            w.see(running(s, t0() + secs(60)));
            w.at(60).await;
            w.see(SessionSight {
                conversation_id: s,
                ..sight
            });
            w.at(seen_at).await;
            assert_eq!(w.watch.pending_events().await.len(), 1, "{what}");
            w.see(running(s, at + secs(5)));
            w.at(seen_at + 5).await;
            assert!(w.watch.pending_events().await.is_empty(), "{what}");
            w.at(seen_at + 60).await;
            assert!(w.driver.sends().is_empty(), "{what}");
        }
    }

    /// 额度用完这类没跑成的一轮报「出错了」，不报「跑完了」，一轮只报一次；下一轮又没跑成，
    /// 原因一样也照报。调度员等过那一轮的不再报。
    #[tokio::test]
    async fn a_turn_that_failed_is_an_error_not_a_finish() {
        let w = w().await;
        let s = w.watched().await;
        let d = w.dispatcher().await;
        let failed = |ended: i64| SessionSight {
            failure: Some("You've hit your limit · resets 5pm".to_string()),
            ..finished(s, t0() + secs(ended))
        };
        w.see(running(s, t0()));
        w.at(0).await;
        w.see(failed(10));
        assert_eq!(run_clock(&w, d, 10, 600, 5).await, vec![20]);
        let text = w.driver.sends()[0].clone();
        assert!(text.contains("出错了：「You've hit your limit"), "{text}");
        assert!(!text.contains("这一轮跑完了"), "{text}");

        w.see(running(s, t0() + secs(605)));
        w.at(605).await;
        w.see(failed(610));
        assert_eq!(run_clock(&w, d, 610, 700, 5).await, vec![620]);

        w.see(running(s, t0() + secs(705)));
        w.at(705).await;
        w.see(failed(710));
        w.at(710).await;
        w.driver
            .set(s, |n| n.turn_ended_at = Some(t0() + secs(710)));
        w.sessions.wait_sessions(&[s], Some(0), &[]).await.unwrap();
        assert!(run_clock(&w, d, 715, 1200, 5).await.is_empty());
    }

    /// 断了只报一次：先报了出错的不再报断了；重启以后不把老的再报一遍。服务重启打断的多等
    /// 一会儿，自己接上了就不报。
    #[tokio::test]
    async fn a_lost_turn_is_reported_once() {
        let w = w().await;
        let (s, broken) = (w.watched().await, w.watched().await);
        let d = w.dispatcher().await;
        w.see(running(s, t0()));
        w.see(running(broken, t0()));
        w.at(0).await;
        w.see(lost(s, t0() + secs(10), false));
        assert_eq!(run_clock(&w, d, 10, 900, 5).await, vec![20]);
        let text = w.driver.sends()[0].clone();
        assert!(
            text.contains("断了：这一轮没跑完，智能体的连接断了：「进程退出了」"),
            "{text}"
        );

        w.see(SessionSight {
            errored: true,
            running: false,
            ..running(broken, t0() + secs(900))
        });
        w.at(905).await;
        w.see(lost(broken, t0() + secs(906), false));
        assert_eq!(run_clock(&w, d, 910, 1800, 5).await, vec![915]);
        assert!(!w.driver.sends()[1].contains("断了"));

        // 重启（新的巡检实例），两个都还停在那里：早就断了的不提。
        let restart = |at: i64| {
            *w.clock.0.lock().unwrap() = t0() + secs(at);
            DispatchWatch::new(
                AppDatabase {
                    conn: w.db.conn.clone(),
                },
                w.data.path().to_path_buf(),
                w.eyes.clone(),
                w.sessions.clone(),
                w.clock.clone(),
            )
        };
        let again = restart(1800);
        again.look().await;
        assert!(again.pending_events().await.is_empty());

        // 这次重启打断了两个：一个很快接上了，一个没有。
        w.see(lost(s, t0() + secs(1990), true));
        w.see(lost(broken, t0() + secs(1990), true));
        let again = restart(2000);
        again.look().await;
        assert_eq!(again.pending_events().await.len(), 2);
        w.see(running(s, t0() + secs(2060)));
        *w.clock.0.lock().unwrap() = t0() + secs(2000 + WATCH_RESTART_SECS - 1);
        again.look().await;
        assert_eq!(w.driver.sends().len(), 2, "still giving it time");
        *w.clock.0.lock().unwrap() = t0() + secs(2000 + WATCH_RESTART_SECS);
        again.look().await;
        let sends = w.driver.sends();
        assert_eq!(sends.len(), 3);
        assert!(sends[2].contains("断了：服务重启打断了这一轮"));
        assert!(sends[2].contains(&session_link(broken)));
        assert!(!sends[2].contains(&session_link(s)));
    }

    /// 服务重启打断的自己等满 3 分钟：先到点的（跑完的、在等你的）不把它带出来，其间自己接上
    /// 的一声不响。急的照旧把攒着的跑完一起带上。
    #[tokio::test]
    async fn a_restart_break_waits_out_its_own_three_minutes() {
        let w = w().await;
        let d = w.dispatcher().await;
        let (stuck, back) = (w.watched().await, w.watched().await);
        let (done, later, asks) = (w.watched().await, w.watched().await, w.watched().await);
        for id in [stuck, back] {
            w.see(lost(id, t0() - secs(5), true));
        }
        for id in [done, later, asks] {
            w.see(running(id, t0()));
        }
        w.at(0).await;
        assert_eq!(w.watch.pending_events().await.len(), 2);

        w.see(finished(done, t0() + secs(5)));
        assert_eq!(run_clock(&w, d, 5, 60, 5).await, vec![35]);
        let first = w.driver.sends()[0].clone();
        assert!(first.contains(&session_link(done)), "{first}");
        assert!(!first.contains("断了"), "{first}");

        w.see(finished(later, t0() + secs(65)));
        w.at(65).await;
        w.see(asking(asks, t0() + secs(70)));
        assert_eq!(run_clock(&w, d, 70, 120, 5).await, vec![80]);
        let second = w.driver.sends()[1].clone();
        assert!(second.contains(&session_link(asks)), "{second}");
        assert!(second.contains(&session_link(later)), "{second}");
        assert!(!second.contains("断了"), "{second}");
        assert_eq!(w.watch.retry_at().await, Some(t0() + secs(180)));

        w.see(running(back, t0() + secs(125)));
        assert_eq!(run_clock(&w, d, 125, 900, 5).await, vec![180]);
        let third = w.driver.sends()[2].clone();
        assert!(third.contains("断了：服务重启打断了这一轮"), "{third}");
        assert!(third.contains(&session_link(stuck)), "{third}");
        assert!(!third.contains(&session_link(back)), "{third}");
    }

    /// 汇总到点了，也不把还在等 3 分钟的带出来。
    #[tokio::test]
    async fn a_summary_does_not_bring_a_restart_break_along() {
        let w = w().await;
        let d = w.dispatcher().await;
        w.settings(DispatchSettingsPatch {
            watch_stall_minutes: Some(0),
            ..Default::default()
        })
        .await;
        let (busy, cut) = (w.watched().await, w.watched().await);
        w.see(running(busy, t0()));
        w.at(0).await;
        w.see(lost(cut, t0() + secs(3590), true));
        assert_eq!(
            run_clock(&w, d, 3590, 3900, 10).await,
            vec![3600, 3590 + WATCH_RESTART_SECS]
        );
        let sends = w.driver.sends();
        assert!(sends[0].contains(WATCH_HEARTBEAT_HEADER), "{}", sends[0]);
        assert!(!sends[0].contains(&session_link(cut)), "{}", sends[0]);
        assert!(sends[1].contains(&session_link(cut)), "{}", sends[1]);
    }

    /// 说过的「断了」记在库里：重启以后不再说一遍，智能体断的、服务重启打断的都一样。重启前
    /// 没来得及说的照说；说过的又跑起来、又断了，也照说。
    #[tokio::test]
    async fn a_told_break_is_not_told_again_after_a_restart() {
        let mut w = w().await;
        let d = w.dispatcher().await;
        let (killed, cut, untold) = (w.watched().await, w.watched().await, w.watched().await);
        w.see(lost(killed, t0(), false));
        w.see(lost(cut, t0(), true));
        assert_eq!(run_clock(&w, d, 0, 240, 5).await, vec![10, 180]);
        w.see(lost(untold, t0() + secs(240), false));
        w.at(245).await;
        assert_eq!(w.watch.pending_events().await.len(), 1);

        w.restart(248);
        assert_eq!(run_clock(&w, d, 250, 500, 5).await, vec![260]);
        let text = w.driver.sends()[2].clone();
        assert!(text.contains(&session_link(untold)), "{text}");
        assert!(!text.contains(&session_link(killed)), "{text}");
        assert!(!text.contains(&session_link(cut)), "{text}");

        w.see(running(killed, t0() + secs(505)));
        w.at(505).await;
        w.see(lost(killed, t0() + secs(510), false));
        w.restart(512);
        assert_eq!(run_clock(&w, d, 515, 800, 5).await, vec![525]);
        let text = w.driver.sends()[3].clone();
        assert!(text.contains(&session_link(killed)), "{text}");
        assert!(!text.contains(&session_link(untold)), "{text}");
    }

    /// 用户自己停下的一轮不叫醒调度员，停下马上又发了一句的也不；停之前还没说出去的提问跟着
    /// 作废。下一轮跑完照常说。
    #[tokio::test]
    async fn a_turn_the_user_stopped_wakes_no_one() {
        let w = w().await;
        let d = w.dispatcher().await;
        let (a, b) = (w.watched().await, w.watched().await);
        for id in [a, b] {
            w.see(running(id, t0()));
        }
        w.at(0).await;
        w.see(asking(a, t0() + secs(60)));
        w.at(60).await;
        w.see(SessionSight {
            stopped: true,
            ..finished(a, t0() + secs(65))
        });
        w.see(SessionSight {
            stopped: true,
            turn_ended_at: Some(t0() + secs(65)),
            ..running(b, t0() + secs(66))
        });
        assert!(run_clock(&w, d, 65, 900, 5).await.is_empty());

        w.see(running(a, t0() + secs(905)));
        w.at(905).await;
        w.see(finished(a, t0() + secs(910)));
        assert_eq!(run_clock(&w, d, 910, 1000, 5).await, vec![940]);
        let text = w.driver.sends()[0].clone();
        assert!(text.contains(&session_link(a)), "{text}");
        assert!(!text.contains(&session_link(b)), "{text}");
    }

    /// 连着两小时没有新的事（一个跑完报过了、一个在等人也报过了、一个闲着、有的在跑但没到
    /// 一小时）：调度员一句都不说。
    #[tokio::test]
    async fn two_quiet_hours_say_nothing() {
        let w = w().await;
        let d = w.dispatcher().await;
        let _idle = w.watched().await;
        let (done, waiting, busy) = (w.watched().await, w.watched().await, w.watched().await);
        for id in [done, waiting, busy] {
            w.see(running(id, t0()));
        }
        w.at(0).await;
        w.see(finished(done, t0() + secs(5)));
        w.see(asking(waiting, t0() + secs(5)));
        assert_eq!(run_clock(&w, d, 5, 300, 5).await, vec![15]);

        // 每分钟看一次；在跑的那个每半小时换新的一轮。
        let mut woken = Vec::new();
        for half in 0..4 {
            let from = 300 + half * 1800;
            w.see(SessionSight {
                prompt_started_at: Some(t0() + secs(from)),
                last_progress_at: Some(t0() + secs(from + 1790)),
                ..running(busy, t0())
            });
            woken.extend(run_clock(&w, d, from, from + 1799, 60).await);
        }
        assert!(woken.is_empty(), "{woken:?}");
    }

    /// 只剩后台任务在跑：满一个间隔提醒一次，同一批不再提；又剩下新的一批再提一次。还有会话
    /// 在跑的时候不提。
    #[tokio::test]
    async fn only_background_left_is_told_once() {
        let w = w().await;
        let d = w.dispatcher().await;
        w.settings(DispatchSettingsPatch {
            watch_stall_minutes: Some(0),
            ..Default::default()
        })
        .await;
        let (bg, busy) = (w.watched().await, w.watched().await);
        let left = |ended: i64| SessionSight {
            background: true,
            ..finished(bg, t0() + secs(ended))
        };
        w.see(running(bg, t0()));
        w.see(running(busy, t0()));
        w.at(0).await;
        w.see(left(60));
        assert_eq!(run_clock(&w, d, 60, 1740, 30).await, vec![90]);
        w.see(finished(busy, t0() + secs(1800)));
        assert_eq!(run_clock(&w, d, 1800, 1890, 30).await, vec![1830]);
        // 最后一个会话 1800 秒停下，再过一小时才说。
        let woken = run_clock(&w, d, 1920, 6 * 3600, 60).await;
        assert_eq!(woken, vec![1800 + 3600]);
        let text = w.driver.sends()[2].clone();
        assert!(text.contains(WATCH_HEARTBEAT_HEADER), "{text}");
        assert!(text.contains(&session_link(bg)), "{text}");
        assert!(text.contains("后台任务还在跑"), "{text}");
        assert!(!text.contains(&session_link(busy)), "{text}");

        w.see(left(6 * 3600 + 60));
        let woken = run_clock(&w, d, 6 * 3600 + 60, 12 * 3600, 60).await;
        assert_eq!(woken.len(), 2, "its turn, then its background: {woken:?}");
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

        w.at(60 + WATCH_FINISHED_SECS).await;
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

    /// 完成标准 8：有会话一轮跑满一小时才发汇总（不等合并窗口），没有时不发。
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
        // 发出去的是这一刻的样子，不是攒的时候的。
        assert!(sends[0].contains("这一轮跑了 121 分钟"), "{}", sends[0]);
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
        // 跑完的攒 30 秒：约好 40 秒再看。
        assert_eq!(w.watch.retry_at().await, Some(t0() + secs(40)));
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

    /// 做完移出名单：「调度」标签还在（那一行不消失），它以后再跑完、再出错都不再叫醒
    /// 调度员；重启（新建一个巡检实例）也不会重新盯上。
    #[tokio::test]
    async fn a_session_taken_off_the_list_keeps_its_tag_and_stays_quiet() {
        let w = w().await;
        let s = w.watched().await;
        let d = w.dispatcher().await;
        crate::commands::dispatch_tools::watch_sessions_core(
            &w.db,
            &EventEmitter::Noop,
            d,
            &[],
            &[s],
            &[],
            &NoLive,
        )
        .await
        .unwrap();
        let row = crate::db::service::conversation_service::get_by_id(&w.db.conn, s)
            .await
            .unwrap();
        assert_eq!(row.tag_ids.len(), 1, "the dispatch tag stays");

        let restarted = DispatchWatch::new(
            AppDatabase {
                conn: w.db.conn.clone(),
            },
            w.data.path().to_path_buf(),
            w.eyes.clone(),
            w.sessions.clone(),
            w.clock.clone(),
        );
        assert!(!restarted.roster().await.unwrap().includes(s));

        w.see(running(s, t0()));
        w.at(0).await;
        w.see(finished(s, t0() + secs(10)));
        w.at(10).await;
        w.at(600).await;
        w.at(4000).await;
        assert!(w.driver.calls().is_empty(), "{:?}", w.driver.calls());
        assert!(w.watch.pending_events().await.is_empty());
    }

    /// `watch_sessions` 要的实时状态：这里只改名单，谁都没在跑。
    struct NoLive;

    #[async_trait]
    impl crate::acp::session_info::LiveSessionSource for NoLive {
        async fn snapshot(&self) -> LiveSnapshot {
            LiveSnapshot::default()
        }
    }

    impl crate::commands::dispatch_tools::WatchListSource for NoLive {}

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
        let eyes = w.eyes.clone();
        eventually("the first look", || {
            let looked = eyes.looks.load(Ordering::SeqCst) > 0;
            async move { looked }
        })
        .await;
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
                    turn_ended_at: None,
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
        let text = compose_watch_message(&events, None);
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 3, "{text}");
        assert!(lines[1].contains("会话 4「修 测试」 codeg://session/4"));
        assert!(lines[1].contains("出错了") && lines[1].contains("疑似卡住"));
    }
}
