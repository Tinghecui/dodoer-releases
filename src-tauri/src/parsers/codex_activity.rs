//! Codex 记录里哪些行算「对话有了新动静」。
//!
//! 打开旧对话时 Codex 恢复会话，会往记录末尾追加设置类的事件（例如
//! `thread_settings_applied`）。这些行带的是打开那一刻的时间，算进最后活动
//! 时间的话，会话的 `ended_at` 就成了打开时刻，再经会话行的活动时间刷新把它
//! 顶到「最近」最上面。这里把这类行排除掉；会话的开始时间照旧取第一行。

/// 恢复会话时追加、不代表对话有新内容的 `event_msg` 种类。
const NON_ACTIVITY_EVENTS: [&str; 1] = ["thread_settings_applied"];

/// 这一行记录的时间能不能推进会话的最后活动时间。
pub(crate) fn counts_as_activity(record: &serde_json::Value) -> bool {
    let is_event = record.get("type").and_then(|t| t.as_str()) == Some("event_msg");
    let payload_type = record
        .get("payload")
        .and_then(|p| p.get("type"))
        .and_then(|t| t.as_str());
    !(is_event && payload_type.is_some_and(|t| NON_ACTIVITY_EVENTS.contains(&t)))
}
