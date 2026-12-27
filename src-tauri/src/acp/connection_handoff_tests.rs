//! 交出一条连接（#1982 第 3 行）：用真的假 agent 子进程（`AcpAgent` 起的 sh）走
//! `run_conversation_loop` 的空闲循环，按 `connection_handoff` 的顺序交出、中止恢复。

use super::*;
use crate::acp::types::EventEnvelope;
use std::sync::Mutex as StdMutex;
use std::time::Duration;

const SESSION: &str = "sess-handoff";
const STEP: Duration = Duration::from_secs(20);

/// 一行一行回 JSON-RPC 的假 agent。收到的每一行原样记进 `$LOG`。`$CLOSE_STDERR` 不空时
/// 一起来就把自己的 stderr 关掉。
/// - `initialize`、`session/new` 照常回；
/// - `session/prompt` 文字是 `ask` 时先发一个请求（`_test/hold`，号 `agent-ask-1`，
///   测试里的客户端收下不答），再结束这一轮；是 `slow` 时先不答，等 `session/cancel`
///   再以 cancelled 结束；别的回一段文字结束；
/// - `session/prompt` 文字是 `gate` 时这一轮照常结束，后台等 `$GATE` 文件出现，再连着写
///   一条命令列表更新（`gated`）和一条配置项更新（`mode` 被改成 `fast`）；
///   `session/set_config_option` 照常回；
/// - 收到 `agent-ask-1` 的错误应答时，往 stdout 写三行命令列表更新（`after-1..3`）。
const FAKE_AGENT: &str = r#"
[ -n "$CLOSE_STDERR" ] && exec 2>&-
slow=
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG"
  id=$(printf '%s\n' "$line" | sed -nE 's/.*"id":("[^"]*"|[0-9]+).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{},"authMethods":[]}}\n' "$id" ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"sess-handoff"}}\n' "$id" ;;
    *'"method":"session/set_config_option"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"configOptions":[]}}\n' "$id" ;;
    *'"method":"session/cancel"'*)
      if [ -n "$slow" ]; then
        printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"cancelled"}}\n' "$slow"
        slow=
      fi ;;
    *'"method":"session/prompt"'*)
      case "$line" in
        *'"text":"slow"'*) slow=$id; continue ;;
        *'"text":"gate"'*)
          # 这一轮照常结束；后台等测试放行，再连着写一条命令列表更新和一条把配置项
          # 改掉的更新。
          (
            while [ ! -e "$GATE" ]; do sleep 0.05; done
            printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-handoff","update":{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"gated","description":"d"}]}}}\n'
            printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-handoff","update":{"sessionUpdate":"config_option_update","configOptions":[{"type":"select","id":"mode","name":"Mode","currentValue":"fast","options":[{"value":"fast","name":"Fast"},{"value":"safe","name":"Safe"}]}]}}}\n'
          ) & ;;
        *'"text":"ask"'*)
          printf '{"jsonrpc":"2.0","id":"agent-ask-1","method":"_test/hold","params":{}}\n' ;;
      esac
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-handoff","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"ok"}}}}\n'
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id" ;;
    *'"agent-ask-1"'*'"error"'*)
      for n in 1 2 3; do
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-handoff","update":{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"after-%s","description":"d"}]}}}\n' "$n"
      done ;;
  esac
done
"#;

/// 收下 `_test/hold` 请求、先不答（像一个还在读文件的处理）。
#[derive(Clone, Default)]
struct HoldRequests(Arc<StdMutex<Vec<Responder<serde_json::Value>>>>);

impl<Counterpart: Role> HandleDispatchFrom<Counterpart> for HoldRequests {
    async fn handle_dispatch_from(
        &mut self,
        message: Dispatch,
        _connection: ConnectionTo<Counterpart>,
    ) -> Result<Handled<Dispatch>, agent_client_protocol::Error> {
        match message {
            Dispatch::Request(request, responder) if request.method() == "_test/hold" => {
                self.0.lock().unwrap().push(responder);
                Ok(Handled::Yes)
            }
            message => Ok(Handled::No {
                message,
                retry: false,
            }),
        }
    }

    fn describe_chain(&self) -> impl std::fmt::Debug {
        "HoldRequests"
    }
}

struct Harness {
    state: Arc<RwLock<SessionState>>,
    slot: HandoffSlot,
    cmd_tx: mpsc::Sender<ConnectionCommand>,
    events: tokio::sync::broadcast::Receiver<Arc<EventEnvelope>>,
    seen: Vec<AcpEvent>,
    held: HoldRequests,
    pid: Arc<std::sync::atomic::AtomicU32>,
    log: PathBuf,
    gate: PathBuf,
    _dir: tempfile::TempDir,
    client: tokio::task::JoinHandle<()>,
}

