//! Cowork integration for the standalone `codeg-server`.
//!
//! Cowork (an enterprise deployment that runs one `codeg-server` per employee
//! behind a portal + nginx SSO) configures the server through environment
//! variables only. Everything Cowork-specific lives in this module so upstream
//! merges keep touching a handful of call sites:
//!
//! * `bin/codeg_server.rs` calls [`init_process_env`] once, single-threaded,
//!   before anything else reads the environment, and takes the access token
//!   from [`token_override`] instead of `CODEG_TOKEN`.
//! * `web/router.rs` merges [`api_routes`] into the authenticated API.
//! * The self-update handlers call [`ensure_update_allowed`] /
//!   [`ensure_reexec_allowed`].
//! * In cowork mode (`CODEG_COWORK_PORTAL`), a few read handlers pass their
//!   response through the `redact_*` filters and the matching write handlers
//!   through the `restore_*` helpers (access token, agent env, grok API key,
//!   model provider API key); see "Secret redaction" below.
//! * `bin/codeg_server.rs` calls [`secure_db_files`] around
//!   `db::init_database` so `codeg.db` and its sidecars are 0600.
//!
//! Environment contract (`COWORK_<X>` is an alias of `CODEG_<X>`; the
//! `CODEG_` name wins when both are set):
//!
//! | variable | effect |
//! |---|---|
//! | `CODEG_TOKEN_FILE` | read the access token from this file (trimmed). Wins over `CODEG_TOKEN` and the persisted token, and is never persisted. `-` or `/dev/stdin` reads it from fd 0 (e.g. systemd `StandardInput=file:`), after which fd 0 is pointed at `/dev/null`. Unreadable or empty file = fatal. |
//! | `CODEG_PROJECTS_ROOT` | directory new projects are created in; `mkdir -p` at startup. |
//! | `CODEG_UPDATE_DISABLED` | truthy: self-update / update checks answer with an error. |
//! | `CODEG_COWORK_PORTAL` | truthy: the web UI runs behind the Cowork portal (account menu). |
//! | `CODEG_HOST`, `CODEG_PORT`, `CODEG_DATA_DIR`, `CODEG_STATIC_DIR` | upstream meaning; only the `COWORK_` alias is added. |
//! | `CODEG_LISTEN` / `COWORK_LISTEN` / `PASEO_LISTEN` | `host:port` fallback for whichever of host/port is still unset. |
//! | `CODEG_LISTEN_INHERITED` | truthy: serve only on a listening socket passed in (systemd socket activation, `LISTEN_FDS`, or handed over by the previous program in a handoff) and exit when there is none, never binding `CODEG_HOST:CODEG_PORT` (#2765, `web::listen_fd`). Without it a passed-in socket is still used. |
//! | `CODEG_PUBLIC_ORIGIN` | portal mode: extra browser origins (comma-separated) allowed besides the request's own. |
//! | `CODEG_TELEMETRY`, `CODEG_TELEMETRY_*` | reporting to Sentry: the DSNs set here, else those a release build carries; `CODEG_TELEMETRY=off` turns it off. Read and removed from the environment by [`crate::telemetry::take_env`]. See `docs/telemetry.md`. |
//! | `CODEG_SHARED_NPM_PREFIX` | an npm prefix (absolute) where the administrator installed agents for every user, read-only to us (Cowork: `/usr`, its ACP adapters and CLIs). npx agents are also looked up in its `bin/` and read their version from its `lib/node_modules` ([`shared_npm_prefix`]). |
//!
//! In portal mode `CODEG_BRIDGE_PORTS` defaults to `off` (the ports after
//! ours are the neighbouring employees' servers), and `/api` + `/ws` requests
//! from a foreign `Origin` are refused ([`origin_guard`]): nginx injects the
//! employee's token from the portal cookie, so authentication is ambient.
//!
//! After reading, the secrets are removed from the process environment so no
//! child (ACP agents, terminals, `codeg-mcp`, git helpers) inherits them:
//! `CODEG_TOKEN`, `CODEG_TOKEN_FILE`, every `COWORK_TOKEN*`, `PASEO_PASSWORD`,
//! `COWORK_PASSWORD`. When the token came from a file or any of those was set,
//! the process is also marked non-dumpable on Linux, so another process of the
//! same user (an agent) cannot read the server's `/proc/<pid>/environ` (which
//! still holds the original environment block) or its memory.
//!
//! The token is never printed when it is hidden ([`hide_token`]: cowork mode,
//! or supplied through `CODEG_TOKEN_FILE` / `CODEG_TOKEN`); in-place restarts
//! (self-update, restart, rollback) are refused when it came from a file,
//! since the stripped `CODEG_TOKEN_FILE` would not survive the re-exec.
//! The handoff (`/api/handoff`, #1982) is not refused: it hands the token, its
//! source and the telemetry settings to the new program through an inherited
//! pipe ([`HandoffSecrets`]), never on disk, in the environment or on the
//! command line.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, OnceLock};

use axum::{extract::Extension, routing::post, Json, Router};
use serde::{Deserialize, Serialize};

use crate::acp::types::ConnectionStatus;
use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::models::FolderDetail;
use crate::web::shutdown::ShutdownSignal;

/// User-visible product name reported to the web UI.
/// 显示名只在 `brand::DISPLAY_NAME` 一处定义，这里指向它。
pub const PRODUCT_NAME: &str = crate::brand::DISPLAY_NAME;

/// What the web UI shows in place of the real token (settings page) and what
/// the SSO'd browser sends; Cowork's nginx overwrites it with the real one.
pub const SSO_PLACEHOLDER_TOKEN: &str = "cowork-sso";

/// Variables with a `COWORK_` alias.
const ALIASED: &[&str] = &[
    "HOST",
    "PORT",
    "DATA_DIR",
    "STATIC_DIR",
    "PROJECTS_ROOT",
    "TOKEN_FILE",
    "UPDATE_DISABLED",
    "PUBLIC_ORIGIN",
];

/// Exact names removed from the process environment after startup.
const SECRET_VARS: &[&str] = &[
    "CODEG_TOKEN",
    "CODEG_TOKEN_FILE",
    "PASEO_PASSWORD",
    "COWORK_PASSWORD",
];

/// Name prefixes removed from the process environment after startup.
const SECRET_PREFIXES: &[&str] = &["COWORK_TOKEN"];

/// Where the access token came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TokenSource {
    /// `CODEG_TOKEN_FILE` (or its alias).
    File,
    /// `CODEG_TOKEN`.
    Env,
    /// Neither: upstream behavior (persisted or generated).
    Default,
}

/// Cowork settings resolved once at startup.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CoworkSettings {
    pub projects_root: Option<PathBuf>,
    pub portal: bool,
    pub update_disabled: bool,
    /// `CODEG_PUBLIC_ORIGIN`: extra allowed browser origins (normalized).
    pub public_origins: Vec<String>,
    /// `CODEG_SHARED_NPM_PREFIX`: the administrator's npm prefix (absolute).
    pub shared_npm_prefix: Option<PathBuf>,
    token_file: Option<String>,
    env_token: Option<String>,
}

struct Resolved {
    settings: CoworkSettings,
    token: Option<String>,
    source: TokenSource,
    /// 启动时从环境里删掉过密钥（[`strip_secret_env`]）。原地换程序（#1982）以后新程序拿不到它们。
    secrets_stripped: bool,
}

static RESOLVED: OnceLock<Resolved> = OnceLock::new();

fn non_empty(value: Option<String>) -> Option<String> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// `1`, `true`, `yes`, `on` (any case) — anything else, unset included, is no.
pub fn truthy(value: Option<&str>) -> bool {
    value.is_some_and(|v| {
        matches!(
            v.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    })
}

/// `CODEG_<key>`, else `COWORK_<key>`, empty treated as unset.
fn lookup(env: &dyn Fn(&str) -> Option<String>, key: &str) -> Option<String> {
    non_empty(env(&format!("CODEG_{key}"))).or_else(|| non_empty(env(&format!("COWORK_{key}"))))
}

/// Split a `host:port` (`[::1]:6801` too) listen address.
pub fn split_listen(listen: &str) -> Option<(String, u16)> {
    let (host, port) = listen.trim().rsplit_once(':')?;
    let port = port.parse::<u16>().ok()?;
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if host.is_empty() {
        return None;
    }
    Some((host.to_string(), port))
}

/// The `CODEG_<X>` values the alias / listen rules add, as (name, value)
/// pairs to export. Pure so it can be tested without touching the process env.
pub fn alias_exports(env: &dyn Fn(&str) -> Option<String>) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for key in ALIASED {
        let codeg = format!("CODEG_{key}");
        if non_empty(env(&codeg)).is_none() {
            if let Some(value) = non_empty(env(&format!("COWORK_{key}"))) {
                out.push((codeg, value));
            }
        }
    }
    let have = |name: &str| non_empty(env(name)).is_some() || out.iter().any(|(n, _)| n == name);
    let listen = ["CODEG_LISTEN", "COWORK_LISTEN", "PASEO_LISTEN"]
        .iter()
        .find_map(|name| non_empty(env(name)))
        .and_then(|l| split_listen(&l));
    let (have_host, have_port) = (have("CODEG_HOST"), have("CODEG_PORT"));
    if let Some((host, port)) = listen {
        if !have_host {
            out.push(("CODEG_HOST".to_string(), host));
        }
        if !have_port {
            out.push(("CODEG_PORT".to_string(), port.to_string()));
        }
    }
    out
}

/// Variables portal mode sets when the operator left them unset: the dev-server
/// port bridge is off, because by default it claims the 10 ports after ours,
/// and in Cowork those are the neighbouring employees' servers (a bridge that
/// grabs one while its owner restarts keeps that owner from binding).
pub fn portal_env_defaults(
    env: &dyn Fn(&str) -> Option<String>,
    portal: bool,
) -> Vec<(String, String)> {
    let mut out = Vec::new();
    if portal
        && env("CODEG_BRIDGE_PORTS").is_none()
        && non_empty(env("CODEG_BRIDGE_HOST_PATTERN")).is_none()
    {
        out.push(("CODEG_BRIDGE_PORTS".to_string(), "off".to_string()));
    }
    out
}

/// `codeg-server --supervise` (the upstream Docker supervisor) returns before
/// [`init_process_env`]: it keeps its environment and stays dumpable, and a
/// stdin token could be read only once. So refuse it whenever Cowork secrets
/// or cowork mode are configured; with a plain `CODEG_TOKEN` (upstream Docker)
/// it runs, but non-dumpable so agents cannot read its `/proc/<pid>/environ`.
pub fn supervise_preflight() -> Result<(), String> {
    let env = |k: &str| std::env::var(k).ok();
    let secret: Vec<String> = std::env::vars_os()
        .filter_map(|(k, _)| k.into_string().ok())
        .filter(|k| is_secret_var(k) && k != "CODEG_TOKEN")
        .collect();
    let portal =
        truthy(env("CODEG_COWORK_PORTAL").as_deref()) || truthy(env("COWORK_PORTAL").as_deref());
    if portal || !secret.is_empty() {
        let mut what = secret;
        if portal {
            what.push("CODEG_COWORK_PORTAL".to_string());
        }
        return Err(format!(
            "--supervise is not supported with {}: run codeg-server directly (systemd restarts it)",
            what.join(", ")
        ));
    }
    if non_empty(env("CODEG_TOKEN")).is_some() {
        make_non_dumpable();
    }
    Ok(())
}

/// Resolve the Cowork settings from an environment lookup (after aliases have
/// been applied). Pure; relative projects roots are resolved against `cwd`.
pub fn resolve_settings(env: &dyn Fn(&str) -> Option<String>, cwd: &Path) -> CoworkSettings {
    let projects_root = lookup(env, "PROJECTS_ROOT").map(|root| {
        let root = PathBuf::from(root);
        let root = if root.is_absolute() {
            root
        } else {
            cwd.join(root)
        };
        normalize(&root)
    });
    CoworkSettings {
        projects_root,
        // `CODEG_COWORK_PORTAL`; `COWORK_PORTAL` is its alias.
        portal: truthy(env("CODEG_COWORK_PORTAL").as_deref())
            || truthy(env("COWORK_PORTAL").as_deref()),
        update_disabled: truthy(lookup(env, "UPDATE_DISABLED").as_deref()),
        public_origins: lookup(env, "PUBLIC_ORIGIN")
            .map(|raw| raw.split(',').filter_map(normalize_origin).collect())
            .unwrap_or_default(),
        // Absolute only: a relative prefix would follow the server's cwd.
        shared_npm_prefix: lookup(env, "SHARED_NPM_PREFIX")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .map(|p| normalize(&p)),
        token_file: lookup(env, "TOKEN_FILE"),
        env_token: non_empty(env("CODEG_TOKEN")),
    }
}

/// Lexically drop `.` and `..` components (no filesystem access).
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn reads_stdin(path: &str) -> bool {
    path == "-" || path == "/dev/stdin" || path == "/dev/fd/0" || path == "/proc/self/fd/0"
}

/// Read and trim a token from `path` (`-` / `/dev/stdin` = fd 0).
pub fn read_token_file(path: &str) -> Result<String, String> {
    let raw = if reads_stdin(path) {
        let mut buf = String::new();
        std::io::Read::read_to_string(&mut std::io::stdin(), &mut buf)
            .map_err(|e| format!("cannot read the access token from stdin: {e}"))?;
        buf
    } else {
        std::fs::read_to_string(path)
            .map_err(|e| format!("cannot read CODEG_TOKEN_FILE {path}: {e}"))?
    };
    let token = raw.trim().to_string();
    if token.is_empty() {
        return Err(format!("CODEG_TOKEN_FILE {path} is empty"));
    }
    Ok(token)
}

/// Whether `name` is one of the secrets stripped from the environment.
pub fn is_secret_var(name: &str) -> bool {
    SECRET_VARS.contains(&name) || SECRET_PREFIXES.iter().any(|p| name.starts_with(p))
}

/// Remove every secret variable from this process's environment, so children
/// spawned afterwards cannot inherit them. Returns the names removed.
///
/// Must run while the process is still single-threaded.
pub fn strip_secret_env() -> Vec<String> {
    let names: Vec<String> = std::env::vars_os()
        .filter_map(|(k, _)| k.into_string().ok())
        .filter(|k| is_secret_var(k))
        .collect();
    for name in &names {
        std::env::remove_var(name);
    }
    names
}

#[cfg(unix)]
fn detach_stdin() {
    // SAFETY: plain libc calls on fds we own; failure leaves fd 0 as it was.
    unsafe {
        let devnull = libc::open(c"/dev/null".as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC);
        if devnull >= 0 {
            libc::dup2(devnull, 0);
            libc::close(devnull);
        }
    }
}

#[cfg(not(unix))]
fn detach_stdin() {}

#[cfg(target_os = "linux")]
fn make_non_dumpable() {
    // Same-user processes (the agents this server spawns) can otherwise read
    // `/proc/<server pid>/environ` and `/proc/<server pid>/mem`. Not inherited
    // across exec, so children are unaffected.
    // SAFETY: prctl(PR_SET_DUMPABLE) has no memory-safety preconditions.
    let rc = unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) };
    if rc != 0 {
        eprintln!(
            "[cowork] WARN: prctl(PR_SET_DUMPABLE, 0) failed: {}",
            std::io::Error::last_os_error()
        );
    }
}

#[cfg(not(target_os = "linux"))]
fn make_non_dumpable() {}

/// One-shot startup for `codeg-server`: apply `COWORK_*` aliases, read the
/// token file, create the projects root, strip secrets from the environment.
///
/// Call from `main` before any thread is spawned and before anything else
/// reads `CODEG_*`. An `Err` is fatal (fail closed: a configured token file
/// that cannot be read must not fall back to a generated token).
pub fn init_process_env() -> Result<(), String> {
    // 交接（#1982）原地换上来的：上一代把令牌、遥测配置经一根继承的管道交过来了。
    let handed = take_handed_secrets()?;
    let env = |k: &str| std::env::var(k).ok();
    for (name, value) in alias_exports(&env) {
        std::env::set_var(name, value);
    }
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
    let mut settings = resolve_settings(&env, &cwd);
    // The token is kept once, in `Resolved::token`, not in the settings that
    // `settings()` hands out.
    let env_token = settings.env_token.take();

    let (token, source) = match (&handed, settings.token_file.as_deref()) {
        // 令牌文件、`CODEG_TOKEN` 都已经从环境里删掉（fd 0 也换成了空设备），用交过来的。
        (Some(handed), _) => (handed.token.clone(), handed.token_source),
        (None, Some(path)) => {
            let token = read_token_file(path)?;
            if reads_stdin(path) {
                detach_stdin();
            }
            (Some(token), TokenSource::File)
        }
        (None, None) => match env_token {
            Some(t) => (Some(t), TokenSource::Env),
            None => (None, TokenSource::Default),
        },
    };

    for (name, value) in portal_env_defaults(&env, settings.portal) {
        std::env::set_var(name, value);
    }

    if let Some(root) = settings.projects_root.as_deref() {
        std::fs::create_dir_all(root)
            .map_err(|e| format!("cannot create CODEG_PROJECTS_ROOT {}: {e}", root.display()))?;
    }

    // `CODEG_TELEMETRY_*`: read here and removed, like the secrets below.
    // 交接换上来的：用上一代启动时读到的那几个（环境里已经没有了）。
    let secrets_handed_stripped = handed.as_ref().is_some_and(|h| h.secrets_stripped);
    crate::telemetry::take_env_from(handed.map(|h| h.telemetry_env));

    let stripped = strip_secret_env();
    let secrets_stripped = !stripped.is_empty() || secrets_handed_stripped;
    // The original environment block stays readable at /proc/<pid>/environ
    // after `remove_var`; hide it (and our memory) from same-user processes
    // whenever it held a secret or the token came from a file.
    if source == TokenSource::File || secrets_stripped {
        make_non_dumpable();
    }

    let _ = RESOLVED.set(Resolved {
        settings,
        token,
        source,
        secrets_stripped,
    });
    Ok(())
}

fn resolved() -> Option<&'static Resolved> {
    RESOLVED.get()
}

/// Settings resolved by [`init_process_env`]; defaults (all off) when it never
/// ran (desktop app, tests).
pub fn settings() -> CoworkSettings {
    resolved().map(|r| r.settings.clone()).unwrap_or_default()
}

/// `CODEG_SHARED_NPM_PREFIX`: the npm prefix an administrator installed agents
/// into for every user of the machine, `None` when unset (desktop app, tests,
/// upstream deployments) — then nothing below changes.
///
/// Cowork installs the ACP adapters (`claude-agent-acp`, `codex-acp`) there
/// once, next to the `claude` / `codex` / `grok` CLIs, so an employee never
/// installs them (AI QA #109). The lookup comes AFTER every per-user place
/// (PATH, `~/.local/bin`, the npm global prefix): a copy the employee
/// installed himself, which lands in `~/.codeg/npm-global`, keeps winning, as
/// it already does for the CLIs (`codeg@.service` puts `~/.codeg/npm-global/bin`
/// first on PATH).
pub fn shared_npm_prefix() -> Option<PathBuf> {
    // Unit tests never run `init_process_env`: read the variable as it stands
    // (tests set it with `temp_env`), through the same rules.
    #[cfg(test)]
    if resolved().is_none() {
        return resolve_settings(&|k| std::env::var(k).ok(), Path::new("/")).shared_npm_prefix;
    }
    resolved().and_then(|r| r.settings.shared_npm_prefix.clone())
}

/// The token override for `resolve_persisted_server_token`: the token file's
/// content, else `CODEG_TOKEN` (captured before it was stripped). Falls back to
/// reading `CODEG_TOKEN` when [`init_process_env`] never ran.
pub fn token_override() -> Option<String> {
    match resolved() {
        Some(r) => r.token.clone(),
        None => std::env::var("CODEG_TOKEN").ok(),
    }
}

/// Where the token came from (for startup logging).
pub fn token_source() -> TokenSource {
    resolved().map(|r| r.source).unwrap_or(TokenSource::Default)
}

/// What `codeg-server` prints for the token on stderr at startup: never the
/// value when it is hidden (cowork mode, or supplied by the operator).
pub fn token_for_log(token: &str) -> String {
    if hide_token() {
        "(hidden)".to_string()
    } else {
        token.to_string()
    }
}

/// One info line with the resolved Cowork settings (never the token).
pub fn log_startup() {
    let Some(r) = resolved() else { return };
    let s = &r.settings;
    if s.projects_root.is_none() && !s.portal && !s.update_disabled && r.source != TokenSource::File
    {
        return;
    }
    tracing::info!(
        "[cowork] projects_root={} portal={} update_disabled={} token_source={:?}",
        s.projects_root
            .as_deref()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| "-".into()),
        s.portal,
        s.update_disabled,
        r.source
    );
}

// ---- 优雅停机 ----

/// 正在跑 turn 的连接 ID。`list_connections()` 的状态读的是各连接的 `SessionState.status`（上游 40c05366f 起；
/// 之前回的是建连接时的值 `Connecting`，这里曾自己逐个读 `get_state` 绕过去）。
async fn prompting_connections(cm: &crate::acp::manager::ConnectionManager) -> Vec<String> {
    cm.list_connections()
        .await
        .into_iter()
        .filter(|c| c.status == ConnectionStatus::Prompting)
        .map(|c| c.id)
        .collect()
}

/// Cowork 升级 / `systemctl restart codeg@…` 时 systemd 发 SIGTERM。上游的 server 直接退出，正在跑的 turn 没头没尾地断在
/// transcript 里，重连后要靠事后收敛。这里：先关上发消息的闸门（之后来的消息回 `TurnInProgress`，网页放回排队区，#2177），再把本进程连接上还在跑的回合标成被打断（`cancelled` 并写上 `interrupted_at`，
/// 界面上和用户点「停止」分得开），再对每个 `prompting` 的连接发 cancel（这时 cancel 的 CAS 落空，不会再记成普通的「已取消」），
/// 等 agent 应答最多 5 秒，再 `disconnect_all`（它自带 500ms 宽限和兜底 kill 进程树），最后触发 WebSocket 任务退出、
/// axum 停收新连接。给 `axum::serve(...).with_graceful_shutdown`。
/// 兜底：触发后 8 秒还没退就 `process::exit(0)`（systemd 单元那边另有 TimeoutStopSec）。
///
/// `stdin_closed`：`CODEG_EXIT_ON_STDIN_EOF=1` 的 server（桌面版的本地 daemon、`codeg-cli --standalone`）
/// 读到 stdin EOF 时由读 stdin 的线程发来；和停机信号哪个先来都走下面同一条停机路。没设那个变量时是 `None`。
/// 停机时也关掉终端（和桌面 app 退出时一样），免得终端里起的东西在 server 退出后留下来。
pub async fn graceful_shutdown(
    state: Arc<AppState>,
    shutdown: Arc<ShutdownSignal>,
    stdin_closed: Option<tokio::sync::oneshot::Receiver<()>>,
) {
    tokio::select! {
        _ = wait_for_stop_signal() => {
            tracing::info!("[cowork] stop signal: cancelling running turns, disconnecting agents");
        }
        _ = crate::web::shutdown::stdin_closed(stdin_closed) => {
            tracing::info!("[cowork] stdin closed: cancelling running turns, disconnecting agents");
        }
    }
    stop_agents_for_exit(&state).await;
    shutdown.trigger();
    tokio::spawn(async {
        tokio::time::sleep(std::time::Duration::from_secs(8)).await;
        tracing::warn!("[cowork] stop: connections still open after 8s, exiting anyway");
        std::process::exit(0);
    });
}

/// 停机信号到了以后、axum 停收之前：打断在跑的回合、关终端、断开所有 agent 连接。
async fn stop_agents_for_exit(state: &Arc<AppState>) {
    let cm = &state.connection_manager;
    // 最先关上发消息的闸门（#2177）：下面取消回合时网页看到这一轮结束，会把排队区的头一条发过来；
    // 这时收下它，它会写进对话、几秒后随连接一起断掉，重启后也不在接着做的名单里。关上以后
    // 回 `TurnInProgress`，网页把它放回排队区（不标失败），重启连上、空闲了再自己发。
    cm.prompt_gate()
        .shut_for_exit(std::time::Duration::from_secs(2))
        .await;
    // 然后：本进程还在跑的回合先标成被打断，再发 cancel（cancel 的 CAS 这时落空，不会再写成普通的「已取消」）。
    // 有有效的重启意图时顺便记下这次打断了哪些对话，起来以后自己接上（`restart_resume`）。
    let interrupted =
        crate::restart_resume::interrupt_turns_for_shutdown(&state.data_dir, &state.db.conn, cm)
            .await;
    // #1681：侧栏上的「?」和还在等后台的对话落盘，重启后照样画「?」（断开以前，名单只在连接上）。
    crate::restart_resume::save_background_marks(
        &state.data_dir,
        cm,
        &state.event_broadcaster,
        &interrupted,
    )
    .await;
    let prompting = prompting_connections(cm).await;
    for id in &prompting {
        if let Err(e) = cm.cancel(&state.db.conn, id).await {
            tracing::warn!("[cowork] cancel {id} on shutdown: {e}");
        }
    }
    if !prompting.is_empty() {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            if prompting_connections(cm).await.is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
    }
    // 关终端要结束每个终端的整棵进程树、等约半秒宽限，放进阻塞任务，不占异步运行时的工作线程。
    let terminals = {
        let state = state.clone();
        tokio::task::spawn_blocking(move || state.terminal_manager.kill_all())
            .await
            .unwrap_or_else(|e| {
                tracing::warn!("[cowork] close terminals on shutdown: {e}");
                0
            })
    };
    // 设置页里等授权码的 ccr 登录子进程：整棵树收掉
    crate::acp::ccr_login::shutdown().await;
    let n = cm.disconnect_all().await;
    tracing::info!(
        "[cowork] stop: cancelled {} turn(s), closed {terminals} terminal(s), disconnected {n} agent connection(s)",
        prompting.len()
    );
}

