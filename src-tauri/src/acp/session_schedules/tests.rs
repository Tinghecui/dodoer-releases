use super::*;

use crate::acp::session_state::{ToolCallState, ToolKind};
use serde_json::json;

fn grok_created() -> Value {
    // Verbatim from the probe session's updates.jsonl (grok 1.0.70).
    json!({"sessionUpdate":"scheduled_task_created","task_id":"01a1aba0-edd4-7393-9aca-7f25f1a31809",
           "prompt":"noop","human_schedule":"every 1 day","next_fire_at":"2026-11-06T12:13:33.012774+00:00"})
}

fn task(event: AcpEvent) -> AsyncTaskDelta {
    match event {
        AcpEvent::AsyncTask { delta } => delta,
        other => panic!("expected AsyncTask, got {other:?}"),
    }
}

#[test]
fn grok_created_and_deleted() {
    let d = task(grok_schedule_event("scheduled_task_created", &grok_created()).unwrap());
    assert!(d.spawned);
    assert_eq!(
        d.task_id,
        "grok-schedule:01a1aba0-edd4-7393-9aca-7f25f1a31809"
    );
    assert_eq!(d.task_type.as_deref(), Some("schedule"));
    assert_eq!(d.state.as_deref(), Some("scheduled"));
    assert_eq!(d.name.as_deref(), Some("noop"));
    assert_eq!(d.phase.as_deref(), Some("every 1 day"));
    assert_eq!(
        d.summary.as_deref(),
        Some("2026-11-06T12:13:33.012774+00:00")
    );
    assert_eq!(d.can_stop, Some(true));

    let del = json!({"sessionUpdate":"scheduled_task_deleted",
                     "task_id":"01a1aba0-edd4-7393-9aca-7f25f1a31809","reason":"deleted"});
    let d = task(grok_schedule_event("scheduled_task_deleted", &del).unwrap());
    assert!(!d.spawned);
    assert_eq!(d.state.as_deref(), Some("stopped"));

    let fired = json!({"task_id":"x","next_fire_at":"2026-11-07T00:00:00Z"});
    let d = task(grok_schedule_event("scheduled_task_fired", &fired).unwrap());
    assert_eq!(d.summary.as_deref(), Some("2026-11-07T00:00:00Z"));
    assert!(grok_schedule_event("auto_compact_completed", &grok_created()).is_none());
    assert!(grok_schedule_event("scheduled_task_created", &json!({})).is_none());
}

fn state_with(agent: AgentType, call: ToolCallState) -> SessionState {
    let mut s = SessionState::new("c".into(), agent, None, "main".into(), None);
    s.active_tool_calls.insert(call.id.clone(), call);
    s
}

fn call(id: &str, label: &str, input: Value, output: Option<ToolCallOutput>) -> ToolCallState {
    ToolCallState {
        id: id.into(),
        kind: ToolKind::Other,
        label: label.into(),
        status: ToolCallStatus::Completed,
        input: Some(input),
        output,
        content: None,
        locations: None,
        meta: Some(json!({"claudeCode":{"toolName":label}})),
        images: Vec::new(),
        started_at: None,
        elapsed_ms: None,
        raw_input_chunks: Vec::new(),
    }
}

fn update(id: &str) -> AcpEvent {
    AcpEvent::ToolCallUpdate {
        tool_call_id: id.into(),
        title: None,
        status: Some("completed".into()),
        content: None,
        raw_input: None,
        raw_output: None,
        raw_output_append: None,
        locations: None,
        meta: None,
        images: None,
    }
}

