//! A task run whose turn ended on a temporary API failure (#1192): held,
//! its connection kept, while auto-resume continues it in the same
//! conversation; failed, not sent to review, once that gives up. See
//! [`crate::auto_resume::unattended`].

use std::collections::HashMap;
use std::sync::Arc;

use tokio::sync::Mutex;

use super::TaskEngine;
use crate::auto_resume::unattended::{check_hold, read_turn_end, Hold, HoldState, TurnEnd};
use crate::db::entities::work_task::WorkTaskStatus;
use crate::db::service::work_task_service;

/// A held run, by connection id.
pub(super) enum Held {
    /// Auto-resume is continuing it.
    Waiting(Hold),
    /// Auto-resume gave up, with this error; the sweep settles it next.
    GaveUp(String),
}

pub(super) type Holds = Mutex<HashMap<String, Held>>;

impl TaskEngine {
    /// The turn of task `task_id` (generation `run_seq`) on `conn_id` ended.
    /// True when handled here: held while auto-resume continues it, or
    /// failed because it ended on a temporary failure nothing will continue.
    /// A merge generation that gave up still settles from git truth.
    pub(super) async fn on_resumable_turn_end(
        self: &Arc<Self>,
        conn_id: &str,
        task_id: i32,
        run_seq: i32,
        stop_reason: &str,
    ) -> bool {
        let given_up = match self.resume_holds.lock().await.remove(conn_id) {
            Some(Held::GaveUp(error)) => Some(error),
            _ => None,
        };
        let error = match given_up {
            Some(error) => error,
            None => match read_turn_end(&self.manager, &self.db, conn_id, stop_reason).await {
                TurnEnd::Resume(hold) => {
                    tracing::info!(
                        "[work_task] task {task_id}: turn ended on a temporary failure ({}); waiting for auto-resume",
                        hold.failure
                    );
                    self.resume_holds
                        .lock()
                        .await
                        .insert(conn_id.to_string(), Held::Waiting(hold));
                    return true;
                }
                TurnEnd::GaveUp(error) if stop_reason == "end_turn" => error,
                _ => return false,
            },
        };
        let task = work_task_service::get_model(&self.db.conn, task_id)
            .await
            .ok();
        if task
            .as_ref()
            .is_some_and(|t| t.status == WorkTaskStatus::Merging && t.run_seq == run_seq)
        {
            return false;
        }
        self.retire_connection(conn_id, task_id).await;
        let _ = self.manager.disconnect(conn_id).await;
        let changed = work_task_service::fail(
            &self.db.conn,
            task_id,
            &[WorkTaskStatus::Running, WorkTaskStatus::AwaitingInput],
            Some(run_seq),
            "agent_error",
            Some(error),
        )
        .await
        .unwrap_or(false);
        if changed {
            self.emit_upsert(task_id);
        }
        if let Some(task) = task {
            self.pump_folder(task.folder_id).await;
        }
        true
    }

    /// From the reconcile sweep: settle every held run auto-resume gave up
    /// on, or whose connection is gone, through the ordinary turn end.
    pub(super) async fn sweep_resume_holds(self: &Arc<Self>) {
        let conns: Vec<String> = self.resume_holds.lock().await.keys().cloned().collect();
        for conn_id in conns {
            if !self.index.lock().await.contains_key(&conn_id) {
                // Retired, cancelled or retried since: not this run's any more.
                self.resume_holds.lock().await.remove(&conn_id);
                continue;
            }
            {
                let mut holds = self.resume_holds.lock().await;
                let Some(Held::Waiting(hold)) = holds.get_mut(&conn_id) else {
                    continue;
                };
                if check_hold(&self.manager, &conn_id, hold).await == HoldState::Going {
                    continue;
                }
                let error = hold.gave_up_error();
                tracing::info!("[work_task] {conn_id}: {error}");
                holds.insert(conn_id.clone(), Held::GaveUp(error));
            }
            self.on_turn_complete(&conn_id, "end_turn").await;
        }
    }
}

#[cfg(test)]
#[path = "resume_hold_tests.rs"]
mod tests;
