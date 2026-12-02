//! 交接期间的发消息闸门（#1982 第 6 行）：服务端原地换程序之前先关上它，之后新发来的
//! `session/prompt` 排在闸门外面等，不报错、不丢。
//!
//! - 交接中止（预检过了以后哪一步失败）：闸门打开，排着的照常发出去。
//! - 真的要换程序（[`GateClosed::commit`]）：排着的一律回 `TurnInProgress`。`execve` 以后
//!   这些请求的 HTTP 连接反正会断，与其让客户端看到连接断开，不如先明确回「没送达」：
//!   网页把 `TurnInProgress` 当「这一轮还在跑」，把消息放回输入框上面的排队区，等连接
//!   恢复空闲再自己发（产品原则第 1 条：消息不悄悄消失）。
//!
//! 排着等最多 [`QUEUE_WAIT`]：交接要等在跑的回合（最多 10 分钟），网页发消息的请求 60 秒就
//! 超时，超时会被当成发送失败。等不到的同样回 `TurnInProgress`，消息进排队区，不会以超时收场。
//!
//! 「发消息」从进 `send_prompt*` 一直算到把 `Prompt` 放进连接的命令队列为止（拿着
//! [`GatePass`]）。关闸门要等手里拿着通行证的都走完：不会有一条消息在交接开始以后才
//! 落进一条已经交出去、停着的连接的队列里（那样换完程序它就没了，发的人却以为送到了）。

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::Notify;

use super::error::AcpError;

/// 交接中新来的消息最多排多久，比网页请求的超时（60 秒）短。
pub const QUEUE_WAIT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Open,
    /// 交接中：新来的排着等。
    Closed,
    /// 要换程序了：新来的、排着的都回 `TurnInProgress`。
    Committed,
}

#[derive(Debug)]
struct Inner {
    phase: Phase,
    /// 拿着通行证、还没走完的发消息。
    in_flight: usize,
    /// 进程要退出了（[`PromptGate::shut_for_exit`]）：一直是 `Committed`，交接的守卫被丢掉也不再打开。
    shut: bool,
}

/// 见模块说明。`clone` 出来的是同一个闸门。
#[derive(Debug, Clone)]
pub struct PromptGate {
    inner: Arc<Shared>,
}

#[derive(Debug)]
struct Shared {
    state: Mutex<Inner>,
    /// 状态变了（开、关、换程序、有人走完）都叫一声。
    changed: Notify,
}

impl Default for PromptGate {
    fn default() -> Self {
        Self {
            inner: Arc::new(Shared {
                state: Mutex::new(Inner {
                    phase: Phase::Open,
                    in_flight: 0,
                    shut: false,
                }),
                changed: Notify::new(),
            }),
        }
    }
}

/// 已经有一次交接在做。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HandoffAlreadyRunning;

impl PromptGate {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 等到闸门开着，拿一张通行证。交接中排着等（最多 [`QUEUE_WAIT`]）；要换程序了、
    /// 或者等不到，回 `TurnInProgress`。
    pub async fn enter(&self) -> Result<GatePass, AcpError> {
        self.enter_within(QUEUE_WAIT).await
    }

    /// [`Self::enter`]，最多排 `limit`。
    pub async fn enter_within(&self, limit: Duration) -> Result<GatePass, AcpError> {
        tokio::time::timeout(limit, self.wait_and_enter())
            .await
            .unwrap_or(Err(AcpError::TurnInProgress))
    }

    async fn wait_and_enter(&self) -> Result<GatePass, AcpError> {
        loop {
            // 先登记要等通知，再看状态：看完到开始等之间的通知不会漏掉。
            let notified = self.inner.changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut inner = self.lock();
                match inner.phase {
                    Phase::Open => {
                        inner.in_flight += 1;
                        return Ok(GatePass { gate: self.clone() });
                    }
                    Phase::Committed => return Err(AcpError::TurnInProgress),
                    Phase::Closed => {}
                }
            }
            notified.await;
        }
    }

    /// 关上闸门，等手里拿着通行证的都走完。已经关着（另一次交接在做）时回错误，什么都不动。
    /// 返回的 [`GateClosed`] 被丢掉时闸门重新打开。
    pub async fn close(&self) -> Result<GateClosed, HandoffAlreadyRunning> {
        {
            let mut inner = self.lock();
            if inner.phase != Phase::Open {
                return Err(HandoffAlreadyRunning);
            }
            inner.phase = Phase::Closed;
        }
        // 先拿到守卫：等的时候这个 future 被丢掉，闸门也会重新打开。
        let closed = GateClosed { gate: self.clone() };
        loop {
            let notified = self.inner.changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.lock().in_flight == 0 {
                return Ok(closed);
            }
            notified.await;
        }
    }

    /// 进程要退出了（停机信号，#2177）：闸门永远关上，排着的和之后来的都回 `TurnInProgress`，
    /// 网页把消息放回排队区、不标失败，重启连上以后自己发。正在交接也一样（交接的守卫
    /// 之后被丢掉也不再打开）。再等手里拿着通行证的走完，最多 `limit`：走完的那几条已经
    /// 落进连接的队列，算在接下来被打断、重启后接着做的回合里。
    pub async fn shut_for_exit(&self, limit: Duration) {
        {
            let mut inner = self.lock();
            inner.shut = true;
            inner.phase = Phase::Committed;
        }
        self.inner.changed.notify_waiters();
        let drained = async {
            loop {
                let notified = self.inner.changed.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if self.lock().in_flight == 0 {
                    return;
                }
                notified.await;
            }
        };
        let _ = tokio::time::timeout(limit, drained).await;
    }

    /// 闸门现在是不是关着（交接中或者要换程序了）。
    pub fn is_closed(&self) -> bool {
        self.lock().phase != Phase::Open
    }

    fn set_phase(&self, phase: Phase) {
        {
            let mut inner = self.lock();
            if inner.shut {
                return;
            }
            inner.phase = phase;
        }
        self.inner.changed.notify_waiters();
    }
}

