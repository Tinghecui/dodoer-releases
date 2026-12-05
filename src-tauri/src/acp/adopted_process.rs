//! 认领传输（#1982 第 1 行）：服务端原地换程序（`execve`，pid 不变）以后，
//! 新程序手里没有 `tokio::process::Child`，只有上一代交过来的智能体 pid、
//! 它的三个管道 fd 和运行标记。这里用这些东西建一条 `ConnectTo<Client>`，
//! 不起新进程、不发任何东西（握手在上一代已经做过），接上就能接着发请求。
//!
//! 和 [`super::AcpAgent`] 给的保证一样：
//! - 智能体退出时收尸、报退出码（连接返回带退出码和 stderr 的错误），并调
//!   `on_exit`；
//! - 连接断开（future 被丢掉）时杀整棵进程树：按进程树、按进程组、按运行标记
//!   （标记从交过来的数据里来，见 [`AdoptedProcess::run_marker`]），不理 SIGTERM
//!   的半秒后补 SIGKILL。
//!
//! 等退出用 pidfd 挂在 tokio 的 reactor 上（`AsyncFd`），不是每条连接一个轮询
//! 或阻塞线程。智能体仍是本进程的子进程（`execve` 不改父子关系），所以 pidfd
//! 可读以后用 `waitpid` 收尸、拿退出码。只有 Linux。

use std::os::fd::{AsFd, BorrowedFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::process::ExitStatusExt;
use std::process::ExitStatus;
use std::sync::Arc;

use agent_client_protocol::ConnectTo;
use tokio::io::unix::AsyncFd;
use tokio::io::Interest;

use super::super::connection_handoff::{stdio_fds, HandoffSlot};
use super::{
    exit_report, kill_tree_snapshot_tick, own_process_group, register_run_marker,
    signal_process_group, spawn_stderr_reader, stdio_lines, sweep_process_group,
    AcpAgentCounterpartRole, DebugCallback, LineDirection, ProcessGroupSignal, RunMarker,
    PROCESS_GROUP_KILL_GRACE, STDERR_DRAIN_LIMIT, TREE_SNAPSHOT_INTERVAL,
};

type ExitCallback = Arc<dyn Fn() + Send + Sync + 'static>;

/// 上一代交过来的一个智能体进程。
#[derive(Debug)]
pub struct AdoptedProcess {
    /// 智能体的 pid。必须是本进程还没收尸的子进程。
    pub pid: u32,
    /// 写给智能体的那一端（它的 stdin）。
    pub stdin: OwnedFd,
    /// 读智能体输出的那一端（它的 stdout）。
    pub stdout: OwnedFd,
    /// 读智能体 stderr 的那一端。
    pub stderr: OwnedFd,
    /// 起它时打的运行标记（`CODEG_AGENT_RUN` 的值）。新程序的标记表是空的，
    /// 断开时按标记收离组的命令全靠这里带过来的值。
    pub run_marker: Option<String>,
    /// 上一代已经从 stdout 读上来、还没切成整行的字节（交出时的 `leftover`），
    /// 认领以后排在 stdout 前面读，一个字节都不丢。
    pub leftover: Vec<u8>,
}

/// 认领回来的智能体，当作 `ConnectTo<Client>` 用。
///
/// 建好以后就拿着智能体：哪怕从来没有 `connect`，丢掉它也会杀整棵进程树、收尸。
pub struct AdoptedAgent {
    stdin: OwnedFd,
    stdout: OwnedFd,
    stderr: OwnedFd,
    leftover: Vec<u8>,
    guard: AdoptedChild,
    debug_callback: Option<DebugCallback>,
    spawn_callback: Option<Arc<dyn Fn(u32) + Send + Sync + 'static>>,
    /// 认领回来的连接下次升级时照样能交出去（见 [`AdoptedAgent::with_handoff`]）。
    handoff: Option<HandoffSlot>,
}

impl std::fmt::Debug for AdoptedAgent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AdoptedAgent")
            .field("pid", &self.guard.pid)
            .finish_non_exhaustive()
    }
}