#[test]
fn claude_cron_create_then_delete() {
    let s = state_with(
        AgentType::ClaudeCode,
        call(
            "tc1",
            "CronCreate",
            json!({"cron":"*/5 * * * *","prompt":"check the build","recurring":true}),
            Some(ToolCallOutput::Text {
                content: "Scheduled recurring job a1b2c3d4 (*/5 * * * *).".into(),
            }),
        ),
    );
    let d = task(tool_followup(&s, &update("tc1")).unwrap());
    assert_eq!(d.task_id, "claude-cron:a1b2c3d4");
    assert_eq!(d.phase.as_deref(), Some("*/5 * * * *"));
    assert_eq!(d.name.as_deref(), Some("check the build"));
    assert_eq!(d.tool_call_id.as_deref(), Some("tc1"));

    let s = state_with(
        AgentType::ClaudeCode,
        call("tc2", "CronDelete", json!({"id":"a1b2c3d4"}), None),
    );
    let d = task(tool_followup(&s, &update("tc2")).unwrap());
    assert_eq!(d.task_id, "claude-cron:a1b2c3d4");
    assert_eq!(d.state.as_deref(), Some("stopped"));
}

#[test]
fn only_completed_calls_of_the_right_agent_count() {
    let mut c = call("tc", "CronCreate", json!({"cron":"0 * * * *"}), None);
    c.status = ToolCallStatus::InProgress;
    assert!(tool_followup(&state_with(AgentType::ClaudeCode, c.clone()), &update("tc")).is_none());
    c.status = ToolCallStatus::Completed;
    assert!(tool_followup(&state_with(AgentType::Codex, c.clone()), &update("tc")).is_none());
    let other = call("tc", "Bash", json!({"command":"ls"}), None);
    assert!(tool_followup(&state_with(AgentType::ClaudeCode, other), &update("tc")).is_none());
    // Without an id in the result, the call id keeps the row unique.
    let d = task(tool_followup(&state_with(AgentType::ClaudeCode, c), &update("tc")).unwrap());
    assert_eq!(d.task_id, "claude-cron:call:tc");
}

#[test]
fn antigravity_schedule_tool() {
    let mut c = call(
        "a1",
        "schedule",
        json!({"cron":"0 9 * * *","prompt":"morning check"}),
        Some(ToolCallOutput::Json {
            value: json!({"id":"sched-77"}),
        }),
    );
    c.meta = None;
    let s = state_with(AgentType::Antigravity, c.clone());
    let d = task(tool_followup(&s, &update("a1")).unwrap());
    assert_eq!(d.task_id, "agy-schedule:sched-77");
    assert_eq!(d.phase.as_deref(), Some("0 9 * * *"));

    c.input = Some(json!({"action":"cancel","id":"sched-77"}));
    let s = state_with(AgentType::Antigravity, c.clone());
    let d = task(tool_followup(&s, &update("a1")).unwrap());
    assert_eq!(d.state.as_deref(), Some("stopped"));

    c.input = Some(json!({"action":"list"}));
    assert!(tool_followup(&state_with(AgentType::Antigravity, c), &update("a1")).is_none());
}

#[test]
fn schedule_rows_merge_into_session_state() {
    let mut s = SessionState::new("c".into(), AgentType::Grok, None, "main".into(), None);
    s.apply_event(&grok_schedule_event("scheduled_task_created", &grok_created()).unwrap());
    let key = "grok-schedule:01a1aba0-edd4-7393-9aca-7f25f1a31809";
    assert_eq!(
        s.async_tasks.get(key).map(|r| r.state.as_str()),
        Some("scheduled")
    );
    s.apply_event(
        &grok_schedule_event(
            "scheduled_task_deleted",
            &json!({"task_id":"01a1aba0-edd4-7393-9aca-7f25f1a31809"}),
        )
        .unwrap(),
    );
    assert_eq!(
        s.async_tasks.get(key).map(|r| r.state.as_str()),
        Some("stopped")
    );
}

// ── Idle-sweep hold (upstream #1176) ─────────────────────────────────────────────

use crate::acp::manager::{teardown_blocker, ConnectionBusy};
use crate::acp::session_state::background_keepalive_max_age;

/// Run a completed tool call through `tool_followup` and apply what it
/// implies, the way the event bridge does.
fn apply_call(s: &mut SessionState, c: ToolCallState) {
    let id = c.id.clone();
    s.active_tool_calls.insert(id.clone(), c);
    let next = tool_followup(s, &update(&id)).expect("a schedule delta");
    s.apply_event(&next);
}

