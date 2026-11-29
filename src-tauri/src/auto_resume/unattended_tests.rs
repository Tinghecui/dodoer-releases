//! How an unattended run's turn end is read, and when a held run gives up.

use std::time::{Duration, Instant};

use super::service::AutoResume;
use super::settings::{set_auto_resume_settings_core, AutoResumeSettings};
use super::unattended::{check_hold, read_turn_end, Hold, HoldState, TurnEnd, GIVE_UP_GRACE};
use crate::acp::manager::ConnectionManager;
use crate::acp::types::{AcpEvent, ConnectionStatus, EventEnvelope, SessionFailureRecord};
use crate::db::test_helpers::fresh_in_memory_db;
use crate::db::AppDatabase;
use crate::models::AgentType;
use crate::web::event_bridge::EventEmitter;

pub(crate) fn record(category: &str, actions: &[&str], title: &str) -> SessionFailureRecord {
    SessionFailureRecord {
        id: format!("turn-1:{category}"),
        revision: 1,
        category: category.into(),
        severity: "error".into(),
        title: title.into(),
        details: None,
        actions: actions.iter().map(|a| a.to_string()).collect(),
        resolved: false,
    }
}

/// The temporary failure each agent ends a turn with on a 503 it gave up on.
pub(crate) fn temporary_failure(agent: AgentType) -> SessionFailureRecord {
    match agent {
        AgentType::Codex => record(
            "connection",
            &["retry", "new_session"],
            "exceeded retry limit, last status: 503 Service Unavailable",
        ),
        _ => record("service", &["retry"], "API Error: 503 upstream unavailable"),
    }
}

/// A live test connection `conn` whose turn just ended with `failures`.
async fn ended_turn(
    manager: &ConnectionManager,
    conn: &str,
    agent: AgentType,
    failures: &[SessionFailureRecord],
) {
    let _rx = manager
        .insert_test_connection_live(conn, agent, None, EventEmitter::Noop)
        .await;
    let state = manager.get_state(conn).await.unwrap();
    let mut s = state.write().await;
    s.turns_completed = 1;
    for f in failures {
        s.session_failures.insert(f.id.clone(), f.clone());
    }
}

async fn read(
    db: &AppDatabase,
    failures: &[SessionFailureRecord],
    agent: AgentType,
    stop: &str,
) -> TurnEnd {
    let manager = ConnectionManager::new();
    ended_turn(&manager, "c", agent, failures).await;
    read_turn_end(&manager, db, "c", stop).await
}

#[tokio::test]
async fn a_temporary_failure_holds_the_run_for_claude_and_codex() {
    let db = fresh_in_memory_db().await;
    for agent in [AgentType::ClaudeCode, AgentType::Codex] {
        let failure = temporary_failure(agent);
        match read(&db, std::slice::from_ref(&failure), agent, "end_turn").await {
            TurnEnd::Resume(hold) => {
                assert_eq!(hold.turns_completed, 1, "{agent:?}");
                assert_eq!(hold.failure, failure.title, "{agent:?}");
            }
            other => panic!("{agent:?}: expected a hold, got {other:?}"),
        }
        let limited = record("limit", &["retry"], "rate limited");
        assert!(
            matches!(
                read(&db, &[limited], agent, "end_turn").await,
                TurnEnd::Resume(_)
            ),
            "{agent:?}"
        );
    }
}

#[tokio::test]
async fn other_failures_fail_the_run_without_a_hold() {
    let db = fresh_in_memory_db().await;
    let cases = [
        record("access", &["login"], "Not logged in · Please run /login"),
        record("limit", &[], "Credit balance is too low"),
        record("request", &[], "model does not exist"),
        record("limit", &["new_session"], "Prompt is too long"),
    ];
    for failure in cases {
        let title = failure.title.clone();
        match read(&db, &[failure], AgentType::ClaudeCode, "end_turn").await {
            TurnEnd::Failed(error) => assert!(error.contains(&title), "{error}"),
            other => panic!("{title}: expected a failure, got {other:?}"),
        }
    }
    // A temporary failure next to one that is not: not continued.
    let mixed = [
        temporary_failure(AgentType::ClaudeCode),
        record("access", &["login"], "Not logged in"),
    ];
    assert!(matches!(
        read(&db, &mixed, AgentType::ClaudeCode, "end_turn").await,
        TurnEnd::Failed(_)
    ));
    // The user stopped the turn, or the model refused: never held.
    for stop in ["cancelled", "refusal"] {
        let failure = temporary_failure(AgentType::ClaudeCode);
        assert!(
            !matches!(
                read(&db, &[failure], AgentType::ClaudeCode, stop).await,
                TurnEnd::Resume(_)
            ),
            "{stop}"
        );
    }
}

