//! Cowork fork: every conversation keeps its own model and mode, and the last
//! pick an agent confirmed is the default for new conversations.
//!
//! Upstream keeps ONE set of preferred selector values per agent type, in each
//! browser's localStorage, and replays it on every connect — the resume of an
//! existing session included. Switching session A to Fable therefore switched
//! session B to Fable the next time B reconnected, and the web client and the
//! desktop app each had their own idea of the default. Here the server decides
//! what a connect applies:
//!
//! - resuming a session a conversation owns applies that conversation's own
//!   values (what its agent last reported), and nothing when none were recorded
//!   yet: the agent's own default is then the truth, not another conversation's
//!   pick;
//! - a brand-new session applies the server-side default for the agent type,
//!   with what the client sent filling the ids the server has no default for.
//!
//! A model the settings name (`claude_named_model`) comes before one nobody
//! picked, so each record says whether its model was a pick: see
//! [`Stored`]. The connection puts the named one in effect; here the value that
//! would take the session off it is left out.
//!
//! Both live in `app_metadata` (key → JSON): no migration, and nothing added to
//! the upstream `conversation` table to conflict with. So do the model switches
//! a conversation's timeline shows ([`record_model_switch`]).

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use sea_orm::{ColumnTrait, DatabaseConnection, EntityTrait, QueryFilter, QueryOrder};
use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;

use crate::acp::claude_named_model::{self, NamedModel};
use crate::acp::connection::SetterOutcome;
use crate::acp::error::AcpError;
use crate::acp::manager::ConnectionManager;
use crate::acp::model_switch;
use crate::acp::session_state::SessionState;
use crate::acp::types::{
    ModelSwitchInfo, ModelSwitchPhase, SessionConfigKindInfo, SessionConfigOptionInfo,
};
use crate::db::entities::conversation;
use crate::db::error::DbError;
use crate::db::service::app_metadata_service;
use crate::models::agent::AgentType;

/// The selector values a session runs with: the legacy mode channel and the
/// config options by id — what a connect hands the preference replay.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionPrefs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode_id: Option<String>,
    #[serde(default)]
    pub config_values: BTreeMap<String, String>,
}

impl SessionPrefs {
    fn is_empty(&self) -> bool {
        self.mode_id.is_none() && self.config_values.is_empty()
    }
}

/// [`SessionPrefs`] as `app_metadata` keeps them.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Stored {
    #[serde(flatten)]
    prefs: SessionPrefs,
    /// Of a conversation: whether the user picked its model, or it is just the
    /// one the session ran. `None` in a record an earlier build made
    /// ([`was_picked`] then goes by what else there is).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    model_picked: Option<bool>,
    /// Of a default: the model the project named where this one was picked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    picked_over: Option<String>,
}

impl Stored {
    /// Whether this default is a pick for a launch the settings name `named`
    /// for. A project's model is weighed against one picked there only.
    fn counts_over(&self, named: &NamedModel) -> bool {
        !named.by_project || self.picked_over.as_deref() == Some(named.model.as_str())
    }
}

/// The config id of the model selector.
const MODEL_ID: &str = "model";

/// What a build that kept no [`Stored::model_picked`] recorded for a model
/// nobody picked: the row the agent recommends.
const RECOMMENDED: [&str; 2] = ["opus", "default"];

const CONVERSATION_KEY_PREFIX: &str = "cowork.session_prefs.conversation.";
const DEFAULT_KEY_PREFIX: &str = "cowork.session_prefs.default.";
const SWITCHES_KEY_PREFIX: &str = "cowork.model_switches.conversation.";
/// Which model answered (`acp::model_answer`). Apart from the switches: a
/// build that does not know these phases would read a list holding one as
/// empty, and write that back.
const ANSWERS_KEY_PREFIX: &str = "cowork.model_answers.conversation.";

/// How many entries of each kind a conversation keeps for its timeline.
const SWITCHES_KEPT: usize = 100;

/// How long a user's pick waits for the agent's answer. Past it the request is
/// left to finish on its own; only a confirmed answer makes it the default.
const SETTER_WAIT: Duration = Duration::from_secs(15);

fn conversation_key(conversation_id: i32) -> String {
    format!("{CONVERSATION_KEY_PREFIX}{conversation_id}")
}

fn switches_key(conversation_id: i32) -> String {
    format!("{SWITCHES_KEY_PREFIX}{conversation_id}")
}

fn answers_key(conversation_id: i32) -> String {
    format!("{ANSWERS_KEY_PREFIX}{conversation_id}")
}

fn default_key(agent_type: AgentType) -> String {
    format!("{DEFAULT_KEY_PREFIX}{}", agent_type_str(agent_type))
}

/// The agent type as `conversation.agent_type` stores it (`claude_code`).
fn agent_type_str(agent_type: AgentType) -> String {
    serde_json::to_value(agent_type)
        .ok()
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_default()
}

async fn load(db: &DatabaseConnection, key: &str) -> Result<Option<Stored>, DbError> {
    let Some(raw) = app_metadata_service::get_value(db, key).await? else {
        return Ok(None);
    };
    // A value this build cannot read counts as absent, never as an error: a
    // connect must not fail over a remembered selector.
    let stored = serde_json::from_str::<Stored>(&raw).ok();
    Ok(stored.filter(|s| !s.prefs.is_empty()))
}

