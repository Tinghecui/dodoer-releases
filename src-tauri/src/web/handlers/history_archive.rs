//! History archive export/import over HTTP (server / web mode). Export builds
//! the ZIP in the backup temp dir and hands back a single-use ticket for the
//! existing `GET /api/backup_download/{ticket}` route; import consumes an
//! archive uploaded through `POST /api/backup_upload`.

use std::sync::Arc;
use std::time::Duration;

use axum::extract::Extension;
use axum::Json;
use serde::Deserialize;

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::backup::history_archive::{
    export_history, history_root, import_history, HistoryExportSummary, HistoryImportSummary,
};
use crate::commands::backup::restore::EXPORT_TMP_DIR;
use crate::workspace_transfer::{DownloadKind, DownloadTicketIssued, DownloadTicketSpec};

/// Grace period before an undownloaded export is reaped, as for backups.
const EXPORT_REAP_SECS: u64 = 120;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryTicketResult {
    #[serde(flatten)]
    pub ticket: DownloadTicketIssued,
    pub summary: HistoryExportSummary,
}

fn join_error(e: tokio::task::JoinError) -> AppCommandError {
    AppCommandError::task_execution_failed("History archive task failed").with_detail(e.to_string())
}

pub async fn history_export_ticket(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<HistoryTicketResult>, AppCommandError> {
    let tmp_dir = state.data_dir.join(EXPORT_TMP_DIR);
    tokio::fs::create_dir_all(&tmp_dir)
        .await
        .map_err(AppCommandError::io)?;
    let archive_name = format!("{}.zip", uuid::Uuid::new_v4().simple());
    let dest = tmp_dir.join(&archive_name);
    let root = history_root(&state.data_dir);
    let out = dest.clone();
    let summary = tokio::task::spawn_blocking(move || export_history(&root, &out))
        .await
        .map_err(join_error)??;

    let ticket = state
        .workspace_transfer
        .issue_download_ticket(DownloadTicketSpec {
            root_path: tmp_dir,
            target_path: dest.clone(),
            relative_path: archive_name,
            kind: DownloadKind::File,
            filename: format!(
                "coteam-history-{}.zip",
                // Local time: the name is for the person saving it (#1634).
                chrono::Local::now().format("%Y%m%d-%H%M%S")
            ),
        })
        .await;
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(EXPORT_REAP_SECS)).await;
        let _ = tokio::fs::remove_file(&dest).await;
    });
    Ok(Json(HistoryTicketResult {
        ticket: DownloadTicketIssued {
            url: format!("/api/backup_download/{}", ticket.ticket),
            ..ticket
        },
        summary,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryImportParams {
    pub upload_id: String,
}

pub async fn history_import(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<HistoryImportParams>,
) -> Result<Json<HistoryImportSummary>, AppCommandError> {
    let src = super::backup::resolve_upload(&state, &params.upload_id)?;
    let root = history_root(&state.data_dir);
    let upload = src.clone();
    let result = tokio::task::spawn_blocking(move || import_history(&root, &upload))
        .await
        .map_err(join_error)
        .and_then(|r| r);
    // The upload is ours either way; a retry uploads again.
    let _ = tokio::fs::remove_file(&src).await;
    result.map(Json)
}
