use std::fs;
use std::path::{Path, PathBuf};

use crate::models::{AgentType, ConversationDetail};
use crate::parsers::{
    acp_native::AcpNativeParser, antigravity::AntigravityParser, claude::ClaudeParser,
    cline::ClineParser, codebuddy::CodeBuddyParser, codex::CodexParser, cursor::CursorParser,
    deepseek::DeepSeekParser, gemini::GeminiParser, grok::GrokParser, hermes::HermesParser,
    kimi_code::KimiCodeParser, kiro::KiroParser, openclaw::OpenClawParser,
    opencode::OpenCodeParser, pi::PiParser, qoder::QoderParser, AgentParser,
};
fn fixture(agent: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join("tool_images")
        .join(agent)
}

fn copy_tree(from: &Path, to: &Path) {
    fs::create_dir_all(to).expect("create dir");
    for entry in fs::read_dir(from).expect("read fixture dir") {
        let entry = entry.expect("dir entry");
        let target = to.join(entry.file_name());
        if entry.file_type().expect("file type").is_dir() {
            copy_tree(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), &target).expect("copy fixture file");
        }
    }
}

/// A temp dir holding a copy of `<agent>/base/` (when the sample has one).
fn staged(agent: &str) -> tempfile::TempDir {
    let temp = tempfile::tempdir().expect("tempdir");
    let base = fixture(agent).join("base");
    if base.is_dir() {
        copy_tree(&base, temp.path());
    }
    temp
}

/// Builds a SQLite store from a committed `.sql` sample (no binary dbs in git).
fn build_db(agent: &str, sql_file: &str, db_path: &Path) {
    let sql = fs::read_to_string(fixture(agent).join(sql_file)).expect("read sql sample");
    if let Some(parent) = db_path.parent() {
        fs::create_dir_all(parent).expect("create db dir");
    }
    let conn = rusqlite::Connection::open(db_path).expect("open sqlite");
    conn.execute_batch(&sql).expect("load sql sample");
}

fn history_file(root: &Path) -> PathBuf {
    let files: Vec<_> = walkdir::WalkDir::new(root)
        .into_iter()
        .map(Result::unwrap)
        .filter(|entry| entry.file_name() == "conversation.jsonl")
        .map(|entry| entry.into_path())
        .collect();
    assert_eq!(files.len(), 1);
    files.into_iter().next().unwrap()
}

fn check_count(file: &Path, expected: usize) {
    let output = std::process::Command::new("python3")
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/read-history.py"))
        .arg(file)
        .output()
        .expect("run independent reader");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        String::from_utf8(output.stdout)
            .unwrap()
            .trim()
            .parse::<usize>()
            .unwrap(),
        expected
    );
}

fn restored(root: &Path, detail: &ConversationDetail) -> ConversationDetail {
    super::read(root, detail.summary.agent_type, &detail.summary.id).unwrap()
}

fn roundtrip(detail: ConversationDetail) {
    let temp = tempfile::tempdir().unwrap();
    assert!(!detail.turns.is_empty());
    super::save(temp.path(), &detail, &[]).unwrap();
    let actual = restored(temp.path(), &detail);
    assert_eq!(
        serde_json::to_value(actual).unwrap(),
        serde_json::to_value(&detail).unwrap()
    );
    check_count(&history_file(temp.path()), detail.turns.len());
}

#[test]
fn claude_roundtrip() {
    let t = staged("claude");
    let detail = ClaudeParser::with_base_dir(t.path().to_path_buf())
        .get_conversation("audit-claude-001")
        .expect("claude detail");
    roundtrip(detail);
}

#[test]
fn codex_roundtrip() {
    let t = staged("codex");
    let detail = CodexParser::with_base_dir(t.path().to_path_buf())
        .get_conversation("audit-codex-001")
        .expect("codex detail");
    roundtrip(detail);
}

#[test]
fn acp_native_roundtrip() {
    let t = staged("acp_native");
    let agent = AgentType::custom("audit-acp").expect("custom agent type");
    let detail = AcpNativeParser::new_in(agent, t.path().to_path_buf())
        .get_conversation("audit-acp-001")
        .expect("acp native detail");
    roundtrip(detail);
}

