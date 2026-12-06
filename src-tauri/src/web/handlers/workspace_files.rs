//! HTTP endpoints for uploading/downloading workspace files.
//!
//! These exist for issue #179 — the web/server build has no native file
//! dialogs, so the file-tree context menu needs network endpoints to move
//! bytes between the operator's browser and the workspace on disk. The
//! Tauri build keeps using the OS file picker, so the routes are gated to
//! web mode in the UI but live in the shared router so the desktop's
//! built-in web service is functional too.
//!
//! All three endpoints share the same base path-safety contract: caller
//! passes a `root_path` (the absolute path of an opened workspace) plus a
//! relative path that must not contain `..` or absolute components, and the
//! handler joins them.
//!
//! Symlinks are then treated differently by direction. **Upload** additionally
//! `canonicalize`s and requires the result to stay under the canonical root
//! (or inside a registered link), because following a stray link would leave
//! files outside the workspace. **Download** applies only the lexical boundary
//! (`folders::ensure_user_navigable_path`): it is the file tree's own
//! context-menu action on a row the user can already open in the editor, and
//! refusing symlinked folders there is what broke issue #430.

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use async_zip::tokio::write::ZipFileWriter;
use async_zip::{Compression, ZipEntryBuilder};
use axum::body::{Body, Bytes};
use axum::extract::{Extension, Multipart, Path as AxumPath};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures::stream;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::io::ReaderStream;

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::workspace_transfer::{DownloadKind, DownloadTicketIssued, DownloadTicketSpec};

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadWorkspaceFileResult {
    pub path: String,
    pub name: String,
    pub size: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadWorkspaceParams {
    pub root_path: String,
    pub path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadTicketRequest {
    pub root_path: String,
    pub path: String,
    pub kind: DownloadKind,
}

// ---------------------------------------------------------------------------
// Path safety helpers
// ---------------------------------------------------------------------------

fn validate_relative_components(rel: &Path) -> Result<(), AppCommandError> {
    if rel.is_absolute() {
        return Err(AppCommandError::invalid_input("Path must be relative"));
    }
    for component in rel.components() {
        match component {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir => {
                return Err(AppCommandError::invalid_input("Path cannot contain '..'"));
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(AppCommandError::invalid_input("Invalid path component"));
            }
        }
    }
    Ok(())
}

fn resolve_relative_path(root: &Path, rel: &str) -> Result<PathBuf, AppCommandError> {
    let rel_path = Path::new(rel);
    validate_relative_components(rel_path)?;
    Ok(root.join(rel_path))
}

/// Strict confinement, for the upload path: a write that resolves outside the
/// root leaves a file there, so an unvetted symlink must never be followed.
fn ensure_inside_root(root: &Path, target: &Path) -> Result<(), AppCommandError> {
    let canonical_root = std::fs::canonicalize(root).map_err(AppCommandError::io)?;
    let canonical_target = std::fs::canonicalize(target).map_err(AppCommandError::io)?;
    if !crate::commands::folders::is_within_workspace(&canonical_root, &canonical_target) {
        return Err(AppCommandError::invalid_input(
            "Resolved path escapes workspace root",
        ));
    }
    Ok(())
}

/// Walk from `root` toward `target` one segment at a time and reject if any
/// already-existing component is a symlink. `target` must be a descendant of
/// `root` (callers compose it via `resolve_relative_path`).
///
/// This runs *before* `create_dir_all`, which would otherwise follow a
/// symlink mid-chain and silently create new directories outside the
/// workspace. The earlier post-hoc `canonicalize` check caught the
/// escape but the side-effect (empty dir at the symlink target) was
/// already on disk.
///
/// The one symlink that *is* followed is a directory the user explicitly linked
/// into this root (see [`crate::folder_links`]) — uploading into a linked
/// project is the point of a multi-folder workspace. The walk continues from
/// the *resolved* target, so a stray symlink inside the linked project is still
/// rejected.
///
/// Returns the link-free equivalent of `target`. Callers must use that path for
/// `create_dir_all` and the commit rather than the one they passed in: re-walking
/// the original would resolve the link a second time, and a link swapped in
/// between the two walks would place directories somewhere this check never saw.
fn resolve_upload_chain(root: &Path, target: &Path) -> Result<PathBuf, AppCommandError> {
    let rel = target
        .strip_prefix(root)
        .map_err(|_| AppCommandError::invalid_input("Target path is not under workspace root"))?;
    let canonical_root = std::fs::canonicalize(root).map_err(AppCommandError::io)?;
    let mut current = root.to_path_buf();
    // Once a component is missing, everything below it is missing too — there is
    // nothing left for `create_dir_all` to follow into, so the remaining
    // segments are appended without stat'ing them.
    let mut reached_missing = false;
    for component in rel.components() {
        let segment = match component {
            Component::Normal(s) => s,
            Component::CurDir => continue,
            _ => {
                return Err(AppCommandError::invalid_input(
                    "Invalid path component while validating upload target",
                ));
            }
        };
        current.push(segment);
        if reached_missing {
            continue;
        }
        match std::fs::symlink_metadata(&current) {
            Ok(md) => {
                if md.file_type().is_symlink() {
                    let resolved = std::fs::canonicalize(&current).map_err(AppCommandError::io)?;
                    if !crate::folder_links::is_allowed(&canonical_root, &resolved) {
                        return Err(AppCommandError::invalid_input(
                            "Upload path traverses a symlink; refuse to follow it",
                        ));
                    }
                    // Continue from the real directory so the rest of the chain
                    // is validated against it rather than through the link.
                    current = resolved;
                } else if !md.is_dir() {
                    // 路径上的这一段是个文件：调用方给的路径走不通，不是服务器出错。
                    return Err(AppCommandError::invalid_input(UPLOAD_PATH_BLOCKED)
                        .with_detail(current.to_string_lossy().to_string()));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                reached_missing = true;
            }
            Err(e) => return Err(upload_io_error("I/O operation failed", e)),
        }
    }
    Ok(current)
}

/// 上传时文件系统报的错，按是谁的错分开：路径上挡着一个文件是调用方的错
/// （400），没有权限是 403，其余才算服务器自己的 I/O 故障（500）。
fn upload_io_error(what: &str, e: std::io::Error) -> AppCommandError {
    match e.kind() {
        std::io::ErrorKind::NotADirectory | std::io::ErrorKind::AlreadyExists => {
            AppCommandError::invalid_input(UPLOAD_PATH_BLOCKED).with_detail(e.to_string())
        }
        std::io::ErrorKind::PermissionDenied => AppCommandError::io(e),
        _ => AppCommandError::io_error(what.to_string()).with_detail(e.to_string()),
    }
}

/// 提交上传（hard_link 不支持、退回 rename 也失败）时的错误：目标位置被别的
/// 文件或目录占了、路径中间有一段是文件、没有权限，都是调用方的事，不报成
/// 服务器出错；其余照旧是 I/O 故障。
fn upload_commit_error(hard_link_err: &std::io::Error, e: std::io::Error) -> AppCommandError {
    let detail = format!("hard_link_err={hard_link_err} rename_err={e}");
    match e.kind() {
        std::io::ErrorKind::AlreadyExists => {
            AppCommandError::already_exists("A file with this name already exists")
                .with_detail(detail)
        }
        std::io::ErrorKind::IsADirectory | std::io::ErrorKind::DirectoryNotEmpty => {
            AppCommandError::invalid_input(
                "Refusing to overwrite an existing directory with a file",
            )
            .with_detail(detail)
        }
        std::io::ErrorKind::NotADirectory => {
            AppCommandError::invalid_input(UPLOAD_PATH_BLOCKED).with_detail(detail)
        }
        std::io::ErrorKind::PermissionDenied => AppCommandError::io(e).with_detail(detail),
        _ => AppCommandError::io_error("Failed to commit upload").with_detail(detail),
    }
}

/// 上传路径上有一段已经是文件、不是目录。
const UPLOAD_PATH_BLOCKED: &str = "A file is in the way of the upload path";

/// Strip cross-platform-hostile characters from a single path segment.
/// Empty / all-dots input collapses to `"file"` so the rename can succeed
/// even when the browser hands us a degenerate name.
fn sanitize_segment(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0' => '_',
            other => other,
        })
        .collect();
    let trimmed = cleaned
        .trim_matches(|c: char| c.is_whitespace())
        .trim_end_matches('.');
    if trimmed.is_empty() || trimmed.chars().all(|c| c == '.') {
        "file".to_string()
    } else {
        trimmed.to_string()
    }
}

fn sanitize_relative_subpath(raw: &str) -> Result<String, AppCommandError> {
    let raw_parts: Vec<&str> = raw
        .split(['/', '\\'])
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    if raw_parts.is_empty() {
        return Err(AppCommandError::invalid_input("Invalid upload path"));
    }
    // Reject parent-dir traversal *before* `sanitize_segment` collapses
    // it to "file" — otherwise the check would never fire and a request
    // for `../escape` would silently rewrite to `file/escape`, hiding the
    // operator's intent (and surprising whoever audits the resulting
    // path on disk).
    if raw_parts.contains(&"..") {
        return Err(AppCommandError::invalid_input("Path cannot contain '..'"));
    }
    let parts: Vec<String> = raw_parts.iter().map(|s| sanitize_segment(s)).collect();
    Ok(parts.join("/"))
}

fn header_safe_filename(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_control() || c == '"' || c == '\\' {
                '_'
            } else if c.is_ascii() {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn attachment_header(name: &str) -> Option<HeaderValue> {
    HeaderValue::from_str(&format!(
        "attachment; filename=\"{}\"; filename*=UTF-8''{}",
        header_safe_filename(name),
        urlencoding::encode(name)
    ))
    .ok()
}

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

/// Stream a single file from the operator's browser into the workspace.
///
/// Expected multipart fields (order matters — text fields must precede
/// `file` so the handler can resolve the destination before any bytes
/// land on disk):
///   * `root_path` — absolute path of the opened workspace folder
///   * `target_path` — relative directory under `root_path` to upload
///     into. Empty / missing means workspace root.
///   * `relative_path` — optional relative path *including filename*
///     used for folder uploads to preserve directory structure. When
///     present, the browser's filename is ignored.
///   * `file` — the file payload.
///
/// 每个请求只收一个 `file`；整个请求解析完之前，不会有文件落到最终名字下。
/// 请求中途被拒时，暂存文件和这次新建的空目录都会删掉。
pub async fn upload_workspace_file(
    Extension(state): Extension<Arc<AppState>>,
    mut multipart: Multipart,
) -> Result<Json<UploadWorkspaceFileResult>, AppCommandError> {
    let _permit = state
        .workspace_transfer
        .workspace_upload_semaphore
        .acquire()
        .await
        .map_err(|_| {
            AppCommandError::task_execution_failed("Workspace upload semaphore is closed")
        })?;

    let mut root_path: Option<String> = None;
    let mut target_path: Option<String> = None;
    let mut relative_path: Option<String> = None;
    let mut staged: Option<StagedUpload> = None;

    while let Some(mut field) = multipart.next_field().await.map_err(|e| {
        AppCommandError::invalid_input("Invalid multipart upload").with_detail(e.to_string())
    })? {
        let name = field.name().unwrap_or("").to_string();
        match name.as_str() {
            "root_path" | "rootPath" => {
                root_path = Some(field.text().await.map_err(|e| {
                    AppCommandError::invalid_input("Failed to read root_path field")
                        .with_detail(e.to_string())
                })?);
            }
            "target_path" | "targetPath" => {
                target_path = Some(field.text().await.map_err(|e| {
                    AppCommandError::invalid_input("Failed to read target_path field")
                        .with_detail(e.to_string())
                })?);
            }
            "relative_path" | "relativePath" => {
                relative_path = Some(field.text().await.map_err(|e| {
                    AppCommandError::invalid_input("Failed to read relative_path field")
                        .with_detail(e.to_string())
                })?);
            }
            "file" => {
                if staged.is_some() {
                    return Err(AppCommandError::invalid_input(
                        "Multiple `file` fields are not supported per request",
                    ));
                }
                let root_str = root_path.as_deref().ok_or_else(|| {
                    AppCommandError::invalid_input(
                        "root_path field must appear before the file field",
                    )
                })?;
                let root = PathBuf::from(root_str);
                if !root.exists() || !root.is_dir() {
                    return Err(AppCommandError::not_found(
                        "Workspace folder does not exist",
                    ));
                }
                let canonical_root = std::fs::canonicalize(&root).map_err(AppCommandError::io)?;

                let file_name_hint = field
                    .file_name()
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| "file".to_string());

                let final_rel = compute_final_rel(
                    target_path.as_deref().unwrap_or(""),
                    relative_path.as_deref().unwrap_or(""),
                    &file_name_hint,
                )?;
                let final_abs = resolve_relative_path(&root, &final_rel)?;
                // 从这里起，提前返回会丢弃 stage，由它清理暂存文件和新建的目录。
                let mut stage = StagedUpload {
                    root: root.clone(),
                    final_rel,
                    final_abs,
                    staging_path: None,
                    created_dirs: Vec::new(),
                    written: 0,
                };

                if let Some(parent) = stage.final_abs.parent() {
                    // Reject *before* touching the filesystem if any existing
                    // component along the path is a symlink the user did not
                    // authorize — otherwise `create_dir_all` would follow the
                    // link and create directories outside the workspace before
                    // the canonical check below could fire. The resolved parent
                    // replaces the original: everything downstream then operates
                    // on real directories, so a link swapped in afterwards can't
                    // redirect the write.
                    let resolved_parent = resolve_upload_chain(&root, parent)?;
                    // 按解析后的真实路径记下将要新建的目录，失败时只删这些。
                    stage.created_dirs = missing_dirs(&resolved_parent);
                    tokio::fs::create_dir_all(&resolved_parent)
                        .await
                        .map_err(|e| upload_io_error("Failed to create upload directory", e))?;
                    let canonical_parent =
                        std::fs::canonicalize(&resolved_parent).map_err(AppCommandError::io)?;
                    if !crate::commands::folders::is_within_workspace(
                        &canonical_root,
                        &canonical_parent,
                    ) {
                        return Err(AppCommandError::invalid_input(
                            "Resolved path escapes workspace root",
                        ));
                    }
                    if let Some(file_name) = stage.final_abs.file_name() {
                        stage.final_abs = canonical_parent.join(file_name);
                    }
                }
                let final_abs = stage.final_abs.clone();

                if final_abs.is_dir() {
                    return Err(AppCommandError::invalid_input(
                        "Refusing to overwrite an existing directory with a file",
                    ));
                }
                if final_abs.exists() {
                    return Err(AppCommandError::already_exists(
                        "A file with this name already exists",
                    ));
                }

                let staging_name = format!(".codeg-upload-{}.part", uuid::Uuid::new_v4().simple());
                let staging_path = final_abs
                    .parent()
                    .map(|p| p.join(&staging_name))
                    .ok_or_else(|| {
                        AppCommandError::invalid_input("Cannot determine parent directory")
                    })?;

                let mut out = tokio::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&staging_path)
                    .await
                    .map_err(|e| upload_io_error("Failed to create staging file", e))?;
                stage.staging_path = Some(staging_path);

                let mut written: u64 = 0;
                let stream_result: Result<(), AppCommandError> = async {
                    while let Some(chunk) = field.chunk().await.map_err(|e| {
                        AppCommandError::invalid_input("Failed to read upload chunk")
                            .with_detail(e.to_string())
                    })? {
                        let new_total = written.saturating_add(chunk.len() as u64);
                        out.write_all(&chunk).await.map_err(|e| {
                            AppCommandError::io_error("Failed to write chunk")
                                .with_detail(e.to_string())
                        })?;
                        written = new_total;
                    }
                    out.flush().await.map_err(|e| {
                        AppCommandError::io_error("Failed to flush staging file")
                            .with_detail(e.to_string())
                    })?;
                    Ok(())
                }
                .await;
                drop(out);
                // 写入失败时直接返回，stage 被丢弃时会清理。
                stream_result?;
                stage.written = written;

                // Empty files are valid in a workspace (`.gitkeep`,
                // `__init__.py`, placeholder configs) — only chat
                // attachments need the "must contain bytes" guard, since
                // those feed an LLM. Don't reject here.

                // 先不提交：整个请求解析完、确认合法以后才放到最终名字下。
                staged = Some(stage);
            }
            _ => {
                // Drain unknown fields to keep the parser moving.
                let _ = field.bytes().await;
            }
        }
    }

    let Some(stage) = staged else {
        return Err(AppCommandError::invalid_input("Missing `file` field"));
    };
    commit_staged_upload(stage).await.map(Json)
}

/// 一次上传读完以后、提交之前的状态。被丢弃（请求中途失败）时把暂存文件
/// 和这次新建的空目录删掉，工作区回到请求之前的样子。
struct StagedUpload {
    root: PathBuf,
    final_rel: String,
    final_abs: PathBuf,
    staging_path: Option<PathBuf>,
    /// 这次请求新建的目录，最深的在前。
    created_dirs: Vec<PathBuf>,
    written: u64,
}

impl Drop for StagedUpload {
    fn drop(&mut self) {
        if let Some(staging) = self.staging_path.take() {
            let _ = std::fs::remove_file(&staging);
        }
        // 只删空目录（remove_dir），绝不用 remove_dir_all：别的请求恰好往里放了
        // 东西，或者目录已经不在了，就停下。
        for dir in &self.created_dirs {
            if std::fs::remove_dir(dir).is_err() {
                break;
            }
        }
    }
}

/// `create_dir_all(dir)` 将要新建的那几层目录，最深的在前。
/// 必须传 `resolve_upload_chain` 解析后的路径，才不会顺着链接去删。
fn missing_dirs(dir: &Path) -> Vec<PathBuf> {
    dir.ancestors()
        .take_while(|p| !p.as_os_str().is_empty() && std::fs::symlink_metadata(p).is_err())
        .map(Path::to_path_buf)
        .collect()
}

/// 把暂存文件提交到最终名字下。
async fn commit_staged_upload(
    mut stage: StagedUpload,
) -> Result<UploadWorkspaceFileResult, AppCommandError> {
    let staging_path = stage
        .staging_path
        .clone()
        .ok_or_else(|| AppCommandError::io_error("Upload staging file is missing"))?;
    let final_abs = stage.final_abs.clone();

    // Commit the staging file onto the final name atomically.
    // `hard_link` errors with `AlreadyExists` instead of
    // silently overwriting, which closes the TOCTOU window
    // that a bare `rename` leaves open on Unix (rename(2)
    // replaces an existing destination). On filesystems that
    // don't support hard links (Windows FAT32, cross-device,
    // some FUSE mounts) we fall back to `rename` — that path
    // still has the narrow race but it's the best we can do
    // there, and the user is uploading into their own
    // workspace so the race window has no security impact.
    // 提交失败时直接返回，stage 被丢弃时会清理暂存文件和新建的目录。
    let commit_method: &str = match tokio::fs::hard_link(&staging_path, &final_abs).await {
        Ok(()) => "hard_link",
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            return Err(AppCommandError::already_exists(
                "A file with this name already exists",
            ));
        }
        Err(hard_link_err) => {
            if let Err(e) = tokio::fs::rename(&staging_path, &final_abs).await {
                return Err(upload_commit_error(&hard_link_err, e));
            }
            // 暂存名已经改成最终名，不用再删。
            stage.staging_path = None;
            "rename"
        }
    };
    // 文件已经放进这些目录，它们不再是空的，也不该删。
    stage.created_dirs.clear();
    let root = stage.root.clone();
    let final_rel = stage.final_rel.clone();
    let written = stage.written;
    // 只删剩下的暂存名（hard_link 那条路）。
    drop(stage);

    // Defense in depth: re-check that the committed path is
    // inside the root. If a symlink got swapped under us, undo.
    if let Err(err) = ensure_inside_root(&root, &final_abs) {
        let _ = tokio::fs::remove_file(&final_abs).await;
        return Err(err);
    }

    // Sanity verification: the API has been observed to
    // return success while leaving nothing on disk. Stat the
    // final path BEFORE responding so a regression surfaces
    // as an error here instead of as a phantom file in the
    // tree that delete/edit can't touch. Use symlink_metadata
    // (NOT exists()) so a dangling link is detected too.
    if let Err(err) = tokio::fs::symlink_metadata(&final_abs).await {
        tracing::error!(
            "[workspace_files] upload commit verification FAILED: \
             final_abs={} commit_method={} written={} err={}",
            final_abs.display(),
            commit_method,
            written,
            err
        );
        return Err(AppCommandError::io_error(
            "Upload appeared to succeed but the file is missing",
        )
        .with_detail(format!(
            "final_abs={} commit_method={} err={}",
            final_abs.display(),
            commit_method,
            err
        )));
    }

    let name = final_abs
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file")
        .to_string();

    Ok(UploadWorkspaceFileResult {
        path: final_rel,
        name,
        size: written,
    })
}

