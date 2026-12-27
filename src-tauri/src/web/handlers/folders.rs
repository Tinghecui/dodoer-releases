use std::sync::Arc;

use axum::{extract::Extension, Json};
use serde::{Deserialize, Serialize};

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::create_directory::create_directory_core;
use crate::commands::folders as folder_commands;
use crate::models::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderIdParams {
    pub folder_id: i32,
}

pub async fn load_folder_history(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<FolderHistoryEntry>>, AppCommandError> {
    Ok(Json(
        folder_commands::load_folder_history_core(&state.db).await?,
    ))
}

pub async fn list_open_folders(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<FolderHistoryEntry>>, AppCommandError> {
    Ok(Json(
        folder_commands::list_open_folders_core(&state.db).await?,
    ))
}

pub async fn get_folder(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<FolderIdParams>,
) -> Result<Json<FolderDetail>, AppCommandError> {
    Ok(Json(
        folder_commands::get_folder_core(&state.db, params.folder_id).await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddFolderParams {
    pub path: String,
}

/// Add the folder to the workspace (upsert + set is_open=true) and return its full detail.
/// Previously this spawned a new window; the new single-window workspace model
/// simply returns the folder info so the client can update its local state.
pub async fn open_folder(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AddFolderParams>,
) -> Result<Json<FolderDetail>, AppCommandError> {
    Ok(Json(
        folder_commands::open_folder_core(&state.db, params.path).await?,
    ))
}

/// Launch Visual Studio Code against a file or directory on this host.
pub async fn open_in_code(
    Json(params): Json<AddFolderParams>,
) -> Result<Json<()>, AppCommandError> {
    crate::commands::open_in::open_in_code_core(params.path).await?;
    Ok(Json(()))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenWorktreeFolderParams {
    pub path: String,
    pub source_folder_id: i32,
}

/// Open a freshly created worktree directory as a folder, recording the root
/// folder it descends from. See `open_worktree_folder_core`.
pub async fn open_worktree_folder(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<OpenWorktreeFolderParams>,
) -> Result<Json<FolderDetail>, AppCommandError> {
    Ok(Json(
        folder_commands::open_worktree_folder_core(
            &state.db,
            params.path,
            params.source_folder_id,
        )
        .await?,
    ))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveWorktreeFolderParams {
    pub repo_path: String,
    pub branch: String,
}

/// Resolve where a branch is checked out (worktree path + owning folder).
/// See `resolve_worktree_folder_core`.
pub async fn resolve_worktree_folder(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ResolveWorktreeFolderParams>,
) -> Result<Json<folder_commands::WorktreeResolution>, AppCommandError> {
    Ok(Json(
        folder_commands::resolve_worktree_folder_core(&state.db, params.repo_path, params.branch)
            .await?,
    ))
}

/// Open a folder into the workspace and broadcast it to workspace clients so
/// the (separate) launcher tab's handoff lands. See
/// `open_folder_in_workspace_core`.
pub async fn open_folder_in_workspace(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AddFolderParams>,
) -> Result<Json<FolderDetail>, AppCommandError> {
    let emitter = state.emitter.clone();
    Ok(Json(
        folder_commands::open_folder_in_workspace_core(&emitter, &state.db, params.path).await?,
    ))
}

// --- New workspace handlers ---

pub async fn list_open_folder_details(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<FolderDetail>>, AppCommandError> {
    Ok(Json(
        folder_commands::list_open_folder_details_core(&state.db).await?,
    ))
}

pub async fn list_all_folder_details(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<FolderDetail>>, AppCommandError> {
    Ok(Json(
        folder_commands::list_all_folder_details_core(&state.db).await?,
    ))
}

pub async fn open_folder_by_id(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<FolderIdParams>,
) -> Result<Json<FolderDetail>, AppCommandError> {
    Ok(Json(
        folder_commands::open_folder_by_id_core(&state.db, params.folder_id).await?,
    ))
}

pub async fn remove_folder_from_workspace(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<FolderIdParams>,
) -> Result<Json<()>, AppCommandError> {
    folder_commands::remove_folder_from_workspace_core(
        &state.emitter,
        &state.db,
        params.folder_id,
    )
    .await?;
    Ok(Json(()))
}

pub async fn list_folder_groups(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<FolderGroupDetail>>, AppCommandError> {
    Ok(Json(
        folder_commands::list_folder_groups_core(&state.db).await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateFolderGroupParams {
    pub name: String,
    #[serde(default)]
    pub color: Option<String>,
}

pub async fn create_folder_group(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CreateFolderGroupParams>,
) -> Result<Json<FolderGroupDetail>, AppCommandError> {
    Ok(Json(
        folder_commands::create_folder_group_core(
            &state.emitter,
            &state.db,
            params.name,
            params.color,
        )
        .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateFolderGroupParams {
    pub group_id: i32,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
}

pub async fn update_folder_group(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<UpdateFolderGroupParams>,
) -> Result<Json<FolderGroupDetail>, AppCommandError> {
    Ok(Json(
        folder_commands::update_folder_group_core(
            &state.emitter,
            &state.db,
            params.group_id,
            params.name,
            params.color,
        )
        .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderGroupIdParams {
    pub group_id: i32,
}

pub async fn delete_folder_group(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<FolderGroupIdParams>,
) -> Result<Json<()>, AppCommandError> {
    folder_commands::delete_folder_group_core(&state.emitter, &state.db, params.group_id).await?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplySidebarLayoutParams {
    pub entries: Vec<SidebarLayoutEntry>,
}

pub async fn apply_sidebar_layout(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ApplySidebarLayoutParams>,
) -> Result<Json<()>, AppCommandError> {
    folder_commands::apply_sidebar_layout_core(&state.emitter, &state.db, params.entries).await?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetFolderGroupParams {
    pub folder_id: i32,
    #[serde(default)]
    pub group_id: Option<i32>,
}

pub async fn set_folder_group(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SetFolderGroupParams>,
) -> Result<Json<()>, AppCommandError> {
    folder_commands::set_folder_group_core(
        &state.emitter,
        &state.db,
        params.folder_id,
        params.group_id,
    )
    .await?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateFolderColorParams {
    pub folder_id: i32,
    pub color: String,
}

pub async fn update_folder_color(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<UpdateFolderColorParams>,
) -> Result<Json<FolderDetail>, AppCommandError> {
    Ok(Json(
        folder_commands::update_folder_color_core(&state.db, params.folder_id, params.color)
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateFolderAliasParams {
    pub folder_id: i32,
    pub alias: Option<String>,
}

pub async fn update_folder_alias(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<UpdateFolderAliasParams>,
) -> Result<Json<FolderDetail>, AppCommandError> {
    Ok(Json(
        folder_commands::update_folder_alias_core(&state.db, params.folder_id, params.alias)
            .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateFolderDefaultAgentParams {
    pub folder_id: i32,
    pub default_agent_type: Option<AgentType>,
}

pub async fn update_folder_default_agent(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<UpdateFolderDefaultAgentParams>,
) -> Result<Json<FolderDetail>, AppCommandError> {
    Ok(Json(
        folder_commands::update_folder_default_agent_core(
            &state.emitter,
            &state.db,
            params.folder_id,
            params.default_agent_type,
        )
        .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathParams {
    pub path: String,
}

pub async fn get_git_branch(
    Json(params): Json<PathParams>,
) -> Result<Json<Option<String>>, AppCommandError> {
    let result = folder_commands::get_git_branch(params.path).await?;
    Ok(Json(result))
}

pub async fn get_git_head(
    Json(params): Json<PathParams>,
) -> Result<Json<folder_commands::GitHeadInfo>, AppCommandError> {
    let result = folder_commands::get_git_head(params.path).await?;
    Ok(Json(result))
}

pub async fn get_home_directory() -> Result<Json<String>, AppCommandError> {
    let result = folder_commands::get_home_directory().await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListDirectoryEntriesParams {
    pub path: String,
}

pub async fn list_directory_entries(
    Json(params): Json<ListDirectoryEntriesParams>,
) -> Result<Json<Vec<folder_commands::DirectoryEntry>>, AppCommandError> {
    let result = folder_commands::list_directory_entries(params.path).await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateDirectoryParams {
    pub parent_path: String,
    pub name: String,
}

pub async fn create_directory(
    Json(params): Json<CreateDirectoryParams>,
) -> Result<Json<String>, AppCommandError> {
    let created = create_directory_core(&params.parent_path, &params.name)?;
    Ok(Json(created))
}

pub async fn list_directory_with_files(
    Json(params): Json<ListDirectoryEntriesParams>,
) -> Result<Json<Vec<folder_commands::DirectoryItem>>, AppCommandError> {
    let result = folder_commands::list_directory_with_files(params.path).await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetFileTreeParams {
    pub path: String,
    pub max_depth: Option<usize>,
}

pub async fn get_file_tree(
    Json(params): Json<GetFileTreeParams>,
) -> Result<Json<Vec<folder_commands::FileTreeNode>>, AppCommandError> {
    let result = folder_commands::get_file_tree(params.path, params.max_depth).await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListWorkspaceFilesParams {
    pub path: String,
}

pub async fn list_workspace_files(
    Json(params): Json<ListWorkspaceFilesParams>,
) -> Result<Json<Vec<folder_commands::WorkspaceFileEntry>>, AppCommandError> {
    let result = folder_commands::list_workspace_files(params.path).await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchWorkspaceFilesParams {
    pub path: String,
    pub query: String,
    pub limit: Option<usize>,
    pub files_only: Option<bool>,
    pub refresh: Option<bool>,
    pub request: Option<crate::commands::workspace_file_search::SearchRequest>,
    pub max_age_ms: Option<u64>,
}

pub async fn search_workspace_files(
    Json(params): Json<SearchWorkspaceFilesParams>,
) -> Result<Json<Vec<folder_commands::WorkspaceFileEntry>>, AppCommandError> {
    Ok(Json(
        crate::commands::workspace_file_search::search_workspace_files(
            params.path,
            params.query,
            params.limit,
            params.files_only,
            params.refresh,
            params.request,
            params.max_age_ms,
        )
        .await?,
    ))
}

#[derive(Deserialize)]
pub struct CancelWorkspaceFileSearchParams {
    pub request: crate::commands::workspace_file_search::SearchRequest,
}

pub async fn cancel_workspace_file_search(
    Json(params): Json<CancelWorkspaceFileSearchParams>,
) -> Result<Json<()>, AppCommandError> {
    crate::commands::workspace_file_search::cancel_workspace_file_search(params.request).await?;
    Ok(Json(()))
}

pub async fn prepare_workspace_file_search(
    Json(params): Json<ListWorkspaceFilesParams>,
) -> Json<()> {
    crate::commands::workspace_file_search::prepare_workspace_file_search(params.path).await;
    Json(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenSettingsWindowParams {
    pub section: Option<String>,
    pub agent_type: Option<String>,
    /// 页里要滚到的卡片，只认白名单里的值（目前只有浏览器页的 `chrome`，#983）
    #[serde(default)]
    pub focus: Option<String>,
    /// 技能页里要滚到并展开的那个技能（首页「去处理」带过来）
    #[serde(default)]
    pub skill: Option<String>,
}

/// 「技能」和「技能包」合成一页以后，旧的三个分区落到新页面的哪一组。
/// 分区的名字不变，旧版本的桌面端和手机端发来的请求照样能开。
fn skills_group_for_section(section: Option<&str>) -> Option<&'static str> {
    match section {
        Some("experts") => Some("coding"),
        Some("science") => Some("science"),
        Some("office-tools") => Some("office"),
        _ => None,
    }
}

/// 技能名只放行这些字符，别的不进地址。和前端 `normalizeSkillParam` 一致。
fn normalize_skill_query(skill: Option<&str>) -> Option<&str> {
    let raw = skill?.trim();
    let allowed = |ch: char| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-');
    (!raw.is_empty() && raw.len() <= 128 && raw.chars().all(allowed)).then_some(raw)
}

/// 技能页的地址：`/settings/skills`，要去某一组或某个技能时带上参数。
/// 和前端 `src/lib/api.ts` 的 `settingsPagePath` 一致。
fn skills_settings_path(group: Option<&str>, skill: Option<&str>) -> String {
    let mut path = String::from("/settings/skills");
    if group.is_none() && skill.is_none() {
        return path;
    }
    path.push_str("?tab=builtin");
    if let Some(group) = group {
        path.push_str("&group=");
        path.push_str(group);
    }
    if let Some(skill) = skill {
        path.push_str("&skill=");
        path.push_str(skill);
    }
    path
}

/// 技能那几个分区（「技能」自己和并进来的三个旧分区）的地址；别的分区是 `None`。
/// 桌面版 `commands::windows::resolve_settings_target` 也用它。
pub(crate) fn skills_settings_target(section: Option<&str>, skill: Option<&str>) -> Option<String> {
    let group = skills_group_for_section(section);
    (group.is_some() || section == Some("skills"))
        .then(|| skills_settings_path(group, normalize_skill_query(skill)))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsNavigationResult {
    pub path: String,
}

/// Web equivalent of `open_settings_window`: returns the target navigation path.
/// The web client handles the actual navigation.
///
/// 手机布局下前端不问这里，自己按同样的规则算地址（`src/lib/api.ts` 的
/// `settingsPagePath`，#2740）：这里加分区、改规则时那边也要跟着改。
pub async fn open_settings_window(
    Json(params): Json<OpenSettingsWindowParams>,
) -> Result<Json<SettingsNavigationResult>, AppCommandError> {
    if let Some(path) = skills_settings_target(params.section.as_deref(), params.skill.as_deref()) {
        return Ok(Json(SettingsNavigationResult { path }));
    }

    let route = match params.section.as_deref() {
        Some("notifications") => "settings/notifications",
        Some("appearance") => "settings/appearance",
        Some("agents") => "settings/agents",
        Some("mcp") => "settings/mcp",
        Some("collaboration") => "settings/collaboration",
        Some("browser") => "settings/browser",
        Some("computer-use") => "settings/computer-use",
        Some("version-control") => "settings/version-control",
        Some("shortcuts") => "settings/shortcuts",
        Some("system") => "settings/system",
        Some("changelog") => "settings/changelog",
        _ => "settings/appearance",
    };

    let path = if route == "settings/agents" {
        if let Some(ref agent) = params.agent_type {
            let trimmed = agent.trim();
            if !trimmed.is_empty()
                && trimmed
                    .chars()
                    .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_')
            {
                format!("/{route}?agent={trimmed}")
            } else {
                format!("/{route}")
            }
        } else {
            format!("/{route}")
        }
    } else if route == "settings/browser"
        && params.focus.as_deref().map(str::trim) == Some("chrome")
    {
        // 和桌面端 `commands::windows::settings_focus_query` 的白名单一致
        format!("/{route}?focus=chrome")
    } else {
        format!("/{route}")
    };

    Ok(Json(SettingsNavigationResult { path }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenCommitWindowParams {
    pub folder_id: i32,
}

/// Web equivalent of `open_commit_window`: returns the navigation path.
pub async fn open_commit_window(
    Json(params): Json<OpenCommitWindowParams>,
) -> Result<Json<SettingsNavigationResult>, AppCommandError> {
    Ok(Json(SettingsNavigationResult {
        path: format!("/commit?folderId={}", params.folder_id),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenMergeWindowParams {
    pub folder_id: i32,
    pub operation: Option<String>,
    pub upstream_commit: Option<String>,
}

pub async fn open_merge_window(
    Json(params): Json<OpenMergeWindowParams>,
) -> Result<Json<SettingsNavigationResult>, AppCommandError> {
    let mut path = format!("/merge?folderId={}", params.folder_id);
    if let Some(op) = &params.operation {
        path.push_str(&format!("&operation={op}"));
    }
    if let Some(uc) = &params.upstream_commit {
        path.push_str(&format!("&upstreamCommit={uc}"));
    }
    Ok(Json(SettingsNavigationResult { path }))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OpenImportSessionsWindowParams {
    pub focus_path: Option<String>,
}

/// Web equivalent of `open_import_sessions_window`: returns the navigation
/// path; the web client opens it in a new browser window.
pub async fn open_import_sessions_window(
    Json(params): Json<OpenImportSessionsWindowParams>,
) -> Result<Json<SettingsNavigationResult>, AppCommandError> {
    let mut path = "/import-sessions".to_string();
    if let Some(focus) = params
        .focus_path
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        path.push_str(&format!("?focusPath={}", urlencoding::encode(focus)));
    }
    Ok(Json(SettingsNavigationResult { path }))
}

pub async fn open_stash_window(
    Json(params): Json<OpenCommitWindowParams>,
) -> Result<Json<SettingsNavigationResult>, AppCommandError> {
    Ok(Json(SettingsNavigationResult {
        path: format!("/stash?folderId={}", params.folder_id),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenPushWindowParams {
    pub folder_id: i32,
    /// Branch to push; omitted targets the checked-out one.
    pub branch: Option<String>,
}

pub async fn open_push_window(
    Json(params): Json<OpenPushWindowParams>,
) -> Result<Json<SettingsNavigationResult>, AppCommandError> {
    // Branch names carry `/` (and may carry `#`/`?`), so they have to be encoded
    // before riding a query string.
    let branch_param = params
        .branch
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| format!("&branch={}", urlencoding::encode(value)))
        .unwrap_or_default();
    Ok(Json(SettingsNavigationResult {
        path: format!("/push?folderId={}{branch_param}", params.folder_id),
    }))
}

pub async fn add_folder_to_history(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AddFolderParams>,
) -> Result<Json<FolderHistoryEntry>, AppCommandError> {
    Ok(Json(
        folder_commands::add_folder_to_history_core(&state.db, params.path).await?,
    ))
}

pub async fn remove_folder_from_history(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AddFolderParams>,
) -> Result<Json<()>, AppCommandError> {
    folder_commands::remove_folder_from_history_core(&state.db, params.path).await?;
    Ok(Json(()))
}

pub async fn create_folder_directory(
    Json(params): Json<AddFolderParams>,
) -> Result<Json<()>, AppCommandError> {
    folder_commands::create_folder_directory(params.path).await?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateConversationWorktreeParams {
    pub folder_id: i32,
    pub spec: folder_commands::ConversationWorktreeSpec,
    /// Cowork fork: the first message, to name the new branch after.
    #[serde(default)]
    pub auto_name: Option<crate::worktree_autoname::AutoNameSeed>,
}

/// Create (and register) the worktree a conversation will work in. See
/// `create_conversation_worktree_core`.
pub async fn create_conversation_worktree(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CreateConversationWorktreeParams>,
) -> Result<Json<folder_commands::ConversationWorktreeCreated>, AppCommandError> {
    Ok(Json(
        folder_commands::create_conversation_worktree_named_core(
            &state.emitter,
            &state.db,
            &state.connection_manager,
            &state.data_dir,
            params.folder_id,
            params.spec,
            params.auto_name,
        )
        .await?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn settings_path(section: &str, focus: Option<&str>) -> String {
        let Json(result) = open_settings_window(Json(OpenSettingsWindowParams {
            section: Some(section.to_string()),
            agent_type: None,
            focus: focus.map(str::to_string),
            skill: None,
        }))
        .await
        .expect("settings path");
        result.path
    }

    async fn skills_path(section: &str, skill: Option<&str>) -> String {
        let Json(result) = open_settings_window(Json(OpenSettingsWindowParams {
            section: Some(section.to_string()),
            agent_type: None,
            focus: None,
            skill: skill.map(str::to_string),
        }))
        .await
        .expect("settings path");
        result.path
    }

    #[tokio::test]
    async fn changelog_section_opens_its_own_page() {
        assert_eq!(
            settings_path("changelog", None).await,
            "/settings/changelog"
        );
    }

    /// 「技能包」并进「技能」以后：旧的三个分区一次跳到新页面的那一组，
    /// 「技能」自己不带参数；带了技能名就滚到那一行，不合规的名字丢掉。
    #[tokio::test]
    async fn skill_sections_land_on_the_merged_skills_page() {
        assert_eq!(skills_path("skills", None).await, "/settings/skills");
        assert_eq!(
            skills_path("experts", None).await,
            "/settings/skills?tab=builtin&group=coding"
        );
        assert_eq!(
            skills_path("science", None).await,
            "/settings/skills?tab=builtin&group=science"
        );
        assert_eq!(
            skills_path("office-tools", None).await,
            "/settings/skills?tab=builtin&group=office"
        );
        assert_eq!(
            skills_path("experts", Some("systematic-debugging")).await,
            "/settings/skills?tab=builtin&group=coding&skill=systematic-debugging"
        );
        assert_eq!(
            skills_path("skills", Some(" ui-render ")).await,
            "/settings/skills?tab=builtin&skill=ui-render"
        );
        assert_eq!(
            skills_path("experts", Some("a&b=1")).await,
            "/settings/skills?tab=builtin&group=coding"
        );
        assert_eq!(skills_path("skills", Some("")).await, "/settings/skills");
        // 名字最长 128 个字符，再长的不进地址
        let longest = "a".repeat(128);
        assert_eq!(
            skills_path("skills", Some(&longest)).await,
            format!("/settings/skills?tab=builtin&skill={longest}")
        );
        assert_eq!(
            skills_path("skills", Some(&format!("{longest}a"))).await,
            "/settings/skills"
        );
        // 别的页不认这个参数
        assert_eq!(skills_path("mcp", Some("ui-render")).await, "/settings/mcp");
    }

    /// 提示里的「设置 → 通知」点得到（前端 `src/lib/settings-paths.ts`）
    #[tokio::test]
    async fn notifications_section_has_its_own_page() {
        assert_eq!(
            settings_path("notifications", None).await,
            "/settings/notifications"
        );
    }

    /// 浏览器页带 focus=chrome 时地址拼上它，不认识的值、别的页都丢掉（#983）
    #[tokio::test]
    async fn settings_focus_only_passes_known_cards_on_their_page() {
        assert_eq!(
            settings_path("browser", Some("chrome")).await,
            "/settings/browser?focus=chrome"
        );
        assert_eq!(
            settings_path("browser", Some("x&y=1")).await,
            "/settings/browser"
        );
        assert_eq!(settings_path("mcp", Some("chrome")).await, "/settings/mcp");
        assert_eq!(settings_path("browser", None).await, "/settings/browser");
    }
}
