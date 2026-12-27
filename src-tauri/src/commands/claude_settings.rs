//! Claude Code's settings, one place each (Cowork fork).
//!
//! Until now three places held them at once: the agent row's `env_json`, the
//! `env` of `~/.claude/settings.json` (folded into every launch, whatever
//! config dir that launch used), and, for a relay launch, the
//! `~/.claudr/settings.json` that launch really reads and no page showed.
//! What counted could not be told from the page.
//!
//! The rules now:
//! * environment variables live in the agent row's `env_json`;
//! * everything else lives in the **file in use**: `settings.json` of the
//!   config dir the launch runs with (`~/.claudr` for the relay). Its `env`
//!   still counts, because Claude Code applies that itself, so the page is
//!   told which value wins and which stored one it hides;
//! * the official `~/.claude/settings.json` is read only while it is the file
//!   in use. The two keys `ccr` copies over at every start (`hooks`,
//!   `statusLine`) are changed in both files, or a removed hook would be back
//!   at the next start.
//!
//! [`settled`] moves an existing setup over once: what the official file fed
//! into launches that use another config dir goes into the agent row, after a
//! copy of the row as it was went to `~/.codeg/backups/`. Launches see the
//! same values before and after. The official file itself is not changed.
//! While that file cannot be read, nothing is settled: launches go on without
//! it, as they always did, and the move is made once it can be read.
//!
//! The control plane writes the AI account's variables into the same row and
//! names them in `~/.cowork/codeg-env.json`. Under the relay, names it wrote
//! for an earlier account stay in effect until the user drops them: they are
//! kept in the row, marked relay-only, so they never reach a launch against
//! the next account's gateway.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::acp::agent_process::{fits_process_env, is_env_name};
use crate::acp::claude_skill_dirs::{config_dir_for_env, same_dir};
use crate::app_error::AppCommandError;
use crate::commands::claude_retention::{
    clear_killed_saves, stage_settings, update_settings, StagedSettings,
};
use crate::commands::provider_address::{endpoint_names, pairs_of, Addresses, Pair};
use crate::cowork::CoteamEnvNames;
use crate::db::entities::agent_setting;
use crate::db::service::{agent_setting_service, app_metadata_service};
use crate::db::AppDatabase;
use crate::models::agent::AgentType;
use crate::parsers::AgentEnv;

mod shapes;
#[cfg(test)]
mod tests;

pub use shapes::{ClaudeExpected, ClaudeExpectedKind, ClaudeValueProblem};

/// The `server_info` feature of a server with these two endpoints.
pub const FEATURE: &str = "claude_settings";

type Env = BTreeMap<String, String>;
type Doc = Map<String, Value>;

/// The variables `ccr` unsets before it starts Claude Code, and drops from
/// `~/.claudr/settings.json`: a relay launch never sees them. Copied from the
/// launcher (`bin/ccr`, 2.1.354); check it when the launcher changes.
pub(crate) const RELAY_DROPS: [&str; 7] = [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_BEARER_TOKEN",
    "ANTHROPIC_CUSTOM_HEADERS",
    "CLAUDE_API_KEY",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
];
/// The keys at the top of `~/.claudr/settings.json` the same script removes.
const RELAY_DROPS_AT_TOP: [&str; 5] = [
    "apiBaseUrl",
    "apiKey",
    "apiKeyHelper",
    "baseURL",
    "oauthBaseUrl",
];
/// The keys `ccr` copies from `~/.claude/settings.json` into its own file at
/// every start: added, never removed (`ccr-merge-shared-config.js`).
const RELAY_SHARES: [&str; 2] = ["hooks", "statusLine"];
/// Which Claude runs, and on what config dir.
const LAUNCH_NAMES: [&str; 2] = ["CLAUDE_CODE_EXECUTABLE", "CLAUDE_CONFIG_DIR"];
/// The variables that decide where a session connects and as whom: the
/// address, key and headers `ccr` replaces with its own ([`RELAY_DROPS`]), and
/// [`LAUNCH_NAMES`]. A launch is not started without one of them
/// ([`launch_refusal`]).
const ROUTE_NAMES: [&str; 8] = [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_BEARER_TOKEN",
    "ANTHROPIC_CUSTOM_HEADERS",
    "CLAUDE_API_KEY",
    "CLAUDE_CODE_EXECUTABLE",
    "CLAUDE_CONFIG_DIR",
];
/// Top-level keys of the official file that are never offered for the relay:
/// where to connect and how to sign in (the relay has its own), and what has
/// its own place in codeg (`env` is listed by name).
const NOT_FOR_RELAY: [&str; 15] = [
    "$schema",
    "apiBaseUrl",
    "apiKey",
    "apiKeyHelper",
    "api_base_url",
    "api_key",
    "awsAuthRefresh",
    "awsCredentialExport",
    "baseURL",
    "cleanupPeriodDays",
    "env",
    "forceLoginMethod",
    "forceLoginOrgUUID",
    "gcpAuthRefresh",
    "oauthBaseUrl",
];
/// `app_metadata` key of [`Notes`]; there once the setup has been moved over.
const NOTES_KEY: &str = "cowork_claude_settings";
/// Times a save is recomputed when the row changes under it.
const SAVE_ATTEMPTS: usize = 4;

// ─── The files ──────────────────────────────────────────────────────────

/// The settings files of the Claude launched with some environment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ClaudeFiles {
    /// `settings.json` of the launch's config dir. `None` when that dir is not
    /// one codeg can name (see [`config_dir_for_env`]).
    pub in_use: Option<PathBuf>,
    /// `~/.claude/settings.json`.
    pub official: Option<PathBuf>,
    /// The launch goes through the relay launcher.
    pub relay: bool,
    /// The `CLAUDE_CONFIG_DIR` that is not an absolute path.
    pub unusable_dir: Option<String>,
}

impl ClaudeFiles {
    pub(crate) fn for_env(env: &AgentEnv) -> Self {
        let (dir, unusable_dir) = match config_dir_for_env(env) {
            Ok(dir) => (dir, None),
            Err(raw) => (None, Some(raw)),
        };
        Self {
            relay: dir.as_deref().is_some_and(|dir| {
                crate::acp::claude_relay_guard::is_relay_config_dir(&dir.to_string_lossy())
            }),
            in_use: dir.map(|dir| dir.join("settings.json")),
            official: dirs::home_dir()
                .filter(|home| home.is_absolute())
                .map(|home| home.join(".claude").join("settings.json")),
            unusable_dir,
        }
    }

    fn for_row(env: &Env) -> Self {
        Self::for_env(&AgentEnv::from_overrides(env.clone()))
    }

    /// The official file, while it is not the file in use.
    fn official_apart(&self) -> Option<&Path> {
        let official = self.official.as_deref()?;
        match self.in_use.as_deref() {
            Some(in_use) if same_dir(in_use, official) => None,
            _ => Some(official),
        }
    }

    fn in_use_or_refuse(&self) -> Result<&Path, AppCommandError> {
        self.in_use.as_deref().ok_or_else(|| {
            AppCommandError::invalid_input(format!(
                "CLAUDE_CONFIG_DIR ({}) is not an absolute path, so Claude Code has no settings file codeg can change",
                self.unusable_dir.as_deref().unwrap_or("no home directory")
            ))
        })
    }
}

/// The settings object in `path`; `None` when there is no file. A file that is
/// not a JSON object is an error, never an empty one.
fn read_doc(path: &Path) -> Result<Option<Doc>, String> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    parse_doc(crate::commands::claude_retention::without_bom(&bytes)).map(Some)
}

fn parse_doc(bytes: &[u8]) -> Result<Doc, String> {
    match serde_json::from_slice(bytes) {
        Ok(Value::Object(doc)) => Ok(doc),
        Ok(_) => Err("not a JSON object".to_string()),
        Err(e) => Err(e.to_string()),
    }
}

/// What the official file fed into launches before the move. An error means it
/// cannot be told now: the file is there, or a link to it is, and it cannot be
/// read. Launches got nothing from it then, and will again once it can be.
fn official_feed(path: &Path) -> Result<Doc, String> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            // A disk that is not mounted, not a user without the file.
            let dead_link = path.ancestors().find(|at| at.is_symlink() && !at.exists());
            return match dead_link {
                Some(link) => Err(format!("{} points nowhere", link.display())),
                None => Ok(Doc::new()),
            };
        }
        Err(e) => return Err(e.to_string()),
    };
    let text = crate::commands::claude_retention::without_bom(&bytes);
    let doc = parse_doc(text)?;
    // Launches skipped such a file whole. It is not made to count now: the
    // page lists what it sets.
    if text.len() != bytes.len() || !crate::commands::acp::claude_config_fed_launches(&doc) {
        return Ok(Doc::new());
    }
    Ok(doc)
}

