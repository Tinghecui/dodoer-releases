//! `POST /api/handoff`（#1982 第 6 行）：服务端原地换成新版本的程序，agent 进程不动，
//! 新程序把连接接回来。流程见 `crate::handoff::orchestrate`。
//!
//! 调用方是控制面（升级时），网页不调。要令牌（和别的 `/api` 一样经认证中间件）。
//! 换成功时这个请求不会有应答：进程已经换掉，连接随之断开，调用方看 `health` 的版本。
//! 返回的一定是错误：不支持、正在交接、预检不过、换失败（这时一切照旧）。

use std::sync::Arc;

use axum::{extract::Extension, Json};
use serde::Deserialize;

use crate::app_error::AppCommandError;
use crate::app_state::AppState;

#[derive(Debug, Default, Deserialize)]
pub struct HandoffParams {
    /// 等在跑的回合最多多少秒，到点取消；不给是 600，0 是不等。
    #[serde(default, alias = "deadlineSecs")]
    pub deadline_secs: Option<u64>,
}

impl HandoffParams {
    pub fn deadline(&self) -> std::time::Duration {
        self.deadline_secs
            .map(std::time::Duration::from_secs)
            .unwrap_or(std::time::Duration::from_secs(600))
    }
}

pub async fn handoff(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<HandoffParams>,
) -> Result<Json<()>, AppCommandError> {
    let exit_on_stdin_eof = std::env::var(crate::runtime_lock::EXIT_ON_STDIN_EOF_ENV).ok();
    if let Some(reason) = crate::handoff::unsupported_reason(exit_on_stdin_eof.as_deref()) {
        return Err(not_supported(reason));
    }
    crate::cowork::ensure_handoff_allowed()?;
    run(state, params.deadline()).await
}

fn not_supported(reason: &str) -> AppCommandError {
    AppCommandError::invalid_input(format!("handoff is not supported here: {reason}"))
}

#[cfg(target_os = "linux")]
async fn run(
    state: Arc<AppState>,
    deadline: std::time::Duration,
) -> Result<Json<()>, AppCommandError> {
    use crate::handoff::orchestrate::{hand_off, HandoffError, InPlaceExec, ServerHost};

    let replacement = InPlaceExec::from_startup().map_err(|e| not_supported(&e))?;
    let host = ServerHost { state };
    // 放进单独的任务：调用方中途断开（等回合最多要 10 分钟）也不会把交接拦腰截断。
    let err = tokio::spawn(async move { hand_off(&host, &replacement, deadline).await })
        .await
        .map_err(|e| AppCommandError::task_execution_failed(format!("handoff task: {e}")))?;
    tracing::warn!("[handoff] not done: {err}");
    Err(match err {
        HandoffError::NotSupported(reason) => not_supported(&reason),
        HandoffError::AlreadyRunning => AppCommandError::already_exists(err.to_string()),
        HandoffError::Preflight(detail) => {
            AppCommandError::external_command("handoff preflight failed", detail)
        }
        HandoffError::Failed(detail) => {
            AppCommandError::task_execution_failed(format!("handoff failed: {detail}"))
        }
    })
}

/// `unsupported_reason` 在这些平台上一定回「不支持」，走不到这里。
#[cfg(not(target_os = "linux"))]
async fn run(
    _state: Arc<AppState>,
    _deadline: std::time::Duration,
) -> Result<Json<()>, AppCommandError> {
    Err(not_supported("only the Linux codeg-server can hand off"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_deadline_defaults_to_ten_minutes_and_zero_means_no_wait() {
        let parse = |body: &str| serde_json::from_str::<HandoffParams>(body).unwrap();
        assert_eq!(parse("{}").deadline().as_secs(), 600);
        assert_eq!(parse(r#"{"deadline_secs":0}"#).deadline().as_secs(), 0);
        assert_eq!(parse(r#"{"deadline_secs":90}"#).deadline().as_secs(), 90);
        assert_eq!(parse(r#"{"deadlineSecs":30}"#).deadline().as_secs(), 30);
    }
}
