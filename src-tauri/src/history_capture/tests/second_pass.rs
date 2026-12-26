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
