use std::collections::HashMap;

use chrono::Utc;
use sea_orm::sea_query::Expr;
use sea_orm::DatabaseConnection;
use sea_orm::{
    ActiveModelTrait, ActiveValue::NotSet, ColumnTrait, ConnectionTrait, DbBackend, EntityTrait,
    IntoActiveModel, QueryFilter, QueryOrder, Set, Statement,
};

use crate::db::entities::agent_setting;
use crate::db::error::DbError;
use crate::models::agent::AgentType;
use crate::parsers::{AgentEnv, AgentEnvs};

#[derive(Debug, Clone)]
pub struct AgentDefaultInput {
    pub agent_type: AgentType,
    pub registry_id: String,
    pub default_sort_order: i32,
}

#[derive(Debug, Clone)]
pub struct AgentSettingsUpdate {
    pub enabled: bool,
    pub env_json: Option<String>,
    pub model_provider_id: Option<i32>,
}

fn default_enabled(agent_type: AgentType) -> bool {
    matches!(
        agent_type,
        AgentType::ClaudeCode
            | AgentType::Codex
            | AgentType::Gemini
            | AgentType::OpenCode
            | AgentType::OpenClaw
            | AgentType::Cline
            | AgentType::Hermes
            | AgentType::CodeBuddy
            | AgentType::KimiCode
            | AgentType::Pi
            | AgentType::Grok
            | AgentType::Cursor
            | AgentType::DeepSeek
            | AgentType::Qoder
            | AgentType::Antigravity
            | AgentType::Kiro
            | AgentType::ZCode
            | AgentType::Trae
            | AgentType::CommandCode
            | AgentType::MiniMaxCode
            // A user who just registered a custom agent wants to use it.
            | AgentType::Custom(_)
    )
}

pub async fn ensure_defaults(
    conn: &DatabaseConnection,
    defaults: &[AgentDefaultInput],
) -> Result<(), DbError> {
    for default in defaults {
        let agent_type = serde_json::to_string(&default.agent_type)
            .map_err(|e| DbError::Migration(format!("agent_type serialize failed: {e}")))?;
        let existing = agent_setting::Entity::find()
            .filter(agent_setting::Column::AgentType.eq(agent_type.clone()))
            .one(conn)
            .await?;

        if let Some(model) = existing {
            if model.registry_id != default.registry_id {
                let mut active = model.into_active_model();
                active.registry_id = Set(default.registry_id.clone());
                active.updated_at = Set(Utc::now());
                active.update(conn).await?;
            }
            continue;
        }

        let now = Utc::now();
        let active = agent_setting::ActiveModel {
            id: NotSet,
            agent_type: Set(agent_type),
            registry_id: Set(default.registry_id.clone()),
            enabled: Set(default_enabled(default.agent_type)),
            sort_order: Set(default.default_sort_order),
            installed_version: Set(None),
            env_json: Set(None),
            model_provider_id: Set(None),
            created_at: Set(now),
            updated_at: Set(now),
        };
        match active.insert(conn).await {
            Ok(_) => {}
            Err(e) if e.to_string().contains("UNIQUE constraint failed") => {
                // Another concurrent call already inserted this row — safe to ignore.
                continue;
            }
            Err(e) => return Err(e.into()),
        }
    }

    Ok(())
}

/// Cowork fork: move the rows that still sit at `parked` back to their
/// default position from `defaults`. Returns how many rows moved.
///
/// The single-agent entry points (env / preference saves, installs) used to
/// create a missing row at `parked` (`i32::MAX / 2`), which kept a built-in
/// configured before the list first ran — Claude Code, in a fresh Cowork
/// workspace — last in the picker. Only a row holding exactly `parked` moves:
/// [`reorder`] writes list indexes, so a row the user dragged never holds it.
/// No schema migration on purpose: an older codeg must still open the
/// database after a rollback (Cowork keeps that path open, see COWORK.md).
pub async fn unpark_sort_orders(
    conn: &DatabaseConnection,
    parked: i32,
    defaults: &[AgentDefaultInput],
) -> Result<u64, DbError> {
    let rows = agent_setting::Entity::find()
        .filter(agent_setting::Column::SortOrder.eq(parked))
        .all(conn)
        .await?;
    let mut moved = 0;
    for row in rows {
        let Some(default) = defaults.iter().find(|d| {
            d.default_sort_order != parked
                && serde_json::to_string(&d.agent_type).ok().as_deref()
                    == Some(row.agent_type.as_str())
        }) else {
            continue;
        };
        let mut active = row.into_active_model();
        active.sort_order = Set(default.default_sort_order);
        active.updated_at = Set(Utc::now());
        active.update(conn).await?;
        moved += 1;
    }
    Ok(moved)
}

