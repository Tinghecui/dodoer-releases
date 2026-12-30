//! Remote-workspace IPC proxy.
//!
//! When a desktop window is opened against a remote codeg-server, every API
//! call and WebSocket event for that connection is funnelled through Rust
//! commands defined here. The webview never opens an HTTP/WS connection to
//! the remote host directly — that path is blocked by the Tauri webview's
//! secure-context mixed-content rules whenever the remote URL is plain
//! `http://`. Routing through Rust (reqwest + tokio-tungstenite) bypasses
//! those rules and gives us a single place to manage auth, reconnect, and
//! per-window event isolation.
//!
//! ## Isolation contract
//!
//! - Different `connection_id`s use distinct Tauri event channels
//!   (`remote-ws-event-{id}`) AND distinct background WS tasks. Two remote
//!   workspaces opened side-by-side never mix events.
//! - Within one `connection_id`, multiple webviews (main + remote-settings
//!   child window, etc.) share **one** underlying WS connection but each
//!   event is dispatched only to the webview labels that have explicitly
//!   subscribed. We never `app.emit(...)` globally — every emit is
//!   `app.emit_to(EventTarget::webview(label), ...)`.
//! - When the last subscriber for a connection unsubscribes (or its window
//!   is destroyed), the WS task shuts down and the entry is removed from
//!   the proxy state.
//!
//! The whole module is gated to `feature = "tauri-runtime"` via `mod.rs`;
//! the inner-attribute form here would duplicate the predicate.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine as _,
};
use futures_util::{SinkExt, Stream, StreamExt};
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::TokioIo;
use sea_orm::DatabaseConnection;
use serde_json::Value;
use tauri::{AppHandle, Emitter, EventTarget, State, WebviewWindow};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch, Mutex, RwLock};
use tokio_tungstenite::tungstenite::{
    client::IntoClientRequest,
    error::UrlError,
    handshake::client::{Request, Response},
    http::{HeaderMap, HeaderValue, Uri},
    Error as WsError, Message,
};
use tokio_util::sync::CancellationToken;
use tower_service::Service;

/// Outbound mpsc capacity per remote WS. Bounded so a runaway frontend
/// cannot exhaust memory by piling client-→-server messages, but generous
/// enough to absorb a brief handshake burst (multiple attaches firing at
/// the same moment when the user opens several conversation tabs).
const OUTBOUND_CAPACITY: usize = 64;

/// Maximum time `remote_ws_send_text` will wait for the outbound mpsc to
/// accept a frame before failing. Under sustained backpressure we'd rather
/// surface the failure to the JS side (which can reissue attaches) than
/// silently drop or block the Tauri command worker indefinitely.
const OUTBOUND_SEND_TIMEOUT: Duration = Duration::from_secs(2);

use crate::app_error::{
    AppCommandError, AppErrorCode, UPLOAD_I18N_KEY_NOT_A_FILE, UPLOAD_I18N_KEY_TOO_LARGE,
};
use crate::db::service::remote_workspace_connection_service;
use crate::db::AppDatabase;
use crate::host_bridge::ws_host::{self, TunnelDial, WsHost};
use crate::models::{RemoteWorkspaceConnectionInfo, ToHeaderMap};
use crate::workspace_transfer::{
    TransferDirection, TransferState, WorkspaceTransferManager, WorkspaceTransferProgress,
    WORKSPACE_TRANSFER_PROGRESS_EVENT,
};

/// Default HTTP request timeout. Long enough to survive remote ACP prompts
/// (which can stream for a while) but bounded so a hung remote can't lock a
/// webview indefinitely. Matches the JS-side `WEB_CALL_TIMEOUT_MS` ceiling
/// for unannotated requests. Callers that need more (e.g. the 60s ACP
/// `acp_describe_agent_options` probe) pass an explicit `timeout_ms` to
/// `remote_http_call`, which then uses `RequestBuilder::timeout` to override
/// this default for that single request.
///
/// Cowork fork: on the shared clients this is a read timeout (no bytes for
/// 30s), not a deadline for the whole exchange. A conversation whose last
/// turns hold pasted screenshots answers `get_folder_conversation` with
/// several MB of base64; over a slow or lossy link that body takes more than
/// 30s to arrive, the deadline cut it off mid-body, and the session showed
/// "error decoding response body" on every reload. A hung remote still fails
/// after 30s of silence; [`HTTP_TIMEOUT_MAX`] bounds a remote that trickles.
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);

/// Upper bound on per-request timeout overrides. Caps how much a caller can
/// extend the default — protects against a buggy / malicious JS caller
/// supplying a huge value and locking a Tauri command worker on a hung
/// remote. 10 minutes is comfortably above every existing override (the
/// longest today is 70s for `describeAgentOptions`).
const HTTP_TIMEOUT_MAX: Duration = Duration::from_secs(600);

const WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const WS_SEND_TIMEOUT: Duration = Duration::from_secs(8);
/// #3446：远端连接 5 秒 ping 一次、20 秒什么都没收到就算断（断网后约 20 秒
/// 出「正在重连」）；重连后会自动补齐，弱网偶尔多重连一次代价很小。
const WS_PING_INTERVAL: Duration = Duration::from_secs(5);
const WS_SILENCE_LIMIT: Duration = Duration::from_secs(20);
/// #3378：本机子进程那条连接走回环，没有网络抖动，没回应就是真卡住了：
/// 心跳更勤、静默上限更短，本机窗口约 20 秒内就能出「正在重连」。
const LOCAL_WS_PING_INTERVAL: Duration = Duration::from_secs(5);
const LOCAL_WS_SILENCE_LIMIT: Duration = Duration::from_secs(15);

/// 事件 WebSocket 的心跳：多久 ping 一次、多久没收到东西算断。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct WsHeartbeat {
    ping_interval: Duration,
    silence_limit: Duration,
}

/// 按连接取心跳：本机子进程 5/15 秒，远端服务器 5/20 秒。
fn ws_heartbeat(connection_id: i32) -> WsHeartbeat {
    if connection_id == crate::local_daemon::LOCAL_CONNECTION_ID {
        WsHeartbeat {
            ping_interval: LOCAL_WS_PING_INTERVAL,
            silence_limit: LOCAL_WS_SILENCE_LIMIT,
        }
    } else {
        WsHeartbeat {
            ping_interval: WS_PING_INTERVAL,
            silence_limit: WS_SILENCE_LIMIT,
        }
    }
}

/// Exponential backoff bounds for WS reconnect. 1s/2s/4s/8s/16s/32s.
const WS_BACKOFF_INITIAL_SECS: u64 = 1;
const WS_BACKOFF_MAX_SECS: u64 = 32;

/// MUST match the values in `src-tauri/src/web/auth.rs` and
/// `src/lib/transport/ws-auth.ts`. The server's auth middleware reads the
/// `sec-websocket-protocol` header looking for `codeg-token.{base64url}`.
const WS_EVENT_PROTOCOL: &str = "codeg-events";
const WS_TOKEN_PROTOCOL_PREFIX: &str = "codeg-token.";
const WS_EVENTS_PATH: &str = "/ws/events";

/// Internal Tauri-event channels emitted by this proxy. The frontend
/// `RemoteDesktopTransport` reserves these names. MUST match the
/// equivalents in `src/lib/transport/constants.ts` and the
/// `__disconnected__` / `__unauthorized__` literals in
/// `src/lib/transport/remote-desktop-transport.ts`.
const WS_READY_CHANNEL: &str = "__ready__";

/// Cowork fork: answers to `host_call`s waiting for the socket. Calls are
/// few (an agent's browser tools) and each waits for its own answer.
const HOST_OUT_CAPACITY: usize = 16;
const WS_DISCONNECTED_CHANNEL: &str = "__disconnected__";
const WS_UNAUTHORIZED_CHANNEL: &str = "__unauthorized__";

/// One entry per active remote `connection_id` with at least one webview
/// subscribed.
struct WsTaskEntry {
    /// subscription_id (opaque string generated by the JS transport) →
    /// subscriber metadata. Using an opaque ID as the key means two concurrent
    /// transports for the same label never collide: each has its own key, so a
    /// stale unsubscribe from an old transport only removes its own entry and
    /// cannot affect a new transport that reused the same label.
    /// Fan-out deduplicates labels so a label shared by two subscriptions
    /// (shouldn't happen in practice) still receives only one copy per frame.
    subscribers: Mutex<HashMap<String, WsSubscriber>>,
    /// True only after the current underlying WebSocket has emitted `__ready__`.
    ready: RwLock<bool>,
    /// Signals the background WS task to exit.
    shutdown_tx: watch::Sender<bool>,
    /// Outbound text messages to forward over the WS to the remote server.
    /// Used by the attach protocol (Phase 4a) so a Tauri frontend can send
    /// `attach`/`detach`/`ping` frames through the proxy without owning the
    /// WS itself. Frames are dropped (with a warning log) when the WS is
    /// not currently OPEN — the JS-side `RemoteEventStream` re-issues
    /// attach frames on every `__ready__` so a transient WS gap is recovered
    /// automatically.
    outbound_tx: mpsc::Sender<String>,
    /// Cowork fork: the server on the current socket takes this app as a
    /// host for its agents' browser calls (`server_info` named
    /// `host_bridge_ws`), and the app has registered. Cleared on every new
    /// socket until the server says so again.
    lends_host: std::sync::atomic::AtomicBool,
    /// #1842：当前这条底层连接的编号，同一个任务里每连上一次加 1（从 1
    /// 开始，0 = 还没连上过）。给新窗口补发「已连上」时带上它。
    connection_seq: std::sync::atomic::AtomicU64,
    /// #3448：连接在「管理服务器」里改了地址、令牌或请求头，加 1。连着的
    /// 底层连接断开，马上按存着的新连接重连；正在退避等重试的也不再等。
    redial: watch::Sender<u64>,
}

/// #1842：代理在「已连上」「断线」帧顶层加的连接编号字段。界面
/// （`remote-desktop-transport.ts`）看到编号变了就一定按重连处理。
const WS_CONNECTION_SEQ_KEY: &str = "connectionSeq";

#[derive(Clone)]
struct WsSubscriber {
    label: String,
    window_instance_id: String,
}

/// Matches `reqwest`'s own default redirect bound.
const MAX_REMOTE_REDIRECTS: usize = 10;

/// Two URLs reach the same server over the same kind of channel.
///
/// Scheme, host and port — a true origin, one notch stricter than the host-and-
/// port test `reqwest` uses to decide whether to strip `Authorization`. The
/// extra notch is the point: on a connection configured as `https://box:8443`,
/// a hop to `http://box:8443` keeps reqwest's host and port identical, so its
/// rule would allow it and put the connection's credentials on the wire in
/// plaintext. Refusing a scheme change costs only the `http` → `https` upgrade
/// on an identical explicit port, which is a URL the user can simply configure.
fn same_remote_origin(a: &reqwest::Url, b: &reqwest::Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

/// `host:port` for an error message. The port is not decoration: two ports on
/// one host are two origins here, and "refused a redirect off 127.0.0.1 to
/// 127.0.0.1" would read as a bug.
fn origin_label(url: &reqwest::Url) -> String {
    match (url.host_str(), url.port_or_known_default()) {
        (Some(host), Some(port)) => format!("{host}:{port}"),
        (Some(host), None) => host.to_string(),
        _ => url.as_str().to_string(),
    }
}

/// Redirect policy for every request that carries a connection's credentials.
///
/// `reqwest` already drops `Authorization` once a redirect crosses to another
/// host, so such a hop could only ever have come back 401 anyway. What it does
/// not know to drop is the connection's custom headers, which are credentials
/// of exactly the same kind — a Cloudflare Access service token, a proxy
/// secret. Refusing the hop keeps them on the host the user configured, and
/// turns what would have been a confusing 401 into a message that names the
/// problem. Same-host redirects still follow, under reqwest's own bound.
pub(crate) fn connection_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        let Some(previous) = attempt.previous().last() else {
            return attempt.follow();
        };
        if !same_remote_origin(previous, attempt.url()) {
            let message = format!(
                "refused a redirect off {} to {}: it would hand the connection's \
                 custom headers to another host",
                origin_label(previous),
                origin_label(attempt.url()),
            );
            return attempt.error(message);
        }
        // `>` not `>=`, to land on the same count `Policy::limited` allows.
        if attempt.previous().len() > MAX_REMOTE_REDIRECTS {
            return attempt.error(format!("more than {MAX_REMOTE_REDIRECTS} redirects"));
        }
        attempt.follow()
    })
}

/// Flatten a failed request into a detail string worth showing.
///
/// `reqwest`'s own `Display` stops at the outermost layer — "error following
/// redirect for url (…)", "error sending request for url (…)" — which is
/// precisely the layer that carries no reason. Everything worth reading is in
/// the source chain: the redirect refusal above, the connect error, the TLS
/// failure. Without this the host-pinning error reaches the user as a bare
/// "error following redirect" and looks like a bug rather than a decision.
///
/// Cowork fork: when the request never got past the proxy, the detail starts
/// by saying so — the chain alone ("tunnel error: failed to create underlying
/// connection: … Connection refused") reads like the server is down.
pub(crate) fn request_error_detail(err: &reqwest::Error) -> String {
    let mut detail = err.to_string();
    let mut source: Option<&(dyn std::error::Error + 'static)> = std::error::Error::source(err);
    while let Some(cause) = source {
        detail.push_str(": ");
        detail.push_str(&cause.to_string());
        source = cause.source();
    }
    if proxy_unreachable(&detail) {
        let proxy = env_proxy_label(&crate::network::proxy::current_proxy_env_vars());
        return format!("{}: {detail}", proxy_unreachable_hint(proxy.as_deref()));
    }
    detail
}

/// Cowork fork: the request went to a proxy and could not connect to the proxy
/// itself — typically a system or app proxy left pointing at a local proxy app
/// that is no longer running. hyper-util's `TunnelError::ConnectFailed`, the
/// HTTPS-through-HTTP-proxy path; matched on its message because the type's
/// path depends on hyper-util features we don't enable ourselves.
fn proxy_unreachable(detail: &str) -> bool {
    detail.contains("tunnel error: failed to create underlying connection")
}

/// The proxy an `https://` request takes from the env (the app's proxy
/// setting writes it there), without credentials. `None` when the env names
/// none — the proxy then came from the system settings.
fn env_proxy_label(vars: &[(String, String)]) -> Option<String> {
    let value = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]
        .iter()
        .find_map(|key| vars.iter().find(|(k, _)| k == key).map(|(_, v)| v))?;
    match reqwest::Url::parse(value) {
        Ok(mut url) if url.has_host() => {
            let _ = url.set_username("");
            let _ = url.set_password(None);
            Some(url.as_str().trim_end_matches('/').to_string())
        }
        // A scheme-less `host:port` from the environment (`localhost:7890`
        // even parses, as a scheme and a path): shown as written, unless it
        // carries credentials.
        _ if !value.contains('@') => Some(value.clone()),
        _ => Some("(an address with credentials that does not parse)".to_string()),
    }
}

fn proxy_unreachable_hint(env_proxy: Option<&str>) -> String {
    match env_proxy {
        Some(proxy) => format!(
            "cannot reach the proxy {proxy} (Settings → Proxy, or *_PROXY in the \
             environment the app was started with) — is the proxy app running?"
        ),
        None => "cannot reach the proxy set in the system's network settings — is the \
                 proxy app running?"
            .to_string(),
    }
}

/// Tauri-managed singleton.
pub struct RemoteProxyState {
    tasks: Mutex<HashMap<i32, Arc<WsTaskEntry>>>,
    destroyed_window_instances: Mutex<HashSet<String>>,
    /// Cowork fork: the two clients that go through the user's proxy, built
    /// on first use and rebuilt when the proxy changes (`proxied`).
    proxied: std::sync::RwLock<Option<ProxiedClients>>,
    /// Cowork fork: the same two, never through a proxy, for loopback URLs.
    loopback_http: reqwest::Client,
    loopback_workspace_http: reqwest::Client,
    /// 和 `loopback_http` 一样，但不设读超时，见 [`ProxiedClients::long_http`]。
    loopback_long_http: reqwest::Client,
}

/// Cowork fork: the clients a remote request goes out on, and the proxy env
/// they were built under.
///
/// reqwest settles a client's proxy once, when it is built: the `*_PROXY` env
/// and, on macOS, the system proxy. Built in `RemoteProxyState::new` they
/// came before `init_proxy_from_db` (the state is `manage`d before `setup`
/// runs), so the app's own proxy setting never reached a remote workspace, and
/// changing it — or turning off a system proxy whose app had quit — took a
/// restart. Same scheme as `forge::http_client`.
struct ProxiedClients {
    fingerprint: Vec<(String, String)>,
    http: reqwest::Client,
    workspace_http: reqwest::Client,
    /// 给调用方标了比 [`HTTP_TIMEOUT`] 更长的 `timeout_ms` 的请求用（#2092）：
    /// 不设读超时，总时长由 `call_api` 按请求限住。读超时只能设在客户端上，
    /// 建项目时远端装依赖好几分钟一个字节都不回，`http` 30 秒就断了。
    long_http: reqwest::Client,
}

impl ProxiedClients {
    fn build(fingerprint: Vec<(String, String)>) -> Self {
        Self {
            fingerprint,
            http: reqwest::Client::builder()
                .read_timeout(HTTP_TIMEOUT)
                .timeout(HTTP_TIMEOUT_MAX)
                .redirect(connection_redirect_policy())
                .build()
                .expect("failed to build reqwest client for remote proxy"),
            long_http: reqwest::Client::builder()
                .timeout(HTTP_TIMEOUT_MAX)
                .redirect(connection_redirect_policy())
                .build()
                .expect("failed to build long reqwest client for remote proxy"),
            workspace_http: reqwest::Client::builder()
                .redirect(connection_redirect_policy())
                .build()
                .expect("failed to build reqwest workspace client for remote proxy"),
        }
    }
}

/// Every env var a reqwest client samples its proxy from at build time.
fn proxy_fingerprint() -> Vec<(String, String)> {
    let mut fingerprint = crate::network::proxy::current_proxy_env_vars();
    fingerprint.extend(crate::network::proxy::current_no_proxy_env_vars());
    fingerprint
}

impl RemoteProxyState {
    pub fn new() -> Self {
        Self {
            tasks: Mutex::new(HashMap::new()),
            destroyed_window_instances: Mutex::new(HashSet::new()),
            proxied: std::sync::RwLock::new(None),
            loopback_http: reqwest::Client::builder()
                .read_timeout(HTTP_TIMEOUT)
                .timeout(HTTP_TIMEOUT_MAX)
                .redirect(connection_redirect_policy())
                .no_proxy()
                .build()
                .expect("failed to build loopback reqwest client for remote proxy"),
            loopback_long_http: reqwest::Client::builder()
                .timeout(HTTP_TIMEOUT_MAX)
                .redirect(connection_redirect_policy())
                .no_proxy()
                .build()
                .expect("failed to build loopback long reqwest client for remote proxy"),
            loopback_workspace_http: reqwest::Client::builder()
                .redirect(connection_redirect_policy())
                .no_proxy()
                .build()
                .expect("failed to build loopback reqwest workspace client for remote proxy"),
        }
    }

    /// The client for `url`: a loopback address — the app's own daemon
    /// (`local_daemon`), or a server behind an SSH tunnel — never goes
    /// through the user's proxy (reqwest does not bypass loopback for
    /// `HTTP_PROXY`, so `127.0.0.1` would be sent to the proxy).
    fn http_for(&self, url: &str) -> reqwest::Client {
        if is_loopback_url(url) {
            self.loopback_http.clone()
        } else {
            self.proxied(|clients| &clients.http)
        }
    }

    /// [`Self::http_for`] without the 30s read timeout, for a request that
    /// carries its own longer deadline (`call_api`).
    fn long_http_for(&self, url: &str) -> reqwest::Client {
        if is_loopback_url(url) {
            self.loopback_long_http.clone()
        } else {
            self.proxied(|clients| &clients.long_http)
        }
    }

    fn workspace_http_for(&self, url: &str) -> reqwest::Client {
        if is_loopback_url(url) {
            self.loopback_workspace_http.clone()
        } else {
            self.proxied(|clients| &clients.workspace_http)
        }
    }

    /// One of the proxied clients, rebuilt first when the proxy env has
    /// changed since it was built (the app's proxy setting writes the env).
    fn proxied(&self, pick: fn(&ProxiedClients) -> &reqwest::Client) -> reqwest::Client {
        let fingerprint = proxy_fingerprint();
        if let Ok(guard) = self.proxied.read() {
            if let Some(clients) = guard.as_ref().filter(|c| c.fingerprint == fingerprint) {
                return pick(clients).clone();
            }
        }
        let clients = ProxiedClients::build(fingerprint);
        let client = pick(&clients).clone();
        if let Ok(mut guard) = self.proxied.write() {
            *guard = Some(clients);
        }
        client
    }

    /// [`request_error_detail`] for a request sent on [`Self::http_for`] or
    /// [`Self::workspace_http_for`]. When the proxy itself could not be
    /// reached, the clients are dropped so the next request reads the proxy
    /// afresh: a macOS system proxy is not in the env, so turning one off
    /// would otherwise go unseen until a restart.
    fn request_failed(&self, err: &reqwest::Error) -> String {
        let detail = request_error_detail(err);
        if proxy_unreachable(&detail) {
            if let Ok(mut guard) = self.proxied.write() {
                *guard = None;
            }
        }
        detail
    }

    /// Register a forced-close cleanup hook for a concrete Tauri webview
    /// instance. This runs from window creation time, before frontend code can
    /// issue `remote_ws_subscribe`, so even a window destroyed while the
    /// subscribe invoke is still queued gets a tombstone before any late
    /// subscription insert can land.
    pub fn register_window_instance_cleanup(
        self: &Arc<Self>,
        window: &WebviewWindow,
        window_instance_id: String,
    ) {
        let proxy = self.clone();
        let label = window.label().to_string();
        window.on_window_event(move |event| {
            if !matches!(event, tauri::WindowEvent::Destroyed) {
                return;
            }
            let proxy = proxy.clone();
            let label = label.clone();
            let window_instance_id = window_instance_id.clone();
            tauri::async_runtime::spawn(async move {
                proxy
                    .mark_window_instance_destroyed(&label, &window_instance_id)
                    .await;
            });
        });
    }

    /// #3448：这个连接刚改过地址、令牌或请求头。开着的事件连接断开、按存着的
    /// 新连接重连（界面收到断线、再连上，照常重新 attach、补齐），窗口不用关。
    /// 没有开着的事件连接就什么都不做：下次订阅本来就读新的。
    pub async fn redial(&self, connection_id: i32) {
        if let Some(entry) = self.tasks.lock().await.get(&connection_id) {
            entry.redial.send_modify(|n| *n = n.wrapping_add(1));
        }
    }

