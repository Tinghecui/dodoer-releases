//! Cowork fork：设置页里登录、换账户、退出 ccr 的五个接口（`acp::ccr_login`）。
//!
//! 和别的 `/api` 接口一样在访问令牌和 Origin 检查后面。授权码只在请求体里；
//! 应答是固定结构，不带子进程的输出，所以这里没有会把它带出去的报错路径。

use std::sync::Arc;

use axum::extract::rejection::JsonRejection;
use axum::{Extension, Json};
use serde::Deserialize;

use crate::acp::ccr_login::{self, CancelTarget, CcrAccount, CcrConfirmed, CcrLoginReply};
use crate::app_error::AppCommandError;
use crate::app_state::AppState;

pub async fn ccr_account_status() -> Json<CcrAccount> {
    Json(ccr_login::status_core().await)
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CcrSessionsParams {
    /// 用户已经确认断开空闲的 Claude 会话。
    pub disconnect_idle: bool,
    /// 用户在名单里看到了「在等自动续跑」的会话，确认断开它们。
    pub disconnect_resuming: bool,
    /// 开始登录时：页面给这一次起的编号（取消自己这一次时带同一个）。
    pub attempt: Option<String>,
}

impl CcrSessionsParams {
    fn confirmed(&self) -> CcrConfirmed {
        CcrConfirmed {
            idle: self.disconnect_idle,
            resuming: self.disconnect_resuming,
        }
    }
}

pub async fn ccr_login_start(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CcrSessionsParams>,
) -> Json<CcrLoginReply> {
    Json(
        ccr_login::start_core(
            &state.connection_manager,
            &state.db.conn,
            params.confirmed(),
            params.attempt.as_deref(),
        )
        .await,
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CcrLoginFinishParams {
    pub handle: String,
    pub code: String,
    /// 等授权码期间又开了空闲的 Claude 会话：用户已经确认断开它们。
    #[serde(default)]
    pub disconnect_idle: bool,
    /// 同上，在等自动续跑的。
    #[serde(default)]
    pub disconnect_resuming: bool,
}

pub async fn ccr_login_finish(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CcrLoginFinishParams>,
) -> Json<CcrLoginReply> {
    Json(
        ccr_login::finish_core(
            &state.connection_manager,
            &state.db.conn,
            &params.handle,
            &params.code,
            CcrConfirmed {
                idle: params.disconnect_idle,
                resuming: params.disconnect_resuming,
            },
        )
        .await,
    )
}

/// 取消哪一次，三个字段恰好给一个：
///
/// - `handle`：等着授权码的那一次的句柄；
/// - `attempt`：页面开始登录时带的编号，只取消自己开的那一次（还没给出链接的也行）；
/// - `current: true`：现在这一次，别的窗口开的也行（用户点了「取消那一次」）。
///
/// 别的形状一律 400，什么都不取消：没有请求体、缺字段、键名写错、多给了一个、类型不对。
/// 按键名自己取，不用带默认值的结构：那样写错的键名会被悄悄当成没给。
pub async fn ccr_login_cancel(
    body: Result<Json<serde_json::Map<String, serde_json::Value>>, JsonRejection>,
) -> Result<Json<CcrLoginReply>, AppCommandError> {
    let unclear = || AppCommandError::invalid_input(ccr_login::CANCEL_WHICH);
    let Json(fields) = body.map_err(|_| unclear())?;
    let text = |key: &str| fields.get(key).and_then(|value| value.as_str());
    let target = CancelTarget::from_fields(
        text("handle"),
        text("attempt"),
        fields.get("current").and_then(|value| value.as_bool()),
    )
    .filter(|_| fields.len() == 1)
    .ok_or_else(unclear)?;
    Ok(Json(ccr_login::cancel_core(target).await))
}

pub async fn ccr_sign_out(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CcrSessionsParams>,
) -> Json<CcrLoginReply> {
    Json(
        ccr_login::sign_out_core(
            &state.connection_manager,
            &state.db.conn,
            params.confirmed(),
        )
        .await,
    )
}