/// 一次发消息的通行证，丢掉时登记走完。
#[derive(Debug)]
pub struct GatePass {
    gate: PromptGate,
}

impl Drop for GatePass {
    fn drop(&mut self) {
        {
            let mut inner = self.gate.lock();
            inner.in_flight = inner.in_flight.saturating_sub(1);
        }
        self.gate.inner.changed.notify_waiters();
    }
}

/// 闸门关着。丢掉时重新打开（交接中止，排着的照常发出去）。
#[derive(Debug)]
pub struct GateClosed {
    gate: PromptGate,
}

impl GateClosed {
    /// 要换程序了：排着的和之后来的都回 `TurnInProgress`。`execve` 失败、交接回滚时
    /// 丢掉它，闸门照样重新打开。
    pub fn commit(&self) {
        self.gate.set_phase(Phase::Committed);
    }
}

impl Drop for GateClosed {
    fn drop(&mut self) {
        self.gate.set_phase(Phase::Open);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHORT: Duration = Duration::from_millis(100);

    #[tokio::test]
    async fn an_open_gate_lets_prompts_through() {
        let gate = PromptGate::default();
        let pass = gate.enter().await.expect("开着的闸门直接放行");
        drop(pass);
        assert!(!gate.is_closed());
    }

    #[tokio::test]
    async fn closing_waits_for_prompts_already_inside() {
        let gate = PromptGate::default();
        let pass = gate.enter().await.unwrap();
        let closing = tokio::spawn({
            let gate = gate.clone();
            async move { gate.close().await.map(|_closed| ()) }
        });
        tokio::time::sleep(SHORT).await;
        assert!(!closing.is_finished(), "拿着通行证的没走完，关闸门要等");
        drop(pass);
        tokio::time::timeout(Duration::from_secs(5), closing)
            .await
            .expect("走完以后关得上")
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn prompts_queue_while_closed_and_go_through_when_reopened() {
        let gate = PromptGate::default();
        let closed = gate.close().await.unwrap();
        assert!(gate.is_closed());
        let waiting = tokio::spawn({
            let gate = gate.clone();
            async move { gate.enter().await.map(drop) }
        });
        tokio::time::sleep(SHORT).await;
        assert!(!waiting.is_finished(), "交接中新来的排着等，不报错");
        // 交接中止：闸门打开，排着的照常发出去。
        drop(closed);
        let result = tokio::time::timeout(Duration::from_secs(5), waiting)
            .await
            .expect("打开以后放行")
            .unwrap();
        assert!(result.is_ok(), "{result:?}");
        assert!(!gate.is_closed());
    }

    /// 排太久（交接还在等回合）：回 `TurnInProgress`，不等到网页请求超时。
    #[tokio::test]
    async fn a_prompt_queued_too_long_is_bounced_not_timed_out() {
        assert!(QUEUE_WAIT < Duration::from_secs(60), "要比网页请求的超时短");
        let gate = PromptGate::default();
        let _closed = gate.close().await.unwrap();
        let result = tokio::time::timeout(Duration::from_secs(5), gate.enter_within(SHORT))
            .await
            .expect("排到点要回来，不能一直挂着");
        assert!(
            matches!(result, Err(AcpError::TurnInProgress)),
            "{result:?}"
        );
        // 排到点走了，不算在里面：交接那边照样能往下走。
        assert_eq!(gate.lock().in_flight, 0);
    }

    #[tokio::test]
    async fn committing_bounces_queued_and_later_prompts_as_turn_in_progress() {
        let gate = PromptGate::default();
        let closed = gate.close().await.unwrap();
        let waiting = tokio::spawn({
            let gate = gate.clone();
            async move { gate.enter().await.map(drop) }
        });
        tokio::time::sleep(SHORT).await;
        closed.commit();
        let result = tokio::time::timeout(Duration::from_secs(5), waiting)
            .await
            .expect("换程序前排着的要明确回「没送达」")
            .unwrap();
        assert!(
            matches!(result, Err(AcpError::TurnInProgress)),
            "{result:?}"
        );
        assert!(matches!(gate.enter().await, Err(AcpError::TurnInProgress)));
        // 换程序失败、回滚：重新接消息。
        drop(closed);
        assert!(gate.enter().await.is_ok());
    }

    #[tokio::test]
    async fn only_one_handoff_at_a_time() {
        let gate = PromptGate::default();
        let closed = gate.close().await.unwrap();
        assert_eq!(gate.close().await.err(), Some(HandoffAlreadyRunning));
        drop(closed);
        assert!(gate.close().await.is_ok());
    }

    /// 连接管理器发消息的入口走这个闸门：交接中排着等，要换程序时回 `TurnInProgress`
    /// （网页据此把消息放回排队区），交接中止以后照常往下走。
    #[tokio::test]
    async fn the_connection_managers_prompt_entry_waits_at_the_gate() {
        let manager = crate::acp::manager::ConnectionManager::new();
        let closed = manager.prompt_gate().close().await.unwrap();
        let send = |manager: crate::acp::manager::ConnectionManager| {
            tokio::spawn(async move {
                manager
                    .send_prompt(
                        "no-such-connection",
                        vec![crate::acp::types::PromptInputBlock::Text {
                            text: "hi".to_string(),
                        }],
                    )
                    .await
            })
        };

        let queued = send(manager.clone_ref());
        tokio::time::sleep(SHORT).await;
        assert!(!queued.is_finished(), "交接中发来的消息排着等");
        closed.commit();
        let bounced = tokio::time::timeout(Duration::from_secs(5), queued)
            .await
            .unwrap()
            .unwrap();
        assert!(
            matches!(bounced, Err(AcpError::TurnInProgress)),
            "{bounced:?}"
        );

        // 回滚：闸门打开，照常往下走（这里连接不存在，走到查连接那一步）。
        drop(closed);
        let after = send(manager.clone_ref()).await.unwrap();
        assert!(
            matches!(after, Err(AcpError::ConnectionNotFound(_))),
            "{after:?}"
        );
    }

    /// 停机（#2177）：排着的、之后来的都回 `TurnInProgress`；正在做的交接回滚也不再打开。
    #[tokio::test]
    async fn shutting_for_exit_bounces_prompts_and_stays_shut() {
        let gate = PromptGate::default();
        let closed = gate.close().await.unwrap();
        let waiting = tokio::spawn({
            let gate = gate.clone();
            async move { gate.enter().await.map(drop) }
        });
        tokio::time::sleep(SHORT).await;
        gate.shut_for_exit(SHORT).await;
        let result = tokio::time::timeout(Duration::from_secs(5), waiting)
            .await
            .unwrap()
            .unwrap();
        assert!(
            matches!(result, Err(AcpError::TurnInProgress)),
            "{result:?}"
        );
        drop(closed);
        assert!(gate.is_closed(), "停机以后交接回滚也不能把闸门打开");
        assert!(matches!(gate.enter().await, Err(AcpError::TurnInProgress)));
    }

    /// 停机时手里拿着通行证的：等它走完再往下（最多 `limit`），等不到也不挂着。
    #[tokio::test]
    async fn shutting_for_exit_waits_for_prompts_inside_but_not_forever() {
        let gate = PromptGate::default();
        let pass = gate.enter().await.unwrap();
        let shutting = tokio::spawn({
            let gate = gate.clone();
            async move { gate.shut_for_exit(Duration::from_secs(5)).await }
        });
        tokio::time::sleep(SHORT).await;
        assert!(!shutting.is_finished(), "拿着通行证的没走完，要等");
        drop(pass);
        tokio::time::timeout(Duration::from_secs(5), shutting)
            .await
            .expect("走完以后往下走")
            .unwrap();

        let gate = PromptGate::default();
        let _stuck = gate.enter().await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), gate.shut_for_exit(SHORT))
            .await
            .expect("等到点就往下走");
    }

    #[tokio::test]
    async fn a_dropped_close_reopens_the_gate() {
        let gate = PromptGate::default();
        let pass = gate.enter().await.unwrap();
        let closing = gate.close();
        // 等的过程中被丢掉（比如调用方被取消）：闸门不能一直关着。
        assert!(tokio::time::timeout(SHORT, closing).await.is_err());
        assert!(!gate.is_closed());
        drop(pass);
        assert!(gate.close().await.is_ok());
    }
}
