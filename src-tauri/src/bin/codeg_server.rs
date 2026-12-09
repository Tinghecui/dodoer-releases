use std::future::IntoFuture;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use codeg_lib::app_state::AppState;
use codeg_lib::web::event_bridge::{EventEmitter, WebEventBroadcaster};
use codeg_lib::web::listen_fd::{Pausable, ServerListener};
use codeg_lib::web::{
    addresses_for_bind, advertise_host, resolve_persisted_server_token, WebServerState,
};

fn main() -> ExitCode {
    // Capture our own executable path before anything can rename it (an
    // in-place upgrade swaps the binary mid-run; `current_exe()` would then
    // resolve to a `" (deleted)"` path on Linux). Cheap, single-shot.
    codeg_lib::update::runtime::prime_self_exe();
    // 交接（#1982）原地换程序时换成启动时的 `argv[0]`（服务器上是一个软链），命令行原样带过去。
    codeg_lib::handoff::exec::record_argv();

    // Support --version flag
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }

    // `--handoff-check <清单文件>`：原地换程序之前，旧程序用将要换上去的这个程序跑一遍，
    // 看它认不认这份交接清单（#1982）。只读这个文件就退出：在读令牌（fd 0）、开日志、
    // 开库之前，不碰数据库、不碰清单里列的 fd。
    if let Some(code) = codeg_lib::handoff::run_check_flag(&args) {
        return ExitCode::from(code);
    }

    // `--supervise`: run as the process supervisor that owns the worker's
    // lifecycle (PID 1 in Docker). It spawns `codeg-server` without this
    // flag and relaunches it after an in-place upgrade. Never returns.
    if args.iter().any(|a| a == "--supervise") {
        // This mode never reaches init_server(); install a stderr-only
        // subscriber so the supervisor's diagnostics still reach Docker logs.
        let _log_guard = codeg_lib::logging::init::init_stderr_only();
        // Cowork fork: refuse when Cowork secrets / cowork mode are set (the
        // supervisor never runs `cowork::init_process_env`).
        if let Err(err) = codeg_lib::cowork::supervise_preflight() {
            eprintln!("[SERVER][FATAL] {err}");
            return ExitCode::from(2);
        }
        codeg_lib::supervise::run();
    }

    // When invoked as a git credential helper (by the script written via
    // `git_credential::create_credential_helper_script`), respond to git's
    // credential protocol on stdin and exit. Mirrors the desktop binary's
    // early-exit in `main.rs` so server deployments don't accidentally try
    // to start a second server instance per `git credential` invocation.
    if args.iter().any(|a| a == "--credential-helper") {
        // Subprocess mode, before init_server(): stderr-only subscriber so
        // helper diagnostics aren't dropped, while stdout stays the git
        // credential protocol channel.
        let _log_guard = codeg_lib::logging::init::init_stderr_only();
        codeg_lib::git_credential::run_credential_helper();
        return ExitCode::SUCCESS;
    }

    // Cowork fork: COWORK_* aliases, CODEG_TOKEN_FILE, CODEG_PROJECTS_ROOT,
    // and stripping the token/password variables so no child inherits them.
    // First thing that reads the environment, while still single-threaded.
    if let Err(err) = codeg_lib::cowork::init_process_env() {
        eprintln!("[SERVER][FATAL] {err}");
        return ExitCode::from(2);
    }

    // Cowork（#2765）：systemd 的 socket 激活交来的监听 socket（fd 3）。还是单线程：
    // `LISTEN_*` 从环境里去掉，子进程不会以为是给它的。
    #[cfg(unix)]
    let systemd_listener = match codeg_lib::web::listen_fd::take_systemd() {
        Ok(fd) => fd,
        Err(err) => {
            eprintln!("[SERVER][FATAL] {err}");
            return ExitCode::from(2);
        }
    };

    // PATH initialisation MUST happen before the tokio runtime is created.
    // std::env::set_var is not thread-safe (unsafe in Rust edition 2024);
    // #[tokio::main] would spawn worker threads before we reach this point.
    codeg_lib::process::ensure_node_in_path();
    codeg_lib::process::ensure_user_npm_prefix_in_path();

    // Resolve and pin `CODEG_DATA_DIR` before any threads exist.
    //
    // Two things matter here, both single-shot:
    //
    // 1. Absolutize: child processes (notably the credential helper
    //    subprocess invoked by git from inside the user's repo) inherit
    //    the env var and use it via `keyring_store::tokens_file_path` to
    //    find `tokens.json`. A relative `CODEG_DATA_DIR=data` would
    //    otherwise resolve against git's CWD, not the server's startup
    //    CWD, and the helper would silently miss the token file even
    //    though we found the database.
    //
    // 2. Fill in the default if unset, so every downstream resolver —
    //    `paths::codeg_uploads_root`, `paths::codeg_pets_root`,
    //    the credential subprocess — converges on the same root the
    //    server itself chose for the database. Without this, a default
    //    deployment (env var unset) puts the DB under
    //    `dirs::data_dir()/codeg` but uploads under `~/.codeg/uploads`,
    //    splitting the persistent surface across two filesystem roots
    //    and silently breaking single-volume backups, container mounts,
    //    and any `file://` URI in session history that points at an
    //    upload.
    //
    // `std::env::set_var` is not thread-safe (unsafe in Rust edition
    // 2024); doing this before the tokio runtime is built guarantees we
    // are still single-threaded.
    let resolved_data_dir = std::env::var("CODEG_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| default_data_dir());
    let resolved_data_dir = codeg_lib::git_credential::absolutize(&resolved_data_dir);
    std::env::set_var("CODEG_DATA_DIR", &resolved_data_dir);
    // 交接（#1982）：原地换上来的程序先收下上一代交出来的连接：清单改名存档、清单里的 fd
    // 补上 close-on-exec、agent 的临时目录登记回去。在这里做：还是单线程、还没起任何
    // 子进程（不会带走这些 fd）、启动清扫之前（不删这些临时目录）。日志等日志开了再打。
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut boot = Boot {
        #[cfg(target_os = "linux")]
        handoff: codeg_lib::handoff::adopt::take_at_boot(&resolved_data_dir),
        #[cfg(unix)]
        listener: None,
    };
    #[cfg(unix)]
    boot.take_listener(systemd_listener);
    // This process's `codeg-cli` discovery file, for everything it starts: a
    // CLI run from one of its terminals or agents connects back to THIS
    // runtime, not to whichever else shares the data directory. Overrides a
    // value inherited from a runtime this one was started from.
    std::env::set_var(
        codeg_lib::cli_run::discovery::ENDPOINT_FILE_ENV,
        codeg_lib::cli_run::discovery::file_for(&resolved_data_dir, std::process::id()),
    );

    // The codeg-cli installed beside this server, first on the PATH of its
    // terminals and agents and named in CODEG_CLI (`cli_run::shim`): the
    // matching one, whatever else is on their PATH (#171). After the PATH
    // fixes above, which rewrite PATH; `remember` is what the terminal and
    // the agent launch read to put its directory first again.
    if let Some(layout) =
        codeg_lib::cli_run::shim::plan_server(&codeg_lib::update::runtime::self_exe())
    {
        layout.export();
        layout.remember();
    }

    // Install the logging subscriber now that CODEG_DATA_DIR is pinned (the logs
    // dir resolves from it). Doing it here — before the first server diagnostic
    // below — captures even the CODEG_HOME warning and the FATAL upload-quota
    // abort. Hold the guard for the whole process so buffered file lines flush
    // on a graceful exit.
    // 交接（#1982）在 `execve` 之前要把它丢掉（`execve` 不跑析构），所以放在交接拿得到的地方；
    // 平时和原来一样，`main` 返回时丢掉。
    let _log_guard =
        codeg_lib::handoff::exec::HeldLogGuard::hold(codeg_lib::logging::init::init_server());
    codeg_lib::cowork::log_startup();
    boot.log();
    // Cowork fork: Sentry, when CODEG_TELEMETRY_* says so (`telemetry`). Now,
    // before any thread exists: threads started later inherit the client.
    // Dropped before `_log_guard`, so what is queued is sent first.
    let _telemetry = codeg_lib::telemetry::init_server();

    // macOS must not pause the process every agent session runs through when
    // memory runs out. Upstream does this in the desktop app, where the daemon
    // is in-process; here the app's daemon is this server, started as a child.
    #[cfg(target_os = "macos")]
    codeg_lib::process::opt_out_of_low_swap_suspension();

    // `CODEG_HOME` overrides `CODEG_DATA_DIR` for uploads/pets inside
    // `paths::codeg_*_root` (legacy `~/.codeg/` layout). If both are set
    // and resolve to different roots, the database and uploads land on
    // different filesystems — a silent split. Warn loudly so the
    // operator notices before relying on a backup or volume mount that
    // only covers one of them.
    if let Some(home) = std::env::var_os("CODEG_HOME").filter(|s| !s.is_empty()) {
        let home_path = codeg_lib::git_credential::absolutize(std::path::Path::new(&home));
        if home_path != resolved_data_dir {
            tracing::warn!(
                "[paths][WARN] CODEG_HOME ({}) and CODEG_DATA_DIR ({}) point at different roots. \
                 Uploads/pets follow CODEG_HOME; the database follows CODEG_DATA_DIR. \
                 Unset one or align them to avoid split state.",
                home_path.display(),
                resolved_data_dir.display()
            );
        }
    }

    // Strict-mode quota validation runs before any I/O. Failing fast
    // here means a misconfigured strict deployment never reaches the
    // tokio runtime, never binds a port, and never persists config —
    // the operator sees the FATAL line and a clean exit code 2.
    codeg_lib::web::handlers::files::log_upload_quota_config_at_startup();
    if let Err(err) = codeg_lib::web::handlers::files::validate_upload_quota_config() {
        tracing::error!("[uploads][FATAL] {err}; aborting startup.");
        // Return (don't process::exit) so `_log_guard` drops on the way out and
        // flushes the non-blocking file appender before the process ends.
        return ExitCode::from(2);
    }

    // The opt-in proxy-JWT authentication is all-or-nothing: a half-set or
    // misspelled configuration aborts here rather than serving with an
    // authentication the operator did not mean (see `web::proxy_auth`).
    let proxy_auth_config = match codeg_lib::web::proxy_auth::ProxyAuthConfig::from_env() {
        Ok(config) => config,
        Err(err) => {
            tracing::error!("[AUTH][FATAL] {err}; aborting startup.");
            return ExitCode::from(2);
        }
    };

    // 端口和网页目录配错了不再悄悄换成默认端口或别的目录：在打开数据库、
    // 监听之前报出变量名、值和改法，退出码 2（`web::server_config`）。
    let startup_config = match codeg_lib::web::server_config::StartupConfig::from_env() {
        Ok(config) => config,
        Err(err) => {
            tracing::error!("[SERVER][FATAL] {err}; aborting startup.");
            return ExitCode::from(2);
        }
    };

    // Before anything opens the database (see `runtime_lock`): every server
    // shares the data directory, and waits while a `codeg-cli --standalone`
    // server has it — which itself takes it alone, or leaves untouched.
    // 交接换上来的程序也在这里重新拿锁（上一代的锁随 close-on-exec 在 `execve` 时放掉了）：
    // 清单在上面已经收下，这之前没有任何东西碰数据库。
    // 启动时要不要把上次留下的 `in_progress` 标成被打断：探测一定在拿自己的锁之前
    // （拿了以后自己的锁也算「别人」）。桌面版的子进程也扫：app 拿着共享锁但自己不跑智能体，
    // 子进程崩了 app 会重启它，只按「只有自己」判断的话永远扫不到。
    let scan_stranded_turns = codeg_lib::runtime_lock::no_other_runtime(&resolved_data_dir)
        || std::env::var(codeg_lib::local_daemon::CHILD_ENV).is_ok_and(|v| v == "1");
    let exclusive = std::env::var(codeg_lib::runtime_lock::EXCLUSIVE_ENV).is_ok_and(|v| v == "1");
    let _runtime_lock = match codeg_lib::runtime_lock::hold_for_server(&resolved_data_dir) {
        Ok(Some(lock)) => Some(lock),
        Ok(None) => {
            tracing::error!(
                "[SERVER] {} is in use by another codeg; a --standalone server needs it alone",
                resolved_data_dir.display()
            );
            return ExitCode::from(codeg_lib::runtime_lock::BUSY_EXIT_CODE);
        }
        Err(e) if exclusive => {
            tracing::error!(
                "[SERVER][FATAL] cannot take {} alone: {e}",
                resolved_data_dir.display()
            );
            return ExitCode::from(1);
        }
        Err(e) if codeg_lib::runtime_lock::locking_unsupported(&e) => {
            tracing::warn!(
                "[SERVER][WARN] {} cannot lock files ({e}); going on without, so a \
                 `codeg-cli --standalone` there would not see this server",
                resolved_data_dir.display()
            );
            None
        }
        Err(e) => {
            // Not run unlocked: a private server could be using the database.
            tracing::error!(
                "[SERVER][FATAL] cannot lock {} for this runtime: {e}",
                resolved_data_dir.display()
            );
            return ExitCode::from(1);
        }
    };

    // A `codeg-cli --standalone` server ends with the codeg-cli that started
    // it: its stdin closes when that process is gone, a crash included.
    // 桌面版的本地 daemon 也是这样（app 被强杀、崩溃，Windows 上正常退出也是）。
    // 读到 EOF 后不直接退出：通知 `cowork::graceful_shutdown` 走和收到停机信号
    // 同一条路（取消回合、关终端、断开智能体），自己等 STDIN_EOF_EXIT_AFTER 兜底。
    let stdin_closed = if std::env::var(codeg_lib::runtime_lock::EXIT_ON_STDIN_EOF_ENV)
        .is_ok_and(|v| v == "1")
    {
        let endpoint =
            codeg_lib::cli_run::discovery::file_for(&resolved_data_dir, std::process::id());
        let (closed_tx, closed_rx) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            use std::io::Read;
            let mut stdin = std::io::stdin();
            let mut sink = [0u8; 256];
            while matches!(stdin.read(&mut sink), Ok(n) if n > 0) {}
            // No CLI may find this process once it is gone, and its broker
            // socket goes with it: `exit` runs no destructor to remove either.
            let _ = std::fs::remove_file(&endpoint);
            #[cfg(unix)]
            let _ = std::fs::remove_file(
                codeg_lib::acp::delegation::listener::default_socket_path(&std::env::temp_dir()),
            );
            let _ = closed_tx.send(());
            // 兜底：正常情况下 `graceful_shutdown` 先走完、`main` 先返回。
            std::thread::sleep(STDIN_EOF_EXIT_AFTER);
            std::process::exit(0);
        });
        Some(closed_rx)
    } else {
        None
    };

    // `main` returns the worker's exit code so `_log_guard` drops here — after
    // the runtime finishes — flushing any buffered file logs on a clean exit.
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("Failed to build tokio runtime")
        .block_on(async_main(
            proxy_auth_config,
            startup_config,
            stdin_closed,
            scan_stranded_turns,
            boot,
        ))
}