#[test]
fn opencode_roundtrip() {
    let t = staged("opencode");
    build_db("opencode", "opencode.sql", &t.path().join("opencode.db"));
    let detail = OpenCodeParser::with_base_dir(t.path().to_path_buf())
        .get_conversation("audit-opencode-001")
        .expect("opencode detail");
    roundtrip(detail);
}

#[test]
fn gemini_roundtrip() {
    let t = staged("gemini");
    let detail = GeminiParser::with_base_dir(t.path().to_path_buf())
        .get_conversation("audit-gemini-001")
        .expect("gemini detail");
    roundtrip(detail);
}

#[test]
fn cursor_roundtrip() {
    let t = staged("cursor");
    let chats = t.path().join("chats");
    build_db(
        "cursor",
        "store.sql",
        &chats
            .join("d41d8cd98f00b204e9800998ecf8427e")
            .join("audit-cursor-001")
            .join("store.db"),
    );
    let detail = CursorParser::with_base_dir(chats)
        .get_conversation("audit-cursor-001")
        .expect("cursor detail");
    roundtrip(detail);
}

#[test]
fn pi_roundtrip() {
    let t = staged("pi");
    let detail = PiParser::with_base_dir(t.path().to_path_buf())
        .get_conversation("audit-pi-001")
        .expect("pi detail");
    roundtrip(detail);
}

#[test]
fn grok_roundtrip() {
    let t = staged("grok");
    let detail = GrokParser::with_base_dir(t.path().to_path_buf())
        .get_conversation("audit-grok-001")
        .expect("grok detail");
    roundtrip(detail);
}

#[test]
fn cline_roundtrip() {
    let t = staged("cline");
    let parser = ClineParser::with_base_dir(t.path().to_path_buf());
    let detail = parser
        .get_conversation("audit-cline-001")
        .expect("cline detail");
    roundtrip(detail);
}

#[test]
fn kimi_roundtrip() {
    let t = staged("kimi");
    let detail = KimiCodeParser::with_base_dir(t.path().join("sessions"))
        .get_conversation("audit-kimi-001")
        .expect("kimi detail");
    roundtrip(detail);
}

#[test]
fn kiro_roundtrip() {
    let t = staged("kiro");
    let detail = KiroParser::with_base_dir(t.path().to_path_buf())
        .get_conversation("audit-kiro-001")
        .expect("kiro detail");
    roundtrip(detail);
}

#[test]
fn qoder_roundtrip() {
    let t = staged("qoder");
    let detail = QoderParser::with_base_dir(t.path().join("projects"))
        .get_conversation("audit-qoder-001")
        .expect("qoder detail");
    roundtrip(detail);
}

#[test]
fn codebuddy_roundtrip() {
    let t = staged("codebuddy");
    let detail = CodeBuddyParser::with_base_dir(t.path().join("projects"))
        .get_conversation("audit-codebuddy-001")
        .expect("codebuddy detail");
    roundtrip(detail);
}

#[test]
fn hermes_roundtrip() {
    let t = staged("hermes");
    build_db("hermes", "state.sql", &t.path().join("state.db"));
    let detail = HermesParser::with_base_dir(t.path().to_path_buf())
        .get_conversation("audit-hermes-001")
        .expect("hermes detail");
    roundtrip(detail);
}

#[test]
fn deepseek_roundtrip() {
    let t = staged("deepseek");
    let detail = DeepSeekParser::with_base_dir(t.path().to_path_buf())
        .get_conversation("audit-deepseek-001")
        .expect("deepseek detail");
    roundtrip(detail);
}

#[test]
fn openclaw_roundtrip() {
    let t = staged("openclaw");
    let detail = OpenClawParser::with_base_dir(t.path().to_path_buf())
        .get_conversation("main/audit-openclaw-001")
        .expect("openclaw detail");
    roundtrip(detail);
}

#[test]
fn antigravity_roundtrip() {
    let t = staged("antigravity");
    build_db(
        "antigravity",
        "audit-agy-001.sql",
        &t.path().join("audit-agy-001.db"),
    );
    let detail = AntigravityParser::with_base_dir(t.path().to_path_buf())
        .get_conversation("audit-agy-001")
        .expect("antigravity detail");
    roundtrip(detail);
}

