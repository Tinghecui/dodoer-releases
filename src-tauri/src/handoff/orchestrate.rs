//! 交接编排（#1982 第 6 行）：`POST /api/handoff` 背后的整个流程。
//!
//! 1. 预检：用将要换上去的程序跑 `--handoff-check`（一份没有连接的清单），不过就报错，
//!    什么都不动；
//! 2. 关上发消息的闸门（`prompt_gate`）：之后新发来的消息排着等，不报错、不丢；
//! 3. 等在跑的回合自己结束，最多 `deadline`；到点还在跑的照停机的做法先标被打断、再取消，
//!    记进名单（等人回答的权限请求、提问、计划审批所在的回合按在跑算）；
//! 4. 一条一条交出连接（回合之间，`ConnectionManager::prepare_handoff`）；
//! 5. 写兜底用的 `restart-resume.json`（名单和有后台任务的对话）、`restart-intent.json`
//!    （`reason` 是 `handoff`），写交接清单，再用新程序预检一遍这份真的清单；
//! 6. 交不出的连接照今天停机的做法断开，关终端，库停写落盘；
//! 7. 排着的消息回「没送达」（`TurnInProgress`，网页放回排队区），`execve`。
//!
//! 第 5 步（含）以前任何一步失败、或者 `execve` 本身失败：交出的连接接着跑（读端叫醒、
//! 写端放开），闸门打开、重新接消息，写过的文件改回原样，入口返回错误。第 6 步做过的
//! （断开交不出的连接、关终端）退不回去。
//!
//! 被取消、交出去的回合换上来以后由原来那个 agent 进程接着做，是启动认领（第 7 行）的事。

use std::path::{Path, PathBuf};
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;

use super::{manifest_path, HandoffManifest, ManifestConnection};
use crate::acp::connection_handoff::HandoffTicket;
use crate::acp::error::AcpError;
use crate::acp::manager::HandoffCandidate;
use crate::acp::prompt_gate::PromptGate;
use crate::restart_resume::{INTENT_FILE, RESUME_FILE};

/// `deadline_secs` 不给时等在跑的回合多久（用户定的 10 分钟）。
pub const DEFAULT_DEADLINE: Duration = Duration::from_secs(600);
/// 到点取消以后等 agent 应答取消多久（和停机一样）。
pub const CANCEL_GRACE: Duration = Duration::from_secs(5);
/// 预检的清单写在数据目录里这个名字下，跑完就删。
pub const PREFLIGHT_FILE: &str = ".handoff-preflight.json";
/// 兜底意图的 `reason`。
pub const INTENT_REASON: &str = "handoff";
/// 等回合结束时多久看一次。
const POLL: Duration = Duration::from_millis(200);
/// 排着的消息回了「没送达」以后、`execve` 之前等多久，让这些应答写回客户端。
const BOUNCE_GRACE: Duration = Duration::from_millis(300);
/// 关闸门时等已经在发的消息走完最多多久。正常是一眨眼的事；等不到（比如卡在一条满了的
/// 命令队列上）就放弃这次交接、闸门重新打开，不让整个服务的新消息一直排着。
pub const GATE_CLOSE_WAIT: Duration = Duration::from_secs(30);

/// 交接没做成。成功时不返回（进程已经换掉了）。
#[derive(Debug, thiserror::Error)]
pub enum HandoffError {
    #[error("handoff is not supported here: {0}")]
    NotSupported(String),
    #[error("a handoff is already in progress")]
    AlreadyRunning,
    #[error("handoff preflight failed: {0}")]
    Preflight(String),
    #[error("handoff failed: {0}")]
    Failed(String),
}

