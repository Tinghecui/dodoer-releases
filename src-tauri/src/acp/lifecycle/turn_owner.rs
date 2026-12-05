//! 同一对话换过连接以后（移植 dodoer #2213）：旧连接断开时，新连接可能正在跑这个
//! 对话的回合，这时旧连接的终止事件不能把对话改成「已取消」。

use std::sync::Arc;

use crate::acp::manager::ConnectionManager;
use crate::acp::types::ConnectionStatus;

/// 对话 `conversation_id` 上有没有除 `except` 以外的连接正在跑回合
/// （`Prompting`，或者 codeg 发出的一轮还没收尾）。
pub(super) async fn other_connection_running_turn(
    manager: &ConnectionManager,
    conversation_id: i32,
    except: &str,
) -> bool {
    // 和上游不同：先在表锁下把其余连接的 state 克隆出来、放掉表锁，再逐个读，
    // 不持着表锁去等 state 锁。
    let others: Vec<_> = {
        let connections = manager.connections.lock().await;
        connections
            .iter()
            .filter(|(id, _)| id.as_str() != except)
            .map(|(_, conn)| Arc::clone(&conn.state))
            .collect()
    };
    for state in others {
        let s = state.read().await;
        if s.conversation_id == Some(conversation_id)
            && (s.status == ConnectionStatus::Prompting || s.turn_in_flight)
        {
            return true;
        }
    }
    false
}