#[tokio::test]
async fn a_clean_turn_and_spent_failures_are_clean() {
    let db = fresh_in_memory_db().await;
    assert!(matches!(
        read(&db, &[], AgentType::Codex, "end_turn").await,
        TurnEnd::Clean
    ));
    let mut warning = temporary_failure(AgentType::Codex);
    warning.severity = "warning".into();
    let mut resolved = temporary_failure(AgentType::ClaudeCode);
    resolved.id = "turn-0:error".into();
    resolved.resolved = true;
    assert!(matches!(
        read(&db, &[warning, resolved], AgentType::Codex, "end_turn").await,
        TurnEnd::Clean
    ));
}

#[tokio::test]
async fn with_auto_resume_off_a_temporary_failure_gives_up_at_once() {
    let db = fresh_in_memory_db().await;
    set_auto_resume_settings_core(
        &db.conn,
        &EventEmitter::Noop,
        AutoResumeSettings {
            enabled: false,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    for agent in [AgentType::ClaudeCode, AgentType::Codex] {
        match read(&db, &[temporary_failure(agent)], agent, "end_turn").await {
            TurnEnd::GaveUp(error) => assert!(error.contains("503"), "{error}"),
            other => panic!("{agent:?}: expected to give up, got {other:?}"),
        }
    }
}

fn hold(since: Instant) -> Hold {
    Hold {
        turns_completed: 1,
        since,
        failure: "API Error: 503".into(),
    }
}

#[tokio::test]
async fn a_hold_goes_on_while_a_turn_runs_and_gives_up_after_the_grace() {
    let manager = ConnectionManager::new();
    ended_turn(&manager, "c", AgentType::ClaudeCode, &[]).await;
    let long_ago = Instant::now() - GIVE_UP_GRACE - Duration::from_secs(1);

    // Just held: the service may not have read the turn end yet.
    assert_eq!(
        check_hold(&manager, "c", &mut hold(Instant::now())).await,
        HoldState::Going
    );
    // Nothing waits, nothing runs, the grace is over.
    assert_eq!(
        check_hold(&manager, "c", &mut hold(long_ago)).await,
        HoldState::GaveUp
    );

    // The "continue" is running.
    let state = manager.get_state("c").await.unwrap();
    state.write().await.turn_in_flight = true;
    assert_eq!(
        check_hold(&manager, "c", &mut hold(long_ago)).await,
        HoldState::Going
    );

    // It ended, and the engine has not read that end yet: held from now on.
    {
        let mut s = state.write().await;
        s.turn_in_flight = false;
        s.turns_completed = 2;
    }
    let mut moved = hold(long_ago);
    assert_eq!(
        check_hold(&manager, "c", &mut moved).await,
        HoldState::Going
    );
    assert_eq!(moved.turns_completed, 2);
    assert!(moved.since.elapsed() < GIVE_UP_GRACE);

    // The connection failed, or is gone: no resume can reach it.
    state.write().await.status = ConnectionStatus::Error;
    assert_eq!(
        check_hold(&manager, "c", &mut hold(Instant::now())).await,
        HoldState::GaveUp
    );
    assert_eq!(
        check_hold(&manager, "gone", &mut hold(Instant::now())).await,
        HoldState::GaveUp
    );
}

/// The service's wait is what keeps a held run going between turns.
#[tokio::test]
async fn the_service_reports_a_scheduled_resume_as_waiting() {
    let db = fresh_in_memory_db().await;
    let manager = ConnectionManager::new();
    let service = AutoResume::new(
        manager.clone_ref(),
        AppDatabase {
            conn: db.conn.clone(),
        },
        EventEmitter::Noop,
    );
    let folder_id = crate::db::test_helpers::seed_folder(&db, "/tmp/unattended-wait").await;
    let conversation_id =
        crate::db::test_helpers::seed_conversation(&db, folder_id, AgentType::Codex).await;
    ended_turn(&manager, "c", AgentType::Codex, &[]).await;
    manager
        .get_state("c")
        .await
        .unwrap()
        .write()
        .await
        .conversation_id = Some(conversation_id);
    let event = |payload| EventEnvelope {
        seq: 1,
        connection_id: "c".into(),
        payload,
    };
    assert!(!service.is_waiting("c").await);
    service
        .on_event(&event(AcpEvent::SessionFailure {
            record: temporary_failure(AgentType::Codex),
        }))
        .await;
    service
        .on_event(&event(AcpEvent::TurnComplete {
            session_id: "s".into(),
            stop_reason: "end_turn".into(),
            agent_type: "codex".into(),
        }))
        .await;
    assert!(service.is_waiting("c").await);
    assert!(service.cancel("c").await);
    assert!(!service.is_waiting("c").await);
}
