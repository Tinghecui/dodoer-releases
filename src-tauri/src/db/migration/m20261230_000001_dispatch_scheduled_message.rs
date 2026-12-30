use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // dispatch_scheduled_message：调度员约好「到点给某个会话发一条消息」
        // （`schedule_message`，`commands::dispatch_schedule`）。存在库里，codeg 重启
        // 也不丢；到点由后端的定时任务照 `send_to_session` 的路发出去，结果写回这一行。
        //
        // 状态：`pending` 等着到点；`sending` 正在发（重启时读回的 `sending` 不知道
        // 发出去没有，改成 `failed`，不重发）；`sent` 发出去了（排进了调度员的排队也算，
        // `result` 写明）；`failed` 没发出去，`failure_reason` 写原因；`cancelled`
        // 调度员取消了。
        manager
            .create_table(
                Table::create()
                    .table(DispatchScheduledMessage::Table)
                    .if_not_exists()
                    .col(
                        ColumnDef::new(DispatchScheduledMessage::Id)
                            .integer()
                            .not_null()
                            .auto_increment()
                            .primary_key(),
                    )
                    // 收消息的会话。
                    .col(
                        ColumnDef::new(DispatchScheduledMessage::TargetConversationId)
                            .integer()
                            .not_null(),
                    )
                    // 约它的调度员对话。不设外键：调度员换了新对话，约好的照发。
                    .col(
                        ColumnDef::new(DispatchScheduledMessage::CreatorConversationId)
                            .integer()
                            .not_null(),
                    )
                    .col(
                        ColumnDef::new(DispatchScheduledMessage::Text)
                            .text()
                            .not_null(),
                    )
                    // `queue` / `steer` / `interrupt`，和 `send_to_session` 一样。
                    .col(
                        ColumnDef::new(DispatchScheduledMessage::Mode)
                            .text()
                            .not_null(),
                    )
                    .col(
                        ColumnDef::new(DispatchScheduledMessage::DueAt)
                            .timestamp_with_time_zone()
                            .not_null(),
                    )
                    .col(
                        ColumnDef::new(DispatchScheduledMessage::Status)
                            .text()
                            .not_null(),
                    )
                    .col(
                        ColumnDef::new(DispatchScheduledMessage::FailureReason)
                            .text()
                            .null(),
                    )
                    // 发出去时 `send_to_session` 的结果（`sent`、`queued` 和排队编号……）。
                    .col(
                        ColumnDef::new(DispatchScheduledMessage::Result)
                            .text()
                            .null(),
                    )
                    .col(
                        ColumnDef::new(DispatchScheduledMessage::CreatedAt)
                            .timestamp_with_time_zone()
                            .not_null(),
                    )
                    .col(
                        ColumnDef::new(DispatchScheduledMessage::UpdatedAt)
                            .timestamp_with_time_zone()
                            .not_null(),
                    )
                    .foreign_key(
                        ForeignKey::create()
                            .name("fk_dispatch_scheduled_message_target")
                            .from(
                                DispatchScheduledMessage::Table,
                                DispatchScheduledMessage::TargetConversationId,
                            )
                            .to(Conversation::Table, Conversation::Id)
                            .on_delete(ForeignKeyAction::Cascade),
                    )
                    .to_owned(),
            )
            .await?;

        // 定时任务每次找「到点了、还在等」的行，启动时找「正在发」的行。
        manager
            .create_index(
                Index::create()
                    .if_not_exists()
                    .name("idx_dispatch_scheduled_message_status_due_at")
                    .table(DispatchScheduledMessage::Table)
                    .col(DispatchScheduledMessage::Status)
                    .col(DispatchScheduledMessage::DueAt)
                    .to_owned(),
            )
            .await?;

        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(DispatchScheduledMessage::Table)
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden)]
enum DispatchScheduledMessage {
    Table,
    Id,
    TargetConversationId,
    CreatorConversationId,
    Text,
    Mode,
    DueAt,
    Status,
    FailureReason,
    Result,
    CreatedAt,
    UpdatedAt,
}

