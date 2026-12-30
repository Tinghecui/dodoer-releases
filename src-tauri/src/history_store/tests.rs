use std::fs;
use std::path::{Path, PathBuf};

use crate::models::{AgentType, ConversationDetail, MessageTurn};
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
    // The revision named and the one named before it; "first" is gone.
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
    // Kept as the revision named before; the next growth is appended to it.
    assert_eq!(fs::read(&first).unwrap(), b"first");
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

fn text_turn(n: usize) -> MessageTurn {
    serde_json::from_value(serde_json::json!({
        "id": format!("turn-{n}"), "role": if n.is_multiple_of(2) { "user" } else { "assistant" },
        "timestamp": "2025-01-01T00:00:00Z",
        "blocks": [{"type": "text", "text": format!("message number {n}")}]
    }))
    .unwrap()
}

fn text_detail(turns: usize) -> ConversationDetail {
    serde_json::from_value(serde_json::json!({
        "summary": {
            "id": "incremental", "agent_type": "claude_code", "title": "t",
            "folder_path": null, "started_at": "2025-01-01T00:00:00Z",
            "ended_at": null, "message_count": turns, "model": null, "git_branch": null
        },
        "turns": (0..turns).map(text_turn).collect::<Vec<_>>()
    }))
    .unwrap()
}

fn texts(root: &Path) -> Vec<String> {
    super::read(root, AgentType::ClaudeCode, "incremental")
        .unwrap()
        .turns
        .iter()
        .map(|turn| match &turn.blocks[0] {
            crate::models::ContentBlock::Text { text } => text.clone(),
            other => panic!("unexpected block {other:?}"),
        })
        .collect()
}

fn expected_texts(turns: usize) -> Vec<String> {
    (0..turns).map(|n| format!("message number {n}")).collect()
}

fn save_detail(root: &Path, detail: &ConversationDetail, raw: &[PathBuf]) -> super::Written {
    super::save_measured(root, detail, raw, super::TimestampSource::Recorded).unwrap()
}

#[test]
fn a_new_turn_is_appended_and_the_header_rewritten_in_place() {
    let archive = tempfile::tempdir().unwrap();
    let root = archive.path();
    let first = save_detail(root, &text_detail(40), &[]);
    assert!(first.record.rewritten);
    let file = history_file(root);
    let before = fs::read(&file).unwrap();
    #[cfg(unix)]
    let inode = std::os::unix::fs::MetadataExt::ino(&fs::metadata(&file).unwrap());

    let detail = text_detail(41);
    let written = save_detail(root, &detail, &[]);
    assert!(!written.record.rewritten);
    let after = fs::read(&file).unwrap();
    let header_len = after.iter().position(|&b| b == b'\n').unwrap();
    let new_line = serde_json::to_vec(&detail.turns[40]).unwrap().len() + 1;
    assert_eq!(written.record.bytes, (header_len + new_line) as u64);
    // Every stored line is byte-for-byte where it was; one line was added.
    let first_line = before.iter().position(|&b| b == b'\n').unwrap();
    assert_eq!(header_len, first_line, "the header kept its room");
    assert_eq!(&after[header_len..before.len()], &before[first_line..]);
    assert_eq!(after.len(), before.len() + new_line);
    #[cfg(unix)]
    assert_eq!(
        std::os::unix::fs::MetadataExt::ino(&fs::metadata(&file).unwrap()),
        inode
    );
    assert_eq!(texts(root), expected_texts(41));
    check_count(&file, 41);
    let header: serde_json::Value = serde_json::from_slice(&after[..header_len]).unwrap();
    assert_eq!(header["source_order"].as_array().unwrap().len(), 41);

    // The same source again writes nothing at all.
    assert_eq!(save_detail(root, &detail, &[]), super::Written::default());
    assert_eq!(fs::read(&file).unwrap(), after);
}

#[test]
fn a_header_outgrowing_its_room_rewrites_the_record_once() {
    let archive = tempfile::tempdir().unwrap();
    let root = archive.path();
    save_detail(root, &text_detail(1), &[]);
    // 600 more entries in `source_order` do not fit the room left.
    let written = save_detail(root, &text_detail(600), &[]);
    assert!(written.record.rewritten);
    assert_eq!(texts(root), expected_texts(600));
    let written = save_detail(root, &text_detail(601), &[]);
    assert!(!written.record.rewritten);
    assert_eq!(texts(root), expected_texts(601));
    check_count(&history_file(root), 601);
}

#[test]
fn a_record_written_by_someone_else_is_read_again() {
    let archive = tempfile::tempdir().unwrap();
    let root = archive.path();
    save_detail(root, &text_detail(3), &[]);
    let file = history_file(root);
    // An older version rewrites the record without room after the header.
    let text = fs::read_to_string(&file).unwrap();
    let compact: Vec<String> = text
        .lines()
        .enumerate()
        .map(|(i, line)| {
            if i == 0 {
                line.trim_end().to_owned()
            } else {
                line.to_owned()
            }
        })
        .collect();
    fs::write(&file, compact.join("\n") + "\n").unwrap();
    let written = save_detail(root, &text_detail(4), &[]);
    assert!(written.record.rewritten);
    assert_eq!(texts(root), expected_texts(4));
    // And the cached fingerprints follow a file changed under the same name.
    let more = text_detail(5);
    save_detail(root, &more, &[]);
    assert_eq!(texts(root), expected_texts(5));
}

