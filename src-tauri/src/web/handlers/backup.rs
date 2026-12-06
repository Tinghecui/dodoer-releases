//! Backup & restore HTTP endpoints (server / web mode).
//!
//! Export builds the archive to a temp file under the data dir and hands the
//! browser a single-use download ticket (reusing [`WorkspaceTransferManager`]).
//! Restore is a two-step upload→stage flow that avoids re-uploading a large
//! archive: the file is uploaded once, then inspected and staged by reference.
//! The actual data swap happens on the next process start (the frontend calls
//! the existing `restart_app` endpoint), see [`crate::commands::backup::restore`].

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Extension, Multipart, Path as AxumPath};
use axum::response::Response;
use axum::Json;
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::backup::core::{self, BackupInputs, BackupOptions};
use crate::commands::backup::manifest::DegradedSqlite;
use crate::commands::backup::restore::{
    self, ExternalRestoreMode, StagedRestore, EXPORT_TMP_DIR as BACKUP_TMP_DIR,
    UPLOAD_TMP_DIR as RESTORE_UPLOAD_DIR,
};
use crate::commands::backup::source::{
    prepare_source_core, release_source_core, resolve_prepared_zip, PreparedSource,
};
use crate::workspace_transfer::{DownloadKind, DownloadTicketIssued, DownloadTicketSpec};

const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
/// Grace period before an undownloaded export archive is reaped.
const EXPORT_REAP_SECS: u64 = 120;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateBackupParams {
    #[serde(default)]
    pub include_external_transcripts: bool,
    #[serde(default)]
    pub passphrase: Option<String>,
}

/// A download ticket plus whatever the backup had to degrade on the way.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupTicketResult {
    #[serde(flatten)]
    pub ticket: DownloadTicketIssued,
    /// Third-party SQLite stores that could not be snapshotted cleanly. The
    /// desktop command reads these off the returned manifest; discarding them
    /// here would let the web UI report a degraded backup as a clean one.
    pub degraded_sqlite: Vec<DegradedSqlite>,
}

/// Build a backup archive and return a single-use download ticket pointing at
/// the new `GET /api/backup_download/{ticket}` route.
pub async fn backup_create_ticket(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CreateBackupParams>,
) -> Result<Json<BackupTicketResult>, AppCommandError> {
    crate::cowork::ensure_not_portal("Backup download")?;
    let encrypted = params.passphrase.as_deref().is_some_and(|p| !p.is_empty());
    let ext = if encrypted { "codegbak" } else { "codeg.zip" };

    let tmp_dir = state.data_dir.join(BACKUP_TMP_DIR);
    tokio::fs::create_dir_all(&tmp_dir)
        .await
        .map_err(AppCommandError::io)?;
    let archive_name = format!("{}.{ext}", uuid::Uuid::new_v4().simple());
    let dest = tmp_dir.join(&archive_name);

    let (op_id, cancel) = state.workspace_transfer.register_transfer().await;
    let inputs = BackupInputs {
        conn: &state.db.conn,
        data_dir: &state.data_dir,
        live_roots: crate::commands::backup::sections::LiveRoots::resolve(&state.data_dir),
        app_version: APP_VERSION,
        runtime_label: "server",
    };
    let opts = BackupOptions {
        include_external_transcripts: params.include_external_transcripts,
        passphrase: params.passphrase.clone(),
    };
    let result = core::create_backup_core(inputs, opts, &dest, &state.emitter, &op_id, &cancel).await;
    state.workspace_transfer.finish_transfer(&op_id).await;
    let manifest = result?;

    let download_name = format!(
        "codeg-backup-{}.{ext}",
        // Local time: the name is for the person saving it (dodoer #1634).
        chrono::Local::now().format("%Y%m%d-%H%M%S")
    );
    let ticket = state
        .workspace_transfer
        .issue_download_ticket(DownloadTicketSpec {
            root_path: tmp_dir,
            target_path: dest.clone(),
            relative_path: archive_name,
            kind: DownloadKind::File,
            filename: download_name,
        })
        .await;

    // Reap the temp archive after the ticket TTL whether or not it was
    // downloaded (the download stream does not delete it).
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(EXPORT_REAP_SECS)).await;
        let _ = tokio::fs::remove_file(&dest).await;
    });

    Ok(Json(BackupTicketResult {
        ticket: DownloadTicketIssued {
            url: format!("/api/backup_download/{}", ticket.ticket),
            ..ticket
        },
        degraded_sqlite: manifest.degraded_sqlite,
    }))
}

