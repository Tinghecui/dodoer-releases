//! 启动认领（#1982 第 7 行）的测试：读清单、收 fd、一条一条认领、名单和自动消息。

use super::*;
use crate::acp::connection_handoff::ConnectionSeed;
use crate::acp::session_state::SessionState;
use crate::handoff::{HandoffManifest, MANIFEST_FILE};
use crate::models::agent::AgentType;
use crate::restart_resume::{ResumeFile, INTENT_FILE, RESUME_FILE};
use std::collections::HashSet;
use std::os::fd::{AsRawFd, IntoRawFd};
use std::sync::Mutex;

fn seed(connection_id: &str, conversation_id: Option<i32>) -> ConnectionSeed {
    let mut state = SessionState::new(
        connection_id.to_string(),
        AgentType::ClaudeCode,
        Some(PathBuf::from("/tmp/demo-project")),
        "main".to_string(),
        None,
    );
    state.conversation_id = conversation_id;
    state.event_seq = 11;
    ConnectionSeed {
        connection_id: connection_id.to_string(),
        agent_type: AgentType::ClaudeCode,
        working_dir: Some("/tmp/demo-project".to_string()),
        owner_window_label: "main".to_string(),
        session_id: format!("sess-{connection_id}"),
        initialize: Some(serde_json::json!({"protocolVersion": 1})),
        delegation_token: Some(format!("tok-{connection_id}")),
        snapshot: state.to_snapshot(),
        mcp_servers: Vec::new(),
        delegation_enabled: true,
        result_tool_available: false,
        background_activity_at: None,
        async_task_activity_at: None,
    }
}

fn entry(
    connection_id: &str,
    conversation_id: Option<i32>,
    pid: u32,
    fds: [RawFd; 3],
    interrupted: bool,
) -> ManifestConnection {
    ManifestConnection {
        pid,
        stdin_fd: fds[0],
        stdout_fd: fds[1],
        stderr_fd: fds[2],
        leftover: b"half a li".to_vec(),
        run_marker: Some(format!("run-{connection_id}")),
        interrupted,
        scratch_dir: Some(format!("{pid}-0badf00d")),
        lines_processed: 3,
        cancelled_requests: Vec::new(),
        seed: seed(connection_id, conversation_id),
    }
}

/// 三个真的管道 fd，去掉 close-on-exec（像上一代 `execve` 前那样），只留 fd 号。
/// 管道另一头一起返回，测试里拿着它们。
fn inherited_fds() -> (
    [RawFd; 3],
    Vec<std::io::PipeReader>,
    Vec<std::io::PipeWriter>,
) {
    let (r1, w1) = std::io::pipe().unwrap();
    let (r2, w2) = std::io::pipe().unwrap();
    let (r3, w3) = std::io::pipe().unwrap();
    // agent 的 stdin 是我们写的那头，stdout、stderr 是我们读的那头。
    let fds = [
        OwnedFd::from(w1).into_raw_fd(),
        OwnedFd::from(r2).into_raw_fd(),
        OwnedFd::from(r3).into_raw_fd(),
    ];
    for fd in fds {
        // SAFETY: 刚建的、只有这里知道的 fd。
        unsafe { libc::fcntl(fd, libc::F_SETFD, 0) };
    }
    (fds, vec![r1], vec![w2, w3])
}

fn cloexec(fd: RawFd) -> bool {
    // SAFETY: 只查。
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    flags != -1 && flags & libc::FD_CLOEXEC != 0
}

fn write_manifest(dir: &Path, daemon_pid: u32, connections: Vec<ManifestConnection>) {
    crate::handoff::write(
        &manifest_path(dir),
        &HandoffManifest::new(daemon_pid, connections),
    )
    .unwrap();
}

const OUR_PID: u32 = 4242;

#[test]
fn no_manifest_is_a_normal_start() {
    let dir = tempfile::tempdir().unwrap();
    assert!(matches!(
        take_at_boot_as(dir.path(), OUR_PID, |_| None),
        BootFinding::Nothing
    ));
}