/// A save cut short after its redo file was committed: the record holds part
/// of the new line and a torn header. The next reader, or the next save,
/// finishes it; nothing stored is lost or doubled.
#[test]
fn a_save_cut_short_is_finished_by_the_next_reader_or_save() {
    for finish_by_save in [false, true] {
        let archive = tempfile::tempdir().unwrap();
        let root = archive.path();
        save_detail(root, &text_detail(10), &[]);
        let file = history_file(root);
        let dir = file.parent().unwrap().to_path_buf();
        let before = fs::read(&file).unwrap();
        save_detail(root, &text_detail(11), &[]);
        let after = fs::read(&file).unwrap();
        let header_len = before.iter().position(|&b| b == b'\n').unwrap();
        let appended = &after[before.len()..];

        let mut torn = after[..before.len()].to_vec();
        torn[..header_len / 2].copy_from_slice(&before[..header_len / 2]);
        torn.extend_from_slice(&appended[..appended.len() / 2]);
        fs::write(&file, &torn).unwrap();
        super::record::forget_cache();
        super::record::redo_for_test(
            &dir,
            before.len() as u64,
            header_len as u64,
            &after[..header_len],
            appended,
        )
        .unwrap();
        if finish_by_save {
            let written = save_detail(root, &text_detail(11), &[]);
            assert_eq!(written.record, super::RecordWrite::default());
        } else {
            assert_eq!(texts(root), expected_texts(11));
        }
        assert_eq!(fs::read(&file).unwrap(), after);
        assert!(!dir.join(super::record::REDO).exists());
        assert_eq!(texts(root), expected_texts(11));
        check_count(&file, 11);
    }
}

#[test]
fn a_save_cut_short_before_its_redo_was_committed_leaves_the_old_record() {
    let archive = tempfile::tempdir().unwrap();
    let root = archive.path();
    save_detail(root, &text_detail(10), &[]);
    let file = history_file(root);
    let dir = file.parent().unwrap().to_path_buf();
    let before = fs::read(&file).unwrap();
    // The redo's temporary file, never renamed into place.
    fs::write(dir.join(".tmpRedo01"), b"{\"base_len\":1").unwrap();
    assert_eq!(texts(root), expected_texts(10));
    assert_eq!(fs::read(&file).unwrap(), before);
    save_detail(root, &text_detail(11), &[]);
    assert_eq!(texts(root), expected_texts(11));
}

#[test]
fn a_stale_redo_for_a_replaced_record_is_dropped() {
    let archive = tempfile::tempdir().unwrap();
    let root = archive.path();
    save_detail(root, &text_detail(10), &[]);
    let file = history_file(root);
    let dir = file.parent().unwrap().to_path_buf();
    let len = fs::metadata(&file).unwrap().len();
    // Written for a record whose header room was elsewhere.
    super::record::redo_for_test(&dir, len, 7, b"{}", b"{\"segment\":1}\n").unwrap();
    let before = fs::read(&file).unwrap();
    assert_eq!(texts(root), expected_texts(10));
    assert_eq!(fs::read(&file).unwrap(), before);
    assert!(!dir.join(super::record::REDO).exists());
}

#[test]
fn raw_revision_of_a_growing_transcript_is_appended_to() {
    let source = tempfile::tempdir().unwrap();
    let raw_file = source.path().join("session.jsonl");
    let archive = tempfile::tempdir().unwrap();
    let root = archive.path();
    let mut content = String::new();
    let mut raw_written = Vec::new();
    for turns in 1..=5usize {
        content.push_str(&format!(
            "{{\"line\":{turns},\"pad\":\"{}\"}}\n",
            "x".repeat(1000)
        ));
        fs::write(&raw_file, &content).unwrap();
        let written = save_detail(root, &text_detail(turns), std::slice::from_ref(&raw_file));
        raw_written.push(written.raw);
    }
    // Two full copies (nothing to append to yet), then two lines per save:
    // the kept revision is one save behind.
    let line = 1000 + 20;
    assert_eq!(raw_written[0], line as u64);
    assert_eq!(raw_written[1], 2 * line as u64);
    for written in &raw_written[2..] {
        assert_eq!(*written, 2 * line as u64);
    }
    let mut opened = super::open_raw(root, AgentType::ClaudeCode, "incremental").unwrap();
    let mut bytes = String::new();
    std::io::Read::read_to_string(opened.values_mut().next().unwrap(), &mut bytes).unwrap();
    assert_eq!(bytes, content);
    let versions = fs::read_dir(history_file(root).parent().unwrap().join("raw"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    assert_eq!(fs::read_dir(versions).unwrap().count(), 2);
}

#[test]
fn only_new_turns_have_their_images_saved() {
    use crate::models::ContentBlock;
    let archive = tempfile::tempdir().unwrap();
    let root = archive.path();
    let mut detail = text_detail(2);
    let image = |bytes: &[u8]| -> ContentBlock {
        serde_json::from_value(serde_json::json!({
            "type": "image",
            "data": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes),
            "mime_type": "image/png",
        }))
        .unwrap()
    };
    detail.turns[0].blocks.push(image(b"first image"));
    save_detail(root, &detail, &[]);
    let attachments = history_file(root).parent().unwrap().join("attachments");
    let stored = attachments.join(format!(
        "{:x}",
        <sha2::Sha256 as sha2::Digest>::digest(b"first image")
    ));
    // Removed behind the store's back: a turn already stored is not saved again.
    fs::remove_file(&stored).unwrap();
    let mut next = detail.clone();
    next.turns.push(text_turn(2));
    next.turns[2].blocks.push(image(b"second image"));
    save_detail(root, &next, &[]);
    assert!(!stored.exists());
    assert_eq!(fs::read_dir(&attachments).unwrap().count(), 1);
}
