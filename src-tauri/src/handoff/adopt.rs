//! 启动认领（#1982 第 7 行）：原地换上来的 `codeg-server` 读交接清单，把上一代交出来的
//! agent 连接一条条认领回来。
//!
//! 1. [`take_at_boot`]：`main` 里数据目录一定下来就调（还是单线程、还没起任何子进程）。
//!    清单先改名存档（一次交接只认领一遍）再读；不是这个进程自己写的（pid 对不上）、
//!    读不了的，按普通启动走（兜底：和有 `restart-intent.json` 的重启一样，见
//!    `restart_resume`）。清单里每条连接的三个 fd 收进 `OwnedFd`、补上 close-on-exec
//!    （之后起的子进程不会带走它们），agent 的临时目录登记回注册表（启动清扫不删）。
//! 2. 启动扫描跳过清单里的对话（[`BootHandoff::conversation_ids`]）。
//! 3. [`adopt_all`]：委派服务起来以后，一条一条认领（原来的 `connection_id`、状态从种子
//!    恢复、委派令牌登记回去）。agent 进程已经不在的按「agent 进程退了」处理。认领上的
//!    对话从 `restart-resume.json` 里去掉；没认领上的留着，由 `restart_resume::run_live`
//!    照计划内重启的路接。
//! 4. [`send_auto_messages`]：交接前被取消的回合，向**同一条连接**发一句「服务刚升级，
//!    上一轮被打断了，进程和后台任务都还在，请接着做」，不新起 agent、不走 `session/resume`。

use std::collections::BTreeMap;
use std::os::fd::{FromRawFd, OwnedFd, RawFd};
use std::path::{Path, PathBuf};

use async_trait::async_trait;

use super::{manifest_path, ManifestConnection};
use crate::acp::scratch_dir::LaunchScratch;
use crate::models::system::AppLocale;

/// 清单认领时改名成这个（覆盖上一次的）。
pub const DONE_FILE: &str = "handoff-manifest.done.json";

/// 启动时看到的交接清单。
#[derive(Debug)]
pub enum BootFinding {
    /// 没有清单：普通启动。
    Nothing,
    /// 有清单但不认领（读不了、不是这个进程写的、改不了名），带原因。按普通启动走。
    Ignored(String),
    /// 要认领的。
    Found(BootHandoff),
}

/// 这次启动要认领的连接。
#[derive(Debug)]
pub struct BootHandoff {
    pub connections: Vec<BootConnection>,
    /// 清单里有、但 fd 已经不在的连接（`connection_id` 和原因），不认领。
    pub dropped: Vec<(String, String)>,
    /// 上一代听的接来的 socket（清单的 `listener_fd`，#2765），已经补上 close-on-exec。
    /// `main` 拿走它接着听。
    pub listener: Option<OwnedFd>,
    /// 清单里有 `listener_fd`、但收不下来（不开着、不是在听的 socket）的原因。
    pub listener_problem: Option<String>,
}

/// 一条要认领的连接：清单里那一项，加上已经收进来的三个 fd 和临时目录。
#[derive(Debug)]
pub struct BootConnection {
    pub entry: ManifestConnection,
    pub stdin: OwnedFd,
    pub stdout: OwnedFd,
    pub stderr: OwnedFd,
    pub scratch: Option<LaunchScratch>,
}

impl BootHandoff {
    /// 清单里绑了对话的那些对话 id：启动扫描不把它们当遗留的 `in_progress`。
    pub fn conversation_ids(&self) -> Vec<i32> {
        self.connections
            .iter()
            .filter_map(|c| c.entry.seed.snapshot.conversation_id)
            .collect()
    }
}

/// 启动时调，见模块说明。
pub fn take_at_boot(data_dir: &Path) -> BootFinding {
    take_at_boot_as(data_dir, std::process::id(), |name| {
        crate::acp::scratch_dir::adopt(name)
    })
}

