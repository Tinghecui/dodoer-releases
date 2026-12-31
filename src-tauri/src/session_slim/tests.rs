//! `session_slim` 的测试，全部用编造的记录、临时目录。
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{json, Value};

use super::plan::{self, PlanError};
use super::*;
use crate::acp::manager::ConnectionManager;
use crate::parsers::claude::ClaudeParser;
use crate::web::event_bridge::EventEmitter;

const SESSION: &str = "slim-0000-4000-8000-00000000c0de";
const CONVERSATION: i32 = 41;

fn at(second: i64) -> String {
    let base: DateTime<Utc> = "2026-09-05T03:00:00Z".parse().unwrap();
    (base + chrono::Duration::seconds(second)).to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn usage(input: u64) -> Value {
    json!({"input_tokens": input, "output_tokens": 5,
           "cache_creation_input_tokens": 0, "cache_read_input_tokens": 100})
}

fn exchange(n: i64) -> Vec<Value> {
    let parent = (n > 0).then(|| format!("b{}", n - 1));
    vec![
        json!({"type": "user", "timestamp": at(n * 10), "uuid": format!("u{n}"),
               "parentUuid": parent, "cwd": "/work/demo", "sessionId": SESSION,
               "message": {"role": "user", "content": [{"type": "text", "text": format!("question {n}")}]}}),
        json!({"type": "assistant", "timestamp": at(n * 10 + 2), "uuid": format!("a{n}"),
               "parentUuid": format!("u{n}"), "sessionId": SESSION,
               "message": {"id": format!("msg_{n}a"), "role": "assistant", "model": "claude-opus-5",
                           "content": [{"type": "tool_use", "id": format!("toolu_{n}"), "name": "Bash",
                                        "input": {"command": format!("echo {n}")}}],
                           "usage": usage(10 + n as u64)}}),
        json!({"type": "user", "timestamp": at(n * 10 + 3), "uuid": format!("r{n}"),
               "parentUuid": format!("a{n}"), "sessionId": SESSION,
               "message": {"role": "user", "content": [
                   {"type": "tool_result", "tool_use_id": format!("toolu_{n}"), "content": format!("out {n}")}]},
               "toolUseResult": {"stdout": format!("out {n}"), "stderr": "", "interrupted": false}}),
        json!({"type": "assistant", "timestamp": at(n * 10 + 5), "uuid": format!("b{n}"),
               "parentUuid": format!("r{n}"), "sessionId": SESSION,
               "message": {"id": format!("msg_{n}b"), "role": "assistant", "model": "claude-opus-5",
                           "content": [{"type": "text", "text": format!("answer {n}")}],
                           "usage": usage(20 + n as u64)}}),
    ]
}

/// 第 `n` 轮之后的压缩；保留段从 `head` 那条开始。
fn compaction(n: i64, head: &str) -> Vec<Value> {
    vec![
        json!({"type": "system", "subtype": "compact_boundary", "timestamp": at(n * 10 + 7),
               "uuid": format!("cb{n}"), "parentUuid": null, "logicalParentUuid": format!("b{n}"),
               "content": "Conversation compacted", "sessionId": SESSION,
               "compactMetadata": {"trigger": "auto", "preTokens": 300000,
                   "preservedSegment": {"headUuid": head, "anchorUuid": format!("cs{n}"),
                                        "tailUuid": format!("b{n}")}}}),
        json!({"type": "user", "timestamp": at(n * 10 + 8), "uuid": format!("cs{n}"),
               "parentUuid": format!("cb{n}"), "isCompactSummary": true, "sessionId": SESSION,
               "message": {"role": "user", "content": format!("This session is being continued ({n})")}}),
    ]
}

fn hex(c: char) -> String {
    c.to_string().repeat(32)
}

fn shape(c: char) -> Value {
    json!({"type": "api-request-shape", "shapeHash": hex(c), "system": "x".repeat(50)})
}

fn blob(c: char) -> Value {
    json!({"type": "api-request-blob", "hash": hex(c), "content": "y".repeat(50)})
}

fn request(n: i64, shape: char, blobs: &[char]) -> Value {
    json!({"type": "api-request", "timestamp": at(n * 10 + 6), "shapeHash": hex(shape),
           "tail": {"messages": blobs.iter().map(|c| json!({"ref": hex(*c)})).collect::<Vec<_>>()}})
}

/// 12 轮；第 3、7、10 轮之后压缩（保留段从 u2、u6、r9 开始），夹着标题、
/// accumulate 类元数据、请求重放记录。
fn full() -> Vec<Value> {
    let mut lines = Vec::new();
    for n in 0..12 {
        lines.extend(exchange(n));
        match n {
            1 => {
                lines.push(json!({"type": "ai-title", "aiTitle": "first", "sessionId": SESSION}));
                lines.push(
                    json!({"type": "content-replacement", "sessionId": SESSION, "id": "cr1"}),
                );
                lines.extend([
                    shape('a'),
                    blob('b'),
                    blob('c'),
                    request(1, 'a', &['b', 'c']),
                ]);
            }
            3 => lines.extend(compaction(3, "u2")),
            5 => {
                lines.push(
                    json!({"type": "custom-title", "customTitle": "renamed", "sessionId": SESSION}),
                );
                lines.push(json!({"type": "ai-title", "aiTitle": "second", "sessionId": SESSION}));
            }
            7 => lines.extend(compaction(7, "u6")),
            8 => {
                // 切点之后引用切点之前的 shape a 和 blob b；blob c 没人再引用。
                lines.push(request(8, 'a', &['b']));
                lines.push(blob('d'));
            }
            9 => lines.push(request(9, 'a', &['d'])),
            10 => lines.extend(compaction(10, "r9")),
            _ => {}
        }
    }
    lines
}

fn text_of(lines: &[Value]) -> String {
    lines
        .iter()
        .map(|l| serde_json::to_string(l).unwrap() + "\n")
        .collect()
}

fn write_lines(path: &Path, lines: &[Value]) {
    fs::write(path, text_of(lines)).unwrap();
}

fn read_lines(path: &Path) -> Vec<Value> {
    fs::read_to_string(path)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

fn index_of(lines: &[Value], uuid: &str) -> usize {
    lines.iter().position(|l| l["uuid"] == uuid).unwrap()
}

/// 选点、写出、自检，返回写出的行和自检结果。
fn slim_file(dir: &Path, lines: &[Value], keep: usize) -> (plan::Plan, PathBuf, Vec<Check>) {
    let src = dir.join("src.jsonl");
    write_lines(&src, lines);
    let scan = plan::scan(&src).unwrap();
    let plan = plan::choose(&scan, keep).unwrap();
    let out = dir.join(format!("slim-{keep}.jsonl"));
    let mut file = fs::File::create(&out).unwrap();
    plan::write(&scan, &plan, &src, &mut file).unwrap();
    let checks = plan::check(&scan, &plan, &src, &out).unwrap();
    (plan, out, checks)
}

#[test]
fn keep_two_cuts_at_the_prompt_before_the_second_last_compactions_preserved_segment() {
    let tmp = tempfile::tempdir().unwrap();
    let lines = full();
    let (plan, out, checks) = slim_file(tmp.path(), &lines, 2);
    assert!(plan::passed(&checks), "{checks:?}");
    assert_eq!(plan.boundary_ordinal, 2);
    assert_eq!(plan.boundary_line, index_of(&lines, "cb7") + 1);
    assert_eq!(plan.cut_line, index_of(&lines, "u6") + 1);
    assert_eq!(plan.cut_time.as_deref(), Some(at(60).as_str()));
    // 最后一条 ai-title、custom-title、content-replacement；shape a、blob b（切点之后引用）。
    assert_eq!(plan.carried_meta, 3);
    assert_eq!((plan.carried_shapes, plan.carried_blobs), (1, 1));

    let slim = read_lines(&out);
    let head: Vec<&str> = slim[..5]
        .iter()
        .map(|l| l["type"].as_str().unwrap())
        .collect();
    // 带上的行按原来的先后放在文件头。
    assert_eq!(
        head,
        [
            "content-replacement",
            "api-request-shape",
            "api-request-blob",
            "custom-title",
            "ai-title"
        ]
    );
    assert_eq!(slim[4]["aiTitle"], "second");
    assert_eq!(slim[2]["hash"], hex('b'));
    assert_eq!(slim[5]["uuid"], "u6");
    assert_eq!(&slim[5..], &lines[index_of(&lines, "u6")..]);
    assert_eq!(plan.kept_lines, slim.len());
    assert_eq!(
        plan.kept_bytes + plan.removed_bytes,
        text_of(&lines).len() as u64
    );
}

#[test]
fn keep_one_walks_back_from_a_preserved_tool_result_to_its_prompt() {
    let tmp = tempfile::tempdir().unwrap();
    let lines = full();
    let (plan, out, checks) = slim_file(tmp.path(), &lines, 1);
    assert!(plan::passed(&checks), "{checks:?}");
    assert_eq!(plan.boundary_ordinal, 3);
    // 保留段从 r9（工具结果）开始：退到 u9。
    assert_eq!(plan.cut_line, index_of(&lines, "u9") + 1);
    // request 9 引用 shape a（切点之前）和 blob d（也在切点之前）。
    assert_eq!((plan.carried_shapes, plan.carried_blobs), (1, 1));
    let slim = read_lines(&out);
    assert!(slim.iter().any(|l| l["hash"] == hex('d')));
    assert!(!slim
        .iter()
        .any(|l| l["hash"] == hex('b') || l["hash"] == hex('c')));

    let (plan3, _, checks) = slim_file(tmp.path(), &lines, 3);
    assert!(plan::passed(&checks), "{checks:?}");
    assert_eq!(plan3.cut_line, index_of(&lines, "u2") + 1);
}

#[test]
fn a_blob_redefined_after_the_cut_is_not_carried() {
    let tmp = tempfile::tempdir().unwrap();
    let mut lines = full();
    // blob b 在切点之后又写了一份。
    let at8 = index_of(&lines, "u8");
    lines.insert(at8, blob('b'));
    let (plan, _, checks) = slim_file(tmp.path(), &lines, 2);
    assert!(plan::passed(&checks), "{checks:?}");
    assert_eq!((plan.carried_shapes, plan.carried_blobs), (1, 0));
}

#[test]
fn too_few_compactions_or_none_to_remove_are_refused() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("src.jsonl");
    write_lines(&src, &full());
    let scan = plan::scan(&src).unwrap();
    assert_eq!(scan.compactions(), 3);
    assert_eq!(
        plan::choose(&scan, 4).unwrap_err(),
        PlanError::TooFewCompactions { have: 3, want: 4 }
    );
    assert!(plan::choose(&scan, 0).is_err());

    // 保留段一直退到第一条提问：没有可去掉的。
    let mut lines = exchange(0);
    lines.extend(exchange(1));
    lines.extend(compaction(1, "u0"));
    write_lines(&src, &lines);
    let scan = plan::scan(&src).unwrap();
    assert_eq!(
        plan::choose(&scan, 1).unwrap_err(),
        PlanError::NothingToRemove
    );
}

#[test]
fn a_half_written_last_line_is_reported_not_kept() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("src.jsonl");
    let mut text = text_of(&full());
    text.push_str("{\"type\":\"user\",\"uu");
    fs::write(&src, &text).unwrap();
    let scan = plan::scan(&src).unwrap();
    assert_eq!(scan.partial_tail, 18);
    assert_eq!(scan.lines(), full().len());
}