impl AdoptedAgent {
    /// 认领 `process`：打开它的 pidfd、把运行标记登记回标记表（退出兜底
    /// `kill_tree_and_wait` 手里只有 pid，靠这张表找标记）。
    ///
    /// 进程已经不在（pidfd 打不开）时返回错误，fd 跟着关掉。
    pub fn new(process: AdoptedProcess) -> std::io::Result<Self> {
        let AdoptedProcess {
            pid,
            stdin,
            stdout,
            stderr,
            run_marker,
            leftover,
        } = process;
        let pidfd = pidfd_open(pid)?;
        if let Some(marker) = run_marker {
            // 上一代给它建的 cgroup 换程序以后还在，接着用，收尾时照样整个收掉。
            let cgroup = crate::acp::agent_cgroup::AgentCgroup::find_for_agent(&marker, pid);
            register_run_marker(pid, marker, cgroup);
        }
        Ok(Self {
            stdin,
            stdout,
            stderr,
            leftover,
            guard: AdoptedChild {
                pid,
                pidfd: Some(pidfd),
                exit_callback: None,
                process_group: own_process_group(pid),
                run_marker: RunMarker::for_pid(pid),
            },
            debug_callback: None,
            spawn_callback: None,
            handoff: None,
        })
    }

    /// 和 [`super::AcpAgent::with_handoff`] 一样：连上以后登记进 `slot`，
    /// 这条连接能再交出去。
    pub fn with_handoff(mut self, slot: HandoffSlot) -> Self {
        self.handoff = Some(slot);
        self
    }

    /// 智能体的 pid。
    pub fn pid(&self) -> u32 {
        self.guard.pid
    }

    /// 和 [`super::AcpAgent::with_debug_callback`] 一样：每一行经过 stdio 时调一次。
    pub fn with_debug_callback<F>(mut self, callback: F) -> Self
    where
        F: Fn(&str, LineDirection) + Send + Sync + 'static,
    {
        self.debug_callback = Some(Arc::new(callback));
        self
    }

    /// 和 [`super::AcpAgent::on_spawn`] 一样：连接开始时把 pid 报给宿主。
    pub fn on_spawn<F>(mut self, callback: F) -> Self
    where
        F: Fn(u32) + Send + Sync + 'static,
    {
        self.spawn_callback = Some(Arc::new(callback));
        self
    }

    /// 和 [`super::AcpAgent::on_exit`] 一样：只在智能体真的收了尸、pid 不再是它的
    /// 那一刻调一次。
    pub fn on_exit<F>(mut self, callback: F) -> Self
    where
        F: Fn() + Send + Sync + 'static,
    {
        self.guard.exit_callback = Some(Arc::new(callback));
        self
    }
}

impl<Counterpart: AcpAgentCounterpartRole> ConnectTo<Counterpart> for AdoptedAgent {
    async fn connect_to(
        self,
        client: impl ConnectTo<Counterpart::Counterpart>,
    ) -> Result<(), agent_client_protocol::Error> {
        let AdoptedAgent {
            stdin,
            stdout,
            stderr,
            leftover,
            mut guard,
            debug_callback,
            spawn_callback,
            handoff,
        } = self;
        // 下面任何一步出错返回时，`guard` 被丢掉，照断开处理（杀树、收尸）。
        let internal = agent_client_protocol::Error::into_internal_error;
        let stdin = tokio::net::unix::pipe::Sender::from_owned_fd(stdin).map_err(internal)?;
        let stdout = tokio::net::unix::pipe::Receiver::from_owned_fd(stdout).map_err(internal)?;
        let stderr = tokio::net::unix::pipe::Receiver::from_owned_fd(stderr).map_err(internal)?;
        // 能交出的连接才记三个管道（stderr 另留一份，见 `connection_handoff::KeepOpen`）。
        let fds = match handoff {
            Some(_) => Some(stdio_fds(&stdin, &stdout, &stderr).map_err(internal)?),
            None => None,
        };

        let pid = guard.pid;
        if let Some(callback) = spawn_callback.as_ref() {
            callback(pid);
        }
        let stderr = spawn_stderr_reader(stderr, debug_callback.clone());
        let child_monitor = async move {
            let status = guard.wait().await.map_err(|e| {
                agent_client_protocol::util::internal_error(format!(
                    "Failed to wait for process: {e}"
                ))
            })?;
            exit_report(status, stderr, STDERR_DRAIN_LIMIT).await
        };
        let (lines, stdio_handoff) =
            stdio_lines(stdin, stdout, leftover, debug_callback, handoff.is_some());
        let _registration = handoff.as_ref().zip(fds).map(|(slot, (fds, keep_open))| {
            slot.register(stdio_handoff.into_transport(pid, fds, keep_open))
        });
        let protocol_future = ConnectTo::<Counterpart>::connect_to(lines, client);

        tokio::select! {
            result = protocol_future => result,
            result = child_monitor => result,
        }
    }
}

