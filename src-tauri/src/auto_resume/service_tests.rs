//! The service against a live test connection: the failure and turn-end
//! events go in as the connection would emit them, the "continue" comes out
//! as a real prompt command on that connection.

use super::service::{AutoResume, RESUME_MESSAGE, RESUME_MESSAGE_ID_PREFIX};
use super::settings::{set_auto_resume_settings_core, AutoResumeSettings};
use crate::acp::connection::ConnectionCommand;
use crate::acp::manager::auto_resume_send::{Expect, SendGate};
use crate::acp::manager::ConnectionManager;
use crate::acp::types::{AcpEvent, EventEnvelope, PromptInputBlock, SessionFailureRecord};
use crate::db::entities::conversation::ConversationStatus;
use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
use crate::models::AgentType;
use crate::web::event_bridge::EventEmitter;

struct Fixture {
    service: AutoResume,
    manager: ConnectionManager,
    db: crate::db::AppDatabase,
    _dir: tempfile::TempDir,
}

async fn fixture() -> Fixture {
    let db = fresh_in_memory_db().await;
    let dir = tempfile::tempdir().unwrap();
    let manager = ConnectionManager::new();
    let service = AutoResume::new(
        manager.clone_ref(),
        crate::db::AppDatabase {
            conn: db.conn.clone(),
        },
        EventEmitter::Noop,
    );
    Fixture {
        service,
        manager,
        db,
        _dir: dir,
    }
}

impl Fixture {
    /// A live connection of `agent` bound to a fresh conversation.
    async fn connect(
        &self,
        conn: &str,
        agent: AgentType,
    ) -> tokio::sync::mpsc::Receiver<ConnectionCommand> {
        let work = self._dir.path().join(conn);
        std::fs::create_dir_all(&work).unwrap();
        let folder_id = seed_folder(&self.db, work.to_str().unwrap()).await;
        let conversation_id = seed_conversation(&self.db, folder_id, agent).await;
        let rx = self
            .manager
            .insert_test_connection_live(conn, agent, None, EventEmitter::Noop)
            .await;
        let state = self.manager.get_state(conn).await.unwrap();
        {
            let mut s = state.write().await;
            s.conversation_id = Some(conversation_id);
            s.folder_id = Some(folder_id);
        }
        rx
    }

    async fn event(&self, conn: &str, payload: AcpEvent) {
        self.service
            .on_event(&EventEnvelope {
                seq: 1,
                connection_id: conn.into(),
                payload,
            })
            .await;
    }

    /// The turn ends with `record` as its terminal failure, as the
    /// connection emits it: the failure first, then the turn end.
    async fn fail_turn(&self, conn: &str, agent: AgentType, record: SessionFailureRecord) {
        self.event(conn, AcpEvent::SessionFailure { record }).await;
        self.event(
            conn,
            AcpEvent::TurnComplete {
                session_id: "s".into(),
                stop_reason: "end_turn".into(),
                agent_type: format!("{agent:?}"),
            },
        )
        .await;
    }
}

static NEXT_TURN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn record(category: &str, actions: &[&str], title: &str) -> SessionFailureRecord {
    SessionFailureRecord {
        // Each record its own turn's id, as the adapters number them.
        id: format!(
            "turn-{}:error",
            NEXT_TURN.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ),
        revision: 1,
        category: category.into(),
        severity: "error".into(),
        title: title.into(),
        details: None,
        actions: actions.iter().map(|a| a.to_string()).collect(),
        resolved: false,
    }
}

fn sent_text(cmd: ConnectionCommand) -> (String, Option<String>) {
    match cmd {
        ConnectionCommand::Prompt {
            blocks,
            user_message,
            ..
        } => (
            blocks
                .into_iter()
                .map(|b| match b {
                    PromptInputBlock::Text { text } => text,
                    _ => String::new(),
                })
                .collect(),
            user_message.map(|(id, _)| id),
        ),
        _ => panic!("expected a prompt"),
    }
}

/// When the one waiting resume is due.
async fn due_at(f: &Fixture) -> u64 {
    let pending = f.service.pending().await;
    match pending.as_slice() {
        [one] => match one.state {
            super::AutoResumeState::Scheduled { due_at_ms, .. } => due_at_ms,
            ref other => panic!("expected a scheduled resume, got {other:?}"),
        },
        _ => panic!("expected one wait: {pending:?}"),
    }
}

/// Resume after the wait, then check the "continue" went to `conn`.
async fn assert_resumes(
    f: &Fixture,
    conn: &str,
    rx: &mut tokio::sync::mpsc::Receiver<ConnectionCommand>,
) {
    let pending = f.service.pending().await;
    assert_eq!(pending.len(), 1, "one wait: {pending:?}");
    assert_eq!(pending[0].connection_id, conn);
    let super::AutoResumeState::Scheduled {
        attempt,
        delay_ms,
        due_at_ms,
        ..
    } = pending[0].state.clone()
    else {
        panic!("expected a scheduled resume");
    };
    assert_eq!((attempt, delay_ms), (1, 30_000));

    // Not yet: nothing goes out before the wait is over.
    f.service.fire_due(due_at_ms - 1).await;
    assert!(rx.try_recv().is_err());

    f.service.fire_due(due_at_ms).await;
    let (text, message_id) = sent_text(rx.try_recv().expect("the continue message"));
    assert_eq!(text, RESUME_MESSAGE);
    // Visible in the transcript, under an id the service knows as its own.
    assert!(message_id.unwrap().starts_with(RESUME_MESSAGE_ID_PREFIX));
    assert!(f.service.pending().await.is_empty());
}

