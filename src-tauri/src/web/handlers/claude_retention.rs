//! Claude transcript retention notice over HTTP (server / web mode); see
//! `commands::claude_retention`.

use std::sync::Arc;

use axum::{extract::Extension, Json};

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::claude_retention::{
    claude_retention_keep_forever_core, claude_retention_status_core, ClaudeRetentionStatus,
};

pub async fn claude_retention_status(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<ClaudeRetentionStatus>, AppCommandError> {
    Ok(Json(claude_retention_status_core(&state.db.conn).await?))
}

/// Changes Claude's settings: sent only when the user presses the button.
pub async fn claude_retention_keep_forever(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<ClaudeRetentionStatus>, AppCommandError> {
    Ok(Json(
        claude_retention_keep_forever_core(&state.db.conn).await?,
    ))
}
