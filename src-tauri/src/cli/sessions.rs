//! Cowork fork: `codeg-cli sessions slim` — cut a long Claude Code transcript
//! down to its last compactions, done by the runtime (`crate::session_slim`):
//! it holds the conversation, backs the transcript up, checks the result and
//! swaps it in. `--restore BACKUP` puts a backup back. See `docs/cli.md`.
use std::time::Duration;

use serde_json::Value;

use crate::cli_run::wire::{capability, SessionSlimRequest, SessionSlimRestoreRequest, Subtype};

use super::args::{GlobalArgs, OutputFormat, SessionsSlimArgs};
use super::connect::{self, Env};
use super::render::{Output, RunRef};
use super::Failure;

/// A 175 MB transcript is parsed three times, backed up and checked; waiting
/// for its agent to exit takes up to 20 s more.
const TIMEOUT: Duration = Duration::from_secs(600);

pub async fn slim(global: &GlobalArgs, args: &SessionsSlimArgs, env: &Env) -> i32 {
    let out = Output::new(
        if args.json {
            OutputFormat::Json
        } else {
            OutputFormat::Text
        },
        global,
    );
    let done = async {
        let (conn, _) = connect::connect(global, env).await?;
        if !conn.has(capability::SESSION_SLIM) {
            return Err(Failure::new(
                Subtype::ErrorRuntimeIncompatible,
                "runtime_incompatible",
                format!(
                    "the codeg at {} ({}) cannot slim conversations; install a build that does",
                    conn.source, conn.hello.version
                ),
            ));
        }
        match (&args.restore, args.conversation) {
            (Some(backup), _) => {
                conn.post::<_, Value>(
                    "cli_session_slim_restore",
                    &SessionSlimRestoreRequest {
                        backup: backup.to_string_lossy().into_owned(),
                        dry_run: args.dry_run,
                    },
                    TIMEOUT,
                )
                .await
            }
            (None, Some(id)) => {
                conn.post::<_, Value>(
                    "cli_session_slim",
                    &SessionSlimRequest {
                        conversation_id: id,
                        keep_compactions: Some(args.keep_compactions),
                        dry_run: args.dry_run,
                    },
                    TIMEOUT,
                )
                .await
            }
            (None, None) => Err(Failure::usage("no_conversation", "name a conversation")),
        }
    };
    match done.await {
        Ok(report) => {
            if args.json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&report).expect("serializes")
                );
            } else if args.restore.is_some() {
                print!("{}", restore_text(&report));
            } else {
                print!("{}", slim_text(&report));
            }
            0
        }
        Err(f) => {
            out.failure(&f, &RunRef::default());
            f.exit_code()
        }
    }
}

fn mb(bytes: u64) -> String {
    format!("{:.1} MB", bytes as f64 / 1e6)
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("?")
}

fn num(v: &Value, key: &str) -> u64 {
    v.get(key).and_then(Value::as_u64).unwrap_or(0)
}

/// The summary `sessions slim` prints.
fn slim_text(r: &Value) -> String {
    let plan = &r["plan"];
    let dry = r["dry_run"].as_bool().unwrap_or(false);
    let mut s = String::new();
    s.push_str(&format!(
        "{} conversation {} (Claude session {})\n",
        if dry { "Dry run for" } else { "Slimmed" },
        num(r, "conversation_id"),
        text(r, "session_id")
    ));
    s.push_str(&format!("  transcript   {}\n", text(r, "transcript")));
    s.push_str(&format!(
        "  before       {}, {} lines, {} compactions\n",
        mb(num(r, "size")),
        num(r, "lines"),
        num(r, "compactions")
    ));
    s.push_str(&format!(
        "  cut          compaction {} of {} (keeping the last {}) at line {} ({}); kept from the prompt at line {} ({})\n",
        num(plan, "boundary_ordinal"),
        num(r, "compactions"),
        num(plan, "keep_compactions"),
        num(plan, "boundary_line"),
        text(plan, "boundary_time"),
        num(plan, "cut_line"),
        text(plan, "cut_time"),
    ));
    s.push_str(&format!(
        "  after        {}, {} lines ({} removed)\n",
        mb(num(plan, "kept_bytes")),
        num(plan, "kept_lines"),
        mb(num(plan, "removed_bytes"))
    ));
    s.push_str(&format!(
        "  carried      {} metadata record(s), {} api-request-shape, {} api-request-blob\n",
        num(plan, "carried_meta"),
        num(plan, "carried_shapes"),
        num(plan, "carried_blobs")
    ));
    let checks = r["checks"].as_array().cloned().unwrap_or_default();
    let all_ok = checks.iter().all(|c| c["ok"].as_bool() == Some(true));
    s.push_str(&format!(
        "  checks       {}\n",
        if all_ok { "all passed" } else { "FAILED" }
    ));
    for c in &checks {
        s.push_str(&format!(
            "    [{}] {}: {}\n",
            if c["ok"].as_bool() == Some(true) {
                "ok"
            } else {
                "FAIL"
            },
            text(c, "name"),
            text(c, "detail")
        ));
    }
    if !dry {
        s.push_str(&format!(
            "  disconnected {} idle connection(s); process check: {}\n",
            num(r, "disconnected"),
            text(r, "process_check")
        ));
        s.push_str(&format!("  backup       {}\n", text(r, "backup")));
        s.push_str(&format!(
            "  undo with    codeg-cli sessions slim --restore {}\n",
            text(r, "backup")
        ));
    }
    if let Some(pruned) = r["pruned_backups"].as_array() {
        for p in pruned {
            s.push_str(&format!(
                "  removed old backup {}\n",
                p.as_str().unwrap_or("?")
            ));
        }
    }
    if let Some(notes) = r["notes"].as_array() {
        for n in notes {
            s.push_str(&format!("  note: {}\n", n.as_str().unwrap_or("?")));
        }
    }
    s
}

