//! 交出一条连接（#1982 第 3 行）：服务端原地换程序之前，在回合之间把一条 agent 连接
//! 停在一个干净的位置，交出 agent 的 pid、三个管道 fd、读上来还没切成整行的字节和
//! 「连接种子」，不杀进程、不关原来的 fd；交接中止时恢复原样接着跑。
//!
//! 顺序（由 `connection.rs` 的空闲循环按这个顺序做，见 `hand_off_and_park`）：
//! 1. 停读端，往读端插一行屏障（[`BARRIER_METHOD`]）：之后不再交出任何一行、不再从内核读；
//! 2. 屏障被 [`HandoffBarrier`] 处理到，说明前面交出去的行都处理完了，核对
//!    「交出的行数 == 处理过的行数」；空闲循环把会话队列里排着的也处理完；
//! 3. agent 发来、还没应答的请求：权限卡片照停止时的做法取消掉；别的（读写文件这些）
//!    等一小会儿，还没应答的由这里代答一个「已取消」的错误（[`RequestTracker`]）；
//! 4. 拿住写端的锁：正在写的那一行写完才拿得到，拿住以后不会再开始写新的一行；
//! 5. 交出：pid、三个 fd 各 `dup` 一份（原来的不关）、读端停下时缓冲里剩下的字节、种子。
//!
//! 交出以后连接一直停着（读端停、写端锁住），什么都不拆：真的换程序时 `execve`
//! 直接把它连同整个进程换掉；交接中止（[`HandoffTicket`] 被丢掉）时放开写端、叫醒读端，
//! 接着跑，一行不丢。
//!
//! 第 1 阶段只在 Linux 的 `codeg-server` 上用（`spawn_agent_connection` 只在那里给连接
//! 配 [`HandoffSlot`]），别的平台和桌面版的连接没有它，交出时直接报「不支持」。

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agent_client_protocol::{ConnectionTo, Dispatch, HandleDispatchFrom, Handled, Role};
use serde::{Deserialize, Serialize};

use super::error::AcpError;
use super::handoff_lines::HandoffControl;
pub(crate) use super::handoff_lines::BARRIER_METHOD;
use super::session_state::LiveSessionSnapshot;
use crate::models::agent::AgentType;

/// 屏障最多等多久：读端停下、屏障被处理到。正常是几毫秒；协议库的分发卡住了才会到点。
pub(crate) const BARRIER_TIMEOUT: Duration = Duration::from_secs(10);

/// agent 发来的请求（读写文件这些）最多等多久让原来的处理自己应答，到点还没应答的代答取消。
pub(crate) const PENDING_REQUEST_GRACE: Duration = Duration::from_secs(1);

/// 代答还没应答的请求时用的错误码：ACP 的「请求已取消」。
const REQUEST_CANCELLED: i64 = -32800;

/// 代答的错误说明。
const CANCELLED_MESSAGE: &str = "codeg server is handing this connection over; request cancelled";

/// 写端：协议库发出去的每一行和交出连接时代答的那几行都从这里写，一次写一整行，
/// 写的时候拿着锁。交出连接时拿住这把锁，就不会有写了一半的行、也不会再开始写新的。
pub(crate) type SharedWriter =
    Arc<tokio::sync::Mutex<Pin<Box<dyn futures::AsyncWrite + Send + 'static>>>>;

/// 读端的控制柄，抹掉了读端的具体类型。
pub(crate) trait LinesHandoff: Send + Sync {
    fn begin_handoff(&self);
    fn resume(&self);
    fn emitted(&self) -> usize;
    fn parked_leftover(&self) -> Option<Vec<u8>>;
}

impl<R: Send> LinesHandoff for HandoffControl<R> {
    fn begin_handoff(&self) {
        HandoffControl::begin_handoff(self)
    }

    fn resume(&self) {
        HandoffControl::resume(self)
    }

    fn emitted(&self) -> usize {
        HandoffControl::emitted(self)
    }

    fn parked_leftover(&self) -> Option<Vec<u8>> {
        HandoffControl::parked_leftover(self)
    }
}

/// 只看一行 JSON-RPC 的 `method` 和 `id`，别的字段跳过不建。
#[derive(Deserialize)]
struct Probe<'a> {
    #[serde(default, borrow)]
    method: Option<Cow<'a, str>>,
    #[serde(default)]
    id: Option<serde_json::Value>,
}

