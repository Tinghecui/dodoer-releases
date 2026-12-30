//! The host bridge: the desktop app's built-in browser and computer use,
//! served to the agents of its child daemon.
//!
//! Cowork fork (daemon/client split, step 2, see `local_daemon`). When the
//! daemon ran inside the app, its delegation service called the app's
//! browser tabs (`commands::browser::McpBrowserTools`) and its computer-use
//! service (`commands::computer::McpComputerTools`) directly. Both need the
//! app — native webviews, the screen-sharing panel, the permission prompts —
//! so they stay in the app, and the child reaches them over this bridge: a
//! loopback HTTP endpoint the app listens on, with a token of its own,
//! handed to the child in `CODEG_HOST_BRIDGE_URL` / `CODEG_HOST_BRIDGE_TOKEN`.
//!
//! One call is one JSON body: which tool, which method, its arguments — the
//! same request and outcome types the delegation listener already speaks, so
//! an agent sees exactly what it saw in-process. When the bridge cannot be
//! reached the client answers what a runtime without a browser / desktop
//! answers (`NoBrowserTabs`, `NoComputerDesktop`), never an error the agent
//! would not know.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use crate::acp::browser_tools::{
    BrowserActOutcome, BrowserCaptureOutcome, BrowserConsoleOutcome, BrowserEvalOutcome,
    BrowserSnapshotOutcome, BrowserTabOp, BrowserTabOutcome, BrowserTabsOutcome, BrowserToolAccess,
    NoBrowserTabs,
};
use crate::acp::computer_tools::{
    ClipboardOp, ComputerActOutcome, ComputerAppsOutcome, ComputerCaptureOutcome,
    ComputerClipboardOutcome, ComputerLaunchOutcome, ComputerSnapshotOutcome, ComputerToolAccess,
    ComputerVerifyOutcome, ComputerWindowsOutcome, NoComputerDesktop, SnapshotRequest,
};
use crate::browser::agent::ActionRequest;
use crate::browser::capture::CaptureRequest;
use crate::browser::console::ConsoleQuery;
use crate::browser::eval::EvalRequest;
use crate::computer::types::{ActDelivery, ComputerActRequest, VerifyRequest};

pub const CALL_PATH: &str = "/host-bridge/call";

/// One browser-tool call, as `BrowserToolAccess` takes it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "method", content = "args", rename_all = "snake_case")]
pub enum BrowserCall {
    ListTabs,
    Snapshot {
        tab_id: String,
        max_chars: Option<usize>,
    },
    Act {
        tab_id: String,
        request: ActionRequest,
    },
    Console {
        tab_id: String,
        query: ConsoleQuery,
    },
    Capture {
        tab_id: String,
        request: CaptureRequest,
    },
    Eval {
        tab_id: String,
        request: EvalRequest,
    },
    TabOp {
        op: BrowserTabOp,
    },
}

/// One computer-use call, as `ComputerToolAccess` takes it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "method", content = "args", rename_all = "snake_case")]
pub enum ComputerCall {
    ListApps,
    ListWindows {
        pid: Option<u32>,
    },
    Capture {
        target_id: String,
        max_dimension: Option<u32>,
    },
    Snapshot {
        target_id: String,
        request: SnapshotRequest,
    },
    Verify {
        target_id: String,
        request: VerifyRequest,
    },
    Act {
        target_id: String,
        request: ComputerActRequest,
        delivery: Option<ActDelivery>,
    },
    LaunchApp {
        name: Option<String>,
        key: Option<String>,
    },
    Clipboard {
        op: ClipboardOp,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "tool", content = "call", rename_all = "snake_case")]
pub enum BridgeCall {
    Browser(BrowserCall),
    Computer(ComputerCall),
}

/// What the app serves: its own browser and computer-use tools.
#[derive(Clone)]
pub struct HostTools {
    pub browser: Arc<dyn BrowserToolAccess>,
    pub computer: Arc<dyn ComputerToolAccess>,
}

fn to_value<T: Serialize>(outcome: T) -> serde_json::Value {
    serde_json::to_value(outcome).unwrap_or(serde_json::Value::Null)
}

/// Cowork fork（issue #412 第 5 行）：借出设备有没有在用，给空闲时自动重启
/// 判断用。浏览器、电脑操作的调用（本机 daemon 和远端服务器来的都经过
/// [`dispatch`]）记下最后一次的时刻；借出 shell 的隧道
/// （`commands::remote_proxy` 的 `open_tunnel`）开着的时候拿着一个
/// [`LentTunnel`]，数着开着几条。
pub mod lent {
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::Mutex;
    use std::time::Instant;

