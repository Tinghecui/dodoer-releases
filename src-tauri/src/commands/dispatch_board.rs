//! 调度员页上方「派出去的活」那一条要的实时状态，只读。
//!
//! 有哪些会话、叫什么、什么状态、验收没有，前端手上都有（侧栏的列表和未读记录）；这里只补
//! 它没有的：在等什么、在跑第几步、后台还有几件、上一轮怎么收的场。都从活着的连接和库里
//! 读，不调模型、不发事件。
//!
//! 返回的话（问题、步骤、错误、回复的第一句）是智能体和命令里来的：先把像密钥的打码
//! （`stderr_tail::redact_credentials`），再压成一行、截短。前端只当纯文字显示。

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use serde::Serialize;
use serde_json::Value;

use super::dispatch_watch::read_connection;
use crate::acp::awaiting::{self, AwaitingReason, BlockingPrompt, ConversationAwaiting};
use crate::acp::manager::ConnectionManager;
use crate::acp::session_state::{
    LiveContentBlock, SessionLastError, SessionState, ToolCallState, ToolCallStatus,
};
use crate::acp::stderr_tail::redact_credentials;
use crate::acp::types::{BackgroundPendingState, SessionFailureRecord};
use crate::app_error::AppCommandError;
use crate::db::error::DbError;
use crate::db::service::dispatch_matter_service::{self, Matter};
use crate::db::service::dispatch_watch_service::{self, LastResult, LastResultKind};
use crate::db::AppDatabase;

/// 有这个接口的服务端在 `server_info` 里报的功能名。
pub const FEATURE: &str = "dispatch_board";

/// 一行话最多这么多个字符，多的截掉加「…」。
const MAX_LINE_CHARS: usize = 200;
/// 只看原文开头这么多个字符：再长的回复，第一句也在这里面。
const SCAN_CHARS: usize = 4000;

/// 一个操作跑了这么多分钟，就写出它跑了多久。
const LONG_STEP_MINUTES: i64 = 5;

/// `list_dispatch_board` 的返回。
#[derive(Debug, Clone, Serialize)]
pub struct DispatchBoard {
    /// 服务器现在的时间：前端拿它算「多久了」，不受自己的钟快慢影响。
    pub now: DateTime<Utc>,
    /// 「调度」标签的编号，带它的会话就是派出去的活；还没派过活是 `null`。
    pub tag_id: Option<i32>,
    pub sessions: Vec<BoardSession>,
    /// 两个以上会话的各件事，点没点名都给；别的会话照单个显示。
    pub matters: Vec<Matter>,
}

/// 一个派出去的会话这一刻的样子；没有的项不出现。
#[derive(Debug, Clone, Serialize)]
pub struct BoardSession {
    pub conversation_id: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub awaiting: Option<BoardAwaiting>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub running: Option<BoardRunning>,
    /// 这一轮跑完了、后台还没完的有几件。
    #[serde(skip_serializing_if = "is_zero")]
    pub background: u32,
    /// 它派出去的子会话（含子会话的子会话）还有几个没跑完。
    #[serde(skip_serializing_if = "is_zero")]
    pub children: u32,
    /// 上一轮怎么收的场。从库里读，重启以后也在。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last: Option<LastResult>,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// 在等用户什么。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BoardAwaiting {
    pub reason: AwaitingReason,
    pub since: DateTime<Utc>,
    /// 等的是它派出去的子会话。
    pub via_child: bool,
    /// 问的那句、要批准的那个操作；计划审批没有。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// 正在跑的这一轮。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BoardRunning {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub since: Option<DateTime<Utc>>,
    pub last_progress_at: DateTime<Utc>,
    /// 安静够了设置里的「疑似卡住」分钟数，又不在等人。
    pub stalled: bool,
    /// 智能体列了待办时：做到第几步、一共几步。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<PlanPosition>,
    /// 这一轮已经做完几个操作（工具调用）。
    pub steps_done: u32,
    /// 正在做什么：待办里正在做的那条，没有就是最近一个操作。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doing: Option<String>,
    /// 同一个操作跑了 [`LONG_STEP_MINUTES`] 分钟以上才有。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub long_step: Option<LongStep>,
}

