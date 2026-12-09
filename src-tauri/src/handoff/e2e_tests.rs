//! 交接的端到端测试（#1982 第 8 行，完成标准 14、16）：真的另起一个进程，在里面走一遍
//! 产品的交接，真的 `execve`，换上来的进程照 `codeg-server` 启动时的顺序收下密钥、认领连接。
//!
//! 测试进程自己不换：另起一个本测试二进制的进程（只跑 `handoff_helper_process`），经一个
//! 指向本测试二进制的软链起它（`argv[0]` 是软链，换的目标也是它）。
//!
//! - 第一阶段（换之前）：照 `codeg-server` 读令牌（`CODEG_TOKEN_FILE` 给的，读完从环境里删掉）
//!   和遥测配置；两条连接，agent 是 `spawn_process` 起的假 agent（自己当组长、带运行标记），
//!   用连接种子登记进连接管理器（跳过握手，和认领一样）。一条空闲、带一个后台任务，
//!   一条在跑（假 agent 不答，等取消）。`deadline` 为 0 交接，真的 `execve`。
//! - 第二阶段（换上来的进程）：`init_process_env` 收下密钥，`take_at_boot` 收下清单和 fd，
//!   `adopt_all` 一条一条认领，`send_auto_messages` 给被取消的那一轮发自动消息。
//!
//! 每一阶段把看到的打成 `HANDOFF-E2E key=value` 一行，测试进程照这些行断言。
//!
//! 听的 socket（#2765）：第一阶段开一个 unix listener，当成 systemd 交来的记下；交接前连上
//! 一条、发一句（没人 accept，排在内核里）。第二阶段从清单收下 listener，accept 到这条排队的连接。

use std::os::fd::RawFd;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use crate::acp::agent_process::adopted::AdoptedProcess;
use crate::acp::agent_process::AcpAgent;
use crate::acp::connection_handoff::ConnectionSeed;
use crate::acp::session_state::SessionState;
use crate::acp::types::PromptInputBlock;
use crate::handoff::adopt::AdoptHost;
use crate::models::agent::AgentType;

const STAGE: &str = "CODEG_HANDOFF_E2E_STAGE";
const DIR: &str = "CODEG_HANDOFF_E2E_DIR";
/// 编的令牌和遥测环境名，第二阶段原样拿到才算交过去了。
const TOKEN: &str = "tok-e2e-made-up-4f1c";
const TELEMETRY_ENV: &str = "e2e-made-up";
/// 每一阶段最多跑多久：卡住时进程自己退出，测试不会一直挂着。
const WATCHDOG: Duration = Duration::from_secs(90);
const STEP: Duration = Duration::from_secs(20);

const IDLE: &str = "conn-e2e-idle";
/// 交接前排在 listener 上的那条连接发的话。
const QUEUED: &[u8] = b"queued-before-exec";
const RUNNING: &str = "conn-e2e-running";

/// 一行一行回 JSON-RPC 的假 agent，收到的每一行记进 `$LOG`。`session/prompt` 文字是
/// `slow` 时先不答，等 `session/cancel` 再以 cancelled 结束；别的回一段文字结束。
const FAKE_AGENT: &str = r#"
slow=
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG"
  id=$(printf '%s\n' "$line" | sed -nE 's/.*"id":("[^"]*"|[0-9]+).*/\1/p')
  case "$line" in
    *'"method":"session/cancel"'*)
      if [ -n "$slow" ]; then
        printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"cancelled"}}\n' "$slow"
        slow=
      fi ;;
    *'"method":"session/prompt"'*)
      case "$line" in
        *'"text":"slow"'*) slow=$id; continue ;;
      esac
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"ok"}}}}\n' "$SESSION"
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id" ;;
  esac
done
"#;

fn helper_test_name() -> String {
    let path = module_path!();
    let (_crate, rest) = path.split_once("::").unwrap();
    format!("{rest}::handoff_helper_process")
}

fn report(key: &str, value: impl std::fmt::Display) {
    println!("HANDOFF-E2E {key}={value}");
}