async fn store(db: &DatabaseConnection, key: &str, stored: &Stored) -> Result<(), DbError> {
    let raw = serde_json::to_string(stored)
        .map_err(|e| DbError::Migration(format!("session prefs: {e}")))?;
    app_metadata_service::upsert_value(db, key, &raw).await
}

/// What a connect applies, given what the server knows.
///
/// `own` is `Some` when the session being resumed belongs to a conversation:
/// the values recorded for it, or `None` when nothing was recorded yet. That
/// conversation gets exactly its own values — never the default, never what
/// the client sent: both are some other conversation's pick. A new session
/// gets the default, which wins per id over what the client sent, so every
/// client starts a new conversation the same way.
pub fn choose_connect_prefs(
    own: Option<Option<SessionPrefs>>,
    default: Option<SessionPrefs>,
    client: SessionPrefs,
) -> SessionPrefs {
    if let Some(own) = own {
        return own.unwrap_or_default();
    }
    let Some(default) = default else {
        return client;
    };
    let mut config_values = client.config_values;
    config_values.extend(default.config_values);
    SessionPrefs {
        mode_id: default.mode_id.or(client.mode_id),
        config_values,
    }
}

/// [`choose_connect_prefs`] for one `acp_connect`. A failed lookup falls back
/// to what the client sent — the behavior before this existed — rather than
/// failing the connect.
///
/// `named` is the model the settings name for this launch
/// (`claude_named_model::of_launch`). With one, only a pick is applied over it:
/// for a conversation the one made in it, for a new session the default —
/// unless it is a project that names the model, and the default was picked
/// where that one was not named. Behind a gateway that serves the project's
/// model alone, a pick made elsewhere would get no reply.
pub async fn resolve_connect_prefs(
    db: &DatabaseConnection,
    agent_type: AgentType,
    session_id: Option<&str>,
    client_mode_id: Option<String>,
    client_config_values: BTreeMap<String, String>,
    named: Option<&NamedModel>,
) -> SessionPrefs {
    // Control: a connect knows nothing of a named model, as before the change.
    let named = named.filter(|_| false);
    let mut client = SessionPrefs {
        mode_id: client_mode_id,
        config_values: client_config_values,
    };
    let known = async {
        let own = match session_id {
            Some(sid) => match conversation_for_session(db, agent_type, sid).await? {
                Some(cid) => Some(own_prefs(db, agent_type, cid, named).await?),
                None => None,
            },
            None => None,
        };
        let default = load(db, &default_key(agent_type)).await?;
        Ok::<_, DbError>((own, default))
    }
    .await;
    let known = known.map(|(own, default)| {
        let mut default = default.unwrap_or_default();
        if named.is_some_and(|named| !default.counts_over(named)) {
            // The client sends the pick it saw last, the same one.
            client.config_values.remove(MODEL_ID);
            default.prefs.config_values.remove(MODEL_ID);
        }
        (own, Some(default.prefs))
    });
    match known {
        Ok((own, default)) => choose_connect_prefs(own, default, client),
        Err(e) => {
            tracing::warn!("[session-prefs] lookup failed, applying the client's picks: {e}");
            client
        }
    }
}

/// What was recorded for a conversation, without a model nobody picked when
/// the settings name one: that one is then in effect.
async fn own_prefs(
    db: &DatabaseConnection,
    agent_type: AgentType,
    conversation_id: i32,
    named: Option<&NamedModel>,
) -> Result<Option<SessionPrefs>, DbError> {
    let Some(mut own) = load(db, &conversation_key(conversation_id)).await? else {
        return Ok(None);
    };
    if let Some(named) = named {
        if !was_picked(db, agent_type, conversation_id, &own, named).await? {
            own.prefs.config_values.remove(MODEL_ID);
        }
    }
    Ok(Some(own.prefs))
}

/// Whether the user picked the model recorded for a conversation.
///
/// A record from before that was kept counts as a pick when a switch in the
/// conversation or the default says so, or when it is neither the model named
/// now nor one a page showed unasked.
async fn was_picked(
    db: &DatabaseConnection,
    agent_type: AgentType,
    conversation_id: i32,
    own: &Stored,
    named: &NamedModel,
) -> Result<bool, DbError> {
    if let Some(picked) = own.model_picked {
        return Ok(picked);
    }
    let Some(model) = own.prefs.config_values.get(MODEL_ID) else {
        return Ok(false);
    };
    let switches = load_switches(db, &switches_key(conversation_id)).await?;
    let switched = |s: &ModelSwitchInfo| s.phase == ModelSwitchPhase::Applied;
    if switches.iter().any(switched) {
        return Ok(true);
    }
    let default = load(db, &default_key(agent_type)).await?;
    let default = default.filter(|d| d.counts_over(named));
    if default.is_some_and(|d| d.prefs.config_values.get(MODEL_ID) == Some(model)) {
        return Ok(true);
    }
    Ok(*model != named.model && !RECOMMENDED.contains(&model.as_str()))
}

