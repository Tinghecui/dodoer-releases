//! Cowork 加的（#2243）：给手机通知用的只读读口 `cowork_notify_sights`。
//!
//! 控制面的通知服务每 5 秒来问一次：每个活着的顶层会话现在是在跑、停下来了、出错了，
//! 还是在等人。读法和调度员巡检一样（`dispatch_watch::read_connection`，每个会话看它
//! 最新那条没断开的连接）。比较、去重、发推送都在控制面，这里不存东西、不发事件。
//!
//! 不返回任何正文（回复、问题、命令、工具调用的输入或标题），只有回复的字数和
//! 待批权限的工具种类。

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use serde::Serialize;
use serde_json::Value;

use super::dispatch_watch::{read_connection, ConnectionRead};
use crate::acp::awaiting::ConversationAwaiting;
use crate::acp::manager::ConnectionManager;
use crate::acp::session_state::{SessionState, ToolKind};
use crate::app_error::AppCommandError;
use crate::db::service::conversation_service;
use crate::models::agent::AgentType;
use crate::models::DbConversationSummary;

/// 一个活着的顶层会话现在的样子。字段名控制面照着写，不要改名。
#[derive(Debug, Clone, Serialize)]
pub struct NotifySight {
    pub conversation_id: i32,
    pub folder_id: i32,
    pub agent_type: AgentType,
    /// 没有标题是空串。
    pub title: String,
    /// 会话在调度员文件夹里。
    pub dispatcher: bool,
    /// 和巡检一样：没出错且（`turn_in_flight` 或 Prompting）。
    pub running: bool,
    /// 连接是出错状态。
    pub errored: bool,
    /// 上一轮结束的时间，开新一轮时不清空：「刚跑完」由调用方结合 `running` 判断。
    pub turn_ended_at: Option<DateTime<Utc>>,
    /// 上一轮是用户亲自发的（和巡检的 `finished_turn_by_user` 一样）。
    pub turn_by_user: bool,
    /// 最后一段回复的字符数（按字符），没有是 0。
    pub last_reply_chars: usize,
    /// 和列表行上的 `awaiting` 一样，含子会话往上传的（`via_child`）。
    pub awaiting: Option<ConversationAwaiting>,
    /// 这条连接自己在等权限批准时，那个工具调用的种类；等的是子会话时为 null。
    pub awaiting_tool_kind: Option<ToolKind>,
}

/// `cowork_notify_sights` 的返回。
#[derive(Debug, Clone, Serialize)]
pub struct NotifySights {
    pub now: DateTime<Utc>,
    pub sessions: Vec<NotifySight>,
}

/// 列出所有活着的顶层会话现在的样子。只查有活着的连接的那些会话，不读整张会话表。
pub async fn cowork_notify_sights_core(
    manager: &ConnectionManager,
    db: &sea_orm::DatabaseConnection,
) -> Result<NotifySights, AppCommandError> {
    let now = Utc::now();
    // 每个会话最新那条没断开的连接（和巡检的 `read_newest_for_conversation` 同一个口径）。
    // 回复原文在这里就只留字数，不带出连接锁。
    let reads: HashMap<i32, (ConnectionRead, usize, Option<ToolKind>)> = manager
        .read_newest_per_conversation(|s, _| {
            let mut read = read_connection(s);
            let chars = read.last_reply.take().map_or(0, |t| t.chars().count());
            Some((read, chars, own_permission_tool_kind(s)))
        })
        .await;
    if reads.is_empty() {
        return Ok(NotifySights {
            now,
            sessions: Vec::new(),
        });
    }
    let own_awaiting = manager.awaiting_by_conversation().await;
    let mut ids: Vec<i32> = reads.keys().copied().collect();
    ids.sort_unstable();
    let mut rows: Vec<DbConversationSummary> = Vec::with_capacity(ids.len());
    for id in ids {
        // 删掉了、读不到的会话不列；委派出去的子会话不列（它在等人会带到父会话上）。
        if let Ok(row) = conversation_service::get_by_id(db, id).await {
            if row.parent_id.is_none() {
                rows.push(row);
            }
        }
    }
    if rows.is_empty() {
        return Ok(NotifySights {
            now,
            sessions: Vec::new(),
        });
    }
    crate::acp::awaiting::fill_list_awaiting_from(own_awaiting, db, &mut rows).await;
    let dispatcher_folders = dispatcher_folder_ids(db).await?;
    let mut sessions = Vec::with_capacity(rows.len());
    for row in rows {
        let Some((read, last_reply_chars, tool_kind)) = reads.get(&row.id) else {
            continue;
        };
        // 等的是子会话时没有自己的待批权限，工具种类给 null。
        let awaiting_tool_kind = match &row.awaiting {
            Some(a) if !a.via_child => tool_kind.clone(),
            _ => None,
        };
        sessions.push(NotifySight {
            conversation_id: row.id,
            folder_id: row.folder_id,
            agent_type: row.agent_type,
            title: row.title.as_deref().unwrap_or_default().trim().to_string(),
            dispatcher: dispatcher_folders.contains(&row.folder_id),
            running: read.running,
            errored: read.errored,
            turn_ended_at: read.turn_ended_at,
            turn_by_user: read.turn_by_user(),
            last_reply_chars: *last_reply_chars,
            awaiting: row.awaiting,
            awaiting_tool_kind,
        });
    }
    Ok(NotifySights { now, sessions })
}

