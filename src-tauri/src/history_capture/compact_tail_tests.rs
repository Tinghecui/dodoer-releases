//! 打开长的 Claude 会话时只解析最后一次压缩之后的部分（`parsers::claude_tail`），
//! 之前的轮次从存档拿（`fallback::open_detail`）。
//!
//! 用编造的小 jsonl（多次 `compact_boundary`、保留段、工具调用、用量、标题、分支、
//! 子智能体）固定：
//!
//! * 只解析切点之后的字节（按读进来的字节数数）；
//! * 拿到的轮次（连 id）、摘要（标题、目录、开始时间、模型、分支、消息数）、
//!   统计、水位和整份解析一模一样；
//! * 没有存档、存档没存到最后一次压缩、存档和记录对不上时，改用整份解析；
//! * 文件没变时第二次打开命中解析缓存，一个字节都不读。
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde_json::{json, Value};

use super::fallback::open_detail_in;
use super::{save_with, Saved};
use crate::models::{AgentType, ConversationDetail};
use crate::parsers::claude::ClaudeParser;
use crate::parsers::claude_tail::{parsed_bytes, set_test_min_skip};
use crate::parsers::{sanitized, AgentParser};

const SESSION: &str = "tail-0000-4000-8000-000000000001";

fn at(second: i64) -> String {
    let base: DateTime<Utc> = "2026-10-01T08:00:00Z".parse().unwrap();
    (base + Duration::seconds(second)).to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn usage(input: u64, output: u64) -> Value {
    json!({
        "input_tokens": input, "output_tokens": output,
        "cache_creation_input_tokens": 0, "cache_read_input_tokens": 1000
    })
}

/// 第 `n` 轮的四条记录：提问、工具调用、工具结果、回答。`pad` 给回答加长度。
fn exchange(n: i64, branch: &str, pad: usize) -> Vec<Value> {
    let parent = (n > 0).then(|| format!("b{}", n - 1));
    let common = |kind: &str, uuid: String, second: i64| {
        json!({"type": kind, "timestamp": at(n * 10 + second), "uuid": uuid,
               "cwd": "/work/demo", "gitBranch": branch, "sessionId": SESSION})
    };
    let mut prompt = common("user", format!("u{n}"), 0);
    prompt["parentUuid"] = json!(parent);
    prompt["message"] =
        json!({"role": "user", "content": [{"type": "text", "text": format!("question {n}")}]});
    let mut call = common("assistant", format!("a{n}"), 2);
    call["message"] = json!({
        "id": format!("msg_{n}a"), "role": "assistant", "model": "claude-opus-5",
        "content": [{"type": "tool_use", "id": format!("toolu_{n}"), "name": "Bash",
                     "input": {"command": format!("echo {n}")}}],
        "usage": usage(10 + n as u64, 5)
    });
    let mut result = common("user", format!("r{n}"), 3);
    result["message"] = json!({"role": "user", "content": [
        {"type": "tool_result", "tool_use_id": format!("toolu_{n}"), "content": format!("out {n}")}
    ]});
    result["toolUseResult"] =
        json!({"stdout": format!("out {n}"), "stderr": "", "interrupted": false});
    let mut reply = common("assistant", format!("b{n}"), 5);
    reply["message"] = json!({
        "id": format!("msg_{n}b"), "role": "assistant", "model": "claude-opus-5",
        "content": [{"type": "text", "text": format!("answer {n} {}", "x".repeat(pad))}],
        "usage": usage(20 + n as u64, 7)
    });
    vec![prompt, call, result, reply]
}

/// 第 `n` 轮之后的压缩：边界（保留段从第 `kept` 轮的工具结果开始）和压缩摘要。
fn compaction(n: i64, kept: i64) -> Vec<Value> {
    vec![
        json!({
            "type": "system", "subtype": "compact_boundary", "timestamp": at(n * 10 + 7),
            "uuid": format!("cb{n}"), "parentUuid": null, "logicalParentUuid": format!("b{n}"),
            "content": "Conversation compacted", "sessionId": SESSION,
            "compactMetadata": {
                "trigger": "auto", "preTokens": 300000, "postTokens": 20000, "durationMs": 90000,
                "preservedSegment": {
                    "headUuid": format!("r{kept}"), "anchorUuid": format!("cs{n}"),
                    "tailUuid": format!("b{n}")
                },
                "preservedMessages": {"uuids": [format!("r{kept}"), format!("b{kept}"), format!("u{n}")]}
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

/// `rounds` 轮；第 3、7、10 轮之后各压缩一次（第 10 轮之后那次保留第 9 轮），
/// 第 1 轮后有 ai-title、第 5 轮后有 custom-title，第 11 轮后又有一条 ai-title。
/// 分支在第 6 轮换了。返回所有行和「最后一次压缩的切点」那一行（第 9 轮的提问）。
fn transcript(rounds: i64, custom_title: bool, pad: usize) -> (Vec<Value>, usize) {
    let mut lines = Vec::new();
    let mut cut = 0;
    for n in 0..rounds {
        if n == 9 {
            cut = lines.len();
        }
        let branch = if n < 6 { "main" } else { "feature/tail" };
        lines.extend(exchange(n, branch, pad));
        match n {
            1 => lines.push(title("ai-title", "first title")),
            3 => lines.extend(compaction(3, 2)),
            5 if custom_title => lines.push(title("custom-title", "renamed")),
            7 => lines.extend(compaction(7, 6)),
            10 => lines.extend(compaction(10, 9)),
            11 => lines.push(title("ai-title", "later title")),
            _ => {}
        }
    }
    (lines, cut)
}

/// 写成文件，返回每一行的起始字节。
fn write(path: &Path, lines: &[Value]) -> Vec<u64> {
    let mut text = String::new();
    let mut offsets = Vec::new();
    for line in lines {
        offsets.push(text.len() as u64);
        text.push_str(&serde_json::to_string(line).unwrap());
        text.push('\n');
    }
    fs::write(path, text).unwrap();
    offsets
}

/// 第 `n` 轮时开始的子智能体（记录在 `<会话>/subagents/` 下）。
fn subagent(transcript: &Path, name: &str, n: i64, tokens: u64) {
    let dir = transcript.with_extension("").join("subagents");
    fs::create_dir_all(&dir).unwrap();
    let line = json!({
        "type": "assistant", "timestamp": at(n * 10 + 4), "uuid": format!("sub-{name}"),
        "message": {"id": format!("msg_sub_{name}"), "model": "claude-sonnet-5",
                    "content": [{"type": "text", "text": "sub"}], "usage": usage(tokens, 1)}
    });
    fs::write(dir.join(format!("agent-{name}.jsonl")), format!("{line}\n")).unwrap();
}

struct Setup {
    _dir: tempfile::TempDir,
    base: PathBuf,
    transcript: PathBuf,
    root: PathBuf,
}

fn setup() -> Setup {
    // 解析缓存用这个线程自己的一份：全局那份只放 8 个，并行跑的测试会把它挤掉。
    crate::parsers::transcript_cache::use_thread_cache();
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().join("claude");
    let project = base.join("-work-demo");
    fs::create_dir_all(&project).unwrap();
    Setup {
        transcript: project.join(format!("{SESSION}.jsonl")),
        root: dir.path().join("history"),
        base,
        _dir: dir,
    }
}

impl Setup {
    /// 门槛设 0：编造的记录很小。
    fn parser(&self) -> Box<dyn AgentParser> {
        set_test_min_skip(Some(0));
        sanitized(ClaudeParser::with_base_dir(self.base.clone()))
    }

    fn save(&self) {
        let parser = ClaudeParser::with_base_dir(self.base.clone());
        match save_with(&parser, &self.root, SESSION, false).unwrap() {
            Saved::Saved(_) => {}
            other => panic!("save did not save: {other:?}"),
        }
    }

    /// 打开会话读到的，和这次从记录文件读进来解析的字节数。
    fn open(&self) -> (ConversationDetail, u64) {
        let before = parsed_bytes();
        let detail = open_detail_in(
            Some(&self.root),
            &*self.parser(),
            AgentType::ClaudeCode,
            SESSION,
        )
        .unwrap();
        (detail, parsed_bytes() - before)
    }

    /// 整份解析（另起一个目录，不碰缓存里的那份）。
    fn whole(&self) -> ConversationDetail {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("-work-demo");
        fs::create_dir_all(&project).unwrap();
        let copy = project.join(format!("{SESSION}.jsonl"));
        fs::copy(&self.transcript, &copy).unwrap();
        let subagents = self.transcript.with_extension("").join("subagents");
        if subagents.is_dir() {
            let to = copy.with_extension("").join("subagents");
            fs::create_dir_all(&to).unwrap();
            for entry in fs::read_dir(subagents).unwrap() {
                let entry = entry.unwrap();
                fs::copy(entry.path(), to.join(entry.file_name())).unwrap();
            }
        }
        sanitized(ClaudeParser::with_base_dir(dir.path().to_path_buf()))
            .get_conversation(SESSION)
            .unwrap()
    }

    fn len(&self) -> u64 {
        fs::metadata(&self.transcript).unwrap().len()
    }
}

/// 两份详情一模一样：轮次（连 id）、摘要、统计、水位。
fn assert_same(shown: &ConversationDetail, whole: &ConversationDetail, what: &str) {
    assert_eq!(
        shown.turns.len(),
        whole.turns.len(),
        "{what}: turn count differs"
    );
    for (index, (a, b)) in shown.turns.iter().zip(&whole.turns).enumerate() {
        assert_eq!(
            serde_json::to_value(a).unwrap(),
            serde_json::to_value(b).unwrap(),
            "{what}: turn {index} differs"
        );
    }
    assert_eq!(
        serde_json::to_value(&shown.summary).unwrap(),
        serde_json::to_value(&whole.summary).unwrap(),
        "{what}: summary differs"
    );
    assert_eq!(
        serde_json::to_value(&shown.session_stats).unwrap(),
        serde_json::to_value(&whole.session_stats).unwrap(),
        "{what}: session stats differ"
    );
    assert_eq!(
        shown.transcript_watermark, whole.transcript_watermark,
        "{what}: watermark differs"
    );
}

#[test]
fn opening_parses_only_after_the_last_compaction_and_matches_the_whole_parse() {
    let s = setup();
    let (lines, cut) = transcript(13, true, 0);
    let offsets = write(&s.transcript, &lines);
    subagent(&s.transcript, "early", 2, 500);
    subagent(&s.transcript, "late", 11, 700);
    s.save();

    let (shown, read) = s.open();
    let whole = s.whole();
    assert_eq!(
        read,
        s.len() - offsets[cut],
        "only the bytes from the cut on"
    );
    assert_same(&shown, &whole, "saved, unchanged");
    assert_eq!(shown.summary.title.as_deref(), Some("renamed"));
    assert_eq!(shown.summary.git_branch.as_deref(), Some("feature/tail"));
    assert_eq!(shown.transcript_watermark, Some(s.len()));

    // 文件没变：命中解析缓存，一个字节都不读，结果一样。
    let (again, read) = s.open();
    assert_eq!(read, 0, "the second open is a cache hit");
    assert_same(&again, &whole, "cache hit");
}

#[test]
fn turns_written_after_the_last_save_come_from_the_parse() {
    let s = setup();
    let (mut lines, cut) = transcript(12, false, 0);
    write(&s.transcript, &lines);
    s.save();
    // 保存以后 Claude 又写了两轮，还没保存。
    for n in 12..14 {
        lines.extend(exchange(n, "feature/tail", 0));
    }
    let offsets = write(&s.transcript, &lines);

    let (shown, read) = s.open();
    assert_eq!(read, s.len() - offsets[cut]);
    let whole = s.whole();
    assert_same(&shown, &whole, "grown after the save");
    // 没有 custom-title：取最后一条 ai-title（在切点之后）。
    assert_eq!(shown.summary.title.as_deref(), Some("later title"));
}

#[test]
fn a_title_only_before_the_cut_is_carried_over() {
    let s = setup();
    // 只到第 10 轮：第 11 轮后的 ai-title 还没写，标题只在切点之前。
    let (lines, _) = transcript(11, false, 0);
    write(&s.transcript, &lines);
    s.save();
    let (shown, read) = s.open();
    assert!(read < s.len());
    assert_same(&shown, &s.whole(), "title before the cut");
    assert_eq!(shown.summary.title.as_deref(), Some("first title"));
}

#[test]
fn without_a_saved_history_the_whole_transcript_is_parsed() {
    let s = setup();
    let (lines, _) = transcript(13, true, 0);
    write(&s.transcript, &lines);

    // 从没保存过（比如保存被关掉了）：整份解析。
    let (shown, read) = s.open();
    assert_eq!(read, s.len());
    assert_same(&shown, &s.whole(), "never saved");

    // 没有存档目录（root 没设）也一样。
    let before = parsed_bytes();
    let detail = open_detail_in(None, &*s.parser(), AgentType::ClaudeCode, SESSION).unwrap();
    assert_eq!(detail.turns.len(), shown.turns.len());
    assert_eq!(
        parsed_bytes() - before,
        0,
        "same file: the whole parse is cached"
    );
}

#[test]
fn a_history_saved_before_the_last_compaction_falls_back_to_the_whole_parse() {
    let s = setup();
    let (lines, cut) = transcript(13, true, 0);
    // 存档只存到第 8 轮：最后一次压缩的切点（第 9 轮的提问）不在里面。
    write(&s.transcript, &lines[..cut]);
    s.save();
    write(&s.transcript, &lines);

    let (shown, read) = s.open();
    assert!(read > s.len(), "tried the tail, then parsed it all");
    assert_same(&shown, &s.whole(), "history behind the last compaction");
}

#[test]
fn a_saved_turn_that_no_longer_matches_falls_back_to_the_whole_parse() {
    let s = setup();
    let (mut lines, cut) = transcript(13, true, 0);
    write(&s.transcript, &lines);
    s.save();
    // 切点之后、不是最新的一轮被改写了（存档里还是旧的）：拼起来会和整份解析不一样。
    let changed = cut + 1;
    lines[changed]["message"]["content"][0]["input"]["command"] = json!("echo rewritten");
    write(&s.transcript, &lines);

    let (shown, read) = s.open();
    assert!(read > s.len());
    assert_same(&shown, &s.whole(), "rewritten after the cut");
}

#[test]
fn records_written_again_after_the_cut_are_skipped_like_the_whole_parse_does() {
    let s = setup();
    let (mut lines, cut) = transcript(13, true, 0);
    write(&s.transcript, &lines);
    s.save();
    // 保存以后，resume 把切点之前的一段历史又写了一遍（同样的 uuid），然后接着写新的一轮。
    let replay: Vec<Value> = lines[4..12].to_vec();
    lines.extend(replay);
    lines.extend(exchange(13, "feature/tail", 0));
    let offsets = write(&s.transcript, &lines);

    let (shown, read) = s.open();
    assert_eq!(read, s.len() - offsets[cut]);
    assert_same(&shown, &s.whole(), "replayed after the cut");
}

#[test]
fn a_transcript_that_lost_saved_turns_is_parsed_whole() {
    let s = setup();
    let (lines, _) = transcript(13, true, 0);
    write(&s.transcript, &lines);
    s.save();
    // 末尾两轮没了（比如文件被换成了旧的）：拼不出存档里有的那些轮次，整份解析。
    write(&s.transcript, &lines[..lines.len() - 8]);

    let (shown, read) = s.open();
    assert!(read > s.len(), "tried the tail, then parsed it all");
    assert_same(&shown, &s.whole(), "lost saved turns");
}

#[test]
fn a_transcript_without_a_compaction_is_parsed_whole() {
    let s = setup();
    let lines: Vec<Value> = (0..3).flat_map(|n| exchange(n, "main", 0)).collect();
    write(&s.transcript, &lines);
    s.save();
    // 整份解析：保存时解析的那份还在缓存里，打开直接用，切点之后的部分一个字节都没解析。
    let (shown, read) = s.open();
    assert_eq!(read, 0);
    assert_same(&shown, &s.whole(), "no compaction");
}

/// 性能对比（本机手动跑，不进 CI）：
/// `cargo test … --lib compact_tail_tests::timing -- --ignored --nocapture`
#[test]
#[ignore]
fn timing_whole_parse_vs_parse_after_the_last_compaction() {
    let s = setup();
    // 约 40 MB：每轮回答带 8 KB 文字，最后一次压缩在倒数第 3 轮附近。
    let rounds = 4000;
    let mut lines = Vec::new();
    for n in 0..rounds {
        lines.extend(exchange(n, "main", 8000));
        if n % 300 == 299 || n == rounds - 3 {
            lines.extend(compaction(n, n));
        }
    }
    write(&s.transcript, &lines);
    s.save();
    let size = s.len();

    let started = Instant::now();
    let whole = s.whole();
    let whole_time = started.elapsed();

    let started = Instant::now();
    let (cold, read) = s.open();
    let cold_time = started.elapsed();
    let started = Instant::now();
    let (_, cached_read) = s.open();
    let cached_time = started.elapsed();
    assert_same(&cold, &whole, "timing");
    println!(
        "transcript {:.1} MB, {} turns | whole parse {:?} | after last compaction: \
         first open {:?} (parsed {} bytes), cached open {:?} (parsed {} bytes)",
        size as f64 / 1e6,
        whole.turns.len(),
        whole_time,
        cold_time,
        read,
        cached_time,
        cached_read
    );
}

/// 同上，用本机一份真的记录和它的存档（只读）：
/// `CODEG_TAIL_TIMING_BASE=<Claude 的 projects 目录> CODEG_TAIL_TIMING_ROOT=<history 目录>
/// CODEG_TAIL_TIMING_SESSION=<会话 id> [CODEG_TAIL_TIMING_SAVE=1] cargo test … --lib compact_tail_tests::timing_real -- --ignored --nocapture`
#[test]
#[ignore]
fn timing_real_transcript() {
    let var = |name: &str| std::env::var(name).ok();
    let (Some(base), Some(root), Some(session)) = (
        var("CODEG_TAIL_TIMING_BASE"),
        var("CODEG_TAIL_TIMING_ROOT"),
        var("CODEG_TAIL_TIMING_SESSION"),
    ) else {
        return;
    };
    crate::parsers::transcript_cache::use_thread_cache();
    set_test_min_skip(None);
    let parser = sanitized(ClaudeParser::with_base_dir(PathBuf::from(&base)));
    if var("CODEG_TAIL_TIMING_SAVE").is_some() {
        // 存档是旧版本存的时，先用这一版存一次（只在存档的副本上做）。
        let bare = ClaudeParser::with_base_dir(PathBuf::from(&base));
        save_with(&bare, Path::new(&root), &session, false).unwrap();
    }
    let started = Instant::now();
    let whole = parser.get_conversation(&session).unwrap();
    let whole_time = started.elapsed();
    let before = parsed_bytes();
    let started = Instant::now();
    let root = PathBuf::from(root);
    let cold = open_detail_in(Some(&root), &*parser, AgentType::ClaudeCode, &session).unwrap();
    let cold_time = started.elapsed();
    let read = parsed_bytes() - before;
    let started = Instant::now();
    open_detail_in(Some(&root), &*parser, AgentType::ClaudeCode, &session).unwrap();
    let cached_time = started.elapsed();
    println!(
        "{} turns (whole) / {} turns (opened) | whole parse {:?} | after last compaction: \
         first open {:?} (parsed {} bytes), cached open {:?}",
        whole.turns.len(),
        cold.turns.len(),
        whole_time,
        cold_time,
        read,
        cached_time
    );
}
