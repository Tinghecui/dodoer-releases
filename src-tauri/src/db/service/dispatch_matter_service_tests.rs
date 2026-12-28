use super::*;
use crate::db::service::dispatch_watch_service::DISPATCH_TAG_KEY;
use crate::db::service::{conversation_service, conversation_tag_service};
use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
use crate::db::AppDatabase;
use crate::models::AgentType;

const DISPATCHER: i32 = 900;

struct Fixture {
    db: AppDatabase,
    folder: i32,
    tag: i32,
}

async fn fixture() -> Fixture {
    let db = fresh_in_memory_db().await;
    let folder = seed_folder(&db, "/tmp/codeg-dispatch-matters").await;
    let tag = conversation_tag_service::create_tag(&db.conn, None, "调度", "#6366f1")
        .await
        .unwrap()
        .id;
    app_metadata_service::upsert_value(&db.conn, DISPATCH_TAG_KEY, &tag.to_string())
        .await
        .unwrap();
    Fixture { db, folder, tag }
}

/// 用户说 `said` 的那一轮，`minute` 不同就是另一轮。
fn said(minute: i64, said: &str) -> DispatcherTurn {
    DispatcherTurn {
        dispatcher: DISPATCHER,
        started_at: DateTime::from_timestamp_millis(1_800_000_000_000 + minute * 60_000).unwrap(),
        by_user: true,
        said: Some(said.to_string()),
    }
}

/// 巡检叫醒的那一轮。
fn woken(minute: i64) -> DispatcherTurn {
    DispatcherTurn {
        by_user: false,
        said: None,
        ..said(minute, "")
    }
}

fn named(name: &str) -> MatterChoice {
    MatterChoice {
        name: Some(name.to_string()),
        ..Default::default()
    }
}

fn same_as(id: i32) -> MatterChoice {
    MatterChoice {
        same_as: Some(id),
        ..Default::default()
    }
}

impl Fixture {
    /// 带「调度」标签的会话。
    async fn session(&self) -> i32 {
        let id = seed_conversation(&self.db, self.folder, AgentType::ClaudeCode).await;
        self.set_tag(id, &[self.tag], &[]).await;
        id
    }

    async fn set_tag(&self, id: i32, add: &[i32], remove: &[i32]) {
        conversation_tag_service::update_conversation_tags(&self.db.conn, id, add, remove)
            .await
            .unwrap();
    }

    async fn place(&self, id: i32, turn: &DispatcherTurn, choice: MatterChoice) {
        place(&self.db.conn, id, Some(turn), &choice).await.unwrap();
    }

    /// 在 `turn` 里新派一个。
    async fn hand_out(&self, turn: &DispatcherTurn, choice: MatterChoice) -> i32 {
        let id = self.session().await;
        self.place(id, turn, choice).await;
        id
    }

    /// 两个以上会话的各件事：名字和里面的会话。
    async fn matters(&self) -> Vec<(Option<String>, Vec<i32>)> {
        let ids =
            crate::db::service::dispatch_watch_service::dispatched_ids(&self.db.conn, self.tag)
                .await
                .unwrap();
        matters(&self.db.conn, &ids.into_iter().collect())
            .await
            .unwrap()
            .into_iter()
            .map(|m| (m.name, m.conversation_ids))
            .collect()
    }

    /// 库里和归拢有关的键，一共几行。
    async fn rows(&self) -> usize {
        let keys: Vec<String> = app_metadata::Entity::find()
            .select_only()
            .column(app_metadata::Column::Key)
            .into_tuple()
            .all(&self.db.conn)
            .await
            .unwrap();
        keys.iter()
            .filter(|key| key.starts_with("dispatch.matter"))
            .count()
    }
}

fn group(name: &str, ids: &[i32]) -> (Option<String>, Vec<i32>) {
    (Some(name.to_string()), ids.to_vec())
}

#[tokio::test]
async fn what_one_message_hands_out_is_one_matter() {
    let f = fixture().await;
    let first = said(0, "登录页改版");
    let (a, b, c) = (
        f.hand_out(&first, Default::default()).await,
        f.hand_out(&first, Default::default()).await,
        f.hand_out(&first, Default::default()).await,
    );
    // 下一句话是另一件；只派了一个的不成组。
    let next = said(5, "修支付超时");
    let alone = f.hand_out(&next, Default::default()).await;
    assert_eq!(f.matters().await, vec![group("登录页改版", &[a, b, c])]);
    let more = f.hand_out(&next, Default::default()).await;
    assert_eq!(
        f.matters().await,
        vec![
            group("登录页改版", &[a, b, c]),
            group("修支付超时", &[alone, more])
        ]
    );
}

