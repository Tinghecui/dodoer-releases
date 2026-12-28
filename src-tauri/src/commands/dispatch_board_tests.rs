use super::*;
use crate::acp::delegation::spawner::DelegationLink;
use crate::acp::question::PendingQuestionState;
use crate::acp::session_state::{LiveMessage, PendingPermissionState, ToolKind};
use crate::acp::types::ConnectionStatus;
use crate::commands::dispatch_tools::tag_for_watch;
use crate::db::entities::conversation::ConversationStatus;
use crate::db::service::conversation_service;
use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
use crate::models::message::MessageRole;
use crate::models::AgentType;
use crate::web::event_bridge::EventEmitter;
use chrono::Duration;
use serde_json::json;

const AGENT: AgentType = AgentType::ClaudeCode;

struct Fixture {
    db: AppDatabase,
    mgr: ConnectionManager,
    folder: i32,
}

async fn fixture() -> Fixture {
    let db = fresh_in_memory_db().await;
    let folder = seed_folder(&db, "/tmp/codeg-dispatch-board").await;
    Fixture {
        db,
        mgr: ConnectionManager::new(),
        folder,
    }
}

impl Fixture {
    async fn plain(&self) -> i32 {
        seed_conversation(&self.db, self.folder, AGENT).await
    }

    async fn dispatched(&self) -> i32 {
        let id = self.plain().await;
        tag_for_watch(&self.db, &EventEmitter::Noop, id)
            .await
            .unwrap();
        id
    }

    /// `parent` 派出去的子会话。
    async fn child(&self, parent: i32) -> i32 {
        let link = DelegationLink {
            parent_conversation_id: parent,
            parent_tool_use_id: format!("tu-{parent}"),
            delegation_call_id: format!("dc-{parent}"),
            assistant: None,
        };
        conversation_service::create_with_delegation(
            &self.db.conn,
            self.folder,
            AGENT,
            None,
            None,
            Some(link),
        )
        .await
        .unwrap()
        .id
    }

    async fn set_status(&self, id: i32, status: ConversationStatus) {
        conversation_service::update_status(&self.db.conn, id, status)
            .await
            .unwrap();
    }

    /// 给会话接一条连接，`edit` 改它的状态。
    async fn connect(&self, conversation_id: i32, edit: impl FnOnce(&mut SessionState)) {
        let conn_id = format!("c-{conversation_id}");
        self.mgr
            .insert_test_connection(&conn_id, AGENT, None, EventEmitter::Noop)
            .await;
        let state = self.mgr.get_state(&conn_id).await.expect("state");
        let mut s = state.write().await;
        s.conversation_id = Some(conversation_id);
        edit(&mut s);
    }

    async fn board(&self, ids: &[i32]) -> DispatchBoard {
        list_dispatch_board_core(&self.db, &self.mgr, ids)
            .await
            .expect("board")
    }

    /// 点名的那一个（没点名、但在跑在等人的也会一起回来）。
    async fn one(&self, id: i32) -> BoardSession {
        let sessions = self.board(&[id]).await.sessions;
        let mut named = sessions.into_iter().filter(|s| s.conversation_id == id);
        let found = named.next().expect("the named session");
        assert!(named.next().is_none(), "listed once");
        found
    }
}

fn running(s: &mut SessionState) {
    s.status = ConnectionStatus::Prompting;
    s.turn_in_flight = true;
    s.prompt_started_at = Some(Utc::now() - Duration::minutes(5));
    s.last_progress_at = Utc::now();
}

fn live(s: &mut SessionState, content: Vec<LiveContentBlock>) {
    s.live_message = Some(LiveMessage {
        id: "m-1".into(),
        role: MessageRole::Assistant,
        content,
        started_at: Utc::now(),
    });
}

