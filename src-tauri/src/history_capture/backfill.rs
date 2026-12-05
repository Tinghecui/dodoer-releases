//! The first start saves every conversation in the list into the local
//! history, one at a time in the background. Interrupting it (quitting) loses
//! nothing: the next start goes on, skipping conversations already saved. A
//! marker file written when it finishes keeps later starts from running it.
use std::future::Future;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use sea_orm::DatabaseConnection;
use serde::Serialize;

use super::{free_bytes, save_target, Saved, Target, MIN_FREE_FOR_RAW};
use crate::db::service::conversation_service;
use crate::history_store;

/// Written under the history root once the backfill is done.
pub(super) const MARKER: &str = ".backfill.json";
/// Leaves the start itself alone.
const START_DELAY: Duration = Duration::from_secs(60);
/// Cowork fork: plus up to this many seconds at random, so the services of
/// several people on one server, all restarted by the same upgrade, do not
/// start their backfills in the same minute.
const START_JITTER_SECS: u64 = 240;
/// After each save the backfill rests at least this long, and at least twice
/// as long as the save took, so it keeps at most a third of one core busy.
const MIN_PAUSE: Duration = Duration::from_millis(200);
const PROGRESS_EVERY: usize = 200;

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
pub(super) struct Tally {
    pub listed: usize,
    pub saved: usize,
    /// Already in the history (saved after a turn, or by an earlier run).
    pub present: usize,
    /// Rows naming no session.
    pub no_session: usize,
    /// The agent's transcript is gone; nothing to save.
    pub unreadable: usize,
    pub failed: usize,
}

pub(super) async fn run(conn: DatabaseConnection, root: PathBuf) {
    if root.join(MARKER).exists() {
        return;
    }
    let jitter = Duration::from_secs(rand::random::<u64>() % START_JITTER_SECS);
    tokio::time::sleep(START_DELAY + jitter).await;
    let rows = match conversation_service::list_all(&conn, None, None, None, None, None, true).await
    {
        Ok(rows) => rows,
        Err(error) => {
            tracing::warn!(%error, "[history] backfill: listing conversations failed");
            return;
        }
    };
    let targets: Vec<Target> = rows.iter().map(Target::from).collect();
    let estimate_root = root.clone();
    let copy_raw = tokio::task::spawn_blocking(move || raw_fits(&estimate_root))
        .await
        .unwrap_or(false);
    tracing::info!(
        conversations = targets.len(),
        copy_raw,
        "[history] backfill started"
    );
    let tally = backfill(&root, targets, MIN_PAUSE, |target| {
        let conn = conn.clone();
        let root = root.clone();
        async move { save_target(&conn, &root, target, copy_raw).await }
    })
    .await;
    tracing::info!(?tally, copy_raw, "[history] backfill finished");
    if let Err(error) = finish(&root, &tally, copy_raw) {
        tracing::warn!(%error, "[history] backfill: writing the done marker failed");
    }
}

/// Saves each target not in the history yet, resting between saves.
pub(super) async fn backfill<F, Fut>(
    root: &Path,
    targets: Vec<Target>,
    min_pause: Duration,
    save: F,
) -> Tally
where
    F: Fn(Target) -> Fut,
    Fut: Future<Output = io::Result<Saved>>,
{
    let mut tally = Tally {
        listed: targets.len(),
        ..Tally::default()
    };
    for (index, target) in targets.into_iter().enumerate() {
        if index > 0 && index % PROGRESS_EVERY == 0 {
            tracing::info!(done = index, ?tally, "[history] backfill progress");
        }
        let Some(session) = target.session.as_deref() else {
            tally.no_session += 1;
            continue;
        };
        if history_store::contains(root, target.agent, session) {
            tally.present += 1;
            tokio::task::yield_now().await;
            continue;
        }
        let conversation_id = target.conversation_id;
        let started = Instant::now();
        match save(target).await {
            Ok(Saved::Saved(_)) => tally.saved += 1,
            Ok(Saved::NoSession) => tally.no_session += 1,
            Ok(Saved::Unreadable) => {
                tally.unreadable += 1;
                tracing::info!(
                    conversation_id,
                    "[history] backfill: transcript gone, skipped"
                );
            }
            Err(error) => {
                tally.failed += 1;
                tracing::warn!(conversation_id, %error, "[history] backfill: save failed");
            }
        }
        tokio::time::sleep(min_pause.max(started.elapsed() * 2)).await;
    }
    tally
}

/// Whether there is room to copy the agents' raw transcripts: their current
/// total size twice over, plus the floor every save keeps free.
fn raw_fits(root: &Path) -> bool {
    let needed: u64 = crate::parsers::external_transcript_sources()
        .iter()
        .map(|source| tree_size(&source.root))
        .sum();
    let Some(free) = free_bytes(root) else {
        return true;
    };
    let fits = free >= needed.saturating_mul(2).saturating_add(MIN_FREE_FOR_RAW);
    if fits {
        tracing::info!(needed, free, "[history] backfill: raw transcripts fit");
    } else {
        tracing::warn!(
            needed,
            free,
            "[history] backfill: not enough disk space; saving parsed turns without raw transcripts"
        );
    }
    fits
}

fn tree_size(root: &Path) -> u64 {
    walkdir::WalkDir::new(root)
        .into_iter()
        .filter_map(Result::ok)
        .filter_map(|entry| entry.metadata().ok())
        .filter(|meta| meta.is_file())
        .map(|meta| meta.len())
        .sum()
}

pub(super) fn finish(root: &Path, tally: &Tally, copy_raw: bool) -> io::Result<()> {
    // Only the user may enter the history root, as `history_store` makes it.
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(root)?;
    let body = serde_json::json!({
        "finishedAt": chrono::Utc::now().to_rfc3339(),
        "copyRaw": copy_raw,
        "tally": tally,
    });
    std::fs::write(root.join(MARKER), serde_json::to_vec_pretty(&body)?)
}