/// [`read_doc`], with a missing or unreadable file as an empty object: Claude
/// Code gets nothing from either.
fn doc_or_empty(path: Option<&Path>) -> Doc {
    path.and_then(|path| read_doc(path).ok().flatten())
        .unwrap_or_default()
}

/// The `env` a settings file contributes to a launch: its non-empty strings.
fn doc_env(doc: &Doc) -> Env {
    doc.get("env")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter_map(|(name, value)| {
            let value = value.as_str()?.trim();
            (!value.is_empty()).then(|| (name.clone(), value.to_string()))
        })
        .collect()
}

/// The address and key codeg also reads from the top of a settings file, under
/// the names a launch gets them as.
fn doc_root_account(doc: &Doc) -> Env {
    [
        ("ANTHROPIC_BASE_URL", ["apiBaseUrl", "api_base_url"]),
        ("ANTHROPIC_AUTH_TOKEN", ["apiKey", "api_key"]),
    ]
    .into_iter()
    .filter_map(|(name, keys)| {
        let value = keys
            .iter()
            .find_map(|key| doc.get(*key).and_then(Value::as_str))?
            .trim();
        (!value.is_empty()).then(|| (name.to_string(), value.to_string()))
    })
    .collect()
}

// ─── What is remembered beside the row ──────────────────────────────────

/// What codeg remembers about the setup beside the row itself. Its presence in
/// `app_metadata`, without `waiting`, says the setup was moved over.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
struct Notes {
    /// Names in the row that only a relay launch gets, because the control
    /// plane writes them for the other launches. `true` once the user chose
    /// the value (kept it, or typed it); `false` while it is what an earlier
    /// account left.
    relay_only: BTreeMap<String, bool>,
    /// Entries of the official file the user does not want for the relay.
    dismissed: BTreeSet<String>,
    /// There while the official file cannot be read and the move is still to
    /// be made: the names the user changed on the page since. Theirs stand.
    #[serde(skip_serializing_if = "Option::is_none")]
    waiting: Option<BTreeSet<String>>,
    /// The file in `~/.codeg/backups/` with the row from before the move, or
    /// `null` when nothing had to be moved. Going back to a codeg without this
    /// module starts from it (`scripts/claude-settings-rollback.mjs`).
    backup: Option<String>,
}

/// Serializes the move and every save here: both rewrite [`Notes`] whole.
static WRITES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn read_notes(conn: &DatabaseConnection) -> Result<Option<Notes>, AppCommandError> {
    let raw = app_metadata_service::get_value(conn, NOTES_KEY)
        .await
        .map_err(AppCommandError::from)?;
    // Notes that do not parse were written by a newer codeg: the setup is
    // moved over all the same.
    Ok(raw.map(|raw| serde_json::from_str(&raw).unwrap_or_default()))
}

async fn write_notes(conn: &DatabaseConnection, notes: &Notes) -> Result<(), AppCommandError> {
    let raw = serde_json::to_string(notes).map_err(|e| {
        AppCommandError::io_error("Encode Claude settings").with_detail(e.to_string())
    })?;
    app_metadata_service::upsert_value(conn, NOTES_KEY, &raw)
        .await
        .map_err(AppCommandError::from)
}

/// The row's variables. `None` when `env_json` does not parse: a launch takes
/// nothing from it then, and nothing here rewrites it.
fn row_env(row: &agent_setting::Model) -> Option<Env> {
    match row.env_json.as_deref() {
        None => Some(Env::new()),
        Some(raw) => serde_json::from_str(raw).ok(),
    }
}

fn encode_env(env: &Env) -> Result<Option<String>, AppCommandError> {
    if env.is_empty() {
        return Ok(None);
    }
    serde_json::to_string(env)
        .map(Some)
        .map_err(|e| AppCommandError::io_error("Encode Claude settings").with_detail(e.to_string()))
}

async fn read_row(
    conn: &DatabaseConnection,
) -> Result<Option<agent_setting::Model>, AppCommandError> {
    agent_setting_service::get_by_agent_type(conn, AgentType::ClaudeCode)
        .await
        .map_err(AppCommandError::from)
}

async fn write_row_env(
    conn: &DatabaseConnection,
    row: &agent_setting::Model,
    env: &Env,
) -> Result<bool, AppCommandError> {
    write_row(conn, row, env, row.enabled).await
}

async fn write_row(
    conn: &DatabaseConnection,
    row: &agent_setting::Model,
    env: &Env,
    enabled: bool,
) -> Result<bool, AppCommandError> {
    let patch = agent_setting_service::AgentSettingsUpdate {
        enabled,
        env_json: encode_env(env)?,
        model_provider_id: row.model_provider_id,
    };
    agent_setting_service::update_if_unchanged(conn, AgentType::ClaudeCode, row, patch)
        .await
        .map_err(AppCommandError::from)
}

// ─── Moving an existing setup over ──────────────────────────────────────

/// The row after the move, and what to remember about it.
struct TakeOver {
    env: Env,
    notes: Notes,
    /// Why the official file cannot be read, and the move not be made, yet.
    unread: Option<String>,
}

/// What launches got from the official file on top of the row, as the row
/// itself. `official` is `None` while that file is the one in use: it still
/// reaches the launch then, and nothing moves.
///
/// Left where they are: the variables CoTeam writes now, and, for the relay,
/// the ones it never gets and the two that pick the launcher (a different one
/// in the official file only ever got the launch refused). So are the ones no
/// process can be started with: the launch failed on them, and from the row
/// they would go on failing it after the user had taken them out of the file.
///
/// `earlier` is what is remembered already, when this is not the first try.
fn take_over(
    stored: &Env,
    official: Option<&Doc>,
    relay: bool,
    names: &CoteamEnvNames,
    earlier: &Notes,
) -> TakeOver {
    let mut env = stored.clone();
    if let Some(doc) = official {
        let mut incoming = doc_env(doc);
        incoming.extend(doc_root_account(doc));
        incoming.retain(|name, value| {
            let changed = earlier.waiting.as_ref();
            let name = name.as_str();
            is_env_name(name)
                && !value.contains('\0')
                && !changed.is_some_and(|changed| changed.contains(name))
                && !(names.now.contains(name)
                    || relay && (RELAY_DROPS.contains(&name) || LAUNCH_NAMES.contains(&name)))
        });
        env.extend(incoming);
    }
    let relay_only = env
        .keys()
        .filter_map(|name| {
            let noted = earlier.relay_only.get(name).copied();
            let chosen = if relay {
                names.only_earlier(name).then(|| noted.unwrap_or(false))
            } else {
                // Noted while ccr was on: still not for the other launches.
                noted
            };
            chosen.map(|chosen| (name.clone(), chosen))
        })
        .collect();
    TakeOver {
        env,
        notes: Notes {
            relay_only,
            dismissed: earlier.dismissed.clone(),
            waiting: None,
            backup: earlier.backup.clone(),
        },
        unread: None,
    }
}

fn plan_take_over(stored: &Env, names: &CoteamEnvNames, earlier: &Notes) -> TakeOver {
    let files = ClaudeFiles::for_row(stored);
    let take = |official: Option<&Doc>| take_over(stored, official, files.relay, names, earlier);
    match files.official_apart().map(official_feed) {
        None => take(None),
        Some(Ok(doc)) => take(Some(&doc)),
        Some(Err(why)) => {
            let mut plan = take(None);
            plan.notes.waiting = Some(earlier.waiting.clone().unwrap_or_default());
            plan.unread = Some(why);
            plan
        }
    }
}

/// The notes of a setup that has been moved over.
async fn final_notes(conn: &DatabaseConnection) -> Result<Option<Notes>, AppCommandError> {
    Ok(read_notes(conn)
        .await?
        .filter(|notes| notes.waiting.is_none()))
}

/// The notes, after moving the setup over if that has not been done.
async fn settled(conn: &DatabaseConnection) -> Result<Notes, AppCommandError> {
    if let Some(notes) = final_notes(conn).await? {
        return Ok(notes);
    }
    let _writing = WRITES.lock().await;
    settled_locked(conn).await
}

