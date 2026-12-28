//! 交接编排（#1982 第 6 行）的测试：假的 daemon（连接、回合、库）配假的或真的「换程序」。

use super::*;
use crate::acp::connection_handoff::{ConnectionSeed, HandedOverConnection};
use crate::acp::session_state::SessionState;
use crate::models::agent::AgentType;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

const SHORT: Duration = Duration::from_millis(150);

/// 一条假连接。
struct FakeConn {
    id: &'static str,
    conversation_id: Option<i32>,
    running: bool,
    /// 在跑的回合到这个时候自己结束。
    finishes_at: Option<tokio::time::Instant>,
    /// 取消以后回合结束。
    stops_on_cancel: bool,
    /// 交不出（比如取消以后还在跑）。
    refuses_handover: bool,
}

impl FakeConn {
    fn idle(id: &'static str, conversation_id: i32) -> Self {
        Self {
            id,
            conversation_id: Some(conversation_id),
            running: false,
            finishes_at: None,
            stops_on_cancel: false,
            refuses_handover: false,
        }
    }

    fn running(id: &'static str, conversation_id: i32) -> Self {
        Self {
            running: true,
            stops_on_cancel: true,
            ..Self::idle(id, conversation_id)
        }
    }
}

struct FakeHost {
    dir: tempfile::TempDir,
    gate: PromptGate,
    conns: Mutex<Vec<FakeConn>>,
    /// 按顺序记下的调用：`interrupt`、`cancel:<id>`、`hand_over:<id>`、`disconnect:<id>`、
    /// `terminals`、`resumed:<id>`（交接中止、连接接着跑）。
    log: Arc<Mutex<Vec<String>>>,
    background: Vec<i32>,
    db_held: Arc<AtomicBool>,
    /// daemon 听的接来的 socket（#2765）。
    listener: Option<i32>,
    /// 停没停 accept（#2765）。
    accept_paused: Arc<AtomicBool>,
}

impl FakeHost {
    fn new(conns: Vec<FakeConn>) -> Self {
        Self {
            dir: tempfile::tempdir().unwrap(),
            gate: PromptGate::default(),
            conns: Mutex::new(conns),
            log: Arc::default(),
            background: vec![77],
            db_held: Arc::default(),
            listener: None,
            accept_paused: Arc::default(),
        }
    }

    fn calls(&self) -> Vec<String> {
        self.log.lock().unwrap().clone()
    }

    fn called(&self, what: &str) -> bool {
        self.calls().iter().any(|c| c == what)
    }

    fn file(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }
}

fn seed(connection_id: &str, conversation_id: Option<i32>) -> ConnectionSeed {
    let mut state = SessionState::new(
        connection_id.to_string(),
        AgentType::ClaudeCode,
        None,
        "main".to_string(),
        None,
    );
    state.conversation_id = conversation_id;
    ConnectionSeed {
        connection_id: connection_id.to_string(),
        agent_type: AgentType::ClaudeCode,
        working_dir: None,
        owner_window_label: "main".to_string(),
        session_id: format!("sess-{connection_id}"),
        initialize: None,
        delegation_token: None,
        snapshot: state.to_snapshot(),
        mcp_servers: Vec::new(),
        delegation_enabled: false,
        result_tool_available: false,
        background_activity_at: None,
        async_task_activity_at: None,
    }
}

/// 库被拿住；丢掉时放开。
struct DbHold(Arc<AtomicBool>);

impl Drop for DbHold {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

#[async_trait]
impl HandoffHost for FakeHost {
    fn data_dir(&self) -> &Path {
        self.dir.path()
    }

    fn prompt_gate(&self) -> &PromptGate {
        &self.gate
    }

    async fn connections(&self) -> Vec<HandoffCandidate> {
        let now = tokio::time::Instant::now();
        let mut conns = self.conns.lock().unwrap();
        conns
            .iter_mut()
            .map(|c| {
                if c.finishes_at.is_some_and(|at| now >= at) {
                    c.running = false;
                }
                HandoffCandidate {
                    id: c.id.to_string(),
                    conversation_id: c.conversation_id,
                    running: c.running,
                    scratch_dir: Some(format!("scratch-{}", c.id)),
                }
            })
            .collect()
    }

