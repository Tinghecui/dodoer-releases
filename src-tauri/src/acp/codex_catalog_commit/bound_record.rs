//! Which provider table holds the key dodoer wrote for a binding, and which
//! key (by its sha256, never the bound key itself). A rebind onto another
//! table or with another key takes the earlier value out of the table it was
//! written to; an unbind takes it out and drops the record. A key the user
//! wrote — any value the record does not name — stays where it is.
//!
//! A binding onto the user's own table replaces where that table sends
//! requests and how it authenticates (its `base_url`, token, `env_key`,
//! OpenAI auth) — with a key or, for a provider with no remote model list,
//! without one. The record keeps what was there — a private file, like the
//! official login's copy — and the table gets the address and the
//! credentials back together once dodoer's binding leaves it. An address the
//! user changed meanwhile is theirs and stays; the old credentials, which
//! belong to the old address, are then not put back.

use serde::{Deserialize, Serialize};

use super::{bound_key, read_opt, sha256_hex, CatalogError, Target, TomlEdit, CODEG_PROVIDER};

pub(super) const RECORD: &str = "codeg-codex-bound-key.json";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Written {
    table: String,
    /// Empty for a binding with no key.
    #[serde(default)]
    key_sha256: String,
    /// The `base_url` dodoer left on a user's table (empty: none).
    #[serde(default)]
    base_url: String,
    #[serde(default, skip_serializing_if = "Prior::is_empty")]
    prior: Prior,
}

impl Written {
    fn same_key(&self, other: &Written) -> bool {
        self.table == other.table && self.key_sha256 == other.key_sha256
    }
}

/// A user table's authentication before a binding replaced it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
struct Prior {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bearer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    env_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    env_key_instructions: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    requires_openai_auth: Option<bool>,
}

impl Prior {
    fn is_empty(&self) -> bool {
        *self == Prior::default()
    }

    fn of(text: &str, table: &str) -> Prior {
        let Some(t) = text
            .parse::<toml::Table>()
            .ok()
            .and_then(|v| v.get("model_providers")?.get(table)?.as_table().cloned())
        else {
            return Prior::default();
        };
        let text = |k: &str| t.get(k).and_then(|v| v.as_str()).map(str::to_string);
        Prior {
            base_url: text("base_url"),
            bearer: text(bound_key::BEARER_KEY),
            env_key: text("env_key"),
            env_key_instructions: text("env_key_instructions"),
            requires_openai_auth: t.get("requires_openai_auth").and_then(|v| v.as_bool()),
        }
    }

    /// Put back on `table`, whose dodoer key was just taken out and whose
    /// address is still the one dodoer wrote: the address as it was, and the
    /// credentials that go with it. An authentication value the user has
    /// written there since stays.
    fn restore(&self, table: &mut dyn toml_edit::TableLike) {
        match &self.base_url {
            Some(url) => {
                table.insert("base_url", toml_edit::value(url.as_str()));
            }
            None => {
                table.remove("base_url");
            }
        }
        let mut put = |k: &str, v: toml_edit::Item| {
            if table.get(k).is_none() {
                table.insert(k, v);
            }
        };
        for (k, v) in [
            (bound_key::BEARER_KEY, &self.bearer),
            ("env_key", &self.env_key),
            ("env_key_instructions", &self.env_key_instructions),
        ] {
            if let Some(v) = v {
                put(k, toml_edit::value(v.as_str()));
            }
        }
        if let Some(v) = self.requires_openai_auth {
            put("requires_openai_auth", toml_edit::value(v));
        }
    }
}