    static LAST_CALL: Mutex<Option<Instant>> = Mutex::new(None);
    static OPEN_TUNNELS: AtomicU32 = AtomicU32::new(0);
    static CALLS_IN_FLIGHT: AtomicU32 = AtomicU32::new(0);

    /// 借出设备被调用了一次（开始和结束各记一次）。
    pub fn note_call() {
        *LAST_CALL.lock().unwrap_or_else(|p| p.into_inner()) = Some(Instant::now());
    }

    /// 距上一次调用过了多少秒；这次运行里没有过是 `None`。
    /// 还有调用在跑时是 `Some(0)`。
    pub fn last_call_secs() -> Option<u64> {
        let elapsed = LAST_CALL
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .map(|at| at.elapsed().as_secs());
        call_age(calls_in_flight(), elapsed)
    }

    /// 距上一次调用的秒数：还有调用在跑（`in_flight > 0`）时一律算刚刚
    /// （`Some(0)`），不管它是多久以前开始的；否则就是 `elapsed`。
    pub fn call_age(in_flight: u32, elapsed: Option<u64>) -> Option<u64> {
        if in_flight > 0 {
            Some(0)
        } else {
            elapsed
        }
    }

    /// 还没回来的借出调用数。
    pub fn calls_in_flight() -> u32 {
        CALLS_IN_FLIGHT.load(Ordering::SeqCst)
    }

    /// 一次在跑的借出调用：开始和结束（丢掉，包括 future 被取消时）各记一次
    /// 时刻，在跑的这段时间数着，空闲检查不会把一次很长的调用当成早就结束了。
    #[must_use]
    pub struct LentCall(());

    impl LentCall {
        pub fn begin() -> Self {
            CALLS_IN_FLIGHT.fetch_add(1, Ordering::SeqCst);
            note_call();
            LentCall(())
        }
    }

    impl Drop for LentCall {
        fn drop(&mut self) {
            note_call();
            CALLS_IN_FLIGHT.fetch_sub(1, Ordering::SeqCst);
        }
    }

    /// 开着的借出 shell 隧道数。
    pub fn open_tunnels() -> u32 {
        OPEN_TUNNELS.load(Ordering::SeqCst)
    }

    /// 一条开着的隧道，丢掉（隧道关了）时数减一。
    #[must_use]
    pub struct LentTunnel(());

    impl LentTunnel {
        pub fn open() -> Self {
            OPEN_TUNNELS.fetch_add(1, Ordering::SeqCst);
            LentTunnel(())
        }
    }

