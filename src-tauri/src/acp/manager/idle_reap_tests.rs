//! 空闲回收选完候选到移除之间的空隙（#2469）：用 `sweep_idle_with_gap` 把保活、
//! 新回合固定插进这段空隙。

use std::path::PathBuf;
use std::time::Duration;

use super::ConnectionManager;
use crate::acp::connection::ConnectionCommand;
use crate::acp::types::ConnectionStatus;
use crate::models::agent::AgentType;
use crate::web::event_bridge::EventEmitter;

/// 放一条已连接、最后动静在 `secs_ago` 秒前的连接，返回它的命令接收端。
async fn idle_connection(
    mgr: &ConnectionManager,
    id: &str,
    secs_ago: i64,
) -> tokio::sync::mpsc::Receiver<ConnectionCommand> {
    let rx = mgr
        .insert_test_connection_live(
            id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/idle-reap")),
            EventEmitter::Noop,
        )
        .await;
    let state = mgr.get_state(id).await.expect("connection exists");
    state.write().await.last_activity_at = chrono::Utc::now() - chrono::Duration::seconds(secs_ago);
    rx
}

/// 接收端里收到了几个 `Disconnect`。
fn disconnects(rx: &mut tokio::sync::mpsc::Receiver<ConnectionCommand>) -> usize {
    let mut n = 0;
    while let Ok(cmd) = rx.try_recv() {
        if matches!(cmd, ConnectionCommand::Disconnect) {
            n += 1;
        }
    }
    n
}

#[tokio::test]
async fn keepalive_between_pick_and_removal_keeps_the_connection() {
    let mgr = ConnectionManager::new();
    let mut rx = idle_connection(&mgr, "kept", 600).await;

    let n = mgr
        .sweep_idle_with_gap(Duration::from_secs(300), async {
            assert!(mgr.touch("kept", true).await, "keepalive must land");
        })
        .await;

    assert_eq!(n, 0, "a connection kept alive in the gap is not reaped");
    assert!(
        mgr.connections.lock().await.contains_key("kept"),
        "the kept-alive connection stays in the table"
    );
    assert_eq!(disconnects(&mut rx), 0, "and never receives Disconnect");
}

#[tokio::test]
async fn new_turn_in_the_gap_survives_while_a_still_idle_connection_goes() {
    let mgr = ConnectionManager::new();
    let mut busy_rx = idle_connection(&mgr, "busy", 600).await;
    let mut idle_rx = idle_connection(&mgr, "idle", 600).await;

    let n = mgr
        .sweep_idle_with_gap(Duration::from_secs(300), async {
            let state = mgr.get_state("busy").await.unwrap();
            state.write().await.status = ConnectionStatus::Prompting;
        })
        .await;

    assert_eq!(n, 1, "only the connection still idle is reaped");
    let connections = mgr.connections.lock().await;
    assert!(
        connections.contains_key("busy"),
        "a connection that started a turn in the gap stays"
    );
    assert!(
        !connections.contains_key("idle"),
        "the still-idle connection is removed"
    );
    drop(connections);
    assert_eq!(
        disconnects(&mut busy_rx),
        0,
        "the busy one is not told to go"
    );
    assert_eq!(
        disconnects(&mut idle_rx),
        1,
        "the idle one gets exactly one Disconnect"
    );
}
