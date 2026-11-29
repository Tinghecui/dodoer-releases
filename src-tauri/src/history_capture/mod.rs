//! Keeps the local history (`history_store`, #1294) current: every finished
//! turn re-saves its conversation, and the first start saves every
//! conversation in the list once, in the background ([`backfill`]).
//!
//! A save always re-reads the whole conversation from the agent's own
//! transcript; `history_store` only appends what it does not hold yet, so
//! saving the same conversation again is harmless.
mod backfill;
pub(crate) mod fallback;
#[cfg(test)]
mod tests;

use std::collections::HashSet;
use std::future::Future;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use sea_orm::DatabaseConnection;
use tokio::sync::broadcast::error::RecvError;

use crate::acp::internal_bus::InternalEventBus;
use crate::acp::manager::ConnectionManager;
use crate::acp::types::AcpEvent;
use crate::db::entities::conversation::ConversationKind;
use crate::db::service::{agent_setting_service, conversation_service};
use crate::history_store::{self, TimestampSource};
use crate::models::{AgentType, DbConversationSummary};
use crate::parsers::{build_agent_parser, AgentParser, ParseError};

/// Agents write the end of a turn to their transcript around the time they
/// report it; the second pass picks up what landed late. Both passes finish
/// well inside ten seconds of the turn's end.
const SAVE_DELAYS: [Duration; 2] = [Duration::from_secs(2), Duration::from_secs(5)];

/// Below this much free space no raw transcript is copied; the parsed turns
/// are still saved.
const MIN_FREE_FOR_RAW: u64 = 1 << 30;

/// Cowork fork: `CODEG_HISTORY_CAPTURE=off` (or `0`, `false`) stops the
/// saving after each turn and the first-start backfill, for a server where
/// the extra disk work must stop at once. Saved history is still read.
const CAPTURE_ENV: &str = "CODEG_HISTORY_CAPTURE";

fn capture_enabled(value: Option<&str>) -> bool {
    !matches!(
        value.map(|v| v.trim().to_ascii_lowercase()).as_deref(),
        Some("0" | "off" | "false" | "no")
    )
}

pub fn root(data_dir: &Path) -> PathBuf {
    data_dir.join(history_store::DIR)
}

/// One conversation row as a save needs it.
#[derive(Debug, Clone)]
pub(crate) struct Target {
    pub conversation_id: i32,
    pub agent: AgentType,
    /// The agent's own session id; `None` when the row names no session (not
    /// started yet, or a Loop row, whose id names no session).
    pub session: Option<String>,
}

impl From<&DbConversationSummary> for Target {
    fn from(row: &DbConversationSummary) -> Self {
        Self {
            conversation_id: row.id,
            agent: row.agent_type,
            session: row
                .external_id
                .clone()
                .filter(|_| row.kind != ConversationKind::Loop),
        }
    }
}

/// What one save did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(clippy::enum_variant_names)] // `Saved::Saved` reads as upstream wrote it.
pub(crate) enum Saved {
    Saved,
    /// The row names no session to read.
    NoSession,
    /// The agent's transcript is gone.
    Unreadable,
}

/// Reads conversation `id` with `parser` and saves it under `root`.
pub(crate) fn save_with(
    parser: &dyn AgentParser,
    root: &Path,
    id: &str,
    copy_raw: bool,
) -> io::Result<Saved> {
    let started = Utc::now();
    let detail = match parser.get_conversation(id) {
        Ok(detail) => detail,
        Err(ParseError::ConversationNotFound(_)) => return Ok(Saved::Unreadable),
        Err(error) => return Err(io::Error::other(error.to_string())),
    };
    // A parser that stamps a turn with the time it was read (no time in the
    // transcript) would make every save look like new turns; a stamp no
    // earlier than this read can only be such a stamp.
    let timestamps = if detail.turns.iter().any(|turn| turn.timestamp >= started) {
        TimestampSource::Synthesized
    } else {
        TimestampSource::Recorded
    };
    // Saved under the id the parser resolved, which is the one dodoer records.
    let raw = if copy_raw {
        parser.transcript_files(&detail.summary.id)
    } else {
        Vec::new()
    };
    history_store::save_with_timestamp_source(root, &detail, &raw, timestamps)?;
    Ok(Saved::Saved)
}

/// Saves one conversation from the agent's transcript, read with the
/// environment the agent is launched with.
pub(crate) async fn save_target(
    conn: &DatabaseConnection,
    root: &Path,
    target: Target,
    copy_raw: bool,
) -> io::Result<Saved> {
    let Some(id) = target.session else {
        return Ok(Saved::NoSession);
    };
    let env = agent_setting_service::load_agent_env(conn, target.agent).await;
    let root = root.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let copy_raw = copy_raw && room_for_raw(&root);
        let parser = build_agent_parser(target.agent, &env);
        save_with(parser.as_ref(), &root, &id, copy_raw)
    })
    .await
    .map_err(io::Error::other)?
}