    async fn interrupt_running_turns(&self) -> Vec<i32> {
        self.log.lock().unwrap().push("interrupt".into());
        self.conns
            .lock()
            .unwrap()
            .iter()
            .filter(|c| c.running)
            .filter_map(|c| c.conversation_id)
            .collect()
    }

    async fn cancel_turn(&self, connection_id: &str) {
        self.log
            .lock()
            .unwrap()
            .push(format!("cancel:{connection_id}"));
        for c in self.conns.lock().unwrap().iter_mut() {
            if c.id == connection_id && c.stops_on_cancel {
                c.running = false;
            }
        }
    }

    async fn conversations_with_background_work(&self) -> Vec<i32> {
        self.background.clone()
    }

    async fn hand_over(&self, connection_id: &str) -> Result<HandoffTicket, AcpError> {
        self.log
            .lock()
            .unwrap()
            .push(format!("hand_over:{connection_id}"));
        let (conversation_id, running, refuses) = {
            let conns = self.conns.lock().unwrap();
            let c = conns
                .iter()
                .find(|c| c.id == connection_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(connection_id.into()))?;
            (c.conversation_id, c.running, c.refuses_handover)
        };
        if running || refuses {
            return Err(AcpError::TurnInProgress);
        }
        let (stdout, stdin) = std::io::pipe().unwrap();
        let (stderr, _) = std::io::pipe().unwrap();
        let (resume_tx, resume_rx) = tokio::sync::oneshot::channel();
        let log = Arc::clone(&self.log);
        let id = connection_id.to_string();
        tokio::spawn(async move {
            if resume_rx.await.is_ok() {
                log.lock().unwrap().push(format!("resumed:{id}"));
            }
        });
        Ok(HandoffTicket::new(
            HandedOverConnection {
                pid: 50_000,
                stdin: stdin.into(),
                stdout: stdout.into(),
                stderr: stderr.into(),
                leftover: b"half a li".to_vec(),
                run_marker: Some(format!("run-{connection_id}")),
                lines_processed: 4,
                cancelled_requests: Vec::new(),
                seed: seed(connection_id, conversation_id),
            },
            resume_tx,
        ))
    }

    async fn disconnect(&self, connection_id: &str) {
        self.log
            .lock()
            .unwrap()
            .push(format!("disconnect:{connection_id}"));
        self.conns.lock().unwrap().retain(|c| c.id != connection_id);
    }

    async fn close_terminals(&self) {
        self.log.lock().unwrap().push("terminals".into());
    }

    async fn hold_database(&self) -> Result<Box<dyn Send>, String> {
        self.db_held.store(true, Ordering::SeqCst);
        Ok(Box::new(DbHold(Arc::clone(&self.db_held))))
    }

    fn listener_fd(&self) -> Option<i32> {
        self.listener
    }

    fn pause_accepting(&self, paused: bool) {
        self.accept_paused.store(paused, Ordering::SeqCst);
    }
}

/// `execve` 那一刻看到的。
#[derive(Debug, Clone)]
struct AtExec {
    keep: Vec<i32>,
    gate_closed: bool,
    db_held: bool,
    accept_paused: bool,
    manifest: HandoffManifest,
    intent: serde_json::Value,
    resume: serde_json::Value,
    log: Vec<String>,
}

/// 假的「换上去的程序」：预检按设定回，`execve` 记下那一刻的样子后失败（像文件不在）。
struct FakeReplacement {
    target: PathBuf,
    data_dir: PathBuf,
    /// 第一次预检（空清单）过不过。
    preflight_ok: bool,
    /// 第二次预检（真的清单）过不过。
    manifest_ok: bool,
    /// 这个程序读得懂的清单版本：默认和本程序一样；模拟已发布的老版本时只给 `[1]`。
    reads: &'static [u32],
    checks: Mutex<Vec<HandoffManifest>>,
    at_exec: Mutex<Option<AtExec>>,
    gate: PromptGate,
    db_held: Arc<AtomicBool>,
    accept_paused: Arc<AtomicBool>,
    log: Arc<Mutex<Vec<String>>>,
}

impl FakeReplacement {
    fn for_host(host: &FakeHost) -> Self {
        Self {
            target: PathBuf::from("/opt/codeg/current/codeg-server"),
            data_dir: host.dir.path().to_path_buf(),
            preflight_ok: true,
            manifest_ok: true,
            reads: crate::handoff::SUPPORTED_VERSIONS,
            checks: Mutex::default(),
            at_exec: Mutex::default(),
            gate: host.gate.clone(),
            db_held: Arc::clone(&host.db_held),
            accept_paused: Arc::clone(&host.accept_paused),
            log: Arc::clone(&host.log),
        }
    }