fn call(s: &mut SessionState, id: &str, label: &str, status: ToolCallStatus) -> LiveContentBlock {
    s.active_tool_calls.insert(
        id.to_string(),
        ToolCallState {
            id: id.into(),
            kind: ToolKind::Execute,
            label: label.into(),
            status,
            input: None,
            output: None,
            content: None,
            locations: None,
            meta: None,
            images: Vec::new(),
            started_at: None,
            elapsed_ms: None,
            raw_input_chunks: Vec::new(),
        },
    );
    LiveContentBlock::ToolCallRef {
        tool_call_id: id.into(),
    }
}

fn asks(s: &mut SessionState, question: &str) {
    s.pending_question = Some(PendingQuestionState {
        question_id: "q-1".into(),
        questions: vec![serde_json::from_value(json!({
            "id": "q1",
            "question": question,
            "header": "",
            "multi_select": false,
            "options": [],
        }))
        .unwrap()],
        created_at: Utc::now(),
    });
}

fn asks_permission(s: &mut SessionState, tool_call: Value) {
    s.pending_permission = Some(PendingPermissionState {
        request_id: "req-1".into(),
        tool_call_id: "tc-1".into(),
        tool_call,
        options: Vec::new(),
        created_at: Utc::now(),
        queued: 0,
    });
}

/// 一段像密钥的文字。拼出来，免得扫描的当成真的。
fn secret() -> (String, String) {
    let value = "q7".repeat(20);
    (format!("DEMO_{}={value}", "TOKEN"), value)
}

/// 还没派过活：没有标签编号，也没有行。
#[tokio::test]
async fn nothing_dispatched_is_an_empty_board() {
    let f = fixture().await;
    let id = f.plain().await;
    f.connect(id, running).await;
    let board = f.board(&[id]).await;
    assert_eq!(board.tag_id, None);
    assert!(board.sessions.is_empty());
}

/// 给谁：点了名的都给；没点名的，在跑、在等人、后台没完的才给；没带标签的、删掉的点了
/// 名也不给。
#[tokio::test]
async fn returns_the_named_and_the_busy_dispatched_sessions() {
    let f = fixture().await;
    let named = f.dispatched().await;
    let busy = f.dispatched().await;
    let asking = f.dispatched().await;
    let background = f.dispatched().await;
    let _idle = f.dispatched().await;
    let plain = f.plain().await;
    let deleted = f.dispatched().await;
    f.connect(busy, running).await;
    f.connect(asking, |s| asks(s, "用哪个颜色？")).await;
    f.connect(background, |s| s.background_outstanding = 2)
        .await;
    f.connect(plain, running).await;
    conversation_service::soft_delete(&f.db.conn, deleted)
        .await
        .unwrap();

    let board = f.board(&[named, plain, deleted, 9999]).await;
    assert!(board.tag_id.is_some());
    let ids: Vec<i32> = board.sessions.iter().map(|s| s.conversation_id).collect();
    assert_eq!(ids, vec![named, busy, asking, background]);
    assert_eq!(board.sessions[3].background, 2);

    // 没有的项不出现。
    let json = serde_json::to_value(&board.sessions[0]).unwrap();
    assert_eq!(json, json!({ "conversation_id": named }));
}

/// 移出名单（不再盯）的照样在这里：这一条看的是派出去过什么，不是还在盯什么。
#[tokio::test]
async fn a_session_no_longer_watched_is_still_on_the_board() {
    let f = fixture().await;
    let id = f.dispatched().await;
    dispatch_watch_service::stop_watching(&f.db.conn, id)
        .await
        .unwrap();
    assert_eq!(f.one(id).await.conversation_id, id);
}