fn compute_final_rel(
    target_dir: &str,
    relative_path: &str,
    file_name_hint: &str,
) -> Result<String, AppCommandError> {
    let target_dir_clean = target_dir.trim().trim_end_matches(['/', '\\']);
    let body = if !relative_path.trim().is_empty() {
        sanitize_relative_subpath(relative_path)?
    } else {
        let last = file_name_hint
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(file_name_hint);
        sanitize_segment(last)
    };
    let combined = if target_dir_clean.is_empty() {
        body
    } else {
        let dir = sanitize_relative_subpath(target_dir_clean)?;
        format!("{dir}/{body}")
    };
    // Final sanity check — re-validate the joined path as relative
    // components only.
    validate_relative_components(Path::new(&combined))?;
    Ok(combined)
}

// ---------------------------------------------------------------------------
// Download tickets
// ---------------------------------------------------------------------------

pub async fn create_download_ticket(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<DownloadTicketRequest>,
) -> Result<Json<DownloadTicketIssued>, AppCommandError> {
    let issued = create_download_ticket_core(
        state.workspace_transfer.clone(),
        params,
        "/api/workspace_download".to_string(),
    )
    .await?;
    Ok(Json(issued))
}

async fn create_download_ticket_core(
    manager: Arc<crate::workspace_transfer::WorkspaceTransferManager>,
    params: DownloadTicketRequest,
    base_url: String,
) -> Result<DownloadTicketIssued, AppCommandError> {
    let (root_path, target_path, filename) = match params.kind {
        DownloadKind::File => {
            let root = PathBuf::from(&params.root_path);
            let target = resolve_download_file_target(&params.root_path, &params.path)?;
            let filename = target
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("download")
                .to_string();
            (root, target, filename)
        }
        DownloadKind::Dir => {
            let root = PathBuf::from(&params.root_path);
            let (target, dir_name) = resolve_download_dir_target(&params.root_path, &params.path)?;
            // 领票据时就把名字有问题的情况报出来，网页能直接显示「下载失败」。
            plan_zip_entries(target.clone()).await?;
            (root, target, format!("{dir_name}.zip"))
        }
    };

    let ticket = manager
        .issue_download_ticket(DownloadTicketSpec {
            root_path,
            target_path,
            relative_path: params.path,
            kind: params.kind,
            filename,
        })
        .await;

    let url_base = base_url.trim_end_matches('/');
    Ok(DownloadTicketIssued {
        url: format!("{url_base}/{}", ticket.ticket),
        ..ticket
    })
}