    /// Remove one subscription by its opaque ID. Shuts down the WS task if
    /// no subscribers remain. A stale unsubscribe from a destroyed transport
    /// only removes its own ID and cannot affect any other transport.
    async fn remove_subscription(self: &Arc<Self>, connection_id: i32, subscription_id: &str) {
        let shutdown_tx = {
            let mut tasks = self.tasks.lock().await;
            let entry = match tasks.get(&connection_id) {
                Some(e) => e.clone(),
                None => return,
            };
            let mut subs = entry.subscribers.lock().await;
            subs.remove(subscription_id);
            if subs.is_empty() {
                tasks.remove(&connection_id);
                Some(entry.shutdown_tx.clone())
            } else {
                None
            }
        };
        if let Some(tx) = shutdown_tx {
            let _ = tx.send(true);
        }
    }

    /// Remove all subscriptions owned by the destroyed window instance. This
    /// is the forced-close fallback when the JS transport cannot call
    /// `remote_ws_unsubscribe`. The instance ID is generated before the window
    /// loads and carried through the URL, so a new window that reuses the same
    /// label has a different ID and is never touched by stale cleanup.
    async fn mark_window_instance_destroyed(
        self: &Arc<Self>,
        label: &str,
        window_instance_id: &str,
    ) {
        let shutdown_txs = {
            let mut destroyed = self.destroyed_window_instances.lock().await;
            destroyed.insert(window_instance_id.to_string());
            let mut tasks = self.tasks.lock().await;
            let connection_ids: Vec<i32> = tasks.keys().copied().collect();
            let mut shutdown_txs = Vec::new();

            for connection_id in connection_ids {
                let entry = match tasks.get(&connection_id) {
                    Some(e) => e.clone(),
                    None => continue,
                };
                let mut subs = entry.subscribers.lock().await;
                subs.retain(|_, sub| {
                    sub.label != label || sub.window_instance_id != window_instance_id
                });
                let is_empty = subs.is_empty();
                drop(subs);
                if is_empty {
                    if let Some(stored) = tasks.get(&connection_id) {
                        if Arc::ptr_eq(stored, &entry) {
                            tasks.remove(&connection_id);
                            shutdown_txs.push(entry.shutdown_tx.clone());
                        }
                    }
                }
            }
            shutdown_txs
        };
        for tx in shutdown_txs {
            let _ = tx.send(true);
        }
    }
}

impl Default for RemoteProxyState {
    fn default() -> Self {
        Self::new()
    }
}

// ─── HTTP proxy command ────────────────────────────────────────────────

/// The connection `connection_id` names: a saved remote workspace, or —
/// Cowork fork — the app's own child daemon
/// ([`LOCAL_CONNECTION_ID`](crate::local_daemon::LOCAL_CONNECTION_ID)), at
/// whatever address it answers on now.
async fn lookup_connection(
    db: &DatabaseConnection,
    connection_id: i32,
) -> Result<Option<crate::models::remote_workspace_connection::RemoteWorkspaceConnectionInfo>, AppCommandError>
{
    if connection_id == crate::local_daemon::LOCAL_CONNECTION_ID {
        return crate::local_daemon::connection_info()
            .await
            .map_err(|e| AppCommandError::network("Local daemon unavailable").with_detail(e));
    }
    remote_workspace_connection_service::get(db, connection_id)
        .await
        .map_err(AppCommandError::db)
}

/// Whether `url` names this machine's loopback.
fn is_loopback_url(url: &str) -> bool {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|u| {
            u.host().map(|h| match h {
                url::Host::Domain(d) => d.eq_ignore_ascii_case("localhost"),
                url::Host::Ipv4(ip) => ip.is_loopback(),
                url::Host::Ipv6(ip) => ip.is_loopback(),
            })
        })
        .unwrap_or(false)
}

/// Forward an HTTP API call to the remote codeg-server identified by
/// `connection_id`. The frontend's `RemoteDesktopTransport.call(cmd, args)`
/// delegates to this; it never opens a fetch from the webview.
///
/// Error mapping:
///
/// - HTTP 401 → `AppErrorCode::AuthenticationFailed` ("token expired"). The
///   frontend recognises this code and surfaces the connection-expired UI
///   in just the calling window — by design we don't broadcast to siblings.
/// - Other non-2xx with a structured `AppCommandError` body → forwarded
///   verbatim so the original `code` / `message` / `i18n_key` /
///   `i18n_params` reach the caller intact. This preserves the i18n
///   pipeline across the proxy boundary.
/// - Other non-2xx without a structured body → wrapped as
///   `NetworkError` with the raw body in `detail`.
/// - Connect / read errors → wrapped as `NetworkError`.
#[tauri::command]
pub async fn remote_http_call(
    db: State<'_, AppDatabase>,
    proxy: State<'_, Arc<RemoteProxyState>>,
    connection_id: i32,
    command: String,
    args: Option<Value>,
    timeout_ms: Option<u64>,
) -> Result<Value, AppCommandError> {
    let conn = lookup_connection(&db.conn, connection_id)
        .await?
        .ok_or_else(|| {
            AppCommandError::not_found(format!("Remote connection {connection_id} not found"))
        })?;
    call_api(&proxy, &conn, &command, args, timeout_ms).await
}

/// One API call to `conn`'s server, with its token and custom headers: what
/// [`remote_http_call`] does once it has the connection. Cowork fork: also how
/// the app sends its own crash reports (`crate::crash_report`).
pub(crate) async fn call_api(
    proxy: &RemoteProxyState,
    conn: &RemoteWorkspaceConnectionInfo,
    command: &str,
    args: Option<Value>,
    timeout_ms: Option<u64>,
) -> Result<Value, AppCommandError> {
    let url = format!(
        "{}/api/{}",
        conn.base_url.trim_end_matches('/'),
        command.trim_start_matches('/')
    );

    let body = args.unwrap_or(Value::Object(serde_json::Map::new()));

    // Per-request override beats the client-wide 30s default. Used by the
    // ACP probe path (`describeAgentOptions`) whose backend deadline is
    // longer than 30s — without this override, reqwest would abort here
    // before the backend can return its structured `ProbeTimedOut`.
    // Cowork fork: 30 秒是共用客户端上的读超时，按请求改不掉；要等得更久的
    // （建项目时远端装依赖，几分钟不回字节，#2092）换不设读超时的客户端。
    let timeout = timeout_ms.map(|ms| Duration::from_millis(ms).min(HTTP_TIMEOUT_MAX));
    let client = match timeout {
        Some(t) if t > HTTP_TIMEOUT => proxy.long_http_for(&url),
        _ => proxy.http_for(&url),
    };
    let mut request = client
        .post(&url)
        .bearer_auth(conn.token.trim())
        .headers(conn.headers.to_header_map())
        .json(&body);
    // Cowork fork: a message says which computer the person is at, for the
    // server's device card (`web::working_device`). Nothing else does.
    if command.trim_start_matches('/') == "acp_prompt" {
        if let Some(device) = crate::host_device::this_device() {
            request = request.header(crate::web::working_device::HEADER, device.id);
        }
    }
    if let Some(t) = timeout {
        request = request.timeout(t);
    }
    let response = request.send().await.map_err(|e| {
        AppCommandError::network("Remote HTTP request failed").with_detail(proxy.request_failed(&e))
    })?;

    let status = response.status();

    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(token_rejected());
    }

    if !status.is_success() {
        let raw_body = response.text().await.unwrap_or_default();
        return Err(remote_http_error(status, raw_body));
    }

    // The whole chain: a body cut off by a timeout or a dropped connection
    // reads only "error decoding response body" at the top level.
    response.json::<Value>().await.map_err(|e| {
        AppCommandError::network("Failed to parse remote response")
            .with_detail(request_error_detail(&e))
    })
}

/// 远端拒绝了这个窗口的口令（HTTP 401）时打的标记，放在 `i18n_params.reason`。
/// 远端某条命令自己登录失败（git 推送、provider 的 key 不对）回的是 422，
/// `code` 也是 `authentication_failed`，但不带这个标记，前端据此不登出窗口。
const REMOTE_TOKEN_REJECTED: &str = "remote_token_rejected";

/// 远端回 401：这个窗口的口令被拒（codeg-server 或它前面的 nginx / 门户回的都算）。
/// 标记不放 `detail`：前端有 `detail` 就拿它当正文显示。
fn token_rejected() -> AppCommandError {
    let mut error = AppCommandError::authentication_failed("Remote Workspace token is invalid");
    error.i18n_params = Some(BTreeMap::from([(
        "reason".to_string(),
        REMOTE_TOKEN_REJECTED.to_string(),
    )]));
    error
}

// ─── Multipart upload proxy ───────────────────────────────────────────

/// Hard ceiling for `read_local_file_for_upload`. Mirrors the server-side
/// `UPLOAD_MAX_BYTES` in `web/handlers/files.rs`; kept here as a local
/// constant so this command can reject oversize reads *before* incurring
/// the file I/O cost — the remote `/api/upload_attachment` enforces the
/// same cap regardless, but a 100 MB read followed by a base64 encode and
/// an IPC trip would be a noticeable waste compared to early rejection.
const UPLOAD_MAX_BYTES: u64 = 20 * 1024 * 1024;

/// Maximum tolerated base64 payload length, pre-decode. Exactly
/// `ceil(UPLOAD_MAX_BYTES / 3) * 4` — that formula already accounts for
/// padding to the nearest 4-byte boundary, so a legitimate envelope of
/// exactly `UPLOAD_MAX_BYTES` raw bytes always fits. The current
/// frontend encoders (`btoa` for Web, `STANDARD.encode` for the Rust
/// `read_local_file_for_upload` side) emit clean base64 with no embedded
/// whitespace, so in practice the formula is exact. The `+ 4` slack is
/// one extra padded quad of headroom for a hypothetical future encoder
/// that appends a trailing `=`/`\n` (RFC 4648 explicitly permits
/// optional trailing CRLF). It is *not* load-bearing for any current
/// caller — the post-decode `bytes.len() > UPLOAD_MAX_BYTES` check
/// downstream is the authoritative guard, this constant only exists to
/// reject obviously oversized envelopes before allocating a `Vec<u8>`
/// the size of the base64 string. Used as a fast guard before
/// `STANDARD.decode` allocates.
const REMOTE_UPLOAD_MAX_BASE64_LEN: usize = {
    let raw = UPLOAD_MAX_BYTES as usize;
    raw.div_ceil(3) * 4 + 4
};

fn upload_i18n_params<const N: usize>(pairs: [(&str, String); N]) -> BTreeMap<String, String> {
    pairs.into_iter().map(|(k, v)| (k.to_string(), v)).collect()
}

/// Strip multipart-hostile bytes from a filename before handing it to
/// `reqwest::multipart::Part::file_name`. reqwest does not sanitize, and
/// a name containing CR/LF/`"`/`\` can inject extra `Content-Disposition`
/// headers (or simply corrupt the part boundary). Mirrors the server-side
/// `sanitize_upload_filename` in spirit but stays defensive — the server
/// will sanitize again when it stores the bytes, this layer just keeps
/// our outgoing multipart frame well-formed.
fn sanitize_upload_file_name(raw: &str) -> String {
    // Order matters: filter control chars first (which already covers
    // NUL, CR, LF, tab and the C1 range), then map the remaining
    // multipart-hostile punctuation. The mapped set is intentionally
    // small — we want to preserve user-visible filename content while
    // keeping the multipart frame parseable.
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .map(|c| match c {
            '"' | '\\' | '/' => '_',
            other => other,
        })
        .collect();
    let trimmed: String = cleaned.trim_matches(|c: char| c.is_whitespace()).into();
    let limited: String = trimmed.chars().take(255).collect();
    if limited.is_empty() {
        "file".to_string()
    } else {
        limited
    }
}

/// 上传内容超过大小上限：是调用方给的东西太大，回 `InvalidInput`（和服务器
/// 上传的「太大」一致），不报成 `IoError`。这几条命令前端走本机 IPC
/// （`getShellTransport()`），不经过远程代理那层的遥测，改的只是错误类别。
/// `detail` 里写实际比较的上限（base64 预检时是编码后的长度）；给界面
/// 文案的 `limit` 参数始终是原始字节上限。
fn upload_too_large_error(message: &str, size: u64, detail_limit: u64) -> AppCommandError {
    AppCommandError::invalid_input(message)
        .with_detail(format!("size={size} limit={detail_limit}"))
        .with_i18n(
            UPLOAD_I18N_KEY_TOO_LARGE,
            upload_i18n_params([
                ("size", size.to_string()),
                ("limit", UPLOAD_MAX_BYTES.to_string()),
            ]),
        )
}

/// Stream a local file into a base64-wrapped JSON envelope ready to be
/// passed to `remote_upload_attachment`. Two callers need this today: the
/// Tauri-native drag-drop path (which receives OS paths from the webview
/// drag handler) and a future "attach this local path" command palette.
///
/// Rejects anything larger than `UPLOAD_MAX_BYTES` with a structured
/// `InvalidInput` carrying the limit in `detail` so the frontend can format an
/// `attachUploadTooLarge` toast without round-tripping through the actual
/// upload endpoint.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFileForUpload {
    pub file_name: String,
    pub mime_type: Option<String>,
    pub size: u64,
    pub data_base64: String,
}

#[tauri::command]
pub async fn read_local_file_for_upload(
    path: String,
) -> Result<LocalFileForUpload, AppCommandError> {
    let path_buf = std::path::PathBuf::from(&path);
    // Use symlink_metadata + explicit `is_file()` so a webview-driven
    // invoke can't follow a `/tmp/symlink → /etc/shadow` into reading
    // anything outside the user's intent. The same guard rejects FIFOs
    // and device nodes — `tokio::fs::read` would otherwise block on a
    // FIFO until the writing side closes, hanging this command (and the
    // calling webview's drag-drop handler) indefinitely.
    let metadata = tokio::fs::symlink_metadata(&path_buf).await.map_err(|e| {
        AppCommandError::io_error("Failed to stat local file for upload")
            .with_detail(format!("{}: {e}", path_buf.display()))
    })?;
    if !metadata.file_type().is_file() {
        return Err(AppCommandError::io_error("Not a regular file")
            .with_detail(path_buf.display().to_string())
            .with_i18n(UPLOAD_I18N_KEY_NOT_A_FILE, BTreeMap::new()));
    }
    let size = metadata.len();
    if size > UPLOAD_MAX_BYTES {
        return Err(upload_too_large_error(
            "Local file exceeds the upload size limit",
            size,
            UPLOAD_MAX_BYTES,
        ));
    }
    let bytes = tokio::fs::read(&path_buf).await.map_err(|e| {
        AppCommandError::io_error("Failed to read local file for upload")
            .with_detail(format!("{}: {e}", path_buf.display()))
    })?;
    let file_name = path_buf
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let mime_type = guess_mime_from_path(&path_buf);
    Ok(LocalFileForUpload {
        file_name: sanitize_upload_file_name(&file_name),
        mime_type,
        size,
        data_base64: STANDARD.encode(&bytes),
    })
}

/// Forward a multipart upload (file bytes + optional session bucket) to the
/// remote codeg-server identified by `connection_id`. Sibling of
/// `remote_http_call`, but multipart-shaped — the JSON proxy can't carry
/// binary bodies, and webview `fetch` to a plain `http://` remote is
/// blocked by mixed-content rules, so we cannot have the frontend hit
/// `/api/upload_attachment` directly when running inside a Tauri webview.
///
/// Error mapping mirrors `remote_http_call`: 401 → `AuthenticationFailed`,
/// other non-2xx prefers a structured `AppCommandError` body (preserving
/// `i18n_key` for the user toast), else wraps in `NetworkError`.
#[tauri::command]
pub async fn remote_upload_attachment(
    db: State<'_, AppDatabase>,
    proxy: State<'_, Arc<RemoteProxyState>>,
    connection_id: i32,
    file_name: String,
    mime_type: Option<String>,
    session_id: Option<String>,
    data_base64: String,
) -> Result<Value, AppCommandError> {
    let conn = lookup_connection(&db.conn, connection_id)
        .await?
        .ok_or_else(|| {
            AppCommandError::not_found(format!("Remote connection {connection_id} not found"))
        })?;

    // Reject oversized payloads BEFORE allocating. The remote server
    // enforces the same cap on the decoded bytes, but a malicious /
    // buggy webview hitting this command directly would otherwise force
    // a `Vec<u8>` allocation roughly equal to the base64 length before
    // the cap fires server-side. Cap at `ceil(UPLOAD_MAX_BYTES * 4/3) +
    // padding slack` so a legitimate maximum-sized file (which encodes
    // to exactly `ceil(UPLOAD_MAX_BYTES / 3) * 4` bytes) always passes.
    if data_base64.len() > REMOTE_UPLOAD_MAX_BASE64_LEN {
        return Err(upload_too_large_error(
            "Upload payload exceeds the size limit",
            data_base64.len() as u64,
            REMOTE_UPLOAD_MAX_BASE64_LEN as u64,
        ));
    }
    let bytes = STANDARD.decode(data_base64.as_bytes()).map_err(|e| {
        AppCommandError::io_error("Failed to decode upload payload").with_detail(e.to_string())
    })?;
    // Belt-and-suspenders: decoded length must still respect the cap.
    // The base64 check above is a fast pre-filter; this guarantees that
    // any padding quirks can't squeeze through.
    if bytes.len() as u64 > UPLOAD_MAX_BYTES {
        return Err(upload_too_large_error(
            "Upload payload exceeds the size limit",
            bytes.len() as u64,
            UPLOAD_MAX_BYTES,
        ));
    }

    let mime = mime_type.unwrap_or_else(|| "application/octet-stream".to_string());
    // `reqwest::multipart::Part::file_name` does NOT strip CR/LF or
    // quote-escape — a name like `bad\r\nX-Auth: leak.txt` would inject
    // additional headers into the `Content-Disposition` line. Sanitize
    // ourselves before handing the value to reqwest. (The MIME string
    // goes through `mime_str`, which already rejects non-token chars.)
    //
    // Defense-in-depth: this is deliberately a second sanitize pass.
    // `read_local_file_for_upload` already sanitized `file_name` before
    // it returned, but this command is reachable from other JS callers
    // (e.g. the web `uploadAttachment` path packs an arbitrary
    // `file.name` straight through). Re-running the filter here means
    // every multipart frame leaving this process is uniformly clean,
    // regardless of upstream — and the extra cost is a single pass over
    // ≤255 chars, which is negligible compared to the upload itself.
    let safe_name = sanitize_upload_file_name(&file_name);
    let part = reqwest::multipart::Part::bytes(bytes)
        .file_name(safe_name)
        .mime_str(&mime)
        .map_err(|e| {
            AppCommandError::io_error("Invalid MIME type for upload").with_detail(e.to_string())
        })?;
    let mut form = reqwest::multipart::Form::new().part("file", part);
    if let Some(sid) = session_id {
        if !sid.is_empty() {
            form = form.text("session_id", sid);
        }
    }

    let url = format!(
        "{}/api/upload_attachment",
        conn.base_url.trim_end_matches('/'),
    );
    let response = proxy
        .http_for(&url)
        .post(&url)
        .bearer_auth(conn.token.trim())
        .headers(conn.headers.to_header_map())
        .multipart(form)
        .send()
        .await
        .map_err(|e| {
            AppCommandError::network("Remote upload request failed")
                .with_detail(proxy.request_failed(&e))
        })?;

    let status = response.status();

    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(token_rejected());
    }

    if !status.is_success() {
        let raw_body = response.text().await.unwrap_or_default();
        return Err(remote_http_error(status, raw_body));
    }

    response.json::<Value>().await.map_err(|e| {
        AppCommandError::network("Failed to parse remote upload response")
            .with_detail(e.to_string())
    })
}

/// Best-effort MIME guess by extension. Mirrors the frontend's
/// `MIME_BY_EXT` so a file uploaded via the desktop drag-drop path carries
/// the same `content-type` it would have if picked through the browser
/// `<input type=file>`. Falls back to `None` so the upload caller can
/// substitute `application/octet-stream`.
fn guess_mime_from_path(path: &std::path::Path) -> Option<String> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    let mime = match ext.as_str() {
        "txt" => "text/plain",
        "md" => "text/markdown",
        "json" => "application/json",
        "yaml" | "yml" => "application/yaml",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" | "mjs" | "cjs" => "text/javascript",
        "ts" => "text/typescript",
        "tsx" => "text/tsx",
        "jsx" => "text/jsx",
        "py" => "text/x-python",
        "rs" => "text/rust",
        "go" => "text/x-go",
        "java" => "text/x-java-source",
        "xml" => "application/xml",
        "toml" => "application/toml",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        _ => return None,
    };
    Some(mime.to_string())
}

