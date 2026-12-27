//! Where a bound provider's key goes in codex's files.
//!
//! Codex sends a provider table's `experimental_bearer_token` as its bearer
//! token. With `requires_openai_auth = true` it takes the credential from
//! auth.json's sign-in instead: for a ChatGPT sign-in that is the login's
//! access token (and account id) going to the third party, while auth.json's
//! `OPENAI_API_KEY` is never read (codex 0.165 and 0.166, #619). So a bound
//! key lives on the provider's table in config.toml, codeg's table no longer
//! asks for OpenAI auth, and auth.json — the user's official sign-in — is
//! left as it is, apart from dropping the copy of the bound key earlier codeg
//! builds wrote there. Switching back to the subscription removes codeg's
//! table, and the key with it.

use serde_json::Value;

use super::{err, CatalogError};

/// The provider-table key codex sends as the bearer token.
pub const BEARER_KEY: &str = "experimental_bearer_token";

/// The bound key on the active provider's table. Codeg's own table holds
/// only what codeg wrote. A named provider follows the same authentication
/// rules: no stale token or fallback to the official login after a rebind,
/// and no `env_key` — codex would take that variable's key, an old one, to
/// the new endpoint. The binding record keeps what a user's table had, for
/// the unbind to put back.
pub(super) fn apply(table: &mut dyn toml_edit::TableLike, key: &str) {
    let key = key.trim();
    if !key.is_empty() {
        table.insert(BEARER_KEY, toml_edit::value(key));
    } else {
        table.remove(BEARER_KEY);
    }
    // With no key too: the table's address is the bound provider's now.
    table.remove("env_key");
    table.remove("env_key_instructions");
    if table
        .get("requires_openai_auth")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        table.remove("requires_openai_auth");
    }
}

/// An interrupted unbind put back: the user's table the binding was on is
/// active again, when it is still there and no provider is active.
pub(super) fn reactivate(doc: &mut toml_edit::Document, table: &str) {
    let exists = doc
        .get("model_providers")
        .and_then(|p| p.get(table))
        .is_some_and(|t| t.is_table_like());
    let active = doc
        .get("model_provider")
        .and_then(|v| v.as_str())
        .is_some_and(|v| !v.trim().is_empty());
    if exists && !active {
        doc["model_provider"] = toml_edit::value(table);
    }
}

/// A panel save with no provider bound: drop the keys its draft only
/// carried over ([`drop_stale`]).
pub(super) fn panel_save(doc: &mut toml_edit::Document, input: &super::TomlInput, disk: &str) {
    if input
        .edits
        .iter()
        .any(|e| matches!(e, super::TomlEdit::ProviderEndpoint { .. }))
    {
        return;
    }
    if input.base.is_some() {
        if let Some(baseline) = input.baseline.as_deref() {
            follow_disk(doc, baseline, disk);
        }
        drop_stale(doc, input.baseline.as_deref(), disk);
    }
}

/// Where a table sends requests and how it signs them.
const ENDPOINT_KEYS: [&str; 5] = [
    "base_url",
    BEARER_KEY,
    "env_key",
    "env_key_instructions",
    "requires_openai_auth",
];

/// A table that is still on disk: what the draft has as it was loaded, and
/// disk has otherwise by now, is taken from disk. An unbind put the user's
/// address and credentials back there; the draft, loaded while bound, must
/// not take them away again.
fn follow_disk(doc: &mut toml_edit::Document, baseline: &str, disk: &str) {
    let tables = |text: &str| -> Option<toml::Table> {
        let text = text.parse::<toml::Table>().ok()?;
        text.get("model_providers")?.as_table().cloned()
    };
    let (Some(loaded), Some(on_disk)) = (tables(baseline), tables(disk)) else {
        return;
    };
    let Some(providers) = doc
        .get_mut("model_providers")
        .and_then(|p| p.as_table_like_mut())
    else {
        return;
    };
    for (name, table) in providers.iter_mut() {
        let (Some(loaded), Some(on_disk), Some(table)) = (
            loaded.get(name.get()),
            on_disk.get(name.get()),
            table.as_table_like_mut(),
        ) else {
            continue;
        };
        for key in ENDPOINT_KEYS {
            let (was, now) = (loaded.get(key), on_disk.get(key));
            let mine = table.get(key);
            let untouched = match (was, mine) {
                (None, None) => true,
                (Some(toml::Value::Boolean(was)), Some(mine)) => mine.as_bool() == Some(*was),
                (Some(toml::Value::String(was)), Some(mine)) => mine.as_str() == Some(was.as_str()),
                _ => false,
            };
            if !untouched || was == now {
                continue;
            }
            match now {
                Some(toml::Value::Boolean(now)) => {
                    table.insert(key, toml_edit::value(*now));
                }
                Some(toml::Value::String(now)) => {
                    table.insert(key, toml_edit::value(now.as_str()));
                }
                None => {
                    table.remove(key);
                }
                Some(_) => {}
            }
        }
    }
}

