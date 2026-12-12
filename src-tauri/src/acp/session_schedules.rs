//! Schedules that live inside one agent session ("this session has a timer"),
//! shown in that conversation's own task strip. Ported from jenny/dodoer
//! (`session_schedules.rs`, upstream #1176 PR1–PR3).
//!
//! Three agents report them three ways:
//!
//! * Grok sends `_x.ai/session/update` with `sessionUpdate`
//!   `scheduled_task_created` / `scheduled_task_fired` /
//!   `scheduled_task_deleted` / `scheduled_task_removed` (seen live on grok
//!   1.0.70: `task_id`, `prompt`, `human_schedule`, `next_fire_at`).
//! * Claude Code calls its `CronCreate` / `CronDelete` tools, and
//!   `ScheduleWakeup` for the one-shot wakeup of a dynamic `/loop`.
//! * Antigravity calls its `schedule` tool.
//!
//! All three become [`AcpEvent::AsyncTask`] deltas with `task_type:
//! "schedule"`, the existing per-session channel: `SessionState` keeps the
//! rows for the snapshot, the frontend reducer merges them, and the strip above
//! the transcript shows the live ones. A deleted schedule turns `stopped` and
//! leaves the strip; when the session ends, its connection state (and with it
//! the strip) goes away, which is also when these schedules stop running.
//!
//! A live schedule also keeps its connection from the idle sweep
//! ([`holds_connection`], `ConnectionBusy::Scheduled`): ending the connection
//! ends the agent CLI, and the schedule with it. Unlike background work this
//! hold has no progress window — a schedule says nothing until it fires. It
//! ends when the schedule is deleted, when a one-shot's fire time has passed
//! ([`deadline`]), when the user stops holding it ([`release`]), or with the
//! agent process.
//!
//! A resumed Claude Code session brings back its durable schedules
//! (`CronCreate` with `durable: true`) without calling any tool: the CLI reads
//! them from `.claude/scheduled_tasks.json` in the project. When the session
//! starts, [`restored_followup`] reads the ones that will still fire there and
//! records them as the same rows a `CronCreate` makes, so they hold the
//! connection too.
//!
//! The Claude and Antigravity tool shapes are read best-effort: upstream had
//! not yet watched a real call of either when this was written.

use chrono::{DateTime, Duration, Utc};
use regex::Regex;
use serde_json::Value;

use crate::acp::session_state::{SessionState, ToolCallOutput, ToolCallStatus};
use crate::acp::types::{
    async_task_state_is_terminal, AcpEvent, AsyncTaskDelta, AsyncTaskRecord, ConnectionStatus,
};
use crate::models::AgentType;

mod claude_tasks;

pub const SCHEDULE_TASK_TYPE: &str = "schedule";
/// Not terminal (the strip shows it), and not "running": nothing is working
/// until it fires.
pub const SCHEDULED_STATE: &str = "scheduled";
const STOPPED_STATE: &str = "stopped";
const NAME_LIMIT: usize = 80;
/// One row for the session's pending `ScheduleWakeup`: a dynamic `/loop` sets
/// the next wakeup once the last one has fired, so each call restates it.
const WAKEUP_TASK_ID: &str = "claude-wakeup";
/// How long past a one-shot's fire time it still holds the connection, so a
/// wakeup the CLI fires a little late still finds its agent. The frontend's
/// `ONE_SHOT_GRACE_MS` (`src/lib/async-tasks.ts`) mirrors it.
const ONE_SHOT_GRACE_MINUTES: i64 = 5;

// ── Idle-sweep hold ─────────────────────────────────────────────────────────

