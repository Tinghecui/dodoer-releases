//! The conversation row's status around a linked send: what it goes back to
//! when the prompt never reaches the agent.

use std::sync::Arc;

use sea_orm::EntityTrait;
use tokio::sync::RwLock;

use crate::acp::error::AcpError;
use crate::acp::session_state::SessionState;
use crate::acp::types::AcpEvent;
use crate::db::entities::conversation::{self, ConversationStatus};
use crate::db::service::conversation_service;
use crate::db::AppDatabase;
use crate::web::event_bridge::{emit_with_state, EventEmitter};

/// The row's status before an auto-resume (#1192) marks it in progress, so a
/// resume that is stopped or times out at the enqueue leaves the row as the
/// failed turn left it. `None` for every other send. A failed read stops the
/// resume before anything is written.
pub(super) async fn status_before(
    db: &AppDatabase,
    cid: Option<i32>,
    auto_resume: bool,
) -> Result<Option<ConversationStatus>, AcpError> {
    let (true, Some(cid)) = (auto_resume, cid) else {
        return Ok(None);
    };
    let row = conversation::Entity::find_by_id(cid).one(&db.conn).await;
    let row = row.map_err(|e| AcpError::protocol(e.to_string()))?;
    Ok(row.map(|c| c.status))
}

/// A send that never reached the agent. With `before` (an auto-resume) the
/// row goes back to it, only while it still reads in progress so a turn's
/// own end is never undone; otherwise to Cancelled, so the row does not
/// strand on in progress with no `TurnComplete` to come.
pub(super) async fn roll_back(
    db: &AppDatabase,
    state: &Arc<RwLock<SessionState>>,
    emitter: &EventEmitter,
    cid: i32,
    before: Option<ConversationStatus>,
    send_err: &AcpError,
) {
    let (written, status) = match before {
        Some(before) => (
            conversation_service::update_status_if(
                &db.conn,
                cid,
                ConversationStatus::InProgress,
                before.clone(),
            )
            .await,
            before,
        ),
        None => (
            conversation_service::update_status(&db.conn, cid, ConversationStatus::Cancelled)
                .await
                .map(|()| true),
            ConversationStatus::Cancelled,
        ),
    };
    match written {
        Ok(true) => {
            emit_with_state(
                state,
                emitter,
                AcpEvent::ConversationStatusChanged {
                    conversation_id: cid,
                    status,
                },
            )
            .await;
        }
        Ok(false) => {}
        // Best-effort: the send error is the load-bearing signal.
        Err(rollback_err) => tracing::error!(
            "[ACP][ERROR] failed to roll back conversation {cid} status \
             after send failure (original={send_err}): {rollback_err}"
        ),
    }
}
