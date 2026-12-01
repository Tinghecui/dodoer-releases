//! 技术验证（#1981）：服务端原地换程序（`execve`，pid 不变）时，新程序能不能接上一条
//! 已经握过手、正在用的 ACP 连接，而不用重新 `initialize`。
//!
//! 只有测试，不改产品行为。结论写在 `.cowork/journal/2026-12-01-handoff-spike.md`。
//!
//! 「一代」= 一个 `Client.builder().connect_with(…)`。换代时上一代的 future 直接被丢掉
//! （`abort`），不走任何收尾，和 `execve` 一样：进程里的东西全没了，只有 fd 还在。
//! 两代之间共用的只有 socket 的那一端；每一代拿的是 `dup` 出来的 fd，丢掉一代只关它
//! 自己那份 fd，流本身不关。
//!
//! 假 agent 不用协议库，直接在 std 线程里读写一行一行的 JSON，这样它收到了什么、
//! 什么时候回，测试都看得见、控制得住。

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream as StdUnixStream;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use agent_client_protocol::schema::v1::{
    ContentBlock, ContentChunk, InitializeRequest, NewSessionRequest, NewSessionResponse,
    PromptRequest, ReadTextFileRequest, ReadTextFileResponse, SessionId, SessionNotification,
    SessionUpdate, StopReason, TextContent,
};
use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::{
    on_receive_notification, on_receive_request, Agent, ByteStreams, Client, ConnectionTo,
    Dispatch, Lines, Responder,
};
use futures::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use serde_json::{json, Value};
use tokio_util::compat::{Compat, TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};

use crate::acp::agent_session::AgentSession;

const SESSION: &str = "sess-handoff";
const STEP_TIMEOUT: Duration = Duration::from_secs(30);

// ───────────────────────────── 传输：可交接的读端、不关流的写端 ─────────────────────────────

/// 写端包一层：`close` 只 flush，不 `shutdown`。
///
/// 协议库的 `ByteStreams` 在连接正常结束时会 `close` 写端，落到 socket 上就是
/// `shutdown(SHUT_WR)`，那是作用在整条流上的（不是只关这一个 fd），下一代就再也写不
/// 进去了。交接用的写端必须不往下传 close。
struct NoShutdown<W>(W);

impl<W: AsyncWrite + Unpin> AsyncWrite for NoShutdown<W> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.0).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.0).poll_flush(cx)
    }

    fn poll_close(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.0).poll_flush(cx)
    }
}

/// 交接时留给下一代的东西：读端本身，加上已经从内核读上来、还没切成整行交出去的字节。
struct Handover<R> {
    reader: R,
    leftover: Vec<u8>,
}

type HandoverSlot<R> = Arc<Mutex<Option<Handover<R>>>>;

/// 自己切行的读端，用来回答完成标准第 3 条「停在整行位置、把还没读的留给下一代」。
///
/// 协议库自带的 `ByteStreams` 用 `futures::io::BufReader::lines()`：8 KiB 缓冲加上
/// 拼了一半的行都在它自己的结构里，连接一丢就跟着丢了。这里把这两样都放在自己手里：
/// - `pause` 置位以后不再交出任何一行（停在整行处），也不再从内核读；
/// - 被丢掉（`Drop`）时把读端和缓冲里剩下的字节一起放进 `slot`，下一代用
///   `Cursor(leftover).chain(reader)` 接着读。
///
/// 真的 `execve` 时，`leftover` 要跨过 exec（例如写进一个不带 close-on-exec 的
/// memfd 或者交接文件，新程序读回来接在前面）；进程内的测试里直接从 `slot` 拿。
struct HandoffLines<R> {
    reader: Option<R>,
    buf: Vec<u8>,
    pause: Arc<AtomicBool>,
    emitted: Arc<AtomicUsize>,
    slot: HandoverSlot<R>,
}