/// 清单是自己写的：改名存档、fd 收进来并补上 close-on-exec、临时目录交给登记的那一方；
/// 一次交接只认领一遍。
#[test]
fn our_own_manifest_is_taken_once_with_its_fds() {
    let dir = tempfile::tempdir().unwrap();
    let (fds, _readers, _writers) = inherited_fds();
    assert!(fds.iter().all(|fd| !cloexec(*fd)));
    write_manifest(
        dir.path(),
        OUR_PID,
        vec![entry("conn-a", Some(7), 5001, fds, true)],
    );

    let claimed = Mutex::new(Vec::new());
    let finding = take_at_boot_as(dir.path(), OUR_PID, |name| {
        claimed.lock().unwrap().push(name.to_string());
        None
    });
    let BootFinding::Found(handoff) = finding else {
        panic!("应该认领：{finding:?}");
    };
    assert!(handoff.dropped.is_empty());
    assert_eq!(handoff.connections.len(), 1);
    let conn = &handoff.connections[0];
    assert_eq!(conn.entry.seed.connection_id, "conn-a");
    assert_eq!(
        [
            conn.stdin.as_raw_fd(),
            conn.stdout.as_raw_fd(),
            conn.stderr.as_raw_fd()
        ],
        fds
    );
    assert!(
        fds.iter().all(|fd| cloexec(*fd)),
        "收进来以后带上 close-on-exec，之后起的子进程不会带走"
    );
    assert_eq!(*claimed.lock().unwrap(), vec!["5001-0badf00d".to_string()]);
    assert_eq!(handoff.conversation_ids(), vec![7]);

    assert!(!dir.path().join(MANIFEST_FILE).exists(), "清单改名存档了");
    assert!(dir.path().join(DONE_FILE).exists());
    assert!(
        matches!(
            take_at_boot_as(dir.path(), OUR_PID, |_| None),
            BootFinding::Nothing
        ),
        "一次交接只认领一遍"
    );
}

/// 别的 pid 写的清单（崩溃以后被重新拉起的进程看到的）不认领，清单里的 fd 号一个都不碰。
#[test]
fn someone_elses_manifest_is_archived_and_its_fds_left_alone() {
    let dir = tempfile::tempdir().unwrap();
    let (fds, _readers, _writers) = inherited_fds();
    write_manifest(
        dir.path(),
        OUR_PID + 1,
        vec![entry("conn-a", Some(7), 5001, fds, false)],
    );
    let finding = take_at_boot_as(dir.path(), OUR_PID, |_| panic!("不登记临时目录"));
    let BootFinding::Ignored(reason) = finding else {
        panic!("不该认领：{finding:?}");
    };
    assert!(reason.contains("pid"), "{reason}");
    assert!(!dir.path().join(MANIFEST_FILE).exists());
    assert!(dir.path().join(DONE_FILE).exists());
    assert!(fds.iter().all(|fd| fd_is_open(*fd) && !cloexec(*fd)));
    for fd in fds {
        // SAFETY: 测试自己建的 fd，这里收尾关掉。
        drop(unsafe { OwnedFd::from_raw_fd(fd) });
    }
}

/// 读不了的清单（损坏、版本不认识）不认领、改名存档，按普通启动走。
#[test]
fn an_unreadable_manifest_is_archived_and_ignored() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(manifest_path(dir.path()), b"{\"version\": 1, \"conn").unwrap();
    let BootFinding::Ignored(reason) = take_at_boot_as(dir.path(), OUR_PID, |_| None) else {
        panic!("不该认领");
    };
    assert!(reason.contains("not valid JSON"), "{reason}");
    assert!(!dir.path().join(MANIFEST_FILE).exists());

    std::fs::write(manifest_path(dir.path()), br#"{"version": 99}"#).unwrap();
    let BootFinding::Ignored(reason) = take_at_boot_as(dir.path(), OUR_PID, |_| None) else {
        panic!("不该认领");
    };
    assert!(reason.contains("unsupported"), "{reason}");
}

/// fd 已经不在的连接不认领（记下原因），别的照常。
#[test]
fn a_connection_whose_fds_are_gone_is_dropped() {
    let dir = tempfile::tempdir().unwrap();
    let (fds, _readers, _writers) = inherited_fds();
    // 一个肯定没开的 fd 号。
    let gone = [900_001, 900_002, 900_003];
    write_manifest(
        dir.path(),
        OUR_PID,
        vec![
            entry("conn-gone", Some(8), 5002, gone, true),
            entry("conn-a", None, 5001, fds, false),
        ],
    );
    let BootFinding::Found(handoff) = take_at_boot_as(dir.path(), OUR_PID, |_| None) else {
        panic!("应该认领");
    };
    assert_eq!(handoff.connections.len(), 1);
    assert_eq!(handoff.connections[0].entry.seed.connection_id, "conn-a");
    assert_eq!(handoff.dropped.len(), 1);
    assert_eq!(handoff.dropped[0].0, "conn-gone");
    assert!(handoff.conversation_ids().is_empty());
}

