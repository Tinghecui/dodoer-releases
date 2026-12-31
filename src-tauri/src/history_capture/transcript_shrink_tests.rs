//! 护栏：Claude 的会话记录（`<会话>.jsonl`）被裁短以后，codeg 照样能用。
//!
//! 场景（见 `.cowork/journal/2026-12-30-transcript-shrink-safety.md`）：会话断开时，
//! 外部脚本把 jsonl 换成更短的版本——开头一段被裁掉，只留倒数第 K 次压缩之前那条
//! 真实提问起到文件末尾的部分，再把标题之类的元数据记录搬到文件头。之后 Claude
//! 接着往这个短文件末尾写新行。
//!
//! 这里用编造的小 jsonl（带 `compact_boundary`、保留段、工具调用和用量），在临时
//! 目录里走一遍「完整文件保存 → 裁短 → 打开 → 再保存 → 再打开」，用真的
//! `ClaudeParser` 解析，固定下面这些行为：
//!
//! * 打开（`stored_instead`，打开会话、翻页、`get_session_info`、token 统计都走这里）
//!   看到的轮次，和「没裁过的完整文件 + 新行」解析出来的一模一样：不缺、不重复。
//! * 裁短以后的保存只往存档追加真正的新轮次，裁剪点附近的旧轮次不会被当成新版本。
//! * 保存回报的 `message_count` 不变少；会话的 token 合计不变少。
//! * 打开时看到的轮次 id 不重复（翻页、用量统计按 id 认轮次）。
//!
//! 以后「解析从最后压缩边界开始」「历史保存增量化」之类的改动，这些测试必须照样过。
use std::fs;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde_json::{json, Value};

use super::fallback::{shown_stats, stored_instead};
use super::{save_with, Saved};
use crate::history_store;
use crate::models::{AgentType, MessageTurn};
use crate::parsers::claude::ClaudeParser;
use crate::parsers::{message_turn_count, AgentParser};

const SESSION: &str = "shrink-0000-4000-8000-000000000001";

fn at(second: i64) -> String {
    let base: DateTime<Utc> = "2026-09-05T03:00:00Z".parse().unwrap();
    (base + Duration::seconds(second)).to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn usage(input: u64, output: u64) -> Value {
    json!({
        "input_tokens": input, "output_tokens": output,
        "cache_creation_input_tokens": 0, "cache_read_input_tokens": 1000
    })
}

/// 编造的记录。`n` 决定 uuid、时间和内容，同一个 `n` 永远生成同一行。
fn prompt(n: i64, parent: Option<String>) -> Value {
    json!({
        "type": "user", "timestamp": at(n * 10), "uuid": format!("u{n}"),
        "parentUuid": parent, "cwd": "/work/demo", "sessionId": SESSION,
        "message": {"role": "user", "content": [{"type": "text", "text": format!("question {n}")}]}
    })
}

fn tool_call(n: i64) -> Value {
    json!({
        "type": "assistant", "timestamp": at(n * 10 + 2), "uuid": format!("a{n}"),
        "parentUuid": format!("u{n}"), "sessionId": SESSION,
        "message": {
            "id": format!("msg_{n}a"), "role": "assistant", "model": "claude-opus-5",
            "content": [{"type": "tool_use", "id": format!("toolu_{n}"), "name": "Bash",
                         "input": {"command": format!("echo {n}")}}],
            "usage": usage(10 + n as u64, 5)
        }
    })
}

fn tool_result(n: i64) -> Value {
    json!({
        "type": "user", "timestamp": at(n * 10 + 3), "uuid": format!("r{n}"),
        "parentUuid": format!("a{n}"), "sessionId": SESSION,
        "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": format!("toolu_{n}"), "content": format!("out {n}")}
        ]},
        "toolUseResult": {"stdout": format!("out {n}"), "stderr": "", "interrupted": false}
    })
}

fn answer(n: i64) -> Value {
    json!({
        "type": "assistant", "timestamp": at(n * 10 + 5), "uuid": format!("b{n}"),
        "parentUuid": format!("r{n}"), "sessionId": SESSION,
        "message": {
            "id": format!("msg_{n}b"), "role": "assistant", "model": "claude-opus-5",
            "content": [{"type": "text", "text": format!("answer {n}")}],
            "usage": usage(20 + n as u64, 7)
        }
    })
}

/// 一轮：提问、工具调用、工具结果、回答。
fn exchange(n: i64) -> Vec<Value> {
    let parent = (n > 0).then(|| format!("b{}", n - 1));
    vec![prompt(n, parent), tool_call(n), tool_result(n), answer(n)]
}