/// 自检能抓出各种坏文件。
#[test]
fn the_checks_catch_damaged_results() {
    let tmp = tempfile::tempdir().unwrap();
    let lines = full();
    let src = tmp.path().join("src.jsonl");
    write_lines(&src, &lines);
    let scan = plan::scan(&src).unwrap();
    let plan = plan::choose(&scan, 2).unwrap();
    let good = tmp.path().join("good.jsonl");
    plan::write(&scan, &plan, &src, &mut fs::File::create(&good).unwrap()).unwrap();
    let good_lines = read_lines(&good);

    let failing = |name: &str, damaged: &str| -> Vec<&'static str> {
        let path = tmp.path().join(format!("{name}.jsonl"));
        fs::write(&path, damaged).unwrap();
        plan::check(&scan, &plan, &src, &path)
            .unwrap()
            .into_iter()
            .filter(|c| !c.ok)
            .map(|c| c.name)
            .collect()
    };
    let without = |pred: &dyn Fn(&Value) -> bool| -> String {
        text_of(
            &good_lines
                .iter()
                .filter(|l| !pred(l))
                .cloned()
                .collect::<Vec<_>>(),
        )
    };

    // 最后一行被截断。
    let text = fs::read_to_string(&good).unwrap();
    let cut_short = &text[..text.len() - 10];
    let failed = failing("short", cut_short);
    assert!(failed.contains(&"lines_parse"), "{failed:?}");
    assert!(failed.contains(&"last_line_same"), "{failed:?}");

    // 中间一行不是 JSON。
    let garbled = text.replacen("\"question 8\"", "\"question 8", 1);
    assert!(failing("garbled", &garbled).contains(&"lines_parse"));

    // 保留段第一条丢了。
    let failed = failing("no-preserved", &without(&|l| l["uuid"] == "u6"));
    assert!(failed.contains(&"preserved_segments_kept"), "{failed:?}");

    // 最后一个边界丢了。
    let failed = failing("no-boundary", &without(&|l| l["uuid"] == "cb10"));
    assert!(failed.contains(&"boundaries_kept"), "{failed:?}");

    // 中间少了一条：后面那条的父指针断了。
    let failed = failing("gap", &without(&|l| l["uuid"] == "a8"));
    assert!(failed.contains(&"parents_linked"), "{failed:?}");

    // 带上的 blob 丢了。
    let failed = failing("no-blob", &without(&|l| l["hash"] == hex('b')));
    assert!(failed.contains(&"api_request_refs"), "{failed:?}");

    // 最后多了一行。
    let mut extra = text.clone();
    extra.push_str("{\"type\":\"mode\"}\n");
    let failed = failing("extra", &extra);
    assert!(failed.contains(&"last_line_same"), "{failed:?}");
    assert!(failed.contains(&"matches_plan"), "{failed:?}");

    // 好的那份全过。
    assert!(failing("good-again", &text).is_empty());
}