// ─── Workspace file upload / download proxy ───────────────────────────
//
// Issue #179 follow-up: a Tauri client bound to a remote codeg-server
// previously had no path to upload/download workspace files. The web
// build hits `/api/upload_workspace_file` etc. directly, but a webview
// against a plain `http://` remote is blocked by mixed-content rules
// (same reason `remote_upload_attachment` exists). These three commands
// proxy the workspace endpoints over reqwest.
//
// Workspace file transfers intentionally have no application-level size
// limit. These bytes move between the user's own machine/browser and their
// workspace; OS disk space, network throughput, and the remote server are
// the natural boundaries.

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkspaceUploadPathEntry {
    pub local_path: String,
    pub relative_path: Option<String>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkspaceUploadPathResult {
    pub transfer_id: String,
    pub files: Vec<RemoteWorkspaceUploadedFile>,
    pub bytes: u64,
}

#[derive(Debug, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkspaceUploadedFile {
    pub path: String,
    pub name: String,
    pub size: u64,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceDownloadTicket {
    url: String,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkspaceDownloadResult {
    pub transfer_id: String,
    pub bytes: u64,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn remote_upload_workspace_paths(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    proxy: State<'_, Arc<RemoteProxyState>>,
    transfers: State<'_, Arc<WorkspaceTransferManager>>,
    connection_id: i32,
    root_path: String,
    target_path: String,
    entries: Vec<RemoteWorkspaceUploadPathEntry>,
) -> Result<RemoteWorkspaceUploadPathResult, AppCommandError> {
    if entries.is_empty() {
        return Err(AppCommandError::invalid_input(
            "No local paths were provided for upload",
        ));
    }

    let conn = lookup_connection(&db.conn, connection_id)
        .await?
        .ok_or_else(|| {
            AppCommandError::not_found(format!("Remote connection {connection_id} not found"))
        })?;

    let custom_headers = conn.headers.to_header_map();
    let (transfer_id, cancel_token) = transfers.register_transfer().await;
    let result = async {
        let _permit = transfers
            .remote_upload_semaphore
            .acquire()
            .await
            .map_err(|_| {
                AppCommandError::task_execution_failed(
                    "Remote workspace upload semaphore is closed",
                )
            })?;

        let mut uploaded = Vec::new();
        let mut total_bytes = 0u64;

        for entry in entries {
            if cancel_token.is_cancelled() {
                return Err(workspace_transfer_cancelled());
            }
            let local_path = PathBuf::from(&entry.local_path);
            let metadata = tokio::fs::symlink_metadata(&local_path)
                .await
                .map_err(|e| {
                    AppCommandError::io_error("Failed to stat local upload path")
                        .with_detail(format!("{}: {e}", local_path.display()))
                })?;
            if metadata.file_type().is_symlink() {
                return Err(AppCommandError::invalid_input(
                    "Local upload path is a symlink; refuse to follow it",
                ));
            }
            if metadata.is_dir() {
                let base_prefix = entry
                    .relative_path
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .or_else(|| {
                        local_path
                            .file_name()
                            .map(|s| s.to_string_lossy().to_string())
                    })
                    .unwrap_or_default();
                for walked in walkdir::WalkDir::new(&local_path).follow_links(false) {
                    if cancel_token.is_cancelled() {
                        return Err(workspace_transfer_cancelled());
                    }
                    let walked = walked.map_err(|e| {
                        AppCommandError::io_error("Failed to walk local upload directory")
                            .with_detail(e.to_string())
                    })?;
                    if walked.file_type().is_symlink() || !walked.file_type().is_file() {
                        continue;
                    }
                    let nested = walked.path().strip_prefix(&local_path).map_err(|_| {
                        AppCommandError::io_error("Failed to calculate local relative path")
                    })?;
                    let relative_path = join_upload_relative(&base_prefix, nested);
                    let file_result = upload_one_workspace_path(
                        &app,
                        &proxy,
                        &conn.base_url,
                        conn.token.trim(),
                        &custom_headers,
                        &transfer_id,
                        cancel_token.clone(),
                        &root_path,
                        &target_path,
                        walked.path(),
                        Some(relative_path),
                    )
                    .await?;
                    total_bytes = total_bytes.saturating_add(file_result.size);
                    uploaded.push(file_result);
                }
            } else if metadata.is_file() {
                let file_result = upload_one_workspace_path(
                    &app,
                    &proxy,
                    &conn.base_url,
                    conn.token.trim(),
                    &custom_headers,
                    &transfer_id,
                    cancel_token.clone(),
                    &root_path,
                    &target_path,
                    &local_path,
                    entry.relative_path.filter(|s| !s.is_empty()),
                )
                .await?;
                total_bytes = total_bytes.saturating_add(file_result.size);
                uploaded.push(file_result);
            } else {
                return Err(AppCommandError::invalid_input(
                    "Local upload path is not a regular file or directory",
                ));
            }
        }

        emit_workspace_transfer_progress(
            &app,
            WorkspaceTransferProgress {
                transfer_id: transfer_id.clone(),
                direction: TransferDirection::Upload,
                loaded: total_bytes,
                total: Some(total_bytes),
                state: TransferState::Done,
                path: None,
                error: None,
            },
        );

        Ok(RemoteWorkspaceUploadPathResult {
            transfer_id: transfer_id.clone(),
            files: uploaded,
            bytes: total_bytes,
        })
    }
    .await;

    if let Err(err) = &result {
        let state = if cancel_token.is_cancelled() {
            TransferState::Cancelled
        } else {
            TransferState::Error
        };
        emit_workspace_transfer_progress(
            &app,
            WorkspaceTransferProgress {
                transfer_id: transfer_id.clone(),
                direction: TransferDirection::Upload,
                loaded: 0,
                total: None,
                state,
                path: None,
                error: Some(err.message.clone()),
            },
        );
    }
    transfers.finish_transfer(&transfer_id).await;
    result
}

#[allow(clippy::too_many_arguments)]
async fn upload_one_workspace_path(
    app: &AppHandle,
    proxy: &RemoteProxyState,
    base_url: &str,
    token: &str,
    custom_headers: &HeaderMap,
    transfer_id: &str,
    cancel_token: CancellationToken,
    root_path: &str,
    target_path: &str,
    local_path: &Path,
    relative_path: Option<String>,
) -> Result<RemoteWorkspaceUploadedFile, AppCommandError> {
    let metadata = tokio::fs::symlink_metadata(local_path)
        .await
        .map_err(AppCommandError::io)?;
    if !metadata.file_type().is_file() {
        return Err(AppCommandError::invalid_input(
            "Local upload path is not a regular file",
        ));
    }
    let size = metadata.len();
    let file = tokio::fs::File::open(local_path)
        .await
        .map_err(AppCommandError::io)?;
    let file_name = local_path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let safe_name = sanitize_upload_file_name(&file_name);
    let display_path = relative_path.clone().unwrap_or_else(|| safe_name.clone());

    emit_workspace_transfer_progress(
        app,
        WorkspaceTransferProgress {
            transfer_id: transfer_id.to_string(),
            direction: TransferDirection::Upload,
            loaded: 0,
            total: Some(size),
            state: TransferState::Running,
            path: Some(display_path.clone()),
            error: None,
        },
    );

    let stream = file_upload_stream(
        app.clone(),
        transfer_id.to_string(),
        cancel_token.clone(),
        file,
        size,
        display_path.clone(),
    );
    let body = reqwest::Body::wrap_stream(stream);
    let part = reqwest::multipart::Part::stream_with_length(body, size).file_name(safe_name);
    let mut form = reqwest::multipart::Form::new()
        .text("root_path", root_path.to_string())
        .text("target_path", target_path.to_string());
    if let Some(rp) = relative_path {
        form = form.text("relative_path", rp);
    }
    form = form.part("file", part);

    let url = format!(
        "{}/api/upload_workspace_file",
        base_url.trim_end_matches('/'),
    );
    let response = proxy
        .workspace_http_for(&url)
        .post(&url)
        .bearer_auth(token)
        .headers(custom_headers.clone())
        .multipart(form)
        .send()
        .await
        .map_err(|e| {
            if cancel_token.is_cancelled() {
                return workspace_transfer_cancelled();
            }
            AppCommandError::network("Remote workspace upload failed")
                .with_detail(proxy.request_failed(&e))
        })?;

    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(token_rejected());
    }
    if !status.is_success() {
        let raw_body = response.text().await.unwrap_or_default();
        return Err(remote_http_error(status, raw_body));
    }

    let uploaded = response
        .json::<RemoteWorkspaceUploadedFile>()
        .await
        .map_err(|e| {
            AppCommandError::network("Failed to parse remote upload response")
                .with_detail(e.to_string())
        })?;
    emit_workspace_transfer_progress(
        app,
        WorkspaceTransferProgress {
            transfer_id: transfer_id.to_string(),
            direction: TransferDirection::Upload,
            loaded: size,
            total: Some(size),
            state: TransferState::Running,
            path: Some(display_path),
            error: None,
        },
    );
    Ok(uploaded)
}

fn file_upload_stream(
    app: AppHandle,
    transfer_id: String,
    cancel_token: CancellationToken,
    file: tokio::fs::File,
    total: u64,
    path: String,
) -> impl Stream<Item = Result<Bytes, std::io::Error>> + Send + 'static {
    futures::stream::try_unfold((file, 0u64), move |(mut file, loaded)| {
        let app = app.clone();
        let transfer_id = transfer_id.clone();
        let cancel_token = cancel_token.clone();
        let path = path.clone();
        async move {
            if cancel_token.is_cancelled() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    "Workspace transfer cancelled",
                ));
            }
            let mut buf = vec![0u8; 64 * 1024];
            use tokio::io::AsyncReadExt;
            let n = file.read(&mut buf).await?;
            if n == 0 {
                return Ok(None);
            }
            buf.truncate(n);
            let loaded = loaded.saturating_add(n as u64);
            emit_workspace_transfer_progress(
                &app,
                WorkspaceTransferProgress {
                    transfer_id,
                    direction: TransferDirection::Upload,
                    loaded,
                    total: Some(total),
                    state: TransferState::Running,
                    path: Some(path),
                    error: None,
                },
            );
            Ok(Some((Bytes::from(buf), (file, loaded))))
        }
    })
}

fn join_upload_relative(base: &str, nested: &Path) -> String {
    let nested = nested.to_string_lossy().replace('\\', "/");
    if base.is_empty() {
        nested
    } else if nested.is_empty() {
        base.to_string()
    } else {
        format!("{}/{nested}", base.trim_end_matches('/'))
    }
}

fn workspace_transfer_cancelled() -> AppCommandError {
    AppCommandError::task_execution_failed("Workspace transfer cancelled")
}

fn emit_workspace_transfer_progress(app: &AppHandle, progress: WorkspaceTransferProgress) {
    let _ = app.emit(WORKSPACE_TRANSFER_PROGRESS_EVENT, progress);
}