#[tokio::test]
async fn three_at_the_same_time_make_one_matter() {
    let f = fixture().await;
    let turn = said(0, "升级依赖");
    let (a, b, c) = (f.session().await, f.session().await, f.session().await);
    let none = MatterChoice::default();
    let (x, y, z) = tokio::join!(
        place(&f.db.conn, a, Some(&turn), &none),
        place(&f.db.conn, b, Some(&turn), &none),
        place(&f.db.conn, c, Some(&turn), &none),
    );
    x.and(y).and(z).unwrap();
    assert_eq!(f.matters().await, vec![group("升级依赖", &[a, b, c])]);
}

/// 同一轮里名字不同的分开；没写名字的不混进写了名字的里。
#[tokio::test]
async fn different_names_in_one_turn_are_different_matters() {
    let f = fixture().await;
    let turn = said(0, "改登录页，再查一下慢查询");
    let login = f.hand_out(&turn, named("登录页")).await;
    let slow = f.hand_out(&turn, named("慢查询")).await;
    let plain = f.hand_out(&turn, Default::default()).await;
    let login2 = f.hand_out(&turn, named("登录页")).await;
    let slow2 = f.hand_out(&turn, named("慢查询")).await;
    let plain2 = f.hand_out(&turn, Default::default()).await;
    assert_eq!(
        f.matters().await,
        vec![
            group("登录页", &[login, login2]),
            group("慢查询", &[slow, slow2]),
            group("改登录页，再查一下慢查询", &[plain, plain2]),
        ]
    );
    // 别的一轮里同名的不算同一件。
    let other = f.hand_out(&said(9, "再来"), named("登录页")).await;
    let shown = f.matters().await;
    assert!(shown.iter().all(|(_, ids)| !ids.contains(&other)));
}

/// 巡检叫醒的那一轮里派的各自单个，写明了才归。
#[tokio::test]
async fn a_turn_woken_by_the_watch_groups_only_what_is_named() {
    let f = fixture().await;
    let turn = woken(0);
    f.hand_out(&turn, Default::default()).await;
    f.hand_out(&turn, Default::default()).await;
    assert!(f.matters().await.is_empty());
    assert_eq!(f.rows().await, 0);

    let a = f.hand_out(&turn, named("补测试")).await;
    let b = f.hand_out(&turn, named("补测试")).await;
    assert_eq!(f.matters().await, vec![group("补测试", &[a, b])]);
    // 不知道是哪一轮的，也不归。
    let c = f.session().await;
    place(&f.db.conn, c, None, &Default::default())
        .await
        .unwrap();
    assert_eq!(f.matters().await.len(), 1);
}

#[tokio::test]
async fn work_added_later_joins_the_matter_it_names() {
    let f = fixture().await;
    let turn = said(0, "登录页改版");
    let a = f.hand_out(&turn, Default::default()).await;
    let b = f.hand_out(&turn, Default::default()).await;
    let later = f.hand_out(&said(60, "文案也改一下"), same_as(b)).await;
    assert_eq!(f.matters().await, vec![group("登录页改版", &[a, b, later])]);

    // 以前派的、没归过事的那种：两个一起成一件，没有名字。
    let old = f.session().await;
    let new = f.hand_out(&woken(70), same_as(old)).await;
    assert_eq!(
        f.matters().await,
        vec![group("登录页改版", &[a, b, later]), (None, vec![old, new])]
    );
}

/// 给旧会话发话：归过的不动，没归过的进这一轮这件，写明是另一件的整个挪过去。
#[tokio::test]
async fn a_follow_up_stays_unless_it_says_otherwise() {
    let f = fixture().await;
    let turn = said(0, "登录页改版");
    let a = f.hand_out(&turn, Default::default()).await;
    let b = f.hand_out(&turn, Default::default()).await;
    let old = f.session().await;

    let follow = said(60, "改下按钮颜色，旧的那个也看看");
    f.place(a, &follow, Default::default()).await;
    f.place(old, &follow, Default::default()).await;
    assert_eq!(f.matters().await, vec![group("登录页改版", &[a, b])]);
    let new = f.hand_out(&follow, Default::default()).await;
    assert_eq!(
        f.matters().await,
        vec![
            group("登录页改版", &[a, b]),
            group("改下按钮颜色，旧的那个也看看", &[old, new])
        ]
    );
    // 写的就是它现在那件的名字：不动。
    f.place(a, &said(70, "接着改"), named("登录页改版")).await;
    assert_eq!(f.matters().await[0], group("登录页改版", &[a, b]));

    f.place(a, &said(80, "换个活"), same_as(new)).await;
    let c = f.hand_out(&turn, Default::default()).await;
    assert_eq!(
        f.matters().await,
        vec![
            group("改下按钮颜色，旧的那个也看看", &[a, old, new]),
            group("登录页改版", &[b, c])
        ],
        "in one matter only"
    );
}

