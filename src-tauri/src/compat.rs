//! Cowork fork: what a server tells its clients about itself, on `/api/health`
//! and as the `server_info` answer to a WS `hello` (`web/ws.rs`).
//!
//! The desktop app and the server are released apart (the app updates itself
//! from dodoer-releases, the server is upgraded by Cowork), so every mix of an
//! older and a newer one will show up. A client reads these fields once, when
//! it connects (`src/lib/cowork/compat.ts`), and either works or says which
//! side to upgrade — instead of failing a click at a time on calls the other
//! side doesn't know.
//!
//! * [`API_VERSION`]: bump it when the server gains something a client may
//!   come to depend on as a whole (a changed contract, not a new optional
//!   route — those are [`FEATURES`]). A client that needs more refuses with
//!   "the server needs an upgrade" (`MIN_SERVER_API_VERSION` on its side).
//! * [`MIN_DESKTOP_VERSION`]: raise it when this server stops working with
//!   older desktop apps. They are told to update, with the update button.
//! * [`FEATURES`]: optional abilities a client checks before offering an
//!   entry, so it can hide what an older server lacks instead of failing.
//!
//! Only add; a field or feature a client reads must keep its meaning. Servers
//! from before this module send none of it, which a client reads as API
//! version 0, no minimum and no features.

/// The server's API revision (see the module docs).
///
/// * 1: the contract itself (codeg 0.40).
/// * 2: the codeg 0.43 base. Its frontend calls some thirty routes a 0.40
///   server lacks (search, moving conversations, forge write-back, …), in
///   ordinary flows rather than behind one entry a feature could hide.
pub const API_VERSION: u32 = 2;

/// The oldest desktop app this server works with (`1.<minor>.<patch>` of the
/// cowork-codeg tag).
///
/// * 1.2.0: the first one released through dodoer-releases, so the first one
///   that can update itself.
/// * 1.5.0: the first one with the 0.43 frontend. An older app runs a 0.40
///   frontend against this server; `legacy_client` keeps that from going wrong
///   quietly, and this tells its user to update. The release workflow refuses
///   a tag whose own desktop app would be older than this
///   (`.github/public/workflows/cowork-release.yml`), so the app asked for
///   always exists by the time a server carrying this is installed.
pub const MIN_DESKTOP_VERSION: &str = "1.5.0";

/// Optional abilities a client may check (see the module docs).
pub const FEATURES: &[&str] = &[
    // `/api/cowork_info` (and the Cowork UI it unlocks).
    "cowork_info",
    // A desktop app may lend this server its built-in browser over
    // `/ws/events` (`web::host_registry`, `docs/remote-browser.md`).
    "host_bridge_ws",
    // `/api/get_system_resources`: CPU, memory and disk of the server's
    // machine (`system_resources`).
    "system_resources",
    // A desktop app may lend this server's agents its command line: it
    // registers a `shell` and dials the tunnels `ssh desktop` asks for
    // (`host_ssh::tunnel`, `docs/host-ssh.md`).
    "host_ssh",
    // `/api/list_host_devices`, `/api/rename_host_device` and
    // `/api/forget_host_device`: the book of the person's devices
    // (`web::host_devices`, `docs/devices.md`).
    "host_devices",
    // `/api/get_conversation_device`: the device a conversation works on,
    // for the mark beside its composer (`web::working_device`).
    "conversation_device",
    // `/api/stop_host_device`: a device's lending stopped from elsewhere,
    // and `host_stop` to its apps (`web::host_registry`, `docs/devices.md`
    // 7.2).
    "stop_host_device",
    // `/api/set_conversation_device`: the person picks a conversation's
    // device on the button beside its composer (`web::working_device`,
    // `docs/devices.md` 6.7).
    "conversation_device_pick",
    // `/api/set_conversation_device` 的 `part`：一个对话的命令行和浏览器
    // 各选一台电脑（`web::working_device`，`docs/devices.md` 6.7）。
    "conversation_device_split",
    // `/api/cowork_reload_web`: the web files of a release with the same
    // server code (`SERVER-REV`) are taken without a restart
    // (`web::static_assets`).
    "reload_web",
    // `restart-intent.json` 写了再重启的，起来以后自己接上被打断的对话
    // （`restart_resume`）：Cowork 据此决定敢不敢到点强制重启。
    "resume_after_restart",
    // `/api/claude_settings_view` and `_save`: Claude Code's variables as rows,
    // and the settings file its sessions really read.
    crate::commands::claude_settings::FEATURE,
    // `/api/list_dispatch_board`：调度员聊天上方「派出去的活」那一条。
    crate::commands::dispatch_board::FEATURE,
];

/// 服务端原地换程序、agent 不断（`POST /api/handoff`，#1982）。不在 [`FEATURES`] 里：
/// 只有能交接的才报（[`features_for`]），控制面据此决定升级时调交接还是照旧重启。
pub const HANDOFF_FEATURE: &str = "handoff";

/// 能在接来的监听 socket 上服务（systemd 的 socket 激活、交接时带过去，`web::listen_fd`，
/// #2765）。只在 Unix 上报：控制面据此决定敢不敢把员工切到 unix socket。
pub const LISTEN_INHERITED_FEATURE: &str = "listen_inherited";

