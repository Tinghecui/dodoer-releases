use super::*;
use std::sync::Arc;

use async_trait::async_trait;
use chrono::{Duration, Utc};
use tokio::sync::broadcast;

use crate::acp::delegation::transport::{DispatchOp, DispatchSendMode};
use crate::acp::manager::{ConnectionManager, FirstTurn};
use crate::acp::session_info::LiveSnapshot;
use crate::acp::session_state::PendingUserMessage;
use crate::commands::dispatch_board::{list_dispatch_board_core, DispatchBoard};
use crate::commands::dispatch_send::{DispatchSessions, DriverError, SessionDriver, TargetNow};
use crate::commands::dispatch_tools::{DispatchAnswer, DispatchTools, SessionLauncher};
use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
use crate::db::AppDatabase;
use crate::models::{AgentType, DbConversationSummary};
use crate::web::event_bridge::EventEmitter;

/// 调度员在跑的那一轮从真的连接状态里读，别的都是桩。
struct Driver {
    mgr: ConnectionManager,
}

#[async_trait]
impl SessionDriver for Driver {
    async fn now(&self, _conversation_id: i32) -> TargetNow {
        TargetNow::default()
    }
    async fn turn_of(&self, dispatcher: i32) -> Option<DispatcherTurn> {
        self.mgr
            .read_newest_for_conversation(dispatcher, |s| turn_of(s, dispatcher))
            .await?
            .1
    }
    async fn live(&self) -> LiveSnapshot {
        LiveSnapshot::default()
    }
    async fn resume(&self, conversation: &DbConversationSummary) -> Result<String, String> {
        Ok(format!("conn-{}", conversation.id))
    }
    async fn send(&self, _: &str, _: i32, _: i32, _: String) -> Result<(), DriverError> {
        Ok(())
    }
    async fn steer(&self, _: &str, _: String) -> Result<(), DriverError> {
        Ok(())
    }
    async fn cancel(&self, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn wakes(&self) -> broadcast::Receiver<()> {
        broadcast::channel(1).1
    }
}

struct Launcher;

#[async_trait]
impl SessionLauncher for Launcher {
    async fn spawn(&self, _: AgentType, _: &str, _: Option<&str>) -> Result<String, String> {
        Ok("conn-new".to_string())
    }
    async fn announce(&self, _: i32, _: i32) {}
    async fn send(&self, _: &str, _: i32, _: i32, _: String) -> Result<FirstTurn, String> {
        Ok(FirstTurn::Started)
    }
    async fn abandon(&self, _: &str, _: Option<i32>) {}
}

struct Fixture {
    db: AppDatabase,
    mgr: ConnectionManager,
    tools: DispatchTools,
    dispatcher: i32,
    folder: i32,
}

async fn fixture() -> Fixture {
    let db = fresh_in_memory_db().await;
    let folder = seed_folder(&db, "/tmp/codeg-matter-shop").await;
    let dispatcher = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
    let mgr = ConnectionManager::new();
    mgr.insert_test_connection("d", AgentType::ClaudeCode, None, EventEmitter::Noop)
        .await;
    let handle = || AppDatabase {
        conn: db.conn.clone(),
    };
    let sessions = Arc::new(DispatchSessions::new(
        handle(),
        EventEmitter::Noop,
        Arc::new(Driver {
            mgr: mgr.clone_ref(),
        }),
    ));
    let tools = DispatchTools::new(handle(), EventEmitter::Noop, Arc::new(Launcher), sessions);
    let f = Fixture {
        db,
        mgr,
        tools,
        dispatcher,
        folder,
    };
    f.edit(|s| s.conversation_id = Some(dispatcher)).await;
    f
}

impl Fixture {
    /// 改调度员那条连接的状态。
    async fn edit(&self, edit: impl FnOnce(&mut SessionState)) {
        let state = self.mgr.get_state("d").await.expect("state");
        let mut s = state.write().await;
        edit(&mut s);
    }

    /// 开始新的一轮，第一条消息是 `text`；`by_user` 是不是用户发的。
    async fn turn(&self, minutes_ago: i64, text: &str) {
        let at = Utc::now() - Duration::minutes(minutes_ago);
        let by_user = direct_user_excerpt_of_text(text).is_some();
        self.edit(|s| {
            s.prompt_started_at = Some(at);
            s.pending_user_message = Some(PendingUserMessage {
                message_id: format!("m-{minutes_ago}"),
                blocks: vec![UserMessageBlock::Text { text: text.into() }],
            });
            if by_user {
                s.last_direct_user_at = Some(at);
            }
        })
        .await;
    }