/// The summary `sessions slim --restore` prints.
fn restore_text(r: &Value) -> String {
    let dry = r["dry_run"].as_bool().unwrap_or(false);
    let mut s = String::new();
    if dry {
        s.push_str(&format!(
            "The backup {} is intact: it restores {} ({}) of conversation {}; nothing was changed\n",
            text(r, "backup"),
            text(r, "transcript"),
            mb(num(r, "size")),
            num(r, "conversation_id")
        ));
        return s;
    }
    s.push_str(&format!(
        "Restored conversation {} (Claude session {}) from {}\n",
        num(r, "conversation_id"),
        text(r, "session_id"),
        text(r, "backup")
    ));
    s.push_str(&format!(
        "  transcript   {} ({})\n",
        text(r, "transcript"),
        mb(num(r, "size"))
    ));
    if let Some(before) = r["before_restore_backup"].as_str() {
        s.push_str(&format!(
            "  the transcript as it was is backed up in {before}\n"
        ));
    }
    s.push_str(&format!(
        "  disconnected {} idle connection(s); process check: {}\n",
        num(r, "disconnected"),
        text(r, "process_check")
    ));
    if let Some(notes) = r["notes"].as_array() {
        for n in notes {
            s.push_str(&format!("  note: {}\n", n.as_str().unwrap_or("?")));
        }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dry_run_reads_as_a_plan() {
        let report = serde_json::json!({
            "conversation_id": 207, "session_id": "s-1", "transcript": "/t/s-1.jsonl",
            "dry_run": true, "size": 175_000_000u64, "lines": 69693, "compactions": 37,
            "plan": {"keep_compactions": 2, "boundary_ordinal": 36, "boundary_line": 64001,
                     "boundary_time": "2026-12-29T16:09:00Z", "cut_line": 63950,
                     "cut_time": "2026-12-29T15:40:00Z", "cut_offset": 1, "carried_meta": 12,
                     "carried_shapes": 1, "carried_blobs": 13, "kept_lines": 5000,
                     "kept_bytes": 11_800_000u64, "removed_bytes": 163_200_000u64},
            "checks": [{"name": "lines_parse", "ok": true, "detail": "5000 line(s), 0 not JSON"}],
            "disconnected": 0, "process_check": "skipped"
        });
        let text = slim_text(&report);
        assert!(text.starts_with("Dry run for conversation 207"), "{text}");
        assert!(
            text.contains("175.0 MB, 69693 lines, 37 compactions"),
            "{text}"
        );
        assert!(
            text.contains("compaction 36 of 37 (keeping the last 2) at line 64001"),
            "{text}"
        );
        assert!(text.contains("11.8 MB"), "{text}");
        assert!(text.contains("12 metadata record(s), 1 api-request-shape, 13 api-request-blob"));
        assert!(text.contains("checks       all passed"));
        assert!(!text.contains("undo with"));
    }

    #[test]
    fn a_real_run_says_how_to_undo_it() {
        let report = serde_json::json!({
            "conversation_id": 9, "session_id": "s-9", "transcript": "/t/s-9.jsonl",
            "dry_run": false, "size": 10, "lines": 1, "compactions": 2, "plan": {},
            "checks": [{"name": "x", "ok": false, "detail": "bad"}],
            "disconnected": 1, "process_check": "checked", "backup": "/d/backups/slim/9/T"
        });
        let text = slim_text(&report);
        assert!(text.contains("checks       FAILED"));
        assert!(text.contains("[FAIL] x: bad"));
        assert!(text.contains("codeg-cli sessions slim --restore /d/backups/slim/9/T"));

        let restored = serde_json::json!({
            "conversation_id": 9, "session_id": "s-9", "transcript": "/t/s-9.jsonl",
            "dry_run": false, "backup": "/d/backups/slim/9/T", "size": 10,
            "disconnected": 0, "process_check": "checked", "notes": ["watch out"]
        });
        assert!(restore_text(&restored).contains("  note: watch out\n"));
    }
}
