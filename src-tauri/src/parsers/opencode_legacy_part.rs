//! OpenCode 旧格式（`part` 表）里的一行片段。
//!
//! 一个片段的 `data` 坏了（存进去的字节不是合法 UTF-8，或者不是 JSON）时只
//! 跳过这个片段，不让整段会话打不开；查询本身失败照旧往上报错。

use sea_orm::QueryResult;
use serde_json::Value;

use crate::parsers::ParseError;

/// 读出一行片段的 id 和解析好的 `data`。`data` 读不出文字或不是 JSON 时记一条
/// 警告（只写片段 id、消息 id 和原因，不写正文），返回 `Ok(None)` 让调用方跳过。
pub(super) fn read_part_row(
    row: &QueryResult,
    message_id: &str,
) -> Result<Option<(String, Value)>, ParseError> {
    let part_id: String = row.try_get("", "id")?;
    let raw: String = match row.try_get("", "data") {
        Ok(raw) => raw,
        Err(_) => {
            skip(&part_id, message_id, "undecodable_text");
            return Ok(None);
        }
    };
    match serde_json::from_str(&raw) {
        Ok(value) => Ok(Some((part_id, value))),
        Err(_) => {
            skip(&part_id, message_id, "invalid_json");
            Ok(None)
        }
    }
}

fn skip(part_id: &str, message_id: &str, reason: &str) {
    tracing::warn!(
        "[opencode] skipped a legacy part: part={part_id} message={message_id} reason={reason}"
    );
}
