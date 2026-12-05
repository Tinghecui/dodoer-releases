//! Storage layer for the token-usage dashboard.
//!
//! Two responsibilities, kept apart:
//!   * **write** — [`replace_conversation_facts`] swaps one conversation's fact
//!     rows for a freshly parsed set inside a transaction, and stamps its sync
//!     row. Nothing else writes these tables.
//!   * **read** — [`fetch_facts`] returns the filtered fact rows the aggregator
//!     folds in memory (see `commands::token_usage`), and the small helpers
//!     below answer the facet / status questions with GROUP BY aggregates.
//!
//! Every read joins `conversation` rather than reading a denormalized copy, so
//! a folder move, an agent change or a soft delete shows up without a re-sync.

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use sea_orm::{
    ColumnTrait, DatabaseConnection, EntityTrait, FromQueryResult, JoinType, PaginatorTrait,
    QueryFilter, QueryOrder, QuerySelect, RelationTrait, Set, TransactionTrait,
};

use crate::db::entities::{conversation, folder, token_usage_sync, token_usage_turn};
use crate::db::error::DbError;

/// Rows per `INSERT` batch. Eleven columns each, so 200 rows is ~2 200 bound
/// parameters — comfortably under SQLite's per-statement variable limit on
/// every version we support.
const INSERT_CHUNK: usize = 200;

/// One turn's usage, ready to persist. The service assigns nothing itself —
/// the caller (which owns the parser) fills every field.
#[derive(Debug, Clone)]
pub struct UsageFact {
    pub turn_key: String,
    pub occurred_at: DateTime<Utc>,
    pub model: Option<String>,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_creation_tokens: i64,
    pub cache_read_tokens: i64,
    pub duration_ms: i64,
}

impl UsageFact {
    pub fn total_tokens(&self) -> i64 {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_creation_tokens)
            .saturating_add(self.cache_read_tokens)
    }
}

/// A fact joined to the conversation dimensions the dashboard filters on.
#[derive(Debug, Clone, FromQueryResult)]
pub struct UsageFactRow {
    pub conversation_id: i32,
    pub folder_id: i32,
    pub agent_type: String,
    pub model: Option<String>,
    pub occurred_at: DateTime<Utc>,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_creation_tokens: i64,
    pub cache_read_tokens: i64,
    pub total_tokens: i64,
    pub duration_ms: i64,
}

/// A conversation the sync pass may need to (re-)parse.
#[derive(Debug, Clone, FromQueryResult)]
pub struct SyncCandidate {
    pub id: i32,
    pub title: Option<String>,
    pub updated_at: DateTime<Utc>,
    /// `conversation.updated_at` as of the last successful parse, or `None`
    /// when this conversation has never been parsed.
    pub synced_source_updated_at: Option<DateTime<Utc>>,
    /// Fact rows the last parse wrote. Lets the sync tell "this conversation
    /// genuinely has no usage" from "we used to read usage here and suddenly
    /// can't" — the second case must not overwrite real history with nothing.
    pub synced_turn_count: Option<i32>,
}

/// Written into `source_updated_at` by [`mark_stale_for_reparse`] to force the
/// next pass to re-read a conversation.
///
/// A sentinel rather than deleting the stamp, because the stamp carries
/// `turn_count` — the only thing that lets the sync tell "this conversation has
/// no usage" from "we recorded usage here and suddenly can't read it". Dropping
/// the row would take that knowledge with it and let a momentarily unreachable
/// transcript erase real history.
///
/// The epoch cannot collide with a real conversation in practice (rows are
/// stamped with `Utc::now()` or a parsed session timestamp), and if one somehow
/// did, that conversation would merely re-parse on every pass — a cost, never a
/// loss. [`SyncCandidate::is_stale`] checks for it explicitly rather than
/// relying on inequality alone.
pub fn force_reparse_marker() -> DateTime<Utc> {
    DateTime::UNIX_EPOCH
}

impl SyncCandidate {
    /// Stale ⇔ never parsed, explicitly marked for re-parse, or the row moved
    /// since the last parse. Exact inequality (not `>`): a parse that lands in
    /// the same millisecond as a turn must not be mistaken for up to date, and
    /// a row rewritten backwards by a restore must re-parse.
    pub fn is_stale(&self) -> bool {
        match self.synced_source_updated_at {
            None => true,
            Some(seen) => seen == force_reparse_marker() || seen != self.updated_at,
        }
    }
}

/// Which conversations a filtered read is allowed to see. Constructed by the
/// command layer (which expands folder ids to their worktree children);
/// `None` on a field means "no constraint on this dimension".
#[derive(Debug, Clone, Default)]
pub struct FactQuery {
    pub start: Option<DateTime<Utc>>,
    /// Exclusive.
    pub end: Option<DateTime<Utc>>,
    pub folder_ids: Option<Vec<i32>>,
    pub agent_types: Option<Vec<String>>,
    pub models: Option<Vec<String>>,
}

impl FactQuery {
    /// True when a dimension was narrowed to the empty set — which can only
    /// match nothing, so the caller can skip the query entirely instead of
    /// emitting an `IN ()`.
    pub fn is_empty_selection(&self) -> bool {
        self.folder_ids.as_ref().is_some_and(|v| v.is_empty())
            || self.agent_types.as_ref().is_some_and(|v| v.is_empty())
            || self.models.as_ref().is_some_and(|v| v.is_empty())
    }
}

fn base_select() -> sea_orm::Select<token_usage_turn::Entity> {
    token_usage_turn::Entity::find()
        .join(
            JoinType::InnerJoin,
            token_usage_turn::Relation::Conversation.def(),
        )
        .filter(conversation::Column::DeletedAt.is_null())
}

fn apply_query(
    select: sea_orm::Select<token_usage_turn::Entity>,
    q: &FactQuery,
) -> sea_orm::Select<token_usage_turn::Entity> {
    let mut select = select;
    if let Some(start) = q.start {
        select = select.filter(token_usage_turn::Column::OccurredAt.gte(start));
    }
    if let Some(end) = q.end {
        select = select.filter(token_usage_turn::Column::OccurredAt.lt(end));
    }
    if let Some(ref ids) = q.folder_ids {
        select = select.filter(conversation::Column::FolderId.is_in(ids.clone()));
    }
    if let Some(ref agents) = q.agent_types {
        select = select.filter(conversation::Column::AgentType.is_in(agents.clone()));
    }
    if let Some(ref models) = q.models {
        select = select.filter(token_usage_turn::Column::Model.is_in(models.clone()));
    }
    select
}

/// Fetch the filtered facts, newest first, capped at `limit`.
///
/// Newest-first matters: when a pathological history exceeds the cap, the rows
/// that survive are the recent ones the dashboard is mostly about, and the
/// caller reports the result as truncated rather than silently mixing a
/// half-scanned tail into the totals.
pub async fn fetch_facts(
    conn: &DatabaseConnection,
    q: &FactQuery,
    limit: u64,
) -> Result<Vec<UsageFactRow>, DbError> {
    if q.is_empty_selection() {
        return Ok(Vec::new());
    }
    let rows = apply_query(base_select(), q)
        .select_only()
        .column(token_usage_turn::Column::ConversationId)
        .column_as(conversation::Column::FolderId, "folder_id")
        .column_as(conversation::Column::AgentType, "agent_type")
        .column(token_usage_turn::Column::Model)
        .column(token_usage_turn::Column::OccurredAt)
        .column(token_usage_turn::Column::InputTokens)
        .column(token_usage_turn::Column::OutputTokens)
        .column(token_usage_turn::Column::CacheCreationTokens)
        .column(token_usage_turn::Column::CacheReadTokens)
        .column(token_usage_turn::Column::TotalTokens)
        .column(token_usage_turn::Column::DurationMs)
        .order_by_desc(token_usage_turn::Column::OccurredAt)
        .limit(limit)
        .into_model::<UsageFactRow>()
        .all(conn)
        .await?;
    Ok(rows)
}

