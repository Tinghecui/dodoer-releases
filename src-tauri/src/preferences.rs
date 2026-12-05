//! User-scoped preferences stored at `~/.codeg/preferences.json`.
//!
//! These are settings that must be readable **before** the Tauri builder and
//! tokio runtime start (e.g. the webview rendering flags applied via
//! `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` on Windows and `WEBKIT_DISABLE_*`
//! on Linux). All access is synchronous I/O so the data must stay tiny.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};

use serde::{Deserialize, Serialize};

const PREFERENCES_FILE_NAME: &str = "preferences.json";
const CODEG_DIR_NAME: &str = ".codeg";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct AppPreferences {
    pub disable_hardware_acceleration: bool,
    /// Cowork fork: "Send diagnostics (crashes, hangs, errors)": the desktop
    /// app's crash and hang reports (`crash_report`) and the reports of its
    /// own daemon and local windows (`local_daemon::ChildSpec`). `None` —
    /// never touched — is on; only the person's own "off" is `Some(false)`.
    /// Read here because the panic hook and the watchdog need it as the app
    /// starts. The key of #290's switch (`crash_reports`, off by default and
    /// so `false` in every file saved since) is not read: its `false` does
    /// not tell a choice from a default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnostics: Option<bool>,
    /// Cowork fork (issue #412): the "Automatic updates" setting of the macOS
    /// app, `"auto"` / `"download"` / `"off"`; `None` and anything else is
    /// `"auto"` (`update::idle::UpdateMode::parse`). Read where the update
    /// is put in place at launch, before the window.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub update_mode: Option<String>,
    /// Cowork fork (issue #413): the desktop app's update channel,
    /// `"stable"` / `"early"`; `None` and anything else is `"stable"`
    /// (`update::channel::UpdateChannel::parse`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub update_channel: Option<String>,
}

impl AppPreferences {
    /// Whether diagnostics are sent: unless the person turned them off.
    pub fn diagnostics_enabled(&self) -> bool {
        self.diagnostics.unwrap_or(true)
    }

    /// The "Automatic updates" setting, unknown values read as automatic.
    pub fn update_mode(&self) -> crate::update::idle::UpdateMode {
        crate::update::idle::UpdateMode::parse(self.update_mode.as_deref())
    }

    /// The update channel, unknown values read as stable.
    pub fn update_channel(&self) -> crate::update::channel::UpdateChannel {
        crate::update::channel::UpdateChannel::parse(self.update_channel.as_deref())
    }
}

pub fn preferences_file_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(CODEG_DIR_NAME).join(PREFERENCES_FILE_NAME))
}

/// Read preferences synchronously. Missing / unreadable / malformed file
/// returns `Default::default()`. Errors are intentionally swallowed because
/// this is called on the startup hot-path; callers log if needed.
pub fn load() -> AppPreferences {
    match preferences_file_path() {
        Some(path) => load_from(&path),
        None => AppPreferences::default(),
    }
}

/// 读 `path` 的偏好。坏 JSON 先把原文备份到同目录的 `preferences.json.bad`，
/// 再按默认值读：下次保存会盖掉原文件，备份留着能找回来。
pub(crate) fn load_from(path: &Path) -> AppPreferences {
    match fs::read_to_string(path) {
        Ok(raw) => match serde_json::from_str(&raw) {
            Ok(prefs) => prefs,
            Err(err) => {
                let backup = sibling(path, ".bad");
                tracing::warn!(
                    "[Preferences] {} is malformed ({err}); keeping a copy at {}",
                    path.display(),
                    backup.display()
                );
                if let Err(err) = fs::copy(path, &backup) {
                    tracing::error!("[Preferences] failed to back up {}: {err}", path.display());
                }
                AppPreferences::default()
            }
        },
        Err(err) if err.kind() == io::ErrorKind::NotFound => AppPreferences::default(),
        Err(err) => {
            tracing::error!("[Preferences] failed to read {}: {err}", path.display());
            AppPreferences::default()
        }
    }
}

/// 读、改、存偏好，三步在同一把锁里做完，两个同时改设置的不会互相盖掉。
/// `change` 返回 true 才保存。返回改完的偏好。
pub fn update(change: impl FnOnce(&mut AppPreferences) -> bool) -> io::Result<AppPreferences> {
    let path = preferences_file_path()
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "home directory unavailable"))?;
    update_at(&path, change)
}

pub(crate) fn update_at(
    path: &Path,
    change: impl FnOnce(&mut AppPreferences) -> bool,
) -> io::Result<AppPreferences> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().unwrap_or_else(PoisonError::into_inner);
    let mut prefs = load_from(path);
    if change(&mut prefs) {
        save_to(path, &prefs)?;
    }
    Ok(prefs)
}

/// 把已知字段叠到磁盘上原来的 JSON 对象上再写回：本版本不认识的字段（新版本
/// 加的）照样留着。先写同目录的临时文件、`sync_all` 后 `rename` 盖过去，写到
/// 一半崩溃也不会留下半个文件。
///
/// 注意：带 `skip_serializing_if` 的 Option 字段设成 None 时不会写出这个键，
/// 磁盘上的旧值会留着。现在没有调用方把它们设回 None。
fn save_to(path: &Path, prefs: &AppPreferences) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let known = serde_json::to_value(prefs)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err.to_string()))?;
    let mut merged = fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .filter(serde_json::Value::is_object)
        .unwrap_or_else(|| serde_json::Value::Object(Default::default()));
    overlay(&mut merged, known);
    let serialized = serde_json::to_string_pretty(&merged)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err.to_string()))?;

    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let tmp = sibling(
        path,
        &format!(
            ".{}-{}.tmp",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ),
    );
    let written = write_then_rename(&tmp, serialized.as_bytes(), path);
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written
}