impl<R: AsyncRead + Unpin> futures::Stream for HandoffLines<R> {
    type Item = std::io::Result<String>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        loop {
            if this.pause.load(Ordering::Acquire) {
                // 不登记唤醒：停下来的这一代接下来只会被丢掉。
                return Poll::Pending;
            }
            if let Some(pos) = this.buf.iter().position(|b| *b == b'\n') {
                let mut line: Vec<u8> = this.buf.drain(..=pos).collect();
                line.pop();
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                this.emitted.fetch_add(1, Ordering::AcqRel);
                return Poll::Ready(Some(
                    String::from_utf8(line)
                        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err)),
                ));
            }
            let Some(reader) = this.reader.as_mut() else {
                return Poll::Ready(None);
            };
            let mut chunk = [0u8; 8192];
            match Pin::new(reader).poll_read(cx, &mut chunk) {
                Poll::Ready(Ok(0)) => return Poll::Ready(None),
                Poll::Ready(Ok(n)) => this.buf.extend_from_slice(&chunk[..n]),
                Poll::Ready(Err(err)) => return Poll::Ready(Some(Err(err))),
                Poll::Pending => return Poll::Pending,
            }
        }
    }
}

impl<R> Drop for HandoffLines<R> {
    fn drop(&mut self) {
        if let Some(reader) = self.reader.take() {
            let leftover = std::mem::take(&mut self.buf);
            *self.slot.lock().unwrap() = Some(Handover { reader, leftover });
        }
    }
}

type TokioCompat = Compat<tokio::net::UnixStream>;

/// 客户端那一端 socket 的一份 `dup`，交给 tokio。丢掉它只关这份 fd。
fn dup_for_tokio(sock: &StdUnixStream) -> tokio::net::UnixStream {
    let fd = sock.try_clone().expect("dup client socket");
    fd.set_nonblocking(true).expect("nonblocking");
    tokio::net::UnixStream::from_std(fd).expect("register with tokio")
}

/// 和 `AcpAgent` 一样的写法：每行补换行、写完 flush。`unfold` 的 sink 被 close 时
/// 不会去 close 底下的写端。
fn line_sink(
    sock: &StdUnixStream,
) -> impl futures::Sink<String, Error = std::io::Error> + Send + 'static {
    futures::sink::unfold(
        NoShutdown(dup_for_tokio(sock).compat_write()),
        async move |mut writer, line: String| {
            let mut bytes = line.into_bytes();
            bytes.push(b'\n');
            writer.write_all(&bytes).await?;
            writer.flush().await?;
            Ok::<_, std::io::Error>(writer)
        },
    )
}

struct FirstGenTransport {
    pause: Arc<AtomicBool>,
    emitted: Arc<AtomicUsize>,
    slot: HandoverSlot<TokioCompat>,
}

impl FirstGenTransport {
    fn new() -> Self {
        Self {
            pause: Arc::new(AtomicBool::new(false)),
            emitted: Arc::new(AtomicUsize::new(0)),
            slot: Arc::new(Mutex::new(None)),
        }
    }

    /// 第一代的传输：自己切行的读端 + 不关流的写端。
    fn lines(
        &self,
        sock: &StdUnixStream,
    ) -> Lines<
        impl futures::Sink<String, Error = std::io::Error> + Send + 'static,
        HandoffLines<TokioCompat>,
    > {
        Lines::new(
            line_sink(sock),
            HandoffLines {
                reader: Some(dup_for_tokio(sock).compat()),
                buf: Vec::new(),
                pause: Arc::clone(&self.pause),
                emitted: Arc::clone(&self.emitted),
                slot: Arc::clone(&self.slot),
            },
        )
    }

    fn take_handover(&self) -> Handover<TokioCompat> {
        self.slot
            .lock()
            .unwrap()
            .take()
            .expect("第一代被丢掉时应该把读端交出来")
    }
}

/// 第二代的传输：协议库原样的 `ByteStreams`，读端前面接上上一代没切完的字节。
fn second_gen_transport(
    sock: &StdUnixStream,
    handover: Handover<TokioCompat>,
) -> ByteStreams<NoShutdown<TokioCompat>, impl AsyncRead + Send + 'static> {
    let Handover { reader, leftover } = handover;
    ByteStreams::new(
        NoShutdown(dup_for_tokio(sock).compat_write()),
        futures::io::Cursor::new(leftover).chain(reader),
    )
}

/// 丢掉一代：和 `execve` 一样不收尾，future 直接没了。
async fn drop_generation<T>(generation: tokio::task::JoinHandle<T>) {
    generation.abort();
    let joined = generation.await;
    assert!(
        joined.as_ref().err().is_some_and(|err| err.is_cancelled()),
        "上一代应该是被丢掉的，而不是自己结束的"
    );
}