pub async fn list(conn: &DatabaseConnection) -> Result<Vec<agent_setting::Model>, DbError> {
    let rows = agent_setting::Entity::find()
        .order_by_asc(agent_setting::Column::SortOrder)
        .all(conn)
        .await?;
    Ok(rows)
}

pub async fn list_map_by_agent_type(
    conn: &DatabaseConnection,
) -> Result<HashMap<AgentType, agent_setting::Model>, DbError> {
    let rows = list(conn).await?;
    let mut map = HashMap::new();
    for row in rows {
        if let Ok(agent_type) = serde_json::from_str::<AgentType>(&row.agent_type) {
            map.insert(agent_type, row);
        }
    }
    Ok(map)
}

pub async fn get_by_agent_type(
    conn: &DatabaseConnection,
    agent_type: AgentType,
) -> Result<Option<agent_setting::Model>, DbError> {
    let agent_type_str = serde_json::to_string(&agent_type)
        .map_err(|e| DbError::Migration(format!("agent_type serialize failed: {e}")))?;
    let model = agent_setting::Entity::find()
        .filter(agent_setting::Column::AgentType.eq(agent_type_str))
        .one(conn)
        .await?;
    Ok(model)
}

/// The environment `agent_type` is launched with, from its saved `env_json` —
/// what a history parser needs to look where the agent actually writes (see
/// [`AgentEnv`]).
///
/// Only `env_json`: the launch also folds in the agent's own config file and
/// provider credentials (`commands::acp::build_session_runtime_env`), but
/// those carry API settings rather than a relocated home, and reading them on
/// every history read would mean reading credential files.
///
/// A settings read that fails costs only the overrides: the caller still gets
/// codeg's own environment, which is where every history read looked before
/// the settings were consulted at all.
pub async fn load_agent_env(conn: &DatabaseConnection, agent_type: AgentType) -> AgentEnv {
    match get_by_agent_type(conn, agent_type).await {
        Ok(row) => AgentEnv::from_env_json(row.as_ref().and_then(|m| m.env_json.as_deref())),
        Err(error) => {
            tracing::warn!(
                %agent_type,
                %error,
                "agent env: settings read failed; reading history with codeg's own environment"
            );
            AgentEnv::inherited()
        }
    }
}

/// [`load_agent_env`] for every agent at once, for a caller reading several
/// agents' histories in one pass.
pub async fn load_agent_envs(conn: &DatabaseConnection) -> AgentEnvs {
    let mut envs = AgentEnvs::default();
    match list_map_by_agent_type(conn).await {
        Ok(rows) => {
            for (agent_type, row) in rows {
                envs.insert(agent_type, AgentEnv::from_env_json(row.env_json.as_deref()));
            }
        }
        Err(error) => tracing::warn!(
            %error,
            "agent env: settings read failed; reading history with codeg's own environment"
        ),
    }
    envs
}

pub async fn update(
    conn: &DatabaseConnection,
    agent_type: AgentType,
    patch: AgentSettingsUpdate,
) -> Result<(), DbError> {
    let agent_type_str = serde_json::to_string(&agent_type)
        .map_err(|e| DbError::Migration(format!("agent_type serialize failed: {e}")))?;
    let model = agent_setting::Entity::find()
        .filter(agent_setting::Column::AgentType.eq(agent_type_str.clone()))
        .one(conn)
        .await?
        .ok_or_else(|| DbError::NotFound(format!("agent setting not found: {agent_type_str}")))?;

    let mut active = model.into_active_model();
    active.enabled = Set(patch.enabled);
    active.env_json = Set(patch.env_json);
    active.model_provider_id = Set(patch.model_provider_id);
    active.updated_at = Set(Utc::now());
    active.update(conn).await?;
    Ok(())
}