    impl Drop for LentTunnel {
        fn drop(&mut self) {
            OPEN_TUNNELS.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

/// Run one call against the app's tools; the outcome as JSON.
pub async fn dispatch(tools: &HostTools, call: BridgeCall) -> serde_json::Value {
    // Cowork fork: 借出设备在用，空闲时不自动重启（`lent`）。
    // 调用在跑的整段时间都算在用，结束（或被取消）时 guard 丢掉。
    let _in_flight = lent::LentCall::begin();
    dispatch_call(tools, call).await
}

async fn dispatch_call(tools: &HostTools, call: BridgeCall) -> serde_json::Value {
    match call {
        BridgeCall::Browser(call) => {
            let b = &tools.browser;
            match call {
                BrowserCall::ListTabs => to_value(b.list_tabs().await),
                BrowserCall::Snapshot { tab_id, max_chars } => {
                    to_value(b.snapshot(&tab_id, max_chars).await)
                }
                BrowserCall::Act { tab_id, request } => to_value(b.act(&tab_id, request).await),
                BrowserCall::Console { tab_id, query } => to_value(b.console(&tab_id, query).await),
                BrowserCall::Capture { tab_id, request } => {
                    to_value(b.capture(&tab_id, request).await)
                }
                BrowserCall::Eval { tab_id, request } => to_value(b.eval(&tab_id, request).await),
                BrowserCall::TabOp { op } => to_value(b.tab_op(op).await),
            }
        }
        BridgeCall::Computer(call) => {
            let c = &tools.computer;
            match call {
                ComputerCall::ListApps => to_value(c.list_apps().await),
                ComputerCall::ListWindows { pid } => to_value(c.list_windows(pid).await),
                ComputerCall::Capture {
                    target_id,
                    max_dimension,
                } => to_value(c.capture(&target_id, max_dimension).await),
                ComputerCall::Snapshot { target_id, request } => {
                    to_value(c.snapshot(&target_id, request).await)
                }
                ComputerCall::Verify { target_id, request } => {
                    to_value(c.verify(&target_id, request).await)
                }
                ComputerCall::Act {
                    target_id,
                    request,
                    delivery,
                } => to_value(c.act(&target_id, request, delivery).await),
                ComputerCall::LaunchApp { name, key } => to_value(c.launch_app(name, key).await),
                ComputerCall::Clipboard { op } => to_value(c.clipboard(op).await),
            }
        }
    }
}

#[derive(Clone)]
struct ServeState {
    tools: Arc<std::sync::OnceLock<HostTools>>,
    token: Arc<String>,
}

/// Tools set once the app has them; until then (and in a test) every call
/// is answered as by a runtime without them.
fn null_tools() -> HostTools {
    HostTools {
        browser: Arc::new(NoBrowserTabs),
        computer: Arc::new(NoComputerDesktop),
    }
}

fn token_matches(headers: &HeaderMap, token: &str) -> bool {
    let Some(given) = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
    else {
        return false;
    };
    // Constant-time: the length leaks nothing worth having (it is fixed).
    given.len() == token.len()
        && given
            .bytes()
            .zip(token.bytes())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

async fn handle_call(
    State(state): State<ServeState>,
    headers: HeaderMap,
    Json(call): Json<BridgeCall>,
) -> Response {
    if !token_matches(&headers, &state.token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let tools = state.tools.get().cloned().unwrap_or_else(null_tools);
    Json(dispatch(&tools, call).await).into_response()
}

/// The app's side, listening.
pub struct HostBridgeServer {
    pub url: String,
    pub token: String,
    tools: Arc<std::sync::OnceLock<HostTools>>,
    task: tokio::task::JoinHandle<()>,
}

impl HostBridgeServer {
    /// Listen on a loopback port of the OS's choosing, with a fresh token.
    pub async fn bind() -> std::io::Result<HostBridgeServer> {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
        let addr = listener.local_addr()?;
        let token = crate::cli_run::hello::random_hex(32);
        let tools = Arc::new(std::sync::OnceLock::new());
        let state = ServeState {
            tools: Arc::clone(&tools),
            token: Arc::new(token.clone()),
        };
        let app = Router::new()
            .route(CALL_PATH, post(handle_call))
            .with_state(state);
        let task = tokio::spawn(async move {
            if let Err(e) = axum::serve(listener, app).await {
                tracing::warn!("[host-bridge] stopped: {e}");
            }
        });
        Ok(HostBridgeServer {
            url: format!("http://{addr}"),
            token,
            tools,
            task,
        })
    }

    /// The tools to serve from now on. Only the first call counts.
    pub fn serve(&self, tools: HostTools) {
        let _ = self.tools.set(tools);
    }

    pub fn env(&self) -> crate::local_daemon::HostBridgeEnv {
        crate::local_daemon::HostBridgeEnv {
            url: self.url.clone(),
            token: self.token.clone(),
        }
    }

    pub fn shutdown(&self) {
        self.task.abort();
    }
}

/// The child's side: the agent tools, answered by the app.
#[derive(Clone)]
pub struct HostBridgeClient {
    url: String,
    token: String,
    http: reqwest::Client,
}

impl HostBridgeClient {
    pub fn new(url: impl Into<String>, token: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            token: token.into(),
            // No overall timeout: `eval` waits on a person, `tab_op` on a
            // page load. Never through a proxy: the app is on loopback.
            http: reqwest::Client::builder()
                .no_proxy()
                .connect_timeout(Duration::from_secs(5))
                .build()
                .unwrap_or_default(),
        }
    }

    /// From `CODEG_HOST_BRIDGE_URL` / `CODEG_HOST_BRIDGE_TOKEN`, when both
    /// are set (a desktop app's own daemon).
    pub fn from_env() -> Option<Self> {
        let url = std::env::var(crate::local_daemon::HOST_BRIDGE_URL_ENV).ok()?;
        let token = std::env::var(crate::local_daemon::HOST_BRIDGE_TOKEN_ENV).ok()?;
        (!url.trim().is_empty() && !token.trim().is_empty()).then(|| Self::new(url, token))
    }

    async fn call<T: serde::de::DeserializeOwned>(&self, call: BridgeCall) -> Result<T, String> {
        let response = self
            .http
            .post(format!("{}{CALL_PATH}", self.url.trim_end_matches('/')))
            .bearer_auth(&self.token)
            .json(&call)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !response.status().is_success() {
            return Err(format!("host bridge answered {}", response.status()));
        }
        response.json::<T>().await.map_err(|e| e.to_string())
    }

    async fn browser<T: serde::de::DeserializeOwned>(
        &self,
        call: BrowserCall,
    ) -> Result<T, String> {
        // This computer's browser, while the call is out
        // (`web::session_usage`). Which of its browsers is the app's to say.
        let _usage = crate::web::session_usage::track_browser(None, None).await;
        let result = self.call(BridgeCall::Browser(call)).await;
        if let Err(e) = &result {
            tracing::warn!("[host-bridge] browser call failed: {e}");
        }
        result
    }

    async fn computer<T: serde::de::DeserializeOwned>(
        &self,
        call: ComputerCall,
    ) -> Result<T, String> {
        let result = self.call(BridgeCall::Computer(call)).await;
        if let Err(e) = &result {
            tracing::warn!("[host-bridge] computer-use call failed: {e}");
        }
        result
    }
}

#[async_trait]
impl BrowserToolAccess for HostBridgeClient {
    async fn list_tabs(&self) -> BrowserTabsOutcome {
        match self.browser(BrowserCall::ListTabs).await {
            Ok(o) => o,
            Err(_) => NoBrowserTabs.list_tabs().await,
        }
    }

    async fn snapshot(&self, tab_id: &str, max_chars: Option<usize>) -> BrowserSnapshotOutcome {
        let call = BrowserCall::Snapshot {
            tab_id: tab_id.to_string(),
            max_chars,
        };
        match self.browser(call).await {
            Ok(o) => o,
            Err(_) => NoBrowserTabs.snapshot(tab_id, max_chars).await,
        }
    }

    async fn act(&self, tab_id: &str, request: ActionRequest) -> BrowserActOutcome {
        let call = BrowserCall::Act {
            tab_id: tab_id.to_string(),
            request: request.clone(),
        };
        match self.browser(call).await {
            Ok(o) => o,
            Err(_) => NoBrowserTabs.act(tab_id, request).await,
        }
    }

    async fn console(&self, tab_id: &str, query: ConsoleQuery) -> BrowserConsoleOutcome {
        let call = BrowserCall::Console {
            tab_id: tab_id.to_string(),
            query: query.clone(),
        };
        match self.browser(call).await {
            Ok(o) => o,
            Err(_) => NoBrowserTabs.console(tab_id, query).await,
        }
    }

    async fn capture(&self, tab_id: &str, request: CaptureRequest) -> BrowserCaptureOutcome {
        let call = BrowserCall::Capture {
            tab_id: tab_id.to_string(),
            request: request.clone(),
        };
        match self.browser(call).await {
            Ok(o) => o,
            Err(_) => NoBrowserTabs.capture(tab_id, request).await,
        }
    }

    async fn eval(&self, tab_id: &str, request: EvalRequest) -> BrowserEvalOutcome {
        let call = BrowserCall::Eval {
            tab_id: tab_id.to_string(),
            request: request.clone(),
        };
        match self.browser(call).await {
            Ok(o) => o,
            Err(_) => NoBrowserTabs.eval(tab_id, request).await,
        }
    }

    async fn tab_op(&self, op: BrowserTabOp) -> BrowserTabOutcome {
        match self.browser(BrowserCall::TabOp { op: op.clone() }).await {
            Ok(o) => o,
            Err(_) => NoBrowserTabs.tab_op(op).await,
        }
    }
}

#[async_trait]
impl ComputerToolAccess for HostBridgeClient {
    async fn list_apps(&self) -> ComputerAppsOutcome {
        match self.computer(ComputerCall::ListApps).await {
            Ok(o) => o,
            Err(_) => NoComputerDesktop.list_apps().await,
        }
    }

    async fn list_windows(&self, pid: Option<u32>) -> ComputerWindowsOutcome {
        match self.computer(ComputerCall::ListWindows { pid }).await {
            Ok(o) => o,
            Err(_) => NoComputerDesktop.list_windows(pid).await,
        }
    }

    async fn capture(&self, target_id: &str, max_dimension: Option<u32>) -> ComputerCaptureOutcome {
        let call = ComputerCall::Capture {
            target_id: target_id.to_string(),
            max_dimension,
        };
        match self.computer(call).await {
            Ok(o) => o,
            Err(_) => NoComputerDesktop.capture(target_id, max_dimension).await,
        }
    }

    async fn snapshot(&self, target_id: &str, request: SnapshotRequest) -> ComputerSnapshotOutcome {
        let call = ComputerCall::Snapshot {
            target_id: target_id.to_string(),
            request: request.clone(),
        };
        match self.computer(call).await {
            Ok(o) => o,
            Err(_) => NoComputerDesktop.snapshot(target_id, request).await,
        }
    }

    async fn verify(&self, target_id: &str, request: VerifyRequest) -> ComputerVerifyOutcome {
        let call = ComputerCall::Verify {
            target_id: target_id.to_string(),
            request: request.clone(),
        };
        match self.computer(call).await {
            Ok(o) => o,
            Err(_) => NoComputerDesktop.verify(target_id, request).await,
        }
    }

    async fn act(
        &self,
        target_id: &str,
        request: ComputerActRequest,
        delivery: Option<ActDelivery>,
    ) -> ComputerActOutcome {
        let call = ComputerCall::Act {
            target_id: target_id.to_string(),
            request: request.clone(),
            delivery,
        };
        match self.computer(call).await {
            Ok(o) => o,
            Err(_) => NoComputerDesktop.act(target_id, request, delivery).await,
        }
    }

    async fn launch_app(&self, name: Option<String>, key: Option<String>) -> ComputerLaunchOutcome {
        let call = ComputerCall::LaunchApp {
            name: name.clone(),
            key: key.clone(),
        };
        match self.computer(call).await {
            Ok(o) => o,
            Err(_) => NoComputerDesktop.launch_app(name, key).await,
        }
    }

    async fn clipboard(&self, op: ClipboardOp) -> ComputerClipboardOutcome {
        match self
            .computer(ComputerCall::Clipboard { op: op.clone() })
            .await
        {
            Ok(o) => o,
            Err(_) => NoComputerDesktop.clipboard(op).await,
        }
    }
}

/// Cowork fork: the desktop side of the host bridge a remote server carries
/// on its `/ws/events` (`web::host_registry`, `docs/remote-browser.md`). The
/// frames only; the socket loop that uses them (`commands::remote_proxy`)
/// stays testable without a Tauri runtime.
pub mod ws_host {
    use async_trait::async_trait;
    use serde_json::{json, Value};
    use tokio::sync::watch;
    use tokio_tungstenite::tungstenite::http::HeaderMap;

    use super::BridgeCall;
    use crate::host_device::HostDevice;
    use crate::host_ssh::tunnel::{self, ShellHost};

    /// Where a tunnel the server asked for is dialed, with the event
    /// socket's own credentials.
    #[derive(Debug, Clone)]
    pub struct TunnelDial {
        /// `wss://…/ws/host-tunnel?id=…`
        pub url: String,
        pub token: String,
        pub headers: HeaderMap,
    }

    /// What a desktop app lends a server: its tabs, scoped to one window;
    /// and (Cowork fork, `host_ssh`) the computer's shell.
    #[async_trait]
    pub trait WsHost: Send + Sync {
        /// What to register with: `["browser"]`, or nothing while the app's
        /// own switch is off. `shell` is added beside it by
        /// [`registration`] when there is one.
        async fn capabilities(&self) -> Vec<String>;
        /// The window behind the socket, for the server's logs.
        fn window(&self) -> String;
        /// Run one call; the outcome as `super::dispatch` gives it.
        async fn dispatch(&self, call: BridgeCall) -> Value;
        /// The shell this app lends the socket's server now, if it does.
        async fn shell(&self) -> Option<ShellHost> {
            None
        }
        /// The computer this app is on, for the server's book of the
        /// person's devices (`docs/devices.md`).
        fn device(&self) -> Option<HostDevice> {
            None
        }
        /// Told whenever what [`capabilities`](Self::capabilities) or
        /// [`shell`](Self::shell) answer may have changed: the socket
        /// registers again.
        fn changes(&self) -> Option<watch::Receiver<u64>> {
            None
        }
        /// Open the tunnel the server asked for (`host_tunnel`): let
        /// `client_key` in, dial `dial`, join it to the shell. `Ok` once it
        /// runs on its own; `Err` says why not, for `host_tunnel_result`.
        async fn open_tunnel(&self, client_key: String, dial: TunnelDial) -> Result<(), String> {
            let _ = (client_key, dial);
            Err("this app lends no shell".to_string())
        }
        /// The person stopped what this computer lends the socket's server,
        /// from another of their devices, at `at` (`host_stop`,
        /// `docs/devices.md` 7.2): lend it nothing until they lend again
        /// here.
        async fn stopped(&self, at: i64) {
            let _ = at;
        }
        /// The stop the person lent again after, here: said in every
        /// registration as `relent`, which is what lets the server take
        /// this computer's lendings again.
        async fn relent(&self) -> Option<i64> {
            None
        }
        /// #3448：连接在「管理服务器」里改了地址，socket 要改连 `server`。
        /// 从这以后借出什么（命令行、隧道、停止）都按 `server` 查。
        async fn follow(&self, server: &str) {
            let _ = server;
        }
    }

    /// The window behind the socket got focus.
    pub const FOCUS_FRAME: &str = r#"{"action":"host_focus"}"#;

    /// Whether `frame` is a `server_info` naming `feature`.
    fn server_info_names(frame: &Value, feature: &str) -> bool {
        frame.get("type").and_then(Value::as_str) == Some("server_info")
            && frame
                .get("features")
                .and_then(Value::as_array)
                .is_some_and(|features| features.iter().any(|f| f.as_str() == Some(feature)))
    }

    /// Whether `frame` is a `server_info` saying the server takes hosts.
    pub fn server_takes_hosts(frame: &Value) -> bool {
        server_info_names(frame, crate::web::host_registry::FEATURE)
    }

    /// Whether `frame` is a `server_info` saying the server takes shells.
    pub fn server_takes_shells(frame: &Value) -> bool {
        server_info_names(frame, tunnel::FEATURE)
    }

    pub fn register_frame(
        capabilities: &[String],
        window: &str,
        shell: Option<&ShellHost>,
        device: Option<&HostDevice>,
    ) -> String {
        register_value(capabilities, window, shell, device).to_string()
    }

    fn register_value(
        capabilities: &[String],
        window: &str,
        shell: Option<&ShellHost>,
        device: Option<&HostDevice>,
    ) -> Value {
        let mut frame = json!({
            "action": "host_register",
            "capabilities": capabilities,
            "window": window,
        });
        if let Some(shell) = shell {
            frame["shell"] = json!(shell);
        }
        if let Some(device) = device {
            frame["device"] = json!(device);
        }
        frame
    }

    /// What `host` registers with, on a socket whose server takes shells or
    /// not: its capabilities, and its shell (with `shell`) when it lends one;
    /// `relent` once the person lent again here after a stop.
    pub async fn registration(host: &dyn WsHost, takes_shells: bool) -> String {
        let mut capabilities = host.capabilities().await;
        let shell = if takes_shells { host.shell().await } else { None };
        if shell.is_some() {
            capabilities.push(tunnel::CAPABILITY.to_string());
        }
        let mut frame = register_value(
            &capabilities,
            &host.window(),
            shell.as_ref(),
            host.device().as_ref(),
        );
        if let Some(at) = host.relent().await {
            frame["relent"] = json!(at);
        }
        frame.to_string()
    }

    /// A `host_stop`: when the person stopped this computer's lendings.
    pub fn parse_stop(frame: &Value) -> Option<i64> {
        if frame.get("type").and_then(Value::as_str) != Some("host_stop") {
            return None;
        }
        frame.get("at")?.as_i64()
    }

    /// A `host_tunnel`: its id and the key to let in.
    pub fn parse_tunnel(frame: &Value) -> Option<(String, String)> {
        if frame.get("type").and_then(Value::as_str) != Some("host_tunnel") {
            return None;
        }
        let id = frame.get("tunnel_id")?.as_str()?.to_string();
        let key = frame.get("client_key")?.as_str()?.to_string();
        Some((id, key))
    }

    /// Why tunnel `tunnel_id` will not be dialed.
    pub fn tunnel_result_frame(tunnel_id: &str, error: &str) -> String {
        json!({
            "action": "host_tunnel_result",
            "tunnel_id": tunnel_id,
            "error": error,
        })
        .to_string()
    }

    /// Where tunnel `tunnel_id` is dialed, given the event socket's address
    /// (`…/ws/events`).
    pub fn tunnel_url(events_url: &str, tunnel_id: &str) -> String {
        let base = events_url.strip_suffix("/ws/events").unwrap_or(events_url);
        format!("{base}{}?id={tunnel_id}", tunnel::TUNNEL_PATH)
    }

    /// A `host_call`: its id, and the call — `None` when this app cannot
    /// read it (a newer server's method), which is still answered, so the
    /// server does not wait out its timeout.
    pub fn parse_call(frame: &Value) -> Option<(u64, Option<BridgeCall>)> {
        if frame.get("type").and_then(Value::as_str) != Some("host_call") {
            return None;
        }
        let call_id = frame.get("call_id")?.as_u64()?;
        let call = frame
            .get("call")
            .cloned()
            .and_then(|call| serde_json::from_value(call).ok());
        Some((call_id, call))
    }

    /// The answer to call `call_id`. `null` for a call this app could not
    /// read: the server answers that as a runtime without a browser.
    pub fn result_frame(call_id: u64, outcome: Value) -> String {
        json!({
            "action": "host_result",
            "call_id": call_id,
            "outcome": outcome,
        })
        .to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_call_still_running_counts_as_just_now_however_long_ago_it_began() {
        // 一次调用跑了 20 分钟还没回来：照样算刚刚在用。
        assert_eq!(lent::call_age(1, Some(1200)), Some(0));
        assert_eq!(lent::call_age(2, None), Some(0));
        // 没有在跑的：按最后一次的时刻算。
        assert_eq!(lent::call_age(0, Some(1200)), Some(1200));
        assert_eq!(lent::call_age(0, None), None);
    }

    #[test]
    fn a_call_in_flight_is_counted_until_its_guard_drops() {
        let call = lent::LentCall::begin();
        assert!(lent::calls_in_flight() >= 1);
        assert_eq!(lent::last_call_secs(), Some(0));
        drop(call);
    }

    #[test]
    fn lent_tunnels_are_counted_while_open_and_calls_are_timed() {
        let tunnel = lent::LentTunnel::open();
        let second = lent::LentTunnel::open();
        // 别的测试也可能开着，只看至少有这两条。
        assert!(lent::open_tunnels() >= 2);
        drop(second);
        drop(tunnel);

        lent::note_call();
        assert!(lent::last_call_secs().is_some_and(|secs| secs < 5));
    }

    #[test]
    fn calls_round_trip_as_tagged_json() {
        let call = BridgeCall::Browser(BrowserCall::Snapshot {
            tab_id: "t1".into(),
            max_chars: Some(10),
        });
        let json = serde_json::to_value(&call).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "tool": "browser",
                "call": {"method": "snapshot", "args": {"tab_id": "t1", "max_chars": 10}}
            })
        );
        assert_eq!(serde_json::from_value::<BridgeCall>(json).unwrap(), call);
        let list = serde_json::to_value(BridgeCall::Computer(ComputerCall::ListApps)).unwrap();
        assert_eq!(
            list,
            serde_json::json!({"tool": "computer", "call": {"method": "list_apps"}})
        );
    }

    #[test]
    fn only_the_bridge_token_is_let_in() {
        let mut headers = HeaderMap::new();
        assert!(!token_matches(&headers, "abc"));
        headers.insert(
            axum::http::header::AUTHORIZATION,
            "Bearer abd".parse().unwrap(),
        );
        assert!(!token_matches(&headers, "abc"));
        headers.insert(
            axum::http::header::AUTHORIZATION,
            "Bearer abc".parse().unwrap(),
        );
        assert!(token_matches(&headers, "abc"));
        assert!(!token_matches(&headers, "abcd"));
    }

    #[tokio::test]
    async fn a_served_call_reaches_the_tools_and_a_wrong_token_does_not() {
        let server = HostBridgeServer::bind().await.unwrap();
        server.serve(null_tools());
        let client = HostBridgeClient::new(&server.url, &server.token);
        // NoBrowserTabs' own answer, carried across the bridge.
        let tabs = BrowserToolAccess::list_tabs(&client).await;
        assert_eq!(tabs, NoBrowserTabs.list_tabs().await);
        let wrong = HostBridgeClient::new(&server.url, "wrong");
        let refused: Result<BrowserTabsOutcome, String> =
            wrong.call(BridgeCall::Browser(BrowserCall::ListTabs)).await;
        assert!(refused.unwrap_err().contains("401"));
        server.shutdown();
    }

    #[tokio::test]
    async fn an_unreachable_bridge_answers_as_no_browser() {
        let port = crate::local_daemon::free_loopback_port().unwrap();
        let client = HostBridgeClient::new(format!("http://127.0.0.1:{port}"), "t");
        assert_eq!(
            BrowserToolAccess::list_tabs(&client).await,
            NoBrowserTabs.list_tabs().await
        );
        assert_eq!(
            ComputerToolAccess::list_apps(&client).await,
            NoComputerDesktop.list_apps().await
        );
    }

    /// The frames the app sends are the ones the server parses, and the call
    /// the server sends is the one the app reads — both sides' own types.
    #[test]
    fn ws_host_frames_match_the_servers_messages() {
        use crate::web::ws_attach::{ClientMsg, ServerMsg};
        let register =
            ws_host::register_frame(&["browser".to_string()], "remote-workspace-3", None, None);
        assert!(matches!(
            serde_json::from_str::<ClientMsg>(&register).unwrap(),
            ClientMsg::HostRegister { ref capabilities, window: Some(ref w), shell: None, .. }
                if capabilities == &["browser"] && w == "remote-workspace-3"
        ));
        let shell = crate::host_ssh::ShellHost {
            host_key: "ssh-ed25519 AAAA".into(),
            user: "me".into(),
            platform: Some("macos".into()),
        };
        let device = crate::host_device::HostDevice {
            id: "0123456789abcdef".into(),
            name: "James's Mac mini".into(),
            model: "Mac mini".into(),
            kind: Some("desktop".into()),
        };
        let lending = ws_host::register_frame(
            &["browser".to_string(), "shell".to_string()],
            "remote-workspace-3",
            Some(&shell),
            Some(&device),
        );
        assert!(matches!(
            serde_json::from_str::<ClientMsg>(&lending).unwrap(),
            ClientMsg::HostRegister { shell: Some(ref s), device: Some(ref d), .. }
                if *s == shell && *d == device
        ));
        let order = serde_json::to_value(ServerMsg::HostTunnel {
            tunnel_id: "t9".into(),
            client_key: "ssh-ed25519 BBBB".into(),
        })
        .unwrap();
        assert_eq!(
            ws_host::parse_tunnel(&order),
            Some(("t9".to_string(), "ssh-ed25519 BBBB".to_string()))
        );
        assert_eq!(ws_host::parse_tunnel(&serde_json::json!({"type": "pong"})), None);
        assert!(matches!(
            serde_json::from_str::<ClientMsg>(&ws_host::tunnel_result_frame("t9", "no")).unwrap(),
            ClientMsg::HostTunnelResult { ref tunnel_id, error: Some(ref e) }
                if tunnel_id == "t9" && e == "no"
        ));
        assert_eq!(
            ws_host::tunnel_url("wss://a.example/ws/events", "t9"),
            "wss://a.example/ws/host-tunnel?id=t9"
        );
        let result = ws_host::result_frame(9, serde_json::json!({"tabs": []}));
        assert!(matches!(
            serde_json::from_str::<ClientMsg>(&result).unwrap(),
            ClientMsg::HostResult { call_id: 9, .. }
        ));
        assert!(matches!(
            serde_json::from_str::<ClientMsg>(ws_host::FOCUS_FRAME).unwrap(),
            ClientMsg::HostFocus
        ));

        let call = BridgeCall::Browser(BrowserCall::Snapshot {
            tab_id: "t1".into(),
            max_chars: Some(5),
        });
        let frame = serde_json::to_value(ServerMsg::HostCall {
            call_id: 4,
            call: call.clone(),
        })
        .unwrap();
        assert_eq!(ws_host::parse_call(&frame), Some((4, Some(call))));
        // A method this app does not know is still a call to answer.
        let newer = serde_json::json!({
            "type": "host_call",
            "call_id": 5,
            "call": {"tool": "browser", "call": {"method": "from_the_future"}}
        });
        assert_eq!(ws_host::parse_call(&newer), Some((5, None)));
        assert_eq!(
            ws_host::parse_call(&serde_json::json!({"type": "pong"})),
            None
        );
        let stop = serde_json::to_value(ServerMsg::HostStop { at: 7 });
        assert_eq!(ws_host::parse_stop(&stop.unwrap()), Some(7));
        assert_eq!(ws_host::parse_stop(&order), None);
    }

    /// A host that lent again after a stop says so in its registration, as
    /// the server reads it.
    #[tokio::test]
    async fn a_registration_after_lending_again_names_the_stop() {
        use crate::web::ws_attach::ClientMsg;
        struct LentAgain;
        #[async_trait::async_trait]
        impl ws_host::WsHost for LentAgain {
            async fn capabilities(&self) -> Vec<String> {
                vec!["browser".to_string()]
            }

            fn window(&self) -> String {
                "remote-workspace-3".to_string()
            }

            async fn dispatch(&self, _call: BridgeCall) -> serde_json::Value {
                serde_json::Value::Null
            }

            async fn relent(&self) -> Option<i64> {
                Some(7)
            }
        }
        let register = ws_host::registration(&LentAgain, false).await;
        assert!(matches!(
            serde_json::from_str::<ClientMsg>(&register).unwrap(),
            ClientMsg::HostRegister {
                relent: Some(7),
                ..
            }
        ));
    }

    #[test]
    fn only_a_server_info_naming_host_ssh_takes_shells() {
        let info = serde_json::to_value(crate::web::ws_attach::ServerMsg::ServerInfo(
            crate::compat::server_info(),
        ))
        .unwrap();
        assert!(ws_host::server_takes_shells(&info));
        assert!(!ws_host::server_takes_shells(&serde_json::json!({
            "type": "server_info", "features": ["host_bridge_ws"]
        })));
    }

    #[test]
    fn only_a_server_info_naming_the_feature_takes_hosts() {
        let info = serde_json::to_value(crate::web::ws_attach::ServerMsg::ServerInfo(
            crate::compat::server_info(),
        ))
        .unwrap();
        assert!(ws_host::server_takes_hosts(&info));
        assert!(!ws_host::server_takes_hosts(&serde_json::json!({
            "type": "server_info", "features": ["cowork_info"]
        })));
        assert!(!ws_host::server_takes_hosts(
            &serde_json::json!({"type": "server_info"})
        ));
        assert!(!ws_host::server_takes_hosts(&serde_json::json!({
            "channel": "server_info", "features": ["host_bridge_ws"]
        })));
    }
}