/// 跑了很久还没完的一个操作（命令、工具）。命令挂住时一直有心跳，不算「没有动静」，看的人
/// 靠它知道卡在哪一步、多久了。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LongStep {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub since: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct PlanPosition {
    pub step: u32,
    pub total: u32,
}

/// 从一条连接上读出来的。
struct LiveRead {
    awaiting: Option<(ConversationAwaiting, Option<String>)>,
    running: Option<BoardRunning>,
}

/// 「派出去的活」这一刻的样子。`conversation_ids` 是前端要显示的（没验收的）；正在跑、在
/// 等人、后台没完、子会话没跑完的即使没点名也给。没带「调度」标签的、删掉的不给。
pub async fn list_dispatch_board_core(
    db: &AppDatabase,
    manager: &ConnectionManager,
    conversation_ids: &[i32],
) -> Result<DispatchBoard, AppCommandError> {
    let now = Utc::now();
    let Some(tag_id) = dispatch_watch_service::recorded_tag(&db.conn).await? else {
        return Ok(DispatchBoard {
            now,
            tag_id: None,
            sessions: Vec::new(),
            matters: Vec::new(),
        });
    };
    let stall_minutes = super::dispatch_answer::load_dispatch_settings(&db.conn)
        .await
        .watch_stall_minutes;
    let mut live = manager
        .read_newest_per_conversation(|s, _| {
            Some(LiveRead {
                awaiting: awaiting::derive(s).map(|a| {
                    let text = prompt_text(s, a.reason);
                    (a, text)
                }),
                running: running_of(s, now, stall_minutes),
            })
        })
        .await;
    let background: HashMap<i32, u32> = manager
        .list_background_pending()
        .await
        .into_iter()
        .filter(|e| e.state == BackgroundPendingState::Waiting)
        .map(|e| (e.conversation_id, e.count))
        .collect();
    let own: HashMap<i32, ConversationAwaiting> = live
        .iter()
        .filter_map(|(id, read)| Some((*id, read.awaiting.as_ref()?.0.clone())))
        .collect();
    let mut shown = awaiting::shown_awaiting(&own, &db.conn).await;

    let wanted: HashSet<i32> = conversation_ids.iter().copied().collect();
    let mut ids = dispatch_watch_service::dispatched_ids(&db.conn, tag_id)
        .await
        .map_err(DbError::from)?;
    let matters = dispatch_matter_service::matters(&db.conn, &ids.iter().copied().collect())
        .await
        .map_err(DbError::from)?;
    let busy = background.keys().copied().collect();
    let children = dispatch_watch_service::unfinished_children(&db.conn, &ids, &busy)
        .await
        .map_err(DbError::from)?;
    ids.retain(|id| {
        wanted.contains(id)
            || shown.contains_key(id)
            || background.contains_key(id)
            || children.contains_key(id)
            || live.get(id).is_some_and(|read| read.running.is_some())
    });
    let mut last = dispatch_watch_service::last_results(&db.conn, &ids)
        .await
        .map_err(DbError::from)?;

    let sessions = ids
        .into_iter()
        .map(|id| {
            let awaiting = shown.remove(&id).map(|a| BoardAwaiting {
                reason: a.reason,
                since: a.since,
                via_child: a.via_child,
                text: asked_text(&live, id, &a),
            });
            BoardSession {
                conversation_id: id,
                awaiting,
                running: live.get_mut(&id).and_then(|read| read.running.take()),
                background: background.get(&id).copied().unwrap_or(0),
                children: children.get(&id).copied().unwrap_or(0),
                last: last.remove(&id),
            }
        })
        .collect();
    Ok(DispatchBoard {
        now,
        tag_id: Some(tag_id),
        sessions,
        matters,
    })
}