async fn wait_until(what: &str, mut ready: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + STEP_TIMEOUT;
    while !ready() {
        assert!(tokio::time::Instant::now() < deadline, "等不到：{what}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

// ───────────────────────────── 假 agent ─────────────────────────────

#[derive(Default)]
struct AgentLog {
    /// 收到的每个请求的方法名，按顺序。
    methods: Vec<String>,
    /// 收到的每个 `session/prompt` 的请求号。
    prompt_ids: Vec<Value>,
    /// 客户端对 agent 发出的请求的应答。
    responses: Vec<Value>,
    /// 压着没回的那个 `session/prompt` 的请求号。
    held_prompt: Option<Value>,
}

/// 一行一行读写 JSON-RPC 的假 agent，跑在 std 线程里。
#[derive(Clone)]
struct ScriptedAgent {
    writer: Arc<Mutex<StdUnixStream>>,
    log: Arc<Mutex<AgentLog>>,
    hold_first_prompt: bool,
}

impl ScriptedAgent {
    fn spawn(sock: StdUnixStream, hold_first_prompt: bool) -> Self {
        let agent = Self {
            writer: Arc::new(Mutex::new(sock.try_clone().expect("dup agent socket"))),
            log: Arc::new(Mutex::new(AgentLog::default())),
            hold_first_prompt,
        };
        let me = agent.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(sock).lines() {
                let Ok(line) = line else { break };
                let msg: Value =
                    serde_json::from_str(&line).expect("客户端写出的每一行都是完整的 JSON");
                me.handle(msg);
            }
        });
        agent
    }

    fn write(&self, msg: Value) {
        let mut line = serde_json::to_vec(&msg).unwrap();
        line.push(b'\n');
        self.writer.lock().unwrap().write_all(&line).unwrap();
    }

    fn handle(&self, msg: Value) {
        let Some(method) = msg.get("method").and_then(Value::as_str) else {
            // 客户端对我们发出的请求的应答。
            self.log.lock().unwrap().responses.push(msg);
            return;
        };
        let id = msg.get("id").cloned();
        {
            let mut log = self.log.lock().unwrap();
            log.methods.push(method.to_string());
            if method == "session/prompt" {
                log.prompt_ids.push(id.clone().unwrap_or(Value::Null));
            }
        }
        let Some(id) = id else { return };
        match method {
            "initialize" => self.write(json!({
                "jsonrpc": "2.0", "id": id,
                "result": { "protocolVersion": 1, "agentCapabilities": {}, "authMethods": [] },
            })),
            "session/new" => self.write(json!({
                "jsonrpc": "2.0", "id": id, "result": { "sessionId": SESSION },
            })),
            "session/prompt" => {
                let mut log = self.log.lock().unwrap();
                if self.hold_first_prompt && log.prompt_ids.len() == 1 {
                    log.held_prompt = Some(id);
                    return;
                }
                drop(log);
                let text = msg["params"]["prompt"][0]["text"]
                    .as_str()
                    .unwrap_or_default();
                self.write(update_line(&format!("reply:{text}")));
                self.write(json!({
                    "jsonrpc": "2.0", "id": id, "result": { "stopReason": "end_turn" },
                }));
            }
            other => self.write(json!({
                "jsonrpc": "2.0", "id": id,
                "error": { "code": -32601, "message": format!("not found: {other}") },
            })),
        }
    }

    /// 把压着的那个 `session/prompt` 回掉（这时候发它的那一代已经没了）。
    fn release_held_prompt(&self) -> Value {
        let id = self
            .log
            .lock()
            .unwrap()
            .held_prompt
            .take()
            .expect("有一个压着的 prompt");
        self.write(json!({
            "jsonrpc": "2.0", "id": id.clone(), "result": { "stopReason": "end_turn" },
        }));
        id
    }

    /// agent 主动发一个读文件请求。
    fn request_read_file(&self, id: u64) {
        self.write(json!({
            "jsonrpc": "2.0", "id": id, "method": "fs/read_text_file",
            "params": { "sessionId": SESSION, "path": "/tmp/handoff-spike.txt" },
        }));
    }

    fn count(&self, method: &str) -> usize {
        self.log
            .lock()
            .unwrap()
            .methods
            .iter()
            .filter(|m| *m == method)
            .count()
    }
}

fn update_line(text: &str) -> Value {
    json!({
        "jsonrpc": "2.0", "method": "session/update",
        "params": {
            "sessionId": SESSION,
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": text },
            },
        },
    })
}

