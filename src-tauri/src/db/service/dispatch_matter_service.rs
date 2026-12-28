//! 「派出去的活」按一件事归拢：哪几个会话算一件事、这件事叫什么。
//!
//! 放在 `app_metadata`（键 → 值，不用迁移），两种行：
//!
//! - `dispatch.matter_of.conversation.<会话>`：它属于哪件事，值是事的编号。一个会话只属于一件。
//! - `dispatch.matter.<事的编号>`：这件事的名字和来历（[`MatterRecord`]）。
//!
//! 没有第一种行的（以前派的、退回旧版那几天派的、复制出来的）就是没归过事，前端照单个显示。
//! 会话删掉、摘掉「调度」标签时它那一行一起删；一件事里一个会话都没了，那件事也删（[`sweep`]）。
//!
//! 事务里照 `conversation_tag_service` 的规矩：第一条语句必须是写。写锁拿在手里再读，同一轮里
//! 同时派三个也只会建出一件。

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use sea_orm::{
    ColumnTrait, ConnectionTrait, DatabaseConnection, DbErr, EntityTrait, QueryFilter, QuerySelect,
    TransactionTrait,
};
use serde::{Deserialize, Serialize};

use crate::db::entities::app_metadata;
use crate::db::error::DbError;
use crate::db::service::app_metadata_service;

const MATTER_PREFIX: &str = "dispatch.matter.";
const MATTER_OF_PREFIX: &str = "dispatch.matter_of.conversation.";
/// 前缀的最后一个字符加一：`[前缀, 这个)` 正好是全部这种键，走得上键的唯一索引。
const MATTER_OF_END: &str = "dispatch.matter_of.conversation/";
/// 按键查时一条语句最多带这么多个，多的分几条查，不丢。
const KEYS_PER_QUERY: usize = 500;

/// 调度员对话里的一轮。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatcherTurn {
    /// 调度员的对话。
    pub dispatcher: i32,
    pub started_at: DateTime<Utc>,
    /// 用户在这一轮里说过话；巡检叫醒的、自己续跑的不算。
    pub by_user: bool,
    /// 用户那句话的开头，已经打过码、截过短。
    pub said: Option<String>,
}

/// 调度员写明的归法；都不写就按 [`place`] 的默认。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MatterChoice {
    /// 和这个会话是同一件。
    pub same_as: Option<i32>,
    /// 这件事的短名字，已经打过码、截过短。
    pub name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct MatterRecord {
    /// 给人看的名字；没有时前端用里面会话的标题。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    /// 调度员起的名字。用户改了 `name` 它不变：同一轮里再写这个名字的还归进来。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    asked: Option<String>,
    /// 在哪一轮里归拢的（[`turn_key`]）；用户自己挪出来的没有。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    turn: Option<String>,
    at: DateTime<Utc>,
}

/// 两个以上会话的一件事。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Matter {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub conversation_ids: Vec<i32>,
}

fn matter_key(matter: &str) -> String {
    format!("{MATTER_PREFIX}{matter}")
}

fn matter_of_key(conversation_id: i32) -> String {
    format!("{MATTER_OF_PREFIX}{conversation_id}")
}

fn turn_key(turn: &DispatcherTurn) -> String {
    format!("{}-{}", turn.dispatcher, turn.started_at.timestamp_millis())
}

/// 删掉一个会话都没有的事。
async fn sweep<C: ConnectionTrait>(conn: &C) -> Result<(), DbErr> {
    conn.execute_unprepared(
        "DELETE FROM app_metadata \
         WHERE key >= 'dispatch.matter.' AND key < 'dispatch.matter/' \
         AND key NOT IN (SELECT 'dispatch.matter.' || value FROM app_metadata \
         WHERE key >= 'dispatch.matter_of.conversation.' \
         AND key < 'dispatch.matter_of.conversation/')",
    )
    .await
    .map(|_| ())
}

/// 会话删掉了、不再是派出去的了：它那一行删掉，它是最后一个时那件事也删。
pub async fn forget<C: ConnectionTrait>(conn: &C, conversation_id: i32) -> Result<(), DbErr> {
    let gone = app_metadata::Entity::delete_many()
        .filter(app_metadata::Column::Key.eq(matter_of_key(conversation_id)))
        .exec(conn)
        .await?;
    if gone.rows_affected > 0 {
        sweep(conn).await?;
    }
    Ok(())
}

/// 「调度」标签整个删掉了：一件事都没有了。
pub async fn forget_all<C: ConnectionTrait>(conn: &C) -> Result<(), DbErr> {
    app_metadata::Entity::delete_many()
        .filter(app_metadata::Column::Key.gte(MATTER_OF_PREFIX))
        .filter(app_metadata::Column::Key.lt(MATTER_OF_END))
        .exec(conn)
        .await?;
    sweep(conn).await
}

