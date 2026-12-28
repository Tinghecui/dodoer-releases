//! 调度员「把哪几个移出了巡检名单」和每个派出去的会话「最后的结果」。
//!
//! 都放在 `app_metadata`（键 → 值，不用迁移），一个会话一行：
//!
//! - `dispatch.let_go.conversation.<编号>`：移出名单了。带「调度」标签（派出去的活）又没有
//!   这一行的就是在盯。只记移出去的：没有这份记录的旧版派活只打标签，升上来、退回去、再
//!   升上来都不用补。
//! - `dispatch.last_result.conversation.<编号>`：上一轮怎么收的场、最后那句话，重启以后
//!   连接没了也读得到（[`LastResult`]）。
//! - `dispatch.asked.conversation.<编号>`：「需要用户定的，用提问工具问」那句交代过了，
//!   再发话不重复加（[`claim_ask_note`]）。
//! - `dispatch.told_lost.conversation.<编号>`：「断了」跟调度员说过了，值是断的那一刻，服务
//!   重启以后不再说一遍（[`told_lost`]）。
//!
//! 会话删掉时这几行一起删（[`forget`]，在 `conversation_service::soft_delete` 的同一个事务里）；
//! 复制出来的会话跟着原来的盯不盯、交代过没有（[`copy_records`]），别的不复制。
//!
//! 事务里照 `conversation_tag_service` 的规矩：第一条语句必须是写。

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use sea_orm::sea_query::Query;
use sea_orm::{
    ColumnTrait, ConnectionTrait, DatabaseConnection, DbErr, EntityTrait, QueryFilter, QueryOrder,
    QuerySelect,
};
use serde::{Deserialize, Serialize};

use crate::db::entities::conversation::{self, ConversationStatus};
use crate::db::entities::{app_metadata, conversation_tag_link};
use crate::db::error::DbError;
use crate::db::service::{app_metadata_service, dispatch_matter_service};

/// 记「调度」标签编号的键。
pub const DISPATCH_TAG_KEY: &str = "dispatch.tag_id";
const LET_GO_PREFIX: &str = "dispatch.let_go.conversation.";
/// `LET_GO_PREFIX` 的最后一个字符加一：`[前缀, 这个)` 正好是全部「移出去了」的键，走得上
/// 键的唯一索引（`LIKE` 走不上）。
const LET_GO_END: &str = "dispatch.let_go.conversation/";
const LAST_RESULT_PREFIX: &str = "dispatch.last_result.conversation.";
const ASKED_PREFIX: &str = "dispatch.asked.conversation.";
const TOLD_LOST_PREFIX: &str = "dispatch.told_lost.conversation.";
/// 按编号查时一条语句最多带这么多个，多的分几条查，不丢。
const IDS_PER_QUERY: usize = 500;

fn let_go_key(conversation_id: i32) -> String {
    format!("{LET_GO_PREFIX}{conversation_id}")
}

fn last_result_key(conversation_id: i32) -> String {
    format!("{LAST_RESULT_PREFIX}{conversation_id}")
}

fn asked_key(conversation_id: i32) -> String {
    format!("{ASKED_PREFIX}{conversation_id}")
}

fn told_lost_key(conversation_id: i32) -> String {
    format!("{TOLD_LOST_PREFIX}{conversation_id}")
}

