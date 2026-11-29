//! Keep a private recovery copy without taking the live login away from Codex.

use super::{bound_key, read_opt, AuthInput, CatalogError, Target, TomlEdit};
use std::path::Path;

pub(super) const BACKUP: &str = "codeg-codex-official-auth.json";

/// A ChatGPT sign-in: tokens with an access token, and `auth_mode` either
/// `chatgpt` or absent (the older format codex still reads).
fn is_official(text: &str) -> bool {
    bound_key::parse_object(text).is_ok_and(|v| {
        matches!(
            v.get("auth_mode").map(|m| m.as_str()),
            None | Some(Some("chatgpt"))
        ) && v
            .get("tokens")
            .and_then(|v| v.get("access_token"))
            .and_then(|v| v.as_str())
            .is_some_and(|v| !v.is_empty())
    })
}

pub(super) fn targets(
    home: &Path,
    auth: &AuthInput,
    edits: &[TomlEdit],
    (original, config): (&str, &str),
    output: &mut String,
) -> Result<Vec<Target>, CatalogError> {
    let private = |name: &str, text: &str| Target {
        private: true,
        ..Target::write(name, text.as_bytes().to_vec())
    };
    if let AuthInput::SetKey { key, .. } = auth {
        // Under an earlier build's binding, a stored provider's key there is
        // one that binding wrote; any other value is kept.
        let mut bound = vec![key.as_str()];
        if bound_key::legacy_layout(config) {
            for edit in edits {
                if let TomlEdit::KnownKeys(keys) = edit {
                    bound.extend(keys.iter().map(String::as_str));
                }
            }
        }
        *output = bound_key::without_key(output, &bound)?;
        if !is_official(original) {
            return Ok(Vec::new());
        }
        // The live login on disk, never an older backup or the panel's copy.
        let login = bound_key::without_key(original, &bound)?;
        return Ok(vec![private(BACKUP, &login)]);
    }
    if !edits
        .iter()
        .any(|edit| matches!(edit, TomlEdit::OfficialProvider))
    {
        return Ok(Vec::new());
    }
    bound_key::strict_auth(home)?;
    for edit in edits {
        if let TomlEdit::ForgetKey(key) = edit {
            *output = bound_key::without_key(output, &[key])?;
        }
    }
    let Some(backup) = read_opt(&home.join(BACKUP))? else {
        return Ok(Vec::new());
    };
    // A damaged copy is reported and kept, even when the live login needs
    // none of it: the user decides what to do with it. Bytes that are not
    // UTF-8 are damage too, though a lossy read would still parse.
    let backup = String::from_utf8(backup).unwrap_or_default();
    if !is_official(&backup) {
        return Err(super::err(
            "invalid_config",
            "invalid official Codex login backup; original files were kept",
        ));
    }
    let mut targets = Vec::new();
    // A login refreshed or replaced outside dodoer always wins over the copy.
    if !is_official(output) {
        if !output.is_empty() {
            bound_key::parse_object(output)?;
            if super::auth_api_key(output).is_some() {
                targets.push(Target::delete(BACKUP));
                return Ok(targets);
            }
        }
        *output = backup;
    }
    targets.push(Target::delete(BACKUP));
    Ok(targets)
}

/// The panel's auth.json text, keeping a live sign-in it does not carry or
/// carries an older copy of. A subscription draft loaded before the sign-in
/// came back (restored on unbind, or a login since) has `auth_mode =
/// "chatgpt"` and no tokens; a draft loaded before codex refreshed the tokens
/// has an older `last_refresh`. Saving either must not lose the live login.
pub(super) fn keep_login(text: &str, disk: &str) -> Result<String, CatalogError> {
    let mut value = bound_key::parse_object(text)?;
    if !is_official(disk) {
        return Ok(text.to_string());
    }
    let live = bound_key::parse_object(disk)?;
    // As points in time: `…:00.500Z` is later than `…:00Z`, though it sorts
    // before it as text. A date that does not parse counts as undated.
    let refreshed = |v: &serde_json::Value| {
        v.get("last_refresh")
            .and_then(|r| r.as_str())
            .and_then(|r| chrono::DateTime::parse_from_rfc3339(r).ok())
    };
    let stale = if is_official(text) {
        // Both dated, and disk's is later; an undated login is taken as sent.
        matches!((refreshed(&live), refreshed(&value)), (Some(l), Some(t)) if l > t)
    } else {
        value.get("auth_mode").and_then(|v| v.as_str()) == Some("chatgpt")
    };
    if !stale {
        return Ok(text.to_string());
    }
    for field in ["tokens", "last_refresh"] {
        if let Some(v) = live.get(field) {
            value[field] = v.clone();
        }
    }
    serde_json::to_string_pretty(&value).map_err(|e| super::io_err("serialize auth.json", e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::codex_catalog_commit::tests::{Env, CHATGPT_AUTH};

    #[test]
    fn damaged_live_login_is_not_overwritten_by_the_recovery_copy() {
        let env = Env::new();
        env.write(BACKUP, CHATGPT_AUTH);
        let mut text = "{damaged".to_string();
        let error = targets(
            &env.home(),
            &AuthInput::Keep,
            &[TomlEdit::OfficialProvider],
            ("{damaged", ""),
            &mut text,
        )
        .unwrap_err();
        assert_eq!(error.code, "invalid_config");
        assert_eq!(text, "{damaged");
        assert_eq!(env.read(BACKUP).as_deref(), Some(CHATGPT_AUTH));
    }
}
