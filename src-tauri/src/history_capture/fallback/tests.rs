use std::path::Path;

use chrono::{DateTime, Utc};
use serde_json::json;

use super::stored_instead;
use crate::history_store;
use crate::models::{AgentType, ConversationDetail, MessageTurn};

fn turn(index: usize, text: &str, at: Option<DateTime<Utc>>) -> MessageTurn {
    let at = at.unwrap_or_else(|| {
        DateTime::parse_from_rfc3339("2025-01-01T00:00:00Z")
            .unwrap()
            .to_utc()
            + chrono::Duration::seconds(index as i64)
    });
    serde_json::from_value(json!({
        "id": format!("t{index}"),
        "role": if index.is_multiple_of(2) { "user" } else { "assistant" },
        "blocks": [{"type": "text", "text": text}],
        "timestamp": at,
    }))
    .unwrap()
}

/// Turns as a parser reads them: positional ids, one second apart.
fn turns(texts: &[&str]) -> Vec<MessageTurn> {
    texts
        .iter()
        .enumerate()
        .map(|(index, text)| turn(index, text, None))
        .collect()
}

fn detail(id: &str, turns: Vec<MessageTurn>) -> ConversationDetail {
    let mut detail: ConversationDetail = serde_json::from_value(json!({
        "summary": {
            "id": id, "agent_type": "claude_code", "title": "saved title",
            "folder_path": null, "started_at": "2025-01-01T00:00:00Z",
            "ended_at": null, "message_count": turns.len(), "model": "saved-model",
            "git_branch": null
        },
        "turns": []
    }))
    .unwrap();
    detail.turns = turns;
    detail
}

fn save(root: &Path, id: &str, source: Vec<MessageTurn>) {
    history_store::save(root, &detail(id, source), &[]).unwrap();
}

fn texts(turns: &[MessageTurn]) -> Vec<String> {
    turns
        .iter()
        .map(|turn| {
            serde_json::to_value(&turn.blocks).unwrap()[0]["text"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect()
}

fn shown(root: &Path, id: &str, source: &[MessageTurn]) -> Option<Vec<String>> {
    stored_instead(root, AgentType::ClaudeCode, id, source).map(|detail| texts(&detail.turns))
}

#[test]
fn a_whole_or_growing_transcript_is_shown_as_is() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("history");
    assert_eq!(shown(&root, "s", &turns(&["hi"])), None, "nothing saved");
    save(&root, "s", turns(&["hi", "hello"]));
    assert_eq!(shown(&root, "s", &turns(&["hi", "hello"])), None);
    assert_eq!(shown(&root, "s", &turns(&["hi", "hello", "more"])), None);
}

#[test]
fn a_gone_or_shorter_transcript_reads_the_saved_history() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("history");
    save(&root, "s", turns(&["hi", "hello", "more", "sure"]));
    let all = Some(vec![
        "hi".into(),
        "hello".into(),
        "more".into(),
        "sure".into(),
    ]);
    assert_eq!(shown(&root, "s", &[]), all, "transcript deleted");
    assert_eq!(shown(&root, "s", &turns(&["hi", "hello"])), all, "tail cut");
}

#[test]
fn a_transcript_that_lost_its_start_keeps_reading_the_saved_history() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("history");
    save(&root, "s", turns(&["a", "b", "c", "d"]));
    // The agent compacted away the start and replaced it with a summary.
    // Read-time stamps, and the turns keep their places (roles) from before.
    let compacted = |texts: &[&str]| -> Vec<MessageTurn> {
        texts
            .iter()
            .zip([1, 2, 3, 4, 5])
            .map(|(text, index)| turn(index, text, Some(Utc::now())))
            .collect()
    };
    assert!(shown(&root, "s", &compacted(&["summary", "c", "d"])).is_some());
    // Saved again after the next turn: the source is no shorter than at the
    // last save, but the saved start is still what it lost.
    history_store::save_with_timestamp_source(
        &root,
        &detail("s", compacted(&["summary", "c", "d", "e"])),
        &[],
        history_store::TimestampSource::Synthesized,
    )
    .unwrap();
    let shown = shown(
        &root,
        "s",
        &compacted(&["summary", "c", "d", "e", "running"]),
    )
    .unwrap();
    assert_eq!(shown[..4], ["a", "b", "c", "d"]);
    assert_eq!(
        shown.last().map(String::as_str),
        Some("running"),
        "unsaved turn follows"
    );
    assert_eq!(shown.iter().filter(|text| *text == "e").count(), 1);
}

#[test]
fn a_turn_kept_in_two_versions_does_not_show_twice_while_the_transcript_is_whole() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("history");
    save(&root, "s", turns(&["hi", "partial"]));
    // The agent finished writing the reply after the first save.
    save(&root, "s", turns(&["hi", "partial and done"]));
    assert_eq!(
        history_store::read(&root, AgentType::ClaudeCode, "s")
            .unwrap()
            .turns
            .len(),
        3
    );
    assert_eq!(shown(&root, "s", &turns(&["hi", "partial and done"])), None);
}