/// When a schedule row stops holding its connection: a one-shot (no recurring
/// rule in `phase`, its fire time in `summary`) at its fire time plus a grace.
/// `None` for anything else — a recurring schedule, or one whose time codeg
/// could not read, holds until it is deleted or the agent exits.
pub(crate) fn deadline(row: &AsyncTaskRecord) -> Option<DateTime<Utc>> {
    if row.task_type != SCHEDULE_TASK_TYPE || row.phase.as_deref().is_some_and(|p| !p.is_empty()) {
        return None;
    }
    let at = DateTime::parse_from_rfc3339(row.summary.as_deref()?.trim()).ok()?;
    Some(at.with_timezone(&Utc) + Duration::minutes(ONE_SHOT_GRACE_MINUTES))
}

/// A schedule row that will still fire: not deleted and not a one-shot past
/// its time.
pub(crate) fn is_live_schedule(row: &AsyncTaskRecord, now: DateTime<Utc>) -> bool {
    row.task_type == SCHEDULE_TASK_TYPE
        && !async_task_state_is_terminal(&row.state)
        && deadline(row).is_none_or(|end| now < end)
}

/// A row the strip and the sidebar still count as pending: unsettled, and not
/// a one-shot schedule whose time has passed.
pub(crate) fn is_pending(row: &AsyncTaskRecord, now: DateTime<Utc>) -> bool {
    if row.task_type == SCHEDULE_TASK_TYPE {
        is_live_schedule(row, now)
    } else {
        !async_task_state_is_terminal(&row.state)
    }
}

/// When a live schedule row fires next, for the "next HH:MM" the sidebar and
/// the strip show: the time the agent stated while it is still ahead, else the
/// next match of its cron rule (local time, as Claude Code reads it). A
/// one-shot inside its grace keeps its stated time; a rule codeg cannot read
/// with no time ahead is `None`.
pub(crate) fn next_fire(row: &AsyncTaskRecord, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    next_fire_in(row, &crate::acp::chat_authoring::local_timezone(), now)
}

/// `next_fire` with the rule read in `timezone`.
fn next_fire_in(
    row: &AsyncTaskRecord,
    timezone: &str,
    now: DateTime<Utc>,
) -> Option<DateTime<Utc>> {
    let stated = row
        .summary
        .as_deref()
        .and_then(|s| DateTime::parse_from_rfc3339(s.trim()).ok())
        .map(|at| at.with_timezone(&Utc));
    if let Some(at) = stated.filter(|at| *at > now) {
        return Some(at);
    }
    match row
        .phase
        .as_deref()
        .map(str::trim)
        .filter(|r| !r.is_empty())
    {
        Some(rule) => one_shot_fire(rule, timezone, now),
        None => stated,
    }
}

/// The user stopped a schedule row from the strip ("stop holding"). codeg
/// cannot delete the agent's own timer, so this ends codeg's part: the row
/// leaves and no longer holds the connection, which the idle sweep then ends —
/// and the timer with the agent process. `None` when `task_id` is no live
/// schedule row.
pub(crate) fn release(state: &SessionState, task_id: &str) -> Option<AcpEvent> {
    state
        .async_tasks
        .get(task_id)
        .filter(|t| t.task_type == SCHEDULE_TASK_TYPE && !async_task_state_is_terminal(&t.state))
        .map(|_| stopped(task_id.to_string()))
}

/// Whether `task_id` is a schedule row: codeg's own hold, which the adapter
/// knows nothing about, so a stop for it never goes to the adapter.
pub(crate) fn is_schedule_row(state: &SessionState, task_id: &str) -> bool {
    state
        .async_tasks
        .get(task_id)
        .is_some_and(|t| t.task_type == SCHEDULE_TASK_TYPE)
}

/// Whether a schedule on this connection will still fire, so ending the
/// connection would silently drop it.
pub(crate) fn holds_connection(state: &SessionState, now: DateTime<Utc>) -> bool {
    state.async_tasks.values().any(|t| is_live_schedule(t, now))
}

fn delta(task_id: String, spawned: bool) -> AsyncTaskDelta {
    AsyncTaskDelta {
        task_id,
        spawned,
        name: None,
        task_type: None,
        description: None,
        show_in_transcript: None,
        can_stop: None,
        state: None,
        summary: None,
        last_tool_name: None,
        usage: None,
        output_file_path: None,
        tool_call_id: None,
        phase: None,
        current_agent: None,
    }
}

