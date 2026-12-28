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
pub struct ListDispatchBoardParams {
    /// 前端要显示的会话（没验收的）；正在跑、在等人的不点名也给。
    pub conversation_ids: Vec<i32>,
}

/// 调度员页上方「派出去的活」那一条的实时状态，见 `commands::dispatch_board`。只读。
pub async fn list_dispatch_board(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ListDispatchBoardParams>,
) -> Result<Json<crate::commands::dispatch_board::DispatchBoard>, AppCommandError> {
    crate::commands::dispatch_board::list_dispatch_board_core(
        &state.db,
        &state.connection_manager,
        &params.conversation_ids,
    )
    .await
    .map(Json)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveDispatchSessionParams {
    pub conversation_id: i32,
    /// 和这个会话算一件；没有是单独成一件。
    #[serde(default)]
    pub to_conversation_id: Option<i32>,
}

/// 把派出去的会话挪到别的事里，或者单独成一件。
pub async fn move_dispatch_session(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<MoveDispatchSessionParams>,
) -> Result<Json<()>, AppCommandError> {
    crate::commands::dispatch_matter::move_dispatch_session_core(
        &state.db.conn,
        params.conversation_id,
        params.to_conversation_id,
    )
    .await
    .map(Json)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameDispatchMatterParams {
    /// 那件事里的任意一个会话。
    pub conversation_id: i32,
    pub name: String,
}

/// 给会话所在的那件事改名。
pub async fn rename_dispatch_matter(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<RenameDispatchMatterParams>,
) -> Result<Json<()>, AppCommandError> {
    crate::commands::dispatch_matter::rename_dispatch_matter_core(
        &state.db.conn,
        params.conversation_id,
        &params.name,
    )
    .await
    .map(Json)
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

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListDispatchAnswersParams {
    pub conversation_id: i32,
}

/// 目标会话里调度员代答过的记录（#1730 第 6 行的「由调度员代答」标记用）。
pub async fn list_dispatch_answers(
    Json(params): Json<ListDispatchAnswersParams>,
) -> Json<Vec<crate::commands::dispatch_answer::AnswerRecord>> {
    Json(crate::commands::dispatch_answer::list_dispatch_answers_core(params.conversation_id))
}

/// 「允许调度员代答」开关和巡检三项（都有默认值）。
pub async fn get_dispatch_settings(
    Extension(state): Extension<Arc<AppState>>,
) -> Json<crate::commands::dispatch_answer::DispatchSettings> {
    Json(crate::commands::dispatch_answer::load_dispatch_settings(&state.db.conn).await)
}

#[derive(serde::Deserialize)]
pub struct SetDispatchSettingsParams {
    /// 只改给了的项（老客户端只发 `allow_answer`，巡检三项不变）。
    pub settings: crate::commands::dispatch_answer::DispatchSettingsPatch,
}

pub async fn set_dispatch_settings(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SetDispatchSettingsParams>,
) -> Result<Json<crate::commands::dispatch_answer::DispatchSettings>, AppCommandError> {
    let saved = crate::commands::dispatch_answer::set_dispatch_settings_core(
        &state.db.conn,
        &state.emitter,
        params.settings,
    )
    .await?;
    Ok(Json(saved))
}