/// 在等人：提问写问的那句，权限写要批准的操作（标题没写就用那次调用的），计划审批不写。
#[tokio::test]
async fn a_waiting_session_says_what_it_asks() {
    let f = fixture().await;
    let question = f.dispatched().await;
    f.connect(question, |s| asks(s, "  合并到主分支吗？\n选一个  "))
        .await;
    let got = f.one(question).await.awaiting.unwrap();
    assert_eq!(got.reason, AwaitingReason::Question);
    assert!(!got.via_child);
    assert_eq!(got.text.as_deref(), Some("合并到主分支吗？ 选一个"));

    let permission = f.dispatched().await;
    f.connect(permission, |s| {
        asks_permission(s, json!({ "kind": "execute", "title": "rm -r build" }))
    })
    .await;
    let got = f.one(permission).await.awaiting.unwrap();
    assert_eq!(got.reason, AwaitingReason::Permission);
    assert_eq!(got.text.as_deref(), Some("rm -r build"));

    let untitled = f.dispatched().await;
    f.connect(untitled, |s| {
        call(s, "tc-1", "写 config.toml", ToolCallStatus::Pending);
        asks_permission(s, json!({ "kind": "edit" }));
    })
    .await;
    let got = f.one(untitled).await.awaiting.unwrap();
    assert_eq!(got.text.as_deref(), Some("写 config.toml"));

    let plan = f.dispatched().await;
    f.connect(plan, |s| {
        asks_permission(
            s,
            json!({
                "title": "Ready to code?",
                "_meta": { "claudeCode": { "toolName": "ExitPlanMode" } },
            }),
        )
    })
    .await;
    let got = f.one(plan).await.awaiting.unwrap();
    assert_eq!(got.reason, AwaitingReason::Plan);
    assert_eq!(got.text, None);
}

/// 它派出去的子会话在问人：算在它头上，写的是子会话问的那句。
#[tokio::test]
async fn a_childs_question_shows_on_the_dispatched_parent() {
    let f = fixture().await;
    let parent = f.dispatched().await;
    let child = f.child(parent).await;
    f.connect(parent, running).await;
    f.connect(child, |s| asks(s, "要不要装依赖？")).await;
    let got = f.one(parent).await;
    let awaiting = got.awaiting.unwrap();
    assert!(awaiting.via_child);
    assert_eq!(awaiting.text.as_deref(), Some("要不要装依赖？"));
    assert!(got.running.is_some());
}

/// 它派出去的子会话还没跑完：数在它头上，隔着一层的也算，没点名也给；都跑完、停掉、删掉
/// 就没有了。
#[tokio::test]
async fn unfinished_children_are_counted_on_the_dispatched_parent() {
    let f = fixture().await;
    let parent = f.dispatched().await;
    f.set_status(parent, ConversationStatus::PendingReview)
        .await;
    let child = f.child(parent).await;
    let grandchild = f.child(child).await;
    let children = |board: DispatchBoard| {
        let sessions = serde_json::to_value(board.sessions).unwrap();
        let row = sessions
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["conversation_id"] == json!(parent))
            .cloned();
        row.map(|s| s["children"].clone())
    };
    for id in [child, grandchild] {
        f.set_status(id, ConversationStatus::InProgress).await;
    }
    assert_eq!(children(f.board(&[]).await), Some(json!(2)));

    f.set_status(child, ConversationStatus::PendingReview).await;
    assert_eq!(children(f.board(&[parent]).await), Some(json!(1)));

    f.set_status(grandchild, ConversationStatus::Cancelled)
        .await;
    assert_eq!(children(f.board(&[parent]).await), Some(Value::Null));

    f.set_status(grandchild, ConversationStatus::InProgress)
        .await;
    conversation_service::soft_delete(&f.db.conn, grandchild)
        .await
        .unwrap();
    assert_eq!(children(f.board(&[parent]).await), Some(Value::Null));
    assert_eq!(children(f.board(&[]).await), None, "nothing left to tell");
}