/// What the idle sweep sees. Upstream also checks its `turn_state` shadow
/// derivation here; this fork has none.
fn blocker(s: &SessionState, now: DateTime<Utc>) -> Option<ConnectionBusy> {
    teardown_blocker(s, now, |_| false)
}

fn cron_create(id: &str, input: Value, job: &str) -> ToolCallState {
    call(
        id,
        "CronCreate",
        input,
        Some(ToolCallOutput::Text {
            content: format!("Scheduled recurring job {job} (0 */2 * * *)."),
        }),
    )
}

fn claude() -> SessionState {
    SessionState::new("c".into(), AgentType::ClaudeCode, None, "main".into(), None)
}

#[test]
fn recurring_cron_holds_past_the_progress_window_until_deleted() {
    let mut s = claude();
    apply_call(
        &mut s,
        cron_create(
            "tc1",
            json!({"cron":"0 */2 * * *","prompt":"patrol"}),
            "a1b2c3d4",
        ),
    );
    // A schedule says nothing until it fires: long after the background
    // keep-alive window it still holds, as its own kind of hold.
    let later = Utc::now() + background_keepalive_max_age() + Duration::hours(3);
    assert!(!s.has_active_background_work(later));
    assert_eq!(blocker(&s, later), Some(ConnectionBusy::Scheduled));

    apply_call(
        &mut s,
        call("tc2", "CronDelete", json!({"id":"a1b2c3d4"}), None),
    );
    assert_eq!(blocker(&s, later), None);
    assert_eq!(blocker(&s, Utc::now()), None);
}

#[test]
fn every_schedule_deleted_releases_the_connection() {
    let mut s = claude();
    apply_call(
        &mut s,
        cron_create("tc1", json!({"cron":"0 * * * *"}), "job1aaaa"),
    );
    apply_call(
        &mut s,
        cron_create("tc2", json!({"cron":"30 * * * *"}), "job2bbbb"),
    );
    let now = Utc::now();
    apply_call(
        &mut s,
        call("tc3", "CronDelete", json!({"id":"job1aaaa"}), None),
    );
    assert_eq!(blocker(&s, now), Some(ConnectionBusy::Scheduled));
    apply_call(
        &mut s,
        call("tc4", "CronDelete", json!({"id":"job2bbbb"}), None),
    );
    assert_eq!(blocker(&s, now), None);
}

#[test]
fn one_shot_cron_holds_until_it_has_fired() {
    let mut s = claude();
    apply_call(
        &mut s,
        cron_create(
            "tc1",
            json!({"cron":"15 3 * * *","prompt":"once","recurring":false}),
            "once1234",
        ),
    );
    let row = &s.async_tasks["claude-cron:once1234"];
    assert_eq!(row.phase, None, "a one-shot carries its time, not its rule");
    let fire = DateTime::parse_from_rfc3339(row.summary.as_deref().unwrap())
        .unwrap()
        .with_timezone(&Utc);
    assert!(fire > Utc::now() && fire <= Utc::now() + Duration::days(1));
    assert_eq!(blocker(&s, fire), Some(ConnectionBusy::Scheduled));
    // Expired: past its time and the grace, the idle sweep may reap again.
    let expired = fire + Duration::minutes(ONE_SHOT_GRACE_MINUTES) + Duration::seconds(1);
    assert_eq!(blocker(&s, expired), None);
    assert!(!is_pending(row, expired));
}