/// 认领回来的智能体的「`ChildGuard`」：没有 `Child`，用 pid 加 pidfd。
struct AdoptedChild {
    pid: u32,
    /// 收尸以后（或交给 `drop` 里的收尸任务以后）是 `None`。智能体没收尸时
    /// pid 号被它占着，`waitpid(pid)` 和按组发信号都打不到别人。
    pidfd: Option<OwnedFd>,
    exit_callback: Option<ExitCallback>,
    process_group: Option<u32>,
    run_marker: Option<RunMarker>,
}

impl AdoptedChild {
    /// 等智能体退出并收尸。活着时和 `ChildGuard::wait` 一样定期记它的进程树。
    async fn wait(&mut self) -> std::io::Result<ExitStatus> {
        let Some(pidfd) = self.pidfd.as_ref() else {
            return Err(std::io::Error::other("child already handed to the reaper"));
        };
        let exited = watch_pidfd(pidfd)?;
        let mut tick = tokio::time::interval(TREE_SNAPSHOT_INTERVAL);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let status = loop {
            tokio::select! {
                ready = exited.readable() => {
                    let mut ready = ready?;
                    match reap(self.pid)? {
                        Some(status) => break status,
                        None => ready.clear_ready(),
                    }
                }
                _ = tick.tick() => {
                    if let Some(marker) = self.run_marker.as_mut() {
                        kill_tree_snapshot_tick(self.pid, marker).await;
                    }
                }
            }
        };
        drop(exited);
        // 收过尸了，pid 号可以被系统分给别人。
        self.pidfd = None;
        if let Some(pgid) = self.process_group.take() {
            sweep_process_group(pgid);
        }
        if let Some(marker) = self.run_marker.take() {
            marker.sweep();
        }
        if let Some(callback) = self.exit_callback.take() {
            callback();
        }
        Ok(status)
    }
}

impl Drop for AdoptedChild {
    fn drop(&mut self) {
        let Some(pidfd) = self.pidfd.take() else {
            return;
        };
        let pid = self.pid;
        // 和 `ChildGuard::drop` 同样的顺序：先趁智能体还没收尸记下整棵树，
        // 再杀树、给整组发 SIGTERM。
        let run_marker = self
            .run_marker
            .take()
            .map(|marker| marker.with_descendants_of(pid));
        let _ = crate::process_tree::blocking::kill_tree(pid);
        let process_group = self.process_group.take();
        if let Some(pgid) = process_group {
            signal_process_group(pgid, ProcessGroupSignal::Terminate);
        }
        let exit_callback = self.exit_callback.take();
        match tokio::runtime::Handle::try_current() {
            Ok(handle) => {
                handle.spawn(async move {
                    let waited = match process_group {
                        Some(pgid) => {
                            match tokio::time::timeout(
                                PROCESS_GROUP_KILL_GRACE,
                                wait_reaped(pid, &pidfd),
                            )
                            .await
                            {
                                Ok(waited) => waited,
                                Err(_) => {
                                    signal_process_group(pgid, ProcessGroupSignal::Kill);
                                    wait_reaped(pid, &pidfd).await
                                }
                            }
                        }
                        None => wait_reaped(pid, &pidfd).await,
                    };
                    drop(pidfd);
                    if waited.is_ok() {
                        if let Some(pgid) = process_group {
                            sweep_process_group(pgid);
                        }
                        if let Some(marker) = run_marker {
                            marker.sweep();
                        }
                        if let Some(callback) = exit_callback {
                            callback();
                        }
                    }
                });
            }
            Err(_) => {
                // 没有运行时可以收尸：和 `ChildGuard` 一样，按标记找到的现在收掉，
                // 不报一个没看到的退出。
                drop(pidfd);
                if let Some(marker) = run_marker {
                    marker.sweep();
                }
            }
        }
    }
}

