//! 分叉没存上的连接（移植 dodoer #2350 的后端部分）：`fork_session` 发出
//! `Fork` 以后，智能体回了分叉结果，连接已经换到新会话，可 `persist_fork_outcome`
//! 写库失败了，会话行还指着旧会话。这时连接和行对不上，再往这条连接上发消息，
//! 就会发进用户在侧栏里看不到的那个会话。
//!
//! 做法：写库失败时先给这条连接打上标记（在分叉任务放开 `prompt_guard` 之前，
//! 所以调用方中途离开也有效），两处发送闸门见到标记就以 `ForkUnsaved` 拒绝，
//! 什么都不发、不动行、不广播；调用方还在时由 `settle` 关掉连接，前端按行里的
//! 旧会话重新连上。不做「把连接换回旧会话」：智能体那边旧会话已经关了，
//! 重新接上又是一次长等待，主循环里也没有这条命令。
//!
//! 只在「协议已经换了会话、写库失败」时打标记；`Fork` 没发出去或协议回包失败时
//! 连接还在旧会话上，打了标记会把好好的连接锁死。

use std::collections::HashSet;
use std::sync::Mutex;

use super::ConnectionManager;
use crate::acp::error::AcpError;

/// 进程内被标记的连接 ID。连接 ID 是全局唯一的，所以不用挂在某个 manager 上。
static UNSYNCED: Mutex<Option<HashSet<String>>> = Mutex::new(None);

fn with_set<R>(f: impl FnOnce(&mut HashSet<String>) -> R) -> R {
    let mut guard = UNSYNCED.lock().unwrap_or_else(|p| p.into_inner());
    f(guard.get_or_insert_with(HashSet::new))
}

/// 这条连接分叉以后没存上：从现在起拒绝它上面的所有发送。
pub(super) fn mark(conn_id: &str) {
    with_set(|set| {
        set.insert(conn_id.to_string());
    });
}

/// 发送闸门：被标记的连接返回 `ForkUnsaved`。
pub(super) fn admit(conn_id: &str) -> Result<(), AcpError> {
    if with_set(|set| set.contains(conn_id)) {
        tracing::warn!(
            connection_id = %conn_id,
            "[ACP] prompt refused: the fork on this connection was not saved"
        );
        return Err(AcpError::ForkUnsaved);
    }
    Ok(())
}

