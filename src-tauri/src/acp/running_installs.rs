//! 正在装、正在卸的智能体。
//!
//! 装一个要几十秒到几分钟，设置页可能中途切走、刷新，或者另开一个窗口：只记在那一次
//! 打开的页里，再打开就看不到在装，还能再点一次，两个 npm 同时改同一个包。这里记着
//! 谁在动：同一个目标同时只接一个，页面打开时问一声（`acp_running_installs`）。
//!
//! 只管这一个进程里的；命令行另起的进程、用户自己在终端里装的看不到。
//!
//! 卡住的（网断在半路、脚本等着什么）停得掉：[`stop`] 发一个信号，那一次自己收尾，
//! 收完才放开登记，所以停完马上能再装。活儿都在 [`InstallSlot::run`] 里跑，里面等着的
//! 地方看这个信号：命令交给 `install_child`，别的用 [`or_stop`]。

use std::future::Future;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde::Serialize;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use crate::acp::error::AcpError;
use crate::models::agent::AgentType;

/// 动的是哪个包。Pi 的适配器和 `pi` 程序是两个包，可以同时装。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", content = "agent_type", rename_all = "snake_case")]
pub enum InstallTarget {
    Agent(AgentType),
    PiProgram,
    Uv,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallAction {
    Install,
    Upgrade,
    Uninstall,
}

#[derive(Debug, Clone, Serialize)]
pub struct RunningInstall {
    pub target: InstallTarget,
    pub action: InstallAction,
    /// 日志事件（`app://agent-install`）用的那个号，页面拿它接着看。
    pub task_id: String,
    /// 有人点了停，还在收尾。
    pub stopping: bool,
}

/// 停下来以后是什么样。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StopOutcome {
    /// 停掉了，可以再来。
    Stopped,
    /// 点停的那一刻正好做完了，算做成。
    Finished,
    /// 没有这一次：早就做完了，或者还没开始。
    NotRunning,
    /// 等了这么久还没收完，它还占着。
    Stopping,
}

#[derive(Debug)]
struct Running {
    install: RunningInstall,
    stop: CancellationToken,
    /// 放开的时候发一次。
    ended: watch::Sender<Option<StopOutcome>>,
}

/// 用普通的 `Mutex`：每次只看一眼、改一下，不跨 `.await`。
static RUNNING: Mutex<Vec<Running>> = Mutex::new(Vec::new());

fn running() -> MutexGuard<'static, Vec<Running>> {
    RUNNING.lock().unwrap_or_else(PoisonError::into_inner)
}

tokio::task_local! {
    /// 正在跑的这一次的停止信号。不在 [`InstallSlot::run`] 里跑的看不到，也就停不了。
    static STOP: CancellationToken;
}

/// 占着的这段时间算「正在装」。装完、出错、请求被取消（future 被丢掉）都会放开。
#[derive(Debug)]
pub struct InstallSlot {
    target: InstallTarget,
    stop: CancellationToken,
    outcome: Mutex<StopOutcome>,
}

impl InstallSlot {
    /// 跑这一次的活。点了停以后出的错都算「被停了」；做成了就是做成了，不管停没停。
    pub async fn run<T>(
        &self,
        work: impl Future<Output = Result<T, AcpError>>,
    ) -> Result<T, AcpError> {
        let result = STOP.scope(self.stop.clone(), work).await;
        let (outcome, result) = match result {
            Ok(_) if self.stop.is_cancelled() => (StopOutcome::Stopped, Err(stopped())),
            Ok(done) => (StopOutcome::Finished, Ok(done)),
            Err(_) if self.stop.is_cancelled() => (StopOutcome::Stopped, Err(stopped())),
            // 自己出错收场的，没人点停
            Err(e) => (StopOutcome::NotRunning, Err(e)),
        };
        *self.outcome.lock().unwrap_or_else(PoisonError::into_inner) = outcome;
        result
    }