/// Stream a built backup archive (public, capability via single-use ticket).
pub async fn backup_download(
    Extension(state): Extension<Arc<AppState>>,
    AxumPath(ticket): AxumPath<String>,
) -> Result<Response, AppCommandError> {
    let Some(t) = state.workspace_transfer.consume_download_ticket(&ticket).await else {
        return Err(AppCommandError::not_found(
            "Download ticket is invalid or expired",
        ));
    };
    // This public route shares the ticket pool with workspace downloads. Only
    // serve tickets that point inside the backup temp dir, so a workspace ticket
    // redeemed here can't stream an arbitrary workspace file.
    if !t.target_path.starts_with(state.data_dir.join(BACKUP_TMP_DIR)) {
        return Err(AppCommandError::not_found(
            "Download ticket is invalid or expired",
        ));
    }
    crate::web::handlers::workspace_files::stream_file_response(&t.target_path, &t.filename).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadResult {
    pub upload_id: String,
    pub file_name: String,
}

/// Upload a backup archive to a temp file; returns a handle used by
/// inspect/stage so the (potentially large) file is uploaded only once.
pub async fn backup_upload(
    Extension(state): Extension<Arc<AppState>>,
    mut multipart: Multipart,
) -> Result<Json<UploadResult>, AppCommandError> {
    let upload_dir = state.data_dir.join(RESTORE_UPLOAD_DIR);
    tokio::fs::create_dir_all(&upload_dir)
        .await
        .map_err(AppCommandError::io)?;
    let id = uuid::Uuid::new_v4().simple().to_string();
    let dest = upload_dir.join(format!("{id}.bin"));

    // Optional hard size cap (default unlimited, matching the attachment-upload
    // convention). Operators on shared deployments can bound it via env.
    let max_bytes = std::env::var("CODEG_BACKUP_UPLOAD_MAX_BYTES")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|v| *v > 0);

    // Stream into the temp file; on ANY failure (read error, write error, over
    // cap) delete the partial file so a failed/aborted upload doesn't linger.
    match receive_upload(&mut multipart, &dest, max_bytes).await {
        Ok(file_name) => Ok(Json(UploadResult {
            upload_id: id,
            file_name,
        })),
        Err(e) => {
            let _ = tokio::fs::remove_file(&dest).await;
            Err(e)
        }
    }
}

async fn receive_upload(
    multipart: &mut Multipart,
    dest: &PathBuf,
    max_bytes: Option<u64>,
) -> Result<String, AppCommandError> {
    let mut file_name = String::new();
    let mut received = false;
    let mut written: u64 = 0;
    while let Some(mut field) = multipart.next_field().await.map_err(|e| {
        AppCommandError::invalid_input("Invalid multipart upload").with_detail(e.to_string())
    })? {
        if field.name() != Some("file") {
            continue;
        }
        file_name = field.file_name().unwrap_or("backup").to_string();
        let mut out = tokio::fs::File::create(dest)
            .await
            .map_err(AppCommandError::io)?;
        while let Some(chunk) = field.chunk().await.map_err(|e| {
            AppCommandError::invalid_input("Failed to read upload chunk").with_detail(e.to_string())
        })? {
            written = written.saturating_add(chunk.len() as u64);
            if let Some(limit) = max_bytes {
                if written > limit {
                    return Err(AppCommandError::invalid_input(
                        "Uploaded backup exceeds the configured size limit",
                    ));
                }
            }
            out.write_all(&chunk)
                .await
                .map_err(crate::commands::backup::map_disk_full)?;
        }
        out.flush().await.map_err(AppCommandError::io)?;
        received = true;
    }
    if !received {
        return Err(AppCommandError::invalid_input(
            "Multipart upload is missing the `file` field",
        ));
    }
    Ok(file_name)
}