#[test]
fn one_shot_fire_reads_cron_in_the_given_zone() {
    let now = DateTime::parse_from_rfc3339("2026-11-25T00:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    // 09:30 in Singapore (UTC+8) is 01:30 UTC.
    let at = one_shot_fire("30 9 * * *", "Asia/Singapore", now).unwrap();
    assert_eq!(at.to_rfc3339(), "2026-11-25T01:30:00+00:00");
    assert!(one_shot_fire("not a cron", "Asia/Singapore", now).is_none());
}

#[test]
fn wakeup_holds_until_its_time_then_releases() {
    let mut s = claude();
    let set = Utc::now();
    apply_call(
        &mut s,
        call(
            "w1",
            "ScheduleWakeup",
            json!({"delaySeconds":1800,"prompt":"<<autonomous-loop-dynamic>>","reason":"watching CI"}),
            None,
        ),
    );
    let row = &s.async_tasks[WAKEUP_TASK_ID];
    assert_eq!(row.task_type, SCHEDULE_TASK_TYPE);
    assert_eq!(row.name, "watching CI");
    assert_eq!(
        blocker(&s, set + Duration::minutes(29)),
        Some(ConnectionBusy::Scheduled)
    );
    // Past the wakeup with no new one: back to the ordinary 3-minute rule.
    let past = set + Duration::minutes(30 + ONE_SHOT_GRACE_MINUTES) + Duration::seconds(5);
    assert_eq!(blocker(&s, past), None);

    // The next wakeup restates the same row and holds again.
    apply_call(
        &mut s,
        call("w2", "ScheduleWakeup", json!({"delaySeconds":600}), None),
    );
    assert_eq!(s.async_tasks.len(), 1);
    assert_eq!(
        blocker(&s, Utc::now() + Duration::minutes(9)),
        Some(ConnectionBusy::Scheduled)
    );
    // Ending the loop releases it at once.
    apply_call(
        &mut s,
        call("w3", "ScheduleWakeup", json!({"stop":true}), None),
    );
    assert_eq!(blocker(&s, Utc::now()), None);
}

#[test]
fn wakeup_delay_is_clamped_like_the_cli() {
    let now = Utc::now();
    assert_eq!(wakeup_at(5.0, now), now + Duration::seconds(60));
    assert_eq!(wakeup_at(90_000.0, now), now + Duration::seconds(3600));
}

#[test]
fn grok_schedule_holds_until_deleted() {
    let mut s = SessionState::new("c".into(), AgentType::Grok, None, "main".into(), None);
    s.apply_event(&grok_schedule_event("scheduled_task_created", &grok_created()).unwrap());
    // Its next fire time is long past here, but a recurring rule keeps it.
    let later = Utc::now() + Duration::days(30);
    assert_eq!(blocker(&s, later), Some(ConnectionBusy::Scheduled));
    s.apply_event(
        &grok_schedule_event(
            "scheduled_task_deleted",
            &json!({"task_id":"01a1aba0-edd4-7393-9aca-7f25f1a31809"}),
        )
        .unwrap(),
    );
    assert_eq!(blocker(&s, later), None);
}

// ── Strip and sidebar (upstream #1176 PR3) ───────────────────────────────────────

#[test]
fn next_fire_follows_the_rule_once_the_stated_time_has_passed() {
    let mut s = claude();
    apply_call(
        &mut s,
        cron_create("tc1", json!({"cron":"0 */2 * * *"}), "a1b2c3d4"),
    );
    let mut row = s.async_tasks["claude-cron:a1b2c3d4"].clone();
    row.summary = None;
    let at = |t: &str| DateTime::parse_from_rfc3339(t).unwrap().with_timezone(&Utc);
    // Fixed time and zone, so neither the clock nor a DST change on the
    // test machine moves the answer: 08:30 in Singapore (UTC+8) runs at
    // 10:00, 02:00 UTC.
    let tz = "Asia/Singapore";
    let next = next_fire_in(&row, tz, at("2026-11-25T00:30:00Z"));
    assert_eq!(next, Some(at("2026-11-25T02:00:00Z")));
    // And again once that one has fired.
    let after = next_fire_in(&row, tz, at("2026-11-25T02:01:00Z"));
    assert_eq!(after, Some(at("2026-11-25T04:00:00Z")));
}

#[test]
fn next_fire_of_a_one_shot_is_its_stated_time() {
    let mut s = claude();
    let set = Utc::now();
    apply_call(
        &mut s,
        call("w1", "ScheduleWakeup", json!({"delaySeconds":600}), None),
    );
    let row = &s.async_tasks[WAKEUP_TASK_ID];
    let at = next_fire(row, set).unwrap();
    assert!(at >= set + Duration::seconds(600));
    assert!(at <= Utc::now() + Duration::seconds(600));
    // Inside its grace it still says when it was due.
    assert_eq!(next_fire(row, at + Duration::minutes(1)), Some(at));
}

#[test]
fn a_human_rule_with_a_stale_time_has_no_next_fire() {
    let mut s = SessionState::new("c".into(), AgentType::Grok, None, "main".into(), None);
    s.apply_event(&grok_schedule_event("scheduled_task_created", &grok_created()).unwrap());
    let row = s.async_tasks.values().next().unwrap();
    // A fixed moment well after the sample's stated 2026-11-06 time, so
    // the test does not depend on the day it runs.
    let later = DateTime::parse_from_rfc3339("2026-12-06T00:00:00Z").unwrap();
    assert_eq!(next_fire(row, later.with_timezone(&Utc)), None);
}

#[test]
fn stopping_a_schedule_row_releases_the_connection() {
    let mut s = claude();
    apply_call(
        &mut s,
        cron_create("tc1", json!({"cron":"0 */2 * * *"}), "a1b2c3d4"),
    );
    let key = "claude-cron:a1b2c3d4";
    assert!(s.async_tasks[key].can_stop, "the strip offers a stop");
    assert!(is_schedule_row(&s, key));
    let stop = release(&s, key).expect("a live schedule row");
    s.apply_event(&stop);
    assert_eq!(blocker(&s, Utc::now()), None);
    // Stopped once there is nothing left to release; a row that is no
    // schedule goes to the adapter.
    assert!(release(&s, key).is_none());
    assert!(!is_schedule_row(&s, "bash-1"));
}

#[test]
fn a_grok_fire_after_stop_keeps_the_row_stopped() {
    let mut s = SessionState::new("c".into(), AgentType::Grok, None, "main".into(), None);
    s.apply_event(&grok_schedule_event("scheduled_task_created", &grok_created()).unwrap());
    let key = "grok-schedule:01a1aba0-edd4-7393-9aca-7f25f1a31809";
    let now = Utc::now();
    assert!(holds_connection(&s, now));
    let stop = release(&s, key).expect("a live schedule row");
    s.apply_event(&stop);
    assert!(!holds_connection(&s, now));

    let fired = json!({"sessionUpdate":"scheduled_task_fired",
                       "task_id":"01a1aba0-edd4-7393-9aca-7f25f1a31809",
                       "next_fire_at":"2026-11-07T12:13:33Z"});
    s.apply_event(&grok_schedule_event("scheduled_task_fired", &fired).unwrap());
    assert_eq!(s.async_tasks[key].state, "stopped");
    assert!(!is_pending(&s.async_tasks[key], now));
    assert!(!holds_connection(&s, now));
}

/// Start `session` on `s` and apply what it brings back, the way the event
/// bridge does.
fn start(s: &mut SessionState, session: &str) {
    let started = AcpEvent::SessionStarted {
        session_id: session.into(),
    };
    s.apply_event(&started);
    for next in restored_followup(s, &started) {
        s.apply_event(&next);
    }
}

#[test]
fn a_resumed_sessions_durable_cron_holds_until_deleted() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join(".claude")).unwrap();
    let created = Utc::now().timestamp_millis();
    let tasks = json!({"tasks":[
        {"id":"dur00001","cron":"0 * * * *","prompt":"hourly patrol","createdAt":created,
         "recurring":true,"createdBySessionId":"sess-1"},
    ]});
    std::fs::write(
        dir.path().join(".claude/scheduled_tasks.json"),
        tasks.to_string(),
    )
    .unwrap();
    let mut s = SessionState::new(
        "c".into(),
        AgentType::ClaudeCode,
        Some(dir.path().to_path_buf()),
        "main".into(),
        None,
    );

    start(&mut s, "sess-1");
    let row = &s.async_tasks["claude-cron:dur00001"];
    assert_eq!(row.task_type, SCHEDULE_TASK_TYPE);
    assert_eq!(row.phase.as_deref(), Some("0 * * * *"));
    let later = Utc::now() + background_keepalive_max_age() + Duration::hours(3);
    assert_eq!(blocker(&s, later), Some(ConnectionBusy::Scheduled));

    // Stopped by the user, a repeated start does not bring it back.
    s.apply_event(&release(&s, "claude-cron:dur00001").unwrap());
    start(&mut s, "sess-1");
    assert_eq!(blocker(&s, later), None);

    // Restored again on a fresh connection, and the agent's own
    // `CronDelete` ends it like a row it created here.
    let mut s = SessionState::new(
        "c2".into(),
        AgentType::ClaudeCode,
        Some(dir.path().to_path_buf()),
        "main".into(),
        None,
    );
    start(&mut s, "sess-1");
    assert_eq!(blocker(&s, later), Some(ConnectionBusy::Scheduled));
    apply_call(
        &mut s,
        call("tc1", "CronDelete", json!({"id":"dur00001"}), None),
    );
    assert_eq!(blocker(&s, later), None);

    // Another session in the same project does not run it.
    let mut other = SessionState::new(
        "c3".into(),
        AgentType::ClaudeCode,
        Some(dir.path().to_path_buf()),
        "main".into(),
        None,
    );
    start(&mut other, "sess-2");
    assert!(other.async_tasks.is_empty());
    // Nor does another agent reading the same directory.
    let mut grok = SessionState::new(
        "c4".into(),
        AgentType::Grok,
        Some(dir.path().to_path_buf()),
        "main".into(),
        None,
    );
    start(&mut grok, "sess-1");
    assert!(grok.async_tasks.is_empty());
}

