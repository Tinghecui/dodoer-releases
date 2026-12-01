//! The send auto-resume (#1192) uses: an ordinary linked prompt that goes
//! out only if no turn has ended since the failed one and the run's time cap
//! has not passed, checked under the connection's prompt lock so no other
//! prompt can slip in between; checked once more at the enqueue itself,
//! which may wait for room on the command channel. A cancel or the time cap
//! wakes those waits (the prompt lock, the channel room) instead of letting
//! the send sit in them until they clear; so does a time cap lowered while
//! the send waits (the settings were saved), which then counts in place of
//! the one the send started with.

use std::future::Future;
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::Notify;

use super::ConnectionManager;
use crate::acp::error::AcpError;
use crate::acp::session_state::SessionState;
use crate::acp::types::{ConnectionStatus, PromptInputBlock};
use crate::db::AppDatabase;

/// The text of the error a send past its time cap gets.
pub const PAST_DEADLINE: &str = "auto-resume: past the time cap";
/// The text of the error a send gets when a cancel or stop got there first.
pub const STOPPED: &str = "auto-resume: stopped before it went out";

/// Settles, exactly once, whether one resume went out or was stopped: the
/// send flips it at the moment the prompt is committed to the connection,
/// a cancel flips it any time before. Whichever comes first wins; the
/// other sees it lost. It also carries a time cap lowered after the send
/// began (see [`SendGate::lower_deadline`]).
#[derive(Debug, Clone, Default)]
pub struct SendGate(Arc<GateInner>);

#[derive(Debug)]
struct GateInner {
    state: AtomicU8,
    /// Woken by a stop and by a lowered time cap.
    wake: Notify,
    /// Epoch milliseconds; `u64::MAX` until a lower cap is set.
    deadline_ms: AtomicU64,
}

impl Default for GateInner {
    fn default() -> Self {
        Self {
            state: AtomicU8::new(OPEN),
            wake: Notify::new(),
            deadline_ms: AtomicU64::new(u64::MAX),
        }
    }
}

const OPEN: u8 = 0;
const SENT: u8 = 1;
const STOPPED_STATE: u8 = 2;

impl SendGate {
    fn flip(&self, to: u8) -> bool {
        self.0
            .state
            .compare_exchange(OPEN, to, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    /// Stop the resume, waking a send that waits on the way. False when it
    /// has already gone out.
    pub fn stop(&self) -> bool {
        if self.flip(STOPPED_STATE) {
            self.0.wake.notify_waiters();
            return true;
        }
        self.stopped()
    }

    /// Whether a stop won.
    pub fn stopped(&self) -> bool {
        self.0.state.load(Ordering::Acquire) == STOPPED_STATE
    }

    /// Whether the send won.
    pub fn sent(&self) -> bool {
        self.0.state.load(Ordering::Acquire) == SENT
    }

    /// Lower the time cap a send through this gate must go out by, waking
    /// a send that waits on the way so it counts the new one. A higher cap
    /// changes nothing: the lower of the two always counts.
    pub fn lower_deadline(&self, deadline_ms: u64) {
        let before = self.0.deadline_ms.fetch_min(deadline_ms, Ordering::AcqRel);
        if deadline_ms < before {
            self.0.wake.notify_waiters();
        }
    }

    /// The lowest time cap set through [`SendGate::lower_deadline`].
    pub fn deadline_ms(&self) -> u64 {
        self.0.deadline_ms.load(Ordering::Acquire)
    }
}

impl PartialEq for SendGate {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl Eq for SendGate {}

/// What an auto-resume send must still find on the connection.
#[derive(Debug, Clone)]
pub struct Expect {
    /// `SessionState::turns_completed` right after the failed turn.
    pub turns_completed: u64,
    /// Epoch milliseconds after which the send must not go out.
    pub deadline_ms: u64,
    pub gate: SendGate,
}

impl Expect {
    /// The time cap in force: the one the send started with, or a lower one
    /// set on its gate since.
    pub fn deadline_ms(&self) -> u64 {
        self.deadline_ms.min(self.gate.deadline_ms())
    }

    /// The checks alone, before the send does anything visible:
    /// [`AcpError::ConnectionNotFound`] when the connection has dropped or
    /// failed (its status is set before the event saying so reaches the
    /// auto-resume service, so the send may be the first to see it);
    /// [`AcpError::TurnInProgress`] when a turn has ended since or the agent
    /// is running one it started itself; a protocol error reading
    /// [`PAST_DEADLINE`] or [`STOPPED`] otherwise.
    pub(super) fn check(&self, s: &SessionState) -> Result<(), AcpError> {
        if matches!(
            s.status,
            ConnectionStatus::Disconnected | ConnectionStatus::Error
        ) {
            return Err(AcpError::ConnectionNotFound(s.connection_id.clone()));
        }
        if s.turns_completed != self.turns_completed
            || s.agent_initiated_turn
            || s.status == ConnectionStatus::Prompting
        {
            return Err(AcpError::TurnInProgress);
        }
        if crate::acp_transcript::now_epoch_ms() > self.deadline_ms() {
            return Err(AcpError::protocol(PAST_DEADLINE));
        }
        if self.gate.stopped() {
            return Err(AcpError::protocol(STOPPED));
        }
        Ok(())
    }

    /// The checks again at the enqueue itself (under the state lock, after
    /// any wait for channel room), then the gate: past this the prompt goes.
    pub(super) fn admit(&self, s: &SessionState) -> Result<(), AcpError> {
        self.check(s)?;
        if !self.gate.flip(SENT) {
            return Err(AcpError::protocol(STOPPED));
        }
        Ok(())
    }
}

/// Await `wait` (the prompt lock, room on the command channel); for an
/// auto-resume, give up as soon as it is stopped or its time cap passes,
/// with the error [`Expect::check`] would give. A time cap lowered during
/// the wait counts from then on.
pub(super) async fn wait_unless_stopped<T>(
    expect: Option<&Expect>,
    wait: impl Future<Output = T>,
) -> Result<T, AcpError> {
    let Some(e) = expect else {
        return Ok(wait.await);
    };
    tokio::pin!(wait);
    loop {
        // Listening before reading the gate: a stop or a lower cap set in
        // between still wakes this wait.
        let woken = e.gate.0.wake.notified();
        tokio::pin!(woken);
        woken.as_mut().enable();
        if e.gate.stopped() {
            return Err(AcpError::protocol(STOPPED));
        }
        let left = e
            .deadline_ms()
            .saturating_sub(crate::acp_transcript::now_epoch_ms());
        tokio::select! {
            biased;
            _ = &mut woken => continue,
            _ = tokio::time::sleep(Duration::from_millis(left)) => {
                return Err(AcpError::protocol(PAST_DEADLINE));
            }
            v = &mut wait => return Ok(v),
        }
    }
}

impl ConnectionManager {
    /// Send `blocks` into the conversation `conn_id` is linked to, under
    /// `client_message_id`, only while no turn is in flight and `expect`
    /// still holds. Otherwise an error, with nothing sent, recorded or held:
    /// [`AcpError::TurnInProgress`] for a newer turn, a protocol error for a
    /// passed cap.
    pub async fn send_prompt_if_no_turn_since(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
        client_message_id: String,
        expect: Expect,
    ) -> Result<Option<i32>, AcpError> {
        self.send_prompt_linked_full(
            db,
            conn_id,
            blocks,
            None,
            None,
            None,
            Some(client_message_id),
            Vec::new(),
            Some(expect),
            // #1993：自动续跑是 codeg 自己发的，不算用户亲自发的话。
            false,
        )
        .await
    }
}
