//! `codeg-cli automations`: the saved automations, listed and run now.
//!
//! A run goes through the automation engine, which only one runtime of a data
//! directory drives (the first to start); listing reads the database and
//! works on any. `run` answers once the run is under way — its prompt queued,
//! or, for an automation that queues a work task, the task queued, which is
//! where such a run ends.

use std::time::Duration;

use crate::db::error::DbError;
use crate::db::service::automation_service;
use crate::db::AppDatabase;
use crate::models::automation::{AutomationConfig, AutomationInfo, AutomationRunInfo};
use crate::web::event_bridge::EventEmitter;

use super::service::CliError;
use super::wire::{
    self, AutomationEntry, AutomationRunEntry, AutomationRunGetRequest, AutomationRunState,
    AutomationRunsRequest, AutomationRunsResponse, AUTOMATION_RUNS_DEFAULT_LIMIT,
    AUTOMATION_RUNS_MAX_LIMIT, EVENT_VERSION,
};

/// Longest a `cli_automation_run_get` waits, and how often it looks.
const MAX_WAIT: Duration = Duration::from_secs(25);
const LOOK_EVERY: Duration = Duration::from_millis(500);

pub async fn list(db: &AppDatabase) -> Result<Vec<AutomationEntry>, CliError> {
    let automations = crate::commands::automation::automation_list_core(db)
        .await
        .map_err(|e| CliError::execution("automations_unavailable", e.to_string()))?;
    Ok(automations.into_iter().map(entry_of).collect())
}

fn entry_of(a: AutomationInfo) -> AutomationEntry {
    let action = serde_json::from_value::<AutomationConfig>(a.config.clone())
        .map(|c| c.action)
        .unwrap_or_default();
    AutomationEntry {
        id: a.id,
        name: a.name,
        enabled: a.enabled,
        trigger: name_of(&a.trigger_kind),
        cron: a.cron,
        agent: a.agent_type,
        action: name_of(&action),
        last_run_status: a.last_run_status,
        last_run_at: a.last_run_at.map(|t| t.to_rfc3339()),
        next_run_at: a.next_run_at.map(|t| t.to_rfc3339()),
    }
}

fn unknown_automation(id: i32) -> CliError {
    CliError::usage("unknown_automation", format!("no automation {id}"))
        .with_next_steps(["codeg-cli automations".to_string()])
}

/// Cowork fork: switch automation `id` on or off, as its switch on the
/// Automations page does — through the same core, so the page hears of it and
/// `next_run_at` follows the same rule (the next fire time when a schedule is
/// switched on; none when off, or for a manual automation).
pub async fn set_enabled(
    db: &AppDatabase,
    emitter: &EventEmitter,
    id: i32,
    enabled: bool,
) -> Result<AutomationEntry, CliError> {
    crate::commands::automation::automation_set_enabled_core(emitter, db, id, enabled)
        .await
        .map(entry_of)
        .map_err(|e| match e {
            DbError::NotFound(_) => unknown_automation(id),
            // A schedule that never fires again cannot be switched on.
            e @ (DbError::InvalidCron(_) | DbError::Validation(_)) => {
                CliError::usage("cannot_enable", e.to_string())
            }
            e => CliError::execution("automations_unavailable", e.to_string()),
        })
}

/// Cowork fork: a page of automation `id`'s runs, newest first.
pub async fn runs(
    db: &AppDatabase,
    req: &AutomationRunsRequest,
) -> Result<AutomationRunsResponse, CliError> {
    let id = req.automation_id;
    if req.limit == Some(0) {
        return Err(CliError::usage("bad_limit", "limit must be at least 1"));
    }
    let limit = req
        .limit
        .unwrap_or(AUTOMATION_RUNS_DEFAULT_LIMIT)
        .min(AUTOMATION_RUNS_MAX_LIMIT);
    crate::commands::automation::automation_get_core(db, id)
        .await
        .map_err(|e| match e {
            DbError::NotFound(_) => unknown_automation(id),
            e => CliError::execution("automations_unavailable", e.to_string()),
        })?;
    let runs = crate::commands::automation::automation_runs_page_core(
        db,
        id,
        u64::from(limit),
        req.before_run_id,
    )
    .await
    .map_err(|e| CliError::execution("automations_unavailable", e.to_string()))?;
    // A full page may have more behind it; a short one is the last.
    let next_before_run_id = if runs.len() as u64 == u64::from(limit) {
        runs.last().map(|r| r.id)
    } else {
        None
    };
    Ok(AutomationRunsResponse {
        v: EVENT_VERSION,
        kind: "automation_runs".into(),
        automation_id: id,
        runs: runs.into_iter().map(run_entry_of).collect(),
        next_before_run_id,
    })
}