/// 把 pidfd 借给 tokio 的 reactor，进程退出时它变成可读。丢掉返回值只从
/// reactor 上摘下来，不关 fd。
fn watch_pidfd(pidfd: &OwnedFd) -> std::io::Result<AsyncFd<BorrowedFd<'_>>> {
    // SAFETY: 借来的 fd 在返回值活着的整段时间里都开着、指着同一个 pidfd
    // （生命周期绑在 `pidfd` 的借用上）。
    Ok(unsafe { AsyncFd::register_with_interest(pidfd.as_fd(), Interest::READABLE)? })
}

fn pidfd_open(pid: u32) -> std::io::Result<OwnedFd> {
    // SAFETY: `pidfd_open` 只收整数参数，成功时返回一个新的、归我们的 fd。
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0) };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: 上面刚拿到、没有别人持有的 fd。
    Ok(unsafe { OwnedFd::from_raw_fd(fd as RawFd) })
}

/// 不阻塞地收一次尸：还没退出返回 `None`。
fn reap(pid: u32) -> std::io::Result<Option<ExitStatus>> {
    loop {
        let mut status = 0;
        // SAFETY: 只收自己的子进程，`status` 是本地变量。
        let waited = unsafe { libc::waitpid(pid as libc::pid_t, &mut status, libc::WNOHANG) };
        if waited == pid as libc::pid_t {
            return Ok(Some(ExitStatus::from_raw(status)));
        }
        if waited == 0 {
            return Ok(None);
        }
        let err = std::io::Error::last_os_error();
        if err.kind() != std::io::ErrorKind::Interrupted {
            return Err(err);
        }
    }
}

/// 等 pidfd 可读（进程退出）再收尸。
async fn wait_reaped(pid: u32, pidfd: &OwnedFd) -> std::io::Result<ExitStatus> {
    let exited = watch_pidfd(pidfd)?;
    loop {
        let mut ready = exited.readable().await?;
        match reap(pid)? {
            Some(status) => return Ok(status),
            None => ready.clear_ready(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::agent_process::{run_markers, AcpAgent};
    use crate::acp::agent_session::AgentSession;
    use agent_client_protocol::schema::v1::{
        ContentBlock, ContentChunk, NewSessionResponse, PromptRequest, SessionId, SessionUpdate,
        StopReason, TextContent,
    };
    use agent_client_protocol::{Agent, Client, ConnectionTo, Dispatch};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const SESSION: &str = "sess-adopt";
    const STEP_TIMEOUT: Duration = Duration::from_secs(30);

    /// 一行一行回 JSON-RPC 的假智能体（sh 加 sed，不依赖别的解释器）。
    /// - `initialize`、`session/new` 照常回；
    /// - `session/prompt` 回一段文字（带上它一共收到过几次 `initialize`）再结束这一轮；
    ///   文字是 `exit` 时往 stderr 写一行、以 7 退出；
    ///   是 `spawn` 时先起两个后台命令（一个留在组里，一个 `setsid` 离组），
    ///   回的文字是它们的 pid。
    const FAKE_AGENT: &str = r#"
inits=0
while IFS= read -r line; do
  id=$(printf '%s\n' "$line" | sed -nE 's/.*"id":("[^"]*"|[0-9]+).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      inits=$((inits+1))
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{},"authMethods":[]}}\n' "$id" ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"sess-adopt"}}\n' "$id" ;;
    *'"method":"session/prompt"'*)
      case "$line" in
        *'"text":"exit"'*) echo "fake agent bye" >&2; exit 7 ;;
        *'"text":"spawn"'*)
          sleep 300 >/dev/null 2>&1 &
          grouped=$!
          detached=$( (setsid nohup sleep 300 >/dev/null 2>&1 & echo $!) )
          text="$grouped $detached" ;;
        *) text="reply inits=$inits" ;;
      esac
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-adopt","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"%s"}}}}\n' "$text"
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\n' "$id" ;;
  esac