/// 第 `n` 轮之后的压缩：边界（保留段指向它之前的 `kept` 那一轮）和压缩摘要。
fn compaction(n: i64, kept: i64) -> Vec<Value> {
    vec![
        json!({
            "type": "system", "subtype": "compact_boundary", "timestamp": at(n * 10 + 7),
            "uuid": format!("cb{n}"), "parentUuid": null, "logicalParentUuid": format!("b{n}"),
            "content": "Conversation compacted", "sessionId": SESSION,
            "compactMetadata": {
                "trigger": "auto", "preTokens": 300000, "postTokens": 20000, "durationMs": 90000,
                "preservedSegment": {
                    "headUuid": format!("u{kept}"), "anchorUuid": format!("cs{n}"),
                    "tailUuid": format!("b{n}")
                }
            }
        }),
        json!({
            "type": "user", "timestamp": at(n * 10 + 8), "uuid": format!("cs{n}"),
            "parentUuid": format!("cb{n}"), "isCompactSummary": true, "sessionId": SESSION,
            "message": {"role": "user", "content": format!("This session is being continued ({n})")}
        }),
    ]
}

fn title(kind: &str, text: &str) -> Value {
    let key = if kind == "ai-title" {
        "aiTitle"
    } else {
        "customTitle"
    };
    json!({"type": kind, key: text, "sessionId": SESSION})
}

/// 完整的记录：12 轮，第 3、7、10 轮之后各压缩一次（每次保留前一轮），中间夹着
/// 标题记录。返回所有行，以及「从倒数第 2 次压缩起留下」时第一条保留行的下标
/// （和裁剪脚本一样：保留段的开头再往前退到一条真实提问）。
fn full_transcript() -> (Vec<Value>, usize) {
    let mut lines = Vec::new();
    let mut cut = 0;
    for n in 0..12 {
        if n == 6 {
            // 倒数第 2 次压缩（第 7 轮之后）保留第 6 轮：裁剪点就在第 6 轮的提问。
            cut = lines.len();
        }
        lines.extend(exchange(n));
        match n {
            1 => lines.push(title("ai-title", "first title")),
            3 => lines.extend(compaction(3, 2)),
            5 => lines.push(title("custom-title", "renamed")),
            7 => lines.extend(compaction(7, 6)),
            10 => lines.extend(compaction(10, 9)),
            _ => {}
        }
    }
    (lines, cut)
}

/// 裁剪脚本的结果：被裁掉那段里的标题记录（只留最后一条）搬到文件头，后面接裁剪点起的原样内容。
fn trimmed(lines: &[Value], cut: usize) -> Vec<Value> {
    let mut head: Vec<Value> = Vec::new();
    for kind in ["ai-title", "custom-title"] {
        if let Some(last) = lines[..cut].iter().rev().find(|l| l["type"] == kind) {
            head.push(last.clone());
        }
    }
    head.extend_from_slice(&lines[cut..]);
    head
}

fn write(path: &Path, lines: &[Value]) {
    let mut text = String::new();
    for line in lines {
        text.push_str(&serde_json::to_string(line).unwrap());
        text.push('\n');
    }
    fs::write(path, text).unwrap();
}

struct Setup {
    _dir: tempfile::TempDir,
    base: PathBuf,
    transcript: PathBuf,
    root: PathBuf,
    /// 用来算「应该看到什么」的另一份记录：没裁过的完整文件，后面接同样的新行。
    oracle_base: PathBuf,
    oracle: PathBuf,
}

fn setup() -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().join("claude");
    let project = base.join("-work-demo");
    fs::create_dir_all(&project).unwrap();
    let oracle_base = dir.path().join("oracle");
    let oracle_project = oracle_base.join("-work-demo");
    fs::create_dir_all(&oracle_project).unwrap();
    Setup {
        transcript: project.join(format!("{SESSION}.jsonl")),
        oracle: oracle_project.join(format!("{SESSION}.jsonl")),
        root: dir.path().join("history"),
        base,
        oracle_base,
        _dir: dir,
    }
}

impl Setup {
    fn parser(&self) -> ClaudeParser {
        ClaudeParser::with_base_dir(self.base.clone())
    }

    fn save(&self) -> u32 {
        match save_with(&self.parser(), &self.root, SESSION, true).unwrap() {
            Saved::Saved(count) => count,
            other => panic!("save did not save: {other:?}"),
        }
    }

    fn parsed(&self) -> Vec<MessageTurn> {
        self.parser().get_conversation(SESSION).unwrap().turns
    }