fn probe(line: &str) -> Option<Probe<'_>> {
    serde_json::from_str(line).ok()
}

/// 记着 agent 发来、还没应答的请求。
///
/// 在行这一层看：agent 发来的带 `method` 和 `id` 的是请求，记下；我们写出去的不带
/// `method`、带 `id` 的是应答，划掉。交出连接时还没划掉的，代答一个「已取消」的错误；
/// 之后（交接中止、接着跑）原来的处理再应答同一个号，那一行不写出去，agent 不会收到
/// 同一个请求的两个应答。批量消息（JSON 数组）不认，当没看见。
#[derive(Default)]
pub(crate) struct RequestTracker {
    inner: Mutex<TrackerInner>,
}

#[derive(Default)]
struct TrackerInner {
    /// 请求号（JSON 写法）→ 方法名。
    pending: HashMap<String, String>,
    /// 交出连接时代答过的请求号。
    answered: HashSet<String>,
}

impl RequestTracker {
    fn lock(&self) -> std::sync::MutexGuard<'_, TrackerInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// agent 发来的一行。
    pub(crate) fn incoming(&self, line: &str) {
        // 先粗筛：请求一定同时带这两个键。
        if !line.contains("\"method\"") || !line.contains("\"id\"") {
            return;
        }
        let Some(Probe {
            method: Some(method),
            id: Some(id),
        }) = probe(line)
        else {
            return;
        };
        if id.is_null() {
            return;
        }
        let key = id.to_string();
        let mut inner = self.lock();
        // agent 重新用了一个代答过的号：那是一个新请求，之后同号的应答要照写。
        inner.answered.remove(&key);
        inner.pending.insert(key, method.into_owned());
    }

    /// 要写给 agent 的一行。返回 `false` 时这一行不写：它是交出连接时已经代答过的
    /// 请求的应答。
    pub(crate) fn outgoing(&self, line: &str) -> bool {
        let mut inner = self.lock();
        if inner.pending.is_empty() && inner.answered.is_empty() {
            return true;
        }
        let Some(Probe {
            method: None,
            id: Some(id),
        }) = probe(line)
        else {
            return true;
        };
        let key = id.to_string();
        if inner.answered.remove(&key) {
            return false;
        }
        inner.pending.remove(&key);
        true
    }

    /// 还没应答的请求：请求号（JSON 写法）和方法名。
    pub(crate) fn pending(&self) -> Vec<(String, String)> {
        let mut pending: Vec<(String, String)> = self
            .lock()
            .pending
            .iter()
            .map(|(id, method)| (id.clone(), method.clone()))
            .collect();
        pending.sort();
        pending
    }

    /// 把还没应答的请求全部记成代答过，返回要写给 agent 的那几行（每行不带换行）
    /// 和这些请求的方法名。
    pub(crate) fn cancel_all(&self) -> (Vec<String>, Vec<String>) {
        let mut inner = self.lock();
        let pending = std::mem::take(&mut inner.pending);
        let mut entries: Vec<(String, String)> = pending.into_iter().collect();
        entries.sort();
        let mut lines = Vec::with_capacity(entries.len());
        let mut methods = Vec::with_capacity(entries.len());
        for (id, method) in entries {
            lines.push(cancelled_response(&id));
            inner.answered.insert(id);
            methods.push(method);
        }
        (lines, methods)
    }
}

/// 代答「已取消」的那一行。`id` 已经是 JSON 写法。
fn cancelled_response(id: &str) -> String {
    serde_json::json!({
        "jsonrpc": "2.0",
        "id": serde_json::from_str::<serde_json::Value>(id).unwrap_or(serde_json::Value::Null),
        "error": { "code": REQUEST_CANCELLED, "message": CANCELLED_MESSAGE },
    })
    .to_string()
}

/// 智能体三个管道在本进程里的 fd 号（只在连接活着时有效）。
#[cfg(unix)]
#[derive(Debug, Clone, Copy)]
pub(crate) struct StdioFds {
    pub(crate) stdin: std::os::fd::RawFd,
    pub(crate) stdout: std::os::fd::RawFd,
    pub(crate) stderr: std::os::fd::RawFd,
}

/// 别的平台交不出 fd。
#[cfg(not(unix))]
#[derive(Debug, Clone, Copy)]
pub(crate) struct StdioFds;

