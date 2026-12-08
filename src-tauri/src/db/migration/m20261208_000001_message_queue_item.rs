use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // message_queue_item：用户在已保存会话里排的消息，由服务端保存，这一轮
        // 结束时按顺序发出去（#2745）。原来队列只在浏览器标签页的 sessionStorage
        // 里，刷新、/compact、重启后读回来一律标成发送失败。
        //
        // 一条一行，主键是客户端生成的条目 id（UUID）：同一个 id 只有一行，发送时
        // 也当作用户消息的 client_message_id，靠它保证每条只发一次。已发的行
        // （`sent`）留一段时间给去重用，不显示、不算条数上限，过期由服务端清掉。
        // 会话外键级联删除，不过会话现在只做软删除，软删除时由业务代码清队列。
        manager
            .create_table(
                Table::create()
                    .table(MessageQueueItem::Table)
                    .if_not_exists()
                    .col(
                        ColumnDef::new(MessageQueueItem::Id)
                            .text()
                            .not_null()
                            .primary_key(),
                    )
                    .col(
                        ColumnDef::new(MessageQueueItem::ConversationId)
                            .integer()
                            .not_null(),
                    )
                    // 会话内的顺序，小的在前；只用来排序，不要求连续。
                    .col(
                        ColumnDef::new(MessageQueueItem::Position)
                            .integer()
                            .not_null(),
                    )
                    // PromptInputBlock 列表的 JSON；图片只存文件引用。
                    .col(ColumnDef::new(MessageQueueItem::Content).text().not_null())
                    // 入队时用户看到的模式；NULL 表示发送时不动模式。
                    .col(ColumnDef::new(MessageQueueItem::ModeId).text().null())
                    // `queued` / `sending` / `sent` / `failed`。
                    .col(ColumnDef::new(MessageQueueItem::Status).text().not_null())
                    .col(ColumnDef::new(MessageQueueItem::FailureKind).text().null())
                    .col(
                        ColumnDef::new(MessageQueueItem::FailureMessage)
                            .text()
                            .null(),
                    )
                    .col(
                        ColumnDef::new(MessageQueueItem::CreatedAt)
                            .timestamp_with_time_zone()
                            .not_null(),
                    )
                    .col(
                        ColumnDef::new(MessageQueueItem::UpdatedAt)
                            .timestamp_with_time_zone()
                            .not_null(),
                    )
                    .foreign_key(
                        ForeignKey::create()
                            .name("fk_message_queue_item_conversation_id")
                            .from(MessageQueueItem::Table, MessageQueueItem::ConversationId)
                            .to(Conversation::Table, Conversation::Id)
                            .on_delete(ForeignKeyAction::Cascade),
                    )
                    .to_owned(),
            )
            .await?;

        // 「一个会话的队列，按顺序」：列出和找队首都走它。
        manager
            .create_index(
                Index::create()
                    .if_not_exists()
                    .name("idx_message_queue_item_conversation_position")
                    .table(MessageQueueItem::Table)
                    .col(MessageQueueItem::ConversationId)
                    .col(MessageQueueItem::Position)
                    .to_owned(),
            )
            .await?;

        // 启动时找「正在发」的行、清过期的「已发」行。
        manager
            .create_index(
                Index::create()
                    .if_not_exists()
                    .name("idx_message_queue_item_status_updated_at")
                    .table(MessageQueueItem::Table)
                    .col(MessageQueueItem::Status)
                    .col(MessageQueueItem::UpdatedAt)
                    .to_owned(),
            )
            .await?;

        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(Table::drop().table(MessageQueueItem::Table).to_owned())
            .await
    }
}

#[derive(DeriveIden)]
enum MessageQueueItem {
    Table,
    Id,
    ConversationId,
    Position,
    Content,
    ModeId,
    Status,
    FailureKind,
    FailureMessage,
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
    use chrono::{Duration, Utc};
    use sea_orm::{
        ActiveModelTrait, ColumnTrait, ConnectionTrait, Database, DatabaseConnection, DbBackend,
        EntityTrait, QueryFilter, QueryOrder, Set, Statement,
    };
    use sea_orm_migration::MigratorTrait;

    use crate::db::entities::message_queue_item::{self, MessageQueueStatus};
    use crate::db::migration::Migrator;

    fn sql(s: &str) -> Statement {
        Statement::from_string(DbBackend::Sqlite, s.to_owned())
    }

    /// 空库跑完全部迁移，再造一个文件夹和一个会话（id 7）。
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

