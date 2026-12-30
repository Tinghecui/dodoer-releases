//! 调度员排队消息存库（`dispatch_queue_item` 表）：`send_to_session` 的 `queue` 模式
//! 排着的消息原来只在内存里（[`super::dispatch_send::DispatchSessions`]），codeg 重启
//! 就全丢。这里是存、改、读回的几步，以及重启后读回的一条该怎么办
//! （[`recovery_of`]）。排队的先后、发送、取消仍由 `dispatch_send` 在内存里管，
//! 每次状态变化写一遍库。
//!
//! 写库失败只记警告：排队照常在内存里走，只是这一条重启后读不回来。

use chrono::{DateTime, Utc};
use sea_orm::sea_query::Expr;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, DatabaseConnection, DbErr, EntityTrait, PaginatorTrait,
    QueryFilter, QueryOrder, QuerySelect, Set,
};

use crate::db::entities::dispatch_queue_item::{self, DispatchQueueStatus};
use crate::db::entities::message_queue_item::{self, MessageQueueStatus};

use super::dispatch_send::{QueueStatus, QueuedMessage};

/// 发出、作废的行在库里留这么多天（`wait_sessions` 按编号查状态用），启动时清掉更早的。
pub const FINISHED_RETENTION_DAYS: i64 = 7;
/// 重启后读回的一条，排进去超过这么多小时就不补发了：作废、报给巡检。
pub const RESTORE_STALE_HOURS: i64 = 6;

/// 新排的一条写进库（状态 `waiting`）。
pub async fn insert(conn: &DatabaseConnection, item: &QueuedMessage) -> Result<(), DbErr> {
    dispatch_queue_item::ActiveModel {
        queue_id: Set(item.queue_id.clone()),
        conversation_id: Set(item.session_id),
        text: Set(item.text.clone()),
        status: Set(DispatchQueueStatus::Waiting),
        reason: Set(None),
        created_at: Set(item.created_at),
        updated_at: Set(Utc::now()),
        ..Default::default()
    }
    .insert(conn)
    .await
    .map(|_| ())
}

/// 只改状态还是 `from` 里某一个的那一行。
async fn transition(
    conn: &DatabaseConnection,
    queue_id: &str,
    from: &[DispatchQueueStatus],
    to: DispatchQueueStatus,
    reason: Option<String>,
) -> Result<(), DbErr> {
    dispatch_queue_item::Entity::update_many()
        .col_expr(dispatch_queue_item::Column::Status, Expr::value(to))
        .col_expr(dispatch_queue_item::Column::Reason, Expr::value(reason))
        .col_expr(
            dispatch_queue_item::Column::UpdatedAt,
            Expr::value(Utc::now()),
        )
        .filter(dispatch_queue_item::Column::QueueId.eq(queue_id))
        .filter(dispatch_queue_item::Column::Status.is_in(from.iter().copied()))
        .exec(conn)
        .await
        .map(|_| ())
}

/// 要交给智能体了：`waiting` → `sending`。
pub async fn mark_sending(conn: &DatabaseConnection, queue_id: &str) -> Result<(), DbErr> {
    transition(
        conn,
        queue_id,
        &[DispatchQueueStatus::Waiting],
        DispatchQueueStatus::Sending,
        None,
    )
    .await
}

/// 智能体说还在跑，没交出去：`sending` → `waiting`。
pub async fn mark_waiting(conn: &DatabaseConnection, queue_id: &str) -> Result<(), DbErr> {
    transition(
        conn,
        queue_id,
        &[DispatchQueueStatus::Sending],
        DispatchQueueStatus::Waiting,
        None,
    )
    .await
}

/// 发出或作废（还在等、正在发的才改）。
pub async fn finish(
    conn: &DatabaseConnection,
    queue_id: &str,
    status: QueueStatus,
    reason: Option<String>,
) -> Result<(), DbErr> {
    let to = match status {
        QueueStatus::Waiting => return Ok(()),
        QueueStatus::Sent => DispatchQueueStatus::Sent,
        QueueStatus::Dropped => DispatchQueueStatus::Dropped,
    };
    transition(
        conn,
        queue_id,
        &[DispatchQueueStatus::Waiting, DispatchQueueStatus::Sending],
        to,
        reason,
    )
    .await
}

/// 读回来的一条还没发完的：重启前是 `sending`（发到一半）还是 `waiting`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unfinished {
    pub item: QueuedMessage,
    pub was_sending: bool,
}

/// 启动时从库里读回的。
#[derive(Debug, Default)]
pub struct Loaded {
    /// 还没发完的，按排进去的先后。
    pub unfinished: Vec<Unfinished>,
    /// 最近 `finished_keep` 条已发、已作废的，按先后（`wait_sessions` 按编号报状态）。
    pub finished: Vec<QueuedMessage>,
}