/// [`settled`] for a caller that holds [`WRITES`].
async fn settled_locked(conn: &DatabaseConnection) -> Result<Notes, AppCommandError> {
    let noted = read_notes(conn).await?;
    let earlier = match &noted {
        Some(notes) if notes.waiting.is_none() => return Ok(notes.clone()),
        Some(notes) => notes.clone(),
        None => Notes::default(),
    };
    let names = crate::cowork::coteam_env_names(AgentType::ClaudeCode)?;
    for _ in 0..SAVE_ATTEMPTS {
        let row = read_row(conn).await?;
        let stored = match &row {
            None => Some(Env::new()),
            Some(row) => row_env(row),
        };
        // An `env_json` that does not parse stays as it is; there is nothing
        // in it a launch would use.
        let Some(stored) = stored else {
            write_notes(conn, &Notes::default()).await?;
            return Ok(Notes::default());
        };
        let mut plan = plan_take_over(&stored, &names, &earlier);
        if plan.env != stored {
            let Some(row) = row else {
                ensure_row(conn).await?;
                continue;
            };
            // Noted before the row changes: after a crash in between, the row
            // looks as if there had been nothing to move.
            // The copy of a move cut short is the one from before it.
            let copy = back_up(&row)?;
            plan.notes.backup = earlier.backup.clone().or(Some(copy));
            let mut moving = earlier.clone();
            moving.backup = plan.notes.backup.clone();
            moving.waiting.get_or_insert_default();
            write_notes(conn, &moving).await?;
            // The control plane writes this row too: start over on its text.
            if !write_row_env(conn, &row, &plan.env).await? {
                continue;
            }
            tracing::info!(
                moved = ?plan.env.keys().filter(|name| plan.env.get(*name) != stored.get(*name)).collect::<Vec<_>>(),
                "claude settings: moved the official file's env into the agent settings"
            );
        }
        if noted.as_ref() != Some(&plan.notes) {
            if let Some(why) = &plan.unread {
                tracing::warn!(%why, "claude settings: the official file cannot be read; its env is moved over once it can be");
            }
            write_notes(conn, &plan.notes).await?;
        }
        return Ok(plan.notes);
    }
    Err(AppCommandError::io_error(
        "Claude Code's settings kept changing while they were moved over; try again",
    ))
}

async fn ensure_row(conn: &DatabaseConnection) -> Result<(), AppCommandError> {
    let agent_type = AgentType::ClaudeCode;
    let default = agent_setting_service::AgentDefaultInput {
        agent_type,
        registry_id: crate::acp::registry::registry_id_for(agent_type).to_string(),
        default_sort_order: crate::acp::registry::default_sort_order_for(agent_type),
    };
    agent_setting_service::ensure_defaults(conn, &[default])
        .await
        .map_err(AppCommandError::from)
}

/// The row as it was, in `~/.codeg/backups/claude-env-<time>.json` (owner
/// only: it holds keys, like the row). Returns the file's name.
fn back_up(row: &agent_setting::Model) -> Result<String, AppCommandError> {
    use std::io::Write;

    let dir = crate::paths::codeg_home_dir().join("backups");
    let failed = |e: std::io::Error| {
        AppCommandError::io_error(format!("Cannot back up into {}", dir.display()))
            .with_detail(e.to_string())
    };
    std::fs::create_dir_all(&dir).map_err(failed)?;
    let mut file = tempfile::Builder::new()
        .prefix(&format!(
            "claude-env-{}-",
            chrono::Utc::now().format("%Y%m%d-%H%M%S")
        ))
        .suffix(".json")
        .tempfile_in(&dir)
        .map_err(failed)?;
    let text = serde_json::json!({
        "agent": "claude_code",
        "env_json": row.env_json,
        "model_provider_id": row.model_provider_id,
    });
    writeln!(file, "{text:#}").map_err(failed)?;
    file.as_file().sync_all().map_err(failed)?;
    let (_, path) = file.keep().map_err(|e| failed(e.error))?;
    let name = path.file_name().unwrap_or_default();
    Ok(name.to_string_lossy().into_owned())
}

/// Moves the setup over at startup, and clears away what saves cut short left
/// behind. A launch does the same move, so a failure here costs nothing but
/// the log line.
pub async fn move_over_at_startup(conn: DatabaseConnection) {
    if let Err(error) = settled(&conn).await {
        tracing::warn!(%error, "claude settings: could not be moved over at startup");
    }
    let row = read_row(&conn).await.ok().flatten();
    let env = row.as_ref().and_then(row_env).unwrap_or_default();
    let _ = blocking(move || {
        let files = ClaudeFiles::for_row(&env);
        // ccr may have been switched off since.
        let relay = files
            .official
            .as_deref()
            .and_then(|official| official.parent()?.parent())
            .map(|home| home.join(".claudr").join("settings.json"));
        for path in [files.in_use, files.official, relay].iter().flatten() {
            clear_killed_saves(path);
        }
    })
    .await;
}

/// `row` as a launch gets it: moved over, and without the relay-only names
/// unless this is a relay launch. When the move cannot be made (the database
/// is busy, no backup could be written) the launch still gets what the move
/// would have stored.
pub(crate) async fn launch_row(
    conn: &DatabaseConnection,
    row: Option<agent_setting::Model>,
) -> Option<agent_setting::Model> {
    let already = matches!(final_notes(conn).await, Ok(Some(_)));
    let (row, notes) = match settled(conn).await {
        Ok(notes) if already => (row, notes),
        Ok(notes) => match read_row(conn).await {
            Ok(fresh) => (fresh, notes),
            Err(_) => (row, notes),
        },
        Err(error) => {
            tracing::warn!(%error, "claude settings: not moved over yet; launching with the merged env");
            let mut row = row?;
            if let Some(stored) = row_env(&row) {
                let names =
                    crate::cowork::coteam_env_names(AgentType::ClaudeCode).unwrap_or_default();
                let earlier = read_notes(conn).await.ok().flatten().unwrap_or_default();
                let plan = plan_take_over(&stored, &names, &earlier);
                if let Ok(env_json) = encode_env(&plan.env) {
                    row.env_json = env_json;
                }
            }
            return Some(row);
        }
    };
    let mut row = row?;
    if let Some(mut env) = row_env(&row) {
        let hidden = hidden_from_launch(&env, &notes);
        if !hidden.is_empty() {
            env.retain(|name, _| !hidden.contains(name));
            if let Ok(env_json) = encode_env(&env) {
                row.env_json = env_json;
            }
        }
    }
    Some(row)
}

/// What a launch with `row` takes from `config`, the text of its file in use.
///
/// Claude Code applies that file's `env` itself, over what it was started
/// with. A launch gets it too when it is the official file, as ever. Of any
/// other (`~/.claudr/settings.json`) it gets the `ANTHROPIC_*` names, which the
/// ACP adapter and codeg go by as well, and no more: a `PATH`, `HOME` or
/// `NODE_OPTIONS` there is for Claude's own commands, and `ccr` and the
/// adapter may not start with it.
pub(crate) fn launch_config(
    row: Option<&agent_setting::Model>,
    config: Option<String>,
) -> Option<String> {
    let config = config?;
    let env = row.and_then(row_env).unwrap_or_default();
    if ClaudeFiles::for_row(&env).official_apart().is_none() {
        return Some(config);
    }
    let Ok(mut doc) = parse_doc(config.as_bytes()) else {
        return Some(config);
    };
    if let Some(env) = doc.get_mut("env").and_then(Value::as_object_mut) {
        env.retain(|name, _| name.starts_with("ANTHROPIC_"));
    }
    serde_json::to_string(&doc).ok()
}

/// Why a launch with `runtime_env` must not be started, if it must not.
///
/// A variable no process can be started with (a NUL in its value, a value
/// over the system's limit) is left out of the launch, so that one bad
/// variable does not keep every session from starting
/// (`acp::connection::merge_agent_env`). Left out, one of [`ROUTE_NAMES`] has
/// the session connect to the default address with the key meant for the
/// gateway, or sign in as someone else, and nothing says so. Such a launch is
/// refused instead, and told which variable it is and where it is set.
///
/// A relay launch is never refused: `ccr` sets these itself, whatever they
/// hold. Nor is a launch refused for any other variable.
pub(crate) fn launch_refusal(runtime_env: &Env) -> Option<String> {
    let files = ClaudeFiles::for_row(runtime_env);
    if files.relay {
        return None;
    }
    let (name, value) = ROUTE_NAMES.into_iter().find_map(|name| {
        let value = runtime_env.get(name)?;
        (!fits_process_env(name, value)).then_some((name, value))
    })?;
    let problem = if value.contains('\0') {
        "has a NUL character in its value"
    } else {
        "is too long to start a program with"
    };
    // The file in use, when it is the one that sets this value.
    let file = files.in_use.as_deref().filter(|&path| {
        let doc = doc_or_empty(Some(path));
        [doc_env(&doc), doc_root_account(&doc)]
            .iter()
            .any(|env| env.get(name) == Some(value))
    });
    let place = match file {
        Some(path) => path.display().to_string(),
        None => "Settings > Agents > Claude Code".to_string(),
    };
    // Where to fix it comes before why: the page cuts a long message short.
    Some(format!(
        "Claude Code was not started: {name} {problem}. Fix it in {place}. Without it the \
         session would have connected somewhere else, or as someone else."
    ))
}

