//! Cowork fork: which model answered, against the one the selector showed.
//!
//! The composer shows the model the agent reports, and an agent can be wrong
//! about it (see `connection::assumed_claude_model`) or answer with another
//! one, e.g. a command that names its own. Claude Code puts the model on every
//! reply it streams, so each reply is held against the selector:
//!
//! - one by another model is a line under it in the conversation
//!   (`ModelSwitchPhase::AnsweredByOther`), and a mark on the picker;
//! - the next one by the selected model takes the mark back
//!   (`ModelSwitchPhase::AnsweredAsPicked`, no line of its own).
//!
//! Both are [`AcpEvent::ModelSwitch`]es for want of a better place: they join
//! the same timeline, by the same route, and a client that does not know the
//! phases shows nothing (`session_prefs::record_model_switch` keeps them).
//!
//! Nothing is said unless both sides name a Claude model and its version. A
//! gateway may answer under any name, and a row like `opusplan` stands for no
//! single model.
//!
//! [`AcpEvent::ModelSwitch`]: crate::acp::types::AcpEvent::ModelSwitch

use std::sync::Arc;

use tokio::sync::RwLock;

use crate::acp::connection::{
    catalog_version_is_newer, claude_catalog_id_parts, claude_catalog_label,
    strip_context_lane_suffix,
};
use crate::acp::session_state::SessionState;
use crate::acp::types::{
    ModelSwitchInfo, ModelSwitchPhase, SessionConfigKindInfo, SessionConfigSelectOptionInfo,
};

/// What this connection has said about its replies so far.
#[derive(Debug, Default)]
pub(crate) struct AnsweringModels {
    /// The models that answered in the running turn, each checked once.
    this_turn: Vec<String>,
    /// Whether the last reply was by the selected model. `None` before the
    /// first: a mark left by an earlier connection may still have to go.
    as_picked: Option<bool>,
}

/// A Claude model: its family and version.
type ClaudeModel = (String, Vec<u32>);

/// `claude-fable-5-2`, with or without a `[1m]` lane or a snapshot date.
fn model_of_id(id: &str) -> Option<ClaudeModel> {
    let id = id.trim();
    let (family, version) = claude_catalog_id_parts(strip_context_lane_suffix(id).unwrap_or(id))?;
    let version = version.iter().map(|part| part.parse::<u32>().ok());
    Some((family.to_string(), version.collect::<Option<Vec<u32>>>()?))
}

/// `Fable 5.2`, with or without a remark in brackets after it.
fn model_of_label(label: &str) -> Option<ClaudeModel> {
    let mut words = label.split_whitespace();
    let (family, version) = (words.next()?, words.next()?);
    let rest_is_a_remark = words.next().is_none_or(|word| word.starts_with('('));
    if !rest_is_a_remark || !family.bytes().all(|b| b.is_ascii_alphabetic()) {
        return None;
    }
    let version = version.split('.').map(|part| part.parse::<u32>().ok());
    let version = version.collect::<Option<Vec<u32>>>()?;
    Some((family.to_ascii_lowercase(), version))
}

/// The model a selector row stands for: by its value, else by the ways Claude
/// Code labels a row (see `connection::heal_respelled_model_pick`).
fn model_of_row(row: &SessionConfigSelectOptionInfo) -> Option<ClaudeModel> {
    if row.value == "default" {
        return None;
    }
    let lead = || row.description.as_deref()?.split_once(" \u{b7} ");
    model_of_id(&row.value)
        .or_else(|| model_of_id(&row.name))
        .or_else(|| model_of_label(&row.name))
        .or_else(|| model_of_label(lead()?.0))
}

/// 5 and 5.0 are the same version.
fn same_model(a: &ClaudeModel, b: &ClaudeModel) -> bool {
    a.0 == b.0 && !catalog_version_is_newer(&a.1, &b.1) && !catalog_version_is_newer(&b.1, &a.1)
}

/// The model of a reply in the conversation itself. Not a sub-agent's, which
/// has a model of its own, and not a message the CLI wrote itself.
fn replying_model(message: &serde_json::Value) -> Option<&str> {
    let is = |key: &str, value: &str| message.get(key).and_then(|v| v.as_str()) == Some(value);
    let own = message
        .get("parent_tool_use_id")
        .is_none_or(|parent| parent.is_null());
    if !is("type", "assistant") || !own {
        return None;
    }
    message.get("message")?.get("model")?.as_str()
}