/// 在跑：列了待办的写第几步、一共几步、正在做的那条；没列的数做完几个操作、写最近一个；
/// 刚开始的什么都没有。
#[tokio::test]
async fn a_running_session_says_which_step_it_is_on() {
    let f = fixture().await;
    let planned = f.dispatched().await;
    f.connect(planned, |s| {
        running(s);
        let tool = call(s, "t1", "cargo test", ToolCallStatus::InProgress);
        let entries = json!([
            { "content": "读代码", "priority": "high", "status": "completed" },
            { "content": "写测试", "priority": "high", "status": "in_progress" },
            { "content": "改实现", "priority": "high", "status": "pending" },
        ]);
        live(s, vec![LiveContentBlock::Plan { entries }, tool]);
    })
    .await;
    let got = f.one(planned).await.running.unwrap();
    assert_eq!(got.plan, Some(PlanPosition { step: 2, total: 3 }));
    assert_eq!(got.doing.as_deref(), Some("写测试"));
    assert!(got.since.is_some() && !got.stalled);

    let unplanned = f.dispatched().await;
    f.connect(unplanned, |s| {
        running(s);
        let blocks = vec![
            call(s, "t1", "读 a.rs", ToolCallStatus::Completed),
            call(s, "t2", "读 b.rs", ToolCallStatus::Failed),
            call(s, "t3", "跑测试", ToolCallStatus::InProgress),
        ];
        live(s, blocks);
    })
    .await;
    let got = f.one(unplanned).await.running.unwrap();
    assert_eq!((got.plan, got.steps_done), (None, 2));
    assert_eq!(got.doing.as_deref(), Some("跑测试"));

    let fresh = f.dispatched().await;
    f.connect(fresh, running).await;
    let got = f.one(fresh).await.running.unwrap();
    assert_eq!((got.plan, got.steps_done, got.doing), (None, 0, None));

    // 待办全做完了，还在收尾：停在最后一步，不写「第 4 步共 3 步」。
    let (position, doing) = plan_position(&json!([
        { "content": "a", "status": "completed" },
        { "content": "b", "status": "completed" },
    ]));
    assert_eq!(position, Some(PlanPosition { step: 2, total: 2 }));
    assert_eq!(doing, None);
    assert_eq!(plan_position(&json!([])), (None, None));
}

fn started(s: &mut SessionState, id: &str, minutes_ago: i64) {
    let at = Utc::now() - Duration::minutes(minutes_ago);
    s.active_tool_calls.get_mut(id).expect("call").started_at = Some(at);
}

fn text(text: &str, parent: Option<&str>) -> LiveContentBlock {
    LiveContentBlock::Text {
        text: text.into(),
        parent_tool_use_id: parent.map(str::to_string),
    }
}

/// 同一条命令跑过 5 分钟才写它跑了多久，写的是那条命令，不是待办里的那句。
#[tokio::test]
async fn a_command_running_for_five_minutes_says_so() {
    let f = fixture().await;
    let long_step = |id: i32| {
        let f = &f;
        async move { f.one(id).await.running.unwrap().long_step }
    };

    let id = f.dispatched().await;
    f.connect(id, |s| {
        running(s);
        let tool = call(s, "t1", "cargo test", ToolCallStatus::InProgress);
        started(s, "t1", 4);
        let entries = json!([{ "content": "写测试", "status": "in_progress" }]);
        live(s, vec![LiveContentBlock::Plan { entries }, tool]);
    })
    .await;
    assert_eq!(long_step(id).await, None);
    let state = f.mgr.get_state(&format!("c-{id}")).await.unwrap();
    {
        let mut s = state.write().await;
        started(&mut s, "t1", 12);
    }
    let step = long_step(id).await.expect("past five minutes");
    assert_eq!(step.label.as_deref(), Some("cargo test"));
    assert_eq!((Utc::now() - step.since).num_minutes(), 12);

    // 一起跑的几个：先跑完的不挡着还没完的那个。子智能体说的话不算开始了下一批。
    let parallel = f.dispatched().await;
    f.connect(parallel, |s| {
        running(s);
        let blocks = vec![
            call(s, "slow", "pnpm build", ToolCallStatus::InProgress),
            call(s, "quick", "pnpm lint", ToolCallStatus::Completed),
            text("我去看看", Some("slow")),
        ];
        started(s, "slow", 8);
        started(s, "quick", 8);
        live(s, blocks);
    })
    .await;
    let step = long_step(parallel).await.expect("the slow one");
    assert_eq!(step.label.as_deref(), Some("pnpm build"));

    // 开着的常驻服务没有「结束」，它后来说了话、去做别的了：不算正在做的。
    let moved_on = f.dispatched().await;
    f.connect(moved_on, |s| {
        running(s);
        let blocks = vec![
            call(s, "server", "pnpm dev", ToolCallStatus::InProgress),
            text("服务起来了，接着改页面", None),
            call(s, "edit", "改 a.tsx", ToolCallStatus::InProgress),
        ];
        started(s, "server", 40);
        started(s, "edit", 1);
        live(s, blocks);
    })
    .await;
    assert_eq!(long_step(moved_on).await, None);
}

