//! How long Claude Code keeps its transcripts, for the notice at the foot of
//! the Backup panel (dodoer #1294 PR5, ported by the Cowork fork).
//!
//! Claude Code deletes transcripts older than `cleanupPeriodDays` (in
//! `<config dir>/settings.json`, 30 days when unset). The local history
//! (`history_store`) keeps its own copy regardless, but the user should know
//! Claude deletes its side and be offered to keep it forever.
//!
//! Which config dirs: the ones the Claude parser reads transcripts from for
//! the Claude agent's launch environment (its `env_json` over this process's
//! environment): an explicit `CLAUDE_CONFIG_DIR` alone, otherwise
//! `~/.claude` plus the relay root `~/.claudr` (`ccr`). Only a dir that holds
//! transcripts (`projects/`) counts: its `cleanupPeriodDays` is the one that
//! deletes them. Upstream resolves a single dir from the agent settings; a
//! `ccr` user's transcripts are under `~/.claudr`, which that misses.
//!
//! Reading never changes anything. Only [`claude_retention_keep_forever`],
//! sent when the user presses the button, writes: in each such dir that keeps
//! transcripts for less than a year, `settings.json` gets the one key
//! `cleanupPeriodDays` and nothing else changes. Every other key stays, a
//! file that does not parse (or is not a JSON object) is left byte-identical
//! and the save fails, and no other file (credentials included) is opened.

use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::app_error::AppCommandError;

/// The setting Claude Code reads.
const SETTING: &str = "cleanupPeriodDays";
/// What Claude Code uses when the setting is unset.
pub(crate) const CLAUDE_DEFAULT_DAYS: u64 = 30;
/// Shorter than this and the notice is shown.
pub(crate) const WARN_BELOW_DAYS: u64 = 365;
/// What "keep forever" writes: 100 years.
pub(crate) const FOREVER_DAYS: u64 = 36500;
/// Reads, recomputes and writes tried before giving up on a settings file
/// that keeps changing under the save (Claude Code rewriting it meanwhile).
const UPDATE_ATTEMPTS: usize = 3;
const SETTINGS_FILE: &str = "settings.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeRetentionStatus {
    /// A Claude config dir with transcripts exists: Claude Code is used here.
    pub claude_present: bool,
    /// `cleanupPeriodDays` of the dir that keeps transcripts the shortest;
    /// `None` when unset or not a whole number (Claude then uses its default).
    pub configured_days: Option<u64>,
    /// Days Claude keeps a transcript: the shortest over the dirs.
    pub effective_days: u64,
    /// Show the notice: Claude is used here and keeps less than a year.
    pub warn: bool,
    /// Cowork fork: the `settings.json` files "keep forever" would change,
    /// with the home directory written `~`, so the user sees what is touched.
    pub settings_files: Vec<String>,
}

/// `cleanupPeriodDays` in `config_dir/settings.json`. A missing or
/// unreadable file, or a value that is not a whole number, reads as unset.
fn configured_days(config_dir: &Path) -> Option<u64> {
    std::fs::read_to_string(config_dir.join(SETTINGS_FILE))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|value| value.get(SETTING)?.as_u64())
}

fn keeps_short(config_dir: &Path) -> bool {
    configured_days(config_dir).unwrap_or(CLAUDE_DEFAULT_DAYS) < WARN_BELOW_DAYS
}

/// `path` with the home directory written `~`, for display.
fn display_path(path: &Path, home: Option<&Path>) -> String {
    match home.and_then(|home| path.strip_prefix(home).ok()) {
        Some(rest) => Path::new("~").join(rest).display().to_string(),
        None => path.display().to_string(),
    }
}

/// The retention over `config_dirs` (each a Claude config dir that holds
/// transcripts). Reads only `settings.json`.
pub(crate) fn read_status(config_dirs: &[PathBuf]) -> ClaudeRetentionStatus {
    let home = dirs::home_dir();
    let shortest = config_dirs
        .iter()
        .map(|dir| configured_days(dir.as_path()))
        .min_by_key(|&days| days.unwrap_or(CLAUDE_DEFAULT_DAYS));
    let claude_present = shortest.is_some();
    let configured_days = shortest.flatten();
    let effective_days = configured_days.unwrap_or(CLAUDE_DEFAULT_DAYS);
    let settings_files = config_dirs
        .iter()
        .filter(|dir| keeps_short(dir))
        .map(|dir| display_path(&dir.join(SETTINGS_FILE), home.as_deref()))
        .collect();
    ClaudeRetentionStatus {
        claude_present,
        configured_days,
        effective_days,
        warn: claude_present && effective_days < WARN_BELOW_DAYS,
        settings_files,
    }
}

