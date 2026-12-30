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
use crate::parsers::{AgentParser, ParseError};

static ROOT: OnceLock<PathBuf> = OnceLock::new();

/// Set once at startup with the history the capture task writes to.
pub(crate) fn set_root(root: PathBuf) {
    let _ = ROOT.set(root);
}

/// What opening conversation `id` reads from the transcript: for a long
/// Claude transcript only what follows its last compaction is parsed and the
/// turns before it come from the saved history, when the history holds them;
/// otherwise the whole transcript, as before.
pub(crate) fn open_detail(
    parser: &dyn AgentParser,
    agent: AgentType,
    id: &str,
) -> Result<ConversationDetail, ParseError> {
    open_detail_in(ROOT.get().map(PathBuf::as_path), parser, agent, id)
}

/// [`open_detail`] with the history under `root`.
pub(crate) fn open_detail_in(
    root: Option<&Path>,
    parser: &dyn AgentParser,
    agent: AgentType,
    id: &str,
) -> Result<ConversationDetail, ParseError> {
    if let Some(detail) = root.and_then(|root| after_last_compaction(root, parser, agent, id)) {
        return Ok(detail);
    }
    parser.get_conversation(id)
}

/// The saved turns before the transcript's last compaction followed by the
/// parse of what comes after it; `None` to parse the whole transcript.
///
/// The parse starts at a prompt (see `parsers::claude_tail`). That prompt has
/// to be among the turns of the last saved source, and every saved turn after
/// it has to match what the parse made of it (the newest saved one may have
/// changed since): the saved turns before it are then exactly what a whole
/// parse would put there. A history that is off, never saved, or saved before
/// that prompt was written falls back to the whole parse, so nothing is lost.
fn after_last_compaction(
    root: &Path,
    parser: &dyn AgentParser,
    agent: AgentType,
    id: &str,
) -> Option<ConversationDetail> {
    // Header only: most conversations stop here.
    if !history_store::contains(root, agent, id) {
        return None;
    }
    match history_store::source_order(root, agent, id) {
        Ok(Some(order)) if !order.is_empty() => {}
        _ => return None,
    }
    let tail = match parser.get_conversation_after_compaction(id) {
        Ok(Some(tail)) => tail,
        Ok(None) => return None,
        Err(error) => {
            tracing::debug!(%error, "[history] parsing after the last compaction failed");
            return None;
        }
    };
    let saved = match history_store::read_saved_source(root, agent, id) {
        Ok(Some(saved)) => saved,
        Ok(None) => return None,
        Err(error) => {
            tracing::warn!(%error, "[history] unreadable saved history");
            return None;
        }
    };
    let Some(at) = tail_position(&saved, &tail.turns) else {
        tracing::debug!(
            saved_turns = saved.len(),
            tail_turns = tail.turns.len(),
            "[history] saved history does not reach the last compaction; parsing it all"
        );
        return None;
    };
    Some(join_at(saved, at, tail))
}

/// Where the first parsed turn sits among the saved ones, checked against
/// every saved turn after it but the newest, all of which the parse must have.
fn tail_position(saved: &[MessageTurn], tail: &[MessageTurn]) -> Option<usize> {
    let same = |a: &MessageTurn, b: &MessageTurn| history_store::same_turn(a, b).unwrap_or(false);
    let first = tail.first()?;
    let at = (0..saved.len()).rev().find(|&at| same(&saved[at], first))?;
    let newest = saved.len() - 1;
    // The parse lost saved turns (only the newest may still be missing): the
    // whole parse decides, and `stand_in` shows the history if it is short.
    if at + tail.len() < newest {
        return None;
    }
    (1..tail.len().min(saved.len() - at))
        .all(|j| at + j == newest || same(&saved[at + j], &tail[j]))
        .then_some(at)
}

