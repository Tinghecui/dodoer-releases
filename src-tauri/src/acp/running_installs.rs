//! 正在装、正在卸的智能体。
//!
//! 装一个要几十秒到几分钟，设置页可能中途切走、刷新，或者另开一个窗口：只记在那一次
//! 打开的页里，再打开就看不到在装，还能再点一次，两个 npm 同时改同一个包。这里记着
//! 谁在动：同一个目标同时只接一个，页面打开时问一声（`acp_running_installs`）。
//!
//! 只管这一个进程里的；命令行另起的进程、用户自己在终端里装的看不到。

use std::sync::{Mutex, MutexGuard, PoisonError};

use serde::Serialize;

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
}

/// 用普通的 `Mutex`：每次只看一眼、改一下，不跨 `.await`。
static RUNNING: Mutex<Vec<RunningInstall>> = Mutex::new(Vec::new());

fn running() -> MutexGuard<'static, Vec<RunningInstall>> {
    RUNNING.lock().unwrap_or_else(PoisonError::into_inner)
}

/// 占着的这段时间算「正在装」。装完、出错、请求被取消（future 被丢掉）都会放开。
#[derive(Debug)]
pub struct InstallSlot(InstallTarget);

impl Drop for InstallSlot {
    fn drop(&mut self) {
        running().retain(|install| install.target != self.0);
    }
}

pub fn claim(
    target: InstallTarget,
    action: InstallAction,
    task_id: &str,
) -> Result<InstallSlot, AcpError> {
    let mut installs = running();
    refuse_if_running(&installs, target)?;
    installs.push(RunningInstall {
        target,
        action,
        task_id: task_id.to_string(),
    });
    Ok(InstallSlot(target))
}

/// 装着的时候不能动它的文件（清缓存）。
pub fn ensure_idle(target: InstallTarget) -> Result<(), AcpError> {
    refuse_if_running(&running(), target)
}

pub fn list() -> Vec<RunningInstall> {
    running().clone()
}

fn refuse_if_running(installs: &[RunningInstall], target: InstallTarget) -> Result<(), AcpError> {
    if installs.iter().all(|install| install.target != target) {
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

    // 前端照这个样子读（`src/lib/types.ts` 的 `RunningInstall`）。
    #[test]
    fn the_page_reads_this_shape() {
        let json = |target| {
            serde_json::to_value(RunningInstall {
                target,
                action: InstallAction::Upgrade,
                task_id: "t".into(),
            })
            .unwrap()
        };
        assert_eq!(
            json(InstallTarget::Agent(AgentType::Gemini)),
            serde_json::json!({
                "target": {"kind": "agent", "agent_type": "gemini"},
                "action": "upgrade",
                "task_id": "t",
            })
        );
        assert_eq!(
            json(InstallTarget::PiProgram)["target"],
            serde_json::json!({"kind": "pi_program"})
        );
    }
}
