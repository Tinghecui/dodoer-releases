//! Keeps the local history (`history_store`, #1294) current: every finished
//! turn re-saves its conversation, and the first start saves every
//! conversation in the list once, in the background ([`backfill`]).
//!
//! A save re-reads the whole conversation from the agent's own transcript
//! (unless the transcript files are exactly as the previous pass found them);
//! `history_store` only appends what it does not hold yet, so saving the same
//! conversation again is harmless.
mod backfill;
#[cfg(test)]
mod compact_tail_tests;
pub(crate) mod fallback;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod transcript_shrink_tests;

use std::collections::HashSet;
use std::future::Future;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use chrono::Utc;
use sea_orm::sea_query::Expr;
use sea_orm::{ColumnTrait, DatabaseConnection, EntityTrait, QueryFilter};
use tokio::sync::broadcast::error::RecvError;

use crate::acp::internal_bus::InternalEventBus;
use crate::acp::manager::ConnectionManager;
use crate::acp::types::AcpEvent;
use crate::db::entities::conversation::{self, ConversationKind};
use crate::db::service::{agent_setting_service, conversation_service};
use crate::history_store::{self, TimestampSource};
use crate::models::{AgentType, DbConversationSummary};
use crate::parsers::{build_agent_parser, message_turn_count, AgentEnv, AgentParser, ParseError};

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
    /// Saved; carries the conversation's message count, counted the way an
    /// opened conversation counts it.
    Saved(u32),
    /// The row names no session to read.
    NoSession,
    /// The agent's transcript is gone.
    Unreadable,
}

/// Transcripts at least this large get the freed heap handed back to the
/// system after a save ([`release_heap`]).
const TRIM_AFTER_BYTES: u64 = 16 << 20;

/// The transcript files of one conversation as a save found them, taken
/// before reading them: a later save finding the same stamp skips the
/// reading and writing (the second pass after a turn, when nothing landed
/// late). Sizes and modification times of the transcript files and of the
/// Claude `<session>/subagents/` files the parser reads with them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SourceStamp {
    id: String,
    files: Vec<(PathBuf, u64, Option<SystemTime>)>,
}

impl SourceStamp {
    fn take(parser: &dyn AgentParser, id: &str) -> Option<Self> {
        let transcripts = parser.transcript_files(id);
        if transcripts.is_empty() {
            return None; // a parser reading other storage: never skipped
        }
        let mut files = Vec::new();
        for path in transcripts {
            let meta = std::fs::metadata(&path).ok()?;
            let subagents = path.with_extension("").join("subagents");
            files.push((path, meta.len(), meta.modified().ok()));
            if let Ok(entries) = std::fs::read_dir(&subagents) {
                let mut found = Vec::new();
                for entry in entries {
                    let entry = entry.ok()?;
                    let meta = entry.metadata().ok()?;
                    found.push((entry.path(), meta.len(), meta.modified().ok()));
                }
                found.sort();
                files.extend(found);
            }
        }
        Some(Self {
            id: id.to_owned(),
            files,
        })
    }

    fn bytes(&self) -> u64 {
        self.files.iter().map(|(_, len, _)| len).sum()
    }
}

/// Hands memory freed after reading a large transcript back to the system.
/// glibc keeps freed heap in its arenas, so without this a server process
/// that once parsed a 175 MB transcript stays that large. Only glibc has
/// `malloc_trim`; elsewhere this does nothing.
pub(crate) fn release_heap() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    // SAFETY: `malloc_trim` only returns free memory to the system; it takes
    // the allocator's own locks and touches no live allocation.
    unsafe {
        libc::malloc_trim(0);
    }
}

/// Reads conversation `id` with `parser` and saves it under `root`.
#[cfg(test)]
pub(crate) fn save_with(
    parser: &dyn AgentParser,
    root: &Path,
    id: &str,
    copy_raw: bool,
) -> io::Result<Saved> {
    // Never skipped: there is no earlier stamp to match.
    let saved = save_unless_unchanged(parser, root, id, copy_raw, None)?;
    Ok(saved.map_or(Saved::Unreadable, |(saved, _)| saved))
}