/// 启动时收下的交接（#1982 第 7 行），只有 Linux 上有；还有接来的监听 socket（#2765）。
struct Boot {
    #[cfg(target_os = "linux")]
    handoff: codeg_lib::handoff::adopt::BootFinding,
    /// 接来的监听 socket：交接时上一代带过来的，或者 systemd 交的。
    #[cfg(unix)]
    listener: Option<std::os::fd::OwnedFd>,
}

impl Boot {
    /// 交接清单里带了监听 socket 就用它（原地换程序以后 systemd 的变量已经没了），
    /// 不然用 systemd 交的。
    #[cfg(unix)]
    fn take_listener(&mut self, systemd: Option<std::os::fd::OwnedFd>) {
        #[cfg(target_os = "linux")]
        if let codeg_lib::handoff::adopt::BootFinding::Found(handoff) = &mut self.handoff {
            if let Some(listener) = handoff.listener.take() {
                self.listener = Some(listener);
                return;
            }
        }
        self.listener = systemd;
    }

    /// 日志开了以后打：有没有清单、认不认领、哪些连接的 fd 已经不在。
    fn log(&self) {
        #[cfg(target_os = "linux")]
        match &self.handoff {
            codeg_lib::handoff::adopt::BootFinding::Nothing => {}
            codeg_lib::handoff::adopt::BootFinding::Ignored(reason) => tracing::warn!(
                "[handoff] not adopting from the handoff manifest, starting normally: {reason}"
            ),
            codeg_lib::handoff::adopt::BootFinding::Found(handoff) => {
                tracing::info!(
                    "[handoff] handoff manifest found: {} connection(s) to adopt",
                    handoff.connections.len()
                );
                for (id, reason) in &handoff.dropped {
                    tracing::warn!("[handoff] connection {id} cannot be adopted: {reason}");
                }
                if let Some(reason) = &handoff.listener_problem {
                    tracing::warn!("[handoff] the listening socket cannot be taken over: {reason}");
                }
            }
        }
    }