/// 原件不归连接自己拿着的那几个 fd 各留的一份，登记摘掉之前一直开着。
///
/// stderr 的原件交给了后台读它的任务：agent 关了自己的 stderr，那个任务读到头就结束、
/// 把原件关掉，fd 号随后可能被别的文件重新用上。[`StdioFds::stderr`] 记的是这里留的那一份。
#[cfg(unix)]
pub(crate) type KeepOpen = Option<std::os::fd::OwnedFd>;
#[cfg(not(unix))]
pub(crate) type KeepOpen = ();

/// 传输层连上时记下三个管道：stdin、stdout 的原件连接自己拿着、活到登记摘掉，记 fd 号就行；
/// stderr 另 `dup` 一份留着（见 [`KeepOpen`]）。
#[cfg(unix)]
pub(crate) fn stdio_fds(
    stdin: &impl std::os::fd::AsRawFd,
    stdout: &impl std::os::fd::AsRawFd,
    stderr: &impl std::os::fd::AsFd,
) -> std::io::Result<(StdioFds, KeepOpen)> {
    use std::os::fd::AsRawFd;
    let stderr = stderr.as_fd().try_clone_to_owned()?;
    Ok((
        StdioFds {
            stdin: stdin.as_raw_fd(),
            stdout: stdout.as_raw_fd(),
            stderr: stderr.as_raw_fd(),
        },
        Some(stderr),
    ))
}

/// 传输层（`AcpAgent`、认领回来的 `AdoptedAgent`）连上以后登记进来的东西。
pub(crate) struct TransportHandoff {
    pub(crate) pid: u32,
    #[cfg_attr(not(unix), allow(dead_code))]
    pub(crate) fds: StdioFds,
    pub(crate) lines: Box<dyn LinesHandoff>,
    pub(crate) writer: SharedWriter,
    pub(crate) requests: Arc<RequestTracker>,
    /// 只是让它开着，见 [`KeepOpen`]。
    #[allow(dead_code)]
    pub(crate) keep_open: KeepOpen,
}

impl std::fmt::Debug for TransportHandoff {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TransportHandoff")
            .field("pid", &self.pid)
            .field("fds", &self.fds)
            .finish_non_exhaustive()
    }
}

/// 一条连接交出时要用的东西，连接建起来时由 `spawn_agent_connection` 配好，
/// 放在 `SessionState::handoff`；传输层连上以后把自己登记进来，握手完了记下握手结果。
#[derive(Clone, Default)]
pub struct HandoffSlot {
    inner: Arc<SlotInner>,
}

#[derive(Default)]
struct SlotInner {
    transport: Mutex<Option<Arc<TransportHandoff>>>,
    initialize: Mutex<Option<serde_json::Value>>,
    /// agent 的临时目录名（`scratch_dir`），进交接清单。
    scratch_dir: Mutex<Option<String>>,
    /// 屏障被处理到时，它带的「停下时交出去的行数」。
    barrier: Mutex<Option<usize>>,
    barrier_notify: tokio::sync::Notify,
}

impl std::fmt::Debug for HandoffSlot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HandoffSlot")
            .field("registered", &self.transport().is_some())
            .finish_non_exhaustive()
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl HandoffSlot {
    /// 传输层连上时登记。返回的登记在传输层结束（连接断开、agent 退出）时被丢掉，
    /// 同时把登记摘掉，fd 号不会在关掉以后还被拿来用。
    pub(crate) fn register(&self, transport: TransportHandoff) -> Registration {
        let transport = Arc::new(transport);
        *lock(&self.inner.transport) = Some(Arc::clone(&transport));
        Registration {
            slot: self.clone(),
            transport,
        }
    }

    pub(crate) fn transport(&self) -> Option<Arc<TransportHandoff>> {
        lock(&self.inner.transport).clone()
    }

    /// 握手的结果（`initialize` 的应答），进连接种子。
    pub(crate) fn set_initialize(&self, initialize: Option<serde_json::Value>) {
        *lock(&self.inner.initialize) = initialize;
    }

    pub(crate) fn initialize(&self) -> Option<serde_json::Value> {
        lock(&self.inner.initialize).clone()
    }

    /// 起 agent 时建的临时目录名，交接编排写进清单（#1982 第 6 行）。
    pub(crate) fn set_scratch_dir(&self, name: Option<String>) {
        *lock(&self.inner.scratch_dir) = name;
    }

    pub(crate) fn scratch_dir(&self) -> Option<String> {
        lock(&self.inner.scratch_dir).clone()
    }

    fn mark_barrier(&self, emitted: usize) {
        *lock(&self.inner.barrier) = Some(emitted);
        self.inner.barrier_notify.notify_one();
    }

    fn clear_barrier(&self) {
        *lock(&self.inner.barrier) = None;
    }

    /// 等屏障被处理到，返回它带的行数。
    async fn barrier(&self) -> usize {
        loop {
            if let Some(emitted) = *lock(&self.inner.barrier) {
                return emitted;
            }
            self.inner.barrier_notify.notified().await;
        }
    }
}

