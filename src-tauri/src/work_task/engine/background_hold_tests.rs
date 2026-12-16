//! #2935：任务里智能体把命令放到后台、说一句「等它跑完」就结束了这一轮，任务不能
//! 就此进待验收。停在「进行中」等后台跑完、智能体醒来干完再结算；最多等一小时；
//! 等的时候连接断了算失败。

use std::sync::Arc;
use std::time::{Duration, Instant};

use super::super::{test_engine, TaskEngine};
use super::{MAX_WAIT, QUIET_GRACE};
use crate::acp::types::{AcpEvent, BackgroundOutstandingTask, BackgroundTaskKind, EventEnvelope};
use crate::db::entities::work_task::WorkTaskStatus;
use crate::db::service::{conversation_service, work_task_service};
use crate::db::test_helpers::{fresh_in_memory_db, seed_folder};
use crate::models::message::{ContentBlock, MessageTurn, TurnRole};
use crate::models::AgentType;
use crate::web::event_bridge::EventEmitter;

/// 一个跑在 `conn` 上的任务，这一轮刚说完「等 sleep 跑完」，后台还有一条命令在跑。
async fn task_waiting_on_background(conn: &str) -> (Arc<TaskEngine>, i32) {
    let db = fresh_in_memory_db().await;
    let folder_id = seed_folder(&db, "/tmp/task-background-hold").await;
    let conv = conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
        .await
        .unwrap();
    let task = work_task_service::create(
        &db.conn,
        crate::models::WorkTaskDraft {
            folder_id,
            title: "slow file".to_string(),
            config: serde_json::json!({
                "display_text": "slow file",
                "prompt_blocks": [{ "type": "text", "text": "slow file" }],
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
        .insert_test_connection_live(conn, AgentType::ClaudeCode, None, EventEmitter::Noop)
        .await;
    {
        let state = engine.manager.get_state(conn).await.unwrap();
        let mut s = state.write().await;
        s.turns_completed += 1;
        s.last_assistant_text =
            Some("Waiting for the sleep to finish before creating the file.".into());
        s.background_outstanding = 1;
        s.background_outstanding_tasks = vec![BackgroundOutstandingTask {
            task_id: "bg-1".into(),
            kind: BackgroundTaskKind::Shell,
            tool_use_id: None,
            description: Some("sleep 45".into()),
            started_at_ms: 0,
        }];
    }
    engine
        .index
        .lock()
        .await
        .insert(conn.into(), (task.id, run_seq));
    (engine, task.id)
}

async fn task_row(engine: &TaskEngine, task_id: i32) -> crate::db::entities::work_task::Model {
    work_task_service::get_model(&engine.db.conn, task_id)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_turn_that_ends_with_background_work_keeps_the_task_running() {
    let conn = "task-bg-hold";
    let (engine, task_id) = task_waiting_on_background(conn).await;

    engine.on_turn_complete(conn, "end_turn").await;

    assert_eq!(
        task_row(&engine, task_id).await.status,
        WorkTaskStatus::Running,
        "后台还有命令在跑，不能进待验收"
    );
    assert!(
        engine.index.lock().await.contains_key(conn),
        "任务还占着连接"
    );
    assert!(
        engine.manager.get_state(conn).await.is_some(),
        "连接不能断：断了后台命令跟着死"
    );
}

async fn emit(engine: &Arc<TaskEngine>, conn: &str, seq: u64, payload: AcpEvent) {
    engine
        .on_event(&EventEnvelope {
            seq,
            connection_id: conn.into(),
            payload,
        })
        .await;
}

/// 后台命令跑完了：后台观察把计数报成 0。
async fn background_finished(engine: &TaskEngine, conn: &str) {
    let state = engine.manager.get_state(conn).await.unwrap();
    let mut s = state.write().await;
    s.background_outstanding = 0;
    s.background_outstanding_tasks.clear();
}

fn assistant_turn(text: &str) -> MessageTurn {
    MessageTurn {
        id: "bg-1-0".into(),
        role: TurnRole::Assistant,
        blocks: vec![ContentBlock::Text { text: text.into() }],
        timestamp: chrono::Utc::now(),
        usage: None,
        duration_ms: None,
        model: None,
        completed_at: None,
        agent_message_id: None,
    }
}

#[tokio::test]
async fn the_task_settles_after_the_agent_wakes_up_and_finishes() {
    let conn = "task-bg-wake";
    let (engine, task_id) = task_waiting_on_background(conn).await;
    engine.on_turn_complete(conn, "end_turn").await;
    let row = task_row(&engine, task_id).await;
    assert_eq!(row.status, WorkTaskStatus::Running);

    // 后台跑完，智能体醒来接着干。
    background_finished(&engine, conn).await;
    emit(
        &engine,
        conn,
        10,
        AcpEvent::BackgroundTurn { running: true },
    )
    .await;
    emit(
        &engine,
        conn,
        11,
        AcpEvent::BackgroundActivity {
            session_id: "s1".into(),
            turns: vec![assistant_turn("Created qa-slow.txt and committed it.")],
            outstanding: 0,
            outstanding_tasks: Vec::new(),
            settled: Vec::new(),
            watermark: 100,
        },
    )
    .await;
    assert_eq!(
        task_row(&engine, task_id).await.status,
        WorkTaskStatus::Running,
        "醒来的一轮还在跑"
    );

    emit(
        &engine,
        conn,
        12,
        AcpEvent::BackgroundTurn { running: false },
    )
    .await;
    let row = task_row(&engine, task_id).await;
    assert_eq!(row.status, WorkTaskStatus::Review);
    assert_eq!(
        row.result_summary.as_deref(),
        Some("Created qa-slow.txt and committed it."),
        "结果是醒来那一轮说的话，不是「等 sleep 跑完」"
    );
    assert!(engine.background_holds.lock().await.is_empty());
    assert!(!engine.index.lock().await.contains_key(conn));
}

#[tokio::test]
async fn while_waiting_the_card_says_it_waits_for_background_work() {
    let conn = "task-bg-card";
    let (engine, task_id) = task_waiting_on_background(conn).await;
    engine.on_turn_complete(conn, "end_turn").await;

    let rows = work_task_service::list(&engine.db.conn, None)
        .await
        .unwrap();
    let row = rows.iter().find(|t| t.id == task_id).unwrap();
    assert_eq!(
        row.latest_progress.as_deref(),
        Some("等后台任务跑完：sleep 45")
    );
}

#[tokio::test]
async fn background_finished_and_quiet_settles_from_the_sweep() {
    let conn = "task-bg-quiet";
    let (engine, task_id) = task_waiting_on_background(conn).await;
    engine.on_turn_complete(conn, "end_turn").await;

    background_finished(&engine, conn).await;
    engine.sweep_background_holds().await;
    assert_eq!(
        task_row(&engine, task_id).await.status,
        WorkTaskStatus::Running,
        "刚跑完，给智能体醒来留点时间"
    );

    engine
        .background_holds
        .lock()
        .await
        .get_mut(conn)
        .unwrap()
        .last_activity = Instant::now() - QUIET_GRACE - Duration::from_secs(1);
    engine.sweep_background_holds().await;
    assert_eq!(
        task_row(&engine, task_id).await.status,
        WorkTaskStatus::Review
    );
}

#[tokio::test]
async fn after_an_hour_the_task_goes_to_review_and_says_the_background_did_not_finish() {
    let conn = "task-bg-timeout";
    let (engine, task_id) = task_waiting_on_background(conn).await;
    engine.on_turn_complete(conn, "end_turn").await;

    engine.sweep_background_holds().await;
    assert_eq!(
        task_row(&engine, task_id).await.status,
        WorkTaskStatus::Running
    );

    engine
        .background_holds
        .lock()
        .await
        .get_mut(conn)
        .unwrap()
        .since = Instant::now() - MAX_WAIT - Duration::from_secs(1);
    engine.sweep_background_holds().await;
    let row = task_row(&engine, task_id).await;
    assert_eq!(row.status, WorkTaskStatus::Review);
    let summary = row.result_summary.unwrap_or_default();
    assert!(
        summary.starts_with("Waiting for the sleep to finish")
            && summary.contains("还没有跑完")
            && summary.contains("sleep 45"),
        "{summary}"
    );
    assert!(engine.background_holds.lock().await.is_empty());
}

#[tokio::test]
async fn losing_the_connection_while_waiting_fails_the_task() {
    let conn = "task-bg-lost";
    let (engine, task_id) = task_waiting_on_background(conn).await;
    engine.on_turn_complete(conn, "end_turn").await;

    engine.manager.disconnect(conn).await.unwrap();
    engine.sweep_background_holds().await;
    let row = task_row(&engine, task_id).await;
    assert_eq!(row.status, WorkTaskStatus::Failed);
    assert!(row
        .last_error
        .unwrap_or_default()
        .contains("后台任务没有跑完"),);
    assert!(engine.background_holds.lock().await.is_empty());
    assert!(engine.index.lock().await.is_empty());
}

/// 进程巡检发现转接进程下面的 Claude 进程没了：连接还是 Connected，后台计数跟着归零，
/// 只留下「智能体进程已经退出」的结论。
async fn agent_process_killed(engine: &TaskEngine, conn: &str) {
    let state = engine.manager.get_state(conn).await.unwrap();
    let mut s = state.write().await;
    s.process_watch.uncertain = Some(crate::acp::types::BackgroundUncertainReason::AgentExited);
    s.background_outstanding = 0;
    s.background_outstanding_tasks.clear();
}

#[tokio::test]
async fn the_agent_process_exiting_while_waiting_fails_the_task() {
    // #2960：杀掉的是 claude 本体，转接进程还活着，连接一直是 Connected。
    let conn = "task-bg-agent-exited";
    let (engine, task_id) = task_waiting_on_background(conn).await;
    engine.on_turn_complete(conn, "end_turn").await;

    agent_process_killed(&engine, conn).await;
    engine
        .background_holds
        .lock()
        .await
        .get_mut(conn)
        .unwrap()
        .last_activity = Instant::now() - QUIET_GRACE - Duration::from_secs(1);
    engine.sweep_background_holds().await;

    let row = task_row(&engine, task_id).await;
    assert_eq!(
        row.status,
        WorkTaskStatus::Failed,
        "智能体进程没了，后台命令跟着死了，不能进待验收"
    );
    assert!(
        row.last_error.unwrap_or_default().contains("连接断了"),
        "说明写智能体的连接断了"
    );
    assert!(engine.background_holds.lock().await.is_empty());
    assert!(engine.index.lock().await.is_empty());
}

/// #3070：等后台时智能体进程被杀，任务记了失败，它的会话也要跟着变成「本轮未完成」，
/// 并存下中文的中断说明，刷新后对话里还补得出来。之前会话停在「已完成」。
#[tokio::test]
async fn the_agent_process_exiting_while_waiting_marks_the_conversation_unfinished() {
    let conn = "task-bg-agent-exited-conv";
    let (engine, task_id) = task_waiting_on_background(conn).await;
    let conv_id = task_row(&engine, task_id)
        .await
        .conversation_id
        .expect("conversation");
    // 这一轮以 end_turn 说完了「等它跑完」，会话已经记成已完成。
    conversation_service::update_status(
        &engine.db.conn,
        conv_id,
        crate::db::entities::conversation::ConversationStatus::Completed,
    )
    .await
    .unwrap();
    engine.on_turn_complete(conn, "end_turn").await;

    agent_process_killed(&engine, conn).await;
    engine.sweep_background_holds().await;

    assert_eq!(
        task_row(&engine, task_id).await.status,
        WorkTaskStatus::Failed
    );
    assert_eq!(
        engine.conversation_status(conv_id).await,
        Some(crate::db::entities::conversation::ConversationStatus::Cancelled),
        "任务中断了，会话要显示本轮未完成"
    );
    let failure = crate::acp::turn_failure::load(&engine.db.conn, conv_id)
        .await
        .expect("存下了本轮失败说明");
    assert_eq!(
        failure.kind.as_deref(),
        Some(crate::acp::turn_failure::KIND_CONNECTION_LOST)
    );
    assert!(
        failure.message.contains("后台任务没有跑完"),
        "{}",
        failure.message
    );
}

#[tokio::test]
async fn the_agent_process_exiting_before_the_held_turn_ends_fails_the_task() {
    // 醒来那一轮的结束和巡检的结论前后脚到：结算那一刻智能体已经退出，同样算失败。
    let conn = "task-bg-agent-exited-turn";
    let (engine, task_id) = task_waiting_on_background(conn).await;
    engine.on_turn_complete(conn, "end_turn").await;

    agent_process_killed(&engine, conn).await;
    engine.on_turn_complete(conn, "end_turn").await;

    let row = task_row(&engine, task_id).await;
    assert_eq!(row.status, WorkTaskStatus::Failed);
    assert!(row.last_error.unwrap_or_default().contains("连接断了"));
    assert!(engine.background_holds.lock().await.is_empty());
}

#[tokio::test]
async fn a_turn_without_background_work_still_settles_at_once() {
    let conn = "task-bg-none";
    let (engine, task_id) = task_waiting_on_background(conn).await;
    background_finished(&engine, conn).await;

    engine.on_turn_complete(conn, "end_turn").await;
    assert_eq!(
        task_row(&engine, task_id).await.status,
        WorkTaskStatus::Review
    );
    assert!(engine.background_holds.lock().await.is_empty());
}

/// 把等待的起点拨到一小时以前。
async fn wait_past_the_cap(engine: &TaskEngine, conn: &str) {
    engine
        .background_holds
        .lock()
        .await
        .get_mut(conn)
        .unwrap()
        .since = Instant::now() - MAX_WAIT - Duration::from_secs(1);
}

#[tokio::test]
async fn at_the_cap_the_note_stays_even_if_the_watch_already_dropped_the_count() {
    // 后台观察按命令启动时刻算一小时，先于任务这边到点，把计数清成 0（没看到跑完）。
    let conn = "task-bg-cap-expired";
    let (engine, task_id) = task_waiting_on_background(conn).await;
    engine.on_turn_complete(conn, "end_turn").await;

    background_finished(&engine, conn).await;
    emit(
        &engine,
        conn,
        20,
        AcpEvent::BackgroundActivity {
            session_id: "s1".into(),
            turns: Vec::new(),
            outstanding: 0,
            outstanding_tasks: Vec::new(),
            settled: Vec::new(),
            watermark: 100,
        },
    )
    .await;
    wait_past_the_cap(&engine, conn).await;
    engine.sweep_background_holds().await;

    let row = task_row(&engine, task_id).await;
    assert_eq!(row.status, WorkTaskStatus::Review);
    let summary = row.result_summary.unwrap_or_default();
    assert!(
        summary.contains("还没有跑完") && summary.contains("sleep 45"),
        "计数是到期清掉的，不是跑完了，要写明后台没跑完：{summary}"
    );
}

#[tokio::test]
async fn at_the_cap_the_note_stays_while_the_woken_turn_is_still_running() {
    let conn = "task-bg-cap-woken";
    let (engine, task_id) = task_waiting_on_background(conn).await;
    engine.on_turn_complete(conn, "end_turn").await;

    background_finished(&engine, conn).await;
    emit(
        &engine,
        conn,
        30,
        AcpEvent::BackgroundTurn { running: true },
    )
    .await;
    wait_past_the_cap(&engine, conn).await;
    engine.sweep_background_holds().await;

    let row = task_row(&engine, task_id).await;
    assert_eq!(row.status, WorkTaskStatus::Review);
    let summary = row.result_summary.unwrap_or_default();
    assert!(
        summary.contains("还没有跑完"),
        "醒来的一轮到点还没结束，要写明活没做完：{summary}"
    );
}

#[tokio::test]
async fn a_long_background_command_still_gets_the_wake_up_grace() {
    // 后台命令跑了好几分钟，中间没有任何动静；跑完的那一刻智能体还没醒，不能立刻结算。
    let conn = "task-bg-long";
    let (engine, task_id) = task_waiting_on_background(conn).await;
    engine.on_turn_complete(conn, "end_turn").await;

    engine
        .background_holds
        .lock()
        .await
        .get_mut(conn)
        .unwrap()
        .last_activity = Instant::now() - QUIET_GRACE * 5;
    engine.sweep_background_holds().await;
    assert_eq!(
        task_row(&engine, task_id).await.status,
        WorkTaskStatus::Running
    );

    background_finished(&engine, conn).await;
    engine.sweep_background_holds().await;
    assert_eq!(
        task_row(&engine, task_id).await.status,
        WorkTaskStatus::Running,
        "后台刚跑完，要给智能体醒来留出宽限"
    );
    assert!(engine.manager.get_state(conn).await.is_some(), "连接不能断");

    emit(
        &engine,
        conn,
        40,
        AcpEvent::BackgroundTurn { running: true },
    )
    .await;
    emit(
        &engine,
        conn,
        41,
        AcpEvent::BackgroundActivity {
            session_id: "s1".into(),
            turns: vec![assistant_turn("Created the file and committed it.")],
            outstanding: 0,
            outstanding_tasks: Vec::new(),
            settled: Vec::new(),
            watermark: 200,
        },
    )
    .await;
    emit(
        &engine,
        conn,
        42,
        AcpEvent::BackgroundTurn { running: false },
    )
    .await;
    let row = task_row(&engine, task_id).await;
    assert_eq!(row.status, WorkTaskStatus::Review);
    assert_eq!(
        row.result_summary.as_deref(),
        Some("Created the file and committed it."),
        "醒来干完了，不带「没跑完」的说明"
    );
}