async fn matter_of<C: ConnectionTrait>(
    conn: &C,
    conversation_id: i32,
) -> Result<Option<String>, DbErr> {
    app_metadata::Entity::find()
        .select_only()
        .column(app_metadata::Column::Value)
        .filter(app_metadata::Column::Key.eq(matter_of_key(conversation_id)))
        .into_tuple()
        .one(conn)
        .await
}

/// 这些事的记录；读坏了的当没有。
async fn records<C: ConnectionTrait>(
    conn: &C,
    matters: &[String],
) -> Result<HashMap<String, MatterRecord>, DbErr> {
    let mut out = HashMap::new();
    for chunk in matters.chunks(KEYS_PER_QUERY) {
        let rows: Vec<(String, String)> = app_metadata::Entity::find()
            .select_only()
            .column(app_metadata::Column::Key)
            .column(app_metadata::Column::Value)
            .filter(app_metadata::Column::Key.is_in(chunk.iter().map(|id| matter_key(id))))
            .into_tuple()
            .all(conn)
            .await?;
        out.extend(rows.into_iter().filter_map(|(key, raw)| {
            let id = key.strip_prefix(MATTER_PREFIX)?.to_string();
            Some((id, serde_json::from_str(&raw).ok()?))
        }));
    }
    Ok(out)
}

async fn write<C: ConnectionTrait>(conn: &C, key: &str, value: &str) -> Result<(), DbErr> {
    app_metadata_service::upsert_value(conn, key, value)
        .await
        .map_err(|e| match e {
            DbError::Database(e) => e,
            other => DbErr::Custom(other.to_string()),
        })
}

async fn save<C: ConnectionTrait>(
    conn: &C,
    matter: &str,
    record: &MatterRecord,
) -> Result<(), DbErr> {
    let raw = serde_json::to_string(record).map_err(|e| DbErr::Custom(e.to_string()))?;
    write(conn, &matter_key(matter), &raw).await
}

/// 新建一件事，返回编号。要在同一个事务里把会话放进去，不然下一次 [`sweep`] 就删了。
async fn create<C: ConnectionTrait>(
    conn: &C,
    name: Option<String>,
    asked: Option<String>,
    turn: Option<String>,
) -> Result<String, DbErr> {
    let id = uuid::Uuid::new_v4().simple().to_string();
    let record = MatterRecord {
        name,
        asked,
        turn,
        at: Utc::now(),
    };
    save(conn, &id, &record).await?;
    Ok(id)
}

async fn put<C: ConnectionTrait>(
    conn: &C,
    conversation_id: i32,
    matter: &str,
) -> Result<(), DbErr> {
    write(conn, &matter_of_key(conversation_id), matter).await
}

/// `turn` 那一轮里归拢的、调度员起的名字是 `asked` 的那件（没起名字的是 `None`）。
async fn of_turn<C: ConnectionTrait>(
    conn: &C,
    turn: &str,
    asked: Option<&str>,
) -> Result<Option<String>, DbErr> {
    let ids: Vec<String> = members(conn).await?.into_keys().collect();
    Ok(records(conn, &ids)
        .await?
        .into_iter()
        .find(|(_, r)| r.turn.as_deref() == Some(turn) && r.asked.as_deref() == asked)
        .map(|(id, _)| id))
}

/// 会话 `conversation_id` 和 `other` 算同一件：进 `other` 那件；`other` 还没归过事的，新建一件
/// 把两个都放进去。
async fn join<C: ConnectionTrait>(
    conn: &C,
    conversation_id: i32,
    other: i32,
    name: Option<String>,
) -> Result<(), DbErr> {
    let matter = match matter_of(conn, other).await? {
        Some(matter) => matter,
        None => {
            let matter = create(conn, name.clone(), name, None).await?;
            put(conn, other, &matter).await?;
            matter
        }
    };
    put(conn, conversation_id, &matter).await
}

/// 派出去（或者又发了话）的会话归到哪件事里：
///
/// 1. 写了 `same_as` 的，进那个会话的那件。
/// 2. 写了名字的，进这一轮里同名的那件，没有就新建；它现在那件就叫这个名字时不动。
/// 3. 都没写、已经归过事的，不动。
/// 4. 都没写、没归过事的：用户说话的那一轮里的算一件，用那句话的开头当名字；巡检叫醒的那一轮
///    里的各自单个，不归。
///
/// 同一轮里有的写了名字、有的没写，不合在一起：归错了会把没看过的一起验收掉，分错了只是
/// 多一行。
pub async fn place(
    conn: &DatabaseConnection,
    conversation_id: i32,
    turn: Option<&DispatcherTurn>,
    choice: &MatterChoice,
) -> Result<(), DbError> {
    let turn = turn.cloned();
    let choice = choice.clone();
    in_transaction(conn, move |txn| {
        Box::pin(async move {
            sweep(txn).await?;
            if let Some(other) = choice.same_as.filter(|other| *other != conversation_id) {
                return join(txn, conversation_id, other, choice.name).await;
            }
            let current = matter_of(txn, conversation_id).await?;
            let Some(turn) = turn else {
                return Ok(());
            };
            let name = match (&choice.name, &current) {
                (None, Some(_)) => return Ok(()),
                (None, None) if !turn.by_user => return Ok(()),
                (None, None) => turn.said.clone(),
                (Some(name), current) => {
                    if let Some(current) = current {
                        let found = records(txn, std::slice::from_ref(current)).await?;
                        if found.get(current).is_some_and(|r| {
                            r.name.as_ref() == Some(name) || r.asked.as_ref() == Some(name)
                        }) {
                            return Ok(());
                        }
                    }
                    Some(name.clone())
                }
            };
            let key = turn_key(&turn);
            let found = of_turn(txn, &key, choice.name.as_deref()).await?;
            let matter = match found {
                Some(matter) => matter,
                None => create(txn, name, choice.name, Some(key)).await?,
            };
            put(txn, conversation_id, &matter).await
        })
    })
    .await
}