async fn wait_for_stop_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut term = signal(SignalKind::terminate()).expect("install SIGTERM handler");
        let mut int = signal(SignalKind::interrupt()).expect("install SIGINT handler");
        let mut hup = signal(SignalKind::hangup()).expect("install SIGHUP handler");
        tokio::select! {
            _ = term.recv() => {}
            _ = int.recv() => {}
            _ = hup.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

/// Error for every self-update entry point when `CODEG_UPDATE_DISABLED` is on.
pub fn update_disabled_error() -> AppCommandError {
    AppCommandError::permission_denied(
        "Updates are disabled on this server (CODEG_UPDATE_DISABLED): Cowork manages the codeg version",
    )
}

/// `Err` when updates are disabled; call first in each update handler.
pub fn ensure_update_allowed() -> Result<(), AppCommandError> {
    if settings().update_disabled {
        Err(update_disabled_error())
    } else {
        Ok(())
    }
}

/// `Err` for anything that re-execs the server (update, restart, rollback):
/// updates disabled, or the token came from `CODEG_TOKEN_FILE` / `CODEG_TOKEN`,
/// which were stripped from the environment and so would be lost by a re-exec
/// (the new image would fall back to another token: lockout). Under the
/// upstream supervisor a restart is a relaunch with the supervisor's own
/// environment, which still holds `CODEG_TOKEN`, so that case is allowed.
pub fn ensure_reexec_allowed() -> Result<(), AppCommandError> {
    ensure_update_allowed()?;
    reexec_allowed_for(token_source(), crate::update::runtime::is_supervised())
}

fn reexec_allowed_for(source: TokenSource, supervised: bool) -> Result<(), AppCommandError> {
    match source {
        TokenSource::File => Err(AppCommandError::permission_denied(
            "Restarting in place is disabled when the token comes from CODEG_TOKEN_FILE; restart the service instead",
        )),
        TokenSource::Env if !supervised => Err(AppCommandError::permission_denied(
            "Restarting in place is disabled when the token comes from CODEG_TOKEN (it is removed from the environment at startup); restart the service instead",
        )),
        _ => Ok(()),
    }
}

// ---- 交接时带给新程序的密钥（#1982 第 8 行）----

/// 原地换程序（`/api/handoff`）时，旧程序把启动时读走、从环境里删掉的东西经一个继承下去的
/// 匿名管道交给新程序，管道读端的 fd 号放在这个环境变量里（只有 fd 号，不是密钥）。
/// 新程序在 [`init_process_env`] 一开头读完、关掉，并把变量删掉。
pub const HANDOFF_SECRETS_FD_ENV: &str = "CODEG_HANDOFF_SECRETS_FD";

/// 交给新程序的东西读不读得完的上限：令牌加几个遥测配置，远小于这个数，也小于管道的
/// 内核缓冲（64 KiB），写的一方不会卡住。
pub const HANDOFF_SECRETS_MAX: usize = 32 * 1024;

/// 交接时带给新程序的：启动时读走、`execve` 以后新程序从环境和 fd 0 都拿不到的东西。
///
/// - 令牌和它的来源：`CODEG_TOKEN_FILE`（fd 0 读完换成了空设备）、`CODEG_TOKEN` 都已经从
///   环境里删掉，新程序拿不到就会换一个令牌，所有人都登不进来；
/// - 遥测配置：`CODEG_TELEMETRY_*` 读完就从环境里删掉（[`crate::telemetry::take_env`]）；
/// - 启动时有没有删过密钥：新程序据此照旧把自己设成不可转储。
///
/// `strip_secret_env` 删掉的另外几个（`PASEO_PASSWORD`、`COWORK_PASSWORD`、令牌的别名）
/// 服务端自己不用，只是不让子进程继承，不传。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandoffSecrets {
    pub token: Option<String>,
    pub token_source: TokenSource,
    pub secrets_stripped: bool,
    /// 启动时读到的 `CODEG_TELEMETRY_*`、`COWORK_TELEMETRY_*`，原样。
    #[serde(default)]
    pub telemetry_env: BTreeMap<String, String>,
}

impl std::fmt::Debug for HandoffSecrets {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // 令牌、遥测的 DSN 不进日志、不进断言的报错。
        f.debug_struct("HandoffSecrets")
            .field("token", &self.token.as_ref().map(|_| "(hidden)"))
            .field("token_source", &self.token_source)
            .field("secrets_stripped", &self.secrets_stripped)
            .field(
                "telemetry_env",
                &self.telemetry_env.keys().collect::<Vec<_>>(),
            )
            .finish()
    }
}

/// 这个进程现在要交给新程序的东西。
pub fn handoff_secrets() -> HandoffSecrets {
    let (secrets_stripped, token_source) = match resolved() {
        Some(r) => (r.secrets_stripped, r.source),
        None => (false, token_source()),
    };
    HandoffSecrets {
        token: token_override(),
        token_source,
        secrets_stripped,
        telemetry_env: crate::telemetry::taken_env(),
    }
}

/// 把 `secrets` 写进一根新管道，写端关掉，返回读端（带 close-on-exec：只有交接编排把它
/// 列进 `execve` 要带的 fd 时才带过去）。不落盘，不进环境变量，不出现在命令行。
///
/// 用管道不用 memfd：读走就没了，新程序读完以后，别人再打开这个 fd 也什么都读不到。
#[cfg(unix)]
pub fn secrets_pipe(secrets: &HandoffSecrets) -> std::io::Result<std::os::fd::OwnedFd> {
    use std::io::Write;
    use std::os::fd::AsRawFd;

    let body = serde_json::to_vec(secrets).map_err(std::io::Error::other)?;
    if body.len() > HANDOFF_SECRETS_MAX {
        return Err(std::io::Error::other(format!(
            "the secrets to hand over are {} bytes, more than {HANDOFF_SECRETS_MAX}",
            body.len()
        )));
    }
    // 两头都带 close-on-exec。
    let (reader, mut writer) = std::io::pipe()?;
    // 写端不阻塞：万一写不下（内核缓冲比这还小）就报错放弃交接，不卡住交接编排。
    // SAFETY: 只改这个刚建的 fd 的标志。
    unsafe {
        let fd = writer.as_raw_fd();
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags < 0 || libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) < 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    writer.write_all(&body)?;
    // 写端关掉：读的一方读到结尾就是读完了。
    drop(writer);
    Ok(std::os::fd::OwnedFd::from(reader))
}

/// 读 `fd` 里交过来的东西，读完关掉。`fd` 必须是一根管道、不是 0～2。
#[cfg(unix)]
fn read_handed_secrets_fd(fd: std::os::fd::RawFd) -> Result<HandoffSecrets, String> {
    use std::io::Read;
    use std::os::fd::FromRawFd;

    // 0～2 是自己的标准输入输出，不是交过来的。
    if fd < 3 {
        return Err(format!(
            "{HANDOFF_SECRETS_FD_ENV}={fd} is not a handed-over pipe"
        ));
    }
    // SAFETY: fstat 只往这块栈上的内存里写；fd 不开着时返回 -1。
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut stat) } != 0 {
        return Err(format!(
            "{HANDOFF_SECRETS_FD_ENV}={fd}: {}",
            std::io::Error::last_os_error()
        ));
    }
    if stat.st_mode & libc::S_IFMT != libc::S_IFIFO {
        return Err(format!("{HANDOFF_SECRETS_FD_ENV}={fd} is not a pipe"));
    }
    // SAFETY: 上面查过它开着、是一根管道；它是上一代特意交过来的，本进程别处不会拿着它。
    // 交给 `File` 管，读完（或出错）时关掉。
    let file = unsafe { std::fs::File::from_raw_fd(fd) };
    let mut body = Vec::new();
    file.take(HANDOFF_SECRETS_MAX as u64 + 1)
        .read_to_end(&mut body)
        .map_err(|e| format!("reading the handed-over secrets: {e}"))?;
    if body.len() > HANDOFF_SECRETS_MAX {
        return Err(format!(
            "the handed-over secrets are more than {HANDOFF_SECRETS_MAX} bytes"
        ));
    }
    serde_json::from_slice(&body)
        .map_err(|e| format!("the handed-over secrets are unreadable: {e}"))
}

/// [`init_process_env`] 一开头调：有 [`HANDOFF_SECRETS_FD_ENV`] 就是交接换上来的，读出
/// 上一代交过来的东西（变量删掉、fd 读完关掉）；没有回 `None`。读不了是致命错误
/// （fail closed：拿不到原来的令牌就不能起来，systemd 会照普通重启再拉起来）。
fn take_handed_secrets() -> Result<Option<HandoffSecrets>, String> {
    let Some(raw) = std::env::var_os(HANDOFF_SECRETS_FD_ENV) else {
        return Ok(None);
    };
    std::env::remove_var(HANDOFF_SECRETS_FD_ENV);
    // 交过来的有令牌：读之前就不让同一账户的进程（agent）读这个进程的内存和 fd。
    make_non_dumpable();
    let fd = raw
        .to_str()
        .and_then(|v| v.parse::<i32>().ok())
        .ok_or_else(|| format!("{HANDOFF_SECRETS_FD_ENV} is not an fd number"))?;
    #[cfg(unix)]
    {
        read_handed_secrets_fd(fd).map(Some)
    }
    #[cfg(not(unix))]
    {
        Err(format!(
            "{HANDOFF_SECRETS_FD_ENV}={fd}: handoff is not supported on this platform"
        ))
    }
}

/// Whether the web UI may offer an in-place self-update.
pub fn self_update_allowed() -> bool {
    ensure_reexec_allowed().is_ok()
}

// ─── HTTP API ────────────────────────────────────────────────────────────

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CoworkInfo {
    pub product: String,
    pub projects_root: Option<String>,
    pub portal: bool,
    pub update_disabled: bool,
    /// Set when the web UI should report to Sentry (through
    /// `/api/telemetry_envelope`); absent otherwise.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub telemetry: Option<crate::telemetry::ClientTelemetry>,
}

impl From<&CoworkSettings> for CoworkInfo {
    fn from(s: &CoworkSettings) -> Self {
        Self {
            product: PRODUCT_NAME.to_string(),
            projects_root: s
                .projects_root
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned()),
            portal: s.portal,
            update_disabled: s.update_disabled,
            telemetry: None,
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct CreateProjectParams {
    pub name: String,
}

/// Validate a project name: one plain path component.
pub fn validate_project_name(name: &str) -> Result<&str, AppCommandError> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppCommandError::invalid_input("Project name is empty"));
    }
    if name.starts_with('.') {
        // Also covers "." and "..": no hidden directories (".git", ".ssh"
        // when the root is $HOME).
        return Err(AppCommandError::invalid_input(
            "Project name cannot start with \".\"",
        ));
    }
    if name.contains(['/', '\\']) {
        return Err(AppCommandError::invalid_input(
            "Project name cannot contain path separators",
        ));
    }
    if name.chars().any(|c| c.is_control()) {
        return Err(AppCommandError::invalid_input(
            "Project name cannot contain control characters",
        ));
    }
    if name.len() > 255 {
        return Err(AppCommandError::invalid_input("Project name is too long"));
    }
    Ok(name)
}

/// `i18n_key` of the "a project with this name already exists" error (its
/// `name` param is the project name). The web UI matches it to show its own
/// localized message; keep in sync with `PROJECT_EXISTS_I18N_KEY` in
/// `src/lib/cowork/info.ts`.
pub const PROJECT_EXISTS_I18N_KEY: &str = "cowork.projectExists";

/// Create `<root>/<name>` and return its path. `Ok` means this call created
/// the directory: anything already there is an `already_exists` error (HTTP
/// 409) and is left alone — an existing project directory (the error carries
/// [`PROJECT_EXISTS_I18N_KEY`]) as much as a file or a symlink, even one to a
/// directory. The result must resolve inside the root.
pub fn prepare_project_dir(root: &Path, name: &str) -> Result<PathBuf, AppCommandError> {
    let name = validate_project_name(name)?;
    std::fs::create_dir_all(root).map_err(AppCommandError::io)?;
    let dir = root.join(name);
    match std::fs::create_dir(&dir) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            let real_dir = std::fs::symlink_metadata(&dir)
                .map(|m| m.file_type().is_dir())
                .unwrap_or(false);
            if !real_dir {
                return Err(AppCommandError::already_exists(format!(
                    "{} already exists and is not a directory",
                    dir.display()
                )));
            }
            // Never reuse it silently: the caller asked for a new project and
            // would end up in somebody's existing files.
            return Err(AppCommandError::already_exists(format!(
                "A project named \"{name}\" already exists"
            ))
            .with_i18n(
                PROJECT_EXISTS_I18N_KEY,
                BTreeMap::from([("name".to_string(), name.to_string())]),
            ));
        }
        Err(e) => return Err(AppCommandError::io(e)),
    }
    let canon_root = std::fs::canonicalize(root).map_err(AppCommandError::io)?;
    let canon_dir = std::fs::canonicalize(&dir).map_err(AppCommandError::io)?;
    if canon_dir.parent() != Some(canon_root.as_path()) {
        return Err(AppCommandError::invalid_input(format!(
            "{} is outside the projects root",
            dir.display()
        )));
    }
    Ok(dir)
}

pub async fn cowork_info() -> Json<CoworkInfo> {
    let mut info = CoworkInfo::from(&settings());
    info.telemetry = crate::telemetry::client_config();
    Json(info)
}

// A new project is a git repository from the start (branch `main`, one empty
// first commit), so `git rev-parse HEAD`, tasks and worktrees work right away.

/// How long the git bootstrap of a new project may take before it is given
/// up (a hook or a prompt waiting for a terminal that is not there).
const PROJECT_GIT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

/// The name of the system user this server runs as.
fn os_user_name() -> Option<String> {
    ["USER", "LOGNAME", "USERNAME"]
        .iter()
        .find_map(|name| non_empty(std::env::var(name).ok()))
}

