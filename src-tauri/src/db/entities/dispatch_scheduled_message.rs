use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

/// 一条定时消息的状态。
///
/// - `pending`：等着到点；
/// - `sending`：到点了，正在交给 `send_to_session`。服务重启时读回的 `sending` 不知道
///   发出去没有，改成 `failed`，不自动重发；
/// - `sent`：发出去了（目标在忙时进了调度员的排队也算，`result` 写明）；
/// - `failed`：没发出去，`failure_reason` 写原因；
/// - `cancelled`：调度员取消了。
#[derive(Debug, Clone, Copy, PartialEq, Eq, EnumIter, DeriveActiveEnum, Serialize, Deserialize)]
#[sea_orm(rs_type = "String", db_type = "String(StringLen::None)")]
#[serde(rename_all = "snake_case")]
pub enum ScheduledMessageStatus {
    #[sea_orm(string_value = "pending")]
    Pending,
    #[sea_orm(string_value = "sending")]
    Sending,
    #[sea_orm(string_value = "sent")]
    Sent,
    #[sea_orm(string_value = "failed")]
    Failed,
    #[sea_orm(string_value = "cancelled")]
    Cancelled,
}

/// 调度员约好到点发给某个会话的一条消息（`schedule_message`）。
/// 见 `m20261230_000001_dispatch_scheduled_message`。
#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "dispatch_scheduled_message")]
pub struct Model {
    #[sea_orm(primary_key)]
    pub id: i32,
    pub target_conversation_id: i32,
    /// 约它的调度员对话。
    pub creator_conversation_id: i32,
    /// 调度员给的原文，不带开头那一行「〔来自调度员〕」。
    #[sea_orm(column_type = "Text")]
    pub text: String,
    /// `queue` / `steer` / `interrupt`。
    #[sea_orm(column_type = "Text")]
    pub mode: String,
    pub due_at: DateTimeUtc,
    pub status: ScheduledMessageStatus,
    #[sea_orm(column_type = "Text", nullable)]
    pub failure_reason: Option<String>,
    /// 发出去时 `send_to_session` 的结果。
    #[sea_orm(column_type = "Text", nullable)]
    pub result: Option<String>,
    pub created_at: DateTimeUtc,
    pub updated_at: DateTimeUtc,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {
    #[sea_orm(
        belongs_to = "super::conversation::Entity",
        from = "Column::TargetConversationId",
        to = "super::conversation::Column::Id",
        on_delete = "Cascade"
    )]
    Conversation,
}

impl Related<super::conversation::Entity> for Entity {
    fn to() -> RelationDef {
        Relation::Conversation.def()
    }
}

impl ActiveModelBehavior for ActiveModel {}