/// 见 [`HandoffSlot::register`]。
pub(crate) struct Registration {
    slot: HandoffSlot,
    transport: Arc<TransportHandoff>,
}

impl Drop for Registration {
    fn drop(&mut self) {
        let mut current = lock(&self.slot.inner.transport);
        if current
            .as_ref()
            .is_some_and(|t| Arc::ptr_eq(t, &self.transport))
        {
            *current = None;
        }
    }
}

/// 认领 [`BARRIER_METHOD`]：读端停下时插进来的那一行。协议库按顺序一条一条分发，
/// 轮到它时，前面交出去的行都已经处理完了。
pub(crate) struct HandoffBarrier(pub(crate) Option<HandoffSlot>);

impl<Counterpart: Role> HandleDispatchFrom<Counterpart> for HandoffBarrier {
    async fn handle_dispatch_from(
        &mut self,
        message: Dispatch,
        _connection: ConnectionTo<Counterpart>,
    ) -> Result<Handled<Dispatch>, agent_client_protocol::Error> {
        match message {
            Dispatch::Notification(notification) if notification.method() == BARRIER_METHOD => {
                let emitted = notification
                    .params()
                    .get("emitted")
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or_default();
                if let Some(slot) = self.0.as_ref() {
                    slot.mark_barrier(usize::try_from(emitted).unwrap_or(usize::MAX));
                }
                Ok(Handled::Yes)
            }
            message => Ok(Handled::No {
                message,
                retry: false,
            }),
        }
    }

    fn describe_chain(&self) -> impl std::fmt::Debug {
        "HandoffBarrier"
    }
}

/// 连接种子：认领方（#1982 第 4 行）不再握手，靠它把连接接着跑下去。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectionSeed {
    pub connection_id: String,
    pub agent_type: AgentType,
    pub working_dir: Option<String>,
    pub owner_window_label: String,
    /// 正在用的 ACP 会话 id。
    pub session_id: String,
    /// `initialize` 的应答（能力、认证方式、agent 信息）。
    pub initialize: Option<serde_json::Value>,
    /// 委派用的令牌（`codeg-mcp` 拿着它来调工具）。
    pub delegation_token: Option<String>,
    /// 交出那一刻的会话状态：事件序号、后台任务、模式、配置项、模型、用量都在里面。
    pub snapshot: LiveSessionSnapshot,
    /// 建会话时发给 agent 的 MCP 服务器列表。认领以后不再建会话，fork 还要照着这份发。
    #[serde(default)]
    pub mcp_servers: Vec<agent_client_protocol::schema::v1::McpServer>,
    /// 下面几项不在快照里、认领后又要和交出前一样（见 `SessionState` 同名字段）。
    #[serde(default)]
    pub delegation_enabled: bool,
    #[serde(default)]
    pub result_tool_available: bool,
    /// 后台任务保活的计时：不带过去的话，认领回来的连接会被空闲清扫当成没有后台任务。
    #[serde(default)]
    pub background_activity_at: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default)]
    pub async_task_activity_at: Option<chrono::DateTime<chrono::Utc>>,
}

/// 交出来的一条连接。
#[derive(Debug)]
pub struct HandedOverConnection {
    pub pid: u32,
    /// 写给 agent 的那一端，原来那个 fd 的一份 `dup`（带 close-on-exec）。
    #[cfg(unix)]
    pub stdin: std::os::fd::OwnedFd,
    #[cfg(unix)]
    pub stdout: std::os::fd::OwnedFd,
    #[cfg(unix)]
    pub stderr: std::os::fd::OwnedFd,
    /// 已经从 stdout 读上来、还没切成整行交出去的字节，接在 stdout 前面读。
    pub leftover: Vec<u8>,
    /// 起 agent 时打的运行标记（`CODEG_AGENT_RUN`）。
    pub run_marker: Option<String>,
    /// 交出去、也处理完了的行数。
    pub lines_processed: usize,
    /// 交出时代答「已取消」的 agent 请求的方法名。
    pub cancelled_requests: Vec<String>,
    pub seed: ConnectionSeed,
}