// ── Sidebar reading (this fork's `background_pending`, upstream's
// `display_status`) ──────────────────────────────────────────────────────────

fn schedule_row(task_id: &str, summary: &str) -> AcpEvent {
    AcpEvent::AsyncTask {
        delta: serde_json::from_value(json!({
            "task_id": task_id, "spawned": true, "name": "patrol",
            "task_type": "schedule", "state": "scheduled", "summary": summary
        }))
        .unwrap(),
    }
}

#[test]
fn a_schedule_only_wait_names_its_next_fire() {
    let mut s = claude();
    s.apply_event(&schedule_row("claude-wakeup", "2099-01-01T08:00:00+00:00"));
    assert_eq!(s.background_pending(), (1, vec!["patrol".to_string()]));
    let tasks = s.background_pending_tasks();
    assert_eq!(tasks.len(), 1);
    assert!(tasks[0].scheduled);
    let next = tasks[0].next_fire_at.as_deref();
    assert_eq!(next, Some("2099-01-01T08:00:00+00:00"));
    assert!(s.waits_on_schedules_only());
    // Not background work: no progress window, its own hold instead.
    assert!(!s.has_live_async_task(Utc::now()));
    assert!(!s.has_active_background_work(Utc::now()));

    // Beside other background work it is no schedule-only wait.
    s.apply_event(&AcpEvent::AsyncTask {
        delta: serde_json::from_value(json!({
            "task_id": "bash-1", "spawned": true, "name": "pnpm test",
            "task_type": "shell", "state": "running"
        }))
        .unwrap(),
    });
    assert!(!s.waits_on_schedules_only());
    assert!(!s.background_pending_tasks()[0].scheduled);
    assert!(s.has_live_async_task(Utc::now()));
}

