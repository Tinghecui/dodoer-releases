//! The durable schedules a resumed Claude Code session brings back. Ported
//! from jenny/dodoer (`acp/agents/claude_code/scheduled_tasks.rs`, upstream
//! #1176 PR2).
//!
//! `CronCreate` with `durable: true` writes the task to
//! `<project>/.claude/scheduled_tasks.json`, and a later CLI run on the same
//! session reads it back and fires it, with no tool call codeg could see.
//! Shape, as Claude Code 2.1 writes it:
//!
//! ```json
//! {"tasks":[{"id":"7f3a2b1c","cron":"0 * * * *","prompt":"patrol",
//!            "createdAt":1764000000000,"recurring":true,
//!            "createdBySessionId":"<session uuid>", ...}]}
//! ```
//!
//! What the CLI does with them, and so what counts here:
//! * a task runs only in the session named by `createdBySessionId`;
//! * a one-shot (no `recurring`) fires at the first match of its cron after
//!   `createdAt`; one whose time passed while no CLI ran is dropped from the
//!   file on resume, not fired;
//! * a recurring task ages out 7 days after `createdAt` unless `permanent`.

use std::path::Path;

use chrono::{DateTime, Duration, TimeZone, Utc};
use serde_json::Value;

use super::{one_shot_fire, RestoredSchedule};

const FILE: &str = ".claude/scheduled_tasks.json";
/// Claude Code's `recurringMaxAgeMs` default.
const RECURRING_MAX_AGE_DAYS: i64 = 7;

/// The durable schedules `session_id` will still fire after `now`. A file that
/// is missing or unreadable means none.
pub(super) fn restored(cwd: &Path, session_id: &str, now: DateTime<Utc>) -> Vec<RestoredSchedule> {
    let Ok(text) = std::fs::read_to_string(cwd.join(FILE)) else {
        return Vec::new();
    };
    let timezone = crate::acp::chat_authoring::local_timezone();
    parse(&text, session_id, &timezone, now)
}

fn parse(
    text: &str,
    session_id: &str,
    timezone: &str,
    now: DateTime<Utc>,
) -> Vec<RestoredSchedule> {
    let Ok(file) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    let Some(tasks) = file.get("tasks").and_then(Value::as_array) else {
        return Vec::new();
    };
    tasks
        .iter()
        .filter(|t| t.get("createdBySessionId").and_then(Value::as_str) == Some(session_id))
        .filter_map(|t| task(t, timezone, now))
        .collect()
}

fn task(t: &Value, timezone: &str, now: DateTime<Utc>) -> Option<RestoredSchedule> {
    let id = t.get("id")?.as_str()?;
    let cron = t.get("cron")?.as_str()?.trim();
    let created = Utc
        .timestamp_millis_opt(t.get("createdAt")?.as_f64()? as i64)
        .single()?;
    let flag = |k: &str| t.get(k).and_then(Value::as_bool) == Some(true);
    let (rule, next_fire) = if flag("recurring") {
        let aged = now - created >= Duration::days(RECURRING_MAX_AGE_DAYS);
        if aged && !flag("permanent") {
            return None;
        }
        (Some(cron.to_string()), None)
    } else {
        let at = one_shot_fire(cron, timezone, created).filter(|at| *at > now)?;
        (None, Some(at))
    };
    Some(RestoredSchedule {
        // The id `CronCreate`'s own row uses, so `CronDelete` ends this one.
        task_id: format!("claude-cron:{id}"),
        prompt: t.get("prompt").and_then(Value::as_str).map(str::to_string),
        rule,
        next_fire,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SID: &str = "11111111-2222-3333-4444-555555555555";

    fn at(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }

    fn file(tasks: Value) -> String {
        json!({ "tasks": tasks }).to_string()
    }

    #[test]
    fn keeps_this_sessions_live_tasks_only() {
        let now = at("2026-11-27T08:00:00Z");
        let created = at("2026-11-26T08:00:00Z").timestamp_millis();
        let text = file(json!([
            {"id":"hourly01","cron":"0 * * * *","prompt":"patrol","createdAt":created,
             "recurring":true,"createdBySessionId":SID,"createdByPid":1},
            {"id":"other001","cron":"0 * * * *","prompt":"x","createdAt":created,
             "recurring":true,"createdBySessionId":"someone-else"},
            {"id":"noowner1","cron":"0 * * * *","prompt":"x","createdAt":created,"recurring":true},
            {"id":"bad00001","prompt":"no cron","createdAt":created,"createdBySessionId":SID},
        ]));
        let got = parse(&text, SID, "UTC", now);
        assert_eq!(
            got,
            vec![RestoredSchedule {
                task_id: "claude-cron:hourly01".into(),
                prompt: Some("patrol".into()),
                rule: Some("0 * * * *".into()),
                next_fire: None,
            }]
        );
    }

    #[test]
    fn a_one_shot_counts_until_its_time_has_passed() {
        let created = at("2026-11-27T07:10:00Z").timestamp_millis();
        let text = file(json!([
            {"id":"once0001","cron":"30 9 * * *","prompt":"once","createdAt":created,
             "createdBySessionId":SID},
        ]));
        let got = parse(&text, SID, "UTC", at("2026-11-27T08:00:00Z"));
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].rule, None);
        assert_eq!(got[0].next_fire, Some(at("2026-11-27T09:30:00Z")));
        // Missed while no CLI ran: the CLI drops it rather than firing it.
        assert!(parse(&text, SID, "UTC", at("2026-11-27T09:31:00Z")).is_empty());
    }

    #[test]
    fn a_recurring_task_ages_out_after_seven_days_unless_permanent() {
        let created = at("2026-11-20T08:00:00Z").timestamp_millis();
        let text = |permanent: bool| {
            file(json!([
                {"id":"old00001","cron":"0 * * * *","prompt":"p","createdAt":created,
                 "recurring":true,"permanent":permanent,"createdBySessionId":SID},
            ]))
        };
        let now = at("2026-11-27T08:00:01Z");
        assert!(parse(&text(false), SID, "UTC", now).is_empty());
        assert_eq!(parse(&text(true), SID, "UTC", now).len(), 1);
        assert_eq!(
            parse(&text(false), SID, "UTC", at("2026-11-27T07:59:00Z")).len(),
            1
        );
    }

    #[test]
    fn a_missing_or_broken_file_has_no_tasks() {
        let dir = tempfile::tempdir().unwrap();
        assert!(restored(dir.path(), SID, Utc::now()).is_empty());
        std::fs::create_dir_all(dir.path().join(".claude")).unwrap();
        std::fs::write(dir.path().join(FILE), "{not json").unwrap();
        assert!(restored(dir.path(), SID, Utc::now()).is_empty());
    }
}
