//! Opening a conversation whose transcript the agent deleted or cut short
//! reads the local history instead (#1294).
//!
//! The history stands in when the source lost turns it had at the last save:
//! it is gone or holds fewer turns than then, or it no longer begins where the
//! saved history does (an agent that compacts away the beginning). A source
//! that only grew or rewrote a turn in place is shown as before, so a turn the
//! history keeps in two versions does not show twice while the transcript is
//! whole. When it stands in, the turns the source has and the history does not
//! yet (a turn still running) follow the saved ones.
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use crate::db::entities::conversation::ConversationKind;
use crate::history_store;
use crate::models::{
    AgentType, ConversationDetail, DbConversationSummary, MessageTurn, SessionStats,
};

static ROOT: OnceLock<PathBuf> = OnceLock::new();

/// Set once at startup with the history the capture task writes to.
pub(crate) fn set_root(root: PathBuf) {
    let _ = ROOT.set(root);
}

/// What the open path parsed from the transcript: turns, session stats, model.
pub(crate) type Parsed = (Vec<MessageTurn>, Option<SessionStats>, Option<String>);

/// `parsed`, or the saved history in its place when the transcript lost
/// turns. `resolved` is the session id the parser followed, when it moved.
pub(crate) async fn stand_in(
    row: &DbConversationSummary,
    resolved: Option<&str>,
    parsed: Parsed,
) -> Parsed {
    let Some(root) = ROOT.get().cloned() else {
        return parsed;
    };
    let Some(id) = resolved
        .map(str::to_owned)
        .or_else(|| row.external_id.clone())
        .filter(|_| row.kind != ConversationKind::Loop)
    else {
        return parsed;
    };
    let (conversation_id, agent) = (row.id, row.agent_type);
    let task = tokio::task::spawn_blocking(move || {
        // A panic reading the history must not cost the parse moved in here:
        // it is caught and the transcript is shown as before.
        let stored = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            stored_instead(&root, agent, &id, &parsed.0)
        }))
        .unwrap_or_else(|_| {
            tracing::warn!(
                conversation_id,
                "[history] reading the saved history panicked"
            );
            None
        });
        (parsed, stored)
    });
    let Ok((parsed, stored)) = task.await else {
        // The closure cannot panic, and a started blocking task is never
        // cancelled; only a runtime shutting down gets here.
        return (Vec::new(), None, None);
    };
    let Some(stored) = stored else {
        return parsed;
    };
    tracing::debug!(
        conversation_id,
        source_turns = parsed.0.len(),
        shown_turns = stored.turns.len(),
        "[history] transcript lost turns; showing the saved history"
    );
    let (_, stats, model) = parsed;
    (
        stored.turns,
        stats.or(stored.session_stats),
        model.or(stored.summary.model),
    )
}

/// The saved history with `source`'s unsaved turns after it, when `source`
/// lost turns it had at the last save; `None` to show `source` as is.
pub(crate) fn stored_instead(
    root: &Path,
    agent: AgentType,
    id: &str,
    source: &[MessageTurn],
) -> Option<ConversationDetail> {
    if !history_store::contains(root, agent, id) {
        return None;
    }
    // Decided from the first line where it can be: this runs on every open.
    let order = match history_store::source_order(root, agent, id) {
        Ok(order) => order.filter(|order| !order.is_empty()),
        Err(error) => {
            tracing::warn!(%error, "[history] unreadable saved history");
            return None;
        }
    };
    if let Some(order) = &order {
        let lost_start = order.iter().min().is_some_and(|&first| first > 0);
        if source.len() >= order.len() && !lost_start {
            return None;
        }
    }
    let (merged, saved_turns) = match history_store::read_merged(root, agent, id, source) {
        Ok(read) => read,
        Err(error) => {
            tracing::warn!(%error, "[history] unreadable saved history");
            return None;
        }
    };
    if order.is_none() && source.len() >= saved_turns {
        return None;
    }
    Some(merged)
}

#[cfg(test)]
mod tests;