// ── 整个流程 ───────────────────────────────────────────────────────────────

/// 一次只跑一个（`one_at_a_time` 是进程全局的）。用 tokio 的锁：要跨过 await 拿着。
async fn serial() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::LazyLock<tokio::sync::Mutex<()>> =
        std::sync::LazyLock::new(|| tokio::sync::Mutex::new(()));
    LOCK.lock().await
}

struct Setup {
    _dir: tempfile::TempDir,
    base: PathBuf,
    transcript: PathBuf,
    oracle_base: PathBuf,
    ctx: Ctx,
}

fn setup() -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().join("claude");
    fs::create_dir_all(base.join("-work-demo")).unwrap();
    let oracle_base = dir.path().join("oracle");
    fs::create_dir_all(oracle_base.join("-work-demo")).unwrap();
    let ctx = Ctx {
        manager: ConnectionManager::new(),
        paths: Paths {
            history_root: dir.path().join("history"),
            backups_root: dir.path().join("backups").join("slim"),
        },
        settle: Duration::from_millis(600),
    };
    Setup {
        transcript: base.join("-work-demo").join(format!("{SESSION}.jsonl")),
        base,
        oracle_base,
        ctx,
        _dir: dir,
    }
}

impl Setup {
    fn session(&self) -> Session {
        let base = self.base.clone();
        Session {
            conversation_id: CONVERSATION,
            session_id: SESSION.to_string(),
            transcript: self.transcript.clone(),
            parser_at: Arc::new(
                move |dir: Option<&Path>| -> Box<dyn crate::parsers::AgentParser> {
                    Box::new(ClaudeParser::with_base_dir(
                        dir.map_or_else(|| base.clone(), Path::to_path_buf),
                    ))
                },
            ),
        }
    }