/// [`take_at_boot`]，pid 和临时目录的认领方式由调用方给（测试用）。
fn take_at_boot_as(
    data_dir: &Path,
    our_pid: u32,
    claim_scratch: impl Fn(&str) -> Option<LaunchScratch>,
) -> BootFinding {
    let path = manifest_path(data_dir);
    if !path.exists() {
        return BootFinding::Nothing;
    }
    // 先改名再读：认领到一半进程又挂了，下次启动不会再认领一遍。
    let done = data_dir.join(DONE_FILE);
    if let Err(e) = std::fs::rename(&path, &done) {
        return BootFinding::Ignored(format!("cannot set the handoff manifest aside: {e}"));
    }
    let manifest = match super::read(&done) {
        Ok(manifest) => manifest,
        Err(e) => return BootFinding::Ignored(e.to_string()),
    };
    // 原地换程序 pid 不变。对不上就是别的进程（比如崩溃以后被重新拉起的）留下的：
    // 清单里的 fd 号在这个进程里是别的东西，一个都不碰。
    if manifest.daemon_pid != our_pid {
        return BootFinding::Ignored(format!(
            "the handoff manifest was written by pid {}, this is pid {our_pid}",
            manifest.daemon_pid
        ));
    }
    let (listener, listener_problem) = match manifest.listener_fd {
        None => (None, None),
        Some(fd) => match crate::web::listen_fd::adopt(fd) {
            Ok(fd) => (Some(fd), None),
            Err(reason) => (None, Some(reason)),
        },
    };
    let mut connections = Vec::with_capacity(manifest.connections.len());
    let mut dropped = Vec::new();
    for entry in manifest.connections {
        let fds = [entry.stdin_fd, entry.stdout_fd, entry.stderr_fd];
        let closed: Vec<RawFd> = fds.iter().copied().filter(|fd| !fd_is_open(*fd)).collect();
        if !closed.is_empty() {
            // 开着的那几个也是清单交过来的，收进来再丢掉（关掉），不留给子进程。
            for fd in fds.iter().copied().filter(|fd| !closed.contains(fd)) {
                drop(take_fd(fd));
            }
            dropped.push((
                entry.seed.connection_id.clone(),
                format!("fd(s) {closed:?} are not open"),
            ));
            continue;
        }
        let [stdin, stdout, stderr] = fds.map(take_fd);
        let scratch = entry.scratch_dir.as_deref().and_then(&claim_scratch);
        connections.push(BootConnection {
            entry,
            stdin,
            stdout,
            stderr,
            scratch,
        });
    }
    BootFinding::Found(BootHandoff {
        connections,
        dropped,
        listener,
        listener_problem,
    })
}

/// 这个 fd 号在本进程里开着没有。
fn fd_is_open(fd: RawFd) -> bool {
    // SAFETY: F_GETFD 只查不改，fd 不开着时返回 -1（EBADF）。
    unsafe { libc::fcntl(fd, libc::F_GETFD) != -1 }
}

/// 收下清单交过来的一个 fd：补上 close-on-exec（`execve` 前上一代特意去掉了），
/// 交给 `OwnedFd` 管。
fn take_fd(fd: RawFd) -> OwnedFd {
    // SAFETY: 调用方查过它开着；清单只认领一遍（先改名存档），fd 号在清单里不重复
    // （`HandoffManifest::validate`），这个进程里别的地方不会拿着它。
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFD);
        if flags != -1 {
            libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
        }
        OwnedFd::from_raw_fd(fd)
    }
}

/// 认领和发自动消息要用到的 daemon 的东西。真的实现是 [`ServerAdoptHost`]，测试里用假的。
#[async_trait]
pub trait AdoptHost: Send + Sync {
    /// 认领一条连接。失败（agent 进程已经不在之类）时连接已经收拾掉了。
    async fn adopt(&self, connection: BootConnection) -> Result<(), String>;
    /// 服务端存的界面语言。
    async fn language(&self) -> AppLocale;
    /// 向这条连接发一轮 `text`，记在 `conversation_id` 名下。
    async fn send(
        &self,
        connection_id: &str,
        conversation_id: i32,
        text: &str,
    ) -> Result<(), String>;
}

/// 一条要发的自动消息：认领上的、交接前被取消的回合。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutoMessage {
    pub connection_id: String,
    pub conversation_id: i32,
}

/// 认领的结果。
#[derive(Debug, Default)]
pub struct AdoptReport {
    pub adopted: Vec<String>,
    /// 没认领上的（`connection_id` 和原因）。
    pub failed: Vec<(String, String)>,
    pub messages: Vec<AutoMessage>,
}