fn room_for_raw(root: &Path) -> bool {
    match free_bytes(root) {
        Some(free) if free < MIN_FREE_FOR_RAW => {
            tracing::warn!(
                free,
                "[history] low on disk space; saving without raw transcripts"
            );
            false
        }
        _ => true,
    }
}

/// Free bytes on the volume holding `path` (or its nearest existing parent).
pub(crate) fn free_bytes(path: &Path) -> Option<u64> {
    let existing = path.ancestors().find(|p| p.exists())?;
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let path = std::ffi::CString::new(existing.as_os_str().as_bytes()).ok()?;
        let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
        if unsafe { libc::statvfs(path.as_ptr(), &mut stat) } != 0 {
            return None;
        }
        Some(stat.f_bavail as u64 * stat.f_frsize as u64)
    }
    #[cfg(not(unix))]
    {
        let _ = existing;
        None
    }
}

/// The conversation row a finished turn belongs to: the connection's bound
/// row, or — the connection already gone — the live row holding the session.
async fn conversation_of(
    conn: &DatabaseConnection,
    manager: &ConnectionManager,
    connection_id: &str,
    session_id: &str,
) -> Option<i32> {
    if let Some(state) = manager.get_state(connection_id).await {
        if let Some(id) = state.read().await.conversation_id {
            return Some(id);
        }
    }
    let rows = conversation_service::list_live_by_external_id(conn, session_id)
        .await
        .ok()?;
    rows.first().map(|row| row.id)
}

async fn save_after_turn(
    conn: DatabaseConnection,
    root: PathBuf,
    conversation_id: i32,
    pending: Arc<Mutex<HashSet<i32>>>,
) {
    for (pass, delay) in SAVE_DELAYS.into_iter().enumerate() {
        tokio::time::sleep(delay).await;
        if pass == 1 {
            // A turn finishing from here on gets passes of its own.
            pending.lock().unwrap().remove(&conversation_id);
        }
        // Re-read the row each pass: the session id can move (Claude `/clear`).
        let target = match conversation_service::get_by_id(&conn, conversation_id).await {
            Ok(row) => Target::from(&row),
            Err(_) => break, // deleted meanwhile
        };
        match save_target(&conn, &root, target, true).await {
            Ok(Saved::Saved) => {
                tracing::debug!(conversation_id, pass, "[history] saved after turn")
            }
            Ok(outcome) => {
                tracing::debug!(
                    conversation_id,
                    ?outcome,
                    "[history] nothing to save after turn"
                )
            }
            Err(error) => {
                tracing::warn!(conversation_id, %error, "[history] saving after turn failed")
            }
        }
    }
    pending.lock().unwrap().remove(&conversation_id);
}

/// Saves each conversation whose turn finishes, and starts the first-start
/// backfill. Subscribes before returning, so no turn finishing after the
/// call is missed.
pub fn history_capture_task(
    conn: DatabaseConnection,
    manager: ConnectionManager,
    bus: Arc<InternalEventBus>,
    data_dir: PathBuf,
) -> impl Future<Output = ()> + Send + 'static {
    let mut rx = bus.subscribe();
    let root = root(&data_dir);
    fallback::set_root(root.clone());
    let enabled = capture_enabled(std::env::var(CAPTURE_ENV).ok().as_deref());
    async move {
        if !enabled {
            // Reading what is already saved still works (`fallback`).
            tracing::info!("[history] capture turned off by {CAPTURE_ENV}");
            return;
        }
        tokio::spawn(backfill::run(conn.clone(), root.clone()));
        // Conversations with save passes still to come; a turn finishing
        // before the first pass is covered by it.
        let pending = Arc::new(Mutex::new(HashSet::new()));
        loop {
            let envelope = match rx.recv().await {
                Ok(envelope) => envelope,
                Err(RecvError::Lagged(skipped)) => {
                    // The conversation's next turn re-saves it in full.
                    tracing::warn!(skipped, "[history] event bus lagged");
                    continue;
                }
                Err(RecvError::Closed) => break,
            };
            let AcpEvent::TurnComplete { session_id, .. } = &envelope.payload else {
                continue;
            };
            let Some(id) =
                conversation_of(&conn, &manager, &envelope.connection_id, session_id).await
            else {
                continue;
            };
            if pending.lock().unwrap().insert(id) {
                tokio::spawn(save_after_turn(
                    conn.clone(),
                    root.clone(),
                    id,
                    pending.clone(),
                ));
            }
        }
    }
}
