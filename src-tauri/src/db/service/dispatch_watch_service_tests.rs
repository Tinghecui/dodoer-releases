use super::*;
use crate::db::service::{conversation_service, conversation_tag_service};
use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
use crate::db::AppDatabase;
use crate::models::AgentType;

struct Fixture {
    db: AppDatabase,
    folder: i32,
    tag: i32,
}

/// 老数据的样子：「调度」标签建过、记着编号，盯的记录还从来没补过。
async fn fixture() -> Fixture {
    let db = fresh_in_memory_db().await;
    let folder = seed_folder(&db, "/tmp/codeg-dispatch-watching").await;
    let tag = conversation_tag_service::create_tag(&db.conn, None, "调度", "#6366f1")
        .await
        .unwrap()
        .id;
    app_metadata_service::upsert_value(&db.conn, DISPATCH_TAG_KEY, &tag.to_string())
        .await
        .unwrap();
    Fixture { db, folder, tag }
}

impl Fixture {
    async fn session(&self) -> i32 {
        seed_conversation(&self.db, self.folder, AgentType::ClaudeCode).await
    }

    /// 升级前就带着标签：直接写标签那一行，不经过会顺手记「还在盯」的入口。
    async fn tagged_before_upgrade(&self) -> i32 {
        use sea_orm::{ActiveModelTrait, Set};
        let id = self.session().await;
        conversation_tag_link::ActiveModel {
            conversation_id: Set(id),
            tag_id: Set(self.tag),
            created_at: Set(Utc::now()),
        }
        .insert(&self.db.conn)
        .await
        .unwrap();
        id
    }

    async fn set_tag(&self, id: i32, add: &[i32], remove: &[i32]) {
        conversation_tag_service::update_conversation_tags(&self.db.conn, id, add, remove)
            .await
            .unwrap();
    }

    async fn watching(&self) -> Vec<i32> {
        let mut ids: Vec<i32> = watching_ids(&self.db.conn)
            .await
            .unwrap()
            .into_iter()
            .collect();
        ids.sort_unstable();
        ids
    }

    async fn watch_list(&self) -> Vec<i32> {
        crate::commands::dispatch_tools::watched_session_ids(&self.db.conn)
            .await
            .unwrap()
    }
}

/// 升级：以前带标签的照旧盯，已经摘掉标签的、删掉的不算；只补一次，之后移出去的不会
/// 因为标签还在又被补回来。
#[tokio::test]
async fn old_data_is_seeded_from_the_tag_exactly_once() {
    let f = fixture().await;
    let a = f.tagged_before_upgrade().await;
    let b = f.tagged_before_upgrade().await;
    let _untagged = f.session().await;
    let deleted = f.tagged_before_upgrade().await;
    conversation_service::soft_delete(&f.db.conn, deleted)
        .await
        .unwrap();

    assert_eq!(f.watch_list().await, vec![a, b]);
    assert_eq!(f.watching().await, vec![a, b]);

    stop_watching(&f.db.conn, a).await.unwrap();
    ensure_seeded(&f.db.conn, f.tag).await.unwrap();
    assert_eq!(f.watch_list().await, vec![b]);
}

/// 装上、退回旧版又派了活、再装上：退回期间派的（旧版只打标签）照样在名单上，这边移出
/// 去的不回来。
#[tokio::test]
async fn what_an_older_version_handed_out_in_between_is_watched() {
    let f = fixture().await;
    let kept = f.tagged_before_upgrade().await;
    let let_go = f.tagged_before_upgrade().await;
    assert_eq!(f.watch_list().await, vec![kept, let_go]);
    stop_watching(&f.db.conn, let_go).await.unwrap();

    let in_between = f.tagged_before_upgrade().await;
    assert_eq!(f.watch_list().await, vec![kept, in_between]);
}

