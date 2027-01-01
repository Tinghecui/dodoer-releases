//! #2935：任务这一轮以 `end_turn` 结束、但智能体放到后台的命令还在跑（Claude Code
//! 的 `Bash(run_in_background)`、后台子智能体）时，不在这一轮结算：任务停在「进行中」，
//! 卡片写「等后台任务」，连接留着（断开会把后台命令一起杀掉）。后台跑完、智能体醒来
//! 那一轮也结束了，再照常走 [`TaskEngine::on_turn_complete`] 进待验收；最多等
//! [`MAX_WAIT`]，到点照常进待验收，结果里写明后台没跑完；等的时候连接断了算失败。
//!
//! 智能体醒来那一轮不是 codeg 发的 prompt，没有 `TurnComplete`，只能从后台观察
//! （`acp::background_watch`）的 `BackgroundTurn{running}` 和 `BackgroundActivity`
//! 看出来；那一轮的回话也只在 `BackgroundActivity` 的 turns 里。

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::Mutex;

use super::TaskEngine;
use crate::acp::types::{AcpEvent, BackgroundUncertainReason, ConnectionStatus};
use crate::db::entities::work_task::WorkTaskStatus;
use crate::db::service::work_task_service;
use crate::models::message::{ContentBlock, MessageTurn, TurnRole};

/// 最多等多久（沿用后台任务保活的一小时窗口）。
pub(super) const MAX_WAIT: Duration = Duration::from_secs(60 * 60);

/// 后台计数归零、也没看到醒来的一轮在跑以后，再安静多久才算智能体不会接着干了。
/// 后台命令结束到智能体醒来之间有一小段空档，计数一归零就结算会抢在它前面。
pub(super) const QUIET_GRACE: Duration = Duration::from_secs(60);

/// 一条在等后台任务的任务连接。
pub(super) struct BackgroundHold {
    /// 开始等的时间，[`MAX_WAIT`] 从这里算。
    pub(super) since: Instant,
    /// 最近一次看到后台有动静（醒来的一轮开始、结束、写了东西）的时间；后台命令
    /// 还在跑、或有一轮在跑时，清扫每次都把它拨到当下，[`QUIET_GRACE`] 从后台
    /// 跑完、安静下来那一刻才开始算。
    pub(super) last_activity: Instant,
    /// 醒来的一轮正在跑。
    pub(super) turn_running: bool,
    /// 醒来那几轮里智能体最后说的话，结算时当结果。
    pub(super) summary: Option<String>,
    /// 在等的后台任务名，计数没了以后写说明还用得上。
    pub(super) names: Vec<String>,
    /// 后台还有命令在跑以后，看到过它跑完的迹象（智能体醒来的一轮、写进会话的
    /// 新内容、跑完的通知）。没看到就归零的计数，是后台观察到期清掉的，不算跑完。
    pub(super) finish_seen: bool,
}

pub(super) type BackgroundHolds = Mutex<HashMap<String, BackgroundHold>>;

/// [`TaskEngine::background_turn_end`] 的结论。
pub(super) enum BackgroundTurnEnd {
    /// 在等后台，这一轮不结算。
    Hold,
    /// 照常结算。`summary` 有值时代替这一轮记下的最后一句话；`note` 有值时接在
    /// 结果后面（等到点了、后台还没跑完）。
    Settle {
        summary: Option<String>,
        note: Option<String>,
    },
    /// 在等后台的时候连接没了、或智能体进程退出了：调用方记失败
    /// （[`TaskEngine::fail_lost_background_hold`]），不结算。
    Lost,
}

/// 一条连接上现在的后台情况：还在跑几个、叫什么、codeg 发的一轮或醒来的一轮在不在跑。
struct Live {
    pending: u32,
    names: Vec<String>,
    turn_in_flight: bool,
}

