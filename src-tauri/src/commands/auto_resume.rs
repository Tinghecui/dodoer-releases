//! Auto-resume (#1192): its settings, and stopping or listing the waits
//! before a "continue" goes out. The logic lives in `auto_resume`; the web
//! handlers in `web::handlers::auto_resume` call the same `_core` functions.

use crate::auto_resume::AutoResumeUpdate;

#[cfg(feature = "tauri-runtime")]
use crate::app_error::AppCommandError;
#[cfg(feature = "tauri-runtime")]
use crate::auto_resume::settings::{
    load_auto_resume_settings, set_auto_resume_settings_core, AutoResumeSettings,
};
#[cfg(feature = "tauri-runtime")]
use crate::db::AppDatabase;
#[cfg(feature = "tauri-runtime")]
use tauri::State;

/// Stop the wait on a connection. True when one was waiting.
pub async fn auto_resume_cancel_core(connection_id: &str) -> bool {
    match crate::auto_resume::service() {
        Some(service) => service.cancel(connection_id).await,
        None => false,
    }
}

/// Every wait still running, for a window that just opened.
pub async fn auto_resume_pending_core() -> Vec<AutoResumeUpdate> {
    match crate::auto_resume::service() {
        Some(service) => service.pending().await,
        None => Vec::new(),
    }
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn get_auto_resume_settings(
    db: State<'_, AppDatabase>,
) -> Result<AutoResumeSettings, AppCommandError> {
    load_auto_resume_settings(&db.conn).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn update_auto_resume_settings(
    settings: AutoResumeSettings,
    db: State<'_, AppDatabase>,
    app: tauri::AppHandle,
) -> Result<AutoResumeSettings, AppCommandError> {
    let emitter = crate::web::event_bridge::EventEmitter::from_app(&app);
    set_auto_resume_settings_core(&db.conn, &emitter, settings).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn auto_resume_cancel(connection_id: String) -> Result<bool, AppCommandError> {
    Ok(auto_resume_cancel_core(&connection_id).await)
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn auto_resume_pending() -> Result<Vec<AutoResumeUpdate>, AppCommandError> {
    Ok(auto_resume_pending_core().await)
}
