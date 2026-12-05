//! 已释放的终端（ACanvasHERE/dodoer#2304）。
//!
//! 智能体常常命令一结束就 `terminal/release`，卡片 200 毫秒一次的轮询还没来得及
//! 读到最后几行和退出码。释放后终端先放进这里，只给卡片的
//! `terminal_output_delta` 读剩下的部分；智能体那几个 ACP 方法仍然只认运行中的
//! 终端（ACP 要求释放后原 ID 失效）。

use std::sync::Arc;

use super::{
    TerminalInstance, TerminalOutputDelta, TerminalRuntime, TerminalRuntimeError, TerminalSnapshot,
};

/// 已释放区最多留几个；超了从最旧的开始丢。
const MAX_RELEASED_TERMINALS: usize = 16;

impl TerminalRuntime {
    /// 卡片轮询用的增量读取。先查运行中的终端；查不到时再看已释放区里是不是
    /// 这个会话的，是的话把剩下的读给它。读到退出码以后就不再留着。
    pub async fn terminal_output_delta(
        &self,
        session_id: &str,
        terminal_id: &str,
        from_offset: Option<u64>,
    ) -> Result<TerminalOutputDelta, TerminalRuntimeError> {
        let not_running = match self.find_terminal(terminal_id, session_id).await {
            Ok(terminal) => return Ok(delta_of(&terminal.snapshot().await, from_offset)),
            Err(err @ TerminalRuntimeError::InvalidParams(_)) => err,
            Err(err) => return Err(err),
        };

        let mut released = self.released.lock().await;
        // 会话也要对得上：别的会话拿着这个 ID 读不到，返回原来的错误。
        let Some(index) = released
            .iter()
            .position(|(id, terminal)| id == terminal_id && terminal.session_id == session_id)
        else {
            return Err(not_running);
        };
        let snapshot = released[index].1.snapshot().await;
        if snapshot.exit_status.is_some() {
            released.remove(index);
        }
        Ok(delta_of(&snapshot, from_offset))
    }

    /// `release_terminal` 把终端移出运行表以后调用：留给卡片读完剩下的部分。
    pub(super) async fn remember_released(
        &self,
        terminal_id: &str,
        terminal: &Arc<TerminalInstance>,
    ) {
        let mut released = self.released.lock().await;
        released.retain(|(id, _)| id != terminal_id);
        released.push_back((terminal_id.to_string(), Arc::clone(terminal)));
        while released.len() > MAX_RELEASED_TERMINALS {
            released.pop_front();
        }
    }

    pub(super) async fn forget_released_for_session(&self, session_id: &str) {
        self.released
            .lock()
            .await
            .retain(|(_, terminal)| terminal.session_id != session_id);
    }

    pub(super) async fn forget_all_released(&self) {
        self.released.lock().await.clear();
    }
}

fn delta_of(snapshot: &TerminalSnapshot, from_offset: Option<u64>) -> TerminalOutputDelta {
    let output_len = u64::try_from(snapshot.output.len()).unwrap_or(u64::MAX);
    let base_offset = snapshot.output_base_offset;
    let end_offset = base_offset.saturating_add(output_len);
    let requested_offset = from_offset.unwrap_or(base_offset);
    let had_gap = from_offset
        .map(|offset| offset < base_offset)
        .unwrap_or(false);
    let start_offset = requested_offset.clamp(base_offset, end_offset);
    let start_index = usize::try_from(start_offset.saturating_sub(base_offset)).unwrap_or(0);
    let output = snapshot.output[start_index..].to_string();

    TerminalOutputDelta {
        output,
        next_offset: end_offset,
        had_gap,
        truncated: snapshot.truncated,
        exit_status: snapshot.exit_status.clone(),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use agent_client_protocol::schema::v1::{
        CreateTerminalRequest, ReleaseTerminalRequest, SessionId, TerminalId,
        WaitForTerminalExitRequest,
    };
    use std::collections::BTreeMap;

    async fn run_and_release(runtime: &TerminalRuntime, session: &str, script: &str) -> TerminalId {
        let session_id = SessionId::new(session.to_string());
        let mut request = CreateTerminalRequest::new(session_id.clone(), "/bin/sh".to_string());
        request.args = vec!["-c".into(), script.into()];
        let id = runtime
            .create_terminal(request)
            .await
            .expect("create terminal")
            .terminal_id;
        runtime
            .wait_for_terminal_exit(WaitForTerminalExitRequest::new(
                session_id.clone(),
                id.clone(),
            ))
            .await
            .expect("wait for exit");
        runtime
            .release_terminal(ReleaseTerminalRequest::new(session_id, id.clone()))
            .await
            .expect("release");
        id
    }

    /// 已释放的终端只认原来的会话：别的会话拿着这个 ID 读不到。
    #[tokio::test]
    async fn released_terminal_stays_bound_to_its_session() {
        let runtime = TerminalRuntime::with_base_env(BTreeMap::new());
        let id = run_and_release(&runtime, "owner-session", "printf 'secret\\n'").await;
        let id = id.to_string();

        assert!(matches!(
            runtime
                .terminal_output_delta("other-session", &id, None)
                .await,
            Err(TerminalRuntimeError::InvalidParams(_))
        ));

        let delta = runtime
            .terminal_output_delta("owner-session", &id, None)
            .await
            .expect("owner still reads the tail");
        assert_eq!(delta.output, "secret\n");
        assert_eq!(delta.exit_status.and_then(|s| s.exit_code), Some(0));

        // 读到退出码以后就不再留着。
        assert!(runtime
            .terminal_output_delta("owner-session", &id, None)
            .await
            .is_err());
    }

    /// 已释放区最多留 16 个，超了从最旧的丢。
    #[tokio::test]
    async fn released_terminals_are_capped_oldest_first() {
        let runtime = TerminalRuntime::with_base_env(BTreeMap::new());
        let mut ids = Vec::new();
        for _ in 0..(MAX_RELEASED_TERMINALS + 1) {
            ids.push(
                run_and_release(&runtime, "cap-session", "printf 'x\\n'")
                    .await
                    .to_string(),
            );
        }
        assert!(runtime
            .terminal_output_delta("cap-session", &ids[0], None)
            .await
            .is_err());
        for id in &ids[1..] {
            assert!(runtime
                .terminal_output_delta("cap-session", id, None)
                .await
                .is_ok());
        }
    }

    /// 会话整个收掉时，它留下的已释放终端一起清掉，别的会话的不动；全部收掉时全清。
    #[tokio::test]
    async fn releasing_a_session_forgets_its_released_terminals() {
        let runtime = TerminalRuntime::with_base_env(BTreeMap::new());
        let gone = run_and_release(&runtime, "gone-session", "printf 'a\\n'")
            .await
            .to_string();
        let kept = run_and_release(&runtime, "kept-session", "printf 'b\\n'")
            .await
            .to_string();

        assert_eq!(held_ids(&runtime).await, vec![gone.clone(), kept.clone()]);

        runtime.release_all_for_session("gone-session").await;
        assert_eq!(held_ids(&runtime).await, vec![kept.clone()]);
        assert!(runtime
            .terminal_output_delta("gone-session", &gone, None)
            .await
            .is_err());

        runtime.release_all().await;
        assert!(held_ids(&runtime).await.is_empty());
        assert!(runtime
            .terminal_output_delta("kept-session", &kept, None)
            .await
            .is_err());
    }

    async fn held_ids(runtime: &TerminalRuntime) -> Vec<String> {
        runtime
            .released
            .lock()
            .await
            .iter()
            .map(|(id, _)| id.clone())
            .collect()
    }
}