fn to_message(row: dispatch_queue_item::Model) -> QueuedMessage {
    let status = match row.status {
        DispatchQueueStatus::Waiting | DispatchQueueStatus::Sending => QueueStatus::Waiting,
        DispatchQueueStatus::Sent => QueueStatus::Sent,
        DispatchQueueStatus::Dropped => QueueStatus::Dropped,
    };
    QueuedMessage {
        queue_id: row.queue_id,
        session_id: row.conversation_id,
        text: row.text,
        created_at: row.created_at,
        status,
        reason: row.reason,
    }
}

/// 启动时读回：先清掉 [`FINISHED_RETENTION_DAYS`] 天前发完的行，再读还没发完的和
/// 最近 `finished_keep` 条发完的。
pub async fn load(conn: &DatabaseConnection, finished_keep: usize) -> Result<Loaded, DbErr> {
    let finished_states = [DispatchQueueStatus::Sent, DispatchQueueStatus::Dropped];
    dispatch_queue_item::Entity::delete_many()
        .filter(dispatch_queue_item::Column::Status.is_in(finished_states))
        .filter(
            dispatch_queue_item::Column::UpdatedAt
                .lt(Utc::now() - chrono::Duration::days(FINISHED_RETENTION_DAYS)),
        )
        .exec(conn)
        .await?;
    let unfinished = dispatch_queue_item::Entity::find()
        .filter(
            dispatch_queue_item::Column::Status
                .is_in([DispatchQueueStatus::Waiting, DispatchQueueStatus::Sending]),
        )
        .order_by_asc(dispatch_queue_item::Column::Id)
        .all(conn)
        .await?
        .into_iter()
        .map(|row| {
            let was_sending = row.status == DispatchQueueStatus::Sending;
            Unfinished {
                item: to_message(row),
                was_sending,
            }
        })
        .collect();
    let mut finished: Vec<QueuedMessage> = dispatch_queue_item::Entity::find()
        .filter(dispatch_queue_item::Column::Status.is_in(finished_states))
        .order_by_desc(dispatch_queue_item::Column::Id)
        .limit(finished_keep as u64)
        .all(conn)
        .await?
        .into_iter()
        .map(to_message)
        .collect();
    finished.reverse();
    Ok(Loaded {
        unfinished,
        finished,
    })
}

/// 重启以后读回的一条：`after` 以后用户往会话 `session_id` 的排队区排过一条（排着、
/// 正在发、已经发了）。重启前亲自发的话只在连接上记着，重启就没了；用户排队区的行
/// 还在库里，已发的也留着，拿它补上。以失败交过来的不算（和
/// `DispatchSessions::user_queued_after` 一样）。读不了库时不算。
pub async fn user_queued_since(
    conn: &DatabaseConnection,
    session_id: i32,
    after: DateTime<Utc>,
) -> bool {
    message_queue_item::Entity::find()
        .filter(message_queue_item::Column::ConversationId.eq(session_id))
        .filter(message_queue_item::Column::Status.is_in([
            MessageQueueStatus::Queued,
            MessageQueueStatus::Sending,
            MessageQueueStatus::Sent,
        ]))
        .filter(message_queue_item::Column::CreatedAt.gt(after))
        .count(conn)
        .await
        .is_ok_and(|n| n > 0)
}

/// 重启后读回的一条还没发完的怎么办。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Recovery {
    /// 接着排，轮到了就发。
    Resend,
    /// 重启前正在发：不知道发出去没有，不补发。
    Interrupted,
    /// 重启前用户已经亲自接手（往排队区排过话）：不补发。
    UserTookOver,
    /// 排进去太久了（超过 [`RESTORE_STALE_HOURS`] 小时）：不补发。
    Expired { hours: i64 },
}

