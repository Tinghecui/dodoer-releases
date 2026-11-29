//! Auto-resume (#1192) over HTTP: the same settings and wait commands the
//! desktop app registers in `commands::auto_resume`.

use std::sync::Arc;

use axum::{extract::Extension, Json};
use serde::Deserialize;

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::auto_resume::settings::{
    load_auto_resume_settings, set_auto_resume_settings_core, AutoResumeSettings,
};
use crate::auto_resume::AutoResumeUpdate;
use crate::commands::auto_resume::{auto_resume_cancel_core, auto_resume_pending_core};

#[derive(Deserialize)]
pub struct UpdateAutoResumeSettingsParams {
    pub settings: AutoResumeSettings,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoResumeCancelParams {
    pub connection_id: String,
}

pub async fn get_auto_resume_settings(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<AutoResumeSettings>, AppCommandError> {
    Ok(Json(load_auto_resume_settings(&state.db.conn).await?))
}

pub async fn update_auto_resume_settings(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<UpdateAutoResumeSettingsParams>,
) -> Result<Json<AutoResumeSettings>, AppCommandError> {
    let settings =
        set_auto_resume_settings_core(&state.db.conn, &state.emitter, params.settings).await?;
    Ok(Json(settings))
}

pub async fn auto_resume_cancel(
    Json(params): Json<AutoResumeCancelParams>,
) -> Result<Json<bool>, AppCommandError> {
    Ok(Json(auto_resume_cancel_core(&params.connection_id).await))
}

pub async fn auto_resume_pending() -> Result<Json<Vec<AutoResumeUpdate>>, AppCommandError> {
    Ok(Json(auto_resume_pending_core().await))
}
