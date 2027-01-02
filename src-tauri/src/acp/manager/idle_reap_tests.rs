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
            assert!(mgr.touch("kept").await, "keepalive must land");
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

/// 把连接上一次「有进展」挪到 `secs_ago` 秒前（保活不动它）。
async fn quiet_for(mgr: &ConnectionManager, id: &str, secs_ago: i64) {
    let state = mgr.get_state(id).await.expect("connection exists");
    state.write().await.last_progress_at = chrono::Utc::now() - chrono::Duration::seconds(secs_ago);
}

/// #3536：进程数用满时腾出最久没进展、没在干活的连接（哪怕刚动过、没到空闲时限）；
/// 在跑一轮的不动；一个都没有时返回 None。
#[tokio::test]
async fn reclaim_oldest_idle_picks_the_longest_quiet_connection() {
    let mgr = ConnectionManager::new();
    let mut newer_rx = idle_connection(&mgr, "newer", 20).await;
    quiet_for(&mgr, "newer", 20).await;
    let mut older_rx = idle_connection(&mgr, "older", 40).await;
    quiet_for(&mgr, "older", 40).await;
    let mut busy_rx = idle_connection(&mgr, "busy", 600).await;
    quiet_for(&mgr, "busy", 600).await;
    {
        let state = mgr.get_state("busy").await.unwrap();
        state.write().await.status = ConnectionStatus::Prompting;
    }

    assert_eq!(
        mgr.reclaim_oldest_idle(None).await.as_deref(),
        Some("older")
    );
    assert_eq!(
        disconnects(&mut older_rx),
        1,
        "the oldest quiet one is ended"
    );
    assert_eq!(disconnects(&mut newer_rx), 0);
    assert_eq!(
        disconnects(&mut busy_rx),
        0,
        "a turn in flight is never ended"
    );

    assert_eq!(
        mgr.reclaim_oldest_idle(None).await.as_deref(),
        Some("newer")
    );
    assert_eq!(
        mgr.reclaim_oldest_idle(None).await,
        None,
        "only the busy one is left"
    );
    assert!(mgr.connections.lock().await.contains_key("busy"));
}

/// #3536（返工）：页面的保活每 30 秒把所有开着的标签的 `last_activity_at` 刷成
/// 差不多同一个时间，正在看的那个还往往最先刷（时间戳最小）。腾地方要看真的
/// 最久没进展的那个，不能看保活刷过的时间。
#[tokio::test]
async fn reclaim_oldest_idle_ignores_keepalive_touches() {
    let mgr = ConnectionManager::new();
    // 正在用的：一分钟前还有进展，保活最先刷到（最后动静更早）。
    let mut current_rx = idle_connection(&mgr, "current", 2).await;
    quiet_for(&mgr, "current", 60).await;
    // 后台放了一个钟头的旧标签：保活晚一点刷到。
    let mut stale_rx = idle_connection(&mgr, "stale", 1).await;
    quiet_for(&mgr, "stale", 3600).await;

    assert_eq!(
        mgr.reclaim_oldest_idle(None).await.as_deref(),
        Some("stale")
    );
    assert_eq!(disconnects(&mut stale_rx), 1);
    assert_eq!(
        disconnects(&mut current_rx),
        0,
        "the session in use is kept"
    );
}

/// #3536（返工）：腾出来以后旧的智能体进程要真的退了才返回，不然马上重试时
/// 配额还被它占着，照样起不来。
#[cfg(target_os = "linux")]
#[tokio::test]
async fn reclaim_oldest_idle_waits_for_the_agent_process_to_end() {
    let mgr = ConnectionManager::new();
    let _rx = idle_connection(&mgr, "old", 60).await;
    let mut agent = std::process::Command::new("sleep")
        .arg("300")
        .spawn()
        .expect("spawn sleep");
    mgr.connections
        .lock()
        .await
        .get("old")
        .expect("connection exists")
        .child_pid
        .store(agent.id(), std::sync::atomic::Ordering::SeqCst);

    assert_eq!(mgr.reclaim_oldest_idle(None).await.as_deref(), Some("old"));
    let exited = agent.try_wait().expect("try_wait");
    if exited.is_none() {
        let _ = agent.kill();
        let _ = agent.wait();
    }
    assert!(
        exited.is_some(),
        "the reclaimed agent process has ended by the time reclaim returns"
    );
}