fn short(text: &str) -> String {
    let one_line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if one_line.chars().count() <= NAME_LIMIT {
        one_line
    } else {
        let mut s: String = one_line.chars().take(NAME_LIMIT - 1).collect();
        s.push('…');
        s
    }
}

/// A new schedule row. `rule` goes in `phase` (the frontend words a 5-field
/// cron), the next fire time in `summary`.
fn created(
    task_id: String,
    prompt: Option<&str>,
    rule: Option<String>,
    next_fire: Option<String>,
    tool_call_id: Option<String>,
) -> AcpEvent {
    let mut d = delta(task_id, true);
    let prompt = prompt.map(str::trim).filter(|p| !p.is_empty());
    d.name = Some(prompt.map(short).unwrap_or_else(|| "Scheduled task".into()));
    d.description = prompt.map(str::to_string);
    d.task_type = Some(SCHEDULE_TASK_TYPE.into());
    d.state = Some(SCHEDULED_STATE.into());
    d.show_in_transcript = Some(false);
    // Stopped by codeg itself (`release`), not by the adapter.
    d.can_stop = Some(true);
    d.phase = rule;
    d.summary = next_fire;
    d.tool_call_id = tool_call_id;
    AcpEvent::AsyncTask { delta: d }
}

fn stopped(task_id: String) -> AcpEvent {
    let mut d = delta(task_id, false);
    d.state = Some(STOPPED_STATE.into());
    AcpEvent::AsyncTask { delta: d }
}

fn str_at<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| v.get(*k).and_then(|x| x.as_str()))
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// Every schedule delta a just-applied event implies, for the event bridge:
/// the row a completed schedule tool call makes or ends, and the rows a
/// resumed session brought back.
pub(crate) fn followups(state: &SessionState, payload: &AcpEvent) -> Vec<AcpEvent> {
    let mut out: Vec<AcpEvent> = tool_followup(state, payload).into_iter().collect();
    out.extend(restored_followup(state, payload));
    out.extend(ended_turn_followup(state, payload));
    out.extend(goal_ended_followup(state, payload));
    out
}

// ── 智能体自己开的一轮（Cowork 加的，#1747）─────────────────────────────────────

/// Claude Code 0.97+ 把定时任务到点、ScheduleWakeup 唤醒这类它自己开的一轮报成一条
/// async task（registry.rs 的 (gggg)），codeg 原来只等适配器的结束帧收它。
pub(crate) const AUTONOMOUS_TURN_TASK_TYPE: &str = "turn";
const COMPLETED_STATE: &str = "completed";

/// 这条连接上一轮 `TurnComplete` 时，还没收尾的 `turn` 行：补一条 `completed`。
/// transcript watcher 读到智能体自己开的那一轮结束（不是半小时没动静的超时）时，
/// 由 `background_watch::run_watch` 调 [`close_autonomous_turns`] 收，见那里。
fn ended_turn_followup(state: &SessionState, payload: &AcpEvent) -> Vec<AcpEvent> {
    if !matches!(payload, AcpEvent::TurnComplete { .. }) {
        return Vec::new();
    }
    close_autonomous_turns(state)
}

/// #2826：目标清掉（或停了）、这条连接也没有回合在跑时，还没收尾的 `turn` 行：
/// 补一条 `completed`。Claude 的「清除目标」先停这一轮再发「/goal clear」，CLI
/// 中间自己开的一轮被它打断，没有结束帧也没有 `TurnComplete`。目标不在跑、回合
/// 也没在跑，就不会再有它自己开的一轮。回合还在跑时不收，等那一轮的 `TurnComplete`。
fn goal_ended_followup(state: &SessionState, payload: &AcpEvent) -> Vec<AcpEvent> {
    if !matches!(payload, AcpEvent::GoalActive { goal_active: false })
        || state.status == ConnectionStatus::Prompting
    {
        return Vec::new();
    }
    close_autonomous_turns(state)
}