impl Harness {
    async fn start() -> Self {
        Self::start_with(false).await
    }

    async fn start_with(close_stderr: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("agent-in.log");
        let gate = dir.path().join("gate");
        let slot = HandoffSlot::default();
        let pid = Arc::new(std::sync::atomic::AtomicU32::new(0));
        let agent = AcpAgent::from_args([
            format!("LOG={}", log.display()),
            format!("GATE={}", gate.display()),
            format!("CLOSE_STDERR={}", if close_stderr { "1" } else { "" }),
            "/bin/sh".to_string(),
            "-c".to_string(),
            FAKE_AGENT.to_string(),
        ])
        .unwrap()
        .with_handoff(slot.clone())
        .on_spawn({
            let pid = Arc::clone(&pid);
            move |p| pid.store(p, std::sync::atomic::Ordering::SeqCst)
        });

        let state = Arc::new(RwLock::new(SessionState::new(
            "conn-handoff".to_string(),
            AgentType::Gemini,
            None,
            "win".to_string(),
            None,
        )));
        state.write().await.handoff = Some(slot.clone());
        let events = state.read().await.event_stream().subscribe();
        let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
        let held = HoldRequests::default();
        let loop_state = Arc::clone(&state);
        let barrier_slot = slot.clone();
        let init_slot = slot.clone();
        let hold = held.clone();
        let client = tokio::spawn(async move {
            let _ = Client
                .builder()
                .with_handler(connection_handoff::HandoffBarrier(Some(barrier_slot)))
                .with_handler(hold)
                .connect_with(agent, async move |cx: ConnectionTo<Agent>| {
                    let init = cx
                        .send_request_to(Agent, InitializeRequest::new(ProtocolVersion::V1))
                        .block_task()
                        .await?;
                    // 和 `run_connection` 一样把握手结果记进槽，种子里要带。
                    init_slot.set_initialize(serde_json::to_value(&init).ok());
                    let response = cx
                        .send_request_to(Agent, NewSessionRequest::new("/tmp"))
                        .block_task()
                        .await?;
                    let mut session = AgentSession::attach(&cx, response)?;
                    let perms = PendingPermissions::default();
                    let ledger = background_watch::PromptLedger::shared();
                    let stderr_tail = Arc::new(StderrTail::new());
                    run_conversation_loop(
                        &mut session,
                        "conn-handoff",
                        &EventEmitter::Noop,
                        &loop_state,
                        AgentType::Gemini,
                        &perms,
                        &mut cmd_rx,
                        Arc::new(TerminalRuntime::with_base_env(BTreeMap::new())),
                        "/tmp",
                        false,
                        &[],
                        &ledger,
                        None,
                        &stderr_tail,
                    )
                    .await?;
                    Ok(())
                })
                .await;
        });
        let harness = Self {
            state,
            slot,
            cmd_tx,
            events,
            seen: Vec::new(),
            held,
            pid,
            log,
            gate,
            _dir: dir,
            client,
        };
        // 握手完、空闲循环跑起来以后才登记了传输、发过 session/new。
        harness
            .wait_until("agent 收到 session/new", || {
                harness.agent_log().contains("session/new")
            })
            .await;
        harness
    }

    fn agent_log(&self) -> String {
        std::fs::read_to_string(&self.log).unwrap_or_default()
    }