    /// 启动扫描不把它们当遗留 `in_progress` 的对话：交接清单里的，由原来的 agent 接着跑。
    fn keep_conversations(&self) -> Vec<i32> {
        #[cfg(target_os = "linux")]
        if let codeg_lib::handoff::adopt::BootFinding::Found(handoff) = &self.handoff {
            return handoff.conversation_ids();
        }
        Vec::new()
    }
}

/// stdin 关闭以后最多等这么久就退出：停机要先取消回合（最多 5 秒）、断开智能体
/// （不理 SIGTERM 的每个约 0.7 秒），10 秒可能不够。
const STDIN_EOF_EXIT_AFTER: std::time::Duration = std::time::Duration::from_secs(20);

async fn async_main(
    proxy_auth_config: Option<codeg_lib::web::proxy_auth::ProxyAuthConfig>,
    startup_config: codeg_lib::web::server_config::StartupConfig,
    stdin_closed: Option<tokio::sync::oneshot::Receiver<()>>,
    scan_stranded_turns: bool,
    #[cfg_attr(not(unix), allow(unused_mut))] mut boot: Boot,
) -> ExitCode {
    #[cfg(unix)]
    let inherited_listener = boot.listener.take();
    // 已在 `main` 里校验过；没设置仍用 3080。
    let port: u16 = startup_config.port.unwrap_or(3080);
    let host = std::env::var("CODEG_HOST").unwrap_or_else(|_| "0.0.0.0".to_string());
    // CODEG_DATA_DIR was already resolved and absolutized in `main()` so
    // all path resolvers across the process see the same root. Read it
    // back rather than re-deriving the default.
    let data_dir =
        PathBuf::from(std::env::var("CODEG_DATA_DIR").expect("CODEG_DATA_DIR set by main()"));
    let static_dir_env = startup_config
        .static_dir
        .map(|dir| dir.to_string_lossy().into_owned());

    // Cowork fork: pinned to its real path for the life of the process, until
    // `cowork_reload_web` swaps it (`web::static_assets`).
    let static_assets = Arc::new(codeg_lib::web::static_assets::StaticAssets::pin_standalone(
        static_dir_env,
    ));
    let app_version = env!("CARGO_PKG_VERSION");

    // Staged-upgrade marker lifecycle. The marker is a proof token: it stays on
    // disk for the whole trial window so a second self-update is refused while
    // this freshly-swapped version is still unproven (re-swapping would clobber
    // the only good `.bak` and make a trial-failure rollback restore the
    // unproven version).
    if codeg_lib::update::runtime::is_supervised() {
        // Supervised trial: if this launch is the trial of a freshly-swapped
        // version (marker present), keep the marker until we have stayed up
        // past the trial window — at which point the upgrade is proven and the
        // marker is cleared so future updates are allowed again. The supervisor
        // only peeks at the marker to set probation; clearing is the worker's
        // job. If this version can't survive the window the supervisor rolls it
        // back first (which clears the marker), so this task never fires.
        if codeg_lib::update::install::upgrade_staged() {
            let trial = codeg_lib::update::runtime::upgrade_trial_secs();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(trial)).await;
                let _ = codeg_lib::update::install::take_upgrade_staged();
            });
        }
    } else {
        // Standalone (non-supervised) self-update re-execs this binary in place,
        // with no supervisor and thus no trial/rollback. Clear the marker on
        // startup so a re-exec'd upgrade doesn't leave it behind and block every
        // future update with "already staged".
        let _ = codeg_lib::update::install::take_upgrade_staged();
    }

    tracing::info!("[SERVER] codeg-server v{}", app_version);
    tracing::info!("[SERVER] Data directory: {}", data_dir.display());
    tracing::info!(
        "[SERVER] Static directory: {}",
        static_assets.current().display()
    );

    // Initialize database
    codeg_lib::cowork::secure_db_files(&data_dir);
    let db = codeg_lib::db::init_database(&data_dir, app_version)
        .await
        .expect("Failed to initialize database");
    codeg_lib::cowork::secure_db_files(&data_dir);

    // 任何引擎和服务起来之前：上次没跑完（崩溃、被杀、断电）留下的回合标成被打断。
    // 交接清单里的对话不扫：原来的 agent 进程还在，换完接着跑。
    if scan_stranded_turns {
        codeg_lib::commands::conversations::interrupt_stranded_turns_except_core(
            &db.conn,
            &boot.keep_conversations(),
        )
        .await;
    }

    // Logging phase 2: override the default level from the persisted
    // `logging.level` now that the DB is open. Phase 3 (wiring the emitter)
    // happens once AppState exists, below.
    codeg_lib::logging::init::apply_persisted_level(&db.conn).await;

    // Resolve the access token *after* the DB is up so a generated token can be
    // persisted and reused across restarts (a self-update restart must not
    // rotate it). An empty/whitespace CODEG_TOKEN is treated as unset.
    let mut token_generated = false;
    let token = resolve_persisted_server_token(
        &db.conn,
        codeg_lib::cowork::token_override(),
        &mut token_generated,
    )
    .await;
    if token_generated {
        // Operator-facing startup notice on stderr ONLY: the access token is a
        // bearer credential and must never enter the durable log files or the
        // in-app log viewer. `eprintln!` bypasses the tracing sinks (file +
        // ring buffer); only the local terminal / Docker stderr sees it.
        eprintln!(
            "[SERVER] No CODEG_TOKEN set; generated an access token (persisted): {}",
            codeg_lib::cowork::token_for_log(&token)
        );
        eprintln!("[SERVER] Pin your own by setting the CODEG_TOKEN environment variable.");
    }

    // Restore and apply saved system proxy settings before any network operation.
    // reqwest clients (including the LazyLock in check_app_update) cache the proxy
    // config at build time, so this must run before the first one is constructed.
    codeg_lib::init_proxy_from_db(&db.conn).await;

    // Create shared broadcaster + internal ACP event bus.
    let broadcaster = Arc::new(WebEventBroadcaster::new());
    let event_bus_metrics = Arc::new(codeg_lib::acp::EventBusMetrics::default());
    let acp_event_bus = Arc::new(codeg_lib::acp::InternalEventBus::new(
        event_bus_metrics.clone(),
    ));
    let emitter = EventEmitter::web_only(broadcaster.clone(), acp_event_bus.clone());

    // Build AppState
    let pet_state_handle = codeg_lib::pet_state_mapper::new_pet_state_handle();
    let connection_manager = codeg_lib::app_state::default_connection_manager();
    let cli_runs = codeg_lib::cli_run::CliRunService::new(
        &db,
        &connection_manager,
        emitter.clone(),
        acp_event_bus.clone(),
        data_dir.clone(),
        codeg_lib::cli_run::wire::RuntimeKind::Server,
    );
    let cli_access = codeg_lib::cli_run::CliAccess::new(cli_runs.clone(), data_dir.clone());
    let delegation =
        codeg_lib::boot::DelegationStack::build(&connection_manager, &db.conn, &data_dir);
    let state = Arc::new(AppState {
        db,
        connection_manager,
        terminal_manager: codeg_lib::app_state::default_terminal_manager(),
        event_broadcaster: broadcaster,
        acp_event_bus: acp_event_bus.clone(),
        emitter,
        data_dir,
        web_server_state: WebServerState::new(),
        chat_channel_manager: codeg_lib::app_state::default_chat_channel_manager(),
        workspace_transfer: Arc::new(
            codeg_lib::workspace_transfer::WorkspaceTransferManager::new_from_env(),
        ),
        pet_state: pet_state_handle,
        delegation_broker: delegation.broker.clone(),
        delegation_tokens: delegation.tokens.clone(),
        delegation_socket_path: delegation.socket_path.clone(),
        feedback_config: delegation.feedback.clone(),
        question_config: delegation.question.clone(),
        session_info_config: delegation.session_info.clone(),
        chat_authoring_config: delegation.chat_authoring.clone(),
        browser_tools_config: delegation.browser_tools.clone(),
        computer_tools_config: delegation.computer_tools.clone(),
        computer_service: std::sync::OnceLock::new(),
        host_registry: Default::default(),
        system_op_lock: codeg_lib::app_state::default_system_op_lock(),
        update_state: codeg_lib::app_state::default_update_state(),
        cli_runs,
        cli_access,
    });
    // Logging phase 3: wire the emitter so the Logs viewer's live tail
    // (`logs://appended`) reaches WS clients.
    if let Some(hub) = codeg_lib::logging::hub::log_hub() {
        hub.set_emitter(state.emitter.clone());
    }

    // Cowork 加的：数据目录里的 `live-state.json`（哪些对话在跑、哪些在等人），给 CoTeam
    // 的团队视图读（`acp::live_state`）。一有连接表就写一次（这时还没有连接），盖掉上次
    // 留下的，不等后面聊天通道自动连接这些可能很慢的步骤。桌面版自己的 daemon 不写。
    let live_state = if codeg_lib::acp::live_state::enabled_for(
        std::env::var(codeg_lib::local_daemon::CHILD_ENV)
            .ok()
            .as_deref(),
    ) {
        Some(
            codeg_lib::acp::live_state::LiveStateTask::start(
                state.connection_manager.clone_ref(),
                &state.data_dir,
            )
            .await,
        )
    } else {
        None
    };

    // The daemon, started the same way the desktop app starts it (`boot`,
    // steps in its order); what follows each step here is what only the
    // server has.
    let daemon = codeg_lib::boot::Daemon {
        conn: &state.db.conn,
        data_dir: &state.data_dir,
        connection_manager: &state.connection_manager,
        chat_channels: &state.chat_channel_manager,
        broadcaster: &state.event_broadcaster,
        bus: &state.acp_event_bus,
        emitter: &state.emitter,
        pet_state: &state.pet_state,
        delegation: &delegation,
    };
    codeg_lib::boot::spawn_startup_housekeeping(daemon.conn, daemon.data_dir, daemon.emitter);
    // Before the server takes a request, so even the first companion launch
    // sees the operator's configured behavior. Server mode never advertises
    // the browser-tools group (there are no native tabs here), but the flag
    // is one setting shared by both runtimes.
    codeg_lib::boot::apply_persisted_settings(daemon.conn, daemon.connection_manager, &delegation)
        .await;
    // Computer use: only where whoever runs this server says so, by
    // CODEG_COMPUTER_USE — the server's web clients then share this
    // machine's windows with agents, and Stop them, from the panel. Nothing
    // else here can: a web client holds the token, not the machine.
    if computer_use_requested() {
        let service = codeg_lib::commands::computer::ComputerService::start(
            codeg_lib::commands::computer::ComputerHost::Server {
                broadcaster: state.event_broadcaster.clone(),
                emitter: state.emitter.clone(),
            },
            state.computer_tools_config.clone(),
        );
        let _ = state.computer_service.set(service);
        eprintln!(
            "[SERVER] Computer use is offered (CODEG_COMPUTER_USE): this server's web clients \
             may share this machine's windows with agents."
        );
        if !has_desktop_session() {
            tracing::warn!(
                "[SERVER] CODEG_COMPUTER_USE is set, but this process does not look like it \
                 runs in a desktop session; computer use will report what stops it"
            );
        }
    }
    // A server an earlier install.ps1 put in %LOCALAPPDATA%\codeg shares that
    // folder with the desktop app once it is installed there too: each
    // install replaces the other's codeg-mcp.exe, codeg-computer-helper.exe
    // and web\. install.ps1 moves the server out.
    // 桌面版自己的 daemon（`local_daemon` 带 CODEG_EXIT_ON_STDIN_EOF=1 起）本来
    // 就装在 codeg.exe 旁边，不提示。
    #[cfg(windows)]
    if install_ps1_hint_due(
        std::env::current_exe().is_ok_and(|exe| beside_the_desktop_app(&exe)),
        std::env::var(codeg_lib::runtime_lock::EXIT_ON_STDIN_EOF_ENV)
            .ok()
            .as_deref(),
    ) {
        eprintln!(
            "[SERVER] This codeg-server is in the codeg desktop app's folder, where each \
             replaces the other's codeg-mcp.exe, codeg-computer-helper.exe and web\\. Re-run \
             install.ps1 to move it to %LOCALAPPDATA%\\codeg-server."
        );
    }
    // Cowork fork: a desktop app's own daemon (`local_daemon`) has the app's
    // browser tabs and computer use, over the app's host bridge.
    let host_bridge = codeg_lib::host_bridge::HostBridgeClient::from_env();
    if host_bridge.is_some() {
        // Said before any session could ask whether to offer the tools, as
        // the desktop app says it for itself.
        state.computer_tools_config.mark_served();
        tracing::info!("[SERVER] browser and computer use come from the desktop app (host bridge)");
    }
    // Browser tabs, either way: the desktop app's own daemon reaches the
    // app's over the host bridge; any other server, those of a desktop app
    // connected to it (`host_register` on `/ws/events`). With none connected
    // the tools answer that the person should open the workspace there.
    state.browser_tools_config.mark_served();
    // Cowork fork: the person's devices, where this server reaches them
    // through the desktop apps connected to it (`web::working_device`).
    // Before any agent starts: its tools are decided at launch.
    if host_bridge.is_none() {
        use codeg_lib::web::working_device::{install, DeviceTools, LiveConversations};
        install(Arc::new(DeviceTools::new(
            Arc::clone(&state.host_registry),
            Arc::new(LiveConversations {
                manager: state.connection_manager.clone_ref(),
                db: state.db.conn.clone(),
            }),
            Arc::new(codeg_lib::acp::manager::ConnectionManagerQuestionLookup {
                manager: Arc::new(state.connection_manager.clone_ref()),
            }),
        )));
    }
    // Cowork fork: which conversations use one of the person's computers
    // now — a device's browser or shell here, the app's browser in its own
    // daemon — for the mark on their row and tab (`web::session_usage`).
    codeg_lib::web::session_usage::install(codeg_lib::web::session_usage::SessionUsage::new(
        state.emitter.clone(),
        Arc::new(codeg_lib::web::session_usage::LiveCallerConversations {
            manager: state.connection_manager.clone_ref(),
            db: state.db.conn.clone(),
        }),
    ));
    codeg_lib::boot::start_delegation_service(
        &daemon,
        match &host_bridge {
            Some(bridge) => {
                Arc::new(bridge.clone()) as Arc<dyn codeg_lib::acp::browser_tools::BrowserToolAccess>
            }
            // No native webviews in this process: the tabs of a desktop app
            // connected to it, when one lends them (Cowork fork). What a web
            // user sees in a "browser tab" is an iframe their own browser
            // renders, which nothing here can reach.
            None => Arc::new(codeg_lib::web::host_browser::RemoteHostBrowser::new(
                Arc::clone(&state.host_registry),
            )) as Arc<dyn codeg_lib::acp::browser_tools::BrowserToolAccess>,
        },
        match (&host_bridge, state.computer_service.get()) {
            (Some(bridge), _) => Arc::new(bridge.clone())
                as Arc<dyn codeg_lib::acp::computer_tools::ComputerToolAccess>,
            // The screen this server runs on, where it is let share it
            // (`CODEG_COMPUTER_USE`); none otherwise.
            (None, Some(service)) => Arc::new(
                codeg_lib::commands::computer::McpComputerTools::new(service.clone()),
            )
                as Arc<dyn codeg_lib::acp::computer_tools::ComputerToolAccess>,
            (None, None) => Arc::new(codeg_lib::acp::computer_tools::NoComputerDesktop),
        },
    );

    // 交接（#1982 第 7 行）：委派服务有了以后、开始接请求以前，一条一条认领上一代交出来的
    // 连接（委派令牌登记回去），认领上的对话从 `restart-resume.json` 里去掉（下面
    // `run_live` 只接没认领上的）。交接前被取消的回合各发一句接着做，发到原来那条连接。
    #[cfg(target_os = "linux")]
    if let codeg_lib::handoff::adopt::BootFinding::Found(handoff) = boot.handoff {
        let host = codeg_lib::handoff::adopt::ServerAdoptHost {
            db: codeg_lib::db::AppDatabase {
                conn: state.db.conn.clone(),
            },
            manager: state.connection_manager.clone_ref(),
            emitter: state.emitter.clone(),
            data_dir: state.data_dir.clone(),
        };
        let report = codeg_lib::handoff::adopt::adopt_all(&host, &state.data_dir, handoff).await;
        tokio::spawn(async move {
            codeg_lib::handoff::adopt::send_auto_messages(&host, report.messages).await;
        });
    }
    #[cfg(not(target_os = "linux"))]
    let _ = boot;

    // Awaited: auto-connect has been tried for every chat channel before the
    // server binds.
    codeg_lib::boot::start_chat_channels(&daemon).await;

    let services = codeg_lib::boot::spawn_daemon_services(
        &daemon,
        &codeg_lib::boot::DaemonOptions {
            // Cowork fork: no config-sync uploader behind the portal (it
            // would upload the stored API keys).
            config_sync: !codeg_lib::cowork::settings().portal,
        },
    );

    // Cowork fork: a desktop app's own daemon also feeds the app's pet panel
    // (`pet://sessions`), which the desktop app used to build in-process.
    if std::env::var(codeg_lib::local_daemon::CHILD_ENV).is_ok_and(|v| v == "1") {
        tokio::spawn(codeg_lib::pet_sessions::pet_sessions_subscriber_task(
            state.acp_event_bus.clone(),
            state.event_broadcaster.clone(),
            state.emitter.clone(),
            state.connection_manager.clone_ref(),
            state.db.conn.clone(),
        ));
    }

    // Cowork fork: the book of the person's devices (`web::host_devices`,
    // `docs/devices.md`), read back before any app registers.
    codeg_lib::web::host_devices::start(&state).await;

    // Cowork fork: `ssh desktop` from this server's agents to the computer
    // a desktop app lends them (`web::host_tunnel`, `docs/host-ssh.md`). Not
    // for a desktop app's own daemon: its agents are on that computer.
    if !std::env::var(codeg_lib::local_daemon::CHILD_ENV).is_ok_and(|v| v == "1") {
        let host_tunnels = codeg_lib::web::host_tunnel::HostTunnels::new(
            Arc::clone(&state.host_registry),
            &state.data_dir,
            Some(state.web_server_state.shutdown_signal()),
        );
        state.cli_runs.set_host_tunnels(Arc::clone(&host_tunnels));
        host_tunnels.spawn_file_sync();
    }

    // Headless `codeg-cli` runs: the policy backstop here; the loopback
    // listener and its discovery file once the server has its own socket
    // (below), so a server that fails to start publishes none.
    state.cli_runs.spawn_background();

    // Sweep abandoned upload staging files from any prior run before
    // serving the first request. The quota log/validate ran earlier in
    // `main` so strict-mode misconfigurations abort before we touch
    // disk; no second log line here.
    codeg_lib::web::handlers::files::purge_upload_staging().await;

    // Build router
    let proxy_auth = match proxy_auth_config {
        None => None,
        Some(config) => match codeg_lib::web::proxy_auth::ProxyJwtAuth::new(config) {
            Ok(auth) => {
                let config = auth.config();
                tracing::info!(
                    "[AUTH] proxy-jwt on: header {}, issuer {}, audience {}, keys from {}",
                    config.header,
                    config.issuer,
                    config.audience,
                    config.jwks_url
                );
                auth.prime().await;
                Some(Arc::new(auth))
            }
            Err(err) => {
                tracing::error!("[AUTH][FATAL] proxy-jwt key client: {err}; aborting startup.");
                return ExitCode::from(1);
            }
        },
    };

    let shutdown_signal = state.web_server_state.shutdown_signal();
    let router = codeg_lib::web::router::build_router_with_proxy_auth(
        state.clone(),
        token.clone(),
        proxy_auth,
        static_assets,
        shutdown_signal,
    );

    // Bind
    let listener = match listen(
        &host,
        port,
        #[cfg(unix)]
        inherited_listener,
    )
    .await
    {
        Ok(listener) => listener,
        Err(code) => return code,
    };

    // Command-line access, unless the setting is off. Every return after this
    // point stops it again (the serve error path and the end of `main`).
    state.cli_access.start_if_enabled(&state.db.conn).await;

    let local_addr = listener.local_addr();
    // Cowork（#2765）：unix socket 没有端口，记成 `unix:<路径>`、端口 0。
    let unix_path = listener.is_unix().then(|| {
        listener
            .unix_path()
            .map(|p| p.display().to_string())
            .unwrap_or_default()
    });
    let actual_port = match &unix_path {
        Some(_) => 0,
        None => local_addr.map(|a| a.port()).unwrap_or(port),
    };
    // `CODEG_HOST` may be `localhost` or a bracketed IPv6 (`[::1]`); advertise
    // the concrete IP the socket bound to, not the raw config string.
    let advertised_host = match &unix_path {
        Some(path) => format!("unix:{path}"),
        None => advertise_host(local_addr, &host),
    };

    // Publish runtime state so the settings page (served by us) shows
    // the truth — running on `actual_port` with this token — instead of
    // the placeholder "stopped" that triggers the stale-port banner.
    state
        .web_server_state
        .mark_externally_running(advertised_host.clone(), actual_port, token.clone());
    let addresses = addresses_for_bind(&advertised_host, actual_port);

    // Token on stderr ONLY (bearer credential — keep it out of the log files
    // and the in-app viewer); the bind addresses are safe to log normally.
    eprintln!("[SERVER] Token: {}", codeg_lib::cowork::token_for_log(&token));
    // Port bridge for dev servers on this host (web-mode built-in browser):
    // bound where our own socket is, on the ports after ours unless
    // CODEG_BRIDGE_PORTS says otherwise — or nothing of its own at all when
    // CODEG_BRIDGE_HOST_PATTERN names the targets by hostname on this port.
    // 听 unix socket 时只有按主机名分流这一种（`from_env_on_unix_socket`）。
    let bridge = if unix_path.is_some() {
        codeg_lib::web::browser_bridge::BridgeConfig::from_env_on_unix_socket()
    } else {
        codeg_lib::web::browser_bridge::BridgeConfig::from_env(&advertised_host, actual_port)
    };
    match &bridge {
        Some(config) => tracing::info!(
            "[SERVER] Port bridge for dev servers: {}",
            codeg_lib::web::describe_bridge(config)
        ),
        None => tracing::info!(
            "[SERVER] Port bridge for dev servers: {}",
            codeg_lib::web::BRIDGE_OFF
        ),
    }
    codeg_lib::web::browser_bridge::configure(bridge);

    tracing::info!("[SERVER] Listening on:");
    for addr in &addresses {
        tracing::info!("  {}", addr);
    }

    // Start serving. Cowork fork: SIGTERM / SIGINT / stdin closed → cancel running turns, disconnect agents,
    // then stop accepting (`cowork::graceful_shutdown`); systemd's TimeoutStopSec is the backstop.
    // `Pausable`：交接换程序之前停止 accept，没 accept 的连接留给换上来的程序（#2765）。
    let stop_signal = state.web_server_state.shutdown_signal();
    let shutdown = codeg_lib::cowork::graceful_shutdown(state.clone(), stop_signal, stdin_closed);
    let serve: std::pin::Pin<Box<dyn std::future::Future<Output = std::io::Result<()>> + Send>> =
        match listener {
            ServerListener::Tcp(l) => Box::pin(
                axum::serve(Pausable(l), router)
                    .with_graceful_shutdown(shutdown)
                    .into_future(),
            ),
            #[cfg(unix)]
            ServerListener::Unix(l) => Box::pin(
                axum::serve(Pausable(l), router)
                    .with_graceful_shutdown(shutdown)
                    .into_future(),
            ),
        };
    // #1681：上次停机时落盘的「?」先放回来（接请求、自动接上对话之前），侧栏照样画「?」。
    codeg_lib::restart_resume::restore_background_marks(&state.data_dir, &state.event_broadcaster);
    // 计划内重启以后：停机时记下的对话一个一个接上（`restart_resume`）。监听已经开好，
    // 这个任务和接请求一起跑。
    tokio::spawn(codeg_lib::restart_resume::run_live(
        codeg_lib::restart_resume::LiveResumer {
            db: codeg_lib::db::AppDatabase {
                conn: state.db.conn.clone(),
            },
            manager: state.connection_manager.clone_ref(),
            emitter: state.emitter.clone(),
            data_dir: state.data_dir.clone(),
        },
    ));
    let served = serve.await;
    // 停机走完了（回合已取消、智能体已断开）：从 `live-state.json` 里撤掉这个进程的会话
    // （只有它一个服务器时就是写空的）。
    if let Some(live_state) = live_state {
        live_state.stop().await;
    }
    if let Err(e) = served {
        tracing::error!("[SERVER] Server error: {}", e);
        state.cli_access.stop().await;
        return ExitCode::from(1);
    }
    // No CLI may find this process once it is gone.
    state.cli_access.stop().await;
    // Graceful shutdown: office watch previews and the Apps page's services
    // this server started.
    services.stop();
    ExitCode::SUCCESS
}