/// 重启后读回的一条怎么办。发到一半的最优先（补发可能发两遍），其次用户接手，
/// 最后看排了多久。
pub fn recovery_of(unfinished: &Unfinished, user_took_over: bool, now: DateTime<Utc>) -> Recovery {
    if unfinished.was_sending {
        return Recovery::Interrupted;
    }
    if user_took_over {
        return Recovery::UserTookOver;
    }
    let hours = (now - unfinished.item.created_at).num_hours();
    if hours >= RESTORE_STALE_HOURS {
        return Recovery::Expired { hours };
    }
    Recovery::Resend
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use crate::models::agent::AgentType;

    fn message(queue_id: &str, session_id: i32, created_at: DateTime<Utc>) -> QueuedMessage {
        QueuedMessage {
            queue_id: queue_id.to_string(),
            session_id,
            text: format!("text of {queue_id}"),
            created_at,
            status: QueueStatus::Waiting,
            reason: None,
        }
    }

    /// 写进去、改状态、读回来：没发完的按先后，`sending` 读回来记着发到一半；
    /// 已发、已作废的按先后读回最近几条，原因原样。
    #[tokio::test]
    async fn rows_round_trip_through_load() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/proj-store").await;
        let s = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        let now = Utc::now();
        for n in 1..=5 {
            insert(&db.conn, &message(&format!("q{s}-a-{n}"), s, now))
                .await
                .unwrap();
        }
        finish(&db.conn, &format!("q{s}-a-1"), QueueStatus::Sent, None)
            .await
            .unwrap();
        finish(
            &db.conn,
            &format!("q{s}-a-2"),
            QueueStatus::Dropped,
            Some("why".into()),
        )
        .await
        .unwrap();
        mark_sending(&db.conn, &format!("q{s}-a-3")).await.unwrap();
        mark_sending(&db.conn, &format!("q{s}-a-4")).await.unwrap();
        mark_waiting(&db.conn, &format!("q{s}-a-4")).await.unwrap();
        // 发完的不会被改回去。
        mark_sending(&db.conn, &format!("q{s}-a-1")).await.unwrap();
        finish(&db.conn, &format!("q{s}-a-2"), QueueStatus::Sent, None)
            .await
            .unwrap();

        let loaded = load(&db.conn, 1).await.unwrap();
        let unfinished: Vec<(String, bool)> = loaded
            .unfinished
            .iter()
            .map(|u| (u.item.queue_id.clone(), u.was_sending))
            .collect();
        assert_eq!(
            unfinished,
            vec![
                (format!("q{s}-a-3"), true),
                (format!("q{s}-a-4"), false),
                (format!("q{s}-a-5"), false),
            ]
        );
        assert!(loaded
            .unfinished
            .iter()
            .all(|u| u.item.status == QueueStatus::Waiting));
        assert_eq!(loaded.finished.len(), 1);
        assert_eq!(loaded.finished[0].queue_id, format!("q{s}-a-2"));
        assert_eq!(loaded.finished[0].status, QueueStatus::Dropped);
        assert_eq!(loaded.finished[0].reason.as_deref(), Some("why"));
        assert_eq!(loaded.finished[0].text, format!("text of q{s}-a-2"));
    }

    /// 启动时清掉保留期以前发完的行，没发完的再旧也留着。
    #[tokio::test]
    async fn load_purges_old_finished_rows_only() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/proj-store").await;
        let s = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        let old = Utc::now() - chrono::Duration::days(FINISHED_RETENTION_DAYS + 1);
        insert(&db.conn, &message("old-sent", s, old))
            .await
            .unwrap();
        insert(&db.conn, &message("old-waiting", s, old))
            .await
            .unwrap();
        finish(&db.conn, "old-sent", QueueStatus::Sent, None)
            .await
            .unwrap();
        dispatch_queue_item::Entity::update_many()
            .col_expr(dispatch_queue_item::Column::UpdatedAt, Expr::value(old))
            .exec(&db.conn)
            .await
            .unwrap();
        let loaded = load(&db.conn, 100).await.unwrap();
        assert!(loaded.finished.is_empty());
        assert_eq!(loaded.unfinished.len(), 1);
        assert_eq!(
            dispatch_queue_item::Entity::find()
                .count(&db.conn)
                .await
                .unwrap(),
            1
        );
    }

    /// 读回的一条怎么办：发到一半的不补发（不管别的），用户接手的不补发，
    /// 排了 [`RESTORE_STALE_HOURS`] 小时以上的作废，别的接着发。
    #[test]
    fn recovery_decisions() {
        let now = Utc::now();
        let fresh = Unfinished {
            item: message("q1-a-1", 1, now - chrono::Duration::minutes(5)),
            was_sending: false,
        };
        assert_eq!(recovery_of(&fresh, false, now), Recovery::Resend);
        assert_eq!(recovery_of(&fresh, true, now), Recovery::UserTookOver);
        let sending = Unfinished {
            was_sending: true,
            ..fresh.clone()
        };
        assert_eq!(recovery_of(&sending, true, now), Recovery::Interrupted);
        let stale = Unfinished {
            item: message(
                "q1-a-2",
                1,
                now - chrono::Duration::hours(RESTORE_STALE_HOURS + 1),
            ),
            was_sending: false,
        };
        assert_eq!(
            recovery_of(&stale, false, now),
            Recovery::Expired {
                hours: RESTORE_STALE_HOURS + 1
            }
        );
        assert_eq!(recovery_of(&stale, true, now), Recovery::UserTookOver);
    }
}
