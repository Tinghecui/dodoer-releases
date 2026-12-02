//! 头脑风暴（#2067）的 HTTP 接口，桌面端 `commands::brainstorm` 里 Tauri 命令的网页版。
//! 两边共用同一组 `_core` 函数。

use std::sync::Arc;

use axum::{extract::Extension, Json};

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::brainstorm::{
    create_brainstorm_session_core, list_brainstorm_sessions_core,
    start_brainstorm_discussion_core, BrainstormCreatedSession, BrainstormDiscussionStart,
    BrainstormSessions, CreateBrainstormSessionParams, StartBrainstormDiscussionParams,
};

pub async fn list_brainstorm_sessions(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<BrainstormSessions>, AppCommandError> {
    Ok(Json(
        list_brainstorm_sessions_core(&state.db, &state.data_dir).await?,
    ))
}

pub async fn create_brainstorm_session(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CreateBrainstormSessionParams>,
) -> Result<Json<BrainstormCreatedSession>, AppCommandError> {
    Ok(Json(
        create_brainstorm_session_core(&state.db, &state.data_dir, params).await?,
    ))
}

pub async fn start_brainstorm_discussion(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<StartBrainstormDiscussionParams>,
) -> Result<Json<BrainstormDiscussionStart>, AppCommandError> {
    Ok(Json(
        start_brainstorm_discussion_core(&state.db, params).await?,
    ))
}