/// Sets `cleanupPeriodDays` to [`FOREVER_DAYS`] in the `settings.json` of
/// every dir of `config_dirs` that keeps transcripts for less than a year.
/// A dir already keeping them a year or more is not touched.
pub(crate) fn keep_forever(
    config_dirs: &[PathBuf],
) -> Result<ClaudeRetentionStatus, AppCommandError> {
    for dir in config_dirs.iter().filter(|dir| keeps_short(dir)) {
        set_forever(&dir.join(SETTINGS_FILE))?;
    }
    Ok(read_status(config_dirs))
}

fn io_failed(what: &str, path: &Path, error: std::io::Error) -> AppCommandError {
    AppCommandError::io_error(format!("{what} {}", path.display())).with_detail(error.to_string())
}

/// The file's bytes, or `None` when it does not exist.
fn read_existing(path: &Path) -> Result<Option<Vec<u8>>, AppCommandError> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(io_failed("Cannot read", path, e)),
    }
}

/// Writes the one key into `path`, keeping every other key.
fn set_forever(path: &Path) -> Result<(), AppCommandError> {
    update_settings(path, |object| {
        object.insert(SETTING.to_string(), serde_json::json!(FOREVER_DAYS));
    })
    .map(|_| ())
}

/// The bytes after a UTF-8 byte order mark, which Claude Code accepts.
pub(crate) fn without_bom(bytes: &[u8]) -> &[u8] {
    bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes)
}

/// Applies `edit` to the settings object in `path` and returns whether that
/// changed it; an edit that changes nothing writes nothing. The new text
/// goes to a temp file beside the target that is renamed over it, so a crash
/// never leaves half a file; the rename happens only while the file still
/// holds the bytes this save read. A symlinked file is written at its target,
/// so the link stays. A file that is not a JSON object is left as it is, and
/// that is an error.
pub(crate) fn update_settings(
    path: &Path,
    mut edit: impl FnMut(&mut serde_json::Map<String, serde_json::Value>),
) -> Result<bool, AppCommandError> {
    for _ in 0..UPDATE_ATTEMPTS {
        let Some(staged) = stage_settings(path, &mut edit)? else {
            return Ok(false);
        };
        if staged.commit()? {
            return Ok(true);
        }
    }
    Err(AppCommandError::io_error(format!(
        "{} kept changing while it was saved; try again",
        path.display()
    )))
}

/// The new text of a settings file, in a temp file beside it. Dropped, it is
/// gone and the settings file is as it was.
#[derive(Debug)]
pub(crate) struct StagedSettings {
    target: PathBuf,
    before: Option<Vec<u8>>,
    file: tempfile::NamedTempFile,
}

impl StagedSettings {
    /// Renames the new text over the settings file. `false`, and nothing
    /// written, when that file changed since the text was worked out.
    pub(crate) fn commit(self) -> Result<bool, AppCommandError> {
        if read_existing(&self.target)? != self.before {
            return Ok(false);
        }
        self.file
            .persist(&self.target)
            .map_err(|e| io_failed("Cannot write", &self.target, e.error))?;
        Ok(true)
    }
}

/// Temp files of [`stage_settings`]: this, the process, a mark of this run of
/// it, and what makes the name new.
const TEMP_PREFIX: &str = ".settings.json.codeg-";

/// Sets this run apart from an earlier one with the same process id: a restart
/// in place keeps it, and so may a container.
static THIS_RUN: std::sync::LazyLock<String> =
    std::sync::LazyLock::new(|| uuid::Uuid::new_v4().simple().to_string());