#[test]
fn a_one_shot_past_its_time_is_no_longer_pending() {
    let mut s = claude();
    s.apply_event(&schedule_row("claude-wakeup", "2000-01-01T08:00:00+00:00"));
    assert_eq!(s.background_pending(), (0, vec![]));
    assert!(s.background_pending_tasks().is_empty());
    assert!(!s.waits_on_schedules_only());
    assert_eq!(blocker(&s, Utc::now()), None);
}

// ── 智能体自己开的一轮收尾（#1747）──────────────────────────────────────────────

/// 定时任务到点后 Claude Code 0.97+ 自己开的一轮，报成一条 `turn` 行。
fn autonomous_turn(task_id: &str) -> AcpEvent {
    AcpEvent::AsyncTask {
        delta: serde_json::from_value(json!({
            "task_id": task_id, "spawned": true, "name": "Claude is working",
            "task_type": "turn", "state": "running", "can_stop": true,
            "description": "回复当前时间"
        }))
        .unwrap(),
    }
}

/// 像 event bridge 那样：应用事件，再应用它带出来的后续事件。
fn apply_with_followups(s: &mut SessionState, event: &AcpEvent) {
    s.apply_event(event);
    let mut queue: std::collections::VecDeque<AcpEvent> = followups(s, event).into();
    while let Some(next) = queue.pop_front() {
        s.apply_event(&next);
        queue.extend(followups(s, &next));
    }
}