// ---- 认领和自动消息 ----

#[derive(Default)]
struct FakeHost {
    /// 认领时失败的连接（agent 进程已经不在）。
    gone: HashSet<String>,
    adopted: Mutex<Vec<(String, u32)>>,
    sent: Mutex<Vec<(String, i32, String)>>,
    /// 认领每一条的那一刻，`restart-resume.json` 还原样在不在（名单要等都认领完才改）。
    data_dir: Option<PathBuf>,
}

#[async_trait]
impl AdoptHost for FakeHost {
    async fn adopt(&self, connection: BootConnection) -> Result<(), String> {
        let id = connection.entry.seed.connection_id.clone();
        if let Some(dir) = &self.data_dir {
            assert!(dir.join(RESUME_FILE).exists());
        }
        if self.gone.contains(&id) {
            return Err(format!("agent pid {} is gone", connection.entry.pid));
        }
        self.adopted
            .lock()
            .unwrap()
            .push((id, connection.entry.pid));
        Ok(())
    }

    async fn language(&self) -> AppLocale {
        AppLocale::ZhCn
    }

    async fn send(
        &self,
        connection_id: &str,
        conversation_id: i32,
        text: &str,
    ) -> Result<(), String> {
        self.sent.lock().unwrap().push((
            connection_id.to_string(),
            conversation_id,
            text.to_string(),
        ));
        Ok(())
    }
}

/// 只带 fd 的一条（不经过 `take_at_boot`）：真的管道。
fn boot_connection(
    connection_id: &str,
    conversation_id: Option<i32>,
    pid: u32,
    interrupted: bool,
) -> BootConnection {
    let (r1, w1) = std::io::pipe().unwrap();
    let (r2, _w2) = std::io::pipe().unwrap();
    drop(r1);
    BootConnection {
        entry: entry(
            connection_id,
            conversation_id,
            pid,
            [100, 101, 102],
            interrupted,
        ),
        stdin: w1.into(),
        stdout: r2.into(),
        stderr: std::fs::File::open("/dev/null").unwrap().into(),
        scratch: None,
    }
}

/// 交接编排写下的兜底文件：被取消的 1、2 号，有后台任务的 3、4 号。
fn write_fallback_files(dir: &Path) {
    std::fs::write(
        dir.join(INTENT_FILE),
        r#"{"reason":"handoff","requested_at":"2026-12-02T08:00:00Z","resume":true}"#,
    )
    .unwrap();
    let file = ResumeFile {
        intent: serde_json::json!({"reason": "handoff", "requested_at": "2026-12-02T08:00:00Z"}),
        turns: vec![1, 2],
        background: vec![3, 4],
        stopped_at: chrono::Utc::now(),
    };
    std::fs::write(dir.join(RESUME_FILE), serde_json::to_vec(&file).unwrap()).unwrap();
}

