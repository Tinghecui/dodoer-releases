//! 连接收尾那条报错（`AcpEvent::Error { terminal: true }`）留到界面以外的地方：
//! 日志里的一条 `warn`，和自动化运行记录里的 `automation_run.error`。
//!
//! 原文不能照抄：智能体非正常退出时 message 是 `agent_process` 的退出报告，带着
//! 最多 1 MiB 没有打码的 stderr（`Process exited with …: <stderr>`）。这里先打码
//! （和 [`StderrTail::push`](crate::acp::stderr_tail::StderrTail::push) 同一套规则），
//! 再截短；截短保留开头和结尾——退出报告的原因在开头，stderr 最后几行在结尾。

use crate::acp::session_state::SessionLastError;
use crate::acp::stderr_tail::{redact_credentials, sanitize_diagnostic};

/// 写进 `automation_run.error` 的上限（字符）。
pub const RUN_ERROR_MAX_CHARS: usize = 2_000;

/// 日志里一条终止错误的上限（字符）。
const LOG_MAX_CHARS: usize = 2_000;

/// 打码，再截到 `max_chars` 个字符以内（中间剪掉，留头留尾）。
pub fn excerpt(text: &str, max_chars: usize) -> String {
    // 先打码再截：反过来的话，被截在边上的半截密钥哪条规则都认不出。
    let masked = sanitize_diagnostic(&redact_credentials(text.trim()));
    clip_middle(&masked, max_chars)
}

/// `text` 超过 `max_chars` 个字符时剪掉中间，换成一行「…剪掉 N 个字符…」。
fn clip_middle(text: &str, max_chars: usize) -> String {
    let total = text.chars().count();
    if total <= max_chars {
        return text.to_string();
    }
    let marker_budget = 40;
    let keep = max_chars.saturating_sub(marker_budget);
    let head = keep / 4;
    let tail = keep - head;
    let cut = total - head - tail;
    let head_text: String = text.chars().take(head).collect();
    let tail_text: String = text.chars().skip(total - tail).collect();
    format!("{head_text}\n… [{cut} chars cut] …\n{tail_text}")
}

/// 一条终止错误排成一段话：`[code] message`，有 details（stderr 尾巴）就另起一段。
fn compose(message: &str, code: Option<&str>, details: Option<&str>) -> String {
    let message = message.trim();
    let mut text = match code.map(str::trim).filter(|c| !c.is_empty()) {
        Some(code) if !message.is_empty() => format!("[{code}] {message}"),
        Some(code) => format!("[{code}]"),
        None => message.to_string(),
    };
    if let Some(details) = details.map(str::trim).filter(|d| !d.is_empty()) {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(details);
    }
    text
}

/// 连接留下的最后一条报错，写进运行记录用：打码、截到 [`RUN_ERROR_MAX_CHARS`]。
/// 什么字都没有时 `None`。
pub fn run_error_text(error: &SessionLastError) -> Option<String> {
    let text = compose(
        &error.message,
        error.code.as_deref(),
        error.details.as_deref(),
    );
    if text.trim().is_empty() {
        return None;
    }
    Some(excerpt(&text, RUN_ERROR_MAX_CHARS))
}

/// 连接因为出错收尾时打一条 `warn`。连接从表里摘掉以后就没有状态可读了，还没连上
/// 来的客户端也收不到那条事件：日志是唯一留得下原因的地方。
pub fn log_connection_ended(
    connection_id: &str,
    conversation_id: Option<i32>,
    agent_type: &str,
    code: Option<&str>,
    message: &str,
    details: Option<&str>,
) {
    let message = excerpt(message, LOG_MAX_CHARS);
    let details = details
        .map(|d| excerpt(d, LOG_MAX_CHARS))
        .filter(|d| !d.is_empty());
    tracing::warn!(
        connection_id = %connection_id,
        conversation_id = ?conversation_id,
        agent_type = %agent_type,
        code = ?code,
        details = ?details,
        "[ACP] connection ended with an error: {message}"
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Clone, Default)]
    struct Captured(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);

    impl std::io::Write for Captured {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    fn last_error(message: &str, code: Option<&str>, details: Option<&str>) -> SessionLastError {
        SessionLastError {
            message: message.to_string(),
            code: code.map(str::to_string),
            details: details.map(str::to_string),
        }
    }

    #[test]
    fn the_run_error_carries_code_message_and_stderr_tail() {
        let text = run_error_text(&last_error(
            "The connection to the agent was lost",
            Some("session_lost"),
            Some("stderr (last 1 lines):\n  Process exited with signal: 9"),
        ))
        .unwrap();
        assert!(
            text.starts_with("[session_lost] The connection to the agent was lost\n"),
            "{text}"
        );
        assert!(text.contains("signal: 9"), "{text}");

        assert_eq!(
            run_error_text(&last_error("boom", None, None)).as_deref(),
            Some("boom")
        );
        assert_eq!(run_error_text(&last_error("  ", None, Some(""))), None);
    }

    #[test]
    fn the_run_error_is_masked_and_capped() {
        // 退出报告带着没打码的 stderr。
        let stderr: String = (0..400).map(|i| format!("line {i}\n")).collect();
        // 拼出来的假密钥：源码里写整串会被公开同步的 denylist 拦下。
        let key = ["sk", "abcdefghijklmnopqrstuvwxyz"].join("-");
        let message =
            format!("Process exited with exit status: 1: invalid api_key={key}\n{stderr}last line");
        let text = run_error_text(&last_error(&message, None, None)).unwrap();
        assert!(!text.contains("abcdefghijklmnop"), "{text}");
        assert!(
            text.chars().count() <= RUN_ERROR_MAX_CHARS,
            "{}",
            text.chars().count()
        );
        // 头上的原因和最后几行都在。
        assert!(
            text.starts_with("Process exited with exit status: 1"),
            "{text}"
        );
        assert!(text.ends_with("last line"), "{text}");
        assert!(text.contains("chars cut"), "{text}");
    }

    #[test]
    fn clipping_keeps_char_boundaries() {
        let text: String = "错".repeat(5_000);
        let clipped = clip_middle(&text, 100);
        assert!(clipped.chars().count() <= 100);
        assert_eq!(clip_middle("short", 100), "short");
    }

    #[test]
    fn the_warn_names_the_connection_and_conversation_without_secrets() {
        let log = Captured::default();
        let sink = log.clone();
        let _guard = tracing::subscriber::set_default(
            tracing_subscriber::fmt()
                .with_writer(move || sink.clone())
                .with_ansi(false)
                .finish(),
        );
        log_connection_ended(
            "conn-42",
            Some(7),
            "claude_code",
            None,
            "Process exited with exit status: 1: token ghp_abcdefghijklmnopqrstuvwxyz0123",
            Some("stderr (last 1 lines):\n  please log in first"),
        );
        let text = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
        assert!(text.contains("WARN"), "{text}");
        assert!(text.contains("conn-42"), "{text}");
        assert!(text.contains("conversation_id=Some(7)"), "{text}");
        assert!(
            text.contains("Process exited with exit status: 1"),
            "{text}"
        );
        assert!(text.contains("please log in first"), "{text}");
        assert!(!text.contains("abcdefghijklmnopqrst"), "{text}");
    }
}
