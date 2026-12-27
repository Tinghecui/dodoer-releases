//! What belongs to a model provider and what is the user's own.
//!
//! A provider's address is stored only with a key of that provider's: any
//! other key would be sent to it. The settings page takes the address out of
//! its fields when a provider is unbound; the save commands refuse the pair
//! as well ([`Addresses::check`]), whatever page it came from.
//!
//! A binding writes the provider's address and models over the user's. What
//! was there before is kept for the page to put back ([`OwnEndpoint`]) —
//! without the key, which is a secret and has places of its own.

use std::collections::BTreeMap;

use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};
use url::Url;

use crate::acp::error::AcpError;
use crate::commands::acp::agent_env_keys;
use crate::db::error::DbError;
use crate::db::service::{app_metadata_service, model_provider_service};
use crate::models::AgentType;

type Env = BTreeMap<String, String>;

/// The model makers' own services. Anyone's key is for them: a provider that
/// is just a saved key for one of these does not make its address private.
const PUBLIC_HOSTS: [&str; 3] = [
    "api.anthropic.com",
    "api.openai.com",
    "generativelanguage.googleapis.com",
];

/// An address, and a key a request to it would carry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Pair {
    address: String,
    key: String,
}

impl Pair {
    /// `None` when either is missing: nothing is sent anywhere then.
    pub(crate) fn new(address: Option<&str>, key: Option<&str>) -> Option<Self> {
        let text = |value: Option<&str>| {
            let value = value?.trim();
            (!value.is_empty()).then(|| value.to_string())
        };
        Some(Self {
            address: normalized(&text(address)?),
            key: text(key)?,
        })
    }
}

/// The variables an agent takes its address from, and its key.
pub(crate) fn endpoint_names(agent_type: AgentType) -> (Vec<&'static str>, Vec<&'static str>) {
    let (address, key, _) = agent_env_keys(agent_type);
    match agent_type {
        AgentType::ClaudeCode => (vec![address], vec![key, "ANTHROPIC_API_KEY"]),
        AgentType::Gemini => (
            vec![address, "GEMINI_BASE_URL"],
            vec![key, "GOOGLE_GEMINI_API_KEY"],
        ),
        _ => (vec![address], vec![key]),
    }
}

/// Every address in `env` with every key in it.
pub(crate) fn pairs_of(agent_type: AgentType, env: &Env) -> Vec<Pair> {
    let (addresses, keys) = endpoint_names(agent_type);
    let value = |name: &str| env.get(name).map(String::as_str);
    addresses
        .iter()
        .flat_map(|address| {
            keys.iter()
                .filter_map(|key| Pair::new(value(address), value(key)))
        })
        .collect()
}

/// One spelling per address: the host in lower case, no default port, no `/`
/// at the end, no user, no fragment. Text that is no URL is compared as it is.
fn normalized(address: &str) -> String {
    let trimmed = address.trim().trim_end_matches('/');
    let Ok(url) = Url::parse(trimmed) else {
        return trimmed.to_lowercase();
    };
    let Some(host) = url.host_str() else {
        return trimmed.to_lowercase();
    };
    let port = url.port_or_known_default().unwrap_or_default();
    let path = url.path().trim_end_matches('/');
    let query = url.query().map(|q| format!("?{q}")).unwrap_or_default();
    format!("{}:{port}{path}{query}", host.trim_end_matches('.'))
}

fn is_public(address: &str) -> bool {
    Url::parse(address.trim())
        .ok()
        .and_then(|url| url.host_str().map(str::to_string))
        .is_some_and(|host| PUBLIC_HOSTS.contains(&host.trim_end_matches('.')))
}

struct Provider {
    name: String,
    address: String,
    key: String,
}

/// The saved model providers, by address.
pub(crate) struct Addresses {
    providers: Vec<Provider>,
    /// Every provider's, those at a public address too.
    keys: Vec<String>,
}