/// 开始监听。Cowork（#2765）：接来的 socket（systemd 交的、交接时上一代带过来的）直接用，
/// 记下来、交接时再带过去；没有的话 `CODEG_LISTEN_INHERITED` 开着就退出（不退回去占一个
/// TCP 端口，systemd 下次起服务时会再交一次），否则照旧 bind `host:port`。
async fn listen(
    host: &str,
    port: u16,
    #[cfg(unix)] inherited: Option<std::os::fd::OwnedFd>,
) -> Result<ServerListener, ExitCode> {
    #[cfg(unix)]
    if let Some(fd) = inherited {
        use std::os::fd::AsRawFd;
        let raw = fd.as_raw_fd();
        return match ServerListener::from_inherited(fd) {
            Ok(listener) => {
                codeg_lib::web::listen_fd::remember_inherited(raw);
                tracing::info!("[SERVER] serving on the listening socket passed in (fd {raw})");
                Ok(listener)
            }
            Err(e) => {
                tracing::error!("[SERVER] cannot serve on the socket passed in (fd {raw}): {e}");
                Err(ExitCode::from(1))
            }
        };
    }
    if codeg_lib::web::listen_fd::required() {
        tracing::error!(
            "[SERVER] {} is set but no listening socket was passed in (systemd socket \
             activation or a handoff); not binding {host}:{port}",
            codeg_lib::web::listen_fd::REQUIRED_ENV
        );
        return Err(ExitCode::from(1));
    }
    let addr = format!("{}:{}", host, port);
    let listener = match tokio::net::TcpListener::bind(&addr).await {
        Ok(listener) => listener,
        Err(e) => {
            tracing::error!("[SERVER] Failed to bind {}: {}", addr, e);
            return Err(ExitCode::from(1));
        }
    };
    if let Err(e) = codeg_lib::web::socket_inherit::mark_listener_non_inheritable(&listener) {
        tracing::warn!(
            "[SERVER][WARN] failed to mark listener non-inheritable: {}",
            e
        );
    }
    Ok(ServerListener::Tcp(listener))
}

