//! 运行用的连接中途断了（握手失败、进程死了、传输断了）：运行记录里写连接报的
//! 真实原因，不是一句「agent cancelled or refused」；没报错时才退回通用话，并带上
//! 会话和连接最后的状态。

use std::collections::HashMap;
use std::sync::Arc;

use tokio::sync::Mutex;

use super::super::AutomationEngine;
use crate::acp::manager::ConnectionManager;
use crate::acp::session_state::SessionLastError;
use crate::acp::{EventBusMetrics, InternalEventBus};
use crate::db::entities::conversation::ConversationStatus;
use crate::db::service::{automation_service, conversation_service};
use crate::db::test_helpers::{fresh_in_memory_db, seed_folder};
use crate::models::{AgentType, AutomationRunInfo, AutomationRunStatus, IsolationMode};
use crate::web::event_bridge::EventEmitter;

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

/// A `running` run on connection `conn`, its conversation `InProgress`, the
/// engine tracking it the way `launch` leaves it. Returns the automation and
/// conversation ids.
async fn live_run(engine: &AutomationEngine, conn: &str) -> (i32, i32) {
    let folder_id = seed_folder(&engine.db, "/tmp/automation-ended-error").await;
    let draft = crate::models::AutomationDraft {
        name: "nightly check".to_string(),
        enabled: true,
        trigger_kind: crate::models::TriggerKind::Manual,
        cron: None,
        timezone: "UTC".to_string(),
        agent_type: AgentType::ClaudeCode.as_wire().to_string(),
        root_folder_id: Some(folder_id),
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
    let conv = conversation_service::create(
        &engine.db.conn,
        folder_id,
        AgentType::ClaudeCode,
        None,
        None,
    )
    .await
    .unwrap();
    automation_service::attach_run_runtime(
        &engine.db.conn,
        run.id,
        Some(conv.id),
        Some(conn.to_string()),
        None,
    )
    .await
    .unwrap();
    let _rx = engine
        .manager
        .insert_test_connection_live(conn, AgentType::ClaudeCode, None, EventEmitter::Noop)
        .await;
    let state = engine.manager.get_state(conn).await.unwrap();
    engine.remember_state(conn, state);
    engine
        .index
        .lock()
        .await
        .insert(conn.into(), (run.id, auto.id));
    (auto.id, conv.id)
}

/// The connection ends: it may report `error` (as `AcpEvent::Error { terminal }`
/// leaves it on the state), leaves the manager's table, and the lifecycle
/// worker may flip the conversation to Cancelled.
async fn end_connection(
    engine: &AutomationEngine,
    conn: &str,
    error: Option<SessionLastError>,
    conv_id: Option<i32>,
) {
    let state = engine.manager.get_state(conn).await.unwrap();
    {
        let mut s = state.write().await;
        s.last_error = error;
        s.status = crate::acp::types::ConnectionStatus::Disconnected;
    }
    engine.manager.connections.lock().await.remove(conn);
    if let Some(conv_id) = conv_id {
        conversation_service::update_status_if(
            &engine.db.conn,
            conv_id,
            ConversationStatus::InProgress,
            ConversationStatus::Cancelled,
        )
        .await
        .unwrap();
    }
}

async fn run_of(engine: &AutomationEngine, auto_id: i32) -> AutomationRunInfo {
    automation_service::list_runs(&engine.db.conn, auto_id, 10)
        .await
        .unwrap()
        .remove(0)
}

fn lost(message: &str, details: Option<&str>) -> SessionLastError {
    SessionLastError {
        message: message.to_string(),
        code: Some("session_lost".to_string()),
        details: details.map(str::to_string),
    }
}

#[tokio::test]
async fn a_run_whose_connection_died_records_the_real_error() {
    let (engine, _dir) = engine().await;
    let (auto_id, conv_id) = live_run(&engine, "auto-died").await;
    // 拼出来的假密钥：源码里写整串会被公开同步的 denylist 拦下。
    let key = ["sk", "abcdefghijklmnopqrstu"].join("-");
    let details = format!("stderr (last 1 lines):\n  Process exited with signal: 9 (token {key})");
    end_connection(
        &engine,
        "auto-died",
        Some(lost("The agent's session was lost", Some(&details))),
        Some(conv_id),
    )
    .await;

    engine.reconcile_once().await;
    let run = run_of(&engine, auto_id).await;
    assert_eq!(run.status, AutomationRunStatus::Failed);
    let error = run.error.unwrap_or_default();
    assert!(
        error.contains("[session_lost] The agent's session was lost")
            && error.contains("signal: 9"),
        "{error}"
    );
    assert!(!error.contains("cancelled or refused"), "{error}");
    assert!(!error.contains("abcdefghijklmnop"), "masked: {error}");
    assert!(engine.index.lock().await.is_empty());
    assert!(
        engine.conn_states.lock().unwrap().is_empty(),
        "state released"
    );
}

#[tokio::test]
async fn a_run_whose_connection_ended_without_an_error_says_where_it_stopped() {
    let (engine, _dir) = engine().await;
    let (auto_id, conv_id) = live_run(&engine, "auto-quiet").await;
    end_connection(&engine, "auto-quiet", None, Some(conv_id)).await;

    engine.reconcile_once().await;
    let run = run_of(&engine, auto_id).await;
    assert_eq!(run.status, AutomationRunStatus::Failed);
    let error = run.error.unwrap_or_default();
    assert!(error.starts_with("agent cancelled or refused ("), "{error}");
    assert!(error.contains("no error was reported"), "{error}");
    assert!(error.contains("conversation status: cancelled"), "{error}");
    assert!(
        error.contains("connection last status: Disconnected, session never started"),
        "{error}"
    );
}

// The lifecycle worker has not flipped the conversation yet (or another
// connection runs its turn): the run still fails with the connection's error.
#[tokio::test]
async fn a_run_lost_before_its_conversation_settled_still_records_the_error() {
    let (engine, _dir) = engine().await;
    let (auto_id, _conv_id) = live_run(&engine, "auto-early").await;
    end_connection(
        &engine,
        "auto-early",
        Some(SessionLastError {
            message: "Internal error".to_string(),
            code: None,
            details: Some("stderr (last 1 lines):\n  please log in first".to_string()),
        }),
        None,
    )
    .await;

    engine.reconcile_once().await;
    let run = run_of(&engine, auto_id).await;
    assert_eq!(run.status, AutomationRunStatus::Failed);
    let error = run.error.unwrap_or_default();
    assert!(
        error.contains("Internal error") && error.contains("please log in first"),
        "{error}"
    );
}

// A live connection is left alone, and its state is kept for the settle.
#[tokio::test]
async fn a_live_run_keeps_its_connection_state() {
    let (engine, _dir) = engine().await;
    let (auto_id, _conv_id) = live_run(&engine, "auto-live").await;
    engine.reconcile_once().await;
    assert_eq!(
        run_of(&engine, auto_id).await.status,
        AutomationRunStatus::Running
    );
    assert!(engine.conn_states.lock().unwrap().contains_key("auto-live"));

    // Settled elsewhere (TurnComplete took it out of the index): the next sweep
    // lets the state go.
    engine.index.lock().await.clear();
    engine.reconcile_once().await;
    assert!(engine.conn_states.lock().unwrap().is_empty());
}