/// Write `patch` only while the row is still `expected`, in one statement: a
/// save made meanwhile is never undone. Returns whether it was written.
pub async fn update_if_unchanged(
    conn: &DatabaseConnection,
    _agent_type: AgentType,
    expected: &agent_setting::Model,
    patch: AgentSettingsUpdate,
) -> Result<bool, DbError> {
    use agent_setting::Column;
    let env_matches = match &expected.env_json {
        Some(env) => Column::EnvJson.eq(env.clone()),
        None => Column::EnvJson.is_null(),
    };
    let provider_matches = match expected.model_provider_id {
        Some(id) => Column::ModelProviderId.eq(id),
        None => Column::ModelProviderId.is_null(),
    };
    let rows = agent_setting::Entity::update_many()
        .col_expr(Column::Enabled, Expr::value(patch.enabled))
        .col_expr(Column::EnvJson, Expr::value(patch.env_json))
        .col_expr(
            Column::ModelProviderId,
            Expr::value(patch.model_provider_id),
        )
        .col_expr(Column::UpdatedAt, Expr::value(Utc::now()))
        .filter(Column::Id.eq(expected.id))
        .filter(Column::Enabled.eq(expected.enabled))
        .filter(env_matches)
        .filter(provider_matches)
        .exec(conn)
        .await?
        .rows_affected;
    Ok(rows > 0)
}

/// Update the enabled flag and env alone, in one statement that leaves the
/// model provider column out — a binding made meanwhile is never undone.
pub async fn update_preferences(
    conn: &DatabaseConnection,
    agent_type: AgentType,
    enabled: bool,
    env_json: Option<String>,
) -> Result<(), DbError> {
    let agent_type_str = serde_json::to_string(&agent_type)
        .map_err(|e| DbError::Migration(format!("agent_type serialize failed: {e}")))?;
    let updated = agent_setting::Entity::update_many()
        .col_expr(agent_setting::Column::Enabled, Expr::value(enabled))
        .col_expr(agent_setting::Column::EnvJson, Expr::value(env_json))
        .col_expr(agent_setting::Column::UpdatedAt, Expr::value(Utc::now()))
        .filter(agent_setting::Column::AgentType.eq(agent_type_str.clone()))
        .exec(conn)
        .await?;
    if updated.rows_affected == 0 {
        return Err(DbError::NotFound(format!(
            "agent setting not found: {agent_type_str}"
        )));
    }
    Ok(())
}

pub async fn set_installed_version(
    conn: &DatabaseConnection,
    agent_type: AgentType,
    installed_version: Option<String>,
) -> Result<(), DbError> {
    let agent_type_str = serde_json::to_string(&agent_type)
        .map_err(|e| DbError::Migration(format!("agent_type serialize failed: {e}")))?;
    if let Some(model) = agent_setting::Entity::find()
        .filter(agent_setting::Column::AgentType.eq(agent_type_str))
        .one(conn)
        .await?
    {
        let mut active = model.into_active_model();
        active.installed_version = Set(installed_version);
        active.updated_at = Set(Utc::now());
        active.update(conn).await?;
    }
    Ok(())
}

pub async fn reorder(conn: &DatabaseConnection, agent_types: &[AgentType]) -> Result<(), DbError> {
    if agent_types.is_empty() {
        return Ok(());
    }

    match reorder_once(conn, agent_types).await {
        Ok(()) => Ok(()),
        Err(err) if is_sqlite_full_error(&err) => {
            // Try truncating WAL once to reclaim space and retry.
            conn.execute(Statement::from_string(
                DbBackend::Sqlite,
                "PRAGMA wal_checkpoint(TRUNCATE);".to_owned(),
            ))
            .await?;
            reorder_once(conn, agent_types).await
        }
        Err(err) => Err(err),
    }
}

