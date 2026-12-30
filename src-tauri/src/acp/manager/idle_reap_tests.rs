//! 空闲回收选完候选到移除之间的空隙（#2469）：用 `sweep_idle_with_gap` 把保活、
//! 新回合固定插进这段空隙。

use std::path::PathBuf;
use std::time::Duration;

use super::ConnectionManager;
use crate::acp::connection::ConnectionCommand;
use crate::acp::types::ConnectionStatus;
use crate::models::agent::AgentType;
use crate::web::event_bridge::EventEmitter;

/// 放一条已连接、最后动静在 `secs_ago` 秒前的连接，返回它的命令接收端。
async fn idle_connection(
    mgr: &ConnectionManager,
    id: &str,
    secs_ago: i64,
) -> tokio::sync::mpsc::Receiver<ConnectionCommand> {
    let rx = mgr
        .insert_test_connection_live(
            id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/idle-reap")),
            EventEmitter::Noop,
        )
        .await;
    let state = mgr.get_state(id).await.expect("connection exists");
    state.write().await.last_activity_at = chrono::Utc::now() - chrono::Duration::seconds(secs_ago);
    rx
}

/// 接收端里收到了几个 `Disconnect`。
fn disconnects(rx: &mut tokio::sync::mpsc::Receiver<ConnectionCommand>) -> usize {
    let mut n = 0;
    while let Ok(cmd) = rx.try_recv() {
        if matches!(cmd, ConnectionCommand::Disconnect) {
            n += 1;
        }
    }
    n
}

#[tokio::test]
async fn keepalive_between_pick_and_removal_keeps_the_connection() {
    let mgr = ConnectionManager::new();
    let mut rx = idle_connection(&mgr, "kept", 600).await;

    let n = mgr
        .sweep_idle_with_gap(Duration::from_secs(300), async {
            assert!(mgr.touch("kept").await, "keepalive must land");
        })
        .await;

    assert_eq!(n, 0, "a connection kept alive in the gap is not reaped");
    assert!(
        mgr.connections.lock().await.contains_key("kept"),
        "the kept-alive connection stays in the table"
    );
    assert_eq!(disconnects(&mut rx), 0, "and never receives Disconnect");
}

#[tokio::test]
async fn new_turn_in_the_gap_survives_while_a_still_idle_connection_goes() {
    let mgr = ConnectionManager::new();
    let mut busy_rx = idle_connection(&mgr, "busy", 600).await;
    let mut idle_rx = idle_connection(&mgr, "idle", 600).await;

    let n = mgr
        .sweep_idle_with_gap(Duration::from_secs(300), async {
            let state = mgr.get_state("busy").await.unwrap();
            state.write().await.status = ConnectionStatus::Prompting;
        })
        .await;

    assert_eq!(n, 1, "only the connection still idle is reaped");
    let connections = mgr.connections.lock().await;
    assert!(
        connections.contains_key("busy"),
        "a connection that started a turn in the gap stays"
    );
    assert!(
        !connections.contains_key("idle"),
        "the still-idle connection is removed"
    );
    drop(connections);
    assert_eq!(
        disconnects(&mut busy_rx),
        0,
        "the busy one is not told to go"
    );
    assert_eq!(
        disconnects(&mut idle_rx),
        1,
        "the idle one gets exactly one Disconnect"
    );
}

// -------- 后台任务的进程还活着就不回收；回收时报告被丢下的后台任务 ----------------

use crate::acp::process_watch::{ProcReader, ProcessIdentity, ProcessProbe};
use crate::acp::types::AsyncTaskRecord;

/// 后台 shell 的任务 id 和它的输出文件。
const SHELL_TASK: &str = "b57alarm";
const SHELL_OUTPUT: &str = "/tmp/codeg-acp-test/tasks/b57alarm.output";
/// 转接进程和写输出文件的后台 shell。
const ADAPTER_PID: u32 = 4242;
const SHELL: ProcessIdentity = ProcessIdentity {
    pid: 5000,
    start: 7,
};

fn shell_row(state: &str) -> AsyncTaskRecord {
    AsyncTaskRecord {
        task_id: SHELL_TASK.into(),
        name: "Wait until about 16:52 UTC".into(),
        task_type: "shell".into(),
        description: "Wait until about 16:52 UTC".into(),
        show_in_transcript: true,
        can_stop: true,
        state: state.into(),
        summary: None,
        last_tool_name: None,
        usage: None,
        output_file_path: Some(SHELL_OUTPUT.into()),
        tool_call_id: None,
        phase: None,
        current_agent: None,
    }
}

/// 一条已连接、最后动静在 2 小时前的连接，挂着一个后台 shell：它的进度事件也停在
/// 2 小时前（保活上限默认 1 小时，早就过了）。转接进程是 [`ADAPTER_PID`]，写进程
/// [`SHELL`] 已经绑上。
async fn quiet_shell_connection(mgr: &ConnectionManager, id: &str, conversation_id: i32) {
    let _rx = idle_connection(mgr, id, 7200).await;
    {
        let connections = mgr.connections.lock().await;
        connections[id]
            .child_pid
            .store(ADAPTER_PID, std::sync::atomic::Ordering::SeqCst);
    }
    let state = mgr.get_state(id).await.unwrap();
    let mut s = state.write().await;
    let two_hours_ago = chrono::Utc::now() - chrono::Duration::hours(2);
    s.conversation_id = Some(conversation_id);
    s.async_tasks
        .insert(SHELL_TASK.into(), shell_row("running"));
    s.async_task_activity_at = Some(two_hours_ago);
    s.last_progress_at = two_hours_ago;
    s.process_watch.seen_pid = ADAPTER_PID;
    s.process_watch.agent = Some(ProcessIdentity {
        pid: ADAPTER_PID,
        start: 1,
    });
    s.process_watch
        .writers
        .insert(SHELL_TASK.into(), vec![SHELL]);
}