/// The relay-only names in the row that this launch does not get: it is not a
/// relay launch, and CoTeam has not written them for the account in use. A
/// record that cannot be read hides nothing.
fn hidden_from_launch(env: &Env, notes: &Notes) -> BTreeSet<String> {
    if notes.relay_only.is_empty() || ClaudeFiles::for_row(env).relay {
        return BTreeSet::new();
    }
    let Ok(names) = crate::cowork::coteam_env_names(AgentType::ClaudeCode) else {
        return BTreeSet::new();
    };
    notes
        .relay_only
        .keys()
        .filter(|name| env.contains_key(*name) && !names.now.contains(*name))
        .cloned()
        .collect()
}

// ─── What the page shows ────────────────────────────────────────────────

/// Where a variable's value in effect comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ClaudeEnvSource {
    /// The agent row: what the table edits.
    Workbench,
    /// The file in use.
    ConfigFile,
    /// The bound model provider's address or key.
    Provider,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeEnvRow {
    pub name: String,
    /// The value a session gets.
    pub value: String,
    pub source: ClaudeEnvSource,
    /// The stored value `value` hides, when it is another one.
    pub hidden: Option<String>,
    /// CoTeam writes this one; it is changed with the AI account.
    pub managed: bool,
    /// Left behind by an account that is no longer in use.
    pub leftover: bool,
    /// Not a name a variable can have: sessions start without it.
    pub bad_name: bool,
}

/// Something set in the official file that a relay session does not get.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeUnusedSetting {
    /// `language`, `permissions.deny`, `env.HTTPS_PROXY`.
    pub path: String,
    pub value: Value,
    /// Why it cannot be brought over: with this value in it, Claude Code would
    /// not read the relay's file at all, or not start.
    pub problem: Option<ClaudeValueProblem>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeSettingsView {
    /// Sessions go through the relay launcher.
    pub relay: bool,
    /// The settings file sessions read, and the only one the page edits.
    pub config_file: Option<String>,
    /// Why that file cannot be shown or changed.
    pub config_file_problem: Option<String>,
    /// Its content without `env`, which is in `env`.
    pub config_json: Option<String>,
    pub env: Vec<ClaudeEnvRow>,
    pub official_file: Option<String>,
    pub unused: Vec<ClaudeUnusedSetting>,
}

/// Everything a view or a save is computed from, read in one go.
struct Setup {
    env: Env,
    notes: Notes,
    names: CoteamEnvNames,
    files: ClaudeFiles,
    in_use: Doc,
    /// The official file while it is not the one in use.
    official: Option<Doc>,
}

impl Setup {
    fn read(env: Env, notes: Notes, names: CoteamEnvNames) -> Self {
        let files = ClaudeFiles::for_row(&env);
        Self {
            in_use: doc_or_empty(files.in_use.as_deref()),
            official: files.official_apart().map(|path| doc_or_empty(Some(path))),
            env,
            notes,
            names,
            files,
        }
    }

    /// CoTeam writes `name` for the sessions this setup starts. Without the
    /// relay that is every name it ever wrote: the account decides them all,
    /// and an earlier one's must not come back.
    fn is_managed(&self, name: &str) -> bool {
        self.names.now.contains(name) || !self.files.relay && self.names.ever.contains(name)
    }

    fn rows(&self, provider: &Env) -> Vec<ClaudeEnvRow> {
        let from_file = doc_env(&self.in_use);
        let from_root = doc_root_account(&self.in_use);
        let names: BTreeSet<&String> = self
            .env
            .keys()
            .chain(from_file.keys())
            .chain(from_root.keys())
            .chain(provider.keys())
            .collect();
        let hidden_names = hidden_from_launch(&self.env, &self.notes);
        names
            .into_iter()
            .filter(|name| !(self.files.relay && RELAY_DROPS.contains(&name.as_str())))
            .filter_map(|name| {
                let stored = self.env.get(name).filter(|_| !hidden_names.contains(name));
                let (value, source) = from_file
                    .get(name)
                    .map(|value| (value, ClaudeEnvSource::ConfigFile))
                    .or_else(|| {
                        provider
                            .get(name)
                            .map(|value| (value, ClaudeEnvSource::Provider))
                    })
                    .or_else(|| {
                        from_root
                            .get(name)
                            .map(|value| (value, ClaudeEnvSource::ConfigFile))
                    })
                    .or_else(|| stored.map(|value| (value, ClaudeEnvSource::Workbench)))?;
                Some(ClaudeEnvRow {
                    name: name.clone(),
                    value: value.clone(),
                    source,
                    hidden: stored
                        .filter(|stored| *stored != value && !stored.is_empty())
                        .cloned(),
                    managed: self.is_managed(name),
                    leftover: self.files.relay
                        && stored.is_some()
                        && self.notes.relay_only.get(name) == Some(&false),
                    bad_name: !is_env_name(name),
                })
            })
            .collect()
    }

    /// What the official file sets and a relay session does not get, minus
    /// what the user turned down. Values the relay's own file has another
    /// opinion on are not listed: that is a choice, not an oversight.
    fn unused(&self) -> Vec<ClaudeUnusedSetting> {
        let Some(official) = self.official.as_ref().filter(|_| self.files.relay) else {
            return Vec::new();
        };
        let mut found: Vec<(String, Value)> = Vec::new();
        for (key, value) in official {
            match key.as_str() {
                "permissions" if value.is_object() => {
                    found.extend(self.unused_permissions(value));
                }
                "permissions" | "env" if !value.is_object() && !value.is_null() => {
                    found.push((key.clone(), value.clone()));
                }
                // The keys `ccr` copies over itself are in effect.
                key if NOT_FOR_RELAY.contains(&key) || RELAY_SHARES.contains(&key) => {}
                "enabledPlugins" if value.is_object() => {
                    // `<id>@local` is how the MCP page switches a server on in
                    // the official file; the server itself is not in this one.
                    let plugins: Doc = value
                        .as_object()
                        .into_iter()
                        .flatten()
                        .filter(|(id, _)| !id.ends_with("@local"))
                        .map(|(id, on)| (id.clone(), on.clone()))
                        .collect();
                    if !plugins.is_empty() && !self.in_use.contains_key(key) {
                        found.push((key.clone(), Value::Object(plugins)));
                    }
                }
                _ if value.is_null() || self.in_use.contains_key(key) => {}
                _ => found.push((key.clone(), value.clone())),
            }
        }
        let in_file = self.in_use.get("env").and_then(Value::as_object);
        let strings = doc_env(official);
        let raw = official.get("env").and_then(Value::as_object);
        for (name, value) in raw.into_iter().flatten() {
            let value = match value {
                Value::Null => continue,
                Value::String(_) => match strings.get(name) {
                    Some(value) => Value::String(value.clone()),
                    None => continue,
                },
                other => other.clone(),
            };
            let known = !is_env_name(name)
                || self.env.contains_key(name)
                || in_file.is_some_and(|env| env.contains_key(name))
                || RELAY_DROPS.contains(&name.as_str())
                || LAUNCH_NAMES.contains(&name.as_str())
                || self.names.ever.contains(name);
            if !known {
                found.push((format!("env.{name}"), value));
            }
        }
        found
            .into_iter()
            .filter(|(path, _)| !self.notes.dismissed.contains(path))
            .map(|(path, value)| ClaudeUnusedSetting {
                problem: value_problem(&path, &value),
                path,
                value,
            })
            .collect()
    }

    fn unused_permissions(&self, official: &Value) -> Vec<(String, Value)> {
        let ours = self.in_use.get("permissions").and_then(Value::as_object);
        official
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(key, value)| {
                let ours = ours.and_then(|ours| ours.get(key));
                let missing = match (value.as_array(), ours) {
                    (Some(rules), ours) => {
                        let ours = ours.and_then(Value::as_array);
                        let rules: Vec<Value> = rules
                            .iter()
                            .filter(|rule| !ours.is_some_and(|ours| ours.contains(rule)))
                            .cloned()
                            .collect();
                        (!rules.is_empty()).then_some(Value::Array(rules))
                    }
                    (None, None) if !value.is_null() => Some(value.clone()),
                    (None, _) => None,
                }?;
                Some((format!("permissions.{key}"), missing))
            })
            .collect()
    }

    fn view(&self, provider: &Env) -> ClaudeSettingsView {
        let problem = match self.files.in_use.as_deref() {
            None => Some(match &self.files.unusable_dir {
                Some(raw) => format!("CLAUDE_CONFIG_DIR ({raw}) is not an absolute path"),
                None => "no home directory".to_string(),
            }),
            Some(path) => read_doc(path).err(),
        };
        let config_json = (self.files.in_use.is_some() && problem.is_none()).then(|| {
            let mut doc = self.in_use.clone();
            doc.remove("env");
            serde_json::to_string_pretty(&doc).unwrap_or_default()
        });
        let shown = |path: &Path| path.display().to_string();
        ClaudeSettingsView {
            relay: self.files.relay,
            config_file: self.files.in_use.as_deref().map(shown),
            config_file_problem: problem,
            config_json,
            env: self.rows(provider),
            official_file: self.files.official.as_deref().map(shown),
            unused: self.unused(),
        }
    }
}