/// A table loses a key the draft only carried over from when it was loaded
/// (the baseline has it) once disk no longer has it: an unbind took it out,
/// and a stale draft must not send it to a new endpoint. A key the user typed
/// or changed in this draft stays. A save with no baseline cannot tell the
/// two apart — the provider the key came from may since be deleted or have
/// another key — so a table keeps disk's credential state: no key where disk
/// has none.
fn drop_stale(doc: &mut toml_edit::Document, baseline: Option<&str>, disk: &str) {
    let token_in = |text: Option<&str>, name: &str| -> Option<String> {
        let table = text?.parse::<toml::Table>().ok()?;
        table
            .get("model_providers")?
            .get(name)?
            .get(BEARER_KEY)?
            .as_str()
            .map(str::to_string)
    };
    let Some(providers) = doc
        .get_mut("model_providers")
        .and_then(|p| p.as_table_like_mut())
    else {
        return;
    };
    for (name, table) in providers.iter_mut() {
        let name = name.get().to_string();
        let Some(table) = table.as_table_like_mut() else {
            continue;
        };
        let Some(token) = table
            .get(BEARER_KEY)
            .and_then(|v| v.as_str())
            .map(str::to_string)
        else {
            continue;
        };
        let carried_over = match baseline {
            Some(_) => token_in(baseline, &name).as_deref() == Some(token.as_str()),
            None => true,
        } && token_in(Some(disk), &name).as_deref() != Some(token.as_str());
        if carried_over {
            table.remove(BEARER_KEY);
        }
    }
}

/// Whether any provider table, active or not, holds a key.
pub(super) fn holds_key(toml_text: &str) -> bool {
    let Ok(value) = toml_text.parse::<toml::Table>() else {
        return false;
    };
    value
        .get("model_providers")
        .and_then(|p| p.as_table())
        .is_some_and(|providers| {
            providers.values().any(|t| {
                t.get(BEARER_KEY)
                    .and_then(|v| v.as_str())
                    .is_some_and(|v| !v.trim().is_empty())
            })
        })
}

/// Whether any provider table in `toml_text` holds `key`: a key a draft
/// carried over from the text it was loaded from, not one typed into it.
pub fn holds_this_key(toml_text: &str, key: &str) -> bool {
    let Ok(value) = toml_text.parse::<toml::Table>() else {
        return false;
    };
    value
        .get("model_providers")
        .and_then(|p| p.as_table())
        .is_some_and(|providers| {
            providers.values().any(|t| {
                t.get(BEARER_KEY)
                    .and_then(|v| v.as_str())
                    .is_some_and(|v| !key.trim().is_empty() && v.trim() == key.trim())
            })
        })
}

