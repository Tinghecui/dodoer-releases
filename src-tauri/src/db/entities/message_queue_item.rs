use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

/// 一条用户排队消息的状态。
///
/// - `queued`：排队中，轮到了就发；
/// - `sending`：服务端已经开始交给智能体、还没确认交出去。服务重启时读回的
///   `sending` 不知道智能体收到没有，改成 `failed`，不自动重发；
/// - `sent`：已经交给智能体。不再显示、不算进每个会话的条数上限，留一段时间
///   给同一个条目 id 去重（同一个 id 再入队不会再排、再发），过期清掉；
/// - `failed`：发不出去，停在队首等用户点重试，后面的不越过它。
#[derive(Debug, Clone, Copy, PartialEq, Eq, EnumIter, DeriveActiveEnum, Serialize, Deserialize)]
#[sea_orm(rs_type = "String", db_type = "String(StringLen::None)")]
#[serde(rename_all = "snake_case")]
pub enum MessageQueueStatus {
    #[sea_orm(string_value = "queued")]
    Queued,
    #[sea_orm(string_value = "sending")]
    Sending,
    #[sea_orm(string_value = "sent")]
    Sent,
    #[sea_orm(string_value = "failed")]
    Failed,
}

/// 用户在一个已保存会话里排的一条消息，由服务端保存和按顺序发送。
/// 见 `m20261208_000001_message_queue_item`。
#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "message_queue_item")]
pub struct Model {
    /// 客户端生成的条目 id（UUID），全局唯一；发送时也当作用户消息的
    /// `client_message_id`，同一个 id 只发一次。
    #[sea_orm(primary_key, auto_increment = false, column_type = "Text")]
    pub id: String,
    pub conversation_id: i32,
    /// 会话内的顺序，小的在前。只用来排序，不要求连续。
    pub position: i32,
    /// 消息内容：`PromptInputBlock` 列表的 JSON。图片只存文件引用，不存字节。
    #[sea_orm(column_type = "Text")]
    pub content: String,
    /// 入队时用户看到的模式；`None` 表示发送时不动模式。
    #[sea_orm(column_type = "Text", nullable)]
    pub mode_id: Option<String>,
    pub status: MessageQueueStatus,
    /// 失败种类（如 `auth`、`send_failed`），只有 `failed` 才有。
    #[sea_orm(column_type = "Text", nullable)]
    pub failure_kind: Option<String>,
    /// 失败原文，只有 `failed` 才有。
    #[sea_orm(column_type = "Text", nullable)]
    pub failure_message: Option<String>,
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