/// What keeps the value of a [`ClaudeUnusedSetting`] from being brought over.
fn value_problem(path: &str, value: &Value) -> Option<ClaudeValueProblem> {
    if path == "env" {
        return Some(ClaudeValueProblem::not(ClaudeExpectedKind::Object));
    }
    if !path.starts_with("env.") {
        return shapes::problem(path, value);
    }
    match value.as_str() {
        None => Some(ClaudeValueProblem::not(ClaudeExpectedKind::String)),
        // No process can be started with one.
        Some(text) if text.contains('\0') => {
            Some(ClaudeValueProblem::not(ClaudeExpectedKind::TextWithoutNul))
        }
        Some(_) => None,
    }
}

/// The bound provider's address and key, as the launch lays them over the row.
async fn provider_env(conn: &DatabaseConnection, row: Option<&agent_setting::Model>) -> Env {
    let mut env = Env::new();
    crate::commands::acp::apply_model_provider_env(AgentType::ClaudeCode, row, &mut env, conn)
        .await;
    env
}

pub async fn claude_settings_view_core(
    db: &AppDatabase,
) -> Result<ClaudeSettingsView, AppCommandError> {
    let notes = settled(&db.conn).await?;
    let row = read_row(&db.conn).await?;
    let provider = provider_env(&db.conn, row.as_ref()).await;
    let env = row.as_ref().and_then(row_env).unwrap_or_default();
    let names = crate::cowork::coteam_env_names(AgentType::ClaudeCode)?;
    let mut view = blocking(move || Setup::read(env, notes, names).view(&provider)).await?;
    if crate::cowork::redact_enabled() {
        redact(&mut view);
    }
    Ok(view)
}

/// The view as the portal may show it: no secret leaves the server.
fn redact(view: &mut ClaudeSettingsView) {
    let hide = |name: &str, value: &mut String| {
        if crate::cowork::is_secret_key(name) && !value.is_empty() {
            *value = crate::cowork::REDACTED.to_string();
        }
    };
    for row in &mut view.env {
        hide(&row.name, &mut row.value);
        if let Some(hidden) = &mut row.hidden {
            hide(&row.name, hidden);
        }
    }
    if let Some(json) = &mut view.config_json {
        *json = crate::cowork::redact_json(json);
    }
    for unused in &mut view.unused {
        if let Some(name) = unused.path.strip_prefix("env.") {
            match &mut unused.value {
                Value::String(value) => hide(name, value),
                other if crate::cowork::is_secret_key(name) => {
                    *other = Value::String(crate::cowork::REDACTED.to_string());
                }
                _ => {}
            }
            continue;
        }
        // Not the names and values it should be: no telling what is in it.
        if unused.path == "env" {
            unused.value = Value::String(crate::cowork::REDACTED.to_string());
            continue;
        }
        // Under its own key, so a value the key names a secret is masked too.
        let wrapped = serde_json::json!({ unused.path.as_str(): unused.value }).to_string();
        if let Ok(Value::Object(mut doc)) =
            serde_json::from_str(&crate::cowork::redact_json(&wrapped))
        {
            if let Some(value) = doc.remove(&unused.path) {
                unused.value = value;
            }
        }
    }
}

// ─── What the page saves ────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", tag = "action")]
pub enum ClaudeEnvChange {
    /// Use `value`, wherever the old one was.
    Set {
        name: String,
        value: String,
    },
    Remove {
        name: String,
    },
    /// Put the stored value in place of the file's that hides it.
    UseStored {
        name: String,
    },
    /// Keep what an earlier account left.
    Keep {
        name: String,
    },
}

impl ClaudeEnvChange {
    fn name(&self) -> &str {
        match self {
            Self::Set { name, .. }
            | Self::Remove { name }
            | Self::UseStored { name }
            | Self::Keep { name } => name,
        }
    }
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ClaudeSettingsSave {
    /// The file the page showed. The save is refused when sessions read
    /// another one by now.
    pub config_file: Option<String>,
    pub env: Vec<ClaudeEnvChange>,
    /// Merged into the file in use; `null` removes a key.
    pub config_json: Option<String>,
    /// [`ClaudeUnusedSetting::path`]s to bring over from the official file.
    pub take: Vec<String>,
    /// The ones not to list again.
    pub dismiss: Vec<String>,
    /// The agent's switch.
    pub enabled: Option<bool>,
    /// The model provider to bind; `null` unbinds it.
    #[serde(deserialize_with = "crate::acp::types::double_option")]
    pub model_provider_id: Option<Option<i32>>,
}

impl ClaudeSettingsSave {
    /// Carries changes made to what the page showed.
    fn edits_shown(&self) -> bool {
        !(self.env.is_empty()
            && self.config_json.is_none()
            && self.take.is_empty()
            && self.dismiss.is_empty())
    }
}

/// One change to the `env` of the file in use.
#[derive(Debug, Clone, PartialEq, Eq)]
enum FileEnvEdit {
    Set(String, String),
    Remove(String),
}

/// What a save changes in the file in use.
#[derive(Debug, Default, Clone)]
struct FileEdit {
    patch: Option<Value>,
    env: Vec<FileEnvEdit>,
    taken: Vec<(String, Value)>,
}

impl FileEdit {
    fn is_empty(&self) -> bool {
        self.patch.is_none() && self.env.is_empty() && self.taken.is_empty()
    }

    fn apply(&self, doc: &mut Doc) {
        if let Some(patch) = &self.patch {
            merge_into(doc, patch);
        }
        for edit in &self.env {
            edit_file_env(doc, edit);
        }
        for (path, value) in &self.taken {
            bring_over(doc, path, value);
        }
    }
}

/// A save, worked out against one state of the setup.
#[derive(Debug)]
struct SavePlan {
    env: Env,
    notes: Notes,
    file: FileEdit,
}

fn refused(key: &str, message: String) -> AppCommandError {
    AppCommandError::invalid_input(message)
        .with_i18n(format!("claudeSettings.{key}"), BTreeMap::new())
}

fn refused_for(key: &str, name: &str, message: String) -> AppCommandError {
    let params = BTreeMap::from([("name".to_string(), name.to_string())]);
    AppCommandError::invalid_input(message).with_i18n(format!("claudeSettings.{key}"), params)
}

fn bad_value(name: &str) -> AppCommandError {
    refused_for("badValue", name, format!("{name}: enter the real value"))
}

fn no_effect(name: &str) -> AppCommandError {
    refused_for(
        "noEffect",
        name,
        format!("{name} has no effect on relay sessions: ccr drops it"),
    )
}

fn plan_save(setup: &Setup, input: &ClaudeSettingsSave) -> Result<SavePlan, AppCommandError> {
    let mut plan = SavePlan {
        env: setup.env.clone(),
        notes: setup.notes.clone(),
        file: FileEdit::default(),
    };
    let relay = setup.files.relay;
    let official_env = setup.official.as_ref().map(doc_env).unwrap_or_default();
    for change in &input.env {
        let name = change.name();
        // One that is stored all the same can still be removed.
        if !is_env_name(name) && !matches!(change, ClaudeEnvChange::Remove { .. }) {
            return Err(refused_for(
                "badName",
                name,
                format!("{name:?} is not a name an environment variable can have"),
            ));
        }
        if setup.is_managed(name) {
            return Err(refused_for(
                "managed",
                name,
                format!("{name} is written by CoTeam: change it with the AI account"),
            ));
        }
        if relay && RELAY_DROPS.contains(&name) && !matches!(change, ClaudeEnvChange::Remove { .. })
        {
            return Err(no_effect(name));
        }
        if let Some(changed) = &mut plan.notes.waiting {
            changed.insert(name.to_string());
        }
        // CoTeam writes this name for other launches: the value is for relay
        // sessions only.
        let relay_only = relay && setup.names.only_earlier(name);
        let in_file = file_sets(&setup.in_use, name);
        match change {
            ClaudeEnvChange::Set { value, .. } => {
                if value.contains('\0') {
                    return Err(bad_value(name));
                }
                plan.env.insert(name.to_string(), value.clone());
                if in_file {
                    plan.file
                        .env
                        .push(FileEnvEdit::Set(name.to_string(), value.clone()));
                }
                if relay_only {
                    plan.notes.relay_only.insert(name.to_string(), true);
                }
            }
            ClaudeEnvChange::Remove { .. } => {
                plan.env.remove(name);
                plan.notes.relay_only.remove(name);
                if in_file {
                    plan.file.env.push(FileEnvEdit::Remove(name.to_string()));
                }
                // Still in the official file: not to be offered right back.
                if relay && official_env.contains_key(name) {
                    plan.notes.dismissed.insert(format!("env.{name}"));
                }
            }
            ClaudeEnvChange::UseStored { .. } => {
                let Some(stored) = plan.env.get(name).cloned() else {
                    return Err(refused_for(
                        "nothingStored",
                        name,
                        format!("{name} has no stored value to use"),
                    ));
                };
                if in_file {
                    plan.file
                        .env
                        .push(FileEnvEdit::Set(name.to_string(), stored));
                }
            }
            ClaudeEnvChange::Keep { .. } => {
                if let Some(kept) = plan.notes.relay_only.get_mut(name) {
                    *kept = true;
                }
            }
        }
    }
    let unused = setup.unused();
    for path in &input.take {
        let Some(found) = unused.iter().find(|unused| unused.path == *path) else {
            return Err(refused_for(
                "alreadyInUse",
                path,
                format!("{path} is no longer waiting to be brought over; reload the page"),
            ));
        };
        // The page does not offer it, but the file may have changed since.
        if found.problem.is_some() {
            return Err(refused_for(
                "brokenValue",
                path,
                format!("the value of {path} is not one Claude Code accepts"),
            ));
        }
        match (path.strip_prefix("env."), &found.value) {
            (Some(name), Value::String(value)) => {
                plan.env.insert(name.to_string(), value.clone());
            }
            _ => plan.file.taken.push((path.clone(), found.value.clone())),
        }
    }
    plan.notes.dismissed.extend(input.dismiss.iter().cloned());
    Ok(plan)
}

/// `name` is in the file, as `env` or as the address or key at its top.
fn file_sets(doc: &Doc, name: &str) -> bool {
    doc.get("env")
        .and_then(Value::as_object)
        .is_some_and(|env| env.contains_key(name))
        || root_keys(name).iter().any(|key| doc.contains_key(*key))
}

fn root_keys(name: &str) -> &'static [&'static str] {
    match name {
        "ANTHROPIC_BASE_URL" => &["apiBaseUrl", "api_base_url"],
        "ANTHROPIC_AUTH_TOKEN" => &["apiKey", "api_key"],
        _ => &[],
    }
}

