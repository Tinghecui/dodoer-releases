//! An unbind writes two places one after the other: codex's files go back to
//! the official login, then the settings row drops the binding. A journal
//! file in `CODEX_HOME` stands between them. It is written before the files
//! change and removed once the row is written; one still there means the row
//! was not written (the write failed, or the process quit in between), and
//! the files are brought back in line with the row: the binding it still
//! records goes back into them, and a retry of the unbind finishes it. It
//! names the provider table the binding was on: a user's table, with its
//! headers and parameters, gets the binding back rather than codeg's.

use std::path::Path;

use crate::acp::codex_catalog_commit::{CatalogError, FetchPolicy};
use crate::acp::codex_endpoint_catalog::EndpointCache;
use crate::db::AppDatabase;

pub(super) const JOURNAL: &str = "codeg-codex-unbind.json";

pub(super) fn open(
    home: &Path,
    provider_id: Option<i32>,
    table: Option<String>,
) -> Result<(), CatalogError> {
    let body = serde_json::json!({ "provider_id": provider_id, "table": table }).to_string();
    std::fs::create_dir_all(home)
        .and_then(|_| std::fs::write(home.join(JOURNAL), body))
        .map_err(|e| super::err("io", format!("write the unbind journal: {e}")))
}

pub(super) fn close(home: &Path) {
    if let Err(e) = std::fs::remove_file(home.join(JOURNAL)) {
        if e.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!("[codex-catalog] could not remove the unbind journal: {e}");
        }
    }
}

/// With an unbind left half done: the files follow the settings row again,
/// then the journal goes. If that fails the journal stays for the next try.
/// The caller holds the binding lock. Returns whether there was one.
pub(super) async fn settle(
    db: &AppDatabase,
    home: &Path,
    cache: &EndpointCache,
) -> Result<bool, CatalogError> {
    let body = match std::fs::read(home.join(JOURNAL)) {
        Ok(body) => body,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(_) => Vec::new(),
    };
    let mut reapply = super::CodexUserChange::reapply(FetchPolicy::IfNeeded);
    // An unreadable journal still settles, onto codeg's table.
    reapply.provider_table = serde_json::from_slice::<serde_json::Value>(&body)
        .ok()
        .and_then(|v| v.get("table")?.as_str().map(str::to_string));
    super::commit_user_change_at(db, home, cache, &reapply).await?;
    close(home);
    Ok(true)
}
