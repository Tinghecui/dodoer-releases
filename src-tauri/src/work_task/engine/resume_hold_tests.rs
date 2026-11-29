//! A task run whose turn ends on a temporary API failure is held for
//! auto-resume and fails, never goes to review, when that gives up (#1192).

use std::sync::Arc;
use std::time::{Duration, Instant};

use super::super::{test_engine, TaskEngine};
use super::Held;
use crate::acp::types::SessionFailureRecord;
use crate::auto_resume::settings::{set_auto_resume_settings_core, AutoResumeSettings};
use crate::auto_resume::unattended::GIVE_UP_GRACE;
use crate::auto_resume::unattended_tests::temporary_failure;
use crate::db::entities::work_task::WorkTaskStatus;
use crate::db::service::{conversation_service, work_task_service};
use crate::db::test_helpers::{fresh_in_memory_db, seed_folder};
use crate::models::AgentType;
use crate::web::event_bridge::EventEmitter;

/// A task of `agent` driven to `running` on `conn`, its turn just ended on
/// `failures` with some text written, as the launch path leaves it.
async fn running_task(
    agent: AgentType,
    conn: &str,
    failures: &[SessionFailureRecord],
) -> (Arc<TaskEngine>, i32) {
    let db = fresh_in_memory_db().await;
    let folder_id = seed_folder(&db, "/tmp/task-auto-resume").await;
    let conv = conversation_service::create(&db.conn, folder_id, agent, None, None)
        .await
        .unwrap();
    let task = work_task_service::create(
        &db.conn,
        crate::models::WorkTaskDraft {
            folder_id,
            title: "fix login".to_string(),
            config: serde_json::json!({
                "display_text": "fix login",
                "prompt_blocks": [{ "type": "text", "text": "fix login" }],
            }),
        },
    )
    .await
    .unwrap();
    let run_seq = work_task_service::claim_for_run(&db.conn, task.id, WorkTaskStatus::Todo, "test")
        .await
        .unwrap()
        .unwrap();
    assert!(work_task_service::begin_setup(&db.conn, task.id, run_seq)
        .await
        .unwrap());
    assert!(
        work_task_service::mark_running(&db.conn, task.id, run_seq, conv.id, conn)
            .await
            .unwrap()
    );
    let engine = test_engine(db);
    let _rx = engine
        .manager
        .insert_test_connection_live(conn, agent, None, EventEmitter::Noop)
        .await;
    end_turn_with(&engine, conn, failures).await;
    engine
        .index
        .lock()
        .await
        .insert(conn.into(), (task.id, run_seq));
    (engine, task.id)
}

/// The connection's state as a turn that ended on `failures` leaves it,
/// with a reply written: without a failure such a turn goes to review.
async fn end_turn_with(engine: &TaskEngine, conn: &str, failures: &[SessionFailureRecord]) {
    let state = engine.manager.get_state(conn).await.unwrap();
    let mut s = state.write().await;
    for f in s.session_failures.values_mut() {
        f.resolved = true;
    }
    s.turns_completed += 1;
    s.last_assistant_text = Some("Half of the fix is in.".into());
    for f in failures {
        s.session_failures.insert(f.id.clone(), f.clone());
    }
}

async fn task_row(engine: &TaskEngine, task_id: i32) -> crate::db::entities::work_task::Model {
    work_task_service::get_model(&engine.db.conn, task_id)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_temporary_failure_holds_the_task_then_the_resumed_turn_settles_it() {
    for agent in [AgentType::ClaudeCode, AgentType::Codex] {
        let conn = "task-hold";
        let (engine, task_id) = running_task(agent, conn, &[temporary_failure(agent)]).await;

        engine.on_turn_complete(conn, "end_turn").await;
        assert_eq!(
            task_row(&engine, task_id).await.status,
            WorkTaskStatus::Running,
            "{agent:?}"
        );
        assert!(
            engine.index.lock().await.contains_key(conn),
            "{agent:?}: still owned"
        );
        assert!(
            engine.manager.get_state(conn).await.is_some(),
            "{agent:?}: connection kept"
        );
        engine.sweep_resume_holds().await;
        assert_eq!(
            task_row(&engine, task_id).await.status,
            WorkTaskStatus::Running,
            "{agent:?}"
        );

        // The "continue" ran and the task finished.
        end_turn_with(&engine, conn, &[]).await;
        engine.on_turn_complete(conn, "end_turn").await;
        assert_eq!(
            task_row(&engine, task_id).await.status,
            WorkTaskStatus::Review,
            "{agent:?}"
        );
        assert!(engine.resume_holds.lock().await.is_empty());
    }
}

#[tokio::test]
async fn a_task_whose_resumes_gave_up_fails_instead_of_going_to_review() {
    for agent in [AgentType::ClaudeCode, AgentType::Codex] {
        let conn = "task-gave-up";
        let (engine, task_id) = running_task(agent, conn, &[temporary_failure(agent)]).await;
        engine.on_turn_complete(conn, "end_turn").await;
        match engine.resume_holds.lock().await.get_mut(conn) {
            Some(Held::Waiting(hold)) => {
                hold.since = Instant::now() - GIVE_UP_GRACE - Duration::from_secs(1)
            }
            _ => panic!("{agent:?}: expected a hold"),
        }

        engine.sweep_resume_holds().await;
        let task = task_row(&engine, task_id).await;
        assert_eq!(task.status, WorkTaskStatus::Failed, "{agent:?}");
        assert_eq!(task.failure_reason.as_deref(), Some("agent_error"));
        let error = task.last_error.unwrap_or_default();
        assert!(
            error.contains("auto-resume gave up") && error.contains("503"),
            "{error}"
        );
        assert!(engine.index.lock().await.is_empty());
        assert!(engine.resume_holds.lock().await.is_empty());
    }
}

#[tokio::test]
async fn with_auto_resume_off_a_temporary_failure_fails_the_task() {
    for agent in [AgentType::ClaudeCode, AgentType::Codex] {
        let conn = "task-off";
        let (engine, task_id) = running_task(agent, conn, &[temporary_failure(agent)]).await;
        set_auto_resume_settings_core(
            &engine.db.conn,
            &EventEmitter::Noop,
            AutoResumeSettings {
                enabled: false,
                ..Default::default()
            },
        )
        .await
        .unwrap();

        engine.on_turn_complete(conn, "end_turn").await;
        let task = task_row(&engine, task_id).await;
        assert_eq!(task.status, WorkTaskStatus::Failed, "{agent:?}");
        assert!(task.last_error.unwrap_or_default().contains("503"));
        assert!(engine.resume_holds.lock().await.is_empty());
    }
}

#[tokio::test]
async fn a_held_task_retired_meanwhile_is_dropped_from_the_holds() {
    let conn = "task-retired";
    let agent = AgentType::Codex;
    let (engine, task_id) = running_task(agent, conn, &[temporary_failure(agent)]).await;
    engine.on_turn_complete(conn, "end_turn").await;
    engine.index.lock().await.remove(conn);

    engine.sweep_resume_holds().await;
    assert!(engine.resume_holds.lock().await.is_empty());
    assert_eq!(
        task_row(&engine, task_id).await.status,
        WorkTaskStatus::Running
    );
}
