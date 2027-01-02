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

    /// #3536：员工的进程数用满、新的智能体起不来时腾地方：断开最久没进展、
    /// 没在干活（和空闲回收同一个判断，只是不看空闲时限，页面开着的也算）的
    /// 那一条连接，等它的进程树真的退干净（配额还回来）再返回它的编号；
    /// 一条都没有返回 `None`。
    ///
    /// 按 `last_progress_at` 排：页面每 30 秒给所有开着的标签续一次活，
    /// `last_activity_at` 跟着被刷成差不多同一个时间，看不出谁最久没用。
    ///
    /// 不看空闲时限，所以另外排除「看着已连接、其实在忙」的（见 [`reclaimable`]），
    /// 以及 `except`：正在为它腾地方的那条起不来的连接自己。
    pub async fn reclaim_oldest_idle(&self, except: Option<&str>) -> Option<String> {
        let now = chrono::Utc::now();
        type Candidate = (
            chrono::DateTime<chrono::Utc>,
            String,
            std::sync::Arc<std::sync::atomic::AtomicU32>,
        );
        let mut candidates: Vec<Candidate> = {
            let connections = self.connections.lock().await;
            let mut found = Vec::new();
            for (id, conn) in connections.iter() {
                if except == Some(id.as_str()) {
                    continue;
                }
                let Ok(state) = conn.state.try_read() else {
                    continue;
                };
                if reclaimable(&state, now, |child| connections.contains_key(child)) {
                    found.push((state.last_progress_at, id.clone(), conn.child_pid.clone()));
                }
            }
            found
        };
        candidates.sort_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1)));
        // 选完到移除之间可能有新回合插进来（见 `disconnect_if_idle`），那条就换下一条。
        for (_, id, pid) in candidates {
            if self
                .disconnect_if(&id, |state, now, child_live| {
                    reclaimable(state, now, child_live)
                })
                .await
            {
                tracing::info!("[ACP] process limit reached, reclaimed connection={id}");
                // 只发了 `Disconnect`，旧进程（适配器和智能体本体，几十个线程）还占着
                // 配额：给它一点时间自己退，再按 `disconnect_by_agent_type` 的做法
                // 收掉整棵进程树、等它真的走了，调用方马上重试才有地方。
                if pid.load(std::sync::atomic::Ordering::SeqCst) != 0 {
                    tokio::time::sleep(super::DISCONNECT_ALL_GRACE).await;
                }
                match tokio::task::spawn_blocking(move || super::kill_tree_and_wait(&pid)).await {
                    Ok(true) => {}
                    Ok(false) => tracing::warn!(
                        "[ACP] reclaimed connection={id}: process could not be confirmed gone"
                    ),
                    Err(e) => tracing::warn!(
                        "[ACP] reclaimed connection={id}: wait for exit did not finish: {e}"
                    ),
                }
                return Some(id);
            }
        }
        None
    }

    /// 在表锁下用当前时间重新判断一次，仍然空闲才移除并断开；断了返回 true。
    /// 锁顺序和 `disconnect` 一样：先表、后 state。
    async fn disconnect_if_idle(&self, conn_id: &str, timeout: chrono::Duration) -> bool {
        self.disconnect_if(conn_id, |state, now, child_live| {
            idle_past(state, now, timeout, child_live)
        })
        .await
    }

    /// [`Self::disconnect_if_idle`] 的通用版：在表锁下用当前时间跑 `still_idle`，
    /// 仍为真才移除并断开。
    async fn disconnect_if(
        &self,
        conn_id: &str,
        still_idle: impl Fn(&SessionState, chrono::DateTime<chrono::Utc>, &dyn Fn(&str) -> bool) -> bool,
    ) -> bool {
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
            if !still_idle(&state, now, &|child: &str| connections.contains_key(child)) {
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

/// #3536：进程数用满时能腾出来的连接。在空闲回收的判断上（空闲时限为零）再排除：
/// 刚接下用户消息、还没切到 `Prompting` 的（`turn_in_flight`，断了消息就丢了）；
/// 过了 initialize 已经是「已连接」、还在 session/new|resume|load 握手的
/// （`session_started_tx` 还没被 `SessionStarted` 取走）。
fn reclaimable(
    state: &SessionState,
    now: chrono::DateTime<chrono::Utc>,
    child_live: impl Fn(&str) -> bool,
) -> bool {
    !state.turn_in_flight
        && state.session_started_tx.is_none()
        && idle_past(state, now, chrono::Duration::zero(), child_live)
}