fn run_entry_of(run: AutomationRunInfo) -> AutomationRunEntry {
    let time = |t: Option<chrono::DateTime<chrono::Utc>>| t.map(|t| t.to_rfc3339());
    AutomationRunEntry {
        run_id: run.id,
        status: name_of(&run.status),
        trigger: run.trigger,
        scheduled_for: time(run.scheduled_for),
        started_at: time(run.started_at),
        ended_at: time(run.ended_at),
        created_at: run.created_at.to_rfc3339(),
        conversation_id: run.conversation_id,
        link: run.conversation_id.map(wire::session_link),
        stop_reason: run.stop_reason,
        error: run.error,
        summary: run.summary,
    }
}

/// Run automation `id` now, as its "Run now" button does.
pub async fn run(db: &AppDatabase, id: i32) -> Result<AutomationRunState, CliError> {
    // Told apart before the engine is asked: its errors all read alike.
    crate::commands::automation::automation_get_core(db, id)
        .await
        .map_err(|_| unknown_automation(id))?;
    if crate::automation::engine().is_none() {
        return Err(CliError::incompatible(
            "automations_elsewhere",
            "this codeg does not run automations: another codeg using the same data directory \
             does (the first of them to start)",
        )
        .with_next_steps([
            "--runtime desktop".to_string(),
            "--runtime server".to_string(),
        ]));
    }
    let active = automation_service::has_active_run(&db.conn, id)
        .await
        .unwrap_or(false);
    if active {
        return Err(CliError::execution(
            "automation_busy",
            format!("automation {id} is running already; a run starts once the last one ended"),
        ));
    }
    // On its own task: a client that goes away drops this handler, and with
    // it an awaited launch half-way — its prompt never sent, its run row
    // left running, the automation busy until the next reconcile.
    let launched =
        tokio::spawn(async move { crate::commands::automation::automation_run_now_core(id).await });
    let run_id = launched
        .await
        .map_err(|e| CliError::execution("automation_failed", e.to_string()))?
        .map_err(|e| CliError::execution("automation_failed", e.to_string()))?;
    get(db, run_id).await
}

/// Automation run `run_id`, waited for (up to `waitMs`) to end.
pub async fn get_waiting(
    db: &AppDatabase,
    req: &AutomationRunGetRequest,
) -> Result<AutomationRunState, CliError> {
    let wait = Duration::from_millis(req.wait_ms.unwrap_or(0)).min(MAX_WAIT);
    let deadline = tokio::time::Instant::now() + wait;
    loop {
        let state = get(db, req.run_id).await?;
        let now = tokio::time::Instant::now();
        if state.is_over() || now >= deadline {
            return Ok(state);
        }
        tokio::time::sleep(LOOK_EVERY.min(deadline - now)).await;
    }
}

async fn get(db: &AppDatabase, run_id: i32) -> Result<AutomationRunState, CliError> {
    let run = automation_service::get_run(&db.conn, run_id)
        .await
        .map_err(|e| CliError::execution("automations_unavailable", e.to_string()))?
        .ok_or_else(|| {
            CliError::unavailable(
                "run_not_found",
                format!("this codeg has no automation run {run_id}"),
            )
        })?;
    Ok(state_of(run))
}

