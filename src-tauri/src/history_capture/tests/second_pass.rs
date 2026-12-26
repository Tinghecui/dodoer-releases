//! The second save after a turn: over at once when the first one already
//! read everything there is, a full one as before in every other case.
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use sea_orm::EntityTrait;

use super::claude::{parser, write_session, Session};
use super::texts;
use crate::db::entities::conversation;
use crate::db::service::{agent_setting_service, conversation_service};
use crate::db::test_helpers::{fresh_in_memory_db, seed_folder};
use crate::db::AppDatabase;
use crate::history_capture::{save_pass, save_passes, save_with, Pass, Saved, Target};
use crate::models::{AgentType, ConversationDetail, ConversationSummary};
use crate::parsers::{build_agent_parser, AgentEnv, AgentParser, ParseError};

type Hook = Arc<dyn Fn() + Send + Sync>;

/// The real parser, counting its reads, with something happening right before
/// and right after each.
struct Watched {
    parser: Box<dyn AgentParser>,
    reads: Arc<AtomicUsize>,
    before: Hook,
    after: Hook,
}

impl AgentParser for Watched {
    fn list_conversations(&self) -> Result<Vec<ConversationSummary>, ParseError> {
        self.parser.list_conversations()
    }

    fn get_conversation(&self, id: &str) -> Result<ConversationDetail, ParseError> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        (self.before)();
        let detail = self.parser.get_conversation(id);
        (self.after)();
        detail
    }

    fn transcript_files(&self, id: &str) -> Vec<PathBuf> {
        self.parser.transcript_files(id)
    }
}

/// `hook`, but only the first time.
fn once(hook: impl Fn() + Send + Sync + 'static) -> Hook {
    let calls = AtomicUsize::new(0);
    Arc::new(move || {
        if calls.fetch_add(1, Ordering::SeqCst) == 0 {
            hook()
        }
    })
}

/// A Claude Code conversation in the list whose turn just ended.
struct Turn {
    session: Arc<Session>,
    db: AppDatabase,
    conversation: i32,
    dir: tempfile::TempDir,
    reads: Arc<AtomicUsize>,
    before: Hook,
    after: Hook,
}

impl Turn {
    async fn of(session: Session) -> Self {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/demo-second-pass").await;
        let row = conversation_service::create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .unwrap();
        conversation_service::bind_external_id(&db.conn, row.id, &session.id, &[])
            .await
            .unwrap();
        let default = agent_setting_service::AgentDefaultInput {
            agent_type: AgentType::ClaudeCode,
            registry_id: AgentType::ClaudeCode.to_string(),
            default_sort_order: 0,
        };
        agent_setting_service::ensure_defaults(&db.conn, &[default])
            .await
            .unwrap();
        let turn = Self {
            session: Arc::new(session),
            db,
            conversation: row.id,
            dir: tempfile::tempdir().unwrap(),
            reads: Arc::default(),
            before: Arc::new(|| {}),
            after: Arc::new(|| {}),
        };
        turn.use_config_of(&turn.session).await;
        turn
    }

    /// Points the agent's settings at the directory holding `session`.
    async fn use_config_of(&self, session: &Session) {
        let settings = agent_setting_service::AgentSettingsUpdate {
            enabled: true,
            env_json: Some(session.env_json()),
            model_provider_id: None,
        };
        agent_setting_service::update(&self.db.conn, AgentType::ClaudeCode, settings)
            .await
            .unwrap();
    }

    fn root(&self) -> PathBuf {
        self.dir.path().join("history")
    }

    fn texts(&self) -> Vec<String> {
        texts(&self.root(), &self.session.id)
    }

    fn build(&self) -> impl FnOnce(&AgentEnv) -> Box<dyn AgentParser> + Send + 'static {
        let (reads, before, after) = (self.reads.clone(), self.before.clone(), self.after.clone());
        move |env| {
            Box::new(Watched {
                parser: build_agent_parser(AgentType::ClaudeCode, env),
                reads,
                before,
                after,
            })
        }
    }

    /// Both passes, `between` happening after the first. Returns how often
    /// the transcript was read.
    async fn passes(&self, between: impl Fn()) -> usize {
        self.reads.store(0, Ordering::SeqCst);
        let pending = Arc::new(Mutex::new(HashSet::from([self.conversation])));
        let started = AtomicUsize::new(0);
        save_passes(
            self.db.conn.clone(),
            self.root(),
            self.conversation,
            pending.clone(),
            [Duration::ZERO; 2],
            |agent| {
                assert_eq!(agent, AgentType::ClaudeCode);
                if started.fetch_add(1, Ordering::SeqCst) == 1 {
                    between();
                }
                self.build()
            },
        )
        .await;
        assert_eq!(started.into_inner(), 2);
        assert!(pending.lock().unwrap().is_empty());
        self.reads.load(Ordering::SeqCst)
    }

    /// One pass on its own, over `session`; returns what it hands on and how
    /// often it read the transcript.
    async fn pass(&self, session: &str, earlier: Option<Pass>) -> (Option<Pass>, usize) {
        self.reads.store(0, Ordering::SeqCst);
        let target = Target {
            conversation_id: self.conversation,
            agent: AgentType::ClaudeCode,
            session: Some(session.to_string()),
        };
        let (saved, pass) = save_pass(
            &self.db.conn,
            &self.root(),
            target,
            true,
            self.build(),
            earlier,
            true,
        )
        .await
        .unwrap();
        assert!(matches!(saved, Saved::Saved(_)));
        (pass, self.reads.load(Ordering::SeqCst))
    }
}

/// Every file under `root` with its bytes.
fn tree(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    walkdir::WalkDir::new(root)
        .into_iter()
        .map(Result::unwrap)
        .filter(|entry| entry.file_type().is_file())
        .map(|entry| (entry.path().to_owned(), fs::read(entry.path()).unwrap()))
        .collect()
}

/// Saves the session in full, as the second pass always did. A new time on
/// the file keeps the parser from answering out of its cache.
fn save_in_full(turn: &Turn) {
    touch(&turn.session, SystemTime::now() + Duration::from_secs(5));
    save_with(
        &*parser(&turn.session),
        &turn.root(),
        &turn.session.id,
        true,
    )
    .unwrap();
}

