//! 调度员「还在盯哪几个」和每个派出去的会话「最后的结果」。
//!
//! 都放在 `app_metadata`（键 → 值，不用迁移），一个会话一行：
//!
//! - `dispatch.watching.conversation.<编号>`：有这一行才在巡检名单上，没有就不盯。
//!   「调度」标签只表示「这是派出去的活」，移出名单时标签留着、只删这一行。
//! - `dispatch.last_result.conversation.<编号>`：上一轮怎么收的场、最后那句话，重启以后
//!   连接没了也读得到（[`LastResult`]）。
//!
//! 会话删掉时两行一起删（[`forget`]，在 `conversation_service::soft_delete` 的同一个事务里）；
//! 复制出来的会话跟着原来的盯不盯（[`copy_watching`]），最后的结果不复制。
//!
//! 以前名单就是「带标签的」，没有这份记录。第一次用到名单时把当时带标签的会话补上记录
//! （[`ensure_seeded`]，只做一次）；**读名单、改名单之前都要先调它**，不然移出去的会话会在
//! 补记录时又回到名单上。
//!
//! 事务里照 `conversation_tag_service` 的规矩：第一条语句必须是写。

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use sea_orm::sea_query::Query;
use sea_orm::{
    ColumnTrait, ConnectionTrait, DatabaseConnection, DbErr, EntityTrait, QueryFilter, QueryOrder,
    QuerySelect, TransactionTrait,
};
use serde::{Deserialize, Serialize};

use crate::db::entities::{app_metadata, conversation, conversation_tag_link};
use crate::db::error::DbError;
use crate::db::service::app_metadata_service;

/// 记「调度」标签编号的键。
pub const DISPATCH_TAG_KEY: &str = "dispatch.tag_id";
/// 老数据的记录补过没有。
const SEEDED_KEY: &str = "dispatch.watching.seeded";
const WATCHING_PREFIX: &str = "dispatch.watching.conversation.";
/// `WATCHING_PREFIX` 的最后一个字符加一：`[前缀, 这个)` 正好是全部「还在盯」的键，走得上
/// 键的唯一索引（`LIKE` 走不上）。
const WATCHING_END: &str = "dispatch.watching.conversation/";
const LAST_RESULT_PREFIX: &str = "dispatch.last_result.conversation.";
/// 按编号查时一条语句最多带这么多个，多的分几条查，不丢。
const IDS_PER_QUERY: usize = 500;

fn watching_key(conversation_id: i32) -> String {
    format!("{WATCHING_PREFIX}{conversation_id}")
}

fn last_result_key(conversation_id: i32) -> String {
    format!("{LAST_RESULT_PREFIX}{conversation_id}")
}

/// 记着的「调度」标签编号；没记过、记坏了是 `None`。不建标签。
pub async fn recorded_tag(conn: &DatabaseConnection) -> Result<Option<i32>, DbError> {
    Ok(app_metadata_service::get_value(conn, DISPATCH_TAG_KEY)
        .await?
        .and_then(|raw| raw.trim().parse::<i32>().ok()))
}

/// 老数据：以前带「调度」标签就是在盯。第一次调用时给当时带标签的、没删的会话各补一行，
/// 以后什么都不做。中途失败整个退回去，下次再补，不会留下只补了一半的名单。
pub async fn ensure_seeded(conn: &DatabaseConnection, tag_id: i32) -> Result<(), DbError> {
    if app_metadata_service::get_value(conn, SEEDED_KEY)
        .await?
        .is_some()
    {
        return Ok(());
    }
    conn.transaction::<_, (), DbError>(|txn| {
        Box::pin(async move {
            // 先抢记号（写在前）：两边同时第一次用到时，只有抢到的那个补。
            if !app_metadata_service::insert_if_absent(txn, SEEDED_KEY, "1").await? {
                return Ok(());
            }
            for id in dispatched_ids(txn, tag_id).await? {
                start_watching(txn, id).await?;
            }
            Ok(())
        })
    })
    .await
    .map_err(|e| match e {
        sea_orm::TransactionError::Connection(e) => DbError::Database(e),
        sea_orm::TransactionError::Transaction(e) => e,
    })
}

/// 带「调度」标签的、没删的会话，从小到大。只读编号，不读整行。
pub async fn dispatched_ids<C: ConnectionTrait>(conn: &C, tag_id: i32) -> Result<Vec<i32>, DbErr> {
    conversation_tag_link::Entity::find()
        .select_only()
        .column(conversation_tag_link::Column::ConversationId)
        .filter(conversation_tag_link::Column::TagId.eq(tag_id))
        .filter(
            conversation_tag_link::Column::ConversationId.in_subquery(
                Query::select()
                    .column(conversation::Column::Id)
                    .from(conversation::Entity)
                    .and_where(conversation::Column::DeletedAt.is_null())
                    .to_owned(),
            ),
        )
        .order_by_asc(conversation_tag_link::Column::ConversationId)
        .into_tuple()
        .all(conn)
        .await
}

/// 事务里的调用方用的是 `DbErr`。
fn orm_error(e: DbError) -> DbErr {
    match e {
        DbError::Database(e) => e,
        other => DbErr::Custom(other.to_string()),
    }
}