done
"#;

    /// 上一代：照产品的 `spawn_process` 起假智能体（自己当组长、带运行标记、
    /// 当收养人），用原始的 JSON 行握手、建会话，然后像 `execve` 那样只留下
    /// pid、三个 fd 和标记：`Child` 不收尸也不杀（`forget`），标记表里的那一条
    /// 摘掉（新程序的标记表是空的）。
    async fn handshaken_agent() -> AdoptedProcess {
        let agent = AcpAgent::from_args(["/bin/sh", "-c", FAKE_AGENT]).unwrap();
        let (mut stdin, mut stdout, stderr, child) = agent.spawn_process().expect("spawn agent");
        let pid = child.id().expect("agent pid");
        // tokio 的 `Child` 被丢掉时会把进程放进它自己的收尸队列，和认领方抢着
        // 收尸；`execve` 以后它本来也不存在了。
        std::mem::forget(child);

        for request in [
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}"#,
            r#"{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/tmp","mcpServers":[]}}"#,
        ] {
            stdin
                .write_all(format!("{request}\n").as_bytes())
                .await
                .unwrap();
            stdin.flush().await.unwrap();
            // 一个字节一个字节地读到换行，不多读：交出去的 fd 里一个字节都不能少。
            let mut reply = Vec::new();
            loop {
                let byte = stdout.read_u8().await.expect("上一代读应答");
                if byte == b'\n' {
                    break;
                }
                reply.push(byte);
            }
            let reply: serde_json::Value = serde_json::from_slice(&reply).unwrap();
            assert!(reply.get("result").is_some(), "握手应答：{reply}");
        }

        let run_marker = run_markers()
            .lock()
            .unwrap()
            .remove(&pid)
            .map(|(marker, _cgroup)| marker);
        assert!(run_marker.is_some(), "测试前提：spawn_process 打了运行标记");
        AdoptedProcess {
            pid,
            stdin: stdin.into_owned_fd().unwrap(),
            stdout: stdout.into_owned_fd().unwrap(),
            stderr: stderr.into_owned_fd().unwrap(),
            run_marker,
            leftover: Vec::new(),
        }
    }

    fn prompt(text: &str) -> PromptRequest {
        PromptRequest::new(
            SessionId::new(SESSION),
            vec![ContentBlock::Text(TextContent::new(text.to_string()))],
        )
    }

    fn dispatch_text(dispatch: Dispatch) -> String {
        let Dispatch::Notification(message) = dispatch else {
            panic!("期望一条通知，收到 {dispatch:?}");
        };
        let notification: agent_client_protocol::schema::v1::SessionNotification =
            serde_json::from_value(message.params().clone()).expect("session/update");
        match notification.update {
            SessionUpdate::AgentMessageChunk(ContentChunk {
                content: ContentBlock::Text(text),
                ..
            }) => text.text,
            other => panic!("期望一段 agent 文字，收到 {other:?}"),
        }
    }

    /// 挂上上一代建好的会话（只在本地挂路由），跑一轮。
    async fn prompt_turn(
        cx: &ConnectionTo<Agent>,
        text: &str,
    ) -> Result<(StopReason, String), agent_client_protocol::Error> {
        let mut session = AgentSession::attach(cx, NewSessionResponse::new(SESSION))?;
        let response = cx.send_request_to(Agent, prompt(text)).block_task().await?;
        let reply = dispatch_text(session.read_update().await?);
        Ok((response.stop_reason, reply))
    }

    fn process_is_running(pid: u32) -> bool {
        match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            Ok(stat) => stat
                .rsplit_once(')')
                .and_then(|(_, rest)| rest.trim_start().chars().next())
                .is_some_and(|state| state != 'Z'),
            Err(_) => false,
        }
    }

    async fn wait_until(what: &str, mut ready: impl FnMut() -> bool) {
        let deadline = tokio::time::Instant::now() + STEP_TIMEOUT;
        while !ready() {
            assert!(tokio::time::Instant::now() < deadline, "等不到：{what}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    fn counter() -> (Arc<AtomicUsize>, impl Fn() + Send + Sync + 'static) {
        let calls = Arc::new(AtomicUsize::new(0));
        let inner = Arc::clone(&calls);
        (calls, move || {
            inner.fetch_add(1, Ordering::SeqCst);
        })
    }

    /// 测试收尾：万一没收干净，用 SIGKILL 收掉，不留在机器上。
    struct HardKillOnDrop(u32);

    impl Drop for HardKillOnDrop {
        fn drop(&mut self) {
            // SAFETY: 只给测试自己起的进程发信号。
            unsafe {
                libc::kill(self.0 as libc::pid_t, libc::SIGKILL);
            }
        }
    }

    /// 认领一个握过手的真子进程：不发 `initialize`，`session/prompt` 照常得到应答，
    /// pid 报给宿主的也是原来那个。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_adopted_agent_answers_a_prompt_without_a_new_handshake() {
        let process = handshaken_agent().await;
        let pid = process.pid;
        let _cleanup = HardKillOnDrop(pid);
        let reported = Arc::new(AtomicUsize::new(0));
        let reported_in = Arc::clone(&reported);
        let adopted = AdoptedAgent::new(process)
            .expect("认领")
            .on_spawn(move |pid| reported_in.store(pid as usize, Ordering::SeqCst));

        let (stop, reply) = tokio::time::timeout(
            STEP_TIMEOUT,
            Client
                .builder()
                .name("adopter")
                .connect_with(adopted, async |cx: ConnectionTo<Agent>| {
                    prompt_turn(&cx, "接着做").await
                }),
        )
        .await
        .expect("认领方按时跑完一轮")
        .expect("认领方跑完一轮");

        assert_eq!(stop, StopReason::EndTurn);
        assert_eq!(
            reply, "reply inits=1",
            "智能体一共只收到上一代的那一次 initialize"
        );
        assert_eq!(reported.load(Ordering::SeqCst), pid as usize);
    }

    /// 智能体自己退出：认领方的连接返回带退出码和 stderr 的错误，`on_exit`
    /// 在收尸以后调一次。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_adopted_agent_exit_reports_the_exit_code() {
        let process = handshaken_agent().await;
        let pid = process.pid;
        let _cleanup = HardKillOnDrop(pid);
        let (exits, on_exit) = counter();
        let adopted = AdoptedAgent::new(process).expect("认领").on_exit(on_exit);

        let result = tokio::time::timeout(
            STEP_TIMEOUT,
            Client.builder().name("adopter").connect_with(
                adopted,
                async |cx: ConnectionTo<Agent>| {
                    // 这一轮跟着连接一起断掉；等传输那一头把退出码报上来。
                    let turn = prompt_turn(&cx, "exit").await;
                    assert!(turn.is_err(), "智能体退出了，这一轮不该有应答");
                    std::future::pending::<Result<(), agent_client_protocol::Error>>().await
                },
            ),
        )
        .await
        .expect("认领方按时发现智能体退出");

        let err = result.expect_err("智能体退出时连接报错").to_string();
        assert!(err.contains("exit status: 7"), "错误里带退出码：{err}");
        assert!(err.contains("fake agent bye"), "错误里带 stderr：{err}");
        assert_eq!(exits.load(Ordering::SeqCst), 1, "收尸以后报一次退出");
        assert!(!process_is_running(pid));
        // 已经收过尸：pid 不再是我们的子进程。
        // SAFETY: 只查自己的子进程，不收尸以外什么都不做。
        let waited =
            unsafe { libc::waitpid(pid as libc::pid_t, std::ptr::null_mut(), libc::WNOHANG) };
        assert_eq!(waited, -1, "智能体已经被认领方收尸");
    }

    /// 断开（连接的 future 结束）时整棵进程树被杀干净：智能体本身、留在组里的
    /// 后台命令、`setsid` 离组的后台命令（按交过来的运行标记找）；收尸以后
    /// 报一次退出。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn disconnecting_an_adopted_agent_kills_its_whole_tree() {
        let process = handshaken_agent().await;
        let pid = process.pid;
        let _cleanup = HardKillOnDrop(pid);
        let (exits, on_exit) = counter();
        let adopted = AdoptedAgent::new(process).expect("认领").on_exit(on_exit);

        let (_, reply) = tokio::time::timeout(
            STEP_TIMEOUT,
            Client
                .builder()
                .name("adopter")
                .connect_with(adopted, async |cx: ConnectionTo<Agent>| {
                    prompt_turn(&cx, "spawn").await
                }),
        )
        .await
        .expect("认领方按时跑完一轮")
        .expect("认领方跑完一轮");
        let commands: Vec<u32> = reply
            .split(' ')
            .map(|pid| pid.parse().expect("后台命令的 pid"))
            .collect();
        assert_eq!(commands.len(), 2, "{reply}");
        let _commands_cleanup: Vec<HardKillOnDrop> =
            commands.iter().copied().map(HardKillOnDrop).collect();
        // SAFETY: 只读进程表。
        let detached_pgid = unsafe { libc::getpgid(commands[1] as libc::pid_t) };
        assert_ne!(
            detached_pgid as u32, pid,
            "测试前提：第二个命令已经离开智能体的进程组"
        );

        wait_until("智能体和它起的命令都结束", || {
            !process_is_running(pid) && commands.iter().all(|c| !process_is_running(*c))
        })
        .await;
        wait_until("收尸以后报退出", || {
            exits.load(Ordering::SeqCst) == 1
        })
        .await;
        assert!(
            run_markers().lock().unwrap().get(&pid).is_none(),
            "收完尾以后标记从表里摘掉"
        );
    }

    /// 认领以后从来没连上（比如后面一步出错）就被丢掉：智能体照样被杀、收尸。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dropping_an_unconnected_adopted_agent_still_kills_and_reaps() {
        let process = handshaken_agent().await;
        let pid = process.pid;
        let _cleanup = HardKillOnDrop(pid);
        let (exits, on_exit) = counter();
        drop(AdoptedAgent::new(process).expect("认领").on_exit(on_exit));

        wait_until("智能体结束", || !process_is_running(pid)).await;
        wait_until("收尸以后报退出", || {
            exits.load(Ordering::SeqCst) == 1
        })
        .await;
    }

    /// 上一代给智能体建的 cgroup（#1598）认领以后接着用：标记表里这一条带着它，
    /// 收尾时整个收掉、目录删掉。codeg 所在的 cgroup 不可写时没有 cgroup，跳过。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_adopted_agent_keeps_its_cgroup() {
        let probe = format!("probe-{}", uuid::Uuid::new_v4());
        match crate::acp::agent_cgroup::AgentCgroup::create_for_agent(&probe) {
            Some((cgroup, _procs)) => cgroup.remove(),
            None => {
                eprintln!("跳过：codeg 所在的 cgroup 不可写，建不了智能体的 cgroup");
                return;
            }
        }
        let process = handshaken_agent().await;
        let pid = process.pid;
        let _cleanup = HardKillOnDrop(pid);
        let adopted = AdoptedAgent::new(process).expect("认领");
        let cgroup = run_markers()
            .lock()
            .unwrap()
            .get(&pid)
            .and_then(|(_, cgroup)| cgroup.clone());
        let cgroup = cgroup.expect("认领以后标记表里带着上一代建的 cgroup");
        assert!(cgroup.contains(pid), "测试前提：智能体在它的 cgroup 里");

        drop(adopted);
        wait_until("智能体结束、cgroup 目录删掉", || {
            !process_is_running(pid) && !cgroup.exists()
        })
        .await;
    }

    /// 已经不在的进程认领不了。
    #[tokio::test]
    async fn adopting_a_missing_process_fails() {
        let (a, b) = std::os::unix::net::UnixStream::pair().unwrap();
        let (c, _d) = std::os::unix::net::UnixStream::pair().unwrap();
        let err = AdoptedAgent::new(AdoptedProcess {
            // 内核默认 pid 上限以外的号，一定不存在。
            pid: 0x7fff_fff0,
            stdin: a.into(),
            stdout: b.into(),
            stderr: c.into(),
            run_marker: None,
            leftover: Vec::new(),
        })
        .expect_err("不存在的进程");
        assert_eq!(err.raw_os_error(), Some(libc::ESRCH));
    }
}