#[test]
fn a_finished_autonomous_turn_leaves_only_the_schedule_waiting() {
    let turn_complete = AcpEvent::TurnComplete {
        session_id: "s".into(),
        stop_reason: "end_turn".into(),
        agent_type: "claude_code".into(),
    };
    // 两种确实结束了的情况：这条连接上一轮 TurnComplete（走 followups），
    // watcher 读到这一轮的结束记录（run_watch 调 close_autonomous_turns）。
    for via_turn_complete in [true, false] {
        let mut s = claude();
        s.apply_event(&schedule_row("cron-1", "2099-01-01T08:00:00+00:00"));
        s.apply_event(&autonomous_turn("autonomous-turn-1"));
        assert!(!s.waits_on_schedules_only());

        // 这一轮还在跑时，开始的边不收尾。
        apply_with_followups(&mut s, &AcpEvent::BackgroundTurn { running: true });
        assert_eq!(s.background_pending().0, 2);

        // 适配器没发结束帧，这一轮结束了：codeg 自己把 turn 行收掉。
        if via_turn_complete {
            apply_with_followups(&mut s, &turn_complete);
        } else {
            apply_with_followups(&mut s, &AcpEvent::BackgroundTurn { running: false });
            for close in close_autonomous_turns(&s) {
                apply_with_followups(&mut s, &close);
            }
        }
        assert_eq!(
            s.async_tasks
                .get("autonomous-turn-1")
                .map(|r| r.state.as_str()),
            Some("completed"),
            "via_turn_complete={via_turn_complete}"
        );
        assert_eq!(s.background_pending(), (1, vec!["patrol".to_string()]));
        let tasks = s.background_pending_tasks();
        assert_eq!(tasks.len(), 1);
        assert!(tasks[0].scheduled);
        assert!(s.waits_on_schedules_only());
        // 定时任务行不受影响。
        assert_eq!(
            s.async_tasks.get("cron-1").map(|r| r.state.as_str()),
            Some("scheduled")
        );
        // 已经收尾的不再重复发。
        assert!(followups(&s, &turn_complete).is_empty());
        assert!(close_autonomous_turns(&s).is_empty());
    }
}

/// watcher 半小时没读到新记录也会发 BackgroundTurn{running:false}（超时），
/// 那时智能体可能还在跑一个长命令：光这条边不能把 turn 行收掉（审查意见，#1747）。
#[test]
fn a_background_turn_end_edge_alone_leaves_the_turn_row_running() {
    let mut s = claude();
    s.apply_event(&schedule_row("cron-1", "2099-01-01T08:00:00+00:00"));
    s.apply_event(&autonomous_turn("autonomous-turn-1"));
    apply_with_followups(&mut s, &AcpEvent::BackgroundTurn { running: true });
    apply_with_followups(&mut s, &AcpEvent::BackgroundTurn { running: false });
    assert_eq!(
        s.async_tasks
            .get("autonomous-turn-1")
            .map(|r| r.state.as_str()),
        Some("running")
    );
    assert_eq!(s.background_pending().0, 2);
}