/// 巡检从真的连接和库里读到的：没跑成的一轮（额度用完）、跑了很久的命令、跑到一半断的、
/// 服务重启打断的。用户自己停下的不算断；又跑起来的也不算。
#[tokio::test]
async fn the_watch_sees_failed_long_and_lost_turns() {
    use crate::commands::dispatch_watch::{ManagerWatchEyes, SessionSight, WatchEyes};
    let f = fixture().await;
    let eyes = ManagerWatchEyes {
        db: AppDatabase {
            conn: f.db.conn.clone(),
        },
        manager: f.mgr.clone_ref(),
    };
    let see = |id: i32| {
        let eyes = &eyes;
        async move {
            let mut sights: Vec<SessionSight> = eyes.sights(&[id]).await;
            sights.pop().expect("sight")
        }
    };
    let status = |id: i32, to: ConversationStatus| {
        let conn = &f.db.conn;
        async move {
            conversation_service::update_status(conn, id, to)
                .await
                .unwrap();
        }
    };

    let limited = f.dispatched().await;
    let failure = SessionFailureRecord {
        id: "t1:error".into(),
        revision: 1,
        category: "limit".into(),
        severity: "error".into(),
        title: "You've hit your session limit · resets 5pm".into(),
        details: None,
        actions: Vec::new(),
        resolved: false,
    };
    f.connect(limited, |s| {
        s.session_failures.insert(failure.id.clone(), failure);
    })
    .await;
    assert_eq!(see(limited).await.failure, None, "no turn ended here yet");
    let state = f.mgr.get_state(&format!("c-{limited}")).await.unwrap();
    state.write().await.turn_ended_at = Some(Utc::now());
    let told = see(limited).await.failure.expect("the failed turn");
    assert!(told.contains("hit your session limit"), "{told}");
    {
        let mut s = state.write().await;
        running(&mut s);
    }
    assert_eq!(see(limited).await.failure, None, "running again");

    let busy = f.dispatched().await;
    f.connect(busy, |s| {
        running(s);
        let tool = call(s, "t1", "cargo test", ToolCallStatus::InProgress);
        started(s, "t1", 12);
        live(s, vec![tool]);
    })
    .await;
    let step = see(busy).await.long_step.expect("long step");
    assert_eq!(step.label.as_deref(), Some("cargo test"));

    let gone = f.dispatched().await;
    let stopped = f.dispatched().await;
    for id in [gone, stopped] {
        status(id, ConversationStatus::Cancelled).await;
    }
    keep_last_result(&f.db.conn, gone, || lost_result(Some("进程退出了"))).await;
    keep_last_result(&f.db.conn, stopped, || {
        turn_result("cancelled", None, None, None)
    })
    .await;
    let lost = see(gone).await.lost.expect("cut off midway");
    assert!(!lost.by_restart);
    assert_eq!(lost.reason.as_deref(), Some("进程退出了"));
    assert_eq!(see(stopped).await.lost, None);
    f.connect(gone, running).await;
    assert_eq!(see(gone).await.lost, None, "picked up again");

    let restarted = f.dispatched().await;
    status(restarted, ConversationStatus::InProgress).await;
    conversation_service::interrupt_in_progress(&f.db.conn, Some(&[restarted]))
        .await
        .unwrap();
    assert!(see(restarted).await.lost.expect("interrupted").by_restart);
    status(restarted, ConversationStatus::InProgress).await;
    assert_eq!(see(restarted).await.lost, None);
}