pub async fn consume_download_ticket(
    Extension(state): Extension<Arc<AppState>>,
    AxumPath(ticket): AxumPath<String>,
) -> Result<Response, AppCommandError> {
    let Some(ticket) = state
        .workspace_transfer
        .consume_download_ticket(&ticket)
        .await
    else {
        return Err(AppCommandError::not_found(
            "Download ticket is invalid or expired",
        ));
    };

    match ticket.kind {
        DownloadKind::File => {
            let target = resolve_download_file_target(
                &ticket.root_path.to_string_lossy(),
                &ticket.relative_path,
            )?;
            stream_file_response(&target, &ticket.filename).await
        }
        DownloadKind::Dir => {
            let (target, _) = resolve_download_dir_target(
                &ticket.root_path.to_string_lossy(),
                &ticket.relative_path,
            )?;
            stream_zip_response(state.workspace_transfer.clone(), target, ticket.filename).await
        }
    }
}

fn ensure_workspace_root(root: &Path) -> Result<(), AppCommandError> {
    if !root.exists() || !root.is_dir() {
        return Err(AppCommandError::not_found(
            "Workspace folder does not exist",
        ));
    }
    Ok(())
}

fn resolve_download_file_target(
    root_path: &str,
    rel_path: &str,
) -> Result<PathBuf, AppCommandError> {
    let root = PathBuf::from(root_path);
    ensure_workspace_root(&root)?;
    let target = resolve_relative_path(&root, rel_path)?;
    if !target.exists() {
        return Err(AppCommandError::not_found("File does not exist"));
    }
    if !target.is_file() {
        return Err(AppCommandError::invalid_input("Path is not a file"));
    }
    // Downloading is the tree's own context-menu action, so it uses the same
    // boundary as opening the file in the editor: a symlink living inside the
    // workspace is part of it. (Uploads keep the strict rule above.)
    crate::commands::folders::ensure_user_navigable_path(&root, &target)?;
    Ok(target)
}

