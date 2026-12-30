//! An automation run whose turn ends on a temporary API failure is held for
//! auto-resume and fails, never succeeds, when that gives up (#1192).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::Mutex;

use super::super::AutomationEngine;
use crate::acp::manager::ConnectionManager;
use crate::acp::types::{AcpEvent, EventEnvelope, SessionFailureRecord};
use crate::acp::{EventBusMetrics, InternalEventBus};
use crate::auto_resume::unattended::GIVE_UP_GRACE;
use crate::auto_resume::unattended_tests::{record, temporary_failure};
use crate::db::service::automation_service;
use crate::db::test_helpers::fresh_in_memory_db;
use crate::models::{AgentType, AutomationRunInfo, AutomationRunStatus, IsolationMode};
use crate::web::event_bridge::EventEmitter;

/// An engine over an in-memory database. Built directly, not through
/// `build_engine`: that one also sets the process-global engine.
async fn engine() -> (Arc<AutomationEngine>, tempfile::TempDir) {
    let dir = tempfile::tempdir().expect("temp dir");
    let lock = std::fs::File::create(dir.path().join("engine.lock")).expect("lock file");
    let metrics = Arc::new(EventBusMetrics::default());
    let engine = Arc::new(AutomationEngine {
        db: fresh_in_memory_db().await,
        manager: ConnectionManager::new(),
        emitter: EventEmitter::Noop,
        bus: Arc::new(InternalEventBus::new(metrics)),
        data_dir: dir.path().to_path_buf(),
        index: Arc::new(Mutex::new(HashMap::new())),
        automation_locks: Arc::new(Mutex::new(HashMap::new())),
        root_locks: Arc::new(Mutex::new(HashMap::new())),
        resume_holds: Default::default(),
        launching: Default::default(),
        conn_states: Default::default(),
        _engine_lock: lock,
    });
    (engine, dir)
}

/// A `running` run of a fresh automation for `agent`, live on `conn` with
/// its turn just ended on `failures`.
async fn live_run(
    agent: AgentType,
    conn: &str,
    failures: &[SessionFailureRecord],
) -> (Arc<AutomationEngine>, tempfile::TempDir, i32) {
    let (engine, dir) = engine().await;
    let draft = crate::models::AutomationDraft {
        name: "nightly check".to_string(),
        enabled: true,
        trigger_kind: crate::models::TriggerKind::Manual,
        cron: None,
        timezone: "UTC".to_string(),
        agent_type: agent.as_wire().to_string(),
        root_folder_id: None,
        isolation: IsolationMode::SharedInRoot,
        branch: None,
        is_remote_branch: false,
        config: serde_json::json!({
            "display_text": "check the build",
            "prompt_blocks": [{"type": "text", "text": "check the build"}],
        }),
    };
    let auto = automation_service::create(&engine.db.conn, draft)
        .await
        .unwrap();
    let run = automation_service::start_run(&engine.db.conn, auto.id, "manual", None)
        .await
        .unwrap();
    let _rx = engine
        .manager
        .insert_test_connection_live(conn, agent, None, EventEmitter::Noop)
        .await;
    end_turn_with(&engine, conn, failures).await;
    engine
        .index
        .lock()
        .await
        .insert(conn.into(), (run.id, auto.id));
    (engine, dir, auto.id)
}

/// The connection's state as a turn that ended on `failures` leaves it; a
/// new prompt settles the failures of the turn before.
async fn end_turn_with(engine: &AutomationEngine, conn: &str, failures: &[SessionFailureRecord]) {
    let state = engine.manager.get_state(conn).await.unwrap();
    let mut s = state.write().await;
    for f in s.session_failures.values_mut() {
        f.resolved = true;
    }
    s.turns_completed += 1;
    for f in failures {
        s.session_failures.insert(f.id.clone(), f.clone());
    }
}