/// #2826：Claude 的「清除目标」停掉这一轮再发「/goal clear」，CLI 中间自己开的
/// 一轮被打断后没有结束帧，也没有 TurnComplete。目标清掉了、回合也没在跑，
/// 就不会再有它自己开的一轮：GoalActive{false} 把还开着的 turn 行收掉。
#[test]
fn a_cleared_goal_closes_the_open_autonomous_turn_when_idle() {
    let goal_ended = AcpEvent::GoalActive { goal_active: false };
    let mut s = claude();
    s.status = ConnectionStatus::Connected;
    s.goal_active = true;
    s.apply_event(&autonomous_turn("autonomous-turn-1"));
    apply_with_followups(&mut s, &goal_ended);
    assert_eq!(
        s.async_tasks
            .get("autonomous-turn-1")
            .map(|r| r.state.as_str()),
        Some("completed")
    );
    assert!(followups(&s, &goal_ended).is_empty());

    // 回合还在跑（这一轮可能就是它）时不收，等 TurnComplete 收。
    let mut s = claude();
    s.status = ConnectionStatus::Prompting;
    s.goal_active = true;
    s.apply_event(&autonomous_turn("autonomous-turn-2"));
    assert!(followups(&s, &goal_ended).is_empty());
    // 目标还在跑也不收。
    s.status = ConnectionStatus::Connected;
    assert!(followups(&s, &AcpEvent::GoalActive { goal_active: true }).is_empty());
}

/// #1747：定时任务到点、智能体自己开的那一轮还在跑时，列给前端的后台任务把 turn 行
/// 标成 `autonomous_turn`，前端据此仍显示「定时任务执行中」，不退回「等待后台任务」。
/// watcher 那边还有别的后台任务（这一轮放到后台的命令）时不标，照旧是普通的等待。
#[test]
fn a_firing_schedule_marks_its_autonomous_turn_row() {
    let mut s = claude();
    s.apply_event(&schedule_row("cron-1", "2099-01-01T08:00:00+00:00"));
    s.apply_event(&autonomous_turn("autonomous-turn-1"));
    let tasks = s.background_pending_tasks();
    assert_eq!(tasks.len(), 2);
    let turn = tasks
        .iter()
        .find(|t| t.task_id == "autonomous-turn-1")
        .unwrap();
    assert!(turn.autonomous_turn);
    assert!(!turn.scheduled);
    let cron = tasks.iter().find(|t| t.task_id == "cron-1").unwrap();
    assert!(cron.scheduled);
    assert!(!cron.autonomous_turn);

    s.background_outstanding = 1;
    assert!(s
        .background_pending_tasks()
        .iter()
        .all(|t| !t.autonomous_turn));
}

/// #1747：watcher 那边的后台任务在 0 和 1 之间变（这一轮起了后台命令、或者它先结单）时，
/// 定时任务加 turn 行的读数也要跟着变：广播只比较条数和任务名，条数一直是 2，任务名
/// 不变就不发，别的窗口会一直卡在「定时任务执行中」或沙漏上。
#[test]
fn a_firing_schedule_reading_changes_with_the_watcher_tasks() {
    let mut s = claude();
    s.apply_event(&schedule_row("cron-1", "2099-01-01T08:00:00+00:00"));
    s.apply_event(&autonomous_turn("autonomous-turn-1"));
    let firing = s.background_pending();
    s.background_outstanding = 1;
    let busy = s.background_pending();
    assert_eq!(firing.0, busy.0);
    assert_ne!(firing, busy);
    s.background_outstanding = 0;
    assert_eq!(s.background_pending(), firing);
}