/// 还没收尾的 `turn` 行，每条一个 `completed` 增量。适配器没发结束帧时，这条
/// 「Claude is working」会一直挂着，把旁边的定时任务盖成「等待后台任务」。
/// 适配器的结束帧照常来了的话，它已经是终态，这里什么也不发。
///
/// 只在确实知道这一轮结束了的时候调：watcher 半小时没读到新记录就当一轮结束
/// （`BACKGROUND_TURN_STALE`），那时智能体可能还在跑一个很长的命令，收掉这行
/// 任务条上的停止按钮就没了，所以那条边不收。
pub(crate) fn close_autonomous_turns(state: &SessionState) -> Vec<AcpEvent> {
    close_turn_rows(open_autonomous_turn_ids(state))
}

/// Cowork 加的（#1747）：还没结束的 `turn` 行的 id，排好序。
pub(crate) fn open_autonomous_turn_ids(state: &SessionState) -> Vec<String> {
    let mut ids: Vec<String> = state
        .async_tasks
        .values()
        .filter(|t| {
            t.task_type == AUTONOMOUS_TURN_TASK_TYPE && !async_task_state_is_terminal(&t.state)
        })
        .map(|t| t.task_id.clone())
        .collect();
    ids.sort();
    ids
}

/// Cowork 加的（#1747）：把这几行 `turn` 补成 completed 的增量。
pub(crate) fn close_turn_rows(ids: Vec<String>) -> Vec<AcpEvent> {
    ids.into_iter()
        .map(|id| {
            let mut d = delta(id, false);
            d.state = Some(COMPLETED_STATE.into());
            AcpEvent::AsyncTask { delta: d }
        })
        .collect()
}

// ── Restored on resume ──────────────────────────────────────────────────────

/// A schedule the agent brought back with a resumed session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RestoredSchedule {
    /// The row id, the same one the creating tool call would have given it,
    /// so a later delete call finds the row.
    pub task_id: String,
    pub prompt: Option<String>,
    /// A recurring rule; `None` for a one-shot, which carries `next_fire`.
    pub rule: Option<String>,
    pub next_fire: Option<DateTime<Utc>>,
}

/// The rows a just-applied `SessionStarted` implies: the schedules the agent
/// brought back for that session, minus the ones already on the table (a
/// repeated `SessionStarted` must not revive a row the user stopped). Reads a
/// small file under the session lock, once per session start.
///
/// Only Claude Code brings schedules back by itself. Upstream asks the agent
/// profile (`AgentProfile::restored_schedules`), which this fork does not
/// have, so the one agent that does it is named here.
pub(crate) fn restored_followup(state: &SessionState, payload: &AcpEvent) -> Vec<AcpEvent> {
    let AcpEvent::SessionStarted { session_id } = payload else {
        return Vec::new();
    };
    if state.agent_type != AgentType::ClaudeCode {
        return Vec::new();
    }
    let Some(cwd) = state.working_dir.as_deref() else {
        return Vec::new();
    };
    claude_tasks::restored(cwd, session_id, Utc::now())
        .into_iter()
        .filter(|r| !state.async_tasks.contains_key(&r.task_id))
        .map(|r| {
            created(
                r.task_id,
                r.prompt.as_deref(),
                r.rule,
                r.next_fire.map(|at| at.to_rfc3339()),
                None,
            )
        })
        .collect()
}

// ── Grok ────────────────────────────────────────────────────────────────────