/// 假进程表：转接进程活着；后台 shell 活不活由 `shell` 给。
struct FakeProcs {
    shell: ProcessProbe,
}

impl ProcReader for FakeProcs {
    fn probe(&self, pid: u32) -> ProcessProbe {
        match pid {
            ADAPTER_PID => ProcessProbe::Alive { start: 1 },
            p if p == SHELL.pid => self.shell,
            _ => ProcessProbe::Gone,
        }
    }
    fn descendants(&self, _pid: u32) -> Option<Vec<u32>> {
        Some(vec![SHELL.pid])
    }
    fn children(&self, _pid: u32) -> Option<Vec<u32>> {
        Some(vec![])
    }
    fn cmdline(&self, _pid: u32) -> Option<Vec<String>> {
        None
    }
    fn writers_of(&self, _pids: &[u32], _path: &std::path::Path) -> Option<Vec<ProcessIdentity>> {
        Some(vec![])
    }
}

async fn observe(mgr: &ConnectionManager, shell: ProcessProbe) {
    mgr.refresh_process_watch_with(
        std::sync::Arc::new(FakeProcs { shell }),
        chrono::Utc::now(),
        chrono::Duration::hours(24),
    )
    .await;
}

/// 拿后台 shell `sleep` 当闹钟（12-30 的情形）：保活上限过了、没有任何事件，但进程
/// 观察看到它的进程还活着，空闲回收就不动这条连接；进程没了，过了观察窗口照常回收。
#[tokio::test]
async fn a_quiet_background_shell_whose_process_lives_is_not_reaped() {
    let mgr = ConnectionManager::new();
    quiet_shell_connection(&mgr, "alarm", 183).await;

    // 没观察过：和以前一样，过了保活上限就回收。
    let state = mgr.get_state("alarm").await.unwrap();
    assert!(!state
        .read()
        .await
        .has_active_background_work(chrono::Utc::now()));

    observe(&mgr, ProcessProbe::Alive { start: SHELL.start }).await;
    assert!(
        state.read().await.background_process_alive_at.is_some(),
        "a live writer of the task's output refreshes the keep-alive"
    );
    let n = mgr.sweep_idle(Duration::from_secs(180)).await;
    assert_eq!(n, 0, "the shell still runs: the connection must stay");
    assert!(mgr.connections.lock().await.contains_key("alarm"));

    // 写进程没了：不再续期；窗口过了照常回收。
    let seen = state.read().await.background_process_alive_at;
    observe(&mgr, ProcessProbe::Gone).await;
    assert_eq!(state.read().await.background_process_alive_at, seen);
    let later = chrono::Utc::now()
        + crate::acp::session_state::background_process_alive_window()
        + chrono::Duration::seconds(1);
    assert!(!state.read().await.has_active_background_work(later));
}

/// 同一个 pid 换了进程（`starttime` 对不上）不算活着。
#[tokio::test]
async fn a_reused_pid_does_not_keep_the_connection() {
    let mgr = ConnectionManager::new();
    quiet_shell_connection(&mgr, "reused", 184).await;
    observe(&mgr, ProcessProbe::Alive { start: 99 }).await;
    let state = mgr.get_state("reused").await.unwrap();
    assert!(state.read().await.background_process_alive_at.is_none());
}

/// 回收一条还挂着没结束的后台任务的连接时，报一条（连接、会话、任务名、保活上限）；
/// 没有后台任务的连接回收时不报。
#[tokio::test]
async fn reaping_a_connection_with_abandoned_background_work_reports_it() {
    let mut reaped = super::reaped_background_work();
    let mgr = ConnectionManager::new();
    quiet_shell_connection(&mgr, "reap-abandoned", 185).await;
    let _plain = idle_connection(&mgr, "reap-plain", 600).await;

    let n = mgr.sweep_idle(Duration::from_secs(180)).await;
    assert_eq!(n, 2);

    let mut mine = Vec::new();
    while let Ok(work) = reaped.try_recv() {
        // 别的测试在并行跑，只看这里的两条连接。
        if work.connection_id.starts_with("reap-") {
            mine.push(work);
        }
    }
    assert_eq!(mine.len(), 1, "{mine:?}");
    assert_eq!(mine[0].connection_id, "reap-abandoned");
    assert_eq!(mine[0].conversation_id, Some(185));
    assert_eq!(
        mine[0].tasks,
        vec!["Wait until about 16:52 UTC".to_string()]
    );
    assert_eq!(
        mine[0].keepalive_minutes,
        crate::acp::session_state::background_keepalive_max_age().num_minutes()
    );
}

/// 已经结束的后台任务不算被丢下。
#[tokio::test]
async fn finished_background_work_is_not_reported() {
    let mut reaped = super::reaped_background_work();
    let mgr = ConnectionManager::new();
    quiet_shell_connection(&mgr, "done-shell", 186).await;
    {
        let state = mgr.get_state("done-shell").await.unwrap();
        state
            .write()
            .await
            .async_tasks
            .insert(SHELL_TASK.into(), shell_row("completed"));
    }
    assert_eq!(mgr.sweep_idle(Duration::from_secs(180)).await, 1);
    while let Ok(work) = reaped.try_recv() {
        assert_ne!(work.connection_id, "done-shell", "{work:?}");
    }
}
