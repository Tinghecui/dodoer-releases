use std::fs::{self, File};
use std::io::Write;
use std::path::Path;

use serde_json::json;
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

use super::*;
use crate::history_store;
use crate::models::{AgentType, ConversationDetail};

const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

fn detail(agent: &str, id: &str, texts: &[&str]) -> ConversationDetail {
    let turns: Vec<_> = texts
        .iter()
        .enumerate()
        .map(|(i, text)| {
            let mut blocks = vec![json!({"type": "text", "text": text})];
            if i == 0 {
                blocks.push(json!({"type": "image", "data": PNG, "mime_type": "image/png"}));
            }
            json!({
                "id": format!("t{i}"),
                "role": if i % 2 == 0 { "user" } else { "assistant" },
                "blocks": blocks,
                "timestamp": format!("2026-11-20T10:00:0{i}Z"),
            })
        })
        .collect();
    serde_json::from_value(json!({
        "summary": {
            "id": id,
            "agent_type": agent,
            "folder_path": "/tmp/project",
            "folder_name": "project",
            "title": format!("conversation {id}"),
            "started_at": "2026-11-20T10:00:00Z",
            "ended_at": null,
            "message_count": texts.len(),
            "model": null,
            "git_branch": null,
        },
        "turns": turns,
    }))
    .expect("valid detail")
}

fn seed(root: &Path, raw_dir: &Path) -> Vec<ConversationDetail> {
    let raw = raw_dir.join("session.jsonl");
    fs::write(&raw, b"{\"raw\":true}\n").unwrap();
    let details = vec![
        detail("claude_code", "session-a", &["hello", "hi there"]),
        detail("codex", "session-b", &["one", "two", "three"]),
    ];
    history_store::save(root, &details[0], std::slice::from_ref(&raw)).unwrap();
    history_store::save(root, &details[1], &[]).unwrap();
    details
}

fn assert_same(a: &ConversationDetail, b: &ConversationDetail) {
    assert_eq!(
        serde_json::to_value(a).unwrap(),
        serde_json::to_value(b).unwrap()
    );
}

#[test]
fn export_then_import_moves_every_conversation_and_twice_adds_nothing() {
    let source = tempfile::tempdir().unwrap();
    let raw_dir = tempfile::tempdir().unwrap();
    let root_a = history_root(source.path());
    let details = seed(&root_a, raw_dir.path());

    let out = tempfile::tempdir().unwrap();
    let zip_path = out.path().join("history.zip");
    let exported = export_history(&root_a, &zip_path).unwrap();
    assert_eq!(exported.conversations, 2);
    // record + attachment + raw copy for the first, record + attachment for the second
    assert_eq!(exported.files, 5);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&zip_path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    let target = tempfile::tempdir().unwrap();
    let root_b = history_root(target.path());
    let first = import_history(&root_b, &zip_path).unwrap();
    assert_eq!(
        first,
        HistoryImportSummary {
            imported: 2,
            skipped: 0,
            invalid: 0
        }
    );
    for d in &details {
        let a = history_store::read(&root_a, d.summary.agent_type, &d.summary.id).unwrap();
        let b = history_store::read(&root_b, d.summary.agent_type, &d.summary.id).unwrap();
        assert_same(&a, &b);
    }
    let raw_a = history_store::open_raw(&root_a, AgentType::ClaudeCode, "session-a").unwrap();
    assert_eq!(raw_a.len(), 1);
    let mut raw_b = history_store::open_raw(&root_b, AgentType::ClaudeCode, "session-a").unwrap();
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(raw_b.values_mut().next().unwrap(), &mut bytes).unwrap();
    assert_eq!(bytes, b"{\"raw\":true}\n");

    let second = import_history(&root_b, &zip_path).unwrap();
    assert_eq!(
        second,
        HistoryImportSummary {
            imported: 0,
            skipped: 2,
            invalid: 0
        }
    );
    let folders = fs::read_dir(&root_b).unwrap().count();
    assert_eq!(
        folders, 2,
        "no duplicate folders and no staging left behind"
    );
}

#[test]
fn export_finishes_a_save_cut_short_before_copying() {
    let source = tempfile::tempdir().unwrap();
    let root_a = history_root(source.path());
    let before = detail("claude_code", "cut-short", &["hello", "hi there"]);
    let after = detail(
        "claude_code",
        "cut-short",
        &["hello", "hi there", "more", "sure"],
    );
    // A committed redo, then no save or read before the export.
    history_store::cut_short_for_test(&root_a, &before, &after);

    let out = tempfile::tempdir().unwrap();
    let zip_path = out.path().join("history.zip");
    assert_eq!(export_history(&root_a, &zip_path).unwrap().conversations, 1);
    let target = tempfile::tempdir().unwrap();
    let root_b = history_root(target.path());
    assert_eq!(
        import_history(&root_b, &zip_path).unwrap(),
        HistoryImportSummary {
            imported: 1,
            skipped: 0,
            invalid: 0
        }
    );
    let imported = history_store::read(&root_b, AgentType::ClaudeCode, "cut-short").unwrap();
    assert_eq!(imported.turns.len(), 4);
    assert_same(
        &imported,
        &history_store::read(&root_a, AgentType::ClaudeCode, "cut-short").unwrap(),
    );
}