/// 一条一条认领，见模块说明第 3 步。返回认领上的、没认领上的和要发的自动消息。
pub async fn adopt_all(host: &dyn AdoptHost, data_dir: &Path, handoff: BootHandoff) -> AdoptReport {
    let mut report = AdoptReport::default();
    let mut adopted_conversations = Vec::new();
    for (connection_id, reason) in handoff.dropped {
        tracing::warn!("[handoff] connection {connection_id} not adopted: {reason}");
        report.failed.push((connection_id, reason));
    }
    for connection in handoff.connections {
        let connection_id = connection.entry.seed.connection_id.clone();
        let conversation_id = connection.entry.seed.snapshot.conversation_id;
        let interrupted = connection.entry.interrupted;
        let pid = connection.entry.pid;
        match host.adopt(connection).await {
            Ok(()) => {
                tracing::info!(
                    "[handoff] adopted connection {connection_id} (agent pid {pid}, conversation {conversation_id:?})"
                );
                adopted_conversations.extend(conversation_id);
                if let (true, Some(conversation_id)) = (interrupted, conversation_id) {
                    report.messages.push(AutoMessage {
                        connection_id: connection_id.clone(),
                        conversation_id,
                    });
                }
                report.adopted.push(connection_id);
            }
            Err(e) => {
                tracing::warn!(
                    "[handoff] connection {connection_id} (agent pid {pid}) not adopted, handled as an exited agent: {e}"
                );
                report.failed.push((connection_id, e));
            }
        }
    }
    crate::restart_resume::forget_adopted(data_dir, &adopted_conversations);
    crate::restart_resume::remove_intent_with_reason(data_dir, super::orchestrate::INTENT_REASON);
    tracing::info!(
        "[handoff] {} connection(s) adopted, {} not; {} interrupted turn(s) to continue",
        report.adopted.len(),
        report.failed.len(),
        report.messages.len()
    );
    report
}

/// 向认领上的、交接前被取消的回合所在的连接各发一句接着做，见模块说明第 4 步。
/// 返回每一条的结果。
pub async fn send_auto_messages(
    host: &dyn AdoptHost,
    messages: Vec<AutoMessage>,
) -> Vec<(AutoMessage, Result<(), String>)> {
    if messages.is_empty() {
        return Vec::new();
    }
    let text = crate::restart_resume::handoff_resume_message(host.language().await);
    let mut results = Vec::with_capacity(messages.len());
    for message in messages {
        let sent = host
            .send(&message.connection_id, message.conversation_id, &text)
            .await;
        match &sent {
            Ok(()) => tracing::info!(
                conversation_id = message.conversation_id,
                "[handoff] interrupted turn continued on its own agent"
            ),
            Err(e) => tracing::warn!(
                conversation_id = message.conversation_id,
                "[handoff] continuing an interrupted turn failed: {}",
                crate::telemetry::scrub::scrub_text(e)
            ),
        }
        results.push((message, sent));
    }
    results
}

// ---- 真的实现 ----

/// daemon 本身。
pub struct ServerAdoptHost {
    pub db: crate::db::AppDatabase,
    pub manager: crate::acp::manager::ConnectionManager,
    pub emitter: crate::web::event_bridge::EventEmitter,
    pub data_dir: PathBuf,
}

#[async_trait]
impl AdoptHost for ServerAdoptHost {
    async fn adopt(&self, connection: BootConnection) -> Result<(), String> {
        let BootConnection {
            entry,
            stdin,
            stdout,
            stderr,
            scratch,
        } = connection;
        let seed = entry.seed;
        // 启动环境和新起一个 agent 时一样算；agent 已经在跑了，设置里被关掉也照样认领。
        let runtime_env = match crate::commands::acp::build_runtime_env_for_agent(
            &self.db,
            seed.agent_type,
            Some(&seed.session_id),
            &self.data_dir,
            true,
        )
        .await
        {
            Ok(env) => env,
            Err(e) => {
                tracing::warn!(
                    "[handoff] launch environment of {} unavailable, adopting with an empty one: {e}",
                    seed.connection_id
                );
                BTreeMap::new()
            }
        };
        let process = crate::acp::agent_process::adopted::AdoptedProcess {
            pid: entry.pid,
            stdin,
            stdout,
            stderr,
            run_marker: entry.run_marker,
            leftover: entry.leftover,
        };
        self.manager
            .adopt_connection(seed, process, runtime_env, self.emitter.clone(), scratch)
            .await
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    async fn language(&self) -> AppLocale {
        crate::commands::system_settings::load_system_language_settings(&self.db.conn)
            .await
            .map(|s| s.language)
            .unwrap_or_default()
    }

    async fn send(
        &self,
        connection_id: &str,
        conversation_id: i32,
        text: &str,
    ) -> Result<(), String> {
        let row = crate::restart_resume::live_row(&self.db.conn, conversation_id)
            .await
            .ok_or_else(|| format!("conversation {conversation_id} is gone"))?;
        self.manager
            .send_prompt_linked(
                &self.db,
                connection_id,
                vec![crate::acp::types::PromptInputBlock::Text {
                    text: text.to_string(),
                }],
                Some(row.folder_id),
                Some(conversation_id),
                None,
            )
            .await
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

#[cfg(test)]
#[path = "adopt_tests.rs"]
mod tests;