async fn turn_complete(engine: &Arc<AutomationEngine>, conn: &str, agent: AgentType) {
    engine
        .on_event(&EventEnvelope {
            seq: 1,
            connection_id: conn.into(),
            payload: AcpEvent::TurnComplete {
                session_id: "s".into(),
                stop_reason: "end_turn".into(),
                agent_type: agent.as_wire().into(),
            },
        })
        .await;
}

async fn run_of(engine: &AutomationEngine, auto_id: i32) -> AutomationRunInfo {
    automation_service::list_runs(&engine.db.conn, auto_id, 10)
        .await
        .unwrap()
        .remove(0)
}

#[tokio::test]
async fn a_temporary_failure_holds_the_run_then_the_resumed_turn_settles_it() {
    for agent in [AgentType::ClaudeCode, AgentType::Codex] {
        let conn = format!("auto-hold-{}", agent.as_wire());
        let (engine, _dir, auto_id) = live_run(agent, &conn, &[temporary_failure(agent)]).await;

        turn_complete(&engine, &conn, agent).await;
        assert_eq!(
            run_of(&engine, auto_id).await.status,
            AutomationRunStatus::Running,
            "{agent:?}"
        );
        assert!(
            engine.index.lock().await.contains_key(&conn),
            "{agent:?}: still owned"
        );
        assert!(
            engine.manager.get_state(&conn).await.is_some(),
            "{agent:?}: connection kept"
        );
        // The sweep leaves a held run alone while auto-resume may go on.
        engine.reconcile_once().await;
        assert_eq!(
            run_of(&engine, auto_id).await.status,
            AutomationRunStatus::Running,
            "{agent:?}"
        );

        // The "continue" ran and the task finished.
        end_turn_with(&engine, &conn, &[]).await;
        turn_complete(&engine, &conn, agent).await;
        let run = run_of(&engine, auto_id).await;
        assert_eq!(run.status, AutomationRunStatus::Succeeded, "{agent:?}");
        assert!(engine.resume_holds.lock().await.is_empty());
    }
}

#[tokio::test]
async fn a_run_whose_resumes_gave_up_fails() {
    for agent in [AgentType::ClaudeCode, AgentType::Codex] {
        let conn = format!("auto-gave-up-{}", agent.as_wire());
        let (engine, _dir, auto_id) = live_run(agent, &conn, &[temporary_failure(agent)]).await;
        turn_complete(&engine, &conn, agent).await;
        // No resume is waiting (the caps were reached) and the grace is over.
        engine
            .resume_holds
            .lock()
            .await
            .get_mut(&conn)
            .unwrap()
            .since = Instant::now() - GIVE_UP_GRACE - Duration::from_secs(1);

        engine.reconcile_once().await;
        let run = run_of(&engine, auto_id).await;
        assert_eq!(run.status, AutomationRunStatus::Failed, "{agent:?}");
        let error = run.error.unwrap_or_default();
        assert!(
            error.contains("auto-resume gave up") && error.contains("503"),
            "{error}"
        );
        assert!(engine.index.lock().await.is_empty());
        assert!(engine.resume_holds.lock().await.is_empty());
    }
}

#[tokio::test]
async fn a_turn_that_ended_well_on_a_terminal_failure_fails() {
    let failure = record("access", &["login"], "Not logged in · Please run /login");
    let (engine, _dir, auto_id) = live_run(AgentType::ClaudeCode, "auto-login", &[failure]).await;
    turn_complete(&engine, "auto-login", AgentType::ClaudeCode).await;
    let run = run_of(&engine, auto_id).await;
    assert_eq!(run.status, AutomationRunStatus::Failed);
    assert!(run.error.unwrap_or_default().contains("Not logged in"));
    assert!(engine.resume_holds.lock().await.is_empty(), "never held");
}

#[tokio::test]
async fn a_clean_turn_still_succeeds() {
    let (engine, _dir, auto_id) = live_run(AgentType::Codex, "auto-clean", &[]).await;
    turn_complete(&engine, "auto-clean", AgentType::Codex).await;
    let run = run_of(&engine, auto_id).await;
    assert_eq!(run.status, AutomationRunStatus::Succeeded);
    assert!(run.error.is_none());
}