/// `saved[..at]` followed by `tail`'s turns, with `tail`'s summary and the
/// session stats recounted over all of them, as a whole parse counts them.
fn join_at(
    mut saved: Vec<MessageTurn>,
    at: usize,
    mut tail: ConversationDetail,
) -> ConversationDetail {
    // Positional ids (`turn-<n>`) restart in the tail; continue them from the
    // saved turn the tail starts at, which a whole parse numbered the same.
    let offset = turn_number(&saved[at].id)
        .zip(tail.turns.first().and_then(|t| turn_number(&t.id)))
        .and_then(|(saved, parsed)| saved.checked_sub(parsed));
    if let Some(offset) = offset {
        for turn in &mut tail.turns {
            if let Some(n) = turn_number(&turn.id) {
                turn.id = format!("turn-{}", n + offset);
            }
        }
    }
    saved.truncate(at);
    saved.append(&mut tail.turns);
    let mut turns = saved;
    renumber_repeated_ids(&mut turns);
    tail.session_stats = whole_stats(&turns, tail.session_stats.as_ref());
    tail.summary.message_count = crate::parsers::message_turn_count(&turns);
    tail.turns = turns;
    tail
}

fn turn_number(id: &str) -> Option<usize> {
    id.strip_prefix("turn-")?.parse().ok()
}

/// Totals over every turn; the context window is the tail's, which holds the
/// latest prompt (the parser reads it before anything else is folded in).
fn whole_stats(turns: &[MessageTurn], tail: Option<&SessionStats>) -> Option<SessionStats> {
    let whole = crate::parsers::compute_session_stats(turns);
    let Some(tail) = tail.filter(|t| {
        t.context_window_used_tokens.is_some() || t.context_window_max_tokens.is_some()
    }) else {
        return whole;
    };
    let mut stats = whole.unwrap_or(SessionStats {
        total_usage: None,
        total_tokens: None,
        total_duration_ms: 0,
        context_window_used_tokens: None,
        context_window_max_tokens: None,
        context_window_usage_percent: None,
    });
    stats.context_window_used_tokens = tail.context_window_used_tokens;
    stats.context_window_max_tokens = tail.context_window_max_tokens;
    stats.context_window_usage_percent = tail.context_window_usage_percent;
    Some(stats)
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
    let stats = shown_stats(stats.or(stored.session_stats), &stored.turns);
    (stored.turns, stats, model.or(stored.summary.model))
}

/// The session stats for the turns shown in place of a shortened transcript:
/// the totals the transcript alone gives cover only what is left of it, so
/// they are recounted over every shown turn when that comes to more. The
/// context window is the transcript's: it describes the live prompt.
pub(crate) fn shown_stats(
    parsed: Option<SessionStats>,
    shown: &[MessageTurn],
) -> Option<SessionStats> {
    let Some(whole) = crate::parsers::compute_session_stats(shown) else {
        return parsed;
    };
    let Some(mut stats) = parsed else {
        return Some(whole);
    };
    if whole.total_tokens.unwrap_or(0) > stats.total_tokens.unwrap_or(0) {
        stats.total_usage = whole.total_usage;
        stats.total_tokens = whole.total_tokens;
    }
    stats.total_duration_ms = stats.total_duration_ms.max(whole.total_duration_ms);
    Some(stats)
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
    let mut merged = merged;
    renumber_repeated_ids(&mut merged.turns);
    Some(merged)
}

/// The saved turns keep the ids of the parse that saved them and the unsaved
/// ones carry the current parse's; with positional ids (`turn-<n>`) a source
/// that lost its beginning numbers its turns from 0 again, so ids repeat.
/// Paging and the usage facts tell turns apart by id, so when any id repeats
/// every turn is numbered by its shown position, the parsers' own scheme.
fn renumber_repeated_ids(turns: &mut [MessageTurn]) {
    let repeated = {
        let mut seen = std::collections::HashSet::new();
        !turns.iter().all(|turn| seen.insert(turn.id.as_str()))
    };
    if repeated {
        for (index, turn) in turns.iter_mut().enumerate() {
            turn.id = format!("turn-{index}");
        }
    }
}

#[cfg(test)]
mod tests;