    /// 打开会话时看到的（存档兜底之后）。
    fn shown(&self) -> Vec<Value> {
        let parsed = ClaudeParser::with_base_dir(self.base.clone())
            .get_conversation(SESSION)
            .unwrap()
            .turns;
        content(&shown(&self.ctx.paths.history_root, SESSION, parsed))
    }

    /// 没裁过的 `lines` 解析出来的。
    fn expected(&self, lines: &[Value]) -> Vec<Value> {
        write_lines(
            &self
                .oracle_base
                .join("-work-demo")
                .join(format!("{SESSION}.jsonl")),
            lines,
        );
        content(
            &ClaudeParser::with_base_dir(self.oracle_base.clone())
                .get_conversation(SESSION)
                .unwrap()
                .turns,
        )
    }

    fn backups(&self) -> Vec<PathBuf> {
        let dir = self.ctx.paths.backups_root.join(CONVERSATION.to_string());
        let mut found: Vec<PathBuf> = fs::read_dir(dir)
            .map(|e| e.flatten().map(|e| e.path()).collect())
            .unwrap_or_default();
        found.sort();
        found
    }

    fn strays(&self) -> Vec<String> {
        fs::read_dir(self.transcript.parent().unwrap())
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with('.'))
            .collect()
    }
}

#[tokio::test]
async fn a_dry_run_changes_nothing() {
    let _serial = serial().await;
    let s = setup();
    write_lines(&s.transcript, &full());
    let before = fs::read(&s.transcript).unwrap();
    let report = dry_run(&s.ctx, s.session(), 2).await.unwrap();
    assert!(report.dry_run);
    assert_eq!(report.compactions, 3);
    assert_eq!(report.plan.cut_line, index_of(&full(), "u6") + 1);
    assert!(plan::passed(&report.checks), "{:?}", report.checks);
    assert_eq!(fs::read(&s.transcript).unwrap(), before);
    assert!(s.backups().is_empty());
    assert!(
        !s.ctx.paths.history_root.exists(),
        "a dry run saves nothing"
    );
}