/// Count the sessions the workspace list would show for this window — the
/// number the status bar's session counter also reports when the window is
/// unbounded.
///
/// The fold's own distinct-id count tells a different story: it includes
/// delegation children the sidebar hides, and it misses every session that
/// never recorded usage — empty sessions, agents that store no token counts,
/// transcripts the agent's own retention already deleted. Side by side those
/// two stories read as a bug ("1 050 sessions" in the status bar, "829" on the
/// dashboard). 用量页顶部现在由 [`session_owners`] 归好的有用量会话加上
/// [`factless_workspace_conversations`] 拼出来（子会话只有自己花了 token 时
/// 也算到顶层会话上）；这里留着同一套可见规则的按行计数。
///
/// Two disjoint groups sum to the answer, both restricted to the workspace
/// list's visibility rules (live row, not a loop run, top level, live folder):
///
///  * sessions with at least one usage fact inside the window, and
///  * sessions with **no facts at all** whose own activity stamp falls inside
///    it. "No facts at all" (not "no facts in range") keeps the groups
///    disjoint — a session whose usage lies outside the window is genuinely
///    absent from that window, not half-present.
///
/// A model filter disables the factless group: a session with no usage rows
/// cannot name a model.
pub async fn workspace_conversation_count(
    conn: &DatabaseConnection,
    q: &FactQuery,
) -> Result<u64, DbError> {
    if q.is_empty_selection() {
        return Ok(0);
    }

    // Live folders up front, intersected with the filter — same shape as
    // `conversation_service::list_all`, and it spares both branches a join.
    let live_folders: Vec<i32> = folder::Entity::find()
        .filter(folder::Column::DeletedAt.is_null())
        .select_only()
        .column(folder::Column::Id)
        .into_tuple()
        .all(conn)
        .await?;
    let allowed: Vec<i32> = match &q.folder_ids {
        Some(ids) => ids
            .iter()
            .copied()
            .filter(|id| live_folders.contains(id))
            .collect(),
        None => live_folders,
    };
    if allowed.is_empty() {
        return Ok(0);
    }

    let mut with_usage = token_usage_turn::Entity::find()
        .join(
            JoinType::InnerJoin,
            token_usage_turn::Relation::Conversation.def(),
        )
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(conversation::Column::Kind.ne(conversation::ConversationKind::Loop))
        .filter(conversation::Column::ParentId.is_null())
        .filter(conversation::Column::FolderId.is_in(allowed.clone()));
    if let Some(start) = q.start {
        with_usage = with_usage.filter(token_usage_turn::Column::OccurredAt.gte(start));
    }
    if let Some(end) = q.end {
        with_usage = with_usage.filter(token_usage_turn::Column::OccurredAt.lt(end));
    }
    if let Some(ref agents) = q.agent_types {
        with_usage = with_usage.filter(conversation::Column::AgentType.is_in(agents.clone()));
    }
    if let Some(ref models) = q.models {
        with_usage = with_usage.filter(token_usage_turn::Column::Model.is_in(models.clone()));
    }
    let usage_count = with_usage
        .select_only()
        .column(token_usage_turn::Column::ConversationId)
        .distinct()
        .into_tuple::<i32>()
        .all(conn)
        .await?
        .len() as u64;

    let factless_count = factless_workspace_conversations(conn, q).await?.len() as u64;

    Ok(usage_count + factless_count)
}

/// 用量明细在「数会话」「列会话」时归到哪一个侧栏会话。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionOwner {
    /// 侧栏里看得到的那个顶层会话。
    pub id: i32,
    pub agent_type: String,
    pub folder_id: i32,
}

/// 一条用量明细在用量页里怎么算（见 [`session_owners`]）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UsageOwner {
    /// 归到侧栏里看得到的这个会话：算 token，也算会话、进排行。
    Session(SessionOwner),
    /// 只算 token，不算会话、不进排行（自动化运行、文件夹已移除的）。
    TokenOnly,
    /// 整条不算（会话或它的上级会话已删除）：删掉的会话连同它委托出去的
    /// 子会话一起从用量页消失。
    Excluded,
}

/// 侧栏把标题像 Jenny Loop 节点对话的普通会话收进 Loop 那一行、不单独列出；
/// Jenny 的尝试工作区（attempts）没有 Loop 行，里面的会话照常列出。和
/// `conversation_service::list_all_filtered` 的 `include_loops` 口径一致。
async fn loop_attempt_folders(
    conn: &DatabaseConnection,
) -> Result<std::collections::HashSet<i32>, DbError> {
    Ok(folder::Entity::find()
        .filter(folder::Column::Path.contains("/attempts/"))
        .all(conn)
        .await?
        .into_iter()
        .filter(|f| crate::jenny_loop::is_jenny_attempt_workspace(std::path::Path::new(&f.path)))
        .map(|f| f.id)
        .collect())
}

/// 这个顶层会话在侧栏里算不算自动化运行（Loop 行本身，或被收进 Loop 的节点对话）。
fn is_automation_run(
    kind: &conversation::ConversationKind,
    title: Option<&str>,
    folder_id: i32,
    attempt_folders: &std::collections::HashSet<i32>,
) -> bool {
    *kind == conversation::ConversationKind::Loop
        || (!attempt_folders.contains(&folder_id)
            && title.is_some_and(crate::jenny_loop::is_loop_session_title))
}

/// 给每个会话 id 找到它在侧栏里对应的会话：
///
///  * 委托出去的子会话（含子会话再委托的）沿 `parent_id` 一路归到顶层会话；
///  * 顶层是自动化运行（Loop 行，或标题是 Loop 节点对话、被侧栏收进 Loop 的），
///    或这条链上有会话所在文件夹已移除、链成了环，归为 [`UsageOwner::TokenOnly`]：
///    token 照样算进总量和文件夹，只是不算会话、不进排行；
///  * 这条链上任何一个会话已删除（含上级会话的行已经不在了），归为
///    [`UsageOwner::Excluded`]，整条不算：删掉会话只软删它自己这一行，
///    它委托出去的子会话还留着，不排除的话文件夹会剩下「0 个会话 xxK」。
///
/// 只沿用到的那几条 `parent_id` 往上查，不扫整张表。
pub async fn session_owners(
    conn: &DatabaseConnection,
    ids: &[i32],
) -> Result<HashMap<i32, UsageOwner>, DbError> {
    // (id, parent_id, kind, 未删除, agent_type, folder_id, title)
    type Node = (
        i32,
        Option<i32>,
        conversation::ConversationKind,
        bool,
        String,
        i32,
        Option<String>,
    );
    type Row = (
        i32,
        Option<i32>,
        conversation::ConversationKind,
        Option<DateTime<Utc>>,
        String,
        i32,
        Option<String>,
    );
    let mut nodes: HashMap<i32, Node> = HashMap::new();
    let mut pending: Vec<i32> = ids.to_vec();
    pending.sort_unstable();
    pending.dedup();
    while !pending.is_empty() {
        let mut found: Vec<Node> = Vec::new();
        for chunk in pending.chunks(500) {
            let rows: Vec<Row> = conversation::Entity::find()
                .filter(conversation::Column::Id.is_in(chunk.to_vec()))
                .select_only()
                .column(conversation::Column::Id)
                .column(conversation::Column::ParentId)
                .column(conversation::Column::Kind)
                .column(conversation::Column::DeletedAt)
                .column(conversation::Column::AgentType)
                .column(conversation::Column::FolderId)
                .column(conversation::Column::Title)
                .into_tuple()
                .all(conn)
                .await?;
            found.extend(rows.into_iter().map(
                |(id, parent, kind, deleted, agent, folder, title)| {
                    (id, parent, kind, deleted.is_none(), agent, folder, title)
                },
            ));
        }
        let parents: Vec<i32> = found.iter().filter_map(|n| n.1).collect();
        for node in found {
            nodes.insert(node.0, node);
        }
        let mut next: Vec<i32> = parents
            .into_iter()
            .filter(|p| !nodes.contains_key(p))
            .collect();
        next.sort_unstable();
        next.dedup();
        pending = next;
    }

    let live_folders: std::collections::HashSet<i32> = folder::Entity::find()
        .filter(folder::Column::DeletedAt.is_null())
        .select_only()
        .column(folder::Column::Id)
        .into_tuple::<i32>()
        .all(conn)
        .await?
        .into_iter()
        .collect();
    let attempt_folders = loop_attempt_folders(conn).await?;

    let mut out = HashMap::new();
    for &id in ids {
        // 沿 parent_id 找顶层；链上有会话行不在了或已删除，整条不算；文件夹已移除、
        // 成了环的只算 token。要走完整条链：子会话的文件夹移除了、父会话又删了，
        // 也是整条不算。
        let mut cursor = id;
        let mut seen = std::collections::HashSet::new();
        let mut token_only = false;
        let root = loop {
            let Some(node) = nodes.get(&cursor) else {
                break None;
            };
            if !node.3 {
                break None;
            }
            if !seen.insert(cursor) {
                token_only = true;
                break Some(node);
            }
            if !live_folders.contains(&node.5) {
                token_only = true;
            }
            match node.1 {
                Some(parent) => cursor = parent,
                None => break Some(node),
            }
        };
        let owner = match root {
            None => UsageOwner::Excluded,
            Some(_) if token_only => UsageOwner::TokenOnly,
            Some((rid, _, kind, _, agent, folder, title)) => {
                if is_automation_run(kind, title.as_deref(), *folder, &attempt_folders) {
                    UsageOwner::TokenOnly
                } else {
                    UsageOwner::Session(SessionOwner {
                        id: *rid,
                        agent_type: agent.clone(),
                        folder_id: *folder,
                    })
                }
            }
        };
        out.insert(id, owner);
    }
    Ok(out)
}