/// 调用方还在时收尾：被标记的连接先关掉，关掉以后再去掉标记，
/// 中间不会漏进一条发送。没被标记的什么都不做。
pub(super) async fn settle(manager: &ConnectionManager, conn_id: &str) {
    if !with_set(|set| set.contains(conn_id)) {
        return;
    }
    if let Err(e) = manager.disconnect(conn_id).await {
        tracing::debug!(
            connection_id = %conn_id,
            "[ACP] closing a connection whose fork was not saved: {e}"
        );
    }
    with_set(|set| {
        set.remove(conn_id);
    });
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::Arc;

    use sea_orm::{ConnectionTrait, DbBackend, Statement};
    use tokio::sync::{mpsc, RwLock};

    use super::*;
    use crate::acp::connection::{AgentConnection, ConnectionCommand};
    use crate::acp::session_state::SessionState;
    use crate::acp::types::{AcpEvent, ConnectionStatus, PromptInputBlock};
    use crate::db::service::conversation_service;
    use crate::db::{test_helpers, AppDatabase};
    use crate::models::agent::AgentType;
    use crate::web::event_bridge::EventEmitter;

    /// 一个已连接、绑在 `conversation_id` 上的连接，命令通道交给测试。
    async fn insert_connection(
        mgr: &ConnectionManager,
        conn_id: &str,
        working_dir: &str,
        conversation_id: i32,
    ) -> (mpsc::Receiver<ConnectionCommand>, Arc<RwLock<SessionState>>) {
        let (tx, rx) = mpsc::channel::<ConnectionCommand>(4);
        let mut state = SessionState::new(
            conn_id.to_string(),
            AgentType::ClaudeCode,
            Some(PathBuf::from(working_dir)),
            "test-window".to_string(),
            None,
        );
        state.conversation_id = Some(conversation_id);
        state.status = ConnectionStatus::Connected;
        let state = Arc::new(RwLock::new(state));
        let conn = AgentConnection {
            id: conn_id.to_string(),
            agent_type: AgentType::ClaudeCode,
            owner_window_label: "test-window".to_string(),
            cmd_tx: tx,
            handshake: tokio_util::sync::CancellationToken::new(),
            state: state.clone(),
            emitter: EventEmitter::Noop,
            prompt_lock: Arc::new(tokio::sync::Mutex::new(())),
            config_fingerprint: String::new(),
            last_observed_fingerprint: String::new(),
            child_pid: Arc::new(std::sync::atomic::AtomicU32::new(0)),
        };
        mgr.connections
            .lock()
            .await
            .insert(conn_id.to_string(), conn);
        (rx, state)
    }

    /// 一条绑在 `session-S1` 上的对话行。
    async fn seed_row(db: &AppDatabase, working_dir: &str) -> (i32, i32) {
        let folder_id = test_helpers::seed_folder(db, working_dir).await;
        let row = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Topic".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, row.id, "session-S1", &[])
            .await
            .unwrap();
        (folder_id, row.id)
    }

    fn text(t: &str) -> Vec<PromptInputBlock> {
        vec![PromptInputBlock::Text { text: t.into() }]
    }

    #[tokio::test]
    async fn a_failed_fork_write_closes_the_connection_and_sends_nothing() {
        let wd = "/tmp/fork-unsaved-close";
        let conn_id = "conn-fork-unsaved-close";
        let db = test_helpers::fresh_in_memory_db().await;
        let (_folder, row_id) = seed_row(&db, wd).await;
        // 写库一律失败：分叉的第一步就是改这一行。
        db.conn
            .execute(Statement::from_string(
                DbBackend::Sqlite,
                format!(
                    r#"CREATE TRIGGER refuse_fork_write
                       BEFORE UPDATE ON conversation
                       WHEN OLD.id = {row_id}
                       BEGIN
                         SELECT RAISE(FAIL, 'injected fork write failure');
                       END"#
                ),
            ))
            .await
            .expect("install fork write failure trigger");

        let mgr = ConnectionManager::new();
        let (mut rx, _state) = insert_connection(&mgr, conn_id, wd, row_id).await;
        // 假的连接主循环：回一个分叉结果（连接已经换到 S2），然后记下之后收到的命令。
        let fake_loop = tokio::spawn(async move {
            let mut after_fork = Vec::new();
            if let Some(ConnectionCommand::Fork { reply, .. }) = rx.recv().await {
                let _ = reply.send(Ok(crate::acp::types::ForkProtocolResult {
                    forked_session_id: "session-S2".into(),
                    original_session_id: "session-S1".into(),
                }));
            } else {
                panic!("the fork must reach the agent first");
            }
            while let Some(cmd) = rx.recv().await {
                after_fork.push(match cmd {
                    ConnectionCommand::Disconnect => "disconnect",
                    ConnectionCommand::Prompt { .. } => "prompt",
                    _ => "other",
                });
            }
            after_fork
        });

        let res = mgr.fork_session(&db, conn_id, None, None, None).await;
        assert!(
            res.is_err(),
            "a fork whose write failed must report an error"
        );
        assert!(
            mgr.get_state(conn_id).await.is_none(),
            "the out-of-step connection must be removed from the table"
        );
        // 连接移出表以后发送端都没了，假循环收完剩下的命令就结束。
        let after_fork = tokio::time::timeout(std::time::Duration::from_secs(5), fake_loop)
            .await
            .expect("the fake loop ends once the connection is gone")
            .unwrap();
        assert_eq!(
            after_fork,
            vec!["disconnect"],
            "the agent is told to disconnect and gets nothing else"
        );
        let row = conversation_service::get_by_id(&db.conn, row_id)
            .await
            .unwrap();
        assert_eq!(
            row.external_id.as_deref(),
            Some("session-S1"),
            "the row still points at the old session"
        );
        assert!(
            admit(conn_id).is_ok(),
            "the mark goes once the connection is closed"
        );
    }

    #[tokio::test]
    async fn a_connection_left_out_of_step_refuses_every_prompt() {
        let wd = "/tmp/fork-unsaved-refuse";
        let conn_id = "conn-fork-unsaved-refuse";
        let db = test_helpers::fresh_in_memory_db().await;
        let (folder_id, row_id) = seed_row(&db, wd).await;
        let before = conversation_service::get_by_id(&db.conn, row_id)
            .await
            .unwrap()
            .status;

        let mgr = ConnectionManager::new();
        let (mut rx, state) = insert_connection(&mgr, conn_id, wd, row_id).await;
        let mut events = state.read().await.event_stream().subscribe();
        // 调用方已经离开：只有分叉任务打的标记，没人来关连接。
        mark(conn_id);

        let plain = mgr.send_prompt(conn_id, text("plain")).await;
        assert!(
            matches!(plain, Err(AcpError::ForkUnsaved)),
            "send_prompt must refuse with ForkUnsaved, got {plain:?}"
        );
        let linked = mgr
            .send_prompt_linked(
                &db,
                conn_id,
                text("linked"),
                Some(folder_id),
                Some(row_id),
                None,
            )
            .await;
        assert!(
            matches!(linked, Err(AcpError::ForkUnsaved)),
            "send_prompt_linked must refuse with ForkUnsaved, got {linked:?}"
        );

        let mut sent = Vec::new();
        while let Ok(cmd) = rx.try_recv() {
            if matches!(cmd, ConnectionCommand::Prompt { .. }) {
                sent.push("prompt");
            }
        }
        assert!(sent.is_empty(), "the agent must receive no Prompt");
        assert!(
            !state.read().await.turn_in_flight,
            "a refused prompt must not hold the turn gate"
        );
        let after = conversation_service::get_by_id(&db.conn, row_id)
            .await
            .unwrap()
            .status;
        assert_eq!(after, before, "a refused prompt must not touch the row");
        let mut user_messages = 0;
        while let Ok(env) = events.try_recv() {
            if matches!(env.payload, AcpEvent::UserMessage { .. }) {
                user_messages += 1;
            }
        }
        assert_eq!(
            user_messages, 0,
            "a refused prompt broadcasts no UserMessage"
        );

        // 收尾：关连接、去标记，别留给同一进程里的别的测试。
        settle(&mgr, conn_id).await;
        assert!(admit(conn_id).is_ok());
    }
}