/// 一次交出的结果。拿着它，连接就一直停着；丢掉（或 [`HandoffTicket::abort`]）就是
/// 交接中止：连接放开写端、叫醒读端，接着跑。真的换程序时 `execve` 不跑析构，它也就
/// 不会被丢掉。
#[derive(Debug)]
pub struct HandoffTicket {
    pub connection: HandedOverConnection,
    resume: Option<tokio::sync::oneshot::Sender<()>>,
}

impl HandoffTicket {
    pub(crate) fn new(
        connection: HandedOverConnection,
        resume: tokio::sync::oneshot::Sender<()>,
    ) -> Self {
        Self {
            connection,
            resume: Some(resume),
        }
    }

    /// 交接中止：连接接着跑。和丢掉一样，写出来好读。
    pub fn abort(self) {}
}

impl Drop for HandoffTicket {
    fn drop(&mut self) {
        if let Some(resume) = self.resume.take() {
            let _ = resume.send(());
        }
    }
}

/// 第一步：停读端、插屏障。连接没配 [`HandoffSlot`]（不是 Linux 的 `codeg-server`）
/// 或者传输层没登记（agent 已经不在了）时返回错误，什么都不动。
pub(crate) fn begin(slot: Option<&HandoffSlot>) -> Result<Arc<TransportHandoff>, AcpError> {
    let slot = slot.ok_or_else(|| {
        AcpError::PlatformNotSupported("connection handoff is not available here".into())
    })?;
    let transport = slot.transport().ok_or_else(|| {
        AcpError::protocol("connection handoff: the agent transport is not running".to_string())
    })?;
    slot.clear_barrier();
    transport.lines.begin_handoff();
    Ok(transport)
}

/// 第二步：等屏障被处理到，核对交出的行数和处理过的行数。
pub(crate) async fn wait_barrier(
    slot: &HandoffSlot,
    transport: &TransportHandoff,
) -> Result<usize, AcpError> {
    let processed = tokio::time::timeout(BARRIER_TIMEOUT, slot.barrier())
        .await
        .map_err(|_| {
            AcpError::protocol("connection handoff: the reader did not drain in time".to_string())
        })?;
    let emitted = transport.lines.emitted();
    if processed != emitted {
        return Err(AcpError::protocol(format!(
            "connection handoff: {emitted} lines handed out but {processed} processed"
        )));
    }
    Ok(processed)
}

