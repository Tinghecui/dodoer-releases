//! The running half of auto-resume: watches the in-process event bus, feeds
//! the [`Tracker`], and when a wait is over sends the "continue" message into
//! the same conversation through the ordinary prompt path, so it shows in the
//! transcript like any other message.
//!
//! The windows learn about each wait from [`AUTO_RESUME_EVENT`]; a reloaded
//! window asks [`AutoResume::pending`].

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde::Serialize;
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::Mutex;

use super::policy::{Claim, Decision, Pending, Policy, Tracker};
use super::settings::load_auto_resume_settings;
use crate::acp::error::AcpError;
use crate::acp::internal_bus::InternalEventBus;
use crate::acp::manager::auto_resume_send::Expect;
use crate::acp::manager::ConnectionManager;
use crate::acp::types::{AcpEvent, ConnectionStatus, EventEnvelope, PromptInputBlock};
use crate::db::AppDatabase;
use crate::web::event_bridge::{emit_event, EventEmitter};

/// The message sent to continue, the wording the issue proposes.
pub const RESUME_MESSAGE: &str = "上一轮因服务暂时不可用中断，请从中断处继续。";
/// The client message id of every auto-resume message starts with this, for
/// people reading logs. Its echo is told apart from the user's messages by
/// the full id the tracker recorded, never by this prefix.
pub const RESUME_MESSAGE_ID_PREFIX: &str = "auto-resume-";
/// One event for every change of a wait.
pub const AUTO_RESUME_EVENT: &str = "acp://auto-resume";

static SERVICE: OnceLock<Arc<AutoResume>> = OnceLock::new();

/// The process's auto-resume service, once [`start`] has run.
pub fn service() -> Option<Arc<AutoResume>> {
    SERVICE.get().cloned()
}