/// The active provider's bearer token.
pub fn bearer_token(toml_text: &str) -> Option<String> {
    let value = toml_text.parse::<toml::Table>().ok()?;
    let active = value.get("model_provider")?.as_str()?.trim().to_string();
    value
        .get("model_providers")?
        .get(&active)?
        .get(BEARER_KEY)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// The key codex sends to the active provider, and so the one its model
/// list is fetched with: the bearer token, else auth.json's
/// `OPENAI_API_KEY` (a key the Codex panel wrote there).
pub fn provider_key(toml_text: &str, auth_text: &str) -> Option<String> {
    bearer_token(toml_text).or_else(|| super::auth_api_key(auth_text))
}

pub fn compose_published_auth(
    input: &super::AuthInput,
    published: &super::Published,
) -> Result<String, CatalogError> {
    if matches!(input, super::AuthInput::SetKey { .. }) {
        strict_auth(&published.home)?;
        if published.auth_json.as_deref() == Some("") {
            return Err(err(
                "invalid_config",
                "invalid codex auth.json: empty file; original file was kept",
            ));
        }
    }
    super::compose_auth(input, published.auth_text())
}

/// auth.json is valid UTF-8 before a bind or unbind rewrites it. The text it
/// is read into replaces bad bytes, and writing that back would change the
/// original file the user has to repair.
pub(super) fn strict_auth(home: &std::path::Path) -> Result<(), CatalogError> {
    match std::fs::read(home.join(super::AUTH_REL)) {
        Ok(bytes) if std::str::from_utf8(&bytes).is_err() => Err(err(
            "invalid_config",
            "invalid codex auth.json: not UTF-8; original file was kept",
        )),
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            Err(super::io_err("read auth.json", e))
        }
        _ => Ok(()),
    }
}

/// Whether config.toml is laid out the way earlier builds bound a provider:
/// codeg's table active, asking for OpenAI auth, with no bearer token. The
/// binding's key then sat in auth.json's `OPENAI_API_KEY` — still there if no
/// one replaced it, which only a stored provider's key can show.
pub(super) fn legacy_layout(toml_text: &str) -> bool {
    let Ok(value) = toml_text.parse::<toml::Table>() else {
        return false;
    };
    value.get("model_provider").and_then(|v| v.as_str()) == Some(super::CODEG_PROVIDER)
        && value
            .get("model_providers")
            .and_then(|p| p.get(super::CODEG_PROVIDER))
            .is_some_and(|t| {
                t.get("requires_openai_auth").and_then(|v| v.as_bool()) == Some(true)
                    && t.get(BEARER_KEY).is_none()
            })
}

/// auth.json without a bound key in `OPENAI_API_KEY`: any of `keys`. A value
/// that is none of them is the user's and stays.
pub(super) fn without_key(text: &str, keys: &[&str]) -> Result<String, CatalogError> {
    if text.trim().is_empty() {
        return Ok(text.to_string());
    }
    let mut value = parse_object(text)?;
    let stale = value
        .get("OPENAI_API_KEY")
        .and_then(Value::as_str)
        .is_some_and(|v| keys.iter().any(|k| !k.trim().is_empty() && v == k.trim()));
    if !stale {
        return Ok(text.to_string());
    }
    value["OPENAI_API_KEY"] = Value::Null;
    serde_json::to_string_pretty(&value).map_err(|e| super::io_err("serialize auth.json", e))
}

/// auth.json for a bound provider: the panel's text (`base`) or disk, with
/// only a copy of the bound key in `OPENAI_API_KEY` cleared. Text the panel
/// sent and any existing file must be JSON objects. Refuse a damaged file
/// before publishing any change so the user can repair it without data loss.
/// A sign-in on disk newer than the panel's stays.
pub(super) fn compose_auth(
    base: Option<&str>,
    key: &str,
    disk: &str,
) -> Result<String, CatalogError> {
    if !disk.is_empty() {
        parse_object(disk)?;
    }
    let source = match base.filter(|b| !b.trim().is_empty()) {
        Some(text) => super::official_auth::keep_login(text, disk)?,
        None => disk.to_string(),
    };
    without_key(&source, &[key])
}

/// auth.json text as a JSON object, or the error the user sees.
pub(super) fn parse_object(text: &str) -> Result<Value, CatalogError> {
    let parsed: Value = serde_json::from_str(text)
        .map_err(|e| err("invalid_config", format!("invalid codex auth.json: {e}")))?;
    if !parsed.is_object() {
        return Err(err(
            "invalid_config",
            "invalid codex auth.json: root must be a JSON object",
        ));
    }
    Ok(parsed)
}

/// A file that holds a key readable by its owner only (`yes`), like
/// auth.json: config.toml holding a bound key must not stay world-readable.
pub(super) fn owner_only(path: &std::path::Path, yes: bool) -> std::io::Result<()> {
    #[cfg(unix)]
    if yes {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(path)?.permissions().mode();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode & 0o700))?;
    }
    #[cfg(not(unix))]
    let _ = (path, yes);
    Ok(())
}