/// 巡检从真的连接上分得出「被停下的」：正常跑完的、没跑成的（报了错的、额度用完的）都不算；
/// 停下以后马上又跑起来，上一轮仍然是被停下的。
#[tokio::test]
async fn the_watch_tells_a_stopped_turn_from_the_others() {
    use crate::acp::types::AcpEvent;
    use crate::commands::dispatch_watch::{ManagerWatchEyes, WatchEyes};
    let f = fixture().await;
    let eyes = ManagerWatchEyes {
        db: AppDatabase {
            conn: f.db.conn.clone(),
        },
        manager: f.mgr.clone_ref(),
    };
    let ends = |s: &mut SessionState, stop_reason: &str| {
        running(s);
        s.apply_event(&AcpEvent::TurnComplete {
            session_id: "s-1".into(),
            stop_reason: stop_reason.into(),
            agent_type: "claude_code".into(),
        });
    };
    let limit = SessionFailureRecord {
        id: "t1:error".into(),
        revision: 1,
        category: "limit".into(),
        severity: "error".into(),
        title: "You've hit your session limit · resets 5pm".into(),
        details: None,
        actions: Vec::new(),
        resolved: false,
    };
    let refused = SessionLastError {
        message: "refused".into(),
        code: Some("turn_failed_refusal".into()),
        details: None,
    };

    let (idle, stopped, again) = (
        f.dispatched().await,
        f.dispatched().await,
        f.dispatched().await,
    );
    let (done, limited, refusal) = (
        f.dispatched().await,
        f.dispatched().await,
        f.dispatched().await,
    );
    f.connect(idle, |_| {}).await;
    f.connect(stopped, |s| ends(s, "cancelled")).await;
    f.connect(again, |s| {
        ends(s, "cancelled");
        running(s);
    })
    .await;
    f.connect(done, |s| ends(s, "end_turn")).await;
    f.connect(limited, |s| {
        ends(s, "unknown");
        s.session_failures.insert(limit.id.clone(), limit);
    })
    .await;
    f.connect(refusal, |s| {
        s.last_error = Some(refused);
        ends(s, "refusal");
    })
    .await;

    for (what, id, want) in [
        ("idle", idle, false),
        ("stopped", stopped, true),
        ("stopped, then a new turn", again, true),
        ("finished", done, false),
        ("out of quota", limited, false),
        ("refused", refusal, false),
    ] {
        let sight = eyes.sights(&[id]).await.pop().expect("sight");
        assert_eq!(sight.stopped, want, "{what}");
    }
}