/// 用户挪会话：`Some` 是和那个会话算一件，`None` 是单独成一件。
pub async fn move_to(
    conn: &DatabaseConnection,
    conversation_id: i32,
    to: Option<i32>,
) -> Result<(), DbError> {
    in_transaction(conn, move |txn| {
        Box::pin(async move {
            sweep(txn).await?;
            match to {
                Some(other) if other == conversation_id => Ok(()),
                Some(other) => join(txn, conversation_id, other, None).await,
                // 单独的也记一笔：以后再给它发话，不会又被归进那一轮。
                None => {
                    let matter = create(txn, None, None, None).await?;
                    put(txn, conversation_id, &matter).await
                }
            }
        })
    })
    .await
}

/// 给会话所在的那件事改名；它没归过事时是 `false`。
pub async fn rename(
    conn: &DatabaseConnection,
    conversation_id: i32,
    name: &str,
) -> Result<bool, DbError> {
    let name = name.to_string();
    in_transaction(conn, move |txn| {
        Box::pin(async move {
            sweep(txn).await?;
            let Some(matter) = matter_of(txn, conversation_id).await? else {
                return Ok(false);
            };
            let mut record = records(txn, std::slice::from_ref(&matter))
                .await?
                .remove(&matter)
                .unwrap_or(MatterRecord {
                    name: None,
                    asked: None,
                    turn: None,
                    at: Utc::now(),
                });
            record.name = Some(name);
            save(txn, &matter, &record).await?;
            Ok(true)
        })
    })
    .await
}

async fn in_transaction<T, F>(conn: &DatabaseConnection, work: F) -> Result<T, DbError>
where
    T: Send,
    F: for<'c> FnOnce(
            &'c sea_orm::DatabaseTransaction,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<T, DbErr>> + Send + 'c>,
        > + Send,
{
    conn.transaction::<_, T, DbErr>(work)
        .await
        .map_err(|e| match e {
            sea_orm::TransactionError::Connection(e)
            | sea_orm::TransactionError::Transaction(e) => DbError::Database(e),
        })
}

/// 每件事里有哪些会话，从小到大。
async fn members<C: ConnectionTrait>(conn: &C) -> Result<HashMap<String, Vec<i32>>, DbErr> {
    let rows: Vec<(String, String)> = app_metadata::Entity::find()
        .select_only()
        .column(app_metadata::Column::Key)
        .column(app_metadata::Column::Value)
        .filter(app_metadata::Column::Key.gte(MATTER_OF_PREFIX))
        .filter(app_metadata::Column::Key.lt(MATTER_OF_END))
        .into_tuple()
        .all(conn)
        .await?;
    let mut out: HashMap<String, Vec<i32>> = HashMap::new();
    for (key, matter) in rows {
        if let Some(id) = key
            .strip_prefix(MATTER_OF_PREFIX)
            .and_then(|id| id.parse().ok())
        {
            out.entry(matter).or_default().push(id);
        }
    }
    for ids in out.values_mut() {
        ids.sort_unstable();
    }
    Ok(out)
}

/// `dispatched` 里两个以上会话的各件事。只有一个会话的不给：它照原来的一行显示。
pub async fn matters(
    conn: &DatabaseConnection,
    dispatched: &HashSet<i32>,
) -> Result<Vec<Matter>, DbErr> {
    let mut groups = members(conn).await?;
    groups.retain(|_, ids| {
        ids.retain(|id| dispatched.contains(id));
        ids.len() > 1
    });
    let ids: Vec<String> = groups.keys().cloned().collect();
    let mut found = records(conn, &ids).await?;
    let mut out: Vec<Matter> = groups
        .into_iter()
        .map(|(id, conversation_ids)| Matter {
            name: found.remove(&id).and_then(|r| r.name),
            id,
            conversation_ids,
        })
        .collect();
    out.sort_by_key(|m| m.conversation_ids[0]);
    Ok(out)
}

#[cfg(test)]
#[path = "dispatch_matter_service_tests.rs"]
mod tests;
