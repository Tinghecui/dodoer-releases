//! 用户排队消息（#2745）的 HTTP 接口，桌面端 `commands::message_queue` 里 Tauri
//! 命令的网页版。两边共用同一组 `_core` 函数。

use std::sync::Arc;

use axum::{extract::Extension, Json};
use serde::Deserialize;

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::message_queue::{
    begin_message_queue_edit_core, delete_message_queue_item_core, enqueue_message_core,
    finish_message_queue_edit_core, list_message_queue_core, reorder_message_queue_core,
    retry_message_queue_item_core, BeginMessageEditParams, EnqueueMessageParams,
    FinishMessageEditParams, FinishedMessageEdit, MessageEdit, QueuedUserMessage,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListMessageQueueParams {
    pub conversation_id: i32,
}

/// 一个会话排队中、正在发、失败的条目，按顺序。
pub async fn list_message_queue(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ListMessageQueueParams>,
) -> Result<Json<Vec<QueuedUserMessage>>, AppCommandError> {
    Ok(Json(
        list_message_queue_core(&state.db.conn, params.conversation_id).await?,
    ))
}

/// 入队；同一个 id 已经有了就返回现有那条。
pub async fn enqueue_message_queue_item(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<EnqueueMessageParams>,
) -> Result<Json<QueuedUserMessage>, AppCommandError> {
    Ok(Json(
        enqueue_message_core(
            &state.db.conn,
            &state.emitter,
            &crate::paths::codeg_uploads_root(),
            params,
        )
        .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageQueueItemParams {
    pub id: String,
}

/// 删除一条排队中或失败的消息；正在发、已发、不认识的返回 `false`。
pub async fn delete_message_queue_item(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<MessageQueueItemParams>,
) -> Result<Json<bool>, AppCommandError> {
    Ok(Json(
        delete_message_queue_item_core(
            &state.db.conn,
            &state.emitter,
            &crate::paths::codeg_uploads_root(),
            &params.id,
        )
        .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReorderMessageQueueParams {
    pub conversation_id: i32,
    pub ids: Vec<String>,
}

/// 按给的顺序重排一个会话的队列，返回排好的队列。
pub async fn reorder_message_queue(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ReorderMessageQueueParams>,
) -> Result<Json<Vec<QueuedUserMessage>>, AppCommandError> {
    Ok(Json(
        reorder_message_queue_core(
            &state.db.conn,
            &state.emitter,
            params.conversation_id,
            params.ids,
        )
        .await?,
    ))
}

/// 失败的那条改回排队中；不是失败状态的返回 `false`。
pub async fn retry_message_queue_item(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<MessageQueueItemParams>,
) -> Result<Json<bool>, AppCommandError> {
    Ok(Json(
        retry_message_queue_item_core(&state.db.conn, &state.emitter, &params.id).await?,
    ))
}

/// 开始编辑：那条留在队列里先不发；正在发、已发、不认识的返回 `null`。
pub async fn begin_message_queue_edit(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<BeginMessageEditParams>,
) -> Result<Json<Option<MessageEdit>>, AppCommandError> {
    Ok(Json(
        begin_message_queue_edit_core(&state.db.conn, &state.emitter, params).await?,
    ))
}

/// 结束编辑：保存、取消或者走开。
pub async fn finish_message_queue_edit(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<FinishMessageEditParams>,
) -> Result<Json<FinishedMessageEdit>, AppCommandError> {
    Ok(Json(
        finish_message_queue_edit_core(
            &state.db.conn,
            &state.emitter,
            &crate::paths::codeg_uploads_root(),
            params,
        )
        .await?,
    ))
}