fn prompt(session: &SessionId, text: &str) -> PromptRequest {
    PromptRequest::new(
        session.clone(),
        vec![ContentBlock::Text(TextContent::new(text.to_string()))],
    )
}

fn chunk_text(update: SessionUpdate) -> String {
    match update {
        SessionUpdate::AgentMessageChunk(ContentChunk {
            content: ContentBlock::Text(text),
            ..
        }) => text.text,
        other => panic!("期望一段 agent 文字，收到 {other:?}"),
    }
}

fn dispatch_text(dispatch: Dispatch) -> String {
    let Dispatch::Notification(message) = dispatch else {
        panic!("期望一条通知，收到 {dispatch:?}");
    };
    let notification: SessionNotification =
        serde_json::from_value(message.params().clone()).expect("session/update");
    chunk_text(notification.update)
}

/// 用记下来的会话 id 挂上会话（只在本地挂路由、不发东西），发一轮 prompt，
/// 返回停止原因和这一轮的 agent 文字。
async fn prompt_turn(
    cx: &ConnectionTo<Agent>,
    session: &mut AgentSession,
    text: &str,
) -> Result<(StopReason, String), agent_client_protocol::Error> {
    let response = cx
        .send_request_to(Agent, prompt(session.session_id(), text))
        .block_task()
        .await?;
    let reply = dispatch_text(session.read_update().await?);
    Ok((response.stop_reason, reply))
}

// ───────────────────────────── 第 1 条：认领一条握过手的流 ─────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn second_generation_claims_a_handshaken_stream_without_initialize() {
    let (client_sock, agent_sock) = StdUnixStream::pair().unwrap();
    let agent = ScriptedAgent::spawn(agent_sock, false);

    // 第一代：完整握手，跑一轮。
    let first = FirstGenTransport::new();
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    let gen1 = tokio::spawn(Client.builder().name("gen1").connect_with(
        first.lines(&client_sock),
        async move |cx: ConnectionTo<Agent>| {
            cx.send_request_to(Agent, InitializeRequest::new(ProtocolVersion::V1))
                .block_task()
                .await?;
            let new = cx
                .send_request_to(Agent, NewSessionRequest::new(PathBuf::from("/tmp")))
                .block_task()
                .await?;
            let mut session = AgentSession::attach(&cx, new)?;
            let turn = prompt_turn(&cx, &mut session, "第一代").await?;
            let _ = done_tx.send((session.session_id().clone(), turn));
            std::future::pending::<Result<(), agent_client_protocol::Error>>().await
        },
    ));
    let (session_id, (stop1, reply1)) = tokio::time::timeout(STEP_TIMEOUT, done_rx)
        .await
        .expect("第一代按时跑完一轮")
        .expect("第一代跑完一轮");
    assert_eq!(stop1, StopReason::EndTurn);
    assert_eq!(reply1, "reply:第一代");

    // 换代：第一代直接丢掉，流不关。
    drop_generation(gen1).await;
    let handover = first.take_handover();

    // 第二代：不发 initialize，挂上记下来的会话，再跑一轮。
    let sid = session_id.clone();
    let (stop2, reply2) = tokio::time::timeout(
        STEP_TIMEOUT,
        Client.builder().name("gen2").connect_with(
            second_gen_transport(&client_sock, handover),
            async move |cx: ConnectionTo<Agent>| {
                let mut session = AgentSession::attach(&cx, NewSessionResponse::new(sid))?;
                prompt_turn(&cx, &mut session, "第二代").await
            },
        ),
    )
    .await
    .expect("第二代按时跑完一轮")
    .expect("第二代跑完一轮");

    assert_eq!(stop2, StopReason::EndTurn);
    assert_eq!(reply2, "reply:第二代");
    assert_eq!(
        agent.count("initialize"),
        1,
        "agent 一共只收到一次 initialize"
    );
    assert_eq!(
        agent.log.lock().unwrap().methods,
        vec![
            "initialize",
            "session/new",
            "session/prompt",
            "session/prompt"
        ]
    );
}