impl Addresses {
    pub(crate) async fn load(conn: &DatabaseConnection) -> Result<Self, DbError> {
        let rows = model_provider_service::list_all(conn).await?;
        let keys = rows
            .iter()
            .map(|row| row.api_key.trim().to_string())
            .collect();
        let providers = rows
            .into_iter()
            .filter(|row| !row.api_url.trim().is_empty() && !is_public(&row.api_url))
            .map(|row| Provider {
                name: row.name,
                address: normalized(&row.api_url),
                key: row.api_key.trim().to_string(),
            })
            .collect();
        Ok(Self { providers, keys })
    }

    /// Whether `address` is a provider's.
    pub(crate) fn has(&self, address: &str) -> bool {
        let address = normalized(address);
        self.providers.iter().any(|one| one.address == address)
    }

    /// Whether `key` is a provider's.
    pub(crate) fn holds_key(&self, key: &str) -> bool {
        self.keys.iter().any(|one| one == key.trim())
    }

    /// The provider whose address `pair` names while its key is none of the
    /// ones saved for that address.
    fn other_key(&self, pair: &Pair) -> Option<&str> {
        let mut at = self
            .providers
            .iter()
            .filter(|one| one.address == pair.address);
        let first = at.next()?;
        let known = first.key == pair.key || at.any(|one| one.key == pair.key);
        (!known).then_some(first.name.as_str())
    }

    /// Refuses `after` when it would store a provider's address with a key
    /// that is not that provider's. A pair that is stored already (`before`)
    /// does not hold up a save of something else.
    pub(crate) fn check(&self, before: &[Pair], after: &[Pair]) -> Result<(), String> {
        let refused = after
            .iter()
            .filter(|pair| !before.contains(pair))
            .find_map(|pair| self.other_key(pair));
        match refused {
            None => Ok(()),
            Some(name) => Err(refusal(name)),
        }
    }
}

/// `src/lib/app-error.ts` (`ownKeyRefusal`) reads the first sentence to say it
/// in the page's language; an older page shows it as it is.
fn refusal(provider: &str) -> String {
    format!(
        "Not saved: this address belongs to the model provider \"{provider}\", but the API key \
         is not that provider's. Saved together, the key would be sent to that provider. Use \
         your own address or leave it empty, or select the provider again. If this page has \
         been open for a while, reload it first."
    )
}

pub(crate) fn db_error(e: DbError) -> AcpError {
    AcpError::protocol(e.to_string())
}

/// The address and models an agent had before a model provider was bound.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OwnEndpoint {
    /// By variable name: the address and the models, the ones that were set.
    #[serde(default)]
    pub env: Env,
    /// Codex: the provider table config.toml had in use.
    #[serde(default)]
    pub codex_provider: Option<String>,
    /// Codex: the panel's own model list.
    #[serde(default)]
    pub codex_model_catalog: Option<String>,
}

fn own_key(agent_type: AgentType) -> String {
    let id = serde_json::to_string(&agent_type).unwrap_or_default();
    format!("cowork_own_endpoint:{}", id.trim_matches('"'))
}

/// Kept while an agent goes from no provider to one. A change from one
/// provider to another keeps what is there: that is still the user's.
pub(crate) async fn keep_own(
    conn: &DatabaseConnection,
    agent_type: AgentType,
    own: &OwnEndpoint,
) -> Result<(), DbError> {
    let text = serde_json::to_string(own).unwrap_or_default();
    app_metadata_service::upsert_value(conn, &own_key(agent_type), &text).await
}

/// What [`keep_own`] kept, less an address that is a provider's by now.
pub(crate) async fn own_endpoint(
    conn: &DatabaseConnection,
    agent_type: AgentType,
) -> Option<OwnEndpoint> {
    let text = app_metadata_service::get_value(conn, &own_key(agent_type))
        .await
        .ok()??;
    let mut own: OwnEndpoint = serde_json::from_str(&text).ok()?;
    let addresses = Addresses::load(conn).await.ok()?;
    for name in endpoint_names(agent_type).0 {
        if own.env.get(name).is_some_and(|url| addresses.has(url)) {
            own.env.remove(name);
        }
    }
    Some(own)
}

#[cfg(test)]
mod tests;