/// 网页版给 `uploadId`（先上传再按编号取）；桌面版本地窗口给 `srcPath`
/// （用户在系统对话框里选的文件），两者必须且只能给一个。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareParams {
    #[serde(default)]
    pub upload_id: Option<String>,
    #[serde(default)]
    pub src_path: Option<String>,
    #[serde(default)]
    pub passphrase: Option<String>,
}

/// 本进程是不是桌面 App 自己起的子进程（`local_daemon`）。只有这时才按路径
/// 读文件：独立服务器上按路径读等于让网页读服务器上任意文件。
fn accepts_src_path() -> bool {
    std::env::var(crate::local_daemon::CHILD_ENV).is_ok_and(|v| v == "1")
}

/// Decrypt once and hand back a handle the rest of the restore flow reuses,
/// together with the compatibility preview.
pub async fn backup_prepare_source(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<PrepareParams>,
) -> Result<Json<PreparedSource>, AppCommandError> {
    prepare_source_for(&state, params, accepts_src_path())
        .await
        .map(Json)
}

async fn prepare_source_for(
    state: &AppState,
    params: PrepareParams,
    allow_src_path: bool,
) -> Result<PreparedSource, AppCommandError> {
    let passphrase = params.passphrase.as_deref();
    match (params.upload_id, params.src_path) {
        (Some(upload_id), None) => {
            let src = resolve_upload(state, &upload_id)?;
            // `true`: the upload is a transient temp file, and staging no longer
            // deletes it — the prepared source takes it over.
            prepare_source_core(&src, &state.data_dir, passphrase, true).await
        }
        (None, Some(src_path)) => {
            if !allow_src_path {
                return Err(AppCommandError::invalid_input(
                    "srcPath is only accepted by the desktop app's own server",
                ));
            }
            // `false`: the file is the user's own, never take it over or delete it.
            prepare_source_core(&PathBuf::from(src_path), &state.data_dir, passphrase, false).await
        }
        _ => Err(AppCommandError::invalid_input(
            "Exactly one of uploadId or srcPath is required",
        )),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceParams {
    pub source_id: String,
}

pub async fn backup_release_source(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SourceParams>,
) -> Result<Json<bool>, AppCommandError> {
    release_source_core(&state.data_dir, &params.source_id).map(Json)
}

pub async fn backup_scan_external_conflicts(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SourceParams>,
) -> Result<Json<Vec<crate::commands::backup::external::ExternalConflict>>, AppCommandError> {
    let zip = resolve_prepared_zip(&state.data_dir, &params.source_id)?;
    let conflicts = core::scan_external_conflicts_core(&zip).await?;
    Ok(Json(conflicts))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StageParams {
    pub source_id: String,
    /// Defaults to `Skip` when omitted.
    #[serde(default)]
    pub external_mode: Option<ExternalRestoreMode>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StageResult {
    pub needs_restart: bool,
    pub restart_delay_ms: u64,
    pub staged: StagedRestore,
}

pub async fn backup_restore_stage(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<StageParams>,
) -> Result<Json<StageResult>, AppCommandError> {
    let zip = resolve_prepared_zip(&state.data_dir, &params.source_id)?;
    let (op_id, cancel) = state.workspace_transfer.register_transfer().await;
    let staged =
        restore::stage_restore_core(&zip, &state.data_dir, &state.emitter, &op_id, &cancel).await;
    state.workspace_transfer.finish_transfer(&op_id).await;
    let mut staged = staged?;
    // Dispatched here, not inside the engine: this is the layer that can lock
    // out new ACP connections while writing to the agents' own directories.
    restore::dispatch_external_after_stage(
        &mut staged,
        &state.data_dir,
        &state.connection_manager,
        params.external_mode.unwrap_or_default(),
        &cancel,
    )
    .await;

    // The verified copy now lives in staging, so neither the decrypted archive
    // nor the upload is needed. (A failed stage keeps both for a retry; startup
    // sweeps them.)
    let _ = release_source_core(&state.data_dir, &params.source_id);

    Ok(Json(StageResult {
        needs_restart: true,
        restart_delay_ms: crate::update::runtime::restart_delay_ms(),
        staged,
    }))
}

/// Agents connected right now, so the mode picker can advise closing them
/// before choosing "original locations". Advisory only.
pub async fn backup_active_agents(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<String>>, AppCommandError> {
    Ok(Json(
        restore::active_agent_names(&state.connection_manager).await,
    ))
}

pub async fn backup_list_safety_snapshots(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<restore::SafetySnapshot>>, AppCommandError> {
    let data_dir = state.data_dir.clone();
    let snapshots =
        tokio::task::spawn_blocking(move || restore::list_safety_snapshots_core(&data_dir))
            .await
            .map_err(|e| {
                AppCommandError::task_execution_failed("List snapshots failed")
                    .with_detail(e.to_string())
            })?;
    Ok(Json(snapshots))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RollbackParams {
    pub snapshot_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RollbackResult {
    pub needs_restart: bool,
    pub restart_delay_ms: u64,
    pub snapshot_path: String,
}

pub async fn backup_rollback(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<RollbackParams>,
) -> Result<Json<RollbackResult>, AppCommandError> {
    let data_dir = state.data_dir.clone();
    let snapshot_path = tokio::task::spawn_blocking(move || {
        restore::rollback_to_snapshot_core(&data_dir, &params.snapshot_id)
    })
    .await
    .map_err(|e| {
        AppCommandError::task_execution_failed("Rollback failed").with_detail(e.to_string())
    })??;
    Ok(Json(RollbackResult {
        needs_restart: true,
        restart_delay_ms: crate::update::runtime::restart_delay_ms(),
        snapshot_path,
    }))
}

pub async fn backup_discard_pending(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<bool>, AppCommandError> {
    let data_dir = state.data_dir.clone();
    tokio::task::spawn_blocking(move || restore::discard_pending_restore_core(&data_dir))
        .await
        .map_err(|e| {
            AppCommandError::task_execution_failed("Discard pending failed")
                .with_detail(e.to_string())
        })?
        .map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelParams {
    pub op_id: String,
}

pub async fn backup_cancel(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CancelParams>,
) -> Result<Json<bool>, AppCommandError> {
    Ok(Json(state.workspace_transfer.cancel(&params.op_id).await))
}

/// Resolve an `upload_id` to its temp path, rejecting anything that isn't a
/// bare 32-char simple UUID (defends the join against path traversal).
pub(super) fn resolve_upload(
    state: &AppState,
    upload_id: &str,
) -> Result<PathBuf, AppCommandError> {
    if upload_id.len() != 32 || !upload_id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppCommandError::invalid_input("Invalid upload id"));
    }
    let path = state
        .data_dir
        .join(RESTORE_UPLOAD_DIR)
        .join(format!("{upload_id}.bin"));
    if !path.is_file() {
        return Err(AppCommandError::not_found("Uploaded backup not found"));
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app_error::AppErrorCode;
    use axum::body::Body;
    use axum::extract::FromRequest;

    const BOUNDARY: &str = "codegbackupboundary";

    async fn test_state() -> (Arc<AppState>, tempfile::TempDir) {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let dir = tempfile::tempdir().expect("data dir");
        let state = Arc::new(AppState::new_for_test(db, dir.path().to_path_buf()));
        (state, dir)
    }

    async fn multipart_of(body: String) -> Multipart {
        let req = axum::http::Request::builder()
            .method("POST")
            .header(
                axum::http::header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={BOUNDARY}"),
            )
            .body(Body::from(body))
            .expect("request");
        Multipart::from_request(req, &()).await.expect("multipart")
    }

    fn file_head() -> String {
        format!(
            "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"file\"; \
             filename=\"backup.codeg\"\r\nContent-Type: application/octet-stream\r\n\r\n"
        )
    }

    /// 上传暂存目录里留下的文件。
    fn leftovers(state: &AppState) -> Vec<PathBuf> {
        std::fs::read_dir(state.data_dir.join(RESTORE_UPLOAD_DIR))
            .map(|it| it.filter_map(|e| e.ok()).map(|e| e.path()).collect())
            .unwrap_or_default()
    }

    async fn upload(state: &Arc<AppState>, body: String) -> Result<UploadResult, AppCommandError> {
        backup_upload(Extension(state.clone()), multipart_of(body).await)
            .await
            .map(|Json(r)| r)
    }

    /// 桌面版本地窗口：设置里选好的备份文件按路径交给本机子进程。
    #[test]
    fn prepare_params_accept_a_desktop_src_path() {
        let parsed = serde_json::from_str::<PrepareParams>(
            r#"{"srcPath":"/tmp/backup.codeg.zip","passphrase":null}"#,
        );
        assert!(
            parsed.is_ok(),
            "srcPath must be accepted: {:?}",
            parsed.err()
        );
    }

    /// 导出要从磁盘上的数据库拍快照，内存库做不了。
    async fn disk_state() -> (Arc<AppState>, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("data dir");
        let db = crate::db::test_helpers::fresh_disk_db(dir.path()).await;
        let state = Arc::new(AppState::new_for_test(db, dir.path().to_path_buf()));
        (state, dir)
    }

    /// 用服务器自己的导出接口做一份真的备份，返回存档路径（挪到数据目录外，
    /// 像用户存到「文稿」里那样）。
    async fn exported_backup(state: &Arc<AppState>, out: &std::path::Path) -> PathBuf {
        backup_create_ticket(
            Extension(state.clone()),
            Json(CreateBackupParams {
                include_external_transcripts: false,
                passphrase: None,
            }),
        )
        .await
        .map(|_| ())
        .expect("export");
        let tmp = state.data_dir.join(BACKUP_TMP_DIR);
        let built = std::fs::read_dir(&tmp)
            .expect("export dir")
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .find(|p| p.to_string_lossy().ends_with(".codeg.zip"))
            .expect("exported archive");
        let dest = out.join("codeg-backup-test.codeg.zip");
        std::fs::copy(&built, &dest).expect("copy archive");
        dest
    }

    fn by_path(path: &std::path::Path) -> PrepareParams {
        PrepareParams {
            upload_id: None,
            src_path: Some(path.to_string_lossy().into_owned()),
            passphrase: None,
        }
    }

    #[tokio::test]
    async fn the_desktop_child_prepares_a_backup_by_path_and_keeps_the_file() {
        let (state, _dir) = disk_state().await;
        let out = tempfile::tempdir().expect("out dir");
        let archive = exported_backup(&state, out.path()).await;
        let prepared = prepare_source_for(&state, by_path(&archive), true)
            .await
            .expect("prepare by path");
        assert!(prepared.source_id.is_some());
        assert!(!prepared.preview.encrypted);
        assert!(
            prepared.preview.compatible,
            "reject: {:?}",
            prepared.preview.reject_reason
        );
        assert!(
            archive.exists(),
            "the user's own file must not be taken over"
        );
    }

    #[tokio::test]
    async fn a_standalone_server_refuses_a_src_path() {
        let (state, _dir) = disk_state().await;
        let out = tempfile::tempdir().expect("out dir");
        let archive = exported_backup(&state, out.path()).await;
        let err = prepare_source_for(&state, by_path(&archive), false)
            .await
            .map(|_| ())
            .expect_err("standalone server must refuse srcPath");
        assert_eq!(err.code, AppErrorCode::InvalidInput, "{err:?}");
    }

    #[tokio::test]
    async fn prepare_needs_exactly_one_of_upload_id_and_src_path() {
        let (state, _dir) = test_state().await;
        for (upload_id, src_path) in [
            (None, None),
            (
                Some("x".to_string()),
                Some("/nowhere/backup.codeg.zip".to_string()),
            ),
        ] {
            let params = PrepareParams {
                upload_id,
                src_path,
                passphrase: None,
            };
            let err = prepare_source_for(&state, params, true)
                .await
                .map(|_| ())
                .expect_err("ambiguous params");
            assert_eq!(err.code, AppErrorCode::InvalidInput, "{err:?}");
        }
    }

    #[tokio::test]
    async fn the_web_upload_id_path_still_prepares() {
        let (state, _dir) = disk_state().await;
        let out = tempfile::tempdir().expect("out dir");
        let archive = exported_backup(&state, out.path()).await;
        let bytes = std::fs::read(&archive).expect("read archive");
        let up_dir = state.data_dir.join(RESTORE_UPLOAD_DIR);
        std::fs::create_dir_all(&up_dir).expect("upload dir");
        let upload_id = uuid::Uuid::new_v4().simple().to_string();
        std::fs::write(up_dir.join(format!("{upload_id}.bin")), bytes).expect("write upload");
        let params = PrepareParams {
            upload_id: Some(upload_id),
            src_path: None,
            passphrase: None,
        };
        let prepared = prepare_source_for(&state, params, false)
            .await
            .expect("prepare by upload id");
        assert!(prepared.source_id.is_some());
    }

    #[tokio::test]
    async fn a_complete_backup_upload_is_kept_for_the_restore_flow() {
        let (state, _dir) = test_state().await;
        let body = format!("{}archive-bytes\r\n--{BOUNDARY}--\r\n", file_head());
        let r = upload(&state, body).await.expect("upload succeeds");
        assert_eq!(r.file_name, "backup.codeg");
        let path = resolve_upload(&state, &r.upload_id).expect("upload is resolvable");
        assert_eq!(std::fs::read(path).expect("read"), b"archive-bytes");
    }

    #[tokio::test]
    async fn a_garbled_backup_upload_is_400() {
        let (state, _dir) = test_state().await;
        let err = upload(&state, "this is not multipart at all".to_string())
            .await
            .map(|_| ())
            .expect_err("garbled body");
        assert_eq!(err.code, AppErrorCode::InvalidInput, "{err:?}");
        assert_eq!(err.message, "Invalid multipart upload");
        assert!(leftovers(&state).is_empty());
    }

    #[tokio::test]
    async fn a_truncated_backup_upload_is_400_and_leaves_nothing_behind() {
        let (state, _dir) = test_state().await;
        // 文件那一段没有结尾的 boundary：读数据块时出错。
        let body = format!("{}partial archive", file_head());
        let err = upload(&state, body)
            .await
            .map(|_| ())
            .expect_err("truncated");
        assert_eq!(err.code, AppErrorCode::InvalidInput, "{err:?}");
        assert_eq!(err.message, "Failed to read upload chunk");
        assert!(leftovers(&state).is_empty(), "{:?}", leftovers(&state));
    }

    #[tokio::test]
    async fn a_backup_upload_without_a_file_field_is_400() {
        let (state, _dir) = test_state().await;
        let body = format!(
            "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"other\"\r\n\r\nx\r\n--{BOUNDARY}--\r\n"
        );
        let err = upload(&state, body)
            .await
            .map(|_| ())
            .expect_err("no file field");
        assert_eq!(err.code, AppErrorCode::InvalidInput, "{err:?}");
        assert_eq!(err.message, "Multipart upload is missing the `file` field");
    }

    #[tokio::test]
    async fn a_backup_upload_over_the_size_cap_is_400() {
        let dir = tempfile::tempdir().expect("dir");
        let dest = dir.path().join("x.bin");
        let body = format!("{}0123456789\r\n--{BOUNDARY}--\r\n", file_head());
        let err = receive_upload(&mut multipart_of(body).await, &dest, Some(4))
            .await
            .map(|_| ())
            .expect_err("over the cap");
        assert_eq!(err.code, AppErrorCode::InvalidInput, "{err:?}");
        assert_eq!(
            err.message,
            "Uploaded backup exceeds the configured size limit"
        );
    }
}