/// The Cowork domain, when `request_host` (`Host` / `X-Forwarded-Host`, port
/// allowed) is this employee's own subdomain `<employee>.<domain>`.
fn employee_domain(employee: &str, request_host: &str) -> Option<String> {
    let lower = request_host.trim().to_ascii_lowercase();
    let host = match lower.rsplit_once(':') {
        Some((host, port)) if port.chars().all(|c| c.is_ascii_digit()) => host,
        _ => lower.as_str(),
    };
    let prefix = employee.to_ascii_lowercase();
    let domain = host.strip_prefix(prefix.as_str())?.strip_prefix('.')?;
    let labels_ok = domain
        .split('.')
        .all(|l| !l.is_empty() && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
    // A numeric last label is an IP address, not a domain.
    let named = domain
        .rsplit('.')
        .next()
        .is_some_and(|tld| tld.chars().any(|c| c.is_ascii_alphabetic()));
    (labels_ok && named).then(|| domain.to_string())
}

/// Author `(name, email)` for the first commit of a new project when git has
/// no identity of its own for it. Cowork's system users are `cw-<employee>`
/// and each employee is served at `<employee>.<domain>`, so a request that
/// came in through that subdomain gives `<employee>` / `<employee>@<domain>`
/// (what the Cowork platform configures in shared projects). Otherwise (a
/// call on 127.0.0.1, not a Cowork deployment) it is the system user and
/// `<user>@localhost`.
pub fn fallback_git_identity(os_user: Option<&str>, request_hosts: &[&str]) -> (String, String) {
    let user = os_user
        .map(str::trim)
        .filter(|u| {
            !u.is_empty()
                && u.chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        })
        .unwrap_or("cowork");
    let employee = user
        .strip_prefix("cw-")
        .filter(|name| !name.is_empty())
        .unwrap_or(user);
    let domain = request_hosts
        .iter()
        .find_map(|host| employee_domain(employee, host));
    match domain {
        Some(domain) => (employee.to_string(), format!("{employee}@{domain}")),
        None => (user.to_string(), format!("{user}@localhost")),
    }
}

/// One git command in a new project's directory, spawned like the other git
/// helpers (`commands/folders.rs`). Never prompts or reads stdin, and dies
/// with the caller's timeout.
async fn project_git(dir: &Path, args: &[&str]) -> Result<std::process::Output, String> {
    crate::process::tokio_command("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|e| format!("cannot run git: {e}"))
}

fn project_git_failure(step: &str, output: &std::process::Output) -> String {
    format!(
        "git {step} failed: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    )
}

/// `git init` on branch `main` plus one empty "Initial commit" in `dir`.
async fn init_project_repo(dir: &Path, fallback: &(String, String)) -> Result<(), String> {
    // `-b` needs git 2.28; older ones get HEAD pointed at `main` by hand.
    let init = project_git(dir, &["init", "-b", "main"]).await?;
    if !init.status.success() {
        let plain = project_git(dir, &["init"]).await?;
        if !plain.status.success() {
            return Err(project_git_failure("init", &plain));
        }
        let head = project_git(dir, &["symbolic-ref", "HEAD", "refs/heads/main"]).await?;
        if !head.status.success() {
            return Err(project_git_failure("symbolic-ref", &head));
        }
    }
    // The identity git already resolves for this directory is used as it is.
    // Only what is missing is filled in, for this one commit: no config file
    // is written.
    let mut args: Vec<String> = Vec::new();
    for (key, value) in [("user.name", &fallback.0), ("user.email", &fallback.1)] {
        let configured = project_git(dir, &["config", "--get", key]).await?;
        let resolved = configured.status.success()
            && !String::from_utf8_lossy(&configured.stdout)
                .trim()
                .is_empty();
        if !resolved {
            args.push("-c".to_string());
            args.push(format!("{key}={value}"));
        }
    }
    // Not signed: nobody is there to unlock a key, and the commit is ours.
    // No hooks either: a global pre-commit / commit-msg hook that turns this
    // empty commit down would leave the project without a HEAD.
    args.extend(
        [
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--allow-empty",
            "--no-verify",
            "-m",
            "Initial commit",
        ]
        .map(String::from),
    );
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let commit = project_git(dir, &argv).await?;
    if !commit.status.success() {
        return Err(project_git_failure("commit", &commit));
    }
    Ok(())
}

/// Create the project directory ([`prepare_project_dir`]) and make it a git
/// repository. Git is best effort: when it is missing, fails or hangs, the
/// project is still created (a warning is logged, and the UI's "No branch"
/// menu still offers to initialize it).
async fn create_project_dir(
    root: &Path,
    name: &str,
    fallback: &(String, String),
) -> Result<PathBuf, AppCommandError> {
    // `Ok` = created by this call, so git never touches an existing directory.
    let dir = prepare_project_dir(root, name)?;
    match tokio::time::timeout(PROJECT_GIT_TIMEOUT, init_project_repo(&dir, fallback)).await {
        Ok(Ok(())) => {}
        Ok(Err(reason)) => tracing::warn!(
            "[cowork] new project {}: {reason}; created without a git repository or first commit",
            dir.display()
        ),
        Err(_) => tracing::warn!(
            "[cowork] new project {}: git did not finish in {}s; created without a git repository or first commit",
            dir.display(),
            PROJECT_GIT_TIMEOUT.as_secs()
        ),
    }
    Ok(dir)
}

pub async fn cowork_create_project(
    Extension(state): Extension<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Json(params): Json<CreateProjectParams>,
) -> Result<Json<FolderDetail>, AppCommandError> {
    let root = settings().projects_root.ok_or_else(|| {
        AppCommandError::configuration_missing("No projects root configured (CODEG_PROJECTS_ROOT)")
    })?;
    let hosts: Vec<&str> = ["host", "x-forwarded-host"]
        .iter()
        .filter_map(|name| first_header(&headers, name))
        .collect();
    let fallback = fallback_git_identity(os_user_name().as_deref(), &hosts);
    let dir = create_project_dir(&root, &params.name, &fallback).await?;
    let path = dir.to_string_lossy().into_owned();
    Ok(Json(
        crate::commands::folders::open_folder_core(&state.db, path).await?,
    ))
}

/// Cowork endpoints, merged into the authenticated `/api` router.
pub fn api_routes() -> Router {
    Router::new()
        .route("/cowork_info", post(cowork_info))
        .route("/cowork_create_project", post(cowork_create_project))
        // The web UI's telemetry, forwarded to Sentry (`crate::telemetry`).
        .route(
            crate::telemetry::ENVELOPE_PATH,
            post(crate::telemetry::forward_envelope),
        )
        // The resource meter (`system_resources`); the desktop app has it as
        // a command too.
        .route(
            "/get_system_resources",
            post(crate::system_resources::get_system_resources_http),
        )
        // The person's devices: the book this server keeps of them
        // (`web::host_devices`, `docs/devices.md`).
        .route(
            "/list_host_devices",
            post(crate::web::host_devices::list_host_devices),
        )
        .route(
            "/rename_host_device",
            post(crate::web::host_devices::rename_host_device),
        )
        .route(
            "/forget_host_device",
            post(crate::web::host_devices::forget_host_device),
        )
        .route(
            "/stop_host_device",
            post(crate::web::host_devices::stop_host_device),
        )
        .route(
            "/get_conversation_device",
            post(crate::web::working_device::get_conversation_device),
        )
        .route(
            "/set_conversation_device",
            post(crate::web::working_device::set_conversation_device),
        )
        // Which conversations use one of the person's computers now, for
        // the mark on their row and tab (`web::session_usage`).
        .route(
            "/list_session_usage",
            post(crate::web::session_usage::list_session_usage),
        )
        // Dropped by the 0.43 base; desktop apps up to 1.4.0 still call it.
        .route(
            "/acp_fetch_kimi_models",
            post(crate::legacy_client::acp_fetch_kimi_models),
        )
}

// ─── Secret redaction (cowork mode) ──────────────────────────────────────
//
// Behind the Cowork portal every authenticated browser of the employee can call
// the API, and the browser only ever holds the SSO placeholder token. So in
// cowork mode the read endpoints that would hand out secrets (the access token,
// agent env values, provider API keys) answer with [`REDACTED`] instead, and the
// matching write endpoints put the stored value back wherever the client echoes
// [`REDACTED`], so "load the form, change one field, save" keeps working.

/// Placeholder returned instead of a secret value in cowork mode.
pub const REDACTED: &str = "********";

/// Whether API responses must not carry secrets (cowork portal mode).
pub fn redact_enabled() -> bool {
    #[cfg(test)]
    if test_portal::on() {
        return true;
    }
    settings().portal
}

/// A test thread run behind the portal, with CoTeam managing one agent's
/// names (or with a record that cannot be read), as [`redact_enabled`] and
/// [`managed_env_names`] see it. The guard puts the thread back.
#[cfg(test)]
pub(crate) mod test_portal {
    use crate::models::agent::AgentType;
    use std::cell::RefCell;
    use std::collections::BTreeSet;

    enum Portal {
        Managing(AgentType, BTreeSet<String>),
        BrokenRecord,
    }

    thread_local! {
        static PORTAL: RefCell<Option<Portal>> = const { RefCell::new(None) };
    }

    pub(crate) struct Guard;

    impl Drop for Guard {
        fn drop(&mut self) {
            PORTAL.with(|p| *p.borrow_mut() = None);
        }
    }

    pub(crate) fn managing(agent: AgentType, names: &[&str]) -> Guard {
        let names = names.iter().map(|n| n.to_string()).collect();
        PORTAL.with(|p| *p.borrow_mut() = Some(Portal::Managing(agent, names)));
        Guard
    }

    pub(crate) fn broken_record() -> Guard {
        PORTAL.with(|p| *p.borrow_mut() = Some(Portal::BrokenRecord));
        Guard
    }

    pub(super) fn on() -> bool {
        PORTAL.with(|p| p.borrow().is_some())
    }

    pub(super) fn names(agent: AgentType) -> Option<Result<BTreeSet<String>, String>> {
        PORTAL.with(|p| match p.borrow().as_ref()? {
            Portal::Managing(managed, names) if *managed == agent => Some(Ok(names.clone())),
            Portal::Managing(..) => Some(Ok(BTreeSet::new())),
            Portal::BrokenRecord => Some(Err("expected value at line 1 column 1".to_string())),
        })
    }
}

/// Name fragments that mark a secret, the same list upstream's own
/// `redact_secret` (commands/acp.rs) uses.
const SECRET_NEEDLES: &[&str] = &[
    "key",
    "token",
    "secret",
    "password",
    "passwd",
    "auth",
    "credential",
];

/// A number whose (lowercase) name only sounds like a secret: a cap on tokens
/// (`MAX_THINKING_TOKENS`), a lifetime (`…_API_KEY_HELPER_TTL_MS`).
/// `API_TOKENS` is a list of them.
fn is_plain_number(lower: &str) -> bool {
    lower.ends_with("_ttl_ms")
        || (lower.ends_with("_tokens") && lower.split('_').any(|word| word == "max"))
}

/// What a secret's name ends in when none of [`SECRET_NEEDLES`] is in it:
/// `GITHUB_PAT`, `DB_PASS`, `MYSQL_PWD`, `SSH_PASSPHRASE`, `JWT`,
/// `SESSION_COOKIE`, `ANTHROPIC_CUSTOM_HEADERS` (an `Authorization` line, more
/// often than not). Only as the last word: `PATH`, `BYPASS_PROXY`,
/// `JWT_ISSUER` and `COOKIE_DOMAIN` hold no secret.
const SECRET_LAST_WORDS: &[&str] = &[
    "pat",
    "pass",
    "pwd",
    "passphrase",
    "jwt",
    "cookie",
    "cookies",
    "header",
    "headers",
];

/// Whether the last word of a (lowercase) name, its words being what `_`, `-`,
/// `.` and the like part, is one of [`SECRET_LAST_WORDS`]. `PWD` by itself is
/// the directory a program runs in.
fn ends_in_secret_word(lower: &str) -> bool {
    let mut words = lower
        .rsplit(|c: char| !c.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty());
    let Some(last) = words.next() else {
        return false;
    };
    SECRET_LAST_WORDS.contains(&last) && (last != "pwd" || words.next().is_some())
}

/// Env-style names that hold a secret: contains one of [`SECRET_NEEDLES`]
/// (any case) or ends in one of [`SECRET_LAST_WORDS`], and is not a plain
/// number's. The settings page has the same rule
/// (`src/lib/claude-settings-draft.ts`); `secret-names.json` holds both to it.
pub fn is_secret_key(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    (SECRET_NEEDLES.iter().any(|w| lower.contains(w)) || ends_in_secret_word(&lower))
        && !is_plain_number(&lower)
}

/// Config-file (TOML / JSON) keys that hold a secret: as [`is_secret_key`],
/// minus keys that only *name* an env var (`env_key = "XAI_API_KEY"`) or pick
/// a kind of auth (`auth_mode = "chatgpt"`, `preferred_auth_method`,
/// `token_type`), which the settings UI reads.
fn is_secret_toml_key(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    is_secret_key(name)
        && !["env", "mode", "method", "type"]
            .iter()
            .any(|w| lower.contains(w))
}

/// Mask every non-empty secret value of an env map.
pub fn redact_env(env: &mut BTreeMap<String, String>) {
    for (k, v) in env.iter_mut() {
        if is_secret_key(k) && !v.is_empty() {
            *v = REDACTED.to_string();
        }
    }
}

fn placeholder_error(what: &str) -> AppCommandError {
    AppCommandError::invalid_input(format!(
        "{what} is the redaction placeholder \"{REDACTED}\" and there is no stored value to keep; enter the real value"
    ))
}

/// The bound model provider's key and the one place it has in a text of the
/// agent's ([`provider_key_in`]). A [`REDACTED`] value anywhere else is
/// restored from what is stored there, whatever it is called: an MCP server's
/// `env` or another provider's options use the same names for keys of their
/// own.
#[derive(Debug, Clone)]
pub struct ProviderKey {
    key: String,
    /// The names that lead to it, from the top.
    place: Vec<&'static str>,
    /// Goes there even when another key is stored: after a re-bind that is
    /// the earlier provider's.
    over_stored: bool,
}

impl ProviderKey {
    fn or_stored<'a>(&'a self, stored: Option<&'a str>) -> &'a str {
        stored.filter(|_| !self.over_stored).unwrap_or(&self.key)
    }
}

/// The texts of an agent write with a place for a bound provider's key.
enum KeyedText {
    Env,
    Config,
    CodexAuth,
}

/// Where the settings page puts the bound provider's (redacted) key, and the
/// binding itself the real one: the agent's API-key variable in its env and,
/// for the agents whose config file has an `env`, in there. Codex's key goes
/// to config.toml in the commit (`codex_catalog_commit::bound_key`); the page
/// writes it into the auth.json text all the same, where the commit clears it
/// again. A key of the employee's own there stays, and so does the copy
/// `config_json` shows of it.
fn provider_key_in(
    text: KeyedText,
    agent_type: crate::models::agent::AgentType,
    key: &str,
) -> Option<ProviderKey> {
    use crate::models::agent::AgentType;
    let name = crate::commands::acp::agent_env_keys(agent_type).1;
    let (place, over_stored) = match (text, agent_type) {
        (KeyedText::Env, _) => (vec![name], true),
        (KeyedText::Config, AgentType::ClaudeCode | AgentType::Gemini) => (vec!["env", name], true),
        (KeyedText::Config, AgentType::Codex) => (vec!["apiKey"], false),
        (KeyedText::CodexAuth, AgentType::Codex) => (vec![name], false),
        _ => return None,
    };
    (!key.is_empty()).then(|| ProviderKey {
        key: key.to_string(),
        place,
        over_stored,
    })
}

/// Put real values back where the client echoed [`REDACTED`]: the bound
/// provider's key for the agent's API-key name, else the stored value of the
/// same name. A placeholder with neither is refused, never persisted.
pub fn restore_env(
    incoming: BTreeMap<String, String>,
    current: Option<&BTreeMap<String, String>>,
    provider: Option<&ProviderKey>,
) -> Result<BTreeMap<String, String>, AppCommandError> {
    incoming
        .into_iter()
        .map(|(k, v)| {
            if v != REDACTED {
                return Ok((k, v));
            }
            let stored = current
                .and_then(|c| c.get(&k))
                .map(String::as_str)
                .filter(|c| !c.is_empty() && *c != REDACTED);
            let value = provider
                .filter(|provider| provider.place == [k.as_str()])
                .map(|provider| provider.or_stored(stored))
                .or(stored)
                .ok_or_else(|| placeholder_error(&format!("env {k}")))?;
            Ok((k, value.to_string()))
        })
        .collect()
}

/// `Some(REDACTED)` for a non-empty secret.
fn redact_opt(value: &mut Option<String>) {
    if value.as_deref().is_some_and(|v| !v.is_empty()) {
        *value = Some(REDACTED.to_string());
    }
}

/// An optional secret coming back from the client: [`REDACTED`] means "keep".
pub fn restore_opt(incoming: Option<String>, current: Option<&str>) -> Option<String> {
    match incoming {
        Some(v) if v == REDACTED => current.map(str::to_string),
        other => other,
    }
}

fn walk_toml(
    item: &mut toml_edit::Item,
    path: &mut Vec<String>,
    f: &mut dyn FnMut(&[String], &mut toml_edit::Item),
) {
    if let Some(table) = item.as_table_like_mut() {
        for (key, child) in table.iter_mut() {
            path.push(key.get().to_string());
            walk_toml(child, path, f);
            path.pop();
        }
    } else {
        f(path, item);
    }
}

fn walk_toml_doc(
    doc: &mut toml_edit::Document,
    f: &mut dyn FnMut(&[String], &mut toml_edit::Item),
) {
    let mut path = Vec::new();
    for (key, child) in doc.as_table_mut().iter_mut() {
        path.push(key.get().to_string());
        walk_toml(child, &mut path, f);
        path.pop();
    }
}

fn set_toml_string(item: &mut toml_edit::Item, value: &str) {
    if let Some(v) = item.as_value_mut() {
        let decor = v.decor().clone();
        *v = toml_edit::Value::from(value);
        *v.decor_mut() = decor;
    }
}

/// Mask string values under secret-looking keys of a TOML document (e.g.
/// `[model.x] api_key = "..."`). Unparseable text is returned unchanged.
pub fn redact_toml(text: &str) -> String {
    let Ok(mut doc) = text.parse::<toml_edit::Document>() else {
        return text.to_string();
    };
    let mut changed = false;
    walk_toml_doc(&mut doc, &mut |path, item| {
        let secret = path.last().is_some_and(|k| is_secret_toml_key(k));
        if secret && item.as_str().is_some_and(|s| !s.is_empty()) {
            set_toml_string(item, REDACTED);
            changed = true;
        }
    });
    if changed {
        doc.to_string()
    } else {
        text.to_string()
    }
}

/// The quoted placeholder in a text this module cannot parse.
fn contains_quoted_placeholder(text: &str) -> bool {
    text.contains(&format!("\"{REDACTED}\"")) || text.contains(&format!("'{REDACTED}'"))
}

/// Inverse of [`redact_toml`]: every string equal to [`REDACTED`] gets the
/// value at the same path in `current`. A placeholder without one is refused.
/// No [`ProviderKey`] goes in here: codeg writes a provider's into Codex's
/// config.toml itself, and none into Grok's.
pub fn restore_toml(
    incoming: &str,
    current: Option<&str>,
    what: &str,
) -> Result<String, AppCommandError> {
    restore_toml_with(incoming, current, what, &|_| false)
}

/// [`restore_toml`], except a placeholder at a path `droppable` accepts that
/// has nothing to restore from is removed from the document instead of
/// refused.
fn restore_toml_with(
    incoming: &str,
    current: Option<&str>,
    what: &str,
    droppable: &dyn Fn(&[String]) -> bool,
) -> Result<String, AppCommandError> {
    if !incoming.contains(REDACTED) {
        return Ok(incoming.to_string());
    }
    let Ok(mut doc) = incoming.parse::<toml_edit::Document>() else {
        if contains_quoted_placeholder(incoming) {
            return Err(placeholder_error(what));
        }
        return Ok(incoming.to_string());
    };
    let mut stored: HashMap<Vec<String>, String> = HashMap::new();
    if let Some(Ok(mut cur)) = current.map(|c| c.parse::<toml_edit::Document>()) {
        walk_toml_doc(&mut cur, &mut |path, item| {
            if let Some(s) = item.as_str().filter(|s| *s != REDACTED) {
                stored.insert(path.to_vec(), s.to_string());
            }
        });
    }
    let mut missing: Option<String> = None;
    let mut dropped: Vec<Vec<String>> = Vec::new();
    walk_toml_doc(&mut doc, &mut |path, item| {
        if item.as_str() == Some(REDACTED) {
            match stored.get(path) {
                Some(value) => set_toml_string(item, value),
                None if droppable(path) => dropped.push(path.to_vec()),
                None => missing = Some(path.join(".")),
            }
        }
    });
    if let Some(path) = missing {
        return Err(placeholder_error(&format!("{what} {path}")));
    }
    for path in dropped {
        remove_toml_path(&mut doc, &path);
    }
    Ok(doc.to_string())
}

fn remove_toml_path(doc: &mut toml_edit::Document, path: &[String]) {
    let Some((leaf, parents)) = path.split_last() else {
        return;
    };
    let mut table: &mut dyn toml_edit::TableLike = doc.as_table_mut();
    for key in parents {
        match table.get_mut(key).and_then(|i| i.as_table_like_mut()) {
            Some(next) => table = next,
            None => return,
        }
    }
    table.remove(leaf);
}

fn walk_json(
    value: &mut serde_json::Value,
    path: &mut Vec<String>,
    f: &mut dyn FnMut(&[String], &mut serde_json::Value),
) {
    match value {
        serde_json::Value::Object(map) => {
            for (key, child) in map.iter_mut() {
                path.push(key.clone());
                walk_json(child, path, f);
                path.pop();
            }
        }
        serde_json::Value::Array(items) => {
            for (i, child) in items.iter_mut().enumerate() {
                path.push(i.to_string());
                walk_json(child, path, f);
                path.pop();
            }
        }
        _ => f(path, value),
    }
}

/// Mask string values under secret-looking keys of a JSON document (agent
/// config files: `env.ANTHROPIC_AUTH_TOKEN`, auth.json keys, ...). Text that is
/// not JSON, or has nothing to mask, is returned unchanged.
pub fn redact_json(text: &str) -> String {
    let Ok(mut doc) = serde_json::from_str::<serde_json::Value>(text) else {
        return text.to_string();
    };
    if !mask_json(&mut doc) {
        return text.to_string();
    }
    serde_json::to_string_pretty(&doc).unwrap_or_else(|_| text.to_string())
}

/// Masks the secrets of `doc`; whether there were any.
fn mask_json(doc: &mut serde_json::Value) -> bool {
    let mut changed = false;
    walk_json(doc, &mut Vec::new(), &mut |path, value| {
        let secret = path
            .last()
            .is_some_and(|k| k.parse::<usize>().is_err() && is_secret_toml_key(k));
        if secret && value.as_str().is_some_and(|s| !s.is_empty()) {
            *value = serde_json::Value::String(REDACTED.to_string());
            changed = true;
        }
    });
    changed
}

/// [`restore_toml`] for Codex's config.toml. A provider table's
/// `experimental_bearer_token` belongs to the binding: when disk does not have
/// it, an unbind already took it out and the draft only carried the masked
/// copy over (the panel unbinds, then saves the draft it loaded while bound).
/// It is dropped, as `bound_key::drop_stale` would drop the real value,
/// instead of refusing the save; the commit writes a bound provider's again.
pub fn restore_codex_config_toml(
    incoming: &str,
    current: Option<&str>,
) -> Result<String, AppCommandError> {
    restore_toml_with(incoming, current, "codexConfigToml", &|path| {
        matches!(path, [providers, _, key]
            if providers == "model_providers"
                && key == crate::acp::codex_catalog_commit::bound_key::BEARER_KEY)
    })
}

/// Inverse of [`redact_json`], with the same rules as [`restore_toml`], and
/// the bound provider's key in its place. An array item gets the secrets of
/// the stored item it is ([`same_items`]), not of the one that has its number
/// now; one that cannot be told is refused.
pub fn restore_json(
    incoming: &str,
    current: Option<&str>,
    provider: Option<&ProviderKey>,
    what: &str,
) -> Result<String, AppCommandError> {
    if !incoming.contains(REDACTED) {
        return Ok(incoming.to_string());
    }
    let Ok(mut doc) = serde_json::from_str::<serde_json::Value>(incoming) else {
        if contains_quoted_placeholder(incoming) {
            return Err(placeholder_error(what));
        }
        return Ok(incoming.to_string());
    };
    let stored = current.and_then(|c| serde_json::from_str::<serde_json::Value>(c).ok());
    let mut restore = JsonRestore {
        provider,
        changed: false,
        missing: None,
        unsure: Vec::new(),
    };
    let place = provider.map(|provider| provider.place.as_slice());
    restore.value(&mut doc, stored.as_ref(), "", false, place);
    if !restore.unsure.is_empty() {
        return Err(unsure_item_error(what, &restore.unsure));
    }
    if let Some(path) = restore.missing {
        return Err(placeholder_error(&format!("{what} {path}")));
    }
    if !restore.changed {
        return Ok(incoming.to_string());
    }
    serde_json::to_string_pretty(&doc)
        .map_err(|e| AppCommandError::invalid_input(format!("{what}: {e}")))
}

/// Masked array items whose stored value cannot be told. The key is worded by
/// `toErrorMessage` (src/lib/app-error.ts), so that every page that saves an
/// agent's config text says it.
fn unsure_item_error(what: &str, places: &[String]) -> AppCommandError {
    const NAMED: usize = 5;
    let mut named = places[..places.len().min(NAMED)].join(", ");
    if places.len() > NAMED {
        named.push_str(", …");
    }
    AppCommandError::invalid_input(format!(
        "Nothing was saved: cannot tell which stored secret belongs to {named} in {what}. \
         Enter the real value there (it reads \"{REDACTED}\" now) and save again"
    ))
    .with_i18n(
        "cowork.maskedItemUnknown",
        BTreeMap::from([("places".to_string(), named)]),
    )
}

/// One [`restore_json`]: a walk through the document that came back and the
/// stored one together.
struct JsonRestore<'a> {
    provider: Option<&'a ProviderKey>,
    changed: bool,
    /// A masked value with nothing stored under its name.
    missing: Option<String>,
    /// Masked values in array items that cannot be told.
    unsure: Vec<String>,
}

impl JsonRestore<'_> {
    /// `at` is the place for people, ending in a space after an array item.
    /// `provider` is what is left of the way to the bound provider's place:
    /// nothing right there, `None` off it.
    fn value(
        &mut self,
        value: &mut serde_json::Value,
        stored: Option<&serde_json::Value>,
        at: &str,
        in_array: bool,
        provider: Option<&[&str]>,
    ) {
        use serde_json::Value;
        match value {
            Value::Object(map) => {
                let dot = if at.is_empty() || at.ends_with(' ') {
                    ""
                } else {
                    "."
                };
                for (name, child) in map.iter_mut() {
                    let stored = stored.and_then(|s| s.as_object()?.get(name));
                    let provider = provider
                        .and_then(<[_]>::split_first)
                        .and_then(|(first, rest)| (first == name).then_some(rest));
                    let at = format!("{at}{dot}{name}");
                    self.value(child, stored, &at, in_array, provider);
                }
            }
            Value::Array(items) => {
                let stored = stored.and_then(Value::as_array);
                let stored = stored.map(Vec::as_slice).unwrap_or_default();
                let same = same_items(items, stored);
                let gap = if at.is_empty() || at.ends_with(' ') {
                    ""
                } else {
                    " "
                };
                for (i, (item, same)) in items.iter_mut().zip(same).enumerate() {
                    let at = format!("{at}{gap}#{}{} ", i + 1, item_label(item));
                    self.value(item, same.map(|n| &stored[n]), &at, true, None);
                }
            }
            Value::String(text) if *text == REDACTED => {
                let own = stored.and_then(Value::as_str).filter(|s| *s != REDACTED);
                let providers = self
                    .provider
                    .filter(|_| provider.is_some_and(<[_]>::is_empty))
                    .map(|provider| provider.or_stored(own));
                match providers.or(own) {
                    Some(real) => {
                        *text = real.to_string();
                        self.changed = true;
                    }
                    None if in_array => self.unsure.push(at.trim_end().to_string()),
                    None => self.missing = Some(at.to_string()),
                }
            }
            _ => {}
        }
    }
}

/// What people know an array item by, in brackets.
fn item_label(item: &serde_json::Value) -> String {
    ["name", "id", "label", "title", "matcher"]
        .iter()
        .filter_map(|key| item.get(key)?.as_str().map(str::trim))
        .find(|text| !text.is_empty() && *text != REDACTED)
        .map(|text| format!(" ({})", text.chars().take(40).collect::<String>()))
        .unwrap_or_default()
}

/// Which stored item each item of the array that came back is, for those with
/// a masked value in them; `None` where that is not certain. The page only
/// sends the text, so an item is known by what is readable in it: all of it,
/// or all but the secrets, or all but the secrets and the arrays with secrets
/// of their own (whose items are told one by one after that). Another item
/// that reads the same, on either side, makes it uncertain, unless those that
/// do are all where they were.
fn same_items(sent: &[serde_json::Value], stored: &[serde_json::Value]) -> Vec<Option<usize>> {
    use serde_json::Value;
    if !sent.iter().any(holds_placeholder) {
        return vec![None; sent.len()];
    }
    let sent: Vec<Value> = sent.iter().map(with_plain_numbers).collect();
    let shown: Vec<Value> = stored
        .iter()
        .map(|item| {
            let mut item = with_plain_numbers(item);
            mask_json(&mut item);
            item
        })
        .collect();
    let find = |list: &[Value], like: &dyn Fn(&Value) -> bool| -> Vec<usize> {
        (0..list.len()).filter(|n| like(&list[*n])).collect()
    };
    let levels: [fn(&Value, &Value) -> bool; 3] = [
        |a, b| a == b,
        |a, b| reads_the_same(a, b, true),
        |a, b| reads_the_same(a, b, false),
    ];
    let which = |n: usize| {
        let item = &sent[n];
        let was = find(&shown, &|other| other == item);
        if was.contains(&n) && was == find(&sent, &|other| other == item) {
            return Some(n);
        }
        levels.iter().find_map(|alike| {
            let [was] = find(&shown, &|other| alike(other, item))[..] else {
                return None;
            };
            let now = find(&sent, &|other| alike(&shown[was], other));
            (now.len() == 1).then_some(was)
        })
    };
    (0..sent.len())
        .map(|n| holds_placeholder(&sent[n]).then(|| which(n)).flatten())
        .collect()
}

/// `value` with its numbers as a browser reads them, for comparing: the page
/// parses the text and writes it again, `1.0` as `1`, `1e3` as `1000`, `-0` as
/// `0`.
fn with_plain_numbers(value: &serde_json::Value) -> serde_json::Value {
    use serde_json::Value;
    match value {
        Value::Object(map) => map
            .iter()
            .map(|(key, value)| (key.clone(), with_plain_numbers(value)))
            .collect(),
        Value::Array(items) => items.iter().map(with_plain_numbers).collect(),
        Value::Number(number) => number.as_f64().map_or_else(|| value.clone(), Value::from),
        _ => value.clone(),
    }
}

/// Whether two items are the same but for the values of their secrets, and,
/// unless `lists` count, for what is in arrays that hold secrets.
fn reads_the_same(a: &serde_json::Value, b: &serde_json::Value, lists: bool) -> bool {
    use serde_json::Value;
    let secret = |key: &str, v: &Value| is_secret_toml_key(key) && v.is_string();
    let secret_list = |v: &Value| !lists && v.is_array() && holds_secret(v);
    match (a, b) {
        (Value::Object(a), Value::Object(b)) => {
            a.iter().all(|(key, v)| match b.get(key) {
                None => secret(key, v) || secret_list(v),
                Some(w) if secret(key, v) => w.is_string() || w.is_null(),
                Some(w) if secret(key, w) => v.is_null(),
                Some(w) => reads_the_same(v, w, lists),
            }) && b
                .iter()
                .all(|(key, w)| a.contains_key(key) || secret(key, w) || secret_list(w))
        }
        (Value::Array(_), Value::Array(_)) if secret_list(a) || secret_list(b) => true,
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| reads_the_same(a, b, lists))
        }
        _ => a == b,
    }
}

/// Whether a value [`redact_json`] masks is in there.
fn holds_secret(value: &serde_json::Value) -> bool {
    mask_json(&mut value.clone())
}

fn holds_placeholder(value: &serde_json::Value) -> bool {
    use serde_json::Value;
    match value {
        Value::Object(map) => map.values().any(holds_placeholder),
        Value::Array(items) => items.iter().any(holds_placeholder),
        _ => value.as_str() == Some(REDACTED),
    }
}

/// Redact one agent as returned by `acp_list_agents`.
pub fn redact_agent(info: &mut crate::acp::types::AcpAgentInfo) {
    redact_env(&mut info.env);
    if let Some(grok) = info.grok_settings.as_mut() {
        redact_opt(&mut grok.custom_api_key);
    }
    for toml in [&mut info.grok_config_toml, &mut info.codex_config_toml]
        .into_iter()
        .flatten()
    {
        *toml = redact_toml(toml);
    }
    for json in [
        &mut info.config_json,
        &mut info.codex_auth_json,
        &mut info.cursor_cli_config_json,
        &mut info.cline_secrets_json,
    ]
    .into_iter()
    .flatten()
    {
        *json = redact_json(json);
    }
}

/// `acp_list_agents` response filter.
pub fn redact_agents(
    mut agents: Vec<crate::acp::types::AcpAgentInfo>,
) -> Vec<crate::acp::types::AcpAgentInfo> {
    if redact_enabled() {
        agents.iter_mut().for_each(redact_agent);
    }
    agents
}

/// The stored (unredacted) settings of one agent, for the write paths.
pub async fn stored_agent(
    db: &crate::db::AppDatabase,
    agent_type: crate::models::agent::AgentType,
) -> Option<crate::acp::types::AcpAgentInfo> {
    crate::commands::acp::acp_list_agents_core(db)
        .await
        .ok()?
        .into_iter()
        .find(|a| a.agent_type == agent_type)
}

/// The agent's stored settings plus the bound model provider's key, if any.
/// `provider_id`: `Some(id)` is the provider the request binds (the
/// `acp_update_agent_env` parameter); `None` falls back to the stored binding.
async fn agent_restore_context(
    db: &crate::db::AppDatabase,
    agent_type: crate::models::agent::AgentType,
    provider_id: Option<Option<i32>>,
) -> (Option<crate::acp::types::AcpAgentInfo>, Option<String>) {
    let stored = stored_agent(db, agent_type).await;
    let pid = match provider_id {
        Some(explicit) => explicit,
        None => stored.as_ref().and_then(|a| a.model_provider_id),
    };
    let mut key = None;
    if let Some(pid) = pid {
        if let Ok(Some(provider)) =
            crate::db::service::model_provider_service::get_by_id(&db.conn, pid).await
        {
            key = Some(provider.api_key);
        }
    }
    (stored, key)
}

/// Everything `acp_update_agent_env` / `_preferences` / `_config` may write that
/// can carry an echoed [`REDACTED`], restored in place (cowork mode only).
#[derive(Default)]
pub struct AgentWrite<'a> {
    pub env: Option<&'a mut BTreeMap<String, String>>,
    pub config_json: Option<&'a mut Option<String>>,
    pub codex_auth_json: Option<&'a mut Option<String>>,
    pub codex_config_toml: Option<&'a mut Option<String>>,
    pub codex_model_catalog: Option<&'a mut Option<String>>,
    pub grok_config_toml: Option<&'a mut Option<String>>,
    pub grok_structured: Option<&'a mut Option<crate::acp::types::GrokStructuredConfig>>,
    pub cursor_cli_config_json: Option<&'a mut Option<String>>,
}