    fn item(
        id: &str,
        position: i32,
        status: MessageQueueStatus,
    ) -> message_queue_item::ActiveModel {
        let now = Utc::now();
        message_queue_item::ActiveModel {
            id: Set(id.to_owned()),
            conversation_id: Set(7),
            position: Set(position),
            content: Set(r#"[{"type":"text","text":"hi"}]"#.to_owned()),
            mode_id: Set(None),
            status: Set(status),
            failure_kind: Set(None),
            failure_message: Set(None),
            created_at: Set(now),
            updated_at: Set(now),
        }
    }

    /// 空库跑完迁移后，新表能写能读，每个字段原样读回，按位置排序。
    #[tokio::test]
    async fn fresh_db_reads_and_writes_queue_items() {
        let conn = migrated_db_with_conversation().await;

        let mut failed = item("item-b", 2, MessageQueueStatus::Failed);
        failed.mode_id = Set(Some("plan".to_owned()));
        failed.failure_kind = Set(Some("auth".to_owned()));
        failed.failure_message = Set(Some("没有登录".to_owned()));
        failed.insert(&conn).await.expect("insert failed item");
        item("item-a", 1, MessageQueueStatus::Queued)
            .insert(&conn)
            .await
            .expect("insert queued item");

        let rows = message_queue_item::Entity::find()
            .filter(message_queue_item::Column::ConversationId.eq(7))
            .order_by_asc(message_queue_item::Column::Position)
            .all(&conn)
            .await
            .expect("rows decode");
        let ids: Vec<&str> = rows.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, ["item-a", "item-b"]);
        assert_eq!(rows[0].status, MessageQueueStatus::Queued);
        assert_eq!(rows[0].mode_id, None);
        assert_eq!(rows[0].content, r#"[{"type":"text","text":"hi"}]"#);
        assert_eq!(rows[1].status, MessageQueueStatus::Failed);
        assert_eq!(rows[1].mode_id.as_deref(), Some("plan"));
        assert_eq!(rows[1].failure_kind.as_deref(), Some("auth"));
        assert_eq!(rows[1].failure_message.as_deref(), Some("没有登录"));

        // 状态的每个取值都能写进去、读回来。
        for (n, status) in [MessageQueueStatus::Sending, MessageQueueStatus::Sent]
            .into_iter()
            .enumerate()
        {
            let id = format!("item-s{n}");
            item(&id, 10 + n as i32, status)
                .insert(&conn)
                .await
                .expect("insert");
            let row = message_queue_item::Entity::find_by_id(id)
                .one(&conn)
                .await
                .expect("decode")
                .expect("exists");
            assert_eq!(row.status, status);
        }
    }

    /// 条目 id 是主键：同一个 id 写第二行会被拒绝，去重靠它兜底。
    #[tokio::test]
    async fn same_item_id_cannot_be_inserted_twice() {
        let conn = migrated_db_with_conversation().await;
        item("dup", 1, MessageQueueStatus::Queued)
            .insert(&conn)
            .await
            .expect("first insert");
        let second = item("dup", 2, MessageQueueStatus::Queued)
            .insert(&conn)
            .await;
        assert!(second.is_err(), "a second row with the same id must fail");
        let count = message_queue_item::Entity::find()
            .all(&conn)
            .await
            .expect("rows")
            .len();
        assert_eq!(count, 1);
    }

    /// 会话的行真被删掉时（不是软删除），它的排队条目跟着删。
    #[tokio::test]
    async fn hard_deleting_conversation_cascades_to_queue_items() {
        let conn = migrated_db_with_conversation().await;
        item("gone", 1, MessageQueueStatus::Queued)
            .insert(&conn)
            .await
            .expect("insert");
        conn.execute(sql("DELETE FROM conversation WHERE id = 7"))
            .await
            .expect("delete conversation");
        let left = message_queue_item::Entity::find()
            .all(&conn)
            .await
            .expect("rows");
        assert!(left.is_empty());
    }

    /// 排队条目必须挂在一个存在的会话上。
    #[tokio::test]
    async fn queue_item_requires_existing_conversation() {
        let conn = migrated_db_with_conversation().await;
        item("ok", 1, MessageQueueStatus::Queued)
            .insert(&conn)
            .await
            .expect("item on an existing conversation");
        let mut orphan = item("orphan", 2, MessageQueueStatus::Queued);
        orphan.conversation_id = Set(999);
        assert!(orphan.insert(&conn).await.is_err());
    }

    /// 「清掉 7 天前已发的行」按状态加更新时间筛，能正确只删过期的已发行。
    #[tokio::test]
    async fn expired_sent_rows_can_be_purged_by_status_and_time() {
        let conn = migrated_db_with_conversation().await;
        let mut old_sent = item("old-sent", 1, MessageQueueStatus::Sent);
        old_sent.updated_at = Set(Utc::now() - Duration::days(8));
        old_sent.insert(&conn).await.expect("old sent");
        item("new-sent", 2, MessageQueueStatus::Sent)
            .insert(&conn)
            .await
            .expect("new sent");
        let mut old_queued = item("old-queued", 3, MessageQueueStatus::Queued);
        old_queued.updated_at = Set(Utc::now() - Duration::days(8));
        old_queued.insert(&conn).await.expect("old queued");

        message_queue_item::Entity::delete_many()
            .filter(message_queue_item::Column::Status.eq(MessageQueueStatus::Sent))
            .filter(message_queue_item::Column::UpdatedAt.lt(Utc::now() - Duration::days(7)))
            .exec(&conn)
            .await
            .expect("purge");

        let mut ids: Vec<String> = message_queue_item::Entity::find()
            .all(&conn)
            .await
            .expect("rows")
            .into_iter()
            .map(|r| r.id)
            .collect();
        ids.sort();
        assert_eq!(ids, ["new-sent", "old-queued"]);
    }
}