// ───────────────────────────── 第 2 条：上一代的应答晚到 ─────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_late_reply_to_the_previous_generation_is_ignored() {
    let (client_sock, agent_sock) = StdUnixStream::pair().unwrap();
    let agent = ScriptedAgent::spawn(agent_sock, true);

    let first = FirstGenTransport::new();
    let gen1 = tokio::spawn(Client.builder().name("gen1").connect_with(
        first.lines(&client_sock),
        async move |cx: ConnectionTo<Agent>| {
            cx.send_request_to(Agent, InitializeRequest::new(ProtocolVersion::V1))
                .block_task()
                .await?;
            let new = cx
                .send_request_to(Agent, NewSessionRequest::new(PathBuf::from("/tmp")))
                .block_task()
                .await?;
            // agent 压着不回：这一代就一直等在这里，直到被丢掉。
            cx.send_request_to(Agent, prompt(&new.session_id, "第一代"))
                .block_task()
                .await?;
            panic!("第一代不应该等到这一轮的应答");
            #[allow(unreachable_code)]
            Ok::<(), agent_client_protocol::Error>(())
        },
    ));
    wait_until("agent 压住第一代的 prompt", || {
        agent.log.lock().unwrap().held_prompt.is_some()
    })
    .await;
    drop_generation(gen1).await;
    let handover = first.take_handover();

    let agent2 = agent.clone();
    let late_id = Arc::new(Mutex::new(None));
    let late_id_in = Arc::clone(&late_id);
    let turns = tokio::time::timeout(
        STEP_TIMEOUT,
        Client.builder().name("gen2").connect_with(
            second_gen_transport(&client_sock, handover),
            async move |cx: ConnectionTo<Agent>| {
                // 第二代接上以后，agent 才回上一代的那一轮。
                *late_id_in.lock().unwrap() = Some(agent2.release_held_prompt());
                let mut session =
                    AgentSession::attach(&cx, NewSessionResponse::new(SessionId::new(SESSION)))?;
                let a = prompt_turn(&cx, &mut session, "第二代-1").await?;
                let b = prompt_turn(&cx, &mut session, "第二代-2").await?;
                Ok(vec![a, b])
            },
        ),
    )
    .await
    .expect("第二代按时跑完")
    .expect("晚到的应答不让第二代报错或断开");

    assert_eq!(
        turns,
        vec![
            (StopReason::EndTurn, "reply:第二代-1".to_string()),
            (StopReason::EndTurn, "reply:第二代-2".to_string()),
        ]
    );
    // 请求号是随机 UUID 字符串：晚到的那个号不会撞上第二代的任何一个。
    let late_id = late_id.lock().unwrap().clone().unwrap();
    assert!(late_id
        .as_str()
        .is_some_and(|s| uuid::Uuid::parse_str(s).is_ok()));
    let prompt_ids = agent.log.lock().unwrap().prompt_ids.clone();
    assert_eq!(prompt_ids.len(), 3);
    assert_eq!(prompt_ids[0], late_id);
    assert!(!prompt_ids[1..].contains(&late_id));
    assert_eq!(agent.count("initialize"), 1);
}

// ───────────────────────────── 第 3 条：换代不丢行、不重行 ─────────────────────────────

const FLOOD_LINES: usize = 5000;