#[derive(DeriveIden)]
enum Conversation {
    Table,
    Id,
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use sea_orm::{
        ActiveModelTrait, ConnectionTrait, Database, DatabaseConnection, DbBackend, EntityTrait,
        Set, Statement,
    };
    use sea_orm_migration::MigratorTrait;

    use crate::db::entities::dispatch_scheduled_message::{self, ScheduledMessageStatus};
    use crate::db::migration::Migrator;

    fn sql(s: &str) -> Statement {
        Statement::from_string(DbBackend::Sqlite, s.to_owned())
    }

    async fn migrated_db_with_conversation() -> DatabaseConnection {
        let conn = Database::connect("sqlite::memory:").await.expect("db");
        conn.execute(sql("PRAGMA foreign_keys=ON;"))
            .await
            .expect("foreign_keys pragma");
        Migrator::up(&conn, None).await.expect("all migrations");
        conn.execute(sql(
            "INSERT INTO folder (id, name, path, last_opened_at, created_at, updated_at) VALUES \
             (1, 'repo', '/tmp/repo', '2026-12-01 00:00:00', '2026-12-01 00:00:00', \
              '2026-12-01 00:00:00')",
        ))
        .await
        .expect("folder");
        conn.execute(sql(
            "INSERT INTO conversation (id, folder_id, title_locked, agent_type, status, kind, \
             message_count, created_at, updated_at) VALUES \
             (7, 1, 0, 'codex', 'in_progress', 'regular', 1, \
              '2026-12-01 00:00:00', '2026-12-01 00:00:00')",
        ))
        .await
        .expect("conversation");
        conn
    }

    fn row(target: i32) -> dispatch_scheduled_message::ActiveModel {
        let now = Utc::now();
        dispatch_scheduled_message::ActiveModel {
            target_conversation_id: Set(target),
            creator_conversation_id: Set(3),
            text: Set("到点了，接着做".to_owned()),
            mode: Set("queue".to_owned()),
            due_at: Set(now),
            status: Set(ScheduledMessageStatus::Pending),
            failure_reason: Set(None),
            result: Set(None),
            created_at: Set(now),
            updated_at: Set(now),
            ..Default::default()
        }
    }

    /// 空库跑完迁移后，新表能写能读，每个状态都能写进去、读回来。
    #[tokio::test]
    async fn fresh_db_reads_and_writes_scheduled_messages() {
        let conn = migrated_db_with_conversation().await;
        for status in [
            ScheduledMessageStatus::Pending,
            ScheduledMessageStatus::Sending,
            ScheduledMessageStatus::Sent,
            ScheduledMessageStatus::Failed,
            ScheduledMessageStatus::Cancelled,
        ] {
            let mut r = row(7);
            r.status = Set(status);
            r.failure_reason = Set(Some("原因".to_owned()));
            let inserted = r.insert(&conn).await.expect("insert");
            let back = dispatch_scheduled_message::Entity::find_by_id(inserted.id)
                .one(&conn)
                .await
                .expect("decode")
                .expect("exists");
            assert_eq!(back.status, status);
            assert_eq!(back.text, "到点了，接着做");
            assert_eq!(back.failure_reason.as_deref(), Some("原因"));
        }
    }

    /// 目标会话必须存在；会话的行真被删掉时，约给它的消息跟着删。
    #[tokio::test]
    async fn target_must_exist_and_hard_delete_cascades() {
        let conn = migrated_db_with_conversation().await;
        assert!(row(999).insert(&conn).await.is_err());
        row(7).insert(&conn).await.expect("insert");
        conn.execute(sql("DELETE FROM conversation WHERE id = 7"))
            .await
            .expect("delete conversation");
        let left = dispatch_scheduled_message::Entity::find()
            .all(&conn)
            .await
            .expect("rows");
        assert!(left.is_empty());
    }
}