/// Whether whoever runs this server lets it share the screen it runs on with
/// agents: `CODEG_COMPUTER_USE` set to 1, true, yes or on.
fn computer_use_requested() -> bool {
    computer_use_requested_by(std::env::var("CODEG_COMPUTER_USE").ok().as_deref())
}

/// [`computer_use_requested`], for the variable's value.
fn computer_use_requested_by(value: Option<&str>) -> bool {
    value.is_some_and(|value| {
        matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    })
}

/// Whether this process looks like it runs where there is a screen: on
/// Linux, a display it can reach; elsewhere it is not told apart here (the
/// helper finds out, and says).
fn has_desktop_session() -> bool {
    if cfg!(target_os = "linux") {
        std::env::var_os("DISPLAY").is_some() || std::env::var_os("WAYLAND_DISPLAY").is_some()
    } else {
        true
    }
}

/// Whether `exe` sits beside the desktop app's `codeg.exe`.
#[cfg(any(windows, test))]
fn beside_the_desktop_app(exe: &std::path::Path) -> bool {
    exe.parent()
        .is_some_and(|dir| dir.join("codeg.exe").is_file())
}

/// 要不要提示重新运行 install.ps1：在 codeg.exe 旁边（`beside`），又不是桌面版
/// 当子进程起的（`exit_on_stdin_eof` 是 CODEG_EXIT_ON_STDIN_EOF 的值，桌面版给
/// `1`）。桌面版的安装包把 codeg-server.exe 当 sidecar 装在那里，不算装错。
#[cfg(any(windows, test))]
fn install_ps1_hint_due(beside: bool, exit_on_stdin_eof: Option<&str>) -> bool {
    beside && exit_on_stdin_eof != Some("1")
}