/// The model picked in the conversation `session_id` belongs to, for a resume
/// that applies nothing else recorded for it (the chat channels, a work task).
/// Only when the settings name another: without that, the resumed session goes
/// on with the model it ran by itself.
pub async fn picked_over_named(
    db: &DatabaseConnection,
    agent_type: AgentType,
    session_id: Option<&str>,
    runtime_env: &BTreeMap<String, String>,
    working_dir: &str,
) -> BTreeMap<String, String> {
    let named = claude_named_model::of_launch(agent_type, runtime_env, Some(working_dir));
    let named = named.filter(|_| false);
    let (Some(named), Some(session_id)) = (named, session_id) else {
        return BTreeMap::new();
    };
    let own = async {
        match conversation_for_session(db, agent_type, session_id).await? {
            Some(cid) => own_prefs(db, agent_type, cid, Some(&named)).await,
            None => Ok(None),
        }
    }
    .await;
    let mut values = match own {
        Ok(own) => own.unwrap_or_default().config_values,
        Err(e) => {
            tracing::warn!("[session-prefs] lookup failed, resuming without the pick: {e}");
            BTreeMap::new()
        }
    };
    values.retain(|id, _| id == MODEL_ID);
    values
}

/// The live conversation that owns `session_id` (the agent's own session id).
async fn conversation_for_session(
    db: &DatabaseConnection,
    agent_type: AgentType,
    session_id: &str,
) -> Result<Option<i32>, DbError> {
    let row = conversation::Entity::find()
        .filter(conversation::Column::ExternalId.eq(session_id))
        .filter(conversation::Column::AgentType.eq(agent_type_str(agent_type)))
        .filter(conversation::Column::DeletedAt.is_null())
        .order_by_desc(conversation::Column::UpdatedAt)
        .one(db)
        .await?;
    Ok(row.map(|r| r.id))
}

/// The values a session's agent reports, in the shape a connect replays.
/// Empty values are left out: replaying one could only fail.
fn reported_prefs(
    current_mode: Option<&str>,
    config_options: Option<&[SessionConfigOptionInfo]>,
) -> SessionPrefs {
    let config_values = config_options
        .unwrap_or_default()
        .iter()
        .map(|opt| {
            let value = match &opt.kind {
                SessionConfigKindInfo::Select(sel) => sel.current_value.clone(),
                SessionConfigKindInfo::Boolean(b) => b.current_value.to_string(),
            };
            (opt.id.clone(), value)
        })
        .filter(|(_, value)| !value.is_empty())
        .collect();
    SessionPrefs {
        mode_id: current_mode.filter(|m| !m.is_empty()).map(str::to_string),
        config_values,
    }
}

/// Held while a record is read and written back, so that of two at once
/// neither loses what the other knew.
static RECORDING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Record what `state`'s agent reports right now as its conversation's own
/// values, and whether its model was picked. Runs on every selector report,
/// after a pick, and when a connection is bound to its conversation.
pub async fn record_current(
    db: &DatabaseConnection,
    state: &Arc<RwLock<SessionState>>,
) -> Result<(), DbError> {
    let _recording = RECORDING.lock().await;
    let (prefs, picked, resumed) = {
        let s = state.read().await;
        (
            reported_prefs(s.current_mode.as_deref(), s.config_options.as_deref()),
            s.model_picked,
            s.resumed_from_external_id.is_some(),
        )
    };
    if prefs.is_empty() {
        return Ok(());
    }
    let Some(conversation_id) = conversation_of(db, state).await? else {
        return Ok(());
    };
    let key = conversation_key(conversation_id);
    let earlier = load(db, &key).await?;
    // A pick stays one. What an earlier build recorded stays unknown, as does
    // the model of a session codeg did not start.
    let model_picked = match &earlier {
        _ if picked => Some(true),
        Some(earlier) => earlier.model_picked,
        None if resumed => None,
        None => Some(false),
    };
    if model_picked == Some(true) && !picked {
        // A fork of this session goes by it.
        state.write().await.model_picked = true;
    }
    let current = Stored {
        prefs,
        model_picked,
        picked_over: None,
    };
    if earlier.as_ref() == Some(&current) {
        return Ok(());
    }
    store(db, &key, &current).await
}

/// The user picked the model `state`'s session runs now. Returns what the
/// project named there, for the default the pick becomes.
async fn note_pick(
    db: &DatabaseConnection,
    state: &Arc<RwLock<SessionState>>,
) -> Result<Option<String>, DbError> {
    let over = {
        let mut s = state.write().await;
        s.model_picked = false;
        s.project_model.clone()
    };
    record_current(db, state).await?;
    Ok(over)
}

/// The conversation `state`'s connection belongs to. A connection not bound
/// yet — a resumed session before its first prompt — finds it through the
/// session id; a session no conversation owns yet (a new one before its first
/// prompt) has none, and the bind at that first prompt records it.
async fn conversation_of(
    db: &DatabaseConnection,
    state: &Arc<RwLock<SessionState>>,
) -> Result<Option<i32>, DbError> {
    let (conversation_id, external_id, agent_type) = {
        let s = state.read().await;
        (s.conversation_id, s.external_id.clone(), s.agent_type)
    };
    match (conversation_id, external_id) {
        (Some(cid), _) => Ok(Some(cid)),
        (None, Some(sid)) => conversation_for_session(db, agent_type, &sid).await,
        (None, None) => Ok(None),
    }
}