/// Read one raw SDK message (`_claude/sdkMessage` params). Returns what to
/// report when it is a reply that changes what was last said: one by another
/// model than the selected, each such model once a turn, or the first by the
/// selected model again.
pub(crate) async fn check(
    state: &Arc<RwLock<SessionState>>,
    params: &serde_json::Value,
    said: &mut AnsweringModels,
) -> Option<ModelSwitchInfo> {
    let message = params.get("message")?;
    // The CLI opens every turn with it.
    if message.get("subtype").and_then(|v| v.as_str()) == Some("init") {
        said.this_turn.clear();
        return None;
    }
    let id = replying_model(message)?;
    if said.this_turn.iter().any(|seen| seen == id) {
        return None;
    }
    said.this_turn.push(id.to_string());
    let answered = model_of_id(id)?;

    let s = state.read().await;
    let option = s
        .config_options
        .as_deref()?
        .iter()
        .find(|o| o.category.as_deref() == Some("model"))?;
    let SessionConfigKindInfo::Select(select) = &option.kind else {
        return None;
    };
    let row = select
        .options
        .iter()
        .chain(select.groups.iter().flat_map(|g| g.options.iter()))
        .find(|row| row.value == select.current_value)?;
    let as_picked = same_model(&answered, &model_of_row(row)?);
    if as_picked && said.as_picked == Some(true) {
        return None;
    }
    said.as_picked = Some(as_picked);
    let plain = strip_context_lane_suffix(id).unwrap_or(id);
    Some(ModelSwitchInfo {
        id: uuid::Uuid::new_v4().to_string(),
        config_id: option.id.clone(),
        phase: if as_picked {
            ModelSwitchPhase::AnsweredAsPicked
        } else {
            ModelSwitchPhase::AnsweredByOther
        },
        from_value: row.value.clone(),
        from_name: row.name.clone(),
        to_value: id.to_string(),
        to_name: claude_catalog_label(plain).unwrap_or_else(|| id.to_string()),
        failure: None,
        detail: None,
        after_turn: false,
        at: chrono::Utc::now(),
        conversation_id: s.conversation_id,
    })
}