/// `shown` 对应的那句话：自己在等就是自己的；子会话往上传的，按原因和开始等的时间找到
/// 是哪一个子会话在问。
fn asked_text(
    live: &HashMap<i32, LiveRead>,
    id: i32,
    shown: &ConversationAwaiting,
) -> Option<String> {
    let text_of = |read: &LiveRead| read.awaiting.as_ref().and_then(|(_, text)| text.clone());
    if !shown.via_child {
        return live.get(&id).and_then(text_of);
    }
    live.values()
        .find(|read| {
            read.awaiting
                .as_ref()
                .is_some_and(|(a, _)| a.reason == shown.reason && a.since == shown.since)
        })
        .and_then(text_of)
}

/// 停在用户身上的那个提示，给人看的一句：提问是第一个问题，权限请求是那个操作的标题。
/// 计划审批（有的智能体用权限请求来问）没有。
fn prompt_text(s: &SessionState, reason: AwaitingReason) -> Option<String> {
    if reason == AwaitingReason::Plan {
        return None;
    }
    let raw = match awaiting::blocking_prompt(s)? {
        BlockingPrompt::Question(q) => q.questions.first()?.question.clone(),
        BlockingPrompt::Permission(p) => permission_title(&p.tool_call).or_else(|| {
            s.active_tool_calls
                .get(&p.tool_call_id)
                .map(|call| call.label.clone())
        })?,
        BlockingPrompt::Plan(_) => return None,
    };
    one_line(&raw)
}

/// 权限请求里写的标题；请求可能是对象，也可能是 JSON 字符串。
fn permission_title(tool_call: &Value) -> Option<String> {
    let title = |call: &Value| Some(call.get("title")?.as_str()?.to_string());
    match tool_call {
        Value::String(raw) => title(&serde_json::from_str(raw).ok()?),
        call => title(call),
    }
}

/// 这条连接正在跑的一轮；没在跑是 `None`。
fn running_of(s: &SessionState, now: DateTime<Utc>, stall_minutes: u32) -> Option<BoardRunning> {
    let read = read_connection(s);
    if !read.running {
        return None;
    }
    let blocks = s
        .live_message
        .as_ref()
        .map(|m| m.content.as_slice())
        .unwrap_or_default();
    let mut steps_done = 0;
    let mut latest: Option<&ToolCallState> = None;
    let mut plan: Option<&Value> = None;
    for block in blocks {
        match block {
            LiveContentBlock::ToolCallRef { tool_call_id } => {
                if let Some(call) = s.active_tool_calls.get(tool_call_id) {
                    latest = Some(call);
                    if matches!(
                        call.status,
                        ToolCallStatus::Completed | ToolCallStatus::Failed
                    ) {
                        steps_done += 1;
                    }
                }
            }
            LiveContentBlock::Plan { entries } => plan = Some(entries),
            _ => {}
        }
    }
    let (plan, planned) = plan.map(plan_position).unwrap_or_default();
    // 和巡检的「疑似卡住」同一个算法：安静够了分钟数、不在等人；0 是不报。
    let stalled = stall_minutes > 0
        && awaiting::derive(s).is_none()
        && now - read.last_progress_at >= chrono::Duration::minutes(i64::from(stall_minutes));
    Some(BoardRunning {
        since: read.prompt_started_at,
        last_progress_at: read.last_progress_at,
        stalled,
        plan,
        steps_done,
        doing: planned
            .as_deref()
            .and_then(one_line)
            .or_else(|| latest.and_then(|call| one_line(&call.label))),
        long_step: long_step(s, now),
    })
}

/// 最近这一批操作里开始得最早、还没结束的那个，跑了 [`LONG_STEP_MINUTES`] 分钟以上时给出来。
/// 一批是最后一段正文或思考之后的：有的智能体开着一个常驻服务就去做别的了，那一个不算正在
/// 做的。子智能体说的话不分批。
pub(crate) fn long_step(s: &SessionState, now: DateTime<Utc>) -> Option<LongStep> {
    let blocks = s.live_message.as_ref()?.content.as_slice();
    let calls = blocks
        .iter()
        .rev()
        .take_while(|block| {
            !matches!(
                block,
                LiveContentBlock::Text { text, parent_tool_use_id: None }
                | LiveContentBlock::Thinking { text, parent_tool_use_id: None }
                    if !text.trim().is_empty()
            )
        })
        .filter_map(|block| match block {
            LiveContentBlock::ToolCallRef { tool_call_id } => s.active_tool_calls.get(tool_call_id),
            _ => None,
        });
    let (since, call) = calls
        .filter(|call| {
            !matches!(
                call.status,
                ToolCallStatus::Completed | ToolCallStatus::Failed
            )
        })
        .filter_map(|call| Some((call.started_at?, call)))
        .min_by_key(|(since, _)| *since)?;
    (now - since >= chrono::Duration::minutes(LONG_STEP_MINUTES)).then(|| LongStep {
        label: one_line(&call.label),
        since,
    })
}