/// 记着的「调度」标签编号；没记过、记坏了是 `None`。不建标签。
pub async fn recorded_tag(conn: &DatabaseConnection) -> Result<Option<i32>, DbError> {
    Ok(app_metadata_service::get_value(conn, DISPATCH_TAG_KEY)
        .await?
        .and_then(|raw| raw.trim().parse::<i32>().ok()))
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

/// 子会话最多往下找几层。
const CHILD_DEPTH: usize = 16;

/// `ids` 里的会话各有几个没跑完的子会话，含子会话的子会话；一个都没有的不出现。没跑完：
/// 状态还是「进行中」，或者在 `busy` 里（这一轮完了、后台还没完）。删掉的不算。
pub async fn unfinished_children(
    conn: &DatabaseConnection,
    ids: &[i32],
    busy: &HashSet<i32>,
) -> Result<HashMap<i32, u32>, DbErr> {
    let mut root_of: HashMap<i32, i32> = ids.iter().map(|id| (*id, *id)).collect();
    let mut level = ids.to_vec();
    let mut out = HashMap::new();
    for _ in 0..CHILD_DEPTH {
        if level.is_empty() {
            break;
        }
        let mut next = Vec::new();
        for chunk in level.chunks(IDS_PER_QUERY) {
            let rows: Vec<(i32, Option<i32>, ConversationStatus)> = conversation::Entity::find()
                .select_only()
                .column(conversation::Column::Id)
                .column(conversation::Column::ParentId)
                .column(conversation::Column::Status)
                .filter(conversation::Column::ParentId.is_in(chunk.iter().copied()))
                .filter(conversation::Column::DeletedAt.is_null())
                .into_tuple()
                .all(conn)
                .await?;
            for (id, parent, status) in rows {
                let Some(root) = parent.and_then(|parent| root_of.get(&parent).copied()) else {
                    continue;
                };
                if root_of.contains_key(&id) {
                    continue;
                }
                root_of.insert(id, root);
                next.push(id);
                if status == ConversationStatus::InProgress || busy.contains(&id) {
                    *out.entry(root).or_default() += 1;
                }
            }
        }
        level = next;
    }
    Ok(out)
}

/// 事务里的调用方用的是 `DbErr`。
fn orm_error(e: DbError) -> DbErr {
    match e {
        DbError::Database(e) => e,
        other => DbErr::Custom(other.to_string()),
    }
}

/// 盯着（带「调度」标签的本来就盯着）：移出去过的重新放回名单。
pub async fn start_watching<C: ConnectionTrait>(
    conn: &C,
    conversation_id: i32,
) -> Result<(), DbErr> {
    delete_keys(conn, vec![let_go_key(conversation_id)]).await
}

/// 移出名单，不再盯；已经移出去的不动。
pub async fn stop_watching<C: ConnectionTrait>(
    conn: &C,
    conversation_id: i32,
) -> Result<(), DbErr> {
    app_metadata_service::insert_if_absent(
        conn,
        &let_go_key(conversation_id),
        &Utc::now().to_rfc3339(),
    )
    .await
    .map(|_| ())
    .map_err(orm_error)
}

/// 会话删掉了：它在这里的几行、归在哪件事里的那一行一起删。
pub async fn forget<C: ConnectionTrait>(conn: &C, conversation_id: i32) -> Result<(), DbErr> {
    delete_keys(
        conn,
        vec![
            let_go_key(conversation_id),
            last_result_key(conversation_id),
            asked_key(conversation_id),
            told_lost_key(conversation_id),
        ],
    )
    .await?;
    dispatch_matter_service::forget(conn, conversation_id).await
}

/// 这个会话还没交代过「用提问工具问」：记下并返回 `true`，这一条由调用方带上那句。交代过
/// 了是 `false`。同时来两条时只有一条拿到。没发成要 [`release_ask_note`]。
pub async fn claim_ask_note(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<bool, DbError> {
    app_metadata_service::insert_if_absent(
        conn,
        &asked_key(conversation_id),
        &Utc::now().to_rfc3339(),
    )
    .await
}

/// 带着那句的一条没发成：下一条再带。
pub async fn release_ask_note(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<(), DbErr> {
    delete_keys(conn, vec![asked_key(conversation_id)]).await
}

/// 这个会话在 `at` 断的那一次，跟调度员说过了。
pub async fn keep_told_lost(
    conn: &DatabaseConnection,
    conversation_id: i32,
    at: DateTime<Utc>,
) -> Result<(), DbError> {
    app_metadata_service::upsert_value(conn, &told_lost_key(conversation_id), &at.to_rfc3339())
        .await
}

/// 最近一次说过的「断了」是哪一刻断的；没说过、读坏了是 `None`。
pub async fn told_lost(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<Option<DateTime<Utc>>, DbError> {
    let raw = app_metadata_service::get_value(conn, &told_lost_key(conversation_id)).await?;
    Ok(raw
        .and_then(|raw| DateTime::parse_from_rfc3339(&raw).ok())
        .map(|at| at.with_timezone(&Utc)))
}

async fn delete_keys<C: ConnectionTrait>(conn: &C, keys: Vec<String>) -> Result<(), DbErr> {
    app_metadata::Entity::delete_many()
        .filter(app_metadata::Column::Key.is_in(keys))
        .exec(conn)
        .await
        .map(|_| ())
}

/// `to` 是从 `from` 复制出来的：`from` 移出去了，`to` 也不盯；`from` 交代过的，那句话也在复制
/// 过来的对话里，不用再交代。
pub async fn copy_records<C: ConnectionTrait>(conn: &C, from: i32, to: i32) -> Result<(), DbErr> {
    for key in [let_go_key, asked_key] {
        if let Some(value) = app_metadata_service::get_value_conn(conn, &key(from))
            .await
            .map_err(orm_error)?
        {
            app_metadata_service::insert_if_absent(conn, &key(to), &value)
                .await
                .map_err(orm_error)?;
        }
    }
    Ok(())
}

/// 移出名单的全部会话编号，有几个给几个。
pub async fn let_go_ids(conn: &DatabaseConnection) -> Result<HashSet<i32>, DbErr> {
    let keys: Vec<String> = app_metadata::Entity::find()
        .select_only()
        .column(app_metadata::Column::Key)
        .filter(app_metadata::Column::Key.gte(LET_GO_PREFIX))
        .filter(app_metadata::Column::Key.lt(LET_GO_END))
        .into_tuple()
        .all(conn)
        .await?;
    Ok(keys
        .iter()
        .filter_map(|key| key.strip_prefix(LET_GO_PREFIX)?.parse().ok())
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
