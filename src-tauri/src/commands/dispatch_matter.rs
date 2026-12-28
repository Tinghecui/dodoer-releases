//! 「派出去的活」按一件事归拢（存取在 `dispatch_matter_service`）：派活时归到哪件、用户挪会话
//! 和给事改名。
//!
//! 默认不用调度员写什么：用户说话的那一轮里派出去的算一件。归不进去只记警告，不耽误派活。

use sea_orm::DatabaseConnection;

use super::dispatch_board::one_line;
use crate::acp::delegation::transport::MatterAsk;
use crate::acp::manager::direct_user_excerpt_of_text;
use crate::acp::session_state::SessionState;
use crate::acp::types::UserMessageBlock;
use crate::app_error::AppCommandError;
use crate::db::service::dispatch_matter_service::{self, DispatcherTurn, MatterChoice};
use crate::db::service::dispatch_watch_service;
#[cfg(feature = "tauri-runtime")]
use crate::db::AppDatabase;

/// 一件事的名字最多这么多个字符，多的截掉加「…」。前端的输入框也是这个数。
const MAX_NAME_CHARS: usize = 60;

/// 当名字用的一行：先打码、压成一行，再截短。空的是 `None`。
fn matter_name(raw: &str) -> Option<String> {
    let line = one_line(raw)?;
    if line.chars().count() <= MAX_NAME_CHARS {
        return Some(line);
    }
    let cut: String = line.chars().take(MAX_NAME_CHARS - 1).collect();
    Some(format!("{}…", cut.trim_end()))
}

/// 调度员的对话正在跑的这一轮；没有在跑的一轮是 `None`。
pub(crate) fn turn_of(s: &SessionState, dispatcher: i32) -> Option<DispatcherTurn> {
    let started_at = s.prompt_started_at?;
    let said = s.pending_user_message.as_ref().and_then(|message| {
        let text = message.blocks.iter().find_map(|block| match block {
            UserMessageBlock::Text { text } => Some(text),
            _ => None,
        })?;
        // 巡检那条不是用户说的。
        direct_user_excerpt_of_text(text)?;
        matter_name(text)
    });
    Some(DispatcherTurn {
        dispatcher,
        started_at,
        // 这一轮是用户发的，或者用户在这一轮里插了话。
        by_user: s.last_direct_user_at.is_some_and(|at| at >= started_at),
        said,
    })
}

/// 把派出去的会话归到它那件事里。`same_matter_as` 写的会话用不上时照默认归，返回要跟调度员
/// 说的一句。
pub(crate) async fn place(
    conn: &DatabaseConnection,
    conversation_id: i32,
    turn: Option<&DispatcherTurn>,
    ask: &MatterAsk,
) -> Option<String> {
    let mut choice = MatterChoice {
        same_as: ask.same_matter_as,
        name: ask.matter.as_deref().and_then(matter_name),
    };
    let mut note = None;
    if let Some(other) = choice.same_as {
        let usable = dispatch_watch_service::is_dispatched(conn, other)
            .await
            .unwrap_or_else(|e| {
                tracing::warn!(conversation_id, "[dispatcher] read session {other}: {e}");
                false
            });
        if !usable {
            choice.same_as = None;
            note = Some(format!(
                " `same_matter_as` was ignored: session {other} is not a session you handed out."
            ));
        }
    }
    if let Err(e) = dispatch_matter_service::place(conn, conversation_id, turn, &choice).await {
        tracing::warn!(conversation_id, "[dispatcher] group the session: {e}");
    }
    note
}

async fn require_dispatched(conn: &DatabaseConnection, id: i32) -> Result<(), AppCommandError> {
    if dispatch_watch_service::is_dispatched(conn, id).await? {
        Ok(())
    } else {
        Err(AppCommandError::not_found(format!(
            "Session {id} was deleted or is no longer dispatched work"
        )))
    }
}

/// 用户挪会话：`to` 是和那个会话算一件，`None` 是单独成一件。只改归在哪件，会话本身不动。
pub async fn move_dispatch_session_core(
    conn: &DatabaseConnection,
    conversation_id: i32,
    to: Option<i32>,
) -> Result<(), AppCommandError> {
    require_dispatched(conn, conversation_id).await?;
    if let Some(to) = to {
        require_dispatched(conn, to).await?;
    }
    dispatch_matter_service::move_to(conn, conversation_id, to).await?;
    Ok(())
}

/// 给会话所在的那件事改名。
pub async fn rename_dispatch_matter_core(
    conn: &DatabaseConnection,
    conversation_id: i32,
    name: &str,
) -> Result<(), AppCommandError> {
    let name = matter_name(name)
        .ok_or_else(|| AppCommandError::invalid_input("The name must not be empty"))?;
    require_dispatched(conn, conversation_id).await?;
    if dispatch_matter_service::rename(conn, conversation_id, &name).await? {
        Ok(())
    } else {
        Err(AppCommandError::not_found(format!(
            "Session {conversation_id} is not grouped with others"
        )))
    }
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn move_dispatch_session(
    db: tauri::State<'_, AppDatabase>,
    conversation_id: i32,
    to_conversation_id: Option<i32>,
) -> Result<(), AppCommandError> {
    move_dispatch_session_core(&db.conn, conversation_id, to_conversation_id).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn rename_dispatch_matter(
    db: tauri::State<'_, AppDatabase>,
    conversation_id: i32,
    name: String,
) -> Result<(), AppCommandError> {
    rename_dispatch_matter_core(&db.conn, conversation_id, &name).await
}

#[cfg(test)]
#[path = "dispatch_matter_tests.rs"]
mod tests;