/// 一条一条认领：认领上的、被取消的回合发自动消息到同一条连接；认领上的对话从
/// `restart-resume.json` 里去掉；没认领上的（agent 不在了、fd 不在了）留在名单里，
/// 照计划内重启的路接；兜底意图删掉。
#[tokio::test]
async fn adopted_connections_leave_the_fallback_lists_and_interrupted_ones_get_a_message() {
    let dir = tempfile::tempdir().unwrap();
    write_fallback_files(dir.path());
    let host = FakeHost {
        gone: HashSet::from(["conn-2".to_string()]),
        data_dir: Some(dir.path().to_path_buf()),
        ..FakeHost::default()
    };
    let handoff = BootHandoff {
        connections: vec![
            // 被取消的、认领上的：发自动消息。
            boot_connection("conn-1", Some(1), 5001, true),
            // 被取消的、agent 已经不在：走 restart_resume。
            boot_connection("conn-2", Some(2), 5002, true),
            // 空闲、带后台任务、认领上的：不发消息，后台任务本来就还在。
            boot_connection("conn-3", Some(3), 5003, false),
        ],
        // 有后台任务、fd 已经不在：留在名单里。
        dropped: vec![("conn-4".to_string(), "fd(s) [9] are not open".to_string())],
        listener: None,
        listener_problem: None,
    };

    let report = adopt_all(&host, dir.path(), handoff).await;

    assert_eq!(
        *host.adopted.lock().unwrap(),
        vec![("conn-1".to_string(), 5001), ("conn-3".to_string(), 5003)]
    );
    assert_eq!(report.adopted, vec!["conn-1", "conn-3"]);
    let failed: Vec<&str> = report.failed.iter().map(|(id, _)| id.as_str()).collect();
    assert_eq!(failed, vec!["conn-4", "conn-2"]);
    assert_eq!(
        report.messages,
        vec![AutoMessage {
            connection_id: "conn-1".to_string(),
            conversation_id: 1,
        }]
    );
    let raw = std::fs::read_to_string(dir.path().join(RESUME_FILE)).unwrap();
    let file: ResumeFile = serde_json::from_str(&raw).unwrap();
    assert_eq!(file.turns, vec![2], "没认领上的照计划内重启接");
    assert_eq!(file.background, vec![4]);
    assert!(!dir.path().join(INTENT_FILE).exists(), "兜底意图删掉");
    assert!(host.sent.lock().unwrap().is_empty(), "消息另外发");

    let results = send_auto_messages(&host, report.messages).await;
    assert_eq!(results.len(), 1);
    assert!(results[0].1.is_ok());
    let sent = host.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].0, "conn-1", "发到同一条连接");
    assert_eq!(sent[0].1, 1);
    assert_eq!(
        sent[0].2,
        crate::restart_resume::handoff_resume_message(AppLocale::ZhCn)
    );
}

#[tokio::test]
async fn nothing_to_continue_sends_nothing() {
    let host = FakeHost::default();
    assert!(send_auto_messages(&host, Vec::new()).await.is_empty());
    assert!(host.sent.lock().unwrap().is_empty());
}

/// 上一代听的接来的 socket（清单的 `listener_fd`，#2765）：收下来、补上 close-on-exec，
/// `main` 接着在它上面听。
#[test]
fn the_handed_over_listener_is_taken_with_cloexec() {
    let dir = tempfile::tempdir().unwrap();
    let sock = std::os::unix::net::UnixListener::bind(dir.path().join("d.sock")).unwrap();
    let fd = sock.into_raw_fd();
    // SAFETY: 测试里自己开的 fd，模拟上一代在 execve 前去掉 close-on-exec。
    unsafe { libc::fcntl(fd, libc::F_SETFD, 0) };
    crate::handoff::write(
        &manifest_path(dir.path()),
        &HandoffManifest::new(OUR_PID, Vec::new()).with_listener(Some(fd)),
    )
    .unwrap();
    let BootFinding::Found(handoff) = take_at_boot_as(dir.path(), OUR_PID, |_| None) else {
        panic!("应该认领");
    };
    let listener = handoff.listener.expect("收下监听 socket");
    assert_eq!(listener.as_raw_fd(), fd);
    assert!(cloexec(fd));
    assert!(handoff.listener_problem.is_none());
}

/// `listener_fd` 不是一个在听的 socket（被关了、号被别的东西占了）：不收，说明原因，
/// 连接照样认领；`main` 没有接来的 socket 时按 `CODEG_LISTEN_INHERITED` 决定退出还是自己 bind。
#[test]
fn a_listener_fd_that_is_not_a_listening_socket_is_reported() {
    let dir = tempfile::tempdir().unwrap();
    let file = tempfile::tempfile().unwrap();
    crate::handoff::write(
        &manifest_path(dir.path()),
        &HandoffManifest::new(OUR_PID, Vec::new()).with_listener(Some(file.as_raw_fd())),
    )
    .unwrap();
    let BootFinding::Found(handoff) = take_at_boot_as(dir.path(), OUR_PID, |_| None) else {
        panic!("应该认领");
    };
    assert!(handoff.listener.is_none());
    assert!(handoff
        .listener_problem
        .as_deref()
        .is_some_and(|p| p.contains("not a socket")));
}
