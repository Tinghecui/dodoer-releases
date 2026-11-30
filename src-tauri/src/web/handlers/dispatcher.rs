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

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListDispatchQueueParams {
    pub conversation_id: i32,
}

/// 目标会话里调度员排着、还没发的消息（#1730 第 6 行的排队提示用）。
pub async fn list_dispatch_queue(
    Json(params): Json<ListDispatchQueueParams>,
) -> Json<Vec<crate::commands::dispatch_send::QueuedMessage>> {
    Json(crate::commands::dispatch_send::list_dispatch_queue_core(
        params.conversation_id,
    ))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelDispatchQueueItemParams {
    pub queue_id: String,
}

/// 取消一条还没发的排队消息；已经发出或不认识的返回 `false`。
pub async fn cancel_dispatch_queue_item(
    Json(params): Json<CancelDispatchQueueItemParams>,
) -> Json<bool> {
    Json(crate::commands::dispatch_send::cancel_dispatch_queue_item_core(&params.queue_id))
}