#[tokio::test]
async fn a_transcript_nobody_touched_is_read_once() {
    let turn = Turn::of(write_session(&["hi", "hello"])).await;
    assert_eq!(turn.passes(|| {}).await, 1);
    assert_eq!(turn.texts(), ["\"hi\"", "\"hello\""]);
    let row = conversation::Entity::find_by_id(turn.conversation)
        .one(&turn.db.conn)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(row.message_count, 2);

    // The next turn starts over.
    turn.session.append("more");
    turn.session.append("sure");
    assert_eq!(turn.passes(|| {}).await, 1);
    assert_eq!(turn.texts().len(), 4);
}

#[tokio::test]
async fn what_the_agent_writes_late_is_saved() {
    let turn = Turn::of(write_session(&["hi"])).await;
    let session = turn.session.clone();
    assert_eq!(turn.passes(|| session.append("late")).await, 2);
    assert_eq!(turn.texts(), ["\"hi\"", "\"late\""]);
}

/// Writes "jello" over "hello" and sets the modification time `later`.
fn reword(session: &Session, later: Duration) {
    let modified = fs::metadata(&session.transcript)
        .unwrap()
        .modified()
        .unwrap();
    let text = fs::read_to_string(&session.transcript).unwrap();
    fs::write(&session.transcript, text.replace("hello", "jello")).unwrap();
    touch(session, modified + later);
}

fn touch(session: &Session, modified: SystemTime) {
    let file = fs::File::options()
        .write(true)
        .open(&session.transcript)
        .unwrap();
    file.set_modified(modified).unwrap();
}

#[tokio::test]
async fn a_rewrite_of_the_same_length_is_saved() {
    let turn = Turn::of(write_session(&["hi", "hello"])).await;
    let session = turn.session.clone();
    let reads = turn
        .passes(|| reword(&session, Duration::from_secs(1)))
        .await;
    assert_eq!(reads, 2);
    assert_eq!(turn.texts().last().unwrap(), "\"jello\"");
}

/// As when it is written twice within one tick of the clock. The pass asks
/// the parser again; what that makes of it is the parser's (its cache goes by
/// time and length, `parsers::transcript_cache`).
#[tokio::test]
async fn a_rewrite_that_shows_in_neither_length_nor_time_is_read_again() {
    let turn = Turn::of(write_session(&["hi", "hello"])).await;
    let session = turn.session.clone();
    assert_eq!(turn.passes(|| reword(&session, Duration::ZERO)).await, 2);
}

#[tokio::test]
async fn what_is_written_during_the_first_pass_is_saved() {
    // Just before the parse: it reads more than was there to compare with.
    let mut turn = Turn::of(write_session(&["hi"])).await;
    let session = turn.session.clone();
    turn.before = once(move || session.append("late"));
    assert_eq!(turn.passes(|| {}).await, 2);
    assert_eq!(turn.texts(), ["\"hi\"", "\"late\""]);

    // Just after it.
    let mut turn = Turn::of(write_session(&["hi"])).await;
    let session = turn.session.clone();
    turn.after = once(move || session.append("late"));
    assert_eq!(turn.passes(|| {}).await, 2);
    assert_eq!(turn.texts(), ["\"hi\"", "\"late\""]);
}

#[tokio::test]
async fn a_sub_agent_still_writing_is_read_again() {
    let turn = Turn::of(write_session(&["hi", "hello"])).await;
    let session = turn.session.clone();
    let write = || {
        session.write_subagent("agent-a1.jsonl", "{}\n");
    };
    assert_eq!(turn.passes(write).await, 2);
}

#[tokio::test]
async fn a_saved_record_that_went_missing_is_saved_again() {
    let turn = Turn::of(write_session(&["hi", "hello"])).await;
    let root = turn.root();
    assert_eq!(turn.passes(|| fs::remove_dir_all(&root).unwrap()).await, 2);
    assert_eq!(turn.texts().len(), 2);
}

#[tokio::test]
async fn another_session_or_other_agent_settings_are_read_again() {
    let turn = Turn::of(write_session(&["hi", "hello"])).await;
    let (first, reads) = turn.pass(&turn.session.id, None).await;
    assert_eq!(reads, 1);
    let (again, reads) = turn.pass(&turn.session.id, first).await;
    assert_eq!(reads, 0);

    // `/clear` moved the conversation to a session of its own.
    let other = "0f1e2d3c-4b5a-4968-8776-655443322110";
    let text = fs::read_to_string(&turn.session.transcript).unwrap();
    let moved = turn
        .session
        .transcript
        .with_file_name(format!("{other}.jsonl"));
    fs::write(moved, text.replace(&turn.session.id, other)).unwrap();
    let (_, reads) = turn.pass(other, again).await;
    assert_eq!(reads, 1);

    // The agent keeps its sessions elsewhere now.
    let (here, _) = turn.pass(&turn.session.id, None).await;
    let elsewhere = write_session(&["hi", "hello", "more"]);
    turn.use_config_of(&elsewhere).await;
    let (_, reads) = turn.pass(&turn.session.id, here).await;
    assert_eq!(reads, 1);
    assert_eq!(turn.texts().len(), 3);
}

/// Why nothing is lost by not saving again: saving the same files a second
/// time never changed a byte. Checked over a session that grows by tool
/// calls, gets sub-agents, and has lines dropped, swapped and reworded.
#[tokio::test]
async fn the_record_is_what_two_full_saves_leave() {
    let turn = Turn::of(write_session(&["hi", "hello"])).await;
    let session = &turn.session;
    let mut seed = 20261226_usize;
    let mut random = |below: usize| {
        seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345) & 0x7fff_ffff;
        (seed >> 8) % below
    };
    let mut read_once = 0;
    for step in 0..60 {
        match random(6) {
            0..=2 => session.append_tool_call(&format!("out {step}\n").repeat(1 + random(40))),
            3 => {
                let name = format!("agent-a{}.jsonl", random(3));
                let row = r#"{"type":"assistant","isSidechain":true,"message":{"id":"m","role":"assistant","content":[]}}"#;
                session.write_subagent(&name, &format!("{row}\n").repeat(1 + random(4)));
            }
            change => {
                let text = fs::read_to_string(&session.transcript).unwrap();
                let mut lines: Vec<_> = text.lines().map(str::to_string).collect();
                let (a, b) = (random(lines.len()), random(lines.len()));
                match change {
                    4 => lines.swap(a, b),
                    _ if step % 2 == 0 && lines.len() > 4 => drop(lines.remove(a)),
                    _ => lines[a] = lines[a].replace("step", "stop"),
                }
                fs::write(&session.transcript, lines.join("\n") + "\n").unwrap();
            }
        }
        let reads = turn.passes(|| {}).await;
        let skipped = tree(&turn.root());
        assert!(!skipped.is_empty());
        save_in_full(&turn);
        assert!(tree(&turn.root()) == skipped, "step {step}");
        read_once += usize::from(reads == 1);
    }
    assert!(read_once > 50, "{read_once} of 60");
}