#[test]
fn import_keeps_the_local_copy_of_a_conversation_already_here() {
    let source = tempfile::tempdir().unwrap();
    let root_a = history_root(source.path());
    history_store::save(&root_a, &detail("codex", "same", &["old", "reply"]), &[]).unwrap();
    let out = tempfile::tempdir().unwrap();
    let zip_path = out.path().join("history.zip");
    export_history(&root_a, &zip_path).unwrap();

    let target = tempfile::tempdir().unwrap();
    let root_b = history_root(target.path());
    let local = detail("codex", "same", &["local", "kept", "here"]);
    history_store::save(&root_b, &local, &[]).unwrap();
    let summary = import_history(&root_b, &zip_path).unwrap();
    assert_eq!(summary.skipped, 1);
    let read = history_store::read(&root_b, AgentType::Codex, "same").unwrap();
    assert_eq!(read.turns.len(), 3);
}

#[test]
fn export_of_a_missing_archive_is_empty_and_imports_cleanly() {
    let data = tempfile::tempdir().unwrap();
    let zip_path = data.path().join("history.zip");
    let summary = export_history(&history_root(data.path()), &zip_path).unwrap();
    assert_eq!(summary.conversations, 0);
    let target = tempfile::tempdir().unwrap();
    let imported = import_history(&history_root(target.path()), &zip_path).unwrap();
    assert_eq!(imported, HistoryImportSummary::default());
}

#[test]
fn export_leaves_an_unrelated_part_file_next_to_the_zip_alone() {
    let data = tempfile::tempdir().unwrap();
    let out = tempfile::tempdir().unwrap();
    let neighbour = out.path().join("history.part");
    fs::write(&neighbour, b"not ours").unwrap();
    let zip_path = out.path().join("history.zip");
    export_history(&history_root(data.path()), &zip_path).unwrap();
    assert_eq!(fs::read(&neighbour).unwrap(), b"not ours");
    let mut names: Vec<String> = fs::read_dir(out.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    assert_eq!(names, ["history.part", "history.zip"]);
}

#[test]
fn export_part_path_is_a_hidden_sibling() {
    let part = export_part_path(Path::new("/tmp/out/history.zip"));
    assert_eq!(part.parent(), Some(Path::new("/tmp/out")));
    let name = part.file_name().unwrap().to_string_lossy().into_owned();
    assert!(name.starts_with(".history.zip."), "{name}");
    assert!(name.ends_with(".part"), "{name}");
}

fn write_zip(path: &Path, entries: &[(&str, &[u8])]) {
    let mut zip = ZipWriter::new(File::create(path).unwrap());
    for (name, bytes) in entries {
        zip.start_file(*name, SimpleFileOptions::default()).unwrap();
        zip.write_all(bytes).unwrap();
    }
    zip.finish().unwrap();
}

#[test]
fn import_drops_unsafe_or_mismatched_folders() {
    // A real record, exported, then repackaged under a wrong folder name.
    let source = tempfile::tempdir().unwrap();
    let root_a = history_root(source.path());
    history_store::save(&root_a, &detail("codex", "real", &["a", "b"]), &[]).unwrap();
    let real_name = fs::read_dir(&root_a)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .file_name()
        .into_string()
        .unwrap();
    let record = fs::read(root_a.join(&real_name).join("conversation.jsonl")).unwrap();

    let digest = "0".repeat(64);
    let wrong = format!("history/codex-{digest}/conversation.jsonl");
    let slip = format!("history/codex-{}/raw/../../../evil", "1".repeat(64));
    let good = format!("history/{real_name}/conversation.jsonl");
    let ignored = "history/not-a-folder/conversation.jsonl".to_string();
    let dir = tempfile::tempdir().unwrap();
    let zip_path = dir.path().join("crafted.zip");
    write_zip(
        &zip_path,
        &[
            (wrong.as_str(), &record),
            (slip.as_str(), b"x"),
            (good.as_str(), &record),
            (ignored.as_str(), b"{}"),
        ],
    );

    let target = tempfile::tempdir().unwrap();
    let root_b = history_root(target.path());
    let summary = import_history(&root_b, &zip_path).unwrap();
    assert_eq!(
        summary,
        HistoryImportSummary {
            imported: 1,
            skipped: 0,
            invalid: 2
        }
    );
    let names: Vec<_> = fs::read_dir(&root_b)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    assert_eq!(names, vec![real_name]);
    assert!(!target.path().join("evil").exists());
}

#[test]
fn import_rejects_a_zip_that_is_not_a_history_export() {
    let dir = tempfile::tempdir().unwrap();
    let zip_path = dir.path().join("other.zip");
    write_zip(&zip_path, &[("manifest.json", b"{}")]);
    let target = tempfile::tempdir().unwrap();
    assert!(import_history(&history_root(target.path()), &zip_path).is_err());
    assert!(!history_root(target.path()).exists());
}
