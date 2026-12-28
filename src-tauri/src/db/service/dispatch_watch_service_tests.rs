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

/// 旧版留下的样子：「调度」标签建过、记着编号，别的什么都没有。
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

    /// 旧版派出去的：只有标签那一行，不经过新版的入口。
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

    async fn let_go(&self) -> Vec<i32> {
        let mut ids: Vec<i32> = let_go_ids(&self.db.conn)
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

/// 升级：以前带标签的照旧盯，已经摘掉标签的、删掉的不算；什么都不用补，库里不多东西。
#[tokio::test]
async fn sessions_tagged_before_the_upgrade_are_watched() {
    let f = fixture().await;
    let a = f.tagged_before_upgrade().await;
    let b = f.tagged_before_upgrade().await;
    let _untagged = f.session().await;
    let deleted = f.tagged_before_upgrade().await;
    conversation_service::soft_delete(&f.db.conn, deleted)
        .await
        .unwrap();

    assert_eq!(f.watch_list().await, vec![a, b]);
    assert!(f.let_go().await.is_empty());

    stop_watching(&f.db.conn, a).await.unwrap();
    assert_eq!(f.watch_list().await, vec![b]);
    start_watching(&f.db.conn, a).await.unwrap();
    assert_eq!(f.watch_list().await, vec![a, b]);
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

/// 改标签：别的会话不受影响；标签本来就在的再加一次，移出去的不回来；摘掉再打上算重新
/// 派的，移出过也重新盯。旧版里摘掉的（移出的记录还在）再打上也一样。
#[tokio::test]
async fn putting_the_tag_on_afresh_watches_again() {
    let f = fixture().await;
    let kept = f.tagged_before_upgrade().await;
    let moved = f.tagged_before_upgrade().await;
    stop_watching(&f.db.conn, moved).await.unwrap();
    f.set_tag(moved, &[f.tag], &[]).await;
    assert_eq!(f.watch_list().await, vec![kept]);

    f.set_tag(moved, &[], &[f.tag]).await;
    assert_eq!(f.watch_list().await, vec![kept]);
    assert!(f.let_go().await.is_empty(), "nothing left to remember");
    f.set_tag(moved, &[f.tag], &[]).await;
    assert_eq!(f.watch_list().await, vec![kept, moved]);

    stop_watching(&f.db.conn, moved).await.unwrap();
    conversation_tag_link::Entity::delete_by_id((moved, f.tag))
        .exec(&f.db.conn)
        .await
        .unwrap();
    assert_eq!(f.watch_list().await, vec![kept]);
    f.set_tag(moved, &[f.tag], &[]).await;
    assert_eq!(f.watch_list().await, vec![kept, moved]);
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
async fn only_well_formed_let_go_keys_count() {
    let f = fixture().await;
    for key in [
        "dispatch.let_go.conversation.12",
        "dispatch.let_go.conversation.123",
        "dispatch.let_go.conversation.x",
        "dispatch.let_go.conversationx.7",
        "dispatch.last_result.conversation.9",
    ] {
        app_metadata_service::upsert_value(&f.db.conn, key, "1")
            .await
            .unwrap();
    }
    assert_eq!(f.let_go().await, vec![12, 123]);
    start_watching(&f.db.conn, 12).await.unwrap();
    assert_eq!(f.let_go().await, vec![123]);
}

/// 删会话：「移出去了」和最后的结果一起没了。恢复的带着标签、又没有移出的记录：重新盯上，
/// 移出去过的也一样，和别的派出去的活一个规矩。
#[tokio::test]
async fn deleting_forgets_and_restoring_watches_again() {
    let f = fixture().await;
    let watched = f.tagged_before_upgrade().await;
    let let_go = f.tagged_before_upgrade().await;
    stop_watching(&f.db.conn, let_go).await.unwrap();
    for id in [watched, let_go] {
        save_last_result(&f.db.conn, id, &done("登录页改好了"))
            .await
            .unwrap();
        conversation_service::soft_delete(&f.db.conn, id)
            .await
            .unwrap();
    }
    assert!(f.let_go().await.is_empty());
    assert!(f.watch_list().await.is_empty());
    assert!(last_results(&f.db.conn, &[watched, let_go])
        .await
        .unwrap()
        .is_empty());

    for id in [watched, let_go] {
        assert!(
            conversation_service::restore_soft_deleted(&f.db.conn, id, f.folder)
                .await
                .unwrap()
        );
    }
    assert_eq!(f.watch_list().await, vec![watched, let_go]);
}

/// 复制会话（分叉、换会话时保留旧历史的那一行）：标签跟着走，盯不盯跟着原来的，最后的
/// 结果不复制。
#[tokio::test]
async fn a_copy_is_watched_only_when_the_original_is() {
    let f = fixture().await;
    let watched = f.tagged_before_upgrade().await;
    let let_go = f.tagged_before_upgrade().await;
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

/// 「用提问工具问」那句一个会话只交代一次：同时来两条只有一条拿到，没发成的退回去；删会话
/// 一起删；复制出来的会话里已经有那句，不再交代。
#[tokio::test]
async fn the_ask_note_is_claimed_once() {
    let f = fixture().await;
    let (a, b) = (f.session().await, f.session().await);
    let conn = &f.db.conn;
    let both = tokio::join!(claim_ask_note(conn, a), claim_ask_note(conn, a));
    assert_ne!(both.0.unwrap(), both.1.unwrap());
    release_ask_note(conn, a).await.unwrap();
    assert!(claim_ask_note(conn, a).await.unwrap());
    assert!(claim_ask_note(conn, b).await.unwrap(), "each has its own");

    let copy = f.session().await;
    copy_records(conn, a, copy).await.unwrap();
    assert!(!claim_ask_note(conn, copy).await.unwrap());

    conversation_service::soft_delete(conn, a).await.unwrap();
    assert!(claim_ask_note(conn, a).await.unwrap(), "forgotten with it");
}

/// 「断了」说到哪一次：读得回来，后一次盖掉前一次，读坏了的当没说过；删会话一起删。
#[tokio::test]
async fn the_told_break_is_kept_until_the_session_is_deleted() {
    let f = fixture().await;
    let (a, b) = (f.session().await, f.session().await);
    let conn = &f.db.conn;
    let first = Utc::now();
    let second = first + chrono::Duration::nanoseconds(1);
    assert_eq!(told_lost(conn, a).await.unwrap(), None);
    for at in [first, second] {
        keep_told_lost(conn, a, at).await.unwrap();
        assert_eq!(told_lost(conn, a).await.unwrap(), Some(at));
    }
    app_metadata_service::upsert_value(conn, &told_lost_key(b), "not a time")
        .await
        .unwrap();
    assert_eq!(told_lost(conn, b).await.unwrap(), None);

    conversation_service::soft_delete(conn, a).await.unwrap();
    assert_eq!(told_lost(conn, a).await.unwrap(), None);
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