/// 升级以后第一件事就是改标签（还没人读过名单）：先补记录再改，别的会话照旧在名单上，
/// 摘掉标签的不会在之后补记录时回来。
#[tokio::test]
async fn a_tag_edit_before_the_first_read_does_not_lose_or_revive_anything() {
    let f = fixture().await;
    let kept = f.tagged_before_upgrade().await;
    let dropped = f.tagged_before_upgrade().await;
    f.set_tag(dropped, &[], &[f.tag]).await;
    assert_eq!(f.watch_list().await, vec![kept]);

    // 标签本来就在的再加一次不算新打上。
    stop_watching(&f.db.conn, kept).await.unwrap();
    f.set_tag(kept, &[f.tag], &[]).await;
    assert!(f.watch_list().await.is_empty());
    // 摘掉再打上才重新盯。
    f.set_tag(dropped, &[f.tag], &[]).await;
    assert_eq!(f.watch_list().await, vec![dropped]);
}

/// 补到一半失败：连「补过了」的记号一起退回去，下次再补，不会变成一个都不盯。
#[tokio::test]
async fn a_failed_seeding_leaves_no_mark_behind() {
    let f = fixture().await;
    let a = f.tagged_before_upgrade().await;
    f.db.conn
        .execute_unprepared(
            "CREATE TRIGGER refuse_watching BEFORE INSERT ON app_metadata \
             WHEN NEW.key LIKE 'dispatch.watching.conversation.%' \
             BEGIN SELECT RAISE(ABORT, 'refused'); END",
        )
        .await
        .unwrap();
    assert!(ensure_seeded(&f.db.conn, f.tag).await.is_err());
    assert!(
        crate::commands::dispatch_tools::watched_session_ids(&f.db.conn)
            .await
            .is_err(),
        "an unread list is an error, not an empty one"
    );
    f.db.conn
        .execute_unprepared("DROP TRIGGER refuse_watching")
        .await
        .unwrap();
    assert_eq!(f.watch_list().await, vec![a]);
}

/// 不按条数截断：三百个都在名单上。
#[tokio::test]
async fn the_list_is_not_cut_at_any_length() {
    let f = fixture().await;
    let mut ids = Vec::new();
    for _ in 0..300 {
        ids.push(f.tagged_before_upgrade().await);
    }
    assert_eq!(f.watch_list().await, ids);
}

/// 别的键不会混进来：编号是另一个的前缀、名字像的、坏掉的都不算。
#[tokio::test]
async fn only_well_formed_watching_keys_count() {
    let f = fixture().await;
    for key in [
        "dispatch.watching.conversation.12",
        "dispatch.watching.conversation.123",
        "dispatch.watching.conversation.x",
        "dispatch.watching.conversationx.7",
        "dispatch.watching.seeded",
        "dispatch.last_result.conversation.9",
    ] {
        app_metadata_service::upsert_value(&f.db.conn, key, "1")
            .await
            .unwrap();
    }
    assert_eq!(f.watching().await, vec![12, 123]);
    stop_watching(&f.db.conn, 12).await.unwrap();
    assert_eq!(f.watching().await, vec![123]);
}

/// 删会话：盯的记录和最后的结果一起没了。从回收里恢复的带着标签，但不会自己又被盯上。
#[tokio::test]
async fn deleting_forgets_and_restoring_does_not_watch_again() {
    let f = fixture().await;
    let id = f.tagged_before_upgrade().await;
    assert_eq!(f.watch_list().await, vec![id]);
    save_last_result(&f.db.conn, id, &done("登录页改好了"))
        .await
        .unwrap();

    conversation_service::soft_delete(&f.db.conn, id)
        .await
        .unwrap();
    assert!(f.watching().await.is_empty());
    assert!(last_results(&f.db.conn, &[id]).await.unwrap().is_empty());

    assert!(
        conversation_service::restore_soft_deleted(&f.db.conn, id, f.folder)
            .await
            .unwrap()
    );
    assert_eq!(
        dispatched_ids(&f.db.conn, f.tag).await.unwrap(),
        vec![id],
        "still one of the dispatched sessions"
    );
    assert!(f.watch_list().await.is_empty());
}