/// Map one Grok `sessionUpdate` (`kind`) to a schedule delta, or `None` when it
/// isn't a scheduler update. Called from `connection::map_grok_ext_notification`.
pub(crate) fn grok_schedule_event(kind: &str, update: &Value) -> Option<AcpEvent> {
    let id = format!("grok-schedule:{}", str_at(update, &["task_id"])?);
    match kind {
        "scheduled_task_created" => Some(created(
            id,
            str_at(update, &["prompt"]),
            str_at(update, &["human_schedule", "schedule"]).map(str::to_string),
            str_at(update, &["next_fire_at"]).map(str::to_string),
            None,
        )),
        // Only the next fire time moves; a fire for a task we never saw
        // announced is dropped by the reducer (not `spawned`). The state is
        // left alone so a row the user stopped (`release`) stays stopped and
        // does not hold the connection again when the timer fires.
        "scheduled_task_fired" => {
            let mut d = delta(id, false);
            d.summary = str_at(update, &["next_fire_at"]).map(str::to_string);
            Some(AcpEvent::AsyncTask { delta: d })
        }
        "scheduled_task_deleted" | "scheduled_task_removed" => Some(stopped(id)),
        _ => None,
    }
}

// ── Claude Code / Antigravity tool calls ────────────────────────────────────

