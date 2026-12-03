//! Export and import of the local history archive (`<data dir>/history/`, see
//! `docs/history-format.md`) as one ZIP, to move every conversation to another
//! machine. Unlike a backup this never touches the database or the agents' own
//! transcripts: an import only adds conversation folders that are not here
//! yet, and the folder name (agent type + session id digest) is the identity,
//! so importing the same archive twice adds nothing the second time.

use std::fs::{self, File};
use std::io::{self, BufWriter, Write};
use std::path::{Component, Path, PathBuf};

use serde::Serialize;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::app_error::AppCommandError;

/// Archive root under the app data dir.
pub const HISTORY_DIR: &str = crate::history_store::DIR;
/// Prefix of every conversation entry inside an exported ZIP.
const ZIP_PREFIX: &str = "history/";
/// Small description at the top of an export; imports do not need it.
const MANIFEST: &str = "dodoer-history.json";
/// Only these entries of a conversation folder are exported and imported;
/// the save lock and leftover temp files stay behind.
const RECORD: &str = "conversation.jsonl";
const SUBDIRS: [&str; 2] = ["attachments", "raw"];
const LOCK: &str = ".write.lock";
/// Staging folders under the archive root start with this, so a crashed
/// import never looks like a conversation (names must end in a digest).
const STAGING_PREFIX: &str = ".import-";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryExportSummary {
    pub conversations: u32,
    pub files: u32,
    pub bytes: u64,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryImportSummary {
    /// New conversation folders added.
    pub imported: u32,
    /// Folders already here, left untouched.
    pub skipped: u32,
    /// Folders that failed validation (bad record, unsafe entry) and were dropped.
    pub invalid: u32,
}

pub fn history_root(data_dir: &Path) -> PathBuf {
    data_dir.join(HISTORY_DIR)
}

/// `<agent prefix>-<64 hex digest>`, as written by `history_store`.
fn is_conversation_folder(name: &str) -> bool {
    let Some((prefix, digest)) = name.rsplit_once('-') else {
        return false;
    };
    !prefix.is_empty()
        && !prefix.starts_with('.')
        && !prefix.contains(['/', '\\'])
        && digest.len() == 64
        && digest
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn io_err(context: &str, e: io::Error) -> AppCommandError {
    AppCommandError::io_error(context).with_detail(e.to_string())
}

fn create_private_file(path: &Path) -> io::Result<File> {
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

fn create_private_dir(path: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)
}

// ─── Export ──────────────────────────────────────────────────────────────

/// Write every conversation folder under `root` into a ZIP at `dest`. The ZIP
/// is assembled in a sibling `.part` file readable only by the owner and
/// renamed on success. A missing archive root exports an empty archive.
pub fn export_history(root: &Path, dest: &Path) -> Result<HistoryExportSummary, AppCommandError> {
    // CoTeam: upstream used `dest.with_extension("part")` and deleted it
    // first, which removes an unrelated `history.part` sitting next to
    // `history.zip`. Use a fresh hidden name and never delete what we
    // didn't create.
    let part = export_part_path(dest);
    let file = create_private_file(&part).map_err(super::map_disk_full)?;
    let result = write_export(root, file);
    match result {
        Ok(summary) => {
            fs::rename(&part, dest).map_err(|e| io_err("Move history export into place", e))?;
            Ok(summary)
        }
        Err(e) => {
            let _ = fs::remove_file(&part);
            Err(e)
        }
    }
}

/// A hidden sibling of `dest` no other file uses: `.history.zip.<random>.part`.
pub(crate) fn export_part_path(dest: &Path) -> PathBuf {
    let name = dest
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "history-export".to_string());
    let tag = format!("{:016x}", rand::random::<u64>());
    dest.with_file_name(format!(".{name}.{tag}.part"))
}

fn write_export(root: &Path, file: File) -> Result<HistoryExportSummary, AppCommandError> {
    let mut zip = ZipWriter::new(BufWriter::new(file));
    let opts = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .unix_permissions(0o600)
        .large_file(true);
    let mut summary = HistoryExportSummary {
        conversations: 0,
        files: 0,
        bytes: 0,
    };
    for name in conversation_folders(root)? {
        let dir = root.join(&name);
        // Same shared lock readers of raw copies take: a save can't swap the
        // record or prune a revision it names halfway through this copy.
        let _lock = lock_shared(&dir);
        let mut files = Vec::new();
        collect_files(&dir, Path::new(""), &mut files)
            .map_err(|e| io_err("Read history folder", e))?;
        if !files.iter().any(|rel| rel == Path::new(RECORD)) {
            continue;
        }
        for rel in files {
            let entry = format!("{ZIP_PREFIX}{name}/{}", zip_path(&rel));
            zip.start_file(entry, opts).map_err(|e| {
                AppCommandError::io_error("Write history export").with_detail(e.to_string())
            })?;
            let mut src = File::open(dir.join(&rel)).map_err(|e| io_err("Read history file", e))?;
            summary.bytes += io::copy(&mut src, &mut zip).map_err(super::map_disk_full)?;
            summary.files += 1;
        }
        summary.conversations += 1;
    }
    let manifest = serde_json::json!({
        "format": "dodoer-history",
        "version": 1,
        "conversations": summary.conversations,
        "exportedAt": chrono::Utc::now().to_rfc3339(),
    });
    zip.start_file(MANIFEST, opts).map_err(|e| {
        AppCommandError::io_error("Write history export").with_detail(e.to_string())
    })?;
    zip.write_all(manifest.to_string().as_bytes())
        .map_err(super::map_disk_full)?;
    let writer = zip.finish().map_err(|e| {
        AppCommandError::io_error("Finish history export").with_detail(e.to_string())
    })?;
    let file = writer
        .into_inner()
        .map_err(|e| io_err("Flush history export", e.into_error()))?;
    file.sync_all().map_err(super::map_disk_full)?;
    Ok(summary)
}

/// Conversation folder names under `root`, sorted; symlinks are skipped.
fn conversation_folders(root: &Path) -> Result<Vec<String>, AppCommandError> {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(io_err("Read history folder", e)),
    };
    let mut names = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| io_err("Read history folder", e))?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if is_conversation_folder(&name) && entry.file_type().is_ok_and(|t| t.is_dir()) {
            names.push(name);
        }
    }
    names.sort();
    Ok(names)
}