/// 复制会话（分叉、换会话时保留旧历史的那一行）：标签跟着走，盯不盯跟着原来的，最后的
/// 结果不复制。
#[tokio::test]
async fn a_copy_is_watched_only_when_the_original_is() {
    let f = fixture().await;
    let watched = f.tagged_before_upgrade().await;
    let let_go = f.tagged_before_upgrade().await;
    ensure_seeded(&f.db.conn, f.tag).await.unwrap();
    stop_watching(&f.db.conn, let_go).await.unwrap();
    for id in [watched, let_go] {
        save_last_result(&f.db.conn, id, &done("做完了"))
            .await
            .unwrap();
    }
    let (copy_a, copy_b) = (f.session().await, f.session().await);
    for (from, to) in [(watched, copy_a), (let_go, copy_b)] {
        conversation_tag_service::copy_conversation_tags(&f.db.conn, from, to)
            .await
            .unwrap();
    }
    assert_eq!(
        dispatched_ids(&f.db.conn, f.tag).await.unwrap(),
        vec![watched, let_go, copy_a, copy_b]
    );
    assert_eq!(f.watch_list().await, vec![watched, copy_a]);
    assert!(last_results(&f.db.conn, &[copy_a, copy_b])
        .await
        .unwrap()
        .is_empty());
}

/// 会话没有单独的「归档」，最近的是「标记为已完成」（侧栏默认收起）：标签、盯不盯、最后
/// 的结果都不变。
#[tokio::test]
async fn marking_completed_changes_nothing_here() {
    use crate::db::entities::conversation::ConversationStatus;
    let f = fixture().await;
    let id = f.tagged_before_upgrade().await;
    assert_eq!(f.watch_list().await, vec![id]);
    let saved = done("做完了");
    save_last_result(&f.db.conn, id, &saved).await.unwrap();
    conversation_service::update_status(&f.db.conn, id, ConversationStatus::Completed)
        .await
        .unwrap();
    assert_eq!(f.watch_list().await, vec![id]);
    assert_eq!(
        last_results(&f.db.conn, &[id]).await.unwrap().get(&id),
        Some(&saved)
    );
}

/// 一个会话只留最近一条结果；读坏了的当没有，不连累别的。
#[tokio::test]
async fn the_last_result_is_replaced_and_a_broken_one_is_skipped() {
    let f = fixture().await;
    let (a, b) = (f.session().await, f.session().await);
    save_last_result(&f.db.conn, a, &done("第一轮"))
        .await
        .unwrap();
    let second = LastResult {
        kind: LastResultKind::Error,
        code: Some("turn_failed_refusal".into()),
        ..done("第二轮")
    };
    save_last_result(&f.db.conn, a, &second).await.unwrap();
    app_metadata_service::upsert_value(&f.db.conn, &last_result_key(b), "not json")
        .await
        .unwrap();
    let found = last_results(&f.db.conn, &[a, b]).await.unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[&a], second);
}

/// 「是不是派出去的」：带标签、没删才是；一个标签都没记过时不是。
#[tokio::test]
async fn dispatched_means_tagged_and_not_deleted() {
    let f = fixture().await;
    let tagged = f.tagged_before_upgrade().await;
    let plain = f.session().await;
    assert!(is_dispatched(&f.db.conn, tagged).await.unwrap());
    assert!(!is_dispatched(&f.db.conn, plain).await.unwrap());
    conversation_service::soft_delete(&f.db.conn, tagged)
        .await
        .unwrap();
    assert!(!is_dispatched(&f.db.conn, tagged).await.unwrap());
}

fn done(text: &str) -> LastResult {
    LastResult {
        at: Utc::now(),
        kind: LastResultKind::Done,
        text: Some(text.to_string()),
        code: None,
    }
}