fn default_data_dir() -> PathBuf {
    dirs::data_dir()
        .map(|d| d.join("codeg"))
        .unwrap_or_else(|| PathBuf::from(".codeg-data"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Only the desktop app's own executable beside the server counts.
    #[test]
    fn a_server_beside_the_desktop_app_is_told_apart() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("codeg-server.exe");
        std::fs::write(&exe, b"").unwrap();
        assert!(!beside_the_desktop_app(&exe));
        std::fs::write(dir.path().join("codeg-mcp.exe"), b"").unwrap();
        std::fs::create_dir(dir.path().join("codeg")).unwrap();
        assert!(!beside_the_desktop_app(&exe));
        std::fs::write(dir.path().join("codeg.exe"), b"").unwrap();
        assert!(beside_the_desktop_app(&exe));
    }

    /// 桌面版自己起的 codeg-server（CODEG_EXIT_ON_STDIN_EOF=1）不提示 install.ps1；
    /// 别的在 codeg.exe 旁边的照旧提示，不在旁边的不提示。
    #[test]
    fn install_ps1_hint_skips_the_desktop_apps_own_server() {
        assert!(!install_ps1_hint_due(true, Some("1")));
        assert!(install_ps1_hint_due(true, None));
        assert!(install_ps1_hint_due(true, Some("0")));
        assert!(install_ps1_hint_due(true, Some("")));
        assert!(!install_ps1_hint_due(false, None));
        assert!(!install_ps1_hint_due(false, Some("1")));
    }

    /// Computer use is offered only when the variable says so in words —
    /// anything else, unset included, is no.
    #[test]
    fn computer_use_is_offered_only_when_asked_for() {
        for yes in ["1", "true", "TRUE", " yes ", "on"] {
            assert!(computer_use_requested_by(Some(yes)), "{yes}");
        }
        for no in ["", "0", "false", "off", "no", "2", "enabled"] {
            assert!(!computer_use_requested_by(Some(no)), "{no}");
        }
        assert!(!computer_use_requested_by(None));
    }
}
