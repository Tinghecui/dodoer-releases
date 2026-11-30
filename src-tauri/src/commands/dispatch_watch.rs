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

/// 事件里带的回复、错误最多这么多个字符。
pub const WATCH_EXCERPT_CHARS: usize = 200;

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
        /// 最后一段回复的前 [`WATCH_EXCERPT_CHARS`] 个字符。
        reply_excerpt: Option<String>,
    },
    /// 出现了新的错误。
    Errored { error_excerpt: String },
    /// 从不在等变成在等。
    AwaitingUser {
        reason: AwaitingReason,
        via_child: bool,
        since: DateTime<Utc>,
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
}

/// 去重用的「哪一件事」：调度员通过 `wait_sessions` 已经知道的事（第 3 行）也按它比。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum WatchFact {
    TurnEnded(DateTime<Utc>),
    Error(String),
    Awaiting(DateTime<Utc>),
    Stall(DateTime<Utc>),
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
        }
    }

    /// 消息里这件事的说明（中文，一小句）。疑似卡住一律写「疑似」。
    pub fn describe(&self) -> String {
        match &self.kind {
            WatchEventKind::TurnFinished { reply_excerpt, .. } => match reply_excerpt {
                Some(reply) if !reply.trim().is_empty() => {
                    format!("这一轮跑完了，最后的回复：「{}」", reply.trim())
                }
                _ => "这一轮跑完了".to_string(),
            },
            WatchEventKind::Errored { error_excerpt } => {
                format!("出错了：「{}」", error_excerpt.trim())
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
            events.push(WatchEventKind::TurnFinished {
                ended_at,
                reply_excerpt: sight
                    .last_reply
                    .as_deref()
                    .map(excerpt)
                    .filter(|r| !r.is_empty()),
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
            out.extend(events.into_iter().map(|kind| WatchEvent {
                conversation_id: id,
                title: sight.title.clone(),
                kind,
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

    /// 跑完了：`turn_ended_at` 变新、没出错，带最后一段回复的前 200 个字符；同一轮只报一次。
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
            } => {
                assert_eq!(*ended_at, t0() + mins(3));
                assert_eq!(reply_excerpt.as_ref().unwrap().chars().count(), 200);
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(events[0].conversation_id, 7);
        assert!(events[0].describe().contains("跑完了"));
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
                },
                HeartbeatEntry {
                    conversation_id: 6,
                    title: "会话6".to_string(),
                    state: HeartbeatState::Background,
                    quiet_minutes: Some(45),
                    turn_minutes: None,
                },
                HeartbeatEntry {
                    conversation_id: 8,
                    title: "会话8".to_string(),
                    state: HeartbeatState::AwaitingUser,
                    quiet_minutes: Some(5),
                    turn_minutes: Some(45),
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
}