#[tauri::command]
pub async fn remote_cancel_workspace_transfer(
    transfers: State<'_, Arc<WorkspaceTransferManager>>,
    transfer_id: String,
) -> Result<bool, AppCommandError> {
    Ok(transfers.cancel(&transfer_id).await)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn remote_download_workspace_file(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    proxy: State<'_, Arc<RemoteProxyState>>,
    transfers: State<'_, Arc<WorkspaceTransferManager>>,
    connection_id: i32,
    root_path: String,
    path: String,
    save_path: String,
) -> Result<RemoteWorkspaceDownloadResult, AppCommandError> {
    remote_workspace_download_stream(
        app,
        db,
        proxy,
        transfers,
        connection_id,
        "file",
        root_path,
        path,
        save_path,
    )
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn remote_download_workspace_dir(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    proxy: State<'_, Arc<RemoteProxyState>>,
    transfers: State<'_, Arc<WorkspaceTransferManager>>,
    connection_id: i32,
    root_path: String,
    path: String,
    save_path: String,
) -> Result<RemoteWorkspaceDownloadResult, AppCommandError> {
    remote_workspace_download_stream(
        app,
        db,
        proxy,
        transfers,
        connection_id,
        "dir",
        root_path,
        path,
        save_path,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn remote_workspace_download_stream(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    proxy: State<'_, Arc<RemoteProxyState>>,
    transfers: State<'_, Arc<WorkspaceTransferManager>>,
    connection_id: i32,
    kind: &str,
    root_path: String,
    path: String,
    save_path: String,
) -> Result<RemoteWorkspaceDownloadResult, AppCommandError> {
    let conn = lookup_connection(&db.conn, connection_id)
        .await?
        .ok_or_else(|| {
            AppCommandError::not_found(format!("Remote connection {connection_id} not found"))
        })?;

    let custom_headers = conn.headers.to_header_map();
    let (transfer_id, cancel_token) = transfers.register_transfer().await;
    let result = async {
        let _permit = transfers
            .remote_download_semaphore
            .acquire()
            .await
            .map_err(|_| {
                AppCommandError::task_execution_failed(
                    "Remote workspace download semaphore is closed",
                )
            })?;

        let ticket_url = format!(
            "{}/api/workspace_download_ticket",
            conn.base_url.trim_end_matches('/')
        );
        let ticket_response = proxy
            .workspace_http_for(&ticket_url)
            .post(ticket_url)
            .bearer_auth(conn.token.trim())
            .headers(custom_headers.clone())
            .json(&serde_json::json!({
                "rootPath": root_path,
                "path": path,
                "kind": kind,
            }))
            .send()
            .await
            .map_err(|e| {
                AppCommandError::network("Remote workspace download ticket failed")
                    .with_detail(proxy.request_failed(&e))
            })?;
        let status = ticket_response.status();
        if status == reqwest::StatusCode::UNAUTHORIZED {
            return Err(token_rejected());
        }
        if !status.is_success() {
            return remote_error_from_response(status, ticket_response).await;
        }
        let ticket = ticket_response
            .json::<WorkspaceDownloadTicket>()
            .await
            .map_err(|e| {
                AppCommandError::network("Failed to parse remote download ticket")
                    .with_detail(e.to_string())
            })?;
        let download_url = absolute_remote_ticket_url(&conn.base_url, &ticket.url)?;
        let response = proxy
            .workspace_http_for(download_url.as_str())
            .get(download_url)
            .headers(custom_headers.clone())
            .send()
            .await
            .map_err(|e| {
                AppCommandError::network("Remote workspace download failed")
                    .with_detail(proxy.request_failed(&e))
            })?;

        let status = response.status();
        if !status.is_success() {
            return remote_error_from_response(status, response).await;
        }
        let total = response.content_length();
        emit_workspace_transfer_progress(
            &app,
            WorkspaceTransferProgress {
                transfer_id: transfer_id.clone(),
                direction: TransferDirection::Download,
                loaded: 0,
                total,
                state: TransferState::Running,
                path: Some(save_path.clone()),
                error: None,
            },
        );
        let stream = response.bytes_stream().map(|chunk| {
            chunk.map_err(|e| {
                AppCommandError::network("Failed to read remote download stream")
                    .with_detail(e.to_string())
            })
        });
        let bytes = write_response_stream_to_partial(
            stream,
            &save_path,
            &transfer_id,
            cancel_token.clone(),
            |loaded| {
                emit_workspace_transfer_progress(
                    &app,
                    WorkspaceTransferProgress {
                        transfer_id: transfer_id.clone(),
                        direction: TransferDirection::Download,
                        loaded,
                        total,
                        state: TransferState::Running,
                        path: Some(save_path.clone()),
                        error: None,
                    },
                );
            },
        )
        .await?;

        emit_workspace_transfer_progress(
            &app,
            WorkspaceTransferProgress {
                transfer_id: transfer_id.clone(),
                direction: TransferDirection::Download,
                loaded: bytes,
                total,
                state: TransferState::Done,
                path: Some(save_path.clone()),
                error: None,
            },
        );
        Ok(RemoteWorkspaceDownloadResult {
            transfer_id: transfer_id.clone(),
            bytes,
        })
    }
    .await;

    if let Err(err) = &result {
        let state = if cancel_token.is_cancelled() {
            TransferState::Cancelled
        } else {
            TransferState::Error
        };
        emit_workspace_transfer_progress(
            &app,
            WorkspaceTransferProgress {
                transfer_id: transfer_id.clone(),
                direction: TransferDirection::Download,
                loaded: 0,
                total: None,
                state,
                path: Some(save_path),
                error: Some(err.message.clone()),
            },
        );
    }
    transfers.finish_transfer(&transfer_id).await;
    result
}

async fn remote_error_from_response(
    status: reqwest::StatusCode,
    response: reqwest::Response,
) -> Result<RemoteWorkspaceDownloadResult, AppCommandError> {
    let raw_body = response.text().await.unwrap_or_default();
    Err(remote_http_error(status, raw_body))
}

/// 远端回了非 2xx（401 由调用方先单独处理）时，把响应体转成错误。
/// 嵌套格式里远端自己的错误码（`forbidden`、`not_found`、`sharing_disabled`…）
/// 放在 `i18n_params` 的这个键里：`detail` 换成了说明，码不能跟着丢，前端
/// `src/lib/cowork/team.ts` 的 `toCoworkTeamError` 靠它分辨情况。两边要一起改。
const REMOTE_ERROR_CODE_PARAM: &str = "remote_code";

fn remote_http_error(status: reqwest::StatusCode, raw_body: String) -> AppCommandError {
    // The remote codeg-server always returns `Json(AppCommandError)`
    // on errors (see `web/handlers/error.rs::IntoResponse`). Try to
    // deserialize so the caller sees the original code + i18n hint.
    if let Ok(structured) = serde_json::from_str::<AppCommandError>(&raw_body) {
        return structured;
    }
    // 门户前面的 nginx 回 429、403 时带的说明：
    // `{"error":{"code":…,"message":"给人看的话"}}`。message 原样当说明。
    // CoTeam 的接口也回这种格式，code 另外带着（见 REMOTE_ERROR_CODE_PARAM）。
    let nested = serde_json::from_str::<Value>(&raw_body)
        .ok()
        .and_then(|v| v.get("error").cloned());
    if let Some(message) = nested
        .as_ref()
        .and_then(|e| e.get("message")?.as_str().map(str::to_owned))
    {
        let mut error =
            AppCommandError::network(format!("Remote returned HTTP {status}")).with_detail(message);
        if let Some(code) = nested
            .as_ref()
            .and_then(|e| e.get("code")?.as_str())
            .filter(|code| !code.is_empty())
        {
            error.i18n_params = Some(BTreeMap::from([(
                REMOTE_ERROR_CODE_PARAM.to_string(),
                code.to_string(),
            )]));
        }
        return error;
    }
    AppCommandError::network(format!("Remote returned HTTP {status}")).with_detail(
        if raw_body.is_empty() {
            status.canonical_reason().unwrap_or("error").to_string()
        } else {
            raw_body
        },
    )
}

/// Resolve the download URL the remote handed back, and refuse one that leaves
/// the connection's origin.
///
/// `codeg-server` always answers with a path (`create_download_ticket` builds
/// `/api/workspace_download/<ticket>`), so the absolute branch only ever fires
/// for a remote that went off-script. It matters because this is the one
/// request that carries the connection's custom headers with no bearer token
/// gating them: a remote free to name any host is a remote free to choose who
/// receives those credentials.
fn absolute_remote_ticket_url(base_url: &str, ticket_url: &str) -> Result<String, AppCommandError> {
    let resolved = if ticket_url.starts_with("http://") || ticket_url.starts_with("https://") {
        ticket_url.to_string()
    } else if ticket_url.starts_with('/') {
        format!("{}{}", base_url.trim_end_matches('/'), ticket_url)
    } else {
        format!("{}/{}", base_url.trim_end_matches('/'), ticket_url)
    };
    let same_origin = match (
        reqwest::Url::parse(base_url),
        reqwest::Url::parse(&resolved),
    ) {
        (Ok(base), Ok(target)) => same_remote_origin(&base, &target),
        _ => false,
    };
    if !same_origin {
        return Err(AppCommandError::network(
            "Remote download ticket points outside the connection",
        )
        .with_detail(format!("ticket url: {ticket_url}")));
    }
    Ok(resolved)
}

fn partial_download_path(save_path: &str, transfer_id: &str) -> String {
    format!("{save_path}.codeg-download-{transfer_id}.part")
}

async fn write_response_stream_to_partial<S, F>(
    mut stream: S,
    save_path: &str,
    transfer_id: &str,
    cancel: CancellationToken,
    mut on_progress: F,
) -> Result<u64, AppCommandError>
where
    S: Stream<Item = Result<Bytes, AppCommandError>> + Unpin,
    F: FnMut(u64),
{
    use tokio::io::AsyncWriteExt;

    let partial_path = partial_download_path(save_path, transfer_id);
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&partial_path)
        .await
        .map_err(|e| {
            AppCommandError::io_error("Failed to create local download file")
                .with_detail(format!("{partial_path}: {e}"))
        })?;

    let result: Result<u64, AppCommandError> = async {
        let mut total: u64 = 0;
        loop {
            let next = tokio::select! {
                _ = cancel.cancelled() => return Err(workspace_transfer_cancelled()),
                next = stream.next() => next,
            };
            let Some(chunk) = next else {
                break;
            };
            let chunk = chunk?;
            total = total.saturating_add(chunk.len() as u64);
            file.write_all(&chunk).await.map_err(|e| {
                AppCommandError::io_error("Failed to write download to disk")
                    .with_detail(e.to_string())
            })?;
            on_progress(total);
        }
        file.flush().await.map_err(|e| {
            AppCommandError::io_error("Failed to flush downloaded file").with_detail(e.to_string())
        })?;
        file.sync_all().await.map_err(|e| {
            AppCommandError::io_error("Failed to sync downloaded file").with_detail(e.to_string())
        })?;
        Ok(total)
    }
    .await;

    drop(file);
    if result.is_err() {
        let _ = tokio::fs::remove_file(&partial_path).await;
        return result;
    }

    if tokio::fs::try_exists(save_path).await.unwrap_or(false) {
        if let Err(e) = tokio::fs::remove_file(save_path).await {
            let _ = tokio::fs::remove_file(&partial_path).await;
            return Err(
                AppCommandError::io_error("Failed to replace existing download")
                    .with_detail(format!("{save_path}: {e}")),
            );
        }
    }
    tokio::fs::rename(&partial_path, save_path)
        .await
        .map_err(|e| {
            let _ = std::fs::remove_file(&partial_path);
            AppCommandError::io_error("Failed to finalize download")
                .with_detail(format!("{partial_path} -> {save_path}: {e}"))
        })?;

    result
}

// ─── WebSocket proxy commands ─────────────────────────────────────────

/// Subscribe the calling webview to the remote server's WS event stream.
/// `subscription_id` is an opaque string generated by the JS transport
/// (UUID). Using a caller-supplied ID means the JS side can issue an
/// unsubscribe even if the subscribe invoke hasn't returned yet — it already
/// knows the ID. Two concurrent transports for the same window label never
/// collide because each has a distinct subscription_id.
#[tauri::command]
pub async fn remote_ws_subscribe(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    proxy: State<'_, Arc<RemoteProxyState>>,
    window: WebviewWindow,
    connection_id: i32,
    subscription_id: String,
    window_instance_id: String,
) -> Result<(), AppCommandError> {
    let label = window.label().to_string();
    let event_name = format!("remote-ws-event-{connection_id}");
    let proxy_arc: Arc<RemoteProxyState> = (*proxy).clone();
    let subscriber = WsSubscriber {
        label: label.clone(),
        window_instance_id,
    };

    // Fast path: existing entry — insert this subscription_id.
    // Hold the destroyed-instance lock while inserting into `subscribers`, in
    // the same lock order as `mark_window_instance_destroyed`. This prevents a
    // window destroy event from slipping between the tombstone check and the
    // subscription insert.
    let existing_entry = {
        let destroyed = proxy_arc.destroyed_window_instances.lock().await;
        if destroyed.contains(&subscriber.window_instance_id) {
            return Ok(());
        }
        let tasks = proxy_arc.tasks.lock().await;
        match tasks.get(&connection_id) {
            Some(entry) => {
                let mut subs = entry.subscribers.lock().await;
                subs.insert(subscription_id.clone(), subscriber.clone());
                drop(subs);
                Some(entry.clone())
            }
            None => None,
        }
    };

    if let Some(entry) = existing_entry {
        acknowledge_ready_subscriber(&app, &entry, &label, &event_name).await;
        return Ok(());
    }

    // Slow path: load credentials, create entry, spawn WS task.
    let conn = lookup_connection(&db.conn, connection_id)
        .await?
        .ok_or_else(|| {
            AppCommandError::not_found(format!("Remote connection {connection_id} not found"))
        })?;

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let (outbound_tx, outbound_rx) = mpsc::channel::<String>(OUTBOUND_CAPACITY);
    let entry = Arc::new(WsTaskEntry {
        subscribers: Mutex::new({
            let mut map = HashMap::new();
            map.insert(subscription_id.clone(), subscriber.clone());
            map
        }),
        ready: RwLock::new(false),
        shutdown_tx,
        outbound_tx,
        lends_host: Default::default(),
        connection_seq: Default::default(),
        redial: watch::channel(0).0,
    });

    // Insert under the proxy lock. If a concurrent subscribe raced us, fold
    // our subscription into the existing entry and abort our task spawn.
    let raced_entry = {
        let destroyed = proxy_arc.destroyed_window_instances.lock().await;
        if destroyed.contains(&subscriber.window_instance_id) {
            return Ok(());
        }
        let mut tasks = proxy_arc.tasks.lock().await;
        if let Some(existing) = tasks.get(&connection_id) {
            existing
                .subscribers
                .lock()
                .await
                .insert(subscription_id, subscriber);
            Some(existing.clone())
        } else {
            tasks.insert(connection_id, entry.clone());
            None
        }
    };
    if let Some(existing) = raced_entry {
        acknowledge_ready_subscriber(&app, &existing, &label, &event_name).await;
        return Ok(());
    }

    let task_app = app.clone();
    let task_proxy = proxy_arc.clone();
    let task_db = db.conn.clone();
    let target = WsTarget::of(&conn);
    let task_entry = entry.clone();
    let task_server = conn.base_url.clone();

    tauri::async_runtime::spawn(async move {
        // Cowork fork: this window's server is one this computer's shell may
        // be lent to, for as long as the window is open (`host_ssh`).
        let open_window =
            crate::commands::host_ssh::window_opened(&task_app, connection_id, &task_server).await;
        run_ws_task(
            task_app,
            task_proxy,
            task_db,
            connection_id,
            task_server,
            open_window,
            target,
            task_entry,
            shutdown_rx,
            outbound_rx,
        )
        .await;
    });

    Ok(())
}

/// Send an arbitrary text frame over the existing WS to the remote server.
/// Used by the JS-side `RemoteEventStream` to forward `attach` / `detach` /
/// `ping` messages without owning the WS itself.
///
/// Returns `Err(NetworkError)` when the proxy has no entry for this
/// `connection_id`, when the outbound channel is closed, or when the queue
/// stays full for `OUTBOUND_SEND_TIMEOUT`. The JS side uses the failure
/// as a signal to reissue active attach frames; previously we returned
/// `Ok(())` on drop and the stream could stick on a missing snapshot until
/// the next reconnect.
///
/// The Tauri command is a thin wrapper around `remote_ws_send_text_core`
/// so the failure-mode logic is unit-testable without a Tauri runtime.
#[tauri::command]
pub async fn remote_ws_send_text(
    proxy: State<'_, Arc<RemoteProxyState>>,
    connection_id: i32,
    text: String,
) -> Result<(), AppCommandError> {
    let proxy_arc: Arc<RemoteProxyState> = (*proxy).clone();
    remote_ws_send_text_core(&proxy_arc, connection_id, text).await
}

async fn remote_ws_send_text_core(
    proxy: &Arc<RemoteProxyState>,
    connection_id: i32,
    text: String,
) -> Result<(), AppCommandError> {
    let entry = {
        let tasks = proxy.tasks.lock().await;
        tasks.get(&connection_id).cloned()
    };
    let Some(entry) = entry else {
        return Err(AppCommandError::new(
            AppErrorCode::NetworkError,
            format!("remote ws task not active for connection {connection_id}"),
        ));
    };
    // Bounded backpressure: prefer waiting briefly for the outbound queue
    // to drain over silently dropping. Control frames (attach/detach) MUST
    // surface failure so the JS side can reissue, and input frames benefit
    // from backpressure too. The 2s ceiling protects the Tauri command
    // worker from a permanently stuck WS.
    match tokio::time::timeout(OUTBOUND_SEND_TIMEOUT, entry.outbound_tx.send(text)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(_)) => Err(AppCommandError::new(
            AppErrorCode::NetworkError,
            format!("remote ws outbound channel closed for connection {connection_id}"),
        )),
        Err(_) => Err(AppCommandError::new(
            AppErrorCode::NetworkError,
            format!(
                "remote ws send timed out after {}s for connection {connection_id} (outbound queue full)",
                OUTBOUND_SEND_TIMEOUT.as_secs()
            ),
        )),
    }
}

/// Unsubscribe one subscription by its opaque ID. Only removes the entry
/// matching `subscription_id`; a stale call from a destroyed transport is
/// always a safe no-op for any other transport.
#[tauri::command]
pub async fn remote_ws_unsubscribe(
    proxy: State<'_, Arc<RemoteProxyState>>,
    connection_id: i32,
    subscription_id: String,
) -> Result<(), AppCommandError> {
    let proxy_arc: Arc<RemoteProxyState> = (*proxy).clone();
    proxy_arc
        .remove_subscription(connection_id, &subscription_id)
        .await;
    Ok(())
}

// ─── WS background task ───────────────────────────────────────────────

/// Long-running task that maintains one WebSocket per `connection_id`.
/// Lifecycle:
///   1. Connect (with subprotocol-auth header).
///   2. Forward the server's `__ready__` once its receiver is subscribed.
///   3. Forward legacy envelopes and attach-protocol snapshot/replay/events.
///   4. On network failure, emit `__disconnected__` and keep retrying with
///      capped backoff, each retry dialing the connection as it is stored
///      then. Only an HTTP 401 emits `__unauthorized__` and exits; so does a
///      deleted connection, quietly.
///   5. Heartbeats recover half-open sockets after sleep or lost packets.
///   6. Shutdown cancels both connection attempts and backoff.
///
/// On exit (any path), the task removes its entry from `proxy.tasks` —
/// but only if the entry still matches its own `Arc`, so a racy
/// resubscribe that already replaced the entry isn't clobbered.
// `app`/`proxy`/`db`/`connection_id`/`target`/`entry`/`shutdown_rx`/
// `outbound_rx` are all distinct concerns the task needs; bundling into a
// single struct would just spread the field definitions to a different
// place without improving readability.
#[allow(clippy::too_many_arguments)]
async fn run_ws_task(
    app: AppHandle,
    proxy: Arc<RemoteProxyState>,
    db: DatabaseConnection,
    connection_id: i32,
    server: String,
    // Cowork fork: this window's server counts as open for lending the shell
    // (`host_ssh`); the host moves it along when the address is edited.
    open_window: Option<crate::host_ssh::OpenWindow>,
    target: WsTarget,
    entry: Arc<WsTaskEntry>,
    mut shutdown_rx: watch::Receiver<bool>,
    mut outbound_rx: mpsc::Receiver<String>,
) {
    let event_name = format!("remote-ws-event-{connection_id}");
    // The app's own daemon reaches the tabs over its loopback host bridge.
    let mut open_window = Some(open_window);
    let host = if connection_id == crate::local_daemon::LOCAL_CONNECTION_ID {
        None
    } else {
        DesktopWsHost::new(&app, connection_id, server, &mut open_window)
            .map(|host| Arc::new(host) as Arc<dyn WsHost>)
    };
    // 没有 host 时（拿不到浏览器工具的配置），窗口照旧按打开时的地址登记到任务结束。
    let _open_window = open_window;
    run_ws_connection(
        target,
        |last_known| stored_ws_target(db.clone(), connection_id, last_known),
        &entry,
        &mut shutdown_rx,
        &mut outbound_rx,
        |frame| forward_frame(&app, &entry, &event_name, frame),
        host,
        ws_heartbeat(connection_id),
    )
    .await;

    *entry.ready.write().await = false;

    // A stale task must not remove a newer subscription's replacement entry.
    let mut tasks = proxy.tasks.lock().await;
    if tasks
        .get(&connection_id)
        .is_some_and(|stored| Arc::ptr_eq(stored, &entry))
    {
        tasks.remove(&connection_id);
    }
}

/// Where the event WebSocket connects, and the credentials it presents.
#[derive(Clone)]
struct WsTarget {
    url: String,
    token: String,
    headers: HeaderMap,
    /// 连接存着的服务器地址（`base_url`）：借出本机命令行按它算（`host_ssh`）。
    server: String,
}

impl WsTarget {
    fn of(connection: &RemoteWorkspaceConnectionInfo) -> Self {
        Self {
            url: http_url_to_ws_url(&connection.base_url, WS_EVENTS_PATH),
            token: connection.token.clone(),
            headers: connection.headers.to_header_map(),
            server: connection.base_url.clone(),
        }
    }
}

/// The target a retry dials: the connection as stored now. HTTP calls read
/// the connection per request, so an edited address or token reaches them at
/// once; without this, a socket retrying an address that has since been
/// edited away would retry it until its window closed. `None` once the
/// connection has been deleted. A failed lookup keeps `last_known`.
async fn stored_ws_target(
    db: DatabaseConnection,
    connection_id: i32,
    last_known: WsTarget,
) -> Option<WsTarget> {
    let stored = if connection_id == crate::local_daemon::LOCAL_CONNECTION_ID {
        // The app's own daemon: its current address; while it restarts, the
        // last one, retried until the new one is up.
        crate::local_daemon::connection_info()
            .await
            .map_err(crate::db::error::DbError::NotFound)
    } else {
        remote_workspace_connection_service::get(&db, connection_id).await
    };
    match stored {
        Ok(Some(connection)) => Some(WsTarget::of(&connection)),
        Ok(None) => {
            tracing::info!(
                "[RemoteProxy] remote connection {connection_id} was deleted; its event socket stops"
            );
            None
        }
        Err(err) => {
            tracing::warn!(
                "[RemoteProxy] could not reload remote connection {connection_id}, retrying its last address: {err}"
            );
            Some(last_known)
        }
    }
}

/// Network lifecycle separated from Tauri delivery so tests exercise actual
/// sockets, failures and recovery without constructing native webviews.
/// `target` is dialed first; every retry dials what `refresh_target` returns
/// for the target before it, and the loop ends when it returns `None`.
/// `heartbeat` 决定多久 ping 一次、多久没动静算断（见 [`ws_heartbeat`]）。
#[allow(clippy::too_many_arguments)]
async fn run_ws_connection<R, RFut, F, Fut>(
    mut target: WsTarget,
    mut refresh_target: R,
    entry: &WsTaskEntry,
    shutdown_rx: &mut watch::Receiver<bool>,
    outbound_rx: &mut mpsc::Receiver<String>,
    mut emit: F,
    // Cowork fork: what this app lends the server's agents, when the server
    // takes it (`host_bridge::ws_host`). `None` for the app's own daemon,
    // which reaches the tabs over its loopback host bridge.
    host: Option<Arc<dyn WsHost>>,
    heartbeat: WsHeartbeat,
) where
    R: FnMut(WsTarget) -> RFut,
    RFut: Future<Output = Option<WsTarget>>,
    F: FnMut(Value) -> Fut,
    Fut: Future<Output = ()>,
{
    let mut fail_count: u32 = 0;
    // Answers to `host_call`s, from the tasks that run them.
    let (host_out_tx, mut host_out_rx) = mpsc::channel::<String>(HOST_OUT_CAPACITY);
    // Cowork fork: what the host lends may change (a switch, the shell's
    // service): the socket registers again.
    let mut host_changes = host.as_ref().and_then(|host| host.changes());
    // #1842：这个任务里第几条连上的连接；断了从什么时候起（记重连日志用）。
    let mut seq: u64 = 0;
    let mut down_since: Option<tokio::time::Instant> = None;
    // #3448：连接改了地址、令牌或请求头（`RemoteProxyState::redial`）。
    let mut redial_rx = entry.redial.subscribe();

    'reconnect: loop {
        if *shutdown_rx.borrow() {
            break;
        }
        // A retry (any attempt after a failure or a lost socket) dials the
        // connection as it is stored now; the first attempt uses what the
        // subscribe has just read.
        if fail_count > 0 {
            match refresh_target(target.clone()).await {
                Some(current) => {
                    // #3448：改了地址，借出的东西也按新服务器算，再去连它。
                    if current.server != target.server {
                        if let Some(host) = &host {
                            host.follow(&current.server).await;
                        }
                    }
                    target = current;
                }
                None => break,
            }
        }

        let connect_result = tokio::select! {
            biased;
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    break;
                }
                continue;
            }
            // 正在连的可能还是旧地址：放下它，按存着的新连接重连。
            Ok(()) = redial_rx.changed() => {
                fail_count = fail_count.max(1);
                continue;
            }
            res = connect_with_subprotocol_auth(&target.url, WS_EVENT_PROTOCOL, &target.token, &target.headers) => res,
        };

        let mut socket = match connect_result {
            Ok(s) => s,
            Err(err) => {
                *entry.ready.write().await = false;
                if matches!(err, WsConnectError::Unauthorized) {
                    emit(lifecycle_frame(WS_UNAUTHORIZED_CHANNEL)).await;
                    break;
                }
                // Diagnostics deliberately exclude handshake headers/body,
                // which can contain echoed tokens or custom credentials.
                tracing::warn!("[RemoteProxy] WS connect failed: {err}");
                down_since.get_or_insert_with(tokio::time::Instant::now);
                emit(lifecycle_frame(WS_DISCONNECTED_CHANNEL)).await;
                fail_count = fail_count.saturating_add(1);
                if backoff_or_redial(shutdown_rx, &mut redial_rx, fail_count).await {
                    break;
                }
                continue;
            }
        };
        // 这条是按最新存着的连接连上的，之前攒下的改动不用再断一次。
        redial_rx.borrow_and_update();

        // Connect succeeded — reset fail count. We do not emit `__ready__`
        // here; the remote server emits the real `__ready__` only after it
        // has subscribed to its broadcaster, and that is the readiness
        // contract the frontend relies on.
        fail_count = 0;
        // #1842：新连接的编号。存进 entry 要在服务器的 `__ready__` 之前，补发
        // 给新窗口的「已连上」才会带上它。
        seq += 1;
        entry
            .connection_seq
            .store(seq, std::sync::atomic::Ordering::Release);
        if let Some(since) = down_since.take() {
            tracing::warn!("{}", ws_reconnected_line(seq, since.elapsed()));
        }
        // Frames queued before a disconnect belonged to the old socket. The
        // next ready reissues attaches with the current cursor; stale detach
        // frames must not cancel those renewed subscriptions.
        while outbound_rx.try_recv().is_ok() {}
        // Answers for the old socket's calls: the server failed those when
        // it went away.
        while host_out_rx.try_recv().is_ok() {}
        entry
            .lends_host
            .store(false, std::sync::atomic::Ordering::Release);
        // Whether this socket's server takes a shell (`host_ssh`), once its
        // `server_info` says.
        let mut takes_shells = false;
        let mut last_received = tokio::time::Instant::now();
        let connected_at = last_received;
        let mut ping = tokio::time::interval_at(
            last_received + heartbeat.ping_interval,
            heartbeat.ping_interval,
        );
        ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

        // Read loop. Exits on shutdown, error, or remote close; the value is
        // why the socket dropped.
        let why = loop {
            tokio::select! {
                biased;
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        break 'reconnect;
                    }
                }
                Ok(()) = redial_rx.changed() => break WsDrop::Redial,
                // #3446：静默到上限就断，不等下一次 ping 再查（否则最后一帧
                // 落在两次 ping 之间时要多等将近一个周期）。每收到一帧
                // `last_received` 变了，下一轮循环就按新时间重新设。
                () = tokio::time::sleep_until(last_received + heartbeat.silence_limit) => {
                    break WsDrop::Silent;
                }
                _ = ping.tick() => {
                    if last_received.elapsed() >= heartbeat.silence_limit {
                        break WsDrop::Silent;
                    }
                    if !send_ws_message(&mut socket, Message::Ping(Vec::new().into())).await {
                        break WsDrop::SendFailed;
                    }
                }
                outbound = outbound_rx.recv() => match outbound {
                    Some(text) => {
                        if !send_ws_message(&mut socket, Message::Text(text.into())).await {
                            break WsDrop::SendFailed;
                        }
                    }
                    None => {
                        // Sender side dropped — only happens at proxy state
                        // teardown; treat as graceful exit.
                        break 'reconnect;
                    }
                },
                // Never `None`: this loop holds a sender.
                Some(text) = host_out_rx.recv() => {
                    if !send_ws_message(&mut socket, Message::Text(text.into())).await {
                        break WsDrop::SendFailed;
                    }
                }
                () = next_host_change(&mut host_changes) => {
                    if let Some(host) = &host {
                        if entry.lends_host.load(std::sync::atomic::Ordering::Acquire) {
                            let register = ws_host::registration(&**host, takes_shells).await;
                            if !send_ws_message(&mut socket, Message::Text(register.into())).await {
                                break WsDrop::SendFailed;
                            }
                        }
                    }
                }
                msg = socket.next() => match msg {
                    Some(Ok(Message::Text(text))) => {
                        last_received = tokio::time::Instant::now();
                        match serde_json::from_str::<Value>(&text) {
                            Ok(mut frame) => {
                                if let Some(host) = &host {
                                    // Cowork fork: a tunnel to the shell
                                    // this app lends, dialed on its own task;
                                    // not the webview's business either, and
                                    // the key it carries stays here.
                                    if let Some((tunnel_id, client_key)) = ws_host::parse_tunnel(&frame) {
                                        let host = Arc::clone(host);
                                        let answers = host_out_tx.clone();
                                        let dial = TunnelDial {
                                            url: ws_host::tunnel_url(&target.url, &tunnel_id),
                                            token: target.token.clone(),
                                            headers: target.headers.clone(),
                                        };
                                        tokio::spawn(async move {
                                            if let Err(why) = host.open_tunnel(client_key, dial).await {
                                                tracing::warn!("[RemoteProxy] no tunnel to the lent shell: {why}");
                                                let _ = answers
                                                    .send(ws_host::tunnel_result_frame(&tunnel_id, &why))
                                                    .await;
                                            }
                                        });
                                        continue;
                                    }
                                    // A call for this app runs on its own
                                    // task (`eval` waits on the person) and
                                    // is not the webview's business.
                                    if let Some((call_id, call)) = ws_host::parse_call(&frame) {
                                        let host = Arc::clone(host);
                                        let answers = host_out_tx.clone();
                                        tokio::spawn(async move {
                                            let outcome = match call {
                                                Some(call) => host.dispatch(call).await,
                                                None => Value::Null,
                                            };
                                            let _ = answers
                                                .send(ws_host::result_frame(call_id, outcome))
                                                .await;
                                        });
                                        continue;
                                    }
                                    // Cowork fork: stopped from another of
                                    // the person's devices. What this app
                                    // lends goes back, and the registration
                                    // that follows says so
                                    // (`docs/devices.md` 7.2).
                                    if let Some(at) = ws_host::parse_stop(&frame) {
                                        let host = Arc::clone(host);
                                        tokio::spawn(async move { host.stopped(at).await });
                                        continue;
                                    }
                                    // The server takes hosts: register. The
                                    // frame still goes on to the webview,
                                    // which asked for it.
                                    if ws_host::server_takes_hosts(&frame) {
                                        takes_shells = ws_host::server_takes_shells(&frame);
                                        let register =
                                            ws_host::registration(&**host, takes_shells).await;
                                        if !send_ws_message(&mut socket, Message::Text(register.into())).await {
                                            break WsDrop::SendFailed;
                                        }
                                        entry
                                            .lends_host
                                            .store(true, std::sync::atomic::Ordering::Release);
                                    }
                                }
                                if frame.get("channel").and_then(Value::as_str) == Some(WS_READY_CHANNEL) {
                                    *entry.ready.write().await = true;
                                    // #1842：转给界面前加上这条连接的编号。
                                    frame = numbered_frame(frame, seq);
                                }
                                emit(frame).await;
                            }
                            Err(_) => tracing::warn!("[RemoteProxy] invalid WS JSON frame"),
                        }
                    }
                    Some(Ok(Message::Binary(_))) => {
                        last_received = tokio::time::Instant::now();
                        // Server only emits text frames today; ignore binary.
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        last_received = tokio::time::Instant::now();
                        if !send_ws_message(&mut socket, Message::Pong(payload)).await {
                            break WsDrop::SendFailed;
                        }
                    }
                    Some(Ok(Message::Pong(_))) | Some(Ok(Message::Frame(_))) => {
                        last_received = tokio::time::Instant::now();
                    }
                    Some(Ok(Message::Close(_))) | None => {
                        break WsDrop::ServerClosed;
                    }
                    Some(Err(_)) => break WsDrop::ReadError,
                },
            }
        };

        // Disconnected (not via shutdown). Notify and try again.
        *entry.ready.write().await = false;
        tracing::warn!("{}", ws_dropped_line(seq, connected_at.elapsed(), why));
        down_since = Some(tokio::time::Instant::now());
        emit(numbered_frame(
            lifecycle_frame(WS_DISCONNECTED_CHANNEL),
            seq,
        ))
        .await;
        fail_count = fail_count.saturating_add(1);
        // 改了连接：不用等，马上连新的。
        if matches!(why, WsDrop::Redial) {
            continue;
        }
        if backoff_or_redial(shutdown_rx, &mut redial_rx, fail_count).await {
            break;
        }
    }

    *entry.ready.write().await = false;
}

type RemoteWsSocket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn send_ws_message(socket: &mut RemoteWsSocket, message: Message) -> bool {
    matches!(
        tokio::time::timeout(WS_SEND_TIMEOUT, socket.send(message)).await,
        Ok(Ok(()))
    )
}

/// The next change of what a host lends; never, without a host or once its
/// sender is gone.
async fn next_host_change(changes: &mut Option<watch::Receiver<u64>>) {
    if let Some(receiver) = changes.as_mut() {
        if receiver.changed().await.is_ok() {
            return;
        }
    }
    *changes = None;
    std::future::pending::<()>().await
}

/// Cowork fork: bumped whenever what this app lends a server may read
/// differently — the browser-tools switch, a lending of the shell, its
/// service starting or stopping. Every remote socket registers again
/// (`DesktopWsHost::changes`), each with what it lends its own server.
static HOST_CHANGES: std::sync::LazyLock<watch::Sender<u64>> =
    std::sync::LazyLock::new(|| watch::channel(0).0);