    async fn start(&self, title: &str, matter: MatterAsk) -> (i32, DispatchAnswer) {
        let op = DispatchOp::StartSession {
            project: "/tmp/codeg-matter-shop".into(),
            prompt: "做一下".into(),
            agent_type: None,
            model: None,
            title: Some(title.into()),
            worktree: false,
            branch: None,
            matter,
        };
        let answer = self.tools.answer(self.dispatcher, op).await;
        assert!(answer.ok, "{}", answer.text);
        let id = answer.result.as_ref().unwrap()["session_id"]
            .as_i64()
            .unwrap();
        (i32::try_from(id).unwrap(), answer)
    }

    async fn send(&self, session_id: i32, matter: MatterAsk) -> DispatchAnswer {
        let op = DispatchOp::SendToSession {
            session_id,
            text: "再改一下".into(),
            mode: DispatchSendMode::Queue,
            matter,
        };
        self.tools.answer(self.dispatcher, op).await
    }

    async fn board(&self) -> DispatchBoard {
        list_dispatch_board_core(&self.db, &self.mgr, &[])
            .await
            .unwrap()
    }

    async fn matters(&self) -> Vec<(Option<String>, Vec<i32>)> {
        self.board()
            .await
            .matters
            .into_iter()
            .map(|m| (m.name, m.conversation_ids))
            .collect()
    }
}

fn group(name: &str, ids: &[i32]) -> (Option<String>, Vec<i32>) {
    (Some(name.to_string()), ids.to_vec())
}

/// 从工具调用一直到页面那一条：什么都不写，一句话派三个是一件，名字是那句话的开头。
#[tokio::test]
async fn one_message_shows_as_one_matter_on_the_board() {
    let f = fixture().await;
    f.turn(9, "登录页改版：接口、页面、文案\n一起动起来").await;
    let (a, _) = f.start("改接口", MatterAsk::default()).await;
    assert!(
        f.matters().await.is_empty(),
        "a single session is a plain row"
    );
    let (b, _) = f.start("改页面", MatterAsk::default()).await;
    let (c, _) = f.start("定文案", MatterAsk::default()).await;
    let name = "登录页改版：接口、页面、文案 一起动起来";
    assert_eq!(f.matters().await, vec![group(name, &[a, b, c])]);

    // 巡检叫醒的一轮：各算各的。
    f.turn(5, "〔巡检〕codeg 后端自动发的提醒").await;
    f.start("补测试", MatterAsk::default()).await;
    f.start("补说明", MatterAsk::default()).await;
    assert_eq!(f.matters().await, vec![group(name, &[a, b, c])]);
    // 用户在这一轮里插了话，之后派的就是用户要的；那句话没有存下来，不拿巡检的话当名字。
    f.edit(|s| s.last_direct_user_at = Some(Utc::now())).await;
    let (d, _) = f.start("改图标", MatterAsk::default()).await;
    let (e, _) = f.start("改配色", MatterAsk::default()).await;
    assert_eq!(
        f.matters().await,
        vec![group(name, &[a, b, c]), (None, vec![d, e])]
    );
}

#[tokio::test]
async fn sending_to_a_session_keeps_or_moves_it() {
    let f = fixture().await;
    f.turn(9, "登录页改版").await;
    let (a, _) = f.start("改接口", MatterAsk::default()).await;
    let (b, _) = f.start("改页面", MatterAsk::default()).await;
    f.turn(5, "升级依赖").await;
    let (c, _) = f.start("升依赖", MatterAsk::default()).await;
    assert!(f.send(a, MatterAsk::default()).await.ok);
    assert_eq!(f.matters().await, vec![group("登录页改版", &[a, b])]);

    let with_c = MatterAsk {
        same_matter_as: Some(c),
        matter: None,
    };
    assert!(f.send(a, with_c).await.ok);
    assert_eq!(f.matters().await, vec![group("升级依赖", &[a, c])]);

    // 没发成的不动它归在哪。
    let refused = f
        .tools
        .answer(
            f.dispatcher,
            DispatchOp::SendToSession {
                session_id: a,
                text: "  ".into(),
                mode: DispatchSendMode::Queue,
                matter: MatterAsk {
                    same_matter_as: Some(b),
                    matter: None,
                },
            },
        )
        .await;
    assert!(!refused.ok);
    assert_eq!(f.matters().await, vec![group("升级依赖", &[a, c])]);
}

/// 写的会话用不上（没有、删了、不是派出去的）：会话照样开，按默认归，并告诉调度员没用上。
#[tokio::test]
async fn a_wrong_same_matter_as_is_told_and_ignored() {
    let f = fixture().await;
    let plain = seed_conversation(&f.db, f.folder, AgentType::ClaudeCode).await;
    f.turn(9, "登录页改版").await;
    let (a, fine) = f.start("改接口", MatterAsk::default()).await;
    assert!(!fine.text.contains("same_matter_as"), "{}", fine.text);
    let mut ids = vec![a];
    for wrong in [plain, 40_404] {
        let ask = MatterAsk {
            same_matter_as: Some(wrong),
            matter: None,
        };
        let (id, answer) = f.start("改页面", ask).await;
        assert!(
            answer
                .text
                .contains(&format!("`same_matter_as` was ignored: session {wrong}")),
            "{}",
            answer.text
        );
        ids.push(id);
    }
    assert_eq!(f.matters().await, vec![group("登录页改版", &ids)]);
}

/// 名字里像密钥的打码、压成一行、截短，不管是谁写的。
#[tokio::test]
async fn names_are_masked_flat_and_short() {
    let f = fixture().await;
    let secret = format!("gh{}_{}", "p", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8");
    f.turn(9, &format!("用 {secret} 推上去")).await;
    let (a, _) = f.start("一", MatterAsk::default()).await;
    f.start("二", MatterAsk::default()).await;
    let name = f.matters().await[0].0.clone().unwrap();
    assert!(name.contains("推上去") && !name.contains(&secret), "{name}");

    let conn = &f.db.conn;
    rename_dispatch_matter_core(conn, a, &format!(" 推\n送 {secret} "))
        .await
        .unwrap();
    let name = f.matters().await[0].0.clone().unwrap();
    assert!(
        name.starts_with("推 送 ") && !name.contains(&secret),
        "{name}"
    );

    rename_dispatch_matter_core(conn, a, &"长".repeat(200))
        .await
        .unwrap();
    let name = f.matters().await[0].0.clone().unwrap();
    assert_eq!(name.chars().count(), MAX_NAME_CHARS);
    assert!(name.ends_with('…'));
}

#[tokio::test]
async fn the_user_moves_only_dispatched_sessions() {
    let f = fixture().await;
    let conn = &f.db.conn;
    let plain = seed_conversation(&f.db, f.folder, AgentType::ClaudeCode).await;
    f.turn(9, "登录页改版").await;
    let (a, _) = f.start("改接口", MatterAsk::default()).await;
    let (b, _) = f.start("改页面", MatterAsk::default()).await;
    let (c, _) = f.start("定文案", MatterAsk::default()).await;

    move_dispatch_session_core(conn, a, None).await.unwrap();
    assert_eq!(f.matters().await, vec![group("登录页改版", &[b, c])]);
    move_dispatch_session_core(conn, a, Some(b)).await.unwrap();
    assert_eq!(f.matters().await, vec![group("登录页改版", &[a, b, c])]);

    for (id, to) in [(plain, Some(a)), (a, Some(plain)), (40_404, None)] {
        assert!(
            move_dispatch_session_core(conn, id, to).await.is_err(),
            "{id} {to:?}"
        );
    }
    assert!(rename_dispatch_matter_core(conn, a, " \n ").await.is_err());
    assert!(rename_dispatch_matter_core(conn, plain, "x").await.is_err());
    assert_eq!(f.matters().await, vec![group("登录页改版", &[a, b, c])]);
}

#[tokio::test]
async fn no_turn_running_means_no_turn_to_group_by() {
    let f = fixture().await;
    f.edit(|s| assert_eq!(turn_of(s, 1), None)).await;
    f.turn(3, "登录页改版").await;
    f.edit(|s| {
        let turn = turn_of(s, 1).unwrap();
        assert!(turn.by_user);
        assert_eq!(turn.said.as_deref(), Some("登录页改版"));
        // 上一轮是用户说的，这一轮不是。
        s.prompt_started_at = Some(Utc::now());
        assert!(!turn_of(s, 1).unwrap().by_user);
    })
    .await;
}