fn resolve_download_dir_target(
    root_path: &str,
    rel_path: &str,
) -> Result<(PathBuf, String), AppCommandError> {
    let root = PathBuf::from(root_path);
    ensure_workspace_root(&root)?;
    if rel_path.is_empty() {
        let name = root
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("workspace")
            .to_string();
        return Ok((root, name));
    }

    let resolved = resolve_relative_path(&root, rel_path)?;
    if !resolved.exists() {
        return Err(AppCommandError::not_found("Directory does not exist"));
    }
    if !resolved.is_dir() {
        return Err(AppCommandError::invalid_input("Path is not a directory"));
    }
    crate::commands::folders::ensure_user_navigable_path(&root, &resolved)?;
    let name = resolved
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("folder")
        .to_string();
    Ok((resolved, name))
}

// ---------------------------------------------------------------------------
// Download (single file)
// ---------------------------------------------------------------------------

pub async fn download_workspace_file(
    Json(params): Json<DownloadWorkspaceParams>,
) -> Result<Response, AppCommandError> {
    let target = resolve_download_file_target(&params.root_path, &params.path)?;
    let name = target
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("download")
        .to_string();
    stream_file_response(&target, &name).await
}

pub(crate) async fn stream_file_response(
    target: &Path,
    name: &str,
) -> Result<Response, AppCommandError> {
    let metadata = tokio::fs::metadata(&target)
        .await
        .map_err(AppCommandError::io)?;
    let size = metadata.len();
    let file = tokio::fs::File::open(&target)
        .await
        .map_err(AppCommandError::io)?;

    let body_stream = stream::unfold(file, |mut file| async move {
        let mut buf = vec![0u8; 64 * 1024];
        match file.read(&mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                let bytes: Bytes = buf.into();
                Some((Ok::<_, std::io::Error>(bytes), file))
            }
            Err(e) => Some((Err(e), file)),
        }
    });
    let body = Body::from_stream(body_stream);

    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    if let Ok(v) = HeaderValue::from_str(&size.to_string()) {
        headers.insert(header::CONTENT_LENGTH, v);
    }
    if let Some(v) = attachment_header(name) {
        headers.insert(header::CONTENT_DISPOSITION, v);
    }

    Ok((StatusCode::OK, headers, body).into_response())
}

// ---------------------------------------------------------------------------
// Download (directory as ZIP)
// ---------------------------------------------------------------------------

pub async fn download_workspace_dir(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<DownloadWorkspaceParams>,
) -> Result<Response, AppCommandError> {
    let (dir_path, dir_name) = resolve_download_dir_target(&params.root_path, &params.path)?;
    stream_zip_response(
        state.workspace_transfer.clone(),
        dir_path,
        format!("{dir_name}.zip"),
    )
    .await
}

async fn stream_zip_response(
    manager: Arc<crate::workspace_transfer::WorkspaceTransferManager>,
    dir_path: PathBuf,
    zip_name: String,
) -> Result<Response, AppCommandError> {
    // 先列好清单：名字有问题时在 200 之前返回 400，不会发出半截的包。
    let entries = plan_zip_entries(dir_path.clone()).await?;
    let body = Body::from_stream(zip_body_stream(manager, dir_path, entries));

    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/zip"),
    );
    if let Some(v) = attachment_header(&zip_name) {
        headers.insert(header::CONTENT_DISPOSITION, v);
    }
    Ok((StatusCode::OK, headers, body).into_response())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ZipEntryKind {
    Dir,
    File,
}

/// ZIP 清单里的一项：源路径、条目名（用 `/` 拼接）、类型、权限位。
#[derive(Debug, Clone)]
struct ZipPlanEntry {
    path: PathBuf,
    name: String,
    kind: ZipEntryKind,
    mode: u16,
}

/// 相对路径转成 ZIP 条目名。不是 UTF-8、或某一段含反斜杠的名字在 ZIP 里没法
/// 正确表示（解压时反斜杠会被当成分隔符，和别的条目撞名），直接报错；不做转义，
/// 任何转义都可能和字面就叫那个名字的文件撞上。
fn zip_entry_name(rel: &Path) -> Result<String, AppCommandError> {
    let refuse = || {
        AppCommandError::invalid_input(
            "Folder contains a name that cannot be stored in a ZIP download",
        )
        .with_detail(rel.to_string_lossy().to_string())
    };
    let mut parts: Vec<&str> = Vec::new();
    for component in rel.components() {
        let segment = component.as_os_str().to_str().ok_or_else(refuse)?;
        if segment.contains('\\') {
            return Err(refuse());
        }
        parts.push(segment);
    }
    Ok(parts.join("/"))
}

/// 条目的权限位：Unix 上照抄源文件的普通权限位（不带 setuid、setgid、sticky）。
#[cfg(unix)]
fn zip_entry_mode(metadata: &std::fs::Metadata, _kind: ZipEntryKind) -> u16 {
    use std::os::unix::fs::PermissionsExt;
    (metadata.permissions().mode() & 0o777) as u16
}

#[cfg(not(unix))]
fn zip_entry_mode(_metadata: &std::fs::Metadata, kind: ZipEntryKind) -> u16 {
    match kind {
        ZipEntryKind::Dir => 0o755,
        ZipEntryKind::File => 0o644,
    }
}

/// 打包前把要写进 ZIP 的条目全部列好。跳过根目录本身、符号链接和其他
/// 非文件非目录的条目；名字有问题直接报错。
async fn plan_zip_entries(dir: PathBuf) -> Result<Vec<ZipPlanEntry>, AppCommandError> {
    tokio::task::spawn_blocking(move || {
        let mut entries = Vec::new();
        let mut symlinks_skipped: u64 = 0;
        for entry in walkdir::WalkDir::new(&dir).follow_links(false) {
            let entry = entry.map_err(|e| {
                AppCommandError::io_error("Failed to walk directory").with_detail(e.to_string())
            })?;
            let path = entry.path();
            let rel = match path.strip_prefix(&dir) {
                Ok(r) => r,
                Err(_) => continue,
            };
            if rel.as_os_str().is_empty() {
                continue;
            }
            let file_type = entry.file_type();
            if file_type.is_symlink() {
                symlinks_skipped = symlinks_skipped.saturating_add(1);
                continue;
            }
            let kind = if file_type.is_dir() {
                ZipEntryKind::Dir
            } else if file_type.is_file() {
                ZipEntryKind::File
            } else {
                continue;
            };
            let name = zip_entry_name(rel)?;
            let metadata = entry.metadata().map_err(|e| {
                AppCommandError::io_error("Failed to walk directory").with_detail(e.to_string())
            })?;
            entries.push(ZipPlanEntry {
                path: path.to_path_buf(),
                name,
                kind,
                mode: zip_entry_mode(&metadata, kind),
            });
        }
        if symlinks_skipped > 0 {
            tracing::warn!(
                "[workspace_files] download_workspace_dir: skipped {} symlink entries under {}",
                symlinks_skipped,
                dir.display()
            );
        }
        Ok(entries)
    })
    .await
    .map_err(|e| {
        AppCommandError::task_execution_failed("Failed to plan ZIP download")
            .with_detail(e.to_string())
    })?
}