fn state_of(run: AutomationRunInfo) -> AutomationRunState {
    // Only a run that queued a task ends without a conversation of its own:
    // an agent's reply that happens to read like that summary is no task.
    let queued_a_task = run.conversation_id.is_none()
        && run.status == crate::models::automation::AutomationRunStatus::Succeeded;
    let task_id = run
        .summary
        .as_deref()
        .filter(|_| queued_a_task)
        .and_then(crate::automation::engine::queued_task_id);
    AutomationRunState {
        v: EVENT_VERSION,
        kind: "automation_run".into(),
        automation_id: run.automation_id,
        run_id: run.id,
        status: name_of(&run.status),
        conversation_id: run.conversation_id,
        link: run.conversation_id.map(wire::session_link),
        task_id,
        summary: run.summary,
        error: run.error,
    }
}

/// How `value` reads on the wire: `succeeded`, `enqueue_task`, …
fn name_of(value: &impl serde::Serialize) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_helpers;
    use crate::models::automation::AutomationRunStatus;

    fn run_info(status: AutomationRunStatus, summary: Option<&str>) -> AutomationRunInfo {
        AutomationRunInfo {
            id: 41,
            automation_id: 3,
            status,
            trigger: "manual".into(),
            scheduled_for: None,
            started_at: None,
            ended_at: None,
            conversation_id: Some(214),
            worktree_folder_id: None,
            stop_reason: None,
            error: None,
            summary: summary.map(str::to_owned),
            created_at: chrono::Utc::now(),
        }
    }

    #[test]
    fn a_run_reads_as_the_cli_prints_it() {
        let state = state_of(run_info(AutomationRunStatus::Succeeded, Some("all good")));
        assert_eq!(state.status, "succeeded");
        assert!(state.is_over());
        assert_eq!(state.link.as_deref(), Some("codeg://session/214"));
        assert_eq!(state.task_id, None);
        let json = serde_json::to_value(&state).unwrap();
        assert_eq!(json["type"], "automation_run");
        assert_eq!(json["v"], 1);
        assert!(!state_of(run_info(AutomationRunStatus::Running, None)).is_over());
    }

    /// An automation that queues a work task ends with the task queued; the
    /// task's id is what the CLI hands on.
    #[test]
    fn a_queued_tasks_id_is_read_back_from_its_run() {
        let summary = crate::automation::engine::queued_task_summary(17, "Nightly triage");
        let mut queued = run_info(AutomationRunStatus::Succeeded, Some(&summary));
        queued.conversation_id = None;
        let state = state_of(queued);
        assert_eq!(state.task_id, Some(17));
        assert_eq!(state.summary.as_deref(), Some(summary.as_str()));
        // A session whose reply merely reads like it queued no task.
        let session = state_of(run_info(AutomationRunStatus::Succeeded, Some(&summary)));
        assert_eq!(session.task_id, None);
    }

    #[tokio::test]
    async fn an_automation_that_does_not_exist_is_a_usage_error() {
        let db = test_helpers::fresh_in_memory_db().await;
        let err = run(&db, 999).await.unwrap_err();
        assert_eq!(err.body.error.code, "unknown_automation");
        assert_eq!(err.status, 400);
        let err = get_waiting(
            &db,
            &AutomationRunGetRequest {
                run_id: 5,
                wait_ms: None,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.body.error.code, "run_not_found");
        assert!(list(&db).await.unwrap().is_empty());
        let err = set_enabled(&db, &EventEmitter::Noop, 999, true)
            .await
            .unwrap_err();
        assert_eq!(err.body.error.code, "unknown_automation");
        assert_eq!(err.status, 400);
        let err = runs(
            &db,
            &AutomationRunsRequest {
                automation_id: 999,
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.body.error.code, "unknown_automation");
    }

    fn draft(cron: Option<&str>, enabled: bool) -> crate::models::AutomationDraft {
        use crate::db::entities::automation::TriggerKind;
        crate::models::AutomationDraft {
            name: "nightly".into(),
            enabled,
            trigger_kind: if cron.is_some() {
                TriggerKind::Schedule
            } else {
                TriggerKind::Manual
            },
            cron: cron.map(str::to_owned),
            timezone: "UTC".into(),
            agent_type: "claude_code".into(),
            root_folder_id: None,
            isolation: crate::models::IsolationMode::WorktreePerRun,
            branch: None,
            is_remote_branch: false,
            config: serde_json::json!({ "display_text": "do it", "prompt_blocks": [] }),
        }
    }

    /// Switching on schedules the next fire, switching off clears it — the
    /// Automations page's own rule, since both go through one core.
    #[tokio::test]
    async fn enable_and_disable_follow_the_pages_switch() {
        let db = test_helpers::fresh_in_memory_db().await;
        let a = automation_service::create(&db.conn, draft(Some("0 3 * * *"), false))
            .await
            .unwrap();
        assert!(a.next_run_at.is_none());

        let on = set_enabled(&db, &EventEmitter::Noop, a.id, true)
            .await
            .unwrap();
        assert!(on.enabled);
        assert!(on.next_run_at.is_some());
        let stored = automation_service::get(&db.conn, a.id).await.unwrap();
        assert!(stored.enabled);
        assert!(stored.next_run_at.is_some());

        let off = set_enabled(&db, &EventEmitter::Noop, a.id, false)
            .await
            .unwrap();
        assert!(!off.enabled);
        assert!(off.next_run_at.is_none());
        assert!(automation_service::get(&db.conn, a.id)
            .await
            .unwrap()
            .next_run_at
            .is_none());

        // A manual automation has no next fire either way.
        let m = automation_service::create(&db.conn, draft(None, false))
            .await
            .unwrap();
        let on = set_enabled(&db, &EventEmitter::Noop, m.id, true)
            .await
            .unwrap();
        assert!(on.enabled);
        assert!(on.next_run_at.is_none());
        assert_eq!(on.trigger, "manual");
    }

    #[tokio::test]
    async fn runs_page_back_newest_first() {
        let db = test_helpers::fresh_in_memory_db().await;
        let a = automation_service::create(&db.conn, draft(None, true))
            .await
            .unwrap();
        let mut ids = Vec::new();
        for _ in 0..5 {
            let run = automation_service::start_run(&db.conn, a.id, "manual", None)
                .await
                .unwrap();
            automation_service::settle_run(
                &db.conn,
                run.id,
                AutomationRunStatus::Failed,
                Some("error".into()),
                Some(format!("broke on run {}", run.id)),
                Some("half done".into()),
            )
            .await
            .unwrap();
            ids.push(run.id);
        }
        ids.reverse();

        let page = |limit: Option<u32>, before_run_id: Option<i32>| AutomationRunsRequest {
            automation_id: a.id,
            limit,
            before_run_id,
        };
        let first = runs(&db, &page(Some(2), None)).await.unwrap();
        assert_eq!(first.kind, "automation_runs");
        let got: Vec<i32> = first.runs.iter().map(|r| r.run_id).collect();
        assert_eq!(got, ids[..2]);
        assert_eq!(first.next_before_run_id, Some(ids[1]));
        let run = &first.runs[0];
        assert_eq!(run.status, "failed");
        assert_eq!(run.trigger, "manual");
        assert_eq!(run.stop_reason.as_deref(), Some("error"));
        assert_eq!(run.error, Some(format!("broke on run {}", ids[0])));
        assert_eq!(run.summary.as_deref(), Some("half done"));
        assert!(run.started_at.is_some() && run.ended_at.is_some());

        let second = runs(&db, &page(Some(2), first.next_before_run_id))
            .await
            .unwrap();
        let got: Vec<i32> = second.runs.iter().map(|r| r.run_id).collect();
        assert_eq!(got, ids[2..4]);
        let last = runs(&db, &page(Some(2), second.next_before_run_id))
            .await
            .unwrap();
        let got: Vec<i32> = last.runs.iter().map(|r| r.run_id).collect();
        assert_eq!(got, ids[4..]);
        // A short page is the last one.
        assert_eq!(last.next_before_run_id, None);

        // No limit: the default, which covers all five here.
        let all = runs(&db, &page(None, None)).await.unwrap();
        assert_eq!(all.runs.len(), 5);
        assert_eq!(all.next_before_run_id, None);
        // Too big a limit is read as the most there is, not refused.
        assert!(runs(&db, &page(Some(10_000), None)).await.is_ok());
        let err = runs(&db, &page(Some(0), None)).await.unwrap_err();
        assert_eq!(err.body.error.code, "bad_limit");
    }
}