#[tokio::test]
async fn the_user_can_move_split_and_rename() {
    let f = fixture().await;
    let turn = said(0, "登录页改版");
    let a = f.hand_out(&turn, Default::default()).await;
    let b = f.hand_out(&turn, Default::default()).await;
    let c = f.hand_out(&turn, Default::default()).await;
    let old = f.session().await;
    let conn = &f.db.conn;

    assert!(rename(conn, b, "登录").await.unwrap());
    assert_eq!(f.matters().await, vec![group("登录", &[a, b, c])]);
    // 没归过事的没有名字可改。
    assert!(!rename(conn, old, "旧的").await.unwrap());

    move_to(conn, a, None).await.unwrap();
    assert_eq!(f.matters().await, vec![group("登录", &[b, c])]);
    // 单独出来的，之后再给它发话也不会又被归进哪一轮。
    let follow = said(60, "两个都再看看");
    f.place(a, &follow, Default::default()).await;
    let d = f.hand_out(&follow, Default::default()).await;
    let e = f.hand_out(&follow, Default::default()).await;
    assert_eq!(
        f.matters().await,
        vec![group("登录", &[b, c]), group("两个都再看看", &[d, e])]
    );

    move_to(conn, c, Some(old)).await.unwrap();
    move_to(conn, b, Some(b)).await.unwrap();
    assert_eq!(
        f.matters().await,
        vec![(None, vec![c, old]), group("两个都再看看", &[d, e])]
    );
    // 用户改过名字的那件，同一轮里再派的还归进来，名字照用户的。
    let g = f.hand_out(&turn, Default::default()).await;
    assert!(f.matters().await.contains(&group("登录", &[b, g])));
}

/// 会话删掉、摘掉标签、标签整个删掉：记录都清干净。
#[tokio::test]
async fn nothing_is_left_behind() {
    let f = fixture().await;
    let turn = said(0, "登录页改版");
    let a = f.hand_out(&turn, Default::default()).await;
    let b = f.hand_out(&turn, Default::default()).await;
    let c = f.hand_out(&turn, Default::default()).await;
    assert_eq!(f.rows().await, 4);

    conversation_service::soft_delete(&f.db.conn, a)
        .await
        .unwrap();
    assert_eq!(f.matters().await, vec![group("登录页改版", &[b, c])]);
    f.set_tag(b, &[], &[f.tag]).await;
    assert!(f.matters().await.is_empty());
    assert_eq!(f.rows().await, 2, "the last one and its matter");
    conversation_service::soft_delete(&f.db.conn, c)
        .await
        .unwrap();
    assert_eq!(f.rows().await, 0);

    // 再打上标签是重新派的，不回到原来那件。
    f.set_tag(b, &[f.tag], &[]).await;
    assert_eq!(f.rows().await, 0);

    for _ in 0..2 {
        f.hand_out(&said(9, "升级依赖"), Default::default()).await;
    }
    assert_eq!(f.rows().await, 3);
    conversation_tag_service::delete_tag(&f.db.conn, f.tag)
        .await
        .unwrap();
    assert_eq!(f.rows().await, 0);
}

/// 复制出来的会话带着标签，不带归在哪件事里。
#[tokio::test]
async fn a_copy_belongs_to_no_matter() {
    let f = fixture().await;
    let turn = said(0, "登录页改版");
    let a = f.hand_out(&turn, Default::default()).await;
    let b = f.hand_out(&turn, Default::default()).await;
    let copy = seed_conversation(&f.db, f.folder, AgentType::ClaudeCode).await;
    conversation_tag_service::copy_conversation_tags(&f.db.conn, a, copy)
        .await
        .unwrap();
    assert_eq!(f.matters().await, vec![group("登录页改版", &[a, b])]);
}

/// 名字那一行读坏了：还在一起，只是没有名字，也还改得了名。
#[tokio::test]
async fn an_unreadable_name_does_not_break_the_group() {
    let f = fixture().await;
    let turn = said(0, "登录页改版");
    let a = f.hand_out(&turn, Default::default()).await;
    let b = f.hand_out(&turn, Default::default()).await;
    let matter = matter_of(&f.db.conn, a).await.unwrap().unwrap();
    write(&f.db.conn, &matter_key(&matter), "{oops")
        .await
        .unwrap();
    assert_eq!(f.matters().await, vec![(None, vec![a, b])]);
    assert!(rename(&f.db.conn, a, "登录").await.unwrap());
    assert_eq!(f.matters().await, vec![group("登录", &[a, b])]);
}