    async fn wait_until(&self, what: &str, mut ready: impl FnMut() -> bool) {
        let deadline = tokio::time::Instant::now() + STEP;
        while !ready() {
            assert!(tokio::time::Instant::now() < deadline, "等不到：{what}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn prompt(&self, text: &str) {
        self.state.write().await.turn_in_flight = true;
        self.cmd_tx
            .send(ConnectionCommand::Prompt {
                blocks: vec![PromptInputBlock::Text { text: text.into() }],
                user_message: None,
                internal_suffix: Vec::new(),
            })
            .await
            .expect("循环在跑");
    }

    async fn handoff(&self) -> Result<HandoffTicket, AcpError> {
        let (reply, rx) = oneshot::channel();
        self.cmd_tx
            .send(ConnectionCommand::Handoff { reply })
            .await
            .expect("循环在跑");
        tokio::time::timeout(STEP, rx)
            .await
            .expect("按时回")
            .expect("回了")
    }

    /// 记下事件直到有一个对上，返回它在 `seen` 里的位置。
    async fn until(&mut self, what: &str, matches: impl Fn(&AcpEvent) -> bool) -> usize {
        loop {
            let envelope = tokio::time::timeout(STEP, self.events.recv())
                .await
                .unwrap_or_else(|_| panic!("等不到 {what}；看到的：{:#?}", self.seen))
                .expect("事件流");
            self.seen.push(envelope.payload.clone());
            if matches(&envelope.payload) {
                return self.seen.len() - 1;
            }
        }
    }

    /// 把已经到了的事件都收进 `seen`。
    fn collect(&mut self) {
        while let Ok(envelope) = self.events.try_recv() {
            self.seen.push(envelope.payload.clone());
        }
    }

    /// `seen` 里命令列表更新带的命令名，按到达顺序。
    fn command_names(&self) -> Vec<String> {
        self.seen
            .iter()
            .filter_map(|e| match e {
                AcpEvent::AvailableCommands { commands } => {
                    Some(commands.iter().map(|c| c.name.clone()).collect::<Vec<_>>())
                }
                _ => None,
            })
            .flatten()
            .collect()
    }

    async fn turn(&mut self, text: &str) {
        self.prompt(text).await;
        self.until("这一轮结束", |e| {
            matches!(e, AcpEvent::TurnComplete { .. })
        })
        .await;
        self.state.write().await.turn_in_flight = false;
    }

    async fn shutdown(self) {
        let _ = self.cmd_tx.send(ConnectionCommand::Disconnect).await;
        let _ = tokio::time::timeout(Duration::from_secs(5), self.client).await;
    }
}

/// 从交出来的 stdout（前面接上剩下的字节）读到 `want` 行为止。
async fn read_handed_over_lines(
    leftover: &[u8],
    stdout: std::os::fd::OwnedFd,
    want: usize,
) -> Vec<String> {
    use tokio::io::AsyncReadExt;
    let mut bytes = leftover.to_vec();
    let mut pipe = tokio::net::unix::pipe::Receiver::from_owned_fd(stdout).unwrap();
    let deadline = tokio::time::Instant::now() + STEP;
    while bytes.iter().filter(|b| **b == b'\n').count() < want {
        let mut chunk = [0u8; 4096];
        let n = tokio::time::timeout_at(deadline, pipe.read(&mut chunk))
            .await
            .expect("按时读到交出去以后 agent 写的行")
            .unwrap();
        assert!(n > 0, "管道没断");
        bytes.extend_from_slice(&chunk[..n]);
    }
    String::from_utf8(bytes)
        .unwrap()
        .lines()
        .map(str::to_string)
        .collect()
}

fn process_is_running(pid: u32) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat"))
        .ok()
        .and_then(|stat| {
            let (_, rest) = stat.rsplit_once(')')?;
            rest.trim_start().chars().next()
        })
        .is_some_and(|state| state != 'Z')
}

/// 交出：读端停下（之后 agent 写的行一行都没被旧连接读走，全在交出的 fd 和剩下的
/// 字节里），处理过的行数等于交出的行数，没应答的请求先代答了，写端锁住，
/// pid、fd、种子都交出来，agent 进程还活着。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_handed_over_connection_stops_reading_and_answers_pending_requests() {
    let mut h = Harness::start().await;
    h.turn("ask").await;
    h.wait_until("测试里的客户端收下了 agent 的请求", || {
        h.held.0.lock().unwrap().len() == 1
    })
    .await;
    let event_seq_before = h.state.read().await.event_seq;

    let ticket = h.handoff().await.expect("回合之间能交出");
    let handed = &ticket.connection;
    let pid = h.pid.load(std::sync::atomic::Ordering::SeqCst);
    assert_eq!(handed.pid, pid);
    assert!(process_is_running(pid), "交出不杀 agent");
    assert_eq!(
        handed.cancelled_requests,
        vec!["_test/hold".to_string()],
        "没应答的请求先代答"
    );
    let transport = h.slot.transport().expect("传输还登记着");
    assert_eq!(handed.lines_processed, transport.lines.emitted());
    assert!(
        transport.writer.try_lock().is_err(),
        "写端锁住，不会再开始写新的一行"
    );
    assert!(handed.run_marker.is_some(), "运行标记进了交出的数据");
    let seed = &handed.seed;
    assert_eq!(seed.connection_id, "conn-handoff");
    assert_eq!(seed.session_id, SESSION);
    assert_eq!(seed.agent_type, AgentType::Gemini);
    assert!(seed.snapshot.event_seq >= event_seq_before);
    assert_eq!(seed.snapshot.event_seq, h.state.read().await.event_seq);

