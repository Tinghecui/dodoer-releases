//! A run whose turn ended on a temporary API failure (#1192): held, its
//! connection kept, while auto-resume continues it in the same conversation;
//! failed, not succeeded, once that gives up or the turn ended on any other
//! terminal failure. See [`crate::auto_resume::unattended`].

use std::collections::HashMap;

use tokio::sync::Mutex;

use super::{classify_stop_reason, AutomationEngine};
use crate::auto_resume::unattended::{check_hold, read_turn_end, Hold, HoldState, TurnEnd};
use crate::db::service::automation_service;
use crate::models::AutomationRunStatus;
use crate::web::event_bridge::AutomationChange;

/// Held runs by connection id.
pub(super) type Holds = Mutex<HashMap<String, Hold>>;

impl AutomationEngine {
    /// The turn on `conn_id` ended. When auto-resume will continue it, hold
    /// the run: still in the index, connection up, nothing settled. True then.
    pub(super) async fn hold_for_resume(
        &self,
        conn_id: &str,
        run_id: i32,
        stop_reason: &str,
    ) -> bool {
        match read_turn_end(&self.manager, &self.db, conn_id, stop_reason).await {
            TurnEnd::Resume(hold) => {
                tracing::info!(
                    "[automation] run {run_id}: turn ended on a temporary failure ({}); \
                     waiting for auto-resume",
                    hold.failure
                );
                self.resume_holds
                    .lock()
                    .await
                    .insert(conn_id.to_string(), hold);
                true
            }
            TurnEnd::GaveUp(_) | TurnEnd::Failed(_) | TurnEnd::Clean => {
                self.resume_holds.lock().await.remove(conn_id);
                false
            }
        }
    }

    /// The run's status and error for a turn that ended with `stop_reason`
    /// and is not held: a turn that ended "well" on a terminal failure (an
    /// API error the agent gave up on, resumes that gave up) failed.
    pub(super) async fn turn_outcome(
        &self,
        conn_id: &str,
        stop_reason: &str,
    ) -> (AutomationRunStatus, &'static str, Option<String>) {
        let (status, status_str) = classify_stop_reason(stop_reason);
        match status {
            AutomationRunStatus::Succeeded => {
                match read_turn_end(&self.manager, &self.db, conn_id, stop_reason).await {
                    // Held runs never get here; a resumable end read now
                    // (switched on meanwhile) is still a failed turn.
                    TurnEnd::GaveUp(error) | TurnEnd::Failed(error) => {
                        (AutomationRunStatus::Failed, "failed", Some(error))
                    }
                    TurnEnd::Resume(hold) => (
                        AutomationRunStatus::Failed,
                        "failed",
                        Some(hold.gave_up_error()),
                    ),
                    TurnEnd::Clean => (status, status_str, None),
                }
            }
            AutomationRunStatus::Failed => (
                status,
                status_str,
                Some(format!("agent stopped: {stop_reason}")),
            ),
            _ => (status, status_str, None),
        }
    }

    /// From the reconcile sweep, for an owned run: true when the run is held
    /// (the sweep leaves it alone), after failing it here if auto-resume gave
    /// up or its connection is gone.
    pub(super) async fn check_resume_hold(
        &self,
        conn_id: &str,
        run_id: i32,
        automation_id: i32,
    ) -> bool {
        let mut holds = self.resume_holds.lock().await;
        let Some(hold) = holds.get_mut(conn_id) else {
            return false;
        };
        if check_hold(&self.manager, conn_id, hold).await == HoldState::Going {
            return true;
        }
        let error = hold.gave_up_error();
        holds.remove(conn_id);
        drop(holds);
        // Whoever takes the entry out of the index settles the run.
        if self.index.lock().await.remove(conn_id).is_none() {
            return true;
        }
        tracing::info!("[automation] run {run_id}: {error}");
        let summary = self.capture_summary(conn_id).await;
        let settled = automation_service::settle_run(
            &self.db.conn,
            run_id,
            AutomationRunStatus::Failed,
            None,
            Some(error),
            summary,
        )
        .await;
        let _ = self.manager.disconnect(conn_id).await;
        if let Ok(true) = settled {
            self.emit(AutomationChange::RunSettled {
                automation_id,
                run_id,
                status: "failed".to_string(),
            });
        }
        true
    }
}

#[cfg(test)]
#[path = "resume_hold_tests.rs"]
mod tests;