/// What a window is told.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum AutoResumeState {
    /// A "continue" goes out at `due_at_ms` unless cancelled.
    Scheduled {
        attempt: u32,
        max_attempts: u32,
        delay_ms: u64,
        due_at_ms: u64,
        failure_title: String,
    },
    /// The "continue" went out.
    Sent { attempt: u32 },
    /// No "continue" will go out; `reason` says why.
    Cleared { reason: ClearReason },
    /// Temporary again, but a cap was reached after `attempts` resumes.
    Exhausted { attempts: u32 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ClearReason {
    /// The user pressed cancel.
    Cancelled,
    /// The user sent a message of their own.
    UserMessage,
    /// A turn was already running when the wait ended, or one the agent
    /// started itself ended during the wait.
    Busy,
    /// The model declined to answer: a "continue" would only ask again.
    Refusal,
    /// The connection is gone.
    Disconnected,
    /// The send was refused.
    SendFailed,
    /// Auto-resume was switched off in the settings.
    Disabled,
    /// Events were missed, so a message or turn since may have gone unseen.
    EventsMissed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AutoResumeUpdate {
    pub connection_id: String,
    pub conversation_id: Option<i32>,
    #[serde(flatten)]
    pub state: AutoResumeState,
}

pub struct AutoResume {
    manager: ConnectionManager,
    db: AppDatabase,
    emitter: EventEmitter,
    tracker: Mutex<Tracker>,
    /// Epoch milliseconds now; a fixed clock in tests.
    clock: fn() -> u64,
}

impl AutoResume {
    pub fn new(manager: ConnectionManager, db: AppDatabase, emitter: EventEmitter) -> Self {
        Self {
            manager,
            db,
            emitter,
            tracker: Mutex::new(Tracker::default()),
            clock: crate::acp_transcript::now_epoch_ms,
        }
    }

    #[cfg(test)]
    pub(super) fn with_clock(mut self, clock: fn() -> u64) -> Self {
        self.clock = clock;
        self
    }

    /// Stop the wait on `connection_id`. True when one was waiting.
    pub async fn cancel(&self, connection_id: &str) -> bool {
        let mut tracker = self.tracker.lock().await;
        let stopped = tracker.cancel(connection_id);
        if stopped.is_some() {
            self.announce(
                connection_id,
                AutoResumeState::Cleared {
                    reason: ClearReason::Cancelled,
                },
            )
            .await;
        }
        stopped.is_some()
    }

    /// Auto-resume was switched off: stop every wait, including a resume
    /// already taken for sending (it checks the tracker before it goes out).
    pub async fn stop_all(&self) {
        self.stop_all_for(ClearReason::Disabled).await;
    }

    /// The settings were saved, still on: a resume not sent yet that the new
    /// caps no longer allow, including one waiting for its prompt lock or
    /// channel room, ends now instead of going out under the old caps.
    pub async fn apply_caps(&self, policy: &Policy) {
        let mut tracker = self.tracker.lock().await;
        self.apply_caps_locked(&mut tracker, policy).await;
    }

    /// Save the settings: `write` runs under the tracker lock and, once it
    /// succeeds, every wait is brought in line with `policy` (`None` when
    /// switched off) before the lock is let go. A turn end and a send read
    /// the settings under the same lock, so no wait is scheduled or sent by
    /// settings a save has already replaced.
    pub async fn save_settings<E>(
        &self,
        policy: Option<Policy>,
        write: impl std::future::Future<Output = Result<(), E>>,
    ) -> Result<(), E> {
        let mut tracker = self.tracker.lock().await;
        write.await?;
        match policy {
            Some(policy) => self.apply_caps_locked(&mut tracker, &policy).await,
            None => {
                // A turn that ended before this, its end not read yet, is
                // never continued, even if switched on again meanwhile.
                let mut ended = Vec::new();
                for info in self.manager.list_connections().await {
                    if let Some(state) = self.manager.get_state(&info.id).await {
                        let turns_completed = state.read().await.turns_completed;
                        ended.push((info.id, turns_completed));
                    }
                }
                for conn in tracker.switched_off(ended) {
                    self.announce(
                        &conn,
                        AutoResumeState::Cleared {
                            reason: ClearReason::Disabled,
                        },
                    )
                    .await;
                }
            }
        }
        Ok(())
    }

    async fn apply_caps_locked(&self, tracker: &mut Tracker, policy: &Policy) {
        let now = (self.clock)();
        for (conn, attempts) in tracker.tighten(policy, now) {
            tracing::info!(
                connection_id = conn.as_str(),
                attempts,
                "[auto-resume] the caps were lowered below this wait; stopping"
            );
            self.announce(&conn, AutoResumeState::Exhausted { attempts })
                .await;
        }
    }

    pub(super) async fn stop_all_for(&self, reason: ClearReason) {
        let mut tracker = self.tracker.lock().await;
        let stopped = match reason {
            ClearReason::EventsMissed => tracker.halt_all(),
            _ => tracker.stop_all(),
        };
        for conn in stopped {
            self.announce(&conn, AutoResumeState::Cleared { reason })
                .await;
        }
    }

    /// Whether a resume is waiting on `connection_id`, or taken and not
    /// stopped. Automations and work tasks hold their run while it is.
    pub async fn is_waiting(&self, connection_id: &str) -> bool {
        self.tracker.lock().await.is_waiting(connection_id)
    }

    /// Every wait still running, as the windows were told about it.
    pub async fn pending(&self) -> Vec<AutoResumeUpdate> {
        // Read under the lock, as the announcements are made: a wait that
        // stops meanwhile is told after this answer, never before it.
        let tracker = self.tracker.lock().await;
        let pending = tracker.pending();
        let mut updates = Vec::with_capacity(pending.len());
        for (conn, p) in pending {
            let conversation_id = self.conversation_of(&conn).await;
            updates.push(AutoResumeUpdate {
                connection_id: conn,
                conversation_id,
                state: scheduled(&p),
            });
        }
        updates
    }

    /// Act on one bus event.
    pub async fn on_event(&self, env: &EventEnvelope) {
        let conn = env.connection_id.as_str();
        match &env.payload {
            AcpEvent::SessionFailure { record } => {
                self.tracker.lock().await.note_failure(conn, record);
            }
            AcpEvent::UserMessage { message_id, .. } => {
                let mut tracker = self.tracker.lock().await;
                if tracker.is_own_message(conn, message_id) {
                    // Announced from here, not by the send: this echo comes
                    // before any event of the turn it starts, so "sent" is
                    // always told before a next "scheduled".
                    if let Some(attempt) = tracker.resume_started(conn) {
                        self.announce(conn, AutoResumeState::Sent { attempt }).await;
                    }
                } else if tracker.user_message(conn).is_some() {
                    self.announce(
                        conn,
                        AutoResumeState::Cleared {
                            reason: ClearReason::UserMessage,
                        },
                    )
                    .await;
                }
            }
            AcpEvent::StatusChanged {
                status: ConnectionStatus::Disconnected | ConnectionStatus::Error,
            } => {
                let mut tracker = self.tracker.lock().await;
                if tracker.forget(conn).is_some() {
                    self.announce(
                        conn,
                        AutoResumeState::Cleared {
                            reason: ClearReason::Disconnected,
                        },
                    )
                    .await;
                }
            }
            // The user stopped the turn: whatever failed in it, they chose to
            // stop, so the run ends and no resume follows.
            AcpEvent::TurnComplete { stop_reason, .. } if stop_reason == "cancelled" => {
                let mut tracker = self.tracker.lock().await;
                if tracker.stop(conn).is_some() {
                    self.announce(
                        conn,
                        AutoResumeState::Cleared {
                            reason: ClearReason::Cancelled,
                        },
                    )
                    .await;
                }
            }
            // The model declined to answer: whatever failed before in the
            // turn, a "continue" would only ask again, so the run ends.
            AcpEvent::TurnComplete { stop_reason, .. } if stop_reason == "refusal" => {
                let mut tracker = self.tracker.lock().await;
                if tracker.stop(conn).is_some() {
                    self.announce(
                        conn,
                        AutoResumeState::Cleared {
                            reason: ClearReason::Refusal,
                        },
                    )
                    .await;
                }
            }
            AcpEvent::TurnComplete { .. } => self.on_turn_end(conn).await,
            _ => {}
        }
    }

    async fn on_turn_end(&self, conn: &str) {
        // The settings are read under the tracker lock a save holds while it
        // writes and applies them: the wait is scheduled by the settings that
        // stand when it is told, never by ones a save already replaced.
        let mut tracker = self.tracker.lock().await;
        let resumable = self.resumable(conn).await;
        let policy = if resumable.is_some() {
            self.current_policy().await
        } else {
            None
        };
        let now = (self.clock)();
        // The time cap counts from when the turn ended, not from this read:
        // the machine may have slept between the two.
        let (turns_completed, ended_at) = resumable.unwrap_or((0, None));
        let decision = tracker.turn_ended_at(
            conn,
            policy.as_ref(),
            ended_at.unwrap_or(now),
            now,
            turns_completed,
        );
        match decision {
            Decision::Schedule(pending) => {
                tracing::info!(
                    connection_id = conn,
                    attempt = pending.attempt,
                    delay_ms = pending.delay_ms,
                    "[auto-resume] turn ended on a temporary failure; continuing after the wait"
                );
                self.announce(conn, scheduled(&pending)).await;
            }
            Decision::Exhausted { attempts } => {
                tracing::info!(
                    connection_id = conn,
                    attempts,
                    "[auto-resume] temporary failure again, but the cap is reached; stopping"
                );
                self.announce(conn, AutoResumeState::Exhausted { attempts })
                    .await;
            }
            // Another turn ran and ended while the resume waited.
            Decision::Dropped(_) => {
                self.announce(
                    conn,
                    AutoResumeState::Cleared {
                        reason: ClearReason::Busy,
                    },
                )
                .await;
            }
            Decision::Nothing => {}
        }
    }

    /// The connection's count of ended turns and when the last one ended
    /// (epoch milliseconds), when its turns are the user's to continue and
    /// none has started since this one ended. A `dodoer-cli run` drives its
    /// own turns and reads the turn end itself.
    async fn resumable(&self, conn: &str) -> Option<(u64, Option<u64>)> {
        let state = self.manager.get_state(conn).await?;
        let s = state.read().await;
        let free = s.conversation_id.is_some() && s.cli_run.is_none() && !s.turn_in_flight;
        let ended_at = s
            .turn_ended_at
            .map(|at| at.timestamp_millis().max(0) as u64);
        free.then_some((s.turns_completed, ended_at))
    }

    /// Send every resume whose wait is over.
    pub async fn fire_due(&self, now_ms: u64) {
        let due = self.tracker.lock().await.take_due(now_ms);
        self.fire_all(due).await;
    }

    /// Send these resumes side by side: one connection whose send waits
    /// (for its prompt lock or channel room) holds up none of the others.
    pub(super) async fn fire_all(&self, due: Vec<(String, Pending)>) {
        futures::future::join_all(due.iter().map(|(conn, pending)| self.fire(conn, pending))).await;
    }

    /// The settings as they stand now; `None` when off or unreadable.
    async fn current_policy(&self) -> Option<Policy> {
        match load_auto_resume_settings(&self.db.conn).await {
            Ok(settings) => settings.policy(),
            Err(e) => {
                tracing::warn!("[auto-resume] could not read the settings: {e}");
                None
            }
        }
    }

    async fn fire(&self, conn: &str, pending: &Pending) {
        let Some(state) = self.manager.get_state(conn).await else {
            self.give_up(conn, pending.id, ClearReason::Disconnected)
                .await;
            return;
        };
        {
            let s = state.read().await;
            if matches!(
                s.status,
                ConnectionStatus::Disconnected | ConnectionStatus::Error
            ) {
                drop(s);
                self.give_up(conn, pending.id, ClearReason::Disconnected)
                    .await;
                return;
            }
            if s.turn_in_flight
                || s.status == ConnectionStatus::Prompting
                || s.turns_completed != pending.turns_completed
            {
                drop(s);
                self.give_up(conn, pending.id, ClearReason::Busy).await;
                return;
            }
        }
        let message_id = format!("{RESUME_MESSAGE_ID_PREFIX}{}", uuid::Uuid::new_v4());
        // Held only for reading the settings and the claim, as a save holds
        // it while it writes and applies them. During the send a cancel, a
        // user message or switching off settles the gate instead: the send
        // checks it at the enqueue, and exactly one of the two wins.
        let mut tracker = self.tracker.lock().await;
        // Switched off while it waited (the settings write also stops every
        // wait; this covers a resume already taken when that happened).
        // Caps lowered while it waited are checked by the claim below.
        let Some(policy) = self.current_policy().await else {
            if tracker.stop_if(conn, pending.id).is_some() {
                self.announce(
                    conn,
                    AutoResumeState::Cleared {
                        reason: ClearReason::Disabled,
                    },
                )
                .await;
            }
            return;
        };
        // The time now, not when the batch was taken: reading the settings
        // takes time. Checked again by the send, at the enqueue itself.
        let now_ms = (self.clock)();
        let claim = tracker.claim_send(conn, pending.id, now_ms, &message_id, &policy);
        let (gate, deadline_ms) = match claim {
            Claim::Go(gate, deadline_ms) => {
                drop(tracker);
                (gate, deadline_ms)
            }
            Claim::Gone => return,
            Claim::Expired { attempts } => {
                tracing::info!(
                    connection_id = conn,
                    attempts,
                    "[auto-resume] the wait outlasted the attempt or time cap; stopping"
                );
                self.announce(conn, AutoResumeState::Exhausted { attempts })
                    .await;
                return;
            }
        };
        // The conversation is already linked (checked when the wait began).
        // Checked again under the prompt lock: a turn that started and ended
        // since the failure (one whose events this loop has not read yet)
        // moved `turns_completed`, and the send is refused.
        // A cap lowered during the send is set on the gate.
        let lowered = gate.clone();
        let sent = self
            .manager
            .send_prompt_if_no_turn_since(
                &self.db,
                conn,
                vec![PromptInputBlock::Text {
                    text: RESUME_MESSAGE.to_string(),
                }],
                message_id,
                Expect {
                    turns_completed: pending.turns_completed,
                    deadline_ms,
                    gate,
                },
            )
            .await;
        // A failed send leaves the gate open, so stopping the run below
        // settles it; one a cancel already stopped was announced there.
        match sent {
            // "Sent" is announced when its echo is read (see `on_event`).
            Ok(_) => tracing::info!(
                connection_id = conn,
                attempt = pending.attempt,
                "[auto-resume] sent the continue message"
            ),
            Err(AcpError::TurnInProgress) => {
                self.give_up(conn, pending.id, ClearReason::Busy).await
            }
            Err(AcpError::ConnectionNotFound(_)) => {
                self.give_up(conn, pending.id, ClearReason::Disconnected)
                    .await
            }
            Err(_) if (self.clock)() > deadline_ms.min(lowered.deadline_ms()) => {
                let mut tracker = self.tracker.lock().await;
                if tracker.stop_if(conn, pending.id).is_none() {
                    return;
                }
                tracing::info!(
                    connection_id = conn,
                    "[auto-resume] the time cap passed while the send waited; stopping"
                );
                self.announce(
                    conn,
                    AutoResumeState::Exhausted {
                        attempts: pending.attempt - 1,
                    },
                )
                .await;
            }
            Err(e) => {
                tracing::warn!(connection_id = conn, "[auto-resume] send failed: {e}");
                self.give_up(conn, pending.id, ClearReason::SendFailed)
                    .await;
            }
        }
    }

    /// Stop the run resume `id` belongs to, and say so, unless something
    /// else stopped it first or a newer wait has replaced it.
    async fn give_up(&self, conn: &str, id: u64, reason: ClearReason) {
        let mut tracker = self.tracker.lock().await;
        if tracker.stop_if(conn, id).is_some() {
            self.announce(conn, AutoResumeState::Cleared { reason })
                .await;
        }
    }

    async fn conversation_of(&self, conn: &str) -> Option<i32> {
        match self.manager.get_state(conn).await {
            Some(state) => state.read().await.conversation_id,
            None => None,
        }
    }

    /// Tell the windows about a change. Called with the tracker lock still
    /// held from that change, so the windows hear of changes in the order
    /// they happened: a "cleared" never overtakes the "scheduled" it ends.
    /// (Nothing holding a connection's state waits for the tracker, so
    /// reading the conversation here cannot deadlock.)
    async fn announce(&self, conn: &str, state: AutoResumeState) {
        let update = AutoResumeUpdate {
            connection_id: conn.to_string(),
            conversation_id: self.conversation_of(conn).await,
            state,
        };
        emit_event(&self.emitter, AUTO_RESUME_EVENT, update);
    }

    async fn next_wait(&self) -> Option<Duration> {
        let due = self.tracker.lock().await.next_due_ms()?;
        let now = crate::acp_transcript::now_epoch_ms();
        Some(Duration::from_millis(due.saturating_sub(now)))
    }
}

fn scheduled(p: &Pending) -> AutoResumeState {
    AutoResumeState::Scheduled {
        attempt: p.attempt,
        max_attempts: p.max_attempts,
        delay_ms: p.delay_ms,
        due_at_ms: p.due_at_ms,
        failure_title: p.failure_title.clone(),
    }
}

/// Publish the service and return its loop for the caller to spawn. One per
/// process: a second call returns `None`.
pub fn start(
    manager: ConnectionManager,
    db: AppDatabase,
    emitter: EventEmitter,
    bus: Arc<InternalEventBus>,
) -> Option<impl std::future::Future<Output = ()> + Send + 'static> {
    let service = Arc::new(AutoResume::new(manager, db, emitter));
    SERVICE.set(service.clone()).ok()?;
    // Subscribed here, before the caller spawns the loop, so no turn end
    // between the two is missed.
    let rx = bus.subscribe();
    Some(run(service, rx))
}

pub(super) async fn run(
    service: Arc<AutoResume>,
    mut rx: tokio::sync::broadcast::Receiver<Arc<EventEnvelope>>,
) {
    loop {
        // Due resumes go out between events, so other conversations' steady
        // output cannot hold one back past its time cap. Order does not
        // decide whether it may go: the send itself checks, under the prompt
        // lock, that no turn has run since the failure.
        let wait = service.next_wait().await;
        if wait == Some(Duration::ZERO) {
            spawn_due(&service).await;
            continue;
        }
        tokio::select! {
            biased;
            received = rx.recv() => match received {
                Ok(env) => service.on_event(&env).await,
                Err(RecvError::Lagged(n)) => {
                    // A missed user message or turn end could leave a wait
                    // that should have stopped, or a failure note that
                    // belongs to another turn: drop them all, and start no
                    // new run on those connections until the user writes.
                    tracing::warn!("[auto-resume] missed {n} events; stopping every wait");
                    service.stop_all_for(ClearReason::EventsMissed).await;
                }
                Err(RecvError::Closed) => break,
            },
            _ = sleep_or_forever(wait) => spawn_due(&service).await,
        }
    }
}

/// Take the due resumes off the wait list here, then send them on their
/// own task: the loop goes back to reading events (cancels, user messages)
/// while a send waits.
async fn spawn_due(service: &Arc<AutoResume>) {
    let due = service
        .tracker
        .lock()
        .await
        .take_due(crate::acp_transcript::now_epoch_ms());
    if due.is_empty() {
        return;
    }
    let service = service.clone();
    tokio::spawn(async move { service.fire_all(due).await });
}

async fn sleep_or_forever(wait: Option<Duration>) {
    match wait {
        Some(wait) => tokio::time::sleep(wait).await,
        None => std::future::pending().await,
    }
}