/// 裁剪、用 #3491 的流程打开和保存、再从备份恢复。
#[tokio::test]
async fn slimming_keeps_the_whole_history_and_a_restore_undoes_it() {
    let _serial = serial().await;
    let s = setup();
    let lines = full();
    write_lines(&s.transcript, &lines);
    let original = fs::read(&s.transcript).unwrap();
    let expected = s.expected(&lines);

    let report = slim(&s.ctx, s.session(), 2).await.unwrap();
    assert!(!report.dry_run);
    assert!(plan::passed(&report.checks), "{:?}", report.checks);
    let names: Vec<&str> = report.checks.iter().map(|c| c.name).collect();
    assert!(names.contains(&"codeg_shows_same_history"), "{names:?}");
    assert!(names.contains(&"codeg_saves_nothing_new"), "{names:?}");
    #[cfg(target_os = "linux")]
    assert_eq!(report.process_check, "checked");
    assert!(s.strays().is_empty(), "{:?}", s.strays());
    assert!(!s.ctx.manager.conversation_under_maintenance(CONVERSATION));

    // 文件变短了，最后一行不变；正文从 u6 开始。
    let slimmed = read_lines(&s.transcript);
    assert!(slimmed.len() < lines.len());
    assert_eq!(slimmed.last(), lines.last());
    assert_eq!(slimmed[5]["uuid"], "u6");

    // 备份能解出原文件。
    let backup_dir = report.backup.clone().unwrap();
    let backup = backup::open(&backup_dir).unwrap();
    assert_eq!(backup.manifest.conversation_id, CONVERSATION);
    assert_eq!(
        backup.manifest.slim.as_ref().unwrap().cut_line,
        report.plan.cut_line
    );
    let mut out = Vec::new();
    backup::extract(&backup, &mut out).unwrap();
    assert_eq!(out, original);
    assert!(!backup_dir.join("check").exists());

    // 打开：和没裁过一样；保存：存档不多一轮。
    assert_eq!(s.shown(), expected);
    let stored = history_store::read(&s.ctx.paths.history_root, AgentType::ClaudeCode, SESSION)
        .unwrap()
        .turns
        .len();
    let parser = ClaudeParser::with_base_dir(s.base.clone());
    history_capture::save_with(&parser, &s.ctx.paths.history_root, SESSION, true).unwrap();
    let stored_after =
        history_store::read(&s.ctx.paths.history_root, AgentType::ClaudeCode, SESSION)
            .unwrap()
            .turns
            .len();
    assert_eq!(stored_after, stored);
    assert_eq!(s.shown(), expected);

    // Claude 接着写两轮，再恢复：恢复前的文件另有备份，恢复后是原文件。
    let mut grown = slimmed.clone();
    grown.extend(exchange(12));
    write_lines(&s.transcript, &grown);
    let restored = restore(&s.ctx, s.session(), backup.clone(), false)
        .await
        .unwrap();
    assert_eq!(fs::read(&s.transcript).unwrap(), original);
    let before_restore = backup::open(&restored.before_restore_backup.unwrap()).unwrap();
    assert_eq!(
        before_restore.manifest.kind,
        backup::BackupKind::BeforeRestore
    );
    let mut out = Vec::new();
    backup::extract(&before_restore, &mut out).unwrap();
    assert_eq!(out, text_of(&grown).into_bytes());
    assert!(restored.notes.is_empty(), "{:?}", restored.notes);
    // 新写的那一轮已经进了存档：恢复后、再保存之前，打开看得到它。
    let mut all = lines.clone();
    all.extend(exchange(12));
    assert_eq!(s.shown(), s.expected(&all));
    // 再保存：换回来的早期轮次不会被当成新的再存一遍；之后看到的就是换回来的文件
    // （恢复的意思：Claude 那边也回到了裁剪前）。
    let stored = history_store::read(&s.ctx.paths.history_root, AgentType::ClaudeCode, SESSION)
        .unwrap()
        .turns
        .len();
    history_capture::save_with(&parser, &s.ctx.paths.history_root, SESSION, true).unwrap();
    let stored_after =
        history_store::read(&s.ctx.paths.history_root, AgentType::ClaudeCode, SESSION)
            .unwrap()
            .turns
            .len();
    assert_eq!(stored_after, stored, "no turn saved twice");
    assert_eq!(s.shown(), expected);
    assert!(s.strays().is_empty(), "{:?}", s.strays());
}