/// Sleep for the exponential-backoff duration corresponding to
/// `fail_count` (1s, 2s, 4s, … capped at `WS_BACKOFF_MAX_SECS`). Returns
/// `true` if shutdown was requested during the wait — caller should exit
/// its loop in that case.
async fn backoff_sleep(shutdown_rx: &mut watch::Receiver<bool>, fail_count: u32) -> bool {
    if *shutdown_rx.borrow() {
        return true;
    }
    let shift = fail_count.saturating_sub(1).min(8) as u64;
    let secs = (WS_BACKOFF_INITIAL_SECS << shift).min(WS_BACKOFF_MAX_SECS);
    tokio::select! {
        biased;
        changed = shutdown_rx.changed() => changed.is_err() || *shutdown_rx.borrow(),
        _ = tokio::time::sleep(Duration::from_secs(secs)) => false,
    }
}

/// [`backoff_sleep`]，但连接改了（#3448）就不再等，马上按新连接重试。
/// 返回 true 表示要停。
async fn backoff_or_redial(
    shutdown_rx: &mut watch::Receiver<bool>,
    redial_rx: &mut watch::Receiver<u64>,
    fail_count: u32,
) -> bool {
    tokio::select! {
        stop = backoff_sleep(shutdown_rx, fail_count) => stop,
        Ok(()) = redial_rx.changed() => *shutdown_rx.borrow(),
    }
}

/// Forward a text frame from the remote WS to all current subscribers of
/// this connection. The remote codeg-server's `ws.rs` emits frames shaped
/// `{ "channel": "...", "payload": ... }` (see `WebEventBroadcaster`).
/// We re-emit the payload as-is into the Tauri event named
/// `remote-ws-event-{connection_id}`, but only to webview labels listed in
/// the subscriber set — never broadcast.
async fn forward_frame(
    app: &AppHandle,
    entry: &Arc<WsTaskEntry>,
    event_name: &str,
    envelope: Value,
) {
    let labels = snapshot_subscribers(entry).await;
    for label in labels {
        if let Err(e) = app.emit_to(EventTarget::webview(&label), event_name, &envelope) {
            tracing::error!("[RemoteProxy] emit_to {label} for {event_name} failed: {e}");
        }
    }
}

/// Emit one of the internal lifecycle channels (`__ready__`,
/// `__disconnected__`, `__unauthorized__`) to all current subscribers.
fn lifecycle_frame(channel: &'static str) -> Value {
    serde_json::json!({ "channel": channel, "payload": Value::Null })
}

/// #1842：给生命周期帧加上连接编号（顶层 `connectionSeq`）。
fn numbered_frame(mut frame: Value, seq: u64) -> Value {
    if let Some(object) = frame.as_object_mut() {
        object.insert(WS_CONNECTION_SEQ_KEY.to_string(), Value::from(seq));
    }
    frame
}

async fn acknowledge_ready_subscriber(
    app: &AppHandle,
    entry: &WsTaskEntry,
    label: &str,
    event_name: &str,
) {
    acknowledge_ready_with(entry, |envelope| {
        if let Err(e) = app.emit_to(EventTarget::webview(label), event_name, &envelope) {
            tracing::error!(
                "[RemoteProxy] emit_to {label} for {event_name} ({WS_READY_CHANNEL}) failed: {e}"
            );
        }
    })
    .await;
}

/// 连接已经好了就把带当前编号的「已连上」交给 `send`。
async fn acknowledge_ready_with(entry: &WsTaskEntry, send: impl FnOnce(Value)) {
    // Hold readiness through the acknowledgement so it cannot overtake a
    // disconnect notification. Also used after the slow-path insert race.
    let ready = entry.ready.read().await;
    if *ready {
        let seq = entry
            .connection_seq
            .load(std::sync::atomic::Ordering::Acquire);
        send(numbered_frame(lifecycle_frame(WS_READY_CHANNEL), seq));
    }
}

/// #1842：一条连接为什么断了，写进日志。
#[derive(Clone, Copy, Debug)]
enum WsDrop {
    /// 太久收不到任何东西（静默判死）。
    Silent,
    /// 往服务器发东西失败。
    SendFailed,
    /// 服务器关掉了连接。
    ServerClosed,
    /// 读连接出错。
    ReadError,
    /// #3448：连接改了地址、令牌或请求头，主动断开、连新的。
    Redial,
}

impl WsDrop {
    fn describe(self) -> &'static str {
        match self {
            WsDrop::Silent => "nothing received for too long",
            WsDrop::SendFailed => "send failed",
            WsDrop::ServerClosed => "server closed",
            WsDrop::ReadError => "read error",
            WsDrop::Redial => "connection edited",
        }
    }
}

fn ws_dropped_line(seq: u64, alive: Duration, why: WsDrop) -> String {
    format!(
        "[RemoteProxy] WS connection #{seq} dropped after {}s: {}",
        alive.as_secs(),
        why.describe()
    )
}

fn ws_reconnected_line(seq: u64, down: Duration) -> String {
    format!(
        "[RemoteProxy] WS reconnected as connection #{seq} after {}s down",
        down.as_secs()
    )
}

/// 界面写进日志的一行最多这么多字。
const UI_LOG_MAX_CHARS: usize = 200;

/// #1842：界面要写进日志的一行：换行换成空格，截到 200 字。
fn ui_log_line(message: &str) -> String {
    message
        .chars()
        .map(|c| if c == '\n' || c == '\r' { ' ' } else { c })
        .take(UI_LOG_MAX_CHARS)
        .collect()
}

/// #1842：界面（远程窗口的 transport）往桌面端日志文件写一行，记它处理
/// 了一次重连或兜底刷新。用警告级别，默认日志级别下也看得到。
#[tauri::command]
pub fn remote_proxy_log(message: String) {
    tracing::warn!("[RemoteDesktopTransport] {}", ui_log_line(&message));
}

/// Collect the unique labels to fan-out to. Deduplicates because two
/// subscription IDs could theoretically map to the same label.
async fn snapshot_subscribers(entry: &Arc<WsTaskEntry>) -> Vec<String> {
    let subs = entry.subscribers.lock().await;
    let mut labels: Vec<String> = subs.values().map(|sub| sub.label.clone()).collect();
    labels.sort_unstable();
    labels.dedup();
    labels
}

// ─── Helpers ──────────────────────────────────────────────────────────

/// Connect to a remote WebSocket with subprotocol-based token auth, speaking
/// `protocol` (`codeg-events`, or the browser tunnel's). The remote server's
/// auth middleware (see `web/auth.rs`) accepts either `Authorization: Bearer …`
/// or a subprotocol entry shaped `codeg-token.{base64url(token)}`. The latter
/// is what browser WebSocket clients use because browsers cannot set arbitrary
/// headers on WS handshakes; we follow the same convention here so both
/// transports share one server-side codepath.
async fn connect_with_subprotocol_auth(
    ws_url: &str,
    protocol: &str,
    token: &str,
    custom_headers: &HeaderMap,
) -> Result<RemoteWsSocket, WsConnectError> {
    let request = ws_request_with_subprotocol_auth(ws_url, protocol, token, custom_headers)
        .map_err(|_| WsConnectError::Retryable("invalid WebSocket request".into()))?;
    let (stream, _resp) = tokio::time::timeout(WS_CONNECT_TIMEOUT, connect_remote_ws(request))
        .await
        .map_err(|_| WsConnectError::Retryable("WebSocket connect timed out".into()))?
        .map_err(WsConnectError::from)?;
    Ok(stream)
}

#[derive(Debug, thiserror::Error)]
enum WsConnectError {
    #[error("the remote server refused the token")]
    Unauthorized,
    #[error("{0}")]
    Retryable(String),
}

impl From<WsError> for WsConnectError {
    fn from(err: WsError) -> Self {
        match err {
            WsError::Http(response) if response.status().as_u16() == 401 => Self::Unauthorized,
            WsError::Http(response) => {
                Self::Retryable(format!("remote server answered HTTP {}", response.status()))
            }
            WsError::Io(err) => Self::Retryable(format!("WebSocket I/O error ({})", err.kind())),
            _ => Self::Retryable("WebSocket handshake failed".into()),
        }
    }
}

/// The handshake request `connect_with_subprotocol_auth` sends, for a caller
/// that needs tungstenite's own error back (the HTTP status of a refused
/// upgrade says what the server is).
pub(crate) fn ws_request_with_subprotocol_auth(
    ws_url: &str,
    protocol: &str,
    token: &str,
    custom_headers: &HeaderMap,
) -> Result<Request, String> {
    let mut request: Request = ws_url
        .into_client_request()
        .map_err(|e| format!("invalid WS URL: {e}"))?;

    let encoded_token = URL_SAFE_NO_PAD.encode(token.trim().as_bytes());
    let protocols_value = format!("{protocol}, {WS_TOKEN_PROTOCOL_PREFIX}{encoded_token}");
    request.headers_mut().insert(
        "sec-websocket-protocol",
        HeaderValue::from_str(&protocols_value)
            .map_err(|e| format!("invalid subprotocol value: {e}"))?,
    );
    request.headers_mut().extend(custom_headers.clone());
    Ok(request)
}

/// Open the WebSocket `request` names on a remote server: the event socket
/// ([`connect_with_subprotocol_auth`]) and the built-in browser's tunnel
/// (`browser::egress`).
///
/// `tokio_tungstenite::connect_async` would dial the host's addresses strictly
/// one after another, so one that never answers keeps the attempt until our
/// connect timeout cancels it, and the next is never tried. Windows resolves
/// `localhost` to `::1` before `127.0.0.1`, and WSL's mirrored networking
/// leaves a SYN from Windows to `::1` unanswered: a connection to a
/// codeg-server in WSL at `http://localhost:…` served every HTTP call while
/// its event socket timed out on every retry (#930). Those HTTP calls, like
/// any browser, give the first address family a head start and then race the
/// other one (Happy Eyeballs), so this dials through the same connector
/// reqwest does, then runs the TLS and handshake `connect_async` would have.
// `result_large_err`: this is `connect_async`'s own result type, tungstenite's
// error included, and the tunnel matches on its `Http` variant.
#[allow(clippy::result_large_err)]
pub(crate) async fn connect_remote_ws(
    request: Request,
) -> Result<(RemoteWsSocket, Response), WsError> {
    connect_remote_ws_via(HttpConnector::new(), request).await
}

/// [`connect_remote_ws`] over a given connector, so a test can choose what the
/// host resolves to.
#[allow(clippy::result_large_err)]
async fn connect_remote_ws_via<C>(
    mut connector: C,
    request: Request,
) -> Result<(RemoteWsSocket, Response), WsError>
where
    C: Service<Uri, Response = TokioIo<TcpStream>>,
    C::Error: std::error::Error,
{
    let uri = request.uri();
    let default_port = match uri.scheme_str() {
        Some("ws") => 80,
        Some("wss") => 443,
        _ => return Err(WsError::Url(UrlError::UnsupportedUrlScheme)),
    };
    let host = uri.host().ok_or(WsError::Url(UrlError::NoHostName))?;
    let port = uri.port_u16().unwrap_or(default_port);
    // `host` keeps an IPv6 literal's brackets, which an authority needs.
    let address: Uri = format!("http://{host}:{port}")
        .parse()
        .map_err(|_| WsError::Url(UrlError::NoHostName))?;
    std::future::poll_fn(|cx| connector.poll_ready(cx))
        .await
        .map_err(dial_error)?;
    let stream = connector
        .call(address)
        .await
        .map_err(dial_error)?
        .into_inner();
    tokio_tungstenite::client_async_tls_with_config(request, stream, None, None).await
}

/// A failed dial as the I/O error `connect_async` would have returned. The
/// connector's own message is just a label ("tcp connect error"); the kind —
/// refused, unreachable, … — is on the error it wraps.
fn dial_error(err: impl std::error::Error) -> WsError {
    let cause = err.source();
    let kind = cause
        .and_then(|cause| cause.downcast_ref::<std::io::Error>())
        .map_or(std::io::ErrorKind::Other, std::io::Error::kind);
    let detail = match cause {
        Some(cause) => format!("{err}: {cause}"),
        None => err.to_string(),
    };
    WsError::Io(std::io::Error::new(kind, detail))
}

/// Convert an `http://…` or `https://…` base URL into the corresponding
/// WebSocket URL ending in `path` (`/ws/events`, …). Anything else is passed
/// through untouched so tungstenite can surface a clean parse error.
pub(crate) fn http_url_to_ws_url(base_url: &str, path: &str) -> String {
    let trimmed = base_url.trim_end_matches('/');
    if let Some(rest) = trimmed.strip_prefix("https://") {
        format!("wss://{rest}{path}")
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("ws://{rest}{path}")
    } else {
        format!("{trimmed}{path}")
    }
}

/// Cowork fork: what this app lends a remote server's agents
/// (`docs/remote-browser.md`): the built-in browser tabs of that server's
/// window, run by the same tools the app's own agents use — the per-tab
/// share and the `browser_eval` prompt included. Computer use is not lent.
struct DesktopWsHost {
    window: String,
    /// For what the app holds that changes while a socket lasts: whether
    /// this window's agents may use the person's Chrome.
    app: AppHandle,
    config: crate::acp::browser_tools::BrowserToolsRuntimeConfig,
    tools: crate::host_bridge::HostTools,
    /// Cowork fork: the server's address, as the connection stores it — what
    /// a lending of the shell is kept by (`host_ssh::server_key`). #3448：
    /// 连接改了地址、socket 改连新服务器时跟着换（`follow`）。
    server: std::sync::RwLock<String>,
    connection_id: i32,
    /// 这个窗口按哪个服务器算「开着」（`host_ssh::window_opened`），跟着
    /// `server` 换。
    open_window: Mutex<Option<crate::host_ssh::OpenWindow>>,
    /// The lendings of this computer's shell (`host_ssh`).
    lending: Option<Arc<crate::host_ssh::Lending>>,
}

impl DesktopWsHost {
    /// `open_window` is taken when the host is made, left alone otherwise.
    fn new(
        app: &AppHandle,
        connection_id: i32,
        server: String,
        open_window: &mut Option<Option<crate::host_ssh::OpenWindow>>,
    ) -> Option<Self> {
        use tauri::Manager;
        let config = app
            .try_state::<crate::acp::browser_tools::BrowserToolsRuntimeConfig>()?
            .inner()
            .clone();
        let window = remote_window_label(connection_id);
        let browser = crate::commands::browser::McpBrowserTools::scoped(
            app.clone(),
            config.clone(),
            window.clone(),
        );
        let lending = app
            .try_state::<Arc<crate::host_ssh::Lending>>()
            .map(|lending| Arc::clone(lending.inner()));
        Some(Self {
            window,
            app: app.clone(),
            config,
            tools: crate::host_bridge::HostTools {
                browser: Arc::new(browser),
                computer: Arc::new(crate::acp::computer_tools::NoComputerDesktop),
            },
            server: std::sync::RwLock::new(server),
            connection_id,
            open_window: Mutex::new(open_window.take().flatten()),
            lending,
        })
    }