/// Keep a settled model switch for its conversation's timeline, and make an
/// applied one the default for new conversations of the agent type — also
/// when it waited for a reply to end, past the setter's own wait. Each switch
/// is kept once, however often its event is handled.
pub async fn record_model_switch(
    db: &DatabaseConnection,
    state: &Arc<RwLock<SessionState>>,
    switch: &ModelSwitchInfo,
) -> Result<(), DbError> {
    let answers = [
        ModelSwitchPhase::AnsweredByOther,
        ModelSwitchPhase::AnsweredAsPicked,
    ];
    let is_answer = answers.contains(&switch.phase);
    // A cancelled one was never sent; one under way is not settled yet.
    let kept = [ModelSwitchPhase::Applied, ModelSwitchPhase::Failed];
    if !is_answer && !kept.contains(&switch.phase) {
        return Ok(());
    }
    if switch.phase == ModelSwitchPhase::Applied {
        let agent_type = state.read().await.agent_type;
        let (id, value) = (switch.config_id.clone(), switch.to_value.clone());
        let over = note_pick(db, state).await?;
        remember_default(db, agent_type, |d| {
            d.prefs.config_values.insert(id, value);
            d.picked_over = over;
        })
        .await;
    }
    let conversation_id = match switch.conversation_id {
        Some(cid) => cid,
        None => match conversation_of(db, state).await? {
            Some(cid) => cid,
            None => return Ok(()),
        },
    };
    let key = if is_answer {
        answers_key(conversation_id)
    } else {
        switches_key(conversation_id)
    };
    let mut switches = load_switches(db, &key).await?;
    if switches.iter().any(|s| s.id == switch.id) {
        return Ok(());
    }
    // "As picked" only takes back what the last reply left standing.
    let last = switches.last().map(|s| s.phase);
    if switch.phase == ModelSwitchPhase::AnsweredAsPicked
        && last != Some(ModelSwitchPhase::AnsweredByOther)
    {
        return Ok(());
    }
    switches.push(switch.clone());
    let excess = switches.len().saturating_sub(SWITCHES_KEPT);
    let switches = switches.split_off(excess);
    let raw = serde_json::to_string(&switches)
        .map_err(|e| DbError::Migration(format!("model switches: {e}")))?;
    app_metadata_service::upsert_value(db, &key, &raw).await
}

/// What `key` keeps, oldest first. What this build cannot read counts as none.
async fn load_switches(
    db: &DatabaseConnection,
    key: &str,
) -> Result<Vec<ModelSwitchInfo>, DbError> {
    let Some(raw) = app_metadata_service::get_value(db, key).await? else {
        return Ok(Vec::new());
    };
    Ok(serde_json::from_str(&raw).unwrap_or_default())
}

/// The settled model switches of a conversation and the replies another model
/// than the selected one gave, oldest first.
pub async fn list_model_switches(
    db: &DatabaseConnection,
    conversation_id: i32,
) -> Result<Vec<ModelSwitchInfo>, DbError> {
    let mut all = load_switches(db, &switches_key(conversation_id)).await?;
    all.extend(load_switches(db, &answers_key(conversation_id)).await?);
    all.sort_by_key(|s| s.at);
    Ok(all)
}

/// `acp_set_config_option`: forward the user's pick and, once the agent
/// confirms it, make it the default for new conversations of this agent type.
/// An error the agent answers with is already on screen (the connection emits
/// it), so — as before — only a connection that is gone fails the call.
pub async fn set_config_option(
    manager: &ConnectionManager,
    db: &DatabaseConnection,
    conn_id: &str,
    config_id: String,
    value_id: String,
) -> Result<(), AcpError> {
    let state = manager.get_state(conn_id).await;
    let (id, value) = (config_id.clone(), value_id.clone());
    let answer = manager.set_config_option_and_wait(conn_id, id, value);
    let answer = tokio::time::timeout(SETTER_WAIT, answer).await;
    let Some(current) = confirmed(answer)? else {
        return Ok(());
    };
    if current != value_id {
        return Ok(());
    }
    let Some(state) = state else {
        return Ok(());
    };
    let agent_type = state.read().await.agent_type;
    // Picking the model already in effect is a pick too, and no switch.
    let over = if model_switch::is_model_option(&state, &config_id).await {
        let noted = note_pick(db, &state).await;
        Some(noted.unwrap_or_else(|e| {
            tracing::warn!("[session-prefs] could not keep that the model was picked: {e}");
            None
        }))
    } else {
        None
    };
    remember_default(db, agent_type, |d| {
        d.prefs.config_values.insert(config_id, current);
        if let Some(over) = over {
            d.picked_over = over;
        }
    })
    .await;
    Ok(())
}

/// `acp_set_mode`, the same way as [`set_config_option`].
pub async fn set_mode(
    manager: &ConnectionManager,
    db: &DatabaseConnection,
    conn_id: &str,
    mode_id: String,
) -> Result<(), AcpError> {
    let agent_type = agent_type_of(manager, conn_id).await;
    let answer = manager.set_mode_and_wait(conn_id, mode_id.clone());
    let answer = tokio::time::timeout(SETTER_WAIT, answer).await;
    let Some(current) = confirmed(answer)? else {
        return Ok(());
    };
    if current != mode_id {
        return Ok(());
    }
    if let Some(agent_type) = agent_type {
        remember_default(db, agent_type, |d| d.prefs.mode_id = Some(current)).await;
    }
    Ok(())
}