#[test]
fn rewritten_history_aligns_then_preserves_unmatched_segment() {
    use crate::models::ContentBlock;
    let source = staged("claude");
    let mut detail = ClaudeParser::with_base_dir(source.path().to_owned())
        .get_conversation("audit-claude-001")
        .unwrap();
    let template = detail.turns[0].clone();
    let turn = |id: usize, text: &str| {
        let mut turn = template.clone();
        turn.id = format!("turn-{id}");
        turn.timestamp = chrono::DateTime::UNIX_EPOCH;
        turn.completed_at = None;
        turn.blocks = vec![ContentBlock::Text {
            text: text.to_owned(),
        }];
        turn
    };
    let archive = tempfile::tempdir().unwrap();
    let root = archive.path();
    detail.turns = vec![turn(0, "first"), turn(1, "second"), turn(2, "third")];
    let mut expected = detail.turns.clone();
    super::save(root, &detail, &[]).unwrap();
    let file = history_file(root);
    let original = fs::read_to_string(&file).unwrap();

    // The parser renumbered the surviving turn and supplies no real timestamp.
    detail.turns = vec![turn(0, "third"), turn(1, "fourth")];
    expected.push(detail.turns[1].clone());
    super::save(root, &detail, &[]).unwrap();
    let aligned = fs::read_to_string(&file).unwrap();
    assert_eq!(aligned.lines().count(), original.lines().count() + 1);

    detail.turns = vec![turn(0, "unrelated")];
    expected.extend(detail.turns.clone());
    super::save(root, &detail, &[]).unwrap();
    let segmented = fs::read_to_string(&file).unwrap();
    assert_eq!(segmented.lines().count(), aligned.lines().count() + 2);
    super::save(root, &detail, &[]).unwrap();
    assert_eq!(
        segmented.lines().count(),
        fs::read_to_string(&file).unwrap().lines().count()
    );
    assert_eq!(
        serde_json::to_value(restored(root, &detail).turns).unwrap(),
        serde_json::to_value(&expected).unwrap()
    );
    check_count(&file, expected.len());
}

#[test]
fn truncated_source_keeps_count_and_case_variant_agents_stay_apart() {
    let source = staged("acp_native");
    let lower = AgentType::custom("audit-acp").unwrap();
    let mut detail = AcpNativeParser::new_in(lower, source.path().to_path_buf())
        .get_conversation("audit-acp-001")
        .unwrap();
    let archive = tempfile::tempdir().unwrap();
    let root = archive.path();
    super::save(root, &detail, &[]).unwrap();
    let total = detail.turns.len();
    assert!(total > 1);

    detail.turns.drain(..total - 1);
    detail.summary.message_count = 1;
    super::save(root, &detail, &[]).unwrap();
    let back = restored(root, &detail);
    assert_eq!(back.turns.len(), total);
    assert_eq!(back.summary.message_count, total as u32);

    let mut upper = detail.clone();
    upper.summary.agent_type = AgentType::custom("Audit-ACP").unwrap();
    super::save(root, &upper, &[]).unwrap();
    assert_eq!(restored(root, &upper).turns.len(), 1);
    assert_ne!(
        super::directory(root, lower, "x")
            .file_name()
            .unwrap()
            .to_ascii_lowercase(),
        super::directory(root, upper.summary.agent_type, "x")
            .file_name()
            .unwrap()
            .to_ascii_lowercase()
    );
}

