//! Auto-resume for runs nobody watches: automations and work tasks (#1192).
//!
//! Their engines settle a run when its turn ends. A turn that ended on a
//! temporary API failure is not the run's end while auto-resume will
//! continue it: the engine holds the run ([`TurnEnd::Resume`]), leaves the
//! connection up for the "continue" the service sends, and settles on the
//! turn that finally ends some other way. A run whose resumes gave up, or
//! one that ended on any terminal failure, is a failure, never a success.

use std::time::{Duration, Instant};

use super::policy::{classify, FailureKind};
use super::settings::load_auto_resume_settings;
use crate::acp::manager::ConnectionManager;
use crate::acp::types::{ConnectionStatus, SessionFailureRecord};
use crate::db::AppDatabase;

/// How long a held run may show no resume, no turn and no wait before it is
/// taken as given up. The service reads the same turn end within moments;
/// this only covers the gap between the engine and the service reading it.
pub const GIVE_UP_GRACE: Duration = Duration::from_secs(20);

/// A run held while auto-resume continues it.
#[derive(Debug, Clone)]
pub struct Hold {
    /// The connection's count of ended turns when the run was held (or last
    /// seen to move): a turn ending since is the engine's to read.
    pub turns_completed: u64,
    /// When that count was read.
    pub since: Instant,
    /// The failure the held turn ended on.
    pub failure: String,
}

impl Hold {
    /// The run's failure once auto-resume gave up on it.
    pub fn gave_up_error(&self) -> String {
        format!(
            "temporary service failure, auto-resume gave up: {}",
            self.failure
        )
    }
}

/// How a turn of an unattended run ended, read from its connection.
#[derive(Debug, Clone)]
pub enum TurnEnd {
    /// On a temporary failure that auto-resume will continue: hold the run.
    Resume(Hold),
    /// On a temporary failure that will not be continued (auto-resume is
    /// off, or the turn was stopped): the run failed, with this text.
    GaveUp(String),
    /// On any other terminal failure, with this text.
    Failed(String),
    /// Without a terminal failure.
    Clean,
}

/// Where a held run stands now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HoldState {
    /// A resume waits or runs, or a turn ended that the engine has yet to
    /// read: keep holding.
    Going,
    /// Nothing will continue it: settle it as failed.
    GaveUp,
}

/// Read how the turn that just ended on `conn` ended (`stop_reason` from its
/// `TurnComplete`). The failures still live on the connection are this
/// turn's: a prompt start settles every earlier one.
pub async fn read_turn_end(
    manager: &ConnectionManager,
    db: &AppDatabase,
    conn: &str,
    stop_reason: &str,
) -> TurnEnd {
    let Some(state) = manager.get_state(conn).await else {
        return TurnEnd::Clean;
    };
    let (failures, turns_completed) = {
        let s = state.read().await;
        let failures: Vec<SessionFailureRecord> = s
            .session_failures
            .values()
            .filter(|f| f.severity == "error" && !f.resolved)
            .cloned()
            .collect();
        (failures, s.turns_completed)
    };
    let Some(first) = failures.first() else {
        return TurnEnd::Clean;
    };
    let text = failure_text(first);
    // A stop or a refusal ends the run whatever failed before it; so does
    // any failure in the turn that is not temporary.
    let resumable = !matches!(stop_reason, "cancelled" | "refusal")
        && failures
            .iter()
            .all(|f| classify(f) == FailureKind::Temporary);
    if resumable && switched_on(db).await {
        return TurnEnd::Resume(Hold {
            turns_completed,
            since: Instant::now(),
            failure: text,
        });
    }
    if resumable {
        return TurnEnd::GaveUp(format!("temporary service failure: {text}"));
    }
    TurnEnd::Failed(format!("agent failed: {text}"))
}

/// Check a held run on `conn`. A turn ended since it was held is left to
/// the engine's own turn-end handling; if that end never reaches it, the run
/// gives up a grace after it was seen.
pub async fn check_hold(manager: &ConnectionManager, conn: &str, hold: &mut Hold) -> HoldState {
    let Some(state) = manager.get_state(conn).await else {
        return HoldState::GaveUp;
    };
    {
        let s = state.read().await;
        if matches!(
            s.status,
            ConnectionStatus::Disconnected | ConnectionStatus::Error
        ) {
            return HoldState::GaveUp;
        }
        if s.turn_in_flight || s.status == ConnectionStatus::Prompting {
            return HoldState::Going;
        }
        if s.turns_completed != hold.turns_completed {
            hold.turns_completed = s.turns_completed;
            hold.since = Instant::now();
            return HoldState::Going;
        }
    }
    let waiting = match super::service() {
        Some(service) => service.is_waiting(conn).await,
        None => false,
    };
    if waiting || hold.since.elapsed() < GIVE_UP_GRACE {
        return HoldState::Going;
    }
    HoldState::GaveUp
}

async fn switched_on(db: &AppDatabase) -> bool {
    match load_auto_resume_settings(&db.conn).await {
        Ok(settings) => settings.policy().is_some(),
        Err(e) => {
            tracing::warn!("[auto-resume] could not read the settings: {e}");
            false
        }
    }
}

fn failure_text(f: &SessionFailureRecord) -> String {
    match (f.title.trim(), f.details.as_deref().map(str::trim)) {
        ("", Some(details)) if !details.is_empty() => details.to_string(),
        ("", _) => format!("{} error", f.category),
        (title, _) => title.to_string(),
    }
}