/// The schedule delta a just-applied tool event implies, read from the merged
/// call in `state` (the result arrives on a later update than the input). Only
/// a completed call counts: a failed `CronCreate` made nothing.
pub(crate) fn tool_followup(state: &SessionState, payload: &AcpEvent) -> Option<AcpEvent> {
    let id = match payload {
        AcpEvent::ToolCall { tool_call_id, .. } | AcpEvent::ToolCallUpdate { tool_call_id, .. } => {
            tool_call_id
        }
        _ => return None,
    };
    if !matches!(
        state.agent_type,
        AgentType::ClaudeCode | AgentType::Antigravity
    ) {
        return None;
    }
    let call = state.active_tool_calls.get(id)?;
    if call.status != ToolCallStatus::Completed {
        return None;
    }
    let name = tool_name(state.agent_type, call.meta.as_ref(), &call.label)?;
    let input = call.input.clone().unwrap_or(Value::Null);
    let output_text = output_text(call.output.as_ref(), call.content.as_deref());
    let output_json = match &call.output {
        Some(ToolCallOutput::Json { value }) => Some(value.clone()),
        _ => None,
    };
    match name {
        ToolName::CronCreate => {
            let job =
                job_id(output_json.as_ref(), &output_text).unwrap_or_else(|| format!("call:{id}"));
            let rule = str_at(&input, &["cron", "schedule"]).map(str::to_string);
            // A one-shot (`recurring: false`) carries its fire time instead of
            // its rule, so the hold ends once it has fired (`deadline`). A
            // rule codeg cannot read stays a rule, held until deleted.
            let once = input.get("recurring").and_then(Value::as_bool) == Some(false);
            let timezone = crate::acp::chat_authoring::local_timezone();
            let fire = rule
                .as_deref()
                .filter(|_| once)
                .and_then(|r| one_shot_fire(r, &timezone, Utc::now()));
            let (rule, next) = match fire {
                Some(at) => (None, Some(at.to_rfc3339())),
                None => (rule, None),
            };
            Some(created(
                format!("claude-cron:{job}"),
                str_at(&input, &["prompt"]),
                rule,
                next,
                Some(id.clone()),
            ))
        }
        ToolName::ScheduleWakeup => {
            if input.get("stop").and_then(Value::as_bool) == Some(true) {
                return Some(stopped(WAKEUP_TASK_ID.into()));
            }
            let delay = input.get("delaySeconds").and_then(Value::as_f64)?;
            let at = wakeup_at(delay, Utc::now());
            Some(created(
                WAKEUP_TASK_ID.into(),
                str_at(&input, &["reason", "prompt"]),
                None,
                Some(at.to_rfc3339()),
                Some(id.clone()),
            ))
        }
        ToolName::CronDelete => {
            let job = str_at(&input, &["id", "job_id", "jobId"])?;
            Some(stopped(format!("claude-cron:{job}")))
        }
        ToolName::AgySchedule => {
            let action = str_at(&input, &["action", "operation", "op"])
                .unwrap_or("create")
                .to_ascii_lowercase();
            match action.as_str() {
                "list" | "get" | "status" => None,
                "cancel" | "delete" | "remove" | "stop" => {
                    let job = str_at(&input, &["id", "schedule_id", "scheduleId", "task_id"])?;
                    Some(stopped(format!("agy-schedule:{job}")))
                }
                _ => {
                    let job = job_id(output_json.as_ref(), &output_text)
                        .unwrap_or_else(|| format!("call:{id}"));
                    let rule = str_at(&input, &["cron", "schedule", "expression"])
                        .map(str::to_string)
                        .or_else(|| {
                            str_at(&input, &["delay", "duration", "after", "in"])
                                .map(|d| format!("in {d}"))
                        });
                    Some(created(
                        format!("agy-schedule:{job}"),
                        str_at(&input, &["prompt", "message", "task", "description"]),
                        rule,
                        None,
                        Some(id.clone()),
                    ))
                }
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ToolName {
    CronCreate,
    CronDelete,
    ScheduleWakeup,
    AgySchedule,
}

/// When a one-shot Claude cron fires: its next match after `now`, in the
/// machine's time zone (Claude Code reads cron in local time).
pub(crate) fn one_shot_fire(
    rule: &str,
    timezone: &str,
    now: DateTime<Utc>,
) -> Option<DateTime<Utc>> {
    crate::db::service::automation_service::compute_next_run(rule, timezone, now)
        .ok()
        .flatten()
}

/// When a `ScheduleWakeup` fires. Claude Code clamps the delay to one minute
/// through one hour; the same clamp here keeps a bad value from holding the
/// connection longer than the CLI would wait.
fn wakeup_at(delay_seconds: f64, now: DateTime<Utc>) -> DateTime<Utc> {
    now + Duration::seconds(delay_seconds.clamp(60.0, 3600.0) as i64)
}

fn tool_name(agent: AgentType, meta: Option<&Value>, label: &str) -> Option<ToolName> {
    let meta_name = meta
        .and_then(|m| m.get("claudeCode"))
        .and_then(|c| c.get("toolName"))
        .and_then(|n| n.as_str());
    let name = meta_name.unwrap_or(label).trim();
    match agent {
        AgentType::ClaudeCode => match name {
            "CronCreate" => Some(ToolName::CronCreate),
            "CronDelete" => Some(ToolName::CronDelete),
            "ScheduleWakeup" => Some(ToolName::ScheduleWakeup),
            _ => None,
        },
        AgentType::Antigravity => name
            .eq_ignore_ascii_case("schedule")
            .then_some(ToolName::AgySchedule),
        _ => None,
    }
}

fn output_text(output: Option<&ToolCallOutput>, content: Option<&str>) -> String {
    let mut text = String::new();
    match output {
        Some(ToolCallOutput::Text { content }) => text.push_str(content),
        Some(ToolCallOutput::Json { value }) => text.push_str(&value.to_string()),
        _ => {}
    }
    if let Some(c) = content {
        text.push('\n');
        text.push_str(c);
    }
    text
}

/// The id a create call's result names: a JSON `id`/`job_id`, else the token
/// after "job" or "id" in its text ("Scheduled job 7f3a2b1c …").
fn job_id(json: Option<&Value>, text: &str) -> Option<String> {
    if let Some(v) = json {
        if let Some(id) = str_at(v, &["id", "job_id", "jobId", "schedule_id", "task_id"]) {
            return Some(id.to_string());
        }
    }
    if let Ok(v) = serde_json::from_str::<Value>(text.trim()) {
        if let Some(id) = str_at(&v, &["id", "job_id", "jobId", "schedule_id", "task_id"]) {
            return Some(id.to_string());
        }
    }
    let re = Regex::new(r#"(?i)\b(?:job|id)\b["'\s:=#]*([A-Za-z0-9][A-Za-z0-9_-]{3,})"#).ok()?;
    re.captures(text).map(|c| c[1].to_string())
}

#[cfg(test)]
mod tests;
