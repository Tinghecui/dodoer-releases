//! 智能体在一次命令行运行里提前退出时，回给调用方的错误。
//!
//! 智能体要求先登录时（连接上报的错误码是 `agent_auth_required`），启动的回答
//! 和运行的结果都用这个错误码，并告诉人先登录，而不是笼统的「智能体退出了」或
//! 「运行已停止」。只看连接上报的错误码，不去读任何智能体自己的配置目录。

use std::sync::Arc;

use tokio::sync::RwLock;

use crate::acp::SessionState;

use super::service::CliError;
use super::wire::{ErrorInfo, RunResult};

/// 连接上报的「要先登录」错误码。
pub const AGENT_AUTH_REQUIRED: &str = "agent_auth_required";

/// 根连接最后报的错误是「要先登录」时，给出对应的错误；否则 `None`。
pub async fn auth_error(state: Option<&Arc<RwLock<SessionState>>>) -> Option<ErrorInfo> {
    let s = state?.read().await;
    let last = s.last_error.as_ref()?;
    if last.code.as_deref() != Some(AGENT_AUTH_REQUIRED) {
        return None;
    }
    let agent = s.agent_type;
    Some(ErrorInfo {
        code: AGENT_AUTH_REQUIRED.into(),
        message: format!(
            "{agent} needs you to log in before it can run; nothing was sent ({})",
            last.message
        ),
        next_steps: vec![format!(
            "log in to {agent} on the computer codeg runs on (in the agent settings, or with \
             the agent's own login command), then run this again"
        )],
    })
}

/// 连接在一轮跑完前没了：要先登录的用登录错误，否则照旧 `agent_exited`
/// 加上智能体最后说的话。
pub async fn error(
    state: Option<&Arc<RwLock<SessionState>>>,
    last_error: Option<String>,
) -> ErrorInfo {
    if let Some(auth) = auth_error(state).await {
        return auth;
    }
    ErrorInfo {
        code: "agent_exited".into(),
        message: last_error
            .unwrap_or_else(|| "the agent process ended before the turn completed".into()),
        next_steps: Vec::new(),
    }
}

/// 启动失败时回给调用方的错误：运行已经有了结果、不是主动停止、而且结果的
/// 错误码和启动的错误不同（比如事件读取一侧先因为要登录结束了运行，启动一侧
/// 随后只看到「运行已结束」），就用结果的类别和错误，让启动的回答和结果一致；
/// 否则原样返回。
pub fn launch_error(err: CliError, stopped: bool, result: Option<&RunResult>) -> CliError {
    if stopped {
        return err;
    }
    let Some(result) = result else {
        return err;
    };
    let Some(error) = result.error.as_ref() else {
        return err;
    };
    if error.code == err.body.error.code {
        return err;
    }
    let mut replaced = err;
    replaced.body.subtype = result.subtype;
    replaced.body.error = error.clone();
    replaced
}
