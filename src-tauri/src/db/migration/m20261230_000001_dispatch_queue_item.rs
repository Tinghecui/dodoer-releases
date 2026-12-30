use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // dispatch_queue_item：调度员 `send_to_session` 的 `queue` 模式排着的消息。原来只在
        // 内存里，codeg 重启就全丢。单开一张表，不和用户自己的排队区
        // （`message_queue_item`）混在一起：那张表的每一行都会显示在用户的排队区里、
        // 算进条数上限、按客户端条目 id 去重，调度员的条目一条都不该出现在那里。
        //
        // 一条一行。`queue_id` 是交给调度员的排队编号（`q<会话>-<进程>-<序号>`），重启后
        // 照旧能查；`id` 自增，只用来排先后。状态 `waiting` / `sending` / `sent` /
        // `dropped`：`sending` 是正在交给智能体、还没确认，重启时读回的 `sending` 不知道
        // 发出去没有，作废并报给巡检，不补发。
        manager
            .create_table(
                Table::create()
                    .table(DispatchQueueItem::Table)
                    .if_not_exists()
                    .col(
                        ColumnDef::new(DispatchQueueItem::Id)
                            .integer()
                            .not_null()
                            .auto_increment()
                            .primary_key(),
                    )
                    .col(
                        ColumnDef::new(DispatchQueueItem::QueueId)
                            .text()
                            .not_null()
                            .unique_key(),
                    )
                    .col(
                        ColumnDef::new(DispatchQueueItem::ConversationId)
                            .integer()
                            .not_null(),
                    )
                    // 调度员给的原文，不带开头那一行「〔来自调度员〕」。
                    .col(ColumnDef::new(DispatchQueueItem::Text).text().not_null())
                    .col(ColumnDef::new(DispatchQueueItem::Status).text().not_null())
                    .col(ColumnDef::new(DispatchQueueItem::Reason).text().null())
                    .col(
                        ColumnDef::new(DispatchQueueItem::CreatedAt)
                            .timestamp_with_time_zone()
                            .not_null(),
                    )
                    .col(
                        ColumnDef::new(DispatchQueueItem::UpdatedAt)
                            .timestamp_with_time_zone()
                            .not_null(),
                    )
                    .foreign_key(
                        ForeignKey::create()
                            .name("fk_dispatch_queue_item_conversation_id")
                            .from(DispatchQueueItem::Table, DispatchQueueItem::ConversationId)
                            .to(Conversation::Table, Conversation::Id)
                            .on_delete(ForeignKeyAction::Cascade),
                    )
                    .to_owned(),
            )
            .await?;

        // 启动时读回还在等的行、清过期的已发 / 已作废行。
        manager
            .create_index(
                Index::create()
                    .if_not_exists()
                    .name("idx_dispatch_queue_item_status_updated_at")
                    .table(DispatchQueueItem::Table)
                    .col(DispatchQueueItem::Status)
                    .col(DispatchQueueItem::UpdatedAt)
                    .to_owned(),
            )
            .await?;

        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(Table::drop().table(DispatchQueueItem::Table).to_owned())
            .await
    }
}

#[derive(DeriveIden)]
enum DispatchQueueItem {
    Table,
    Id,
    QueueId,
    ConversationId,
    Text,
    Status,
    Reason,
    CreatedAt,
    UpdatedAt,
}

#[derive(DeriveIden)]
enum Conversation {
    Table,
    Id,
}