    fn at_exec(&self) -> AtExec {
        self.at_exec.lock().unwrap().clone().expect("走到了 execve")
    }
}

fn read_json(path: &Path) -> serde_json::Value {
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

#[async_trait]
impl Replacement for FakeReplacement {
    fn target(&self) -> &Path {
        &self.target
    }

    async fn check(&self, manifest: &Path) -> Result<(), String> {
        let parsed =
            crate::handoff::read_supporting(manifest, self.reads).map_err(|e| e.to_string())?;
        let first = {
            let mut checks = self.checks.lock().unwrap();
            checks.push(parsed);
            checks.len() == 1
        };
        if !first && !self.manifest_ok {
            // 慢一点，好让测试在交接中途发一条消息。
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        match (first, self.preflight_ok, self.manifest_ok) {
            (true, false, _) => Err("unsupported handoff manifest version 1".into()),
            (false, _, false) => Err("connection #0: missing field".into()),
            _ => Ok(()),
        }
    }

    fn exec(&self, keep: &[i32]) -> std::io::Error {
        *self.at_exec.lock().unwrap() = Some(AtExec {
            keep: keep.to_vec(),
            gate_closed: self.gate.is_closed(),
            db_held: self.db_held.load(Ordering::SeqCst),
            accept_paused: self.accept_paused.load(Ordering::SeqCst),
            manifest: crate::handoff::read(&manifest_path(&self.data_dir)).unwrap(),
            intent: read_json(&self.data_dir.join(INTENT_FILE)),
            resume: read_json(&self.data_dir.join(RESUME_FILE)),
            log: self.log.lock().unwrap().clone(),
        });
        std::io::Error::from(std::io::ErrorKind::NotFound)
    }
}

/// 等 `resumed:<id>` 出现（交出的票被丢掉后由后台任务记下）。
async fn wait_resumed(host: &FakeHost, ids: &[&str]) {
    for _ in 0..100 {
        if ids.iter().all(|id| host.called(&format!("resumed:{id}"))) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("连接没有接着跑：{:?}", host.calls());
}

#[tokio::test]
async fn a_failed_preflight_touches_nothing() {
    let host = FakeHost::new(vec![FakeConn::idle("a", 1), FakeConn::running("b", 2)]);
    let replacement = FakeReplacement {
        preflight_ok: false,
        ..FakeReplacement::for_host(&host)
    };
    let err = hand_off(&host, &replacement, Duration::ZERO).await;
    assert!(matches!(err, HandoffError::Preflight(_)), "{err}");
    assert!(err.to_string().contains("unsupported"), "{err}");
    // 预检用的是一份没有连接、带版本号的清单。
    let checks = replacement.checks.lock().unwrap().clone();
    assert_eq!(checks.len(), 1);
    assert!(checks[0].connections.is_empty());
    assert_eq!(checks[0].daemon_pid, std::process::id());
    // 什么都没动：没取消、没交出、闸门开着、没留文件。
    assert!(host.calls().is_empty(), "{:?}", host.calls());
    assert!(!host.gate.is_closed());
    let left: Vec<_> = std::fs::read_dir(host.dir.path()).unwrap().collect();
    assert!(left.is_empty(), "{left:?}");
}

/// 换上去的是已发布的 v0.6.284 到 v0.6.293（认 `--handoff-check`、只认版本 1 的清单、
/// 不会从继承的管道接访问令牌）：第 1 步预检就被它拒绝，什么都不动。不能删，见
/// `handoff.rs` 的 `releases_that_cannot_take_the_secret_pipe_reject_this_manifest`。
#[tokio::test]
async fn a_release_that_reads_only_version_1_fails_the_first_preflight() {
    let host = FakeHost::new(vec![FakeConn::idle("a", 1), FakeConn::running("b", 2)]);
    let replacement = FakeReplacement {
        reads: &[1],
        ..FakeReplacement::for_host(&host)
    };
    let err = hand_off(&host, &replacement, Duration::ZERO).await;
    assert!(matches!(err, HandoffError::Preflight(_)), "{err}");
    assert!(err.to_string().contains("unsupported"), "{err}");
    assert!(err.to_string().contains("version 2"), "{err}");
    // 预检读不懂，一份都没记下；闸门开着、没取消、没交出、没留文件。
    assert!(replacement.checks.lock().unwrap().is_empty());
    assert!(host.calls().is_empty(), "{:?}", host.calls());
    assert!(!host.gate.is_closed());
    assert!(!host.file(INTENT_FILE).exists());
    assert!(!host.file(RESUME_FILE).exists());
    assert!(!host.file(crate::handoff::MANIFEST_FILE).exists());
    let left: Vec<_> = std::fs::read_dir(host.dir.path()).unwrap().collect();
    assert!(left.is_empty(), "{left:?}");
    assert!(replacement.at_exec.lock().unwrap().is_none());
}

#[tokio::test]
async fn idle_connections_are_handed_over_with_fallback_files_then_exec() {
    let host = FakeHost::new(vec![FakeConn::idle("a", 1), FakeConn::idle("b", 2)]);
    let replacement = FakeReplacement::for_host(&host);
    let err = hand_off(&host, &replacement, Duration::ZERO).await;
    let at = replacement.at_exec();

    // execve 那一刻：闸门关着、库拿住、清单和兜底文件都在。
    assert!(at.gate_closed);
    assert!(at.db_held, "execve 前库要停写落盘");
    assert_eq!(at.manifest.daemon_pid, std::process::id());
    let ids: Vec<&str> = at
        .manifest
        .connections
        .iter()
        .map(|c| c.seed.connection_id.as_str())
        .collect();
    assert_eq!(ids, vec!["a", "b"]);
    assert!(at.manifest.connections.iter().all(|c| !c.interrupted));
    assert_eq!(
        at.manifest.connections[0].scratch_dir.as_deref(),
        Some("scratch-a")
    );
    assert_eq!(at.manifest.connections[0].leftover, b"half a li");
    assert_eq!(
        at.manifest.connections[0].run_marker.as_deref(),
        Some("run-a")
    );
    // 带过去的 fd 正是清单里列的那几个。
    let listed: Vec<i32> = at
        .manifest
        .connections
        .iter()
        .flat_map(|c| [c.stdin_fd, c.stdout_fd, c.stderr_fd])
        .collect();
    assert_eq!(at.keep, listed);
    assert_eq!(at.intent["reason"], INTENT_REASON);
    assert!(
        crate::restart_resume::parse_valid_intent(&at.intent.to_string(), Utc::now()).is_some(),
        "兜底意图要是一份有效的重启意图"
    );
    assert_eq!(at.resume["intent"]["reason"], INTENT_REASON);
    assert_eq!(at.resume["turns"], serde_json::json!([]));
    assert_eq!(at.resume["background"], serde_json::json!([77]));
    // 没有在跑的：不标、不取消；终端关了；没断开任何连接。
    assert!(!at
        .log
        .iter()
        .any(|c| c == "interrupt" || c.starts_with("cancel:")));
    assert!(at.log.iter().any(|c| c == "terminals"));
    assert!(!at.log.iter().any(|c| c.starts_with("disconnect:")));
    // 预检两次：空清单一次、真的清单一次。
    let checks = replacement.checks.lock().unwrap().clone();
    assert_eq!(checks.len(), 2);
    assert_eq!(checks[1].connections.len(), 2);

    // 这里的 execve「失败」了：全部退回去。
    assert!(matches!(err, HandoffError::Failed(_)), "{err}");
    assert!(err.to_string().contains("execve"), "{err}");
    wait_resumed(&host, &["a", "b"]).await;
    assert!(!host.gate.is_closed());
    assert!(!host.db_held.load(Ordering::SeqCst));
    let left: Vec<_> = std::fs::read_dir(host.dir.path()).unwrap().collect();
    assert!(left.is_empty(), "兜底文件和清单都撤掉：{left:?}");
}

/// daemon 听的是接来的 socket（#2765）：它跟着带过去、记进清单（版本 3）。
#[tokio::test]
async fn an_inherited_listener_is_kept_across_exec_and_listed() {
    // 系统不会发出来的号：交出的连接带着真的管道，和它们撞号清单就不认了。
    const LISTENER: i32 = 1 << 30;
    let host = FakeHost {
        listener: Some(LISTENER),
        ..FakeHost::new(vec![FakeConn::idle("a", 1)])
    };
    let replacement = FakeReplacement::for_host(&host);
    let _ = hand_off(&host, &replacement, Duration::ZERO).await;
    let at = replacement.at_exec();
    assert_eq!(
        at.manifest.version,
        crate::handoff::LISTENER_MANIFEST_VERSION
    );
    assert_eq!(at.manifest.listener_fd, Some(LISTENER));
    assert!(at.keep.contains(&LISTENER), "{:?}", at.keep);
    assert_eq!(at.keep.len(), 4, "三个管道加监听 socket：{:?}", at.keep);
    let checks = replacement.checks.lock().unwrap().clone();
    assert_eq!(checks[0].listener_fd, Some(LISTENER), "第一次预检就带上它");
    // 换之前停止 accept（没 accept 的连接留给换上来的程序），`execve` 失败退回去时恢复。
    assert!(at.accept_paused, "execve 时已经停止 accept");
    assert!(
        !host.accept_paused.load(Ordering::SeqCst),
        "execve 失败后恢复 accept"
    );
}

/// 不认版本 3 的程序（#2765 之前发的）换上来会忽略这个 socket、自己去 bind：第一次预检就拒绝，
/// 什么都没动，控制面照旧普通重启。
#[tokio::test]
async fn a_release_without_listener_support_fails_the_first_preflight() {
    let host = FakeHost {
        listener: Some(3),
        ..FakeHost::new(vec![FakeConn::idle("a", 1)])
    };
    let replacement = FakeReplacement {
        reads: &[1, 2],
        ..FakeReplacement::for_host(&host)
    };
    let err = hand_off(&host, &replacement, Duration::ZERO).await;
    assert!(matches!(err, HandoffError::Preflight(_)), "{err}");
    assert!(err.to_string().contains("version 3"), "{err}");
    assert!(host.calls().is_empty(), "{:?}", host.calls());
    assert!(!host.gate.is_closed());
    assert!(replacement.at_exec.lock().unwrap().is_none());
}

#[tokio::test]
async fn running_turns_are_waited_for_and_cancelled_at_the_deadline() {
    let mut finishing = FakeConn::running("a", 1);
    finishing.finishes_at = Some(tokio::time::Instant::now() + Duration::from_millis(300));
    finishing.stops_on_cancel = false;
    let host = FakeHost::new(vec![
        finishing,
        FakeConn::running("b", 2),
        FakeConn::idle("c", 3),
    ]);
    let replacement = FakeReplacement::for_host(&host);
    let started = std::time::Instant::now();
    let _ = hand_off(&host, &replacement, Duration::from_secs(1)).await;
    let at = replacement.at_exec();
    assert!(
        started.elapsed() >= Duration::from_secs(1),
        "到点之前不取消"
    );
    // 自己结束的 a 不取消；到点还在跑的 b 先标被打断、再取消。
    assert!(!at.log.contains(&"cancel:a".to_string()), "{:?}", at.log);
    let interrupt = at.log.iter().position(|c| c == "interrupt").unwrap();
    let cancel = at.log.iter().position(|c| c == "cancel:b").unwrap();
    assert!(interrupt < cancel, "{:?}", at.log);
    // 取消在交出之前：交出的时候都在回合之间。
    let first_handover = at
        .log
        .iter()
        .position(|c| c.starts_with("hand_over:"))
        .unwrap();
    assert!(cancel < first_handover, "{:?}", at.log);
    // 名单：清单里 b 标着被打断，`restart-resume.json` 的 turns 是 b 的对话。
    let interrupted: Vec<(&str, bool)> = at
        .manifest
        .connections
        .iter()
        .map(|c| (c.seed.connection_id.as_str(), c.interrupted))
        .collect();
    assert_eq!(interrupted, vec![("a", false), ("b", true), ("c", false)]);
    assert_eq!(at.resume["turns"], serde_json::json!([2]));
}

#[tokio::test]
async fn a_zero_deadline_cancels_right_away() {
    let host = FakeHost::new(vec![FakeConn::running("a", 1)]);
    let replacement = FakeReplacement::for_host(&host);
    let started = std::time::Instant::now();
    let _ = hand_off(&host, &replacement, Duration::ZERO).await;
    assert!(started.elapsed() < Duration::from_secs(2));
    let at = replacement.at_exec();
    assert!(at.log.contains(&"cancel:a".to_string()));
    assert!(at.manifest.connections[0].interrupted);
}

#[tokio::test]
async fn prompts_sent_during_the_handoff_queue_and_are_bounced_before_exec() {
    let host = Arc::new(FakeHost::new(vec![FakeConn::running("a", 1)]));
    let replacement = Arc::new(FakeReplacement::for_host(&host));
    let run = tokio::spawn({
        let (host, replacement) = (Arc::clone(&host), Arc::clone(&replacement));
        async move { hand_off(&*host, &*replacement, Duration::from_secs(60)).await }
    });
    // 回合还在跑，闸门就要关上。
    let limit = tokio::time::Instant::now() + Duration::from_secs(30);
    while !host.gate.is_closed() {
        assert!(
            tokio::time::Instant::now() < limit,
            "等回合的时候闸门已经关上"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let queued = tokio::spawn({
        let gate = host.gate.clone();
        async move { gate.enter().await.map(drop) }
    });
    tokio::time::sleep(SHORT).await;
    assert!(!queued.is_finished(), "交接中发来的消息排着等，不报错");

    // 回合结束，交接接着往下走。
    host.conns.lock().unwrap()[0].finishes_at = Some(tokio::time::Instant::now());
    let _ = run.await.unwrap();
    // 换程序前排着的明确回「没送达」（网页放回排队区）。
    let bounced = queued.await.unwrap();
    assert!(
        matches!(bounced, Err(AcpError::TurnInProgress)),
        "{bounced:?}"
    );
    // execve 失败、回滚以后重新接消息。
    assert!(host.gate.enter().await.is_ok());
}

#[tokio::test]
async fn a_rejected_manifest_rolls_back_and_lets_queued_prompts_through() {
    let host = Arc::new(FakeHost::new(vec![FakeConn::idle("a", 1)]));
    // 控制面先写过一份意图：回滚时原样放回去。
    let operator_intent = br#"{"reason":"upgrade","requested_at":"2026-12-01T00:00:00Z"}"#;
    std::fs::write(host.file(INTENT_FILE), operator_intent).unwrap();
    let replacement = Arc::new(FakeReplacement {
        manifest_ok: false,
        ..FakeReplacement::for_host(&host)
    });
    let queued = {
        let gate = host.gate.clone();
        let closed = gate.clone();
        tokio::spawn(async move {
            // 等交接把闸门关上再发。
            while !closed.is_closed() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            gate.enter().await.map(drop)
        })
    };
    let err = hand_off(&*host, &*replacement, Duration::ZERO).await;
    assert!(matches!(err, HandoffError::Preflight(_)), "{err}");
    assert!(
        replacement.at_exec.lock().unwrap().is_none(),
        "没走到 execve"
    );
    // 交出的连接接着跑，排着的消息照常发出去，文件改回原样。
    wait_resumed(&host, &["a"]).await;
    let delivered = tokio::time::timeout(Duration::from_secs(5), queued)
        .await
        .unwrap()
        .unwrap();
    assert!(delivered.is_ok(), "{delivered:?}");
    assert_eq!(
        std::fs::read(host.file(INTENT_FILE)).unwrap(),
        operator_intent
    );
    assert!(!host.file(RESUME_FILE).exists());
    assert!(!manifest_path(host.dir.path()).exists());
    // 还没换程序：交不出的连接也没断，终端没关。
    assert!(!host.called("terminals"));
}

#[tokio::test]
async fn a_connection_that_cannot_be_handed_over_is_disconnected_before_exec() {
    let mut stuck = FakeConn::idle("b", 2);
    stuck.refuses_handover = true;
    let host = FakeHost::new(vec![FakeConn::idle("a", 1), stuck]);
    let replacement = FakeReplacement::for_host(&host);
    let _ = hand_off(&host, &replacement, Duration::ZERO).await;
    let at = replacement.at_exec();
    assert_eq!(at.manifest.connections.len(), 1);
    assert_eq!(at.manifest.connections[0].seed.connection_id, "a");
    assert!(at.log.contains(&"disconnect:b".to_string()), "{:?}", at.log);
    assert!(!at.log.contains(&"disconnect:a".to_string()));
}

#[tokio::test]
async fn a_second_handoff_while_one_runs_is_refused() {
    let host = FakeHost::new(vec![]);
    let _closed = host.gate.close().await.unwrap();
    let replacement = FakeReplacement::for_host(&host);
    let err = hand_off(&host, &replacement, Duration::ZERO).await;
    assert!(matches!(err, HandoffError::AlreadyRunning), "{err}");
    assert!(replacement.checks.lock().unwrap().is_empty());
}

/// 真的 `execve`、目标文件不在：调用本身失败，连接接着跑、重新接消息、入口回错误，
/// 没有连接被断开。
#[tokio::test]
async fn a_real_exec_that_fails_rolls_everything_back() {
    struct MissingProgram {
        target: PathBuf,
    }

    #[async_trait]
    impl Replacement for MissingProgram {
        fn target(&self) -> &Path {
            &self.target
        }
        async fn check(&self, _manifest: &Path) -> Result<(), String> {
            Ok(())
        }
        fn exec(&self, keep: &[i32]) -> std::io::Error {
            crate::handoff::exec::exec_keeping(
                &self.target,
                &[self.target.clone().into_os_string()],
                keep,
            )
        }
    }

    let host = FakeHost::new(vec![FakeConn::idle("a", 1), FakeConn::running("b", 2)]);
    let replacement = MissingProgram {
        target: host.dir.path().join("gone/codeg-server"),
    };
    let err = hand_off(&host, &replacement, Duration::ZERO).await;
    assert!(matches!(err, HandoffError::Failed(_)), "{err}");
    assert!(err.to_string().contains("execve"), "{err}");
    wait_resumed(&host, &["a", "b"]).await;
    assert!(!host.calls().iter().any(|c| c.starts_with("disconnect:")));
    assert!(!host.gate.is_closed());
    assert!(host.gate.enter().await.is_ok(), "重新接消息");
    assert!(!host.db_held.load(Ordering::SeqCst));
    assert!(!host.file(INTENT_FILE).exists());
    assert!(!host.file(RESUME_FILE).exists());
    assert!(!manifest_path(host.dir.path()).exists());
}

/// 连接管理器给交接编排的「在跑」：回合在跑、回合闸门没放、等人回答的权限请求都算。
#[tokio::test]
async fn waiting_on_a_permission_counts_as_a_running_turn() {
    use crate::acp::session_state::PendingPermissionState;
    use crate::acp::types::ConnectionStatus;
    use crate::web::event_bridge::EventEmitter;

    let manager = crate::acp::manager::ConnectionManager::new();
    for id in ["idle", "prompting", "gated", "asking"] {
        manager
            .insert_test_connection(id, AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
    }
    {
        let connections = manager.connections.lock().await;
        connections["prompting"].state.write().await.status = ConnectionStatus::Prompting;
        connections["gated"].state.write().await.turn_in_flight = true;
        connections["asking"].state.write().await.pending_permission =
            Some(PendingPermissionState {
                request_id: "r1".into(),
                tool_call_id: "t1".into(),
                tool_call: serde_json::json!({}),
                options: Vec::new(),
                created_at: Utc::now(),
                queued: 0,
            });
        connections["idle"].state.write().await.conversation_id = Some(9);
    }
    let candidates = manager.handoff_candidates().await;
    let running: Vec<(&str, bool)> = candidates
        .iter()
        .map(|c| (c.id.as_str(), c.running))
        .collect();
    assert_eq!(
        running,
        vec![
            ("asking", true),
            ("gated", true),
            ("idle", false),
            ("prompting", true)
        ]
    );
    assert_eq!(candidates[2].conversation_id, Some(9));
}

/// 等人回答的提问、计划审批所在的回合也按在跑算（这两张表在连接状态外面）。
#[tokio::test]
async fn waiting_on_a_question_or_a_plan_approval_counts_as_a_running_turn() {
    use crate::acp::question::{QuestionOption, QuestionSpec};
    use crate::web::event_bridge::EventEmitter;

    let manager = crate::acp::manager::ConnectionManager::new();
    for id in ["idle", "question", "plan"] {
        manager
            .insert_test_connection(id, AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
    }
    let option = |label: &str| QuestionOption {
        label: label.into(),
        description: String::new(),
    };
    let _question = manager
        .register_question(
            "question",
            vec![QuestionSpec {
                id: "q1".into(),
                question: "Which one?".into(),
                header: "Pick".into(),
                multi_select: false,
                options: vec![option("A"), option("B")],
                is_secret: false,
                allow_other: true,
            }],
        )
        .await
        .expect("提问登记上");
    let _approval = manager
        .register_plan_approval("plan", "t1".into(), "# plan".into())
        .await
        .expect("计划审批登记上");

    let candidates = manager.handoff_candidates().await;
    let running: Vec<(&str, bool)> = candidates
        .iter()
        .map(|c| (c.id.as_str(), c.running))
        .collect();
    assert_eq!(
        running,
        vec![("idle", false), ("plan", true), ("question", true)]
    );
}

/// 已经在发的消息一直不走完（比如卡在一条满了的命令队列上）：关闸门有上限，到点放弃这次
/// 交接、闸门重新打开，什么都不动。
#[tokio::test(start_paused = true)]
async fn a_prompt_stuck_inside_the_gate_aborts_the_handoff() {
    let host = FakeHost::new(vec![FakeConn::idle("a", 1)]);
    let stuck = host.gate.enter().await.expect("闸门开着");
    let replacement = FakeReplacement::for_host(&host);
    // 比关闸门的上限长很多还没回来，就算卡住了（没有上限时这里会一直等下去）。
    let err = tokio::time::timeout(
        GATE_CLOSE_WAIT * 10,
        hand_off(&host, &replacement, Duration::ZERO),
    )
    .await
    .expect("关闸门要有上限，不能一直等已经在发的消息");
    assert!(matches!(err, HandoffError::Failed(_)), "{err}");
    assert!(!host.gate.is_closed(), "闸门重新打开");
    assert!(host.calls().is_empty(), "什么都没动：{:?}", host.calls());
    assert!(!manifest_path(host.dir.path()).exists());
    drop(stuck);
    assert!(host.gate.enter().await.is_ok(), "照常接消息");
}