/// 交接用到的 daemon 的东西。真的实现是 [`ServerHost`]，测试里用假的。
#[async_trait]
pub trait HandoffHost: Send + Sync {
    fn data_dir(&self) -> &Path;
    fn prompt_gate(&self) -> &PromptGate;
    /// 每条连接：在不在跑、绑的对话、临时目录名。
    async fn connections(&self) -> Vec<HandoffCandidate>;
    /// 照停机的做法把还在跑的回合标成被打断，返回这些对话。
    async fn interrupt_running_turns(&self) -> Vec<i32>;
    async fn cancel_turn(&self, connection_id: &str);
    async fn conversations_with_background_work(&self) -> Vec<i32>;
    /// 交出一条连接，见 `ConnectionManager::prepare_handoff`。
    async fn hand_over(&self, connection_id: &str) -> Result<HandoffTicket, AcpError>;
    /// 照今天停机的做法断开（杀 agent 的进程树）。
    async fn disconnect(&self, connection_id: &str);
    async fn close_terminals(&self);
    /// 库停写、落盘。拿着返回值期间别的地方写不了库；丢掉就放开（`execve` 失败时）。
    async fn hold_database(&self) -> Result<Box<dyn Send>, String>;
    /// daemon 听的接来的 socket（`web::listen_fd`，#2765）：交接时带过去、记进清单。
    /// 自己 bind 的没有（换上来的程序自己 bind）。
    fn listener_fd(&self) -> Option<i32> {
        None
    }
    /// 换程序之前停止 accept、`execve` 失败时恢复（#2765）：没 accept 的连接留在 socket 的
    /// 队列里给换上来的程序，已经 accept 的在 [`BOUNCE_GRACE`] 里回完。
    fn pause_accepting(&self, _paused: bool) {}
}

/// 换上去的那个程序。
#[async_trait]
pub trait Replacement: Send + Sync {
    fn target(&self) -> &Path;
    /// 用它跑 `--handoff-check <清单>`。
    async fn check(&self, manifest: &Path) -> Result<(), String>;
    /// 原地换成它，只带 `keep` 里的 fd。成功不返回；返回的是错误。
    fn exec(&self, keep: &[i32]) -> std::io::Error;
}

/// 在跑的连接。
async fn running(host: &dyn HandoffHost) -> Vec<HandoffCandidate> {
    host.connections()
        .await
        .into_iter()
        .filter(|c| c.running)
        .collect()
}

/// 等到没有在跑的连接，最多等到 `until`；返回到点还在跑的。
async fn wait_until_idle(
    host: &dyn HandoffHost,
    until: tokio::time::Instant,
) -> Vec<HandoffCandidate> {
    loop {
        let running = running(host).await;
        if running.is_empty() || tokio::time::Instant::now() >= until {
            return running;
        }
        tokio::time::sleep(POLL).await;
    }
}

/// 一个文件改之前的样子，回滚时放回去。
struct FileBackup {
    path: PathBuf,
    previous: Option<Vec<u8>>,
}

impl FileBackup {
    fn take(path: PathBuf) -> Self {
        let previous = std::fs::read(&path).ok();
        Self { path, previous }
    }

    fn restore(self) {
        let result = match &self.previous {
            Some(bytes) => std::fs::write(&self.path, bytes),
            None => match std::fs::remove_file(&self.path) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                other => other,
            },
        };
        if let Err(e) = result {
            tracing::warn!("[handoff] restoring {}: {e}", self.path.display());
        }
    }
}

/// 写意图文件：先写临时文件再改名。
fn write_intent(data_dir: &Path, intent: &serde_json::Value) -> std::io::Result<()> {
    let body = serde_json::to_vec_pretty(intent).map_err(std::io::Error::other)?;
    let tmp = data_dir.join(format!("{INTENT_FILE}.tmp"));
    std::fs::write(&tmp, body)?;
    std::fs::rename(&tmp, data_dir.join(INTENT_FILE))
}

/// 兜底用的意图：`reason` 是 `handoff`，新程序起不来、被重启时照计划内重启接上。
pub fn handoff_intent(now: chrono::DateTime<Utc>) -> serde_json::Value {
    serde_json::json!({
        "reason": INTENT_REASON,
        "requested_at": now,
        "from": env!("CARGO_PKG_VERSION"),
        "resume": true,
    })
}

