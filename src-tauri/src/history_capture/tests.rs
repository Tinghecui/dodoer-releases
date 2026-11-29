use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde_json::json;

use super::backfill::{backfill, finish, Tally, MARKER};
use super::{save_with, Saved, Target};
use crate::history_store;
use crate::models::{AgentType, ConversationDetail, ConversationSummary};
use crate::parsers::{AgentParser, ParseError};

/// Serves conversations from memory; `stamp_now` stamps every turn with the
/// time it is read, like a transcript without times.
struct FakeParser {
    texts: Mutex<HashMap<String, Vec<&'static str>>>,
    raw: HashMap<String, PathBuf>,
    stamp_now: bool,
}

impl FakeParser {
    fn new(stamp_now: bool) -> Self {
        Self {
            texts: Mutex::new(HashMap::new()),
            raw: HashMap::new(),
            stamp_now,
        }
    }

    fn set(&self, id: &str, texts: &[&'static str]) {
        self.texts
            .lock()
            .unwrap()
            .insert(id.to_string(), texts.to_vec());
    }
}

fn detail(id: &str, texts: &[&str], stamp: Option<DateTime<Utc>>) -> ConversationDetail {
    let turns: Vec<_> = texts
        .iter()
        .enumerate()
        .map(|(index, text)| {
            let at = stamp.unwrap_or_else(|| {
                DateTime::parse_from_rfc3339("2025-01-01T00:00:00Z")
                    .unwrap()
                    .to_utc()
                    + chrono::Duration::seconds(index as i64)
            });
            json!({
                "id": format!("t{index}"),
                "role": if index % 2 == 0 { "user" } else { "assistant" },
                "blocks": [{"type": "text", "text": text}],
                "timestamp": at,
            })
        })
        .collect();
    serde_json::from_value(json!({
        "summary": {
            "id": id, "agent_type": "claude_code", "title": null,
            "folder_path": null, "started_at": "2025-01-01T00:00:00Z",
            "ended_at": null, "message_count": texts.len(), "model": null, "git_branch": null
        },
        "turns": turns
    }))
    .unwrap()
}

impl AgentParser for FakeParser {
    fn list_conversations(&self) -> Result<Vec<ConversationSummary>, ParseError> {
        Ok(Vec::new())
    }

    fn get_conversation(&self, id: &str) -> Result<ConversationDetail, ParseError> {
        let texts = self.texts.lock().unwrap().get(id).cloned();
        let texts = texts.ok_or_else(|| ParseError::ConversationNotFound(id.to_string()))?;
        Ok(detail(id, &texts, self.stamp_now.then(Utc::now)))
    }

    fn transcript_files(&self, id: &str) -> Vec<PathBuf> {
        self.raw.get(id).cloned().into_iter().collect()
    }
}

fn texts(root: &Path, id: &str) -> Vec<String> {
    history_store::read(root, AgentType::ClaudeCode, id)
        .unwrap()
        .turns
        .iter()
        .map(|turn| serde_json::to_value(&turn.blocks).unwrap()[0]["text"].to_string())
        .collect()
}

#[test]
fn each_save_appends_only_the_new_turns_and_copies_the_transcript() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("history");
    let transcript = dir.path().join("s.jsonl");
    std::fs::write(&transcript, b"line one\n").unwrap();
    let mut parser = FakeParser::new(false);
    parser.raw.insert("s".into(), transcript.clone());
    parser.set("s", &["hi", "hello"]);
    assert_eq!(save_with(&parser, &root, "s", true).unwrap(), Saved::Saved);
    parser.set("s", &["hi", "hello", "more", "sure"]);
    assert_eq!(save_with(&parser, &root, "s", true).unwrap(), Saved::Saved);
    assert_eq!(texts(&root, "s").len(), 4);

