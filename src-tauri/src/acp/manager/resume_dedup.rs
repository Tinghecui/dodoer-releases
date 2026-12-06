//! 恢复去重（移植 dodoer #2463）：恢复一个旧会话时，智能体加载历史可能比握手
//! 等待（`spawn_handshake_timeout`）还久。等待超时后锁放开了，连接还在加载、
//! `external_id` 还是空的，第二个同样的请求按 `external_id` 找不到它，就会给同一个
//! 会话再起一个智能体，两个进程抢同一段历史。所以去重锁里记着「最近一次在这把锁下
//! 启动的连接」，找不到已经认领这个会话的连接时，再看看它还能不能用。

use std::path::PathBuf;

use super::ConnectionManager;
use crate::acp::types::ConnectionStatus;
use crate::models::agent::AgentType;

impl ConnectionManager {
    /// 这次恢复能复用的连接：先按现有规则找已经认领了 `session_id` 的连接；
    /// 找不到时，`started`（去重锁里记下的连接 ID）指向的连接满足以下全部条件才算：
    /// 同一种智能体、同一个工作目录、`external_id` 为空或就是这个会话、
    /// 状态不是 `Disconnected` / `Error`。否则返回 `None`，照常新起一个连接
    /// （所以上一个失败了还能重试）。没有 `session_id` 的新会话从不复用。
    pub(super) async fn reusable_connection(
        &self,
        started: Option<&Option<String>>,
        agent_type: AgentType,
        working_dir: Option<&PathBuf>,
        session_id: Option<&str>,
    ) -> Option<String> {
        if let Some(id) = self
            .find_connection_for_reuse(agent_type, working_dir, session_id)
            .await
        {
            return Some(id);
        }
        let session_id = session_id?;
        let started = started?.as_deref()?;
        let connections = self.connections.lock().await;
        let conn = connections.get(started)?;
        if conn.agent_type != agent_type {
            return None;
        }
        let state = conn.state.read().await;
        let still_restoring = state.working_dir.as_ref() == working_dir
            && state
                .external_id
                .as_deref()
                .is_none_or(|external| external == session_id)
            && !matches!(
                state.status,
                ConnectionStatus::Disconnected | ConnectionStatus::Error
            );
        still_restoring.then(|| started.to_string())
    }
}

// 测试起的是 `sleep`、用的是 Unix 路径，Windows 上一个都不编（不然 import 全都没用上）。
#[cfg(all(test, unix))]
mod tests {
    use std::collections::BTreeMap;
    use std::path::PathBuf;
    use std::time::Duration;

    use super::*;
    use crate::web::event_bridge::EventEmitter;

    /// 只在测试里用的自定义智能体：启动的是 `sleep`，从不回 `initialize`，
    /// 所以连接一直停在「还在加载」。
    #[cfg(unix)]
    fn never_answers(registry_id: &str) -> AgentType {
        use crate::acp::custom_registry::{
            hydrate, BinaryPlatformSpec, CustomAgentDef, CustomAgentSpec, CustomDistributionKind,
        };
        let def = CustomAgentDef {
            registry_id: registry_id.into(),
            name: "Never answers".into(),
            description: String::new(),
            version: "1.0.0".into(),
            distribution_kind: CustomDistributionKind::Binary,
            spec: CustomAgentSpec {
                binary: BTreeMap::from([(
                    crate::acp::registry::current_platform().to_string(),
                    BinaryPlatformSpec {
                        archive: "https://example.invalid/never-answers.tar.gz".into(),
                        // 这个 id 下什么都没缓存，启动时退回 PATH 上的 `sleep`。
                        cmd: "sleep".into(),
                        args: vec!["120".into()],
                        env: BTreeMap::new(),
                        sha256: None,
                    },
                )]),
                ..Default::default()
            },
            icon_url: None,
            skills_shared_store: false,
            skills_dir: None,
            source: Default::default(),
            version_probe: None,
            supports_mcp: true,
        };
        assert!(hydrate(std::slice::from_ref(&def)).is_empty());
        AgentType::custom(registry_id).unwrap()
    }

    #[cfg(unix)]
    async fn resume(
        mgr: &ConnectionManager,
        agent_type: AgentType,
        dir: &str,
        session_id: &str,
    ) -> super::super::SpawnOutcome {
        mgr.spawn_agent_with_outcome(
            agent_type,
            Some(dir.to_string()),
            Some(session_id.to_string()),
            BTreeMap::new(),
            "test-window".to_string(),
            EventEmitter::Noop,
            None,
            BTreeMap::new(),
        )
        .await
        .expect("the agent launches")
    }

    /// 第一次恢复等握手超时返回了，智能体还在加载；这时再来两个同样的请求，
    /// 都拿到第一次的那个连接，不再起新的智能体。
    #[cfg(unix)]
    #[allow(clippy::await_holding_lock)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_resume_still_loading_after_the_wait_is_reused() {
        let _registry = crate::acp::custom_registry::hydrate_test_guard();
        let agent_type = never_answers("resume-still-loading");
        let mgr = ConnectionManager::with_spawn_handshake_timeout(Duration::from_millis(200));
        let dir = tempfile::tempdir().expect("tempdir");
        let dir = dir.path().to_string_lossy().into_owned();

