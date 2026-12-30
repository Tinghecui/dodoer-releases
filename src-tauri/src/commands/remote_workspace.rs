#[cfg(feature = "tauri-runtime")]
use reqwest::StatusCode;
#[cfg(feature = "tauri-runtime")]
use serde::Deserialize;
#[cfg(feature = "tauri-runtime")]
use std::time::Duration;
#[cfg(feature = "tauri-runtime")]
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

#[cfg(feature = "tauri-runtime")]
use crate::app_error::AppCommandError;
#[cfg(feature = "tauri-runtime")]
use crate::commands::workspace_windows::WorkspaceWindow;
#[cfg(feature = "tauri-runtime")]
use crate::db::service::remote_workspace_connection_service;
#[cfg(feature = "tauri-runtime")]
use crate::db::AppDatabase;
#[cfg(feature = "tauri-runtime")]
use crate::models::{RemoteWorkspaceConnectionInfo, RemoteWorkspaceHeader, ToHeaderMap};

#[cfg(feature = "tauri-runtime")]
const REMOTE_HEALTH_TIMEOUT: Duration = Duration::from_secs(8);

/// #3448：连接在「管理服务器」里存好后，发给前端的事件，载荷
/// `{ id, moved }`（`moved` = 地址、令牌或请求头改了）。开着的远端窗口收到它
/// 重读连接、换上新名字；前端 `src/lib/remote-workspace.ts` 用同一个名字。
#[cfg(feature = "tauri-runtime")]
pub const CONNECTION_CHANGED_EVENT: &str = "remote-connection://changed";

/// 远端窗口的标题：建窗口时用，连接改了名也用它换。
#[cfg(feature = "tauri-runtime")]
fn remote_workspace_title(name: &str) -> String {
    format!("CoTeam - {name}")
}

#[cfg(feature = "tauri-runtime")]
pub(crate) fn new_remote_window_instance_id() -> String {
    format!("rw-{}", uuid::Uuid::new_v4().simple())
}

#[cfg(feature = "tauri-runtime")]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkspaceConnectionInput {
    pub name: String,
    #[serde(alias = "baseUrl")]
    pub base_url: String,
    pub token: String,
    #[serde(default)]
    pub headers: Vec<RemoteWorkspaceHeader>,
}

