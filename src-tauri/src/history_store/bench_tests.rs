//! Cost of the save after one more turn on a long conversation, for the
//! numbers in the PR. Ignored by default (writes ~150 MB under the temp dir):
//! `cargo test --lib history_store::bench_tests -- --ignored --nocapture`.
//! Uses only `save`, so the same file runs against the code before the change.
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::time::Instant;

use crate::models::{ConversationDetail, MessageTurn};

const TURNS: usize = 20_000;
const RAW_BYTES: usize = 60 << 20;

fn turn(n: usize) -> MessageTurn {
    serde_json::from_value(serde_json::json!({
        "id": format!("turn-{n}"), "role": if n.is_multiple_of(2) { "user" } else { "assistant" },
        "timestamp": "2025-01-01T00:00:00Z",
        "blocks": [{"type": "text", "text": format!("{n} {}", "lorem ipsum ".repeat(170))}]
    }))
    .unwrap()
}

/// `(wchar, rchar)` of this process: bytes handed to write / read calls.
fn io_counters() -> (u64, u64) {
    let text = fs::read_to_string("/proc/self/io").unwrap_or_default();
    let field = |name: &str| {
        text.lines()
            .find_map(|line| line.strip_prefix(name))
            .and_then(|v| v.trim().parse().ok())
            .unwrap_or(0)
    };
    (field("wchar:"), field("rchar:"))
}

#[test]
#[ignore]
fn save_cost_of_one_more_turn() {
    let source = tempfile::tempdir().unwrap();
    let raw = source.path().join("session.jsonl");
    let line = format!(
        "{{\"type\":\"assistant\",\"pad\":\"{}\"}}\n",
        "x".repeat(2000)
    );
    {
        let mut file = fs::File::create(&raw).unwrap();
        for _ in 0..RAW_BYTES / line.len() {
            file.write_all(line.as_bytes()).unwrap();
        }
    }
    let mut detail: ConversationDetail = serde_json::from_value(serde_json::json!({
        "summary": {
            "id": "bench", "agent_type": "claude_code", "title": "bench",
            "folder_path": null, "started_at": "2025-01-01T00:00:00Z",
            "ended_at": null, "message_count": 0, "model": null, "git_branch": null
        },
        "turns": []
    }))
    .unwrap();
    detail.turns = (0..TURNS).map(turn).collect();
    let archive = tempfile::tempdir().unwrap();
    let root = archive.path();
    let started = Instant::now();
    super::save(root, &detail, std::slice::from_ref(&raw)).unwrap();
    let record = walkdir::WalkDir::new(root)
        .into_iter()
        .filter_map(Result::ok)
        .find(|e| e.file_name() == "conversation.jsonl")
        .unwrap()
        .into_path();
    eprintln!(
        "first save: {:?}, record {} MB, raw {} MB",
        started.elapsed(),
        fs::metadata(&record).unwrap().len() >> 20,
        fs::metadata(&raw).unwrap().len() >> 20
    );
    for round in 0..4 {
        let n = detail.turns.len();
        detail.turns.push(turn(n));
        detail.turns.push(turn(n + 1));
        let mut file = OpenOptions::new().append(true).open(&raw).unwrap();
        for _ in 0..100 {
            file.write_all(line.as_bytes()).unwrap();
        }
        drop(file);
        for pass in 0..2 {
            let (w0, r0) = io_counters();
            let started = Instant::now();
            super::save(root, &detail, std::slice::from_ref(&raw)).unwrap();
            let elapsed = started.elapsed();
            let (w1, r1) = io_counters();
            eprintln!(
                "round {round} pass {pass}: {:>7.1} ms, written {:>9} bytes, read {:>10} bytes",
                elapsed.as_secs_f64() * 1000.0,
                w1 - w0,
                r1 - r0
            );
        }
    }
    let versions = fs::read_dir(record.parent().unwrap().join("raw"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    eprintln!(
        "raw revisions left: {}",
        fs::read_dir(versions).unwrap().count()
    );
}