        let first = resume(&mgr, agent_type, &dir, "sess-loading").await;
        assert!(!first.reused);

        let (a, b) = tokio::join!(
            resume(&mgr, agent_type, &dir, "sess-loading"),
            resume(&mgr, agent_type, &dir, "sess-loading"),
        );
        let count = mgr.connections.lock().await.len();
        mgr.disconnect_all().await;
        crate::acp::custom_registry::hydrate(&[]);

        assert!(a.reused && b.reused, "a: {a:?}, b: {b:?}");
        assert_eq!(a.connection_id, first.connection_id);
        assert_eq!(b.connection_id, first.connection_id);
        assert_eq!(count, 1, "only one agent for the session");
    }

    /// 记下的连接只在还活着、还在恢复这个会话时才复用：变成 Error 以后再请求，
    /// 起一个新的；工作目录、智能体不同，没有 session_id，或者连接已经是别的
    /// 会话，都不复用。
    #[cfg(unix)]
    #[allow(clippy::await_holding_lock)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_remembered_connection_is_reused_only_while_restoring_this_session() {
        // 先用真实启动走一遍：连接出错以后，同一个请求换一个新连接。
        {
            let _registry = crate::acp::custom_registry::hydrate_test_guard();
            let agent_type = never_answers("resume-errored");
            let mgr = ConnectionManager::with_spawn_handshake_timeout(Duration::from_millis(200));
            let dir = tempfile::tempdir().expect("tempdir");
            let dir = dir.path().to_string_lossy().into_owned();

            let first = resume(&mgr, agent_type, &dir, "sess-errored").await;
            let again = resume(&mgr, agent_type, &dir, "sess-errored").await;
            let first_state = mgr.connections.lock().await[&first.connection_id]
                .state
                .clone();
            first_state.write().await.status = ConnectionStatus::Error;
            let after_error = resume(&mgr, agent_type, &dir, "sess-errored").await;
            mgr.disconnect(&first.connection_id).await.unwrap();
            let after_disconnect = resume(&mgr, agent_type, &dir, "sess-errored").await;
            mgr.disconnect_all().await;
            crate::acp::custom_registry::hydrate(&[]);

            assert!(again.reused, "still loading: reused");
            assert_eq!(again.connection_id, first.connection_id);
            assert!(
                !after_error.reused,
                "an errored connection is not handed out"
            );
            assert_ne!(after_error.connection_id, first.connection_id);
            // 出错以后起的那个新连接成了锁里记着的，断开旧的不影响它被复用。
            assert!(after_disconnect.reused);
            assert_eq!(after_disconnect.connection_id, after_error.connection_id);
        }

        // 再逐条核对条件。
        let mgr = ConnectionManager::new();
        let dir = PathBuf::from("/tmp/resume-dedup");
        let other_dir = PathBuf::from("/tmp/resume-dedup-other");
        mgr.insert_test_connection(
            "c1",
            AgentType::Codex,
            Some(dir.clone()),
            EventEmitter::Noop,
        )
        .await;
        let state = mgr.connections.lock().await["c1"].state.clone();
        let remembered = Some("c1".to_string());

        let reuse = |agent: AgentType, wd: Option<PathBuf>, sid: Option<&'static str>| {
            let mgr = &mgr;
            let remembered = remembered.clone();
            async move {
                mgr.reusable_connection(Some(&remembered), agent, wd.as_ref(), sid)
                    .await
            }
        };

        assert_eq!(
            reuse(AgentType::Codex, Some(dir.clone()), Some("s1")).await,
            Some("c1".to_string()),
            "still restoring this session: reused"
        );
        assert_eq!(
            reuse(AgentType::Codex, Some(other_dir.clone()), Some("s1")).await,
            None,
            "different working directory"
        );
        assert_eq!(
            reuse(AgentType::ClaudeCode, Some(dir.clone()), Some("s1")).await,
            None,
            "different agent"
        );
        assert_eq!(
            reuse(AgentType::Codex, Some(dir.clone()), None).await,
            None,
            "no session_id"
        );
        assert_eq!(
            mgr.reusable_connection(None, AgentType::Codex, Some(&dir), Some("s1"))
                .await,
            None,
            "nothing remembered"
        );

        state.write().await.external_id = Some("s-other".to_string());
        assert_eq!(
            reuse(AgentType::Codex, Some(dir.clone()), Some("s1")).await,
            None,
            "the connection already opened another session"
        );
        state.write().await.external_id = Some("s1".to_string());
        assert_eq!(
            reuse(AgentType::Codex, Some(dir.clone()), Some("s1")).await,
            Some("c1".to_string()),
            "it opened this session"
        );

        state.write().await.external_id = None;
        for dead in [ConnectionStatus::Disconnected, ConnectionStatus::Error] {
            state.write().await.status = dead.clone();
            assert_eq!(
                reuse(AgentType::Codex, Some(dir.clone()), Some("s1")).await,
                None,
                "{dead:?}"
            );
        }
    }
}