/// The check a connection has to pass before it is saved or tested, and before
/// the "Open remote workspace" menus open its window. The launch reopening the
/// windows that were open at the last quit (`workspace_windows`) skips it on
/// purpose: a server that is offline at launch comes back through the window's
/// own transport instead of costing the window its place in the session.
#[cfg(feature = "tauri-runtime")]
pub(crate) async fn validate_remote_health(
    base_url: &str,
    token: &str,
    headers: &[RemoteWorkspaceHeader],
) -> Result<(), AppCommandError> {
    let normalized = remote_workspace_connection_service::normalize_base_url(base_url)?;
    let url = format!("{normalized}/api/health");
    let client = reqwest::Client::builder()
        .timeout(REMOTE_HEALTH_TIMEOUT)
        // The health check is the first request to carry the connection's
        // custom headers, and the one the user runs to prove the setup works.
        // It gets the same host pinning as every later request, or "test
        // succeeded" would mean something weaker than "save succeeded".
        .redirect(crate::commands::remote_proxy::connection_redirect_policy())
        .build()
        .map_err(|e| {
            AppCommandError::configuration_invalid("Failed to create remote health client")
                .with_detail(e.to_string())
        })?;
    let headers = remote_workspace_connection_service::validate_headers(headers)?;
    let response = client
        .post(url)
        .bearer_auth(token.trim())
        .headers(headers.to_header_map())
        .json(&serde_json::json!({}))
        .send()
        .await
        .map_err(|e| {
            AppCommandError::network("Unable to connect to remote workspace")
                .with_detail(crate::commands::remote_proxy::request_error_detail(&e))
        })?;

    if response.status() == StatusCode::UNAUTHORIZED {
        return Err(AppCommandError::authentication_failed(
            "Remote Workspace token is invalid",
        ));
    }

    if !response.status().is_success() {
        return Err(
            AppCommandError::network("Remote Workspace health check failed")
                .with_detail(format!("HTTP {}", response.status())),
        );
    }

    Ok(())
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn list_remote_workspace_connections(
    db: tauri::State<'_, AppDatabase>,
) -> Result<Vec<RemoteWorkspaceConnectionInfo>, AppCommandError> {
    remote_workspace_connection_service::list(&db.conn)
        .await
        .map_err(AppCommandError::db)
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn get_remote_workspace_connection(
    db: tauri::State<'_, AppDatabase>,
    id: i32,
) -> Result<RemoteWorkspaceConnectionInfo, AppCommandError> {
    remote_workspace_connection_service::get(&db.conn, id)
        .await
        .map_err(AppCommandError::db)?
        .ok_or_else(|| AppCommandError::not_found(format!("Remote connection {id} not found")))
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn test_remote_workspace_connection(
    input: RemoteWorkspaceConnectionInput,
) -> Result<(), AppCommandError> {
    validate_remote_health(&input.base_url, &input.token, &input.headers).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn create_remote_workspace_connection(
    db: tauri::State<'_, AppDatabase>,
    input: RemoteWorkspaceConnectionInput,
) -> Result<RemoteWorkspaceConnectionInfo, AppCommandError> {
    validate_remote_health(&input.base_url, &input.token, &input.headers).await?;
    remote_workspace_connection_service::create(
        &db.conn,
        &input.name,
        &input.base_url,
        &input.token,
        &input.headers,
    )
    .await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn update_remote_workspace_connection(
    app: AppHandle,
    db: tauri::State<'_, AppDatabase>,
    id: i32,
    input: RemoteWorkspaceConnectionInput,
) -> Result<RemoteWorkspaceConnectionInfo, AppCommandError> {
    validate_remote_health(&input.base_url, &input.token, &input.headers).await?;
    let before = remote_workspace_connection_service::get(&db.conn, id)
        .await
        .map_err(AppCommandError::db)?;
    let updated = remote_workspace_connection_service::update(
        &db.conn,
        id,
        &input.name,
        &input.base_url,
        &input.token,
        &input.headers,
    )
    .await?;
    // The built-in browser's tunnel follows the connection to where it now
    // points, rather than staying on the old address until it drops. A
    // rename leaves it be: closing it would cut every live stream of the
    // connection's tabs (a dev server's reload socket among them).
    let moved = before.is_none_or(|before| {
        before.base_url != updated.base_url
            || before.token != updated.token
            || before.headers != updated.headers
    });
    if moved {
        crate::browser::remote::connection_changed(&app, id).await;
        // #3448：开着的远端窗口的事件连接也跟过去：断开旧的、马上连新地址，
        // 界面照常重连、补齐，标签和草稿都在。HTTP 请求本来就每次读存着的连接。
        if let Some(proxy) =
            app.try_state::<std::sync::Arc<crate::commands::remote_proxy::RemoteProxyState>>()
        {
            proxy.inner().redial(id).await;
        }
    }
    // #3448：开着的窗口换上新名字，前端重读连接（状态栏的名字、内置浏览器的地址）。
    let label = WorkspaceWindow::Remote { connection_id: id }.label();
    if let Some(window) = app.get_webview_window(&label) {
        if let Err(e) = window.set_title(&remote_workspace_title(&updated.name)) {
            tracing::warn!("[remote-workspace] retitle {label}: {e}");
        }
        let payload = serde_json::json!({ "id": id, "moved": moved });
        if let Err(e) = app.emit_to(&label, CONNECTION_CHANGED_EVENT, payload) {
            tracing::warn!("[remote-workspace] emit {CONNECTION_CHANGED_EVENT}: {e}");
        }
    }
    Ok(updated)
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn delete_remote_workspace_connection(
    app: AppHandle,
    db: tauri::State<'_, AppDatabase>,
    id: i32,
) -> Result<(), AppCommandError> {
    remote_workspace_connection_service::delete(&db.conn, id)
        .await
        .map_err(AppCommandError::db)?;
    // What the remote host's pages stored in the built-in browser goes with
    // the connection they were opened through.
    crate::browser::remote::forget_connection(&app, id).await;
    Ok(())
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn reorder_remote_workspace_connections(
    db: tauri::State<'_, AppDatabase>,
    ids: Vec<i32>,
) -> Result<(), AppCommandError> {
    remote_workspace_connection_service::reorder(&db.conn, ids).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn open_remote_workspace(
    app: AppHandle,
    db: tauri::State<'_, AppDatabase>,
    id: i32,
) -> Result<(), AppCommandError> {
    let connection = remote_workspace_connection_service::get(&db.conn, id)
        .await
        .map_err(AppCommandError::db)?
        .ok_or_else(|| AppCommandError::not_found(format!("Remote connection {id} not found")))?;

    let label = WorkspaceWindow::Remote { connection_id: id }.label();
    if app.get_webview_window(&label).is_some() {
        crate::commands::windows::show_and_focus_window(&app, &label);
        return Ok(());
    }

    validate_remote_health(&connection.base_url, &connection.token, &connection.headers).await?;

    // An overlapping open / restore may have built it during the health check.
    if app.get_webview_window(&label).is_some() {
        crate::commands::windows::show_and_focus_window(&app, &label);
        return Ok(());
    }
    build_remote_workspace_window(&app, &connection, true)
}

/// Build a workspace for a saved connection. Manual opens validate health;
/// startup restoration also opens offline connections and lets the transport
/// recover. Restored windows stay in the background until the session is back.
#[cfg(feature = "tauri-runtime")]
pub(crate) fn build_remote_workspace_window(
    app: &AppHandle,
    connection: &RemoteWorkspaceConnectionInfo,
    focus: bool,
) -> Result<(), AppCommandError> {
    let id = connection.id;
    let window = WorkspaceWindow::Remote { connection_id: id };
    let label = window.label();
    let window_instance_id = new_remote_window_instance_id();
    let url = WebviewUrl::App(
        format!("workspace?remoteConnectionId={id}&remoteWindowId={window_instance_id}").into(),
    );
    let builder = WebviewWindowBuilder::new(app, &label, url)
        .title(remote_workspace_title(&connection.name))
        .focused(focus);
    // 按所在显示器的可用区域收小、居中，小屏上不会有一截跑到屏幕外（#1061）。
    let builder = crate::commands::windows::fit_builder_to_monitor(
        app,
        builder,
        (1260.0, 860.0),
        (400.0, 600.0),
    );
    let builder = crate::commands::windows::apply_platform_window_style(builder);
    // Remote workspace windows load the same `/workspace` route with the taller
    // h-10 title bar, so they get the workspace traffic-light position (not the
    // shorter auxiliary-window default).
    #[cfg(target_os = "macos")]
    let builder = builder.traffic_light_position(
        crate::commands::windows::workspace_window_traffic_light_position(),
    );
    let built = builder
        .build()
        .map_err(|e| AppCommandError::window("Failed to open remote workspace", e.to_string()))?;
    // window-state 建好窗口时会恢复上次存下的位置，旧版存的可能在屏幕外（#1561）。
    crate::commands::windows::clamp_window_to_monitor(&built);
    // 恢复可能比上面这一次挪动晚落地（升级后首启后台恢复时复测仍是 x=-118，
    // #3160），在主线程上排到窗口建好的事件之后再量一次、挪一次。
    {
        let deferred = built.clone();
        let _ = app.run_on_main_thread(move || {
            crate::commands::windows::clamp_window_to_monitor(&deferred);
        });
    }
    if let Some(proxy) =
        app.try_state::<std::sync::Arc<crate::commands::remote_proxy::RemoteProxyState>>()
    {
        proxy
            .inner()
            .register_window_instance_cleanup(&built, window_instance_id);
    }
    crate::commands::windows::post_window_setup(&built);
    if focus {
        crate::commands::workspace_windows::note_shown(app, &label);
    } else {
        crate::commands::workspace_windows::note_opened(app, window);
    }
    Ok(())
}

#[cfg(all(test, feature = "tauri-runtime"))]
mod tests {
    use super::*;

    #[test]
    fn connection_changed_event_matches_the_frontend() {
        // 名字对不上，开着的远端窗口就收不到，一直显示旧名字
        let frontend = include_str!("../../../src/lib/remote-workspace.ts");
        assert!(frontend.contains(&format!("\"{CONNECTION_CHANGED_EVENT}\"")));
    }

    #[test]
    fn remote_workspace_title_names_the_connection() {
        assert_eq!(remote_workspace_title("Lab box"), "CoTeam - Lab box");
    }

    #[test]
    fn saving_a_connection_updates_its_open_window() {
        // #3448：存好以后，开着的窗口要换标题、收到事件，改了地址的事件连接要重连
        let source = include_str!("remote_workspace.rs");
        let start = source
            .find("pub async fn update_remote_workspace_connection")
            .unwrap();
        let end = start
            + source[start..]
                .find("pub async fn delete_remote_workspace_connection")
                .unwrap();
        let body = &source[start..end];
        assert!(body.contains("set_title(&remote_workspace_title(&updated.name))"));
        assert!(body.contains("emit_to(&label, CONNECTION_CHANGED_EVENT"));
        assert!(body.contains(".redial(id)"));
    }
}