/// Whether `value_id`, picked in the selector `config_id`, is the model it
/// shows already while the last reply came from another one: the pick is then
/// no repeat of what is in effect, and has to reach the agent.
pub(crate) async fn is_picked_again(
    state: &Arc<RwLock<SessionState>>,
    said: &AnsweringModels,
    config_id: &str,
    value_id: &str,
) -> bool {
    if said.as_picked != Some(false) {
        return false;
    }
    let s = state.read().await;
    let options = s.config_options.as_deref().unwrap_or_default();
    options.iter().any(|o| {
        o.id == config_id
            && matches!(&o.kind, SessionConfigKindInfo::Select(select)
                if select.current_value == value_id)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::types::{SessionConfigOptionInfo, SessionConfigSelectInfo};
    use crate::models::agent::AgentType;

    fn row(value: &str, name: &str, description: Option<&str>) -> SessionConfigSelectOptionInfo {
        SessionConfigSelectOptionInfo {
            value: value.to_string(),
            name: name.to_string(),
            description: description.map(str::to_string),
        }
    }

    fn state_showing(row: SessionConfigSelectOptionInfo) -> Arc<RwLock<SessionState>> {
        let mut state = SessionState::new(
            "c1".to_string(),
            AgentType::ClaudeCode,
            None,
            "test-window".to_string(),
            None,
        );
        state.conversation_id = Some(7);
        state.config_options = Some(vec![SessionConfigOptionInfo {
            id: "model".to_string(),
            name: "Model".to_string(),
            description: None,
            category: Some("model".to_string()),
            kind: SessionConfigKindInfo::Select(SessionConfigSelectInfo {
                current_value: row.value.clone(),
                options: vec![row],
                groups: Vec::new(),
            }),
            recommended_value: None,
        }]);
        Arc::new(RwLock::new(state))
    }

    fn init() -> serde_json::Value {
        serde_json::json!({"message": {"type": "system", "subtype": "init"}})
    }

    fn reply(model: &str) -> serde_json::Value {
        serde_json::json!({"message": {
            "type": "assistant",
            "parent_tool_use_id": null,
            "message": {"model": model, "content": []},
        }})
    }

    #[tokio::test]
    async fn a_reply_by_another_model_names_both_once_a_turn() {
        let state = state_showing(row("opus", "Opus 5.6", None));
        let mut said = AnsweringModels::default();
        assert_eq!(check(&state, &init(), &mut said).await, None);
        let told = check(&state, &reply("claude-fable-5-2"), &mut said).await;
        let told = told.expect("another model answered");
        assert_eq!(told.phase, ModelSwitchPhase::AnsweredByOther);
        assert_eq!(
            (told.from_value.as_str(), told.from_name.as_str()),
            ("opus", "Opus 5.6")
        );
        assert_eq!(told.to_value, "claude-fable-5-2");
        assert_eq!(told.to_name, "Fable 5.2");
        assert_eq!(told.conversation_id, Some(7));
        // The same turn's next message says nothing new; the next turn does.
        let again = check(&state, &reply("claude-fable-5-2"), &mut said).await;
        assert_eq!(again, None);
        check(&state, &init(), &mut said).await;
        let next = check(&state, &reply("claude-fable-5-2"), &mut said).await;
        assert_eq!(
            next.map(|s| s.phase),
            Some(ModelSwitchPhase::AnsweredByOther)
        );
    }

    #[tokio::test]
    async fn a_reply_by_the_selected_model_is_said_once_until_another_one_answers() {
        let state = state_showing(row("opus", "Opus 5.6", None));
        let mut said = AnsweringModels::default();
        let mut phases = Vec::new();
        for model in ["opus-5-6", "opus-5-6", "fable-5-2", "opus-5-6", "opus-5-6"] {
            check(&state, &init(), &mut said).await;
            let told = check(&state, &reply(&format!("claude-{model}")), &mut said).await;
            phases.push(told.map(|s| s.phase));
        }
        let (as_picked, by_other) = (
            Some(ModelSwitchPhase::AnsweredAsPicked),
            Some(ModelSwitchPhase::AnsweredByOther),
        );
        assert_eq!(phases, [as_picked, None, by_other, as_picked, None]);
    }

    #[tokio::test]
    async fn a_row_is_read_by_its_value_its_name_or_its_description() {
        let named = [
            row("claude-opus-5-6", "Anything", None),
            row("claude-opus-5-6[1m]", "Anything", None),
            row("opus", "Opus 5.6", None),
            row("opus", "Opus 5.6 (1M context)", None),
            row("opus", "claude-opus-5-6", Some("Custom Opus model")),
            row(
                "opus",
                "Opus",
                Some("Opus 5.6 \u{b7} Best for everyday tasks"),
            ),
        ];
        for shown in named {
            for (id, phase) in [
                ("claude-opus-5-6", ModelSwitchPhase::AnsweredAsPicked),
                ("claude-opus-5-6[1m]", ModelSwitchPhase::AnsweredAsPicked),
                (
                    "claude-opus-5-6-20261101",
                    ModelSwitchPhase::AnsweredAsPicked,
                ),
                ("claude-opus-5-5", ModelSwitchPhase::AnsweredByOther),
                ("claude-sonnet-5-6", ModelSwitchPhase::AnsweredByOther),
            ] {
                let state = state_showing(shown.clone());
                let told = check(&state, &reply(id), &mut AnsweringModels::default()).await;
                assert_eq!(told.map(|s| s.phase), Some(phase), "{shown:?} {id}");
            }
        }
    }

    #[tokio::test]
    async fn what_names_no_claude_version_says_nothing() {
        let rows = [
            row(
                "default",
                "Default (recommended)",
                Some("Opus 5.6 \u{b7} Best"),
            ),
            row(
                "opusplan",
                "Opus Plan Mode",
                Some("Opus 5.6 in plan mode, else Sonnet 5.6"),
            ),
            row("opus", "Opus", None),
            row("lab-model", "lab-model", Some("Custom model")),
        ];
        for shown in rows {
            let state = state_showing(shown.clone());
            let told = check(
                &state,
                &reply("claude-fable-5-2"),
                &mut AnsweringModels::default(),
            )
            .await;
            assert_eq!(told, None, "{shown:?}");
        }
        let state = state_showing(row("opus", "Opus 5.6", None));
        for id in [
            "<synthetic>",
            "lab-model",
            "us.anthropic.claude-fable-5-2",
            "",
        ] {
            let told = check(&state, &reply(id), &mut AnsweringModels::default()).await;
            assert_eq!(told, None, "{id}");
        }
    }

    #[tokio::test]
    async fn the_selected_model_is_sent_again_only_while_another_one_answers() {
        let state = state_showing(row("opus", "Opus 5.6", None));
        let mut said = AnsweringModels::default();
        assert!(!is_picked_again(&state, &said, "model", "opus").await);
        check(&state, &reply("claude-fable-5-2"), &mut said).await;
        assert!(is_picked_again(&state, &said, "model", "opus").await);
        // Another model is a switch, kept for after the reply as ever.
        assert!(!is_picked_again(&state, &said, "model", "fable").await);
        assert!(!is_picked_again(&state, &said, "effort", "opus").await);
        check(&state, &reply("claude-opus-5-6"), &mut said).await;
        assert!(!is_picked_again(&state, &said, "model", "opus").await);
    }

    #[tokio::test]
    async fn only_the_conversations_own_replies_count() {
        let state = state_showing(row("opus", "Opus 5.6", None));
        let mut sub_agent = reply("claude-haiku-5-5");
        sub_agent["message"]["parent_tool_use_id"] = serde_json::json!("toolu_1");
        let mut user = reply("claude-haiku-5-5");
        user["message"]["type"] = serde_json::json!("user");
        for params in [sub_agent, user, serde_json::json!({"sessionId": "s1"})] {
            let told = check(&state, &params, &mut AnsweringModels::default()).await;
            assert_eq!(told, None, "{params}");
        }
    }
}