fn write_then_rename(tmp: &Path, bytes: &[u8], path: &Path) -> io::Result<()> {
    let mut file = fs::File::create(tmp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    fs::rename(tmp, path)
}

/// 两边都是对象就逐键递归叠上去，否则用 `top` 直接替换。
fn overlay(base: &mut serde_json::Value, top: serde_json::Value) {
    match (base, top) {
        (serde_json::Value::Object(base), serde_json::Value::Object(top)) => {
            for (key, value) in top {
                match base.get_mut(&key) {
                    Some(slot) => overlay(slot, value),
                    None => {
                        base.insert(key, value);
                    }
                }
            }
        }
        (slot, top) => *slot = top,
    }
}

/// 同目录下、文件名后面加上 `suffix` 的路径。
fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(suffix);
    path.with_file_name(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagnostics_are_on_until_turned_off() {
        let read = |raw: &str| serde_json::from_str::<AppPreferences>(raw).unwrap();
        assert!(read("{}").diagnostics_enabled());
        // #290's default-off key says nothing about a choice.
        assert!(read(r#"{"crash_reports":false}"#).diagnostics_enabled());
        assert!(read(r#"{"diagnostics":true}"#).diagnostics_enabled());
        assert!(!read(r#"{"diagnostics":false}"#).diagnostics_enabled());

        let untouched = serde_json::to_string(&AppPreferences::default()).unwrap();
        assert!(!untouched.contains("diagnostics"), "{untouched}");
        let off = AppPreferences {
            diagnostics: Some(false),
            ..Default::default()
        };
        let saved = serde_json::to_string(&off).unwrap();
        assert!(!read(&saved).diagnostics_enabled());
    }

    #[test]
    fn the_update_mode_is_auto_until_set() {
        use crate::update::idle::UpdateMode;
        let read = |raw: &str| serde_json::from_str::<AppPreferences>(raw).unwrap();
        assert_eq!(read("{}").update_mode(), UpdateMode::Auto);
        assert_eq!(
            read(r#"{"update_mode":"download"}"#).update_mode(),
            UpdateMode::Download
        );
        assert_eq!(
            read(r#"{"update_mode":"off"}"#).update_mode(),
            UpdateMode::Off
        );
        assert_eq!(
            read(r#"{"update_mode":"later"}"#).update_mode(),
            UpdateMode::Auto
        );
        // Untouched files stay as they were.
        let untouched = serde_json::to_string(&AppPreferences::default()).unwrap();
        assert!(!untouched.contains("update_mode"), "{untouched}");
    }

    #[test]
    fn the_update_channel_is_stable_until_set_to_early() {
        use crate::update::channel::UpdateChannel;
        let read = |raw: &str| serde_json::from_str::<AppPreferences>(raw).unwrap();
        assert_eq!(read("{}").update_channel(), UpdateChannel::Stable);
        assert_eq!(
            read(r#"{"update_channel":"stable"}"#).update_channel(),
            UpdateChannel::Stable
        );
        assert_eq!(
            read(r#"{"update_channel":"early"}"#).update_channel(),
            UpdateChannel::Early
        );
        assert_eq!(
            read(r#"{"update_channel":"nightly"}"#).update_channel(),
            UpdateChannel::Stable
        );
        let untouched = serde_json::to_string(&AppPreferences::default()).unwrap();
        assert!(!untouched.contains("update_channel"), "{untouched}");
    }

    fn tmp_names(dir: &std::path::Path) -> Vec<String> {
        fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".tmp"))
            .collect()
    }

    #[test]
    fn unknown_fields_survive_a_save() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join(PREFERENCES_FILE_NAME);
        fs::write(
            &path,
            r#"{"disable_hardware_acceleration":false,"from_a_newer_version":{"a":1,"b":[2]},"update_mode":"off"}"#,
        )
        .unwrap();

        let saved = update_at(&path, |p| {
            p.disable_hardware_acceleration = true;
            true
        })
        .unwrap();
        assert!(saved.disable_hardware_acceleration);

        let raw: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(
            raw["disable_hardware_acceleration"],
            serde_json::json!(true)
        );
        assert_eq!(
            raw["from_a_newer_version"],
            serde_json::json!({"a":1,"b":[2]})
        );
        assert_eq!(raw["update_mode"], serde_json::json!("off"));
        assert!(
            tmp_names(tmp.path()).is_empty(),
            "{:?}",
            tmp_names(tmp.path())
        );
    }

    #[test]
    fn a_change_that_returns_false_is_not_saved() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join(PREFERENCES_FILE_NAME);
        update_at(&path, |p| {
            p.disable_hardware_acceleration = true;
            false
        })
        .unwrap();
        assert!(!path.exists());
    }

    #[test]
    fn a_malformed_file_is_kept_before_it_is_overwritten() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join(PREFERENCES_FILE_NAME);
        let broken = "{\"disable_hardware_acceleration\": tru";
        fs::write(&path, broken).unwrap();

        assert!(!load_from(&path).disable_hardware_acceleration);
        let backup = tmp.path().join("preferences.json.bad");
        assert_eq!(fs::read_to_string(&backup).unwrap(), broken);

        update_at(&path, |p| {
            p.update_channel = Some("early".into());
            true
        })
        .unwrap();
        assert_eq!(fs::read_to_string(&backup).unwrap(), broken);
        assert_eq!(load_from(&path).update_channel.as_deref(), Some("early"));
        assert!(tmp_names(tmp.path()).is_empty());
    }
}