    /// The server's address now.
    fn server(&self) -> String {
        self.server
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

#[async_trait::async_trait]
impl WsHost for DesktopWsHost {
    async fn capabilities(&self) -> Vec<String> {
        use tauri::Manager;
        // Cowork fork: stopped from another device, nothing is lent until
        // the person lends again here (`docs/devices.md` 7.2).
        let stopped = match &self.lending {
            Some(lending) => lending.is_stopped(&self.server()).await,
            None => false,
        };
        if stopped {
            return Vec::new();
        }
        let mut capabilities = host_capabilities(&self.config).await;
        // The person lets this window's agents use their own Chrome: said
        // beside `browser`, through which Chrome is reached, so that a server
        // with several computers to choose from sends its calls to this one
        // (`web::host_registry`, until agents name the device they mean:
        // `docs/devices.md` 5).
        let lends_chrome = !capabilities.is_empty()
            && self
                .app
                .try_state::<crate::browser::chrome::ChromeLending>()
                .is_some_and(|lending| lending.is_lent(&self.window));
        if lends_chrome {
            capabilities.push(crate::web::host_registry::CAPABILITY_CHROME.to_string());
        }
        capabilities
    }

    fn window(&self) -> String {
        self.window.clone()
    }

    fn device(&self) -> Option<crate::host_device::HostDevice> {
        crate::host_device::this_device()
    }

    async fn dispatch(&self, call: crate::host_bridge::BridgeCall) -> Value {
        crate::host_bridge::dispatch(&self.tools, call).await
    }

    async fn shell(&self) -> Option<crate::host_ssh::ShellHost> {
        self.lending.as_ref()?.shell_for(&self.server()).await
    }

    async fn stopped(&self, at: i64) {
        use crate::commands::host_ssh::stopped_from_elsewhere;
        stopped_from_elsewhere(&self.app, &self.server(), at).await;
    }

    async fn relent(&self) -> Option<i64> {
        self.lending
            .as_ref()?
            .lent_again_after(&self.server())
            .await
    }

    fn changes(&self) -> Option<watch::Receiver<u64>> {
        Some(HOST_CHANGES.subscribe())
    }

    /// #3448：连接改了地址。先按新地址登记「窗口开着」，再放掉旧地址的登记，
    /// 之后借出、停止、隧道都按新服务器算。
    async fn follow(&self, server: &str) {
        *self
            .server
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = server.to_string();
        let opened =
            crate::commands::host_ssh::window_opened(&self.app, self.connection_id, server).await;
        let previous = std::mem::replace(&mut *self.open_window.lock().await, opened);
        drop(previous);
    }

    /// Let the server's key in, reach the SSH service, dial the server, and
    /// carry the bytes until either end closes or the lending ends
    /// (`docs/host-ssh.md` 5.2).
    async fn open_tunnel(&self, client_key: String, dial: TunnelDial) -> Result<(), String> {
        use crate::host_ssh::tunnel;
        let lending = self
            .lending
            .clone()
            .ok_or_else(|| "this app lends no shell".to_string())?;
        let server = self.server();
        let port = lending.admit(&server, &client_key).await?;
        let service = TcpStream::connect(("127.0.0.1", port))
            .await
            .map_err(|e| format!("could not reach the SSH service on this computer: {e}"))?;
        let request = ws_request_with_subprotocol_auth(
            &dial.url,
            tunnel::TUNNEL_PROTOCOL,
            &dial.token,
            &dial.headers,
        )?;
        let (socket, _) = tokio::time::timeout(WS_CONNECT_TIMEOUT, connect_remote_ws(request))
            .await
            .map_err(|_| "dialing the server back timed out".to_string())?
            .map_err(|e| {
                format!(
                    "could not dial the server back: {}",
                    WsConnectError::from(e)
                )
            })?;
        // Cowork fork: 开着的隧道算借出设备在用（`host_bridge::lent`），
        // 空闲时不自动重启。
        let open = crate::host_bridge::lent::LentTunnel::open();
        tokio::spawn(async move {
            let _open = open;
            tracing::info!("[host-ssh] a tunnel from {server} is open");
            let (reader, writer) = service.into_split();
            let withdrawn = Arc::clone(&lending);
            let stop_server = server.clone();
            let stop = async move { withdrawn.withdrawn(&stop_server, port).await };
            if let Err(e) = tunnel::relay(socket, reader, writer, stop).await {
                tracing::debug!("[host-ssh] a tunnel from {server} ended: {e}");
            }
            tracing::info!("[host-ssh] a tunnel from {server} closed");
        });
        Ok(())
    }
}

fn remote_window_label(connection_id: i32) -> String {
    format!(
        "{}{connection_id}",
        crate::commands::workspace_windows::REMOTE_WORKSPACE_LABEL_PREFIX
    )
}

/// The app's own browser-tools switch decides what it lends: the tabs are on
/// this computer, so a server cannot turn their use on for it.
async fn host_capabilities(
    config: &crate::acp::browser_tools::BrowserToolsRuntimeConfig,
) -> Vec<String> {
    if config.is_enabled().await {
        vec![crate::web::host_registry::CAPABILITY_BROWSER.to_string()]
    } else {
        Vec::new()
    }
}

/// Queue `text` on every remote socket whose server took this app as a host
/// (only `connection_id`'s, when given). Best effort: a full queue or a
/// socket between connections drops it, and the next registration — every
/// reconnect sends one — puts things right.
fn send_to_hosting_sockets(app: &AppHandle, connection_id: Option<i32>, text: String) {
    use tauri::Manager;
    let Some(proxy) = app.try_state::<Arc<RemoteProxyState>>() else {
        return;
    };
    let proxy = Arc::clone(proxy.inner());
    tauri::async_runtime::spawn(async move {
        let entries: Vec<Arc<WsTaskEntry>> = {
            let tasks = proxy.tasks.lock().await;
            tasks
                .iter()
                .filter(|(id, _)| connection_id.is_none_or(|wanted| **id == wanted))
                .filter(|(_, entry)| entry.lends_host.load(std::sync::atomic::Ordering::Acquire))
                .map(|(_, entry)| Arc::clone(entry))
                .collect()
        };
        for entry in entries {
            let _ = entry.outbound_tx.try_send(text.clone());
        }
    });
}

/// Cowork fork: the remote workspace window of `connection_id` got focus —
/// its server sends its agents' next browser call here.
pub fn notify_host_focus(app: &AppHandle, connection_id: i32) {
    send_to_hosting_sockets(app, Some(connection_id), ws_host::FOCUS_FRAME.to_string());
}

/// Cowork fork: what this app lends changed — the browser-tools switch, a
/// lending of the shell (`host_ssh`) — so every server that takes this app as
/// a host hears what it lends now. Each socket registers again on its own
/// (`HOST_CHANGES`), with what it lends its own server: a shell is lent to
/// one server, not to all.
pub fn refresh_host_registrations(_app: &AppHandle) {
    HOST_CHANGES.send_modify(|version| *version = version.wrapping_add(1));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn subscriber(label: &str, window_instance_id: &str) -> WsSubscriber {
        WsSubscriber {
            label: label.to_string(),
            window_instance_id: window_instance_id.to_string(),
        }
    }

    fn test_entry(subscribers: HashMap<String, WsSubscriber>) -> Arc<WsTaskEntry> {
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);
        let (outbound_tx, _outbound_rx) = mpsc::channel::<String>(8);
        Arc::new(WsTaskEntry {
            subscribers: Mutex::new(subscribers),
            ready: RwLock::new(false),
            shutdown_tx,
            outbound_tx,
            lends_host: Default::default(),
            connection_seq: Default::default(),
            redial: watch::channel(0).0,
        })
    }

    // ─── 远端回非 2xx ───────────────────────────────────────────────────

    #[test]
    fn a_blocked_remote_shows_the_server_message_as_detail() {
        let body =
            r#"{"error":{"code":"forbidden","message":"测试用的说明：这个网络地址被暂时封禁"}}"#;
        let err = remote_http_error(reqwest::StatusCode::FORBIDDEN, body.to_string());
        assert!(matches!(err.code, AppErrorCode::NetworkError));
        assert_eq!(err.message, "Remote returned HTTP 403 Forbidden");
        assert_eq!(
            err.detail.as_deref(),
            Some("测试用的说明：这个网络地址被暂时封禁")
        );
        assert_eq!(remote_error_code(&err), Some("forbidden"));
    }

    #[test]
    fn a_rate_limited_remote_shows_the_server_message_as_detail() {
        let body =
            r#"{"error":{"code":"rate_limited","message":"测试用的说明：请求太频繁，稍后再试"}}"#;
        let err = remote_http_error(reqwest::StatusCode::TOO_MANY_REQUESTS, body.to_string());
        assert_eq!(err.message, "Remote returned HTTP 429 Too Many Requests");
        assert_eq!(
            err.detail.as_deref(),
            Some("测试用的说明：请求太频繁，稍后再试")
        );
        assert_eq!(remote_error_code(&err), Some("rate_limited"));
    }

    /// CoTeam（`cowork_team` / `cowork_admin`）回的也是嵌套格式：前端要靠
    /// 错误码区分 not_found、forbidden、sharing_disabled，换成说明后码不能丢。
    #[test]
    fn a_nested_remote_error_keeps_its_code() {
        let body = r#"{"error":{"code":"sharing_disabled","message":"团队功能已关闭"}}"#;
        let err = remote_http_error(reqwest::StatusCode::FORBIDDEN, body.to_string());
        assert_eq!(err.detail.as_deref(), Some("团队功能已关闭"));
        assert_eq!(remote_error_code(&err), Some("sharing_disabled"));
        // 只有说明、没有码的：不带这个参数。
        let err = remote_http_error(
            reqwest::StatusCode::FORBIDDEN,
            r#"{"error":{"message":"只有说明"}}"#.to_string(),
        );
        assert_eq!(err.detail.as_deref(), Some("只有说明"));
        assert_eq!(remote_error_code(&err), None);
    }

    fn remote_error_code(error: &AppCommandError) -> Option<&str> {
        error
            .i18n_params
            .as_ref()
            .and_then(|params| params.get(REMOTE_ERROR_CODE_PARAM))
            .map(String::as_str)
    }

    #[test]
    fn a_structured_remote_error_passes_through() {
        let original = AppCommandError::not_found("no such thing").with_detail("gone");
        let body = serde_json::to_string(&original).unwrap();
        let err = remote_http_error(reqwest::StatusCode::NOT_FOUND, body);
        assert!(matches!(err.code, AppErrorCode::NotFound));
        assert_eq!(err.message, "no such thing");
        assert_eq!(err.detail.as_deref(), Some("gone"));
    }

    #[test]
    fn other_remote_bodies_keep_the_raw_text_as_detail() {
        // 嵌套格式里的 message 不是字符串、HTML、空响应体：照旧。
        let odd = r#"{"error":{"code":"forbidden","message":42}}"#;
        let err = remote_http_error(reqwest::StatusCode::FORBIDDEN, odd.to_string());
        assert_eq!(err.detail.as_deref(), Some(odd));

        let html = "<html><body>403 Forbidden</body></html>";
        let err = remote_http_error(reqwest::StatusCode::FORBIDDEN, html.to_string());
        assert_eq!(err.detail.as_deref(), Some(html));

        let err = remote_http_error(reqwest::StatusCode::TOO_MANY_REQUESTS, String::new());
        assert_eq!(err.detail.as_deref(), Some("Too Many Requests"));
    }

    // ─── A proxy that is not there ──────────────────────────────────────

    /// A request to a remote over an HTTP proxy nothing listens on — the
    /// system proxy left behind by a proxy app that has quit. Explicit
    /// `.proxy()` turns off the env / system proxy, so this is hermetic.
    async fn request_through_dead_proxy() -> reqwest::Error {
        let client = reqwest::Client::builder()
            .proxy(reqwest::Proxy::https("http://127.0.0.1:1").unwrap())
            .build()
            .unwrap();
        client
            .get("https://remote.example.test/api/health")
            .send()
            .await
            .expect_err("nothing listens on the proxy port")
    }

    #[tokio::test]
    async fn a_dead_proxy_is_named_as_the_problem() {
        let detail = request_error_detail(&request_through_dead_proxy().await);
        // Also pins hyper-util's wording, which `proxy_unreachable` matches.
        assert!(proxy_unreachable(&detail), "{detail}");
        assert!(
            detail.starts_with("cannot reach the proxy")
                && detail.contains("is the proxy app running?"),
            "the hint must come first: {detail}"
        );
        assert!(
            detail.contains("tunnel error"),
            "the original chain stays: {detail}"
        );
    }

    #[test]
    fn only_a_failed_connection_to_the_proxy_counts_as_unreachable() {
        assert!(proxy_unreachable(
            "error sending request for url (https://remote.example.test:8443/api/x): client error \
             (Connect): tunnel error: failed to create underlying connection: tcp connect error: \
             Connection refused (os error 61)"
        ));
        // Straight to the server, no proxy: the server's problem, not the proxy's.
        assert!(!proxy_unreachable(
            "error sending request for url (https://remote.example.test/api/x): client error \
             (Connect): tcp connect error: Connection refused (os error 61)"
        ));
    }

    #[tokio::test]
    async fn the_proxied_clients_are_built_on_first_use_and_dropped_when_the_proxy_is_gone() {
        let state = RemoteProxyState::new();
        // Not at construction: the state is `manage`d before `init_proxy_from_db`.
        assert!(state.proxied.read().unwrap().is_none());
        let _ = state.http_for("https://remote.example.test");
        assert!(state.proxied.read().unwrap().is_some());
        // Loopback never touches them.
        let _ = state.http_for("http://127.0.0.1:6801");

        let detail = state.request_failed(&request_through_dead_proxy().await);
        assert!(proxy_unreachable(&detail), "{detail}");
        assert!(
            state.proxied.read().unwrap().is_none(),
            "the next request must read the proxy afresh"
        );
    }

    #[test]
    fn env_proxy_label_names_the_https_proxy_without_credentials() {
        fn vars(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect()
        }
        assert_eq!(
            env_proxy_label(&vars(&[
                ("HTTP_PROXY", "http://127.0.0.1:1080"),
                ("HTTPS_PROXY", "http://someone:secret@127.0.0.1:7890"),
            ])),
            Some("http://127.0.0.1:7890".to_string())
        );
        assert_eq!(
            env_proxy_label(&vars(&[("all_proxy", "socks5://127.0.0.1:7891")])),
            Some("socks5://127.0.0.1:7891".to_string())
        );
        assert_eq!(
            env_proxy_label(&vars(&[("HTTPS_PROXY", "127.0.0.1:7890")])),
            Some("127.0.0.1:7890".to_string())
        );
        let hidden = env_proxy_label(&vars(&[("HTTPS_PROXY", "someone:secret@127.0.0.1:7890")]));
        assert!(!hidden.unwrap().contains("secret"));
        // `HTTP_PROXY` is for `http://` targets; a remote workspace is `https://`.
        assert_eq!(
            env_proxy_label(&vars(&[("HTTP_PROXY", "http://127.0.0.1:1080")])),
            None
        );
    }

    // ─── Host pinning for credential-carrying requests ──────────────────
    //
    // Both of these guard the same thing from two directions: the custom
    // headers on a remote connection are credentials, and neither the remote
    // nor a redirect it issues gets to choose which host receives them.

    #[test]
    fn ticket_url_resolves_a_path_against_the_connection() {
        // The only shape `codeg-server` actually returns.
        assert_eq!(
            absolute_remote_ticket_url("https://box.example", "/api/workspace_download/t1")
                .unwrap(),
            "https://box.example/api/workspace_download/t1"
        );
        // A base with a path prefix keeps it — this is why the resolution is
        // string concatenation and not `Url::join`, which would drop `/codeg`.
        assert_eq!(
            absolute_remote_ticket_url("https://box.example/codeg", "/api/workspace_download/t1")
                .unwrap(),
            "https://box.example/codeg/api/workspace_download/t1"
        );
        assert_eq!(
            absolute_remote_ticket_url("https://box.example/", "api/workspace_download/t1")
                .unwrap(),
            "https://box.example/api/workspace_download/t1"
        );
        // Absolute, but still the connection's own host: allowed.
        assert_eq!(
            absolute_remote_ticket_url("https://box.example", "https://box.example/dl/t1").unwrap(),
            "https://box.example/dl/t1"
        );
    }

    #[test]
    fn ticket_url_refuses_a_host_the_connection_did_not_name() {
        for ticket in [
            "https://evil.example/dl/t1",
            // Same host, different port — a different server.
            "https://box.example:8443/dl/t1",
            // Same host, downgraded scheme.
            "http://box.example/dl/t1",
        ] {
            let err = absolute_remote_ticket_url("https://box.example", ticket)
                .expect_err("ticket url should be refused: {ticket}");
            assert!(
                err.message.contains("outside the connection"),
                "unexpected message for {ticket}: {}",
                err.message
            );
        }

        // The case a host-and-port test alone would wave through: identical
        // explicit port, scheme downgraded, so the credentials would have gone
        // out in plaintext. `reqwest`'s own strip rule has this blind spot.
        assert!(
            absolute_remote_ticket_url("https://box.example:8443", "http://box.example:8443/dl/t1")
                .is_err(),
            "a plaintext downgrade on the same port must be refused"
        );
    }

    /// Accept `responses.len()` connections in order, answering each with the
    /// matching canned response. Returns the raw request text of each, so a
    /// test can assert on the headers that actually arrived.
    async fn serve_sequence(
        listener: tokio::net::TcpListener,
        responses: Vec<String>,
    ) -> Vec<String> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut requests = Vec::with_capacity(responses.len());
        for response in responses {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap();
            requests.push(String::from_utf8_lossy(&buf[..n]).to_string());
            stream.write_all(response.as_bytes()).await.unwrap();
            stream.flush().await.unwrap();
        }
        requests
    }

    fn redirect_to(location: &str) -> String {
        // `Connection: close` so the follow-up hop opens a fresh connection and
        // lands on the next `accept()` rather than being pipelined onto this one.
        format!(
            "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\n\
             Connection: close\r\n\r\n"
        )
    }

    fn ok_response() -> String {
        "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
    }

    #[tokio::test]
    async fn redirect_to_another_host_never_delivers_the_custom_header() {
        // Two loopback ports are two origins, so this is the cross-host case.
        let hop = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let elsewhere = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hop_addr = hop.local_addr().unwrap();
        let elsewhere_addr = elsewhere.local_addr().unwrap();

        let hop_task = tokio::spawn(serve_sequence(
            hop,
            vec![redirect_to(&format!("http://{elsewhere_addr}/next"))],
        ));
        let elsewhere_task = tokio::spawn(serve_sequence(elsewhere, vec![ok_response()]));

        let client = reqwest::Client::builder()
            .redirect(connection_redirect_policy())
            // Hermetic: this box has HTTP_PROXY set, and reqwest does not
            // bypass loopback for it. Without this the request reaches the
            // proxy instead of the test server, which answers 502 — an error,
            // so the cross-host case would pass for entirely the wrong reason.
            .no_proxy()
            .build()
            .unwrap();
        let err = client
            .get(format!("http://{hop_addr}/start"))
            .header("X-Access-Secret", "s3cret")
            .send()
            .await
            .expect_err("a redirect off the connection host must not be followed");
        assert!(err.is_redirect(), "expected a redirect error, got: {err}");
        // reqwest's own Display is just "error following redirect for url (…)",
        // so this also pins that the reason survives into what the UI renders.
        let detail = request_error_detail(&err);
        assert!(
            detail.contains("refused a redirect off")
                && detail.contains(&elsewhere_addr.to_string()),
            "the refusal reason must reach the caller: {detail}"
        );

        let hop_request = hop_task.await.unwrap().remove(0);
        assert!(
            hop_request.contains("s3cret"),
            "the configured host should still receive the header: {hop_request}"
        );

        // Nothing ever connected to the second host, so its `accept()` is still
        // pending. That, rather than an assertion on headers it never saw, is
        // the proof the credential stayed put.
        elsewhere_task.abort();
        assert!(
            elsewhere_task.await.unwrap_err().is_cancelled(),
            "the redirect target received a request"
        );
    }

    #[tokio::test]
    async fn redirect_within_the_same_host_still_follows_and_keeps_the_header() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(serve_sequence(
            listener,
            vec![redirect_to("/next"), ok_response()],
        ));

        let client = reqwest::Client::builder()
            .redirect(connection_redirect_policy())
            // Hermetic: this box has HTTP_PROXY set, and reqwest does not
            // bypass loopback for it. Without this the request reaches the
            // proxy instead of the test server, which answers 502 — an error,
            // so the cross-host case would pass for entirely the wrong reason.
            .no_proxy()
            .build()
            .unwrap();
        let response = client
            .get(format!("http://{addr}/start"))
            .header("X-Access-Secret", "s3cret")
            .send()
            .await
            .expect("a same-host redirect should still be followed");
        assert!(response.status().is_success());