/// 刚结束的那一轮没跑成的原因：额度用完、服务报错这类走失败记录，不写 `last_error`。这条
/// 连接上还没跑完过一轮的不算（重新连上时会把以前的失败再报一遍）。
pub(crate) fn failed_turn(s: &SessionState) -> Option<String> {
    s.turn_ended_at?;
    let record = s
        .session_failures
        .values()
        .find(|f| f.severity == "error" && !f.resolved)?;
    one_line(failure_reason(&record.title)).or_else(|| one_line(&record.category))
}

/// 刚结束的那一轮是被停下的：没有正常收尾，又没有报错（拒绝、超长、没有输出、额度用完这些都
/// 会留下错误或失败记录）。
pub(crate) fn stopped_turn(s: &SessionState) -> bool {
    s.turn_ended_at.is_some()
        && s.last_turn_ended_abnormally
        && s.last_error.is_none()
        && failed_turn(s).is_none()
}

/// 待办做到第几步，和正在做的那条写的什么。空的待办当没有。
fn plan_position(entries: &Value) -> (Option<PlanPosition>, Option<String>) {
    let Some(entries) = entries.as_array().filter(|e| !e.is_empty()) else {
        return (None, None);
    };
    let status = |e: &Value| e.get("status").and_then(Value::as_str).map(str::to_string);
    let count = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
    let done = entries
        .iter()
        .filter(|e| status(e).as_deref() == Some("completed"))
        .count();
    let doing = entries
        .iter()
        .find(|e| status(e).as_deref() == Some("in_progress"))
        .and_then(|e| e.get("content")?.as_str().map(str::to_string));
    let position = PlanPosition {
        step: count((done + 1).min(entries.len())),
        total: count(entries.len()),
    };
    (Some(position), doing)
}

/// 压成给人看的一行。先打码再截短：截断的半截密钥就认不出来了。换行、控制字符（和会把
/// 后面的字倒过来排的方向控制符）变成空格。空的给 `None`。
pub(crate) fn one_line(raw: &str) -> Option<String> {
    let head: String = raw.chars().take(SCAN_CHARS).collect();
    let clean = redact_credentials(&head);
    let blank = |c: char| {
        c.is_whitespace()
            || c.is_control()
            || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    };
    let flat = clean
        .split(blank)
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if flat.is_empty() {
        return None;
    }
    if flat.chars().count() <= MAX_LINE_CHARS {
        return Some(flat);
    }
    let cut: String = flat.chars().take(MAX_LINE_CHARS - 1).collect();
    Some(format!("{}…", cut.trim_end()))
}

/// 一段回复里第一行正文：跳过空行、代码块、表格和分隔线，去掉行首的引用、列表记号和
/// 加粗、反引号。标题只是个名目（「## 结论」）时用下面的正文，没有正文才用标题。整段都是
/// 代码的给 `None`。
fn first_line(reply: &str) -> Option<String> {
    let head: String = reply.chars().take(SCAN_CHARS).collect();
    // 整段先打码：私钥这类跨行的，拆成行就认不出来了。
    let clean = redact_credentials(&head);
    let mut in_code = false;
    let mut heading = None;
    for line in clean.lines().map(str::trim) {
        if line.starts_with("```") || line.starts_with("~~~") {
            in_code = !in_code;
            continue;
        }
        if in_code || line.starts_with('|') {
            continue;
        }
        let text = line.trim_start_matches(['>', ' ']);
        // 标题的 `#` 后面有空格；`#12 合好了` 这种编号留着。
        let titled = Some(text.trim_start_matches('#')).filter(|rest| rest.starts_with(' '));
        let text = titled.map_or(text, str::trim_start);
        let text = ["- ", "* ", "+ "]
            .iter()
            .find_map(|mark| text.strip_prefix(mark))
            .unwrap_or(text)
            .replace("**", "")
            .replace('`', "");
        if !text.chars().any(char::is_alphanumeric) {
            continue;
        }
        if titled.is_none() || heading_says_it(&text) {
            return one_line(&text);
        }
        if heading.is_none() {
            heading = one_line(&text);
        }
    }
    heading
}