#[tokio::test]
async fn saving_after_a_turn_asks_for_the_memory_back() {
    let long = "x".repeat(700_001);
    let turn = Turn::of(write_session(&["hi", &long])).await;
    turn.passes(|| {}).await;
    let asked = crate::heap_release::tests::noted(turn.session.size());
    assert_eq!(asked > 0, crate::heap_release::SUPPORTED);
}

/// review7 probe (not part of the patch under review): each way the second
/// pass could miss something, saved the new way and the way it was before
/// (two full saves at the same points), and the two stores compared.
#[allow(unused, clippy::all)]
mod review7 {
    use super::*;
    use futures::FutureExt;
    use sea_orm::DatabaseConnection;
    use serde_json::{json, Value};
    use std::fmt::Write as _;
    use std::io::Write as _;
    use std::panic::{catch_unwind, AssertUnwindSafe};

    struct Env {
        session: Arc<Session>,
        root: PathBuf,
        keep: Arc<Mutex<Vec<Session>>>,
    }

    #[derive(Default)]
    struct Script {
        /// After the files were looked at, right before the first parse reads.
        before_first: Option<Hook>,
        /// Right after the first parse, before the raw copy and the record.
        after_first: Option<Hook>,
        /// After the first pass, before the second.
        between: Option<Hook>,
    }

    #[derive(Clone, Copy)]
    struct Case {
        name: &'static str,
        /// Parses expected the new way.
        reads: usize,
        /// Whether the store is expected to equal the old way's.
        same: bool,
        make: fn() -> Session,
        /// An earlier turn: saved in full once, then this happens.
        earlier: Option<fn(&Session)>,
        script: fn(&Env) -> Script,
        /// `false` when the parse stamps the time of reading: only the reads count.
        compare: bool,
    }

    struct Outcome {
        reads: usize,
        tree: BTreeMap<String, Vec<u8>>,
        count: i32,
        fired: String,
        errors: Vec<String>,
    }

    fn hook(f: impl Fn() + Send + Sync + 'static) -> Option<Hook> {
        Some(Arc::new(f))
    }

    fn said(panic: &Box<dyn std::any::Any + Send>) -> String {
        panic
            .downcast_ref::<String>()
            .cloned()
            .or_else(|| panic.downcast_ref::<&str>().map(|text| text.to_string()))
            .unwrap_or_else(|| "panic".to_string())
    }

    fn mtime(path: &Path) -> SystemTime {
        fs::metadata(path).unwrap().modified().unwrap()
    }

    fn set_mtime(path: &Path, to: SystemTime) {
        let file = fs::File::options().write(true).open(path).unwrap();
        file.set_modified(to).unwrap();
    }

    fn append_bytes(path: &Path, bytes: &[u8]) {
        let mut file = fs::OpenOptions::new().append(true).open(path).unwrap();
        file.write_all(bytes).unwrap();
    }

    fn set_len(path: &Path, len: u64) {
        let file = fs::File::options().write(true).open(path).unwrap();
        file.set_len(len).unwrap();
    }