/// Removes the temp files a killed codeg left beside the settings file `path`:
/// they hold all of its text. A running codeg's stay, and so does everything
/// else in the folder.
pub(crate) fn clear_killed_saves(path: &Path) {
    let target = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let entries = target.parent().and_then(|dir| std::fs::read_dir(dir).ok());
    for entry in entries.into_iter().flatten().flatten() {
        let name = entry.file_name();
        let Some((pid, run)) = name
            .to_str()
            .and_then(|name| name.strip_prefix(TEMP_PREFIX)?.split_once('-'))
        else {
            continue;
        };
        let Ok(pid) = pid.parse::<u32>() else {
            continue;
        };
        let left = if pid == std::process::id() {
            !run.starts_with(THIS_RUN.as_str())
        } else {
            crate::cli_run::discovery::pid_is_dead(pid)
        };
        if left {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// The first half of [`update_settings`], everything that can fail for want of
/// permission or space; `None` when `edit` changes nothing.
pub(crate) fn stage_settings(
    path: &Path,
    edit: &mut impl FnMut(&mut serde_json::Map<String, serde_json::Value>),
) -> Result<Option<StagedSettings>, AppCommandError> {
    use std::io::Write;

    let mut target = path.to_path_buf();
    if path.is_symlink() {
        target = std::fs::canonicalize(path).map_err(|e| io_failed("Cannot follow", path, e))?;
    }
    let dir = target
        .parent()
        .ok_or_else(|| AppCommandError::invalid_input("Claude settings path has no folder"))?;
    let before = read_existing(&target)?;
    let mut value = match &before {
        Some(bytes) => {
            serde_json::from_slice::<serde_json::Value>(without_bom(bytes)).map_err(|e| {
                AppCommandError::configuration_invalid(format!(
                    "{} is not valid JSON; it was left unchanged",
                    target.display()
                ))
                .with_detail(e.to_string())
            })?
        }
        None => serde_json::json!({}),
    };
    let Some(object) = value.as_object_mut() else {
        return Err(AppCommandError::configuration_invalid(format!(
            "{} is not a JSON object; it was left unchanged",
            target.display()
        )));
    };
    let unedited = object.clone();
    edit(object);
    if *object == unedited {
        return Ok(None);
    }
    std::fs::create_dir_all(dir).map_err(|e| io_failed("Cannot create", dir, e))?;
    let mut text = serde_json::to_string_pretty(&value).map_err(|e| {
        AppCommandError::io_error("Encode Claude settings").with_detail(e.to_string())
    })?;
    text.push('\n');

    let mut file = tempfile::Builder::new()
        .prefix(&format!(
            "{TEMP_PREFIX}{}-{}-",
            std::process::id(),
            *THIS_RUN
        ))
        .tempfile_in(dir)
        .map_err(|e| io_failed("Cannot write in", dir, e))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // The file's own mode, or owner-only for a new one.
        let mode = std::fs::metadata(&target)
            .map(|meta| meta.permissions().mode() & 0o7777)
            .unwrap_or(0o600);
        std::fs::set_permissions(file.path(), std::fs::Permissions::from_mode(mode))
            .map_err(|e| io_failed("Cannot write", &target, e))?;
    }
    file.write_all(text.as_bytes())
        .and_then(|()| file.as_file().sync_all())
        .map_err(|e| io_failed("Cannot write", &target, e))?;
    Ok(Some(StagedSettings {
        target,
        before,
        file,
    }))
}

/// The Claude config dirs that hold transcripts, for the Claude agent's
/// launch environment (see the module docs).
async fn config_dirs(conn: &sea_orm::DatabaseConnection) -> Vec<PathBuf> {
    use crate::models::AgentType;
    let env =
        crate::db::service::agent_setting_service::load_agent_env(conn, AgentType::ClaudeCode)
            .await;
    crate::parsers::claude::resolve_claude_config_dirs_for_env(&env)
        .into_iter()
        .filter(|dir| dir.join("projects").is_dir())
        .collect()
}

pub async fn claude_retention_status_core(
    conn: &sea_orm::DatabaseConnection,
) -> Result<ClaudeRetentionStatus, AppCommandError> {
    let dirs = config_dirs(conn).await;
    tokio::task::spawn_blocking(move || read_status(&dirs))
        .await
        .map_err(|e| {
            AppCommandError::task_execution_failed("Read Claude retention failed")
                .with_detail(e.to_string())
        })
}

pub async fn claude_retention_keep_forever_core(
    conn: &sea_orm::DatabaseConnection,
) -> Result<ClaudeRetentionStatus, AppCommandError> {
    let dirs = config_dirs(conn).await;
    tokio::task::spawn_blocking(move || keep_forever(&dirs))
        .await
        .map_err(|e| {
            AppCommandError::task_execution_failed("Change Claude retention failed")
                .with_detail(e.to_string())
        })?
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn claude_retention_status(
    db: tauri::State<'_, crate::db::AppDatabase>,
) -> Result<ClaudeRetentionStatus, AppCommandError> {
    claude_retention_status_core(&db.conn).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn claude_retention_keep_forever(
    db: tauri::State<'_, crate::db::AppDatabase>,
) -> Result<ClaudeRetentionStatus, AppCommandError> {
    claude_retention_keep_forever_core(&db.conn).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_settings(dir: &Path, text: &str) {
        std::fs::write(dir.join(SETTINGS_FILE), text).unwrap();
    }

    fn read_settings(dir: &Path) -> serde_json::Value {
        let text = std::fs::read_to_string(dir.join(SETTINGS_FILE)).unwrap();
        serde_json::from_str(&text).unwrap()
    }

    #[cfg(unix)]
    #[test]
    fn only_temp_files_of_dead_codegs_are_cleared() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE);
        write_settings(dir.path(), "{}");
        let staged = stage_settings(&path, &mut |doc| {
            doc.insert("a".into(), true.into());
        });
        let staged = staged.unwrap().unwrap();
        let names = || {
            let mut names: Vec<String> = std::fs::read_dir(dir.path())
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        };
        // This run's own, in the middle of a save.
        let own = names()
            .into_iter()
            .find(|name| name.starts_with(TEMP_PREFIX))
            .unwrap();
        let parent = std::os::unix::process::parent_id();
        let kept = [
            own,
            SETTINGS_FILE.to_string(),
            format!("{TEMP_PREFIX}{parent}-0123-abc"),
            format!("{TEMP_PREFIX}x-0123-abc"),
            format!("{TEMP_PREFIX}2147483647"),
            ".tmpAbCdEf".to_string(),
            "settings.json.codeg-2147483647-0123-abc".to_string(),
        ];
        let left = [
            format!("{TEMP_PREFIX}2147483647-0123-abc"),
            // The same process id in an earlier run.
            format!("{TEMP_PREFIX}{}-0123-abc", std::process::id()),
        ];
        for name in kept[2..].iter().chain(&left) {
            std::fs::write(dir.path().join(name), "{}").unwrap();
        }
        clear_killed_saves(&path);
        let mut kept = kept.to_vec();
        kept.sort();
        assert_eq!(names(), kept);
        drop(staged);
        clear_killed_saves(Path::new("/nowhere/at/all/settings.json"));
    }

    #[test]
    fn unset_reads_as_claude_default_and_warns() {
        let dir = tempfile::tempdir().unwrap();
        let dirs = [dir.path().to_path_buf()];
        let status = read_status(&dirs);
        assert!(status.claude_present);
        assert_eq!((status.configured_days, status.effective_days), (None, 30));
        assert!(status.warn);
        assert_eq!(status.settings_files.len(), 1);
        write_settings(dir.path(), r#"{"model":"opus"}"#);
        assert_eq!(read_status(&dirs), status);
    }

    #[test]
    fn short_retention_warns_and_long_does_not() {
        let dir = tempfile::tempdir().unwrap();
        let dirs = [dir.path().to_path_buf()];
        write_settings(dir.path(), r#"{"cleanupPeriodDays":30}"#);
        let status = read_status(&dirs);
        assert_eq!((status.configured_days, status.warn), (Some(30), true));

        write_settings(dir.path(), r#"{"cleanupPeriodDays":0}"#);
        assert!(read_status(&dirs).warn);

        write_settings(dir.path(), r#"{"cleanupPeriodDays":365}"#);
        assert!(!read_status(&dirs).warn);

        write_settings(dir.path(), r#"{"cleanupPeriodDays":36500}"#);
        let status = read_status(&dirs);
        assert_eq!((status.effective_days, status.warn), (36500, false));
        assert!(status.settings_files.is_empty());
    }

    #[test]
    fn invalid_values_read_as_unset() {
        let dir = tempfile::tempdir().unwrap();
        let dirs = [dir.path().to_path_buf()];
        for text in [
            r#"{"cleanupPeriodDays":"90"}"#,
            r#"{"cleanupPeriodDays":-1}"#,
            "not json",
        ] {
            write_settings(dir.path(), text);
            let status = read_status(&dirs);
            let days = (status.configured_days, status.effective_days);
            assert_eq!(days, (None, 30), "{text}");
        }
    }

    #[test]
    fn no_claude_folder_never_warns() {
        let status = read_status(&[]);
        assert!(!status.claude_present);
        assert!(!status.warn);
    }

    #[test]
    fn the_shortest_of_several_dirs_decides() {
        let (a, b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        write_settings(a.path(), r#"{"cleanupPeriodDays":36500}"#);
        write_settings(b.path(), r#"{"cleanupPeriodDays":7}"#);
        let dirs = [a.path().to_path_buf(), b.path().to_path_buf()];
        let status = read_status(&dirs);
        assert_eq!((status.configured_days, status.warn), (Some(7), true));
        let expected = b.path().join(SETTINGS_FILE).display().to_string();
        assert_eq!(status.settings_files, [expected]);
    }

    #[test]
    fn keep_forever_sets_only_the_retention() {
        let dir = tempfile::tempdir().unwrap();
        write_settings(dir.path(), r#"{"model":"opus","cleanupPeriodDays":30}"#);
        let status = keep_forever(&[dir.path().to_path_buf()]).unwrap();
        assert_eq!(
            (status.configured_days, status.warn),
            (Some(FOREVER_DAYS), false)
        );
        let expected = serde_json::json!({"model":"opus","cleanupPeriodDays":36500});
        assert_eq!(read_settings(dir.path()), expected);
    }

    #[test]
    fn keep_forever_touches_no_other_file_and_no_long_kept_dir() {
        let (short, long) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let credentials = br#"{"claudeAiOauth":{"accessToken":"x"}}"#;
        std::fs::write(short.path().join(".credentials.json"), credentials).unwrap();
        let kept = r#"{"cleanupPeriodDays":400}"#;
        write_settings(long.path(), kept);
        let dirs = [short.path().to_path_buf(), long.path().to_path_buf()];
        keep_forever(&dirs).unwrap();
        let mut names: Vec<_> = std::fs::read_dir(short.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        assert_eq!(names, [".credentials.json", SETTINGS_FILE]);
        let after = std::fs::read(short.path().join(".credentials.json")).unwrap();
        assert_eq!(after, credentials);
        let long_after = std::fs::read_to_string(long.path().join(SETTINGS_FILE)).unwrap();
        assert_eq!(long_after, kept);
    }

    #[test]
    fn keep_forever_creates_a_missing_settings_file() {
        let dir = tempfile::tempdir().unwrap();
        let dirs = [dir.path().to_path_buf()];
        keep_forever(&dirs).unwrap();
        assert_eq!(read_status(&dirs).configured_days, Some(FOREVER_DAYS));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let meta = std::fs::metadata(dir.path().join(SETTINGS_FILE)).unwrap();
            assert_eq!(meta.permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn keep_forever_leaves_a_broken_or_non_object_file_alone() {
        let dir = tempfile::tempdir().unwrap();
        let dirs = [dir.path().to_path_buf()];
        for text in ["{ broken", "[1, 2]"] {
            write_settings(dir.path(), text);
            assert!(keep_forever(&dirs).is_err(), "{text}");
            let after = std::fs::read_to_string(dir.path().join(SETTINGS_FILE)).unwrap();
            assert_eq!(after, text);
        }
    }

    #[cfg(unix)]
    #[test]
    fn keep_forever_writes_through_a_symlink() {
        let (dir, real) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let target = real.path().join("claude-settings.json");
        std::fs::write(&target, r#"{"theme":"dark"}"#).unwrap();
        std::os::unix::fs::symlink(&target, dir.path().join(SETTINGS_FILE)).unwrap();
        keep_forever(&[dir.path().to_path_buf()]).unwrap();
        let link = std::fs::symlink_metadata(dir.path().join(SETTINGS_FILE)).unwrap();
        assert!(link.file_type().is_symlink());
        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&target).unwrap()).unwrap();
        assert_eq!(
            saved,
            serde_json::json!({"theme":"dark","cleanupPeriodDays":36500})
        );
    }
}