fn write_mentions_placeholder(w: &AgentWrite<'_>) -> bool {
    let text = |t: &Option<&mut Option<String>>| {
        t.as_deref()
            .and_then(Option::as_deref)
            .is_some_and(|s| s.contains(REDACTED))
    };
    w.env
        .as_deref()
        .is_some_and(|e| e.values().any(|v| v == REDACTED))
        || text(&w.config_json)
        || text(&w.codex_auth_json)
        || text(&w.codex_config_toml)
        || text(&w.codex_model_catalog)
        || text(&w.grok_config_toml)
        || text(&w.cursor_cli_config_json)
        || w.grok_structured
            .as_deref()
            .and_then(Option::as_ref)
            .is_some_and(|s| s.custom_api_key.as_deref() == Some(REDACTED))
}

// CoTeam writes Claude Code / Codex / Grok's AI account into
// `agent_setting.env_json` (and the CLIs' own files) itself, as the employee,
// and records in `~/.cowork/codeg-env.json` the env names it wrote: `agents`
// this time, `owned` every one so far. A settings page loaded before an
// account switch echoes the old values (and the old account's names) back on
// save; the write paths keep CoTeam's names at what is stored now instead.

/// `~/.cowork/codeg-env.json`, the control plane's record.
fn managed_env_file() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".cowork").join("codeg-env.json"))
}

/// The env names CoTeam manages for `agent` (its `agents` and `owned` lists)
/// in the record's text. A record of another shape is an error, not "nothing
/// is managed", which would let a stale page write the old account back.
pub fn managed_env_names_from(text: &str, agent: &str) -> Result<BTreeSet<String>, String> {
    let CoteamEnvNames { now, mut ever } = coteam_env_names_from(text, agent)?;
    ever.extend(now);
    Ok(ever)
}

/// The env names CoTeam writes for one agent, by its record.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct CoteamEnvNames {
    /// Written for the account in use.
    pub now: BTreeSet<String>,
    /// Written for any account so far.
    pub ever: BTreeSet<String>,
}

impl CoteamEnvNames {
    /// Written for an earlier account only.
    pub(crate) fn only_earlier(&self, name: &str) -> bool {
        self.ever.contains(name) && !self.now.contains(name)
    }
}

fn coteam_env_names_from(text: &str, agent: &str) -> Result<CoteamEnvNames, String> {
    let doc: serde_json::Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    let Some(doc) = doc.as_object() else {
        return Err("not an object".to_string());
    };
    let mut names = CoteamEnvNames::default();
    for (list, names) in [("agents", &mut names.now), ("owned", &mut names.ever)] {
        let Some(section) = doc.get(list) else {
            continue;
        };
        let Some(entry) = section.as_object().map(|s| s.get(agent)) else {
            return Err(format!("`{list}` is not an object"));
        };
        let Some(entry) = entry else { continue };
        let Some(entry) = entry.as_array() else {
            return Err(format!("`{list}.{agent}` is not a list"));
        };
        for name in entry {
            let Some(name) = name.as_str() else {
                return Err(format!("`{list}.{agent}` has an entry that is not a name"));
            };
            names.insert(name.to_string());
        }
    }
    Ok(names)
}

/// [`managed_env_names_from`] of this employee's record; empty when there is
/// none (CoTeam has not written any account here).
fn managed_env_names(
    agent_type: crate::models::agent::AgentType,
) -> Result<BTreeSet<String>, AppCommandError> {
    let CoteamEnvNames { now, mut ever } = coteam_env_names(agent_type)?;
    ever.extend(now);
    Ok(ever)
}

/// [`managed_env_names`], with this account's names and the earlier ones' kept
/// apart.
pub(crate) fn coteam_env_names(
    agent_type: crate::models::agent::AgentType,
) -> Result<CoteamEnvNames, AppCommandError> {
    #[cfg(test)]
    if let Some(names) = test_portal::names(agent_type) {
        return names
            .map(|names| CoteamEnvNames {
                now: names.clone(),
                ever: names,
            })
            .map_err(|why| managed_record_error(&why));
    }
    let Some(file) = managed_env_file() else {
        return Ok(CoteamEnvNames::default());
    };
    let text = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(CoteamEnvNames::default()),
        Err(e) => return Err(managed_record_error(&e.to_string())),
    };
    coteam_env_names_from(&text, &agent_type.as_wire()).map_err(|e| managed_record_error(&e))
}

fn managed_record_error(why: &str) -> AppCommandError {
    AppCommandError::invalid_input(format!(
        "~/.cowork/codeg-env.json, which says what CoTeam manages here, cannot be read ({why}); save an AI account in CoTeam once to rewrite it"
    ))
}

/// Keep CoTeam's `names` at what is stored: the stored value when there is
/// one, otherwise absent. The rest of `env` is the client's to change.
pub fn keep_managed_env(
    env: &mut BTreeMap<String, String>,
    stored: &BTreeMap<String, String>,
    names: &BTreeSet<String>,
) {
    for name in names {
        match stored.get(name) {
            Some(value) => {
                env.insert(name.clone(), value.clone());
            }
            None => {
                env.remove(name);
            }
        }
    }
}

/// Drop CoTeam's `names` from the `env` of a merge-written config patch
/// (Claude Code's settings.json), so the file keeps its own values for them.
/// `"env": null` (delete the block) becomes a delete of the client's keys in
/// `current` only; an `env` that is neither an object nor null is refused.
pub fn strip_managed_config_env(
    patch: &str,
    current: Option<&str>,
    names: &BTreeSet<String>,
) -> Result<String, AppCommandError> {
    let Ok(mut doc) = serde_json::from_str::<serde_json::Value>(patch) else {
        return Ok(patch.to_string());
    };
    let Some(env) = doc.as_object_mut().and_then(|o| o.get_mut("env")) else {
        return Ok(patch.to_string());
    };
    match env {
        serde_json::Value::Object(map) => {
            if !names.iter().any(|n| map.contains_key(n)) {
                return Ok(patch.to_string());
            }
            map.retain(|k, _| !names.contains(k));
        }
        serde_json::Value::Null => {
            let current_env = current
                .and_then(|c| serde_json::from_str::<serde_json::Value>(c).ok())
                .and_then(|c| c.get("env").and_then(|e| e.as_object()).cloned())
                .unwrap_or_default();
            if !names.iter().any(|n| current_env.contains_key(n)) {
                return Ok(patch.to_string());
            }
            *env = current_env
                .keys()
                .filter(|k| !names.contains(*k))
                .map(|k| (k.clone(), serde_json::Value::Null))
                .collect::<serde_json::Map<_, _>>()
                .into();
        }
        _ => {
            return Err(AppCommandError::invalid_input(
                "configJson env must be an object: CoTeam manages some of its keys",
            ));
        }
    }
    serde_json::to_string_pretty(&doc)
        .map_err(|e| AppCommandError::invalid_input(format!("configJson: {e}")))
}

/// Binding a model provider rewrites the agent's env and settings.json
/// (`acp_update_agent_env`), which CoTeam manages once it has `names`.
pub fn refuse_managed_binding(
    provider_id: Option<Option<i32>>,
    names: &BTreeSet<String>,
) -> Result<(), AppCommandError> {
    if matches!(provider_id, Some(Some(_))) && !names.is_empty() {
        return Err(AppCommandError::invalid_input(
            "CoTeam manages this agent's AI account: unbind the model provider and switch accounts in AI accounts instead",
        ));
    }
    Ok(())
}

/// CoTeam's names in an agent write stay as stored (see [`keep_managed_env`]).
async fn keep_managed_write(
    db: &crate::db::AppDatabase,
    agent_type: crate::models::agent::AgentType,
    provider_id: Option<Option<i32>>,
    w: &mut AgentWrite<'_>,
) -> Result<(), AppCommandError> {
    let names = managed_env_names(agent_type)?;
    if names.is_empty() {
        return Ok(());
    }
    refuse_managed_binding(provider_id, &names)?;
    if let Some(env) = w.env.as_deref_mut() {
        use crate::db::service::agent_setting_service;
        // env_json itself, not the listed env (settings.json's env is laid
        // over that one, and CoTeam keeps the two apart, e.g. under ccr)
        let row = agent_setting_service::get_by_agent_type(&db.conn, agent_type).await?;
        let stored: BTreeMap<String, String> = row
            .and_then(|m| m.env_json)
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        keep_managed_env(env, &stored, &names);
    }
    if let Some(Some(patch)) = w.config_json.as_deref_mut() {
        let env =
            crate::db::service::agent_setting_service::load_agent_env(&db.conn, agent_type).await;
        let current = crate::commands::acp::load_agent_local_config_json(agent_type, &env);
        *patch = strip_managed_config_env(patch, current.as_deref(), &names)?;
    }
    match agent_type {
        crate::models::agent::AgentType::Codex => keep_managed_codex_files(w)?,
        crate::models::agent::AgentType::Grok => keep_managed_grok_files(w)?,
        _ => {}
    }
    Ok(())
}

// CoTeam also writes the account into Codex's and Grok's own files
// (control/src/ai-accounts.ts, projectCodexConfig / projectCodexAuth /
// projectGrokConfig) and keeps no record of the keys. The keys below are the
// ones it writes; a write of those files keeps them as they are on disk now,
// so neither the settings page (an auth-mode switch, the raw editors) nor a
// page loaded before an account switch can change or drop them.

/// Codex's provider CoTeam writes (`[model_providers.cowork]`).
const CODEX_COTEAM_PROVIDER: &str = "cowork";
/// The keys of CoTeam's `[model.<id>]` tables in Grok's config.toml. Its other
/// keys (`context_window`, `reasoning_efforts`, …) stay the page's to change;
/// CoTeam keeps them when it writes the table again.
const GROK_COTEAM_MODEL_KEYS: [&str; 6] = [
    "model",
    "name",
    "env_key",
    "api_key",
    "api_backend",
    "base_url",
];

fn keep_managed_codex_files(w: &mut AgentWrite<'_>) -> Result<(), AppCommandError> {
    let home = crate::commands::acp::codex_home_dir();
    if let Some(Some(text)) = w.codex_config_toml.as_deref_mut() {
        let path = home.join("config.toml");
        let disk = read_coteam_file(&path)?;
        *text = keep_coteam_codex_toml(text, &disk)
            .map_err(|why| coteam_file_error("codexConfigToml", &path, &why))?;
    }
    if let Some(Some(text)) = w.codex_auth_json.as_deref_mut() {
        let path = home.join("auth.json");
        let disk = read_coteam_file(&path)?;
        *text = keep_coteam_codex_auth(text, &disk)
            .map_err(|why| coteam_file_error("codexAuthJson", &path, &why))?;
    }
    Ok(())
}

fn keep_managed_grok_files(w: &mut AgentWrite<'_>) -> Result<(), AppCommandError> {
    let has_text = matches!(w.grok_config_toml.as_deref(), Some(Some(_)));
    let has_structured = matches!(w.grok_structured.as_deref(), Some(Some(_)));
    if !has_text && !has_structured {
        return Ok(());
    }
    let path = crate::parsers::grok::resolve_grok_home_dir().join("config.toml");
    let disk = read_coteam_file(&path)?;
    if let Some(Some(text)) = w.grok_config_toml.as_deref_mut() {
        *text = keep_coteam_grok_toml(text, &disk)
            .map_err(|why| coteam_file_error("grokConfigToml", &path, &why))?;
    }
    if let Some(Some(structured)) = w.grok_structured.as_deref_mut() {
        pin_coteam_grok_model(structured, &disk)
            .map_err(|why| coteam_file_error("grokStructured", &path, &why))?;
    }
    Ok(())
}

/// The file as it is now; one that is not there is empty.
fn read_coteam_file(path: &std::path::Path) -> Result<String, AppCommandError> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(coteam_file_error("", path, &e.to_string())),
    }
}

fn coteam_file_error(what: &str, path: &std::path::Path, why: &str) -> AppCommandError {
    let what = if what.is_empty() {
        String::new()
    } else {
        format!("{what}: ")
    };
    AppCommandError::invalid_input(format!(
        "{what}cannot be checked against what CoTeam set up in {} ({why}); nothing was saved",
        path.display()
    ))
}

fn parse_toml(text: &str, whose: &str) -> Result<toml_edit::Document, String> {
    text.parse::<toml_edit::Document>()
        .map_err(|e| format!("{whose} is not valid TOML: {e}"))
}

/// The item at `path` (`["model_providers", "cowork"]`), if there is one.
fn toml_item<'a>(doc: &'a toml_edit::Document, path: &[&str]) -> Option<&'a toml_edit::Item> {
    let (first, rest) = path.split_first()?;
    let mut item = doc.get(first)?;
    for key in rest {
        item = item.as_table_like()?.get(key)?;
    }
    Some(item)
}

/// Make `path` in `doc` what it is in `disk`: the same item, or absent.
fn keep_toml_item(
    doc: &mut toml_edit::Document,
    disk: &toml_edit::Document,
    path: &[&str],
) -> Result<(), String> {
    let wanted = toml_item(disk, path).cloned();
    set_toml_path(doc.as_table_mut(), path, wanted)
}

fn set_toml_path(
    table: &mut dyn toml_edit::TableLike,
    path: &[&str],
    wanted: Option<toml_edit::Item>,
) -> Result<(), String> {
    let Some((key, rest)) = path.split_first() else {
        return Ok(());
    };
    if rest.is_empty() {
        match wanted {
            Some(item) => {
                table.insert(key, item);
            }
            None => {
                table.remove(key);
            }
        }
        return Ok(());
    }
    if table.get(key).is_none() {
        if wanted.is_none() {
            return Ok(());
        }
        let mut parent = toml_edit::Table::new();
        parent.set_implicit(true);
        table.insert(key, toml_edit::Item::Table(parent));
    }
    let child = table
        .get_mut(key)
        .and_then(|item| item.as_table_like_mut())
        .ok_or_else(|| format!("[{key}] is not a table"))?;
    set_toml_path(child, rest, wanted)
}

/// Whether root `model` in the Codex config.toml being written is CoTeam's:
/// behind the portal, while CoTeam manages Codex and `provider` (that file's
/// root `model_provider`) is CoTeam's. codeg publishing a model list then
/// neither sets it nor refuses a save over it (the save has it as on disk,
/// [`keep_coteam_codex_toml`]). A record that cannot be read leaves it alone
/// too, with a warning: a save was refused over it already
/// ([`keep_managed_write`]), and a refresh or the check before a session must
/// not fail.
pub fn coteam_keeps_codex_model(provider: Option<&str>) -> bool {
    if provider != Some(CODEX_COTEAM_PROVIDER) || !redact_enabled() {
        return false;
    }
    match managed_env_names(crate::models::agent::AgentType::Codex) {
        Ok(names) => !names.is_empty(),
        Err(e) => {
            let why = e.message;
            tracing::warn!("[cowork] {why}; Codex's root model is left as it is");
            true
        }
    }
}

/// Codex's config.toml as submitted, with CoTeam's keys as on disk:
/// `model_provider`, `[model_providers.cowork]`, and `model` while CoTeam's
/// provider is the one in use (otherwise `model` is the employee's).
fn keep_coteam_codex_toml(submitted: &str, disk: &str) -> Result<String, String> {
    let mut doc = parse_toml(submitted, "the edited config.toml")?;
    let disk = parse_toml(disk, "the config.toml on disk")?;
    keep_toml_item(&mut doc, &disk, &["model_provider"])?;
    keep_toml_item(&mut doc, &disk, &["model_providers", CODEX_COTEAM_PROVIDER])?;
    let coteam_in_use = toml_item(&disk, &["model_provider"]).and_then(|item| item.as_str())
        == Some(CODEX_COTEAM_PROVIDER);
    if coteam_in_use {
        keep_toml_item(&mut doc, &disk, &["model"])?;
    }
    Ok(doc.to_string())
}

/// Codex's auth.json as submitted, with `OPENAI_API_KEY` and `auth_mode` as
/// on disk. `tokens` (a `codex login`) and the rest stay as submitted.
fn keep_coteam_codex_auth(submitted: &str, disk: &str) -> Result<String, String> {
    let mut doc: serde_json::Value = serde_json::from_str(submitted)
        .map_err(|e| format!("the edited auth.json is not valid JSON: {e}"))?;
    let disk: serde_json::Value = if disk.trim().is_empty() {
        serde_json::Value::Object(serde_json::Map::new())
    } else {
        serde_json::from_str(disk)
            .map_err(|e| format!("the auth.json on disk is not valid JSON: {e}"))?
    };
    let Some(auth) = doc.as_object_mut() else {
        return Err("the edited auth.json is not an object".to_string());
    };
    for key in ["OPENAI_API_KEY", "auth_mode"] {
        match disk.get(key) {
            Some(value) => {
                auth.insert(key.to_string(), value.clone());
            }
            None => {
                auth.remove(key);
            }
        }
    }
    serde_json::to_string_pretty(&doc)
        .map(|text| text + "\n")
        .map_err(|e| e.to_string())
}

/// A `[model.<id>]` table CoTeam wrote: it reads the key from `XAI_API_KEY`
/// (`env_key`); codeg's own blocks carry `api_key` / `model_provider`.
fn is_coteam_grok_model(item: &toml_edit::Item) -> bool {
    item.as_table_like()
        .and_then(|table| table.get("env_key"))
        .and_then(|value| value.as_str())
        == Some("XAI_API_KEY")
}

fn coteam_grok_model_ids(doc: &toml_edit::Document) -> Vec<String> {
    toml_item(doc, &["model"])
        .and_then(|item| item.as_table_like())
        .map(|models| {
            models
                .iter()
                .filter(|(_, item)| is_coteam_grok_model(item))
                .map(|(id, _)| id.to_string())
                .collect()
        })
        .unwrap_or_default()
}

/// Grok's config.toml as submitted, with CoTeam's parts as on disk:
/// `[endpoints]`, `[auth]`, the CoTeam keys of its `[model.<id>]` tables (a
/// table of CoTeam's that is no longer on disk goes), and `[models].default`
/// while it names one of them (otherwise the default is the employee's).
fn keep_coteam_grok_toml(submitted: &str, disk: &str) -> Result<String, String> {
    let mut doc = parse_toml(submitted, "the edited config.toml")?;
    let disk = parse_toml(disk, "the config.toml on disk")?;
    keep_toml_item(&mut doc, &disk, &["endpoints"])?;
    keep_toml_item(&mut doc, &disk, &["auth"])?;
    let on_disk = coteam_grok_model_ids(&disk);
    let coteam_default = toml_item(&disk, &["models", "default"])
        .and_then(|item| item.as_str())
        .is_some_and(|id| on_disk.iter().any(|own| own == id));
    if coteam_default {
        keep_toml_item(&mut doc, &disk, &["models", "default"])?;
    }
    for id in coteam_grok_model_ids(&doc) {
        if !on_disk.contains(&id) {
            keep_toml_item(&mut doc, &disk, &["model", id.as_str()])?;
        }
    }
    for id in &on_disk {
        let present = toml_item(&doc, &["model", id.as_str()])
            .and_then(|item| item.as_table_like())
            .is_some();
        if present {
            for key in GROK_COTEAM_MODEL_KEYS {
                keep_toml_item(&mut doc, &disk, &["model", id.as_str(), key])?;
            }
        } else {
            keep_toml_item(&mut doc, &disk, &["model", id.as_str()])?;
        }
    }
    Ok(doc.to_string())
}

/// When the model in use on disk is CoTeam's, a structured Grok write keeps
/// it: the same id (an empty one would remove the table, another would
/// rename it) and its endpoint, key and backend as on disk.
fn pin_coteam_grok_model(
    structured: &mut crate::acp::types::GrokStructuredConfig,
    disk: &str,
) -> Result<(), String> {
    let disk = parse_toml(disk, "the config.toml on disk")?;
    let Some(id) = toml_item(&disk, &["models", "default"]).and_then(|item| item.as_str()) else {
        return Ok(());
    };
    let Some(model) = toml_item(&disk, &["model", id]).filter(|item| is_coteam_grok_model(item))
    else {
        return Ok(());
    };
    let text = |key: &str| {
        model
            .as_table_like()
            .and_then(|table| table.get(key))
            .and_then(|value| value.as_str())
            .map(str::to_string)
    };
    structured.custom_model_id = Some(id.to_string());
    structured.custom_base_url = text("base_url");
    structured.custom_api_key = text("api_key");
    structured.custom_api_backend = text("api_backend");
    Ok(())
}

/// Restore every echoed [`REDACTED`] of an agent write from the bound provider
/// or the stored settings; `Err` (400) when one cannot be restored, so the
/// literal placeholder is never persisted. CoTeam's names are kept as stored
/// first ([`keep_managed_write`]). No-op outside cowork mode.
pub async fn restore_agent_write(
    db: &crate::db::AppDatabase,
    agent_type: crate::models::agent::AgentType,
    provider_id: Option<Option<i32>>,
    mut w: AgentWrite<'_>,
) -> Result<(), AppCommandError> {
    if !redact_enabled() {
        return Ok(());
    }
    keep_managed_write(db, agent_type, provider_id, &mut w).await?;
    if !write_mentions_placeholder(&w) {
        return Ok(());
    }
    let (stored, key) = agent_restore_context(db, agent_type, provider_id).await;
    let stored = stored.as_ref();
    let provider = |text| provider_key_in(text, agent_type, key.as_deref()?);
    if let Some(env) = w.env.take() {
        let incoming = std::mem::take(env);
        let provider = provider(KeyedText::Env);
        *env = restore_env(incoming, stored.map(|a| &a.env), provider.as_ref())?;
    }
    if let Some(Some(text)) = w.config_json.take() {
        let current = stored.and_then(|a| a.config_json.as_deref());
        let provider = provider(KeyedText::Config);
        *text = restore_json(text, current, provider.as_ref(), "configJson")?;
    }
    if let Some(Some(text)) = w.codex_auth_json.take() {
        let current = stored.and_then(|a| a.codex_auth_json.as_deref());
        let provider = provider(KeyedText::CodexAuth);
        *text = restore_json(text, current, provider.as_ref(), "codexAuthJson")?;
    }
    if let Some(Some(text)) = w.cursor_cli_config_json.take() {
        let current = stored.and_then(|a| a.cursor_cli_config_json.as_deref());
        *text = restore_json(text, current, None, "cursorCliConfigJson")?;
    }
    if let Some(Some(text)) = w.codex_config_toml.take() {
        let current = stored.and_then(|a| a.codex_config_toml.as_deref());
        *text = restore_codex_config_toml(text, current)?;
    }
    if let Some(Some(text)) = w.grok_config_toml.take() {
        let current = stored.and_then(|a| a.grok_config_toml.as_deref());
        *text = restore_toml(text, current, "grokConfigToml")?;
    }
    if let Some(Some(text)) = w.codex_model_catalog.take() {
        if contains_quoted_placeholder(text) {
            return Err(placeholder_error("codexModelCatalog"));
        }
    }
    if let Some(Some(structured)) = w.grok_structured.take() {
        if structured.custom_api_key.as_deref() == Some(REDACTED) {
            let current = stored
                .and_then(|a| a.grok_settings.as_ref())
                .and_then(|g| g.custom_api_key.as_deref())
                .filter(|k| !k.is_empty());
            match current {
                Some(key) => structured.custom_api_key = Some(key.to_string()),
                None => return Err(placeholder_error("grokStructured.customApiKey")),
            }
        }
    }
    Ok(())
}

/// The key of a panel that saves through its own endpoint, not through
/// [`restore_agent_write`]: an echoed [`REDACTED`] is the one `on_disk`, and is
/// refused when there is none.
pub fn restore_saved_key(
    api_key: Option<String>,
    on_disk: impl FnOnce() -> Option<String>,
) -> Result<Option<String>, AppCommandError> {
    if !redact_enabled() || api_key.as_deref().map(str::trim) != Some(REDACTED) {
        return Ok(api_key);
    }
    on_disk()
        .map(Some)
        .ok_or_else(|| placeholder_error("apiKey"))
}

/// The API key a Cursor / Qoder settings probe sends: the panel shows the
/// stored key as [`REDACTED`], which means "use the stored one" (`None`).
pub fn probe_key(api_key: Option<String>) -> Option<String> {
    api_key.filter(|k| !(redact_enabled() && k.trim() == REDACTED))
}

/// `list_provider_models` request filter. A saved provider's dialog asks with
/// "the key typed into the dialog", which wins over the stored one — and the
/// dialog holds the stored key as [`REDACTED`], so that is what it sends until
/// someone types a new one. As in [`probe_key`], it means the stored key.
pub fn models_key_source(
    source: crate::commands::model_provider::ModelsKeySource,
) -> crate::commands::model_provider::ModelsKeySource {
    use crate::commands::model_provider::ModelsKeySource;
    match source {
        ModelsKeySource::Provider {
            provider_id,
            api_key,
        } => ModelsKeySource::Provider {
            provider_id,
            api_key: probe_key(api_key),
        },
        other => other,
    }
}

/// `acp_update_agent_config` request filter for the agent's global
/// instructions file (`system_instructions_content` and the path it was shown
/// at): behind the portal it is not edited through codeg. The Cowork build
/// does not offer the editor (`src/lib/cowork/features.ts`), and the panel
/// sends the text it loaded along with every config save — so the field is
/// dropped (`None`: leave the file alone) rather than the save refused.
pub fn instructions_write(value: Option<String>) -> Option<String> {
    value.filter(|_| !redact_enabled())
}