/// 第 `i` 行的文字：长短不一（0 到 3000 多个字符，跨过 8 KiB 缓冲的边界），
/// 一半带多字节字符，半个字符被切开也看得出来。
fn flood_text(i: usize) -> String {
    let len = (i * 7919) % 3001;
    let pad = if i.is_multiple_of(2) {
        "x".repeat(len)
    } else {
        "行".repeat(len)
    };
    format!("{i}:{pad}")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn lines_written_during_the_switch_arrive_exactly_once() {
    let (client_sock, agent_sock) = StdUnixStream::pair().unwrap();

    // agent：一口气不停地写，写的过程中换代。socket 缓冲一满它就卡在 write 上，
    // 所以换代的时候它一定还在写。
    let writer_done = Arc::new(AtomicBool::new(false));
    let writer = {
        let writer_done = Arc::clone(&writer_done);
        let mut sock = agent_sock;
        std::thread::spawn(move || {
            for i in 0..FLOOD_LINES {
                let mut line = serde_json::to_vec(&update_line(&flood_text(i))).unwrap();
                line.push(b'\n');
                sock.write_all(&line).unwrap();
            }
            writer_done.store(true, Ordering::Release);
            sock
        })
    };

    let gen1_seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let gen2_seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let recorder = |seen: Arc<Mutex<Vec<String>>>| {
        async move |n: SessionNotification, _cx: ConnectionTo<Agent>| {
            seen.lock().unwrap().push(chunk_text(n.update));
            Ok(())
        }
    };

    let first = FirstGenTransport::new();
    let gen1 = tokio::spawn(
        Client
            .builder()
            .name("gen1")
            .on_receive_notification(recorder(Arc::clone(&gen1_seen)), on_receive_notification!())
            .connect_with(
                first.lines(&client_sock),
                async |_cx: ConnectionTo<Agent>| {
                    std::future::pending::<Result<(), agent_client_protocol::Error>>().await
                },
            ),
    );

    wait_until("第一代收到一部分", || {
        gen1_seen.lock().unwrap().len() >= 1500
    })
    .await;
    // 停在整行处：读端不再交出行。已经交出去的行都要被第一代处理完再丢掉它，
    // 不然它们在协议库内部的队列里，会跟着这一代一起没了。
    first.pause.store(true, Ordering::Release);
    assert!(
        !writer_done.load(Ordering::Acquire),
        "换代时 agent 应该还在写"
    );
    wait_until("第一代处理完已经交出去的行", || {
        gen1_seen.lock().unwrap().len() == first.emitted.load(Ordering::Acquire)
    })
    .await;
    drop_generation(gen1).await;
    let handover = first.take_handover();
    let leftover_len = handover.leftover.len();

    let total = {
        let gen1_seen = Arc::clone(&gen1_seen);
        let gen2_seen = Arc::clone(&gen2_seen);
        move || gen1_seen.lock().unwrap().len() + gen2_seen.lock().unwrap().len()
    };
    tokio::time::timeout(
        STEP_TIMEOUT,
        Client
            .builder()
            .name("gen2")
            .on_receive_notification(recorder(Arc::clone(&gen2_seen)), on_receive_notification!())
            .connect_with(
                second_gen_transport(&client_sock, handover),
                async move |_cx: ConnectionTo<Agent>| {
                    wait_until("两代合起来收齐", || total() >= FLOOD_LINES).await;
                    // 多等一会儿，有重行的话这时候会冒出来。
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    Ok(())
                },
            ),
    )
    .await
    .expect("第二代按时收齐")
    .expect("第二代不出错");
    writer.join().expect("agent 写完");

    let gen1_seen = gen1_seen.lock().unwrap().clone();
    let gen2_seen = gen2_seen.lock().unwrap().clone();
    assert!(!gen1_seen.is_empty() && !gen2_seen.is_empty());
    eprintln!(
        "第一代 {} 行，第二代 {} 行，交接时缓冲里留下 {leftover_len} 字节",
        gen1_seen.len(),
        gen2_seen.len()
    );
    let received: Vec<String> = gen1_seen.into_iter().chain(gen2_seen).collect();
    assert_eq!(received.len(), FLOOD_LINES, "不少、不多");
    for (i, text) in received.iter().enumerate() {
        assert!(
            *text == flood_text(i),
            "第 {i} 行对不上（丢行、重行或半行）"
        );
    }
}

// ───────────────────────────── 第 5 条：agent 主动发来的请求 ─────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_agent_request_reusing_an_old_id_is_served_by_the_new_generation() {
    let (client_sock, agent_sock) = StdUnixStream::pair().unwrap();
    let agent = ScriptedAgent::spawn(agent_sock, false);

    let file_reader = |label: &'static str| {
        async move |_req: ReadTextFileRequest,
                    responder: Responder<ReadTextFileResponse>,
                    _cx: ConnectionTo<Agent>| {
            responder.respond(ReadTextFileResponse::new(label.to_string()))
        }
    };
    let responses = |agent: &ScriptedAgent| agent.log.lock().unwrap().responses.len();

    let first = FirstGenTransport::new();
    let gen1 = tokio::spawn(
        Client
            .builder()
            .name("gen1")
            .on_receive_request(file_reader("第一代读到的"), on_receive_request!())
            .connect_with(
                first.lines(&client_sock),
                async |cx: ConnectionTo<Agent>| {
                    cx.send_request_to(Agent, InitializeRequest::new(ProtocolVersion::V1))
                        .block_task()
                        .await?;
                    std::future::pending::<Result<(), agent_client_protocol::Error>>().await
                },
            ),
    );
    wait_until("第一代握完手", || agent.count("initialize") == 1).await;
    agent.request_read_file(7);
    wait_until("第一代应答 7 号请求", || responses(&agent) == 1).await;
    drop_generation(gen1).await;
    let handover = first.take_handover();

    let agent2 = agent.clone();
    tokio::time::timeout(
        STEP_TIMEOUT,
        Client
            .builder()
            .name("gen2")
            .on_receive_request(file_reader("第二代读到的"), on_receive_request!())
            .connect_with(
                second_gen_transport(&client_sock, handover),
                async move |_cx: ConnectionTo<Agent>| {
                    // 换代以后 agent 又发一个 7 号请求。
                    agent2.request_read_file(7);
                    wait_until("第二代应答 7 号请求", || responses(&agent2) == 2).await;
                    Ok(())
                },
            ),
    )
    .await
    .expect("第二代按时应答")
    .expect("第二代不出错");

    let log = agent.log.lock().unwrap();
    let answered: Vec<(Value, Value)> = log
        .responses
        .iter()
        .map(|r| (r["id"].clone(), r["result"]["content"].clone()))
        .collect();
    assert_eq!(
        answered,
        vec![
            (json!(7), json!("第一代读到的")),
            (json!(7), json!("第二代读到的")),
        ]
    );
    assert_eq!(log.methods, vec!["initialize"]);
}