/// 走一遍交接，见模块说明。成功时进程已经换掉，不返回；返回的是没做成的原因。
pub async fn hand_off(
    host: &dyn HandoffHost,
    replacement: &dyn Replacement,
    deadline: Duration,
) -> HandoffError {
    if host.prompt_gate().is_closed() {
        return HandoffError::AlreadyRunning;
    }
    let data_dir = host.data_dir().to_path_buf();
    let pid = std::process::id();

    // 1. 预检：新程序认不认这个程序写的清单。不过就什么都不动。
    let probe = data_dir.join(PREFLIGHT_FILE);
    // 带监听 socket 时清单是版本 3：不认的老程序在这里就拒绝，什么都没动。
    let listener_fd = host.listener_fd();
    let preflight = HandoffManifest::new(pid, Vec::new()).with_listener(listener_fd);
    let checked = match super::write(&probe, &preflight) {
        Ok(()) => replacement.check(&probe).await,
        Err(e) => Err(format!("writing {}: {e}", probe.display())),
    };
    let _ = std::fs::remove_file(&probe);
    if let Err(e) = checked {
        tracing::warn!(
            "[handoff] preflight with {} failed: {e}",
            replacement.target().display()
        );
        return HandoffError::Preflight(e);
    }

    // 2. 关闸门：之后新发来的消息排着等。丢掉 `gate` 就重新打开。
    //    已经在发的消息要走完；到点还没走完就放弃（丢掉没关完的 future 时闸门重新打开）。
    let gate = match tokio::time::timeout(GATE_CLOSE_WAIT, host.prompt_gate().close()).await {
        Ok(Ok(gate)) => gate,
        Ok(Err(_)) => return HandoffError::AlreadyRunning,
        Err(_) => {
            tracing::warn!(
                "[handoff] prompts already being sent did not finish within {}s; giving up",
                GATE_CLOSE_WAIT.as_secs()
            );
            return HandoffError::Failed(format!(
                "prompts already being sent did not finish within {}s",
                GATE_CLOSE_WAIT.as_secs()
            ));
        }
    };
    tracing::info!(
        "[handoff] started: target {}, waiting up to {}s for running turns",
        replacement.target().display(),
        deadline.as_secs()
    );

    // 3. 等在跑的回合；到点还在跑的先标被打断、再取消。
    let still_running = wait_until_idle(host, tokio::time::Instant::now() + deadline).await;
    let mut interrupted: Vec<i32> = Vec::new();
    let mut interrupted_connections: Vec<String> = Vec::new();
    if !still_running.is_empty() {
        interrupted = host.interrupt_running_turns().await;
        for c in &still_running {
            interrupted_connections.push(c.id.clone());
            interrupted.extend(c.conversation_id);
            host.cancel_turn(&c.id).await;
        }
        interrupted.sort_unstable();
        interrupted.dedup();
        let left = wait_until_idle(host, tokio::time::Instant::now() + CANCEL_GRACE).await;
        tracing::info!(
            "[handoff] cancelled {} running turn(s) at the deadline ({} still running after the grace)",
            still_running.len(),
            left.len()
        );
    }
    let background = host.conversations_with_background_work().await;

    // 4. 一条一条交出。
    let mut handed: Vec<(HandoffCandidate, HandoffTicket)> = Vec::new();
    let mut failed: Vec<HandoffCandidate> = Vec::new();
    for candidate in host.connections().await {
        match host.hand_over(&candidate.id).await {
            Ok(ticket) => handed.push((candidate, ticket)),
            // 这一会儿自己断开了：没东西可交。
            Err(AcpError::ConnectionNotFound(_)) => {}
            Err(e) => {
                tracing::warn!(
                    "[handoff] connection {} cannot be handed over, it will be disconnected: {e}",
                    candidate.id
                );
                failed.push(candidate);
            }
        }
    }

    // 5. 兜底文件和清单。改之前先记下原样，回滚时放回去。
    let backups = vec![
        FileBackup::take(data_dir.join(INTENT_FILE)),
        FileBackup::take(data_dir.join(RESUME_FILE)),
        FileBackup::take(manifest_path(&data_dir)),
    ];
    let rollback = |backups: Vec<FileBackup>| {
        for backup in backups {
            backup.restore();
        }
    };
    let now = Utc::now();
    let intent = handoff_intent(now);
    // 写 `restart-resume.json`（顺带删掉原来的意图），再写这次的意图。
    crate::restart_resume::record_for_restart(
        &data_dir,
        Some(intent.clone()),
        interrupted.clone(),
        background,
        now,
    );
    if let Err(e) = write_intent(&data_dir, &intent) {
        rollback(backups);
        return HandoffError::Failed(format!("writing {INTENT_FILE}: {e}"));
    }
    let entries: Vec<ManifestConnection> = handed
        .iter()
        .map(|(candidate, ticket)| {
            let was_interrupted = interrupted_connections.contains(&candidate.id)
                || candidate
                    .conversation_id
                    .is_some_and(|id| interrupted.contains(&id));
            ManifestConnection::from_handed_over(
                &ticket.connection,
                was_interrupted,
                candidate.scratch_dir.clone(),
            )
        })
        .collect();
    let keep: Vec<i32> = entries
        .iter()
        .flat_map(|e| [e.stdin_fd, e.stdout_fd, e.stderr_fd])
        .chain(listener_fd)
        .collect();
    let manifest = HandoffManifest::new(pid, entries).with_listener(listener_fd);
    let manifest_file = manifest_path(&data_dir);
    if let Err(e) = super::write(&manifest_file, &manifest) {
        rollback(backups);
        return HandoffError::Failed(format!("writing the handoff manifest: {e}"));
    }
    if let Err(e) = replacement.check(&manifest_file).await {
        rollback(backups);
        return HandoffError::Preflight(e);
    }

    // 6. 交不出的连接照今天停机的做法断开；终端关掉；库停写落盘。
    for candidate in &failed {
        host.disconnect(&candidate.id).await;
    }
    host.close_terminals().await;
    let database = match host.hold_database().await {
        Ok(hold) => hold,
        Err(e) => {
            rollback(backups);
            return HandoffError::Failed(format!("quiescing the database: {e}"));
        }
    };

    // 7. 不再 accept 新连接；排着的消息回「没送达」，等应答写回去，换程序。
    host.pause_accepting(true);
    gate.commit();
    tokio::time::sleep(BOUNCE_GRACE).await;
    tracing::info!(
        "[handoff] {} connection(s) in the manifest ({} interrupted, {} disconnected); exec {}",
        manifest.connections.len(),
        manifest
            .connections
            .iter()
            .filter(|c| c.interrupted)
            .count(),
        failed.len(),
        replacement.target().display()
    );
    let err = replacement.exec(&keep);

    // `execve` 失败：全部退回去。
    host.pause_accepting(false);
    drop(database);
    rollback(backups);
    drop(handed);
    drop(gate);
    HandoffError::Failed(format!("execve {}: {err}", replacement.target().display()))
}