#[tokio::test]
async fn a_busy_conversation_is_refused_and_left_alone() {
    let _serial = serial().await;
    let s = setup();
    write_lines(&s.transcript, &full());
    let before = fs::read(&s.transcript).unwrap();
    s.ctx
        .manager
        .insert_test_connection("conn-busy", AgentType::ClaudeCode, None, EventEmitter::Noop)
        .await;
    let state = s.ctx.manager.get_state("conn-busy").await.unwrap();
    {
        let mut st = state.write().await;
        st.conversation_id = Some(CONVERSATION);
        st.turn_in_flight = true;
    }
    let err = slim(&s.ctx, s.session(), 2).await.unwrap_err();
    assert_eq!(err.code, "session_busy");
    assert!(err.message.contains("a turn is running"), "{}", err.message);
    assert_eq!(fs::read(&s.transcript).unwrap(), before);
    assert!(s.backups().is_empty());
    assert!(
        s.ctx.manager.get_state("conn-busy").await.is_some(),
        "not disconnected"
    );
    assert!(!s.ctx.manager.conversation_under_maintenance(CONVERSATION));

    {
        let mut st = state.write().await;
        st.turn_in_flight = false;
        st.status = crate::acp::types::ConnectionStatus::Connected;
    }
    // 空闲了：断开它，裁剪成功。
    let report = slim(&s.ctx, s.session(), 2).await.unwrap();
    assert_eq!(report.disconnected, 1);
    assert!(s.ctx.manager.get_state("conn-busy").await.is_none());
}

