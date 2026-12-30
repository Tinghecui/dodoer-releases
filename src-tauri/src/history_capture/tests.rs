use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde_json::json;

use super::backfill::{backfill, finish, Tally, MARKER};
use super::{save_target_with, save_unless_unchanged, save_with, Saved, Target};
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
    assert_eq!(
        save_with(&parser, &root, "s", true).unwrap(),
        Saved::Saved(2)
    );
    parser.set("s", &["hi", "hello", "more", "sure"]);
    assert_eq!(
        save_with(&parser, &root, "s", true).unwrap(),
        Saved::Saved(4)
    );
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
fn a_pass_over_an_unchanged_transcript_is_skipped() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("history");
    let transcript = dir.path().join("s.jsonl");
    std::fs::write(&transcript, b"line one\n").unwrap();
    let mut parser = FakeParser::new(false);
    parser.raw.insert("s".into(), transcript.clone());
    parser.set("s", &["hi", "hello"]);
    let (saved, stamp) = save_unless_unchanged(&parser, &root, "s", true, None)
        .unwrap()
        .unwrap();
    assert_eq!(saved, Saved::Saved(2));
    assert!(stamp.is_some());
    // What the parser would return changed, the files did not: nothing is read.
    parser.set("s", &["hi", "hello", "more", "sure"]);
    assert!(
        save_unless_unchanged(&parser, &root, "s", true, stamp.as_ref())
            .unwrap()
            .is_none()
    );
    assert_eq!(texts(&root, "s").len(), 2);

    // The transcript grew: saved.
    std::fs::write(&transcript, b"line one\nline two\n").unwrap();
    let (saved, grown) = save_unless_unchanged(&parser, &root, "s", true, stamp.as_ref())
        .unwrap()
        .unwrap();
    assert_eq!(saved, Saved::Saved(4));
    assert_ne!(grown, stamp);

    // A subagent transcript the parser reads alongside counts as a change.
    let subagents = dir.path().join("s").join("subagents");
    std::fs::create_dir_all(&subagents).unwrap();
    std::fs::write(subagents.join("agent-a.jsonl"), b"{}\n").unwrap();
    assert!(
        save_unless_unchanged(&parser, &root, "s", true, grown.as_ref())
            .unwrap()
            .is_some()
    );

    // Without transcript files to compare, a pass is never skipped.
    parser.set("t", &["hi"]);
    let (_, none) = save_unless_unchanged(&parser, &root, "t", false, None)
        .unwrap()
        .unwrap();
    assert!(none.is_none());
    assert!(save_unless_unchanged(&parser, &root, "t", false, None)
        .unwrap()
        .is_some());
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

// ── 存完历史回写会话行的消息数（上游 #2297） ────────────────────────────

mod message_count {
    use std::sync::Arc;

    use sea_orm::sea_query::Expr;
    use sea_orm::{ColumnTrait, DatabaseConnection, EntityTrait, QueryFilter};

    use super::*;
    use crate::db::entities::conversation;
    use crate::db::service::conversation_service;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_folder};
    use crate::parsers::message_turn_count;

    async fn row(conn: &DatabaseConnection, id: i32) -> conversation::Model {
        conversation::Entity::find_by_id(id)
            .one(conn)
            .await
            .expect("query")
            .expect("row")
    }

    async fn set_external_id(conn: &DatabaseConnection, id: i32, session: &str) {
        conversation::Entity::update_many()
            .col_expr(conversation::Column::ExternalId, Expr::value(session))
            .filter(conversation::Column::Id.eq(id))
            .exec(conn)
            .await
            .expect("set external id");
    }

    /// 用 `parser` 代替按智能体建出的解析器，走 `save_target` 的同一条路。
    async fn save(
        conn: &DatabaseConnection,
        root: &Path,
        target: Target,
        parser: &Arc<FakeParser>,
    ) -> Saved {
        let parser = parser.clone();
        save_target_with(conn, root, target, false, move |_| {
            Box::new(Shared(parser)) as Box<dyn AgentParser>
        })
        .await
        .expect("save")
    }

    /// 让测试保留解析器、同时交给保存一份。
    struct Shared(Arc<FakeParser>);

    impl AgentParser for Shared {
        fn list_conversations(&self) -> Result<Vec<ConversationSummary>, ParseError> {
            self.0.list_conversations()
        }
        fn get_conversation(&self, id: &str) -> Result<ConversationDetail, ParseError> {
            self.0.get_conversation(id)
        }
        fn transcript_files(&self, id: &str) -> Vec<PathBuf> {
            self.0.transcript_files(id)
        }
    }

    #[tokio::test]
    async fn saving_history_writes_the_row_message_count() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("history");
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/demo-history-count").await;
        let created = conversation_service::create(&db.conn, folder, AgentType::Codex, None, None)
            .await
            .expect("create");
        set_external_id(&db.conn, created.id, "sess-a").await;
        let before = row(&db.conn, created.id).await;
        assert_eq!(before.message_count, 0);

        let parser = Arc::new(FakeParser::new(false));
        parser.set("sess-a", &["hi", "hello", "more"]);
        let want = message_turn_count(&parser.get_conversation("sess-a").unwrap().turns);
        let target = Target {
            conversation_id: created.id,
            agent: AgentType::Codex,
            session: Some("sess-a".into()),
        };

        assert_eq!(
            save(&db.conn, &root, target.clone(), &parser).await,
            Saved::Saved(want)
        );
        let after = row(&db.conn, created.id).await;
        assert_eq!(after.message_count, want as i32, "消息数和打开详情时一致");
        assert_eq!(
            after.updated_at, before.updated_at,
            "回写消息数不动更新时间"
        );

        // 同一份历史再存一次，数不变。
        save(&db.conn, &root, target.clone(), &parser).await;
        let again = row(&db.conn, created.id).await;
        assert_eq!(again.message_count, want as i32);
        assert_eq!(again.updated_at, before.updated_at);

        // 行已经换绑别的会话：旧会话存出来的数不写到这一行上。
        set_external_id(&db.conn, created.id, "sess-b").await;
        parser.set("sess-a", &["hi", "hello", "more", "sure", "again"]);
        assert_eq!(
            save(&db.conn, &root, target, &parser).await,
            Saved::Saved(5)
        );
        assert_eq!(
            row(&db.conn, created.id).await.message_count,
            want as i32,
            "换绑了别的会话就不写"
        );
    }
}