fn edit_file_env(doc: &mut Doc, edit: &FileEnvEdit) {
    let (name, value) = match edit {
        FileEnvEdit::Set(name, value) => (name, Some(value)),
        FileEnvEdit::Remove(name) => (name, None),
    };
    for key in root_keys(name) {
        match value {
            Some(value) if doc.contains_key(*key) => {
                doc.insert(key.to_string(), Value::String(value.clone()));
            }
            Some(_) => {}
            None => {
                doc.remove(*key);
            }
        }
    }
    let Some(env) = doc.get_mut("env").and_then(Value::as_object_mut) else {
        return;
    };
    match value {
        Some(value) if env.contains_key(name) => {
            env.insert(name.clone(), Value::String(value.clone()));
        }
        Some(_) => {}
        None => {
            env.remove(name);
        }
    }
    if env.is_empty() {
        doc.remove("env");
    }
}

/// Puts an [`ClaudeUnusedSetting`] into the file in use.
fn bring_over(doc: &mut Doc, path: &str, value: &Value) {
    let Some(key) = path.strip_prefix("permissions.") else {
        doc.insert(path.to_string(), value.clone());
        return;
    };
    let permissions = doc
        .entry("permissions")
        .or_insert_with(|| Value::Object(Doc::new()));
    if !permissions.is_object() {
        *permissions = Value::Object(Doc::new());
    }
    let Some(permissions) = permissions.as_object_mut() else {
        return;
    };
    match (
        permissions.get_mut(key).and_then(Value::as_array_mut),
        value.as_array(),
    ) {
        (Some(ours), Some(rules)) => {
            for rule in rules {
                if !ours.contains(rule) {
                    ours.push(rule.clone());
                }
            }
        }
        _ => {
            permissions.insert(key.to_string(), value.clone());
        }
    }
}

/// The new text of the file in use after `edit`, and of the official file
/// after what that did to the keys `ccr` copies from there. Nothing is written
/// until both are there: a folder that cannot be written fails the save before
/// any of it is stored.
fn stage_in_use(
    files: &ClaudeFiles,
    edit: &mut impl FnMut(&mut Doc),
) -> Result<Vec<StagedSettings>, AppCommandError> {
    let path = files.in_use_or_refuse()?;
    let mut staged = Vec::new();
    if files.relay {
        if let Some(official) = files.official_apart() {
            let before = read_doc(path)
                .map_err(|why| unreadable(path, &why))?
                .unwrap_or_default();
            let mut after = before.clone();
            edit(&mut after);
            if RELAY_SHARES
                .iter()
                .any(|key| before.get(*key) != after.get(*key))
            {
                staged.extend(stage_settings(official, &mut |doc| {
                    share_with_official(doc, &before, &after)
                })?);
            }
        }
    }
    staged.extend(stage_settings(path, edit)?);
    Ok(staged)
}

