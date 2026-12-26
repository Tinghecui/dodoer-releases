//! Claude Code's settings page over HTTP (server / web mode); see
//! `commands::claude_settings`.

use std::sync::Arc;

use axum::{extract::Extension, Json};
use serde::Deserialize;

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::claude_settings::{
    claude_settings_save_and_refresh, claude_settings_view_core, ClaudeSettingsSave,
    ClaudeSettingsSaved, ClaudeSettingsView,
};
use crate::models::agent::AgentType;

pub async fn claude_settings_view(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<ClaudeSettingsView>, AppCommandError> {
    Ok(Json(claude_settings_view_core(&state.db).await?))
}

#[derive(Deserialize)]
pub struct ClaudeSettingsSaveParams {
    pub save: ClaudeSettingsSave,
}

pub async fn claude_settings_save(
    Extension(state): Extension<Arc<AppState>>,
    Json(ClaudeSettingsSaveParams { mut save }): Json<ClaudeSettingsSaveParams>,
) -> Result<Json<ClaudeSettingsSaved>, AppCommandError> {
    // Behind the portal the config text comes back with its secrets masked,
    // and CoTeam's account is not replaced by a bound provider.
    crate::cowork::restore_agent_write(
        &state.db,
        AgentType::ClaudeCode,
        save.model_provider_id,
        crate::cowork::AgentWrite {
            config_json: Some(&mut save.config_json),
            ..Default::default()
        },
    )
    .await?;
    Ok(Json(
        claude_settings_save_and_refresh(
            save,
            &state.db,
            &state.connection_manager,
            &state.data_dir,
            &state.emitter,
        )
        .await?,
    ))
}
