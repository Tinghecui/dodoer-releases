use sea_orm::entity::prelude::*;

/// 调度员排队消息在库里的状态。
///
/// - `waiting`：排着，目标空下来就发；
/// - `sending`：正在交给智能体、还没确认。重启时读回的 `sending` 不知道发出去没有，
///   作废、报给巡检，不补发；
/// - `sent`：发出去了；
/// - `dropped`：没发、不会再发（原因在 `reason`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, EnumIter, DeriveActiveEnum)]
#[sea_orm(rs_type = "String", db_type = "String(StringLen::None)")]
pub enum DispatchQueueStatus {
    #[sea_orm(string_value = "waiting")]
    Waiting,
    #[sea_orm(string_value = "sending")]
    Sending,
    #[sea_orm(string_value = "sent")]
    Sent,
    #[sea_orm(string_value = "dropped")]
    Dropped,
}

/// 调度员 `send_to_session` 的 `queue` 模式排着的一条消息（重启后接着发）。
/// 见 `m20261230_000001_dispatch_queue_item`。和用户自己的排队区
/// （`message_queue_item`）是两张表，不显示在用户的排队区里。
#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "dispatch_queue_item")]
pub struct Model {
    /// 自增，只用来排先后。
    #[sea_orm(primary_key)]
    pub id: i32,
    /// 交给调度员的排队编号，`wait_sessions` 按它查。
    #[sea_orm(column_type = "Text", unique)]
    pub queue_id: String,
    pub conversation_id: i32,
    /// 调度员给的原文，不带开头那一行「〔来自调度员〕」。
    #[sea_orm(column_type = "Text")]
    pub text: String,
    pub status: DispatchQueueStatus,
    #[sea_orm(column_type = "Text", nullable)]
    pub reason: Option<String>,
    pub created_at: DateTimeUtc,
    pub updated_at: DateTimeUtc,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {
    #[sea_orm(
        belongs_to = "super::conversation::Entity",
        from = "Column::ConversationId",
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