/// 这个服务端报的功能：[`FEATURES`]，能交接时（Linux 上的 `codeg-server`，不是
/// 「stdin 断开即退出」起的）再加 [`HANDOFF_FEATURE`]，Unix 上再加 [`LISTEN_INHERITED_FEATURE`]。
/// `exit_on_stdin_eof` 是 `CODEG_EXIT_ON_STDIN_EOF` 的值。
pub fn features_for(exit_on_stdin_eof: Option<&str>) -> Vec<&'static str> {
    let mut features = FEATURES.to_vec();
    if crate::handoff::unsupported_reason(exit_on_stdin_eof).is_none() {
        features.push(HANDOFF_FEATURE);
    }
    if cfg!(unix) {
        features.push(LISTEN_INHERITED_FEATURE);
    }
    features
}

/// 这个进程的 [`features_for`]。
pub fn features() -> Vec<&'static str> {
    let exit_on_stdin_eof = std::env::var(crate::runtime_lock::EXIT_ON_STDIN_EOF_ENV).ok();
    features_for(exit_on_stdin_eof.as_deref())
}

/// The contract as one value: the `server_info` frame carries it as is
/// (`ServerMsg::ServerInfo`), `/api/health` as [`health_fields`].
#[derive(Debug, Clone, serde::Serialize)]
pub struct ServerInfo {
    pub api_version: u32,
    pub min_desktop_version: &'static str,
    pub features: Vec<&'static str>,
}

pub fn server_info() -> ServerInfo {
    ServerInfo {
        api_version: API_VERSION,
        min_desktop_version: MIN_DESKTOP_VERSION,
        features: features(),
    }
}

/// The fields `/api/health` adds for clients.
pub fn health_fields() -> serde_json::Map<String, serde_json::Value> {
    let info = server_info();
    let mut fields = serde_json::Map::new();
    fields.insert("api_version".into(), info.api_version.into());
    fields.insert(
        "min_desktop_version".into(),
        info.min_desktop_version.into(),
    );
    fields.insert("features".into(), info.features.into());
    fields
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_fields_carry_the_contract() {
        let fields = health_fields();
        assert_eq!(fields["api_version"], serde_json::json!(API_VERSION));
        assert_eq!(
            fields["min_desktop_version"],
            serde_json::json!(MIN_DESKTOP_VERSION)
        );
        let mut expected = serde_json::json!([
            "cowork_info",
            "host_bridge_ws",
            "system_resources",
            "host_ssh",
            "host_devices",
            "conversation_device",
            "stop_host_device",
            "conversation_device_pick",
            "conversation_device_split",
            "reload_web",
            "resume_after_restart",
            "claude_settings",
            "dispatch_board"
        ]);
        if crate::handoff::unsupported_reason(
            std::env::var(crate::runtime_lock::EXIT_ON_STDIN_EOF_ENV)
                .ok()
                .as_deref(),
        )
        .is_none()
        {
            expected.as_array_mut().unwrap().push("handoff".into());
        }
        if cfg!(unix) {
            expected
                .as_array_mut()
                .unwrap()
                .push("listen_inherited".into());
        }
        assert_eq!(fields["features"], expected);
    }

    /// `handoff` 只在 Linux 上的 `codeg-server`（不是桌面版）报，「stdin 断开即退出」起的
    /// （桌面 app 起的本地 daemon）不报；别的功能照报。
    #[test]
    fn handoff_is_reported_only_where_a_handoff_can_run() {
        let server = cfg!(all(target_os = "linux", not(feature = "tauri-runtime")));
        assert_eq!(features_for(None).contains(&HANDOFF_FEATURE), server);
        assert_eq!(features_for(Some("0")).contains(&HANDOFF_FEATURE), server);
        assert!(!features_for(Some("1")).contains(&HANDOFF_FEATURE));
        for feature in FEATURES {
            assert!(features_for(Some("1")).contains(feature));
            assert!(features_for(None).contains(feature));
        }
        assert!(!FEATURES.contains(&HANDOFF_FEATURE), "只经 features_for 报");
    }

    #[test]
    fn server_info_and_health_say_the_same() {
        let info = serde_json::to_value(server_info()).unwrap();
        assert_eq!(info, serde_json::Value::Object(health_fields()));
    }

    #[test]
    fn the_shell_feature_is_the_one_desktops_look_for() {
        assert!(FEATURES.contains(&crate::host_ssh::tunnel::FEATURE));
        assert!(FEATURES.contains(&crate::web::host_devices::FEATURE));
        assert!(FEATURES.contains(&crate::web::working_device::FEATURE));
        assert!(FEATURES.contains(&crate::web::working_device::PICK_FEATURE));
        assert!(FEATURES.contains(&crate::web::working_device::SPLIT_FEATURE));
        assert!(FEATURES.contains(&crate::web::host_devices::STOP_FEATURE));
    }

    #[test]
    fn min_desktop_version_is_semver() {
        assert!(semver::Version::parse(MIN_DESKTOP_VERSION).is_ok());
    }
}