fn lock_shared(dir: &Path) -> Option<File> {
    let path = dir.join(LOCK);
    if !fs::symlink_metadata(&path).ok()?.is_file() {
        return None;
    }
    let file = File::open(path).ok()?;
    file.lock_shared().ok()?;
    Some(file)
}

/// Regular files of a conversation folder that belong in an export, relative
/// to the folder. Symlinks anywhere are left out.
fn collect_files(dir: &Path, rel: &Path, out: &mut Vec<PathBuf>) -> io::Result<()> {
    for entry in fs::read_dir(dir.join(rel))? {
        let entry = entry?;
        let name = entry.file_name();
        let child = rel.join(&name);
        let kind = entry.file_type()?;
        if rel.as_os_str().is_empty() {
            let top = name.to_string_lossy();
            if kind.is_file() && top == RECORD {
                out.push(child);
            } else if kind.is_dir() && SUBDIRS.contains(&top.as_ref()) {
                collect_files(dir, &child, out)?;
            }
        } else if kind.is_dir() {
            collect_files(dir, &child, out)?;
        } else if kind.is_file() {
            out.push(child);
        }
    }
    Ok(())
}

fn zip_path(rel: &Path) -> String {
    rel.components()
        .map(|c| c.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

// ─── Import ──────────────────────────────────────────────────────────────

/// Add each conversation folder of the ZIP at `src` that `root` does not have
/// yet. Each folder is extracted into a staging folder under `root`, checked
/// with [`crate::history_store::verify`] and renamed into place, so a reader
/// never sees a half-copied conversation. Existing folders are never touched.
pub fn import_history(root: &Path, src: &Path) -> Result<HistoryImportSummary, AppCommandError> {
    let file = File::open(src).map_err(|e| io_err("Open history archive", e))?;
    let mut zip = ZipArchive::new(file).map_err(|_| not_history_archive())?;
    let plan = plan_import(&mut zip)?;
    if plan.folders.is_empty() && plan.invalid.is_empty() && !plan.has_manifest {
        return Err(not_history_archive());
    }
    create_private_dir(root).map_err(|e| io_err("Create history folder", e))?;
    let staging = root.join(format!("{STAGING_PREFIX}{}", uuid::Uuid::new_v4().simple()));
    create_private_dir(&staging).map_err(|e| io_err("Create import staging folder", e))?;
    let result = import_folders(root, &staging, &mut zip, plan);
    let _ = fs::remove_dir_all(&staging);
    result
}

fn not_history_archive() -> AppCommandError {
    AppCommandError::invalid_input("Not a history export")
}

struct ImportPlan {
    /// Folder name → (entry index, path inside the folder).
    folders: std::collections::BTreeMap<String, Vec<(usize, PathBuf)>>,
    /// Folders with at least one unsafe entry; dropped whole.
    invalid: std::collections::BTreeSet<String>,
    has_manifest: bool,
}

fn plan_import(zip: &mut ZipArchive<File>) -> Result<ImportPlan, AppCommandError> {
    let mut plan = ImportPlan {
        folders: Default::default(),
        invalid: Default::default(),
        has_manifest: false,
    };
    for i in 0..zip.len() {
        let entry = zip.by_index(i).map_err(|_| not_history_archive())?;
        // zip 9 起 `name()` 会因为文件名解码失败返回错误，按包不对处理。
        let raw_name = entry
            .name()
            .map_err(|_| not_history_archive())?
            .into_owned();
        if raw_name == MANIFEST {
            plan.has_manifest = true;
            continue;
        }
        let Some(rest) = raw_name.strip_prefix(ZIP_PREFIX) else {
            continue;
        };
        let Some((folder, inner)) = rest.split_once('/') else {
            continue;
        };
        if !is_conversation_folder(folder) {
            continue;
        }
        if entry.is_dir() {
            continue;
        }
        let inner = Path::new(inner);
        let safe = !entry.is_symlink()
            && entry.enclosed_name().is_some()
            && !inner.as_os_str().is_empty()
            && !inner.to_string_lossy().contains('\\')
            && inner
                .components()
                .all(|c| matches!(c, Component::Normal(_)))
            && is_exported_path(inner);
        if safe {
            plan.folders
                .entry(folder.to_string())
                .or_default()
                .push((i, inner.to_path_buf()));
        } else {
            plan.invalid.insert(folder.to_string());
        }
    }
    for folder in &plan.invalid {
        plan.folders.remove(folder);
    }
    Ok(plan)
}

fn is_exported_path(inner: &Path) -> bool {
    let mut parts = inner.components();
    match parts
        .next()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
    {
        Some(first) if first == RECORD => parts.next().is_none(),
        Some(first) => SUBDIRS.contains(&first.as_str()) && parts.next().is_some(),
        None => false,
    }
}

fn import_folders(
    root: &Path,
    staging: &Path,
    zip: &mut ZipArchive<File>,
    plan: ImportPlan,
) -> Result<HistoryImportSummary, AppCommandError> {
    let mut summary = HistoryImportSummary {
        invalid: plan.invalid.len() as u32,
        ..Default::default()
    };
    for (name, entries) in plan.folders {
        let target = root.join(&name);
        if fs::symlink_metadata(&target).is_ok() {
            summary.skipped += 1;
            continue;
        }
        let dir = staging.join(&name);
        if let Err(e) = extract_folder(zip, &dir, &entries) {
            if e.raw_os_error().is_some_and(|c| matches!(c, 28 | 39 | 112)) {
                return Err(super::map_disk_full(e));
            }
            tracing::warn!(folder = %name, error = %e, "history import: folder dropped");
            summary.invalid += 1;
            let _ = fs::remove_dir_all(&dir);
            continue;
        }
        // Readers of raw copies lock this file, so it must exist like after a save.
        let checked = crate::history_store::verify(staging, &name)
            .and_then(|()| create_private_file(&dir.join(LOCK)).map(drop));
        if let Err(e) = checked {
            tracing::warn!(folder = %name, error = %e, "history import: record rejected");
            summary.invalid += 1;
            let _ = fs::remove_dir_all(&dir);
            continue;
        }
        // A save that created this conversation meanwhile wins; the rename
        // onto its non-empty folder fails and the copy is dropped.
        match fs::rename(&dir, &target) {
            Ok(()) => summary.imported += 1,
            Err(_) if fs::symlink_metadata(&target).is_ok() => {
                summary.skipped += 1;
                let _ = fs::remove_dir_all(&dir);
            }
            Err(e) => return Err(io_err("Move imported conversation into place", e)),
        }
    }
    let _ = fs::File::open(root).and_then(|d| d.sync_all());
    Ok(summary)
}

fn extract_folder(
    zip: &mut ZipArchive<File>,
    dir: &Path,
    entries: &[(usize, PathBuf)],
) -> io::Result<()> {
    for (index, inner) in entries {
        let path = dir.join(inner);
        if let Some(parent) = path.parent() {
            create_private_dir(parent)?;
        }
        let mut entry = zip
            .by_index(*index)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
        let mut out = create_private_file(&path)?;
        io::copy(&mut entry, &mut out)?;
        out.sync_all()?;
    }
    Ok(())
}

#[cfg(test)]
#[path = "history_archive_tests.rs"]
mod tests;