// ---- 真的实现 ----

/// daemon 本身。
pub struct ServerHost {
    pub state: std::sync::Arc<crate::app_state::AppState>,
}

#[async_trait]
impl HandoffHost for ServerHost {
    fn data_dir(&self) -> &Path {
        &self.state.data_dir
    }

    fn prompt_gate(&self) -> &PromptGate {
        self.state.connection_manager.prompt_gate()
    }

    async fn connections(&self) -> Vec<HandoffCandidate> {
        self.state.connection_manager.handoff_candidates().await
    }

    async fn interrupt_running_turns(&self) -> Vec<i32> {
        crate::commands::conversations::interrupt_running_turns_core(
            &self.state.db.conn,
            &self.state.connection_manager,
        )
        .await
    }

    async fn cancel_turn(&self, connection_id: &str) {
        if let Err(e) = self
            .state
            .connection_manager
            .cancel(&self.state.db.conn, connection_id)
            .await
        {
            tracing::warn!("[handoff] cancel {connection_id}: {e}");
        }
    }

    async fn conversations_with_background_work(&self) -> Vec<i32> {
        self.state
            .connection_manager
            .conversations_with_background_work()
            .await
    }

    async fn hand_over(&self, connection_id: &str) -> Result<HandoffTicket, AcpError> {
        self.state
            .connection_manager
            .prepare_handoff(connection_id)
            .await
    }

