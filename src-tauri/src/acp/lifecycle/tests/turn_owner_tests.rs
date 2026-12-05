//! 旧连接断开不取消新连接正在跑的回合（#2213）。走真实的 `connection_worker_loop`：
//! 先喂 `ConversationLinked`，再喂终止事件，从 `InternalEventBus` 收状态事件。

use std::sync::Arc;

use tokio::sync::{broadcast, mpsc, RwLock};

use super::connection_worker_loop;
use crate::acp::connection::AgentConnection;
use crate::acp::internal_bus::{EventBusMetrics, InternalEventBus};
use crate::acp::manager::ConnectionManager;
use crate::acp::session_state::SessionState;
use crate::acp::types::{AcpEvent, ConnectionStatus, EventEnvelope};
use crate::db::entities::conversation::{self, ConversationStatus};
use crate::db::service::conversation_service;
use crate::db::test_helpers;
use crate::db::AppDatabase;
use crate::models::agent::AgentType;
use crate::web::event_bridge::{EventEmitter, WebEventBroadcaster};

/// 夹具：一个对话、一条旧连接 A（空闲）和一条新连接 B，都挂在这个对话上，
/// 事件都发到同一条 `InternalEventBus`。
struct Fixture {
    db: AppDatabase,
    mgr: ConnectionManager,
    conversation_id: i32,
    events: broadcast::Receiver<Arc<EventEnvelope>>,
}

fn connection(id: &str, conversation_id: i32, emitter: EventEmitter) -> AgentConnection {
    let (tx, _rx) = mpsc::channel(1);
    let mut state = SessionState::new(
        id.to_string(),
        AgentType::ClaudeCode,
        None,
        "test-window".to_string(),
        None,
    );
    state.conversation_id = Some(conversation_id);
    state.status = ConnectionStatus::Connected;
    AgentConnection {
        id: id.to_string(),
        agent_type: AgentType::ClaudeCode,
        owner_window_label: "test-window".to_string(),
        cmd_tx: tx,
        handshake: tokio_util::sync::CancellationToken::new(),
        state: Arc::new(RwLock::new(state)),
        emitter,
        prompt_lock: Arc::new(tokio::sync::Mutex::new(())),
        config_fingerprint: String::new(),
        last_observed_fingerprint: String::new(),
        child_pid: Arc::new(std::sync::atomic::AtomicU32::new(0)),
    }
}

async fn fixture() -> Fixture {
    let db = test_helpers::fresh_in_memory_db().await;
    let folder_id = test_helpers::seed_folder(&db, "/tmp/turn-owner").await;
    let conv = conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
        .await
        .unwrap();
    let bus = Arc::new(InternalEventBus::new(Arc::new(EventBusMetrics::default())));
    let events = bus.subscribe();
    let emitter = EventEmitter::web_only(Arc::new(WebEventBroadcaster::new()), bus);
    let mgr = ConnectionManager::new();
    {
        let mut map = mgr.connections.lock().await;
        map.insert("a".to_string(), connection("a", conv.id, emitter.clone()));
        map.insert("b".to_string(), connection("b", conv.id, emitter));
    }
    Fixture {
        db,
        mgr,
        conversation_id: conv.id,
        events,
    }
}

impl Fixture {
    /// 让连接 B 进入正在跑回合的样子。
    async fn b_running(&self, prompting: bool) {
        let state = self.mgr.get_state("b").await.unwrap();
        let mut s = state.write().await;
        if prompting {
            s.status = ConnectionStatus::Prompting;
        } else {
            s.turn_in_flight = true;
            s.prompt_started_at = Some(chrono::Utc::now());
        }
    }

    /// 用真实的 worker 依次处理 `payloads`，处理完才返回。
    async fn feed(&self, connection_id: &str, payloads: Vec<AcpEvent>) {
        let (tx, rx) = mpsc::channel(16);
        let worker = tokio::spawn(connection_worker_loop(
            connection_id.to_string(),
            self.db.conn.clone(),
            self.mgr.clone_ref(),
            None,
            rx,
        ));
        for (seq, payload) in payloads.into_iter().enumerate() {
            tx.send(Arc::new(EventEnvelope {
                seq: seq as u64,
                connection_id: connection_id.to_string(),
                payload,
            }))
            .await
            .unwrap();
        }
        drop(tx);
        worker.await.unwrap();
    }