    /// 有人点了停，活也没做成。
    pub fn was_stopped(&self) -> bool {
        *self.outcome.lock().unwrap_or_else(PoisonError::into_inner) == StopOutcome::Stopped
    }
}

impl Drop for InstallSlot {
    fn drop(&mut self) {
        let outcome = *self
            .outcome
            .get_mut()
            .unwrap_or_else(PoisonError::into_inner);
        let mut installs = running();
        let Some(at) = installs
            .iter()
            .position(|one| one.install.target == self.target)
        else {
            return;
        };
        // 先从记录里拿掉再说收完了：等着的那一头一醒就能再占
        let one = installs.remove(at);
        drop(installs);
        one.ended.send_replace(Some(outcome));
    }
}

/// 被停了的那一次报的错。前端按 "stopped on request" 认出来，不当成出错
/// （`src/lib/agent-install-error.ts`）。
fn stopped() -> AcpError {
    AcpError::protocol("stopped on request")
}

/// 等到有人点停。
pub async fn stop_requested() {
    match STOP.try_with(CancellationToken::clone) {
        Ok(stop) => stop.cancelled().await,
        Err(_) => std::future::pending().await,
    }
}

/// 点了停就不往下走了。用在两步之间；东西已经装好以后不能再用它。
pub fn ensure_not_stopped() -> Result<(), AcpError> {
    match STOP.try_with(CancellationToken::is_cancelled) {
        Ok(true) => Err(stopped()),
        _ => Ok(()),
    }
}

/// 等 `work`，点了停就不等了（`work` 被丢掉）。
pub async fn or_stop<T>(work: impl Future<Output = T>) -> Result<T, AcpError> {
    tokio::select! {
        biased;
        done = work => Ok(done),
        () = stop_requested() => Err(stopped()),
    }
}

/// 停掉 `task_id` 那一次，等它收完尾，最多等 `patience`。按号找：同一个智能体后来又装的
/// 那一次不会被误停。
pub async fn stop(task_id: &str, patience: Duration) -> StopOutcome {
    let mut ended = {
        let mut installs = running();
        let Some(one) = installs
            .iter_mut()
            .find(|one| one.install.task_id == task_id)
        else {
            return StopOutcome::NotRunning;
        };
        one.install.stopping = true;
        one.stop.cancel();
        one.ended.subscribe()
    };
    let waited = tokio::time::timeout(patience, async {
        let ended = ended.wait_for(Option::is_some).await;
        ended.ok().and_then(|outcome| *outcome)
    })
    .await;
    match waited {
        // 放开之前一定先发过，发信的一头没了也不会等不到
        Ok(outcome) => outcome.unwrap_or(StopOutcome::Stopped),
        Err(_) => StopOutcome::Stopping,
    }
}

pub fn claim(
    target: InstallTarget,
    action: InstallAction,
    task_id: &str,
) -> Result<InstallSlot, AcpError> {
    let mut installs = running();
    refuse_if_running(&installs, target)?;
    let stop = CancellationToken::new();
    installs.push(Running {
        install: RunningInstall {
            target,
            action,
            task_id: task_id.to_string(),
            stopping: false,
        },
        stop: stop.clone(),
        ended: watch::Sender::new(None),
    });
    Ok(InstallSlot {
        target,
        stop,
        // 没跑完就被丢掉的（请求没了、进程在退出）
        outcome: Mutex::new(StopOutcome::Stopped),
    })
}

/// 装着的时候不能动它的文件（清缓存）。
pub fn ensure_idle(target: InstallTarget) -> Result<(), AcpError> {
    refuse_if_running(&running(), target)
}

pub fn list() -> Vec<RunningInstall> {
    running().iter().map(|one| one.install.clone()).collect()
}

