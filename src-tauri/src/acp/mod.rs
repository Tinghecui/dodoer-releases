pub(crate) mod agent_cgroup;
pub mod agent_mentions;
pub mod agent_process;
pub mod agent_session;
pub mod air_contract;
pub mod antigravity_login;
pub mod awaiting;
pub mod background_watch;
pub mod binary_cache;
pub mod browser_tools;
pub mod ccr_login;
pub mod chat_authoring;
pub mod claude_model_picker;
pub mod claude_named_model;
pub(crate) mod claude_relay_guard;
pub(crate) mod claude_skill_dirs;
pub mod codex_catalog_commit;
pub mod codex_catalog_refresh;
pub mod codex_catalog_source;
pub mod codex_context;
pub mod codex_endpoint_catalog;
pub mod codex_goal;
pub mod codex_model_catalog;
pub mod codex_runtime;
pub mod command_code;
pub mod computer_tools;
pub mod connection;
pub mod cursor_acp_retry_compat;
pub mod cursor_ext;
pub mod custom_registry;
pub mod delegation;
pub mod error;
pub mod event_stream;
pub mod feedback;
pub mod file_system_runtime;
pub mod fork;
pub mod host_tools_policy;
pub mod idle_sweep;
pub mod install_child;
pub mod internal_bus;
pub mod js_text;
pub mod latest_release;
pub mod lifecycle;
pub mod live_state;
pub mod manager;
pub mod minimax_code;
pub mod model_answer;
pub mod model_switch;
pub mod one_shot;
pub mod opencode_catalog;
pub(crate) mod opencode_config;
pub(crate) mod opencode_credentials;
pub mod opencode_launch;
pub mod opencode_plugins;
pub(crate) mod opencode_skills;
pub mod plan_approval;
pub mod preflight;
pub(crate) mod process_watch;
pub mod prompt_hydration;
pub mod provider_models;
pub(crate) mod qoder;
pub mod question;
pub mod registry;
pub mod remote_registry;
pub(crate) mod reported_usage;
pub mod result_tool;
pub mod running_installs;
pub mod scratch_dir;
pub mod service_error;
pub mod session_info;
pub mod session_prefs;
pub(crate) mod session_schedules;
pub mod session_title;
pub mod session_state;
pub mod stderr_tail;
pub mod temp_reclaim;
pub mod terminal_runtime;
pub mod trae;
pub mod turn_failure;
pub mod types;
pub mod work_task_tools;
pub mod zcode;
pub(crate) mod zcode_turn;

// 可交出的 stdio 读写端（#1982）：自己切行的读端、close 不往下传的写端。
pub(crate) mod handoff_lines;

// 交出一条连接（#1982）：停读端、等处理完、答掉没应答的请求、停写端，交出 pid、fd、
// 剩下的字节和连接种子；交接中止时恢复。
pub mod connection_handoff;

// 交接期间新发来的消息排着等（#1982 第 6 行）。
pub mod prompt_gate;

// 技术验证（#1981）：原地换程序时接上已经握过手的连接。只有测试。
#[cfg(all(test, unix))]
mod handoff_spike_tests;

pub use idle_sweep::{idle_sweep_task, idle_timeout_from_env, SWEEP_INTERVAL_SECS};
pub use internal_bus::{EventBusMetrics, EventBusMetricsSnapshot, InternalEventBus};
pub use lifecycle::lifecycle_subscriber_task;
pub use session_state::{LiveSessionSnapshot, SessionState};
// Re-export the inner types of LiveSessionSnapshot for downstream consumers; not all are
// directly named in Rust today (they ride along through the snapshot struct), so silence
// dead-import warnings rather than dropping them.
#[allow(unused_imports)]
pub use session_state::{
    LiveContentBlock, LiveMessage, PendingPermissionState, ToolCallOutput, ToolCallState,
    ToolCallStatus, ToolKind, UsageInfo,
};
pub use types::{
    user_blocks_from_prompt, AcpEvent, ConversationConnectionInfo, EventEnvelope, UserMessageBlock,
};

/// The session ids `session_id` carries forward — i.e. earlier sessions of the
/// SAME conversation, whose turns remain readable through `session_id`.
///
/// Feed this to [`crate::db::service::conversation_service::bind_external_id`]
/// so it can tell "this conversation continues under a new agent session" from
/// "an unrelated session landed on this row". The first is routine: when a
/// custom agent has forgotten a session, codeg opens a fresh one and links the
/// transcripts, and both the reader and the generic parser then treat the chain
/// as one conversation. Splitting there would clone the conversation in the
/// sidebar on every restart. The second is codeg#500, where the split is the
/// whole point.
///
/// Empty for agents with native history stores. Custom agents and ZCode
/// use Codeg transcripts and can carry continuation ancestors forward.
pub fn continued_session_ids(agent_type: crate::models::AgentType, session_id: &str) -> Vec<String> {
    if !agent_type.uses_acp_transcript() {
        return Vec::new();
    }
    crate::acp_transcript::continuation_ancestors(registry::registry_id_for(agent_type), session_id)
}