/// 醒来那一轮里智能体最后说的话。
fn last_assistant_text(turns: &[MessageTurn]) -> Option<String> {
    turns
        .iter()
        .rev()
        .filter(|t| matches!(t.role, TurnRole::Assistant))
        .find_map(|t| {
            t.blocks.iter().rev().find_map(|b| match b {
                ContentBlock::Text { text } if !text.trim().is_empty() => Some(text.clone()),
                _ => None,
            })
        })
}

/// 等后台的时候连接断了：任务的失败原因和会话里补的中断说明都用这一句。
const LOST_WHILE_WAITING: &str = "等后台任务跑完的时候，智能体的连接断了，后台任务没有跑完";

/// 等到点、或者没看到后台跑完就不等了时写进结果的说明。
fn timed_out_note(since: Instant, names: &[String]) -> String {
    let mut note = format!(
        "后台任务等了 {} 分钟还没有跑完（没看到它跑完、智能体接着把活干完），任务照常进了待验收，活可能没做完",
        since.elapsed().as_secs() / 60
    );
    if !names.is_empty() {
        note.push('：');
        note.push_str(&names.join("、"));
    }
    note
}

/// 结果后面接上等后台的说明（有的话）。
pub(super) fn with_background_note(
    summary: Option<String>,
    note: Option<String>,
) -> Option<String> {
    match (summary, note) {
        (Some(s), Some(n)) => Some(format!("{s}\n\n{n}")),
        (s, n) => s.or(n),
    }
}

impl TaskEngine {
    /// 连接没了，或者智能体进程已经退出，都返回 `None`。#2960：杀掉的是 Claude 本体时
    /// 转接进程还活着，连接一直是 Connected；进程巡检只记下「智能体进程已经退出」，
    /// 后台计数跟着归零，不当成连接没了就会被当成后台跑完、照常进待验收。
    async fn live_background(&self, conn_id: &str) -> Option<Live> {
        let state = self.manager.get_state(conn_id).await?;
        let s = state.read().await;
        if s.status == ConnectionStatus::Disconnected
            || s.process_watch.uncertain == Some(BackgroundUncertainReason::AgentExited)
        {
            return None;
        }
        let (pending, names) = s.background_pending();
        Some(Live {
            pending,
            names,
            turn_in_flight: s.turn_in_flight,
        })
    }