    // agent 一侧没有悬着的请求：它收到了 `agent-ask-1` 的「已取消」。
    h.wait_until("agent 收到代答", || {
        h.agent_log()
            .lines()
            .any(|l| l.contains("\"agent-ask-1\"") && l.contains("-32800"))
    })
    .await;
    // 收到代答后 agent 写的三行，旧连接一行都没读走：全在交出的 stdout 里。
    let stdout = ticket
        .connection
        .stdout
        .try_clone()
        .expect("dup 交出的 stdout");
    let lines = read_handed_over_lines(&ticket.connection.leftover, stdout, 3).await;
    assert_eq!(lines.len(), 3, "{lines:?}");
    for (n, line) in lines.iter().enumerate() {
        assert!(line.contains(&format!("after-{}", n + 1)), "{line}");
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    h.collect();
    assert!(
        h.command_names().is_empty(),
        "停下以后旧连接不再处理任何一行：{:?}",
        h.command_names()
    );

    // 测试收尾：中止交接、断开（这时才杀 agent）。
    drop(ticket);
    h.shutdown().await;
}

/// 交接中止：票被丢掉以后读端被叫醒，停着的时候 agent 写的行一行不丢、一行不重地
/// 处理掉；写端放开，原来的处理后来再答同一个请求时那一行不写出去；接着能跑新的一轮。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_aborted_handoff_resumes_without_losing_a_line() {
    let mut h = Harness::start().await;
    h.turn("ask").await;
    h.wait_until("测试里的客户端收下了 agent 的请求", || {
        h.held.0.lock().unwrap().len() == 1
    })
    .await;

    let ticket = h.handoff().await.expect("回合之间能交出");
    h.wait_until("agent 收到代答", || {
        h.agent_log()
            .lines()
            .any(|l| l.contains("\"agent-ask-1\"") && l.contains("-32800"))
    })
    .await;
    // 让 agent 写的三行落进管道（停着的读端不读它们）。
    tokio::time::sleep(Duration::from_millis(200)).await;
    h.collect();
    assert!(h.command_names().is_empty(), "停着的时候不处理");

    ticket.abort();
    h.until("停着的时候写的最后一行", |e| {
        matches!(e, AcpEvent::AvailableCommands { commands }
            if commands.iter().any(|c| c.name == "after-3"))
    })
    .await;
    assert_eq!(
        h.command_names(),
        vec!["after-1", "after-2", "after-3"],
        "一行不丢、一行不重"
    );

    // 原来的处理后来才答：代答过了，这一行不写给 agent。
    let responder = h.held.0.lock().unwrap().pop().unwrap();
    responder.respond(serde_json::json!({})).unwrap();
    // 写端放开了：新的一轮照常跑完。
    h.turn("hello").await;
    let answers = h
        .agent_log()
        .lines()
        .filter(|l| l.contains("\"agent-ask-1\""))
        .count();
    assert_eq!(answers, 1, "agent 对同一个请求只收到一个应答");
    assert!(h.slot.transport().unwrap().writer.try_lock().is_ok());
    h.shutdown().await;
}

/// 在对话里打 `/model <型号>` 和在页面上选一样，算亲手选的；别的话不算，别的智能体也不算。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_typed_model_command_counts_as_a_pick() {
    let mut h = Harness::start().await;
    h.turn("/model sonnet").await;
    assert!(!h.state.read().await.model_picked, "另一种智能体");
    h.state.write().await.agent_type = AgentType::ClaudeCode;
    h.turn("用 /model sonnet 换").await;
    assert!(!h.state.read().await.model_picked, "只是提到");
    h.turn("/model sonnet").await;
    assert!(h.state.read().await.model_picked);
    h.shutdown().await;
}

/// 交出时读端已经停了：这时排在会话队列里的一条配置项更新让配置项「漂了」，也不能马上
/// 发请求把它改回来（应答读不到，空闲循环就卡死了）。留到交接中止、读端恢复以后再改回来。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn config_drift_seen_while_handing_over_waits_for_the_reader() {
    let mut h = Harness::start().await;
    h.turn("gate").await;
    // 拿住状态锁：空闲循环处理命令列表更新时卡在锁上，配置项更新排在会话队列里，
    // 交出命令也排进通道；放开以后空闲循环先接交出命令、再处理那条配置项更新。
    // 用户一开口账本就清空了，这里记一笔「建会话时定的 mode 是 safe」，让那条更新算漂了。
    let (reply, rx) = oneshot::channel();
    {
        let mut hold = h.state.write().await;
        hold.asserted_config_values
            .insert("mode".to_string(), "safe".to_string());
        std::fs::write(&h.gate, b"").unwrap();
        tokio::time::sleep(Duration::from_millis(500)).await;
        h.cmd_tx
            .send(ConnectionCommand::Handoff { reply })
            .await
            .expect("循环在跑");
        drop(hold);
    }
    let ticket = tokio::time::timeout(STEP, rx)
        .await
        .expect("交出时不因为改回配置项卡住")
        .expect("回了")
        .expect("回合之间能交出");
    assert!(
        !h.agent_log().contains("session/set_config_option"),
        "停着的时候不发请求"
    );
    // 交接中止以后才改回来。
    ticket.abort();
    h.wait_until("读端恢复以后把配置项改回来", || {
        h.agent_log().contains("session/set_config_option")
    })
    .await;
    h.shutdown().await;
}