fn refuse_if_running(installs: &[Running], target: InstallTarget) -> Result<(), AcpError> {
    if installs.iter().all(|one| one.install.target != target) {
        return Ok(());
    }
    let name = match target {
        InstallTarget::Agent(agent_type) => agent_type.to_string(),
        InstallTarget::PiProgram => "pi".to_string(),
        InstallTarget::Uv => "uv".to_string(),
    };
    // 前端按 "already being installed or removed" 认出来，换成各语言的话
    // （`src/lib/agent-install-error.ts`）。
    Err(AcpError::protocol(format!(
        "{name} is already being installed or removed"
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    // 记录是整个进程一份，别的测试也会用：每条测试用自己编的智能体。
    fn target(id: &'static str) -> InstallTarget {
        InstallTarget::Agent(AgentType::Custom(id))
    }
    fn listed(target: InstallTarget) -> Vec<String> {
        list()
            .into_iter()
            .filter(|install| install.target == target)
            .map(|install| install.task_id)
            .collect()
    }

    #[test]
    fn the_same_agent_is_installed_once_at_a_time() {
        let agent = target("running-installs-once");
        let slot = claim(agent, InstallAction::Install, "t1").expect("free");
        assert_eq!(listed(agent), ["t1"]);

        for action in [InstallAction::Install, InstallAction::Uninstall] {
            let err = claim(agent, action, "t2").expect_err("busy");
            assert!(
                err.to_string()
                    .contains("already being installed or removed"),
                "{err}"
            );
        }
        assert!(ensure_idle(agent).is_err());
        // 没接的那个不能把正在装的那条记录带走
        assert_eq!(listed(agent), ["t1"]);

        drop(slot);
        assert!(listed(agent).is_empty());
        assert!(ensure_idle(agent).is_ok());
        claim(agent, InstallAction::Upgrade, "t3").expect("free again");
    }

    #[test]
    fn different_agents_install_side_by_side() {
        let (a, b) = (target("running-installs-a"), target("running-installs-b"));
        let _a = claim(a, InstallAction::Install, "a").expect("free");
        let _b = claim(b, InstallAction::Install, "b").expect("free");
        assert_eq!((listed(a), listed(b)), (vec!["a".into()], vec!["b".into()]));
    }

    // 请求断了，axum 会把处理函数的 future 丢掉：不能从此一直算「正在装」。
    #[tokio::test]
    async fn a_dropped_install_frees_its_slot() {
        let agent = target("running-installs-dropped");
        let work = tokio::spawn(async move {
            let _slot = claim(agent, InstallAction::Install, "t").expect("free");
            std::future::pending::<()>().await;
        });
        while listed(agent).is_empty() {
            tokio::task::yield_now().await;
        }
        work.abort();
        assert!(work.await.expect_err("aborted").is_cancelled());
        assert!(listed(agent).is_empty());
    }

    const LONG: Duration = Duration::from_secs(20);

    /// 占上、跑起来，等到真的在里面了才回来。
    async fn start<T: Send + 'static>(
        target: InstallTarget,
        task_id: &'static str,
        work: impl Future<Output = Result<T, AcpError>> + Send + 'static,
    ) -> tokio::task::JoinHandle<Result<T, AcpError>> {
        let (inside, entered) = tokio::sync::oneshot::channel();
        let slot = claim(target, InstallAction::Install, task_id).expect("free");
        let handle = tokio::spawn(async move {
            let result = slot
                .run(async move {
                    let _ = inside.send(());
                    work.await
                })
                .await;
            drop(slot);
            result
        });
        entered.await.expect("running");
        handle
    }

    #[tokio::test]
    async fn a_stuck_install_stops_and_can_start_again_at_once() {
        let agent = target("running-installs-stuck");
        let work = start(agent, "stuck", or_stop(std::future::pending::<()>())).await;
        assert_eq!(stop("stuck", LONG).await, StopOutcome::Stopped);
        // 停的那一边回来的时候已经放开了
        let _again = claim(agent, InstallAction::Install, "again").expect("free at once");
        let err = work.await.unwrap().expect_err("stopped");
        assert!(err.to_string().contains("stopped on request"), "{err}");
        // 又装上的那一次不受影响，旧号也停不到它
        assert_eq!(stop("stuck", LONG).await, StopOutcome::NotRunning);
        assert_eq!(listed(agent), ["again"]);
        assert!(!list().iter().any(|i| i.task_id == "again" && i.stopping));
    }

    // 点停的那一刻活已经做成了：算做成，不能报「停了」。
    #[tokio::test]
    async fn work_done_as_the_stop_arrives_counts_as_done() {
        let agent = target("running-installs-photo-finish");
        let work = start(agent, "done", async {
            stop_requested().await;
            Ok(7)
        })
        .await;
        assert_eq!(stop("done", LONG).await, StopOutcome::Finished);
        assert_eq!(work.await.unwrap().expect("done"), 7);
    }

    // 收尾里自己报的错（npm 被杀了）换成同一句话；没人点停的照原样。
    #[tokio::test]
    async fn only_a_stopped_one_reports_being_stopped() {
        let agent = target("running-installs-says");
        let work = start::<()>(agent, "says", async {
            stop_requested().await;
            Err(AcpError::protocol("npm was killed"))
        })
        .await;
        assert_eq!(stop("says", LONG).await, StopOutcome::Stopped);
        let err = work.await.unwrap().expect_err("stopped");
        assert!(err.to_string().contains("stopped on request"), "{err}");

        let slot = claim(agent, InstallAction::Install, "fails").expect("free");
        let err = slot
            .run(async { Err::<(), _>(AcpError::protocol("npm broke")) })
            .await
            .expect_err("failed");
        assert!(err.to_string().contains("npm broke"), "{err}");
        assert!(!slot.was_stopped());
    }

    // 两个窗口都点了停；还没收完的那段时间列表里看得到「正在停」。
    #[tokio::test]
    async fn two_windows_can_ask_and_a_slow_one_is_listed_as_stopping() {
        let agent = target("running-installs-slow");
        let (finish, wait) = tokio::sync::oneshot::channel::<()>();
        let work = start::<()>(agent, "slow", async move {
            stop_requested().await;
            let _ = wait.await;
            ensure_not_stopped()
        })
        .await;
        assert_eq!(
            stop("slow", Duration::from_millis(20)).await,
            StopOutcome::Stopping
        );
        assert!(list().iter().any(|i| i.task_id == "slow" && i.stopping));
        assert!(claim(agent, InstallAction::Install, "early").is_err());

        let (one, two) = (stop("slow", LONG), stop("slow", LONG));
        let _ = finish.send(());
        assert_eq!(
            tokio::join!(one, two),
            (StopOutcome::Stopped, StopOutcome::Stopped)
        );
        assert!(work.await.unwrap().is_err());
    }

    #[tokio::test]
    async fn outside_an_install_nothing_is_ever_stopped() {
        assert!(ensure_not_stopped().is_ok());
        assert_eq!(or_stop(async { 1 }).await.unwrap(), 1);
        assert_eq!(stop("never-was", LONG).await, StopOutcome::NotRunning);
    }

    // 前端照这个样子读（`src/lib/types.ts` 的 `RunningInstall`）。
    #[test]
    fn the_page_reads_this_shape() {
        let json = |target| {
            serde_json::to_value(RunningInstall {
                target,
                action: InstallAction::Upgrade,
                task_id: "t".into(),
                stopping: false,
            })
            .unwrap()
        };
        assert_eq!(
            json(InstallTarget::Agent(AgentType::Gemini)),
            serde_json::json!({
                "target": {"kind": "agent", "agent_type": "gemini"},
                "action": "upgrade",
                "task_id": "t",
                "stopping": false,
            })
        );
        assert_eq!(
            serde_json::to_value([StopOutcome::NotRunning, StopOutcome::Finished]).unwrap(),
            serde_json::json!(["not_running", "finished"])
        );
        assert_eq!(
            json(InstallTarget::PiProgram)["target"],
            serde_json::json!({"kind": "pi_program"})
        );
    }
}