/// 侧栏看得到、但一条用量明细都没有的会话（空会话、不记 token 的智能体）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FactlessConversation {
    pub id: i32,
    pub agent_type: String,
    pub folder_id: i32,
    pub updated_at: DateTime<Utc>,
}

/// 侧栏看得到、但一条用量明细都没有的会话（空会话、不记 token 的智能体）。
/// 用量页顶部「会话数」= 有用量的侧栏会话（按 [`session_owners`] 归好的）+ 这些，
/// 按文件夹和排行也把它们按 0 token 算进去，三处才是同一个数。
/// 时间范围按会话自己的 `updated_at` 算；按模型筛选时一个都不算（没有明细说不出模型）。
pub async fn factless_workspace_conversations(
    conn: &DatabaseConnection,
    q: &FactQuery,
) -> Result<Vec<FactlessConversation>, DbError> {
    use sea_orm::sea_query::{Expr, Query};

    if q.is_empty_selection() || q.models.is_some() {
        return Ok(Vec::new());
    }
    let live_folders: Vec<i32> = folder::Entity::find()
        .filter(folder::Column::DeletedAt.is_null())
        .select_only()
        .column(folder::Column::Id)
        .into_tuple()
        .all(conn)
        .await?;
    let allowed: Vec<i32> = match &q.folder_ids {
        Some(ids) => ids
            .iter()
            .copied()
            .filter(|id| live_folders.contains(id))
            .collect(),
        None => live_folders,
    };
    if allowed.is_empty() {
        return Ok(Vec::new());
    }
    let mut factless = conversation::Entity::find()
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(conversation::Column::Kind.ne(conversation::ConversationKind::Loop))
        .filter(conversation::Column::ParentId.is_null())
        .filter(conversation::Column::FolderId.is_in(allowed))
        .filter(
            Expr::col((conversation::Entity, conversation::Column::Id)).not_in_subquery(
                Query::select()
                    .column(token_usage_turn::Column::ConversationId)
                    .from(token_usage_turn::Entity)
                    .to_owned(),
            ),
        );
    if let Some(start) = q.start {
        factless = factless.filter(conversation::Column::UpdatedAt.gte(start));
    }
    if let Some(end) = q.end {
        factless = factless.filter(conversation::Column::UpdatedAt.lt(end));
    }
    if let Some(ref agents) = q.agent_types {
        factless = factless.filter(conversation::Column::AgentType.is_in(agents.clone()));
    }
    type Row = (
        i32,
        conversation::ConversationKind,
        i32,
        Option<String>,
        String,
        DateTime<Utc>,
    );
    let rows: Vec<Row> = factless
        .select_only()
        .column(conversation::Column::Id)
        .column(conversation::Column::Kind)
        .column(conversation::Column::FolderId)
        .column(conversation::Column::Title)
        .column(conversation::Column::AgentType)
        .column(conversation::Column::UpdatedAt)
        .into_tuple()
        .all(conn)
        .await?;
    let attempt_folders = loop_attempt_folders(conn).await?;
    Ok(rows
        .into_iter()
        .filter(|(_, kind, folder, title, ..)| {
            !is_automation_run(kind, title.as_deref(), *folder, &attempt_folders)
        })
        .map(
            |(id, _, folder_id, _, agent_type, updated_at)| FactlessConversation {
                id,
                agent_type,
                folder_id,
                updated_at,
            },
        )
        .collect())
}

/// Replace every fact row of one conversation and stamp its sync state.
///
/// Delete-then-insert (rather than a diff) is deliberate: a parser upgrade can
/// legitimately regroup turns, so the previous rows are not a reliable base to
/// patch. Both steps plus the sync stamp run in one transaction, so a crash
/// mid-write can never leave a conversation counted twice or counted as synced
/// while its rows are missing.
pub async fn replace_conversation_facts(
    conn: &DatabaseConnection,
    conversation_id: i32,
    source_updated_at: DateTime<Utc>,
    facts: &[UsageFact],
) -> Result<(u32, i64), DbError> {
    let now = Utc::now();
    let total_tokens: i64 = facts.iter().map(|f| f.total_tokens()).sum();
    let turn_count = facts.len() as u32;

    let txn = conn.begin().await?;

    token_usage_turn::Entity::delete_many()
        .filter(token_usage_turn::Column::ConversationId.eq(conversation_id))
        .exec(&txn)
        .await?;

    for chunk in facts.chunks(INSERT_CHUNK) {
        let models: Vec<token_usage_turn::ActiveModel> = chunk
            .iter()
            .map(|f| token_usage_turn::ActiveModel {
                id: sea_orm::ActiveValue::NotSet,
                conversation_id: Set(conversation_id),
                turn_key: Set(f.turn_key.clone()),
                occurred_at: Set(f.occurred_at),
                model: Set(f.model.clone()),
                input_tokens: Set(f.input_tokens),
                output_tokens: Set(f.output_tokens),
                cache_creation_tokens: Set(f.cache_creation_tokens),
                cache_read_tokens: Set(f.cache_read_tokens),
                total_tokens: Set(f.total_tokens()),
                duration_ms: Set(f.duration_ms),
            })
            .collect();
        token_usage_turn::Entity::insert_many(models)
            .exec(&txn)
            .await?;
    }

    let stamp = token_usage_sync::ActiveModel {
        conversation_id: Set(conversation_id),
        source_updated_at: Set(source_updated_at),
        turn_count: Set(turn_count as i32),
        total_tokens: Set(total_tokens),
        synced_at: Set(now),
    };
    token_usage_sync::Entity::insert(stamp)
        .on_conflict(
            sea_orm::sea_query::OnConflict::column(token_usage_sync::Column::ConversationId)
                .update_columns([
                    token_usage_sync::Column::SourceUpdatedAt,
                    token_usage_sync::Column::TurnCount,
                    token_usage_sync::Column::TotalTokens,
                    token_usage_sync::Column::SyncedAt,
                ])
                .to_owned(),
        )
        .exec(&txn)
        .await?;

    txn.commit().await?;
    Ok((turn_count, total_tokens))
}

