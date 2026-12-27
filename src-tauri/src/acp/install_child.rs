//! 装、卸智能体时起的命令（npm、uvx、厂家自己的更新程序）。
//!
//! 和直接跑一条命令只差一处：设置页点了停（`running_installs::stop`），或者过了时限，要连
//! 它起的子进程一起收掉。先 TERM：npm 收到会把动到一半的包放回去再退；过几秒还没退的
//! 才 KILL。收完才回来，这样登记放开的时候没有东西还在写那个目录。

use std::process::{ExitStatus, Stdio};
use std::time::Duration;

use tokio::io::{AsyncRead, BufReader};
use tokio::process::{Child, Command};

use crate::acp::running_installs;

/// 给它自己收尾的时间。
const TERM_GRACE: Duration = Duration::from_secs(5);
/// 强行收掉以后，等系统确认的上限。
const KILL_GRACE: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ended {
    Exited(ExitStatus),
    /// 设置页点了停。
    Stopped,
    TimedOut,
}

impl std::fmt::Display for Ended {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Exited(status) => status.fmt(f),
            Self::Stopped => f.write_str("stopped"),
            Self::TimedOut => f.write_str("timed out"),
        }
    }
}

#[derive(Debug)]
pub struct Ran {
    pub ended: Ended,
    pub stdout: String,
    pub stderr: String,
}

impl Ran {
    pub fn success(&self) -> bool {
        matches!(self.ended, Ended::Exited(status) if status.success())
    }
}

/// 跑到结束。两路输出边来边一行一行交给 `on_line`，也整份带回去。
///
/// 被停、过了 `limit` 的那一刻它正好做完了，照做完算。
pub async fn run<F>(mut cmd: Command, limit: Option<Duration>, on_line: F) -> std::io::Result<Ran>
where
    F: Fn(&str) + Clone + Send + 'static,
{
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // 单开一个进程组：中间那一层先走了，剩下的也找得到
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd.spawn()?;
    let pid = child.id();
    let _held = crate::process_tree::hold(pid);
    let mut stdout = Pump::start(child.stdout.take(), on_line.clone());
    let mut stderr = Pump::start(child.stderr.take(), on_line);

    let cut_short = tokio::select! {
        biased;
        status = async {
            tokio::join!(stdout.drained(), stderr.drained());
            child.wait().await
        } => {
            return Ok(Ran {
                ended: Ended::Exited(status?),
                stdout: stdout.text().await,
                stderr: stderr.text().await,
            });
        }
        () = running_installs::stop_requested() => Ended::Stopped,
        () = elapsed(limit) => Ended::TimedOut,
    };

    let status = end(&mut child, pid).await;
    let ended = match status {
        Some(status) if status.success() => Ended::Exited(status),
        _ => cut_short,
    };
    Ok(Ran {
        ended,
        stdout: stdout.text().await,
        stderr: stderr.text().await,
    })
}

async fn elapsed(limit: Option<Duration>) {
    match limit {
        Some(limit) => tokio::time::sleep(limit).await,
        None => std::future::pending().await,
    }
}

/// 收掉整棵进程树，回它是怎么退的（没等到就是 `None`）。
async fn end(child: &mut Child, pid: Option<u32>) -> Option<ExitStatus> {
    let pid = pid?;
    // 它自己已经退了，只是起的东西还占着输出
    if let Ok(Some(status)) = child.try_wait() {
        kill_group(pid);
        return Some(status);
    }
    // 每个进程只给一次 TERM：npm 收到第二次就不管收尾，直接退了
    signal_tree(pid, "SIGTERM").await;
    let exited = tokio::time::timeout(TERM_GRACE, child.wait()).await;
    // 领头的走了，组里还可能有剩下的
    if let Ok(Ok(status)) = exited {
        kill_group(pid);
        return Some(status);
    }
    signal_tree(pid, "SIGKILL").await;
    kill_group(pid);
    match tokio::time::timeout(KILL_GRACE, child.wait()).await {
        Ok(status) => status.ok(),
        Err(_) => {
            tracing::warn!("[acp] an install command did not confirm its exit after being killed");
            None
        }
    }
}

async fn signal_tree(pid: u32, signal: &str) {
    let config = kill_tree::Config {
        signal: signal.to_string(),
        ..Default::default()
    };
    if let Err(e) = crate::process_tree::tokio::kill_tree_with_config(pid, &config).await {
        tracing::debug!("[acp] {signal} to an install command's tree: {e}");
    }
}

#[cfg(unix)]
fn kill_group(pgid: u32) {
    // SAFETY: `killpg` 只收两个整数。组是 `run` 给这条命令单开的，组号是领头进程的 pid；
    // 组里还有进程时这个号不会给别人，没有了就什么都不发生。
    unsafe {
        libc::killpg(pgid as libc::pid_t, libc::SIGKILL);
    }
}

#[cfg(not(unix))]
fn kill_group(_pgid: u32) {}

/// 读一路输出。命令没了、管子还被漏网的进程占着时，读的那一头也要能收掉。
struct Pump {
    reading: Option<tokio::task::JoinHandle<String>>,
    text: Option<String>,
}

impl Pump {
    fn start<R, F>(pipe: Option<R>, on_line: F) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
        F: Fn(&str) + Send + 'static,
    {
        let reading = pipe.map(|pipe| {
            tokio::spawn(async move {
                crate::process::collect_lines_lossy(BufReader::new(pipe), on_line).await
            })
        });
        Self {
            reading,
            text: None,
        }
    }

    /// 读到头为止。
    async fn drained(&mut self) {
        if let Some(reading) = self.reading.as_mut() {
            self.text = Some(reading.await.unwrap_or_default());
            self.reading = None;
        }
    }