// ───────────────────────────── 第 4 条：真的原地换程序 ─────────────────────────────

/// 真的 `execve`：测试进程自己不换，另起一个本测试二进制的进程（只跑
/// `exec_helper_process` 这一个测试），由它起子进程、去掉 close-on-exec、`execve`
/// 成自己（还是同一个测试二进制，只跑同一个测试，靠环境变量知道自己是第二阶段）。
#[cfg(target_os = "linux")]
mod in_place_exec {
    use std::fs::File;
    use std::io::{Read, Write};
    use std::mem::ManuallyDrop;
    use std::os::fd::{FromRawFd, IntoRawFd, RawFd};
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};

    const STAGE: &str = "CODEG_HANDOFF_SPIKE_STAGE";
    const CHILD_PID: &str = "CODEG_HANDOFF_SPIKE_CHILD_PID";
    const CHILD_IN: &str = "CODEG_HANDOFF_SPIKE_CHILD_IN";
    const CHILD_OUT: &str = "CODEG_HANDOFF_SPIKE_CHILD_OUT";
    /// 子进程：读一行回一行（带上自己的 pid），读到 EOF 以 7 退出。
    const CHILD_SCRIPT: &str =
        r#"while IFS= read -r line; do echo "pid=$$ got=$line"; done; exit 7"#;

    /// libtest 里的测试名不带 crate 名。
    fn helper_test_name() -> String {
        let path = module_path!();
        let (_crate, rest) = path.split_once("::").unwrap();
        format!("{rest}::exec_helper_process")
    }

    fn helper_args() -> Vec<String> {
        vec![
            "--exact".into(),
            helper_test_name(),
            "--nocapture".into(),
            "--test-threads=1".into(),
        ]
    }

    /// 写一行、读一行，一个字节一个字节地读，不多读（不在进程里留缓冲）。
    /// fd 不归这里管，用完不关。
    fn ask(child_in: RawFd, child_out: RawFd, question: &str) -> String {
        let mut input = ManuallyDrop::new(unsafe { File::from_raw_fd(child_in) });
        let mut output = ManuallyDrop::new(unsafe { File::from_raw_fd(child_out) });
        input.write_all(format!("{question}\n").as_bytes()).unwrap();
        let mut reply = Vec::new();
        let mut byte = [0u8; 1];
        loop {
            let n = output.read(&mut byte).unwrap();
            assert_eq!(n, 1, "子进程提前关了输出");
            if byte[0] == b'\n' {
                break;
            }
            reply.push(byte[0]);
        }
        String::from_utf8(reply).unwrap()
    }

    fn clear_cloexec(fd: RawFd) {
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFD);
            assert!(flags >= 0);
            assert_eq!(libc::fcntl(fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC), 0);
        }
    }

    fn env_number<T: std::str::FromStr>(name: &str) -> T {
        std::env::var(name)
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or_else(|| panic!("缺环境变量 {name}"))
    }

    fn stage_one() {
        let mut child = Command::new("/bin/sh")
            .arg("-c")
            .arg(CHILD_SCRIPT)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn child");
        let child_in = child.stdin.take().unwrap().into_raw_fd();
        let child_out = child.stdout.take().unwrap().into_raw_fd();
        let child_pid = child.id();
        // std 的 Child 被丢掉时既不 wait 也不 kill。
        drop(child);

        let reply = ask(child_in, child_out, "第一问");
        println!(
            "HANDOFF stage=1 self={} child={child_pid} {reply}",
            std::process::id()
        );

        // std 建的管道都带 close-on-exec；去掉这两个，exec 以后它们原样留在同样的 fd 号上。
        clear_cloexec(child_in);
        clear_cloexec(child_out);
        let err = Command::new(std::env::current_exe().unwrap())
            .args(helper_args())
            .env(STAGE, "2")
            .env(CHILD_PID, child_pid.to_string())
            .env(CHILD_IN, child_in.to_string())
            .env(CHILD_OUT, child_out.to_string())
            .exec();
        panic!("execve 失败：{err}");
    }

    fn stage_two() {
        let child_pid: libc::pid_t = env_number(CHILD_PID);
        let child_in: RawFd = env_number(CHILD_IN);
        let child_out: RawFd = env_number(CHILD_OUT);

        let reply = ask(child_in, child_out, "第二问");
        // 关掉子进程的输入，它读到 EOF 退出。
        drop(unsafe { File::from_raw_fd(child_in) });
        let mut status = 0;
        let waited = unsafe { libc::waitpid(child_pid, &mut status, 0) };
        let exit = if waited == child_pid && libc::WIFEXITED(status) {
            libc::WEXITSTATUS(status)
        } else {
            -1
        };
        drop(unsafe { File::from_raw_fd(child_out) });
        println!(
            "HANDOFF stage=2 self={} child={child_pid} waited={waited} exit={exit} {reply}",
            std::process::id()
        );
    }

    /// 只在被 `real_execve_keeps_the_child_and_its_pipes` 带着环境变量起来时干活，
    /// 平时直接通过。
    #[test]
    fn exec_helper_process() {
        match std::env::var(STAGE).as_deref() {
            Ok("1") => stage_one(),
            Ok("2") => stage_two(),
            _ => {}
        }
    }

    fn field<'a>(line: &'a str, key: &str) -> &'a str {
        line.split(' ')
            .find_map(|part| part.strip_prefix(key)?.strip_prefix('='))
            .unwrap_or_else(|| panic!("{line} 里没有 {key}"))
    }

    #[test]
    fn real_execve_keeps_the_child_and_its_pipes() {
        let output = Command::new(std::env::current_exe().unwrap())
            .args(helper_args())
            .env(STAGE, "1")
            .env_remove(CHILD_PID)
            .stdin(Stdio::null())
            .output()
            .expect("run helper");
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success(),
            "helper failed: {}\n{stdout}\n{}",
            output.status,
            String::from_utf8_lossy(&output.stderr)
        );
        let line = |stage: &str| {
            stdout
                .lines()
                // libtest 先打出「test 名字 ... 」不换行，所以按子串找。
                .find_map(|l| {
                    let at = l.find(&format!("HANDOFF stage={stage} "))?;
                    Some(l[at..].to_string())
                })
                .unwrap_or_else(|| panic!("没有第 {stage} 阶段的输出：\n{stdout}"))
        };
        let (one, two) = (line("1"), line("2"));

        // 换程序前后是同一个进程。
        assert_eq!(
            field(&one, "self"),
            field(&two, "self"),
            "execve 前后 pid 不变"
        );
        // 两边对话的是同一个子进程：它自己报的 pid 前后一样，也就是起它时拿到的那个。
        let child = field(&one, "child");
        assert_eq!(field(&two, "child"), child);
        assert_eq!(field(&one, "pid"), child);
        assert_eq!(
            field(&two, "pid"),
            child,
            "换上来的程序和同一个子进程一问一答"
        );
        assert_eq!(field(&one, "got"), "第一问");
        assert_eq!(field(&two, "got"), "第二问");
        // 还是自己的子进程：waitpid 等得到它，拿到它的退出码。
        assert_eq!(field(&two, "waited"), child);
        assert_eq!(field(&two, "exit"), "7");
    }
}