#[tokio::test]
async fn a_claude_turn_ended_by_a_503_is_continued_in_the_same_session() {
    let f = fixture().await;
    let mut rx = f.connect("claude-conn", AgentType::ClaudeCode).await;
    f.fail_turn(
        "claude-conn",
        AgentType::ClaudeCode,
        record("service", &["retry"], "API Error: 503 upstream unavailable"),
    )
    .await;
    assert_resumes(&f, "claude-conn", &mut rx).await;
}

#[tokio::test]
async fn a_codex_turn_ended_by_a_lost_stream_is_continued_in_the_same_session() {
    let f = fixture().await;
    let mut rx = f.connect("codex-conn", AgentType::Codex).await;
    f.fail_turn(
        "codex-conn",
        AgentType::Codex,
        record(
            "connection",
            &["retry", "new_session"],
            "exceeded retry limit, last status: 503 Service Unavailable",
        ),
    )
    .await;
    assert_resumes(&f, "codex-conn", &mut rx).await;
}

#[tokio::test]
async fn a_login_failure_is_not_continued() {
    let f = fixture().await;
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    f.fail_turn(
        "c",
        AgentType::ClaudeCode,
        record("access", &["login"], "Not logged in · Please run /login"),
    )
    .await;
    assert!(f.service.pending().await.is_empty());
    f.service.fire_due(u64::MAX).await;
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn a_message_from_the_user_during_the_wait_stops_it() {
    let f = fixture().await;
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    f.fail_turn(
        "c",
        AgentType::ClaudeCode,
        record("service", &["retry"], "Overloaded"),
    )
    .await;
    assert_eq!(f.service.pending().await.len(), 1);
    f.event(
        "c",
        AcpEvent::UserMessage {
            message_id: "user-typed-1".into(),
            blocks: Vec::new(),
        },
    )
    .await;
    assert!(f.service.pending().await.is_empty());
    f.service.fire_due(u64::MAX).await;
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn cancel_stops_the_wait() {
    let f = fixture().await;
    let mut rx = f.connect("c", AgentType::Codex).await;
    f.fail_turn(
        "c",
        AgentType::Codex,
        record("limit", &["retry"], "rate limited"),
    )
    .await;
    assert!(f.service.cancel("c").await);
    assert!(!f.service.cancel("c").await);
    f.service.fire_due(u64::MAX).await;
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn a_turn_already_running_when_the_wait_ends_is_left_alone() {
    let f = fixture().await;
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    f.fail_turn(
        "c",
        AgentType::ClaudeCode,
        record("service", &["retry"], "Overloaded"),
    )
    .await;
    let state = f.manager.get_state("c").await.unwrap();
    state.write().await.turn_in_flight = true;
    f.service.fire_due(due_at(&f).await).await;
    assert!(rx.try_recv().is_err());
    assert!(f.service.pending().await.is_empty());
}

#[tokio::test]
async fn resumes_stop_at_the_cap_from_the_settings() {
    let f = fixture().await;
    set_auto_resume_settings_core(
        &f.db.conn,
        &EventEmitter::Noop,
        AutoResumeSettings {
            max_attempts: 2,
            ..AutoResumeSettings::default()
        },
    )
    .await
    .unwrap();
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    for attempt in 1..=2 {
        f.fail_turn(
            "c",
            AgentType::ClaudeCode,
            record("service", &["retry"], "API Error: 503"),
        )
        .await;
        f.service.fire_due(due_at(&f).await).await;
        let (_, id) = sent_text(rx.try_recv().unwrap_or_else(|_| panic!("resume {attempt}")));
        // The connection echoes the resume as a user message.
        f.event(
            "c",
            AcpEvent::UserMessage {
                message_id: id.unwrap(),
                blocks: Vec::new(),
            },
        )
        .await;
        // The test connection never runs the turn; let the next one in.
        let state = f.manager.get_state("c").await.unwrap();
        state.write().await.turn_in_flight = false;
    }
    f.fail_turn(
        "c",
        AgentType::ClaudeCode,
        record("service", &["retry"], "API Error: 503"),
    )
    .await;
    assert!(f.service.pending().await.is_empty());
    f.service.fire_due(u64::MAX).await;
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn switched_off_in_the_settings_nothing_is_continued() {
    let f = fixture().await;
    set_auto_resume_settings_core(
        &f.db.conn,
        &EventEmitter::Noop,
        AutoResumeSettings {
            enabled: false,
            ..AutoResumeSettings::default()
        },
    )
    .await
    .unwrap();
    let _rx = f.connect("c", AgentType::ClaudeCode).await;
    f.fail_turn(
        "c",
        AgentType::ClaudeCode,
        record("service", &["retry"], "Overloaded"),
    )
    .await;
    assert!(f.service.pending().await.is_empty());
}

#[tokio::test]
async fn switched_off_during_the_wait_nothing_goes_out() {
    let f = fixture().await;
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    f.fail_turn(
        "c",
        AgentType::ClaudeCode,
        record("service", &["retry"], "Overloaded"),
    )
    .await;
    let due = due_at(&f).await;
    // The settings write stops every wait of the running service; this one
    // is not published, so the send itself must read the setting again.
    set_auto_resume_settings_core(
        &f.db.conn,
        &EventEmitter::Noop,
        AutoResumeSettings {
            enabled: false,
            ..AutoResumeSettings::default()
        },
    )
    .await
    .unwrap();
    f.service.fire_due(due).await;
    assert!(rx.try_recv().is_err());
    assert!(f.service.pending().await.is_empty());
}

#[tokio::test]
async fn stopping_all_clears_every_wait() {
    let f = fixture().await;
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    f.fail_turn(
        "c",
        AgentType::ClaudeCode,
        record("service", &["retry"], "Overloaded"),
    )
    .await;
    let due = due_at(&f).await;
    f.service.stop_all().await;
    assert!(f.service.pending().await.is_empty());
    f.service.fire_due(due).await;
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn missed_events_hold_a_connection_until_the_user_writes() {
    let f = fixture().await;
    let _rx = f.connect("c", AgentType::ClaudeCode).await;
    let overloaded = || record("service", &["retry"], "Overloaded");
    f.fail_turn("c", AgentType::ClaudeCode, overloaded()).await;
    f.service
        .stop_all_for(super::service::ClearReason::EventsMissed)
        .await;
    assert!(f.service.pending().await.is_empty());
    // Its tries are unknown now: a next failure does not start over.
    f.fail_turn("c", AgentType::ClaudeCode, overloaded()).await;
    assert!(f.service.pending().await.is_empty());
    f.event(
        "c",
        AcpEvent::UserMessage {
            message_id: "user-typed-2".into(),
            blocks: Vec::new(),
        },
    )
    .await;
    f.fail_turn("c", AgentType::ClaudeCode, overloaded()).await;
    assert_eq!(f.service.pending().await.len(), 1);
}

#[tokio::test]
async fn a_resume_woken_after_the_time_cap_is_not_sent() {
    // The clock the send checks reads ten minutes on: the machine slept.
    // Real time while the wait is set; ten minutes on once `SLEPT` is set.
    static SLEPT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    fn later() -> u64 {
        let slept = SLEPT.load(std::sync::atomic::Ordering::Relaxed);
        crate::acp_transcript::now_epoch_ms() + if slept { 10 * 60_000 } else { 0 }
    }
    let mut f = fixture().await;
    f.service = AutoResume::new(
        f.manager.clone_ref(),
        crate::db::AppDatabase {
            conn: f.db.conn.clone(),
        },
        EventEmitter::Noop,
    )
    .with_clock(later);
    set_auto_resume_settings_core(
        &f.db.conn,
        &EventEmitter::Noop,
        AutoResumeSettings {
            max_total_minutes: 1,
            ..AutoResumeSettings::default()
        },
    )
    .await
    .unwrap();
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    f.fail_turn(
        "c",
        AgentType::ClaudeCode,
        record("service", &["retry"], "API Error: 503"),
    )
    .await;
    // Due after 30 s; the machine slept two minutes past it.
    let due = due_at(&f).await;
    SLEPT.store(true, std::sync::atomic::Ordering::Relaxed);
    f.service.fire_due(due + 120_000).await;
    assert!(rx.try_recv().is_err());
    assert!(f.service.pending().await.is_empty());
}

#[tokio::test]
async fn a_turn_that_ran_and_ended_during_the_wait_stops_the_resume() {
    // The user's turn started and ended while the wait ran, and this loop has
    // not read its events: only the connection's turn count shows it.
    let f = fixture().await;
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    f.fail_turn(
        "c",
        AgentType::ClaudeCode,
        record("service", &["retry"], "Overloaded"),
    )
    .await;
    let state = f.manager.get_state("c").await.unwrap();
    state.write().await.turns_completed += 1;
    f.service.fire_due(u64::MAX).await;
    assert!(rx.try_recv().is_err());
    assert!(f.service.pending().await.is_empty());
}

#[tokio::test]
async fn the_send_is_refused_under_the_prompt_lock_once_another_turn_ended() {
    let f = fixture().await;
    let mut rx = f.connect("c", AgentType::Codex).await;
    let state = f.manager.get_state("c").await.unwrap();
    state.write().await.turns_completed = 3;
    let send = |turns| {
        f.manager.send_prompt_if_no_turn_since(
            &f.db,
            "c",
            vec![PromptInputBlock::Text {
                text: RESUME_MESSAGE.into(),
            }],
            format!("{RESUME_MESSAGE_ID_PREFIX}x"),
            Expect {
                turns_completed: turns,
                deadline_ms: u64::MAX,
                gate: SendGate::default(),
            },
        )
    };
    assert!(matches!(
        send(2).await,
        Err(crate::acp::error::AcpError::TurnInProgress)
    ));
    assert!(rx.try_recv().is_err());
    send(3).await.unwrap();
    assert_eq!(sent_text(rx.try_recv().unwrap()).0, RESUME_MESSAGE);
}

#[tokio::test]
async fn a_turn_already_started_when_the_failure_is_read_is_not_followed() {
    let f = fixture().await;
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    let state = f.manager.get_state("c").await.unwrap();
    state.write().await.turn_in_flight = true;
    f.fail_turn(
        "c",
        AgentType::ClaudeCode,
        record("service", &["retry"], "Overloaded"),
    )
    .await;
    assert!(f.service.pending().await.is_empty());
    state.write().await.turn_in_flight = false;
    f.service.fire_due(u64::MAX).await;
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn missed_events_stop_every_wait() {
    let f = fixture().await;
    let service = std::sync::Arc::new(AutoResume::new(
        f.manager.clone_ref(),
        crate::db::AppDatabase {
            conn: f.db.conn.clone(),
        },
        EventEmitter::Noop,
    ));
    let mut rx_conn = f.connect("c", AgentType::ClaudeCode).await;
    let env = |payload| EventEnvelope {
        seq: 1,
        connection_id: "c".into(),
        payload,
    };
    service
        .on_event(&env(AcpEvent::SessionFailure {
            record: record("service", &["retry"], "Overloaded"),
        }))
        .await;
    service
        .on_event(&env(AcpEvent::TurnComplete {
            session_id: "s".into(),
            stop_reason: "end_turn".into(),
            agent_type: "claude_code".into(),
        }))
        .await;
    assert_eq!(service.pending().await.len(), 1);

    // Overflow the subscriber before the loop reads anything.
    let bus = crate::acp::internal_bus::InternalEventBus::new(Default::default());
    let rx = bus.subscribe();
    for _ in 0..5000 {
        bus.send(std::sync::Arc::new(env(AcpEvent::StatusChanged {
            status: crate::acp::types::ConnectionStatus::Connected,
        })));
    }
    let task = tokio::spawn(super::service::run(service.clone(), rx));
    for _ in 0..200 {
        if service.pending().await.is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    task.abort();
    assert!(service.pending().await.is_empty());
    service.fire_due(u64::MAX).await;
    assert!(rx_conn.try_recv().is_err());
}

#[tokio::test]
async fn a_failed_turn_the_user_stopped_is_not_continued() {
    let f = fixture().await;
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    f.event(
        "c",
        AcpEvent::SessionFailure {
            record: record("service", &["retry"], "API Error: 503"),
        },
    )
    .await;
    f.event(
        "c",
        AcpEvent::TurnComplete {
            session_id: "s".into(),
            stop_reason: "cancelled".into(),
            agent_type: "claude_code".into(),
        },
    )
    .await;
    assert!(f.service.pending().await.is_empty());
    // The failure note went with it: a later clean turn end schedules nothing.
    f.event(
        "c",
        AcpEvent::TurnComplete {
            session_id: "s".into(),
            stop_reason: "end_turn".into(),
            agent_type: "claude_code".into(),
        },
    )
    .await;
    assert!(f.service.pending().await.is_empty());
    f.service.fire_due(u64::MAX).await;
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn a_send_past_the_time_cap_is_refused_under_the_prompt_lock() {
    let f = fixture().await;
    let mut rx = f.connect("c", AgentType::Codex).await;
    let sent = f
        .manager
        .send_prompt_if_no_turn_since(
            &f.db,
            "c",
            vec![PromptInputBlock::Text {
                text: RESUME_MESSAGE.into(),
            }],
            format!("{RESUME_MESSAGE_ID_PREFIX}x"),
            Expect {
                turns_completed: 0,
                deadline_ms: 1,
                gate: SendGate::default(),
            },
        )
        .await;
    assert!(sent.is_err());
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn a_due_resume_goes_out_while_other_conversations_keep_talking() {
    // The failure is read an hour back, so its resume is long due when the
    // loop starts; the cap (six hours from then) is still ahead.
    fn an_hour_ago() -> u64 {
        crate::acp_transcript::now_epoch_ms() - 60 * 60_000
    }
    let f = fixture().await;
    let service = std::sync::Arc::new(
        AutoResume::new(
            f.manager.clone_ref(),
            crate::db::AppDatabase {
                conn: f.db.conn.clone(),
            },
            EventEmitter::Noop,
        )
        .with_clock(an_hour_ago),
    );
    let mut rx_conn = f.connect("c", AgentType::ClaudeCode).await;
    for payload in [
        AcpEvent::SessionFailure {
            record: record("service", &["retry"], "API Error: 503"),
        },
        AcpEvent::TurnComplete {
            session_id: "s".into(),
            stop_reason: "end_turn".into(),
            agent_type: "claude_code".into(),
        },
    ] {
        service
            .on_event(&EventEnvelope {
                seq: 1,
                connection_id: "c".into(),
                payload,
            })
            .await;
    }
    assert_eq!(service.pending().await.len(), 1);

    // Another conversation streams without pause, the queue never empty.
    let bus = std::sync::Arc::new(crate::acp::internal_bus::InternalEventBus::new(
        Default::default(),
    ));
    let rx = bus.subscribe();
    let chatter = {
        let bus = bus.clone();
        tokio::spawn(async move {
            loop {
                for _ in 0..8 {
                    bus.send(std::sync::Arc::new(EventEnvelope {
                        seq: 1,
                        connection_id: "other".into(),
                        payload: AcpEvent::StatusChanged {
                            status: crate::acp::types::ConnectionStatus::Prompting,
                        },
                    }));
                }
                tokio::task::yield_now().await;
            }
        })
    };
    let task = tokio::spawn(super::service::run(service.clone(), rx));
    let got = tokio::time::timeout(std::time::Duration::from_secs(5), rx_conn.recv()).await;
    chatter.abort();
    task.abort();
    let cmd = got
        .expect("the resume went out in time")
        .expect("a command");
    assert_eq!(sent_text(cmd).0, RESUME_MESSAGE);
}

#[tokio::test]
async fn a_user_message_with_the_prefix_but_another_id_is_the_users() {
    let f = fixture().await;
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    f.fail_turn(
        "c",
        AgentType::ClaudeCode,
        record("service", &["retry"], "Overloaded"),
    )
    .await;
    f.event(
        "c",
        AcpEvent::UserMessage {
            message_id: format!("{RESUME_MESSAGE_ID_PREFIX}chosen-by-a-caller"),
            blocks: Vec::new(),
        },
    )
    .await;
    assert!(f.service.pending().await.is_empty());
    f.service.fire_due(u64::MAX).await;
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn a_turn_the_agent_started_itself_blocks_the_send() {
    let f = fixture().await;
    let mut rx = f.connect("c", AgentType::Codex).await;
    let state = f.manager.get_state("c").await.unwrap();
    state.write().await.agent_initiated_turn = true;
    let sent = f
        .manager
        .send_prompt_if_no_turn_since(
            &f.db,
            "c",
            vec![PromptInputBlock::Text {
                text: RESUME_MESSAGE.into(),
            }],
            format!("{RESUME_MESSAGE_ID_PREFIX}x"),
            Expect {
                turns_completed: 0,
                deadline_ms: u64::MAX,
                gate: SendGate::default(),
            },
        )
        .await;
    assert!(matches!(
        sent,
        Err(crate::acp::error::AcpError::TurnInProgress)
    ));
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn a_send_stuck_on_one_connection_holds_up_no_other_and_a_cancel_wakes_it() {
    let f = fixture().await;
    let service = std::sync::Arc::new(AutoResume::new(
        f.manager.clone_ref(),
        crate::db::AppDatabase {
            conn: f.db.conn.clone(),
        },
        EventEmitter::Noop,
    ));
    let mut rx_a = f.connect("a", AgentType::ClaudeCode).await;
    let mut rx_b = f.connect("b", AgentType::Codex).await;
    // Fill a's command channel, so its next send waits for room.
    let state_a = f.manager.get_state("a").await.unwrap();
    let cid_a = state_a.read().await.conversation_id.unwrap();
    for _ in 0..4 {
        f.manager
            .send_prompt(
                "a",
                vec![PromptInputBlock::Text {
                    text: "earlier".into(),
                }],
            )
            .await
            .unwrap();
        state_a.write().await.turn_in_flight = false;
    }
    for conn in ["a", "b"] {
        for payload in [
            AcpEvent::SessionFailure {
                record: record("service", &["retry"], "Overloaded"),
            },
            AcpEvent::TurnComplete {
                session_id: "s".into(),
                stop_reason: "end_turn".into(),
                agent_type: "x".into(),
            },
        ] {
            service
                .on_event(&EventEnvelope {
                    seq: 1,
                    connection_id: conn.into(),
                    payload,
                })
                .await;
        }
    }
    // The failed turn left a's row waiting for review.
    crate::db::service::conversation_service::update_status(
        &f.db.conn,
        cid_a,
        ConversationStatus::PendingReview,
    )
    .await
    .unwrap();
    let firing = {
        let service = service.clone();
        tokio::spawn(async move { service.fire_due(u64::MAX).await })
    };
    let wait = std::time::Duration::from_secs(5);
    // b goes out while a waits for room.
    let b = tokio::time::timeout(wait, rx_b.recv())
        .await
        .expect("b in time")
        .unwrap();
    assert_eq!(sent_text(b).0, RESUME_MESSAGE);
    // The tracker is free: a's cancel answers at once, and wins.
    assert!(tokio::time::timeout(wait, service.cancel("a"))
        .await
        .expect("no wait"));
    // The cancel wakes a's send from its wait for room: it ends with the
    // channel still full.
    tokio::time::timeout(wait, firing)
        .await
        .expect("send done")
        .unwrap();
    for _ in 0..4 {
        rx_a.recv().await.unwrap();
    }
    assert!(rx_a.try_recv().is_err());
    // The resume never went out: a's row is back as the failed turn left it,
    // not cancelled.
    let row = crate::db::service::conversation_service::get_by_id(&f.db.conn, cid_a)
        .await
        .unwrap();
    assert_eq!(row.status, "pending_review");
}

#[tokio::test]
async fn sent_is_told_when_the_echo_is_read_before_the_next_wait() {
    let f = fixture().await;
    let broadcaster = std::sync::Arc::new(crate::web::event_bridge::WebEventBroadcaster::new());
    let mut heard = broadcaster.subscribe();
    let emitter = EventEmitter::WebOnly {
        broadcaster: broadcaster.clone(),
        bus: std::sync::Arc::new(crate::acp::internal_bus::InternalEventBus::new(
            Default::default(),
        )),
    };
    let service = AutoResume::new(
        f.manager.clone_ref(),
        crate::db::AppDatabase {
            conn: f.db.conn.clone(),
        },
        emitter,
    );
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    let env = |payload| EventEnvelope {
        seq: 1,
        connection_id: "c".into(),
        payload,
    };
    let fail = |title: &str| {
        [
            env(AcpEvent::SessionFailure {
                record: record("service", &["retry"], title),
            }),
            env(AcpEvent::TurnComplete {
                session_id: "s".into(),
                stop_reason: "end_turn".into(),
                agent_type: "claude_code".into(),
            }),
        ]
    };
    for e in fail("API Error: 503") {
        service.on_event(&e).await;
    }
    service.fire_due(u64::MAX).await;
    let (_, id) = sent_text(rx.try_recv().unwrap());
    // The connection echoes it; then the resumed turn fails again.
    service
        .on_event(&env(AcpEvent::UserMessage {
            message_id: id.unwrap(),
            blocks: Vec::new(),
        }))
        .await;
    // The test connection runs no turn; its end would clear the flag.
    let state = f.manager.get_state("c").await.unwrap();
    state.write().await.turn_in_flight = false;
    for e in fail("API Error: 503") {
        service.on_event(&e).await;
    }
    let mut states = Vec::new();
    while let Ok(event) = heard.try_recv() {
        if event.channel == super::service::AUTO_RESUME_EVENT {
            states.push(event.payload["state"].as_str().unwrap().to_string());
        }
    }
    assert_eq!(states, vec!["scheduled", "sent", "scheduled"]);
}

#[tokio::test]
async fn a_turn_that_ends_in_a_refusal_is_not_continued() {
    let f = fixture().await;
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    f.event(
        "c",
        AcpEvent::SessionFailure {
            record: record("service", &["retry"], "API Error: 503"),
        },
    )
    .await;
    f.event(
        "c",
        AcpEvent::TurnComplete {
            session_id: "s".into(),
            stop_reason: "refusal".into(),
            agent_type: "claude_code".into(),
        },
    )
    .await;
    assert!(f.service.pending().await.is_empty());
    f.service.fire_due(u64::MAX).await;
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn a_time_cap_lowered_during_the_wait_stops_the_send() {
    static NOW: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    fn now() -> u64 {
        NOW.load(std::sync::atomic::Ordering::Relaxed)
    }
    let start = crate::acp_transcript::now_epoch_ms();
    NOW.store(start, std::sync::atomic::Ordering::Relaxed);
    let f = fixture().await;
    let service = AutoResume::new(
        f.manager.clone_ref(),
        crate::db::AppDatabase {
            conn: f.db.conn.clone(),
        },
        EventEmitter::Noop,
    )
    .with_clock(now);
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    for payload in [
        AcpEvent::SessionFailure {
            record: record("service", &["retry"], "API Error: 503"),
        },
        AcpEvent::TurnComplete {
            session_id: "s".into(),
            stop_reason: "end_turn".into(),
            agent_type: "claude_code".into(),
        },
    ] {
        service
            .on_event(&EventEnvelope {
                seq: 1,
                connection_id: "c".into(),
                payload,
            })
            .await;
    }
    assert_eq!(service.pending().await.len(), 1);
    // Six hours were allowed when the wait began; now one minute is, and
    // two have passed.
    set_auto_resume_settings_core(
        &f.db.conn,
        &EventEmitter::Noop,
        AutoResumeSettings {
            max_total_minutes: 1,
            ..AutoResumeSettings::default()
        },
    )
    .await
    .unwrap();
    NOW.store(start + 2 * 60_000, std::sync::atomic::Ordering::Relaxed);
    service.fire_due(u64::MAX).await;
    assert!(rx.try_recv().is_err());
    assert!(service.pending().await.is_empty());
}

/// A service whose announcements can be read back, with what it said.
fn heard_service(
    f: &Fixture,
) -> (
    AutoResume,
    tokio::sync::broadcast::Receiver<crate::web::event_bridge::WebEvent>,
) {
    let broadcaster = std::sync::Arc::new(crate::web::event_bridge::WebEventBroadcaster::new());
    let heard = broadcaster.subscribe();
    let emitter = EventEmitter::WebOnly {
        broadcaster,
        bus: std::sync::Arc::new(crate::acp::internal_bus::InternalEventBus::new(
            Default::default(),
        )),
    };
    let service = AutoResume::new(
        f.manager.clone_ref(),
        crate::db::AppDatabase {
            conn: f.db.conn.clone(),
        },
        emitter,
    );
    (service, heard)
}

/// Each announcement heard so far, as `state` or `state:reason`.
fn told(
    heard: &mut tokio::sync::broadcast::Receiver<crate::web::event_bridge::WebEvent>,
) -> Vec<String> {
    let mut states = Vec::new();
    while let Ok(event) = heard.try_recv() {
        if event.channel == super::service::AUTO_RESUME_EVENT {
            let state = event.payload["state"].as_str().unwrap().to_string();
            states.push(match event.payload["reason"].as_str() {
                Some(reason) => format!("{state}:{reason}"),
                None => state,
            });
        }
    }
    states
}

fn on(conn: &str, payload: AcpEvent) -> EventEnvelope {
    EventEnvelope {
        seq: 1,
        connection_id: conn.into(),
        payload,
    }
}

fn turn_end(stop_reason: &str) -> AcpEvent {
    AcpEvent::TurnComplete {
        session_id: "s".into(),
        stop_reason: stop_reason.into(),
        agent_type: "claude_code".into(),
    }
}

#[tokio::test]
async fn a_turn_the_agent_ran_during_the_wait_clears_the_window_countdown() {
    let f = fixture().await;
    let (service, mut heard) = heard_service(&f);
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    let failure = AcpEvent::SessionFailure {
        record: record("service", &["retry"], "API Error: 503"),
    };
    service.on_event(&on("c", failure)).await;
    service.on_event(&on("c", turn_end("end_turn"))).await;
    // The agent starts a turn of its own (no user message) and it ends well.
    service.on_event(&on("c", turn_end("end_turn"))).await;
    assert!(service.pending().await.is_empty());
    service.fire_due(u64::MAX).await;
    assert!(rx.try_recv().is_err());
    assert_eq!(told(&mut heard), vec!["scheduled", "cleared:busy"]);
}

#[tokio::test]
async fn a_refusal_during_the_wait_clears_the_window_countdown() {
    let f = fixture().await;
    let (service, mut heard) = heard_service(&f);
    let _rx = f.connect("c", AgentType::ClaudeCode).await;
    let failure = AcpEvent::SessionFailure {
        record: record("service", &["retry"], "API Error: 503"),
    };
    service.on_event(&on("c", failure)).await;
    service.on_event(&on("c", turn_end("end_turn"))).await;
    service.on_event(&on("c", turn_end("refusal"))).await;
    assert!(service.pending().await.is_empty());
    assert_eq!(told(&mut heard), vec!["scheduled", "cleared:refusal"]);
}

#[tokio::test]
async fn the_echo_of_a_sent_resume_read_after_missed_events_keeps_the_hold() {
    let f = fixture().await;
    let (service, mut heard) = heard_service(&f);
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    let fail = || AcpEvent::SessionFailure {
        record: record("service", &["retry"], "API Error: 503"),
    };
    service.on_event(&on("c", fail())).await;
    service.on_event(&on("c", turn_end("end_turn"))).await;
    service.fire_due(u64::MAX).await;
    let (_, id) = sent_text(rx.try_recv().unwrap());
    // Events are missed with the resume's echo still unread.
    service
        .stop_all_for(super::service::ClearReason::EventsMissed)
        .await;
    service
        .on_event(&on(
            "c",
            AcpEvent::UserMessage {
                message_id: id.unwrap(),
                blocks: Vec::new(),
            },
        ))
        .await;
    let state = f.manager.get_state("c").await.unwrap();
    state.write().await.turn_in_flight = false;
    // The resumed turn fails again: no new run from the first try.
    service.on_event(&on("c", fail())).await;
    service.on_event(&on("c", turn_end("end_turn"))).await;
    assert!(service.pending().await.is_empty());
    assert_eq!(told(&mut heard), vec!["scheduled"]);
}

#[tokio::test]
async fn a_connection_that_drops_while_the_send_waits_gets_no_resume() {
    let f = fixture().await;
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    let state = f.manager.get_state("c").await.unwrap();
    // Fill the command channel, so the send waits for room.
    for _ in 0..4 {
        f.manager
            .send_prompt(
                "c",
                vec![PromptInputBlock::Text {
                    text: "earlier".into(),
                }],
            )
            .await
            .unwrap();
        state.write().await.turn_in_flight = false;
    }
    let gate = SendGate::default();
    let send = {
        let manager = f.manager.clone_ref();
        let db = crate::db::AppDatabase {
            conn: f.db.conn.clone(),
        };
        let gate = gate.clone();
        tokio::spawn(async move {
            manager
                .send_prompt_if_no_turn_since(
                    &db,
                    "c",
                    vec![PromptInputBlock::Text {
                        text: RESUME_MESSAGE.into(),
                    }],
                    format!("{RESUME_MESSAGE_ID_PREFIX}x"),
                    Expect {
                        turns_completed: 0,
                        deadline_ms: u64::MAX,
                        gate,
                    },
                )
                .await
        })
    };
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    // The connection fails before the service reads the event saying so;
    // then room frees up.
    state.write().await.status = crate::acp::types::ConnectionStatus::Error;
    rx.recv().await.unwrap();
    let sent = tokio::time::timeout(std::time::Duration::from_secs(5), send)
        .await
        .expect("send done")
        .unwrap();
    assert!(matches!(
        sent,
        Err(crate::acp::error::AcpError::ConnectionNotFound(_))
    ));
    assert!(!gate.sent());
    for _ in 0..3 {
        rx.recv().await.unwrap();
    }
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn a_resume_whose_connection_failed_unseen_is_cleared_as_disconnected() {
    let f = fixture().await;
    let (service, mut heard) = heard_service(&f);
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    service
        .on_event(&on(
            "c",
            AcpEvent::SessionFailure {
                record: record("service", &["retry"], "API Error: 503"),
            },
        ))
        .await;
    service.on_event(&on("c", turn_end("end_turn"))).await;
    let state = f.manager.get_state("c").await.unwrap();
    state.write().await.status = crate::acp::types::ConnectionStatus::Disconnected;
    service.fire_due(u64::MAX).await;
    assert!(rx.try_recv().is_err());
    assert_eq!(told(&mut heard), vec!["scheduled", "cleared:disconnected"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cancel_racing_a_new_wait_is_told_after_it() {
    let f = fixture().await;
    let (service, mut heard) = heard_service(&f);
    let service = std::sync::Arc::new(service);
    for round in 0..30 {
        let conn = format!("c{round}");
        let _rx = f.connect(&conn, AgentType::ClaudeCode).await;
        service
            .on_event(&on(
                &conn,
                AcpEvent::SessionFailure {
                    record: record("service", &["retry"], "API Error: 503"),
                },
            ))
            .await;
        let ending = {
            let (service, conn) = (service.clone(), conn.clone());
            tokio::spawn(async move { service.on_event(&on(&conn, turn_end("end_turn"))).await })
        };
        let cancelling = {
            let (service, conn) = (service.clone(), conn.clone());
            tokio::spawn(async move { service.cancel(&conn).await })
        };
        ending.await.unwrap();
        cancelling.await.unwrap();
        // What the window was told last matches what is waiting.
        let waiting = !service.pending().await.is_empty();
        let states = told(&mut heard);
        assert_eq!(
            states.last().map(String::as_str) == Some("scheduled"),
            waiting,
            "round {round}: {states:?}"
        );
        service.cancel(&conn).await;
        told(&mut heard);
    }
}

#[tokio::test]
async fn caps_lowered_while_a_send_waits_stop_it_before_it_goes_out() {
    let f = fixture().await;
    let (service, mut heard) = heard_service(&f);
    let service = std::sync::Arc::new(service);
    let mut rx = f.connect("a", AgentType::ClaudeCode).await;
    // Fill the command channel, so the resume's send waits for room.
    let state = f.manager.get_state("a").await.unwrap();
    for _ in 0..4 {
        f.manager
            .send_prompt(
                "a",
                vec![PromptInputBlock::Text {
                    text: "earlier".into(),
                }],
            )
            .await
            .unwrap();
        state.write().await.turn_in_flight = false;
    }
    service
        .on_event(&on(
            "a",
            AcpEvent::SessionFailure {
                record: record("service", &["retry"], "Overloaded"),
            },
        ))
        .await;
    service.on_event(&on("a", turn_end("end_turn"))).await;
    let firing = {
        let service = service.clone();
        tokio::spawn(async move { service.fire_due(u64::MAX).await })
    };
    // Give the send time to pass its claim and get stuck on the full channel.
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert!(!firing.is_finished(), "the send waits for room");
    // The settings now allow no resume at all.
    let policy = AutoResumeSettings::default().policy().unwrap();
    service
        .apply_caps(&super::policy::Policy {
            max_attempts: 0,
            ..policy
        })
        .await;
    let wait = std::time::Duration::from_secs(5);
    tokio::time::timeout(wait, firing)
        .await
        .expect("send done")
        .unwrap();
    for _ in 0..4 {
        rx.recv().await.unwrap();
    }
    assert!(rx.try_recv().is_err(), "the continue never went out");
    assert!(service.pending().await.is_empty());
    assert_eq!(told(&mut heard), vec!["scheduled", "exhausted"]);
}

#[tokio::test]
async fn a_time_cap_lowered_while_the_send_waits_stops_it_then() {
    let f = fixture().await;
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    let state = f.manager.get_state("c").await.unwrap();
    // Fill the command channel, so the send waits for room.
    for _ in 0..4 {
        f.manager
            .send_prompt(
                "c",
                vec![PromptInputBlock::Text {
                    text: "earlier".into(),
                }],
            )
            .await
            .unwrap();
        state.write().await.turn_in_flight = false;
    }
    let gate = SendGate::default();
    let send = {
        let manager = f.manager.clone_ref();
        let db = crate::db::AppDatabase {
            conn: f.db.conn.clone(),
        };
        let gate = gate.clone();
        tokio::spawn(async move {
            manager
                .send_prompt_if_no_turn_since(
                    &db,
                    "c",
                    vec![PromptInputBlock::Text {
                        text: RESUME_MESSAGE.into(),
                    }],
                    format!("{RESUME_MESSAGE_ID_PREFIX}x"),
                    Expect {
                        turns_completed: 0,
                        deadline_ms: u64::MAX,
                        gate,
                    },
                )
                .await
        })
    };
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(!send.is_finished(), "the send waits for room");
    // The settings were saved with a cap that ends shortly.
    gate.lower_deadline(crate::acp_transcript::now_epoch_ms() + 200);
    let sent = tokio::time::timeout(std::time::Duration::from_secs(5), send)
        .await
        .expect("send stops at the lowered cap")
        .unwrap();
    assert!(
        matches!(&sent, Err(e) if e.to_string().contains(crate::acp::manager::auto_resume_send::PAST_DEADLINE)),
        "{sent:?}"
    );
    assert!(!gate.sent());
    // Room frees up: only the four earlier prompts were ever queued.
    for _ in 0..4 {
        rx.recv().await.unwrap();
    }
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn a_turn_end_during_a_settings_save_waits_for_the_new_settings() {
    let f = fixture().await;
    let (service, mut heard) = heard_service(&f);
    let service = std::sync::Arc::new(service);
    let _rx = f.connect("c", AgentType::ClaudeCode).await;
    service
        .on_event(&on(
            "c",
            AcpEvent::SessionFailure {
                record: record("service", &["retry"], "Overloaded"),
            },
        ))
        .await;
    // A save that switches off is under way: its write has not finished.
    let (release, written) = tokio::sync::oneshot::channel::<()>();
    let saving = {
        let service = service.clone();
        let db = f.db.conn.clone();
        tokio::spawn(async move {
            service
                .save_settings(None, async move {
                    written.await.unwrap();
                    set_auto_resume_settings_core(
                        &db,
                        &EventEmitter::Noop,
                        AutoResumeSettings {
                            enabled: false,
                            ..AutoResumeSettings::default()
                        },
                    )
                    .await
                    .map(|_| ())
                })
                .await
        })
    };
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    let ending = {
        let service = service.clone();
        tokio::spawn(async move { service.on_event(&on("c", turn_end("end_turn"))).await })
    };
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert!(!ending.is_finished(), "the turn end waits for the save");
    release.send(()).unwrap();
    saving.await.unwrap().unwrap();
    ending.await.unwrap();
    // Read by the settings the save wrote: no countdown was ever told.
    assert!(service.pending().await.is_empty());
    assert!(told(&mut heard).is_empty());
}

#[tokio::test]
async fn a_turn_end_read_only_after_switching_on_again_is_not_continued() {
    let f = fixture().await;
    let (service, mut heard) = heard_service(&f);
    let _rx = f.connect("c", AgentType::ClaudeCode).await;
    let off = AutoResumeSettings {
        enabled: false,
        ..AutoResumeSettings::default()
    };
    // The turn had ended (no turns since) when the switch went off.
    service
        .save_settings(None, async {
            set_auto_resume_settings_core(&f.db.conn, &EventEmitter::Noop, off)
                .await
                .map(|_| ())
        })
        .await
        .unwrap();
    let on_again = AutoResumeSettings::default();
    service
        .save_settings(on_again.policy(), async {
            set_auto_resume_settings_core(&f.db.conn, &EventEmitter::Noop, on_again)
                .await
                .map(|_| ())
        })
        .await
        .unwrap();
    // Its failure and end are read only now.
    service
        .on_event(&on(
            "c",
            AcpEvent::SessionFailure {
                record: record("service", &["retry"], "Overloaded"),
            },
        ))
        .await;
    service.on_event(&on("c", turn_end("end_turn"))).await;
    assert!(service.pending().await.is_empty());
    // A turn that ends after switching on is continued.
    let state = f.manager.get_state("c").await.unwrap();
    state.write().await.turns_completed = 1;
    service
        .on_event(&on(
            "c",
            AcpEvent::SessionFailure {
                record: record("service", &["retry"], "Overloaded"),
            },
        ))
        .await;
    service.on_event(&on("c", turn_end("end_turn"))).await;
    assert_eq!(service.pending().await.len(), 1);
    assert_eq!(told(&mut heard), vec!["scheduled"]);
}

#[tokio::test]
async fn a_turn_end_read_after_the_time_cap_is_not_continued() {
    // The turn ended ten minutes before its events are read (the machine
    // slept with them queued); the cap is one minute from that end.
    let f = fixture().await;
    set_auto_resume_settings_core(
        &f.db.conn,
        &EventEmitter::Noop,
        AutoResumeSettings {
            max_total_minutes: 1,
            ..AutoResumeSettings::default()
        },
    )
    .await
    .unwrap();
    let mut rx = f.connect("c", AgentType::ClaudeCode).await;
    let state = f.manager.get_state("c").await.unwrap();
    state.write().await.turn_ended_at = Some(chrono::Utc::now() - chrono::Duration::minutes(10));
    f.fail_turn(
        "c",
        AgentType::ClaudeCode,
        record("service", &["retry"], "API Error: 503"),
    )
    .await;
    assert!(f.service.pending().await.is_empty());
    assert!(rx.try_recv().is_err());
}
