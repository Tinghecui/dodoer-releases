//! 空闲回收（移植 dodoer #2469）：选候选和真正移除之间可能有保活或新回合插进来，
//! 移除前在表锁下用当前时间再核对一次，仍空闲才断。

use std::future::Future;
use std::time::Duration;

use super::{teardown_blocker, ConnectionManager};
use crate::acp::session_state::SessionState;
use crate::acp::types::ConnectionStatus;

impl ConnectionManager {
    /// Disconnect connections that have been idle longer than `idle_timeout`.
    /// "Idle" means: status is `Connected`, no `pending_permission`, no
    /// launched-but-unresolved background work (async sub-agent / background
    /// shell — disconnecting kills the agent CLI and the background work with
    /// it), no Claude Remote Control (it runs in the same CLI), no codeg
    /// delegation whose child is still running (ending the parent cancels it),
    /// no schedule it set for itself that will still fire (ending the agent
    /// ends the schedule), and no activity (no events, no commands) for at least
    /// `idle_timeout`. `Prompting` connections are always preserved (a turn is
    /// in flight). Returns the number of connections that were disconnected.
    pub async fn sweep_idle(&self, idle_timeout: Duration) -> usize {
        self.sweep_idle_with_gap(idle_timeout, async {}).await
    }

    /// [`Self::sweep_idle`]，选完候选、放掉表锁后先等 `gap` 再逐个移除。
    /// 只有测试传非空的 `gap`，用来把保活、新回合固定插在两步之间。
    pub(super) async fn sweep_idle_with_gap(
        &self,
        idle_timeout: Duration,
        gap: impl Future<Output = ()>,
    ) -> usize {
        let now = chrono::Utc::now();
        let timeout = match chrono::Duration::from_std(idle_timeout) {
            Ok(d) => d,
            Err(_) => return 0,
        };
        let to_disconnect: Vec<String> = {
            let connections = self.connections.lock().await;
            let mut victims = Vec::new();
            for (id, conn) in connections.iter() {
                let Ok(state) = conn.state.try_read() else {
                    // Per-state writer holds the lock; a future tick will
                    // re-evaluate this entry. Don't block the connections
                    // mutex on it.
                    continue;
                };
                if idle_past(&state, now, timeout, |child| {
                    connections.contains_key(child)
                }) {
                    victims.push(id.clone());
                }
            }
            victims
        };
        gap.await;
        let mut disconnected = 0;
        for id in to_disconnect {
            if self.disconnect_if_idle(&id, timeout).await {
                disconnected += 1;
            }
        }
        disconnected
    }

    /// 在表锁下用当前时间重新判断一次，仍然空闲才移除并断开；断了返回 true。
    /// 锁顺序和 `disconnect` 一样：先表、后 state。
    async fn disconnect_if_idle(&self, conn_id: &str, timeout: chrono::Duration) -> bool {
        let removed = {
            let mut connections = self.connections.lock().await;
            let Some(conn) = connections.get(conn_id) else {
                return false;
            };
            // 拿不到读锁说明有人正在写（保活、新回合），不算空闲。
            let Ok(state) = conn.state.try_read() else {
                return false;
            };
            let now = chrono::Utc::now();
            if !idle_past(&state, now, timeout, |child| {
                connections.contains_key(child)
            }) {
                return false;
            }
            drop(state);
            let Some(conn) = connections.remove(conn_id) else {
                return false;
            };
            // 和 `disconnect` 一样，在表锁里交给 `draining`。
            self.park_draining(&conn).await;
            conn
        };
        tracing::info!("[ACP] idle sweep disconnecting connection={}", conn_id);
        self.finish_disconnect(conn_id, removed);
        true
    }
}

/// 空闲回收认定的「空闲」：已连接、没有拦着断开的活、最后动静已超过 `timeout`。
/// 选候选和移除前的复核共用这一个判断。
fn idle_past(
    state: &SessionState,
    now: chrono::DateTime<chrono::Utc>,
    timeout: chrono::Duration,
    child_live: impl Fn(&str) -> bool,
) -> bool {
    state.status == ConnectionStatus::Connected
        && teardown_blocker(state, now, child_live).is_none()
        && now.signed_duration_since(state.last_activity_at) >= timeout
}