    /// 打开会话时看到的轮次：存档兜底接手时是存档加新轮次，否则就是解析结果。
    fn shown(&self) -> Vec<MessageTurn> {
        let parsed = self.parsed();
        stored_instead(&self.root, AgentType::ClaudeCode, SESSION, &parsed)
            .map_or(parsed, |detail| detail.turns)
    }

    fn expected(&self, lines: &[Value]) -> Vec<MessageTurn> {
        write(&self.oracle, lines);
        ClaudeParser::with_base_dir(self.oracle_base.clone())
            .get_conversation(SESSION)
            .unwrap()
            .turns
    }

    fn stored(&self) -> Vec<MessageTurn> {
        history_store::read(&self.root, AgentType::ClaudeCode, SESSION)
            .unwrap()
            .turns
    }

    fn record_lines(&self) -> Vec<Value> {
        let record = walkdir::WalkDir::new(&self.root)
            .into_iter()
            .map(Result::unwrap)
            .find(|entry| entry.file_name() == "conversation.jsonl")
            .unwrap();
        fs::read_to_string(record.path())
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }
}

/// 轮次去掉按位置编的 id 以后的样子，用来比内容。
fn content(turns: &[MessageTurn]) -> Vec<Value> {
    turns
        .iter()
        .map(|turn| {
            let mut value = serde_json::to_value(turn).unwrap();
            value.as_object_mut().unwrap().remove("id");
            value
        })
        .collect()
}

fn assert_same_turns(shown: &[MessageTurn], expected: &[MessageTurn], what: &str) {
    assert_eq!(
        shown.len(),
        expected.len(),
        "{what}: turn count differs (shown {}, expected {})",
        shown.len(),
        expected.len()
    );
    for (index, (a, b)) in content(shown).iter().zip(content(expected)).enumerate() {
        assert_eq!(a, &b, "{what}: turn {index} differs");
    }
}

fn assert_unique_ids(turns: &[MessageTurn], what: &str) {
    let mut ids: Vec<&str> = turns.iter().map(|turn| turn.id.as_str()).collect();
    ids.sort_unstable();
    let before = ids.len();
    ids.dedup();
    assert_eq!(ids.len(), before, "{what}: turn ids repeat");
}

/// 主流程：完整文件保存两次（每轮结束的两遍保存）→ 裁短 → 打开 → 保存 → 加新轮次 → 再保存、再打开。
#[test]
fn a_trimmed_transcript_shows_the_whole_history_and_saves_only_new_turns() {
    let s = setup();
    let (full, cut) = full_transcript();
    assert!(cut > 0);

    write(&s.transcript, &full);
    let full_count = s.save();
    assert_eq!(s.save(), full_count, "a second pass over the same file");
    let stored_whole = s.stored().len();
    assert_eq!(stored_whole, s.parsed().len());
    assert_same_turns(&s.shown(), &s.expected(&full), "whole file");

    // 裁短：开头没了，末尾一样。
    let short = trimmed(&full, cut);
    write(&s.transcript, &short);
    assert!(s.parsed().len() < stored_whole, "the trim must cost turns");
    let shown = s.shown();
    assert_same_turns(&shown, &s.expected(&full), "trimmed, not saved yet");
    assert_unique_ids(&shown, "trimmed, not saved yet");

    // 裁短后的第一次保存：没有新轮次，存档一条不加；计数不变少。
    assert!(s.save() >= full_count);
    assert_eq!(s.save(), full_count);
    assert_eq!(
        s.stored().len(),
        stored_whole,
        "turns kept by the trim must match their saved copies"
    );
    let shown = s.shown();
    assert_same_turns(&shown, &s.expected(&full), "trimmed, saved");
    assert_unique_ids(&shown, "trimmed, saved");

    // Claude 接着往短文件里写：只有这两轮是新的。
    let mut grown_full = full.clone();
    let mut grown_short = short.clone();
    for n in 12..14 {
        grown_full.extend(exchange(n));
        grown_short.extend(exchange(n));
    }
    write(&s.transcript, &grown_short);
    let expected = s.expected(&grown_full);
    let shown = s.shown();
    assert_same_turns(&shown, &expected, "trimmed and grown, not saved yet");
    assert_unique_ids(&shown, "trimmed and grown, not saved yet");

    let grown_count = s.save();
    assert_eq!(s.save(), grown_count);
    assert_eq!(grown_count, message_turn_count(&expected));
    assert!(grown_count > full_count);
    assert_eq!(
        s.stored().len(),
        expected.len(),
        "only the new turns are appended"
    );
    assert!(
        !s.record_lines()
            .iter()
            .any(|line| line.get("segment").is_some()),
        "a trim is no rewrite: no segment marker in the record"
    );
    let shown = s.shown();
    assert_same_turns(&shown, &expected, "trimmed and grown, saved");
    assert_unique_ids(&shown, "trimmed and grown, saved");
}

