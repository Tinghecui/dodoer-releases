use std::collections::BTreeMap;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;

use sea_orm::{
    ActiveModelTrait, ActiveValue::NotSet, ActiveValue::Set, DatabaseConnection, EntityTrait,
    TransactionTrait,
};

use crate::acp::agent_mentions::strip_route_separator_from_prompt;
use crate::acp::agent_process::{
    finish_pending_marker_sweeps_blocking, finish_process_group_blocking,
    has_pending_marker_sweeps, signal_process_group, ProcessGroupSignal, RunMarker,
};
use crate::acp::connection::{
    spawn_agent_connection, AgentConnection, ConnectionCommand, GoalControlAction, SetterOutcome,
    SteerOutcome,
};
use crate::acp::error::AcpError;
use crate::acp::feedback::{
    bounded_feedback_batch, FeedbackItem, FeedbackStatus, PendingFeedback, SessionFeedbackAccess,
    MAX_FEEDBACK_CHARS, MAX_FEEDBACK_RESPONSE_BYTES,
};
use crate::acp::plan_approval::{
    PlanApprovalAnswer, RegisteredPlanApproval, SessionPlanApprovalAccess,
};
use crate::acp::question::{
    build_outcome, QuestionAnswer, QuestionOutcome, QuestionSpec, RegisteredQuestion,
    SessionQuestionAccess,
};
use crate::acp::terminal_runtime::TerminalShellRuntimeConfig;
use crate::acp::types::{
    AcpEvent, AgentOptionsSnapshot, ConfigStaleKind, ConnectionInfo, ConnectionStatus,
    ForkResultInfo, PermissionAnswerOrigin, PromptCapabilitiesInfo, PromptInputBlock,
};
use crate::db::entities::conversation::{self, ConversationKind, ConversationStatus};
use crate::db::service::conversation_service;
use crate::db::AppDatabase;
use crate::models::agent::AgentType;
use crate::web::event_bridge::{emit_with_state, emit_with_state_gated, EventEmitter};

/// Cap on the number of prompt-text chars kept in the `user_prompt_sent`
/// preview. Past this, `truncate_str` keeps this many chars and appends a short
/// `...` marker (so the rendered string can be a few chars longer). Bounds the
/// event payload so a large paste can't bloat the ring buffer, the per-channel
/// IM message, or the webhook body.
const USER_PROMPT_PREVIEW_MAX_CHARS: usize = 500;

/// Grace window `disconnect_all` waits after firing every `Disconnect` before
/// hard-killing surviving agent process trees. Long enough for a driver thread
/// to unwind and run its own post-loop cleanup (delegation/question/plan-approval
/// reclaim), short enough not to stall a quit noticeably. It is NOT there to
/// make the agent's death gentler — the graceful path ends in the same
/// `kill_tree`.
const DISCONNECT_ALL_GRACE: Duration = Duration::from_millis(500);

/// #3536：新连接握手期间多久看一眼它是不是因为进程数用满起不来了。
const FAILED_START_POLL: Duration = Duration::from_millis(200);

/// How long the polite signal gets before [`kill_tree_and_wait`] escalates to
/// `SIGKILL`. Counted from the first signal, which itself only lands after
/// [`DISCONNECT_ALL_GRACE`] of graceful shutdown, so anything still here has
/// already had a second to leave of its own accord.
const ESCALATE_TO_SIGKILL_AFTER: Duration = Duration::from_millis(500);

/// How often that sweep re-checks while it waits.
const CONFIRM_GONE_POLL: Duration = Duration::from_millis(50);

/// How long that sweep waits after `SIGKILL` for the reap to land. `kill(2)`
/// returns once the signal is queued, not once the target has been descheduled,
/// so on another core it can still be executing — briefly. Bounded tightly
/// because the wait can also end in no answer at all: a child that has already
/// exited but that nobody has reaped yet never zeroes its cell.
const SIGKILL_SETTLE: Duration = Duration::from_millis(200);

/// 清除 claude 目标前，停掉正在跑的这一轮以后最多等它结束多久（#2228）。
/// 超过就照旧发清除，并报一个可恢复的错误。
const GOAL_CLEAR_TURN_STOP_WAIT: Duration = Duration::from_secs(10);

/// 等会话离开 `Prompting`（回合结束）。到时限还在跑回 `false`。
async fn wait_until_not_prompting(
    state: &Arc<tokio::sync::RwLock<crate::acp::session_state::SessionState>>,
    limit: Duration,
) -> bool {
    let deadline = tokio::time::Instant::now() + limit;
    loop {
        if state.read().await.status != ConnectionStatus::Prompting {
            return true;
        }
        if tokio::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(CONFIRM_GONE_POLL).await;
    }
}

/// 清除 claude 目标落地以后，最多等多久目标真的清掉、会话不在跑（#2826）。
const GOAL_CLEAR_SETTLE_WAIT: Duration = Duration::from_secs(20);

/// #2826：清除目标停下那一轮时记下的「这一轮之后」的样子，后台收尾据它认出
/// 等待期间有没有开始新的一轮。
#[derive(Debug, Clone)]
struct GoalClearMark {
    /// 停下的那一轮结束时记下的 codeg prompt 开始时间（`last_turn_prompt_started_at`）。
    last_prompt_started_at: Option<chrono::DateTime<chrono::Utc>>,
    /// 停下那一刻还开着的 `turn` 行（CLI 自己开的、被停掉或被「/goal clear」打断的
    /// 那一轮）。等到时限目标还没报清掉时，只收这几行。
    stopped_turn_ids: Vec<String>,
}

impl GoalClearMark {
    fn take(s: &crate::acp::session_state::SessionState) -> Self {
        Self {
            last_prompt_started_at: s.last_turn_prompt_started_at,
            stopped_turn_ids: crate::acp::session_schedules::open_autonomous_turn_ids(s),
        }
    }

    /// 停下那一轮以后，会话已经不是「清除目标停下的那一轮」了：codeg 又发了一轮
    /// （正在跑，或者已经跑完、留下了新的开始时间），或者连接断了。这时收尾
    /// 不能再动：用户新发的一轮被停掉、失败，红叉是对的。
    /// CLI 自己开的那一轮不占 `turn_in_flight`、结束时也不留开始时间，不算。
    fn superseded(&self, s: &crate::acp::session_state::SessionState) -> bool {
        s.turn_in_flight
            || s.prompt_started_at.is_some()
            || (s.last_turn_prompt_started_at.is_some()
                && s.last_turn_prompt_started_at != self.last_prompt_started_at)
            || matches!(
                s.status,
                ConnectionStatus::Disconnected | ConnectionStatus::Error
            )
    }
}

/// #2826：清除 claude 目标时停掉的那一轮，按正常结束收尾。
///
/// * 停下以后目标还没清，CLI 会自己再开一小轮（`turn` 行，「Claude Code is
///   working」），被「/goal clear」打断后既没有结束帧也没有 `TurnComplete`。
///   等目标清掉、会话也不在跑，就把还开着的 `turn` 行收掉（适配器推了
///   `GoalActive{false}` 时 `session_schedules` 的 followup 已经收过，这里兜底）。
/// * 停这一轮时 `cancel()` 记的是「已取消」（侧栏红叉「本轮未完成」）。清除是
///   用户想正常结束，所以改回正常结束的「待查看」。放在最后改：等待期间 CLI 自己
///   开的那一轮不会把「已取消」的行改回进行中，改成「待查看」以后就会。
///   只从「已取消」改，用户标了完成的不动。
/// * 等到时限目标还没报清掉（适配器不一定报）、会话也没在跑：照样收尾，但 `turn`
///   行只收停下那一刻开着的那几行（`GoalClearMark::stopped_turn_ids`），之后新开的
///   留着。
/// * 什么都不做、照旧留着红叉的情况：等到时限会话还在跑（可能真的还在跑，收了
///   任务条上的停止按钮就没了）；等待期间 codeg 又发了一轮或连接断了
///   （`GoalClearMark::superseded`，那一轮被停、失败的红叉不能抹掉）。
async fn settle_goal_clear_stop(
    db: DatabaseConnection,
    state: Arc<tokio::sync::RwLock<crate::acp::session_state::SessionState>>,
    emitter: EventEmitter,
    conn_id: String,
    mark: GoalClearMark,
) {
    let deadline = tokio::time::Instant::now() + GOAL_CLEAR_SETTLE_WAIT;
    let mut timed_out = false;
    loop {
        {
            let s = state.read().await;
            if mark.superseded(&s) {
                tracing::info!(
                    "[ACP] goal clear: a new turn started or the connection went away \
                     while settling, leaving the stopped turn as it is connection={conn_id}"
                );
                return;
            }
            if !s.goal_active && s.status != ConnectionStatus::Prompting {
                break;
            }
        }
        if tokio::time::Instant::now() >= deadline {
            timed_out = true;
            break;
        }
        tokio::time::sleep(CONFIRM_GONE_POLL).await;
    }
    let (cid, closes) = {
        // 收 turn 行和读会话号在同一把锁里重新确认一次：上面放锁以后可能刚好开了新的一轮。
        let s = state.read().await;
        if mark.superseded(&s)
            || s.status == ConnectionStatus::Prompting
            || (!timed_out && s.goal_active)
        {
            tracing::warn!(
                "[ACP] goal clear: the session is still running, leaving the stopped turn \
                 and turn rows alone connection={conn_id}"
            );
            return;
        }
        let closes = if !timed_out {
            crate::acp::session_schedules::close_autonomous_turns(&s)
        } else {
            // #2826 复测：等到时限适配器还没报目标清掉（可能根本不报），但会话没在跑。
            // 只收停下那一刻开着的那几行（停掉的、被「/goal clear」打断的），
            // 之后 CLI 真的又开了新的一轮的话，那一行和它的停止按钮留着。
            tracing::warn!(
                "[ACP] goal clear: the goal did not report ending in time, closing only \
                 the turn rows the clear stopped connection={conn_id}"
            );
            let open = crate::acp::session_schedules::open_autonomous_turn_ids(&s);
            crate::acp::session_schedules::close_turn_rows(
                open.into_iter()
                    .filter(|id| mark.stopped_turn_ids.contains(id))
                    .collect(),
            )
        };
        (s.conversation_id, closes)
    };
    for close in closes {
        emit_with_state(&state, &emitter, close).await;
    }
    let Some(cid) = cid else {
        return;
    };
    match conversation_service::update_status_if(
        &db,
        cid,
        ConversationStatus::Cancelled,
        ConversationStatus::PendingReview,
    )
    .await
    {
        Ok(true) => {
            emit_with_state(
                &state,
                &emitter,
                AcpEvent::ConversationStatusChanged {
                    conversation_id: cid,
                    status: ConversationStatus::PendingReview,
                },
            )
            .await;
        }
        Ok(false) => {}
        Err(e) => {
            tracing::warn!(
                "[ACP] goal clear: failed to mark conversation {cid} as a normal turn end \
                 connection={conn_id}: {e}"
            );
        }
    }
}

/// What one pass of [`kill_tree_pass`] established about the target itself.
#[derive(Debug, PartialEq, Eq)]
enum KillPass {
    /// The OS says there is no such process — the only report that positively
    /// means "not running".
    AlreadyGone,
    /// The signal was delivered to the target.
    Signalled,
    /// Neither could be established.
    Failed,
}

/// One signal pass over the process tree rooted at `pid`, reporting what
/// happened to the target itself (its descendants are killed either way).
///
/// `signal` is a `kill_tree` signal name; Windows ignores it and terminates
/// unconditionally. Blocking — call from `spawn_blocking`.
fn kill_tree_pass(pid: u32, signal: &str) -> KillPass {
    let config = kill_tree::Config {
        signal: signal.to_string(),
        ..Default::default()
    };
    match crate::process_tree::blocking::kill_tree_with_config(pid, &config) {
        Ok(outputs) => outputs
            .iter()
            .find_map(|o| match o {
                kill_tree::Output::MaybeAlreadyTerminated { process_id, .. }
                    if *process_id == pid =>
                {
                    Some(KillPass::AlreadyGone)
                }
                kill_tree::Output::Killed { process_id, .. } if *process_id == pid => {
                    Some(KillPass::Signalled)
                }
                _ => None,
            })
            .unwrap_or(KillPass::Failed),
        Err(e) => {
            tracing::debug!("[ACP] kill_tree pid={pid} signal={signal}: {e}");
            KillPass::Failed
        }
    }
}

/// Wait for `on_exit` to zero a connection's pid cell. `true` if it did within
/// roughly `budget` — the check follows the sleep, so the transition it sees
/// can be up to one poll late. Costs nothing per poll: no signal, no
/// process-table walk.
fn wait_for_reap(cell: &std::sync::atomic::AtomicU32, budget: Duration) -> bool {
    let started = std::time::Instant::now();
    while started.elapsed() < budget {
        std::thread::sleep(CONFIRM_GONE_POLL);
        if cell.load(std::sync::atomic::Ordering::SeqCst) == 0 {
            return true;
        }
    }
    false
}

/// Kill the process tree behind a connection's live pid cell and wait for the
/// target to stop running. Two signals at most: `SIGTERM`, then `SIGKILL` if
/// that was not enough.
///
/// `kill_tree` returns as soon as the signal is delivered, and its default
/// `SIGTERM` is both catchable and ignorable, so "the call returned" is not
/// "the agent is finished". That does not matter at quit — the OS cleans up
/// whatever is left — but it does for a caller that is about to touch state the
/// agent also writes (see [`ConnectionManager::disconnect_by_agent_type`]). So:
/// signal, give it the grace it deserves, then escalate.
///
/// Between the signals it waits on the pid CELL rather than re-signalling.
/// A second `SIGTERM` buys nothing — the first was delivered — while each extra
/// pass re-walks the whole process table and re-aims at a pid NUMBER that, once
/// the target exits, the OS is free to hand to something else.
///
/// The pid is loaded from the cell HERE, at the last possible moment, for the
/// reasons [`ConnectionManager::disconnect_all`] spells out. A cell reading
/// zero needs nothing: `on_exit` only zeroes it on a real reap, and a child
/// that never spawned has nothing to kill.
///
/// What `true` means, exactly, weakest case first:
/// - `SIGKILL` was delivered and [`SIGKILL_SETTLE`] passed without the reap
///   landing. `SIGKILL` cannot be caught, ignored or blocked, so the process
///   cannot run userspace code again; it is either unreaped, or stuck in an
///   uninterruptible syscall and will die on the way out of it. An in-flight
///   write already issued to the kernel may still complete.
/// - Or the reap landed, or the OS reported no such process. Then it is gone
///   outright.
///
/// `false` means the ESCALATION did not land: the `SIGKILL` pass came back with
/// neither a delivery nor a no-such-process. An earlier `SIGTERM` may well have
/// been delivered — see the call site for what is done about it.
///
/// One hazard survives all of this, and cannot be closed from here: between the
/// target exiting and its cell being zeroed, the pid NUMBER may be recycled, and
/// the escalation would then signal whatever now holds it. It is the same
/// exposure `disconnect_all` accepts — narrowed here to a single signal, where
/// re-probing in the wait loop would have spent one per poll — and closing it
/// properly needs a handle rather than a number: a pidfd, a process group, a job
/// object, all of them decided at spawn time.
///
/// Note the asymmetry: "the pid is out of the process table" is deliberately
/// NOT the bar, because it is not waitable. A child that has already exited but
/// has not been reaped yet answers signals exactly like a live one, so a
/// wait-for-the-pid-to-vanish loop would burn its whole window on a process
/// that died instantly.
///
/// Scope: this tracks the ROOT. Each pass re-walks and signals the whole tree,
/// and on Unix also the agent's process group (`spawn_process` makes every
/// agent a group leader), so a descendant already reparented out of the tree
/// still gets both signals. A descendant that left the group (`setsid`) and
/// the tree is found on Linux by the run marker `spawn_process` put in the
/// agent's environment (`RunMarker`), by the agent's own cgroup when codeg's
/// cgroup is writable (`agent_cgroup`), or — when it cleared its environment —
/// by the snapshot of the agent's tree taken before the first signal (the agent
/// is a child subreaper, so orphaned commands stay in that tree while it lives);
/// on macOS by the run marker alone; elsewhere it is left to the OS, and so
/// is everything outside the tree on Windows, which would need a job object.
///
/// Blocking — call from `spawn_blocking`.
fn kill_tree_and_wait(cell: &std::sync::atomic::AtomicU32) -> bool {
    let pid = cell.load(std::sync::atomic::Ordering::SeqCst);
    if pid == 0 {
        return true;
    }
    // 组长还没收尸（cell 非 0），组号就不会是别人的。
    // 标记也趁现在取：`ChildGuard` 收尾时会把它从表里摘掉。顺便记下智能体
    // 现在的整棵进程树：它是收养人，`env -i` 清掉了标记的命令也在树里，
    // 它一死这些命令就被过继给 1 号进程、树里找不到了。
    let marker = RunMarker::for_pid(pid).map(|marker| marker.with_descendants_of(pid));
    signal_process_group(pid, ProcessGroupSignal::Terminate);
    if kill_tree_pass(pid, "SIGTERM") == KillPass::AlreadyGone
        || wait_for_reap(cell, ESCALATE_TO_SIGKILL_AFTER)
    {
        // 智能体自己走了，组里不理 SIGTERM 的命令还得在这里补 SIGKILL：
        // 程序退出时运行时一关，`ChildGuard` 挂在上面的那次 SIGKILL 就没了。
        finish_process_group_blocking(pid, ESCALATE_TO_SIGKILL_AFTER);
        // 离开了进程组、又不在进程树里的命令，按标记找出来收掉。
        if let Some(marker) = marker {
            marker.finish_blocking(ESCALATE_TO_SIGKILL_AFTER);
        }
        return true;
    }

    signal_process_group(pid, ProcessGroupSignal::Kill);
    let pass = kill_tree_pass(pid, "SIGKILL");
    // 按标记只打带标记的进程，pid 号被别人占去了也照样安全。
    if let Some(marker) = marker {
        marker.finish_blocking(std::time::Duration::ZERO);
    }
    if pass == KillPass::Failed {
        // Neither gone nor reachable: someone else owns that pid now (recycled
        // onto another user's process, say), so it is not ours to wait for.
        // Reported, not acted on — retrying would not change the answer.
        tracing::warn!("[ACP] pid={pid} could not be signalled or confirmed gone");
        return false;
    }
    wait_for_reap(cell, SIGKILL_SETTLE);
    true
}

/// True for ids in the parsers' turn-id namespace (`turn-<digits>`), which every
/// parser assigns via `format!("turn-{}", n)`. A broadcast `message_id` must
/// never land here: it would collide with a persisted transcript turn id and let
/// id-keyed cross-client dedup suppress or hide a prompt. Used to reject an
/// untrusted client-supplied `message_id` of that shape.
fn is_reserved_turn_id(id: &str) -> bool {
    matches!(id.strip_prefix("turn-"), Some(rest)
        if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
}

/// Build the bounded preview string for a `user_prompt_sent` notification from
/// the `Text` blocks of a user prompt. Joins the (trimmed, non-empty) text
/// blocks with a space and caps the kept text at `USER_PROMPT_PREVIEW_MAX_CHARS`
/// chars (a `...` marker is appended past the cap). Returns `None` when the
/// prompt carries no text (e.g. image-only) — the notification fires for text
/// messages only.
fn user_prompt_text_preview(blocks: &[PromptInputBlock]) -> Option<String> {
    let joined = blocks
        .iter()
        .filter_map(|b| match b {
            PromptInputBlock::Text { text } => {
                let t = text.trim();
                (!t.is_empty()).then_some(t)
            }
            _ => None,
        })
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed = joined.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(crate::parsers::truncate_str(
            trimmed,
            USER_PROMPT_PREVIEW_MAX_CHARS,
        ))
    }
}

/// Seed title for a freshly-created delegation child row, derived from the
/// delegating prompt's text blocks (the sub-agent's task). Uses the parser's own
/// `title_from_user_text` (folds reference links, caps at 100 chars) so the value
/// matches what `refresh_auto_title` would later compute from that same first
/// turn — the conditional UPDATE then sees no change and doesn't churn. Kept
/// unlocked by the caller so an AI-generated title can still replace it later.
///
/// A prompt with no prose at all — one dropped-in file and nothing else — is
/// named after what it carries instead. That row would otherwise read
/// "Untitled" forever: for an agent with no store parser, ACP has no title
/// channel and the history parse honestly reports no title. This value only
/// ever reaches `seed_auto_title_if_empty` / a fresh row's `title`, never
/// `refresh_auto_title`, so it cannot displace a name the agent published.
fn delegation_child_title_seed(blocks: &[PromptInputBlock]) -> Option<String> {
    let joined = blocks
        .iter()
        .filter_map(|b| match b {
            PromptInputBlock::Text { text } => {
                let t = text.trim();
                (!t.is_empty()).then_some(t)
            }
            _ => None,
        })
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed = joined.trim();
    if !trimmed.is_empty() {
        return Some(crate::parsers::title_from_user_text(trimmed));
    }
    crate::acp::types::attachment_names_from_prompt(blocks)
        .map(|names| crate::parsers::title_from_user_text(&names))
}

/// Composite key identifying a logical agent session for spawn-time dedup.
/// Two `acp_connect` calls with the same triple race for the same `Mutex`,
/// so the second one observes the first's freshly-spawned connection in
/// `find_connection_for_reuse` instead of starting a duplicate process.
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
struct SpawnDedupKey {
    agent_type: AgentType,
    working_dir: Option<PathBuf>,
    session_id: String,
}

/// Default upper bound on how long `spawn_agent` will hold the per-session
/// dedup lock waiting for `SessionStarted`. Picked to comfortably cover
/// cold-start agents (claude-code/codex warm: <2s; npx-fetched cold: 10–30s)
/// without deadlocking the next concurrent acp_connect when an agent is
/// genuinely broken.
pub(crate) const SPAWN_HANDSHAKE_TIMEOUT_SECS: u64 = 60;

/// #1993：用户亲自发的话最多记这么多个字符。
pub(crate) const DIRECT_USER_EXCERPT_CHARS: usize = 200;

/// #1993：一段发进会话的文字算不算用户亲自说的：去掉开头空白后，不以
/// 「〔来自调度员〕」或「〔巡检〕」开头就算。算的话给出要记的前
/// [`DIRECT_USER_EXCERPT_CHARS`] 个字符（按字符截），不算是 `None`。
/// 用户自己手打这两个前缀的会被当成不是亲自说的，可以接受（#1993 已定的决定 4）。
pub(crate) fn direct_user_excerpt_of_text(text: &str) -> Option<String> {
    let text = text.trim_start();
    if text.starts_with(crate::commands::dispatch_tools::FROM_DISPATCHER)
        || text.starts_with(crate::commands::dispatch_watch::WATCH_MARK)
    {
        return None;
    }
    Some(
        text.trim_end()
            .chars()
            .take(DIRECT_USER_EXCERPT_CHARS)
            .collect(),
    )
}

/// #1993：一个 prompt 看第一个文字块（附件、引用排在前面也没关系）；一个文字块
/// 都没有（只发了图）也算用户亲自发的，记成空文字。
pub(crate) fn direct_user_excerpt(blocks: &[PromptInputBlock]) -> Option<String> {
    let first_text = blocks.iter().find_map(|b| match b {
        PromptInputBlock::Text { text } => Some(text.as_str()),
        _ => None,
    });
    direct_user_excerpt_of_text(first_text.unwrap_or(""))
}

/// #1993：插话送进去以后记下用户亲自发的话（时间取现在）。`None` 什么都不做。
async fn record_direct_user(
    state: &Arc<tokio::sync::RwLock<crate::acp::session_state::SessionState>>,
    direct_user: Option<String>,
) {
    if let Some(excerpt) = direct_user {
        let mut s = state.write().await;
        s.last_direct_user_at = Some(chrono::Utc::now());
        s.last_direct_user_excerpt = Some(excerpt);
    }
}

/// Whether the turn a steer was admitted against is no longer the turn now in
/// flight — the guard `submit_feedback_native` applies across attachment
/// hydration, the one await between admission and the enqueue.
///
/// Both halves are needed. `turn_in_flight` alone cannot see "turn N ended and
/// N+1 started while we hydrated" — it reads true both times.
/// `SessionState.turns_completed` closes exactly that: it moves only on
/// `TurnComplete`, so it is stable for a turn's whole life and differs across
/// turns, whatever the new turn did to the flag. It is also independent of
/// whether the turn ever published a user message, which
/// `pending_user_message_started_at` is not (`user_message` is `None` for
/// delegation children and unbound conversations, so those turns would have
/// carried no identity at all).
fn steered_turn_changed(
    admitted_turns_completed: u64,
    now_in_flight: bool,
    now_turns_completed: u64,
) -> bool {
    !now_in_flight || now_turns_completed != admitted_turns_completed
}

/// Read the spawn-handshake timeout from `CODEG_ACP_SPAWN_HANDSHAKE_TIMEOUT_SECS`,
/// falling back to `SPAWN_HANDSHAKE_TIMEOUT_SECS`. Returns the configured
/// `Duration`. Tests can construct the manager with a custom value via
/// `with_spawn_handshake_timeout` instead of mutating env.
fn spawn_handshake_timeout_from_env() -> Duration {
    let secs = std::env::var("CODEG_ACP_SPAWN_HANDSHAKE_TIMEOUT_SECS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(SPAWN_HANDSHAKE_TIMEOUT_SECS);
    Duration::from_secs(secs)
}

/// Outcome of the `spawn_agent` dedup wait. Logged so production can audit
/// how often the timeout fires vs. the agent handshake completes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HandshakeWaitOutcome {
    /// `SessionStarted` applied; `external_id` is now set on the state.
    Ready,
    /// Sender was dropped before SessionStarted fired (typically the
    /// connection died during init — `run_connection` returned Err).
    Aborted,
    /// Timeout elapsed before either of the above. Releases the dedup lock
    /// so the next caller can proceed; the slow agent is no worse off.
    TimedOut,
}

impl HandshakeWaitOutcome {
    fn as_str(self) -> &'static str {
        match self {
            HandshakeWaitOutcome::Ready => "ready",
            HandshakeWaitOutcome::Aborted => "aborted",
            HandshakeWaitOutcome::TimedOut => "timeout",
        }
    }
}

/// Wait for the spawn-time `SessionStarted` signal, bounded by `timeout`.
/// Extracted so the outcome enum can be unit-tested without spawning a
/// real agent process.
async fn wait_for_session_started(
    rx: tokio::sync::oneshot::Receiver<()>,
    timeout: Duration,
) -> (HandshakeWaitOutcome, Duration) {
    let start = std::time::Instant::now();
    let outcome = match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(())) => HandshakeWaitOutcome::Ready,
        Ok(Err(_)) => HandshakeWaitOutcome::Aborted,
        Err(_) => HandshakeWaitOutcome::TimedOut,
    };
    (outcome, start.elapsed())
}

/// A connection that has left the map while its process may still be running.
struct DrainingChild {
    agent: AgentType,
    /// The connection's live pid cell. `on_spawn` publishes the pid and
    /// `on_exit` zeroes it on a real reap.
    pid: Arc<std::sync::atomic::AtomicU32>,
    parked_at: std::time::Instant,
}

type DrainingChildren = Vec<DrainingChild>;

/// How long a child whose pid reads zero is still treated as possibly running.
///
/// Zero is ambiguous: it means "reaped" AND "not spawned yet". A connection
/// torn down mid-spawn can publish a live pid moments later, so dropping it
/// immediately would hide a real writer. The grace resolves the ambiguity in
/// the safe direction — a false positive only downgrades a restore to the side
/// location, while a false negative unlinks a file an agent is writing.
const DRAIN_GRACE: std::time::Duration = std::time::Duration::from_secs(30);

/// Drop entries that are provably finished: pid back to zero and long enough
/// ago that it cannot be a spawn still in flight.
fn prune_reaped(draining: &mut DrainingChildren) {
    draining.retain(|c| {
        c.pid.load(std::sync::atomic::Ordering::SeqCst) != 0
            || c.parked_at.elapsed() < DRAIN_GRACE
    });
}

/// [`ConnectionManager::wait_first_turn`] 的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FirstTurn {
    /// 消息交给了智能体，这一轮开跑了（或者已经跑完）。
    Started,
    /// 连接在拿到会话之前就结束了，消息没送到；带着连接最后报的错（有的话）。
    NotStarted(Option<String>),
    /// 等到上限还没开跑、连接也还在：消息还排在通道里，没有丢。
    TimedOut,
}

/// 等第一轮开跑的上限：握手（Initialize 最多 60 秒）加建会话。
pub const FIRST_TURN_TIMEOUT: Duration = Duration::from_secs(120);

pub struct ConnectionManager {
    pub(crate) connections: Arc<Mutex<HashMap<String, AgentConnection>>>,
    /// Connections whose teardown was requested but whose child process has
    /// not been reaped yet.
    ///
    /// `disconnect` drops the map entry immediately and only then signals the
    /// child, so without this an agent that is still exiting — and still able
    /// to append to its transcript — is invisible to the backup restore gate,
    /// which would then unlink files it is still writing.
    ///
    /// Each entry holds the connection's live `child_pid` cell. `on_exit`
    /// zeroes it on a REAL reap; a connection that merely ended keeps its pid,
    /// because `ChildGuard::drop` signals the tree without waiting. So
    /// "non-zero" is exactly the codebase's existing definition of "this
    /// process may still be running", the same one the shutdown backstop
    /// relies on. Pruned on every push and every read, so it stays small.
    draining: Arc<Mutex<DrainingChildren>>,
    /// Read-held for the whole of `spawn_agent`, write-held while a backup
    /// restore writes transcripts back to the agents' own directories.
    ///
    /// Enumerating live connections and then writing is a check-then-use with
    /// a gap wide enough to drive through: staging a large archive takes
    /// minutes, and automations, the work-task engine and MCP delegation all
    /// start connections without a user clicking anything. Taking the write
    /// lock BEFORE enumerating closes it — no connection can appear between
    /// the count and the writes.
    external_restore_lock: Arc<tokio::sync::RwLock<()>>,
    /// Per-(agent, working_dir, session_id) async mutex. Held across the
    /// dedup-lookup + spawn + SessionStarted-wait critical section so two
    /// concurrent `spawn_agent` calls for the same logical session can't
    /// both miss dedup during the handshake window. Entries persist for
    /// process lifetime — bounded by the number of distinct sessions ever
    /// connected.
    /// 锁里记着最近一次在这把锁下启动的连接 ID（dodoer #2463）：握手等待超时后
    /// 连接还在加载、`external_id` 还空着，下一个同样的请求靠它认出来复用，
    /// 见 `resume_dedup.rs`。
    spawn_locks: Arc<Mutex<HashMap<SpawnDedupKey, SpawnDedupLock>>>,
    /// Bound on how long `spawn_agent` waits for the agent's handshake
    /// before releasing the dedup lock. Configurable per-instance for
    /// tests; in production initialized from env via
    /// `spawn_handshake_timeout_from_env`.
    spawn_handshake_timeout: Duration,
    /// Shared General Settings shell used by ACP terminal fallbacks. Cloned
    /// into each connection runtime so a setting update applies to existing
    /// model sessions as well as newly spawned ones.
    terminal_shell_config: TerminalShellRuntimeConfig,
    /// Delegation broker + token registry + UDS path installed during app
    /// bootstrap (`install_delegation`). When present, `spawn_agent` propagates
    /// the injection to `spawn_agent_connection`, which makes
    /// `codeg-mcp` appear in the agent's MCP server list during ACP
    /// init. `Arc<OnceLock>` so the inner `Self` cloned from `clone_ref` sees
    /// the install too — the lock is set once at startup and never mutated.
    delegation_injection: Arc<std::sync::OnceLock<crate::acp::connection::DelegationInjection>>,
    /// Chat-channel manager installed during bootstrap so live title writes
    /// can sync Telegram topic names without threading the manager through
    /// every `send_prompt_linked` caller. Optional in tests.
    chat_channel: Arc<std::sync::OnceLock<crate::chat_channel::manager::ChatChannelManager>>,
    /// Per-agent-type serialization for `probe_agent_options`. Without
    /// this, rapid agent-tab clicks in the settings UI would fan out one
    /// real CLI process per click — each one running up to 60s. The
    /// mutex bounds concurrent probes for the same agent_type to one;
    /// different agent_types remain parallel.
    probe_locks: Arc<Mutex<HashMap<AgentType, Arc<tokio::sync::Mutex<()>>>>>,
    /// In-flight `ask_user_question` calls awaiting the user's answer, keyed by
    /// the globally-unique `question_id`. The listener parks on the receiver;
    /// the answer / cancel path resolves (and removes) the matching sender.
    /// Shared across `clone_ref` clones so the listener-facing
    /// `register_question` and the command-facing `answer_question` touch the
    /// same map. Size tracks live concurrency (the agent is blocked per ask) —
    /// no cap, no cumulative growth; entries are removed on answer / cancel /
    /// connection teardown.
    pending_questions: Arc<Mutex<HashMap<String, PendingQuestionEntry>>>,
    /// Held across a question's registration AND its publication. A newer
    /// question may withdraw a yielding one (codex's async question), so two
    /// registrations on one connection can overlap; without this, the older
    /// one's `QuestionRequest` could be published after the newer one's and
    /// overwrite its card, and its drained-entry compensation would then clear
    /// the card altogether, leaving the newer question waiting unseen.
    question_registration: Arc<Mutex<()>>,
    /// In-flight Grok `exit_plan_mode` approvals awaiting the user's decision,
    /// keyed by the globally-unique `approval_id`. The connection's ext handler
    /// parks on the receiver; the answer / cancel path resolves (and removes) the
    /// matching sender. Shared across `clone_ref` clones so the connection-facing
    /// `register_plan_approval` and the command-facing `answer_plan_approval`
    /// touch the same map. At most one per connection (the agent is blocked in
    /// its `exit_plan_mode` call) — no cap, no cumulative growth.
    pending_plan_approvals: Arc<Mutex<HashMap<String, PendingPlanApprovalEntry>>>,
    /// Conversations a user moved to another folder during this process's
    /// life (root and the delegation children that moved with it).
    ///
    /// Membership only. The fences that consult it — prompt admission in
    /// `send_prompt_linked_full` and live-connection discovery — read the
    /// row's CURRENT folder from the database and compare it with the
    /// connection's launch directory, so a second move, or a move into a
    /// worktree that is later removed and re-parented, is judged by where the
    /// row is now, never by where some earlier move put it. Conversations that
    /// were never moved are not in here, so nothing about them changes: a
    /// to-do task's retry still resumes its session wherever the task put it.
    /// Bounded by the number of conversations moved in one process lifetime.
    relocated: Arc<std::sync::Mutex<std::collections::HashSet<i32>>>,
    /// 交接期间新发来的消息排着等（#1982，见 `prompt_gate`）。`clone_ref` 共用同一个。
    prompt_gate: crate::acp::prompt_gate::PromptGate,
    /// #2101：按会话串行的重启锁（[`ConnectionManager::restart_agent`]）。
    /// 键见 [`restart_lock_key`]；和 `spawn_locks` 一样只增不删，条数以
    /// 本进程里重启过的会话数为限。
    restart_locks: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
    /// #2101：重启过的旧连接 id → 替它的新连接 id。晚到的、还拿着旧 id 的
    /// 重启请求靠它直接拿到新连接，不再起第二个进程。每次记新的时，把新连接
    /// 已经不在的条目删掉。
    restarted_to: Arc<std::sync::Mutex<HashMap<String, String>>>,
    /// #3536：握手里盯着的新连接 → 盯的结果（`None` 还在盯，`Some(true)` 因为
    /// 进程数用满腾出了一个空闲连接）。排队区靠它知道后端腾过地方，自己不再腾。
    failed_starts: FailedStarts,
}

/// 见 [`ConnectionManager::failed_starts`]：记下的时间用来清掉没人来取的旧条目。
type FailedStarts = Arc<
    std::sync::Mutex<
        HashMap<
            String,
            (
                std::time::Instant,
                tokio::sync::watch::Receiver<Option<bool>>,
            ),
        >,
    >,
>;

/// #3536：腾过地方、没人来取的记录留多久。
const FAILED_START_KEEP: Duration = Duration::from_secs(600);

/// A parked `ask_user_question` awaiting its answer. The `sender` resolves the
/// blocked listener round-trip; `questions` is retained so `answer_question` can
/// build the self-describing outcome without a `SessionState` read (race-free).
/// A test-only stop between a question's registration and its publication,
/// per connection, so a test can line up the interleaving that
/// `ConnectionManager::question_registration` rules out.
#[cfg(test)]
pub(crate) mod question_registration_test_gate {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex, OnceLock};
    use tokio::sync::Notify;

    struct Gate {
        reached: Arc<Notify>,
        resume: Arc<Notify>,
    }

    fn gates() -> &'static Mutex<HashMap<String, Gate>> {
        static GATES: OnceLock<Mutex<HashMap<String, Gate>>> = OnceLock::new();
        GATES.get_or_init(Default::default)
    }

    /// Stop the next registration on `conn` before it publishes. Returns
    /// (reached, resume): wait on the first, notify the second to let it go.
    pub(crate) fn install(conn: &str) -> (Arc<Notify>, Arc<Notify>) {
        let reached = Arc::new(Notify::new());
        let resume = Arc::new(Notify::new());
        gates().lock().unwrap().insert(
            conn.to_string(),
            Gate {
                reached: reached.clone(),
                resume: resume.clone(),
            },
        );
        (reached, resume)
    }

    pub(crate) async fn pause(conn: &str) {
        let gate = gates().lock().unwrap().remove(conn);
        if let Some(gate) = gate {
            gate.reached.notify_one();
            gate.resume.notified().await;
        }
    }
}

struct PendingQuestionEntry {
    parent_connection_id: String,
    questions: Vec<QuestionSpec>,
    sender: tokio::sync::oneshot::Sender<QuestionOutcome>,
    /// Withdrawn when the connection asks another question (see
    /// `SessionQuestionAccess::register_yielding_question`).
    yields_to_newer: bool,
}

/// A parked Grok `exit_plan_mode` approval awaiting the user's decision. The
/// `sender` resolves the blocked ext-request round-trip in the connection's
/// handler. `parent_connection_id` routes the resolved event + answer.
struct PendingPlanApprovalEntry {
    parent_connection_id: String,
    sender: tokio::sync::oneshot::Sender<PlanApprovalAnswer>,
}

/// Why ending a connection right now would kill work the user started.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectionBusy {
    /// A turn is in flight.
    Turn,
    /// The agent is waiting on a permission answer.
    PendingPermission,
    /// Launched-but-unresolved background work (async sub-agent, background
    /// shell) — it runs inside the agent CLI and dies with it.
    BackgroundWork,
    /// Claude Code's Remote Control: the session was handed to claude.ai/code
    /// or a phone.
    RemoteControl,
    /// A codeg delegation whose child is still running; ending the parent
    /// cancels it.
    DelegatedChild,
    /// A goal loop is open and driving work the agent starts on its own.
    Goal,
    /// A schedule the session set for itself (a cron job, a `/loop` wakeup)
    /// that will still fire; ending the connection ends the agent and the
    /// schedule with it (`session_schedules::holds_connection`).
    Scheduled,
}

/// The work a connection is carrying that its teardown would kill — the
/// conditions the idle sweep honours on a `Connected` connection, shared with
/// "move conversation", which must not pull a working agent out of its folder
/// either. `child_live` answers whether a delegated child connection is still
/// in the connection map: an entry whose terminal frame never arrived must not
/// pin the parent forever.
pub(crate) fn teardown_blocker(
    state: &crate::acp::session_state::SessionState,
    now: chrono::DateTime<chrono::Utc>,
    child_live: impl Fn(&str) -> bool,
) -> Option<ConnectionBusy> {
    if state.pending_permission.is_some() {
        return Some(ConnectionBusy::PendingPermission);
    }
    if state.has_active_background_work(now) {
        return Some(ConnectionBusy::BackgroundWork);
    }
    // Claude Code's Remote Control runs in the agent CLI: the user handed the
    // session to claude.ai/code or a phone, and disconnecting would end it
    // there. It stays until they turn it off or close the connection
    // themselves.
    if state.remote_control.is_some() {
        return Some(ConnectionBusy::RemoteControl);
    }
    // A codeg delegation still running. It outlives the turn that started it,
    // so its parent is idle by design while the child works, and ending the
    // parent cancels every child it has in flight (`cancel_by_parent`). Every
    // delegation is counted, not just the ones bound to a card
    // (`active_delegations`).
    if state
        .delegated_children
        .iter()
        .any(|child| child_live(child))
    {
        return Some(ConnectionBusy::DelegatedChild);
    }
    // A schedule the session set for itself. It says nothing until it fires,
    // so unlike background work it has no progress window: it holds until it
    // is deleted, a one-shot has fired, or the user stops holding it.
    if crate::acp::session_schedules::holds_connection(state, now) {
        return Some(ConnectionBusy::Scheduled);
    }
    // 目标在跑：后续几轮是智能体自己发起的，codeg 这边一直是「已连接」，空闲
    // 回收会当它闲着。暂停、完成、清除都会让 `goal_active` 变回假；完全没有
    // 动静超过后台任务的保活上限时也不再拦（`goal_holds_connection`），卡住的
    // 目标不能让进程永远留着。
    if state.goal_holds_connection(now) {
        return Some(ConnectionBusy::Goal);
    }
    None
}

/// Whether a connection launched in `launch` is running in `current` (a folder
/// path from the database). Compared as the parsers compare paths first, then
/// — only if that says no — with both sides canonicalized, so a symlinked or
/// differently-spelled path to the same directory still matches. A connection
/// with no launch directory never matches.
pub(crate) fn launch_dir_matches(launch: Option<&std::path::Path>, current: &str) -> bool {
    let Some(launch) = launch else {
        return false;
    };
    if crate::parsers::path_eq_for_matching(&launch.to_string_lossy(), current) {
        return true;
    }
    match (
        std::fs::canonicalize(launch),
        std::fs::canonicalize(current),
    ) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// A conversation "move to project" is about to relocate: what identifies the
/// connections working on it.
#[derive(Debug, Clone)]
pub struct RelocatingConversation {
    pub id: i32,
    pub agent_type: AgentType,
    pub external_id: Option<String>,
}

/// The prompt locks of every connection working on a set of conversations,
/// held — in connection-id order — while they are checked for work in flight,
/// the rows are moved, and the idle connections are ended. No prompt can be
/// admitted on any of them meanwhile. Dropping it releases the locks.
pub struct ConversationConnectionsLock {
    connection_ids: Vec<String>,
    _guards: Vec<tokio::sync::OwnedMutexGuard<()>>,
}

impl ConversationConnectionsLock {
    pub fn connection_ids(&self) -> &[String] {
        &self.connection_ids
    }
}

/// [`ConnectionManager::handoff_candidates`] 的一项。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HandoffCandidate {
    pub id: String,
    pub conversation_id: Option<i32>,
    /// 在跑回合（含等人回答的权限请求、提问、计划审批）。
    pub running: bool,
    /// agent 的临时目录名。
    pub scratch_dir: Option<String>,
}

/// #2101：重启完成后向所有客户端广播的频道，载荷是 [`ConnectionRestartedEvent`]。
pub const CONNECTION_RESTARTED_EVENT: &str = "acp://connection-restarted";

/// #2101：要重启哪个会话（[`ConnectionManager::restart_agent`]）。
#[derive(Debug, Clone)]
pub struct RestartTarget {
    pub agent_type: AgentType,
    pub working_dir: Option<String>,
    pub session_id: Option<String>,
    /// 发请求的窗口看到的连接 id；不再是当前连接时不重启。
    pub expected_connection_id: Option<String>,
    /// 发起重启的窗口自己编的 id，原样放进 [`ConnectionRestartedEvent`]，
    /// 让发起的窗口认出是自己。
    pub restart_id: Option<String>,
}

/// #2101：重启的结果。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestartOutcome {
    /// 这个会话现在的连接。
    pub connection_id: String,
    /// 请求带来的旧连接 id。
    pub previous_connection_id: Option<String>,
    /// 这次请求真的断开旧进程、起了新进程；`false` 是别的窗口已经重启过，
    /// 直接给了当前连接。
    pub restarted: bool,
}

/// #2101：[`CONNECTION_RESTARTED_EVENT`] 的载荷。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionRestartedEvent {
    pub old_connection_id: String,
    pub new_connection_id: String,
    pub conversation_id: Option<i32>,
    pub restart_id: Option<String>,
}

/// #2101：重启锁的键。有会话 id 时按（智能体、目录、会话 id），和起进程的去重
/// 是同一个会话；没有时只能按请求带来的连接 id。
fn restart_lock_key(target: &RestartTarget) -> String {
    match target.session_id.as_deref().filter(|s| !s.is_empty()) {
        Some(sid) => format!(
            "session|{:?}|{}|{}",
            target.agent_type,
            target.working_dir.as_deref().unwrap_or(""),
            sid
        ),
        None => format!(
            "connection|{}",
            target.expected_connection_id.as_deref().unwrap_or("")
        ),
    }
}

/// 一个会话的启动去重锁，里面记着最近一次在它下面启动的连接 ID。
type SpawnDedupLock = Arc<Mutex<Option<String>>>;

/// What [`ConnectionManager::spawn_agent_with_outcome`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpawnOutcome {
    pub connection_id: String,
    /// The connection already existed and was handed back by the dedup.
    pub reused: bool,
}

impl Default for ConnectionManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ConnectionManager {
    pub fn new() -> Self {
        Self {
            connections: Arc::new(Mutex::new(HashMap::new())),
            external_restore_lock: Arc::new(tokio::sync::RwLock::new(())),
            draining: Arc::new(Mutex::new(Vec::new())),
            spawn_locks: Arc::new(Mutex::new(HashMap::new())),
            spawn_handshake_timeout: spawn_handshake_timeout_from_env(),
            terminal_shell_config: TerminalShellRuntimeConfig::new(),
            delegation_injection: Arc::new(std::sync::OnceLock::new()),
            chat_channel: Arc::new(std::sync::OnceLock::new()),
            probe_locks: Arc::new(Mutex::new(HashMap::new())),
            pending_questions: Arc::new(Mutex::new(HashMap::new())),
            question_registration: Arc::new(Mutex::new(())),
            pending_plan_approvals: Arc::new(Mutex::new(HashMap::new())),
            relocated: Arc::new(std::sync::Mutex::new(Default::default())),
            prompt_gate: Default::default(),
            restart_locks: Arc::new(Mutex::new(HashMap::new())),
            restarted_to: Arc::new(std::sync::Mutex::new(HashMap::new())),
            failed_starts: Arc::new(std::sync::Mutex::new(HashMap::new())),
        }
    }

    /// Returns a shallow clone sharing the same underlying connection map.
    pub fn clone_ref(&self) -> Self {
        Self {
            connections: self.connections.clone(),
            external_restore_lock: self.external_restore_lock.clone(),
            draining: self.draining.clone(),
            spawn_locks: self.spawn_locks.clone(),
            spawn_handshake_timeout: self.spawn_handshake_timeout,
            terminal_shell_config: self.terminal_shell_config.clone(),
            delegation_injection: self.delegation_injection.clone(),
            chat_channel: self.chat_channel.clone(),
            probe_locks: self.probe_locks.clone(),
            pending_questions: self.pending_questions.clone(),
            question_registration: self.question_registration.clone(),
            pending_plan_approvals: self.pending_plan_approvals.clone(),
            relocated: self.relocated.clone(),
            prompt_gate: self.prompt_gate.clone(),
            restart_locks: self.restart_locks.clone(),
            restarted_to: self.restarted_to.clone(),
            failed_starts: self.failed_starts.clone(),
        }
    }

    /// Set the delegation injection context exactly once during bootstrap.
    /// Calling twice is a no-op — protects against accidental re-init in
    /// the unlikely event a second `build_delegation_stack` runs.
    pub fn install_delegation(&self, injection: crate::acp::connection::DelegationInjection) {
        let _ = self.delegation_injection.set(injection);
    }

    /// Install the chat-channel manager exactly once during bootstrap so
    /// live title writes can sync bound forum topics. Calling twice is a
    /// no-op. Tests leave this unset and skip the remote sync.
    pub fn install_chat_channel(
        &self,
        manager: crate::chat_channel::manager::ChatChannelManager,
    ) {
        let _ = self.chat_channel.set(manager);
    }

    pub(crate) fn chat_channel(
        &self,
    ) -> Option<crate::chat_channel::manager::ChatChannelManager> {
        self.chat_channel.get().map(|c| c.clone_ref())
    }

    fn delegation_snapshot(&self) -> Option<crate::acp::connection::DelegationInjection> {
        self.delegation_injection.get().cloned()
    }

    /// Returns the shared terminal-shell setting consumed by ACP terminal
    /// runtimes. Keeping the handle shared makes saves apply immediately to
    /// connections that are already running.
    pub fn terminal_shell_config(&self) -> TerminalShellRuntimeConfig {
        self.terminal_shell_config.clone()
    }

    /// Test-only constructor that overrides the spawn-handshake timeout.
    /// Production code should use `new()`.
    #[cfg(test)]
    fn with_spawn_handshake_timeout(timeout: Duration) -> Self {
        Self {
            connections: Arc::new(Mutex::new(HashMap::new())),
            external_restore_lock: Arc::new(tokio::sync::RwLock::new(())),
            draining: Arc::new(Mutex::new(Vec::new())),
            spawn_locks: Arc::new(Mutex::new(HashMap::new())),
            spawn_handshake_timeout: timeout,
            terminal_shell_config: TerminalShellRuntimeConfig::new(),
            delegation_injection: Arc::new(std::sync::OnceLock::new()),
            chat_channel: Arc::new(std::sync::OnceLock::new()),
            probe_locks: Arc::new(Mutex::new(HashMap::new())),
            pending_questions: Arc::new(Mutex::new(HashMap::new())),
            question_registration: Arc::new(Mutex::new(())),
            pending_plan_approvals: Arc::new(Mutex::new(HashMap::new())),
            relocated: Arc::new(std::sync::Mutex::new(Default::default())),
            prompt_gate: Default::default(),
            restart_locks: Arc::new(Mutex::new(HashMap::new())),
            restarted_to: Arc::new(std::sync::Mutex::new(HashMap::new())),
            failed_starts: Arc::new(std::sync::Mutex::new(HashMap::new())),
        }
    }

    /// Insert a synthetic `AgentConnection` for tests that need to exercise
    /// downstream code (attach, event broadcast, conversation linking)
    /// without spawning a real agent process. The returned connection is
    /// marked `Connected` and has a dropped `cmd_tx` receiver, so any
    /// attempt to send a prompt resolves to `ProcessExited` — fine for
    /// tests asserting on event-bus or session-state behavior.
    ///
    /// Gated behind `cfg(test)` (in-crate unit tests) and the `test-utils`
    /// feature (integration tests in `tests/*.rs`); the item is physically
    /// uncompiled in release builds so no production caller can reach it.
    #[cfg(any(test, feature = "test-utils"))]
    pub async fn insert_test_connection(
        &self,
        id: &str,
        agent_type: AgentType,
        working_dir: Option<PathBuf>,
        emitter: EventEmitter,
    ) {
        use crate::acp::session_state::SessionState;
        let (tx, _rx) = tokio::sync::mpsc::channel(1);
        let mut state = SessionState::new(
            id.to_string(),
            agent_type,
            working_dir,
            "test-window".to_string(),
            None,
        );
        state.status = ConnectionStatus::Connected;
        let conn = AgentConnection {
            id: id.to_string(),
            agent_type,
            owner_window_label: "test-window".to_string(),
            cmd_tx: tx,
            handshake: tokio_util::sync::CancellationToken::new(),
            state: Arc::new(tokio::sync::RwLock::new(state)),
            emitter,
            prompt_lock: Arc::new(tokio::sync::Mutex::new(())),
            config_fingerprint: String::new(),
            last_observed_fingerprint: String::new(),
            child_pid: Arc::new(std::sync::atomic::AtomicU32::new(0)),
        };
        let mut map = self.connections.lock().await;
        map.insert(id.to_string(), conn);
    }

    /// As [`insert_test_connection`], but keeps the command receiver ALIVE and
    /// returns it, so `send_prompt` can reach the concurrency gate (a dropped
    /// receiver fails `reserve()` with `ProcessExited` BEFORE the gate check,
    /// making the `TurnInProgress` branch untestable). Hold the returned
    /// receiver for the test's duration; drop it to simulate the process dying.
    ///
    /// Gated identically to [`insert_test_connection`] so it never compiles into
    /// a release build.
    #[cfg(any(test, feature = "test-utils"))]
    pub async fn insert_test_connection_live(
        &self,
        id: &str,
        agent_type: AgentType,
        working_dir: Option<PathBuf>,
        emitter: EventEmitter,
    ) -> tokio::sync::mpsc::Receiver<crate::acp::connection::ConnectionCommand> {
        use crate::acp::session_state::SessionState;
        let (tx, rx) = tokio::sync::mpsc::channel(4);
        let mut state = SessionState::new(
            id.to_string(),
            agent_type,
            working_dir,
            "test-window".to_string(),
            None,
        );
        state.status = ConnectionStatus::Connected;
        let conn = AgentConnection {
            id: id.to_string(),
            agent_type,
            owner_window_label: "test-window".to_string(),
            cmd_tx: tx,
            handshake: tokio_util::sync::CancellationToken::new(),
            state: Arc::new(tokio::sync::RwLock::new(state)),
            emitter,
            prompt_lock: Arc::new(tokio::sync::Mutex::new(())),
            config_fingerprint: String::new(),
            last_observed_fingerprint: String::new(),
            child_pid: Arc::new(std::sync::atomic::AtomicU32::new(0)),
        };
        self.connections.lock().await.insert(id.to_string(), conn);
        rx
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_agent(
        &self,
        agent_type: AgentType,
        working_dir: Option<String>,
        session_id: Option<String>,
        runtime_env: BTreeMap<String, String>,
        owner_window_label: String,
        emitter: EventEmitter,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
    ) -> Result<String, AcpError> {
        self.spawn_agent_with_outcome(
            agent_type,
            working_dir,
            session_id,
            runtime_env,
            owner_window_label,
            emitter,
            preferred_mode_id,
            preferred_config_values,
        )
        .await
        .map(|outcome| outcome.connection_id)
    }

    /// [`Self::spawn_agent`], also saying whether the connection was REUSED:
    /// for a resumed session (`session_id` given), the dedup below hands back a
    /// live connection that already represents it — one a user may be driving
    /// in an open tab — instead of spawning. The answer is the dedup's own,
    /// decided under its lock, so it cannot be fooled by a connection that
    /// appears between a caller's look-up and this call.
    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_agent_with_outcome(
        &self,
        agent_type: AgentType,
        working_dir: Option<String>,
        session_id: Option<String>,
        runtime_env: BTreeMap<String, String>,
        owner_window_label: String,
        emitter: EventEmitter,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
    ) -> Result<SpawnOutcome, AcpError> {
        self.spawn_agent_seeded(
            agent_type,
            working_dir,
            session_id,
            runtime_env,
            owner_window_label,
            emitter,
            preferred_mode_id,
            preferred_config_values,
            None,
        )
        .await
    }

    /// A fresh connection for the root of a `codeg-cli` run, marked as the
    /// run's from the moment it exists — before its agent starts, so the
    /// codeg-mcp it is given knows the run ([`crate::cli_run::RootSeed`]).
    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_cli_root(
        &self,
        agent_type: AgentType,
        working_dir: Option<String>,
        runtime_env: BTreeMap<String, String>,
        owner_window_label: String,
        emitter: EventEmitter,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
        seed: crate::cli_run::RootSeed,
    ) -> Result<String, AcpError> {
        self.spawn_agent_seeded(
            agent_type,
            working_dir,
            None,
            runtime_env,
            owner_window_label,
            emitter,
            preferred_mode_id,
            preferred_config_values,
            Some(seed),
        )
        .await
        .map(|outcome| outcome.connection_id)
    }

    #[allow(clippy::too_many_arguments)]
    async fn spawn_agent_seeded(
        &self,
        agent_type: AgentType,
        working_dir: Option<String>,
        session_id: Option<String>,
        mut runtime_env: BTreeMap<String, String>,
        owner_window_label: String,
        emitter: EventEmitter,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
        cli_root: Option<crate::cli_run::RootSeed>,
    ) -> Result<SpawnOutcome, AcpError> {
        // Held for the whole establishment. A restore writing back to the
        // agents' own directories takes the write side, so it can never see an
        // empty connection list and then have one appear underneath it. Not
        // re-entrant: nothing reachable from here calls `spawn_agent` again.
        let _restore_guard = self.external_restore_lock.read().await;

        // Connection dedup: when resuming an agent session (session_id is
        // Some), look for a live AgentConnection that already represents
        // the same external session in the same working_dir for the same
        // agent_type and is not torn down. If found, reuse it instead of
        // spawning a fresh process — this is what makes a browser refresh
        // mid-turn re-attach to the existing live state rather than orphan it.
        let working_dir_path = working_dir.as_ref().map(PathBuf::from);

        // Acquire a per-(agent, working_dir, session_id) async mutex so two
        // concurrent connects for the same logical session can't both miss
        // dedup during the handshake window. The lookup → spawn → wait-for-
        // SessionStarted critical section runs under this lock; the second
        // waiter, on entry, observes the first call's connection with
        // `state.external_id` already populated and returns its id via
        // `find_connection_for_reuse`. Skipped entirely when `session_id`
        // is None (fresh sessions can't dedup — by design — since the
        // agent assigns the id).
        let session_id_for_log = session_id.clone();
        let mut dedup_lock = if let Some(sid) = session_id.as_deref() {
            let key = SpawnDedupKey {
                agent_type,
                working_dir: working_dir_path.clone(),
                session_id: sid.to_string(),
            };
            let mu = {
                let mut locks = self.spawn_locks.lock().await;
                locks
                    .entry(key)
                    .or_insert_with(|| Arc::new(Mutex::new(None)))
                    .clone()
            };
            Some(mu.lock_owned().await)
        } else {
            None
        };

        // 先按 `external_id` 找；找不到时，锁里记着的那个连接如果还在恢复这个
        // 会话（握手等待超时了、还在加载），也复用它（dodoer #2463）。
        if let Some(existing) = self
            .reusable_connection(
                dedup_lock.as_deref(),
                agent_type,
                working_dir_path.as_ref(),
                session_id.as_deref(),
            )
            .await
        {
            tracing::info!(
                "[ACP] reusing connection id={} for session_id={}",
                existing,
                session_id.as_deref().unwrap_or("")
            );
            return Ok(SpawnOutcome {
                connection_id: existing,
                reused: true,
            });
        }

        // #3536：员工的进程数用满、当场就起不来的（起进程、起线程回 EAGAIN），
        // 腾出一个空闲连接再起一次。只再起一次，换个新编号：旧编号的收尾
        // （把它从表里摘掉）可能还没做完。
        let mut reclaimed = false;
        let (connection_id, session_started_rx) = loop {
            let connection_id = uuid::Uuid::new_v4().to_string();
            tracing::info!(
                "[ACP] spawning connection id={} owner_window={} agent={:?}",
                connection_id,
                owner_window_label,
                agent_type
            );
            // Every connection's processes know which connection they belong to,
            // whoever started it (UI, automation, delegation, CLI), so a nested
            // `codeg-cli` call can be traced back to it. Kept out of the config
            // fingerprint (`is_volatile_fingerprint_key`).
            runtime_env.insert(
                crate::cli_run::CLI_CALLER_ENV.to_string(),
                connection_id.clone(),
            );

            // `spawn_agent_connection` inserts the entry into `self.connections`,
            // installs the SessionStarted dedup signal on the state, registers
            // a cleanup hook, and returns the rx half of the signal. Any spawn
            // failure short-circuits before we touch the rx wait.
            let spawned = spawn_agent_connection(
                connection_id.clone(),
                agent_type,
                working_dir.clone(),
                session_id.clone(),
                runtime_env.clone(),
                owner_window_label.clone(),
                emitter.clone(),
                self.connections.clone(),
                preferred_mode_id.clone(),
                preferred_config_values.clone(),
                self.delegation_snapshot(),
                self.terminal_shell_config.clone(),
                cli_root.clone(),
            )
            .await;
            match spawned {
                Ok(rx) => break (connection_id, rx),
                Err(e) if !reclaimed && crate::acp::error::hit_process_limit(&e.to_string()) => {
                    reclaimed = true;
                    tracing::warn!("[ACP] spawn hit the process limit: {e}");
                    if self.reclaim_oldest_idle(None).await.is_none() {
                        return Err(e);
                    }
                }
                Err(e) => return Err(e),
            }
        };
        // 握手里才起不来的（适配器起智能体回 EAGAIN、智能体 SIGABRT），这时还不知道，
        // 在后台盯着。
        self.reclaim_on_failed_start(&connection_id).await;
        // 记下这次启动的连接：等待超时后它还在加载，下一个请求靠它去重。
        if let Some(started) = dedup_lock.as_mut() {
            **started = Some(connection_id.clone());
        }

        // When dedup is active, hold the lock until the agent's
        // SessionStarted has applied (so external_id is populated for the
        // next waiter), aborted (connection died), or the timeout fires.
        // Logged on every wait so production can audit real-world handshake
        // latencies and tune `CODEG_ACP_SPAWN_HANDSHAKE_TIMEOUT_SECS`.
        if dedup_lock.is_some() {
            let timeout = self.spawn_handshake_timeout;
            let (outcome, elapsed) = wait_for_session_started(session_started_rx, timeout).await;
            tracing::info!(
                "[ACP] dedup_wait connection_id={} session_id={} outcome={} \
                 elapsed_ms={} timeout_ms={}",
                connection_id,
                session_id_for_log.as_deref().unwrap_or(""),
                outcome.as_str(),
                elapsed.as_millis(),
                timeout.as_millis(),
            );
        }
        // session_started_rx (in the no-dedup branch) is dropped here. tx
        // staying inside SessionState gets dropped naturally when the
        // connection terminates, no leak.

        drop(dedup_lock);

        Ok(SpawnOutcome {
            connection_id,
            reused: false,
        })
    }

    /// #3536：新连接在握手里起不来、报的是进程数用满（适配器起智能体回 EAGAIN、
    /// 智能体起不了线程 SIGABRT）时，马上腾出一个空闲连接，页面的自动重试、用户点的
    /// 「重试」再来就有地方了。握手做完了、连接没了、等到握手上限了都不再管。
    /// 这是唯一替起不来的新连接腾地方的地方：排队区不自己腾，用
    /// [`Self::reclaimed_for_failed_start`] 等这里的结果。
    async fn reclaim_on_failed_start(&self, connection_id: &str) {
        let Some(state) = self.get_state(connection_id).await else {
            return;
        };
        let (done_tx, done_rx) = tokio::sync::watch::channel(None);
        {
            let mut starts = self.failed_starts.lock().unwrap_or_else(|e| e.into_inner());
            starts.retain(|_, (at, rx)| rx.borrow().is_none() || at.elapsed() < FAILED_START_KEEP);
            starts.insert(
                connection_id.to_string(),
                (std::time::Instant::now(), done_rx),
            );
        }
        let mgr = self.clone_ref();
        let id = connection_id.to_string();
        let deadline = tokio::time::Instant::now() + self.spawn_handshake_timeout;
        tokio::spawn(async move {
            let reclaimed = mgr.watch_failed_start(&id, &state, deadline).await;
            if !reclaimed {
                // 没腾地方的没人要问，直接删掉；问的人查不到也当作没腾。
                mgr.failed_starts
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&id);
            }
            let _ = done_tx.send(Some(reclaimed));
        });
    }

    /// #3536：`connection_id` 握手失败以后调：后端为它腾出了空闲连接就返回 true
    /// （还在腾的等它腾完，旧进程退干净了才返回）。不是这里起的、没腾的都是 false。
    pub async fn reclaimed_for_failed_start(&self, connection_id: &str) -> bool {
        let rx = self
            .failed_starts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(connection_id)
            .map(|(_, rx)| rx.clone());
        let Some(mut rx) = rx else {
            return false;
        };
        let reclaimed = match rx.wait_for(Option::is_some).await {
            Ok(v) => v.unwrap_or(false),
            Err(_) => false,
        };
        self.failed_starts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(connection_id);
        reclaimed
    }

    /// [`Self::reclaim_on_failed_start`] 在后台跑的那一段：腾出了地方返回 true。
    async fn watch_failed_start(
        &self,
        id: &str,
        state: &Arc<tokio::sync::RwLock<crate::acp::session_state::SessionState>>,
        deadline: tokio::time::Instant,
    ) -> bool {
        loop {
            // 先看表、再读状态：终止的错误在连接从表里摘掉之前就记进状态了。
            let gone = !self.connections.lock().await.contains_key(id);
            let (started, hit) = {
                let s = state.read().await;
                (
                    s.session_started_tx.is_none(),
                    s.last_error.as_ref().is_some_and(|e| {
                        crate::acp::error::hit_process_limit(&e.message)
                            || e.details
                                .as_deref()
                                .is_some_and(crate::acp::error::hit_process_limit)
                    }),
                )
            };
            if hit {
                tracing::warn!("[ACP] connection={id} could not start: process limit reached");
                return self.reclaim_oldest_idle(Some(id)).await.is_some();
            }
            if started || gone || tokio::time::Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(FAILED_START_POLL).await;
        }
    }

    /// #2101：重启一个会话的智能体，按会话串行。
    ///
    /// `target.expected_connection_id` 是发请求的窗口看到的连接。它还是这个会话
    /// 当前的连接，才断开它、起新进程；已经不是了（别的窗口刚重启过，或者别的
    /// 连接已经接上了这个会话），就不重启，直接返回当前连接。所以两个窗口同时点
    /// 重启，只关一次旧进程、只起一个新进程，两个请求拿到同一个新连接 id。
    ///
    /// 起了新进程以后，向所有客户端广播 [`CONNECTION_RESTARTED_EVENT`]（带新旧
    /// 连接 id），别的窗口据此接到新连接上。走全局广播而不是旧连接自己的事件流：
    /// 旧连接已经断了，窗口那边可能已经退订它。
    #[allow(clippy::too_many_arguments)]
    pub async fn restart_agent(
        &self,
        target: RestartTarget,
        runtime_env: BTreeMap<String, String>,
        owner_window_label: String,
        emitter: EventEmitter,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
    ) -> Result<RestartOutcome, AcpError> {
        let spawn_emitter = emitter.clone();
        let agent_type = target.agent_type;
        let working_dir = target.working_dir.clone();
        let session_id = target.session_id.clone();
        self.restart_with(&target, &emitter, move || async move {
            self.spawn_agent_with_outcome(
                agent_type,
                working_dir,
                session_id,
                runtime_env,
                owner_window_label,
                spawn_emitter,
                preferred_mode_id,
                preferred_config_values,
            )
            .await
            .map(|outcome| outcome.connection_id)
        })
        .await
    }

    /// [`Self::restart_agent`] 的主体，起进程的那一步由 `spawn` 给（测试里换成
    /// 不起真进程的假连接）。
    pub(crate) async fn restart_with<F, Fut>(
        &self,
        target: &RestartTarget,
        emitter: &EventEmitter,
        spawn: F,
    ) -> Result<RestartOutcome, AcpError>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<String, AcpError>>,
    {
        let key = restart_lock_key(target);
        let mu = {
            let mut locks = self.restart_locks.lock().await;
            locks
                .entry(key)
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        let _guard = mu.lock().await;

        let expected = target.expected_connection_id.as_deref();

        // 别的请求已经把这个旧连接重启过了：直接给它起的那个新连接。
        if let Some(old) = expected {
            let replaced_by = self
                .restarted_to
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(old)
                .cloned();
            if let Some(new_id) = replaced_by {
                if self.is_live(&new_id).await {
                    return Ok(RestartOutcome {
                        connection_id: new_id,
                        previous_connection_id: Some(old.to_string()),
                        restarted: false,
                    });
                }
            }
        }

        // 这个会话现在的连接：有会话 id 时和起进程的去重找的是同一个；没有时
        // 只能认请求带来的那个 id。
        let current = if target.session_id.as_deref().is_some_and(|s| !s.is_empty()) {
            let wd = target.working_dir.as_ref().map(PathBuf::from);
            self.find_connection_for_reuse(
                target.agent_type,
                wd.as_ref(),
                target.session_id.as_deref(),
            )
            .await
        } else {
            match expected {
                Some(id) if self.is_live(id).await => Some(id.to_string()),
                _ => None,
            }
        };

        if let Some(current_id) = current.as_deref() {
            if Some(current_id) != expected {
                // 请求看到的已经不是当前连接：不重启。
                return Ok(RestartOutcome {
                    connection_id: current_id.to_string(),
                    previous_connection_id: expected.map(str::to_string),
                    restarted: false,
                });
            }
        }

        // 断开旧连接（有的话），再起新的。断开先于起进程：不然起进程的去重
        // 会把旧连接原样交回来。
        let conversation_id = match current.as_deref() {
            Some(old) => {
                let conversation_id = match self.get_state(old).await {
                    Some(state) => state.read().await.conversation_id,
                    None => None,
                };
                match self.disconnect(old).await {
                    Ok(()) | Err(AcpError::ConnectionNotFound(_)) => {}
                    Err(e) => return Err(e),
                }
                conversation_id
            }
            None => None,
        };

        let new_id = spawn().await?;
        tracing::info!(
            "[ACP] restart old={} new={}",
            expected.unwrap_or(""),
            new_id
        );

        if let Some(old) = expected {
            let live: std::collections::HashSet<String> =
                self.connections.lock().await.keys().cloned().collect();
            let mut map = self.restarted_to.lock().unwrap_or_else(|e| e.into_inner());
            map.retain(|_, to| live.contains(to));
            map.insert(old.to_string(), new_id.clone());
            crate::web::event_bridge::emit_event(
                emitter,
                CONNECTION_RESTARTED_EVENT,
                ConnectionRestartedEvent {
                    old_connection_id: old.to_string(),
                    new_connection_id: new_id.clone(),
                    conversation_id,
                    restart_id: target.restart_id.clone(),
                },
            );
        }

        Ok(RestartOutcome {
            connection_id: new_id,
            previous_connection_id: expected.map(str::to_string),
            restarted: true,
        })
    }

    /// 连接还在表里，而且不是已断开、出错的状态。
    async fn is_live(&self, conn_id: &str) -> bool {
        let Some(state) = self.get_state(conn_id).await else {
            return false;
        };
        let s = state.read().await;
        !matches!(
            s.status,
            ConnectionStatus::Disconnected | ConnectionStatus::Error
        )
    }

    /// Every live connection that belongs to the CLI run `run_id`: its root and
    /// the delegation children that inherited its tag.
    pub async fn connections_of_cli_run(
        &self,
        run_id: &str,
    ) -> Vec<(String, Arc<tokio::sync::RwLock<crate::acp::SessionState>>)> {
        let all: Vec<_> = {
            let conns = self.connections.lock().await;
            conns
                .iter()
                .map(|(id, conn)| (id.clone(), conn.state.clone()))
                .collect()
        };
        let mut tagged = Vec::new();
        for (id, state) in all {
            let belongs = state
                .read()
                .await
                .cli_run
                .as_ref()
                .is_some_and(|tag| tag.run_id == run_id);
            if belongs {
                tagged.push((id, state));
            }
        }
        tagged
    }

    /// Carry a CLI run's tag from `parent` to `child`, a connection the
    /// delegation spawner has just created for it — before the child's first
    /// prompt, so it is in place before the child can ask for anything. A
    /// no-op when the parent belongs to no run. Never call it for a REUSED
    /// connection: that one belongs to whoever already drives it.
    async fn inherit_cli_run_tag(&self, parent_connection_id: &str, child_connection_id: &str) {
        let (parent, child) = {
            let conns = self.connections.lock().await;
            (
                conns.get(parent_connection_id).map(|c| c.state.clone()),
                conns.get(child_connection_id).map(|c| c.state.clone()),
            )
        };
        let (Some(parent), Some(child)) = (parent, child) else {
            return;
        };
        let tag = parent.read().await.cli_run.clone();
        if let Some(tag) = tag {
            child.write().await.cli_run = Some(tag);
        }
    }

    /// Bump `last_activity_at` for a live connection so the idle sweep
    /// won't reap it. Used by the frontend keepalive loop to protect
    /// connections backing currently-open conversation tabs (the
    /// frontend is the only side that knows which tabs the user has
    /// open). Silently no-ops if the connection is missing or already
    /// in a terminal state — touch must never resurrect a dead
    /// connection or contend with the spawn/disconnect paths.
    pub async fn touch(&self, conn_id: &str) -> bool {
        let state_arc = {
            let connections = self.connections.lock().await;
            match connections.get(conn_id) {
                Some(conn) => conn.state.clone(),
                None => return false,
            }
        };
        let mut state = state_arc.write().await;
        if matches!(
            state.status,
            ConnectionStatus::Disconnected | ConnectionStatus::Error
        ) {
            return false;
        }
        state.last_activity_at = chrono::Utc::now();
        true
    }

    /// Compare each running connection's spawn-time config fingerprint against a
    /// freshly recomputed one (keyed by agent type in `fresh`) and notify those
    /// that drifted. Drives the conversation-side "restart to apply" banner after
    /// a settings save.
    ///
    /// Emit policy, per connection:
    /// - emit `SessionConfigStale { stale }` only when the current fingerprint
    ///   differs from the one we last observed for it — a no-op save (identical
    ///   values) stays silent, while a second real change re-emits so a dismissed
    ///   banner reappears.
    /// - `stale = (current != spawn)`, so reverting a setting back to its
    ///   launch-time value emits `stale = false` and clears the banner.
    ///
    /// Returns the count of running connections currently on stale config across
    /// the affected agents (for the settings-side "N sessions need restart"
    /// toast). Connections whose agent type isn't in `fresh` are left untouched.
    ///
    /// `emit_with_state` is deferred until AFTER the connections-map lock is
    /// released (we collect targets first) so the SessionState write lock is
    /// never taken while holding the map lock.
    pub async fn refresh_connection_staleness(
        &self,
        fresh: &HashMap<AgentType, String>,
        kind: ConfigStaleKind,
    ) -> usize {
        let mut targets = Vec::new();
        let mut stale_count = 0usize;
        {
            let mut connections = self.connections.lock().await;
            for conn in connections.values_mut() {
                let Some(current) = fresh.get(&conn.agent_type) else {
                    continue;
                };
                let stale = *current != conn.config_fingerprint;
                if stale {
                    stale_count += 1;
                }
                if *current != conn.last_observed_fingerprint {
                    conn.last_observed_fingerprint = current.clone();
                    targets.push((Arc::clone(&conn.state), conn.emitter.clone(), stale));
                }
            }
        }
        for (state, emitter, stale) in targets {
            emit_with_state(&state, &emitter, AcpEvent::SessionConfigStale { stale, kind }).await;
        }
        stale_count
    }

    /// Look up an existing live connection that we can reuse instead of
    /// spawning a new process. Reuse criteria, ALL must hold:
    /// - `session_id` is Some (we never dedup speculative / fresh connects)
    /// - the connection's `state.external_id` equals `session_id`
    /// - the connection's `agent_type` equals the requested one
    /// - the connection's `working_dir` equals the requested one (compared as
    ///   `Option<PathBuf>` so canonicalization is the caller's concern)
    /// - the connection's `state.status` is neither `Disconnected` nor `Error`
    ///
    /// Per-session state is acquired via `read().await` rather than `try_read`:
    /// the only writer is `emit_with_state`, whose critical section is
    /// microseconds (apply_event + seq++ + broadcast::send), so contention
    /// resolves quickly and the previous "skip on writer" behavior was just
    /// trading correctness (false-negative dedup → duplicate process spawn)
    /// for an imperceptible latency win. The connections-map mutex is held
    /// across the awaits — fine because no path takes `state.write()` while
    /// holding the connections mutex (no lock-cycle).
    pub(crate) async fn find_connection_for_reuse(
        &self,
        agent_type: AgentType,
        working_dir: Option<&PathBuf>,
        session_id: Option<&str>,
    ) -> Option<String> {
        // No session_id → caller is opening a fresh session; never dedup.
        let session_id = session_id?;
        let connections = self.connections.lock().await;
        for (id, conn) in connections.iter() {
            if conn.agent_type != agent_type {
                continue;
            }
            let state = conn.state.read().await;
            if state.external_id.as_deref() != Some(session_id) {
                continue;
            }
            if state.working_dir.as_ref() != working_dir {
                continue;
            }
            if matches!(
                state.status,
                ConnectionStatus::Disconnected | ConnectionStatus::Error
            ) {
                continue;
            }
            return Some(id.clone());
        }
        None
    }

    /// Forwards a prompt to the connection's command channel without
    /// touching `prompt_lock`. Internal helper — both `send_prompt` and
    /// `send_prompt_linked` acquire the lock externally and then call
    /// this. Re-entering through `send_prompt` from `send_prompt_linked`
    /// while holding the lock would deadlock, hence the split.
    async fn send_prompt_inner(
        &self,
        conn_id: &str,
        mut blocks: Vec<PromptInputBlock>,
        user_message: Option<(String, Vec<crate::acp::UserMessageBlock>)>,
        internal_suffix: Vec<PromptInputBlock>,
        expect: Option<&auto_resume_send::Expect>,
        direct_user: Option<String>,
    ) -> Result<(), AcpError> {
        // Reject an empty prompt BEFORE touching the concurrency gate. An empty
        // prompt produces no turn — and thus no `TurnComplete` to clear the gate
        // — so enqueuing one with the gate set would wedge the connection into
        // rejecting every future send. `map_prompt_blocks` is 1:1, so empty
        // input blocks is the only way the loop could see an empty prompt; we
        // stop it here at the single shared enqueue path.
        if blocks.is_empty() {
            return Err(AcpError::protocol(
                "prompt must contain at least one content block".to_string(),
            ));
        }
        if strip_route_separator_from_prompt(&mut blocks) {
            tracing::debug!(
                "[ACP][{conn_id}] removed the reserved routing separator from an outgoing prompt"
            );
        }
        let (cmd_tx, state_arc) = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            (conn.cmd_tx.clone(), conn.state.clone())
        };
        // Concurrency gate: reject a second prompt while a turn is already in
        // flight on this connection. Reserve channel capacity FIRST — that
        // `reserve().await` is the only point that can block or be cancelled.
        // Then check+set the gate and hand the command to the permit
        // synchronously: because there is NO await between setting
        // `turn_in_flight` and the infallible `permit.send`, a dropped/cancelled
        // future can never strand the flag true (it is either never set — when
        // cancelled during reserve or the lock acquisition — or always followed
        // by the enqueue). The flag is set BEFORE the enqueue so it is in place
        // before the loop can dequeue and clear it on `TurnComplete`. Without
        // the gate the second `Prompt` would queue behind the active turn and be
        // silently dropped by the loop's in-turn handler (`_ => {}`) while the
        // caller saw success. `send_prompt` callers (e.g. the chat channel)
        // rely on this gate alone (no `prompt_lock`).
        let permit = auto_resume_send::wait_unless_stopped(expect, cmd_tx.reserve())
            .await?
            .map_err(|_| AcpError::ProcessExited)?;
        {
            let mut s = state_arc.write().await;
            if s.turn_in_flight {
                // Names the gate, not just the outcome: the linked path checks
                // the same flag once before its side effects and again here, and
                // the two lines share a module target with no file/line in the
                // default format — identical text would be unattributable.
                tracing::debug!(
                    connection_id = %conn_id,
                    "[ACP] prompt rejected at the send gate: a turn is already in flight"
                );
                return Err(AcpError::TurnInProgress);
            }
            // 分叉没存上的连接什么都不发（dodoer #2350）。
            fork_unsynced::admit(conn_id)?;
            // auto-resume (#1192): last checks, then commit
            expect.map(|e| e.admit(&s)).transpose()?;
            s.turn_in_flight = true;
            // #1645：记下这一轮 prompt 开始的时间（毫秒精度，和解析出来的
            // 用户消息时间比）。存失败时用它认出失败属于哪一轮。
            s.prompt_started_at =
                chrono::DateTime::from_timestamp_millis(chrono::Utc::now().timestamp_millis());
            // #1993：用户亲自发的 prompt，和这一轮开始用同一个时间记下，巡检据此
            // 认出「这一轮是用户亲自发的」（`prompt_started_at` 不早于它）。
            if let Some(excerpt) = direct_user {
                s.last_direct_user_at = s.prompt_started_at;
                s.last_direct_user_excerpt = Some(excerpt);
            }
        }
        permit.send(ConnectionCommand::Prompt {
            blocks,
            user_message,
            internal_suffix,
        });
        Ok(())
    }

    /// Clone the connection's `prompt_lock` under a short connections-map lock.
    /// Returned Arc allows the caller to hold the prompt lock without
    /// keeping the connections map locked.
    async fn clone_prompt_lock(
        &self,
        conn_id: &str,
    ) -> Result<Arc<tokio::sync::Mutex<()>>, AcpError> {
        let connections = self.connections.lock().await;
        let conn = connections
            .get(conn_id)
            .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
        Ok(conn.prompt_lock.clone())
    }

    pub async fn send_prompt(
        &self,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
    ) -> Result<(), AcpError> {
        // 交接期间排着等（#1982，`prompt_gate`）；通行证拿到放进队列为止。
        let _gate_pass = self.prompt_gate.enter().await?;
        let prompt_lock = self.clone_prompt_lock(conn_id).await?;
        let _guard = prompt_lock.lock_owned().await;
        let direct_user = direct_user_excerpt(&blocks);
        self.send_prompt_inner(conn_id, blocks, None, Vec::new(), None, direct_user)
            .await
    }

    /// Send a prompt while ensuring a `Conversation` DB row is bound to this
    /// connection. On the first call (when `state.conversation_id` is None),
    /// either:
    /// - **Caller-supplied path** — if `conversation_id` is `Some(id)`, the
    ///   caller (the frontend) has already created the row and we adopt it via
    ///   `ConversationLinked`. Requires `folder_id` to be `Some` so the event
    ///   carries both ids without forcing subscribers to re-query the DB.
    /// - **Backend-creates path** — if `conversation_id` is `None`, we create
    ///   the row from `folder_id` (required) and emit `ConversationLinked`.
    ///   Returns an error if `folder_id` is also `None`.
    ///
    /// Subsequent calls (when state is already linked) ignore both
    /// `folder_id` and `conversation_id` and just forward the prompt.
    ///
    /// Back-compat wrapper for callers that don't supply a client message id
    /// (the delegation broker, internal/test paths). The UI send path uses
    /// [`send_prompt_linked_with_message_id`] so the sender's optimistic turn
    /// dedups against the broadcast `UserMessage` echo by exact id.
    pub async fn send_prompt_linked(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
        folder_id: Option<i32>,
        conversation_id: Option<i32>,
        delegation: Option<crate::acp::delegation::spawner::DelegationLink>,
    ) -> Result<Option<i32>, AcpError> {
        self.send_prompt_linked_with_message_id(
            db,
            conn_id,
            blocks,
            folder_id,
            conversation_id,
            delegation,
            None,
        )
        .await
    }

    /// As [`send_prompt_linked`], plus an optional `client_message_id`: the
    /// id the sending UI assigned to its own optimistic user turn. When the
    /// user prompt is broadcast as [`AcpEvent::UserMessage`] (for cross-client
    /// viewers), this id becomes the event's `message_id`, so the sender's
    /// runtime dedups the echo against its optimistic turn by EXACT id rather
    /// than a heuristic — and an unrelated optimistic turn on another client
    /// never suppresses a different sender's prompt. `None` falls back to a
    /// connection-scoped id for non-UI senders.
    #[allow(clippy::too_many_arguments)]
    pub async fn send_prompt_linked_with_message_id(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
        folder_id: Option<i32>,
        conversation_id: Option<i32>,
        delegation: Option<crate::acp::delegation::spawner::DelegationLink>,
        client_message_id: Option<String>,
    ) -> Result<Option<i32>, AcpError> {
        self.send_prompt_linked_full(
            db,
            conn_id,
            blocks,
            folder_id,
            conversation_id,
            delegation,
            client_message_id,
            Vec::new(),
            None,
            true,
        )
        .await
    }

    /// As [`send_prompt_linked_with_message_id`], plus `internal_suffix`
    /// (see [`send_prompt_linked_with_suffix`]). #2940: the UI send path uses
    /// it for the note telling Claude which commands the user stopped mid-run;
    /// the user's blocks stay untouched for the stored prompt, the broadcast,
    /// the in-flight match and slash-command parsing.
    #[allow(clippy::too_many_arguments)]
    pub async fn send_prompt_linked_with_message_id_and_suffix(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
        folder_id: Option<i32>,
        conversation_id: Option<i32>,
        client_message_id: Option<String>,
        internal_suffix: Vec<PromptInputBlock>,
    ) -> Result<Option<i32>, AcpError> {
        self.send_prompt_linked_full(
            db,
            conn_id,
            blocks,
            folder_id,
            conversation_id,
            None,
            client_message_id,
            internal_suffix,
            None,
            true,
        )
        .await
    }

    /// As [`send_prompt_linked`], plus `internal_suffix`: Codeg-authored
    /// blocks appended after `blocks` at the final agent boundary only (the
    /// assistant brief of a delegated child's first and resume prompts). They
    /// never reach the conversation row, a broadcast, the ledger or the title
    /// seed — see [`ConnectionCommand::Prompt`].
    #[allow(clippy::too_many_arguments)]
    pub async fn send_prompt_linked_with_suffix(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
        folder_id: Option<i32>,
        conversation_id: Option<i32>,
        delegation: Option<crate::acp::delegation::spawner::DelegationLink>,
        internal_suffix: Vec<PromptInputBlock>,
    ) -> Result<Option<i32>, AcpError> {
        // #1993：带委托链接的是委托子会话的第一条 prompt，不算用户亲自发的。
        let count_direct_user = delegation.is_none();
        self.send_prompt_linked_full(
            db,
            conn_id,
            blocks,
            folder_id,
            conversation_id,
            delegation,
            None,
            internal_suffix,
            None,
            count_direct_user,
        )
        .await
    }

    /// #1993：委托子会话的 prompt（第一条和续跑的）走这里：和
    /// [`Self::send_prompt_linked_with_suffix`] 一样，但不记成用户亲自发的话。
    #[allow(clippy::too_many_arguments)]
    async fn send_prompt_linked_for_child(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
        folder_id: Option<i32>,
        conversation_id: Option<i32>,
        delegation: Option<crate::acp::delegation::spawner::DelegationLink>,
        internal_suffix: Vec<PromptInputBlock>,
    ) -> Result<Option<i32>, AcpError> {
        self.send_prompt_linked_full(
            db,
            conn_id,
            blocks,
            folder_id,
            conversation_id,
            delegation,
            None,
            internal_suffix,
            None,
            false,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn send_prompt_linked_full(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        mut blocks: Vec<PromptInputBlock>,
        folder_id: Option<i32>,
        conversation_id: Option<i32>,
        delegation: Option<crate::acp::delegation::spawner::DelegationLink>,
        client_message_id: Option<String>,
        internal_suffix: Vec<PromptInputBlock>,
        expect: Option<auto_resume_send::Expect>,
        count_direct_user: bool,
    ) -> Result<Option<i32>, AcpError> {
        // Reject an empty prompt up front, BEFORE any side effects: linking /
        // creating the conversation row, flipping it to InProgress, or emitting
        // events. An empty prompt is never accepted, so it must not mutate
        // persisted state (create a row, or flip an existing one — which would
        // then be rolled back to Cancelled). `send_prompt_inner` keeps a
        // defensive copy of this guard for the non-linked `send_prompt` path.
        if blocks.is_empty() {
            return Err(AcpError::protocol(
                "prompt must contain at least one content block".to_string(),
            ));
        }
        // Scrub the reserved separator HERE, before the conversation row, the
        // optimistic broadcast, and the ledger all take their copy of `blocks`,
        // so every persisted / displayed / on-the-wire copy is byte-identical.
        if strip_route_separator_from_prompt(&mut blocks) {
            tracing::debug!(
                "[ACP][{conn_id}] removed the reserved routing separator from an outgoing prompt"
            );
        }
        // Caller-supplied conversation_id requires folder_id (we include it in
        // the emitted ConversationLinked event so subscribers don't have to
        // re-query the DB). Validate before touching any state.
        if conversation_id.is_some() && folder_id.is_none() {
            return Err(AcpError::protocol(
                "conversation_id provided without folder_id".to_string(),
            ));
        }
        // Delegation is only meaningful on the create-new-row branch — adopting
        // an existing caller-supplied row already has its own (or no) parent
        // linkage. Reject the combination loudly so a misuse from the broker
        // doesn't silently drop the linkage.
        if delegation.is_some() && conversation_id.is_some() {
            return Err(AcpError::protocol(
                "delegation link is incompatible with caller-supplied conversation_id".to_string(),
            ));
        }

        // 交接期间排着等（#1982，`prompt_gate`），在任何副作用（建对话行、标进行中、
        // 广播用户消息）之前；通行证拿到这个函数返回为止，关闸门的一方等它走完。
        let _gate_pass = self.prompt_gate.enter().await?;

        // Acquire the per-connection prompt lock for the entire link-check
        // + DB write + emit + cmd_tx.send sequence. Two concurrent prompts
        // (multiple browser tabs of the same conversation; chat-channel
        // racing the UI) are now strictly serialized — the second waiter
        // observes `already_linked == true` after the first commits, so
        // it can't double-create a conversation row.
        let prompt_lock = self.clone_prompt_lock(conn_id).await?;
        let _prompt_guard =
            auto_resume_send::wait_unless_stopped(expect.as_ref(), prompt_lock.lock_owned())
                .await?;

        // Snapshot what we need from the connection map under one short lock.
        // The conversation-linked check happens INSIDE the prompt lock so
        // any racing send sees a consistent post-link state.
        let (
            state_arc,
            emitter,
            agent_type,
            already_linked,
            (turn_in_flight, early_check),
            bound_conversation_id,
            launch_dir,
        ) = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            let (bound, in_flight, launch_dir) = {
                let s = conn.state.read().await;
                let in_flight = (s.turn_in_flight, expect.as_ref().map(|e| e.check(&s)));
                (s.conversation_id, in_flight, s.working_dir.clone())
            };
            (
                conn.state.clone(),
                conn.emitter.clone(),
                conn.agent_type,
                bound.is_some(),
                in_flight,
                bound,
                launch_dir,
            )
        };

        // Reject a concurrent prompt while a turn is already in flight, BEFORE
        // any side effects (row creation, InProgress emit, user-message
        // broadcast). `send_prompt_inner` re-checks and sets the flag
        // authoritatively below; doing it here too — while still holding
        // `prompt_lock`, so the value can't change underneath us (the loop only
        // ever clears it) — keeps a rejected prompt from flipping the row to
        // InProgress or broadcasting a phantom user message. The frontend turns
        // this rejection into a queued message above the input box.
        if turn_in_flight {
            // Distinct from `send_prompt_inner`'s send-gate line so a log reader
            // can tell which of the two checks bounced the prompt.
            tracing::debug!(
                connection_id = %conn_id,
                "[ACP] prompt rejected before admission: a turn is already in flight"
            );
            return Err(AcpError::TurnInProgress);
        }
        // A send meant to follow one turn (auto-resume, #1192): no newer turn,
        // not past its cap.
        early_check.transpose()?;
        // 分叉没存上的连接拒发（dodoer #2350）：在改行状态、广播用户消息之前。
        fork_unsynced::admit(conn_id)?;

        // A conversation the user moved to another folder must not run a turn
        // on a connection started in the folder it left — on the already-linked
        // fast path, or when adopting the caller's row (Branch A). Checked under
        // `prompt_lock`, which the move holds while it writes the row and marks
        // it, so a prompt is judged either entirely before the move (and the
        // move waits for it, then sees the turn and skips) or after it. Before
        // any side effect: a refusal changes no row and broadcasts nothing.
        if let Some(cid) = bound_conversation_id.or(conversation_id) {
            self.admit_relocated(&db.conn, cid, launch_dir.as_deref())
                .await?;
        }

        // Re-hydrate uploaded image attachments (web / remote-workspace mode
        // sends empty-payload marker blocks with a `file://` uri into the
        // uploads root; see `prompt_hydration`). Deliberately placed AFTER
        // admission — the connection-exists check (`clone_prompt_lock` above)
        // and the busy reject — so garbage or concurrent prompts never
        // trigger file reads, and the prompt lock we hold serializes
        // hydration per connection (a natural concurrency bound). Still
        // BEFORE any side effect (linking / row creation / status flip) and
        // before the `user_blocks_from_prompt` projection below, so a failure
        // aborts cleanly and the viewer broadcast, the sender echo, and the
        // agent all see the full bytes.
        crate::acp::prompt_hydration::hydrate_prompt_blocks(
            &mut blocks,
            &crate::paths::codeg_uploads_root(),
        )
        .await?;

        // CANCELLATION SHIELD around the first link, same shape and for the same
        // reason as `fork_session` below.
        //
        // Everything above this point is side-effect-free: drop this future and
        // `_prompt_guard` drops with it, having changed nothing. What follows is
        // not. `bind_external_id` COMMITS ownership of the agent session to a
        // row, and only the publication after it makes that row reachable —
        // `ConversationLinked` latches `state.conversation_id` (which is exactly
        // what `already_linked` reads), and the upsert puts the row in every
        // client's sidebar. Leaving that pair tied to this future means a
        // dropped caller (server mode: an HTTP client disconnecting
        // mid-request) can commit the bind and never publish, stranding a row
        // that owns the session but that nothing was told about — after which
        // Branch B fails EVERY retry with a `Conflict` naming that invisible
        // row, until the connection is re-established.
        //
        // Reordering does not solve it, it only moves the damage: publishing
        // first means a drop during the bind leaves the link latched onto a row
        // that does NOT hold the session, so the next prompt takes the
        // `already_linked` fast path and silently misfiles into the holder's
        // transcript. Both orderings are unsafe under cancellation, so the
        // phase must not be cancellable at all. It runs in a DETACHED task that
        // OWNS the guard and hands it back: dropping this future no longer
        // aborts the phase, it runs to completion and releases the lock when its
        // result is dropped. The handle is awaited only to hand the outcome to a
        // caller that is still there.
        let _prompt_guard = if already_linked {
            _prompt_guard
        } else {
            // Seed a delegation child's title from the task prompt so the
            // sidebar shows a meaningful label immediately. `list_children`
            // returns the raw DB title, so a child born with NULL reads
            // "Untitled" until the first detail load backfills it. Roots keep
            // `None` here and get the same first-prompt seed after the send
            // succeeds (so a failed enqueue does not name a cancelled row).
            // Computed out here so `blocks` stays with the caller for the
            // actual prompt.
            let seed_title = if delegation.is_some() {
                delegation_child_title_seed(&blocks)
            } else {
                None
            };
            let db_conn = db.conn.clone();
            let task_state = state_arc.clone();
            let task_emitter = emitter.clone();
            let task_conn_id = conn_id.to_string();
            let task_delegation = delegation.clone();
            let task_manager = self.clone_ref();
            let handle = tokio::spawn(async move {
                // Holding the owned guard for the whole task is what shields the
                // bind + publication from caller cancellation.
                let guard = _prompt_guard;
                let outcome: Result<(), AcpError> = async {
                    // Resolve which row this prompt belongs to WITHOUT
                    // announcing it yet — the announce is held back until the
                    // session id has actually been bound to that row below.
                    let (
                        linked_conversation_id,
                        linked_folder_id,
                        parent_conv_for_event,
                        parent_tool_for_event,
                    ) = match (conversation_id, folder_id) {
                        // Branch A: caller already owns a row — adopt it. No DB write.
                        (Some(caller_conv_id), Some(caller_folder_id)) => {
                            (caller_conv_id, caller_folder_id, None, None)
                        }
                        // Function-entry guard rejects this combination.
                        (Some(_), None) => unreachable!(
                            "conversation_id without folder_id should have been rejected at function entry"
                        ),
                        // Branch B: backend creates the row from caller-supplied
                        // folder_id. Phase 3c-1 made folder_id required here —
                        // every production caller that reaches this branch passes
                        // one, and silent fallback to working_dir-based
                        // find-or-create masked contract violations.
                        (None, Some(folder_id)) => {
                            // Snapshot the delegation link before
                            // move-into-create: we still need the parent ids for
                            // the ConversationLinked event payload.
                            let parent_conversation_id_for_event =
                                task_delegation.as_ref().map(|d| d.parent_conversation_id);
                            let parent_tool_use_id_for_event = task_delegation
                                .as_ref()
                                .map(|d| d.parent_tool_use_id.clone());
                            let row = conversation_service::create_with_delegation(
                                &db_conn,
                                folder_id,
                                agent_type,
                                seed_title,
                                None,
                                task_delegation,
                            )
                            .await
                            .map_err(|e| AcpError::protocol(e.to_string()))?;
                            (
                                row.id,
                                folder_id,
                                parent_conversation_id_for_event,
                                parent_tool_use_id_for_event,
                            )
                        }
                        (None, None) => {
                            return Err(AcpError::protocol(
                                "folder_id required for new conversation row".to_string(),
                            ));
                        }
                    };

                    // UI new-conversation path: SessionStarted applied
                    // state.external_id back during acp_connect, but
                    // conversation_id was None then so the lifecycle
                    // subscriber's SessionStarted handler skipped the DB write.
                    // Now that we have resolved the row in the same prompt_lock
                    // critical section, snapshot external_id and persist it
                    // synchronously — no dependence on broadcaster eventual
                    // consistency. The chat_channel reverse-order path (link
                    // before SessionStarted) is unaffected and continues to be
                    // handled by the lifecycle subscriber.
                    let eid_opt = task_state.read().await.external_id.clone();
                    let preserved = if let Some(eid) = eid_opt.clone() {
                        // THE codeg#500 write. Branch A above adopts a row the
                        // caller supplied, which may still be bound to an older
                        // session — a connection spawned with `session_id = None`
                        // (a reconnect that lost the id, or an unclassified
                        // `session/load` failure that fell through to
                        // `session/new`) arrives here holding a session that has
                        // nothing to do with the row's history.
                        // `bind_external_id` splits that history onto its own row
                        // instead of overwriting it.
                        let continues = crate::acp::continued_session_ids(agent_type, &eid);
                        match conversation_service::bind_external_id(
                            &db_conn,
                            linked_conversation_id,
                            &eid,
                            &continues,
                        )
                        .await
                        {
                            Ok(preserved) => preserved,
                            Err(e) => {
                                // Refused, or a genuine DB failure. Either way
                                // this row does not hold the session, so the
                                // prompt must not go out and the link must not
                                // stick.
                                //
                                // Branch B minted a row moments ago that no
                                // client has been told about — it was never
                                // announced, because the announce is below this
                                // bind. Drop it, or every refused attempt would
                                // leave another empty conversation behind for the
                                // sidebar's next full refetch to surface. Branch
                                // A creates nothing and has nothing to undo.
                                if conversation_id.is_none() {
                                    if let Err(cleanup) = conversation_service::soft_delete(
                                        &db_conn,
                                        linked_conversation_id,
                                    )
                                    .await
                                    {
                                        tracing::warn!(
                                            conversation_id = linked_conversation_id,
                                            error = %cleanup,
                                            "[manager] failed to drop the unannounced row left \
                                             by a refused bind"
                                        );
                                    }
                                }
                                return Err(AcpError::protocol(e.to_string()));
                            }
                        }
                    } else {
                        tracing::info!(
                            "[manager] send_prompt_linked: conversation resolved but \
                             external_id not yet on state (conn={task_conn_id}); lifecycle \
                             subscriber will catch up when SessionStarted arrives"
                        );
                        None
                    };

                    // Bound (or nothing to bind). NOW the link is real, so
                    // announce it: this is the write that makes `already_linked`
                    // true for every subsequent prompt on this connection.
                    emit_with_state(
                        &task_state,
                        &task_emitter,
                        AcpEvent::ConversationLinked {
                            conversation_id: linked_conversation_id,
                            folder_id: linked_folder_id,
                            parent_conversation_id: parent_conv_for_event,
                            parent_tool_use_id: parent_tool_for_event,
                        },
                    )
                    .await;
                    // Sidebar sync: a conversation born here (agent path — a
                    // prompt sent without a pre-created row, not the create
                    // button) must reach every client immediately via the global
                    // `conversation://changed` channel. Roots land in the sidebar
                    // list; delegation children (parent set) are routed into
                    // their parent's expanded sub-session subtree and bump its
                    // chevron. Emitted after the bind, so — unlike before, when
                    // Branch B broadcast an `external_id: null` summary and a
                    // second upsert corrected it — this carries the complete
                    // summary first time.
                    crate::commands::conversations::emit_conversation_upsert(
                        &task_emitter,
                        &db_conn,
                        linked_conversation_id,
                    )
                    .await;
                    // A new delegation child changes its parent's child_count
                    // (0 → >0 makes the parent's expand chevron appear). Re-emit
                    // the parent so every client converges its count from the
                    // authoritative DB aggregate rather than a drift-prone
                    // per-client increment. The parent may itself be a root or a
                    // nested child — the upsert routes correctly either way by
                    // its own parent_id.
                    if let Some(parent_id) = parent_conv_for_event {
                        crate::commands::conversations::emit_conversation_upsert(
                            &task_emitter,
                            &db_conn,
                            parent_id,
                        )
                        .await;
                    }
                    crate::commands::conversations::emit_preserved_conversation(
                        &task_emitter,
                        &db_conn,
                        preserved,
                    )
                    .await;
                    // #3535：拆分以后，旧会话归拆出的那一行了。还挂在这条对话上、
                    // 拿着旧会话的别的连接（刷新、重试留下的）已经不是这条对话的：
                    // 界面接着往它上面发、或按对话找连接找到它，消息都会跑进拆出的
                    // 那一行，眼前这条看不到。断掉它，下次按对话找连接只剩这一条。
                    if let (Some(_), Some(eid)) = (preserved, eid_opt.as_deref()) {
                        task_manager
                            .drop_connections_left_on_a_released_session(
                                linked_conversation_id,
                                &task_conn_id,
                                eid,
                            )
                            .await;
                    }
                    Ok(())
                }
                .await;
                // Logged HERE, not just returned. Once the phase is detached the
                // caller may be gone by now, and `handle.await`'s result is then
                // dropped unread — a `Conflict` (or any failure) would leave no
                // trace at all in exactly the disconnect case this shield exists
                // to handle.
                if let Err(e) = &outcome {
                    tracing::warn!(
                        connection_id = %task_conn_id,
                        error = %e,
                        "[manager] conversation link phase failed"
                    );
                }
                (outcome, guard)
            });
            let (outcome, guard) = handle.await.map_err(|e| {
                AcpError::protocol(format!("conversation link phase failed to join: {e}"))
            })?;
            outcome?;
            guard
        };

        // Centralized status transition: every prompt send flips the
        // conversation row to InProgress. This MUST happen on every call
        // (including the already-linked path) so that a follow-up turn whose
        // row is currently `pending_review` correctly transitions back. The
        // DB write precedes the event emit so any subscriber observing
        // `ConversationStatusChanged` can assume the row is consistent.
        // `update_status` is a single UPDATE — idempotent with respect to
        // the same status value, so re-writing `InProgress` is a benign no-op
        // on the row (touches `updated_at` only).
        let conversation_id_for_status = state_arc.read().await.conversation_id;
        // An auto-resume (#1192) that never goes out puts the row back as the
        // failed turn left it, not Cancelled.
        let status_before =
            send_status::status_before(db, conversation_id_for_status, expect.is_some()).await?;
        if let Some(cid) = conversation_id_for_status {
            conversation_service::update_status(&db.conn, cid, ConversationStatus::InProgress)
                .await
                .map_err(|e| AcpError::protocol(e.to_string()))?;
            emit_with_state(
                &state_arc,
                &emitter,
                AcpEvent::ConversationStatusChanged {
                    conversation_id: cid,
                    status: ConversationStatus::InProgress,
                },
            )
            .await;
        }

        // Capture a bounded preview of the user's message BEFORE `blocks` is
        // moved into `send_prompt_inner`. Only on the genuine UI path
        // (`delegation.is_none()`): delegation / sub-agent prompts are not user
        // messages. Emitted after the send succeeds (below) so a prompt that
        // never reached the agent produces no "user message" notification.
        let user_prompt_preview = if delegation.is_none() {
            user_prompt_text_preview(&blocks)
        } else {
            None
        };
        // Seed an unlocked title from the first prompt so the sidebar is not
        // "Untitled" while the agent is still working. Native ACP titles
        // (session_info_update) replace this later via refresh_auto_title.
        // Delegation children are already seeded at row create.
        let first_prompt_title = if delegation.is_none() {
            delegation_child_title_seed(&blocks)
        } else {
            None
        };
        // jenny fork: a conversation's first prompt goes to Jev, which places
        // it on its project's mind map (`taxonomy::classify`). Only the first
        // prompt on a connection; the classifier itself tells a new
        // conversation from a resumed one.
        let taxonomy_prompt = if delegation.is_none() && !already_linked {
            crate::taxonomy::classify::prompt_text(blocks.iter().filter_map(|b| match b {
                PromptInputBlock::Text { text } => Some(text.as_str()),
                _ => None,
            }))
        } else {
            None
        };

        // Project the user's prompt blocks for the cross-client viewer
        // broadcast BEFORE `send_prompt_inner` consumes `blocks`, and hand the
        // payload to the connection loop (via `ConnectionCommand::Prompt`) so it
        // emits the `UserMessage` event in-order, right before the agent
        // request — guaranteeing its seq precedes the turn's agent events and
        // that it only fires for a prompt actually processed (a failed enqueue
        // delivers no command, so nothing strands a `pending_user_message`).
        // Gated on `delegation.is_none()` (children surface kickoff text
        // separately) and a bound conversation row (a sidebar-visible turn). The
        // `message_id` prefers the sender's client-supplied id (exact echo
        // dedup), falling back to a connection-scoped id for non-UI senders.
        let user_message: Option<(String, Vec<crate::acp::UserMessageBlock>)> =
            if delegation.is_none() && conversation_id_for_status.is_some() {
                let user_blocks = crate::acp::user_blocks_from_prompt(&blocks);
                if user_blocks.is_empty() {
                    None
                } else {
                    // A client-supplied id in the parsers' turn-id namespace
                    // (`turn-<digits>`, which every parser assigns) would collide
                    // with a persisted transcript turn id and break id-keyed dedup
                    // — a colliding id can suppress or hide a prompt. The id is
                    // untrusted (the web/Tauri prompt API accepts it verbatim), so
                    // reject that shape and fall back to a connection-scoped id;
                    // legitimate UI senders use `optimistic-<uuid>`.
                    let message_id = match client_message_id {
                        Some(id) if !is_reserved_turn_id(&id) => id,
                        _ => format!("user-{}-{}", conn_id, state_arc.read().await.event_seq),
                    };
                    Some((message_id, user_blocks))
                }
            } else {
                None
            };

        // We hold `_prompt_guard` here, so call the lock-free inner helper —
        // re-entering `send_prompt` would try to acquire the same mutex and
        // deadlock. The helper reserves channel capacity FIRST and only then
        // sets the turn-in-flight gate, with no await before the infallible
        // `permit.send`; so a failure (channel closed / process exited) happens
        // at the reserve step, BEFORE the gate is set — there is nothing to roll
        // back. On that failure we still flip the row to `Cancelled` so the UI
        // doesn't strand on `in_progress`: no `TurnComplete` will ever arrive
        // for a prompt that never reached the agent, so without this the
        // lifecycle subscriber's PendingReview write also never fires and the
        // row would be stuck until a follow-up `send_prompt_linked` re-flipped it.
        // #1993：用户亲自发的话（看第一个文字块的前缀），在接下 prompt 时记下。
        let direct_user = count_direct_user
            .then(|| direct_user_excerpt(&blocks))
            .flatten();
        match self
            .send_prompt_inner(
                conn_id,
                blocks,
                user_message,
                internal_suffix,
                expect.as_ref(),
                direct_user,
            )
            .await
        {
            Ok(()) => {
                // The prompt reached the agent: surface it to the chat-channel
                // "user message" event feed. Notification-only — never gates the
                // send result.
                if let Some(text_preview) = user_prompt_preview {
                    emit_with_state(
                        &state_arc,
                        &emitter,
                        AcpEvent::UserPromptSent { text_preview },
                    )
                    .await;
                }
                if let (Some(cid), Some(title)) =
                    (conversation_id_for_status, first_prompt_title)
                {
                    match conversation_service::seed_auto_title_if_empty(&db.conn, cid, title)
                        .await
                    {
                        Ok(true) => {
                            crate::commands::conversations::emit_conversation_upsert(
                                &emitter, &db.conn, cid,
                            )
                            .await;
                            if let Some(ccm) = self.chat_channel() {
                                crate::commands::conversations::spawn_sync_conversation_title_until_current(
                                    db.conn.clone(),
                                    ccm,
                                    cid,
                                );
                            }
                        }
                        Ok(false) => {}
                        Err(e) => tracing::warn!(
                            conversation_id = cid,
                            error = %e,
                            "[manager] first-prompt title seed failed"
                        ),
                    }
                }
                if let (Some(cid), Some(prompt)) = (conversation_id_for_status, taxonomy_prompt) {
                    crate::taxonomy::classify::spawn_first_prompt(
                        db.conn.clone(),
                        emitter.clone(),
                        cid,
                        prompt,
                    );
                }
                Ok(conversation_id_for_status)
            }
            Err(send_err) => {
                if let Some(cid) = conversation_id_for_status {
                    send_status::roll_back(db, &state_arc, &emitter, cid, status_before, &send_err)
                        .await;
                }
                Err(send_err)
            }
        }
    }

    pub async fn set_mode(&self, conn_id: &str, mode_id: String) -> Result<(), AcpError> {
        let cmd_tx = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            conn.cmd_tx.clone()
        };
        cmd_tx
            .send(ConnectionCommand::SetMode {
                mode_id,
                reply: None,
            })
            .await
            .map_err(|_| AcpError::ProcessExited)
    }

    /// [`Self::set_mode`], then wait for the agent's answer to this request —
    /// see [`SetterOutcome`] for why the broadcasts cannot stand in for it.
    /// Unbounded: the caller sets the deadline. A connection that ends before
    /// answering drops the reply and reads as `ProcessExited`; an agent error
    /// is `Protocol`.
    pub async fn set_mode_and_wait(
        &self,
        conn_id: &str,
        mode_id: String,
    ) -> Result<SetterOutcome, AcpError> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.cmd_sender(conn_id)
            .await?
            .send(ConnectionCommand::SetMode {
                mode_id,
                reply: Some(tx),
            })
            .await
            .map_err(|_| AcpError::ProcessExited)?;
        Self::await_setter_reply(rx).await
    }

    pub async fn set_config_option(
        &self,
        conn_id: &str,
        config_id: String,
        value_id: String,
    ) -> Result<(), AcpError> {
        let cmd_tx = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            conn.cmd_tx.clone()
        };
        cmd_tx
            .send(ConnectionCommand::SetConfigOption {
                config_id,
                value_id,
                reply: None,
            })
            .await
            .map_err(|_| AcpError::ProcessExited)
    }

    /// [`Self::set_config_option`], then wait for the agent's answer, as
    /// [`Self::set_mode_and_wait`].
    pub async fn set_config_option_and_wait(
        &self,
        conn_id: &str,
        config_id: String,
        value_id: String,
    ) -> Result<SetterOutcome, AcpError> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.cmd_sender(conn_id)
            .await?
            .send(ConnectionCommand::SetConfigOption {
                config_id,
                value_id,
                reply: Some(tx),
            })
            .await
            .map_err(|_| AcpError::ProcessExited)?;
        Self::await_setter_reply(rx).await
    }

    async fn cmd_sender(
        &self,
        conn_id: &str,
    ) -> Result<tokio::sync::mpsc::Sender<ConnectionCommand>, AcpError> {
        let connections = self.connections.lock().await;
        connections
            .get(conn_id)
            .map(|conn| conn.cmd_tx.clone())
            .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))
    }

    async fn await_setter_reply(
        rx: tokio::sync::oneshot::Receiver<Result<SetterOutcome, String>>,
    ) -> Result<SetterOutcome, AcpError> {
        match rx.await {
            Ok(Ok(outcome)) => Ok(outcome),
            Ok(Err(message)) => Err(AcpError::Protocol(message)),
            // The loop dropped the reply unanswered: the connection ended.
            Err(_) => Err(AcpError::ProcessExited),
        }
    }

    /// Pause or clear the session's active goal via the connection loop
    /// (codex-acp #293; the provider-neutral `_session/goal` since codex 1.2 /
    /// claude 0.66). Looked up by connectionId; the loop sources the sessionId
    /// from the live session, so callers only supply the action.
    ///
    /// STOPS THE RUNNING TURN TOO, for adapters whose control request travels
    /// out of band (see `registry::goal_control_is_out_of_band`). Without that,
    /// the button is a lie: codex's pause/clear are pure app-server metadata
    /// that only take hold at the next idle point, so the user clicks 暂停 and
    /// watches the agent keep working — the whole reason the goal card's
    /// controls were once ripped out.
    ///
    /// Two conditions guard it, and neither is "is a turn running?":
    /// * the goal must have been ACTIVE when the user clicked
    ///   (`SessionState.goal_active`, read before the request goes out). An
    ///   active goal is the thing driving the work, so stopping the work is
    ///   what the click means. A PAUSED goal drives nothing — clearing one is
    ///   housekeeping, and must never abort a turn the user started themselves
    ///   in the meantime.
    /// * the control must have LANDED. The loop reports that back over a
    ///   oneshot; a rejected request (or a closed channel) leaves the turn
    ///   alone, so a goal that is still `active` never gets its work killed
    ///   only to have codex resume it at the next idle point. The round-trip
    ///   also makes the interrupt strictly second: the goal is already
    ///   non-active when the abort lands, so nothing auto-continues on the way
    ///   out.
    ///
    /// Liveness deliberately does NOT gate it. `ConnectionStatus::Prompting`
    /// (and `turn_in_flight` with it) tracks turns CODEG started, and a goal
    /// loop's continuations are started by codex itself — detached turns no host
    /// request owns — so gating on them would skip the interrupt in exactly the
    /// case that motivated this. Any post-hoc read is unsound anyway: by the
    /// time the manager acts on it the turn it described may have ended. With
    /// the goal known active, the interrupt means precisely "press Stop on the
    /// user's behalf": `cancel()`'s row write is CAS'd from `InProgress`, a
    /// `session/cancel` with nothing running is a no-op, and its permission
    /// drain / delegation cascade are the semantics the Stop button already has
    /// (including its own turn-boundary race, which is not made worse here).
    ///
    /// Awaiting the round-trip is deliberate and cheap — an out-of-band control
    /// is a plain RPC that returns without waiting for the turn. It is NOT
    /// cancellation-shielded (unlike `submit_feedback_native`): a caller that
    /// disappears mid-await simply doesn't get the follow-up interrupt, which is
    /// the pre-existing behavior, never worse. The control itself is owned by
    /// the loop from the moment it is enqueued.
    ///
    /// claude 的清除反过来（#2228，`registry::goal_clear_stops_turn_first`）：
    /// 目标在跑、回合也在跑时先停这一轮，等回合结束（最多
    /// `GOAL_CLEAR_TURN_STOP_WAIT`）再发清除，让「/goal clear」作为新的一轮发出去。
    pub async fn goal_control(
        &self,
        db: &DatabaseConnection,
        conn_id: &str,
        action: GoalControlAction,
    ) -> Result<(), AcpError> {
        let (cmd_tx, agent_type, state_arc, emitter) = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            (
                conn.cmd_tx.clone(),
                conn.agent_type,
                conn.state.clone(),
                conn.emitter.clone(),
            )
        };
        // #2228：claude 的清除是一句「/goal clear」插话，回合在跑时 CLI 不执行它。
        // 目标在跑、回合也在跑时，先停这一轮，等回合结束再发清除（见
        // `registry::goal_clear_stops_turn_first`）。
        if action == GoalControlAction::Clear
            && crate::acp::registry::goal_clear_stops_turn_first(agent_type)
        {
            // #2826 复测：目标后面的各轮是 CLI 自己开的，不占 Prompting，只留一条
            // 没收尾的 `turn` 行。这时也算在跑：先用 `_session/async_task/stop` 停掉
            // 它（registry.rs 的 (gggg)），清除落地后照样收尾。
            let (busy, autonomous_turns) = {
                let s = state_arc.read().await;
                let prompting = s.goal_active && s.status == ConnectionStatus::Prompting;
                let turns = if s.goal_active && !prompting {
                    crate::acp::session_schedules::open_autonomous_turn_ids(&s)
                } else {
                    Vec::new()
                };
                (prompting, turns)
            };
            for task_id in &autonomous_turns {
                tracing::info!(
                    "[ACP] goal clear on the CLI's own claude turn; stopping it first \
                     connection={conn_id} task={task_id}"
                );
                // 停不下来也照旧发清除，收尾等到时限照样收这一行。
                if let Err(e) = self.stop_async_task(conn_id, task_id).await {
                    tracing::warn!(
                        "[ACP] goal clear: stopping the CLI's own turn failed \
                         connection={conn_id} task={task_id}: {e}"
                    );
                }
            }
            let mut stopped = !autonomous_turns.is_empty();
            if busy {
                tracing::info!(
                    "[ACP] goal clear on a running claude turn; stopping the turn first connection={}",
                    conn_id
                );
                match self.cancel(db, conn_id).await {
                    Ok(()) => {}
                    // 停止已经发出去了，只是「已取消」没存上（回合结束时会补存）：
                    // 照旧等这一轮停下、发清除。
                    Err(AcpError::CancelStatusUnsaved(e)) => {
                        tracing::warn!(
                            "[ACP] goal clear: stop sent but its status is unsaved \
                             connection={conn_id}: {e}"
                        );
                    }
                    Err(e) => return Err(e),
                }
                stopped = wait_until_not_prompting(&state_arc, GOAL_CLEAR_TURN_STOP_WAIT).await;
                if !stopped {
                    // 停不下来也照旧发清除（插话也许还能生效），但告诉用户。
                    emit_with_state(
                        &state_arc,
                        &emitter,
                        AcpEvent::Error {
                            message: "Failed to control goal: the running turn did not stop \
                                      in time, so the clear may not take effect"
                                .to_string(),
                            agent_type: agent_type.to_string(),
                            code: Some(
                                crate::acp::connection::GOAL_CONTROL_FAILED_ERROR_CODE.to_string(),
                            ),
                            details: None,
                            terminal: false,
                        },
                    )
                    .await;
                }
            }
            if !busy && autonomous_turns.is_empty() {
                return cmd_tx
                    .send(ConnectionCommand::GoalControl {
                        action,
                        reply: None,
                    })
                    .await
                    .map_err(|_| AcpError::ProcessExited);
            }
            // #2826：停下的那一轮是清除目标停的，等清除落地以后按正常结束收尾。
            // 停不下来的（那一轮可能还在跑）不收尾，红叉和停止按钮都留着。
            // 停下那一刻记一下，后台收尾据它认出之后有没有新的一轮。
            let mark = if stopped {
                Some(GoalClearMark::take(&*state_arc.read().await))
            } else {
                None
            };
            let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
            cmd_tx
                .send(ConnectionCommand::GoalControl {
                    action,
                    reply: Some(reply_tx),
                })
                .await
                .map_err(|_| AcpError::ProcessExited)?;
            if let (Some(mark), Ok(true)) = (mark, reply_rx.await) {
                // 等目标真的清掉放到后台，不让点「清除」的请求等着。
                tokio::spawn(settle_goal_clear_stop(
                    db.clone(),
                    state_arc,
                    emitter,
                    conn_id.to_string(),
                    mark,
                ));
            }
            return Ok(());
        }
        // Read the goal state as it was when the user clicked — reading it after
        // the round-trip would see the transition we just asked for.
        let interrupts = crate::acp::registry::goal_control_is_out_of_band(agent_type)
            && state_arc.read().await.goal_active;
        // Only ask for an answer when it would change what we do next.
        let (reply_tx, reply_rx) = if interrupts {
            let (tx, rx) = tokio::sync::oneshot::channel();
            (Some(tx), Some(rx))
        } else {
            (None, None)
        };
        cmd_tx
            .send(ConnectionCommand::GoalControl {
                action,
                reply: reply_tx,
            })
            .await
            .map_err(|_| AcpError::ProcessExited)?;

        let Some(reply_rx) = reply_rx else {
            return Ok(());
        };
        if !matches!(reply_rx.await, Ok(true)) {
            return Ok(());
        }
        tracing::info!(
            "[ACP] goal {:?} landed; interrupting so the work stops now connection={}",
            action,
            conn_id
        );
        self.cancel(db, conn_id).await
    }

    /// Stop one AIR async task (`_session/async_task/stop`).
    ///
    /// Returns the adapter's own verdict, not "the request went through": it
    /// answers `false` for a task it declines to stop. Unshielded, unlike
    /// `submit_feedback_native` — there is nothing to persist on this path, so a
    /// caller that disconnects mid-await leaves no half-written state, and the
    /// user-visible result arrives on the session channel regardless of who is
    /// still listening for the reply.
    ///
    /// The task id is NOT pre-validated against `SessionState.async_tasks`. The
    /// adapter owns that table's real lifecycle (its `claimStop` already refuses
    /// unknown, terminal, and already-stopping tasks), and a local check could
    /// only ever be staler than the adapter's — it would turn a race into a
    /// silent no-op rather than the `false` the caller can report.
    pub async fn stop_async_task(&self, conn_id: &str, task_id: &str) -> Result<bool, AcpError> {
        let (cmd_tx, state, emitter) = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            (
                conn.cmd_tx.clone(),
                conn.state.clone(),
                conn.emitter.clone(),
            )
        };
        // A schedule row is codeg's own hold, not an adapter task: stopping it
        // stops holding the connection for the timer (upstream #1176 PR3).
        if crate::acp::session_schedules::is_schedule_row(&*state.read().await, task_id) {
            use crate::web::event_bridge::emit_with_state_built;
            let release = |s: &mut _| crate::acp::session_schedules::release(s, task_id);
            return Ok(emit_with_state_built(&state, &emitter, release).await);
        }
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        cmd_tx
            .send(ConnectionCommand::StopAsyncTask {
                task_id: task_id.to_string(),
                reply: reply_tx,
            })
            .await
            .map_err(|_| AcpError::ProcessExited)?;
        reply_rx
            .await
            .map_err(|_| AcpError::protocol("Async task stop reply channel closed".to_string()))?
    }

    /// 交接期间新发来的消息排着等的闸门（#1982，见 `prompt_gate`）。
    pub fn prompt_gate(&self) -> &crate::acp::prompt_gate::PromptGate {
        &self.prompt_gate
    }

    /// 交出一条连接（#1982，见 `connection_handoff`）：只在回合之间做，回合进行中回
    /// `TurnInProgress`。成功时连接停着（读端停、写端锁住，agent 进程不动），票被丢掉时
    /// 接着跑。交接编排（`/api/handoff`）一条一条调它。
    pub async fn prepare_handoff(
        &self,
        conn_id: &str,
    ) -> Result<crate::acp::connection_handoff::HandoffTicket, AcpError> {
        let cmd_tx = {
            let connections = self.connections.lock().await;
            connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?
                .cmd_tx
                .clone()
        };
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        cmd_tx
            .send(ConnectionCommand::Handoff { reply: reply_tx })
            .await
            .map_err(|_| AcpError::ProcessExited)?;
        reply_rx
            .await
            .map_err(|_| AcpError::protocol("Handoff reply channel closed".to_string()))?
    }

    /// 交接编排（#1982 第 6 行）看的每条连接：在不在跑回合、绑的对话、临时目录名。
    ///
    /// 「在跑」：状态是 `Prompting`、回合闸门还没放（`turn_in_flight`），或者有等人回答的
    /// 权限请求、提问、计划审批（它们都在一轮里面，按在跑算）。
    pub async fn handoff_candidates(&self) -> Vec<HandoffCandidate> {
        let entries = {
            let connections = self.connections.lock().await;
            connections
                .values()
                .map(|c| (c.id.clone(), Arc::clone(&c.state)))
                .collect::<Vec<_>>()
        };
        // 两张表一张一张看，不同时拿两把锁。
        let mut waiting_on_people: std::collections::HashSet<String> = self
            .pending_questions
            .lock()
            .await
            .values()
            .map(|q| q.parent_connection_id.clone())
            .collect();
        waiting_on_people.extend(
            self.pending_plan_approvals
                .lock()
                .await
                .values()
                .map(|a| a.parent_connection_id.clone()),
        );
        let mut result = Vec::with_capacity(entries.len());
        for (id, state) in entries {
            let st = state.read().await;
            let running = st.status == ConnectionStatus::Prompting
                || st.turn_in_flight
                || st.pending_permission.is_some()
                || waiting_on_people.contains(&id);
            result.push(HandoffCandidate {
                conversation_id: st.conversation_id,
                running,
                scratch_dir: st.handoff.as_ref().and_then(|slot| slot.scratch_dir()),
                id,
            });
        }
        result.sort_by(|a, b| a.id.cmp(&b.id));
        result
    }

    /// 认领上一代交出来的一条连接（#1982 第 4 行），用原来的 `connection_id` 登记，
    /// 见 [`crate::acp::connection::adopt_agent_connection`]。`runtime_env` 是这个 agent
    /// 现在的启动环境，和新起一个时一样算；`scratch` 是登记回去的 agent 临时目录。
    ///
    /// 启动认领（第 7 行）一条一条调它，不要一次起很多。
    #[cfg(target_os = "linux")]
    pub async fn adopt_connection(
        &self,
        seed: crate::acp::connection_handoff::ConnectionSeed,
        process: crate::acp::agent_process::adopted::AdoptedProcess,
        runtime_env: BTreeMap<String, String>,
        emitter: EventEmitter,
        scratch: Option<crate::acp::scratch_dir::LaunchScratch>,
    ) -> Result<String, AcpError> {
        let connection_id = seed.connection_id.clone();
        crate::acp::connection::adopt_agent_connection(
            seed,
            process,
            runtime_env,
            emitter,
            scratch,
            self.connections.clone(),
            self.delegation_snapshot(),
            self.terminal_shell_config.clone(),
        )
        .await?;
        Ok(connection_id)
    }

    pub async fn cancel(&self, db: &DatabaseConnection, conn_id: &str) -> Result<(), AcpError> {
        let (cmd_tx, state_arc, emitter) = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            (
                conn.cmd_tx.clone(),
                conn.state.clone(),
                conn.emitter.clone(),
            )
        };
        cmd_tx
            .send(ConnectionCommand::Cancel)
            .await
            .map_err(|_| AcpError::ProcessExited)?;

        // Eagerly flip the row to `Cancelled` so the sidebar/tabs leave the
        // "running" state immediately. The agent typically replies with
        // `TurnComplete{cancelled}` which the lifecycle subscriber ignores,
        // and stays connected (so `handle_terminal_event` doesn't fire either)
        // — without this write the row would strand on `InProgress`.
        // CAS-guarded so we don't overwrite a `PendingReview`/`Completed`
        // status if the turn happened to end just before the user clicked.
        let conversation_id = state_arc.read().await.conversation_id;
        if let Some(cid) = conversation_id {
            match conversation_service::update_status_if(
                db,
                cid,
                ConversationStatus::InProgress,
                ConversationStatus::Cancelled,
            )
            .await
            {
                Ok(true) => {
                    emit_with_state(
                        &state_arc,
                        &emitter,
                        AcpEvent::ConversationStatusChanged {
                            conversation_id: cid,
                            status: ConversationStatus::Cancelled,
                        },
                    )
                    .await;
                }
                Ok(false) => {}
                Err(e) => {
                    // 停止已经发出去了，只是状态没存上：如实报给调用方。这一轮的
                    // `TurnComplete{cancelled}` 到达时，lifecycle 的
                    // `settle_cancelled_turn` 会再写一次（dodoer #2480）。
                    tracing::error!(
                        "[ACP][ERROR] failed to mark conversation {cid} cancelled \
                         on user cancel (conn={conn_id}), will write again at turn end: {e}"
                    );
                    return Err(AcpError::CancelStatusUnsaved(e.to_string()));
                }
            }
        }

        Ok(())
    }

    /// Answer a permission card as the person looking at it.
    pub async fn respond_permission(
        &self,
        conn_id: &str,
        request_id: &str,
        option_id: &str,
    ) -> Result<(), AcpError> {
        self.respond_permission_from(conn_id, request_id, option_id, PermissionAnswerOrigin::User)
            .await
    }

    /// Answer a permission card on behalf of `origin`. Queued, like every
    /// command: success means the connection has it, not that it took effect —
    /// the first answer wins, and `PermissionResolved` names whose that was.
    pub async fn respond_permission_from(
        &self,
        conn_id: &str,
        request_id: &str,
        option_id: &str,
        origin: PermissionAnswerOrigin,
    ) -> Result<(), AcpError> {
        let cmd_tx = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            conn.cmd_tx.clone()
        };
        cmd_tx
            .send(ConnectionCommand::RespondPermission {
                request_id: request_id.into(),
                option_id: option_id.into(),
                origin,
                reply: None,
            })
            .await
            .map_err(|_| AcpError::ProcessExited)
    }

    /// Cowork fork（调度员代答）：同 [`Self::respond_permission_from`]，但等连接回报
    /// 这次回答有没有生效。`Ok(false)`：这张卡已经被别人（用户点了按钮等）答掉了、
    /// 或者不在了，这次什么都没答。
    pub async fn respond_permission_confirmed(
        &self,
        conn_id: &str,
        request_id: &str,
        option_id: &str,
        origin: PermissionAnswerOrigin,
    ) -> Result<bool, AcpError> {
        let cmd_tx = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            conn.cmd_tx.clone()
        };
        let (reply, landed) = tokio::sync::oneshot::channel();
        cmd_tx
            .send(ConnectionCommand::RespondPermission {
                request_id: request_id.into(),
                option_id: option_id.into(),
                origin,
                reply: Some(reply),
            })
            .await
            .map_err(|_| AcpError::ProcessExited)?;
        match tokio::time::timeout(std::time::Duration::from_secs(30), landed).await {
            Ok(Ok(landed)) => Ok(landed),
            // 连接没处理就收了：这次没答上。
            Ok(Err(_)) => Ok(false),
            Err(_) => Err(AcpError::protocol(
                "the connection did not confirm the permission answer within 30s".to_string(),
            )),
        }
    }

    /// Fork the agent's session and persist the result in one backend call
    /// (#2592): the current row keeps its id and the pre-fork session S1, a
    /// new row is inserted for the forked session S2 with a `[Fork]` title
    /// prefix, and the connection (which now runs S2) is re-linked to that new
    /// row. The wire `ForkResultInfo` carries `forked_conversation_id` so the
    /// frontend can move the open tab onto the fork.
    pub async fn fork_session(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        // Caller-supplied linkage for a connection that resumed a historical
        // conversation but hasn't sent a prompt through it yet. Such a
        // connection is bound to its session via `session_id` (resume) but its
        // conversation ROW isn't linked until the first prompt fires
        // `ConversationLinked` (see `send_prompt_linked`). A fork-send forks
        // BEFORE that first prompt, so without adopting the row here the fork
        // would reject as unlinked. Ignored when the connection is already
        // linked (the common new-conversation-then-fork path), and both must be
        // `Some` to link (a `conversation_id` needs its `folder_id`, mirroring
        // `send_prompt_linked`'s Branch A contract).
        link_conversation_id: Option<i32>,
        link_folder_id: Option<i32>,
        // Fork at this rendered turn instead of at the tail ("fork from here").
        // Resolved to an agent-specific `ForkPoint` below.
        fork_from_turn_id: Option<String>,
    ) -> Result<ForkResultInfo, AcpError> {
        let (state_arc, cmd_tx, emitter) = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            (
                conn.state.clone(),
                conn.cmd_tx.clone(),
                conn.emitter.clone(),
            )
        };

        // Serialize the fork against concurrent prompts on this connection via
        // the same per-connection `prompt_lock` that `send_prompt`/
        // `send_prompt_linked` hold. A fork re-points the live session, so a
        // prompt must never start a turn underneath it. The lock is held for the
        // WHOLE operation (gate check → enqueue → protocol round-trip →
        // persistence); because the LOCK (not a flag) provides the exclusion,
        // the fork never SETS `turn_in_flight`, so there is no flag a dropped
        // future could strand and no window where a prompt's side effects (row
        // create / InProgress) commit only to lose the gate to a fork and roll
        // back to `Cancelled`.
        let prompt_lock = self.clone_prompt_lock(conn_id).await?;
        let prompt_guard = prompt_lock.lock_owned().await;

        // Link the conversation row on demand, under the prompt lock so it
        // can't race a concurrent first prompt. A conversation opened from
        // history resumes via `session_id`, but its row is bound to the
        // connection only when the first prompt fires `ConversationLinked`;
        // fork-send forks first, so adopt the caller-supplied row here (the
        // same existing-row path as `send_prompt_linked` Branch A). No-op when
        // already linked, or when the caller didn't supply both ids (the check
        // below then rejects, unchanged).
        if state_arc.read().await.conversation_id.is_none() {
            if let (Some(cid), Some(fid)) = (link_conversation_id, link_folder_id) {
                emit_with_state(
                    &state_arc,
                    &emitter,
                    AcpEvent::ConversationLinked {
                        conversation_id: cid,
                        folder_id: fid,
                        parent_conversation_id: None,
                        parent_tool_use_id: None,
                    },
                )
                .await;
            }
        }

        // Fork requires a linked conversation row — it keeps the pre-fork
        // history and the fork row copies its title, folder and tags. Without
        // a current row, fork would either orphan S1 or violate the
        // no-pre-prompt-row invariant.
        let conversation_id = state_arc.read().await.conversation_id.ok_or_else(|| {
            AcpError::protocol("fork_session requires a linked conversation row".to_string())
        })?;

        // Resolve the fork point BEFORE the cancellation shield below: this is
        // a read-only parse, so a caller that disappears here has changed
        // nothing. A historical Codex point must not silently select a later tail.
        let fork_point = match fork_from_turn_id {
            None => None,
            Some(turn_id) => {
                let agent_type = state_arc.read().await.agent_type;
                match crate::commands::conversations::get_folder_conversation_with_text(
                    &db.conn,
                    conversation_id,
                    crate::parsers::codex::CodexText::Fork,
                )
                .await
                {
                    Ok((detail, _)) => {
                        let point = crate::acp::fork::requested_fork_point(
                            &detail.turns,
                            &turn_id,
                            agent_type,
                        )?;
                        if point.is_none() {
                            tracing::info!(
                                connection_id = %conn_id,
                                turn_id = %turn_id,
                                agent = %agent_type,
                                "[ACP] no fork point for this turn; forking at the tail"
                            );
                        }
                        point
                    }
                    Err(e) => {
                        // A historical Codex point refuses rather than tail-forks;
                        // say why it could not be located, not just that it wasn't.
                        let point =
                            crate::acp::fork::requested_fork_point(&[], &turn_id, agent_type)
                                .map_err(|_| {
                                    AcpError::protocol(format!(
                                        "Cannot read the conversation to locate the selected \
                                         Codex fork point {turn_id}: {e}"
                                    ))
                                })?;
                        tracing::warn!(
                            connection_id = %conn_id,
                            turn_id = %turn_id,
                            "[ACP] could not read the conversation to resolve a fork point \
                             ({e}); forking at the tail"
                        );
                        point
                    }
                }
            }
        };

        // Reject if a turn is already in flight. `prompt_lock` is FREE between a
        // prompt's enqueue and its `TurnComplete` (it is released the moment the
        // command is queued), so the lock alone can't catch a turn the loop is
        // mid-processing — only the gate can. We CHECK the gate (bouncing with
        // `TurnInProgress` so the caller re-queues) under the prompt lock, where
        // the loop is the only writer and the value can't flip to true
        // underneath us, but we never SET it: not setting the gate is precisely
        // why a dropped fork can't wedge the connection.
        if state_arc.read().await.turn_in_flight {
            tracing::debug!(
                connection_id = %conn_id,
                "[ACP] fork rejected: a turn is already in flight"
            );
            return Err(AcpError::TurnInProgress);
        }

        // CANCELLATION SHIELD. Up to here the fork is side-effect-free: if THIS
        // future is dropped now (e.g. an HTTP client disconnecting mid-fork), the
        // `prompt_guard` drops and nothing happened. But the instant we enqueue
        // `ConnectionCommand::Fork`, the connection loop executes the agent
        // `session/fork` and re-points the live session to S2 REGARDLESS of
        // whether this caller survives — `handle_fork_or_exit` ignores a dead
        // reply channel and still attaches + emits `SessionStarted{S2}`. So the
        // DB persistence (the `[Fork]` row holding S2, and re-linking the
        // connection to it) must NOT be tied to this future; otherwise a dropped
        // caller would strand the live session on S2 with no row owning it.
        // We run enqueue → reply → persist → emit in a DETACHED task that OWNS
        // the `prompt_guard`: dropping this future no longer aborts the
        // persistence — it runs to completion and only then releases the lock.
        // We await the task's handle purely to hand the result back to a live
        // caller; the result is harmlessly discarded if the caller is gone.
        let db_conn = db.conn.clone();
        let conn_id_for_task = conn_id.to_string();
        let handle = tokio::spawn(async move {
            // Holding the owned guard for the whole task is what shields the
            // persistence from caller cancellation.
            let _prompt_guard = prompt_guard;
            let outcome: Result<ForkResultInfo, AcpError> = async {
                // #2592：从发出 `Fork` 起，lifecycle 收到的 `SessionStarted{S2}`
                // 不再绑到原会话的行上（见 `SessionState::fork_persisting`）。
                // 连接改挂到分叉行以后才放开；写库失败时不放开：连接马上会被
                // `fork_unsynced` 关掉，原会话的行不能被它改到 S2 上。
                state_arc.write().await.fork_persisting = true;
                // Protocol-only round trip — no DB writes inside the loop.
                let protocol_result = async {
                    let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
                    cmd_tx
                        .send(ConnectionCommand::Fork {
                            fork_point,
                            reply: reply_tx,
                        })
                        .await
                        .map_err(|_| AcpError::ProcessExited)?;
                    reply_rx
                        .await
                        .map_err(|_| AcpError::protocol("Fork reply channel closed".to_string()))?
                }
                .await;
                let protocol_result = match protocol_result {
                    Ok(r) => r,
                    Err(e) => {
                        // 没分出去，连接还在原来的会话上。
                        state_arc.write().await.fork_persisting = false;
                        return Err(e);
                    }
                };

                let forked_session_id = protocol_result.forked_session_id;
                let original_session_id = protocol_result.original_session_id;

                // 协议已经换到新会话，写库却失败了：连接和行对不上。先打标记再返回错误，
                // 标记在放开 `prompt_guard` 之前打上，调用方离开了也拒发
                // （`fork_unsynced`，dodoer #2350）。上面 `Fork` 没发出去、回包失败时
                // 连接还在旧会话上，不打标记。
                let (fork_id, fork_folder_id) = match Self::persist_fork_outcome(
                    &db_conn,
                    conversation_id,
                    forked_session_id.clone(),
                )
                .await
                {
                    Ok(ids) => ids,
                    Err(e) => {
                        fork_unsynced::mark(&conn_id_for_task);
                        return Err(e);
                    }
                };

                // The connection now runs S2, which the fork row owns: re-link
                // it there (still under `prompt_lock`, so the next prompt is
                // filed on the fork), then let the lifecycle subscriber bind
                // again — a late `SessionStarted{S2}` is now an idempotent
                // no-op on the fork row.
                emit_with_state(
                    &state_arc,
                    &emitter,
                    AcpEvent::ConversationLinked {
                        conversation_id: fork_id,
                        folder_id: fork_folder_id,
                        parent_conversation_id: None,
                        parent_tool_use_id: None,
                    },
                )
                .await;
                state_arc.write().await.fork_persisting = false;

                // A brand-new fork row exists that the rest of the system never
                // sees otherwise; broadcast it (and the original, whose live
                // connection just left) on `conversation://changed` so every
                // client converges without a manual refresh.
                crate::commands::conversations::emit_conversation_upsert(
                    &emitter,
                    &db_conn,
                    conversation_id,
                )
                .await;
                crate::commands::conversations::emit_conversation_upsert(
                    &emitter, &db_conn, fork_id,
                )
                .await;

                Ok(ForkResultInfo {
                    forked_session_id,
                    original_session_id,
                    forked_conversation_id: fork_id,
                })
            }
            .await;
            // Surface failures even when the caller is gone (the detached task's
            // Result would otherwise be dropped silently).
            if let Err(ref e) = outcome {
                tracing::error!("[ACP][ERROR] fork persistence failed (conn={conn_id_for_task}): {e}");
            }
            outcome
        });

        match handle.await {
            Ok(result) => {
                // 分叉没存上的连接在这里关掉，前端按行里的旧会话重新连上。
                fork_unsynced::settle(self, conn_id).await;
                result
            }
            Err(join_err) => {
                tracing::error!(
                    "[ACP][ERROR] fork persistence task did not complete (conn={conn_id}): \
                     {join_err}"
                );
                Err(AcpError::protocol(format!(
                    "fork persistence task did not complete: {join_err}"
                )))
            }
        }
    }

    /// Persist the fork (#2592): the current row stays exactly as it is — same
    /// id, still bound to the pre-fork session S1, same title — and a NEW row
    /// is inserted for the forked session S2 under a locked `[Fork]` title.
    /// Returns `(fork_row_id, folder_id)`; the caller re-links the connection
    /// (which now runs S2) to the fork row.
    ///
    /// Why the original keeps its row: Cowork's shares, comments and read
    /// marks, the mind-map categories and anything else keyed by the
    /// conversation's numeric id all belong to the conversation the user
    /// forked FROM. Upstream's layout (re-point the current row at S2, insert
    /// a sibling for S1) moved every one of them onto the fork.
    ///
    /// The `[Fork] ` title is locked: no parser derives it from a transcript,
    /// so on an unlocked row the per-turn auto-title backfill would replace it
    /// with the session-file title on the next detail load and both rows would
    /// wear the same name. A titleless row writes no title and stays unlocked,
    /// so the backfill can still give the fork its first name.
    ///
    /// The transaction is deliberately WRITE-FIRST. SeaORM's SQLite backend
    /// always opens a transaction with a plain (deferred) `BEGIN`, so a
    /// transaction that LED with the `SELECT` of the current row would take a
    /// read snapshot first; if another pooled connection commits a write before
    /// this transaction's INSERT, SQLite can't promote that stale snapshot to a
    /// writer and fails with `SQLITE_BUSY_SNAPSHOT` (code 517, "database is
    /// locked"), which `busy_timeout` does not retry. So the FIRST statement is
    /// a self-assigning write on the current row (`updated_at = updated_at`:
    /// it claims the writer lock without floating the original to the top of
    /// "recent"), and only THEN is the row read — under the held lock, so the
    /// title/metadata the fork copies can't be a stale snapshot that a
    /// concurrent rename/soft-delete already superseded.
    ///
    /// The claim is filtered on `deleted_at IS NULL`: forking a soft-deleted
    /// conversation would otherwise bring it back as a visible fork, so a claim
    /// that matches no LIVE row aborts the whole fork without writing anything.
    async fn persist_fork_outcome(
        db_conn: &DatabaseConnection,
        conversation_id: i32,
        forked_session_id: String,
    ) -> Result<(i32, i32), AcpError> {
        use sea_orm::sea_query::Expr;
        use sea_orm::{ColumnTrait, QueryFilter};

        db_conn
            .transaction::<_, (i32, i32), sea_orm::DbErr>(|txn| {
                Box::pin(async move {
                    let now = chrono::Utc::now();

                    // WRITE FIRST — see the fn doc.
                    let claimed = conversation::Entity::update_many()
                        .col_expr(
                            conversation::Column::UpdatedAt,
                            Expr::col(conversation::Column::UpdatedAt).into(),
                        )
                        .filter(conversation::Column::Id.eq(conversation_id))
                        .filter(conversation::Column::DeletedAt.is_null())
                        .exec(txn)
                        .await?;
                    if claimed.rows_affected == 0 {
                        return Err(sea_orm::DbErr::Custom(format!(
                            "conversation {conversation_id} not found or already deleted"
                        )));
                    }

                    // Read UNDER the write lock (see the fn doc).
                    let current = conversation::Entity::find_by_id(conversation_id)
                        .one(txn)
                        .await?
                        .ok_or_else(|| {
                            sea_orm::DbErr::Custom(format!(
                                "conversation {conversation_id} not found"
                            ))
                        })?;

                    // Some live row already holds S2 (defensive: the lifecycle
                    // subscriber no longer binds S2 while a fork persists, see
                    // `SessionState::fork_persisting`). Adopt it as the fork
                    // rather than INSERT a duplicate, which the UNIQUE index
                    // over `(external_id, agent_type)` would refuse — rolling
                    // back the whole fork.
                    if let Some(existing) = conversation::Entity::find()
                        .filter(conversation::Column::ExternalId.eq(forked_session_id.clone()))
                        .filter(conversation::Column::AgentType.eq(current.agent_type.clone()))
                        .filter(conversation::Column::Id.ne(conversation_id))
                        .filter(conversation::Column::DeletedAt.is_null())
                        .one(txn)
                        .await?
                    {
                        return Ok((existing.id, existing.folder_id));
                    }

                    // Strip any `[Fork]` prefix tolerantly (spaced and no-space
                    // variants) so a re-fork doesn't stack prefixes. None title
                    // stays None.
                    let clean_title: Option<String> = current.title.as_ref().map(|t| {
                        t.strip_prefix("[Fork]")
                            .map(str::trim_start)
                            .unwrap_or(t.as_str())
                            .to_string()
                    });
                    let fork_title = clean_title.map(|clean| format!("[Fork] {clean}"));
                    let fork_title_locked = fork_title.is_some();
                    // The fork stays in the original's sidebar group (a forked
                    // chat stays a chat). `Delegate` is unreachable here —
                    // children are never forked from the UI — but the invariant
                    // `delegate ⟺ parent_id set` wins, so it degrades to
                    // `Regular`.
                    let fork_kind = match current.kind {
                        ConversationKind::Delegate => ConversationKind::Regular,
                        ref kind => kind.clone(),
                    };

                    // No turn runs on the fork yet (a fork is refused while a
                    // turn is in flight), so an `InProgress` the original still
                    // wears is stale and must not make the fork look busy.
                    let fork_status = match current.status {
                        ConversationStatus::InProgress => ConversationStatus::PendingReview,
                        ref status => status.clone(),
                    };

                    // INSERT the fork row. It inherits the original's status
                    // (see above), model, branch, where it was
                    // started (`source`) and the directory its history was
                    // recorded in (`origin_cwd`: the stale-id history fallback
                    // matches on it, and the chat scratch-dir GC keeps a dir
                    // alive while some row remembers it).
                    let fork = conversation::ActiveModel {
                        id: NotSet,
                        folder_id: Set(current.folder_id),
                        title: Set(fork_title),
                        title_locked: Set(fork_title_locked),
                        agent_type: Set(current.agent_type.clone()),
                        status: Set(fork_status),
                        kind: Set(fork_kind),
                        model: Set(current.model.clone()),
                        git_branch: Set(current.git_branch.clone()),
                        external_id: Set(Some(forked_session_id)),
                        parent_id: Set(None),
                        parent_tool_use_id: Set(None),
                        delegation_call_id: Set(None),
                        message_count: Set(0),
                        created_at: Set(now),
                        updated_at: Set(now),
                        deleted_at: Set(None),
                        pinned_at: Set(None),
                        origin_cwd: Set(current.origin_cwd.clone()),
                        assistant_id: Set(None),
                        assistant_snapshot: Set(None),
                        source: Set(current.source.clone()),
                        interrupted_at: Set(None),
                    };
                    let inserted = fork.insert(txn).await?;
                    // The fork starts from the same conversation, so it starts
                    // with the same tags; the original keeps its own.
                    crate::db::service::conversation_tag_service::copy_conversation_tags(
                        txn,
                        conversation_id,
                        inserted.id,
                    )
                    .await?;
                    Ok((inserted.id, inserted.folder_id))
                })
            })
            .await
            .map_err(|e| AcpError::protocol(e.to_string()))
    }

    pub async fn disconnect(&self, conn_id: &str) -> Result<(), AcpError> {
        let removed = {
            // The map lock is held ACROSS the handoff into `draining`, and
            // readers take it in the same order, so an observer can never see
            // the connection in neither place.
            let mut connections = self.connections.lock().await;
            let removed = connections.remove(conn_id);
            if let Some(conn) = &removed {
                self.park_draining(conn).await;
            }
            removed
        };
        if let Some(conn) = removed {
            tracing::info!("[ACP] disconnect connection={}", conn_id);
            self.finish_disconnect(conn_id, conn);
            Ok(())
        } else {
            Err(AcpError::ConnectionNotFound(conn_id.into()))
        }
    }

    /// 连接已经移出表、交给 `draining` 以后的收尾。`disconnect` 和空闲回收共用。
    pub(super) fn finish_disconnect(&self, conn_id: &str, conn: AgentConnection) {
        // A dying process may never report its turn's end.
        crate::agent_turn_files::end_turn(conn_id, false, std::time::SystemTime::now());
        // First: a connection still in its handshake is not reading
        // `cmd_tx`. Cancelled, it stops and drops the receiver instead.
        conn.handshake.cancel();
        // As in `disconnect_by_owner_window`: never waits on a full queue.
        // A loop stuck on something else would otherwise hold the close of
        // this one conversation. The entry, and with it the last sender,
        // goes when `conn` drops below, so a loop that misses the command
        // still ends once it has drained its queue.
        let _ = conn.cmd_tx.try_send(ConnectionCommand::Disconnect);
    }

    /// Remember a connection's child until it is provably finished. Call while
    /// holding the connections lock, immediately after removing the entry.
    async fn park_draining(&self, conn: &AgentConnection) {
        let mut draining = self.draining.lock().await;
        prune_reaped(&mut draining);
        draining.push(DrainingChild {
            agent: conn.agent_type,
            pid: conn.child_pid.clone(),
            parked_at: std::time::Instant::now(),
        });
    }

    /// Every agent that could still be writing to its own files: connected or
    /// prompting, plus any whose connection is gone but whose process is not.
    ///
    /// Taken under the connections lock so the `disconnect` handoff into
    /// `draining` is atomic from here — otherwise a restore could look between
    /// the two and conclude nothing is running.
    pub async fn live_or_draining_agent_names(&self) -> Vec<String> {
        let connections = self.connections.lock().await;
        let mut names = Vec::new();
        for connection in connections.values() {
            let state = connection.state.read().await;
            if matches!(
                state.status,
                ConnectionStatus::Connecting
                    | ConnectionStatus::Connected
                    | ConnectionStatus::Prompting
            ) {
                names.push(connection.agent_type.to_string());
            }
        }
        let mut draining = self.draining.lock().await;
        prune_reaped(&mut draining);
        names.extend(draining.iter().map(|c| c.agent.to_string()));
        names.sort();
        names.dedup();
        names
    }

    /// Probe an agent for the modes / config_options it advertises on a fresh
    /// session, then immediately disconnect. The probe runs with
    /// `EventEmitter::Noop` so no event reaches the desktop webview, the
    /// global `WebEventBroadcaster`, or the `InternalEventBus` — the events
    /// land only in this probe connection's own (unsubscribed) per-connection
    /// stream and in its `SessionState` (which is the read source here).
    ///
    /// Used by the delegation-settings UI to enumerate the options the user
    /// can override, with the guarantee that what the UI shows is exactly
    /// what `codeg-mcp` will pass through to `session/set_config_option`
    /// when a delegation actually fires.
    ///
    /// `preferred_config_values` are applied on the probe session before the
    /// snapshot is read, exactly as a real launch would apply them: an agent
    /// that derives one option's choices from another's value (opencode
    /// re-lists `effort` per selected model) then answers for the user's
    /// selection instead of its own default. A value the agent rejects is
    /// logged and skipped — the snapshot still comes back. Each applied
    /// option itself still reports the agent's own pick as its current value
    /// (see [`report_agent_chosen_values`]).
    ///
    /// Returns `Ok(snapshot)` even when the agent advertises no options
    /// (empty `config_options`, `None` modes) — that's a valid outcome the
    /// UI can render as "this agent has nothing to configure."
    pub async fn probe_agent_options(
        &self,
        agent_type: AgentType,
        working_dir: Option<String>,
        runtime_env: BTreeMap<String, String>,
        preferred_config_values: BTreeMap<String, String>,
    ) -> Result<AgentOptionsSnapshot, AcpError> {
        // Owner window label is informational only (used for
        // disconnect_by_owner_window), but worth being explicit so a probe
        // connection that somehow leaks past the disconnect below is easy to
        // identify in logs / debug snapshots.
        let owner_window = "delegation-probe".to_string();
        // Serialize concurrent probes for the same agent_type. Rapid tab
        // switching in the settings UI would otherwise fan out one real
        // CLI process per click — each one running up to 60s. The mutex
        // bounds this to one in-flight probe per agent type; different
        // agent_types still probe in parallel.
        //
        // The outer `probe_locks` guard MUST be dropped BEFORE the
        // `.lock_owned().await` on the per-agent mutex. If we held it
        // across the await, a probe queued behind another for the SAME
        // agent_type would keep the outer map locked, blocking probes
        // for every OTHER agent_type too — silently turning the
        // per-agent serialization into a global one.
        let per_agent_lock: Arc<tokio::sync::Mutex<()>> = {
            let mut locks = self.probe_locks.lock().await;
            locks
                .entry(agent_type)
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
                .clone()
        };
        let _probe_guard = per_agent_lock.lock_owned().await;
        let requested = preferred_config_values.clone();
        let conn_id = self
            .spawn_agent(
                agent_type,
                working_dir,
                None, // brand-new session — no resume
                runtime_env,
                owner_window,
                EventEmitter::Noop,
                None,
                preferred_config_values,
            )
            .await?;

        // Hold an `Arc<RwLock<SessionState>>` alongside the manager's own
        // entry so the state survives even if the connection task cleans
        // up its map slot mid-handshake. Without this, an agent that
        // errors during Initialize would trigger cleanup before the
        // probe's poll loop sees the `AcpEvent::Error` payload, and
        // `wait_for_session_options` would surface the unhelpful
        // `ConnectionNotFound` instead of the agent's own error text.
        let state_arc = self.get_state(&conn_id).await;

        // Generous timeout because some agents (Gemini in particular) take
        // 8-10s just to answer Initialize before session/new can even start;
        // a tight cap here would consistently return an empty snapshot and
        // make the settings UI claim those agents have nothing to configure.
        // Matches the per-step Initialize timeout in `connection.rs`.
        let probe_timeout = Duration::from_secs(60);
        let raw_snapshot = self.wait_for_session_options(&conn_id, probe_timeout).await;

        // If the wait errored, prefer the agent's own captured error
        // message over the generic ProbeTimedOut / ConnectionNotFound —
        // an agent that died on Initialize already explained why.
        let snapshot = match raw_snapshot {
            Ok(s) => {
                let (pinned, asserted, agent_chosen) = match state_arc.as_ref() {
                    Some(state) => {
                        let guard = state.read().await;
                        (
                            guard.env_pinned_config_option_ids.clone(),
                            guard.asserted_config_values.clone(),
                            guard.agent_chosen_config_values.clone(),
                        )
                    }
                    None => (Vec::new(), BTreeMap::new(), BTreeMap::new()),
                };
                Ok(finish_probe_snapshot(
                    s,
                    agent_type,
                    &pinned,
                    &requested,
                    &asserted,
                    &agent_chosen,
                ))
            }
            Err(wait_err) => {
                let captured = if let Some(state) = state_arc.as_ref() {
                    state.read().await.last_error.clone()
                } else {
                    None
                };
                Err(match captured {
                    Some(err) => AcpError::protocol(err.message),
                    None => wait_err,
                })
            }
        };

        // Always disconnect — including on Err — so a failed probe doesn't
        // leak an agent process. Ignore disconnect errors (best-effort
        // cleanup; the agent will exit when its stdio is dropped anyway).
        let _ = self.disconnect(&conn_id).await;
        snapshot
    }

    /// Poll a connection's `SessionState` until the agent signals it has
    /// finished publishing its initial selectors (`SelectorsReady`), then
    /// give a small grace window for any tightly-following follow-up updates
    /// before snapshotting. Waiting on `selectors_ready` — not just
    /// `config_options.is_some()` — matters because some agents emit an
    /// empty `SessionConfigOptions` first and then push the real options
    /// in a subsequent update; returning on the first `Some(vec![])` would
    /// race ahead of those updates and report the agent as having nothing
    /// to configure.
    ///
    /// The `SessionConfigOptions` / `SelectorsReady` ACP events populate
    /// `SessionState` via `apply_event` regardless of which `EventEmitter`
    /// variant the connection uses — that's why the probe can rely on
    /// `Noop` and still observe the values here.
    ///
    /// Returns `AcpError::ProbeTimedOut` when the timeout elapses without
    /// `selectors_ready` ever flipping to `true`. Distinguishing that case
    /// from a clean "ready with no options" snapshot lets the UI tell the
    /// user "the agent never published its options — retry" instead of
    /// silently claiming the agent has nothing to configure.
    async fn wait_for_session_options(
        &self,
        conn_id: &str,
        timeout: Duration,
    ) -> Result<AgentOptionsSnapshot, AcpError> {
        let start = std::time::Instant::now();
        let poll_interval = Duration::from_millis(50);
        // Grace window between `selectors_ready` flipping true and the
        // snapshot we return. Lets a stragging `ConfigOptionUpdate` that
        // an agent emits in the same tick land before we read.
        let grace_period = Duration::from_millis(500);
        let mut selectors_ready_at: Option<std::time::Instant> = None;
        loop {
            let (
                config_options,
                modes,
                available_commands,
                prompt_capabilities,
                selectors_ready,
            ) = {
                let conns = self.connections.lock().await;
                let conn = conns
                    .get(conn_id)
                    .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
                let s = conn.state.read().await;
                (
                    s.config_options.clone(),
                    s.modes.clone(),
                    s.available_commands.clone(),
                    s.prompt_capabilities.clone(),
                    s.selectors_ready,
                )
            };
            if selectors_ready {
                let ready_at = *selectors_ready_at.get_or_insert_with(std::time::Instant::now);
                if ready_at.elapsed() >= grace_period {
                    // Commands ride along from the same probe session (the grace
                    // window lets a late `available_commands` land before we read).
                    return Ok(AgentOptionsSnapshot {
                        modes,
                        config_options: config_options.unwrap_or_default(),
                        available_commands,
                        prompt_capabilities,
                        // Filled by the probe, against this same snapshot.
                        unapplied_config_ids: Vec::new(),
                    });
                }
            }
            if start.elapsed() >= timeout {
                return Err(AcpError::ProbeTimedOut);
            }
            tokio::time::sleep(poll_interval).await;
        }
    }

    pub async fn disconnect_by_owner_window(&self, owner_window_label: &str) -> usize {
        let cmd_txs = {
            let mut connections = self.connections.lock().await;
            let ids: Vec<String> = connections
                .iter()
                .filter_map(|(id, conn)| {
                    if conn.owner_window_label == owner_window_label {
                        Some(id.clone())
                    } else {
                        None
                    }
                })
                .collect();

            let mut txs = Vec::with_capacity(ids.len());
            for id in ids {
                if let Some(conn) = connections.remove(&id) {
                    crate::agent_turn_files::end_turn(&id, false, std::time::SystemTime::now());
                    // Same handoff as `disconnect`: closing a window leaves
                    // the agents exiting, not exited.
                    self.park_draining(&conn).await;
                    conn.handshake.cancel();
                    txs.push(conn.cmd_tx);
                }
            }
            txs
        };

        // Never waits on a full queue: a closing window holds the main thread
        // for this. The sender drops with the entry, so a loop that misses
        // the command still ends when its queue closes.
        let disconnected = cmd_txs.len();
        for cmd_tx in cmd_txs {
            let _ = cmd_tx.try_send(ConnectionCommand::Disconnect);
        }
        tracing::info!(
            "[ACP] disconnect by owner window owner_window={} count={}",
            owner_window_label, disconnected
        );
        disconnected
    }

    /// End every live connection bound to `conversation_id` and report how many
    /// there were. Called when the conversation is deleted: that is the user
    /// saying they are done with it, so the agent working on it goes too —
    /// including one a closed tab deliberately left running because it still
    /// had work in flight (a background task, Remote Control), which nothing
    /// could otherwise reach again. Covers every client, not only the one that
    /// deleted it.
    /// #3535：对话 `conversation_id` 刚被 `keep` 这条连接拆分过、现在绑的是
    /// `session`。断掉还挂在这条对话上、会话不是 `session` 的别的连接：它们拿着的
    /// 旧会话已经归拆出的那一行，再往上面发消息会落进那一行的记录。
    /// 正在跑一轮的不断（断了会杀掉那一轮），只记一条日志。返回断掉了几条。
    pub(crate) async fn drop_connections_left_on_a_released_session(
        &self,
        conversation_id: i32,
        keep: &str,
        session: &str,
    ) -> usize {
        // 和 `disconnect_by_conversation_id` 一样：先放掉表锁再读各连接的 state。
        let others: Vec<_> = {
            let conns = self.connections.lock().await;
            conns
                .iter()
                .filter(|(id, _)| id.as_str() != keep)
                .map(|(id, conn)| (id.clone(), conn.state.clone()))
                .collect()
        };
        let mut dropped = 0;
        for (id, state) in others {
            let (stale, running) = {
                let s = state.read().await;
                (
                    s.conversation_id == Some(conversation_id)
                        && s.external_id.as_deref() != Some(session),
                    s.turn_in_flight || s.status == ConnectionStatus::Prompting,
                )
            };
            if !stale {
                continue;
            }
            if running {
                tracing::warn!(
                    conversation_id,
                    connection_id = %id,
                    "[ACP] a connection on the released session is still running a turn; kept"
                );
                continue;
            }
            if self.disconnect(&id).await.is_ok() {
                dropped += 1;
            }
        }
        if dropped > 0 {
            tracing::warn!(
                conversation_id,
                kept_connection = %keep,
                count = dropped,
                "[ACP] dropped connections left on a session the split released"
            );
        }
        dropped
    }

    pub async fn disconnect_by_conversation_id(&self, conversation_id: i32) -> usize {
        // Read each state after letting go of the map, as `connections_of_cli_run`
        // does: never wait on a state lock while holding the map lock.
        let all: Vec<_> = {
            let conns = self.connections.lock().await;
            conns
                .iter()
                .map(|(id, conn)| (id.clone(), conn.state.clone()))
                .collect()
        };
        let mut disconnected = 0;
        for (id, state) in all {
            if state.read().await.conversation_id != Some(conversation_id) {
                continue;
            }
            if self.disconnect(&id).await.is_ok() {
                disconnected += 1;
            }
        }
        if disconnected > 0 {
            tracing::info!(
                "[ACP] disconnect by deleted conversation conversation_id={} count={}",
                conversation_id,
                disconnected
            );
        }
        disconnected
    }

    /// End every live connection running `agent_type` and report how many there
    /// were, not returning until this agent's processes — the ones just ended
    /// AND any it already had exiting — have been put past running, as far as
    /// the OS lets that be established ([`kill_tree_and_wait`] is precise about
    /// where that stops).
    ///
    /// Added for the Antigravity sign-out, and the reason is the shape of that
    /// agent's credential store rather than anything about connections. An
    /// Antigravity process caches its OAuth credentials in memory and writes
    /// them back to the keychain (or token file) on every silent refresh,
    /// behind a lock that is per-PROCESS. So a connection still running while
    /// the credential is cleared will, at its next token expiry, helpfully
    /// restore the account the user just signed out of — or overwrite the one
    /// they signed in as afterwards.
    ///
    /// That is why this borrows [`Self::disconnect_all`]'s shape rather than
    /// [`Self::disconnect_by_owner_window`]'s, despite reading like the latter.
    /// The caller needs "those processes are gone", not "those processes were
    /// asked to go", and it differs from the shutdown backstop in the two ways
    /// that follow from exactly that:
    ///
    /// - It sweeps the `draining` list, not just the map. A connection an
    ///   earlier `disconnect` (or a closed window) already removed is invisible
    ///   in the map while its process is still exiting — and that process holds
    ///   the same in-memory credential. Only `draining` knows about it, and
    ///   nothing else would ever kill it.
    /// - It waits for each process to be past acting, escalating to `SIGKILL`;
    ///   see [`kill_tree_and_wait`] for what that does and does not establish.
    ///   `kill_tree` on its own returns as soon as `SIGTERM` is delivered, and
    ///   `SIGTERM` can be caught or ignored, so its return says nothing about
    ///   whether the agent is still there to write the credential back.
    ///
    /// Everything `disconnect_all` says about `try_send`, about sleeping the
    /// WHOLE grace window, and about loading each pid only afterwards applies
    /// verbatim. In particular the pid must not be read early: a connection
    /// still `Connecting` reads zero now and publishes a live pid moments later,
    /// and that is exactly the child that would go on to rewrite the credential.
    ///
    /// The return value counts the LIVE connections ended, not the processes
    /// swept — a drainer was disconnected by whoever parked it, and counting it
    /// again here would report a teardown that did not happen. A pid the sweep
    /// could not settle is logged, not raised. On unix that means `kill(2)`
    /// answered something other than `ESRCH` — in practice `EPERM`, i.e. that
    /// pid is not ours to signal, which points at a recycled number rather than
    /// a surviving agent, though it does not prove either. Weighed against
    /// refusing to return on it, which would strand the sign-out in exactly the
    /// dead end it exists to undo: the agent restoring a credential costs the
    /// user another press of the button, and never signing out costs them the
    /// account.
    ///
    /// Callers that need no new connection to appear behind them must hold
    /// [`Self::lock_out_new_connections`] BEFORE calling, as `disconnect_all`'s
    /// shutdown caller does by construction.
    pub async fn disconnect_by_agent_type(&self, agent_type: AgentType) -> usize {
        let cmd_txs: Vec<tokio::sync::mpsc::Sender<ConnectionCommand>> = {
            let mut connections = self.connections.lock().await;
            let ids: Vec<String> = connections
                .iter()
                .filter(|(_, conn)| conn.agent_type == agent_type)
                .map(|(id, _)| id.clone())
                .collect();

            let mut txs = Vec::with_capacity(ids.len());
            for id in ids {
                if let Some(conn) = connections.remove(&id) {
                    crate::agent_turn_files::end_turn(&id, false, std::time::SystemTime::now());
                    // Same handoff as every other teardown: the entry goes
                    // immediately, so the child is parked as draining to stay
                    // visible while it exits — and, here, to be swept below.
                    self.park_draining(&conn).await;
                    conn.handshake.cancel();
                    txs.push(conn.cmd_tx);
                }
            }
            txs
        };

        let disconnected = cmd_txs.len();
        for cmd_tx in &cmd_txs {
            let _ = cmd_tx.try_send(ConnectionCommand::Disconnect);
        }
        tracing::info!(
            "[ACP] disconnect by agent type agent={:?} count={}",
            agent_type, disconnected
        );

        // Every child that could still be running as this agent: the ones just
        // parked above AND the ones an earlier teardown left draining. Cells,
        // not pids — each pid is loaded at the last possible moment, inside the
        // sweep.
        let pid_cells: Vec<Arc<std::sync::atomic::AtomicU32>> = {
            let mut draining = self.draining.lock().await;
            prune_reaped(&mut draining);
            draining
                .iter()
                .filter(|c| c.agent == agent_type)
                .map(|c| c.pid.clone())
                .collect()
        };
        if pid_cells.is_empty() {
            return disconnected;
        }

        tokio::time::sleep(DISCONNECT_ALL_GRACE).await;

        match tokio::task::spawn_blocking(move || {
            pid_cells
                .iter()
                .filter(|cell| !kill_tree_and_wait(cell))
                .count()
        })
        .await
        {
            Ok(0) => {}
            Ok(unconfirmed) => tracing::warn!(
                "[ACP] disconnect by agent type agent={:?}: {} process(es) could not be confirmed gone",
                agent_type, unconfirmed
            ),
            // Only reachable if the sweep panicked or the runtime is shutting
            // down under it. Nothing to retry against — but it must not pass
            // silently for "everything was confirmed".
            Err(e) => tracing::warn!(
                "[ACP] disconnect by agent type agent={:?}: sweep did not finish: {e}",
                agent_type
            ),
        }

        disconnected
    }

    /// Disconnect every connection, then hard-kill any surviving agent process
    /// trees as a shutdown backstop.
    ///
    /// The graceful path (send `Disconnect` → the connection driver thread
    /// breaks its command loop → `run_connection` unwinds →
    /// `acp::agent_process`'s `ChildGuard::drop` runs `kill_tree`) is enough on its own
    /// *when it gets to run*. It doesn't at process exit: `run_connection` is
    /// driven on a dedicated `std::thread` (see `spawn_agent`), and when the
    /// quit handler returns the process terminates those threads
    /// mid-flight — often before the driver reaches `ChildGuard::drop` — so the
    /// agent CLI (and its own children, e.g. MCP servers / a forked `node`) is
    /// reparented and lingers until it independently notices its stdin EOF
    /// (~30s for Claude Code / node).
    ///
    /// So: fire every `Disconnect`, give the graceful path a short grace window,
    /// then synchronously `kill_tree` whatever is still running.
    ///
    /// 兜底用 [`kill_tree_and_wait`]：先 SIGTERM，不理的半秒后补 SIGKILL，连
    /// 子进程一起。兜底的对象也包括 `draining` 里还活着的（之前关掉、还没退干净
    /// 的智能体）；连接表是空的但 `draining` 里有活的时候照样等宽限期再清，两样
    /// 都没有才直接返回。返回值仍是这次从连接表里断开了几个连接。
    ///
    /// What the window actually buys is NOT a gentler death for the agent — the
    /// graceful path ends in the same `kill_tree` — it is time for the driver
    /// thread's own post-loop cleanup (delegation-token revoke, `cancel_by_parent`
    /// for delegations / questions / plan approvals), which at quit previously
    /// got no time at all.
    ///
    /// Each pid is read from its live cell as late as possible — after the
    /// window, inside the kill loop — never from an up-front snapshot. That is
    /// load-bearing in both directions:
    /// - A connection whose process was reaped during the window has already
    ///   had its cell zeroed by the `on_exit` callback, so the backstop skips it
    ///   instead of `kill_tree`-ing a pid the OS may have recycled onto an
    ///   unrelated process tree. A connection that merely *ended* keeps its pid
    ///   and still gets swept — `ChildGuard::drop` signals without waiting, so
    ///   "the driver returned" is not "the agent is gone".
    /// - A connection whose child spawned *after* quit began (still `Connecting`
    ///   when the map was drained) publishes its pid into the same cell, so the
    ///   backstop still reaches it — an up-front snapshot would read `0` and
    ///   leak exactly the orphan this exists to kill.
    ///
    /// Only pids this manager spawned (and their descendants) are touched;
    /// `child_pid == 0` (never spawned, already finished, or a test/viewer entry
    /// that owns no process) is skipped.
    pub async fn disconnect_all(&self) -> usize {
        let handles: Vec<(
            tokio::sync::mpsc::Sender<ConnectionCommand>,
            Arc<std::sync::atomic::AtomicU32>,
        )> = {
            let mut connections = self.connections.lock().await;
            connections
                .drain()
                .map(|(id, conn)| {
                    crate::agent_turn_files::end_turn(&id, false, std::time::SystemTime::now());
                    conn.handshake.cancel();
                    (conn.cmd_tx, conn.child_pid)
                })
                .collect()
        };
        let disconnected = handles.len();
        // `try_send`, not `send().await`: this is the shutdown path, and the
        // backstop below is only reachable if every send returns. A connection
        // whose command queue is full (32 deep) would otherwise park the whole
        // quit here — precisely the wedged connection whose tree most needs
        // killing. A dropped `Disconnect` just means that connection skips the
        // graceful path and gets hard-killed instead.
        for (cmd_tx, _) in &handles {
            let _ = cmd_tx.try_send(ConnectionCommand::Disconnect);
        }
        tracing::info!("[ACP] disconnect_all count={}", disconnected);

        // 兜底的对象：刚断开的这些，加上早一步被 `disconnect` 掉（比如关了
        // 标签）、还在 `draining` 里没退干净的——连接表里已经看不到它们了。
        let mut pid_cells: Vec<Arc<std::sync::atomic::AtomicU32>> =
            handles.into_iter().map(|(_, pid)| pid).collect();
        {
            let mut draining = self.draining.lock().await;
            prune_reaped(&mut draining);
            pid_cells.extend(
                draining
                    .iter()
                    .filter(|c| c.pid.load(std::sync::atomic::Ordering::SeqCst) != 0)
                    .map(|c| c.pid.clone()),
            );
        }
        // 智能体已经收尸、按标记收尾还在后台跑的，也得在下面收完：程序一退出，
        // 后台任务就没了。
        if pid_cells.is_empty() && !has_pending_marker_sweeps() {
            return disconnected;
        }

        // Grace window: let the drivers unwind and run their own cleanup.
        tokio::time::sleep(DISCONNECT_ALL_GRACE).await;

        // Backstop: hard-kill whatever is still running — SIGTERM, then SIGKILL
        // for a tree that ignores it (`kill_tree_and_wait`), one at a time.
        // Runs on a blocking thread so the synchronous kills don't stall the
        // async runtime while a `block_on(disconnect_all())` shutdown caller
        // waits on it. The pid is loaded inside, after the window — see the
        // doc comment.
        match tokio::task::spawn_blocking(move || {
            let unconfirmed = pid_cells
                .iter()
                .filter(|cell| !kill_tree_and_wait(cell))
                .count();
            finish_pending_marker_sweeps_blocking(ESCALATE_TO_SIGKILL_AFTER);
            unconfirmed
        })
        .await
        {
            Ok(0) => {}
            Ok(unconfirmed) => tracing::warn!(
                "[ACP] disconnect_all: {unconfirmed} process(es) could not be confirmed gone"
            ),
            Err(e) => tracing::warn!("[ACP] disconnect_all: sweep did not finish: {e}"),
        }

        disconnected
    }

    /// Block new connections from being established until the returned guard
    /// is dropped. The caller must enumerate live connections only AFTER
    /// holding this, never before.
    pub async fn lock_out_new_connections(
        &self,
    ) -> tokio::sync::OwnedRwLockWriteGuard<()> {
        self.external_restore_lock.clone().write_owned().await
    }

    pub async fn list_connections(&self) -> Vec<ConnectionInfo> {
        // Status comes from the shared SessionState: the connection driver
        // publishes every transition there (`emit_with_state`), and snapshots
        // and event consumers read the same field. Copy the state handles
        // while holding the map lock, then read them after releasing it, so
        // one connection's busy writer cannot stall the map for everyone.
        let entries = {
            let connections = self.connections.lock().await;
            connections
                .values()
                .map(|connection| {
                    (
                        connection.id.clone(),
                        connection.agent_type,
                        Arc::clone(&connection.state),
                    )
                })
                .collect::<Vec<_>>()
        };

        let mut result = Vec::with_capacity(entries.len());
        for (id, agent_type, state) in entries {
            result.push(ConnectionInfo {
                id,
                agent_type,
                status: state.read().await.status.clone(),
            });
        }
        result
    }

    /// 本进程每个连接绑定的对话 id（没绑对话的连接跳过）。退出时只标这些对话「被打断」：
    /// 同一个数据目录的别的进程正在跑的不能碰。
    pub async fn bound_conversation_ids(&self) -> Vec<i32> {
        let connections = self.connections.lock().await;
        let mut ids = Vec::new();
        for conn in connections.values() {
            if let Some(id) = conn.state.read().await.conversation_id {
                ids.push(id);
            }
        }
        ids
    }

    /// Cowork fork: every conversation with background work still out on a
    /// live connection — what a client's sidebar starts from, before
    /// `conversation://background` keeps it current. 同一个对话绑着几条活着的连接时，
    /// 较新的连接（`SessionState::generation` 大的）说了算，不看谁的后台任务多，和
    /// `conversation://background` 的推送同一个规矩（#530）；它没有后台任务、也没有「?」，
    /// 这个对话就不在列表里。Lock discipline mirrors [`Self::list_active_sessions`].
    pub async fn list_background_pending(
        &self,
    ) -> Vec<crate::acp::types::BackgroundPendingEntry> {
        let connections = self.connections.lock().await;
        // 每个对话最新那条活连接的编号和它的条目（没有后台任务、也没有「?」就是 `None`）。
        let mut by_conversation: HashMap<
            i32,
            (u64, Option<crate::acp::types::BackgroundPendingEntry>),
        > = HashMap::new();
        for conn in connections.values() {
            let state = conn.state.read().await;
            if state.status == ConnectionStatus::Disconnected {
                continue;
            }
            let Some(conversation_id) = state.conversation_id else {
                continue;
            };
            let newer = by_conversation
                .get(&conversation_id)
                .is_none_or(|(have, _)| state.generation > *have);
            if !newer {
                continue;
            }
            let (count, names) = state.background_pending();
            // Cowork 加的：进程观察标了「?」的连接即使 `count` 是 0 也列出来。
            let uncertain = state.process_watch.uncertain;
            let entry = (count > 0 || uncertain.is_some()).then(|| {
                let tasks = state.uncertain_or_pending_tasks();
                let mut entry = crate::acp::types::BackgroundPendingEntry::reading(
                    conversation_id,
                    count,
                    names,
                    tasks.clone(),
                );
                if let Some(reason) = uncertain {
                    entry.state = crate::acp::types::BackgroundPendingState::Uncertain;
                    entry.reason = Some(reason);
                    entry.tasks = tasks;
                }
                entry
            });
            by_conversation.insert(conversation_id, (state.generation, entry));
        }
        let mut entries: Vec<_> = by_conversation
            .into_values()
            .filter_map(|(_, entry)| entry)
            .collect();
        entries.sort_by_key(|e| e.conversation_id);
        entries
    }

    /// Cowork 加的（#707）：停在用户身上的对话，给侧栏「等你回答」。每个对话看最新那条
    /// 没断开的连接（和 [`Self::list_background_pending`] 一样），几个提示同时在时按前端
    /// 叠的顺序：权限请求、提问、计划审批。按对话 id 排序。
    pub async fn list_awaiting_user(&self) -> Vec<crate::acp::types::AwaitingUserEntry> {
        use crate::acp::awaiting::BlockingPrompt;
        use crate::acp::types::{AwaitingUserEntry, AwaitingUserKind};
        let by_conversation = self
            .read_newest_per_conversation(|state, conversation_id| {
                let (kind, tool_call) = match crate::acp::awaiting::blocking_prompt(state)? {
                    BlockingPrompt::Permission(p) => {
                        (AwaitingUserKind::Permission, Some(p.tool_call.clone()))
                    }
                    BlockingPrompt::Question(_) => (AwaitingUserKind::Question, None),
                    BlockingPrompt::Plan(_) => (AwaitingUserKind::Plan, None),
                };
                Some(AwaitingUserEntry {
                    conversation_id,
                    external_id: state.external_id.clone(),
                    kind,
                    tool_call,
                })
            })
            .await;
        let mut entries: Vec<_> = by_conversation.into_values().collect();
        entries.sort_by_key(|e| e.conversation_id);
        entries
    }

    /// Cowork 加的：列表行上的 `awaiting`（`acp::awaiting`）用的，每个对话自己在等什么。
    /// 和 [`Self::list_awaiting_user`] 同一个判断、同一条连接。
    pub async fn awaiting_by_conversation(
        &self,
    ) -> HashMap<i32, crate::acp::awaiting::ConversationAwaiting> {
        self.read_newest_per_conversation(|state, _| crate::acp::awaiting::derive(state))
            .await
    }

    /// Cowork 加的：`live-state.json`（`acp::live_state`）的 `awaiting`。判断就是
    /// [`Self::awaiting_by_conversation`] 那一份，同一次读顺带取给人看的标题；
    /// 计划审批（包括其实是计划审批的权限请求）没有标题。
    pub async fn awaiting_titled_by_conversation(
        &self,
    ) -> HashMap<i32, (crate::acp::awaiting::ConversationAwaiting, Option<String>)> {
        use crate::acp::awaiting::AwaitingReason;
        self.read_newest_per_conversation(|state, _| {
            let awaiting = crate::acp::awaiting::derive(state)?;
            let title = match awaiting.reason {
                AwaitingReason::Plan => None,
                _ => crate::acp::live_state::prompt_title(state),
            };
            Some((awaiting, title))
        })
        .await
    }

    /// Cowork 加的：`live-state.json` 的 `running`，有一轮在跑的对话。和
    /// [`Self::busy_reason`] 的回合那一条同一个判断：连接没断开、没出错，且
    /// `turn_in_flight` 或者状态是 `Prompting`。任何一条连接在跑就算。升序、不重复。
    pub async fn running_conversations(&self) -> Vec<i32> {
        let connections = self.connections.lock().await;
        let mut ids = Vec::new();
        for conn in connections.values() {
            let state = conn.state.read().await;
            if matches!(
                state.status,
                ConnectionStatus::Disconnected | ConnectionStatus::Error
            ) {
                continue;
            }
            let Some(conversation_id) = state.conversation_id else {
                continue;
            };
            if state.turn_in_flight || state.status == ConnectionStatus::Prompting {
                ids.push(conversation_id);
            }
        }
        ids.sort_unstable();
        ids.dedup();
        ids
    }

    /// Cowork 加的：每个对话看最新那条没断开的连接（编号最大的），`read` 返回 `None`
    /// 的对话不列（较旧的连接在等也不算）。
    pub(crate) async fn read_newest_per_conversation<T>(
        &self,
        read: impl Fn(&crate::acp::session_state::SessionState, i32) -> Option<T>,
    ) -> HashMap<i32, T> {
        let connections = self.connections.lock().await;
        // 每个对话最新那条活连接的编号和它读出来的东西。
        let mut by_conversation: HashMap<i32, (u64, Option<T>)> = HashMap::new();
        for conn in connections.values() {
            let state = conn.state.read().await;
            if state.status == ConnectionStatus::Disconnected {
                continue;
            }
            let Some(conversation_id) = state.conversation_id else {
                continue;
            };
            let newer = by_conversation
                .get(&conversation_id)
                .is_none_or(|(have, _)| state.generation > *have);
            if !newer {
                continue;
            }
            let session: &crate::acp::session_state::SessionState = &state;
            let value = read(session, conversation_id);
            by_conversation.insert(conversation_id, (state.generation, value));
        }
        by_conversation
            .into_iter()
            .filter_map(|(id, (_, value))| value.map(|value| (id, value)))
            .collect()
    }

    /// 调度员（#1730）：对话 `conversation_id` 最新那条没断开的连接（和
    /// [`Self::read_newest_per_conversation`] 同一个口径）的编号，和在它的状态上
    /// `read` 出来的东西。没有这样的连接时 `None`。
    pub async fn read_newest_for_conversation<T>(
        &self,
        conversation_id: i32,
        read: impl Fn(&crate::acp::session_state::SessionState) -> T,
    ) -> Option<(String, T)> {
        let connections = self.connections.lock().await;
        let mut best: Option<(u64, String, T)> = None;
        for (id, conn) in connections.iter() {
            let state = conn.state.read().await;
            if state.status == ConnectionStatus::Disconnected
                || state.conversation_id != Some(conversation_id)
            {
                continue;
            }
            if best
                .as_ref()
                .is_some_and(|(have, _, _)| state.generation <= *have)
            {
                continue;
            }
            let session: &crate::acp::session_state::SessionState = &state;
            best = Some((state.generation, id.clone(), read(session)));
        }
        best.map(|(_, id, value)| (id, value))
    }

    /// Cowork 加的：计划内重启停机时记「后台任务会被杀」的对话（`restart_resume`）。
    /// 和侧栏的 [`Self::list_background_pending`] 不同：任何一条活着的连接上还有后台任务，
    /// 这个对话就算，不管它是不是最新那条（#530 侧栏改成较新的连接说了算以后，
    /// 旧连接的任务照样会随停机被杀，要接着记）。按对话 id 排序、不重复。
    pub async fn conversations_with_background_work(&self) -> Vec<i32> {
        let connections = self.connections.lock().await;
        let mut ids = Vec::new();
        for conn in connections.values() {
            let state = conn.state.read().await;
            if state.status == ConnectionStatus::Disconnected {
                continue;
            }
            let Some(conversation_id) = state.conversation_id else {
                continue;
            };
            if state.background_pending().0 > 0 {
                ids.push(conversation_id);
            }
        }
        ids.sort_unstable();
        ids.dedup();
        ids
    }

    /// #1681：计划内重启要自动续接（发「服务重启了」让智能体回一轮）的对话。和
    /// [`Self::conversations_with_background_work`] 一样看任何一条活连接，但跳过进程观察
    /// 已经标成存疑（侧栏的「?」）的连接：它的进程在重启之前就没了，不算被这次重启打断；
    /// 自动续接补上的一轮会把「?」清成「已完成」，用户就看不出后台任务没跑完了。
    /// 这类对话照旧落进 `background-marks.json`，重启后接着画「?」，等用户自己处理。
    pub async fn conversations_with_live_background_work(&self) -> Vec<i32> {
        let connections = self.connections.lock().await;
        let mut ids = Vec::new();
        for conn in connections.values() {
            let state = conn.state.read().await;
            if state.status == ConnectionStatus::Disconnected
                || state.process_watch.uncertain.is_some()
            {
                continue;
            }
            let Some(conversation_id) = state.conversation_id else {
                continue;
            };
            if state.background_pending().0 > 0 {
                ids.push(conversation_id);
            }
        }
        ids.sort_unstable();
        ids.dedup();
        ids
    }

    /// Cowork 加的：15 秒一次的进程观察（`lifecycle_subscriber_task` 调）。只看在跑或在等
    /// 后台、pid 格子非 0（或先前非 0、现在 0）的连接，读法见 `acp::process_watch`。
    /// #1554：空闲的 Claude 连接也看记下的 Claude 进程（#1979：只认命令行带 `stream-json`
    /// 的那个），它没了就把转接进程停掉，走和智能体进程退出一样的路（发 Error 和
    /// Disconnected，下一条消息重新连上）。
    pub async fn refresh_process_watch(&self) {
        let ended = self
            .refresh_process_watch_with(
                Arc::new(crate::acp::process_watch::LiveProc),
                chrono::Utc::now(),
                crate::acp::process_watch::silence_timeout(),
            )
            .await;
        for (conn_id, pid) in ended {
            self.end_idle_claude_connection(&conn_id, pid).await;
        }
    }

    /// #1554：空闲时 Claude 进程没了的连接：转接进程还是 `pid` 那一个时，把它的进程树停掉。
    /// 转接进程收到 SIGTERM 多半是正常退出（exit 0），传输层不报错；#1979 起空闲的连接循环
    /// 看着管道关没关（`incoming_closed`），关了就结束，外面照常发 Error 和 Disconnected、
    /// 把连接摘掉。
    async fn end_idle_claude_connection(&self, conn_id: &str, pid: u32) {
        use std::sync::atomic::Ordering::SeqCst;
        let cell = {
            let connections = self.connections.lock().await;
            match connections.get(conn_id) {
                Some(conn) if conn.child_pid.load(SeqCst) == pid => Arc::clone(&conn.child_pid),
                _ => return,
            }
        };
        tracing::warn!(
            "[ACP] claude process gone while idle; ending connection={conn_id} adapter_pid={pid}"
        );
        if let Err(err) = tokio::task::spawn_blocking(move || kill_tree_and_wait(&cell)).await {
            tracing::warn!("[ACP] ending idle claude connection={conn_id} failed: {err}");
        }
    }

    /// [`Self::refresh_process_watch`] 的本体，读进程的办法和时钟可以注入。
    ///
    /// 先在读锁下给每条要看的连接记下 `event_seq` 和 pid，放开所有锁以后在
    /// `spawn_blocking` 里读 `/proc`；回来拿写锁时 `event_seq` 或 pid 变了，这次观察整个
    /// 丢掉（不写、不广播）。结论变了才广播，走 [`crate::web::event_bridge`] 同一条路。
    ///
    /// 返回空闲时 Claude 进程确定没了的连接（连接 id 和当时的转接进程 pid），由调用方停掉。
    pub(crate) async fn refresh_process_watch_with(
        &self,
        reader: Arc<dyn crate::acp::process_watch::ProcReader>,
        now: chrono::DateTime<chrono::Utc>,
        silence: chrono::Duration,
    ) -> Vec<(String, u32)> {
        use crate::acp::process_watch::{WatchInput, WatchTarget};
        use std::sync::atomic::Ordering::SeqCst;

        /// 一条要看的连接。`target` 是 `None`：已经不在跑也不在等后台，只把旧结论清掉。
        struct Plan {
            state: Arc<tokio::sync::RwLock<crate::acp::SessionState>>,
            emitter: EventEmitter,
            pid_cell: Arc<std::sync::atomic::AtomicU32>,
            seq: u64,
            input: WatchInput,
            target: Option<WatchTarget>,
            /// #1554：空闲的 Claude 连接，`target` 只看 Claude 进程（#1643：没记下过的补记），不判「?」。
            idle_claude: Option<String>,
        }

        let plans: Vec<Plan> = {
            let connections = self.connections.lock().await;
            let mut plans = Vec::new();
            for (conn_id, conn) in connections.iter() {
                let s = conn.state.read().await;
                if s.status == ConnectionStatus::Disconnected {
                    continue;
                }
                let pid = conn.child_pid.load(SeqCst);
                let running = s.watch_running();
                let waiting = s.background_pending().0 > 0;
                let input = WatchInput {
                    running,
                    waiting,
                    pid,
                    last_progress_at: s.last_progress_at,
                    now,
                    silence,
                    schedules_only: s.waits_on_schedules_only(),
                };
                // #1452：上一次还在等后台、这次计数归零了，再看一次（见 `process_watch::judge`）。
                let settling = !running && !waiting && s.process_watch.was_waiting;
                let watched =
                    (running || waiting || settling) && (pid != 0 || s.process_watch.seen_pid != 0);
                let is_claude = conn.agent_type == crate::models::agent::AgentType::ClaudeCode;
                // #1554：空闲的 Claude 连接：记下过 Claude 进程的只查它一次 stat。#1643：一轮很快
                // 回完、从没在在跑时看过的（没记下 Claude 进程，或者 pid 格子换过）读一层直接子进程
                // 补记下来，不然它之后被杀也发现不了。
                let idle_claude = !watched && is_claude && pid != 0;
                let target = if watched {
                    Some(WatchTarget {
                        pid,
                        watch: s.process_watch.clone(),
                        tasks: s.watched_tasks(),
                        needs_children: now.signed_duration_since(s.last_progress_at) >= silence,
                        // 只有 Claude 连接看转接进程下面的 Claude 进程（在跑或等后台时都记下，
                        // 判「?」只在等后台时）：别的智能体有的没有子进程、有的每轮起一个，看了会误标。
                        claude_child: is_claude,
                    })
                } else if idle_claude {
                    let mut watch = s.process_watch.clone();
                    // pid 格子换过：先前记下的 Claude 进程是上一个转接进程的，重新找。
                    if watch.seen_pid != pid {
                        watch.claude_child = None;
                    }
                    Some(WatchTarget {
                        pid,
                        watch,
                        tasks: Vec::new(),
                        needs_children: false,
                        claude_child: true,
                    })
                } else if s.process_watch.uncertain.is_some() {
                    None
                } else {
                    continue;
                };
                plans.push(Plan {
                    state: Arc::clone(&conn.state),
                    emitter: conn.emitter.clone(),
                    pid_cell: Arc::clone(&conn.child_pid),
                    seq: s.event_seq,
                    input,
                    target,
                    idle_claude: idle_claude.then(|| conn_id.clone()),
                });
            }
            plans
        };
        if plans.is_empty() {
            return Vec::new();
        }

        // 放开了所有锁才读 `/proc`。
        let targets: Vec<Option<WatchTarget>> = plans.iter().map(|p| p.target.clone()).collect();
        let samples = match tokio::task::spawn_blocking(move || {
            targets
                .iter()
                .map(|target| {
                    target
                        .as_ref()
                        .map(|t| crate::acp::process_watch::sample(reader.as_ref(), t))
                })
                .collect::<Vec<_>>()
        })
        .await
        {
            Ok(samples) => samples,
            Err(err) => {
                tracing::warn!("[ACP] process watch sampling failed: {err}");
                return Vec::new();
            }
        };

        let mut ended = Vec::new();
        for (plan, sample) in plans.into_iter().zip(samples) {
            let mut s = plan.state.write().await;
            if s.event_seq != plan.seq
                || plan.pid_cell.load(SeqCst) != plan.input.pid
                || s.status == ConnectionStatus::Disconnected
            {
                continue;
            }
            let before = s.process_watch.uncertain;
            if let (Some(conn_id), Some(sample)) = (plan.idle_claude.as_ref(), sample.as_ref()) {
                if crate::acp::process_watch::idle_claude_exited(
                    &s.process_watch,
                    &plan.input,
                    sample,
                ) {
                    ended.push((conn_id.clone(), plan.input.pid));
                }
            }
            match (plan.target.as_ref(), sample) {
                (Some(_), Some(sample)) if plan.idle_claude.is_some() => {
                    // #1643：补记 Claude 进程；不判「?」，旧结论照下面一样清。
                    crate::acp::process_watch::record_idle_claude(
                        &mut s.process_watch,
                        &plan.input,
                        &sample,
                    );
                    if s.process_watch.uncertain
                        != Some(crate::acp::types::BackgroundUncertainReason::AgentExited)
                    {
                        s.process_watch.uncertain = None;
                    }
                }
                (Some(target), Some(sample)) => {
                    let pending = if plan.input.waiting {
                        s.background_pending_tasks()
                    } else {
                        Vec::new()
                    };
                    crate::acp::process_watch::remember_waiting_tasks(
                        &mut s.process_watch,
                        &plan.input,
                        pending,
                    );
                    crate::acp::process_watch::observe(
                        &mut s.process_watch,
                        &plan.input,
                        &target.tasks,
                        &sample,
                    );
                }
                // 已经不在跑也不在等后台：旧结论清掉。#1452：「智能体进程已经退出」不会因为
                // 计数归零就不成立，留着，等有进展的事件或断开再清。
                _ => {
                    if s.process_watch.uncertain
                        != Some(crate::acp::types::BackgroundUncertainReason::AgentExited)
                    {
                        s.process_watch.uncertain = None;
                    }
                }
            }
            if s.process_watch.uncertain != before {
                crate::web::event_bridge::publish_process_observation(&plan.emitter, &s, before);
            }
        }
        ended
    }

    /// Cowork 加的：`acp_list_background_pending` 两个入口返回的东西：活着的连接的读数
    /// （[`Self::list_background_pending`]），加上 `broadcaster` 里留下来的「?」中活着的
    /// 连接没报的对话。先放开连接表的锁，再拿表锁。
    ///
    /// 留下来的「?」被一条没断开的活连接认领了（绑着这个对话，或者 resume 着断开前的会话、
    /// resume 失败回退成新会话的也算，空闲的也算）就不再列出来，表里的也删掉（#441）。
    pub async fn list_background_pending_with_uncertain(
        &self,
        broadcaster: &crate::web::event_bridge::WebEventBroadcaster,
    ) -> Vec<crate::acp::types::BackgroundPendingEntry> {
        let live = self.list_background_pending().await;
        let bound = self.live_bindings().await;
        broadcaster.merge_background_pending_with(live, &bound)
    }

    /// Cowork 加的（#441）：每条没断开的连接绑着的对话、resume 着的会话 id、启动时要
    /// resume 的会话 id 和编号。
    async fn live_bindings(&self) -> Vec<crate::web::event_bridge::LiveBinding> {
        let connections = self.connections.lock().await;
        let mut out = Vec::new();
        for conn in connections.values() {
            let state = conn.state.read().await;
            if state.status == ConnectionStatus::Disconnected {
                continue;
            }
            if state.conversation_id.is_none()
                && state.external_id.is_none()
                && state.resumed_from_external_id.is_none()
            {
                continue;
            }
            out.push(crate::web::event_bridge::LiveBinding {
                conversation_id: state.conversation_id,
                external_id: state.external_id.clone(),
                resumed_from: state.resumed_from_external_id.clone(),
                generation: state.generation,
                completed_turn: state.turns_completed > 0,
            });
        }
        out
    }

    /// Raw per-connection rows for the pet panel's active-session list.
    /// "Active" = the connection is currently `Prompting`, awaiting a
    /// permission, or in an `Error` state — the sessions a user would want to
    /// see or act on from the floating pet. Idle `Connected` sessions are
    /// excluded to keep the list focused (mirrors the Codex pet "signal"
    /// model).
    ///
    /// `title` is left empty here: this layer has no DB handle. The command
    /// layer (`pet_list_active_sessions_core`) fills it from the conversation
    /// row. Connections without both a bound `conversation_id` and `folder_id`
    /// are skipped — the panel needs both to render a row and to navigate to
    /// it. Lock discipline mirrors `find_connection_by_conversation_id`: hold
    /// the connections mutex while taking each per-session read lock (the
    /// reads are microseconds and released each iteration).
    pub async fn list_active_sessions(&self) -> Vec<crate::models::pet::PetSessionEntry> {
        let connections = self.connections.lock().await;
        let mut out = Vec::new();
        for (id, conn) in connections.iter() {
            let state = conn.state.read().await;
            let (Some(conversation_id), Some(folder_id)) =
                (state.conversation_id, state.folder_id)
            else {
                continue;
            };
            let pending = state
                .pending_permission
                .as_ref()
                .map(crate::models::pet::PetPermissionSummary::from);
            let is_active = pending.is_some()
                || matches!(
                    state.status,
                    ConnectionStatus::Prompting | ConnectionStatus::Error
                );
            if !is_active {
                continue;
            }
            out.push(crate::models::pet::PetSessionEntry {
                connection_id: id.clone(),
                conversation_id,
                folder_id,
                agent_type: state.agent_type,
                title: String::new(),
                status: state.status.clone(),
                pending,
                // Same reason as `title`: resolving a delegation child's parent
                // needs the DB. Filled by `pet_list_active_sessions_core`.
                parent: None,
                assistant_name: None,
            });
        }
        out
    }

    /// Clone the `Arc<RwLock<SessionState>>` for a given connection id so the
    /// caller can read/write state without holding the connections mutex.
    /// Returns `None` if no such connection is registered.
    pub async fn get_state(
        &self,
        conn_id: &str,
    ) -> Option<std::sync::Arc<tokio::sync::RwLock<crate::acp::SessionState>>> {
        let connections = self.connections.lock().await;
        connections.get(conn_id).map(|conn| conn.state.clone())
    }

    /// Like `get_state`, but also clones the connection's `EventEmitter`.
    /// Used by the lifecycle subscriber when it needs to both update the
    /// per-session state and re-broadcast a derived event (e.g. emitting
    /// `ConversationStatusChanged` after writing the row's status).
    /// One short lock on the connections map; both pieces are cheap to clone.
    pub async fn get_state_and_emitter(
        &self,
        conn_id: &str,
    ) -> Option<(
        std::sync::Arc<tokio::sync::RwLock<crate::acp::SessionState>>,
        EventEmitter,
    )> {
        let connections = self.connections.lock().await;
        connections
            .get(conn_id)
            .map(|conn| (conn.state.clone(), conn.emitter.clone()))
    }

    /// Wait (bounded) for the connected agent to say what a prompt may carry.
    ///
    /// `spawn_agent` returns as soon as the process is up and registered: it
    /// only holds for `SessionStarted` when deduplicating a RESUME, so a fresh
    /// session's `initialize` — which is what publishes these capabilities
    /// (`emit_prompt_capabilities`) — is still in flight when it returns. A
    /// caller that must know the encoding before its first prompt therefore has
    /// to ask, rather than read the state and find `None`.
    ///
    /// `None` means the wait ran out or the connection went away; callers treat
    /// that as "no information" and send what they already had, never as an
    /// error — the prompt itself is about to surface any real problem.
    pub async fn wait_for_prompt_capabilities(
        &self,
        conn_id: &str,
        timeout: Duration,
    ) -> Option<PromptCapabilitiesInfo> {
        let state = {
            let connections = self.connections.lock().await;
            connections.get(conn_id)?.state.clone()
        };
        let start = std::time::Instant::now();
        loop {
            {
                let s = state.read().await;
                if let Some(caps) = s.prompt_capabilities.clone() {
                    return Some(caps);
                }
                // A connection that already died will never advertise anything.
                if matches!(
                    s.status,
                    ConnectionStatus::Disconnected | ConnectionStatus::Error
                ) {
                    return None;
                }
            }
            if start.elapsed() >= timeout {
                return None;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// 新连接上发出第一条消息以后，等它真的交给了智能体（这一轮开跑），或者连接
    /// 先没了。
    ///
    /// `send_prompt_linked` 只是把消息放进连接的命令通道就返回，那时握手可能还没
    /// 完：`session/new` 失败时连接直接结束，通道连同这条消息一起丢掉，发送方却拿到
    /// 了成功。代后端开会话、没有输入框兜底的调用方（调度员的 `start_session`、
    /// 自动化）用它确认送达。`state` 在发送之前取（[`Self::get_state`]）：连接结束后
    /// 就从表里摘掉了，事后取不到。
    pub async fn wait_first_turn(
        state: &std::sync::Arc<tokio::sync::RwLock<crate::acp::SessionState>>,
        timeout: Duration,
    ) -> FirstTurn {
        let start = std::time::Instant::now();
        loop {
            {
                let s = state.read().await;
                if matches!(s.status, ConnectionStatus::Prompting) {
                    return FirstTurn::Started;
                }
                let ended = matches!(
                    s.status,
                    ConnectionStatus::Disconnected | ConnectionStatus::Error
                );
                if ended {
                    // 拿到了会话、连接才没的：消息可能已经交出去了，不当成没送到
                    // （重发会让智能体再做一遍）。没拿到会话的一定没送到。
                    return if s.external_id.is_some() {
                        FirstTurn::Started
                    } else {
                        FirstTurn::NotStarted(s.last_error.as_ref().map(|e| e.message.clone()))
                    };
                }
                // 两次查看之间这一轮已经跑完了。
                if s.external_id.is_some() && !s.turn_in_flight {
                    return FirstTurn::Started;
                }
            }
            if start.elapsed() >= timeout {
                return FirstTurn::TimedOut;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// Append a live-feedback note to a connection's session and broadcast it.
    ///
    /// Validation: the text is trimmed and rejected when empty
    /// ([`AcpError::InvalidFeedback`]) or longer than [`MAX_FEEDBACK_CHARS`] —
    /// the full text rides in the broadcast event, the snapshot, and the MCP
    /// response, so a sanity bound keeps one pathological note from bloating
    /// them. (There is deliberately no per-turn COUNT cap: the set is cleared
    /// every turn, so its size scales with human typing, not unboundedly.)
    ///
    /// Rejected with [`AcpError::NoActiveTurn`] unless a turn is in flight —
    /// feedback is mid-turn steering, pulled by the agent via the
    /// `check_user_feedback` MCP tool; with no active turn there is nothing to
    /// steer and the note would strand (the frontend falls back to an ordinary
    /// prompt). The native channel also answers `NoActiveTurn` while a
    /// permission card is open on an agent that would drop the note
    /// (`registry::steering_waits_out_open_permission`). The append rides
    /// `emit_with_state` so `SessionState.feedback`, the ring buffer, and
    /// every attached client stay in lockstep.
    /// `blocks`, when present, is the full prompt-block draft (text plus
    /// image attachments) to deliver on the native wire instead of the bare
    /// `text` — `text` then serves as the recorded note. Only the native
    /// channel can carry blocks; see the pull-path gate below.
    pub async fn submit_feedback(
        &self,
        conn_id: &str,
        text: String,
        blocks: Option<Vec<PromptInputBlock>>,
    ) -> Result<FeedbackItem, AcpError> {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Err(AcpError::InvalidFeedback("empty note".into()));
        }
        if trimmed.chars().count() > MAX_FEEDBACK_CHARS {
            return Err(AcpError::InvalidFeedback(format!(
                "note exceeds {MAX_FEEDBACK_CHARS} characters"
            )));
        }
        let text = trimmed.to_string();
        let blocks = blocks.filter(|b| !b.is_empty());
        let (state, cmd_tx, emitter) = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.to_string()))?;
            (
                conn.state.clone(),
                conn.cmd_tx.clone(),
                conn.emitter.clone(),
            )
        };
        // Channel-aware eligibility: a note is deliverable natively (the
        // `_session/steering` push, synthesized at initialize) or through the
        // `check_user_feedback` pull tool. Reject only when NEITHER channel
        // exists — e.g. a session launched before the feature was enabled (no
        // tool) on an adapter without proven native steering.
        // `native_steering_available` is re-read on every call so a
        // `startedNewTurn` downgrade mid-session silently reroutes later
        // notes to the pull path.
        let (native, tool_available) = {
            let s = state.read().await;
            (s.native_steering_available, s.feedback_tool_available)
        };
        if !native && !tool_available {
            return Err(AcpError::FeedbackDisabled);
        }
        // #1993：插话也算用户亲自发话（调度员插话带「〔来自调度员〕」开头，不算）。
        // 送进去了才记。
        let direct_user = direct_user_excerpt_of_text(&text);

        if native {
            let result =
                Self::submit_feedback_native(conn_id, state.clone(), cmd_tx, emitter, text, blocks)
                    .await;
            if result.is_ok() {
                record_direct_user(&state, direct_user).await;
            }
            return result;
        }

        // The pull tool delivers plain text (`PendingFeedback`), so a draft
        // carrying attachment blocks cannot ride it without silently dropping
        // them. Two ways to get here: an ordinary pull session (the composer
        // offers its mid-turn send on every session with a delivery channel,
        // so a codex/grok/gemini draft with an image lands right here), or a
        // native session that downgraded between the frontend's channel read
        // and this call (startedNewTurn latch). `NoActiveTurn` is the
        // rejection the caller already maps to its queue fallback, which
        // re-routes the WHOLE draft — attachments included — as the next
        // turn's prompt.
        if blocks.is_some() {
            return Err(AcpError::NoActiveTurn);
        }

        let item = FeedbackItem::new_pending(
            uuid::Uuid::new_v4().to_string(),
            text,
            chrono::Utc::now(),
        );
        // Gate on `turn_in_flight` and append in ONE critical section (via the
        // gated emit): a `TurnComplete` (flips the flag) or `UserMessage`
        // (clears `feedback`) can't slip between the gate and the append+seq, so
        // a note is never stranded on a finished turn nor re-added to a new one.
        let applied = emit_with_state_gated(
            &state,
            &emitter,
            AcpEvent::FeedbackSubmitted { item: item.clone() },
            |s| s.turn_in_flight,
        )
        .await;
        if !applied {
            return Err(AcpError::NoActiveTurn);
        }
        record_direct_user(&state, direct_user).await;
        Ok(item)
    }

    /// Native `_session/steering` delivery — the push half of
    /// [`Self::submit_feedback`], cancellation-shielded.
    ///
    /// SHIELD (fork_session's pattern): once `ConnectionCommand::Steer` is
    /// enqueued, the connection loop performs the injection REGARDLESS of
    /// whether this caller survives. An HTTP caller disconnecting mid-await
    /// must not leave "injected but unrecorded" state — no `FeedbackItem`, no
    /// broadcast, absent from reconnect snapshots — so enqueue → outcome →
    /// record → emit runs in a DETACHED task and the caller merely awaits the
    /// JoinHandle to relay the result to a still-live client.
    ///
    /// Invariants (asserted by tests):
    /// * NO DOUBLE DELIVERY. A natively-injected note is `Delivered` from
    ///   birth, and `read_pending_feedback` only returns `Pending` — so even
    ///   with the `check_user_feedback` tool still injected (it is, by
    ///   design), a pull can never hand the agent the same text again.
    /// * UNGATED EMIT. The pull path's `emit_with_state_gated(turn_in_flight)`
    ///   is exactly wrong here: the adapter's `injected` reply is the
    ///   authoritative fact the content reached the turn. Gating on a
    ///   just-settled turn would misreport `NoActiveTurn`, and the caller
    ///   would resubmit the same text as a prompt → duplicate. A delivered
    ///   note recorded right after `TurnComplete` is harmless — the notes
    ///   list renders only while prompting, and the next turn's `UserMessage`
    ///   clears `feedback`.
    /// * `created_at` PRECEDES THE INJECTION. It is taken before the `Steer`
    ///   command is enqueued, so it is earlier than any transcript entry the
    ///   injection can cause. The frontend relies on that ordering to tell the
    ///   agent's own copy of the message from the same words sent in an
    ///   earlier round (`suppressPersistedSteeredPrompts`).
    async fn submit_feedback_native(
        conn_id: &str,
        state: Arc<tokio::sync::RwLock<crate::acp::session_state::SessionState>>,
        cmd_tx: tokio::sync::mpsc::Sender<ConnectionCommand>,
        emitter: EventEmitter,
        text: String,
        blocks: Option<Vec<PromptInputBlock>>,
    ) -> Result<FeedbackItem, AcpError> {
        // Cheap pre-flight, NOT the authoritative check (that's the loop's
        // idle arm replying `NoActiveTurn`): skip the round-trip when no turn
        // is in flight at all. The counter read alongside it identifies WHICH
        // turn this steer was admitted against — see the re-check below.
        let admitted_turns_completed = {
            let s = state.read().await;
            if !s.turn_in_flight {
                return Err(AcpError::NoActiveTurn);
            }
            // An agent that drops an injected note when an open card's answer
            // aborts the turn (codex's `cancel`) takes it as the next prompt
            // instead — the same reroute as an ended turn. A card that opens
            // after this read is not covered: the request may already be on
            // the wire.
            if s.pending_permission.is_some()
                && crate::acp::registry::steering_waits_out_open_permission(s.agent_type)
            {
                return Err(AcpError::NoActiveTurn);
            }
            s.turns_completed
        };
        // The wire payload: the caller's full draft when it carried blocks
        // (attachments included), else the recorded text as a single block —
        // byte-identical to the historical text-only steer. Uploaded-image
        // markers (web / remote mode) are re-hydrated exactly like a prompt's,
        // AFTER the admission checks above so a rejected steer never triggers
        // file reads, and BEFORE the shield below so a failure aborts with no
        // side effects.
        // Whether the caller sent a real draft rather than bare text. Read
        // BEFORE `blocks` is consumed below, and the sole gate on recording a
        // block list at all: a text-only steer must keep producing exactly the
        // note it always produced.
        let had_blocks = blocks.is_some();
        let wire_blocks = match blocks {
            Some(mut blocks) => {
                crate::acp::prompt_hydration::hydrate_prompt_blocks(
                    &mut blocks,
                    &crate::paths::codeg_uploads_root(),
                )
                .await?;
                // Hydration is the ONLY await this path puts between admission
                // and the enqueue, and it runs for as long as reading the
                // uploads takes. The loop's idle arm already covers "the turn
                // ended" (it replies `NoActiveTurn`), but it cannot cover "the
                // NEXT turn started in the meantime": the loop would then be
                // in its active arm and inject the note into a turn the user
                // never aimed at, recorded `Delivered` while the composer
                // clears. Re-check the admitted turn's identity so that case
                // takes the caller's queue fallback instead — which re-routes
                // the whole draft, attachment included.
                let changed = {
                    let s = state.read().await;
                    steered_turn_changed(
                        admitted_turns_completed,
                        s.turn_in_flight,
                        s.turns_completed,
                    )
                };
                if changed {
                    return Err(AcpError::NoActiveTurn);
                }
                blocks
            }
            None => vec![PromptInputBlock::Text { text: text.clone() }],
        };
        // Project what the user sent for the broadcast, AFTER hydration and
        // from the same bytes the agent gets — the contract an ordinary prompt
        // already follows (`user_blocks_from_prompt` at the `UserMessage`
        // emit). Without it the note reaches the live transcript as `text`
        // alone, which is the composer's DISPLAY form: a steered image would
        // render as words about an image until a reload replaced it with the
        // agent's own copy.
        //
        // `None` for a text-only steer, so that path's note is unchanged and
        // the frontend keeps rendering it from `text`.
        //
        // Filtered on the ATTACHMENT bytes rather than on `blocks.is_some()`: a
        // draft that projects down to text alone says nothing `text` does not
        // already say, and recording a list for it would put one on a note the
        // field's contract calls text-only.
        //
        // No budget check here on purpose — the per-turn attachment bound lives
        // at the single authorized writer (`SessionState::apply_event`'s
        // `FeedbackSubmitted` arm), where the check and the append share one
        // critical section. Enforcing it here would be a read, an agent
        // round-trip, then a write: concurrent steers would both read the same
        // total and both pass it.
        let record_blocks = had_blocks
            .then(|| crate::acp::user_blocks_from_prompt(&wire_blocks))
            .filter(|projected| crate::acp::feedback::attachment_bytes(projected) > 0);
        let conn_id_for_task = conn_id.to_string();
        let handle = tokio::spawn(async move {
            let outcome: Result<FeedbackItem, AcpError> = async {
                // Stamped BEFORE the command goes out, so the note's instant is
                // causally earlier than anything the injection can cause. The
                // adapter pushes the text to the agent before it answers, and
                // the agent may write its own transcript copy of the message
                // while this task is still awaiting that answer — a note
                // stamped on the way back would then look NEWER than the copy
                // it produced, and the frontend (which folds a persisted copy
                // away only when it postdates the injection — see
                // `suppressPersistedSteeredPrompts`) would show the message
                // twice. Same clock, same host: `created_at` is when the note
                // was created, which is also what the pull path records.
                let created_at = chrono::Utc::now();
                let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
                cmd_tx
                    .send(ConnectionCommand::Steer {
                        blocks: wire_blocks,
                        reply: reply_tx,
                    })
                    .await
                    .map_err(|_| AcpError::ProcessExited)?;
                let steer = reply_rx.await.map_err(|_| {
                    AcpError::protocol("Steer reply channel closed".to_string())
                })??;
                match steer {
                    // Honored opt-in: the content was NOT consumed and is
                    // still host-owned. Surface the frontend's existing
                    // turn-end fallback (resubmit as a normal prompt).
                    SteerOutcome::PromptRequired => return Err(AcpError::NoActiveTurn),
                    SteerOutcome::Injected => {}
                    SteerOutcome::StartedNewTurn => {
                        // The adapter ignored the opt-in and detached a turn
                        // (stale binary lying about its version?). The content
                        // IS consumed — record it delivered, NEVER resend —
                        // but this adapter can't be trusted with the idle race
                        // again: downgrade to the MCP pull channel for the
                        // rest of the session.
                        tracing::warn!(
                            "[ACP][feedback] _session/steering returned startedNewTurn \
                             (conn={conn_id_for_task}); downgrading native steering for \
                             this session"
                        );
                        state.write().await.native_steering_available = false;
                    }
                }
                let item = FeedbackItem::new_delivered(
                    uuid::Uuid::new_v4().to_string(),
                    text,
                    created_at,
                    record_blocks,
                );
                // Ungated on purpose — see the invariant on this fn's doc.
                emit_with_state(
                    &state,
                    &emitter,
                    AcpEvent::FeedbackSubmitted { item: item.clone() },
                )
                .await;
                Ok(item)
            }
            .await;
            // Surface real failures even when the caller is gone (the
            // detached task's Result would otherwise drop silently).
            // `NoActiveTurn` is an expected reroute, not a failure.
            if let Err(ref e) = outcome {
                if !matches!(e, AcpError::NoActiveTurn) {
                    tracing::error!(
                        "[ACP][ERROR] native feedback submit failed (conn={conn_id_for_task}): {e}"
                    );
                }
            }
            outcome
        });
        match handle.await {
            Ok(result) => result,
            Err(join_err) => Err(AcpError::protocol(format!(
                "steer task did not complete: {join_err}"
            ))),
        }
    }

    /// Read the pending feedback for a connection WITHOUT marking it delivered.
    /// Returns an immediate snapshot. Read-only — backs the READ half of the
    /// `check_user_feedback` round-trip so the listener can commit delivery only
    /// after the response is actually written (a dropped / failed write leaves
    /// the notes pending for the agent's next check).
    pub async fn read_pending_feedback(&self, conn_id: &str) -> Vec<PendingFeedback> {
        let Some(state) = self.get_state(conn_id).await else {
            return Vec::new();
        };
        let pending: Vec<PendingFeedback> = {
            let s = state.read().await;
            s.feedback
                .iter()
                .filter(|f| f.status == FeedbackStatus::Pending)
                .map(|f| PendingFeedback {
                    id: f.id.clone(),
                    text: f.text.clone(),
                    created_at: f.created_at,
                })
                .collect()
        };
        bounded_feedback_batch(pending, MAX_FEEDBACK_RESPONSE_BYTES)
    }

    /// Mark the named notes `Delivered` and broadcast the consumption. Called by
    /// the listener ONLY after the `check_user_feedback` response was written to
    /// the companion, so a dropped / failed write leaves the notes pending and
    /// the agent's next check re-delivers them (at-least-once).
    ///
    /// Delivery boundary: "delivered" means the response reached the agent's MCP
    /// companion over the UDS. The one remaining hop (companion → agent stdout)
    /// can only fail when the agent process is gone/closing — i.e. the turn is
    /// being torn down, at which point the note is moot (the agent won't act on
    /// it). A mid-wait cancel is already handled upstream by the listener's
    /// peer-close race (no commit), and a cancel after the round-trip completes
    /// cannot suppress the response (the companion's inflight entry is already
    /// consumed). So this is the right boundary for a best-effort steering
    /// side-channel; an end-to-end ack would only cover the moot teardown tail.
    ///
    /// The mark happens under a single write lock; only notes still `Pending`
    /// flip (idempotent — a repeated commit, or a note already consumed by a
    /// racing call, is skipped) and only the ids actually flipped are emitted,
    /// so a double-commit can't double-broadcast.
    pub async fn commit_feedback_delivered(&self, conn_id: &str, ids: Vec<String>) {
        if ids.is_empty() {
            return;
        }
        let Some((state, emitter)) = self.get_state_and_emitter(conn_id).await else {
            return;
        };
        let id_set: std::collections::HashSet<&String> = ids.iter().collect();
        let delivered_at = chrono::Utc::now();
        let marked: Vec<String> = {
            let mut s = state.write().await;
            let mut marked = Vec::new();
            for f in s.feedback.iter_mut() {
                if f.status == FeedbackStatus::Pending && id_set.contains(&f.id) {
                    f.status = FeedbackStatus::Delivered;
                    f.delivered_at = Some(delivered_at);
                    marked.push(f.id.clone());
                }
            }
            marked
        };
        if !marked.is_empty() {
            emit_with_state(
                &state,
                &emitter,
                AcpEvent::FeedbackConsumed {
                    ids: marked,
                    delivered_at,
                },
            )
            .await;
        }
    }

    /// Register a blocking `ask_user_question` on a connection: park a one-shot
    /// in `pending_questions` keyed by a fresh `question_id`, broadcast the
    /// `QuestionRequest` (so every attached client renders the interactive card
    /// and a mid-turn attach recovers it from the snapshot), and hand the
    /// receiver back to the listener to await. `None` when the connection is
    /// gone (nothing to ask) OR when this connection already has a pending ask
    /// — see below.
    ///
    /// One pending ask per connection: `SessionState.pending_question` and the
    /// frontend card are single slots, so a second concurrent ask would
    /// overwrite the first's card/snapshot and orphan the first (still-parked)
    /// tool call with no way to answer it. A single agent is blocked in its
    /// `ask_user_question` call and cannot issue a second, so this only guards a
    /// parallel / misbehaving MCP client; the refused second call resolves as
    /// `declined` (the listener's None path) so its agent proceeds with its own
    /// judgment instead of hanging. The check + insert are atomic under the
    /// registry lock.
    pub async fn register_question(
        &self,
        conn_id: &str,
        questions: Vec<QuestionSpec>,
    ) -> Option<RegisteredQuestion> {
        self.register_question_with(conn_id, questions, false).await
    }

    /// [`Self::register_question`] for a question that gives way to the next
    /// one asked on the connection (codex's `request_user_input_async`; see
    /// `SessionQuestionAccess::register_yielding_question`).
    pub async fn register_yielding_question(
        &self,
        conn_id: &str,
        questions: Vec<QuestionSpec>,
    ) -> Option<RegisteredQuestion> {
        self.register_question_with(conn_id, questions, true).await
    }

    async fn register_question_with(
        &self,
        conn_id: &str,
        questions: Vec<QuestionSpec>,
        yields_to_newer: bool,
    ) -> Option<RegisteredQuestion> {
        // Defense-in-depth: the companion validates, but the broker socket is
        // only token-gated, so refuse to broadcast malformed/oversized specs
        // (None → the listener declines the ask, as for any other None path).
        if crate::acp::question::validate_specs(&questions).is_err() {
            return None;
        }
        // Registration and publication happen as one step (see
        // `question_registration`). The answer / cancel paths do not take it.
        let _registering = self.question_registration.lock().await;
        let (state, emitter) = self.get_state_and_emitter(conn_id).await?;
        let question_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = tokio::sync::oneshot::channel();
        // A pending question that yields is withdrawn for this one; any other
        // pending question refuses it. Dropping a withdrawn entry's sender
        // resolves its waiter with an error, as a cancel does.
        let withdrawn: Vec<String> = {
            let mut reg = self.pending_questions.lock().await;
            let held: Vec<(String, bool)> = reg
                .iter()
                .filter(|(_, e)| e.parent_connection_id == conn_id)
                .map(|(id, e)| (id.clone(), e.yields_to_newer))
                .collect();
            if held.iter().any(|(_, yields)| !yields) {
                return None;
            }
            for (id, _) in &held {
                reg.remove(id);
            }
            reg.insert(
                question_id.clone(),
                PendingQuestionEntry {
                    parent_connection_id: conn_id.to_string(),
                    questions: questions.clone(),
                    sender: tx,
                    yields_to_newer,
                },
            );
            held.into_iter().map(|(id, _)| id).collect()
        };
        #[cfg(test)]
        question_registration_test_gate::pause(conn_id).await;
        // Clear the withdrawn card before the new one goes up.
        for id in withdrawn {
            emit_with_state(
                &state,
                &emitter,
                AcpEvent::QuestionResolved { question_id: id },
            )
            .await;
        }
        // Ungated emit: the agent is blocked in the tool call, so the card must
        // show regardless of any turn-flag timing.
        emit_with_state(
            &state,
            &emitter,
            AcpEvent::QuestionRequest {
                question_id: question_id.clone(),
                questions,
            },
        )
        .await;
        // Teardown event-ordering race: `cancel_questions_by_parent` may have
        // drained this entry between the insert above and the emit just now. The
        // QuestionRequest we broadcast would then have no waiter, and the sweep's
        // QuestionResolved may have raced ahead of it — leaving a card up with no
        // live backend waiter. Emit a compensating QuestionResolved (ordered after
        // our QuestionRequest) and decline. (The listener's post-register token
        // re-check covers the complementary case: a register that lands entirely
        // after the sweep, which this presence check would not catch.)
        if self
            .compensate_if_question_drained(&question_id, &state, &emitter)
            .await
        {
            return None;
        }
        Some(RegisteredQuestion {
            question_id,
            answer_rx: rx,
        })
    }

    /// Returns `true` — after emitting a clearing `QuestionResolved` — when
    /// `question_id` is no longer pending, i.e. a teardown sweep drained it in the
    /// window after its `QuestionRequest` was broadcast. The compensating event is
    /// ordered after the request so no client keeps a card with no live backend
    /// waiter. Returns `false` (no emit) while the entry is still parked.
    async fn compensate_if_question_drained(
        &self,
        question_id: &str,
        state: &std::sync::Arc<tokio::sync::RwLock<crate::acp::SessionState>>,
        emitter: &EventEmitter,
    ) -> bool {
        if self.pending_questions.lock().await.contains_key(question_id) {
            return false;
        }
        emit_with_state(
            state,
            emitter,
            AcpEvent::QuestionResolved {
                question_id: question_id.to_string(),
            },
        )
        .await;
        true
    }

    /// Resolve a pending `ask_user_question` with the user's submission (from any
    /// client). Removes the one-shot atomically (first answer wins; a duplicate /
    /// already-resolved id is an idempotent no-op), sends the self-describing
    /// outcome to the blocked listener, and broadcasts `QuestionResolved` so the
    /// card clears on every client. Routing uses the entry's stored parent
    /// connection (the `question_id` is the authoritative key), so a stale
    /// `conn_id` from the caller can't misroute.
    pub async fn answer_question(
        &self,
        conn_id: &str,
        question_id: &str,
        answer: QuestionAnswer,
    ) -> Result<(), AcpError> {
        self.try_answer_question(conn_id, question_id, answer)
            .await
            .map(|_| ())
    }

    /// Cowork fork（调度员代答）：同 [`Self::answer_question`]，返回这次是不是答上了
    /// （`false`：已经被别人答掉、取消或不在了）。
    pub async fn try_answer_question(
        &self,
        conn_id: &str,
        question_id: &str,
        answer: QuestionAnswer,
    ) -> Result<bool, AcpError> {
        let _ = conn_id;
        let entry = self.pending_questions.lock().await.remove(question_id);
        let Some(entry) = entry else {
            // Already answered / canceled / gone elsewhere — idempotent success.
            return Ok(false);
        };
        let outcome = build_outcome(&entry.questions, &answer);
        // Ignore a dropped receiver: the listener may have abandoned the wait
        // (peer-close) at the same instant; the resolved-event below still clears
        // the card.
        let _ = entry.sender.send(outcome);
        if let Some((state, emitter)) = self.get_state_and_emitter(&entry.parent_connection_id).await
        {
            emit_with_state(
                &state,
                &emitter,
                AcpEvent::QuestionResolved {
                    question_id: question_id.to_string(),
                },
            )
            .await;
        }
        Ok(true)
    }

    /// Cancel a pending `ask_user_question` — the companion's tool call was
    /// canceled (peer-close) or the connection is tearing down. Removes the
    /// one-shot (dropping the sender unblocks the listener with a declined
    /// outcome) and broadcasts `QuestionResolved` so the card clears. No-op if
    /// the question was already answered / gone.
    pub async fn cancel_question(&self, conn_id: &str, question_id: &str) {
        let _ = conn_id;
        let removed = self.pending_questions.lock().await.remove(question_id);
        let Some(entry) = removed else {
            return;
        };
        if let Some((state, emitter)) = self.get_state_and_emitter(&entry.parent_connection_id).await
        {
            emit_with_state(
                &state,
                &emitter,
                AcpEvent::QuestionResolved {
                    question_id: question_id.to_string(),
                },
            )
            .await;
        }
    }

    /// Cancel every pending `ask_user_question` parked on a connection that is
    /// tearing down. The `run_connection` cleanup guard calls this (alongside
    /// the delegation `DelegationBroker::cancel_by_parent` cascade) so question
    /// entries — and the listener tasks parked on them — are reclaimed
    /// synchronously on disconnect, instead of lingering until the companion's
    /// ask socket happens to close. Dropping each entry's sender unblocks its
    /// listener with a declined outcome; the `QuestionResolved` broadcast clears
    /// the card on every client. No-op when nothing is pending for this parent.
    pub async fn cancel_questions_by_parent(&self, conn_id: &str) {
        // Remove every entry for this parent under the lock (dropping their
        // senders unblocks the parked listeners), then emit outside the lock —
        // the registry mutex is never held across an await.
        let drained: Vec<String> = {
            let mut reg = self.pending_questions.lock().await;
            let ids: Vec<String> = reg
                .iter()
                .filter(|(_, e)| e.parent_connection_id == conn_id)
                .map(|(id, _)| id.clone())
                .collect();
            for id in &ids {
                reg.remove(id);
            }
            ids
        };
        if drained.is_empty() {
            return;
        }
        // Best-effort card clear: depending on the teardown path the connection
        // may already be out of the map (`disconnect` removes it before the
        // run_connection cleanup guard fires this sweep), so tolerate `None` — the
        // core removal above already ran and the frontend clears on disconnect.
        if let Some((state, emitter)) = self.get_state_and_emitter(conn_id).await {
            for question_id in drained {
                emit_with_state(&state, &emitter, AcpEvent::QuestionResolved { question_id }).await;
            }
        }
    }

    /// Register a pending Grok `exit_plan_mode` approval on `conn_id`, broadcast
    /// `PlanApprovalRequest` (so every attached client renders the card and a
    /// mid-turn attach recovers it from the snapshot), and return the receiver
    /// the connection's ext handler awaits. `None` when the connection is gone
    /// (nothing to approve) OR when one is already pending on it (the agent is
    /// blocked in a single `exit_plan_mode` call; a second would orphan the
    /// first). Mirrors [`Self::register_question`].
    pub async fn register_plan_approval(
        &self,
        conn_id: &str,
        tool_call_id: String,
        plan_markdown: String,
    ) -> Option<RegisteredPlanApproval> {
        let (state, emitter) = self.get_state_and_emitter(conn_id).await?;
        let approval_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = tokio::sync::oneshot::channel();
        {
            let mut reg = self.pending_plan_approvals.lock().await;
            if reg.values().any(|e| e.parent_connection_id == conn_id) {
                return None;
            }
            reg.insert(
                approval_id.clone(),
                PendingPlanApprovalEntry {
                    parent_connection_id: conn_id.to_string(),
                    sender: tx,
                },
            );
        }
        // Ungated emit: the agent is blocked in the tool call, so the card must
        // show regardless of any turn-flag timing.
        emit_with_state(
            &state,
            &emitter,
            AcpEvent::PlanApprovalRequest {
                approval_id: approval_id.clone(),
                tool_call_id,
                plan_markdown,
            },
        )
        .await;
        // Teardown event-ordering race (mirrors `register_question`): the
        // cleanup guard's `cancel_plan_approvals_by_parent` may have drained this
        // entry between the insert above and the emit just now — its
        // `PlanApprovalResolved` could then have raced ahead of our
        // `PlanApprovalRequest`, leaving a card up with no live backend waiter.
        // Emit a compensating `PlanApprovalResolved` (ordered after our request)
        // and decline.
        if self
            .compensate_if_plan_approval_drained(&approval_id, &state, &emitter)
            .await
        {
            return None;
        }
        Some(RegisteredPlanApproval {
            approval_id,
            answer_rx: rx,
        })
    }

    /// Returns `true` — after emitting a clearing `PlanApprovalResolved` — when
    /// `approval_id` is no longer pending, i.e. a teardown sweep drained it in the
    /// window after its `PlanApprovalRequest` was broadcast. Mirrors
    /// [`Self::compensate_if_question_drained`].
    async fn compensate_if_plan_approval_drained(
        &self,
        approval_id: &str,
        state: &std::sync::Arc<tokio::sync::RwLock<crate::acp::SessionState>>,
        emitter: &EventEmitter,
    ) -> bool {
        if self.pending_plan_approvals.lock().await.contains_key(approval_id) {
            return false;
        }
        emit_with_state(
            state,
            emitter,
            AcpEvent::PlanApprovalResolved {
                approval_id: approval_id.to_string(),
            },
        )
        .await;
        true
    }

    /// Resolve a pending plan approval with the user's decision (from any
    /// client). Removes the one-shot atomically (first answer wins; a duplicate /
    /// already-resolved id is an idempotent no-op), sends the decision to the
    /// blocked ext handler, and broadcasts `PlanApprovalResolved` so the card
    /// clears on every client. Routing uses the entry's stored parent connection
    /// (the `approval_id` is the authoritative key), so a stale `conn_id` from the
    /// caller can't misroute. Mirrors [`Self::answer_question`].
    pub async fn answer_plan_approval(
        &self,
        conn_id: &str,
        approval_id: &str,
        answer: PlanApprovalAnswer,
    ) -> Result<(), AcpError> {
        self.try_answer_plan_approval(conn_id, approval_id, answer)
            .await
            .map(|_| ())
    }

    /// Cowork fork（调度员代答）：同 [`Self::answer_plan_approval`]，返回这次是不是
    /// 答上了（`false`：已经被别人答掉、取消或不在了）。
    pub async fn try_answer_plan_approval(
        &self,
        conn_id: &str,
        approval_id: &str,
        answer: PlanApprovalAnswer,
    ) -> Result<bool, AcpError> {
        let _ = conn_id;
        let entry = self.pending_plan_approvals.lock().await.remove(approval_id);
        let Some(entry) = entry else {
            // Already answered / canceled / gone elsewhere — idempotent success.
            return Ok(false);
        };
        // Ignore a dropped receiver: the handler may have abandoned the wait
        // (teardown) at the same instant; the resolved event below still clears
        // the card.
        let _ = entry.sender.send(answer);
        if let Some((state, emitter)) =
            self.get_state_and_emitter(&entry.parent_connection_id).await
        {
            emit_with_state(
                &state,
                &emitter,
                AcpEvent::PlanApprovalResolved {
                    approval_id: approval_id.to_string(),
                },
            )
            .await;
        }
        Ok(true)
    }

    /// Cancel every pending plan approval parked on a connection that is tearing
    /// down (the `run_connection` cleanup guard calls this). Dropping each
    /// entry's sender resolves the handler's await as a disconnect (Grok keeps
    /// plan mode active, re-surfaces on reconnect); the `PlanApprovalResolved`
    /// broadcast clears the card. Mirrors [`Self::cancel_questions_by_parent`].
    pub async fn cancel_plan_approvals_by_parent(&self, conn_id: &str) {
        let drained: Vec<String> = {
            let mut reg = self.pending_plan_approvals.lock().await;
            let ids: Vec<String> = reg
                .iter()
                .filter(|(_, e)| e.parent_connection_id == conn_id)
                .map(|(id, _)| id.clone())
                .collect();
            for id in &ids {
                reg.remove(id);
            }
            ids
        };
        if drained.is_empty() {
            return;
        }
        // Best-effort card clear: the connection may already be out of the map
        // (disconnect removes it before this sweep), so tolerate `None`.
        if let Some((state, emitter)) = self.get_state_and_emitter(conn_id).await {
            for approval_id in drained {
                emit_with_state(&state, &emitter, AcpEvent::PlanApprovalResolved { approval_id })
                    .await;
            }
        }
    }

    /// Take the prompt locks of every connection working on `rows`: those bound
    /// to one of the conversations, plus those not bound to any conversation
    /// yet whose session is one of theirs (`agent_type` + `external_id`) — a
    /// connection binds its conversation only on its first prompt, so a
    /// conversation opened but not yet prompted is still worked on by it.
    /// Locks are taken in connection-id order, so two moves can't deadlock.
    ///
    /// A connection that appears after this returns is not covered; the
    /// relocation fence (see [`Self::mark_relocated`]) is what stops it from
    /// running a turn in the old folder.
    pub async fn lock_conversation_connections(
        &self,
        rows: &[RelocatingConversation],
    ) -> ConversationConnectionsLock {
        // Read each state after letting go of the map: never wait on a state
        // lock while holding the map lock.
        let all: Vec<_> = {
            let conns = self.connections.lock().await;
            conns
                .iter()
                .map(|(id, conn)| {
                    (
                        id.clone(),
                        conn.agent_type,
                        conn.state.clone(),
                        conn.prompt_lock.clone(),
                    )
                })
                .collect()
        };
        let mut matched = Vec::new();
        for (id, agent_type, state, lock) in all {
            let s = state.read().await;
            let hit = match s.conversation_id {
                Some(cid) => rows.iter().any(|r| r.id == cid),
                None => s.external_id.as_deref().is_some_and(|eid| {
                    rows.iter().any(|r| {
                        r.agent_type == agent_type && r.external_id.as_deref() == Some(eid)
                    })
                }),
            };
            if hit {
                matched.push((id, lock));
            }
        }
        matched.sort_by(|a, b| a.0.cmp(&b.0));
        let mut guards = Vec::with_capacity(matched.len());
        let mut connection_ids = Vec::with_capacity(matched.len());
        for (id, lock) in matched {
            guards.push(lock.lock_owned().await);
            connection_ids.push(id);
        }
        ConversationConnectionsLock {
            connection_ids,
            _guards: guards,
        }
    }

    /// The first reason any connection under `lock` must not be ended now:
    /// everything the idle sweep honours, plus a turn in flight and an open
    /// goal loop (its continuations are turns the agent starts itself, which
    /// `Prompting` never shows). Read while the prompt locks are held, so no
    /// prompt can be admitted between this and the move.
    pub async fn busy_reason(&self, lock: &ConversationConnectionsLock) -> Option<ConnectionBusy> {
        let now = chrono::Utc::now();
        let (states, live): (Vec<_>, std::collections::HashSet<String>) = {
            let conns = self.connections.lock().await;
            (
                lock.connection_ids
                    .iter()
                    .filter_map(|id| conns.get(id).map(|c| c.state.clone()))
                    .collect(),
                conns.keys().cloned().collect(),
            )
        };
        for state in states {
            let s = state.read().await;
            if matches!(
                s.status,
                ConnectionStatus::Disconnected | ConnectionStatus::Error
            ) {
                continue;
            }
            if s.turn_in_flight || s.status == ConnectionStatus::Prompting {
                return Some(ConnectionBusy::Turn);
            }
            if let Some(reason) = teardown_blocker(&s, now, |child| live.contains(child)) {
                return Some(reason);
            }
            // 在跑的目标 `teardown_blocker` 已经报了「目标」；这里接住超过保活
            // 上限的那种：挪动会话不受这个上限影响，和以前一样报「目标」。
            if s.goal_active {
                return Some(ConnectionBusy::Goal);
            }
        }
        None
    }

    /// End every connection under `lock` (all idle — the caller checked
    /// [`Self::busy_reason`]) and then release the locks. `disconnect` does not
    /// take the prompt lock, so ending them while it is held cannot deadlock.
    pub async fn disconnect_locked(&self, lock: ConversationConnectionsLock) -> usize {
        let mut ended = 0;
        for id in &lock.connection_ids {
            if self.disconnect(id).await.is_ok() {
                ended += 1;
            }
        }
        drop(lock);
        ended
    }

    /// Record that the user moved `conversation_ids` to another folder. Call
    /// after the rows are written and before the connection locks are
    /// released, so no prompt is admitted on an old-folder connection in
    /// between.
    pub fn mark_relocated(&self, conversation_ids: &[i32]) {
        let mut set = self.relocated.lock().unwrap_or_else(|e| e.into_inner());
        set.extend(conversation_ids.iter().copied());
    }

    /// For a conversation moved during this process's life, the folder it is in
    /// now (`(folder_id, path)`, read from the database); `None` when it was
    /// never moved — or its row or folder is gone — and no fence applies.
    pub(crate) async fn relocation_fence(
        &self,
        db: &DatabaseConnection,
        conversation_id: i32,
    ) -> Option<(i32, String)> {
        let moved = {
            let set = self.relocated.lock().unwrap_or_else(|e| e.into_inner());
            set.contains(&conversation_id)
        };
        if !moved {
            return None;
        }
        let row = conversation::Entity::find_by_id(conversation_id)
            .one(db)
            .await
            .ok()
            .flatten()?;
        let folder = crate::db::entities::folder::Entity::find_by_id(row.folder_id)
            .one(db)
            .await
            .ok()
            .flatten()?;
        Some((folder.id, folder.path))
    }

    /// Refuse a prompt for a moved conversation on a connection launched
    /// anywhere but the folder the conversation is in now.
    async fn admit_relocated(
        &self,
        db: &DatabaseConnection,
        conversation_id: i32,
        launch_dir: Option<&std::path::Path>,
    ) -> Result<(), AcpError> {
        match self.relocation_fence(db, conversation_id).await {
            Some((folder_id, path)) if !launch_dir_matches(launch_dir, &path) => {
                tracing::info!(
                    conversation_id,
                    folder_id,
                    "[ACP] prompt refused: the conversation was moved out of this \
                     connection's folder"
                );
                Err(AcpError::ConversationMoved {
                    conversation_id,
                    folder_id,
                })
            }
            _ => Ok(()),
        }
    }

    /// [`Self::find_connection_by_conversation_id`] restricted to connections
    /// launched in `dir` (`None`: any).
    pub(crate) async fn find_connection_by_conversation_id_in(
        &self,
        conversation_id: i32,
        dir: Option<&str>,
    ) -> Option<String> {
        let connections = self.connections.lock().await;
        for (id, conn) in connections.iter() {
            let state = conn.state.read().await;
            if state.conversation_id != Some(conversation_id) {
                continue;
            }
            if let Some(dir) = dir {
                if !launch_dir_matches(state.working_dir.as_deref(), dir) {
                    continue;
                }
            }
            return Some(id.clone());
        }
        None
    }

    /// [`Self::find_connection_by_external_id`] restricted to connections
    /// launched in `dir` (`None`: any).
    pub(crate) async fn find_connection_by_external_id_in(
        &self,
        external_id: &str,
        agent_type: AgentType,
        dir: Option<&str>,
    ) -> Option<String> {
        let connections = self.connections.lock().await;
        for (id, conn) in connections.iter() {
            if conn.agent_type != agent_type {
                continue;
            }
            let state = conn.state.read().await;
            if state.external_id.as_deref() != Some(external_id) {
                continue;
            }
            if let Some(dir) = dir {
                if !launch_dir_matches(state.working_dir.as_deref(), dir) {
                    continue;
                }
            }
            return Some(id.clone());
        }
        None
    }

    /// Resolve a conversation_id to its currently-active connection id, if any.
    /// Used by the by-conversation snapshot endpoint and the LifecycleSubscriber.
    /// Per-session state is acquired via `read().await` to avoid the
    /// `try_read`-skip false negative that would intermittently return None
    /// while `emit_with_state` is mid-update — the wait is microseconds.
    pub async fn find_connection_by_conversation_id(&self, conversation_id: i32) -> Option<String> {
        self.find_connection_by_conversation_id_in(conversation_id, None)
            .await
    }

    /// The in-flight user prompt for `conversation_id` and the instant its turn
    /// started, if a turn is currently running on its live connection. `Some`
    /// exactly between `UserMessage` and `TurnComplete` (see
    /// `SessionState.pending_user_message` / `pending_user_message_started_at`);
    /// `None` when no connection is bound to the conversation or no turn is in
    /// flight.
    ///
    /// Used by the detail endpoint to stamp the persisted in-flight user turn
    /// with the broadcast `message_id`, so a cross-client viewer's synthesized
    /// turn (keyed by that same id) dedups against it instead of rendering a
    /// second copy. The start instant lets the matcher tell the in-flight prompt
    /// apart from a prior identical one. One lock pass over the connections map,
    /// mirroring `find_connection_by_conversation_id`.
    pub async fn pending_user_message_for_conversation(
        &self,
        conversation_id: i32,
    ) -> Option<(
        crate::acp::session_state::PendingUserMessage,
        Option<chrono::DateTime<chrono::Utc>>,
    )> {
        let connections = self.connections.lock().await;
        for conn in connections.values() {
            let state = conn.state.read().await;
            if state.conversation_id == Some(conversation_id) {
                return state
                    .pending_user_message
                    .clone()
                    .map(|pending| (pending, state.pending_user_message_started_at));
            }
        }
        None
    }

    /// Resolve an `(external_id, agent_type)` (agent session) to its
    /// currently-active connection id, if any. Sibling to
    /// `find_connection_by_conversation_id`, used as the discovery fallback for
    /// the cross-client viewer attach: a connection binds its `conversation_id`
    /// only on the first prompt, but its `external_id` is set as soon as the
    /// session starts — so for a historical conversation opened by a second
    /// client *before* anyone has sent a prompt, the by-conversation lookup
    /// misses while this one still finds the live owner, letting the second
    /// client attach as a viewer instead of reusing the connection as a
    /// (mis-tagged) owner and later tearing it down.
    ///
    /// `agent_type` is part of the match because `external_id` is unique only
    /// per agent (`UNIQUE(external_id, agent_type)`), not globally — without it,
    /// a session id shared across two agents could attach a viewer to the wrong
    /// agent's connection.
    pub async fn find_connection_by_external_id(
        &self,
        external_id: &str,
        agent_type: AgentType,
    ) -> Option<String> {
        self.find_connection_by_external_id_in(external_id, agent_type, None)
            .await
    }
}

/// Production impl of `ConnectionSpawner` used by `DelegationBroker`.
///
/// Bundles `Arc<ConnectionManager>` with `Arc<AppDatabase>` because
/// `cancel` writes the cancelled status onto the conversation row, which
/// happens inside `ConnectionManager::cancel`. The wrapper exists so the
/// broker can depend on a small `dyn`-able interface instead of pulling
/// in the full `AppState` graph.
///
/// `data_dir` is required so `spawn` can build a runtime env that
/// includes the git credential helper — without it, delegated subagents
/// fail any git command that depends on the codeg-injected helper.
/// The internal suffix carrying an assistant brief, if there is one.
fn brief_suffix(brief: Option<String>) -> Vec<PromptInputBlock> {
    brief
        .map(|text| vec![PromptInputBlock::Text { text }])
        .unwrap_or_default()
}

/// 委托子智能体能沿用的父会话模式（#1119）：父子是同一种智能体、父连接报过模式、
/// 当前模式在它可选的模式里，才原样给出；别的情况给 `None`，子智能体照它自己的默认。
/// 先看会话模式；没报会话模式列表、模式走配置项 `mode` 的智能体（Kiro、Hermes、
/// ZCode 这类）看那个配置项。
fn inheritable_parent_mode(
    parent: &crate::acp::session_state::SessionState,
    child_agent: AgentType,
) -> Option<crate::acp::delegation::spawner::InheritedMode> {
    use crate::acp::delegation::spawner::InheritedMode;
    if parent.agent_type != child_agent {
        return None;
    }
    if let (Some(modes), Some(current)) = (
        parent.modes.as_ref(),
        parent.current_mode.as_deref().filter(|m| !m.is_empty()),
    ) {
        if modes.available_modes.iter().any(|m| m.id == current) {
            return Some(InheritedMode::Session(current.to_string()));
        }
    }
    let select = parent
        .config_options
        .as_ref()?
        .iter()
        .find(|o| o.id == InheritedMode::CONFIG_ID)
        .and_then(|o| match &o.kind {
            crate::acp::types::SessionConfigKindInfo::Select(sel) => Some(sel),
            _ => None,
        })?;
    let current = select.current_value.as_str();
    let offered = select
        .options
        .iter()
        .chain(select.groups.iter().flat_map(|g| g.options.iter()))
        .any(|o| o.value == current);
    (offered && !current.is_empty()).then(|| InheritedMode::ConfigOption(current.to_string()))
}

/// 连接现在的配置项 `mode` 的值（#1119），没有这个配置项给 `None`。
fn current_mode_config_value(state: &crate::acp::session_state::SessionState) -> Option<String> {
    use crate::acp::delegation::spawner::InheritedMode;
    state
        .config_options
        .as_ref()?
        .iter()
        .find(|o| o.id == InheritedMode::CONFIG_ID)
        .and_then(|o| match &o.kind {
            crate::acp::types::SessionConfigKindInfo::Select(sel) => {
                Some(sel.current_value.clone())
            }
            _ => None,
        })
}

/// 等智能体确认换好模式的上限（#1119）。新起的子连接还要先等完握手
/// （`spawn_handshake_timeout`），这个是握手之外再多等的。
const MODE_CONFIRM_WAIT: std::time::Duration = std::time::Duration::from_secs(15);

#[derive(Clone)]
pub struct ConnectionManagerSpawner {
    pub manager: Arc<ConnectionManager>,
    pub db: Arc<AppDatabase>,
    pub data_dir: Arc<PathBuf>,
}

#[async_trait::async_trait]
impl crate::acp::delegation::spawner::ConnectionSpawner for ConnectionManagerSpawner {
    async fn spawn(
        &self,
        parent_connection_id: &str,
        agent_type: AgentType,
        working_dir: Option<String>,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
    ) -> Result<String, crate::acp::delegation::spawner::SpawnerError> {
        use crate::acp::delegation::spawner::SpawnerError;
        // Resolve the parent connection so we can inherit its emitter and
        // owner_window. Falling back is not safe: a child whose emitter is
        // wired to a different broadcaster would emit events the frontend
        // never sees.
        let (emitter, owner_window, parent_working_dir) = {
            let conns = self.manager.connections.lock().await;
            let parent = conns.get(parent_connection_id).ok_or_else(|| {
                SpawnerError::Spawn(format!(
                    "parent connection {parent_connection_id} not found"
                ))
            })?;
            let pwd = {
                let s = parent.state.read().await;
                s.working_dir
                    .as_ref()
                    .map(|p| p.to_string_lossy().to_string())
            };
            (
                parent.emitter.clone(),
                parent.owner_window_label.clone(),
                pwd,
            )
        };
        let effective_working_dir = working_dir.or(parent_working_dir);

        // Build the same runtime env `acp_connect` would build for a
        // user-initiated session — disabled check, settings overrides,
        // model provider creds, git helper. Without this, delegated
        // subagents would skip the user's configuration entirely.
        let runtime_env = crate::commands::acp::build_session_runtime_env(
            &self.db,
            agent_type,
            None,
            self.data_dir.as_path(),
        )
        .await
        .map_err(|e| SpawnerError::Spawn(e.to_string()))?;

        let connection_id = self
            .manager
            .spawn_agent(
                agent_type,
                effective_working_dir,
                None,
                runtime_env,
                owner_window,
                emitter,
                preferred_mode_id,
                preferred_config_values,
            )
            .await
            .map_err(|e| SpawnerError::Spawn(e.to_string()))?;
        // A fresh session is always a new connection. The broker sends the
        // child's prompt only after this returns, so the tag is in place first.
        self.manager
            .inherit_cli_run_tag(parent_connection_id, &connection_id)
            .await;
        Ok(connection_id)
    }

    async fn send_prompt_linked_for_delegation(
        &self,
        conn_id: &str,
        task: String,
        link: crate::acp::delegation::spawner::DelegationLink,
        brief: Option<String>,
    ) -> Result<i32, crate::acp::delegation::spawner::SpawnerError> {
        use crate::acp::delegation::spawner::SpawnerError;
        // The child has no caller-supplied conversation_id (it's brand new).
        // folder_id must be None too — the manager's create-new-row branch
        // requires folder_id, which we resolve from the child's working_dir
        // via folder_service. Do that lookup here so the trait stays small.
        let working_dir_pathbuf = {
            let conns = self.manager.connections.lock().await;
            let conn = conns
                .get(conn_id)
                .ok_or_else(|| SpawnerError::Send(format!("child {conn_id} not found")))?;
            let s = conn.state.read().await;
            s.working_dir.clone()
        };
        let folder_path = working_dir_pathbuf
            .ok_or_else(|| {
                SpawnerError::Send(
                    "child connection has no working_dir; cannot derive folder_id".into(),
                )
            })?
            .to_string_lossy()
            .to_string();
        // `ensure_folder_for_path`, NOT `add_folder`: the row exists to carry the
        // child's `folder_id` and to resolve its cwd on resume, and neither of
        // those reads `is_open`. Opening it would turn whatever `working_dir` the
        // agent picked — a PR checkout under /tmp, a throwaway worktree — into a
        // top-level project in the user's sidebar, and would silently reopen a
        // folder the user had closed.
        let folder =
            crate::db::service::folder_service::ensure_folder_for_path(&self.db.conn, &folder_path)
                .await
                .map_err(|e| SpawnerError::Send(format!("ensure_folder_for_path: {e}")))?;

        let result = self
            .manager
            .send_prompt_linked_for_child(
                &self.db,
                conn_id,
                vec![PromptInputBlock::Text { text: task }],
                Some(folder.id),
                None,
                Some(link),
                brief_suffix(brief),
            )
            .await
            .map_err(|e| SpawnerError::Send(e.to_string()))?;
        result.ok_or_else(|| {
            SpawnerError::Send(
                "send_prompt_linked succeeded but no conversation_id was bound".into(),
            )
        })
    }

    async fn spawn_for_resume(
        &self,
        parent_connection_id: &str,
        agent_type: AgentType,
        working_dir: Option<String>,
        external_session_id: &str,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
    ) -> Result<crate::acp::delegation::spawner::ResumedSpawn, crate::acp::delegation::spawner::SpawnerError>
    {
        use crate::acp::delegation::spawner::{ResumedSpawn, SpawnerError};
        // Same parent inheritance as `spawn` — a resumed child whose emitter is
        // wired to a different broadcaster would stream to nobody.
        let (emitter, owner_window, parent_working_dir) = {
            let conns = self.manager.connections.lock().await;
            let parent = conns.get(parent_connection_id).ok_or_else(|| {
                SpawnerError::Spawn(format!(
                    "parent connection {parent_connection_id} not found"
                ))
            })?;
            let pwd = {
                let s = parent.state.read().await;
                s.working_dir
                    .as_ref()
                    .map(|p| p.to_string_lossy().to_string())
            };
            (
                parent.emitter.clone(),
                parent.owner_window_label.clone(),
                pwd,
            )
        };
        let effective_working_dir = working_dir.or(parent_working_dir);

        let runtime_env = crate::commands::acp::build_session_runtime_env(
            &self.db,
            agent_type,
            None,
            self.data_dir.as_path(),
        )
        .await
        .map_err(|e| SpawnerError::Spawn(e.to_string()))?;

        // `session_id = Some(..)` is the whole difference vs `spawn`: the
        // connection loads the child's prior agent session (and its context)
        // instead of minting a fresh one — unless a live connection already
        // represents that session (e.g. the user has the canceled child open
        // in a tab), which the dedup hands back instead. The broker must know
        // which, because its failure teardown may only disconnect a connection
        // this call actually created; and a reused connection must not take
        // the parent's CLI run tag, or the run's policy would answer the cards
        // of a session a person is driving. `reused` is the dedup's own
        // verdict, so a connection appearing just before the spawn cannot slip
        // past it.
        let outcome = self
            .manager
            .spawn_agent_with_outcome(
                agent_type,
                effective_working_dir,
                Some(external_session_id.to_string()),
                runtime_env,
                owner_window,
                emitter,
                preferred_mode_id,
                preferred_config_values,
            )
            .await
            .map_err(|e| SpawnerError::Spawn(e.to_string()))?;
        if !outcome.reused {
            self.manager
                .inherit_cli_run_tag(parent_connection_id, &outcome.connection_id)
                .await;
        }
        Ok(ResumedSpawn {
            connection_id: outcome.connection_id,
            reused: outcome.reused,
        })
    }

    async fn send_resume_prompt(
        &self,
        conn_id: &str,
        prompt: String,
        folder_id: i32,
        child_conversation_id: i32,
        brief: Option<String>,
    ) -> Result<(), crate::acp::delegation::spawner::SpawnerError> {
        use crate::acp::delegation::spawner::SpawnerError;
        // Adopt the child's EXISTING row (caller-supplied path) — no delegation
        // link: the row already carries parent_id / parent_tool_use_id /
        // delegation_call_id from the original delegation, and
        // `send_prompt_linked` rejects a link combined with an explicit
        // conversation_id precisely because adopted rows own their linkage.
        self.manager
            .send_prompt_linked_for_child(
                &self.db,
                conn_id,
                vec![PromptInputBlock::Text { text: prompt }],
                Some(folder_id),
                Some(child_conversation_id),
                None,
                brief_suffix(brief),
            )
            .await
            .map(|_| ())
            .map_err(|e| SpawnerError::Send(e.to_string()))
    }

    async fn parent_mode_for_child(
        &self,
        parent_connection_id: &str,
        agent_type: AgentType,
    ) -> Option<crate::acp::delegation::spawner::InheritedMode> {
        let state = {
            let conns = self.manager.connections.lock().await;
            conns.get(parent_connection_id)?.state.clone()
        };
        let s = state.read().await;
        inheritable_parent_mode(&s, agent_type)
    }

    async fn ensure_mode(
        &self,
        conn_id: &str,
        mode: &crate::acp::delegation::spawner::InheritedMode,
    ) -> Result<(), crate::acp::delegation::spawner::SpawnerError> {
        use crate::acp::delegation::spawner::{InheritedMode, SpawnerError};
        let state = self
            .manager
            .get_state(conn_id)
            .await
            .ok_or_else(|| SpawnerError::Spawn(format!("connection {conn_id} not found")))?;
        let mode_id = mode.value();
        let already = {
            let s = state.read().await;
            match mode {
                InheritedMode::Session(m) => s.current_mode.as_deref() == Some(m.as_str()),
                InheritedMode::ConfigOption(v) => {
                    current_mode_config_value(&s).as_deref() == Some(v.as_str())
                }
            }
        };
        if already {
            return Ok(());
        }
        // 等智能体确认换好了再往下走：没确认就发提示词，子智能体可能还按原来的
        // 模式执行命令。新起的连接会话还没建好时 `current_mode` 还是空的，切换命令
        // 排在命令队列里，等会话建好、启动偏好套完才处理，排在提示词前面；
        // 所以上限要把握手的时间也算进去。
        let wait = self.manager.spawn_handshake_timeout + MODE_CONFIRM_WAIT;
        // 配置项模式走 `set_config_option`，确认回来的是配置项现在的值。
        let answer = match mode {
            InheritedMode::Session(_) => {
                tokio::time::timeout(
                    wait,
                    self.manager.set_mode_and_wait(conn_id, mode_id.to_string()),
                )
                .await
            }
            InheritedMode::ConfigOption(_) => {
                tokio::time::timeout(
                    wait,
                    self.manager.set_config_option_and_wait(
                        conn_id,
                        InheritedMode::CONFIG_ID.to_string(),
                        mode_id.to_string(),
                    ),
                )
                .await
            }
        };
        match answer {
            Ok(Ok(SetterOutcome::Confirmed { current })) if current == mode_id => Ok(()),
            Ok(Ok(other)) => Err(SpawnerError::Spawn(format!(
                "agent did not confirm mode {mode_id}: {other:?}"
            ))),
            Ok(Err(e)) => Err(SpawnerError::Spawn(e.to_string())),
            Err(_) => Err(SpawnerError::Spawn(format!(
                "agent did not answer the switch to mode {mode_id} in time"
            ))),
        }
    }

    async fn has_live_connection_for_conversation(&self, conversation_id: i32) -> bool {
        self.manager
            .find_connection_by_conversation_id(conversation_id)
            .await
            .is_some()
    }

    async fn cancel(
        &self,
        conn_id: &str,
    ) -> Result<(), crate::acp::delegation::spawner::SpawnerError> {
        self.manager
            .cancel(&self.db.conn, conn_id)
            .await
            .map_err(|e| crate::acp::delegation::spawner::SpawnerError::Cancel(e.to_string()))
    }

    async fn disconnect(
        &self,
        conn_id: &str,
    ) -> Result<(), crate::acp::delegation::spawner::SpawnerError> {
        self.manager
            .disconnect(conn_id)
            .await
            .map_err(|e| crate::acp::delegation::spawner::SpawnerError::Disconnect(e.to_string()))
    }
}

/// Production impl of `ParentSessionLookup` for the delegation listener.
/// Resolves the parent's current `conversation_id` by reading its
/// `SessionState`. Bundled with `ConnectionManagerSpawner` here so the
/// concrete wiring lives next to the manager it depends on.
#[derive(Clone)]
pub struct ConnectionManagerParentLookup {
    pub manager: Arc<ConnectionManager>,
}

#[async_trait::async_trait]
impl crate::acp::delegation::listener::ParentSessionLookup for ConnectionManagerParentLookup {
    async fn current_conversation_id(&self, parent_connection_id: &str) -> Option<i32> {
        let state = self.manager.get_state(parent_connection_id).await?;
        let snapshot = state.read().await;
        snapshot.conversation_id
    }
}

/// Production impl of `SessionFeedbackAccess` for the delegation listener's
/// `check_user_feedback` arm. Resolves the parent connection's pending feedback
/// by delegating to `ConnectionManager::read_pending_feedback` /
/// `commit_feedback_delivered`. Mirrors
/// `ConnectionManagerParentLookup` so the listener stays unit-testable with an
/// in-memory stub.
#[derive(Clone)]
pub struct ConnectionManagerFeedbackLookup {
    pub manager: Arc<ConnectionManager>,
}

#[async_trait::async_trait]
impl SessionFeedbackAccess for ConnectionManagerFeedbackLookup {
    async fn read_pending_feedback(
        &self,
        parent_connection_id: &str,
    ) -> Vec<PendingFeedback> {
        self.manager
            .read_pending_feedback(parent_connection_id)
            .await
    }

    async fn commit_feedback_delivered(&self, parent_connection_id: &str, ids: Vec<String>) {
        self.manager
            .commit_feedback_delivered(parent_connection_id, ids)
            .await
    }
}

/// Production impl of `SessionQuestionAccess` for the delegation listener's
/// `ask_user_question` arm. Registers / cancels the parent connection's pending
/// question by delegating to `ConnectionManager`. Mirrors
/// `ConnectionManagerFeedbackLookup` so the listener stays unit-testable with an
/// in-memory stub.
#[derive(Clone)]
pub struct ConnectionManagerQuestionLookup {
    pub manager: Arc<ConnectionManager>,
}

#[async_trait::async_trait]
impl SessionQuestionAccess for ConnectionManagerQuestionLookup {
    async fn register_question(
        &self,
        parent_connection_id: &str,
        questions: Vec<QuestionSpec>,
    ) -> Option<RegisteredQuestion> {
        self.manager
            .register_question(parent_connection_id, questions)
            .await
    }

    async fn register_yielding_question(
        &self,
        parent_connection_id: &str,
        questions: Vec<QuestionSpec>,
    ) -> Option<RegisteredQuestion> {
        self.manager
            .register_yielding_question(parent_connection_id, questions)
            .await
    }

    async fn cancel_question(&self, parent_connection_id: &str, question_id: &str) {
        self.manager
            .cancel_question(parent_connection_id, question_id)
            .await
    }

    async fn cancel_questions_by_parent(&self, parent_connection_id: &str) {
        self.manager
            .cancel_questions_by_parent(parent_connection_id)
            .await
    }
}

/// Production impl of [`SessionPlanApprovalAccess`] for the Grok `exit_plan_mode`
/// ext bridge. Registers / cancels the parent connection's pending plan approval
/// by delegating to `ConnectionManager`. Mirrors `ConnectionManagerQuestionLookup`
/// so the connection handler stays unit-testable with an in-memory stub.
#[derive(Clone)]
pub struct ConnectionManagerPlanApprovalLookup {
    pub manager: Arc<ConnectionManager>,
}

#[async_trait::async_trait]
impl SessionPlanApprovalAccess for ConnectionManagerPlanApprovalLookup {
    async fn register_plan_approval(
        &self,
        parent_connection_id: &str,
        tool_call_id: String,
        plan_markdown: String,
    ) -> Option<RegisteredPlanApproval> {
        self.manager
            .register_plan_approval(parent_connection_id, tool_call_id, plan_markdown)
            .await
    }

    async fn cancel_plan_approvals_by_parent(&self, parent_connection_id: &str) {
        self.manager
            .cancel_plan_approvals_by_parent(parent_connection_id)
            .await
    }
}

/// Turn what the probe session holds into the snapshot an editor reads.
///
/// Three steps, in this order:
///   1. drop the options no launch replays a saved value for
///      ([`config_option_never_replayed`]) — an editor offering one would store
///      a pick that is never applied (cline's provider, owned by the agent's
///      settings panel; env-pinned ones never reach the snapshot at all);
///   2. record which requested options the session did not end up holding
///      (`unapplied_config_ids`) — off this same snapshot, so no later push
///      can make it disagree with the options returned. `asserted` is what the
///      establishment confirmed holding (`SessionState::asserted_config_values`):
///      a pick it replayed under the spelling the agent lists now
///      (`heal_retired_model_pick`) took if the session holds THAT spelling;
///   3. only then rewrite the applied options to the agent's own pick
///      ([`report_agent_chosen_values`]), after which a requested model the
///      session never switched to would be indistinguishable from one it did.
///
/// [`config_option_never_replayed`]: crate::acp::connection::config_option_never_replayed
fn finish_probe_snapshot(
    mut snapshot: AgentOptionsSnapshot,
    agent_type: AgentType,
    env_pinned: &[String],
    requested: &BTreeMap<String, String>,
    asserted: &BTreeMap<String, String>,
    agent_chosen: &BTreeMap<String, String>,
) -> AgentOptionsSnapshot {
    use crate::acp::connection::config_option_never_replayed;
    let never_replayed = |id: &str| config_option_never_replayed(agent_type, env_pinned, id);
    snapshot
        .config_options
        .retain(|option| !never_replayed(&option.id));
    snapshot.unapplied_config_ids = unapplied_config_ids(
        &snapshot.config_options,
        requested,
        asserted,
        never_replayed,
    );
    if !requested.is_empty() {
        let applied_ids: Vec<String> = requested.keys().cloned().collect();
        report_agent_chosen_values(&mut snapshot.config_options, &applied_ids, agent_chosen);
    }
    snapshot
}

/// The requested options the probe session does not hold the requested value
/// for: rejected, skipped as no longer offered, or not listed at all — in
/// request order. A value counts as held under its requested spelling or the
/// one the establishment replayed and confirmed (`asserted`, see
/// [`finish_probe_snapshot`]). Options codeg never replays (`never_replayed`)
/// are left out: they are not in the snapshot, and no request could have set
/// them.
fn unapplied_config_ids(
    options: &[crate::acp::types::SessionConfigOptionInfo],
    requested: &BTreeMap<String, String>,
    asserted: &BTreeMap<String, String>,
    never_replayed: impl Fn(&str) -> bool,
) -> Vec<String> {
    use crate::acp::types::SessionConfigKindInfo;
    let holds = |id: &str, value: &str| {
        options
            .iter()
            .find(|o| o.id == id)
            .is_some_and(|o| match &o.kind {
                SessionConfigKindInfo::Select(select) => select.current_value == value,
                SessionConfigKindInfo::Boolean(boolean) => {
                    boolean.current_value == (value == "true")
                }
            })
    };
    requested
        .iter()
        .filter(|(id, _)| !never_replayed(id))
        .filter(|(id, value)| {
            let replayed_as = asserted.get(*id).filter(|healed| healed != value);
            !(holds(id, value) || replayed_as.is_some_and(|healed| holds(id, healed)))
        })
        .map(|(id, _)| id.clone())
        .collect()
}

/// Make every option the probe applied a caller's selection to report the value
/// the agent picked on its own, instead of that selection.
///
/// Every consumer of the probe's snapshot reads an option's current value as
/// what it runs when the caller leaves it unset: the delegation settings panel
/// names its "Default" choice after it, and the task and automation editors
/// show and pin it for an option nobody touched. For an applied option that is
/// the agent's own pick, which the session no longer holds once the selection
/// is in — reporting the selection would label the user's model as the agent's
/// default. The options the agent derived from the selection (opencode's
/// `effort`, re-listed per model) keep the value it answered, because that is
/// what they run when unset given the selection.
///
/// `agent_chosen` is the establishment's own answer
/// (`SessionState::agent_chosen_config_values`). An applied id the agent never
/// answered with, or the snapshot does not carry, is left alone.
fn report_agent_chosen_values(
    options: &mut [crate::acp::types::SessionConfigOptionInfo],
    applied_ids: &[String],
    agent_chosen: &BTreeMap<String, String>,
) {
    use crate::acp::types::SessionConfigKindInfo;
    for option in options
        .iter_mut()
        .filter(|option| applied_ids.contains(&option.id))
    {
        let Some(chosen) = agent_chosen.get(&option.id) else {
            continue;
        };
        match &mut option.kind {
            SessionConfigKindInfo::Select(select) => select.current_value = chosen.clone(),
            SessionConfigKindInfo::Boolean(boolean) => boolean.current_value = chosen == "true",
        }
    }
}

pub mod auto_resume_send;
mod fork_unsynced;
mod idle_reap;
#[cfg(test)]
mod idle_reap_tests;
mod resume_dedup;
mod send_status;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::connection::AgentConnection;

    /// 进程还在跑（僵尸不算）。
    #[cfg(target_os = "linux")]
    fn process_is_running(pid: &str) -> bool {
        match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            Ok(stat) => stat
                .rsplit_once(')')
                .and_then(|(_, rest)| rest.trim_start().chars().next())
                .is_some_and(|state| state != 'Z'),
            Err(_) => false,
        }
    }

    /// 程序退出时：智能体收到 SIGTERM 就走了，它起的命令不理 SIGTERM。
    /// 运行时随后关掉，挂在运行时上的后台任务都会被取消；`kill_tree_and_wait`
    /// 返回之前就得把这个命令收掉，不能指望后台任务。
    #[cfg(target_os = "linux")]
    #[test]
    fn kill_tree_and_wait_ends_group_members_that_ignore_sigterm_before_returning() {
        use std::sync::atomic::{AtomicU32, Ordering};
        use tokio::io::AsyncBufReadExt;

        struct HardKillOnDrop(String);
        impl Drop for HardKillOnDrop {
            fn drop(&mut self) {
                let _ = std::process::Command::new("kill")
                    .args(["-9", &self.0])
                    .stderr(std::process::Stdio::null())
                    .status();
            }
        }

        let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
        let sleeper = rt.block_on(async {
            let mut cmd = tokio::process::Command::new("/bin/sh");
            cmd.args(["-c", "(trap '' TERM; exec sleep 300) & echo $!; wait"])
                .stdout(std::process::Stdio::piped())
                .process_group(0);
            let mut child = cmd.spawn().expect("spawn sh");
            let cell = Arc::new(AtomicU32::new(child.id().expect("pid")));
            let stdout = child.stdout.take().expect("stdout");
            let mut lines = tokio::io::BufReader::new(stdout).lines();
            let pid = lines.next_line().await.expect("read").expect("sleeper pid");
            let sleeper = HardKillOnDrop(pid.trim().to_string());
            // 等子 shell 装好 trap、换成 sleep 以后再动手。
            for _ in 0..100 {
                let comm = std::fs::read_to_string(format!("/proc/{}/comm", sleeper.0))
                    .unwrap_or_default();
                if comm.trim() == "sleep" {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }

            let reaper_cell = cell.clone();
            tokio::spawn(async move {
                let _ = child.wait().await;
                reaper_cell.store(0, Ordering::SeqCst);
            });
            let swept = tokio::task::spawn_blocking(move || kill_tree_and_wait(&cell))
                .await
                .expect("sweep");
            assert!(swept);
            sleeper
        });
        // 程序退出：运行时关掉，上面挂着的任务一个不剩。
        drop(rt);

        std::thread::sleep(std::time::Duration::from_millis(300));
        assert!(
            !process_is_running(&sleeper.0),
            "退出清理返回后，智能体起的、不理 SIGTERM 的命令还在跑：{}",
            sleeper.0
        );
    }

    /// 程序退出时：智能体用 `setsid` 起的后台命令既不在它的进程组里，也被
    /// 过继走、不在进程树里了。`kill_tree_and_wait` 返回、运行时关掉以后，
    /// 它也不能还在跑。
    #[cfg(target_os = "linux")]
    #[test]
    fn kill_tree_and_wait_ends_commands_that_left_the_group_and_the_tree() {
        use std::sync::atomic::{AtomicU32, Ordering};
        use tokio::io::AsyncBufReadExt;

        struct HardKillOnDrop(String);
        impl Drop for HardKillOnDrop {
            fn drop(&mut self) {
                let _ = std::process::Command::new("kill")
                    .args(["-9", &self.0])
                    .stderr(std::process::Stdio::null())
                    .status();
            }
        }

        let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
        let sleeper = rt.block_on(async {
            let agent = crate::acp::agent_process::AcpAgent::from_args([
                "/bin/sh",
                "-c",
                "(setsid nohup sleep 300 >/dev/null 2>&1 & echo $!); while :; do sleep 1; done",
            ])
            .unwrap();
            let (_stdin, stdout, _stderr, mut child) = agent.spawn_process().expect("spawn agent");
            let cell = Arc::new(AtomicU32::new(child.id().expect("pid")));
            let mut lines = tokio::io::BufReader::new(stdout).lines();
            let pid = lines.next_line().await.expect("read").expect("sleeper pid");
            let sleeper = HardKillOnDrop(pid.trim().to_string());
            for _ in 0..100 {
                let comm = std::fs::read_to_string(format!("/proc/{}/comm", sleeper.0))
                    .unwrap_or_default();
                if comm.trim() == "sleep" {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }

            let reaper_cell = cell.clone();
            tokio::spawn(async move {
                let _ = child.wait().await;
                reaper_cell.store(0, Ordering::SeqCst);
            });
            let swept = tokio::task::spawn_blocking(move || kill_tree_and_wait(&cell))
                .await
                .expect("sweep");
            assert!(swept);
            sleeper
        });
        drop(rt);

        std::thread::sleep(std::time::Duration::from_millis(300));
        assert!(
            !process_is_running(&sleeper.0),
            "退出清理返回后，智能体用 setsid 起的后台命令还在跑：{}",
            sleeper.0
        );
    }

    /// 同上，但命令用 `env -i` 清掉了标记，还不理 SIGTERM：
    /// `kill_tree_and_wait` 返回、运行时关掉以后也不能还在跑。
    #[cfg(target_os = "linux")]
    #[test]
    fn kill_tree_and_wait_ends_commands_that_cleared_their_environment() {
        use std::sync::atomic::{AtomicU32, Ordering};
        use tokio::io::AsyncBufReadExt;

        struct HardKillOnDrop(String);
        impl Drop for HardKillOnDrop {
            fn drop(&mut self) {
                let _ = std::process::Command::new("kill")
                    .args(["-9", &self.0])
                    .stderr(std::process::Stdio::null())
                    .status();
            }
        }

        let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
        let sleeper = rt.block_on(async {
            let agent = crate::acp::agent_process::AcpAgent::from_args([
                "/bin/sh",
                "-c",
                "(env -i /usr/bin/setsid /bin/sh -c 'trap \"\" TERM; exec /bin/sleep 300' >/dev/null 2>&1 & echo $!); while :; do sleep 1; done",
            ])
            .unwrap();
            let (_stdin, stdout, _stderr, mut child) = agent.spawn_process().expect("spawn agent");
            let cell = Arc::new(AtomicU32::new(child.id().expect("pid")));
            let mut lines = tokio::io::BufReader::new(stdout).lines();
            let pid = lines.next_line().await.expect("read").expect("sleeper pid");
            let sleeper = HardKillOnDrop(pid.trim().to_string());
            for _ in 0..100 {
                let comm = std::fs::read_to_string(format!("/proc/{}/comm", sleeper.0))
                    .unwrap_or_default();
                if comm.trim() == "sleep" {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }

            let reaper_cell = cell.clone();
            tokio::spawn(async move {
                let _ = child.wait().await;
                reaper_cell.store(0, Ordering::SeqCst);
            });
            let swept = tokio::task::spawn_blocking(move || kill_tree_and_wait(&cell))
                .await
                .expect("sweep");
            assert!(swept);
            sleeper
        });
        drop(rt);

        std::thread::sleep(std::time::Duration::from_millis(300));
        assert!(
            !process_is_running(&sleeper.0),
            "退出清理返回后，智能体用 env -i 起的后台命令还在跑：{}",
            sleeper.0
        );
    }

    /// A select option holding `current`; its value list plays no part here.
    fn probe_option(id: &str, current: &str) -> crate::acp::types::SessionConfigOptionInfo {
        use crate::acp::types::{SessionConfigKindInfo, SessionConfigSelectInfo};
        crate::acp::types::SessionConfigOptionInfo {
            id: id.to_string(),
            name: id.to_string(),
            description: None,
            category: None,
            kind: SessionConfigKindInfo::Select(SessionConfigSelectInfo {
                current_value: current.to_string(),
                options: Vec::new(),
                groups: Vec::new(),
            }),
            recommended_value: None,
        }
    }

    fn probe_snapshot(
        options: Vec<crate::acp::types::SessionConfigOptionInfo>,
    ) -> AgentOptionsSnapshot {
        AgentOptionsSnapshot {
            modes: None,
            config_options: options,
            available_commands: Vec::new(),
            prompt_capabilities: None,
            unapplied_config_ids: Vec::new(),
        }
    }

    fn current_of(snapshot: &AgentOptionsSnapshot, id: &str) -> Option<String> {
        use crate::acp::types::SessionConfigKindInfo;
        snapshot
            .config_options
            .iter()
            .find(|o| o.id == id)
            .map(|o| match &o.kind {
                SessionConfigKindInfo::Select(select) => select.current_value.clone(),
                SessionConfigKindInfo::Boolean(boolean) => boolean.current_value.to_string(),
            })
    }

    /// Cline advertises `provider` whenever the launch did NOT pin it (no
    /// `CLINE_PROVIDER` — the env filter would otherwise have removed it before
    /// this, and the test would pass for the wrong reason). No launch replays a
    /// saved provider, so no editor may offer one. Another agent's option of
    /// the same id is untouched.
    #[test]
    fn the_probe_leaves_out_what_no_launch_replays() {
        let cline = finish_probe_snapshot(
            probe_snapshot(vec![
                probe_option("provider", "cline"),
                probe_option("model", "claude-sonnet"),
            ]),
            AgentType::Cline,
            &[],
            &BTreeMap::new(),
            &BTreeMap::new(),
            &BTreeMap::new(),
        );
        assert_eq!(current_of(&cline, "provider"), None);
        assert_eq!(
            current_of(&cline, "model").as_deref(),
            Some("claude-sonnet")
        );

        let codex = finish_probe_snapshot(
            probe_snapshot(vec![probe_option("provider", "openai")]),
            AgentType::Codex,
            &[],
            &BTreeMap::new(),
            &BTreeMap::new(),
            &BTreeMap::new(),
        );
        assert_eq!(current_of(&codex, "provider").as_deref(), Some("openai"));
    }

    /// The probe and the launch replay ask the SAME question.
    #[test]
    fn never_replayed_is_one_rule_for_the_probe_and_the_replay() {
        use crate::acp::connection::config_option_never_replayed as never;
        assert!(never(AgentType::Cline, &[], "provider"));
        assert!(!never(AgentType::Cline, &[], "model"));
        assert!(!never(AgentType::Codex, &[], "provider"));
        let pinned = vec!["sandbox".to_string()];
        assert!(never(AgentType::Codex, &pinned, "sandbox"));
    }

    /// The editor asked for model B. The session holding A — the switch was
    /// rejected or skipped — lists `model`; holding B lists nothing. Decided
    /// BEFORE the applied options are rewritten to the agent's own pick (A
    /// here, deliberately different from the request), or B-held and
    /// A-held would read the same.
    #[test]
    fn the_probe_says_whether_the_requested_model_took() {
        let requested = BTreeMap::from([("model".to_string(), "model-b".to_string())]);
        let agent_chosen = BTreeMap::from([("model".to_string(), "model-a".to_string())]);

        let switched = finish_probe_snapshot(
            probe_snapshot(vec![
                probe_option("model", "model-b"),
                probe_option("effort", "high"),
            ]),
            AgentType::OpenCode,
            &[],
            &requested,
            &BTreeMap::new(),
            &agent_chosen,
        );
        assert!(switched.unapplied_config_ids.is_empty());
        assert_eq!(
            current_of(&switched, "model").as_deref(),
            Some("model-a"),
            "the applied option still reports the agent's own pick"
        );

        let stuck = finish_probe_snapshot(
            probe_snapshot(vec![
                probe_option("model", "model-a"),
                probe_option("effort", "low"),
            ]),
            AgentType::OpenCode,
            &[],
            &requested,
            &BTreeMap::new(),
            &agent_chosen,
        );
        assert_eq!(stuck.unapplied_config_ids, vec!["model".to_string()]);

        // Not listed at all: not held either.
        let gone = finish_probe_snapshot(
            probe_snapshot(vec![probe_option("effort", "low")]),
            AgentType::Grok,
            &[],
            &requested,
            &BTreeMap::new(),
            &agent_chosen,
        );
        assert_eq!(gone.unapplied_config_ids, vec!["model".to_string()]);
    }

    /// A saved Claude Code pick under a retired spelling is replayed as the
    /// one the agent lists now (`heal_retired_model_pick`), and the
    /// establishment records that spelling as confirmed. Holding it means the
    /// request took; holding anything else still means it did not.
    #[test]
    fn a_replayed_respelling_counts_as_the_requested_model() {
        let requested = BTreeMap::from([("model".to_string(), "opus[1m]".to_string())]);
        let asserted = BTreeMap::from([("model".to_string(), "opus".to_string())]);
        let probe = |held: &str| {
            finish_probe_snapshot(
                probe_snapshot(vec![probe_option("model", held)]),
                AgentType::ClaudeCode,
                &[],
                &requested,
                &asserted,
                &BTreeMap::new(),
            )
            .unapplied_config_ids
        };
        assert!(probe("opus").is_empty());
        assert!(probe("opus[1m]").is_empty());
        assert_eq!(probe("sonnet"), vec!["model".to_string()]);
    }

    /// A switch is held when its state matches the request's wire spelling
    /// (`"true"` / `"false"`). An option codeg never replays is not reported:
    /// no request could have set it, so its absence says nothing.
    #[test]
    fn the_unapplied_list_reads_switches_and_skips_what_is_never_replayed() {
        use crate::acp::types::{SessionConfigBooleanInfo, SessionConfigKindInfo};
        let switch = |on: bool| crate::acp::types::SessionConfigOptionInfo {
            kind: SessionConfigKindInfo::Boolean(SessionConfigBooleanInfo { current_value: on }),
            ..probe_option("fast", "")
        };
        let requested = BTreeMap::from([
            ("fast".to_string(), "false".to_string()),
            ("provider".to_string(), "anthropic".to_string()),
        ]);
        let probe = |on: bool| {
            finish_probe_snapshot(
                probe_snapshot(vec![switch(on), probe_option("provider", "cline")]),
                AgentType::Cline,
                &[],
                &requested,
                &BTreeMap::new(),
                &BTreeMap::new(),
            )
            .unapplied_config_ids
        };
        assert!(probe(false).is_empty());
        assert_eq!(probe(true), vec!["fast".to_string()]);
    }

    /// A snapshot written before the field existed reads back as confirming
    /// nothing was left unapplied, rather than failing to deserialize.
    #[test]
    fn a_snapshot_without_the_unapplied_list_still_reads() {
        let snapshot: AgentOptionsSnapshot = serde_json::from_value(serde_json::json!({
            "modes": null,
            "config_options": [],
            "available_commands": [],
        }))
        .expect("an older snapshot deserializes");
        assert!(snapshot.unapplied_config_ids.is_empty());
    }

    #[test]
    fn the_unapplied_list_is_always_on_the_wire() {
        let snapshot = finish_probe_snapshot(
            probe_snapshot(Vec::new()),
            AgentType::Codex,
            &[],
            &BTreeMap::new(),
            &BTreeMap::new(),
            &BTreeMap::new(),
        );
        let wire = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(wire["unapplied_config_ids"], serde_json::json!([]));
    }

    /// The probe applies the caller's model, so the session it reads holds that
    /// model; the delegation panel names its "Default" choice after the
    /// snapshot's current value. Model ids from a live opencode 2.0.24 probe:
    /// the agent opened on `exo-free` and the caller asked for
    /// `step-5-preview-free`. The agent's own effort differs from the one it
    /// answered after the switch, so the test can tell which one survives.
    #[test]
    fn the_probe_reports_the_agents_own_pick_for_the_options_it_applied() {
        use crate::acp::types::{
            SessionConfigBooleanInfo, SessionConfigKindInfo, SessionConfigOptionInfo,
            SessionConfigSelectInfo,
        };
        let option = |id: &str, kind: SessionConfigKindInfo| SessionConfigOptionInfo {
            id: id.to_string(),
            name: id.to_string(),
            description: None,
            category: None,
            kind,
            recommended_value: None,
        };
        let select = |current: &str| {
            SessionConfigKindInfo::Select(SessionConfigSelectInfo {
                current_value: current.to_string(),
                options: Vec::new(),
                groups: Vec::new(),
            })
        };
        let current = |options: &[SessionConfigOptionInfo], id: &str| {
            let option = options.iter().find(|o| o.id == id).expect("present");
            match &option.kind {
                SessionConfigKindInfo::Select(select) => select.current_value.clone(),
                SessionConfigKindInfo::Boolean(boolean) => boolean.current_value.to_string(),
            }
        };
        let mut options = vec![
            option("model", select("opencode/step-5-preview-free")),
            option("effort", select("default")),
            option("mode", select("plan")),
            option(
                "auto_approve",
                SessionConfigKindInfo::Boolean(SessionConfigBooleanInfo {
                    current_value: true,
                }),
            ),
        ];
        let agent_chosen: BTreeMap<String, String> = [
            ("model", "opencode/exo-free"),
            ("effort", "high"),
            ("mode", "build"),
            ("auto_approve", "false"),
        ]
        .into_iter()
        .map(|(id, value)| (id.to_string(), value.to_string()))
        .collect();
        // `provider` was applied but neither answered nor in the snapshot.
        let applied = ["model", "auto_approve", "provider"].map(String::from);

        report_agent_chosen_values(&mut options, &applied, &agent_chosen);

        assert_eq!(current(&options, "model"), "opencode/exo-free");
        assert_eq!(current(&options, "auto_approve"), "false");
        // Not applied: what the agent answered GIVEN the selection stands — the
        // default effort of the selected model, and a mode nobody asked for.
        assert_eq!(current(&options, "effort"), "default");
        assert_eq!(current(&options, "mode"), "plan");
    }

    #[tokio::test]
    async fn list_connections_reports_live_session_status() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::Codex, None, EventEmitter::Noop)
            .await;

        // The connection driver advances the shared session state through its
        // status events; inventory must report that authoritative state.
        let state = {
            let connections = mgr.connections.lock().await;
            connections.get("c1").unwrap().state.clone()
        };
        state.write().await.status = ConnectionStatus::Prompting;

        let rows = mgr.list_connections().await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "c1");
        assert_eq!(rows[0].status, ConnectionStatus::Prompting);
    }

    /// The restore gate reads the same session status. A connection still in
    /// its handshake counts; one whose driver has already published a terminal
    /// status (it is unwinding, its map entry not yet removed) does not — the
    /// filter `restore::live_agent_names` documents, which the frozen spawn-time
    /// copy used to defeat by reporting every entry as `Connecting`.
    #[tokio::test]
    async fn live_or_draining_agent_names_follows_session_status() {
        let mgr = ConnectionManager::new();
        for (id, agent_type) in [
            ("handshake", AgentType::Codex),
            ("errored", AgentType::ClaudeCode),
            ("closed", AgentType::Gemini),
        ] {
            mgr.insert_test_connection(id, agent_type, None, EventEmitter::Noop)
                .await;
        }
        for (id, status) in [
            ("handshake", ConnectionStatus::Connecting),
            ("errored", ConnectionStatus::Error),
            ("closed", ConnectionStatus::Disconnected),
        ] {
            mgr.get_state(id).await.unwrap().write().await.status = status;
        }

        assert_eq!(
            mgr.live_or_draining_agent_names().await,
            vec!["Codex CLI".to_string()]
        );
    }

    /// An agent that has left the connection map but not yet exited can still
    /// be appending to the transcript a restore is about to unlink, so the
    /// gate has to see it. `disconnect` drops the map entry immediately, which
    /// is why the pid is parked separately rather than the entry being kept.
    #[tokio::test]
    async fn disconnect_keeps_a_live_child_visible_after_the_map_entry_is_gone() {
        use std::sync::atomic::Ordering::SeqCst;
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let pid = {
            let conns = mgr.connections.lock().await;
            conns.get("c1").unwrap().child_pid.clone()
        };
        pid.store(4242, SeqCst); // spawned

        mgr.disconnect("c1").await.unwrap();
        assert!(
            mgr.list_connections().await.is_empty(),
            "the map entry goes immediately — that is the whole problem"
        );
        assert_eq!(
            mgr.live_or_draining_agent_names().await,
            vec!["Claude Code".to_string()]
        );
    }

    /// Closing a window tears down its agents the same way, and leaves them
    /// exiting rather than exited.
    #[tokio::test]
    async fn closing_a_window_also_keeps_its_children_visible() {
        use std::sync::atomic::Ordering::SeqCst;
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::Codex, None, EventEmitter::Noop)
            .await;
        {
            let conns = mgr.connections.lock().await;
            conns.get("c1").unwrap().child_pid.store(777, SeqCst);
        }
        assert_eq!(mgr.disconnect_by_owner_window("test-window").await, 1);
        assert_eq!(
            mgr.live_or_draining_agent_names().await,
            vec!["Codex CLI".to_string()]
        );
    }

    /// A connection whose command queue is full (its loop stuck on something
    /// else) must not hold a closing window: the main window's close handler
    /// waits for this on the main thread (`block_on` in `lib.rs`). The
    /// `Disconnect` that did not fit is not needed — the entry, and with it
    /// the last sender, is gone, so the loop still ends once it has drained
    /// the queue (a closed queue is a disconnect to it).
    #[tokio::test]
    async fn a_full_command_queue_does_not_hold_a_disconnect() {
        let mgr = ConnectionManager::new();
        let win_rx = insert_live_connection(&mgr, "win", AgentType::Codex, None).await;
        let tx = mgr.connections.lock().await["win"].cmd_tx.clone();
        while tx.try_send(ConnectionCommand::Disconnect).is_ok() {}
        drop(tx);
        let by_window = tokio::time::timeout(
            Duration::from_secs(5),
            mgr.disconnect_by_owner_window("test-window"),
        )
        .await;
        assert_eq!(
            by_window.ok(),
            Some(1),
            "disconnect_by_owner_window waited on a full queue"
        );
        assert!(win_rx.is_closed(), "the window's queue stayed open");
    }

    /// Same for closing one conversation: a full queue must not hold it, and
    /// the entry still goes, so the loop's queue closes behind it.
    #[tokio::test]
    async fn a_full_command_queue_does_not_hold_a_single_disconnect() {
        let mgr = ConnectionManager::new();
        let one_rx = insert_live_connection(&mgr, "one", AgentType::ClaudeCode, None).await;
        let tx = mgr.connections.lock().await["one"].cmd_tx.clone();
        while tx.try_send(ConnectionCommand::Disconnect).is_ok() {}
        drop(tx);
        let result = tokio::time::timeout(Duration::from_secs(5), mgr.disconnect("one")).await;
        assert!(
            matches!(result, Ok(Ok(()))),
            "disconnect waited on a full queue"
        );
        assert!(!mgr.connections.lock().await.contains_key("one"));
        assert!(one_rx.is_closed(), "the conversation's queue stayed open");
    }

    /// The Antigravity sign-out ends that agent's connections and nobody
    /// else's. Precision is the point: their processes would write the cleared
    /// credential back on their next refresh, while an unrelated agent's
    /// session has nothing to do with it and must survive.
    #[tokio::test]
    async fn disconnecting_one_agent_type_leaves_the_others_running() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("agy1", AgentType::Antigravity, None, EventEmitter::Noop)
            .await;
        mgr.insert_test_connection("agy2", AgentType::Antigravity, None, EventEmitter::Noop)
            .await;
        mgr.insert_test_connection("cdx", AgentType::Codex, None, EventEmitter::Noop)
            .await;

        assert_eq!(
            mgr.disconnect_by_agent_type(AgentType::Antigravity).await,
            2
        );
        let left: Vec<String> = mgr
            .list_connections()
            .await
            .into_iter()
            .map(|c| c.id)
            .collect();
        assert_eq!(left, vec!["cdx".to_string()]);

        // And they leave exiting, not exited — the same handoff every other
        // teardown makes, so the shutdown backstop can still reach them. They
        // are out of the map yet still named here, alongside the live Codex.
        assert_eq!(
            mgr.live_or_draining_agent_names().await,
            vec!["Codex CLI".to_string(), "Google Antigravity".to_string()]
        );

        // Nothing of that type left: a second pass is a no-op rather than an
        // error, which is what makes the sign-out safe to retry.
        assert_eq!(
            mgr.disconnect_by_agent_type(AgentType::Antigravity).await,
            0
        );
    }

    /// A pid of zero means BOTH "reaped" and "not spawned yet", so a
    /// connection torn down mid-spawn — which can publish a live pid moments
    /// later — must not be dismissed. It ages out instead.
    #[tokio::test]
    async fn a_child_that_has_not_published_a_pid_is_still_assumed_live() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::Codex, None, EventEmitter::Noop)
            .await;
        mgr.disconnect("c1").await.unwrap();
        assert_eq!(
            mgr.live_or_draining_agent_names().await,
            vec!["Codex CLI".to_string()],
            "within the grace window an unpublished pid counts as running"
        );

        // Backdate past the grace: now zero can only mean finished.
        {
            let mut draining = mgr.draining.lock().await;
            for child in draining.iter_mut() {
                child.parked_at = std::time::Instant::now() - DRAIN_GRACE * 2;
            }
        }
        assert!(mgr.live_or_draining_agent_names().await.is_empty());
        assert_eq!(
            mgr.draining.lock().await.len(),
            0,
            "reading prunes, so the list cannot grow without bound"
        );
    }

    /// `spawn_agent` takes the read side of `external_restore_lock` as its
    /// very first statement, so holding the write side is what makes a backup
    /// restore's "are any agents running?" check a real gate rather than a
    /// check-then-use with a multi-minute gap.
    #[tokio::test]
    async fn lock_out_new_connections_blocks_connection_establishment() {
        let mgr = ConnectionManager::new();
        let guard = mgr.lock_out_new_connections().await;
        assert!(
            mgr.external_restore_lock.try_read().is_err(),
            "no connection may be established while the lockout is held"
        );
        drop(guard);
        assert!(mgr.external_restore_lock.try_read().is_ok());
    }
    // Test-only: the budget itself is enforced at the append in
    // `SessionState::apply_event`, so nothing in this module's production code
    // names it — only the tests that pin the bound do.
    use crate::acp::feedback::MAX_FEEDBACK_ATTACHMENT_BYTES_PER_TURN;
    use crate::acp::session_state::SessionState;
    use crate::acp::types::ConnectionStatus;
    use crate::web::event_bridge::{EventEmitter, WebEvent, WebEventBroadcaster};
    use std::path::PathBuf;
    use std::sync::Arc;
    use tokio::sync::{broadcast, mpsc, RwLock};

    #[test]
    fn is_reserved_turn_id_matches_only_the_parser_namespace() {
        // Rejected: the parsers' `turn-<digits>` ids (an untrusted client id of
        // this shape would collide with a persisted transcript turn).
        assert!(is_reserved_turn_id("turn-0"));
        assert!(is_reserved_turn_id("turn-42"));
        // Accepted: anything else, including the real UI sender id shape and the
        // connection-scoped fallback shape.
        assert!(!is_reserved_turn_id("optimistic-9f3c1a2b"));
        assert!(!is_reserved_turn_id("user-conn-7"));
        assert!(!is_reserved_turn_id("turn-")); // no number
        assert!(!is_reserved_turn_id("turn-1a")); // not all digits
        assert!(!is_reserved_turn_id("turnabout-1"));
        assert!(!is_reserved_turn_id(""));
    }

    fn fake_connection(id: &str, conv_id: Option<i32>) -> AgentConnection {
        let (tx, _rx) = mpsc::channel(1);
        let mut state = SessionState::new(
            id.to_string(),
            crate::models::agent::AgentType::ClaudeCode,
            None,
            "test-window".to_string(),
            None,
        );
        state.conversation_id = conv_id;
        state.status = ConnectionStatus::Connected;
        AgentConnection {
            id: id.to_string(),
            agent_type: crate::models::agent::AgentType::ClaudeCode,
            owner_window_label: "test-window".to_string(),
            cmd_tx: tx,
            handshake: tokio_util::sync::CancellationToken::new(),
            state: Arc::new(RwLock::new(state)),
            emitter: EventEmitter::Noop,
            prompt_lock: Arc::new(tokio::sync::Mutex::new(())),
            config_fingerprint: String::new(),
            last_observed_fingerprint: String::new(),
            child_pid: Arc::new(std::sync::atomic::AtomicU32::new(0)),
        }
    }

    #[tokio::test]
    async fn bound_conversation_ids_lists_only_bound_connections() {
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert("c1".into(), fake_connection("c1", Some(11)));
            map.insert("c2".into(), fake_connection("c2", None));
            map.insert("c3".into(), fake_connection("c3", Some(33)));
        }
        let mut ids = mgr.bound_conversation_ids().await;
        ids.sort_unstable();
        assert_eq!(ids, vec![11, 33]);
    }

    /// Spawn a two-level process tree: `sh` (the stand-in for the agent CLI)
    /// backgrounds a `sleep` grandchild (the stand-in for the agent's own
    /// children — an MCP server, a forked `node`) and records its pid. The
    /// grandchild is what the backstop assertions are about: it is the process
    /// that gets reparented and lingers when only the direct child is killed.
    ///
    /// Returns the direct child — keep it alive, dropping a `Child` does NOT
    /// kill it — and the grandchild pid.
    #[cfg(unix)]
    async fn spawn_process_tree(pidfile: &std::path::Path) -> (std::process::Child, i32) {
        let mut child = std::process::Command::new("sh")
            .arg("-c")
            .arg(format!("sleep 30 & echo $! > '{}'; wait", pidfile.display()))
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn sh");
        for _ in 0..150 {
            if let Ok(raw) = std::fs::read_to_string(pidfile) {
                if let Ok(pid) = raw.trim().parse::<i32>() {
                    return (child, pid);
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        // Bail-out path still reaps the tree, so a failing test can't leave a
        // `sleep` behind for 30s.
        let _ = crate::process_tree::blocking::kill_tree(child.id());
        let _ = child.wait();
        panic!("grandchild never recorded its pid");
    }

    /// True once `pid` is gone. `kill(pid, 0)` sends no signal, it only probes
    /// existence; polling keeps the assertion from racing kernel teardown.
    #[cfg(unix)]
    async fn wait_until_dead(pid: i32) -> bool {
        for _ in 0..150 {
            // SAFETY: signal 0 only probes for existence; it sends no signal.
            if unsafe { libc::kill(pid, 0) } != 0 {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        false
    }

    #[cfg(unix)]
    fn is_alive(pid: i32) -> bool {
        // SAFETY: signal 0 only probes for existence; it sends no signal.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    /// Quit has to kill the agent's whole process TREE. Killing just the direct
    /// child leaves its children reparented and lingering — that orphan window
    /// is the entire reason the backstop exists.
    ///
    /// The test connection's command receiver is dropped, so the graceful path
    /// is unavailable and the kill can only come from the backstop.
    /// Unix-only (relies on `sh` / `kill(2)`).
    #[cfg(unix)]
    #[tokio::test]
    async fn disconnect_all_backstop_kills_the_whole_agent_process_tree() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mut child, gpid) = spawn_process_tree(&dir.path().join("g.pid")).await;

        let mgr = ConnectionManager::new();
        let conn = fake_connection("conn-tree", None);
        conn.child_pid
            .store(child.id(), std::sync::atomic::Ordering::SeqCst);
        mgr.connections
            .lock()
            .await
            .insert("conn-tree".to_string(), conn);

        assert_eq!(mgr.disconnect_all().await, 1);
        assert!(
            wait_until_dead(gpid).await,
            "grandchild {gpid} survived — the quit backstop did not kill the tree"
        );
        let _ = child.wait();
    }

    /// A connection still `Connecting` when quit begins publishes its pid AFTER
    /// the map is drained. Reading the pids up front would see `0` there and
    /// skip it, leaking exactly the orphan this exists to kill — so the load
    /// has to happen after the grace window, from the live cell.
    #[cfg(unix)]
    #[tokio::test]
    async fn disconnect_all_backstop_reaches_a_child_that_spawns_during_the_grace_window() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mut child, gpid) = spawn_process_tree(&dir.path().join("g.pid")).await;

        let mgr = ConnectionManager::new();
        let conn = fake_connection("conn-late", None);
        // Still 0 at drain time, exactly like a connection whose agent process
        // hasn't launched yet.
        let cell = Arc::clone(&conn.child_pid);
        mgr.connections
            .lock()
            .await
            .insert("conn-late".to_string(), conn);

        let pid = child.id();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            cell.store(pid, std::sync::atomic::Ordering::SeqCst);
        });

        assert_eq!(mgr.disconnect_all().await, 1);
        assert!(
            wait_until_dead(gpid).await,
            "grandchild {gpid} survived — a pid published during the grace window was missed"
        );
        let _ = child.wait();
    }

    /// The mirror image: once the agent process has been reaped, the `on_exit`
    /// callback zeroes the cell and the backstop must leave that pid alone.
    /// Without the clear, a quit fires `kill_tree` at a pid whose process is
    /// already dead and reaped — and if the OS recycled that number, the victim
    /// is an unrelated process tree.
    #[cfg(unix)]
    #[tokio::test]
    async fn disconnect_all_backstop_leaves_a_cleared_pid_alone() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mut child, gpid) = spawn_process_tree(&dir.path().join("g.pid")).await;

        let mgr = ConnectionManager::new();
        let conn = fake_connection("conn-cleared", None);
        conn.child_pid
            .store(child.id(), std::sync::atomic::Ordering::SeqCst);
        let cell = Arc::clone(&conn.child_pid);
        mgr.connections
            .lock()
            .await
            .insert("conn-cleared".to_string(), conn);

        // Stands in for the driver unwinding mid-window: the process is gone
        // and the guard has zeroed the cell.
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            cell.store(0, std::sync::atomic::Ordering::SeqCst);
        });

        assert_eq!(mgr.disconnect_all().await, 1);
        // Settle: a wrongly-issued SIGTERM would have landed by now.
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(
            is_alive(gpid),
            "backstop killed a tree whose pid the driver had already cleared"
        );

        let _ = crate::process_tree::blocking::kill_tree(child.id());
        let _ = child.wait();
    }

    /// The Antigravity sign-out needs "no process of this agent is running",
    /// and a child an earlier `disconnect` left draining is exactly the one the
    /// map cannot see. It was asked to go — `disconnect` sends and returns —
    /// but nothing ever checked that it went, and while it lives it still holds
    /// the credential the sign-out is about to clear.
    ///
    /// The test connection's command receiver is dropped, so the graceful path
    /// is unavailable: this process can only die from the sweep.
    #[cfg(unix)]
    #[tokio::test]
    async fn disconnect_by_agent_type_sweeps_a_child_left_draining_by_an_earlier_teardown() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mut child, gpid) = spawn_process_tree(&dir.path().join("g.pid")).await;

        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("agy-old", AgentType::Antigravity, None, EventEmitter::Noop)
            .await;
        mgr.connections
            .lock()
            .await
            .get("agy-old")
            .unwrap()
            .child_pid
            .store(child.id(), std::sync::atomic::Ordering::SeqCst);

        // Out of the map, into `draining` — a closed tab, say.
        mgr.disconnect("agy-old").await.unwrap();
        assert!(mgr.list_connections().await.is_empty());

        // Nothing live to end, so nothing to report — but its process is still
        // there, and that is what has to be gone.
        assert_eq!(
            mgr.disconnect_by_agent_type(AgentType::Antigravity).await,
            0
        );
        assert!(
            wait_until_dead(gpid).await,
            "grandchild {gpid} survived — a draining child of the same agent was never swept"
        );
        let _ = child.wait();
    }

    /// `kill_tree` sends `SIGTERM` and returns; `SIGTERM` can be caught or
    /// ignored. So "the kill call returned" is not "the agent is gone", and the
    /// sign-out's whole premise is that it IS gone before the credential goes.
    /// A process that ignores `SIGTERM` must still end up dead, via `SIGKILL`.
    #[cfg(unix)]
    #[tokio::test]
    async fn disconnect_by_agent_type_escalates_to_sigkill_for_a_child_that_ignores_sigterm() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mut child, gpid) = spawn_sigterm_proof_tree(&dir.path().join("g.pid")).await;

        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("agy", AgentType::Antigravity, None, EventEmitter::Noop)
            .await;
        mgr.connections
            .lock()
            .await
            .get("agy")
            .unwrap()
            .child_pid
            .store(child.id(), std::sync::atomic::Ordering::SeqCst);

        assert_eq!(
            mgr.disconnect_by_agent_type(AgentType::Antigravity).await,
            1
        );

        // The target is this test's own child, so how it died is readable, and
        // signal 9 is the escalation: it ignores SIGTERM, so nothing softer did
        // this. `try_wait` rather than `wait` because it does not block — a
        // status from it means the process was dead by the time the sweep
        // returned, not merely that it died eventually. (Strictly it means
        // "dead a few microseconds after", which is as close to the ordering as
        // a caller outside the process can observe.)
        use std::os::unix::process::ExitStatusExt;
        let status = child
            .try_wait()
            .expect("read the target's status")
            .expect("target was still running when the sweep returned");
        assert_eq!(
            status.signal(),
            Some(libc::SIGKILL),
            "target survived SIGTERM and was never SIGKILLed"
        );
        assert!(
            wait_until_dead(gpid).await,
            "grandchild {gpid} survived — the escalation reached the target but not its tree"
        );
    }

    /// 停机时的兜底也得升级到 SIGKILL：不理 SIGTERM 的智能体和它的子进程，
    /// 只发一个 SIGTERM 的话在 server 退出以后一直活着。
    #[cfg(unix)]
    #[tokio::test]
    async fn disconnect_all_escalates_to_sigkill_for_a_tree_that_ignores_sigterm() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mut child, gpid) = spawn_sigterm_proof_tree(&dir.path().join("g.pid")).await;

        let mgr = ConnectionManager::new();
        let conn = fake_connection("conn-stubborn", None);
        conn.child_pid
            .store(child.id(), std::sync::atomic::Ordering::SeqCst);
        mgr.connections
            .lock()
            .await
            .insert("conn-stubborn".to_string(), conn);

        assert_eq!(mgr.disconnect_all().await, 1);

        // 和 disconnect_by_agent_type 那个测试一样：`try_wait` 有结果，说明
        // disconnect_all 返回时目标已经死了；信号 9 说明是升级收掉的。
        use std::os::unix::process::ExitStatusExt;
        let status = match child.try_wait().expect("read the target's status") {
            Some(s) => s,
            None => {
                let config = kill_tree::Config {
                    signal: "SIGKILL".to_string(),
                    ..Default::default()
                };
                let _ = crate::process_tree::blocking::kill_tree_with_config(child.id(), &config);
                let _ = child.wait();
                panic!("target was still running when disconnect_all returned");
            }
        };
        assert_eq!(
            status.signal(),
            Some(libc::SIGKILL),
            "target survived SIGTERM and was never SIGKILLed"
        );
        assert!(
            wait_until_dead(gpid).await,
            "grandchild {gpid} survived — the escalation reached the target but not its tree"
        );
    }

    /// 早一步被 `disconnect` 掉（比如关了标签）、还在 `draining` 里的子进程，
    /// 连接表里已经看不到了；停机时也得把它清掉。
    #[cfg(unix)]
    #[tokio::test]
    async fn disconnect_all_sweeps_a_child_left_draining_by_an_earlier_teardown() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mut child, gpid) = spawn_process_tree(&dir.path().join("g.pid")).await;

        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("closed-tab", AgentType::Codex, None, EventEmitter::Noop)
            .await;
        mgr.connections
            .lock()
            .await
            .get("closed-tab")
            .unwrap()
            .child_pid
            .store(child.id(), std::sync::atomic::Ordering::SeqCst);

        mgr.disconnect("closed-tab").await.unwrap();
        assert!(mgr.list_connections().await.is_empty());

        assert_eq!(mgr.disconnect_all().await, 0);
        let dead = wait_until_dead(gpid).await;
        if !dead {
            let _ = crate::process_tree::blocking::kill_tree(child.id());
        }
        let _ = child.wait();
        assert!(
            dead,
            "grandchild {gpid} survived — a draining child was never swept on shutdown"
        );
    }

    /// Every path that ends a connection also cancels its handshake. The
    /// `Disconnect` each sends goes unread until the session is established, so
    /// a path that skipped the cancel would leave a connection still starting
    /// up to finish its handshake — and its agent running — before it noticed.
    #[tokio::test]
    async fn every_disconnect_path_cancels_the_handshake() {
        let mgr = ConnectionManager::new();
        async fn connect(
            mgr: &ConnectionManager,
            id: &str,
            agent_type: AgentType,
        ) -> tokio_util::sync::CancellationToken {
            mgr.insert_test_connection(id, agent_type, None, EventEmitter::Noop)
                .await;
            mgr.connections.lock().await[id].handshake.clone()
        }

        let closed_tab = connect(&mgr, "closed-tab", AgentType::Codex).await;
        mgr.disconnect("closed-tab").await.unwrap();
        assert!(closed_tab.is_cancelled(), "disconnect");

        let closed_window = connect(&mgr, "closed-window", AgentType::Codex).await;
        mgr.disconnect_by_owner_window("test-window").await;
        assert!(closed_window.is_cancelled(), "disconnect_by_owner_window");

        let signed_out = connect(&mgr, "signed-out", AgentType::Antigravity).await;
        mgr.disconnect_by_agent_type(AgentType::Antigravity).await;
        assert!(signed_out.is_cancelled(), "disconnect_by_agent_type");

        let quit = connect(&mgr, "quit", AgentType::Codex).await;
        mgr.disconnect_all().await;
        assert!(quit.is_cancelled(), "disconnect_all");
    }

    /// The case that made it matter: a draft switching agents disconnects the
    /// connection it is leaving, whose agent may not have answered Initialize
    /// yet. The `Disconnect` goes unread until the conversation loop starts,
    /// and Initialize waits up to 60 s, so the agent process outlived the
    /// disconnect by up to a minute.
    ///
    /// The agent is `sleep`, launched as a custom binary agent: it never
    /// answers. Unix-only (relies on `sleep` / `kill(2)`).
    #[cfg(unix)]
    #[allow(clippy::await_holding_lock)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn disconnect_stops_an_agent_that_has_not_answered_initialize() {
        use crate::acp::custom_registry::{
            hydrate, hydrate_test_guard, BinaryPlatformSpec, CustomAgentDef, CustomAgentSpec,
            CustomDistributionKind,
        };

        // `hydrate` replaces a process-global map; hold its lock throughout.
        let _registry = hydrate_test_guard();
        let def = CustomAgentDef {
            registry_id: "never-answers".into(),
            name: "Never answers".into(),
            description: String::new(),
            version: "1.0.0".into(),
            distribution_kind: CustomDistributionKind::Binary,
            spec: CustomAgentSpec {
                binary: BTreeMap::from([(
                    crate::acp::registry::current_platform().to_string(),
                    BinaryPlatformSpec {
                        archive: "https://example.invalid/never-answers.tar.gz".into(),
                        // Nothing cached under this id, so the launch falls
                        // back to `sleep` on PATH.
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
        let agent_type = AgentType::custom("never-answers").unwrap();

        let mgr = ConnectionManager::new();
        let dir = tempfile::tempdir().expect("tempdir");
        let id = mgr
            .spawn_agent(
                agent_type,
                Some(dir.path().to_string_lossy().into_owned()),
                None,
                BTreeMap::new(),
                "test-window".to_string(),
                EventEmitter::Noop,
                None,
                BTreeMap::new(),
            )
            .await
            .expect("the agent launches");
        let pid_cell = Arc::clone(&mgr.connections.lock().await[&id].child_pid);
        let mut pid = 0;
        for _ in 0..500 {
            pid = pid_cell.load(std::sync::atomic::Ordering::SeqCst);
            if pid != 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_ne!(pid, 0, "the agent process never started");
        // Up and still waiting to be answered, so whatever ends it below is
        // the disconnect and not the agent leaving on its own.
        assert!(is_alive(pid as i32), "the agent exited on its own");

        mgr.disconnect(&id).await.unwrap();

        // Longer than `wait_until_dead` allows, for a loaded CI machine; the
        // handshake used to hold on for up to 60 s.
        let mut gone = false;
        for _ in 0..500 {
            if !is_alive(pid as i32) {
                gone = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        hydrate(&[]);
        assert!(
            gone,
            "agent {pid} outlived its disconnect — the handshake kept it running"
        );
    }

    /// Like [`spawn_process_tree`], but both levels ignore `SIGTERM`: the shell
    /// sets it to `SIG_IGN`, which `sleep` then inherits across `exec`. Stands
    /// in for an agent that traps it and takes its time — or never leaves.
    #[cfg(unix)]
    async fn spawn_sigterm_proof_tree(pidfile: &std::path::Path) -> (std::process::Child, i32) {
        let mut child = std::process::Command::new("sh")
            .arg("-c")
            .arg(format!(
                "trap '' TERM; sleep 30 & echo $! > '{}'; wait",
                pidfile.display()
            ))
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn sh");
        for _ in 0..150 {
            if let Ok(raw) = std::fs::read_to_string(pidfile) {
                if let Ok(pid) = raw.trim().parse::<i32>() {
                    return (child, pid);
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        // SIGTERM would bounce off, so the bail-out path has to use SIGKILL.
        let config = kill_tree::Config {
            signal: "SIGKILL".to_string(),
            ..Default::default()
        };
        let _ = crate::process_tree::blocking::kill_tree_with_config(child.id(), &config);
        let _ = child.wait();
        panic!("grandchild never recorded its pid");
    }

    /// Build a broadcaster + subscribed receiver. Subscribing here (not lazily
    /// inside the test) ensures events emitted between construction and the
    /// first `recv` are buffered rather than dropped.
    fn make_test_broadcaster() -> (Arc<WebEventBroadcaster>, broadcast::Receiver<WebEvent>) {
        let bcast = Arc::new(WebEventBroadcaster::new());
        let rx = bcast.subscribe();
        (bcast, rx)
    }

    /// Thin wrapper around `ConnectionManager::insert_test_connection` so the
    /// existing in-crate tests keep their `insert_fake_connection(mgr, ...)`
    /// call shape after the public test helper landed.
    async fn insert_fake_connection(
        mgr: &ConnectionManager,
        id: &str,
        agent_type: crate::models::agent::AgentType,
        working_dir: Option<PathBuf>,
        emitter: EventEmitter,
    ) {
        mgr.insert_test_connection(id, agent_type, working_dir, emitter)
            .await;
    }

    // ---- #2101：按会话串行的重启 ----

    const RESTART_WD: &str = "/tmp/restart-wd";
    const RESTART_SID: &str = "ext-restart";

    fn restart_target(expected: Option<&str>, restart_id: Option<&str>) -> RestartTarget {
        RestartTarget {
            agent_type: AgentType::ClaudeCode,
            working_dir: Some(RESTART_WD.to_string()),
            session_id: Some(RESTART_SID.to_string()),
            expected_connection_id: expected.map(str::to_string),
            restart_id: restart_id.map(str::to_string),
        }
    }

    /// 放一个代表 `RESTART_SID` 会话的假连接（已连接、外部会话 id 已写上）。
    async fn insert_restart_session(
        mgr: &ConnectionManager,
        id: &str,
        emitter: EventEmitter,
        conversation_id: Option<i32>,
    ) {
        insert_fake_connection(
            mgr,
            id,
            AgentType::ClaudeCode,
            Some(PathBuf::from(RESTART_WD)),
            emitter,
        )
        .await;
        let state = mgr.get_state(id).await.unwrap();
        let mut s = state.write().await;
        s.external_id = Some(RESTART_SID.into());
        s.conversation_id = conversation_id;
    }

    /// 广播里所有「已重启」事件的载荷。
    fn restarted_events(rx: &mut broadcast::Receiver<WebEvent>) -> Vec<serde_json::Value> {
        let mut out = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            if ev.channel == CONNECTION_RESTARTED_EVENT {
                out.push((*ev.payload).clone());
            }
        }
        out
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn restart_concurrent_requests_spawn_once_and_share_new_connection() {
        let mgr = Arc::new(ConnectionManager::new());
        let (broadcaster, mut rx) = make_test_broadcaster();
        let emitter = EventEmitter::test_web_only(broadcaster);
        insert_restart_session(&mgr, "old", emitter.clone(), Some(7)).await;

        let spawns = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let run = |restart_id: &'static str| {
            let mgr = mgr.clone();
            let emitter = emitter.clone();
            let spawns = spawns.clone();
            tokio::spawn(async move {
                let target = restart_target(Some("old"), Some(restart_id));
                let spawn_mgr = mgr.clone();
                let spawn_emitter = emitter.clone();
                mgr.restart_with(&target, &emitter, move || async move {
                    let n = spawns.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    // 让另一个请求有机会在起进程的中途插进来。
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    let id = format!("new-{n}");
                    insert_restart_session(&spawn_mgr, &id, spawn_emitter, Some(7)).await;
                    Ok(id)
                })
                .await
            })
        };
        let a = run("window-a");
        let b = run("window-b");
        let a = a.await.unwrap().expect("restart a");
        let b = b.await.unwrap().expect("restart b");

        assert_eq!(
            spawns.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "two concurrent restarts must start exactly one new process"
        );
        assert_eq!(
            a.connection_id, b.connection_id,
            "both get the same new connection"
        );
        assert_eq!(a.connection_id, "new-0");
        assert_eq!(
            [a.restarted, b.restarted].iter().filter(|r| **r).count(),
            1,
            "exactly one request reports it started the process"
        );
        assert!(
            mgr.get_state("old").await.is_none(),
            "old connection disconnected"
        );
        assert!(mgr.get_state("new-0").await.is_some());

        let events = restarted_events(&mut rx);
        assert_eq!(events.len(), 1, "one restarted broadcast: {events:?}");
        assert_eq!(events[0]["oldConnectionId"], "old");
        assert_eq!(events[0]["newConnectionId"], "new-0");
        assert_eq!(events[0]["conversationId"], 7);
        assert!(
            events[0]["restartId"] == "window-a" || events[0]["restartId"] == "window-b",
            "carries the initiator's restart id: {:?}",
            events[0]
        );
    }

    #[tokio::test]
    async fn restart_with_stale_expected_id_returns_current_without_restarting() {
        let mgr = ConnectionManager::new();
        let (broadcaster, mut rx) = make_test_broadcaster();
        let emitter = EventEmitter::test_web_only(broadcaster);
        // 另一个窗口已经把会话接到 `current` 上了；请求还拿着早没了的 `stale`。
        insert_restart_session(&mgr, "current", emitter.clone(), None).await;

        let spawned = std::sync::atomic::AtomicBool::new(false);
        let out = mgr
            .restart_with(&restart_target(Some("stale"), None), &emitter, || async {
                spawned.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok("should-not-exist".to_string())
            })
            .await
            .expect("restart");

        assert!(
            !spawned.load(std::sync::atomic::Ordering::SeqCst),
            "no new process"
        );
        assert_eq!(
            out,
            RestartOutcome {
                connection_id: "current".into(),
                previous_connection_id: Some("stale".into()),
                restarted: false,
            }
        );
        assert!(
            mgr.get_state("current").await.is_some(),
            "current left running"
        );
        assert!(
            restarted_events(&mut rx).is_empty(),
            "nothing restarted, nothing broadcast"
        );
    }

    #[tokio::test]
    async fn restart_disconnects_old_connection_and_broadcasts_ids() {
        let mgr = ConnectionManager::new();
        let (broadcaster, mut rx) = make_test_broadcaster();
        let emitter = EventEmitter::test_web_only(broadcaster);
        insert_restart_session(&mgr, "old", emitter.clone(), Some(221)).await;

        let spawn_emitter = emitter.clone();
        let out = mgr
            .restart_with(
                &restart_target(Some("old"), Some("r-1")),
                &emitter,
                || async {
                    // 起新进程的时候旧连接必须已经断开，不然去重会把它交回来。
                    assert!(
                        mgr.get_state("old").await.is_none(),
                        "old gone before spawn"
                    );
                    insert_restart_session(&mgr, "fresh", spawn_emitter, Some(221)).await;
                    Ok("fresh".to_string())
                },
            )
            .await
            .expect("restart");

        assert_eq!(
            out,
            RestartOutcome {
                connection_id: "fresh".into(),
                previous_connection_id: Some("old".into()),
                restarted: true,
            }
        );
        assert!(
            mgr.get_state("old").await.is_none(),
            "old connection disconnected"
        );
        let events = restarted_events(&mut rx);
        assert_eq!(events.len(), 1, "{events:?}");
        assert_eq!(
            events[0],
            serde_json::json!({
                "oldConnectionId": "old",
                "newConnectionId": "fresh",
                "conversationId": 221,
                "restartId": "r-1",
            })
        );

        // 晚到的、还拿着旧 id 的请求：直接拿到新连接，不再起进程。
        let late = mgr
            .restart_with(&restart_target(Some("old"), None), &emitter, || async {
                panic!("a late restart of the same old connection must not spawn")
            })
            .await
            .expect("late restart");
        assert_eq!(late.connection_id, "fresh");
        assert!(!late.restarted);
    }

    #[tokio::test]
    async fn restart_without_session_id_serializes_on_the_connection_id() {
        // 还没拿到会话 id 的新会话：靠记下的「旧 → 新」认出别的窗口已经重启过。
        let mgr = ConnectionManager::new();
        let (broadcaster, _rx) = make_test_broadcaster();
        let emitter = EventEmitter::test_web_only(broadcaster);
        insert_fake_connection(&mgr, "old", AgentType::ClaudeCode, None, emitter.clone()).await;
        let target = RestartTarget {
            agent_type: AgentType::ClaudeCode,
            working_dir: None,
            session_id: None,
            expected_connection_id: Some("old".into()),
            restart_id: None,
        };
        let spawn_emitter = emitter.clone();
        let first = mgr
            .restart_with(&target, &emitter, || async {
                insert_fake_connection(&mgr, "new", AgentType::ClaudeCode, None, spawn_emitter)
                    .await;
                Ok("new".to_string())
            })
            .await
            .unwrap();
        assert!(first.restarted);
        assert!(mgr.get_state("old").await.is_none());
        let second = mgr
            .restart_with(&target, &emitter, || async {
                panic!("must not spawn a second process")
            })
            .await
            .unwrap();
        assert_eq!(second.connection_id, "new");
        assert!(!second.restarted);
    }

    #[tokio::test]
    async fn refresh_connection_staleness_flags_only_drifted_running_sessions() {
        let mgr = ConnectionManager::new();
        // Test connections spawn with an empty fingerprint (insert_test_connection).
        insert_fake_connection(&mgr, "c1", AgentType::Codex, None, EventEmitter::Noop).await;
        // A different agent type that must stay untouched.
        insert_fake_connection(&mgr, "c2", AgentType::ClaudeCode, None, EventEmitter::Noop).await;

        // A real config change for Codex (fresh fp differs from the "" spawn fp).
        let mut fresh = HashMap::new();
        fresh.insert(AgentType::Codex, "codex-v2".to_string());
        let n = mgr
            .refresh_connection_staleness(&fresh, ConfigStaleKind::AgentConfig)
            .await;
        assert_eq!(n, 1, "only the Codex session is stale");
        assert!(
            mgr.get_state("c1").await.unwrap().read().await.config_stale,
            "Codex session flagged stale"
        );
        assert!(
            !mgr.get_state("c2").await.unwrap().read().await.config_stale,
            "ClaudeCode session untouched (agent not in the fresh set)"
        );

        // Re-running with the SAME fingerprint keeps it stale but is idempotent.
        let n2 = mgr
            .refresh_connection_staleness(&fresh, ConfigStaleKind::AgentConfig)
            .await;
        assert_eq!(n2, 1);

        // Reverting Codex back to its spawn fingerprint ("") clears staleness.
        let mut reverted = HashMap::new();
        reverted.insert(AgentType::Codex, String::new());
        let n3 = mgr
            .refresh_connection_staleness(&reverted, ConfigStaleKind::AgentConfig)
            .await;
        assert_eq!(n3, 0, "reverted config is no longer stale");
        assert!(
            !mgr.get_state("c1").await.unwrap().read().await.config_stale,
            "staleness cleared after revert"
        );
    }

    /// Subscribe directly to the per-connection event stream. Phase 4b
    /// removed the dual-broadcast through the global `WebEventBroadcaster`
    /// for ACP events; the per-connection stream is now the only delivery
    /// path tests can observe. Subscribe BEFORE triggering the producing
    /// call so events emitted between subscribe and recv buffer rather
    /// than drop.
    async fn subscribe_conn_stream(
        mgr: &ConnectionManager,
        conn_id: &str,
    ) -> broadcast::Receiver<std::sync::Arc<crate::acp::types::EventEnvelope>> {
        let state = mgr
            .get_state(conn_id)
            .await
            .expect("connection should be registered");
        let stream = state.read().await.event_stream();
        stream.subscribe()
    }

    /// Receive the first envelope from a per-connection stream. Times out
    /// after 200 ms to keep tests honest.
    async fn recv_first_acp_event(
        rx: &mut broadcast::Receiver<std::sync::Arc<crate::acp::types::EventEnvelope>>,
    ) -> crate::acp::types::EventEnvelope {
        let evt = tokio::time::timeout(std::time::Duration::from_millis(200), rx.recv())
            .await
            .expect("timed out waiting for acp event")
            .expect("per-connection stream closed");
        (*evt).clone()
    }

    /// Drain the connection's command receiver (non-blocking) and return one
    /// entry per enqueued `Prompt` command: its attached `user_message` payload
    /// (the cross-client broadcast the loop emits before the agent request),
    /// flattened to `(message_id, text blocks)`. The inner `Option` is `None`
    /// for a `Prompt` carrying no user message (delegation child / unbound).
    /// The vec length is the number of `Prompt` commands enqueued — useful for
    /// asserting the concurrency gate stopped a second one. Call after the
    /// producing await.
    fn drain_prompt_user_messages(
        cmd_rx: &mut mpsc::Receiver<crate::acp::connection::ConnectionCommand>,
    ) -> Vec<Option<(String, Vec<String>)>> {
        let mut out = Vec::new();
        while let Ok(cmd) = cmd_rx.try_recv() {
            if let crate::acp::connection::ConnectionCommand::Prompt { user_message, .. } = cmd {
                out.push(user_message.map(|(id, blocks)| {
                    let texts = blocks
                        .iter()
                        .filter_map(|b| match b {
                            crate::acp::types::UserMessageBlock::Text { text } => {
                                Some(text.clone())
                            }
                            _ => None,
                        })
                        .collect::<Vec<String>>();
                    (id, texts)
                }));
            }
        }
        out
    }

    /// A minimal non-empty prompt for tests that exercise linking / status /
    /// caller-id behavior and don't care about the prompt content. (Empty
    /// prompts are now rejected before any side effects, so these tests must
    /// pass real content to reach the link path.)
    fn one_text_block() -> Vec<PromptInputBlock> {
        vec![PromptInputBlock::Text {
            text: "test prompt".into(),
        }]
    }

    /// Insert a connection with a LIVE command receiver so `send_prompt_inner`'s
    /// enqueue SUCCEEDS (the UserMessage broadcast is deferred until after a
    /// successful enqueue). Returns the receiver — keep it in scope for the
    /// test, otherwise the channel closes and the send fails.
    async fn insert_live_connection(
        mgr: &ConnectionManager,
        conn_id: &str,
        agent_type: AgentType,
        working_dir: Option<PathBuf>,
    ) -> tokio::sync::mpsc::Receiver<crate::acp::connection::ConnectionCommand> {
        use crate::acp::connection::AgentConnection;
        use crate::acp::session_state::SessionState;
        let (tx, rx) = mpsc::channel::<crate::acp::connection::ConnectionCommand>(4);
        let mut state = SessionState::new(
            conn_id.to_string(),
            agent_type,
            working_dir,
            "test-window".to_string(),
            None,
        );
        state.status = ConnectionStatus::Connected;
        let conn = AgentConnection {
            id: conn_id.to_string(),
            agent_type,
            owner_window_label: "test-window".to_string(),
            cmd_tx: tx,
            handshake: tokio_util::sync::CancellationToken::new(),
            state: Arc::new(RwLock::new(state)),
            emitter: EventEmitter::Noop,
            prompt_lock: Arc::new(tokio::sync::Mutex::new(())),
            config_fingerprint: String::new(),
            last_observed_fingerprint: String::new(),
            child_pid: Arc::new(std::sync::atomic::AtomicU32::new(0)),
        };
        mgr.connections
            .lock()
            .await
            .insert(conn_id.to_string(), conn);
        rx
    }

    /// Put a turn in flight on a connection inserted by
    /// [`insert_live_connection`] (which starts them `Connected`).
    async fn mark_prompting(mgr: &ConnectionManager, conn_id: &str) {
        let state = mgr.get_state(conn_id).await.expect("connection");
        state.write().await.status = ConnectionStatus::Prompting;
    }

    /// Mirror what a live `active` goal snapshot leaves on the state.
    async fn mark_goal_active(mgr: &ConnectionManager, conn_id: &str) {
        let state = mgr.get_state(conn_id).await.expect("connection");
        state.write().await.goal_active = true;
    }

    /// Stand in for the connection loop's `GoalControl` arm: take the command,
    /// assert the action, answer `landed`, and hand the receiver back so the
    /// test can see what (if anything) the manager enqueues next. Returns a
    /// JoinHandle because `goal_control` blocks on that answer.
    fn answer_goal_control(
        mut rx: tokio::sync::mpsc::Receiver<crate::acp::connection::ConnectionCommand>,
        expected: GoalControlAction,
        landed: bool,
    ) -> tokio::task::JoinHandle<tokio::sync::mpsc::Receiver<crate::acp::connection::ConnectionCommand>>
    {
        tokio::spawn(async move {
            match rx.recv().await.expect("goal control enqueued") {
                ConnectionCommand::GoalControl { action, reply } => {
                    assert_eq!(action, expected);
                    reply
                        .expect("an interrupting caller attaches a reply")
                        .send(landed)
                        .expect("manager is listening");
                }
                _ => panic!("expected a GoalControl command"),
            }
            rx
        })
    }

    fn cli_tag(run_id: &str) -> crate::cli_run::CliRunTag {
        crate::cli_run::CliRunTag {
            run_id: run_id.to_string(),
            policy: crate::cli_run::PermissionPolicy::Deny,
            depth: 0,
        }
    }

    async fn state_of(mgr: &ConnectionManager, id: &str) -> Arc<tokio::sync::RwLock<SessionState>> {
        let conns = mgr.connections.lock().await;
        conns.get(id).expect("connection").state.clone()
    }

    async fn cli_run_of(mgr: &ConnectionManager, id: &str) -> Option<crate::cli_run::CliRunTag> {
        state_of(mgr, id).await.read().await.cli_run.clone()
    }

    /// A resume the dedup answers with a connection someone is already
    /// driving says so, and that connection does NOT take the parent's CLI
    /// run tag — the run's policy must not answer a person's cards. The
    /// verdict is the dedup's own: there is no look-up before the spawn for a
    /// newly opened tab to slip past.
    #[tokio::test]
    async fn a_resume_onto_a_live_connection_is_reused_and_keeps_no_cli_tag() {
        use crate::acp::delegation::spawner::{ConnectionSpawner, ResumedSpawn};
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let data_dir = tempfile::tempdir().expect("tempdir");
        let mgr = Arc::new(ConnectionManager::new());
        let wd = PathBuf::from("/tmp/cli-tag-resume");
        for id in ["parent", "users-child"] {
            let wd = Some(wd.clone());
            mgr.insert_test_connection(id, AgentType::ClaudeCode, wd, EventEmitter::Noop)
                .await;
        }
        state_of(&mgr, "parent").await.write().await.cli_run = Some(cli_tag("run-1"));
        let child = state_of(&mgr, "users-child").await;
        child.write().await.external_id = Some("child-session".to_string());

        let spawner = ConnectionManagerSpawner {
            manager: Arc::clone(&mgr),
            db: Arc::new(db),
            data_dir: Arc::new(data_dir.path().to_path_buf()),
        };
        let resumed = spawner
            .spawn_for_resume(
                "parent",
                AgentType::ClaudeCode,
                Some(wd.to_string_lossy().into_owned()),
                "child-session",
                None,
                BTreeMap::new(),
            )
            .await
            .expect("the live connection is reused");
        assert_eq!(
            resumed,
            ResumedSpawn {
                connection_id: "users-child".to_string(),
                reused: true,
            }
        );
        assert_eq!(cli_run_of(&mgr, "users-child").await, None);
    }

    #[tokio::test]
    async fn a_new_child_inherits_its_parents_cli_tag() {
        let mgr = ConnectionManager::new();
        for id in ["parent", "child", "plain-parent", "plain-child"] {
            mgr.insert_test_connection(id, AgentType::ClaudeCode, None, EventEmitter::Noop)
                .await;
        }
        {
            let parent = state_of(&mgr, "parent").await;
            let mut parent = parent.write().await;
            parent.cli_run = Some(cli_tag("run-2"));
            parent.cli_output_schema = Some(Arc::new(
                crate::cli_run::OutputSchema::compile(serde_json::json!({"type": "object"}))
                    .unwrap(),
            ));
        }

        mgr.inherit_cli_run_tag("parent", "child").await;
        mgr.inherit_cli_run_tag("plain-parent", "plain-child").await;
        mgr.inherit_cli_run_tag("gone", "plain-child").await;

        assert_eq!(cli_run_of(&mgr, "child").await, Some(cli_tag("run-2")));
        assert_eq!(cli_run_of(&mgr, "plain-child").await, None);
        // The run's result is its root's to hand in: never a child's.
        assert!(state_of(&mgr, "child")
            .await
            .read()
            .await
            .cli_output_schema
            .is_none());
    }

    /// The waiting setters hand back whatever the connection loop answered,
    /// and read a loop that went away without answering as the process gone.
    #[tokio::test]
    async fn waiting_setters_return_the_loops_answer() {
        use crate::acp::connection::SetterOutcome;
        let mgr = ConnectionManager::new();
        let mut rx = insert_live_connection(&mgr, "c-setter", AgentType::Codex, None).await;
        let loop_stub = tokio::spawn(async move {
            match rx.recv().await.expect("set mode enqueued") {
                ConnectionCommand::SetMode { mode_id, reply } => {
                    assert_eq!(mode_id, "plan");
                    let _ = reply.expect("a waiting caller attaches a reply").send(Ok(
                        SetterOutcome::Confirmed {
                            current: "plan".to_string(),
                        },
                    ));
                }
                _ => panic!("expected SetMode"),
            }
            match rx.recv().await.expect("set config option enqueued") {
                ConnectionCommand::SetConfigOption { reply, .. } => {
                    let _ = reply
                        .expect("a waiting caller attaches a reply")
                        .send(Err("agent says no".to_string()));
                }
                _ => panic!("expected SetConfigOption"),
            }
            match rx.recv().await.expect("set config option enqueued") {
                // Dropped unanswered, as a loop that ends mid-request does.
                ConnectionCommand::SetConfigOption { reply, .. } => drop(reply),
                _ => panic!("expected SetConfigOption"),
            }
            rx
        });

        assert_eq!(
            mgr.set_mode_and_wait("c-setter", "plan".to_string())
                .await
                .unwrap(),
            SetterOutcome::Confirmed {
                current: "plan".to_string()
            }
        );
        assert!(matches!(
            mgr.set_config_option_and_wait("c-setter", "model".into(), "x".into())
                .await,
            Err(AcpError::Protocol(message)) if message == "agent says no"
        ));
        assert!(matches!(
            mgr.set_config_option_and_wait("c-setter", "model".into(), "x".into())
                .await,
            Err(AcpError::ProcessExited)
        ));
        loop_stub.await.unwrap();
        assert!(matches!(
            mgr.set_mode_and_wait("missing", "plan".to_string()).await,
            Err(AcpError::ConnectionNotFound(_))
        ));
    }

    #[tokio::test]
    async fn a_codex_goal_pause_mid_turn_interrupts_the_turn_after_the_goal_rpc() {
        // codex's pause is app-server metadata: it stops the goal from starting
        // ANOTHER turn but never touches the one that is running, so without
        // the interrupt the user clicks Pause and watches the agent keep
        // working. Order matters — the goal RPC has to LAND first, so the goal
        // is already non-active when the turn aborts and nothing auto-continues
        // on the way out.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let rx = insert_live_connection(&mgr, "c-goal-codex", AgentType::Codex, None).await;
        mark_prompting(&mgr, "c-goal-codex").await;
        mark_goal_active(&mgr, "c-goal-codex").await;
        let loop_stub = answer_goal_control(rx, GoalControlAction::Pause, true);

        mgr.goal_control(&db.conn, "c-goal-codex", GoalControlAction::Pause)
            .await
            .unwrap();

        let mut rx = loop_stub.await.unwrap();
        assert!(matches!(rx.try_recv(), Ok(ConnectionCommand::Cancel)));
        assert!(rx.try_recv().is_err(), "nothing else is enqueued");
    }

    #[tokio::test]
    async fn a_rejected_goal_control_leaves_the_turn_alone() {
        // The agent refused the pause (bad params, unknown session, dead
        // process). The goal is still active, so killing the turn would destroy
        // in-flight work AND let codex resume the goal at the next idle point —
        // strictly worse than the error banner the loop already emitted.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let rx = insert_live_connection(&mgr, "c-goal-refused", AgentType::Codex, None).await;
        mark_prompting(&mgr, "c-goal-refused").await;
        mark_goal_active(&mgr, "c-goal-refused").await;
        let loop_stub = answer_goal_control(rx, GoalControlAction::Pause, false);

        mgr.goal_control(&db.conn, "c-goal-refused", GoalControlAction::Pause)
            .await
            .unwrap();

        let mut rx = loop_stub.await.unwrap();
        assert!(rx.try_recv().is_err(), "a failed control cancels nothing");
    }

    #[tokio::test]
    async fn a_codex_goal_clear_interrupts_even_when_codeg_thinks_it_is_idle() {
        // Codeg's `Prompting` only covers turns IT started. A goal loop's
        // continuations are started by codex — detached turns no host request
        // owns — so the session reads "connected" while the agent is very much
        // working, which is precisely when the user hits Clear. Gating on our
        // own turn bookkeeping would skip the interrupt exactly there, so the
        // interrupt is not gated on liveness: with an ACTIVE goal, whatever is
        // running is the goal's work, and with nothing running the interrupt is
        // the same harmless no-op the Stop button is.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let rx = insert_live_connection(&mgr, "c-goal-idle", AgentType::Codex, None).await;
        mark_goal_active(&mgr, "c-goal-idle").await;
        let loop_stub = answer_goal_control(rx, GoalControlAction::Clear, true);

        mgr.goal_control(&db.conn, "c-goal-idle", GoalControlAction::Clear)
            .await
            .unwrap();

        let mut rx = loop_stub.await.unwrap();
        assert!(matches!(rx.try_recv(), Ok(ConnectionCommand::Cancel)));
        assert!(rx.try_recv().is_err(), "nothing else is enqueued");
    }

    #[tokio::test]
    async fn clearing_a_paused_goal_never_touches_the_users_own_turn() {
        // A paused goal drives nothing, so a turn running alongside it is
        // something the user started themselves. Dismissing the stale card is
        // housekeeping — killing that prompt (and draining its permissions, and
        // cascading to its delegations) would be destroying unrelated work.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let mut rx = insert_live_connection(&mgr, "c-goal-paused", AgentType::Codex, None).await;
        mark_prompting(&mgr, "c-goal-paused").await; // the user's own prompt
        // `goal_active` stays false: the last snapshot was `paused`.

        mgr.goal_control(&db.conn, "c-goal-paused", GoalControlAction::Clear)
            .await
            .unwrap();

        match rx.try_recv() {
            Ok(ConnectionCommand::GoalControl { action, reply }) => {
                assert_eq!(action, GoalControlAction::Clear);
                assert!(reply.is_none(), "no interrupt is intended, so none waits");
            }
            _ => panic!("expected a GoalControl command"),
        }
        assert!(rx.try_recv().is_err(), "the user's turn survives");
    }

    #[tokio::test]
    async fn a_claude_goal_clear_mid_turn_stops_the_turn_first_then_clears() {
        // #2228：claude-agent-acp 把 `_session/goal` 改写成文字「/goal clear」，
        // 回合在跑时作为插话塞进去，CLI 不当命令执行，目标一直跑到完成。所以
        // 先停掉这一轮，等回合真的结束（status 离开 Prompting），再发清除：
        // 适配器看到空闲会话，会把它当成新的一轮发出去。
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let mut rx =
            insert_live_connection(&mgr, "c-goal-claude", AgentType::ClaudeCode, None).await;
        mark_prompting(&mgr, "c-goal-claude").await;
        mark_goal_active(&mgr, "c-goal-claude").await;
        let state = mgr.get_state("c-goal-claude").await.expect("connection");

        let loop_stub = tokio::spawn(async move {
            assert!(
                matches!(rx.recv().await, Some(ConnectionCommand::Cancel)),
                "the running turn is stopped first"
            );
            // 回合还没结束时清除不能发出去。
            tokio::time::sleep(Duration::from_millis(100)).await;
            assert!(rx.try_recv().is_err(), "clear waits for the turn to end");
            state.write().await.status = ConnectionStatus::Connected;
            match rx.recv().await {
                Some(ConnectionCommand::GoalControl { action, reply }) => {
                    assert_eq!(action, GoalControlAction::Clear);
                    if let Some(reply) = reply {
                        let _ = reply.send(true);
                    }
                }
                _ => panic!("expected a GoalControl command after the turn ended"),
            }
            rx
        });

        mgr.goal_control(&db.conn, "c-goal-claude", GoalControlAction::Clear)
            .await
            .unwrap();

        let mut rx = loop_stub.await.unwrap();
        assert!(rx.try_recv().is_err(), "nothing else is enqueued");
    }

    #[tokio::test]
    async fn a_claude_goal_clear_mid_turn_ends_like_a_normal_turn() {
        // #2826：清除目标时停掉的那一轮按正常结束显示（侧栏不出「本轮未完成」），
        // CLI 中间自己开、被「/goal clear」打断的那一轮留下的 turn 行也收掉。
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder = test_helpers::seed_folder(&db, "/tmp/codeg-goal-clear-ends").await;
        let cid = test_helpers::seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        conversation_service::update_status(&db.conn, cid, ConversationStatus::InProgress)
            .await
            .unwrap();
        let mgr = ConnectionManager::new();
        let mut rx =
            insert_live_connection(&mgr, "c-goal-claude-ends", AgentType::ClaudeCode, None).await;
        mark_prompting(&mgr, "c-goal-claude-ends").await;
        mark_goal_active(&mgr, "c-goal-claude-ends").await;
        let state = mgr
            .get_state("c-goal-claude-ends")
            .await
            .expect("connection");
        state.write().await.conversation_id = Some(cid);

        let loop_state = state.clone();
        let loop_stub = tokio::spawn(async move {
            assert!(matches!(rx.recv().await, Some(ConnectionCommand::Cancel)));
            {
                let mut s = loop_state.write().await;
                s.status = ConnectionStatus::Connected;
                // 停下以后目标还没清，CLI 自己又开了一轮。
                s.apply_event(&AcpEvent::AsyncTask {
                    delta: serde_json::from_value(serde_json::json!({
                        "task_id": "autonomous-turn-1", "spawned": true,
                        "name": "Claude is working", "task_type": "turn",
                        "state": "running", "can_stop": true
                    }))
                    .unwrap(),
                });
            }
            match rx.recv().await {
                Some(ConnectionCommand::GoalControl { action, reply }) => {
                    assert_eq!(action, GoalControlAction::Clear);
                    if let Some(reply) = reply {
                        let _ = reply.send(true);
                    }
                }
                _ => panic!("expected a GoalControl command after the turn ended"),
            }
            // 清除生效了，但适配器的 GoalActive 是直接改在状态上的（没走
            // followups），只能靠清除那边自己收 turn 行。
            loop_state.write().await.goal_active = false;
            rx
        });

        mgr.goal_control(&db.conn, "c-goal-claude-ends", GoalControlAction::Clear)
            .await
            .unwrap();
        let _rx = loop_stub.await.unwrap();

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let row_closed = state
                .read()
                .await
                .async_tasks
                .get("autonomous-turn-1")
                .map(|r| r.state == "completed")
                .unwrap_or(false);
            let status = conversation::Entity::find_by_id(cid)
                .one(&db.conn)
                .await
                .unwrap()
                .expect("conversation row")
                .status;
            if row_closed && status == ConversationStatus::PendingReview {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "turn row closed={row_closed}, conversation status={status:?}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// #2826 的测试共用：建一个跑着目标、跑着一轮的 claude 会话，库里的行是进行中。
    async fn goal_clear_fixture(
        conn_id: &str,
    ) -> (
        crate::db::AppDatabase,
        ConnectionManager,
        i32,
        Arc<tokio::sync::RwLock<crate::acp::session_state::SessionState>>,
        tokio::sync::mpsc::Receiver<crate::acp::connection::ConnectionCommand>,
    ) {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder = test_helpers::seed_folder(&db, "/tmp/codeg-goal-clear-guard").await;
        let cid = test_helpers::seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        conversation_service::update_status(&db.conn, cid, ConversationStatus::InProgress)
            .await
            .unwrap();
        let mgr = ConnectionManager::new();
        let rx = insert_live_connection(&mgr, conn_id, AgentType::ClaudeCode, None).await;
        mark_prompting(&mgr, conn_id).await;
        mark_goal_active(&mgr, conn_id).await;
        let state = mgr.get_state(conn_id).await.expect("connection");
        state.write().await.conversation_id = Some(cid);
        (db, mgr, cid, state, rx)
    }

    async fn conversation_status_of(db: &crate::db::AppDatabase, cid: i32) -> ConversationStatus {
        conversation::Entity::find_by_id(cid)
            .one(&db.conn)
            .await
            .unwrap()
            .expect("conversation row")
            .status
    }

    #[tokio::test]
    async fn a_claude_goal_clear_during_the_clis_own_turn_stops_it_and_closes_its_row() {
        // #2826 复测：目标后面的各轮是 CLI 自己开的，不占 Prompting。清除时要先停掉
        // 这一轮（`_session/async_task/stop`），清除落地后把它的 turn 行收掉；
        // 适配器既没发结束帧、也没报目标清掉时，等到时限照样收，不能一直挂着「1 running」。
        let conn_id = "c-goal-claude-autonomous";
        let (db, mgr, cid, state, mut rx) = goal_clear_fixture(conn_id).await;
        {
            let mut s = state.write().await;
            s.status = ConnectionStatus::Connected;
            s.apply_event(&AcpEvent::AsyncTask {
                delta: serde_json::from_value(serde_json::json!({
                    "task_id": "autonomous-turn-7", "spawned": true,
                    "name": "Claude is working", "task_type": "turn",
                    "state": "running", "can_stop": true
                }))
                .unwrap(),
            });
        }
        tokio::time::pause();
        let loop_stub = tokio::spawn(async move {
            match rx.recv().await {
                Some(ConnectionCommand::StopAsyncTask { task_id, reply }) => {
                    assert_eq!(task_id, "autonomous-turn-7");
                    let _ = reply.send(Ok(true));
                }
                _ => panic!("expected the CLI's own turn to be stopped first"),
            }
            match rx.recv().await {
                Some(ConnectionCommand::GoalControl { action, reply }) => {
                    assert_eq!(action, GoalControlAction::Clear);
                    let _ = reply.expect("the clear waits for its answer").send(true);
                }
                _ => panic!("expected a GoalControl command after the stop"),
            }
            rx
        });

        mgr.goal_control(&db.conn, conn_id, GoalControlAction::Clear)
            .await
            .unwrap();
        let _rx = loop_stub.await.unwrap();
        // 适配器一直没报目标清掉（goal_active 还是 true）：等过时限。
        tokio::time::sleep(GOAL_CLEAR_SETTLE_WAIT + Duration::from_secs(1)).await;
        let row = state
            .read()
            .await
            .async_tasks
            .get("autonomous-turn-7")
            .map(|r| r.state.clone());
        assert_eq!(row.as_deref(), Some("completed"));
        assert_eq!(
            conversation_status_of(&db, cid).await,
            ConversationStatus::InProgress,
            "nothing marked it cancelled, so the status is left alone"
        );
    }

    #[tokio::test]
    async fn a_goal_clear_settle_leaves_a_new_user_turn_stopped_meanwhile_alone() {
        // #2826 审查：清除落地以后、目标还没清掉的等待里，用户又发了一轮、又把它停了。
        // 那一轮的红叉「本轮未完成」是对的，收尾不能把它改成正常结束。
        let conn_id = "c-goal-claude-new-turn";
        let (db, mgr, cid, state, mut rx) = goal_clear_fixture(conn_id).await;
        let loop_state = state.clone();
        let loop_db = db.conn.clone();
        let loop_stub = tokio::spawn(async move {
            assert!(matches!(rx.recv().await, Some(ConnectionCommand::Cancel)));
            loop_state.write().await.status = ConnectionStatus::Connected;
            match rx.recv().await {
                Some(ConnectionCommand::GoalControl { reply, .. }) => {
                    if let Some(reply) = reply {
                        let _ = reply.send(true);
                    }
                }
                _ => panic!("expected a GoalControl command after the turn ended"),
            }
            // 用户发了新的一轮（manager 发 prompt 时设的那几项）……
            {
                let mut s = loop_state.write().await;
                s.turn_in_flight = true;
                s.prompt_started_at = Some(chrono::Utc::now());
                s.status = ConnectionStatus::Prompting;
            }
            conversation_service::update_status(&loop_db, cid, ConversationStatus::InProgress)
                .await
                .unwrap();
            // ……又把它停了；同时目标也清掉了。
            conversation_service::update_status(&loop_db, cid, ConversationStatus::Cancelled)
                .await
                .unwrap();
            {
                let mut s = loop_state.write().await;
                s.apply_event(&AcpEvent::TurnComplete {
                    session_id: "s".into(),
                    stop_reason: "cancelled".into(),
                    agent_type: "claude_code".into(),
                });
                s.goal_active = false;
            }
            rx
        });

        mgr.goal_control(&db.conn, conn_id, GoalControlAction::Clear)
            .await
            .unwrap();
        let _rx = loop_stub.await.unwrap();
        // 收尾每 50ms 看一次，给它足够的时间。
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert_eq!(
            conversation_status_of(&db, cid).await,
            ConversationStatus::Cancelled,
            "a turn the user stopped after the clear must keep 本轮未完成"
        );
    }

    #[tokio::test]
    async fn a_goal_clear_whose_turn_will_not_stop_keeps_the_stopped_status() {
        // #2826 审查：停不下来（等到时限还在跑）时，那一轮可能真的还在跑，
        // 收尾不能把它改成正常结束。
        let conn_id = "c-goal-claude-stuck-settle";
        let (db, mgr, cid, state, mut rx) = goal_clear_fixture(conn_id).await;
        let loop_state = state.clone();
        let loop_stub = tokio::spawn(async move {
            assert!(matches!(rx.recv().await, Some(ConnectionCommand::Cancel)));
            match rx.recv().await {
                Some(ConnectionCommand::GoalControl { reply, .. }) => {
                    if let Some(reply) = reply {
                        let _ = reply.send(true);
                    }
                }
                _ => panic!("expected a GoalControl command after the wait ran out"),
            }
            // 时限过了以后它才停、目标也清了：这时已经认不出停下的是不是清除那一轮。
            let mut s = loop_state.write().await;
            s.status = ConnectionStatus::Connected;
            s.goal_active = false;
            drop(s);
            rx
        });

        mgr.goal_control(&db.conn, conn_id, GoalControlAction::Clear)
            .await
            .unwrap();
        let _rx = loop_stub.await.unwrap();
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert_eq!(
            conversation_status_of(&db, cid).await,
            ConversationStatus::Cancelled
        );
    }

    /// 第一条消息放进通道以后：连接在拿到会话之前没了是没送到（带上连接报的错），
    /// 开跑了、或者两次查看之间已经跑完了是送到了，还在握手就等到上限。
    #[tokio::test]
    async fn wait_first_turn_tells_a_lost_first_message_from_a_delivered_one() {
        use crate::acp::session_state::{SessionLastError, SessionState};
        let fresh = || {
            let mut s =
                SessionState::new("c".into(), AgentType::ClaudeCode, None, "main".into(), None);
            s.status = ConnectionStatus::Connected;
            s.turn_in_flight = true;
            s
        };
        let wait = |s: SessionState| async move {
            let state = std::sync::Arc::new(tokio::sync::RwLock::new(s));
            ConnectionManager::wait_first_turn(&state, Duration::from_millis(120)).await
        };

        let mut died = fresh();
        died.status = ConnectionStatus::Disconnected;
        died.last_error = Some(SessionLastError {
            message: "Claude Code process exited with code 143".to_string(),
            code: None,
            details: None,
        });
        assert_eq!(
            wait(died).await,
            FirstTurn::NotStarted(Some("Claude Code process exited with code 143".to_string()))
        );

        let mut prompting = fresh();
        prompting.external_id = Some("s-1".to_string());
        prompting.status = ConnectionStatus::Prompting;
        assert_eq!(wait(prompting).await, FirstTurn::Started);

        let mut finished = fresh();
        finished.external_id = Some("s-1".to_string());
        finished.turn_in_flight = false;
        assert_eq!(wait(finished).await, FirstTurn::Started);

        // 拿到会话以后连接才没的：消息可能已经交出去了，不当成没送到。
        let mut died_late = fresh();
        died_late.external_id = Some("s-1".to_string());
        died_late.status = ConnectionStatus::Error;
        assert_eq!(wait(died_late).await, FirstTurn::Started);

        assert_eq!(wait(fresh()).await, FirstTurn::TimedOut);
    }

    #[test]
    fn a_goal_clear_mark_sees_new_turns_and_lost_connections() {
        use crate::acp::session_state::SessionState;
        let mut s = SessionState::new("c".into(), AgentType::ClaudeCode, None, "main".into(), None);
        s.status = ConnectionStatus::Connected;
        let stopped_at = chrono::Utc::now();
        s.last_turn_prompt_started_at = Some(stopped_at);
        let mark = GoalClearMark::take(&s);
        assert!(!mark.superseded(&s), "the stopped turn itself");
        // CLI 自己开的一轮：不占 turn_in_flight，结束时把开始时间清成空。
        s.status = ConnectionStatus::Prompting;
        assert!(!mark.superseded(&s), "the CLI's own turn");
        s.last_turn_prompt_started_at = None;
        s.status = ConnectionStatus::Connected;
        assert!(!mark.superseded(&s), "the CLI's own turn ended");
        // codeg 发了一轮：跑着时、跑完以后都认得出。
        s.turn_in_flight = true;
        assert!(mark.superseded(&s));
        s.turn_in_flight = false;
        s.last_turn_prompt_started_at = Some(stopped_at + chrono::Duration::seconds(3));
        assert!(mark.superseded(&s));
        s.last_turn_prompt_started_at = Some(stopped_at);
        s.status = ConnectionStatus::Disconnected;
        assert!(mark.superseded(&s), "connection went away");
    }

    #[tokio::test]
    async fn an_idle_claude_goal_clear_goes_straight_out_without_cancelling() {
        // 回合没在跑：清除本来就会被当成新的一轮发出去，不用停什么。
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let mut rx =
            insert_live_connection(&mgr, "c-goal-claude-idle", AgentType::ClaudeCode, None).await;
        mark_goal_active(&mgr, "c-goal-claude-idle").await;

        mgr.goal_control(&db.conn, "c-goal-claude-idle", GoalControlAction::Clear)
            .await
            .unwrap();

        match rx.try_recv() {
            Ok(ConnectionCommand::GoalControl { action, .. }) => {
                assert_eq!(action, GoalControlAction::Clear);
            }
            _ => panic!("expected a GoalControl command"),
        }
        assert!(rx.try_recv().is_err(), "no cancel for an idle session");
    }

    #[tokio::test]
    async fn a_claude_goal_clear_still_goes_out_when_the_turn_will_not_stop() {
        // 回合一直停不下来：等到时限照旧发清除，并报一个可恢复的错误，不能卡住。
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        // 建好库以后再停住时钟（建库自己有超时），等待时限由测试时钟快进。
        tokio::time::pause();
        let mgr = ConnectionManager::new();
        let mut rx =
            insert_live_connection(&mgr, "c-goal-claude-stuck", AgentType::ClaudeCode, None).await;
        mark_prompting(&mgr, "c-goal-claude-stuck").await;
        mark_goal_active(&mgr, "c-goal-claude-stuck").await;

        let loop_stub = tokio::spawn(async move {
            assert!(matches!(rx.recv().await, Some(ConnectionCommand::Cancel)));
            match rx.recv().await {
                Some(ConnectionCommand::GoalControl { action, reply }) => {
                    assert_eq!(action, GoalControlAction::Clear);
                    if let Some(reply) = reply {
                        let _ = reply.send(true);
                    }
                }
                _ => panic!("expected a GoalControl command after the wait ran out"),
            }
            rx
        });

        mgr.goal_control(&db.conn, "c-goal-claude-stuck", GoalControlAction::Clear)
            .await
            .unwrap();
        loop_stub.await.unwrap();
    }

    #[tokio::test]
    async fn send_prompt_linked_attaches_user_message_to_prompt_for_root() {
        // A root send attaches the projected user-message payload to the
        // enqueued Prompt command (the connection loop emits the UserMessage
        // event itself, ordered before the agent request). With a live receiver
        // the enqueue succeeds and the payload is observable on the command.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/um-root").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-um-root";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/um-root")),
        )
        .await;

        let result = mgr
            .send_prompt_linked(
                &db,
                conn_id,
                vec![PromptInputBlock::Text {
                    text: "hello viewers".into(),
                }],
                Some(folder_id),
                None,
                None,
            )
            .await;
        assert!(
            result.is_ok(),
            "enqueue should succeed with a live receiver"
        );

        let prompts = drain_prompt_user_messages(&mut cmd_rx);
        assert_eq!(prompts.len(), 1, "exactly one Prompt enqueued");
        let um = prompts[0]
            .as_ref()
            .expect("root Prompt carries a user_message");
        assert!(
            um.0.starts_with("user-"),
            "connection-scoped id fallback, got {:?}",
            um.0
        );
        assert!(
            um.1.iter().any(|t| t == "hello viewers"),
            "user_message must carry the prompt text, got {um:?}"
        );
    }

    #[tokio::test]
    async fn linked_ui_prompt_leaves_the_user_blocks_untouched() {
        use crate::db::test_helpers;

        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/agent-routes").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-agent-routes";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::Codex,
            Some(PathBuf::from("/tmp/agent-routes")),
        )
        .await;

        mgr.send_prompt_linked_with_message_id(
            &db,
            conn_id,
            vec![PromptInputBlock::Text {
                text: "ask [@Antigravity](codeg://agent/antigravity) to review".into(),
            }],
            Some(folder_id),
            None,
            None,
            Some("optimistic-route".into()),
        )
        .await
        .unwrap();

        let command = cmd_rx.try_recv().expect("one prompt command");
        let ConnectionCommand::Prompt {
            blocks,
            user_message,
            ..
        } = command
        else {
            panic!("expected prompt command");
        };
        // The routing frame is appended at the agent boundary in the connection
        // loop, never here: what the manager enqueues, persists and broadcasts
        // is exactly what the user typed.
        assert!(matches!(
            blocks.as_slice(),
            [PromptInputBlock::Text { text }]
                if text == "ask [@Antigravity](codeg://agent/antigravity) to review"
        ));
        let (message_id, user_blocks) = user_message.expect("root prompt is broadcast");
        assert_eq!(message_id, "optimistic-route");
        assert!(matches!(
            user_blocks.as_slice(),
            [crate::acp::types::UserMessageBlock::Text { text }]
                if text == "ask [@Antigravity](codeg://agent/antigravity) to review"
        ));
    }

    /// A delegated assistant child's brief rides ITS prompt command and
    /// nothing else: the separators it is framed with survive (ingress scrubs
    /// only the user's blocks), and the child row's seeded title, the stored
    /// prompt and any broadcast see the task alone.
    #[tokio::test]
    async fn an_internal_suffix_rides_its_own_prompt_command_only() {
        use crate::acp::delegation::spawner::{AssistantLink, DelegationLink};
        use crate::db::test_helpers;

        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/brief-suffix").await;
        let parent_id = test_helpers::seed_conversation(&db, folder_id, AgentType::ClaudeCode).await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-brief-suffix";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::Codex,
            Some(PathBuf::from("/tmp/brief-suffix")),
        )
        .await;

        let brief = crate::acp::agent_mentions::render_assistant_brief("Reviewer", "Cite lines.")
            .expect("brief");
        let child_id = mgr
            .send_prompt_linked_with_suffix(
                &db,
                conn_id,
                vec![PromptInputBlock::Text {
                    text: "Review the diff".into(),
                }],
                Some(folder_id),
                None,
                Some(DelegationLink {
                    parent_conversation_id: parent_id,
                    parent_tool_use_id: "pt-brief".into(),
                    delegation_call_id: "call-brief".into(),
                    assistant: Some(AssistantLink {
                        id: 3,
                        snapshot: crate::models::AssistantRunSnapshot {
                            name: "Reviewer".into(),
                            agent_options: Default::default(),
                            instructions: "Cite lines.".into(),
                        },
                    }),
                }),
                vec![PromptInputBlock::Text {
                    text: brief.clone(),
                }],
            )
            .await
            .unwrap()
            .expect("child row bound");

        let ConnectionCommand::Prompt {
            blocks,
            user_message,
            internal_suffix,
        } = cmd_rx.try_recv().expect("one prompt command")
        else {
            panic!("expected prompt command");
        };
        assert!(matches!(
            blocks.as_slice(),
            [PromptInputBlock::Text { text }] if text == "Review the diff"
        ));
        assert!(user_message.is_none(), "a delegation child broadcasts no user message");
        assert!(matches!(
            internal_suffix.as_slice(),
            [PromptInputBlock::Text { text }] if text == &brief
        ));
        assert!(brief.contains('\u{1e}'), "the brief keeps its separators");

        let row = crate::db::service::conversation_service::get_by_id(&db.conn, child_id)
            .await
            .unwrap();
        assert_eq!(row.title.as_deref(), Some("Review the diff"));
        assert_eq!(row.assistant_id, Some(3));
        assert_eq!(row.assistant_name.as_deref(), Some("Reviewer"));
        let (assistant_id, snapshot) =
            crate::db::service::conversation_service::get_assistant_run(&db.conn, child_id)
                .await
                .unwrap()
                .expect("assistant run recorded");
        assert_eq!(assistant_id, 3);
        assert_eq!(
            snapshot.expect("snapshot readable").instructions,
            "Cite lines."
        );

        // The next prompt on the same connection — a user typing into the
        // child's tab — carries no brief.
        mgr.get_state(conn_id)
            .await
            .expect("live connection")
            .write()
            .await
            .turn_in_flight = false;
        mgr.send_prompt_linked(
            &db,
            conn_id,
            vec![PromptInputBlock::Text {
                text: "and also this".into(),
            }],
            Some(folder_id),
            None,
            None,
        )
        .await
        .unwrap();
        let ConnectionCommand::Prompt {
            internal_suffix, ..
        } = cmd_rx.try_recv().expect("second prompt command")
        else {
            panic!("expected prompt command");
        };
        assert!(internal_suffix.is_empty());
    }

    /// #2940：界面发送时附的停止说明只跟着这一条 prompt 发给智能体：用户的
    /// blocks、广播出去的用户消息、进行中消息比对用的 pending 都不带它。
    #[tokio::test]
    async fn a_ui_prompt_suffix_reaches_the_agent_only() {
        use crate::db::test_helpers;

        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/stop-note").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-stop-note";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/stop-note")),
        )
        .await;
        let note = "<system-reminder>\n[codeg] stopped\n</system-reminder>";
        mgr.send_prompt_linked_with_message_id_and_suffix(
            &db,
            conn_id,
            vec![PromptInputBlock::Text {
                text: "how far did it get?".into(),
            }],
            Some(folder_id),
            None,
            Some("client-msg-1".into()),
            vec![PromptInputBlock::Text { text: note.into() }],
        )
        .await
        .unwrap();

        let ConnectionCommand::Prompt {
            blocks,
            user_message,
            internal_suffix,
        } = cmd_rx.try_recv().expect("one prompt command")
        else {
            panic!("expected prompt command");
        };
        assert!(matches!(
            blocks.as_slice(),
            [PromptInputBlock::Text { text }] if text == "how far did it get?"
        ));
        let (message_id, user_blocks) = user_message.expect("the UI prompt is broadcast");
        assert_eq!(message_id, "client-msg-1");
        assert!(matches!(
            user_blocks.as_slice(),
            [crate::acp::UserMessageBlock::Text { text }] if text == "how far did it get?"
        ));
        assert!(matches!(
            internal_suffix.as_slice(),
            [PromptInputBlock::Text { text }] if text == note
        ));
    }

    #[tokio::test]
    async fn reserved_route_separator_is_scrubbed_not_rejected() {
        // The separator is invisible and usually arrives inside content the user
        // did not author — an attached file's bytes land in `Resource.text`.
        // Rejecting made such a message permanently unsendable; the prompt must
        // go through with the character removed from EVERY copy.
        use crate::db::test_helpers;

        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/route-separator").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-route-separator";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::Codex,
            Some(PathBuf::from("/tmp/route-separator")),
        )
        .await;

        mgr.send_prompt_linked_with_message_id(
            &db,
            conn_id,
            vec![
                PromptInputBlock::Text {
                    text: "user\u{001e}frame".into(),
                },
                PromptInputBlock::Resource {
                    uri: "file:///tmp/records.dat".into(),
                    mime_type: Some("text/plain".into()),
                    text: Some("row-a\u{001e}row-b".into()),
                    blob: None,
                },
            ],
            Some(folder_id),
            None,
            None,
            Some("optimistic-reserved".into()),
        )
        .await
        .expect("an invisible control character must not block the send");

        let ConnectionCommand::Prompt {
            blocks,
            user_message,
            ..
        } = cmd_rx.try_recv().expect("the prompt still reaches the agent")
        else {
            panic!("expected prompt command");
        };
        assert!(matches!(
            blocks.as_slice(),
            [
                PromptInputBlock::Text { text },
                PromptInputBlock::Resource { text: Some(resource), .. },
            ] if text == "userframe" && resource == "row-arow-b"
        ));
        // The broadcast copy is projected from the SAME scrubbed blocks, so the
        // stored, displayed, and on-the-wire messages cannot drift apart.
        let (_, user_blocks) = user_message.expect("root prompt is broadcast");
        assert!(matches!(
            user_blocks.first(),
            Some(crate::acp::types::UserMessageBlock::Text { text }) if text == "userframe"
        ));
    }

    #[tokio::test]
    async fn send_prompt_linked_preserves_history_when_the_session_was_re_minted() {
        // codeg#500, end to end, in the exact shape the reporter described:
        // an existing completed conversation, then a new session started in the
        // same folder and pane.
        //
        // The connection was spawned with `session_id = None` (a reconnect that
        // lost the id, or an unclassified `session/load` failure that fell
        // through to `session/new`), so it holds S2 while the row the UI still
        // points at holds S1. Branch A adopts that row and persists the session
        // id onto it. Before the guard, S1 was left with no row at all — and
        // since the conversation list is built purely from DB rows, the user's
        // 49-minute conversation simply vanished from the sidebar.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/reminted").await;
        let existing = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::Codex,
            Some("nouveauté de cette version".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, existing.id, "S1", &[])
            .await
            .unwrap();
        conversation_service::update_status(
            &db.conn,
            existing.id,
            ConversationStatus::PendingReview,
        )
        .await
        .unwrap();

        let mgr = ConnectionManager::new();
        let conn_id = "conn-reminted";
        let _cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::Codex,
            Some(PathBuf::from("/tmp/reminted")),
        )
        .await;
        // The connection came up on a session of its own — nobody told it about
        // S1, which is the whole problem.
        mgr.get_state(conn_id)
            .await
            .unwrap()
            .write()
            .await
            .external_id = Some("S2".into());

        mgr.send_prompt_linked(
            &db,
            conn_id,
            vec![PromptInputBlock::Text {
                text: "tu peux faire 2 couleur".into(),
            }],
            Some(folder_id),
            Some(existing.id),
            None,
        )
        .await
        .expect("the prompt itself must still go through");

        // The row the user has open follows the live session...
        let current = conversation_service::get_by_id(&db.conn, existing.id)
            .await
            .expect("current row");
        assert_eq!(current.external_id.as_deref(), Some("S2"));

        // ...and S1 is still indexed, under the title the user recognises, so
        // it remains visible and reopenable from the sidebar.
        let listed = crate::commands::conversations::list_all_conversations_core(
            &db.conn,
            &EventEmitter::Noop,
            &crate::chat_channel::manager::ChatChannelManager::new(),
            crate::commands::conversations::ListAllConversationsOptions::default(),
        )
        .await
        .expect("list");
        let preserved = listed
            .iter()
            .find(|c| c.external_id.as_deref() == Some("S1"))
            .expect("the previous session must remain in the conversation index");
        assert_eq!(
            preserved.title.as_deref(),
            Some("nouveauté de cette version")
        );
        assert_ne!(
            preserved.id, existing.id,
            "the preserved history lives on its own row"
        );
        assert_eq!(listed.len(), 2, "exactly two conversations, got {listed:?}");
    }

    /// 造一条已绑 S1 的对话、一条还挂在这条对话上的旧连接（会话 S1，空闲或在跑一轮），
    /// 再用拿到新会话 S2 的连接发第一句，触发拆分。返回 (对话 id, 管理器)。
    async fn split_with_a_second_connection_on_the_old_session(
        old_turn_in_flight: bool,
    ) -> (
        i32,
        ConnectionManager,
        Vec<mpsc::Receiver<ConnectionCommand>>,
    ) {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/split-stale").await;
        let existing = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::Codex,
            Some("草稿测试".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, existing.id, "S1", &[])
            .await
            .unwrap();

        let mgr = ConnectionManager::new();
        let old_rx = insert_live_connection(
            &mgr,
            "conn-old",
            AgentType::Codex,
            Some(PathBuf::from("/tmp/split-stale")),
        )
        .await;
        {
            let state = mgr.get_state("conn-old").await.unwrap();
            let mut s = state.write().await;
            s.external_id = Some("S1".into());
            s.conversation_id = Some(existing.id);
            s.turn_in_flight = old_turn_in_flight;
        }
        let new_rx = insert_live_connection(
            &mgr,
            "conn-new",
            AgentType::Codex,
            Some(PathBuf::from("/tmp/split-stale")),
        )
        .await;
        mgr.get_state("conn-new")
            .await
            .unwrap()
            .write()
            .await
            .external_id = Some("S2".into());

        mgr.send_prompt_linked(
            &db,
            "conn-new",
            vec![PromptInputBlock::Text {
                text: "跑一个前台循环".into(),
            }],
            Some(folder_id),
            Some(existing.id),
            None,
        )
        .await
        .expect("the prompt itself must still go through");
        let current = conversation_service::get_by_id(&db.conn, existing.id)
            .await
            .expect("current row");
        assert_eq!(current.external_id.as_deref(), Some("S2"), "split happened");
        (existing.id, mgr, vec![old_rx, new_rx])
    }

    #[tokio::test]
    async fn split_drops_an_idle_connection_still_on_the_old_session() {
        // #3535：拆分以后旧会话 S1 归拆出的那一行了，可还挂在这条对话上的旧连接
        // 仍然说自己是这条对话的。界面再发消息、或刷新后按对话找连接找到它，
        // 消息就跑进了 S1（拆出的那一行），眼前这条看不到。
        let (cid, mgr, _rx) = split_with_a_second_connection_on_the_old_session(false).await;
        assert!(
            mgr.get_state("conn-old").await.is_none(),
            "the idle connection on the released session must be gone after the split"
        );
        assert_eq!(
            mgr.find_connection_by_conversation_id(cid).await.as_deref(),
            Some("conn-new"),
            "the conversation must resolve to the connection that now owns it"
        );
    }

    #[tokio::test]
    async fn split_keeps_an_old_connection_whose_turn_is_still_running() {
        // 旧连接正在跑一轮的不断：断了会把那一轮杀掉。
        let (_cid, mgr, _rx) = split_with_a_second_connection_on_the_old_session(true).await;
        assert!(mgr.get_state("conn-old").await.is_some());
        assert!(mgr.get_state("conn-new").await.is_some());
    }

    #[tokio::test]
    async fn send_prompt_linked_refuses_a_session_owned_by_another_conversation() {
        // The connection holds a session that ALREADY belongs to a different
        // row, so no bind can make this row own it.
        //
        // The retry is the whole point of the test. `ConversationLinked` is
        // applied to `SessionState`, and `already_linked` is read from exactly
        // that field — so announcing the link before the bind meant the first
        // call failed with the link latched, and the SECOND call skipped the
        // entire link/bind block and dispatched the turn into a session this
        // row does not own. Both calls must fail identically, and neither may
        // enqueue a prompt.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/conflict").await;

        let holder = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::Codex,
            Some("owns the session".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, holder.id, "S_SHARED", &[])
            .await
            .unwrap();
        let target = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::Codex,
            Some("the row the user is looking at".into()),
            None,
        )
        .await
        .unwrap();

        let mgr = ConnectionManager::new();
        let conn_id = "conn-conflict";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::Codex,
            Some(PathBuf::from("/tmp/conflict")),
        )
        .await;
        mgr.get_state(conn_id)
            .await
            .unwrap()
            .write()
            .await
            .external_id = Some("S_SHARED".into());

        for attempt in 1..=2 {
            let err = mgr
                .send_prompt_linked(
                    &db,
                    conn_id,
                    vec![PromptInputBlock::Text {
                        text: "should never reach the agent".into(),
                    }],
                    Some(folder_id),
                    Some(target.id),
                    None,
                )
                .await
                .expect_err("a session owned by another row must be refused");
            assert!(
                err.to_string().contains("already bound"),
                "attempt {attempt} must name the conflict, got {err}"
            );
            assert!(
                mgr.get_state(conn_id)
                    .await
                    .unwrap()
                    .read()
                    .await
                    .conversation_id
                    .is_none(),
                "attempt {attempt} must leave the connection UNLINKED, or the next \
                 prompt takes the already_linked fast path and skips the bind"
            );
            assert!(
                drain_prompt_user_messages(&mut cmd_rx).is_empty(),
                "attempt {attempt} must not enqueue a prompt"
            );
        }

        // Neither row moved, and no split row was manufactured.
        assert_eq!(
            conversation_service::get_by_id(&db.conn, target.id)
                .await
                .expect("target")
                .external_id,
            None
        );
        assert_eq!(
            conversation_service::get_by_id(&db.conn, holder.id)
                .await
                .expect("holder")
                .external_id
                .as_deref(),
            Some("S_SHARED")
        );
    }

    #[tokio::test]
    async fn send_prompt_linked_drops_the_row_it_minted_when_the_bind_is_refused() {
        // Branch B mints the row before the bind can be attempted. Since the
        // announce now happens AFTER the bind, a refused one leaves a row no
        // client was ever told about — invisible until the sidebar's next full
        // refetch surfaces it as an empty untitled conversation. Every retry
        // would add another.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/conflict-b").await;

        let holder =
            conversation_service::create(&db.conn, folder_id, AgentType::Codex, None, None)
                .await
                .unwrap();
        conversation_service::bind_external_id(&db.conn, holder.id, "S_SHARED", &[])
            .await
            .unwrap();

        let mgr = ConnectionManager::new();
        let conn_id = "conn-conflict-b";
        let _cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::Codex,
            Some(PathBuf::from("/tmp/conflict-b")),
        )
        .await;
        mgr.get_state(conn_id)
            .await
            .unwrap()
            .write()
            .await
            .external_id = Some("S_SHARED".into());

        for _ in 0..2 {
            mgr.send_prompt_linked(
                &db,
                conn_id,
                vec![PromptInputBlock::Text { text: "hi".into() }],
                Some(folder_id),
                // No conversation_id — Branch B.
                None,
                None,
            )
            .await
            .expect_err("must be refused");
        }

        let listed = crate::commands::conversations::list_all_conversations_core(
            &db.conn,
            &EventEmitter::Noop,
            &crate::chat_channel::manager::ChatChannelManager::new(),
            crate::commands::conversations::ListAllConversationsOptions::default(),
        )
        .await
        .expect("list");
        assert_eq!(
            listed.len(),
            1,
            "only the pre-existing holder may remain, got {listed:?}"
        );
        assert_eq!(listed[0].id, holder.id);
    }

    #[tokio::test]
    async fn send_prompt_linked_rejects_second_prompt_while_turn_in_flight() {
        // Two clients co-controlling one connection can send near-
        // simultaneously. The first accepted prompt marks the turn in flight;
        // the second must be REJECTED with TurnInProgress (not enqueued behind
        // the active turn and silently dropped by the loop) so the frontend can
        // re-queue it. Only one Prompt reaches the connection loop.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/um-gate").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-um-gate";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/um-gate")),
        )
        .await;

        let first = mgr
            .send_prompt_linked(
                &db,
                conn_id,
                vec![PromptInputBlock::Text {
                    text: "first".into(),
                }],
                Some(folder_id),
                None,
                None,
            )
            .await;
        assert!(first.is_ok(), "first prompt accepted");

        let second = mgr
            .send_prompt_linked(
                &db,
                conn_id,
                vec![PromptInputBlock::Text {
                    text: "second".into(),
                }],
                Some(folder_id),
                None,
                None,
            )
            .await;
        assert!(
            matches!(second, Err(AcpError::TurnInProgress)),
            "second concurrent prompt must be rejected with TurnInProgress, got {second:?}"
        );

        let prompts = drain_prompt_user_messages(&mut cmd_rx);
        assert_eq!(
            prompts.len(),
            1,
            "only the first prompt reaches the loop; the second is rejected, not queued"
        );
    }

    #[tokio::test]
    async fn send_prompt_linked_rejects_empty_prompt_without_wedging_gate() {
        // An empty prompt is rejected BEFORE any side effects: it must NOT
        // create/link a conversation row, must NOT set the concurrency gate
        // (which — with no TurnComplete to clear it — would 409 every future
        // send), and the connection must stay usable for a real prompt.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/um-empty").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-um-empty";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/um-empty")),
        )
        .await;

        let rows_before = count_conversation_rows(&db).await;
        let empty = mgr
            .send_prompt_linked(&db, conn_id, vec![], Some(folder_id), None, None)
            .await;
        assert!(empty.is_err(), "an empty prompt must be rejected");
        assert_eq!(
            count_conversation_rows(&db).await,
            rows_before,
            "a rejected empty prompt must NOT create/link a conversation row"
        );
        assert!(
            !mgr.get_state(conn_id)
                .await
                .unwrap()
                .read()
                .await
                .turn_in_flight,
            "a rejected empty prompt must NOT set the concurrency gate"
        );

        // The connection is not wedged: a real prompt afterwards is accepted.
        let ok = mgr
            .send_prompt_linked(
                &db,
                conn_id,
                vec![PromptInputBlock::Text { text: "hi".into() }],
                Some(folder_id),
                None,
                None,
            )
            .await;
        assert!(
            ok.is_ok(),
            "a real prompt after an empty one must still be accepted"
        );
        assert_eq!(
            drain_prompt_user_messages(&mut cmd_rx).len(),
            1,
            "exactly the one real prompt reached the loop"
        );
    }

    #[tokio::test]
    async fn send_prompt_returns_turn_in_progress_when_busy() {
        // The non-linked `send_prompt` path (used by the chat channel) must
        // surface `TurnInProgress` — NOT a connection-loss error — when a turn
        // is already in flight, so the chat channel treats it as a transient
        // busy rejection instead of tearing down the session.
        let mgr = ConnectionManager::new();
        let conn_id = "conn-busy";
        let _rx = insert_live_connection(&mgr, conn_id, AgentType::ClaudeCode, None).await;
        mgr.get_state(conn_id)
            .await
            .unwrap()
            .write()
            .await
            .turn_in_flight = true;

        let res = mgr
            .send_prompt(conn_id, vec![PromptInputBlock::Text { text: "hi".into() }])
            .await;
        assert!(
            matches!(res, Err(AcpError::TurnInProgress)),
            "send_prompt must return TurnInProgress when a turn is in flight, got {res:?}"
        );
    }

    #[tokio::test]
    async fn fork_session_rejects_when_turn_in_flight() {
        // A fork re-points the live session; it must not run while a turn is in
        // flight (a racing send would route to the wrong session, and the Fork
        // command would be dropped by the in-turn loop). It rejects with
        // TurnInProgress so the caller re-queues, WITHOUT enqueuing a Fork.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-fork-busy";
        let mut cmd_rx = insert_live_connection(&mgr, conn_id, AgentType::ClaudeCode, None).await;
        {
            let state = mgr.get_state(conn_id).await.unwrap();
            let mut s = state.write().await;
            s.conversation_id = Some(7); // fork requires a linked row
            s.turn_in_flight = true; // a turn is already running
        }

        let res = mgr.fork_session(&db, conn_id, None, None, None).await;
        assert!(
            matches!(res, Err(AcpError::TurnInProgress)),
            "fork must reject with TurnInProgress while a turn is in flight, got {res:?}"
        );
        assert!(
            cmd_rx.try_recv().is_err(),
            "a rejected fork must NOT enqueue a Fork command"
        );
    }

    #[tokio::test]
    async fn fork_session_failure_leaves_gate_clear_and_lock_free() {
        // A fork holds `prompt_lock` for its whole critical section and never
        // SETS `turn_in_flight`, so even when the fork FAILS (here: a dead
        // command receiver makes the `Fork` send error) the connection isn't
        // wedged — the gate stays clear and the prompt lock is released on the
        // error path. (A fork emits no TurnComplete, so a gate it had set would
        // have had nothing to clear it.)
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-fork-fail";
        // insert_fake_connection drops the cmd receiver → the Fork send fails.
        insert_fake_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        mgr.get_state(conn_id)
            .await
            .unwrap()
            .write()
            .await
            .conversation_id = Some(9);

        let res = mgr.fork_session(&db, conn_id, None, None, None).await;
        assert!(res.is_err(), "fork with a dead receiver must fail");
        assert!(
            !mgr.get_state(conn_id)
                .await
                .unwrap()
                .read()
                .await
                .turn_in_flight,
            "a failed fork must leave the gate clear"
        );
        // 没分出去：连接还在原来的会话上，lifecycle 照常绑它的会话号。
        assert!(
            !mgr.get_state(conn_id)
                .await
                .unwrap()
                .read()
                .await
                .fork_persisting,
            "a fork that never reached the agent must not keep holding the lifecycle bind"
        );
        let lock = mgr.clone_prompt_lock(conn_id).await.unwrap();
        assert!(
            lock.try_lock().is_ok(),
            "a failed fork must release prompt_lock so the connection stays usable"
        );
    }

    #[tokio::test]
    async fn fork_persists_despite_caller_cancellation() {
        // Cancellation-shield regression. Once `fork_session` enqueues the `Fork`
        // command, the connection loop re-points the live session to S2 and emits
        // `SessionStarted{S2}` REGARDLESS of caller liveness (it ignores a dead
        // reply channel). So the DB persistence that records the two-row layout
        // must NOT be tied to the caller's future — a dropped caller (HTTP client
        // disconnect) must not strand the live session on S2 with the pre-fork S1
        // history orphaned. We drop the caller mid-fork (reply withheld), then
        // release the reply and assert the detached task STILL inserts the
        // fork row (→ S2, `[Fork]` title) while the original stays on S1.
        use crate::acp::connection::ConnectionCommand;
        use crate::db::test_helpers;
        use sea_orm::EntityTrait;

        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-shield").await;
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Topic".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();

        // Connection with a GATED fake fork reply: withheld until `go_tx` fires,
        // so we can drop the caller before the reply (and thus the persistence).
        let (tx, mut rx) = mpsc::channel::<ConnectionCommand>(4);
        let mut state = SessionState::new(
            "c-shield".to_string(),
            AgentType::ClaudeCode,
            None,
            "test-window".to_string(),
            None,
        );
        state.conversation_id = Some(pre.id);
        state.status = ConnectionStatus::Connected;
        let conn = AgentConnection {
            id: "c-shield".to_string(),
            agent_type: AgentType::ClaudeCode,
            owner_window_label: "test-window".to_string(),
            cmd_tx: tx,
            handshake: tokio_util::sync::CancellationToken::new(),
            state: Arc::new(RwLock::new(state)),
            emitter: EventEmitter::Noop,
            prompt_lock: Arc::new(tokio::sync::Mutex::new(())),
            config_fingerprint: String::new(),
            last_observed_fingerprint: String::new(),
            child_pid: Arc::new(std::sync::atomic::AtomicU32::new(0)),
        };
        let mgr = ConnectionManager::new();
        mgr.connections
            .lock()
            .await
            .insert("c-shield".to_string(), conn);

        let (go_tx, go_rx) = tokio::sync::oneshot::channel::<()>();
        let fake_loop = tokio::spawn(async move {
            if let Some(ConnectionCommand::Fork { reply, .. }) = rx.recv().await {
                go_rx.await.ok(); // withhold the reply until the test releases it
                let _ = reply.send(Ok(crate::acp::types::ForkProtocolResult {
                    forked_session_id: "session-S2".into(),
                    original_session_id: "session-S1".into(),
                }));
            }
            rx // keep the receiver alive
        });

        // Drive fork under a short timeout: it spawns the shielded task (which
        // enqueues `Fork` and blocks on the withheld reply), then the timeout
        // DROPS this caller future. The detached persistence task must survive.
        let timed = tokio::time::timeout(
            std::time::Duration::from_millis(100),
            mgr.fork_session(&db, "c-shield", None, None, None),
        )
        .await;
        assert!(
            timed.is_err(),
            "caller must be dropped before the withheld reply is delivered"
        );

        // Nothing persisted yet (reply still withheld) — the row is untouched.
        let mid = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(
            mid.external_id.as_deref(),
            Some("session-S1"),
            "fork must not persist before the protocol reply"
        );

        // Release the reply: the DETACHED task completes the persistence even
        // though the caller is long gone.
        go_tx.send(()).ok();
        let _ = fake_loop.await;

        // Poll (bounded) until the fork row appears.
        let mut persisted = false;
        for _ in 0..200 {
            let current = conversation_service::get_by_id(&db.conn, pre.id)
                .await
                .unwrap();
            let rows = conversation::Entity::find().all(&db.conn).await.unwrap();
            let has_fork = rows.iter().any(|r| {
                r.id != pre.id
                    && r.external_id.as_deref() == Some("session-S2")
                    && r.title.as_deref() == Some("[Fork] Topic")
            });
            if current.external_id.as_deref() == Some("session-S1")
                && current.title.as_deref() == Some("Topic")
                && has_fork
            {
                persisted = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert!(
            persisted,
            "fork persistence must complete despite caller cancellation"
        );
    }

    #[tokio::test]
    async fn send_prompt_inner_does_not_set_gate_while_blocked_on_capacity() {
        // Cancellation-safety: the gate is set only AFTER reserving channel
        // capacity, with no await between the set and the send. If the future is
        // dropped while awaiting capacity (channel full), `turn_in_flight` must
        // remain false — otherwise a cancelled send would wedge the connection.
        let mgr = ConnectionManager::new();
        let conn_id = "conn-cancel";
        let _rx = insert_live_connection(&mgr, conn_id, AgentType::ClaudeCode, None).await;
        // Fill the command channel to capacity (4, per insert_live_connection)
        // by sending DIRECTLY on the cloned sender — bypassing the gate — so the
        // next reserve() blocks.
        let tx = mgr
            .connections
            .lock()
            .await
            .get(conn_id)
            .unwrap()
            .cmd_tx
            .clone();
        for _ in 0..4 {
            tx.send(crate::acp::connection::ConnectionCommand::Prompt {
                blocks: vec![PromptInputBlock::Text {
                    text: "filler".into(),
                }],
                user_message: None,
                internal_suffix: Vec::new(),
            })
            .await
            .unwrap();
        }

        // send_prompt_inner now blocks on reserve(); drop it via a short timeout.
        let fut = mgr.send_prompt_inner(
            conn_id,
            vec![PromptInputBlock::Text {
                text: "blocked".into(),
            }],
            None,
            Vec::new(),
            None,
            None,
        );
        let res = tokio::time::timeout(std::time::Duration::from_millis(50), fut).await;
        assert!(
            res.is_err(),
            "send_prompt_inner should still be blocked on channel capacity"
        );
        assert!(
            !mgr.get_state(conn_id)
                .await
                .unwrap()
                .read()
                .await
                .turn_in_flight,
            "the gate must NOT be set while blocked on channel capacity (cancellation-safe)"
        );
    }

    /// #1645：prompt 被接下时记下开始的时间，和 `turn_in_flight` 一起设。
    #[tokio::test]
    async fn send_prompt_inner_stamps_when_the_prompt_started() {
        let mgr = ConnectionManager::new();
        let conn_id = "conn-stamp";
        let _rx = insert_live_connection(&mgr, conn_id, AgentType::ClaudeCode, None).await;
        let before = chrono::Utc::now() - chrono::Duration::milliseconds(1);
        mgr.send_prompt_inner(
            conn_id,
            vec![PromptInputBlock::Text { text: "hi".into() }],
            None,
            Vec::new(),
            None,
            None,
        )
        .await
        .unwrap();
        let state = mgr.get_state(conn_id).await.unwrap();
        let s = state.read().await;
        assert!(s.turn_in_flight);
        let started = s.prompt_started_at.expect("the prompt start is stamped");
        assert!(started >= before);
    }

    /// #1993：连一条活连接、建好对话行，用 `send_prompt_linked` 发 `text`，返回连接状态。
    async fn direct_user_after_linked_send(
        conn_id: &str,
        text: String,
    ) -> Arc<tokio::sync::RwLock<crate::acp::session_state::SessionState>> {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let dir = format!("/tmp/{conn_id}");
        let folder_id = test_helpers::seed_folder(&db, &dir).await;
        let mgr = ConnectionManager::new();
        let _rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from(&dir)),
        )
        .await;
        mgr.send_prompt_linked(
            &db,
            conn_id,
            vec![PromptInputBlock::Text { text }],
            Some(folder_id),
            None,
            None,
        )
        .await
        .expect("send");
        mgr.get_state(conn_id).await.unwrap()
    }

    /// #1993：用户亲自发的普通文字会记下时间（和这一轮开始同一个时间）和原文。
    #[tokio::test]
    async fn a_plain_prompt_is_recorded_as_direct_user() {
        let state =
            direct_user_after_linked_send("conn-du-plain", "  补充一下：用新接口".into()).await;
        let s = state.read().await;
        assert!(
            s.last_direct_user_at.is_some(),
            "a plain prompt is the user's own"
        );
        assert_eq!(s.last_direct_user_at, s.prompt_started_at);
        assert_eq!(
            s.last_direct_user_excerpt.as_deref(),
            Some("补充一下：用新接口")
        );
    }

    /// #1993：调度员发的（`start_session_core` / `send_to_session` 拼的
    /// 「〔来自调度员〕\n…」，开头带空白也一样）和巡检发的都不记。
    #[tokio::test]
    async fn dispatcher_and_watch_prompts_are_not_direct_user() {
        use crate::commands::dispatch_tools::FROM_DISPATCHER;
        use crate::commands::dispatch_watch::WATCH_HEADER;
        for (conn_id, text) in [
            ("conn-du-disp", format!("{FROM_DISPATCHER}\n修一下登录页")),
            (
                "conn-du-disp-ws",
                format!("\n  {FROM_DISPATCHER}\n修一下登录页"),
            ),
            ("conn-du-watch", format!("{WATCH_HEADER}\n- 会话 7：跑完了")),
        ] {
            let state = direct_user_after_linked_send(conn_id, text.clone()).await;
            let s = state.read().await;
            assert!(s.turn_in_flight, "{text}: the prompt was still sent");
            assert_eq!(s.last_direct_user_at, None, "{text}");
            assert_eq!(s.last_direct_user_excerpt, None, "{text}");
        }
    }

    /// #1993：委托子会话的 prompt 不算用户亲自发的。
    #[tokio::test]
    async fn delegated_child_prompts_are_not_direct_user() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/du-child").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-du-child";
        let _rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/du-child")),
        )
        .await;
        mgr.send_prompt_linked_for_child(
            &db,
            conn_id,
            vec![PromptInputBlock::Text {
                text: "查一下这个函数".into(),
            }],
            Some(folder_id),
            None,
            None,
            Vec::new(),
        )
        .await
        .expect("send");
        let state = mgr.get_state(conn_id).await.unwrap();
        let s = state.read().await;
        assert!(s.turn_in_flight);
        assert_eq!(s.last_direct_user_at, None);
    }

    /// #1993：超过 200 个字符时按字符截（多字节字符不能截出半个）。
    #[tokio::test]
    async fn the_direct_user_excerpt_is_cut_at_200_chars() {
        let state = direct_user_after_linked_send("conn-du-long", "好".repeat(300)).await;
        let s = state.read().await;
        let excerpt = s.last_direct_user_excerpt.clone().expect("recorded");
        assert_eq!(excerpt.chars().count(), 200);
        assert_eq!(excerpt, "好".repeat(200));
    }

    /// #1993：判断看第一个文字块：附件排在前面不影响；只有附件也算用户亲自发的。
    #[test]
    fn direct_user_excerpt_looks_at_the_first_text_block() {
        use crate::commands::dispatch_tools::FROM_DISPATCHER;
        let image = PromptInputBlock::Image {
            data: String::new(),
            mime_type: "image/png".into(),
            uri: None,
        };
        let dispatched = vec![
            image.clone(),
            PromptInputBlock::Text {
                text: format!("{FROM_DISPATCHER}\n看图"),
            },
        ];
        assert_eq!(direct_user_excerpt(&dispatched), None);
        let mine = vec![
            image.clone(),
            PromptInputBlock::Text {
                text: "看这张图".into(),
            },
        ];
        assert_eq!(direct_user_excerpt(&mine).as_deref(), Some("看这张图"));
        assert_eq!(direct_user_excerpt(&[image]).as_deref(), Some(""));
    }

    #[tokio::test]
    async fn send_prompt_linked_uses_client_message_id_for_user_message() {
        // The UI threads its optimistic turn id as `client_message_id`; the
        // broadcast UserMessage must carry it verbatim so the sender dedups its
        // own echo by exact id (not a heuristic).
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/um-cmid").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-um-cmid";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/um-cmid")),
        )
        .await;

        mgr.send_prompt_linked_with_message_id(
            &db,
            conn_id,
            vec![PromptInputBlock::Text { text: "hi".into() }],
            Some(folder_id),
            None,
            None,
            Some("optimistic-abc".to_string()),
        )
        .await
        .expect("send");

        let prompts = drain_prompt_user_messages(&mut cmd_rx);
        assert_eq!(
            prompts
                .first()
                .and_then(|um| um.as_ref())
                .map(|(id, _)| id.as_str()),
            Some("optimistic-abc"),
            "Prompt's user_message must carry the client-supplied message_id verbatim"
        );
    }

    #[tokio::test]
    async fn send_prompt_linked_failed_reserve_leaves_gate_clear() {
        // A failed enqueue (dropped cmd receiver) fails at the channel
        // `reserve()` step — which is BEFORE the turn-in-flight gate is set — so
        // the gate is never set, not "rolled back". The connection must stay
        // usable (turn_in_flight false), and the row rolls back to Cancelled.
        // pending_user_message stays None (the loop, which never ran, owns it).
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/um-fail").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-um-fail";
        // insert_fake_connection drops the cmd receiver → send_prompt_inner fails.
        insert_fake_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/um-fail")),
            EventEmitter::Noop,
        )
        .await;

        let result = mgr
            .send_prompt_linked(
                &db,
                conn_id,
                vec![PromptInputBlock::Text {
                    text: "never enqueued".into(),
                }],
                Some(folder_id),
                None,
                None,
            )
            .await;
        assert!(result.is_err(), "a dropped receiver must fail the enqueue");

        let state = mgr.get_state(conn_id).await.unwrap();
        let snap = state.read().await;
        assert!(
            !snap.turn_in_flight,
            "a failed enqueue must roll back turn_in_flight so the connection isn't wedged"
        );
        let pending = snap.pending_user_message.clone();
        assert!(
            pending.is_none(),
            "a failed enqueue must not strand pending_user_message"
        );
    }

    #[tokio::test]
    async fn send_prompt_linked_skips_user_message_for_delegation_child() {
        // Delegation children surface their kickoff prompt via a separate path;
        // send_prompt_linked must NOT broadcast a user_message (or capture
        // pending) for them, so the sub-agent viewer doesn't double-render.
        use crate::acp::delegation::spawner::DelegationLink;
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/um-deleg").await;
        let parent =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .expect("parent");
        let mgr = ConnectionManager::new();
        let conn_id = "conn-um-deleg";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::Codex,
            Some(PathBuf::from("/tmp/um-deleg")),
        )
        .await;

        mgr.send_prompt_linked(
            &db,
            conn_id,
            vec![PromptInputBlock::Text {
                text: "child kickoff".into(),
            }],
            Some(folder_id),
            None,
            Some(DelegationLink {
                parent_conversation_id: parent.id,
                parent_tool_use_id: "tu-1".into(),
                delegation_call_id: "call-1".into(),
                assistant: None,
            }),
        )
        .await
        .expect("delegation kickoff enqueues");

        let prompts = drain_prompt_user_messages(&mut cmd_rx);
        assert_eq!(prompts.len(), 1, "the kickoff prompt is enqueued");
        assert!(
            prompts[0].is_none(),
            "delegation child Prompt must carry NO user_message (kickoff is surfaced separately)"
        );
        let pending = mgr
            .get_state(conn_id)
            .await
            .unwrap()
            .read()
            .await
            .pending_user_message
            .clone();
        assert!(
            pending.is_none(),
            "delegation child must not capture pending_user_message"
        );
    }

    #[test]
    fn user_prompt_text_preview_joins_and_trims_text_blocks() {
        let blocks = vec![
            PromptInputBlock::Text {
                text: "  hello  ".into(),
            },
            PromptInputBlock::Text {
                text: "world".into(),
            },
        ];
        assert_eq!(
            user_prompt_text_preview(&blocks).as_deref(),
            Some("hello world")
        );
    }

    #[test]
    fn user_prompt_text_preview_is_none_for_empty_or_textless() {
        assert!(user_prompt_text_preview(&[]).is_none());
        assert!(
            user_prompt_text_preview(&[PromptInputBlock::Text { text: "   ".into() }]).is_none()
        );
        let img = vec![PromptInputBlock::Image {
            data: "x".into(),
            mime_type: "image/png".into(),
            uri: None,
        }];
        assert!(user_prompt_text_preview(&img).is_none());
    }

    #[test]
    fn user_prompt_text_preview_truncates_long_input() {
        let long = "a".repeat(USER_PROMPT_PREVIEW_MAX_CHARS + 50);
        let preview = user_prompt_text_preview(&[PromptInputBlock::Text { text: long }]).unwrap();
        // truncate_str keeps MAX chars then appends a 3-char "..." marker.
        assert_eq!(preview.chars().count(), USER_PROMPT_PREVIEW_MAX_CHARS + 3);
        assert!(preview.ends_with("..."));
    }

    /// The chat-channel handle is installed once at bootstrap on the ONE
    /// manager Tauri/axum owns, but every consumer (the web AppState at
    /// `web/mod.rs`, the lifecycle worker) holds a `clone_ref` of it. The
    /// handle therefore has to live behind the shared `Arc<OnceLock>` — if a
    /// clone ever got a fresh lock, live title writes would stop renaming
    /// bound Telegram topics on exactly the paths that do the writing, with
    /// no error anywhere.
    #[test]
    fn installed_chat_channel_survives_clone_ref() {
        let mgr = ConnectionManager::new();
        assert!(mgr.chat_channel().is_none(), "unset before bootstrap");

        // Install on a clone: the handle must become visible on the original
        // too (bootstrap order across `clone_ref` boundaries is not fixed).
        let clone = mgr.clone_ref();
        clone.install_chat_channel(crate::chat_channel::manager::ChatChannelManager::new());

        assert!(mgr.chat_channel().is_some());
        assert!(mgr.clone_ref().chat_channel().is_some());
    }

    #[test]
    fn delegation_child_title_seed_uses_parser_title_from_first_prompt() {
        // The delegating prompt is a single text block (the task) — the seed must
        // equal what the parser's `title_from_user_text` produces from it, so a
        // later `refresh_auto_title` over the same first turn is a no-op.
        let task = "Review the auth module for race conditions";
        let blocks = vec![PromptInputBlock::Text { text: task.into() }];
        assert_eq!(
            delegation_child_title_seed(&blocks),
            Some(crate::parsers::title_from_user_text(task))
        );
    }

    #[test]
    fn delegation_child_title_seed_is_none_for_textless_prompt() {
        // Empty / whitespace / image-only prompts seed no title (stays NULL,
        // backfilled on first detail load as before).
        assert!(delegation_child_title_seed(&[]).is_none());
        assert!(
            delegation_child_title_seed(&[PromptInputBlock::Text { text: "  \n ".into() }])
                .is_none()
        );
        let img = vec![PromptInputBlock::Image {
            data: "x".into(),
            mime_type: "image/png".into(),
            uri: None,
        }];
        assert!(delegation_child_title_seed(&img).is_none());
    }

    /// A message that is one dropped-in file and no prose. The row would read
    /// "Untitled" forever otherwise — for an agent with no store parser, ACP
    /// has no title channel and the history parse honestly reports none. The
    /// value is a SEED: it reaches `seed_auto_title_if_empty` / a fresh row's
    /// `title`, never `refresh_auto_title`, so a name the agent publishes over
    /// `session_info_update` still wins.
    #[test]
    fn delegation_child_title_seed_names_an_attachment_only_prompt() {
        let blocks = vec![
            PromptInputBlock::ResourceLink {
                uri: "file:///tmp/report.pdf".into(),
                name: "report.pdf".into(),
                mime_type: None,
                description: None,
            },
            PromptInputBlock::Resource {
                uri: "clipboard://my%20notes.txt-9f2".into(),
                mime_type: Some("text/plain".into()),
                text: Some("body".into()),
                blob: None,
            },
        ];
        assert_eq!(
            delegation_child_title_seed(&blocks).as_deref(),
            Some("report.pdf, my notes.txt-9f2")
        );

        // Prose still wins outright, attachments and all — and matches what
        // `refresh_auto_title` will later compute, so the row doesn't churn.
        let mut with_prose = blocks.clone();
        with_prose.insert(
            0,
            PromptInputBlock::Text {
                text: "Review these".into(),
            },
        );
        assert_eq!(
            delegation_child_title_seed(&with_prose),
            Some(crate::parsers::title_from_user_text("Review these"))
        );
    }

    #[test]
    fn delegation_child_title_seed_caps_long_task_text() {
        // Mirrors the parser cap (100 chars) so an over-long task doesn't store a
        // runaway title; `title_from_user_text` keeps 100 then appends "...".
        let long = "x".repeat(250);
        let seed = delegation_child_title_seed(&[PromptInputBlock::Text { text: long }]).unwrap();
        assert_eq!(seed.chars().count(), 103);
        assert!(seed.ends_with("..."));
    }

    /// A successful UI send (delegation = None, text present) emits
    /// `UserPromptSent` carrying the message preview, after the link + status
    /// events.
    #[tokio::test]
    async fn send_prompt_linked_emits_user_prompt_sent_on_success() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/ups").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-ups-1";
        let _rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/ups")),
        )
        .await;
        let mut stream = subscribe_conn_stream(&mgr, conn_id).await;

        mgr.send_prompt_linked(
            &db,
            conn_id,
            vec![PromptInputBlock::Text {
                text: "hello world".into(),
            }],
            Some(folder_id),
            None,
            None,
        )
        .await
        .expect("send should succeed with a live receiver");

        let mut found = None;
        for _ in 0..5 {
            let env = recv_first_acp_event(&mut stream).await;
            if let AcpEvent::UserPromptSent { text_preview } = env.payload {
                found = Some(text_preview);
                break;
            }
        }
        assert_eq!(found.as_deref(), Some("hello world"));
    }

    #[tokio::test]
    async fn send_prompt_linked_seeds_first_prompt_title_when_untitled() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/title-seed").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-title-seed";
        let _rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/title-seed")),
        )
        .await;

        mgr.send_prompt_linked(
            &db,
            conn_id,
            vec![PromptInputBlock::Text {
                text: "hello world".into(),
            }],
            Some(folder_id),
            None,
            None,
        )
        .await
        .expect("send");

        let cid = mgr
            .get_state(conn_id)
            .await
            .unwrap()
            .read()
            .await
            .conversation_id
            .expect("row linked");
        let row = conversation_service::get_by_id(&db.conn, cid)
            .await
            .expect("get");
        assert_eq!(row.title.as_deref(), Some("hello world"));
        assert!(
            !row.title_locked,
            "first-prompt seed must stay unlocked so a later ACP title can replace it"
        );
    }

    /// A textless prompt (image-only) succeeds but emits NO `UserPromptSent` —
    /// the notification fires for text messages only.
    #[tokio::test]
    async fn send_prompt_linked_skips_user_prompt_sent_for_textless_prompt() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/ups2").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-ups-2";
        let _rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/ups2")),
        )
        .await;
        let mut stream = subscribe_conn_stream(&mgr, conn_id).await;

        mgr.send_prompt_linked(
            &db,
            conn_id,
            vec![PromptInputBlock::Image {
                data: "deadbeef".into(),
                mime_type: "image/png".into(),
                uri: None,
            }],
            Some(folder_id),
            None,
            None,
        )
        .await
        .expect("send should succeed with a live receiver");

        let mut saw_user_prompt = false;
        for _ in 0..4 {
            match tokio::time::timeout(std::time::Duration::from_millis(100), stream.recv()).await {
                Ok(Ok(env)) => {
                    if matches!(env.payload, AcpEvent::UserPromptSent { .. }) {
                        saw_user_prompt = true;
                    }
                }
                _ => break,
            }
        }
        assert!(
            !saw_user_prompt,
            "a textless (image-only) prompt must not emit UserPromptSent"
        );
    }

    #[tokio::test]
    async fn get_state_returns_arc_for_known_connection() {
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert("c1".to_string(), fake_connection("c1", None));
        }
        let state = mgr.get_state("c1").await.expect("state should be found");
        assert_eq!(state.read().await.connection_id, "c1");
    }

    #[tokio::test]
    async fn get_state_returns_none_for_unknown_connection() {
        let mgr = ConnectionManager::new();
        assert!(mgr.get_state("does-not-exist").await.is_none());
    }

    #[tokio::test]
    async fn find_connection_by_conversation_id_matches_when_bound() {
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert("c1".to_string(), fake_connection("c1", Some(42)));
            map.insert("c2".to_string(), fake_connection("c2", None));
        }
        let found = mgr
            .find_connection_by_conversation_id(42)
            .await
            .expect("should find c1");
        assert_eq!(found, "c1");
        assert!(mgr.find_connection_by_conversation_id(999).await.is_none());
    }

    /// Cowork fork: the sidebar's seed lists bound, live connections with work
    /// out — per conversation, the newest connection's reading (#530).
    #[tokio::test]
    async fn list_background_pending_reports_bound_live_connections_with_work() {
        let mgr = ConnectionManager::new();
        let with_work = |id: &str, conv_id: Option<i32>, outstanding: u32| {
            let conn = fake_connection(id, conv_id);
            if let Ok(mut state) = conn.state.try_write() {
                state.background_outstanding = outstanding;
            }
            conn
        };
        {
            let mut map = mgr.connections.lock().await;
            // #530：同一个对话两条活连接，较新的（c2，编号大）说了算，不看谁的任务多。
            map.insert("c1".to_string(), with_work("c1", Some(42), 3));
            map.insert("c2".to_string(), with_work("c2", Some(42), 1));
            // 较旧的有任务、较新的没有：这个对话不出现在列表里。
            map.insert("c6".to_string(), with_work("c6", Some(45), 2));
            map.insert("c7".to_string(), with_work("c7", Some(45), 0));
            map.insert("c3".to_string(), with_work("c3", Some(43), 0));
            map.insert("c4".to_string(), with_work("c4", None, 2));
            let gone = with_work("c5", Some(44), 2);
            if let Ok(mut state) = gone.state.try_write() {
                state.status = ConnectionStatus::Disconnected;
            }
            map.insert("c5".to_string(), gone);
        }
        let entries = mgr.list_background_pending().await;
        assert_eq!(
            entries
                .iter()
                .map(|e| (e.conversation_id, e.count))
                .collect::<Vec<_>>(),
            vec![(42, 1)]
        );
    }

    /// #707：刷新后没接入的会话也要知道它停在用户身上。提问、权限请求、计划审批各一条，
    /// 同一个对话较新的连接说了算，断开的、没绑对话的、什么都没等的不列。
    #[tokio::test]
    async fn list_awaiting_user_reports_prompts_of_live_connections() {
        use crate::acp::plan_approval::PendingPlanApprovalState;
        use crate::acp::question::PendingQuestionState;
        use crate::acp::session_state::PendingPermissionState;
        use crate::acp::types::AwaitingUserKind;
        let mgr = ConnectionManager::new();
        let question = || PendingQuestionState {
            question_id: "q-1".into(),
            questions: vec![serde_json::from_value(serde_json::json!({
                "id": "q1",
                "question": "喜欢哪种颜色？",
                "header": "颜色",
                "multi_select": false,
                "options": [],
            }))
            .unwrap()],
            created_at: chrono::Utc::now(),
        };
        let permission = || PendingPermissionState {
            request_id: "req-1".into(),
            tool_call_id: "tc-1".into(),
            tool_call: serde_json::json!({ "toolCallId": "tc-1", "title": "ExitPlanMode" }),
            options: vec![],
            created_at: chrono::Utc::now(),
            queued: 0,
        };
        {
            let mut map = mgr.connections.lock().await;
            let c1 = fake_connection("c1", Some(42));
            if let Ok(mut s) = c1.state.try_write() {
                s.external_id = Some("sess-a".into());
                s.pending_question = Some(question());
            }
            map.insert("c1".into(), c1);
            // 权限请求和提问都在：权限请求叠在前面。
            let c2 = fake_connection("c2", Some(43));
            if let Ok(mut s) = c2.state.try_write() {
                s.pending_permission = Some(permission());
                s.pending_question = Some(question());
            }
            map.insert("c2".into(), c2);
            let c3 = fake_connection("c3", Some(44));
            if let Ok(mut s) = c3.state.try_write() {
                s.pending_plan_approval = Some(PendingPlanApprovalState {
                    approval_id: "a-1".into(),
                    tool_call_id: String::new(),
                    plan_markdown: "# plan".into(),
                    created_at: chrono::Utc::now(),
                });
            }
            map.insert("c3".into(), c3);
            // 较旧的连接在等、较新的没有：这个对话不列。
            let old = fake_connection("c4", Some(45));
            if let Ok(mut s) = old.state.try_write() {
                s.pending_question = Some(question());
            }
            map.insert("c4".into(), old);
            map.insert("c5".into(), fake_connection("c5", Some(45)));
            // 断开的、没绑对话的不列。
            let gone = fake_connection("c6", Some(46));
            if let Ok(mut s) = gone.state.try_write() {
                s.pending_question = Some(question());
                s.status = ConnectionStatus::Disconnected;
            }
            map.insert("c6".into(), gone);
            let unbound = fake_connection("c7", None);
            if let Ok(mut s) = unbound.state.try_write() {
                s.pending_question = Some(question());
            }
            map.insert("c7".into(), unbound);
            // 一个问题都没有的提问不出卡片，不算在等。
            let empty = fake_connection("c8", Some(47));
            if let Ok(mut s) = empty.state.try_write() {
                s.pending_question = Some(PendingQuestionState {
                    questions: Vec::new(),
                    ..question()
                });
            }
            map.insert("c8".into(), empty);
        }
        let entries = mgr.list_awaiting_user().await;
        assert_eq!(
            entries
                .iter()
                .map(|e| (e.conversation_id, e.external_id.as_deref(), e.kind))
                .collect::<Vec<_>>(),
            vec![
                (42, Some("sess-a"), AwaitingUserKind::Question),
                (43, None, AwaitingUserKind::Permission),
                (44, None, AwaitingUserKind::Plan),
            ]
        );
        // 权限请求带着工具调用，前端靠它认出计划审批；别的不带。
        assert_eq!(
            entries[1].tool_call.as_ref().and_then(|t| t.get("title")),
            Some(&serde_json::json!("ExitPlanMode"))
        );
        assert!(entries[0].tool_call.is_none());
    }

    /// 调度员（#1730）：一个对话最新那条没断开的连接，断开的、别的对话的不算。
    #[tokio::test]
    async fn read_newest_for_conversation_picks_the_newest_live_connection() {
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert("old".into(), fake_connection("old", Some(42)));
            let newer = fake_connection("newer", Some(42));
            if let Ok(mut s) = newer.state.try_write() {
                s.turn_in_flight = true;
            }
            map.insert("newer".into(), newer);
            // 最新的一条已经断开：不算。
            let gone = fake_connection("gone", Some(42));
            if let Ok(mut s) = gone.state.try_write() {
                s.status = ConnectionStatus::Disconnected;
            }
            map.insert("gone".into(), gone);
            map.insert("other".into(), fake_connection("other", Some(43)));
        }
        let read = mgr
            .read_newest_for_conversation(42, |s| s.turn_in_flight)
            .await;
        assert_eq!(read, Some(("newer".to_string(), true)));
        assert_eq!(mgr.read_newest_for_conversation(44, |_| ()).await, None);
    }

    /// Cowork 加的：列表行上的 `awaiting`。自己在等的带自己的；不在列表里的孙对话在等，
    /// 带到列表里的祖先上（`via_child`）；结束了的对话不带。
    #[tokio::test]
    async fn fill_list_awaiting_marks_rows_and_their_ancestors() {
        use crate::acp::awaiting::AwaitingReason;
        use crate::acp::delegation::spawner::DelegationLink;
        use crate::acp::question::PendingQuestionState;
        use crate::acp::session_state::PendingPermissionState;
        use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-awaiting-fill").await;
        let agent = crate::models::agent::AgentType::ClaudeCode;
        let root = seed_conversation(&db, folder, agent).await;
        let other = seed_conversation(&db, folder, agent).await;
        let done = seed_conversation(&db, folder, agent).await;
        let quiet = seed_conversation(&db, folder, agent).await;
        let delegate = |parent: i32, call: &str| DelegationLink {
            parent_conversation_id: parent,
            parent_tool_use_id: format!("tu-{call}"),
            delegation_call_id: format!("dc-{call}"),
            assistant: None,
        };
        let child = conversation_service::create_with_delegation(
            &db.conn,
            folder,
            agent,
            None,
            None,
            Some(delegate(root, "1")),
        )
        .await
        .unwrap()
        .id;
        let grandchild = conversation_service::create_with_delegation(
            &db.conn,
            folder,
            agent,
            None,
            None,
            Some(delegate(child, "2")),
        )
        .await
        .unwrap()
        .id;
        conversation_service::update_status(&db.conn, done, ConversationStatus::Completed)
            .await
            .unwrap();
        let question = || PendingQuestionState {
            question_id: "q-1".into(),
            questions: vec![serde_json::from_value(serde_json::json!({
                "id": "q1",
                "question": "Which colour?",
                "header": "",
                "multi_select": false,
                "options": [],
            }))
            .unwrap()],
            created_at: chrono::Utc::now(),
        };
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            let c1 = fake_connection("c1", Some(grandchild));
            if let Ok(mut s) = c1.state.try_write() {
                s.pending_question = Some(question());
            }
            map.insert("c1".into(), c1);
            let c2 = fake_connection("c2", Some(other));
            if let Ok(mut s) = c2.state.try_write() {
                s.pending_permission = Some(PendingPermissionState {
                    request_id: "req-1".into(),
                    tool_call_id: "tc-1".into(),
                    tool_call: serde_json::json!({ "toolCallId": "tc-1", "title": "rm" }),
                    options: vec![],
                    created_at: chrono::Utc::now(),
                    queued: 0,
                });
            }
            map.insert("c2".into(), c2);
            let c3 = fake_connection("c3", Some(done));
            if let Ok(mut s) = c3.state.try_write() {
                s.pending_question = Some(question());
            }
            map.insert("c3".into(), c3);
        }
        let mut rows = crate::commands::conversations::list_all_conversations_core(
            &db.conn,
            &EventEmitter::Noop,
            &crate::chat_channel::manager::ChatChannelManager::new(),
            crate::commands::conversations::ListAllConversationsOptions::default(),
        )
        .await
        .expect("list");
        crate::acp::awaiting::fill_list_awaiting(&mgr, &db.conn, &mut rows).await;
        let awaiting = |id: i32| {
            let row = rows.iter().find(|r| r.id == id).expect("row listed");
            row.awaiting.as_ref().map(|a| (a.reason, a.via_child))
        };
        assert_eq!(awaiting(root), Some((AwaitingReason::Question, true)));
        assert_eq!(awaiting(other), Some((AwaitingReason::Permission, false)));
        assert_eq!(awaiting(done), None);
        assert_eq!(awaiting(quiet), None);
        assert!(
            rows.iter().all(|r| r.id != grandchild),
            "children are not listed"
        );
        // 什么都没等时 JSON 里没有这个字段。
        let quiet_row = rows.iter().find(|r| r.id == quiet).unwrap();
        let wire = serde_json::to_value(quiet_row).unwrap();
        assert!(wire.get("awaiting").is_none());
        let root_row = rows.iter().find(|r| r.id == root).unwrap();
        let wire = serde_json::to_value(root_row).unwrap();
        assert_eq!(wire["awaiting"]["reason"], "question");
        assert_eq!(wire["awaiting"]["via_child"], true);
    }

    /// #530 返工：停机恢复名单不跟侧栏的「较新的连接说了算」，任何一条活连接上有后台任务
    /// 的对话都要记（旧连接的任务也会随停机被杀）。
    #[tokio::test]
    async fn conversations_with_background_work_counts_any_live_connection() {
        let mgr = ConnectionManager::new();
        let with_work = |id: &str, conv_id: Option<i32>, outstanding: u32| {
            let conn = fake_connection(id, conv_id);
            if let Ok(mut state) = conn.state.try_write() {
                state.background_outstanding = outstanding;
            }
            conn
        };
        {
            let mut map = mgr.connections.lock().await;
            // 旧连接有任务、新连接空闲：侧栏不显示，但停机名单要有。
            map.insert("c6".to_string(), with_work("c6", Some(45), 2));
            map.insert("c7".to_string(), with_work("c7", Some(45), 0));
            // 两条都有任务：只记一次。
            map.insert("c1".to_string(), with_work("c1", Some(42), 3));
            map.insert("c2".to_string(), with_work("c2", Some(42), 1));
            map.insert("c3".to_string(), with_work("c3", Some(43), 0));
            map.insert("c4".to_string(), with_work("c4", None, 2));
            let gone = with_work("c5", Some(44), 2);
            if let Ok(mut state) = gone.state.try_write() {
                state.status = ConnectionStatus::Disconnected;
            }
            map.insert("c5".to_string(), gone);
        }
        assert_eq!(mgr.conversations_with_background_work().await, vec![42, 45]);
        // 侧栏列表照旧只有较新的连接的读数。
        assert_eq!(
            mgr.list_background_pending()
                .await
                .iter()
                .map(|e| (e.conversation_id, e.count))
                .collect::<Vec<_>>(),
            vec![(42, 1)]
        );
    }

    /// #1681：重启续接名单不收进程已经存疑（「?」）的连接；普通在等后台的照旧收，
    /// 同一个对话还有一条健康的活连接在等后台时也照旧收。
    #[tokio::test]
    async fn live_background_work_skips_connections_already_marked_uncertain() {
        use crate::acp::types::BackgroundUncertainReason;
        let mgr = ConnectionManager::new();
        let with_work = |id: &str, conv_id: i32, uncertain: bool| {
            let conn = fake_connection(id, Some(conv_id));
            if let Ok(mut state) = conn.state.try_write() {
                state.background_outstanding = 1;
                if uncertain {
                    state.process_watch.uncertain = Some(BackgroundUncertainReason::AgentExited);
                }
            }
            conn
        };
        {
            let mut map = mgr.connections.lock().await;
            map.insert("c1".to_string(), with_work("c1", 51, true));
            map.insert("c2".to_string(), with_work("c2", 52, false));
            map.insert("c3".to_string(), with_work("c3", 53, true));
            map.insert("c4".to_string(), with_work("c4", 53, false));
        }
        assert_eq!(
            mgr.conversations_with_live_background_work().await,
            vec![52, 53]
        );
        // 原来的名单（交接用）不变。
        assert_eq!(
            mgr.conversations_with_background_work().await,
            vec![51, 52, 53]
        );
    }

    /// Cowork 完成标准 3：断开、把连接从 manager 删掉以后列表里还有「?」；同一个对话又有
    /// 一条 `count > 0` 的活连接时，列表里是活连接那条。
    #[tokio::test]
    async fn background_pending_list_keeps_an_uncertain_mark_after_the_connection_is_gone() {
        use crate::acp::types::{BackgroundPendingState, BackgroundUncertainReason};
        let mgr = ConnectionManager::new();
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let emitter = EventEmitter::test_web_only(broadcaster.clone());
        let gone = fake_connection("c1", None);
        emit_with_state(
            &gone.state,
            &emitter,
            AcpEvent::ConversationLinked {
                conversation_id: 42,
                folder_id: 1,
                parent_conversation_id: None,
                parent_tool_use_id: None,
            },
        )
        .await;
        emit_with_state(
            &gone.state,
            &emitter,
            AcpEvent::BackgroundActivity {
                session_id: "sid".into(),
                turns: vec![],
                outstanding: 1,
                outstanding_tasks: vec![],
                settled: vec![],
                watermark: 1,
            },
        )
        .await;
        mgr.connections.lock().await.insert("c1".to_string(), gone);
        emit_with_state(
            &mgr.get_state("c1").await.unwrap(),
            &emitter,
            AcpEvent::StatusChanged {
                status: ConnectionStatus::Disconnected,
            },
        )
        .await;
        mgr.connections.lock().await.remove("c1");

        let entries = mgr
            .list_background_pending_with_uncertain(&broadcaster)
            .await;
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].conversation_id, 42);
        assert_eq!(entries[0].count, 0);
        assert_eq!(entries[0].state, BackgroundPendingState::Uncertain);
        assert_eq!(
            entries[0].reason,
            Some(BackgroundUncertainReason::AgentExited)
        );

        // 一条活连接也绑着 42、报着后台活：以它为准。
        let live = fake_connection("c2", Some(42));
        if let Ok(mut state) = live.state.try_write() {
            state.background_outstanding = 2;
        }
        mgr.connections.lock().await.insert("c2".to_string(), live);
        let entries = mgr
            .list_background_pending_with_uncertain(&broadcaster)
            .await;
        assert_eq!(
            entries
                .iter()
                .map(|e| (e.conversation_id, e.count, e.state))
                .collect::<Vec<_>>(),
            vec![(42, 2, BackgroundPendingState::Waiting)]
        );
    }

    /// #441：对话留下了「?」，又有一条没断开的活连接绑着它（`count` 是 0、空闲），或者
    /// resume 着断开前的那个会话 id（还没绑对话）：列表里不再有这个「?」，表里的也删掉。
    /// #1246：活连接要自己跑完过一轮才算，只是连上了的（打开或刷新时自动起的）不算。
    #[tokio::test]
    async fn an_idle_live_connection_drops_the_leftover_uncertain_mark() {
        let mgr = ConnectionManager::new();
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let emitter = EventEmitter::test_web_only(broadcaster.clone());
        for (conn_id, conversation_id, session_id) in [("c1", 42, "sid-42"), ("c2", 43, "sid-43")] {
            let gone = fake_connection(conn_id, None);
            for event in [
                AcpEvent::SessionStarted {
                    session_id: session_id.into(),
                },
                AcpEvent::ConversationLinked {
                    conversation_id,
                    folder_id: 1,
                    parent_conversation_id: None,
                    parent_tool_use_id: None,
                },
                AcpEvent::BackgroundActivity {
                    session_id: session_id.into(),
                    turns: vec![],
                    outstanding: 1,
                    outstanding_tasks: vec![],
                    settled: vec![],
                    watermark: 1,
                },
                AcpEvent::StatusChanged {
                    status: ConnectionStatus::Disconnected,
                },
            ] {
                emit_with_state(&gone.state, &emitter, event).await;
            }
        }
        assert_eq!(
            mgr.list_background_pending_with_uncertain(&broadcaster)
                .await
                .iter()
                .map(|e| e.conversation_id)
                .collect::<Vec<_>>(),
            vec![42, 43]
        );

        // 不发事件直接放进来的活连接：一条绑着 42，一条只 resume 着 43 的会话。
        let bound = fake_connection("c3", Some(42));
        let resumed = fake_connection("c4", None);
        if let Ok(mut state) = resumed.state.try_write() {
            state.external_id = Some("sid-43".into());
        }
        let live_states = [bound.state.clone(), resumed.state.clone()];
        {
            let mut map = mgr.connections.lock().await;
            map.insert("c3".to_string(), bound);
            map.insert("c4".to_string(), resumed);
        }
        assert_eq!(
            mgr.list_background_pending_with_uncertain(&broadcaster)
                .await
                .iter()
                .map(|e| e.conversation_id)
                .collect::<Vec<_>>(),
            vec![42, 43]
        );
        for state in &live_states {
            state.write().await.turns_completed = 1;
        }
        assert!(mgr
            .list_background_pending_with_uncertain(&broadcaster)
            .await
            .is_empty());

        // 表里的也删了：活连接走了也不会再冒出来。
        mgr.connections.lock().await.clear();
        assert!(mgr
            .list_background_pending_with_uncertain(&broadcaster)
            .await
            .is_empty());
    }

    /// #441（返工）：resume 旧会话失败回退成新会话的活连接（会话 id 是新的、还没绑对话，
    /// 启动时要 resume 的是断开前的会话），列表时也认领这个对话留下的「?」。
    #[tokio::test]
    async fn a_live_connection_that_fell_back_from_the_session_drops_the_mark() {
        let mgr = ConnectionManager::new();
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let emitter = EventEmitter::test_web_only(broadcaster.clone());
        let gone = fake_connection("c1", None);
        for event in [
            AcpEvent::SessionStarted {
                session_id: "sid-44".into(),
            },
            AcpEvent::ConversationLinked {
                conversation_id: 44,
                folder_id: 1,
                parent_conversation_id: None,
                parent_tool_use_id: None,
            },
            AcpEvent::BackgroundActivity {
                session_id: "sid-44".into(),
                turns: vec![],
                outstanding: 1,
                outstanding_tasks: vec![],
                settled: vec![],
                watermark: 1,
            },
            AcpEvent::StatusChanged {
                status: ConnectionStatus::Disconnected,
            },
        ] {
            emit_with_state(&gone.state, &emitter, event).await;
        }
        assert_eq!(
            mgr.list_background_pending_with_uncertain(&broadcaster)
                .await
                .len(),
            1
        );

        // 不发事件直接放进来的活连接：会话 id 是回退出来的新的，启动时要 resume 的是 sid-44。
        let fell_back = fake_connection("c2", None);
        if let Ok(mut state) = fell_back.state.try_write() {
            state.external_id = Some("sid-fresh".into());
            state.resumed_from_external_id = Some("sid-44".into());
            // #1246：跑完过一轮才认领。
            state.turns_completed = 1;
        }
        mgr.connections
            .lock()
            .await
            .insert("c2".to_string(), fell_back);
        assert!(mgr
            .list_background_pending_with_uncertain(&broadcaster)
            .await
            .is_empty());
    }

    /// 给轮询注入的假进程表：按 pid 给死活，记下被读了几次；`during` 在每次读的时候跑
    /// （模拟采样期间连接上又来了事件、pid 变了）。
    struct CountingReader {
        probes: std::collections::BTreeMap<u32, crate::acp::process_watch::ProcessProbe>,
        /// 任何 pid 的直接子进程都给这个。
        children: Vec<u32>,
        /// 按 pid 给命令行，没有的读不到。
        cmdlines: std::collections::BTreeMap<u32, Vec<String>>,
        calls: std::sync::atomic::AtomicUsize,
        during: Box<dyn Fn() + Send + Sync>,
    }

    impl CountingReader {
        fn new(
            probes: &[(u32, crate::acp::process_watch::ProcessProbe)],
            during: impl Fn() + Send + Sync + 'static,
        ) -> Arc<Self> {
            Self::with_children(probes, &[], during)
        }

        /// 直接子进程都是真正的 Claude 进程（命令行带 `stream-json`）。
        fn with_children(
            probes: &[(u32, crate::acp::process_watch::ProcessProbe)],
            children: &[u32],
            during: impl Fn() + Send + Sync + 'static,
        ) -> Arc<Self> {
            let claude = [
                "claude",
                "--output-format",
                "stream-json",
                "--input-format",
                "stream-json",
            ];
            let cmdlines: Vec<(u32, &[&str])> =
                children.iter().map(|pid| (*pid, &claude[..])).collect();
            Self::with_cmdlines(probes, children, &cmdlines, during)
        }

        /// 直接子进程和它们各自的命令行（不在 `cmdlines` 里的读不到）。
        fn with_cmdlines(
            probes: &[(u32, crate::acp::process_watch::ProcessProbe)],
            children: &[u32],
            cmdlines: &[(u32, &[&str])],
            during: impl Fn() + Send + Sync + 'static,
        ) -> Arc<Self> {
            Arc::new(Self {
                probes: probes.iter().copied().collect(),
                children: children.to_vec(),
                cmdlines: cmdlines
                    .iter()
                    .map(|(pid, argv)| (*pid, argv.iter().map(|a| a.to_string()).collect()))
                    .collect(),
                calls: std::sync::atomic::AtomicUsize::new(0),
                during: Box::new(during),
            })
        }

        fn calls(&self) -> usize {
            self.calls.load(std::sync::atomic::Ordering::SeqCst)
        }
    }

    impl crate::acp::process_watch::ProcReader for CountingReader {
        fn probe(&self, pid: u32) -> crate::acp::process_watch::ProcessProbe {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            (self.during)();
            self.probes
                .get(&pid)
                .copied()
                .unwrap_or(crate::acp::process_watch::ProcessProbe::Gone)
        }
        fn descendants(&self, _pid: u32) -> Option<Vec<u32>> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Some(vec![])
        }
        fn children(&self, _pid: u32) -> Option<Vec<u32>> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Some(self.children.clone())
        }
        fn cmdline(&self, pid: u32) -> Option<Vec<String>> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.cmdlines.get(&pid).cloned()
        }
        fn writers_of(
            &self,
            _pids: &[u32],
            _path: &std::path::Path,
        ) -> Option<Vec<crate::acp::process_watch::ProcessIdentity>> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Some(vec![])
        }
    }

    /// 一条绑着对话 42、在跑（`Prompting`）、pid 是 `pid` 的连接，事件发到 `broadcaster`。
    fn watched_connection(
        id: &str,
        pid: u32,
        broadcaster: &Arc<WebEventBroadcaster>,
    ) -> AgentConnection {
        let mut conn = fake_connection(id, Some(42));
        conn.emitter = EventEmitter::test_web_only(broadcaster.clone());
        conn.child_pid
            .store(pid, std::sync::atomic::Ordering::SeqCst);
        if let Ok(mut state) = conn.state.try_write() {
            state.status = ConnectionStatus::Prompting;
        }
        conn
    }

    fn background_broadcasts(rx: &mut broadcast::Receiver<WebEvent>) -> Vec<serde_json::Value> {
        let mut out = Vec::new();
        while let Ok(evt) = rx.try_recv() {
            if evt.channel == crate::web::event_bridge::BACKGROUND_PENDING_EVENT {
                out.push((*evt.payload).clone());
            }
        }
        out
    }

    fn silence() -> chrono::Duration {
        chrono::Duration::seconds(1800)
    }

    /// 完成标准 13：稳定的一次采样发现智能体不在了，广播 `agent_exited` 的「?」，列表里也有；
    /// 空闲的连接从头到尾一个文件都没读。
    #[tokio::test]
    async fn process_watch_reports_an_exited_agent_and_skips_idle_connections() {
        use crate::acp::process_watch::ProcessProbe;
        let mgr = ConnectionManager::new();
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let watched = watched_connection("c1", 4242, &broadcaster);
        // 空闲的连接：pid 非 0，但不在跑也不在等后台（不是 Claude：空闲的 Claude 连接要看
        // Claude 进程，见下面 #1554 / #1643 的用例）。
        let mut idle = watched_connection("c2", 4343, &broadcaster);
        idle.agent_type = crate::models::agent::AgentType::Codex;
        if let Ok(mut state) = idle.state.try_write() {
            state.status = ConnectionStatus::Connected;
            state.conversation_id = Some(43);
        }
        {
            let mut map = mgr.connections.lock().await;
            map.insert("c1".into(), watched);
            map.insert("c2".into(), idle);
        }
        let reader = CountingReader::new(&[(4343, ProcessProbe::Alive { start: 1 })], || {});
        mgr.refresh_process_watch_with(reader.clone(), chrono::Utc::now(), silence())
            .await;

        let sent = background_broadcasts(&mut rx);
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert_eq!(sent[0]["conversation_id"], 42);
        assert_eq!(sent[0]["state"], "uncertain");
        assert_eq!(sent[0]["reason"], "agent_exited");
        assert_eq!(sent[0]["count"], 0);
        // 只读了 c1 的一次 stat。
        assert_eq!(reader.calls(), 1);

        let listed = mgr
            .list_background_pending_with_uncertain(&broadcaster)
            .await;
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].conversation_id, 42);
        assert_eq!(
            listed[0].reason,
            Some(crate::acp::types::BackgroundUncertainReason::AgentExited)
        );

        // 同样的结论再来一次：不重发。
        mgr.refresh_process_watch_with(reader.clone(), chrono::Utc::now(), silence())
            .await;
        assert!(background_broadcasts(&mut rx).is_empty());
    }

    /// 一条绑着对话 `conv`、一轮已经结束（`Connected`）、还在等 1 个后台任务、转接进程
    /// pid 是 `pid` 的连接。
    fn waiting_connection(
        id: &str,
        conv: i32,
        agent_type: crate::models::agent::AgentType,
        pid: u32,
        broadcaster: &Arc<WebEventBroadcaster>,
    ) -> AgentConnection {
        let mut conn = watched_connection(id, pid, broadcaster);
        conn.agent_type = agent_type;
        if let Ok(mut state) = conn.state.try_write() {
            state.status = ConnectionStatus::Connected;
            state.conversation_id = Some(conv);
            state.background_outstanding = 1;
        }
        conn
    }

    /// #529 完成标准 4、3：两轮之间在等后台的 Claude 连接，第一轮看见转接进程下面的
    /// Claude 进程，第二轮它没了：广播「?」、原因是智能体进程已经退出，列表里也是「?」。
    /// 别的智能体（Codex）同样的进程表：子进程一个都不读，也不标。
    #[tokio::test]
    async fn process_watch_reports_a_vanished_claude_child_between_turns() {
        use crate::acp::process_watch::ProcessProbe;
        use crate::models::agent::AgentType;
        let mgr = ConnectionManager::new();
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "claude".into(),
                waiting_connection("claude", 42, AgentType::ClaudeCode, 4242, &broadcaster),
            );
            map.insert(
                "codex".into(),
                waiting_connection("codex", 43, AgentType::Codex, 4343, &broadcaster),
            );
        }

        // 第一轮：两个转接进程都活着，下面各有一个子进程。
        let first = CountingReader::with_children(
            &[
                (4242, ProcessProbe::Alive { start: 1 }),
                (4343, ProcessProbe::Alive { start: 2 }),
                (5000, ProcessProbe::Alive { start: 50 }),
            ],
            &[5000],
            || {},
        );
        mgr.refresh_process_watch_with(first.clone(), chrono::Utc::now(), silence())
            .await;
        assert!(background_broadcasts(&mut rx).is_empty());
        let claude = mgr.get_state("claude").await.unwrap();
        assert_eq!(
            claude.read().await.process_watch.claude_child,
            Some(crate::acp::process_watch::ProcessIdentity {
                pid: 5000,
                start: 50
            })
        );
        let codex = mgr.get_state("codex").await.unwrap();
        assert_eq!(codex.read().await.process_watch.claude_child, None);
        // 两条连接各读一次 stat，Claude 那条再读一层子进程、子进程的 stat 和命令行。
        assert_eq!(first.calls(), 5);

        // 第二轮：子进程没了，转接进程还活着。
        let second = CountingReader::with_children(
            &[
                (4242, ProcessProbe::Alive { start: 1 }),
                (4343, ProcessProbe::Alive { start: 2 }),
            ],
            &[],
            || {},
        );
        mgr.refresh_process_watch_with(second.clone(), chrono::Utc::now(), silence())
            .await;
        let sent = background_broadcasts(&mut rx);
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert_eq!(sent[0]["conversation_id"], 42);
        assert_eq!(sent[0]["state"], "uncertain");
        assert_eq!(sent[0]["reason"], "agent_exited");
        assert_eq!(codex.read().await.process_watch.uncertain, None);

        let listed = mgr
            .list_background_pending_with_uncertain(&broadcaster)
            .await;
        let row = listed.iter().find(|e| e.conversation_id == 42).unwrap();
        assert_eq!(
            row.state,
            crate::acp::types::BackgroundPendingState::Uncertain
        );
        assert_eq!(
            row.reason,
            Some(crate::acp::types::BackgroundUncertainReason::AgentExited)
        );
        let other = listed.iter().find(|e| e.conversation_id == 43).unwrap();
        assert_eq!(
            other.state,
            crate::acp::types::BackgroundPendingState::Waiting
        );
    }

    /// #529 已定的决定 2：Claude 连接在跑、还没有后台任务时就记下 Claude 进程；它在这一轮
    /// 里没了，这一轮结束才出现后台任务，下一次轮询照样标「?」。
    #[tokio::test]
    async fn process_watch_remembers_the_claude_child_while_running() {
        use crate::acp::process_watch::ProcessProbe;
        use crate::models::agent::AgentType;
        let mgr = ConnectionManager::new();
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let mut conn = watched_connection("claude", 4242, &broadcaster);
        conn.agent_type = AgentType::ClaudeCode;
        let state = Arc::clone(&conn.state);
        mgr.connections.lock().await.insert("claude".into(), conn);

        // 在跑、没有后台任务：记下子进程 5000。
        let first = CountingReader::with_children(
            &[
                (4242, ProcessProbe::Alive { start: 1 }),
                (5000, ProcessProbe::Alive { start: 50 }),
            ],
            &[5000],
            || {},
        );
        mgr.refresh_process_watch_with(first, chrono::Utc::now(), silence())
            .await;
        assert!(background_broadcasts(&mut rx).is_empty());
        assert_eq!(
            state.read().await.process_watch.claude_child,
            Some(crate::acp::process_watch::ProcessIdentity {
                pid: 5000,
                start: 50
            })
        );

        // 子进程没了，这一轮结束才出现后台任务。
        {
            let mut s = state.write().await;
            s.status = ConnectionStatus::Connected;
            s.background_outstanding = 1;
        }
        let second =
            CountingReader::with_children(&[(4242, ProcessProbe::Alive { start: 1 })], &[], || {});
        mgr.refresh_process_watch_with(second, chrono::Utc::now(), silence())
            .await;
        let sent = background_broadcasts(&mut rx);
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert_eq!(sent[0]["conversation_id"], 42);
        assert_eq!(sent[0]["state"], "uncertain");
        assert_eq!(sent[0]["reason"], "agent_exited");
    }

    /// #1452：在等后台的 Claude 连接，Claude 进程被杀以后适配器把后台任务报成结束，
    /// 计数先归零、连接还活着。下一次轮询照样按记下的 Claude 进程判「?」（智能体进程已经
    /// 退出），之后再轮询也不因为计数是 0 把「?」清掉。
    #[tokio::test]
    async fn process_watch_reports_a_vanished_claude_child_after_the_count_dropped() {
        use crate::acp::process_watch::ProcessProbe;
        use crate::models::agent::AgentType;
        let mgr = ConnectionManager::new();
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let conn = waiting_connection("claude", 42, AgentType::ClaudeCode, 4242, &broadcaster);
        let state = Arc::clone(&conn.state);
        mgr.connections.lock().await.insert("claude".into(), conn);

        // 在等后台：记下 Claude 进程 5000。
        let first = CountingReader::with_children(
            &[
                (4242, ProcessProbe::Alive { start: 1 }),
                (5000, ProcessProbe::Alive { start: 50 }),
            ],
            &[5000],
            || {},
        );
        mgr.refresh_process_watch_with(first, chrono::Utc::now(), silence())
            .await;
        assert!(background_broadcasts(&mut rx).is_empty());

        // Claude 进程被杀，后台任务跟着被报成结束：计数归零，转接进程还活着。
        state.write().await.background_outstanding = 0;
        let gone =
            CountingReader::with_children(&[(4242, ProcessProbe::Alive { start: 1 })], &[], || {});
        mgr.refresh_process_watch_with(gone.clone(), chrono::Utc::now(), silence())
            .await;
        let sent = background_broadcasts(&mut rx);
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert_eq!(sent[0]["conversation_id"], 42);
        assert_eq!(sent[0]["state"], "uncertain");
        assert_eq!(sent[0]["reason"], "agent_exited");

        // 再轮询两次：「?」留着，不重发。#1452 复测：这时已经不在等后台，走的是空闲 Claude
        // 连接那条路，判出「智能体进程已经退出」的连接不能被当成空闲时进程没了交出去停掉
        // （停掉一断开，「?」就被清掉，侧栏变回「已完成」、心形变回未连接）。
        for _ in 0..2 {
            let ended = mgr
                .refresh_process_watch_with(gone.clone(), chrono::Utc::now(), silence())
                .await;
            assert!(ended.is_empty(), "{ended:?}");
            assert!(background_broadcasts(&mut rx).is_empty());
        }
        assert_eq!(
            state.read().await.process_watch.uncertain,
            Some(crate::acp::types::BackgroundUncertainReason::AgentExited)
        );
        let listed = mgr
            .list_background_pending_with_uncertain(&broadcaster)
            .await;
        assert_eq!(listed.len(), 1, "{listed:?}");
        assert_eq!(
            listed[0].reason,
            Some(crate::acp::types::BackgroundUncertainReason::AgentExited)
        );
    }

    /// #1452：一轮正常跑完、没有后台任务的 Claude 连接，空闲以后 Claude 进程不在了不标「?」
    /// （只有刚从等后台变成不等的那一次才看）。#1554：但要把这条连接交出去停掉；
    /// Claude 进程还在时不停，别的智能体空闲时一个文件都不读。
    #[tokio::test]
    async fn process_watch_ends_an_idle_claude_connection_whose_claude_child_vanished() {
        use crate::acp::process_watch::ProcessProbe;
        use crate::models::agent::AgentType;
        let mgr = ConnectionManager::new();
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let mut conn = watched_connection("claude", 4242, &broadcaster);
        conn.agent_type = AgentType::ClaudeCode;
        let state = Arc::clone(&conn.state);
        mgr.connections.lock().await.insert("claude".into(), conn);
        let mut codex = watched_connection("codex", 4343, &broadcaster);
        codex.agent_type = AgentType::Codex;
        let codex_state = Arc::clone(&codex.state);
        mgr.connections.lock().await.insert("codex".into(), codex);

        let first = CountingReader::with_children(
            &[
                (4242, ProcessProbe::Alive { start: 1 }),
                (4343, ProcessProbe::Alive { start: 2 }),
                (5000, ProcessProbe::Alive { start: 50 }),
            ],
            &[5000],
            || {},
        );
        let ended = mgr
            .refresh_process_watch_with(first.clone(), chrono::Utc::now(), silence())
            .await;
        assert!(ended.is_empty(), "{ended:?}");
        state.write().await.status = ConnectionStatus::Connected;
        codex_state.write().await.status = ConnectionStatus::Connected;

        // 空闲、Claude 进程还在：只读转接进程和 Claude 进程各一次 stat，Codex 一个不读。
        let still = CountingReader::with_children(
            &[
                (4242, ProcessProbe::Alive { start: 1 }),
                (4343, ProcessProbe::Alive { start: 2 }),
                (5000, ProcessProbe::Alive { start: 50 }),
            ],
            &[5000],
            || {},
        );
        let ended = mgr
            .refresh_process_watch_with(still.clone(), chrono::Utc::now(), silence())
            .await;
        assert!(ended.is_empty(), "{ended:?}");
        assert_eq!(still.calls(), 2);
        assert_eq!(
            state.read().await.process_watch.claude_child,
            Some(crate::acp::process_watch::ProcessIdentity {
                pid: 5000,
                start: 50
            })
        );

        // Claude 进程被杀、转接进程还活着：不标「?」，把这条连接交出去停掉。
        let gone =
            CountingReader::with_children(&[(4242, ProcessProbe::Alive { start: 1 })], &[], || {});
        let ended = mgr
            .refresh_process_watch_with(gone, chrono::Utc::now(), silence())
            .await;
        assert_eq!(ended, vec![("claude".to_string(), 4242)]);
        assert!(background_broadcasts(&mut rx).is_empty());
        assert_eq!(state.read().await.process_watch.uncertain, None);
    }

    /// #1643：一轮很快就回完，巡检从没在它在跑的时候看过（没记下 Claude 进程）：空闲时第一次
    /// 巡检把 Claude 进程补记下来、不停连接；之后它被杀（转接进程还活着），把连接交出去停掉，不标「?」。
    #[tokio::test]
    async fn process_watch_records_the_claude_child_of_a_connection_first_seen_idle() {
        use crate::acp::process_watch::ProcessProbe;
        use crate::models::agent::AgentType;
        let mgr = ConnectionManager::new();
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let mut conn = watched_connection("claude", 4242, &broadcaster);
        conn.agent_type = AgentType::ClaudeCode;
        let state = Arc::clone(&conn.state);
        state.write().await.status = ConnectionStatus::Connected;
        mgr.connections.lock().await.insert("claude".into(), conn);
        assert_eq!(state.read().await.process_watch.seen_pid, 0);

        let first = CountingReader::with_children(
            &[
                (4242, ProcessProbe::Alive { start: 1 }),
                (5000, ProcessProbe::Alive { start: 50 }),
            ],
            &[5000],
            || {},
        );
        let ended = mgr
            .refresh_process_watch_with(first, chrono::Utc::now(), silence())
            .await;
        assert!(ended.is_empty(), "{ended:?}");
        {
            let s = state.read().await;
            assert_eq!(s.process_watch.seen_pid, 4242);
            assert_eq!(
                s.process_watch.claude_child,
                Some(crate::acp::process_watch::ProcessIdentity {
                    pid: 5000,
                    start: 50
                })
            );
        }

        let gone =
            CountingReader::with_children(&[(4242, ProcessProbe::Alive { start: 1 })], &[], || {});
        let ended = mgr
            .refresh_process_watch_with(gone, chrono::Utc::now(), silence())
            .await;
        assert_eq!(ended, vec![("claude".to_string(), 4242)]);
        assert!(background_broadcasts(&mut rx).is_empty());
        assert_eq!(state.read().await.process_watch.uncertain, None);
    }

    /// #1979：连接刚建好时，转接进程下面第一个子进程是适配器在 `initialize` 里起的、短命的
    /// `claude auth status --json`，真正的 Claude 进程（`stream-json` 那个）还没起。不能把它记成
    /// Claude 进程：下一次巡检它已经退出，不能因此把好好的连接停掉；那时出现的 Claude 进程才记下。
    #[tokio::test]
    async fn process_watch_does_not_take_the_auth_probe_for_the_claude_child() {
        use crate::acp::process_watch::{ProcessIdentity, ProcessProbe};
        use crate::models::agent::AgentType;
        let mgr = ConnectionManager::new();
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut conn = watched_connection("claude", 4242, &broadcaster);
        conn.agent_type = AgentType::ClaudeCode;
        let state = Arc::clone(&conn.state);
        state.write().await.status = ConnectionStatus::Connected;
        mgr.connections.lock().await.insert("claude".into(), conn);

        let auth_probe: &[&str] = &["claude", "auth", "status", "--json"];
        let claude: &[&str] = &[
            "claude",
            "--output-format",
            "stream-json",
            "--input-format",
            "stream-json",
        ];

        // 第一次巡检：只有登录检查进程。不记。
        let first = CountingReader::with_cmdlines(
            &[
                (4242, ProcessProbe::Alive { start: 1 }),
                (5000, ProcessProbe::Alive { start: 50 }),
            ],
            &[5000],
            &[(5000, auth_probe)],
            || {},
        );
        let ended = mgr
            .refresh_process_watch_with(first, chrono::Utc::now(), silence())
            .await;
        assert!(ended.is_empty(), "{ended:?}");
        assert_eq!(state.read().await.process_watch.claude_child, None);

        // 第二次巡检：登录检查进程退出了，Claude 进程起来了。连接照常，记下 Claude 进程。
        let second = CountingReader::with_cmdlines(
            &[
                (4242, ProcessProbe::Alive { start: 1 }),
                (5001, ProcessProbe::Alive { start: 51 }),
            ],
            &[5000, 5001],
            &[(5001, claude)],
            || {},
        );
        let ended = mgr
            .refresh_process_watch_with(second, chrono::Utc::now(), silence())
            .await;
        assert!(ended.is_empty(), "{ended:?}");
        assert_eq!(
            state.read().await.process_watch.claude_child,
            Some(ProcessIdentity {
                pid: 5001,
                start: 51
            })
        );
    }

    /// 完成标准 13：采样期间 `event_seq` 加 1 或 pid 变了，这次观察整个丢掉。
    #[tokio::test]
    async fn process_watch_drops_a_sample_that_raced_an_event_or_a_new_pid() {
        use crate::acp::process_watch::ProcessProbe;
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();

        // 采样期间来了一个事件。
        let mgr = ConnectionManager::new();
        let conn = watched_connection("c1", 4242, &broadcaster);
        let state = Arc::clone(&conn.state);
        mgr.connections.lock().await.insert("c1".into(), conn);
        let reader = CountingReader::new(&[], move || {
            state.blocking_write().event_seq += 1;
        });
        mgr.refresh_process_watch_with(reader.clone(), chrono::Utc::now(), silence())
            .await;
        assert_eq!(reader.calls(), 1);
        assert!(background_broadcasts(&mut rx).is_empty());
        let s = mgr.get_state("c1").await.unwrap();
        assert_eq!(
            s.read().await.process_watch,
            crate::acp::process_watch::ProcessWatch::default()
        );

        // 采样期间 pid 变了（刚启动的智能体换了进程）。
        let mgr = ConnectionManager::new();
        let conn = watched_connection("c1", 4242, &broadcaster);
        let cell = Arc::clone(&conn.child_pid);
        mgr.connections.lock().await.insert("c1".into(), conn);
        let reader = CountingReader::new(&[(4242, ProcessProbe::Gone)], move || {
            cell.store(5151, std::sync::atomic::Ordering::SeqCst);
        });
        mgr.refresh_process_watch_with(reader.clone(), chrono::Utc::now(), silence())
            .await;
        assert_eq!(reader.calls(), 1);
        assert!(background_broadcasts(&mut rx).is_empty());
        let s = mgr.get_state("c1").await.unwrap();
        assert_eq!(
            s.read().await.process_watch,
            crate::acp::process_watch::ProcessWatch::default()
        );
    }

    #[tokio::test]
    async fn send_prompt_linked_creates_conversation_on_first_call_only() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/test").await;

        let mgr = ConnectionManager::new();
        let conn_id = "c1";
        {
            let mut map = mgr.connections.lock().await;
            // Note: cmd_tx receiver is dropped, so send_prompt's mpsc.send will fail
            // with ProcessExited. That's fine — we only verify the linkage side
            // effect, not the actual prompt forwarding.
            map.insert(conn_id.into(), fake_connection(conn_id, None));
        }

        // First call: creates conversation row, sets state.conversation_id.
        // The mpsc send error after linking is expected and ignored here.
        let _ = mgr
            .send_prompt_linked(&db, conn_id, one_text_block(), Some(folder_id), None, None)
            .await;
        let snap = mgr
            .get_state(conn_id)
            .await
            .unwrap()
            .read()
            .await
            .to_snapshot();
        assert!(
            snap.conversation_id.is_some(),
            "conversation_id should be set"
        );
        assert_eq!(snap.folder_id, Some(folder_id));
        let first_id = snap.conversation_id.unwrap();

        // Second call: ignores folder_id, does NOT create another row.
        let _ = mgr
            .send_prompt_linked(&db, conn_id, one_text_block(), Some(folder_id), None, None)
            .await;
        let snap2 = mgr
            .get_state(conn_id)
            .await
            .unwrap()
            .read()
            .await
            .to_snapshot();
        assert_eq!(snap2.conversation_id, Some(first_id));
    }

    #[tokio::test]
    async fn send_prompt_linked_errors_when_no_folder_id() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let conn_id = "c1";
        {
            let mut map = mgr.connections.lock().await;
            map.insert(conn_id.into(), fake_connection(conn_id, None));
        }
        let result = mgr
            .send_prompt_linked(&db, conn_id, one_text_block(), None, None, None)
            .await;
        assert!(
            result.is_err(),
            "should error when folder_id is not provided for a new conversation row"
        );
        let err_str = result.unwrap_err().to_string();
        assert!(
            err_str.contains("folder_id"),
            "error should mention missing folder_id, got: {err_str}"
        );
    }

    /// Count of `conversation` rows (ignoring soft-delete) — used by the
    /// caller-supplied conversation_id tests to assert no new row was created.
    async fn count_conversation_rows(db: &crate::db::AppDatabase) -> usize {
        use crate::db::entities::conversation;
        use sea_orm::EntityTrait;
        conversation::Entity::find()
            .all(&db.conn)
            .await
            .unwrap()
            .len()
    }

    #[tokio::test]
    async fn send_prompt_linked_uses_caller_conversation_id_when_provided() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/caller-id").await;
        // Pre-create a conversation row the caller will reference.
        let pre_existing =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();

        let mgr = ConnectionManager::new();
        let (broadcaster, _rx) = make_test_broadcaster();
        let conn_id = "conn-caller-id";
        insert_fake_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/caller-id")),
            EventEmitter::test_web_only(broadcaster.clone()),
        )
        .await;
        let mut rx = subscribe_conn_stream(&mgr, conn_id).await;

        // Count rows before
        let before = count_conversation_rows(&db).await;

        // Send with caller-supplied conversation_id + folder_id.
        let _ = mgr
            .send_prompt_linked(
                &db,
                conn_id,
                one_text_block(),
                Some(folder_id),
                Some(pre_existing.id),
                None,
            )
            .await;

        // No new conversation row was created.
        let after = count_conversation_rows(&db).await;
        assert_eq!(after, before, "no new row should be created");

        // State now has the caller-supplied conversation_id.
        let state = mgr.get_state(conn_id).await.unwrap();
        assert_eq!(state.read().await.conversation_id, Some(pre_existing.id));

        // ConversationLinked event was emitted with the caller's id.
        let env = recv_first_acp_event(&mut rx).await;
        match env.payload {
            AcpEvent::ConversationLinked {
                conversation_id,
                folder_id: emitted_folder,
                ..
            } => {
                assert_eq!(conversation_id, pre_existing.id);
                assert_eq!(emitted_folder, folder_id);
            }
            other => panic!("expected ConversationLinked, got {other:?}"),
        }
    }

    /// Drain the global broadcaster and report whether a `conversation://changed`
    /// upsert for `id` carrying `external_id` was emitted.
    fn drain_has_upsert_with_external_id(
        rx: &mut broadcast::Receiver<WebEvent>,
        id: i32,
        external_id: &str,
    ) -> bool {
        while let Ok(evt) = rx.try_recv() {
            if evt.channel != crate::web::event_bridge::CONVERSATION_CHANGED_EVENT {
                continue;
            }
            let p = &*evt.payload;
            if p["kind"] == "upsert"
                && p["summary"]["id"] == id
                && p["summary"]["external_id"] == external_id
            {
                return true;
            }
        }
        false
    }

    #[tokio::test]
    async fn send_prompt_linked_session_started_before_link_broadcasts_external_id_branch_b() {
        // SessionStarted-before-link: external_id is already on the live state
        // but no conversation_id yet, so the lifecycle subscriber skipped its
        // broadcast. The synchronous external_id persist inside
        // send_prompt_linked (backend-create Branch B) must itself emit a
        // corrective `conversation://changed` upsert so other clients converge.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/sess-pre-b").await;
        let mgr = ConnectionManager::new();
        let (broadcaster, mut rx) = make_test_broadcaster();
        let conn_id = "conn-sess-pre-b";
        insert_fake_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/sess-pre-b")),
            EventEmitter::test_web_only(broadcaster.clone()),
        )
        .await;
        {
            let state = mgr.get_state(conn_id).await.unwrap();
            state.write().await.external_id = Some("ext-pre".to_string());
        }

        // cmd_tx receiver is dropped → the prompt send fails after linking, but
        // the link + external_id persist + broadcast already happened.
        let _ = mgr
            .send_prompt_linked(&db, conn_id, one_text_block(), Some(folder_id), None, None)
            .await;

        let cid = mgr
            .get_state(conn_id)
            .await
            .unwrap()
            .read()
            .await
            .conversation_id
            .expect("conversation should be linked");
        let row = conversation_service::get_by_id(&db.conn, cid)
            .await
            .unwrap();
        assert_eq!(row.external_id.as_deref(), Some("ext-pre"));
        assert!(
            drain_has_upsert_with_external_id(&mut rx, cid, "ext-pre"),
            "Branch B must broadcast a conversation://changed upsert carrying external_id"
        );
    }

    #[tokio::test]
    async fn send_prompt_linked_session_started_before_link_broadcasts_external_id_branch_a() {
        // Same precondition, caller-supplied conversation_id (adopt Branch A).
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/sess-pre-a").await;
        let pre =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        let mgr = ConnectionManager::new();
        let (broadcaster, mut rx) = make_test_broadcaster();
        let conn_id = "conn-sess-pre-a";
        insert_fake_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/sess-pre-a")),
            EventEmitter::test_web_only(broadcaster.clone()),
        )
        .await;
        {
            let state = mgr.get_state(conn_id).await.unwrap();
            state.write().await.external_id = Some("ext-pre-a".to_string());
        }

        let _ = mgr
            .send_prompt_linked(
                &db,
                conn_id,
                one_text_block(),
                Some(folder_id),
                Some(pre.id),
                None,
            )
            .await;

        let row = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(row.external_id.as_deref(), Some("ext-pre-a"));
        assert!(
            drain_has_upsert_with_external_id(&mut rx, pre.id, "ext-pre-a"),
            "Branch A must broadcast a conversation://changed upsert carrying external_id"
        );
    }

    #[tokio::test]
    async fn send_prompt_linked_rejects_conversation_id_without_folder_id() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let (broadcaster, _rx) = make_test_broadcaster();
        let conn_id = "conn-bad-args";
        insert_fake_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/x")),
            EventEmitter::test_web_only(broadcaster),
        )
        .await;

        let err = mgr
            .send_prompt_linked(&db, conn_id, one_text_block(), None, Some(42), None)
            .await
            .expect_err("should reject conversation_id without folder_id");
        assert!(matches!(err, AcpError::Protocol(_)));
    }

    #[tokio::test]
    async fn send_prompt_linked_caller_id_is_noop_when_already_linked() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/already").await;
        let pre =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();

        let mgr = ConnectionManager::new();
        let (broadcaster, _rx) = make_test_broadcaster();
        let conn_id = "conn-already";
        insert_fake_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/already")),
            EventEmitter::test_web_only(broadcaster.clone()),
        )
        .await;
        // Pre-link the connection state.
        {
            let state = mgr.get_state(conn_id).await.unwrap();
            state.write().await.conversation_id = Some(pre.id);
        }
        let mut rx = subscribe_conn_stream(&mgr, conn_id).await;

        let before = count_conversation_rows(&db).await;
        let _ = mgr
            .send_prompt_linked(
                &db,
                conn_id,
                one_text_block(),
                Some(folder_id),
                Some(pre.id),
                None,
            )
            .await;
        let after = count_conversation_rows(&db).await;
        assert_eq!(after, before);

        // No ConversationLinked event was emitted (already linked). The
        // centralized status transition fires InProgress; then because the
        // dropped cmd_tx receiver makes `send_prompt_inner` return
        // ProcessExited, the rollback path fires Cancelled. Two events,
        // strictly ordered.
        let env_in_progress = recv_first_acp_event(&mut rx).await;
        match env_in_progress.payload {
            AcpEvent::ConversationStatusChanged {
                conversation_id,
                status,
            } => {
                assert_eq!(conversation_id, pre.id);
                assert_eq!(status, ConversationStatus::InProgress);
            }
            other => {
                panic!("first event must be ConversationStatusChanged(InProgress), got {other:?}")
            }
        }
        let env_cancelled = recv_first_acp_event(&mut rx).await;
        match env_cancelled.payload {
            AcpEvent::ConversationStatusChanged {
                conversation_id,
                status,
            } => {
                assert_eq!(conversation_id, pre.id);
                assert_eq!(status, ConversationStatus::Cancelled);
            }
            other => panic!(
                "second event must be ConversationStatusChanged(Cancelled) after send failure, got {other:?}"
            ),
        }
    }

    // ---------- Phase: status centralization ----------

    #[tokio::test]
    async fn send_prompt_linked_writes_in_progress_and_emits_event() {
        use crate::db::entities::conversation;
        use crate::db::test_helpers;
        use sea_orm::EntityTrait;

        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/status").await;

        let mgr = ConnectionManager::new();
        let (broadcaster, _rx) = make_test_broadcaster();
        let conn_id = "conn-status-1";
        insert_fake_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/status")),
            EventEmitter::test_web_only(broadcaster.clone()),
        )
        .await;
        let mut rx = subscribe_conn_stream(&mgr, conn_id).await;

        // First call: backend creates the conversation row and links it.
        // The cmd_tx receiver in `insert_fake_connection` has been dropped,
        // so `send_prompt_inner` returns ProcessExited — exercising the new
        // Cancelled-rollback path. We expect THREE events in order:
        //   1. ConversationLinked
        //   2. ConversationStatusChanged(InProgress)  [pre-send write]
        //   3. ConversationStatusChanged(Cancelled)   [rollback after send failure]
        let _ = mgr
            .send_prompt_linked(&db, conn_id, one_text_block(), Some(folder_id), None, None)
            .await;

        let env1 = recv_first_acp_event(&mut rx).await;
        let conv_id = match env1.payload {
            AcpEvent::ConversationLinked {
                conversation_id,
                folder_id: emitted_folder,
                ..
            } => {
                assert_eq!(emitted_folder, folder_id);
                conversation_id
            }
            other => panic!("first event must be ConversationLinked, got {other:?}"),
        };
        let env2 = recv_first_acp_event(&mut rx).await;
        match env2.payload {
            AcpEvent::ConversationStatusChanged {
                conversation_id,
                status,
            } => {
                assert_eq!(conversation_id, conv_id);
                assert_eq!(status, ConversationStatus::InProgress);
            }
            other => {
                panic!("second event must be ConversationStatusChanged(InProgress), got {other:?}")
            }
        }
        let env3 = recv_first_acp_event(&mut rx).await;
        match env3.payload {
            AcpEvent::ConversationStatusChanged {
                conversation_id,
                status,
            } => {
                assert_eq!(conversation_id, conv_id);
                assert_eq!(status, ConversationStatus::Cancelled);
            }
            other => panic!(
                "third event must be ConversationStatusChanged(Cancelled) on send failure, got {other:?}"
            ),
        }
        // Ordering invariant: ConversationLinked < InProgress < Cancelled.
        assert!(
            env2.seq > env1.seq && env3.seq > env2.seq,
            "event seqs must be strictly monotonic: linked={} in_progress={} cancelled={}",
            env1.seq,
            env2.seq,
            env3.seq
        );

        // DB row settles at Cancelled (the rollback after send failure). The
        // intermediate InProgress write is observable only via the event,
        // not by the time the test reads the row.
        let row = conversation::Entity::find_by_id(conv_id)
            .one(&db.conn)
            .await
            .unwrap()
            .expect("conversation row exists");
        assert_eq!(row.status, ConversationStatus::Cancelled);

        // Second send: already-linked path also writes + emits InProgress
        // and then Cancelled (same send-failure rollback). Pre-flip the row
        // to PendingReview to observe the transition flip forward — mirrors
        // the "follow-up turn after a TurnComplete" scenario.
        conversation_service::update_status(&db.conn, conv_id, ConversationStatus::PendingReview)
            .await
            .unwrap();

        let _ = mgr
            .send_prompt_linked(&db, conn_id, one_text_block(), Some(folder_id), None, None)
            .await;

        let env4 = recv_first_acp_event(&mut rx).await;
        match env4.payload {
            AcpEvent::ConversationStatusChanged {
                conversation_id,
                status,
            } => {
                assert_eq!(conversation_id, conv_id);
                assert_eq!(status, ConversationStatus::InProgress);
            }
            other => panic!(
                "second send must re-emit ConversationStatusChanged(InProgress) first, got {other:?}"
            ),
        }
        let env5 = recv_first_acp_event(&mut rx).await;
        match env5.payload {
            AcpEvent::ConversationStatusChanged {
                conversation_id,
                status,
            } => {
                assert_eq!(conversation_id, conv_id);
                assert_eq!(status, ConversationStatus::Cancelled);
            }
            other => {
                panic!("second send must rollback to Cancelled after send failure, got {other:?}")
            }
        }
        let row2 = conversation::Entity::find_by_id(conv_id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row2.status, ConversationStatus::Cancelled);
    }

    // ---------- Phase: connection dedup ----------

    #[tokio::test]
    async fn find_connection_for_reuse_returns_none_when_session_id_is_none() {
        let mgr = ConnectionManager::new();
        let (broadcaster, _rx) = make_test_broadcaster();
        // Insert a connection that *would* match if session_id were Some.
        let id = "c1";
        insert_fake_connection(
            &mgr,
            id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/reuse")),
            EventEmitter::test_web_only(broadcaster),
        )
        .await;
        {
            let state = mgr.get_state(id).await.unwrap();
            state.write().await.external_id = Some("ext-1".into());
        }
        let found = mgr
            .find_connection_for_reuse(
                AgentType::ClaudeCode,
                Some(&PathBuf::from("/tmp/reuse")),
                None,
            )
            .await;
        assert!(
            found.is_none(),
            "no session_id means we never dedup speculative connects"
        );
    }

    #[tokio::test]
    async fn spawn_agent_reuses_existing_connection_when_session_id_matches() {
        // Direct unit test for the lookup helper that spawn_agent calls
        // before its (process-spawning) block. We test the helper directly so
        // the test never tries to launch an agent process.
        let mgr = ConnectionManager::new();
        let (broadcaster, _rx) = make_test_broadcaster();
        let existing_id = "preexisting-conn";
        let working_dir = PathBuf::from("/tmp/reuse-match");
        insert_fake_connection(
            &mgr,
            existing_id,
            AgentType::ClaudeCode,
            Some(working_dir.clone()),
            EventEmitter::test_web_only(broadcaster.clone()),
        )
        .await;
        {
            let state = mgr.get_state(existing_id).await.unwrap();
            let mut s = state.write().await;
            s.external_id = Some("ext-1".into());
            s.status = ConnectionStatus::Connected;
        }

        // Same session_id + same agent + same working_dir -> reuse.
        let found = mgr
            .find_connection_for_reuse(AgentType::ClaudeCode, Some(&working_dir), Some("ext-1"))
            .await;
        assert_eq!(found.as_deref(), Some(existing_id));

        // Different session_id -> no reuse.
        assert!(mgr
            .find_connection_for_reuse(AgentType::ClaudeCode, Some(&working_dir), Some("other-ext"))
            .await
            .is_none());

        // Different working_dir -> no reuse.
        assert!(mgr
            .find_connection_for_reuse(
                AgentType::ClaudeCode,
                Some(&PathBuf::from("/tmp/different")),
                Some("ext-1")
            )
            .await
            .is_none());

        // Different agent_type -> no reuse.
        assert!(mgr
            .find_connection_for_reuse(AgentType::Codex, Some(&working_dir), Some("ext-1"))
            .await
            .is_none());
    }

    #[tokio::test]
    async fn find_connection_for_reuse_skips_disconnected_or_errored() {
        let mgr = ConnectionManager::new();
        let (broadcaster, _rx) = make_test_broadcaster();
        let working_dir = PathBuf::from("/tmp/torn-down");
        insert_fake_connection(
            &mgr,
            "torn",
            AgentType::ClaudeCode,
            Some(working_dir.clone()),
            EventEmitter::test_web_only(broadcaster.clone()),
        )
        .await;
        {
            let state = mgr.get_state("torn").await.unwrap();
            let mut s = state.write().await;
            s.external_id = Some("ext-1".into());
            s.status = ConnectionStatus::Disconnected;
        }
        assert!(
            mgr.find_connection_for_reuse(
                AgentType::ClaudeCode,
                Some(&working_dir),
                Some("ext-1"),
            )
            .await
            .is_none(),
            "Disconnected connection must not be reused"
        );

        // Flip to Error — also excluded.
        {
            let state = mgr.get_state("torn").await.unwrap();
            state.write().await.status = ConnectionStatus::Error;
        }
        assert!(
            mgr.find_connection_for_reuse(
                AgentType::ClaudeCode,
                Some(&working_dir),
                Some("ext-1"),
            )
            .await
            .is_none(),
            "Errored connection must not be reused"
        );
    }

    /// Helper that backdates a connection's `last_activity_at` so the
    /// idle sweep sees it as having crossed its threshold.
    async fn backdate_last_activity(mgr: &ConnectionManager, conn_id: &str, secs_ago: i64) {
        let state = mgr.get_state(conn_id).await.expect("connection exists");
        let mut s = state.write().await;
        s.last_activity_at = chrono::Utc::now() - chrono::Duration::seconds(secs_ago);
    }

    #[tokio::test]
    async fn sweep_idle_disconnects_idle_connected_connections() {
        let mgr = ConnectionManager::new();
        insert_fake_connection(
            &mgr,
            "stale",
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/stale")),
            EventEmitter::Noop,
        )
        .await;
        backdate_last_activity(&mgr, "stale", 600).await;

        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 1);
        assert!(
            mgr.connections.lock().await.get("stale").is_none(),
            "Idle connection must be removed after sweep"
        );
    }

    #[tokio::test]
    async fn sweep_idle_skips_recently_active_connection() {
        let mgr = ConnectionManager::new();
        insert_fake_connection(
            &mgr,
            "fresh",
            AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        // last_activity_at defaults to "now" inside SessionState::new — no
        // backdating, so it should NOT be swept.
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 0);
        assert!(mgr.connections.lock().await.contains_key("fresh"));
    }

    #[tokio::test]
    async fn sweep_idle_skips_prompting_connection() {
        let mgr = ConnectionManager::new();
        insert_fake_connection(
            &mgr,
            "prompting",
            AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        backdate_last_activity(&mgr, "prompting", 600).await;
        // Override status to Prompting — a turn is in flight; never sweep.
        {
            let state = mgr.get_state("prompting").await.unwrap();
            state.write().await.status = ConnectionStatus::Prompting;
        }
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 0);
        assert!(mgr.connections.lock().await.contains_key("prompting"));
    }

    #[tokio::test]
    async fn sweep_idle_skips_pending_permission() {
        use crate::acp::session_state::PendingPermissionState;
        let mgr = ConnectionManager::new();
        insert_fake_connection(
            &mgr,
            "permission",
            AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        backdate_last_activity(&mgr, "permission", 600).await;
        {
            let state = mgr.get_state("permission").await.unwrap();
            state.write().await.pending_permission = Some(PendingPermissionState {
                request_id: "req-1".into(),
                tool_call_id: "tc-1".into(),
                tool_call: serde_json::json!({ "toolCallId": "tc-1", "title": "test" }),
                options: vec![],
                created_at: chrono::Utc::now(),
                queued: 0,
            });
        }
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(
            n, 0,
            "Connection with pending permission must not be swept (user is mid-decision)"
        );
        assert!(mgr.connections.lock().await.contains_key("permission"));
    }

    #[tokio::test]
    async fn sweep_idle_skips_active_background_work() {
        let mgr = ConnectionManager::new();
        insert_fake_connection(
            &mgr,
            "background",
            AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        backdate_last_activity(&mgr, "background", 600).await;
        {
            let state = mgr.get_state("background").await.unwrap();
            let mut state = state.write().await;
            // Mirror what apply_event(BackgroundActivity) records: pending
            // work plus a recent watcher heartbeat.
            state.background_outstanding = 1;
            state.background_activity_at = Some(chrono::Utc::now());
        }
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(
            n, 0,
            "Connection with unresolved background work must not be swept \
             (disconnecting kills the agent CLI and the background task with it)"
        );
        assert!(mgr.connections.lock().await.contains_key("background"));

        // Once the watcher settles the work (outstanding back to 0), the same
        // connection becomes sweepable again.
        {
            let state = mgr.get_state("background").await.unwrap();
            let mut state = state.write().await;
            state.background_outstanding = 0;
            state.last_activity_at = chrono::Utc::now() - chrono::Duration::seconds(600);
        }
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 1, "settled background work no longer exempts the sweep");
    }

    #[tokio::test]
    async fn sweep_idle_skips_remote_control() {
        let mgr = ConnectionManager::new();
        insert_fake_connection(
            &mgr,
            "remote",
            AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        {
            let state = mgr.get_state("remote").await.unwrap();
            state
                .write()
                .await
                .apply_event(&crate::acp::types::AcpEvent::RemoteControl {
                    remote_control: Some(crate::acp::types::RemoteControlInfo {
                        session_url: Some("https://claude.ai/code/session_01".into()),
                    }),
                });
        }
        // After the event, which counts as activity itself.
        backdate_last_activity(&mgr, "remote", 600).await;
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(
            n, 0,
            "a connection with Remote Control on must not be swept \
             (disconnecting kills the CLI and ends the remote session)"
        );
        assert!(mgr.connections.lock().await.contains_key("remote"));

        // Turned off, the same connection is sweepable again.
        {
            let state = mgr.get_state("remote").await.unwrap();
            state
                .write()
                .await
                .apply_event(&crate::acp::types::AcpEvent::RemoteControl {
                    remote_control: None,
                });
        }
        backdate_last_activity(&mgr, "remote", 600).await;
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 1, "Remote Control off no longer exempts the sweep");
    }

    /// An async delegation outlives the turn that started it, so its parent
    /// sits idle while the child works — and ending the parent cancels every
    /// child it has in flight (`cancel_by_parent`). With its tab closed nothing
    /// touches the parent, so the sweep alone decides whether the child lives.
    /// The child here has a synthetic parent tool-use id: no card, so nothing
    /// in `active_delegations`, and the sweep must spare the parent anyway.
    #[tokio::test]
    async fn sweep_idle_skips_a_parent_while_its_delegated_child_runs() {
        let mgr = ConnectionManager::new();
        insert_fake_connection(
            &mgr,
            "parent",
            AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        insert_fake_connection(&mgr, "child", AgentType::Codex, None, EventEmitter::Noop).await;
        mgr.get_state("child").await.unwrap().write().await.status = ConnectionStatus::Prompting;
        mgr.get_state("parent")
            .await
            .unwrap()
            .write()
            .await
            .apply_event(&AcpEvent::DelegationChildRunning {
                child_connection_id: "child".into(),
                running: true,
            });
        backdate_last_activity(&mgr, "parent", 600).await;
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 0, "the parent of a running delegation must not be swept");
        assert!(mgr.connections.lock().await.contains_key("parent"));

        // A child that is gone no longer counts, even if its completion never
        // reached the parent: a stranded entry must not pin the parent forever.
        mgr.connections.lock().await.remove("child");
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 1, "with the child gone the idle parent is reclaimed");
    }

    /// 目标在跑时，后续几轮是智能体自己发起的，连接一直是「已连接」：超过空闲
    /// 阈值也不能回收。
    #[tokio::test]
    async fn sweep_idle_skips_a_running_goal() {
        let mgr = ConnectionManager::new();
        insert_fake_connection(&mgr, "goal", AgentType::Codex, None, EventEmitter::Noop).await;
        mark_goal_active(&mgr, "goal").await;
        backdate_last_activity(&mgr, "goal", 600).await;
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 0, "a connection with a running goal must not be swept");
        assert!(mgr.connections.lock().await.contains_key("goal"));
    }

    /// 目标暂停、完成或被清除以后不再拦着，照常回收。`goal_active` 按连接循环的
    /// 写法（`next_goal_marker` 之后看有没有打开的目标）从快照推出来。
    #[tokio::test]
    async fn sweep_idle_reclaims_once_the_goal_is_no_longer_running() {
        use crate::acp::codex_goal::next_goal_marker;
        let snapshots = [
            // 最后一次快照是暂停
            serde_json::json!({ "objective": "Ship it", "status": "paused" }),
            // 完成
            serde_json::json!({ "objective": "Ship it", "status": "complete" }),
            // 清除
            serde_json::Value::Null,
        ];
        for last in snapshots {
            let mgr = ConnectionManager::new();
            insert_fake_connection(&mgr, "goal", AgentType::Codex, None, EventEmitter::Noop).await;
            let mut open = None;
            next_goal_marker(
                &mut open,
                &serde_json::json!({ "objective": "Ship it", "status": "active" }),
            );
            next_goal_marker(&mut open, &last);
            mgr.get_state("goal")
                .await
                .unwrap()
                .write()
                .await
                .goal_active = open.is_some();
            backdate_last_activity(&mgr, "goal", 600).await;
            let n = mgr.sweep_idle(Duration::from_secs(300)).await;
            assert_eq!(n, 1, "a goal whose last snapshot was {last} must not hold");
            assert!(!mgr.connections.lock().await.contains_key("goal"));
        }

        // 从来没有目标的连接也照常回收（`goal_active` 是假）。
        let mgr = ConnectionManager::new();
        insert_fake_connection(&mgr, "plain", AgentType::Codex, None, EventEmitter::Noop).await;
        backdate_last_activity(&mgr, "plain", 600).await;
        assert_eq!(mgr.sweep_idle(Duration::from_secs(300)).await, 1);
    }

    /// 目标在跑，但最后一次活动早于后台任务的保活上限：当它卡住了，照常回收。
    #[tokio::test]
    async fn sweep_idle_reclaims_a_running_goal_past_the_keepalive_cap() {
        let mgr = ConnectionManager::new();
        insert_fake_connection(&mgr, "goal", AgentType::Codex, None, EventEmitter::Noop).await;
        mark_goal_active(&mgr, "goal").await;
        let cap = crate::acp::session_state::background_keepalive_max_age().num_seconds();
        backdate_last_activity(&mgr, "goal", cap.max(300) + 60).await;
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 1, "a goal silent past the keepalive cap no longer holds");
        assert!(!mgr.connections.lock().await.contains_key("goal"));
    }

    /// 挪动会话的忙判断：目标在跑时原因仍是「目标」，和以前一样；最后活动
    /// 早于保活上限时也一样（挪动会话不受这个上限影响）。
    #[tokio::test]
    async fn busy_reason_reports_goal_for_a_running_goal() {
        let mgr = ConnectionManager::new();
        insert_fake_connection(&mgr, "goal", AgentType::Codex, None, EventEmitter::Noop).await;
        let lock = ConversationConnectionsLock {
            connection_ids: vec!["goal".into()],
            _guards: Vec::new(),
        };
        assert_eq!(mgr.busy_reason(&lock).await, None);
        mark_goal_active(&mgr, "goal").await;
        assert_eq!(mgr.busy_reason(&lock).await, Some(ConnectionBusy::Goal));
        let cap = crate::acp::session_state::background_keepalive_max_age().num_seconds();
        backdate_last_activity(&mgr, "goal", cap + 60).await;
        assert_eq!(mgr.busy_reason(&lock).await, Some(ConnectionBusy::Goal));
    }

    #[tokio::test]
    async fn sweep_idle_picks_only_qualifying_subset() {
        let mgr = ConnectionManager::new();
        for id in ["a", "b", "c"] {
            insert_fake_connection(&mgr, id, AgentType::ClaudeCode, None, EventEmitter::Noop).await;
        }
        // a: idle (sweep target), b: fresh (not idle), c: idle but Prompting (skipped).
        backdate_last_activity(&mgr, "a", 600).await;
        backdate_last_activity(&mgr, "c", 600).await;
        {
            let state = mgr.get_state("c").await.unwrap();
            state.write().await.status = ConnectionStatus::Prompting;
        }
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 1);
        let map = mgr.connections.lock().await;
        assert!(!map.contains_key("a"));
        assert!(map.contains_key("b"));
        assert!(map.contains_key("c"));
    }

    /// When two `spawn_agent` calls race for the same logical session id,
    /// the per-key dedup mutex makes the second one observe the first's
    /// freshly-spawned connection and reuse it. Without the mutex, both
    /// would have missed dedup during the connecting window.
    ///
    /// Simulates the race by pre-inserting a "first call's connection" with
    /// `external_id` set; what's tested is that two concurrent
    /// `find_connection_for_reuse` calls under the same lock see consistent
    /// state. The `spawn_locks` map being shared via `clone_ref` is the
    /// invariant we need.
    #[tokio::test]
    async fn spawn_locks_are_shared_across_clone_ref() {
        let mgr = ConnectionManager::new();
        let cloned = mgr.clone_ref();
        // Both clones must reference the same map. Insert via one,
        // observe via the other.
        let key = SpawnDedupKey {
            agent_type: AgentType::ClaudeCode,
            working_dir: Some(PathBuf::from("/tmp/dedup-test")),
            session_id: "ext-shared".into(),
        };
        {
            let mut locks = mgr.spawn_locks.lock().await;
            locks
                .entry(key.clone())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(None)));
        }
        let cloned_locks = cloned.spawn_locks.lock().await;
        assert!(
            cloned_locks.contains_key(&key),
            "spawn_locks must be shared between original and clone_ref"
        );
    }

    /// Two concurrent `send_prompt_linked` calls on the SAME connection
    /// must serialize through the per-connection `prompt_lock` so the
    /// backend-creates branch can't fire twice and produce duplicate
    /// conversation rows. The second call observes `already_linked == true`
    /// (set by the first under the lock) and skips creation.
    #[tokio::test]
    async fn send_prompt_linked_serializes_concurrent_callers() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/race").await;

        let mgr = Arc::new(ConnectionManager::new());
        let conn_id = "race-conn";
        {
            let mut map = mgr.connections.lock().await;
            map.insert(conn_id.into(), fake_connection(conn_id, None));
        }

        let before = count_conversation_rows(&db).await;
        // tokio::join! polls the two futures concurrently in the SAME
        // task — they can borrow `&db` and `mgr` without the 'static
        // requirement that `tokio::spawn` would impose.
        let mgr_ref = mgr.as_ref();
        tokio::join!(
            async {
                let _ = mgr_ref
                    .send_prompt_linked(&db, conn_id, one_text_block(), Some(folder_id), None, None)
                    .await;
            },
            async {
                let _ = mgr_ref
                    .send_prompt_linked(&db, conn_id, one_text_block(), Some(folder_id), None, None)
                    .await;
            },
        );

        let after = count_conversation_rows(&db).await;
        assert_eq!(
            after - before,
            1,
            "exactly one new conversation row across two concurrent send_prompt_linked"
        );
    }

    // ---------- Phase: spawn handshake wait helper ----------

    #[tokio::test]
    async fn wait_for_session_started_returns_ready_when_sender_fires() {
        let (tx, rx) = tokio::sync::oneshot::channel();
        // Fire immediately on a separate task so the wait future actually
        // gets to register.
        tokio::spawn(async move {
            let _ = tx.send(());
        });
        let (outcome, elapsed) = wait_for_session_started(rx, Duration::from_millis(500)).await;
        assert_eq!(outcome, HandshakeWaitOutcome::Ready);
        assert!(
            elapsed < Duration::from_millis(500),
            "Ready outcome must resolve well before timeout, got {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn wait_for_session_started_returns_aborted_when_sender_drops() {
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        // Drop the sender — emulates "connection died before SessionStarted",
        // i.e. SessionState's tx was dropped during cleanup.
        drop(tx);
        let (outcome, elapsed) = wait_for_session_started(rx, Duration::from_millis(500)).await;
        assert_eq!(outcome, HandshakeWaitOutcome::Aborted);
        assert!(
            elapsed < Duration::from_millis(500),
            "Aborted outcome must resolve well before timeout, got {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn wait_for_session_started_returns_timed_out_when_neither_happens() {
        let (_tx, rx) = tokio::sync::oneshot::channel::<()>();
        // Hold the sender alive but never fire and never drop. Tight
        // timeout so the test stays fast; production timeout is 60s.
        let (outcome, elapsed) = wait_for_session_started(rx, Duration::from_millis(40)).await;
        assert_eq!(outcome, HandshakeWaitOutcome::TimedOut);
        assert!(
            elapsed >= Duration::from_millis(40),
            "TimedOut must wait at least the full timeout, got {elapsed:?}"
        );
    }

    #[test]
    fn spawn_handshake_timeout_from_env_uses_default_when_unset() {
        // Snapshot env, mutate, restore. Single test owns this var to avoid
        // cross-test contention.
        let prev = std::env::var("CODEG_ACP_SPAWN_HANDSHAKE_TIMEOUT_SECS").ok();
        std::env::remove_var("CODEG_ACP_SPAWN_HANDSHAKE_TIMEOUT_SECS");
        let default = spawn_handshake_timeout_from_env();
        assert_eq!(default, Duration::from_secs(SPAWN_HANDSHAKE_TIMEOUT_SECS));

        std::env::set_var("CODEG_ACP_SPAWN_HANDSHAKE_TIMEOUT_SECS", "5");
        assert_eq!(spawn_handshake_timeout_from_env(), Duration::from_secs(5));

        std::env::set_var("CODEG_ACP_SPAWN_HANDSHAKE_TIMEOUT_SECS", "garbage");
        assert_eq!(
            spawn_handshake_timeout_from_env(),
            Duration::from_secs(SPAWN_HANDSHAKE_TIMEOUT_SECS),
            "invalid value falls back to default"
        );

        // Restore.
        match prev {
            Some(v) => std::env::set_var("CODEG_ACP_SPAWN_HANDSHAKE_TIMEOUT_SECS", v),
            None => std::env::remove_var("CODEG_ACP_SPAWN_HANDSHAKE_TIMEOUT_SECS"),
        }
    }

    #[test]
    fn with_spawn_handshake_timeout_overrides_default_for_tests() {
        let mgr = ConnectionManager::with_spawn_handshake_timeout(Duration::from_secs(7));
        assert_eq!(mgr.spawn_handshake_timeout, Duration::from_secs(7));
    }

    /// When `send_prompt_inner` fails (process gone, channel closed) the row
    /// must end up `Cancelled`, NOT stuck on `in_progress`. Without this
    /// rollback the lifecycle subscriber's TurnComplete write never fires
    /// (no turn ever started), so the only thing that could later un-stick
    /// the row is a follow-up prompt happening to succeed — fragile, and on
    /// the server-side / chat-channel paths there may be no follow-up at all.
    #[tokio::test]
    async fn send_prompt_linked_rolls_back_to_cancelled_on_send_failure() {
        use crate::db::entities::conversation;
        use crate::db::test_helpers;
        use sea_orm::EntityTrait;

        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/cancel-rollback").await;

        let mgr = ConnectionManager::new();
        let (broadcaster, _rx) = make_test_broadcaster();
        let conn_id = "conn-cancel";
        // insert_fake_connection drops the cmd_tx receiver, so send_prompt_inner
        // returns ProcessExited — exactly the failure mode this test targets.
        insert_fake_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/cancel-rollback")),
            EventEmitter::test_web_only(broadcaster.clone()),
        )
        .await;
        let mut rx = subscribe_conn_stream(&mgr, conn_id).await;

        // Non-empty blocks so the send reaches `reserve()` (which fails on the
        // dropped receiver → ProcessExited); an empty prompt would be rejected
        // earlier, before the gate, and never exercise this rollback path.
        let result = mgr
            .send_prompt_linked(
                &db,
                conn_id,
                vec![PromptInputBlock::Text {
                    text: "trigger send failure".into(),
                }],
                Some(folder_id),
                None,
                None,
            )
            .await;
        assert!(
            matches!(result, Err(AcpError::ProcessExited)),
            "send_prompt_inner must propagate ProcessExited up to the caller; got {result:?}"
        );

        // Drain events: ConversationLinked → InProgress → Cancelled, in order.
        let env_linked = recv_first_acp_event(&mut rx).await;
        let conv_id = match env_linked.payload {
            AcpEvent::ConversationLinked {
                conversation_id, ..
            } => conversation_id,
            other => panic!("expected ConversationLinked first, got {other:?}"),
        };
        let env_in_progress = recv_first_acp_event(&mut rx).await;
        match env_in_progress.payload {
            AcpEvent::ConversationStatusChanged { status, .. } => {
                assert_eq!(status, ConversationStatus::InProgress);
            }
            other => {
                panic!("expected ConversationStatusChanged(InProgress) before send, got {other:?}")
            }
        }
        let env_cancelled = recv_first_acp_event(&mut rx).await;
        match env_cancelled.payload {
            AcpEvent::ConversationStatusChanged {
                conversation_id,
                status,
            } => {
                assert_eq!(conversation_id, conv_id);
                assert_eq!(
                    status,
                    ConversationStatus::Cancelled,
                    "send_prompt failure must roll the row forward to Cancelled, not leave InProgress"
                );
            }
            other => panic!(
                "expected ConversationStatusChanged(Cancelled) on send failure, got {other:?}"
            ),
        }

        // Strict ordering: linked < in_progress < cancelled. The lifecycle
        // contract says the Cancelled emit cannot precede the InProgress one
        // — UIs that animate based on "previous → current" depend on this.
        assert!(
            env_in_progress.seq > env_linked.seq && env_cancelled.seq > env_in_progress.seq,
            "event seq must be strictly monotonic: linked={} in_progress={} cancelled={}",
            env_linked.seq,
            env_in_progress.seq,
            env_cancelled.seq,
        );

        // DB row settles at Cancelled — final ground truth read.
        let row = conversation::Entity::find_by_id(conv_id)
            .one(&db.conn)
            .await
            .unwrap()
            .expect("conversation row exists");
        assert_eq!(row.status, ConversationStatus::Cancelled);
    }

    // ---------- fork_session ----------

    /// Build a connection whose cmd_rx is drained by a spawned task that
    /// fakes the protocol-level fork reply. Returns the manager so the test
    /// can call `fork_session`. The fake reply task lives until it processes
    /// one Fork command, then exits.
    async fn manager_with_fake_fork(
        conn_id: &str,
        conversation_id: i32,
        forked_session_id: &str,
        original_session_id: &str,
    ) -> (Arc<ConnectionManager>, tokio::task::JoinHandle<()>) {
        use crate::acp::connection::ConnectionCommand;
        let (tx, mut rx) = mpsc::channel::<ConnectionCommand>(4);
        let mut state = SessionState::new(
            conn_id.to_string(),
            crate::models::agent::AgentType::ClaudeCode,
            None,
            "test-window".to_string(),
            None,
        );
        state.conversation_id = Some(conversation_id);
        state.status = ConnectionStatus::Connected;
        let conn = AgentConnection {
            id: conn_id.to_string(),
            agent_type: crate::models::agent::AgentType::ClaudeCode,
            owner_window_label: "test-window".to_string(),
            cmd_tx: tx,
            handshake: tokio_util::sync::CancellationToken::new(),
            state: Arc::new(RwLock::new(state)),
            emitter: EventEmitter::Noop,
            prompt_lock: Arc::new(tokio::sync::Mutex::new(())),
            config_fingerprint: String::new(),
            last_observed_fingerprint: String::new(),
            child_pid: Arc::new(std::sync::atomic::AtomicU32::new(0)),
        };
        let mgr = Arc::new(ConnectionManager::new());
        {
            let mut map = mgr.connections.lock().await;
            map.insert(conn_id.to_string(), conn);
        }

        let forked = forked_session_id.to_string();
        let original = original_session_id.to_string();
        let join = tokio::spawn(async move {
            while let Some(cmd) = rx.recv().await {
                if let ConnectionCommand::Fork { reply, .. } = cmd {
                    let _ = reply.send(Ok(crate::acp::types::ForkProtocolResult {
                        forked_session_id: forked.clone(),
                        original_session_id: original.clone(),
                    }));
                    return;
                }
            }
        });
        (mgr, join)
    }

    /// #2592：分享、留言、已读都按会话的数字编号记在控制面上。分叉以后原会话
    /// 必须还是原来那一行（编号、S1、标题都不变），分叉是新插的一行，连接改挂到它上面。
    #[tokio::test]
    async fn fork_session_keeps_the_original_row_and_links_the_new_fork_row() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-keep-id").await;
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("回复确认".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();

        let (mgr, join) =
            manager_with_fake_fork("c-keep-id", pre.id, "session-S2", "session-S1").await;
        mgr.fork_session(&db, "c-keep-id", None, None, None)
            .await
            .expect("fork_session should succeed");
        let _ = join.await;

        let original = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(
            original.external_id.as_deref(),
            Some("session-S1"),
            "原会话的行要留在 S1 上"
        );
        assert_eq!(original.title.as_deref(), Some("回复确认"));

        let listed = crate::commands::conversations::list_all_conversations_core(
            &db.conn,
            &EventEmitter::Noop,
            &crate::chat_channel::manager::ChatChannelManager::new(),
            crate::commands::conversations::ListAllConversationsOptions::default(),
        )
        .await
        .unwrap();
        let fork = listed
            .iter()
            .find(|c| c.external_id.as_deref() == Some("session-S2"))
            .expect("分叉要有一行指向 S2");
        assert_ne!(fork.id, pre.id, "分叉必须是新的一行");
        assert_eq!(fork.title.as_deref(), Some("[Fork] 回复确认"));

        let state = mgr.get_state("c-keep-id").await.expect("connection state");
        assert_eq!(
            state.read().await.conversation_id,
            Some(fork.id),
            "连接已经在分叉的会话上，要改挂到分叉行"
        );
        assert!(!state.read().await.fork_persisting);
    }

    #[tokio::test]
    async fn fork_session_writes_the_fork_as_a_new_row() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-happy").await;

        // Pre-existing row: stands in for the conversation about to be forked.
        // It stays as it is; the fork row gets the `[Fork] ` prefix.
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Original Topic".into()),
            Some("feature/x".into()),
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();
        conversation_service::update_status(&db.conn, pre.id, ConversationStatus::Completed)
            .await
            .unwrap();

        let (mgr, join) =
            manager_with_fake_fork("c-fork", pre.id, "session-S2", "session-S1").await;
        let result = mgr
            .fork_session(&db, "c-fork", None, None, None)
            .await
            .expect("fork_session should succeed");
        let _ = join.await;

        assert_eq!(result.forked_session_id, "session-S2");
        assert_eq!(result.original_session_id, "session-S1");
        let fork_id = result.forked_conversation_id;
        assert_ne!(fork_id, pre.id, "the fork must be a fresh row");

        // Original row: untouched.
        let original = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(original.external_id.as_deref(), Some("session-S1"));
        assert_eq!(original.title.as_deref(), Some("Original Topic"));
        assert_eq!(original.status, "completed");

        // Fork row: external_id=S2, prefixed title, the original's status,
        // same folder/git_branch.
        let fork = conversation_service::get_by_id(&db.conn, fork_id)
            .await
            .unwrap();
        assert_eq!(fork.external_id.as_deref(), Some("session-S2"));
        assert_eq!(fork.title.as_deref(), Some("[Fork] Original Topic"));
        assert_eq!(fork.status, "completed");
        assert_eq!(fork.folder_id, folder_id);
        assert_eq!(fork.git_branch.as_deref(), Some("feature/x"));
    }

    /// No turn runs on a fresh fork, so an `InProgress` the original still
    /// wears must not make the fork look busy in the sidebar.
    #[tokio::test]
    async fn fork_session_does_not_copy_a_stale_in_progress_onto_the_fork() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-status").await;
        // `create` starts a row at InProgress.
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Busy".into()),
            None,
        )
        .await
        .unwrap();

        let (mgr, join) =
            manager_with_fake_fork("c-fork-status", pre.id, "session-S2", "session-S1").await;
        let result = mgr
            .fork_session(&db, "c-fork-status", None, None, None)
            .await
            .unwrap();
        let _ = join.await;

        let fork = conversation_service::get_by_id(&db.conn, result.forked_conversation_id)
            .await
            .unwrap();
        assert_eq!(fork.status, "pending_review");
    }

    #[tokio::test]
    async fn fork_session_fork_starts_with_the_conversations_tags() {
        use crate::db::service::conversation_tag_service;
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-tags").await;
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Tagged".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();
        let global = conversation_tag_service::create_tag(&db.conn, None, "bug", "#d73a4a")
            .await
            .unwrap();
        let owned = conversation_tag_service::create_tag(&db.conn, Some(folder_id), "ui", "#0e8a16")
            .await
            .unwrap();
        conversation_tag_service::update_conversation_tags(
            &db.conn,
            pre.id,
            &[global.id, owned.id],
            &[],
        )
        .await
        .unwrap();

        let (mgr, join) =
            manager_with_fake_fork("c-fork-tags", pre.id, "session-S2", "session-S1").await;
        let result = mgr
            .fork_session(&db, "c-fork-tags", None, None, None)
            .await
            .expect("fork_session should succeed");
        let _ = join.await;

        let mut expected = vec![global.id, owned.id];
        expected.sort_unstable();
        let fork = conversation_service::get_by_id(&db.conn, result.forked_conversation_id)
            .await
            .unwrap();
        assert_eq!(fork.tag_ids, expected, "the fork starts with the same tags");
        let original = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(original.tag_ids, expected, "the original keeps its own");
    }

    /// The fork's history was recorded where the original remembers: a chat
    /// moved into a project, forked, and then the original deleted must still
    /// leave the fork's history (and the chat's scratch dir, which the GC keeps
    /// for any row remembering it) intact.
    #[tokio::test]
    async fn fork_session_fork_remembers_where_the_history_was_recorded() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let data_dir = tempfile::tempdir().expect("tempdir");
        let project = test_helpers::seed_folder(&db, "/tmp/fork-origin-project").await;
        let chat = crate::commands::conversations::create_chat_conversation_core(
            &db.conn,
            data_dir.path(),
            AgentType::ClaudeCode,
            None,
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, chat.conversation_id, "session-S1", &[])
            .await
            .unwrap();
        crate::commands::conversations::move_conversations_core(
            &EventEmitter::Noop,
            &db.conn,
            &ConnectionManager::new(),
            vec![chat.conversation_id],
            project,
        )
        .await
        .unwrap();

        let (mgr, join) = manager_with_fake_fork(
            "c-fork-origin",
            chat.conversation_id,
            "session-S2",
            "session-S1",
        )
        .await;
        let result = mgr
            .fork_session(&db, "c-fork-origin", None, None, None)
            .await
            .expect("fork_session should succeed");
        let _ = join.await;

        let fork = conversation_service::get_by_id(&db.conn, result.forked_conversation_id)
            .await
            .unwrap();
        assert_eq!(fork.origin_cwd.as_deref(), Some(chat.folder.path.as_str()));
        assert_eq!(fork.folder_id, project);

        conversation_service::soft_delete(&db.conn, chat.conversation_id)
            .await
            .unwrap();
        let removed = crate::commands::conversations::gc_orphan_chat_dirs_core_with_threshold(
            &db.conn,
            data_dir.path(),
            Duration::ZERO,
        )
        .await
        .unwrap();
        assert_eq!(removed, 0);
        assert!(std::path::Path::new(&chat.folder.path).is_dir());
    }

    #[tokio::test]
    async fn fork_session_strips_existing_fork_prefix_without_stacking() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-restack").await;

        // Title already has `[Fork] ` — re-fork must not produce `[Fork] [Fork] ...`.
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("[Fork] Topic".into()),
            None,
        )
        .await
        .unwrap();
        let (mgr, join) =
            manager_with_fake_fork("c-restack", pre.id, "session-S2", "session-S1").await;
        let result = mgr.fork_session(&db, "c-restack", None, None, None).await.unwrap();
        let _ = join.await;

        let fork = conversation_service::get_by_id(&db.conn, result.forked_conversation_id)
            .await
            .unwrap();
        assert_eq!(
            fork.title.as_deref(),
            Some("[Fork] Topic"),
            "should re-stack as single [Fork] prefix, not [Fork] [Fork] ..."
        );
        let original = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(
            original.title.as_deref(),
            Some("[Fork] Topic"),
            "the original is untouched"
        );
    }

    #[tokio::test]
    async fn fork_session_adopts_a_row_that_already_holds_the_forked_session() {
        // Defensive: if some live row already holds S2, inserting a second one
        // would trip the UNIQUE index over `(external_id, agent_type)` and roll
        // back the whole fork. Adopt that row as the fork instead and return
        // ITS id — the caller re-links the connection to it and puts it in the
        // fork result and the sidebar upsert.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-raced").await;

        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Topic".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();
        let holder = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Holder".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, holder.id, "session-S2", &[])
            .await
            .unwrap();

        let (mgr, join) =
            manager_with_fake_fork("c-raced", pre.id, "session-S2", "session-S1").await;
        let result = mgr
            .fork_session(&db, "c-raced", None, None, None)
            .await
            .expect("fork must survive a row already holding S2");
        let _ = join.await;

        assert_eq!(
            result.forked_conversation_id, holder.id,
            "fork must report the row that actually holds S2"
        );
        let listed = crate::commands::conversations::list_all_conversations_core(
            &db.conn,
            &EventEmitter::Noop,
            &crate::chat_channel::manager::ChatChannelManager::new(),
            crate::commands::conversations::ListAllConversationsOptions::default(),
        )
        .await
        .unwrap();
        assert_eq!(listed.len(), 2, "no duplicate row, got {listed:?}");
        let original = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(original.external_id.as_deref(), Some("session-S1"));
    }

    #[tokio::test]
    async fn fork_session_strips_no_space_fork_prefix() {
        // Defensive: a title produced outside the normal flow could lack the
        // space (e.g. external import). The frontend regex `/^\[Fork]\s*/g`
        // tolerated this; the backend strip must too, otherwise re-fork would
        // produce `[Fork] [Fork]xxx`.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-no-space").await;

        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("[Fork]NoSpaceTitle".into()),
            None,
        )
        .await
        .unwrap();
        let (mgr, join) =
            manager_with_fake_fork("c-nosp", pre.id, "session-S2", "session-S1").await;
        let result = mgr
            .fork_session(&db, "c-nosp", None, None, None)
            .await
            .unwrap();
        let _ = join.await;

        let fork = conversation_service::get_by_id(&db.conn, result.forked_conversation_id)
            .await
            .unwrap();
        assert_eq!(
            fork.title.as_deref(),
            Some("[Fork] NoSpaceTitle"),
            "no-space prefix must be tolerantly stripped before re-stacking"
        );
    }

    #[tokio::test]
    async fn fork_session_reads_latest_committed_row_not_a_cached_snapshot() {
        // Regression guard for the write-first ordering in `persist_fork_outcome`.
        // The fork must derive its `[Fork] …` title from the row's LATEST
        // committed state, read under the write lock the transaction takes with
        // its opening statement — not from a value captured earlier. Here we
        // commit the rename first, then fork, and assert the fork reflects it.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-latest").await;

        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Stale Original".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::update_title(&db.conn, pre.id, "Renamed By User".into())
            .await
            .unwrap();

        let (mgr, join) =
            manager_with_fake_fork("c-latest", pre.id, "session-S2", "session-S1").await;
        let result = mgr.fork_session(&db, "c-latest", None, None, None).await.unwrap();
        let _ = join.await;

        let fork = conversation_service::get_by_id(&db.conn, result.forked_conversation_id)
            .await
            .unwrap();
        assert_eq!(
            fork.title.as_deref(),
            Some("[Fork] Renamed By User"),
            "fork must prefix the LATEST committed title, not a stale snapshot"
        );
        let original = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(original.title.as_deref(), Some("Renamed By User"));
    }

    #[tokio::test]
    async fn fork_session_keeps_the_originals_manual_title_and_lock() {
        // A rename locks the row so the per-turn auto-title backfill can never
        // overwrite the user's name. The fork leaves the original row alone, so
        // the name and the lock stay there, and the next detail load's backfill
        // (the title parsed out of the S1 transcript) is a no-op on both rows.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-lock").await;

        // "XXX" stands in for the session-file (parser-derived) title.
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("XXX".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::update_title(&db.conn, pre.id, "YYY".into())
            .await
            .unwrap();

        let (mgr, join) =
            manager_with_fake_fork("c-fork-lock", pre.id, "session-S2", "session-S1").await;
        let result = mgr.fork_session(&db, "c-fork-lock", None, None, None).await.unwrap();
        let _ = join.await;

        let original = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(original.title.as_deref(), Some("YYY"));
        assert!(original.title_locked);
        let fork_id = result.forked_conversation_id;
        let fork = conversation_service::get_by_id(&db.conn, fork_id)
            .await
            .unwrap();
        assert_eq!(fork.title.as_deref(), Some("[Fork] YYY"));
        assert!(fork.title_locked);

        assert!(
            !conversation_service::refresh_auto_title(&db.conn, pre.id, "XXX".into())
                .await
                .unwrap(),
            "the auto-title backfill must not revert the original's user-set name"
        );
        assert!(
            !conversation_service::refresh_auto_title(&db.conn, fork_id, "XXX".into())
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn fork_session_locks_the_prefixed_title_it_writes() {
        // The `[Fork] ` marker exists nowhere in the transcript, so on an
        // unlocked row the very next detail load erases it: the auto-title
        // backfill adopts the parsed session-file title, leaving the fork and
        // the original wearing the same name with nothing to tell them apart.
        // The fork therefore locks the title it writes.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-prefix-lock").await;

        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Auto Title".into()),
            None,
        )
        .await
        .unwrap();
        assert!(!pre.title_locked, "an auto-titled row starts unlocked");

        let (mgr, join) =
            manager_with_fake_fork("c-fork-prefix", pre.id, "session-S2", "session-S1").await;
        let result = mgr
            .fork_session(&db, "c-fork-prefix", None, None, None)
            .await
            .unwrap();
        let _ = join.await;

        let fork_id = result.forked_conversation_id;
        let fork = conversation_service::get_by_id(&db.conn, fork_id)
            .await
            .unwrap();
        assert_eq!(fork.title.as_deref(), Some("[Fork] Auto Title"));
        assert!(
            fork.title_locked,
            "the fork's own title must be protected from the auto-title backfill"
        );
        assert!(
            !conversation_service::refresh_auto_title(&db.conn, fork_id, "Auto Title".into())
                .await
                .unwrap(),
            "the backfill must not strip the `[Fork] ` marker"
        );
        // The original wears the parsed title itself and stays unlocked, so a
        // title the agent regenerates later still lands on it.
        let original = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert!(!original.title_locked, "forking must not lock the original");
        assert!(
            conversation_service::refresh_auto_title(&db.conn, pre.id, "Newer Title".into())
                .await
                .unwrap(),
            "the backfill must still be able to update the unlocked original"
        );
    }

    #[tokio::test]
    async fn fork_session_leaves_a_titleless_row_unlocked() {
        // Nothing to prefix means nothing to protect: a row forked before it
        // ever got a title must stay unlocked, or the auto-title backfill could
        // never give it its first name and it would read "Untitled" forever.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-untitled").await;

        let pre =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();

        let (mgr, join) =
            manager_with_fake_fork("c-fork-untitled", pre.id, "session-S2", "session-S1").await;
        let result = mgr
            .fork_session(&db, "c-fork-untitled", None, None, None)
            .await
            .unwrap();
        let _ = join.await;

        let fork = conversation_service::get_by_id(&db.conn, result.forked_conversation_id)
            .await
            .unwrap();
        assert_eq!(fork.title, None, "no title to prefix");
        assert!(!fork.title_locked, "an unwritten title must stay unlocked");
        // Both rows can still be named by the backfill.
        assert!(
            conversation_service::refresh_auto_title(&db.conn, fork.id, "First Name".into())
                .await
                .unwrap()
        );
        assert!(
            conversation_service::refresh_auto_title(&db.conn, pre.id, "First Name".into())
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn fork_session_errors_without_orphan_when_row_missing() {
        // The current-row write is the transaction's first statement and its
        // `rows_affected == 0` is the not-found signal. If the linked row has
        // vanished (hard-deleted out from under a live connection), the fork
        // must error and, because the fork-row INSERT shares the transaction,
        // leave NO orphan fork row behind.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        // Seed a folder but NO conversation row; the connection points at an id
        // that does not exist in the DB.
        let _folder_id = test_helpers::seed_folder(&db, "/tmp/fork-missing").await;
        let missing_conversation_id = 99_999;

        let (mgr, join) = manager_with_fake_fork(
            "c-missing",
            missing_conversation_id,
            "session-S2",
            "session-S1",
        )
        .await;
        let err = mgr
            .fork_session(&db, "c-missing", None, None, None)
            .await
            .expect_err("fork against a missing row must error");
        let _ = join.await;
        assert!(
            err.to_string().contains("not found"),
            "error should mention the missing row, got: {err}"
        );

        // No orphan: the failed transaction rolled back, so the DB holds zero
        // conversation rows (the fork-row INSERT must not have committed).
        let all = conversation::Entity::find().all(&db.conn).await.unwrap();
        assert!(
            all.is_empty(),
            "a failed fork must not leave an orphan fork row, found: {}",
            all.len()
        );
    }

    #[tokio::test]
    async fn fork_session_errors_without_orphan_when_row_soft_deleted() {
        // Forking a soft-deleted conversation must NOT resurrect it: the fork-row
        // insert would set `deleted_at = None`, creating a fresh visible row from
        // deleted data. The write-first claim filters `deleted_at IS NULL`, so a
        // deleted row matches nothing → the fork aborts with a not-found error,
        // writes nothing, and leaves the original row soft-deleted and unchanged.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-deleted").await;

        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Doomed Topic".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();
        conversation_service::soft_delete(&db.conn, pre.id)
            .await
            .unwrap();

        let (mgr, join) =
            manager_with_fake_fork("c-deleted", pre.id, "session-S2", "session-S1").await;
        let err = mgr
            .fork_session(&db, "c-deleted", None, None, None)
            .await
            .expect_err("fork against a soft-deleted row must error");
        let _ = join.await;
        assert!(
            err.to_string().contains("not found") || err.to_string().contains("deleted"),
            "error should mention the missing/deleted row, got: {err}"
        );

        // No resurrection: exactly the original row remains, still soft-deleted,
        // still bound to S1 — no visible fork row was inserted, and the current
        // row was neither re-pointed at S2 nor `[Fork]`-prefixed.
        let all = conversation::Entity::find().all(&db.conn).await.unwrap();
        assert_eq!(all.len(), 1, "no fork row should have been inserted");
        let only = &all[0];
        assert_eq!(only.id, pre.id);
        assert!(
            only.deleted_at.is_some(),
            "the original row must stay soft-deleted"
        );
        assert_eq!(
            only.external_id.as_deref(),
            Some("session-S1"),
            "the deleted row must not be re-pointed at the forked session"
        );
        assert_eq!(
            only.title.as_deref(),
            Some("Doomed Topic"),
            "the deleted row must not gain a [Fork] prefix"
        );
    }

    #[tokio::test]
    async fn fork_session_rejects_unbound_connection() {
        // Without a linked conversation_id the fork row would orphan S1
        // history (no row to point at it). fork_session must refuse early —
        // BEFORE sending the Fork command to the agent, so we don't burn an
        // ACP round-trip on a request we can't persist.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert("c-unbound".into(), fake_connection("c-unbound", None));
        }
        let err = mgr
            .fork_session(&db, "c-unbound", None, None, None)
            .await
            .expect_err("unbound fork must error");
        assert!(
            err.to_string().contains("linked conversation row"),
            "error should mention missing linkage, got: {err}"
        );
    }

    #[tokio::test]
    async fn fork_session_links_unbound_row_from_caller_ids() {
        // Bug #2: a conversation opened from history resumes via `session_id`
        // but its row isn't bound to the connection until the first prompt
        // fires `ConversationLinked`. A fork-send forks BEFORE that prompt, so
        // fork_session must adopt the caller-supplied (conversation_id,
        // folder_id) and succeed — instead of rejecting as unlinked (which is
        // exactly what the user hit forking a conversation opened from history).
        use crate::acp::connection::ConnectionCommand;
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-relink").await;
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("History".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();

        // A connection with NO linked conversation_id — mirrors a fresh resume
        // of a historical conversation that hasn't sent a prompt yet.
        let (tx, mut rx) = mpsc::channel::<ConnectionCommand>(4);
        let mut state = SessionState::new(
            "c-relink".to_string(),
            AgentType::ClaudeCode,
            None,
            "test-window".to_string(),
            None,
        );
        state.conversation_id = None;
        state.status = ConnectionStatus::Connected;
        let conn = AgentConnection {
            id: "c-relink".to_string(),
            agent_type: AgentType::ClaudeCode,
            owner_window_label: "test-window".to_string(),
            cmd_tx: tx,
            handshake: tokio_util::sync::CancellationToken::new(),
            state: Arc::new(RwLock::new(state)),
            emitter: EventEmitter::Noop,
            prompt_lock: Arc::new(tokio::sync::Mutex::new(())),
            config_fingerprint: String::new(),
            last_observed_fingerprint: String::new(),
            child_pid: Arc::new(std::sync::atomic::AtomicU32::new(0)),
        };
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert("c-relink".to_string(), conn);
        }
        let join = tokio::spawn(async move {
            while let Some(cmd) = rx.recv().await {
                if let ConnectionCommand::Fork { reply, .. } = cmd {
                    let _ = reply.send(Ok(crate::acp::types::ForkProtocolResult {
                        forked_session_id: "session-S2".to_string(),
                        original_session_id: "session-S1".to_string(),
                    }));
                    return;
                }
            }
        });

        let result = mgr
            .fork_session(&db, "c-relink", Some(pre.id), Some(folder_id), None)
            .await
            .expect("fork must link the unbound row from caller ids and succeed");
        let _ = join.await;

        assert_eq!(result.forked_session_id, "session-S2");
        // The row the caller named keeps the pre-fork S1 history...
        let original = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(original.external_id.as_deref(), Some("session-S1"));
        assert_eq!(original.title.as_deref(), Some("History"));
        // ...a new `[Fork]` row holds S2...
        let fork = conversation_service::get_by_id(&db.conn, result.forked_conversation_id)
            .await
            .unwrap();
        assert_eq!(fork.external_id.as_deref(), Some("session-S2"));
        assert_eq!(fork.title.as_deref(), Some("[Fork] History"));
        // ...and the connection, which now runs S2, is linked to the fork.
        let linked = mgr.get_state("c-relink").await.expect("connection exists");
        assert_eq!(linked.read().await.conversation_id, Some(fork.id));
    }

    // --- wait_for_session_options polling ----------------------------------
    //
    // These tests exercise the probe's wait loop directly by hand-seeding
    // `SessionState` on an injected connection. They avoid spawning a real
    // agent (which is what `probe_agent_options` itself would do) — the goal
    // is to lock in the three behaviors the public API depends on:
    //   1. ready+grace → Ok(snapshot) reflecting current state
    //   2. never-ready within timeout → Err(ProbeTimedOut), not Ok(empty)
    //   3. selectors_ready=true with empty options → Ok(empty snapshot)

    use crate::acp::types::{
        SessionConfigKindInfo, SessionConfigOptionInfo, SessionConfigSelectInfo, SessionModeInfo,
        SessionModeStateInfo,
    };

    use crate::acp::delegation::spawner::InheritedMode;

    /// #1119：同一种智能体、模式在可选列表里，才沿用父会话的模式。
    #[test]
    fn inheritable_parent_mode_only_for_same_agent_and_known_mode() {
        let mut parent = crate::acp::session_state::SessionState::new(
            "parent".into(),
            AgentType::ClaudeCode,
            None,
            "main".into(),
            None,
        );
        // 还没报过模式
        assert_eq!(
            inheritable_parent_mode(&parent, AgentType::ClaudeCode),
            None
        );
        parent.modes = Some(sample_modes());
        parent.current_mode = Some("default".into());
        assert_eq!(
            inheritable_parent_mode(&parent, AgentType::ClaudeCode),
            Some(InheritedMode::Session("default".into()))
        );
        // 不同的智能体，模式 id 对不上
        assert_eq!(inheritable_parent_mode(&parent, AgentType::Codex), None);
        // 当前模式不在可选列表里
        parent.current_mode = Some("gone".into());
        assert_eq!(
            inheritable_parent_mode(&parent, AgentType::ClaudeCode),
            None
        );
    }

    /// #1119：模式走配置项 `mode`、没报会话模式列表的智能体（Kiro、Hermes 这类），
    /// 同一种智能体也要沿用父会话配置项里的模式。
    #[test]
    fn inheritable_parent_mode_reads_mode_config_option() {
        let mut parent = crate::acp::session_state::SessionState::new(
            "parent".into(),
            AgentType::Kiro,
            None,
            "main".into(),
            None,
        );
        parent.config_options = Some(vec![mode_config_option("kiro_default")]);
        assert_eq!(
            inheritable_parent_mode(&parent, AgentType::Kiro),
            Some(InheritedMode::ConfigOption("kiro_default".into()))
        );
        // 不同的智能体不沿用
        assert_eq!(
            inheritable_parent_mode(&parent, AgentType::ClaudeCode),
            None
        );
        // 当前值不在可选项里
        parent.config_options = Some(vec![mode_config_option("gone")]);
        assert_eq!(inheritable_parent_mode(&parent, AgentType::Kiro), None);
    }

    fn mode_config_option(current: &str) -> SessionConfigOptionInfo {
        let opt = |v: &str| crate::acp::types::SessionConfigSelectOptionInfo {
            value: v.into(),
            name: v.into(),
            description: None,
        };
        SessionConfigOptionInfo {
            id: "mode".into(),
            name: "Mode".into(),
            description: None,
            category: Some("mode".into()),
            kind: SessionConfigKindInfo::Select(SessionConfigSelectInfo {
                current_value: current.into(),
                options: vec![opt("kiro_default"), opt("kiro_planner")],
                groups: vec![],
            }),
            recommended_value: None,
        }
    }

    fn sample_modes() -> SessionModeStateInfo {
        SessionModeStateInfo {
            current_mode_id: "default".into(),
            available_modes: vec![
                SessionModeInfo {
                    id: "default".into(),
                    name: "Default".into(),
                    description: None,
                },
                SessionModeInfo {
                    id: "yolo".into(),
                    name: "YOLO".into(),
                    description: None,
                },
            ],
        }
    }

    fn sample_config_options() -> Vec<SessionConfigOptionInfo> {
        vec![SessionConfigOptionInfo {
            id: "model".into(),
            name: "Model".into(),
            description: None,
            category: None,
            kind: SessionConfigKindInfo::Select(SessionConfigSelectInfo {
                current_value: "sonnet".into(),
                options: vec![],
                groups: vec![],
            }),
            recommended_value: None,
        }]
    }

    #[tokio::test]
    async fn wait_for_session_options_returns_snapshot_after_ready_plus_grace() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection(
            "probe-1",
            crate::models::agent::AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        // Seed the state the probe is waiting on. Done BEFORE the wait
        // starts so the very first poll already sees ready=true and only
        // the 500 ms grace period gates the return.
        {
            let state = mgr.get_state("probe-1").await.expect("state");
            let mut s = state.write().await;
            s.modes = Some(sample_modes());
            s.config_options = Some(sample_config_options());
            s.selectors_ready = true;
        }

        let start = std::time::Instant::now();
        let snapshot = mgr
            .wait_for_session_options("probe-1", Duration::from_secs(2))
            .await
            .expect("ready+grace path must return Ok");
        let elapsed = start.elapsed();

        assert!(
            elapsed >= Duration::from_millis(450),
            "expected ~500ms grace, observed {elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_millis(1500),
            "should NOT wait the full 2s timeout, observed {elapsed:?}"
        );
        assert_eq!(snapshot.config_options.len(), 1);
        assert!(snapshot.modes.is_some());
    }

    #[tokio::test]
    async fn wait_for_session_options_times_out_when_selectors_never_ready() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection(
            "probe-2",
            crate::models::agent::AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        // Critical guarantee: even though `config_options` is `Some(...)`,
        // because `selectors_ready` is still false, the wait MUST timeout
        // and return Err — never Ok(empty) which would mislead the UI.
        {
            let state = mgr.get_state("probe-2").await.expect("state");
            let mut s = state.write().await;
            s.config_options = Some(vec![]);
            s.selectors_ready = false;
        }

        let err = mgr
            .wait_for_session_options("probe-2", Duration::from_millis(300))
            .await
            .expect_err("timeout path must return Err");
        assert!(
            matches!(err, AcpError::ProbeTimedOut),
            "expected ProbeTimedOut, got {err:?}"
        );
        assert_eq!(err.code(), Some("probe_timed_out"));
    }

    #[tokio::test]
    async fn wait_for_session_options_returns_empty_when_ready_with_no_options() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection(
            "probe-3",
            crate::models::agent::AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        // Real outcome the UI renders as "agent has nothing to configure":
        // selectors_ready=true, modes=None, config_options=None. Must
        // succeed, not error — this is the path that distinguishes a
        // legitimately empty agent from an unresponsive one.
        {
            let state = mgr.get_state("probe-3").await.expect("state");
            let mut s = state.write().await;
            s.modes = None;
            s.config_options = None;
            s.selectors_ready = true;
        }

        let snapshot = mgr
            .wait_for_session_options("probe-3", Duration::from_secs(2))
            .await
            .expect("ready-empty path must return Ok, not Err");
        assert!(snapshot.modes.is_none());
        assert!(snapshot.config_options.is_empty());
    }

    #[tokio::test]
    async fn wait_for_session_options_unknown_connection_errors_immediately() {
        let mgr = ConnectionManager::new();
        let err = mgr
            .wait_for_session_options("does-not-exist", Duration::from_secs(5))
            .await
            .expect_err("missing connection must error");
        assert!(
            matches!(err, AcpError::ConnectionNotFound(_)),
            "expected ConnectionNotFound, got {err:?}"
        );
    }

    #[tokio::test]
    async fn apply_event_error_populates_last_error_snapshot() {
        // Directly drives SessionState::apply_event to assert the Error
        // arm now writes `last_error` (rather than being a no-op as it
        // was before). The probe path reads this to surface the
        // agent's own error message after cleanup runs.
        use crate::acp::session_state::SessionState;
        let mut s = SessionState::new(
            "c1".into(),
            crate::models::agent::AgentType::ClaudeCode,
            None,
            "test-window".into(),
            None,
        );
        assert!(s.last_error.is_none(), "fresh state has no error");

        s.apply_event(&AcpEvent::Error {
            message: "agent exploded".into(),
            agent_type: "claude_code".into(),
            code: Some("sdk_not_installed".into()),
            details: None,
            terminal: true,
        });
        let captured = s.last_error.as_ref().expect("error must be captured");
        assert_eq!(captured.message, "agent exploded");
        assert_eq!(captured.code.as_deref(), Some("sdk_not_installed"));

        // A second Error event overwrites — `last_error` is "latest",
        // not "first". Keeps post-mortem reads aligned with what the
        // user most recently observed on the event channel.
        s.apply_event(&AcpEvent::Error {
            message: "second failure".into(),
            agent_type: "claude_code".into(),
            code: None,
            details: None,
            terminal: true,
        });
        let captured = s.last_error.as_ref().unwrap();
        assert_eq!(captured.message, "second failure");
        assert!(captured.code.is_none());
    }

    // --- live feedback: submit gate + consume drain --------------------

    /// Make a test connection feedback-capable AND mid-turn (the happy state).
    async fn mark_feedback_ready(mgr: &ConnectionManager, conn_id: &str) {
        let state = mgr.get_state(conn_id).await.unwrap();
        let mut s = state.write().await;
        s.feedback_tool_available = true;
        s.turn_in_flight = true;
    }

    async fn set_feedback_tool_available(mgr: &ConnectionManager, conn_id: &str) {
        let state = mgr.get_state(conn_id).await.unwrap();
        state.write().await.feedback_tool_available = true;
    }

    #[tokio::test]
    async fn submit_feedback_rejected_when_tool_unavailable() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        // feedback_tool_available defaults false: the agent never got the tool
        // (e.g. its session started before the feature was enabled), even mid-turn.
        let state = mgr.get_state("c1").await.unwrap();
        state.write().await.turn_in_flight = true;
        let err = mgr.submit_feedback("c1", "note".into(), None).await.unwrap_err();
        assert!(matches!(err, AcpError::FeedbackDisabled));
        assert!(state.read().await.feedback.is_empty());
    }

    #[tokio::test]
    async fn submit_feedback_rejected_when_no_turn_in_flight() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        // Tool available but no turn in flight → nothing to steer.
        set_feedback_tool_available(&mgr, "c1").await;
        let err = mgr.submit_feedback("c1", "note".into(), None).await.unwrap_err();
        assert!(matches!(err, AcpError::NoActiveTurn));
        // And nothing was appended.
        let state = mgr.get_state("c1").await.unwrap();
        assert!(state.read().await.feedback.is_empty());
    }

    /// #1993：插话也记成用户亲自发话；调度员的插话（带「〔来自调度员〕」开头）不记；
    /// 没送进去的不记。
    #[tokio::test]
    async fn a_steer_is_recorded_as_direct_user() {
        use crate::commands::dispatch_tools::FROM_DISPATCHER;
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        set_feedback_tool_available(&mgr, "c1").await;
        let state = mgr.get_state("c1").await.unwrap();
        // 没有在跑的一轮：插话被拒，不记。
        assert!(mgr
            .submit_feedback("c1", "顺便改下文案".into(), None)
            .await
            .is_err());
        assert_eq!(state.read().await.last_direct_user_at, None);
        state.write().await.turn_in_flight = true;
        mgr.submit_feedback("c1", format!("{FROM_DISPATCHER}\n先别动数据库"), None)
            .await
            .unwrap();
        assert_eq!(state.read().await.last_direct_user_at, None);
        let before = chrono::Utc::now();
        mgr.submit_feedback("c1", "  顺便改下文案  ".into(), None)
            .await
            .unwrap();
        let s = state.read().await;
        assert!(s.last_direct_user_at.is_some_and(|at| at >= before));
        assert_eq!(s.last_direct_user_excerpt.as_deref(), Some("顺便改下文案"));
    }

    #[tokio::test]
    async fn submit_feedback_missing_connection_errors() {
        let mgr = ConnectionManager::new();
        let err = mgr
            .submit_feedback("nope", "note".into(), None)
            .await
            .unwrap_err();
        assert!(matches!(err, AcpError::ConnectionNotFound(_)));
    }

    #[tokio::test]
    async fn submit_feedback_appends_when_turn_in_flight() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_feedback_ready(&mgr, "c1").await;
        let item = mgr
            .submit_feedback("c1", "  use UserService  ".into(), None)
            .await
            .unwrap();
        assert_eq!(item.status, FeedbackStatus::Pending);
        // Stored text is trimmed.
        assert_eq!(item.text, "use UserService");
        let state = mgr.get_state("c1").await.unwrap();
        let s = state.read().await;
        assert_eq!(s.feedback.len(), 1);
        assert_eq!(s.feedback[0].text, "use UserService");
    }

    #[tokio::test]
    async fn submit_feedback_rejects_empty_and_oversized() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_feedback_ready(&mgr, "c1").await;
        // Empty / whitespace-only → rejected, nothing appended.
        for empty in ["", "   ", "\n\t "] {
            let err = mgr.submit_feedback("c1", empty.into(), None).await.unwrap_err();
            assert!(matches!(err, AcpError::InvalidFeedback(_)));
        }
        // Oversized → rejected.
        let huge = "x".repeat(MAX_FEEDBACK_CHARS + 1);
        let err = mgr.submit_feedback("c1", huge, None).await.unwrap_err();
        assert!(matches!(err, AcpError::InvalidFeedback(_)));
        // Exactly at the bound is accepted.
        let at_bound = "y".repeat(MAX_FEEDBACK_CHARS);
        assert!(mgr.submit_feedback("c1", at_bound, None).await.is_ok());
        let state = mgr.get_state("c1").await.unwrap();
        assert_eq!(state.read().await.feedback.len(), 1, "only the valid note stuck");
    }

    // --- native steering (push channel) ----------------------------------

    async fn mark_native_steering_ready(mgr: &ConnectionManager, conn_id: &str) {
        let state = mgr.get_state(conn_id).await.unwrap();
        let mut s = state.write().await;
        s.native_steering_available = true;
        s.turn_in_flight = true;
    }

    /// Play the connection loop's role: receive one `Steer` command and reply
    /// the given outcome. Returns the blocks the command carried.
    fn answer_steer(
        mut rx: tokio::sync::mpsc::Receiver<ConnectionCommand>,
        outcome: Result<SteerOutcome, AcpError>,
    ) -> tokio::task::JoinHandle<Vec<PromptInputBlock>> {
        tokio::spawn(async move {
            match rx.recv().await {
                Some(ConnectionCommand::Steer { blocks, reply }) => {
                    let _ = reply.send(outcome);
                    blocks
                }
                _ => panic!("expected a Steer command"),
            }
        })
    }

    /// [`answer_steer`] for a test that submits more than once: answers `n`
    /// Steer commands with the same outcome. The loop is what makes concurrent
    /// submits resolvable — each waits on its own reply channel, so a
    /// single-shot answerer would leave the second one hanging.
    /// Takes a bare [`SteerOutcome`] (which is `Copy`) rather than the
    /// `Result` [`answer_steer`] accepts, because `AcpError` is not `Clone` and
    /// a repeated answerer has to hand out the same value more than once. No
    /// caller needs a repeated FAILURE.
    fn answer_steer_n(
        mut rx: tokio::sync::mpsc::Receiver<ConnectionCommand>,
        outcome: SteerOutcome,
        n: usize,
    ) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            for _ in 0..n {
                match rx.recv().await {
                    Some(ConnectionCommand::Steer { reply, .. }) => {
                        let _ = reply.send(Ok(outcome));
                    }
                    _ => panic!("expected a Steer command"),
                }
            }
        })
    }

    /// The note's instant must precede the injection reaching the agent. The
    /// adapter hands the text to the agent BEFORE it answers `injected`, so the
    /// agent can write its own transcript copy of the message while this call
    /// is still awaiting that answer. A note stamped on the way back would
    /// postdate the copy it caused, and the frontend — which folds a persisted
    /// copy away only when it postdates the injection, so that the same words
    /// sent in an earlier round are never hidden — would show the message both
    /// as a transcript turn and as a live one.
    #[tokio::test]
    async fn native_submit_stamps_the_note_before_the_agent_can_see_it() {
        let mgr = ConnectionManager::new();
        let mut rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        // Stand in for the adapter: note when the injection reached it (the
        // earliest instant the agent could record the message), then dawdle
        // before answering, as a real round-trip does.
        let fake_loop = tokio::spawn(async move {
            match rx.recv().await {
                Some(ConnectionCommand::Steer { reply, .. }) => {
                    let seen_by_agent = chrono::Utc::now();
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                    let _ = reply.send(Ok(SteerOutcome::Injected));
                    seen_by_agent
                }
                _ => panic!("expected a Steer command"),
            }
        });

        let item = mgr
            .submit_feedback("c1", "use the other API".into(), None)
            .await
            .unwrap();
        let seen_by_agent = fake_loop.await.unwrap();
        assert!(
            item.created_at <= seen_by_agent,
            "created_at ({}) must precede the injection reaching the agent ({})",
            item.created_at,
            seen_by_agent
        );
    }

    #[tokio::test]
    async fn native_submit_injected_records_delivered_and_pull_stays_empty() {
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        // The pull tool coexists by design — and must see NOTHING (the
        // no-double-delivery invariant: native notes are Delivered from birth,
        // `read_pending_feedback` only returns Pending).
        set_feedback_tool_available(&mgr, "c1").await;
        let fake_loop = answer_steer(rx, Ok(SteerOutcome::Injected));

        let item = mgr.submit_feedback("c1", "  ship it  ".into(), None).await.unwrap();
        assert_eq!(item.status, FeedbackStatus::Delivered);
        assert!(item.delivered_at.is_some());
        assert_eq!(item.text, "ship it");
        // The wire carried the trimmed text as a single block (a blocks-less
        // submit stays byte-identical to the historical text-only steer).
        assert_eq!(
            fake_loop.await.unwrap(),
            vec![PromptInputBlock::Text {
                text: "ship it".into()
            }]
        );
        // ...and so does the NOTE: a text-only steer records no block list, so
        // every consumer keeps rendering it from `text` alone. This is the
        // half that keeps the attachment support below from changing the
        // historical path.
        assert_eq!(item.blocks, None);

        let state = mgr.get_state("c1").await.unwrap();
        {
            let s = state.read().await;
            assert_eq!(s.feedback.len(), 1);
            assert_eq!(s.feedback[0].status, FeedbackStatus::Delivered);
            assert!(s.native_steering_available, "injected must not downgrade");
        }
        assert!(
            mgr.read_pending_feedback("c1").await.is_empty(),
            "a check_user_feedback pull must never re-deliver a natively-injected note"
        );
    }

    #[tokio::test]
    async fn native_submit_with_blocks_carries_the_draft_and_records_the_text() {
        // A draft with an image attachment steers as its full block list (the
        // wire payload) while the recorded note's `text` stays the display
        // form. The note ALSO carries the projected blocks, because `text` is
        // what the composer collapsed the attachment into: without them the
        // live transcript renders a sentence about an image where the image
        // should be, and only a reload (which reads the agent's own copy) puts
        // it back. Projection matches an ordinary prompt's `user_message`.
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        let fake_loop = answer_steer(rx, Ok(SteerOutcome::Injected));

        let draft = vec![
            PromptInputBlock::Text {
                text: "make it match this mock".into(),
            },
            PromptInputBlock::Image {
                data: "aGk=".into(),
                mime_type: "image/png".into(),
                uri: None,
            },
        ];
        let item = mgr
            .submit_feedback("c1", "make it match this mock".into(), Some(draft.clone()))
            .await
            .unwrap();
        assert_eq!(item.status, FeedbackStatus::Delivered);
        assert_eq!(item.text, "make it match this mock");
        // The note carries the image, so the live transcript can render it at
        // the point the user sent it rather than waiting for a reload.
        assert_eq!(
            item.blocks,
            Some(vec![
                crate::acp::types::UserMessageBlock::Text {
                    text: "make it match this mock".into()
                },
                crate::acp::types::UserMessageBlock::Image {
                    data: "aGk=".into(),
                    mime_type: "image/png".into(),
                },
            ])
        );
        // The wire carried the caller's blocks verbatim, attachment included.
        assert_eq!(fake_loop.await.unwrap(), draft);
    }

    #[tokio::test]
    async fn a_draft_that_projects_to_text_alone_records_no_block_list() {
        // `blocks` means "this note carried more than its text". A draft whose
        // projection is text-only says nothing `text` does not, so recording a
        // list for it would put one on a note the field's contract calls
        // text-only — and the frontend would key its dedup on that list.
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        let fake_loop = answer_steer(rx, Ok(SteerOutcome::Injected));

        let item = mgr
            .submit_feedback(
                "c1",
                "just words".into(),
                Some(vec![PromptInputBlock::Text {
                    text: "just words".into(),
                }]),
            )
            .await
            .unwrap();

        assert_eq!(item.blocks, None);
        // The wire still carried what the caller sent — only the RECORD is
        // trimmed, so the agent's input is untouched.
        assert_eq!(
            fake_loop.await.unwrap(),
            vec![PromptInputBlock::Text {
                text: "just words".into()
            }]
        );
    }

    #[tokio::test]
    async fn steer_attachments_past_the_per_turn_budget_are_not_retained() {
        // The budget guards what OUTLIVES the event: `SessionState.feedback`,
        // which every snapshot is rebuilt from. So it is enforced at the append
        // — the single authorized writer, where the check and the push share
        // one critical section — not at the submit site, where a read, an agent
        // round-trip and a write would let two concurrent steers both pass it.
        //
        // Past the budget the note still DELIVERS and the event still carries
        // its blocks to whoever is attached right now; only the retained copy
        // drops them, so a reconnect renders it from `text` like any text-only
        // steer.
        //
        // One steer alone can no longer pass the budget: a message whose
        // images exceed the agent's message cap
        // (`prompt_hydration::PROMPT_IMAGES_MAX_ENCODED_BYTES`, under this
        // budget) is refused before it is sent. So it takes two in one turn,
        // each under that cap, that pass the budget together.
        let mgr = ConnectionManager::new();
        let mut rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        let fake_loop = tokio::spawn(async move {
            let mut sent = Vec::new();
            for _ in 0..2 {
                match rx.recv().await {
                    Some(ConnectionCommand::Steer { blocks, reply }) => {
                        let _ = reply.send(Ok(SteerOutcome::Injected));
                        sent.push(blocks);
                    }
                    _ => panic!("expected a Steer command"),
                }
            }
            sent
        });

        // Two thirds of the budget each: the first fits, the second does not.
        let size = (MAX_FEEDBACK_ATTACHMENT_BYTES_PER_TURN / 3) * 2;
        let image = || {
            Some(vec![PromptInputBlock::Image {
                data: "A".repeat(size),
                mime_type: "image/png".into(),
                uri: None,
            }])
        };
        let first = mgr
            .submit_feedback("c1", "first screenshot".into(), image())
            .await
            .unwrap();
        let second = mgr
            .submit_feedback("c1", "one screenshot too many".into(), image())
            .await
            .unwrap();

        assert_eq!(first.status, FeedbackStatus::Delivered);
        assert_eq!(
            second.status,
            FeedbackStatus::Delivered,
            "over budget is not a rejection — the agent already has the content"
        );

        // The RETAINED note is the one that had to shed the attachment.
        let state = mgr.get_state("c1").await.unwrap();
        {
            let s = state.read().await;
            assert_eq!(s.feedback.len(), 2);
            assert!(s.feedback[0].blocks.is_some(), "the first one fits");
            assert_eq!(
                s.feedback[1].blocks, None,
                "an over-budget attachment must not be kept for the turn"
            );
            assert_eq!(s.feedback[1].text, "one screenshot too many");
        }

        // And the wire was never trimmed: the budget governs what codeg KEEPS,
        // not what the agent receives.
        let sent = fake_loop.await.unwrap();
        assert!(matches!(
            sent[1].as_slice(),
            [PromptInputBlock::Image { data, .. }] if data.len() == size
        ));
    }

    #[tokio::test]
    async fn concurrent_over_budget_steers_cannot_both_be_retained() {
        // The interleaving a submit-site check could not stop: two steers whose
        // attachments each fit the budget alone but not together. The append is
        // serialized by the state write lock, so the second one sees the first
        // already retained and sheds its own blocks.
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        let fake_loop = answer_steer_n(rx, SteerOutcome::Injected, 2);

        // Two thirds of the budget each: either alone is admissible, the pair
        // is not.
        let half = "A".repeat((MAX_FEEDBACK_ATTACHMENT_BYTES_PER_TURN / 3) * 2);
        let shot = |text: &str| {
            let data = half.clone();
            let text = text.to_string();
            let mgr = &mgr;
            async move {
                mgr.submit_feedback(
                    "c1",
                    text,
                    Some(vec![PromptInputBlock::Image {
                        data,
                        mime_type: "image/png".into(),
                        uri: None,
                    }]),
                )
                .await
                .unwrap()
            }
        };
        let (a, b) = tokio::join!(shot("first"), shot("second"));
        assert_eq!(a.status, FeedbackStatus::Delivered);
        assert_eq!(b.status, FeedbackStatus::Delivered);
        fake_loop.await.unwrap();

        let state = mgr.get_state("c1").await.unwrap();
        let s = state.read().await;
        assert_eq!(s.feedback.len(), 2, "both notes are still recorded");
        let retained: usize = s
            .feedback
            .iter()
            .filter_map(|f| f.blocks.as_deref())
            .map(crate::acp::feedback::attachment_bytes)
            .sum();
        assert!(
            retained <= MAX_FEEDBACK_ATTACHMENT_BYTES_PER_TURN,
            "the aggregate bound holds across concurrent steers: retained={retained}"
        );
        assert_eq!(
            s.feedback.iter().filter(|f| f.blocks.is_some()).count(),
            1,
            "exactly one of the pair keeps its attachment"
        );
    }

    #[test]
    fn a_steer_admitted_against_one_turn_does_not_ride_the_next_one() {
        // The guard `submit_feedback_native` applies across attachment
        // hydration — the one await between admission and the enqueue. The
        // loop's idle arm covers "the turn ended"; only this covers "the next
        // turn started", which would otherwise have the loop inject the note
        // into a turn the user never aimed at.
        //
        // Same turn throughout — the overwhelmingly common case.
        assert!(!steered_turn_changed(3, true, 3));
        // The turn ended and a NEW one started: still in flight, so the flag
        // alone says nothing. This is the case nothing else catches.
        assert!(steered_turn_changed(3, true, 4));
        // The turn simply ended (the loop's idle arm would also catch this).
        assert!(steered_turn_changed(3, false, 4));
        // A repeat `TurnComplete` double-counts; only inequality is read, so
        // the verdict is the same.
        assert!(steered_turn_changed(3, true, 5));
        // First turn of a connection: the counter starts at zero and carries
        // identity from the very first turn, with no "unknown" window.
        assert!(!steered_turn_changed(0, true, 0));
        assert!(steered_turn_changed(0, true, 1));
    }

    #[tokio::test]
    async fn turn_complete_moves_the_turn_identity_the_steer_guard_reads() {
        // The guard above is only as good as the counter under it: prove
        // `TurnComplete` — the single production clear of `turn_in_flight` —
        // is what moves it, so "the turn I was admitted against is over" is
        // observable even once a NEXT turn has set the flag again.
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let state = mgr.get_state("c1").await.unwrap();
        let admitted = {
            let mut s = state.write().await;
            s.turn_in_flight = true;
            s.turns_completed
        };
        state.write().await.apply_event(&AcpEvent::TurnComplete {
            session_id: "ext".into(),
            stop_reason: "end_turn".into(),
            agent_type: "claude_code".into(),
        });
        // A next turn re-sets the flag, exactly as `send_prompt_inner` does.
        state.write().await.turn_in_flight = true;

        let s = state.read().await;
        assert!(
            steered_turn_changed(admitted, s.turn_in_flight, s.turns_completed),
            "an in-flight flag that belongs to the NEXT turn must not read as the admitted one"
        );
    }

    #[tokio::test]
    async fn pull_submit_with_blocks_rejects_instead_of_dropping_attachments() {
        // The pull tool delivers plain text, so a blocks-bearing note on a
        // pull-only session (native downgraded mid-race) must reject with
        // NoActiveTurn — the caller's queue fallback re-routes the whole
        // draft — rather than deliver the text and silently drop the image.
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_feedback_ready(&mgr, "c1").await;
        let draft = vec![PromptInputBlock::Image {
            data: "aGk=".into(),
            mime_type: "image/png".into(),
            uri: None,
        }];
        let err = mgr
            .submit_feedback("c1", "1 attachment".into(), Some(draft))
            .await
            .unwrap_err();
        assert!(matches!(err, AcpError::NoActiveTurn));
        // Nothing recorded: the content is still draft-owned.
        let state = mgr.get_state("c1").await.unwrap();
        assert!(state.read().await.feedback.is_empty());
        assert!(mgr.read_pending_feedback("c1").await.is_empty());
    }

    #[tokio::test]
    async fn native_submit_prompt_required_maps_to_no_active_turn_and_records_nothing() {
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        let fake_loop = answer_steer(rx, Ok(SteerOutcome::PromptRequired));

        let err = mgr.submit_feedback("c1", "note".into(), None).await.unwrap_err();
        assert!(matches!(err, AcpError::NoActiveTurn));
        let _ = fake_loop.await;

        let state = mgr.get_state("c1").await.unwrap();
        let s = state.read().await;
        // Content was NOT consumed (honored opt-in): nothing recorded, and the
        // channel stays native — the caller resubmits as a normal prompt.
        assert!(s.feedback.is_empty());
        assert!(s.native_steering_available);
    }

    async fn open_permission_card(mgr: &ConnectionManager, conn_id: &str) {
        use crate::acp::session_state::PendingPermissionState;
        let state = mgr.get_state(conn_id).await.unwrap();
        state.write().await.pending_permission = Some(PendingPermissionState {
            request_id: "req-1".into(),
            tool_call_id: "tc-1".into(),
            tool_call: serde_json::json!({ "toolCallId": "tc-1", "title": "touch x" }),
            options: vec![],
            created_at: chrono::Utc::now(),
            queued: 0,
        });
    }

    /// codex aborts the turn on an approval's `cancel` answer and drops a note
    /// injected while the card was open, so the note is not steered: it gets
    /// the reroute an ended turn gets, and nothing reaches the loop.
    #[tokio::test]
    async fn native_codex_submit_under_an_open_permission_card_takes_the_queue() {
        let mgr = ConnectionManager::new();
        let mut rx = mgr
            .insert_test_connection_live("c1", AgentType::Codex, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        open_permission_card(&mgr, "c1").await;

        // Bounded: without the rule the submit would wait forever on a steer
        // reply nobody sends, and the test should fail rather than hang.
        let err = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            mgr.submit_feedback("c1", "do it the other way".into(), None),
        )
        .await
        .expect("the submit must not wait on a steer")
        .unwrap_err();
        assert!(matches!(err, AcpError::NoActiveTurn), "{err:?}");
        assert!(
            matches!(
                rx.try_recv(),
                Err(tokio::sync::mpsc::error::TryRecvError::Empty)
            ),
            "no steer may go out while the card is open"
        );
        let state = mgr.get_state("c1").await.unwrap();
        let s = state.read().await;
        assert!(s.feedback.is_empty());
        assert!(s.native_steering_available, "the channel stays native");
    }

    /// Once the card is answered, codex steers again.
    #[tokio::test]
    async fn native_codex_submit_steers_once_no_card_is_open() {
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::Codex, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        open_permission_card(&mgr, "c1").await;
        mgr.get_state("c1")
            .await
            .unwrap()
            .write()
            .await
            .pending_permission = None;
        let fake_loop = answer_steer(rx, Ok(SteerOutcome::Injected));

        let item = mgr
            .submit_feedback("c1", "ship it".into(), None)
            .await
            .unwrap();
        assert_eq!(item.status, FeedbackStatus::Delivered);
        assert_eq!(
            fake_loop.await.unwrap(),
            vec![PromptInputBlock::Text {
                text: "ship it".into()
            }]
        );
    }

    /// The rule is codex's: Claude Code keeps steering through an open card.
    #[tokio::test]
    async fn native_claude_submit_still_steers_under_an_open_permission_card() {
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        open_permission_card(&mgr, "c1").await;
        let fake_loop = answer_steer(rx, Ok(SteerOutcome::Injected));

        let item = mgr
            .submit_feedback("c1", "note".into(), None)
            .await
            .unwrap();
        assert_eq!(item.status, FeedbackStatus::Delivered);
        let _ = fake_loop.await;
    }

    #[tokio::test]
    async fn native_submit_started_new_turn_records_delivered_and_downgrades_to_pull() {
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        set_feedback_tool_available(&mgr, "c1").await;
        let fake_loop = answer_steer(rx, Ok(SteerOutcome::StartedNewTurn));

        // The adapter ignored the opt-in: content consumed → recorded
        // Delivered (never resent), and the session downgrades to pull.
        let item = mgr.submit_feedback("c1", "note one".into(), None).await.unwrap();
        assert_eq!(item.status, FeedbackStatus::Delivered);
        let _ = fake_loop.await;
        let state = mgr.get_state("c1").await.unwrap();
        assert!(
            !state.read().await.native_steering_available,
            "startedNewTurn must downgrade native steering for the session"
        );

        // The NEXT note rides the pull path: lands Pending, no Steer command
        // (the loop receiver was consumed above — a native attempt would fail
        // on the dead channel, so an Ok(Pending) proves the pull branch ran).
        let second = mgr.submit_feedback("c1", "note two".into(), None).await.unwrap();
        assert_eq!(second.status, FeedbackStatus::Pending);
        let pending = mgr.read_pending_feedback("c1").await;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].text, "note two");
    }

    #[tokio::test]
    async fn native_submit_records_even_when_turn_settles_before_the_reply() {
        // The ungated-emit invariant: the adapter's `injected` reply is
        // authoritative even if `TurnComplete` lands first. A gated emit here
        // would misreport NoActiveTurn → the frontend would resend the same
        // text as a prompt → duplicate.
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        let state = mgr.get_state("c1").await.unwrap();

        let state_for_loop = state.clone();
        let mut rx = rx;
        let fake_loop = tokio::spawn(async move {
            match rx.recv().await {
                Some(ConnectionCommand::Steer { reply, .. }) => {
                    // The turn settles BETWEEN the injection and the reply.
                    state_for_loop.write().await.turn_in_flight = false;
                    let _ = reply.send(Ok(SteerOutcome::Injected));
                }
                _ => panic!("expected a Steer command"),
            }
        });

        let item = mgr.submit_feedback("c1", "late note".into(), None).await.unwrap();
        assert_eq!(item.status, FeedbackStatus::Delivered);
        let _ = fake_loop.await;
        assert_eq!(state.read().await.feedback.len(), 1);

        // The next turn's UserMessage clears the (turn-scoped) note — the
        // post-turn residue is bounded and harmless.
        state.write().await.apply_event(&AcpEvent::UserMessage {
            message_id: "m-next".into(),
            blocks: Vec::new(),
        });
        assert!(state.read().await.feedback.is_empty());
    }

    #[tokio::test]
    async fn native_submit_records_despite_caller_cancellation() {
        // Cancellation-shield regression, mirroring
        // `fork_persists_despite_caller_cancellation`: once `Steer` is
        // enqueued the adapter may consume the text regardless of caller
        // liveness, so the Delivered record + broadcast must not be tied to
        // the caller's future.
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;

        let (go_tx, go_rx) = tokio::sync::oneshot::channel::<()>();
        let mut rx = rx;
        let fake_loop = tokio::spawn(async move {
            if let Some(ConnectionCommand::Steer { reply, .. }) = rx.recv().await {
                go_rx.await.ok(); // withhold the outcome until the caller is gone
                let _ = reply.send(Ok(SteerOutcome::Injected));
            }
            rx // keep the receiver alive
        });

        // Drive the submit under a short timeout: the shielded task enqueues
        // `Steer` and blocks on the withheld reply; the timeout DROPS this
        // caller future.
        let timed = tokio::time::timeout(
            std::time::Duration::from_millis(100),
            mgr.submit_feedback("c1", "shielded note".into(), None),
        )
        .await;
        assert!(
            timed.is_err(),
            "caller must be dropped before the withheld outcome is delivered"
        );

        // Release the outcome: the DETACHED task records the note anyway.
        go_tx.send(()).ok();
        let _ = fake_loop.await;
        let state = mgr.get_state("c1").await.unwrap();
        let mut recorded = false;
        for _ in 0..200 {
            {
                let s = state.read().await;
                if s.feedback.len() == 1 && s.feedback[0].status == FeedbackStatus::Delivered {
                    recorded = true;
                    break;
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert!(
            recorded,
            "native delivery must be recorded despite caller cancellation"
        );
    }

    #[tokio::test]
    async fn native_only_session_accepts_notes_without_the_pull_tool() {
        // The native channel needs no MCP companion (that's the point):
        // eligibility is channel-aware, not tool-only.
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        // feedback_tool_available stays false.
        let fake_loop = answer_steer(rx, Ok(SteerOutcome::Injected));
        let item = mgr.submit_feedback("c1", "no tool needed".into(), None).await.unwrap();
        assert_eq!(item.status, FeedbackStatus::Delivered);
        let _ = fake_loop.await;
    }

    // --- ask_user_question: register / answer / cancel -------------------

    fn q_spec() -> Vec<QuestionSpec> {
        vec![crate::acp::question::QuestionSpec {
            id: "qa".into(),
            question: "Which approach?".into(),
            header: "Approach".into(),
            multi_select: false,
            options: vec![
                crate::acp::question::QuestionOption {
                    label: "A".into(),
                    description: String::new(),
                },
                crate::acp::question::QuestionOption {
                    label: "B".into(),
                    description: String::new(),
                },
            ],
            is_secret: false,
            allow_other: true,
        }]
    }

    #[tokio::test]
    async fn register_then_answer_question_resolves_and_clears() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("cq", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let reg = mgr
            .register_question("cq", q_spec())
            .await
            .expect("registered");
        // SessionState reflects the pending question for snapshot recovery.
        assert!(mgr
            .get_state("cq")
            .await
            .unwrap()
            .read()
            .await
            .pending_question
            .is_some());

        let answer = crate::acp::question::QuestionAnswer {
            answers: vec![crate::acp::question::QuestionAnswerItem {
                question_id: "qa".into(),
                labels: vec!["A".into()],
            }],
            declined: false,
        };
        mgr.answer_question("cq", &reg.question_id, answer)
            .await
            .unwrap();

        // The blocked listener's receiver resolves with the self-describing
        // outcome (question text joined in).
        let outcome = reg.answer_rx.await.expect("answer delivered");
        assert!(!outcome.declined);
        assert_eq!(outcome.answers.len(), 1);
        assert_eq!(outcome.answers[0].question, "Which approach?");
        assert_eq!(outcome.answers[0].selected, vec!["A".to_string()]);
        // pending_question cleared after resolve.
        assert!(mgr
            .get_state("cq")
            .await
            .unwrap()
            .read()
            .await
            .pending_question
            .is_none());

        // Idempotent: answering an already-resolved id is a no-op success.
        mgr.answer_question("cq", &reg.question_id, Default::default())
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn cancel_question_clears_and_drops_sender() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("cqx", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let reg = mgr.register_question("cqx", q_spec()).await.unwrap();
        mgr.cancel_question("cqx", &reg.question_id).await;
        // Dropping the sender surfaces to the parked listener as a recv error
        // (which it renders as a declined outcome).
        assert!(reg.answer_rx.await.is_err());
        assert!(mgr
            .get_state("cqx")
            .await
            .unwrap()
            .read()
            .await
            .pending_question
            .is_none());
    }

    #[tokio::test]
    async fn cancel_questions_by_parent_drops_only_matching_connection() {
        // The run_connection teardown guard sweeps a tearing-down connection's
        // parked ask without touching other connections' pending questions.
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("ca", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mgr.insert_test_connection("cb", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let reg_a = mgr.register_question("ca", q_spec()).await.unwrap();
        let reg_b = mgr.register_question("cb", q_spec()).await.unwrap();

        // Tear down only connection "ca".
        mgr.cancel_questions_by_parent("ca").await;

        // ca's parked listener is unblocked (sender dropped → recv error) and its
        // card cleared; cb is untouched.
        assert!(reg_a.answer_rx.await.is_err());
        assert!(mgr
            .get_state("ca")
            .await
            .unwrap()
            .read()
            .await
            .pending_question
            .is_none());
        assert!(mgr
            .get_state("cb")
            .await
            .unwrap()
            .read()
            .await
            .pending_question
            .is_some());

        // cb still resolves normally afterwards.
        mgr.answer_question("cb", &reg_b.question_id, Default::default())
            .await
            .unwrap();
        assert!(reg_b.answer_rx.await.is_ok());
    }

    #[tokio::test]
    async fn register_then_answer_plan_approval_resolves_and_clears() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("pa", AgentType::Grok, None, EventEmitter::Noop)
            .await;
        let reg = mgr
            .register_plan_approval("pa", "call-1".into(), "# Plan\n- step".into())
            .await
            .expect("registered");
        // SessionState reflects the pending approval for snapshot recovery.
        {
            let state = mgr.get_state("pa").await.unwrap();
            let guard = state.read().await;
            let pending = guard.pending_plan_approval.as_ref().expect("pending set");
            assert_eq!(pending.plan_markdown, "# Plan\n- step");
            assert_eq!(pending.tool_call_id, "call-1");
        }

        mgr.answer_plan_approval(
            "pa",
            &reg.approval_id,
            crate::acp::plan_approval::PlanApprovalAnswer {
                decision: crate::acp::plan_approval::PlanApprovalDecision::RequestChanges,
                feedback: Some("use SSE".into()),
            },
        )
        .await
        .unwrap();

        // The blocked ext handler's receiver resolves with the user's decision.
        let got = reg.answer_rx.await.expect("answer delivered");
        assert_eq!(
            got.decision,
            crate::acp::plan_approval::PlanApprovalDecision::RequestChanges
        );
        assert_eq!(got.feedback.as_deref(), Some("use SSE"));
        // pending_plan_approval cleared after resolve.
        assert!(mgr
            .get_state("pa")
            .await
            .unwrap()
            .read()
            .await
            .pending_plan_approval
            .is_none());

        // Idempotent: answering an already-resolved id is a no-op success.
        mgr.answer_plan_approval(
            "pa",
            &reg.approval_id,
            crate::acp::plan_approval::PlanApprovalAnswer {
                decision: crate::acp::plan_approval::PlanApprovalDecision::Approve,
                feedback: None,
            },
        )
        .await
        .unwrap();
    }

    /// Cowork fork（调度员代答）：`try_*` 告诉调用者这次是不是答上了；卡已经被别人
    /// 答掉时是 `false`（调度员据此回 `stale`、不记代答记录）。
    #[tokio::test]
    async fn try_answer_reports_whether_this_answer_landed() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("tq", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let reg = mgr
            .register_question("tq", q_spec())
            .await
            .expect("registered");
        // 用户先在界面上答了。
        mgr.answer_question("tq", &reg.question_id, Default::default())
            .await
            .unwrap();
        let landed = mgr
            .try_answer_question("tq", &reg.question_id, Default::default())
            .await
            .unwrap();
        assert!(!landed);
        let reg = mgr
            .register_question("tq", q_spec())
            .await
            .expect("registered");
        assert!(mgr
            .try_answer_question("tq", &reg.question_id, Default::default())
            .await
            .unwrap());

        let plan = || crate::acp::plan_approval::PlanApprovalAnswer {
            decision: crate::acp::plan_approval::PlanApprovalDecision::Approve,
            feedback: None,
        };
        mgr.insert_test_connection("tp", AgentType::Grok, None, EventEmitter::Noop)
            .await;
        let reg = mgr
            .register_plan_approval("tp", "call-1".into(), "plan".into())
            .await
            .expect("registered");
        assert!(mgr
            .try_answer_plan_approval("tp", &reg.approval_id, plan())
            .await
            .unwrap());
        assert!(!mgr
            .try_answer_plan_approval("tp", &reg.approval_id, plan())
            .await
            .unwrap());
    }

    /// Cowork fork（调度员代答）：`respond_permission_confirmed` 照连接回报的结果说
    /// 答没答上；连接没处理就把命令丢了也算没答上。
    #[tokio::test]
    async fn respond_permission_confirmed_relays_whether_it_landed() {
        use crate::acp::connection::ConnectionCommand;
        let mgr = Arc::new(ConnectionManager::new());
        let mut rx = mgr
            .insert_test_connection_live("rp", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        for (reply_with, expected) in [(Some(true), true), (Some(false), false), (None, false)] {
            let m = mgr.clone();
            let call = tokio::spawn(async move {
                m.respond_permission_confirmed(
                    "rp",
                    "r-1",
                    "allow",
                    PermissionAnswerOrigin::Dispatcher {
                        authorization: "你帮我回".into(),
                    },
                )
                .await
            });
            match rx.recv().await {
                Some(ConnectionCommand::RespondPermission {
                    request_id,
                    reply: Some(reply),
                    ..
                }) => {
                    assert_eq!(request_id, "r-1");
                    if let Some(landed) = reply_with {
                        let _ = reply.send(landed);
                    }
                }
                _ => panic!("expected a permission answer that wants a reply"),
            }
            assert_eq!(call.await.unwrap().unwrap(), expected);
        }
    }

    #[tokio::test]
    async fn register_plan_approval_refuses_second_pending_on_same_connection() {
        // At most one approval per connection (the agent is blocked in exit_plan_mode).
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("pa2", AgentType::Grok, None, EventEmitter::Noop)
            .await;
        let _reg = mgr
            .register_plan_approval("pa2", "c1".into(), "plan".into())
            .await
            .expect("first registers");
        assert!(mgr
            .register_plan_approval("pa2", "c2".into(), "plan2".into())
            .await
            .is_none());
    }

    #[tokio::test]
    async fn cancel_plan_approvals_by_parent_drops_sender_and_clears() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("pax", AgentType::Grok, None, EventEmitter::Noop)
            .await;
        let reg = mgr
            .register_plan_approval("pax", "c".into(), "plan".into())
            .await
            .unwrap();
        mgr.cancel_plan_approvals_by_parent("pax").await;
        // Dropping the sender surfaces to the parked handler as a recv error
        // (which it renders as a disconnect reply — plan mode stays active).
        assert!(reg.answer_rx.await.is_err());
        assert!(mgr
            .get_state("pax")
            .await
            .unwrap()
            .read()
            .await
            .pending_plan_approval
            .is_none());
    }

    #[tokio::test]
    async fn compensate_clears_card_when_entry_drained_before_request_emit() {
        // Regression for the teardown event-ordering race: register inserts, the
        // sweep drains the entry, THEN register's QuestionRequest emit lands. The
        // post-emit presence check must emit a compensating QuestionResolved so no
        // client keeps a card with no live backend waiter, and signal decline.
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("cc", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let (state, emitter) = mgr.get_state_and_emitter("cc").await.unwrap();

        // Simulate register's QuestionRequest emit for an entry that has already
        // been drained (never inserted here): the card shows, nothing is parked.
        emit_with_state(
            &state,
            &emitter,
            AcpEvent::QuestionRequest {
                question_id: "q1".into(),
                questions: q_spec(),
            },
        )
        .await;
        assert!(state.read().await.pending_question.is_some(), "card shown");

        // Missing entry → compensate clears the card and reports decline.
        assert!(
            mgr.compensate_if_question_drained("q1", &state, &emitter)
                .await,
            "missing entry is compensated"
        );
        assert!(
            state.read().await.pending_question.is_none(),
            "compensating QuestionResolved cleared the card"
        );

        // A genuinely-parked entry is left alone (no false compensation).
        let reg = mgr.register_question("cc", q_spec()).await.unwrap();
        assert!(
            !mgr.compensate_if_question_drained(&reg.question_id, &state, &emitter)
                .await,
            "present entry is not compensated"
        );
        assert!(state.read().await.pending_question.is_some());
    }

    #[tokio::test]
    async fn register_question_unknown_connection_is_none() {
        let mgr = ConnectionManager::new();
        assert!(mgr.register_question("nope", q_spec()).await.is_none());
    }

    /// codex's async question (codex-acp 2.6.0) leaves the turn running, so a
    /// question the agent asks while it is open replaces it instead of being
    /// refused unseen. It never displaces a question the agent waits on.
    #[tokio::test]
    async fn an_async_question_gives_way_to_the_next_one() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("cx", AgentType::Codex, None, EventEmitter::Noop)
            .await;
        async fn pending(mgr: &ConnectionManager) -> Option<String> {
            let state = mgr.get_state("cx").await.unwrap();
            let id = state
                .read()
                .await
                .pending_question
                .as_ref()
                .map(|p| p.question_id.clone());
            id
        }

        let first = mgr
            .register_yielding_question("cx", q_spec())
            .await
            .expect("the async question registers");
        // Another async question replaces it, and so does a blocking one.
        let second = mgr
            .register_yielding_question("cx", q_spec())
            .await
            .expect("a newer async question takes its place");
        assert!(first.answer_rx.await.is_err(), "the first was withdrawn");
        let blocking = mgr
            .register_question("cx", q_spec())
            .await
            .expect("a blocking question takes its place");
        assert!(second.answer_rx.await.is_err(), "the second was withdrawn");
        assert_eq!(pending(&mgr).await, Some(blocking.question_id.clone()));

        // While the blocking one is open, an async question is the one refused.
        assert!(mgr
            .register_yielding_question("cx", q_spec())
            .await
            .is_none());
        assert_eq!(pending(&mgr).await, Some(blocking.question_id));
    }

    /// A blocking question that withdraws an async one while the async one is
    /// still being published must not have its card overwritten by the older
    /// one (and then cleared by its compensation). The async registration is
    /// stopped between registering and publishing; the blocking one cannot
    /// finish until it is let go, and the card ends up on the blocking one.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_question_registering_meanwhile_keeps_its_card() {
        use std::sync::Arc;
        let mgr = Arc::new(ConnectionManager::new());
        mgr.insert_test_connection("race", AgentType::Codex, None, EventEmitter::Noop)
            .await;
        let (reached, resume) = question_registration_test_gate::install("race");
        let async_q = tokio::spawn({
            let mgr = mgr.clone();
            async move { mgr.register_yielding_question("race", q_spec()).await }
        });
        reached.notified().await;
        let mut blocking = tokio::spawn({
            let mgr = mgr.clone();
            async move { mgr.register_question("race", q_spec()).await }
        });
        // Registration is one step with publication: the blocking question
        // waits for the async one to be published.
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(200), &mut blocking)
                .await
                .is_err(),
            "the blocking question registered while the async one was mid-publication"
        );
        resume.notify_one();
        let async_q = async_q
            .await
            .unwrap()
            .expect("the async question registered");
        let blocking = blocking
            .await
            .unwrap()
            .expect("the blocking question registers");
        assert!(
            async_q.answer_rx.await.is_err(),
            "the async question was withdrawn"
        );

        let state = mgr.get_state("race").await.unwrap();
        assert_eq!(
            state
                .read()
                .await
                .pending_question
                .as_ref()
                .map(|p| p.question_id.clone()),
            Some(blocking.question_id.clone()),
            "the card shows the question that is pending"
        );
        mgr.answer_question(
            "race",
            &blocking.question_id,
            crate::acp::question::QuestionAnswer {
                answers: vec![crate::acp::question::QuestionAnswerItem {
                    question_id: "qa".into(),
                    labels: vec!["A".into()],
                }],
                declined: false,
            },
        )
        .await
        .expect("answerable");
        assert!(blocking.answer_rx.await.is_ok());
    }

    #[tokio::test]
    async fn second_concurrent_ask_is_refused_and_first_stays_answerable() {
        // A parallel/misbehaving client could fire two asks on one connection
        // before the first resolves. The single-slot card/snapshot can't hold
        // two, so the second is refused (None → declined) and the FIRST stays
        // intact and answerable — never orphaned.
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("cc2", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let first = mgr
            .register_question("cc2", q_spec())
            .await
            .expect("first registers");
        // Second concurrent ask on the same connection is refused.
        assert!(
            mgr.register_question("cc2", q_spec()).await.is_none(),
            "second concurrent ask must be refused"
        );
        // The first is still the pending one and still answerable.
        let state = mgr.get_state("cc2").await.unwrap();
        assert_eq!(
            state.read().await.pending_question.as_ref().map(|p| p.question_id.clone()),
            Some(first.question_id.clone())
        );
        mgr.answer_question(
            "cc2",
            &first.question_id,
            crate::acp::question::QuestionAnswer {
                answers: vec![crate::acp::question::QuestionAnswerItem {
                    question_id: "qa".into(),
                    labels: vec!["A".into()],
                }],
                declined: false,
            },
        )
        .await
        .unwrap();
        assert!(first.answer_rx.await.is_ok(), "first ask resolves");
        // After resolve, a new ask is accepted again.
        assert!(mgr.register_question("cc2", q_spec()).await.is_some());
    }

    #[tokio::test]
    async fn read_pending_is_readonly_commit_marks_delivered() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_feedback_ready(&mgr, "c1").await;
        let a = mgr.submit_feedback("c1", "a".into(), None).await.unwrap();
        let b = mgr.submit_feedback("c1", "b".into(), None).await.unwrap();

        // READ returns both pending notes (insert order) WITHOUT mutating state.
        let pending = mgr.read_pending_feedback("c1").await;
        let texts: Vec<&str> = pending.iter().map(|p| p.text.as_str()).collect();
        assert_eq!(texts, vec!["a", "b"]);
        // A second read still returns them — read is non-destructive, so an
        // abandoned (peer-closed) call leaves the notes retryable.
        assert_eq!(
            mgr.read_pending_feedback("c1")
                .await
                .len(),
            2
        );
        {
            let state = mgr.get_state("c1").await.unwrap();
            assert!(state
                .read()
                .await
                .feedback
                .iter()
                .all(|f| f.status == FeedbackStatus::Pending));
        }

        // COMMIT marks the named notes delivered.
        mgr.commit_feedback_delivered("c1", vec![a.id.clone(), b.id.clone()])
            .await;
        // Now READ returns nothing (delivered notes are filtered out).
        assert!(mgr
            .read_pending_feedback("c1")
            .await
            .is_empty());
        let state = mgr.get_state("c1").await.unwrap();
        assert!(state
            .read()
            .await
            .feedback
            .iter()
            .all(|f| f.status == FeedbackStatus::Delivered));

        // COMMIT is idempotent — re-committing already-delivered ids is a no-op.
        mgr.commit_feedback_delivered("c1", vec![a.id, b.id]).await;
    }

    #[tokio::test]
    async fn read_pending_missing_connection_returns_empty() {
        let mgr = ConnectionManager::new();
        assert!(mgr
            .read_pending_feedback("nope")
            .await
            .is_empty());
        // Commit on a missing connection is a safe no-op.
        mgr.commit_feedback_delivered("nope", vec!["x".into()]).await;
    }

}