/// Every live conversation, with its last-parse stamp attached.
///
/// Delegation children are included: their tokens are real spend, and folding
/// them into the parent would need a parser-level merge that does not exist.
/// They carry their own `folder_id`, so folder filtering still places them.
pub async fn list_sync_candidates(
    conn: &DatabaseConnection,
) -> Result<Vec<SyncCandidate>, DbError> {
    let rows = conversation::Entity::find()
        .select_only()
        .column(conversation::Column::Id)
        .column(conversation::Column::Title)
        .column(conversation::Column::UpdatedAt)
        .column_as(
            token_usage_sync::Column::SourceUpdatedAt,
            "synced_source_updated_at",
        )
        .column_as(token_usage_sync::Column::TurnCount, "synced_turn_count")
        .join_rev(
            JoinType::LeftJoin,
            token_usage_sync::Relation::Conversation.def(),
        )
        .filter(conversation::Column::DeletedAt.is_null())
        .order_by_desc(conversation::Column::UpdatedAt)
        .into_model::<SyncCandidate>()
        .all(conn)
        .await?;
    Ok(rows)
}

/// Drop facts and stamps whose conversation row is gone for good (hard delete,
/// or a restore that rolled the DB back past an import).
///
/// Soft-deleted conversations are left alone on purpose: they are already
/// invisible to every read (the join filters `deleted_at IS NULL`), and keeping
/// their rows means a future restore path would not silently lose history.
/// Returns how many conversations were pruned.
pub async fn prune_orphaned_facts(conn: &DatabaseConnection) -> Result<u32, DbError> {
    let live: Vec<i32> = conversation::Entity::find()
        .select_only()
        .column(conversation::Column::Id)
        .into_tuple()
        .all(conn)
        .await?;

    let recorded: Vec<i32> = token_usage_sync::Entity::find()
        .select_only()
        .column(token_usage_sync::Column::ConversationId)
        .into_tuple()
        .all(conn)
        .await?;

    let live_set: std::collections::HashSet<i32> = live.into_iter().collect();
    let orphans: Vec<i32> = recorded
        .into_iter()
        .filter(|id| !live_set.contains(id))
        .collect();
    if orphans.is_empty() {
        return Ok(0);
    }

    let pruned = orphans.len() as u32;
    // Chunked so a large orphan set cannot blow SQLite's variable limit.
    for chunk in orphans.chunks(INSERT_CHUNK) {
        token_usage_turn::Entity::delete_many()
            .filter(token_usage_turn::Column::ConversationId.is_in(chunk.to_vec()))
            .exec(conn)
            .await?;
        token_usage_sync::Entity::delete_many()
            .filter(token_usage_sync::Column::ConversationId.is_in(chunk.to_vec()))
            .exec(conn)
            .await?;
    }
    Ok(pruned)
}

/// Force the next sync to re-read a conversation, keeping both its facts and
/// everything the stamp knows about them.
///
/// This is the hook the import path uses: re-importing an already-imported
/// session is not guaranteed to bump `conversation.updated_at` — a title
/// refresh deliberately never does (so a re-import can't reorder the
/// recency-sorted sidebar), and an activity refresh only does when the parsed
/// transcript time is strictly newer than what the row already carries. A
/// transcript that grew in the agent's own CLI between imports would otherwise
/// stay invisible to the usage stamp.
///
/// Two things are deliberately preserved rather than deleted:
///   * the **facts**, so the dashboard keeps showing the old numbers until the
///     fresh parse lands instead of blanking in between;
///   * the **stamp row**, so `turn_count` survives — without it a re-import
///     followed by an unreachable transcript would slip past the
///     "an empty parse must not erase recorded usage" guard.
///
/// A conversation that was never parsed has no row and is already stale, so the
/// update simply matches nothing.
pub async fn mark_stale_for_reparse(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<(), DbError> {
    use sea_orm::sea_query::Expr;
    token_usage_sync::Entity::update_many()
        .col_expr(
            token_usage_sync::Column::SourceUpdatedAt,
            Expr::value(force_reparse_marker()),
        )
        .filter(token_usage_sync::Column::ConversationId.eq(conversation_id))
        .exec(conn)
        .await?;
    Ok(())
}

/// Start a rebuild under new fact accounting: every conversation marked for
/// re-parse (as [`mark_stale_for_reparse`] marks one) and `schema_key` set to
/// `schema_version`, in one transaction. The rebuild is then the ordinary
/// stale-only pass, and each conversation leaves the set as its parse lands —
/// a pass cut short (the app quit halfway) resumes at the rest, not from the
/// start. Returns how many were marked.
pub async fn begin_fact_rebuild(
    conn: &DatabaseConnection,
    schema_key: &str,
    schema_version: &str,
) -> Result<u64, DbError> {
    use sea_orm::sea_query::Expr;
    let txn = conn.begin().await?;
    let marked = token_usage_sync::Entity::update_many()
        .col_expr(
            token_usage_sync::Column::SourceUpdatedAt,
            Expr::value(force_reparse_marker()),
        )
        .exec(&txn)
        .await?
        .rows_affected;
    crate::db::service::app_metadata_service::upsert_value(&txn, schema_key, schema_version)
        .await?;
    txn.commit().await?;
    Ok(marked)
}

/// Accept a transcript that is gone for good: keep the recorded facts, advance
/// the stamp so no future pass revisits the conversation.
///
/// The counterpart to [`mark_stale_for_reparse`]. A source that reads as empty
/// is indistinguishable from one that will never read again, and this table
/// carries no attempt counter — a first miss and a thousandth look identical.
/// So "keep retrying" is not caution, it is an unbounded loop: every pass
/// re-walks the agent's whole transcript tree, fails the same way, and says so
/// again. Settling ends it.
///
/// Only `source_updated_at` moves. `turn_count`, `total_tokens` and `synced_at`
/// are left exactly as the last successful parse wrote them, because nothing
/// was re-derived — the numbers on screen are still that parse's numbers and
/// should not claim to be newer. The conversation comes back into scope only if
/// something moves its `updated_at` (a re-import, fresh activity) or a full
/// rebuild sweeps it up.
pub async fn settle_lost_source(
    conn: &DatabaseConnection,
    conversation_id: i32,
    source_updated_at: DateTime<Utc>,
) -> Result<(), DbError> {
    use sea_orm::sea_query::Expr;
    token_usage_sync::Entity::update_many()
        .col_expr(
            token_usage_sync::Column::SourceUpdatedAt,
            Expr::value(source_updated_at),
        )
        .filter(token_usage_sync::Column::ConversationId.eq(conversation_id))
        .exec(conn)
        .await?;
    Ok(())
}

// There is deliberately no `clear_all` here. A "rebuild everything" is a
// re-parse of every conversation (see `should_reparse` in
// `commands::token_usage`), not a wipe: swapping each conversation's rows
// inside its own transaction means the dashboard never reads a half-empty
// table, and a conversation whose transcript is momentarily unreachable keeps
// the numbers it already had instead of losing them for good.

#[derive(Debug, Clone, Default)]
pub struct SyncCounts {
    pub total_conversations: u64,
    pub synced_conversations: u64,
    pub stale_conversations: u64,
    pub fact_rows: u64,
    pub last_synced_at: Option<DateTime<Utc>>,
}

pub async fn sync_counts(conn: &DatabaseConnection) -> Result<SyncCounts, DbError> {
    let candidates = list_sync_candidates(conn).await?;
    let total = candidates.len() as u64;
    let stale = candidates.iter().filter(|c| c.is_stale()).count() as u64;
    let synced = candidates
        .iter()
        .filter(|c| c.synced_source_updated_at.is_some())
        .count() as u64;

    let fact_rows = token_usage_turn::Entity::find().count(conn).await?;

    let last_synced_at = token_usage_sync::Entity::find()
        .order_by_desc(token_usage_sync::Column::SyncedAt)
        .one(conn)
        .await?
        .map(|m| m.synced_at);

    Ok(SyncCounts {
        total_conversations: total,
        synced_conversations: synced,
        stale_conversations: stale,
        fact_rows,
        last_synced_at,
    })
}

#[derive(Debug, Clone, FromQueryResult)]
struct FacetFolderRow {
    folder_id: i32,
    tokens: Option<i64>,
}

#[derive(Debug, Clone, FromQueryResult)]
struct FacetAgentRow {
    agent_type: String,
    tokens: Option<i64>,
}

#[derive(Debug, Clone, FromQueryResult)]
struct FacetModelRow {
    model: Option<String>,
    tokens: Option<i64>,
}

/// Folder ids that carry recorded usage, paired with their folder rows.
/// Ordered by recorded tokens descending so the filter list leads with the
/// projects the user actually spends on.
pub async fn facet_folders(
    conn: &DatabaseConnection,
) -> Result<Vec<(folder::Model, i64)>, DbError> {
    let rows = base_select()
        .select_only()
        .column_as(conversation::Column::FolderId, "folder_id")
        .column_as(token_usage_turn::Column::TotalTokens.sum(), "tokens")
        .group_by(conversation::Column::FolderId)
        .into_model::<FacetFolderRow>()
        .all(conn)
        .await?;
    if rows.is_empty() {
        return Ok(Vec::new());
    }

    let ids: Vec<i32> = rows.iter().map(|r| r.folder_id).collect();
    let folders = folder::Entity::find()
        .filter(folder::Column::Id.is_in(ids))
        .all(conn)
        .await?;
    let by_id: HashMap<i32, folder::Model> = folders.into_iter().map(|f| (f.id, f)).collect();

    let mut out: Vec<(folder::Model, i64)> = rows
        .into_iter()
        .filter_map(|r| by_id.get(&r.folder_id).cloned().map(|f| (f, r.tokens.unwrap_or(0))))
        .collect();
    out.sort_by_key(|b| std::cmp::Reverse(b.1));
    Ok(out)
}

pub async fn facet_agents(conn: &DatabaseConnection) -> Result<Vec<String>, DbError> {
    let rows = base_select()
        .select_only()
        .column_as(conversation::Column::AgentType, "agent_type")
        .column_as(token_usage_turn::Column::TotalTokens.sum(), "tokens")
        .group_by(conversation::Column::AgentType)
        .into_model::<FacetAgentRow>()
        .all(conn)
        .await?;
    let mut rows = rows;
    rows.sort_by(|a, b| {
        b.tokens
            .unwrap_or(0)
            .cmp(&a.tokens.unwrap_or(0))
            .then_with(|| a.agent_type.cmp(&b.agent_type))
    });
    let mut agents: Vec<String> = rows.into_iter().map(|r| r.agent_type).collect();
    // The conversation count includes sessions without usage. Their agents
    // must remain filterable too, including custom agents and disabled ones.
    let historical: Vec<String> = conversation::Entity::find()
        .filter(conversation::Column::DeletedAt.is_null())
        .select_only()
        .column(conversation::Column::AgentType)
        .distinct()
        .order_by_asc(conversation::Column::AgentType)
        .into_tuple()
        .all(conn)
        .await?;
    for agent in historical {
        if !agents.contains(&agent) {
            agents.push(agent);
        }
    }
    Ok(agents)
}

pub async fn facet_models(conn: &DatabaseConnection) -> Result<Vec<String>, DbError> {
    let rows = base_select()
        .select_only()
        .column(token_usage_turn::Column::Model)
        .column_as(token_usage_turn::Column::TotalTokens.sum(), "tokens")
        .group_by(token_usage_turn::Column::Model)
        .into_model::<FacetModelRow>()
        .all(conn)
        .await?;
    let mut rows = rows;
    rows.sort_by_key(|b| std::cmp::Reverse(b.tokens.unwrap_or(0)));
    Ok(rows.into_iter().filter_map(|r| r.model).collect())
}

/// Earliest and latest recorded turn across all live conversations — the outer
/// bound the "all time" range preset resolves to.
pub async fn facet_extent(
    conn: &DatabaseConnection,
) -> Result<(Option<DateTime<Utc>>, Option<DateTime<Utc>>), DbError> {
    let earliest = base_select()
        .order_by_asc(token_usage_turn::Column::OccurredAt)
        .one(conn)
        .await?
        .map(|m| m.occurred_at);
    let latest = base_select()
        .order_by_desc(token_usage_turn::Column::OccurredAt)
        .one(conn)
        .await?
        .map(|m| m.occurred_at);
    Ok((earliest, latest))
}

/// Resolve display labels for a set of conversation ids (title + folder), used
/// to decorate the "biggest sessions" list without dragging those strings
/// through the fact query.
pub async fn conversation_labels(
    conn: &DatabaseConnection,
    ids: &[i32],
) -> Result<HashMap<i32, (Option<String>, String, Option<String>)>, DbError> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let convs = conversation::Entity::find()
        .filter(conversation::Column::Id.is_in(ids.to_vec()))
        .all(conn)
        .await?;
    let folder_ids: Vec<i32> = convs.iter().map(|c| c.folder_id).collect();
    let folders = folder::Entity::find()
        .filter(folder::Column::Id.is_in(folder_ids))
        .all(conn)
        .await?;
    let folder_labels: HashMap<i32, String> = folders
        .into_iter()
        .map(|f| (f.id, folder_display_label(&f)))
        .collect();

    Ok(convs
        .into_iter()
        .map(|c| {
            let folder_label = folder_labels.get(&c.folder_id).cloned();
            (c.id, (c.title, c.agent_type, folder_label))
        })
        .collect())
}