/// [`save_with`], skipped (`None`) when the transcript files still match
/// `last`, the stamp the previous save returned.
pub(crate) fn save_unless_unchanged(
    parser: &dyn AgentParser,
    root: &Path,
    id: &str,
    copy_raw: bool,
    last: Option<&SourceStamp>,
) -> io::Result<Option<(Saved, Option<SourceStamp>)>> {
    let mut stamp = SourceStamp::take(parser, id);
    if stamp.is_some() && stamp.as_ref() == last {
        return Ok(None);
    }
    let started = Utc::now();
    let detail = match parser.get_conversation(id) {
        Ok(detail) => detail,
        Err(ParseError::ConversationNotFound(_)) => return Ok(Some((Saved::Unreadable, None))),
        Err(error) => return Err(io::Error::other(error.to_string())),
    };
    if detail.summary.id != id {
        stamp = None; // read under another id; the stamp may not cover it
    }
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
    // Counted the way an opened conversation is shown: the saved history when
    // the transcript lost turns, the transcript otherwise.
    let shown = fallback::stored_instead(
        root,
        detail.summary.agent_type,
        &detail.summary.id,
        &detail.turns,
    );
    let turns = shown.as_ref().map_or(&detail.turns, |shown| &shown.turns);
    let count = message_turn_count(turns);
    drop(shown);
    drop(detail);
    if stamp
        .as_ref()
        .is_some_and(|stamp| stamp.bytes() >= TRIM_AFTER_BYTES)
    {
        release_heap();
    }
    Ok(Some((Saved::Saved(count), stamp)))
}

/// Saves one conversation from the agent's transcript, read with the
/// environment the agent is launched with.
pub(crate) async fn save_target(
    conn: &DatabaseConnection,
    root: &Path,
    target: Target,
    copy_raw: bool,
) -> io::Result<Saved> {
    let agent = target.agent;
    save_target_with(conn, root, target, copy_raw, move |env| {
        build_agent_parser(agent, env)
    })
    .await
}

/// [`save_target`] with the parser built by `build` from the agent's launch
/// environment (tests hand in their own parser).
pub(crate) async fn save_target_with<B>(
    conn: &DatabaseConnection,
    root: &Path,
    target: Target,
    copy_raw: bool,
    build: B,
) -> io::Result<Saved>
where
    B: FnOnce(&AgentEnv) -> Box<dyn AgentParser> + Send + 'static,
{
    // Never skipped: there is no earlier stamp to match.
    let saved = save_target_unless_unchanged(conn, root, target, copy_raw, None, build).await?;
    Ok(saved.map_or(Saved::Unreadable, |(saved, _)| saved))
}

/// [`save_target_with`], skipped (`None`) when the transcript files still
/// match `last` (see [`save_unless_unchanged`]).
pub(crate) async fn save_target_unless_unchanged<B>(
    conn: &DatabaseConnection,
    root: &Path,
    target: Target,
    copy_raw: bool,
    last: Option<SourceStamp>,
    build: B,
) -> io::Result<Option<(Saved, Option<SourceStamp>)>>
where
    B: FnOnce(&AgentEnv) -> Box<dyn AgentParser> + Send + 'static,
{
    let Some(id) = target.session else {
        return Ok(Some((Saved::NoSession, None)));
    };
    let env = agent_setting_service::load_agent_env(conn, target.agent).await;
    let root = root.to_path_buf();
    let session = id.clone();
    let saved = tokio::task::spawn_blocking(move || {
        let copy_raw = copy_raw && room_for_raw(&root);
        let parser = build(&env);
        save_unless_unchanged(parser.as_ref(), &root, &id, copy_raw, last.as_ref())
    })
    .await
    .map_err(io::Error::other)??;
    if let Some((Saved::Saved(count), _)) = &saved {
        set_message_count(conn, target.conversation_id, &session, *count)
            .await
            .map_err(io::Error::other)?;
    }
    Ok(saved)
}

/// Writes the row's message count after a save (upstream #2297). The row is
/// created at 0 and nothing else keeps it current for turns run in dodoer.
/// Only while the row still names `session` (a row re-bound meanwhile is
/// left alone), only when the count changed, and never `updated_at`: a count
/// catching up is no new activity.
async fn set_message_count(
    conn: &DatabaseConnection,
    conversation_id: i32,
    session: &str,
    count: u32,
) -> Result<(), sea_orm::DbErr> {
    let count = i32::try_from(count).unwrap_or(i32::MAX);
    conversation::Entity::update_many()
        .col_expr(conversation::Column::MessageCount, Expr::value(count))
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::ExternalId.eq(session))
        .filter(conversation::Column::MessageCount.ne(count))
        .exec(conn)
        .await?;
    Ok(())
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
    // What the previous pass read; a pass finding it unchanged is skipped.
    let mut last: Option<SourceStamp> = None;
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
        let agent = target.agent;
        let build = move |env: &AgentEnv| build_agent_parser(agent, env);
        match save_target_unless_unchanged(&conn, &root, target, true, last.clone(), build).await {
            Ok(None) => {
                tracing::debug!(
                    conversation_id,
                    pass,
                    "[history] transcript unchanged; save skipped"
                )
            }
            Ok(Some((Saved::Saved(_), stamp))) => {
                last = stamp;
                tracing::debug!(conversation_id, pass, "[history] saved after turn")
            }
            Ok(Some((outcome, _))) => {
                last = None;
                tracing::debug!(
                    conversation_id,
                    ?outcome,
                    "[history] nothing to save after turn"
                )
            }
            Err(error) => {
                last = None;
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