    // The agent dropped its transcript: the saved turns and raw copy stay.
    std::fs::remove_file(&transcript).unwrap();
    parser.set("s", &["hi"]);
    save_with(&parser, &root, "s", false).unwrap();
    assert_eq!(texts(&root, "s").len(), 4);
    let mut raw = history_store::open_raw(&root, AgentType::ClaudeCode, "s").unwrap();
    let mut copied = String::new();
    std::io::Read::read_to_string(raw.values_mut().next().unwrap(), &mut copied).unwrap();
    assert_eq!(copied, "line one\n");
}

#[test]
fn read_time_stamps_do_not_duplicate_turns_on_every_save() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("history");
    let parser = FakeParser::new(true);
    parser.set("s", &["hi", "hello"]);
    save_with(&parser, &root, "s", false).unwrap();
    std::thread::sleep(Duration::from_millis(5));
    save_with(&parser, &root, "s", false).unwrap();
    assert_eq!(texts(&root, "s").len(), 2);
}

#[test]
fn a_gone_transcript_saves_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("history");
    let parser = FakeParser::new(false);
    assert_eq!(
        save_with(&parser, &root, "missing", true).unwrap(),
        Saved::Unreadable
    );
    assert!(!history_store::contains(
        &root,
        AgentType::ClaudeCode,
        "missing"
    ));
}

fn target(id: i32, session: Option<&str>) -> Target {
    Target {
        conversation_id: id,
        agent: AgentType::ClaudeCode,
        session: session.map(str::to_string),
    }
}

#[tokio::test]
async fn backfill_saves_what_is_missing_and_counts_the_rest() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("history");
    let parser = FakeParser::new(false);
    parser.set("kept", &["a", "b"]);
    parser.set("new", &["c", "d"]);
    save_with(&parser, &root, "kept", false).unwrap();
    let calls = Mutex::new(Vec::new());
    let targets = vec![
        target(1, Some("kept")),
        target(2, Some("new")),
        target(3, Some("gone")),
        target(4, None),
    ];
    let tally = backfill(&root, targets, Duration::ZERO, |target| {
        calls.lock().unwrap().push(target.conversation_id);
        let id = target.session.unwrap();
        let result = save_with(&parser, &root, &id, false);
        async move { result }
    })
    .await;
    assert_eq!(
        tally,
        Tally {
            listed: 4,
            saved: 1,
            present: 1,
            no_session: 1,
            unreadable: 1,
            failed: 0,
        }
    );
    // The conversation already saved is not read again.
    assert_eq!(*calls.lock().unwrap(), vec![2, 3]);
    assert_eq!(texts(&root, "new").len(), 2);

    // A rerun (the first one interrupted) only retries what is still missing.
    let again = backfill(
        &root,
        vec![target(1, Some("kept")), target(2, Some("new"))],
        Duration::ZERO,
        |_| async { Err(std::io::Error::other("must not be called")) },
    )
    .await;
    assert_eq!(again.present, 2);
    assert_eq!(again.failed, 0);
}

#[tokio::test]
async fn backfill_counts_failures_and_goes_on() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("history");
    let tally = backfill(
        &root,
        vec![target(1, Some("a")), target(2, Some("b"))],
        Duration::ZERO,
        |_| async { Err(std::io::Error::other("unreadable file")) },
    )
    .await;
    assert_eq!(tally.failed, 2);
}

#[test]
fn finish_writes_a_private_marker() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("history");
    finish(&root, &Tally::default(), true).unwrap();
    let body: serde_json::Value =
        serde_json::from_slice(&std::fs::read(root.join(MARKER)).unwrap()).unwrap();
    assert_eq!(body["copyRaw"], true);
    assert_eq!(body["tally"]["listed"], 0);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&root).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700);
    }
}

#[test]
fn capture_env_turns_off_only_on_an_explicit_no() {
    use super::capture_enabled;
    for value in [None, Some(""), Some("1"), Some("on")] {
        assert!(capture_enabled(value), "{value:?}");
    }
    for value in ["0", "off", "OFF", " false ", "no"] {
        assert!(!capture_enabled(Some(value)), "{value}");
    }
}