#[test]
fn record_header_names_the_raw_revision_it_was_saved_with() {
    let source = staged("acp_native");
    let agent = AgentType::custom("audit-acp").unwrap();
    let detail = AcpNativeParser::new_in(agent, source.path().to_path_buf())
        .get_conversation("audit-acp-001")
        .unwrap();
    let archive = tempfile::tempdir().unwrap();
    let root = archive.path();
    let raw_file = source.path().join("raw.jsonl");
    for bytes in [b"first".as_slice(), b"first, longer", b"rewritten"] {
        fs::write(&raw_file, bytes).unwrap();
        super::save(root, &detail, std::slice::from_ref(&raw_file)).unwrap();
        let file = history_file(root);
        let header: serde_json::Value =
            serde_json::from_str(fs::read_to_string(&file).unwrap().lines().next().unwrap())
                .unwrap();
        let raw = header["raw"].as_object().unwrap();
        assert_eq!(raw.len(), 1);
        let (key, digest) = raw.iter().next().unwrap();
        let revision = file
            .parent()
            .unwrap()
            .join("raw")
            .join(key)
            .join(digest.as_str().unwrap());
        assert_eq!(fs::read(revision).unwrap(), bytes);
    }
    let versions = fs::read_dir(history_file(root).parent().unwrap().join("raw"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    // "first" is a prefix of its successor and was dropped; the rewrite kept it.
    assert_eq!(fs::read_dir(versions).unwrap().count(), 2);
}

#[test]
fn a_reader_holding_the_shared_lock_keeps_its_named_revision() {
    use sha2::Digest as _;
    let source = staged("acp_native");
    let agent = AgentType::custom("audit-acp").unwrap();
    let detail = AcpNativeParser::new_in(agent, source.path().to_path_buf())
        .get_conversation("audit-acp-001")
        .unwrap();
    let archive = tempfile::tempdir().unwrap();
    let root = archive.path().to_path_buf();
    let raw_file = source.path().join("raw.jsonl");
    fs::write(&raw_file, b"first").unwrap();
    super::save(&root, &detail, std::slice::from_ref(&raw_file)).unwrap();
    let opened = super::open_raw(&root, agent, "audit-acp-001").unwrap();
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut opened.values().next().unwrap(), &mut bytes).unwrap();
    assert_eq!(bytes, b"first");

    // A reader between reading the header and opening the revision.
    let dir = history_file(&root).parent().unwrap().to_path_buf();
    let lock = fs::File::open(dir.join(".write.lock")).unwrap();
    lock.lock_shared().unwrap();
    let key = fs::read_dir(dir.join("raw"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap();
    let first = key
        .path()
        .join(format!("{:x}", sha2::Sha256::digest(b"first")));
    fs::write(&raw_file, b"first, longer").unwrap();
    let (done, finished) = std::sync::mpsc::channel();
    let writer = std::thread::spawn({
        let (root, detail, raw_file) = (root.clone(), detail.clone(), raw_file.clone());
        move || {
            let result = super::save(&root, &detail, &[raw_file]);
            done.send(()).unwrap();
            result
        }
    });
    assert!(finished
        .recv_timeout(std::time::Duration::from_millis(300))
        .is_err());
    assert_eq!(fs::read(&first).unwrap(), b"first");
    drop(lock);
    writer.join().unwrap().unwrap();
    assert!(!first.exists());
}

#[cfg(unix)]
#[test]
fn open_raw_refuses_a_symlinked_revision_directory() {
    let source = staged("acp_native");
    let agent = AgentType::custom("audit-acp").unwrap();
    let detail = AcpNativeParser::new_in(agent, source.path().to_path_buf())
        .get_conversation("audit-acp-001")
        .unwrap();
    let archive = tempfile::tempdir().unwrap();
    let root = archive.path();
    let raw_file = source.path().join("raw.jsonl");
    fs::write(&raw_file, b"inside").unwrap();
    super::save(root, &detail, std::slice::from_ref(&raw_file)).unwrap();
    let raw = history_file(root).parent().unwrap().join("raw");
    let versions = fs::read_dir(&raw).unwrap().next().unwrap().unwrap().path();
    let outside = tempfile::tempdir().unwrap();
    for (from, to) in [
        (&versions, outside.path().join("versions")),
        (&raw, outside.path().join("raw")),
    ] {
        fs::rename(from, &to).unwrap();
        std::os::unix::fs::symlink(&to, from).unwrap();
        let error = super::open_raw(root, agent, "audit-acp-001").err().unwrap();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
        fs::remove_file(from).unwrap();
        fs::rename(&to, from).unwrap();
    }
    assert!(super::open_raw(root, agent, "audit-acp-001").is_ok());
}