/// The value a setter's answer says is now in effect. `Ok(None)` for every
/// answer that names none (the agent took it without saying, refused it, or
/// had not answered in time) and for an agent error, which the connection has
/// already surfaced; `Err` only when the connection is gone.
fn confirmed(
    answer: Result<Result<SetterOutcome, AcpError>, tokio::time::error::Elapsed>,
) -> Result<Option<String>, AcpError> {
    match answer {
        Ok(Ok(SetterOutcome::Confirmed { current })) => Ok(Some(current)),
        Ok(Ok(_)) | Ok(Err(AcpError::Protocol(_))) | Err(_) => Ok(None),
        Ok(Err(e)) => Err(e),
    }
}

async fn agent_type_of(manager: &ConnectionManager, conn_id: &str) -> Option<AgentType> {
    let state = manager.get_state(conn_id).await?;
    let agent_type = state.read().await.agent_type;
    Some(agent_type)
}

async fn remember_default(
    db: &DatabaseConnection,
    agent_type: AgentType,
    change: impl FnOnce(&mut Stored),
) {
    let key = default_key(agent_type);
    let saved = async {
        let mut stored = load(db, &key).await?.unwrap_or_default();
        change(&mut stored);
        store(db, &key, &stored).await
    }
    .await;
    if let Err(e) = saved {
        tracing::warn!("[session-prefs] could not save the default for {agent_type}: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::types::{SessionConfigBooleanInfo, SessionConfigSelectInfo};
    use crate::db::test_helpers;
    use sea_orm::{ActiveModelTrait, Set};

    fn prefs(mode: Option<&str>, values: &[(&str, &str)]) -> SessionPrefs {
        SessionPrefs {
            mode_id: mode.map(str::to_string),
            config_values: values
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
        }
    }

    /// A record of `prefs`, whose model was or was not picked.
    fn record_of(prefs: SessionPrefs, model_picked: Option<bool>) -> Stored {
        Stored {
            prefs,
            model_picked,
            picked_over: None,
        }
    }

    fn select(id: &str, current: &str) -> SessionConfigOptionInfo {
        SessionConfigOptionInfo {
            id: id.to_string(),
            name: id.to_string(),
            description: None,
            category: None,
            kind: SessionConfigKindInfo::Select(SessionConfigSelectInfo {
                current_value: current.to_string(),
                options: Vec::new(),
                groups: Vec::new(),
            }),
            recommended_value: None,
        }
    }

    async fn conversation_with_session(db: &crate::db::AppDatabase, session_id: &str) -> i32 {
        let folder_id = test_helpers::seed_folder(db, "/tmp/session-prefs").await;
        let id = test_helpers::seed_conversation(db, folder_id, AgentType::ClaudeCode).await;
        let row = conversation::Entity::find_by_id(id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        let mut row: conversation::ActiveModel = row.into();
        row.external_id = Set(Some(session_id.to_string()));
        row.update(&db.conn).await.unwrap();
        id
    }

    fn state_reporting(
        conversation_id: Option<i32>,
        external_id: Option<&str>,
        options: Vec<SessionConfigOptionInfo>,
    ) -> Arc<RwLock<SessionState>> {
        let mut state = SessionState::new(
            "c1".to_string(),
            AgentType::ClaudeCode,
            None,
            "test-window".to_string(),
            None,
        );
        state.conversation_id = conversation_id;
        state.external_id = external_id.map(str::to_string);
        state.current_mode = Some("plan".to_string());
        state.config_options = Some(options);
        Arc::new(RwLock::new(state))
    }

    #[test]
    fn a_resumed_conversation_gets_only_its_own_values() {
        let own = prefs(Some("plan"), &[("model", "opus")]);
        let default = prefs(Some("default"), &[("model", "fable"), ("effort", "high")]);
        let client = prefs(Some("acceptEdits"), &[("model", "haiku")]);
        let chosen = choose_connect_prefs(Some(Some(own.clone())), Some(default), client);
        assert_eq!(chosen, own);
    }

    #[test]
    fn a_conversation_with_nothing_recorded_gets_nothing() {
        let default = prefs(None, &[("model", "fable")]);
        let client = prefs(Some("plan"), &[("model", "haiku")]);
        let chosen = choose_connect_prefs(Some(None), Some(default), client);
        assert_eq!(chosen, SessionPrefs::default());
    }

    #[test]
    fn a_new_session_gets_the_default_over_the_clients_picks() {
        let default = prefs(None, &[("model", "fable")]);
        let client = prefs(Some("plan"), &[("model", "haiku"), ("effort", "low")]);
        let chosen = choose_connect_prefs(None, Some(default), client);
        assert_eq!(
            chosen,
            prefs(Some("plan"), &[("model", "fable"), ("effort", "low")])
        );
    }

    #[test]
    fn a_new_session_without_a_default_gets_the_clients_picks() {
        let client = prefs(Some("plan"), &[("model", "haiku")]);
        assert_eq!(choose_connect_prefs(None, None, client.clone()), client);
    }

    #[test]
    fn reported_values_leave_out_empty_ones() {
        let options = vec![
            select("model", "opus"),
            select("effort", ""),
            SessionConfigOptionInfo {
                kind: SessionConfigKindInfo::Boolean(SessionConfigBooleanInfo {
                    current_value: true,
                }),
                ..select("fast", "")
            },
        ];
        assert_eq!(
            reported_prefs(Some("plan"), Some(&options)),
            prefs(Some("plan"), &[("model", "opus"), ("fast", "true")])
        );
        assert_eq!(reported_prefs(Some(""), None), SessionPrefs::default());
    }

    #[tokio::test]
    async fn a_recorded_conversation_resumes_on_its_own_model() {
        let db = test_helpers::fresh_in_memory_db().await;
        let cid = conversation_with_session(&db, "sess-a").await;
        let state = state_reporting(Some(cid), Some("sess-a"), vec![select("model", "opus")]);
        record_current(&db.conn, &state).await.unwrap();
        store(
            &db.conn,
            &default_key(AgentType::ClaudeCode),
            &record_of(prefs(None, &[("model", "fable")]), None),
        )
        .await
        .unwrap();

        let resumed = resolve_connect_prefs(
            &db.conn,
            AgentType::ClaudeCode,
            Some("sess-a"),
            None,
            BTreeMap::from([("model".to_string(), "fable".to_string())]),
            None,
        )
        .await;
        assert_eq!(resumed, prefs(Some("plan"), &[("model", "opus")]));

        let at = AgentType::ClaudeCode;
        let fresh = resolve_connect_prefs(&db.conn, at, None, None, BTreeMap::new(), None).await;
        assert_eq!(fresh, prefs(None, &[("model", "fable")]));
    }

    #[tokio::test]
    async fn an_unbound_connection_records_through_its_session_id() {
        let db = test_helpers::fresh_in_memory_db().await;
        let cid = conversation_with_session(&db, "sess-b").await;
        let state = state_reporting(None, Some("sess-b"), vec![select("model", "sonnet")]);
        record_current(&db.conn, &state).await.unwrap();
        let saved = load(&db.conn, &conversation_key(cid)).await.unwrap();
        let sonnet = prefs(Some("plan"), &[("model", "sonnet")]);
        assert_eq!(saved, Some(record_of(sonnet, Some(false))));

        // A session no conversation owns yet records nothing.
        let draft = state_reporting(None, Some("sess-new"), vec![select("model", "haiku")]);
        record_current(&db.conn, &draft).await.unwrap();
        let at = AgentType::ClaudeCode;
        let other = conversation_for_session(&db.conn, at, "sess-new")
            .await
            .unwrap();
        assert_eq!(other, None);
    }

    fn switch(id: &str, phase: ModelSwitchPhase) -> ModelSwitchInfo {
        ModelSwitchInfo {
            id: id.to_string(),
            config_id: "model".to_string(),
            phase,
            from_value: "opus".to_string(),
            from_name: "Opus".to_string(),
            to_value: "fable".to_string(),
            to_name: "Fable".to_string(),
            failure: None,
            detail: None,
            after_turn: false,
            at: chrono::Utc::now(),
            conversation_id: None,
        }
    }

    #[tokio::test]
    async fn settled_switches_join_the_timeline_once_and_an_applied_one_is_the_default() {
        let db = test_helpers::fresh_in_memory_db().await;
        let conn = &db.conn;
        let cid = conversation_with_session(&db, "sess-c").await;
        let state = state_reporting(Some(cid), None, Vec::new());
        let applied = switch("s1", ModelSwitchPhase::Applied);
        record_model_switch(conn, &state, &applied).await.unwrap();
        // The same event handled again (a retry) is kept once.
        record_model_switch(conn, &state, &applied).await.unwrap();
        for phase in [ModelSwitchPhase::Pending, ModelSwitchPhase::Cancelled] {
            let unsettled = switch("s2", phase);
            record_model_switch(conn, &state, &unsettled).await.unwrap();
        }
        let failed = switch("s3", ModelSwitchPhase::Failed);
        record_model_switch(conn, &state, &failed).await.unwrap();

        let kept = list_model_switches(conn, cid).await.unwrap();
        let ids: Vec<&str> = kept.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["s1", "s3"]);
        let default = load(conn, &default_key(AgentType::ClaudeCode)).await;
        let fable = record_of(prefs(None, &[("model", "fable")]), None);
        assert_eq!(default.unwrap(), Some(fable));
        let none = list_model_switches(conn, cid + 1).await.unwrap();
        assert!(none.is_empty());
    }

    #[tokio::test]
    async fn replies_by_another_model_join_the_timeline_apart_from_the_switches() {
        let db = test_helpers::fresh_in_memory_db().await;
        let conn = &db.conn;
        let cid = conversation_with_session(&db, "sess-d").await;
        let state = state_reporting(Some(cid), None, Vec::new());
        let (by_other, as_picked) = (
            ModelSwitchPhase::AnsweredByOther,
            ModelSwitchPhase::AnsweredAsPicked,
        );
        // The selected model answering takes nothing back at first, nor twice.
        for (id, phase) in [
            ("a0", as_picked),
            ("s1", ModelSwitchPhase::Applied),
            ("a1", by_other),
            ("a2", by_other),
            ("a3", as_picked),
            ("a4", as_picked),
        ] {
            let entry = switch(id, phase);
            record_model_switch(conn, &state, &entry).await.unwrap();
        }
        let kept = list_model_switches(conn, cid).await.unwrap();
        let ids: Vec<&str> = kept.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["s1", "a1", "a2", "a3"]);
        // An older build reads the switches' own key, and finds only phases it
        // knows there. A reply is no pick: the default is the switch's.
        let switches = load_switches(conn, &switches_key(cid)).await.unwrap();
        assert_eq!(switches.len(), 1);
        let default = load(conn, &default_key(AgentType::ClaudeCode)).await;
        let fable = record_of(prefs(None, &[("model", "fable")]), None);
        assert_eq!(default.unwrap(), Some(fable));
    }

    const CLAUDE: AgentType = AgentType::ClaudeCode;

    fn named(model: &str, by_project: bool) -> NamedModel {
        NamedModel {
            model: model.to_string(),
            by_project,
        }
    }

    /// The model a resume of `session_id` applies when the settings name
    /// `named`; for no session, the one a new session applies whose client
    /// sends `sent`.
    async fn applied(
        db: &crate::db::AppDatabase,
        session_id: Option<&str>,
        sent: Option<&str>,
        named: Option<&NamedModel>,
    ) -> Option<String> {
        let sent = sent.map(|model| (MODEL_ID.to_string(), model.to_string()));
        let sent = BTreeMap::from_iter(sent);
        let chosen = resolve_connect_prefs(&db.conn, CLAUDE, session_id, None, sent, named).await;
        chosen.config_values.get(MODEL_ID).cloned()
    }

    fn switch_to(model: &str) -> ModelSwitchInfo {
        ModelSwitchInfo {
            to_value: model.to_string(),
            ..switch(model, ModelSwitchPhase::Applied)
        }
    }

    /// Behind a gateway that serves the project's model alone, putting back
    /// what the page once showed unasked left every later message unanswered.
    #[tokio::test]
    async fn a_model_nobody_picked_gives_way_to_the_one_the_settings_name() {
        let db = test_helpers::fresh_in_memory_db().await;
        let cid = conversation_with_session(&db, "sess-n").await;
        let options = vec![select("model", "opus"), select("effort", "high")];
        let state = state_reporting(Some(cid), Some("sess-n"), options);
        record_current(&db.conn, &state).await.unwrap();
        let sid = Some("sess-n");
        for by_project in [true, false] {
            let lab = named("lab-model", by_project);
            assert_eq!(applied(&db, sid, None, Some(&lab)).await, None);
            // The rest is put back as ever.
            let none = BTreeMap::new();
            let own = resolve_connect_prefs(&db.conn, CLAUDE, sid, None, none, Some(&lab)).await;
            assert_eq!(own, prefs(Some("plan"), &[("effort", "high")]));
        }
        let unnamed = applied(&db, sid, None, None).await;
        assert_eq!(unnamed.as_deref(), Some("opus"));
    }

    #[tokio::test]
    async fn a_model_picked_in_the_conversation_stays_over_the_one_the_settings_name() {
        let db = test_helpers::fresh_in_memory_db().await;
        let cid = conversation_with_session(&db, "sess-p").await;
        let sid = Some("sess-p");
        let lab = named("lab-model", true);
        let state = state_reporting(Some(cid), sid, vec![select("model", "lab-model")]);
        record_current(&db.conn, &state).await.unwrap();
        state.write().await.config_options = Some(vec![select("model", "opus")]);
        let picked = switch_to("opus");
        record_model_switch(&db.conn, &state, &picked)
            .await
            .unwrap();
        let model = applied(&db, sid, None, Some(&lab)).await;
        assert_eq!(model.as_deref(), Some("opus"));

        // The next connection knows of no pick itself, and keeps it all the
        // same; a fork of its session goes by it too.
        let next = state_reporting(None, sid, vec![select("model", "sonnet")]);
        next.write().await.resumed_from_external_id = Some("sess-p".to_string());
        record_current(&db.conn, &next).await.unwrap();
        assert!(next.read().await.model_picked);
        let model = applied(&db, sid, None, Some(&lab)).await;
        assert_eq!(model.as_deref(), Some("sonnet"));
    }

    /// The first message binds the conversation; a pick made before it is one
    /// made in it.
    #[tokio::test]
    async fn a_pick_before_the_first_message_is_kept_with_the_conversation() {
        let db = test_helpers::fresh_in_memory_db().await;
        let state = state_reporting(None, Some("sess-f"), vec![select("model", "sonnet")]);
        let picked = switch_to("sonnet");
        record_model_switch(&db.conn, &state, &picked)
            .await
            .unwrap();
        conversation_with_session(&db, "sess-f").await;
        record_current(&db.conn, &state).await.unwrap();
        let lab = named("lab-model", true);
        let model = applied(&db, Some("sess-f"), None, Some(&lab)).await;
        assert_eq!(model.as_deref(), Some("sonnet"));
    }

    #[tokio::test]
    async fn a_new_session_takes_the_default_over_a_projects_model_only_if_picked_there() {
        let db = test_helpers::fresh_in_memory_db().await;
        let lab = named("lab-model", true);
        let pick = |project: Option<&str>| {
            let state = state_reporting(None, None, vec![select("model", "opus")]);
            let project = project.map(str::to_string);
            let conn = db.conn.clone();
            async move {
                state.write().await.project_model = project;
                record_model_switch(&conn, &state, &switch_to("opus")).await
            }
        };

        // Picked in some other project: the client sends that pick as well.
        pick(None).await.unwrap();
        assert_eq!(applied(&db, None, Some("opus"), Some(&lab)).await, None);
        // The user's own settings are as wide as the default; the pick wins.
        for others in [None, Some(&named("lab-model", false))] {
            let model = applied(&db, None, None, others).await;
            assert_eq!(model.as_deref(), Some("opus"));
        }

        pick(Some("lab-model")).await.unwrap();
        let model = applied(&db, None, Some("opus"), Some(&lab)).await;
        assert_eq!(model.as_deref(), Some("opus"));
        let renamed = named("other-model", true);
        assert_eq!(applied(&db, None, Some("opus"), Some(&renamed)).await, None);
    }

    /// A record an earlier build made does not say whether its model was
    /// picked.
    #[tokio::test]
    async fn an_older_record_counts_as_a_pick_only_with_a_sign_of_one() {
        let lab = named("lab-model", true);
        // (recorded, default, switched in the conversation, put back)
        for (recorded, default, switched, expected) in [
            ("opus", None, false, None),
            ("opus", Some("opus"), false, None),
            ("lab-model", None, false, None),
            ("sonnet", None, false, Some("sonnet")),
            ("opus", None, true, Some("opus")),
        ] {
            let db = test_helpers::fresh_in_memory_db().await;
            let cid = conversation_with_session(&db, "sess-o").await;
            let conn = &db.conn;
            let raw = format!(r#"{{"config_values":{{"model":"{recorded}"}}}}"#);
            let key = conversation_key(cid);
            app_metadata_service::upsert_value(conn, &key, &raw)
                .await
                .unwrap();
            if let Some(model) = default {
                let raw = format!(r#"{{"config_values":{{"model":"{model}"}}}}"#);
                app_metadata_service::upsert_value(conn, &default_key(CLAUDE), &raw)
                    .await
                    .unwrap();
            }
            if switched {
                let raw = serde_json::to_string(&[switch_to(recorded)]).unwrap();
                app_metadata_service::upsert_value(conn, &switches_key(cid), &raw)
                    .await
                    .unwrap();
            }
            let case = format!("{recorded} {default:?} {switched}");
            let model = applied(&db, Some("sess-o"), None, Some(&lab)).await;
            assert_eq!(model.as_deref(), expected, "{case}");
            // Reporting it again settles nothing.
            let state = state_reporting(Some(cid), None, vec![select("model", recorded)]);
            state.write().await.resumed_from_external_id = Some("sess-o".to_string());
            record_current(conn, &state).await.unwrap();
            let record = load(conn, &key).await.unwrap().unwrap();
            assert_eq!(record.model_picked, None, "{case}");
        }
    }

    /// An earlier build goes on reading what this one writes.
    #[test]
    fn a_record_reads_as_plain_prefs() {
        let plain = prefs(Some("plan"), &[("model", "opus")]);
        let raw = serde_json::to_string(&Stored {
            prefs: plain.clone(),
            model_picked: Some(true),
            picked_over: Some("lab-model".to_string()),
        })
        .unwrap();
        assert_eq!(serde_json::from_str::<SessionPrefs>(&raw).unwrap(), plain);
    }

    #[tokio::test]
    async fn a_resume_that_replays_nothing_still_gets_a_pick_over_the_model_named() {
        let db = test_helpers::fresh_in_memory_db().await;
        let cid = conversation_with_session(&db, "sess-w").await;
        let options = vec![select("model", "sonnet"), select("effort", "low")];
        let state = state_reporting(Some(cid), None, options);
        let project = tempfile::tempdir().unwrap();
        let dir = project.path().to_str().unwrap();
        let user = |model: &str| BTreeMap::from([("ANTHROPIC_MODEL".into(), model.to_string())]);
        let (lab, none) = (user("lab-model"), user(""));
        let sid = Some("sess-w");
        let conn = &db.conn;

        record_current(conn, &state).await.unwrap();
        let values = picked_over_named(conn, CLAUDE, sid, &lab, dir).await;
        assert_eq!(values, BTreeMap::new());

        state.write().await.model_picked = true;
        record_current(conn, &state).await.unwrap();
        let values = picked_over_named(conn, CLAUDE, sid, &lab, dir).await;
        assert_eq!(values, prefs(None, &[("model", "sonnet")]).config_values);
        // Nothing named, or a new session: as before.
        let values = picked_over_named(conn, CLAUDE, sid, &none, dir).await;
        assert_eq!(values, BTreeMap::new());
        let values = picked_over_named(conn, CLAUDE, None, &lab, dir).await;
        assert_eq!(values, BTreeMap::new());
    }
}