    async fn disconnect(&self, connection_id: &str) {
        if let Err(e) = self
            .state
            .connection_manager
            .disconnect(connection_id)
            .await
        {
            tracing::warn!("[handoff] disconnect {connection_id}: {e}");
        }
    }

    async fn close_terminals(&self) {
        // 结束每个终端的整棵进程树、等宽限，放进阻塞任务（和停机一样）。
        let state = self.state.clone();
        let closed = tokio::task::spawn_blocking(move || state.terminal_manager.kill_all())
            .await
            .unwrap_or_else(|e| {
                tracing::warn!("[handoff] close terminals: {e}");
                0
            });
        tracing::info!("[handoff] closed {closed} terminal(s)");
    }

    async fn hold_database(&self) -> Result<Box<dyn Send>, String> {
        hold_sqlite(&self.state.db.conn).await
    }

    fn listener_fd(&self) -> Option<i32> {
        crate::web::listen_fd::inherited()
    }

    fn pause_accepting(&self, paused: bool) {
        crate::web::listen_fd::pause_accepting(paused);
    }
}

/// 库停写、落盘：拿住连接池里的每一条连接（别的任务写不了），在其中一条上把 WAL 并回
/// 主文件。`execve` 时这些连接的 fd 带 close-on-exec，跟着关掉；`execve` 失败时丢掉返回值，
/// 连接回到池里接着用。连接池不真的关：关了就再也开不回来，`execve` 失败时 daemon 就没库用了。
async fn hold_sqlite(conn: &sea_orm::DatabaseConnection) -> Result<Box<dyn Send>, String> {
    use sea_orm::sqlx;
    const ACQUIRE: Duration = Duration::from_secs(10);

    let sea_orm::DatabaseConnection::SqlxSqlitePoolConnection(_) = conn else {
        return Ok(Box::new(()));
    };
    let pool = conn.get_sqlite_connection_pool();
    let size = pool.options().get_max_connections();
    let mut held = Vec::with_capacity(size as usize);
    for _ in 0..size {
        let connection = tokio::time::timeout(ACQUIRE, pool.acquire())
            .await
            .map_err(|_| "a database connection stayed busy".to_string())?
            .map_err(|e| e.to_string())?;
        held.push(connection);
    }
    if let Some(first) = held.first_mut() {
        sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
            .execute(&mut **first)
            .await
            .map_err(|e| format!("checkpoint: {e}"))?;
    }
    Ok(Box::new(held))
}

/// 换上去的程序：启动时的 `argv[0]`，命令行原样带过去。
pub struct InPlaceExec {
    pub target: PathBuf,
    pub argv: Vec<std::ffi::OsString>,
}

impl InPlaceExec {
    /// 预检最多等多久。
    const CHECK_TIMEOUT: Duration = Duration::from_secs(30);

    pub fn from_startup() -> Result<Self, String> {
        Ok(Self {
            target: super::exec::exec_target()?,
            argv: super::exec::recorded_argv(),
        })
    }
}

#[async_trait]
impl Replacement for InPlaceExec {
    fn target(&self) -> &Path {
        &self.target
    }

    async fn check(&self, manifest: &Path) -> Result<(), String> {
        let output = tokio::time::timeout(
            Self::CHECK_TIMEOUT,
            tokio::process::Command::new(&self.target)
                .arg(super::CHECK_FLAG)
                .arg(manifest)
                .stdin(std::process::Stdio::null())
                .kill_on_drop(true)
                .output(),
        )
        .await
        .map_err(|_| format!("{} {} timed out", self.target.display(), super::CHECK_FLAG))?
        .map_err(|e| format!("running {}: {e}", self.target.display()))?;
        if output.status.success() {
            return Ok(());
        }
        let said = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(format!(
            "{} {} exited with {}: {said}",
            self.target.display(),
            super::CHECK_FLAG,
            output.status
        ))
    }

    fn exec(&self, keep: &[i32]) -> std::io::Error {
        super::exec::exec_handing_secrets(&self.target, &self.argv, keep)
    }
}

#[cfg(test)]
#[path = "orchestrate_tests.rs"]
mod tests;