    fn linked(&self) -> AcpEvent {
        AcpEvent::ConversationLinked {
            conversation_id: self.conversation_id,
            folder_id: 1,
            parent_conversation_id: None,
            parent_tool_use_id: None,
        }
    }

    async fn status(&self) -> ConversationStatus {
        use sea_orm::EntityTrait;
        conversation::Entity::find_by_id(self.conversation_id)
            .one(&self.db.conn)
            .await
            .unwrap()
            .expect("conversation row exists")
            .status
    }

    /// 总线上收到的「对话改成已取消」事件有几个。
    fn cancelled_events(&mut self) -> usize {
        let mut n = 0;
        while let Ok(env) = self.events.try_recv() {
            if let AcpEvent::ConversationStatusChanged {
                status: ConversationStatus::Cancelled,
                ..
            } = env.payload
            {
                n += 1;
            }
        }
        n
    }

    async fn failure_kept(&self) -> bool {
        crate::acp::turn_failure::load(&self.db.conn, self.conversation_id)
            .await
            .is_some()
    }
}

fn disconnected() -> AcpEvent {
    AcpEvent::StatusChanged {
        status: ConnectionStatus::Disconnected,
    }
}

fn terminal_error() -> AcpEvent {
    AcpEvent::Error {
        message: "agent process exited".into(),
        agent_type: "claude_code".into(),
        code: None,
        details: None,
        terminal: true,
    }
}

#[tokio::test]
async fn old_connection_disconnect_keeps_new_running_turn() {
    let mut f = fixture().await;
    f.b_running(true).await;

    f.feed("a", vec![f.linked(), disconnected()]).await;

    assert_eq!(f.status().await, ConversationStatus::InProgress);
    assert_eq!(f.cancelled_events(), 0, "no cancelled event for B's turn");
}

#[tokio::test]
async fn old_connection_terminal_error_keeps_new_running_turn() {
    let mut f = fixture().await;
    f.b_running(false).await;
    // A 也像是断在一轮中间，不拦的话会存下回合失败说明。
    {
        let state = f.mgr.get_state("a").await.unwrap();
        let mut s = state.write().await;
        s.turn_in_flight = true;
        s.prompt_started_at = Some(chrono::Utc::now());
    }

    f.feed("a", vec![f.linked(), terminal_error(), disconnected()])
        .await;

    assert_eq!(f.status().await, ConversationStatus::InProgress);
    assert_eq!(f.cancelled_events(), 0);
    assert!(!f.failure_kept().await, "no turn failure is kept for A");
}

#[tokio::test]
async fn running_connection_disconnect_still_cancels() {
    let mut f = fixture().await;
    f.b_running(true).await;
    {
        let state = f.mgr.get_state("b").await.unwrap();
        state.write().await.status = ConnectionStatus::Disconnected;
    }

    f.feed("b", vec![f.linked(), disconnected(), disconnected()])
        .await;

    assert_eq!(f.status().await, ConversationStatus::Cancelled);
    assert_eq!(f.cancelled_events(), 1, "cancelled is emitted exactly once");
}

#[tokio::test]
async fn late_terminal_events_keep_completed_turn() {
    let mut f = fixture().await;
    f.b_running(true).await;
    let turn_complete = AcpEvent::TurnComplete {
        session_id: "s".into(),
        stop_reason: "end_turn".into(),
        agent_type: "claude_code".into(),
    };

    f.feed(
        "b",
        vec![f.linked(), turn_complete, terminal_error(), disconnected()],
    )
    .await;

    assert_eq!(f.status().await, ConversationStatus::PendingReview);
    assert_eq!(f.cancelled_events(), 0);
}