/// 开始盯；本来就在盯不动。
pub async fn start_watching<C: ConnectionTrait>(
    conn: &C,
    conversation_id: i32,
) -> Result<(), DbErr> {
    app_metadata_service::insert_if_absent(
        conn,
        &watching_key(conversation_id),
        &Utc::now().to_rfc3339(),
    )
    .await
    .map(|_| ())
    .map_err(orm_error)
}

/// 不再盯；本来就没盯不算错。
pub async fn stop_watching<C: ConnectionTrait>(
    conn: &C,
    conversation_id: i32,
) -> Result<(), DbErr> {
    delete_keys(conn, vec![watching_key(conversation_id)]).await
}

/// 会话删掉了：它在这里的几行一起删。
pub async fn forget<C: ConnectionTrait>(conn: &C, conversation_id: i32) -> Result<(), DbErr> {
    delete_keys(
        conn,
        vec![
            watching_key(conversation_id),
            last_result_key(conversation_id),
        ],
    )
    .await
}

async fn delete_keys<C: ConnectionTrait>(conn: &C, keys: Vec<String>) -> Result<(), DbErr> {
    app_metadata::Entity::delete_many()
        .filter(app_metadata::Column::Key.is_in(keys))
        .exec(conn)
        .await
        .map(|_| ())
}

/// `to` 是从 `from` 复制出来的：`from` 还在盯才盯 `to`。
pub async fn copy_watching<C: ConnectionTrait>(conn: &C, from: i32, to: i32) -> Result<(), DbErr> {
    if app_metadata_service::get_value_conn(conn, &watching_key(from))
        .await
        .map_err(orm_error)?
        .is_some()
    {
        start_watching(conn, to).await?;
    }
    Ok(())
}

/// 还在盯的全部会话编号，有几个给几个。
pub async fn watching_ids(conn: &DatabaseConnection) -> Result<HashSet<i32>, DbErr> {
    let keys: Vec<String> = app_metadata::Entity::find()
        .select_only()
        .column(app_metadata::Column::Key)
        .filter(app_metadata::Column::Key.gte(WATCHING_PREFIX))
        .filter(app_metadata::Column::Key.lt(WATCHING_END))
        .into_tuple()
        .all(conn)
        .await?;
    Ok(keys
        .iter()
        .filter_map(|key| key.strip_prefix(WATCHING_PREFIX)?.parse().ok())
        .collect())
}

/// 一轮怎么收的场。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LastResultKind {
    /// 正常跑完。
    Done,
    /// 没跑成：智能体拒绝、超长、没有任何输出、要重新登录……
    Error,
    /// 被停下的。
    Stopped,
    /// 跑到一半连接断了、智能体的进程没了。
    Lost,
}

/// 上一轮的结果，一个会话只留最近一条。`text` 存之前已经打过码、截过短，只有一行。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LastResult {
    pub at: DateTime<Utc>,
    pub kind: LastResultKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// 出错时的错误代码（`turn_failed_refusal` 这类），前端按它显示翻译过的说明。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

pub async fn save_last_result(
    conn: &DatabaseConnection,
    conversation_id: i32,
    result: &LastResult,
) -> Result<(), DbError> {
    let raw = serde_json::to_string(result)
        .map_err(|e| DbError::Internal(format!("last result not serializable: {e}")))?;
    app_metadata_service::upsert_value(conn, &last_result_key(conversation_id), &raw).await
}

/// `ids` 里存着结果的那些。读坏了的当没有。
pub async fn last_results(
    conn: &DatabaseConnection,
    ids: &[i32],
) -> Result<HashMap<i32, LastResult>, DbErr> {
    let mut out = HashMap::new();
    for chunk in ids.chunks(IDS_PER_QUERY) {
        let rows: Vec<(String, String)> = app_metadata::Entity::find()
            .select_only()
            .column(app_metadata::Column::Key)
            .column(app_metadata::Column::Value)
            .filter(app_metadata::Column::Key.is_in(chunk.iter().map(|id| last_result_key(*id))))
            .into_tuple()
            .all(conn)
            .await?;
        out.extend(rows.into_iter().filter_map(|(key, raw)| {
            let id = key.strip_prefix(LAST_RESULT_PREFIX)?.parse().ok()?;
            Some((id, serde_json::from_str(&raw).ok()?))
        }));
    }
    Ok(out)
}

/// 会话 `conversation_id` 现在是不是派出去的（带「调度」标签、没删）。
pub async fn is_dispatched(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<bool, DbError> {
    let Some(tag_id) = recorded_tag(conn).await? else {
        return Ok(false);
    };
    let tagged = conversation_tag_link::Entity::find_by_id((conversation_id, tag_id))
        .one(conn)
        .await?
        .is_some();
    Ok(tagged
        && conversation::Entity::find_by_id(conversation_id)
            .filter(conversation::Column::DeletedAt.is_null())
            .one(conn)
            .await?
            .is_some())
}

#[cfg(test)]
#[path = "dispatch_watch_service_tests.rs"]
mod tests;