/// #3536（返工）：页面直接起的连接在握手里因为进程数用满起不来（报错本身只说
/// 「Agent process exited」，EAGAIN 在 stderr 尾巴里）时，马上腾出最久没进展的
/// 空闲连接，页面自动再连、用户点「重试」时就有地方了。
#[tokio::test]
async fn failed_start_on_process_limit_reclaims_an_idle_connection() {
    let mgr = ConnectionManager::new();
    let mut old_rx = idle_connection(&mgr, "old", 60).await;
    quiet_for(&mgr, "old", 3600).await;
    let _new_rx = idle_connection(&mgr, "new", 0).await;
    let new_state = mgr.get_state("new").await.unwrap();
    let _started_rx = {
        let mut s = new_state.write().await;
        s.status = ConnectionStatus::Connecting;
        s.install_session_started_signal()
    };

    mgr.reclaim_on_failed_start("new").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(disconnects(&mut old_rx), 0, "nothing failed yet");

    {
        let mut s = new_state.write().await;
        s.status = ConnectionStatus::Error;
        s.last_error = Some(crate::acp::session_state::SessionLastError {
            message: "Agent process exited".into(),
            code: None,
            details: Some("Error: spawn /opt/agents/claude EAGAIN".into()),
        });
    }
    // 排队区等的就是这个结果：只剩一条空闲连接时也要告诉它腾出来了（#3536 返工：
    // 原来排队区自己再腾一次，这一条已经被这里摘掉，它拿到 None 就不再试了）。
    let reclaimed = tokio::time::timeout(
        Duration::from_secs(10),
        mgr.reclaimed_for_failed_start("new"),
    )
    .await
    .expect("the reclaim finishes");
    assert!(reclaimed, "the queue learns that room was made");
    assert_eq!(
        disconnects(&mut old_rx),
        1,
        "the idle connection is ended to make room, once"
    );
}

/// 起来了的连接、别的原因起不来的连接都不腾地方。
#[tokio::test]
async fn failed_start_for_other_reasons_reclaims_nothing() {
    let mgr = ConnectionManager::new();
    let mut old_rx = idle_connection(&mgr, "old", 60).await;
    let _new_rx = idle_connection(&mgr, "new", 0).await;
    let new_state = mgr.get_state("new").await.unwrap();
    let _started_rx = {
        let mut s = new_state.write().await;
        s.status = ConnectionStatus::Connecting;
        s.install_session_started_signal()
    };
    mgr.reclaim_on_failed_start("new").await;
    {
        let mut s = new_state.write().await;
        s.status = ConnectionStatus::Error;
        s.last_error = Some(crate::acp::session_state::SessionLastError {
            message: "API key expired".into(),
            code: None,
            details: None,
        });
    }
    // 起不来的连接随后从表里摘掉。
    mgr.connections.lock().await.remove("new");
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(disconnects(&mut old_rx), 0);
    assert!(!mgr.reclaimed_for_failed_start("new").await);
    // 不是这里起的连接：没有记录，也是 false。
    assert!(!mgr.reclaimed_for_failed_start("old").await);
}

/// #3536（第 3 次返工）：腾地方不看空闲时限，所以还要把「看着是已连接、其实在忙」
/// 的连接排除掉：刚接下用户消息、还没切到 Prompting 的（`turn_in_flight`），
/// 过了 initialize、还在 session/new|load 握手的（`session_started_tx` 还在），
/// 以及正在为它腾地方的那条起不来的连接自己。
#[tokio::test]
async fn reclaim_oldest_idle_skips_admitted_prompts_handshakes_and_the_failed_start() {
    let mgr = ConnectionManager::new();
    let mut admitted_rx = idle_connection(&mgr, "admitted", 600).await;
    quiet_for(&mgr, "admitted", 7200).await;
    mgr.get_state("admitted")
        .await
        .unwrap()
        .write()
        .await
        .turn_in_flight = true;
    let mut handshake_rx = idle_connection(&mgr, "handshake", 600).await;
    quiet_for(&mgr, "handshake", 7200).await;
    let _handshake_started = mgr
        .get_state("handshake")
        .await
        .unwrap()
        .write()
        .await
        .install_session_started_signal();
    let mut failing_rx = idle_connection(&mgr, "failing", 600).await;
    quiet_for(&mgr, "failing", 7200).await;
    let mut idle_rx = idle_connection(&mgr, "idle", 60).await;
    quiet_for(&mgr, "idle", 60).await;

    assert_eq!(
        mgr.reclaim_oldest_idle(Some("failing")).await.as_deref(),
        Some("idle")
    );
    assert_eq!(disconnects(&mut idle_rx), 1);
    assert_eq!(
        disconnects(&mut admitted_rx),
        0,
        "a prompt the agent just accepted is never ended"
    );
    assert_eq!(
        disconnects(&mut handshake_rx),
        0,
        "a connection still opening its session is never ended"
    );
    assert_eq!(
        disconnects(&mut failing_rx),
        0,
        "the failed start is not reclaimed for itself"
    );
    assert_eq!(mgr.reclaim_oldest_idle(Some("failing")).await, None);
}