/// agent 早早关了自己的 stderr，读 stderr 的后台任务读到头就结束了：交出时那一端照样
/// 交得出来，是 agent 原来那根 stderr 管道，不是一个已经关掉、或者被别的文件重新用了的 fd 号。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stderr_is_handed_over_after_the_agent_closed_it() {
    use std::os::fd::AsRawFd;

    fn target(fd: std::os::fd::RawFd) -> Option<String> {
        std::fs::read_link(format!("/proc/self/fd/{fd}"))
            .ok()
            .map(|target| target.to_string_lossy().into_owned())
    }

    let h = Harness::start_with(true).await;
    // 让读 stderr 的后台任务读到头、结束。
    tokio::time::sleep(Duration::from_millis(500)).await;
    let ticket = h.handoff().await.expect("回合之间能交出");
    let handed = &ticket.connection;
    let stderr = target(handed.stderr.as_raw_fd()).expect("交出来的 stderr 开着");
    assert!(stderr.starts_with("pipe:"), "{stderr}");
    let stdout = target(handed.stdout.as_raw_fd()).unwrap();
    let stdin = target(handed.stdin.as_raw_fd()).unwrap();
    assert!(
        stderr != stdout && stderr != stdin,
        "stderr 是它自己那根管道：{stderr} / {stdout} / {stdin}"
    );
    drop(ticket);
    h.shutdown().await;
}

/// 回合进行中不交出，回 `TurnInProgress`，什么都不动。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_handoff_mid_turn_is_refused() {
    let mut h = Harness::start().await;
    h.prompt("slow").await;
    h.until("这一轮开始", |e| {
        matches!(
            e,
            AcpEvent::StatusChanged {
                status: ConnectionStatus::Prompting
            }
        )
    })
    .await;
    let refused = h.handoff().await.expect_err("回合进行中不交出");
    assert!(matches!(refused, AcpError::TurnInProgress), "{refused:?}");
    assert!(
        h.slot.transport().unwrap().writer.try_lock().is_ok(),
        "写端没锁"
    );
    h.shutdown().await;
}

/// 没配交出槽的连接（不是 Linux 的 `codeg-server`）交出时报「不支持」，什么都不动。
#[test]
fn a_connection_without_a_slot_cannot_be_handed_over() {
    let err = connection_handoff::begin(None).expect_err("没有槽");
    assert!(matches!(err, AcpError::PlatformNotSupported(_)), "{err:?}");
    // 有槽但传输没登记（agent 已经不在了）也不行。
    let err = connection_handoff::begin(Some(&HandoffSlot::default())).expect_err("没登记");
    assert!(matches!(err, AcpError::Protocol(_)), "{err:?}");
}

// ── 认领（#1982 第 4 行）───────────────────────────────────────────────────────

/// 像 `execve` 那样收下交出来的连接：票不丢（旧连接一直停着，不会接着读），fd 各 `dup`
/// 一份带走，种子和剩下的字节照抄。
fn take_over(
    ticket: HandoffTicket,
) -> (
    connection_handoff::ConnectionSeed,
    crate::acp::agent_process::adopted::AdoptedProcess,
) {
    let handed = &ticket.connection;
    let process = crate::acp::agent_process::adopted::AdoptedProcess {
        pid: handed.pid,
        stdin: handed.stdin.try_clone().unwrap(),
        stdout: handed.stdout.try_clone().unwrap(),
        stderr: handed.stderr.try_clone().unwrap(),
        run_marker: handed.run_marker.clone(),
        leftover: handed.leftover.clone(),
    };
    let seed = handed.seed.clone();
    std::mem::forget(ticket);
    (seed, process)
}

