//! 调度员（#1730）的 HTTP 接口，桌面端 `commands::dispatcher` 里 Tauri 命令的网页版。
//! 两边共用同一组 `_core` 函数。

use std::sync::Arc;

use axum::{extract::Extension, Json};

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::dispatcher::{
    create_dispatcher_conversation_core, get_dispatcher_current_conversation_core,
    list_dispatcher_conversations_core, CreateDispatcherConversationParams,
    DispatcherConversations, DispatcherCreatedConversation, DispatcherCurrentConversation,
};

pub async fn list_dispatcher_conversations(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<DispatcherConversations>, AppCommandError> {
    Ok(Json(
        list_dispatcher_conversations_core(&state.db, &state.data_dir).await?,
    ))
}

pub async fn get_dispatcher_current_conversation(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<DispatcherCurrentConversation>, AppCommandError> {
    Ok(Json(
        get_dispatcher_current_conversation_core(&state.db, &state.data_dir).await?,
    ))
}

pub async fn create_dispatcher_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CreateDispatcherConversationParams>,
) -> Result<Json<DispatcherCreatedConversation>, AppCommandError> {
    Ok(Json(
        create_dispatcher_conversation_core(&state.db, &state.data_dir, params).await?,
    ))
}