/// Settle the composed config against the record: what this commit writes
/// replaces it, and the earlier value goes from its table if it is still
/// there unchanged. A commit that neither binds nor unbinds leaves it alone.
/// `pre` is config.toml before this commit's edits.
pub(super) fn settle(
    home: &std::path::Path,
    edits: &[TomlEdit],
    pre: &str,
    doc: &mut toml_edit::Document,
) -> Result<Vec<Target>, CatalogError> {
    let mut now: Option<Written> = None;
    let mut binds = false;
    for edit in edits {
        match edit {
            TomlEdit::ProviderEndpoint { api_key, .. } => {
                binds = true;
                // codeg's own table holds nothing of the user's: a binding
                // with no key leaves nothing there to record.
                let key = api_key.trim();
                let active = doc.get("model_provider").and_then(|v| v.as_str());
                now = active
                    .filter(|table| !key.is_empty() || *table != CODEG_PROVIDER)
                    .map(|table| Written {
                        table: table.to_string(),
                        key_sha256: key_sha(Some(key)),
                        base_url: String::new(),
                        prior: Prior::default(),
                    });
            }
            TomlEdit::OfficialProvider => binds = true,
            _ => {}
        }
    }
    if !binds {
        return Ok(Vec::new());
    }
    // A record that does not read stops the commit: taken as none, an
    // unbind would leave the key dodoer wrote in its table.
    let before = read_opt(&home.join(RECORD))?
        .map(|bytes| {
            serde_json::from_slice::<Written>(&bytes).map_err(|_| {
                super::err(
                    "invalid_config",
                    format!("invalid binding record {RECORD}; original files were kept"),
                )
            })
        })
        .transpose()?;
    if let Some(now) = now.as_mut().filter(|n| n.table != CODEG_PROVIDER) {
        // The table as it was before dodoer's binding: kept from the record
        // while that binding is still there, else read from the file.
        let pre_sha = key_sha(Prior::of(pre, &now.table).bearer.as_deref());
        now.prior = match before.as_ref() {
            Some(b) if b.table == now.table && pre_sha == b.key_sha256 => b.prior.clone(),
            _ => Prior::of(pre, &now.table),
        };
        now.base_url = table_of(doc, &now.table)
            .map(|t| base_url_of(&*t))
            .unwrap_or_default();
    }
    let same = |b: &Written| now.as_ref().is_some_and(|n| n.same_key(b));
    if let Some(before) = before.as_ref().filter(|b| !same(b)) {
        let leaves = now.as_ref().is_none_or(|n| n.table != before.table);
        if let Some(table) = table_of(doc, &before.table) {
            let token = table.get(bound_key::BEARER_KEY).and_then(|v| v.as_str());
            // A binding with no key is still in place while the table has no
            // token; with a key, while it holds that key.
            let ours = match before.key_sha256.is_empty() {
                true => token.is_none(),
                false => token.is_some_and(|v| key_sha(Some(v)) == before.key_sha256),
            };
            if ours {
                table.remove(bound_key::BEARER_KEY);
                let user_table = before.table != CODEG_PROVIDER;
                if leaves && user_table && base_url_of(&*table) == before.base_url {
                    before.prior.restore(table);
                }
            }
        }
        if now.is_none() {
            super::prune_inactive_codeg_provider(doc);
        }
    }
    Ok(match now {
        Some(written) => {
            let bytes = serde_json::to_vec_pretty(&written)
                .map_err(|e| super::io_err("serialize the binding record", e))?;
            vec![Target {
                private: true,
                ..Target::write(RECORD, bytes)
            }]
        }
        None if before.is_some() => vec![Target::delete(RECORD)],
        None => Vec::new(),
    })
}

/// sha256 of a trimmed key; empty for no key.
fn key_sha(key: Option<&str>) -> String {
    key.map(str::trim)
        .filter(|k| !k.is_empty())
        .map(|k| sha256_hex(k.as_bytes()))
        .unwrap_or_default()
}

fn table_of<'a>(
    doc: &'a mut toml_edit::Document,
    name: &str,
) -> Option<&'a mut dyn toml_edit::TableLike> {
    doc.get_mut("model_providers")
        .and_then(|p| p.as_table_like_mut())
        .and_then(|p| p.get_mut(name))
        .and_then(|t| t.as_table_like_mut())
}

fn base_url_of(table: &dyn toml_edit::TableLike) -> String {
    table
        .get("base_url")
        .and_then(|v| v.as_str())
        .map(|v| v.trim().to_string())
        .unwrap_or_default()
}