fn zip_body_stream(
    manager: Arc<crate::workspace_transfer::WorkspaceTransferManager>,
    dir_path: PathBuf,
    entries: Vec<ZipPlanEntry>,
) -> ReaderStream<tokio::io::DuplexStream> {
    let (reader, writer) = tokio::io::duplex(8 * 64 * 1024);
    tokio::spawn(async move {
        let result = write_zip_archive_to_stream(manager, entries, writer).await;
        if let Err(err) = result {
            tracing::error!(
                "[workspace_files] streaming zip failed for {}: {}{}",
                dir_path.display(),
                err.message,
                err.detail
                    .as_deref()
                    .map(|detail| format!(" ({detail})"))
                    .unwrap_or_default()
            );
        }
    });
    ReaderStream::with_capacity(reader, 64 * 1024)
}

async fn write_zip_archive_to_stream(
    manager: Arc<crate::workspace_transfer::WorkspaceTransferManager>,
    entries: Vec<ZipPlanEntry>,
    sink: tokio::io::DuplexStream,
) -> Result<(), AppCommandError> {
    use futures_lite::io::AsyncWriteExt as _;

    let _permit =
        manager.zip_semaphore.acquire().await.map_err(|_| {
            AppCommandError::task_execution_failed("Workspace ZIP semaphore is closed")
        })?;

    let mut writer = ZipFileWriter::with_tokio(sink);

    for entry in entries {
        match entry.kind {
            ZipEntryKind::Dir => {
                let builder =
                    ZipEntryBuilder::new(format!("{}/", entry.name).into(), Compression::Deflate)
                        .unix_permissions(entry.mode);
                writer.write_entry_whole(builder, &[]).await.map_err(|e| {
                    AppCommandError::io_error("Failed to add dir to zip").with_detail(e.to_string())
                })?;
            }
            ZipEntryKind::File => {
                let builder = ZipEntryBuilder::new(entry.name.into(), Compression::Deflate)
                    .unix_permissions(entry.mode);
                let mut entry_writer = writer.write_entry_stream(builder).await.map_err(|e| {
                    AppCommandError::io_error("Failed to start zip entry")
                        .with_detail(e.to_string())
                })?;
                let mut f = tokio::fs::File::open(&entry.path)
                    .await
                    .map_err(AppCommandError::io)?;
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    let n = f.read(&mut buf).await.map_err(AppCommandError::io)?;
                    if n == 0 {
                        break;
                    }
                    entry_writer.write_all(&buf[..n]).await.map_err(|e| {
                        AppCommandError::io_error("Failed to write zip entry")
                            .with_detail(e.to_string())
                    })?;
                }
                entry_writer.close().await.map_err(|e| {
                    AppCommandError::io_error("Failed to close zip entry")
                        .with_detail(e.to_string())
                })?;
            }
        }
    }
    writer.close().await.map_err(|e| {
        AppCommandError::io_error("Failed to finalize zip").with_detail(e.to_string())
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::StreamExt as _;

    #[test]
    fn sanitize_segment_replaces_hostile_chars_and_handles_dots() {
        // sanitize_segment is the *per-segment* sanitizer — it is not
        // expected to extract the basename; that's `sanitize_relative_subpath`'s
        // job. Hostile chars are replaced and degenerate inputs collapse
        // to "file" so the rename succeeds.
        assert_eq!(sanitize_segment("a:b*c?\"d"), "a_b_c__d");
        assert_eq!(sanitize_segment("..."), "file");
        assert_eq!(sanitize_segment(""), "file");
        assert_eq!(sanitize_segment("normal.txt"), "normal.txt");
    }

    #[test]
    fn sanitize_relative_subpath_joins_clean() {
        assert_eq!(sanitize_relative_subpath("a/b/c.txt").unwrap(), "a/b/c.txt");
        assert_eq!(
            sanitize_relative_subpath("a\\b\\c.txt").unwrap(),
            "a/b/c.txt"
        );
        assert_eq!(sanitize_relative_subpath("./a/./b").unwrap(), "a/b");
    }

    #[test]
    fn sanitize_relative_subpath_rejects_empty_and_traversal() {
        assert!(sanitize_relative_subpath("").is_err());
        assert!(sanitize_relative_subpath("/").is_err());
        assert!(sanitize_relative_subpath("../escape").is_err());
    }

    #[test]
    fn compute_final_rel_uses_file_name_when_no_relative() {
        assert_eq!(
            compute_final_rel("dir", "", "report.txt").unwrap(),
            "dir/report.txt"
        );
        assert_eq!(
            compute_final_rel("", "", "report.txt").unwrap(),
            "report.txt"
        );
    }

    #[test]
    fn compute_final_rel_prefers_relative_path() {
        assert_eq!(
            compute_final_rel("dir", "sub/a.txt", "ignored").unwrap(),
            "dir/sub/a.txt"
        );
        assert_eq!(
            compute_final_rel("", "a/b/c.txt", "ignored").unwrap(),
            "a/b/c.txt"
        );
    }

    #[test]
    fn validate_relative_components_rejects_dotdot_and_absolute() {
        assert!(validate_relative_components(Path::new("../escape")).is_err());
        assert!(validate_relative_components(Path::new("/etc/passwd")).is_err());
        assert!(validate_relative_components(Path::new("a/b")).is_ok());
    }

    #[tokio::test]
    async fn create_download_ticket_rejects_path_traversal() {
        let root = tempfile::tempdir().unwrap();
        let manager = std::sync::Arc::new(
            crate::workspace_transfer::WorkspaceTransferManager::new_for_tests(
                std::time::Duration::from_secs(60),
            ),
        );
        let err = create_download_ticket_core(
            manager,
            DownloadTicketRequest {
                root_path: root.path().to_string_lossy().to_string(),
                path: "../escape".to_string(),
                kind: crate::workspace_transfer::DownloadKind::File,
            },
            "/api/workspace_download".to_string(),
        )
        .await
        .unwrap_err();
        assert!(err.message.contains(".."));
    }

    #[tokio::test]
    async fn create_download_ticket_for_file_is_consumed_once() {
        let root = tempfile::tempdir().unwrap();
        let file_path = root.path().join("a.txt");
        tokio::fs::write(&file_path, b"hello").await.unwrap();
        let manager = std::sync::Arc::new(
            crate::workspace_transfer::WorkspaceTransferManager::new_for_tests(
                std::time::Duration::from_secs(60),
            ),
        );
        let issued = create_download_ticket_core(
            manager.clone(),
            DownloadTicketRequest {
                root_path: root.path().to_string_lossy().to_string(),
                path: "a.txt".to_string(),
                kind: crate::workspace_transfer::DownloadKind::File,
            },
            "/api/workspace_download".to_string(),
        )
        .await
        .unwrap();
        assert_eq!(issued.filename, "a.txt");
        assert_eq!(
            issued.url,
            format!("/api/workspace_download/{}", issued.ticket)
        );
        assert!(manager
            .consume_download_ticket(&issued.ticket)
            .await
            .is_some());
        assert!(manager
            .consume_download_ticket(&issued.ticket)
            .await
            .is_none());
    }

    async fn build_zip_bytes_for_test(dir: PathBuf) -> Result<Vec<u8>, AppCommandError> {
        let manager = std::sync::Arc::new(
            crate::workspace_transfer::WorkspaceTransferManager::new_for_tests(
                std::time::Duration::from_secs(60),
            ),
        );
        let entries = plan_zip_entries(dir.clone()).await?;
        let mut stream = zip_body_stream(manager, dir, entries);
        let mut bytes = Vec::new();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(AppCommandError::io)?;
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }

    #[tokio::test]
    async fn streaming_zip_skips_symlinks_and_includes_regular_files() {
        let root = tempfile::tempdir().unwrap();
        tokio::fs::create_dir(root.path().join("dir"))
            .await
            .unwrap();
        tokio::fs::write(root.path().join("dir").join("a.txt"), b"hello")
            .await
            .unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("/etc/passwd", root.path().join("dir").join("link")).unwrap();

        let bytes = build_zip_bytes_for_test(root.path().join("dir"))
            .await
            .unwrap();
        let reader = std::io::Cursor::new(bytes);
        let mut archive = zip::ZipArchive::new(reader).unwrap();
        assert!(archive.by_name("a.txt").is_ok());
        assert!(archive.by_name("link").is_err());
    }

    #[tokio::test]
    async fn streaming_zip_channel_drop_stops_writer() {
        let root = tempfile::tempdir().unwrap();
        for i in 0..128 {
            tokio::fs::write(root.path().join(format!("f{i}.txt")), vec![b'x'; 1024])
                .await
                .unwrap();
        }
        let manager = std::sync::Arc::new(
            crate::workspace_transfer::WorkspaceTransferManager::new_for_tests(
                std::time::Duration::from_secs(60),
            ),
        );
        let entries = plan_zip_entries(root.path().to_path_buf()).await.unwrap();
        let stream = zip_body_stream(manager, root.path().to_path_buf(), entries);
        drop(stream);
    }

    #[cfg(unix)]
    #[test]
    fn ensure_no_symlink_in_chain_rejects_intermediate_symlink() {
        use std::fs;
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().expect("tempdir root");
        let outside = tempfile::tempdir().expect("tempdir outside");

        // root/link -> outside
        symlink(outside.path(), root.path().join("link")).expect("symlink");

        // Target: root/link/sub — does NOT exist, but the intermediate
        // `link` component is a symlink that would carry create_dir_all
        // out of the root.
        let target = root.path().join("link").join("sub");
        let err = resolve_upload_chain(root.path(), &target)
            .expect_err("should reject symlink in chain");
        assert!(
            err.message.contains("symlink"),
            "unexpected error: {}",
            err.message
        );

        // Sanity: no symlink in chain → ok, and the path comes back unchanged.
        fs::create_dir(root.path().join("real")).expect("real dir");
        let ok_target = root.path().join("real").join("nested").join("file.txt");
        assert_eq!(
            resolve_upload_chain(root.path(), &ok_target).expect("no symlinks"),
            ok_target
        );
    }

    #[cfg(unix)]
    #[test]
    fn resolve_upload_chain_returns_the_link_free_path_for_an_authorized_link() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().expect("tempdir root");
        let linked = tempfile::tempdir().expect("tempdir linked");
        symlink(linked.path(), root.path().join("api")).expect("symlink");

        let canonical_root = std::fs::canonicalize(root.path()).expect("canon root");
        let canonical_target = std::fs::canonicalize(linked.path()).expect("canon target");
        crate::folder_links::register(root.path(), &canonical_target);

        // The caller must receive the resolved path: re-walking the original
        // would resolve `api` a second time, so a link swapped in between the
        // check and `create_dir_all` could redirect the write.
        let resolved = resolve_upload_chain(root.path(), &root.path().join("api").join("sub"))
            .expect("authorized link is followed");
        assert_eq!(resolved, canonical_target.join("sub"));
        assert!(!resolved.starts_with(&canonical_root));

        crate::folder_links::unregister(root.path(), &canonical_target);

        // Revoked: the very same path is rejected again.
        assert!(
            resolve_upload_chain(root.path(), &root.path().join("api").join("sub")).is_err(),
            "unlinking must revoke upload access too"
        );
    }

    #[cfg(unix)]
    #[test]
    fn uploading_where_it_cannot_go_is_not_a_server_fault() {
        use crate::app_error::AppErrorCode;
        use std::os::unix::fs::PermissionsExt;

        let root = tempfile::tempdir().expect("tempdir root");

        // 只读目录下建目录：没权限，403，不是服务器出错。
        let locked = root.path().join("locked");
        std::fs::create_dir(&locked).expect("locked dir");
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o555)).expect("chmod");
        let denied = std::fs::create_dir(locked.join("sub"));
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755))
            .expect("chmod back");
        // 以 root 跑时权限不起作用，真建目录拿不到这个错误，这一段跳过；
        // 映射本身用下面构造的 PermissionDenied 错误照样验，不受用户身份影响。
        if let Err(e) = denied {
            let err = upload_io_error("Failed to create upload directory", e);
            assert_eq!(err.code, AppErrorCode::PermissionDenied);
        } else {
            eprintln!("以 root 运行：真实的只读目录不报权限错误，只验构造的错误");
        }
        let err = upload_io_error(
            "Failed to create staging file",
            std::io::Error::from(std::io::ErrorKind::PermissionDenied),
        );
        assert_eq!(err.code, AppErrorCode::PermissionDenied);
        assert!(err.detail.is_some());

        // 路径穿过一个文件：调用方的错，400。
        std::fs::write(root.path().join("afile"), b"x").expect("file");
        let e = std::fs::create_dir_all(root.path().join("afile").join("sub"))
            .expect_err("a file is in the way");
        let err = upload_io_error("Failed to create upload directory", e);
        assert_eq!(err.code, AppErrorCode::InvalidInput);
        assert_eq!(err.message, "A file is in the way of the upload path");
        assert!(err.detail.is_some());

        // 走查路径时遇到这个文件，也是 400。
        let err = resolve_upload_chain(
            root.path(),
            &root.path().join("afile").join("sub").join("deeper"),
        )
        .expect_err("a file is in the way");
        assert_eq!(err.code, AppErrorCode::InvalidInput);
        assert_eq!(err.message, "A file is in the way of the upload path");

        // 其余的照旧是服务器的 I/O 故障。
        let err = upload_io_error(
            "Failed to create staging file",
            std::io::Error::other("disk on fire"),
        );
        assert_eq!(err.code, AppErrorCode::IoError);
        assert_eq!(err.message, "Failed to create staging file");
    }

    #[cfg(unix)]
    #[test]
    fn a_blocked_commit_rename_is_not_a_server_fault() {
        use crate::app_error::AppErrorCode;

        let root = tempfile::tempdir().expect("tempdir root");
        let staging = root.path().join(".codeg-upload-x.part");
        std::fs::write(&staging, b"x").expect("staging");
        let hard_link_err = std::io::Error::from(std::io::ErrorKind::Unsupported);

        // 目标位置上有个非空目录挡着：rename 失败，调用方的错，400。
        let dir = root.path().join("taken");
        std::fs::create_dir(&dir).expect("dir");
        std::fs::write(dir.join("inner"), b"y").expect("inner");
        let e = std::fs::rename(&staging, &dir).expect_err("a directory is in the way");
        let err = upload_commit_error(&hard_link_err, e);
        assert_eq!(err.code, AppErrorCode::InvalidInput, "{err:?}");
        assert_eq!(
            err.message,
            "Refusing to overwrite an existing directory with a file"
        );

        // 路径中间有一段是文件：400。
        std::fs::write(root.path().join("afile"), b"z").expect("file");
        let e = std::fs::rename(&staging, root.path().join("afile").join("x"))
            .expect_err("a file is in the way");
        let err = upload_commit_error(&hard_link_err, e);
        assert_eq!(err.code, AppErrorCode::InvalidInput, "{err:?}");
        assert_eq!(err.message, "A file is in the way of the upload path");

        // 没有权限：403；其余照旧是服务器的 I/O 故障，两个错误都留在 detail 里。
        let err = upload_commit_error(
            &hard_link_err,
            std::io::Error::from(std::io::ErrorKind::PermissionDenied),
        );
        assert_eq!(err.code, AppErrorCode::PermissionDenied);
        let err = upload_commit_error(&hard_link_err, std::io::Error::other("disk on fire"));
        assert_eq!(err.code, AppErrorCode::IoError);
        assert_eq!(err.message, "Failed to commit upload");
        let detail = err.detail.expect("detail");
        assert!(detail.contains("hard_link_err=") && detail.contains("disk on fire"));
    }

    // ---- 完整上传请求：从 multipart 解析到落盘的接线 ----

    const BOUNDARY: &str = "codegtestboundary";

    async fn upload_state() -> (Arc<AppState>, tempfile::TempDir) {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let dir = tempfile::tempdir().expect("data dir");
        let state = Arc::new(AppState::new_for_test(db, dir.path().to_path_buf()));
        (state, dir)
    }

    async fn multipart_of(body: String) -> Multipart {
        use axum::extract::FromRequest;
        let req = axum::http::Request::builder()
            .method("POST")
            .header(
                header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={BOUNDARY}"),
            )
            .body(Body::from(body))
            .expect("request");
        Multipart::from_request(req, &()).await.expect("multipart")
    }

    fn text_part(name: &str, value: &str) -> String {
        format!(
            "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"
        )
    }

    fn file_head(file_name: &str) -> String {
        format!(
            "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"file\"; \
             filename=\"{file_name}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
        )
    }

    async fn upload(
        state: &Arc<AppState>,
        body: String,
    ) -> Result<UploadWorkspaceFileResult, AppCommandError> {
        upload_workspace_file(Extension(state.clone()), multipart_of(body).await)
            .await
            .map(|Json(r)| r)
    }

    fn leftover_staging(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .map(|it| {
                it.filter_map(|e| e.ok())
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .filter(|n| n.starts_with(".codeg-upload-"))
                    .collect()
            })
            .unwrap_or_default()
    }

    #[tokio::test]
    async fn a_complete_upload_request_lands_the_file() {
        let (state, _data) = upload_state().await;
        let root = tempfile::tempdir().expect("root");
        let root_str = root.path().to_string_lossy().into_owned();
        let body = format!(
            "{}{}{}hello\r\n--{BOUNDARY}--\r\n",
            text_part("root_path", &root_str),
            text_part("target_path", "new/dir"),
            file_head("a.txt"),
        );
        let r = upload(&state, body).await.expect("upload succeeds");
        assert_eq!(r.path, "new/dir/a.txt");
        assert_eq!(r.size, 5);
        let dir = root.path().join("new").join("dir");
        assert_eq!(std::fs::read(dir.join("a.txt")).expect("landed"), b"hello");
        assert!(leftover_staging(&dir).is_empty());
    }

    #[tokio::test]
    async fn a_garbled_upload_request_is_400() {
        use crate::app_error::AppErrorCode;
        let (state, _data) = upload_state().await;
        let err = upload(&state, "this is not multipart at all".to_string())
            .await
            .map(|_| ())
            .expect_err("garbled body");
        assert_eq!(err.code, AppErrorCode::InvalidInput, "{err:?}");
        assert_eq!(err.message, "Invalid multipart upload");
    }

    #[tokio::test]
    async fn a_truncated_file_part_is_400_and_leaves_no_staging_file() {
        use crate::app_error::AppErrorCode;
        let (state, _data) = upload_state().await;
        let root = tempfile::tempdir().expect("root");
        let root_str = root.path().to_string_lossy().into_owned();
        // 文件那一段没有结尾的 boundary：读数据块时出错。
        let body = format!(
            "{}{}partial bytes",
            text_part("root_path", &root_str),
            file_head("a.txt"),
        );
        let err = upload(&state, body)
            .await
            .map(|_| ())
            .expect_err("truncated");
        assert_eq!(err.code, AppErrorCode::InvalidInput, "{err:?}");
        assert_eq!(err.message, "Failed to read upload chunk");
        assert!(!root.path().join("a.txt").exists());
        assert!(leftover_staging(root.path()).is_empty());
    }

    #[tokio::test]
    async fn uploading_through_a_file_is_400() {
        use crate::app_error::AppErrorCode;
        let (state, _data) = upload_state().await;
        let root = tempfile::tempdir().expect("root");
        std::fs::write(root.path().join("afile"), b"x").expect("file");
        let root_str = root.path().to_string_lossy().into_owned();
        let body = format!(
            "{}{}{}hello\r\n--{BOUNDARY}--\r\n",
            text_part("root_path", &root_str),
            text_part("target_path", "afile/sub"),
            file_head("a.txt"),
        );
        let err = upload(&state, body)
            .await
            .map(|_| ())
            .expect_err("a file is in the way");
        assert_eq!(err.code, AppErrorCode::InvalidInput, "{err:?}");
        assert_eq!(err.message, "A file is in the way of the upload path");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn uploading_into_a_read_only_folder_is_403() {
        use crate::app_error::AppErrorCode;
        use std::os::unix::fs::PermissionsExt;
        let (state, _data) = upload_state().await;
        let root = tempfile::tempdir().expect("root");
        let locked = root.path().join("locked");
        std::fs::create_dir(&locked).expect("locked");
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o555)).expect("chmod");
        // 以 root 跑时权限不起作用，这个请求会成功，没法验 403。
        let probe = std::fs::create_dir(locked.join("probe"));
        if probe.is_ok() {
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755))
                .expect("chmod back");
            eprintln!("以 root 运行：只读目录不起作用，跳过请求级的 403 验证");
            return;
        }
        let root_str = root.path().to_string_lossy().into_owned();
        let upload_into = |target: &str| {
            format!(
                "{}{}{}hello\r\n--{BOUNDARY}--\r\n",
                text_part("root_path", &root_str),
                text_part("target_path", target),
                file_head("a.txt"),
            )
        };
        // 建暂存文件那一步没有权限。
        let staging = upload(&state, upload_into("locked")).await.map(|_| ());
        // 建目录那一步没有权限。
        let mkdir = upload(&state, upload_into("locked/sub")).await.map(|_| ());
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755))
            .expect("chmod back");
        let err = staging.expect_err("staging file denied");
        assert_eq!(err.code, AppErrorCode::PermissionDenied, "{err:?}");
        let err = mkdir.expect_err("mkdir denied");
        assert_eq!(err.code, AppErrorCode::PermissionDenied, "{err:?}");
    }

    /// 目录下所有条目的名字（排序后），用来比较请求前后是否一模一样。
    fn dir_listing(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = walkdir::WalkDir::new(dir)
            .min_depth(1)
            .into_iter()
            .filter_map(|e| e.ok())
            .map(|e| {
                e.path()
                    .strip_prefix(dir)
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        names.sort();
        names
    }

    #[tokio::test]
    async fn a_second_file_field_is_400_and_leaves_nothing() {
        use crate::app_error::AppErrorCode;
        let (state, _data) = upload_state().await;
        let root = tempfile::tempdir().expect("root");
        std::fs::write(root.path().join("before.txt"), b"x").expect("seed");
        let before = dir_listing(root.path());
        let root_str = root.path().to_string_lossy().into_owned();
        let body = format!(
            "{}{}ONE\r\n{}TWO\r\n--{BOUNDARY}--\r\n",
            text_part("root_path", &root_str),
            file_head("one.txt"),
            file_head("two.txt"),
        );
        let err = upload(&state, body)
            .await
            .map(|_| ())
            .expect_err("two file fields");
        assert_eq!(err.code, AppErrorCode::InvalidInput, "{err:?}");
        assert!(!root.path().join("one.txt").exists(), "one.txt 不该落盘");
        assert!(leftover_staging(root.path()).is_empty());
        assert_eq!(dir_listing(root.path()), before);

        // 被拒以后直接重传，不会报重名。
        let body = format!(
            "{}{}ONE\r\n--{BOUNDARY}--\r\n",
            text_part("root_path", &root_str),
            file_head("one.txt"),
        );
        upload(&state, body).await.expect("retry succeeds");
        assert_eq!(
            std::fs::read(root.path().join("one.txt")).expect("landed"),
            b"ONE"
        );
    }

    #[tokio::test]
    async fn a_broken_upload_removes_only_the_folders_it_created() {
        use crate::app_error::AppErrorCode;
        let (state, _data) = upload_state().await;
        let root = tempfile::tempdir().expect("root");
        let root_str = root.path().to_string_lossy().into_owned();

        // 要新建 new/deeper 两层目录，文件段没有结尾 boundary。
        let body = format!(
            "{}{}{}partial bytes",
            text_part("root_path", &root_str),
            text_part("relative_path", "new/deeper/one.txt"),
            file_head("one.txt"),
        );
        let err = upload(&state, body)
            .await
            .map(|_| ())
            .expect_err("truncated");
        assert_eq!(err.code, AppErrorCode::InvalidInput, "{err:?}");
        assert!(!root.path().join("new").exists(), "这次新建的目录要删掉");
        assert!(dir_listing(root.path()).is_empty());

        // 上传前就有的目录不能删。
        std::fs::create_dir(root.path().join("keep")).expect("keep");
        let body = format!(
            "{}{}{}partial bytes",
            text_part("root_path", &root_str),
            text_part("relative_path", "keep/one.txt"),
            file_head("one.txt"),
        );
        let err = upload(&state, body)
            .await
            .map(|_| ())
            .expect_err("truncated");
        assert_eq!(err.code, AppErrorCode::InvalidInput, "{err:?}");
        assert!(root.path().join("keep").is_dir(), "原有目录要留着");
        assert!(leftover_staging(&root.path().join("keep")).is_empty());
        assert_eq!(dir_listing(root.path()), vec!["keep".to_string()]);
    }

    #[tokio::test]
    async fn an_existing_file_is_not_overwritten() {
        use crate::app_error::AppErrorCode;
        let (state, _data) = upload_state().await;
        let root = tempfile::tempdir().expect("root");
        std::fs::write(root.path().join("one.txt"), b"OLD").expect("seed");
        let root_str = root.path().to_string_lossy().into_owned();
        let body = format!(
            "{}{}NEW\r\n--{BOUNDARY}--\r\n",
            text_part("root_path", &root_str),
            file_head("one.txt"),
        );
        let err = upload(&state, body)
            .await
            .map(|_| ())
            .expect_err("already exists");
        assert_eq!(err.code, AppErrorCode::AlreadyExists, "{err:?}");
        assert_eq!(std::fs::read(root.path().join("one.txt")).unwrap(), b"OLD");
        assert!(leftover_staging(root.path()).is_empty());
    }

    #[tokio::test]
    async fn only_one_of_several_same_name_uploads_succeeds() {
        use crate::app_error::AppErrorCode;
        let (state, _data) = upload_state().await;
        let root = tempfile::tempdir().expect("root");
        let root_str = root.path().to_string_lossy().into_owned();
        let mut tasks = Vec::new();
        for i in 0..6 {
            let state = state.clone();
            let body = format!(
                "{}{}content-{i}\r\n--{BOUNDARY}--\r\n",
                text_part("root_path", &root_str),
                file_head("one.txt"),
            );
            tasks.push(tokio::spawn(async move { upload(&state, body).await }));
        }
        let mut ok = 0;
        let mut conflicts = 0;
        for t in tasks {
            match t.await.expect("join") {
                Ok(_) => ok += 1,
                Err(e) if e.code == AppErrorCode::AlreadyExists => conflicts += 1,
                Err(e) => panic!("unexpected error: {e:?}"),
            }
        }
        assert_eq!((ok, conflicts), (1, 5));
        assert_eq!(dir_listing(root.path()), vec!["one.txt".to_string()]);
    }

    // 只有下面那个 Unix 上的测试用（Windows 的文件名里不能有反斜杠）。
    #[cfg(unix)]
    fn test_manager() -> Arc<crate::workspace_transfer::WorkspaceTransferManager> {
        Arc::new(
            crate::workspace_transfer::WorkspaceTransferManager::new_for_tests(
                std::time::Duration::from_secs(60),
            ),
        )
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn zip_download_refuses_backslash_name_that_would_clash_before_responding() {
        use crate::app_error::AppErrorCode;
        use std::io::Read as _;
        let root = tempfile::tempdir().expect("root");
        let dir = root.path().join("dir");
        std::fs::create_dir_all(dir.join("a")).expect("a/");
        std::fs::write(dir.join("a").join("b"), b"slash").expect("a/b");
        std::fs::write(dir.join("a\\b"), b"backslash").expect("a\\b");

        let err = stream_zip_response(test_manager(), dir.clone(), "dir.zip".to_string())
            .await
            .map(|_| ())
            .expect_err("backslash name must be refused before 200");
        assert_eq!(err.code, AppErrorCode::InvalidInput, "{err:?}");
        assert!(
            err.detail.as_deref().unwrap_or("").contains("a\\b"),
            "{err:?}"
        );

        let err = create_download_ticket_core(
            test_manager(),
            DownloadTicketRequest {
                root_path: root.path().to_string_lossy().to_string(),
                path: "dir".to_string(),
                kind: crate::workspace_transfer::DownloadKind::Dir,
            },
            "/api/workspace_download".to_string(),
        )
        .await
        .map(|_| ())
        .expect_err("ticket must be refused too");
        assert_eq!(err.code, AppErrorCode::InvalidInput, "{err:?}");
        assert!(
            err.detail.as_deref().unwrap_or("").contains("a\\b"),
            "{err:?}"
        );

        // 改个名就能下载，两个文件各自读得出原来的内容。
        std::fs::rename(dir.join("a\\b"), dir.join("a_b")).expect("rename");
        stream_zip_response(test_manager(), dir.clone(), "dir.zip".to_string())
            .await
            .expect("download ok");
        let bytes = build_zip_bytes_for_test(dir).await.expect("zip");
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let mut s = String::new();
        archive
            .by_name("a_b")
            .unwrap()
            .read_to_string(&mut s)
            .unwrap();
        assert_eq!(s, "backslash");
        s.clear();
        archive
            .by_name("a/b")
            .unwrap()
            .read_to_string(&mut s)
            .unwrap();
        assert_eq!(s, "slash");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn zip_download_keeps_ordinary_unix_permission_bits() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().expect("root");
        let dir = root.path().join("dir");
        std::fs::create_dir(&dir).expect("dir");
        let set = |p: &Path, mode: u32| {
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode)).expect("chmod")
        };
        std::fs::write(dir.join("secret.txt"), b"s").unwrap();
        set(&dir.join("secret.txt"), 0o600);
        std::fs::write(dir.join("run.sh"), b"#!/bin/sh\n").unwrap();
        set(&dir.join("run.sh"), 0o755);
        std::fs::create_dir(dir.join("private")).unwrap();
        std::fs::write(dir.join("private").join("note.txt"), b"n").unwrap();
        set(&dir.join("private").join("note.txt"), 0o644);
        set(&dir.join("private"), 0o700);

        let bytes = build_zip_bytes_for_test(dir).await.expect("zip");
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        for (name, expected) in [
            ("secret.txt", 0o600),
            ("run.sh", 0o755),
            ("private/", 0o700),
            ("private/note.txt", 0o644),
        ] {
            let mode = archive
                .by_name(name)
                .unwrap_or_else(|e| panic!("{name}: {e}"))
                .unix_mode()
                .unwrap_or_else(|| panic!("{name}: no unix mode"));
            assert_eq!(mode & 0o777, expected, "{name}: mode {mode:o}");
            assert_eq!(mode & 0o7000, 0, "{name}: mode {mode:o}");
        }
    }
}
