//! 工具卡片的分段输出在快照里接上，不再整段替换（ACanvasHERE/dodoer#2304）。
//!
//! 终端卡片的轮询每次只发新读到的那段（`raw_output_append = Some(true)`），
//! 前端追加到原来的输出后面。快照以前直接用这段替换，刷新或重连以后卡片只剩
//! 最后一段。这里在 upsert 前取出原来的文字，upsert 后接上新的这段。

use super::{SessionState, ToolCallOutput};

/// 和前端 `MAX_LIVE_TOOL_RAW_OUTPUT_CHARS` 一致：超了从头部截掉。
const MAX_APPENDED_TOOL_OUTPUT_BYTES: usize = 200_000;

impl SessionState {
    /// upsert 之前调用：这是一段追加、卡片原来的输出是文字时，把原文取出来。
    /// 别的情况返回 None，照旧整段替换。
    pub(super) fn take_text_output_for_append(
        &mut self,
        tool_call_id: &str,
        raw_output_append: Option<bool>,
        raw_output: Option<&str>,
    ) -> Option<String> {
        if raw_output_append != Some(true) || raw_output.is_none() {
            return None;
        }
        let entry = self.active_tool_calls.get_mut(tool_call_id)?;
        if !matches!(entry.output, Some(ToolCallOutput::Text { .. })) {
            return None;
        }
        match entry.output.take() {
            Some(ToolCallOutput::Text { content }) => Some(content),
            _ => None,
        }
    }

    /// upsert 之后调用：把「原文 + 这次的一段」写回卡片。
    pub(super) fn append_text_output(
        &mut self,
        tool_call_id: &str,
        previous: Option<String>,
        raw_output: Option<&str>,
    ) {
        let (Some(mut text), Some(chunk)) = (previous, raw_output) else {
            return;
        };
        let Some(entry) = self.active_tool_calls.get_mut(tool_call_id) else {
            return;
        };
        text.push_str(chunk);
        trim_head_to(&mut text, MAX_APPENDED_TOOL_OUTPUT_BYTES);
        entry.output = Some(ToolCallOutput::Text { content: text });
    }
}

/// 超过 `max` 字节时从头部截掉，截在字符边界上。
fn trim_head_to(text: &mut String, max: usize) {
    if text.len() <= max {
        return;
    }
    let mut start = text.len() - max;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    text.drain(..start);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::types::AcpEvent;
    use crate::models::agent::AgentType;

    fn fresh_state() -> SessionState {
        SessionState::new(
            "conn-append".to_string(),
            AgentType::ClaudeCode,
            None,
            "win-append".to_string(),
            None,
        )
    }

    fn update(raw_output: &str, append: Option<bool>) -> AcpEvent {
        AcpEvent::ToolCallUpdate {
            tool_call_id: "tc-1".to_string(),
            title: None,
            status: None,
            content: None,
            raw_input: None,
            raw_output: Some(raw_output.to_string()),
            raw_output_append: append,
            locations: None,
            meta: None,
            images: None,
        }
    }

    fn snapshot_text(state: &SessionState) -> Option<ToolCallOutput> {
        state
            .to_snapshot()
            .active_tool_calls
            .into_iter()
            .find(|tc| tc.id == "tc-1")
            .and_then(|tc| tc.output)
    }

    fn text_of(output: Option<ToolCallOutput>) -> String {
        match output {
            Some(ToolCallOutput::Text { content }) => content,
            other => panic!("expected text output, got {other:?}"),
        }
    }

    #[test]
    fn appended_segments_join_in_the_snapshot() {
        let mut s = fresh_state();
        s.apply_event(&update("first", Some(false)));
        s.apply_event(&update("\nlast line", Some(true)));
        s.apply_event(&update("\n[terminal exited: exit code: 0]", Some(true)));
        assert_eq!(
            text_of(snapshot_text(&s)),
            "first\nlast line\n[terminal exited: exit code: 0]"
        );
    }

    /// 不是追加的更新照旧整段替换；追加的一段像 JSON 也照原文接上。
    #[test]
    fn a_replacement_still_replaces_and_a_numeric_tail_stays_text() {
        let mut s = fresh_state();
        s.apply_event(&update("count: ", Some(false)));
        s.apply_event(&update("42", Some(true)));
        assert_eq!(text_of(snapshot_text(&s)), "count: 42");

        s.apply_event(&update("fresh", None));
        assert_eq!(text_of(snapshot_text(&s)), "fresh");
    }

    /// 原来没有输出、或者原来不是文字的，追加的这段照旧当整段。
    #[test]
    fn an_append_without_text_before_it_replaces() {
        let mut s = fresh_state();
        s.apply_event(&update("tail", Some(true)));
        assert_eq!(text_of(snapshot_text(&s)), "tail");

        s.apply_event(&update(r#"{"error":"boom"}"#, None));
        s.apply_event(&update("after", Some(true)));
        assert_eq!(text_of(snapshot_text(&s)), "after");
    }

    /// 超过上限从头部截掉，截在字符边界上，最新的输出留着。
    #[test]
    fn a_long_appended_output_is_trimmed_from_the_head() {
        let mut s = fresh_state();
        s.apply_event(&update(
            &"é".repeat(MAX_APPENDED_TOOL_OUTPUT_BYTES),
            Some(false),
        ));
        s.apply_event(&update("END", Some(true)));
        let text = text_of(
            s.active_tool_calls
                .get("tc-1")
                .and_then(|tc| tc.output.clone()),
        );
        assert!(text.len() <= MAX_APPENDED_TOOL_OUTPUT_BYTES);
        assert!(text.len() >= MAX_APPENDED_TOOL_OUTPUT_BYTES - 1);
        assert!(text.ends_with("éEND"));
    }
}