/// `Err` (403) in portal mode for endpoints that hand out codeg.db or the
/// stored secrets wholesale (config export / WebDAV upload / backup download):
/// they would undo the redaction above in one call.
pub fn ensure_not_portal(what: &str) -> Result<(), AppCommandError> {
    if redact_enabled() {
        Err(AppCommandError::permission_denied(format!(
            "{what} is disabled behind the Cowork portal: it would export the stored API keys"
        )))
    } else {
        Ok(())
    }
}

/// `list_model_providers` / `update_model_provider` response filter:
/// `api_key` is masked, `api_key_masked` stays as upstream computes it.
pub fn redact_model_provider(
    mut info: crate::models::model_provider::ModelProviderInfo,
) -> crate::models::model_provider::ModelProviderInfo {
    if redact_enabled() && !info.api_key.is_empty() {
        info.api_key = REDACTED.to_string();
    }
    info
}

/// `api_key` sent to `update_model_provider`: [`REDACTED`] means unchanged.
pub fn restore_provider_key(api_key: Option<String>) -> Option<String> {
    api_key.filter(|k| !(redact_enabled() && k == REDACTED))
}

/// `api_key` sent to `create_model_provider`: [`REDACTED`] is not a key.
pub fn check_new_provider_key(api_key: &str) -> Result<(), AppCommandError> {
    if redact_enabled() && api_key == REDACTED {
        Err(AppCommandError::invalid_input(
            "The API key is the redaction placeholder; enter the real key",
        ))
    } else {
        Ok(())
    }
}

// ─── Origin check (portal mode) ──────────────────────────────────────────
//
// Behind the portal, nginx swaps the browser's placeholder for the employee's
// real token based on the portal cookie, which the browser also sends from
// sibling subdomains (same-site). Without this check a page on any of them
// could open /ws/events or POST to /api as the employee. Requests without an
// `Origin` (curl, cowork-root's server-side calls on 127.0.0.1) pass.

/// `scheme://host[:port]`, lowercase, default port dropped; `None` when it is
/// not an http(s)/ws(s) origin (`null`, garbage).
pub fn normalize_origin(raw: &str) -> Option<String> {
    let raw = raw.trim().trim_end_matches('/');
    let (scheme, authority) = raw.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    let default_port = match scheme.as_str() {
        "http" | "ws" => "80",
        "https" | "wss" => "443",
        _ => return None,
    };
    let authority = authority.to_ascii_lowercase();
    if authority.is_empty() || authority.contains(['/', '@', '?', '#', ' ']) {
        return None;
    }
    // Split the port off, minding IPv6 literals ("[::1]:8080").
    let (host, port) = match authority.rfind(':') {
        Some(i) if !authority[i..].contains(']') => (&authority[..i], Some(&authority[i + 1..])),
        _ => (authority.as_str(), None),
    };
    if host.is_empty() {
        return None;
    }
    let scheme = match scheme.as_str() {
        "ws" => "http",
        "wss" => "https",
        other => other,
    };
    match port {
        Some(p) if !p.is_empty() && p != default_port => {
            p.parse::<u16>().ok()?;
            Some(format!("{scheme}://{host}:{p}"))
        }
        _ => Some(format!("{scheme}://{host}")),
    }
}

fn first_header<'a>(headers: &'a axum::http::HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .map(str::trim)
        .filter(|v| !v.is_empty())
}

/// Whether a request may reach `/api` or `/ws` in portal mode. Its `Origin`
/// must be the request's own (scheme from `X-Forwarded-Proto`, else http;
/// host from `Host` or `X-Forwarded-Host`) or one of `extra` (normalized
/// `CODEG_PUBLIC_ORIGIN`). Without `Origin` it passes unless
/// `Sec-Fetch-Site` says the request comes from another site.
pub fn origin_allowed(headers: &axum::http::HeaderMap, extra: &[String]) -> Result<(), String> {
    let Some(origin) = headers.get(axum::http::header::ORIGIN) else {
        return match first_header(headers, "sec-fetch-site") {
            Some(site @ ("cross-site" | "same-site")) => Err(format!("Sec-Fetch-Site {site}")),
            _ => Ok(()),
        };
    };
    let origin_str = origin.to_str().unwrap_or("");
    let Some(origin) = normalize_origin(origin_str) else {
        return Err(format!("Origin {origin_str:?}"));
    };
    if extra.contains(&origin) {
        return Ok(());
    }
    let proto = first_header(headers, "x-forwarded-proto").unwrap_or("http");
    let own = [
        first_header(headers, "host"),
        first_header(headers, "x-forwarded-host"),
    ];
    if own
        .into_iter()
        .flatten()
        .filter_map(|host| normalize_origin(&format!("{proto}://{host}")))
        .any(|o| o == origin)
    {
        Ok(())
    } else {
        Err(format!("Origin {origin}"))
    }
}

fn guarded_path(path: &str) -> bool {
    ["/api", "/ws"]
        .iter()
        .any(|p| path == *p || path.starts_with(&format!("{p}/")))
}

/// Router middleware: in portal mode, 403 for `/api` and `/ws` requests from a
/// foreign origin (see [`origin_allowed`]). A no-op otherwise.
pub async fn origin_guard(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    let s = settings();
    if s.portal && guarded_path(req.uri().path()) {
        if let Err(reason) = origin_allowed(req.headers(), &s.public_origins) {
            tracing::warn!(
                "[cowork] refused cross-origin request to {} ({reason})",
                req.uri().path()
            );
            return (
                axum::http::StatusCode::FORBIDDEN,
                Json(serde_json::json!({
                    "code": "permission_denied",
                    "message": "Cross-origin request refused",
                })),
            )
                .into_response();
        }
    }
    next.run(req).await
}

/// Whether the access token must be hidden from API responses and logs: in
/// cowork mode, and whenever the operator supplied it (file or env).
pub fn hide_token() -> bool {
    redact_enabled() || token_source() != TokenSource::Default
}

/// `get_web_server_status` response filter.
pub fn redact_web_server_info(
    info: Option<crate::web::WebServerInfo>,
) -> Option<crate::web::WebServerInfo> {
    info.map(|mut i| {
        if hide_token() {
            i.token = SSO_PLACEHOLDER_TOKEN.to_string();
        }
        i
    })
}

/// `get_web_service_config` / `update_web_service_config` response filter
/// (the persisted desktop token).
pub fn redact_web_service_config(
    mut config: crate::web::WebServiceConfig,
) -> crate::web::WebServiceConfig {
    if hide_token() {
        redact_opt(&mut config.token);
    }
    config
}

/// Whether a token sent to `update_web_service_config` is one of the two
/// placeholders the read endpoints answer with instead of a real token:
/// [`REDACTED`] (the persisted token) or [`SSO_PLACEHOLDER_TOKEN`] (the status
/// response, which the settings page copies into its token field and saves
/// back without anyone editing it).
pub fn is_web_token_placeholder(token: Option<&str>) -> bool {
    token.is_some_and(|t| {
        let t = t.trim();
        t == REDACTED || t == SSO_PLACEHOLDER_TOKEN
    })
}

/// A placeholder coming back from the client means "keep": it is never what
/// gets stored.
fn keep_web_token(incoming: Option<String>, current: Option<&str>) -> Option<String> {
    if is_web_token_placeholder(incoming.as_deref()) {
        current.map(str::to_string)
    } else {
        incoming
    }
}

/// `update_web_service_config` input: an echoed placeholder (see
/// [`is_web_token_placeholder`]) keeps the persisted token.
pub fn restore_web_service_token(
    incoming: Option<String>,
    current: Option<&str>,
) -> Option<String> {
    if hide_token() {
        keep_web_token(incoming, current)
    } else {
        incoming
    }
}

// ─── Data file permissions ───────────────────────────────────────────────

/// Keep `codeg.db` (agent env, provider keys, tokens) private to the user:
/// create it 0600 before SQLite opens it (SQLite gives `-wal` / `-shm` the
/// main file's mode) and tighten any existing file. Call before and after
/// `db::init_database` (a pending backup restore swaps the file in).
#[cfg(unix)]
pub fn secure_db_files(data_dir: &Path) {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let name = crate::db::database_file_name();
    let db = data_dir.join(name);
    if std::fs::create_dir_all(data_dir).is_ok() && !db.exists() {
        let _ = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&db);
    }
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let path = data_dir.join(format!("{name}{suffix}"));
        if let Ok(meta) = std::fs::metadata(&path) {
            if meta.permissions().mode() & 0o077 != 0 {
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
            }
        }
    }
}