/// 疑似卡住：安静够了设置里的分钟数；在等人的不算；设成 0 不报。
#[tokio::test]
async fn a_quiet_run_is_stalled_only_past_the_setting() {
    use crate::commands::dispatch_answer::{set_dispatch_settings_core, DispatchSettingsPatch};
    let f = fixture().await;
    let quiet = |minutes: i64| {
        move |s: &mut SessionState| {
            running(s);
            s.last_progress_at = Utc::now() - Duration::minutes(minutes);
        }
    };
    let settings = super::super::dispatch_answer::load_dispatch_settings(&f.db.conn).await;
    let limit = i64::from(settings.watch_stall_minutes);
    assert!(limit > 0);
    let (short, long, asking) = (
        f.dispatched().await,
        f.dispatched().await,
        f.dispatched().await,
    );
    f.connect(short, quiet(limit - 1)).await;
    f.connect(long, quiet(limit + 1)).await;
    f.connect(asking, |s| {
        quiet(limit + 1)(s);
        asks(s, "继续吗？");
    })
    .await;
    assert!(!f.one(short).await.running.unwrap().stalled);
    assert!(f.one(long).await.running.unwrap().stalled);
    assert!(!f.one(asking).await.running.unwrap().stalled);

    set_dispatch_settings_core(
        &f.db.conn,
        &EventEmitter::Noop,
        DispatchSettingsPatch {
            watch_stall_minutes: Some(0),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(!f.one(long).await.running.unwrap().stalled);
}

/// 重启以后一条连接都没有：上一轮的结果从库里读出来。
#[tokio::test]
async fn the_last_result_survives_without_any_connection() {
    let f = fixture().await;
    let id = f.dispatched().await;
    keep_last_result(&f.db.conn, id, || {
        turn_result("end_turn", Some("登录页改好了。"), None, None)
    })
    .await;
    let plain = f.plain().await;
    keep_last_result(&f.db.conn, plain, || lost_result(None)).await;
    assert!(
        dispatch_watch_service::last_results(&f.db.conn, &[plain])
            .await
            .unwrap()
            .is_empty(),
        "only dispatched sessions are kept"
    );

    let restarted = ConnectionManager::new();
    let board = list_dispatch_board_core(&f.db, &restarted, &[id])
        .await
        .unwrap();
    let last = board.sessions[0].last.as_ref().unwrap();
    assert_eq!(last.kind, LastResultKind::Done);
    assert_eq!(last.text.as_deref(), Some("登录页改好了。"));
}

/// 每种收场记成哪一种、写哪句话。
#[test]
fn each_ending_is_told_apart() {
    let refusal = SessionLastError {
        message: "claude_code refused to continue this turn.".into(),
        code: Some("turn_failed_refusal".into()),
        details: None,
    };
    let got = turn_result("refusal", Some("半截回复"), None, Some(&refusal));
    assert_eq!(got.kind, LastResultKind::Error);
    assert_eq!(got.code.as_deref(), Some("turn_failed_refusal"));
    assert_eq!(got.text.as_deref(), Some(refusal.message.as_str()));

    let got = turn_result("cancelled", Some("半截回复"), None, Some(&refusal));
    assert_eq!(
        (got.kind, got.text, got.code),
        (LastResultKind::Stopped, None, None)
    );

    let mut record = SessionFailureRecord {
        id: "t1:error".into(),
        revision: 1,
        category: "connection".into(),
        severity: "error".into(),
        title: " The connection was lost. ".into(),
        details: None,
        actions: vec!["new_session".into()],
        resolved: false,
    };
    let got = turn_result("unknown", None, Some(&record), None);
    assert_eq!(got.kind, LastResultKind::Lost);
    assert_eq!(got.text.as_deref(), Some("The connection was lost."));
    record.category = "limit".into();
    record.actions = vec!["retry".into()];
    let got = turn_result("unknown", None, Some(&record), None);
    assert_eq!(got.kind, LastResultKind::Error);

    let got = lost_result(Some("server shut down\nunexpectedly"));
    assert_eq!(got.kind, LastResultKind::Lost);
    assert_eq!(got.text.as_deref(), Some("server shut down unexpectedly"));
}

/// 账号额度用完停下的：算出错，那句话写中转说的原因。Claude Code 会在前面加一句
/// 「not your usage limit」，照抄就看不出是额度的事了。
#[test]
fn a_spent_quota_is_an_error_that_says_so() {
    let quota = "当前账号 5 小时额度已用 92%，请等待额度重置（约 144 分钟）";
    let limited = |title: String| {
        let record = SessionFailureRecord {
            id: "t1:error".into(),
            revision: 1,
            category: "limit".into(),
            severity: "error".into(),
            title,
            details: None,
            actions: vec!["retry".into()],
            resolved: false,
        };
        // 适配器照旧回 `end_turn`，回复里也是这句；`lifecycle` 按失败记录改成 `unknown`。
        turn_result("unknown", Some(&record.title), Some(&record), None)
    };
    let cli = "API Error: Server is temporarily limiting requests (not your usage limit)";

    let got = limited(format!("{cli} · {quota}"));
    assert_eq!(got.kind, LastResultKind::Error);
    assert_eq!(got.text.as_deref(), Some(quota));

    // 后面没有写原因、或者本来就是额度那句的，原样留着。
    let got = limited(cli.to_string());
    assert_eq!(got.text.as_deref(), Some(cli));
    let own = "You've hit your session limit · resets 5pm";
    assert_eq!(limited(own.to_string()).text.as_deref(), Some(own));
}

/// 回复里第一行正文。
#[test]
fn the_first_line_of_a_reply_is_its_first_prose() {
    for (reply, want) in [
        ("登录页改好了。\n\n细节在下面。", Some("登录页改好了。")),
        (
            "\n\n## 结论\n\n**登录页改好了**，全过。",
            Some("登录页改好了，全过。"),
        ),
        ("## 结论：能合\n正文", Some("结论：能合")),
        ("# 登录页改好了。\n\n明细在下面。", Some("登录页改好了。")),
        ("## Done: all pass\n\nMore below.", Some("Done: all pass")),
        ("## 1. 结论：\n\n登录页改好了", Some("登录页改好了")),
        ("## v1.2 说明\n\n装好了", Some("装好了")),
        ("## 结论\n\n```\nlet x = 1;\n```", Some("结论")),
        ("#12 合好了", Some("#12 合好了")),
        (
            "> - **先说结果**：`main` 已更新",
            Some("先说结果：main 已更新"),
        ),
        ("---\n\n* 改了三处", Some("改了三处")),
        ("```\nlet x = 1;\n```\n写完了", Some("写完了")),
        ("| a | b |\n|---|---|\n看上面的表", Some("看上面的表")),
        ("```\n只有代码\n```", None),
        ("   \n\n", None),
        ("", None),
    ] {
        assert_eq!(first_line(reply).as_deref(), want, "{reply:?}");
    }
}

/// 换行、控制字符、方向控制符都压成空格；长的截到上限加「…」；标记和链接原样留着（前端
/// 当纯文字显示）。
#[test]
fn lines_are_flat_and_short() {
    assert_eq!(
        one_line("a\r\n\tb\u{0}c\u{202e}d  e").as_deref(),
        Some("a b c d e")
    );
    assert_eq!(one_line(" \n "), None);
    let long = one_line(&"长".repeat(500)).unwrap();
    assert_eq!(long.chars().count(), MAX_LINE_CHARS);
    assert!(long.ends_with('…'));
    let exact = "短".repeat(MAX_LINE_CHARS);
    assert_eq!(one_line(&exact).as_deref(), Some(exact.as_str()));
    let html = "<img src=x> [点我](https://example.com)";
    assert_eq!(one_line(html).as_deref(), Some(html));
}

/// 像密钥的内容不管从哪来都先打码；正好卡在截断处的也不会漏出半截。
#[tokio::test]
async fn secrets_are_masked_wherever_the_text_comes_from() {
    let (line, value) = secret();
    let at_the_cut = format!("{} {line}", "x".repeat(MAX_LINE_CHARS - 20));
    let half = &value[..6];
    for text in [line.as_str(), at_the_cut.as_str()] {
        let got = one_line(text).unwrap();
        assert!(!got.contains(half), "{got}");
        let got = first_line(text).unwrap();
        assert!(!got.contains(half), "{got}");
    }

    let f = fixture().await;
    let (asking, permission, busy) = (
        f.dispatched().await,
        f.dispatched().await,
        f.dispatched().await,
    );
    f.connect(asking, |s| asks(s, &format!("用 {line} 行吗？")))
        .await;
    f.connect(permission, |s| {
        asks_permission(s, json!({ "kind": "execute", "title": line.clone() }))
    })
    .await;
    f.connect(busy, |s| {
        running(s);
        let block = call(s, "t1", &line, ToolCallStatus::InProgress);
        live(s, vec![block]);
    })
    .await;
    for reply in [
        turn_result("end_turn", Some(&line), None, None),
        lost_result(Some(&line)),
    ] {
        keep_last_result(&f.db.conn, busy, || reply).await;
        let json = serde_json::to_string(&f.board(&[]).await).unwrap();
        assert!(json.contains("***"), "{json}");
        assert!(!json.contains(half), "{json}");
        let stored = dispatch_watch_service::last_results(&f.db.conn, &[busy])
            .await
            .unwrap();
        assert!(!format!("{stored:?}").contains(half), "{stored:?}");
    }
}