        let requests = server.await.unwrap();
        assert_eq!(requests.len(), 2, "the redirect should have been followed");
        assert!(requests[1].starts_with("GET /next"), "got: {}", requests[1]);
        assert!(
            requests[1].contains("s3cret"),
            "the header must survive a same-host hop: {}",
            requests[1]
        );
    }

    #[test]
    fn http_url_to_ws_url_http() {
        assert_eq!(
            http_url_to_ws_url("http://localhost:8080", "/ws/events"),
            "ws://localhost:8080/ws/events"
        );
    }

    #[test]
    fn http_url_to_ws_url_https_trailing_slash() {
        assert_eq!(
            http_url_to_ws_url("https://example.com/", "/ws/events"),
            "wss://example.com/ws/events"
        );
    }

    #[test]
    fn http_url_to_ws_url_unknown_scheme() {
        // tungstenite will reject this, but our helper passes it through.
        assert_eq!(
            http_url_to_ws_url("ftp://example.com", "/ws/events"),
            "ftp://example.com/ws/events"
        );
    }

    #[test]
    fn partial_download_path_is_unique_sibling() {
        let path = partial_download_path("/tmp/out.zip", "abc");
        assert_eq!(path, "/tmp/out.zip.codeg-download-abc.part");
    }

    #[tokio::test]
    async fn write_response_stream_to_partial_removes_partial_on_error() {
        let dir = tempfile::tempdir().unwrap();
        let save_path = dir.path().join("out.bin");
        let stream = futures::stream::iter([
            Ok(Bytes::from_static(b"partial")),
            Err(AppCommandError::network("simulated stream failure")),
        ]);

        let err = write_response_stream_to_partial(
            stream,
            &save_path.to_string_lossy(),
            "test-transfer",
            CancellationToken::new(),
            |_| {},
        )
        .await
        .unwrap_err();

        assert!(err.message.contains("simulated"));
        let partial = partial_download_path(&save_path.to_string_lossy(), "test-transfer");
        assert!(!Path::new(&partial).exists());
        assert!(!save_path.exists());
    }

    #[tokio::test]
    async fn stale_unsubscribe_only_removes_its_own_subscription() {
        let proxy = Arc::new(RemoteProxyState::new());
        let entry = test_entry(HashMap::from([
            (
                "old-sub".to_string(),
                subscriber("remote-workspace-1", "old"),
            ),
            (
                "new-sub".to_string(),
                subscriber("remote-workspace-1", "new"),
            ),
        ]));
        proxy.tasks.lock().await.insert(1, entry.clone());

        proxy.remove_subscription(1, "old-sub").await;

        let subscribers = entry.subscribers.lock().await;
        assert!(!subscribers.contains_key("old-sub"));
        assert!(subscribers.contains_key("new-sub"));
        drop(subscribers);
        assert!(proxy.tasks.lock().await.contains_key(&1));
    }

    #[tokio::test]
    async fn window_instance_cleanup_preserves_reused_label_with_new_instance() {
        let proxy = Arc::new(RemoteProxyState::new());
        let entry = test_entry(HashMap::from([
            (
                "old-sub".to_string(),
                subscriber("remote-workspace-1", "old"),
            ),
            (
                "new-sub".to_string(),
                subscriber("remote-workspace-1", "new"),
            ),
            (
                "other-label".to_string(),
                subscriber("remote-settings-1", "settings"),
            ),
        ]));
        proxy.tasks.lock().await.insert(1, entry.clone());

        proxy
            .mark_window_instance_destroyed("remote-workspace-1", "old")
            .await;

        let subscribers = entry.subscribers.lock().await;
        assert!(!subscribers.contains_key("old-sub"));
        assert!(subscribers.contains_key("new-sub"));
        assert!(subscribers.contains_key("other-label"));
        drop(subscribers);
        assert!(proxy.tasks.lock().await.contains_key(&1));
    }

    #[tokio::test]
    async fn window_instance_cleanup_tombstones_and_shuts_down_empty_task() {
        let proxy = Arc::new(RemoteProxyState::new());
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (outbound_tx, _outbound_rx) = mpsc::channel::<String>(8);
        let entry = Arc::new(WsTaskEntry {
            subscribers: Mutex::new(HashMap::from([(
                "sub".to_string(),
                subscriber("remote-workspace-1", "dead"),
            )])),
            ready: RwLock::new(false),
            shutdown_tx,
            outbound_tx,
            lends_host: Default::default(),
            connection_seq: Default::default(),
            redial: watch::channel(0).0,
        });
        proxy.tasks.lock().await.insert(1, entry);

        proxy
            .mark_window_instance_destroyed("remote-workspace-1", "dead")
            .await;

        assert!(proxy
            .destroyed_window_instances
            .lock()
            .await
            .contains("dead"));
        assert!(!proxy.tasks.lock().await.contains_key(&1));
        assert!(*shutdown_rx.borrow());
    }

    // ─── remote_ws_send_text failure surfacing ─────────────────────────
    //
    // Pre-fix, this command silently returned Ok(()) on no-entry / queue-
    // full so a dropped attach frame would leave the JS-side subscription
    // stuck waiting for a snapshot that never came. The tests pin the
    // contract that every drop path now surfaces NetworkError so the JS
    // reattach-on-failure loop can recover.
    //
    // For a description of the user-visible failure mode this protects
    // against, see the comment on `remote_ws_send_text` in this file.
    fn entry_with_outbound(capacity: usize) -> (Arc<WsTaskEntry>, mpsc::Receiver<String>) {
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);
        let (outbound_tx, outbound_rx) = mpsc::channel::<String>(capacity);
        let entry = Arc::new(WsTaskEntry {
            subscribers: Mutex::new(HashMap::new()),
            ready: RwLock::new(false),
            shutdown_tx,
            outbound_tx,
            lends_host: Default::default(),
            connection_seq: Default::default(),
            redial: watch::channel(0).0,
        });
        (entry, outbound_rx)
    }

    #[tokio::test]
    async fn send_text_no_entry_returns_network_error() {
        let proxy = Arc::new(RemoteProxyState::new());
        let err = remote_ws_send_text_core(&proxy, 42, "hi".to_string())
            .await
            .expect_err("expected Err when no entry exists");
        assert!(matches!(err.code, AppErrorCode::NetworkError));
        assert!(
            err.message.contains("not active"),
            "message should mention 'not active', got: {}",
            err.message
        );
    }

    #[tokio::test]
    async fn send_text_happy_path_delivers_to_receiver() {
        let proxy = Arc::new(RemoteProxyState::new());
        let (entry, mut outbound_rx) = entry_with_outbound(8);
        proxy.tasks.lock().await.insert(7, entry);

        remote_ws_send_text_core(&proxy, 7, "hello".to_string())
            .await
            .expect("send should succeed");

        let received = outbound_rx.recv().await.expect("frame should arrive");
        assert_eq!(received, "hello");
    }

    #[tokio::test]
    async fn send_text_closed_channel_returns_network_error() {
        let proxy = Arc::new(RemoteProxyState::new());
        let (entry, outbound_rx) = entry_with_outbound(8);
        proxy.tasks.lock().await.insert(7, entry);
        // Drop the receiver — outbound_tx.send will fail with SendError
        // once try_send / send observes the closed channel.
        drop(outbound_rx);

        let err = remote_ws_send_text_core(&proxy, 7, "hi".to_string())
            .await
            .expect_err("expected Err when channel closed");
        assert!(matches!(err.code, AppErrorCode::NetworkError));
        assert!(
            err.message.contains("closed"),
            "message should mention 'closed', got: {}",
            err.message
        );
    }

    #[tokio::test(start_paused = true)]
    async fn send_text_queue_full_times_out() {
        let proxy = Arc::new(RemoteProxyState::new());
        let (entry, _outbound_rx) = entry_with_outbound(1);
        proxy.tasks.lock().await.insert(7, entry);

        // Fill the single-slot queue so the next send must wait.
        remote_ws_send_text_core(&proxy, 7, "first".to_string())
            .await
            .expect("first send fits the buffer");

        let send_fut = remote_ws_send_text_core(&proxy, 7, "second".to_string());
        // Advance virtual time past OUTBOUND_SEND_TIMEOUT so the inner
        // tokio::time::timeout fires deterministically without the test
        // actually sleeping.
        let advance = OUTBOUND_SEND_TIMEOUT + Duration::from_millis(100);
        let (res, _) = tokio::join!(send_fut, async {
            tokio::time::sleep(advance).await;
        });

        let err = res.expect_err("queue-full second send should time out");
        assert!(matches!(err.code, AppErrorCode::NetworkError));
        assert!(
            err.message.contains("timed out"),
            "message should mention 'timed out', got: {}",
            err.message
        );
    }

    struct TestSocketLoop {
        frames: mpsc::UnboundedReceiver<Value>,
        task: tokio::task::JoinHandle<()>,
        shutdown: watch::Sender<bool>,
        outbound: mpsc::Sender<String>,
        entry: Arc<WsTaskEntry>,
    }

    fn test_ws_target(url: String) -> WsTarget {
        WsTarget {
            server: url.clone(),
            url,
            token: "private-token-sentinel".into(),
            headers: HeaderMap::new(),
        }
    }

    /// A loop whose connection is never edited: every retry dials `url`.
    fn start_test_socket_loop(url: String) -> TestSocketLoop {
        start_test_socket_loop_with(test_ws_target(url), |last| std::future::ready(Some(last)))
    }

    fn start_test_socket_loop_with<R, RFut>(target: WsTarget, refresh_target: R) -> TestSocketLoop
    where
        R: FnMut(WsTarget) -> RFut + Send + 'static,
        RFut: Future<Output = Option<WsTarget>> + Send,
    {
        start_test_socket_loop_hosting(target, refresh_target, None)
    }

    fn start_test_socket_loop_hosting<R, RFut>(
        target: WsTarget,
        refresh_target: R,
        host: Option<Arc<dyn WsHost>>,
    ) -> TestSocketLoop
    where
        R: FnMut(WsTarget) -> RFut + Send + 'static,
        RFut: Future<Output = Option<WsTarget>> + Send,
    {
        start_test_socket_loop_full(target, refresh_target, host, ws_heartbeat(1))
    }

    fn start_test_socket_loop_full<R, RFut>(
        target: WsTarget,
        refresh_target: R,
        host: Option<Arc<dyn WsHost>>,
        heartbeat: WsHeartbeat,
    ) -> TestSocketLoop
    where
        R: FnMut(WsTarget) -> RFut + Send + 'static,
        RFut: Future<Output = Option<WsTarget>> + Send,
    {
        let (entry, mut outbound_rx) = entry_with_outbound(8);
        let outbound = entry.outbound_tx.clone();
        let loop_entry = entry.clone();
        let (shutdown, mut shutdown_rx) = watch::channel(false);
        let (tx, frames) = mpsc::unbounded_channel();
        let task = tokio::spawn(async move {
            let entry = loop_entry;
            run_ws_connection(
                target,
                refresh_target,
                &entry,
                &mut shutdown_rx,
                &mut outbound_rx,
                |frame| {
                    let _ = tx.send(frame);
                    std::future::ready(())
                },
                host,
                heartbeat,
            )
            .await;
        });
        TestSocketLoop {
            frames,
            task,
            shutdown,
            outbound,
            entry,
        }
    }

    async fn next_test_frame(frames: &mut mpsc::UnboundedReceiver<Value>) -> Value {
        tokio::time::timeout(Duration::from_secs(30), frames.recv())
            .await
            .expect("proxy should deliver a frame")
            .expect("proxy must stay alive")
    }

    // tungstenite fixes the handshake callback's error type to an HTTP response.
    #[allow(clippy::result_large_err)]
    async fn accept_test_socket(
        stream: tokio::net::TcpStream,
    ) -> tokio_tungstenite::WebSocketStream<tokio::net::TcpStream> {
        tokio_tungstenite::accept_hdr_async(stream, |_: &Request, mut response: tokio_tungstenite::tungstenite::handshake::server::Response| {
            response.headers_mut().insert("sec-websocket-protocol", HeaderValue::from_static(WS_EVENT_PROTOCOL));
            Ok(response)
        }).await.unwrap()
    }

    async fn read_test_handshake(stream: &mut tokio::net::TcpStream) {
        use tokio::io::AsyncReadExt;
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            let mut byte = [0];
            stream.read_exact(&mut byte).await.unwrap();
            request.push(byte[0]);
            assert!(request.len() <= 8192, "test handshake must be bounded");
        }
    }

    #[tokio::test]
    async fn ws_loop_recovers_after_more_than_three_transient_failures() {
        use tokio::io::AsyncWriteExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for attempt in 0..5 {
                let (mut stream, _) = listener.accept().await.unwrap();
                if (1..=3).contains(&attempt) {
                    read_test_handshake(&mut stream).await;
                    stream
                        .write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n")
                        .await
                        .unwrap();
                    continue;
                }
                let mut socket = accept_test_socket(stream).await;
                socket
                    .send(Message::Text(
                        lifecycle_frame(WS_READY_CHANNEL).to_string().into(),
                    ))
                    .await
                    .unwrap();
                if attempt == 0 {
                    socket.close(None).await.unwrap();
                    continue;
                }
                // A renewed attach must reach the recovered socket, then
                // snapshots and subsequent conversation events flow again.
                let attach = socket.next().await.unwrap().unwrap();
                assert!(matches!(attach, Message::Text(text) if text.contains("session-1")));
                for frame in [
                    serde_json::json!({"type": "replay", "events": [{"seq": 11}]}),
                    serde_json::json!({"type": "event", "envelope": {"seq": 12}}),
                ] {
                    socket
                        .send(Message::Text(frame.to_string().into()))
                        .await
                        .unwrap();
                }
                // Hold the recovered socket until the test shuts down.
                while socket.next().await.is_some() {}
            }
        });
        let mut client = start_test_socket_loop(format!("ws://{address}/ws/events"));
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_READY_CHANNEL
        );
        let mut disconnects = 0;
        loop {
            let frame = next_test_frame(&mut client.frames).await;
            assert_ne!(frame["channel"], WS_UNAUTHORIZED_CHANNEL);
            if frame["channel"] == WS_READY_CHANNEL {
                break;
            }
            if frame["channel"] == WS_DISCONNECTED_CHANNEL {
                disconnects += 1;
            }
        }
        assert!(
            disconnects >= 4,
            "the proxy must survive the old three-failure cutoff"
        );
        client
            .outbound
            .send(r#"{"action":"attach","connection_id":"session-1","since_seq":10}"#.into())
            .await
            .unwrap();
        assert_eq!(next_test_frame(&mut client.frames).await["type"], "replay");
        assert_eq!(
            next_test_frame(&mut client.frames).await["envelope"]["seq"],
            12
        );
        client.shutdown.send(true).unwrap();
        client.task.await.unwrap();
        server.await.unwrap();
    }

    /// #1842：每条新连上的连接都有自己的编号（同一个任务里从 1 递增），
    /// 「已连上」带这一条的编号，「断线」带刚断掉那条的编号。界面靠编号变了
    /// 认出重连，哪怕它漏掉了中间的「断线」。
    #[tokio::test]
    async fn ws_loop_numbers_each_new_connection() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for attempt in 0..2 {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = accept_test_socket(stream).await;
                socket
                    .send(Message::Text(
                        lifecycle_frame(WS_READY_CHANNEL).to_string().into(),
                    ))
                    .await
                    .unwrap();
                if attempt == 0 {
                    // 服务器重启：第一条连接被关掉。
                    socket.close(None).await.unwrap();
                    continue;
                }
                while socket.next().await.is_some() {}
            }
        });
        let mut client = start_test_socket_loop(format!("ws://{address}/ws/events"));
        let first = next_test_frame(&mut client.frames).await;
        assert_eq!(first["channel"], WS_READY_CHANNEL);
        assert_eq!(first[WS_CONNECTION_SEQ_KEY], 1);
        let dropped = next_test_frame(&mut client.frames).await;
        assert_eq!(dropped["channel"], WS_DISCONNECTED_CHANNEL);
        assert_eq!(dropped[WS_CONNECTION_SEQ_KEY], 1);
        let second = next_test_frame(&mut client.frames).await;
        assert_eq!(second["channel"], WS_READY_CHANNEL);
        assert_eq!(second[WS_CONNECTION_SEQ_KEY], 2);
        client.shutdown.send(true).unwrap();
        client.task.await.unwrap();
        server.await.unwrap();
    }

    /// #1842：新窗口订阅一条已经连好的连接时，代理补发的「已连上」带的是
    /// 当前这条连接的编号；还没连好时不补发。
    #[tokio::test]
    async fn a_late_subscriber_hears_the_current_connection_number() {
        let entry = test_entry(HashMap::new());
        let mut sent = Vec::new();
        acknowledge_ready_with(&entry, |frame| sent.push(frame)).await;
        assert!(sent.is_empty(), "no ready before the socket is ready");

        entry
            .connection_seq
            .store(3, std::sync::atomic::Ordering::Release);
        *entry.ready.write().await = true;
        acknowledge_ready_with(&entry, |frame| sent.push(frame)).await;
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["channel"], WS_READY_CHANNEL);
        assert_eq!(sent[0][WS_CONNECTION_SEQ_KEY], 3);
    }

    /// #1842：断开和重连的日志行写明编号、时长和原因。
    #[test]
    fn drop_and_reconnect_log_lines_name_the_connection() {
        let line = ws_dropped_line(4, Duration::from_secs(61), WsDrop::Silent);
        assert!(line.contains("#4"), "{line}");
        assert!(line.contains("61s"), "{line}");
        assert!(line.contains("nothing received"), "{line}");
        for (why, text) in [
            (WsDrop::SendFailed, "send failed"),
            (WsDrop::ServerClosed, "server closed"),
            (WsDrop::ReadError, "read error"),
        ] {
            assert!(ws_dropped_line(1, Duration::ZERO, why).contains(text));
        }
        let line = ws_reconnected_line(5, Duration::from_secs(9));
        assert!(line.contains("#5"), "{line}");
        assert!(line.contains("9s"), "{line}");
    }

    /// #1842：界面写进日志的一行不超过 200 字，也不会拆成好几行。
    #[test]
    fn a_ui_log_line_is_one_line_of_at_most_200_chars() {
        let long = "界".repeat(300);
        let line = ui_log_line(&long);
        assert_eq!(line.chars().count(), 200);
        assert_eq!(ui_log_line("a\nb\r\nc"), "a b  c");
        assert_eq!(ui_log_line("short"), "short");
    }

    /// Cowork fork: answers every browser call with the call it got.
    struct EchoHost;

    #[async_trait::async_trait]
    impl WsHost for EchoHost {
        async fn capabilities(&self) -> Vec<String> {
            vec!["browser".to_string()]
        }

        fn window(&self) -> String {
            "remote-workspace-7".to_string()
        }

        async fn dispatch(&self, call: crate::host_bridge::BridgeCall) -> Value {
            serde_json::json!({ "echo": call })
        }
    }

    async fn next_test_text(
        socket: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
    ) -> String {
        loop {
            if let Message::Text(text) = socket.next().await.unwrap().unwrap() {
                return text.to_string();
            }
        }
    }

    /// A server that takes hosts gets a registration after its
    /// `server_info`, and an answer to its `host_call` — which the webview
    /// never sees.
    #[tokio::test]
    async fn ws_loop_lends_a_host_to_a_server_that_takes_hosts() {
        use crate::web::ws_attach::{ClientMsg, ServerMsg};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_test_socket(stream).await;
            let info =
                serde_json::to_value(ServerMsg::ServerInfo(crate::compat::server_info())).unwrap();
            for frame in [lifecycle_frame(WS_READY_CHANNEL), info] {
                socket
                    .send(Message::Text(frame.to_string().into()))
                    .await
                    .unwrap();
            }
            let register = next_test_text(&mut socket).await;
            assert!(matches!(
                serde_json::from_str::<ClientMsg>(&register).unwrap(),
                ClientMsg::HostRegister { ref capabilities, window: Some(ref w), shell: None, .. }
                    if capabilities == &["browser"] && w == "remote-workspace-7"
            ));
            let call = ServerMsg::HostCall {
                call_id: 3,
                call: crate::host_bridge::BridgeCall::Browser(
                    crate::host_bridge::BrowserCall::ListTabs,
                ),
            };
            socket
                .send(Message::Text(serde_json::to_string(&call).unwrap().into()))
                .await
                .unwrap();
            let result: Value = serde_json::from_str(&next_test_text(&mut socket).await).unwrap();
            assert_eq!(result["action"], "host_result");
            assert_eq!(result["call_id"], 3);
            assert_eq!(result["outcome"]["echo"]["call"]["method"], "list_tabs");
            // Sent after the call: the webview sees this next, so not the call.
            socket
                .send(Message::Text(
                    serde_json::json!({"type": "pong"}).to_string().into(),
                ))
                .await
                .unwrap();
            while socket.next().await.is_some() {}
        });
        let mut client = start_test_socket_loop_hosting(
            test_ws_target(format!("ws://{address}/ws/events")),
            |last| std::future::ready(Some(last)),
            Some(Arc::new(EchoHost)),
        );
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_READY_CHANNEL
        );
        assert_eq!(
            next_test_frame(&mut client.frames).await["type"],
            "server_info"
        );
        assert_eq!(next_test_frame(&mut client.frames).await["type"], "pong");
        client.shutdown.send(true).unwrap();
        client.task.await.unwrap();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn ws_loop_stops_on_401_and_sanitizes_handshake_diagnostics() {
        use tokio::io::AsyncWriteExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            read_test_handshake(&mut stream).await;
            stream.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nX-Echo: private-token-sentinel\r\n\r\n").await.unwrap();
        });
        let mut client = start_test_socket_loop(format!("ws://{address}/ws/events"));
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_UNAUTHORIZED_CHANNEL
        );
        client.task.await.unwrap();
        server.await.unwrap();
        assert!(client.frames.recv().await.is_none());

        for status in [401, 403, 503] {
            let response = tokio_tungstenite::tungstenite::http::Response::builder()
                .status(status)
                .header("x-echo", "private-token-sentinel")
                .body(Some(b"private-token-sentinel".to_vec()))
                .unwrap();
            let error = WsConnectError::from(WsError::Http(response));
            assert_eq!(matches!(error, WsConnectError::Unauthorized), status == 401);
            assert!(!error.to_string().contains("private-token-sentinel"));
            assert!(!format!("{error:?}").contains("private-token-sentinel"));
        }
    }

    #[tokio::test]
    async fn ws_loop_recovers_a_half_open_socket_and_cancels_backoff_on_shutdown() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_test_socket(stream).await;
            socket
                .send(Message::Text(
                    lifecycle_frame(WS_READY_CHANNEL).to_string().into(),
                ))
                .await
                .unwrap();
            // Keep TCP open while withholding all WS traffic, including pongs.
            std::future::pending::<()>().await;
            drop(socket);
        });
        let mut client = start_test_socket_loop(format!("ws://{address}/ws/events"));
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_READY_CHANNEL
        );
        tokio::time::pause();
        tokio::time::advance(WS_SILENCE_LIMIT).await;
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_DISCONNECTED_CHANNEL
        );
        client.shutdown.send(true).unwrap();
        client.task.await.unwrap();
        server.abort();
    }

    /// #3378：本机子进程那条连接 15 秒没回应就算断；#3446：远端 5/20 秒。
    #[test]
    fn ws_heartbeat_is_short_for_the_local_daemon_only() {
        assert_eq!(
            ws_heartbeat(crate::local_daemon::LOCAL_CONNECTION_ID),
            WsHeartbeat {
                ping_interval: Duration::from_secs(5),
                silence_limit: Duration::from_secs(15),
            }
        );
        assert_eq!(
            ws_heartbeat(7),
            WsHeartbeat {
                ping_interval: Duration::from_secs(5),
                silence_limit: Duration::from_secs(20),
            }
        );
    }

    /// #3378：本机服务被暂停（kill -STOP）时 TCP 还开着、什么都不回；
    /// 本机连接过了 15 秒多一点就要发 `__disconnected__`，前端才出重连提示。
    #[tokio::test]
    async fn ws_loop_drops_a_silent_local_daemon_within_twenty_seconds() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_test_socket(stream).await;
            socket
                .send(Message::Text(
                    lifecycle_frame(WS_READY_CHANNEL).to_string().into(),
                ))
                .await
                .unwrap();
            std::future::pending::<()>().await;
            drop(socket);
        });
        let mut client = start_test_socket_loop_full(
            test_ws_target(format!("ws://{address}/ws/events")),
            |last| std::future::ready(Some(last)),
            None,
            ws_heartbeat(crate::local_daemon::LOCAL_CONNECTION_ID),
        );
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_READY_CHANNEL
        );
        tokio::time::pause();
        // 一步步推进，每一下让心跳跑一次；推到 20 秒为止。
        let mut dropped = false;
        for _ in 0..20 {
            tokio::time::advance(Duration::from_secs(1)).await;
            for _ in 0..10 {
                tokio::task::yield_now().await;
            }
            if let Ok(frame) = client.frames.try_recv() {
                assert_eq!(frame["channel"], WS_DISCONNECTED_CHANNEL);
                dropped = true;
                break;
            }
        }
        assert!(dropped, "silent local daemon must drop within 20s");
        client.shutdown.send(true).unwrap();
        client.task.await.unwrap();
        server.abort();
    }

    /// #3446：远端连接在流式输出中途断网——最后一帧落在两次心跳之间，
    /// 也要在静默上限（20 秒）到点就断开，不能再多等一个心跳周期。
    #[tokio::test]
    async fn ws_loop_drops_a_silent_remote_at_the_silence_limit_mid_stream() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (go_tx, go_rx) = tokio::sync::oneshot::channel::<()>();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_test_socket(stream).await;
            socket
                .send(Message::Text(
                    lifecycle_frame(WS_READY_CHANNEL).to_string().into(),
                ))
                .await
                .unwrap();
            // 等测试说一声，再发最后一帧「回复」，之后什么都不回（断网）。
            go_rx.await.unwrap();
            socket
                .send(Message::Text(r#"{"channel":"reply","payload":1}"#.into()))
                .await
                .unwrap();
            std::future::pending::<()>().await;
            drop(socket);
        });
        let mut client = start_test_socket_loop_full(
            test_ws_target(format!("ws://{address}/ws/events")),
            |last| std::future::ready(Some(last)),
            None,
            ws_heartbeat(7),
        );
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_READY_CHANNEL
        );
        tokio::time::pause();
        // 最后一帧落在两次心跳之间。
        tokio::time::advance(Duration::from_secs(1)).await;
        go_tx.send(()).unwrap();
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            "reply"
        );
        let mut dropped_after = None;
        for second in 1..=22 {
            tokio::time::advance(Duration::from_secs(1)).await;
            for _ in 0..10 {
                tokio::task::yield_now().await;
            }
            if let Ok(frame) = client.frames.try_recv() {
                assert_eq!(frame["channel"], WS_DISCONNECTED_CHANNEL);
                dropped_after = Some(second);
                break;
            }
        }
        let dropped_after = dropped_after.expect("silent remote must drop within ~20s");
        assert!(
            (20..=21).contains(&dropped_after),
            "dropped after {dropped_after}s"
        );
        client.shutdown.send(true).unwrap();
        client.task.await.unwrap();
        server.abort();
    }

    /// The connection is edited to a new address, token and headers while its
    /// socket is down, then deleted: the retry dials the edited connection,
    /// and the deletion ends the loop without claiming the token expired.
    #[tokio::test]
    async fn ws_loop_retries_follow_the_stored_connection_until_it_is_deleted() {
        /// Accept one socket and say ready, as a server that refuses with 401
        /// any dial not carrying `token` and `x-codeg-target: {target}`; refuse
        /// every later dial; close the socket when told to.
        // tungstenite fixes the handshake callback's error type to an HTTP response.
        #[allow(clippy::result_large_err)]
        async fn serve_once(
            listener: tokio::net::TcpListener,
            token: &'static str,
            target: &'static str,
            close: tokio::sync::oneshot::Receiver<()>,
        ) {
            let (stream, _) = listener.accept().await.unwrap();
            drop(listener);
            let offered = format!(
                "{WS_TOKEN_PROTOCOL_PREFIX}{}",
                URL_SAFE_NO_PAD.encode(token)
            );
            let accepted = tokio_tungstenite::accept_hdr_async(
                stream,
                move |request: &Request,
                      mut response: tokio_tungstenite::tungstenite::handshake::server::Response| {
                    let header = |name: &str| {
                        request
                            .headers()
                            .get(name)
                            .and_then(|value| value.to_str().ok())
                            .unwrap_or_default()
                            .to_owned()
                    };
                    if !header("sec-websocket-protocol").contains(&offered)
                        || header("x-codeg-target") != target
                    {
                        return Err(tokio_tungstenite::tungstenite::http::Response::builder()
                            .status(401)
                            .body(None)
                            .unwrap());
                    }
                    response.headers_mut().insert(
                        "sec-websocket-protocol",
                        HeaderValue::from_static(WS_EVENT_PROTOCOL),
                    );
                    Ok(response)
                },
            )
            .await;
            let Ok(mut socket) = accepted else {
                return;
            };
            socket
                .send(Message::Text(
                    lifecycle_frame(WS_READY_CHANNEL).to_string().into(),
                ))
                .await
                .unwrap();
            let _ = close.await;
            socket.close(None).await.unwrap();
        }

        fn stored_target(url: String, token: &str, target: &'static str) -> WsTarget {
            let mut headers = HeaderMap::new();
            headers.insert("x-codeg-target", HeaderValue::from_static(target));
            WsTarget {
                server: url.clone(),
                url,
                token: token.into(),
                headers,
            }
        }

        let old = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let new = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let old_url = format!("ws://{}/ws/events", old.local_addr().unwrap());
        let new_url = format!("ws://{}/ws/events", new.local_addr().unwrap());
        let (close_old, close_old_rx) = tokio::sync::oneshot::channel();
        let (close_new, close_new_rx) = tokio::sync::oneshot::channel();
        let old_server = tokio::spawn(serve_once(old, "old-token", "old", close_old_rx));
        let new_server = tokio::spawn(serve_once(new, "new-token", "new", close_new_rx));

        // What the database holds: the loop was spawned on the old connection,
        // and the user has since pointed it at a new address with a new token
        // and headers. A retry carrying any old credential gets a 401.
        let stored = Arc::new(std::sync::Mutex::new(Some(stored_target(
            new_url,
            "new-token",
            "new",
        ))));
        let lookup = stored.clone();
        let mut client =
            start_test_socket_loop_with(stored_target(old_url, "old-token", "old"), move |_| {
                std::future::ready(lookup.lock().unwrap().clone())
            });
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_READY_CHANNEL
        );
        close_old.send(()).unwrap();
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_DISCONNECTED_CHANNEL
        );
        // The old address now refuses, so only the edited one can say ready.
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_READY_CHANNEL
        );

        *stored.lock().unwrap() = None;
        close_new.send(()).unwrap();
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_DISCONNECTED_CHANNEL
        );
        tokio::time::timeout(Duration::from_secs(30), client.task)
            .await
            .expect("a deleted connection ends the loop")
            .unwrap();
        // Nothing after that disconnect, in particular no `__unauthorized__`.
        assert!(client.frames.recv().await.is_none());
        old_server.await.unwrap();
        new_server.await.unwrap();
    }

    /// #3448：窗口开着、事件连接好好连着时，连接在「管理服务器」里改了地址。
    /// 不能等旧连接自己断：redial 一来就断开旧的，马上连到存着的新地址。
    #[tokio::test]
    async fn redial_moves_a_live_socket_to_the_edited_address() {
        /// 接一条连接、说已连上，然后一直挂着，直到对面断开。
        async fn serve_and_hold(listener: tokio::net::TcpListener) {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_test_socket(stream).await;
            socket
                .send(Message::Text(
                    lifecycle_frame(WS_READY_CHANNEL).to_string().into(),
                ))
                .await
                .unwrap();
            while let Some(Ok(_)) = socket.next().await {}
        }

        let old = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let new = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let old_url = format!("ws://{}/ws/events", old.local_addr().unwrap());
        let new_url = format!("ws://{}/ws/events", new.local_addr().unwrap());
        let old_server = tokio::spawn(serve_and_hold(old));
        let new_server = tokio::spawn(serve_and_hold(new));

        let stored = Arc::new(std::sync::Mutex::new(test_ws_target(old_url.clone())));
        let lookup = stored.clone();
        let mut client = start_test_socket_loop_with(test_ws_target(old_url), move |_| {
            std::future::ready(Some(lookup.lock().unwrap().clone()))
        });
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_READY_CHANNEL
        );

        // 用户把连接改到新地址、保存
        *stored.lock().unwrap() = test_ws_target(new_url);
        let proxy = RemoteProxyState::new();
        proxy.tasks.lock().await.insert(5, client.entry.clone());
        proxy.redial(5).await;

        let disconnected = next_test_frame(&mut client.frames).await;
        assert_eq!(disconnected["channel"], WS_DISCONNECTED_CHANNEL);
        let ready = next_test_frame(&mut client.frames).await;
        assert_eq!(ready["channel"], WS_READY_CHANNEL);
        assert_eq!(ready[WS_CONNECTION_SEQ_KEY], 2);
        // 旧服务器那条已经断了，新服务器接到了重连
        tokio::time::timeout(Duration::from_secs(5), old_server)
            .await
            .expect("the old socket is closed")
            .unwrap();
        assert!(!new_server.is_finished());

        client.shutdown.send(true).unwrap();
        client.task.await.unwrap();
        new_server.abort();
    }

    /// #3448：借出本机命令行是按服务器地址算的。连接改了地址、socket 重拨到
    /// 新服务器后，借出这边也要跟着换到新地址，不然新服务器拿到的是借给旧
    /// 服务器的命令行，它发来的「停止」也会停掉旧服务器的借出。
    #[tokio::test]
    async fn redial_moves_what_is_lent_to_the_edited_address() {
        /// 记下每次 `follow` 给的地址。
        struct FollowingHost(std::sync::Mutex<Vec<String>>);

        #[async_trait::async_trait]
        impl WsHost for FollowingHost {
            async fn capabilities(&self) -> Vec<String> {
                Vec::new()
            }
            fn window(&self) -> String {
                "remote-workspace-5".to_string()
            }
            async fn dispatch(&self, _call: crate::host_bridge::BridgeCall) -> Value {
                Value::Null
            }
            async fn follow(&self, server: &str) {
                self.0.lock().unwrap().push(server.to_string());
            }
        }

        async fn serve_and_hold(listener: tokio::net::TcpListener) {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_test_socket(stream).await;
            socket
                .send(Message::Text(
                    lifecycle_frame(WS_READY_CHANNEL).to_string().into(),
                ))
                .await
                .unwrap();
            while let Some(Ok(_)) = socket.next().await {}
        }

        let old = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let new = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let old_url = format!("ws://{}/ws/events", old.local_addr().unwrap());
        let new_url = format!("ws://{}/ws/events", new.local_addr().unwrap());
        let old_server = tokio::spawn(serve_and_hold(old));
        let new_server = tokio::spawn(serve_and_hold(new));

        let stored = Arc::new(std::sync::Mutex::new(test_ws_target(old_url.clone())));
        let lookup = stored.clone();
        let host = Arc::new(FollowingHost(Default::default()));
        let mut client = start_test_socket_loop_hosting(
            test_ws_target(old_url),
            move |_| std::future::ready(Some(lookup.lock().unwrap().clone())),
            Some(host.clone() as Arc<dyn WsHost>),
        );
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_READY_CHANNEL
        );
        assert!(host.0.lock().unwrap().is_empty());

        *stored.lock().unwrap() = test_ws_target(new_url.clone());
        let proxy = RemoteProxyState::new();
        proxy.tasks.lock().await.insert(5, client.entry.clone());
        proxy.redial(5).await;

        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_DISCONNECTED_CHANNEL
        );
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_READY_CHANNEL
        );
        assert_eq!(*host.0.lock().unwrap(), vec![new_url]);

        client.shutdown.send(true).unwrap();
        client.task.await.unwrap();
        old_server.abort();
        new_server.abort();
    }

    #[tokio::test]
    async fn a_retry_target_is_the_connection_as_stored_now() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let created = remote_workspace_connection_service::create(
            &db.conn,
            "box",
            "http://old.example:3080",
            "old-token",
            &[],
        )
        .await
        .unwrap();
        let initial = WsTarget::of(&created);
        assert_eq!(initial.url, "ws://old.example:3080/ws/events");

        remote_workspace_connection_service::update(
            &db.conn,
            created.id,
            "box",
            "https://new.example",
            "new-token",
            &[],
        )
        .await
        .unwrap();
        let current = stored_ws_target(db.conn.clone(), created.id, initial.clone())
            .await
            .expect("a stored connection has a target");
        assert_eq!(current.url, "wss://new.example/ws/events");
        assert_eq!(current.token, "new-token");

        // A lookup that fails keeps dialing the last address it found.
        let closed = crate::db::test_helpers::fresh_in_memory_db().await;
        closed.conn.close_by_ref().await.unwrap();
        let kept = stored_ws_target(closed.conn.clone(), created.id, current.clone())
            .await
            .expect("a failed lookup keeps the last target");
        assert_eq!(kept.url, current.url);

        remote_workspace_connection_service::delete(&db.conn, created.id)
            .await
            .unwrap();
        assert!(stored_ws_target(db.conn.clone(), created.id, current)
            .await
            .is_none());
    }

    // ─── Dialing the remote host ───────────────────────────────────────

    /// Answers every name with these addresses, in this order: the DNS answer
    /// a test needs, where the system resolver gives this machine's own.
    #[derive(Clone)]
    struct FixedResolver(Vec<std::net::SocketAddr>);

    impl Service<hyper_util::client::legacy::connect::dns::Name> for FixedResolver {
        type Response = std::vec::IntoIter<std::net::SocketAddr>;
        type Error = std::io::Error;
        type Future = std::future::Ready<Result<Self::Response, Self::Error>>;

        fn poll_ready(
            &mut self,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Ready(Ok(()))
        }

        fn call(&mut self, _: hyper_util::client::legacy::connect::dns::Name) -> Self::Future {
            std::future::ready(Ok(self.0.clone().into_iter()))
        }
    }

    /// Accepts one event socket, greets it with `__ready__`, holds it open.
    fn serve_ready_socket(listener: tokio::net::TcpListener) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_test_socket(stream).await;
            socket
                .send(Message::Text(
                    lifecycle_frame(WS_READY_CHANNEL).to_string().into(),
                ))
                .await
                .unwrap();
            while socket.next().await.is_some() {}
        })
    }

    async fn expect_ready(socket: &mut RemoteWsSocket) {
        let frame = tokio::time::timeout(Duration::from_secs(30), socket.next())
            .await
            .expect("the server greets the socket")
            .expect("the socket stays open")
            .expect("a frame arrives");
        assert!(matches!(frame, Message::Text(text) if text.contains(WS_READY_CHANNEL)));
    }

    /// Wait for a [`serve_ready_socket`] task once its client has hung up.
    async fn finish(server: tokio::task::JoinHandle<()>) {
        tokio::time::timeout(Duration::from_secs(30), server)
            .await
            .expect("the server sees the client hang up")
            .unwrap();
    }

    /// #930: Windows resolves `localhost` to `::1` first, and WSL's mirrored
    /// networking never answers a SYN from Windows to it. The event socket has
    /// to go on to the address that does answer — as the connection's HTTP
    /// calls always did — instead of spending its whole timeout on the first.
    #[tokio::test]
    async fn an_event_socket_gets_past_an_address_that_never_answers() {
        let Ok(listener) = tokio::net::TcpListener::bind("[::1]:0").await else {
            eprintln!("skipped: no IPv6 loopback to serve the answering address on");
            return;
        };
        let port = listener.local_addr().unwrap().port();
        let server = serve_ready_socket(listener);
        // TEST-NET-1 (RFC 5737) plays `::1`'s part: it is routed nowhere, so a
        // SYN to it normally goes unanswered. A network that rejects it at
        // once lets a dial without the race through as well; this test tells
        // the two apart wherever the SYN is dropped instead.
        let silent = std::net::SocketAddr::from(([192, 0, 2, 1], port));
        let answering = std::net::SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, port));
        let connector = HttpConnector::new_with_resolver(FixedResolver(vec![silent, answering]));
        let request = ws_request_with_subprotocol_auth(
            &format!("ws://wsl.test:{port}{WS_EVENTS_PATH}"),
            WS_EVENT_PROTOCOL,
            "private-token-sentinel",
            &HeaderMap::new(),
        )
        .unwrap();

        let (mut socket, _) = tokio::time::timeout(
            WS_CONNECT_TIMEOUT,
            connect_remote_ws_via(connector, request),
        )
        .await
        .expect("the dial must not spend its whole timeout on the silent address")
        .expect("the answering address accepts the socket");
        expect_ready(&mut socket).await;
        drop(socket);
        finish(server).await;
    }

    /// The dial takes the host as the URL writes it: a name goes to the system
    /// resolver, and an IPv6 literal keeps the brackets its address needs.
    #[tokio::test]
    async fn an_event_socket_dials_a_host_name_and_an_ipv6_literal() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = serve_ready_socket(listener);
        let mut socket = connect_with_subprotocol_auth(
            &format!("ws://localhost:{port}{WS_EVENTS_PATH}"),
            WS_EVENT_PROTOCOL,
            "private-token-sentinel",
            &HeaderMap::new(),
        )
        .await
        .expect("`localhost` reaches a server on 127.0.0.1");
        expect_ready(&mut socket).await;
        drop(socket);
        finish(server).await;

        let Ok(listener) = tokio::net::TcpListener::bind("[::1]:0").await else {
            eprintln!("skipped the IPv6 literal: no IPv6 loopback");
            return;
        };
        let port = listener.local_addr().unwrap().port();
        let server = serve_ready_socket(listener);
        let mut socket = connect_with_subprotocol_auth(
            &format!("ws://[::1]:{port}{WS_EVENTS_PATH}"),
            WS_EVENT_PROTOCOL,
            "private-token-sentinel",
            &HeaderMap::new(),
        )
        .await
        .expect("a bracketed IPv6 literal is dialed as that address");
        expect_ready(&mut socket).await;
        drop(socket);
        finish(server).await;
    }

    /// The connector only labels a failed dial; the log line still names the
    /// I/O error's kind, as it did when tungstenite dialed.
    #[tokio::test]
    async fn a_refused_event_socket_names_its_io_error_kind() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let error = connect_with_subprotocol_auth(
            &format!("ws://{address}{WS_EVENTS_PATH}"),
            WS_EVENT_PROTOCOL,
            "private-token-sentinel",
            &HeaderMap::new(),
        )
        .await
        .expect_err("nothing listens there any more");
        assert_eq!(
            error.to_string(),
            "WebSocket I/O error (connection refused)"
        );
    }

    // ─── i18n key wire-format tripwire ─────────────────────────────────
    //
    // The frontend branches on these exact literal strings. If anyone
    // renames the Rust constants without updating the TS side
    // (`UPLOAD_I18N_KEY_*` in `src/lib/api.ts`), the test still passes
    // but runtime degrades silently — that's why we pin the literals
    // here instead of asserting `KEY == KEY`. CI will fail loudly the
    // moment somebody touches one side, forcing the lockstep edit.

    #[test]
    fn upload_i18n_keys_have_expected_values() {
        assert_eq!(UPLOAD_I18N_KEY_TOO_LARGE, "errors.upload.tooLarge");
        assert_eq!(UPLOAD_I18N_KEY_NOT_A_FILE, "errors.upload.notAFile");
    }

    #[test]
    fn app_command_error_with_i18n_roundtrips_through_serde() {
        // Reproduces the end-to-end path: error built in
        // `read_local_file_for_upload` → serialized for IPC → parsed by
        // the frontend's `extractAppCommandError` (which mirrors serde's
        // shape). If serde ever drops `i18n_key` / `i18n_params` from
        // the wire format, the frontend silently demotes to the
        // generic-failure toast — this test pins the contract.
        let err = upload_too_large_error(
            "Local file exceeds the upload size limit",
            41943040,
            UPLOAD_MAX_BYTES,
        );

        let json = serde_json::to_value(&err).expect("serialize");
        assert_eq!(json["i18n_key"], "errors.upload.tooLarge");
        assert_eq!(json["i18n_params"]["size"], "41943040");
        assert_eq!(json["i18n_params"]["limit"], UPLOAD_MAX_BYTES.to_string());
        assert_eq!(json["code"], "invalid_input");

        let parsed: AppCommandError = serde_json::from_value(json).expect("deserialize");
        assert_eq!(parsed.i18n_key.as_deref(), Some("errors.upload.tooLarge"));
        let params = parsed.i18n_params.expect("params");
        assert_eq!(params.get("size").map(String::as_str), Some("41943040"));
        assert_eq!(
            params.get("limit").map(String::as_str),
            Some(UPLOAD_MAX_BYTES.to_string().as_str())
        );
    }

    #[tokio::test]
    async fn a_local_file_over_the_cap_is_the_callers_fault() {
        // 选了超过上限的本地文件是调用方的输入问题，要回 invalid_input，
        // 和服务器上传的「太大」一致；回 io_error 会被遥测算成服务器出错。
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("big.bin");
        let file = std::fs::File::create(&path).expect("create");
        file.set_len(UPLOAD_MAX_BYTES + 1).expect("set_len");
        drop(file);

        let err = match read_local_file_for_upload(path.display().to_string()).await {
            Ok(_) => panic!("oversized file must be rejected"),
            Err(e) => e,
        };
        assert_eq!(err.code, AppErrorCode::InvalidInput, "{err:?}");
        assert_eq!(err.i18n_key.as_deref(), Some(UPLOAD_I18N_KEY_TOO_LARGE));
        let params = err.i18n_params.expect("params");
        assert_eq!(
            params.get("limit").map(String::as_str),
            Some(UPLOAD_MAX_BYTES.to_string().as_str())
        );
    }

    #[test]
    fn app_command_error_omits_i18n_when_absent() {
        // The `#[serde(skip_serializing_if = "Option::is_none")]`
        // attribute must hold — otherwise the WS proxy and HTTP API
        // would emit noisy `null` fields on every error. Pin it.
        let err = AppCommandError::io_error("plain error");
        let json = serde_json::to_value(&err).expect("serialize");
        assert!(json.get("i18n_key").is_none());
        assert!(json.get("i18n_params").is_none());
        assert!(json.get("detail").is_none());
    }

    #[test]
    fn upload_i18n_params_helper_builds_map() {
        let params = upload_i18n_params([("a", "1".to_string()), ("b", "two".to_string())]);
        assert_eq!(params.get("a").map(String::as_str), Some("1"));
        assert_eq!(params.get("b").map(String::as_str), Some("two"));
        assert_eq!(params.len(), 2);
    }

    // ─── base64 size cap boundary ──────────────────────────────────────

    #[test]
    fn remote_upload_max_base64_len_admits_exact_limit_payload() {
        // A payload of exactly `UPLOAD_MAX_BYTES` raw bytes encodes to
        // a base64 string that MUST pass the pre-decode guard — anything
        // else means we'd reject a legitimate maximum-sized upload.
        let raw = vec![0u8; UPLOAD_MAX_BYTES as usize];
        let encoded = STANDARD.encode(&raw);
        assert!(
            encoded.len() <= REMOTE_UPLOAD_MAX_BASE64_LEN,
            "max-size base64 ({}) exceeds the constant ({})",
            encoded.len(),
            REMOTE_UPLOAD_MAX_BASE64_LEN
        );
    }

    #[test]
    fn remote_upload_max_base64_len_matches_formula() {
        // Lock the formula: any deviation from `ceil(N/3)*4 + 4` will
        // either tighten the cap (false-negative risk) or widen it
        // (defeats the pre-allocation guard). Both warrant a deliberate
        // commit message rather than silent drift.
        let expected = (UPLOAD_MAX_BYTES as usize).div_ceil(3) * 4 + 4;
        assert_eq!(REMOTE_UPLOAD_MAX_BASE64_LEN, expected);
    }

    // ─── filename sanitization ─────────────────────────────────────────

    #[test]
    fn sanitize_upload_file_name_preserves_plain_names() {
        assert_eq!(sanitize_upload_file_name("notes.md"), "notes.md");
        assert_eq!(
            sanitize_upload_file_name("with spaces 中文.pdf"),
            "with spaces 中文.pdf"
        );
    }

    #[test]
    fn sanitize_upload_file_name_strips_header_injection_chars() {
        // `reqwest::multipart::Part::file_name` does not escape these.
        // A CRLF followed by a header name would inject an extra header
        // line into the Content-Disposition. Control chars (CR, LF,
        // tab, NUL, …) are filtered out entirely, while quote, slash
        // and backslash are mapped to `_` so the visible name still
        // makes sense to the user.
        let evil = "leak.txt\r\nX-Auth: bad";
        assert_eq!(sanitize_upload_file_name(evil), "leak.txtX-Auth: bad");

        let punctuation = "foo\"bar\\baz/qux.txt";
        assert_eq!(
            sanitize_upload_file_name(punctuation),
            "foo_bar_baz_qux.txt"
        );

        // NUL is a control char and gets filtered out — *not* replaced
        // with `_`. Either result kills the header-injection vector;
        // pinning the observed behavior so any future change to
        // `is_control()` semantics or the filter ordering is loud.
        let with_nul = "foo\0bar.txt";
        assert_eq!(sanitize_upload_file_name(with_nul), "foobar.txt");
    }

    #[test]
    fn sanitize_upload_file_name_falls_back_when_empty() {
        assert_eq!(sanitize_upload_file_name(""), "file");
        assert_eq!(sanitize_upload_file_name("   "), "file");
        // Entirely control chars: filtered to empty, then fallback.
        assert_eq!(sanitize_upload_file_name("\r\n\t\0"), "file");
    }

    #[test]
    fn sanitize_upload_file_name_caps_length_at_255_chars() {
        let name = "a".repeat(300);
        let result = sanitize_upload_file_name(&name);
        assert_eq!(result.chars().count(), 255);
    }

    // ─── MIME guess ────────────────────────────────────────────────────

    #[test]
    fn guess_mime_from_path_handles_common_extensions() {
        let cases = [
            ("/tmp/foo.json", Some("application/json")),
            ("/tmp/foo.PDF", Some("application/pdf")), // case-insensitive
            ("/tmp/foo.unknown", None),
            ("/tmp/no-extension", None),
        ];
        for (path, expected) in cases {
            assert_eq!(
                guess_mime_from_path(std::path::Path::new(path)),
                expected.map(str::to_string),
                "case: {path}"
            );
        }
    }

    // ─── 远端拒绝窗口口令的标记 ───────────────────────────────────────────

    fn fake_connection(base_url: String) -> RemoteWorkspaceConnectionInfo {
        RemoteWorkspaceConnectionInfo {
            id: 1,
            name: "fake remote".to_string(),
            base_url,
            token: "fake-token".to_string(),
            headers: Vec::new(),
            sort_order: 0,
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
            token_unreadable: false,
        }
    }

    fn json_response(status_line: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\n\
             Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    fn rejection_reason(error: &AppCommandError) -> Option<&str> {
        error
            .i18n_params
            .as_ref()
            .and_then(|params| params.get("reason"))
            .map(String::as_str)
    }

    /// 起一个只回一次 `response` 的假服务器，对它调一次 `call_api`。
    async fn call_api_against(response: String) -> AppCommandError {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(serve_sequence(listener, vec![response]));
        let proxy = RemoteProxyState::new();
        let conn = fake_connection(format!("http://{addr}"));
        let err = call_api(&proxy, &conn, "git_push", None, None)
            .await
            .expect_err("the fake server answers with an error");
        server.await.unwrap();
        err
    }

    #[test]
    fn token_rejected_carries_the_marker_outside_detail() {
        let err = token_rejected();
        assert!(matches!(err.code, AppErrorCode::AuthenticationFailed));
        assert_eq!(err.message, "Remote Workspace token is invalid");
        assert_eq!(err.detail, None);
        assert_eq!(err.i18n_key, None);
        assert_eq!(rejection_reason(&err), Some("remote_token_rejected"));
    }

    #[tokio::test]
    async fn call_api_marks_a_401_as_the_window_token_rejected() {
        let err = call_api_against(json_response("401 Unauthorized", "")).await;
        assert!(matches!(err.code, AppErrorCode::AuthenticationFailed));
        assert_eq!(err.detail, None);
        assert_eq!(rejection_reason(&err), Some(REMOTE_TOKEN_REJECTED));
    }

    #[tokio::test]
    async fn call_api_passes_a_commands_own_auth_failure_through_unmarked() {
        let err = call_api_against(json_response(
            "422 Unprocessable Entity",
            r#"{"code":"authentication_failed","message":"git push: authentication failed"}"#,
        ))
        .await;
        assert!(matches!(err.code, AppErrorCode::AuthenticationFailed));
        assert_eq!(err.message, "git push: authentication failed");
        assert_eq!(rejection_reason(&err), None);
    }

    // ─── 标了长超时的请求不受 30 秒读超时限制（#2092） ─────────────────────

    /// 远端收到请求后一直不回字节（比如建项目时在装依赖），比 30 秒的读超时
    /// 还久才回。调用方给了更长的 `timeout_ms`，就得等到它回来。
    #[tokio::test]
    async fn call_api_with_a_long_timeout_waits_past_the_read_timeout() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let _ = stream.read(&mut buf).await.unwrap();
            tokio::time::sleep(HTTP_TIMEOUT + Duration::from_secs(3)).await;
            let response = json_response("200 OK", r#"{"path":"/fake/qa-project"}"#);
            let _ = stream.write_all(response.as_bytes()).await;
            let _ = stream.flush().await;
        });
        let proxy = RemoteProxyState::new();
        let conn = fake_connection(format!("http://{addr}"));
        let value = call_api(&proxy, &conn, "create_shadcn_project", None, Some(120_000))
            .await
            .expect("a 120s timeout must outlast 33s of silence");
        assert_eq!(value["path"], "/fake/qa-project");
        server.await.unwrap();
    }
}