fn dir() -> PathBuf {
    PathBuf::from(std::env::var_os(DIR).expect("测试进程给了目录"))
}

fn data_dir() -> PathBuf {
    dir().join("data")
}

fn listener_path() -> PathBuf {
    dir().join("daemon.sock")
}

fn agent_log(connection_id: &str) -> PathBuf {
    dir().join(format!("{connection_id}.log"))
}

fn read_log(connection_id: &str) -> String {
    std::fs::read_to_string(agent_log(connection_id)).unwrap_or_default()
}

fn watchdog() {
    std::thread::spawn(|| {
        std::thread::sleep(WATCHDOG);
        eprintln!("HANDOFF-E2E watchdog fired");
        std::process::exit(3);
    });
}

async fn wait_until(what: &str, mut ready: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + STEP;
    while !ready() {
        assert!(tokio::time::Instant::now() < deadline, "等不到：{what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap()
}

// ---- 第一阶段 ----

/// 用 `spawn_process` 起一个假 agent，像上一代交出来的那样只留 pid 和三个 fd
/// （`Child` 不收尸也不杀，运行标记留在标记表里，认领时取回）。
fn spawn_fake_agent(connection_id: &str, session_id: &str) -> AdoptedProcess {
    let agent = AcpAgent::from_args([
        format!("LOG={}", agent_log(connection_id).display()),
        format!("SESSION={session_id}"),
        "/bin/sh".to_string(),
        "-c".to_string(),
        FAKE_AGENT.to_string(),
    ])
    .unwrap();
    let (stdin, stdout, stderr, child) = agent.spawn_process().expect("起假 agent");
    let pid = child.id().expect("agent pid");
    std::mem::forget(child);
    AdoptedProcess {
        pid,
        stdin: stdin.into_owned_fd().unwrap(),
        stdout: stdout.into_owned_fd().unwrap(),
        stderr: stderr.into_owned_fd().unwrap(),
        run_marker: None,
        leftover: Vec::new(),
    }
}

/// 一条已经握过手的连接的种子：会话 id、握手结果、绑的对话，`with_task` 时带一个在跑的
/// 后台命令。
fn seed(connection_id: &str, conversation_id: i32, with_task: bool) -> ConnectionSeed {
    let mut state = SessionState::new(
        connection_id.to_string(),
        AgentType::Gemini,
        Some(dir()),
        "main".to_string(),
        None,
    );
    state.conversation_id = Some(conversation_id);
    if with_task {
        let task: crate::acp::types::AsyncTaskRecord = serde_json::from_value(serde_json::json!({
            "task_id": "bg-e2e", "name": "while true; do date >> out.log; sleep 1; done",
            "task_type": "shell", "description": "每秒写一行", "show_in_transcript": true,
            "can_stop": true, "state": "running",
        }))
        .unwrap();
        state.async_tasks.insert(task.task_id.clone(), task);
        state.async_task_activity_at = Some(chrono::Utc::now());
    }
    ConnectionSeed {
        connection_id: connection_id.to_string(),
        agent_type: AgentType::Gemini,
        working_dir: Some(dir().display().to_string()),
        owner_window_label: "main".to_string(),
        session_id: format!("sess-{connection_id}"),
        initialize: Some(serde_json::json!({
            "protocolVersion": 1, "agentCapabilities": {}, "authMethods": []
        })),
        delegation_token: None,
        snapshot: state.to_snapshot(),
        mcp_servers: Vec::new(),
        delegation_enabled: false,
        result_tool_available: false,
        background_activity_at: None,
        async_task_activity_at: state.async_task_activity_at,
    }
}

/// 换上去的程序：目标、命令行、`execve` 都是产品的（[`super::orchestrate::InPlaceExec`]，
/// 带着密钥换）。只有预检在本进程里照 `--handoff-check` 读清单：测试二进制不认这个开关。
struct TestReplacement(super::orchestrate::InPlaceExec);

#[async_trait::async_trait]
impl super::orchestrate::Replacement for TestReplacement {
    fn target(&self) -> &Path {
        self.0.target()
    }

    async fn check(&self, manifest: &Path) -> Result<(), String> {
        match super::check_outcome(manifest) {
            (0, _) => Ok(()),
            (_, said) => Err(said),
        }
    }

    fn exec(&self, keep: &[i32]) -> std::io::Error {
        std::env::set_var(STAGE, "2");
        let err = self.0.exec(keep);
        std::env::set_var(STAGE, "1");
        err
    }
}

fn stage_one() {
    watchdog();
    super::exec::record_argv();
    // 照 `codeg-server` 启动：令牌从文件读、遥测配置从环境读，读完都从环境里删掉。
    crate::cowork::init_process_env().expect("init_process_env");
    assert!(std::env::var_os("CODEG_TOKEN_FILE").is_none());
    assert!(std::env::var_os("CODEG_TELEMETRY_ENV").is_none());
    report("stage", 1);
    report("self", std::process::id());
    std::fs::create_dir_all(data_dir()).unwrap();
    // 当成 systemd 交来的 socket：codeg-server 启动时 `take_systemd` 收下、`remember_inherited` 记住。
    let listener = std::os::unix::net::UnixListener::bind(listener_path()).unwrap();
    let listener_fd = std::os::fd::IntoRawFd::into_raw_fd(listener);
    crate::web::listen_fd::remember_inherited(listener_fd);
    report("listener_fd", listener_fd);
    // 交接前连上、发一句，没人 accept：换上来的程序要从同一个 socket 上收到它。客户端这一头
    // 跟着 execve 关掉，排着的连接和数据还在 listener 的队列里。
    {
        use std::io::Write;
        let mut queued = std::os::unix::net::UnixStream::connect(listener_path()).unwrap();
        queued.write_all(QUEUED).unwrap();
        std::mem::forget(queued);
    }

    runtime().block_on(async {
        let db = crate::db::test_helpers::fresh_disk_db(&data_dir()).await;
        let folder = crate::db::test_helpers::seed_folder(&db, &dir().display().to_string()).await;
        let idle_conversation =
            crate::db::test_helpers::seed_conversation(&db, folder, AgentType::Gemini).await;
        let running_conversation =
            crate::db::test_helpers::seed_conversation(&db, folder, AgentType::Gemini).await;
        // 空闲的那条上一轮早就跑完了（新建的对话行是「进行中」，平时由回合结束时改掉）。
        crate::db::service::conversation_service::update_status(
            &db.conn,
            idle_conversation,
            crate::db::entities::conversation::ConversationStatus::PendingReview,
        )
        .await
        .unwrap();
        let state = std::sync::Arc::new(crate::app_state::AppState::new_for_test(db, data_dir()));
        let manager = &state.connection_manager;

        for (id, conversation, with_task) in [
            (IDLE, idle_conversation, true),
            (RUNNING, running_conversation, false),
        ] {
            let seed = seed(id, conversation, with_task);
            let process = spawn_fake_agent(id, &seed.session_id);
            report(&format!("pid.{id}"), process.pid);
            manager
                .adopt_connection(
                    seed,
                    process,
                    Default::default(),
                    state.emitter.clone(),
                    None,
                )
                .await
                .expect("登记连接");
        }

        // 第二条在跑：发一轮，假 agent 不答。
        manager
            .send_prompt_linked(
                &state.db,
                RUNNING,
                vec![PromptInputBlock::Text {
                    text: "slow".into(),
                }],
                Some(folder),
                Some(running_conversation),
                None,
            )
            .await
            .expect("发一轮");
        wait_until("在跑的那条 agent 收到这一轮", || {
            read_log(RUNNING).contains("\"text\":\"slow\"")
        })
        .await;
        let candidates = manager.handoff_candidates().await;
        report(
            "running_before",
            candidates
                .iter()
                .filter(|c| c.running)
                .map(|c| c.id.as_str())
                .collect::<Vec<_>>()
                .join(","),
        );

        let replacement = TestReplacement(
            super::orchestrate::InPlaceExec::from_startup().expect("argv[0] 是绝对路径"),
        );
        let host = super::orchestrate::ServerHost {
            state: state.clone(),
        };
        let err = super::orchestrate::hand_off(&host, &replacement, Duration::ZERO).await;
        panic!("交接没做成：{err}");
    });
}

// ---- 第二阶段 ----

/// `/proc/self/<name>` 的内容（换上来的进程启动时拿到的环境、命令行）。
fn proc_self(name: &str) -> Vec<u8> {
    std::fs::read(format!("/proc/self/{name}")).unwrap_or_default()
}

fn contains(haystack: &[u8], needle: &str) -> bool {
    haystack
        .windows(needle.len())
        .any(|w| w == needle.as_bytes())
}

/// 换上来的进程启动时环境里 `CODEG_HANDOFF_SECRETS_FD` 的值（`init_process_env` 删掉以前）。
fn handed_fd_at_start() -> Option<RawFd> {
    let prefix = format!("{}=", crate::cowork::HANDOFF_SECRETS_FD_ENV);
    proc_self("environ")
        .split(|b| *b == 0)
        .filter_map(|entry| std::str::from_utf8(entry).ok())
        .find_map(|entry| entry.strip_prefix(prefix.as_str())?.parse().ok())
}

fn fd_is_open(fd: RawFd) -> bool {
    // SAFETY: F_GETFD 只查不改。
    unsafe { libc::fcntl(fd, libc::F_GETFD) != -1 }
}

fn stage_two() {
    watchdog();
    report("stage", 2);
    report("self", std::process::id());
    // 照 `codeg-server` 启动的顺序：先收密钥，再收清单。
    let handed_fd = handed_fd_at_start();
    crate::cowork::init_process_env().expect("init_process_env 收下交过来的密钥");
    report(
        "token",
        crate::cowork::token_override().unwrap_or_else(|| "-".into()),
    );
    report(
        "token_source",
        format!("{:?}", crate::cowork::token_source()),
    );
    report(
        "telemetry_env",
        crate::telemetry::taken_env()
            .get("CODEG_TELEMETRY_ENV")
            .cloned()
            .unwrap_or_else(|| "-".into()),
    );
    report(
        "fd_env_left",
        std::env::var_os(crate::cowork::HANDOFF_SECRETS_FD_ENV).is_some(),
    );
    report(
        "secrets_fd_open",
        handed_fd.map(fd_is_open).unwrap_or(false),
    );
    report("secrets_fd_handed", handed_fd.is_some());
    report(
        "token_in_environ",
        contains(&proc_self("environ"), TOKEN) || std::env::vars().any(|(_, v)| v.contains(TOKEN)),
    );
    report("token_in_cmdline", contains(&proc_self("cmdline"), TOKEN));

    let finding = super::adopt::take_at_boot(&data_dir());
    let super::adopt::BootFinding::Found(mut handoff) = finding else {
        panic!("换上来的进程没收到清单：{finding:?}");
    };
    report("manifest_connections", handoff.connections.len());
    report(
        "listener_problem",
        handoff
            .listener_problem
            .clone()
            .unwrap_or_else(|| "-".into()),
    );
    match handoff.listener.take() {
        Some(fd) => {
            use std::io::Read;
            use std::os::fd::AsRawFd;
            report("listener_fd", fd.as_raw_fd());
            // SAFETY: F_GETFD 只查不改。
            let flags = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_GETFD) };
            report("listener_cloexec", flags & libc::FD_CLOEXEC != 0);
            let listener = std::os::unix::net::UnixListener::from(fd);
            report(
                "listener_path",
                listener
                    .local_addr()
                    .ok()
                    .and_then(|a| a.as_pathname().map(|p| p.display().to_string()))
                    .unwrap_or_else(|| "-".into()),
            );
            let (mut conn, _) = listener.accept().expect("accept 排着的连接");
            let mut got = Vec::new();
            conn.read_to_end(&mut got).unwrap();
            report("queued_got", String::from_utf8_lossy(&got));
        }
        None => report("listener_fd", "-"),
    }

    runtime().block_on(async {
        let db = crate::db::test_helpers::fresh_disk_db(&data_dir()).await;
        let state = crate::app_state::AppState::new_for_test(db, data_dir());
        let host = super::adopt::ServerAdoptHost {
            db: crate::db::AppDatabase {
                conn: state.db.conn.clone(),
            },
            manager: state.connection_manager.clone_ref(),
            emitter: state.emitter.clone(),
            data_dir: data_dir(),
        };
        let report_ = super::adopt::adopt_all(&host, &data_dir(), handoff).await;
        let mut adopted = report_.adopted.clone();
        adopted.sort();
        report("adopted", adopted.join(","));
        report("failed", report_.failed.len());
        report(
            "messages",
            report_
                .messages
                .iter()
                .map(|m| m.connection_id.as_str())
                .collect::<Vec<_>>()
                .join(","),
        );
        let manager = &state.connection_manager;
        for id in [IDLE, RUNNING] {
            // 认领回来的连接在自己的线程里接上传输以后才登记 agent 的 pid，等一会儿。
            let deadline = tokio::time::Instant::now() + STEP;
            let pid = loop {
                let pid = manager
                    .connections
                    .lock()
                    .await
                    .get(id)
                    .map(|c| c.child_pid.load(std::sync::atomic::Ordering::SeqCst))
                    .unwrap_or(0);
                if pid != 0 || tokio::time::Instant::now() >= deadline {
                    break pid;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            };
            report(&format!("pid.{id}"), pid);
        }
        if let Some(st) = manager.get_state(IDLE).await {
            report("idle_tasks", st.read().await.async_tasks.len());
        }

        let expected = crate::restart_resume::handoff_resume_message(host.language().await);
        let sent = super::adopt::send_auto_messages(&host, report_.messages).await;
        report("sent_ok", sent.iter().filter(|(_, r)| r.is_ok()).count());
        let mut got_message = false;
        let deadline = tokio::time::Instant::now() + STEP;
        while tokio::time::Instant::now() < deadline {
            if read_log(RUNNING)
                .lines()
                .any(|l| l.contains("session/prompt") && l.contains(&expected))
            {
                got_message = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        report("running_got_message", got_message);
        report(
            "idle_got_message",
            read_log(IDLE).lines().any(|l| l.contains(&expected)),
        );

        // 收尾：断开两条连接（杀 agent），等它们从表里摘掉。
        for id in [IDLE, RUNNING] {
            let _ = manager.disconnect(id).await;
        }
        let deadline = tokio::time::Instant::now() + STEP;
        while !manager.connections.lock().await.is_empty() && tokio::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    });
    report("done", true);
}

/// 只在被下面的测试带着环境变量起来时干活，平时直接通过。
#[test]
fn handoff_helper_process() {
    match std::env::var(STAGE).as_deref() {
        Ok("1") => stage_one(),
        Ok("2") => stage_two(),
        _ => {}
    }
}

fn field(stdout: &str, stage: &str, key: &str) -> String {
    let mut in_stage = false;
    for line in stdout.lines() {
        let Some(at) = line.find("HANDOFF-E2E ") else {
            continue;
        };
        let (k, v) = line[at + "HANDOFF-E2E ".len()..]
            .split_once('=')
            .unwrap_or_default();
        if k == "stage" {
            in_stage = v == stage;
        } else if in_stage && k == key {
            return v.to_string();
        }
    }
    panic!("第 {stage} 阶段没有 {key}：\n{stdout}");
}

/// 完成标准 16：两条连接，一条空闲带一个后台任务，一条在跑；`deadline` 为 0 交接；
/// 换上来的进程里两条都认领上、agent pid 不变、在跑的那条收到自动消息。
/// 完成标准 14：令牌（来自 `CODEG_TOKEN_FILE`）和遥测配置经继承的 fd 交过去，新程序读完
/// 就关，令牌不出现在新程序的环境和命令行里。
#[test]
fn a_real_handoff_execs_and_the_new_program_adopts_both_connections() {
    let exe = std::env::current_exe().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let link = dir.path().join("current-test-binary");
    std::os::unix::fs::symlink(&exe, &link).unwrap();
    let token_file = dir.path().join("token");
    std::fs::write(&token_file, format!("{TOKEN}\n")).unwrap();

    let output = Command::new(&link)
        .args([
            "--exact",
            &helper_test_name(),
            "--nocapture",
            "--test-threads=1",
        ])
        .env(STAGE, "1")
        .env(DIR, dir.path())
        .env("CODEG_DATA_DIR", dir.path().join("data"))
        .env("CODEG_TOKEN_FILE", &token_file)
        .env_remove("CODEG_TOKEN")
        .env("CODEG_TELEMETRY", "off")
        .env("CODEG_TELEMETRY_ENV", TELEMETRY_ENV)
        .env_remove(crate::cowork::HANDOFF_SECRETS_FD_ENV)
        .env_remove(crate::runtime_lock::EXIT_ON_STDIN_EOF_ENV)
        .stdin(Stdio::null())
        .output()
        .expect("起第一阶段");
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    assert!(
        output.status.success() && stdout.contains("HANDOFF-E2E done=true"),
        "helper failed: {}\n{stdout}\n{stderr}",
        output.status
    );

    // 原地换：pid 不变；换之前第二条在跑。
    assert_eq!(field(&stdout, "1", "self"), field(&stdout, "2", "self"));
    assert_eq!(field(&stdout, "1", "running_before"), RUNNING);

    // 密钥经继承的 fd 交过去，读完就关，不在环境和命令行里。
    assert_eq!(field(&stdout, "2", "secrets_fd_handed"), "true");
    assert_eq!(field(&stdout, "2", "token"), TOKEN);
    assert_eq!(field(&stdout, "2", "token_source"), "File");
    assert_eq!(field(&stdout, "2", "telemetry_env"), TELEMETRY_ENV);
    assert_eq!(field(&stdout, "2", "fd_env_left"), "false");
    assert_eq!(field(&stdout, "2", "secrets_fd_open"), "false");
    assert_eq!(field(&stdout, "2", "token_in_environ"), "false");
    assert_eq!(field(&stdout, "2", "token_in_cmdline"), "false");

    // 两条都认领上，agent 还是原来那两个进程。
    assert_eq!(field(&stdout, "2", "manifest_connections"), "2");
    assert_eq!(field(&stdout, "2", "adopted"), format!("{IDLE},{RUNNING}"));
    assert_eq!(field(&stdout, "2", "failed"), "0");
    for id in [IDLE, RUNNING] {
        let key = format!("pid.{id}");
        assert_eq!(field(&stdout, "1", &key), field(&stdout, "2", &key), "{id}");
    }
    assert_eq!(field(&stdout, "2", "idle_tasks"), "1", "后台任务还在");

    // 被取消的那一轮（在跑的那条）收到自动消息，空闲的那条没有。
    assert_eq!(field(&stdout, "2", "messages"), RUNNING);
    assert_eq!(field(&stdout, "2", "sent_ok"), "1");
    assert_eq!(field(&stdout, "2", "running_got_message"), "true");
    assert_eq!(field(&stdout, "2", "idle_got_message"), "false");

    // 听的 socket 带过去了（#2765）：同一个 fd、补上了 close-on-exec，交接前排着的连接在新程序里收到。
    assert_eq!(field(&stdout, "2", "listener_problem"), "-");
    assert_eq!(
        field(&stdout, "1", "listener_fd"),
        field(&stdout, "2", "listener_fd")
    );
    assert_eq!(field(&stdout, "2", "listener_cloexec"), "true");
    assert_eq!(
        field(&stdout, "2", "listener_path"),
        dir.path().join("daemon.sock").display().to_string()
    );
    assert_eq!(
        field(&stdout, "2", "queued_got"),
        String::from_utf8_lossy(QUEUED)
    );
}