async fn reorder_once(conn: &DatabaseConnection, agent_types: &[AgentType]) -> Result<(), DbError> {
    let now = Utc::now();
    for (index, agent_type) in agent_types.iter().enumerate() {
        let agent_type_str = serde_json::to_string(agent_type)
            .map_err(|e| DbError::Migration(format!("agent_type serialize failed: {e}")))?;

        if let Some(model) = agent_setting::Entity::find()
            .filter(agent_setting::Column::AgentType.eq(agent_type_str))
            .one(conn)
            .await?
        {
            // Skip unchanged rows to reduce write pressure when repeatedly dragging.
            if model.sort_order == index as i32 {
                continue;
            }
            let mut active = model.into_active_model();
            active.sort_order = Set(index as i32);
            active.updated_at = Set(now);
            active.update(conn).await?;
        }
    }
    Ok(())
}

pub async fn find_by_model_provider_id(
    conn: &DatabaseConnection,
    model_provider_id: i32,
) -> Result<Vec<agent_setting::Model>, DbError> {
    let rows = agent_setting::Entity::find()
        .filter(agent_setting::Column::ModelProviderId.eq(Some(model_provider_id)))
        .all(conn)
        .await?;
    Ok(rows)
}

fn is_sqlite_full_error(err: &DbError) -> bool {
    let message = err.to_string();
    message.contains("database or disk is full") || message.contains("(code: 13)")
}

#[cfg(test)]
mod tests {
    use super::*;

    // Every built-in starts enabled. The match above has no catch-all arm for
    // "the rest", so a newly added agent missing from it silently ships
    // disabled — which is how Kiro would have arrived.
    #[test]
    fn every_builtin_defaults_to_enabled() {
        for agent in crate::models::agent::BUILTIN_AGENT_TYPES {
            assert!(default_enabled(*agent), "{agent:?} defaults to disabled");
        }
    }

    fn default_input(agent_type: AgentType, sort_order: i32) -> AgentDefaultInput {
        AgentDefaultInput {
            agent_type,
            registry_id: format!("{agent_type:?}"),
            default_sort_order: sort_order,
        }
    }

    async fn sort_order_of(conn: &DatabaseConnection, agent_type: AgentType) -> i32 {
        get_by_agent_type(conn, agent_type)
            .await
            .unwrap()
            .expect("row exists")
            .sort_order
    }

    // Cowork fork (AI QA #129): a built-in row parked at i32::MAX / 2 by a
    // single-agent save goes back to its built-in slot; a dragged row and a
    // custom agent's row (whose default IS the parking value) stay put.
    #[tokio::test]
    async fn unpark_moves_only_rows_still_at_the_parking_value() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let parked = i32::MAX / 2;
        ensure_defaults(
            &db.conn,
            &[
                default_input(AgentType::ClaudeCode, parked),
                default_input(AgentType::Codex, 1),
                default_input(AgentType::Custom("acme"), parked),
            ],
        )
        .await
        .unwrap();
        reorder(&db.conn, &[AgentType::Codex]).await.unwrap();
        assert_eq!(sort_order_of(&db.conn, AgentType::Codex).await, 0);

        let defaults = [
            default_input(AgentType::ClaudeCode, 0),
            default_input(AgentType::Codex, 1),
            default_input(AgentType::Custom("acme"), parked),
        ];
        let moved = unpark_sort_orders(&db.conn, parked, &defaults)
            .await
            .unwrap();
        assert_eq!(moved, 1);
        assert_eq!(sort_order_of(&db.conn, AgentType::ClaudeCode).await, 0);
        // Dragged: the user's order wins over the built-in default.
        assert_eq!(sort_order_of(&db.conn, AgentType::Codex).await, 0);
        assert_eq!(
            sort_order_of(&db.conn, AgentType::Custom("acme")).await,
            parked
        );
        // Idempotent.
        assert_eq!(
            unpark_sort_orders(&db.conn, parked, &defaults)
                .await
                .unwrap(),
            0
        );
    }
}