/// 读端停下以后缓冲里剩下的字节。屏障处理到以后读端马上就会停下，这里最多等
/// [`BARRIER_TIMEOUT`]。
pub(crate) async fn parked_leftover(transport: &TransportHandoff) -> Result<Vec<u8>, AcpError> {
    let deadline = tokio::time::Instant::now() + BARRIER_TIMEOUT;
    loop {
        if let Some(leftover) = transport.lines.parked_leftover() {
            return Ok(leftover);
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(AcpError::protocol(
                "connection handoff: the reader did not park in time".to_string(),
            ));
        }
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
}

/// 第三、四步：等 agent 的请求被原来的处理应答（最多 `grace`），拿住写端的锁，
/// 还没应答的代答「已取消」。返回拿住的锁和代答的方法名。
pub(crate) async fn quiesce_writer(
    transport: &TransportHandoff,
    grace: Duration,
) -> Result<
    (
        tokio::sync::OwnedMutexGuard<Pin<Box<dyn futures::AsyncWrite + Send + 'static>>>,
        Vec<String>,
    ),
    AcpError,
> {
    use futures::AsyncWriteExt;

    let deadline = tokio::time::Instant::now() + grace;
    while !transport.requests.pending().is_empty() && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // 正在写的那一行写完才拿得到；拿住以后不会再开始写新的一行。
    let mut writer = Arc::clone(&transport.writer).lock_owned().await;
    let (lines, methods) = transport.requests.cancel_all();
    for line in lines {
        let mut bytes = line.into_bytes();
        bytes.push(b'\n');
        writer
            .write_all(&bytes)
            .await
            .map_err(|e| AcpError::protocol(format!("connection handoff: {e}")))?;
    }
    writer
        .flush()
        .await
        .map_err(|e| AcpError::protocol(format!("connection handoff: {e}")))?;
    Ok((writer, methods))
}

/// 交接中止：叫醒读端、清掉屏障。写端的锁由调用方丢掉。
pub(crate) fn resume(slot: &HandoffSlot, transport: &TransportHandoff) {
    slot.clear_barrier();
    transport.lines.resume();
}

/// 三个管道各 `dup` 一份（带 close-on-exec），原来的不动。
#[cfg(unix)]
pub(crate) fn dup_stdio(
    fds: StdioFds,
) -> std::io::Result<(
    std::os::fd::OwnedFd,
    std::os::fd::OwnedFd,
    std::os::fd::OwnedFd,
)> {
    use std::os::fd::BorrowedFd;
    // SAFETY: 登记还在（调用方拿着 `TransportHandoff`、连接停着没拆），这三个 fd
    // 在这段时间里都开着、还是 agent 的那三个管道：stdin、stdout 的原件连接拿着，
    // stderr 是 `TransportHandoff::keep_open` 里留的那一份。
    let dup = |fd| unsafe { BorrowedFd::borrow_raw(fd) }.try_clone_to_owned();
    Ok((dup(fds.stdin)?, dup(fds.stdout)?, dup(fds.stderr)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_requests_are_tracked_until_answered() {
        let tracker = RequestTracker::default();
        // 通知（没有 id）和我们自己的请求的应答（没有 method）不算。
        tracker.incoming(r#"{"jsonrpc":"2.0","method":"session/update","params":{}}"#);
        tracker.incoming(r#"{"jsonrpc":"2.0","id":"ours-1","result":{}}"#);
        tracker.incoming(r#"{"jsonrpc":"2.0","id":7,"method":"fs/read_text_file","params":{}}"#);
        tracker.incoming(
            r#"{"jsonrpc":"2.0","id":"p-1","method":"session/request_permission","params":{}}"#,
        );
        assert_eq!(
            tracker.pending(),
            vec![
                (
                    "\"p-1\"".to_string(),
                    "session/request_permission".to_string()
                ),
                ("7".to_string(), "fs/read_text_file".to_string()),
            ]
        );
        // 我们发出去的请求不划掉任何东西。
        assert!(
            tracker.outgoing(r#"{"jsonrpc":"2.0","id":7,"method":"session/prompt","params":{}}"#)
        );
        assert_eq!(tracker.pending().len(), 2);
        assert!(tracker.outgoing(r#"{"jsonrpc":"2.0","id":7,"result":{"content":""}}"#));
        assert_eq!(
            tracker.pending(),
            vec![(
                "\"p-1\"".to_string(),
                "session/request_permission".to_string()
            )]
        );
    }

    #[test]
    fn cancelled_requests_are_answered_once() {
        let tracker = RequestTracker::default();
        tracker
            .incoming(r#"{"jsonrpc":"2.0","id":"r-1","method":"fs/write_text_file","params":{}}"#);
        let (lines, methods) = tracker.cancel_all();
        assert_eq!(methods, vec!["fs/write_text_file".to_string()]);
        assert_eq!(lines.len(), 1);
        let answer: serde_json::Value = serde_json::from_str(&lines[0]).unwrap();
        assert_eq!(answer["id"], "r-1");
        assert_eq!(answer["error"]["code"], REQUEST_CANCELLED);
        assert!(tracker.pending().is_empty());
        // 原来的处理后来又应答同一个号：不写出去；再后来同号的应答照写。
        assert!(!tracker.outgoing(r#"{"jsonrpc":"2.0","id":"r-1","result":null}"#));
        assert!(tracker.outgoing(r#"{"jsonrpc":"2.0","id":"r-1","result":null}"#));
    }

    /// 代答过的号被 agent 拿来发一个新请求（交接中止、接着跑以后）：新请求的应答照写。
    #[test]
    fn a_reused_request_id_is_answered_normally() {
        let tracker = RequestTracker::default();
        tracker.incoming(r#"{"jsonrpc":"2.0","id":3,"method":"fs/read_text_file","params":{}}"#);
        let _ = tracker.cancel_all();
        tracker.incoming(r#"{"jsonrpc":"2.0","id":3,"method":"fs/read_text_file","params":{}}"#);
        assert!(
            tracker.outgoing(r#"{"jsonrpc":"2.0","id":3,"result":{"content":""}}"#),
            "新请求的应答要写出去"
        );
        assert!(tracker.pending().is_empty());
    }
}