/// 交出前的连接上有的东西：一个后台命令、一个一小时后触发的定时任务、模式、用量、
/// 委派令牌（这些平时由 agent 的事件一条条带进来，这里直接放进状态）。
async fn give_it_some_state(h: &Harness) {
    let fire_at = (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
    let mut st = h.state.write().await;
    for task in [
        serde_json::json!({
            "task_id": "bg-1", "name": "tail -f build.log", "task_type": "shell",
            "description": "每秒写一行", "show_in_transcript": true, "can_stop": true,
            "state": "running",
        }),
        serde_json::json!({
            "task_id": "claude-wakeup", "name": "叫醒", "task_type": "schedule",
            "description": "一小时后接着看", "show_in_transcript": false, "can_stop": true,
            "state": "scheduled", "summary": fire_at,
        }),
    ] {
        let task: crate::acp::types::AsyncTaskRecord = serde_json::from_value(task).unwrap();
        st.async_tasks.insert(task.task_id.clone(), task);
    }
    st.async_task_activity_at = Some(chrono::Utc::now());
    st.modes = Some(crate::acp::types::SessionModeStateInfo {
        current_mode_id: "plan".into(),
        available_modes: vec![crate::acp::types::SessionModeInfo {
            id: "plan".into(),
            name: "Plan".into(),
            description: None,
        }],
    });
    st.current_mode = Some("plan".into());
    st.usage = Some(crate::acp::session_state::UsageInfo {
        used: 1234,
        size: 200_000,
    });
    st.fork_supported = true;
    st.selectors_ready = true;
    st.delegation_token = Some("tok-made-up".into());
    st.delegation_enabled = true;
    st.event_seq += 7;
}

/// 快照转成 JSON 比（字段多，逐个比容易漏）。
fn snapshot_json(snapshot: &crate::acp::session_state::LiveSessionSnapshot) -> serde_json::Value {
    serde_json::to_value(snapshot).unwrap()
}

/// 等认领回来的连接收完尾、从管理器的表里摘掉（测试的运行时关掉之前）。
async fn wait_unregistered(manager: &crate::acp::manager::ConnectionManager, id: &str) {
    let deadline = tokio::time::Instant::now() + STEP;
    while registered(manager, id).await.is_some() {
        assert!(tokio::time::Instant::now() < deadline, "连接没从表里摘掉");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// 管理器表里那条连接的命令通道和 agent pid。
async fn registered(
    manager: &crate::acp::manager::ConnectionManager,
    id: &str,
) -> Option<(mpsc::Sender<ConnectionCommand>, u32)> {
    let map = manager.connections.lock().await;
    map.get(id).map(|c| {
        (
            c.cmd_tx.clone(),
            c.child_pid.load(std::sync::atomic::Ordering::SeqCst),
        )
    })
}

/// 认领：用原来的 `connection_id` 登记，状态和交出前一样（后台任务、定时任务和下次触发、
/// 会话 id、握手结果、模式、用量、委派令牌），不重新握手；发一轮照常有应答，事件序号
/// 接着交出前的值往上加，agent 还是原来那个进程。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_adopted_connection_keeps_its_state_and_answers_without_a_handshake() {
    let mut h = Harness::start().await;
    h.turn("hello").await;
    give_it_some_state(&h).await;
    let pid = h.pid.load(std::sync::atomic::Ordering::SeqCst);

    let ticket = h.handoff().await.expect("回合之间能交出");
    // 交出以后旧连接一直停着，它的状态就是「交出前」。
    let before = h.state.read().await.to_snapshot();
    let pending_before = h.state.read().await.background_pending_tasks();
    let (seed, process) = take_over(ticket);
    assert_eq!(snapshot_json(&seed.snapshot), snapshot_json(&before));

    let manager = crate::acp::manager::ConnectionManager::new();
    let id = manager
        .adopt_connection(
            seed.clone(),
            process,
            BTreeMap::new(),
            EventEmitter::Noop,
            None,
        )
        .await
        .expect("认领");
    assert_eq!(id, "conn-handoff", "connection_id 不变");

    let state = manager.get_state(&id).await.expect("用原来的号登记了");
    {
        let st = state.read().await;
        assert_eq!(
            snapshot_json(&st.to_snapshot()),
            snapshot_json(&before),
            "认领以后的快照和交出前一样"
        );
        assert_eq!(st.event_seq, before.event_seq);
        assert_eq!(
            st.background_pending_tasks(),
            pending_before,
            "后台任务和定时任务（带下次触发时间）一样"
        );
        assert!(pending_before
            .iter()
            .any(|t| t.scheduled && t.next_fire_at.is_some()));
        assert_eq!(st.external_id, before.external_id);
        assert_eq!(st.delegation_token.as_deref(), Some("tok-made-up"));
        assert!(st.delegation_enabled);
        assert!(
            st.has_live_async_task(chrono::Utc::now()),
            "后台任务的保活计时带过来了"
        );
    }
    let mut events = state.read().await.event_stream().subscribe();

    // 发一轮：认领方直接接着上一代的会话发 `session/prompt`。
    let (cmd_tx, _) = registered(&manager, &id).await.expect("登记着");
    state.write().await.turn_in_flight = true;
    cmd_tx
        .send(ConnectionCommand::Prompt {
            blocks: vec![PromptInputBlock::Text {
                text: "接着做".into(),
            }],
            user_message: None,
            internal_suffix: Vec::new(),
        })
        .await
        .expect("认领回来的命令循环在跑");
    let mut first_seq = None;
    loop {
        let envelope = tokio::time::timeout(STEP, events.recv())
            .await
            .expect("认领以后的这一轮按时结束")
            .expect("事件流");
        first_seq.get_or_insert(envelope.seq);
        if matches!(envelope.payload, AcpEvent::TurnComplete { .. }) {
            break;
        }
    }
    assert_eq!(
        first_seq,
        Some(before.event_seq + 1),
        "事件序号接着交出前的值往上加"
    );
    let log = h.agent_log();
    assert_eq!(
        log.lines().filter(|l| l.contains("\"initialize\"")).count(),
        1,
        "没有重新握手：{log}"
    );
    assert_eq!(
        log.lines().filter(|l| l.contains("session/prompt")).count(),
        2,
        "交出前一轮、认领后一轮"
    );
    let (cmd_tx, child_pid) = registered(&manager, &id).await.expect("还登记着");
    assert_eq!(child_pid, pid, "agent 还是原来那个进程");
    assert!(process_is_running(pid));

    // 收尾：断开认领回来的连接（这时杀 agent），等它从表里摘掉。
    let _ = cmd_tx.send(ConnectionCommand::Disconnect).await;
    h.wait_until("认领回来的连接断开以后 agent 结束", || {
        !process_is_running(pid)
    })
    .await;
    wait_unregistered(&manager, "conn-handoff").await;
}

/// 认领以后客户端带着交出前的 `since_seq` attach 同一个 `connection_id`：拿到快照，
/// 不是 `connection_gone`。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_client_reattaches_to_an_adopted_connection_with_its_old_cursor() {
    let mut h = Harness::start().await;
    h.turn("hello").await;
    give_it_some_state(&h).await;
    let pid = h.pid.load(std::sync::atomic::Ordering::SeqCst);

    let ticket = h.handoff().await.expect("回合之间能交出");
    let (seed, process) = take_over(ticket);
    // 客户端最后看到的就是交出那一刻的序号。
    let since = seed.snapshot.event_seq;
    let manager = crate::acp::manager::ConnectionManager::new();
    manager
        .adopt_connection(seed, process, BTreeMap::new(), EventEmitter::Noop, None)
        .await
        .expect("认领");

    let metrics = crate::acp::internal_bus::EventBusMetrics::default();
    let outcome = crate::web::ws_attach::handle_attach(
        &manager,
        &metrics,
        "sub-1".into(),
        "conn-handoff".into(),
        Some(since),
    )
    .await
    .unwrap_or_else(|reason| panic!("attach 被拒：{reason:?}"));
    match outcome.initial_msg {
        crate::web::ws_attach::ServerMsg::Snapshot {
            connection_id,
            snapshot,
            event_seq,
            ..
        } => {
            assert_eq!(connection_id, "conn-handoff");
            assert_eq!(snapshot.connection_id, "conn-handoff");
            assert_eq!(event_seq, since);
            assert_eq!(snapshot.async_tasks.len(), 2, "后台任务都在");
            assert_eq!(snapshot.current_mode.as_deref(), Some("plan"));
        }
        _ => panic!("期望一份快照"),
    }

    let (cmd_tx, _) = registered(&manager, "conn-handoff").await.expect("登记着");
    let _ = cmd_tx.send(ConnectionCommand::Disconnect).await;
    h.wait_until("认领回来的连接断开以后 agent 结束", || {
        !process_is_running(pid)
    })
    .await;
    wait_unregistered(&manager, "conn-handoff").await;
}

/// 交出时读上来、还没处理的字节（`leftover`）认领以后排在 stdout 前面处理，一个都不丢。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_adopted_connection_reads_the_leftover_bytes_first() {
    let mut h = Harness::start().await;
    h.turn("hello").await;
    let pid = h.pid.load(std::sync::atomic::Ordering::SeqCst);
    let ticket = h.handoff().await.expect("回合之间能交出");
    let (seed, mut process) = take_over(ticket);
    // 上一代读上来、还没切成行的一整行命令列表更新，再加半行（后半行不会来，留在缓冲里）。
    process.leftover = br#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-handoff","update":{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"from-leftover","description":"d"}]}}}
{"jsonrpc":"2.0","met"#
        .to_vec();
    let manager = crate::acp::manager::ConnectionManager::new();
    manager
        .adopt_connection(seed, process, BTreeMap::new(), EventEmitter::Noop, None)
        .await
        .expect("认领");
    let state = manager.get_state("conn-handoff").await.expect("登记着");
    h.wait_until("剩下的那一行被处理", || {
        state
            .try_read()
            .map(|st| {
                st.available_commands
                    .iter()
                    .any(|c| c.name == "from-leftover")
            })
            .unwrap_or(false)
    })
    .await;

    let (cmd_tx, _) = registered(&manager, "conn-handoff").await.expect("登记着");
    let _ = cmd_tx.send(ConnectionCommand::Disconnect).await;
    h.wait_until("认领回来的连接断开以后 agent 结束", || {
        !process_is_running(pid)
    })
    .await;
    wait_unregistered(&manager, "conn-handoff").await;
}

/// 已经登记着同号的连接时不认领，什么都不动（交过来的 agent 不杀）。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn adopting_over_a_registered_connection_is_refused() {
    let mut h = Harness::start().await;
    h.turn("hello").await;
    let pid = h.pid.load(std::sync::atomic::Ordering::SeqCst);
    let ticket = h.handoff().await.expect("回合之间能交出");
    let (seed, process) = take_over(ticket);
    let manager = crate::acp::manager::ConnectionManager::new();
    manager
        .insert_test_connection("conn-handoff", AgentType::Gemini, None, EventEmitter::Noop)
        .await;
    let err = manager
        .adopt_connection(seed, process, BTreeMap::new(), EventEmitter::Noop, None)
        .await
        .expect_err("同号的连接已经在了");
    assert!(err.to_string().contains("already registered"), "{err}");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(process_is_running(pid), "拒绝认领时不杀 agent");
}