/// The name a folder shows under in the dashboard: its user alias when set,
/// otherwise its path-derived name. Matches the sidebar's precedence.
pub fn folder_display_label(f: &folder::Model) -> String {
    match f.alias.as_ref() {
        Some(alias) if !alias.trim().is_empty() => alias.clone(),
        _ => f.name.clone(),
    }
}

/// Every folder id whose `parent_id` is one of `ids` — the worktree children a
/// project-level filter should also count.
pub async fn expand_folder_ids(
    conn: &DatabaseConnection,
    ids: &[i32],
) -> Result<Vec<i32>, DbError> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let children: Vec<i32> = folder::Entity::find()
        .select_only()
        .column(folder::Column::Id)
        .filter(folder::Column::ParentId.is_in(ids.to_vec()))
        .into_tuple()
        .all(conn)
        .await?;
    let mut out: Vec<i32> = ids.to_vec();
    out.extend(children);
    out.sort_unstable();
    out.dedup();
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use crate::models::AgentType;

    fn at(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s)
            .expect("valid timestamp")
            .with_timezone(&Utc)
    }

    fn fact(key: &str, occurred: &str, input: i64, output: i64) -> UsageFact {
        UsageFact {
            turn_key: key.to_string(),
            occurred_at: at(occurred),
            model: Some("claude-opus-5".into()),
            input_tokens: input,
            output_tokens: output,
            cache_creation_tokens: 0,
            cache_read_tokens: 0,
            duration_ms: 100,
        }
    }

    #[tokio::test]
    async fn replace_is_idempotent_and_never_accumulates_duplicates() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/tu-a").await;
        let conv = seed_conversation(&db, folder, AgentType::ClaudeCode).await;

        let facts = vec![
            fact("t1", "2026-08-01T10:00:00Z", 100, 20),
            fact("t2", "2026-08-01T11:00:00Z", 200, 40),
        ];
        let (turns, tokens) =
            replace_conversation_facts(&db.conn, conv, at("2026-08-01T12:00:00Z"), &facts)
                .await
                .expect("first write");
        assert_eq!(turns, 2);
        assert_eq!(tokens, 360);

        // Re-syncing the same conversation replaces its rows rather than
        // appending — the fold would otherwise double-count every turn.
        replace_conversation_facts(&db.conn, conv, at("2026-08-01T12:00:00Z"), &facts)
            .await
            .expect("second write");
        let rows = fetch_facts(&db.conn, &FactQuery::default(), 1000)
            .await
            .expect("fetch");
        assert_eq!(rows.len(), 2);
        assert_eq!(rows.iter().map(|r| r.total_tokens).sum::<i64>(), 360);
    }

    #[tokio::test]
    async fn a_shrinking_reparse_drops_the_rows_that_went_away() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/tu-b").await;
        let conv = seed_conversation(&db, folder, AgentType::ClaudeCode).await;

        replace_conversation_facts(
            &db.conn,
            conv,
            at("2026-08-01T12:00:00Z"),
            &[
                fact("t1", "2026-08-01T10:00:00Z", 100, 0),
                fact("t2", "2026-08-01T11:00:00Z", 100, 0),
            ],
        )
        .await
        .expect("write");
        replace_conversation_facts(
            &db.conn,
            conv,
            at("2026-08-01T13:00:00Z"),
            &[fact("t1", "2026-08-01T10:00:00Z", 100, 0)],
        )
        .await
        .expect("rewrite");

        let rows = fetch_facts(&db.conn, &FactQuery::default(), 1000)
            .await
            .expect("fetch");
        assert_eq!(rows.len(), 1);
    }

    #[tokio::test]
    async fn writing_zero_facts_still_stamps_the_conversation_as_synced() {
        // Otherwise a conversation whose transcript has no usage would be
        // re-parsed on every single pass, forever.
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/tu-c").await;
        let conv = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        let updated_at = conversation::Entity::find_by_id(conv)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("row")
            .updated_at;

        replace_conversation_facts(&db.conn, conv, updated_at, &[])
            .await
            .expect("write");

        let candidates = list_sync_candidates(&db.conn).await.expect("candidates");
        assert_eq!(candidates.len(), 1);
        assert!(!candidates[0].is_stale());
    }

    #[tokio::test]
    async fn staleness_tracks_the_conversation_row_exactly() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/tu-d").await;
        let conv = seed_conversation(&db, folder, AgentType::ClaudeCode).await;

        // Never parsed ⇒ stale.
        let candidates = list_sync_candidates(&db.conn).await.expect("candidates");
        assert!(candidates[0].is_stale());
        let row_updated_at = candidates[0].updated_at;

        replace_conversation_facts(&db.conn, conv, row_updated_at, &[])
            .await
            .expect("write");
        assert!(!list_sync_candidates(&db.conn).await.expect("c")[0].is_stale());

        // Any movement of the row — forward OR backward — makes it stale again.
        crate::db::service::conversation_service::update_status(
            &db.conn,
            conv,
            conversation::ConversationStatus::Completed,
        )
        .await
        .expect("status");
        assert!(list_sync_candidates(&db.conn).await.expect("c")[0].is_stale());
    }

    #[tokio::test]
    async fn candidates_carry_the_turn_count_the_last_parse_wrote() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/tu-n").await;
        let conv = seed_conversation(&db, folder, AgentType::ClaudeCode).await;

        assert_eq!(
            list_sync_candidates(&db.conn).await.expect("c")[0].synced_turn_count,
            None
        );

        replace_conversation_facts(
            &db.conn,
            conv,
            at("2026-08-01T12:00:00Z"),
            &[
                fact("t1", "2026-08-01T10:00:00Z", 1, 0),
                fact("t2", "2026-08-01T11:00:00Z", 1, 0),
            ],
        )
        .await
        .expect("write");

        assert_eq!(
            list_sync_candidates(&db.conn).await.expect("c")[0].synced_turn_count,
            Some(2)
        );
    }

    #[tokio::test]
    async fn marking_stale_keeps_the_facts_and_the_turn_count() {
        // The import path's hook. Three things must survive a re-import:
        //  * the facts, so the dashboard doesn't blank between "this may have
        //    grown" and the fresh parse landing;
        //  * the turn count, which is what stops a subsequently-unreachable
        //    transcript from erasing those facts (see
        //    `parse_lost_a_readable_source`);
        //  * staleness itself, so the re-parse actually happens.
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/tu-o").await;
        let conv = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        let updated_at = conversation::Entity::find_by_id(conv)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("row")
            .updated_at;
        replace_conversation_facts(
            &db.conn,
            conv,
            updated_at,
            &[
                fact("t1", "2026-08-01T10:00:00Z", 100, 0),
                fact("t2", "2026-08-01T11:00:00Z", 50, 0),
            ],
        )
        .await
        .expect("write");
        assert!(!list_sync_candidates(&db.conn).await.expect("c")[0].is_stale());

        mark_stale_for_reparse(&db.conn, conv).await.expect("mark");

        let candidate = list_sync_candidates(&db.conn).await.expect("c")[0].clone();
        assert!(candidate.is_stale());
        // The regression this guards: deleting the stamp instead of marking it
        // would drop `synced_turn_count` to None, and the unreadable-source
        // guard would then let an empty parse wipe the retained facts.
        assert_eq!(candidate.synced_turn_count, Some(2));
        assert_eq!(
            fetch_facts(&db.conn, &FactQuery::default(), 1000)
                .await
                .expect("fetch")
                .len(),
            2
        );

        // Marking an unstamped conversation is a no-op, not an error.
        let other = seed_conversation(&db, folder, AgentType::Codex).await;
        mark_stale_for_reparse(&db.conn, other).await.expect("again");
    }

    #[tokio::test]
    async fn a_re_parse_after_marking_settles_back_to_current() {
        // The marker must not be sticky: once the fresh parse writes a real
        // `source_updated_at`, the conversation stops being re-read every pass.
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/tu-p").await;
        let conv = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        let updated_at = conversation::Entity::find_by_id(conv)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("row")
            .updated_at;
        replace_conversation_facts(
            &db.conn,
            conv,
            updated_at,
            &[fact("t1", "2026-08-01T10:00:00Z", 100, 0)],
        )
        .await
        .expect("write");
        mark_stale_for_reparse(&db.conn, conv).await.expect("mark");
        assert!(list_sync_candidates(&db.conn).await.expect("c")[0].is_stale());

        replace_conversation_facts(
            &db.conn,
            conv,
            updated_at,
            &[fact("t1", "2026-08-01T10:00:00Z", 140, 0)],
        )
        .await
        .expect("re-parse");

        assert!(!list_sync_candidates(&db.conn).await.expect("c")[0].is_stale());
    }

    #[tokio::test]
    async fn soft_deleted_conversations_vanish_from_every_read() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/tu-e").await;
        let conv = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        replace_conversation_facts(
            &db.conn,
            conv,
            at("2026-08-01T12:00:00Z"),
            &[fact("t1", "2026-08-01T10:00:00Z", 100, 0)],
        )
        .await
        .expect("write");
        assert_eq!(
            fetch_facts(&db.conn, &FactQuery::default(), 1000)
                .await
                .expect("fetch")
                .len(),
            1
        );

        crate::db::service::conversation_service::soft_delete(&db.conn, conv)
            .await
            .expect("delete");

        // No re-sync needed: the join filters on the live conversation row, so
        // the deletion takes effect immediately.
        assert!(fetch_facts(&db.conn, &FactQuery::default(), 1000)
            .await
            .expect("fetch")
            .is_empty());
        assert!(facet_folders(&db.conn).await.expect("facets").is_empty());
        assert!(list_sync_candidates(&db.conn)
            .await
            .expect("candidates")
            .is_empty());
    }

    #[tokio::test]
    async fn filters_narrow_by_time_folder_agent_and_model() {
        let db = fresh_in_memory_db().await;
        let folder_a = seed_folder(&db, "/tmp/tu-f1").await;
        let folder_b = seed_folder(&db, "/tmp/tu-f2").await;
        let conv_a = seed_conversation(&db, folder_a, AgentType::ClaudeCode).await;
        let conv_b = seed_conversation(&db, folder_b, AgentType::Codex).await;

        replace_conversation_facts(
            &db.conn,
            conv_a,
            at("2026-08-05T00:00:00Z"),
            &[
                fact("t1", "2026-08-01T10:00:00Z", 100, 0),
                fact("t2", "2026-08-03T10:00:00Z", 200, 0),
            ],
        )
        .await
        .expect("write a");
        let mut b = fact("t1", "2026-08-02T10:00:00Z", 500, 0);
        b.model = Some("gpt-5".into());
        replace_conversation_facts(&db.conn, conv_b, at("2026-08-05T00:00:00Z"), &[b])
            .await
            .expect("write b");

        let by_time = fetch_facts(
            &db.conn,
            &FactQuery {
                start: Some(at("2026-08-02T00:00:00Z")),
                end: Some(at("2026-08-03T00:00:00Z")),
                ..Default::default()
            },
            1000,
        )
        .await
        .expect("time");
        assert_eq!(by_time.len(), 1);
        assert_eq!(by_time[0].total_tokens, 500);

        let by_folder = fetch_facts(
            &db.conn,
            &FactQuery {
                folder_ids: Some(vec![folder_a]),
                ..Default::default()
            },
            1000,
        )
        .await
        .expect("folder");
        assert_eq!(by_folder.len(), 2);

        let by_agent = fetch_facts(
            &db.conn,
            &FactQuery {
                agent_types: Some(vec!["codex".into()]),
                ..Default::default()
            },
            1000,
        )
        .await
        .expect("agent");
        assert_eq!(by_agent.len(), 1);
        assert_eq!(by_agent[0].folder_id, folder_b);

        let by_model = fetch_facts(
            &db.conn,
            &FactQuery {
                models: Some(vec!["gpt-5".into()]),
                ..Default::default()
            },
            1000,
        )
        .await
        .expect("model");
        assert_eq!(by_model.len(), 1);
    }

    #[tokio::test]
    async fn an_explicitly_empty_selection_matches_nothing_without_hitting_the_db() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/tu-g").await;
        let conv = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        replace_conversation_facts(
            &db.conn,
            conv,
            at("2026-08-01T12:00:00Z"),
            &[fact("t1", "2026-08-01T10:00:00Z", 100, 0)],
        )
        .await
        .expect("write");

        let q = FactQuery {
            folder_ids: Some(vec![]),
            ..Default::default()
        };
        assert!(q.is_empty_selection());
        assert!(fetch_facts(&db.conn, &q, 1000)
            .await
            .expect("fetch")
            .is_empty());
    }

    #[tokio::test]
    async fn the_newest_rows_survive_the_scan_cap() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/tu-h").await;
        let conv = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        replace_conversation_facts(
            &db.conn,
            conv,
            at("2026-08-05T00:00:00Z"),
            &[
                fact("t1", "2026-08-01T10:00:00Z", 1, 0),
                fact("t2", "2026-08-02T10:00:00Z", 2, 0),
                fact("t3", "2026-08-03T10:00:00Z", 3, 0),
            ],
        )
        .await
        .expect("write");

        let capped = fetch_facts(&db.conn, &FactQuery::default(), 2)
            .await
            .expect("fetch");
        assert_eq!(capped.len(), 2);
        // Newest first: a truncated scan keeps the recent history, not the tail.
        assert_eq!(capped[0].occurred_at, at("2026-08-03T10:00:00Z"));
        assert_eq!(capped[1].occurred_at, at("2026-08-02T10:00:00Z"));
    }

    #[tokio::test]
    async fn agent_facets_include_sessions_without_usage_while_folders_and_models_require_data() {
        let db = fresh_in_memory_db().await;
        let folder_a = seed_folder(&db, "/tmp/tu-i1").await;
        // A folder with a conversation but no recorded usage must not appear.
        let folder_b = seed_folder(&db, "/tmp/tu-i2").await;
        let conv_a = seed_conversation(&db, folder_a, AgentType::ClaudeCode).await;
        let _conv_b = seed_conversation(&db, folder_b, AgentType::Codex).await;
        let _custom = seed_conversation(&db, folder_b, AgentType::Custom("claude-code-2")).await;
        let deleted = seed_conversation(&db, folder_b, AgentType::Custom("removed-agent")).await;
        crate::db::service::conversation_service::soft_delete(&db.conn, deleted)
            .await
            .unwrap();

        let mut untagged = fact("t2", "2026-08-02T10:00:00Z", 50, 0);
        untagged.model = None;
        replace_conversation_facts(
            &db.conn,
            conv_a,
            at("2026-08-05T00:00:00Z"),
            &[fact("t1", "2026-08-01T10:00:00Z", 100, 0), untagged],
        )
        .await
        .expect("write");

        let folders = facet_folders(&db.conn).await.expect("folders");
        assert_eq!(folders.len(), 1);
        assert_eq!(folders[0].0.id, folder_a);

        assert_eq!(
            facet_agents(&db.conn).await.expect("agents"),
            vec![
                "claude_code".to_string(),
                "codex".to_string(),
                "custom:claude-code-2".to_string()
            ]
        );
        // A NULL model is not offered as a filter option — there is nothing to
        // type into the query.
        assert_eq!(
            facet_models(&db.conn).await.expect("models"),
            vec!["claude-opus-5".to_string()]
        );

        let (start, end) = facet_extent(&db.conn).await.expect("extent");
        assert_eq!(start, Some(at("2026-08-01T10:00:00Z")));
        assert_eq!(end, Some(at("2026-08-02T10:00:00Z")));
    }

    #[tokio::test]
    async fn expanding_a_folder_id_includes_its_worktree_children() {
        let db = fresh_in_memory_db().await;
        let root = seed_folder(&db, "/tmp/tu-j").await;
        let child = seed_folder(&db, "/tmp/tu-j-wt").await;
        folder::Entity::update_many()
            .col_expr(
                folder::Column::ParentId,
                sea_orm::sea_query::Expr::value(root),
            )
            .filter(folder::Column::Id.eq(child))
            .exec(&db.conn)
            .await
            .expect("reparent");

        let expanded = expand_folder_ids(&db.conn, &[root]).await.expect("expand");
        assert_eq!(expanded, vec![root, child]);
        // A leaf expands to itself, not to its siblings.
        assert_eq!(
            expand_folder_ids(&db.conn, &[child]).await.expect("expand"),
            vec![child]
        );
    }

    #[tokio::test]
    async fn pruning_drops_facts_whose_conversation_is_gone_for_good() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/tu-k").await;
        let conv = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        replace_conversation_facts(
            &db.conn,
            conv,
            at("2026-08-01T12:00:00Z"),
            &[fact("t1", "2026-08-01T10:00:00Z", 100, 0)],
        )
        .await
        .expect("write");

        // A soft delete is NOT a prune target: the row still exists.
        crate::db::service::conversation_service::soft_delete(&db.conn, conv)
            .await
            .expect("soft delete");
        assert_eq!(prune_orphaned_facts(&db.conn).await.expect("prune"), 0);

        // A hard delete is.
        conversation::Entity::delete_by_id(conv)
            .exec(&db.conn)
            .await
            .expect("hard delete");
        assert_eq!(prune_orphaned_facts(&db.conn).await.expect("prune"), 1);
        assert_eq!(
            token_usage_turn::Entity::find()
                .count(&db.conn)
                .await
                .expect("count"),
            0
        );
        assert_eq!(prune_orphaned_facts(&db.conn).await.expect("prune"), 0);
    }

    #[tokio::test]
    async fn sync_counts_report_what_is_recorded_and_what_is_behind() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/tu-l").await;
        let conv = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        let updated_at = conversation::Entity::find_by_id(conv)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("row")
            .updated_at;

        let before = sync_counts(&db.conn).await.expect("counts");
        assert_eq!(before.total_conversations, 1);
        assert_eq!(before.synced_conversations, 0);
        assert_eq!(before.stale_conversations, 1);
        assert!(before.last_synced_at.is_none());

        replace_conversation_facts(
            &db.conn,
            conv,
            updated_at,
            &[fact("t1", "2026-08-01T10:00:00Z", 100, 0)],
        )
        .await
        .expect("write");

        let after = sync_counts(&db.conn).await.expect("counts");
        assert_eq!(after.fact_rows, 1);
        assert_eq!(after.synced_conversations, 1);
        assert_eq!(after.stale_conversations, 0);
        assert!(after.last_synced_at.is_some());
    }

    #[tokio::test]
    async fn folder_label_prefers_the_user_alias() {
        let db = fresh_in_memory_db().await;
        let id = seed_folder(&db, "/tmp/tu-m").await;
        let row = folder::Entity::find_by_id(id)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("row");
        let name = row.name.clone();
        assert_eq!(folder_display_label(&row), name);

        let mut aliased = row.clone();
        aliased.alias = Some("  ".into());
        // A whitespace-only alias is not a name.
        assert_eq!(folder_display_label(&aliased), name);

        aliased.alias = Some("Codeg".into());
        assert_eq!(folder_display_label(&aliased), "Codeg");
    }

    /// Pin a conversation's `updated_at` so the factless branch's activity
    /// window is deterministic (creation stamps it "now").
    async fn set_updated_at(db: &crate::db::AppDatabase, id: i32, when: DateTime<Utc>) {
        use sea_orm::{ActiveModelTrait, IntoActiveModel};
        let row = conversation::Entity::find_by_id(id)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("row");
        let mut active = row.into_active_model();
        active.updated_at = Set(when);
        active.update(&db.conn).await.expect("update");
    }

    #[tokio::test]
    async fn workspace_count_reconciles_with_the_session_list() {
        use sea_orm::{ActiveModelTrait, IntoActiveModel};

        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/tu-n").await;

        // A session with usage, and an empty one the fact table never sees.
        let with_facts = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        replace_conversation_facts(
            &db.conn,
            with_facts,
            at("2026-08-01T12:00:00Z"),
            &[fact("t1", "2026-08-01T10:00:00Z", 100, 20)],
        )
        .await
        .expect("write facts");
        let empty = seed_conversation(&db, folder, AgentType::Codex).await;
        set_updated_at(&db, empty, at("2026-07-10T09:00:00Z")).await;

        // A delegation child with usage: its tokens count, the session does
        // not — the sidebar list it reconciles against hides children.
        let child = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        let mut active = conversation::Entity::find_by_id(child)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("row")
            .into_active_model();
        active.parent_id = Set(Some(with_facts));
        active.kind = Set(conversation::ConversationKind::Delegate);
        active.update(&db.conn).await.expect("mark child");
        replace_conversation_facts(
            &db.conn,
            child,
            at("2026-08-01T12:00:00Z"),
            &[fact("t2", "2026-08-01T11:00:00Z", 50, 10)],
        )
        .await
        .expect("write child facts");

        // Unbounded window: the workspace list's two top-level sessions.
        let all = workspace_conversation_count(&db.conn, &FactQuery::default())
            .await
            .expect("count");
        assert_eq!(all, 2);

        // A window holding only the usage turn: the empty session's activity
        // stamp (July) is outside it.
        let august = FactQuery {
            start: Some(at("2026-08-01T00:00:00Z")),
            end: Some(at("2026-08-02T00:00:00Z")),
            ..Default::default()
        };
        assert_eq!(
            workspace_conversation_count(&db.conn, &august)
                .await
                .expect("count"),
            1
        );

        // A window holding only the empty session's activity.
        let july = FactQuery {
            start: Some(at("2026-07-01T00:00:00Z")),
            end: Some(at("2026-08-01T00:00:00Z")),
            ..Default::default()
        };
        assert_eq!(
            workspace_conversation_count(&db.conn, &july)
                .await
                .expect("count"),
            1
        );

        // A model filter can only speak for recorded usage, so the factless
        // branch drops out entirely.
        let by_model = FactQuery {
            models: Some(vec!["claude-opus-5".into()]),
            ..Default::default()
        };
        assert_eq!(
            workspace_conversation_count(&db.conn, &by_model)
                .await
                .expect("count"),
            1
        );
    }

    #[tokio::test]
    async fn session_owners_follow_the_sidebar_rules() {
        use sea_orm::{ActiveModelTrait, IntoActiveModel};

        let db = fresh_in_memory_db().await;
        let live = seed_folder(&db, "/tmp/tu-own-a").await;
        let gone = seed_folder(&db, "/tmp/tu-own-b").await;
        let edit = |id: i32| {
            let conn = db.conn.clone();
            async move {
                conversation::Entity::find_by_id(id)
                    .one(&conn)
                    .await
                    .expect("query")
                    .expect("row")
                    .into_active_model()
            }
        };

        let root = seed_conversation(&db, live, AgentType::ClaudeCode).await;
        let child = seed_conversation(&db, live, AgentType::Codex).await;
        let mut a = edit(child).await;
        a.parent_id = Set(Some(root));
        a.kind = Set(conversation::ConversationKind::Delegate);
        a.update(&db.conn).await.expect("child");

        // 父会话被删掉的子会话：侧栏里两个都看不到。
        let dead_root = seed_conversation(&db, live, AgentType::ClaudeCode).await;
        let orphan = seed_conversation(&db, live, AgentType::ClaudeCode).await;
        let mut a = edit(orphan).await;
        a.parent_id = Set(Some(dead_root));
        a.update(&db.conn).await.expect("orphan");
        let mut a = edit(dead_root).await;
        a.deleted_at = Set(Some(at("2026-08-01T00:00:00Z")));
        a.update(&db.conn).await.expect("delete root");

        let looped = seed_conversation(&db, live, AgentType::ClaudeCode).await;
        let mut a = edit(looped).await;
        a.kind = Set(conversation::ConversationKind::Loop);
        a.update(&db.conn).await.expect("loop");

        let in_gone = seed_conversation(&db, gone, AgentType::ClaudeCode).await;
        // 顶层会话的文件夹还在，子会话自己的文件夹移除了。
        let child_in_gone = seed_conversation(&db, gone, AgentType::ClaudeCode).await;
        let mut a = edit(child_in_gone).await;
        a.parent_id = Set(Some(root));
        a.kind = Set(conversation::ConversationKind::Delegate);
        a.update(&db.conn).await.expect("child in removed folder");
        // 种类是普通会话、标题是 Loop 节点对话的：侧栏把它收进 Loop。
        let loop_node = seed_conversation(&db, live, AgentType::ClaudeCode).await;
        let mut a = edit(loop_node).await;
        a.title = Set(Some(
            "你是 Loop v2 的独立节点对话。只完成下面这个节点".into(),
        ));
        a.update(&db.conn).await.expect("loop node");
        let mut f = folder::Entity::find_by_id(gone)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("row")
            .into_active_model();
        f.deleted_at = Set(Some(at("2026-08-01T00:00:00Z")));
        f.update(&db.conn).await.expect("remove folder");

        let owners = session_owners(
            &db.conn,
            &[
                root,
                child,
                orphan,
                looped,
                in_gone,
                child_in_gone,
                loop_node,
            ],
        )
        .await
        .expect("owners");
        let root_owner = UsageOwner::Session(SessionOwner {
            id: root,
            agent_type: "claude_code".into(),
            folder_id: live,
        });
        assert_eq!(owners[&root], root_owner);
        // 子会话归到顶层，带的是顶层的智能体。
        assert_eq!(owners[&child], root_owner);
        // 父会话删了：子会话跟着整条不算（#1284）。
        assert_eq!(owners[&orphan], UsageOwner::Excluded);
        assert_eq!(owners[&looped], UsageOwner::TokenOnly);
        assert_eq!(owners[&in_gone], UsageOwner::TokenOnly);
        assert_eq!(owners[&child_in_gone], UsageOwner::TokenOnly);
        assert_eq!(owners[&loop_node], UsageOwner::TokenOnly);
    }

    #[tokio::test]
    async fn workspace_count_ignores_soft_deleted_and_filters_by_agent() {
        use sea_orm::{ActiveModelTrait, IntoActiveModel};

        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/tu-o").await;

        let kept = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        replace_conversation_facts(
            &db.conn,
            kept,
            at("2026-08-01T12:00:00Z"),
            &[fact("t1", "2026-08-01T10:00:00Z", 100, 20)],
        )
        .await
        .expect("write facts");

        // Soft-deleted sessions keep their facts (tokens were spent) but are
        // not sessions the workspace shows.
        let deleted = seed_conversation(&db, folder, AgentType::Codex).await;
        let mut active = conversation::Entity::find_by_id(deleted)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("row")
            .into_active_model();
        active.deleted_at = Set(Some(at("2026-08-02T00:00:00Z")));
        active.update(&db.conn).await.expect("soft delete");

        assert_eq!(
            workspace_conversation_count(&db.conn, &FactQuery::default())
                .await
                .expect("count"),
            1
        );

        // Agent filter applies to both branches.
        let codex_only = FactQuery {
            agent_types: Some(vec!["codex".into()]),
            ..Default::default()
        };
        assert_eq!(
            workspace_conversation_count(&db.conn, &codex_only)
                .await
                .expect("count"),
            0
        );
    }
}