/// 标题本身就是一句话（「登录页改好了。」「结论：能合」），不只是个名目（「结论：」
/// 「1. 改动」「v1.2 说明」）：看里面有没有断句的标点。
fn heading_says_it(heading: &str) -> bool {
    let text = heading.trim().trim_end_matches(['：', ':']);
    text.contains(['。', '！', '？', '，', '；', '：'])
        || text.ends_with(['.', '!', '?'])
        || [": ", ", ", "; "].iter().any(|mark| text.contains(mark))
}

/// 服务商回 429 时 Claude Code 加在前面的一句，后面用「 · 」接服务商自己说的原因。
const RATE_LIMIT_LEAD: &str =
    "API Error: Server is temporarily limiting requests (not your usage limit) · ";

/// 失败说明里真正的原因。账号额度用完也走 429，前面那句却说「不是你的额度」，又占掉
/// 一行里看得见的那一截，去掉它。
fn failure_reason(title: &str) -> &str {
    let title = title.trim();
    title.strip_prefix(RATE_LIMIT_LEAD).unwrap_or(title)
}

/// 一轮收场时该记下的结果。`stop_reason` 是 `lifecycle` 已经按失败记录改过的那个。
pub(crate) fn turn_result(
    stop_reason: &str,
    reply: Option<&str>,
    failure: Option<&SessionFailureRecord>,
    last_error: Option<&SessionLastError>,
) -> LastResult {
    let at = Utc::now();
    match stop_reason {
        "end_turn" => LastResult {
            at,
            kind: LastResultKind::Done,
            text: reply.and_then(first_line),
            code: None,
        },
        "cancelled" => LastResult {
            at,
            kind: LastResultKind::Stopped,
            text: None,
            code: None,
        },
        _ => match failure {
            Some(record) => LastResult {
                at,
                kind: if crate::acp::turn_failure::kind_of(record).is_some() {
                    LastResultKind::Lost
                } else {
                    LastResultKind::Error
                },
                text: one_line(failure_reason(&record.title)),
                code: None,
            },
            None => LastResult {
                at,
                kind: LastResultKind::Error,
                text: last_error.and_then(|e| one_line(&e.message)),
                code: last_error.and_then(|e| e.code.clone()),
            },
        },
    }
}

/// 一轮跑到一半连接断了。
pub(crate) fn lost_result(message: Option<&str>) -> LastResult {
    LastResult {
        at: Utc::now(),
        kind: LastResultKind::Lost,
        text: message.and_then(one_line),
        code: None,
    }
}

/// 派出去的会话才记，别的不记。存不下只少一句话，不挡状态。
pub(crate) async fn keep_last_result(
    conn: &sea_orm::DatabaseConnection,
    conversation_id: i32,
    result: impl FnOnce() -> LastResult,
) {
    let kept = match dispatch_watch_service::is_dispatched(conn, conversation_id).await {
        Ok(false) => Ok(()),
        Ok(true) => {
            dispatch_watch_service::save_last_result(conn, conversation_id, &result()).await
        }
        Err(e) => Err(e),
    };
    if let Err(e) = kept {
        tracing::warn!(conversation_id, error = %e, "[dispatcher] last result not kept");
    }
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn list_dispatch_board(
    db: tauri::State<'_, AppDatabase>,
    manager: tauri::State<'_, ConnectionManager>,
    conversation_ids: Vec<i32>,
) -> Result<DispatchBoard, AppCommandError> {
    list_dispatch_board_core(&db, &manager, &conversation_ids).await
}

#[cfg(test)]
#[path = "dispatch_board_tests.rs"]
mod tests;