#[tokio::test]
async fn a_maintained_conversation_takes_no_new_connection() {
    let _serial = serial().await;
    let manager = ConnectionManager::new();
    let guard = manager
        .begin_maintenance(CONVERSATION, AgentType::ClaudeCode, SESSION)
        .unwrap();
    assert!(manager
        .begin_maintenance(CONVERSATION, AgentType::ClaudeCode, SESSION)
        .is_none());
    let err = manager
        .spawn_agent(
            AgentType::ClaudeCode,
            None,
            Some(SESSION.to_string()),
            Default::default(),
            "test-window".to_string(),
            EventEmitter::Noop,
            None,
            Default::default(),
        )
        .await
        .unwrap_err();
    assert!(err.to_string().contains("sessions slim"), "{err}");
    drop(guard);
    assert!(!manager.session_under_maintenance(AgentType::ClaudeCode, SESSION));
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_process_still_on_the_session_stops_the_slim() {
    let _serial = serial().await;
    let s = setup();
    write_lines(&s.transcript, &full());
    let before = fs::read(&s.transcript).unwrap();
    let mut child = std::process::Command::new("sh")
        .args(["-c", "sleep 30", SESSION])
        .spawn()
        .unwrap();
    let err = slim(&s.ctx, s.session(), 2).await.unwrap_err();
    let _ = child.kill();
    let _ = child.wait();
    assert_eq!(err.code, "process_still_running");
    assert!(
        err.message.contains(&child.id().to_string()),
        "{}",
        err.message
    );
    assert_eq!(fs::read(&s.transcript).unwrap(), before);
    assert!(s.backups().is_empty());
}

#[tokio::test]
async fn a_failed_slim_leaves_the_transcript_as_it_was() {
    let _serial = serial().await;
    let s = setup();
    write_lines(&s.transcript, &full());
    let before = fs::read(&s.transcript).unwrap();
    // 备份目录的位置被一个文件占了：备份做不成。
    fs::create_dir_all(s.ctx.paths.backups_root.parent().unwrap()).unwrap();
    fs::write(&s.ctx.paths.backups_root, "not a directory").unwrap();
    let err = slim(&s.ctx, s.session(), 2).await.unwrap_err();
    assert_eq!(err.code, "backup_failed");
    assert_eq!(fs::read(&s.transcript).unwrap(), before);
    assert!(s.strays().is_empty(), "{:?}", s.strays());
    assert!(!s.ctx.manager.conversation_under_maintenance(CONVERSATION));

    // 选不出切点：什么都没做，连存档都没存。
    fs::remove_file(&s.ctx.paths.backups_root).unwrap();
    let err = slim(&s.ctx, s.session(), 9).await.unwrap_err();
    assert_eq!(err.code, "nothing_to_slim");
    assert!(err.usage);
    assert_eq!(fs::read(&s.transcript).unwrap(), before);
}

#[tokio::test]
async fn a_damaged_backup_is_not_restored() {
    let _serial = serial().await;
    let s = setup();
    write_lines(&s.transcript, &full());
    let report = slim(&s.ctx, s.session(), 2).await.unwrap();
    let slimmed = fs::read(&s.transcript).unwrap();
    let backup = backup::open(&report.backup.unwrap()).unwrap();
    let mut bytes = fs::read(backup.archive()).unwrap();
    let mid = bytes.len() / 2;
    bytes[mid] ^= 0x55;
    fs::write(backup.archive(), bytes).unwrap();
    let err = restore(&s.ctx, s.session(), backup.clone(), true)
        .await
        .unwrap_err();
    assert_eq!(err.code, "bad_backup");
    let err = restore(&s.ctx, s.session(), backup, false)
        .await
        .unwrap_err();
    assert_eq!(err.code, "bad_backup");
    assert_eq!(fs::read(&s.transcript).unwrap(), slimmed);
    assert!(s.strays().is_empty(), "{:?}", s.strays());
}

/// 切点之前开始的子智能体（`<会话>/subagents/` 里的文件裁剪不动）：它的用量留在存档里
/// 的早期轮次上，不会堆到裁剪后的最后一轮，所以带子智能体的会话也裁得了。
#[tokio::test]
async fn a_sub_agent_from_before_the_cut_does_not_move_to_the_last_turn() {
    let _serial = serial().await;
    let s = setup();
    let lines = full();
    write_lines(&s.transcript, &lines);
    let sub = |base: &Path| {
        let dir = base.join("-work-demo").join(SESSION).join("subagents");
        fs::create_dir_all(&dir).unwrap();
        let records = [
            json!({"type": "user", "timestamp": at(22), "uuid": "s1", "isSidechain": true,
                   "sessionId": SESSION, "message": {"role": "user", "content": "look"}}),
            json!({"type": "assistant", "timestamp": at(23), "uuid": "s2", "parentUuid": "s1",
                   "isSidechain": true, "sessionId": SESSION,
                   "message": {"id": "msg_sub", "role": "assistant", "model": "claude-opus-5",
                               "content": [{"type": "text", "text": "seen"}],
                               "usage": usage(5000)}}),
        ];
        write_lines(&dir.join("agent-early.jsonl"), &records);
    };
    sub(&s.base);
    sub(&s.oracle_base);
    let expected = s.expected(&lines);

    let report = slim(&s.ctx, s.session(), 2).await.unwrap();
    assert!(plan::passed(&report.checks), "{:?}", report.checks);
    assert_eq!(s.shown(), expected);
}

/// 存档里已经有同一轮的旧版本（两遍保存之间这一轮又变了）：裁剪后打开会话走存档兜底，
/// 旧版本也显示（#1294 原有的取舍）；自检拿存档比，不会因此永远不过。
#[tokio::test]
async fn older_versions_in_the_saved_history_do_not_block_the_slim() {
    let _serial = serial().await;
    let s = setup();
    let lines = full();
    let mut draft = lines.clone();
    let at8 = index_of(&draft, "b8");
    draft[at8]["message"]["content"][0]["text"] = json!("answer 8 (draft)");
    let parser = ClaudeParser::with_base_dir(s.base.clone());
    write_lines(&s.transcript, &draft);
    history_capture::save_with(&parser, &s.ctx.paths.history_root, SESSION, true).unwrap();
    write_lines(&s.transcript, &lines);
    history_capture::save_with(&parser, &s.ctx.paths.history_root, SESSION, true).unwrap();
    let stored = history_store::read(&s.ctx.paths.history_root, AgentType::ClaudeCode, SESSION)
        .unwrap()
        .turns
        .len();
    assert!(
        stored > s.expected(&lines).len(),
        "an older version is saved"
    );

    let report = slim(&s.ctx, s.session(), 2).await.unwrap();
    assert!(plan::passed(&report.checks), "{:?}", report.checks);
    assert_eq!(s.shown().len(), stored);
}