/// 裁短以后再裁一次（下个月又裁），存档里的早期轮次还在，也不重复。
#[test]
fn trimming_again_keeps_the_history_from_the_first_trim() {
    let s = setup();
    let (full, cut) = full_transcript();
    write(&s.transcript, &full);
    s.save();
    let short = trimmed(&full, cut);
    write(&s.transcript, &short);
    s.save();

    // 第二次裁剪：只留最后一次压缩（第 10 轮之后，保留第 9 轮）起的部分。
    let second_cut = full.iter().position(|line| line["uuid"] == "u9").unwrap();
    let shorter = trimmed(&full, second_cut);
    let short_turns = s.parsed().len();
    write(&s.transcript, &shorter);
    assert!(s.parsed().len() < short_turns);
    let stored = s.stored().len();
    s.save();
    assert_eq!(s.stored().len(), stored);
    let shown = s.shown();
    assert_same_turns(&shown, &s.expected(&full), "trimmed twice");
    assert_unique_ids(&shown, "trimmed twice");
}

/// 一次都没保存过就被裁短：没有存档可兜底，照常显示短文件，不出错。
#[test]
fn a_trim_before_any_save_shows_the_short_transcript() {
    let s = setup();
    let (full, cut) = full_transcript();
    let short = trimmed(&full, cut);
    write(&s.transcript, &short);
    let parsed = s.parsed();
    assert!(stored_instead(&s.root, AgentType::ClaudeCode, SESSION, &parsed).is_none());
    let count = s.save();
    assert_eq!(count, message_turn_count(&parsed));
    assert_same_turns(&s.shown(), &parsed, "saved after the trim");
}

/// token 合计按打开时看到的全部轮次算，裁短不会让它变少；上下文占用仍取当前解析的。
#[test]
fn session_totals_do_not_shrink_with_the_transcript() {
    let s = setup();
    let (full, cut) = full_transcript();
    write(&s.transcript, &full);
    let whole = s.parser().get_conversation(SESSION).unwrap();
    s.save();
    write(&s.transcript, &trimmed(&full, cut));
    let short = s.parser().get_conversation(SESSION).unwrap();
    let before = whole.session_stats.clone().unwrap();
    let parsed = short.session_stats.clone().unwrap();
    assert!(
        parsed.total_tokens < before.total_tokens,
        "the trim lost usage"
    );

    let shown = s.shown();
    let stats = shown_stats(short.session_stats.clone(), &shown).unwrap();
    assert_eq!(stats.total_tokens, before.total_tokens);
    assert_eq!(
        serde_json::to_value(&stats.total_usage).unwrap(),
        serde_json::to_value(&before.total_usage).unwrap()
    );
    assert_eq!(stats.total_duration_ms, before.total_duration_ms);
    assert_eq!(
        stats.context_window_used_tokens,
        parsed.context_window_used_tokens
    );
    assert_eq!(
        stats.context_window_max_tokens,
        parsed.context_window_max_tokens
    );
}

/// `codeg-cli sessions slim`（`session_slim::plan`）选的切点、写出来的文件，和上面
/// 这些测试用的裁剪结果一模一样；打开、保存照样对。
#[test]
fn the_slim_command_trims_exactly_as_these_guards_assume() {
    use crate::session_slim::plan;
    let s = setup();
    let (full, cut) = full_transcript();
    write(&s.transcript, &full);
    let full_count = s.save();
    let stored_whole = s.stored().len();

    let scan = plan::scan(&s.transcript).unwrap();
    let chosen = plan::choose(&scan, 2).unwrap();
    assert_eq!(chosen.cut_line, cut + 1);
    let mut out = Vec::new();
    plan::write(&scan, &chosen, &s.transcript, &mut out).unwrap();
    let mut expected = String::new();
    for line in trimmed(&full, cut) {
        expected.push_str(&serde_json::to_string(&line).unwrap());
        expected.push('\n');
    }
    assert_eq!(String::from_utf8(out.clone()).unwrap(), expected);

    fs::write(&s.transcript, &out).unwrap();
    let shown = s.shown();
    assert_same_turns(&shown, &s.expected(&full), "slimmed by the command");
    assert_unique_ids(&shown, "slimmed by the command");
    assert_eq!(s.save(), full_count);
    assert_eq!(s.stored().len(), stored_whole);
}