/// 启动认领（#1982 第 7 行）：委派令牌登记回令牌表（原来那个 `codeg-mcp` 拿原来的令牌
/// 调工具能过令牌这一关），连接断开时照常收回；登记回去的临时目录交给认领回来的连接：
/// 下次交出时照样进清单，agent 退出以后删掉。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_adopted_connection_gets_its_delegation_token_and_scratch_dir_back() {
    let mut h = Harness::start().await;
    h.turn("hello").await;
    give_it_some_state(&h).await;
    let pid = h.pid.load(std::sync::atomic::Ordering::SeqCst);
    let ticket = h.handoff().await.expect("回合之间能交出");
    let (seed, process) = take_over(ticket);
    assert_eq!(seed.delegation_token.as_deref(), Some("tok-made-up"));

    let manager = crate::acp::manager::ConnectionManager::new();
    let db = crate::db::test_helpers::fresh_in_memory_db().await;
    let data = tempfile::tempdir().unwrap();
    let (_broker, tokens, ..) = crate::app_state::build_delegation_stack(
        &manager,
        db.conn.clone(),
        data.path().to_path_buf(),
    );
    assert!(
        tokens.lookup("tok-made-up").await.is_none(),
        "新进程的令牌表是空的"
    );

    let root = crate::acp::scratch_dir::scratch_root();
    crate::acp::scratch_dir::create_root(&root).unwrap();
    let name = format!(
        "{}-{}",
        std::process::id(),
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    );
    let dir = root.join(&name);
    std::fs::create_dir(&dir).unwrap();
    let scratch = crate::acp::scratch_dir::adopt(&name).expect("临时目录登记回去");

    manager
        .adopt_connection(
            seed,
            process,
            BTreeMap::new(),
            EventEmitter::Noop,
            Some(scratch),
        )
        .await
        .expect("认领");

    let entry = tokens
        .lookup("tok-made-up")
        .await
        .expect("原来的令牌登记回令牌表了");
    assert_eq!(entry.parent_connection_id, "conn-handoff");
    let candidates = manager.handoff_candidates().await;
    assert_eq!(candidates.len(), 1);
    // 交出槽只有 `codeg-server` 才配（桌面版不交接）。
    if !cfg!(feature = "tauri-runtime") {
        assert_eq!(
            candidates[0].scratch_dir.as_deref(),
            Some(name.as_str()),
            "下次交出时临时目录照样进清单"
        );
    }

    let (cmd_tx, _) = registered(&manager, "conn-handoff").await.expect("登记着");
    let _ = cmd_tx.send(ConnectionCommand::Disconnect).await;
    h.wait_until("认领回来的连接断开以后 agent 结束", || {
        !process_is_running(pid)
    })
    .await;
    wait_unregistered(&manager, "conn-handoff").await;
    assert!(
        tokens.lookup("tok-made-up").await.is_none(),
        "连接断开时令牌照常收回"
    );
    h.wait_until("agent 退出以后临时目录删掉", || !dir.exists())
        .await;
}