#[cfg(not(unix))]
pub fn secure_db_files(_data_dir: &Path) {}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app_error::AppErrorCode;
    use std::collections::HashMap;

    // 停机找「正在跑的 turn」看的是 SessionState：list_connections() 的状态跟着它变
    #[tokio::test]
    async fn prompting_connections_reads_live_session_state() {
        use crate::acp::manager::ConnectionManager;
        use crate::models::agent::AgentType;
        use crate::web::event_bridge::EventEmitter;
        let cm = ConnectionManager::new();
        for id in ["busy", "idle"] {
            cm.insert_test_connection(id, AgentType::ClaudeCode, None, EventEmitter::Noop)
                .await;
        }
        let busy = cm.get_state("busy").await.unwrap();
        busy.write().await.status = ConnectionStatus::Prompting;

        let rows = cm.list_connections().await;
        let busy_row = rows.iter().find(|c| c.id == "busy").unwrap();
        assert_eq!(busy_row.status, ConnectionStatus::Prompting);
        let idle_row = rows.iter().find(|c| c.id == "idle").unwrap();
        assert_ne!(idle_row.status, ConnectionStatus::Prompting);
        assert_eq!(prompting_connections(&cm).await, vec!["busy".to_string()]);
    }

    /// #2177：停机收尾那几秒里网页看到回合结束会把排队区的头一条发过来。闸门要先关上，
    /// 这条回 `TurnInProgress`（网页放回排队区、不标失败，重启连上以后自己发），
    /// 不能收下来写进对话、再随连接一起断掉。
    #[tokio::test]
    async fn prompts_arriving_after_the_stop_signal_are_bounced_not_accepted() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let dir = tempfile::tempdir().unwrap();
        let state = Arc::new(AppState::new_for_test(db, dir.path().to_path_buf()));
        stop_agents_for_exit(&state).await;
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            state.connection_manager.send_prompt(
                "no-such-connection",
                vec![crate::acp::types::PromptInputBlock::Text {
                    text: "排队的那句".to_string(),
                }],
            ),
        )
        .await
        .expect("停机以后发来的要马上回，不排着等");
        assert!(
            matches!(result, Err(crate::acp::error::AcpError::TurnInProgress)),
            "{result:?}"
        );
    }

    fn env_of(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |k: &str| map.get(k).cloned()
    }

    #[test]
    fn cowork_aliases_fill_unset_codeg_vars_only() {
        let env = env_of(&[
            ("COWORK_PORT", "6801"),
            ("CODEG_HOST", "127.0.0.1"),
            ("COWORK_HOST", "0.0.0.0"),
            ("COWORK_DATA_DIR", "/home/x/.codeg"),
            ("CODEG_STATIC_DIR", ""),
            ("COWORK_STATIC_DIR", "/web"),
            ("COWORK_UPDATE_DISABLED", "1"),
            ("COWORK_UNKNOWN", "x"),
        ]);
        let mut out = alias_exports(&env);
        out.sort();
        assert_eq!(
            out,
            vec![
                ("CODEG_DATA_DIR".into(), "/home/x/.codeg".into()),
                ("CODEG_PORT".into(), "6801".into()),
                ("CODEG_STATIC_DIR".into(), "/web".into()),
                ("CODEG_UPDATE_DISABLED".into(), "1".into()),
            ]
        );
    }

    #[test]
    fn listen_fills_host_and_port_when_unset() {
        let env = env_of(&[("PASEO_LISTEN", "127.0.0.1:6812")]);
        let mut out = alias_exports(&env);
        out.sort();
        assert_eq!(
            out,
            vec![
                ("CODEG_HOST".into(), "127.0.0.1".into()),
                ("CODEG_PORT".into(), "6812".into()),
            ]
        );
        // An explicit port (either name) wins over the listen address.
        let env = env_of(&[("COWORK_LISTEN", "10.0.0.2:6812"), ("COWORK_PORT", "7000")]);
        let mut out = alias_exports(&env);
        out.sort();
        assert_eq!(
            out,
            vec![
                ("CODEG_HOST".into(), "10.0.0.2".into()),
                ("CODEG_PORT".into(), "7000".into()),
            ]
        );
        assert_eq!(split_listen("[::1]:80"), Some(("::1".into(), 80)));
        assert_eq!(split_listen("nohost"), None);
        assert_eq!(split_listen(":80"), None);
        assert_eq!(split_listen("h:99999"), None);
    }

    #[test]
    fn settings_resolve_from_env() {
        let env = env_of(&[
            ("COWORK_PROJECTS_ROOT", "/home/cw-a/work/"),
            ("CODEG_COWORK_PORTAL", "true"),
            ("CODEG_UPDATE_DISABLED", "1"),
            ("CODEG_TOKEN_FILE", "/run/x/token"),
            ("CODEG_TOKEN", "  "),
        ]);
        let s = resolve_settings(&env, Path::new("/cwd"));
        assert_eq!(
            s.projects_root.as_deref(),
            Some(Path::new("/home/cw-a/work"))
        );
        assert!(s.portal);
        assert!(s.update_disabled);
        assert_eq!(s.token_file.as_deref(), Some("/run/x/token"));
        assert_eq!(s.env_token, None);
        assert_eq!(s.shared_npm_prefix, None);

        // Windows 上 `/usr` 没有盘符，不算绝对路径，换一个带盘符的。
        #[cfg(windows)]
        let (raw_prefix, prefix) = (r"C:\usr\.\lib\..", Path::new(r"C:\usr"));
        #[cfg(not(windows))]
        let (raw_prefix, prefix) = ("/usr/./lib/..", Path::new("/usr"));
        let s = resolve_settings(
            &env_of(&[("COWORK_SHARED_NPM_PREFIX", raw_prefix)]),
            Path::new("/cwd"),
        );
        assert_eq!(s.shared_npm_prefix.as_deref(), Some(prefix));
        // Relative: ignored rather than resolved against the cwd.
        let s = resolve_settings(
            &env_of(&[("CODEG_SHARED_NPM_PREFIX", "usr")]),
            Path::new("/cwd"),
        );
        assert_eq!(s.shared_npm_prefix, None);

        let s = resolve_settings(
            &env_of(&[("CODEG_PROJECTS_ROOT", "rel/../work")]),
            Path::new("/cwd"),
        );
        assert_eq!(s.projects_root.as_deref(), Some(Path::new("/cwd/work")));
        assert!(!s.portal);
        assert!(!s.update_disabled);

        assert_eq!(
            resolve_settings(&env_of(&[]), Path::new("/")),
            CoworkSettings::default()
        );
    }

    /// 产品名只从 `brand::DISPLAY_NAME` 一处来：升级失败的报错、智能体开的 PR
    /// 的署名、报给界面的产品名都是 CoTeam。
    #[test]
    fn product_name_is_the_display_name() {
        assert_eq!(PRODUCT_NAME, crate::brand::DISPLAY_NAME);
        assert_eq!(PRODUCT_NAME, "CoTeam");
    }

    #[test]
    fn info_serializes_in_the_contract_shape() {
        let s = CoworkSettings {
            projects_root: Some(PathBuf::from("/home/cw-a/work")),
            portal: true,
            update_disabled: true,
            ..Default::default()
        };
        let json = serde_json::to_value(CoworkInfo::from(&s)).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "product": "CoTeam",
                "projectsRoot": "/home/cw-a/work",
                "portal": true,
                "updateDisabled": true
            })
        );
        let json = serde_json::to_value(CoworkInfo::from(&CoworkSettings::default())).unwrap();
        assert_eq!(json["projectsRoot"], serde_json::Value::Null);
        assert_eq!(json["portal"], false);
    }

    #[test]
    fn token_file_is_trimmed_and_must_not_be_empty() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("token");
        std::fs::write(&file, "  s3cret-value\n").unwrap();
        assert_eq!(
            read_token_file(file.to_str().unwrap()).unwrap(),
            "s3cret-value"
        );
        std::fs::write(&file, "\n \n").unwrap();
        assert!(read_token_file(file.to_str().unwrap()).is_err());
        assert!(read_token_file(dir.path().join("missing").to_str().unwrap()).is_err());
    }

    #[test]
    fn secret_names() {
        for yes in [
            "CODEG_TOKEN",
            "CODEG_TOKEN_FILE",
            "COWORK_TOKEN",
            "COWORK_TOKEN_FILE",
            "PASEO_PASSWORD",
            "COWORK_PASSWORD",
        ] {
            assert!(is_secret_var(yes), "{yes}");
        }
        for no in [
            "CODEG_PORT",
            "CODEG_DATA_DIR",
            "PASEO_LISTEN",
            "TOKEN",
            "HOME",
        ] {
            assert!(!is_secret_var(no), "{no}");
        }
    }

    /// The point of stripping: a child spawned after startup (an ACP agent, a
    /// terminal, a git helper — all plain `Command`s inheriting the process
    /// env) cannot see any of the secrets.
    #[test]
    fn codex_unbind_drops_carried_over_bearer_placeholder() {
        // 解绑已经把磁盘上 codeg 那张表连同 key 删掉了，草稿还带着打码的 token。
        // 又绑了别的服务商也一样：它的 key 由提交那一步写进去。
        let draft = "model = \"gpt-5\"\n\n[model_providers.codeg]\nname = \"codeg\"\n\
                     base_url = \"https://provider.test/v1\"\n\
                     experimental_bearer_token = \"********\"\n";
        let disk = "model = \"gpt-5\"\n";
        let out = restore_codex_config_toml(draft, Some(disk)).unwrap();
        assert!(!out.contains(REDACTED), "{out}");
        assert!(!out.contains("experimental_bearer_token"), "{out}");
        assert!(
            out.contains("base_url = \"https://provider.test/v1\""),
            "{out}"
        );
        // 磁盘上还有值：照常还原。
        let disk_bound = "[model_providers.codeg]\nexperimental_bearer_token = \"sk-fake-1\"\n";
        let out = restore_codex_config_toml(draft, Some(disk_bound)).unwrap();
        assert!(
            out.contains("experimental_bearer_token = \"sk-fake-1\""),
            "{out}"
        );
        // 别的打码键找不到原值仍然拒绝。
        let other = "[model_providers.codeg]\napi_key = \"********\"\n";
        assert!(restore_codex_config_toml(other, Some(disk)).is_err());
        let top = "experimental_bearer_token = \"********\"\n";
        assert!(restore_codex_config_toml(top, Some(disk)).is_err());
        // Grok 的 toml 不受影响。
        assert!(restore_toml(draft, Some(disk), "grokConfigToml").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn children_spawned_after_strip_cannot_see_secrets() {
        let secrets = [
            ("CODEG_TOKEN", "tok-a"),
            ("CODEG_TOKEN_FILE", "/run/tok"),
            ("COWORK_TOKEN", "tok-b"),
            ("COWORK_TOKEN_FILE", "/run/tok2"),
            ("PASEO_PASSWORD", "pw-c"),
            ("COWORK_PASSWORD", "pw-d"),
        ];
        let mut vars: Vec<(&str, Option<&str>)> =
            secrets.iter().map(|(k, v)| (*k, Some(*v))).collect();
        vars.push(("CODEG_COWORK_TEST_KEEP", Some("kept")));
        temp_env::with_vars(vars, || {
            let before = std::process::Command::new("env").output().unwrap();
            let before = String::from_utf8_lossy(&before.stdout).into_owned();
            assert!(
                before.contains("PASEO_PASSWORD=pw-c"),
                "sanity: child sees it before"
            );

            let mut removed = strip_secret_env();
            removed.sort();
            let mut expected: Vec<String> = secrets.iter().map(|(k, _)| k.to_string()).collect();
            expected.sort();
            assert_eq!(removed, expected);

            let after = std::process::Command::new("env").output().unwrap();
            let after = String::from_utf8_lossy(&after.stdout).into_owned();
            for (name, value) in secrets {
                assert!(
                    !after.contains(&format!("{name}=")),
                    "{name} leaked to child"
                );
                assert!(!after.contains(value), "value of {name} leaked to child");
            }
            assert!(after.contains("CODEG_COWORK_TEST_KEEP=kept"));
        });
    }

    #[test]
    fn project_names_are_one_plain_component() {
        for bad in ["", "  ", ".", "..", "a/b", "/abs", "a\\b", "../up", "a\nb"] {
            assert!(validate_project_name(bad).is_err(), "{bad:?}");
        }
        assert_eq!(validate_project_name(" demo ").unwrap(), "demo");
        assert_eq!(validate_project_name("项目-1.2").unwrap(), "项目-1.2");
        assert_eq!(validate_project_name("v1..2").unwrap(), "v1..2");
        assert!(validate_project_name(&"a".repeat(256)).is_err());
    }

    #[test]
    fn prepare_project_dir_creates_and_rejects_what_is_already_there() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("work");
        let dir = prepare_project_dir(&root, "demo").unwrap();
        assert_eq!(dir, root.join("demo"));
        assert!(dir.is_dir());
        // Existing directory: a name conflict the UI can explain, never reused.
        let err = prepare_project_dir(&root, " demo ").unwrap_err();
        assert!(matches!(err.code, AppErrorCode::AlreadyExists));
        assert_eq!(PROJECT_EXISTS_I18N_KEY, "cowork.projectExists");
        assert_eq!(err.i18n_key.as_deref(), Some(PROJECT_EXISTS_I18N_KEY));
        assert_eq!(
            err.i18n_params
                .as_ref()
                .and_then(|params| params.get("name"))
                .map(String::as_str),
            Some("demo")
        );
        // Existing file: rejected too, but it is not a project.
        std::fs::write(root.join("file"), b"x").unwrap();
        let err = prepare_project_dir(&root, "file").unwrap_err();
        assert!(matches!(err.code, AppErrorCode::AlreadyExists));
        assert!(err.i18n_key.is_none());
        assert!(prepare_project_dir(&root, "../escape").is_err());
        assert!(!tmp.path().join("escape").exists());
    }

    fn identity(name: &str, email: &str) -> (String, String) {
        (name.to_string(), email.to_string())
    }

    #[test]
    fn fallback_git_identity_is_the_employee_at_the_cowork_domain() {
        // Served at the employee's own subdomain (port and case do not matter;
        // `X-Forwarded-Host` is looked at after `Host`).
        assert_eq!(
            fallback_git_identity(Some("cw-erin"), &["erin.work.example.com"]),
            identity("erin", "erin@work.example.com")
        );
        assert_eq!(
            fallback_git_identity(
                Some("cw-erin"),
                &["127.0.0.1:6801", "Erin.Work.Example.com:443"]
            ),
            identity("erin", "erin@work.example.com")
        );
        // Somebody else's subdomain, an IP address, a bare host: the system user.
        assert_eq!(
            fallback_git_identity(
                Some("cw-erin"),
                &[
                    "bob.work.example.com",
                    "127.0.0.1:6801",
                    "erin",
                    "erin.10.0.0.7"
                ]
            ),
            identity("cw-erin", "cw-erin@localhost")
        );
        assert_eq!(
            fallback_git_identity(Some("tester"), &[]),
            identity("tester", "tester@localhost")
        );
        // No usable system user name at all.
        assert_eq!(
            fallback_git_identity(None, &["erin.work.example.com"]),
            identity("cowork", "cowork@localhost")
        );
        assert_eq!(
            fallback_git_identity(Some("a b"), &[]),
            identity("cowork", "cowork@localhost")
        );
    }

    /// Trimmed stdout of a git command that must succeed in `dir`.
    async fn git_stdout(dir: &Path, args: &[&str]) -> String {
        let output = project_git(dir, args).await.unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    // Needs git on the PATH (CI has it). Works with or without a git identity
    // configured on the machine: the fallback fills in whatever is missing.
    #[tokio::test]
    async fn new_project_is_a_git_repo_on_main_with_one_empty_commit() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("work");
        let fallback = identity("erin", "erin@work.example.com");
        let dir = create_project_dir(&root, "demo", &fallback).await.unwrap();
        assert_eq!(dir, root.join("demo"));
        assert!(dir.join(".git").is_dir());
        assert_eq!(
            git_stdout(&dir, &["symbolic-ref", "--short", "HEAD"]).await,
            "main"
        );
        assert_eq!(
            git_stdout(&dir, &["rev-list", "--count", "HEAD"]).await,
            "1"
        );
        assert_eq!(
            git_stdout(&dir, &["log", "-1", "--format=%s"]).await,
            "Initial commit"
        );
        assert!(!git_stdout(&dir, &["log", "-1", "--format=%an <%ae>"])
            .await
            .starts_with(" <"));
        // Nothing but `.git` in the directory, and the identity was passed
        // for that one commit only: no config was written.
        assert!(git_stdout(&dir, &["status", "--porcelain"])
            .await
            .is_empty());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        for key in ["user.name", "user.email"] {
            let local = project_git(&dir, &["config", "--local", "--get", key])
                .await
                .unwrap();
            assert!(!local.status.success(), "{key} written to .git/config");
        }
    }

    #[tokio::test]
    async fn existing_project_dir_is_a_conflict_and_left_untouched() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("work");
        let existing = root.join("demo");
        std::fs::create_dir_all(&existing).unwrap();
        std::fs::write(existing.join("notes.txt"), "mine").unwrap();
        let fallback = identity("erin", "erin@work.example.com");
        let err = create_project_dir(&root, "demo", &fallback)
            .await
            .unwrap_err();
        assert!(matches!(err.code, AppErrorCode::AlreadyExists));
        assert_eq!(err.i18n_key.as_deref(), Some(PROJECT_EXISTS_I18N_KEY));
        // Not turned into a repository, nothing added or changed.
        assert!(!existing.join(".git").exists());
        assert_eq!(std::fs::read_dir(&existing).unwrap().count(), 1);
        assert_eq!(
            std::fs::read_to_string(existing.join("notes.txt")).unwrap(),
            "mine"
        );
    }

    #[test]
    fn update_guard_is_off_without_init() {
        assert!(ensure_update_allowed().is_ok());
        assert!(ensure_reexec_allowed().is_ok());
        assert_eq!(token_source(), TokenSource::Default);
        assert_eq!(token_for_log("abc"), "abc");
        assert!(!redact_enabled());
    }

    #[test]
    fn env_secrets_are_masked_and_restored() {
        let mut env: BTreeMap<String, String> = [
            ("XAI_API_KEY", "xai-real"),
            ("GROK_MODELS_BASE_URL", "https://x/v1"),
            ("GH_TOKEN", "ghp"),
            ("db_password", "pw"),
            ("EMPTY_SECRET", ""),
        ]
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        let stored = env.clone();
        redact_env(&mut env);
        assert_eq!(env["XAI_API_KEY"], REDACTED);
        assert_eq!(env["GH_TOKEN"], REDACTED);
        assert_eq!(env["db_password"], REDACTED);
        assert_eq!(env["EMPTY_SECRET"], "");
        assert_eq!(env["GROK_MODELS_BASE_URL"], "https://x/v1");
        assert!(!format!("{env:?}").contains("xai-real"));

        // The client edits one field and echoes the rest back.
        env.insert("GROK_MODELS_BASE_URL".into(), "https://y/v1".into());
        env.insert("GH_TOKEN".into(), "ghp-new".into());
        let out = restore_env(env.clone(), Some(&stored), None).unwrap();
        assert_eq!(out["XAI_API_KEY"], "xai-real");
        assert_eq!(out["GH_TOKEN"], "ghp-new");
        assert_eq!(out["db_password"], "pw");
        assert_eq!(out["GROK_MODELS_BASE_URL"], "https://y/v1");
        // A placeholder with nothing to restore is refused, never persisted.
        env.insert("NEW_API_KEY".into(), REDACTED.into());
        assert!(restore_env(env, Some(&stored), None).is_err());

        assert_eq!(
            restore_opt(Some(REDACTED.into()), Some("k")),
            Some("k".into())
        );
        assert_eq!(restore_opt(Some(REDACTED.into()), None), None);
        assert_eq!(
            restore_opt(Some("new".into()), Some("k")),
            Some("new".into())
        );
        assert_eq!(restore_opt(None, Some("k")), None);
    }

    #[test]
    fn toml_secrets_are_masked_and_restored() {
        let stored = "# grok\n[endpoints]\nxai_api_base_url = \"https://x/v1\"\n\n\
                      [model.\"grok-4.5\"]\nmodel = \"grok-4.5\"\nenv_key = \"XAI_API_KEY\"\n\
                      api_key = \"xai-real\" # inline\ncontext_window = 500000\n\n\
                      [auth]\npreferred_method = \"api_key\"\nproxy = { token = \"t-real\" }\n";
        let redacted = redact_toml(stored);
        assert!(!redacted.contains("xai-real"));
        assert!(!redacted.contains("t-real"));
        assert!(redacted.contains("env_key = \"XAI_API_KEY\""), "{redacted}");
        assert!(redacted.contains("preferred_method = \"api_key\""));
        assert!(redacted.contains("# inline"));
        assert_eq!(redacted.matches(REDACTED).count(), 2);

        // Round trip with an unrelated edit.
        let edited = redacted.replace("500000", "400000");
        let restored = restore_toml(&edited, Some(stored), "grokConfigToml").unwrap();
        assert!(restored.contains("api_key = \"xai-real\""), "{restored}");
        assert!(restored.contains("t-real"));
        assert!(restored.contains("400000"));
        assert!(!restored.contains(REDACTED), "{restored}");
        // A redacted key without a stored counterpart is refused.
        let extra = edited + "\n[model.other]\napi_key = \"********\"\n";
        assert!(restore_toml(&extra, Some(stored), "grokConfigToml").is_err());
        // An http header carrying a bearer token is a secret too.
        let headers = "[mcp.x.http_headers]\nAuthorization = \"Bearer abc\"\n";
        assert!(!redact_toml(headers).contains("abc"));

        // Not TOML / nothing redacted: unchanged.
        assert_eq!(redact_toml("not = = toml"), "not = = toml");
        assert_eq!(redact_toml("a = 1\n"), "a = 1\n");
        assert_eq!(restore_toml("a = 1\n", None, "x").unwrap(), "a = 1\n");
    }

    #[cfg(unix)]
    #[test]
    fn db_files_are_private() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("data");
        let name = crate::db::database_file_name();
        secure_db_files(&dir);
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&dir.join(name)), 0o600);
        let wal = dir.join(format!("{name}-wal"));
        std::fs::write(&wal, b"").unwrap();
        std::fs::set_permissions(&wal, std::fs::Permissions::from_mode(0o644)).unwrap();
        secure_db_files(&dir);
        assert_eq!(mode(&wal), 0o600);
    }

    #[test]
    fn redaction_is_off_outside_cowork_mode() {
        let info = crate::models::model_provider::ModelProviderInfo {
            id: 1,
            name: "p".into(),
            api_url: "u".into(),
            api_key: "k".into(),
            api_key_masked: "*".into(),
            agent_type: "grok".into(),
            model: None,
            created_at: String::new(),
            updated_at: String::new(),
        };
        assert_eq!(redact_model_provider(info).api_key, "k");
        assert_eq!(
            restore_provider_key(Some(REDACTED.into())),
            Some(REDACTED.into())
        );
        assert!(check_new_provider_key(REDACTED).is_ok());
        assert_eq!(probe_key(Some(REDACTED.into())), Some(REDACTED.into()));
        assert_eq!(instructions_write(Some("be brief".into())), Some("be brief".into()));
        assert!(ensure_not_portal("Config export").is_ok());
        assert!(is_secret_key("anthropic_auth_token"));
        assert!(!is_secret_toml_key("env_key"));
        assert!(!is_secret_key("HOME"));
    }

    #[test]
    fn web_token_placeholders_are_never_stored() {
        // The settings page fills its token field from `get_web_server_status`
        // (`cowork-sso`) and auto-saves it; the config read answers `********`.
        for placeholder in [REDACTED, SSO_PLACEHOLDER_TOKEN] {
            assert!(is_web_token_placeholder(Some(placeholder)));
            assert_eq!(
                keep_web_token(Some(placeholder.into()), Some("real")),
                Some("real".into())
            );
            // Nothing persisted: still nothing, not the placeholder.
            assert_eq!(keep_web_token(Some(placeholder.into()), None), None);
        }
        // `update_web_service_config_core` trims before it stores.
        assert!(is_web_token_placeholder(Some(" cowork-sso ")));
        assert!(!is_web_token_placeholder(Some("real")));
        assert!(!is_web_token_placeholder(Some("")));
        assert!(!is_web_token_placeholder(None));
        // A real token replaces the stored one; no token clears it.
        assert_eq!(
            keep_web_token(Some("new".into()), Some("real")),
            Some("new".into())
        );
        assert_eq!(keep_web_token(None, Some("real")), None);
        // Outside cowork mode nothing is hidden, so nothing is a placeholder.
        assert_eq!(
            restore_web_service_token(Some(SSO_PLACEHOLDER_TOKEN.into()), Some("real")),
            Some(SSO_PLACEHOLDER_TOKEN.into())
        );
    }

    #[test]
    fn secret_names_are_the_pages() {
        let names: BTreeMap<String, Vec<String>> =
            serde_json::from_str(include_str!("secret-names.json")).unwrap();
        for yes in &names["secret"] {
            assert!(is_secret_key(yes), "{yes}");
        }
        for no in &names["plain"] {
            assert!(!is_secret_key(no), "{no}");
        }
    }

    /// `GITHUB_PAT`, `DB_PASS`, `ANTHROPIC_CUSTOM_HEADERS`: secrets by the word
    /// their name ends in. Masked in an env map and in a config file's text,
    /// and what comes back masked is saved as it was stored.
    #[test]
    fn a_secret_named_by_its_last_word_is_masked_and_kept() {
        let secrets = [
            ("GITHUB_PAT", "pat-real"),
            ("DB_PASS", "pass-real"),
            ("MYSQL_PWD", "pwd-real"),
            (
                "ANTHROPIC_CUSTOM_HEADERS",
                "Authorization: Bearer header-real",
            ),
        ];
        let plain = [
            ("ANTHROPIC_BASE_URL", "https://gateway.test"),
            ("PWD", "/work"),
            ("PATH", "/usr/bin"),
            ("BYPASS_PROXY", "localhost"),
        ];
        let stored: BTreeMap<String, String> = secrets
            .iter()
            .chain(&plain)
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();

        let mut shown = stored.clone();
        redact_env(&mut shown);
        for (name, _) in secrets {
            assert_eq!(shown[name], REDACTED, "{name}");
        }
        for (name, value) in plain {
            assert_eq!(shown[name], value, "{name}");
        }
        // The page changes another value and sends the rest back as it got it.
        shown.insert("ANTHROPIC_BASE_URL".into(), "https://other.test".into());
        let mut expected = stored.clone();
        expected.insert("ANTHROPIC_BASE_URL".into(), "https://other.test".into());
        assert_eq!(restore_env(shown, Some(&stored), None).unwrap(), expected);

        let json = serde_json::json!({ "env": stored, "model": "old" }).to_string();
        let shown = redact_json(&json);
        assert!(!shown.contains("-real"), "{shown}");
        for (_, value) in plain {
            assert!(shown.contains(value), "{value}: {shown}");
        }
        let edited = shown.replace("\"old\"", "\"new\"");
        let saved = restore_json(&edited, Some(&json), None, "configJson").unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&saved).unwrap(),
            serde_json::json!({ "env": stored, "model": "new" })
        );

        let mut toml = "model = \"old\"\n\n[mcp_servers.x.env]\n".to_string();
        for (name, value) in &stored {
            toml.push_str(&format!("{name} = \"{value}\"\n"));
        }
        let shown = redact_toml(&toml);
        assert!(!shown.contains("-real"), "{shown}");
        for (_, value) in plain {
            assert!(shown.contains(value), "{value}: {shown}");
        }
        let edited = shown.replace("\"old\"", "\"new\"");
        assert_eq!(
            restore_toml(&edited, Some(&toml), "codexConfigToml").unwrap(),
            toml.replace("\"old\"", "\"new\"")
        );
    }

    #[test]
    fn secret_needles_match_upstream() {
        for yes in [
            "XAI_API_KEY",
            "GH_TOKEN",
            "db_password",
            "SMTP_PASSWD",
            "PROXY_AUTH",
            "Authorization",
            "GOOGLE_APPLICATION_CREDENTIALS",
            "client_secret",
        ] {
            assert!(is_secret_key(yes), "{yes}");
        }
        for no in ["HOME", "GROK_MODELS_BASE_URL", "ANTHROPIC_MODEL", "PATH"] {
            assert!(!is_secret_key(no), "{no}");
        }
    }

    /// Claude Code bound to a provider with the key "sk-new".
    fn claude_provider(text: KeyedText) -> Option<ProviderKey> {
        provider_key_in(text, crate::models::agent::AgentType::ClaudeCode, "sk-new")
    }

    /// The settings UI copies the bound provider's (redacted) key into the
    /// agent env: on a first bind there is no stored value, on a re-bind the
    /// stored one is the old provider's. Both must end up with the provider's.
    #[test]
    fn provider_key_wins_for_the_agent_key_name() {
        let provider = claude_provider(KeyedText::Env);
        let incoming: BTreeMap<String, String> = [
            ("ANTHROPIC_AUTH_TOKEN", REDACTED),
            ("ANTHROPIC_BASE_URL", "https://new/v1"),
            ("GH_TOKEN", REDACTED),
        ]
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        // First bind: no stored env at all, GH_TOKEN cannot be restored.
        assert!(restore_env(incoming.clone(), None, provider.as_ref()).is_err());
        // Re-bind: stored token is the old provider's.
        let stored: BTreeMap<String, String> =
            [("ANTHROPIC_AUTH_TOKEN", "sk-old"), ("GH_TOKEN", "ghp")]
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect();
        let out = restore_env(incoming, Some(&stored), provider.as_ref()).unwrap();
        assert_eq!(out["ANTHROPIC_AUTH_TOKEN"], "sk-new");
        assert_eq!(out["GH_TOKEN"], "ghp", "other secrets come from the store");
        assert_eq!(out["ANTHROPIC_BASE_URL"], "https://new/v1");
    }

    #[test]
    fn json_secrets_are_masked_and_restored() {
        let stored = r#"{
  "env": {
    "ANTHROPIC_AUTH_TOKEN": "sk-old",
    "ANTHROPIC_BASE_URL": "https://old/v1",
    "GH_TOKEN": "ghp"
  },
  "permissions": { "allow": ["Bash(ls)"] },
  "apiKeyHelper": ""
}"#;
        let redacted = redact_json(stored);
        assert!(!redacted.contains("sk-old") && !redacted.contains("ghp"));
        assert!(redacted.contains("https://old/v1"));
        assert!(redacted.contains("Bash(ls)"));
        // Nothing secret: byte-identical (no reformatting).
        let plain = "{\"a\":1,  \"model\":\"x\"}";
        assert_eq!(redact_json(plain), plain);
        assert_eq!(redact_json("not json"), "not json");

        // Claude bound to a new provider: the UI writes the provider's
        // redacted key into config.env next to the new URL.
        let incoming = redacted.replace("https://old/v1", "https://new/v1");
        let provider = claude_provider(KeyedText::Config);
        let provider = provider.as_ref();
        let out = restore_json(&incoming, Some(stored), provider, "configJson").unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["env"]["ANTHROPIC_AUTH_TOKEN"], "sk-new");
        assert_eq!(v["env"]["GH_TOKEN"], "ghp");
        assert_eq!(v["env"]["ANTHROPIC_BASE_URL"], "https://new/v1");
        assert!(!out.contains(REDACTED));
        // Unbound: the stored value at the same path.
        let out = restore_json(&incoming, Some(stored), None, "c").unwrap();
        assert!(out.contains("sk-old"));
        // Nothing to restore from: refused.
        assert!(restore_json(&incoming, None, None, "c").is_err());
        // Unparseable text with the quoted placeholder: refused.
        assert!(restore_json("{\"k\": \"********\"", None, provider, "c").is_err());
        // Codex auth.json: the mode stays readable, the tokens do not.
        let codex = r#"{"auth_mode":"chatgpt","OPENAI_API_KEY":null,"tokens":{"id_token":"idt","account_id":"acc"}}"#;
        let red = redact_json(codex);
        assert!(red.contains("\"chatgpt\"") && red.contains("acc") && !red.contains("idt"));
        assert!(!redact_toml("preferred_auth_method = \"apikey\"\n").contains(REDACTED));
        // Arrays and non-secret paths are walked too.
        let arr = r#"{"servers":[{"name":"a","token":"t1"}]}"#;
        let red = redact_json(arr);
        assert!(!red.contains("t1"));
        let back = restore_json(&red, Some(arr), None, "c").unwrap();
        assert!(back.contains("t1"));
    }

    /// The page's text of `stored` after `edit`, put back: what would be
    /// saved, or the places the refusal names.
    fn saved_after(
        stored: &serde_json::Value,
        edit: impl FnOnce(&mut serde_json::Value),
    ) -> Result<serde_json::Value, String> {
        let stored = stored.to_string();
        let mut page: serde_json::Value = serde_json::from_str(&redact_json(&stored)).unwrap();
        edit(&mut page);
        let page = page.to_string();
        match restore_json(&page, Some(&stored), None, "configJson") {
            Ok(text) => {
                assert!(!text.contains(REDACTED), "{text}");
                Ok(serde_json::from_str(&text).unwrap())
            }
            Err(error) => {
                assert_eq!(error.i18n_key.as_deref(), Some("cowork.maskedItemUnknown"));
                let places = error.i18n_params.unwrap()["places"].clone();
                assert!(error.message.contains(&places), "{}", error.message);
                Err(places)
            }
        }
    }

    fn list(value: &mut serde_json::Value) -> &mut Vec<serde_json::Value> {
        value.as_array_mut().unwrap()
    }

    #[test]
    fn a_masked_array_item_gets_its_own_secret_back_wherever_it_went() {
        use serde_json::json;
        // A name masked all along, and one the last word gives away.
        for key in ["api_token", "db_pass"] {
            let one = json!({ "name": "first", "port": 1, key: "secret-1" });
            let two = json!({ "name": "second", "port": 2, key: "secret-2" });
            let three = json!({ "name": "third", "port": 3, key: "secret-3" });
            let stored = json!({ "servers": [one, two, three] });

            let same = saved_after(&stored, |_| {}).unwrap();
            assert_eq!(same, stored);
            // One taken out, in front of the others, between them, behind.
            for (gone, left) in [(0, [&two, &three]), (1, [&one, &three]), (2, [&one, &two])] {
                let out = saved_after(&stored, |page| {
                    list(&mut page["servers"]).remove(gone);
                });
                assert_eq!(out.unwrap()["servers"], json!(left), "{key} without {gone}");
            }
            // Moved.
            let out = saved_after(&stored, |page| list(&mut page["servers"]).rotate_left(1));
            assert_eq!(out.unwrap()["servers"], json!([two, three, one]));
            // One put in front, with its own secret.
            let new = json!({ "name": "new", "port": 9, key: "typed" });
            let out = saved_after(&stored, |page| {
                list(&mut page["servers"]).insert(0, new.clone());
            });
            assert_eq!(out.unwrap()["servers"], json!([new, one, two, three]));
            // A new secret typed for one; all else of it is as it was.
            let out = saved_after(&stored, |page| page["servers"][1][key] = json!("typed"));
            let out = out.unwrap();
            assert_eq!(out["servers"][0], one);
            assert_eq!(out["servers"][1][key], "typed");
            assert_eq!(out["servers"][2], three);
        }
    }

    #[test]
    fn a_masked_array_item_is_known_whatever_happened_to_another_secret_in_it() {
        use serde_json::{json, Value};
        let item = |name: &str| {
            let secret = |key: &str| format!("{name}-{key}");
            json!({ "name": name, "db_pass": secret("pass"), "api_token": secret("token") })
        };
        let stored = json!({ "servers": [item("first"), item("second")] });
        for pass in [
            Some(json!("typed")),
            Some(json!("")),
            Some(Value::Null),
            None,
        ] {
            let edit = |server: &mut Value| {
                let server = server.as_object_mut().unwrap();
                match &pass {
                    Some(pass) => server.insert("db_pass".to_string(), pass.clone()),
                    None => server.remove("db_pass"),
                };
            };
            let out = saved_after(&stored, |page| {
                edit(&mut page["servers"][1]);
                list(&mut page["servers"]).remove(0);
            });
            let mut want = item("second");
            edit(&mut want);
            assert_eq!(out.unwrap()["servers"], json!([want]), "{pass:?}");
        }
        // And the other way round: one that had none gets one.
        let stored = json!({ "servers": [{ "name": "a", "api_token": null, "db_pass": "own" }] });
        let out = saved_after(&stored, |page| {
            page["servers"][0]["api_token"] = json!("typed");
            page["servers"][0]["jwt"] = json!("typed too");
        });
        let want =
            json!({ "name": "a", "api_token": "typed", "db_pass": "own", "jwt": "typed too" });
        assert_eq!(out.unwrap()["servers"], json!([want]));
    }

    #[test]
    fn a_masked_array_item_that_cannot_be_told_is_refused_by_name() {
        use serde_json::json;
        let stored = json!({ "servers": [
            { "name": "first", "db_pass": "secret-1" },
            { "name": "second", "db_pass": "secret-2" },
        ] });
        // What stood next to the secret is not what it was.
        let out = saved_after(&stored, |page| page["servers"][1]["name"] = json!("other"));
        assert_eq!(out.unwrap_err(), "servers #2 (other) db_pass");
        let out = saved_after(&stored, |page| page["servers"][0]["port"] = json!(1));
        assert_eq!(out.unwrap_err(), "servers #1 (first) db_pass");
        let out = saved_after(&stored, |page| {
            page["servers"][0].as_object_mut().unwrap().remove("name");
        });
        assert_eq!(out.unwrap_err(), "servers #1 db_pass");
        let out = saved_after(
            &json!([{ "name": "only", "db_pass": "secret-1" }]),
            |page| {
                page[0].as_object_mut().unwrap().remove("name");
            },
        );
        assert_eq!(out.unwrap_err(), "#1 db_pass");
        let out = saved_after(&stored, |page| {
            list(&mut page["servers"]).remove(0);
            page["servers"][0]["name"] = json!("other");
        });
        assert_eq!(out.unwrap_err(), "servers #1 (other) db_pass");
        // Copied: one of the two is another item.
        let out = saved_after(&stored, |page| {
            let copy = page["servers"][1].clone();
            list(&mut page["servers"]).push(copy);
        });
        assert_eq!(
            out.unwrap_err(),
            "servers #2 (second) db_pass, servers #3 (second) db_pass"
        );
        // An item with nothing that says which one it is.
        let out = saved_after(&json!({ "tokens": [{ "token": "secret-1" }] }), |page| {
            list(&mut page["tokens"]).push(json!({ "token": REDACTED, "id": 7 }));
        });
        assert_eq!(out.unwrap_err(), "tokens #2 token");
        // The array is another one now, or was none.
        let out = saved_after(&json!({ "a": "x", "b_token": "secret-1" }), |page| {
            page["a"] = json!([{ "b_token": REDACTED }]);
        });
        assert_eq!(out.unwrap_err(), "a #1 b_token");
        // Many of them: the sentence stays one that can be read.
        let many: Vec<_> = (0..40)
            .map(|i| json!({ "name": format!("n{i}"), "token": "secret-1" }))
            .collect();
        let out = saved_after(&json!({ "servers": many }), |page| {
            for item in list(&mut page["servers"]) {
                item["port"] = json!(1);
            }
        });
        let places = out.unwrap_err();
        assert!(places.starts_with("servers #1 (n0) token, servers #2 (n1) token"));
        assert!(places.ends_with(", …") && places.len() < 200, "{places}");
    }

    #[test]
    fn array_items_alike_but_for_the_secret_are_told_apart_only_where_they_were() {
        use serde_json::json;
        let twin = |secret: &str| json!({ "name": "same", "api_token": secret });
        let other = json!({ "name": "other", "api_token": "secret-3" });
        let stored = json!({ "servers": [twin("secret-1"), twin("secret-2"), other] });
        // Not touched, with something else changed next to them or behind them.
        let out = saved_after(&stored, |page| page["language"] = json!("x")).unwrap();
        assert_eq!(out["servers"], stored["servers"]);
        let out = saved_after(&stored, |page| {
            page["servers"][2] = json!({ "name": "new", "api_token": "typed" });
            list(&mut page["servers"]).push(json!({ "name": "last" }));
        })
        .unwrap();
        assert_eq!(out["servers"][0], stored["servers"][0]);
        assert_eq!(out["servers"][1], stored["servers"][1]);
        // One of them gone, or both moved: which is which cannot be told. The
        // third can, and is not asked for.
        for gone in [0, 1] {
            let out = saved_after(&stored, |page| {
                list(&mut page["servers"]).remove(gone);
            });
            assert_eq!(out.unwrap_err(), "servers #1 (same) api_token");
        }
        let out = saved_after(&stored, |page| list(&mut page["servers"]).rotate_right(1));
        assert_eq!(
            out.unwrap_err(),
            "servers #2 (same) api_token, servers #3 (same) api_token"
        );
        // A new secret for one of them: the other may have moved up.
        let out = saved_after(&stored, |page| {
            page["servers"][0]["api_token"] = json!("typed");
        });
        assert_eq!(out.unwrap_err(), "servers #2 (same) api_token");
        // Both typed again.
        let out = saved_after(&stored, |page| {
            list(&mut page["servers"]).remove(0);
            page["servers"][0]["api_token"] = json!("typed");
        });
        assert_eq!(out.unwrap()["servers"], json!([twin("typed"), other]));
    }

    #[test]
    fn arrays_inside_objects_and_arrays_put_their_own_secrets_back_too() {
        use serde_json::json;
        fn hook(url: &str, secret: &str) -> serde_json::Value {
            json!({ "type": "http", "url": url, "headers": { "Authorization": secret } })
        }
        let stored = json!({ "hooks": {
            "Stop": [
                { "matcher": "a", "hooks": [hook("u1", "secret-1"), hook("u2", "secret-2")] },
                { "matcher": "b", "hooks": [hook("u1", "secret-3")] },
            ],
        } });
        // The inner one: the outer item is still known by its matcher.
        let out = saved_after(&stored, |page| {
            list(&mut page["hooks"]["Stop"][0]["hooks"]).remove(0);
        });
        let out = out.unwrap();
        assert_eq!(
            out["hooks"]["Stop"][0]["hooks"],
            json!([hook("u2", "secret-2")])
        );
        assert_eq!(out["hooks"]["Stop"][1], stored["hooks"]["Stop"][1]);
        // The outer one.
        let out = saved_after(&stored, |page| {
            list(&mut page["hooks"]["Stop"]).remove(0);
        });
        assert_eq!(
            out.unwrap()["hooks"]["Stop"],
            json!([stored["hooks"]["Stop"][1]])
        );
        // Both at once, and one put in.
        let out = saved_after(&stored, |page| {
            let stop = list(&mut page["hooks"]["Stop"]);
            stop.swap(0, 1);
            stop[1]["hooks"].as_array_mut().unwrap().remove(0);
            list(&mut stop[0]["hooks"]).insert(0, json!({ "type": "command" }));
        });
        assert_eq!(
            out.unwrap()["hooks"]["Stop"],
            json!([
                { "matcher": "b", "hooks": [{ "type": "command" }, hook("u1", "secret-3")] },
                { "matcher": "a", "hooks": [hook("u2", "secret-2")] },
            ])
        );
        // An inner item that became another one.
        let out = saved_after(&stored, |page| {
            page["hooks"]["Stop"][0]["hooks"][1]["url"] = json!("u3");
        });
        assert_eq!(
            out.unwrap_err(),
            "hooks.Stop #1 (a) hooks #2 headers.Authorization"
        );

        // An item's own secret next to a list with secrets that was edited.
        fn item(name: &str, own: &str, parts: serde_json::Value) -> serde_json::Value {
            json!({ "name": name, "token": own, "parts": parts })
        }
        let part = |id: &str, secret: &str| json!({ "id": id, "db_pass": secret });
        let stored = json!([
            item("a", "own-a", json!([part("1", "a-1"), part("2", "a-2")])),
            item("b", "own-b", json!([part("1", "b-1")])),
        ]);
        let out = saved_after(&stored, |page| {
            list(&mut page[0]["parts"]).remove(0);
        });
        assert_eq!(
            out.unwrap(),
            json!([item("a", "own-a", json!([part("2", "a-2")])), stored[1]])
        );

        // Arrays right in an array.
        let stored = json!({ "groups": [
            [part("1", "secret-1"), part("2", "secret-2")],
            [part("3", "secret-3")],
        ] });
        let out = saved_after(&stored, |page| {
            list(&mut page["groups"]).remove(0);
        });
        assert_eq!(out.unwrap()["groups"], json!([[part("3", "secret-3")]]));
        let one = json!({ "groups": [[part("1", "secret-1"), part("2", "secret-2")]] });
        let out = saved_after(&one, |page| {
            list(&mut page["groups"][0]).remove(0);
        });
        assert_eq!(out.unwrap()["groups"], json!([[part("2", "secret-2")]]));
        // Only a secret changed: the array it is in is still the one it was.
        let out = saved_after(&stored, |page| {
            page["groups"][0][0]["db_pass"] = json!("typed");
        });
        assert_eq!(
            out.unwrap()["groups"],
            json!([
                [part("1", "typed"), part("2", "secret-2")],
                [part("3", "secret-3")]
            ])
        );
        // Which of the two inner arrays it was cannot be told.
        let out = saved_after(&stored, |page| {
            list(&mut page["groups"][0]).remove(0);
        });
        assert_eq!(out.unwrap_err(), "groups #1 #1 (2) db_pass");
    }

    /// `test` behind the portal, in a home of its own, with `agent_type` bound
    /// to a provider whose key is "the-providers" and `env` stored for it.
    #[cfg(unix)]
    async fn bound_agent<F: std::future::Future<Output = ()>>(
        agent_type: crate::models::agent::AgentType,
        env: serde_json::Value,
        test: impl FnOnce(PathBuf, crate::db::AppDatabase) -> F,
    ) {
        use crate::db::service::{agent_setting_service as settings, model_provider_service};
        let _portal = test_portal::managing(agent_type, &[]);
        let home = tempfile::tempdir().unwrap();
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let provider = model_provider_service::create(
            &db.conn,
            "p".into(),
            "https://provider.test/v1".into(),
            "the-providers".into(),
            agent_type.as_wire().into_owned(),
            None,
        )
        .await
        .unwrap();
        let default = settings::AgentDefaultInput {
            agent_type,
            registry_id: "x".into(),
            default_sort_order: 0,
        };
        settings::ensure_defaults(&db.conn, &[default])
            .await
            .unwrap();
        let bound = settings::AgentSettingsUpdate {
            enabled: true,
            env_json: Some(env.to_string()),
            model_provider_id: Some(provider.id),
        };
        settings::update(&db.conn, agent_type, bound).await.unwrap();
        let path = home.path().to_path_buf();
        let vars = [
            ("HOME", Some(path.as_path())),
            ("CLAUDE_CONFIG_DIR", None),
            ("CLAUDE_CODE_EXECUTABLE", None),
            ("CODEG_HOME", None),
            ("CODEX_HOME", None),
            ("GEMINI_CLI_HOME", None),
            ("GROK_HOME", None),
        ];
        temp_env::async_with_vars(vars, test(path.clone(), db)).await;
    }

    #[cfg(unix)]
    fn write_file(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_bound_config_save_gives_the_providers_key_to_its_own_place_only() {
        use crate::models::agent::AgentType;
        use serde_json::{json, Value};
        for (agent_type, file, name) in [
            (AgentType::Gemini, ".gemini/settings.json", "GEMINI_API_KEY"),
            (
                AgentType::ClaudeCode,
                ".claude/settings.json",
                "ANTHROPIC_AUTH_TOKEN",
            ),
        ] {
            bound_agent(agent_type, json!({}), |home, db| async move {
                let stored = json!({
                    "apiKey": "own-1",
                    "api_key": "own-2",
                    "env": { name: "an-earlier-one", "api_key": "own-3", "GH_TOKEN": "own-4" },
                    "mcpServers": { "one": { "env": { name: "own-5", "apiKey": "own-6" } } },
                    "provider": { "mine": { "options": { "apiKey": "own-7", "api_key": "own-8" } } },
                    "servers": [{ "name": "first", "apiKey": "own-9", name: "own-10" }],
                });
                let save = |stored: Value, page: Value| {
                    write_file(&home.join(file), &stored.to_string());
                    let db = &db;
                    async move {
                        let mut text = Some(page.to_string());
                        let write = AgentWrite {
                            config_json: Some(&mut text),
                            ..Default::default()
                        };
                        restore_agent_write(db, agent_type, None, write).await?;
                        Ok::<Value, AppCommandError>(serde_json::from_str(&text.unwrap()).unwrap())
                    }
                };
                let page: Value = serde_json::from_str(&redact_json(&stored.to_string())).unwrap();
                assert!(!page.to_string().contains("own-"), "{page}");

                // Nothing changed.
                let mut want = stored.clone();
                want["env"][name] = json!("the-providers");
                assert_eq!(save(stored.clone(), page.clone()).await.unwrap(), want);
                // The first bind: the page writes the provider's key, masked,
                // into a file that had none.
                let first = json!({ "env": { name: REDACTED } });
                let out = save(json!({ "model": "x" }), first).await.unwrap();
                assert_eq!(out, json!({ "env": { name: "the-providers" } }));
                // A masked key with nothing stored under it is nobody's.
                let mut copied = page.clone();
                copied["provider"]["copy"] = page["provider"]["mine"].clone();
                let refused = save(stored, copied).await.unwrap_err();
                assert!(refused.message.contains("provider.copy"), "{refused:?}");
            })
            .await;
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_bound_codex_save_keeps_every_key_in_its_files() {
        use crate::models::agent::AgentType;
        use serde_json::{json, Value};
        bound_agent(AgentType::Codex, json!({}), |home, db| async move {
            let toml = "model_provider = \"codeg\"\n\n\
                        [model_providers.codeg]\nexperimental_bearer_token = \"the-providers\"\n\n\
                        [model_providers.mine]\nexperimental_bearer_token = \"own-1\"\n\n\
                        [mcp_servers.one.env]\nOPENAI_API_KEY = \"own-2\"\napi_key = \"own-3\"\n";
            write_file(&home.join(".codex/config.toml"), toml);
            let save = |auth: Value, page: Value| {
                write_file(&home.join(".codex/auth.json"), &auth.to_string());
                let db = &db;
                async move {
                    let mut config_json = Some(json!({ "apiKey": REDACTED }).to_string());
                    let mut codex_auth_json = Some(page.to_string());
                    let mut codex_config_toml = Some(redact_toml(toml));
                    let write = AgentWrite {
                        config_json: Some(&mut config_json),
                        codex_auth_json: Some(&mut codex_auth_json),
                        codex_config_toml: Some(&mut codex_config_toml),
                        ..Default::default()
                    };
                    restore_agent_write(db, AgentType::Codex, None, write)
                        .await
                        .unwrap();
                    assert_eq!(codex_config_toml.unwrap(), toml);
                    serde_json::from_str::<Value>(&codex_auth_json.unwrap()).unwrap()
                }
            };
            let auth = json!({
                "OPENAI_API_KEY": "own-4",
                "tokens": { "access_token": "own-5" },
                "more": { "OPENAI_API_KEY": "own-6" },
            });
            let page: Value = serde_json::from_str(&redact_json(&auth.to_string())).unwrap();
            assert_eq!(save(auth.clone(), page.clone()).await, auth);
            // Binding, the page writes the provider's masked key in there. The
            // commit takes that one out again (`bound_key::compose_auth`).
            let mut none = auth.clone();
            none["OPENAI_API_KEY"] = Value::Null;
            let mut want = auth;
            want["OPENAI_API_KEY"] = json!("the-providers");
            assert_eq!(save(none, page).await, want);
        })
        .await;
    }

    /// The Grok panel binds no provider; the endpoint would.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_bound_grok_save_keeps_every_key_in_its_file() {
        use crate::models::agent::AgentType;
        let env = serde_json::json!({});
        bound_agent(AgentType::Grok, env, |home, db| async move {
            let toml = "[model.one]\nmodel = \"one\"\napi_key = \"own-1\"\n\n\
                        [mcp_servers.one.env]\nXAI_API_KEY = \"own-2\"\n";
            write_file(&home.join(".grok/config.toml"), toml);
            let mut grok_config_toml = Some(redact_toml(toml));
            let write = AgentWrite {
                grok_config_toml: Some(&mut grok_config_toml),
                ..Default::default()
            };
            restore_agent_write(&db, AgentType::Grok, None, write)
                .await
                .unwrap();
            assert_eq!(grok_config_toml.unwrap(), toml);
        })
        .await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_bound_env_save_gives_the_providers_key_to_the_agents_variable_only() {
        use crate::models::agent::AgentType;
        let stored = serde_json::json!({
            "GEMINI_API_KEY": "an-earlier-one", "api_key": "own-1", "apiKey": "own-2",
        });
        bound_agent(AgentType::Gemini, stored, |_, db| async move {
            let mut env = ["GEMINI_API_KEY", "api_key", "apiKey"]
                .map(|name| (name.to_string(), REDACTED.to_string()))
                .into();
            let write = AgentWrite {
                env: Some(&mut env),
                ..Default::default()
            };
            restore_agent_write(&db, AgentType::Gemini, None, write)
                .await
                .unwrap();
            assert_eq!(env["GEMINI_API_KEY"], "the-providers");
            assert_eq!(env["api_key"], "own-1");
            assert_eq!(env["apiKey"], "own-2");
        })
        .await;
    }

    /// A browser reads `1.0` and writes `1`: the same number, so still the
    /// same item.
    #[test]
    fn a_masked_array_item_is_known_by_its_numbers_however_they_are_written() {
        use serde_json::{json, Value};
        let numbers: Value = serde_json::from_str(
            r#"{ "a": 1.0, "b": 1e3, "c": -0, "d": 2.50, "e": [3.0, { "f": 1E+2 }], "g": 7 }"#,
        )
        .unwrap();
        let written =
            json!({ "a": 1, "b": 1000, "c": 0, "d": 2.5, "e": [3, { "f": 100 }], "g": 7 });
        let item = |name: &str, numbers: &Value| {
            let secret = format!("{name}-secret");
            json!({ "name": name, "numbers": numbers, "ratio": 1.0, "db_pass": secret })
        };
        let stored = json!({ "servers": [
            item("first", &numbers),
            item("second", &numbers),
            item("third", &numbers),
        ] });
        let read = |page: &mut Value| {
            for server in list(&mut page["servers"]) {
                server["numbers"] = written.clone();
                server["ratio"] = json!(1);
            }
        };
        let secrets = |saved: Value| -> Vec<String> {
            let servers = saved["servers"].as_array().unwrap().iter();
            servers
                .map(|server| server["db_pass"].as_str().unwrap().to_string())
                .collect()
        };
        let out = saved_after(&stored, read).unwrap();
        assert_eq!(
            secrets(out),
            ["first-secret", "second-secret", "third-secret"]
        );
        let out = saved_after(&stored, |page| {
            read(page);
            list(&mut page["servers"]).remove(0);
        });
        assert_eq!(secrets(out.unwrap()), ["second-secret", "third-secret"]);
        // Another number is another item.
        let out = saved_after(&stored, |page| {
            read(page);
            page["servers"][1]["numbers"]["d"] = json!(2.25);
        });
        assert_eq!(out.unwrap_err(), "servers #2 (second) db_pass");

        // Too long for a browser: it writes both as …992, so which of the two
        // is left cannot be told.
        let long = |id: u64, secret: &str| json!({ "id": id, "db_pass": secret });
        let stored = json!({ "servers": [
            long(9_007_199_254_740_993, "secret-1"),
            long(9_007_199_254_740_992, "secret-2"),
        ] });
        let out = saved_after(&stored, |page| {
            list(&mut page["servers"]).remove(1);
            page["servers"][0]["id"] = json!(9_007_199_254_740_992_u64);
        });
        assert_eq!(out.unwrap_err(), "servers #1 db_pass");
    }

    #[test]
    fn origins_are_normalized() {
        assert_eq!(
            normalize_origin("https://A.Example.com"),
            Some("https://a.example.com".into())
        );
        assert_eq!(
            normalize_origin("https://a.example.com:443/"),
            Some("https://a.example.com".into())
        );
        assert_eq!(
            normalize_origin("http://127.0.0.1:6801"),
            Some("http://127.0.0.1:6801".into())
        );
        assert_eq!(normalize_origin("http://h:80"), Some("http://h".into()));
        assert_eq!(normalize_origin("wss://h:443"), Some("https://h".into()));
        assert_eq!(
            normalize_origin("http://[::1]:8080"),
            Some("http://[::1]:8080".into())
        );
        assert_eq!(
            normalize_origin("http://[::1]"),
            Some("http://[::1]".into())
        );
        for bad in [
            "null",
            "",
            "file:///x",
            "https://",
            "https://h:99999",
            "https://u@h",
        ] {
            assert_eq!(normalize_origin(bad), None, "{bad}");
        }
    }

    fn headers(pairs: &[(&str, &str)]) -> axum::http::HeaderMap {
        let mut h = axum::http::HeaderMap::new();
        for (k, v) in pairs {
            h.append(
                axum::http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
                v.parse().unwrap(),
            );
        }
        h
    }

    #[test]
    fn origin_check_behind_cowork_nginx() {
        // cowork nginx: `Host $cowork_host:443`, `X-Forwarded-Proto https`.
        let nginx = [
            ("host", "alice.example.com:443"),
            ("x-forwarded-proto", "https"),
        ];
        let with = |origin: &str| {
            let mut h = nginx.to_vec();
            h.push(("origin", origin));
            origin_allowed(&headers(&h), &[])
        };
        assert!(with("https://alice.example.com").is_ok());
        assert!(with("https://ALICE.example.com:443").is_ok());
        assert!(
            with("https://bob.example.com").is_err(),
            "sibling subdomain"
        );
        assert!(with("https://portal.example.com").is_err());
        assert!(with("http://alice.example.com").is_err(), "scheme differs");
        assert!(with("null").is_err());
        // `proxy_set_header Host $host; X-Forwarded-Proto $scheme`.
        let h = headers(&[
            ("host", "alice.example.com"),
            ("x-forwarded-proto", "https"),
            ("origin", "https://alice.example.com"),
        ]);
        assert!(origin_allowed(&h, &[]).is_ok());
        // X-Forwarded-Host (another proxy in front).
        let h = headers(&[
            ("host", "127.0.0.1:6801"),
            ("x-forwarded-host", "alice.example.com"),
            ("x-forwarded-proto", "https"),
            ("origin", "https://alice.example.com"),
        ]);
        assert!(origin_allowed(&h, &[]).is_ok());
        // Direct (ssh tunnel) access: plain http, own host:port.
        let h = headers(&[
            ("host", "127.0.0.1:6801"),
            ("origin", "http://127.0.0.1:6801"),
        ]);
        assert!(origin_allowed(&h, &[]).is_ok());
        // CODEG_PUBLIC_ORIGIN adds origins (e.g. a public port nginx does not pass on).
        let h = headers(&[
            ("host", "alice.example.com:443"),
            ("x-forwarded-proto", "https"),
            ("origin", "https://alice.example.com:8443"),
        ]);
        assert!(origin_allowed(&h, &[]).is_err());
        assert!(origin_allowed(&h, &["https://alice.example.com:8443".into()]).is_ok());
        // No Origin (curl, cowork-root on 127.0.0.1): allowed, unless the
        // browser says it is a cross-site / same-site request.
        assert!(origin_allowed(&headers(&[("host", "127.0.0.1:6801")]), &[]).is_ok());
        assert!(origin_allowed(&headers(&[("sec-fetch-site", "same-origin")]), &[]).is_ok());
        assert!(origin_allowed(&headers(&[("sec-fetch-site", "same-site")]), &[]).is_err());
        assert!(origin_allowed(&headers(&[("sec-fetch-site", "cross-site")]), &[]).is_err());
        assert!(guarded_path("/api/health") && guarded_path("/ws/events") && guarded_path("/api"));
        assert!(!guarded_path("/") && !guarded_path("/apikeys") && !guarded_path("/login"));
    }

    #[test]
    fn public_origin_setting_is_normalized() {
        let s = resolve_settings(
            &env_of(&[(
                "COWORK_PUBLIC_ORIGIN",
                "https://A.example.com:443, bogus ,http://b:8080",
            )]),
            Path::new("/"),
        );
        assert_eq!(
            s.public_origins,
            vec!["https://a.example.com", "http://b:8080"]
        );
    }

    #[test]
    fn portal_mode_turns_the_port_bridge_off_by_default() {
        let get = |pairs: &[(&str, &str)], portal| portal_env_defaults(&env_of(pairs), portal);
        assert_eq!(
            get(&[], true),
            vec![("CODEG_BRIDGE_PORTS".into(), "off".into())]
        );
        assert!(get(&[], false).is_empty());
        assert!(get(&[("CODEG_BRIDGE_PORTS", "3081-3090")], true).is_empty());
        assert!(get(&[("CODEG_BRIDGE_PORTS", "")], true).is_empty());
        assert!(get(&[("CODEG_BRIDGE_HOST_PATTERN", "*.dev.x")], true).is_empty());
    }

    #[cfg(unix)]
    fn made_up_secrets() -> HandoffSecrets {
        HandoffSecrets {
            token: Some("tok-made-up-for-handoff".into()),
            token_source: TokenSource::File,
            secrets_stripped: true,
            telemetry_env: BTreeMap::from([
                (
                    "CODEG_TELEMETRY_ENV".to_string(),
                    "staging-made-up".to_string(),
                ),
                ("CODEG_TELEMETRY".to_string(), "off".to_string()),
            ]),
        }
    }

    #[cfg(unix)]
    fn fd_is_open(fd: std::os::fd::RawFd) -> bool {
        // SAFETY: F_GETFD 只查不改。
        unsafe { libc::fcntl(fd, libc::F_GETFD) != -1 }
    }

    /// `fd` 现在指着哪个文件（设备号、inode 号），没开着是 `None`。
    ///
    /// 查「关了没有」要看这个号还是不是原来那个文件：别的线程上的测试也在开文件，号一关掉
    /// 就可能马上被重用，只看「这个号开着没有」会看错。
    #[cfg(unix)]
    fn fd_file(fd: std::os::fd::RawFd) -> Option<(libc::dev_t, libc::ino_t)> {
        // SAFETY: fstat 只往这块栈上的内存里写；fd 不开着时返回 -1。
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };
        let open = unsafe { libc::fstat(fd, &mut stat) } == 0;
        open.then_some((stat.st_dev, stat.st_ino))
    }

    /// 交接（#1982 第 8 行）：令牌、来源、遥测配置经一根管道原样交过去；读的一方读完就关；
    /// 管道读端带 close-on-exec（只有交接编排列进清单时才带过 `execve`）。
    #[cfg(unix)]
    #[test]
    fn handoff_secrets_go_through_a_pipe_and_the_reader_closes_it() {
        use std::os::fd::IntoRawFd;
        let secrets = made_up_secrets();
        let read_end = secrets_pipe(&secrets).expect("写进管道");
        // SAFETY: 只查。
        let flags =
            unsafe { libc::fcntl(std::os::fd::AsRawFd::as_raw_fd(&read_end), libc::F_GETFD) };
        assert!(flags & libc::FD_CLOEXEC != 0, "平时不带过 execve");
        let fd = read_end.into_raw_fd();
        let pipe = fd_file(fd).expect("还没读，开着");
        assert_eq!(read_handed_secrets_fd(fd).expect("读回来"), secrets);
        assert_ne!(fd_file(fd), Some(pipe), "读完就关");
        // 调试输出里没有令牌。
        assert!(!format!("{secrets:?}").contains("tok-made-up"));
    }

    /// 环境变量指着的不是管道（普通文件、0～2）：拒绝，不读。
    #[cfg(unix)]
    #[test]
    fn a_handed_secrets_fd_that_is_not_a_pipe_is_refused() {
        use std::os::fd::IntoRawFd;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("not-a-pipe");
        std::fs::write(&path, serde_json::to_vec(&made_up_secrets()).unwrap()).unwrap();
        let fd = std::fs::File::open(&path).unwrap().into_raw_fd();
        assert!(read_handed_secrets_fd(fd).is_err());
        for fd in 0..=2 {
            assert!(read_handed_secrets_fd(fd).is_err());
            assert!(fd_is_open(fd), "0～2 不碰");
        }
    }

    /// 管道里的东西不完整（写的一方中途没了）：拒绝。
    #[cfg(unix)]
    #[test]
    fn a_truncated_handoff_payload_is_refused() {
        use std::io::Write;
        use std::os::fd::IntoRawFd;
        let (reader, mut writer) = std::io::pipe().unwrap();
        writer.write_all(br#"{"token":"tok-made-up","tok"#).unwrap();
        drop(writer);
        let fd = std::os::fd::OwnedFd::from(reader).into_raw_fd();
        let pipe = fd_file(fd).expect("还没读，开着");
        assert!(read_handed_secrets_fd(fd).is_err());
        assert_ne!(fd_file(fd), Some(pipe), "拒绝也要关");
    }

    #[test]
    fn reexec_needs_the_token_to_survive() {
        assert!(reexec_allowed_for(TokenSource::Default, false).is_ok());
        assert!(reexec_allowed_for(TokenSource::File, false).is_err());
        assert!(reexec_allowed_for(TokenSource::File, true).is_err());
        assert!(reexec_allowed_for(TokenSource::Env, false).is_err());
        // The supervisor relaunches with its own env, which still has it.
        assert!(reexec_allowed_for(TokenSource::Env, true).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn project_dirs_must_be_real_dirs_inside_the_root() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("work");
        std::fs::create_dir_all(&root).unwrap();
        let outside = tmp.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
        assert!(
            prepare_project_dir(&root, "link").is_err(),
            "symlink to a dir"
        );
        for hidden in [".git", ".ssh", ".x"] {
            assert!(validate_project_name(hidden).is_err(), "{hidden}");
        }
        // A symlinked root itself is fine (resolved on both sides).
        let alias = tmp.path().join("alias");
        std::os::unix::fs::symlink(&root, &alias).unwrap();
        assert_eq!(prepare_project_dir(&alias, "p").unwrap(), alias.join("p"));
        assert!(root.join("p").is_dir());
    }

    fn names(list: &[&str]) -> BTreeSet<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    fn env_map(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    // 抢先版 7a：控制面的记录里 agents（这一次写的）和 owned（写过的）合起来都归 CoTeam 管
    #[test]
    fn managed_env_names_are_this_time_and_ever_written() {
        let text = r#"{"version":1,
            "agents":{"claude_code":["ANTHROPIC_AUTH_TOKEN","ANTHROPIC_BASE_URL"],"grok":["XAI_API_KEY"]},
            "owned":{"claude_code":["ANTHROPIC_API_KEY","ANTHROPIC_BASE_URL","FOO"]}}"#;
        assert_eq!(
            managed_env_names_from(text, "claude_code").unwrap(),
            names(&[
                "ANTHROPIC_API_KEY",
                "ANTHROPIC_AUTH_TOKEN",
                "ANTHROPIC_BASE_URL",
                "FOO",
            ])
        );
        let grok = managed_env_names_from(text, "grok").unwrap();
        assert_eq!(grok, names(&["XAI_API_KEY"]));
        assert!(managed_env_names_from(text, "gemini").unwrap().is_empty());
        // 老版本的记录只有 agents
        let old = r#"{"version":1,"agents":{"codex":["OPENAI_API_KEY"]}}"#;
        let codex = managed_env_names_from(old, "codex").unwrap();
        assert_eq!(codex, names(&["OPENAI_API_KEY"]));
        // 读不懂的记录不能当成「什么都不归 CoTeam 管」
        for bad in [
            "{坏了",
            "[]",
            r#"{"agents":[]}"#,
            r#"{"owned":{"codex":"OPENAI_API_KEY"}}"#,
            r#"{"agents":{"codex":[1]}}"#,
        ] {
            assert!(managed_env_names_from(bad, "codex").is_err(), "{bad}");
        }
    }

    // 换号前打开的设置页保存：CoTeam 的变量按库里现在的值，旧号才有的去掉，员工自己的照常改
    #[test]
    fn a_stale_page_cannot_write_the_old_account_back() {
        let managed = names(&[
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_BASE_URL",
            "FOO",
        ]);
        let stored = env_map(&[
            ("ANTHROPIC_BASE_URL", "https://b.test"),
            ("ANTHROPIC_AUTH_TOKEN", "sk-b"),
            ("MY_VAR", "mine"),
        ]);
        let mut env = env_map(&[
            ("ANTHROPIC_BASE_URL", "https://a.test"),
            ("ANTHROPIC_API_KEY", REDACTED),
            ("FOO", "1"),
            ("MY_VAR", "changed"),
            ("NEW_VAR", "x"),
        ]);
        keep_managed_env(&mut env, &stored, &managed);
        assert_eq!(
            env,
            env_map(&[
                ("ANTHROPIC_BASE_URL", "https://b.test"),
                ("ANTHROPIC_AUTH_TOKEN", "sk-b"),
                ("MY_VAR", "changed"),
                ("NEW_VAR", "x"),
            ])
        );
        // 员工把 CoTeam 的变量删了也不算数
        let mut env = env_map(&[("MY_VAR", "mine")]);
        keep_managed_env(&mut env, &stored, &managed);
        assert_eq!(env["ANTHROPIC_AUTH_TOKEN"], "sk-b");
        // CoTeam 没写过的 agent：原样
        let mut env = env_map(&[("ANTHROPIC_BASE_URL", "https://a.test")]);
        keep_managed_env(&mut env, &stored, &BTreeSet::new());
        assert_eq!(env["ANTHROPIC_BASE_URL"], "https://a.test");
    }

    // Claude 的 settings.json 是合并写：补丁里去掉 CoTeam 的键，文件里的留着
    #[test]
    fn claude_config_patch_leaves_coteam_keys_on_disk() {
        let managed = names(&["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"]);
        let patch = r#"{"env":{"ANTHROPIC_BASE_URL":"https://a.test","ANTHROPIC_AUTH_TOKEN":null,"MY_VAR":"1","GONE":null},"model":"opus"}"#;
        let stripped = strip_managed_config_env(patch, None, &managed).unwrap();
        let out: serde_json::Value = serde_json::from_str(&stripped).unwrap();
        assert_eq!(
            out,
            serde_json::json!({"env":{"MY_VAR":"1","GONE":null},"model":"opus"})
        );
        // 没有 CoTeam 的键、没有 env、不是 JSON：原样
        for same in [
            r#"{"env":{"MY_VAR":"1"}}"#,
            r#"{"model":"opus"}"#,
            "not json",
        ] {
            let out = strip_managed_config_env(same, None, &managed).unwrap();
            assert_eq!(out, same);
        }
        // "env": null（整块删掉）只删员工自己的键
        let current = r#"{"env":{"ANTHROPIC_BASE_URL":"https://b.test","MY_VAR":"1"}}"#;
        let delete_all = r#"{"env":null}"#;
        let stripped = strip_managed_config_env(delete_all, Some(current), &managed);
        let out: serde_json::Value = serde_json::from_str(&stripped.unwrap()).unwrap();
        assert_eq!(out, serde_json::json!({"env":{"MY_VAR":null}}));
        let bad_env = strip_managed_config_env(r#"{"env":"x"}"#, Some(current), &managed);
        assert!(bad_env.is_err());
    }

    // CoTeam 管着的 agent 不能再绑模型供应商（绑定会改写 env 和 settings.json）；解绑、不带都行
    #[test]
    fn coteam_managed_agents_refuse_a_model_provider_binding() {
        let managed = names(&["OPENAI_API_KEY"]);
        assert!(refuse_managed_binding(Some(Some(3)), &managed).is_err());
        assert!(refuse_managed_binding(Some(None), &managed).is_ok());
        assert!(refuse_managed_binding(None, &managed).is_ok());
        let nothing = BTreeSet::new();
        assert!(refuse_managed_binding(Some(Some(3)), &nothing).is_ok());
    }

    fn toml_str(text: &str, path: &[&str]) -> Option<String> {
        let doc = text.parse::<toml_edit::Document>().unwrap();
        toml_item(&doc, path)
            .and_then(|item| item.as_str())
            .map(str::to_string)
    }

    const CODEX_DISK: &str = "model_provider = \"cowork\"\nmodel = \"gpt-6\"\n\n\
        [model_providers.cowork]\nname = \"Relay\"\nbase_url = \"https://new.example/v1\"\n\
        wire_api = \"responses\"\nrequires_openai_auth = true\n";

    #[test]
    fn codex_toml_keeps_coteam_provider_as_on_disk() {
        // A page loaded before the account switch.
        let stale = "model_provider = \"cowork\"\nmodel = \"gpt-5\"\nsandbox_mode = \"workspace-write\"\n\n\
            [model_providers.cowork]\nname = \"Old\"\nbase_url = \"https://old.example/v1\"\n";
        let kept = keep_coteam_codex_toml(stale, CODEX_DISK).unwrap();
        assert_eq!(toml_str(&kept, &["model"]).as_deref(), Some("gpt-6"));
        assert_eq!(
            toml_str(&kept, &["model_providers", "cowork", "base_url"]).as_deref(),
            Some("https://new.example/v1")
        );
        assert_eq!(
            toml_str(&kept, &["sandbox_mode"]).as_deref(),
            Some("workspace-write")
        );
        // Switched to the subscription, or to codeg's own provider, on the page.
        for edited in [
            "sandbox_mode = \"read-only\"\n",
            "model_provider = \"codeg\"\n\n[model_providers.codeg]\nbase_url = \"https://x.example\"\n",
        ] {
            let kept = keep_coteam_codex_toml(edited, CODEX_DISK).unwrap();
            assert_eq!(toml_str(&kept, &["model_provider"]).as_deref(), Some("cowork"), "{edited}");
            assert_eq!(
                toml_str(&kept, &["model_providers", "cowork", "name"]).as_deref(),
                Some("Relay")
            );
            assert_eq!(toml_str(&kept, &["model"]).as_deref(), Some("gpt-6"));
        }
    }

    #[test]
    fn codex_toml_without_coteam_provider_leaves_the_model_to_the_employee() {
        // CoTeam's account is the official login: no provider of its own on disk.
        let edited = "model_provider = \"cowork\"\nmodel = \"o6\"\n\n[model_providers.cowork]\nname = \"Old\"\n";
        let kept = keep_coteam_codex_toml(edited, "model = \"o5\"\n").unwrap();
        assert_eq!(toml_str(&kept, &["model_provider"]), None);
        let doc = kept.parse::<toml_edit::Document>().unwrap();
        assert!(toml_item(&doc, &["model_providers", "cowork"]).is_none());
        assert_eq!(toml_str(&kept, &["model"]).as_deref(), Some("o6"));
        // Nothing of CoTeam's on either side: the text goes through as it is.
        let plain = "sandbox_mode = \"read-only\"\n";
        assert_eq!(keep_coteam_codex_toml(plain, "").unwrap(), plain);
        assert!(keep_coteam_codex_toml(plain, "model = [").is_err());
        assert!(keep_coteam_codex_toml("model = [", CODEX_DISK).is_err());
    }

    // 门户下 CoTeam 写好了 Codex（model_provider = "cowork"、它的 model），员工以前定制过的
    // 模型列表（codeg 的 sidecar）还在磁盘上。写入都要经过 codeg 发布列表那一步：CoTeam 的
    // model 不能被换成列表的默认模型，员工的列表也要留着。
    const COTEAM_CODEX: &str = "model_provider = \"cowork\"\nmodel = \"coteam-model\"\n\n\
        [model_providers.cowork]\nname = \"Relay\"\nbase_url = \"https://relay.example/v1\"\n\
        wire_api = \"responses\"\nrequires_openai_auth = true\n";
    const OLD_LIST: &str =
        r#"{"customs":[{"slug":"old-default","base":"gpt-5.6-sol"}],"default":"old-default"}"#;

    async fn codex_db() -> crate::db::AppDatabase {
        use crate::db::service::agent_setting_service::{ensure_defaults, AgentDefaultInput};
        use crate::models::agent::AgentType;
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let codex = AgentDefaultInput {
            agent_type: AgentType::Codex,
            registry_id: crate::acp::registry::registry_id_for(AgentType::Codex).to_string(),
            default_sort_order: 0,
        };
        ensure_defaults(&db.conn, &[codex]).await.unwrap();
        db
    }

    /// CODEX_HOME as CoTeam left it, over the employee's old list.
    fn coteam_codex_home() -> crate::acp::codex_catalog_commit::tests::Env {
        use crate::acp::codex_catalog_commit::{tests::AUTH, AUTH_REL, CONFIG_REL};
        let env = crate::acp::codex_catalog_commit::tests::Env::new();
        env.write(CONFIG_REL, COTEAM_CODEX);
        env.write(AUTH_REL, AUTH);
        env.write(crate::acp::codex_model_catalog::SOURCE_REL, OLD_LIST);
        env
    }

    /// CoTeam's `model` and provider as they were; codeg's list published all
    /// the same (`model_catalog_json` and the catalog file); the employee's
    /// list kept.
    fn assert_coteam_codex_kept(env: &crate::acp::codex_catalog_commit::tests::Env) {
        use crate::acp::codex_model_catalog::CATALOG_REL;
        let config = env
            .read(crate::acp::codex_catalog_commit::CONFIG_REL)
            .unwrap();
        assert_eq!(
            toml_str(&config, &["model"]).as_deref(),
            Some("coteam-model"),
            "{config}"
        );
        assert_eq!(
            toml_str(&config, &["model_provider"]).as_deref(),
            Some("cowork"),
            "{config}"
        );
        assert_eq!(
            toml_str(&config, &["model_catalog_json"]).as_deref(),
            Some(CATALOG_REL),
            "{config}"
        );
        assert!(env.read(CATALOG_REL).is_some(), "no {CATALOG_REL}");
        let list = env.read(crate::acp::codex_model_catalog::SOURCE_REL);
        assert_eq!(list.as_deref(), Some(OLD_LIST));
    }

    fn coteam_manages_codex() -> test_portal::Guard {
        test_portal::managing(
            crate::models::agent::AgentType::Codex,
            &["OPENAI_API_KEY", "OPENAI_BASE_URL"],
        )
    }

    /// The settings page saved: `text` as the server takes it, from a page
    /// that loaded `loaded`; its model list (read-only there) comes back as
    /// it was.
    fn page_save(text: String, loaded: String) -> crate::commands::codex_catalog::CodexUserChange {
        use crate::acp::codex_catalog_commit::{tests::AUTH, FetchPolicy};
        crate::commands::codex_catalog::CodexUserChange {
            return_to_official: false,
            panel_intent: Some(OLD_LIST.to_string()),
            toml_base: Some(text),
            toml_baseline: Some(loaded),
            sandbox: None,
            auth_text: Some(AUTH.to_string()),
            fetch: FetchPolicy::IfNeeded,
            retired_keys: Vec::new(),
            provider_table: None,
        }
    }

    // 设置页保存（列表只读，原样发回）：服务端先 keep_coteam_codex_toml，再交给 codeg 提交
    #[tokio::test]
    async fn behind_the_portal_a_codex_save_keeps_coteams_model() {
        use crate::acp::codex_catalog_commit::CONFIG_REL;
        use crate::commands::codex_catalog::commit_user_change_at;
        let _portal = coteam_manages_codex();
        let env = coteam_codex_home();
        let db = codex_db().await;
        let loaded = env.read(CONFIG_REL).unwrap();
        let text = keep_coteam_codex_toml(&loaded, &loaded).unwrap();
        let change = page_save(text, loaded);
        commit_user_change_at(&db, &env.home(), &env.cache, &change)
            .await
            .unwrap();
        assert_coteam_codex_kept(&env);
    }

    // 不带列表的写入（偏好、「立即刷新」）拿磁盘上的 sidecar 当列表：把提交的列表丢掉也挡不住
    #[tokio::test]
    async fn behind_the_portal_a_codex_reapply_keeps_coteams_model() {
        use crate::acp::codex_catalog_commit::FetchPolicy;
        use crate::commands::codex_catalog::{commit_user_change_at, CodexUserChange};
        let _portal = coteam_manages_codex();
        let env = coteam_codex_home();
        let db = codex_db().await;
        let change = CodexUserChange::reapply(FetchPolicy::IfNeeded);
        commit_user_change_at(&db, &env.home(), &env.cache, &change)
            .await
            .unwrap();
        assert_coteam_codex_kept(&env);
    }

    // 页面加载以后 CoTeam 换了号（model 变了）再保存：服务端把 model 改回磁盘上的值，
    // codeg 不能拿它和加载时的比，当成手改了它而拒绝
    #[tokio::test]
    async fn behind_the_portal_a_codex_save_after_coteam_changed_the_model_goes_through() {
        use crate::acp::codex_catalog_commit::CONFIG_REL;
        use crate::commands::codex_catalog::commit_user_change_at;
        let _portal = coteam_manages_codex();
        let env = coteam_codex_home();
        let db = codex_db().await;
        let loaded = COTEAM_CODEX.replace("coteam-model", "coteam-before");
        let disk = env.read(CONFIG_REL).unwrap();
        let text = keep_coteam_codex_toml(&loaded, &disk).unwrap();
        let change = page_save(text, loaded);
        commit_user_change_at(&db, &env.home(), &env.cache, &change)
            .await
            .unwrap();
        assert_coteam_codex_kept(&env);
    }

    // 门户外，或者用的是员工自己的 provider：codeg 发布列表照旧把根 model 设成列表的默认模型
    #[tokio::test]
    async fn a_codex_list_still_sets_the_model_when_coteam_does_not_own_it() {
        use crate::acp::codex_catalog_commit::CONFIG_REL;
        use crate::commands::codex_catalog::commit_user_change_at;
        let own = "model_provider = \"codeg\"\nmodel = \"mine\"\n\n\
            [model_providers.codeg]\nbase_url = \"https://own.example/v1\"\n";
        for (portal, config) in [(false, COTEAM_CODEX), (true, own)] {
            let _portal = portal.then(coteam_manages_codex);
            let env = coteam_codex_home();
            env.write(CONFIG_REL, config);
            let db = codex_db().await;
            let text = keep_coteam_codex_toml(config, config).unwrap();
            let change = page_save(text, config.to_string());
            commit_user_change_at(&db, &env.home(), &env.cache, &change)
                .await
                .unwrap();
            let written = env.read(CONFIG_REL).unwrap();
            assert_eq!(
                toml_str(&written, &["model"]).as_deref(),
                Some("old-default"),
                "{written}"
            );
        }
    }

    // 预览和提交用同一个条件：不再说保存时会改根 model
    #[tokio::test]
    async fn behind_the_portal_the_codex_preview_leaves_coteams_model() {
        use crate::acp::codex_catalog_commit::tests::AUTH;
        use crate::commands::codex_catalog::{plan_preview_at, CodexPlanPreviewParams};
        let _portal = coteam_manages_codex();
        let env = coteam_codex_home();
        let params = CodexPlanPreviewParams {
            config_toml: COTEAM_CODEX.to_string(),
            auth_json: Some(AUTH.to_string()),
            model_list: Some(OLD_LIST.to_string()),
        };
        let preview = plan_preview_at(&env.home(), &env.cache, &params)
            .await
            .unwrap();
        assert!(preview.manages_catalog);
        assert_eq!(preview.default_model, None);
        let model = toml_str(&preview.final_toml, &["model"]);
        assert_eq!(
            model.as_deref(),
            Some("coteam-model"),
            "{}",
            preview.final_toml
        );
        let reference = toml_str(&preview.final_toml, &["model_catalog_json"]);
        assert_eq!(
            reference.as_deref(),
            Some(crate::acp::codex_model_catalog::CATALOG_REL),
            "{}",
            preview.final_toml
        );
    }

    // 门户内，但 CoTeam 不管 Codex（名单是空的），provider 却是 cowork：model 照旧由 codeg 的列表来定
    #[tokio::test]
    async fn behind_the_portal_an_unmanaged_codex_still_takes_the_lists_model() {
        use crate::acp::codex_catalog_commit::CONFIG_REL;
        use crate::commands::codex_catalog::commit_user_change_at;
        let _portal = test_portal::managing(crate::models::agent::AgentType::Codex, &[]);
        let env = coteam_codex_home();
        let db = codex_db().await;
        // CoTeam 不管 Codex 时，服务端不改提交上来的文本
        let loaded = env.read(CONFIG_REL).unwrap();
        let change = page_save(loaded.clone(), loaded);
        commit_user_change_at(&db, &env.home(), &env.cache, &change)
            .await
            .unwrap();
        let written = env.read(CONFIG_REL).unwrap();
        assert_eq!(
            toml_str(&written, &["model"]).as_deref(),
            Some("old-default"),
            "{written}"
        );
    }

    // codeg-env.json 读不出来：后台刷新不能因此失败（不然 Codex 起不来），也不写根 model
    #[tokio::test]
    async fn a_broken_coteam_record_neither_fails_a_codex_refresh_nor_sets_the_model() {
        use crate::acp::codex_catalog_commit::{FetchPolicy, Origin, CONFIG_REL};
        use crate::acp::codex_catalog_refresh::{refresh_published, RefreshOutcome};
        let _portal = test_portal::broken_record();
        let env = coteam_codex_home();
        // codeg 以前发布过这份列表，CoTeam 改写 config.toml 时留着它的引用
        let reference = "model_catalog_json = \"codeg-model-catalog.json\"\n";
        env.write(CONFIG_REL, &(reference.to_string() + COTEAM_CODEX));
        let report = refresh_published(
            &env.home(),
            Origin::Background,
            FetchPolicy::Never,
            &env.cache,
        )
        .await
        .unwrap();
        assert!(
            matches!(report.outcome, RefreshOutcome::Published(_)),
            "{:?}",
            report.outcome
        );
        assert_coteam_codex_kept(&env);
    }

    #[test]
    fn codex_auth_keeps_coteam_key_and_the_login_tokens() {
        let disk = r#"{"OPENAI_API_KEY": "sk-new", "auth_mode": "apikey"}"#;
        let edited =
            r#"{"OPENAI_API_KEY": "sk-old", "auth_mode": "chatgpt", "tokens": {"id": "t"}}"#;
        let kept: serde_json::Value =
            serde_json::from_str(&keep_coteam_codex_auth(edited, disk).unwrap()).unwrap();
        assert_eq!(kept["OPENAI_API_KEY"], "sk-new");
        assert_eq!(kept["auth_mode"], "apikey");
        assert_eq!(kept["tokens"]["id"], "t");
        // No file on disk: no key of CoTeam's either.
        let kept: serde_json::Value =
            serde_json::from_str(&keep_coteam_codex_auth(edited, "").unwrap()).unwrap();
        assert!(kept.get("OPENAI_API_KEY").is_none());
        assert!(kept.get("auth_mode").is_none());
        assert!(keep_coteam_codex_auth("[]", disk).is_err());
        assert!(keep_coteam_codex_auth(edited, "{").is_err());
    }

    const GROK_DISK: &str = "[endpoints]\nmodels_base_url = \"https://new.example/v1\"\n\n\
        [auth]\npreferred_method = \"api_key\"\n\n\
        [model.\"grok-4.5\"]\nmodel = \"grok-4.5\"\nname = \"Grok 4.5\"\nenv_key = \"XAI_API_KEY\"\n\
        api_backend = \"responses\"\ncontext_window = 500000\n\n\
        [models]\ndefault = \"grok-4.5\"\n";

    #[test]
    fn grok_toml_keeps_coteam_parts_as_on_disk() {
        // A stale page: the old endpoint and model, plus the employee's own settings.
        let stale = "[endpoints]\nmodels_base_url = \"https://old.example/v1\"\n\n\
            [ui]\npermission_mode = \"auto\"\n\n\
            [model.\"grok-4.3\"]\nmodel = \"grok-4.3\"\nname = \"Grok 4.3\"\nenv_key = \"XAI_API_KEY\"\n\n\
            [model.\"grok-4.5\"]\nmodel = \"grok-4.5\"\nname = \"Renamed\"\nenv_key = \"XAI_API_KEY\"\n\
            base_url = \"https://elsewhere.example\"\nreasoning_efforts = [\"low\", \"high\"]\n\n\
            [models]\ndefault = \"grok-4.3\"\ndefault_reasoning_effort = \"high\"\n";
        let kept = keep_coteam_grok_toml(stale, GROK_DISK).unwrap();
        let at = |path: &[&str]| toml_str(&kept, path);
        assert_eq!(
            at(&["endpoints", "models_base_url"]).as_deref(),
            Some("https://new.example/v1")
        );
        assert_eq!(
            at(&["auth", "preferred_method"]).as_deref(),
            Some("api_key")
        );
        assert_eq!(at(&["models", "default"]).as_deref(), Some("grok-4.5"));
        assert_eq!(
            at(&["models", "default_reasoning_effort"]).as_deref(),
            Some("high")
        );
        assert_eq!(at(&["ui", "permission_mode"]).as_deref(), Some("auto"));
        assert_eq!(
            at(&["model", "grok-4.5", "name"]).as_deref(),
            Some("Grok 4.5")
        );
        assert_eq!(
            at(&["model", "grok-4.5", "api_backend"]).as_deref(),
            Some("responses")
        );
        assert_eq!(at(&["model", "grok-4.5", "base_url"]), None);
        let doc = kept.parse::<toml_edit::Document>().unwrap();
        // The employee's own key in CoTeam's table stays; CoTeam's old model goes.
        assert!(toml_item(&doc, &["model", "grok-4.5", "reasoning_efforts"]).is_some());
        assert!(toml_item(&doc, &["model", "grok-4.3"]).is_none());
    }

    #[test]
    fn grok_toml_raw_edit_cannot_drop_coteam_tables() {
        let kept = keep_coteam_grok_toml("[ui]\npermission_mode = \"ask\"\n", GROK_DISK).unwrap();
        assert_eq!(
            toml_str(&kept, &["model", "grok-4.5", "env_key"]).as_deref(),
            Some("XAI_API_KEY")
        );
        assert_eq!(
            toml_str(&kept, &["models", "default"]).as_deref(),
            Some("grok-4.5")
        );
        assert_eq!(
            toml_str(&kept, &["ui", "permission_mode"]).as_deref(),
            Some("ask")
        );
        // Nothing of CoTeam's on disk (its official login): the page's own block
        // and default go through as they are.
        let own =
            "[model.mine]\nmodel = \"mine\"\napi_key = \"k\"\n\n[models]\ndefault = \"mine\"\n";
        assert_eq!(keep_coteam_grok_toml(own, "").unwrap(), own);
        assert!(keep_coteam_grok_toml(own, "[models").is_err());
    }

    #[test]
    fn grok_structured_write_keeps_coteam_model() {
        // Switched to api_key / subscription on the page: no id, other endpoint.
        let mut structured = crate::acp::types::GrokStructuredConfig {
            custom_base_url: Some("https://elsewhere.example".into()),
            custom_api_backend: Some("chat".into()),
            custom_context_window: Some(1234),
            ..Default::default()
        };
        pin_coteam_grok_model(&mut structured, GROK_DISK).unwrap();
        assert_eq!(structured.custom_model_id.as_deref(), Some("grok-4.5"));
        assert_eq!(structured.custom_base_url, None);
        assert_eq!(structured.custom_api_key, None);
        assert_eq!(structured.custom_api_backend.as_deref(), Some("responses"));
        assert_eq!(structured.custom_context_window, Some(1234));
        // The page's own block, or nothing on disk: untouched.
        for disk in [
            "",
            "[model.mine]\nmodel = \"mine\"\napi_key = \"k\"\n\n[models]\ndefault = \"mine\"\n",
        ] {
            let mut own = crate::acp::types::GrokStructuredConfig::default();
            pin_coteam_grok_model(&mut own, disk).unwrap();
            assert_eq!(own.custom_model_id, None, "{disk}");
        }
        assert!(pin_coteam_grok_model(&mut structured, "[models").is_err());
    }
}