    /// 任务 `task_id`（第 `run_seq` 代）在 `conn_id` 上的一轮以 `end_turn` 结束：
    /// 后台还有任务在跑就开始（或接着）等，否则照常结算。
    pub(super) async fn background_turn_end(
        &self,
        conn_id: &str,
        task_id: i32,
        run_seq: i32,
    ) -> BackgroundTurnEnd {
        let previous = self.background_holds.lock().await.remove(conn_id);
        let task = work_task_service::get_model(&self.db.conn, task_id)
            .await
            .ok();
        // 只管还在跑的这一代；合并那一代照旧从 git 结算。
        let running = task.as_ref().is_some_and(|t| {
            t.run_seq == run_seq
                && matches!(
                    t.status,
                    WorkTaskStatus::Running | WorkTaskStatus::AwaitingInput
                )
        });
        let summary = previous.as_ref().and_then(|h| h.summary.clone());
        if !running {
            return BackgroundTurnEnd::Settle {
                summary,
                note: None,
            };
        }
        let Some(live) = self.live_background(conn_id).await else {
            if previous.is_some() {
                // 本来在等后台，结算这一刻连接没了或智能体退出了：后台命令跟着死了。
                return BackgroundTurnEnd::Lost;
            }
            return BackgroundTurnEnd::Settle {
                summary,
                note: None,
            };
        };
        let now = Instant::now();
        if live.pending == 0 {
            // 计数没了：看到了跑完、醒来的一轮也结束了，是真做完了；计数是后台观察
            // 到期清掉的（没看到跑完），或者到点时醒来的一轮还在跑，都要写明没做完。
            let note = previous.as_ref().and_then(|h| {
                let capped = now.duration_since(h.since) >= MAX_WAIT;
                let unfinished =
                    !h.finish_seen || (capped && (h.turn_running || live.turn_in_flight));
                unfinished.then(|| timed_out_note(h.since, &h.names))
            });
            return BackgroundTurnEnd::Settle { summary, note };
        }
        let since = previous.as_ref().map(|h| h.since).unwrap_or(now);
        let names = if live.names.is_empty() {
            previous
                .as_ref()
                .map(|h| h.names.clone())
                .unwrap_or_default()
        } else {
            live.names.clone()
        };
        if now.duration_since(since) >= MAX_WAIT {
            tracing::info!(
                "[work_task] task {task_id}: background work still running after the wait cap; settling anyway"
            );
            return BackgroundTurnEnd::Settle {
                summary,
                note: Some(timed_out_note(since, &names)),
            };
        }
        self.background_holds.lock().await.insert(
            conn_id.to_string(),
            BackgroundHold {
                since,
                last_activity: now,
                turn_running: false,
                summary,
                names,
                // 这一轮结束时后台还在跑，跑完的迹象从这里往后才算。
                finish_seen: false,
            },
        );
        if previous.is_none() {
            tracing::info!(
                "[work_task] task {task_id}: turn ended with {} background task(s) still running; waiting for them",
                live.pending
            );
            let message = if live.names.is_empty() {
                "等后台任务跑完".to_string()
            } else {
                format!("等后台任务跑完：{}", live.names.join("、"))
            };
            let _ = work_task_service::record_event(
                &self.db.conn,
                task_id,
                "agent_progress",
                "engine",
                Some(serde_json::json!({ "message": message, "run_seq": run_seq })),
            )
            .await;
            self.emit_upsert(task_id);
        }
        BackgroundTurnEnd::Hold
    }

    /// 从 `on_event`：在等后台的连接上，后台观察报了动静。醒来的一轮结束、后台也
    /// 都跑完了，就地结算。
    pub(super) async fn on_background_event(self: &Arc<Self>, conn_id: &str, payload: &AcpEvent) {
        let ended = {
            let mut holds = self.background_holds.lock().await;
            let Some(hold) = holds.get_mut(conn_id) else {
                return;
            };
            match payload {
                AcpEvent::BackgroundTurn { running } => {
                    hold.turn_running = *running;
                    hold.last_activity = Instant::now();
                    hold.finish_seen = true;
                    !*running
                }
                AcpEvent::BackgroundActivity { turns, settled, .. } => {
                    if !turns.is_empty() || !settled.is_empty() {
                        hold.last_activity = Instant::now();
                        hold.finish_seen = true;
                    }
                    if let Some(text) = last_assistant_text(turns) {
                        hold.summary = Some(text);
                    }
                    false
                }
                _ => return,
            }
        };
        if ended && self.background_done(conn_id).await {
            self.on_turn_complete(conn_id, "end_turn").await;
        }
    }

    /// 后台都跑完了、也没有哪一轮在跑。
    async fn background_done(&self, conn_id: &str) -> bool {
        self.live_background(conn_id)
            .await
            .is_some_and(|l| l.pending == 0 && !l.turn_in_flight)
    }

