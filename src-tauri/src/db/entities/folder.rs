use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

/// Folder classification. `regular` folders are user-facing; `chat` folders
/// are hidden per-conversation scratch dirs backing folderless chat mode
/// (excluded from folder lists; their conversations route to the sidebar
/// "Chat" group). A `loop_worktree` variant is reserved for M2+ engine-created
/// worktrees — add it then. Written once at insert, never updated.
///
/// `dispatcher` 是全局唯一的调度员文件夹（数据目录下的 `dispatcher/`，见
/// `crate::commands::dispatcher`）。和 `chat` 一样被所有文件夹列表接口排除，
/// 它的对话也不进侧栏会话列表；只有调度员自己的接口用得到它。
///
/// `brainstorm` 是全局唯一的头脑风暴文件夹（数据目录下的 `brainstorm/`，见
/// `crate::commands::brainstorm`），和调度员文件夹同样被排除，见
/// [`FolderKind::is_hidden_special`]。
#[derive(Debug, Clone, PartialEq, Eq, EnumIter, DeriveActiveEnum, Serialize, Deserialize)]
#[sea_orm(rs_type = "String", db_type = "String(StringLen::None)")]
#[serde(rename_all = "snake_case")]
pub enum FolderKind {
    #[sea_orm(string_value = "regular")]
    Regular,
    #[sea_orm(string_value = "chat")]
    Chat,
    #[sea_orm(string_value = "dispatcher")]
    Dispatcher,
    #[sea_orm(string_value = "brainstorm")]
    Brainstorm,
}

impl FolderKind {
    /// 全局唯一、对用户隐藏的专用文件夹（调度员、头脑风暴）：不进任何文件夹列表，
    /// 它们的对话不进侧栏会话列表、`list_sessions`，也不自动刷标题、不能置顶。
    pub const HIDDEN_SPECIAL: [FolderKind; 2] = [FolderKind::Dispatcher, FolderKind::Brainstorm];

    /// 是不是 [`Self::HIDDEN_SPECIAL`] 里的一种。
    pub fn is_hidden_special(&self) -> bool {
        Self::HIDDEN_SPECIAL.contains(self)
    }
}

#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "folder")]
pub struct Model {
    #[sea_orm(primary_key)]
    pub id: i32,
    pub name: String,
    #[sea_orm(unique)]
    pub path: String,
    pub git_branch: Option<String>,
    pub default_agent_type: Option<String>,
    pub last_opened_at: DateTimeUtc,
    pub created_at: DateTimeUtc,
    pub updated_at: DateTimeUtc,
    pub deleted_at: Option<DateTimeUtc>,
    pub is_open: bool,
    pub sort_order: i32,
    pub color: String,
    /// Root folder this one was created under (for worktree folders). NULL for
    /// top-level folders. Flattened: a worktree of a worktree still points at the
    /// original root, never an intermediate worktree.
    pub parent_id: Option<i32>,
    /// See [`FolderKind`]. Replaces the former `is_chat` boolean.
    pub kind: FolderKind,
    /// User-supplied display alias. NULL means "no alias" — the UI falls back to
    /// the path-derived `name`. When set, surfaces render `alias [name]`.
    pub alias: Option<String>,
    /// Sidebar folder group this folder sits in; NULL = top level. Only
    /// top-level folders carry one — a worktree child (`parent_id` set) always
    /// stays NULL and follows its repo. A dangling id (group deleted
    /// concurrently) is tolerated: the sidebar falls the folder back to top
    /// level. See `super::folder_group`.
    pub group_id: Option<i32>,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {
    #[sea_orm(has_many = "super::conversation::Entity")]
    Conversations,

    #[sea_orm(has_many = "super::opened_tab::Entity")]
    OpenedTabs,

    #[sea_orm(has_many = "super::folder_command::Entity")]
    FolderCommands,

    #[sea_orm(
        belongs_to = "super::folder_group::Entity",
        from = "Column::GroupId",
        to = "super::folder_group::Column::Id"
    )]
    FolderGroup,
}

impl Related<super::conversation::Entity> for Entity {
    fn to() -> RelationDef {
        Relation::Conversations.def()
    }
}

impl Related<super::opened_tab::Entity> for Entity {
    fn to() -> RelationDef {
        Relation::OpenedTabs.def()
    }
}

impl Related<super::folder_command::Entity> for Entity {
    fn to() -> RelationDef {
        Relation::FolderCommands.def()
    }
}

impl Related<super::folder_group::Entity> for Entity {
    fn to() -> RelationDef {
        Relation::FolderGroup.def()
    }
}

impl ActiveModelBehavior for ActiveModel {}