    /// Where the last line starts.
    fn last_line_at(path: &Path) -> usize {
        let bytes = fs::read(path).unwrap();
        let body = &bytes[..bytes.len() - 1];
        body.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1)
    }

    /// The same bytes in a new file under the old name.
    fn new_inode(path: &Path) {
        let bytes = fs::read(path).unwrap();
        let other = path.with_extension("tmp-review7");
        fs::write(&other, bytes).unwrap();
        fs::rename(&other, path).unwrap();
    }

    fn raw_row(session: &Session, row: Value) {
        append_bytes_or_create(&session.transcript, format!("{row}\n").as_bytes());
    }

    fn append_bytes_or_create(path: &Path, bytes: &[u8]) {
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
        file.write_all(bytes).unwrap();
    }

    fn message_row(session: &Session, n: usize, role: &str, content: Value, at: Option<&str>) -> Value {
        let message = if role == "user" {
            json!({ "role": "user", "content": content })
        } else {
            json!({
                "id": format!("msg_{n}"), "type": "message", "role": "assistant",
                "model": "claude-opus-5-6", "content": content,
                "usage": { "input_tokens": 10, "output_tokens": 5 }
            })
        };
        let mut row = json!({
            "type": role, "isSidechain": false, "sessionId": session.id, "cwd": "/tmp/demo",
            "uuid": format!("row-{n}"), "parentUuid": n.checked_sub(1).map(|n| format!("row-{n}")),
            "message": message
        });
        if let Some(at) = at {
            row["timestamp"] = at.into();
        }
        row
    }

    fn empty_session(prefix: &str) -> Session {
        let config_dir = tempfile::Builder::new().prefix(prefix).tempdir().unwrap();
        let project = config_dir.path().join("projects").join("-tmp-demo");
        fs::create_dir_all(&project).unwrap();
        let id = "5d0c9a3e-7f21-4b86-9c4d-1e2f3a4b5c6d".to_string();
        Session {
            transcript: project.join(format!("{id}.jsonl")),
            id,
            config_dir,
        }
    }

    fn plain() -> Session {
        write_session(&["hi", "hello"])
    }

    fn longer() -> Session {
        write_session(&["hi", "hello", "more", "sure"])
    }

    /// A volume whose times cannot tell two writes apart (see `unchanged`).
    fn coarse() -> Session {
        let session = empty_session("review7-coarse-");
        for text in ["hi", "hello", "more", "sure"] {
            session.append(text);
        }
        session
    }

    /// Sub-agent rows spending `tokens` each.
    fn sub_rows(tokens: u32, rows: usize) -> String {
        (0..rows)
            .map(|n| {
                let row = json!({
                    "type": "assistant", "isSidechain": true,
                    "timestamp": "2026-12-01T00:00:01.000Z",
                    "message": {
                        "id": format!("sub_{n}"), "role": "assistant", "content": [],
                        "usage": { "input_tokens": tokens, "output_tokens": 3 }
                    }
                });
                format!("{row}\n")
            })
            .collect()
    }

    fn with_subagent() -> Session {
        let session = plain();
        session.write_subagent("agent-a1.jsonl", &sub_rows(7, 2));
        session
    }

    fn subagent(session: &Session, name: &str) -> PathBuf {
        session
            .transcript
            .with_extension("")
            .join("subagents")
            .join(name)
    }

    fn future_stamps() -> Session {
        let session = empty_session("review7-");
        let text = |text: &str| json!([{ "type": "text", "text": text }]);
        raw_row(&session, message_row(&session, 0, "user", text("hi"), Some("2099-01-01T00:00:00.000Z")));
        raw_row(&session, message_row(&session, 1, "assistant", text("hello"), Some("2099-01-01T00:00:01.000Z")));
        session
    }

    fn no_stamps() -> Session {
        let session = empty_session("review7-");
        let text = |text: &str| json!([{ "type": "text", "text": text }]);
        raw_row(&session, message_row(&session, 0, "user", text("hi"), Some("2026-12-01T00:00:00.000Z")));
        raw_row(&session, message_row(&session, 1, "assistant", text("hello"), None));
        session
    }

    const PIXEL: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

    fn with_image() -> Session {
        let session = empty_session("review7-");
        let content = json!([
            { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": PIXEL } },
            { "type": "text", "text": "look" }
        ]);
        raw_row(&session, message_row(&session, 0, "user", content, Some("2026-12-01T00:00:00.000Z")));
        let text = json!([{ "type": "text", "text": "seen" }]);
        raw_row(&session, message_row(&session, 1, "assistant", text, Some("2026-12-01T00:00:01.000Z")));
        session
    }

    fn big() -> Session {
        let long = "y".repeat(5 * 1024 * 1024);
        write_session(&["hi", &long])
    }

    /// The one conversation directory under the store.
    fn stored_dir(root: &Path) -> PathBuf {
        let mut dirs: Vec<_> = fs::read_dir(root)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.is_dir())
            .collect();
        assert_eq!(dirs.len(), 1, "one conversation saved");
        dirs.pop().unwrap()
    }

    fn files_under(dir: &Path) -> Vec<PathBuf> {
        walkdir::WalkDir::new(dir)
            .into_iter()
            .map(Result::unwrap)
            .filter(|entry| entry.file_type().is_file())
            .map(|entry| entry.path().to_owned())
            .collect()
    }

    fn cases() -> Vec<Case> {
        let base = Case {
            name: "",
            reads: 2,
            same: true,
            make: plain,
            earlier: None,
            script: |_: &Env| Script::default(),
            compare: true,
        };
        vec![
            Case { name: "01 nothing happens", reads: 1, ..base },
            Case { name: "02 big transcript, nothing happens", reads: 1, make: big, ..base },
            Case {
                name: "03 an earlier turn saved, then a new turn, nothing else",
                reads: 1,
                earlier: Some(|session: &Session| {
                    session.append("more");
                    session.append("sure");
                }),
                ..base
            },
            Case {
                name: "04 an earlier turn saved, a line dropped and one added (rewind)",
                reads: 1,
                make: longer,
                earlier: Some(|session: &Session| {
                    let text = fs::read_to_string(&session.transcript).unwrap();
                    let mut lines: Vec<_> = text.lines().collect();
                    lines.remove(2);
                    fs::write(&session.transcript, lines.join("\n") + "\n").unwrap();
                    session.append("again");
                }),
                ..base
            },
            Case {
                name: "10 grows right before the first parse reads",
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script { before_first: hook(move || session.append("late")), ..Script::default() }
                },
                ..base
            },
            Case {
                name: "11 grows right after the first parse (before the raw copy)",
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script { after_first: hook(move || session.append("late")), ..Script::default() }
                },
                ..base
            },
            Case {
                name: "12 grows between the passes",
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script { between: hook(move || session.append("late")), ..Script::default() }
                },
                ..base
            },
            Case {
                name: "13 grows before the parse and again between the passes",
                script: |env: &Env| {
                    let (a, b) = (env.session.clone(), env.session.clone());
                    Script {
                        before_first: hook(move || a.append("late")),
                        between: hook(move || b.append("later")),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "20 between: a line added and cut off again, old mtime put back",
                script: |env: &Env| {
                    let session = env.session.clone();
                    let (len, old) = (session.size(), mtime(&session.transcript));
                    Script {
                        between: hook(move || {
                            session.append("gone again");
                            set_len(&session.transcript, len);
                            set_mtime(&session.transcript, old);
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "21 a line added after the first parse, cut off between the passes",
                script: |env: &Env| {
                    let (a, b) = (env.session.clone(), env.session.clone());
                    let (len, old) = (a.size(), mtime(&a.transcript));
                    Script {
                        after_first: hook(move || a.append("gone again")),
                        between: hook(move || {
                            set_len(&b.transcript, len);
                            set_mtime(&b.transcript, old);
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "22 the last line cut off after the first parse, put back between",
                make: longer,
                script: |env: &Env| {
                    let (a, b) = (env.session.clone(), env.session.clone());
                    let old = mtime(&a.transcript);
                    let at = last_line_at(&a.transcript);
                    let tail = fs::read(&a.transcript).unwrap()[at..].to_vec();
                    Script {
                        after_first: hook(move || set_len(&a.transcript, at as u64)),
                        between: hook(move || {
                            append_bytes(&b.transcript, &tail);
                            set_mtime(&b.transcript, old);
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "23 a line added before the first parse, cut off right after it",
                script: |env: &Env| {
                    let (a, b) = (env.session.clone(), env.session.clone());
                    let (len, old) = (a.size(), mtime(&a.transcript));
                    Script {
                        before_first: hook(move || a.append("gone again")),
                        after_first: hook(move || {
                            set_len(&b.transcript, len);
                            set_mtime(&b.transcript, old);
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "30 between: same length rewritten in place, mtime a second later",
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script { between: hook(move || reword(&session, Duration::from_secs(1))), ..Script::default() }
                },
                ..base
            },
            Case {
                name: "31 between: same length rewritten in place, old mtime put back",
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script { between: hook(move || reword(&session, Duration::ZERO)), ..Script::default() }
                },
                ..base
            },
            Case {
                name: "32 same length rewritten right after the first parse, old mtime",
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script { after_first: hook(move || reword(&session, Duration::ZERO)), ..Script::default() }
                },
                ..base
            },
            Case {
                name: "33 between: a line added, mtime set an hour back (clock went back)",
                script: |env: &Env| {
                    let session = env.session.clone();
                    let old = mtime(&session.transcript);
                    Script {
                        between: hook(move || {
                            session.append("late");
                            set_mtime(&session.transcript, old - Duration::from_secs(3600));
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "40 between: same bytes in a new inode, old mtime",
                script: |env: &Env| {
                    let session = env.session.clone();
                    let old = mtime(&session.transcript);
                    Script {
                        between: hook(move || {
                            new_inode(&session.transcript);
                            set_mtime(&session.transcript, old);
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "41 new inode right after the first parse, old mtime",
                script: |env: &Env| {
                    let session = env.session.clone();
                    let old = mtime(&session.transcript);
                    Script {
                        after_first: hook(move || {
                            new_inode(&session.transcript);
                            set_mtime(&session.transcript, old);
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "42 between: deleted and written again with the same bytes",
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script {
                        between: hook(move || {
                            let bytes = fs::read(&session.transcript).unwrap();
                            fs::remove_file(&session.transcript).unwrap();
                            fs::write(&session.transcript, bytes).unwrap();
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "43 between: deleted and written again with one more line",
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script {
                        between: hook(move || {
                            let bytes = fs::read(&session.transcript).unwrap();
                            fs::remove_file(&session.transcript).unwrap();
                            fs::write(&session.transcript, bytes).unwrap();
                            session.append("late");
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "44 between: deleted for good",
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script { between: hook(move || fs::remove_file(&session.transcript).unwrap()), ..Script::default() }
                },
                ..base
            },
            Case {
                name: "45 deleted right after the first parse, back between the passes",
                script: |env: &Env| {
                    let (a, b) = (env.session.clone(), env.session.clone());
                    let bytes = fs::read(&a.transcript).unwrap();
                    Script {
                        after_first: hook(move || fs::remove_file(&a.transcript).unwrap()),
                        between: hook(move || fs::write(&b.transcript, &bytes).unwrap()),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "46 between: the same id appears in a project directory sorting first",
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script {
                        between: hook(move || {
                            let projects = session.transcript.parent().unwrap().parent().unwrap();
                            let first = projects.join("-a-first");
                            fs::create_dir_all(&first).unwrap();
                            let text = fs::read_to_string(&session.transcript).unwrap();
                            let name = session.transcript.file_name().unwrap();
                            fs::write(first.join(name), text.replace("hello", "other")).unwrap();
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "47 between: cannot be read any more (mode 000)",
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script {
                        between: hook(move || {
                            use std::os::unix::fs::PermissionsExt;
                            fs::set_permissions(&session.transcript, fs::Permissions::from_mode(0)).unwrap();
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "50 between: a first sub-agent transcript appears",
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script {
                        between: hook(move || drop(session.write_subagent("agent-a1.jsonl", &sub_rows(7, 2)))),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "51 a sub-agent transcript appears right before the first parse",
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script {
                        before_first: hook(move || drop(session.write_subagent("agent-a1.jsonl", &sub_rows(7, 2)))),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "52 a sub-agent transcript appears right after the first parse",
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script {
                        after_first: hook(move || drop(session.write_subagent("agent-a1.jsonl", &sub_rows(7, 2)))),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "53 between: the sub-agent writes two more rows",
                make: with_subagent,
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script {
                        between: hook(move || drop(session.write_subagent("agent-a1.jsonl", &sub_rows(7, 4)))),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "54 between: sub-agent rewritten, same length, old mtime",
                make: with_subagent,
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script {
                        between: hook(move || {
                            let path = subagent(&session, "agent-a1.jsonl");
                            let old = mtime(&path);
                            fs::write(&path, sub_rows(9, 2)).unwrap();
                            set_mtime(&path, old);
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "55 between: a second sub-agent transcript appears",
                make: with_subagent,
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script {
                        between: hook(move || drop(session.write_subagent("agent-b2.jsonl", &sub_rows(5, 1)))),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "56 between: the sub-agent transcript is deleted",
                make: with_subagent,
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script {
                        between: hook(move || fs::remove_file(subagent(&session, "agent-a1.jsonl")).unwrap()),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "57 between: a file the parser does not read appears beside the sub-agent",
                reads: 1,
                make: with_subagent,
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script {
                        between: hook(move || drop(session.write_subagent("agent-a1.meta.json", "{}"))),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "58 between: a sub-agent transcript one directory further down",
                reads: 1,
                make: with_subagent,
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script {
                        between: hook(move || {
                            let below = subagent(&session, "workflows");
                            fs::create_dir_all(&below).unwrap();
                            fs::write(below.join("agent-c3.jsonl"), sub_rows(11, 2)).unwrap();
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "59 the sub-agent transcript cannot be read (mode 000) from the start",
                make: || {
                    use std::os::unix::fs::PermissionsExt;
                    let session = with_subagent();
                    let path = subagent(&session, "agent-a1.jsonl");
                    fs::set_permissions(path, fs::Permissions::from_mode(0)).unwrap();
                    session
                },
                ..base
            },
            Case {
                name: "60 between: the whole store removed",
                script: |env: &Env| {
                    let root = env.root.clone();
                    Script { between: hook(move || fs::remove_dir_all(&root).unwrap()), ..Script::default() }
                },
                ..base
            },
            Case {
                name: "61 between: the saved record removed, the rest left",
                script: |env: &Env| {
                    let root = env.root.clone();
                    Script {
                        between: hook(move || fs::remove_file(stored_dir(&root).join("conversation.jsonl")).unwrap()),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "62 between: the raw copy removed, the record left",
                reads: 1,
                same: false,
                script: |env: &Env| {
                    let root = env.root.clone();
                    Script {
                        between: hook(move || {
                            let files = files_under(&stored_dir(&root).join("raw"));
                            assert_eq!(files.len(), 1, "one raw copy");
                            fs::remove_file(&files[0]).unwrap();
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "63 between: the raw copy cut short, the record left",
                reads: 1,
                same: false,
                script: |env: &Env| {
                    let root = env.root.clone();
                    Script {
                        between: hook(move || {
                            let files = files_under(&stored_dir(&root).join("raw"));
                            assert_eq!(files.len(), 1, "one raw copy");
                            fs::write(&files[0], b"cut").unwrap();
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "64 between: the saved record cut down to its first line",
                reads: 1,
                same: false,
                script: |env: &Env| {
                    let root = env.root.clone();
                    Script {
                        between: hook(move || {
                            let record = stored_dir(&root).join("conversation.jsonl");
                            let text = fs::read_to_string(&record).unwrap();
                            let first = text.lines().next().unwrap();
                            fs::write(&record, format!("{first}\n")).unwrap();
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "65 between: the saved record overwritten with rubbish",
                reads: 1,
                script: |env: &Env| {
                    let root = env.root.clone();
                    Script {
                        between: hook(move || {
                            fs::write(stored_dir(&root).join("conversation.jsonl"), b"rubbish\n").unwrap()
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "66 the first save fails half way (raw is a file), put right between",
                earlier: Some(|session: &Session| {
                    session.append("more");
                    session.append("sure");
                }),
                script: |env: &Env| {
                    let (a, b) = (env.root.clone(), env.root.clone());
                    Script {
                        after_first: hook(move || {
                            let raw = stored_dir(&a).join("raw");
                            fs::rename(&raw, raw.with_extension("aside")).unwrap();
                            fs::write(&raw, b"in the way").unwrap();
                        }),
                        between: hook(move || {
                            let raw = stored_dir(&b).join("raw");
                            fs::remove_file(&raw).unwrap();
                            fs::rename(raw.with_extension("aside"), &raw).unwrap();
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "67 between: a saved picture removed",
                reads: 1,
                same: false,
                make: with_image,
                script: |env: &Env| {
                    let root = env.root.clone();
                    Script {
                        between: hook(move || {
                            let files = files_under(&stored_dir(&root).join("attachments"));
                            assert_eq!(files.len(), 1, "one picture saved");
                            fs::remove_file(&files[0]).unwrap();
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case { name: "70 the turns are stamped later than now (clock went back)", make: future_stamps, ..base },
            Case { name: "71 a row without a time (stamped when read)", make: no_stamps, compare: false, ..base },
            Case {
                name: "80 times cannot tell: between, same length rewritten in place",
                make: coarse,
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script { between: hook(move || reword(&session, Duration::ZERO)), ..Script::default() }
                },
                ..base
            },
            Case {
                name: "81 times cannot tell: between, a line added and cut off again",
                reads: 1,
                make: coarse,
                script: |env: &Env| {
                    let session = env.session.clone();
                    let len = session.size();
                    Script {
                        between: hook(move || {
                            session.append("gone again");
                            set_len(&session.transcript, len);
                        }),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "82 times cannot tell: a line added after the first parse, cut off between",
                reads: 1,
                same: false,
                make: coarse,
                script: |env: &Env| {
                    let (a, b) = (env.session.clone(), env.session.clone());
                    let len = a.size();
                    Script {
                        after_first: hook(move || a.append("gone again")),
                        between: hook(move || set_len(&b.transcript, len)),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "83 times cannot tell: the last line cut off after the first parse, put back between",
                reads: 1,
                same: false,
                make: coarse,
                script: |env: &Env| {
                    let (a, b) = (env.session.clone(), env.session.clone());
                    let at = last_line_at(&a.transcript);
                    let tail = fs::read(&a.transcript).unwrap()[at..].to_vec();
                    Script {
                        after_first: hook(move || set_len(&a.transcript, at as u64)),
                        between: hook(move || append_bytes(&b.transcript, &tail)),
                        ..Script::default()
                    }
                },
                ..base
            },
            Case {
                name: "84 times cannot tell: grows between the passes",
                make: coarse,
                script: |env: &Env| {
                    let session = env.session.clone();
                    Script { between: hook(move || session.append("late")), ..Script::default() }
                },
                ..base
            },
            Case {
                name: "85 times cannot tell: same length rewritten right after the first parse, back between",
                reads: 1,
                same: false,
                make: coarse,
                script: |env: &Env| {
                    let (a, b) = (env.session.clone(), env.session.clone());
                    let bytes = fs::read(&a.transcript).unwrap();
                    Script {
                        after_first: hook(move || reword(&a, Duration::ZERO)),
                        between: hook(move || fs::write(&b.transcript, &bytes).unwrap()),
                        ..Script::default()
                    }
                },
                ..base
            },
        ]
    }

    /// One pass the way both were before: read the row, then save in full.
    async fn old_pass(turn: &Turn, after_row: &dyn Fn()) {
        let Ok(row) = conversation_service::get_by_id(&turn.db.conn, turn.conversation).await else {
            return;
        };
        let target = Target::from(&row);
        after_row();
        let _ = save_pass(&turn.db.conn, &turn.root(), target, true, turn.build(), None, false).await;
    }

    /// Every file of the store by a name that does not depend on where the
    /// transcript lies, and without the time a rewrite was noticed.
    fn store(root: &Path) -> BTreeMap<String, Vec<u8>> {
        if !root.exists() {
            return BTreeMap::new();
        }
        tree(root)
            .into_iter()
            .map(|(path, bytes)| {
                let mut parts: Vec<String> = path
                    .strip_prefix(root)
                    .unwrap()
                    .components()
                    .map(|part| part.as_os_str().to_string_lossy().into_owned())
                    .collect();
                if parts.len() == 4 && parts[1] == "raw" {
                    parts[2] = "KEY".to_string();
                }
                let name = parts.join("/");
                let bytes = if name.ends_with("conversation.jsonl") {
                    record(&bytes)
                } else {
                    bytes
                };
                (name, bytes)
            })
            .collect()
    }

    fn record(bytes: &[u8]) -> Vec<u8> {
        let text = String::from_utf8_lossy(bytes);
        let lines: Vec<String> = text
            .lines()
            .map(|line| match serde_json::from_str::<Value>(line) {
                Ok(mut row) if row.get("segment").is_some() => {
                    row["segment"]["time"] = "T".into();
                    row.to_string()
                }
                Ok(mut row) if row.get("raw").is_some_and(Value::is_object) => {
                    let mut digests: Vec<Value> =
                        row["raw"].as_object().unwrap().values().cloned().collect();
                    digests.sort_by_key(|digest| digest.to_string());
                    row["raw"] = Value::Array(digests);
                    row.to_string()
                }
                _ => line.to_string(),
            })
            .collect();
        lines.join("\n").into_bytes()
    }

    async fn run(case: Case, new_way: bool) -> Outcome {
        let mut turn = Turn::of((case.make)()).await;
        if let Some(earlier) = case.earlier {
            old_pass(&turn, &|| {}).await;
            earlier(&turn.session);
        }
        let env = Env {
            session: turn.session.clone(),
            root: turn.root(),
            keep: Arc::default(),
        };
        let script = (case.script)(&env);
        let errors: Arc<Mutex<Vec<String>>> = Arc::default();
        let fired: Arc<Mutex<String>> = Arc::default();
        let guard = |label: char, hook: Option<Hook>| -> Hook {
            let (errors, fired) = (errors.clone(), fired.clone());
            match hook {
                None => Arc::new(|| {}) as Hook,
                Some(hook) => once(move || {
                    fired.lock().unwrap().push(label);
                    if let Err(panic) = catch_unwind(AssertUnwindSafe(|| hook())) {
                        errors.lock().unwrap().push(format!("{label}: {}", said(&panic)));
                    }
                }),
            }
        };
        turn.before = guard('B', script.before_first);
        turn.after = guard('A', script.after_first);
        let between = guard('M', script.between);
        let reads = if new_way {
            turn.passes(|| between()).await
        } else {
            turn.reads.store(0, Ordering::SeqCst);
            old_pass(&turn, &|| {}).await;
            old_pass(&turn, &|| between()).await;
            turn.reads.load(Ordering::SeqCst)
        };
        let count = conversation::Entity::find_by_id(turn.conversation)
            .one(&turn.db.conn)
            .await
            .unwrap()
            .map_or(-1, |row| row.message_count);
        let outcome = Outcome {
            reads,
            tree: store(&turn.root()),
            count,
            fired: fired.lock().unwrap().clone(),
            errors: errors.lock().unwrap().clone(),
        };
        outcome
    }

    /// Where two stores differ, in a line.
    fn difference(new: &BTreeMap<String, Vec<u8>>, old: &BTreeMap<String, Vec<u8>>) -> String {
        let mut out = String::new();
        for name in new.keys().filter(|name| !old.contains_key(*name)) {
            write!(out, " only-new:{name}").unwrap();
        }
        for name in old.keys().filter(|name| !new.contains_key(*name)) {
            write!(out, " only-old:{name}").unwrap();
        }
        for (name, bytes) in new {
            let Some(other) = old.get(name) else { continue };
            if bytes == other {
                continue;
            }
            let short = name.rsplit('/').next().unwrap_or(name);
            write!(out, " differs:{short}({}b new, {}b old", bytes.len(), other.len()).unwrap();
            if short == "conversation.jsonl" {
                let (a, b) = (String::from_utf8_lossy(bytes), String::from_utf8_lossy(other));
                let (a, b): (Vec<&str>, Vec<&str>) = (a.lines().collect(), b.lines().collect());
                write!(out, "; {} lines new, {} old", a.len(), b.len()).unwrap();
                let at = a.iter().zip(&b).position(|(x, y)| x != y).unwrap_or(a.len().min(b.len()));
                let from = match (a.get(at), b.get(at)) {
                    (Some(x), Some(y)) => x
                        .chars()
                        .zip(y.chars())
                        .position(|(p, q)| p != q)
                        .unwrap_or(0)
                        .saturating_sub(30),
                    _ => 0,
                };
                let show = |lines: &[&str]| -> String {
                    lines.get(at).map_or("-".to_string(), |line| {
                        line.chars().skip(from).take(110).collect()
                    })
                };
                write!(out, "; line {at}: new[{}] old[{}]", show(&a), show(&b)).unwrap();
            }
            out.push(')');
        }
        out
    }

    async fn row(case: Case) -> (bool, String) {
        let new = AssertUnwindSafe(run(case, true)).catch_unwind().await;
        let old = AssertUnwindSafe(run(case, false)).catch_unwind().await;
        let (new, old) = match (new, old) {
            (Ok(new), Ok(old)) => (new, old),
            (new, old) => {
                let why = |outcome: &Result<Outcome, Box<dyn std::any::Any + Send>>| match outcome {
                    Ok(_) => "ok".to_string(),
                    Err(panic) => said(panic),
                };
                return (false, format!("BROKEN | {} | new: {} | old: {}", case.name, why(&new), why(&old)));
            }
        };
        let same = !case.compare || (new.tree == old.tree && new.count == old.count);
        let as_expected = new.reads == case.reads
            && same == case.same
            && old.reads == 2
            && new.errors.is_empty()
            && old.errors.is_empty()
            && new.fired == old.fired;
        let mut line = format!(
            "{} | {} | reads new {} (expected {}) old {} | store {} (expected {}) | files {} | count {}/{} | hooks {}/{}",
            if as_expected { "as expected" } else { "NOT EXPECTED" },
            case.name,
            new.reads,
            case.reads,
            old.reads,
            if !case.compare { "not compared" } else if new.tree == old.tree { "same" } else { "DIFFERENT" },
            if case.same { "same" } else { "different" },
            new.tree.len(),
            new.count,
            old.count,
            new.fired,
            old.fired,
        );
        if case.compare && new.tree != old.tree {
            write!(line, " |{}", difference(&new.tree, &old.tree)).unwrap();
        }
        for error in new.errors.iter().chain(&old.errors) {
            write!(line, " | HOOK FAILED {error}").unwrap();
        }
        (as_expected, line)
    }

    /// The agent's settings move to another directory between the passes; the
    /// same session id is there with one message more.
    async fn settings_move(new_way: bool) -> (usize, BTreeMap<String, Vec<u8>>) {
        let turn = Turn::of(plain()).await;
        let elsewhere = write_session(&["hi", "hello", "more"]);
        let target = || Target {
            conversation_id: turn.conversation,
            agent: AgentType::ClaudeCode,
            session: Some(turn.session.id.clone()),
        };
        turn.reads.store(0, Ordering::SeqCst);
        let first = save_pass(&turn.db.conn, &turn.root(), target(), true, turn.build(), None, new_way)
            .await
            .unwrap()
            .1;
        turn.use_config_of(&elsewhere).await;
        let _ = save_pass(&turn.db.conn, &turn.root(), target(), true, turn.build(), first, false).await;
        (turn.reads.load(Ordering::SeqCst), store(&turn.root()))
    }

    /// `/clear` between the passes: the row names another session, written
    /// beside the first with the same messages.
    async fn session_moves(new_way: bool) -> (usize, BTreeMap<String, Vec<u8>>) {
        let turn = Turn::of(plain()).await;
        let other = "0f1e2d3c-4b5a-4968-8776-655443322110";
        let target = |session: &str| Target {
            conversation_id: turn.conversation,
            agent: AgentType::ClaudeCode,
            session: Some(session.to_string()),
        };
        turn.reads.store(0, Ordering::SeqCst);
        let first = save_pass(&turn.db.conn, &turn.root(), target(&turn.session.id), true, turn.build(), None, new_way)
            .await
            .unwrap()
            .1;
        let text = fs::read_to_string(&turn.session.transcript).unwrap();
        let moved = turn.session.transcript.with_file_name(format!("{other}.jsonl"));
        fs::write(moved, text.replace(&turn.session.id, other)).unwrap();
        let _ = save_pass(&turn.db.conn, &turn.root(), target(other), true, turn.build(), first, false).await;
        (turn.reads.load(Ordering::SeqCst), store(&turn.root()))
    }

    /// Two turns of one conversation ending close together: their passes run
    /// side by side. The old way is four full saves.
    async fn side_by_side(new_way: bool) -> (usize, BTreeMap<String, Vec<u8>>) {
        let turn = Turn::of(longer()).await;
        turn.reads.store(0, Ordering::SeqCst);
        if new_way {
            let passes = || {
                let pending = Arc::new(Mutex::new(HashSet::from([turn.conversation])));
                save_passes(
                    turn.db.conn.clone(),
                    turn.root(),
                    turn.conversation,
                    pending,
                    [Duration::from_millis(15); 2],
                    |_| turn.build(),
                )
            };
            tokio::join!(passes(), passes());
        } else {
            for _ in 0..4 {
                old_pass(&turn, &|| {}).await;
            }
        }
        (turn.reads.load(Ordering::SeqCst), store(&turn.root()))
    }

    /// Fails on purpose: the table is what the run is for.
    #[tokio::test]
    async fn review7_table() {
        let mut table = String::from("\nREVIEW7-TABLE-BEGIN\n");
        let mut unexpected = 0;
        let mut stuck = false;
        for case in cases() {
            // Straight to the terminal, past the test harness: a case that
            // never comes back still leaves its name and the rows before it.
            let name = case.name;
            let _ = writeln!(std::io::stderr(), "REVIEW7-START {name}");
            let began = std::time::Instant::now();
            let limit = Duration::from_secs(120);
            let (as_expected, line) = match tokio::time::timeout(limit, row(case)).await {
                Ok(done) => done,
                Err(_) => {
                    stuck = true;
                    (false, format!("TIMEOUT | {name}"))
                }
            };
            let took = began.elapsed().as_millis();
            let _ = writeln!(std::io::stderr(), "REVIEW7-ROW {line} | {took} ms");
            unexpected += usize::from(!as_expected);
            writeln!(table, "{line}").unwrap();
            if stuck {
                // What hangs keeps its thread; the runtime would wait for it.
                let _ = writeln!(std::io::stderr(), "REVIEW7-STUCK after {name}");
                std::process::exit(3);
            }
        }
        type Way = (usize, BTreeMap<String, Vec<u8>>);
        let mut pair = |name: &str, expected: usize, new: Result<Way, Box<dyn std::any::Any + Send>>, old: Result<Way, Box<dyn std::any::Any + Send>>| {
            let line = match (new, old) {
                (Ok(new), Ok(old)) => {
                    let ok = new.0 == expected && new.1 == old.1;
                    unexpected += usize::from(!ok);
                    format!(
                        "{} | {name} | reads new {} (expected {expected}) old {} | store {} | files {}{}",
                        if ok { "as expected" } else { "NOT EXPECTED" },
                        new.0,
                        old.0,
                        if new.1 == old.1 { "same".to_string() } else { "DIFFERENT".to_string() },
                        new.1.len(),
                        if new.1 == old.1 { String::new() } else { format!(" |{}", difference(&new.1, &old.1)) },
                    )
                }
                (new, old) => {
                    unexpected += 1;
                    let why = |way: &Result<Way, Box<dyn std::any::Any + Send>>| match way {
                        Ok(_) => "ok".to_string(),
                        Err(panic) => said(panic),
                    };
                    format!("BROKEN | {name} | new: {} | old: {}", why(&new), why(&old))
                }
            };
            writeln!(table, "{line}").unwrap();
        };
        let _ = writeln!(std::io::stderr(), "REVIEW7-START 90");
        let ninety = (
            AssertUnwindSafe(settings_move(true)).catch_unwind().await,
            AssertUnwindSafe(settings_move(false)).catch_unwind().await,
        );
        let _ = writeln!(std::io::stderr(), "REVIEW7-START 91");
        let ninety_one = (
            AssertUnwindSafe(session_moves(true)).catch_unwind().await,
            AssertUnwindSafe(session_moves(false)).catch_unwind().await,
        );
        let _ = writeln!(std::io::stderr(), "REVIEW7-START 92");
        let ninety_two = (
            AssertUnwindSafe(side_by_side(true)).catch_unwind().await,
            AssertUnwindSafe(side_by_side(false)).catch_unwind().await,
        );
        let _ = writeln!(std::io::stderr(), "REVIEW7-START end");
        pair(
            "90 the agent's settings point elsewhere between the passes",
            2,
            ninety.0,
            ninety.1,
        );
        pair(
            "91 the row names another session for the second pass",
            2,
            ninety_one.0,
            ninety_one.1,
        );
        pair(
            "92 two turns of one conversation saved side by side",
            2,
            ninety_two.0,
            ninety_two.1,
        );
        writeln!(table, "REVIEW7-TABLE-END unexpected={unexpected}").unwrap();
        let _ = writeln!(std::io::stderr(), "{table}");
        panic!("{table}");
    }
}
