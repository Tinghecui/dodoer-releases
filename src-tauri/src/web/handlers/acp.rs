use crate::acp::temp_reclaim as codeg_temp_reclaim;
use std::collections::BTreeMap;
use std::sync::Arc;

use axum::{extract::Extension, Json};
use serde::Deserialize;

use crate::acp::opencode_plugins::PluginList;
use crate::acp::preflight::PreflightResult;
use crate::acp::types::{
    AcpAgentInfo, AcpAgentStatus, AgentDiagnosticsReport, AgentOwnSkills, AgentSkillContent,
    AgentSkillItem, AgentSkillLayout, AgentSkillScope, AgentSkillsListResult, ConnectionInfo,
    ExpectedSkill, ForkResultInfo,
};
use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::acp as acp_commands;
use crate::commands::custom_agents as custom_agent_commands;
use crate::commands::deepseek_settings as deepseek_settings_commands;
use crate::models::agent::AgentType;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTypeParams {
    pub agent_type: AgentType,
}

pub async fn acp_get_agent_status(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AgentTypeParams>,
) -> Result<Json<AcpAgentStatus>, AppCommandError> {
    let db = &state.db;
    let result = acp_commands::acp_get_agent_status_core(params.agent_type, db)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

pub async fn acp_list_agents(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<AcpAgentInfo>>, AppCommandError> {
    let db = &state.db;
    let result = acp_commands::acp_list_agents_core(db)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(crate::cowork::redact_agents(result)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpEnvDiagnosticsParams {
    #[serde(default)]
    pub agent_type: Option<AgentType>,
}

pub async fn acp_env_diagnostics(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpEnvDiagnosticsParams>,
) -> Result<Json<AgentDiagnosticsReport>, AppCommandError> {
    let db = &state.db;
    let result = acp_commands::acp_env_diagnostics_core(db, params.agent_type)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpConnectParams {
    pub agent_type: AgentType,
    pub working_dir: Option<String>,
    pub session_id: Option<String>,
    #[serde(default)]
    pub preferred_mode_id: Option<String>,
    #[serde(default)]
    pub preferred_config_values: Option<BTreeMap<String, String>>,
}

pub async fn acp_connect(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpConnectParams>,
) -> Result<Json<String>, AppCommandError> {
    let db = &state.db;
    let manager = &state.connection_manager;

    let runtime_env = acp_commands::build_session_runtime_env(
        db,
        params.agent_type,
        params.session_id.as_deref(),
        &state.data_dir,
    )
    .await
    .map_err(AppCommandError::from)?;

    // Guard: the session page must never trigger a download or install.
    // If the agent isn't ready, return SdkNotInstalled here so the frontend
    // can prompt the user to install it from Agent Settings.
    acp_commands::verify_agent_installed(params.agent_type)
        .await
        .map_err(AppCommandError::from)?;

    // Cowork fork: the server decides which selector values this connect
    // applies — a resumed conversation's own, else the default (`session_prefs`).
    let named = crate::acp::claude_named_model::of_launch(
        params.agent_type,
        &runtime_env,
        params.working_dir.as_deref(),
    );
    let prefs = crate::acp::session_prefs::resolve_connect_prefs(
        &db.conn,
        params.agent_type,
        params.session_id.as_deref(),
        params.preferred_mode_id,
        params.preferred_config_values.unwrap_or_default(),
        named.as_ref(),
    )
    .await;

    let emitter = state.emitter.clone();
    let connection_id = manager
        .spawn_agent(
            params.agent_type,
            params.working_dir,
            params.session_id,
            runtime_env,
            "web".to_string(),
            emitter,
            prefs.mode_id,
            prefs.config_values,
        )
        .await
        .map_err(AppCommandError::from)?;

    Ok(Json(connection_id))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpRestartConnectionParams {
    pub agent_type: AgentType,
    pub working_dir: Option<String>,
    pub session_id: Option<String>,
    /// 发请求的窗口看到的连接 id（#2101）。
    #[serde(default)]
    pub expected_connection_id: Option<String>,
    /// 发起重启的窗口自己编的 id，原样放进「已重启」广播。
    #[serde(default)]
    pub restart_id: Option<String>,
    #[serde(default)]
    pub preferred_mode_id: Option<String>,
    #[serde(default)]
    pub preferred_config_values: Option<BTreeMap<String, String>>,
}

/// #2101：按会话串行地重启智能体（[`crate::acp::manager::ConnectionManager::restart_agent`]）。
pub async fn acp_restart_connection(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpRestartConnectionParams>,
) -> Result<Json<crate::acp::manager::RestartOutcome>, AppCommandError> {
    let outcome = acp_commands::acp_restart_connection_core(
        &state.connection_manager,
        &state.db,
        &state.data_dir,
        acp_commands::RestartConnectionRequest {
            agent_type: params.agent_type,
            working_dir: params.working_dir,
            session_id: params.session_id,
            expected_connection_id: params.expected_connection_id,
            restart_id: params.restart_id,
            preferred_mode_id: params.preferred_mode_id,
            preferred_config_values: params.preferred_config_values.unwrap_or_default(),
        },
        "web".to_string(),
        state.emitter.clone(),
    )
    .await
    .map_err(AppCommandError::from)?;
    Ok(Json(outcome))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpDisconnectParams {
    pub connection_id: String,
}

pub async fn acp_disconnect(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpDisconnectParams>,
) -> Result<Json<()>, AppCommandError> {
    acp_commands::acp_disconnect_core(&state.connection_manager, &params.connection_id)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpTouchConnectionParams {
    pub connection_id: String,
    /// 不带（老页面）就是续命，和以前一样；`false` 只问还在不在。
    #[serde(default)]
    pub renew: Option<bool>,
}

pub async fn acp_touch_connection(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpTouchConnectionParams>,
) -> Result<Json<bool>, AppCommandError> {
    let touched = state
        .connection_manager
        .touch(&params.connection_id, params.renew.unwrap_or(true))
        .await;
    Ok(Json(touched))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPromptParams {
    pub connection_id: String,
    pub blocks: Vec<crate::acp::types::PromptInputBlock>,
    pub folder_id: Option<i32>,
    pub conversation_id: Option<i32>,
    #[serde(default)]
    pub client_message_id: Option<String>,
    /// #2940：只发给智能体的附加内容（停止说明），见
    /// `send_prompt_linked_with_message_id_and_suffix`。
    #[serde(default)]
    pub internal_suffix: Vec<crate::acp::types::PromptInputBlock>,
}

pub async fn acp_prompt(
    Extension(state): Extension<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Json(params): Json<AcpPromptParams>,
) -> Result<Json<()>, AppCommandError> {
    let named = params.conversation_id;
    let linked = state
        .connection_manager
        .send_prompt_linked_with_message_id_and_suffix(
            &state.db,
            &params.connection_id,
            params.blocks,
            params.folder_id,
            params.conversation_id,
            params.client_message_id,
            params.internal_suffix,
        )
        .await
        // 轮次进行中是 409、对话已移走和图片太大是 400，都由 `From<AcpError>` 给出。
        .map_err(AppCommandError::from)?;
    // Cowork fork: which of the person's computers it came from
    // (`web::working_device`).
    crate::web::working_device::note_prompt(&state, &headers, named.or(linked)).await;
    Ok(Json(()))
}

// --- Pattern A: Pure function handlers ---

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPreflightParams {
    pub agent_type: AgentType,
    pub force_refresh: Option<bool>,
}

pub async fn acp_preflight(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpPreflightParams>,
) -> Result<Json<PreflightResult>, AppCommandError> {
    let result =
        acp_commands::acp_preflight_core(&state.db, params.agent_type, params.force_refresh)
            .await
            .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

pub async fn acp_clear_binary_cache(
    Json(params): Json<AgentTypeParams>,
) -> Result<Json<()>, AppCommandError> {
    acp_commands::acp_clear_binary_cache(params.agent_type)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

pub async fn acp_running_installs(
) -> Result<Json<Vec<crate::acp::running_installs::RunningInstall>>, AppCommandError> {
    let result = acp_commands::acp_running_installs()
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpStopInstallParams {
    pub task_id: String,
}

pub async fn acp_stop_install(
    Json(params): Json<AcpStopInstallParams>,
) -> Result<Json<crate::acp::running_installs::StopOutcome>, AppCommandError> {
    let result = acp_commands::acp_stop_install(params.task_id)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

pub async fn acp_scan_leaked_temp(
) -> Result<Json<codeg_temp_reclaim::LeakedTempScan>, AppCommandError> {
    let result = acp_commands::acp_scan_leaked_temp()
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpReclaimLeakedTempParams {
    pub paths: Vec<String>,
}

pub async fn acp_reclaim_leaked_temp(
    Json(params): Json<AcpReclaimLeakedTempParams>,
) -> Result<Json<codeg_temp_reclaim::LeakedTempReclaim>, AppCommandError> {
    let result = acp_commands::acp_reclaim_leaked_temp(params.paths)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpListAgentSkillsParams {
    pub agent_type: AgentType,
    pub workspace_path: Option<String>,
}

pub async fn acp_list_agent_skills(
    Json(params): Json<AcpListAgentSkillsParams>,
) -> Result<Json<AgentSkillsListResult>, AppCommandError> {
    let result = acp_commands::acp_list_agent_skills(params.agent_type, params.workspace_path)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpListOwnSkillsParams {
    #[serde(default)]
    pub workspace_paths: Vec<String>,
}

pub async fn acp_list_own_skills(
    Json(params): Json<AcpListOwnSkillsParams>,
) -> Result<Json<Vec<AgentOwnSkills>>, AppCommandError> {
    let result = acp_commands::acp_list_own_skills(params.workspace_paths)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

pub async fn acp_list_agent_runtime_skills(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpListAgentSkillsParams>,
) -> Result<Json<AgentSkillsListResult>, AppCommandError> {
    let result = acp_commands::acp_list_agent_runtime_skills_core(
        params.agent_type,
        params.workspace_path,
        &state.db,
    )
    .await
    .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpReadAgentSkillParams {
    pub agent_type: AgentType,
    pub scope: AgentSkillScope,
    pub skill_id: String,
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub expect: Option<ExpectedSkill>,
}

pub async fn acp_read_agent_skill(
    Json(params): Json<AcpReadAgentSkillParams>,
) -> Result<Json<AgentSkillContent>, AppCommandError> {
    let result = acp_commands::acp_read_agent_skill(
        params.agent_type,
        params.scope,
        params.skill_id,
        params.workspace_path,
        params.expect,
    )
    .await
    .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSaveAgentSkillParams {
    pub agent_type: AgentType,
    pub scope: AgentSkillScope,
    pub skill_id: String,
    pub content: String,
    pub workspace_path: Option<String>,
    pub layout: Option<AgentSkillLayout>,
    #[serde(default)]
    pub expect: Option<ExpectedSkill>,
}

pub async fn acp_save_agent_skill(
    Json(params): Json<AcpSaveAgentSkillParams>,
) -> Result<Json<AgentSkillItem>, AppCommandError> {
    let skill = acp_commands::acp_save_agent_skill(
        params.agent_type,
        params.scope,
        params.skill_id,
        params.content,
        params.workspace_path,
        params.layout,
        params.expect,
    )
    .await
    .map_err(AppCommandError::from)?;
    Ok(Json(skill))
}

pub async fn acp_create_agent_skill(
    Json(params): Json<AcpSaveAgentSkillParams>,
) -> Result<Json<AgentSkillItem>, AppCommandError> {
    let skill = acp_commands::acp_create_agent_skill(
        params.agent_type,
        params.scope,
        params.skill_id,
        params.content,
        params.workspace_path,
        params.layout,
    )
    .await
    .map_err(AppCommandError::from)?;
    Ok(Json(skill))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpDeleteAgentSkillParams {
    pub agent_type: AgentType,
    pub scope: AgentSkillScope,
    pub skill_id: String,
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub expect: Option<ExpectedSkill>,
}

pub async fn acp_delete_agent_skill(
    Json(params): Json<AcpDeleteAgentSkillParams>,
) -> Result<Json<()>, AppCommandError> {
    acp_commands::acp_delete_agent_skill(
        params.agent_type,
        params.scope,
        params.skill_id,
        params.workspace_path,
        params.expect,
    )
    .await
    .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

// --- Pattern C: ConnectionManager handlers ---

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpConnectionIdParams {
    pub connection_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpForkParams {
    pub connection_id: String,
    /// Caller-supplied linkage for a resumed historical conversation whose row
    /// isn't bound to the connection yet (fork-send forks before the first
    /// prompt links it). Both are ignored once the connection is already
    /// linked. See `ConnectionManager::fork_session`.
    #[serde(default)]
    pub conversation_id: Option<i32>,
    #[serde(default)]
    pub folder_id: Option<i32>,
    /// "Fork from here": the rendered turn to fork at. Absent = fork at the
    /// tail, the composer's fork-send behaviour.
    #[serde(default)]
    pub fork_from_turn_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSetModeParams {
    pub connection_id: String,
    pub mode_id: String,
}

pub async fn acp_set_mode(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpSetModeParams>,
) -> Result<Json<()>, AppCommandError> {
    let manager = &state.connection_manager;
    let db = &state.db.conn;
    crate::acp::session_prefs::set_mode(manager, db, &params.connection_id, params.mode_id)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSetConfigOptionParams {
    pub connection_id: String,
    pub config_id: String,
    pub value_id: String,
}

pub async fn acp_set_config_option(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpSetConfigOptionParams>,
) -> Result<Json<()>, AppCommandError> {
    let manager = &state.connection_manager;
    let db = &state.db.conn;
    crate::acp::session_prefs::set_config_option(
        manager,
        db,
        &params.connection_id,
        params.config_id,
        params.value_id,
    )
    .await
    .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpGoalControlParams {
    pub connection_id: String,
    pub action: crate::acp::connection::GoalControlAction,
}

pub async fn acp_goal_control(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpGoalControlParams>,
) -> Result<Json<()>, AppCommandError> {
    let manager = &state.connection_manager;
    manager
        .goal_control(&state.db.conn, &params.connection_id, params.action)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpDescribeAgentOptionsParams {
    pub agent_type: crate::models::AgentType,
    #[serde(default)]
    pub working_dir: Option<String>,
    /// Config selections to apply on the probe session before reading the
    /// snapshot — callers pass the model so per-model option lists match.
    #[serde(default)]
    pub config_values: Option<std::collections::BTreeMap<String, String>>,
}

pub async fn acp_describe_agent_options(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpDescribeAgentOptionsParams>,
) -> Result<Json<crate::acp::types::AgentOptionsSnapshot>, AppCommandError> {
    let snapshot = crate::commands::acp::acp_describe_agent_options_core(
        &state.connection_manager,
        &state.db,
        &state.data_dir,
        params.agent_type,
        params.working_dir,
        params.config_values.unwrap_or_default(),
    )
    .await
    .map_err(AppCommandError::from)?;
    Ok(Json(snapshot))
}

pub async fn acp_cancel(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpConnectionIdParams>,
) -> Result<Json<()>, AppCommandError> {
    let manager = &state.connection_manager;
    manager
        .cancel(&state.db.conn, &params.connection_id)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

pub async fn acp_fork(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpForkParams>,
) -> Result<Json<ForkResultInfo>, AppCommandError> {
    let manager = &state.connection_manager;
    let result = manager
        .fork_session(
            &state.db,
            &params.connection_id,
            params.conversation_id,
            params.folder_id,
            params.fork_from_turn_id,
        )
        .await
        // 轮次进行中是 409，和 `acp_prompt` 一样由 `From<AcpError>` 给出。
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpStopAsyncTaskParams {
    pub connection_id: String,
    pub task_id: String,
}

/// `Ok(false)` = the adapter declined to stop the task — a real answer, not a
/// failure, so it is a 200 with `false` rather than an error status.
pub async fn acp_stop_async_task(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpStopAsyncTaskParams>,
) -> Result<Json<bool>, AppCommandError> {
    let stopped = state
        .connection_manager
        .stop_async_task(&params.connection_id, &params.task_id)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(stopped))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpRespondPermissionParams {
    pub connection_id: String,
    pub request_id: String,
    pub option_id: String,
}

pub async fn acp_respond_permission(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpRespondPermissionParams>,
) -> Result<Json<()>, AppCommandError> {
    let manager = &state.connection_manager;
    manager
        .respond_permission(&params.connection_id, &params.request_id, &params.option_id)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAnswerQuestionParams {
    pub connection_id: String,
    pub question_id: String,
    pub answer: crate::acp::question::QuestionAnswer,
}

pub async fn acp_answer_question(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpAnswerQuestionParams>,
) -> Result<Json<()>, AppCommandError> {
    let manager = &state.connection_manager;
    manager
        .answer_question(&params.connection_id, &params.question_id, params.answer)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAnswerPlanApprovalParams {
    pub connection_id: String,
    pub approval_id: String,
    pub answer: crate::acp::plan_approval::PlanApprovalAnswer,
}

pub async fn acp_answer_plan_approval(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpAnswerPlanApprovalParams>,
) -> Result<Json<()>, AppCommandError> {
    let manager = &state.connection_manager;
    manager
        .answer_plan_approval(&params.connection_id, &params.approval_id, params.answer)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

pub async fn acp_list_connections(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<ConnectionInfo>>, AppCommandError> {
    let manager = &state.connection_manager;
    let result = manager.list_connections().await;
    Ok(Json(result))
}

/// Cowork fork: see `ConnectionManager::list_background_pending`.
pub async fn acp_list_background_pending(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<crate::acp::types::BackgroundPendingEntry>>, AppCommandError> {
    let manager = &state.connection_manager;
    Ok(Json(
        manager
            .list_background_pending_with_uncertain(&state.event_broadcaster)
            .await,
    ))
}

/// Cowork 加的（#707）：见 `ConnectionManager::list_awaiting_user`。
pub async fn acp_list_awaiting_user(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<crate::acp::types::AwaitingUserEntry>>, AppCommandError> {
    Ok(Json(state.connection_manager.list_awaiting_user().await))
}

/// Cowork 加的（#2243）：给控制面的通知服务看每个活着的顶层会话现在的样子，
/// 见 `commands::notify_sights`。只读，不带正文。
pub async fn cowork_notify_sights(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<crate::commands::notify_sights::NotifySights>, AppCommandError> {
    crate::commands::notify_sights::cowork_notify_sights_core(
        &state.connection_manager,
        &state.db.conn,
    )
    .await
    .map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpGetSessionSnapshotParams {
    pub connection_id: String,
}

pub async fn acp_get_session_snapshot(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpGetSessionSnapshotParams>,
) -> Result<Json<Option<crate::acp::LiveSessionSnapshot>>, AppCommandError> {
    let snap = acp_commands::acp_get_session_snapshot_core(
        &state.connection_manager,
        &params.connection_id,
    )
    .await
    .map_err(AppCommandError::from)?;
    Ok(Json(snap))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpGetSessionSnapshotByConversationParams {
    pub conversation_id: i32,
}

pub async fn acp_get_session_snapshot_by_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpGetSessionSnapshotByConversationParams>,
) -> Result<Json<Option<crate::acp::LiveSessionSnapshot>>, AppCommandError> {
    let snap = acp_commands::acp_get_session_snapshot_by_conversation_core(
        &state.connection_manager,
        params.conversation_id,
    )
    .await
    .map_err(AppCommandError::from)?;
    Ok(Json(snap))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpFindConnectionForConversationParams {
    pub conversation_id: i32,
    /// Optional session id (`external_id`) fallback, matched (with `agent_type`)
    /// when no live connection is bound to `conversation_id` yet (pre-first-
    /// prompt window).
    #[serde(default)]
    pub session_id: Option<String>,
    pub agent_type: AgentType,
}

pub async fn acp_find_connection_for_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpFindConnectionForConversationParams>,
) -> Result<Json<Option<crate::acp::ConversationConnectionInfo>>, AppCommandError> {
    let info = acp_commands::acp_find_connection_for_conversation_core(
        &state.connection_manager,
        &state.db.conn,
        params.conversation_id,
        params.session_id.as_deref(),
        params.agent_type,
    )
    .await
    .map_err(AppCommandError::from)?;
    Ok(Json(info))
}

// --- Pattern B+: Core function handlers ---

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpUpdateAgentPreferencesParams {
    pub agent_type: AgentType,
    pub enabled: bool,
    pub env: BTreeMap<String, String>,
    pub config_json: Option<String>,
    pub codex_auth_json: Option<String>,
    pub codex_config_toml: Option<String>,
    /// Cowork fork: only a 0.40 frontend sends it (`legacy_client`).
    #[serde(default)]
    pub opencode_auth_json: Option<String>,
}

pub async fn acp_update_agent_preferences(
    Extension(state): Extension<Arc<AppState>>,
    Json(mut params): Json<AcpUpdateAgentPreferencesParams>,
) -> Result<Json<usize>, AppCommandError> {
    crate::legacy_client::refuse_opencode_auth(params.opencode_auth_json.as_deref())?;
    let db = &state.db;
    let emitter = state.emitter.clone();
    crate::cowork::restore_agent_write(
        db,
        params.agent_type,
        None,
        crate::cowork::AgentWrite {
            env: Some(&mut params.env),
            config_json: Some(&mut params.config_json),
            codex_auth_json: Some(&mut params.codex_auth_json),
            codex_config_toml: Some(&mut params.codex_config_toml),
            ..Default::default()
        },
    )
    .await?;
    let affected = acp_commands::acp_update_agent_preferences_and_refresh(
        params.agent_type,
        params.enabled,
        params.env,
        params.config_json,
        params.codex_auth_json,
        params.codex_config_toml,
        db,
        &state.connection_manager,
        &state.data_dir,
        &emitter,
    )
    .await
    .map_err(AppCommandError::from)?;
    Ok(Json(affected))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpUpdateAgentEnvParams {
    pub agent_type: AgentType,
    pub enabled: bool,
    pub env: BTreeMap<String, String>,
    pub model_provider_id: Option<i32>,
}

pub async fn acp_update_agent_env(
    Extension(state): Extension<Arc<AppState>>,
    Json(mut params): Json<AcpUpdateAgentEnvParams>,
) -> Result<Json<usize>, AppCommandError> {
    let db = &state.db;
    let emitter = state.emitter.clone();
    crate::cowork::restore_agent_write(
        db,
        params.agent_type,
        Some(params.model_provider_id),
        crate::cowork::AgentWrite {
            env: Some(&mut params.env),
            ..Default::default()
        },
    )
    .await?;
    let affected = acp_commands::acp_update_agent_env_and_refresh(
        params.agent_type,
        params.enabled,
        params.env,
        params.model_provider_id,
        db,
        &state.connection_manager,
        &state.data_dir,
        &emitter,
    )
    .await
    .map_err(AppCommandError::from)?;
    Ok(Json(affected))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpUpdateAgentConfigParams {
    pub agent_type: AgentType,
    pub config_json: Option<String>,
    pub system_instructions_content: Option<String>,
    #[serde(default)]
    pub system_instructions_file_path: Option<String>,
    pub codex_auth_json: Option<String>,
    pub codex_config_toml: Option<String>,
    #[serde(default)]
    pub codex_config_toml_baseline: Option<String>,
    pub codex_model_catalog: Option<String>,
    pub codex_sandbox: Option<crate::acp::types::CodexSandboxStructuredConfig>,
    pub grok_config_toml: Option<String>,
    pub grok_structured: Option<crate::acp::types::GrokStructuredConfig>,
    pub cursor_cli_config_json: Option<String>,
    pub cursor_structured: Option<crate::acp::types::CursorStructuredConfig>,
    /// Cowork fork: the file `config_json` was loaded from. Claude Code reads
    /// another one once ccr is switched on or off.
    #[serde(default)]
    pub config_file_path: Option<String>,
    /// Cowork fork: only a 0.40 frontend sends it (`legacy_client`).
    #[serde(default)]
    pub opencode_auth_json: Option<String>,
}

pub async fn acp_update_agent_config(
    Extension(state): Extension<Arc<AppState>>,
    Json(mut params): Json<AcpUpdateAgentConfigParams>,
) -> Result<Json<usize>, AppCommandError> {
    crate::legacy_client::refuse_opencode_auth(params.opencode_auth_json.as_deref())?;
    if params.agent_type == AgentType::ClaudeCode && params.config_json.is_some() {
        crate::commands::claude_settings::check_page_file(
            &state.db.conn,
            params.config_file_path.as_deref(),
        )
        .await?;
    }
    let emitter = state.emitter.clone();
    crate::cowork::restore_agent_write(
        &state.db,
        params.agent_type,
        None,
        crate::cowork::AgentWrite {
            config_json: Some(&mut params.config_json),
            codex_auth_json: Some(&mut params.codex_auth_json),
            codex_config_toml: Some(&mut params.codex_config_toml),
            codex_model_catalog: Some(&mut params.codex_model_catalog),
            grok_config_toml: Some(&mut params.grok_config_toml),
            grok_structured: Some(&mut params.grok_structured),
            cursor_cli_config_json: Some(&mut params.cursor_cli_config_json),
            ..Default::default()
        },
    )
    .await?;
    let affected = acp_commands::acp_update_agent_config_and_refresh(
        params.agent_type,
        params.config_json,
        crate::cowork::instructions_write(params.system_instructions_content),
        crate::cowork::instructions_write(params.system_instructions_file_path),
        params.codex_auth_json,
        params.codex_config_toml,
        params.codex_config_toml_baseline,
        params.codex_model_catalog,
        params.codex_sandbox,
        params.grok_config_toml,
        params.grok_structured,
        params.cursor_cli_config_json,
        params.cursor_structured,
        &state.db,
        &state.connection_manager,
        &state.data_dir,
        &emitter,
    )
    .await
    .map_err(AppCommandError::from)?;
    Ok(Json(affected))
}

/// Optional live personal access token from the Qoder settings form, forwarded
/// so the `status` probe reports on what's on screen.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct QoderProbeParams {
    pub personal_access_token: Option<String>,
}

pub async fn acp_qoder_auth_status(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<QoderProbeParams>,
) -> Result<Json<crate::acp::types::QoderAuthStatus>, AppCommandError> {
    Ok(Json(
        acp_commands::acp_qoder_auth_status_core(
            &state.db,
            crate::cowork::probe_key(params.personal_access_token),
        )
        .await,
    ))
}

/// Optional live API key from the Cursor settings form, forwarded so the
/// `status` / `models` probes test what's on screen (empty ⇒ browser-login).
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CursorProbeParams {
    pub api_key: Option<String>,
}

pub async fn acp_cursor_auth_status(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CursorProbeParams>,
) -> Result<Json<crate::acp::types::CursorAuthStatus>, AppCommandError> {
    Ok(Json(
        acp_commands::acp_cursor_auth_status_core(&state.db, crate::cowork::probe_key(params.api_key))
            .await,
    ))
}

pub async fn acp_claude_ccr_status(
) -> Result<Json<crate::acp::types::ClaudeCcrStatus>, AppCommandError> {
    Ok(Json(acp_commands::acp_claude_ccr_status_core()))
}

pub async fn acp_cursor_list_models(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CursorProbeParams>,
) -> Result<Json<crate::acp::types::CursorModelsResult>, AppCommandError> {
    Ok(Json(
        acp_commands::acp_cursor_list_models_core(&state.db, crate::cowork::probe_key(params.api_key))
            .await,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpUpdateHermesConfigParams {
    pub provider: String,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub raw_config_yaml: Option<String>,
}

pub async fn acp_update_hermes_config(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpUpdateHermesConfigParams>,
) -> Result<Json<()>, AppCommandError> {
    let emitter = state.emitter.clone();
    let api_key = crate::cowork::restore_saved_key(params.api_key, || {
        acp_commands::stored_hermes_api_key(&params.provider)
    })?;
    acp_commands::acp_update_hermes_config_core(
        acp_commands::HermesConfigUpdate {
            provider: params.provider,
            api_key,
            model: params.model,
            base_url: params.base_url,
            raw_config_yaml: params.raw_config_yaml,
        },
        &emitter,
    )
    .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpUpdateKimiCodeConfigParams {
    pub mode: String,
    #[serde(default)]
    pub interface_type: Option<String>,
    #[serde(default)]
    pub auth_type: Option<String>,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub max_context_size: Option<i64>,
    #[serde(default)]
    pub vertex_project: Option<String>,
    #[serde(default)]
    pub vertex_location: Option<String>,
    #[serde(default)]
    pub raw_config_toml: Option<String>,
    #[serde(default)]
    pub reasoning_enabled: Option<bool>,
    #[serde(default)]
    pub always_thinking: Option<bool>,
    #[serde(default)]
    pub support_efforts: Option<Vec<String>>,
    #[serde(default)]
    pub default_effort: Option<String>,
}

#[derive(Deserialize)]
pub struct AcpUpdateClaudeModelPickerParams {
    pub models: Vec<String>,
}

pub async fn acp_update_claude_model_picker(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpUpdateClaudeModelPickerParams>,
) -> Result<Json<usize>, AppCommandError> {
    let affected = acp_commands::acp_update_claude_model_picker_core(
        params.models,
        &state.db,
        &state.connection_manager,
        &state.data_dir,
    )
    .await
    .map_err(AppCommandError::from)?;
    Ok(Json(affected))
}

pub async fn acp_update_kimi_code_config(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpUpdateKimiCodeConfigParams>,
) -> Result<Json<usize>, AppCommandError> {
    let emitter = state.emitter.clone();
    let affected = acp_commands::acp_update_kimi_code_config_and_refresh(
        acp_commands::KimiCodeConfigUpdate {
            mode: params.mode,
            interface_type: params.interface_type,
            auth_type: params.auth_type,
            base_url: params.base_url,
            api_key: params.api_key,
            model: params.model,
            max_context_size: params.max_context_size,
            vertex_project: params.vertex_project,
            vertex_location: params.vertex_location,
            raw_config_toml: params.raw_config_toml,
            reasoning_enabled: params.reasoning_enabled,
            always_thinking: params.always_thinking,
            support_efforts: params.support_efforts,
            default_effort: params.default_effort,
        },
        &state.db,
        &state.connection_manager,
        &state.data_dir,
        &emitter,
    )
    .await
    .map_err(AppCommandError::from)?;
    Ok(Json(affected))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpUpdatePiConfigParams {
    pub provider: String,
    pub model: String,
    #[serde(default)]
    pub thinking_level: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub custom_base_url: Option<String>,
    #[serde(default)]
    pub custom_api: Option<String>,
    #[serde(default)]
    pub model_reasoning: Option<acp_commands::PiModelReasoningSpec>,
    #[serde(default)]
    pub custom_models: Option<Vec<String>>,
}

pub async fn acp_update_pi_config(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpUpdatePiConfigParams>,
) -> Result<Json<()>, AppCommandError> {
    let emitter = state.emitter.clone();
    acp_commands::acp_update_pi_config_core(
        acp_commands::PiConfigUpdate {
            provider: params.provider,
            model: params.model,
            thinking_level: params.thinking_level,
            api_key: params.api_key,
            custom_base_url: params.custom_base_url,
            custom_api: params.custom_api,
            model_reasoning: params.model_reasoning,
            custom_models: params.custom_models,
        },
        &state.db,
        &emitter,
    )
    .await
    .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

pub async fn acp_load_pi_config(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<acp_commands::PiConfigProjection>, AppCommandError> {
    let config = acp_commands::load_pi_config_for_db(&state.db)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(config))
}

pub async fn acp_list_pi_model_capabilities(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<acp_commands::PiModelCatalog>, AppCommandError> {
    Ok(Json(
        acp_commands::list_pi_model_catalog_core(&state.db, &state.data_dir).await,
    ))
}

pub async fn acp_load_deepseek_routes(
) -> Result<Json<deepseek_settings_commands::DeepSeekRoutes>, AppCommandError> {
    Ok(Json(deepseek_settings_commands::load_deepseek_routes_core()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpUpdateDeepSeekRoutesParams {
    /// The `llm-pi-ai` section as YAML text; empty removes it.
    #[serde(default)]
    pub yaml: String,
}

pub async fn acp_update_deepseek_routes(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpUpdateDeepSeekRoutesParams>,
) -> Result<Json<()>, AppCommandError> {
    let emitter = state.emitter.clone();
    deepseek_settings_commands::update_deepseek_routes_core(&params.yaml, &emitter)
        .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpValidatePiCommandParams {
    pub command: String,
}

pub async fn acp_validate_pi_command(
    Json(params): Json<AcpValidatePiCommandParams>,
) -> Result<Json<acp_commands::PiCommandValidation>, AppCommandError> {
    Ok(Json(acp_commands::acp_validate_pi_command_core(
        params.command,
    )))
}

pub async fn acp_sync_antigravity_settings(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<crate::acp::connection::AntigravitySyncReport>, AppCommandError> {
    let result = acp_commands::acp_sync_antigravity_settings_core(&state.db)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAntigravityLoginStartParams {
    pub method_id: String,
}

pub async fn acp_antigravity_login_start(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpAntigravityLoginStartParams>,
) -> Result<Json<crate::acp::antigravity_login::AntigravityLoginStart>, AppCommandError> {
    let result = acp_commands::acp_antigravity_login_start_core(&state.db, params.method_id)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAntigravityLoginFinishParams {
    pub handle: String,
    pub redirect: String,
}

pub async fn acp_antigravity_login_finish(
    Json(params): Json<AcpAntigravityLoginFinishParams>,
) -> Result<Json<crate::acp::antigravity_login::AntigravityLoginOutcome>, AppCommandError> {
    let result = acp_commands::acp_antigravity_login_finish_core(params.handle, params.redirect)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAntigravityLoginCancelParams {
    pub handle: String,
}

pub async fn acp_antigravity_login_cancel(
    Json(params): Json<AcpAntigravityLoginCancelParams>,
) -> Result<Json<()>, AppCommandError> {
    acp_commands::acp_antigravity_login_cancel_core(params.handle)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

pub async fn acp_antigravity_sign_out(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<crate::acp::connection::AntigravitySyncReport>, AppCommandError> {
    let result = acp_commands::acp_antigravity_sign_out_core(&state.db, &state.connection_manager)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPiProjectTrustStateParams {
    pub workspace: String,
}

pub async fn acp_pi_project_trust_state(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpPiProjectTrustStateParams>,
) -> Result<Json<acp_commands::PiProjectTrustState>, AppCommandError> {
    let result = acp_commands::acp_pi_project_trust_state_core(&state.db, params.workspace)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPiSetProjectTrustParams {
    pub workspace: String,
    /// `null` clears codeg's entry for this exact folder (revoke), rather than
    /// recording a verdict — matching the command's `Option<bool>`.
    #[serde(default)]
    pub trusted: Option<bool>,
}

pub async fn acp_pi_set_project_trust(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpPiSetProjectTrustParams>,
) -> Result<Json<()>, AppCommandError> {
    acp_commands::acp_pi_set_project_trust_core(&state.db, params.workspace, params.trusted)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPiAcknowledgeProjectTrustParams {
    pub workspace: String,
}

pub async fn acp_pi_acknowledge_project_trust(
    Json(params): Json<AcpPiAcknowledgeProjectTrustParams>,
) -> Result<Json<()>, AppCommandError> {
    acp_commands::acp_pi_acknowledge_project_trust_core(params.workspace)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

pub async fn acp_pi_list_trust_entries(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<acp_commands::PiTrustEntry>>, AppCommandError> {
    let result = acp_commands::acp_pi_list_trust_entries_core(&state.db)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpDownloadAgentBinaryParams {
    pub agent_type: AgentType,
    #[serde(default)]
    pub version: Option<String>,
    pub task_id: String,
}

pub async fn acp_download_agent_binary(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpDownloadAgentBinaryParams>,
) -> Result<Json<()>, AppCommandError> {
    run_detached(async move {
        let emitter = state.emitter.clone();
        acp_commands::acp_download_agent_binary_core(
            params.agent_type,
            params.version,
            params.task_id,
            &emitter,
        )
        .await
        .map_err(AppCommandError::from)
    })
    .await?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpUpdateSystemAgentParams {
    pub agent_type: AgentType,
    pub task_id: String,
}

pub async fn acp_update_system_agent(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpUpdateSystemAgentParams>,
) -> Result<Json<Option<String>>, AppCommandError> {
    let version = run_detached(async move {
        let emitter = state.emitter.clone();
        acp_commands::acp_update_system_agent_core(
            params.agent_type,
            params.task_id,
            &state.db,
            &emitter,
        )
        .await
        .map_err(AppCommandError::from)
    })
    .await?;
    Ok(Json(version))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpInstallUvToolParams {
    pub task_id: String,
}

pub async fn acp_install_uv_tool(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpInstallUvToolParams>,
) -> Result<Json<()>, AppCommandError> {
    run_detached(async move {
        let emitter = state.emitter.clone();
        acp_commands::acp_install_uv_tool_core(params.task_id, &emitter)
            .await
            .map_err(AppCommandError::from)
    })
    .await?;
    Ok(Json(()))
}

pub async fn acp_detect_agent_local_version(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AgentTypeParams>,
) -> Result<Json<Option<String>>, AppCommandError> {
    let db = &state.db;
    let emitter = state.emitter.clone();
    let result =
        acp_commands::acp_detect_agent_local_version_core(params.agent_type, &db.conn, &emitter)
            .await
            .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

pub async fn acp_fetch_agent_latest_release(
    Json(params): Json<AgentTypeParams>,
) -> Result<Json<Option<crate::acp::latest_release::AgentLatestRelease>>, AppCommandError> {
    let result = acp_commands::acp_fetch_agent_latest_release_core(params.agent_type)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPrepareNpxAgentParams {
    pub agent_type: AgentType,
    pub registry_version: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub clean_first: bool,
    pub task_id: String,
}

/// Run an agent install/uninstall to completion even if the request goes away.
///
/// axum drops a handler's future when the client disconnects (a proxy timeout,
/// a flaky network), which would stop npm midway — after a renamed package's
/// old copy was already removed and before the new one is in, leaving the
/// agent not installed at all. A spawned task is not cancelled with the
/// request, and progress still reaches the UI through the task's events.
///
/// Every install goes through here: `acp::running_installs` frees the slot
/// when the future is dropped, and an npm left running without its slot would
/// let a second one start beside it.
async fn run_detached<T: Send + 'static>(
    work: impl std::future::Future<Output = Result<T, AppCommandError>> + Send + 'static,
) -> Result<T, AppCommandError> {
    tokio::spawn(work)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?
}

pub async fn acp_prepare_npx_agent(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpPrepareNpxAgentParams>,
) -> Result<Json<String>, AppCommandError> {
    let result = run_detached(async move {
        let emitter = state.emitter.clone();
        acp_commands::acp_prepare_npx_agent_core(
            params.agent_type,
            params.registry_version,
            params.version,
            params.clean_first,
            params.task_id,
            &state.db,
            &emitter,
        )
        .await
        .map_err(AppCommandError::from)
    })
    .await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpUninstallAgentParams {
    pub agent_type: AgentType,
    pub task_id: String,
}

pub async fn acp_uninstall_agent(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpUninstallAgentParams>,
) -> Result<Json<()>, AppCommandError> {
    run_detached(async move {
        let emitter = state.emitter.clone();
        acp_commands::acp_uninstall_agent_core(
            params.agent_type,
            params.task_id,
            &state.db,
            &emitter,
        )
        .await
        .map_err(AppCommandError::from)
    })
    .await?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPiBinaryParams {
    pub task_id: String,
}

pub async fn acp_install_pi_binary(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpPiBinaryParams>,
) -> Result<Json<()>, AppCommandError> {
    run_detached(async move {
        let emitter = state.emitter.clone();
        acp_commands::acp_install_pi_binary_core(params.task_id, &emitter)
            .await
            .map_err(AppCommandError::from)
    })
    .await?;
    Ok(Json(()))
}

pub async fn acp_uninstall_pi_binary(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpPiBinaryParams>,
) -> Result<Json<()>, AppCommandError> {
    run_detached(async move {
        let emitter = state.emitter.clone();
        acp_commands::acp_uninstall_pi_binary_core(params.task_id, &emitter)
            .await
            .map_err(AppCommandError::from)
    })
    .await?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpReorderAgentsParams {
    pub agent_types: Vec<AgentType>,
}

pub async fn acp_reorder_agents(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpReorderAgentsParams>,
) -> Result<Json<()>, AppCommandError> {
    let db = &state.db;
    let emitter = state.emitter.clone();
    acp_commands::acp_reorder_agents_core(&params.agent_types, db, &emitter)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

pub async fn opencode_list_plugins() -> Result<Json<PluginList>, AppCommandError> {
    let result = acp_commands::opencode_list_plugins_core()
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpencodeProviderCatalogParams {
    #[serde(default)]
    pub force_refresh: Option<bool>,
}

pub async fn opencode_provider_catalog(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<OpencodeProviderCatalogParams>,
) -> Result<Json<Vec<crate::acp::opencode_catalog::CatalogProvider>>, AppCommandError> {
    let catalog = acp_commands::opencode_provider_catalog_core(
        &state.data_dir,
        params.force_refresh.unwrap_or(false),
    )
    .await;
    Ok(Json(catalog))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexBundledCatalogParams {
    #[serde(default)]
    pub force_refresh: Option<bool>,
}

pub async fn codex_bundled_catalog(
    Extension(_state): Extension<Arc<AppState>>,
    Json(params): Json<CodexBundledCatalogParams>,
) -> Result<Json<Vec<serde_json::Value>>, AppCommandError> {
    Ok(Json(
        acp_commands::codex_bundled_catalog_core(params.force_refresh.unwrap_or(false)).await,
    ))
}

/// Wrapper matching the Tauri commands' single `params` argument.
#[derive(Deserialize)]
pub struct CodexCatalogRequestBody {
    pub params: crate::commands::codex_catalog::CodexCatalogRequestParams,
}

#[derive(Deserialize)]
pub struct CodexPlanPreviewBody {
    pub params: crate::commands::codex_catalog::CodexPlanPreviewParams,
}

pub async fn codex_catalog_plan_preview(
    Json(body): Json<CodexPlanPreviewBody>,
) -> Result<Json<crate::acp::codex_catalog_commit::PlanPreview>, AppCommandError> {
    crate::commands::codex_catalog::codex_catalog_plan_preview_core(body.params)
        .await
        .map(Json)
}

pub async fn codex_fetch_endpoint_catalog(
    Extension(state): Extension<Arc<AppState>>,
    Json(body): Json<CodexCatalogRequestBody>,
) -> Result<Json<crate::commands::codex_catalog::CodexEndpointCatalogView>, AppCommandError> {
    crate::commands::codex_catalog::codex_fetch_endpoint_catalog_core(&state.db, body.params)
        .await
        .map(Json)
}

pub async fn codex_endpoint_catalog_published(
    Extension(state): Extension<Arc<AppState>>,
    Json(body): Json<CodexCatalogRequestBody>,
) -> Result<Json<crate::commands::codex_catalog::CatalogLookup>, AppCommandError> {
    crate::commands::codex_catalog::codex_endpoint_catalog_published_core(&state.db, body.params)
        .await
        .map(Json)
}

pub async fn codex_endpoint_catalog_cached(
    Extension(state): Extension<Arc<AppState>>,
    Json(body): Json<CodexCatalogRequestBody>,
) -> Result<Json<crate::commands::codex_catalog::CatalogLookup>, AppCommandError> {
    crate::commands::codex_catalog::codex_endpoint_catalog_cached_core(&state.db, body.params)
        .await
        .map(Json)
}

pub async fn codex_endpoint_catalog_status(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<crate::commands::codex_catalog::CodexCatalogStatus>, AppCommandError> {
    crate::commands::codex_catalog::codex_endpoint_catalog_status_core(&state.db)
        .await
        .map(Json)
}

pub async fn codex_refresh_endpoint_catalog(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<crate::commands::codex_catalog::CodexCatalogStatus>, AppCommandError> {
    let emitter = state.emitter.clone();
    crate::commands::codex_catalog::codex_refresh_endpoint_catalog_core(&state.db, &emitter)
        .await
        .map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpencodePluginSpecParams {
    pub spec: String,
}

pub async fn opencode_add_plugin(
    Json(params): Json<OpencodePluginSpecParams>,
) -> Result<Json<PluginList>, AppCommandError> {
    let result = acp_commands::opencode_add_plugin_core(params.spec)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

pub async fn opencode_remove_plugin(
    Json(params): Json<OpencodePluginSpecParams>,
) -> Result<Json<PluginList>, AppCommandError> {
    let result = acp_commands::opencode_remove_plugin_core(params.spec)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

pub async fn codex_request_device_code(
) -> Result<Json<acp_commands::CodexDeviceCodeResponse>, AppCommandError> {
    let result = acp_commands::codex_request_device_code_core()
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexPollDeviceCodeParams {
    pub device_auth_id: String,
    pub user_code: String,
}

pub async fn codex_poll_device_code(
    Json(params): Json<CodexPollDeviceCodeParams>,
) -> Result<Json<acp_commands::CodexDeviceCodePollResult>, AppCommandError> {
    let result = acp_commands::codex_poll_device_code_core(params.device_auth_id, params.user_code)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// Custom ACP agents (user-registered). See `commands::custom_agents`.
// ---------------------------------------------------------------------------

pub async fn acp_list_custom_agents(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<custom_agent_commands::CustomAgentInfo>>, AppCommandError> {
    let result = custom_agent_commands::acp_list_custom_agents_core(&state.db)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

/// Wrapper matching the Tauri command's single `params` argument — the shared
/// frontend client sends the same body to both runtimes.
#[derive(Deserialize)]
pub struct AcpSaveCustomAgentBody {
    pub params: custom_agent_commands::SaveCustomAgentParams,
}

pub async fn acp_save_custom_agent(
    Extension(state): Extension<Arc<AppState>>,
    Json(body): Json<AcpSaveCustomAgentBody>,
) -> Result<Json<()>, AppCommandError> {
    let emitter = state.emitter.clone();
    custom_agent_commands::acp_save_custom_agent_params_core(body.params, &state.db, &emitter)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpDeleteCustomAgentParams {
    pub registry_id: String,
    #[serde(default)]
    pub delete_transcripts: bool,
}

pub async fn acp_delete_custom_agent(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpDeleteCustomAgentParams>,
) -> Result<Json<()>, AppCommandError> {
    let emitter = state.emitter.clone();
    custom_agent_commands::acp_delete_custom_agent_core(
        params.registry_id,
        params.delete_transcripts,
        &state.db,
        &emitter,
    )
    .await
    .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

pub async fn acp_fetch_registry_catalog(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<crate::acp::remote_registry::RegistryCatalogAgent>>, AppCommandError> {
    let result = custom_agent_commands::acp_fetch_registry_catalog_core(&state.db)
        .await
        .map_err(AppCommandError::from)?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAddRegistryAgentParams {
    pub registry_id: String,
    #[serde(default)]
    pub distribution_kind: Option<String>,
}

pub async fn acp_add_registry_agent(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpAddRegistryAgentParams>,
) -> Result<Json<()>, AppCommandError> {
    let emitter = state.emitter.clone();
    custom_agent_commands::acp_add_registry_agent_core(
        params.registry_id,
        params.distribution_kind,
        &state.db,
        &emitter,
    )
    .await
    .map_err(AppCommandError::from)?;
    Ok(Json(()))
}

pub async fn acp_current_platform() -> Json<String> {
    Json(custom_agent_commands::acp_current_platform_core())
}

#[cfg(test)]
mod tests {

    use super::*;
    use crate::app_error::AppErrorCode;

    use crate::acp::agent_mentions::append_agent_routes;

    /// #201: deleting a live conversation disconnects it server-side, then the
    /// client's tab close disconnects the same id again. That second call must
    /// succeed (HTTP 200), not surface `ConnectionNotFound` as a 500.
    #[tokio::test]
    async fn disconnect_of_an_unknown_connection_succeeds() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let dir = tempfile::tempdir().unwrap();
        let state = Arc::new(AppState::new_for_test(db, dir.path().to_path_buf()));
        let params: AcpDisconnectParams =
            serde_json::from_value(serde_json::json!({ "connectionId": "already-gone" })).unwrap();
        let result = acp_disconnect(Extension(state), Json(params)).await;
        assert!(result.is_ok(), "expected Ok, got {:?}", result.err());
    }

    /// 对已经断开（或从没有过）的连接回应权限请求，是调用方的事：404，
    /// message 照旧是 `connection not found: …`（前端按这段文字认）。
    #[tokio::test]
    async fn responding_to_a_missing_connection_is_404() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let dir = tempfile::tempdir().unwrap();
        let state = Arc::new(AppState::new_for_test(db, dir.path().to_path_buf()));
        let params: AcpRespondPermissionParams = serde_json::from_value(serde_json::json!({
            "connectionId": "gone-1",
            "requestId": "r1",
            "optionId": "allow"
        }))
        .unwrap();
        let err = acp_respond_permission(Extension(state), Json(params))
            .await
            .expect_err("no such connection");
        assert_eq!(err.code, AppErrorCode::NotFound, "{err:?}");
        assert_eq!(err.message, "connection not found: gone-1");
        assert_eq!(
            axum::response::IntoResponse::into_response(err).status(),
            axum::http::StatusCode::NOT_FOUND
        );
    }

    /// 不合法的技能 id 是坏输入：400。
    #[tokio::test]
    async fn reading_a_skill_with_a_bad_id_is_400() {
        let tmp = tempfile::tempdir().unwrap();
        let params: AcpReadAgentSkillParams = serde_json::from_value(serde_json::json!({
            "agentType": "zcode",
            "scope": "project",
            "skillId": "../x",
            "workspacePath": tmp.path().to_string_lossy(),
        }))
        .unwrap();
        let err = acp_read_agent_skill(Json(params))
            .await
            .expect_err("bad skill id");
        assert_eq!(err.code, AppErrorCode::InvalidInput, "{err:?}");
        assert_eq!(
            axum::response::IntoResponse::into_response(err).status(),
            axum::http::StatusCode::BAD_REQUEST
        );
    }

    /// The editor reopens what it just saved from this response, so the web
    /// endpoint must return the saved item as the desktop command does.
    #[tokio::test]
    async fn skill_save_returns_the_item_the_web_editor_needs() {
        let tmp = tempfile::tempdir().unwrap();
        let params = serde_json::from_value(serde_json::json!({
            "agentType": "zcode",
            "scope": "project",
            "skillId": "web-skill",
            "content": "---\nname: web-skill\ndescription: Test\n---\nbody",
            "workspacePath": tmp.path().to_string_lossy(),
            "layout": "markdown_file"
        }))
        .unwrap();
        let response = acp_save_agent_skill(Json(params)).await.unwrap();
        let value = serde_json::to_value(response.0).unwrap();
        assert_eq!(value["id"], "web-skill");
        assert_eq!(value["scope"], "project");
        assert_eq!(value["layout"], "skill_directory");
        assert_eq!(value["description"], "Test");
        let directory = tmp.path().join(".zcode/skills/web-skill");
        assert_eq!(
            std::path::Path::new(value["path"].as_str().unwrap()),
            directory
        );
        assert!(std::fs::read_to_string(directory.join("SKILL.md"))
            .unwrap()
            .ends_with("body"));
    }

    #[test]
    fn prompt_params_deserialize_camel_case_fields() {
        let params: AcpPromptParams = serde_json::from_value(serde_json::json!({
            "connectionId": "conn-1",
            "blocks": [{"type": "text", "text": "delegate this"}],
            "folderId": 7,
            "conversationId": 9,
            "clientMessageId": "optimistic-1"
        }))
        .unwrap();

        assert_eq!(params.connection_id, "conn-1");
        assert_eq!(params.folder_id, Some(7));
        assert_eq!(params.client_message_id.as_deref(), Some("optimistic-1"));
    }

    #[test]
    fn an_older_clients_agent_mentions_sidecar_is_ignored_not_rejected() {
        // The sidecar was removed; a client that still posts it must keep
        // working, since routing now comes from the prompt's own visible link.
        let params: AcpPromptParams = serde_json::from_value(serde_json::json!({
            "connectionId": "conn-1",
            "blocks": [{
                "type": "text",
                "text": "ask [@Antigravity](codeg://agent/antigravity)"
            }],
            "agentMentions": [{"agentType": "codex", "proof": "whatever"}]
        }))
        .expect("an unknown field must not fail the request");

        let mut blocks = params.blocks;
        append_agent_routes(&mut blocks, true);

        // The frame follows the VISIBLE link, so the stale sidecar's `codex`
        // has no effect either way.
        assert_eq!(blocks.len(), 2);
        let crate::acp::types::PromptInputBlock::Text { text } = &blocks[1] else {
            panic!("expected a routing text block");
        };
        assert!(text.contains(r#"{"agentType":"antigravity"}"#));
        assert!(!text.contains("codex"));
    }

    // Hermes 有自己的保存接口。下面几条照设置页的路走：读一遍列表，按框里显示的
    // 存回去，比磁盘上的原文。

    const HERMES_ENV: &str =
        "# mine\nexport ANTHROPIC_API_KEY=\"lab-hermes-old\"\nGLM_API_KEY=lab-zai\n";
    const HERMES_YAML: &str = "model:\n  default: lab-model\n  provider: anthropic\n";
    const HERMES_CUSTOM_YAML: &str = "model:\n  default: lab-model\n  provider: custom:codeg\nproviders:\n  codeg:\n    base_url: https://gw.example.test/v1\n    api_key: lab-inline-old\n";

    struct HermesPage {
        state: Arc<AppState>,
        home: std::path::PathBuf,
    }

    impl HermesPage {
        async fn shown(&self) -> serde_json::Value {
            let Json(agents) = acp_list_agents(Extension(self.state.clone()))
                .await
                .unwrap();
            let hermes = agents
                .into_iter()
                .find(|a| a.agent_type == AgentType::Hermes)
                .unwrap();
            serde_json::from_str(&hermes.config_json.unwrap()).unwrap()
        }

        /// 按框里显示的存，`change` 是人改过的那几项。
        async fn save(&self, change: serde_json::Value) -> Result<(), AppCommandError> {
            let shown = self.shown().await;
            let mut body = serde_json::json!({
                "provider": shown["provider"],
                "apiKey": shown["apiKey"],
                "model": shown["model"],
                "baseUrl": shown["baseUrl"],
            });
            for (name, value) in change.as_object().unwrap() {
                body[name] = value.clone();
            }
            let params = serde_json::from_value(body).unwrap();
            acp_update_hermes_config(Extension(self.state.clone()), Json(params))
                .await
                .map(|_| ())
        }

        fn read(&self, name: &str) -> String {
            std::fs::read_to_string(self.home.join(name)).unwrap()
        }
    }

    /// 门户里、门户外各走一遍 `test`，每遍都是新的一份 `.env` 和 `config.yaml`。
    async fn hermes_pages<F, Fut>(env: &str, yaml: &str, test: F)
    where
        F: Fn(HermesPage, bool) -> Fut,
        Fut: std::future::Future<Output = ()>,
    {
        for portal in [true, false] {
            let home = tempfile::tempdir().unwrap();
            std::fs::write(home.path().join(".env"), env).unwrap();
            std::fs::write(home.path().join("config.yaml"), yaml).unwrap();
            let db = crate::db::test_helpers::fresh_in_memory_db().await;
            let data = tempfile::tempdir().unwrap();
            let page = HermesPage {
                state: Arc::new(AppState::new_for_test(db, data.path().to_path_buf())),
                home: home.path().to_path_buf(),
            };
            let _portal =
                portal.then(|| crate::cowork::test_portal::managing(AgentType::ClaudeCode, &[]));
            temp_env::async_with_vars([("HERMES_HOME", Some(home.path()))], test(page, portal))
                .await;
        }
    }

    #[tokio::test]
    async fn a_hermes_save_that_changes_nothing_leaves_the_key_alone() {
        hermes_pages(HERMES_ENV, HERMES_YAML, |page, portal| async move {
            let shown = page.shown().await;
            let masked = shown["apiKey"] == crate::cowork::REDACTED;
            assert_eq!(masked, portal, "{shown}");
            page.save(serde_json::json!({})).await.unwrap();
            assert_eq!(page.read(".env"), HERMES_ENV, "portal: {portal}");
            page.save(serde_json::json!({ "model": "lab-other" }))
                .await
                .unwrap();
            assert_eq!(page.read(".env"), HERMES_ENV, "portal: {portal}");
            assert!(page.read("config.yaml").contains("lab-other"));
        })
        .await;
    }

    #[tokio::test]
    async fn a_hermes_save_replaces_or_clears_only_the_key_that_was_edited() {
        hermes_pages(HERMES_ENV, HERMES_YAML, |page, portal| async move {
            let key = |text: &str| {
                text.lines()
                    .find(|l| l.contains("ANTHROPIC_API_KEY"))
                    .map(str::to_string)
            };
            page.save(serde_json::json!({ "apiKey": "lab-hermes-new" }))
                .await
                .unwrap();
            let env = page.read(".env");
            assert_eq!(
                key(&env).as_deref(),
                Some("ANTHROPIC_API_KEY=lab-hermes-new")
            );
            assert!(env.contains("# mine\n") && env.contains("GLM_API_KEY=lab-zai\n"));

            // 换提供方带出来的空框，不是清空
            page.save(serde_json::json!({ "provider": "zai", "apiKey": null }))
                .await
                .unwrap();
            let env = page.read(".env");
            assert!(
                env.contains("GLM_API_KEY=lab-zai\n"),
                "portal: {portal}: {env}"
            );
            assert_eq!(
                key(&env).as_deref(),
                Some("ANTHROPIC_API_KEY=lab-hermes-new")
            );

            page.save(serde_json::json!({ "provider": "anthropic", "apiKey": "" }))
                .await
                .unwrap();
            let env = page.read(".env");
            assert_eq!(
                key(&env).as_deref(),
                Some("ANTHROPIC_API_KEY="),
                "portal: {portal}"
            );
            assert!(env.contains("GLM_API_KEY=lab-zai\n"));
            assert!(page.shown().await["apiKey"].is_null());
        })
        .await;
    }

    #[tokio::test]
    async fn a_custom_hermes_endpoint_keeps_its_key_too() {
        hermes_pages("", HERMES_CUSTOM_YAML, |page, portal| async move {
            page.save(serde_json::json!({ "model": "lab-other" }))
                .await
                .unwrap();
            let yaml = page.read("config.yaml");
            assert!(
                yaml.contains("api_key: lab-inline-old"),
                "portal: {portal}: {yaml}"
            );
            assert!(yaml.contains("lab-other"));

            page.save(serde_json::json!({ "apiKey": "lab-inline-new" }))
                .await
                .unwrap();
            let yaml = page.read("config.yaml");
            assert!(
                yaml.contains("api_key: lab-inline-new"),
                "portal: {portal}: {yaml}"
            );

            // 框打开时是空的、没人动过：别处加的那一把不动
            page.save(serde_json::json!({ "apiKey": null, "model": "lab-third" }))
                .await
                .unwrap();
            let yaml = page.read("config.yaml");
            assert!(
                yaml.contains("api_key: lab-inline-new") && yaml.contains("lab-third"),
                "portal: {portal}: {yaml}"
            );

            page.save(serde_json::json!({ "apiKey": "" }))
                .await
                .unwrap();
            let yaml = page.read("config.yaml");
            assert!(!yaml.contains("api_key"), "portal: {portal}: {yaml}");
        })
        .await;
    }

    // 页面开着的时候别处把密钥拿掉了：没有原来那一把可留，拒绝，不把星号存下去
    #[tokio::test]
    async fn a_masked_hermes_key_is_never_stored() {
        for (env, yaml, provider) in [
            ("GLM_API_KEY=lab-zai\n", HERMES_YAML, "anthropic"),
            // 以前存进去的星号，不算密钥
            ("ANTHROPIC_API_KEY=********\n", HERMES_YAML, "anthropic"),
            // 磁盘上写的是别的提供方：它那一行里的不是自定义端点的
            ("ANTHROPIC_API_KEY=lab-hermes-old\n", HERMES_YAML, "custom"),
        ] {
            hermes_pages(env, yaml, |page, portal| async move {
                if !portal {
                    return;
                }
                assert!(provider == "custom" || page.shown().await["apiKey"].is_null());
                let masked = serde_json::json!({
                    "provider": provider,
                    "apiKey": crate::cowork::REDACTED,
                });
                let err = page.save(masked).await.expect_err("no key to keep");
                assert_eq!(err.code, AppErrorCode::InvalidInput, "{err:?}");
                assert_eq!(page.read(".env"), env);
                assert_eq!(page.read("config.yaml"), yaml);
            })
            .await;
        }
    }
}