/// The official file goes first: when the second write fails, saving again
/// still finds the difference. `false` when one changed in the meantime.
fn commit_all(staged: Vec<StagedSettings>) -> Result<bool, AppCommandError> {
    for file in staged {
        if !file.commit()? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn edit_in_use(files: &ClaudeFiles, mut edit: impl FnMut(&mut Doc)) -> Result<(), AppCommandError> {
    for _ in 0..SAVE_ATTEMPTS {
        if commit_all(stage_in_use(files, &mut edit)?)? {
            return Ok(());
        }
    }
    Err(kept_changing())
}

/// Puts the files `prepare` staged for `edit` in place, or makes the change
/// anew when `ccr` or a terminal wrote one of them just now.
fn put_in_place(
    files: &ClaudeFiles,
    staged: Vec<StagedSettings>,
    edit: &FileEdit,
) -> Result<(), AppCommandError> {
    if commit_all(staged)? {
        return Ok(());
    }
    edit_in_use(files, |doc| edit.apply(doc))
}

fn kept_changing() -> AppCommandError {
    AppCommandError::io_error(
        "Claude Code's settings kept changing while they were saved; try again",
    )
}

fn unreadable(path: &Path, why: &str) -> AppCommandError {
    AppCommandError::configuration_invalid(format!(
        "{} is not valid JSON; it was left unchanged",
        path.display()
    ))
    .with_detail(why.to_string())
}

/// The hooks of `event`, group by group, each with the matcher and options of
/// the group it is in.
fn hook_groups(doc: &Doc, event: &str) -> Vec<Vec<(Doc, Value)>> {
    doc.get("hooks")
        .and_then(|hooks| hooks.get(event))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_object)
        .map(|group| {
            let mut options = group.clone();
            let hooks = match options.remove("hooks") {
                Some(Value::Array(hooks)) => hooks,
                _ => Vec::new(),
            };
            hooks
                .into_iter()
                .map(|hook| (options.clone(), hook))
                .collect()
        })
        .collect()
}

fn hooks_of(doc: &Doc, event: &str) -> Vec<(Doc, Value)> {
    hook_groups(doc, event).into_iter().flatten().collect()
}

/// The hooks of `event` in the relay's file after `ccr` has copied the
/// official file's into it: those with a command the relay's file does not
/// have yet, whatever their matcher (`mergeHooks` of the launcher).
fn hooks_after_start(ours: &Doc, official: &Doc, event: &str) -> Vec<(Doc, Value)> {
    let mut all = hooks_of(ours, event);
    for group in hook_groups(official, event) {
        let known: BTreeSet<String> = all
            .iter()
            .filter_map(|(_, hook)| hook_command(hook).map(str::to_string))
            .collect();
        all.extend(group.into_iter().filter(|(_, hook)| {
            hook_command(hook).is_some_and(|command| !known.contains(command))
        }));
    }
    all
}

fn hook_command(hook: &Value) -> Option<&str> {
    hook.get("command").and_then(Value::as_str)
}

/// Makes the change `before` → `after` of the shared keys in the official
/// file. Hook by hook: a hook only the relay's file has stays out of the
/// official one, and one that is gone from the relay's file goes there too,
/// or `ccr` copies it back at its next start.
fn share_with_official(official: &mut Doc, before: &Doc, after: &Doc) {
    if before.get("statusLine") != after.get("statusLine") {
        match after.get("statusLine") {
            Some(line) => official.insert("statusLine".to_string(), line.clone()),
            None => official.remove("statusLine"),
        };
    }
    let events: BTreeSet<String> = [before, after]
        .into_iter()
        .filter_map(|doc| doc.get("hooks").and_then(Value::as_object))
        .flat_map(|hooks| hooks.keys().cloned())
        .collect();
    for event in events {
        let (was, is) = (hooks_of(before, &event), hooks_of(after, &event));
        if was == is {
            continue;
        }
        let mut theirs = hooks_of(official, &event);
        theirs.retain(|hook| {
            let gone = was.contains(hook) && !is.contains(hook);
            let command_gone = hook_command(&hook.1).is_some_and(|command| {
                let has = |hooks: &[(Doc, Value)]| {
                    hooks
                        .iter()
                        .any(|(_, hook)| hook_command(hook) == Some(command))
                };
                has(&was) && !has(&is)
            });
            !(gone || command_gone)
        });
        for hook in is.iter().filter(|hook| !was.contains(hook)) {
            let same_place = theirs.iter().position(|theirs| {
                theirs.0 == hook.0
                    && hook_command(&hook.1).is_some()
                    && hook_command(&theirs.1) == hook_command(&hook.1)
            });
            match same_place {
                Some(at) => theirs[at].1 = hook.1.clone(),
                None if theirs.contains(hook) => {}
                None => theirs.push(hook.clone()),
            }
        }
        set_hooks(official, &event, theirs);
    }
}

fn set_hooks(doc: &mut Doc, event: &str, hooks: Vec<(Doc, Value)>) {
    let mut groups: Vec<(Doc, Vec<Value>)> = Vec::new();
    for (options, hook) in hooks {
        match groups.last_mut() {
            Some((last, hooks)) if *last == options => hooks.push(hook),
            _ => groups.push((options, vec![hook])),
        }
    }
    let groups: Vec<Value> = groups
        .into_iter()
        .map(|(mut group, hooks)| {
            group.insert("hooks".to_string(), Value::Array(hooks));
            Value::Object(group)
        })
        .collect();
    let all = doc
        .entry("hooks")
        .or_insert_with(|| Value::Object(Doc::new()));
    if !all.is_object() {
        *all = Value::Object(Doc::new());
    }
    if let Some(all) = all.as_object_mut() {
        if groups.is_empty() {
            all.remove(event);
        } else {
            all.insert(event.to_string(), Value::Array(groups));
        }
        if all.is_empty() {
            doc.remove("hooks");
        }
    }
}

/// `config_json` of a save as an object to merge.
fn parse_patch(raw: &str) -> Result<Value, AppCommandError> {
    let patch: Value = serde_json::from_str(raw)
        .map_err(|e| AppCommandError::invalid_input(format!("invalid config_json: {e}")))?;
    if !patch.is_object() {
        return Err(AppCommandError::invalid_input(
            "invalid config_json: root must be a JSON object",
        ));
    }
    Ok(patch)
}

fn merge_into(doc: &mut Doc, patch: &Value) {
    let mut value = Value::Object(std::mem::take(doc));
    crate::commands::acp::merge_json_values(&mut value, patch);
    if let Value::Object(merged) = value {
        *doc = merged;
    }
}

/// Merges `patch` into the file sessions launched with `env` read: the write
/// side of the page's config box, for the old endpoints too.
pub(crate) fn save_config_patch(env: &AgentEnv, patch: &str) -> Result<(), AppCommandError> {
    let patch = parse_patch(patch)?;
    if patch.as_object().is_some_and(Map::is_empty) {
        return Ok(());
    }
    edit_in_use(&ClaudeFiles::for_env(env), |doc| merge_into(doc, &patch))
}

/// Merges a model provider's variables into the settings file of the launches
/// it is for. Never the relay's: Claude Code would apply the gateway's address
/// and key from there, past the launcher that drops them.
pub(crate) fn save_provider_patch(env: &AgentEnv, patch: &str) -> Result<(), AppCommandError> {
    let patch = parse_patch(patch)?;
    let files = ClaudeFiles::for_env(env);
    let path = provider_file(&files)?;
    update_settings(path, |doc| merge_into(doc, &patch)).map(|_| ())
}

/// The file a model provider's variables go into.
fn provider_file(files: &ClaudeFiles) -> Result<&Path, AppCommandError> {
    match files.official_apart().filter(|_| files.relay) {
        Some(official) => Ok(official),
        None => files.in_use_or_refuse(),
    }
}

/// The keys in the `env` of the file a provider's are about to go into.
pub(crate) fn keys_in_provider_file(env: &AgentEnv) -> Env {
    let files = ClaudeFiles::for_env(env);
    let mut found = doc_env(&doc_or_empty(provider_file(&files).ok()));
    let names = endpoint_names(AgentType::ClaudeCode).1;
    found.retain(|name, _| names.contains(&name.as_str()));
    found
}

/// Takes a provider's variables out of the file they were written into; one
/// that has another value by now stays.
pub(crate) fn drop_provider_values(env: &AgentEnv, theirs: &Env) -> Result<(), AppCommandError> {
    let files = ClaudeFiles::for_env(env);
    let path = provider_file(&files)?;
    if !take_out(&mut doc_or_empty(Some(path)), theirs) {
        return Ok(());
    }
    update_settings(path, |doc| {
        take_out(doc, theirs);
    })
    .map(|_| ())
}

/// `doc` without the variables that have the value they have in `theirs`;
/// whether there were any.
fn take_out(doc: &mut Doc, theirs: &Env) -> bool {
    let Some(env) = doc.get_mut("env").and_then(Value::as_object_mut) else {
        return false;
    };
    let before = env.len();
    env.retain(|name, value| {
        let theirs = theirs.get(name).map(|value| value.trim());
        theirs.is_none() || value.as_str().map(str::trim) != theirs
    });
    let found = env.len() < before;
    if found && env.is_empty() {
        doc.remove("env");
    }
    found
}

/// The address and keys a launch gets from the row, the file in use and the
/// bound provider, as pairs; what comes first wins, as in [`Setup::rows`].
fn endpoint_pairs(row: &Env, file: &Doc, provider: &Env) -> Vec<Pair> {
    let (from_file, from_root) = (doc_env(file), doc_root_account(file));
    // The launch leaves the user's keys out while a provider is bound.
    let row = if provider.is_empty() {
        row.clone()
    } else {
        Env::new()
    };
    let mut env = Env::new();
    for layer in [&from_file, provider, &from_root, &row] {
        for (name, value) in layer {
            env.entry(name.clone()).or_insert_with(|| value.clone());
        }
    }
    pairs_of(AgentType::ClaudeCode, &env)
}

/// Refuses a config box save from a page that showed another file than the one
/// it would be written to: the page was open while ccr was switched on or off,
/// or since before codeg wrote the relay's file at all (`shown` is `None`, and
/// what it holds is the official file's content).
pub(crate) async fn check_page_file(
    conn: &DatabaseConnection,
    shown: Option<&str>,
) -> Result<(), AppCommandError> {
    let env = agent_setting_service::load_agent_env(conn, AgentType::ClaudeCode).await;
    let files = ClaudeFiles::for_env(&env);
    refuse_other_file(&files, shown, files.relay)
}

fn refuse_other_file(
    files: &ClaudeFiles,
    shown: Option<&str>,
    required: bool,
) -> Result<(), AppCommandError> {
    let in_use = files
        .in_use
        .as_deref()
        .map(|path| path.display().to_string());
    if shown == in_use.as_deref() || shown.is_none() && !required {
        return Ok(());
    }
    Err(refused(
        "otherFile",
        format!(
            "Claude Code reads {} now, not the file this page shows: reload the page and save again",
            in_use.as_deref().unwrap_or("no settings file")
        ),
    ))
}

/// A save worked out against the setup as it is, with the new text of the
/// files already on disk beside them. Nothing is stored yet; dropped, it
/// leaves everything as it was.
struct Prepared {
    row: agent_setting::Model,
    setup: Setup,
    plan: SavePlan,
    staged: Vec<StagedSettings>,
}

/// Everything about a save that can be refused or fail for want of permission
/// or space.
async fn prepare(
    conn: &DatabaseConnection,
    notes: Notes,
    input: &ClaudeSettingsSave,
) -> Result<Prepared, AppCommandError> {
    let patch = input.config_json.as_deref().map(parse_patch).transpose()?;
    if patch
        .as_ref()
        .is_some_and(|patch| patch.get("env").is_some())
    {
        return Err(refused(
            "envInConfig",
            "environment variables are saved as rows, not in the config text".to_string(),
        ));
    }
    if crate::cowork::redact_enabled() {
        for change in &input.env {
            if let ClaudeEnvChange::Set { name, value } = change {
                if value == crate::cowork::REDACTED {
                    return Err(bad_value(name));
                }
            }
        }
    }
    ensure_row(conn).await?;
    let row = read_row(conn)
        .await?
        .ok_or_else(|| AppCommandError::io_error("Claude Code has no settings row"))?;
    let env = row_env(&row).ok_or_else(|| {
        AppCommandError::configuration_invalid("Claude Code's stored environment does not parse")
    })?;
    let names = crate::cowork::coteam_env_names(AgentType::ClaudeCode)?;
    let input = input.clone();
    let addresses = Addresses::load(conn)
        .await
        .map_err(crate::commands::provider_address::db_error)?;
    let provider = provider_env(conn, Some(&row)).await;
    // A binding brings its own address and key; they are not in place yet.
    let binds = matches!(input.model_provider_id, Some(Some(_)));
    blocking(move || {
        let setup = Setup::read(env, notes, names);
        if input.edits_shown() {
            refuse_other_file(&setup.files, input.config_file.as_deref(), true)?;
        }
        let mut plan = plan_save(&setup, &input)?;
        if setup.files.relay {
            let set = RELAY_DROPS_AT_TOP.into_iter().find(|key| {
                let value = patch.as_ref().and_then(|patch| patch.get(*key));
                value.is_some_and(|value| !value.is_null())
            });
            if let Some(key) = set {
                return Err(no_effect(key));
            }
        }
        plan.file.patch = patch;
        // The relay drops the address and the keys.
        if !setup.files.relay && !binds {
            let mut file = setup.in_use.clone();
            let unbound = Env::new();
            let next = match input.model_provider_id {
                Some(None) => {
                    // The unbind takes the provider's out before the rest.
                    take_out(&mut file, &provider);
                    &unbound
                }
                _ => &provider,
            };
            plan.file.apply(&mut file);
            addresses
                .check(
                    &endpoint_pairs(&setup.env, &setup.in_use, &provider),
                    &endpoint_pairs(&plan.env, &file, next),
                )
                .map_err(AppCommandError::invalid_input)?;
        }
        let staged = if plan.file.is_empty() {
            Vec::new()
        } else {
            stage_in_use(&setup.files, &mut |doc| plan.file.apply(doc))?
        };
        Ok(Prepared {
            row,
            setup,
            plan,
            staged,
        })
    })
    .await?
}

pub async fn claude_settings_save_core(
    db: &AppDatabase,
    input: ClaudeSettingsSave,
) -> Result<(), AppCommandError> {
    let conn = &db.conn;
    let _writing = WRITES.lock().await;
    let notes = settled_locked(conn).await?;
    for _ in 0..SAVE_ATTEMPTS {
        let Prepared {
            row,
            setup,
            plan,
            staged,
        } = prepare(conn, notes.clone(), &input).await?;
        let enabled = input.enabled.unwrap_or(row.enabled);
        if (plan.env != setup.env || enabled != row.enabled)
            && !write_row(conn, &row, &plan.env, enabled).await?
        {
            continue;
        }
        if plan.notes != setup.notes {
            write_notes(conn, &plan.notes).await?;
        }
        return blocking(move || put_in_place(&setup.files, staged, &plan.file)).await?;
    }
    Err(kept_changing())
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, AppCommandError> {
    tokio::task::spawn_blocking(work).await.map_err(|e| {
        AppCommandError::task_execution_failed("Claude settings").with_detail(e.to_string())
    })
}

/// What a save answers: the page as it is now, and how many running sessions
/// still use the settings from before.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeSettingsSaved {
    pub view: ClaudeSettingsView,
    pub stale_sessions: usize,
}

/// Binds or unbinds the model provider the way the old endpoint does, with the
/// row's own variables instead of the page's copy. Before the rest of the
/// save, once that is known to go through: a provider that cannot be bound
/// leaves everything as it was, and so does a save that is refused.
async fn bind_provider(
    db: &AppDatabase,
    provider: Option<i32>,
    input: &ClaudeSettingsSave,
    emitter: &crate::web::event_bridge::EventEmitter,
) -> Result<(), AppCommandError> {
    let notes = settled(&db.conn).await?;
    let Prepared { row, setup, .. } = prepare(&db.conn, notes, input).await?;
    let enabled = input.enabled.unwrap_or(row.enabled);
    let env = setup.env;
    crate::commands::acp::acp_update_agent_env_core(
        AgentType::ClaudeCode,
        enabled,
        env,
        provider,
        db,
        emitter,
    )
    .await?;
    Ok(())
}

pub(crate) async fn claude_settings_save_and_refresh(
    input: ClaudeSettingsSave,
    db: &AppDatabase,
    manager: &crate::acp::manager::ConnectionManager,
    data_dir: &Path,
    emitter: &crate::web::event_bridge::EventEmitter,
) -> Result<ClaudeSettingsSaved, AppCommandError> {
    let saved = async {
        if let Some(provider) = input.model_provider_id {
            bind_provider(db, provider, &input, emitter).await?;
        }
        claude_settings_save_core(db, input).await
    }
    .await;
    // After a failed save too: what it stored before it failed counts.
    crate::commands::acp::emit_acp_agents_updated(
        emitter,
        "config_updated",
        Some(AgentType::ClaudeCode),
    );
    let stale_sessions = crate::commands::acp::refresh_config_staleness(
        manager,
        db,
        data_dir,
        &[AgentType::ClaudeCode],
        crate::acp::types::ConfigStaleKind::AgentConfig,
    )
    .await;
    saved?;
    Ok(ClaudeSettingsSaved {
        view: claude_settings_view_core(db).await?,
        stale_sessions,
    })
}

// ─── "This session runs on older settings" ──────────────────────────────

/// The launch variables that make no difference to a relay session: what
/// `ccr` drops, the extra `/model` rows of a gateway the relay does not go
/// to, and what the file in use sets, which Claude Code applies over the
/// launch's own value ([`fingerprint_text`] has it). Sessions taken over from
/// a codeg that passed other values for these stay up to date.
pub(crate) fn launch_ignored(files: &ClaudeFiles) -> BTreeSet<String> {
    if !files.relay {
        return BTreeSet::new();
    }
    let in_file = doc_env(&doc_or_empty(files.in_use.as_deref())).into_keys();
    RELAY_DROPS
        .into_iter()
        .chain([crate::acp::claude_model_picker::LAUNCH_KEY])
        .map(str::to_string)
        .chain(in_file)
        .collect()
}

/// The content of the settings a session launched with `files` reads, as far
/// as it can make one differ from another. For the relay that is what the
/// file holds after `ccr` has copied the shared keys into it: the copying
/// itself, at every start, is not a change.
pub(crate) fn fingerprint_text(files: &ClaudeFiles) -> Option<String> {
    let path = files.in_use.as_deref()?;
    let doc = read_doc(path).ok().flatten();
    let official = files.official_apart().filter(|_| files.relay);
    let Some(official) = official else {
        return serde_json::to_string_pretty(&doc?).ok();
    };
    let official = read_doc(official).ok().flatten();
    if doc.is_none() && official.is_none() {
        return None;
    }
    let mut doc = doc.unwrap_or_default();
    let official = official.unwrap_or_default();
    let events: BTreeSet<&String> = [&doc, &official]
        .into_iter()
        .filter_map(|from| from.get("hooks").and_then(Value::as_object))
        .flat_map(|hooks| hooks.keys())
        .collect();
    let hooks: BTreeSet<String> = events
        .into_iter()
        .flat_map(|event| {
            hooks_after_start(&doc, &official, event)
                .into_iter()
                .map(move |(options, hook)| serde_json::json!([event, options, hook]).to_string())
        })
        .collect();
    if let Some(line) = official.get("statusLine") {
        doc.insert("statusLine".to_string(), line.clone());
    }
    doc.remove("hooks");
    for key in RELAY_DROPS_AT_TOP {
        doc.remove(key);
    }
    if let Some(env) = doc.get_mut("env").and_then(Value::as_object_mut) {
        env.retain(|name, _| !RELAY_DROPS.contains(&name.as_str()));
        if env.is_empty() {
            doc.remove("env");
        }
    }
    Some(serde_json::json!({ "settings": doc, "hooks": hooks }).to_string())
}

// ─── Desktop commands ───────────────────────────────────────────────────

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn claude_settings_view(
    db: tauri::State<'_, AppDatabase>,
) -> Result<ClaudeSettingsView, AppCommandError> {
    claude_settings_view_core(&db).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn claude_settings_save(
    save: ClaudeSettingsSave,
    manager: tauri::State<'_, crate::acp::manager::ConnectionManager>,
    db: tauri::State<'_, AppDatabase>,
    app: tauri::AppHandle,
) -> Result<ClaudeSettingsSaved, AppCommandError> {
    use tauri::Manager;
    let data_dir = app
        .path()
        .app_data_dir()
        .map(|p| crate::paths::resolve_effective_data_dir(&p))
        .unwrap_or_else(|_| PathBuf::from("."));
    let emitter = crate::web::event_bridge::EventEmitter::from_app(&app);
    claude_settings_save_and_refresh(save, &db, &manager, &data_dir, &emitter).await
}