    /// 读到的全部；收掉以后还不到头的只再等一小会儿。
    async fn text(mut self) -> String {
        if tokio::time::timeout(Duration::from_secs(1), self.drained())
            .await
            .is_err()
        {
            if let Some(reading) = self.reading.take() {
                reading.abort();
            }
        }
        self.text.unwrap_or_default()
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::path::Path;
    use std::time::Instant;

    use crate::acp::error::AcpError;
    use crate::acp::running_installs::{claim, stop, InstallAction, InstallTarget, StopOutcome};
    use crate::models::agent::AgentType;

    fn sh(script: &str) -> Command {
        let mut cmd = crate::process::tokio_command("sh");
        cmd.arg("-c").arg(script);
        cmd
    }

    fn alive(pid_file: &Path) -> bool {
        let pid = std::fs::read_to_string(pid_file).expect("pid file");
        let pid: libc::pid_t = pid.trim().parse().expect("pid");
        // 僵尸也算死了：它只等着被收
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
        let zombie = stat
            .rsplit(')')
            .next()
            .is_some_and(|s| s.trim().starts_with('Z'));
        // SAFETY: 信号 0 只问在不在。
        !zombie && unsafe { libc::kill(pid, 0) == 0 }
    }

    async fn gone(pid_file: &Path) -> bool {
        for _ in 0..100 {
            if !alive(pid_file) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        false
    }

    async fn written(path: &Path) {
        while !path.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// 占上、跑这一条、点停，回停的结果和命令的结果。`ready` 出现以后才点。
    async fn stop_when_ready(id: &'static str, script: String, ready: &Path) -> (StopOutcome, Ran) {
        let slot = claim(
            InstallTarget::Agent(AgentType::Custom(id)),
            InstallAction::Install,
            id,
        )
        .expect("free");
        let work = tokio::spawn(async move {
            let mut ran = None;
            let _ = slot
                .run(async {
                    let done = run(sh(&script), None, |_| {}).await.expect("spawned");
                    let ok = done.success();
                    ran = Some(done);
                    if ok {
                        Ok(())
                    } else {
                        Err(AcpError::protocol("not done"))
                    }
                })
                .await;
            ran.expect("ran")
        });
        written(ready).await;
        let outcome = stop(id, Duration::from_secs(20)).await;
        (outcome, work.await.expect("joined"))
    }

    #[tokio::test]
    async fn output_and_exit_status_come_back() {
        let ran = run(sh("echo out; echo err >&2; exit 3"), None, |_| {})
            .await
            .expect("spawned");
        assert_eq!((ran.stdout.as_str(), ran.stderr.as_str()), ("out", "err"));
        assert!(!ran.success());
        assert!(matches!(ran.ended, Ended::Exited(status) if status.code() == Some(3)));
    }

    // 命令、它的子进程、已经和它脱开的孙进程，一个都不能留下。
    #[tokio::test]
    async fn stopping_ends_everything_the_command_started() {
        let dir = tempfile::tempdir().unwrap();
        let at = |name: &str| dir.path().join(name);
        let script = format!(
            "cd '{}'; (sleep 300 & echo $! > orphan.tmp; mv orphan.tmp orphan); \
             sleep 300 & echo $! > child.tmp; mv child.tmp child; \
             echo $$ > own.tmp; mv own.tmp own; wait",
            dir.path().display()
        );
        let (outcome, ran) = stop_when_ready("install-child-tree", script, &at("own")).await;
        assert_eq!(outcome, StopOutcome::Stopped);
        assert_eq!(ran.ended, Ended::Stopped);
        for name in ["own", "child", "orphan"] {
            assert!(gone(&at(name)).await, "{name} is still running");
        }
    }

    // 不理 TERM 的也收得掉，不会一直等。
    #[tokio::test]
    async fn a_command_that_ignores_term_is_killed() {
        let dir = tempfile::tempdir().unwrap();
        let script = format!(
            "trap '' TERM; echo $$ > '{0}/own.tmp'; mv '{0}/own.tmp' '{0}/own'; \
             while :; do sleep 0.1; done",
            dir.path().display()
        );
        let began = Instant::now();
        let (outcome, ran) =
            stop_when_ready("install-child-stubborn", script, &dir.path().join("own")).await;
        assert_eq!((outcome, ran.ended), (StopOutcome::Stopped, Ended::Stopped));
        assert!(gone(&dir.path().join("own")).await);
        assert!(began.elapsed() < TERM_GRACE + KILL_GRACE);
    }

    // 点停的时候给它收尾的机会；它说做完了就是做完了。
    #[tokio::test]
    async fn a_command_that_finishes_on_term_counts_as_done() {
        let dir = tempfile::tempdir().unwrap();
        let script = format!(
            "trap 'exit 0' TERM; touch '{}/ready'; while :; do sleep 0.1; done",
            dir.path().display()
        );
        let (outcome, ran) =
            stop_when_ready("install-child-finishes", script, &dir.path().join("ready")).await;
        assert_eq!(outcome, StopOutcome::Finished);
        assert!(ran.success());
    }

    #[tokio::test]
    async fn a_command_past_its_limit_is_ended() {
        let dir = tempfile::tempdir().unwrap();
        let own = dir.path().join("own");
        let script = format!("echo $$ > '{}'; exec sleep 300", own.display());
        let ran = run(sh(&script), Some(Duration::from_millis(500)), |_| {})
            .await
            .expect("spawned");
        assert_eq!(ran.ended, Ended::TimedOut);
        assert!(gone(&own).await);
    }
}
