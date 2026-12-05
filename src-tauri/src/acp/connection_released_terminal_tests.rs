//! 终端被释放以后，工具卡片还能读完剩下的输出和退出码（ACanvasHERE/dodoer#2304）。
//!
//! 真实的适配器常常命令一结束就 `terminal/wait_for_exit` + `terminal/release`，
//! 中间不到卡片 200 毫秒的一次轮询。这里不靠延时：测试自己决定
//! 创建、结束、等退出、释放、轮询的先后。

use super::*;
use crate::web::event_bridge::WebEventBroadcaster;
use agent_client_protocol::schema::v1::{
    CreateTerminalRequest, KillTerminalRequest, ReleaseTerminalRequest, TerminalId,
    TerminalOutputRequest, WaitForTerminalExitRequest,
};
use std::collections::BTreeMap;
use std::time::Duration;

const TOOL_CALL_ID: &str = "tc-released";
const EXPECTED: &str = "first\nlast line\n[terminal exited: exit code: 0]";

fn fresh_state() -> Arc<RwLock<SessionState>> {
    Arc::new(RwLock::new(SessionState::new(
        "conn-released".to_string(),
        AgentType::ClaudeCode,
        None,
        "win-released".to_string(),
        None,
    )))
}

async fn start(runtime: &TerminalRuntime, session: &SessionId, args: Vec<String>) -> TerminalId {
    let mut request = CreateTerminalRequest::new(session.clone(), "/bin/sh".to_string());
    request.args = args;
    runtime
        .create_terminal(request)
        .await
        .expect("create terminal")
        .terminal_id
}

async fn wait_exit(runtime: &TerminalRuntime, session: &SessionId, id: &TerminalId) {
    runtime
        .wait_for_terminal_exit(WaitForTerminalExitRequest::new(session.clone(), id.clone()))
        .await
        .expect("wait for exit");
}

async fn release(runtime: &TerminalRuntime, session: &SessionId, id: &TerminalId) {
    runtime
        .release_terminal(ReleaseTerminalRequest::new(session.clone(), id.clone()))
        .await
        .expect("release");
}

/// 卡片轮询一次；读到的段原样记下，并像连接主循环一样交给 SessionState。
async fn poll_card(
    runtime: &TerminalRuntime,
    session: &SessionId,
    tracked: &mut TrackedTerminalToolCall,
    state: &Arc<RwLock<SessionState>>,
    emitter: &EventEmitter,
    emitted: &mut Vec<String>,
) -> bool {
    let result = poll_terminal_tool_call_output(runtime, session, tracked)
        .await
        .expect("poll");
    let Some(output) = result.output else {
        return false;
    };
    emitted.push(output.clone());
    emit_terminal_output_update(state, emitter, TOOL_CALL_ID, output, result.append).await;
    true
}

fn snapshot_output(state: &SessionState) -> Option<String> {
    let snapshot = state.to_snapshot();
    let card = snapshot
        .active_tool_calls
        .iter()
        .find(|tc| tc.id == TOOL_CALL_ID)?;
    match card.output.as_ref()? {
        crate::acp::session_state::ToolCallOutput::Text { content } => Some(content.clone()),
        other => panic!("expected text output, got {other:?}"),
    }
}

/// ACP 要求释放后原 ID 失效：智能体用它做什么都报错。
async fn assert_released_id_is_dead(
    runtime: &TerminalRuntime,
    session: &SessionId,
    id: &TerminalId,
) {
    assert!(runtime
        .terminal_output(TerminalOutputRequest::new(session.clone(), id.clone()))
        .await
        .is_err());
    assert!(runtime
        .wait_for_terminal_exit(WaitForTerminalExitRequest::new(session.clone(), id.clone()))
        .await
        .is_err());
    assert!(runtime
        .kill_terminal(KillTerminalRequest::new(session.clone(), id.clone()))
        .await
        .is_err());
    assert!(runtime
        .release_terminal(ReleaseTerminalRequest::new(session.clone(), id.clone()))
        .await
        .is_err());
}

fn card_for(id: &TerminalId) -> TrackedTerminalToolCall {
    TrackedTerminalToolCall {
        terminal_ids: vec![id.to_string()],
        ..Default::default()
    }
}

#[tokio::test]
async fn card_keeps_output_of_a_terminal_released_before_its_first_poll() {
    let runtime = TerminalRuntime::with_base_env(BTreeMap::new());
    let session = SessionId::new("released-first-poll".to_string());
    let emitter = EventEmitter::test_web_only(Arc::new(WebEventBroadcaster::new()));
    let state = fresh_state();

    let id = start(
        &runtime,
        &session,
        vec!["-c".into(), "printf 'first\\nlast line\\n'".into()],
    )
    .await;
    wait_exit(&runtime, &session, &id).await;
    release(&runtime, &session, &id).await;

    let mut tracked = card_for(&id);
    let mut emitted = Vec::new();
    for _ in 0..3 {
        poll_card(
            &runtime,
            &session,
            &mut tracked,
            &state,
            &emitter,
            &mut emitted,
        )
        .await;
    }

    let joined = emitted.concat();
    assert_eq!(joined, EXPECTED, "segments: {emitted:?}");
    assert_eq!(joined.matches("[terminal exited:").count(), 1);
    assert_eq!(
        snapshot_output(&*state.read().await).as_deref(),
        Some(EXPECTED)
    );

    assert_released_id_is_dead(&runtime, &session, &id).await;
}

#[tokio::test]
async fn card_appends_the_unread_tail_of_a_released_terminal_once() {
    let runtime = TerminalRuntime::with_base_env(BTreeMap::new());
    let session = SessionId::new("released-tail".to_string());
    let emitter = EventEmitter::test_web_only(Arc::new(WebEventBroadcaster::new()));
    let state = fresh_state();
    let gate_dir = tempfile::tempdir().expect("tempdir");
    let gate = gate_dir.path().join("go");

    // 先打 first，等测试放行再打尾行。
    let id = start(
        &runtime,
        &session,
        vec![
            "-c".into(),
            "printf 'first\\n'; while [ ! -e \"$1\" ]; do sleep 0.02; done; printf 'last line\\n'"
                .into(),
            "sh".into(),
            gate.to_string_lossy().into_owned(),
        ],
    )
    .await;

    let mut tracked = card_for(&id);
    let mut emitted = Vec::new();
    // 卡片第一次读到 first（只等输出出现，不靠固定延时）。
    tokio::time::timeout(Duration::from_secs(20), async {
        while !poll_card(
            &runtime,
            &session,
            &mut tracked,
            &state,
            &emitter,
            &mut emitted,
        )
        .await
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("first output");
    assert_eq!(emitted, vec!["first".to_string()]);

    std::fs::write(&gate, b"").expect("open the gate");
    wait_exit(&runtime, &session, &id).await;
    release(&runtime, &session, &id).await;

    for _ in 0..2 {
        poll_card(
            &runtime,
            &session,
            &mut tracked,
            &state,
            &emitter,
            &mut emitted,
        )
        .await;
    }

    let joined = emitted.concat();
    assert_eq!(joined, EXPECTED, "segments: {emitted:?}");
    assert_eq!(joined.matches("last line").count(), 1);
    assert_eq!(joined.matches("[terminal exited:").count(), 1);

    let snap = snapshot_output(&*state.read().await).expect("card output in snapshot");
    assert_eq!(snap, EXPECTED);
    assert_eq!(snap.matches("last line").count(), 1);
    assert_eq!(snap.matches("[terminal exited:").count(), 1);

    assert_released_id_is_dead(&runtime, &session, &id).await;
}