/// 这条连接自己待批的权限请求是哪种工具：请求里写了 `kind` 用请求的，没写用会话里
/// 记着的那个工具调用的（和 `awaiting::derive` 一样，只补请求里没写的）。认不出的种类
/// 给 null。
fn own_permission_tool_kind(s: &SessionState) -> Option<ToolKind> {
    let permission = s.pending_permission.as_ref()?;
    let parsed;
    let call = match &permission.tool_call {
        Value::String(text) => {
            parsed = serde_json::from_str::<Value>(text).ok();
            parsed.as_ref()
        }
        other => Some(other),
    };
    call.and_then(|c| c.get("kind"))
        .and_then(|k| serde_json::from_value::<ToolKind>(k.clone()).ok())
        .or_else(|| {
            s.active_tool_calls
                .get(&permission.tool_call_id)
                .map(|t| t.kind.clone())
        })
}

/// 调度员文件夹的编号（只有一两个，不读会话表）。
async fn dispatcher_folder_ids(
    db: &sea_orm::DatabaseConnection,
) -> Result<HashSet<i32>, AppCommandError> {
    use crate::db::entities::folder::{self, FolderKind};
    use sea_orm::{ColumnTrait, EntityTrait, QueryFilter, QuerySelect};
    let ids: Vec<i32> = folder::Entity::find()
        .select_only()
        .column(folder::Column::Id)
        .filter(folder::Column::Kind.eq(FolderKind::Dispatcher))
        .into_tuple()
        .all(db)
        .await
        .map_err(crate::db::error::DbError::from)?;
    Ok(ids.into_iter().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::awaiting::AwaitingReason;
    use crate::acp::delegation::spawner::DelegationLink;
    use crate::acp::question::PendingQuestionState;
    use crate::acp::session_state::{
        PendingPermissionState, SessionState, ToolCallState, ToolCallStatus,
    };
    use crate::acp::types::ConnectionStatus;
    use crate::db::service::conversation_service;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use crate::db::AppDatabase;
    use crate::web::event_bridge::EventEmitter;
    use chrono::Duration;

    const AGENT: AgentType = AgentType::ClaudeCode;

    struct Fixture {
        db: AppDatabase,
        mgr: ConnectionManager,
        folder: i32,
    }

    async fn fixture() -> Fixture {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-notify-sights").await;
        Fixture {
            db,
            mgr: ConnectionManager::new(),
            folder,
        }
    }

    impl Fixture {
        /// 给会话接一条连接，`edit` 改它的状态。
        async fn connect(
            &self,
            conn_id: &str,
            conversation_id: i32,
            folder_id: i32,
            edit: impl FnOnce(&mut SessionState),
        ) {
            self.mgr
                .insert_test_connection(conn_id, AGENT, None, EventEmitter::Noop)
                .await;
            let state = self.mgr.get_state(conn_id).await.expect("state");
            let mut s = state.write().await;
            s.conversation_id = Some(conversation_id);
            s.folder_id = Some(folder_id);
            edit(&mut s);
        }

        async fn sights(&self) -> NotifySights {
            cowork_notify_sights_core(&self.mgr, &self.db.conn)
                .await
                .expect("sights")
        }

        async fn child_of(&self, parent: i32) -> i32 {
            conversation_service::create_with_delegation(
                &self.db.conn,
                self.folder,
                AGENT,
                None,
                None,
                Some(DelegationLink {
                    parent_conversation_id: parent,
                    parent_tool_use_id: format!("tu-{parent}"),
                    delegation_call_id: format!("dc-{parent}"),
                    assistant: None,
                }),
            )
            .await
            .unwrap()
            .id
        }
    }

    fn one(sights: &NotifySights, id: i32) -> &NotifySight {
        sights
            .sessions
            .iter()
            .find(|s| s.conversation_id == id)
            .unwrap_or_else(|| panic!("会话 {id} 不在返回里：{sights:?}"))
    }

    fn permission(command: &str) -> PendingPermissionState {
        PendingPermissionState {
            request_id: "req-1".into(),
            tool_call_id: "tc-1".into(),
            tool_call: serde_json::json!({
                "toolCallId": "tc-1",
                "title": command,
                "kind": "execute",
                "rawInput": { "command": command },
            }),
            options: Vec::new(),
            created_at: Utc::now(),
            queued: 0,
        }
    }

    /// 完成标准 1：返回的字段有且只有约定的这些，`now` 是 RFC 3339。
    #[tokio::test]
    async fn serializes_exactly_the_agreed_fields() {
        let f = fixture().await;
        let id = seed_conversation(&f.db, f.folder, AGENT).await;
        f.connect("c1", id, f.folder, |_| {}).await;
        let value = serde_json::to_value(f.sights().await).unwrap();
        let mut top: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        top.sort_unstable();
        assert_eq!(top, vec!["now", "sessions"]);
        DateTime::parse_from_rfc3339(value["now"].as_str().unwrap()).expect("rfc3339");
        let row = &value["sessions"][0];
        let mut keys: Vec<&str> = row
            .as_object()
            .expect("一行")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec![
                "agent_type",
                "awaiting",
                "awaiting_tool_kind",
                "conversation_id",
                "dispatcher",
                "errored",
                "folder_id",
                "last_reply_chars",
                "running",
                "title",
                "turn_by_user",
                "turn_ended_at",
            ]
        );
        assert_eq!(row["conversation_id"], serde_json::json!(id));
        assert_eq!(row["folder_id"], serde_json::json!(f.folder));
        assert_eq!(row["agent_type"], serde_json::to_value(AGENT).unwrap());
        assert_eq!(row["title"], serde_json::json!(""));
        assert!(row["awaiting"].is_null());
        assert!(row["awaiting_tool_kind"].is_null());
        assert!(row["turn_ended_at"].is_null());
    }

    /// 完成标准 2：父会话和子会话都有连接时只列父会话；断开的连接不算。
    #[tokio::test]
    async fn lists_only_top_level_sessions_with_a_live_connection() {
        let f = fixture().await;
        let parent = seed_conversation(&f.db, f.folder, AGENT).await;
        let child = f.child_of(parent).await;
        let gone = seed_conversation(&f.db, f.folder, AGENT).await;
        f.connect("p", parent, f.folder, |_| {}).await;
        f.connect("c", child, f.folder, |_| {}).await;
        f.connect("g", gone, f.folder, |s| {
            s.status = ConnectionStatus::Disconnected
        })
        .await;
        let ids: Vec<i32> = f
            .sights()
            .await
            .sessions
            .iter()
            .map(|s| s.conversation_id)
            .collect();
        assert_eq!(ids, vec![parent]);
    }

    /// 完成标准 3、8：子会话在等人时，父会话那一行 `via_child`，没有工具种类。
    #[tokio::test]
    async fn child_waiting_shows_on_the_parent_via_child() {
        let f = fixture().await;
        let parent = seed_conversation(&f.db, f.folder, AGENT).await;
        let child = f.child_of(parent).await;
        f.connect("p", parent, f.folder, |_| {}).await;
        f.connect("c", child, f.folder, |s| {
            s.pending_permission = Some(permission("ls"));
        })
        .await;
        let sights = f.sights().await;
        let row = one(&sights, parent);
        let awaiting = row.awaiting.as_ref().expect("父会话在等");
        assert!(awaiting.via_child);
        assert_eq!(awaiting.reason, AwaitingReason::Permission);
        assert!(row.awaiting_tool_kind.is_none());
    }

    /// 完成标准 4：在跑、正常结束、出错三种；`turn_ended_at` 开新一轮时不清空。
    #[tokio::test]
    async fn running_finished_and_errored_read_like_the_patrol() {
        let f = fixture().await;
        let ended = Utc::now() - Duration::minutes(3);
        let running = seed_conversation(&f.db, f.folder, AGENT).await;
        let prompting = seed_conversation(&f.db, f.folder, AGENT).await;
        let finished = seed_conversation(&f.db, f.folder, AGENT).await;
        let errored = seed_conversation(&f.db, f.folder, AGENT).await;
        f.connect("r", running, f.folder, |s| {
            s.turn_in_flight = true;
            s.turn_ended_at = Some(ended);
        })
        .await;
        f.connect("p", prompting, f.folder, |s| {
            s.status = ConnectionStatus::Prompting
        })
        .await;
        f.connect("f", finished, f.folder, |s| s.turn_ended_at = Some(ended))
            .await;
        f.connect("e", errored, f.folder, |s| {
            s.status = ConnectionStatus::Error;
            s.turn_in_flight = true;
            s.turn_ended_at = Some(ended);
        })
        .await;
        let sights = f.sights().await;
        let r = one(&sights, running);
        assert!(r.running && !r.errored);
        assert_eq!(r.turn_ended_at, Some(ended));
        let p = one(&sights, prompting);
        assert!(p.running && !p.errored);
        let d = one(&sights, finished);
        assert!(!d.running && !d.errored);
        assert_eq!(d.turn_ended_at, Some(ended));
        let e = one(&sights, errored);
        assert!(!e.running && e.errored);
        assert_eq!(e.turn_ended_at, Some(ended));
    }

    /// 完成标准 5：用户亲自发的一轮为 true；巡检、调度员发来的一轮为 false。
    #[tokio::test]
    async fn turn_by_user_matches_the_patrol() {
        let f = fixture().await;
        let spoke = Utc::now() - Duration::minutes(5);
        let by_user = seed_conversation(&f.db, f.folder, AGENT).await;
        let by_dispatcher = seed_conversation(&f.db, f.folder, AGENT).await;
        let never = seed_conversation(&f.db, f.folder, AGENT).await;
        f.connect("u", by_user, f.folder, |s| {
            s.last_direct_user_at = Some(spoke);
            s.last_direct_user_excerpt = Some("帮我看看".into());
            s.last_turn_prompt_started_at = Some(spoke);
            s.turn_ended_at = Some(spoke + Duration::minutes(1));
        })
        .await;
        f.connect("d", by_dispatcher, f.folder, |s| {
            s.last_direct_user_at = Some(spoke);
            s.last_turn_prompt_started_at = Some(spoke + Duration::minutes(2));
            s.turn_ended_at = Some(spoke + Duration::minutes(3));
        })
        .await;
        f.connect("n", never, f.folder, |s| {
            s.last_turn_prompt_started_at = Some(spoke);
            s.turn_ended_at = Some(spoke + Duration::minutes(1));
        })
        .await;
        let sights = f.sights().await;
        assert!(one(&sights, by_user).turn_by_user);
        assert!(!one(&sights, by_dispatcher).turn_by_user);
        assert!(!one(&sights, never).turn_by_user);
    }

    /// 完成标准 6：调度员文件夹里的会话标 `dispatcher`。
    #[tokio::test]
    async fn marks_sessions_in_the_dispatcher_folder() {
        use crate::db::entities::folder::{self as folder_entity, FolderKind};
        use sea_orm::{ActiveModelTrait, EntityTrait, IntoActiveModel, Set};
        let f = fixture().await;
        let dispatcher_folder = seed_folder(&f.db, "/tmp/codeg-notify-dispatcher").await;
        let row = folder_entity::Entity::find_by_id(dispatcher_folder)
            .one(&f.db.conn)
            .await
            .unwrap()
            .unwrap();
        let mut am = row.into_active_model();
        am.kind = Set(FolderKind::Dispatcher);
        am.update(&f.db.conn).await.unwrap();
        let plain = seed_conversation(&f.db, f.folder, AGENT).await;
        let dispatcher = seed_conversation(&f.db, dispatcher_folder, AGENT).await;
        f.connect("a", plain, f.folder, |_| {}).await;
        f.connect("b", dispatcher, dispatcher_folder, |_| {}).await;
        let sights = f.sights().await;
        assert!(!one(&sights, plain).dispatcher);
        assert!(one(&sights, dispatcher).dispatcher);
        assert_eq!(one(&sights, dispatcher).folder_id, dispatcher_folder);
    }

    /// 完成标准 7、8：回复只给字符数，返回里没有回复原文和待批命令；自己的待批权限
    /// 给出工具种类。
    #[tokio::test]
    async fn reports_reply_length_and_tool_kind_but_no_text() {
        let f = fixture().await;
        let waiting = seed_conversation(&f.db, f.folder, AGENT).await;
        let replied = seed_conversation(&f.db, f.folder, AGENT).await;
        f.connect("w", waiting, f.folder, |s| {
            s.last_assistant_text = Some("回复 MARK-REPLY-7f3a".into());
            s.pending_permission = Some(permission("echo MARK-CMD-91bc"));
        })
        .await;
        f.connect("r", replied, f.folder, |s| {
            s.last_assistant_text = Some("你好ab".into());
        })
        .await;
        let sights = f.sights().await;
        let json = serde_json::to_string(&sights).unwrap();
        assert!(!json.contains("MARK-REPLY"), "{json}");
        assert!(!json.contains("MARK-CMD"), "{json}");
        let w = one(&sights, waiting);
        assert_eq!(w.last_reply_chars, "回复 MARK-REPLY-7f3a".chars().count());
        let awaiting = w.awaiting.as_ref().expect("在等权限");
        assert!(!awaiting.via_child);
        assert_eq!(awaiting.reason, AwaitingReason::Permission);
        assert_eq!(
            serde_json::to_value(&w.awaiting_tool_kind).unwrap(),
            serde_json::json!("execute")
        );
        let r = one(&sights, replied);
        assert_eq!(r.last_reply_chars, 4);
        assert!(r.awaiting.is_none());
        assert!(r.awaiting_tool_kind.is_none());
    }

    /// 完成标准 8：权限请求自己没写种类时，用会话里记着的那个工具调用的种类。
    #[tokio::test]
    async fn tool_kind_falls_back_to_the_live_tool_call() {
        let f = fixture().await;
        let id = seed_conversation(&f.db, f.folder, AGENT).await;
        f.connect("c", id, f.folder, |s| {
            let mut p = permission("x");
            p.tool_call = serde_json::json!({ "toolCallId": "tc-1" });
            s.pending_permission = Some(p);
            s.active_tool_calls.insert(
                "tc-1".into(),
                ToolCallState {
                    id: "tc-1".into(),
                    kind: ToolKind::Edit,
                    label: String::new(),
                    status: ToolCallStatus::Pending,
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
        })
        .await;
        let sights = f.sights().await;
        assert_eq!(
            serde_json::to_value(&one(&sights, id).awaiting_tool_kind).unwrap(),
            serde_json::json!("edit")
        );
    }

    /// 完成标准 8：在等的是提问（不是权限）时没有工具种类。
    #[tokio::test]
    async fn question_has_no_tool_kind() {
        let f = fixture().await;
        let id = seed_conversation(&f.db, f.folder, AGENT).await;
        f.connect("c", id, f.folder, |s| {
            s.pending_question = Some(PendingQuestionState {
                question_id: "q-1".into(),
                questions: vec![serde_json::from_value(serde_json::json!({
                    "id": "q1",
                    "question": "Which colour?",
                    "header": "",
                    "multi_select": false,
                    "options": [],
                }))
                .unwrap()],
                created_at: Utc::now(),
            });
        })
        .await;
        let sights = f.sights().await;
        let row = one(&sights, id);
        assert_eq!(
            row.awaiting.as_ref().map(|a| a.reason),
            Some(AwaitingReason::Question)
        );
        assert!(row.awaiting_tool_kind.is_none());
    }

    /// 完成标准 9：没有活着的连接时返回空的 `sessions`。
    #[tokio::test]
    async fn no_live_connection_returns_empty() {
        let f = fixture().await;
        let _idle = seed_conversation(&f.db, f.folder, AGENT).await;
        assert!(f.sights().await.sessions.is_empty());
    }
}