    /// 从清扫：等够了的、后台跑完又安静下来的照常结算，连接断了的算失败。
    pub(super) async fn sweep_background_holds(self: &Arc<Self>) {
        let conns: Vec<String> = self.background_holds.lock().await.keys().cloned().collect();
        for conn_id in conns {
            let entry = { self.index.lock().await.get(&conn_id).copied() };
            let Some((task_id, run_seq)) = entry else {
                // 取消、重试、退掉了：不归这一代管了。
                self.background_holds.lock().await.remove(&conn_id);
                continue;
            };
            let Some(live) = self.live_background(&conn_id).await else {
                self.background_holds.lock().await.remove(&conn_id);
                self.fail_lost_background_hold(&conn_id, task_id, run_seq)
                    .await;
                continue;
            };
            let settle = {
                let mut holds = self.background_holds.lock().await;
                let Some(hold) = holds.get_mut(&conn_id) else {
                    continue;
                };
                let now = Instant::now();
                let busy = live.pending > 0 || live.turn_in_flight || hold.turn_running;
                if busy {
                    // 后台命令或一轮还在跑：安静宽限从它们都停下那一刻才开始算，
                    // 不然跑得久的后台命令一结束，宽限早就过完了，智能体来不及醒。
                    hold.last_activity = now;
                    if !live.names.is_empty() {
                        hold.names = live.names.clone();
                    }
                }
                if live.pending > 0 && !live.turn_in_flight && !hold.turn_running {
                    // 醒来的一轮结束后又有后台命令在跑：之前看到的跑完不算数了。
                    hold.finish_seen = false;
                }
                now.duration_since(hold.since) >= MAX_WAIT
                    || (live.pending == 0
                        && !live.turn_in_flight
                        && !hold.turn_running
                        && now.duration_since(hold.last_activity) >= QUIET_GRACE)
            };
            if settle {
                self.on_turn_complete(&conn_id, "end_turn").await;
            }
        }
    }

    /// 等后台的时候智能体连接没了：后台命令跟着死了，活没做完，记失败。
    pub(super) async fn fail_lost_background_hold(
        self: &Arc<Self>,
        conn_id: &str,
        task_id: i32,
        run_seq: i32,
    ) {
        self.retire_connection(conn_id, task_id).await;
        let _ = self.manager.disconnect(conn_id).await;
        let changed = work_task_service::fail(
            &self.db.conn,
            task_id,
            &[WorkTaskStatus::Running, WorkTaskStatus::AwaitingInput],
            Some(run_seq),
            "interrupted",
            Some(LOST_WHILE_WAITING.to_string()),
        )
        .await
        .unwrap_or(false);
        let task = work_task_service::get_model(&self.db.conn, task_id)
            .await
            .ok();
        if changed {
            if let Some(conv_id) = task.as_ref().and_then(|t| t.conversation_id) {
                self.mark_conversation_interrupted(
                    conv_id,
                    task.as_ref().and_then(|t| t.started_at),
                )
                .await;
            }
            self.emit_upsert(task_id);
        }
        if let Some(task) = task {
            self.pump_folder(task.folder_id).await;
        }
    }

    /// #3070：那一轮早就以 `end_turn` 说完了「等它跑完」，会话记的是已完成。任务
    /// 中断了，会话也要跟着显示「本轮未完成」，对话里留一句中断说明（刷新后由
    /// `turn_failure` 补回最后一轮后面，带「重试」）。先存说明再改状态，前端收到
    /// 会话更新时说明已经在了。存不下只少一行说明，不挡状态。
    async fn mark_conversation_interrupted(
        &self,
        conv_id: i32,
        started_at: Option<chrono::DateTime<chrono::Utc>>,
    ) {
        let failure = crate::acp::turn_failure::PersistedTurnFailure {
            message: LOST_WHILE_WAITING.to_string(),
            kind: Some(crate::acp::turn_failure::KIND_CONNECTION_LOST.to_string()),
            at: chrono::Utc::now(),
            // 这一代开跑的时间：这一轮的用户消息不会比它早，补说明时不会挂到之前的轮次下面。
            prompt_started_at: started_at,
            prompt: None,
        };
        if let Err(e) = crate::acp::turn_failure::save(&self.db.conn, conv_id, &failure).await {
            tracing::warn!(conversation_id = conv_id, error = %e, "[work_task] turn failure not kept");
        }
        self.cancel_conversation(conv_id).await;
    }
}

#[cfg(test)]
#[path = "background_hold_tests.rs"]
mod tests;
