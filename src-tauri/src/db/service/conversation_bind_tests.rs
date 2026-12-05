//! `bind_external_id` 和会话的更新时间：只是打开旧对话（同一个会话编号再绑一次）
//! 不能把它顶到「最近」最上面；真的换了会话、第一次绑定时照旧写成现在。
use chrono::{DateTime, Duration};
use sea_orm::sea_query::Expr;

use super::*;
use crate::db::test_helpers::{fresh_in_memory_db, seed_folder};

async fn updated_at(conn: &DatabaseConnection, id: i32) -> DateTime<Utc> {
    conversation::Entity::find_by_id(id)
        .one(conn)
        .await
        .expect("query")
        .expect("row")
        .updated_at
}

/// 把更新时间往前拨 12 小时，返回拨后的值。
async fn push_back_12h(conn: &DatabaseConnection, id: i32) -> DateTime<Utc> {
    let earlier = Utc::now() - Duration::hours(12);
    conversation::Entity::update_many()
        .col_expr(conversation::Column::UpdatedAt, Expr::value(earlier))
        .filter(conversation::Column::Id.eq(id))
        .exec(conn)
        .await
        .expect("push back updated_at");
    updated_at(conn, id).await
}

async fn bound_row(conn: &DatabaseConnection, folder: i32, session: &str) -> i32 {
    let row = create(conn, folder, AgentType::Codex, Some("旧对话".into()), None)
        .await
        .expect("create");
    bind_external_id(conn, row.id, session, &[])
        .await
        .expect("first bind");
    row.id
}

#[tokio::test]
async fn rebinding_the_same_session_keeps_updated_at() {
    let db = fresh_in_memory_db().await;
    let folder = seed_folder(&db, "/tmp/demo-bind-same").await;
    let id = bound_row(&db.conn, folder, "S1").await;
    let before = push_back_12h(&db.conn, id).await;

    for _ in 0..2 {
        let preserved = bind_external_id(&db.conn, id, "S1", &[])
            .await
            .expect("rebind the same session");
        assert_eq!(preserved, None);
    }

    assert_eq!(
        updated_at(&db.conn, id).await,
        before,
        "只是恢复同一个会话，更新时间不能变"
    );
}

#[tokio::test]
async fn first_bind_still_stamps_updated_at() {
    let db = fresh_in_memory_db().await;
    let folder = seed_folder(&db, "/tmp/demo-bind-first").await;
    let row = create(&db.conn, folder, AgentType::Codex, None, None)
        .await
        .expect("create");
    let before = push_back_12h(&db.conn, row.id).await;

    bind_external_id(&db.conn, row.id, "S1", &[])
        .await
        .expect("first bind");

    assert!(
        updated_at(&db.conn, row.id).await > before,
        "第一次绑定照旧写成现在"
    );
}

#[tokio::test]
async fn moving_to_a_new_session_still_stamps_updated_at() {
    let db = fresh_in_memory_db().await;
    let folder = seed_folder(&db, "/tmp/demo-bind-move").await;

    // 新会话沿用旧会话（continues）：原地换编号。
    let carried = bound_row(&db.conn, folder, "S1").await;
    let before = push_back_12h(&db.conn, carried).await;
    let preserved = bind_external_id(&db.conn, carried, "S2", &["S1".to_string()])
        .await
        .expect("carry forward");
    assert_eq!(preserved, None);
    assert!(
        updated_at(&db.conn, carried).await > before,
        "沿用旧会话的新会话照旧写成现在"
    );

    // 换成一个不相干的会话：旧会话拆到保留行上，活着的那一行写成现在。
    let split = bound_row(&db.conn, folder, "S3").await;
    let before = push_back_12h(&db.conn, split).await;
    let preserved_id = bind_external_id(&db.conn, split, "S4", &[])
        .await
        .expect("split")
        .expect("旧会话要拆到保留行上");
    assert!(
        updated_at(&db.conn, split).await > before,
        "换了会话的那一行照旧写成现在"
    );
    assert_eq!(
        updated_at(&db.conn, preserved_id).await,
        before,
        "保留行沿用原来的更新时间"
    );
}
